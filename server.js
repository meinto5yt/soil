const express = require('express');
const Database = require('better-sqlite3');
const crypto = require('crypto');
const path = require('path');

const PORT = process.env.PORT || 3000;
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data', 'kiosk.db');
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
// DEVICE_TOKENS="SOIL-SEN-001:tokenA,SOIL-SEN-002:tokenB"  أو API_TOKEN واحد لكل الأجهزة
const DEVICE_TOKENS = (process.env.DEVICE_TOKENS || '').split(',').filter(Boolean)
  .map(p => { const i = p.indexOf(':'); return { kiosk: p.slice(0, i), token: p.slice(i + 1) }; });
const API_TOKEN = process.env.API_TOKEN || '';

if (!ADMIN_PASSWORD || (!API_TOKEN && !DEVICE_TOKENS.length)) {
  console.error('Set ADMIN_PASSWORD and API_TOKEN (or DEVICE_TOKENS) before starting.');
  if (require.main === module) process.exit(1);
}

require('fs').mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.exec(`
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_key TEXT UNIQUE,            -- tx_id أو pickup_id، يمنع التكرار
  kiosk_id TEXT NOT NULL,
  type TEXT NOT NULL,
  oil_g INTEGER,
  payout_piasters INTEGER,
  device_time TEXT,
  time_synced INTEGER,
  received_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  raw TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_kiosk ON events(kiosk_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_events_type ON events(type, id DESC);
CREATE TABLE IF NOT EXISTS devices (
  kiosk_id TEXT PRIMARY KEY,
  last_seen TEXT NOT NULL,
  ads_ok INTEGER,
  queue_pending INTEGER,
  last_heartbeat TEXT
);
`);

const pick = (o, keys) => { for (const k of keys) if (o[k] !== undefined && o[k] !== null && o[k] !== '') return o[k]; };
const num = v => (v === undefined ? null : Number.isFinite(Number(v)) ? Math.round(Number(v)) : null);

function normalize(body) {
  const type = String(pick(body, ['event', 'type', 'event_type']) || 'UNKNOWN').toUpperCase();
  const kiosk = String(pick(body, ['kiosk_id', 'device_id', 'kiosk']) || '');
  const key = pick(body, ['tx_id', 'pickup_id', 'event_id']);
  let oilG = num(pick(body, ['oil_g', 'net_g', 'collected_g', 'added_g', 'delta_g', 'weight_g']));
  if (oilG === null) { const kg = pick(body, ['oil_kg', 'net_kg', 'collected_kg']); if (kg !== undefined) oilG = Math.round(Number(kg) * 1000); }
  let pay = num(pick(body, ['payout_piasters', 'citizen_piasters', 'amount_piasters', 'total_piasters']));
  if (pay === null) { const egp = pick(body, ['payout_egp', 'amount_egp', 'total_egp']); if (egp !== undefined) pay = Math.round(Number(egp) * 100); }
  const ts = pick(body, ['timestamp', 'time', 'ts']);
  const synced = body.time_synced === undefined ? null : (body.time_synced ? 1 : 0);
  return { type, kiosk, key: key ? String(key) : null, oilG, pay, ts: ts ? String(ts) : null, synced };
}

const safeEq = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

function deviceAuth(req, res, next) {
  const m = /^Bearer (.+)$/.exec(req.get('authorization') || '');
  if (!m) return res.status(401).json({ error: 'missing token' });
  const t = m[1];
  let ok = API_TOKEN && safeEq(t, API_TOKEN);
  let boundKiosk = null;
  for (const d of DEVICE_TOKENS) if (safeEq(t, d.token)) { ok = true; boundKiosk = d.kiosk; }
  if (!ok) return res.status(401).json({ error: 'bad token' });
  req.boundKiosk = boundKiosk;
  next();
}
function adminAuth(req, res, next) {
  const p = req.get('x-admin-key') || '';
  if (!ADMIN_PASSWORD || !safeEq(p, ADMIN_PASSWORD)) return res.status(401).json({ error: 'unauthorized' });
  next();
}

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '32kb' }));

const insertEvent = db.prepare(`INSERT INTO events (event_key,kiosk_id,type,oil_g,payout_piasters,device_time,time_synced,raw)
  VALUES (@key,@kiosk,@type,@oilG,@pay,@ts,@synced,@raw)`);
const upsertDevice = db.prepare(`INSERT INTO devices (kiosk_id,last_seen,ads_ok,queue_pending,last_heartbeat)
  VALUES (@kiosk,@now,@ads,@queue,@hb)
  ON CONFLICT(kiosk_id) DO UPDATE SET last_seen=@now,
    ads_ok=COALESCE(@ads,ads_ok), queue_pending=COALESCE(@queue,queue_pending),
    last_heartbeat=COALESCE(@hb,last_heartbeat)`);

// الجهاز يرسل الأحداث هنا. 200 = حُفظ، 409 = مكرر (الجهاز يعتبره نجاحاً).
app.post('/api/events', deviceAuth, (req, res) => {
  const body = req.body;
  if (!body || typeof body !== 'object') return res.status(400).json({ error: 'json body required' });
  const e = normalize(body);
  if (req.boundKiosk) e.kiosk = req.boundKiosk;     // توكن الجهاز يحدد هويته
  if (!e.kiosk) return res.status(400).json({ error: 'kiosk_id required' });
  const now = new Date().toISOString();
  const isHeartbeat = e.type === 'HEARTBEAT';

  upsertDevice.run({
    kiosk: e.kiosk, now,
    ads: body.ads_ok === undefined ? null : (body.ads_ok ? 1 : 0),
    queue: num(body.queue_pending),
    hb: isHeartbeat ? now : null,
  });
  if (isHeartbeat) return res.json({ ok: true });
  if (!e.key) return res.status(400).json({ error: 'tx_id or pickup_id required' });

  try {
    insertEvent.run({ ...e, raw: JSON.stringify(body) });
    return res.status(201).json({ ok: true });
  } catch (err) {
    if (err.code === 'SQLITE_CONSTRAINT_UNIQUE') return res.status(409).json({ ok: true, duplicate: true });
    console.error(err);
    return res.status(500).json({ error: 'server error' });
  }
});

app.get('/api/summary', adminAuth, (req, res) => {
  const tz = '+2 hours';  // عرض الأيام بتوقيت القاهرة تقريباً
  const totals = db.prepare(`SELECT
      COALESCE(SUM(CASE WHEN type='COLLECTION' THEN oil_g END),0) AS oil_g,
      COALESCE(SUM(CASE WHEN type='COLLECTION' THEN payout_piasters END),0) AS payout_piasters,
      COUNT(CASE WHEN type='COLLECTION' THEN 1 END) AS collections,
      COUNT(CASE WHEN type LIKE 'PICKUP%' THEN 1 END) AS pickups
    FROM events`).get();
  const today = db.prepare(`SELECT COALESCE(SUM(oil_g),0) AS oil_g, COALESCE(SUM(payout_piasters),0) AS payout_piasters
    FROM events WHERE type='COLLECTION' AND date(received_at,?)=date('now',?)`).get(tz, tz);
  const daily = db.prepare(`SELECT date(received_at,?) AS day, SUM(oil_g) AS oil_g, SUM(payout_piasters) AS payout_piasters
    FROM events WHERE type='COLLECTION' AND received_at >= datetime('now','-14 days')
    GROUP BY day ORDER BY day`).all(tz);
  res.json({ totals, today, daily });
});

app.get('/api/devices', adminAuth, (req, res) => {
  res.json(db.prepare(`SELECT d.*, 
    (SELECT oil_g FROM events e WHERE e.kiosk_id=d.kiosk_id AND e.type='COLLECTION' ORDER BY id DESC LIMIT 1) AS last_oil_g
    FROM devices d ORDER BY kiosk_id`).all());
});

app.get('/api/events', adminAuth, (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 50, 200);
  const before = Number(req.query.before) || Number.MAX_SAFE_INTEGER;
  const type = req.query.type ? String(req.query.type).toUpperCase() : null;
  const kiosk = req.query.kiosk ? String(req.query.kiosk) : null;
  const rows = db.prepare(`SELECT id,event_key,kiosk_id,type,oil_g,payout_piasters,device_time,time_synced,received_at,raw
    FROM events WHERE id<? AND (? IS NULL OR type=?) AND (? IS NULL OR kiosk_id=?)
    ORDER BY id DESC LIMIT ?`).all(before, type, type, kiosk, kiosk, limit);
  res.json(rows.map(r => ({ ...r, raw: JSON.parse(r.raw) })));
});

app.get('/api/events.csv', adminAuth, (req, res) => {
  const rows = db.prepare(`SELECT event_key,kiosk_id,type,oil_g,payout_piasters,device_time,time_synced,received_at FROM events ORDER BY id`).all();
  const head = 'event_key,kiosk_id,type,oil_g,payout_piasters,device_time,time_synced,received_at';
  const esc = v => v === null ? '' : `"${String(v).replace(/"/g, '""')}"`;
  res.type('text/csv').send('\ufeff' + [head, ...rows.map(r => Object.values(r).map(esc).join(','))].join('\n'));
});

app.get('/healthz', (req, res) => res.send('ok'));
app.use(express.static(path.join(__dirname, 'public')));

module.exports = app;
if (require.main === module) app.listen(PORT, () => console.log(`listening on :${PORT}`));
