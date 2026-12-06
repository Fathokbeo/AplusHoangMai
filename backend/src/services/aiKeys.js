// Kho API key AI (Gemini + Claude): nhiều key cùng lúc, tự xoay vòng khi key/model chạm giới hạn.
// Hãng của key nhận theo tiền tố: "sk-ant-..." là key Claude (Anthropic), còn lại là key Gemini. Key chỉ được ghép
// với model CÙNG hãng (model "claude-..." ↔ key Claude) — admin cứ dán chung vào một ô.
//
// Nguồn key (gộp, bỏ trùng):
//   1) Bảng ai_keys — admin thêm/xoá ở trang "AI chấm bài" (luôn hiển thị dạng che, không trả key đầy đủ).
//   2) Biến môi trường GEMINI_API_KEYS (nhiều key, cách nhau dấu phẩy / xuống dòng) và GEMINI_API_KEY;
//      CLAUDE_API_KEYS / ANTHROPIC_API_KEY cho Claude (chỉ nhận chuỗi đúng dạng "sk-ant-...").
//
// Giới hạn của Google tính theo (project của key × model): hết lượt model A ở key 1 thì key 2 vẫn dùng
// model A được, và key 1 vẫn dùng model B được → ghi "thời điểm dùng lại được" cho TỪNG cặp key × model.
// Trạng thái giữ trong bộ nhớ; riêng "hết lượt trong ngày" được lưu ra file data/ai-key-limits.json để server
// khởi động lại (mỗi lần deploy) không phải thử lại từng key — mỗi lần thử hỏng là gửi cả chục MB ảnh, mất 20–40 giây.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const LIMITS_FILE = path.join(__dirname, '../../data/ai-key-limits.json');
const keyId = (key) => crypto.createHash('sha256').update(String(key)).digest('hex').slice(0, 16); // không lưu key thật
let savedLimits = null; // keyId → { model → { until, reason } }
function loadSaved() {
  if (savedLimits) return savedLimits;
  try { savedLimits = JSON.parse(fs.readFileSync(LIMITS_FILE, 'utf8')) || {}; } catch { savedLimits = {}; }
  return savedLimits;
}
function saveLimit(key, model, until, reason) {
  const all = loadSaved();
  const now = Date.now();
  for (const id of Object.keys(all)) {
    for (const m of Object.keys(all[id])) if (!(all[id][m].until > now)) delete all[id][m];
    if (!Object.keys(all[id]).length) delete all[id];
  }
  (all[keyId(key)] = all[keyId(key)] || {})[model] = { until, reason, perDay: true };
  try { fs.mkdirSync(path.dirname(LIMITS_FILE), { recursive: true }); fs.writeFileSync(LIMITS_FILE, JSON.stringify(all)); } catch { /* không ghi được thì thôi */ }
}

const keyState = new Map(); // key → { bad: { until, reason }, models: Map(model → { until, reason }), calls, lastOk, lastError, batchOffUntil }

function state(key) {
  if (!keyState.has(key)) {
    const models = new Map();
    const saved = loadSaved()[keyId(key)] || {};
    // Chỉ nạp mốc "hết lượt ngày" Google báo rõ (perDay). Mốc cũ đoán theo số lần bị từ chối bỏ qua (05/12/2026:
    // đoán nhầm → khoá cả 4 model flash trên mọi key tới 15h dù chỉ chạm giới hạn/phút)
    for (const [m, v] of Object.entries(saved)) if (v && v.perDay && v.until > Date.now()) models.set(m, v);
    keyState.set(key, { bad: null, models, calls: 0, lastOk: null, lastError: null, batchOffUntil: 0 });
  }
  return keyState.get(key);
}

function splitKeys(text) {
  return String(text || '').split(/[\s,;]+/).map((s) => s.trim()).filter((s) => s.length >= 20);
}

const providerOfKey = (key) => (/^sk-ant-/.test(String(key || '')) ? 'claude' : 'gemini');
const providerOfModel = (model) => (/^claude-/.test(String(model || '')) ? 'claude' : 'gemini');
const matches = (key, model) => providerOfKey(key) === providerOfModel(model);

function mask(key) {
  const k = String(key || '');
  return k.length <= 12 ? '••••' : `${k.slice(0, 6)}••••${k.slice(-4)}`;
}

function dbKeys() {
  try {
    const { getDb } = require('../db/database');
    return getDb().prepare('SELECT id, api_key, label FROM ai_keys WHERE active=1 ORDER BY id').all();
  } catch { return []; }
}

// Tất cả key đang dùng, theo thứ tự ưu tiên (key admin thêm trước, rồi key trong biến môi trường)
function allKeys() {
  const out = [];
  const seen = new Set();
  const add = (key, source, extra = {}) => { if (key && !seen.has(key)) { seen.add(key); out.push({ key, source, provider: providerOfKey(key), ...extra }); } };
  dbKeys().forEach((r) => add(r.api_key, 'db', { id: r.id, label: r.label || '' }));
  splitKeys(process.env.GEMINI_API_KEYS).forEach((k) => add(k, 'env'));
  splitKeys(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY).forEach((k) => add(k, 'env'));
  // Key Claude trong biến môi trường: chỉ lấy chuỗi "sk-ant-..." (ANTHROPIC_API_KEY cũ có thể đang chứa key Gemini)
  splitKeys(`${process.env.CLAUDE_API_KEYS || ''},${process.env.ANTHROPIC_API_KEY || ''}`).filter((k) => providerOfKey(k) === 'claude').forEach((k) => add(k, 'env'));
  return out;
}

// Có key nào của hãng này không ('gemini' | 'claude')
const hasProvider = (provider) => allKeys().some((k) => k.provider === provider);

// Key dùng được cho model này ngay bây giờ (bỏ key hỏng / key đang hết lượt model này)
// Lần lượt xoay vòng điểm bắt đầu: các lượt gọi chạy song song (nhiều nhóm học sinh cùng lúc) được chia
// đều cho các key khác nhau → mỗi key chịu ít token/phút (TPM) và lượt/phút (RPM) hơn.
const rr = new Map();
function keysFor(model, { rotate = true } = {}) {
  const now = Date.now();
  const list = allKeys().map((k) => k.key).filter((key) => {
    if (!matches(key, model)) return false;
    const st = state(key);
    if (st.bad && st.bad.until > now) return false;
    const m = st.models.get(model);
    return !(m && m.until > now);
  });
  if (!rotate || list.length < 2) return list;
  const n = rr.get(model) || 0;
  rr.set(model, n + 1);
  const off = n % list.length;
  return [...list.slice(off), ...list.slice(0, off)];
}

// Thời điểm reset quota NGÀY của Google: nửa đêm giờ Thái Bình Dương (≈ 15h giờ Việt Nam).
function nextPacificMidnight() {
  const now = new Date();
  const pt = new Date(now.toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }));
  const next = new Date(pt);
  next.setHours(24, 0, 30, 0);
  return now.getTime() + (next - pt);
}

// Ghi nhận lỗi giới hạn (429) của 1 cặp key × model. retryDelaySec: thời gian Google gợi ý (nếu có).
function markLimited(key, model, retryDelaySec, message) {
  const daily = /per ?day|PerDay|daily/i.test(String(message || ''));
  let until;
  if (retryDelaySec && retryDelaySec > 0) until = Date.now() + retryDelaySec * 1000 + 1000;
  else until = Date.now() + 65_000;
  // Hết lượt NGÀY: Google vẫn hay kèm "thử lại sau ~30 giây" → trước đây key quay lại sau 30 giây, các nhóm chấm
  // thử đi thử lại (mỗi lần gửi cả chục MB ảnh) mà không sang model khác. Hết lượt ngày → nghỉ tới lúc reset.
  // Không ghi rõ "theo ngày" nhưng cùng key × model bị từ chối ≥3 lần trong 10 phút → coi như hết lượt ngày
  const st0 = state(key);
  st0.hits = st0.hits || new Map();
  const recent = (st0.hits.get(model) || []).filter((t) => Date.now() - t < 10 * 60_000);
  recent.push(Date.now());
  st0.hits.set(model, recent);
  // Google ghi rõ hết lượt NGÀY (PerDay) → nghỉ tới lúc reset (lưu lại qua các lần khởi động lại).
  // Không ghi rõ mà bị từ chối liên tục (≥3 lần / 10 phút) → nghỉ 3 phút rồi thử lại, KHÔNG coi là hết lượt ngày
  // (giới hạn/phút của Google hồi sau ~1 phút; nghỉ 15 phút từng làm cả hàng chờ đứng ~20 phút).
  if (daily) until = Math.max(until, nextPacificMidnight());
  else if (recent.length >= 3) until = Math.max(until, Date.now() + 3 * 60_000);
  const st = state(key);
  const reason = daily ? 'hết lượt trong ngày' : recent.length >= 3 ? 'bị từ chối liên tục — nghỉ 3 phút' : 'chạm giới hạn/phút';
  st.models.set(model, { until, reason });
  if (daily) saveLimit(key, model, until, reason);
  st.lastError = { at: Date.now(), model, message: String(message || '').slice(0, 160) };
}

// Key sai / bị thu hồi / project không bật API → tạm bỏ key 1 giờ, dùng key khác.
// Số lượt gọi ĐANG CHẠY của từng cặp key × model. Mỗi cặp chỉ chạy tối đa GEMINI_INFLIGHT_PER_KEY_MODEL lượt
// (mặc định 1) cùng lúc: nhóm chấm khác thấy cặp đó đang bận thì dùng key khác, hoặc model kế tiếp trên key rảnh,
// thay vì dồn vào cùng 1 key rồi chạm giới hạn/phút và đứng chờ.
const inflight = new Map();
// Claude: giới hạn tính theo tổ chức (lượt/token mỗi phút, cao hơn nhiều free tier Google) → mặc định 4 lượt song song
// mỗi key (CLAUDE_INFLIGHT_PER_KEY); lượt cùng tiền tố cache tự chờ nhau ở claudeClient để đọc cache.
const inflightMax = (key) => (providerOfKey(key) === 'claude'
  ? Math.max(1, Number(process.env.CLAUDE_INFLIGHT_PER_KEY) || 4)
  : Math.max(1, Number(process.env.GEMINI_INFLIGHT_PER_KEY_MODEL) || 1));
const ifKey = (key, model) => `${model}|${key}`;
function busy(key, model) { return (inflight.get(ifKey(key, model)) || 0) >= inflightMax(key); }
function acquire(key, model) { const k = ifKey(key, model); inflight.set(k, (inflight.get(k) || 0) + 1); }
function release(key, model) { const k = ifKey(key, model); const n = (inflight.get(k) || 1) - 1; if (n > 0) inflight.set(k, n); else inflight.delete(k); }

// Key còn dùng được cho model này ngay lúc này không (nhóm chấm khác có thể vừa đánh dấu hết lượt)
function usableNow(key, model) {
  if (!matches(key, model)) return false;
  const now = Date.now();
  const st = state(key);
  if (st.bad && st.bad.until > now) return false;
  const m = st.models.get(model);
  return !(m && m.until > now);
}

// hours: Claude hết credit / chạm hạn mức chi tiêu → nghỉ lâu hơn (nạp tiền xong bấm "Kiểm tra key" là dùng lại)
function markBad(key, message, hours = 1) {
  const st = state(key);
  st.bad = { until: Date.now() + hours * 3600_000, reason: String(message || '').slice(0, 160) };
  st.lastError = { at: Date.now(), model: null, message: st.bad.reason };
}

function markOk(key) {
  const st = state(key);
  st.calls += 1;
  st.lastOk = Date.now();
  st.bad = null;
}

// Batch chỉ chạy được trên key có bật thanh toán → ghi riêng từng key.
function batchKey(model) {
  if (providerOfModel(model) !== 'gemini') return null; // Batch ở đây là của Google
  const now = Date.now();
  return keysFor(model).find((k) => state(k).batchOffUntil <= now) || null;
}
function batchUsable(key) {
  return providerOfKey(key) === 'gemini' && state(key).batchOffUntil <= Date.now();
}
function markBatchOff(key, hours = 6) {
  state(key).batchOffUntil = Date.now() + hours * 3600_000;
}

// Sớm nhất khi nào có (key × model) dùng lại được — để hàng đợi hẹn giờ chấm lại.
function nextAvailableAt(models) {
  const now = Date.now();
  let best = Infinity;
  const keys = allKeys().map((k) => k.key);
  for (const model of models) {
    for (const key of keys) {
      if (!matches(key, model)) continue;
      const st = state(key);
      const t = Math.max(st.bad && st.bad.until > now ? st.bad.until : 0, (st.models.get(model) || {}).until || 0);
      best = Math.min(best, Math.max(t, now));
    }
  }
  return Number.isFinite(best) ? best : now + 15 * 60_000;
}

// Số key dùng được (không hỏng, còn lượt ít nhất 1 model trong danh sách) tính tới thời điểm `at`
function usableKeyCount(models, at = Date.now()) {
  return allKeys().filter(({ key }) => {
    const st = state(key);
    if (st.bad && st.bad.until > at) return false;
    return models.some((m) => matches(key, m) && !((st.models.get(m) || {}).until > at));
  }).length;
}

// Trạng thái cho trang admin (KHÔNG trả key đầy đủ)
function statusList(models) {
  const now = Date.now();
  return allKeys().map((k) => {
    const st = state(k.key);
    return {
      id: k.id || null,
      source: k.source,
      provider: k.provider,
      label: k.label || '',
      masked: mask(k.key),
      calls: st.calls,
      last_ok: st.lastOk,
      bad: st.bad && st.bad.until > now ? st.bad : null,
      batch: st.batchOffUntil > now ? 'off' : 'unknown',
      models: models.filter((m) => matches(k.key, m)).map((m) => {
        const s = st.models.get(m);
        return s && s.until > now ? { model: m, until: s.until, reason: s.reason } : { model: m, until: null, reason: null };
      }),
      last_error: st.lastError,
    };
  });
}

module.exports = { allKeys, hasProvider, providerOfKey, providerOfModel, keysFor, usableNow, busy, acquire, release, markLimited, markBad, markOk, batchKey, batchUsable, markBatchOff, nextAvailableAt, usableKeyCount, statusList, splitKeys, mask };
