'use strict';

// Sufixos aceitos para conversas individuais (1:1).
// Tudo o que não termina com um destes é descartado: grupos (@g.us),
// canais (@newsletter), listas/status (@broadcast), comunidades e afins.
const INDIVIDUAL_SUFFIXES = ['@s.whatsapp.net', '@lid'];

/**
 * Retorna true apenas para JIDs de conversa individual.
 * Exemplos aceitos: "5500000000000@s.whatsapp.net", "5500000000000:12@s.whatsapp.net",
 * "123456789012345@lid", "123456789012345:3@lid".
 */
function isIndividualChatJid(jid) {
  if (typeof jid !== 'string') return false;
  const value = jid.trim().toLowerCase();
  for (const suffix of INDIVIDUAL_SUFFIXES) {
    if (value.endsWith(suffix)) {
      const user = value.slice(0, -suffix.length);
      return user.length > 0 && !user.includes('@');
    }
  }
  return false;
}

module.exports = { isIndividualChatJid, INDIVIDUAL_SUFFIXES };
