const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const tempDbPath = path.join(
  os.tmpdir(),
  `test-jessica-exact-time-${Date.now()}-${Math.random().toString(36).slice(2)}.db`
);

process.env.DB_PATH = tempDbPath;
process.env.NODE_ENV = 'test';
process.env.HOMOLOGACAO = 'true';
process.env.APP_MODE = 'staging';
process.env.DISABLE_WHATSAPP = 'true';
process.env.DISABLE_WHATSAPP_BOT = 'true';
process.env.WA_SESSIONS_DISABLED = 'true';
process.env.PAUSE_PERSONAL_ASSISTANT = 'true';
process.env.ALLOW_SALON_WHATSAPP_TESTING = 'true';
process.env.SALON_TEST_ALLOWED_TENANTS = '808,809,810';
process.env.SALON_TEST_ALLOWED_PHONES = '5511999990808,5511999990809,5511999990810';
process.env.JESSICA_CONVERSATIONAL_V2 = 'true';
process.env.GEMINI_API_KEY = 'mock-gemini-key-test-pr8';

delete require.cache[require.resolve('../src/config')];
delete require.cache[require.resolve('../src/config/index')];
delete require.cache[require.resolve('../src/database/db')];

const db = require('../src/database/db');
const jessicaNluService = require('../src/services/jessicaNluService');
const salonIncomingDispatcher = require('../src/whatsapp/salonIncomingDispatcher');
const salonSessionManager = require('../src/whatsapp/salonSessionManager');
const salonAppointmentService = require('../src/services/salonAppointmentService');

salonSessionManager.isSalonRealWhatsAppAllowed = () => true;

function createMockSocket() {
  const sentMessages = [];
  return {
    user: { id: '5511988887777:1@s.whatsapp.net' },
    sendMessage: async (jid, content) => {
      sentMessages.push({ jid, text: content.text || '' });
      return { key: { id: `mock-${sentMessages.length}` } };
    },
    sentMessages,
  };
}

let msgSeq = 0;
function makeMsg(phone, text) {
  msgSeq += 1;
  return {
    key: {
      remoteJid: `${phone}@s.whatsapp.net`,
      fromMe: false,
      id: `msg-pr8-${msgSeq}`,
    },
    pushName: 'Mariana',
    message: { conversation: text },
  };
}

test('PR #8: data e horario explicitos ("segunda, 28/12, às 14h") tem prioridade sobre escolha da lista', async (t) => {
  const tenantId = 808;
  const customerPhone = '5511999990808';

  db.prepare(`
    INSERT INTO users (id, phone_number, name, role, plan, trial_ends_at)
    VALUES (?, '5511988887777', 'Salão Teste PR8', 'ADMIN', 'PRO', '2099-12-31T23:59:59Z')
  `).run(tenantId);
  const openingHours = JSON.stringify({
    timezone: 'America/Sao_Paulo',
    days: {
      0: { open: true, label: 'Domingo', start: '09:00', end: '19:00' },
      1: { open: true, label: 'Segunda-feira', start: '09:00', end: '19:00' },
      2: { open: true, label: 'Terça-feira', start: '09:00', end: '19:00' },
      3: { open: true, label: 'Quarta-feira', start: '09:00', end: '19:00' },
      4: { open: true, label: 'Quinta-feira', start: '09:00', end: '19:00' },
      5: { open: true, label: 'Sexta-feira', start: '09:00', end: '19:00' },
      6: { open: true, label: 'Sábado', start: '09:00', end: '19:00' },
    },
    pauses: [],
    exceptions: [],
  });
  db.prepare(`
    INSERT INTO client_salons (user_id, salon_name, phone, opening_hours, whatsapp_status)
    VALUES (?, 'Salão Teste PR8', '5511988887777', ?, 'CONNECTED')
  `).run(tenantId, openingHours);
  const svc = db.prepare(`
    INSERT INTO client_services (user_id, name, price, duration_min, active)
    VALUES (?, 'Corte Feminino', 90, 60, 1)
  `).run(tenantId);
  const st = db.prepare(`
    INSERT INTO client_staff (user_id, name, active)
    VALUES (?, 'Ana', 1)
  `).run(tenantId);
  db.prepare(`
    INSERT INTO client_service_staff (user_id, service_id, staff_id, confirmed)
    VALUES (?, ?, ?, 1)
  `).run(tenantId, Number(svc.lastInsertRowid), Number(st.lastInsertRowid));

  const origCheckSlot = salonAppointmentService.checkSlotAvailability;
  const checkedStarts = [];

  jessicaNluService.setMockNluHandler(({ text }) => {
    const low = text.toLowerCase();
    if (low.includes('corte')) {
      return {
        intent: 'SCHEDULE_INQUIRY',
        serviceName: 'Corte Feminino',
        staffName: 'Ana',
        datePreference: null,
        period: null,
        time: null,
        timeConstraint: null,
      };
    }
    return {
      intent: 'SLOT_SELECTION',
      serviceName: null,
      staffName: null,
      datePreference: null,
      period: null,
      time: null,
      timeConstraint: null,
    };
  });

  salonAppointmentService.checkSlotAvailability = async (uid, opts) => {
    checkedStarts.push(opts.startDt);
    return origCheckSlot(uid, opts);
  };

  t.after(() => {
    jessicaNluService.resetMockNluHandler();
    salonAppointmentService.checkSlotAvailability = origCheckSlot;
    salonIncomingDispatcher._resetForTesting();
    try { fs.rmSync(tempDbPath, { force: true }); } catch {}
  });

  salonIncomingDispatcher._resetForTesting();
  const sock = createMockSocket();

  // Turno 1: Jéssica apresenta dois ou mais horários disponíveis
  const ok1 = await salonIncomingDispatcher.dispatchMessage(tenantId, sock, makeMsg(customerPhone, 'Quero agendar corte feminino'));
  assert.equal(ok1, true);
  const sessionAfterTurn1 = salonIncomingDispatcher._getCustomerSessionForTesting(`${tenantId}:${customerPhone}`);
  assert.equal(sessionAfterTurn1.state, 'AWAITING_SLOT');
  assert.ok(sessionAfterTurn1.candidateSlots.length >= 2, 'Deve oferecer ao menos dois horários');

  // Limpa espião antes do Turno 2
  checkedStarts.length = 0;

  // Turno 2: Cliente informa data e horário explícitos contendo "segunda"
  const ok2 = await salonIncomingDispatcher.dispatchMessage(tenantId, sock, makeMsg(customerPhone, 'segunda, 28/12, às 14h'));
  assert.equal(ok2, true);
  const sessionAfterTurn2 = salonIncomingDispatcher._getCustomerSessionForTesting(`${tenantId}:${customerPhone}`);
  const lastReply = sock.sentMessages[sock.sentMessages.length - 1]?.text || '';

  assert.ok(
    checkedStarts.some((dt) => dt.endsWith('-12-28T14:00:00')),
    `Jéssica deveria consultar 28/12 às 14:00, mas consultou: ${JSON.stringify(checkedStarts)}`
  );
  assert.equal(sessionAfterTurn2.state, 'AWAITING_SLOT', 'Não deve pular direto para confirmação escolhendo a opção 2 da lista antiga');
  assert.match(sessionAfterTurn2.candidateSlots[0]?.date || '', /-12-28$/);
  assert.equal(sessionAfterTurn2.candidateSlots[0]?.time, '14:00');
  assert.match(lastReply, /Segunda-feira/i);
  assert.match(lastReply, /14h|14:00/);
});

function seedSalonWithoutMonday(tenantId, salonPhone) {
  db.prepare(`
    INSERT INTO users (id, phone_number, name, role, plan, trial_ends_at)
    VALUES (?, ?, ?, 'ADMIN', 'PRO', '2099-12-31T23:59:59Z')
  `).run(tenantId, salonPhone, `Salão Teste ${tenantId}`);
  const openingHours = JSON.stringify({
    timezone: 'America/Sao_Paulo',
    days: {
      0: { open: true, label: 'Domingo', start: '09:00', end: '19:00' },
      1: { open: false, label: 'Segunda-feira', start: '09:00', end: '19:00' },
      2: { open: true, label: 'Terça-feira', start: '09:00', end: '19:00' },
      3: { open: true, label: 'Quarta-feira', start: '09:00', end: '19:00' },
      4: { open: true, label: 'Quinta-feira', start: '09:00', end: '19:00' },
      5: { open: true, label: 'Sexta-feira', start: '09:00', end: '19:00' },
      6: { open: true, label: 'Sábado', start: '09:00', end: '19:00' },
    },
    pauses: [],
    exceptions: [],
  });
  db.prepare(`
    INSERT INTO client_salons (user_id, salon_name, phone, opening_hours, whatsapp_status)
    VALUES (?, ?, ?, ?, 'CONNECTED')
  `).run(tenantId, `Salão Teste ${tenantId}`, salonPhone, openingHours);
  const svc = db.prepare(`
    INSERT INTO client_services (user_id, name, price, duration_min, active)
    VALUES (?, 'Corte Feminino', 90, 60, 1)
  `).run(tenantId);
  const st = db.prepare(`
    INSERT INTO client_staff (user_id, name, active)
    VALUES (?, 'Ana', 1)
  `).run(tenantId);
  db.prepare(`
    INSERT INTO client_service_staff (user_id, service_id, staff_id, confirmed)
    VALUES (?, ?, ?, 1)
  `).run(tenantId, Number(svc.lastInsertRowid), Number(st.lastInsertRowid));
}

test('Fluxo V2: nova data ("na segunda, 28/12") sem vagas limpa opcoes antigas e nao pede confirmacao', async (t) => {
  const tenantId = 809;
  const customerPhone = '5511999990809';
  seedSalonWithoutMonday(tenantId, '5511988887809');

  const prevV2 = process.env.JESSICA_CONVERSATIONAL_V2;
  process.env.JESSICA_CONVERSATIONAL_V2 = 'true';

  jessicaNluService.setMockNluHandler(({ text }) => {
    const low = text.toLowerCase();
    if (low.includes('corte')) {
      return {
        intent: 'SCHEDULE_INQUIRY',
        serviceName: 'Corte Feminino',
        staffName: 'Ana',
        datePreference: null,
        period: null,
        time: null,
        timeConstraint: null,
      };
    }
    return {
      intent: 'SLOT_SELECTION',
      serviceName: null,
      staffName: null,
      datePreference: null,
      period: null,
      time: null,
      timeConstraint: null,
    };
  });

  t.after(() => {
    process.env.JESSICA_CONVERSATIONAL_V2 = prevV2;
    jessicaNluService.resetMockNluHandler();
    salonIncomingDispatcher._resetForTesting();
  });

  salonIncomingDispatcher._resetForTesting();
  const sock = createMockSocket();

  await salonIncomingDispatcher.dispatchMessage(tenantId, sock, makeMsg(customerPhone, 'Quero agendar corte feminino'));
  const session1 = salonIncomingDispatcher._getCustomerSessionForTesting(`${tenantId}:${customerPhone}`);
  assert.equal(session1.state, 'AWAITING_SLOT');
  assert.ok(session1.candidateSlots.length >= 2, 'Deve oferecer ao menos duas opções iniciais');

  await salonIncomingDispatcher.dispatchMessage(tenantId, sock, makeMsg(customerPhone, 'na segunda, 28/12'));
  const session2 = salonIncomingDispatcher._getCustomerSessionForTesting(`${tenantId}:${customerPhone}`);
  const lastReply = sock.sentMessages[sock.sentMessages.length - 1]?.text || '';

  assert.deepEqual(session2.candidateSlots, [], 'Opções antigas devem ser limpas');
  assert.equal(session2.state, 'AWAITING_SLOT');
  assert.match(lastReply, /Não encontrei horários disponíveis.*nessa data/i);
  assert.doesNotMatch(lastReply, /Posso confirmar|pode me informar seu nome|Encontrei esse horário/i);
});

test('Fluxo deterministico: nova data ("na segunda, 28/12") sem vagas limpa opcoes antigas e nao pede confirmacao', async (t) => {
  const tenantId = 810;
  const customerPhone = '5511999990810';
  seedSalonWithoutMonday(tenantId, '5511988887810');

  const prevV2 = process.env.JESSICA_CONVERSATIONAL_V2;
  process.env.JESSICA_CONVERSATIONAL_V2 = 'false';

  t.after(() => {
    process.env.JESSICA_CONVERSATIONAL_V2 = prevV2;
    salonIncomingDispatcher._resetForTesting();
  });

  salonIncomingDispatcher._resetForTesting();
  const sock = createMockSocket();

  await salonIncomingDispatcher.dispatchMessage(tenantId, sock, makeMsg(customerPhone, 'Quero agendar corte feminino'));
  const session1 = salonIncomingDispatcher._getCustomerSessionForTesting(`${tenantId}:${customerPhone}`);
  assert.equal(session1.state, 'AWAITING_SLOT');
  assert.ok(session1.candidateSlots.length >= 2, 'Deve oferecer ao menos duas opções iniciais');

  await salonIncomingDispatcher.dispatchMessage(tenantId, sock, makeMsg(customerPhone, 'na segunda, 28/12'));
  const session2 = salonIncomingDispatcher._getCustomerSessionForTesting(`${tenantId}:${customerPhone}`);
  const lastReply = sock.sentMessages[sock.sentMessages.length - 1]?.text || '';

  assert.deepEqual(session2.candidateSlots, [], 'Opções antigas devem ser limpas');
  assert.equal(session2.state, 'AWAITING_SLOT');
  assert.match(lastReply, /Não encontrei horários disponíveis.*nessa data/i);
  assert.doesNotMatch(lastReply, /Posso confirmar|pode me informar seu nome|Encontrei esse horário/i);
});
