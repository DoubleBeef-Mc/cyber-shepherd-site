// 赛博牧羊人汇总站后端：零依赖 Node 服务
// 静态页 + 用户 API（注册/登录/收藏/评论/投稿/审核），SQLite 存数据。
// 环境变量：PORT（Railway 注入）、DB_PATH（卷路径，如 /data/app.db）、ADMIN_EMAIL（管理员邮箱，可选）
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = process.env.PORT || 3000;
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data.db');
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || '').toLowerCase();
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new DatabaseSync(DB_PATH);
db.exec(`
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, email TEXT UNIQUE NOT NULL, pass TEXT NOT NULL, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS favorites(user_id INTEGER NOT NULL, entry_id TEXT NOT NULL, created INTEGER NOT NULL, PRIMARY KEY(user_id, entry_id));
CREATE TABLE IF NOT EXISTS comments(id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, entry_id TEXT NOT NULL, body TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS submissions(id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, title TEXT NOT NULL, url TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'pending', created INTEGER NOT NULL);
`);

const ENTRY_RE = /^e\d{1,3}$/;
const now = () => Date.now();

// ---- 频率限制（内存，单实例够用）----
const hits = new Map();
function rateLimit(key, max, windowMs) {
  const t = now(), arr = (hits.get(key) || []).filter(x => t - x < windowMs);
  if (arr.length >= max) return false;
  arr.push(t); hits.set(key, arr); return true;
}

// ---- 密码与会话 ----
function hashPass(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(pw, salt, 64).toString('hex');
  return salt + ':' + hash;
}
function verifyPass(pw, stored) {
  const [salt, hash] = stored.split(':');
  const calc = crypto.scryptSync(pw, salt, 64);
  return crypto.timingSafeEqual(calc, Buffer.from(hash, 'hex'));
}
function makeSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const th = crypto.createHash('sha256').update(token).digest('hex');
  db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(th, userId, now() + 30 * 864e5);
  return token;
}
function sessionUser(req) {
  const m = (req.headers.cookie || '').match(/(?:^|;\s*)sid=([a-f0-9]{64})/);
  if (!m) return null;
  const th = crypto.createHash('sha256').update(m[1]).digest('hex');
  const row = db.prepare('SELECT u.id,u.email FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires>?').get(th, now());
  return row || null;
}
const isAdmin = u => !!u && ADMIN_EMAIL && u.email === ADMIN_EMAIL;

// ---- 简单算术验证码（防垃圾注册/投稿），答案存服务端内存 ----
const captchas = new Map();
function newCaptcha() {
  const a = 2 + Math.floor(Math.random() * 8), b = 2 + Math.floor(Math.random() * 8);
  const id = crypto.randomBytes(8).toString('hex');
  captchas.set(id, { ans: a + b, exp: now() + 10 * 6e4 });
  return { id, q: a + ' + ' + b + ' = ?' };
}
function checkCaptcha(id, ans) {
  const c = captchas.get(id);
  if (!c) return false;
  captchas.delete(id);
  return c.exp > now() && Number(ans) === c.ans;
}

function send(res, code, obj, headers) {
  const body = JSON.stringify(obj);
  res.writeHead(code, Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, headers || {}));
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '', size = 0;
    req.on('data', c => { size += c.length; if (size > 32768) { reject(new Error('too large')); req.destroy(); } data += c; });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new Error('bad json')); } });
    req.on('error', reject);
  });
}
const cookieFor = token => `sid=${token}; HttpOnly; Path=/; Max-Age=${30 * 86400}; SameSite=Lax` + (process.env.NODE_ENV === 'production' ? '; Secure' : '');

const indexHtml = () => fs.readFileSync(path.join(__dirname, 'index.html'));

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  try {
    if (p === '/' || p === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(indexHtml());
    }
    if (p === '/healthz') return send(res, 200, { ok: true });
    if (!p.startsWith('/api/')) return send(res, 404, { error: 'not found' });

    if (p === '/api/captcha' && req.method === 'GET') return send(res, 200, newCaptcha());

    if (p === '/api/register' && req.method === 'POST') {
      if (!rateLimit('reg:' + ip, 5, 36e5)) return send(res, 429, { error: '注册太频繁，稍后再试' });
      const b = await readBody(req);
      const email = String(b.email || '').trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return send(res, 400, { error: '邮箱格式不对' });
      if (String(b.password || '').length < 8) return send(res, 400, { error: '密码至少 8 位' });
      if (!checkCaptcha(b.captchaId, b.captchaAns)) return send(res, 400, { error: '验证码不对，换一题再试' });
      if (db.prepare('SELECT id FROM users WHERE email=?').get(email)) return send(res, 409, { error: '这个邮箱已注册，直接登录' });
      const info = db.prepare('INSERT INTO users(email,pass,created) VALUES(?,?,?)').run(email, hashPass(b.password), now());
      const token = makeSession(Number(info.lastInsertRowid));
      return send(res, 201, { email, admin: isAdmin({ email }) }, { 'Set-Cookie': cookieFor(token) });
    }

    if (p === '/api/login' && req.method === 'POST') {
      if (!rateLimit('login:' + ip, 20, 36e5)) return send(res, 429, { error: '尝试太多次，稍后再试' });
      const b = await readBody(req);
      const email = String(b.email || '').trim().toLowerCase();
      const u = db.prepare('SELECT * FROM users WHERE email=?').get(email);
      if (!u || !verifyPass(String(b.password || ''), u.pass)) return send(res, 401, { error: '邮箱或密码不对' });
      const token = makeSession(u.id);
      return send(res, 200, { email, admin: isAdmin(u) }, { 'Set-Cookie': cookieFor(token) });
    }

    if (p === '/api/logout' && req.method === 'POST') {
      const m = (req.headers.cookie || '').match(/(?:^|;\s*)sid=([a-f0-9]{64})/);
      if (m) db.prepare('DELETE FROM sessions WHERE token_hash=?').run(crypto.createHash('sha256').update(m[1]).digest('hex'));
      return send(res, 200, { ok: true }, { 'Set-Cookie': 'sid=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax' });
    }

    if (p === '/api/me' && req.method === 'GET') {
      const u = sessionUser(req);
      if (!u) return send(res, 200, { user: null });
      const favs = db.prepare('SELECT entry_id FROM favorites WHERE user_id=?').all(u.id).map(r => r.entry_id);
      return send(res, 200, { user: { email: u.email, admin: isAdmin(u) }, favorites: favs });
    }

    // 评论公开读（只显示已审核）
    if (p === '/api/comments' && req.method === 'GET') {
      const entry = url.searchParams.get('entry') || '';
      if (!ENTRY_RE.test(entry)) return send(res, 400, { error: '条目不对' });
      const rows = db.prepare(`SELECT c.id,c.body,c.created,substr(u.email,1,instr(u.email,'@')-1) AS name
        FROM comments c JOIN users u ON u.id=c.user_id WHERE c.entry_id=? AND c.status='approved' ORDER BY c.created`).all(entry);
      return send(res, 200, { comments: rows });
    }

    const u = sessionUser(req);
    if (!u) return send(res, 401, { error: '先登录' });

    if (p === '/api/favorites' && req.method === 'POST') {
      const b = await readBody(req);
      if (!ENTRY_RE.test(String(b.entry || ''))) return send(res, 400, { error: '条目不对' });
      const exists = db.prepare('SELECT 1 FROM favorites WHERE user_id=? AND entry_id=?').get(u.id, b.entry);
      if (exists) { db.prepare('DELETE FROM favorites WHERE user_id=? AND entry_id=?').run(u.id, b.entry); return send(res, 200, { favorited: false }); }
      db.prepare('INSERT INTO favorites VALUES(?,?,?)').run(u.id, b.entry, now());
      return send(res, 200, { favorited: true });
    }

    if (p === '/api/comments' && req.method === 'POST') {
      if (!rateLimit('comment:' + u.id, 10, 36e5)) return send(res, 429, { error: '评论太频繁，稍后再试' });
      const b = await readBody(req);
      const body = String(b.body || '').trim();
      if (!ENTRY_RE.test(String(b.entry || ''))) return send(res, 400, { error: '条目不对' });
      if (!body || body.length > 500) return send(res, 400, { error: '评论 1-500 字' });
      const status = isAdmin(u) ? 'approved' : 'pending';
      db.prepare('INSERT INTO comments(user_id,entry_id,body,status,created) VALUES(?,?,?,?,?)').run(u.id, b.entry, body, status, now());
      return send(res, 201, { status });
    }

    if (p === '/api/comments' && req.method === 'DELETE') {
      const b = await readBody(req);
      const c = db.prepare('SELECT * FROM comments WHERE id=?').get(Number(b.id));
      if (!c || (c.user_id !== u.id && !isAdmin(u))) return send(res, 404, { error: '评论不存在' });
      db.prepare('DELETE FROM comments WHERE id=?').run(c.id);
      return send(res, 200, { ok: true });
    }

    if (p === '/api/submissions' && req.method === 'POST') {
      if (!rateLimit('submit:' + u.id, 5, 864e5)) return send(res, 429, { error: '今天投稿够多了，明天再来' });
      const b = await readBody(req);
      const title = String(b.title || '').trim(), link = String(b.url || '').trim(), note = String(b.note || '').trim();
      if (!title || title.length > 100) return send(res, 400, { error: '标题 1-100 字' });
      if (!/^https?:\/\/[^\s]+$/.test(link) || link.length > 500) return send(res, 400, { error: '链接要以 http 开头' });
      if (note.length > 500) return send(res, 400, { error: '说明最多 500 字' });
      if (!checkCaptcha(b.captchaId, b.captchaAns)) return send(res, 400, { error: '验证码不对，换一题再试' });
      db.prepare('INSERT INTO submissions(user_id,title,url,note,created) VALUES(?,?,?,?,?)').run(u.id, title, link, note, now());
      return send(res, 201, { status: 'pending' });
    }

    if (p === '/api/my' && req.method === 'GET') {
      const comments = db.prepare('SELECT id,entry_id,body,status,created FROM comments WHERE user_id=? ORDER BY created DESC LIMIT 50').all(u.id);
      const submissions = db.prepare('SELECT id,title,url,note,status,created FROM submissions WHERE user_id=? ORDER BY created DESC LIMIT 50').all(u.id);
      return send(res, 200, { comments, submissions });
    }

    // 管理员审核
    if (p.startsWith('/api/admin/')) {
      if (!isAdmin(u)) return send(res, 403, { error: '不是管理员' });
      if (p === '/api/admin/pending' && req.method === 'GET') {
        const comments = db.prepare(`SELECT c.id,c.entry_id,c.body,c.created,u.email FROM comments c JOIN users u ON u.id=c.user_id WHERE c.status='pending' ORDER BY c.created`).all();
        const submissions = db.prepare(`SELECT s.id,s.title,s.url,s.note,s.created,u.email FROM submissions s JOIN users u ON u.id=s.user_id WHERE s.status='pending' ORDER BY s.created`).all();
        return send(res, 200, { comments, submissions });
      }
      if (p === '/api/admin/review' && req.method === 'POST') {
        const b = await readBody(req);
        const table = b.kind === 'comment' ? 'comments' : b.kind === 'submission' ? 'submissions' : null;
        if (!table || !['approved', 'rejected'].includes(b.decision)) return send(res, 400, { error: '参数不对' });
        db.prepare(`UPDATE ${table} SET status=? WHERE id=?`).run(b.decision, Number(b.id));
        return send(res, 200, { ok: true });
      }
    }

    return send(res, 404, { error: 'not found' });
  } catch (e) {
    return send(res, 400, { error: '请求有问题' });
  }
});
server.listen(PORT, () => console.log('listening on ' + PORT + ', db ' + DB_PATH));
