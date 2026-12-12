const { DatabaseSync } = require('node:sqlite');
const fs = require('fs');
const path = require('path');
const config = require('../config');

// Ensure data directory exists
const dataDir = path.dirname(config.dbPath);
if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

const db = new DatabaseSync(config.dbPath);
// Espera até 5 s por um lock em vez de falhar na hora com SQLITE_BUSY
// (relevante quando dois processos usam o mesmo arquivo, ex.: durante um deploy).
db.exec('PRAGMA busy_timeout = 5000');

// 1. Initialize core tables
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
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

  CREATE INDEX IF NOT EXISTS idx_users_phone ON users(phone_number);
  CREATE INDEX IF NOT EXISTS idx_users_magic ON users(magic_token);

  CREATE TABLE IF NOT EXISTS expenses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL DEFAULT 1,
    amount REAL NOT NULL,
    category TEXT NOT NULL,
    description TEXT,
    payment_method TEXT,
    date TEXT NOT NULL,
    source_type TEXT NOT NULL DEFAULT 'text',
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE INDEX IF NOT EXISTS idx_expenses_date ON expenses(date);
  CREATE INDEX IF NOT EXISTS idx_expenses_category ON expenses(category);

  CREATE TABLE IF NOT EXISTS incomes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL DEFAULT 1,
    amount REAL NOT NULL,
    source TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'Outros',
    payment_method TEXT DEFAULT 'Pix',
    date TEXT NOT NULL,
    source_type TEXT NOT NULL DEFAULT 'text',
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE INDEX IF NOT EXISTS idx_incomes_date ON incomes(date);
  CREATE INDEX IF NOT EXISTS idx_incomes_category ON incomes(category);

  CREATE TABLE IF NOT EXISTS reminder_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL DEFAULT 1,
    event_id TEXT NOT NULL,
    reminder_type TEXT NOT NULL,
    event_title TEXT NOT NULL,
    event_start TEXT NOT NULL,
    sent_at TEXT DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(event_id, reminder_type)
  );

  CREATE TABLE IF NOT EXISTS bot_metadata (
    key TEXT PRIMARY KEY,
    value TEXT
  );

  CREATE TABLE IF NOT EXISTS scheduled_payments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL DEFAULT 1,
    title TEXT NOT NULL,
    amount REAL NOT NULL,
    due_date TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'Contas',
    status TEXT NOT NULL DEFAULT 'PENDING',
    installment_current INTEGER DEFAULT 1,
    installment_total INTEGER DEFAULT 1,
    source_type TEXT NOT NULL DEFAULT 'text',
    notified_1d INTEGER DEFAULT 0,
    notified_due INTEGER DEFAULT 0,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE INDEX IF NOT EXISTS idx_payments_due ON scheduled_payments(due_date);
  CREATE INDEX IF NOT EXISTS idx_payments_status ON scheduled_payments(status);

  CREATE TABLE IF NOT EXISTS appointments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL DEFAULT 1,
    title TEXT NOT NULL,
    description TEXT,
    start_datetime TEXT NOT NULL,
    end_datetime TEXT,
    location TEXT,
    status TEXT NOT NULL DEFAULT 'SCHEDULED',
    notified_24h INTEGER DEFAULT 0,
    notified_3h INTEGER DEFAULT 0,
    notified_1h INTEGER DEFAULT 0,
    source_type TEXT NOT NULL DEFAULT 'whatsapp',
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE INDEX IF NOT EXISTS idx_appointments_user_date ON appointments(user_id, start_datetime);
  CREATE INDEX IF NOT EXISTS idx_appointments_status ON appointments(status, start_datetime);

  CREATE TABLE IF NOT EXISTS invite_codes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    code TEXT UNIQUE NOT NULL,
    created_by INTEGER DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'PENDING',
    used_by_user_id INTEGER,
    used_by_phone TEXT,
    trial_days INTEGER DEFAULT 7,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    used_at TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_invite_code ON invite_codes(code);

  CREATE TABLE IF NOT EXISTS processed_messages (
    id TEXT PRIMARY KEY,
    sender_jid TEXT,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS daily_broadcast_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    date_str TEXT NOT NULL,
    message_type TEXT NOT NULL,
    message_text TEXT,
    sent_at TEXT DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(user_id, date_str)
  );

  CREATE INDEX IF NOT EXISTS idx_daily_broadcast ON daily_broadcast_logs(user_id, date_str);

  CREATE TABLE IF NOT EXISTS leads (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT,
    phone TEXT NOT NULL,
    agent_key TEXT,
    agent_name TEXT,
    status TEXT DEFAULT 'SENT',
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE INDEX IF NOT EXISTS idx_leads_phone ON leads(phone);

  CREATE TABLE IF NOT EXISTS asaas_payments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    asaas_id TEXT UNIQUE,
    customer_id TEXT,
    customer_name TEXT,
    customer_phone TEXT,
    value REAL,
    net_value REAL,
    billing_type TEXT,
    status TEXT,
    description TEXT,
    invoice_url TEXT,
    pix_payload TEXT,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    paid_at TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_asaas_payments_id ON asaas_payments(asaas_id);
  CREATE INDEX IF NOT EXISTS idx_asaas_payments_phone ON asaas_payments(customer_phone);

  CREATE TABLE IF NOT EXISTS asaas_webhook_events (
    event_id TEXT PRIMARY KEY,
    event_type TEXT NOT NULL,
    payment_id TEXT,
    received_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE INDEX IF NOT EXISTS idx_asaas_webhook_events_payment ON asaas_webhook_events(payment_id);

  CREATE TABLE IF NOT EXISTS notification_outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    dedupe_key TEXT UNIQUE NOT NULL,
    channel TEXT NOT NULL DEFAULT 'whatsapp',
    recipient TEXT NOT NULL,
    message_text TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'PENDING',
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER NOT NULL DEFAULT 0,
    locked_at INTEGER,
    locked_by TEXT,
    last_error TEXT,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    sent_at TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_notification_outbox_due ON notification_outbox(status, next_attempt_at);

  CREATE TABLE IF NOT EXISTS agent_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    lead_id INTEGER,
    phone TEXT NOT NULL,
    agent_key TEXT NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE INDEX IF NOT EXISTS idx_agent_messages_phone ON agent_messages(phone);
  CREATE INDEX IF NOT EXISTS idx_agent_messages_lead ON agent_messages(lead_id);

  CREATE TABLE IF NOT EXISTS business_analyses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    company_name TEXT,
    url TEXT,
    niche TEXT,
    analysis_data TEXT,
    notes TEXT,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE INDEX IF NOT EXISTS idx_business_analyses_niche ON business_analyses(niche);

  CREATE TABLE IF NOT EXISTS schema_migrations (
    id TEXT PRIMARY KEY,
    description TEXT,
    applied_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS security_audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_type TEXT NOT NULL,
    user_id INTEGER,
    ip_address TEXT,
    user_agent TEXT,
    resource TEXT,
    status TEXT,
    details_json TEXT,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE INDEX IF NOT EXISTS idx_security_audit_created ON security_audit_logs(created_at);
  CREATE INDEX IF NOT EXISTS idx_security_audit_user ON security_audit_logs(user_id);

  CREATE TABLE IF NOT EXISTS rate_limit_entries (
    key TEXT PRIMARY KEY,
    count INTEGER NOT NULL DEFAULT 1,
    reset_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
`);

function runVersionedMigration(id, description, fn) {
  const existing = db.prepare('SELECT id FROM schema_migrations WHERE id = ?').get(id);
  if (existing) return;

  console.log(`[Database Migration] Executando migração ${id} (${description})...`);
  db.exec('BEGIN IMMEDIATE');
  try {
    fn();
    db.prepare('INSERT INTO schema_migrations (id, description) VALUES (?, ?)').run(id, description);
    db.exec('COMMIT');
    console.log(`[Database Migration] Migração ${id} concluída com sucesso.`);
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch (_) {}
    console.error(`[Database Migration] Falha na migração ${id}:`, err.message);
    throw err;
  }
}

// 2. Run migrations for existing databases to add user_id column if missing
function ensureColumnExists(tableName, columnName, columnDef) {
  try {
    const columns = db.prepare(`PRAGMA table_info(${tableName})`).all();
    const hasColumn = columns.some((c) => c.name === columnName);
    if (!hasColumn) {
      db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${columnDef}`);
      console.log(`[Database Migration] Adicionada coluna ${columnName} na tabela ${tableName}.`);
    }
  } catch (err) {
    console.error(`Erro ao verificar/adicionar coluna ${columnName} em ${tableName}:`, err.message);
  }
}

ensureColumnExists('expenses', 'user_id', 'INTEGER NOT NULL DEFAULT 1');
ensureColumnExists('incomes', 'user_id', 'INTEGER NOT NULL DEFAULT 1');
ensureColumnExists('scheduled_payments', 'user_id', 'INTEGER NOT NULL DEFAULT 1');
ensureColumnExists('reminder_logs', 'user_id', 'INTEGER NOT NULL DEFAULT 1');
ensureColumnExists('appointments', 'google_event_id', 'TEXT');
// Histórico do agente: registros antigos ficam com 0 (origem não verificada) e não
// entram no contexto do Gemini; o fluxo corrigido grava 1.
ensureColumnExists('agent_messages', 'origin_verified', 'INTEGER NOT NULL DEFAULT 0');
ensureColumnExists('users', 'magic_token_expires_at', 'TEXT');
ensureColumnExists('users', 'session_token', 'TEXT');
ensureColumnExists('users', 'session_expires_at', 'TEXT');
ensureColumnExists('users', 'session_mfa_verified', 'INTEGER NOT NULL DEFAULT 0');
ensureColumnExists('users', 'session_auth_method', 'TEXT');
ensureColumnExists('users', 'totp_secret', 'TEXT');
ensureColumnExists('users', 'totp_enabled', 'INTEGER NOT NULL DEFAULT 0');
ensureColumnExists('users', 'totp_recovery_codes', 'TEXT');
ensureColumnExists('users', 'totp_pending_secret', 'TEXT');
ensureColumnExists('users', 'totp_pending_recovery_codes', 'TEXT');
ensureColumnExists('users', 'last_login_at', 'TEXT');
ensureColumnExists('notification_outbox', 'locked_by', 'TEXT');

try {
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_expenses_user ON expenses(user_id);
    CREATE INDEX IF NOT EXISTS idx_incomes_user ON incomes(user_id);
    CREATE INDEX IF NOT EXISTS idx_payments_user ON scheduled_payments(user_id);
    CREATE INDEX IF NOT EXISTS idx_appointments_google_id ON appointments(google_event_id);
    CREATE INDEX IF NOT EXISTS idx_users_session ON users(session_token);
  `);
} catch (e) {
  console.warn('[Database] Aviso ao criar índices:', e.message);
}

runVersionedMigration(
  '20261103_01_security_hardening_27_protections',
  'Eliminate permanent magic tokens and initialize security audit trail',
  () => {
    db.exec(`
      UPDATE users
      SET magic_token = NULL, magic_token_expires_at = NULL
      WHERE magic_token IS NOT NULL AND magic_token_expires_at IS NULL;
    `);
  }
);

runVersionedMigration(
  '20261104_02_strict_session_unification',
  'Enforce session_expires_at on active sessions and purge expired tokens',
  () => {
    db.exec(`
      UPDATE users
      SET session_token = NULL, session_expires_at = NULL
      WHERE session_token IS NOT NULL
        AND (session_expires_at IS NULL OR datetime(session_expires_at) < datetime('now'));
    `);
  }
);

runVersionedMigration(
  '20261202_01_p0_revoke_all_legacy_sessions',
  'Invalidate all pre-existing magic tokens and admin/client sessions from main build',
  () => {
    db.exec(`
      UPDATE users
      SET magic_token = NULL,
          magic_token_expires_at = NULL,
          session_token = NULL,
          session_expires_at = NULL,
          session_mfa_verified = 0;
    `);
    db.prepare(`
      INSERT INTO security_audit_logs (event_type, status, details_json)
      VALUES ('LEGACY_SESSIONS_INVALIDATED', 'SUCCESS', ?)
    `).run(JSON.stringify({ reason: 'p0_admin_security_cutover' }));
  }
);

// 3. Ensure authorized admin users configured via AUTHORIZED_PHONE (zero hardcoded phone fallback)
try {
  if (config.authorizedPhone) {
    let googleTokenStr = null;
    if (fs.existsSync(config.googleTokenPath)) {
      try {
        googleTokenStr = fs.readFileSync(config.googleTokenPath, 'utf8');
      } catch (e) {
        console.warn('[Database] Aviso ao ler google_token.json:', e.message);
      }
    }
    const phones = config.authorizedPhone
      .split(',')
      .map((p) => p.trim().replace(/\D/g, ''))
      .filter((p) => p.length >= 10);

    for (const p of phones) {
      const existingUser = db.prepare('SELECT id FROM users WHERE phone_number = ?').get(p);
      if (existingUser) {
        db.prepare(`
          UPDATE users SET role = 'ADMIN', plan = 'PRO'
          ${googleTokenStr ? ', google_token = ?' : ''}
          WHERE id = ?
        `).run(...(googleTokenStr ? [googleTokenStr, existingUser.id] : [existingUser.id]));
      } else {
        db.prepare(`
          INSERT INTO users (phone_number, name, role, plan, google_token)
          VALUES (?, 'Administrador', 'ADMIN', 'PRO', ?)
        `).run(p, googleTokenStr);
      }
    }
  }
} catch (err) {
  console.error('[Database] Erro ao verificar/criar usuário administrador autorizado:', err.message);
}

module.exports = db;
