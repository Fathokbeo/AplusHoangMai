require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = process.env.PORT || 5000;
const FRONTEND_URL = process.env.FRONTEND_URL || 'http://localhost:5173';

// Chạy sau nginx: tin cậy 1 lớp proxy để lấy đúng IP thật của client (dùng cho chặn dò mật khẩu).
app.set('trust proxy', 1);
app.disable('x-powered-by'); // không quảng cáo "Express" cho người dò lỗ hổng

// Nén JS/CSS/JSON (nhỏ còn khoảng 1/4); ảnh, video, PDF vốn đã nén thì tự bỏ qua.
// Máy chủ chưa cài thư viện thì vẫn chạy bình thường, chỉ là không nén.
try { app.use(require('compression')()); } catch { console.warn('Chưa cài thư viện compression, chạy không nén'); }
app.use(cors({ origin: [FRONTEND_URL, 'http://localhost:5173'], credentials: true }));
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');       // không đoán kiểu file → chặn vài kiểu tấn công qua file tải lên
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');            // chỉ trang mình được nhúng iframe (trình xem PDF vẫn chạy)
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  next();
});

// File tải lên: kiểm tra quyền TRƯỚC khi phục vụ. Ảnh trang giới thiệu vẫn công khai; đề bài, đáp án,
// bài nộp, video và tài liệu bài giảng thì phải đăng nhập đúng lớp mới tải được.
const { uploadsAuth, PUBLIC_DIRS } = require('./middleware/uploadsAuth');
app.use('/uploads', uploadsAuth, express.static(path.join(__dirname, '../uploads'), {
  setHeaders: (res, filePath) => {
    const dir = path.basename(path.dirname(filePath));
    // Không cho proxy/CDN dùng chung bộ nhớ đệm cho file riêng tư
    // Ảnh công khai có tên ngẫu nhiên (đổi ảnh = đổi tên) → trình duyệt giữ lại, khỏi hỏi máy chủ mỗi lần xem
    res.setHeader('Cache-Control', PUBLIC_DIRS.has(dir) ? 'public, max-age=2592000, immutable' : 'private, no-cache');
  },
}));

// Routes — public first to avoid auth middleware catch-all
app.use('/api/auth', require('./routes/auth'));
// Thi thử: phần công khai (khách vãng lai) + phần quản lý của admin — đặt trước /api/public và /api/admin
const mockExams = require('./routes/mockExams');
app.use('/api/public/mock-exams', mockExams.publicRouter);
// Đề cương: phần công khai (khách + học sinh xem) + phần soạn của admin / giáo viên — đặt trước /api/public và /api/teacher
const outlines = require('./routes/outlines');
app.use('/api/public/outlines', outlines.publicRouter);
app.use('/api/teacher/outlines', outlines.manageRouter);
app.use('/api/public', require('./routes/public'));
app.use('/api/admin/mock-exams', mockExams.adminRouter);
app.use('/api/admin/content', require('./routes/content'));  // trước /api/admin
app.use('/api/admin', require('./routes/admin'));
app.use('/api/teacher', require('./routes/teacher'));
app.use('/api/student', require('./routes/student'));
app.use('/api', require('./routes/homework'));

// Initialize DB (creates tables + default admin)
require('./db/database').getDb();

// Bật hàng đợi chấm bài AI nền (phục hồi bài còn dở + thử lại khi lỗi)
require('./services/gradingQueue').startGradingWorker();

// Serve frontend build (single-service deploy). Nếu đã build frontend, phục vụ luôn.
const frontendDist = path.join(__dirname, '../../frontend/dist');
if (fs.existsSync(frontendDist)) {
  // assets/: tên file chứa mã băm nội dung → lưu lâu dài. index.html luôn hỏi lại để nhận bản mới ngay sau khi deploy.
  app.use('/assets', express.static(path.join(frontendDist, 'assets'), { immutable: true, maxAge: '1y' }),
    (req, res) => res.status(404).end()); // file của bản cũ đã mất: báo 404, đừng trả index.html
  app.use(express.static(frontendDist, {
    setHeaders: (res, filePath) => res.setHeader('Cache-Control', filePath.endsWith('.html') ? 'no-cache' : 'public, max-age=86400'),
  }));
  // SPA fallback: mọi request không phải /api hay /uploads trả về index.html
  app.get(/^\/(?!api|uploads).*/, (req, res) => {
    res.sendFile(path.join(frontendDist, 'index.html'));
  });
  console.log('🌐 Đang phục vụ frontend từ frontend/dist');
}

// Global error handler — always return JSON. Che bí mật (API key...) trước khi trả lỗi ra ngoài.
app.use((err, req, res, next) => {
  const { redactSecrets } = require('./services/security');
  // Lỗi tải file (multer) là lỗi phía người gửi: báo tiếng Việt, không trả 500
  const status = err.name === 'MulterError' ? (err.code === 'LIMIT_FILE_SIZE' ? 413 : 400)
    : /^Chỉ chấp nhận|chỉ nhận file/.test(err.message || '') ? 400 : (err.status || 500);
  const UPLOAD_MSG = { LIMIT_FILE_SIZE: 'File quá lớn, vui lòng chọn file nhẹ hơn', LIMIT_FILE_COUNT: 'Gửi quá nhiều file trong một lần', LIMIT_UNEXPECTED_FILE: 'Có file không đúng ô hoặc quá số lượng cho phép' };
  if (err.name === 'MulterError') return res.status(status).json({ message: UPLOAD_MSG[err.code] || 'Tải file lên không thành công' });
  const safe = redactSecrets(err.message || 'Lỗi server');
  console.error('[ERROR]', safe);
  res.status(status).json({ message: safe });
});

app.listen(PORT, () => {
  console.log(`✅ Server chạy tại http://localhost:${PORT}`);
  console.log(`📚 APLUS HOÀNG MAI - Trung tâm Giáo dục`);
});

// Lỗi bất đồng bộ không ai bắt (vd trong lúc chấm AI) → ghi log thay vì làm sập cả server giữa đợt chấm
process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]', reason && reason.stack ? reason.stack : reason);
});
