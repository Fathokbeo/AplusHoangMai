const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { getDb } = require('../db/database');

// Khóa ký token. Ưu tiên biến môi trường; nếu chưa đặt thì tự sinh 1 khóa ngẫu nhiên và lưu vào DB
// (mỗi bản cài 1 khóa riêng, giữ nguyên qua các lần khởi động lại) — tuyệt đối không dùng khóa mặc
// định ghi sẵn trong mã nguồn, vì mã nguồn công khai thì ai cũng tự ký được token quản trị.
let cachedSecret = null;
function getJwtSecret() {
  if (cachedSecret) return cachedSecret;
  if (process.env.JWT_SECRET) { cachedSecret = process.env.JWT_SECRET; return cachedSecret; }
  const db = getDb();
  const row = db.prepare('SELECT value FROM site_settings WHERE key=?').get('jwt_secret');
  if (row && row.value) { cachedSecret = row.value; return cachedSecret; }
  const generated = crypto.randomBytes(48).toString('hex');
  db.prepare('INSERT OR REPLACE INTO site_settings (key,value) VALUES (?,?)').run('jwt_secret', generated);
  console.warn('⚠️  Chưa đặt JWT_SECRET trong .env — đã tự sinh khóa ngẫu nhiên và lưu vào database.');
  cachedSecret = generated;
  return cachedSecret;
}

// ── Phiên đăng nhập qua cookie ────────────────────────────────────────
// API dùng header Authorization. Nhưng thẻ <img>, <a href>, <video> tải file /uploads thì trình duyệt
// KHÔNG gửi được header đó, nên cần thêm cookie. Cookie chỉ dùng để kiểm tra quyền tải file (GET),
// không dùng cho API, nên không mở đường cho CSRF.
const SESSION_COOKIE = 'mw_session';
const SESSION_MAX_AGE = 7 * 24 * 60 * 60 * 1000; // khớp hạn 7 ngày của token

function readCookie(req, name) {
  const raw = req.headers.cookie;
  if (!raw) return null;
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    try { return decodeURIComponent(part.slice(eq + 1).trim()); } catch { return null; }
  }
  return null;
}

function setSessionCookie(req, res, token) {
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,   // JavaScript không đọc được → mã độc chèn vào trang cũng không lấy được phiên
    sameSite: 'lax',
    secure: req.secure || req.headers['x-forwarded-proto'] === 'https',
    maxAge: SESSION_MAX_AGE,
    path: '/',
  });
}

function clearSessionCookie(res) {
  res.clearCookie(SESSION_COOKIE, { path: '/' });
}

// Giải token → người dùng; null nếu token sai/hết hạn HOẶC tài khoản đã bị khóa, bị xóa, đổi vai trò
// (token sống 7 ngày nên phải hỏi lại DB, không thì khóa tài khoản xong người đó vẫn dùng tiếp được).
function verifyActiveToken(token) {
  let user;
  try { user = jwt.verify(token, getJwtSecret()); } catch { return null; }
  const row = getDb().prepare('SELECT role FROM users WHERE id=? AND active=1').get(user.id);
  return row && row.role === user.role ? user : null;
}

// Lấy người dùng từ header Authorization hoặc cookie phiên; trả về null nếu không hợp lệ.
function userFromRequest(req) {
  const token = req.headers.authorization?.split(' ')[1] || readCookie(req, SESSION_COOKIE);
  return token ? verifyActiveToken(token) : null;
}

// ── Chặn dò mật khẩu ──────────────────────────────────────────────────
// Đếm số lần đăng nhập sai theo TÊN ĐĂNG NHẬP (bảo vệ từng tài khoản) và theo IP (chặn dò hàng loạt).
// Ngưỡng theo IP nới rộng hơn vì cả lớp học có thể dùng chung một đường mạng.
const WINDOW_MS = 15 * 60 * 1000;
const MAX_PER_USER = 8;
const MAX_PER_IP = 40;
const failures = new Map(); // key -> { count, resetAt }

function bucket(key) {
  const now = Date.now();
  const cur = failures.get(key);
  if (!cur || now >= cur.resetAt) {
    const fresh = { count: 0, resetAt: now + WINDOW_MS };
    failures.set(key, fresh);
    return fresh;
  }
  return cur;
}

function pruneFailures() {
  if (failures.size < 5000) return;
  const now = Date.now();
  for (const [k, v] of failures) if (now >= v.resetAt) failures.delete(k);
}

function clientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (fwd) return String(fwd).split(',')[0].trim();
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

// Còn được phép thử đăng nhập không? Trả về số giây phải chờ nếu đang bị khóa tạm.
function loginBlockedFor(req, username) {
  const u = bucket(`u:${String(username || '').toLowerCase()}`);
  const i = bucket(`i:${clientIp(req)}`);
  const hit = u.count >= MAX_PER_USER ? u : i.count >= MAX_PER_IP ? i : null;
  return hit ? Math.ceil((hit.resetAt - Date.now()) / 1000) : 0;
}

function recordLoginFailure(req, username) {
  bucket(`u:${String(username || '').toLowerCase()}`).count++;
  bucket(`i:${clientIp(req)}`).count++;
  pruneFailures();
}

function clearLoginFailures(req, username) {
  failures.delete(`u:${String(username || '').toLowerCase()}`);
  failures.delete(`i:${clientIp(req)}`);
}

// ── Che bí mật trong thông báo lỗi ────────────────────────────────────
// Lỗi từ SDK của Google/Anthropic có thể kèm URL chứa "?key=AIza..." — không được để lọt ra client
// (và cũng không nên nằm trong log, vì log hay được copy đi nơi khác khi nhờ hỗ trợ).
const SECRET_PATTERNS = [
  /AIza[0-9A-Za-z_-]{20,}/g,
  /sk-ant-[0-9A-Za-z_-]{20,}/g,
  /AQ\.[0-9A-Za-z_.-]{20,}/g, // dạng API key Google mới
  /([?&](?:key|api_?key|access_token)=)[^&\s"']+/gi,
];

function redactSecrets(text) {
  let out = String(text == null ? '' : text);
  for (const name of ['GEMINI_API_KEY', 'ANTHROPIC_API_KEY', 'JWT_SECRET']) {
    const val = process.env[name];
    if (val && val.length >= 8) out = out.split(val).join('***');
  }
  if (cachedSecret && cachedSecret.length >= 8) out = out.split(cachedSecret).join('***');
  // Mọi key trong kho key AI (bảng ai_keys + GEMINI_API_KEYS)
  try { require('./aiKeys').allKeys().forEach(({ key }) => { if (key && key.length >= 8) out = out.split(key).join('***'); }); } catch { /* ignore */ }
  out = out.replace(SECRET_PATTERNS[0], '***').replace(SECRET_PATTERNS[1], '***').replace(SECRET_PATTERNS[2], '***');
  return out.replace(SECRET_PATTERNS[3], '$1***');
}

module.exports = {
  getJwtSecret,
  redactSecrets,
  SESSION_COOKIE,
  setSessionCookie,
  clearSessionCookie,
  userFromRequest,
  verifyActiveToken,
  loginBlockedFor,
  recordLoginFailure,
  clearLoginFailures,
};
