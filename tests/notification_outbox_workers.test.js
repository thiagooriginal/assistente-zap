// Outbox: horários reais, timeout como resultado indeterminado, reinício e
// concorrência entre processos reais que compartilham o mesmo arquivo SQLite.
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

// O dotenv pode escrever no stdout; o resultado é a última linha JSON.
const lastJson = (out) => JSON.parse(out.split(/\r?\n/).filter((l) => l.trim().startsWith('{')).pop());
const readLog = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean) : []);
const row = (key) => db.prepare('SELECT * FROM notification_outbox WHERE dedupe_key = ?').get(key);

// Isola cada teste: tira da fila tudo que estiver PENDING de testes anteriores.
function holdOthers(prefix) {
  db.prepare("UPDATE notification_outbox SET status = 'HOLD' WHERE status = 'PENDING' AND dedupe_key NOT LIKE ?").run(`${prefix}%`);
}

describe('Outbox: horários, resultado indeterminado, reinício e concorrência', () => {
  before(() => {
    assert.ok(notificationOutbox.SEND_TIMEOUT_MS < notificationOutbox.STALE_LOCK_MS);
  });

  after(() => {
    try { db.close(); } catch (_) {}
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (_) {}
  });

  test('1. horário real: trava com o horário da reivindicação e nova tentativa contada da falha', async () => {
    notificationOutbox.enqueue({ dedupeKey: 'clock:a', recipient: fakePhone(1), messageText: 'x' });
    notificationOutbox.enqueue({ dedupeKey: 'clock:b', recipient: fakePhone(2), messageText: 'x' });
    holdOthers('clock:');
    let now = 5_000_000;
    const clock = () => now;
    let lockedAtB = null;
    const send = async (to) => {
      if (to === fakePhone(1)) { now += 7_000; return 'ok'; } // 1º envio leva 7 s
      lockedAtB = row('clock:b').locked_at;
      now += 4_000; // 2º envio falha 4 s depois de reivindicado
      throw new Error('WhatsApp sem socket conectado.');
    };
    const res = await notificationOutbox.processOnce({ send, clock });
    assert.equal(res.sent, 1);
    assert.equal(res.failed, 1);
    assert.equal(lockedAtB, 5_007_000, 'trava de b = momento em que b foi reivindicada, não o início do lote');
    assert.equal(row('clock:b').next_attempt_at, 5_011_000 + notificationOutbox.backoffMs(1), 'prazo contado do momento da falha');
  });

  test('2. sucesso tardio: fica UNCERTAIN, não é reenviada e é registrada como SENT', async () => {
    notificationOutbox.enqueue({ dedupeKey: 'late-ok:1', recipient: fakePhone(10), messageText: 'x' });
    holdOthers('late-ok:');
    const deliveries = [];
    let finish;
    const send = (to) => new Promise((resolve) => { finish = () => { deliveries.push(to); resolve('id'); }; });

    const r1 = await notificationOutbox.processOnce({ send, sendTimeoutMs: 30 });
    assert.equal(r1.uncertain, 1);
    assert.equal(row('late-ok:1').status, 'UNCERTAIN');

    // Rodadas seguintes, inclusive bem depois do prazo de nova tentativa, não reenviam.
    const r2 = await notificationOutbox.processOnce({ send, sendTimeoutMs: 30, clock: () => Date.now() + 2 * 3600 * 1000, staleLockMs: 24 * 3600 * 1000 });
    assert.equal(r2.sent + r2.uncertain + r2.failed, 0);
    assert.equal(row('late-ok:1').status, 'UNCERTAIN');

    finish();
    await notificationOutbox.waitForLateSettlements();
    const done = row('late-ok:1');
    assert.equal(done.status, 'SENT');
    assert.equal(done.locked_by, null);
    assert.deepEqual(deliveries, [fakePhone(10)]);
  });

  test('3. falha tardia comprovada: volta para a fila a partir da falha e é reenviada uma vez', async () => {
    notificationOutbox.enqueue({ dedupeKey: 'late-fail:1', recipient: fakePhone(20), messageText: 'x' });
    holdOthers('late-fail:');
    let fail;
    const send = () => new Promise((_, reject) => { fail = () => reject(new Error('WhatsApp sem socket conectado.')); });
    let now = 9_000_000;
    const clock = () => now;

    const r1 = await notificationOutbox.processOnce({ send, sendTimeoutMs: 30, clock });
    assert.equal(r1.uncertain, 1);
    assert.equal(row('late-fail:1').status, 'UNCERTAIN');

    now = 9_120_000; // a falha chega 2 min depois
    fail();
    await notificationOutbox.waitForLateSettlements();
    const pending = row('late-fail:1');
    assert.equal(pending.status, 'PENDING');
    assert.equal(pending.attempts, 1);
    assert.equal(pending.next_attempt_at, 9_120_000 + notificationOutbox.backoffMs(1));

    const deliveries = [];
    const ok = async (to) => { deliveries.push(to); return 'id'; };
    const r2 = await notificationOutbox.processOnce({ send: ok, clock: () => pending.next_attempt_at });
    assert.equal(r2.sent, 1);
    assert.equal(row('late-fail:1').status, 'SENT');
    assert.deepEqual(deliveries, [fakePhone(20)]);
  });

  test('4. erro ambíguo (outcome unknown) vai para REVIEW sem nova tentativa', async () => {
    notificationOutbox.enqueue({ dedupeKey: 'ambig:1', recipient: fakePhone(30), messageText: 'x' });
    holdOthers('ambig:');
    const send = async () => { const e = new Error('Timed Out'); e.outcome = 'unknown'; throw e; };
    const r = await notificationOutbox.processOnce({ send });
    assert.equal(r.review, 1);
    const rv = row('ambig:1');
    assert.equal(rv.status, 'REVIEW');
    assert.match(rv.last_error, /Timed Out/);
    const again = await notificationOutbox.processOnce({ send, clock: () => Date.now() + 24 * 3600 * 1000 });
    assert.equal(again.sent + again.failed + again.review + again.uncertain, 0);
  });

  test('5. notificação travada não impede as demais do lote', async () => {
    for (const k of [1, 2, 3]) notificationOutbox.enqueue({ dedupeKey: `stuck:${k}`, recipient: fakePhone(40 + k), messageText: 'x' });
    holdOthers('stuck:');
    const delivered = [];
    let release;
    const send = (to) => (to === fakePhone(41)
      ? new Promise((resolve) => { release = () => resolve('id'); })
      : Promise.resolve(delivered.push(to)));
    const started = Date.now();
    const r = await notificationOutbox.processOnce({ send, sendTimeoutMs: 50 });
    assert.ok(Date.now() - started < 1000);
    assert.equal(r.uncertain, 1);
    assert.equal(r.sent, 2);
    assert.deepEqual(delivered, [fakePhone(42), fakePhone(43)]);
    assert.equal(row('stuck:1').status, 'UNCERTAIN');
    // Libera o envio travado para não deixar resultado tardio pendente no processo.
    release();
    await notificationOutbox.waitForLateSettlements();
    assert.equal(row('stuck:1').status, 'SENT');
  });

  test('6. reinício com resultado indeterminado: vai para REVIEW, sem reenvio; as pendentes saem', async () => {
    const log = path.join(tempDir, 'restart.log');
    const phones = { s: fakePhone(501), t: fakePhone(502), p1: fakePhone(503), p2: fakePhone(504) };
    for (const k of Object.keys(phones)) {
      notificationOutbox.enqueue({ dedupeKey: `restart:${k}`, recipient: phones[k], messageText: 'x' });
    }
    holdOthers('restart:');

    // A morre com a 1ª notificação em SENDING (envio em andamento).
    const a = await runChild({ CHILD_MODE: 'crash', SEND_LOG: log });
    assert.equal(a.code, 9, a.err);
    assert.equal(row('restart:s').status, 'SENDING');

    // B passa do timeout (UNCERTAIN) e morre.
    const b = await runChild({ CHILD_MODE: 'timeout-crash', SEND_LOG: log });
    assert.equal(b.code, 9, b.err);
    assert.equal(row('restart:t').status, 'UNCERTAIN');

    // Reinício depois que as travas expiraram.
    await sleep(300);
    const boot = await runChild({ CHILD_MODE: 'restart', SEND_LOG: log, STALE_LOCK_MS: '200' });
    assert.equal(boot.code, 0, boot.err);

    for (const k of ['s', 't']) {
      const rv = row(`restart:${k}`);
      assert.equal(rv.status, 'REVIEW', `restart:${k} deve ficar em REVIEW`);
      assert.match(rv.last_error, /indeterminado/);
    }
    assert.equal(row('restart:p1').status, 'SENT');
    assert.equal(row('restart:p2').status, 'SENT');
    const sentTo = readLog(log).map((l) => l.split(' ')[1]);
    assert.deepEqual(sentTo.sort(), [phones.p1, phones.p2].sort(), 'só as duas pendentes foram enviadas');

    // Um novo reinício também não reenvia as que estão em REVIEW.
    const boot2 = await runChild({ CHILD_MODE: 'restart', SEND_LOG: log, STALE_LOCK_MS: '200' });
    assert.equal(boot2.code, 0, boot2.err);
    assert.equal(readLog(log).length, 2);
  });

  test('7. dono vivo ainda registra sucesso tardio mesmo depois de a linha ir para REVIEW', async () => {
    notificationOutbox.enqueue({ dedupeKey: 'owner-late:1', recipient: fakePhone(60), messageText: 'x' });
    holdOthers('owner-late:');
    let finish;
    const send = () => new Promise((resolve) => { finish = () => resolve('id'); });
    await notificationOutbox.processOnce({ send, sendTimeoutMs: 30, workerId: 'worker-dono' });
    // Outro worker vê a trava velha e move para REVIEW.
    await notificationOutbox.processOnce({ send, workerId: 'worker-outro', staleLockMs: 0, clock: () => Date.now() + 10 });
    assert.equal(row('owner-late:1').status, 'REVIEW');
    finish();
    await notificationOutbox.waitForLateSettlements();
    assert.equal(row('owner-late:1').status, 'SENT');
  });

  test('8. lote longo disputado por dois workers: envio único, nenhuma trava tomada como velha', async () => {
    const log = path.join(tempDir, 'long-batch.log');
    const N = 40;
    for (let i = 0; i < N; i++) {
      notificationOutbox.enqueue({ dedupeKey: `long:${i}`, recipient: fakePhone(1000 + i), messageText: 'x' });
    }
    holdOthers('long:');

    // Cada worker pega o lote inteiro (40) com 25 ms por envio: o lote dura
    // ~0,5 s, mais que o dobro da expiração da trava (200 ms). Com o horário do
    // início do lote na trava, as últimas linhas pareceriam velhas para o outro.
    const env = {
      CHILD_MODE: 'worker',
      SEND_LOG: log,
      SEND_DELAY_MS: '25',
      BATCH_LIMIT: '100',
      STALE_LOCK_MS: '200',
      SEND_TIMEOUT_MS: '150',
      START_AT: String(Date.now() + 1500),
    };
    const [a, b] = await Promise.all([runChild(env), runChild(env)]);
    assert.equal(a.code, 0, a.err);
    assert.equal(b.code, 0, b.err);

    const recipients = readLog(log).map((l) => l.split(' ')[1]);
    assert.equal(recipients.length, N, 'nenhum envio duplicado ou perdido');
    assert.equal(new Set(recipients).size, N);

    const ra = lastJson(a.out);
    const rb = lastJson(b.out);
    assert.equal(ra.sent + rb.sent, N);
    assert.equal(ra.movedToReview + rb.movedToReview, 0, 'nenhuma trava viva tratada como velha');
    assert.ok(ra.sent > 0 && rb.sent > 0, `os dois workers devem ter participado (A=${ra.sent}, B=${rb.sent})`);
    console.log(`[lote longo] worker A enviou ${ra.sent}, worker B enviou ${rb.sent}, total ${N}, duplicados 0, REVIEW 0`);

    const statuses = db.prepare("SELECT status, COUNT(*) n FROM notification_outbox WHERE dedupe_key LIKE 'long:%' GROUP BY status").all();
    assert.deepEqual(statuses.map((s) => ({ ...s })), [{ status: 'SENT', n: N }]);
  });

  test('9. seleção desatualizada: A não envia linha que B já tentou e reagendou; a próxima falha conta a 2ª tentativa', async () => {
    const log = path.join(tempDir, 'stale-select.log');
    notificationOutbox.enqueue({ dedupeKey: 'stale:a0', recipient: fakePhone(7000), messageText: 'x' });
    notificationOutbox.enqueue({ dedupeKey: 'stale:x', recipient: fakePhone(7001), messageText: 'x' });
    holdOthers('stale:');

    const sendsByA = [];
    let bResult = null;
    // A seleciona [a0, x] e pega a0. Durante o envio de a0, o worker B (outro
    // processo) pega x, falha e agenda o backoff. Depois A retoma o lote em x.
    const sendA = async (to) => {
      sendsByA.push(to);
      if (to === fakePhone(7000)) {
        const b = await runChild({ CHILD_MODE: 'fail', SEND_LOG: log });
        assert.equal(b.code, 0, b.err);
        bResult = lastJson(b.out);
      }
      return 'id';
    };
    const resA = await notificationOutbox.processOnce({ send: sendA, workerId: 'worker-A' });

    assert.equal(bResult.failed, 1, 'B deve ter tentado x e falhado');
    assert.deepEqual(readLog(log).map((l) => l.split(' ')[1]), [fakePhone(7001)]);
    assert.deepEqual(sendsByA, [fakePhone(7000)], 'A não pode chamar o envio de x antes do vencimento');
    assert.equal(resA.sent, 1);
    assert.equal(resA.failed, 0);

    const afterB = row('stale:x');
    assert.equal(afterB.status, 'PENDING');
    assert.equal(afterB.attempts, 1);
    assert.equal(afterB.locked_by, null);
    assert.ok(afterB.next_attempt_at > Date.now(), 'backoff de B ainda não venceu');

    // Depois do vencimento, a próxima falha registra a 2ª tentativa com o backoff dela.
    const failAt = afterB.next_attempt_at;
    const failing = async () => { throw new Error('WhatsApp sem socket conectado.'); };
    const resLater = await notificationOutbox.processOnce({ send: failing, workerId: 'worker-A', clock: () => failAt });
    assert.equal(resLater.failed, 1);
    const afterSecond = row('stale:x');
    assert.equal(afterSecond.status, 'PENDING');
    assert.equal(afterSecond.attempts, 2);
    assert.equal(afterSecond.next_attempt_at, failAt + notificationOutbox.backoffMs(2));
    assert.equal(notificationOutbox.backoffMs(2), 2 * notificationOutbox.backoffMs(1));
  });

  test('10. worker sem a trava não conclui a linha de outro worker', async () => {
    notificationOutbox.enqueue({ dedupeKey: 'owner:1', recipient: fakePhone(9002), messageText: 'x' });
    holdOthers('owner:');
    const res = await notificationOutbox.processOnce({
      workerId: 'worker-x',
      send: async () => {
        db.prepare("UPDATE notification_outbox SET locked_by = 'worker-y' WHERE dedupe_key = 'owner:1'").run();
      },
    });
    assert.equal(res.sent, 0);
    const r = row('owner:1');
    assert.equal(r.status, 'SENDING', 'X não pode marcar SENT numa linha travada por Y');
    assert.equal(r.locked_by, 'worker-y');
  });
});
