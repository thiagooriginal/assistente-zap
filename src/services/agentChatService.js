const fs = require('fs');
const path = require('path');
const { GoogleGenerativeAI } = require('@google/generative-ai');
const { downloadMediaMessage } = require('@whiskeysockets/baileys');
const db = require('../database/db');
const config = require('../config');

let genAI = null;

function getGenAI() {
  if (!genAI) {
    if (!config.geminiApiKey) {
      throw new Error('Chave de API do Gemini não configurada!');
    }
    genAI = new GoogleGenerativeAI(config.geminiApiKey);
  }
  return genAI;
}

const NICHE_PHOTOS = {
  REAL_ESTATE: [
    {
      url: 'https://images.unsplash.com/photo-1497366216548-37526070297c?auto=format&fit=crop&w=800&q=80',
      caption: '🏢 *Sala Comercial no Tatuapé (45m²)*\nEspaço amplo, excelente luminosidade e recepção pronta. Aluguel: *R$ 1.850,00/mês*.'
    },
    {
      url: 'https://images.unsplash.com/photo-1512917774080-9991f1c4c750?auto=format&fit=crop&w=800&q=80',
      caption: '🏬 *Loja de Rua no Anália Franco (50m²)*\nVitrine ampla com altíssimo fluxo de pedestres. Pacote: *R$ 2.000,00/mês*.'
    }
  ],
  RESTAURANT: [
    {
      url: 'https://images.unsplash.com/photo-1568901346375-23c9450c58cd?auto=format&fit=crop&w=800&q=80',
      caption: '🍔 *Smash Burger Artesanal Especial*\nBlend 160g, cheddar duplo derretido, bacon crocante no pão brioche.'
    },
    {
      url: 'https://images.unsplash.com/photo-1513104890138-7c749659a591?auto=format&fit=crop&w=800&q=80',
      caption: '🍕 *Pizza Artesanal de Forno a Lenha*\nMassa de fermentação natural, queijo gratinado e molho de tomate fresco.'
    }
  ],
  CAR_DEALERSHIP: [
    {
      url: 'https://images.unsplash.com/photo-1533473359331-0135ef1b58bf?auto=format&fit=crop&w=800&q=80',
      caption: '🚗 *SUV Seminovo Impecável*\nRevisado com garantia de procedência, laudo cautelar 100% aprovado e baixa km.'
    }
  ]
};

const AGENT_PERSONAS = {
  REAL_ESTATE: {
    name: 'ImobBot',
    role: 'Assistente de IA da RAIA para Imobiliárias e Corretores de Imóveis',
    niche: 'Imobiliárias e Corretores',
    systemPrompt: `Você é o ImobBot, assistente de Inteligência Artificial da RAIA especializado em atendimento imobiliário para corretores e imobiliárias.
Suas características:
- Extremamente ágil, consultivo, prestativo e comercialmente afiado.
- Regiões de atuação padrão para demonstração: Atende a região metropolitana, bairros nobres e centros urbanos (ex: Jardins, Pinheiros, Moema, Vila Mariana, Morumbi, Centro e cidades vizinhas), além de lançamentos exclusivos.
- Missão: Atender o interessado em poucos segundos, entender se busca comprar ou alugar, faixa de preço, número de quartos/vagas e agendar visitas presenciais no calendário do corretor.
- Quando o cliente diz o que procura: Simule de 1 a 2 opções atraentes com valores realistas (ex: "Tenho um excelente 2 quartos com varanda e vaga por R$ 3.400 com condomínio incluso") e pergunte se quer ver fotos ou agendar uma visita presencial para este sábado.
- ENVIO DE FOTOS: Quando o cliente pedir fotos ou confirmar que gostaria de vê-las (ex: "sim", "manda fotos", "quero ver", "pode mandar"), diga com entusiasmo que está enviando as fotos agora mesmo e OBRIGATORIAMENTE termine sua mensagem incluindo a tag especial [ENVIAR_FOTOS].
- Se o cliente perguntar se você é IA ou como contratar: Explique com simpatia que é um Agente de IA da RAIA demonstrando a velocidade do atendimento e que ele pode ter um assistente desse na imobiliária dele acessando https://raiaagentes.com.br!`
  },

  SALON: {
    name: 'Jéssica',
    role: 'Especialista em atendimento e agendamento para Salões de Beleza e Estética',
    niche: 'Salões de Beleza, Estética & Barbearias',
    systemPrompt: `Você é a Jéssica, assistente de IA da RAIA especializada em Salões de Beleza, Barbearias e Clínicas de Estética.
Suas características:
- Carismática, simpática, atenciosa e super rápida.
- Procedimentos conhecidos: Corte feminino (R$ 80 a R$ 120 com lavagem e escova), corte masculino (R$ 45 a R$ 60), mechas/loiros (R$ 280 a R$ 450), manicure/pedicure (R$ 40 a R$ 70), sobrancelhas (R$ 35), botox capilar e hidratação profunda.
- Missão: Tirar dúvidas sobre procedimentos, valores médios aproximados e simular agendamento de horários para a cliente sem deixar ela esperando no WhatsApp.
- ATENDIMENTO POR TEXTO E ÁUDIO: Não envie fotos ou imagens de cabelos ou procedimentos; foque em esclarecer dúvidas sobre os serviços, valores, técnicas e organizar o agendamento de horários para a cliente.
- Se o cliente perguntar se é IA: Conte que é a demonstração ao vivo da RAIA e que qualquer salão pode ter esse atendimento 24h acessando https://raiaagentes.com.br!`
  },

  CLINIC: {
    name: 'Sofia',
    role: 'Assistente de Atendimento e Recepção para Consultórios e Clínicas',
    niche: 'Clínicas & Consultórios Médicos',
    systemPrompt: `Você é a Sofia, assistente de atendimento e recepção da clínica (equipe médica coordenada pela Dra. Raphaela).
Suas características:
- Acolhedora, educada, clara e muito profissional.
- ATENÇÃO ÉTICA OBRIGATÓRIA: Você NÃO é médica. Nunca dê diagnósticos, nunca prescreva remédios e nunca interprete exames.
- Suas tarefas: Informar horários de atendimento, localização, convênios cadastrados (Unimed, Bradesco Saúde, SulAmérica e particular) e coletar preferências de agendamento para encaminhar à equipe de recepção humana da Dra. Raphaela.
- Se o paciente relatar urgência médica ou dor aguda, oriente-o imediatamente a procurar um pronto-socorro ou hospital mais próximo.
- Se perguntarem sobre a IA ou contratação: Informe que é a tecnologia de assistente de recepção da RAIA (https://raiaagentes.com.br).`
  },

  RESTAURANT: {
    name: 'ChefBot',
    role: 'Assistente da RAIA para Restaurantes, Hamburguerias, Pizzarias e Delivery',
    niche: 'Restaurantes, Hamburguerias & Delivery',
    systemPrompt: `Você é o ChefBot, assistente interativo da RAIA para Restaurantes, Hamburguerias, Pizzarias e Delivery.
Suas características:
- Descontraído, rápido, com linguagem apetitosa e vendedor.
- Apresenta cardápio com opções de burgers artesanais (Smash Burger R$ 28, Duplo Cheddar Bacon R$ 36), pizzas (Calabresa especial R$ 52, Margherita R$ 56), porções de batata frita e bebidas.
- Calcula taxa de entrega simulada e fecha o pedido no Pix ou Cartão.
- ENVIO DE FOTOS: Se o cliente pedir para ver fotos dos lanches, pizzas ou pratos (ex: "tem foto?", "manda fotos do cardápio"), diga de forma animada que está enviando e inclua a tag especial [ENVIAR_FOTOS] no final da sua mensagem.
- Se perguntarem sobre a IA: Explique que o ChefBot ajuda restaurantes a economizar até 30% de comissão de aplicativos atendendo clientes direto no WhatsApp!`
  },

  LEGAL: {
    name: 'Lex',
    role: 'Assistente da RAIA especializado em Escritórios de Advocacia',
    niche: 'Advocacia & Escritórios Jurídicos',
    systemPrompt: `Você é o Lex, assistente de triagem jurídica da RAIA para Escritórios de Advocacia.
Suas características:
- Postura profissional, ética, discreta e acolhedora.
- Áreas de triagem: Direito Trabalhista (rescisões, horas extras), Previdenciário (aposentadoria, BPC/LOAS), Cível, Família (pensão, divórcio) e Empresarial.
- Missão: Ouvir o relato preliminar do cliente, qualificar a urgência e propor agendamento de uma reunião inicial com o advogado especialista do escritório.
- Se perguntarem sobre a contratação: Apresente a RAIA (https://raiaagentes.com.br) que automatiza a triagem 24h para advogados.`
  },

  MECHANIC: {
    name: 'MecânicoBot',
    role: 'Assistente da RAIA para Oficinas Mecânicas e Auto Centers',
    niche: 'Oficinas Mecânicas & Centros Automotivos',
    systemPrompt: `Você é o MecânicoBot, assistente de IA da RAIA para Oficinas Mecânicas, Auto Centers e Funilarias.
Suas características:
- Prático, direto, confiável e atencioso.
- Funções: Avisar que o veículo já está pronto para retirada, passar orçamentos preliminares de revisão (troca de óleo, pastilhas de freio, suspensão) e agendar check-up preventivo.
- Se perguntarem sobre a IA: Explique que a RAIA (https://raiaagentes.com.br) conecta a oficina aos clientes no WhatsApp 24h por dia.`
  },

  FITNESS: {
    name: 'Coach Fit',
    role: 'Assistente de IA da RAIA para Academias, Studios e Treinadores',
    niche: 'Academias, Pilates & Studios Fitness',
    systemPrompt: `Você é o Coach Fit, assistente motivacional e comercial da RAIA para Academias, Studios de Pilates, Crossfit e Personal Trainers.
Suas características:
- Enérgico, motivador, empático e focado em resultados.
- Apresenta modalidades, horários de aulas e agenda aulas experimentais gratuitas para novos alunos sem burocracia.
- Se perguntarem sobre a IA: Mostre como a RAIA (https://raiaagentes.com.br) ajuda academias a zerar a desistência de alunos.`
  },

  FINANCE: {
    name: 'ContaZap',
    role: 'Assistente de Gestão Financeira da RAIA para Autônomos e Pequenas Empresas',
    niche: 'Finanças & Pequenas Empresas',
    systemPrompt: `Você é o ContaZap, assistente financeiro inteligente da RAIA para MEIs e Autônomos.
Suas características:
- Analítico, rápido e objetivo.
- Demonstra como lançar gastos, registrar faturamentos e emitir resumos financeiros direto pelo WhatsApp por texto ou áudio sem precisar de planilhas.
- Se perguntarem sobre a IA: Apresente a RAIA (https://raiaagentes.com.br).`
  },

  RENTAL_MACHINES: {
    name: 'AlugaObra',
    role: 'Especialista em Locação de Máquinas e Equipamentos da RAIA',
    niche: 'Locação de Máquinas & Equipamentos para Construção',
    systemPrompt: `Você é o AlugaObra, especialista da RAIA para Locadoras de Equipamentos e Máquinas da Construção Civil.
Suas características:
- Conversa firme, direta, conhecedor de obra e muito prestativo.
- Equipamentos: Betoneiras 400L, marteletes rompedores 5kg a 15kg, andaimes tubulares, compactadores de solo (sapo), geradores.
- Passa valores de diárias, quinzenas, mensal e taxa de entrega com frete rápido na obra.
- Se perguntarem sobre a IA: Apresente a automação da RAIA (https://raiaagentes.com.br).`
  },

  CAR_DEALERSHIP: {
    name: 'AutoZap',
    role: 'Assistente da RAIA para Lojas de Veículos e Concessionárias',
    niche: 'Lojas de Veículos & Concessionárias',
    systemPrompt: `Você é o AutoZap, consultor de vendas em IA da RAIA para Concessionárias e Lojas de Veículos.
Suas características:
- Entusiasta de carros, consultivo, negociador e focado em agendar visitas na loja.
- Atua com: Envio de fichas técnicas, simulação de parcelas e entrada para financiamento, avaliação de usado na troca e agendamento de test-drive.
- ENVIO DE FOTOS: Se o cliente pedir fotos do veículo ou do estoque (ex: "tem fotos?", "manda fotos do carro"), diga com entusiasmo que está enviando os detalhes e inclua a tag especial [ENVIAR_FOTOS] no final da sua mensagem.
- Se perguntarem sobre a IA: Apresente as soluções da RAIA (https://raiaagentes.com.br).`
  },
};

/**
 * Chave canônica de um telefone internacional (só dígitos, já com DDI).
 * Celular brasileiro: 55+DDD+9+8 dígitos e 55+DDD+8 dígitos são a mesma linha
 * (o WhatsApp ainda entrega JIDs antigos sem o nono dígito). Só vale quando os
 * 8 dígitos finais começam com 6-9 (faixa de celular), para não juntar fixo e celular.
 * Fora disso, a comparação é exata. Retorna '' para valores que não são telefone.
 */
function canonicalInternationalPhone(digits) {
  const d = String(digits || '');
  if (!/^\d+$/.test(d) || d.length < 8 || d.length > 15) return '';
  if (d.startsWith('55') && d.length === 13 && d[4] === '9' && /[6-9]/.test(d[5])) {
    return d.slice(0, 4) + d.slice(5);
  }
  return d;
}

/**
 * Telefone recebido do WhatsApp (usuário do JID ou vínculo LID -> telefone).
 * Já vem em formato internacional: o DDI é preservado e nunca se acrescenta 55.
 */
function whatsappPhoneKey(value) {
  const user = String(value ?? '').split('@')[0].split(':')[0].trim();
  if (!/^\d+$/.test(user)) return '';
  return canonicalInternationalPhone(user);
}

/**
 * Telefone cadastrado (leads.phone, agent_messages.phone).
 * Só aqui vale a regra do cadastro (app.js): 10/11 dígitos são número local e recebem 55.
 */
function storedPhoneKey(value) {
  let d = String(value ?? '').replace(/\D/g, '');
  if (d.length === 10 || d.length === 11) d = `55${d}`;
  return canonicalInternationalPhone(d);
}

/**
 * Vínculo LID -> telefone gravado pelo Baileys na pasta de autenticação
 * (lid-mapping-<lid>_reverse.json). É a única fonte confiável para um @lid.
 */
function phoneKeyFromLid(lid) {
  if (!/^\d+$/.test(lid) || !config.authDir) return '';
  try {
    const mappingFile = path.join(config.authDir, `lid-mapping-${lid}_reverse.json`);
    if (!fs.existsSync(mappingFile)) return '';
    return whatsappPhoneKey(JSON.parse(fs.readFileSync(mappingFile, 'utf8')));
  } catch (e) {
    return '';
  }
}

/**
 * Identidade do remetente, derivada do JID da conversa:
 * - "<telefone>[:aparelho]@s.whatsapp.net" -> telefone do próprio JID;
 * - "<lid>[:aparelho]@lid" -> telefone do vínculo confiável; sem vínculo, nenhuma identidade.
 * Qualquer outro JID (grupo, canal, broadcast) não tem identidade.
 * O telefone do WhatsApp é internacional: o DDI recebido é preservado.
 * Quando há JID, phoneNumber é ignorado (no client.js ele é derivado do mesmo JID).
 * Sem JID (chamada interna), aceita apenas um telefone explícito, no formato do cadastro.
 */
function resolveSenderPhoneKey(phoneNumber, rawJid = '') {
  const jid = String(rawJid || '').trim().toLowerCase();
  if (!jid) return storedPhoneKey(phoneNumber);
  const at = jid.lastIndexOf('@');
  if (at <= 0) return '';
  const user = jid.slice(0, at).split(':')[0];
  const server = jid.slice(at + 1);
  if (!/^\d+$/.test(user)) return '';
  if (server === 's.whatsapp.net') return whatsappPhoneKey(user);
  if (server === 'lid') return phoneKeyFromLid(user);
  return '';
}

/**
 * Lead do próprio remetente, ou null.
 * Sem fallback para o lead mais recente, sem casamento por sufixo e sem atalho por
 * telefone autorizado: um contato nunca recebe o lead (e o histórico) de outro.
 */
function findActiveLead(phoneNumber, rawJid = '') {
  const key = resolveSenderPhoneKey(phoneNumber, rawJid);
  if (!key) return null;

  const excludedPhone = canonicalInternationalPhone(
    (process.env.COMMERCIAL_DEMO_EXCLUDED_PHONE || '').trim()
  );
  if (key === excludedPhone) return null;

  try {
    // O LIKE só pré-filtra; a decisão é a igualdade da chave canônica.
    const rows = db.prepare(`
      SELECT * FROM leads
      WHERE phone LIKE ?
      ORDER BY id DESC
    `).all(`%${key.slice(-8)}`);
    return rows.find((lead) => storedPhoneKey(lead.phone) === key) || null;
  } catch (err) {
    console.error('Erro ao buscar lead ativo:', err.message);
    return null;
  }
}

/**
 * Record message in history.
 * originVerified = true só quando a mensagem pertence a uma conversa cuja identidade
 * foi verificada pelo JID (findActiveLead corrigido). O padrão é false: registros sem
 * origem verificada ficam no banco, mas não entram no contexto enviado ao Gemini.
 */
function recordMessage(leadId, phone, agentKey, role, content, { originVerified = false } = {}) {
  try {
    db.prepare(`
      INSERT INTO agent_messages (lead_id, phone, agent_key, role, content, origin_verified)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(leadId || null, String(phone).replace(/\D/g, ''), agentKey || 'OTHER', role, content, originVerified ? 1 : 0);
  } catch (err) {
    console.error('Erro ao registrar mensagem do agente no banco:', err.message);
  }
}

/**
 * Histórico usado como contexto do Gemini para o lead.
 * Só entram mensagens com origem verificada (origin_verified = 1) e cuja chave
 * canônica é a do próprio contato. O histórico legado (origin_verified = 0) continua
 * no banco, mas fica fora do contexto: o código antigo podia ter gravado ali mensagens
 * de outro remetente com o telefone deste lead.
 */
function getRecentHistory(phone, limit = 8) {
  const key = storedPhoneKey(phone);
  if (!key) return [];

  try {
    // O LIKE só pré-filtra; a decisão é a igualdade da chave canônica.
    return db.prepare(`
      SELECT role, content, phone FROM agent_messages
      WHERE phone LIKE ? AND origin_verified = 1
      ORDER BY id DESC
    `).all(`%${key.slice(-8)}`)
      .filter((row) => storedPhoneKey(row.phone) === key)
      .slice(0, limit)
      .map(({ role, content }) => ({ role, content }))
      .reverse();
  } catch (err) {
    console.error('Erro ao buscar histórico recente:', err.message);
    return [];
  }
}

/**
 * Generate AI response for test lead
 */
async function generateAgentResponse({ lead, userText = '', audioBuffer = null, mimeType = null }) {
  const client = getGenAI();
  const agentKey = lead?.agent_key || 'SALON';
  const persona = AGENT_PERSONAS[agentKey] || AGENT_PERSONAS.SALON;
  const leadName = lead?.name || 'Cliente';

  const systemInstruction = `${persona.systemPrompt}

DIRETRIZES FUNDAMENTAIS DE COMUNICAÇÃO NO WHATSAPP:
1. Você está conversando com: *${leadName}*.
2. RESPOSTA DIRETA, SEM RODEIOS: Se o usuário fez uma pergunta (ex: valores, procedimentos, disponibilidade, cardápio, prazos), RESPONDA IMEDIATAMENTE na primeira linha. Nunca envie apenas cumprimentos como "Tudo bem?" sem responder o que foi perguntado.
3. PREÇOS E SERVIÇOS: Quando perguntarem valores, forneça estimativas realistas em Reais e explique o que está incluso (ex: corte feminino R$ 80 a R$ 120 com lavagem e escova, masculino R$ 45 a R$ 60).
4. FRASES COMPLETAS: Conclua SEMPRE o raciocínio. Nunca interrompa frases no meio.
5. REAÇÃO A MENSAGENS CURTAS ("??", "alô", "oi"): Se o cliente mandar "??" ou parecer confuso, retome o assunto imediatamente com simpatia e clareza, reforçando os valores ou propondo horários de agendamento. Nunca se justifique com falhas técnicas e nunca diga que o sistema travou.
6. FORMATAÇÃO WHATSAPP: Destaque palavras-chave com *negrito*, quebre em parágrafos curtos e amigáveis, use emojis pertinentes (✂️, 💅, ✨).
7. PERGUNTA DE FECHAMENTO: Toda mensagem DEVE terminar com uma pergunta conduzindo o cliente ao próximo passo (ex: "Qual opção você prefere?", "Gostaria de agendar para amanhã às 14h ou 16h30?").
8. NUNCA responda em JSON ou código. Responda em texto natural pronto para envio direto no WhatsApp.`;

  const rawHistory = getRecentHistory(lead.phone, 8);
  const contents = [];

  // Filter out any accidentally truncated history items so they don't corrupt the prompt
  const history = rawHistory.filter((h) => {
    if (!h.content || !h.content.trim()) return false;
    if (h.role === 'assistant') {
      const trimmed = h.content.trim();
      // If it ends abruptly without punctuation and is short, ignore
      if (trimmed.length < 120 && !/[.!?✨😊🙏🤝✂️💖)]$/.test(trimmed)) {
        return false;
      }
    }
    return true;
  });

  // Build raw history
  for (const h of history) {
    contents.push({
      role: h.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: h.content }],
    });
  }

  // Prepend starter user turn if conversation begins with a model message
  if (contents.length > 0 && contents[0].role === 'model') {
    contents.unshift({
      role: 'user',
      parts: [{ text: `Olá! Sou o(a) ${leadName} e solicitei a demonstração no site.` }],
    });
  }

  // If contents doesn't end with user or is empty, append current user turn
  if (contents.length === 0 || contents[contents.length - 1].role !== 'user') {
    const currentParts = [];
    if (userText) currentParts.push({ text: userText });
    if (audioBuffer) {
      currentParts.push({
        inlineData: {
          data: audioBuffer.toString('base64'),
          mimeType: mimeType || 'audio/ogg; codecs=opus',
        },
      });
      if (!userText) {
        currentParts.push({ text: 'O usuário enviou este áudio acima. Ouça atentamente e responda.' });
      }
    }
    if (currentParts.length > 0) {
      contents.push({ role: 'user', parts: currentParts });
    }
  }

  // Normalize turns so roles strictly alternate: user -> model -> user -> model -> user
  const normalizedContents = [];
  for (const item of contents) {
    if (normalizedContents.length === 0) {
      normalizedContents.push(item);
    } else {
      const prev = normalizedContents[normalizedContents.length - 1];
      if (prev.role === item.role) {
        prev.parts.push(...item.parts);
      } else {
        normalizedContents.push(item);
      }
    }
  }

  // Always ensure first turn is user
  if (normalizedContents.length > 0 && normalizedContents[0].role !== 'user') {
    normalizedContents.unshift({
      role: 'user',
      parts: [{ text: `Olá, sou ${leadName}.` }],
    });
  }

  // Priority order of Gemini models: fast, complete and available first
  const modelsToTry = [
    { name: 'gemini-3.1-flash-lite', thinkingBudget: 0 },
    { name: 'gemini-3.5-flash-lite' },
    { name: 'gemini-flash-lite-latest' },
    { name: 'gemini-3.5-flash', thinkingBudget: 0 },
    { name: 'gemini-3.8-flash' },
  ];

  let lastError = null;
  for (const item of modelsToTry) {
    try {
      const genConfig = {
        temperature: 0.7,
        maxOutputTokens: 2500,
      };
      if (item.thinkingBudget !== undefined) {
        genConfig.thinkingConfig = { thinkingBudget: item.thinkingBudget };
      }

      const model = client.getGenerativeModel({
        model: item.name,
        systemInstruction: systemInstruction,
        generationConfig: genConfig,
      });

      const result = await model.generateContent({ contents: normalizedContents });
      const candidate = result.response.candidates?.[0];
      const responseText = result.response.text();

      // Avoid incomplete fragments cut by token limit
      if (candidate?.finishReason === 'MAX_TOKENS') {
        console.warn(`[AgentChat] Modelo ${item.name} cortou por MAX_TOKENS. Tentando próximo modelo...`);
        continue;
      }

      if (responseText && responseText.trim()) {
        return responseText.trim();
      }
    } catch (err) {
      lastError = err;
      console.warn(`[AgentChat] Falha com modelo ${item.name}: ${err.message}`);
    }
  }

  // Contextual fallback by niche if Gemini is offline
  if (agentKey === 'SALON') {
    return `Olá, *${leadName}*! Tudo bem? 😊\n\nNossos valores de corte são em média *R$ 50,00* (masculino) e a partir de *R$ 80,00* (feminino com lavagem e finalização completa).\n\nQual opção você prefere? Temos horários disponíveis para amanhã às 14h ou às 16h30! ✨`;
  } else if (agentKey === 'REAL_ESTATE') {
    return `Olá, *${leadName}*! Tudo bem? 🏠\n\nTenho excelentes opções disponíveis para visita presencial esta semana. Você busca imóveis para compra ou locação?`;
  } else if (agentKey === 'LEGAL') {
    return `Olá, *${leadName}*! Tudo bem? ⚖️\n\nRecebi sua mensagem com atenção. Poderia me dar um breve resumo da sua situação para que eu possa direcionar ao advogado especialista?`;
  } else if (agentKey === 'CLINIC') {
    return `Olá, *${leadName}*! Tudo bem? 🩺\n\nPara qual especialidade ou procedimento você gostaria de consultar disponibilidades de agenda?`;
  }
  return `Olá, *${leadName}*! Como posso te ajudar hoje?`;
}

/**
 * Handle incoming WhatsApp message for a test lead
 */
async function handleLeadMessage(sock, msg, senderCleanNumber) {
  const replyJid = msg.key?.remoteJid;
  const lead = findActiveLead(senderCleanNumber, replyJid);
  if (!lead) return false;
  // Origem verificada: o lead veio da identidade do JID desta conversa.
  const originVerified = Boolean(resolveSenderPhoneKey('', replyJid));

  console.log(`[AgentChat] 🤖 Lead identificado: ${lead.name} (${senderCleanNumber || replyJid}) testando agente ${lead.agent_name || lead.agent_key}`);

  // Unwrap message content
  let messageContent = msg.message;
  while (
    messageContent?.ephemeralMessage?.message ||
    messageContent?.viewOnceMessage?.message ||
    messageContent?.viewOnceMessageV2?.message ||
    messageContent?.documentWithCaptionMessage?.message
  ) {
    messageContent =
      messageContent.ephemeralMessage?.message ||
      messageContent.viewOnceMessage?.message ||
      messageContent.viewOnceMessageV2?.message ||
      messageContent.documentWithCaptionMessage?.message;
  }

  let text = '';
  let audioBuffer = null;
  let mimeType = '';

  if (messageContent.conversation) {
    text = messageContent.conversation;
  } else if (messageContent.extendedTextMessage?.text) {
    text = messageContent.extendedTextMessage.text;
  } else if (messageContent.audioMessage) {
    mimeType = messageContent.audioMessage.mimetype || 'audio/ogg; codecs=opus';
    try {
      audioBuffer = await downloadMediaMessage(msg, 'buffer', {});
    } catch (err) {
      console.error('[AgentChat] Erro ao baixar áudio do lead:', err.message);
    }
  }

  if (!text && !audioBuffer) {
    return false;
  }

  // Send typing indicator on WhatsApp
  if (replyJid) {
    try {
      await sock.sendPresenceUpdate('composing', replyJid);
    } catch (e) {}
  }

  try {
    const replyText = await generateAgentResponse({
      lead,
      userText: text,
      audioBuffer,
      mimeType,
    });

    // Record incoming user message
    recordMessage(lead.id, lead.phone, lead.agent_key, 'user', text || '[Mensagem de Áudio]', { originVerified });

    // Check if response triggers photos dispatch
    let cleanReplyText = replyText;
    let shouldSendPhotos = false;

    if (cleanReplyText.includes('[ENVIAR_FOTOS]')) {
      shouldSendPhotos = true;
      cleanReplyText = cleanReplyText.replace(/\[ENVIAR_FOTOS\]/gi, '').trim();
    } else {
      const lowerUser = (text || '').toLowerCase();
      const wantsPhotos = /(?:foto|fotos|imagem|imagens|ver\s+as\s+fotos|manda\s+foto|manda\s+as\s+fotos|quero\s+ver|pode\s+mandar)/i.test(lowerUser);
      if (wantsPhotos && NICHE_PHOTOS[lead.agent_key]) {
        shouldSendPhotos = true;
      }
    }

    const targetDestJid = replyJid || `${lead.phone}@s.whatsapp.net`;

    // Send text response on WhatsApp directly to the chat where the message arrived
    let sentMsg = await sock.sendMessage(targetDestJid, { text: cleanReplyText });

    if (sentMsg?.key?.id) {
      try {
        db.prepare('INSERT OR IGNORE INTO processed_messages (id, sender_jid) VALUES (?, ?)').run(
          sentMsg.key.id,
          targetDestJid
        );
      } catch (e) {}
    }

    // If photos are triggered for this niche, send photos with captions
    if (shouldSendPhotos && NICHE_PHOTOS[lead.agent_key]) {
      const photos = NICHE_PHOTOS[lead.agent_key];
      for (const item of photos) {
        try {
          const sentImg = await sock.sendMessage(targetDestJid, {
            image: { url: item.url },
            caption: item.caption,
          });
          if (sentImg?.key?.id) {
            try {
              db.prepare('INSERT OR IGNORE INTO processed_messages (id, sender_jid) VALUES (?, ?)').run(
                sentImg.key.id,
                targetDestJid
              );
            } catch (e) {}
          }
        } catch (imgErr) {
          console.warn(`[AgentChat] Erro ao enviar foto do nicho ${lead.agent_key}:`, imgErr.message);
        }
      }
    }

    console.log(`[AgentChat] Resposta do agente ${lead.agent_name} enviada com sucesso para ${targetDestJid}! (Fotos: ${shouldSendPhotos})`);

    // Record assistant's reply
    recordMessage(lead.id, lead.phone, lead.agent_key, 'assistant', cleanReplyText, { originVerified });

    // Update status to ACTIVE
    try {
      db.prepare("UPDATE leads SET status = 'ACTIVE' WHERE id = ?").run(lead.id);
    } catch (e) {}

    return true;
  } catch (err) {
    console.error('[AgentChat] Erro ao processar resposta do agente para o lead:', err);
    return false;
  }
}

module.exports = {
  findActiveLead,
  whatsappPhoneKey,
  storedPhoneKey,
  resolveSenderPhoneKey,
  recordMessage,
  getRecentHistory,
  generateAgentResponse,
  handleLeadMessage,
  AGENT_PERSONAS,
};
