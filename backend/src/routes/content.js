const express = require('express');
const router = express.Router();
const path = require('path');
const fs = require('fs');
const { getDb } = require('../db/database');
const { authMiddleware, requireRole } = require('../middleware/auth');
const { uploadContent, uploadStudentAvatar } = require('../middleware/upload');
const { monthlyTopStudents, withAvatars } = require('../services/classRanking');

router.use(authMiddleware, requireRole('admin'));

// Cấu hình từng bộ nội dung: bảng + các trường text cho phép
const COLLECTIONS = {
  'featured-students': { table: 'featured_students', dir: 'featured_students', fields: ['name', 'exam', 'achievement', 'description', 'display_order', 'active'] },
  'staff':             { table: 'staff',              dir: 'staff',              fields: ['name', 'role_title', 'staff_type', 'level', 'subject', 'description', 'facebook_url', 'instagram_url', 'tiktok_url', 'threads_url', 'phone', 'display_order', 'active'] },
  'featured-courses':  { table: 'featured_courses',   dir: 'featured_courses',   fields: ['title', 'student_count', 'description', 'display_order', 'active'] },
  'achievements':      { table: 'achievements',       dir: 'achievements',       fields: ['year', 'title', 'description', 'display_order', 'active'] },
  'activities':        { table: 'activities',         dir: 'activities',         fields: ['title', 'event_date', 'description', 'display_order', 'active'] },
};

function rmImage(dir, name) {
  if (!name) return;
  const f = path.join(__dirname, '../../uploads', dir, name);
  if (fs.existsSync(f)) { try { fs.unlinkSync(f); } catch {} }
}

const isInternalSettingKey = (k) => k === 'jwt_secret' || k.startsWith('mock_') || k.endsWith('_backfilled');

// ── Site settings (liên hệ, hero, số liệu) ─────────────────────────────
router.get('/settings', (req, res) => {
  const db = getDb();
  const rows = db.prepare('SELECT key,value FROM site_settings').all();
  const obj = {};
  // Không bao giờ trả khóa ký đăng nhập (lưu ở đây khi .env chưa đặt JWT_SECRET) và cờ nội bộ
  rows.forEach(r => { if (!isInternalSettingKey(r.key)) obj[r.key] = r.value; });
  res.json(obj);
});

router.put('/settings', (req, res) => {
  const db = getDb();
  const stmt = db.prepare('INSERT INTO site_settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
  db.transaction(() => {
    for (const [k, v] of Object.entries(req.body || {})) {
      if (isInternalSettingKey(k)) continue;
      stmt.run(k, String(v ?? ''));
    }
  })();
  res.json({ message: 'Đã lưu thông tin' });
});

// Middleware chọn multer theo loại nội dung. "Các hoạt động" nhận NHIỀU ảnh (field 'images'), còn lại 1 ảnh ('image').
const MULTI_IMAGE = new Set(['activities']);
function imageUploadFor(req, res, next) {
  const up = uploadContent[req.params.collection];
  if (!up) return res.status(404).json({ message: 'Loại nội dung không hợp lệ' });
  if (MULTI_IMAGE.has(req.params.collection)) up.array('images', 30)(req, res, next);
  else up.single('image')(req, res, next);
}
const parseImages = (json) => { try { const a = JSON.parse(json || '[]'); return Array.isArray(a) ? a.filter((x) => typeof x === 'string') : []; } catch { return []; } };

// ── Ảnh Bảng vàng tháng (tab Học sinh tiêu biểu) ───────────────────────
// Ảnh lưu CỐ ĐỊNH làm ảnh đại diện của học sinh (users.avatar, file trong uploads/avatars) → tháng sau bạn đó lại
// lên Bảng vàng thì trang chủ tự hiện ảnh, không phải chụp lại. Chỉ admin đặt / đổi / xóa (trang chủ không có nút).
router.get('/honor-board', (req, res) => {
  const db = getDb();
  res.json(withAvatars(db, monthlyTopStudents(db, { months: 6, limit: 5 })).map((m) => ({
    month: m.month,
    students: m.students.map(({ id, full_name, classes, avg, rank, avatar }) => ({ id, full_name, classes, avg, rank, avatar })),
  })));
});

router.post('/honor-board/students/:id/avatar', uploadStudentAvatar.single('photo'), (req, res) => {
  if (!req.file) return res.status(400).json({ message: 'Cần file ảnh' });
  const db = getDb();
  const st = db.prepare("SELECT id,avatar FROM users WHERE id=? AND role='student'").get(req.params.id);
  if (!st) { rmImage('avatars', req.file.filename); return res.status(404).json({ message: 'Không tìm thấy học sinh' }); }
  db.prepare('UPDATE users SET avatar=? WHERE id=?').run(req.file.filename, st.id);
  rmImage('avatars', st.avatar); // ảnh mới thay ảnh cũ
  res.json({ avatar: req.file.filename });
});

router.delete('/honor-board/students/:id/avatar', (req, res) => {
  const db = getDb();
  const st = db.prepare("SELECT id,avatar FROM users WHERE id=? AND role='student'").get(req.params.id);
  if (!st) return res.status(404).json({ message: 'Không tìm thấy học sinh' });
  db.prepare('UPDATE users SET avatar=NULL WHERE id=?').run(st.id);
  rmImage('avatars', st.avatar);
  res.json({ ok: true });
});

// ── List (admin: tất cả, kể cả ẩn) ─────────────────────────────────────
router.get('/:collection', (req, res) => {
  const cfg = COLLECTIONS[req.params.collection];
  if (!cfg) return res.status(404).json({ message: 'Loại nội dung không hợp lệ' });
  const db = getDb();
  res.json(db.prepare(`SELECT * FROM ${cfg.table} ORDER BY display_order, created_at DESC`).all());
});

// ── Create ─────────────────────────────────────────────────────────────
router.post('/:collection', imageUploadFor, (req, res) => {
  const cfg = COLLECTIONS[req.params.collection];
  if (!cfg) return res.status(404).json({ message: 'Loại nội dung không hợp lệ' });
  const db = getDb();

  const cols = []; const vals = [];
  cfg.fields.forEach(f => {
    if (req.body[f] !== undefined) {
      cols.push(f);
      vals.push(f === 'active' ? (req.body[f] === 'false' || req.body[f] === '0' ? 0 : 1)
        : f === 'display_order' ? (parseInt(req.body[f]) || 0)
        : req.body[f]);
    }
  });
  if (req.file) { cols.push('image'); vals.push(req.file.filename); }
  if (MULTI_IMAGE.has(req.params.collection) && req.files?.length) { cols.push('images'); vals.push(JSON.stringify(req.files.map((f) => f.filename))); }
  if (cols.length === 0) return res.status(400).json({ message: 'Thiếu dữ liệu' });

  const placeholders = cols.map(() => '?').join(',');
  const r = db.prepare(`INSERT INTO ${cfg.table} (${cols.join(',')}) VALUES (${placeholders})`).run(...vals);
  res.status(201).json({ id: r.lastInsertRowid });
});

// ── Update ─────────────────────────────────────────────────────────────
router.put('/:collection/:id', imageUploadFor, (req, res) => {
  const cfg = COLLECTIONS[req.params.collection];
  if (!cfg) return res.status(404).json({ message: 'Loại nội dung không hợp lệ' });
  const db = getDb();
  const existing = db.prepare(`SELECT * FROM ${cfg.table} WHERE id=?`).get(req.params.id);
  if (!existing) return res.status(404).json({ message: 'Không tìm thấy' });

  const sets = []; const vals = [];
  cfg.fields.forEach(f => {
    if (req.body[f] !== undefined) {
      sets.push(`${f}=?`);
      vals.push(f === 'active' ? (req.body[f] === 'false' || req.body[f] === '0' ? 0 : 1)
        : f === 'display_order' ? (parseInt(req.body[f]) || 0)
        : req.body[f]);
    }
  });
  if (req.file) {
    sets.push('image=?'); vals.push(req.file.filename); rmImage(cfg.dir, existing.image);
  } else if (!MULTI_IMAGE.has(req.params.collection) && (req.body.remove_image === '1' || req.body.remove_image === 'true')) {
    rmImage(cfg.dir, existing.image);
    sets.push('image=NULL');
  }
  // Nhiều ảnh: ưu tiên image_order (trộn ảnh cũ/mới đúng thứ tự), không có thì giữ keep_images + ảnh mới nối sau
  if (MULTI_IMAGE.has(req.params.collection) && (req.body.image_order !== undefined || req.body.keep_images !== undefined || req.files?.length)) {
    const old = parseImages(existing.images);
    const uploaded = (req.files || []).map((f) => f.filename);
    let next;
    if (req.body.image_order !== undefined) {
      const seenOld = new Set();
      const seenNew = new Set();
      next = [];
      for (const token of parseImages(req.body.image_order)) {
        if (token.startsWith('old:')) {
          const name = token.slice(4);
          if (old.includes(name) && !seenOld.has(name)) { seenOld.add(name); next.push(name); }
        } else if (token.startsWith('new:')) {
          const rawIdx = token.slice(4);
          if (/^\d+$/.test(rawIdx)) {
            const idx = Number(rawIdx);
            if (idx < uploaded.length && !seenNew.has(idx)) { seenNew.add(idx); next.push(uploaded[idx]); }
          }
        }
      }
      old.filter((f) => !seenOld.has(f)).forEach((f) => rmImage(cfg.dir, f));
      uploaded.forEach((f, idx) => { if (!seenNew.has(idx)) rmImage(cfg.dir, f); });
    } else {
      const keep = req.body.keep_images !== undefined ? parseImages(req.body.keep_images).filter((f) => old.includes(f)) : old;
      old.filter((f) => !keep.includes(f)).forEach((f) => rmImage(cfg.dir, f));
      next = [...keep, ...uploaded];
    }
    sets.push('images=?'); vals.push(next.length ? JSON.stringify(next) : null);
  }
  if (sets.length === 0) return res.json({ message: 'Không có gì thay đổi' });

  vals.push(req.params.id);
  db.prepare(`UPDATE ${cfg.table} SET ${sets.join(',')} WHERE id=?`).run(...vals);
  res.json({ message: 'Đã cập nhật' });
});

// ── Delete (hard) ──────────────────────────────────────────────────────
router.delete('/:collection/:id', (req, res) => {
  const cfg = COLLECTIONS[req.params.collection];
  if (!cfg) return res.status(404).json({ message: 'Loại nội dung không hợp lệ' });
  const db = getDb();
  const existing = db.prepare(`SELECT * FROM ${cfg.table} WHERE id=?`).get(req.params.id);
  if (existing) {
    rmImage(cfg.dir, existing.image);
    if (existing.images) parseImages(existing.images).forEach((f) => rmImage(cfg.dir, f));
    db.prepare(`DELETE FROM ${cfg.table} WHERE id=?`).run(req.params.id);
  }
  res.json({ message: 'Đã xóa' });
});

module.exports = router;
