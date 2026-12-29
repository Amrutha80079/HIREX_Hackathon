// ResourceX server. Node 24+, no packages. Run: node server.js
const http = require('http'), fs = require('fs'), crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(__dirname + '/resourcex.db');
db.exec(`PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY,name TEXT,email TEXT UNIQUE,hash TEXT,role TEXT CHECK(role IN('student','faculty','admin')),dept TEXT);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY,user_id INTEGER REFERENCES users,expires INTEGER);
CREATE TABLE IF NOT EXISTS resources(id INTEGER PRIMARY KEY,name TEXT,category TEXT,location TEXT,capacity INTEGER,open TEXT,close TEXT,max_hours REAL,status TEXT DEFAULT 'active');
CREATE TABLE IF NOT EXISTS reservations(id INTEGER PRIMARY KEY,user_id INTEGER REFERENCES users,resource_id INTEGER REFERENCES resources,date TEXT,start TEXT,end TEXT,purpose TEXT,people INTEGER,status TEXT,created TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE INDEX IF NOT EXISTS slot ON reservations(resource_id,date);
CREATE TABLE IF NOT EXISTS notifications(id INTEGER PRIMARY KEY,user_id INTEGER,text TEXT,seen INTEGER DEFAULT 0,created TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY,who TEXT,action TEXT,detail TEXT,created TEXT DEFAULT CURRENT_TIMESTAMP);`);

const q = (s, ...a) => db.prepare(s).all(...a);
const one = (s, ...a) => db.prepare(s).get(...a);
const run = (s, ...a) => db.prepare(s).run(...a);
const fail = (msg, code = 400, extra) => { throw Object.assign(new Error(msg), { code, extra }); };
const hash = (p, salt = crypto.randomBytes(16).toString('hex')) => salt + ':' + crypto.scryptSync(p, salt, 32).toString('hex');
const log = (u, a, d) => run('INSERT INTO audit(who,action,detail) VALUES(?,?,?)', u.email, a, d);
const notify = (id, t) => run('INSERT INTO notifications(user_id,text) VALUES(?,?)', id, t);

if (!one("SELECT 1 FROM users WHERE role='admin'")) {
  const pw = process.env.ADMIN_PASSWORD || crypto.randomBytes(6).toString('hex');
  run("INSERT INTO users(name,email,hash,role,dept) VALUES('Administrator','admin@resourcex.local',?,'admin','Facilities')", hash(pw));
  console.log('Admin login: admin@resourcex.local / ' + pw);
}
if (!one('SELECT 1 FROM resources')) // starter resources; edit to match your campus
  for (const r of [['Computer Lab 1','Laboratory','Block A, floor 1',40,3],['Computer Lab 2','Laboratory','Block A, floor 2',40,3],['Seminar Hall','Seminar hall','Block B, ground floor',150,6],['Meeting Room 1','Meeting room','Admin block, floor 1',12,2],['Projector 1','Equipment','AV store',null,4]])
    run("INSERT INTO resources(name,category,location,capacity,open,close,max_hours) VALUES(?,?,?,?,'08:00','18:00',?)", ...r);

const mins = t => +t.slice(0, 2) * 60 + +t.slice(3);
const hhmm = m => String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
const now = () => { const d = new Date(); return new Date(d - d.getTimezoneOffset() * 6e4).toISOString().slice(0, 16); };
const validTime = t => /^([01]\d|2[0-3]):[0-5]\d$/.test(t);
const validDate = d => /^\d{4}-\d\d-\d\d$/.test(d) && !isNaN(Date.parse(d)) && new Date(d).toISOString().startsWith(d);
// Overlap rule: existing.start < new.end AND existing.end > new.start. Pending requests also hold the slot.
const clash = (rid, date, s, e) => one("SELECT 1 FROM reservations WHERE resource_id=? AND date=? AND status IN('pending','confirmed') AND start<? AND end>?", rid, date, e, s);

function book(u, b) {
  const r = one("SELECT * FROM resources WHERE id=? AND status='active'", Number(b.resource_id));
  if (!r) fail('That resource is not open for booking.');
  const { date, start, end } = b, purpose = String(b.purpose || '').trim().slice(0, 200), people = Number(b.people) || 1;
  if (!validDate(date) || !validTime(start) || !validTime(end)) fail('Enter a valid date and time.');
  if (end <= start) fail('End time must be after start time.');
  if (date + 'T' + start <= now()) fail('That time has already passed.');
  if (start < r.open || end > r.close) fail(`Open only ${r.open} to ${r.close}.`);
  const len = mins(end) - mins(start);
  if (len > r.max_hours * 60) fail(`Maximum booking is ${r.max_hours} hours.`);
  if (!purpose) fail('Enter the purpose.');
  if (!Number.isInteger(people) || people < 1 || (r.capacity && people > r.capacity)) fail('Check the number of participants against capacity.');
  db.exec('BEGIN IMMEDIATE'); // check and insert as one step
  try {
    if (clash(r.id, date, start, end)) {
      const free = [];
      for (let m = mins(r.open); m + len <= mins(r.close) && free.length < 3; m += 30) {
        const s = hhmm(m), e = hhmm(m + len);
        if (date + 'T' + s > now() && !clash(r.id, date, s, e)) { free.push(s + '–' + e); m += len - 30; }
      }
      fail('This slot is already taken.' + (free.length ? ' Free that day: ' + free.join(', ') : ' No other slot of this length is free that day.'), 409);
    }
    if (u.role === 'student' && one("SELECT COUNT(*) n FROM reservations WHERE user_id=? AND status IN('pending','confirmed') AND date>=?", u.id, now().slice(0, 10)).n >= 3) fail('Students can hold 3 upcoming bookings.');
    const status = u.role === 'student' ? 'pending' : 'confirmed';
    run('INSERT INTO reservations(user_id,resource_id,date,start,end,purpose,people,status) VALUES(?,?,?,?,?,?,?,?)', u.id, r.id, date, start, end, purpose, people, status);
    notify(u.id, `${r.name}, ${date} ${start}: ${status === 'pending' ? 'sent for approval' : 'confirmed'}.`);
    log(u, 'book', `${r.name} ${date} ${start}-${end} ${status}`);
    db.exec('COMMIT');
    return { status };
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}

const tries = new Map();
function api(method, path, b, u, query, ip) {
  if (method === 'POST' && (path === '/register' || path === '/login')) {
    const t = tries.get(ip) || { n: 0, at: Date.now() };
    if (Date.now() - t.at > 6e5) Object.assign(t, { n: 0, at: Date.now() });
    if (++t.n > 30) fail('Too many attempts. Wait 10 minutes.', 429);
    tries.set(ip, t);
    const email = String(b.email || '').trim().toLowerCase(), pw = String(b.password || '');
    if (path === '/register') {
      if (!b.name?.trim() || !/^\S+@\S+\.\S+$/.test(email) || pw.length < 8) fail('Enter your name, a valid email and a password of 8 or more characters.');
      if (one('SELECT 1 FROM users WHERE email=?', email)) fail('That email is already registered.');
      // Self-registration is student only; an admin grants the faculty role.
      run("INSERT INTO users(name,email,hash,role,dept) VALUES(?,?,?,'student',?)", b.name.trim().slice(0, 80), email, hash(pw), String(b.dept || '').slice(0, 40));
    }
    const x = one('SELECT * FROM users WHERE email=?', email);
    if (!x || !crypto.timingSafeEqual(Buffer.from(hash(pw, x.hash.split(':')[0])), Buffer.from(x.hash))) fail('Wrong email or password.', 401);
    const token = crypto.randomBytes(32).toString('hex');
    run('INSERT INTO sessions VALUES(?,?,?)', token, x.id, Date.now() + 864e5);
    return { token };
  }
  if (method === 'GET' && path === '/public') return { resources: one("SELECT COUNT(*) n FROM resources WHERE status='active'").n, bookings: one("SELECT COUNT(*) n FROM reservations WHERE status='confirmed'").n };
  if (!u) fail('Sign in to continue.', 401);
  const admin = () => u.role === 'admin' || fail('Administrators only.', 403);
  if (method === 'GET' && path === '/state') {
    const all = u.role === 'admin';
    const date = query.get('date') || now().slice(0, 10);
    return {
      user: { name: u.name, role: u.role },
      resources: q(all ? 'SELECT * FROM resources' : "SELECT * FROM resources WHERE status='active'"),
      busy: q("SELECT resource_id,start,end,status FROM reservations WHERE date=? AND status IN('pending','confirmed') ORDER BY start", date),
      bookings: q(`SELECT v.*,r.name resource,x.name who FROM reservations v JOIN resources r ON r.id=v.resource_id JOIN users x ON x.id=v.user_id ${all ? '' : 'WHERE v.user_id=?'} ORDER BY date DESC,start DESC LIMIT 200`, ...(all ? [] : [u.id])),
      notes: q('SELECT * FROM notifications WHERE user_id=? ORDER BY id DESC LIMIT 8', u.id),
      users: all ? q('SELECT id,name,email,role FROM users') : [],
      audit: all ? q('SELECT * FROM audit ORDER BY id DESC LIMIT 20') : []
    };
  }
  if (method !== 'POST') fail('Not found.', 404);
  if (path === '/book') return book(u, b);
  if (path === '/logout') { run('DELETE FROM sessions WHERE user_id=?', u.id); return {}; }
  if (path === '/decide') {
    const v = one('SELECT v.*,r.name resource FROM reservations v JOIN resources r ON r.id=resource_id WHERE v.id=?', Number(b.id));
    if (!v) fail('Booking not found.', 404);
    if (b.status === 'cancelled') { if (v.user_id !== u.id) admin(); if (!['pending', 'confirmed'].includes(v.status) || v.date + 'T' + v.start <= now()) fail('This booking can no longer be cancelled.'); }
    else { admin(); if (!['confirmed', 'rejected'].includes(b.status) || v.status !== 'pending') fail('Only pending requests can be decided.'); if (b.status === 'confirmed' && v.date + 'T' + v.start <= now()) fail('This request has expired.'); }
    run('UPDATE reservations SET status=? WHERE id=?', b.status, v.id);
    notify(v.user_id, `${v.resource}, ${v.date} ${v.start}: ${b.status}.`);
    log(u, b.status, `booking ${v.id}, was ${v.status}`);
    return {};
  }
  admin();
  if (path === '/resource') {
    if (b.id) { if (!['active', 'maintenance'].includes(b.status)) fail('Invalid status.'); run('UPDATE resources SET status=? WHERE id=?', b.status, Number(b.id)); }
    else {
      if (!b.name?.trim() || !validTime(b.open) || !validTime(b.close) || b.close <= b.open || !(b.max_hours > 0)) fail('Fill in the name, hours and maximum length.');
      run('INSERT INTO resources(name,category,location,capacity,open,close,max_hours) VALUES(?,?,?,?,?,?,?)', b.name.trim(), String(b.category || 'Other'), String(b.location || ''), Number(b.capacity) || null, b.open, b.close, Number(b.max_hours));
    }
    log(u, 'resource', `${b.id || b.name} ${b.status || 'added'}`);
    return {};
  }
  if (path === '/role') {
    if (!['student', 'faculty'].includes(b.role)) fail('Invalid role.');
    run("UPDATE users SET role=? WHERE id=? AND role!='admin'", b.role, Number(b.id)); log(u, 'role', `user ${b.id} → ${b.role}`); return {};
  }
  fail('Not found.', 404);
}

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (!url.pathname.startsWith('/api/')) { res.setHeader('Content-Type', 'text/html; charset=utf-8'); return res.end(fs.readFileSync(__dirname + '/index.html')); }
  let raw = '';
  req.on('data', c => { raw += c; if (raw.length > 1e4) req.destroy(); });
  req.on('end', () => {
    let code = 200, out;
    try {
      const u = one('SELECT u.* FROM sessions s JOIN users u ON u.id=user_id WHERE token=? AND expires>?', (req.headers.authorization || '').slice(7), Date.now());
      out = api(req.method, url.pathname.slice(4), JSON.parse(raw || '{}') || {}, u, url.searchParams, req.socket.remoteAddress);
    } catch (e) { code = typeof e.code === 'number' ? e.code : 400; out = { error: e.message }; }
    res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(out));
  });
}).listen(process.env.PORT || 3000, () => console.log('ResourceX on http://localhost:' + (process.env.PORT || 3000)));
