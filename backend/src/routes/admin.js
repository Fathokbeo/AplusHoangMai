const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const path = require('path');
const fs = require('fs');
const { getDb } = require('../db/database');
const { authMiddleware, requireRole } = require('../middleware/auth');
const { uploadAd, uploadCourseThumbnail } = require('../middleware/upload');
const { hardDeleteCourse } = require('../services/cascade');

router.use(authMiddleware, requireRole('admin'));

// ── Stats ──────────────────────────────────────────────────────────────
router.get('/stats', (req, res) => {
  const db = getDb();
  res.json({
    totalStudents: db.prepare("SELECT COUNT(*) c FROM users WHERE role='student' AND active=1").get().c,
    totalTeachers: db.prepare("SELECT COUNT(*) c FROM users WHERE role='teacher' AND active=1").get().c,
    totalCourses: db.prepare("SELECT COUNT(*) c FROM courses WHERE active=1").get().c,
    totalClasses: db.prepare("SELECT COUNT(*) c FROM classes WHERE active=1").get().c,
    totalHomework: db.prepare("SELECT COUNT(*) c FROM homework").get().c,
    totalSubmissions: db.prepare("SELECT COUNT(*) c FROM submissions").get().c,
  });
});

// ── Users ──────────────────────────────────────────────────────────────
router.get('/users', (req, res) => {
  const db = getDb();
  const { role } = req.query;
  let query = 'SELECT id,username,full_name,parent_phone,role,created_at,active,plain_password FROM users';
  const params = [];
  if (role) { query += ' WHERE role=?'; params.push(role); }
  query += ' ORDER BY created_at DESC';
  const rows = db.prepare(query).all(...params);
  // Gắn danh sách lớp cho học sinh → admin có thể chia/lọc theo lớp để thao tác.
  const classStmt = db.prepare(`
    SELECT cl.id, cl.title, co.title course_title
    FROM class_students cs JOIN classes cl ON cs.class_id=cl.id
    LEFT JOIN courses co ON cl.course_id=co.id
    WHERE cs.student_id=? AND cl.active=1 ORDER BY cl.title
  `);
  rows.forEach(u => { if (u.role === 'student') u.classes = classStmt.all(u.id); });
  res.json(rows);
});

router.post('/users', (req, res) => {
  const { username, password, full_name, parent_phone, role } = req.body;
  if (!username || !password || !full_name || !role) {
    return res.status(400).json({ message: 'Thiếu thông tin bắt buộc' });
  }
  if (!['teacher', 'student'].includes(role)) {
    return res.status(400).json({ message: 'Role không hợp lệ' });
  }
  const db = getDb();
  if (db.prepare('SELECT id FROM users WHERE username=?').get(username)) {
    return res.status(400).json({ message: 'Tên đăng nhập đã tồn tại' });
  }
  const result = db.prepare(
    'INSERT INTO users (username,password,plain_password,full_name,parent_phone,role,created_by) VALUES (?,?,?,?,?,?,?)'
  ).run(username, bcrypt.hashSync(password, 10), password, full_name, parent_phone || null, role, req.user.id);
  res.status(201).json({ id: result.lastInsertRowid, username, full_name, role });
});

router.put('/users/:id', (req, res) => {
  const { full_name, parent_phone, password, active } = req.body;
  const db = getDb();
  const sets = []; const vals = [];
  if (full_name) { sets.push('full_name=?'); vals.push(full_name); }
  if (parent_phone !== undefined) { sets.push('parent_phone=?'); vals.push(parent_phone); }
  if (password) { sets.push('password=?'); vals.push(bcrypt.hashSync(password, 10)); sets.push('plain_password=?'); vals.push(password); }
  if (active !== undefined) { sets.push('active=?'); vals.push(active ? 1 : 0); }
  if (sets.length === 0) return res.status(400).json({ message: 'Không có gì để cập nhật' });
  vals.push(req.params.id);
  db.prepare(`UPDATE users SET ${sets.join(',')} WHERE id=?`).run(...vals);
  res.json({ message: 'Cập nhật thành công' });
});

// Xóa thật (hard delete) — dọn sạch toàn bộ dữ liệu liên quan
function hardDeleteUser(db, userId) {
  // Bài nộp của học sinh này (+ xóa file)
  const subs = db.prepare('SELECT file_path FROM submissions WHERE student_id=?').all(userId);
  subs.forEach(s => {
    if (s.file_path) {
      const f = path.join(__dirname, '../../uploads/submissions', s.file_path);
      if (fs.existsSync(f)) fs.unlinkSync(f);
    }
  });
  db.prepare('DELETE FROM submissions WHERE student_id=?').run(userId);
  db.prepare('DELETE FROM homework_attempts WHERE student_id=?').run(userId);
  db.prepare('DELETE FROM homework_marks WHERE student_id=?').run(userId);
  db.prepare('DELETE FROM class_students WHERE student_id=?').run(userId);

  // Nếu là giáo viên: xóa các lớp do họ phụ trách + dữ liệu con
  const taughtClasses = db.prepare('SELECT id FROM classes WHERE teacher_id=?').all(userId);
  for (const c of taughtClasses) {
    db.prepare('DELETE FROM submissions WHERE homework_id IN (SELECT id FROM homework WHERE class_id=?)').run(c.id);
    db.prepare('DELETE FROM homework_attempts WHERE homework_id IN (SELECT id FROM homework WHERE class_id=?)').run(c.id);
    db.prepare('DELETE FROM homework_marks WHERE homework_id IN (SELECT id FROM homework WHERE class_id=?)').run(c.id);
    db.prepare('DELETE FROM homework WHERE class_id=?').run(c.id);
    db.prepare('DELETE FROM lessons WHERE class_id=?').run(c.id);
    db.prepare('DELETE FROM class_students WHERE class_id=?').run(c.id);
  }
  db.prepare('DELETE FROM classes WHERE teacher_id=?').run(userId);
  db.prepare('DELETE FROM course_teachers WHERE teacher_id=?').run(userId);

  // Khóa học do họ tạo: giữ lại nhưng gỡ liên kết người tạo
  db.prepare('UPDATE courses SET created_by=NULL WHERE created_by=?').run(userId);
  // Gỡ liên kết người tạo ở các tài khoản khác
  db.prepare('UPDATE users SET created_by=NULL WHERE created_by=?').run(userId);

  db.prepare('DELETE FROM users WHERE id=?').run(userId);
}

router.delete('/users/:id', (req, res) => {
  const db = getDb();
  if (parseInt(req.params.id) === req.user.id) {
    return res.status(400).json({ message: 'Không thể xóa chính mình' });
  }
  db.transaction(() => hardDeleteUser(db, parseInt(req.params.id)))();
  res.json({ message: 'Đã xóa vĩnh viễn' });
});

// Xóa nhiều tài khoản cùng lúc
router.post('/users/bulk-delete', (req, res) => {
  const { ids } = req.body;
  if (!Array.isArray(ids) || ids.length === 0) {
    return res.status(400).json({ message: 'Chưa chọn tài khoản nào' });
  }
  const db = getDb();
  const targets = ids.map(Number).filter(id => id !== req.user.id);
  db.transaction(() => targets.forEach(id => hardDeleteUser(db, id)))();
  res.json({ message: `Đã xóa ${targets.length} tài khoản`, deleted: targets.length });
});

// ── Advertisements ─────────────────────────────────────────────────────
router.get('/ads', (req, res) => {
  const db = getDb();
  res.json(db.prepare('SELECT * FROM advertisements ORDER BY ad_order,created_at DESC').all());
});

router.post('/ads', uploadAd.single('image'), (req, res) => {
  if (!req.file) return res.status(400).json({ message: 'Cần file ảnh' });
  const { title, link, order } = req.body;
  const db = getDb();
  const result = db.prepare(
    'INSERT INTO advertisements (image_path,title,link,ad_order) VALUES (?,?,?,?)'
  ).run(req.file.filename, title || null, link || null, parseInt(order) || 0);
  res.status(201).json({ id: result.lastInsertRowid, image_path: req.file.filename, title });
});

router.put('/ads/:id', (req, res) => {
  const { title, link, order, active } = req.body;
  const db = getDb();
  const sets = []; const vals = [];
  if (title !== undefined) { sets.push('title=?'); vals.push(title); }
  if (link !== undefined) { sets.push('link=?'); vals.push(link); }
  if (order !== undefined) { sets.push('ad_order=?'); vals.push(parseInt(order)); }
  if (active !== undefined) { sets.push('active=?'); vals.push(active ? 1 : 0); }
  if (sets.length > 0) { vals.push(req.params.id); db.prepare(`UPDATE advertisements SET ${sets.join(',')} WHERE id=?`).run(...vals); }
  res.json({ message: 'Đã cập nhật' });
});

router.delete('/ads/:id', (req, res) => {
  const db = getDb();
  const ad = db.prepare('SELECT * FROM advertisements WHERE id=?').get(req.params.id);
  if (ad) {
    const imgPath = path.join(__dirname, '../../uploads/ads', ad.image_path);
    if (fs.existsSync(imgPath)) fs.unlinkSync(imgPath);
    db.prepare('DELETE FROM advertisements WHERE id=?').run(req.params.id);
  }
  res.json({ message: 'Đã xóa' });
});

// ── Courses ────────────────────────────────────────────────────────────
router.get('/courses', (req, res) => {
  const db = getDb();
  res.json(db.prepare(`
    SELECT c.*, u.full_name creator_name,
    (SELECT COUNT(*) FROM classes cl WHERE cl.course_id=c.id AND cl.active=1) class_count
    FROM courses c LEFT JOIN users u ON c.created_by=u.id
    WHERE c.active=1 ORDER BY c.created_at DESC
  `).all());
});

// Xác thực teacher_id là giáo viên hợp lệ (nếu có truyền). Trả về id giáo viên hoặc null.
function resolveTeacherId(db, teacherId) {
  if (!teacherId) return null;
  const t = db.prepare("SELECT id FROM users WHERE id=? AND role='teacher'").get(teacherId);
  return t ? t.id : undefined; // undefined = không hợp lệ
}

// Danh mục khóa học (THCS, THPT, HSA, TSA…): chữ tự do, tối đa 40 ký tự, trống = chưa phân loại
const cleanCategory = (v) => { const t = String(v ?? '').trim().replace(/\s+/g, ' '); return t ? t.slice(0, 40) : null; };
// Lịch học của lớp (vd "Thứ 2, 4, 6: 18:00 – 19:30"), mỗi dòng một buổi — hiện ở trang khóa học công khai
const { cleanScheduleGrid } = require('../services/scheduleGrid');
const cleanSchedule = (v) => String(v ?? '').trim().slice(0, 500) || null;

router.post('/courses', (req, res) => {
  const { title, description, teacher_id, category, schedule } = req.body;
  if (!title) return res.status(400).json({ message: 'Cần tiêu đề khóa học' });
  const db = getDb();
  // created_by = giáo viên được chỉ định (để khóa hiện trong "Khóa học của tôi" của GV đó), hoặc admin nếu bỏ trống.
  const tid = resolveTeacherId(db, teacher_id);
  if (tid === undefined) return res.status(400).json({ message: 'Giáo viên không hợp lệ' });
  const result = db.prepare(
    'INSERT INTO courses (title,description,created_by,category,schedule) VALUES (?,?,?,?,?)'
  ).run(title, description || null, tid || req.user.id, cleanCategory(category), cleanScheduleGrid(schedule));
  res.status(201).json({ id: result.lastInsertRowid, title });
});

router.post('/courses/:id/thumbnail', uploadCourseThumbnail.single('thumbnail'), (req, res) => {
  if (!req.file) return res.status(400).json({ message: 'Cần file ảnh' });
  const db = getDb();
  db.prepare('UPDATE courses SET thumbnail=? WHERE id=?').run(req.file.filename, req.params.id);
  res.json({ thumbnail: req.file.filename });
});

router.put('/courses/:id', (req, res) => {
  const { title, description, active, teacher_id, category, schedule } = req.body;
  const db = getDb();
  const sets = []; const vals = [];
  if (title) { sets.push('title=?'); vals.push(title); }
  if (description !== undefined) { sets.push('description=?'); vals.push(description); }
  if (active !== undefined) { sets.push('active=?'); vals.push(active ? 1 : 0); }
  if (category !== undefined) { sets.push('category=?'); vals.push(cleanCategory(category)); }
  if (schedule !== undefined) { sets.push('schedule=?'); vals.push(cleanScheduleGrid(schedule)); }
  // Chỉ định lại giáo viên phụ trách khóa (created_by). Bỏ trống → admin quản lý.
  let newTeacherId;
  if (teacher_id !== undefined) {
    const tid = resolveTeacherId(db, teacher_id);
    if (tid === undefined) return res.status(400).json({ message: 'Giáo viên không hợp lệ' });
    newTeacherId = tid || req.user.id;
    sets.push('created_by=?'); vals.push(newTeacherId);
  }
  if (sets.length > 0) {
    vals.push(req.params.id);
    db.transaction(() => {
      db.prepare(`UPDATE courses SET ${sets.join(',')} WHERE id=?`).run(...vals);
      // Một khóa học chỉ do 1 giáo viên phụ trách → mọi lớp trong khóa luôn theo giáo viên của khóa.
      if (newTeacherId !== undefined) {
        db.prepare('UPDATE classes SET teacher_id=? WHERE course_id=?').run(newTeacherId, req.params.id);
      }
    })();
  }
  res.json({ message: 'Đã cập nhật' });
});

router.delete('/courses/:id', (req, res) => {
  const db = getDb();
  db.transaction(() => hardDeleteCourse(db, parseInt(req.params.id)))();
  res.json({ message: 'Đã xóa vĩnh viễn' });
});

// Assign/remove teacher from course
router.get('/courses/:id/teachers', (req, res) => {
  const db = getDb();
  res.json(db.prepare(`
    SELECT u.id,u.full_name,u.username,ct.can_edit
    FROM course_teachers ct JOIN users u ON ct.teacher_id=u.id WHERE ct.course_id=?
  `).all(req.params.id));
});

router.post('/courses/:id/teachers', (req, res) => {
  const { teacher_id, can_edit } = req.body;
  const db = getDb();
  db.prepare('INSERT OR REPLACE INTO course_teachers (course_id,teacher_id,can_edit) VALUES (?,?,?)').run(req.params.id, teacher_id, can_edit ? 1 : 0);
  res.json({ message: 'Đã gán giáo viên' });
});

router.delete('/courses/:id/teachers/:teacherId', (req, res) => {
  const db = getDb();
  db.prepare('DELETE FROM course_teachers WHERE course_id=? AND teacher_id=?').run(req.params.id, req.params.teacherId);
  res.json({ message: 'Đã xóa' });
});

// Course detail with classes
router.get('/courses/:id/detail', (req, res) => {
  const db = getDb();
  const course = db.prepare('SELECT co.*,u.full_name creator_name FROM courses co LEFT JOIN users u ON co.created_by=u.id WHERE co.id=?').get(req.params.id);
  if (!course) return res.status(404).json({ message: 'Không tìm thấy' });
  const classes = db.prepare(`
    SELECT cl.*,u.full_name teacher_name,
    (SELECT COUNT(*) FROM class_students cs WHERE cs.class_id=cl.id) student_count,
    (SELECT COUNT(*) FROM lessons l WHERE l.class_id=cl.id) lesson_count,
    (SELECT COUNT(*) FROM homework h WHERE h.class_id=cl.id) homework_count
    FROM classes cl LEFT JOIN users u ON cl.teacher_id=u.id
    WHERE cl.course_id=? AND cl.active=1 ORDER BY cl.created_at
  `).all(req.params.id);
  res.json({ ...course, classes });
});

// Admin: add class to course
router.post('/courses/:id/classes', (req, res) => {
  const { title, description, schedule } = req.body;
  if (!title) return res.status(400).json({ message: 'Cần tiêu đề lớp học' });
  const db = getDb();
  const course = db.prepare('SELECT * FROM courses WHERE id=? AND active=1').get(req.params.id);
  if (!course) return res.status(404).json({ message: 'Không tìm thấy khóa học' });
  // Lớp luôn do giáo viên phụ trách khóa học đảm nhận, kể cả khi admin là người tạo lớp.
  const tid = course.created_by || req.user.id;
  const result = db.prepare(
    'INSERT INTO classes (course_id,title,description,teacher_id,schedule) VALUES (?,?,?,?,?)'
  ).run(req.params.id, title, description || null, tid, cleanSchedule(schedule));
  res.status(201).json({ id: result.lastInsertRowid, title });
});

// Get all classes (admin view)
router.get('/classes', (req, res) => {
  const db = getDb();
  res.json(db.prepare(`
    SELECT cl.*,co.title course_title,u.full_name teacher_name,
    (SELECT COUNT(*) FROM class_students cs WHERE cs.class_id=cl.id) student_count
    FROM classes cl LEFT JOIN courses co ON cl.course_id=co.id LEFT JOIN users u ON cl.teacher_id=u.id
    WHERE cl.active=1 ORDER BY cl.created_at DESC
  `).all());
});

// ── Kho API key Gemini cho AI chấm bài ─────────────────────────────────────────────────
// Nhiều key cùng lúc; hệ thống tự đổi key / đổi model mạnh khi chạm giới hạn. Key KHÔNG bao giờ được
// trả về đầy đủ — chỉ dạng che (6 ký tự đầu + 4 ký tự cuối).
const aiKeys = require('../services/aiKeys');
const KEY_RE = /^[A-Za-z0-9._-]{20,200}$/;

router.get('/ai-keys', (req, res) => {
  const { gradingModels, strongModels, fallbackModels } = require('../services/aiGrading');
  const db = getDb();
  const models = gradingModels();
  const status = aiKeys.statusList(models);
  const rows = db.prepare('SELECT id, label, active, created_at FROM ai_keys ORDER BY id').all();
  // Key đang tắt không nằm trong statusList → thêm vào để admin bật lại / xoá
  const inactive = db.prepare('SELECT id, api_key, label, created_at FROM ai_keys WHERE active=0 ORDER BY id').all()
    .map((r) => ({ id: r.id, source: 'db', label: r.label || '', masked: aiKeys.mask(r.api_key), active: false, models: [], calls: 0 }));
  const byId = new Map(rows.map((r) => [r.id, r]));
  // Lượt gọi Gemini hôm nay (ngày lượt của Google) — cả thành công lẫn từng loại lỗi. statusList và allKeys
  // cùng thứ tự → băm key thật theo vị trí để ghép (không trả key thật ra ngoài)
  const geminiUsage = require('../services/geminiUsage');
  const usage = geminiUsage.stats();
  const all = aiKeys.allKeys();
  const todayOf = (s, i) => {
    if (s.provider !== 'gemini') return undefined;
    const k = all[i] && all[i].key && aiKeys.mask(all[i].key) === s.masked ? all[i]
      : all.find((x) => (s.id ? x.id === s.id : aiKeys.mask(x.key) === s.masked));
    return (k && usage.keys[geminiUsage.keyId(k.key)]) || null;
  };
  res.json({
    models,
    strong: strongModels(),
    fallback: fallbackModels(),
    usage,
    keys: [
      ...status.map((s, i) => ({ ...s, active: true, created_at: s.id ? (byId.get(s.id) || {}).created_at : null, today: todayOf(s, i) })),
      ...inactive,
    ],
  });
});

// Thêm nhiều key cùng lúc: dán mỗi key 1 dòng (hoặc cách nhau dấu phẩy)
router.post('/ai-keys', (req, res) => {
  const list = aiKeys.splitKeys(req.body && req.body.keys);
  const label = String((req.body && req.body.label) || '').trim().slice(0, 60) || null;
  if (!list.length) return res.status(400).json({ message: 'Chưa có key nào hợp lệ — dán mỗi key 1 dòng' });
  const db = getDb();
  const ins = db.prepare('INSERT OR IGNORE INTO ai_keys (api_key, label) VALUES (?, ?)');
  let added = 0, duplicates = 0, invalid = 0;
  list.forEach((k) => {
    if (!KEY_RE.test(k)) { invalid++; return; }
    const r = ins.run(k, label);
    if (r.changes) added++; else duplicates++;
  });
  res.json({ added, duplicates, invalid, message: `Đã thêm ${added} key${duplicates ? `, ${duplicates} key đã có sẵn` : ''}${invalid ? `, ${invalid} dòng không phải key` : ''}` });
});

router.put('/ai-keys/:id', (req, res) => {
  const db = getDb();
  const { active, label } = req.body || {};
  if (active !== undefined) db.prepare('UPDATE ai_keys SET active=? WHERE id=?').run(active ? 1 : 0, req.params.id);
  if (label !== undefined) db.prepare('UPDATE ai_keys SET label=? WHERE id=?').run(String(label).trim().slice(0, 60) || null, req.params.id);
  res.json({ message: 'Đã lưu' });
});

router.delete('/ai-keys/:id', (req, res) => {
  getDb().prepare('DELETE FROM ai_keys WHERE id=?').run(req.params.id);
  res.json({ message: 'Đã xoá key' });
});

// Credit Claude: đã tiêu (ước tính theo bảng giá) + trần mỗi ngày (tổng credit ÷ 30, hoặc tự đặt)
router.get('/claude-budget', (req, res) => {
  res.json(require('../services/claudeBudget').report(30));
});
router.put('/claude-budget', (req, res) => {
  const budget = require('../services/claudeBudget');
  try {
    budget.saveSettings(req.body || {});
    res.json({ message: 'Đã lưu cài đặt credit Claude', report: budget.report(30) });
  } catch (e) {
    res.status(400).json({ message: e.message });
  }
});

// Model Claude theo vai trò + bật/tắt chế độ gửi lô (rẻ 50%)
router.get('/claude-models', (req, res) => {
  const roles = require('../services/claudeRoles');
  res.json({ ...roles.getSettings(), options: roles.MODEL_OPTIONS, roles: roles.ROLES });
});
router.put('/claude-models', (req, res) => {
  const roles = require('../services/claudeRoles');
  try {
    const settings = roles.saveSettings(req.body || {});
    res.json({ message: 'Đã lưu', settings });
  } catch (e) {
    res.status(400).json({ message: e.message });
  }
});

// Kiểm tra key còn dùng được không: chỉ gọi lệnh liệt kê model (KHÔNG tốn lượt chấm bài)
router.post('/ai-keys/test', async (req, res) => {
  const { apiGet } = require('../services/geminiClient');
  const { redactSecrets } = require('../services/security');
  const results = await Promise.all(aiKeys.allKeys().map(async ({ key, id, source, provider }) => {
    try {
      // Key Claude: hỏi thông tin model chấm (không tốn token). Hết credit thì lệnh này vẫn chạy được → chỉ báo key hợp lệ.
      if (provider === 'claude') {
        const Anthropic = require('@anthropic-ai/sdk');
        try {
          await new Anthropic({ apiKey: key, maxRetries: 0, timeout: 30_000 }).models.retrieve('claude-opus-5-5');
          aiKeys.markOk(key);
          return { id: id || null, source, masked: aiKeys.mask(key), ok: true, message: 'Key Claude dùng được' };
        } catch (e) {
          const msg = redactSecrets(String((e && e.message) || e));
          if (e && (e.status === 401 || e.status === 403)) aiKeys.markBad(key, msg);
          return { id: id || null, source, masked: aiKeys.mask(key), ok: false, message: msg.slice(0, 160) };
        }
      }
      const r = await apiGet('models?pageSize=1', key);
      if (r.ok) return { id: id || null, source, masked: aiKeys.mask(key), ok: true, message: 'Key dùng được' };
      const msg = redactSecrets((r.body && r.body.error && r.body.error.message) || `HTTP ${r.status}`);
      if (r.status === 400 || r.status === 401 || r.status === 403) aiKeys.markBad(key, msg);
      return { id: id || null, source, masked: aiKeys.mask(key), ok: false, message: msg.slice(0, 160) };
    } catch (e) {
      return { id: id || null, source, masked: aiKeys.mask(key), ok: false, message: redactSecrets(e.message).slice(0, 160) };
    }
  }));
  res.json({ results });
});

// ── Sổ kinh nghiệm chấm AI (toàn trung tâm) ─────────────────────────────────────────────
router.get('/ai-lessons', (req, res) => {
  const { listLessons } = require('../services/gradingLessons');
  res.json(listLessons(getDb()));
});
// Admin thêm kinh nghiệm chung (áp dụng cho mọi bài tập)
router.post('/ai-lessons', (req, res) => {
  const { addLesson } = require('../services/gradingLessons');
  const id = addLesson(getDb(), { homeworkId: null, text: req.body && req.body.lesson, createdBy: req.user.id, context: 'Admin thêm' });
  if (!id) return res.status(400).json({ message: 'Nội dung quá ngắn' });
  res.json({ id, message: 'Đã thêm kinh nghiệm' });
});

// ── Xem thử việc chọn trang đáp án cần chấm (answerKeyPages) trên 1 bài tập thật — chỉ admin, gọi model nhẹ 1 lần ──
// ?refresh=1 → hỏi AI chọn lại. Phạm vi = chỉ TỰ LUẬN (như khi học sinh điền phần khách quan trên giao diện).
router.get('/answer-key-pages/:hwId', async (req, res) => {
  const hw = getDb().prepare('SELECT id, title, answer_file, parts_config, grading_note FROM homework WHERE id=?').get(req.params.hwId);
  if (!hw) return res.status(404).json({ message: 'Không tìm thấy bài tập' });
  if (!hw.answer_file || !/\.pdf$/i.test(hw.answer_file)) return res.json({ id: hw.id, title: hw.title, skip: 'không có file đáp án PDF' });
  const filePath = path.join(__dirname, '../../uploads/homework', path.basename(hw.answer_file));
  if (!fs.existsSync(filePath)) return res.json({ id: hw.id, title: hw.title, skip: 'thiếu file' });
  try {
    const { gradingScope, liteModels } = require('../services/aiGrading');
    const { parsePartsConfig } = require('../services/homeworkParts');
    const akp = require('../services/answerKeyPages');
    const cfg = parsePartsConfig(hw.parts_config);
    const scope = cfg ? { multiple_choice: false, true_false: false, short_answer: false, essay: true } : null;
    const b = gradingScope(cfg, scope, hw.grading_note || '');
    const contextText = `${b.scopeBlock}${b.answerKeyBlock}${b.noteBlock}`;
    const store = new Map();
    const sel = await akp.chooseAndStore(filePath, 'preview', store, { contextText, generateJson: require('../services/geminiClient').generateJson, models: liteModels() });
    const texts = await akp.pdfPageTexts(filePath);
    res.json({
      id: hw.id, title: hw.title, total: texts.length, context: contextText.trim(),
      picked: sel ? sel.picked : null, labels: sel ? sel.labels : null, pages: sel ? sel.pages : null,
      stored: store.get('preview') || null,
      snippets: (sel ? sel.pages : []).map((p) => ({ page: p, text: String(texts[p - 1] || '').replace(/\s+/g, ' ').slice(0, 240) })),
    });
  } catch (e) {
    res.status(500).json({ message: e.message });
  }
});

module.exports = router;
