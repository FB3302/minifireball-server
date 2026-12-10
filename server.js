const express = require('express');
const cors = require('cors');
const fs = require('fs');
const crypto = require('crypto');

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

app.get('/', (req, res) => res.send('MiniFireBall sunucusu çalışıyor'));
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

load().then(() => {
  const port = process.env.PORT || 3000;
  app.listen(port, () => console.log('Sunucu ' + port + ' portunda'));
});
