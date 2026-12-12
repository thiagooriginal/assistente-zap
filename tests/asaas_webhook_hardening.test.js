// Testes focados do webhook Asaas: fail-closed, gravação transacional,
// idempotência por id de evento e envio do WhatsApp via outbox.
// Banco SQLite temporário e isolado; dados e telefones fictícios (DDD 00).
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'raia-asaas-webhook-'));
process.env.DB_PATH = path.join(tempDir, 'asaas_webhook_test.db');
process.env.HOMOLOGACAO = 'true';
process.env.APP_MODE = 'staging';
process.env.NODE_ENV = 'test';
process.env.ASAAS_WEBHOOK_SECRET = 'whsec_ficticio_teste_asaas_0001';
process.env.ASAAS_API_KEY = '';
process.env.DISABLE_WHATSAPP = 'true';
process.env.DISABLE_WHATSAPP_BOT = 'true';
delete process.env.AUTHORIZED_PHONE;

const db = require('../src/database/db');
const config = require('../src/config');
const notificationOutbox = require('../src/services/notificationOutbox');
const whatsappClient = require('../src/whatsapp/client');
const { app } = require('../src/server/app');

const SECRET = process.env.ASAAS_WEBHOOK_SECRET;
const FAKE_PHONE = '5500900000001';
let server;
let baseUrl;

function post(body, headers = { 'asaas-access-token': SECRET }) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request(new URL('/api/webhooks/asaas', baseUrl), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), ...headers },
    }, (res) => {
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(raw); } catch (_) {}
        resolve({ status: res.statusCode, body: json });
      });
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

function seedPayment(id, { phone = FAKE_PHONE, value = 59, status = 'PENDING' } = {}) {
  db.prepare(`
    INSERT INTO asaas_payments (asaas_id, customer_id, customer_name, customer_phone, value, net_value, billing_type, status)
    VALUES (?, 'cus_ficticio', 'Cliente Fictício', ?, ?, ?, 'PIX', ?)
  `).run(id, phone, value, value, status);
}

function evt(id, event, paymentId, status, value = 59) {
  return { id, event, dateCreated: '2026-12-08 10:00:00', payment: { id: paymentId, customer: 'cus_ficticio', value, netValue: value - 1, status, billingType: 'PIX' } };
}

const count = (sql, ...p) => db.prepare(sql).get(...p).n;
const outboxFor = (paymentId) => db.prepare('SELECT * FROM notification_outbox WHERE dedupe_key = ?').all(`asaas:payment_paid:${paymentId}`);

describe('Webhook Asaas endurecido', () => {
  before(async () => {
    server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    notificationOutbox.stop();
    if (server) await new Promise((r) => server.close(r));
    try { db.close(); } catch (_) {}
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (_) {}
  });

  test('1. sem ASAAS_WEBHOOK_SECRET: recusa com 503, não grava nada e audita', async () => {
    const original = config.asaasWebhookSecret;
    config.asaasWebhookSecret = '';
    try {
      seedPayment('pay_nosecret');
      const r1 = await post(evt('evt_nosecret_1', 'PAYMENT_RECEIVED', 'pay_nosecret', 'RECEIVED'), {});
      const r2 = await post(evt('evt_nosecret_2', 'PAYMENT_RECEIVED', 'pay_nosecret', 'RECEIVED'), { 'asaas-access-token': 'qualquer' });
      assert.equal(r1.status, 503);
      assert.equal(r2.status, 503);
      assert.equal(count('SELECT COUNT(*) n FROM asaas_webhook_events WHERE payment_id = ?', 'pay_nosecret'), 0);
      assert.equal(db.prepare('SELECT status FROM asaas_payments WHERE asaas_id = ?').get('pay_nosecret').status, 'PENDING');
      assert.equal(outboxFor('pay_nosecret').length, 0);
      const audits = db.prepare("SELECT details_json FROM security_audit_logs WHERE event_type = 'WEBHOOK_INVALID_SIGNATURE'").all();
      assert.ok(audits.some((a) => String(a.details_json).includes('secret_not_configured')));
      assert.ok(config.validateEnvironment().warnings.some((w) => w.includes('ASAAS_WEBHOOK_SECRET')));
    } finally {
      config.asaasWebhookSecret = original;
    }
  });

  test('2. token ausente ou errado: 401 sem gravação', async () => {
    const r1 = await post(evt('evt_badtoken_1', 'PAYMENT_RECEIVED', 'pay_badtoken', 'RECEIVED'), {});
    const r2 = await post(evt('evt_badtoken_2', 'PAYMENT_RECEIVED', 'pay_badtoken', 'RECEIVED'), { 'asaas-access-token': 'whsec_errado' });
    assert.equal(r1.status, 401);
    assert.equal(r2.status, 401);
    assert.equal(count('SELECT COUNT(*) n FROM asaas_webhook_events WHERE payment_id = ?', 'pay_badtoken'), 0);
    assert.equal(count('SELECT COUNT(*) n FROM asaas_payments WHERE asaas_id = ?', 'pay_badtoken'), 0);
  });

  test('3. falha na gravação: 500, rollback completo e reenvio posterior é processado', async () => {
    seedPayment('pay_dbfail');
    db.exec('ALTER TABLE notification_outbox RENAME TO notification_outbox_off');
    let r;
    try {
      r = await post(evt('evt_dbfail_1', 'PAYMENT_RECEIVED', 'pay_dbfail', 'RECEIVED'));
    } finally {
      db.exec('ALTER TABLE notification_outbox_off RENAME TO notification_outbox');
    }
    assert.equal(r.status, 500);
    assert.equal(r.body.error, 'Falha ao registrar evento Asaas.');
    // Nada parcial: evento não registrado e cobrança intacta.
    assert.equal(count('SELECT COUNT(*) n FROM asaas_webhook_events WHERE event_id = ?', 'evt_dbfail_1'), 0);
    const before = db.prepare('SELECT status, paid_at FROM asaas_payments WHERE asaas_id = ?').get('pay_dbfail');
    assert.equal(before.status, 'PENDING');
    assert.equal(before.paid_at, null);

    // O Asaas reenvia o mesmo evento: agora é processado normalmente.
    const retry = await post(evt('evt_dbfail_1', 'PAYMENT_RECEIVED', 'pay_dbfail', 'RECEIVED'));
    assert.equal(retry.status, 200);
    assert.equal(retry.body.duplicate, false);
    assert.equal(db.prepare('SELECT status FROM asaas_payments WHERE asaas_id = ?').get('pay_dbfail').status, 'RECEIVED');
    assert.equal(outboxFor('pay_dbfail').length, 1);
  });

  test('4. evento repetido (mesmo id): processa uma vez e enfileira uma mensagem', async () => {
    seedPayment('pay_dup');
    const body = evt('evt_dup_1', 'PAYMENT_RECEIVED', 'pay_dup', 'RECEIVED');
    const r1 = await post(body);
    const r2 = await post(body);
    const r3 = await post(body);
    assert.deepEqual([r1.status, r2.status, r3.status], [200, 200, 200]);
    assert.equal(r1.body.duplicate, false);
    assert.equal(r2.body.duplicate, true);
    assert.equal(r3.body.duplicate, true);
    assert.equal(count('SELECT COUNT(*) n FROM asaas_webhook_events WHERE event_id = ?', 'evt_dup_1'), 1);
    assert.equal(outboxFor('pay_dup').length, 1);
  });

  test('5. PAYMENT_CONFIRMED seguido de PAYMENT_RECEIVED: atualiza estado, uma única mensagem', async () => {
    seedPayment('pay_card', { value: 197 });
    const c = await post(evt('evt_card_confirmed', 'PAYMENT_CONFIRMED', 'pay_card', 'CONFIRMED', 197));
    assert.equal(c.status, 200);
    const afterConfirmed = db.prepare('SELECT status, paid_at FROM asaas_payments WHERE asaas_id = ?').get('pay_card');
    assert.equal(afterConfirmed.status, 'CONFIRMED');
    assert.ok(afterConfirmed.paid_at);

    const r = await post(evt('evt_card_received', 'PAYMENT_RECEIVED', 'pay_card', 'RECEIVED', 197));
    assert.equal(r.status, 200);
    assert.equal(r.body.duplicate, false);
    const afterReceived = db.prepare('SELECT status, paid_at FROM asaas_payments WHERE asaas_id = ?').get('pay_card');
    assert.equal(afterReceived.status, 'RECEIVED');
    assert.equal(afterReceived.paid_at, afterConfirmed.paid_at);
    assert.equal(count('SELECT COUNT(*) n FROM asaas_webhook_events WHERE payment_id = ?', 'pay_card'), 2);
    const rows = outboxFor('pay_card');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].recipient, FAKE_PHONE);
    assert.match(rows[0].message_text, /R\$ 197,00/);

    // Fora de ordem: CONFIRMED depois de RECEIVED não rebaixa o estado.
    seedPayment('pay_ooo');
    await post(evt('evt_ooo_received', 'PAYMENT_RECEIVED', 'pay_ooo', 'RECEIVED'));
    await post(evt('evt_ooo_confirmed', 'PAYMENT_CONFIRMED', 'pay_ooo', 'CONFIRMED'));
    assert.equal(db.prepare('SELECT status FROM asaas_payments WHERE asaas_id = ?').get('pay_ooo').status, 'RECEIVED');
    assert.equal(outboxFor('pay_ooo').length, 1);
  });

  test('6. falha no envio do WhatsApp: webhook já respondeu 200, outbox tenta de novo e envia uma vez', async () => {
    seedPayment('pay_wafail');
    const r = await post(evt('evt_wafail_1', 'PAYMENT_RECEIVED', 'pay_wafail', 'RECEIVED'));
    assert.equal(r.status, 200);
    db.prepare("UPDATE notification_outbox SET status = 'HOLD' WHERE dedupe_key <> 'asaas:payment_paid:pay_wafail' AND status = 'PENDING'").run();

    const calls = [];
    const failing = async (to) => { calls.push(to); throw new Error('WhatsApp sem socket conectado.'); };
    const t0 = 1_000_000;
    const at = (t) => () => t;
    const first = await notificationOutbox.processOnce({ send: failing, clock: at(t0) });
    assert.equal(first.sent, 0);
    assert.equal(first.failed, 1);
    let row = outboxFor('pay_wafail')[0];
    assert.equal(row.status, 'PENDING');
    assert.equal(row.attempts, 1);
    assert.match(row.last_error, /sem socket/);
    assert.equal(row.next_attempt_at, t0 + notificationOutbox.backoffMs(1));

    // Antes do backoff vencer, não tenta de novo.
    const early = await notificationOutbox.processOnce({ send: failing, clock: at(t0 + 1000) });
    assert.equal(early.sent + early.failed, 0);

    const ok = async (to) => { calls.push(to); return 'msg_ficticia'; };
    const second = await notificationOutbox.processOnce({ send: ok, clock: at(row.next_attempt_at) });
    assert.equal(second.sent, 1);
    row = outboxFor('pay_wafail')[0];
    assert.equal(row.status, 'SENT');
    assert.equal(row.attempts, 2);
    assert.deepEqual(calls, [FAKE_PHONE, FAKE_PHONE]);

    // Depois de SENT, nada é reenviado.
    const third = await notificationOutbox.processOnce({ send: ok, clock: at(row.next_attempt_at + 10 * 3600 * 1000) });
    assert.equal(third.sent, 0);

    // Esgotadas as tentativas, a linha vai para FAILED.
    db.prepare(`INSERT INTO notification_outbox (dedupe_key, recipient, message_text) VALUES ('teste:esgota', ?, 'x')`).run(FAKE_PHONE);
    const res = await notificationOutbox.processOnce({ send: failing, clock: at(t0), maxAttempts: 1 });
    assert.equal(res.failed, 1);
    assert.equal(db.prepare("SELECT status FROM notification_outbox WHERE dedupe_key = 'teste:esgota'").get().status, 'FAILED');
  });

  test('7. envio fora da requisição: WhatsApp travado não segura a resposta do webhook', async () => {
    db.prepare("UPDATE notification_outbox SET status = 'HOLD' WHERE status = 'PENDING'").run();
    seedPayment('pay_async');
    let release;
    const sendCalls = [];
    const hanging = (to) => { sendCalls.push(to); return new Promise((r) => { release = r; }); };
    notificationOutbox.start({ send: hanging, intervalMs: 60 * 60 * 1000 });
    try {
      const started = Date.now();
      const r = await post(evt('evt_async_1', 'PAYMENT_RECEIVED', 'pay_async', 'RECEIVED'));
      assert.equal(r.status, 200);
      assert.ok(Date.now() - started < 1000, 'resposta não pode esperar o envio');
      await new Promise((res) => setTimeout(res, 50));
      assert.deepEqual(sendCalls, [FAKE_PHONE]);
      assert.equal(outboxFor('pay_async')[0].status, 'SENDING');
      release('msg_ficticia');
      await new Promise((res) => setTimeout(res, 50));
      assert.equal(outboxFor('pay_async')[0].status, 'SENT');
    } finally {
      notificationOutbox.stop();
    }
  });

  test('8. envio estrito sem socket lança erro (o envio legado apenas ignorava)', async () => {
    await assert.rejects(() => whatsappClient.sendWhatsAppMessageStrict(FAKE_PHONE, 'x'), /sem socket/);
    await assert.rejects(() => whatsappClient.sendWhatsAppMessageStrict('123', 'x'), /Destinatário inválido/);
  });
});
