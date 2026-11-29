const express = require('express');
const router = express.Router();
const { getDb } = require('../db/database');
const { monthlyTopStudents, withAvatars } = require('../services/classRanking');

router.get('/ads', (req, res) => {
  const db = getDb();
  res.json(db.prepare('SELECT * FROM advertisements WHERE active=1 ORDER BY ad_order,created_at').all());
});

// Danh sách khóa học công khai — kèm sĩ số để dùng luôn cho mục "Khóa học tiêu biểu" ở trang chủ
router.get('/courses', (req, res) => {
  const db = getDb();
  res.json(db.prepare(`
    SELECT c.id, c.title, c.description, c.thumbnail, c.category,
    (SELECT COUNT(DISTINCT cs.student_id) FROM class_students cs JOIN classes cl ON cs.class_id=cl.id
     WHERE cl.course_id=c.id AND cl.active=1) student_count
    FROM courses c WHERE c.active=1 ORDER BY c.created_at DESC
  `).all());
});

// Chi tiết công khai 1 khóa học: thông tin giáo viên, sĩ số, tên các chương (không kèm bài giảng/bài tập bên trong)
router.get('/courses/:id', (req, res) => {
  const db = getDb();
  const course = db.prepare('SELECT id,title,description,thumbnail,category,schedule FROM courses WHERE id=? AND active=1').get(req.params.id);
  if (!course) return res.status(404).json({ message: 'Không tìm thấy khóa học' });

  const classes = db.prepare(`
    SELECT cl.id, cl.title, cl.schedule, u.full_name teacher_name,
    (SELECT COUNT(*) FROM class_students cs WHERE cs.class_id=cl.id) student_count
    FROM classes cl LEFT JOIN users u ON cl.teacher_id=u.id
    WHERE cl.course_id=? AND cl.active=1 ORDER BY cl.created_at DESC
  `).all(req.params.id);

  const chapterStmt = db.prepare('SELECT id,title FROM chapters WHERE class_id=? ORDER BY chapter_order, id');
  const withChapters = classes.map((c) => ({ ...c, chapters: chapterStmt.all(c.id) }));

  res.json({ ...course, classes: withChapters });
});

// ── Nội dung trang công khai (chỉ lấy mục đang bật) ────────────────────
router.get('/featured-students', (req, res) => {
  const db = getDb();
  res.json(db.prepare('SELECT * FROM featured_students WHERE active=1 ORDER BY display_order, created_at DESC').all());
});

// "Bảng vàng" theo tháng: học sinh có điểm TB tháng cao nhất (tự tính, không cần nhập tay).
// Trang chủ ai cũng xem được → chỉ trả họ tên + lớp + điểm TB + ảnh đại diện; giữ kết quả tính điểm 60 giây cho đỡ
// tính lại. Ảnh đại diện (admin đặt ở trang Học sinh tiêu biểu) luôn đọc mới từ users.avatar.
let topCache = { at: 0, data: null };
router.get('/top-students', (req, res) => {
  const db = getDb();
  if (!topCache.data || Date.now() - topCache.at > 60e3) {
    topCache = { at: Date.now(), data: monthlyTopStudents(db, { months: 6, limit: 5 }) };
  }
  res.json(withAvatars(db, topCache.data).map((m) => ({
    month: m.month,
    students: m.students.map(({ full_name, classes, avg, rank, avatar }) => ({ full_name, classes, avg, rank, avatar })),
  })));
});

router.get('/staff', (req, res) => {
  const db = getDb();
  res.json(db.prepare('SELECT * FROM staff WHERE active=1 ORDER BY display_order, created_at DESC').all());
});

router.get('/featured-courses', (req, res) => {
  const db = getDb();
  res.json(db.prepare('SELECT * FROM featured_courses WHERE active=1 ORDER BY display_order, created_at DESC').all());
});

router.get('/activities', (req, res) => {
  const db = getDb();
  const rows = db.prepare('SELECT * FROM activities WHERE active=1 ORDER BY display_order, created_at DESC').all();
  // images: mảng tên file; dữ liệu cũ chỉ có 1 cột image → đưa vào mảng
  res.json(rows.map((a) => {
    let images = [];
    try { images = JSON.parse(a.images || '[]'); } catch { images = []; }
    if (!images.length && a.image) images = [a.image];
    return { ...a, images };
  }));
});

router.get('/achievements', (req, res) => {
  const db = getDb();
  res.json(db.prepare('SELECT * FROM achievements WHERE active=1 ORDER BY display_order, created_at DESC').all());
});

router.get('/settings', (req, res) => {
  const db = getDb();
  const rows = db.prepare('SELECT key,value FROM site_settings').all();
  const obj = {};
  // Không bao giờ trả khóa ký đăng nhập (lưu ở đây khi .env chưa đặt JWT_SECRET) và cờ nội bộ
  rows.forEach(r => { if (r.key !== 'jwt_secret' && !r.key.startsWith('mock_')) obj[r.key] = r.value; });
  res.json(obj);
});

module.exports = router;
