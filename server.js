const express = require('express');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { MongoClient, ObjectId } = require('mongodb');
const { ImapFlow } = require('imapflow');
const { simpleParser } = require('mailparser');

const env = process.env;
const PORT = env.PORT || 3000;
const GMAIL_USER = env.GMAIL_USER;
const GMAIL_APP_PASSWORD = (env.GMAIL_APP_PASSWORD || '').replace(/\s+/g, '');
const ADMIN_PASSWORD = env.ADMIN_PASSWORD;
const MONGODB_URI = env.MONGODB_URI;
const SITE_NAME = env.SITE_NAME || 'GlamMail';
const DOMAINS = (env.DOMAINS || '').split(',').map((d) => d.trim().toLowerCase()).filter(Boolean);
const POLL_MS = 10000;

for (const [k, v] of Object.entries({ GMAIL_USER, GMAIL_APP_PASSWORD, ADMIN_PASSWORD, MONGODB_URI })) {
  if (!v) { console.error('Missing environment variable: ' + k); process.exit(1); }
}

const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;
const onDomain = (e) => !DOMAINS.length || DOMAINS.includes(e.split('@')[1]);
const safeEq = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
const adminToken = () => crypto.createHmac('sha256', ADMIN_PASSWORD).update('admin').digest('hex');
const isAdmin = (req) => {
  const m = (req.headers.cookie || '').match(/(?:^|; )admin=([a-f0-9]+)/);
  return !!m && safeEq(m[1], adminToken());
};
const requireAdmin = (req, res, next) => (isAdmin(req) ? next() : res.status(401).json({ error: 'Not logged in.' }));
const out = (d) => ({ id: String(d._id), to: d.to, from: d.from, subject: d.subject, body: d.body, time: d.time });

let db;

// Find every address this mail was sent to (ImprovMX keeps the original To header)
function recipients(parsed) {
  const keys = ['to', 'cc', 'delivered-to', 'x-original-to', 'x-forwarded-to', 'envelope-to', 'x-envelope-to'];
  const found = new Set();
  for (const h of parsed.headerLines || []) {
    if (!keys.includes(h.key)) continue;
    for (const e of h.line.match(EMAIL_RE) || []) found.add(e.toLowerCase());
  }
  return [...found].filter(onDomain);
}

let polling = false;
async function poll() {
  if (polling) return;
  polling = true;
  const client = new ImapFlow({
    host: 'imap.gmail.com', port: 993, secure: true, logger: false,
    auth: { user: GMAIL_USER, pass: GMAIL_APP_PASSWORD },
  });
  try {
    await client.connect();
    const lock = await client.getMailboxLock('INBOX');
    try {
      const meta = await db.collection('meta').findOne({ _id: 'imap' });
      let last = (meta && meta.lastUid) || 0;
      const uids = last
        ? (await client.search({ uid: `${last + 1}:*` }, { uid: true })).filter((u) => u > last)
        : await client.search({ since: new Date(Date.now() - 864e5) }, { uid: true });
      for (const uid of uids.sort((a, b) => a - b)) {
        const msg = await client.fetchOne(String(uid), { source: true }, { uid: true });
        const p = await simpleParser(msg.source);
        const mid = p.messageId || `uid-${uid}`;
        for (const to of recipients(p)) {
          await db.collection('messages').updateOne(
            { mid, to },
            { $setOnInsert: {
                mid, to,
                from: (p.from && p.from.text) || 'unknown',
                subject: (p.subject || '(no subject)').slice(0, 300),
                body: (p.text || '').slice(0, 50000),
                time: (p.date || new Date()).getTime(),
                createdAt: new Date(),
            } },
            { upsert: true }
          );
        }
        last = Math.max(last, uid);
      }
      if (last) await db.collection('meta').updateOne({ _id: 'imap' }, { $set: { lastUid: last } }, { upsert: true });
    } finally { lock.release(); }
  } catch (e) {
    console.error('Gmail check failed:', e.message);
  } finally {
    try { await client.logout(); } catch (_) {}
    polling = false;
  }
}

const app = express();
app.use(express.json({ limit: '100kb' }));

app.get('/api/config', (req, res) => res.json({ siteName: SITE_NAME, domains: DOMAINS }));

app.get('/api/inbox', async (req, res) => {
  const m = String(req.query.address || '').trim().toLowerCase().match(/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/);
  if (!m) return res.status(400).json({ error: 'Enter a valid email address, like name@domain.com.' });
  if (!onDomain(m[0])) return res.status(400).json({ error: 'That address is not on this service. Use one of: ' + DOMAINS.join(', ') + '.' });
  const list = await db.collection('messages').find({ to: m[0] }).sort({ time: -1 }).limit(100).toArray();
  res.json({ address: m[0], messages: list.map(out) });
});

app.post('/api/admin/login', (req, res) => {
  if (!safeEq((req.body && req.body.password) || '', ADMIN_PASSWORD)) return res.status(401).json({ error: 'Wrong password.' });
  res.setHeader('Set-Cookie', `admin=${adminToken()}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=86400`);
  res.json({ ok: true });
});
app.post('/api/admin/logout', (req, res) => {
  res.setHeader('Set-Cookie', 'admin=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0');
  res.json({ ok: true });
});
app.get('/api/admin/messages', requireAdmin, async (req, res) => {
  const list = await db.collection('messages').find({}).sort({ time: -1 }).limit(500).toArray();
  res.json({ messages: list.map(out) });
});
app.delete('/api/admin/messages/:id', requireAdmin, async (req, res) => {
  if (ObjectId.isValid(req.params.id)) await db.collection('messages').deleteOne({ _id: new ObjectId(req.params.id) });
  res.json({ ok: true });
});
app.delete('/api/admin/address', requireAdmin, async (req, res) => {
  await db.collection('messages').deleteMany({ to: String(req.query.address || '').toLowerCase() });
  res.json({ ok: true });
});

// Works with files in a "public" folder or flat next to server.js; only these files are ever served
const DIR = fs.existsSync(path.join(__dirname, 'public')) ? path.join(__dirname, 'public') : __dirname;
const PAGE_FILES = new Set(['index.html', 'admin.html', 'style.css', 'logo.jpg']);
app.get('/', (req, res) => res.sendFile(path.join(DIR, 'index.html')));
app.get('/admin', (req, res) => res.sendFile(path.join(DIR, 'admin.html')));
app.get('/:file', (req, res, next) => (PAGE_FILES.has(req.params.file) ? res.sendFile(path.join(DIR, req.params.file)) : next()));

(async () => {
  const mongo = new MongoClient(MONGODB_URI);
  await mongo.connect();
  db = mongo.db(new URL(MONGODB_URI.replace('mongodb+srv://', 'https://').replace('mongodb://', 'http://')).pathname.slice(1) || 'glammail');
  await db.collection('messages').createIndex({ createdAt: 1 }, { expireAfterSeconds: 86400 });
  await db.collection('messages').createIndex({ mid: 1, to: 1 }, { unique: true });
  await db.collection('messages').createIndex({ to: 1, time: -1 });
  app.listen(PORT, () => console.log('Running on ' + PORT));
  poll();
  setInterval(poll, POLL_MS);
})().catch((e) => { console.error('Startup failed:', e.message); process.exit(1); });
