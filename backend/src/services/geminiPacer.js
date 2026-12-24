// Tự giãn nhịp gọi Gemini theo từng cặp key × model (cửa sổ trượt 62 giây) để tránh chạm RPM/TPM của Google.

const WINDOW_MS = 62_000; // 60 giây + 2 giây dự phòng lệch đồng hồ
const DEFAULT_RPM = 5;
const DEFAULT_LITE_RPM = 10;
const DEFAULT_TPM = 250_000;
const DEFAULT_GAP_MS = 1500;

const windows = new Map();       // "key|model" -> [{ at, tokens }]
const learned = new Map();       // "key|model" -> { rpm?, tpm? }
const modelNextSlot = new Map(); // model -> timestamp (ms) khe kế tiếp

const slotKey = (key, model) => `${key}|${model}`;
const enabled = () => process.env.GEMINI_PACER !== '0';

function envPos(name, def) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : def;
}

function prune(key, model, now) {
  const k = slotKey(key, model);
  const list = windows.get(k);
  if (!list || !list.length) return [];
  const cutoff = now - WINDOW_MS;
  const kept = list.filter((t) => t.at > cutoff && t.at <= now);
  if (kept.length === list.length) return list;
  if (kept.length) { windows.set(k, kept); return kept; }
  windows.delete(k);
  return [];
}

// Giới hạn RPM/TPM hiện hành cho cặp key × model (ưu tiên số học từ Google 429, sau đó env, rồi mặc định)
function limits(key, model) {
  const isLite = /lite/i.test(String(model || ''));
  const defRpm = isLite ? envPos('GEMINI_LITE_RPM', DEFAULT_LITE_RPM) : envPos('GEMINI_RPM', DEFAULT_RPM);
  const defTpm = envPos('GEMINI_TPM', DEFAULT_TPM);
  const ov = learned.get(slotKey(key, model));
  return {
    rpm: (ov && ov.rpm) || defRpm,
    tpm: (ov && ov.tpm) || defTpm,
  };
}

// Khoảng cách tối thiểu giữa 2 lượt gọi liên tiếp trên cùng một model
function gapMs() {
  if (!enabled()) return 0;
  const raw = process.env.GEMINI_MODEL_GAP_MS;
  if (raw === undefined || raw === '') return DEFAULT_GAP_MS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_GAP_MS;
}

// Số ms phải chờ để thêm lượt này không vượt RPM/TPM; cửa sổ trống hoặc tắt pacer → 0
function waitMs(key, model, tokens = 0, now = Date.now()) {
  if (!enabled()) return 0;
  const list = prune(key, model, now);
  if (!list.length) return 0;

  const { rpm, tpm } = limits(key, model);
  let rpmWait = 0;
  if (list.length + 1 > rpm) {
    const idx = list.length - rpm; // vé cần rơi khỏi cửa sổ
    rpmWait = Math.max(0, list[idx].at + WINDOW_MS - now);
  }

  let tpmWait = 0;
  const est = Math.max(0, Number(tokens) || 0);
  let used = 0;
  for (const t of list) used += t.tokens;
  if (used + est > tpm) {
    let rem = used;
    for (const t of list) {
      rem -= t.tokens;
      tpmWait = Math.max(0, t.at + WINDOW_MS - now);
      if (rem + est <= tpm) break;
    }
  }
  return Math.max(rpmWait, tpmWait);
}

// Ghi nhận 1 lượt bắt đầu gửi, trả về vé để cập nhật lại token thật khi xong
function start(key, model, tokens = 0, now = Date.now()) {
  const k = slotKey(key, model);
  let list = prune(key, model, now);
  if (!windows.has(k)) { list = []; windows.set(k, list); }
  const ticket = { at: now, tokens: Math.max(0, Number(tokens) || 0) };
  list.push(ticket);
  if (list.length > 1 && list[list.length - 2].at > ticket.at) list.sort((a, b) => a.at - b.at);
  return ticket;
}

// Cập nhật lại số token đầu vào thật sau khi Google trả lời
function finish(ticket, actualTokens) {
  if (!ticket || typeof ticket !== 'object') return;
  if (typeof actualTokens === 'number' && Number.isFinite(actualTokens) && actualTokens >= 0) {
    ticket.tokens = actualTokens;
  }
}

// Học giới hạn thật theo phút từ lỗi 429 của Google (err.minuteLimits)
function learn(key, model, err) {
  if (!err || !Array.isArray(err.minuteLimits) || !err.minuteLimits.length) return;
  const k = slotKey(key, model);
  let ov = learned.get(k);
  for (const item of err.minuteLimits) {
    if (!item || (item.kind !== 'rpm' && item.kind !== 'tpm')) continue;
    const v = Number(item.value);
    if (!Number.isFinite(v) || v <= 0) continue;
    if (!ov) { ov = {}; learned.set(k, ov); }
    ov[item.kind] = v;
  }
}

// Ước tính token đầu vào: chữ ≈ 1 token / 3 ký tự; ảnh 1120; PDF 1120 mỗi 150KB (ít nhất 1 trang)
function estimateTokens(parts) {
  if (!Array.isArray(parts) || !parts.length) return 0;
  let total = 0;
  for (const p of parts) {
    if (!p) continue;
    if (typeof p.text === 'string') {
      total += Math.ceil(p.text.length / 3);
    } else if (p.inlineData) {
      const mime = String(p.inlineData.mimeType || '');
      if (/pdf/i.test(mime)) {
        const bytes = Math.floor(String(p.inlineData.data || '').length * 0.75);
        total += Math.max(1, Math.ceil(bytes / 150_000)) * 1120;
      } else {
        total += 1120;
      }
    }
  }
  return total;
}

// Giữ chỗ khe thời gian cho model, trả về số ms phải ngủ để các lượt cùng model cách nhau gapMs()
function nextSlot(model, now = Date.now()) {
  const gap = gapMs();
  if (gap <= 0) return 0;
  const slot = Math.max(now, modelNextSlot.get(model) || 0);
  modelNextSlot.set(model, slot + gap);
  return slot - now;
}

function _reset() {
  windows.clear();
  learned.clear();
  modelNextSlot.clear();
}

module.exports = { limits, gapMs, waitMs, start, finish, learn, estimateTokens, nextSlot, _reset };
