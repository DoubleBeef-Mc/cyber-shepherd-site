// 赛博牧羊人汇总站后端：零依赖 Node 服务
// 静态页 + 用户 API（注册/邮箱验证/登录/找回密码/收藏/评论/投稿/审核），SQLite 存数据。
// 环境变量：PORT（Railway 注入）、DB_PATH（卷路径，如 /data/app.db）、ADMIN_EMAIL（管理员邮箱，可选）
// 邮箱验证：RESEND_API_KEY + MAIL_FROM（如 赛博牧羊人 <noreply@你的域名>）。
// 没配密钥时：非 production 打日志走测试模式并强制验证；production 暂不强制验证
// （2026-12-21 站长决定先不买域名、无验证上线：注册/收藏/评论/投稿照常，评论投稿仍先审，
// 只是密码忘了找不回。以后配好 RESEND_API_KEY + MAIL_FROM，验证自动恢复强制，
// 此前注册的未验证账号届时会被要求补验证才能评论/投稿。）
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync} = require('node:sqlite');

const PORT = process.env.PORT || 3000;
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data.db');
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || '').toLowerCase();
const RESEND_API_KEY = process.env.RESEND_API_KEY || '';
const MAIL_FROM = process.env.MAIL_FROM || '';
const RESEND_API_URL = process.env.RESEND_API_URL || 'https://api.resend.com/emails';
const IS_PROD = process.env.NODE_ENV === 'production';
const MAIL_CONFIGURED =!!(RESEND_API_KEY && MAIL_FROM);
// 生产没配发信 = 验证暂缓，不拦评论/投稿；开发测试模式仍强制，方便测验证流程
const VERIFY_ENFORCED = MAIL_CONFIGURED || !IS_PROD;
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true});
const db = new DatabaseSync(DB_PATH);
db.exec(`
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, email TEXT UNIQUE NOT NULL, pass TEXT NOT NULL, created INTEGER NOT NULL, verified INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS sessions(token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS favorites(user_id INTEGER NOT NULL, entry_id TEXT NOT NULL, created INTEGER NOT NULL, PRIMARY KEY(user_id, entry_id));
CREATE TABLE IF NOT EXISTS comments(id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, entry_id TEXT NOT NULL, body TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS submissions(id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, title TEXT NOT NULL, url TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'pending', created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS email_codes(id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, purpose TEXT NOT NULL, code_hash TEXT NOT NULL, expires INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, used INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL);
`);
// 旧库迁移：users 没有 verified 列时补上；迁移前已存在的账号视为已验证（不追溯锁人）
const userCols = db.prepare("PRAGMA table_info(users)").all().map(c => c.name);
if (!userCols.includes('verified')) {
db.exec('ALTER TABLE users ADD COLUMN verified INTEGER NOT NULL DEFAULT 0');
db.exec('UPDATE users SET verified=1');
}

const ENTRY_RE = /^e\d{1,3}$/;
const now = () => Date.now();
const CODE_TTL = 15 * 6e4; // 验证码 15 分钟过期
const CODE_MAX_ATTEMPTS = 5; // 输错 5 次作废
const RESEND_COOLDOWN = 6e4; // 重发间隔 60 秒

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
const row = db.prepare('SELECT u.id,u.email,u.verified FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires>?').get(th, now());
return row || null;
}
const isAdmin = u =>!!u && ADMIN_EMAIL && u.email === ADMIN_EMAIL;
const isVerified = u =>!!u && (u.verified === 1 || isAdmin(u));
const canPost = u => isVerified(u) || !VERIFY_ENFORCED;

// ---- 发信（Resend）----
async function sendMail(to, subject, text) {
if (!MAIL_CONFIGURED) {
if (IS_PROD) return { sent: false, configured: false};
console.log('[mail-dev] to=' + to + ' subject=' + subject + '\n' + text);
return { sent: false, configured: false, dev: true};
}
try {
const r = await fetch(RESEND_API_URL, {
method: 'POST',
headers: { 'Authorization': 'Bearer ' + RESEND_API_KEY, 'Content-Type': 'application/json'},
body: JSON.stringify({ from: MAIL_FROM, to: [to], subject, text}),
signal: AbortSignal.timeout(10000),
});
if (!r.ok) { console.error('[mail] resend status ' + r.status); return { sent: false, configured: true};}
return { sent: true, configured: true};
} catch (e) {
console.error('[mail] send failed: ' + e.message);
return { sent: false, configured: true};
}
}

// ---- 邮箱验证码（6 位，哈希存储）----
function issueCode(user, purpose) {
// 新码发出即作废同用途旧码
db.prepare('UPDATE email_codes SET used=1 WHERE user_id=? AND purpose=? AND used=0').run(user.id, purpose);
const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
db.prepare('INSERT INTO email_codes(user_id,purpose,code_hash,expires,created) VALUES(?,?,?,?,?)')
.run(user.id, purpose, hashPass(code), now() + CODE_TTL, now());
return code;
}
async function mailCode(user, purpose) {
const code = issueCode(user, purpose);
const what = purpose === 'verify'? '验证邮箱': '找回密码';
const text = '你的赛博牧羊人' + what + '验证码是：' + code + '\n15 分钟内有效。不是你本人操作就忽略这封。';
return sendMail(user.email, '' + what + '验证码 ' + code, text);
}
// 返回 {ok:true} 或 {ok:false,error}
function checkCode(userId, purpose, code) {
const row = db.prepare('SELECT * FROM email_codes WHERE user_id=? AND purpose=? AND used=0 ORDER BY id DESC LIMIT 1').get(userId, purpose);
if (!row) return { ok: false, error: '没有可用的验证码，先点重发'};
if (row.expires <= now()) { db.prepare('UPDATE email_codes SET used=1 WHERE id=?').run(row.id); return { ok: false, error: '验证码过期了，点重发'};}
if (row.attempts >= CODE_MAX_ATTEMPTS) { db.prepare('UPDATE email_codes SET used=1 WHERE id=?').run(row.id); return { ok: false, error: '输错太多次，验证码已作废，点重发'};}
if (!/^\d{6}$/.test(String(code || '')) ||!verifyPass(String(code), row.code_hash)) {
db.prepare('UPDATE email_codes SET attempts=attempts+1 WHERE id=?').run(row.id);
return { ok: false, error: '验证码不对'};
}
db.prepare('UPDATE email_codes SET used=1 WHERE id=?').run(row.id);
return { ok: true};
}
function lastCodeAt(userId, purpose) {
const row = db.prepare('SELECT MAX(created) AS t FROM email_codes WHERE user_id=? AND purpose=?').get(userId, purpose);
return row && row.t? row.t: 0;
}

// ---- 简单算术验证码（防垃圾注册/投稿/找回），答案存服务端内存 ----
const captchas = new Map();
function newCaptcha() {
const a = 2 + Math.floor(Math.random() * 8), b = 2 + Math.floor(Math.random() * 8);
const id = crypto.randomBytes(8).toString('hex');
captchas.set(id, { ans: a + b, exp: now() + 10 * 6e4});
return { id, q: a + ' + ' + b + ' =?'};
}
function checkCaptcha(id, ans) {
const c = captchas.get(id);
if (!c) return false;
captchas.delete(id);
return c.exp > now() && Number(ans) === c.ans;
}

function send(res, code, obj, headers) {
const body = JSON.stringify(obj);
res.writeHead(code, Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store'}, headers || {}));
res.end(body);
}
function readBody(req) {
return new Promise((resolve, reject) => {
let data = '', size = 0;
req.on('data', c => { size += c.length; if (size > 32768) { reject(new Error('too large')); req.destroy();} data += c;});
req.on('end', () => { try { resolve(data? JSON.parse(data): {});} catch { reject(new Error('bad json'));}});
req.on('error', reject);
});
}
const cookieFor = token => `sid=${token}; HttpOnly; Path=/; Max-Age=${30 * 86400}; SameSite=Lax` + (IS_PROD? '; Secure': '');
const MAIL_NOT_CONFIGURED_MSG = '邮箱验证还没配置好（站长未配发信），暂时收不到验证码';

const indexHtml = () => fs.readFileSync(path.join(__dirname, 'index.html'));

const server = http.createServer(async (req, res) => {
const url = new URL(req.url, 'http://x');
const p = url.pathname;
const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
try {
if (p === '/' || p === '/index.html') {
res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8'});
return res.end(indexHtml());
}
if (p === '/healthz') return send(res, 200, { ok: true, mailConfigured: MAIL_CONFIGURED, verifyEnforced: VERIFY_ENFORCED});
if (!p.startsWith('/api/')) return send(res, 404, { error: 'not found'});

if (p === '/api/captcha' && req.method === 'GET') return send(res, 200, newCaptcha());

if (p === '/api/register' && req.method === 'POST') {
if (!rateLimit('reg:' + ip, 5, 36e5)) return send(res, 429, { error: '注册太频繁，稍后再试'});
const b = await readBody(req);
const email = String(b.email || '').trim().toLowerCase();
if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return send(res, 400, { error: '邮箱格式不对'});
if (String(b.password || '').length < 8) return send(res, 400, { error: '密码至少 8 位'});
if (!checkCaptcha(b.captchaId, b.captchaAns)) return send(res, 400, { error: '验证码不对，换一题再试'});
if (db.prepare('SELECT id FROM users WHERE email=?').get(email)) return send(res, 409, { error: '这个邮箱已注册，直接登录'});
const info = db.prepare('INSERT INTO users(email,pass,created,verified) VALUES(?,?,?,0)').run(email, hashPass(b.password), now());
const user = { id: Number(info.lastInsertRowid), email, verified: 0};
const mail = VERIFY_ENFORCED ? await mailCode(user, 'verify') : { sent: false, configured: false };
const token = makeSession(user.id);
return send(res, 201, {
email, admin: isAdmin(user), verified: isVerified(user),
mailConfigured: MAIL_CONFIGURED, verifyEnforced: VERIFY_ENFORCED, mailSent: mail.sent,
warning: !VERIFY_ENFORCED? '注册成功。邮箱验证暂未开启，评论和投稿照常（先审后显）；密码忘了暂时找不回，记好密码。': (MAIL_CONFIGURED? (mail.sent? null: '验证邮件没发出去，稍后点重发'): '测试模式：验证码打在服务端日志里'),
}, { 'Set-Cookie': cookieFor(token)});
}

if (p === '/api/login' && req.method === 'POST') {
if (!rateLimit('login:' + ip, 20, 36e5)) return send(res, 429, { error: '尝试太多次，稍后再试'});
const b = await readBody(req);
const email = String(b.email || '').trim().toLowerCase();
const u = db.prepare('SELECT * FROM users WHERE email=?').get(email);
if (!u ||!verifyPass(String(b.password || ''), u.pass)) return send(res, 401, { error: '邮箱或密码不对'});
const token = makeSession(u.id);
return send(res, 200, { email, admin: isAdmin(u), verified: isVerified(u), mailConfigured: MAIL_CONFIGURED, verifyEnforced: VERIFY_ENFORCED}, { 'Set-Cookie': cookieFor(token)});
}

if (p === '/api/logout' && req.method === 'POST') {
const m = (req.headers.cookie || '').match(/(?:^|;\s*)sid=([a-f0-9]{64})/);
if (m) db.prepare('DELETE FROM sessions WHERE token_hash=?').run(crypto.createHash('sha256').update(m[1]).digest('hex'));
return send(res, 200, { ok: true}, { 'Set-Cookie': 'sid=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax'});
}

// 忘记密码：发重置码。无论邮箱存不存在都回同样的话（防枚举），未配置发信时除外（不泄露账号信息）
if (p === '/api/password/forgot' && req.method === 'POST') {
if (!rateLimit('forgot:' + ip, 5, 36e5)) return send(res, 429, { error: '太频繁，稍后再试'});
const b = await readBody(req);
if (!checkCaptcha(b.captchaId, b.captchaAns)) return send(res, 400, { error: '验证码不对，换一题再试'});
if (IS_PROD &&!MAIL_CONFIGURED) return send(res, 503, { error: MAIL_NOT_CONFIGURED_MSG + '，密码暂时找不回'});
const email = String(b.email || '').trim().toLowerCase();
const u = db.prepare('SELECT * FROM users WHERE email=?').get(email);
if (u && now() - lastCodeAt(u.id, 'reset') >= RESEND_COOLDOWN && rateLimit('reset:' + u.id, 5, 36e5)) {
await mailCode(u, 'reset');
}
return send(res, 200, { ok: true, message: '如果这个邮箱注册过，重置验证码已发到邮箱，15 分钟内有效'});
}

if (p === '/api/password/reset' && req.method === 'POST') {
if (!rateLimit('resettry:' + ip, 10, 36e5)) return send(res, 429, { error: '尝试太多次，稍后再试'});
const b = await readBody(req);
const email = String(b.email || '').trim().toLowerCase();
if (String(b.newPassword || '').length < 8) return send(res, 400, { error: '新密码至少 8 位'});
const u = db.prepare('SELECT * FROM users WHERE email=?').get(email);
if (!u) return send(res, 400, { error: '验证码不对或已过期'});
const chk = checkCode(u.id, 'reset', b.code);
if (!chk.ok) return send(res, 400, { error: chk.error});
// 能收到重置码 = 邮箱是本人的，顺带完成邮箱验证；旧会话全部失效
db.prepare('UPDATE users SET pass=?, verified=1 WHERE id=?').run(hashPass(b.newPassword), u.id);
db.prepare('DELETE FROM sessions WHERE user_id=?').run(u.id);
const token = makeSession(u.id);
return send(res, 200, { email, admin: isAdmin(u), verified: true}, { 'Set-Cookie': cookieFor(token)});
}

if (p === '/api/me' && req.method === 'GET') {
const u = sessionUser(req);
if (!u) return send(res, 200, { user: null, mailConfigured: MAIL_CONFIGURED, verifyEnforced: VERIFY_ENFORCED});
const favs = db.prepare('SELECT entry_id FROM favorites WHERE user_id=?').all(u.id).map(r => r.entry_id);
return send(res, 200, { user: { email: u.email, admin: isAdmin(u), verified: isVerified(u)}, favorites: favs, mailConfigured: MAIL_CONFIGURED, verifyEnforced: VERIFY_ENFORCED});
}

// 评论公开读（只显示已审核）
if (p === '/api/comments' && req.method === 'GET') {
const entry = url.searchParams.get('entry') || '';
if (!ENTRY_RE.test(entry)) return send(res, 400, { error: '条目不对'});
const rows = db.prepare(`SELECT c.id,c.body,c.created,substr(u.email,1,instr(u.email,'@')-1) AS name
FROM comments c JOIN users u ON u.id=c.user_id WHERE c.entry_id=? AND c.status='approved' ORDER BY c.created`).all(entry);
return send(res, 200, { comments: rows});
}

const u = sessionUser(req);
if (!u) return send(res, 401, { error: '先登录'});

if (p === '/api/verify' && req.method === 'POST') {
if (isVerified(u)) return send(res, 200, { verified: true});
if (!rateLimit('verifytry:' + u.id, 10, 36e5)) return send(res, 429, { error: '尝试太多次，稍后再试'});
const b = await readBody(req);
const chk = checkCode(u.id, 'verify', b.code);
if (!chk.ok) return send(res, 400, { error: chk.error});
db.prepare('UPDATE users SET verified=1 WHERE id=?').run(u.id);
return send(res, 200, { verified: true});
}

if (p === '/api/verify/resend' && req.method === 'POST') {
if (isVerified(u)) return send(res, 200, { verified: true});
if (IS_PROD &&!MAIL_CONFIGURED) return send(res, 503, { error: MAIL_NOT_CONFIGURED_MSG});
const wait = RESEND_COOLDOWN - (now() - lastCodeAt(u.id, 'verify'));
if (wait > 0) return send(res, 429, { error: '发得太勤，' + Math.ceil(wait / 1000) + ' 秒后再点重发'});
if (!rateLimit('resend:' + u.id, 5, 36e5)) return send(res, 429, { error: '重发太多次，一小时后再试'});
const mail = await mailCode(u, 'verify');
if (MAIL_CONFIGURED &&!mail.sent) return send(res, 502, { error: '验证邮件没发出去，稍后再试'});
return send(res, 200, { ok: true, mailSent: mail.sent});
}

// 收藏放行未验证：私人行为，不产生公开内容和审核负担，拦它只增加流失
if (p === '/api/favorites' && req.method === 'POST') {
const b = await readBody(req);
if (!ENTRY_RE.test(String(b.entry || ''))) return send(res, 400, { error: '条目不对'});
const exists = db.prepare('SELECT 1 FROM favorites WHERE user_id=? AND entry_id=?').get(u.id, b.entry);
if (exists) { db.prepare('DELETE FROM favorites WHERE user_id=? AND entry_id=?').run(u.id, b.entry); return send(res, 200, { favorited: false});}
db.prepare('INSERT INTO favorites VALUES(?,?,?)').run(u.id, b.entry, now());
return send(res, 200, { favorited: true});
}

// 评论/投稿拦未验证（验证强制时）：产生公开或待审内容，是垃圾账号的主要入口；验证暂缓时放行，仍先审
const unverifiedBlock = () => send(res, 403, { error: '先验证邮箱才能评论和投稿，验证码在注册邮箱里，页面上方可以填', code: 'unverified'});

if (p === '/api/comments' && req.method === 'POST') {
if (!canPost(u)) return unverifiedBlock();
if (!rateLimit('comment:' + u.id, 10, 36e5)) return send(res, 429, { error: '评论太频繁，稍后再试'});
const b = await readBody(req);
const body = String(b.body || '').trim();
if (!ENTRY_RE.test(String(b.entry || ''))) return send(res, 400, { error: '条目不对'});
if (!body || body.length > 500) return send(res, 400, { error: '评论 1-500 字'});
const status = isAdmin(u)? 'approved': 'pending';
db.prepare('INSERT INTO comments(user_id,entry_id,body,status,created) VALUES(?,?,?,?,?)').run(u.id, b.entry, body, status, now());
return send(res, 201, { status});
}

if (p === '/api/comments' && req.method === 'DELETE') {
const b = await readBody(req);
const c = db.prepare('SELECT * FROM comments WHERE id=?').get(Number(b.id));
if (!c || (c.user_id!== u.id &&!isAdmin(u))) return send(res, 404, { error: '评论不存在'});
db.prepare('DELETE FROM comments WHERE id=?').run(c.id);
return send(res, 200, { ok: true});
}

if (p === '/api/submissions' && req.method === 'POST') {
if (!canPost(u)) return unverifiedBlock();
if (!rateLimit('submit:' + u.id, 5, 864e5)) return send(res, 429, { error: '今天投稿够多了，明天再来'});
const b = await readBody(req);
const title = String(b.title || '').trim(), link = String(b.url || '').trim(), note = String(b.note || '').trim();
if (!title || title.length > 100) return send(res, 400, { error: '标题 1-100 字'});
if (!/^https?:\/\/[^\s]+$/.test(link) || link.length > 500) return send(res, 400, { error: '链接要以 http 开头'});
if (note.length > 500) return send(res, 400, { error: '说明最多 500 字'});
if (!checkCaptcha(b.captchaId, b.captchaAns)) return send(res, 400, { error: '验证码不对，换一题再试'});
db.prepare('INSERT INTO submissions(user_id,title,url,note,created) VALUES(?,?,?,?,?)').run(u.id, title, link, note, now());
return send(res, 201, { status: 'pending'});
}

if (p === '/api/my' && req.method === 'GET') {
const comments = db.prepare('SELECT id,entry_id,body,status,created FROM comments WHERE user_id=? ORDER BY created DESC LIMIT 50').all(u.id);
const submissions = db.prepare('SELECT id,title,url,note,status,created FROM submissions WHERE user_id=? ORDER BY created DESC LIMIT 50').all(u.id);
return send(res, 200, { comments, submissions});
}

// 管理员审核
if (p.startsWith('/api/admin/')) {
if (!isAdmin(u)) return send(res, 403, { error: '不是管理员'});
if (p === '/api/admin/pending' && req.method === 'GET') {
const comments = db.prepare(`SELECT c.id,c.entry_id,c.body,c.created,u.email FROM comments c JOIN users u ON u.id=c.user_id WHERE c.status='pending' ORDER BY c.created`).all();
const submissions = db.prepare(`SELECT s.id,s.title,s.url,s.note,s.created,u.email FROM submissions s JOIN users u ON u.id=s.user_id WHERE s.status='pending' ORDER BY s.created`).all();
return send(res, 200, { comments, submissions});
}
if (p === '/api/admin/review' && req.method === 'POST') {
const b = await readBody(req);
const table = b.kind === 'comment'? 'comments': b.kind === 'submission'? 'submissions': null;
if (!table || !['approved', 'rejected'].includes(b.decision)) return send(res, 400, { error: '参数不对'});
db.prepare(`UPDATE ${table} SET status=? WHERE id=?`).run(b.decision, Number(b.id));
return send(res, 200, { ok: true});
}
}

return send(res, 404, { error: 'not found'});
} catch (e) {
return send(res, 400, { error: '请求有问题'});
}
});
server.listen(PORT, () => console.log('listening on ' + PORT + ', db ' + DB_PATH + ', mail ' + (MAIL_CONFIGURED? 'resend': (IS_PROD? 'NOT CONFIGURED': 'dev-log'))));
