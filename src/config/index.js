require('dotenv').config();
const path = require('path');

const geminiKey = (process.env.GEMINI_API_KEY || '').trim();
const nodeEnv = (process.env.NODE_ENV || 'development').trim().toLowerCase();
const appMode = (process.env.APP_MODE || '').trim().toLowerCase();
const isHomologacao = process.env.HOMOLOGACAO === 'true' || appMode === 'staging' || appMode === 'homologacao';
const isProduction = nodeEnv === 'production' && !isHomologacao;

const config = {
  nodeEnv,
  appMode: appMode || (isHomologacao ? 'staging' : (isProduction ? 'production' : 'development')),
  isHomologacao,
  isProduction,
  port: Number(process.env.PORT) || 3333,
  geminiApiKey: geminiKey,
  authorizedPhone: process.env.AUTHORIZED_PHONE || '',
  googleCalendarId: process.env.GOOGLE_CALENDAR_ID || 'primary',
  baseUrl: process.env.BASE_URL || 'https://raiaagentes.com.br',
  dbPath: process.env.DB_PATH ? path.resolve(process.env.DB_PATH) : path.resolve(__dirname, '../../data/assistant.db'),
  authDir: process.env.AUTH_DIR ? path.resolve(process.env.AUTH_DIR) : path.resolve(__dirname, '../../auth_info_baileys'),
  googleCredentialsPath: path.resolve(__dirname, '../../google_credentials.json'),
  googleTokenPath: path.resolve(__dirname, '../../google_token.json'),
  pixKey: process.env.PIX_KEY || '+5511951364159',
  pixName: process.env.PIX_NAME || 'RAIA RH',
  pixCity: process.env.PIX_CITY || 'SAO PAULO',
  pixPrice: process.env.PIX_PRICE || '29.00',
  pausePersonalAssistant: process.env.PAUSE_PERSONAL_ASSISTANT !== 'false',
  asaasApiKey: (process.env.ASAAS_API_KEY || '').trim(),
  asaasApiUrl: process.env.ASAAS_API_URL || 'https://api.asaas.com/v3',
  asaasWebhookSecret: (process.env.ASAAS_WEBHOOK_SECRET || '').trim(),
  hotmartWebhookSecret: (process.env.HOTMART_WEBHOOK_SECRET || '').trim(),
  adminPassword: (process.env.ADMIN_PASSWORD || '').trim(),
  adminApiKey: (process.env.ADMIN_API_KEY || '').trim(),
  sessionSecret: (process.env.SESSION_SECRET || '').trim(),
  clientAuthSecret: (process.env.CLIENT_AUTH_SECRET || '').trim(),
  mfaEncryptionKey: (process.env.MFA_ENCRYPTION_KEY || '').trim(),
  adminMfaEnabled: process.env.ADMIN_MFA_ENABLED === 'true',
  adminTotpSecret: (process.env.ADMIN_TOTP_SECRET || '').trim(),
  corsOrigin: (process.env.CORS_ORIGIN || '').trim(),
};

const WEAK_SECRET_PATTERNS = [
  'admin123',
  '9513',
  'assistente-zap-sync',
  'secret',
  'changeme',
  'password',
  '123456',
  'default',
  'raia-dev',
];

function isWeakSecret(val) {
  if (!val) return true;
  const lower = String(val).trim().toLowerCase();
  return WEAK_SECRET_PATTERNS.some((w) => lower === w || lower.includes('troque-aqui'));
}

function validateEnvironment() {
  const errors = [];
  const warnings = [];

  if (config.isHomologacao) {
    try {
      const u = new URL(config.baseUrl);
      if (u.hostname === 'raiaagentes.com.br' || u.hostname === 'www.raiaagentes.com.br') {
        errors.push('CONFLITO CRÍTICO DE AMBIENTE: Modo homologação/staging apontando para o domínio canônico de produção (raiaagentes.com.br).');
      }
    } catch (_) {}
  }

  if (nodeEnv === 'production' || isProduction) {
    if (!config.adminPassword || config.adminPassword.length < 8 || isWeakSecret(config.adminPassword)) {
      errors.push('ADMIN_PASSWORD ausente, fraca ou padrão (mínimo 8 caracteres fortes obrigatórios).');
    }
    if (!config.sessionSecret || config.sessionSecret.length < 16 || isWeakSecret(config.sessionSecret)) {
      errors.push('SESSION_SECRET ausente, curta ou padrão (mínimo 16 caracteres obrigatórios).');
    }
    if (!config.clientAuthSecret || config.clientAuthSecret.length < 16 || isWeakSecret(config.clientAuthSecret)) {
      errors.push('CLIENT_AUTH_SECRET ausente, curta ou padrão (mínimo 16 caracteres obrigatórios).');
    }
    if (isProduction && !config.adminMfaEnabled) {
      errors.push('ADMIN_MFA_ENABLED=true é obrigatório em produção.');
    }
    if (config.adminMfaEnabled) {
      if (!config.mfaEncryptionKey || config.mfaEncryptionKey.length < 16 || isWeakSecret(config.mfaEncryptionKey)) {
        errors.push('MFA_ENCRYPTION_KEY ausente, curta ou padrão.');
      } else if (config.mfaEncryptionKey === config.sessionSecret || config.mfaEncryptionKey === config.clientAuthSecret) {
        errors.push('MFA_ENCRYPTION_KEY deve ser estritamente distinta de SESSION_SECRET e CLIENT_AUTH_SECRET.');
      }
    }
    if (config.adminApiKey && isWeakSecret(config.adminApiKey)) {
      errors.push('ADMIN_API_KEY configurada com valor fraco ou legado.');
    }
  }

  if (!config.asaasWebhookSecret) {
    warnings.push('ASAAS_WEBHOOK_SECRET não definida: POST /api/webhooks/asaas recusará todos os eventos (503) até ser configurada.');
  }

  return { ok: errors.length === 0, errors, warnings };
}

function enforceEnvironment() {
  const result = validateEnvironment();
  for (const w of result.warnings) {
    console.warn(`[Config Warning] ${w}`);
  }
  if (!result.ok) {
    for (const e of result.errors) {
      console.error(`[Config Error] ${e}`);
    }
    if (nodeEnv === 'production') {
      throw new Error(`Falha na validação de segurança do ambiente: ${result.errors.join(' | ')}`);
    }
  }
  return result;
}

config.isWeakSecret = isWeakSecret;
config.validateEnvironment = validateEnvironment;
config.enforceEnvironment = enforceEnvironment;

module.exports = config;
