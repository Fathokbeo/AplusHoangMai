const express = require('express');
const router = express.Router();
const path = require('path');
const fs = require('fs');
const bcrypt = require('bcryptjs');
const { getDb } = require('../db/database');
const { authMiddleware, requireRole } = require('../middleware/auth');
const { uploadVideo, uploadCourseThumbnail, uploadLessonFile, uploadAssistantPhoto, discardUploads } = require('../middleware/upload');
const { hardDeleteCourse, hardDeleteClass, hardDeleteStudent } = require('../services/cascade');
const { classRankingReport, classAverages, classMonthlySummary, classMonths } = require('../services/classRanking');
const { compareVietnameseName } = require('../services/vietnameseName');

router.use(authMiddleware, requireRole('teacher', 'admin'));

const activeStudent = (db, id) => db.prepare("SELECT id,full_name FROM users WHERE id=? AND role='student' AND active=1").get(id);
// Chương gửi lên phải thuộc đúng lớp; không thì coi như chưa xếp chương
const chapterInClass = (db, chapterId, classId) => (chapterId && db.prepare('SELECT id FROM chapters WHERE id=? AND class_id=?').get(chapterId, classId)?.id) || null;
const VIDEO_TYPES = ['youtube', 'local', 'url'];
function rmVideoFile(lesson) {
  if (!lesson || lesson.video_type !== 'local' || !lesson.video_url) return;
  try { fs.unlinkSync(path.join(__dirname, '../../uploads/videos', path.basename(lesson.video_url))); } catch { /* ignore */ }
}

// Thêm 1 học sinh vào class_students, giữ đúng vị trí trong danh sách của lớp:
// - Lớp CHƯA từng kéo thả (custom_student_order=0): thứ tự hiển thị luôn tính lại theo bảng chữ cái
//   ở GET /classes/:id nên sort_order không quan trọng, chỉ cần thêm cuối cho đơn giản.
// - Lớp ĐÃ từng kéo thả (custom_student_order=1): thứ tự hiển thị = sort_order đã lưu, nên học sinh mới
//   phải được CHÈN đúng vị trí bảng chữ cái (so khớp compareVietnameseName), không phải luôn đẩy xuống cuối.
function insertStudentSorted(db, classId, studentId, fullName, customOrder) {
  const maxOrder = db.prepare('SELECT COALESCE(MAX(sort_order),0) m FROM class_students WHERE class_id=?').get(classId).m;
  if (!customOrder) {
    db.prepare('INSERT INTO class_students (class_id,student_id,sort_order) VALUES (?,?,?)').run(classId, studentId, maxOrder + 1);
    return;
  }
  const existing = db.prepare(`
    SELECT cs.sort_order, u.full_name FROM class_students cs JOIN users u ON cs.student_id=u.id
    WHERE cs.class_id=? ORDER BY cs.sort_order
  `).all(classId);
  if (existing.length === 0) {
    db.prepare('INSERT INTO class_students (class_id,student_id,sort_order) VALUES (?,?,?)').run(classId, studentId, maxOrder + 1);
    return;
  }
  // Thứ tự đã kéo thả có thể KHÔNG theo bảng chữ cái (giáo viên chỉnh tay), nên không thể dò tuần tự
  // theo vị trí hiện tại. Thay vào đó tìm "hàng xóm gần nhất về tên" (so toàn bộ danh sách) rồi chèn
  // ngay sau vị trí hiện tại của hàng xóm đó — luôn cho vị trí hợp lý dù thứ tự gốc có xáo trộn thế nào.
  let predecessor = null; // học sinh có tên gần nhất, đứng trước fullName theo bảng chữ cái
  existing.forEach((s) => {
    if (compareVietnameseName(s.full_name, fullName) < 0) {
      if (!predecessor || compareVietnameseName(s.full_name, predecessor.full_name) > 0) predecessor = s;
    }
  });
  const insertOrder = predecessor ? predecessor.sort_order + 1 : existing[0].sort_order;
  db.prepare('UPDATE class_students SET sort_order = sort_order + 1 WHERE class_id=? AND sort_order >= ?').run(classId, insertOrder);
  db.prepare('INSERT INTO class_students (class_id,student_id,sort_order) VALUES (?,?,?)').run(classId, studentId, insertOrder);
}

// ── Students ───────────────────────────────────────────────────────────
// Học sinh của giáo viên: do mình tạo HOẶC đang học lớp mình phụ trách (admin tạo / xếp lớp cũng thấy)
const OWN_STUDENT = '(created_by=? OR id IN (SELECT cs.student_id FROM class_students cs JOIN classes cl ON cl.id=cs.class_id WHERE cl.teacher_id=? AND cl.active=1))';
router.get('/students', (req, res) => {
  const db = getDb();
  let q = "SELECT id,username,full_name,parent_phone,created_at FROM users WHERE role='student' AND active=1";
  const p = [];
  if (req.user.role === 'teacher') { q += ` AND ${OWN_STUDENT}`; p.push(req.user.id, req.user.id); }
  const students = db.prepare(q + ' ORDER BY full_name').all(...p);

  // Gắn danh sách lớp mỗi học sinh đang học
  const classStmt = db.prepare(`
    SELECT cl.id, cl.title, co.title course_title
    FROM class_students cs JOIN classes cl ON cs.class_id=cl.id
    LEFT JOIN courses co ON cl.course_id=co.id
    WHERE cs.student_id=? AND cl.active=1 ORDER BY cl.title
  `);
  students.forEach(s => { s.classes = classStmt.all(s.id); });
  res.json(students);
});

router.post('/students', (req, res) => {
  const { username, password, full_name, parent_phone } = req.body;
  if (!username || !password || !full_name) return res.status(400).json({ message: 'Thiếu thông tin' });
  const db = getDb();
  if (db.prepare('SELECT id FROM users WHERE username=?').get(username)) {
    return res.status(400).json({ message: 'Tên đăng nhập đã tồn tại' });
  }
  const result = db.prepare(
    'INSERT INTO users (username,password,plain_password,full_name,parent_phone,role,created_by) VALUES (?,?,?,?,?,?,?)'
  ).run(username, bcrypt.hashSync(password, 10), password, full_name, parent_phone || null, 'student', req.user.id);
  res.status(201).json({ id: result.lastInsertRowid, username, full_name });
});

router.get('/all-students', (req, res) => {
  const db = getDb();
  res.json(db.prepare("SELECT id,username,full_name,parent_phone FROM users WHERE role='student' AND active=1 ORDER BY full_name").all());
});

// Trợ giảng đã có: dùng cho trang quản lý trợ giảng và cho việc gán thêm vào lớp khác.
// ?exclude_class_id= bỏ những người đã có trong lớp đó.
router.get('/all-assistants', (req, res) => {
  const db = getDb();
  const p = [];
  let q = `
    SELECT a.id, a.full_name, a.phone, a.facebook_url, a.photo, a.schedule,
      (SELECT GROUP_CONCAT(cl.title, ', ') FROM class_assistants ca JOIN classes cl ON ca.class_id=cl.id
        WHERE ca.assistant_id=a.id AND cl.active=1) class_titles,
      (SELECT COUNT(*) FROM class_assistants ca JOIN classes cl ON ca.class_id=cl.id
        WHERE ca.assistant_id=a.id AND cl.active=1) class_count
    FROM assistants a
    WHERE EXISTS (
      SELECT 1 FROM class_assistants ca JOIN classes cl ON ca.class_id=cl.id
      WHERE ca.assistant_id=a.id AND cl.active=1${req.user.role === 'teacher' ? ' AND cl.teacher_id=?' : ''}
    )`;
  if (req.user.role === 'teacher') p.push(req.user.id);
  if (req.query.exclude_class_id) {
    q += ' AND NOT EXISTS (SELECT 1 FROM class_assistants ca2 WHERE ca2.assistant_id=a.id AND ca2.class_id=?)';
    p.push(req.query.exclude_class_id);
  }
  res.json(db.prepare(q + ' ORDER BY a.full_name').all(...p));
});

// ── Tổng quan "thông minh" cho giáo viên: bài đến hạn HÔM NAY (đã hết hạn trong ngày + sắp hết hạn), số bài AI
// đang chấm, hạn nộp từ ngày mai trở đi kèm tỉ lệ đã nộp, danh sách lớp kèm số liệu. Admin thấy toàn bộ lớp.
// ?from=&to= (ISO): đầu & cuối "hôm nay" theo giờ máy người dùng; không gửi → theo giờ máy chủ.
// ?week_from=&week_to= (ISO): đầu thứ Hai & cuối Chủ nhật tuần này (giờ máy người dùng) → mục "Trong tuần".
router.get('/overview', (req, res) => {
  const db = getDb();
  const now = new Date().toISOString();
  const iso = (v) => { const d = new Date(String(v || '')); return isNaN(d.getTime()) ? null : d.toISOString(); };
  const d0 = new Date(); d0.setHours(0, 0, 0, 0);
  const d1 = new Date(); d1.setHours(23, 59, 59, 999);
  const dayFrom = iso(req.query.from) || d0.toISOString();
  const dayTo = iso(req.query.to) || d1.toISOString();
  const own = req.user.role === 'teacher' ? ' AND cl.teacher_id=?' : '';
  const p = req.user.role === 'teacher' ? [req.user.id] : [];
  const toGrade = db.prepare(`
    SELECT s.id submission_id, s.submitted_at, s.grading_status, u.full_name,
           h.id homework_id, h.title homework_title, cl.id class_id, cl.title class_title
    FROM submissions s JOIN homework h ON s.homework_id=h.id JOIN classes cl ON h.class_id=cl.id JOIN users u ON s.student_id=u.id
    WHERE cl.active=1 AND s.score IS NULL AND (s.grading_status IS NULL OR s.grading_status='failed')${own}
    ORDER BY s.submitted_at LIMIT 30
  `).all(...p);
  const aiPending = db.prepare(`
    SELECT COUNT(*) c FROM submissions s JOIN homework h ON s.homework_id=h.id JOIN classes cl ON h.class_id=cl.id
    WHERE cl.active=1 AND s.grading_status IN ('pending','grading','scheduled')${own}
  `).get(...p).c;
  const hwCols = `h.id, h.title, h.due_date, cl.id class_id, cl.title class_title,
      (SELECT COUNT(*) FROM class_students cs JOIN users u ON u.id=cs.student_id WHERE cs.class_id=cl.id AND u.active=1) total,
      (SELECT COUNT(*) FROM submissions s WHERE s.homework_id=h.id) submitted,
      (SELECT COUNT(*) FROM submissions s WHERE s.homework_id=h.id AND s.score IS NULL AND (s.grading_status IS NULL OR s.grading_status='failed')) to_grade`;
  // Hôm nay: hạn nộp nằm trong ngày (kể cả đã qua giờ hạn)
  const today = db.prepare(`
    SELECT ${hwCols} FROM homework h JOIN classes cl ON h.class_id=cl.id
    WHERE cl.active=1 AND h.due_date IS NOT NULL AND h.due_date>=? AND h.due_date<=?${own}
    ORDER BY h.due_date
  `).all(dayFrom, dayTo, ...p);
  // Sắp đến hạn: từ sau hôm nay trở đi
  const upcoming = db.prepare(`
    SELECT ${hwCols} FROM homework h JOIN classes cl ON h.class_id=cl.id
    WHERE cl.active=1 AND h.due_date IS NOT NULL AND h.due_date>?${own}
    ORDER BY h.due_date LIMIT 8
  `).all(dayTo, ...p);
  // Trong tuần: hạn nộp trong tuần này (thứ Hai → Chủ nhật), TRỪ hôm nay (đã có ở mục "Hôm nay")
  const weekFrom = iso(req.query.week_from);
  const weekTo = iso(req.query.week_to);
  const week = weekFrom && weekTo ? db.prepare(`
    SELECT ${hwCols} FROM homework h JOIN classes cl ON h.class_id=cl.id
    WHERE cl.active=1 AND h.due_date IS NOT NULL AND h.due_date>=? AND h.due_date<=? AND (h.due_date<? OR h.due_date>?)${own}
    ORDER BY h.due_date
  `).all(weekFrom, weekTo, dayFrom, dayTo, ...p) : [];
  // Lớp học: sĩ số, số bài tập, bài chờ chấm tay, hạn nộp gần nhất, điểm TB cả lớp tháng này (thang 10)
  const classes = db.prepare(`
    SELECT cl.id, cl.title, co.title course_title,
      (SELECT COUNT(*) FROM class_students cs JOIN users u ON u.id=cs.student_id WHERE cs.class_id=cl.id AND u.active=1) student_count,
      (SELECT COUNT(*) FROM homework h WHERE h.class_id=cl.id) homework_count,
      (SELECT COUNT(*) FROM submissions s JOIN homework h ON s.homework_id=h.id
        WHERE h.class_id=cl.id AND s.score IS NULL AND (s.grading_status IS NULL OR s.grading_status='failed')) to_grade,
      (SELECT COUNT(*) FROM submissions s JOIN homework h ON s.homework_id=h.id
        WHERE h.class_id=cl.id AND s.grading_status IN ('pending','grading','scheduled')) ai_waiting,
      (SELECT MIN(h.due_date) FROM homework h WHERE h.class_id=cl.id AND h.due_date>=?) next_due
    FROM classes cl LEFT JOIN courses co ON cl.course_id=co.id
    WHERE cl.active=1${own}
    ORDER BY co.title, cl.title
  `).all(now, ...p).map((c) => {
    const avgs = [...classAverages(db, c.id).values()].map((v) => v.avg).filter((v) => v !== null);
    return { ...c, class_avg: avgs.length ? Math.round((avgs.reduce((a, b) => a + b, 0) / avgs.length) * 10) / 10 : null };
  });
  const studentTotal = db.prepare(`SELECT COUNT(*) c FROM users WHERE role='student' AND active=1${req.user.role === 'teacher' ? ` AND ${OWN_STUDENT}` : ''}`)
    .get(...(req.user.role === 'teacher' ? [req.user.id, req.user.id] : [])).c;
  res.json({ student_total: studentTotal, today, week, to_grade: toGrade, ai_pending: aiPending, upcoming, classes, day: { from: dayFrom, to: dayTo } });
});

// ── Courses (teacher can create & manage own courses) ──────────────────
router.get('/my-courses', (req, res) => {
  const db = getDb();
  const p = [];
  let q = `
    SELECT co.*, u.full_name creator_name,
    (SELECT COUNT(*) FROM classes cl WHERE cl.course_id=co.id AND cl.active=1) class_count,
    (SELECT COUNT(*) FROM classes cl
      JOIN class_students cs ON cl.id=cs.class_id
      WHERE cl.course_id=co.id AND cl.active=1) student_count
    FROM courses co LEFT JOIN users u ON co.created_by=u.id
    WHERE co.active=1`;
  if (req.user.role === 'teacher') { q += ' AND co.created_by=?'; p.push(req.user.id); }
  res.json(db.prepare(q + ' ORDER BY co.created_at DESC').all(...p));
});

// Danh mục khóa học (THCS, THPT, HSA, TSA…): chữ tự do, tối đa 40 ký tự, trống = chưa phân loại
const cleanCategory = (v) => { const t = String(v ?? '').trim().replace(/\s+/g, ' '); return t ? t.slice(0, 40) : null; };
// Lịch học của lớp (vd "Thứ 2, 4, 6: 18:00 – 19:30"), mỗi dòng một buổi — hiện ở trang khóa học công khai
const { cleanScheduleGrid } = require('../services/scheduleGrid');
const cleanSchedule = (v) => String(v ?? '').trim().slice(0, 500) || null;

router.post('/courses', (req, res) => {
  const { title, description, category, schedule } = req.body;
  if (!title) return res.status(400).json({ message: 'Cần tiêu đề khóa học' });
  const db = getDb();
  const result = db.prepare(
    'INSERT INTO courses (title,description,created_by,category,schedule) VALUES (?,?,?,?,?)'
  ).run(title, description || null, req.user.id, cleanCategory(category), cleanScheduleGrid(schedule));
  res.status(201).json({ id: result.lastInsertRowid, title });
});

// Upload/change thumbnail separately
router.post('/courses/:courseId/thumbnail', uploadCourseThumbnail.single('thumbnail'), (req, res) => {
  if (!req.file) return res.status(400).json({ message: 'Cần file ảnh' });
  const db = getDb();
  const course = db.prepare('SELECT created_by FROM courses WHERE id=?').get(req.params.courseId);
  if (!course) { discardUploads(req); return res.status(404).json({ message: 'Không tìm thấy khóa học' }); }
  if (req.user.role === 'teacher' && course.created_by !== req.user.id) { discardUploads(req); return res.status(403).json({ message: 'Forbidden' }); }
  db.prepare('UPDATE courses SET thumbnail=? WHERE id=?').run(req.file.filename, req.params.courseId);
  res.json({ thumbnail: req.file.filename });
});

router.get('/courses/:courseId', (req, res) => {
  const db = getDb();
  const course = db.prepare('SELECT co.*,u.full_name creator_name FROM courses co LEFT JOIN users u ON co.created_by=u.id WHERE co.id=? AND co.active=1').get(req.params.courseId);
  if (!course) return res.status(404).json({ message: 'Không tìm thấy khóa học' });
  if (req.user.role === 'teacher' && course.created_by !== req.user.id) {
    return res.status(403).json({ message: 'Không có quyền truy cập' });
  }
  const classes = db.prepare(`
    SELECT cl.*,u.full_name teacher_name,
    (SELECT COUNT(*) FROM class_students cs WHERE cs.class_id=cl.id) student_count,
    (SELECT COUNT(*) FROM lessons l WHERE l.class_id=cl.id) lesson_count,
    (SELECT COUNT(*) FROM homework h WHERE h.class_id=cl.id) homework_count
    FROM classes cl LEFT JOIN users u ON cl.teacher_id=u.id
    WHERE cl.course_id=? AND cl.active=1 ORDER BY cl.created_at
  `).all(req.params.courseId);
  res.json({ ...course, classes });
});

router.put('/courses/:courseId', (req, res) => {
  const { title, description, category, schedule } = req.body;
  const db = getDb();
  const course = db.prepare('SELECT * FROM courses WHERE id=?').get(req.params.courseId);
  if (!course) return res.status(404).json({ message: 'Không tìm thấy' });
  if (req.user.role === 'teacher' && course.created_by !== req.user.id) return res.status(403).json({ message: 'Forbidden' });
  const sets = []; const vals = [];
  if (title) { sets.push('title=?'); vals.push(title); }
  if (description !== undefined) { sets.push('description=?'); vals.push(description); }
  if (category !== undefined) { sets.push('category=?'); vals.push(cleanCategory(category)); }
  if (schedule !== undefined) { sets.push('schedule=?'); vals.push(cleanScheduleGrid(schedule)); }
  if (sets.length > 0) { vals.push(req.params.courseId); db.prepare(`UPDATE courses SET ${sets.join(',')} WHERE id=?`).run(...vals); }
  res.json({ message: 'Đã cập nhật' });
});

router.delete('/courses/:courseId', (req, res) => {
  const db = getDb();
  const course = db.prepare('SELECT * FROM courses WHERE id=?').get(req.params.courseId);
  if (!course) return res.status(404).json({ message: 'Không tìm thấy' });
  if (req.user.role === 'teacher' && course.created_by !== req.user.id) return res.status(403).json({ message: 'Forbidden' });
  db.transaction(() => hardDeleteCourse(db, parseInt(req.params.courseId)))();
  res.json({ message: 'Đã xóa vĩnh viễn' });
});

// ── Classes (always inside a course) ──────────────────────────────────
router.post('/courses/:courseId/classes', (req, res) => {
  const { title, description, schedule } = req.body;
  if (!title) return res.status(400).json({ message: 'Cần tiêu đề lớp học' });
  const db = getDb();
  const course = db.prepare('SELECT * FROM courses WHERE id=? AND active=1').get(req.params.courseId);
  if (!course) return res.status(404).json({ message: 'Không tìm thấy khóa học' });
  if (req.user.role === 'teacher' && course.created_by !== req.user.id) return res.status(403).json({ message: 'Forbidden' });
  // Lớp luôn do giáo viên phụ trách khóa học đảm nhận, kể cả khi admin là người tạo lớp.
  const tid = course.created_by || req.user.id;
  const result = db.prepare(
    'INSERT INTO classes (course_id,title,description,teacher_id,schedule) VALUES (?,?,?,?,?)'
  ).run(req.params.courseId, title, description || null, tid, cleanSchedule(schedule));
  res.status(201).json({ id: result.lastInsertRowid, title });
});

router.get('/classes/:id', (req, res) => {
  const db = getDb();
  const cls = db.prepare(`
    SELECT cl.*,co.title course_title,co.id course_id_ref,u.full_name teacher_name
    FROM classes cl LEFT JOIN courses co ON cl.course_id=co.id LEFT JOIN users u ON cl.teacher_id=u.id
    WHERE cl.id=? AND cl.active=1
  `).get(req.params.id);
  if (!cls) return res.status(404).json({ message: 'Không tìm thấy lớp' });
  if (req.user.role === 'teacher' && cls.teacher_id !== req.user.id) {
    return res.status(403).json({ message: 'Không có quyền truy cập' });
  }
  // Chưa từng kéo thả sắp xếp → LUÔN hiển thị theo bảng chữ cái (tên riêng) tự động, kể cả khi vừa
  // thêm/xóa học sinh. Đã từng kéo thả → giữ đúng thứ tự đã lưu (sort_order), học sinh mới xếp cuối.
  const students = db.prepare(`
    SELECT u.id,u.username,u.full_name,u.parent_phone,u.plain_password,cs.sort_order FROM class_students cs
    JOIN users u ON cs.student_id=u.id WHERE cs.class_id=? AND u.active=1
  `).all(req.params.id);
  students.sort((a, b) => (cls.custom_student_order ? (a.sort_order - b.sort_order) : 0) || compareVietnameseName(a.full_name, b.full_name));
  students.forEach((s) => { delete s.sort_order; });
  const chapters = db.prepare('SELECT * FROM chapters WHERE class_id=? ORDER BY chapter_order,created_at').all(req.params.id);
  const lessons = db.prepare('SELECT * FROM lessons WHERE class_id=? ORDER BY lesson_order,created_at').all(req.params.id);
  const homework = db.prepare('SELECT * FROM homework WHERE class_id=? ORDER BY hw_order,created_at').all(req.params.id);
  homework.forEach((h) => { delete h.feedback_rubric; }); // nội bộ, không hiển thị trên web
  const assistants = db.prepare(`
    SELECT a.*, (SELECT COUNT(*) FROM class_assistants x WHERE x.assistant_id=a.id) class_count
    FROM class_assistants ca JOIN assistants a ON ca.assistant_id=a.id
    WHERE ca.class_id=? ORDER BY ca.created_at
  `).all(req.params.id);
  res.json({ ...cls, students, chapters, lessons, homework, assistants });
});

// ── Xếp hạng lớp theo THÁNG (giáo viên theo dõi thứ bậc, xem lại các tháng trước) ──
// ?month=YYYY-MM (tùy chọn, mặc định tháng hiện tại). Top 3 gắn huy chương vàng/bạc/đồng ở giao diện.
router.get('/classes/:id/ranking', (req, res) => {
  const db = getDb();
  const cls = db.prepare('SELECT * FROM classes WHERE id=? AND active=1').get(req.params.id);
  if (!cls) return res.status(404).json({ message: 'Không tìm thấy lớp' });
  if (req.user.role === 'teacher' && cls.teacher_id !== req.user.id) return res.status(403).json({ message: 'Forbidden' });

  res.json(classRankingReport(db, req.params.id, req.query.month));
});

// ── Tổng kết tháng của lớp ─────────────────────────────────────────────
// ?month=YYYY-MM (mặc định tháng hiện tại): các buổi (BTVN tạo trong tháng), điểm BTVN + 10 phút từng buổi,
// điểm kiểm tra cuối tháng (hệ số 2), điểm TB và hạng — cùng số liệu với bảng xếp hạng tháng.
router.get('/classes/:id/monthly-summary', (req, res) => {
  const db = getDb();
  const cls = db.prepare('SELECT * FROM classes WHERE id=? AND active=1').get(req.params.id);
  if (!cls) return res.status(404).json({ message: 'Không tìm thấy lớp' });
  if (req.user.role === 'teacher' && cls.teacher_id !== req.user.id) return res.status(403).json({ message: 'Forbidden' });
  const sum = classMonthlySummary(db, cls.id, req.query.month);
  // Thứ tự học sinh giống danh sách lớp (kéo thả hoặc theo tên)
  sum.students.sort((a, b) => (cls.custom_student_order ? (a.sort_order - b.sort_order) : 0) || compareVietnameseName(a.full_name, b.full_name));
  sum.students.forEach((s) => { delete s.sort_order; });
  const months = classMonths(db, cls.id);
  if (!months.includes(sum.current_month)) { months.push(sum.current_month); months.sort(); months.reverse(); }
  const course = cls.course_id ? db.prepare('SELECT title FROM courses WHERE id=?').get(cls.course_id) : null;
  res.json({ ...sum, months, class_title: cls.title, course_title: course?.title || null });
});

// Lưu điểm kiểm tra cuối tháng. Body: { month: 'YYYY-MM', scores: [{ student_id, score: 0–10 | null }] }
router.put('/classes/:id/month-tests', (req, res) => {
  const db = getDb();
  const cls = db.prepare('SELECT * FROM classes WHERE id=? AND active=1').get(req.params.id);
  if (!cls) return res.status(404).json({ message: 'Không tìm thấy lớp' });
  if (req.user.role === 'teacher' && cls.teacher_id !== req.user.id) return res.status(403).json({ message: 'Forbidden' });
  const ym = String(req.body?.month || '');
  if (!/^\d{4}-\d{2}$/.test(ym)) return res.status(400).json({ message: 'Tháng không hợp lệ' });
  const scores = Array.isArray(req.body?.scores) ? req.body.scores : [];
  if (!scores.length) return res.status(400).json({ message: 'Không có dữ liệu' });
  const inClass = db.prepare('SELECT 1 FROM class_students WHERE class_id=? AND student_id=?');
  const rows = [];
  for (const it of scores) {
    const sid = Number(it?.student_id);
    if (!inClass.get(cls.id, sid)) return res.status(400).json({ message: 'Học sinh không thuộc lớp' });
    const v = it.score === null || it.score === '' || it.score === undefined ? null : Number(String(it.score).replace(',', '.'));
    if (v !== null && !(Number.isFinite(v) && v >= 0 && v <= 10)) return res.status(400).json({ message: 'Điểm kiểm tra phải từ 0 đến 10' });
    rows.push([sid, v]);
  }
  const now = new Date().toISOString();
  const up = db.prepare(`INSERT INTO class_month_tests (class_id,student_id,ym,score,updated_at,updated_by) VALUES (?,?,?,?,?,?)
    ON CONFLICT(class_id,student_id,ym) DO UPDATE SET score=excluded.score, updated_at=excluded.updated_at, updated_by=excluded.updated_by`);
  db.transaction(() => rows.forEach(([sid, v]) => up.run(cls.id, sid, ym, v, now, req.user.id)))();
  res.json({ message: 'Đã lưu điểm kiểm tra' });
});

router.put('/classes/:id', (req, res) => {
  const { title, description, schedule } = req.body;
  const db = getDb();
  const cls = db.prepare('SELECT * FROM classes WHERE id=?').get(req.params.id);
  if (!cls) return res.status(404).json({ message: 'Không tìm thấy' });
  if (req.user.role === 'teacher' && cls.teacher_id !== req.user.id) return res.status(403).json({ message: 'Forbidden' });
  const sets = []; const vals = [];
  if (title) { sets.push('title=?'); vals.push(title); }
  if (description !== undefined) { sets.push('description=?'); vals.push(description); }
  if (schedule !== undefined) { sets.push('schedule=?'); vals.push(cleanSchedule(schedule)); }
  if (sets.length > 0) { vals.push(req.params.id); db.prepare(`UPDATE classes SET ${sets.join(',')} WHERE id=?`).run(...vals); }
  res.json({ message: 'Đã cập nhật' });
});

router.delete('/classes/:id', (req, res) => {
  const db = getDb();
  const cls = db.prepare('SELECT * FROM classes WHERE id=?').get(req.params.id);
  if (!cls) return res.status(404).json({ message: 'Không tìm thấy' });
  if (req.user.role === 'teacher' && cls.teacher_id !== req.user.id) return res.status(403).json({ message: 'Forbidden' });
  db.transaction(() => hardDeleteClass(db, parseInt(req.params.id)))();
  res.json({ message: 'Đã xóa vĩnh viễn' });
});

// ── Class list (flat, for dropdowns) ───────────────────────────────────
router.get('/classes', (req, res) => {
  const db = getDb();
  let q = `
    SELECT cl.id, cl.title, cl.teacher_id, co.title course_title
    FROM classes cl LEFT JOIN courses co ON cl.course_id=co.id
    WHERE cl.active=1`;
  const p = [];
  if (req.user.role === 'teacher') { q += ' AND cl.teacher_id=?'; p.push(req.user.id); }
  res.json(db.prepare(q + ' ORDER BY co.title, cl.title').all(...p));
});

// ── Class Students ─────────────────────────────────────────────────────
// Thêm học sinh vào lớp: tạo tài khoản mới (username/password) HOẶC thêm HS có sẵn (student_id)
router.post('/classes/:id/students', (req, res) => {
  const { student_id, username, password, full_name, parent_phone } = req.body;
  const db = getDb();
  const cls = db.prepare('SELECT * FROM classes WHERE id=?').get(req.params.id);
  if (!cls) return res.status(404).json({ message: 'Không tìm thấy lớp' });
  if (req.user.role === 'teacher' && cls.teacher_id !== req.user.id) return res.status(403).json({ message: 'Forbidden' });

  if (student_id && !activeStudent(db, student_id)) return res.status(404).json({ message: 'Không tìm thấy học sinh' });
  let sid = student_id;
  // Nếu không có student_id → tạo tài khoản học sinh mới
  if (!sid) {
    if (!username || !password || !full_name) {
      return res.status(400).json({ message: 'Cần tên đăng nhập, mật khẩu và họ tên' });
    }
    if (db.prepare('SELECT id FROM users WHERE username=?').get(username)) {
      return res.status(400).json({ message: 'Tên đăng nhập đã tồn tại' });
    }
    const r = db.prepare(
      'INSERT INTO users (username,password,plain_password,full_name,parent_phone,role,created_by) VALUES (?,?,?,?,?,?,?)'
    ).run(username, bcrypt.hashSync(password, 10), password, full_name, parent_phone || null, 'student', req.user.id);
    sid = r.lastInsertRowid;
  }

  try {
    const name = db.prepare('SELECT full_name FROM users WHERE id=?').get(sid).full_name;
    insertStudentSorted(db, req.params.id, sid, name, cls.custom_student_order);
    res.status(201).json({ message: 'Đã thêm học sinh vào lớp', student_id: sid });
  } catch (e) {
    if (e.message.includes('UNIQUE')) return res.status(400).json({ message: 'Học sinh đã trong lớp' });
    throw e;
  }
});

// Tạo tài khoản học sinh HÀNG LOẠT cho một lớp (nhập từ file Excel ở giao diện).
// Body: { students: [{ full_name, username, password, parent_phone }] }
// Trả về: số tạo thành công + danh sách dòng lỗi (trùng tên đăng nhập, thiếu thông tin...).
router.post('/classes/:id/students/bulk', (req, res) => {
  const { students } = req.body;
  if (!Array.isArray(students) || students.length === 0) {
    return res.status(400).json({ message: 'Danh sách học sinh trống' });
  }
  if (students.length > 500) {
    return res.status(400).json({ message: 'Tối đa 500 học sinh mỗi lần nhập' });
  }
  const db = getDb();
  const cls = db.prepare('SELECT * FROM classes WHERE id=?').get(req.params.id);
  if (!cls) return res.status(404).json({ message: 'Không tìm thấy lớp' });
  if (req.user.role === 'teacher' && cls.teacher_id !== req.user.id) return res.status(403).json({ message: 'Forbidden' });

  let created = 0;
  let addedExisting = 0; // tài khoản đã tồn tại (trùng khớp toàn bộ), được thêm thẳng vào lớp thay vì báo lỗi
  const errors = [];
  const existed = []; // danh sách tài khoản đã tồn tại từ trước, để thông báo cho giáo viên
  const insertUser = db.prepare(
    'INSERT INTO users (username,password,plain_password,full_name,parent_phone,role,created_by) VALUES (?,?,?,?,?,?,?)'
  );

  db.transaction(() => {
    students.forEach((row, i) => {
      const line = Number(row.row) || i + 1; // số dòng trong file Excel để báo lỗi dễ tìm
      const full_name = String(row.full_name || '').trim();
      const username = String(row.username || '').trim();
      const password = String(row.password || '').trim();
      const parent_phone = String(row.parent_phone || '').trim() || null;

      if (!full_name || !username || !password) {
        errors.push({ row: line, username, reason: 'Thiếu họ tên, tên đăng nhập hoặc mật khẩu' });
        return;
      }

      const existingUser = db.prepare('SELECT id,full_name,parent_phone,role,active FROM users WHERE username=?').get(username);
      let studentId;
      if (existingUser) {
        if (existingUser.role !== 'student' || !existingUser.active) {
          errors.push({ row: line, username, reason: 'Tên đăng nhập đã được dùng cho tài khoản khác' });
          return;
        }
        // Chỉ coi là "cùng một học sinh" khi họ tên VÀ số điện thoại khớp toàn bộ với tài khoản đã có,
        // tránh gộp nhầm hai học sinh khác nhau chỉ vì trùng tên đăng nhập.
        const sameName = existingUser.full_name.trim() === full_name;
        const samePhone = (existingUser.parent_phone || '') === (parent_phone || '');
        if (!sameName || !samePhone) {
          errors.push({ row: line, username, reason: 'Tên đăng nhập đã tồn tại nhưng họ tên/SĐT không khớp' });
          return;
        }
        studentId = existingUser.id;
      } else {
        const r = insertUser.run(username, bcrypt.hashSync(password, 10), password, full_name, parent_phone, 'student', req.user.id);
        studentId = r.lastInsertRowid;
      }

      const alreadyInClass = db.prepare('SELECT 1 FROM class_students WHERE class_id=? AND student_id=?').get(req.params.id, studentId);
      if (alreadyInClass) {
        if (existingUser) existed.push({ row: line, username, reason: 'Tài khoản đã tồn tại — đã có sẵn trong lớp này' });
        return;
      }

      insertStudentSorted(db, req.params.id, studentId, full_name, cls.custom_student_order);
      if (existingUser) {
        existed.push({ row: line, username, reason: 'Tài khoản đã tồn tại — đã thêm vào lớp' });
        addedExisting++;
      } else {
        created++;
      }
    });
  })();

  res.status(201).json({
    message: `Đã tạo ${created} tài khoản mới${addedExisting ? `, thêm ${addedExisting} tài khoản đã tồn tại vào lớp` : ''}/${students.length} dòng`,
    created, addedExisting, existed, failed: errors.length, errors,
  });
});

// Đổi lớp: chuyển học sinh từ lớp này sang lớp khác
router.put('/students/:studentId/move', (req, res) => {
  const { from_class_id, to_class_id } = req.body;
  if (!to_class_id) return res.status(400).json({ message: 'Cần chọn lớp đích' });
  const db = getDb();
  const target = db.prepare('SELECT * FROM classes WHERE id=? AND active=1').get(to_class_id);
  if (!target) return res.status(404).json({ message: 'Không tìm thấy lớp đích' });
  if (req.user.role === 'teacher' && target.teacher_id !== req.user.id) {
    return res.status(403).json({ message: 'Bạn không phụ trách lớp đích' });
  }
  const student = activeStudent(db, req.params.studentId);
  if (!student) return res.status(404).json({ message: 'Không tìm thấy học sinh' });
  if (from_class_id) {
    const from = db.prepare('SELECT teacher_id FROM classes WHERE id=?').get(from_class_id);
    if (!from) return res.status(404).json({ message: 'Không tìm thấy lớp hiện tại' });
    if (req.user.role === 'teacher' && from.teacher_id !== req.user.id) return res.status(403).json({ message: 'Bạn không phụ trách lớp hiện tại' });
  }
  // đã ở lớp đích chưa
  const already = db.prepare('SELECT 1 FROM class_students WHERE class_id=? AND student_id=?').get(to_class_id, req.params.studentId);
  if (already) return res.status(400).json({ message: 'Học sinh đã ở lớp này' });

  db.transaction(() => {
    if (from_class_id) {
      db.prepare('DELETE FROM class_students WHERE class_id=? AND student_id=?').run(from_class_id, req.params.studentId);
    }
    insertStudentSorted(db, to_class_id, student.id, student.full_name, target.custom_student_order);
  })();
  res.json({ message: from_class_id ? 'Đã chuyển lớp' : 'Đã chỉ định lớp' });
});

router.delete('/classes/:id/students/:studentId', (req, res) => {
  const db = getDb();
  const cls = canManageClass(db, req.user, req.params.id);
  if (cls === null) return res.status(404).json({ message: 'Không tìm thấy lớp' });
  if (cls === false) return res.status(403).json({ message: 'Forbidden' });
  db.prepare('DELETE FROM class_students WHERE class_id=? AND student_id=?').run(req.params.id, req.params.studentId);
  res.json({ message: 'Đã xóa' });
});

// Xóa hàng loạt học sinh khỏi lớp + xóa hẳn dữ liệu (tiết kiệm dữ liệu).
// HS còn học lớp khác → chỉ gỡ khỏi lớp này; HS chỉ thuộc lớp này → xóa hẳn tài khoản & dữ liệu.
router.post('/classes/:id/students/bulk-delete', (req, res) => {
  const { student_ids } = req.body;
  if (!Array.isArray(student_ids) || student_ids.length === 0) {
    return res.status(400).json({ message: 'Chưa chọn học sinh nào' });
  }
  const db = getDb();
  const cls = db.prepare('SELECT * FROM classes WHERE id=?').get(req.params.id);
  if (!cls) return res.status(404).json({ message: 'Không tìm thấy lớp' });
  if (req.user.role === 'teacher' && cls.teacher_id !== req.user.id) return res.status(403).json({ message: 'Forbidden' });

  const ids = student_ids.map(Number).filter(Boolean);
  let purged = 0, kept = 0;
  db.transaction(() => {
    for (const sid of ids) {
      // Không thuộc lớp này thì bỏ qua — tuyệt đối không xóa tài khoản ngoài lớp
      if (!db.prepare('DELETE FROM class_students WHERE class_id=? AND student_id=?').run(req.params.id, sid).changes) continue;
      const stillEnrolled = db.prepare('SELECT 1 FROM class_students WHERE student_id=? LIMIT 1').get(sid);
      if (!stillEnrolled) { hardDeleteStudent(db, sid); purged++; } else { kept++; }
    }
  })();
  res.json({ message: `Đã xử lý ${purged + kept} học sinh`, purged, kept });
});

// Đổi thứ tự học sinh trong lớp (kéo thả sắp xếp ở giao diện). Body: { student_ids: [...] } theo thứ tự mới.
router.put('/classes/:id/students/reorder', (req, res) => {
  const { student_ids } = req.body;
  if (!Array.isArray(student_ids) || student_ids.length === 0) {
    return res.status(400).json({ message: 'Danh sách trống' });
  }
  const db = getDb();
  const cls = db.prepare('SELECT * FROM classes WHERE id=?').get(req.params.id);
  if (!cls) return res.status(404).json({ message: 'Không tìm thấy lớp' });
  if (req.user.role === 'teacher' && cls.teacher_id !== req.user.id) return res.status(403).json({ message: 'Forbidden' });

  const update = db.prepare('UPDATE class_students SET sort_order=? WHERE class_id=? AND student_id=?');
  db.transaction(() => {
    student_ids.forEach((sid, i) => update.run(i + 1, req.params.id, Number(sid)));
    db.prepare('UPDATE classes SET custom_student_order=1 WHERE id=?').run(req.params.id);
  })();
  res.json({ message: 'Đã cập nhật thứ tự' });
});

// ── Chapters (chương: nhóm bài giảng & bài tập) ───────────────────────
// Phân môn: 'algebra' (Đại số) | 'geometry' (Hình học) | 'other' (Khác — giáo viên tự đặt tên phần).
const normSubject = (s) => (s === 'geometry' || s === 'other' ? s : 'algebra');
// Tên phần chỉ có nghĩa với mục 'other'; để trống thì phần đó hiển thị là "Khác".
const normSectionTitle = (subject, raw) => {
  if (normSubject(subject) !== 'other') return null;
  const t = String(raw ?? '').trim();
  return t ? t.slice(0, 120) : null;
};

router.post('/classes/:id/chapters', (req, res) => {
  const { title, chapter_order, subject, section_title } = req.body;
  if (!title) return res.status(400).json({ message: 'Cần tên chương' });
  const db = getDb();
  const cls = db.prepare('SELECT * FROM classes WHERE id=?').get(req.params.id);
  if (!cls) return res.status(404).json({ message: 'Không tìm thấy lớp' });
  if (req.user.role === 'teacher' && cls.teacher_id !== req.user.id) return res.status(403).json({ message: 'Forbidden' });
  const result = db.prepare(
    'INSERT INTO chapters (class_id,title,chapter_order,subject,section_title) VALUES (?,?,?,?,?)'
  ).run(req.params.id, title, parseInt(chapter_order) || 0, normSubject(subject), normSectionTitle(subject, section_title));
  res.status(201).json({ id: result.lastInsertRowid, title });
});

router.put('/chapters/:id', (req, res) => {
  const { title, chapter_order, subject, section_title } = req.body;
  const db = getDb();
  const ch = db.prepare('SELECT ch.*,c.teacher_id FROM chapters ch JOIN classes c ON ch.class_id=c.id WHERE ch.id=?').get(req.params.id);
  if (!ch) return res.status(404).json({ message: 'Không tìm thấy' });
  if (req.user.role === 'teacher' && ch.teacher_id !== req.user.id) return res.status(403).json({ message: 'Forbidden' });
  const sets = []; const vals = [];
  if (title) { sets.push('title=?'); vals.push(title); }
  if (chapter_order !== undefined) { sets.push('chapter_order=?'); vals.push(parseInt(chapter_order) || 0); }
  // Đổi phân môn thì tính lại luôn tên phần (chuyển khỏi 'other' là xoá tên phần cũ).
  if (subject !== undefined) {
    sets.push('subject=?'); vals.push(normSubject(subject));
    sets.push('section_title=?'); vals.push(normSectionTitle(subject, section_title !== undefined ? section_title : ch.section_title));
  } else if (section_title !== undefined) {
    sets.push('section_title=?'); vals.push(normSectionTitle(ch.subject, section_title));
  }
  if (sets.length > 0) { vals.push(req.params.id); db.prepare(`UPDATE chapters SET ${sets.join(',')} WHERE id=?`).run(...vals); }
  res.json({ message: 'Đã cập nhật' });
});

// Xóa chương: gỡ liên kết bài giảng/bài tập (giữ lại nội dung) rồi xóa chương
router.delete('/chapters/:id', (req, res) => {
  const db = getDb();
  const ch = db.prepare('SELECT ch.*,c.teacher_id FROM chapters ch JOIN classes c ON ch.class_id=c.id WHERE ch.id=?').get(req.params.id);
  if (!ch) return res.status(404).json({ message: 'Không tìm thấy' });
  if (req.user.role === 'teacher' && ch.teacher_id !== req.user.id) return res.status(403).json({ message: 'Forbidden' });
  db.transaction(() => {
    db.prepare('UPDATE lessons SET chapter_id=NULL WHERE chapter_id=?').run(req.params.id);
    db.prepare('UPDATE homework SET chapter_id=NULL WHERE chapter_id=?').run(req.params.id);
    db.prepare('DELETE FROM chapters WHERE id=?').run(req.params.id);
  })();
  res.json({ message: 'Đã xóa chương' });
});

// ── Trợ giảng (bản ghi dùng chung, gán cho nhiều lớp — sửa ở đâu cũng đồng bộ) ───
// Giáo viên quản lý được 1 trợ giảng nếu trợ giảng đó đang dạy ít nhất 1 lớp của mình; admin quản lý tất cả.
function canManageAssistant(db, user, assistantId) {
  if (user.role !== 'teacher') return true;
  return !!db.prepare(`
    SELECT 1 FROM class_assistants ca JOIN classes c ON ca.class_id=c.id
    WHERE ca.assistant_id=? AND c.teacher_id=? LIMIT 1
  `).get(assistantId, user.id);
}

function canManageClass(db, user, classId) {
  const cls = db.prepare('SELECT * FROM classes WHERE id=?').get(classId);
  if (!cls) return null;
  if (user.role === 'teacher' && cls.teacher_id !== user.id) return false;
  return cls;
}

router.post('/classes/:id/assistants', (req, res) => {
  const { full_name, phone, facebook_url } = req.body;
  if (!full_name) return res.status(400).json({ message: 'Cần họ tên trợ giảng' });
  const db = getDb();
  const cls = canManageClass(db, req.user, req.params.id);
  if (cls === null) return res.status(404).json({ message: 'Không tìm thấy lớp' });
  if (cls === false) return res.status(403).json({ message: 'Forbidden' });
  const result = db.prepare(
    'INSERT INTO assistants (full_name,phone,facebook_url) VALUES (?,?,?)'
  ).run(full_name, phone || null, facebook_url || null);
  db.prepare('INSERT INTO class_assistants (class_id,assistant_id) VALUES (?,?)').run(req.params.id, result.lastInsertRowid);
  res.status(201).json({ id: result.lastInsertRowid, full_name });
});

// Gán 1 trợ giảng đã có vào lớp này: chỉ tạo liên kết, KHÔNG sao chép thông tin, nên thông tin và
// lịch làm việc luôn dùng chung một bản ghi giữa tất cả các lớp trợ giảng đó tham gia.
router.post('/classes/:id/assistants/reuse', (req, res) => {
  const { source_id } = req.body;
  if (!source_id) return res.status(400).json({ message: 'Cần chọn trợ giảng' });
  const db = getDb();
  const cls = canManageClass(db, req.user, req.params.id);
  if (cls === null) return res.status(404).json({ message: 'Không tìm thấy lớp' });
  if (cls === false) return res.status(403).json({ message: 'Forbidden' });
  const assistant = db.prepare('SELECT * FROM assistants WHERE id=?').get(source_id);
  if (!assistant) return res.status(404).json({ message: 'Không tìm thấy trợ giảng' });
  if (!canManageAssistant(db, req.user, source_id)) return res.status(403).json({ message: 'Forbidden' });
  if (db.prepare('SELECT 1 FROM class_assistants WHERE class_id=? AND assistant_id=?').get(req.params.id, source_id)) {
    return res.status(400).json({ message: 'Trợ giảng đã có trong lớp này' });
  }
  db.prepare('INSERT INTO class_assistants (class_id,assistant_id) VALUES (?,?)').run(req.params.id, source_id);
  res.status(201).json({ id: assistant.id, full_name: assistant.full_name });
});

router.put('/assistants/:id', (req, res) => {
  const { full_name, phone, facebook_url } = req.body;
  const db = getDb();
  const a = db.prepare('SELECT * FROM assistants WHERE id=?').get(req.params.id);
  if (!a) return res.status(404).json({ message: 'Không tìm thấy' });
  if (!canManageAssistant(db, req.user, req.params.id)) return res.status(403).json({ message: 'Forbidden' });
  const sets = []; const vals = [];
  if (full_name) { sets.push('full_name=?'); vals.push(full_name); }
  if (phone !== undefined) { sets.push('phone=?'); vals.push(phone || null); }
  if (facebook_url !== undefined) { sets.push('facebook_url=?'); vals.push(facebook_url || null); }
  if (sets.length > 0) { vals.push(req.params.id); db.prepare(`UPDATE assistants SET ${sets.join(',')} WHERE id=?`).run(...vals); }
  res.json({ message: 'Đã cập nhật' });
});

router.post('/assistants/:id/photo', uploadAssistantPhoto.single('photo'), (req, res) => {
  if (!req.file) return res.status(400).json({ message: 'Cần file ảnh' });
  const db = getDb();
  const a = db.prepare('SELECT * FROM assistants WHERE id=?').get(req.params.id);
  if (!a) return res.status(404).json({ message: 'Không tìm thấy' });
  if (!canManageAssistant(db, req.user, req.params.id)) return res.status(403).json({ message: 'Forbidden' });
  if (a.photo) {
    const old = path.join(__dirname, '../../uploads/assistants', a.photo);
    if (fs.existsSync(old)) { try { fs.unlinkSync(old); } catch {} }
  }
  db.prepare('UPDATE assistants SET photo=? WHERE id=?').run(req.file.filename, req.params.id);
  res.json({ photo: req.file.filename });
});

// Lưu lịch làm việc: JSON { mon:{s1:'',s2:'',...}, tue:{...}, ... sun:{...} } — 7 ngày × 7 ca cố định
router.put('/assistants/:id/schedule', (req, res) => {
  const { schedule } = req.body;
  if (!schedule || typeof schedule !== 'object') return res.status(400).json({ message: 'Dữ liệu lịch không hợp lệ' });
  const db = getDb();
  const a = db.prepare('SELECT * FROM assistants WHERE id=?').get(req.params.id);
  if (!a) return res.status(404).json({ message: 'Không tìm thấy' });
  if (!canManageAssistant(db, req.user, req.params.id)) return res.status(403).json({ message: 'Forbidden' });
  db.prepare('UPDATE assistants SET schedule=? WHERE id=?').run(JSON.stringify(schedule), req.params.id);
  res.json({ message: 'Đã lưu lịch làm việc' });
});

// Gỡ trợ giảng khỏi 1 lớp. Nếu họ không còn dạy lớp nào khác thì xóa hẳn hồ sơ (kèm ảnh),
// vì lúc đó không còn nơi nào truy cập tới trợ giảng này nữa.
router.delete('/classes/:classId/assistants/:assistantId', (req, res) => {
  const db = getDb();
  const cls = canManageClass(db, req.user, req.params.classId);
  if (cls === null) return res.status(404).json({ message: 'Không tìm thấy lớp' });
  if (cls === false) return res.status(403).json({ message: 'Forbidden' });
  const { classId, assistantId } = req.params;
  if (!db.prepare('SELECT 1 FROM class_assistants WHERE class_id=? AND assistant_id=?').get(classId, assistantId)) {
    return res.status(404).json({ message: 'Không tìm thấy trợ giảng trong lớp' });
  }
  db.prepare('DELETE FROM class_assistants WHERE class_id=? AND assistant_id=?').run(classId, assistantId);
  if (!db.prepare('SELECT 1 FROM class_assistants WHERE assistant_id=? LIMIT 1').get(assistantId)) {
    const a = db.prepare('SELECT photo FROM assistants WHERE id=?').get(assistantId);
    if (a && a.photo) {
      const f = path.join(__dirname, '../../uploads/assistants', a.photo);
      if (fs.existsSync(f)) { try { fs.unlinkSync(f); } catch {} }
    }
    db.prepare('DELETE FROM assistants WHERE id=?').run(assistantId);
  }
  res.json({ message: 'Đã gỡ trợ giảng khỏi lớp' });
});

// ── Lessons ────────────────────────────────────────────────────────────
router.post('/classes/:id/lessons', (req, res) => {
  const { title, description, video_url, video_type, lesson_order, chapter_id } = req.body;
  if (!title) return res.status(400).json({ message: 'Cần tiêu đề bài giảng' });
  const db = getDb();
  const cls = db.prepare('SELECT * FROM classes WHERE id=?').get(req.params.id);
  if (!cls) return res.status(404).json({ message: 'Không tìm thấy lớp' });
  if (req.user.role === 'teacher' && cls.teacher_id !== req.user.id) return res.status(403).json({ message: 'Forbidden' });
  const result = db.prepare(
    'INSERT INTO lessons (class_id,title,description,video_url,video_type,lesson_order,chapter_id) VALUES (?,?,?,?,?,?,?)'
  ).run(req.params.id, title, description || null, video_url || null, VIDEO_TYPES.includes(video_type) ? video_type : null, lesson_order || 0, chapterInClass(db, chapter_id, cls.id));
  res.status(201).json({ id: result.lastInsertRowid, title });
});

router.put('/lessons/:id', (req, res) => {
  const { title, description, video_url, video_type, lesson_order, chapter_id } = req.body;
  const db = getDb();
  const lesson = db.prepare('SELECT l.*,c.teacher_id FROM lessons l JOIN classes c ON l.class_id=c.id WHERE l.id=?').get(req.params.id);
  if (!lesson) return res.status(404).json({ message: 'Không tìm thấy' });
  if (req.user.role === 'teacher' && lesson.teacher_id !== req.user.id) return res.status(403).json({ message: 'Forbidden' });
  const sets = []; const vals = [];
  if (title) { sets.push('title=?'); vals.push(title); }
  if (description !== undefined) { sets.push('description=?'); vals.push(description); }
  if (video_url !== undefined) { sets.push('video_url=?'); vals.push(video_url); }
  if (VIDEO_TYPES.includes(video_type)) { sets.push('video_type=?'); vals.push(video_type); }
  if (lesson_order !== undefined) { sets.push('lesson_order=?'); vals.push(lesson_order); }
  if (chapter_id !== undefined) { sets.push('chapter_id=?'); vals.push(chapterInClass(db, chapter_id, lesson.class_id)); }
  if (sets.length > 0) { vals.push(req.params.id); db.prepare(`UPDATE lessons SET ${sets.join(',')} WHERE id=?`).run(...vals); }
  res.json({ message: 'Đã cập nhật' });
});

// Danh sách file đính kèm của bài giảng (JSON) → mảng; hỏng/không có → []
function parseAttachments(raw) {
  if (!raw) return [];
  try { const a = JSON.parse(raw); return Array.isArray(a) ? a : []; } catch { return []; }
}

function rmLessonFile(name) {
  const f = path.join(__dirname, '../../uploads/lessons', name);
  if (fs.existsSync(f)) { try { fs.unlinkSync(f); } catch { /* ignore */ } }
}

router.delete('/lessons/:id', (req, res) => {
  const db = getDb();
  const lesson = db.prepare('SELECT l.*,c.teacher_id FROM lessons l JOIN classes c ON l.class_id=c.id WHERE l.id=?').get(req.params.id);
  if (!lesson) return res.status(404).json({ message: 'Không tìm thấy bài giảng' });
  if (req.user.role === 'teacher' && lesson.teacher_id !== req.user.id) return res.status(403).json({ message: 'Forbidden' });
  parseAttachments(lesson.attachments).forEach((a) => rmLessonFile(a.file));
  rmVideoFile(lesson);
  db.prepare('DELETE FROM lessons WHERE id=?').run(req.params.id);
  res.json({ message: 'Đã xóa' });
});

router.post('/lessons/:id/video', uploadVideo.single('video'), (req, res) => {
  if (!req.file) return res.status(400).json({ message: 'Cần file video' });
  const db = getDb();
  const lesson = db.prepare('SELECT l.*,c.teacher_id FROM lessons l JOIN classes c ON l.class_id=c.id WHERE l.id=?').get(req.params.id);
  if (!lesson) { discardUploads(req); return res.status(404).json({ message: 'Không tìm thấy bài giảng' }); }
  if (req.user.role === 'teacher' && lesson.teacher_id !== req.user.id) { discardUploads(req); return res.status(403).json({ message: 'Forbidden' }); }
  rmVideoFile(lesson); // thay video → xóa file cũ
  db.prepare("UPDATE lessons SET video_url=?,video_type='local' WHERE id=?").run(req.file.filename, req.params.id);
  res.json({ filename: req.file.filename });
});

// ── File đính kèm bài giảng: tài liệu bài giảng / đáp án bài tập trên lớp ──
// kind: 'doc' (tài liệu) | 'answer' (đáp án BT trên lớp). Nhiều file mỗi lần.
router.post('/lessons/:id/attachments', uploadLessonFile.array('files', 10), (req, res) => {
  const db = getDb();
  const lesson = db.prepare('SELECT l.*,c.teacher_id FROM lessons l JOIN classes c ON l.class_id=c.id WHERE l.id=?').get(req.params.id);
  if (!lesson) return res.status(404).json({ message: 'Không tìm thấy bài giảng' });
  if (req.user.role === 'teacher' && lesson.teacher_id !== req.user.id) return res.status(403).json({ message: 'Forbidden' });
  const files = req.files || [];
  if (files.length === 0) return res.status(400).json({ message: 'Cần ít nhất một file' });

  const kind = req.body.kind === 'answer' ? 'answer' : 'doc';
  const list = parseAttachments(lesson.attachments);
  files.forEach((f) => {
    // Trình duyệt gửi tên file UTF-8 nhưng multer đọc theo latin1 → giải mã lại cho tên tiếng Việt
    let name = f.originalname;
    try { name = Buffer.from(f.originalname, 'latin1').toString('utf8'); } catch { /* giữ nguyên */ }
    list.push({ file: f.filename, name, kind });
  });
  db.prepare('UPDATE lessons SET attachments=? WHERE id=?').run(JSON.stringify(list), req.params.id);
  res.status(201).json({ attachments: list });
});

router.delete('/lessons/:id/attachments/:file', (req, res) => {
  const db = getDb();
  const lesson = db.prepare('SELECT l.*,c.teacher_id FROM lessons l JOIN classes c ON l.class_id=c.id WHERE l.id=?').get(req.params.id);
  if (!lesson) return res.status(404).json({ message: 'Không tìm thấy bài giảng' });
  if (req.user.role === 'teacher' && lesson.teacher_id !== req.user.id) return res.status(403).json({ message: 'Forbidden' });

  const list = parseAttachments(lesson.attachments);
  const target = list.find((a) => a.file === req.params.file);
  if (!target) return res.status(404).json({ message: 'Không tìm thấy file' });
  rmLessonFile(target.file);
  const next = list.filter((a) => a.file !== req.params.file);
  db.prepare('UPDATE lessons SET attachments=? WHERE id=?').run(next.length ? JSON.stringify(next) : null, req.params.id);
  res.json({ attachments: next });
});

module.exports = router;
