const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const { DatabaseSync } = require('node:sqlite');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'raia-fix-admin-p0-'));
const tempDbPath = path.join(tempDir, 'test_p0.db');

process.env.DB_PATH = tempDbPath;
process.env.HOMOLOGACAO = 'true';
process.env.APP_MODE = 'staging';
process.env.NODE_ENV = 'test';
process.env.ADMIN_PASSWORD = 'StrongHomologAdminPass2026!@#';
process.env.SESSION_SECRET = 'StrongHomologSessionSecret2026_123456';
process.env.CLIENT_AUTH_SECRET = 'StrongHomologClientSecret2026_123456';
process.env.MFA_ENCRYPTION_KEY = 'StrongHomologMfaKeyIndependent2026_99';
process.env.ADMIN_MFA_ENABLED = 'true';
process.env.ADMIN_TOTP_SECRET = 'JBSWY3DPEHPK3PXP';
process.env.ASAAS_WEBHOOK_SECRET = 'whsec_test_p0_asaas_2026';
process.env.DISABLE_WHATSAPP = 'true';
process.env.DISABLE_WHATSAPP_BOT = 'true';

// Pre-seed legacy permanent magic_token before loading db.js to prove migration invalidates old tokens
const legacySeedDb = new DatabaseSync(tempDbPath);
legacySeedDb.exec(`
  CREATE TABLE users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    phone_number TEXT UNIQUE NOT NULL,
    name TEXT,
    role TEXT NOT NULL DEFAULT 'USER',
    plan TEXT NOT NULL DEFAULT 'FREE_TRIAL',
    trial_ends_at TEXT,
    magic_token TEXT UNIQUE,
    magic_token_expires_at TEXT,
    google_token TEXT,
    google_calendar_id TEXT DEFAULT 'primary',
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT DEFAULT CURRENT_TIMESTAMP
  );
  INSERT INTO users (phone_number, name, role, plan, magic_token, magic_token_expires_at)
  VALUES ('5511951364159', 'Administrador Legado', 'ADMIN', 'PRO', 'legacy-perm-admin-token-123', NULL);
  INSERT INTO users (phone_number, name, role, plan, magic_token, magic_token_expires_at)
  VALUES ('5511988887777', 'Cliente Legado', 'USER', 'PRO', 'legacy-perm-client-token-456', NULL);
`);
legacySeedDb.close();

const db = require('../src/database/db');
const userService = require('../src/services/userService');
const totpService = require('../src/services/totpService');
const aiService = require('../src/services/aiService');
const { app } = require('../src/server/app');

let server;
let baseUrl;
let geminiCalls = 0;
const origProcessText = aiService.processTextMessage;

function makeRequest(method, urlPath, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlPath, baseUrl);
    const payload = body === null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const reqHeaders = { ...headers };
    if (payload !== null && !reqHeaders['Content-Type']) {
      reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request(url, { method, headers: reqHeaders }, (res) => {
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(raw); } catch (_) {}
        resolve({ statusCode: res.statusCode, headers: res.headers, rawBody: raw, body: json || raw });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function parseSetCookies(setCookieArr = []) {
  const map = {};
  for (const line of (Array.isArray(setCookieArr) ? setCookieArr : [setCookieArr])) {
    const [pair] = String(line).split(';');
    const idx = pair.indexOf('=');
    if (idx > 0) map[pair.slice(0, idx).trim()] = decodeURIComponent(pair.slice(idx + 1).trim());
  }
  return map;
}

describe('Correção Definitiva Admin (main -> fix/admin-security-p0) — Homologação', () => {
  before(async () => {
    aiService.processTextMessage = async () => {
      geminiCalls++;
      return { intent: 'expense' };
    };
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    aiService.processTextMessage = origProcessText;
    if (server) await new Promise((resolve) => server.close(resolve));
    try { db.close(); } catch (_) {}
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (_) {}
  });

  test('1. Migração invalidou tokens permanentes legados da main', async () => {
    const admin = db.prepare("SELECT magic_token, session_token, session_mfa_verified FROM users WHERE phone_number = '5511951364159'").get();
    const client = db.prepare("SELECT magic_token, session_token FROM users WHERE phone_number = '5511988887777'").get();
    assert.equal(admin.magic_token, null);
    assert.equal(admin.session_token, null);
    assert.equal(admin.session_mfa_verified, 0);
    assert.equal(client.magic_token, null);

    const res1 = await makeRequest('GET', '/api/me', { Authorization: 'Bearer legacy-perm-admin-token-123' });
    assert.equal(res1.statusCode, 401);
    const res2 = await makeRequest('GET', '/auth/magic?token=legacy-perm-client-token-456');
    assert.equal(res2.statusCode, 401);
  });

  test('2. Senhas/PINs fixos, x-admin-key legado, Host: localhost e GET /admin auto-login são rejeitados', async () => {
    for (const badPass of ['admin123', '9513', 'admin', 'assistente-zap-sync', '5511951364159', '11951364159']) {
      const res = await makeRequest('POST', '/api/auth/admin-login', {}, { password: badPass });
      assert.equal(res.statusCode, 401, `Senha legada ${badPass} deve retornar 401`);
    }

    const adminPage = await makeRequest('GET', '/admin');
    assert.equal(adminPage.statusCode, 200);
    assert.equal(adminPage.headers['set-cookie'], undefined, 'GET /admin não pode emitir cookie de sessão');
    assert.equal(adminPage.rawBody.includes('fillAdminPass'), false);
    assert.equal(adminPage.rawBody.includes('admin123'), false);

    const resKey = await makeRequest('GET', '/api/admin/users', { 'x-admin-key': 'assistente-zap-sync' });
    assert.equal(resKey.statusCode, 401);

    const resQuery = await makeRequest('GET', '/api/expenses?adminKey=assistente-zap-sync');
    assert.equal(resQuery.statusCode, 401);

    const resLocal = await makeRequest('GET', '/api/me', { Host: 'localhost' });
    assert.equal(resLocal.statusCode, 401);
  });

  test('3. Rotas administrativas bloqueadas sem sessão válida e sem MFA', async () => {
    const adminRoutes = [
      ['GET', '/api/admin/users'],
      ['GET', '/api/admin/invites'],
      ['GET', '/api/admin/marketing/data'],
      ['GET', '/api/admin/leads'],
      ['GET', '/api/admin/business-analyses'],
      ['POST', '/api/admin/calendar/sync'],
      ['GET', '/api/admin/users-list'],
      ['POST', '/api/admin/fix-user-expense'],
      ['GET', '/api/asaas/status'],
      ['POST', '/api/asaas/create-pix'],
      ['POST', '/api/asaas/create-link'],
      ['GET', '/api/asaas/payments'],
      ['POST', '/api/assistant/toggle-pause'],
      ['GET', '/api/admin/security/audit-logs'],
    ];

    for (const [m, p] of adminRoutes) {
      const anon = await makeRequest(m, p);
      assert.equal(anon.statusCode, 401, `Anônimo em ${m} ${p} deve retornar 401`);
    }

    // Sessão admin sem MFA (mfaVerified: false) também deve ser bloqueada (403)
    const adminRow = db.prepare("SELECT id FROM users WHERE role = 'ADMIN' LIMIT 1").get();
    const preMfa = userService.createUserSession(adminRow.id, 1, { mfaVerified: false });
    for (const [m, p] of adminRoutes) {
      const res = await makeRequest(m, p, { Authorization: `Bearer ${preMfa.sessionToken}` });
      assert.equal(res.statusCode, 403, `Sessão pré-MFA em ${m} ${p} deve retornar 403`);
    }

    // /api/health é passivo e não vaza keyPrefix nem aciona Gemini
    const h = await makeRequest('GET', '/api/health');
    assert.equal(h.statusCode, 200);
    assert.equal(geminiCalls, 0);
    assert.equal(h.body.gemini.keyPrefix, undefined);
    assert.equal(h.body.whatsapp.phone, undefined);
  });

  test('4. Login do Admin com senha forte + MFA TOTP funciona e bloqueia SSRF', async () => {
    const step1 = await makeRequest('POST', '/api/auth/admin-login', {}, { password: process.env.ADMIN_PASSWORD });
    assert.equal(step1.statusCode, 200);
    assert.equal(step1.body.mfaRequired, true);
    assert.equal(step1.body.success, false);

    const badMfa = await makeRequest('POST', '/api/auth/admin-login', {}, { password: process.env.ADMIN_PASSWORD, mfaCode: '000000' });
    assert.equal(badMfa.statusCode, 401);

    const validCode = totpService.generateToken(process.env.ADMIN_TOTP_SECRET);
    const okLogin = await makeRequest('POST', '/api/auth/admin-login', {}, { password: process.env.ADMIN_PASSWORD, mfaCode: validCode });
    assert.equal(okLogin.statusCode, 200);
    assert.equal(okLogin.body.success, true);
    assert.equal(okLogin.body.mfaVerified, true);

    const setCookieHeader = okLogin.headers['set-cookie'] || [];
    assert.ok(setCookieHeader.some((c) => c.startsWith('auth_token=') && /HttpOnly/i.test(c) && /SameSite=Lax/i.test(c)));
    const cookies = parseSetCookies(setCookieHeader);
    assert.ok(cookies.csrf_token);

    const usersRes = await makeRequest('GET', '/api/admin/users', { Cookie: `auth_token=${cookies.auth_token}` });
    assert.equal(usersRes.statusCode, 200);
    assert.equal(usersRes.body.success, true);

    const ssrfRes = await makeRequest('POST', '/api/admin/analyze-business', {
      Cookie: `auth_token=${cookies.auth_token}; csrf_token=${cookies.csrf_token}`,
      'X-CSRF-Token': cookies.csrf_token,
    }, { url: 'http://[::1]:3333/' });
    assert.equal(ssrfRes.statusCode, 400);

    // Revogação de sessões invalida a sessão ativa imediatamente
    const revRes = await makeRequest('POST', '/api/admin/security/revoke-sessions', {
      Cookie: `auth_token=${cookies.auth_token}; csrf_token=${cookies.csrf_token}`,
      'X-CSRF-Token': cookies.csrf_token,
    }, { adminOnly: true });
    assert.equal(revRes.statusCode, 200);

    const afterRev = await makeRequest('GET', '/api/admin/users', { Cookie: `auth_token=${cookies.auth_token}` });
    assert.equal(afterRev.statusCode, 401);
  });

  test('5. Cliente legítimo acessa painel e funções financeiras, mas é bloqueado no admin', async () => {
    const client = db.prepare("SELECT * FROM users WHERE phone_number = '5511988887777'").get();
    const magic = userService.generateMagicToken(client.id, baseUrl, 15);

    const exchange = await makeRequest('GET', `/auth/magic?token=${magic.token}`);
    assert.equal(exchange.statusCode, 302);
    assert.equal(exchange.headers.location, '/dashboard');
    const cookies = parseSetCookies(exchange.headers['set-cookie']);
    assert.ok(cookies.auth_token);
    assert.ok(cookies.csrf_token);

    // Magic link é de uso único
    const replay = await makeRequest('GET', `/auth/magic?token=${magic.token}`);
    assert.equal(replay.statusCode, 401);

    const clientHeaders = {
      Cookie: `auth_token=${cookies.auth_token}; csrf_token=${cookies.csrf_token}`,
      'X-CSRF-Token': cookies.csrf_token,
    };

    // Acesso legítimo ao painel (/dashboard, /api/me) e funções financeiras
    const dash = await makeRequest('GET', '/dashboard', clientHeaders);
    assert.equal(dash.statusCode, 200);

    const me = await makeRequest('GET', '/api/me', clientHeaders);
    assert.equal(me.statusCode, 200);
    assert.equal(me.body.user.role, 'USER');

    const expPost = await makeRequest('POST', '/api/expenses', clientHeaders, {
      amount: 42.5,
      category: 'Alimentação',
      description: 'Almoço homologação',
      paymentMethod: 'Pix',
    });
    assert.equal(expPost.statusCode, 201);
    const expId = expPost.body.data.id;

    const expGet = await makeRequest('GET', '/api/expenses', clientHeaders);
    assert.equal(expGet.statusCode, 200);
    assert.ok(expGet.body.data.some((e) => e.id === expId));

    const expPut = await makeRequest('PUT', `/api/expenses/${expId}`, clientHeaders, { amount: 50 });
    assert.equal(expPut.statusCode, 200);

    const incPost = await makeRequest('POST', '/api/incomes', clientHeaders, {
      amount: 200,
      source: 'Serviço',
      category: 'Vendas',
    });
    assert.equal(incPost.statusCode, 201);

    const bal = await makeRequest('GET', '/api/balance', clientHeaders);
    assert.equal(bal.statusCode, 200);

    const stats = await makeRequest('GET', '/api/stats', clientHeaders);
    assert.equal(stats.statusCode, 200);

    const bill = await makeRequest('POST', '/api/bills', clientHeaders, {
      title: 'Internet',
      totalAmount: 100,
      installments: 1,
      firstDueDate: '2026-12-20',
    });
    assert.equal(bill.statusCode, 201);

    const billsGet = await makeRequest('GET', '/api/bills', clientHeaders);
    assert.equal(billsGet.statusCode, 200);

    const pixGet = await makeRequest('GET', '/api/pix', clientHeaders);
    assert.equal(pixGet.statusCode, 200);

    // Anti-CSRF bloqueia mutação com cookie sem X-CSRF-Token e Origin falsa
    const csrfBlocked = await makeRequest('POST', '/api/expenses', {
      Cookie: `auth_token=${cookies.auth_token}; csrf_token=${cookies.csrf_token}`,
      Origin: 'https://evil.example.com',
    }, { amount: 10, category: 'Teste' });
    assert.equal(csrfBlocked.statusCode, 403);

    // Cliente comum continua bloqueado no admin
    const adminBlocked = await makeRequest('GET', '/api/admin/users', clientHeaders);
    assert.equal(adminBlocked.statusCode, 403);
    const asaasBlocked = await makeRequest('GET', '/api/asaas/status', clientHeaders);
    assert.equal(asaasBlocked.statusCode, 403);
  });

  test('6. Sessões pré-MFA e magic-link são impedidas de cadastrar/substituir/confirmar autenticador; substituição exige fator atual', async () => {
    const adminRow = db.prepare("SELECT id FROM users WHERE role = 'ADMIN' LIMIT 1").get();

    // 6a. Sessão pré-MFA por senha NÃO pode chamar /mfa/setup, /mfa/verify-setup nem /mfa/initial-setup (MFA já existe)
    const preMfaPass = userService.createUserSession(adminRow.id, 1, { mfaVerified: false, authMethod: 'password' });
    for (const p of ['/api/admin/security/mfa/setup', '/api/admin/security/mfa/verify-setup', '/api/admin/security/mfa/initial-setup', '/api/admin/security/mfa/initial-verify']) {
      const r = await makeRequest('POST', p, { Authorization: `Bearer ${preMfaPass.sessionToken}` }, { password: process.env.ADMIN_PASSWORD, code: '123456' });
      assert.equal(r.statusCode, 403, `Sessão pré-MFA em ${p} deve retornar 403`);
    }

    // 6b. Sessão originada por link mágico NÃO pode chamar nenhum endpoint de cadastro/substituição/confirmação MFA
    const magic = userService.generateMagicToken(adminRow.id, baseUrl, 15);
    const magicEx = await makeRequest('GET', `/auth/magic?token=${magic.token}`);
    assert.equal(magicEx.statusCode, 302);
    const magicCookies = parseSetCookies(magicEx.headers['set-cookie']);
    const magicHeaders = {
      Cookie: `auth_token=${magicCookies.auth_token}; csrf_token=${magicCookies.csrf_token}`,
      'X-CSRF-Token': magicCookies.csrf_token,
    };
    for (const p of ['/api/admin/security/mfa/setup', '/api/admin/security/mfa/verify-setup', '/api/admin/security/mfa/initial-setup', '/api/admin/security/mfa/initial-verify']) {
      const r = await makeRequest('POST', p, magicHeaders, { password: process.env.ADMIN_PASSWORD, code: '123456' });
      assert.equal(r.statusCode, 403, `Sessão magic-link em ${p} deve retornar 403`);
    }

    // 6c. Sessão MFA verificada exige confirmação do fator atual para substituir autenticador
    const validCode = totpService.generateToken(process.env.ADMIN_TOTP_SECRET);
    const loginRes = await makeRequest('POST', '/api/auth/admin-login', {}, { password: process.env.ADMIN_PASSWORD, mfaCode: validCode });
    assert.equal(loginRes.statusCode, 200);
    const adminHeaders = { Authorization: `Bearer ${loginRes.body.token}` };

    const noCurrentFactor = await makeRequest('POST', '/api/admin/security/mfa/setup', adminHeaders, {});
    assert.equal(noCurrentFactor.statusCode, 403);
    assert.equal(noCurrentFactor.body.code, 'CURRENT_MFA_CONFIRMATION_REQUIRED');

    const badCurrentFactor = await makeRequest('POST', '/api/admin/security/mfa/setup', adminHeaders, { currentMfaCode: '000000' });
    assert.equal(badCurrentFactor.statusCode, 401);

    const okRotateSetup = await makeRequest('POST', '/api/admin/security/mfa/setup', adminHeaders, { currentMfaCode: validCode });
    assert.equal(okRotateSetup.statusCode, 200);
    assert.ok(okRotateSetup.body.secret);

    const newCode = totpService.generateToken(okRotateSetup.body.secret);
    const okRotateVerify = await makeRequest('POST', '/api/admin/security/mfa/verify-setup', adminHeaders, { code: newCode });
    assert.equal(okRotateVerify.statusCode, 200);
    assert.equal(okRotateVerify.body.mfaEnabled, true);
  });

  test('7. Criação de administrador sem AUTHORIZED_PHONE falha fechado sem telefone fixo', async () => {
    const config = require('../src/config');
    const prevAuthPhone = config.authorizedPhone;
    config.authorizedPhone = '';
    const savedAdmins = db.prepare("SELECT id, role FROM users WHERE role = 'ADMIN'").all();
    db.prepare("UPDATE users SET role = 'USER' WHERE role = 'ADMIN'").run();

    try {
      const res = await makeRequest('POST', '/api/auth/admin-login', {}, { password: process.env.ADMIN_PASSWORD });
      assert.equal(res.statusCode, 503);
      assert.equal(res.body.code, 'ADMIN_ACCOUNT_NOT_CONFIGURED');
    } finally {
      config.authorizedPhone = prevAuthPhone;
      for (const a of savedAdmins) {
        db.prepare('UPDATE users SET role = ? WHERE id = ?').run(a.role, a.id);
      }
    }
  });

  test('8. Conta USER com telefone em AUTHORIZED_PHONE recebe 403 nas rotas web admin (preservando isUserAdmin no WhatsApp)', async () => {
    const config = require('../src/config');
    const prevAuthPhone = config.authorizedPhone;
    const phoneInEnv = '5511966665555';
    config.authorizedPhone = phoneInEnv;

    const created = userService.getOrCreateUser({ phoneNumber: phoneInEnv, name: 'Usuario Autorizado WhatsApp' });
    const userRow = created.user;
    db.prepare("UPDATE users SET role = 'USER', plan = 'PRO' WHERE id = ?").run(userRow.id);
    const updatedUser = userService.getUserById(userRow.id);

    try {
      assert.equal(updatedUser.role, 'USER');
      assert.equal(userService.isUserAdmin(updatedUser), true, 'WhatsApp isUserAdmin deve preservar AUTHORIZED_PHONE');

      const sess = userService.createUserSession(updatedUser.id, 1, { mfaVerified: true, authMethod: 'magic' });
      const headers = { Authorization: `Bearer ${sess.sessionToken}` };

      for (const [m, p] of [
        ['GET', '/api/admin/users'],
        ['GET', '/api/asaas/status'],
        ['GET', '/api/admin/security/mfa/status'],
        ['POST', '/api/admin/security/mfa/setup'],
      ]) {
        const res = await makeRequest(m, p, headers, m === 'POST' ? {} : null);
        assert.equal(res.statusCode, 403, `USER em AUTHORIZED_PHONE deve receber 403 em ${m} ${p}`);
        assert.equal(res.body.code, 'FORBIDDEN_ADMIN_ONLY');
      }
    } finally {
      config.authorizedPhone = prevAuthPhone;
    }
  });

  test('9. Após confirmar autenticador individual, TOTP global e fator anterior são recusados no login, verificação e troca', async () => {
    const adminRow = db.prepare("SELECT * FROM users WHERE role = 'ADMIN' LIMIT 1").get();
    // Garante estado limpo sem autenticador individual antes do setup inicial com TOTP global
    db.prepare('UPDATE users SET totp_enabled = 0, totp_secret = NULL, totp_pending_secret = NULL WHERE id = ?').run(adminRow.id);

    const globalCode = totpService.generateToken(process.env.ADMIN_TOTP_SECRET);
    const initLogin = await makeRequest('POST', '/api/auth/admin-login', {}, { password: process.env.ADMIN_PASSWORD, mfaCode: globalCode });
    assert.equal(initLogin.statusCode, 200);
    const initHeaders = { Authorization: `Bearer ${initLogin.body.token}` };

    // Troca TOTP global -> autenticador individual A
    const setupA = await makeRequest('POST', '/api/admin/security/mfa/setup', initHeaders, { currentMfaCode: globalCode });
    assert.equal(setupA.statusCode, 200);
    const secretA = setupA.body.secret;
    const codeA = totpService.generateToken(secretA);
    const verifyA = await makeRequest('POST', '/api/admin/security/mfa/verify-setup', initHeaders, { code: codeA });
    assert.equal(verifyA.statusCode, 200);

    // TOTP global agora deve ser RECUSADO em login, /mfa/verify e /mfa/setup
    const globalLoginAfterA = await makeRequest('POST', '/api/auth/admin-login', {}, { password: process.env.ADMIN_PASSWORD, mfaCode: globalCode });
    assert.equal(globalLoginAfterA.statusCode, 401);

    const loginA = await makeRequest('POST', '/api/auth/admin-login', {}, { password: process.env.ADMIN_PASSWORD, mfaCode: codeA });
    assert.equal(loginA.statusCode, 200);
    const headersA = { Authorization: `Bearer ${loginA.body.token}` };

    const verifyGlobalAfterA = await makeRequest('POST', '/api/admin/security/mfa/verify', headersA, { code: globalCode });
    assert.equal(verifyGlobalAfterA.statusCode, 401);

    const setupGlobalAfterA = await makeRequest('POST', '/api/admin/security/mfa/setup', headersA, { currentMfaCode: globalCode });
    assert.equal(setupGlobalAfterA.statusCode, 401);

    // Troca autenticador individual A -> autenticador individual B
    const setupB = await makeRequest('POST', '/api/admin/security/mfa/setup', headersA, { currentMfaCode: codeA });
    assert.equal(setupB.statusCode, 200);
    const secretB = setupB.body.secret;
    const codeB = totpService.generateToken(secretB);
    const verifyB = await makeRequest('POST', '/api/admin/security/mfa/verify-setup', headersA, { code: codeB });
    assert.equal(verifyB.statusCode, 200);

    // Fator anterior (A) agora deve ser RECUSADO em login, /mfa/verify e /mfa/setup
    assert.equal((await makeRequest('POST', '/api/auth/admin-login', {}, { password: process.env.ADMIN_PASSWORD, mfaCode: codeA })).statusCode, 401);
    const loginB = await makeRequest('POST', '/api/auth/admin-login', {}, { password: process.env.ADMIN_PASSWORD, mfaCode: codeB });
    assert.equal(loginB.statusCode, 200);
    const headersB = { Authorization: `Bearer ${loginB.body.token}` };

    assert.equal((await makeRequest('POST', '/api/admin/security/mfa/verify', headersB, { code: codeA })).statusCode, 401);
    assert.equal((await makeRequest('POST', '/api/admin/security/mfa/setup', headersB, { currentMfaCode: codeA })).statusCode, 401);

    // Novo fator (B) funciona em /mfa/verify
    assert.equal((await makeRequest('POST', '/api/admin/security/mfa/verify', headersB, { code: codeB })).statusCode, 200);
  });
});
