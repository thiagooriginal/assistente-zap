const os = require('os');
const crypto = require('crypto');
const db = require('../database/db');

// Outbox transacional de notificações (hoje só WhatsApp).
// A linha é gravada na mesma transação do evento de negócio; o envio acontece
// depois, fora da requisição HTTP. A dedupe_key impede uma segunda linha para
// o mesmo fato (ex.: CONFIRMED + RECEIVED da mesma cobrança).
//
// Estados:
//   PENDING   aguardando envio (ou nova tentativa após falha comprovada)
//   SENDING   reivindicada por um worker (locked_by), envio em andamento
//   UNCERTAIN o envio passou do timeout; o Baileys não cancela, então ele ainda
//             pode concluir. Não volta sozinha para a fila.
//   REVIEW    resultado desconhecido sem dono vivo conhecido (ex.: reinício) ou
//             erro ambíguo. Fica visível para revisão; nunca é reenviada
//             automaticamente.
//   SENT / FAILED  finais.
//
// Regras de resultado:
//   - sucesso (mesmo tardio)          -> SENT
//   - falha que comprova o não envio  -> PENDING com nova tentativa (ou FAILED)
//   - erro com outcome = 'unknown'    -> REVIEW
//   - timeout                         -> UNCERTAIN; o resultado tardio do envio
//                                        original decide (SENT, PENDING ou REVIEW)
//   - SENDING/UNCERTAIN com trava velha (dono provavelmente morreu) -> REVIEW
// Só o dono da trava (locked_by) conclui uma linha. A garantia de não reenviar
// um resultado desconhecido vem dos estados UNCERTAIN/REVIEW, não do prazo
// da trava: o prazo só decide quando a linha fica visível para revisão.
//
// Horários: cada reivindicação, falha e prazo de nova tentativa usa o relógio
// no próprio momento (clock()), nunca o início da rodada.
//
// Reivindicação: a seleção do lote é só uma lista de IDs candidatos. O UPDATE
// que reivindica revalida status = 'PENDING' e next_attempt_at <= agora, e o
// RETURNING devolve destinatário, texto e tentativas da linha atual, já que
// outro worker pode ter processado a linha desde a seleção.

const DEFAULT_MAX_ATTEMPTS = 8;
const BASE_BACKOFF_MS = 60 * 1000;
const MAX_BACKOFF_MS = 60 * 60 * 1000;
const SEND_TIMEOUT_MS = 60 * 1000;
const STALE_LOCK_MS = 5 * 60 * 1000;
const DEFAULT_INTERVAL_MS = 30 * 1000;
const WORKER_ID = `${os.hostname()}:${process.pid}:${crypto.randomBytes(4).toString('hex')}`;
const OWNED_STATES = "('SENDING', 'UNCERTAIN', 'REVIEW')";

let sendFn = null;
let timer = null;
let running = false;
let processDefaults = {};
const lateSettlements = new Set();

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

function errorText(err) {
  return String(err?.message || err).slice(0, 300);
}

function markSent(id, workerId) {
  return db.prepare(`
    UPDATE notification_outbox
    SET status = 'SENT', attempts = attempts + 1, locked_at = NULL, locked_by = NULL,
        last_error = NULL, sent_at = CURRENT_TIMESTAMP
    WHERE id = ? AND locked_by = ? AND status IN ${OWNED_STATES}
  `).run(id, workerId).changes > 0;
}

function markRetryOrFailed(id, workerId, attemptsBefore, err, failedAt, maxAttempts) {
  const attempts = attemptsBefore + 1;
  const giveUp = attempts >= maxAttempts;
  const changed = db.prepare(`
    UPDATE notification_outbox
    SET status = ?, attempts = ?, next_attempt_at = ?, locked_at = NULL, locked_by = NULL, last_error = ?
    WHERE id = ? AND locked_by = ? AND status IN ${OWNED_STATES}
  `).run(giveUp ? 'FAILED' : 'PENDING', attempts, failedAt + backoffMs(attempts), errorText(err), id, workerId).changes > 0;
  if (changed) {
    console.warn(`[Outbox] Falha no envio da notificação ${id} (tentativa ${attempts}${giveUp ? ', desistindo' : ''}): ${errorText(err)}`);
  }
  return changed;
}

function markReview(id, workerId, reason) {
  const changed = db.prepare(`
    UPDATE notification_outbox
    SET status = 'REVIEW', attempts = attempts + 1, locked_at = NULL, locked_by = NULL, last_error = ?
    WHERE id = ? AND locked_by = ? AND status IN ${OWNED_STATES}
  `).run(errorText(reason), id, workerId).changes > 0;
  if (changed) console.warn(`[Outbox] Notificação ${id} em REVIEW (resultado indeterminado): ${errorText(reason)}`);
  return changed;
}

function markUncertain(id, workerId, timeoutMs) {
  return db.prepare(`
    UPDATE notification_outbox SET status = 'UNCERTAIN', last_error = ?
    WHERE id = ? AND locked_by = ? AND status = 'SENDING'
  `).run(`Envio passou de ${timeoutMs} ms; aguardando o resultado do envio original.`, id, workerId).changes > 0;
}

/** Aplica o resultado definitivo de um envio (dentro ou fora do timeout). */
function applyOutcome(row, outcome, { workerId, clock, maxAttempts }) {
  if (outcome.kind === 'ok') return markSent(row.id, workerId) ? 'sent' : 'lost-lock';
  if (outcome.error?.outcome === 'unknown') return markReview(row.id, workerId, outcome.error) ? 'review' : 'lost-lock';
  return markRetryOrFailed(row.id, workerId, row.attempts, outcome.error, clock(), maxAttempts) ? 'failed' : 'lost-lock';
}

/**
 * Processa as mensagens vencidas uma vez. Exposto para testes.
 */
async function processOnce(options = {}) {
  const {
    send = sendFn,
    clock = Date.now,
    limit = 10,
    maxAttempts = DEFAULT_MAX_ATTEMPTS,
    sendTimeoutMs = SEND_TIMEOUT_MS,
    staleLockMs = STALE_LOCK_MS,
    workerId = WORKER_ID,
  } = { ...processDefaults, ...options };

  const result = { sent: 0, failed: 0, uncertain: 0, review: 0, movedToReview: 0 };
  if (typeof send !== 'function') return { ...result, skipped: true };
  if (running) return { ...result, busy: true };
  running = true;
  try {
    // Trava velha em SENDING/UNCERTAIN: o dono provavelmente morreu (reinício).
    // O resultado é desconhecido, então vai para revisão, sem reenvio. locked_by
    // é mantido para que o dono, se ainda estiver vivo, registre o resultado.
    const orphaned = db.prepare(`
      UPDATE notification_outbox
      SET status = 'REVIEW', last_error = 'Resultado indeterminado: trava expirou sem confirmação (provável reinício).'
      WHERE status IN ('SENDING', 'UNCERTAIN') AND locked_at IS NOT NULL AND locked_at < ?
    `).run(clock() - staleLockMs);
    result.movedToReview = Number(orphaned.changes);
    if (result.movedToReview > 0) {
      console.warn(`[Outbox] ${result.movedToReview} notificação(ões) movida(s) para REVIEW: resultado indeterminado.`);
    }

    // A seleção traz só os IDs candidatos: pode ficar desatualizada enquanto
    // outro worker processa a mesma linha durante este lote.
    const candidates = db.prepare(`
      SELECT id FROM notification_outbox
      WHERE status = 'PENDING' AND next_attempt_at <= ?
      ORDER BY id ASC LIMIT ?
    `).all(clock(), limit);

    const claimStmt = db.prepare(`
      UPDATE notification_outbox SET status = 'SENDING', locked_at = ?, locked_by = ?
      WHERE id = ? AND status = 'PENDING' AND next_attempt_at <= ?
      RETURNING id, recipient, message_text, attempts
    `);

    for (const candidate of candidates) {
      // Reivindicação atômica: revalida status e vencimento no horário atual e
      // devolve a linha como está agora (destinatário, texto, tentativas).
      const now = clock();
      const row = claimStmt.get(now, workerId, candidate.id, now);
      if (!row) continue;

      const settled = (async () => send(row.recipient, row.message_text))().then(
        (value) => ({ kind: 'ok', value }),
        (error) => ({ kind: 'error', error })
      );
      let timeoutHandle;
      const timedOut = new Promise((resolve) => {
        timeoutHandle = setTimeout(() => resolve({ kind: 'timeout' }), sendTimeoutMs);
      });
      const first = await Promise.race([settled, timedOut]);
      clearTimeout(timeoutHandle);

      if (first.kind !== 'timeout') {
        const applied = applyOutcome(row, first, { workerId, clock, maxAttempts });
        if (applied === 'sent') result.sent++;
        else if (applied === 'review') result.review++;
        else if (applied === 'failed') result.failed++;
        continue;
      }

      // Timeout: o Baileys não cancela o envio. Resultado indeterminado; a linha
      // não volta para a fila e o lote segue para as próximas.
      markUncertain(row.id, workerId, sendTimeoutMs);
      result.uncertain++;
      console.warn(`[Outbox] Notificação ${row.id} sem resposta em ${sendTimeoutMs} ms; marcada UNCERTAIN.`);
      const late = settled.then((outcome) => {
        const applied = applyOutcome(row, outcome, { workerId, clock, maxAttempts });
        if (applied === 'sent') console.log(`[Outbox] Notificação ${row.id} concluída após o timeout; registrada como SENT.`);
      }).catch((err) => {
        console.error(`[Outbox] Erro ao registrar resultado tardio da notificação ${row.id}:`, err.message);
      }).finally(() => lateSettlements.delete(late));
      lateSettlements.add(late);
    }
  } finally {
    running = false;
  }
  return result;
}

/** Aguarda os resultados tardios em andamento neste processo (para testes). */
async function waitForLateSettlements() {
  while (lateSettlements.size > 0) {
    await Promise.allSettled([...lateSettlements]);
  }
}

function kick() {
  if (!sendFn) return;
  setImmediate(() => {
    processOnce().catch((err) => console.error('[Outbox] Erro no processamento:', err.message));
  });
}

function start({ send, intervalMs = DEFAULT_INTERVAL_MS, ...options } = {}) {
  if (typeof send !== 'function') throw new Error('notificationOutbox.start exige uma função send.');
  sendFn = send;
  processDefaults = options;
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
  processDefaults = {};
}

module.exports = {
  enqueue,
  processOnce,
  waitForLateSettlements,
  kick,
  start,
  stop,
  backoffMs,
  WORKER_ID,
  SEND_TIMEOUT_MS,
  STALE_LOCK_MS,
};
