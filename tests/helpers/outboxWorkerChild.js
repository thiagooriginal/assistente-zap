// Processo filho usado por notification_outbox_workers.test.js.
// Simula uma instância do app usando o mesmo arquivo SQLite (DB_PATH).
// Modos:
//   crash   - reivindica a 1ª notificação, trava no envio e morre (exit 9).
//   restart - sobe o worker com start(), como no boot do app, e encerra.
//   worker  - espera START_AT e roda processOnce (dois desses disputam as linhas).
const fs = require('fs');
const notificationOutbox = require('../../src/services/notificationOutbox');

const mode = process.env.CHILD_MODE;
const logFile = process.env.SEND_LOG;
const sendDelayMs = Number(process.env.SEND_DELAY_MS || 0);
const nowOffsetMs = Number(process.env.NOW_OFFSET_MS || 0);

function logSend(recipient) {
  fs.appendFileSync(logFile, `${process.pid} ${recipient}\n`);
}

async function slowSend(recipient) {
  if (sendDelayMs) await new Promise((r) => setTimeout(r, sendDelayMs));
  logSend(recipient);
  return 'msg_ficticia';
}

async function main() {
  if (mode === 'crash') {
    const hang = () => new Promise(() => {});
    notificationOutbox.processOnce({ send: hang, limit: 1 });
    setTimeout(() => process.exit(9), 200);
    return;
  }

  if (mode === 'restart') {
    // Mesmo caminho do boot: start() dispara processamento imediato.
    notificationOutbox.start({ send: slowSend, intervalMs: 60 * 60 * 1000 });
    await new Promise((r) => setTimeout(r, 500));
    if (nowOffsetMs) {
      await notificationOutbox.processOnce({ send: slowSend, now: Date.now() + nowOffsetMs });
    }
    notificationOutbox.stop();
    process.stdout.write(JSON.stringify({ workerId: notificationOutbox.WORKER_ID }));
    return;
  }

  if (mode === 'worker') {
    const startAt = Number(process.env.START_AT);
    await new Promise((r) => setTimeout(r, Math.max(0, startAt - Date.now())));
    let total = 0;
    for (;;) {
      const res = await notificationOutbox.processOnce({ send: slowSend, limit: 5 });
      total += res.sent;
      if (res.sent === 0 && res.failed === 0) break;
    }
    process.stdout.write(JSON.stringify({ pid: process.pid, sent: total }));
    return;
  }

  throw new Error(`CHILD_MODE desconhecido: ${mode}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
