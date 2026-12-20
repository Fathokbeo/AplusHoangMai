// Phát hiện bài tập về nhà CHÉP NHAU giữa các học sinh cùng 1 bài tập — gần như không tốn token.
//
//   Lớp 1 (ảnh):     sha256 file nộp (cùng 1 file) + dHash 64 bit từng trang (ảnh chụp lại / gửi qua Zalo nén lại).
//   Lớp 2 (nội dung): bài làm AI đã đọc (student_work) giống nhau, đặc biệt chỗ SAI giống hệt nhau;
//                    phần khách quan: cùng chọn SAI giống nhau nhiều câu. Đúng giống nhau KHÔNG tự nó là chép.
//   Lớp 3 (AI xác nhận): chỉ cặp bị nghi mà chưa chắc chắn → gemini-3-flash-preview xem ảnh nhỏ 2 bài, trả yes/no/unsure.
//
// Mỗi bài chấm xong (gradingQueue.finalize) → onGraded(): lưu dấu vân tay + so với bài các bạn khác cùng bài tập,
// ghi cờ vào bảng copy_flags để trang giáo viên làm nổi bật. Mọi lỗi chỉ console.warn, không làm hỏng việc chấm.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createCanvas, loadImage } = require('@napi-rs/canvas');

const THRESHOLDS = {
  pageHamming: 6,          // 2 trang có dHash lệch ≤ 6/64 bit → coi là gần trùng
  textFlag: 0.9,           // nội dung tự luận giống ≥ 90% (trên ≥ textMinChars ký tự) → nghi
  textMinChars: 200,
  sharedWrongSim: 0.85,    // 1 câu cùng SAI + bài làm giống ≥ 85% → tính là "sai trùng"
  sharedWrongEssayMin: 2,  // ≥ 2 câu sai trùng → nghi
  objSharedWrongMin: 4,    // khách quan: ≥ 4 câu cùng chọn sai giống nhau
  objSharedWrongRatio: 0.7, //   và chiếm ≥ 70% số câu sai của em sai ít hơn
};
const SHARED_WRONG_MIN_LEN = 20; // câu sai quá ngắn ("x=2") trùng nhau có thể chỉ là lỗi phổ biến → không tính

// ── Hàm thuần ─────────────────────────────────────────────────────────────────────────────
const CHAR_MAP = {
  '−': '-', '–': '-', '—': '-', '‐': '-', '‑': '-', '﹣': '-', '－': '-',
  '×': '*', '✕': '*', '∗': '*', '⋅': '*', '·': '*', '•': '*',
  '：': ':', '∶': ':', '＝': '=', '，': ',', '；': ';', '（': '(', '）': ')', '［': '[', '］': ']',
  '＋': '+', '÷': '/', '∕': '/', '／': '/', '⩽': '≤', '⩾': '≥', '“': '"', '”': '"', '‘': "'", '’': "'", '′': "'",
};
const CHAR_RE = new RegExp(`[${Object.keys(CHAR_MAP).join('')}]`, 'g');
function normalizeText(s) {
  if (s == null) return '';
  return String(s).normalize('NFC').toLowerCase().replace(/\s+/g, '').replace(CHAR_RE, (c) => CHAR_MAP[c] || c);
}

function shingles(s, n = 4) {
  const t = normalizeText(s);
  const out = new Set();
  if (!t) return out;
  const chars = Array.from(t);
  if (chars.length < n) { out.add(t); return out; }
  for (let i = 0; i + n <= chars.length; i++) out.add(chars.slice(i, i + n).join(''));
  return out;
}

function jaccard(a, b) {
  if (!a || !b || (a.size === 0 && b.size === 0)) return 0;
  let inter = 0;
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  small.forEach((x) => { if (big.has(x)) inter++; });
  const uni = a.size + b.size - inter;
  return uni ? inter / uni : 0;
}

const POP4 = [0, 1, 1, 2, 1, 2, 2, 3, 1, 2, 2, 3, 2, 3, 3, 4];
function hamming(hexA, hexB) {
  const a = String(hexA || ''), b = String(hexB || '');
  const n = Math.max(a.length, b.length);
  let d = 0;
  for (let i = 0; i < n; i++) {
    const x = parseInt(a[i] || '0', 16), y = parseInt(b[i] || '0', 16);
    d += POP4[((Number.isNaN(x) ? 0 : x) ^ (Number.isNaN(y) ? 0 : y)) & 15];
  }
  return d;
}
const popcount = (hex) => hamming(hex, '0'.repeat(String(hex).length));

// dHash: thu ảnh thẳng về 9×8 xám (kiểu dHash chuẩn — thử lấy trung bình vùng thì ảnh đổi cỡ lại lệch nhiều hơn),
// so từng cặp điểm kề ngang → 64 bit → 16 ký tự hex.
function dhashFromCanvas(canvas) {
  const c = createCanvas(9, 8);
  const g = c.getContext('2d');
  g.fillStyle = '#fff';
  g.fillRect(0, 0, 9, 8);
  g.drawImage(canvas, 0, 0, 9, 8);
  const data = g.getImageData(0, 0, 9, 8).data;
  const grid = new Float64Array(9 * 8);
  for (let i = 0; i < 72; i++) grid[i] = 0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2];
  let hex = '';
  for (let row = 0; row < 8; row++) {
    let nib = 0;
    for (let col = 0; col < 8; col++) {
      const bit = grid[row * 9 + col] > grid[row * 9 + col + 1] ? 1 : 0;
      nib = (nib << 1) | bit;
      if (col % 4 === 3) { hex += nib.toString(16); nib = 0; }
    }
  }
  c.width = 1; c.height = 1;
  return hex;
}

async function dhashFromJpeg(buf) {
  const img = await loadImage(buf);
  return dhashFromCanvas(img);
}

function fileSha256(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

// ── Dấu vân tay 1 bài ────────────────────────────────────────────────────────────────────
const NOT_DONE = new Set(['', 'khônglàm', 'khônglàmbài', '(khônglàm)', 'bỏtrống', '(bỏtrống)', 'khôngcó', 'không', '-', '...', '…', 'trống']);
const isNotDone = (norm) => NOT_DONE.has(norm) || (/^\(?(khônglàm|bỏtrống|chưalàm)/.test(norm) && norm.length < 20);

const OBJ_LABELS = [
  { re: /^\s*trắc\s*nghiệm\s*câu\s*(\d+)/i, key: 'multiple_choice', name: 'trắc nghiệm' },
  { re: /^\s*đúng\s*\/\s*sai\s*câu\s*(\d+)/i, key: 'true_false', name: 'đúng/sai' },
  { re: /^\s*trả\s*lời\s*ngắn\s*câu\s*(\d+)/i, key: 'short_answer', name: 'trả lời ngắn' },
];

function parseAnswers(sa) {
  if (!sa) return null;
  if (typeof sa === 'string') { try { return JSON.parse(sa); } catch { return null; } }
  return typeof sa === 'object' ? sa : null;
}
const answerStr = (v) => {
  if (v == null) return '';
  if (Array.isArray(v)) return v.map(answerStr).join('');
  if (typeof v === 'boolean') return v ? 'Đ' : 'S';
  return String(v).toUpperCase().replace(/\s+/g, '');
};

function buildFingerprint({ fileHashes = [], pageHashes = [], items = [], details = [], structuredAnswers = null } = {}) {
  const work = [];
  const objective = new Set();
  (items || []).forEach((it) => {
    if (!it || !it.question) return;
    const text = normalizeText(it.student_work);
    if (isNotDone(text)) return;
    const wrong = it.status !== 'correct';
    if (it.kind === 'objective') {
      if (wrong) objective.add(`${it.question}=${text}`);
      return;
    }
    const errs = (it.errors || []).map((e) => (typeof e === 'string' ? e : e && e.note)).filter(Boolean).join('; ');
    work.push({ q: String(it.question), text, wrong, errs });
  });
  const ans = parseAnswers(structuredAnswers);
  (details || []).forEach((d) => {
    if (!d || !d.question || d.status === 'correct') return;
    if (/chưa có đáp án/i.test(String(d.comment || ''))) return; // chưa chấm được, không phải sai
    const q = String(d.question);
    const lab = OBJ_LABELS.find((l) => l.re.test(q));
    if (!lab || !ans || !Array.isArray(ans[lab.key])) return;
    const n = Number(q.match(lab.re)[1]);
    const a = answerStr(ans[lab.key][n - 1]);
    if (!a) return; // bỏ trống không tính
    objective.add(`${q.trim()}=${a}`);
  });
  return {
    file_hashes: [...new Set((fileHashes || []).filter(Boolean))],
    page_hashes: (pageHashes || []).filter((h) => typeof h === 'string' && /^[0-9a-f]{16}$/i.test(h)),
    work,
    objective: [...objective],
  };
}

// ── So 2 dấu vân tay ──────────────────────────────────────────────────────────────────────
const LAYER_RANK = { image: 3, text: 2, objective: 1 };
const pct = (x) => `${Math.round(x * 100)}%`;
const r2 = (x) => Math.round(x * 100) / 100;

function compareImage(a, b) {
  const fa = new Set(a.file_hashes || []);
  if ((b.file_hashes || []).some((h) => fa.has(h))) {
    return { flag: true, score: 1, certain: true, reasons: ['Ảnh nộp giống hệt nhau (cùng 1 file)'] };
  }
  // Trang gần trắng (dHash gần toàn 0 / toàn 1) không đủ thông tin → bỏ qua tránh nghi oan
  const useful = (h) => { const p = popcount(h); return p > 2 && p < 62; };
  const pairs = [];
  (a.page_hashes || []).forEach((ha, i) => {
    if (!useful(ha)) return;
    (b.page_hashes || []).forEach((hb, j) => {
      if (!useful(hb)) return;
      const h = hamming(ha, hb);
      if (h <= THRESHOLDS.pageHamming) pairs.push({ i, j, h });
    });
  });
  if (!pairs.length) return null;
  pairs.sort((x, y) => x.h - y.h);
  const best = pairs[0].h;
  const reasons = pairs.slice(0, 3).map((p) => `Trang ${p.i + 1} gần trùng trang ${p.j + 1} của bạn (lệch ${p.h}/64)`);
  if (pairs.length > 3) reasons.push(`… và ${pairs.length - 3} cặp trang gần trùng khác`);
  return { flag: true, score: r2(Math.max(0.9, 1 - best / 64)), certain: false, reasons };
}

function compareText(a, b) {
  const mapB = new Map((b.work || []).map((w) => [w.q, w]));
  let wSum = 0, simSum = 0, minLenSum = 0;
  const sharedWrong = [];
  (a.work || []).forEach((wa) => {
    const wb = mapB.get(wa.q);
    if (!wb) return;
    const sim = jaccard(shingles(wa.text), shingles(wb.text));
    const la = wa.text.length, lb = wb.text.length;
    const w = (la + lb) / 2;
    wSum += w; simSum += sim * w; minLenSum += Math.min(la, lb);
    if (wa.wrong && wb.wrong && sim >= THRESHOLDS.sharedWrongSim && Math.min(la, lb) >= SHARED_WRONG_MIN_LEN) {
      sharedWrong.push({ q: wa.q, sim });
    }
  });
  if (!wSum) return null;
  const textSim = simSum / wSum;
  const longEnough = minLenSum >= THRESHOLDS.textMinChars;
  const textSimOk = longEnough ? textSim : 0;
  const sw = sharedWrong.length;
  const flag = sw >= THRESHOLDS.sharedWrongEssayMin
    || (sw >= 1 && textSimOk >= 0.8)
    || textSimOk >= THRESHOLDS.textFlag;
  if (!flag) return null;
  const reasons = sharedWrong.map((s) => (s.sim >= 0.97
    ? `Cùng làm SAI giống hệt ở ${s.q}`
    : `Cùng làm SAI gần giống (${pct(s.sim)}) ở ${s.q}`));
  if (longEnough && textSim >= 0.8) reasons.push(`Nội dung tự luận giống ${pct(textSim)}`);
  const swAvg = sw ? sharedWrong.reduce((x, s) => x + s.sim, 0) / sw : 0;
  const score = r2(Math.min(1, Math.max(0.8, textSimOk, swAvg * (sw >= 2 ? 0.97 : 0.9))));
  return { flag: true, score, certain: false, reasons };
}

function compareObjective(a, b) {
  const oa = a.objective || [], ob = b.objective || [];
  if (!oa.length || !ob.length) return null;
  const setB = new Set(ob);
  const shared = oa.filter((x) => setB.has(x));
  const minWrong = Math.min(oa.length, ob.length);
  if (shared.length < THRESHOLDS.objSharedWrongMin || shared.length < THRESHOLDS.objSharedWrongRatio * minWrong) return null;
  // Gom theo loại câu: "5 câu trắc nghiệm cùng chọn sai giống nhau: câu 1, 2, 3, 4, 5"
  const groups = new Map();
  shared.forEach((s) => {
    const q = s.slice(0, s.indexOf('='));
    const lab = OBJ_LABELS.find((l) => l.re.test(q));
    const name = lab ? lab.name : 'khách quan';
    const num = lab ? q.match(lab.re)[1] : q;
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(num);
  });
  const reasons = [...groups.entries()].map(([name, nums]) => `${nums.length} câu ${name} cùng chọn sai giống nhau: câu ${nums.join(', ')}`);
  const ratio = shared.length / minWrong;
  return { flag: true, score: r2(Math.min(0.95, 0.6 + 0.3 * ratio + 0.01 * shared.length)), certain: false, reasons };
}

function compareFingerprints(a, b) {
  const res = { flag: false, score: 0, layer: null, certain: false, reasons: [] };
  if (!a || !b) return res;
  const hits = [
    ['image', compareImage(a, b)],
    ['text', compareText(a, b)],
    ['objective', compareObjective(a, b)],
  ].filter(([, r]) => r && r.flag);
  if (!hits.length) return res;
  res.flag = true;
  hits.forEach(([layer, r]) => {
    if (!res.layer || LAYER_RANK[layer] > LAYER_RANK[res.layer]) res.layer = layer;
    res.score = Math.max(res.score, r.score);
    res.certain = res.certain || !!r.certain;
    res.reasons.push(...r.reasons);
  });
  return res;
}

// ── Lưu trữ (better-sqlite3 hoặc node:sqlite — chỉ dùng exec / prepare().run/get/all) ──────
const ensured = new WeakSet();
function ensureTables(db) {
  if (ensured.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS submission_fingerprints (
      submission_id INTEGER PRIMARY KEY, homework_id INTEGER, student_id INTEGER, data TEXT, updated_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_submission_fingerprints_hw ON submission_fingerprints(homework_id);
    CREATE TABLE IF NOT EXISTS copy_flags (
      id INTEGER PRIMARY KEY AUTOINCREMENT, homework_id INTEGER, sub_a INTEGER, sub_b INTEGER,
      student_a INTEGER, student_b INTEGER, score REAL, layer TEXT, certain INTEGER, reasons TEXT,
      ai_verdict TEXT, ai_note TEXT, dismissed INTEGER DEFAULT 0, confirmed INTEGER DEFAULT 0, restore TEXT, created_at TEXT, UNIQUE(sub_a, sub_b)
    );
    CREATE INDEX IF NOT EXISTS idx_copy_flags_hw ON copy_flags(homework_id);
  `);
  // Migration cho DB cũ chưa có cột confirmed / restore
  try { db.exec('ALTER TABLE copy_flags ADD COLUMN confirmed INTEGER DEFAULT 0'); } catch { /* đã có */ }
  try { db.exec('ALTER TABLE copy_flags ADD COLUMN restore TEXT'); } catch { /* đã có */ }
  ensured.add(db);
}

function parseReasons(raw) {
  try { const a = JSON.parse(raw || '[]'); return Array.isArray(a) ? a : []; } catch { return []; }
}

function recordAndCompare(db, { submissionId, homeworkId, studentId, fingerprint }) {
  ensureTables(db);
  const now = new Date().toISOString();
  const subId = Number(submissionId);
  db.prepare(`INSERT INTO submission_fingerprints (submission_id, homework_id, student_id, data, updated_at) VALUES (?,?,?,?,?)
    ON CONFLICT(submission_id) DO UPDATE SET homework_id=excluded.homework_id, student_id=excluded.student_id, data=excluded.data, updated_at=excluded.updated_at`)
    .run(subId, Number(homeworkId), Number(studentId), JSON.stringify(fingerprint || {}), now);
  // Chấm lại → tính lại mọi cờ (chưa bị giáo viên bỏ qua) của bài này: cặp vẫn nghi → cập nhật tại chỗ (giữ id,
  // giữ kết luận AI), cặp hết nghi → xóa.
  const existing = new Map(db.prepare('SELECT id, sub_a, sub_b, ai_verdict FROM copy_flags WHERE dismissed=0 AND (sub_a=? OR sub_b=?)')
    .all(subId, subId).map((f) => [`${f.sub_a}:${f.sub_b}`, f]));
  const kept = new Set();
  const others = db.prepare('SELECT submission_id, student_id, data FROM submission_fingerprints WHERE homework_id=? AND student_id<>? AND submission_id<>?')
    .all(Number(homeworkId), Number(studentId), subId);
  const isDismissed = db.prepare('SELECT 1 x FROM copy_flags WHERE sub_a=? AND sub_b=? AND dismissed=1');
  const ins = db.prepare(`INSERT OR IGNORE INTO copy_flags (homework_id, sub_a, sub_b, student_a, student_b, score, layer, certain, reasons, dismissed, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,0,?)`);
  const upd = db.prepare('UPDATE copy_flags SET homework_id=?, student_a=?, student_b=?, score=?, layer=?, certain=?, reasons=? WHERE id=?');
  const out = [];
  others.forEach((o) => {
    let other;
    try { other = JSON.parse(o.data || '{}'); } catch { return; }
    const otherId = Number(o.submission_id);
    const meFirst = subId < otherId;
    const [fa, fb] = meFirst ? [fingerprint, other] : [other, fingerprint];
    const r = compareFingerprints(fa, fb);
    if (!r.flag) return;
    const subA = meFirst ? subId : otherId, subB = meFirst ? otherId : subId;
    const stuA = meFirst ? Number(studentId) : Number(o.student_id), stuB = meFirst ? Number(o.student_id) : Number(studentId);
    if (isDismissed.get(subA, subB)) return;
    const old = existing.get(`${subA}:${subB}`);
    if (old) {
      kept.add(old.id);
      upd.run(Number(homeworkId), stuA, stuB, r.score, r.layer, r.certain ? 1 : 0, JSON.stringify(r.reasons), old.id);
      // Đã có kết luận AI → không cần kiểm tra lại; chưa có / lỗi → trả về để kiểm tra
      if (old.ai_verdict && old.ai_verdict !== 'error') return;
      out.push({ id: Number(old.id), sub_a: subA, sub_b: subB, score: r.score, layer: r.layer, certain: r.certain, reasons: r.reasons });
      return;
    }
    const info = ins.run(Number(homeworkId), subA, subB, stuA, stuB, r.score, r.layer, r.certain ? 1 : 0, JSON.stringify(r.reasons), now);
    if (!info || !Number(info.changes)) return;
    out.push({ id: Number(info.lastInsertRowid), sub_a: subA, sub_b: subB, score: r.score, layer: r.layer, certain: r.certain, reasons: r.reasons });
  });
  const del = db.prepare('DELETE FROM copy_flags WHERE id=? AND dismissed=0 AND COALESCE(confirmed,0)=0');
  existing.forEach((f) => { if (!kept.has(f.id)) del.run(f.id); });
  return out;
}

// includeDismissed: lấy cả cặp giáo viên đã bấm "Không phải chép" (giao diện vẫn hiện, ghi "Đã xác nhận không chép bài")
function flagsForHomework(db, homeworkId, { includeDismissed = false } = {}) {
  ensureTables(db);
  return db.prepare(`SELECT f.*, ua.full_name name_a, ub.full_name name_b FROM copy_flags f
    LEFT JOIN users ua ON ua.id=f.student_a LEFT JOIN users ub ON ub.id=f.student_b
    WHERE f.homework_id=? ${includeDismissed ? '' : 'AND f.dismissed=0'} ORDER BY f.dismissed ASC, f.score DESC, f.id ASC`).all(Number(homeworkId))
    .map((f) => ({ ...f, reasons: parseReasons(f.reasons), certain: !!f.certain, ai_verdict: f.ai_verdict || null, dismissed: !!f.dismissed, confirmed: !!f.confirmed }));
}

const COPY_FEEDBACK = 'Bài làm bị giáo viên xác định CHÉP BÀI (giống bài của bạn khác) → 0 điểm cả bài.';
const COPY_DETAIL = {
  question: 'Bài nộp',
  status: 'wrong',
  points: 0,
  zero_all: 'copy',
  comment: 'Bài bị giáo viên xác định CHÉP BÀI → 0 điểm cả bài.',
};
// Nhận xét / dòng chi tiết phạt chép bài ghi RÕ chép bài của bạn nào (tên các bạn trong cờ đã xác nhận)
function copyTexts(names) {
  const list = [...new Set((names || []).map((n) => String(n || '').trim()).filter(Boolean))];
  if (!list.length) return { feedback: COPY_FEEDBACK, detail: { ...COPY_DETAIL } };
  const who = list.join(', ');
  return {
    feedback: `Bài làm bị giáo viên xác định CHÉP BÀI — giống bài của bạn ${who} → 0 điểm cả bài.`,
    detail: { ...COPY_DETAIL, copied_with: list, comment: `Bài bị giáo viên xác định CHÉP BÀI (giống bài của bạn ${who}) → 0 điểm cả bài.` },
  };
}
// Tên bạn cùng cặp chép của bài subId, theo các cờ (đã lấy từ copy_flags)
function partnerNames(db, subId, flags) {
  const getName = db.prepare('SELECT full_name FROM users WHERE id=?');
  return flags.map((f) => {
    const other = Number(f.sub_a) === Number(subId) ? f.student_b : f.student_a;
    const u = other != null ? getName.get(Number(other)) : null;
    return u ? u.full_name : null;
  });
}

function parseDetails(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  try { const a = JSON.parse(raw); return Array.isArray(a) ? a : []; } catch { return []; }
}

function parseRestore(raw) {
  if (!raw) return {};
  try { const o = JSON.parse(raw); return o && typeof o === 'object' ? o : {}; } catch { return {}; }
}

function hasCopyZero(details) {
  return Array.isArray(details) && details.some((d) => d && d.zero_all === 'copy');
}

// Áp phạt 0 điểm do chép bài lên 1 bài nộp và lưu bản cũ (gồm submitted_at, penalty_kind) vào restoreMap.
// Bài đã có dòng zero_all:'copy' thì bỏ qua (gọi 2 lần không phạt chồng). Bài chưa có (vd lần nộp mới) → phạt + ghi đè snapshot.
function applyCopyPenaltyToSub(db, subId, restoreMap, names) {
  const sub = db.prepare('SELECT id, score, raw_score, penalty_kind, feedback, grading_details, submitted_at FROM submissions WHERE id=?').get(Number(subId));
  if (!sub) return false;
  const details = parseDetails(sub.grading_details);
  if (hasCopyZero(details)) {
    // Đã phạt (cờ khác) → chỉ cập nhật tên các bạn chép cùng trong nhận xét, không chụp lại bản cũ
    if (names && names.some(Boolean)) {
      const t = copyTexts(names);
      const upd = details.map((d) => (d && d.zero_all === 'copy' ? t.detail : d));
      db.prepare('UPDATE submissions SET feedback=?, grading_details=? WHERE id=?').run(t.feedback, JSON.stringify(upd), sub.id);
    }
    return false;
  }
  restoreMap[String(sub.id)] = {
    score: sub.score ?? null,
    raw_score: sub.raw_score ?? null,
    penalty_kind: sub.penalty_kind ?? null,
    feedback: sub.feedback ?? null,
    grading_details: sub.grading_details ?? null,
    submitted_at: sub.submitted_at ?? null,
  };
  const rawScore = sub.raw_score != null ? sub.raw_score : (sub.score ?? null);
  const t = copyTexts(names);
  const newDetails = [t.detail, ...details.filter((d) => !(d && d.zero_all))];
  db.prepare("UPDATE submissions SET score=0, raw_score=?, penalty_kind='copy', feedback=?, grading_details=? WHERE id=?")
    .run(rawScore, t.feedback, JSON.stringify(newDetails), sub.id);
  return true;
}

// Giáo viên XÁC NHẬN chép bài → cả 2 bài bị 0 điểm (giữ raw_score), lưu bản cũ vào restore để bỏ xác nhận trả lại.
// Gọi lại trên cờ đã xác nhận (vd 1 em đã nộp lại và vẫn chép): bài nào chưa có dòng 'copy' sẽ bị phạt + ghi đè snapshot mới.
function confirmFlag(db, flagId) {
  ensureTables(db);
  const flag = db.prepare('SELECT * FROM copy_flags WHERE id=?').get(Number(flagId));
  if (!flag) return false;
  const restoreMap = parseRestore(flag.restore);
  // Tên bạn chép cùng: cờ này + các cờ đã xác nhận khác của từng bài (1 em có thể chép của nhiều bạn)
  const others = db.prepare('SELECT sub_a, sub_b, student_a, student_b FROM copy_flags WHERE confirmed=1 AND dismissed=0 AND id<>? AND (sub_a=? OR sub_b=?)');
  const namesFor = (sid) => partnerNames(db, sid, [flag, ...others.all(flag.id, Number(sid), Number(sid))]);
  applyCopyPenaltyToSub(db, flag.sub_a, restoreMap, namesFor(flag.sub_a));
  applyCopyPenaltyToSub(db, flag.sub_b, restoreMap, namesFor(flag.sub_b));
  db.prepare('UPDATE copy_flags SET confirmed=1, restore=? WHERE id=?')
    .run(JSON.stringify(restoreMap), flag.id);
  return true;
}

// Bỏ xác nhận chép bài → chỉ trả lại điểm/nhận xét/chi tiết cũ cho bài không còn cờ ĐÃ XÁC NHẬN khác,
// còn đúng lần nộp đã xác nhận (submitted_at khớp) và đang có dòng zero_all:'copy'.
function unconfirmFlag(db, flagId) {
  ensureTables(db);
  const flag = db.prepare('SELECT * FROM copy_flags WHERE id=?').get(Number(flagId));
  if (!flag) return false;
  const restoreMap = parseRestore(flag.restore);
  db.prepare('UPDATE copy_flags SET confirmed=0, restore=NULL WHERE id=?').run(flag.id);
  const hasOther = db.prepare('SELECT 1 FROM copy_flags WHERE confirmed=1 AND dismissed=0 AND id<>? AND (sub_a=? OR sub_b=?) LIMIT 1');
  const getCur = db.prepare('SELECT submitted_at, grading_details FROM submissions WHERE id=?');
  const upd = db.prepare('UPDATE submissions SET score=?, raw_score=?, penalty_kind=?, feedback=?, grading_details=? WHERE id=?');
  [flag.sub_a, flag.sub_b].forEach((sid) => {
    if (sid == null) return;
    if (hasOther.get(flag.id, Number(sid), Number(sid))) {
      // Vẫn bị phạt vì cặp khác → nhận xét chỉ còn tên các bạn ở cờ đã xác nhận còn lại
      const rest = db.prepare('SELECT sub_a, sub_b, student_a, student_b FROM copy_flags WHERE confirmed=1 AND dismissed=0 AND id<>? AND (sub_a=? OR sub_b=?)').all(flag.id, Number(sid), Number(sid));
      const cur = db.prepare('SELECT grading_details FROM submissions WHERE id=?').get(Number(sid));
      const d = parseDetails(cur && cur.grading_details);
      if (hasCopyZero(d)) {
        const t = copyTexts(partnerNames(db, sid, rest));
        db.prepare('UPDATE submissions SET feedback=?, grading_details=? WHERE id=?')
          .run(t.feedback, JSON.stringify(d.map((x) => (x && x.zero_all === 'copy' ? t.detail : x))), Number(sid));
      }
      return;
    }
    const snap = restoreMap[String(sid)];
    if (!snap) return;
    const cur = getCur.get(Number(sid));
    if (!cur) return;
    if ((cur.submitted_at ?? null) !== (snap.submitted_at ?? null)) return;
    if (!hasCopyZero(parseDetails(cur.grading_details))) return;
    upd.run(snap.score ?? null, snap.raw_score ?? null, snap.penalty_kind ?? null, snap.feedback ?? null, snap.grading_details ?? null, Number(sid));
  });
  return true;
}

function dismissFlag(db, flagId) {
  ensureTables(db);
  const flag = db.prepare('SELECT id, confirmed FROM copy_flags WHERE id=?').get(Number(flagId));
  if (flag && flag.confirmed) unconfirmFlag(db, flag.id);
  db.prepare('UPDATE copy_flags SET dismissed=1 WHERE id=?').run(Number(flagId));
}

// Mở lại cờ đã bỏ ("Không phải chép" bấm nhầm) → cặp quay về trạng thái nghi chép, chưa xác nhận
function undismissFlag(db, flagId) {
  ensureTables(db);
  db.prepare('UPDATE copy_flags SET dismissed=0 WHERE id=?').run(Number(flagId));
}

// Sau khi chấm lại bài nộp (ghi điểm mới): chỉ áp phạt lại nếu submitted_at hiện tại KHỚP với submitted_at đã lưu
// trong cờ ĐÃ XÁC NHẬN (giáo viên chấm lại đúng lần nộp bị phạt). Lần nộp mới (submitted_at khác) → không phạt.
function applyConfirmedPenalties(db, submissionId) {
  ensureTables(db);
  const subId = Number(submissionId);
  const flags = db.prepare('SELECT id, restore, sub_a, sub_b, student_a, student_b FROM copy_flags WHERE confirmed=1 AND dismissed=0 AND (sub_a=? OR sub_b=?)').all(subId, subId);
  if (!flags.length) return false;
  const sub = db.prepare('SELECT id, score, raw_score, penalty_kind, feedback, grading_details, submitted_at FROM submissions WHERE id=?').get(subId);
  if (!sub) return false;
  const details = parseDetails(sub.grading_details);
  if (hasCopyZero(details)) return false;
  const key = String(sub.id);
  const matching = flags.filter((f) => {
    const rm = parseRestore(f.restore);
    return rm[key] && (rm[key].submitted_at ?? null) === (sub.submitted_at ?? null);
  });
  if (!matching.length) return false;
  const snap = {
    score: sub.score ?? null,
    raw_score: sub.raw_score ?? null,
    penalty_kind: sub.penalty_kind ?? null,
    feedback: sub.feedback ?? null,
    grading_details: sub.grading_details ?? null,
    submitted_at: sub.submitted_at ?? null,
  };
  const updFlag = db.prepare('UPDATE copy_flags SET restore=? WHERE id=?');
  matching.forEach((f) => {
    const restoreMap = parseRestore(f.restore);
    restoreMap[key] = snap;
    updFlag.run(JSON.stringify(restoreMap), f.id);
  });
  const rawScore = sub.raw_score != null ? sub.raw_score : (sub.score ?? null);
  const t = copyTexts(partnerNames(db, sub.id, matching));
  const newDetails = [t.detail, ...details.filter((d) => !(d && d.zero_all))];
  db.prepare("UPDATE submissions SET score=0, raw_score=?, penalty_kind='copy', feedback=?, grading_details=? WHERE id=?")
    .run(rawScore, t.feedback, JSON.stringify(newDetails), sub.id);
  return true;
}

const needsAiCheck = (flag) => !(flag && flag.certain);

// ── Lớp 3: gemini-3-flash-preview xác nhận (model đã bỏ khỏi việc CHẤM ĐIỂM vì chấm rộng tay — ở đây chỉ so 2 bài, theo yêu cầu thầy 13/12/2026) ─────────────────────────────────────────────────────
const DEFAULT_REVIEW_MODELS = ['gemini-3-flash-preview'];
const REVIEW_MODEL_RE = /^gemini-[\w.-]*flash(?!-lite)[\w.-]*$/;
function COPY_REVIEW_MODELS() {
  const env = String(process.env.GEMINI_COPY_REVIEW_MODELS || '').split(',').map((s) => s.trim()).filter((m) => REVIEW_MODEL_RE.test(m));
  return env.length ? env : DEFAULT_REVIEW_MODELS.slice();
}

function reviewPrompt(reasons) {
  return [
    'Đây là bài làm của 2 học sinh CÙNG LỚP, CÙNG MỘT bài tập về nhà (môn Toán). Hệ thống tự động nghi 2 bài chép nhau vì:',
    ...(reasons.length ? reasons.map((r) => `- ${r}`) : ['- (không có lý do cụ thể)']),
    '',
    'Hãy xem ảnh 2 bài và cho biết 2 em có CHÉP NHAU (hoặc cùng chép một nguồn) không.',
    'Lưu ý: cùng ra lời giải ĐÚNG theo cách chuẩn thì CHƯA đủ để kết luận chép. Hãy chú ý những chỗ SAI giống nhau,',
    'cách trình bày, ký hiệu, thứ tự các bước, cách đặt tên/biến, chỗ gạch xóa… giống nhau bất thường.',
    'Chữ viết tay khác nhau vẫn có thể là chép (chép lại bằng tay). Nếu không đủ căn cứ thì trả "unsure".',
    'Chỉ trả về JSON: {"copied":"yes"|"no"|"unsure","note":"giải thích ngắn bằng tiếng Việt, ≤ 30 từ"}',
  ].join('\n');
}

async function verifyFlagWithAi(db, flagId, { generateJson, previewsFor, models = COPY_REVIEW_MODELS() } = {}) {
  ensureTables(db);
  const flag = db.prepare('SELECT * FROM copy_flags WHERE id=?').get(Number(flagId));
  if (!flag) return { verdict: 'error', note: 'Không tìm thấy cờ' };
  const save = (verdict, note) => {
    db.prepare('UPDATE copy_flags SET ai_verdict=?, ai_note=? WHERE id=?').run(verdict, note || null, Number(flagId));
    return { verdict, note: note || '' };
  };
  try {
    const safeModels = (models || []).filter((m) => REVIEW_MODEL_RE.test(m));
    if (!safeModels.length) throw new Error('Không có model Gemini Flash nào để kiểm tra');
    const [imgA, imgB] = await Promise.all([previewsFor(Number(flag.sub_a)), previewsFor(Number(flag.sub_b))]);
    if (!imgA || !imgA.length || !imgB || !imgB.length) throw new Error('Không có ảnh bài làm để so');
    const img = (buf) => ({ inlineData: { data: Buffer.from(buf).toString('base64'), mimeType: 'image/jpeg' } });
    const parts = [
      { text: reviewPrompt(parseReasons(flag.reasons)) },
      { text: 'Bài của học sinh A:' }, ...imgA.map(img),
      { text: 'Bài của học sinh B:' }, ...imgB.map(img),
    ];
    const res = await generateJson(safeModels, parts, { thinkingLevel: 'low', temperature: 0, maxOutputTokens: 512 });
    const j = (res && res.json) || {};
    const v = String(j.copied || '').toLowerCase().trim();
    const verdict = ['yes', 'no', 'unsure'].includes(v) ? v : 'unsure';
    const note = String(j.note || '').replace(/\s+/g, ' ').trim().slice(0, 300);
    return save(verdict, note);
  } catch (e) {
    console.warn(`[copy-check] AI kiểm tra cờ #${flagId} lỗi: ${e.message}`);
    return save('error', String(e.message || 'Lỗi').slice(0, 200));
  }
}

// ── Nối vào luồng chấm ───────────────────────────────────────────────────────────────────
const SUB_DIR = path.join(__dirname, '../../uploads/submissions');
function filenamesOf(sub) {
  if (sub && sub.files) {
    try { const a = JSON.parse(sub.files); if (Array.isArray(a) && a.length) return a; } catch { /* ignore */ }
  }
  return sub && sub.file_path ? [sub.file_path] : [];
}
const safeName = (n) => typeof n === 'string' && n && !n.includes('/') && !n.includes('\\') && !n.includes('..');

// Giới hạn lượt AI kiểm tra / ngày (theo ngày giờ Việt Nam), đếm trong bộ nhớ
const AI_DAILY_LIMIT = 40;
const aiDaily = { day: '', count: 0 };
function takeAiSlot() {
  const day = new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 10);
  if (aiDaily.day !== day) { aiDaily.day = day; aiDaily.count = 0; }
  if (aiDaily.count >= AI_DAILY_LIMIT) return false;
  aiDaily.count += 1;
  return true;
}

// Ảnh xem trước của bài nộp: đọc lại danh sách file từ DB lúc kiểm tra (nộp nhiều lần có thể đã đổi file)
async function realPreviewsFor(db, subId) {
  const row = db.prepare('SELECT files, file_path FROM submissions WHERE id=?').get(Number(subId));
  const paths = filenamesOf(row).filter(safeName).map((n) => path.join(SUB_DIR, n)).filter((f) => fs.existsSync(f));
  return require('./gradingPages').previewsFromFiles(paths, { maxPages: 2, maxEdge: 768 });
}

function onGraded(db, { sub, submissionId, aiResult, details }) {
  try {
    if (!sub || !sub.homework_id || !sub.student_id) return [];
    const fileHashes = [];
    filenamesOf(sub).filter(safeName).forEach((n) => {
      try { fileHashes.push(fileSha256(path.join(SUB_DIR, n))); } catch { /* file đọc lỗi → bỏ qua */ }
    });
    const fpAi = (aiResult && aiResult.fingerprint) || {};
    const fingerprint = buildFingerprint({
      fileHashes,
      pageHashes: fpAi.page_hashes || [],
      items: fpAi.items || [],
      details: details || [],
      structuredAnswers: sub.structured_answers,
    });
    const flags = recordAndCompare(db, { submissionId, homeworkId: sub.homework_id, studentId: sub.student_id, fingerprint });
    if (flags.length) console.log(`[copy-check] bài #${submissionId}: ${flags.length} cặp nghi chép (${flags.map((f) => `#${f.sub_a}↔#${f.sub_b} ${f.layer} ${f.score}`).join(', ')})`);
    flags.filter(needsAiCheck).forEach((f) => {
      if (!takeAiSlot()) { console.warn(`[copy-check] hết lượt AI kiểm tra hôm nay (${AI_DAILY_LIMIT}) — cờ #${f.id} chờ giáo viên xem`); return; }
      setImmediate(() => {
        verifyFlagWithAi(db, f.id, {
          generateJson: (...args) => require('./geminiClient').generateJson(...args),
          previewsFor: (id) => realPreviewsFor(db, id),
        }).catch((e) => console.warn(`[copy-check] AI kiểm tra cờ #${f.id} lỗi: ${e.message}`));
      });
    });
    return flags;
  } catch (e) {
    console.warn(`[copy-check] lỗi kiểm tra chép bài #${submissionId}: ${e.message}`);
    return [];
  }
}

module.exports = {
  THRESHOLDS, normalizeText, shingles, jaccard, hamming, dhashFromCanvas, dhashFromJpeg, fileSha256,
  buildFingerprint, compareFingerprints, ensureTables, recordAndCompare, flagsForHomework, dismissFlag, undismissFlag, copyTexts,
  confirmFlag, unconfirmFlag, applyConfirmedPenalties, COPY_FEEDBACK,
  needsAiCheck, COPY_REVIEW_MODELS, verifyFlagWithAi, onGraded,
};
