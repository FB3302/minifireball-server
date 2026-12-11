const express = require('express');
const cors = require('cors');
const fs = require('fs');
const crypto = require('crypto');
const http = require('http');
const { WebSocketServer } = require('ws');

const FILE = 'data.json';
const UURL = process.env.UPSTASH_REDIS_REST_URL;
const UTOK = process.env.UPSTASH_REDIS_REST_TOKEN;
let db = { users: {} };
let timer = null;

async function load() {
  try {
    if (UURL && UTOK) {
      const r = await fetch(UURL + '/get/mbdb', { headers: { Authorization: 'Bearer ' + UTOK } });
      const j = await r.json();
      if (j.result) db = JSON.parse(j.result);
    } else if (fs.existsSync(FILE)) {
      db = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    }
  } catch (e) { console.error('Yükleme hatası', e); }
  if (!db.users) db.users = {};
}

function save() {
  clearTimeout(timer);
  timer = setTimeout(async () => {
    try {
      if (UURL && UTOK) {
        await fetch(UURL + '/set/mbdb', { method: 'POST', headers: { Authorization: 'Bearer ' + UTOK }, body: JSON.stringify(db) });
      } else {
        fs.writeFileSync(FILE, JSON.stringify(db));
      }
    } catch (e) { console.error('Kayıt hatası', e); }
  }, 300);
}

const hash = (salt, pw) => crypto.createHash('sha256').update(salt + '|' + pw).digest('hex');
const key = (n) => String(n || '').slice(0, 14).toLocaleLowerCase('tr-TR');
const num = (v) => Math.max(0, Math.min(1e7, parseInt(v) || 0));

const app = express();
app.use(cors());
app.use(express.json({ limit: '10kb' }));

app.get('/', (req, res) => res.send('MiniFireBall sunucusu çalışıyor (v3, online oda açık)'));
app.get('/ping', (req, res) => res.send('ok'));

// Giriş / kayıt
app.post('/login', (req, res) => {
  const name = String(req.body.name || '').trim().slice(0, 14);
  const pw = String(req.body.pw || '');
  if (!name || pw.length < 4) return res.status(400).json({ err: 'Geçersiz' });
  const k = key(name);
  let u = db.users[k];
  if (!u) {
    const salt = crypto.randomBytes(8).toString('hex');
    u = db.users[k] = { n: name, s: salt, h: hash(salt, pw), x: 0, w: 0, l: 0, t: '' };
  } else if (u.h !== hash(u.s, pw)) {
    return res.status(401).json({ err: 'Şifre yanlış' });
  }
  u.t = u.t || crypto.randomBytes(16).toString('hex');
  save();
  res.json({ token: u.t, x: u.x, w: u.w, l: u.l });
});

// İlerleme eşitleme (değerler asla geriye gitmez)
app.post('/sync', (req, res) => {
  const u = db.users[key(req.body.name)];
  if (!u || !u.t || u.t !== req.body.token) return res.status(401).end();
  u.x = Math.max(u.x, num(req.body.x));
  u.w = Math.max(u.w, num(req.body.w));
  u.l = Math.max(u.l, num(req.body.l));
  save();
  res.json({ x: u.x, w: u.w, l: u.l });
});

// Liderlik tablosu
app.get('/board', (req, res) => {
  const list = Object.values(db.users)
    .map((u) => ({ n: u.n, lv: Math.floor(u.x / 100) + 1, x: u.x, w: u.w, l: u.l }))
    .sort((a, b) => b.lv - a.lv || b.x - a.x || b.w - a.w || a.l - b.l)
    .slice(0, 100);
  res.json(list);
});

// ---- Online maç odası (WebSocket) ----
// Oyun, "presence" (anlık durum) paylaşır: her oyuncu kendi durumunu gönderir, diğerleri görür.
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/room', maxPayload: 64 * 1024 });
const conns = new Map();
let nid = 1;
const sendTo = (ws, o) => { if (ws.readyState === 1) ws.send(JSON.stringify(o)); };

wss.on('connection', (ws) => {
  if (conns.size >= 300) { ws.close(); return; }
  const id = String(nid++);
  const c = { id, ws, pres: {} };
  conns.set(id, c);
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  sendTo(ws, { all: [...conns.values()].filter((o) => o !== c).map((o) => ({ id: o.id, p: o.pres })) });

  ws.on('message', (buf) => {
    let m;
    try { m = JSON.parse(buf); } catch (e) { return; }
    const p = m && m.p;
    if (!p || typeof p !== 'object' || Array.isArray(p)) return;
    const keys = Object.keys(p);
    if (keys.length > 30) return;
    keys.forEach((k) => { if (p[k] === null) delete c.pres[k]; else c.pres[k] = p[k]; });
    const msg = JSON.stringify({ u: id, p });
    // Maç içindeki sık güncellemeler sadece aynı maçtakilere gider
    const scoped = c.pres.mc && !('mc' in p);
    conns.forEach((o) => {
      if (o === c || o.ws.readyState !== 1) return;
      if (scoped && o.pres.mc !== c.pres.mc) return;
      o.ws.send(msg);
    });
    // Bir maça yeni katılana, aynı maçtakilerin güncel durumunu gönder
    if (p.mc) {
      const same = [...conns.values()].filter((o) => o !== c && o.pres.mc === p.mc).map((o) => ({ id: o.id, p: o.pres }));
      if (same.length) sendTo(ws, { sync: same });
    }
  });

  ws.on('close', () => {
    conns.delete(id);
    conns.forEach((o) => sendTo(o.ws, { gone: id }));
  });
});

setInterval(() => {
  wss.clients.forEach((ws) => {
    if (!ws.isAlive) return ws.terminate();
    ws.isAlive = false;
    try { ws.ping(); } catch (e) {}
  });
}, 30000);

load().then(() => {
  const port = process.env.PORT || 3000;
  server.listen(port, () => console.log('Sunucu ' + port + ' portunda'));
});
