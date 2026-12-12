'use strict';

// Migração de agent_messages.origin_verified sobre um banco no esquema antigo.
// Cria um SQLite temporário com leads/agent_messages exatamente como em origin/main
// (55c91dd), sem origin_verified e já com registros fictícios. Depois carrega o
// db.js atual, que executa a inicialização e as migrações sobre esse arquivo.
// Config, Gemini e Baileys são stubs: nada lê .env, data/ ou credenciais.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'raia-migration-'));
const dbPath = path.join(tmp, 'legacy.db');

const PHONE_A = '5511998765432';
const PHONE_B = '5521998765432';

// 1. Banco no esquema antigo, com registros fictícios.
const LEGACY = [
  { lead: 'A', phone: PHONE_A, role: 'assistant', content: 'legado-1: boas-vindas antigas para A.' },
  { lead: 'A', phone: PHONE_A, role: 'user', content: 'legado-2: mensagem de outro remetente gravada no lead A.' },
  { lead: 'B', phone: PHONE_B, role: 'user', content: 'legado-3: mensagem antiga de B.' },
];
{
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    CREATE TABLE leads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT,
      phone TEXT NOT NULL,
      agent_key TEXT,
      agent_name TEXT,
      status TEXT DEFAULT 'SENT',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE agent_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lead_id INTEGER,
      phone TEXT NOT NULL,
      agent_key TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
  `);
  const ids = {
    A: legacy.prepare("INSERT INTO leads (name, phone, agent_key, agent_name, status) VALUES ('Contato A', ?, 'SALON', 'Jéssica', 'ACTIVE')").run(PHONE_A).lastInsertRowid,
    B: legacy.prepare("INSERT INTO leads (name, phone, agent_key, agent_name, status) VALUES ('Contato B', ?, 'SALON', 'Jéssica', 'ACTIVE')").run(PHONE_B).lastInsertRowid,
  };
  const ins = legacy.prepare("INSERT INTO agent_messages (lead_id, phone, agent_key, role, content) VALUES (?, ?, 'SALON', ?, ?)");
  for (const r of LEGACY) ins.run(ids[r.lead], r.phone, r.role, r.content);
  const cols = legacy.prepare('PRAGMA table_info(agent_messages)').all().map((c) => c.name);
  assert.ok(!cols.includes('origin_verified'), 'pré-condição: esquema antigo sem origin_verified');
  legacy.close();
}

// 2. Inicialização do banco do commit atual sobre o arquivo antigo.
const configStub = {
  dbPath,
  authDir: path.join(tmp, 'auth'),
  authorizedPhone: '',
  googleTokenPath: path.join(tmp, 'google_token_inexistente.json'),
  geminiApiKey: 'gemini-stub-local',
};
const geminiCalls = [];
class FakeGenAI {
  getGenerativeModel() {
    return {
      generateContent: async (req) => {
        geminiCalls.push(JSON.stringify(req.contents));
        return { response: { candidates: [{ finishReason: 'STOP' }], text: () => 'Resposta simulada do agente.' } };
      },
    };
  }
}
function stubModule(resolvedPath, exports) {
  require.cache[resolvedPath] = { id: resolvedPath, filename: resolvedPath, loaded: true, exports, children: [], paths: [] };
}
stubModule(require.resolve('../src/config'), configStub);
stubModule(require.resolve('@google/generative-ai'), { GoogleGenerativeAI: FakeGenAI });
stubModule(require.resolve('@whiskeysockets/baileys'), { downloadMediaMessage: async () => Buffer.alloc(0) });

const migrationLogs = [];
const origLog = console.log;
console.log = (...a) => migrationLogs.push(a.join(' '));
const db = require('../src/database/db');
const agent = require('../src/services/agentChatService');
console.log = origLog;

test.after(() => {
  try { db.close(); } catch (_) {}
  fs.rmSync(tmp, { recursive: true, force: true });
});

const contextOf = (phone) => agent.getRecentHistory(phone).map((h) => h.content);

test('a inicialização cria origin_verified em agent_messages', () => {
  const col = db.prepare('PRAGMA table_info(agent_messages)').all().find((c) => c.name === 'origin_verified');
  assert.ok(col, 'coluna criada');
  assert.equal(col.notnull, 1);
  assert.equal(String(col.dflt_value), '0');
  assert.ok(migrationLogs.some((l) => l.includes('Adicionada coluna origin_verified na tabela agent_messages')));
});

test('registros antigos continuam no banco, intactos e com origin_verified = 0', () => {
  const rows = db.prepare('SELECT phone, role, content, origin_verified FROM agent_messages ORDER BY id').all();
  assert.equal(rows.length, LEGACY.length);
  assert.deepEqual(rows.map((r) => r.content), LEGACY.map((r) => r.content));
  assert.ok(rows.every((r) => r.origin_verified === 0));
});

test('logo após a migração, nenhum registro antigo entra no contexto', () => {
  assert.deepEqual(contextOf(PHONE_A), []);
  assert.deepEqual(contextOf(PHONE_B), []);
});

test('boas-vindas gravadas como hoje (sem flag) ficam com 0 e fora do contexto', () => {
  agent.recordMessage(1, PHONE_A, 'SALON', 'assistant', 'boas-vindas-novas: Olá, Contato A!');
  const row = db.prepare("SELECT origin_verified FROM agent_messages WHERE content LIKE 'boas-vindas-novas:%'").get();
  assert.equal(row.origin_verified, 0);
  assert.deepEqual(contextOf(PHONE_A), []);
});

test('mensagens novas com origem verificada entram no contexto; o legado não', async () => {
  const sent = [];
  const sock = {
    sendPresenceUpdate: async () => {},
    sendMessage: async (jid, content) => { sent.push(jid); return { key: { id: `OUT-${sent.length}` } }; },
  };
  const msg = { key: { remoteJid: `${PHONE_A}@s.whatsapp.net`, fromMe: false, id: 'IN-A-1' }, message: { conversation: 'nova-verificada: tem horário sexta?' } };

  geminiCalls.length = 0;
  assert.equal(await agent.handleLeadMessage(sock, msg, PHONE_A), true);
  assert.deepEqual(sent, [`${PHONE_A}@s.whatsapp.net`]);
  assert.doesNotMatch(geminiCalls[0], /legado-|boas-vindas-novas/, 'Gemini não recebe legado nem registro não verificado');

  const novos = db.prepare("SELECT role, origin_verified FROM agent_messages WHERE id > (SELECT id FROM agent_messages WHERE content LIKE 'boas-vindas-novas:%') ORDER BY id").all();
  assert.deepEqual(novos.map((r) => [r.role, r.origin_verified]), [['user', 1], ['assistant', 1]]);

  const ctx = contextOf(PHONE_A);
  assert.deepEqual(ctx, ['nova-verificada: tem horário sexta?', 'Resposta simulada do agente.']);
  assert.deepEqual(contextOf(PHONE_B), [], 'B continua sem contexto');

  const total = db.prepare('SELECT COUNT(*) AS n FROM agent_messages WHERE origin_verified = 0').get().n;
  assert.equal(total, LEGACY.length + 1, 'legado e boas-vindas continuam no banco');
});
