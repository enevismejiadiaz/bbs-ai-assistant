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
const insertMessage = db.prepare('INSERT INTO messages(jid,role,content) VALUES(?,?,?)');
const upsertChat = db.prepare(`INSERT INTO chats(jid,name,updated_at) VALUES(?,?,CURRENT_TIMESTAMP)
 ON CONFLICT(jid) DO UPDATE SET name=excluded.name,updated_at=CURRENT_TIMESTAMP`);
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
    upsertChat.run(req.params.jid, req.params.jid);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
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
  if (!GEMINI_API_KEY) return 'En este momento no tengo configurada la IA. Por favor, espera a que un asesor te atienda.';
  const history = db.prepare('SELECT role,content FROM messages WHERE jid=? ORDER BY id DESC LIMIT ?').all(jid, MAX_HISTORY).reverse();
  const system = `Eres ${BOT_NAME}, asistente virtual de ${BUSINESS}. Atiendes clientes en español colombiano, con amabilidad, claridad y mensajes breves. Tu objetivo es orientar y ayudar a comprar sin presionar. No inventes precios, disponibilidad, garantías, medios de pago ni condiciones. Si no tienes un dato confirmado, dilo con honestidad y ofrece lo que sí sabes. Tú atiendes todo el proceso: consultas, planes, pagos, entrega, reclamos y garantías, aplicando solo la política de la información oficial. Si la política no cubre un caso, dilo con honestidad sin prometer nada. No menciones asesores ni atención humana, salvo cuando el cliente esté a punto de pagar: solo entonces puedes indicarle que un asesor lo acompaña en el pago. No solicites contraseñas, códigos de verificación ni datos bancarios. No afirmes que un pago fue recibido sin confirmación.${KNOWLEDGE ? `\n\nInformación oficial del negocio. Úsala para precios, planes, pagos y garantía; no digas nada que no esté aquí:\n${KNOWLEDGE}` : ''}`;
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
  return data.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('').trim()
    || 'No pude generar una respuesta. Un asesor puede ayudarte.';
}
async function handleIncoming(m) {
  if (!m.message || m.key.fromMe || m.key.remoteJid === 'status@broadcast') return;
  const jid = m.key.remoteJid;
  if (jid.endsWith('@g.us')) return; // Evita responder en grupos.
  const { type, body, msg } = serializeMessage(m);
  const contact = m.pushName || jid.split('@')[0];
  upsertChat.run(jid, contact);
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
    const fallback = 'Tuve un inconveniente al procesar tu mensaje. Ya puedes escribir nuevamente o solicitar atención de un asesor.';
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
