// Classificação de erros do envio estrito do WhatsApp para o outbox.
// O 428 do Baileys é tratado como resultado indeterminado (REVIEW); só falhas
// detectadas antes de chamar o Baileys permitem nova tentativa.
// Socket simulado (não prova o Baileys real); banco temporário isolado;
// destinatários fictícios (DDD 00).
const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { Boom } = require('@hapi/boom');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'raia-wa-classify-'));
process.env.DB_PATH = path.join(tempDir, 'wa_classify_test.db');
process.env.NODE_ENV = 'test';
process.env.HOMOLOGACAO = 'true';
process.env.DISABLE_WHATSAPP = 'true';
process.env.DISABLE_WHATSAPP_BOT = 'true';
delete process.env.AUTHORIZED_PHONE;

const db = require('../src/database/db');
const notificationOutbox = require('../src/services/notificationOutbox');
const { sendViaSocket } = require('../src/whatsapp/client');

const PHONE = '5500900000777';

function fakeSock({ open = true, sendMessage }) {
  const calls = [];
  return {
    calls,
    user: { id: '5500900000000:1@s.whatsapp.net' },
    ws: { isOpen: open },
    sendMessage: async (jid, content) => {
      calls.push(jid);
      return sendMessage(jid, content);
    },
  };
}

const row = (key) => db.prepare('SELECT * FROM notification_outbox WHERE dedupe_key = ?').get(key);
function holdOthers(prefix) {
  db.prepare("UPDATE notification_outbox SET status = 'HOLD' WHERE status = 'PENDING' AND dedupe_key NOT LIKE ?").run(`${prefix}%`);
}

describe('Envio estrito: classificação do 428 e de erros do Baileys', () => {
  after(() => {
    try { db.close(); } catch (_) {}
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (_) {}
  });

  test('1. Boom 428 "Connection Closed" do sendMessage é indeterminado', async () => {
    const sock = fakeSock({ sendMessage: () => { throw new Boom('Connection Closed', { statusCode: 428 }); } });
    await assert.rejects(sendViaSocket(sock, PHONE, 'x'), (err) => {
      assert.equal(err.isBoom, true);
      assert.equal(err.output.statusCode, 428);
      assert.equal(err.outcome, 'unknown');
      return true;
    });
    assert.equal(sock.calls.length, 1);
  });

  test('2. 428 "Connection Terminated", 408 e erro comum também são indeterminados', async () => {
    const errors = [
      new Boom('Connection Terminated', { statusCode: 428 }),
      new Boom('Timed Out', { statusCode: 408 }),
      new Error('WebSocket is not open: readyState 2 (CLOSING)'),
    ];
    for (const e of errors) {
      const sock = fakeSock({ sendMessage: () => { throw e; } });
      await assert.rejects(sendViaSocket(sock, PHONE, 'x'), (err) => err.outcome === 'unknown');
    }
  });

  test('3. ws fechado antes da chamada: falha comprovada e o Baileys não é chamado', async () => {
    const sock = fakeSock({ open: false, sendMessage: () => ({ key: { id: 'nao-deveria' } }) });
    await assert.rejects(sendViaSocket(sock, PHONE, 'x'), (err) => {
      assert.equal(err.outcome, undefined);
      assert.match(err.message, /conexão fechada/);
      return true;
    });
    assert.equal(sock.calls.length, 0);
  });

  test('4. outbox: 428 do Baileys vai para REVIEW e não é reenviado', async () => {
    notificationOutbox.enqueue({ dedupeKey: 'c428:1', recipient: PHONE, messageText: 'x' });
    holdOthers('c428:');
    const sock = fakeSock({ sendMessage: () => { throw new Boom('Connection Closed', { statusCode: 428 }); } });
    const send = (to, text) => sendViaSocket(sock, to, text);

    const r1 = await notificationOutbox.processOnce({ send });
    assert.equal(r1.review, 1);
    assert.equal(r1.failed, 0);
    const rv = row('c428:1');
    assert.equal(rv.status, 'REVIEW');
    assert.match(rv.last_error, /Connection Closed/);

    // Nem muito depois há nova tentativa automática.
    const r2 = await notificationOutbox.processOnce({ send, clock: () => Date.now() + 48 * 3600 * 1000 });
    assert.equal(r2.sent + r2.failed + r2.review + r2.uncertain, 0);
    assert.equal(sock.calls.length, 1);
  });

  test('5. outbox: ws fechado volta para a fila e sai quando a conexão reabre', async () => {
    notificationOutbox.enqueue({ dedupeKey: 'closed:1', recipient: PHONE, messageText: 'x' });
    holdOthers('closed:');
    const sock = fakeSock({ open: false, sendMessage: () => ({ key: { id: 'id-ficticio' } }) });
    const send = (to, text) => sendViaSocket(sock, to, text);
    let now = 7_000_000;

    const r1 = await notificationOutbox.processOnce({ send, clock: () => now });
    assert.equal(r1.failed, 1);
    const p = row('closed:1');
    assert.equal(p.status, 'PENDING');
    assert.equal(p.next_attempt_at, now + notificationOutbox.backoffMs(1));
    assert.equal(sock.calls.length, 0);

    sock.ws.isOpen = true;
    now = p.next_attempt_at;
    const r2 = await notificationOutbox.processOnce({ send, clock: () => now });
    assert.equal(r2.sent, 1);
    assert.equal(row('closed:1').status, 'SENT');
    assert.equal(sock.calls.length, 1);
  });

  test('6. envio bem-sucedido devolve o id da mensagem', async () => {
    const sock = fakeSock({ sendMessage: () => ({ key: { id: 'id-ficticio-ok' } }) });
    assert.equal(await sendViaSocket(sock, PHONE, 'x'), 'id-ficticio-ok');
  });
});
