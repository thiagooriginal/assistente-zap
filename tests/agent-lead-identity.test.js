'use strict';

// Associação de lead pela identidade do remetente (agentChatService.findActiveLead).
// Usa o db.js real sobre um SQLite temporário. Config, Gemini e Baileys são stubs:
// nada lê .env, data/ ou credenciais, e nada acessa a rede.
// Todos os números e LIDs são fictícios.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'raia-lead-identity-'));
const authDir = path.join(tmp, 'auth');
fs.mkdirSync(authDir);

const configStub = {
  dbPath: path.join(tmp, 'test.db'),
  authDir,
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

const origLog = console.log;
console.log = () => {};
const db = require('../src/database/db');
const agent = require('../src/services/agentChatService');
console.log = origLog;

// Contato A e contato B: mesmo sufixo de 8 dígitos (98765432), DDDs diferentes.
const PHONE_A = '5511998765432';
const PHONE_B = '5521998765432';
const LID_A = '100000000000001'; // tem vínculo confiável com A
const LID_SEM_VINCULO = '100000000000002';
const LID_SUFIXO_A = '100000098765432'; // termina com o sufixo de A, sem vínculo

// Internacional: lead cadastrado com DDI (Reino Unido) e LID vinculado a ele.
const PHONE_UK = '447700900123';
const LID_UK = '100000000000003';
// JID americano de 11 dígitos (+1 495 555-0123) e lead brasileiro cadastrado como
// número local com os mesmos 11 dígitos (DDD 14). Não são a mesma pessoa.
const JID_US = '14955550123';
const PHONE_BR_LOCAL_IGUAL_US = '14955550123';

function insertLead(name, phone) {
  return db.prepare("INSERT INTO leads (name, phone, agent_key, agent_name, status) VALUES (?, ?, 'SALON', 'Jéssica', 'SENT')")
    .run(name, phone).lastInsertRowid;
}

// Registro legado: gravado sem a coluna origin_verified, como no banco antigo
// (o ALTER TABLE ... DEFAULT 0 deixa as linhas existentes com 0).
function insertLegacyMessage(leadId, phone, role, content) {
  db.prepare("INSERT INTO agent_messages (lead_id, phone, agent_key, role, content) VALUES (?, ?, 'SALON', ?, ?)")
    .run(leadId, phone, role, content);
}

let leadA;
let leadB;
let leadUk;
let leadBrLocal;

test.before(() => {
  leadA = insertLead('Contato A', PHONE_A);
  leadB = insertLead('Contato B', PHONE_B);
  leadUk = insertLead('Contato UK', PHONE_UK);
  leadBrLocal = insertLead('Contato BR local', PHONE_BR_LOCAL_IGUAL_US);
  // Histórico legado no telefone de A, incluindo o que o código antigo podia ter
  // gravado vindo de outro remetente (ex.: grupo ou contato com o mesmo sufixo).
  insertLegacyMessage(leadA, PHONE_A, 'user', 'legado-nao-verificado: mensagem de outro remetente gravada no lead A.');
  insertLegacyMessage(leadA, PHONE_A, 'assistant', 'legado-nao-verificado: resposta antiga do agente para essa mensagem.');
  agent.recordMessage(leadA, PHONE_A, 'SALON', 'user', 'segredo-do-A: quero luzes na sexta.', { originVerified: true });
  agent.recordMessage(leadB, PHONE_B, 'SALON', 'user', 'segredo-do-B: quero corte no sábado.', { originVerified: true });
  fs.writeFileSync(path.join(authDir, `lid-mapping-${LID_A}_reverse.json`), JSON.stringify(PHONE_A));
  fs.writeFileSync(path.join(authDir, `lid-mapping-${LID_UK}_reverse.json`), JSON.stringify(PHONE_UK));
  // Lead mais recente de um terceiro: o antigo fallback de 24h o entregaria a qualquer um.
  insertLead('Lead Recente Terceiro', '5531987654321');
});

test.after(() => {
  try { db.close(); } catch (_) {}
  fs.rmSync(tmp, { recursive: true, force: true });
});

const idOf = (lead) => (lead ? lead.id : null);

test('contato A é associado só ao próprio lead', () => {
  assert.equal(idOf(agent.findActiveLead(PHONE_A, `${PHONE_A}@s.whatsapp.net`)), leadA);
  assert.equal(idOf(agent.findActiveLead('', `${PHONE_A}:7@s.whatsapp.net`)), leadA, 'JID com aparelho');
  assert.equal(idOf(agent.findActiveLead('', '551198765432@s.whatsapp.net')), leadA, 'JID antigo sem o nono dígito');
});

test('contato B é associado só ao próprio lead', () => {
  assert.equal(idOf(agent.findActiveLead(PHONE_B, `${PHONE_B}@s.whatsapp.net`)), leadB);
});

test('dois números com o mesmo sufixo não se misturam', () => {
  assert.notEqual(idOf(agent.findActiveLead('', `${PHONE_A}@s.whatsapp.net`)), leadB);
  assert.notEqual(idOf(agent.findActiveLead('', `${PHONE_B}@s.whatsapp.net`)), leadA);
  // Terceiro número com o mesmo sufixo e sem lead próprio.
  assert.equal(agent.findActiveLead('', '5541998765432@s.whatsapp.net'), null);
  // Fixo (8 dígitos começando com 2-5) nunca é igualado a um celular com nono dígito.
  assert.notEqual(agent.storedPhoneKey('5511932345678'), agent.storedPhoneKey('551132345678'));
});

test('remetente desconhecido não recebe lead de ninguém (sem fallback do lead recente)', () => {
  assert.equal(agent.findActiveLead('5599900000000', '5599900000000@s.whatsapp.net'), null);
  assert.equal(agent.findActiveLead('', ''), null);
});

test('LID com vínculo confiável chega ao lead do telefone vinculado', () => {
  assert.equal(idOf(agent.findActiveLead('', `${LID_A}@lid`)), leadA);
  assert.equal(idOf(agent.findActiveLead('', `${LID_A}:3@lid`)), leadA);
});

test('LID sem vínculo não é associado, mesmo com telefone no parâmetro ou sufixo coincidente', () => {
  assert.equal(agent.findActiveLead('', `${LID_SEM_VINCULO}@lid`), null);
  assert.equal(agent.findActiveLead(PHONE_A, `${LID_SEM_VINCULO}@lid`), null, 'phoneNumber não substitui o JID');
  assert.equal(agent.findActiveLead(LID_SUFIXO_A, `${LID_SUFIXO_A}@lid`), null);
});

test('telefone autorizado não abre o lead de outro contato', () => {
  configStub.authorizedPhone = `${PHONE_A},${LID_SEM_VINCULO}`;
  try {
    assert.equal(agent.findActiveLead('', `${LID_SEM_VINCULO}@lid`), null);
    assert.equal(agent.findActiveLead('', '5599900000000@s.whatsapp.net'), null);
    assert.equal(idOf(agent.findActiveLead('', `${PHONE_A}@s.whatsapp.net`)), leadA);
  } finally {
    configStub.authorizedPhone = '';
  }
});

test('JIDs que não são conversa individual não têm identidade', () => {
  for (const jid of ['120363000000000001@g.us', 'status@broadcast', '120363000000000002@newsletter', `${PHONE_A}`, '@s.whatsapp.net']) {
    assert.equal(agent.resolveSenderPhoneKey(PHONE_A, jid), '', jid);
  }
});

test('histórico: cada contato vê só o próprio', () => {
  const histA = agent.getRecentHistory(PHONE_A).map((h) => h.content).join('\n');
  const histB = agent.getRecentHistory(PHONE_B).map((h) => h.content).join('\n');
  assert.match(histA, /segredo-do-A/);
  assert.doesNotMatch(histA, /segredo-do-B/);
  assert.match(histB, /segredo-do-B/);
  assert.doesNotMatch(histB, /segredo-do-A/);
  assert.deepEqual(agent.getRecentHistory('5541998765432'), []);
});

function fakeSock() {
  const sent = [];
  return {
    sent,
    sendPresenceUpdate: async () => {},
    sendMessage: async (jid, content) => { sent.push({ jid, content }); return { key: { id: `OUT${sent.length}-${jid}` } }; },
  };
}
const msgFrom = (jid, text, id) => ({ key: { remoteJid: jid, fromMe: false, id }, message: { conversation: text } });

test('remetente excluído não recebe resposta comercial por telefone ou LID', async (t) => {
  const envName = 'COMMERCIAL_DEMO_EXCLUDED_PHONE';
  const previousValue = process.env[envName];
  process.env[envName] = PHONE_A;
  t.after(() => {
    if (previousValue === undefined) delete process.env[envName];
    else process.env[envName] = previousValue;
  });

  geminiCalls.length = 0;
  const sock = fakeSock();
  for (const jid of [`${PHONE_A}@s.whatsapp.net`, '551198765432@s.whatsapp.net', `${LID_A}@lid`]) {
    assert.equal(agent.findActiveLead(PHONE_A, jid), null);
    assert.equal(await agent.handleLeadMessage(sock, msgFrom(jid, 'oi', 'IN-TEST'), PHONE_A), false);
  }
  assert.equal(geminiCalls.length, 0);
  assert.deepEqual(sock.sent, []);
  assert.equal(idOf(agent.findActiveLead('', `${PHONE_B}@s.whatsapp.net`)), leadB);
});

test('atendimento de A usa só o contexto de A e responde para A', async () => {
  geminiCalls.length = 0;
  const sock = fakeSock();
  const ok = await agent.handleLeadMessage(sock, msgFrom(`${LID_A}@lid`, 'oi, tudo bem?', 'IN-A'), PHONE_A);
  assert.equal(ok, true);
  assert.equal(geminiCalls.length, 1);
  assert.match(geminiCalls[0], /segredo-do-A/);
  assert.doesNotMatch(geminiCalls[0], /segredo-do-B|Terceiro|legado-nao-verificado/);
  assert.deepEqual(sock.sent.map((s) => s.jid), [`${LID_A}@lid`]);
});

test('atendimento de B usa só o contexto de B', async () => {
  geminiCalls.length = 0;
  const sock = fakeSock();
  const ok = await agent.handleLeadMessage(sock, msgFrom(`${PHONE_B}@s.whatsapp.net`, 'oi', 'IN-B'), PHONE_B);
  assert.equal(ok, true);
  assert.match(geminiCalls[0], /segredo-do-B/);
  assert.doesNotMatch(geminiCalls[0], /segredo-do-A/);
  assert.deepEqual(sock.sent.map((s) => s.jid), [`${PHONE_B}@s.whatsapp.net`]);
});

test('desconhecido e LID sem vínculo não são atendidos nem recebem contexto', async () => {
  geminiCalls.length = 0;
  const sock = fakeSock();
  assert.equal(await agent.handleLeadMessage(sock, msgFrom('5599900000000@s.whatsapp.net', 'oi', 'IN-X'), '5599900000000'), false);
  assert.equal(await agent.handleLeadMessage(sock, msgFrom(`${LID_SEM_VINCULO}@lid`, 'oi', 'IN-Y'), LID_SEM_VINCULO), false);
  assert.equal(geminiCalls.length, 0, 'Gemini não pode receber histórico de ninguém');
  assert.deepEqual(sock.sent, []);
});

// ---------- Regressão: telefone internacional ----------

test('telefone do WhatsApp preserva o DDI; 55 só vale para número local do cadastro', () => {
  assert.equal(agent.whatsappPhoneKey(PHONE_UK), PHONE_UK);
  assert.equal(agent.whatsappPhoneKey(JID_US), JID_US, 'JID de 11 dígitos não ganha 55');
  assert.equal(agent.whatsappPhoneKey(`${JID_US}:4@s.whatsapp.net`), JID_US);
  assert.equal(agent.storedPhoneKey(PHONE_BR_LOCAL_IGUAL_US), `55${PHONE_BR_LOCAL_IGUAL_US}`, 'cadastro local recebe 55');
  assert.equal(agent.storedPhoneKey(PHONE_UK), PHONE_UK, 'cadastro com DDI fica como está');
});

test('lead internacional é associado pelo JID e pelo LID vinculado', () => {
  assert.equal(idOf(agent.findActiveLead('', `${PHONE_UK}@s.whatsapp.net`)), leadUk);
  assert.equal(idOf(agent.findActiveLead('', `${LID_UK}@lid`)), leadUk);
});

test('JID internacional de 11 dígitos não cai no lead brasileiro cadastrado como local', () => {
  assert.equal(agent.findActiveLead('', `${JID_US}@s.whatsapp.net`), null);
  assert.notEqual(idOf(agent.findActiveLead('', `${JID_US}@s.whatsapp.net`)), leadBrLocal);
  // O lead brasileiro continua acessível pelo próprio JID (com 55).
  assert.equal(idOf(agent.findActiveLead('', `55${PHONE_BR_LOCAL_IGUAL_US}@s.whatsapp.net`)), leadBrLocal);
});

// ---------- Regressão: histórico legado sem origem verificada ----------

test('histórico legado continua no banco, mas fica fora do contexto', () => {
  const noBanco = db.prepare('SELECT content, origin_verified FROM agent_messages WHERE lead_id = ? ORDER BY id').all(leadA);
  const legado = noBanco.filter((r) => /legado-nao-verificado/.test(r.content));
  assert.equal(legado.length, 2, 'legado preservado');
  assert.ok(legado.every((r) => r.origin_verified === 0), 'legado marcado como não verificado');

  const contexto = agent.getRecentHistory(PHONE_A).map((h) => h.content).join('\n');
  assert.match(contexto, /segredo-do-A/);
  assert.doesNotMatch(contexto, /legado-nao-verificado/);
});

test('registro sem flag é não verificado por padrão e não entra no contexto', () => {
  agent.recordMessage(leadB, PHONE_B, 'SALON', 'user', 'sem-flag: gravado sem originVerified.');
  const contexto = agent.getRecentHistory(PHONE_B).map((h) => h.content).join('\n');
  assert.doesNotMatch(contexto, /sem-flag/);
  const row = db.prepare("SELECT origin_verified FROM agent_messages WHERE content LIKE 'sem-flag:%'").get();
  assert.equal(row.origin_verified, 0);
});

test('fluxo corrigido grava a conversa como verificada, e ela passa a compor o contexto', async () => {
  geminiCalls.length = 0;
  const antes = db.prepare('SELECT MAX(id) AS id FROM agent_messages').get().id;
  const ok = await agent.handleLeadMessage(fakeSock(), msgFrom(`${PHONE_UK}@s.whatsapp.net`, 'hello, any slot on friday?', 'IN-UK'), '');
  assert.equal(ok, true);
  const novos = db.prepare('SELECT role, origin_verified FROM agent_messages WHERE id > ? ORDER BY id').all(antes);
  assert.deepEqual(novos.map((r) => [r.role, r.origin_verified]), [['user', 1], ['assistant', 1]]);
  const contexto = agent.getRecentHistory(PHONE_UK).map((h) => h.content).join('\n');
  assert.match(contexto, /any slot on friday/);
});
