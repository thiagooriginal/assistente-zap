'use strict';

// Testa o filtro de entrada do listener messages.upsert em src/whatsapp/client.js
// com mensagens simuladas. Baileys, banco, config e fluxos de atendimento são
// substituídos por stubs: nada conecta ao WhatsApp nem toca em data/ ou .env.
// Números usados são fictícios (prefixo 5500000000...).

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');

const { isIndividualChatJid } = require('../src/whatsapp/jidFilter');

const CLIENT_PATH = path.resolve(__dirname, '../src/whatsapp/client.js');

const calls = { dbPrepare: [], dbRun: [], findActiveLead: [], handleLeadMessage: [], handleIncomingMessage: [] };
let activeLead = null;
let upsertHandler = null;

function resetCalls() {
  for (const k of Object.keys(calls)) calls[k].length = 0;
  activeLead = null;
}

const fakeSock = {
  user: { id: '5500000000000:1@s.whatsapp.net' },
  ev: {
    on(event, handler) {
      if (event === 'messages.upsert') upsertHandler = handler;
    },
  },
  sendMessage: async () => ({ key: { id: 'sent' } }),
};

const stubs = {
  '@whiskeysockets/baileys': {
    default: () => fakeSock,
    useMultiFileAuthState: async () => ({ state: {}, saveCreds() {} }),
    DisconnectReason: { loggedOut: 401 },
    fetchLatestBaileysVersion: async () => ({ version: [2, 3000, 0], isLatest: true }),
  },
  pino: () => ({}),
  'qrcode-terminal': { generate() {} },
  qrcode: { toFile: async () => {} },
  '../config': {
    authDir: path.join(os.tmpdir(), 'raia-test-auth-inexistente'),
    authorizedPhone: '',
    pausePersonalAssistant: false,
  },
  '../database/db': {
    prepare(sql) {
      calls.dbPrepare.push(sql);
      return {
        get: () => undefined,
        run: (...args) => calls.dbRun.push(args),
      };
    },
  },
  './messageHandler': {
    handleIncomingMessage: async (_sock, msg) => calls.handleIncomingMessage.push(msg.key.remoteJid),
  },
  '../services/reminderService': { startReminderJob() {} },
  '../services/agentChatService': {
    findActiveLead: (sender, jid) => {
      calls.findActiveLead.push(jid);
      return activeLead;
    },
    handleLeadMessage: async (_sock, msg) => {
      calls.handleLeadMessage.push(msg.key.remoteJid);
      return true;
    },
  },
};

let idSeq = 0;
function makeMsg(remoteJid, extra = {}) {
  idSeq += 1;
  return {
    key: { remoteJid, fromMe: false, id: `MSG${idSeq}`, ...(extra.key || {}) },
    message: { conversation: 'oi, quero agendar' },
    messageTimestamp: Math.floor(Date.now() / 1000),
    ...(extra.participant ? { participant: extra.participant } : {}),
  };
}

async function upsert(messages) {
  await upsertHandler({ messages, type: 'notify' });
}

const NON_INDIVIDUAL = [
  ['grupo', '120363000000000001@g.us'],
  ['grupo antigo', '5500000000001-1600000000@g.us'],
  ['canal (newsletter)', '120363000000000002@newsletter'],
  ['status broadcast', 'status@broadcast'],
  ['lista de transmissão', '1600000000@broadcast'],
  ['jid vazio', ''],
  ['jid ausente', undefined],
];

test.before(async () => {
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) {
      const fromClient = parent && parent.filename === CLIENT_PATH;
      const isPackage = !request.startsWith('.');
      if (isPackage || fromClient) return stubs[request];
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  const origLog = console.log;
  console.log = () => {};
  try {
    const client = require(CLIENT_PATH);
    await client.startWhatsAppBot();
  } finally {
    console.log = origLog;
    Module._load = originalLoad;
  }
  assert.equal(typeof upsertHandler, 'function', 'listener messages.upsert não foi registrado');
});

test.beforeEach(() => resetCalls());

test('isIndividualChatJid aceita apenas @s.whatsapp.net e @lid', () => {
  assert.equal(isIndividualChatJid('5500000000001@s.whatsapp.net'), true);
  assert.equal(isIndividualChatJid('5500000000001:12@s.whatsapp.net'), true);
  assert.equal(isIndividualChatJid('100000000000001@lid'), true);
  assert.equal(isIndividualChatJid('100000000000001:3@lid'), true);
  for (const [, jid] of NON_INDIVIDUAL) assert.equal(isIndividualChatJid(jid), false, String(jid));
  assert.equal(isIndividualChatJid('@s.whatsapp.net'), false);
  assert.equal(isIndividualChatJid('@lid'), false);
  assert.equal(isIndividualChatJid('120363000000000001@g.us@lid'), false);
  assert.equal(isIndividualChatJid(null), false);
  assert.equal(isIndividualChatJid(123), false);
});

for (const [label, jid] of NON_INDIVIDUAL) {
  test(`listener ignora ${label} antes de gravar, consultar leads ou atender`, async () => {
    activeLead = { agent_key: 'jessica' }; // mesmo com lead "ativo", nada pode rodar
    await upsert([
      makeMsg(jid, { participant: '5500000000002@s.whatsapp.net' }),
      makeMsg(jid, { key: { fromMe: true }, participant: '5500000000000@s.whatsapp.net' }),
    ]);
    assert.deepEqual(calls.dbPrepare, [], 'não deve tocar no banco');
    assert.deepEqual(calls.dbRun, [], 'não deve gravar a mensagem');
    assert.deepEqual(calls.findActiveLead, [], 'não deve consultar leads');
    assert.deepEqual(calls.handleLeadMessage, [], 'não deve chamar o agente');
    assert.deepEqual(calls.handleIncomingMessage, [], 'não deve chamar o assistente pessoal');
  });
}

test('conversa individual @s.whatsapp.net continua sendo gravada e atendida', async () => {
  const jid = '5500000000003@s.whatsapp.net';
  await upsert([makeMsg(jid)]);
  assert.equal(calls.dbRun.length, 1);
  assert.equal(calls.dbRun[0][1], jid);
  assert.deepEqual(calls.findActiveLead, [jid]);
  assert.deepEqual(calls.handleIncomingMessage, [jid]);
});

test('conversa individual @lid continua sendo gravada e atendida', async () => {
  const jid = '100000000000004@lid';
  await upsert([makeMsg(jid)]);
  assert.equal(calls.dbRun.length, 1);
  assert.equal(calls.dbRun[0][1], jid);
  assert.deepEqual(calls.findActiveLead, [jid]);
  assert.deepEqual(calls.handleIncomingMessage, [jid]);
});

test('lead individual ativo segue para o agente', async () => {
  activeLead = { agent_key: 'jessica', agent_name: 'Jéssica' };
  const jid = '100000000000005:2@lid';
  await upsert([makeMsg(jid)]);
  assert.deepEqual(calls.findActiveLead, [jid]);
  assert.deepEqual(calls.handleLeadMessage, [jid]);
  assert.deepEqual(calls.handleIncomingMessage, []);
});

test('lote misto: só as individuais passam', async () => {
  const individual = ['5500000000006@s.whatsapp.net', '100000000000007@lid'];
  await upsert([
    makeMsg('120363000000000001@g.us'),
    makeMsg(individual[0]),
    makeMsg('status@broadcast'),
    makeMsg('120363000000000002@newsletter'),
    makeMsg(individual[1]),
  ]);
  assert.deepEqual(calls.dbRun.map((a) => a[1]), individual);
  assert.deepEqual(calls.findActiveLead, individual);
  assert.deepEqual(calls.handleIncomingMessage, individual);
});

test('payload sem array de mensagens não derruba o listener', async () => {
  await upsertHandler({ messages: undefined, type: 'notify' });
  assert.deepEqual(calls.dbPrepare, []);
});
