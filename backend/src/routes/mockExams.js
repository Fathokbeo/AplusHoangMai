// Thi thử cho khách vãng lai (trang chủ).
//  - publicRouter (/api/public/mock-exams): không cần đăng nhập — xem danh sách đề, nộp bài kèm thông tin
//    học sinh, xem kết quả bằng mã bí mật trả về lúc nộp.
//  - adminRouter (/api/admin/mock-exams): admin soạn đề (giống form bài tập) và xem danh sách bài làm.
// Bài làm được chấm bằng đúng hàng đợi chấm AI của bài tập (gradingQueue, loại 'mock').
const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { getDb } = require('../db/database');
const { authMiddleware, requireRole } = require('../middleware/auth');
const { uploadMockExam, uploadMockSubmission } = require('../middleware/upload');
const { enqueue, gradeMock } = require('../services/gradingQueue');
const { needsAiGrading, stripAnswers, stripHsaAnswers } = require('../services/homeworkParts');
const { computeMaxScore } = require('../services/homeworkScoring');
const { scheduleRubricGeneration, sanitizePartsConfig, sanitizeHsaConfig, sanitizeTimeLimit, originalName } = require('../services/homeworkForm');
const { getFields, saveFields, validateInfo } = require('../services/mockInfoFields');
const jwt = require('jsonwebtoken');
const { getJwtSecret } = require('../services/security');

const UPLOADS = path.join(__dirname, '../../uploads');
const rmFile = (dir, name) => {
  if (!name) return;
  const f = path.join(UPLOADS, dir, name);
  if (fs.existsSync(f)) { try { fs.unlinkSync(f); } catch { /* ignore */ } }
};
const parseFiles = (json) => { try { const a = JSON.parse(json || '[]'); return Array.isArray(a) ? a : []; } catch { return []; } };

// Kiểu bài + cấu hình câu hỏi + thang điểm từ form (dùng chung cho tạo/sửa đề)
function examConfigFromBody(body) {
  const examType = body.exam_type === 'hsa' ? 'hsa' : 'thpt';
  if (examType === 'hsa') {
    const hsaJson = sanitizeHsaConfig(body.hsa_config);
    const hsaCfg = hsaJson ? JSON.parse(hsaJson) : null;
    return { examType, partsJson: null, hsaJson, maxScore: hsaCfg ? hsaCfg.questions.length : 0 };
  }
  const partsJson = sanitizePartsConfig(body.parts_config);
  const rawSum = computeMaxScore(partsJson);
  const provided = parseFloat(body.max_score);
  return { examType, partsJson, hsaJson: null, maxScore: isFinite(provided) && provided > 0 ? provided : (rawSum != null ? rawSum : 10) };
}

// Khối lớp 1–12 (số nguyên), khác → null
function parseGrade(v) {
  const n = parseInt(v);
  return Number.isInteger(n) && n >= 1 && n <= 12 ? n : null;
}

// Loại đề: 'tsa' / 'hsa' (thi đánh giá tư duy / năng lực — không theo lớp), khác → null (đề theo lớp 6–12)
const TRACKS = ['tsa', 'hsa'];
const parseTrack = (v) => (TRACKS.includes(String(v || '').toLowerCase()) ? String(v).toLowerCase() : null);
// Link video chữa: chỉ nhận http(s)
const parseVideoUrl = (v) => { const u = String(v || '').trim(); return /^https?:\/\//i.test(u) ? u.slice(0, 500) : null; };
// Đề mục phải thuộc đúng khối của đề (đề TSA/HSA hoặc "mọi khối" thì không có đề mục)
function parseSection(db, sectionId, grade, track) {
  const id = parseInt(sectionId);
  if (!id || track || !grade) return null;
  return db.prepare('SELECT id FROM mock_sections WHERE id=? AND grade=?').get(id, grade) ? id : null;
}

// Năm học dạng "YYYY-(YYYY+1)" (vd "2026-2027"); rỗng → null; sai định dạng → 'invalid'
function parseSchoolYear(v) {
  const s = String(v ?? '').trim();
  if (!s) return null;
  const m = /^(\d{4})-(\d{4})$/.exec(s);
  return m && Number(m[2]) === Number(m[1]) + 1 ? s : 'invalid';
}

// Đề gửi cho khách: KHÔNG có đáp án, không có file đáp án / ghi chú chấm / quy chuẩn nhận xét
function publicExam(e) {
  return {
    id: e.id, title: e.title, description: e.description, max_score: e.max_score, grade: e.grade ?? null,
    track: e.track || null, section_id: e.section_id || null, school_year: e.school_year || null,
    exam_type: e.exam_type === 'hsa' ? 'hsa' : 'thpt', time_limit_minutes: e.time_limit_minutes,
    has_pdf: !!e.pdf_file,
    parts_config: e.exam_type === 'hsa' ? null : stripAnswers(e.parts_config),
    hsa_config: e.exam_type === 'hsa' ? stripHsaAnswers(e.hsa_config) : null,
  };
}

// ════════════════════════════════ Công khai ════════════════════════════════
const publicRouter = express.Router();

// Chống gửi bài ồ ạt (mỗi bài làm tốn lượt AI chấm): khách tối đa 6 bài / giờ / IP.
// Học sinh đã đăng nhập tính theo TÀI KHOẢN (cả lớp hay dùng chung một mạng nên không tính theo IP): 20 bài / giờ.
const RATE_WINDOW_MS = 60 * 60e3;
const RATE_MAX = 6;
const RATE_MAX_STUDENT = 20;
const recentByIp = new Map();
function recentOf(key) {
  const now = Date.now();
  const list = (recentByIp.get(key) || []).filter((t) => now - t < RATE_WINDOW_MS);
  if (list.length) recentByIp.set(key, list); else recentByIp.delete(key);
  return list;
}
const rateKey = (req) => (req.mockStudent ? `hs:${req.mockStudent.id}` : req.ip);
const rateLimited = (req) => recentOf(rateKey(req)).length >= (req.mockStudent ? RATE_MAX_STUDENT : RATE_MAX);
// Chỉ tính các lần nộp THÀNH CÔNG (nhập sai thông tin rồi sửa lại không bị trừ lượt)
const recordSubmit = (req) => recentByIp.set(rateKey(req), [...recentOf(rateKey(req)), Date.now()]);

// Học sinh đang đăng nhập (thi thử không cần điền thông tin). CHỈ nhận token ở header Authorization —
// không nhận cookie phiên, để trang web khác không thể nộp bài thay học sinh (CSRF).
// Trả về { id, full_name, class_name } của tài khoản học sinh đang hoạt động; khách / vai trò khác → null.
function studentFromRequest(req) {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return null;
  let payload;
  try { payload = jwt.verify(token, getJwtSecret()); } catch { return null; }
  if (!payload || payload.role !== 'student') return null;
  const db = getDb();
  const u = db.prepare("SELECT id, full_name FROM users WHERE id=? AND role='student' AND active=1").get(payload.id);
  if (!u) return null;
  const classes = db.prepare(`
    SELECT c.title FROM class_students cs JOIN classes c ON c.id=cs.class_id
    WHERE cs.student_id=? AND c.active=1 ORDER BY c.id
  `).all(u.id).map((c) => c.title);
  return { id: u.id, full_name: u.full_name, class_name: classes.join(', ').slice(0, 200) };
}

// Các ô thông tin khách phải điền trước khi làm bài (admin tự chỉnh) — đặt TRƯỚC '/:id'
publicRouter.get('/info-fields', (req, res) => {
  res.json(getFields(getDb()).filter((f) => f.enabled).map(({ key, label, type, placeholder, required }) => ({ key, label, type, placeholder, required })));
});

// Đề mục của các lớp (Giữa kì I, Cuối kì I…) — đặt TRƯỚC '/:id'
publicRouter.get('/sections', (req, res) => {
  res.json(getDb().prepare('SELECT id, grade, name, display_order FROM mock_sections ORDER BY grade, display_order, id').all());
});

// ?grade=9 → chỉ các đề dành cho khối 9 + đề dùng chung mọi khối (grade NULL)
publicRouter.get('/', (req, res) => {
  const grade = parseGrade(req.query.grade);
  const rows = getDb().prepare(`SELECT * FROM mock_exams WHERE active=1 ${grade ? 'AND (grade IS NULL OR grade=?)' : ''} ORDER BY display_order, created_at DESC`)
    .all(...(grade ? [grade] : []));
  res.json(rows.map(publicExam));
});

publicRouter.get('/:id', (req, res) => {
  const e = getDb().prepare('SELECT * FROM mock_exams WHERE id=? AND active=1').get(req.params.id);
  if (!e) return res.status(404).json({ message: 'Không tìm thấy đề thi' });
  res.json(publicExam(e));
});

// File đề (chỉ file ĐỀ — file đáp án không bao giờ phục vụ ra ngoài)
publicRouter.get('/:id/pdf', (req, res) => {
  const e = getDb().prepare('SELECT pdf_file FROM mock_exams WHERE id=? AND active=1').get(req.params.id);
  const f = e?.pdf_file ? path.join(UPLOADS, 'mock', e.pdf_file) : null;
  if (!f || !fs.existsSync(f)) return res.status(404).json({ message: 'Không tìm thấy đề thi' });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.sendFile(f);
});

// Nộp bài: thông tin học sinh + ảnh/PDF bài làm và/hoặc đáp án điền trên giao diện (structured_answers)
publicRouter.post('/:id/attempts', (req, res, next) => {
  req.mockStudent = studentFromRequest(req);
  if (rateLimited(req)) return res.status(429).json({ message: 'Bạn đã nộp quá nhiều bài trong một giờ. Vui lòng thử lại sau.' });
  next();
}, uploadMockSubmission.any(), (req, res) => {
  const uploaded = req.files || [];
  const cleanup = () => uploaded.forEach((f) => rmFile('mock_submissions', f.filename));
  const fail = (code, message) => { cleanup(); res.status(code).json({ message }); };

  const db = getDb();
  const exam = db.prepare('SELECT * FROM mock_exams WHERE id=? AND active=1').get(req.params.id);
  if (!exam) return fail(404, 'Không tìm thấy đề thi');

  const b = req.body || {};
  const student = req.mockStudent;
  let builtin, extra, grade;
  if (student) {
    // Học sinh đã đăng nhập: không điền thông tin — lấy họ tên + lớp từ tài khoản. Khối: theo đề
    // (đề TSA/HSA → 12), đề "mọi khối" thì theo khối học sinh đang xem (có thể để trống).
    builtin = { full_name: student.full_name, class_name: student.class_name, school: '', gpa: null, parent_phone: '' };
    extra = [];
    grade = parseGrade(exam.grade) || (exam.track ? 12 : parseGrade(b.grade));
  } else {
    // Khách: kiểm tra thông tin theo đúng các ô admin đã cấu hình (bật/tắt, bắt buộc, ô thêm)
    const v = validateInfo(getFields(db), b);
    const firstErr = Object.values(v.errors)[0];
    if (firstErr) return fail(400, firstErr);
    ({ builtin, extra } = v);
    grade = parseGrade(builtin.grade);
    if (!grade) return fail(400, 'Vui lòng chọn khối lớp');
  }

  let structuredJson = null;
  if (b.structured_answers) {
    try {
      const parsed = JSON.parse(b.structured_answers);
      if (parsed && typeof parsed === 'object') structuredJson = JSON.stringify(parsed);
    } catch { /* bỏ qua nếu không hợp lệ */ }
  }
  if (uploaded.length === 0 && !structuredJson) return fail(400, 'Cần điền bài làm hoặc nộp ít nhất một file');

  const aiGrade = needsAiGrading(exam);
  const token = crypto.randomBytes(18).toString('hex');
  const r = db.prepare(`
    INSERT INTO mock_attempts (exam_id,full_name,grade,class_name,school,gpa,parent_phone,extra_info,files,structured_answers,access_token,ip,submitted_at,grading_status,grading_attempts,student_id)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?)
  `).run(exam.id, builtin.full_name, grade, builtin.class_name || '', builtin.school || '', builtin.gpa, builtin.parent_phone || '',
    extra.length ? JSON.stringify(extra) : null,
    uploaded.length ? JSON.stringify(uploaded.map((f) => f.filename)) : null, structuredJson,
    token, req.ip, new Date().toISOString(), aiGrade ? 'pending' : null, student ? student.id : null);
  recordSubmit(req);
  if (aiGrade) enqueue(r.lastInsertRowid, 'mock');
  res.status(201).json({ id: r.lastInsertRowid, token, grading: aiGrade });
});

// Bài làm + đề của nó, chỉ khi đúng mã bí mật (trả về lúc nộp); sai → null
function attemptByToken(id, token) {
  const a = getDb().prepare(`
    SELECT a.*, e.title exam_title, e.max_score, e.exam_type, e.answer_file, e.solution_video_url, e.parts_config, e.hsa_config
    FROM mock_attempts a JOIN mock_exams e ON a.exam_id=e.id WHERE a.id=?
  `).get(id);
  const t = String(token || '');
  if (!a || !t || t.length !== a.access_token.length || !crypto.timingSafeEqual(Buffer.from(t), Buffer.from(a.access_token))) return null;
  return a;
}
// "Thi xong": đã nộp và không còn chờ/đang chấm → được xem đáp án, video chữa, bài chấm
const finished = (a) => !['pending', 'grading', 'scheduled'].includes(a.grading_status);
const gradedPageList = (a) => {
  try { const g = a.graded_pages ? JSON.parse(a.graded_pages) : null; return g && Array.isArray(g.pages) ? g.pages.filter((p) => p && p.name) : []; } catch { return []; }
};

// Kết quả bài làm — chỉ người giữ mã bí mật (trả về lúc nộp) xem được
publicRouter.get('/attempts/:id', (req, res) => {
  const a = attemptByToken(req.params.id, req.query.token);
  if (!a) return res.status(404).json({ message: 'Không tìm thấy bài làm' });
  let details = null;
  try { details = a.grading_details ? JSON.parse(a.grading_details) : null; } catch { details = null; }
  const done = finished(a);
  res.json({
    id: a.id, exam_title: a.exam_title, exam_type: a.exam_type, max_score: a.max_score, full_name: a.full_name,
    grade: a.grade, class_name: a.class_name, school: a.school, gpa: a.gpa, parent_phone: a.parent_phone,
    extra_info: (() => { try { return a.extra_info ? JSON.parse(a.extra_info) : []; } catch { return []; } })(),
    submitted_at: a.submitted_at, grading_status: a.grading_status,
    score: a.score, feedback: a.score !== null ? a.feedback : null, grading_details: a.score !== null ? details : null,
    // Xem lại sau khi thi xong: bài chấm (ảnh AI sửa), đáp án (file + đáp án từng câu), video chữa
    review: done ? {
      graded_pages: gradedPageList(a).length,
      // Tên file để tạo link (đuôi đúng loại file → trình xem biết là PDF hay ảnh)
      answer_file_name: a.answer_file ? `dap-an${path.extname(a.answer_file).toLowerCase() || '.pdf'}` : null,
      solution_video_url: a.solution_video_url || null,
      exam_type: a.exam_type === 'hsa' ? 'hsa' : 'thpt',
      parts_config: a.exam_type === 'hsa' ? null : a.parts_config,
      hsa_config: a.exam_type === 'hsa' ? a.hsa_config : null,
      structured_answers: a.structured_answers,
    } : null,
  });
});

// File đáp án của đề — chỉ người đã nộp bài (đúng mã) và đã chấm xong
publicRouter.get('/attempts/:id/answer/:fname', (req, res) => {
  const a = attemptByToken(req.params.id, req.query.token);
  const f = a && finished(a) && a.answer_file ? path.join(UPLOADS, 'mock', a.answer_file) : null;
  if (!f || !fs.existsSync(f)) return res.status(404).json({ message: 'Không có file đáp án' });
  res.setHeader('Cache-Control', 'private, max-age=300');
  res.sendFile(f);
});

// Ảnh bài làm đã chấm (thứ n, từ 0) — chỉ người đã nộp bài (đúng mã)
publicRouter.get('/attempts/:id/graded/:n.jpg', (req, res) => {
  const a = attemptByToken(req.params.id, req.query.token);
  const p = a && finished(a) ? gradedPageList(a)[parseInt(req.params.n)] : null;
  const name = p && path.basename(String(p.name));
  const f = name ? path.join(UPLOADS, 'graded', name) : null;
  if (!f || !fs.existsSync(f)) return res.status(404).json({ message: 'Không tìm thấy ảnh' });
  res.setHeader('Cache-Control', 'private, max-age=300');
  res.sendFile(f);
});

// ════════════════════════════════ Admin ════════════════════════════════
const adminRouter = express.Router();
adminRouter.use(authMiddleware, requireRole('admin'));

// Cấu hình các ô thông tin khách phải điền trước khi làm đề — đặt TRƯỚC '/:id'
adminRouter.get('/info-fields', (req, res) => res.json(getFields(getDb())));
adminRouter.put('/info-fields', (req, res) => {
  const fields = saveFields(getDb(), req.body && req.body.fields);
  res.json({ fields, message: 'Đã lưu thông tin cần điền' });
});

// ── Đề mục trong từng lớp (Giữa kì I, Cuối kì I…) — đặt TRƯỚC '/:id' ──
adminRouter.get('/sections', (req, res) => {
  res.json(getDb().prepare(`SELECT s.*, (SELECT COUNT(*) FROM mock_exams e WHERE e.section_id=s.id) exam_count
    FROM mock_sections s ORDER BY s.grade, s.display_order, s.id`).all());
});
adminRouter.post('/sections', (req, res) => {
  const b = req.body || {};
  const grade = parseGrade(b.grade);
  const name = String(b.name || '').trim().slice(0, 80);
  if (!grade || !name) return res.status(400).json({ message: 'Cần chọn lớp và nhập tên đề mục' });
  const db = getDb();
  const order = (db.prepare('SELECT MAX(display_order) m FROM mock_sections WHERE grade=?').get(grade).m || 0) + 1;
  const r = db.prepare('INSERT INTO mock_sections (grade, name, display_order) VALUES (?, ?, ?)').run(grade, name, order);
  res.status(201).json({ id: r.lastInsertRowid });
});
adminRouter.put('/sections/:id', (req, res) => {
  const db = getDb();
  const s = db.prepare('SELECT * FROM mock_sections WHERE id=?').get(req.params.id);
  if (!s) return res.status(404).json({ message: 'Không tìm thấy đề mục' });
  const b = req.body || {};
  const name = b.name !== undefined ? String(b.name).trim().slice(0, 80) : s.name;
  if (!name) return res.status(400).json({ message: 'Tên đề mục không được trống' });
  const order = b.display_order !== undefined ? parseInt(b.display_order) || 0 : s.display_order;
  db.prepare('UPDATE mock_sections SET name=?, display_order=? WHERE id=?').run(name, order, s.id);
  res.json({ message: 'Đã lưu đề mục' });
});
// Xoá đề mục: các đề trong mục chuyển về "Chưa phân mục" (không xoá đề)
adminRouter.delete('/sections/:id', (req, res) => {
  const db = getDb();
  db.transaction(() => {
    db.prepare('UPDATE mock_exams SET section_id=NULL WHERE section_id=?').run(req.params.id);
    db.prepare('UPDATE outlines SET section_id=NULL WHERE section_id=?').run(req.params.id); // Đề cương dùng chung đề mục
    db.prepare('DELETE FROM mock_sections WHERE id=?').run(req.params.id);
  })();
  res.json({ message: 'Đã xoá đề mục' });
});

adminRouter.get('/', (req, res) => {
  res.json(getDb().prepare(`
    SELECT e.*, (SELECT COUNT(*) FROM mock_attempts a WHERE a.exam_id=e.id) attempt_count
    FROM mock_exams e ORDER BY e.display_order, e.created_at DESC
  `).all());
});

const examFiles = uploadMockExam.fields([{ name: 'pdf_file', maxCount: 1 }, { name: 'answer_file', maxCount: 1 }]);

adminRouter.post('/', examFiles, (req, res) => {
  const b = req.body || {};
  const pdf = req.files?.pdf_file?.[0];
  const ans = req.files?.answer_file?.[0];
  const fail = (message) => { rmFile('mock', pdf?.filename); rmFile('mock', ans?.filename); return res.status(400).json({ message }); };
  if (!String(b.title || '').trim()) return fail('Cần tiêu đề đề thi');
  const schoolYear = parseSchoolYear(b.school_year);
  if (schoolYear === 'invalid') return fail('Năm học không hợp lệ (vd 2026-2027)');
  const { examType, partsJson, hsaJson, maxScore } = examConfigFromBody(b);
  const db = getDb();
  const track = parseTrack(b.track);
  const grade = track ? null : parseGrade(b.grade);
  const r = db.prepare(`
    INSERT INTO mock_exams (title,description,pdf_file,pdf_name,answer_file,answer_name,max_score,grading_note,parts_config,exam_type,hsa_config,time_limit_minutes,display_order,active,created_by,grade,track,section_id,solution_video_url,school_year)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `).run(String(b.title).trim(), b.description || null, pdf?.filename || null, originalName(pdf), ans?.filename || null, originalName(ans),
    maxScore, b.grading_note || null, partsJson, examType, hsaJson, sanitizeTimeLimit(b.time_limit_minutes),
    parseInt(b.display_order) || 0, b.active === '0' || b.active === 'false' ? 0 : 1, req.user.id, grade,
    track, parseSection(db, b.section_id, grade, track), parseVideoUrl(b.solution_video_url), schoolYear);
  scheduleRubricGeneration(r.lastInsertRowid, ans?.filename || null, partsJson, { table: 'mock_exams', uploadDir: 'mock' });
  res.status(201).json({ id: r.lastInsertRowid });
});

adminRouter.put('/:id', examFiles, (req, res) => {
  const db = getDb();
  const e = db.prepare('SELECT * FROM mock_exams WHERE id=?').get(req.params.id);
  const pdf = req.files?.pdf_file?.[0];
  const ans = req.files?.answer_file?.[0];
  const drop = () => { rmFile('mock', pdf?.filename); rmFile('mock', ans?.filename); };
  if (!e) { drop(); return res.status(404).json({ message: 'Không tìm thấy đề thi' }); }
  const b = req.body || {};
  const sets = []; const vals = [];
  const set = (col, v) => { sets.push(`${col}=?`); vals.push(v); };
  if (b.title !== undefined) { if (!String(b.title).trim()) { drop(); return res.status(400).json({ message: 'Cần tiêu đề đề thi' }); } set('title', String(b.title).trim()); }
  if (b.school_year !== undefined) {
    const sy = parseSchoolYear(b.school_year);
    if (sy === 'invalid') { drop(); return res.status(400).json({ message: 'Năm học không hợp lệ (vd 2026-2027)' }); }
    set('school_year', sy);
  }
  if (b.description !== undefined) set('description', b.description || null);
  if (b.grading_note !== undefined) set('grading_note', b.grading_note || null);
  if (b.time_limit_minutes !== undefined) set('time_limit_minutes', sanitizeTimeLimit(b.time_limit_minutes));
  if (b.display_order !== undefined) set('display_order', parseInt(b.display_order) || 0);
  if (b.grade !== undefined || b.track !== undefined || b.section_id !== undefined) {
    const track = b.track !== undefined ? parseTrack(b.track) : e.track;
    const grade = track ? null : (b.grade !== undefined ? parseGrade(b.grade) : e.grade);
    set('track', track); set('grade', grade);
    set('section_id', parseSection(db, b.section_id !== undefined ? b.section_id : e.section_id, grade, track));
  }
  if (b.solution_video_url !== undefined) set('solution_video_url', parseVideoUrl(b.solution_video_url));
  if (b.active !== undefined) set('active', b.active === '0' || b.active === 'false' ? 0 : 1);
  let partsJson;
  if (b.exam_type !== undefined) {
    const cfg = examConfigFromBody(b);
    partsJson = cfg.partsJson;
    set('exam_type', cfg.examType); set('parts_config', cfg.partsJson); set('hsa_config', cfg.hsaJson); set('max_score', cfg.maxScore);
  }
  if (pdf) { set('pdf_file', pdf.filename); set('pdf_name', originalName(pdf)); rmFile('mock', e.pdf_file); }
  if (ans) { set('answer_file', ans.filename); set('answer_name', originalName(ans)); rmFile('mock', e.answer_file); }
  if (sets.length) { vals.push(e.id); db.prepare(`UPDATE mock_exams SET ${sets.join(',')} WHERE id=?`).run(...vals); }
  if (partsJson !== undefined || ans) {
    scheduleRubricGeneration(e.id, ans?.filename || e.answer_file, partsJson !== undefined ? partsJson : e.parts_config, { table: 'mock_exams', uploadDir: 'mock' });
  }
  res.json({ message: 'Đã cập nhật' });
});

// Xóa file đề / file đáp án đã đính kèm (kind: 'pdf' | 'answer')
adminRouter.delete('/:id/files/:kind', (req, res) => {
  const db = getDb();
  const e = db.prepare('SELECT * FROM mock_exams WHERE id=?').get(req.params.id);
  if (!e) return res.status(404).json({ message: 'Không tìm thấy đề thi' });
  if (req.params.kind === 'pdf') { rmFile('mock', e.pdf_file); db.prepare('UPDATE mock_exams SET pdf_file=NULL,pdf_name=NULL WHERE id=?').run(e.id); }
  else if (req.params.kind === 'answer') { rmFile('mock', e.answer_file); db.prepare('UPDATE mock_exams SET answer_file=NULL,answer_name=NULL,feedback_rubric=NULL WHERE id=?').run(e.id); }
  else return res.status(400).json({ message: 'Loại file không hợp lệ' });
  res.json({ message: 'Đã xóa file' });
});

// Xóa đề: xóa luôn mọi bài làm của đề đó (kèm file)
adminRouter.delete('/:id', (req, res) => {
  const db = getDb();
  const e = db.prepare('SELECT * FROM mock_exams WHERE id=?').get(req.params.id);
  if (!e) return res.status(404).json({ message: 'Không tìm thấy đề thi' });
  const attempts = db.prepare('SELECT files FROM mock_attempts WHERE exam_id=?').all(e.id);
  attempts.forEach((a) => parseFiles(a.files).forEach((f) => rmFile('mock_submissions', f)));
  db.transaction(() => {
    db.prepare('DELETE FROM mock_attempts WHERE exam_id=?').run(e.id);
    db.prepare('DELETE FROM mock_exams WHERE id=?').run(e.id);
  })();
  rmFile('mock', e.pdf_file); rmFile('mock', e.answer_file);
  res.json({ message: 'Đã xóa đề thi' });
});

// Danh sách bài làm (mới nhất trước); ?exam_id= để lọc theo đề
adminRouter.get('/attempts/list', (req, res) => {
  const examId = parseInt(req.query.exam_id);
  const rows = getDb().prepare(`
    SELECT a.id, a.exam_id, a.full_name, a.grade, a.class_name, a.school, a.gpa, a.parent_phone, a.extra_info, a.files, a.structured_answers,
           a.submitted_at, a.score, a.feedback, a.grading_details, a.graded_by_ai, a.grading_status, a.student_id,
           u.username student_username,
           e.title exam_title, e.max_score, e.exam_type
    FROM mock_attempts a JOIN mock_exams e ON a.exam_id=e.id
    LEFT JOIN users u ON u.id=a.student_id
    ${Number.isFinite(examId) ? 'WHERE a.exam_id=?' : ''}
    ORDER BY a.submitted_at DESC
  `).all(...(Number.isFinite(examId) ? [examId] : []));
  res.json(rows.map((r) => ({ ...r, files: parseFiles(r.files) })));
});

adminRouter.post('/attempts/:id/regrade', async (req, res) => {
  try {
    const result = await gradeMock(Number(req.params.id), { force: true });
    if (!result) return res.status(400).json({ message: 'Đề chưa có đáp án để chấm tự động' });
    res.json(result);
  } catch (err) {
    res.status(500).json({ message: `Chấm lại lỗi: ${err.message}` });
  }
});

adminRouter.delete('/attempts/:id', (req, res) => {
  const db = getDb();
  const a = db.prepare('SELECT files FROM mock_attempts WHERE id=?').get(req.params.id);
  if (!a) return res.status(404).json({ message: 'Không tìm thấy bài làm' });
  parseFiles(a.files).forEach((f) => rmFile('mock_submissions', f));
  db.prepare('DELETE FROM mock_attempts WHERE id=?').run(req.params.id);
  res.json({ message: 'Đã xóa bài làm' });
});

module.exports = { publicRouter, adminRouter };
