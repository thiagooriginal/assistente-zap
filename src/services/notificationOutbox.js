const db = require('../database/db');

// Outbox transacional de notificações (hoje só WhatsApp).
// A linha é gravada na mesma transação do evento de negócio; o envio acontece
// depois, fora da requisição HTTP, com novas tentativas e backoff.
// Garantia: pelo menos uma vez. A dedupe_key impede uma segunda linha para o
// mesmo fato (ex.: CONFIRMED + RECEIVED da mesma cobrança).

const DEFAULT_MAX_ATTEMPTS = 8;
const BASE_BACKOFF_MS = 60 * 1000;
const MAX_BACKOFF_MS = 60 * 60 * 1000;
const STALE_LOCK_MS = 5 * 60 * 1000;
const DEFAULT_INTERVAL_MS = 30 * 1000;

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

/**
 * Processa as mensagens vencidas uma vez. Exposto para testes.
 */
async function processOnce({ send = sendFn, now = Date.now(), limit = 10, maxAttempts = DEFAULT_MAX_ATTEMPTS } = {}) {
  if (typeof send !== 'function') return { sent: 0, failed: 0, skipped: true };
  if (running) return { sent: 0, failed: 0, busy: true };
  running = true;
  let sent = 0;
  let failed = 0;
  try {
    // Recupera linhas presas em SENDING (processo caiu no meio do envio).
    db.prepare(`
      UPDATE notification_outbox SET status = 'PENDING', locked_at = NULL
      WHERE status = 'SENDING' AND locked_at IS NOT NULL AND locked_at < ?
    `).run(now - STALE_LOCK_MS);

    const due = db.prepare(`
      SELECT id, recipient, message_text, attempts FROM notification_outbox
      WHERE status = 'PENDING' AND next_attempt_at <= ?
      ORDER BY id ASC LIMIT ?
    `).all(now, limit);

    for (const row of due) {
      const claimed = db.prepare(`
        UPDATE notification_outbox SET status = 'SENDING', locked_at = ?
        WHERE id = ? AND status = 'PENDING'
      `).run(now, row.id);
      if (claimed.changes === 0) continue;

      try {
        await send(row.recipient, row.message_text);
        db.prepare(`
          UPDATE notification_outbox
          SET status = 'SENT', attempts = attempts + 1, locked_at = NULL, last_error = NULL, sent_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(row.id);
        sent++;
      } catch (err) {
        const attempts = row.attempts + 1;
        const giveUp = attempts >= maxAttempts;
        db.prepare(`
          UPDATE notification_outbox
          SET status = ?, attempts = ?, next_attempt_at = ?, locked_at = NULL, last_error = ?
          WHERE id = ?
        `).run(
          giveUp ? 'FAILED' : 'PENDING',
          attempts,
          now + backoffMs(attempts),
          String(err?.message || err).slice(0, 300),
          row.id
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

module.exports = { enqueue, processOnce, kick, start, stop, backoffMs };
