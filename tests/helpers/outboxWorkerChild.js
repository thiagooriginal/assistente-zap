// Processo filho usado por notification_outbox_workers.test.js.
// Simula uma instância do app usando o mesmo arquivo SQLite (DB_PATH).
// Modos:
//   crash         - reivindica a 1ª notificação, trava no envio e morre (fica SENDING).
//   timeout-crash - reivindica a 1ª notificação, passa do timeout (fica UNCERTAIN) e morre.
//   fail          - processa as vencidas uma vez com envio que falha de forma comprovada.
//   restart       - sobe o worker com start(), como no boot do app, e encerra.
//   worker        - espera START_AT e processa até esvaziar (dois desses disputam as linhas).
const fs = require('fs');
const notificationOutbox = require('../../src/services/notificationOutbox');

const mode = process.env.CHILD_MODE;
const logFile = process.env.SEND_LOG;
const sendDelayMs = Number(process.env.SEND_DELAY_MS || 0);
const opt = (name) => (process.env[name] ? Number(process.env[name]) : undefined);
const processOptions = {
  staleLockMs: opt('STALE_LOCK_MS'),
  sendTimeoutMs: opt('SEND_TIMEOUT_MS'),
  limit: opt('BATCH_LIMIT'),
};
for (const k of Object.keys(processOptions)) if (processOptions[k] === undefined) delete processOptions[k];

function logSend(recipient) {
  fs.appendFileSync(logFile, `${process.pid} ${recipient}\n`);
}

async function slowSend(recipient) {
  if (sendDelayMs) await new Promise((r) => setTimeout(r, sendDelayMs));
  logSend(recipient);
  return 'msg_ficticia';
}

const hang = () => new Promise(() => {});

async function main() {
  if (mode === 'crash') {
    notificationOutbox.processOnce({ send: hang, limit: 1 });
    setTimeout(() => process.exit(9), 200);
    return;
  }

  if (mode === 'timeout-crash') {
    await notificationOutbox.processOnce({ send: hang, limit: 1, sendTimeoutMs: 50 });
    process.exit(9);
  }

  if (mode === 'fail') {
    // Worker que processa o que estiver vencido e falha de forma comprovada.
    const failing = async (recipient) => {
      logSend(recipient);
      throw new Error('WhatsApp sem socket conectado.');
    };
    const res = await notificationOutbox.processOnce({ send: failing, ...processOptions });
    process.stdout.write(JSON.stringify(res));
    return;
  }

  if (mode === 'restart') {
    // Mesmo caminho do boot: start() dispara processamento imediato.
    notificationOutbox.start({ send: slowSend, intervalMs: 60 * 60 * 1000, ...processOptions });
    await new Promise((r) => setTimeout(r, 500));
    notificationOutbox.stop();
    process.stdout.write(JSON.stringify({ workerId: notificationOutbox.WORKER_ID }));
    return;
  }

  if (mode === 'worker') {
    const startAt = Number(process.env.START_AT);
    await new Promise((r) => setTimeout(r, Math.max(0, startAt - Date.now())));
    const total = { sent: 0, movedToReview: 0, uncertain: 0 };
    for (;;) {
      const res = await notificationOutbox.processOnce({ send: slowSend, ...processOptions });
      total.sent += res.sent;
      total.movedToReview += res.movedToReview;
      total.uncertain += res.uncertain;
      if (res.sent === 0 && res.failed === 0 && res.uncertain === 0 && res.review === 0) break;
    }
    process.stdout.write(JSON.stringify({ pid: process.pid, ...total }));
    return;
  }

  throw new Error(`CHILD_MODE desconhecido: ${mode}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
