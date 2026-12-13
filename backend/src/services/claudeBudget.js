// Theo dõi tiền Claude đã tiêu + trần chi tiêu mỗi ngày.
//
// - Mỗi lượt gọi Claude thành công ghi vào bảng claude_spend (theo NGÀY giờ Việt Nam): tiền ước tính theo bảng giá,
//   số lượt, token vào / ra / đọc cache / ghi cache. Đây là ƯỚC TÍNH — số chính xác xem ở console.anthropic.com.
// - Cài đặt (site_settings 'claude_budget', admin chỉnh ở trang AI chấm bài):
//     mode 'monthly' : trần mỗi ngày = tổng credit ÷ 30 (mặc định khi đã nhập tổng credit)
//     mode 'daily'   : tự đặt trần mỗi ngày (daily_usd)
//     mode 'off'     : không giới hạn
//     sunday_usd     : (tuỳ chọn, cho 'monthly' / 'daily') trần RIÊNG cho Chủ nhật — ngày chấm nhiều nhất. Với 'monthly',
//                      các ngày thường chia đều phần còn lại: (tổng − sunday_usd × 30/7) ÷ (30 − 30/7).
//   total_usd + start_day (ngày nạp) để tính "đã tiêu từ lúc nạp / còn lại".
//   Chưa cài gì → dùng biến môi trường CLAUDE_DAILY_BUDGET_USD (nếu có).
// - Chạm trần → Claude tạm nghỉ tới 0h hôm sau (aiGrading.claudeModels bỏ Claude khỏi danh sách; hàng chờ đợi Gemini).
// - GIỮ CHỖ THEO NHÓM: lượt Claude ĐẦU TIÊN của một nhóm học sinh giữ trước (số em × chi phí ước tính mỗi bài) trong ngân
//   sách còn lại của ngày. Không đủ → nhóm đó KHÔNG dùng Claude (chưa tốn đồng nào), bài chờ Gemini / ngày mai. Đã giữ chỗ
//   → các lượt còn lại của nhóm (chấm lần 2, đối chiếu) được chạy nốt để không có bài chấm dở bỏ phí tiền.
// - TRẦN CỨNG: tiền hôm nay chạm trần × (1 + CLAUDE_CAP_TOLERANCE, mặc định 10%) → MỌI lượt Claude dừng, kể cả nhóm
//   đang chấm dở (bài đó chờ Gemini / ngày mai). Ngân sách còn ít (không đủ 2 nhóm như thế) → chỉ 1 nhóm Claude chấm
//   một lúc, để các nhóm song song không cùng vượt ước tính. 13/12/2026: giữ chỗ $0.144/bài nhưng thực tế $0.23/bài,
//   các nhóm đã giữ chỗ chấm tiếp nên tiêu $5.51 / trần $4.40 → thêm trần cứng.
// - Chi phí mỗi bài: aiGrading cộng tiền các lượt Claude của từng em (chia đều theo số em trong lượt gọi) → ghi
//   review.claude_usd của bài + cộng vào claude_spend (submissions, submission_usd) để ước tính trung bình mỗi bài.

const SETTING_KEY = 'claude_budget';
const vnDay = (t = Date.now()) => new Date(t + 7 * 3600_000).toISOString().slice(0, 10);
const nextVnMidnight = () => Date.parse(`${vnDay()}T00:00:00+07:00`) + 86_400_000;
const round4 = (n) => Math.round((Number(n) || 0) * 10000) / 10000;
const { AsyncLocalStorage } = require('async_hooks');
const ticketStore = new AsyncLocalStorage(); // vé giữ chỗ của nhóm đang chấm (đi theo mọi lời gọi async trong nhóm)
const openTickets = new Set();
// Chưa đủ dữ liệu → ước tính mặc định mỗi bài: Claude chấm thật 24 bài ngày 13/12/2026 trung bình $0.229/bài (ước tính
// từ token Gemini trước đó chỉ $0.12 — thấp gần một nửa). Có ≥3 bài Claude chấm thật trong 14 ngày → dùng trung bình
// thật. Ghi đè CLAUDE_EST_PER_SUBMISSION_USD
const DEFAULT_EST_USD = () => (Number(process.env.CLAUDE_EST_PER_SUBMISSION_USD) > 0 ? Number(process.env.CLAUDE_EST_PER_SUBMISSION_USD) : 0.23);
// Trần cứng = trần × (1 + tỉ lệ này): chạm là dừng mọi lượt Claude, kể cả nhóm đang chấm dở
const CAP_TOLERANCE = () => (Number(process.env.CLAUDE_CAP_TOLERANCE) >= 0 && process.env.CLAUDE_CAP_TOLERANCE !== '' && process.env.CLAUDE_CAP_TOLERANCE != null ? Number(process.env.CLAUDE_CAP_TOLERANCE) : 0.1);
const SAFETY = 1.2; // giữ dư 20% so với trung bình: bài nhiều trang tốn hơn bài trung bình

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
    for (const col of ['submissions INTEGER DEFAULT 0', 'submission_usd REAL DEFAULT 0']) {
      try { d.exec(`ALTER TABLE claude_spend ADD COLUMN ${col}`); } catch { /* đã có cột */ }
    }
    tableReady = true;
  }
  return d;
}

// Không có DB (test, script lẻ) → giữ trong bộ nhớ để vẫn chặn trần được
const memory = new Map(); // day → { usd, calls, submissions, submission_usd }

function recordSpend(usage = {}) {
  const usd = Number(usage.costUsd) || 0;
  const day = vnDay();
  const cacheR = Number(usage.cachedContentTokenCount) || 0;
  const cacheW = Number(usage.cacheWriteTokens) || 0;
  const input = Math.max(0, (Number(usage.promptTokenCount) || 0) - cacheR - cacheW);
  const output = Number(usage.candidatesTokenCount) || 0;
  const t = ticketStore.getStore();
  if (t) t.spent += usd;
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
    sunday_usd: s && Number(s.sunday_usd) > 0 ? Number(s.sunday_usd) : null,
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
    sunday_usd: mode === 'off' ? null : num(input.sunday_usd),
  };
  if (mode === 'monthly' && !s.total_usd) throw new Error('Nhập tổng số credit (USD) để chia đều cho 30 ngày');
  if (mode === 'daily' && !s.daily_usd) throw new Error('Nhập số USD tối đa mỗi ngày');
  if (mode === 'monthly' && s.sunday_usd && !(capsOf(s).weekday > 0)) {
    throw new Error(`Trần Chủ nhật quá lớn: ${s.sunday_usd} USD × ~4,3 Chủ nhật đã hết tổng ${s.total_usd} USD, ngày thường không còn tiền`);
  }
  db().prepare('INSERT INTO site_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(SETTING_KEY, JSON.stringify(s));
  return s;
}

// Trần ngày thường / Chủ nhật (USD, null = không giới hạn)
const SUNDAYS_PER_30 = 30 / 7;
const isSunday = (day) => new Date(`${day}T00:00:00Z`).getUTCDay() === 0; // day 'YYYY-MM-DD' giờ VN
function capsOf(s = getSettings()) {
  let weekday;
  if (s.mode === 'monthly') {
    if (!s.total_usd) return { weekday: null, sunday: null };
    weekday = s.sunday_usd ? (s.total_usd - s.sunday_usd * SUNDAYS_PER_30) / (30 - SUNDAYS_PER_30) : s.total_usd / 30;
  } else if (s.mode === 'daily') weekday = s.daily_usd;
  else if (s.mode === 'off') return { weekday: null, sunday: null };
  else {
    const env = Number(process.env.CLAUDE_DAILY_BUDGET_USD) > 0 ? Number(process.env.CLAUDE_DAILY_BUDGET_USD) : null;
    return { weekday: env, sunday: env };
  }
  if (weekday == null) return { weekday: null, sunday: null };
  return { weekday: round4(Math.max(0, weekday)), sunday: round4(s.sunday_usd || Math.max(0, weekday)) };
}
// Trần của ngày `day` (mặc định hôm nay) hoặc null = không giới hạn
function dailyCap(s = getSettings(), day = vnDay()) {
  const c = capsOf(s);
  return isSunday(day) ? c.sunday : c.weekday;
}

function spentOn(day) {
  try {
    const r = db().prepare('SELECT usd, calls FROM claude_spend WHERE day=?').get(day);
    return { usd: (r && r.usd) || 0, calls: (r && r.calls) || 0 };
  } catch {
    return memory.get(day) || { usd: 0, calls: 0 };
  }
}

// Số bài Claude đã chấm xong hôm nay: costs = [USD của từng bài]
function recordSubmissions(costs = []) {
  const list = costs.filter((c) => Number(c) > 0);
  if (!list.length) return;
  const sum = list.reduce((a, c) => a + Number(c), 0);
  const day = vnDay();
  try {
    db().prepare(`INSERT INTO claude_spend (day, submissions, submission_usd) VALUES (?, ?, ?)
      ON CONFLICT(day) DO UPDATE SET submissions = submissions + excluded.submissions, submission_usd = submission_usd + excluded.submission_usd`)
      .run(day, list.length, sum);
  } catch {
    const m = memory.get(day) || { usd: 0, calls: 0 };
    m.submissions = (m.submissions || 0) + list.length;
    m.submission_usd = (m.submission_usd || 0) + sum;
    memory.set(day, m);
  }
}

// Chi phí trung bình 1 bài (14 ngày gần nhất, cần ≥ 3 bài), chưa đủ dữ liệu → mặc định
function avgPerSubmission() {
  let subs = 0, usd = 0;
  try {
    const r = db().prepare('SELECT SUM(submissions) AS n, SUM(submission_usd) AS u FROM claude_spend WHERE day >= ?')
      .get(vnDay(Date.now() - 13 * 86_400_000)) || {};
    subs = Number(r.n) || 0; usd = Number(r.u) || 0;
  } catch {
    for (const m of memory.values()) { subs += m.submissions || 0; usd += m.submission_usd || 0; }
  }
  return subs >= 3 ? { usd: usd / subs, from: subs } : { usd: DEFAULT_EST_USD(), from: 0 };
}
const estimatePerSubmission = () => round4(avgPerSubmission().usd * SAFETY);

// Tiền đã giữ chỗ mà chưa tiêu (các nhóm đang chấm bằng Claude)
const outstanding = () => [...openTickets].reduce((a, t) => a + Math.max(0, t.amount - t.spent), 0);

// Trạng thái hôm nay — dùng để chặn trước mỗi lượt gọi
function today() {
  const day = vnDay();
  const { usd, calls } = spentOn(day);
  const cap = dailyCap();
  const est = estimatePerSubmission();
  const reserved = outstanding();
  const remaining = cap == null ? null : Math.max(0, cap - usd - reserved);
  return {
    day, usd: round4(usd), calls, budget: cap, over: cap != null && usd >= cap, resetAt: nextVnMidnight(),
    hard_cap: cap == null ? null : round4(cap * (1 + CAP_TOLERANCE())),
    hard_stop: cap != null && usd >= cap * (1 + CAP_TOLERANCE()),
    est_per_submission: est,
    reserved: round4(reserved),
    reserved_students: [...openTickets].reduce((a, t) => a + t.students, 0),
    remaining: remaining == null ? null : round4(remaining),
    fits: remaining == null ? null : Math.floor(remaining / est), // còn đủ cho khoảng bấy nhiêu bài
    canStart: remaining == null || remaining >= est,              // còn đủ cho ít nhất 1 bài mới
  };
}

// Chạy fn trong "vé" của một nhóm `students` học sinh; vé chỉ giữ chỗ khi nhóm thực sự gọi Claude lần đầu.
async function withGroupTicket(students, fn) {
  const t = { students: Math.max(1, Number(students) || 1), amount: 0, spent: 0, reserved: false };
  try {
    return await ticketStore.run(t, fn);
  } finally {
    openTickets.delete(t);
  }
}

// Gọi ngay trước MỖI lượt Claude. Trả { ok } hoặc { ok: false, reason, retryAt }.
function claimForCall() {
  const t = ticketStore.getStore();
  const cap = dailyCap();
  if (cap == null) { if (t && !t.reserved) { t.reserved = true; t.amount = 0; openTickets.add(t); } return { ok: true }; }
  const st = today();
  // Trần cứng: đã tiêu tới trần + 10% → dừng hẳn, kể cả nhóm đã giữ chỗ (bài chấm dở chờ Gemini / ngày mai)
  if (st.hard_stop) {
    return {
      ok: false,
      retryAt: st.resetAt,
      reason: `đã tiêu $${st.usd.toFixed(2)} ≥ trần cứng $${st.hard_cap.toFixed(2)} (trần $${cap.toFixed(2)} + ${Math.round(CAP_TOLERANCE() * 100)}%) → dừng Claude tới 0h`,
    };
  }
  if (t && t.reserved) return { ok: true }; // nhóm đã giữ chỗ → chấm nốt (trong trần cứng)
  const need = t ? t.students * st.est_per_submission : Math.min(st.est_per_submission, 0.1); // việc nhẹ ngoài nhóm: vài xu
  if (st.remaining < need) {
    return {
      ok: false,
      retryAt: st.resetAt,
      reason: `ngân sách Claude hôm nay còn ≈$${st.remaining.toFixed(2)} (đã tiêu $${st.usd.toFixed(2)}, đang giữ $${st.reserved.toFixed(2)}), `
        + `không đủ cho ${t ? `${t.students} bài × ≈$${st.est_per_submission.toFixed(2)}` : 'việc này'} → không gửi Claude, chờ Gemini / 0h`,
    };
  }
  // Ngân sách còn ít (sau nhóm này không đủ cho thêm 1 nhóm cỡ đó) mà đang có nhóm khác chấm → chờ nhóm kia xong
  // rồi mới nhận (tiền thật của nhóm kia có thể vượt ước tính) — hẹn lại sau 2 phút, không phải chờ tới 0h
  const others = [...openTickets].filter((x) => x !== t && x.reserved).length;
  if (t && others > 0 && st.remaining - need < need) {
    return {
      ok: false,
      retryAt: Date.now() + 2 * 60_000,
      reason: `ngân sách Claude hôm nay còn ≈$${st.remaining.toFixed(2)} — đang có ${others} nhóm Claude chấm, chờ xong rồi mới nhận thêm`,
    };
  }
  if (t) { t.reserved = true; t.amount = need; openTickets.add(t); }
  return { ok: true };
}


// Cho trang admin: cài đặt, hôm nay, 30 ngày gần nhất, đã tiêu từ ngày nạp / còn lại
function report(days = 30) {
  const s = getSettings();
  const t = today();
  let history = [];
  let sinceStart = null;
  try {
    const from = vnDay(Date.now() - (days - 1) * 86_400_000);
    history = db().prepare(`SELECT day, usd, calls, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
      submissions, submission_usd
      FROM claude_spend WHERE day >= ? ORDER BY day DESC`).all(from)
      .map((r) => ({ ...r, usd: round4(r.usd) }));
    if (s.start_day) sinceStart = round4((db().prepare('SELECT SUM(usd) AS u FROM claude_spend WHERE day >= ?').get(s.start_day) || {}).u);
  } catch { /* không có DB */ }
  const last30 = round4(history.reduce((a, r) => a + r.usd, 0));
  return {
    settings: s,
    effective_mode: s.mode || (dailyCap(s) != null ? 'env' : 'off'),
    daily_cap: dailyCap(s),
    caps: capsOf(s), // { weekday, sunday }
    today: t,
    last30_usd: last30,
    since_start_usd: sinceStart,
    remaining_usd: s.total_usd != null && sinceStart != null ? round4(Math.max(0, s.total_usd - sinceStart)) : null,
    avg_per_submission: (() => { const a = avgPerSubmission(); return { usd: round4(a.usd), from: a.from }; })(),
    history,
  };
}

module.exports = {
  recordSpend, recordSubmissions, today, report, getSettings, saveSettings, dailyCap, capsOf, isSunday, vnDay,
  withGroupTicket, claimForCall, estimatePerSubmission,
};
