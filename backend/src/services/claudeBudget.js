// Theo dõi tiền Claude đã tiêu + trần chi tiêu mỗi ngày.
//
// - Mỗi lượt gọi Claude thành công ghi vào bảng claude_spend (theo NGÀY giờ Việt Nam): tiền ước tính theo bảng giá,
//   số lượt, token vào / ra / đọc cache / ghi cache. Đây là ƯỚC TÍNH — số chính xác xem ở console.anthropic.com.
// - Cài đặt (site_settings 'claude_budget', admin chỉnh ở trang AI chấm bài):
//     mode 'monthly' : trần mỗi ngày = tổng credit ÷ 30 (mặc định khi đã nhập tổng credit)
//     mode 'daily'   : tự đặt trần mỗi ngày (daily_usd)
//     mode 'off'     : không giới hạn
//   total_usd + start_day (ngày nạp) để tính "đã tiêu từ lúc nạp / còn lại".
//   Chưa cài gì → dùng biến môi trường CLAUDE_DAILY_BUDGET_USD (nếu có).
// - Chạm trần → Claude tạm nghỉ tới 0h hôm sau (aiGrading.claudeModels bỏ Claude khỏi danh sách; hàng chờ đợi Gemini).
//   Các lượt đang chạy dở vẫn được tính nên có thể vượt trần một chút (vài lượt).

const SETTING_KEY = 'claude_budget';
const vnDay = (t = Date.now()) => new Date(t + 7 * 3600_000).toISOString().slice(0, 10);
const nextVnMidnight = () => Date.parse(`${vnDay()}T00:00:00+07:00`) + 86_400_000;
const round4 = (n) => Math.round((Number(n) || 0) * 10000) / 10000;

let tableReady = false;
function db() {
  const d = require('../db/database').getDb();
  if (!tableReady) {
    d.exec(`CREATE TABLE IF NOT EXISTS claude_spend (
      day TEXT PRIMARY KEY,
      usd REAL DEFAULT 0,
      calls INTEGER DEFAULT 0,
      input_tokens INTEGER DEFAULT 0,
      output_tokens INTEGER DEFAULT 0,
      cache_read_tokens INTEGER DEFAULT 0,
      cache_write_tokens INTEGER DEFAULT 0
    )`);
    tableReady = true;
  }
  return d;
}

// Không có DB (test, script lẻ) → giữ trong bộ nhớ để vẫn chặn trần được
const memory = new Map(); // day → { usd, calls }

function recordSpend(usage = {}) {
  const usd = Number(usage.costUsd) || 0;
  const day = vnDay();
  const cacheR = Number(usage.cachedContentTokenCount) || 0;
  const cacheW = Number(usage.cacheWriteTokens) || 0;
  const input = Math.max(0, (Number(usage.promptTokenCount) || 0) - cacheR - cacheW);
  const output = Number(usage.candidatesTokenCount) || 0;
  try {
    db().prepare(`INSERT INTO claude_spend (day, usd, calls, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens)
      VALUES (?, ?, 1, ?, ?, ?, ?)
      ON CONFLICT(day) DO UPDATE SET usd = usd + excluded.usd, calls = calls + 1,
        input_tokens = input_tokens + excluded.input_tokens, output_tokens = output_tokens + excluded.output_tokens,
        cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens, cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens`)
      .run(day, usd, input, output, cacheR, cacheW);
  } catch {
    const m = memory.get(day) || { usd: 0, calls: 0 };
    m.usd += usd; m.calls += 1;
    memory.set(day, m);
  }
}

function getSettings() {
  let s = null;
  try {
    const row = db().prepare('SELECT value FROM site_settings WHERE key=?').get(SETTING_KEY);
    if (row && row.value) s = JSON.parse(row.value);
  } catch { s = null; }
  return {
    mode: s && ['monthly', 'daily', 'off'].includes(s.mode) ? s.mode : null, // null = chưa cài
    total_usd: s && Number(s.total_usd) > 0 ? Number(s.total_usd) : null,
    daily_usd: s && Number(s.daily_usd) > 0 ? Number(s.daily_usd) : null,
    start_day: s && /^\d{4}-\d{2}-\d{2}$/.test(String(s.start_day || '')) ? s.start_day : null,
  };
}

function saveSettings(input = {}) {
  const mode = ['monthly', 'daily', 'off'].includes(input.mode) ? input.mode : 'off';
  const num = (v) => (Number(v) > 0 ? Math.round(Number(v) * 100) / 100 : null);
  const s = {
    mode,
    total_usd: num(input.total_usd),
    daily_usd: num(input.daily_usd),
    start_day: /^\d{4}-\d{2}-\d{2}$/.test(String(input.start_day || '')) ? input.start_day : vnDay(),
  };
  if (mode === 'monthly' && !s.total_usd) throw new Error('Nhập tổng số credit (USD) để chia đều cho 30 ngày');
  if (mode === 'daily' && !s.daily_usd) throw new Error('Nhập số USD tối đa mỗi ngày');
  db().prepare('INSERT INTO site_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(SETTING_KEY, JSON.stringify(s));
  return s;
}

// Trần hôm nay (USD) hoặc null = không giới hạn
function dailyCap(s = getSettings()) {
  if (s.mode === 'monthly') return s.total_usd ? round4(s.total_usd / 30) : null;
  if (s.mode === 'daily') return s.daily_usd;
  if (s.mode === 'off') return null;
  return Number(process.env.CLAUDE_DAILY_BUDGET_USD) > 0 ? Number(process.env.CLAUDE_DAILY_BUDGET_USD) : null;
}

function spentOn(day) {
  try {
    const r = db().prepare('SELECT usd, calls FROM claude_spend WHERE day=?').get(day);
    return { usd: (r && r.usd) || 0, calls: (r && r.calls) || 0 };
  } catch {
    return memory.get(day) || { usd: 0, calls: 0 };
  }
}

// Trạng thái hôm nay — dùng để chặn trước mỗi lượt gọi
function today() {
  const day = vnDay();
  const { usd, calls } = spentOn(day);
  const cap = dailyCap();
  return { day, usd: round4(usd), calls, budget: cap, over: cap != null && usd >= cap, resetAt: nextVnMidnight() };
}

// Cho trang admin: cài đặt, hôm nay, 30 ngày gần nhất, đã tiêu từ ngày nạp / còn lại
function report(days = 30) {
  const s = getSettings();
  const t = today();
  let history = [];
  let sinceStart = null;
  try {
    const from = vnDay(Date.now() - (days - 1) * 86_400_000);
    history = db().prepare(`SELECT day, usd, calls, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens
      FROM claude_spend WHERE day >= ? ORDER BY day DESC`).all(from)
      .map((r) => ({ ...r, usd: round4(r.usd) }));
    if (s.start_day) sinceStart = round4((db().prepare('SELECT SUM(usd) AS u FROM claude_spend WHERE day >= ?').get(s.start_day) || {}).u);
  } catch { /* không có DB */ }
  const last30 = round4(history.reduce((a, r) => a + r.usd, 0));
  return {
    settings: s,
    effective_mode: s.mode || (dailyCap(s) != null ? 'env' : 'off'),
    daily_cap: dailyCap(s),
    today: t,
    last30_usd: last30,
    since_start_usd: sinceStart,
    remaining_usd: s.total_usd != null && sinceStart != null ? round4(Math.max(0, s.total_usd - sinceStart)) : null,
    history,
  };
}

module.exports = { recordSpend, today, report, getSettings, saveSettings, dailyCap, vnDay };
