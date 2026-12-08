const os = require('os');
const crypto = require('crypto');
const db = require('../database/db');

// Outbox transacional de notificações (hoje só WhatsApp).
// A linha é gravada na mesma transação do evento de negócio; o envio acontece
// depois, fora da requisição HTTP, com novas tentativas e backoff.
// Garantia: pelo menos uma vez. A dedupe_key impede uma segunda linha para o
// mesmo fato (ex.: CONFIRMED + RECEIVED da mesma cobrança).
//
// Retomada após reinício: o estado vive no SQLite. start() processa na hora as
// linhas PENDING vencidas; linhas SENDING deixadas por um processo que morreu
// voltam a PENDING quando a trava passa de STALE_LOCK_MS.
//
// Concorrência entre workers (processos que compartilham o mesmo arquivo
// SQLite): a reivindicação é um UPDATE condicional (status = 'PENDING'), que o
// SQLite serializa, então só um worker obtém changes = 1. Cada worker grava seu
// id em locked_by e só ele pode concluir a linha. O envio tem timeout menor que
// STALE_LOCK_MS, para uma trava viva nunca ser tomada como abandonada.

const DEFAULT_MAX_ATTEMPTS = 8;
const BASE_BACKOFF_MS = 60 * 1000;
const MAX_BACKOFF_MS = 60 * 60 * 1000;
const SEND_TIMEOUT_MS = 60 * 1000;
const STALE_LOCK_MS = 5 * 60 * 1000;
const DEFAULT_INTERVAL_MS = 30 * 1000;
const WORKER_ID = `${os.hostname()}:${process.pid}:${crypto.randomBytes(4).toString('hex')}`;

let sendFn = null;
let timer = null;
let running = false;

/**
 * Enfileira uma mensagem. Deve ser chamada dentro da transação do chamador.
 * Retorna true se criou a linha, false se a dedupe_key já existia.
 */
function enqueue({ dedupeKey, recipient, messageText, channel = 'whatsapp' }) {
  const info = db.prepare(`
    INSERT OR IGNORE INTO notification_outbox (dedupe_key, channel, recipient, message_text, status, next_attempt_at)
    VALUES (?, ?, ?, ?, 'PENDING', 0)
  `).run(dedupeKey, channel, String(recipient), messageText);
  return info.changes > 0;
}

function backoffMs(attempts) {
  return Math.min(BASE_BACKOFF_MS * 2 ** Math.max(0, attempts - 1), MAX_BACKOFF_MS);
}

function withTimeout(promise, ms) {
  let t;
  const timeout = new Promise((_, reject) => {
    t = setTimeout(() => reject(new Error(`Envio excedeu ${ms} ms.`)), ms);
  });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => clearTimeout(t));
}

/**
 * Processa as mensagens vencidas uma vez. Exposto para testes.
 */
async function processOnce({
  send = sendFn,
  now = Date.now(),
  limit = 10,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  sendTimeoutMs = SEND_TIMEOUT_MS,
  workerId = WORKER_ID,
} = {}) {
  if (typeof send !== 'function') return { sent: 0, failed: 0, skipped: true };
  if (running) return { sent: 0, failed: 0, busy: true };
  running = true;
  let sent = 0;
  let failed = 0;
  try {
    // Recupera linhas presas em SENDING (processo caiu no meio do envio).
    db.prepare(`
      UPDATE notification_outbox SET status = 'PENDING', locked_at = NULL, locked_by = NULL
      WHERE status = 'SENDING' AND locked_at IS NOT NULL AND locked_at < ?
    `).run(now - STALE_LOCK_MS);

    const due = db.prepare(`
      SELECT id, recipient, message_text, attempts FROM notification_outbox
      WHERE status = 'PENDING' AND next_attempt_at <= ?
      ORDER BY id ASC LIMIT ?
    `).all(now, limit);

    for (const row of due) {
      // Reivindicação atômica: só um worker muda PENDING -> SENDING.
      const claimed = db.prepare(`
        UPDATE notification_outbox SET status = 'SENDING', locked_at = ?, locked_by = ?
        WHERE id = ? AND status = 'PENDING'
      `).run(now, workerId, row.id);
      if (claimed.changes === 0) continue;

      try {
        await withTimeout(send(row.recipient, row.message_text), sendTimeoutMs);
        const done = db.prepare(`
          UPDATE notification_outbox
          SET status = 'SENT', attempts = attempts + 1, locked_at = NULL, locked_by = NULL,
              last_error = NULL, sent_at = CURRENT_TIMESTAMP
          WHERE id = ? AND status = 'SENDING' AND locked_by = ?
        `).run(row.id, workerId);
        if (done.changes === 0) {
          console.warn(`[Outbox] Notificação ${row.id} enviada, mas a trava já não era deste worker.`);
        }
        sent++;
      } catch (err) {
        const attempts = row.attempts + 1;
        const giveUp = attempts >= maxAttempts;
        db.prepare(`
          UPDATE notification_outbox
          SET status = ?, attempts = ?, next_attempt_at = ?, locked_at = NULL, locked_by = NULL, last_error = ?
          WHERE id = ? AND status = 'SENDING' AND locked_by = ?
        `).run(
          giveUp ? 'FAILED' : 'PENDING',
          attempts,
          now + backoffMs(attempts),
          String(err?.message || err).slice(0, 300),
          row.id,
          workerId
        );
        failed++;
        console.warn(`[Outbox] Falha no envio da notificação ${row.id} (tentativa ${attempts}${giveUp ? ', desistindo' : ''}): ${err?.message || err}`);
      }
    }
  } finally {
    running = false;
  }
  return { sent, failed };
}

function kick() {
  if (!sendFn) return;
  setImmediate(() => {
    processOnce().catch((err) => console.error('[Outbox] Erro no processamento:', err.message));
  });
}

function start({ send, intervalMs = DEFAULT_INTERVAL_MS } = {}) {
  if (typeof send !== 'function') throw new Error('notificationOutbox.start exige uma função send.');
  sendFn = send;
  if (timer) clearInterval(timer);
  timer = setInterval(() => {
    processOnce().catch((err) => console.error('[Outbox] Erro no processamento:', err.message));
  }, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();
  kick();
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
  sendFn = null;
}

module.exports = { enqueue, processOnce, kick, start, stop, backoffMs, WORKER_ID, SEND_TIMEOUT_MS, STALE_LOCK_MS };
