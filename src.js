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
CREATE TABLE IF NOT EXISTS clients (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 name TEXT NOT NULL,
 number TEXT NOT NULL,
 platform TEXT NOT NULL DEFAULT 'Otro',
 profile TEXT NOT NULL DEFAULT '',
 end_date TEXT NOT NULL,
 notes TEXT NOT NULL DEFAULT '',
 authorized INTEGER NOT NULL DEFAULT 0,
 reminded_for TEXT,
 created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS reminder_log (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 client_id INTEGER NOT NULL,
 sent_at TEXT DEFAULT CURRENT_TIMESTAMP
);
`);
db.exec(`
CREATE TABLE IF NOT EXISTS tickets (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 jid TEXT NOT NULL,
 kind TEXT NOT NULL,
 platform TEXT NOT NULL DEFAULT '',
 order_ref TEXT NOT NULL DEFAULT '',
 description TEXT NOT NULL DEFAULT '',
 status TEXT NOT NULL DEFAULT 'open',
 created_at TEXT DEFAULT CURRENT_TIMESTAMP,
 updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
 resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_tickets_status ON tickets(status, id);
`);
// Migración: precio y fecha de venta para el resumen de ventas (bases ya creadas).
{
  const cols = db.prepare('PRAGMA table_info(clients)').all().map(c => c.name);
  if (!cols.includes('price')) db.exec('ALTER TABLE clients ADD COLUMN price INTEGER NOT NULL DEFAULT 0');
  if (!cols.includes('start_date')) {
    db.exec('ALTER TABLE clients ADD COLUMN start_date TEXT');
    db.exec("UPDATE clients SET start_date = substr(created_at,1,10) WHERE start_date IS NULL");
  }
}
// Migración: imagen opcional en campañas.
{
  const cols = db.prepare('PRAGMA table_info(campaigns)').all().map(c => c.name);
  if (!cols.includes('image_mime')) db.exec('ALTER TABLE campaigns ADD COLUMN image_mime TEXT');
  if (!cols.includes('image_data')) db.exec('ALTER TABLE campaigns ADD COLUMN image_data TEXT');
}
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
app.get('/api/clients', auth, (req, res) => res.json(getClients.all().map(clientRow)));
app.get('/api/clients/stats', auth, (req, res) => res.json(salesStats()));
app.post('/api/clients', auth, (req, res) => {
  const parsed = parseClient(req.body);
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  const v = parsed.value;
  if (req.body?.id) {
    const id = Number(req.body.id);
    if (!getClient.get(id)) return res.status(404).json({ error: 'Cliente no encontrado' });
    db.prepare('UPDATE clients SET name=?,number=?,platform=?,profile=?,end_date=?,notes=?,authorized=?,price=?,start_date=? WHERE id=?')
      .run(v.name, v.number, v.platform, v.profile, v.end_date, v.notes, v.authorized, v.price, v.start_date, id);
    return res.json({ ok: true, id });
  }
  const { lastInsertRowid } = db.prepare('INSERT INTO clients(name,number,platform,profile,end_date,notes,authorized,price,start_date) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(v.name, v.number, v.platform, v.profile, v.end_date, v.notes, v.authorized, v.price, v.start_date);
  res.json({ ok: true, id: Number(lastInsertRowid) });
});
app.delete('/api/clients/:id', auth, (req, res) => {
  db.prepare('DELETE FROM clients WHERE id=?').run(Number(req.params.id));
  res.json({ ok: true });
});
// Casos de soporte: lista (abiertos o resueltos) y cambio de estado.
app.get('/api/tickets', auth, (req, res) => {
  const status = req.query.status === 'resolved' ? 'resolved' : 'open';
  const rows = db.prepare(`SELECT t.id, t.jid, t.kind, t.platform, t.order_ref, t.description, t.status, t.created_at, t.updated_at, t.resolved_at, COALESCE(c.name,'') AS name
    FROM tickets t LEFT JOIN chats c ON c.jid=t.jid WHERE t.status=? ORDER BY t.id DESC LIMIT 200`).all(status);
  const openCount = db.prepare("SELECT COUNT(*) AS n FROM tickets WHERE status='open'").get().n;
  res.json({
    openCount,
    tickets: rows.map(t => ({ ...t, number: t.jid.split('@')[0], label: TICKET_LABEL[t.kind] || TICKET_LABEL.otro }))
  });
});
app.post('/api/tickets/:id/status', auth, (req, res) => {
  const status = req.body?.status === 'resolved' ? 'resolved' : 'open';
  const r = db.prepare("UPDATE tickets SET status=?, resolved_at=CASE WHEN ?='resolved' THEN CURRENT_TIMESTAMP ELSE NULL END, updated_at=CURRENT_TIMESTAMP WHERE id=?")
    .run(status, status, Number(req.params.id));
  if (!r.changes) return res.status(404).json({ error: 'Caso no encontrado' });
  res.json({ ok: true });
});
// Importa el respaldo de StreamTrack ({ accounts: [...] }). No copia correos, contraseñas ni precios.
// Los clientes entran sin autorización: hay que marcarla a mano.
app.post('/api/clients/import', auth, (req, res) => {
  const list = Array.isArray(req.body?.accounts) ? req.body.accounts : [];
  if (!list.length) return res.status(400).json({ error: 'El archivo no tiene cuentas' });
  if (list.length > 2000) return res.status(400).json({ error: 'Máximo 2000 cuentas por archivo' });
  const exists = db.prepare('SELECT 1 FROM clients WHERE name=? AND number=? AND platform=? AND end_date=?');
  const insert = db.prepare('INSERT INTO clients(name,number,platform,profile,end_date,notes,authorized,price,start_date) VALUES(?,?,?,?,?,?,0,?,?)');
  let added = 0, skipped = 0, invalid = 0;
  db.transaction(() => {
    for (const a of list) {
      const parsed = parseClient({ name: a.clientName, number: a.phone, platform: a.platform, profile: a.profile, end_date: a.endDate, notes: a.notes, price: a.price, start_date: a.startDate });
      if (parsed.error) { invalid++; continue; }
      const v = parsed.value;
      if (exists.get(v.name, v.number, v.platform, v.end_date)) { skipped++; continue; }
      insert.run(v.name, v.number, v.platform, v.profile, v.end_date, v.notes, v.price, v.start_date);
      added++;
    }
  })();
  res.json({ ok: true, added, skipped, invalid });
});
app.post('/api/clients/:id/remind', auth, async (req, res) => {
  const c = getClient.get(Number(req.params.id));
  if (!c) return res.status(404).json({ error: 'Cliente no encontrado' });
  if (!c.authorized) return res.status(409).json({ error: 'Este cliente no ha autorizado recordatorios' });
  if (!sock || connection !== 'connected') return res.status(503).json({ error: 'WhatsApp no está conectado' });
  if (quota().remaining <= 0) return res.status(429).json({ error: 'Llegaste al límite diario de envíos' });
  try {
    const status = await deliverReminder(c);
    if (status === 'not_on_whatsapp') return res.status(422).json({ error: 'Ese número no tiene WhatsApp' });
    if (status === 'optout') return res.status(409).json({ error: 'El cliente respondió STOP' });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});
app.get('/api/reminders/settings', auth, (req, res) => {
  const dataUrl = img => (img ? `data:${img.mime};base64,${img.data}` : null);
  res.json({
    days: reminderDays(),
    template: reminderTemplate(),
    defaultTemplate: DEFAULT_REMINDER_TEMPLATE,
    images: { soon: dataUrl(reminderImage('soon')), expired: dataUrl(reminderImage('expired')) },
  });
});
app.post('/api/reminders/image', auth, (req, res) => {
  const kind = req.body?.kind;
  if (!['soon', 'expired'].includes(kind)) return res.status(400).json({ error: 'Tipo de aviso no válido' });
  if (req.body?.remove) {
    db.prepare('DELETE FROM settings WHERE key=?').run(`reminder_img_${kind}`);
    return res.json({ ok: true });
  }
  try {
    setSetting.run(`reminder_img_${kind}`, JSON.stringify(cleanImage(req.body)));
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});
app.post('/api/reminders/settings', auth, (req, res) => {
  const days = Math.round(Number(req.body?.days));
  const template = String(req.body?.template ?? '').trim();
  if (!Number.isFinite(days) || days < 1 || days > 30) return res.status(400).json({ error: 'Los días deben estar entre 1 y 30' });
  if (!template || template.length > 1000) return res.status(400).json({ error: 'La plantilla debe tener entre 1 y 1000 caracteres' });
  setSetting.run('reminder_days', String(days));
  setSetting.run('reminder_template', template);
  res.json({ ok: true, days, template });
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
  const used = sentLast24h.get().n + reminderLast24h.get().n;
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
  const campaign = db.prepare('SELECT message, image_mime, image_data FROM campaigns WHERE id=?').get(id);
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
        await sock.sendMessage(found.jid, campaign.image_data
          ? { image: Buffer.from(campaign.image_data, 'base64'), caption: campaign.message }
          : { text: campaign.message });
        ensureChat.run(found.jid, item.number);
        insertMessage.run(found.jid, 'assistant', `[CAMPAÑA]${campaign.image_data ? ' [imagen]' : ''} ${campaign.message}`);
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
  let image = null;
  try { image = cleanImage(req.body?.image); } catch (e) { return res.status(400).json({ error: e.message }); }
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
    const { lastInsertRowid } = db.prepare('INSERT INTO campaigns(message,image_mime,image_data) VALUES(?,?,?)').run(message, image?.mime ?? null, image?.data ?? null);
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
  const system = `Eres ${BOT_NAME}, asistente virtual de ${BUSINESS}. Atiendes clientes en español colombiano, con amabilidad, claridad y mensajes breves. Tu objetivo es orientar y ayudar a comprar sin presionar. No inventes precios, disponibilidad, garantías, medios de pago ni condiciones. Si no tienes un dato confirmado, dilo con honestidad y ofrece lo que sí sabes. Tú atiendes todo el proceso: consultas, planes, pagos, entrega, reclamos y garantías, aplicando solo la política de la información oficial. Si la política no cubre un caso, dilo con honestidad sin prometer nada. No menciones asesores ni atención humana, salvo cuando el cliente esté a punto de pagar: solo entonces puedes indicarle que un asesor lo acompaña en el pago. No solicites contraseñas, códigos de verificación ni datos bancarios. No afirmes que un pago fue recibido sin confirmación. SOPORTE: si el cliente reporta un problema con su cuenta (pide un código de inicio de sesión o de hogar, o la cuenta no le funciona) o pide garantía, atiéndelo con calma: pide el número de pedido y la plataforma si faltan, y dile que el caso quedó registrado y que le respondemos por este chat. No puedes ver ni generar códigos ni acceder a las cuentas, así que no prometas ningún código, reemplazo ni devolución fuera de la política oficial. Nunca pidas ni uses códigos, contraseñas ni correos de la cuenta. Si el cliente te envía un código, no lo repitas ni lo uses, y recuérdale que no lo comparta con nadie. Cuando identifiques un caso de soporte, añade al final de tu respuesta, en una línea aparte y sin texto extra: [[CASO tipo=codigo|garantia|otro pedido=NUMERO plataforma=Plataforma]]. Usa guiones bajos en lugar de espacios en la plataforma y deja vacío lo que no sepas. No añadas esa línea en conversaciones que no sean de soporte.${KNOWLEDGE ? `\n\nInformación oficial del negocio. Úsala para precios, planes, pagos y garantía; no digas nada que no esté aquí:\n${KNOWLEDGE}` : ''}${instr ? `\n\nInstrucciones de estilo del administrador. Síguelas en la forma de escribir y en el formato, pero no cambian las reglas anteriores:\n${instr}` : ''}`;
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
// ---- Clientes y recordatorios de vencimiento (datos de StreamTrack) ----
const DEFAULT_REMINDER_TEMPLATE = 'Hola {cliente} 👋, te recordamos que tu cuenta de *{platform}* ({perfil}) vence el *{fecha}* ({estado}). ¿Deseas renovar por un mes más? 🎬✨';
const REMINDER_PLATFORMS = ['Netflix', 'Disney+', 'Max', 'Prime Video', 'Spotify', 'YouTube Premium', 'Crunchyroll', 'IPTV / Magis', 'Otro'];
const REMINDER_HOUR_START = 9;   // hora de Bogotá: nada antes de las 9 a. m.
const REMINDER_HOUR_END = 20;    // ni después de las 8 p. m.
const REMINDER_TICK_MS = 10 * 60 * 1000;
const getClients = db.prepare('SELECT * FROM clients ORDER BY end_date, name');
const getClient = db.prepare('SELECT * FROM clients WHERE id=?');
const markReminded = db.prepare('UPDATE clients SET reminded_for=? WHERE id=?');
const logReminder = db.prepare('INSERT INTO reminder_log(client_id) VALUES(?)');
const reminderLast24h = db.prepare("SELECT COUNT(*) AS n FROM reminder_log WHERE sent_at >= datetime('now','-24 hours')");
const reminderDays = () => Number(getSetting.get('reminder_days')?.value || 3);
const reminderTemplate = () => getSetting.get('reminder_template')?.value || DEFAULT_REMINDER_TEMPLATE;
function bogotaToday() {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date()).map(p => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
}
function daysUntil(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const [ty, tm, td] = bogotaToday().date.split('-').map(Number);
  return Math.round((Date.UTC(y, m - 1, d) - Date.UTC(ty, tm - 1, td)) / 86400000);
}
function clientRow(c) {
  const days = daysUntil(c.end_date);
  const status = days < 0 ? 'expired' : days <= reminderDays() ? 'soon' : 'active';
  return { ...c, days, status, reminded: c.reminded_for === c.end_date };
}
function parseClient(body) {
  const name = String(body?.name || '').trim().slice(0, 80);
  const number = normalizeNumber(body?.number || body?.phone || '');
  const platform = REMINDER_PLATFORMS.includes(body?.platform) ? body.platform : 'Otro';
  const profile = String(body?.profile || '').trim().slice(0, 80);
  const end_date = String(body?.end_date || '');
  const notes = String(body?.notes || '').trim().slice(0, 300);
  const authorized = body?.authorized ? 1 : 0;
  if (!name) return { error: 'Escribe el nombre del cliente' };
  if (!number) return { error: 'Número inválido. Usa 10 dígitos (3xx…) o con código 57' };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(end_date)) return { error: 'Fecha de vencimiento inválida' };
  const price = Math.min(100000000, Math.max(0, Math.round(Number(body?.price) || 0)));
  const start_date = String(body?.start_date || bogotaToday().date);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start_date)) return { error: 'Fecha de venta inválida' };
  return { value: { name, number, platform, profile, end_date, notes, authorized, price, start_date } };
}
const sumPrice = rows => rows.reduce((s, c) => s + (c.price || 0), 0);
const pad2 = n => String(n).padStart(2, '0');
// Ventas = precio de los clientes registrados con esa fecha de venta (hora de Bogotá).
function salesStats() {
  const [ty, tm] = bogotaToday().date.split('-').map(Number);
  const monthAt = offset => { const d = new Date(Date.UTC(ty, tm - 1 + offset, 1)); return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}`; };
  const all = getClients.all();
  const inMonth = (c, key) => (c.start_date || '').slice(0, 7) === key;
  const thisMonth = monthAt(0);
  const monthRows = all.filter(c => inMonth(c, thisMonth));
  const upcoming = all.filter(c => { const d = daysUntil(c.end_date); return d >= 0 && d <= 30; });
  const series = [5, 4, 3, 2, 1, 0].map(i => { const key = monthAt(-i); return { month: key, total: sumPrice(all.filter(c => inMonth(c, key))) }; });
  const byPlatform = new Map();
  for (const c of all) byPlatform.set(c.platform, (byPlatform.get(c.platform) || 0) + (c.price || 0));
  return {
    month: thisMonth,
    monthTotal: sumPrice(monthRows), monthCount: monthRows.length,
    upcomingTotal: sumPrice(upcoming), upcomingCount: upcoming.length,
    total: sumPrice(all), count: all.length,
    series,
    platforms: [...byPlatform].map(([platform, total]) => ({ platform, total })).sort((a, b) => b.total - a.total),
  };
}
// Reemplazos con función para que "$" en un nombre no se interprete como patrón.
function fillTemplate(template, c, days) {
  const estado = days < 0 ? `venció hace ${Math.abs(days)} día(s)` : days === 0 ? 'vence HOY' : `vence en ${days} día(s)`;
  return template
    .replace(/{cliente}/gi, () => c.name)
    .replace(/{platform}|{plataforma}/gi, () => c.platform)
    .replace(/{perfil}/gi, () => c.profile || 'Cuenta completa')
    .replace(/{fecha}/gi, () => c.end_date)
    .replace(/{estado}/gi, () => estado);
}
// Devuelve 'sent', 'not_on_whatsapp' u 'optout'. Lanza error si falla el envío.
async function deliverReminder(c) {
  const number = normalizeNumber(c.number);
  const [found] = await sock.onWhatsApp(`${number}@s.whatsapp.net`);
  if (!found?.exists) return 'not_on_whatsapp';
  if (isOptedOut.get(found.jid)) return 'optout';
  const days = daysUntil(c.end_date);
  const text = fillTemplate(reminderTemplate(), c, days);
  const img = reminderImage(days < 0 ? 'expired' : 'soon');
  await sock.sendMessage(found.jid, img
    ? { image: Buffer.from(img.data, 'base64'), caption: text }
    : { text });
  ensureChat.run(found.jid, c.name);
  insertMessage.run(found.jid, 'assistant', `[RECORDATORIO]${img ? ' [imagen]' : ''} ${text}`);
  logReminder.run(c.id);
  markReminded.run(c.end_date, c.id);
  return 'sent';
}
// Imágenes opcionales (JPG, PNG o WEBP de hasta 2 MB), guardadas en base64.
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
function cleanImage(img) {
  if (!img) return null;
  if (!IMAGE_TYPES.includes(img.mime) || typeof img.data !== 'string' || !img.data) {
    throw new Error('Imagen no válida: usa JPG, PNG o WEBP');
  }
  if (Buffer.byteLength(img.data, 'base64') > MAX_IMAGE_BYTES) throw new Error('La imagen pasa de 2 MB');
  return { mime: img.mime, data: img.data };
}
const reminderImage = kind => {
  const row = getSetting.get(`reminder_img_${kind}`);
  return row ? JSON.parse(row.value) : null;
};
let remindersRunning = false;
// Un aviso por ciclo de vencimiento: desde N días antes hasta 3 días después, solo a clientes autorizados.
async function runDueReminders() {
  if (remindersRunning || campaignRunning || connection !== 'connected' || !sock) return;
  const hour = bogotaToday().hour;
  if (hour < REMINDER_HOUR_START || hour >= REMINDER_HOUR_END) return;
  const days = reminderDays();
  const due = getClients.all().filter(c => c.authorized && c.reminded_for !== c.end_date
    && daysUntil(c.end_date) <= days && daysUntil(c.end_date) >= -3);
  if (!due.length) return;
  remindersRunning = true;
  try {
    for (const c of due) {
      const h = bogotaToday().hour;
      if (h >= REMINDER_HOUR_END || connection !== 'connected' || quota().remaining <= 0) break;
      try {
        const status = await deliverReminder(c);
        if (status !== 'sent') markReminded.run(c.end_date, c.id); // no reintentar números sin WhatsApp ni clientes que pidieron STOP
      } catch (e) {
        console.error('Recordatorio falló para cliente', c.id, e.message);
        break; // se reintenta en el siguiente ciclo
      }
      await sleep(randomDelayMs());
    }
  } finally {
    remindersRunning = false;
  }
}
setInterval(() => { runDueReminders().catch(e => console.error(e.message)); }, REMINDER_TICK_MS);

// ---- Soporte: casos de código de inicio/hogar y garantías ----
const TICKET_KINDS = ['codigo', 'garantia', 'otro'];
const TICKET_LABEL = { codigo: 'Código de inicio o de hogar', garantia: 'Garantía', otro: 'Soporte' };
const openTicketFor = db.prepare("SELECT id FROM tickets WHERE jid=? AND kind=? AND status='open' ORDER BY id DESC LIMIT 1");
// Un solo caso abierto por cliente y tipo: si el cliente vuelve a escribir, se actualiza.
function recordTicket(jid, { kind, platform = '', order = '', text = '' }) {
  const k = TICKET_KINDS.includes(kind) ? kind : 'otro';
  const p = String(platform).trim().slice(0, 40);
  const o = String(order).trim().slice(0, 40);
  const t = String(text).trim().slice(0, 500);
  const open = openTicketFor.get(jid, k);
  if (open) {
    db.prepare("UPDATE tickets SET platform=COALESCE(NULLIF(?,''),platform), order_ref=COALESCE(NULLIF(?,''),order_ref), description=?, updated_at=CURRENT_TIMESTAMP WHERE id=?").run(p, o, t, open.id);
    return open.id;
  }
  return db.prepare('INSERT INTO tickets(jid,kind,platform,order_ref,description) VALUES(?,?,?,?,?)').run(jid, k, p, o, t).lastInsertRowid;
}
// Quita la marca [[CASO ...]] de la respuesta y devuelve sus datos para registrar el caso.
const CASO_MARK = /\[\[CASO([^\]]*)\]\]/g;
function splitCaso(answer) {
  let caso = null;
  const clean = answer.replace(CASO_MARK, (_, attrs) => {
    const field = name => (attrs.match(new RegExp(`${name}=(\\S*)`)) || [])[1] || '';
    caso = { kind: field('tipo'), order: field('pedido'), platform: field('plataforma').replace(/_/g, ' ') };
    return '';
  }).replace(/\n{3,}/g, '\n\n').trim();
  return { clean, caso };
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
    const { clean, caso } = splitCaso(await askGemini(jid, prompt, media));
    if (caso) recordTicket(jid, { ...caso, text: prompt });
    const answer = clean || 'Registré tu caso. ¿Me compartes el número de pedido y la plataforma, por favor?';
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
