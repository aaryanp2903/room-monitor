const express = require('express');
const Database = require('better-sqlite3');
const crypto = require('crypto');
const path = require('path');

const API_KEY = process.env.API_KEY;
const DASH_USER = process.env.DASH_USER || 'admin';
const DASH_PASS = process.env.DASH_PASS;
const NTFY_URL = process.env.NTFY_URL || ''; // e.g. https://ntfy.sh/my-secret-topic
const PORT = process.env.PORT || 3000;

if (!API_KEY || !DASH_PASS) {
  console.error('Set API_KEY and DASH_PASS environment variables.');
  process.exit(1);
}

const db = new Database(path.join(__dirname, 'room.db'));
db.pragma('journal_mode = WAL');
db.exec(`
CREATE TABLE IF NOT EXISTS readings (
  device_id TEXT NOT NULL,
  ts INTEGER NOT NULL,
  temp REAL, hum REAL, sound REAL,
  PRIMARY KEY (device_id, ts)
);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value REAL);
CREATE TABLE IF NOT EXISTS alert_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, kind TEXT, message TEXT
);
`);
const defaults = { temp_max: 32, hum_max: 80, sound_max: 55, cooldown_min: 30 };
for (const [k, v] of Object.entries(defaults)) {
  db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)').run(k, v);
}
const getSettings = () =>
  Object.fromEntries(db.prepare('SELECT key, value FROM settings').all().map(r => [r.key, r.value]));

const sha = s => crypto.createHash('sha256').update(String(s)).digest();
const safeEqual = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));

const app = express();
app.use(express.json({ limit: '200kb' }));

// ---------- Device ingest (API key) ----------
const insert = db.prepare(
  'INSERT OR IGNORE INTO readings (device_id, ts, temp, hum, sound) VALUES (?,?,?,?,?)'
);
const insertMany = db.transaction(rows => {
  let n = 0;
  for (const r of rows) n += insert.run(...r).changes;
  return n;
});

app.post('/api/readings', (req, res) => {
  const key = req.get('X-API-Key') || '';
  if (!safeEqual(key, API_KEY)) return res.status(401).json({ error: 'invalid key' });

  const { device_id, readings } = req.body || {};
  if (typeof device_id !== 'string' || !/^[\w-]{1,32}$/.test(device_id) || !Array.isArray(readings) || readings.length > 1000) {
    return res.status(400).json({ error: 'bad payload' });
  }
  const now = Math.floor(Date.now() / 1000);
  const rows = [];
  for (const r of readings) {
    if (!Array.isArray(r) || r.length !== 4) continue;
    const [ts, t, h, s] = r.map(Number);
    if (![ts, t, h, s].every(Number.isFinite)) continue;
    if (ts < 1700000000 || ts > now + 300) continue;
    if (t < -40 || t > 80 || h < 0 || h > 100) continue;
    rows.push([device_id, ts - (ts % 60), t, h, s]);
  }
  const accepted = insertMany(rows);
  checkAlerts(device_id).catch(e => console.error('alert error', e));
  res.json({ accepted, received: readings.length });
});

// ---------- Alerts ----------
async function checkAlerts(device_id) {
  const st = getSettings();
  const now = Math.floor(Date.now() / 1000);
  const last = db.prepare('SELECT * FROM readings WHERE device_id=? ORDER BY ts DESC LIMIT 3').all(device_id);
  // Only alert on fresh data, and only if 3 minutes in a row exceed the limit (ignores spikes)
  if (last.length < 3 || now - last[0].ts > 600) return;
  const checks = [
    ['temp', 'temp_max', v => `Room is hot: ${v.toFixed(1)} °C`],
    ['hum', 'hum_max', v => `Humidity is high: ${v.toFixed(0)} %`],
    ['sound', 'sound_max', v => `Room is loud: ${v.toFixed(0)} dB (relative)`],
  ];
  for (const [field, limit, msg] of checks) {
    if (!last.every(r => r[field] > st[limit])) continue;
    const since = now - st.cooldown_min * 60;
    const recent = db.prepare('SELECT 1 FROM alert_log WHERE kind=? AND ts>?').get(field, since);
    if (recent) continue;
    const text = msg(last[0][field]);
    db.prepare('INSERT INTO alert_log (ts, kind, message) VALUES (?,?,?)').run(now, field, text);
    console.log('ALERT:', text);
    if (NTFY_URL) {
      try { await fetch(NTFY_URL, { method: 'POST', body: text, headers: { Title: 'Room Monitor' } }); }
      catch (e) { console.error('ntfy failed', e.message); }
    }
  }
}

// ---------- Dashboard (basic auth) ----------
app.use((req, res, next) => {
  const h = req.get('Authorization') || '';
  const [scheme, b64] = h.split(' ');
  if (scheme === 'Basic' && b64) {
    const [u, ...p] = Buffer.from(b64, 'base64').toString().split(':');
    if (safeEqual(u, DASH_USER) && safeEqual(p.join(':'), DASH_PASS)) return next();
  }
  res.set('WWW-Authenticate', 'Basic realm="Room Monitor"').status(401).send('Login required');
});

app.get('/api/latest', (req, res) => {
  const device = req.query.device || 'room1';
  const row = db.prepare('SELECT * FROM readings WHERE device_id=? ORDER BY ts DESC LIMIT 1').get(device);
  const alerts = db.prepare('SELECT ts, message FROM alert_log ORDER BY id DESC LIMIT 5').all();
  res.json({ latest: row || null, now: Math.floor(Date.now() / 1000), alerts, settings: getSettings() });
});

app.get('/api/history', (req, res) => {
  const device = req.query.device || 'room1';
  const hours = Math.min(Math.max(parseInt(req.query.hours) || 24, 1), 24 * 14);
  const bucketMin = hours <= 24 ? 5 : 30;
  const since = Math.floor(Date.now() / 1000) - hours * 3600;
  const b = bucketMin * 60;
  const rows = db.prepare(
    `SELECT (ts/${b})*${b} AS ts, AVG(temp) AS temp, AVG(hum) AS hum, MAX(sound) AS sound
     FROM readings WHERE device_id=? AND ts>=? GROUP BY ts/${b} ORDER BY ts`
  ).all(device, since);
  res.json(rows);
});

// Completion check: % of minutes missing over the last N days (default 14)
app.get('/api/uptime', (req, res) => {
  const device = req.query.device || 'room1';
  const days = Math.min(parseInt(req.query.days) || 14, 30);
  const now = Math.floor(Date.now() / 1000);
  const since = now - days * 86400;
  const first = db.prepare('SELECT MIN(ts) AS m FROM readings WHERE device_id=?').get(device).m;
  if (!first) return res.json({ expected: 0, got: 0, missing_pct: null });
  const from = Math.max(since, first);
  const expected = Math.floor((now - from) / 60);
  const got = db.prepare('SELECT COUNT(*) AS c FROM readings WHERE device_id=? AND ts>=?').get(device, from).c;
  res.json({ expected, got, missing_pct: +(100 * (1 - got / expected)).toFixed(2) });
});

app.post('/api/settings', (req, res) => {
  const up = db.prepare('UPDATE settings SET value=? WHERE key=?');
  for (const k of Object.keys(defaults)) {
    const v = Number(req.body[k]);
    if (Number.isFinite(v)) up.run(v, k);
  }
  res.json(getSettings());
});

app.use(express.static(path.join(__dirname, 'public')));
app.listen(PORT, () => console.log(`Room Monitor on :${PORT}`));