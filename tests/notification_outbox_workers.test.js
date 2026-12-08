// Outbox com processos reais compartilhando o mesmo arquivo SQLite:
// retomada após queda/reinício e dois workers concorrentes.
// Banco temporário isolado; destinatários fictícios (DDD 00).
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'raia-outbox-workers-'));
process.env.DB_PATH = path.join(tempDir, 'outbox_workers_test.db');
process.env.NODE_ENV = 'test';
process.env.HOMOLOGACAO = 'true';
delete process.env.AUTHORIZED_PHONE;

const db = require('../src/database/db');
const notificationOutbox = require('../src/services/notificationOutbox');

const CHILD = path.join(__dirname, 'helpers', 'outboxWorkerChild.js');
const fakePhone = (n) => `55009${String(n).padStart(8, '0')}`;

function runChild(env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CHILD], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, out, err }));
  });
}

const readLog = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean) : []);
const row = (key) => db.prepare('SELECT * FROM notification_outbox WHERE dedupe_key = ?').get(key);

describe('Outbox: reinício e concorrência entre processos', () => {
  before(() => {
    assert.ok(notificationOutbox.SEND_TIMEOUT_MS < notificationOutbox.STALE_LOCK_MS);
  });

  after(() => {
    try { db.close(); } catch (_) {}
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (_) {}
  });

  test('1. queda no meio do envio e reinício: pendentes saem no boot; a travada só após a trava expirar', async () => {
    const log = path.join(tempDir, 'restart.log');
    for (const k of ['r1', 'r2', 'r3']) {
      notificationOutbox.enqueue({ dedupeKey: `restart:${k}`, recipient: fakePhone(k.slice(1)), messageText: 'teste' });
    }

    // Processo A reivindica r1, trava no envio e morre.
    const crash = await runChild({ CHILD_MODE: 'crash', SEND_LOG: log });
    assert.equal(crash.code, 9, crash.err);
    const stuck = row('restart:r1');
    assert.equal(stuck.status, 'SENDING');
    assert.ok(stuck.locked_by);
    assert.equal(row('restart:r2').status, 'PENDING');

    // Processo B sobe (boot): envia r2 e r3; r1 tem trava recente e não é tocada.
    const boot = await runChild({ CHILD_MODE: 'restart', SEND_LOG: log });
    assert.equal(boot.code, 0, boot.err);
    assert.equal(row('restart:r1').status, 'SENDING');
    assert.equal(row('restart:r2').status, 'SENT');
    assert.equal(row('restart:r3').status, 'SENT');

    // Processo C roda depois que a trava de r1 expirou: r1 volta e é enviada.
    const later = await runChild({
      CHILD_MODE: 'restart',
      SEND_LOG: log,
      NOW_OFFSET_MS: String(notificationOutbox.STALE_LOCK_MS + 1000),
    });
    assert.equal(later.code, 0, later.err);
    const r1 = row('restart:r1');
    assert.equal(r1.status, 'SENT');
    assert.equal(r1.locked_by, null);

    const recipients = readLog(log).map((l) => l.split(' ')[1]);
    assert.deepEqual(recipients.sort(), [fakePhone(1), fakePhone(2), fakePhone(3)].sort());
  });

  test('2. dois workers ao mesmo tempo: cada notificação é enviada exatamente uma vez', async () => {
    const log = path.join(tempDir, 'concurrent.log');
    const N = 40;
    for (let i = 0; i < N; i++) {
      notificationOutbox.enqueue({ dedupeKey: `conc:${i}`, recipient: fakePhone(1000 + i), messageText: 'teste' });
    }

    const startAt = String(Date.now() + 1500);
    const env = { CHILD_MODE: 'worker', SEND_LOG: log, SEND_DELAY_MS: '15', START_AT: startAt };
    const [a, b] = await Promise.all([runChild(env), runChild(env)]);
    assert.equal(a.code, 0, a.err);
    assert.equal(b.code, 0, b.err);

    const lines = readLog(log);
    const recipients = lines.map((l) => l.split(' ')[1]);
    assert.equal(recipients.length, N, 'nenhum envio duplicado ou perdido');
    assert.equal(new Set(recipients).size, N);

    // O dotenv pode escrever no stdout; o resultado é a última linha JSON.
    const lastJson = (out) => JSON.parse(out.split(/\r?\n/).filter((l) => l.trim().startsWith('{')).pop());
    const sentA = lastJson(a.out).sent;
    const sentB = lastJson(b.out).sent;
    assert.equal(sentA + sentB, N);
    assert.ok(sentA > 0 && sentB > 0, `os dois workers devem ter participado (A=${sentA}, B=${sentB})`);
    console.log(`[concorrência] worker A enviou ${sentA}, worker B enviou ${sentB}, total ${N}, duplicados 0`);

    const statuses = db.prepare("SELECT status, COUNT(*) n FROM notification_outbox WHERE dedupe_key LIKE 'conc:%' GROUP BY status").all();
    assert.deepEqual(statuses.map((s) => ({ ...s })), [{ status: 'SENT', n: N }]);
  });

  test('3. envio que trava além do timeout libera a linha antes da trava expirar', async () => {
    notificationOutbox.enqueue({ dedupeKey: 'timeout:1', recipient: fakePhone(9001), messageText: 'teste' });
    db.prepare("UPDATE notification_outbox SET status = 'HOLD' WHERE status = 'PENDING' AND dedupe_key <> 'timeout:1'").run();
    const res = await notificationOutbox.processOnce({ send: () => new Promise(() => {}), sendTimeoutMs: 50 });
    assert.deepEqual(res, { sent: 0, failed: 1 });
    const r = row('timeout:1');
    assert.equal(r.status, 'PENDING');
    assert.equal(r.locked_by, null);
    assert.match(r.last_error, /excedeu 50 ms/);
  });

  test('4. worker sem a trava não conclui a linha de outro worker', async () => {
    notificationOutbox.enqueue({ dedupeKey: 'owner:1', recipient: fakePhone(9002), messageText: 'teste' });
    db.prepare("UPDATE notification_outbox SET status = 'HOLD' WHERE status = 'PENDING' AND dedupe_key <> 'owner:1'").run();
    // Durante o envio do worker X, a linha é tomada por outro worker (trava trocada).
    const res = await notificationOutbox.processOnce({
      workerId: 'worker-x',
      send: async () => {
        db.prepare("UPDATE notification_outbox SET locked_by = 'worker-y' WHERE dedupe_key = 'owner:1'").run();
      },
    });
    assert.equal(res.sent, 1);
    const r = row('owner:1');
    assert.equal(r.status, 'SENDING', 'X não pode marcar SENT numa linha travada por Y');
    assert.equal(r.locked_by, 'worker-y');
  });
});
