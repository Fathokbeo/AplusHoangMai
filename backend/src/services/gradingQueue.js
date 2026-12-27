// Hàng đợi chấm bài nền: học sinh nộp xong được nhận bài NGAY,
// việc chấm AI chạy nền tuần tự, có thử lại khi lỗi và tự phục hồi sau khi server khởi động lại.
const path = require('path');
const { getDb } = require('../db/database');
const { gradeSubmission, gradeGroup, extractAnswerKey, preciseModels, gradingModels, BANNED_MODELS } = require('./aiGrading');
const { needsAiGrading, hasAnswerKey, parsePartsConfig, partEnabled, missingKeyIndices, applyExtractedKeys, PART_LABELS, parseHsaConfig, hasHsaAnswerKey } = require('./homeworkParts');
const { settleBest } = require('./bestAttempt');
const { removeGradedFiles } = require('./gradingPages');
const { batchEnabled, claudeBatchActive } = require('./geminiClient');
const aiKeys = require('./aiKeys');
const { lessonsFor, commonErrorHints } = require('./gradingLessons');
const { scoreStructured, scoreHsa, partMax, round2, finalTotal, composeAutoFeedback, composeEssayFeedback, essayDetailsOf, rescoreForKeyChange } = require('./homeworkScoring');

const MAX_ATTEMPTS = 5;            // số lần thử chấm tối đa trước khi đánh dấu thất bại
const RETRY_DELAY_MS = 30_000;     // chờ trước khi thử lại một bài bị lỗi
const QUOTA_RETRY_MS = 15 * 60_000; // hết quota model mạnh → chờ lâu hơn, KHÔNG tính vào số lần thử
const SWEEP_INTERVAL_MS = 60_000;  // quét định kỳ để gom các bài còn "pending"

const queue = [];          // FIFO các mục chờ chấm, dạng "<loại>:<id>" (vd "hw:12", "mock:5")
const inQueue = new Set();

// Hai loại bài được chấm bằng cùng một logic:
//  - hw:   bài nộp của học sinh (submissions + homework)
//  - mock: bài làm thi thử của khách vãng lai (mock_attempts + mock_exams)
// Cả hai bảng bài làm có cùng tên cột kết quả (score, feedback, grading_details, graded_at, graded_by_ai,
// grading_status, grading_attempts, files, structured_answers) nên chỉ khác câu truy vấn + thư mục file.
const KINDS = {
  hw: {
    table: 'submissions',
    answerDir: 'homework',
    filesDir: 'submissions',
    settle: settleBest, // nộp nhiều lần → giữ lần có điểm cao nhất
    load: (db, id) => db.prepare(`
      SELECT s.*, h.id hw_id, h.answer_file, h.max_score, h.grading_note, h.parts_config, h.feedback_rubric, h.exam_type, h.hsa_config, h.due_date
      FROM submissions s JOIN homework h ON s.homework_id = h.id
      WHERE s.id = ?
    `).get(id),
    pending: (db) => db.prepare(`
      SELECT s.id, h.answer_file, h.parts_config, h.hsa_config FROM submissions s JOIN homework h ON s.homework_id = h.id
      WHERE s.grading_status='pending' AND COALESCE(s.grading_attempts,0) < ?
        AND (h.answer_file IS NOT NULL OR h.parts_config IS NOT NULL OR h.hsa_config IS NOT NULL)
    `).all(MAX_ATTEMPTS),
  },
  mock: {
    table: 'mock_attempts',
    answerDir: 'mock',
    filesDir: 'mock_submissions',
    settle: null,
    load: (db, id) => db.prepare(`
      SELECT a.*, e.id hw_id, e.answer_file, e.max_score, e.grading_note, e.parts_config, e.feedback_rubric, e.exam_type, e.hsa_config
      FROM mock_attempts a JOIN mock_exams e ON a.exam_id = e.id
      WHERE a.id = ?
    `).get(id),
    pending: (db) => db.prepare(`
      SELECT a.id, e.answer_file, e.parts_config, e.hsa_config FROM mock_attempts a JOIN mock_exams e ON a.exam_id = e.id
      WHERE a.grading_status='pending' AND COALESCE(a.grading_attempts,0) < ?
        AND (e.answer_file IS NOT NULL OR e.parts_config IS NOT NULL OR e.hsa_config IS NOT NULL)
    `).all(MAX_ATTEMPTS),
  },
};
let running = 0; // số bài đang chấm cùng lúc
// Bài mà TIẾN TRÌNH NÀY đang thực sự chấm ("<loại>:<id>"). Bài ở trạng thái 'grading' trong DB mà không có ở đây
// là bài mồ côi (server bị tắt/ngủ giữa lúc chấm, hoặc đợt chấm bị lỗi giữa chừng) → recoverOrphans đưa về hàng chờ.
// Thêm vào set CÙNG LÚC (đồng bộ) với câu UPDATE đặt 'grading' để không có khe hở bị coi nhầm là mồ côi.
const active = new Set();
const urgentIds = new Set(); // id bài hw cần chấm gấp (giáo viên bấm Chấm lại / Chấm ngay)
// Ghi cả vào DB: server khởi động lại (mỗi lần cập nhật web) thì startGradingWorker nạp lại
function markUrgent(ids) {
  const list = (Array.isArray(ids) ? ids : [ids]).map(Number).filter(Boolean);
  const st = getDb().prepare('UPDATE submissions SET grading_urgent=1 WHERE id=?');
  list.forEach((id) => { urgentIds.add(id); st.run(id); });
}
function clearUrgent(id) {
  if (!urgentIds.delete(Number(id))) return;
  getDb().prepare('UPDATE submissions SET grading_urgent=0 WHERE id=?').run(Number(id));
}
function loadUrgent(db) {
  db.prepare("SELECT id FROM submissions WHERE grading_urgent=1 AND grading_status IN ('pending','grading','scheduled')").all().forEach((r) => urgentIds.add(r.id));
  return urgentIds.size;
}
let quotaBlockedUntil = 0; // hết quota → tạm ngừng quét bài chờ cho tới thời điểm này

// ── Ưu tiên ĐỘ CHÍNH XÁC: chỉ chấm bằng model chính xác nhất (preciseModels). Model đó quá tải / hết lượt →
// HOÃN bài, thử lại sau vài phút; chỉ khi đã hoãn quá lâu mới cho dùng model yếu hơn (bài đó được gắn cờ
// "nên xem lại"). Giáo viên đang chờ (bấm chấm lại / nộp hộ / giờ trung tâm) thì chờ ngắn hơn.
//   GRADING_PRECISE_WAIT_MIN (mặc định 180) / GRADING_PRECISE_WAIT_FAST_MIN (mặc định 30).
const deferredSince = new Map(); // "<loại>:<id>" → lúc bắt đầu bị hoãn vì model chính xác không dùng được
const preciseWaitMs = (fast) => (fast
  ? Number(process.env.GRADING_PRECISE_WAIT_FAST_MIN ?? 30)
  : Number(process.env.GRADING_PRECISE_WAIT_MIN ?? 180)) * 60_000;
const pastPreciseWait = (kind, id, fast) => {
  const t = deferredSince.get(`${kind}:${id}`);
  return t != null && Date.now() - t >= preciseWaitMs(fast);
};
// Danh sách model cho 1 lượt chấm: còn trong thời gian chờ → chỉ tầng chính xác; quá hạn → toàn bộ
// Tầng mạnh hết lượt NGÀY (còn > 1 giờ mới dùng lại được) → chờ 30 phút cũng vô ích: dùng luôn tầng dự phòng
// (bài vẫn gắn cờ "nên xem lại" cho giáo viên)
const preciseExhausted = () => { try { return aiKeys.nextAvailableAt(preciseModels()) > Date.now() + 3600_000; } catch { return false; } };
const modelsForRun = (allPast) => (allPast || preciseExhausted() ? gradingModels() : preciseModels());

// Cache đáp án AI đọc được từ file đáp án, theo (loại : id đề : tên file đáp án).
// Nhờ đó nhiều học sinh cùng bài chỉ tốn 1 lần đọc file; file đổi (tên mới) → tự đọc lại.
const answerKeyCache = new Map();

// Lấy danh sách tên file của một bài nộp (hỗ trợ cũ: file_path đơn, mới: files JSON)
function submissionFilenames(sub) {
  if (sub && sub.files) {
    try { const a = JSON.parse(sub.files); if (Array.isArray(a) && a.length) return a; } catch { /* ignore */ }
  }
  return sub && sub.file_path ? [sub.file_path] : [];
}

// Phần khách quan do AI chấm hộ (học sinh không điền ở giao diện) không nằm trong partStats của máy chấm
// → gộp các câu AI chấm chưa đúng vào thống kê để câu nhận xét vẫn nhắc đúng phần còn sai.
function mergeAiObjectiveStats(partStats, aiDetails) {
  const out = {};
  Object.entries(partStats || {}).forEach(([k, st]) => { out[k] = { ...st, wrongIdx: [...(st.wrongIdx || [])] }; });
  const keyOf = (q) => (/^\s*(tn\b|trắc nghiệm)/i.test(q) ? 'multiple_choice'
    : /^\s*(đúng\s*[-/]\s*sai|đ\/s)/i.test(q) ? 'true_false'
    : /^\s*(tln\b|trả lời ngắn)/i.test(q) ? 'short_answer' : null);
  (aiDetails || []).forEach((d) => {
    const k = keyOf(String(d.question || ''));
    if (!k || d.status === 'correct') return;
    if (!out[k]) out[k] = { total: 0, correct: 0, wrongIdx: [], wrongSub: 0 };
    const n = (String(d.question || '').match(/(\d+)\s*$/) || [])[1]; // "TN câu 3" → câu 3
    out[k].wrongIdx.push(n ? Number(n) - 1 : -1);
    if (k === 'true_false') out[k].wrongSub = (out[k].wrongSub || 0) + (d.status === 'wrong' ? 2 : 1);
  });
  return out;
}

// kind: 'hw' (bài nộp học sinh, mặc định) | 'mock' (bài làm thi thử)
function enqueue(submissionId, kind = 'hw') {
  const id = Number(submissionId);
  if (!id || !KINDS[kind]) return;
  const key = `${kind}:${id}`;
  if (inQueue.has(key)) return;
  inQueue.add(key);
  if (kind === 'mock') queue.unshift(key); // khách thi thử đang chờ kết quả → chen lên đầu hàng
  else queue.push(key);
  processQueue();
}

// Số bài chấm SONG SONG: chế độ Batch (rẻ 50%) mỗi lô có thể chờ vài phút → vài giờ nên chạy nhiều bài
// cùng lúc; gọi thường thì ít hơn để không chạm giới hạn/phút. Ghi đè bằng GRADING_CONCURRENCY.
function concurrency() {
  const env = Number(process.env.GRADING_CONCURRENCY);
  if (env > 0) return env;
  return batchEnabled() || claudeBatchActive() ? 8 : 2;
}

function processQueue() {
  while (queue.length && running < concurrency()) {
    const key = queue.shift();
    inQueue.delete(key);
    const [kind, id] = key.split(':');
    running += 1;
    gradeRecord(kind, Number(id))
      .catch((err) => console.error(`[grading-queue] Bài ${key} chấm lỗi: ${err.message}`))
      .finally(() => { running -= 1; processQueue(); });
  }
}

// Chấm 1 bài nộp kiểu HSA: hoàn toàn tự động theo đáp án giáo viên nhập, KHÔNG dùng AI,
// mỗi câu 1 điểm, điểm cuối = tổng điểm thô (không quy đổi thang 10).
function gradeHsaSubmission(db, K, sub, submissionId) {
  const cfg = parseHsaConfig(sub.hsa_config);
  if (!cfg) { db.prepare(`UPDATE ${K.table} SET grading_status=NULL WHERE id=?`).run(submissionId); return null; }
  const det = scoreHsa(cfg, sub.structured_answers);
  const total = Math.max(0, Math.min(cfg.questions.length, det.score));
  const correct = det.details.filter((d) => d.status === 'correct').length;
  const graded = det.details.filter((d) => d.status !== 'partial').length;
  const feedback = graded < cfg.questions.length
    ? `Đúng ${correct}/${graded} câu đã có đáp án — tổng điểm ${total}/${cfg.questions.length}. Còn ${cfg.questions.length - graded} câu chưa có đáp án, cần giáo viên kiểm tra.`
    : `Đúng ${correct}/${cfg.questions.length} câu — tổng điểm ${total}/${cfg.questions.length}.`;
  db.prepare(`UPDATE ${K.table} SET score=?,feedback=?,grading_details=?,graded_at=?,graded_by_ai=0,grading_status='done' WHERE id=?`)
    .run(total, feedback, JSON.stringify(det.details), new Date().toISOString(), submissionId);
  if (K.settle) K.settle(db, submissionId); // nộp nhiều lần → giữ lần có điểm cao nhất
  console.log(`[grading-queue] ✅ Đã chấm bài nộp #${submissionId} (HSA): ${total}/${cfg.questions.length}`);
  return { score: total, feedback, details: det.details };
}

// Giáo viên SỬA đáp án bài tập → các bài ĐÃ CHẤM tự cập nhật điểm + chi tiết các câu đổi đáp án (KHÔNG gọi AI).
//  - THPT: chỉ tính lại phần máy chấm (xem homeworkScoring.rescoreForKeyChange), giữ nguyên phần AI đã chấm.
//  - HSA: chấm tự động 100% → chấm lại toàn bộ bằng gradeHsaSubmission.
function rescoreAfterKeyEdit(homeworkId, { oldPartsConfig, oldHsaConfig, oldMaxScore } = {}) {
  let updated = 0, skipped = 0;
  try {
    const db = getDb();
    const hw = db.prepare('SELECT id, parts_config, hsa_config, exam_type, max_score FROM homework WHERE id=?').get(homeworkId);
    if (!hw) return { updated: 0, skipped: 0 };
    if (hw.exam_type === 'hsa') {
      if ((hw.hsa_config || null) === (oldHsaConfig || null)) return { updated: 0, skipped: 0 };
      const rows = db.prepare("SELECT id FROM submissions WHERE homework_id=? AND grading_status='done' AND score IS NOT NULL").all(hw.id);
      rows.forEach((r) => {
        if (active.has(`hw:${r.id}`)) { skipped++; return; }
        const sub = KINDS.hw.load(db, r.id);
        if (sub && gradeHsaSubmission(db, KINDS.hw, sub, r.id)) updated++; else skipped++;
      });
    } else {
      const rows = db.prepare(`SELECT id, score, structured_answers, grading_details, graded_by_ai FROM submissions
        WHERE homework_id=? AND score IS NOT NULL AND structured_answers IS NOT NULL
          AND COALESCE(grading_status,'') NOT IN ('pending','scheduled','grading')`).all(hw.id);
      const upd = db.prepare('UPDATE submissions SET score=?, grading_details=? WHERE id=?');
      const maxScore = oldMaxScore ?? hw.max_score;
      db.transaction(() => {
        rows.forEach((s) => {
          if (active.has(`hw:${s.id}`)) { skipped++; return; }
          // Bài bị 0 điểm cả bài vì không tự viết tay → giữ 0, không tính lại phần máy chấm
          if (/"zero_all":/.test(s.grading_details || '')) { skipped++; return; }
          const r = rescoreForKeyChange({ oldCfg: oldPartsConfig, newCfg: hw.parts_config, structuredAnswers: s.structured_answers, score: s.score, gradingDetails: s.grading_details, maxScore, byAi: !!s.graded_by_ai });
          if (!r) { skipped++; return; }
          upd.run(r.score, JSON.stringify(r.details), s.id);
          updated++;
        });
      })();
    }
    console.log(`[grading-queue] 🔁 Sửa đáp án bài #${hw.id} → tự cập nhật ${updated} bài đã chấm`);
    return { updated, skipped };
  } catch (err) {
    console.error(`[grading-queue] Tự cập nhật điểm sau khi sửa đáp án bài #${homeworkId} lỗi: ${err.message}`);
    return { updated: 0, skipped: 0 };
  }
}

// ── LỊCH CHẤM GOM (tiết kiệm lượt gọi/ngày) ────────────────────────────────────────────────
// GRADING_SCHEDULE=daily (mặc định): bài nộp cần AI KHÔNG chấm ngay mà chờ ('scheduled'), rồi được gom
// theo bài tập, mỗi lượt gọi chấm GRADING_GROUP_SIZE học sinh (mặc định 3), vào các MỐC CHẤM (giờ Việt Nam):
//   • Thứ 2 – Thứ 7: 1 lần lúc GRADING_WEEKDAY_TIME (mặc định 18:20, trước giờ học tối), ngày theo
//     GRADING_WEEKDAY_DAYS (mặc định "1-6");
//   • Chủ nhật: mỗi GRADING_SUNDAY_EVERY_MIN phút (mặc định 30) trong GRADING_SUNDAY_HOURS (mặc định 07:00-21:30);
//   • MỌI NGÀY (cả Chủ nhật): mỗi GRADING_EVENING_EVERY_MIN phút (mặc định 15) trong GRADING_EVENING_HOURS
//     (mặc định 18:00-22:00) — giờ học tối, bài nộp (kể cả giáo viên nộp hộ) có điểm trong ~15 phút; đợt trước
//     lỗi / hết lượt thì đợt 15 phút sau tự chấm lại;
//   • GRADING_PREDUE_MINUTES (mặc định 60) phút trước hạn nộp của từng bài tập — để học sinh nộp sớm biết
//     điểm và còn kịp nộp lại.
// Server ngủ đúng mốc (Render gói free) → lúc thức dậy thấy mốc gần nhất chưa chạy thì chấm bù ngay (kể cả mốc của
// hôm trước), nên bài không bao giờ nằm chờ quá 1 lần thức dậy. GRADING_SCHEDULE=immediate: chấm ngay
// từng bài như trước. Ngoại lệ luôn chấm ngay: giáo viên bấm "chấm lại", bài thi thử của khách, bài chỉ có
// phần máy tự chấm (không cần AI).
const VN_TZ = 'Asia/Ho_Chi_Minh';
const scheduleMode = () => (String(process.env.GRADING_SCHEDULE || 'daily').toLowerCase() === 'immediate' ? 'immediate' : 'daily');
const groupSize = () => Math.max(1, Math.min(5, Number(process.env.GRADING_GROUP_SIZE) || 3));
// Đợt ƯU TIÊN (bài đến hạn hôm nay / trước hạn nộp / nộp hộ / bấm chấm lại): số bài mỗi lượt gọi tự chia theo số
// key đang có (xem runScheduledGrading) → có điểm nhanh nhất. Đợt thường (mốc chấm) giữ GRADING_GROUP_SIZE, chạy theo lô.
let priorityActive = 0; // số đợt ưu tiên đang chạy — đợt thường tạm nhường khi > 0
const predueMinutes = () => (Number(process.env.GRADING_PREDUE_MINUTES) >= 0 ? Number(process.env.GRADING_PREDUE_MINUTES) : 60);
// Giờ Việt Nam hiện tại: { date: 'YYYY-MM-DD', minutes: phút trong ngày }
function vnNow(t = Date.now()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: VN_TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' })
    .formatToParts(new Date(t)).map((p) => [p.type, p.value]));
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.weekday); // 0 = Chủ nhật
  return { date: `${parts.year}-${parts.month}-${parts.day}`, minutes: Number(parts.hour) * 60 + Number(parts.minute), weekday };
}

// Cỡ nhóm cho bài gấp: ít bài thì tách nhỏ (1 bài/lượt) tận dụng nhiều key; nhiều bài vẫn gom tối đa 3
function urgentGroupSize(soBai, soKey) {
  const n = Math.max(1, Number(soBai) || 1);
  const lanes = Math.max(1, Math.floor((Number(soKey) || 0) / 2));
  return Math.max(1, Math.min(3, Math.ceil(n / lanes)));
}

// Chia danh sách thành các nhóm tối đa n phần tử, số nhóm ít nhất có thể, cỡ nhóm đều nhau (7, n=3 → 3,2,2).
function splitEven(list, n) {
  const size = Math.max(1, Math.floor(Number(n) || 1));
  if (!list.length) return [];
  const k = Math.ceil(list.length / size);
  const base = Math.floor(list.length / k);
  let extra = list.length % k;
  const out = [];
  let i = 0;
  for (let g = 0; g < k; g++) {
    const len = base + (extra > 0 ? 1 : 0);
    if (extra > 0) extra -= 1;
    out.push(list.slice(i, i + len));
    i += len;
  }
  return out;
}

// ── GIỜ HOẠT ĐỘNG CỦA TRUNG TÂM: bài của bài tập ĐẾN HẠN HÔM NAY được chấm gom NGAY (gom các bài nộp sát nhau
//    ~1 phút), gọi thường cho nhanh — để có kết quả ngay sau buổi học. Mặc định:
//      • Thứ 2 – Thứ 7: 18:30–21:30   (GRADING_CENTER_DAYS="1-6", GRADING_CENTER_HOURS="18:30-21:30")
//      • Chủ nhật học cả ngày: 07:00–21:30   (GRADING_CENTER_SUNDAY_HOURS="07:00-21:30"; để trống = không ưu tiên)
//    Thứ: 1 = Thứ 2 … 6 = Thứ 7, 0 = Chủ nhật.
function parseRange(text) {
  const m = String(text || '').match(/^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/);
  return m ? { start: Number(m[1]) * 60 + Number(m[2]), end: Number(m[3]) * 60 + Number(m[4]) } : null;
}
function parseDays(text) {
  const days = new Set();
  const dm = String(text || '').match(/^(\d)\s*-\s*(\d)$/);
  if (dm) { for (let d = Number(dm[1]); d <= Number(dm[2]); d++) days.add(d % 7); } else String(text || '').split(',').filter(Boolean).forEach((d) => days.add(Number(d) % 7));
  return days;
}
function centerWindows() {
  const list = [];
  const weekday = parseRange(process.env.GRADING_CENTER_HOURS || '18:30-21:30');
  if (weekday) list.push({ ...weekday, days: parseDays(process.env.GRADING_CENTER_DAYS || '1-6') });
  const sunEnv = process.env.GRADING_CENTER_SUNDAY_HOURS;
  const sunday = parseRange(sunEnv === undefined ? '07:00-21:30' : sunEnv);
  if (sunday) list.push({ ...sunday, days: new Set([0]) });
  return list;
}
function inCenterHours(t = Date.now()) {
  const v = vnNow(t);
  return centerWindows().some((w) => w.days.has(v.weekday) && v.minutes >= w.start && v.minutes < w.end);
}
// Hạn nộp rơi vào HÔM NAY (giờ Việt Nam)
function dueToday(dueDate, t = Date.now()) {
  const d = dueDate ? Date.parse(dueDate) : NaN;
  return Number.isFinite(d) && vnNow(d).date === vnNow(t).date;
}

// ── HẠN CẦN CÓ ĐIỂM (16/12/2026) ─────────────────────────────────────────────────────────────────
// Giáo viên có thể không đặt hạn nộp, hoặc đặt hạn rất xa so với hôm cần nhận xét → vẫn phải có điểm trong khoảng
// 1 tuần kể từ hôm giao: MỤC TIÊU = cùng thứ tuần sau (giao T2 → T2 tuần sau), CHẬM NHẤT = hết Chủ nhật tuần sau.
// Có hạn nộp sớm hơn mục tiêu → lấy hạn nộp. Bài chờ chấm xếp theo hạn này (gấp trước), nên khi thiếu lượt AI /
// hết ngân sách Claude thì bài sắp quá hạn được chấm trước, bài mới giao chờ sau.
// created_at trong DB là giờ UTC dạng "YYYY-MM-DD HH:MM:SS" (CURRENT_TIMESTAMP) → đọc rõ là UTC.
function parseDbTime(v) {
  if (!v) return NaN;
  const s = String(v).trim();
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s)) return Date.parse(`${s.replace(' ', 'T')}Z`);
  return Date.parse(s);
}
function gradeDeadlines(createdAt, dueDate) {
  const c = parseDbTime(createdAt);
  const due = dueDate ? Date.parse(dueDate) : NaN;
  if (!Number.isFinite(c)) return { target: Number.isFinite(due) ? due : Infinity, latest: Number.isFinite(due) ? due : Infinity };
  const day0 = vnDayStart(c);
  const wd = new Date(day0 + VN_OFFSET_MS).getUTCDay(); // 0 = Chủ nhật (giờ VN)
  const target = day0 + 7 * DAY_MS + 18 * 3600_000;                 // 18:00 cùng thứ tuần sau (trước giờ học tối)
  const latest = day0 + ((wd === 0 ? 7 : 14 - wd) + 1) * DAY_MS - 1; // 23:59:59 Chủ nhật tuần sau
  return {
    target: Number.isFinite(due) ? Math.min(due, target) : target,
    latest: Number.isFinite(due) ? Math.min(due, latest) : latest,
  };
}
// Bài cần có điểm trước: ưu tiên = (đã có điểm, chờ chấm lại → cuối) → giáo viên nộp hộ → hạn cần có điểm sớm hơn → nộp sớm hơn
function byGradingPriority(a, b) {
  return (a.regrade - b.regrade) || (a.byStudent - b.byStudent) || (a.target - b.target)
    || String(a.submitted_at || '').localeCompare(String(b.submitted_at || '')) || (a.id - b.id);
}
// ── Mốc chấm gom. Việt Nam luôn UTC+7 (không đổi giờ) → tính thẳng bằng ms, không cần Intl.
const VN_OFFSET_MS = 7 * 3600_000;
const DAY_MS = 24 * 3600_000;
const vnDayStart = (t) => Math.floor((t + VN_OFFSET_MS) / DAY_MS) * DAY_MS - VN_OFFSET_MS; // 00:00 giờ VN của ngày chứa t
function parseHM(text, fallback) {
  const m = String(text || '').match(/^(\d{1,2}):(\d{2})$/);
  return m ? Number(m[1]) * 60 + Number(m[2]) : fallback;
}
// Các mốc chấm (phút trong ngày) của 1 thứ trong tuần (0 = Chủ nhật)
function slotMinutes(weekday) {
  const out = new Set();
  const every = (range, step) => { if (range) for (let m = range.start; m <= range.end; m += step) out.add(m); };
  // Mọi ngày: buổi tối 18:00–22:00 mỗi 15 phút
  every(parseRange(process.env.GRADING_EVENING_HOURS || '18:00-22:00'), Math.max(5, Number(process.env.GRADING_EVENING_EVERY_MIN) || 15));
  if (weekday === 0) {
    every(parseRange(process.env.GRADING_SUNDAY_HOURS || '07:00-21:30'), Math.max(5, Number(process.env.GRADING_SUNDAY_EVERY_MIN) || 30));
  } else if (parseDays(process.env.GRADING_WEEKDAY_DAYS || '1-6').has(weekday)) {
    out.add(parseHM(process.env.GRADING_WEEKDAY_TIME, 18 * 60 + 20));
  }
  return [...out].sort((a, b) => a - b);
}
function slotsOn(dayStart) {
  const weekday = new Date(dayStart + VN_OFFSET_MS).getUTCDay();
  return slotMinutes(weekday).map((m) => dayStart + m * 60_000);
}
// Mốc chấm gần nhất đã qua (≤ t) trong 8 ngày gần đây; null nếu không có
function lastSlotAt(t = Date.now()) {
  for (let d = 0; d <= 8; d++) {
    const past = slotsOn(vnDayStart(t) - d * DAY_MS).filter((s) => s <= t);
    if (past.length) return Math.max(...past);
  }
  return null;
}
// Mốc chấm sắp tới (> t)
function nextSlotAt(t = Date.now()) {
  for (let d = 0; d <= 8; d++) {
    const ahead = slotsOn(vnDayStart(t) + d * DAY_MS).filter((s) => s > t);
    if (ahead.length) return Math.min(...ahead);
  }
  return t + DAY_MS;
}
const fmtSlot = (t) => new Date(t).toLocaleString('vi-VN', { timeZone: VN_TZ, hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' });
// Lần chấm gom sắp tới của 1 bài tập (để hiện "Chờ chấm lúc ..."): đợt chấm sớm đã hẹn (nộp hộ / chấm lại /
// giờ trung tâm) → hoặc sớm hơn giữa mốc chấm sắp tới và (hạn nộp − 60 phút)
// Khung "thả phanh" (giờ VN, mọi ngày): còn bài chờ là chấm liên tục, không theo mốc.
//  • 00:00–08:00: giờ đêm không ai dùng web → chấm dồn cho hết hàng chờ trước giờ học;
//  • 15:00–17:00: Google reset lượt miễn phí theo ngày lúc nửa đêm giờ Thái Bình Dương (≈15h VN) → chấm ngay khi
//    vừa có lượt mới, không để bài chờ tới mốc tối.
// Ghi đè: GRADING_OPEN_HOURS="00:00-08:00,15:00-17:00" (nhiều khung cách nhau dấu phẩy; "" để tắt).
function inOpenHours(t = Date.now()) {
  const m = vnNow(t).minutes;
  return String(process.env.GRADING_OPEN_HOURS ?? '00:00-08:00,15:00-17:00').split(',')
    .map((x) => parseRange(x.trim())).some((r) => r && m >= r.start && m < r.end);
}
let openLaunchedAt = 0;

function nextGradingAt(dueDate, homeworkId = null) {
  const soon = homeworkId != null ? soonRuns.get(Number(homeworkId)) : null;
  if (soon) return soon.at;
  if (inOpenHours()) return Date.now() + 60_000;
  if (inCenterHours() && dueToday(dueDate)) return Date.now() + centerDelayMs();
  const daily = nextSlotAt();
  const due = dueDate ? Date.parse(dueDate) : NaN;
  const pre = Number.isFinite(due) ? due - predueMinutes() * 60_000 : NaN;
  return Number.isFinite(pre) && pre > Date.now() && pre < daily ? pre : daily;
}

// Giáo viên NỘP HỘ (thường cả lớp 1 lúc, cần điểm sớm để gửi nhận xét) → không chờ mốc chấm: đợi vài phút
// sau lần nộp hộ cuối của bài tập đó (gom đủ cả loạt) rồi chấm gom luôn.
const teacherDelayMs = () => (Number(process.env.GRADING_TEACHER_DELAY_MIN) >= 0 ? Number(process.env.GRADING_TEACHER_DELAY_MIN) : 2) * 60_000;
const soonRuns = new Map(); // id bài tập → { at, first, maxWait, realtime, reason }
// Giờ trung tâm: đợi 10 phút sau bài nộp gần nhất (gom nhiều bài, phòng lệch giờ nộp), tối đa 15 phút kể từ bài đầu
const centerDelayMs = () => (Number(process.env.GRADING_CENTER_DELAY_MIN) > 0 ? Number(process.env.GRADING_CENTER_DELAY_MIN) : 10) * 60_000;
const centerMaxWaitMs = () => Math.max(centerDelayMs(), (Number(process.env.GRADING_CENTER_MAX_WAIT_MIN) > 0 ? Number(process.env.GRADING_CENTER_MAX_WAIT_MIN) : 15) * 60_000);
// Hẹn chấm gom SỚM 1 bài tập: gọi nhiều lần liên tiếp (nhiều bài nộp / nhiều lần bấm "chấm lại") thì lùi mốc
// để gom chung 1 đợt, nhưng không chờ quá 3 phút kể từ lần đầu.
// maxWaitMs: chờ lâu nhất bao lâu kể từ lần hẹn đầu tiên (mặc định 3 phút).
function queueSoon(hwId, delayMs, { realtime = false, urgent = false, reason = '', maxWaitMs = 3 * 60_000 } = {}) {
  const id = Number(hwId);
  const now = Date.now();
  const cur = soonRuns.get(id);
  if (cur && cur.timer) clearTimeout(cur.timer);
  const first = cur ? cur.first : now;
  const maxWait = Math.max(maxWaitMs, cur ? cur.maxWait || 0 : 0);
  const at = Math.min(now + delayMs, first + maxWait);
  const timer = setTimeout(() => { scheduleTick(); }, Math.max(0, at - now) + 20);
  if (timer.unref) timer.unref();
  soonRuns.set(id, {
    at,
    maxWait,
    first,
    realtime: !!(realtime || (cur && cur.realtime)),
    urgent: !!(urgent || (cur && cur.urgent)),
    reason: reason || (cur && cur.reason) || '',
    timer,
  });
  return at;
}

function ranBefore(db, key) {
  return !!db.prepare('SELECT 1 FROM grading_runs WHERE run_key=?').get(key);
}
function markRan(db, key) {
  db.prepare('INSERT OR IGNORE INTO grading_runs (run_key, ran_at) VALUES (?, ?)').run(key, new Date().toISOString());
}

// ── Phân tích 1 bài nộp: phần nào máy tự chấm, phần nào cần AI ───────────────────────────────
async function analyze(kind, K, sub, submissionId) {
  const subFiles = submissionFilenames(sub);
  const answerPath = sub.answer_file ? path.join(__dirname, '../../uploads', K.answerDir, sub.answer_file) : null;
  const subPaths = subFiles.map((name) => path.join(__dirname, '../../uploads', K.filesDir, name));
  const hasImages = subPaths.length > 0;
  let cfg = parsePartsConfig(sub.parts_config);

  // 0) Câu objective giáo viên ĐỂ TRỐNG đáp án → nhờ AI đọc từ FILE ĐÁP ÁN rồi ghép vào cfg.
  //    (đáp án giáo viên nhập tay luôn được ưu tiên; chỉ điền vào câu còn trống; đọc 1 lần cho cả bài tập)
  if (cfg && answerPath) {
    const missing = {
      multiple_choice: missingKeyIndices(cfg, 'multiple_choice'),
      true_false: missingKeyIndices(cfg, 'true_false'),
      short_answer: missingKeyIndices(cfg, 'short_answer'),
    };
    if (missing.multiple_choice.length || missing.true_false.length || missing.short_answer.length) {
      const cacheKey = `${kind}:${sub.hw_id}:${sub.answer_file}`;
      let extracted = answerKeyCache.get(cacheKey);
      if (extracted === undefined) {
        try {
          extracted = await extractAnswerKey(answerPath, cfg, missing);
          answerKeyCache.set(cacheKey, extracted);
          console.log(`[grading-queue] 📖 Đã đọc đáp án từ file cho bài #${sub.hw_id}`);
        } catch (e) {
          console.error(`[grading-queue] đọc đáp án từ file lỗi (#${submissionId}): ${e.message}`);
          extracted = null; // không cache lỗi để lần sau thử lại
        }
      }
      if (extracted) cfg = applyExtractedKeys(cfg, extracted);
    }
  }

  // 1) Chấm tự động (deterministic) các phần khách quan học sinh đã điền (cfg đã ghép đáp án)
  const det = scoreStructured(cfg || sub.parts_config, sub.structured_answers);

  // 2) Phần cần AI: pendingAi (HS không điền giao diện → AI dò trong ẢNH), aiKeyless (HS có điền nhưng cả
  //    phần chưa có đáp án → AI đọc FILE ĐÁP ÁN), tự luận (có ảnh); bài cũ (không cfg) → AI chấm toàn bộ.
  const aiFromImages = hasImages ? (det.pendingAi || []) : [];
  const aiFromAnswers = answerPath ? (det.aiKeyless || []) : [];
  const aiObjective = [...new Set([...aiFromImages, ...aiFromAnswers])];
  const essayEnabled = cfg ? partEnabled(cfg, 'essay') : !!sub.answer_file;
  const aiEssay = hasImages && essayEnabled;
  const needAi = aiObjective.length > 0 || aiEssay;
  // Phần chưa có đáp án mà KHÔNG có file đáp án (và không có ảnh) → không thể chấm tự động/AI
  const cannotGrade = (cfg ? (det.aiKeyless || []) : []).filter((k) => !aiObjective.includes(k));

  // Thang điểm THÔ phần AI phụ trách + phạm vi chấm
  let aiMax = sub.max_score;
  if (cfg) {
    aiMax = 0;
    aiObjective.forEach((k) => { aiMax += partMax(cfg, k); });
    if (aiEssay) aiMax += partMax(cfg, 'essay');
    aiMax = round2(aiMax);
  }
  const scope = cfg ? {
    multiple_choice: aiObjective.includes('multiple_choice'),
    true_false: aiObjective.includes('true_false'),
    short_answer: aiObjective.includes('short_answer'),
    essay: aiEssay,
  } : null;
  return { cfg, det, aiObjective, aiEssay, needAi, cannotGrade, aiMax: aiMax || sub.max_score, scope, answerPath, subPaths };
}

// Tạo hàm header(kết quả AI) truyền vào renderGradedPages để ghi điểm CẢ BÀI (gồm phần máy tự chấm) lên ảnh.
const AUTO_PART_LABEL = { multiple_choice: 'TN', true_false: 'ĐS', short_answer: 'TLN' };
function headerFor(sub, ctx) {
  const { cfg, det } = ctx;
  const autoParts = [];
  if (cfg && det && det.gradedParts) {
    Object.keys(AUTO_PART_LABEL).forEach((k) => {
      if (!det.gradedParts[k]) return;
      autoParts.push({ label: AUTO_PART_LABEL[k], points: round2((det.partScore && det.partScore[k]) || 0), max: partMax(cfg, k) });
    });
  }
  return (ai) => {
    const t = totalFor(sub, ctx, ai);
    return { ...t, totalMax: sub.max_score, autoParts };
  };
}

// Điểm cả bài từ kết quả phần AI ({ sumPts, sumMax, rubricTotal }; null = không có phần AI) — xem finalTotal
function totalFor(sub, ctx, ai) {
  return finalTotal({ cfg: ctx.cfg, det: ctx.det, ai: ai || null, aiMax: ctx.aiMax, maxScore: sub.max_score });
}

// ── Lưu kết quả (phần máy chấm + phần AI chấm) ─────────────────────────────────────────────
function finalize(kind, K, sub, submissionId, ctx, aiResult) {
  const db = getDb();
  const { cfg, det, aiEssay, needAi, cannotGrade } = ctx;
  const aiDetails = aiResult ? (aiResult.details || []).slice() : [];
  const aiFeedback = aiResult ? aiResult.feedback || '' : '';
  const aiMarks = aiResult ? aiResult.marks || null : null; // ảnh bài làm đã chấm + kết quả đối chiếu
  // Chi tiết AI vừa chấm (trước khi thêm các ghi chú "chưa có đáp án" bên dưới)
  const aiGradedDetails = aiDetails.slice();
  // Phần không thể chấm (chưa có đáp án & không có file đáp án) → ghi chú để giáo viên xử lý
  cannotGrade.forEach((k) => aiDetails.push({
    question: PART_LABELS[k] || k, status: 'partial',
    comment: 'Chưa có đáp án để chấm — hãy nhập đáp án các câu này hoặc tải File đáp án (PDF) để AI tự đọc.',
  }));

  // Điểm cả bài: cùng 1 hàm với điểm vẽ trên ảnh + nhãn "Chốt" (homeworkScoring.finalTotal)
  let { total } = totalFor(sub, ctx, aiResult ? aiResult.totals : null);
  let details = [...det.details, ...aiDetails];
  // Bài nộp không tự viết tay — ảnh chụp màn hình / lời giải in sẵn / ảnh chữ viết tay do AI tạo (cả 2 lần chấm AI đều
  // nhận ra) → 0 điểm CẢ BÀI, kể cả phần
  // máy tự chấm. Dòng đầu chi tiết có zero_all để "sửa đáp án → tự tính lại điểm" không cộng lại điểm cho bài này.
  let zeroAll = aiResult && aiResult.zero_all;
  // Giáo viên đã xác nhận bài KHÔNG tự viết tay → chấm lại vẫn 0 điểm cả bài
  if (!zeroAll && aiResult && kind === 'hw' && sub.handwriting_verdict === 'not_handwritten') {
    const { NOT_HANDWRITTEN_FEEDBACK } = require('./handwritingReview');
    zeroAll = { reason: 'not_handwritten', feedback: NOT_HANDWRITTEN_FEEDBACK, note: 'giáo viên đã xác nhận' };
  }
  let rawScore = null;
  let penaltyKind = null;
  if (zeroAll) {
    rawScore = total;
    penaltyKind = zeroAll.reason || 'not_handwritten';
    total = 0;
    details = [{
      question: 'Bài nộp', status: 'wrong', points: 0, zero_all: zeroAll.reason, raw_score: rawScore,
      comment: `Không phải bài tự viết tay trình bày${zeroAll.note ? ` (${zeroAll.note})` : ''} → 0 điểm cả bài.`,
    }, ...details.map((d) => ({ ...d, points: d.points != null ? 0 : d.points, status: 'wrong' }))];
  }
  // Nhận xét theo MẪU (KHÔNG dùng AI), mức theo điểm cả bài + chủ đề bài (overview soạn sẵn 1 lần).
  let rubric = null;
  try { rubric = sub.feedback_rubric ? JSON.parse(sub.feedback_rubric) : null; } catch { rubric = null; }
  const topic = rubric && rubric.overview;
  const objMaxPts = ['multiple_choice', 'true_false', 'short_answer']
    .reduce((s, k) => s + (det.gradedParts[k] ? partMax(cfg, k) : 0), 0);
  let feedback;
  if (cfg ? partEnabled(cfg, 'essay') : aiEssay) {
    // Câu sai theo LOẠI LỖI (tính toán / lập luận / đọc đề / kiến thức / kết luận), gộp nhãn "5abc, 6b"
    const pct10 = sub.max_score > 0 ? (total / sub.max_score) * 10 : 0;
    feedback = composeEssayFeedback(pct10, mergeAiObjectiveStats(det.partStats, aiGradedDetails), topic,
      essayDetailsOf(aiGradedDetails), { essayNotSubmitted: !aiEssay });
  } else {
    const detFeedback = objMaxPts > 0 ? composeAutoFeedback((det.score / objMaxPts) * 10, det.partStats, topic) : '';
    feedback = [detFeedback, aiFeedback].filter(Boolean).join(' ') || `Tổng điểm: ${total}/${sub.max_score}.`;
  }

  if (zeroAll) feedback = zeroAll.feedback;

  deferredSince.delete(`${kind}:${submissionId}`);
  if (kind === 'hw') clearUrgent(submissionId);
  removeGradedFiles(sub.graded_pages); // ảnh chấm của lần chấm trước (chấm lại) không còn dùng
  if (kind === 'hw') {
    db.prepare(`UPDATE ${K.table} SET score=?,raw_score=?,penalty_kind=?,feedback=?,grading_details=?,graded_pages=?,graded_at=?,graded_by_ai=?,handwriting_restore=NULL,grading_status='done' WHERE id=?`)
      .run(total, rawScore, penaltyKind, feedback, JSON.stringify(details), aiMarks ? JSON.stringify(aiMarks) : null, new Date().toISOString(), needAi ? 1 : 0, submissionId);
  } else {
    db.prepare(`UPDATE ${K.table} SET score=?,feedback=?,grading_details=?,graded_pages=?,graded_at=?,graded_by_ai=?,grading_status='done' WHERE id=?`)
      .run(total, feedback, JSON.stringify(details), aiMarks ? JSON.stringify(aiMarks) : null, new Date().toISOString(), needAi ? 1 : 0, submissionId);
  }
  // Phát hiện chép bài giữa các bạn cùng bài tập (lỗi không làm hỏng việc chấm). Bài 0 điểm vì không tự viết tay:
  // dùng chi tiết TRƯỚC khi đổi 0 điểm để biết câu nào em làm sai thật.
  if (kind === 'hw') {
    try {
      const cc = require('./copyCheck');
      cc.onGraded(db, { sub, submissionId, aiResult, details: zeroAll ? [...det.details, ...aiGradedDetails] : details });
      cc.applyConfirmedPenalties(db, submissionId);
    } catch (e) { console.warn(`[grading-queue] kiểm tra chép bài #${submissionId} lỗi: ${e.message}`); }
  }
  if (K.settle) K.settle(db, submissionId); // nộp nhiều lần → giữ lần có điểm cao nhất
  console.log(`[grading-queue] ✅ Đã chấm ${kind} #${submissionId}: ${total}/${sub.max_score}${needAi ? ' (auto+AI)' : ' (auto)'}`);
  return { score: total, feedback, details };
}

// ── Chấm lỗi: hết lượt mọi key → không tính lần thử, hẹn lại; lỗi khác → thử lại / đánh dấu thất bại ──
let scheduledRetryAt = 0; // chấm gom gặp hết lượt → chạy lại các bài đang chờ vào lúc này
let scheduledRetryFast = false; // có bài của đợt ưu tiên bị hoãn → đợt chạy lại cũng là ưu tiên (gọi nhanh)
function handleFail(kind, K, sub, submissionId, err, { scheduled = false, fast = false, urgent = false } = {}) {
  const db = getDb();
  const waitStatus = scheduled ? 'scheduled' : 'pending';
  const isUrgent = urgent || (kind === 'hw' && urgentIds.has(Number(submissionId)));
  if (err.quota || err.overloaded) {
    db.prepare(`UPDATE ${K.table} SET grading_status=?, grading_attempts=MAX(0,COALESCE(grading_attempts,1)-1) WHERE id=?`).run(waitStatus, submissionId);
    const dk = `${kind}:${submissionId}`;
    if (!deferredSince.has(dk)) deferredSince.set(dk, Date.now());
    // Hẹn đúng lúc sớm nhất có key × model dùng lại được (tối thiểu 1 phút, tối đa 6 giờ), nhưng không quá
    // lúc hết thời gian chờ model chính xác (khi đó chấm bằng model dự phòng)
    let delay = Math.min(6 * 3600_000, Math.max(60_000, (err.retryAt || 0) - Date.now() || QUOTA_RETRY_MS));
    // Bài gấp lỗi quá tải trong 30 phút đầu → thử lại sau 2 phút thay vì 10 phút (chỉ overloaded, không phải quota)
    if (err.overloaded && !err.quota && isUrgent && Date.now() - deferredSince.get(dk) < 30 * 60_000) {
      delay = Math.min(delay, 2 * 60_000);
    }
    // Chưa hết thời gian chờ tầng mạnh → hẹn sớm hơn để lúc đó dùng tầng dự phòng. Đã quá (hoặc tầng mạnh hết lượt
    // ngày → đã dùng dự phòng) thì KHÔNG rút ngắn: trước đây thành hẹn 1 phút → cả hàng chờ quay vòng mỗi phút tới 15h
    const capAt = deferredSince.get(dk) + preciseWaitMs(fast);
    if (capAt > Date.now() && !preciseExhausted()) delay = Math.min(delay, capAt - Date.now() + 5_000);
    delay = Math.max(60_000, delay);
    if (scheduled) {
      scheduledRetryAt = scheduledRetryAt ? Math.min(scheduledRetryAt, Date.now() + delay) : Date.now() + delay;
      if (fast) scheduledRetryFast = true;
    } else {
      quotaBlockedUntil = Date.now() + delay;
      setTimeout(() => enqueue(submissionId, kind), delay);
    }
    console.warn(`[grading-queue] ${err.overloaded ? 'Model chấm đang quá tải' : 'Mọi API key đã hết lượt model chấm'} → chấm lại ${kind} #${submissionId} sau ${Math.round(delay / 60000)} phút`);
    return;
  }
  const attempts = (sub.grading_attempts || 0) + 1;
  const status = attempts >= MAX_ATTEMPTS ? 'failed' : waitStatus;
  db.prepare(`UPDATE ${K.table} SET grading_status=? WHERE id=?`).run(status, submissionId);
  if (status === 'failed') {
    if (kind === 'hw') clearUrgent(submissionId);
    console.error(`[grading-queue] ❌ Bài ${kind} #${submissionId} thất bại sau ${attempts} lần thử.`);
  }
  else if (scheduled) scheduledRetryAt = scheduledRetryAt || Date.now() + 10 * 60_000;
  else setTimeout(() => enqueue(submissionId, kind), RETRY_DELAY_MS); // thử lại sau một lúc (không chặn hàng đợi)
}

// Kiểm tra chung trước khi chấm. Trả về { sub } nếu chấm được, hoặc { result } nếu đã xử lý xong.
function precheck(K, kind, submissionId, force) {
  const db = getDb();
  const sub = K.load(db, submissionId);
  if (!sub) return { result: null };
  // Không có đáp án nào (file tự luận lẫn key objective/HSA) → không chấm tự động được, để giáo viên chấm tay
  if (!needsAiGrading(sub)) {
    db.prepare(`UPDATE ${K.table} SET grading_status=NULL WHERE id=?`).run(submissionId);
    return { result: null };
  }
  // HSA: chấm hoàn toàn tự động (không AI, không quy đổi thang điểm)
  if (sub.exam_type === 'hsa') return { result: gradeHsaSubmission(db, K, sub, submissionId) };
  // Phải có ít nhất bài làm: file ảnh/PDF HOẶC đáp án có cấu trúc đã điền
  if (submissionFilenames(sub).length === 0 && !sub.structured_answers) {
    db.prepare(`UPDATE ${K.table} SET grading_status=NULL WHERE id=?`).run(submissionId);
    return { result: null };
  }
  if (!force && (sub.grading_attempts || 0) >= MAX_ATTEMPTS) {
    if (kind === 'hw') clearUrgent(submissionId);
    db.prepare(`UPDATE ${K.table} SET grading_status='failed' WHERE id=?`).run(submissionId);
    return { result: null };
  }
  return { sub };
}

// Chấm 1 bài nộp rồi lưu kết quả.
// force=true (giáo viên chấm lại): bỏ qua giới hạn số lần thử, chấm NGAY (không chờ lịch chấm gom).
// Trả về kết quả chấm (null nếu bài được xếp chờ chấm gom); ném lỗi nếu chấm thất bại.
async function gradeRecord(kind, submissionId, { force = false } = {}) {
  const K = KINDS[kind];
  if (!K) return null;
  const db = getDb();
  const urgent = force || kind === 'mock'; // có người đang chờ kết quả
  const pre = precheck(K, kind, submissionId, force);
  if (!pre.sub) return pre.result;
  const sub = pre.sub;

  let ctx;
  try {
    ctx = await analyze(kind, K, sub, submissionId);
  } catch (err) {
    handleFail(kind, K, sub, submissionId, err);
    throw err;
  }
  console.log(`[grading-queue] #${submissionId} det=${ctx.det.score} pendingAi=[${ctx.det.pendingAi}] aiKeyless=[${ctx.det.aiKeyless}] needAi=${ctx.needAi}`);

  // Cần AI + đang chạy lịch chấm gom → chờ tới đợt chấm (mốc chấm / trước hạn nộp), không tốn lượt gọi ngay.
  // Bài thi thử (kind 'mock', của học sinh hay khách) KHÔNG qua đây: luôn chấm ngay.
  if (ctx.needAi && kind === 'hw' && !force && scheduleMode() === 'daily') {
    db.prepare(`UPDATE ${K.table} SET grading_status='scheduled' WHERE id=?`).run(submissionId);
    if (sub.submitted_by) {
      queueSoon(sub.hw_id, teacherDelayMs(), { realtime: true, reason: `giáo viên nộp hộ bài #${sub.hw_id}` }); // gom đủ cả loạt
      console.log(`[grading-queue] ⏳ Bài nộp hộ #${submissionId} → chấm gom sau ${Math.round(teacherDelayMs() / 60000)} phút`);
    } else if (inCenterHours() && dueToday(sub.due_date)) {
      queueSoon(sub.hw_id, centerDelayMs(), { realtime: true, reason: `giờ trung tâm — bài #${sub.hw_id} đến hạn hôm nay`, maxWaitMs: centerMaxWaitMs() });
      console.log(`[grading-queue] ⚡ Bài nộp #${submissionId} (đến hạn hôm nay, giờ trung tâm) → chấm gom sau ~${Math.round(centerDelayMs() / 60000)} phút`);
    } else {
      console.log(`[grading-queue] ⏳ Bài nộp #${submissionId} chờ đợt chấm gom (${new Date(nextGradingAt(sub.due_date)).toLocaleString('vi-VN', { timeZone: VN_TZ })})`);
    }
    return null;
  }

  // Đánh dấu đang chấm + tăng số lần thử
  const activeKey = `${kind}:${submissionId}`;
  db.prepare(`UPDATE ${K.table} SET grading_status='grading', grading_attempts=COALESCE(grading_attempts,0)+1 WHERE id=?`).run(submissionId);
  active.add(activeKey);
  try {
    let aiResult = null;
    if (ctx.needAi) {
      aiResult = await gradeSubmission(ctx.answerPath, ctx.subPaths, ctx.aiMax, sub.grading_note, {
        partsConfig: ctx.cfg || sub.parts_config, // cfg đã ghép đáp án để AI có sẵn key
        scope: ctx.scope,
        studentAnswers: sub.structured_answers,
        annotatePrefix: `${kind}_${submissionId}_${Date.now()}`, // vẽ đúng/sai lên ảnh bài làm
        // Giáo viên bấm "chấm lại" / khách thi thử đang chờ kết quả → gọi thường; chấm nền → Batch (rẻ 50%)
        realtime: urgent,
        urgent,
        // Khách thi thử: chấm NGAY — model chính xác nhất trước, quá tải thì dùng luôn model dự phòng (gắn cờ)
        models: kind === 'mock' ? gradingModels() : modelsForRun(pastPreciseWait(kind, submissionId, force)),
        // Sổ kinh nghiệm chấm (giáo viên đã sửa AI) + lỗi hay gặp của đề (chỉ với bài tập của lớp)
        lessons: lessonsFor(db, kind === 'hw' ? sub.hw_id : null),
        hints: kind === 'hw' ? commonErrorHints(db, sub.hw_id) : [],
        header: headerFor(sub, ctx),
        trustHandwriting: sub.handwriting_verdict === 'handwritten',
      });
    }
    return finalize(kind, K, sub, submissionId, ctx, aiResult);
  } catch (err) {
    handleFail(kind, K, sub, submissionId, err, { fast: urgent, urgent });
    throw err;
  } finally {
    active.delete(activeKey);
  }
}

// ── Chạy 1 đợt chấm gom: các bài đang chờ (của 1 bài tập hoặc tất cả) → nhóm theo bài tập → chấm ──
// Nhiều đợt có thể chạy cùng lúc (mỗi bài tập 1 đợt + đợt chung theo mốc chấm); mỗi bài nộp được "nhận" (scheduled →
// grading) trước khi chấm nên không bao giờ bị 2 đợt chấm trùng.
const runningRuns = new Set(); // 'all' | 'hw:<id>'
const isRunning = (key) => runningRuns.has(key);
// Đợt chấm chung (mọi bài tập) nhận tối đa GRADING_RUN_MAX bài (mặc định 60) rồi chạy tiếp đợt sau ngay khi xong:
// đợt ngắn → bài mới nộp trong lúc đang chấm (vd bài nộp hộ) được xếp vào đợt kế tiếp sau vài phút, không phải chờ
// một đợt khổng lồ (hàng trăm bài, cả tiếng) chạy xong.
const runBatchMax = () => Math.max(10, Number(process.env.GRADING_RUN_MAX) || 60);

// Còn cặp key × model chấm nào dùng được trong ~1 phút tới không (khung thả phanh ban đêm dùng để chạy tiếp)
// Tầng mạnh hết lượt mà chỉ còn tầng dự phòng → chỉ chạy khi đã có bài chờ đủ lâu để được dùng tầng dự phòng
// (nếu không, mỗi phút đợt ban đêm nhận vài chục bài, xử lý ảnh xong mới biết "không có model" → phí CPU vô ích)
function modelsAvailableSoon() {
  try {
    const soon = Date.now() + 60_000;
    if (aiKeys.nextAvailableAt(preciseModels()) <= soon) return true;
    if (aiKeys.nextAvailableAt(gradingModels()) > soon) return false;
    if (preciseExhausted()) return true;
    const wait = preciseWaitMs(true);
    for (const [k, t] of deferredSince) if (k.startsWith('hw:') && Date.now() - t >= wait) return true;
    return false;
  } catch { return true; }
}

async function runScheduledGrading({ homeworkId = null, reason = '', realtime = false, urgent = false } = {}) {
  const lockKey = homeworkId ? (urgent ? `hw-urgent:${homeworkId}` : `hw:${homeworkId}`) : 'all';
  if (runningRuns.has(lockKey)) return { skipped: true };
  runningRuns.add(lockKey);
  const fast = !!(realtime || urgent); // đợt ưu tiên
  if (fast) priorityActive += 1;
  const K = KINDS.hw;
  const db = getDb();
  let graded = 0, failed = 0;
  let claimed = [];
  try {
    const claimStmt = db.prepare(`UPDATE ${K.table} SET grading_status='grading' WHERE id=? AND grading_status='scheduled'`);
    const seen = new Set(); // bài đã nhận trong đợt này (bài chấm hỏng quay về 'scheduled' không bị nhận lại ngay)
    // Nhận bài + phân tích + chia nhóm. Bài CHƯA có điểm trước (bài đã có điểm đang chờ chấm lại — vd. từng chấm bằng
    // model bị cấm — để cuối), trong đó bài giáo viên nộp hộ trước (giáo viên đang chờ), rồi tới bài có HẠN CẦN CÓ
    // ĐIỂM sớm hơn (gradeDeadlines: ≤ 1 tuần từ hôm giao / hạn nộp), rồi bài nộp sớm hơn
    const takeChunks = async (first) => {
      const ids = db.prepare(`SELECT s.id, s.submitted_at, (s.graded_at IS NOT NULL) AS regrade, (s.submitted_by IS NULL) AS byStudent,
          h.created_at, h.due_date
        FROM submissions s LEFT JOIN homework h ON h.id = s.homework_id
        WHERE s.grading_status='scheduled'${homeworkId ? ' AND s.homework_id=?' : ''}`)
        .all(...(homeworkId ? [homeworkId] : []))
        .filter((r) => !seen.has(r.id))
        .map((r) => ({ ...r, target: gradeDeadlines(r.created_at, r.due_date).target }))
        .sort((a, b) => ((urgentIds.has(b.id) ? 1 : 0) - (urgentIds.has(a.id) ? 1 : 0)) || byGradingPriority(a, b))
        .map((r) => r.id)
        .slice(0, homeworkId ? undefined : runBatchMax());
      const got = ids.filter((id) => {
        if (claimStmt.run(id).changes !== 1) return false;
        seen.add(id);
        active.add(`hw:${id}`);
        claimed.push(id);
        return true;
      });
      if (!got.length) return [];
      console.log(`[grading-queue] 🗂️ ${first ? 'Đợt chấm gom' : 'Đợt chấm gom — nhận thêm'} (${reason || 'thủ công'}${realtime ? ', gọi nhanh' : ''}): ${got.length} bài`);

      // Phân tích từng bài; bài nào không còn cần AI thì lưu luôn
      const items = [];
      for (const id of got) {
        const pre = precheck(K, 'hw', id, false);
        if (!pre.sub) continue;
        try {
          const ctx = await analyze('hw', K, pre.sub, id);
          if (!ctx.needAi) { finalize('hw', K, pre.sub, id, ctx, null); graded++; active.delete(`hw:${id}`); continue; }
          items.push({ id, sub: pre.sub, ctx });
        } catch (err) {
          handleFail('hw', K, pre.sub, id, err, { scheduled: true });
          failed++;
          active.delete(`hw:${id}`);
        }
      }

      // Nhóm: cờ gấp + cùng bài tập + cùng phạm vi chấm + cùng thang điểm phần AI → nhóm gấp chạy trước
      const groups = new Map();
      let urgentTotal = 0;
      items.forEach((it) => {
        const isUrg = urgentIds.has(Number(it.id)); // chỉ bài được bấm; bài khác cùng bài tập chấm ưu tiên như cũ
        if (isUrg) urgentTotal += 1;
        const key = [isUrg ? 1 : 0, it.sub.hw_id, it.sub.answer_file, it.ctx.aiMax, JSON.stringify(it.ctx.scope)].join('|');
        if (!groups.has(key)) groups.set(key, { urgent: isUrg, list: [] });
        groups.get(key).list.push(it);
      });
      const urgentOut = [];
      const normalOut = [];
      // Số bài mỗi lượt gọi: gom ĐỦ tối đa N em cùng bài tập mỗi lượt (mỗi đợt chấm tốn 3 lượt gọi dù 1 hay 3 em →
      // gom đủ thì lượt Gemini miễn phí chấm được nhiều bài hơn, ít bài phải sang Claude). Riêng bài GẤP chia theo
      // urgentGroupSize(tổng bài gấp, số key) để tận dụng nhiều key cho nhanh.
      const fastMax = Math.max(1, Math.min(5, Number(process.env.GRADING_FAST_GROUP_MAX) || 3));
      const n = fast ? fastMax : groupSize();
      const urgentN = urgentGroupSize(urgentTotal, usable);
      groups.forEach((g) => {
        const chunksOf = splitEven(g.list, g.urgent ? urgentN : n);
        chunksOf.forEach((c) => { c.urgent = g.urgent; });
        (g.urgent ? urgentOut : normalOut).push(...chunksOf);
      });
      const out = [...urgentOut, ...normalOut];
      console.log(`[grading-queue] Chia ${items.length} bài → ${out.length} lượt gọi × ≤${urgentTotal ? urgentN : n} bài, ${usable} key còn lượt${fast ? ' (ưu tiên)' : ''}`);
      return out;
    };

    // Số "chỗ" chạy cùng lúc = số key còn lượt model mạnh × số nhóm mỗi key gánh (GRADING_PARALLEL_PER_KEY, mặc định 2)
    // Đếm cả key sẽ hồi lượt trong 1 phút tới: đợt chạy đúng lúc reset quota ngày (≈15:00) mà chỉ đếm key đang dùng
    // được thì cả đợt 60 bài chỉ chạy 1–2 làn dù nửa phút sau đủ 14 key (06/12/2026)
    const usable = Math.max(aiKeys.usableKeyCount(gradingModels(), Date.now() + 60_000), 1);
    const perKey = Math.max(1, Number(process.env.GRADING_PARALLEL_PER_KEY) || 2);
    const maxPar = fast
      // ưu tiên: nhiều nhóm chạy cùng lúc, chia đều qua các key (mặc định 8). Ảnh bài làm giải mã trong tiến trình
      // con (gradingPages) nên mỗi nhóm chỉ giữ vài MB ảnh JPEG đã thu nhỏ trong RAM server.
      ? Math.max(1, Number(process.env.GRADING_FAST_MAX_PARALLEL) || Math.max(8, usable))
      : Math.max(1, Number(process.env.GRADING_MAX_PARALLEL) || Math.max(3, usable));
    // Mặc định: mỗi key còn lượt 1 nhóm chạy cùng lúc (14 key → 14 nhóm). Mỗi cặp key × model chỉ 1 lượt cùng lúc
    // (aiKeys.busy) nên nhóm nào thấy model chính đang bận / hết lượt thì dùng model mạnh kế tiếp trên key rảnh.
    const slots = Math.max(1, Math.min(maxPar, usable * perKey));

    const chunks = await takeChunks(true);
    if (!claimed.length) return { graded: 0 };
    let groupsRun = 0;

    const runChunk = async (chunk) => {
      groupsRun++;
      const chunkUrgent = !!chunk.urgent;
      // Đợt thường nhường đợt ưu tiên: chờ các đợt ưu tiên chấm xong mới gọi tiếp (không tranh lượt / key)
      while (!fast && !chunkUrgent && priorityActive > 0) await new Promise((r) => setTimeout(r, 5000));
      const first = chunk[0];
      // Tính 1 lần thử khi nhóm THỰC SỰ bắt đầu chấm (trước đây tính cho cả đợt ngay lúc nhận bài → server khởi động
      // lại giữa đợt thì mọi bài trong đợt, kể cả bài chưa tới lượt, đều mất 1 lần thử)
      const inc = db.prepare(`UPDATE ${K.table} SET grading_attempts=COALESCE(grading_attempts,0)+1 WHERE id=?`);
      chunk.forEach((it) => inc.run(it.id)); // it.sub giữ số cũ: handleFail tự +1 khi tính
      let results;
      try {
        results = await gradeGroup({
          answerFilePath: first.ctx.answerPath,
          maxScore: first.ctx.aiMax,
          gradingNote: first.sub.grading_note,
          partsConfig: first.ctx.cfg || first.sub.parts_config,
          scope: first.ctx.scope,
          realtime: realtime || chunkUrgent, // chấm gấp / ưu tiên → gọi thường; đợt khác → Batch nếu có (rẻ 50%)
          urgent: chunkUrgent,
          models: modelsForRun(chunk.every((it) => pastPreciseWait('hw', it.id, fast || chunkUrgent))),
          lessons: lessonsFor(db, first.sub.hw_id),
          // Lỗi hay gặp tính lại trước MỖI nhóm: nhóm sau được hưởng thống kê từ các nhóm đã chấm xong
          hints: commonErrorHints(db, first.sub.hw_id),
        }, chunk.map((it) => ({
          files: it.ctx.subPaths,
          studentAnswers: it.sub.structured_answers,
          annotatePrefix: `hw_${it.id}_${Date.now()}`,
          header: headerFor(it.sub, it.ctx),
          trustHandwriting: it.sub.handwriting_verdict === 'handwritten',
        })));
      } catch (err) {
        results = chunk.map(() => ({ ok: false, error: err }));
      }
      chunk.forEach((it, i) => {
        const r = results[i];
        if (r && r.ok) {
          try { finalize('hw', K, it.sub, it.id, it.ctx, r); graded++; } catch (e) { handleFail('hw', K, it.sub, it.id, e, { scheduled: true, fast: fast || chunkUrgent, urgent: chunkUrgent }); failed++; }
        } else {
          handleFail('hw', K, it.sub, it.id, (r && r.error) || new Error('Không có kết quả'), { scheduled: true, fast: fast || chunkUrgent, urgent: chunkUrgent });
          failed++;
        }
        // Xong bài này → bỏ khỏi "đang chấm" ngay (đợt ban đêm chạy hàng giờ; giáo viên bấm chấm lại vẫn nhận)
        active.delete(`hw:${it.id}`);
      });
    };
    // Chạy SONG SONG nhiều nhóm (mỗi nhóm = 2 lượt gọi song song để đối chiếu). Các nhóm được xoay vòng sang key
    // khác nhau (aiKeys.keysFor); chạm giới hạn phút / quá tải thì tự đổi key, đổi model (geminiClient.generateJson).
    // Đợt chung ban đêm (khung thả phanh): phát hết nhóm của đợt mà còn bài chờ → làn nào rảnh thì NHẬN THÊM bài ngay,
    // không đợi vài nhóm chậm nhất của đợt chạy xong (trước đây cuối mỗi đợt ~15–20 phút phần lớn key ngồi không).
    const queueChunks = chunks.slice();
    let refilling = null;
    // Không dựa vào scheduledRetryAt (1 bài lỗi lẻ cũng đặt hẹn 10–30 phút → cả hàng đứng): chỉ dừng nhận thêm khi
    // thật sự không còn cặp key × model nào dùng được trong 1 phút tới
    const canRefill = () => !homeworkId && fast && inOpenHours(Date.now()) && graded > 0 && modelsAvailableSoon();
    const nextChunk = async () => {
      for (;;) {
        if (queueChunks.length) return queueChunks.shift();
        if (!canRefill()) return null;
        if (!refilling) refilling = takeChunks(false).then((cs) => { queueChunks.push(...cs); return cs.length; }).finally(() => { refilling = null; });
        if (!(await refilling) && !queueChunks.length) return null;
      }
    };
    const parallel = canRefill() || fast ? slots : Math.max(1, Math.min(slots, chunks.length));
    await Promise.all(Array.from({ length: parallel }, async () => { for (let c = await nextChunk(); c; c = await nextChunk()) await runChunk(c); }));
    console.log(`[grading-queue] 🗂️ Xong đợt chấm gom (${parallel} nhóm chạy song song): ${graded} bài đã chấm, ${failed} bài chưa chấm được (${groupsRun} lượt nhóm)`);
    return { graded, failed, groups: groupsRun };
  } finally {
    claimed.forEach((id) => active.delete(`hw:${id}`));
    runningRuns.delete(lockKey);
    // Đợt chung đã chạy đủ giới hạn mà vẫn còn bài chờ → chạy đợt kế tiếp ngay (scheduleTick nhặt trong ≤30 giây)
    // (chỉ khi đợt này chấm được bài — hết lượt mọi model thì chờ giờ hẹn của handleFail, không quay vòng)
    if (!homeworkId && claimed.length >= runBatchMax() && graded > 0
      && db.prepare("SELECT 1 FROM submissions WHERE grading_status='scheduled' LIMIT 1").get()) {
      scheduledRetryAt = scheduledRetryAt ? Math.min(scheduledRetryAt, Date.now() + 5_000) : Date.now() + 5_000;
      if (fast) scheduledRetryFast = true;
    }
    if (fast) priorityActive = Math.max(0, priorityActive - 1);
  }
}

// Giáo viên bấm "AI chấm lại" (có thể bấm nhiều bài liên tiếp): xếp bài vào hàng, các bài bấm trong ~8 giây
// được gom chấm chung, gọi gấp song song nhiều key.
function queueRegrade(submissionId) {
  const db = getDb();
  const sub = db.prepare('SELECT id, homework_id FROM submissions WHERE id=?').get(submissionId);
  if (!sub) return null;
  // Chỉ bỏ qua khi bài đang được CHẤM THẬT trong tiến trình này; bài kẹt 'grading' (mồ côi) vẫn chấm lại được
  if (!active.has(`hw:${sub.id}`)) {
    db.prepare("UPDATE submissions SET grading_status='scheduled', grading_attempts=0 WHERE id=?").run(submissionId);
  }
  markUrgent(sub.id);
  return queueSoon(sub.homework_id, 8_000, { realtime: true, urgent: true, reason: `giáo viên bấm chấm lại bài #${sub.homework_id}` });
}
const soonAt = (homeworkId) => { const e = soonRuns.get(Number(homeworkId)); return e ? e.at : null; };

// Mỗi 30 giây: đợt chấm sớm đã hẹn (nộp hộ / chấm lại / giờ trung tâm), giờ chấm gom hằng ngày, trước hạn nộp,
// hết thời gian chờ quota → chạy đợt chấm (chạy nền, không chờ nhau; mỗi bài tập tối đa 1 đợt cùng lúc).
const centerLaunched = new Map(); // id bài tập → lần chạy giờ trung tâm gần nhất (tránh gọi dồn khi đang hết lượt)
function launch(opts) {
  runScheduledGrading(opts).catch((e) => console.error('[grading-queue] đợt chấm lỗi:', e.message));
}
async function scheduleTick() {
  try {
    const db = getDb();
    const now = Date.now();
    // 0) Đợt chấm sớm đã hẹn (nộp hộ / giáo viên bấm chấm lại / giờ trung tâm) — chạy ở mọi chế độ
    for (const [hwId, e] of soonRuns) {
      const busy = e.urgent ? isRunning(`hw-urgent:${hwId}`) : isRunning(`hw:${hwId}`);
      if (now >= e.at && !busy && modelsAvailableSoon()) { // hết lượt mọi model → giữ hẹn, chờ có lượt
        if (e.timer) clearTimeout(e.timer);
        soonRuns.delete(hwId);
        launch({ homeworkId: hwId, reason: e.reason, realtime: e.realtime, urgent: !!e.urgent });
      }
    }
    if (scheduleMode() !== 'daily') return;
    // 1) Giờ hoạt động của trung tâm: bài đến hạn nộp HÔM NAY, hoặc tới / quá HẠN CẦN CÓ ĐIỂM (giao đã ~1 tuần, kể cả
    //    bài không đặt hạn nộp) mà còn bài chờ → chấm luôn (ưu tiên, gọi nhanh)
    if (inCenterHours(now)) {
      const endToday = vnDayStart(now) + DAY_MS;
      db.prepare(`SELECT DISTINCT h.id, h.due_date, h.created_at FROM homework h JOIN submissions s ON s.homework_id=h.id
        WHERE s.grading_status='scheduled'`).all()
        .map((r) => ({ ...r, target: gradeDeadlines(r.created_at, r.due_date).target }))
        .filter((r) => (dueToday(r.due_date, now) || r.target < endToday)
          && !soonRuns.has(r.id) && !isRunning(`hw:${r.id}`) && now - (centerLaunched.get(r.id) || 0) > centerMaxWaitMs())
        .forEach((r) => {
          centerLaunched.set(r.id, now);
          const why = dueToday(r.due_date, now) ? 'đến hạn hôm nay' : r.target < now ? 'đã quá 1 tuần từ hôm giao' : 'tròn 1 tuần từ hôm giao';
          queueSoon(r.id, centerDelayMs(), { realtime: true, reason: `giờ trung tâm — bài #${r.id} ${why}`, maxWaitMs: centerMaxWaitMs() });
        });
    }
    // 2) Mốc chấm (mọi ngày 18:00–22:00 mỗi 15 phút, T2–T7 18:20, Chủ nhật mỗi 30 phút): mốc gần nhất đã qua mà chưa chạy → chấm (chạy bù nếu server
    //    ngủ đúng mốc, kể cả mốc hôm trước). Gọi thường, KHÔNG dùng Batch: lô Batch có thể chờ hàng giờ, server
    //    gói free ngủ giữa chừng là mất cả đợt, còn mốc chấm cần có điểm trước giờ học.
    const slot = lastSlotAt(now);
    if (slot != null && !isRunning('all') && modelsAvailableSoon()) { // hết lượt → chưa đánh dấu, có lượt mới chạy bù
      const key = `slot:${new Date(slot).toISOString()}`;
      if (!ranBefore(db, key)) {
        markRan(db, key);
        launch({ reason: `mốc chấm ${fmtSlot(slot)}`, realtime: true });
      }
    }
    // 2b) Khung thả phanh (đêm): còn bài chờ → chạy đợt chấm ngay, xong đợt này thì đợt sau nhặt tiếp bài mới
    //     Đợt trước hết lượt mọi model (đã hẹn giờ chạy lại) → chờ tới giờ hẹn, không chạy vòng vô ích mỗi phút
    if (inOpenHours(now) && !isRunning('all') && now - openLaunchedAt > 60_000 && modelsAvailableSoon()
      && db.prepare("SELECT 1 FROM submissions WHERE grading_status='scheduled' LIMIT 1").get()) {
      openLaunchedAt = now;
      launch({ reason: 'khung chấm liên tục', realtime: true });
    }
    // 3) Trước hạn nộp N phút: chấm riêng các bài đang chờ của bài tập đó
    const dues = db.prepare(`SELECT DISTINCT h.id, h.due_date FROM homework h JOIN submissions s ON s.homework_id=h.id
      WHERE s.grading_status='scheduled' AND h.due_date IS NOT NULL`).all();
    for (const d of dues) {
      const at = Date.parse(d.due_date) - predueMinutes() * 60_000;
      const key = `predue:${d.id}:${d.due_date}`;
      if (Number.isFinite(at) && now >= at && !ranBefore(db, key) && !isRunning(`hw:${d.id}`) && modelsAvailableSoon()) {
        markRan(db, key);
        launch({ homeworkId: d.id, reason: `trước hạn nộp bài #${d.id}`, realtime: true });
      }
    }
    // 4) Đợt trước gặp hết lượt / lỗi tạm thời → chạy lại khi đã tới giờ hẹn
    if (scheduledRetryAt && now >= scheduledRetryAt && !isRunning('all')) {
      // Chưa có model nào dùng được (vd mọi key hết lượt ngày) → dời hẹn tới lúc có, không nhận bài rồi trả lại
      if (!modelsAvailableSoon()) {
        scheduledRetryAt = Math.max(now + 60_000, aiKeys.nextAvailableAt(gradingModels()));
        return;
      }
      const realtime = scheduledRetryFast;
      scheduledRetryAt = 0;
      scheduledRetryFast = false;
      launch({ reason: 'chấm lại bài còn chờ (quá tải/hết lượt/lỗi tạm thời)', realtime });
    }
  } catch (err) {
    console.error('[grading-queue] lịch chấm gom lỗi:', err.message);
  }
}

// Bài kẹt 'grading' mà tiến trình này không chấm (server khởi động lại giữa đợt chấm: deploy, hoặc tiến trình bị
// tắt vì hết RAM) → đưa về 'pending' để chấm lại. Lần bị cắt ngang VẪN tính 1 lần thử: nếu chính bài đó làm sập
// server thì sau MAX_ATTEMPTS lần nó thành 'failed' (giáo viên thấy "Lỗi", bấm chấm lại / chấm tay) thay vì làm sập
// server lặp lại mãi.
function recoverOrphans() {
  const db = getDb();
  for (const [kind, K] of Object.entries(KINDS)) {
    const rows = db.prepare(`SELECT id FROM ${K.table} WHERE grading_status='grading'`).all();
    const orphans = rows.filter((r) => !active.has(`${kind}:${r.id}`));
    if (!orphans.length) continue;
    // Bài tập (hw) chấm gom → về thẳng 'scheduled' cho đợt chạy lại nhặt. Trước đây về 'pending': bài đã đủ số lần
    // thử thì không bao giờ được quét lại → giáo viên thấy "Đang chấm..." mãi. Đủ số lần thử → 'failed' (giáo viên
    // thấy "Lỗi", bấm chấm lại / chấm tay).
    const hwDaily = kind === 'hw' && scheduleMode() === 'daily';
    const reset = db.prepare(`UPDATE ${K.table} SET grading_status=CASE WHEN COALESCE(grading_attempts,0) >= ? THEN 'failed' ELSE ? END
      WHERE id=? AND grading_status='grading'`);
    orphans.forEach((r) => reset.run(MAX_ATTEMPTS, hwDaily ? 'scheduled' : 'pending', r.id));
    // Bài tập (hw) chấm gom: đợt chấm bị cắt ngang → hẹn chạy lại sau ~1,5 phút (lúc đó bài đã về 'scheduled'),
    // không bắt chờ tới mốc chấm hôm sau
    if (hwDaily) {
      scheduledRetryAt = scheduledRetryAt ? Math.min(scheduledRetryAt, Date.now() + 90_000) : Date.now() + 90_000;
      scheduledRetryFast = true;
    }
    console.warn(`[grading-queue] ♻️ ${orphans.length} bài ${kind} bị kẹt "đang chấm" → xếp chấm lại: ${orphans.map((r) => `#${r.id}`).join(', ')}`);
  }
}

// Gom các bài đang chờ ('pending', chưa quá số lần thử, có đáp án) vào hàng đợi
function sweepPending() {
  try { recoverOrphans(); } catch (err) { console.error('[grading-queue] khôi phục bài kẹt lỗi:', err.message); }
  if (Date.now() < quotaBlockedUntil) return;
  try {
    const db = getDb();
    for (const [kind, K] of Object.entries(KINDS)) {
      // Lọc thêm: chỉ chấm bài thực sự có đáp án (file tự luận, key objective, hoặc key HSA)
      K.pending(db).filter(r => r.answer_file || hasAnswerKey(r.parts_config) || hasHsaAnswerKey(r.hsa_config)).forEach(r => enqueue(r.id, kind));
    }
  } catch (err) {
    console.error('[grading-queue] sweep lỗi:', err.message);
  }
}

// Bài AI đã chấm có dùng model bị cấm (gemini-3-flash-preview, chấm rộng tay) → đưa lại hàng chờ chấm gom để chấm lại
// bằng tầng mạnh. Điểm cũ vẫn giữ tới khi chấm lại xong; xếp SAU các bài chưa có điểm (xem takeChunks). Bỏ qua bài
// giáo viên đã sửa điểm (graded_by_ai=0). Chấm lại xong không còn tên model cấm → không bị đưa lại lần nữa.
function requeueBannedModelGrades(db) {
  if (!BANNED_MODELS.length) return 0;
  const like = BANNED_MODELS.map(() => 'graded_pages LIKE ?').join(' OR ');
  const n = db.prepare(`UPDATE submissions SET grading_status='scheduled', grading_attempts=0
    WHERE grading_status='done' AND graded_by_ai=1 AND graded_pages LIKE '%"used_fallback":true%' AND (${like})`)
    .run(...BANNED_MODELS.map((m) => `%"${m}"%`)).changes;
  if (n) console.warn(`[grading-queue] ♻️ ${n} bài từng chấm bằng model bị cấm (${BANNED_MODELS.join(', ')}) → chấm lại sau các bài chưa có điểm`);
  return n;
}

// Gọi khi server khởi động: phục hồi các bài còn dở + bật quét định kỳ
function startGradingWorker() {
  try {
    const db = getDb();
    // Các bài bị treo ở trạng thái 'grading' từ lần chạy trước → recoverOrphans (trong sweepPending) đưa lại 'pending'.
    // Sửa dữ liệu cũ: trước đây mỗi lần server tắt giữa đợt chấm bị tính 1 lần thử → bài 'pending' đã hết lượt thử
    // không bao giờ được quét lại, giáo viên thấy "Đang chấm..." mãi. Cho các bài này thêm 1 lần chấm thật.
    // Lúc khởi động chưa có bài nào đang chấm thật → mọi bài 'grading' đều là mồ côi. Bài chờ / đang chấm đã gần hết
    // lượt thử (phần lớn do server sập hết RAM giữa đợt — đã sửa) → cho thêm vài lần thử để khỏi kẹt / báo lỗi oan.
    Object.values(KINDS).forEach((K) => {
      const n = db.prepare(`UPDATE ${K.table} SET grading_attempts=? WHERE grading_status IN ('pending','grading','scheduled') AND COALESCE(grading_attempts,0) >= ?`)
        .run(MAX_ATTEMPTS - 3, MAX_ATTEMPTS - 1).changes;
      if (n) console.warn(`[grading-queue] ♻️ ${n} bài ${K.table} kẹt "đang chấm" (gần hết lượt thử) → chấm lại`);
    });
    loadUrgent(db); // bài gấp bị cắt ngang vẫn là bài gấp
    // Bài tập chấm gom: bài còn 'pending' / 'grading' (bị cắt ngang) → về 'scheduled' và chạy bù ngay 1 đợt, không bắt
    // chờ tới mốc chấm sau (tránh dồn hàng trăm bài qua các lần server khởi động lại)
    if (scheduleMode() === 'daily') {
      db.prepare("UPDATE submissions SET grading_status='scheduled' WHERE grading_status IN ('pending','grading')").run();
      requeueBannedModelGrades(db);
      // 06–10/12/2026: schema chấm có enum kiểu số (rotate) → Google từ chối MỌI lượt chấm (400), ~150 bài thành
      // 'failed'. Đã sửa schema → đưa các bài lỗi về hàng chờ chấm lại đúng 1 lần.
      const fixKey = 'fix:schema-int-enum-2026-12-10';
      if (!ranBefore(db, fixKey)) {
        markRan(db, fixKey);
        const n = db.prepare("UPDATE submissions SET grading_status='scheduled', grading_attempts=0 WHERE grading_status='failed'").run().changes;
        if (n) console.warn(`[grading-queue] ♻️ ${n} bài chấm lỗi (schema sai 06–10/12) → chấm lại`);
      }
      const waiting = db.prepare("SELECT COUNT(*) c FROM submissions WHERE grading_status='scheduled'").get().c;
      if (waiting) {
        scheduledRetryAt = Date.now() + (urgentIds.size ? 5_000 : 60_000);
        scheduledRetryFast = true;
        console.warn(`[grading-queue] ${waiting} bài tập đang chờ chấm → chạy bù 1 đợt ngay sau khi khởi động`);
      }
    }
    sweepPending();
    setInterval(sweepPending, SWEEP_INTERVAL_MS);
    // Lịch chấm gom: kiểm tra mỗi phút (và ngay khi khởi động — chạy bù nếu server ngủ đúng giờ chấm)
    setTimeout(scheduleTick, 15_000);
    setInterval(scheduleTick, 30_000);
    console.log(`🤖 Hàng đợi chấm bài AI đã sẵn sàng (${scheduleMode() === 'daily' ? `chấm gom: mốc tới ${fmtSlot(nextSlotAt())} (mọi ngày ${process.env.GRADING_EVENING_HOURS || '18:00-22:00'} mỗi ${Number(process.env.GRADING_EVENING_EVERY_MIN) || 15} phút, T2–T7 ${process.env.GRADING_WEEKDAY_TIME || '18:20'}, CN mỗi ${Number(process.env.GRADING_SUNDAY_EVERY_MIN) || 30} phút) + trước hạn nộp ${predueMinutes()} phút; thi thử chấm ngay` : 'chấm ngay từng bài'})`);
  } catch (err) {
    console.error('[grading-queue] startGradingWorker lỗi:', err.message);
  }
}

// Chấm 1 bài nộp của học sinh (giữ tên cũ cho các nơi đang gọi)
const gradeOne = (submissionId, opts) => gradeRecord('hw', submissionId, opts);
// Chấm 1 bài làm thi thử
const gradeMock = (attemptId, opts) => gradeRecord('mock', attemptId, opts);

module.exports = { enqueue, rescoreAfterKeyEdit, gradeOne, gradeMock, startGradingWorker, runScheduledGrading, nextGradingAt, scheduleMode, queueRegrade, markUrgent, clearUrgent, urgentGroupSize, _loadUrgent: loadUrgent, _urgentIds: urgentIds, soonAt, inCenterHours, dueToday, _scheduleTick: scheduleTick, splitEven, gradeDeadlines, byGradingPriority, _slots: { lastSlotAt, nextSlotAt } };
