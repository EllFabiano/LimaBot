import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState
} from '@whiskeysockets/baileys';
import express from 'express';
import cors from 'cors';
import qrcodeTerminal from 'qrcode-terminal';
import QRCode from 'qrcode';
import pino from 'pino';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import zlib from 'zlib';
import { exec } from 'child_process';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const sockLogger = pino({ level: 'warn' });

const PORT = process.env.PORT || 3001;
const AUTH_DIR = path.join(__dirname, 'auth_info');
const SITE_BASE_URL = (process.env.SITE_URL || 'https://limavendas.web.app').replace(/\/+$/, '');
const REDIS_SESSION_KEY = process.env.REDIS_SESSION_KEY || 'limavendas_wa_session';

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Estado da Conexão
let sock = null;
let connectionStatus = 'disconnected'; // 'disconnected' | 'connecting' | 'connected'
let connectedPhone = '';
let currentQrDataUrl = null;
let currentQrRaw = '';
let reconnectAttempts = 0;

// Normaliza qualquer número para dígitos com DDI (Angola 244, Moçambique 258, Brasil 55, Portugal 351, EUA 1...)
function normalizePhoneDigits(phone) {
  if (!phone) return null;
  let digits = String(phone).replace(/\D/g, '');
  if (!digits) return null;
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (!digits) return null;

  if (digits.startsWith('55') && (digits.length === 12 || digits.length === 13)) return digits; // Brasil
  if (digits.startsWith('244') && digits.length === 12) return digits; // Angola
  if (digits.startsWith('258') && digits.length === 12) return digits; // Moçambique
  if (digits.startsWith('351') && digits.length === 12) return digits; // Portugal

  if (digits.length === 10 || digits.length === 11) {
    if (digits.length === 11 && digits.startsWith('1') && digits[2] !== '9') return digits;
    return '55' + digits;
  }

  if (digits.length === 9 && digits.startsWith('9')) return '244' + digits;
  if (digits.length === 9 && digits.startsWith('8')) return '258' + digits;

  return digits;
}

// Resolve o JID REAL no WhatsApp (inclui fallback de 9º dígito para Brasil)
async function resolveJid(phone) {
  const digits = normalizePhoneDigits(phone);
  if (!digits) return { jid: null, error: 'Número de WhatsApp inválido.' };

  const candidates = [digits];
  if (digits.startsWith('55') && digits.length >= 12) {
    const ddd = digits.slice(2, 4);
    const num = digits.slice(4);
    if (num.length === 9 && num[0] === '9') candidates.push('55' + ddd + num.slice(1));
    else if (num.length === 8) candidates.unshift('55' + ddd + '9' + num);
  }

  try {
    const results = await sock.onWhatsApp(...candidates.map(c => c + '@s.whatsapp.net'));
    const found = (results || []).find(r => r && r.exists);
    if (found && found.jid) return { jid: found.jid, digits };
    return { jid: null, digits, notFound: true, error: `O número +${digits} não tem WhatsApp (ou está incorreto).` };
  } catch (e) {
    console.warn('[WhatsApp Bot] Falha ao verificar número, usando JID padrão:', e.message);
    return { jid: `${digits}@s.whatsapp.net`, digits };
  }
}

// Construtor de mensagens para clientes
function buildClientMessage(type, data) {
  data = data || {};
  const nome = data.userName || data.customerName || data.name || 'Cliente';
  const siteUrl = `${SITE_BASE_URL}/perfil.html`;

  switch (type) {
    case 'order_ff': {
      const pacote = (data.package || data.packageName || 'Diamantes Free Fire').replace(/\s*[Dd]iamantes/gi, '').trim() + ' Diamantes';
      const gameId = data.gameId || 'N/A';
      const gameNick = data.gameNick || 'N/A';
      const preco = data.price ? String(data.price).replace(/Kz/gi, '').trim() + ' Kz' : 'N/A';

      return `Olá, *${nome}*! 🎉\n\n` +
        `A sua recarga na *LIMA VEND4S* foi concluída com sucesso! 💎✨\n\n` +
        `📋 *Detalhes da Entrega:*\n` +
        `🎮 *ID Free Fire:* ${gameId}\n` +
        `👤 *Nick:* ${gameNick}\n` +
        `📦 *Pacote:* ${pacote}\n` +
        `💰 *Valor:* ${preco}\n` +
        `✅ *Status:* Concluído & Entregue no Jogo\n\n` +
        `Os seus diamantes já estão na sua conta! Acesse o histórico em:\n` +
        `👉 ${siteUrl}\n\n` +
        `Muito obrigado pela confiança e preferência! Bom jogo! 🔥`;
    }

    case 'fc_deposit': {
      const amount = data.requestedFp || data.amount || '0';
      const preco = data.priceKz ? `${data.priceKz} Kz` : '';

      return `Olá, *${nome}*! 🪙🎉\n\n` +
        `O seu carregamento de *${amount} Lima Coins (LC)* foi aprovado com sucesso na *LIMA VEND4S*!\n\n` +
        `💳 O saldo já se encontra creditado na sua carteira da loja.\n` +
        (preco ? `💵 *Valor Pago:* ${preco}\n` : '') +
        `🚀 Você já pode usar seus Lima Coins para comprar recargas instantâneas no site!\n\n` +
        `Verifique o seu saldo atualizado em:\n` +
        `👉 ${siteUrl}\n\n` +
        `Obrigado por escolher a LIMA VEND4S! 🔥`;
    }

    case 'order_rejected':
    case 'order_cancelled':
    case 'order_failed': {
      const item = data.package || data.productName || data.service || 'Pedido de Recarga';
      const motivo = data.failReason || data.reason || 'Dados incorretos ou verificação não aprovada';
      const gameId = data.gameId ? `\n🎮 *ID Free Fire:* ${data.gameId}` : '';
      const reembolsado = data.refunded
        ? `\n🪙 *Reembolso Efetuado:* O saldo de Lima Coins (LC) foi totalmente devolvido à sua carteira no site!\n`
        : '';

      return `Olá, *${nome}*! ⚠️\n\n` +
        `Informamos que o seu pedido de *${item}* na *LIMA VEND4S* foi *CANCELADO / REJEITADO*.\n\n` +
        `❌ *Motivo da Rejeição:*\n` +
        `» *${motivo}*\n` +
        gameId + '\n' +
        reembolsado +
        `\nℹ️ Se precisar de ajuda ou desejar corrigir as informações, acesse o seu perfil ou fale com o suporte:\n` +
        `👉 ${siteUrl}\n\n` +
        `Equipe *LIMA VEND4S*.`;
    }

    case 'deposit_rejected':
    case 'deposit_cancelled': {
      const amount = data.requestedFp || data.amount || '0';
      const motivo = data.failReason || data.reason || 'Comprovativo ilegível, inválido ou dados divergentes';

      return `Olá, *${nome}*! ⚠️\n\n` +
        `Informamos que o seu carregamento de *${amount} Lima Coins (LC)* na *LIMA VEND4S* foi *REJEITADO*.\n\n` +
        `❌ *Motivo da Rejeição:*\n` +
        `» *${motivo}*\n\n` +
        `ℹ️ Verifique o comprovativo bancário e solicite novamente no site com a imagem legível e completa:\n` +
        `👉 ${siteUrl}\n\n` +
        `Equipe *LIMA VEND4S*.`;
    }

    default: {
      return `Olá, *${nome}*!\n\n` +
        `O seu pedido na *LIMA VEND4S* foi atualizado com sucesso! ✅\n` +
        `Acesse o seu perfil para acompanhar:\n` +
        `👉 ${siteUrl}`;
    }
  }
}

// ─── PERSISTÊNCIA EM NUVEM (UPSTASH REDIS REST API - OPCIONAL VIA ENV) ───
const REDIS_URL = process.env.UPSTASH_REDIS_REST_URL || '';
const REDIS_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || '';

async function restoreSessionFromCloud() {
  if (!REDIS_URL || !REDIS_TOKEN) return false;
  try {
    const res = await fetch(`${REDIS_URL}/get/${REDIS_SESSION_KEY}`, {
      headers: { Authorization: `Bearer ${REDIS_TOKEN}` }
    });
    const data = await res.json();
    if (data && data.result) {
      let cur = data.result;
      for (let i = 0; i < 10; i++) {
        if (typeof cur === 'string') {
          if (cur.startsWith('H4sI') || (!cur.startsWith('{') && !cur.startsWith('['))) {
            try {
              const buf = Buffer.from(cur, 'base64');
              const unzipped = zlib.gunzipSync(buf).toString('utf8');
              cur = JSON.parse(unzipped);
              break;
            } catch (e) {}
          }
          try { cur = JSON.parse(cur); } catch (e) { break; }
        }
        if (Array.isArray(cur)) {
          cur = cur[0];
        } else if (typeof cur === 'object' && cur !== null) {
          if ('creds.json' in cur) break;
          if ('0' in cur && typeof cur['0'] === 'string') cur = cur['0'];
          else break;
        }
      }

      if (cur && typeof cur === 'object' && ('creds.json' in cur || Object.keys(cur).some(k => k.endsWith('.json')))) {
        if (!fs.existsSync(AUTH_DIR)) fs.mkdirSync(AUTH_DIR, { recursive: true });
        let written = 0;
        for (const [filename, content] of Object.entries(cur)) {
          if (typeof filename === 'string' && filename.endsWith('.json') && typeof content === 'string') {
            fs.writeFileSync(path.join(AUTH_DIR, filename), content, 'utf8');
            written++;
          }
        }
        console.log(`[Persistência Cloud] Sessão restaurada do Redis (${written} arquivos)!`);
        return written > 0;
      }
    }
  } catch (err) {
    console.warn('[Persistência Cloud] Falha ao restaurar sessão do Redis:', err.message);
  }
  return false;
}

let _backupTimeout = null;
let _lastCredsHash = '';
let _lastBackupTime = 0;
const BACKUP_MIN_INTERVAL_MS = 30 * 60 * 1000;

async function backupSessionToCloud(force = false) {
  if (!REDIS_URL || !REDIS_TOKEN) return;
  if (!fs.existsSync(AUTH_DIR)) return;

  const credsFile = path.join(AUTH_DIR, 'creds.json');
  if (!fs.existsSync(credsFile)) return;

  const now = Date.now();
  if (!force && (now - _lastBackupTime < BACKUP_MIN_INTERVAL_MS)) {
    if (!_backupTimeout) {
      const waitTime = BACKUP_MIN_INTERVAL_MS - (now - _lastBackupTime);
      _backupTimeout = setTimeout(() => {
        _backupTimeout = null;
        backupSessionToCloud(false);
      }, waitTime);
    }
    return;
  }

  if (_backupTimeout) {
    clearTimeout(_backupTimeout);
    _backupTimeout = null;
  }

  const delayMs = force ? 1000 : 5000;
  _backupTimeout = setTimeout(async () => {
    _backupTimeout = null;
    try {
      if (!fs.existsSync(credsFile)) return;

      const credsContent = fs.readFileSync(credsFile, 'utf8');
      const credsHash = crypto.createHash('md5').update(credsContent).digest('hex');
      if (!force && credsHash === _lastCredsHash) return;

      const files = fs.readdirSync(AUTH_DIR).filter(f => f.endsWith('.json'));
      if (!files.length) return;

      const filesMap = {};
      for (const f of files) {
        filesMap[f] = fs.readFileSync(path.join(AUTH_DIR, f), 'utf8');
      }
      const rawPayload = JSON.stringify(filesMap);
      const compressedPayload = zlib.gzipSync(Buffer.from(rawPayload, 'utf8')).toString('base64');

      const res = await fetch(`${REDIS_URL}/set/${REDIS_SESSION_KEY}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${REDIS_TOKEN}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify([compressedPayload])
      });

      if (res.ok) {
        _lastCredsHash = credsHash;
        _lastBackupTime = Date.now();
        console.log(`[Persistência Cloud] Sessão salva no Redis (${files.length} arquivos).`);
      }
    } catch (err) {
      console.warn('[Persistência Cloud] Falha ao salvar sessão no Redis:', err.message);
    }
  }, delayMs);
}

// Inicia a Conexão com o WhatsApp via Baileys
async function startWhatsAppBot() {
  try {
    await restoreSessionFromCloud();

    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    const { version, isLatest } = await fetchLatestBaileysVersion().catch(() => ({ version: [2, 3000, 1057620564], isLatest: true }));

    console.log(`[WhatsApp Bot] Iniciando Baileys v${version.join('.')} (Última: ${isLatest})...`);

    sock = makeWASocket({
      version,
      logger: sockLogger,
      printQRInTerminal: false,
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, sockLogger)
      },
      browser: Browsers.ubuntu('Chrome'),
      syncFullHistory: false,
      shouldSyncHistoryMessage: () => false,
      fireInitQueries: true,
      generateHighQualityLinkPreview: false,
      markOnlineOnConnect: false,
      emitOwnEvents: false,
      enableAutoSessionRecreation: true,
      defaultQueryTimeoutMs: 60000,
      connectTimeoutMs: 30000,
      keepAliveIntervalMs: 30000,
      shouldIgnoreJid: (jid) => !jid || jid.endsWith('@g.us') || jid.endsWith('@broadcast') || jid.includes('status'),
      cachedGroupMetadata: async () => undefined
    });

    sock.ev.on('creds.update', async () => {
      await saveCreds();
      backupSessionToCloud(false);
    });

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        currentQrRaw = qr;
        connectionStatus = 'connecting';
        try {
          currentQrDataUrl = await QRCode.toDataURL(qr, { margin: 2, scale: 8 });
        } catch (e) {
          console.error('[WhatsApp Bot] Erro ao gerar imagem QR:', e);
        }

        console.log('\n======================================================');
        console.log('📱 ESCANEIE O QR CODE COM O WHATSAPP DO ROBÔ LIMA VENDAS:');
        console.log('======================================================\n');
        qrcodeTerminal.generate(qr, { small: true });
        console.log('\nOu acesse no navegador: http://localhost:' + PORT);
      }

      if (connection === 'close') {
        connectionStatus = 'disconnected';
        currentQrDataUrl = null;
        currentQrRaw = '';
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

        console.log(`[WhatsApp Bot] Conexão encerrada (Status: ${statusCode}). Reconectar? ${shouldReconnect}`);

        if (shouldReconnect) {
          reconnectAttempts++;
          const delay = Math.min(reconnectAttempts * 3000, 15000);
          setTimeout(startWhatsAppBot, delay);
        } else {
          console.log('[WhatsApp Bot] Sessão desconectada. Limpando credenciais...');
          if (fs.existsSync(AUTH_DIR)) {
            fs.rmSync(AUTH_DIR, { recursive: true, force: true });
          }
          if (REDIS_URL && REDIS_TOKEN) {
            fetch(`${REDIS_URL}/del/${REDIS_SESSION_KEY}`, {
              headers: { Authorization: `Bearer ${REDIS_TOKEN}` }
            }).catch(() => {});
          }
          reconnectAttempts = 0;
          setTimeout(startWhatsAppBot, 3000);
        }
      } else if (connection === 'open') {
        reconnectAttempts = 0;
        connectionStatus = 'connected';
        currentQrDataUrl = null;
        currentQrRaw = '';
        connectedPhone = (sock.user?.id || '').split(':')[0].split('@')[0];

        console.log('\n======================================================');
        console.log(`[WhatsApp Bot] CONECTADO COM SUCESSO!`);
        console.log(`[WhatsApp Bot] Número Ativo: +${connectedPhone}`);
        console.log('======================================================\n');
        backupSessionToCloud(true);
      }
    });

  } catch (err) {
    console.error('[WhatsApp Bot] Erro ao iniciar cliente:', err);
    setTimeout(startWhatsAppBot, 5000);
  }
}

// ─── ENDPOINTS DA API HTTP ───

app.get('/api/status', (req, res) => {
  const wantsQr = req.query.qr === '1' || req.query.qr === 'true';
  res.json({
    status: connectionStatus,
    connected: connectionStatus === 'connected',
    phone: connectedPhone ? `+${connectedPhone}` : null,
    hasQr: Boolean(currentQrRaw),
    qr: wantsQr ? currentQrDataUrl : null
  });
});

app.get('/api/qr', (req, res) => {
  if (connectionStatus === 'connected') {
    return res.json({ connected: true, qr: null });
  }
  return res.json({ connected: false, hasQr: Boolean(currentQrRaw), qr: currentQrDataUrl });
});

app.get('/api/ping', (req, res) => res.status(200).send('OK'));
app.get('/health', (req, res) => res.status(200).send('OK'));

/**
 * Resolve a target phone number and deliver a text message through Baileys,
 * returning structured error details if WhatsApp rejects the stanza.
 */
async function sendTextSafely(res, { phone, text, invalidPhoneMsg, disconnectedMsg, logLabel, failurePrefix }) {
  if (connectionStatus !== 'connected' || !sock) {
    return res.status(503).json({ error: disconnectedMsg });
  }

  const resolved = await resolveJid(phone);
  const jid = resolved.jid;
  if (!jid) {
    return res.status(resolved.notFound ? 404 : 400).json({ error: resolved.error || invalidPhoneMsg });
  }

  try {
    const result = await sock.sendMessage(jid, { text });
    console.log(`[WhatsApp Bot] ${logLabel} para ${jid}`);
    return res.json({ success: true, jid, messageId: result?.key?.id });
  } catch (error) {
    const statusCode = error?.output?.statusCode || error?.data || null;
    console.error(`[WhatsApp Bot] Erro ao enviar (${logLabel}) para ${jid}:`, {
      message: error?.message,
      statusCode,
      stack: error?.stack,
    });
    const isBadRequest = String(error?.message || '').toLowerCase().includes('bad-request') || statusCode === 400;
    const hint = isBadRequest
      ? ' (Se a sessão foi vinculada antes da atualização, clique em Desconectar e leia o QR Code novamente.)'
      : '';
    return res.status(500).json({ error: `${failurePrefix}: ${error.message}${hint}` });
  }
}

app.post('/api/send', async (req, res) => {
  const { phone, message } = req.body;
  if (!phone || !message) {
    return res.status(400).json({ error: 'Os campos "phone" e "message" são obrigatórios.' });
  }

  return sendTextSafely(res, {
    phone,
    text: message,
    invalidPhoneMsg: 'Número de WhatsApp inválido.',
    disconnectedMsg: 'O WhatsApp Bot não está conectado no momento. Conecte pelo QR Code primeiro.',
    logLabel: 'Mensagem enviada',
    failurePrefix: 'Falha ao enviar mensagem via WhatsApp',
  });
});

app.post('/api/send-order', async (req, res) => {
  const { type, phone, orderData } = req.body;
  if (!type || !phone) {
    return res.status(400).json({ error: 'Os campos "type" e "phone" são obrigatórios.' });
  }

  const messageText = buildClientMessage(type, orderData);
  return sendTextSafely(res, {
    phone,
    text: messageText,
    invalidPhoneMsg: 'Número de telefone inválido.',
    disconnectedMsg: 'O WhatsApp Bot não está conectado no momento.',
    logLabel: `Notificação [${type}] enviada`,
    failurePrefix: 'Falha ao disparar mensagem',
  });
});

const DEFAULT_ADMIN_PHONE = process.env.ADMIN_PHONE || '244931754974';

app.post('/api/notify-admin', async (req, res) => {
  const { title, details, message, type, orderData, adminPhone } = req.body || {};
  const targetPhone = adminPhone || DEFAULT_ADMIN_PHONE;

  if (!targetPhone) {
    return res.status(400).json({ error: 'ADMIN_PHONE não configurado.' });
  }

  let textToSend = message || '';

  if (!textToSend && type && orderData) {
    const cust = orderData.userName || orderData.customerName || orderData.name || orderData.userEmail || 'Cliente';
    const clientPhone = orderData.whatsapp || orderData.clientPhone || orderData.userPhone || 'Não informado';

    if (type === 'order' || type === 'order_ff') {
      const pkg = orderData.package || orderData.packageName || 'Recarga Free Fire';
      const price = orderData.price || 'N/A';
      const gid = orderData.gameId || 'N/A';
      const gnick = orderData.gameNick ? ` (${orderData.gameNick})` : '';
      const method = orderData.method ? `\n💳 *Método:* ${orderData.method}` : '';

      textToSend = `🛒 *NOVO PEDIDO NA LIMA VEND4S!* 💎\n\n` +
        `👤 *Cliente:* ${cust}\n` +
        `🎮 *ID Free Fire:* ${gid}${gnick}\n` +
        `📦 *Pacote:* ${pkg}\n` +
        `💰 *Valor:* ${price}${method}\n` +
        `📱 *WhatsApp Cliente:* ${clientPhone}\n\n` +
        `👉 *Acesse o Painel para Aprovar:*\n` +
        `${SITE_BASE_URL}/admin-fb8x2.html?tab=orders`;

    } else if (type === 'deposit' || type === 'fc_deposit') {
      const amount = orderData.requestedFp || orderData.amount || '0';
      const priceKz = orderData.priceKz ? ` (${orderData.priceKz} Kz)` : '';
      const bank = orderData.bank ? `\n🏦 *Banco/Forma:* ${orderData.bank}` : '';

      textToSend = `🪙 *NOVO DEPÓSITO DE LC SOLICITADO!* 🏦\n\n` +
        `👤 *Cliente:* ${cust}\n` +
        `💵 *Valor Solicitado:* ${amount} LC${priceKz}${bank}\n` +
        `📱 *WhatsApp Cliente:* ${clientPhone}\n\n` +
        `👉 *Conferir Comprovativo no Painel:*\n` +
        `${SITE_BASE_URL}/admin-fb8x2.html?tab=fc`;

    } else if (type === 'chat') {
      const msgTxt = (orderData.text || orderData.message || 'Nova mensagem').substring(0, 150);
      textToSend = `💬 *NOVA MENSAGEM DE SUPORTE NO SITE!* 🎧\n\n` +
        `👤 *De:* ${cust}\n` +
        `📝 "${msgTxt}"\n\n` +
        `👉 *Responder no Painel:*\n` +
        `${SITE_BASE_URL}/admin-fb8x2.html`;
    }
  }

  if (!textToSend && (title || details)) {
    textToSend = `🔔 *${title || 'ALERTA LIMA VEND4S'}*\n\n${details || ''}\n\n${SITE_BASE_URL}/admin-fb8x2.html`;
  }

  if (!textToSend) {
    return res.status(400).json({ error: 'Nenhum conteúdo fornecido para a notificação.' });
  }

  return sendTextSafely(res, {
    phone: targetPhone,
    text: textToSend,
    invalidPhoneMsg: 'Número do administrador inválido.',
    disconnectedMsg: 'O WhatsApp Bot não está conectado no momento.',
    logLabel: 'Notificação de Administrador enviada',
    failurePrefix: 'Falha ao enviar para o administrador',
  });
});

app.post('/api/disconnect', async (req, res) => {
  try {
    if (sock) {
      await sock.logout().catch(() => {});
    }
    if (fs.existsSync(AUTH_DIR)) {
      fs.rmSync(AUTH_DIR, { recursive: true, force: true });
    }
    if (REDIS_URL && REDIS_TOKEN) {
      fetch(`${REDIS_URL}/del/${REDIS_SESSION_KEY}`, {
        headers: { Authorization: `Bearer ${REDIS_TOKEN}` }
      }).catch(() => {});
    }
    connectionStatus = 'disconnected';
    connectedPhone = '';
    currentQrDataUrl = null;
    currentQrRaw = '';
    console.log('[WhatsApp Bot] Sessão desconectada e credenciais removidas.');
    setTimeout(startWhatsAppBot, 1500);
    return res.json({ success: true, message: 'Desconectado com sucesso. Novo QR Code será gerado.' });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`======================================================`);
  console.log(`🤖 LIMA VEND4S - WHATSAPP BOT API`);
  console.log(`🌐 Painel Visual: http://127.0.0.1:${PORT}`);
  console.log(`📡 Porta: ${PORT}`);
  console.log(`======================================================`);
  startWhatsAppBot();

  const externalUrl = process.env.RENDER_EXTERNAL_URL || process.env.APP_URL;
  if (externalUrl) {
    setInterval(() => {
      fetch(`${externalUrl}/api/ping`).catch(() => {});
    }, 10 * 60 * 1000);
  }

  setTimeout(() => {
    try {
      if (process.platform === 'win32' && !process.env.RENDER) {
        exec(`start http://127.0.0.1:${PORT}`);
      }
    } catch (e) {}
  }, 800);
});
