const Database = require('better-sqlite3');
const path = require('path');
const bcrypt = require('bcryptjs');

const DB_PATH = path.join(__dirname, '../../data/mathweb.db');
let db;

function getDb() {
  if (!db) {
    db = new Database(DB_PATH);
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    initSchema();
  }
  return db;
}

function initSchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      password TEXT NOT NULL,
      full_name TEXT NOT NULL,
      email TEXT,
      role TEXT NOT NULL CHECK(role IN ('admin','teacher','student')),
      created_by INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      active INTEGER DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS courses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      description TEXT,
      thumbnail TEXT,
      created_by INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      active INTEGER DEFAULT 1,
      FOREIGN KEY (created_by) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS classes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      course_id INTEGER,
      title TEXT NOT NULL,
      description TEXT,
      teacher_id INTEGER NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      active INTEGER DEFAULT 1,
      FOREIGN KEY (course_id) REFERENCES courses(id),
      FOREIGN KEY (teacher_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS class_students (
      class_id INTEGER NOT NULL,
      student_id INTEGER NOT NULL,
      added_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (class_id, student_id),
      FOREIGN KEY (class_id) REFERENCES classes(id),
      FOREIGN KEY (student_id) REFERENCES users(id)
    );

    -- Trợ giảng: thông tin liên hệ + lịch làm việc trong tuần (JSON, 7 ngày × 7 ca).
    -- Mỗi trợ giảng là MỘT bản ghi duy nhất dùng chung cho mọi lớp họ tham gia (xem class_assistants),
    -- nên sửa thông tin hay lịch làm việc ở lớp nào cũng đồng bộ sang tất cả các lớp còn lại.
    CREATE TABLE IF NOT EXISTS assistants (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      full_name TEXT NOT NULL,
      photo TEXT,
      phone TEXT,
      facebook_url TEXT,
      schedule TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- Trợ giảng nào dạy lớp nào (1 trợ giảng nhiều lớp, 1 lớp nhiều trợ giảng)
    CREATE TABLE IF NOT EXISTS class_assistants (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      class_id INTEGER NOT NULL,
      assistant_id INTEGER NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(class_id, assistant_id),
      FOREIGN KEY (class_id) REFERENCES classes(id),
      FOREIGN KEY (assistant_id) REFERENCES assistants(id)
    );

    -- Chương: nhóm bài giảng & bài tập trong một lớp, có thứ tự
    CREATE TABLE IF NOT EXISTS chapters (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      class_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      chapter_order INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (class_id) REFERENCES classes(id)
    );

    CREATE TABLE IF NOT EXISTS lessons (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      class_id INTEGER NOT NULL,
      chapter_id INTEGER,
      title TEXT NOT NULL,
      description TEXT,
      video_url TEXT,
      video_type TEXT CHECK(video_type IN ('youtube','local','url')),
      lesson_order INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (class_id) REFERENCES classes(id),
      FOREIGN KEY (chapter_id) REFERENCES chapters(id)
    );

    CREATE TABLE IF NOT EXISTS homework (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      class_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      description TEXT,
      pdf_file TEXT,
      answer_file TEXT,
      due_date DATETIME,
      answer_visible_date DATETIME,
      max_score INTEGER DEFAULT 10,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (class_id) REFERENCES classes(id)
    );

    -- Thời điểm học sinh BẤM "Làm bài" cho lượt làm hiện tại (chỉ dùng khi homework.time_limit_minutes
    -- có đặt, hiện chỉ áp dụng bài HSA) — dùng để tính hạn "hết giờ" = started_at + time_limit_minutes,
    -- độc lập với "Hạn nộp bài" chung của cả lớp. Mỗi học sinh 1 dòng/bài tập, ghi đè khi bắt đầu lượt mới.
    CREATE TABLE IF NOT EXISTS homework_attempts (
      homework_id INTEGER NOT NULL,
      student_id INTEGER NOT NULL,
      started_at DATETIME NOT NULL,
      PRIMARY KEY (homework_id, student_id),
      FOREIGN KEY (homework_id) REFERENCES homework(id),
      FOREIGN KEY (student_id) REFERENCES users(id)
    );

    -- Điểm 10 phút + điểm danh của từng học sinh trong buổi học gắn với bài tập (giáo viên/trợ giảng nhập
    -- trực tiếp ở mục "Nhận xét"). attendance: 'present' | 'absent' | 'online' | 'other_shift' (trái ca).
    CREATE TABLE IF NOT EXISTS homework_marks (
      homework_id INTEGER NOT NULL,
      student_id INTEGER NOT NULL,
      quiz_score REAL,
      attendance TEXT,
      updated_at DATETIME,
      updated_by INTEGER,
      PRIMARY KEY (homework_id, student_id),
      FOREIGN KEY (homework_id) REFERENCES homework(id),
      FOREIGN KEY (student_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS submissions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      homework_id INTEGER NOT NULL,
      student_id INTEGER NOT NULL,
      file_path TEXT,
      submitted_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      score REAL,
      feedback TEXT,
      graded_at DATETIME,
      graded_by_ai INTEGER DEFAULT 0,
      UNIQUE(homework_id, student_id),
      FOREIGN KEY (homework_id) REFERENCES homework(id),
      FOREIGN KEY (student_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS advertisements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      image_path TEXT NOT NULL,
      title TEXT,
      link TEXT,
      ad_order INTEGER DEFAULT 0,
      active INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS course_teachers (
      course_id INTEGER NOT NULL,
      teacher_id INTEGER NOT NULL,
      can_edit INTEGER DEFAULT 0,
      PRIMARY KEY (course_id, teacher_id),
      FOREIGN KEY (course_id) REFERENCES courses(id),
      FOREIGN KEY (teacher_id) REFERENCES users(id)
    );

    -- Học sinh tiêu biểu (điểm cao các kỳ thi)
    CREATE TABLE IF NOT EXISTS featured_students (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      image TEXT,
      exam TEXT,            -- kỳ thi (vd: Thi vào 10, HSG Toán...)
      achievement TEXT,     -- thành tích / điểm số
      description TEXT,
      display_order INTEGER DEFAULT 0,
      active INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- Giáo viên & trợ giảng (giới thiệu công khai)
    CREATE TABLE IF NOT EXISTS staff (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      image TEXT,
      role_title TEXT,                 -- vd: Giáo viên Toán, Trợ giảng
      staff_type TEXT DEFAULT 'teacher', -- 'teacher' | 'assistant'
      description TEXT,
      facebook_url TEXT,               -- link Facebook để học sinh liên hệ
      phone TEXT,                      -- số điện thoại liên hệ
      display_order INTEGER DEFAULT 0,
      active INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- Khóa học tiêu biểu (marketing, không phải khóa học hệ thống)
    CREATE TABLE IF NOT EXISTS featured_courses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      image TEXT,
      student_count TEXT,   -- vd: "120 học sinh"
      description TEXT,
      display_order INTEGER DEFAULT 0,
      active INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- Thành tích / kinh nghiệm các năm
    CREATE TABLE IF NOT EXISTS achievements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      year TEXT,
      title TEXT NOT NULL,
      image TEXT,
      description TEXT,
      display_order INTEGER DEFAULT 0,
      active INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- Cấu hình trang (liên hệ, hero, số liệu) dạng key-value
    CREATE TABLE IF NOT EXISTS site_settings (
      key TEXT PRIMARY KEY,
      value TEXT
    );
  `);

  // Seed cấu hình trang mặc định
  const defaults = {
    hero_title: 'Trung Tâm Giáo Dục APLUS Hoàng Mai',
    hero_subtitle: 'Không để ai bỏ lại — Thay đổi việc học các con là thay đổi tương lai số phận',
    stats_students: '500+',
    stats_teachers: '20+',
    stats_courses: '15+',
    stats_years: '10+',
    contact_address: 'Hoàng Mai, Hà Nội',
    contact_phone: '0123 456 789',
    contact_email: 'lienhe@aplushoangmai.edu.vn',
    contact_hours: 'Thứ 2 - Chủ nhật, 7:00 - 22:00',
    contact_facebook: '',
  };
  const ins = db.prepare('INSERT OR IGNORE INTO site_settings (key,value) VALUES (?,?)');
  for (const [k, v] of Object.entries(defaults)) ins.run(k, v);

  // Migration: thêm cột plain_password để admin xem được mật khẩu
  const cols = db.prepare("PRAGMA table_info(users)").all();
  if (!cols.some(c => c.name === 'plain_password')) {
    db.exec('ALTER TABLE users ADD COLUMN plain_password TEXT');
  }
  // Migration: thêm cột parent_phone (SĐT phụ huynh)
  if (!cols.some(c => c.name === 'parent_phone')) {
    db.exec('ALTER TABLE users ADD COLUMN parent_phone TEXT');
  }
  // Migration: ghi chú của giáo viên cho AI chấm bài
  const hwCols = db.prepare("PRAGMA table_info(homework)").all();
  if (!hwCols.some(c => c.name === 'grading_note')) {
    db.exec('ALTER TABLE homework ADD COLUMN grading_note TEXT');
  }
  // Migration: chi tiết chấm từng câu (JSON) trong bài nộp
  const subCols = db.prepare("PRAGMA table_info(submissions)").all();
  if (!subCols.some(c => c.name === 'grading_details')) {
    db.exec('ALTER TABLE submissions ADD COLUMN grading_details TEXT');
  }
  // Migration: nhiều file bài nộp (JSON array tên file). file_path giữ file đầu cho tương thích cũ
  if (!subCols.some(c => c.name === 'files')) {
    db.exec('ALTER TABLE submissions ADD COLUMN files TEXT');
  }
  // Migration: trạng thái chấm tự động (hàng đợi nền) + số lần đã thử chấm
  // grading_status: 'pending' | 'grading' | 'done' | 'failed' | NULL (không cần chấm AI)
  if (!subCols.some(c => c.name === 'grading_status')) {
    db.exec('ALTER TABLE submissions ADD COLUMN grading_status TEXT');
  }
  if (!subCols.some(c => c.name === 'grading_attempts')) {
    db.exec('ALTER TABLE submissions ADD COLUMN grading_attempts INTEGER DEFAULT 0');
  }
  // Migration: chương cho bài giảng & bài tập
  const lessonCols = db.prepare("PRAGMA table_info(lessons)").all();
  if (!lessonCols.some(c => c.name === 'chapter_id')) {
    db.exec('ALTER TABLE lessons ADD COLUMN chapter_id INTEGER');
  }
  if (!hwCols.some(c => c.name === 'chapter_id')) {
    db.exec('ALTER TABLE homework ADD COLUMN chapter_id INTEGER');
  }
  // Migration: link video chữa bài (YouTube) cho bài tập
  if (!hwCols.some(c => c.name === 'solution_video_url')) {
    db.exec('ALTER TABLE homework ADD COLUMN solution_video_url TEXT');
  }
  // Migration: cấu hình các kiểu nộp bài (JSON) — trắc nghiệm, đúng/sai, trả lời ngắn, tự luận + đáp án
  if (!hwCols.some(c => c.name === 'parts_config')) {
    db.exec('ALTER TABLE homework ADD COLUMN parts_config TEXT');
  }
  // Migration: đáp án có cấu trúc học sinh điền ở giao diện làm bài (JSON)
  if (!subCols.some(c => c.name === 'structured_answers')) {
    db.exec('ALTER TABLE submissions ADD COLUMN structured_answers TEXT');
  }
  // Migration: file đính kèm bài giảng (JSON array [{file,name,kind}], kind: 'doc' tài liệu | 'answer' đáp án BT trên lớp)
  if (!lessonCols.some(c => c.name === 'attachments')) {
    db.exec('ALTER TABLE lessons ADD COLUMN attachments TEXT');
  }
  // Migration: thứ tự bài tập TRONG TỪNG CHƯƠNG (độc lập với bài giảng) — trước đây bài tập không có
  // cột thứ tự, hiển thị theo created_at DESC nên số thứ tự lúc tạo/sửa không khớp giao diện.
  if (!hwCols.some(c => c.name === 'hw_order')) {
    db.exec('ALTER TABLE homework ADD COLUMN hw_order INTEGER DEFAULT 0');
  }
  // Migration: giới hạn số lần nộp bài của học sinh (NULL = không giới hạn)
  if (!hwCols.some(c => c.name === 'max_attempts')) {
    db.exec('ALTER TABLE homework ADD COLUMN max_attempts INTEGER');
  }
  // Migration: đếm số lần học sinh đã nộp bài (đối chiếu với homework.max_attempts)
  if (!subCols.some(c => c.name === 'submit_count')) {
    db.exec('ALTER TABLE submissions ADD COLUMN submit_count INTEGER DEFAULT 0');
  }
  // Migration: nộp nhiều lần lấy điểm CAO NHẤT — cất lần nộp tốt nhất trước đó trong lúc lần mới chờ chấm
  // (xem services/bestAttempt.js). best_score tách riêng để SQL dùng COALESCE(score,best_score).
  if (!subCols.some(c => c.name === 'best_attempt')) {
    db.exec('ALTER TABLE submissions ADD COLUMN best_attempt TEXT');
  }
  if (!subCols.some(c => c.name === 'best_score')) {
    db.exec('ALTER TABLE submissions ADD COLUMN best_score REAL');
  }
  // Migration: tên gốc của file đề / file đáp án bài tập (file lưu trên đĩa bằng tên ngẫu nhiên)
  if (!hwCols.some(c => c.name === 'pdf_name')) {
    db.exec('ALTER TABLE homework ADD COLUMN pdf_name TEXT');
  }
  if (!hwCols.some(c => c.name === 'answer_name')) {
    db.exec('ALTER TABLE homework ADD COLUMN answer_name TEXT');
  }
  // Migration: link Facebook + SĐT của giáo viên/trợ giảng để học sinh liên hệ
  const staffCols = db.prepare("PRAGMA table_info(staff)").all();
  if (!staffCols.some(c => c.name === 'facebook_url')) {
    db.exec('ALTER TABLE staff ADD COLUMN facebook_url TEXT');
  }
  if (!staffCols.some(c => c.name === 'phone')) {
    db.exec('ALTER TABLE staff ADD COLUMN phone TEXT');
  }
  // Migration: thứ tự học sinh trong lớp (kéo thả sắp xếp ở giao diện)
  const csCols = db.prepare("PRAGMA table_info(class_students)").all();
  if (!csCols.some(c => c.name === 'sort_order')) {
    db.exec('ALTER TABLE class_students ADD COLUMN sort_order INTEGER DEFAULT 0');
  }
  // Migration: cờ đánh dấu lớp đã được giáo viên tự kéo thả sắp xếp học sinh chưa.
  // Chưa kéo thả (=0) → LUÔN hiển thị theo bảng chữ cái (tên riêng) tự động, kể cả khi thêm/xóa học sinh.
  // Đã kéo thả (=1) → giữ đúng thứ tự đã lưu (sort_order), học sinh thêm mới xếp cuối danh sách.
  const classCols = db.prepare("PRAGMA table_info(classes)").all();
  if (!classCols.some(c => c.name === 'custom_student_order')) {
    db.exec('ALTER TABLE classes ADD COLUMN custom_student_order INTEGER DEFAULT 0');
  }
  // Migration: phân môn của chương — 'algebra' (Đại số) | 'geometry' (Hình học). Đại số hiển thị trước,
  // Hình học sau; số thứ tự (chapter_order) độc lập theo từng môn.
  const chapterCols = db.prepare("PRAGMA table_info(chapters)").all();
  if (!chapterCols.some(c => c.name === 'subject')) {
    db.exec("ALTER TABLE chapters ADD COLUMN subject TEXT DEFAULT 'algebra'");
  }
  // Migration: ngoài Đại số/Hình học còn mục 'other' (Khác) — giáo viên tự đặt tên phần.
  // section_title: tên phần do giáo viên nhập (chỉ dùng khi subject='other'); các chương cùng
  // section_title gom chung một tiêu đề. Để trống thì hiển thị là "Khác".
  if (!chapterCols.some(c => c.name === 'section_title')) {
    db.exec('ALTER TABLE chapters ADD COLUMN section_title TEXT');
  }
  // Migration: "quy chuẩn nhận xét" (JSON) do AI soạn ĐÚNG 1 LẦN khi giáo viên tạo/cập nhật đáp án —
  // dùng để chấm tự động (không dùng AI) tạo nhận xét khái quát cho phần trắc nghiệm/đúng-sai/trả lời ngắn.
  // KHÔNG hiển thị trên web, chỉ dùng nội bộ khi chấm bài (xem gradingQueue.js).
  if (!hwCols.some(c => c.name === 'feedback_rubric')) {
    db.exec('ALTER TABLE homework ADD COLUMN feedback_rubric TEXT');
  }
  // Kiểu bài: 'thpt' (mặc định, nộp bài như cũ — 4 phần TN/ĐS/TLN/TL, điểm quy đổi về "Thang điểm")
  // hoặc 'hsa' (mỗi câu TN hoặc TLN tự chọn, mỗi câu 1 điểm, điểm cuối = tổng điểm thô, KHÔNG quy đổi).
  if (!hwCols.some(c => c.name === 'exam_type')) {
    db.exec("ALTER TABLE homework ADD COLUMN exam_type TEXT DEFAULT 'thpt'");
  }
  if (!hwCols.some(c => c.name === 'hsa_config')) {
    db.exec('ALTER TABLE homework ADD COLUMN hsa_config TEXT');
  }
  // Thời gian làm bài tối đa (phút), tính từ lúc học sinh bấm "Làm bài" — CHỈ áp dụng bài HSA.
  // NULL = không giới hạn thời gian (như bài tập thường, chỉ theo "Hạn nộp bài" chung).
  if (!hwCols.some(c => c.name === 'time_limit_minutes')) {
    db.exec('ALTER TABLE homework ADD COLUMN time_limit_minutes INTEGER');
  }
  // Thông tin buổi học giáo viên tự điền ở mục "Nhận xét": bài học hôm nay + ngày học (YYYY-MM-DD).
  if (!hwCols.some(c => c.name === 'report_lesson')) {
    db.exec('ALTER TABLE homework ADD COLUMN report_lesson TEXT');
  }
  if (!hwCols.some(c => c.name === 'report_date')) {
    db.exec('ALTER TABLE homework ADD COLUMN report_date TEXT');
  }

  // Nộp hộ: giáo viên/admin chụp bài và nộp thay học sinh → ghi lại ai đã nộp (NULL = học sinh tự nộp)
  if (!subCols.some(c => c.name === 'submitted_by')) {
    db.exec('ALTER TABLE submissions ADD COLUMN submitted_by INTEGER');
  }

  // Thi thử cho khách vãng lai (trang chủ): đề do admin soạn (cùng các trường như bài tập) + bài làm của khách
  // (thông tin học sinh + kết quả chấm — cùng tên cột kết quả với submissions để dùng chung hàng đợi chấm AI).
  db.exec(`
    CREATE TABLE IF NOT EXISTS mock_exams (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      description TEXT,
      pdf_file TEXT,
      pdf_name TEXT,
      answer_file TEXT,
      answer_name TEXT,
      max_score REAL DEFAULT 10,
      grading_note TEXT,
      parts_config TEXT,
      exam_type TEXT DEFAULT 'thpt',
      hsa_config TEXT,
      time_limit_minutes INTEGER,
      feedback_rubric TEXT,
      display_order INTEGER DEFAULT 0,
      active INTEGER DEFAULT 1,
      created_by INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS mock_attempts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      exam_id INTEGER NOT NULL,
      full_name TEXT NOT NULL,
      class_name TEXT,
      school TEXT,
      gpa REAL,
      parent_phone TEXT NOT NULL,
      files TEXT,
      structured_answers TEXT,
      access_token TEXT NOT NULL,
      ip TEXT,
      submitted_at DATETIME,
      score REAL,
      feedback TEXT,
      grading_details TEXT,
      graded_at DATETIME,
      graded_by_ai INTEGER DEFAULT 0,
      grading_status TEXT,
      grading_attempts INTEGER DEFAULT 0,
      FOREIGN KEY (exam_id) REFERENCES mock_exams(id)
    );
    CREATE INDEX IF NOT EXISTS idx_mock_attempts_exam ON mock_attempts(exam_id);

    -- Mục "Các hoạt động" trên trang chủ (admin quản lý ở Nội dung trang)
    CREATE TABLE IF NOT EXISTS activities (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      event_date TEXT,
      image TEXT,
      description TEXT,
      display_order INTEGER DEFAULT 0,
      active INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // ── Bổ sung (11/2026) ─────────────────────────────────────────────────
  const addCol = (table, col, type) => {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all();
    if (!cols.some((c) => c.name === col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
  };
  // Thi thử: đề dành cho khối lớp nào (NULL = mọi khối); khối lớp khách chọn khi điền thông tin
  addCol('mock_exams', 'grade', 'INTEGER');
  addCol('mock_attempts', 'grade', 'INTEGER');
  // Ảnh bài làm đã chấm (AI vẽ đúng/sai lên ảnh, sắp đúng thứ tự trang) + kết quả đối chiếu 2 lần chấm.
  // JSON { pages: [{ name, page, file, filePage }], review: {...} } — ảnh nằm trong uploads/graded.
  addCol('submissions', 'graded_pages', 'TEXT');
  addCol('mock_attempts', 'graded_pages', 'TEXT');
  // Điểm AI chấm TRƯỚC khi bị phạt 0 điểm (không tự viết tay / chép bài); NULL nếu không bị phạt
  try { db.exec('ALTER TABLE submissions ADD COLUMN raw_score REAL'); } catch { /* đã có cột */ }
  // Loại phạt 0 điểm: 'not_handwritten' | 'copy' | NULL
  try { db.exec('ALTER TABLE submissions ADD COLUMN penalty_kind TEXT'); } catch { /* đã có cột */ }
  // Giáo viên xét bài "không tự viết tay": 'handwritten' | 'not_handwritten' | NULL (chưa xét) + bản cũ để đổi ý trả lại
  addCol('submissions', 'handwriting_verdict', 'TEXT');
  addCol('submissions', 'handwriting_restore', 'TEXT');
  // Bài giáo viên bấm chấm lại / chấm ngay (gấp) — lưu DB để server khởi động lại giữa chừng vẫn chấm theo đường nhanh
  addCol('submissions', 'grading_urgent', 'INTEGER DEFAULT 0');
  // Thi thử: các ô thông tin admin tự thêm (JSON [{ key, label, value }])
  addCol('mock_attempts', 'extra_info', 'TEXT');
  // Thi thử bằng tài khoản học sinh (đã đăng nhập): không phải điền thông tin, bài làm gắn với tài khoản.
  // NULL = khách vãng lai (điền thông tin như cũ).
  addCol('mock_attempts', 'student_id', 'INTEGER');
  // Thi thử: loại đề (NULL = theo lớp 6–12, 'tsa' / 'hsa' = thi đánh giá tư duy / năng lực), đề mục trong lớp
  // (Giữa kì I, Cuối kì I… — giống chương "Đại số, Hình học" của bài tập) và video chữa đề.
  addCol('mock_exams', 'track', 'TEXT');
  addCol('mock_exams', 'section_id', 'INTEGER');
  addCol('mock_exams', 'solution_video_url', 'TEXT');
  db.exec(`CREATE TABLE IF NOT EXISTS mock_sections (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    grade INTEGER NOT NULL,
    name TEXT NOT NULL,
    display_order INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);
  // Lần đầu: mỗi lớp 6–12 có sẵn 4 đề mục theo học kì (admin sửa/xoá/thêm được; chỉ tạo 1 lần)
  if (!db.prepare("SELECT 1 FROM site_settings WHERE key='mock_sections_seeded'").get()) {
    const ins = db.prepare('INSERT INTO mock_sections (grade, name, display_order) VALUES (?, ?, ?)');
    db.transaction(() => {
      for (let g = 6; g <= 12; g++) ['Giữa kì I', 'Cuối kì I', 'Giữa kì II', 'Cuối kì II'].forEach((n, i) => ins.run(g, n, i + 1));
      db.prepare("INSERT INTO site_settings (key, value) VALUES ('mock_sections_seeded', '1')").run();
    })();
  }
  // Kho API key Gemini cho AI chấm bài (admin thêm/xoá ở trang "AI chấm bài"; luôn hiển thị dạng che).
  // Tách riêng khỏi site_settings vì site_settings có API công khai.
  // Đợt chấm gom đã chạy (để không chạy trùng: "daily:YYYY-MM-DD", "predue:<bài tập>:<hạn nộp>")
  db.exec('CREATE TABLE IF NOT EXISTS grading_runs (run_key TEXT PRIMARY KEY, ran_at TEXT)');
  // Sổ kinh nghiệm chấm AI: giáo viên ghi lý do khi sửa điểm bài AI chấm → gửi kèm các lần chấm sau
  // (homework_id NULL = áp dụng cho mọi bài tập)
  db.exec(`CREATE TABLE IF NOT EXISTS grading_lessons (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    homework_id INTEGER,
    lesson TEXT NOT NULL,
    context TEXT,
    active INTEGER DEFAULT 1,
    created_by INTEGER,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS ai_keys (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    api_key TEXT NOT NULL UNIQUE,
    label TEXT,
    active INTEGER DEFAULT 1,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);
  // Hoạt động: nhiều ảnh cho 1 hoạt động (JSON mảng tên file trong uploads/activities)
  addCol('activities', 'images', 'TEXT');
  // Giáo viên & trợ giảng: cấp dạy (thcs | thpt), môn, mạng xã hội
  addCol('staff', 'level', 'TEXT');
  addCol('staff', 'subject', 'TEXT');
  addCol('staff', 'instagram_url', 'TEXT');
  addCol('staff', 'tiktok_url', 'TEXT');
  addCol('staff', 'threads_url', 'TEXT');
  // Khóa học: danh mục do người tạo đặt (THCS, THPT, HSA, TSA…); lớp học: lịch học hiển thị ở trang khóa học
  addCol('courses', 'category', 'TEXT');
  // Lịch học của khóa (JSON bảng 7 ngày × 7 ca, giống lịch trợ giảng)
  addCol('courses', 'schedule', 'TEXT');
  addCol('classes', 'schedule', 'TEXT');
  // Ảnh đại diện học sinh (tên file trong uploads/avatars) — admin đặt ở tab Học sinh tiêu biểu, Bảng vàng tháng nào cũng tự hiện
  addCol('users', 'avatar', 'TEXT');
  // Điểm kiểm tra cuối tháng (hệ số 2 trong Tổng kết tháng) — mỗi học sinh 1 điểm / lớp / tháng
  db.exec(`
    CREATE TABLE IF NOT EXISTS class_month_tests (
      class_id INTEGER NOT NULL,
      student_id INTEGER NOT NULL,
      ym TEXT NOT NULL,
      score REAL,
      updated_at DATETIME,
      updated_by INTEGER,
      PRIMARY KEY (class_id, student_id, ym)
    );
  `);

  // Đề cương ôn tập (mục "Đề cương" cạnh "Thi thử"): chia theo lớp 6–12 + đề mục của lớp (dùng chung
  // mock_sections với Thi thử). Admin / giáo viên soạn; học sinh và khách vãng lai đều xem được.
  //  - lecture_video / solution_video: tên file trong uploads/outlines (type 'local') hoặc link http(s) (type 'link')
  //  - answer_files: JSON [{ file, name }] — file đáp án PDF / ảnh trong uploads/outlines; answer_url: link đáp án
  db.exec(`
    CREATE TABLE IF NOT EXISTS outlines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      grade INTEGER NOT NULL,
      section_id INTEGER,
      title TEXT NOT NULL,
      content TEXT,
      lecture_video TEXT,
      lecture_video_type TEXT,
      answer_files TEXT,
      answer_url TEXT,
      solution_video TEXT,
      solution_video_type TEXT,
      display_order INTEGER DEFAULT 0,
      active INTEGER DEFAULT 1,
      created_by INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME
    );
  `);
  // Đề cương: file đề cương (PDF / ảnh) để xem trước ngay trên trang — JSON [{ file, name }] trong uploads/outlines
  addCol('outlines', 'outline_files', 'TEXT');
  // Năm học (vd "2026-2027") cho Đề thi thử và Đề cương; backfill 1 lần từ created_at (tháng >= 8 → Y-(Y+1))
  addCol('mock_exams', 'school_year', 'TEXT');
  addCol('outlines', 'school_year', 'TEXT');
  if (!db.prepare("SELECT 1 FROM site_settings WHERE key='school_year_backfilled'").get()) {
    const backfillSql = (table) => `
      UPDATE ${table}
      SET school_year = CASE
        WHEN CAST(strftime('%m', COALESCE(created_at, CURRENT_TIMESTAMP)) AS INTEGER) >= 8
          THEN CAST(strftime('%Y', COALESCE(created_at, CURRENT_TIMESTAMP)) AS INTEGER) || '-' || (CAST(strftime('%Y', COALESCE(created_at, CURRENT_TIMESTAMP)) AS INTEGER) + 1)
        ELSE (CAST(strftime('%Y', COALESCE(created_at, CURRENT_TIMESTAMP)) AS INTEGER) - 1) || '-' || CAST(strftime('%Y', COALESCE(created_at, CURRENT_TIMESTAMP)) AS INTEGER)
      END
      WHERE school_year IS NULL`;
    db.transaction(() => {
      db.exec(backfillSql('mock_exams'));
      db.exec(backfillSql('outlines'));
      db.prepare("INSERT INTO site_settings (key, value) VALUES ('school_year_backfilled', '1')").run();
    })();
  }

  // Gộp "Kinh nghiệm & Thành tích" vào "Các hoạt động" (chạy 1 lần): chép từng mục sang bảng activities,
  // ảnh được CHÉP (không di chuyển) sang uploads/activities. Bảng achievements giữ nguyên làm bản lưu.
  const migrated = db.prepare("SELECT value FROM site_settings WHERE key='migrated_achievements_to_activities'").get();
  if (!migrated) {
    const fs = require('fs');
    const up = path.join(__dirname, '../../uploads');
    fs.mkdirSync(path.join(up, 'activities'), { recursive: true });
    const rows = db.prepare('SELECT * FROM achievements').all();
    const ins = db.prepare('INSERT INTO activities (title,event_date,description,images,display_order,active,created_at) VALUES (?,?,?,?,?,?,?)');
    db.transaction(() => {
      for (const a of rows) {
        const images = [];
        if (a.image) {
          const src = path.join(up, 'achievements', a.image);
          const dst = path.join(up, 'activities', a.image);
          try { if (fs.existsSync(src) && !fs.existsSync(dst)) fs.copyFileSync(src, dst); if (fs.existsSync(dst)) images.push(a.image); } catch { /* bỏ qua ảnh lỗi */ }
        }
        ins.run(a.title, a.year || null, a.description || null, images.length ? JSON.stringify(images) : null, a.display_order || 0, a.active ?? 1, a.created_at);
      }
      db.prepare("INSERT OR REPLACE INTO site_settings (key,value) VALUES ('migrated_achievements_to_activities', ?)").run(new Date().toISOString());
    })();
    if (rows.length) console.log(`📦 Đã gộp ${rows.length} mục Kinh nghiệm vào Các hoạt động`);
  }

  // Migration: trước đây mỗi lớp giữ 1 BẢN SAO riêng của trợ giảng (class_assistants chứa luôn họ tên,
  // ảnh, SĐT, lịch làm việc) nên sửa ở lớp này không ảnh hưởng lớp khác. Nay tách thành bảng assistants
  // dùng chung + class_assistants chỉ còn là bảng liên kết, để mọi thay đổi tự đồng bộ giữa các lớp.
  // Các bản sao TRÙNG KHÍT (cùng họ tên + SĐT + Facebook, và có ít nhất 1 thông tin liên hệ) được gộp
  // thành 1 trợ giảng dùng chung. Chỉ trùng mỗi họ tên thì KHÔNG gộp, tránh nhầm 2 người khác nhau.
  const caCols = db.prepare('PRAGMA table_info(class_assistants)').all();
  if (!caCols.some(c => c.name === 'assistant_id')) {
    db.transaction(() => {
      const legacy = db.prepare('SELECT * FROM class_assistants ORDER BY created_at, id').all();
      const groups = new Map();
      for (const r of legacy) {
        const contact = `${r.phone || ''}|${r.facebook_url || ''}`;
        const key = contact === '|' ? `row:${r.id}` : `${r.full_name}|${contact}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(r);
      }
      const insAssistant = db.prepare('INSERT INTO assistants (full_name,photo,phone,facebook_url,schedule) VALUES (?,?,?,?,?)');
      const links = [];
      for (const rows of groups.values()) {
        const first = rows[0];
        const withPhoto = rows.find(r => r.photo);
        const withSchedule = rows.find(r => r.schedule);
        const assistantId = insAssistant.run(
          first.full_name, withPhoto ? withPhoto.photo : null, first.phone, first.facebook_url,
          withSchedule ? withSchedule.schedule : null,
        ).lastInsertRowid;
        for (const r of rows) links.push({ class_id: r.class_id, assistant_id: assistantId, created_at: r.created_at });
      }
      db.exec('DROP TABLE class_assistants');
      db.exec(`
        CREATE TABLE class_assistants (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          class_id INTEGER NOT NULL,
          assistant_id INTEGER NOT NULL,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          UNIQUE(class_id, assistant_id),
          FOREIGN KEY (class_id) REFERENCES classes(id),
          FOREIGN KEY (assistant_id) REFERENCES assistants(id)
        )
      `);
      // OR IGNORE: phòng trường hợp 1 lớp có 2 bản sao trùng khít của cùng 1 người
      const insLink = db.prepare('INSERT OR IGNORE INTO class_assistants (class_id,assistant_id,created_at) VALUES (?,?,?)');
      for (const l of links) insLink.run(l.class_id, l.assistant_id, l.created_at);
    })();
  }

  // Đồng bộ dữ liệu: mỗi khóa học chỉ do 1 giáo viên phụ trách (courses.created_by) nên mọi lớp trong khóa
  // phải theo đúng giáo viên đó — trước đây admin có thể tạo lớp gán cho giáo viên khác, gây lệch dữ liệu.
  db.exec(`
    UPDATE classes SET teacher_id = (SELECT created_by FROM courses WHERE courses.id = classes.course_id)
    WHERE course_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM courses c JOIN users u ON u.id = c.created_by
      WHERE c.id = classes.course_id AND u.role = 'teacher' AND c.created_by <> classes.teacher_id
    )
  `);

  // Index cho các truy vấn chạy nhiều (Tổng quan, xếp hạng, danh sách lớp). Chỉ giúp đọc nhanh, không đổi dữ liệu.
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_class_students_student ON class_students(student_id);
    CREATE INDEX IF NOT EXISTS idx_classes_teacher ON classes(teacher_id);
    CREATE INDEX IF NOT EXISTS idx_classes_course ON classes(course_id);
    CREATE INDEX IF NOT EXISTS idx_homework_class ON homework(class_id);
    CREATE INDEX IF NOT EXISTS idx_lessons_class ON lessons(class_id);
    CREATE INDEX IF NOT EXISTS idx_chapters_class ON chapters(class_id);
    CREATE INDEX IF NOT EXISTS idx_class_assistants_assistant ON class_assistants(assistant_id);
    CREATE INDEX IF NOT EXISTS idx_submissions_student ON submissions(student_id);
    CREATE INDEX IF NOT EXISTS idx_submissions_scores ON submissions(homework_id, student_id, score, best_score, grading_status);
    CREATE INDEX IF NOT EXISTS idx_submissions_status ON submissions(grading_status, score);
  `);

  const admin = db.prepare("SELECT id FROM users WHERE role='admin' LIMIT 1").get();
  if (!admin) {
    const hash = bcrypt.hashSync('admin123', 10);
    db.prepare("INSERT INTO users (username,password,plain_password,full_name,role) VALUES (?,?,?,?,?)")
      .run('admin', hash, 'admin123', 'Quản Trị Viên', 'admin');
    console.log('Default admin created: admin / admin123');
  }
}

module.exports = { getDb };
