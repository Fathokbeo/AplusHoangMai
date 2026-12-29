const express = require('express');
const router = express.Router();
const { getDb } = require('../db/database');
const { authMiddleware, requireRole } = require('../middleware/auth');
const { stripAnswers, stripHsaAnswers } = require('../services/homeworkParts');
const { classRanking, classRankingReport, studentOverallAverage, prevYm, ymOf } = require('../services/classRanking');
const { parseBest } = require('../services/bestAttempt');
const { gradedPagesForStudent } = require('../services/gradingPages');
const { nextGradingAt } = require('../services/gradingQueue');
const { studentView, studentScoreSql } = require('../services/penaltyView');

router.use(authMiddleware, requireRole('student'));

// Khối / kỳ thi học sinh đang học — để trang Thi thử, Đề cương của học sinh chỉ hiện đúng khối.
// Không có cột "khối" riêng nên suy ra từ các lớp đang học: tên lớp bắt đầu bằng khối ("9A1", "12A0"),
// không có thì lấy số khối trong tên khóa học ("Toán 9 ôn thi vào 10" → 9, "Lớp 12" → 12);
// khóa học danh mục / tên có TSA, HSA → kỳ thi tương ứng. Không suy ra được gì → [] (trang hiện tất cả).
const GRADE_RE = /(?<!\d)(1[0-2]|[6-9])(?!\d)/;
function levelsOf(rows) {
  const grades = new Set(); const tracks = new Set();
  rows.forEach((r) => {
    const fromClass = String(r.title || '').trim().match(/^(?:lớp\s*)?(1[0-2]|[6-9])(?!\d)/i);
    const fromCourse = String(r.course_title || '').match(GRADE_RE);
    const g = fromClass ? fromClass[1] : fromCourse ? fromCourse[1] : null;
    if (g) grades.add(Number(g));
    const text = `${r.category || ''} ${r.course_title || ''} ${r.title || ''}`.toUpperCase();
    ['TSA', 'HSA'].forEach((t) => { if (new RegExp(`\\b${t}\\b`).test(text)) tracks.add(t.toLowerCase()); });
  });
  return { grades: [...grades].sort((a, b) => a - b), tracks: [...tracks].sort() };
}
// Các bài thi thử học sinh đã nộp bằng tài khoản (mới nhất trước) — mục "Kết quả" ở trang Thi thử.
// Trả kèm token của chính bài đó để mở lại trang kết quả (/thi-thu/:id) như khi vừa nộp.
router.get('/mock-attempts', (req, res) => {
  const rows = getDb().prepare(`
    SELECT a.id, a.exam_id, a.access_token token, a.submitted_at, a.score, a.grading_status,
           e.title exam_title, e.max_score, e.grade, e.track, e.section_id, e.active
    FROM mock_attempts a JOIN mock_exams e ON e.id=a.exam_id
    WHERE a.student_id=? ORDER BY a.submitted_at DESC LIMIT 300
  `).all(req.user.id);
  res.json(rows);
});

router.get('/levels', (req, res) => {
  const rows = getDb().prepare(`
    SELECT cl.title, co.title course_title, co.category
    FROM class_students cs JOIN classes cl ON cs.class_id=cl.id LEFT JOIN courses co ON cl.course_id=co.id
    WHERE cs.student_id=? AND cl.active=1
  `).all(req.user.id);
  res.json(levelsOf(rows));
});

// Link trang cá nhân do giáo viên gõ tay: thiếu https:// thì thêm vào, không phải link web thì coi như chưa có.
function profileUrl(raw) {
  const s = String(raw || '').trim();
  if (/^https?:\/\/\S+$/i.test(s)) return s;
  return /^[\w-]+(\.[\w-]+)+([/?#]\S*)?$/.test(s) ? `https://${s}` : null;
}

// Nút nổi "Liên hệ trợ giảng": trợ giảng các lớp học sinh ĐANG học, chỉ trả tên + link trang cá nhân + tên lớp
// (không kèm SĐT, ảnh, lịch làm việc). Trợ giảng dạy nhiều lớp của học sinh chỉ hiện một lần.
router.get('/assistants', (req, res) => {
  const rows = getDb().prepare(`
    SELECT a.id, a.full_name, a.facebook_url, cl.id class_id, cl.title class_title
    FROM class_students cs JOIN classes cl ON cs.class_id=cl.id
    JOIN class_assistants ca ON ca.class_id=cl.id JOIN assistants a ON ca.assistant_id=a.id
    WHERE cs.student_id=? AND cl.active=1 ORDER BY cl.created_at DESC, ca.created_at, ca.id
  `).all(req.user.id);
  const byId = new Map();
  rows.forEach((r) => {
    if (!byId.has(r.id)) byId.set(r.id, { id: r.id, full_name: r.full_name, url: profileUrl(r.facebook_url), classes: [] });
    byId.get(r.id).classes.push({ id: r.class_id, title: r.class_title });
  });
  res.json([...byId.values()]);
});

router.get('/my-classes', (req, res) => {
  const db = getDb();
  const classes = db.prepare(`
    SELECT cl.*,co.title course_title,u.full_name teacher_name,
    (SELECT COUNT(*) FROM lessons l WHERE l.class_id=cl.id) lesson_count,
    (SELECT COUNT(*) FROM homework h WHERE h.class_id=cl.id) homework_count,
    (SELECT COUNT(*) FROM submissions s JOIN homework h2 ON s.homework_id=h2.id WHERE h2.class_id=cl.id AND s.student_id=?) submitted_count
    FROM class_students cs JOIN classes cl ON cs.class_id=cl.id
    LEFT JOIN courses co ON cl.course_id=co.id LEFT JOIN users u ON cl.teacher_id=u.id
    WHERE cs.student_id=? AND cl.active=1 ORDER BY cl.created_at DESC
  `).all(req.user.id, req.user.id);
  // Điểm TB + xếp hạng của học sinh trong mỗi lớp (quá hạn chưa nộp = 0 điểm)
  const now = new Date().toISOString();
  const withRank = classes.map((c) => {
    const mine = classRanking(db, c.id, now, undefined, { studentView: true, now }).get(req.user.id) || {};
    return { ...c, my_avg: mine.avg ?? null, my_rank: mine.rank ?? null, rank_total: mine.total ?? 0 };
  });
  res.json(withRank);
});

router.get('/my-classes/:id', (req, res) => {
  const db = getDb();
  const enrolled = db.prepare('SELECT * FROM class_students WHERE class_id=? AND student_id=?').get(req.params.id, req.user.id);
  if (!enrolled) return res.status(403).json({ message: 'Bạn không thuộc lớp này' });

  const cls = db.prepare(`
    SELECT cl.*,co.title course_title,u.full_name teacher_name
    FROM classes cl LEFT JOIN courses co ON cl.course_id=co.id LEFT JOIN users u ON cl.teacher_id=u.id
    WHERE cl.id=? AND cl.active=1
  `).get(req.params.id);
  if (!cls) return res.status(404).json({ message: 'Không tìm thấy lớp' });

  const chapters = db.prepare('SELECT * FROM chapters WHERE class_id=? ORDER BY chapter_order,created_at').all(req.params.id);
  const lessons = db.prepare('SELECT * FROM lessons WHERE class_id=? ORDER BY lesson_order,created_at').all(req.params.id);

  const now = new Date().toISOString();
  // started_at của lượt làm HIỆN TẠI (nếu có) cho từng bài — dùng để tính hạn "hết giờ" của bài HSA
  // có giới hạn thời gian, và để nút "Làm bài" đổi thành "Tiếp tục làm bài" khi tải lại trang giữa chừng.
  const attemptStarts = new Map(
    db.prepare('SELECT homework_id,started_at FROM homework_attempts WHERE student_id=?').all(req.user.id)
      .map(a => [a.homework_id, a.started_at])
  );
  const homework = db.prepare(`
    SELECT h.id,h.class_id,h.chapter_id,h.title,h.description,h.pdf_file,h.answer_file,h.solution_video_url,h.due_date,h.answer_visible_date,h.max_score,h.created_at,h.parts_config,h.max_attempts,h.exam_type,h.hsa_config,h.time_limit_minutes,
           s.id submission_id,s.score,s.raw_score,s.penalty_kind,s.feedback,s.grading_details,s.graded_pages,s.submitted_at,s.graded_at,s.file_path submitted_file,s.files submitted_files,s.structured_answers,s.graded_by_ai,s.grading_status,s.submit_count,s.best_attempt
    FROM homework h LEFT JOIN submissions s ON h.id=s.homework_id AND s.student_id=?
    WHERE h.class_id=? ORDER BY h.hw_order,h.created_at
  `).all(req.user.id, req.params.id).map(hw => {
    const canSeeAnswer = hw.answer_visible_date ? now >= hw.answer_visible_date : false;
    // Giới hạn số lần nộp bài (nếu giáo viên có đặt): hết hạn hoặc hết lượt đều không cho nộp nữa.
    const attemptsLeft = hw.max_attempts ? Math.max(0, hw.max_attempts - (hw.submit_count || 0)) : null;
    // Lượt làm đang dở (bấm "Làm bài" nhưng chưa nộp lại kể từ đó) → còn hiệu lực để tính đồng hồ đếm ngược
    const attemptStartedAt = attemptStarts.get(hw.id);
    const attemptInProgress = attemptStartedAt && (!hw.submitted_at || attemptStartedAt > hw.submitted_at);
    // Nộp nhiều lần lấy điểm CAO NHẤT: lần mới đang chờ chấm → tạm hiện kết quả lần trước có điểm
    const best = hw.score === null ? parseBest(hw.best_attempt) : null;
    if (best) Object.assign(hw, { score: best.score, raw_score: best.raw_score ?? null, penalty_kind: best.penalty_kind ?? null, feedback: best.feedback, grading_details: best.grading_details, graded_pages: best.graded_pages ?? null, graded_at: best.graded_at, graded_by_ai: best.graded_by_ai, showing_best: true });
    delete hw.best_attempt;
    // Không tự viết tay: che 0đ trước hạn nộp; chép bài (GV xác nhận): báo thẳng ngay
    const viewed = studentView(hw, now);
    delete viewed.raw_score;
    delete viewed.penalty_kind;
    return {
      ...viewed,
      hsa_config: stripHsaAnswers(hw.hsa_config), // ẩn đáp án HSA, chỉ giữ kiểu câu (TN/TLN) + ghi chú
      parts_config: stripAnswers(hw.parts_config), // ẩn đáp án (key) khỏi học sinh
      can_submit: (!hw.due_date || now <= hw.due_date) && (attemptsLeft === null || attemptsLeft > 0),
      can_see_answer: canSeeAnswer,
      attempts_left: attemptsLeft,
      answer_file: canSeeAnswer ? hw.answer_file : null,
      solution_video_url: canSeeAnswer ? hw.solution_video_url : null,
      // Nhận xét + chi tiết từng câu (sai câu nào) chỉ hiện cùng lúc với đáp án (theo "Thời gian xem đáp án").
      feedback: canSeeAnswer ? viewed.feedback : null,
      grading_details: canSeeAnswer ? viewed.grading_details : null,
      // Ảnh bài đã chấm (AI sửa) — chỉ danh sách ảnh, chỉ từ "Thời gian xem đáp án"
      graded_pages: canSeeAnswer ? gradedPagesForStudent(viewed.graded_pages) : null,
      attempt_started_at: attemptInProgress ? attemptStartedAt : null,
      // Bài đang chờ đợt chấm gom → giờ chấm dự kiến
      next_grading_at: hw.grading_status === 'scheduled' ? new Date(nextGradingAt(hw.due_date, hw.id)).toISOString() : null,
    };
  });

  const assistants = db.prepare(`
    SELECT a.* FROM class_assistants ca JOIN assistants a ON ca.assistant_id=a.id
    WHERE ca.class_id=? ORDER BY ca.created_at
  `).all(req.params.id);

  // Điểm TB + xếp hạng của học sinh trong lớp này (quá hạn chưa nộp = 0 điểm)
  const mine = classRanking(db, req.params.id, now, undefined, { studentView: true, now }).get(req.user.id) || {};
  res.json({ ...cls, chapters, lessons, homework, assistants, my_avg: mine.avg ?? null, my_rank: mine.rank ?? null, rank_total: mine.total ?? 0 });
});

// Bảng xếp hạng lớp theo tháng cho học sinh (cùng cách tính với giáo viên).
// Ẩn tên đăng nhập của các bạn khác, đánh dấu dòng của chính học sinh (is_me).
router.get('/my-classes/:id/ranking', (req, res) => {
  const db = getDb();
  const enrolled = db.prepare('SELECT 1 FROM class_students WHERE class_id=? AND student_id=?').get(req.params.id, req.user.id);
  if (!enrolled) return res.status(403).json({ message: 'Bạn không thuộc lớp này' });
  const cls = db.prepare('SELECT id FROM classes WHERE id=? AND active=1').get(req.params.id);
  if (!cls) return res.status(404).json({ message: 'Không tìm thấy lớp' });

  const now = new Date().toISOString();
  const report = classRankingReport(db, req.params.id, req.query.month, { studentView: true, now });
  report.students = report.students.map(({ username, ...s }) => ({ ...s, is_me: s.id === req.user.id }));
  res.json(report);
});

// Khóa học mà học sinh có ít nhất 1 lớp — dùng cho trang Tổng quan (chỉ hiện khóa học, bấm vào mới thấy lớp)
router.get('/my-courses', (req, res) => {
  const db = getDb();
  const courses = db.prepare(`
    SELECT co.id, co.title, co.description, co.thumbnail,
    (SELECT COUNT(*) FROM classes cl JOIN class_students cs ON cs.class_id=cl.id
      WHERE cl.course_id=co.id AND cl.active=1 AND cs.student_id=?) class_count
    FROM courses co
    WHERE co.active=1 AND EXISTS (
      SELECT 1 FROM classes cl JOIN class_students cs ON cs.class_id=cl.id
      WHERE cl.course_id=co.id AND cl.active=1 AND cs.student_id=?
    )
    ORDER BY co.title
  `).all(req.user.id, req.user.id);
  res.json(courses);
});

// Chi tiết 1 khóa học: chỉ hiện các lớp CỦA HỌC SINH NÀY trong khóa (không phải toàn bộ lớp của khóa)
router.get('/my-courses/:courseId', (req, res) => {
  const db = getDb();
  const course = db.prepare('SELECT * FROM courses WHERE id=? AND active=1').get(req.params.courseId);
  if (!course) return res.status(404).json({ message: 'Không tìm thấy khóa học' });

  const classes = db.prepare(`
    SELECT cl.*,u.full_name teacher_name,
    (SELECT COUNT(*) FROM lessons l WHERE l.class_id=cl.id) lesson_count,
    (SELECT COUNT(*) FROM homework h WHERE h.class_id=cl.id) homework_count,
    (SELECT COUNT(*) FROM submissions s JOIN homework h2 ON s.homework_id=h2.id WHERE h2.class_id=cl.id AND s.student_id=?) submitted_count
    FROM class_students cs JOIN classes cl ON cs.class_id=cl.id LEFT JOIN users u ON cl.teacher_id=u.id
    WHERE cs.student_id=? AND cl.course_id=? AND cl.active=1 ORDER BY cl.created_at DESC
  `).all(req.user.id, req.user.id, req.params.courseId);
  if (classes.length === 0) return res.status(403).json({ message: 'Bạn không có lớp nào trong khóa học này' });

  const now = new Date().toISOString();
  const withRank = classes.map((c) => {
    const mine = classRanking(db, c.id, now, undefined, { studentView: true, now }).get(req.user.id) || {};
    return { ...c, my_avg: mine.avg ?? null, my_rank: mine.rank ?? null, rank_total: mine.total ?? 0 };
  });
  res.json({ ...course, classes: withRank });
});

// Tổng quan "thông minh" cho trang chủ học sinh: việc cần làm ở TẤT CẢ các lớp (bài còn hạn, chưa nộp,
// hạn gần nhất trước), điểm vừa chấm gần đây, và tình hình từng lớp (điểm TB + hạng tháng này).
// Mỗi lớp kèm bảng xếp hạng rút gọn tháng này (top 5 + chính mình, chỉ họ tên) và hạng tháng trước để so sánh.
const BOARD_TOP = 5;
router.get('/overview', (req, res) => {
  const db = getDb();
  const uid = req.user.id;
  const now = new Date().toISOString();
  const month = ymOf(now);
  const lastMonth = prevYm(month);
  const classes = db.prepare(`
    SELECT cl.id, cl.title, co.title course_title, u.full_name teacher_name
    FROM class_students cs JOIN classes cl ON cs.class_id=cl.id
    LEFT JOIN courses co ON cl.course_id=co.id LEFT JOIN users u ON cl.teacher_id=u.id
    WHERE cs.student_id=? AND cl.active=1 ORDER BY cl.created_at DESC
  `).all(uid).map((c) => {
    const report = classRankingReport(db, c.id, month, { studentView: true, now });
    const ranked = report.students.filter((s) => s.rank !== null);
    const mine = report.students.find((s) => s.id === uid) || {};
    const board = ranked
      .filter((s, i) => i < BOARD_TOP || s.id === uid)
      .map((s) => ({ rank: s.rank, full_name: s.full_name, avg: s.avg, is_me: s.id === uid }));
    const prev = classRanking(db, c.id, now, lastMonth, { studentView: true, now }).get(uid) || {};
    return {
      ...c,
      my_avg: mine.avg ?? null, my_rank: mine.rank ?? null, rank_total: ranked.length,
      prev_avg: prev.avg ?? null, prev_rank: prev.rank ?? null, prev_total: prev.total ?? 0,
      board,
    };
  });
  const todo = db.prepare(`
    SELECT h.id, h.title, h.due_date, h.exam_type, h.time_limit_minutes, h.max_score, cl.id class_id, cl.title class_title
    FROM homework h JOIN classes cl ON h.class_id=cl.id
    JOIN class_students cs ON cs.class_id=cl.id AND cs.student_id=?
    LEFT JOIN submissions s ON s.homework_id=h.id AND s.student_id=?
    WHERE cl.active=1 AND h.due_date IS NOT NULL AND h.due_date>=? AND s.id IS NULL
    ORDER BY h.due_date LIMIT 20
  `).all(uid, uid, now);
  // Điểm hiệu lực = điểm hiển thị phía học sinh (trước hạn nộp giữ raw_score nếu bị phạt)
  const recent = db.prepare(`
    SELECT h.id homework_id, h.title, h.max_score, cl.id class_id, cl.title class_title,
           ${studentScoreSql('s', 'h', '?')} score, COALESCE(s.graded_at, s.submitted_at) at
    FROM submissions s JOIN homework h ON s.homework_id=h.id JOIN classes cl ON h.class_id=cl.id
    WHERE s.student_id=? AND cl.active=1 AND COALESCE(s.score, s.best_score) IS NOT NULL
    ORDER BY at DESC LIMIT 5
  `).all(now, uid);
  res.json({ month, last_month: lastMonth, classes, todo, recent });
});

// Student's profile/stats
router.get('/stats', (req, res) => {
  const db = getDb();
  const now = new Date().toISOString();
  const classCount = db.prepare('SELECT COUNT(*) c FROM class_students WHERE student_id=?').get(req.user.id).c;
  const submittedCount = db.prepare('SELECT COUNT(*) c FROM submissions WHERE student_id=?').get(req.user.id).c;
  const gradedCount = db.prepare('SELECT COUNT(*) c FROM submissions WHERE student_id=? AND COALESCE(score,best_score) IS NOT NULL').get(req.user.id).c;
  // Điểm TB (thang 10): bài đã quá hạn mà chưa nộp được tính 0 điểm.
  const avgScore = studentOverallAverage(db, req.user.id, now, { studentView: true, now });
  res.json({ classCount, submittedCount, gradedCount, avgScore });
});

module.exports = router;
