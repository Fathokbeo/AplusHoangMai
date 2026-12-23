const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { v4: uuidv4 } = require('uuid');

const UPLOADS_DIR = path.join(__dirname, '../../uploads');

function createStorage(subDir) {
  const dir = path.join(UPLOADS_DIR, subDir);
  fs.mkdirSync(dir, { recursive: true });
  return multer.diskStorage({
    destination: (req, file, cb) => cb(null, dir),
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname);
      cb(null, `${uuidv4()}${ext}`);
    },
  });
}

const uploadAd = multer({
  storage: createStorage('ads'),
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/')) cb(null, true);
    else cb(new Error('Chỉ chấp nhận file ảnh'));
  },
  limits: { fileSize: 10 * 1024 * 1024 },
});

const uploadHomework = multer({
  storage: createStorage('homework'),
  fileFilter: (req, file, cb) => {
    if (file.mimetype === 'application/pdf') cb(null, true);
    else cb(new Error('Chỉ chấp nhận file PDF'));
  },
  limits: { fileSize: 50 * 1024 * 1024 },
});

const uploadSubmission = multer({
  storage: createStorage('submissions'),
  fileFilter: (req, file, cb) => {
    const allowed = ['application/pdf', 'image/jpeg', 'image/png', 'image/jpg', 'image/webp'];
    if (allowed.includes(file.mimetype)) cb(null, true);
    else cb(new Error('Chỉ chấp nhận file PDF hoặc ảnh'));
  },
  limits: { fileSize: 20 * 1024 * 1024 },
});

// Thi thử: file đề + đáp án (PDF) do admin tải lên
const uploadMockExam = multer({
  storage: createStorage('mock'),
  fileFilter: (req, file, cb) => {
    if (file.mimetype === 'application/pdf') cb(null, true);
    else cb(new Error('Chỉ chấp nhận file PDF'));
  },
  limits: { fileSize: 50 * 1024 * 1024 },
});

// Thi thử: bài làm của khách vãng lai (ảnh / PDF) — giới hạn chặt hơn vì ai cũng gửi được
const uploadMockSubmission = multer({
  storage: createStorage('mock_submissions'),
  fileFilter: (req, file, cb) => {
    const allowed = ['application/pdf', 'image/jpeg', 'image/png', 'image/jpg', 'image/webp'];
    if (allowed.includes(file.mimetype)) cb(null, true);
    else cb(new Error('Chỉ chấp nhận file PDF hoặc ảnh'));
  },
  limits: { fileSize: 15 * 1024 * 1024, files: 12 },
});

// Đề cương: file đề cương + đáp án (PDF / ảnh) + video bài giảng / video bài chữa (file video) do admin / giáo viên tải lên
const OUTLINE_ANSWER_TYPES = ['application/pdf', 'image/jpeg', 'image/png', 'image/jpg', 'image/webp'];
const uploadOutline = multer({
  storage: createStorage('outlines'),
  fileFilter: (req, file, cb) => {
    if (file.fieldname === 'answer_files' || file.fieldname === 'outline_files') {
      if (OUTLINE_ANSWER_TYPES.includes(file.mimetype)) cb(null, true);
      else cb(new Error('Đề cương / đáp án chỉ nhận file PDF hoặc ảnh'));
    } else if (file.mimetype.startsWith('video/')) cb(null, true);
    else cb(new Error('Chỉ chấp nhận file video'));
  },
  limits: { fileSize: 500 * 1024 * 1024, files: 12 },
});

const uploadVideo = multer({
  storage: createStorage('videos'),
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('video/')) cb(null, true);
    else cb(new Error('Chỉ chấp nhận file video'));
  },
  limits: { fileSize: 500 * 1024 * 1024 },
});

// File đính kèm bài giảng: tài liệu bài giảng / đáp án bài tập trên lớp (PDF, ảnh, Office)
const LESSON_FILE_TYPES = [
  'application/pdf',
  'image/jpeg', 'image/png', 'image/jpg', 'image/webp',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
];
const uploadLessonFile = multer({
  storage: createStorage('lessons'),
  fileFilter: (req, file, cb) => {
    if (LESSON_FILE_TYPES.includes(file.mimetype)) cb(null, true);
    else cb(new Error('Chỉ chấp nhận file PDF, ảnh hoặc tài liệu Office'));
  },
  limits: { fileSize: 50 * 1024 * 1024 },
});

const uploadCourseThumbnail = multer({
  storage: createStorage('courses'),
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/')) cb(null, true);
    else cb(new Error('Chỉ chấp nhận file ảnh'));
  },
  limits: { fileSize: 5 * 1024 * 1024 },
});

// Ảnh đại diện học sinh (admin đặt ở tab Học sinh tiêu biểu, hiện trên Bảng vàng trang chủ)
const uploadStudentAvatar = multer({
  storage: createStorage('avatars'),
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/')) cb(null, true);
    else cb(new Error('Chỉ chấp nhận file ảnh'));
  },
  limits: { fileSize: 8 * 1024 * 1024 },
});

const uploadAssistantPhoto = multer({
  storage: createStorage('assistants'),
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/')) cb(null, true);
    else cb(new Error('Chỉ chấp nhận file ảnh'));
  },
  limits: { fileSize: 5 * 1024 * 1024 },
});

// Upload ảnh chung cho nội dung trang (học sinh, giáo viên, khóa tiêu biểu, thành tích)
function makeImageUpload(subDir) {
  return multer({
    storage: createStorage(subDir),
    fileFilter: (req, file, cb) => {
      if (file.mimetype.startsWith('image/')) cb(null, true);
      else cb(new Error('Chỉ chấp nhận file ảnh'));
    },
    limits: { fileSize: 5 * 1024 * 1024 },
  });
}

const uploadContent = {
  'featured-students': makeImageUpload('featured_students'),
  'staff': makeImageUpload('staff'),
  'featured-courses': makeImageUpload('featured_courses'),
  'achievements': makeImageUpload('achievements'),
  'activities': makeImageUpload('activities'),
};

// Yêu cầu bị từ chối sau khi multer đã ghi file → xóa file vừa tải lên để không để lại rác trên đĩa.
function discardUploads(req) {
  const list = [req.file, ...(Array.isArray(req.files) ? req.files : Object.values(req.files || {}).flat())];
  list.filter(Boolean).forEach((f) => { try { fs.unlinkSync(f.path); } catch { /* ignore */ } });
}

module.exports = { discardUploads, uploadAd, uploadHomework, uploadSubmission, uploadVideo, uploadCourseThumbnail, uploadContent, uploadLessonFile, uploadAssistantPhoto, uploadStudentAvatar, uploadMockExam, uploadMockSubmission, uploadOutline };
