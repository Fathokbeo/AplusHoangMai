// Đếm MỌI lượt gọi Gemini (thành công + từng loại lỗi) theo key × model × ngày lượt của Google.
// Google vẫn trừ lượt free tier cả khi lượt gọi lỗi (quá tải, JSON cắt cụt...) → cần biết lượt mất vào đâu.
// Chỉ ĐẾM, không đổi cách gọi / thử lại. Không lưu key thật — chỉ mã băm 16 ký tự (giống aiKeys.keyId).

const crypto = require('crypto');

const OUTCOMES = ['ok', 'quota_day', 'quota_minute', 'overloaded', 'timeout', 'bad_output', 'key_error', 'cancelled', 'other'];

// Cùng cách băm với aiKeys.js để trang admin ghép được với danh sách key
const keyId = (key) => crypto.createHash('sha256').update(String(key)).digest('hex').slice(0, 16);

// Lỗi → loại lượt gọi (thứ tự quan trọng: key lỗi trước, rồi hết lượt, quá tải, quá giờ, kết quả hỏng)
function classify(err) {
  if (!err) return 'ok';
  const msg = String(err.message || err);
  if (err.status === 401 || err.status === 403 || /API_KEY_INVALID|API key not valid|API key expired|PERMISSION_DENIED|SERVICE_DISABLED/i.test(msg)) return 'key_error';
  if (err.status === 429 || /429|quota|RESOURCE_EXHAUSTED/i.test(msg)) return /per ?day|PerDay|daily/i.test(msg) ? 'quota_day' : 'quota_minute';
  if (/503|overloaded|UNAVAILABLE|high demand/i.test(msg)) return 'overloaded';
  if (/timeout|timed out|aborted/i.test(msg)) return 'timeout';
  if (/JSON/i.test(msg)) return 'bad_output';
  return 'other';
}

// Ngày lượt của Google: reset lúc nửa đêm giờ Thái Bình Dương (≈ 15h giờ Việt Nam) → 'YYYY-MM-DD'
const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' });
function quotaDay(t = Date.now()) {
  const p = {};
  dayFmt.formatToParts(new Date(t)).forEach((x) => { p[x.type] = x.value; });
  return `${p.year}-${p.month}-${p.day}`;
}

// DB: mặc định lấy lười từ database.js (test thay bằng _setDb)
let dbOverride = null;
let readyDb = null; // DB đã tạo bảng
let lastPurgeDay = null;
function getDb() {
  return dbOverride || require('../db/database').getDb();
}
function _setDb(db) { dbOverride = db; readyDb = null; lastPurgeDay = null; }

function ensureTable(db) {
  if (readyDb === db) return;
  db.exec(`CREATE TABLE IF NOT EXISTS gemini_calls (
    day TEXT NOT NULL, key_id TEXT NOT NULL, model TEXT NOT NULL, outcome TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, key_id, model, outcome))`);
  readyDb = db;
}

// Ghi 1 lượt gọi. Lỗi DB → bỏ qua (đếm không bao giờ được làm hỏng việc gọi AI)
function record(key, model, outcome, at = Date.now()) {
  if (!OUTCOMES.includes(outcome)) throw new Error(`geminiUsage: outcome không hợp lệ: ${outcome}`);
  try {
    const db = getDb();
    ensureTable(db);
    const day = quotaDay(at);
    db.prepare(`INSERT INTO gemini_calls (day, key_id, model, outcome, n) VALUES (?, ?, ?, ?, 1)
      ON CONFLICT(day, key_id, model, outcome) DO UPDATE SET n = n + 1`).run(day, keyId(key), String(model || '?'), outcome);
    // Lần ghi đầu mỗi ngày lượt: xoá số liệu cũ hơn 30 ngày
    if (lastPurgeDay !== day) {
      lastPurgeDay = day;
      db.prepare('DELETE FROM gemini_calls WHERE day < ?').run(quotaDay(at - 30 * 86400_000));
    }
  } catch { /* bỏ qua */ }
}

const emptyCounts = () => {
  const o = { calls: 0 };
  OUTCOMES.forEach((k) => { o[k] = 0; });
  return o;
};
const add = (o, outcome, n) => { o.calls += n; o[outcome] += n; };

// Thống kê 1 ngày lượt: tổng, theo key (kèm theo model của key), theo model trên mọi key
function stats(day = quotaDay()) {
  const out = { day, total: emptyCounts(), keys: {}, models: {} };
  let rows = [];
  try {
    const db = getDb();
    ensureTable(db);
    rows = db.prepare('SELECT key_id, model, outcome, n FROM gemini_calls WHERE day = ?').all(day);
  } catch { rows = []; }
  for (const r of rows) {
    if (!OUTCOMES.includes(r.outcome)) continue;
    const n = Number(r.n) || 0;
    add(out.total, r.outcome, n);
    const k = out.keys[r.key_id] || (out.keys[r.key_id] = { ...emptyCounts(), models: {} });
    add(k, r.outcome, n);
    add(k.models[r.model] || (k.models[r.model] = emptyCounts()), r.outcome, n);
    add(out.models[r.model] || (out.models[r.model] = emptyCounts()), r.outcome, n);
  }
  return out;
}

module.exports = { OUTCOMES, classify, quotaDay, keyId, record, stats, _setDb };
