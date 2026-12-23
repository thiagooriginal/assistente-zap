/**
 * RAIA AGENTES — WORKER DE PROCESSAMENTO RESILIENTE DAS FILAS OUTBOX
 * 
 * Gerencia a execução assíncrona, durável e idempotente das integrações externas:
 * - Google Calendar: criação, atualização e remoção de eventos com prevenção estrita de duplicações
 * - Notificações WhatsApp: envio para o responsável pelo salão com deduplicação persistente
 * - Estados controlados: PENDING -> PROCESSING -> SENT / SIMULATED / FAILED
 * - Backoff exponencial e limite de tentativas
 * - Recuperação automática de tarefas abandonadas após reinício do container
 * - Isolamento multi-tenant por user_id
 */

const crypto = require('crypto');
const db = require('../database/db');

let workerTimer = null;
let isProcessing = false;
let pendingTrigger = false;

/**
 * Recovers tasks stuck in PROCESSING state (e.g. from container restart or crash)
 */
function recoverStalledTasks() {
  try {
    // 5 minutes timeout for in-flight tasks
    const gStalled = db.prepare(`
      UPDATE google_sync_outbox
      SET status = 'PENDING', locked_at = NULL
      WHERE status = 'PROCESSING'
        AND datetime(locked_at) < datetime('now', '-5 minutes')
    `).run();

    const wStalled = db.prepare(`
      UPDATE whatsapp_notification_outbox
      SET status = 'PENDING', locked_at = NULL
      WHERE status = 'PROCESSING'
        AND datetime(locked_at) < datetime('now', '-5 minutes')
    `).run();

    return {
      googleRecovered: gStalled.changes,
      whatsappRecovered: wStalled.changes,
    };
  } catch (err) {
    console.error('[OutboxWorker] Erro ao recuperar tarefas travadas:', err.message);
    return { googleRecovered: 0, whatsappRecovered: 0 };
  }
}

/**
 * Processes pending items in the Google Calendar sync outbox
 */
async function processGoogleSyncOutbox(filterUserId = null) {
  const googleCalendarService = require('./googleCalendarService');
  const isHomologationMode = process.env.GOOGLE_SYNC_HOMOLOGATION_MODE === 'true';

  let sql = `
    SELECT * FROM google_sync_outbox
    WHERE status = 'PENDING'
      AND (next_retry_at IS NULL OR datetime(next_retry_at) <= datetime('now'))
      AND attempts < COALESCE(max_attempts, 5)
  `;
  const params = [];

  if (isHomologationMode) {
    let authTenantId = null;
    let authAptId = null;
    let authAction = null;

    try {
      const sessionService = require('./googleCalendarSessionService');
      const activeSession = sessionService.getActiveSession();
      if (activeSession) {
        authTenantId = Number(activeSession.user_id);
        authAptId = Number(activeSession.appointment_id);
        if (activeSession.allowed_action && activeSession.allowed_action !== 'ANY') {
          authAction = activeSession.allowed_action;
        }
      }
    } catch (_) {}

    if (!authTenantId || !authAptId) {
      // Fail-closed: modo de homologação restrita ativo mas sem sessão ativa: suspende sem tocar na fila (SEM fallback estático)
      return 0;
    }

    if (filterUserId && Number(filterUserId) !== authTenantId) {
      // Filtro de outro tenant solicitado durante homologação: não toca na fila
      return 0;
    }

    sql += ' AND user_id = ? AND appointment_id = ?';
    params.push(authTenantId, authAptId);
    if (authAction) {
      sql += ' AND action = ?';
      params.push(authAction);
    }
  } else if (filterUserId) {
    sql += ' AND user_id = ?';
    params.push(filterUserId);
  }
  sql += ' ORDER BY id ASC LIMIT 20';

  const items = db.prepare(sql).all(...params);

  let processedCount = 0;

  for (const item of items) {
    // 1. Lock item atomically
    const lock = db.prepare(`
      UPDATE google_sync_outbox
      SET status = 'PROCESSING', locked_at = CURRENT_TIMESTAMP
      WHERE id = ? AND status = 'PENDING'
    `).run(item.id);

    if (lock.changes === 0) continue;

    let initialConnectedAt = null;
    let apt = null;

    try {
      apt = db.prepare(`
        SELECT a.*, service.name AS service_name, staff.name AS staff_name
        FROM appointments a
        LEFT JOIN client_services service ON service.id = a.service_id AND service.user_id = a.user_id
        LEFT JOIN client_staff staff ON staff.id = a.staff_id AND staff.user_id = a.user_id
        WHERE a.id = ? AND a.user_id = ?
      `).get(item.appointment_id, item.user_id);
      if (!apt) {
        // Appointment was deleted or invalid
        db.prepare(`
          UPDATE google_sync_outbox
          SET status = 'FAILED', last_error = 'Agendamento não encontrado no banco de dados', processed_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(item.id);
        continue;
      }

      // 1.2. Pre-Flight Guard de Assinatura para Módulo Jéssica (Comando 060.3.4)
      // Se a assinatura expirou entre a criação do agendamento e o processamento da outbox,
      // cancela o sync imediatamente (fail-closed) para impedir alterações externas indevidas.
      if (item.user_id) {
        const productService = require('./productService');
        const access = productService.hasProductAccess(item.user_id, 'JESSICA');
        if (!access || !access.hasAccess) {
          db.prepare(`
            UPDATE google_sync_outbox
            SET status = 'CANCELLED',
                last_error = 'SUBSCRIPTION_EXPIRED: Assinatura do módulo Jéssica suspensa ou expirada',
                processed_at = CURRENT_TIMESTAMP,
                locked_at = NULL
            WHERE id = ?
          `).run(item.id);

          db.prepare(`
            UPDATE appointments
            SET google_sync_status = 'NOT_SYNCED',
                google_sync_error = 'Assinatura do módulo Jéssica suspensa ou expirada',
                updated_at = CURRENT_TIMESTAMP
            WHERE id = ? AND google_sync_status IN ('PENDING', 'PROCESSING')
          `).run(item.appointment_id);
          processedCount++;
          continue;
        }
      }

      // 1.5. Pre-Flight Revalidation: revalida se a conta permanece conectada antes de qualquer operação externa
      const tokenRow = db.prepare(`
        SELECT encrypted_tokens, is_connected, connected_at, initial_connection_at, sync_existing_authorized, account_email, selected_calendar_id, sync_mode
        FROM google_calendar_tokens
        WHERE user_id = ?
      `).get(item.user_id);

      if (!tokenRow || tokenRow.is_connected !== 1 || !tokenRow.encrypted_tokens) {
        db.prepare(`
          UPDATE google_sync_outbox
          SET status = 'CANCELLED',
              last_error = 'CANCELLED_DISCONNECTED: Conta Google Calendar desconectada pelo usuário',
              processed_at = CURRENT_TIMESTAMP,
              locked_at = NULL
          WHERE id = ?
        `).run(item.id);

        db.prepare(`
          UPDATE appointments
          SET google_sync_status = 'NOT_SYNCED',
              google_sync_error = 'Conta Google Calendar desconectada pelo usuário',
              updated_at = CURRENT_TIMESTAMP
          WHERE id = ? AND google_sync_status IN ('PENDING', 'PROCESSING')
        `).run(item.appointment_id);
        continue;
      }

      initialConnectedAt = tokenRow.connected_at;

      // 2. Proteção contra sincronização de dados fictícios em contas de demonstração (is_demo) - Requisito 8
      const userRow = db.prepare('SELECT is_demo FROM users WHERE id = ?').get(item.user_id);
      if (userRow && Boolean(userRow.is_demo)) {
        const simId = 'sim_demo_' + item.appointment_id;
        db.exec('BEGIN IMMEDIATE');
        try {
          db.prepare(`
            UPDATE google_sync_outbox
            SET status = 'SIMULATED', locked_at = NULL, processed_at = CURRENT_TIMESTAMP,
                last_error = 'Conta de demonstração (is_demo) - sincronização simulada'
            WHERE id = ?
          `).run(item.id);
          db.prepare(`
            UPDATE appointments
            SET google_event_id = CASE
                  WHEN google_event_id IS NOT NULL AND google_event_id NOT LIKE 'sim_%' THEN google_event_id
                  ELSE ?
                END,
                google_sync_status = 'SIMULATED',
                google_sync_error = 'Conta de demonstração: sincronização simulada',
                updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
          `).run(simId, item.appointment_id);
          db.exec('COMMIT');
        } catch (demoErr) {
          try { db.exec('ROLLBACK'); } catch (_) {}
          throw demoErr;
        }
        processedCount++;
        continue;
      }

      const hasRealGoogleEvent = Boolean(apt.google_event_id && !apt.google_event_id.startsWith('sim_'));

      // 3. Prevenção de criação/atualização de eventos para agendamentos já cancelados antes da sincronização
      if (['CANCELADO', 'CANCELLED'].includes(apt.status) && !hasRealGoogleEvent) {
        db.prepare(`
          UPDATE google_sync_outbox
          SET status = 'SENT', processed_at = CURRENT_TIMESTAMP, last_error = 'SKIPPED: Agendamento cancelado antes da sincronização'
          WHERE id = ?
        `).run(item.id);
        db.prepare(`
          UPDATE appointments
          SET google_sync_status = 'CANCELLED', updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(item.appointment_id);
        processedCount++;
        continue;
      }

      // 4. Prevenção de criação de eventos para agendamentos históricos no passado ao conectar conta
      const endMs = new Date(apt.end_datetime).getTime();
      if (!hasRealGoogleEvent && !isNaN(endMs) && endMs < Date.now()) {
        db.prepare(`
          UPDATE google_sync_outbox
          SET status = 'SENT', processed_at = CURRENT_TIMESTAMP, last_error = 'SKIPPED: Agendamento histórico concluído no passado'
          WHERE id = ?
        `).run(item.id);
        db.prepare(`
          UPDATE appointments
          SET google_sync_status = 'NOT_SYNCED', google_sync_error = 'Agendamento histórico no passado', updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(item.appointment_id);
        processedCount++;
        continue;
      }

      // 4b. Prevenção de sincronização de agendamentos preexistentes à primeira conexão sem autorização explícita (Requisitos 2 e 5)
      // Cobre CREATE, UPDATE e DELETE para garantir que nenhum agendamento fictício anterior seja enviado
      if (tokenRow && tokenRow.initial_connection_at && !tokenRow.sync_existing_authorized && !hasRealGoogleEvent) {
        const aptCreatedMs = new Date(apt.created_at).getTime();
        const initialConnMs = new Date(tokenRow.initial_connection_at).getTime();
        if (!isNaN(aptCreatedMs) && !isNaN(initialConnMs) && aptCreatedMs <= initialConnMs) {
          db.prepare(`
            UPDATE google_sync_outbox
            SET status = 'SENT', processed_at = CURRENT_TIMESTAMP, 
                last_error = 'SKIPPED_PRE_EXISTING: Agendamento preexistente à primeira conexão Google (requer autorização explícita)'
            WHERE id = ?
          `).run(item.id);
          db.prepare(`
            UPDATE appointments
            SET google_sync_status = 'NOT_SYNCED', 
                google_sync_error = 'Agendamento preexistente à conexão Google (aguardando autorização para sincronização em massa)',
                updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
          `).run(item.appointment_id);
          processedCount++;
          continue;
        }
      }

      // 4c. Proteção de Homologação/Staging: Gatekeeper Quíntuplo de Homologação Real (COMANDO 059)
      const gatekeeper = require('./googleCalendarGatekeeper');
      let targetCalId = apt.google_calendar_id;
      if (!targetCalId && tokenRow.sync_mode === 'STAFF' && apt.staff_id) {
        const staffRow = db.prepare('SELECT google_calendar_id FROM client_staff WHERE id = ? AND user_id = ?').get(apt.staff_id, item.user_id);
        if (staffRow?.google_calendar_id) targetCalId = staffRow.google_calendar_id;
      }
      if (!targetCalId) {
        targetCalId = tokenRow.selected_calendar_id || 'primary';
      }

      const gatekeeperResult = gatekeeper.evaluateGatekeeper({
        userId: item.user_id,
        calendarId: targetCalId,
        appointmentId: item.appointment_id,
        accountEmail: tokenRow.account_email,
        isDemo: userRow && Boolean(userRow.is_demo),
        action: item.action,
      });

      if (!gatekeeperResult.allowed) {
        // Se estiver em modo de homologação restrita e o item NÃO for o autorizado,
        // ou for ação DELETE bloqueada: NUNCA converter para SIMULATED/CANCELLED/SENT!
        // Reverte o lock imediatamente para PENDING e continua, mantendo a fila e o agendamento intactos.
        if (gatekeeperResult.isHomologation) {
          if (!gatekeeperResult.isAuthorizedHomologation || item.action === 'DELETE') {
            db.prepare(`
              UPDATE google_sync_outbox
              SET status = 'PENDING', locked_at = NULL
              WHERE id = ?
            `).run(item.id);
            continue;
          }
        }

        // Para itens autorizados com LIVE_SYNC_DISABLED ou fallback de produção:
        // Aplica transação atômica (BEGIN IMMEDIATE / COMMIT)
        const simId = 'sim_gcal_' + crypto.createHash('sha256').update(`sim_${item.user_id}_${apt.id}`).digest('hex').substring(0, 24);
        const finalSyncStatus = item.action === 'DELETE' ? 'CANCELLED' : 'SIMULATED';
        const fallbackEventId = item.action === 'DELETE' ? null : (apt.google_event_id || simId);
        const syncLabel = gatekeeperResult.isHomologation ? 'HOMOLOGAÇÃO' : 'PRODUÇÃO';
        const outboxErrorMsg = `${syncLabel} [${gatekeeperResult.reason}]: ${gatekeeperResult.message}`;
        const aptErrorMsg = `Ambiente Seguro: Sincronização simulada (${gatekeeperResult.reason})`;

        db.exec('BEGIN IMMEDIATE');
        try {
          db.prepare(`
            UPDATE google_sync_outbox
            SET status = 'SIMULATED',
                locked_at = NULL,
                processed_at = CURRENT_TIMESTAMP, 
                last_error = ?
            WHERE id = ?
          `).run(outboxErrorMsg, item.id);

          db.prepare(`
            UPDATE appointments
            SET google_event_id = CASE
                  WHEN google_event_id IS NOT NULL AND google_event_id NOT LIKE 'sim_%' THEN google_event_id
                  ELSE ?
                END,
                google_sync_status = ?,
                google_sync_error = ?,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
          `).run(fallbackEventId, finalSyncStatus, aptErrorMsg, item.appointment_id);

          db.exec('COMMIT');
        } catch (simErr) {
          try { db.exec('ROLLBACK'); } catch (_) {}
          throw simErr;
        }

        processedCount++;
        continue;
      }

      // 5. Executar ação idempotente garantindo repasse do targetCalId validado
      let result = null;
      if (item.action === 'CREATE') {
        if (hasRealGoogleEvent) {
          // Idempotência: evento já foi criado anteriormente no Google
          result = await googleCalendarService.updateCalendarEvent(item.user_id, apt.google_event_id, apt, targetCalId);
        } else {
          result = await googleCalendarService.createCalendarEvent(item.user_id, apt, targetCalId);
        }
      } else if (item.action === 'UPDATE') {
        if (hasRealGoogleEvent) {
          result = await googleCalendarService.updateCalendarEvent(item.user_id, apt.google_event_id, apt, targetCalId);
        } else {
          // Transição de simulação para real: agendamento com sim_ ou sem evento é criado no Google
          result = await googleCalendarService.createCalendarEvent(item.user_id, apt, targetCalId);
        }
      } else if (item.action === 'DELETE') {
        if (hasRealGoogleEvent) {
          result = await googleCalendarService.deleteCalendarEvent(item.user_id, apt.google_event_id, targetCalId);
        } else {
          // Evento nunca existiu no Google ou é simulado: trata cancelamento localmente sem chamada de rede
          result = await googleCalendarService.deleteCalendarEvent(item.user_id, apt.google_event_id || `sim_${apt.id}`, targetCalId);
        }
      }

      // 6. Post-Flight State Revalidation: revalidar estado do banco após chamada remota assíncrona
      const postTokenRow = db.prepare(`
        SELECT is_connected, connected_at, encrypted_tokens
        FROM google_calendar_tokens
        WHERE user_id = ?
      `).get(item.user_id);

      // Se a conta foi desconectada durante a requisição: marcar CANCELLED e NÃO marcar como SYNCED
      if (!postTokenRow || postTokenRow.is_connected !== 1 || !postTokenRow.encrypted_tokens) {
        db.prepare(`
          UPDATE google_sync_outbox
          SET status = 'CANCELLED',
              processed_at = CURRENT_TIMESTAMP,
              last_error = 'CANCELLED_DISCONNECTED: Operação remota executada, mas conta desconectada antes da confirmação local',
              locked_at = NULL
          WHERE id = ?
        `).run(item.id);

        db.prepare(`
          UPDATE appointments
          SET google_sync_status = 'NOT_SYNCED',
              google_sync_error = 'Conta Google Calendar desconectada pelo usuário',
              updated_at = CURRENT_TIMESTAMP
          WHERE id = ? AND google_sync_status != 'CANCELLED'
        `).run(item.appointment_id);
        continue;
      }

      // Se a conta foi substituída por reconexão concorrente: marcar CANCELLED_SUPERSEDED
      if (postTokenRow.connected_at !== initialConnectedAt) {
        db.prepare(`
          UPDATE google_sync_outbox
          SET status = 'CANCELLED',
              processed_at = CURRENT_TIMESTAMP,
              last_error = 'CANCELLED_SUPERSEDED: Operação remota executada sob conexão anterior substituída',
              locked_at = NULL
          WHERE id = ?
        `).run(item.id);
        continue;
      }

      // 7. Sucesso na execução (distingue SIMULATED de SYNCED - Requisito 8)
      const isSimulated = Boolean(result?.isSimulated);
      const outboxStatus = isSimulated ? 'SIMULATED' : 'SENT';
      const outboxError = isSimulated ? 'Ambiente de Homologação: Sincronização segura simulada' : null;

      db.prepare(`
        UPDATE google_sync_outbox
        SET status = ?, processed_at = CURRENT_TIMESTAMP, last_error = ?
        WHERE id = ?
      `).run(outboxStatus, outboxError, item.id);

      const finalSyncStatus = item.action === 'DELETE' ? 'CANCELLED' : (isSimulated ? 'SIMULATED' : 'SYNCED');
      db.prepare(`
        UPDATE appointments
        SET google_sync_status = ?, google_sync_error = NULL, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(finalSyncStatus, item.appointment_id);

      // Gravação do consumo da sessão controlada se executado em rede real
      if (!isSimulated && gatekeeperResult && gatekeeperResult.sessionId) {
        try {
          const sessionService = require('./googleCalendarSessionService');
          sessionService.recordSessionExecution(gatekeeperResult.sessionId);
        } catch (_) {}
      }

      processedCount++;
    } catch (err) {
      const errMsg = err.message || 'Falha ao sincronizar com Google Calendar';
      const isRevoked = errMsg.includes('invalid_grant') || errMsg.includes('Token has been expired or revoked');

      if (isRevoked) {
        db.prepare(`
          UPDATE google_calendar_tokens
          SET encrypted_tokens = NULL,
              is_connected = 0,
              last_error = 'Token revogado ou expirado no Google. Reconecte sua conta.',
              updated_at = CURRENT_TIMESTAMP
          WHERE user_id = ? AND (connected_at = ? OR connected_at IS NULL)
        `).run(item.user_id, initialConnectedAt || null);
      }

      // Se a conta já estiver desconectada ou token revogado, cancela a tarefa em vez de agendar retentativa
      const postCatchToken = db.prepare('SELECT is_connected FROM google_calendar_tokens WHERE user_id = ?').get(item.user_id);
      const isDisconnectedNow = !postCatchToken || postCatchToken.is_connected !== 1;

      if (isDisconnectedNow) {
        db.prepare(`
          UPDATE google_sync_outbox
          SET status = 'CANCELLED',
              last_error = ?,
              processed_at = CURRENT_TIMESTAMP,
              locked_at = NULL
          WHERE id = ?
        `).run(`CANCELLED_DISCONNECTED: ${errMsg}`, item.id);

        db.prepare(`
          UPDATE appointments
          SET google_sync_status = 'NOT_SYNCED',
              google_sync_error = ?,
              updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(errMsg, item.appointment_id);

        try {
          const salonNotificationService = require('./salonNotificationService');
          const svcRow = apt.service_id ? db.prepare('SELECT name FROM client_services WHERE id = ?').get(apt.service_id) : null;
          const stfRow = apt.staff_id ? db.prepare('SELECT name FROM client_staff WHERE id = ?').get(apt.staff_id) : null;

          salonNotificationService.enqueueNotificationTx(item.user_id, item.appointment_id, 'SYNC_FAILURE', {
            appointmentId: item.appointment_id,
            clientName: apt.client_name,
            clientPhone: apt.client_phone,
            serviceName: svcRow?.name || apt.title,
            staffName: stfRow?.name || 'Equipe',
            startDt: apt.start_datetime,
            error: errMsg,
          });
        } catch (notifyErr) {
          console.warn(`[outboxWorker] Erro ao enfileirar notificação de falha de sync (#${item.id}):`, notifyErr.message);
        }
      } else {
        const newAttempts = (item.attempts || 0) + 1;
        const maxAttempts = item.max_attempts || 5;
        const isFinal = newAttempts >= maxAttempts || isRevoked;
        const backoffMin = Math.min(Math.pow(2, newAttempts), 60);
        const nextRetry = isRevoked ? null : new Date(Date.now() + backoffMin * 60000).toISOString();

        db.prepare(`
          UPDATE google_sync_outbox
          SET status = ?, attempts = ?, last_error = ?, next_retry_at = ?, locked_at = NULL
          WHERE id = ?
        `).run(isFinal ? 'FAILED' : 'PENDING', newAttempts, errMsg, nextRetry, item.id);

        db.prepare(`
          UPDATE appointments
          SET google_sync_status = 'FAILED', google_sync_error = ?, updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(errMsg, item.appointment_id);

        if (isFinal) {
          try {
            const salonNotificationService = require('./salonNotificationService');
            const svcRow = apt.service_id ? db.prepare('SELECT name FROM client_services WHERE id = ?').get(apt.service_id) : null;
            const stfRow = apt.staff_id ? db.prepare('SELECT name FROM client_staff WHERE id = ?').get(apt.staff_id) : null;

            salonNotificationService.enqueueNotificationTx(item.user_id, item.appointment_id, 'SYNC_FAILURE', {
              appointmentId: item.appointment_id,
              clientName: apt.client_name,
              clientPhone: apt.client_phone,
              serviceName: svcRow?.name || apt.title,
              staffName: stfRow?.name || 'Equipe',
              startDt: apt.start_datetime,
              error: errMsg,
            });
          } catch (notifyErr) {
            console.warn(`[outboxWorker] Erro ao enfileirar notificação de falha de sync (#${item.id}):`, notifyErr.message);
          }
        }
      }
    }
  }

  return processedCount;
}

/**
 * Helper to determine if Hard Staging Lock applies
 */
function isHardStagingOrTest() {
  const mode = (process.env.APP_MODE || '').toLowerCase();
  return (
    mode === 'staging' ||
    mode === 'homologacao' ||
    process.env.HOMOLOGACAO === 'true' ||
    process.env.NODE_ENV === 'test' ||
    process.env.DISABLE_WHATSAPP === 'true' ||
    process.env.DISABLE_WHATSAPP_BOT === 'true' ||
    process.env.DISABLE_WHATSAPP_DISPATCH === 'true'
  );
}

/**
 * Executes delivery for a locked outbox item (status = 'PROCESSING')
 */
async function _processSingleWhatsAppItem(item) {
  const salonNotificationService = require('./salonNotificationService');
  const whatsappClient = require('../whatsapp/client');

  try {
    // 0.5. Pre-Flight Guard de Assinatura para Notificações de Salão (Comando 060.3.4)
    // Se a assinatura do salão expirou após o enfileiramento na outbox,
    // cancela o envio imediatamente (fail-closed) para impedir processamento indevido pós-vencimento.
    if (item.user_id && item.user_id > 0) {
      const productService = require('./productService');
      const access = productService.hasProductAccess(item.user_id, 'JESSICA');
      if (!access || !access.hasAccess) {
        db.prepare(`
          UPDATE whatsapp_notification_outbox
          SET status = 'CANCELLED',
              last_error = 'SUBSCRIPTION_EXPIRED: Assinatura do módulo Jéssica suspensa ou expirada',
              locked_at = NULL,
              sent_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(item.id);

        if (item.appointment_id && item.appointment_id > 0) {
          if (item.event_type === 'REMINDER_24H') {
            db.prepare(`
              UPDATE appointments
              SET reminder_24h_status = 'CANCELLED', updated_at = CURRENT_TIMESTAMP
              WHERE id = ?
            `).run(item.appointment_id);
          }
        }
        return { success: false, skipped: true, preflightFailed: true, status: 'CANCELLED', reason: 'SUBSCRIPTION_EXPIRED' };
      }
    }
    // 1. Deduplicação Fina Baseada em Hash de Conteúdo (dedup_hash nos últimos 5 minutos)
    // Permite remarcações ou alterações legítimas com conteúdo diferente sem bloqueio espúrio
    if (item.dedup_hash) {
      const recentDuplicate = db.prepare(`
        SELECT id FROM whatsapp_notification_outbox
        WHERE dedup_hash = ?
          AND status IN ('SENT', 'SIMULATED')
          AND datetime(sent_at) >= datetime('now', '-5 minutes')
          AND id != ?
        LIMIT 1
      `).get(item.dedup_hash, item.id);

      if (recentDuplicate) {
        db.prepare(`
          UPDATE whatsapp_notification_outbox
          SET status = 'DEDUPLICATED', sent_at = CURRENT_TIMESTAMP, last_error = 'Mensagem com conteúdo idêntico já entregue recentemente.', locked_at = NULL
          WHERE id = ?
        `).run(item.id);
        return { success: true, deduplicated: true, status: 'DEDUPLICATED' };
      }
    }

    // 1.5. Pre-Flight Guard para Lembretes B2C (REMINDER_24H)
    // Validação fail-closed antes de qualquer disparo de rede ou simulação:
    // Reavalia estado real do agendamento, consentimento LGPD, opt-out do cliente,
    // status ativo e correspondência temporal (contra remarcações concorrentes).
    if (item.event_type === 'REMINDER_24H' && item.appointment_id) {
      const apt = db.prepare(`
        SELECT a.*, sal.b2c_reminders_enabled
        FROM appointments a
        JOIN client_salons sal ON a.user_id = sal.user_id
        WHERE a.id = ?
      `).get(item.appointment_id);

      if (!apt) {
        db.prepare(`
          UPDATE whatsapp_notification_outbox
          SET status = 'CANCELLED', last_error = 'Pre-flight: Agendamento não encontrado no banco de dados', locked_at = NULL, sent_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(item.id);
        return { success: true, skipped: true, preflightFailed: true, status: 'CANCELLED', reason: 'APPOINTMENT_NOT_FOUND' };
      }

      if (apt.b2c_reminders_enabled !== 1) {
        db.prepare(`
          UPDATE whatsapp_notification_outbox
          SET status = 'CANCELLED', last_error = 'Pre-flight: Lembretes B2C desativados nas configurações do salão', locked_at = NULL, sent_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(item.id);
        return { success: true, skipped: true, preflightFailed: true, status: 'CANCELLED', reason: 'REMINDERS_DISABLED' };
      }

      if (apt.reminder_consent !== 1) {
        db.prepare(`
          UPDATE whatsapp_notification_outbox
          SET status = 'CANCELLED', last_error = 'Pre-flight: Consentimento LGPD revogado ou ausente', locked_at = NULL, sent_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(item.id);
        return { success: true, skipped: true, preflightFailed: true, status: 'CANCELLED', reason: 'CONSENT_REVOKED' };
      }

      // Supressão: checar lista de opt-out
      const optout = db.prepare(`
        SELECT id FROM salon_client_optouts
        WHERE user_id = ? AND (phone = ? OR phone = ('55' || ?))
        LIMIT 1
      `).get(apt.user_id, item.recipient_phone, item.recipient_phone.replace(/^55/, ''));
      if (optout) {
        db.prepare(`
          UPDATE whatsapp_notification_outbox
          SET status = 'CANCELLED', last_error = 'Pre-flight: Cliente cadastrado na lista de supressão (opt-out)', locked_at = NULL, sent_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(item.id);
        return { success: true, skipped: true, preflightFailed: true, status: 'CANCELLED', reason: 'CLIENT_OPTOUT' };
      }

      const activeStatuses = ['AGENDADO', 'CONFIRMADO', 'SCHEDULED', 'CONFIRMED'];
      if (!activeStatuses.includes(apt.status)) {
        db.prepare(`
          UPDATE whatsapp_notification_outbox
          SET status = 'CANCELLED', last_error = 'Pre-flight: Agendamento inativo ou cancelado (' || ? || ')', locked_at = NULL, sent_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(apt.status, item.id);
        return { success: true, skipped: true, preflightFailed: true, status: 'CANCELLED', reason: 'INACTIVE_STATUS' };
      }

      // Checar se o horário ainda é o mesmo do lembrete (caso tenha sido remarcado)
      if (item.dedup_hash) {
        const expectedSignature = `${apt.user_id}:${apt.id}:REMINDER_24H:${item.recipient_phone}:${apt.start_datetime}`;
        const expectedHash = crypto.createHash('sha256').update(expectedSignature).digest('hex');
        if (item.dedup_hash !== expectedHash) {
          db.prepare(`
            UPDATE whatsapp_notification_outbox
            SET status = 'CANCELLED', last_error = 'Pre-flight: Horário do agendamento alterado após criação do lembrete', locked_at = NULL, sent_at = CURRENT_TIMESTAMP
            WHERE id = ?
          `).run(item.id);
          return { success: true, skipped: true, preflightFailed: true, status: 'CANCELLED', reason: 'SCHEDULE_ALTERED' };
        }
      }
    }

    // 2. Disparo via Camada Final de Transporte do WhatsApp
    // CORREÇÃO 1 (COMANDO 028): Eliminação definitiva de fallback global (Fail-Closed)
    const jid = `${item.recipient_phone}@s.whatsapp.net`;
    let sentResult;

    if (item.user_id && item.user_id > 0) {
      // Notificações de salão são despachadas exclusivamente pela sessão do próprio salão
      const salonSessionManager = require('../whatsapp/salonSessionManager');
      sentResult = await salonSessionManager.sendSalonMessage(item.user_id, jid, item.message_text);
    } else {
      // Apenas mensagens administrativas do sistema (sem salão associado) utilizam o cliente global
      if (!whatsappClient || typeof whatsappClient.sendWhatsAppMessage !== 'function') {
        throw new Error('WHATSAPP_CLIENT_UNAVAILABLE: Cliente WhatsApp global offline ou não inicializado no servidor.');
      }
      sentResult = await whatsappClient.sendWhatsAppMessage(jid, item.message_text);
    }

    if (sentResult?.simulated) {
      db.prepare(`
        UPDATE whatsapp_notification_outbox
        SET status = 'SIMULATED', is_simulated = 1, sent_at = CURRENT_TIMESTAMP, last_error = NULL, locked_at = NULL
        WHERE id = ?
      `).run(item.id);

      if (item.appointment_id && item.appointment_id > 0) {
        if (item.event_type === 'REMINDER_24H') {
          db.prepare(`
            UPDATE appointments
            SET reminder_24h_status = 'SIMULATED', updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
          `).run(item.appointment_id);
        } else {
          db.prepare(`
            UPDATE appointments
            SET whatsapp_notified = 2, updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
          `).run(item.appointment_id);
        }
      }

      salonNotificationService.recordMockNotification(item);
      return { success: true, simulated: true, is_simulated: true, status: 'SIMULATED', messageId: sentResult.messageId };
    }

    if (!sentResult || !sentResult.messageId) {
      throw new Error('BAILEYS_EMPTY_CONFIRMATION: Confirmação de entrega vazia do Baileys (sem messageId).');
    }

    db.prepare(`
      UPDATE whatsapp_notification_outbox
      SET status = 'SENT', is_simulated = 0, sent_at = CURRENT_TIMESTAMP, last_error = NULL, locked_at = NULL
      WHERE id = ?
    `).run(item.id);

    if (item.appointment_id && item.appointment_id > 0) {
      if (item.event_type === 'REMINDER_24H') {
        db.prepare(`
          UPDATE appointments
          SET reminder_24h_status = 'SENT', updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(item.appointment_id);
      } else {
        db.prepare(`
          UPDATE appointments
          SET whatsapp_notified = 1, updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(item.appointment_id);
      }
    }

    return { success: true, sent: true, simulated: false, status: 'SENT', messageId: sentResult.messageId };
  } catch (err) {
    const sanitizedError = (err.message || 'Erro desconhecido')
      .replace(/Bearer\s+[A-Za-z0-9-_.]+/gi, 'Bearer [REDACTED]')
      .slice(0, 500);

    const newAttempts = (item.attempts || 0) + 1;
    const maxAttempts = item.max_attempts || 5;
    const isFinal = newAttempts >= maxAttempts;
    const backoffMin = Math.min(Math.pow(2, newAttempts), 60);
    const nextRetry = new Date(Date.now() + backoffMin * 60000).toISOString();

    db.prepare(`
      UPDATE whatsapp_notification_outbox
      SET status = ?, attempts = ?, last_error = ?, next_retry_at = ?, locked_at = NULL
      WHERE id = ?
    `).run(isFinal ? 'FAILED' : 'PENDING', newAttempts, sanitizedError, nextRetry, item.id);

    // Salvaguarda: NUNCA atualiza whatsapp_notified = 1 em caso de erro!
    if (item.appointment_id && item.appointment_id > 0) {
      try {
        if (item.event_type === 'REMINDER_24H') {
          if (isFinal) {
            db.prepare("UPDATE appointments SET reminder_24h_status = 'FAILED', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(item.appointment_id);
          }
        } else {
          db.prepare('UPDATE appointments SET whatsapp_notified = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(item.appointment_id);
        }
      } catch (_) {}
    }

    return {
      success: false,
      error: sanitizedError,
      status: isFinal ? 'FAILED' : 'PENDING',
      attempts: newAttempts,
      maxAttempts,
      nextRetryAt: nextRetry,
    };
  }
}

/**
 * Processes a specific outbox item atomically respecting next_retry_at and max_attempts
 */
async function processWhatsAppOutboxItem(outboxId) {
  const lock = db.prepare(`
    UPDATE whatsapp_notification_outbox
    SET status = 'PROCESSING', locked_at = CURRENT_TIMESTAMP
    WHERE id = ?
      AND status = 'PENDING'
      AND (next_retry_at IS NULL OR datetime(next_retry_at) <= datetime('now'))
      AND attempts < COALESCE(max_attempts, 5)
  `).run(outboxId);

  if (lock.changes === 0) {
    const current = db.prepare('SELECT * FROM whatsapp_notification_outbox WHERE id = ?').get(outboxId);
    if (!current) {
      return { success: false, skipped: true, reason: 'ITEM_NOT_FOUND', status: null };
    }
    if (['SENT', 'SIMULATED', 'DEDUPLICATED'].includes(current.status)) {
      return { success: true, skipped: true, reason: 'ALREADY_PROCESSED', status: current.status, item: current };
    }
    if (current.status === 'PROCESSING') {
      return { success: false, skipped: true, reason: 'ALREADY_IN_FLIGHT', status: current.status, item: current };
    }
    if (current.status === 'FAILED' || (current.attempts || 0) >= (current.max_attempts || 5)) {
      return { success: false, skipped: true, reason: 'MAX_ATTEMPTS_EXCEEDED', status: current.status, item: current };
    }
    if (current.next_retry_at && new Date(current.next_retry_at).getTime() > Date.now()) {
      return {
        success: false,
        skipped: true,
        reason: 'RETRY_NOT_DUE',
        status: current.status,
        nextRetryAt: current.next_retry_at,
        item: current,
      };
    }
    return { success: false, skipped: true, reason: 'LOCK_UNAVAILABLE', status: current.status, item: current };
  }

  const item = db.prepare('SELECT * FROM whatsapp_notification_outbox WHERE id = ?').get(outboxId);
  return await _processSingleWhatsAppItem(item);
}

/**
 * Processes pending items in the WhatsApp notification outbox
 */
async function processWhatsAppOutbox(filterUserId = null) {
  let sql = `
    SELECT * FROM whatsapp_notification_outbox
    WHERE status = 'PENDING'
      AND (next_retry_at IS NULL OR datetime(next_retry_at) <= datetime('now'))
      AND attempts < COALESCE(max_attempts, 5)
  `;
  const params = [];
  if (filterUserId) {
    sql += ' AND user_id = ?';
    params.push(filterUserId);
  }
  sql += ' ORDER BY id ASC LIMIT 20';

  const items = db.prepare(sql).all(...params);
  let processedCount = 0;

  for (const item of items) {
    // 1. Lock item atomically
    const lock = db.prepare(`
      UPDATE whatsapp_notification_outbox
      SET status = 'PROCESSING', locked_at = CURRENT_TIMESTAMP
      WHERE id = ? AND status = 'PENDING'
    `).run(item.id);

    if (lock.changes === 0) continue;

    const result = await _processSingleWhatsAppItem(item);
    if (result.success) {
      processedCount++;
    }
  }

  return processedCount;
}

/**
 * Runs recovery and processes all pending outbox tasks
 */
async function processAllPending(filterUserId = null) {
  if (isProcessing) {
    pendingTrigger = true;
    return { skipped: true, isProcessing: true };
  }

  isProcessing = true;
  try {
    recoverStalledTasks();
    const gCount = await processGoogleSyncOutbox(filterUserId);
    const wCount = await processWhatsAppOutbox(filterUserId);
    return { success: true, googleProcessed: gCount, whatsappProcessed: wCount };
  } finally {
    isProcessing = false;
    if (pendingTrigger) {
      pendingTrigger = false;
      setImmediate(() => processAllPending());
    }
  }
}

/**
 * Wakes the worker to process outbox in the next tick
 */
function notify() {
  setImmediate(() => {
    processAllPending().catch((err) => {
      console.warn('[OutboxWorker] Erro durante processamento assíncrono notificado:', err.message);
    });
  });
}

/**
 * Starts the periodic outbox background worker
 */
function startWorker(intervalMs = 10000) {
  if (workerTimer) return;
  // Recover and process immediately on startup
  processAllPending().catch((e) => console.warn('[OutboxWorker] Erro no ciclo inicial:', e.message));
  workerTimer = setInterval(() => {
    processAllPending().catch((e) => console.warn('[OutboxWorker] Erro no ciclo periódico:', e.message));
  }, intervalMs);
  if (workerTimer.unref) workerTimer.unref();
}

/**
 * Stops the outbox background worker
 */
function stopWorker() {
  if (workerTimer) {
    clearInterval(workerTimer);
    workerTimer = null;
  }
}

module.exports = {
  recoverStalledTasks,
  processGoogleSyncOutbox,
  processWhatsAppOutbox,
  processWhatsAppOutboxItem,
  processAllPending,
  notify,
  triggerWorkerImmediate: notify,
  startWorker,
  stopWorker,
};
