// Đề cương ôn tập (mục "Đề cương" đặt cạnh "Thi thử") — chia theo lớp 6–12 và đề mục của lớp
// (Giữa kì I, Cuối kì I… — dùng chung bảng mock_sections với Thi thử).
//  - publicRouter (/api/public/outlines): không cần đăng nhập — khách vãng lai và học sinh xem danh sách,
//    video bài giảng, đáp án (file / link) và video bài chữa (nếu có) của các đề cương đang hiện.
//  - manageRouter (/api/teacher/outlines): admin và giáo viên tạo / sửa / xoá. Giáo viên chỉ sửa, xoá đề
//    cương do mình tạo; admin sửa được mọi đề cương.
// File (video / đáp án) nằm trong uploads/outlines; quyền xem file kiểm tra ở middleware/uploadsAuth.js.
const express = require('express');
const path = require('path');
const fs = require('fs');
const { getDb } = require('../db/database');
const { authMiddleware, requireRole } = require('../middleware/auth');
const { uploadOutline } = require('../middleware/upload');
const { originalName } = require('../services/homeworkForm');

const UPLOADS = path.join(__dirname, '../../uploads');
const DIR = 'outlines';
const MAX_ANSWER_FILES = 10;
const rmFile = (name) => {
  if (!name) return;
  const f = path.join(UPLOADS, DIR, name);
  if (fs.existsSync(f)) { try { fs.unlinkSync(f); } catch { /* ignore */ } }
};
const parseAnswers = (json) => {
  try { const a = JSON.parse(json || '[]'); return Array.isArray(a) ? a.filter((x) => x && typeof x.file === 'string') : []; } catch { return []; }
};

// Lớp 1–12 (số nguyên), khác → null
function parseGrade(v) {
  const n = parseInt(v);
  return Number.isInteger(n) && n >= 1 && n <= 12 ? n : null;
}
// Link: chỉ nhận http(s)
const parseUrl = (v) => { const u = String(v || '').trim(); return /^https?:\/\//i.test(u) ? u.slice(0, 500) : null; };
// Đề mục phải thuộc đúng lớp của đề cương
function parseSection(db, sectionId, grade) {
  const id = parseInt(sectionId);
  if (!id || !grade) return null;
  return db.prepare('SELECT id FROM mock_sections WHERE id=? AND grade=?').get(id, grade) ? id : null;
}
const isOff = (v) => v === '0' || v === 'false' || v === false || v === 0;

const fileUrl = (name) => `/uploads/${DIR}/${encodeURIComponent(name)}`;
function videoOf(value, type) {
  if (!value) return null;
  return type === 'local' ? { url: fileUrl(value), is_file: true } : { url: value, is_file: false };
}

// Năm học dạng "YYYY-(YYYY+1)" (vd "2026-2027"); rỗng → null; sai định dạng → 'invalid'
function parseSchoolYear(v) {
  const s = String(v ?? '').trim();
  if (!s) return null;
  const m = /^(\d{4})-(\d{4})$/.exec(s);
  return m && Number(m[2]) === Number(m[1]) + 1 ? s : 'invalid';
}

// Dữ liệu gửi ra ngoài (khách / học sinh): chỉ các thông tin để xem, có sẵn đường dẫn file
function publicOutline(o) {
  return {
    id: o.id, grade: o.grade, section_id: o.section_id || null, school_year: o.school_year || null, title: o.title, content: o.content || '',
    display_order: o.display_order || 0, updated_at: o.updated_at || o.created_at,
    lecture_video: videoOf(o.lecture_video, o.lecture_video_type),
    solution_video: videoOf(o.solution_video, o.solution_video_type),
    outline_files: parseAnswers(o.outline_files).map((a) => ({ url: fileUrl(a.file), name: a.name || a.file })),
    answer_files: parseAnswers(o.answer_files).map((a) => ({ url: fileUrl(a.file), name: a.name || a.file })),
    answer_url: o.answer_url || null,
  };
}

// ════════════════════════════════ Công khai ════════════════════════════════
const publicRouter = express.Router();

// Đề mục của các lớp (Giữa kì I, Cuối kì I… — chung với Thi thử, admin chỉnh ở trang Thi thử) — đặt TRƯỚC '/:id'
publicRouter.get('/sections', (req, res) => {
  res.json(getDb().prepare('SELECT id, grade, name, display_order FROM mock_sections ORDER BY grade, display_order, id').all());
});

// ?grade=9 → chỉ đề cương lớp 9
publicRouter.get('/', (req, res) => {
  const grade = parseGrade(req.query.grade);
  const rows = getDb().prepare(`SELECT * FROM outlines WHERE active=1 ${grade ? 'AND grade=?' : ''} ORDER BY grade, display_order, id DESC`)
    .all(...(grade ? [grade] : []));
  res.json(rows.map(publicOutline));
});

publicRouter.get('/:id', (req, res) => {
  const o = getDb().prepare('SELECT * FROM outlines WHERE id=? AND active=1').get(req.params.id);
  if (!o) return res.status(404).json({ message: 'Không tìm thấy đề cương' });
  res.json(publicOutline(o));
});

// ═══════════════════════════ Admin / giáo viên ═══════════════════════════
const manageRouter = express.Router();
manageRouter.use(authMiddleware, requireRole('teacher', 'admin'));

const canEdit = (user, o) => user.role === 'admin' || o.created_by === user.id;
function loadEditable(req, res) {
  const o = getDb().prepare('SELECT * FROM outlines WHERE id=?').get(req.params.id);
  if (!o) { res.status(404).json({ message: 'Không tìm thấy đề cương' }); return null; }
  if (!canEdit(req.user, o)) { res.status(403).json({ message: 'Chỉ người tạo đề cương hoặc admin mới sửa được' }); return null; }
  return o;
}
// File vừa tải lên nhưng không dùng (lỗi dữ liệu / không có quyền) → xoá để khỏi rác ổ đĩa
const dropUploads = (req) => Object.values(req.files || {}).flat().forEach((f) => rmFile(f.filename));

manageRouter.get('/', (req, res) => {
  const rows = getDb().prepare(`
    SELECT o.*, u.full_name creator_name FROM outlines o LEFT JOIN users u ON u.id=o.created_by
    ORDER BY o.grade, o.display_order, o.id DESC
  `).all();
  res.json(rows.map((o) => ({ ...publicOutline(o), active: !!o.active, created_by: o.created_by, creator_name: o.creator_name || null, can_edit: canEdit(req.user, o) })));
});

const outlineFiles = uploadOutline.fields([
  { name: 'outline_files', maxCount: MAX_ANSWER_FILES },
  { name: 'answer_files', maxCount: MAX_ANSWER_FILES },
  { name: 'lecture_video_file', maxCount: 1 },
  { name: 'solution_video_file', maxCount: 1 },
]);

// Video (bài giảng / bài chữa) từ form: file mới tải lên > link. Trả về [giá trị, kiểu] hoặc undefined (giữ nguyên).
//   - Có file mới → file (xoá file cũ).
//   - Gửi kèm `<kind>_link`: link hợp lệ → dùng link (xoá file cũ); để trống → bỏ link cũ (file cũ giữ nguyên,
//     xoá file cũ bằng DELETE /:id/files/<kind>).
function videoFromBody(req, kind, current) {
  const f = req.files?.[`${kind}_file`]?.[0];
  if (f) return ['local', f.filename];
  const raw = req.body?.[`${kind}_link`];
  if (raw === undefined) return undefined;
  const url = parseUrl(raw);
  if (url) return ['link', url];
  if (String(raw).trim()) return 'invalid';
  return current && current.type === 'link' ? [null, null] : undefined;
}

manageRouter.post('/', outlineFiles, (req, res) => {
  const b = req.body || {};
  const db = getDb();
  const title = String(b.title || '').trim();
  const grade = parseGrade(b.grade);
  const schoolYear = parseSchoolYear(b.school_year);
  const lecture = videoFromBody(req, 'lecture_video', null);
  const solution = videoFromBody(req, 'solution_video', null);
  const err = !title ? 'Cần tiêu đề đề cương' : !grade ? 'Cần chọn lớp cho đề cương'
    : schoolYear === 'invalid' ? 'Năm học không hợp lệ (vd 2026-2027)'
    : lecture === 'invalid' || solution === 'invalid' ? 'Link video phải bắt đầu bằng http:// hoặc https://'
    : b.answer_url && !parseUrl(b.answer_url) ? 'Link đáp án phải bắt đầu bằng http:// hoặc https://' : null;
  if (err) { dropUploads(req); return res.status(400).json({ message: err }); }
  const answers = (req.files?.answer_files || []).map((f) => ({ file: f.filename, name: originalName(f) }));
  const docs = (req.files?.outline_files || []).map((f) => ({ file: f.filename, name: originalName(f) }));
  const [lt, lv] = lecture || [null, null];
  const [st, sv] = solution || [null, null];
  const r = db.prepare(`
    INSERT INTO outlines (grade,section_id,title,content,lecture_video,lecture_video_type,answer_files,answer_url,solution_video,solution_video_type,display_order,active,created_by,outline_files,school_year,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,CURRENT_TIMESTAMP)
  `).run(grade, parseSection(db, b.section_id, grade), title.slice(0, 300), String(b.content || '').trim() || null,
    lv, lt, answers.length ? JSON.stringify(answers) : null, parseUrl(b.answer_url),
    sv, st, parseInt(b.display_order) || 0, isOff(b.active) ? 0 : 1, req.user.id, docs.length ? JSON.stringify(docs) : null, schoolYear);
  res.status(201).json({ id: r.lastInsertRowid });
});

manageRouter.put('/:id', outlineFiles, (req, res) => {
  const o = loadEditable(req, res);
  if (!o) { dropUploads(req); return; }
  const db = getDb();
  const b = req.body || {};
  const sets = []; const vals = [];
  const set = (col, v) => { sets.push(`${col}=?`); vals.push(v); };
  const fail = (message) => { dropUploads(req); res.status(400).json({ message }); };

  if (b.title !== undefined) { if (!String(b.title).trim()) return fail('Cần tiêu đề đề cương'); set('title', String(b.title).trim().slice(0, 300)); }
  if (b.school_year !== undefined) {
    const sy = parseSchoolYear(b.school_year);
    if (sy === 'invalid') return fail('Năm học không hợp lệ (vd 2026-2027)');
    set('school_year', sy);
  }
  if (b.content !== undefined) set('content', String(b.content).trim() || null);
  if (b.display_order !== undefined) set('display_order', parseInt(b.display_order) || 0);
  if (b.active !== undefined) set('active', isOff(b.active) ? 0 : 1);
  if (b.grade !== undefined || b.section_id !== undefined) {
    const grade = b.grade !== undefined ? parseGrade(b.grade) : o.grade;
    if (!grade) return fail('Cần chọn lớp cho đề cương');
    set('grade', grade);
    set('section_id', parseSection(db, b.section_id !== undefined ? b.section_id : o.section_id, grade));
  }
  if (b.answer_url !== undefined) {
    const u = parseUrl(b.answer_url);
    if (String(b.answer_url).trim() && !u) return fail('Link đáp án phải bắt đầu bằng http:// hoặc https://');
    set('answer_url', u);
  }
  const oldFiles = [];
  for (const kind of ['lecture_video', 'solution_video']) {
    const v = videoFromBody(req, kind, { type: o[`${kind}_type`] });
    if (v === 'invalid') return fail('Link video phải bắt đầu bằng http:// hoặc https://');
    if (v === undefined) continue;
    if (o[`${kind}_type`] === 'local') oldFiles.push(o[kind]);
    set(kind, v[1]); set(`${kind}_type`, v[0]);
  }
  // File mới tải lên được THÊM vào danh sách đã có (xoá từng file bằng DELETE /:id/<answers|outline-files>/:file)
  for (const [col, what] of [['answer_files', 'đáp án'], ['outline_files', 'đề cương']]) {
    const added = (req.files?.[col] || []).map((f) => ({ file: f.filename, name: originalName(f) }));
    if (!added.length) continue;
    const all = [...parseAnswers(o[col]), ...added];
    if (all.length > MAX_ANSWER_FILES) return fail(`Mỗi đề cương tối đa ${MAX_ANSWER_FILES} file ${what}`);
    set(col, JSON.stringify(all));
  }
  if (sets.length) {
    set('updated_at', new Date().toISOString().replace('T', ' ').slice(0, 19));
    vals.push(o.id);
    db.prepare(`UPDATE outlines SET ${sets.join(',')} WHERE id=?`).run(...vals);
  }
  oldFiles.forEach(rmFile);
  res.json({ message: 'Đã cập nhật' });
});

// Xoá video đã tải lên (kind: 'lecture_video' | 'solution_video') — link cũng xoá được bằng cách này
manageRouter.delete('/:id/files/:kind', (req, res) => {
  const o = loadEditable(req, res);
  if (!o) return;
  const kind = req.params.kind;
  if (kind !== 'lecture_video' && kind !== 'solution_video') return res.status(400).json({ message: 'Loại file không hợp lệ' });
  if (o[`${kind}_type`] === 'local') rmFile(o[kind]);
  getDb().prepare(`UPDATE outlines SET ${kind}=NULL, ${kind}_type=NULL WHERE id=?`).run(o.id);
  res.json({ message: 'Đã xóa video' });
});

// Xoá 1 file đáp án / 1 file đề cương
for (const [route, col] of [['answers', 'answer_files'], ['outline-files', 'outline_files']]) {
  manageRouter.delete(`/:id/${route}/:file`, (req, res) => {
    const o = loadEditable(req, res);
    if (!o) return;
    const list = parseAnswers(o[col]);
    const keep = list.filter((a) => a.file !== req.params.file);
    if (keep.length === list.length) return res.status(404).json({ message: 'Không tìm thấy file' });
    getDb().prepare(`UPDATE outlines SET ${col}=? WHERE id=?`).run(keep.length ? JSON.stringify(keep) : null, o.id);
    rmFile(req.params.file);
    res.json({ message: 'Đã xóa file' });
  });
}

manageRouter.delete('/:id', (req, res) => {
  const o = loadEditable(req, res);
  if (!o) return;
  getDb().prepare('DELETE FROM outlines WHERE id=?').run(o.id);
  if (o.lecture_video_type === 'local') rmFile(o.lecture_video);
  if (o.solution_video_type === 'local') rmFile(o.solution_video);
  [...parseAnswers(o.answer_files), ...parseAnswers(o.outline_files)].forEach((a) => rmFile(a.file));
  res.json({ message: 'Đã xóa đề cương' });
});

module.exports = { publicRouter, manageRouter };
