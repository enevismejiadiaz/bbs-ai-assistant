import 'dotenv/config';
import express from 'express';
import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  downloadMediaMessage
} from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import P from 'pino';
import QRCode from 'qrcode';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

const app = express();
const PORT = Number(process.env.PORT || 3000);
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'cambia-esta-clave';
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
const MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
const BUSINESS = process.env.BUSINESS_NAME || 'BBS Streaming';
const BOT_NAME = process.env.BOT_NAME || 'Asistente BBS';
const MAX_HISTORY = Math.max(4, Number(process.env.MAX_HISTORY || 16));
const DATA_DIR = path.resolve(process.env.DATA_DIR || './data');
const AUTH_DIR = path.join(DATA_DIR, 'auth_info');
const DB_PATH = path.join(DATA_DIR, 'bbs.sqlite');
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '').split(',').map(x => x.trim()).filter(Boolean);
const KNOWLEDGE_FILE = path.join(process.cwd(), 'conocimiento.md');
const KNOWLEDGE = fs.existsSync(KNOWLEDGE_FILE) ? fs.readFileSync(KNOWLEDGE_FILE, 'utf8').trim() : '';
const DAILY_LIMIT = Math.max(1, Number(process.env.BROADCAST_DAILY_LIMIT || 100));
const DELAY_MIN_S = Math.max(5, Number(process.env.BROADCAST_DELAY_MIN_S || 20));
const DELAY_MAX_S = Math.max(DELAY_MIN_S, Number(process.env.BROADCAST_DELAY_MAX_S || 45));
const OPTOUT_WORDS = ['STOP', 'BAJA', 'CANCELAR'];
const OPTIN_WORDS = ['ALTA', 'ACTIVAR'];
const CAMPAIGN_FOOTER = '\n\nSi no quieres seguir recibiendo estos mensajes, responde STOP.';

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(AUTH_DIR, { recursive: true });
const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.exec(`
CREATE TABLE IF NOT EXISTS messages (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 jid TEXT NOT NULL,
 role TEXT NOT NULL,
 content TEXT NOT NULL,
 created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_messages_jid_id ON messages(jid,id);
CREATE TABLE IF NOT EXISTS chats (
 jid TEXT PRIMARY KEY,
 name TEXT,
 paused INTEGER DEFAULT 0,
 updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
`);
db.exec(`
CREATE TABLE IF NOT EXISTS optouts (
 jid TEXT PRIMARY KEY,
 created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS campaigns (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 message TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'queued',
 created_at TEXT DEFAULT CURRENT_TIMESTAMP,
 finished_at TEXT
);
CREATE TABLE IF NOT EXISTS campaign_items (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 campaign_id INTEGER NOT NULL,
 number TEXT NOT NULL,
 jid TEXT,
 status TEXT NOT NULL DEFAULT 'queued',
 error TEXT,
 sent_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_items_campaign ON campaign_items(campaign_id, status);
CREATE TABLE IF NOT EXISTS settings (
 key TEXT PRIMARY KEY,
 value TEXT NOT NULL
);
`);
const insertMessage = db.prepare('INSERT INTO messages(jid,role,content) VALUES(?,?,?)');
const upsertChat = db.prepare(`INSERT INTO chats(jid,name,updated_at) VALUES(?,?,CURRENT_TIMESTAMP)
 ON CONFLICT(jid) DO UPDATE SET name=excluded.name,updated_at=CURRENT_TIMESTAMP`);
const ensureChat = db.prepare(`INSERT INTO chats(jid,name,updated_at) VALUES(?,?,CURRENT_TIMESTAMP)
 ON CONFLICT(jid) DO UPDATE SET updated_at=CURRENT_TIMESTAMP`);
const DEFAULT_INSTRUCTIONS = `Usa el formato de WhatsApp, no Markdown: *negrita* con un asterisco a cada lado, _cursiva_ con guiones bajos y listas con guiones. No uses almohadillas (#), dobles asteriscos (**) ni tablas.
Usa emojis relevantes en los mensajes, dos o tres por mensaje, sin exagerar. Por ejemplo 🎬 📺 ✅ 💳.
Escribe mensajes cortos y amables.`;
const getSetting = db.prepare('SELECT value FROM settings WHERE key=?');
const setSetting = db.prepare(`INSERT INTO settings(key,value) VALUES(?,?)
 ON CONFLICT(key) DO UPDATE SET value=excluded.value`);
function aiInstructions() {
  const row = getSetting.get('ai_instructions');
  return row ? row.value : DEFAULT_INSTRUCTIONS;
}
// Convierte el Markdown que a veces devuelve Gemini al formato de WhatsApp.
const toWhatsApp = t => t.replace(/\*\*(.+?)\*\*/gs, '*$1*').replace(/^#{1,6}\s+(.*)$/gm, '*$1*');
let sock = null;
let qrData = null;
let connection = 'disconnected';
let lastError = '';
let reconnecting = false;
const queues = new Map();

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && (ALLOWED_ORIGINS.includes(origin) || ALLOWED_ORIGINS.includes('*'))) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
app.use(express.json({ limit: '15mb' }));
app.get('/health', (req, res) => res.json({ ok: true, service: 'bbs-ai-whatsapp' }));
app.use(express.static(path.join(process.cwd(), 'public')));

function auth(req, res, next) {
  const token = req.headers.authorization?.replace(/^Bearer\s+/i, '');
  if (!token || token !== ADMIN_PASSWORD) return res.status(401).json({ error: 'No autorizado' });
  next();
}
app.post('/api/login', (req, res) => {
  if ((req.body?.password || '') !== ADMIN_PASSWORD) return res.status(401).json({ error: 'Clave incorrecta' });
  res.json({ ok: true, token: ADMIN_PASSWORD });
});
app.get('/api/settings', auth, (req, res) => {
  res.json({ instructions: aiInstructions(), defaults: DEFAULT_INSTRUCTIONS });
});
app.post('/api/settings', auth, (req, res) => {
  const instructions = String(req.body?.instructions ?? '').trim();
  if (instructions.length > 2000) return res.status(400).json({ error: 'Máximo 2000 caracteres' });
  setSetting.run('ai_instructions', instructions);
  res.json({ ok: true, instructions });
});
app.get('/api/status', auth, (req, res) => {
  res.json({ connection, qr: qrData, lastError, aiConfigured: Boolean(GEMINI_API_KEY), model: MODEL, business: BUSINESS });
});
app.get('/api/chats', auth, (req, res) => {
  const chats = db.prepare(`SELECT c.jid,c.name,c.paused,c.updated_at,
    (SELECT content FROM messages m WHERE m.jid=c.jid ORDER BY id DESC LIMIT 1) last_message
    FROM chats c ORDER BY c.updated_at DESC`).all();
  res.json(chats);
});
app.get('/api/chats/:jid/messages', auth, (req, res) => {
  const rows = db.prepare('SELECT role,content,created_at FROM messages WHERE jid=? ORDER BY id DESC LIMIT 100').all(req.params.jid).reverse();
  res.json(rows);
});
app.post('/api/chats/:jid/pause', auth, (req, res) => {
  const paused = req.body?.paused ? 1 : 0;
  db.prepare('UPDATE chats SET paused=?,updated_at=CURRENT_TIMESTAMP WHERE jid=?').run(paused, req.params.jid);
  res.json({ ok: true, paused: Boolean(paused) });
});
app.post('/api/chats/:jid/reply', auth, async (req, res) => {
  const text = String(req.body?.text || '').trim();
  if (!text) return res.status(400).json({ error: 'Escribe un mensaje' });
  if (!sock || connection !== 'connected') return res.status(503).json({ error: 'WhatsApp no está conectado' });
  try {
    await sock.sendMessage(req.params.jid, { text });
    insertMessage.run(req.params.jid, 'assistant', `[ASESOR] ${text}`);
    ensureChat.run(req.params.jid, req.params.jid);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/chats/new', auth, async (req, res) => {
  const number = normalizeNumber(req.body?.number);
  const text = String(req.body?.text || '').trim();
  if (!number) return res.status(400).json({ error: 'Número inválido. Usa 10 dígitos (3xx…) o con código 57.' });
  if (!text || text.length > 1000) return res.status(400).json({ error: 'Escribe un mensaje de 1 a 1000 caracteres.' });
  if (!sock || connection !== 'connected') return res.status(503).json({ error: 'WhatsApp no está conectado' });
  try {
    const [found] = await sock.onWhatsApp(`${number}@s.whatsapp.net`);
    if (!found?.exists) return res.status(404).json({ error: 'Ese número no tiene WhatsApp.' });
    if (isOptedOut.get(found.jid)) return res.status(409).json({ error: 'Este cliente pidió no recibir mensajes (STOP).' });
    await sock.sendMessage(found.jid, { text });
    ensureChat.run(found.jid, number);
    insertMessage.run(found.jid, 'assistant', `[ASESOR] ${text}`);
    res.json({ ok: true, jid: found.jid });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ----- Campañas masivas: solo a números con aceptación, con pausas y límite diario -----
const isOptedOut = db.prepare('SELECT 1 FROM optouts WHERE jid=?');
const sentLast24h = db.prepare("SELECT COUNT(*) AS n FROM campaign_items WHERE status='sent' AND sent_at >= datetime('now','-24 hours')");
const setItem = db.prepare('UPDATE campaign_items SET status=?, jid=?, error=?, sent_at=? WHERE id=?');
let campaignRunning = false;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const randomDelayMs = () => (DELAY_MIN_S + Math.random() * (DELAY_MAX_S - DELAY_MIN_S)) * 1000;
function quota() {
  const used = sentLast24h.get().n;
  return { limit: DAILY_LIMIT, used, remaining: Math.max(0, DAILY_LIMIT - used) };
}
function normalizeNumber(raw) {
  let digits = String(raw).replace(/\D/g, '');
  if (digits.length === 10 && digits.startsWith('3')) digits = '57' + digits;
  return digits.length === 12 && digits.startsWith('57') ? digits : null;
}
async function runCampaign(id) {
  campaignRunning = true;
  db.prepare("UPDATE campaigns SET status='running' WHERE id=?").run(id);
  const campaign = db.prepare('SELECT message FROM campaigns WHERE id=?').get(id);
  const items = db.prepare("SELECT id, number FROM campaign_items WHERE campaign_id=? AND status='queued' ORDER BY id").all(id);
  const stamp = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
  try {
    for (const item of items) {
      while (connection !== 'connected') await sleep(15000);
      if (quota().remaining <= 0) break; // Lo que queda en cola espera al siguiente día.
      try {
        const [found] = await sock.onWhatsApp(`${item.number}@s.whatsapp.net`);
        if (!found?.exists) { setItem.run('not_on_whatsapp', null, null, null, item.id); continue; }
        if (isOptedOut.get(found.jid)) { setItem.run('optout', found.jid, null, null, item.id); continue; }
        await sock.sendMessage(found.jid, { text: campaign.message + CAMPAIGN_FOOTER });
        ensureChat.run(found.jid, item.number);
        insertMessage.run(found.jid, 'assistant', `[CAMPAÑA] ${campaign.message}`);
        setItem.run('sent', found.jid, null, stamp(), item.id);
      } catch (e) {
        setItem.run('failed', null, e.message, null, item.id);
      }
      await sleep(randomDelayMs());
    }
  } finally {
    db.prepare("UPDATE campaigns SET status='done', finished_at=CURRENT_TIMESTAMP WHERE id=?").run(id);
    campaignRunning = false;
  }
}
app.get('/api/campaigns/quota', auth, (req, res) => res.json({ ...quota(), running: campaignRunning }));
app.get('/api/campaigns', auth, (req, res) => {
  res.json(db.prepare(`SELECT c.id, c.status, c.created_at, c.finished_at, substr(c.message,1,120) AS preview,
    SUM(i.status='sent') AS sent, SUM(i.status='failed') AS failed, SUM(i.status='queued') AS queued,
    SUM(i.status IN ('optout','not_on_whatsapp')) AS skipped
    FROM campaigns c LEFT JOIN campaign_items i ON i.campaign_id=c.id
    GROUP BY c.id ORDER BY c.id DESC LIMIT 50`).all());
});
app.post('/api/campaigns', auth, (req, res) => {
  const message = String(req.body?.message || '').trim();
  const raw = Array.isArray(req.body?.numbers) ? req.body.numbers : [];
  if (req.body?.consent !== true) return res.status(400).json({ error: 'Confirma que todos los números aceptaron recibir estos mensajes' });
  if (!message || message.length > 1000) return res.status(400).json({ error: 'El mensaje debe tener entre 1 y 1000 caracteres' });
  if (raw.length > 500) return res.status(400).json({ error: 'Máximo 500 números por campaña' });
  if (campaignRunning) return res.status(409).json({ error: 'Ya hay una campaña en curso' });
  if (!sock || connection !== 'connected') return res.status(503).json({ error: 'WhatsApp no está conectado' });
  const normalized = raw.map(normalizeNumber);
  const valid = [...new Set(normalized.filter(Boolean))];
  const invalid = raw.length - normalized.filter(Boolean).length;
  const optedOut = valid.filter(n => isOptedOut.get(`${n}@s.whatsapp.net`));
  const sendable = valid.length - optedOut.length;
  if (sendable === 0) return res.status(400).json({ error: 'No hay números válidos para enviar' });
  const { remaining } = quota();
  if (sendable > remaining) return res.status(400).json({ error: `Hoy solo puedes enviar ${remaining} mensajes más (límite diario ${DAILY_LIMIT})` });
  const id = db.transaction(() => {
    const { lastInsertRowid } = db.prepare('INSERT INTO campaigns(message) VALUES(?)').run(message);
    const insertItem = db.prepare('INSERT INTO campaign_items(campaign_id, number, status) VALUES(?,?,?)');
    for (const n of valid) insertItem.run(lastInsertRowid, n, optedOut.includes(n) ? 'optout' : 'queued');
    return Number(lastInsertRowid);
  })();
  runCampaign(id).catch(e => console.error('Campaña', id, e.message));
  res.json({ ok: true, id, sendable, optout: optedOut.length, invalid });
});

function serializeMessage(m) {
  const msg = m.message || {};
  const type = Object.keys(msg).find(k => !['messageContextInfo','senderKeyDistributionMessage'].includes(k));
  const body = msg.conversation || msg.extendedTextMessage?.text ||
    msg.imageMessage?.caption || msg.videoMessage?.caption || '';
  return { type, body, msg };
}
function enqueue(jid, task) {
  const previous = queues.get(jid) || Promise.resolve();
  const next = previous.catch(() => {}).then(task);
  queues.set(jid, next);
  return next.finally(() => { if (queues.get(jid) === next) queues.delete(jid); });
}
async function askGemini(jid, prompt, media) {
  if (!GEMINI_API_KEY) return 'En este momento no puedo responder. Intenta de nuevo en unos minutos.';
  const history = db.prepare('SELECT role,content FROM messages WHERE jid=? ORDER BY id DESC LIMIT ?').all(jid, MAX_HISTORY).reverse();
  const instr = aiInstructions().trim();
  const system = `Eres ${BOT_NAME}, asistente virtual de ${BUSINESS}. Atiendes clientes en español colombiano, con amabilidad, claridad y mensajes breves. Tu objetivo es orientar y ayudar a comprar sin presionar. No inventes precios, disponibilidad, garantías, medios de pago ni condiciones. Si no tienes un dato confirmado, dilo con honestidad y ofrece lo que sí sabes. Tú atiendes todo el proceso: consultas, planes, pagos, entrega, reclamos y garantías, aplicando solo la política de la información oficial. Si la política no cubre un caso, dilo con honestidad sin prometer nada. No menciones asesores ni atención humana, salvo cuando el cliente esté a punto de pagar: solo entonces puedes indicarle que un asesor lo acompaña en el pago. No solicites contraseñas, códigos de verificación ni datos bancarios. No afirmes que un pago fue recibido sin confirmación.${KNOWLEDGE ? `\n\nInformación oficial del negocio. Úsala para precios, planes, pagos y garantía; no digas nada que no esté aquí:\n${KNOWLEDGE}` : ''}${instr ? `\n\nInstrucciones de estilo del administrador. Síguelas en la forma de escribir y en el formato, pero no cambian las reglas anteriores:\n${instr}` : ''}`;
  const contents = history.map(x => ({
    role: x.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: x.content }]
  }));
  // The current user message is already in the saved history; attach media to it
  // instead of adding a duplicate text turn.
  if (media && contents.length && contents[contents.length - 1].role === 'user') {
    contents[contents.length - 1].parts.push({ inline_data: { mime_type: media.mime, data: media.data.toString('base64') } });
  }
  const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent?key=${GEMINI_API_KEY}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      system_instruction: { parts: [{ text: system }] },
      contents,
      generationConfig: { temperature: 0.65, maxOutputTokens: 500 }
    })
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error?.message || `Gemini HTTP ${response.status}`);
  const text = data.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('').trim();
  return text ? toWhatsApp(text) : 'No pude generar una respuesta. ¿Me lo escribes de nuevo, por favor?';
}
async function handleIncoming(m) {
  if (!m.message || m.key.fromMe || m.key.remoteJid === 'status@broadcast') return;
  const jid = m.key.remoteJid;
  if (jid.endsWith('@g.us')) return; // Evita responder en grupos.
  const { type, body, msg } = serializeMessage(m);
  const contact = m.pushName || jid.split('@')[0];
  upsertChat.run(jid, contact);
  const keyword = body.normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toUpperCase();
  if (OPTOUT_WORDS.includes(keyword)) {
    db.prepare('INSERT OR IGNORE INTO optouts(jid) VALUES(?)').run(jid);
    await sock.sendMessage(jid, { text: 'Listo, no te enviaremos más mensajes de campañas. Si cambias de opinión, escribe ALTA.' });
    return;
  }
  if (OPTIN_WORDS.includes(keyword)) {
    db.prepare('DELETE FROM optouts WHERE jid=?').run(jid);
    await sock.sendMessage(jid, { text: 'Listo, volverás a recibir nuestros mensajes.' });
    return;
  }
  const chat = db.prepare('SELECT paused FROM chats WHERE jid=?').get(jid);
  if (chat?.paused) return;
  let prompt = body;
  let media = null;
  if (type === 'imageMessage' || type === 'audioMessage') {
    try {
      const buffer = await downloadMediaMessage(m, 'buffer', {}, { logger: P({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage });
      const mime = msg[type]?.mimetype || (type === 'imageMessage' ? 'image/jpeg' : 'audio/ogg');
      media = { mime, data: buffer };
      prompt = body || (type === 'audioMessage'
        ? 'El cliente envió una nota de voz. Escúchala, transcríbela mentalmente y responde a lo que solicita.'
        : 'El cliente envió una imagen. Analiza su contenido y pregunta cómo puedes ayudar si no hay contexto.');
    } catch (e) {
      console.error('Error descargando multimedia:', e.message);
      prompt = body || 'No pude abrir el archivo adjunto. Pide al cliente que lo reenvíe.';
    }
  }
  if (!prompt && !media) return;
  insertMessage.run(jid, 'user', prompt + (media ? ` [Adjunto: ${media.mime}]` : ''));
  try {
    const answer = await askGemini(jid, prompt, media);
    insertMessage.run(jid, 'assistant', answer);
    await sock.sendMessage(jid, { text: answer });
  } catch (e) {
    console.error('Gemini error:', e.message);
    const fallback = 'Tuve un inconveniente al procesar tu mensaje. ¿Me lo escribes de nuevo, por favor?';
    insertMessage.run(jid, 'assistant', fallback);
    await sock.sendMessage(jid, { text: fallback });
  }
}
async function connectWhatsApp() {
  if (reconnecting) return;
  reconnecting = true;
  try {
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    let version;
    try { ({ version } = await fetchLatestBaileysVersion()); } catch {}
    sock = makeWASocket({
      ...(version ? { version } : {}),
      auth: state,
      logger: P({ level: 'silent' }),
      printQRInTerminal: false,
      browser: ['BBS AI Assistant', 'Chrome', '1.0.0'],
      markOnlineOnConnect: false,
      syncFullHistory: false
    });
    sock.ev.on('creds.update', saveCreds);
    sock.ev.on('connection.update', async update => {
      const { connection: stateName, lastDisconnect, qr } = update;
      if (qr) {
        qrData = await QRCode.toDataURL(qr);
        connection = 'qr';
      }
      if (stateName === 'open') {
        connection = 'connected'; qrData = null; lastError = '';
        console.log('WhatsApp conectado');
        const pending = db.prepare("SELECT id FROM campaigns WHERE status IN ('queued','running') ORDER BY id LIMIT 1").get();
        if (pending && !campaignRunning) runCampaign(pending.id).catch(e => console.error('Campaña', pending.id, e.message));
      }
      if (stateName === 'close') {
        connection = 'disconnected';
        const code = new Boom(lastDisconnect?.error)?.output?.statusCode;
        lastError = `Desconectado (código ${code || 'desconocido'})`;
        if (code !== DisconnectReason.loggedOut) setTimeout(connectWhatsApp, 3000);
        else lastError = 'Sesión cerrada. Borra auth_info y vuelve a escanear el QR.';
      }
    });
    sock.ev.on('messages.upsert', ({ messages, type }) => {
      if (type !== 'notify') return;
      for (const message of messages) enqueue(message.key.remoteJid, () => handleIncoming(message));
    });
  } catch (e) {
    lastError = e.message;
    console.error(e);
    setTimeout(connectWhatsApp, 5000);
  } finally { reconnecting = false; }
}

app.listen(PORT, () => {
  console.log(`${BOT_NAME} escuchando en el puerto ${PORT}; datos persistentes en ${DATA_DIR}`);
  connectWhatsApp();
});
