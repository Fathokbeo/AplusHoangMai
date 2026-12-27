// Chuẩn bị TRANG bài làm cho AI chấm + vẽ kết quả chấm lên ảnh bài làm.
//
// 1) preparePages(): mọi file học sinh nộp (ảnh JPG/PNG/WEBP, PDF nhiều trang) → danh sách TRANG ảnh JPEG
//    đánh số 1..N theo thứ tự nộp. Ảnh điện thoại được xoay đúng chiều theo EXIF, thu nhỏ vừa đủ đọc.
//    AI nhận đúng các ảnh này (kèm nhãn "TRANG k") nên tọa độ AI trả về khớp với ảnh ta vẽ lên.
// 2) renderGradedPages(): vẽ lên từng trang theo THỨ TỰ ĐÚNG (AI sắp xếp lại nếu học sinh chụp lộn trang):
//    kiểu giáo viên chấm bút đỏ (#E8001C), chữ nghiêng viết tay, đặt chữ vào chỗ trống không đè bài làm,
//    điểm tổng khoanh tròn góc trên phải trang 1, điểm từng bài khoanh lề trái, lời phê cuối bài.
const fs = require('fs');
const path = require('path');
const { createCanvas, loadImage, GlobalFonts } = require('@napi-rs/canvas');

const MAX_EDGE = 2000;       // cạnh dài tối đa của 1 trang gửi AI (đủ đọc chữ viết tay, không quá tốn token)
const PDF_RENDER_WIDTH = 1600;
const GRADED_DIR = path.join(__dirname, '../../uploads/graded');

// Font cho chữ vẽ lên ảnh: ưu tiên font in nghiêng có chân (serif italic) có dấu tiếng Việt,
// không có thì dùng font hệ thống + italic. Máy chủ không có font nào đủ dấu → tự bỏ dấu.
// Thêm font: đặt file .ttf vào thư mục trong biến GRADING_FONT_DIR.
const VI_FONTS = ['Arial', 'Segoe UI', 'DejaVu Sans', 'Noto Sans', 'Liberation Sans', 'Roboto', 'Open Sans', 'Ubuntu', 'Tahoma'];
const SERIF_FONTS = ['Cambria', 'Times New Roman', 'Liberation Serif', 'DejaVu Serif', 'Noto Serif', 'Tinos', 'Georgia'];
function hasViGlyphs(family) {
  try {
    const c = createCanvas(36, 36);
    const g = c.getContext('2d');
    const snap = (ch) => {
      g.clearRect(0, 0, 36, 36);
      g.fillStyle = '#000';
      g.font = `italic 24px "${family}"`;
      g.fillText(ch, 4, 28);
      return Buffer.from(g.getImageData(0, 0, 36, 36).data).toString('base64');
    };
    const tofu = snap('\uFFFF');
    return ['ế', 'ộ', 'ử', 'ầ', 'đ'].every((ch) => snap(ch) !== tofu);
  } catch { return false; }
}
let FONT = null;
let PEN_FONT = null;
try {
  if (process.env.GRADING_FONT_DIR) GlobalFonts.loadFontsFromDir(process.env.GRADING_FONT_DIR);
  const have = new Set(GlobalFonts.families.map((f) => f.family));
  FONT = VI_FONTS.find((f) => have.has(f) && hasViGlyphs(f)) || VI_FONTS.find((f) => have.has(f)) || null;
  PEN_FONT = SERIF_FONTS.find((f) => have.has(f) && hasViGlyphs(f)) || FONT;
} catch { FONT = null; PEN_FONT = null; }
const PEN_FONT_CSS = PEN_FONT ? `"${PEN_FONT}", serif` : 'serif';
// Không có font tiếng Việt → bỏ dấu ("Điểm" → "Diem")
const txt = (s) => (PEN_FONT ? String(s) : String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D'));

// ── EXIF orientation (ảnh chụp điện thoại) ────────────────────────────────────────────
function jpegOrientation(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return 1;
  let off = 2;
  while (off + 4 < buf.length) {
    if (buf[off] !== 0xff) return 1;
    const marker = buf[off + 1];
    const len = buf.readUInt16BE(off + 2);
    if (marker === 0xe1 && buf.toString('ascii', off + 4, off + 8) === 'Exif') {
      const t = off + 10; // đầu TIFF header
      const le = buf.toString('ascii', t, t + 2) === 'II';
      const r16 = (o) => (le ? buf.readUInt16LE(o) : buf.readUInt16BE(o));
      const r32 = (o) => (le ? buf.readUInt32LE(o) : buf.readUInt32BE(o));
      const ifd = t + r32(t + 4);
      const n = r16(ifd);
      for (let i = 0; i < n; i++) {
        const e = ifd + 2 + i * 12;
        if (e + 10 > buf.length) break;
        if (r16(e) === 0x0112) return r16(e + 8) || 1;
      }
      return 1;
    }
    if (marker === 0xda) return 1; // tới dữ liệu ảnh rồi
    off += 2 + len;
  }
  return 1;
}

// Vẽ ảnh lên canvas đã xoay theo EXIF + thu nhỏ để cạnh dài ≤ maxEdge. Trả về canvas.
function drawOriented(img, orientation, maxEdge) {
  const swap = orientation >= 5 && orientation <= 8;
  const srcW = img.width, srcH = img.height;
  const outW0 = swap ? srcH : srcW, outH0 = swap ? srcW : srcH;
  const k = Math.min(1, maxEdge / Math.max(outW0, outH0));
  const W = Math.round(outW0 * k), H = Math.round(outH0 * k);
  const c = createCanvas(W, H);
  const g = c.getContext('2d');
  g.fillStyle = '#fff';
  g.fillRect(0, 0, W, H);
  const dw = srcW * k, dh = srcH * k;
  // Bảng biến đổi chuẩn theo giá trị EXIF Orientation (W,H = kích thước ảnh sau khi xoay)
  const T = {
    2: [-1, 0, 0, 1, W, 0], 3: [-1, 0, 0, -1, W, H], 4: [1, 0, 0, -1, 0, H],
    5: [0, 1, 1, 0, 0, 0], 6: [0, 1, -1, 0, W, 0], 7: [0, -1, -1, 0, W, H], 8: [0, -1, 1, 0, 0, H],
  }[orientation];
  if (T) g.transform(...T);
  g.drawImage(img, 0, 0, dw, dh);
  return c;
}

async function renderPdfPages(filePath) {
  const { PDFParse } = require('pdf-parse');
  const parser = new PDFParse({ data: fs.readFileSync(filePath) });
  try {
    const shot = await parser.getScreenshot({ desiredWidth: PDF_RENDER_WIDTH, imageBuffer: true, imageDataUrl: false });
    const out = [];
    for (const pg of shot.pages) {
      const img = await loadImage(Buffer.from(pg.data));
      out.push({ page: pg.pageNumber, canvas: drawOriented(img, 1, MAX_EDGE) });
    }
    return out;
  } finally {
    await parser.destroy().catch(() => {});
  }
}

// Vẽ CHỈ các trang được chọn (1-based) của file PDF ra ảnh JPEG (chạy qua hàng đợi xử lý ảnh).
// Trả về [{ page, jpeg (Buffer) }] theo đúng thứ tự pages yêu cầu.
async function renderPdfPageImages(filePath, pages) {
  const list = Array.isArray(pages) ? pages.filter((p) => Number.isInteger(p) && p >= 1) : [];
  if (!list.length) return [];
  return withImageSlot(async () => {
    const { PDFParse } = require('pdf-parse');
    const parser = new PDFParse({ data: fs.readFileSync(filePath) });
    try {
      const shot = await parser.getScreenshot({ partial: list, desiredWidth: PDF_RENDER_WIDTH, imageBuffer: true, imageDataUrl: false });
      const byNum = new Map();
      for (const pg of shot.pages || []) {
        const img = await loadImage(Buffer.from(pg.data));
        const c = drawOriented(img, 1, MAX_EDGE);
        const jpeg = c.toBuffer('image/jpeg', 88);
        c.width = 1; c.height = 1; // trả bộ nhớ canvas ngay
        byNum.set(pg.pageNumber, jpeg);
      }
      const out = [];
      for (const p of list) {
        if (byNum.has(p)) out.push({ page: p, jpeg: byNum.get(p) });
      }
      return out;
    } finally {
      await parser.destroy().catch(() => {});
    }
  });
}

// ── Giới hạn số việc xử lý ảnh chạy CÙNG LÚC trên cả server ─────────────────────────────────
// Giải mã 1 ảnh điện thoại 12MP tốn ~48MB RAM. Đợt chấm gom chạy nhiều nhóm song song, mỗi nhóm giải mã cả
// chục ảnh cùng lúc → vài GB RAM → VPS giết tiến trình giữa đợt chấm, bài nằm "chờ chấm" mãi (lỗi 03–04/12/2026).
// Mọi việc đọc/vẽ ảnh đi qua hàng đợi này; gọi AI vẫn song song bình thường. GRADING_IMAGE_CONCURRENCY (mặc định 1).
const IMAGE_SLOTS = Math.max(1, Number(process.env.GRADING_IMAGE_CONCURRENCY) || 2); // mỗi việc chạy trong tiến trình con riêng (~300MB lúc cao nhất)
let imageActive = 0;
const imageWaiters = [];
async function withImageSlot(fn) {
  if (imageActive >= IMAGE_SLOTS) await new Promise((resolve) => imageWaiters.push(resolve)); // nhận chỗ trực tiếp từ việc trước
  else imageActive += 1;
  try {
    return await fn();
  } finally {
    const next = imageWaiters.shift();
    if (next) next(); else imageActive -= 1;
  }
}

// filePaths: các file bài nộp theo thứ tự học sinh tải lên.
// Trả về [{ index (1..N), file (tên file gốc), filePage (trang trong file, 1-based), width, height, jpeg (Buffer) }]
// Mỗi trang đổi sang JPEG NGAY để bỏ canvas, không giữ cả loạt canvas tới cuối.
async function preparePagesRaw(filePaths) {
  const pages = [];
  const add = (file, filePage, canvas) => {
    // Vừa giới hạn ảnh của Claude (tầng độ phân giải cao) → Claude không tự thu nhỏ ảnh, toạ độ pixel nó trả khớp
    // đúng kích thước trang ghi ở nhãn (vd trang vuông 2000×2000 → 1932×1932)
    const [fw, fh] = require('./claudeClient').processedImageSize(canvas.width, canvas.height);
    if (fw < canvas.width || fh < canvas.height) {
      const c2 = createCanvas(fw, fh);
      c2.getContext('2d').drawImage(canvas, 0, 0, fw, fh);
      canvas.width = 1; canvas.height = 1;
      canvas = c2;
    }
    // dHash trang (phát hiện ảnh chép/chụp lại) — tính trước khi thu canvas về 1×1
    let dhash = null;
    try { dhash = require('./copyCheck').dhashFromCanvas(canvas); } catch { dhash = null; }
    pages.push({ index: pages.length + 1, file, filePage, width: canvas.width, height: canvas.height, jpeg: canvas.toBuffer('image/jpeg', 88), dhash });
    canvas.width = 1; canvas.height = 1; // trả bộ nhớ ảnh lớn ngay
  };
  for (const fp of filePaths) {
    const ext = path.extname(fp).toLowerCase();
    if (ext === '.pdf') {
      for (const p of await renderPdfPages(fp)) add(path.basename(fp), p.page, p.canvas);
    } else {
      const buf = fs.readFileSync(fp);
      const img = await loadImage(buf);
      const orient = (ext === '.jpg' || ext === '.jpeg') ? jpegOrientation(buf) : 1;
      add(path.basename(fp), 1, drawOriented(img, orient, MAX_EDGE));
    }
  }
  return pages;
}

// Giải mã ảnh chụp điện thoại (12MP ≈ 48MB/ảnh) trong TIẾN TRÌNH CON: xong bài là tiến trình con thoát, hệ điều
// hành lấy lại toàn bộ RAM. Chạy ngay trong server thì bộ nhớ ảnh không được trả lại kịp → sau vài chục bài tiến
// trình phình ~3,4GB, VPS (4GB, không swap) giết server giữa đợt chấm, bài nằm "Đang chấm" mãi (03–05/12/2026).
// Tiến trình con lỗi / không chạy được → làm ngay trong server như cũ. GRADING_IMAGE_IN_PROCESS=1 để tắt.
const WORKER = path.join(__dirname, 'gradingPagesWorker.js');
function preparePagesIsolated(filePaths) {
  return new Promise((resolve, reject) => {
    let done = false;
    let child;
    try {
      child = require('child_process').fork(WORKER, [], { serialization: 'advanced', stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    } catch (e) { reject(e); return; }
    const finish = (fn, v) => { if (done) return; done = true; clearTimeout(timer); try { child.kill(); } catch { /* đã thoát */ } fn(v); };
    const timer = setTimeout(() => finish(reject, Object.assign(new Error('Xử lý ảnh bài làm quá lâu'), { childCrash: true })), 180_000);
    child.on('message', (m) => {
      if (m && m.ok) finish(resolve, m.pages.map((p) => ({ ...p, jpeg: Buffer.from(p.jpeg) })));
      else finish(reject, Object.assign(new Error((m && m.error) || 'Lỗi xử lý ảnh'), { imageWorker: true }));
    });
    child.on('error', (e) => finish(reject, e));
    child.on('exit', (code, sig) => finish(reject, Object.assign(new Error(`Tiến trình xử lý ảnh dừng (${sig || code})`), { childCrash: true })));
    child.send({ filePaths });
  });
}

function preparePages(filePaths) {
  return withImageSlot(async () => {
    if (process.env.GRADING_IMAGE_IN_PROCESS === '1') return preparePagesRaw(filePaths);
    try {
      return await preparePagesIsolated(filePaths);
    } catch (e) {
      if (e.imageWorker) throw e; // lỗi thật của file ảnh → báo lỗi bài đó
      // Tiến trình con chết giữa chừng (SIGSEGV / quá lâu): KHÔNG làm lại trong server — cùng file đó sẽ làm sập
      // luôn server (05/12/2026 04:11). Thử lại 1 lần trong tiến trình con mới, vẫn lỗi → chỉ bài đó báo lỗi.
      if (e.childCrash) {
        console.warn('[grading-pages] tiến trình con xử lý ảnh lỗi → thử lại 1 lần:', e.message, filePaths.map((f) => path.basename(f)).join(', '));
        try { return await preparePagesIsolated(filePaths); } catch (e2) {
          if (e2.imageWorker || e2.childCrash) throw Object.assign(new Error(`Không đọc được ảnh bài làm (${e2.message})`), { imageWorker: true });
          throw e2;
        }
      }
      // Không tạo được tiến trình con (fork lỗi) → làm ngay trong server như cũ
      console.warn('[grading-pages] không chạy được tiến trình con xử lý ảnh → xử lý trong server:', e.message);
      return preparePagesRaw(filePaths);
    }
  });
}

// ── Vẽ kết quả chấm (bút đỏ giáo viên) ────────────────────────────────────────────────
const RED = '#E8001C';
const INK_CELL = 8;

// Đổi box_2d [ymin, xmin, ymax, xmax] (thang 0..1000, theo ảnh GỐC) sang tọa độ của ảnh sau khi xoay
// `deg` độ theo chiều kim đồng hồ. Box sai định dạng → trả nguyên để boxToRect tự loại.
function rotateBox(box, deg) {
  if (!deg || !Array.isArray(box) || box.length !== 4) return box;
  const [y0, x0, y1, x1] = box.map(Number);
  if (deg === 90) return [x0, 1000 - y1, x1, 1000 - y0];
  if (deg === 180) return [1000 - y1, 1000 - x1, 1000 - y0, 1000 - x0];
  if (deg === 270) return [1000 - x1, y0, 1000 - x0, y1];
  return box;
}

// Vẽ ảnh lên canvas mới đã xoay `deg` độ theo chiều kim đồng hồ.
function rotatedCanvas(img, deg) {
  const swap = deg === 90 || deg === 270;
  const W = swap ? img.height : img.width, H = swap ? img.width : img.height;
  const c = createCanvas(W, H);
  const g = c.getContext('2d');
  if (deg === 90) { g.translate(W, 0); g.rotate(Math.PI / 2); }
  else if (deg === 180) { g.translate(W, H); g.rotate(Math.PI); }
  else if (deg === 270) { g.translate(0, H); g.rotate(-Math.PI / 2); }
  g.drawImage(img, 0, 0, img.width, img.height);
  g.setTransform(1, 0, 0, 1, 0, 0);
  return c;
}

// box_2d chuẩn Gemini: [ymin, xmin, ymax, xmax] theo thang 0..1000 → pixel. Sai định dạng → null.
function boxToRect(box, W, H) {
  if (!Array.isArray(box) || box.length !== 4 || !box.every((v) => Number.isFinite(Number(v)))) return null;
  let [y0, x0, y1, x1] = box.map((v) => Math.max(0, Math.min(1000, Number(v))));
  if (y1 < y0) [y0, y1] = [y1, y0];
  if (x1 < x0) [x0, x1] = [x1, x0];
  if (y1 - y0 < 3 || x1 - x0 < 3) return null;
  return { x: (x0 / 1000) * W, y: (y0 / 1000) * H, w: ((x1 - x0) / 1000) * W, h: ((y1 - y0) / 1000) * H };
}

const fmt = (n) => String(Math.round(Number(n) * 100) / 100).replace('.', ',');
const fmt1 = (n) => {
  const v = Math.round(Number(n) * 100) / 100;
  if (!Number.isFinite(v) || Math.abs(v) < 1e-9) return '0';
  if (Number.isInteger(v)) return `${v},0`;
  return String(v).replace('.', ',');
};

function penFont(size, bold = false) {
  return `italic ${bold ? 'bold ' : ''}${Math.round(size)}px ${PEN_FONT_CSS}`;
}

function measurePen(g, raw, size, bold = false) {
  const text = txt(raw);
  g.save();
  g.font = penFont(size, bold);
  const w = Math.ceil(g.measureText(text).width) + 6;
  g.restore();
  return { text, w, h: Math.ceil(size * 1.25) };
}

function drawPenText(g, raw, x, y, size, bold = false, halo = false) {
  const text = txt(raw);
  g.save();
  g.font = penFont(size, bold);
  g.textBaseline = 'top';
  if (halo) {
    g.strokeStyle = '#fff';
    g.lineWidth = Math.max(3, Math.round(size * 0.22));
    g.lineJoin = 'round';
    g.strokeText(text, x, y);
  }
  g.fillStyle = RED;
  g.fillText(text, x, y);
  g.restore();
}

function drawCenteredPenText(g, raw, cx, cy, size, bold = false, halo = false) {
  const text = txt(raw);
  g.save();
  g.font = penFont(size, bold);
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  if (halo) {
    g.strokeStyle = '#fff';
    g.lineWidth = Math.max(3, Math.round(size * 0.22));
    g.lineJoin = 'round';
    g.strokeText(text, cx, cy);
  }
  g.fillStyle = RED;
  g.fillText(text, cx, cy);
  g.restore();
}

function setPenStroke(g, lw) {
  g.strokeStyle = RED;
  g.lineWidth = lw;
  g.lineCap = 'round';
  g.lineJoin = 'round';
}

// Gạch ngang qua đáp án sai (objective)
function drawStrike(g, r, lw) {
  g.save();
  setPenStroke(g, lw);
  g.beginPath();
  g.moveTo(r.x - 2, r.y + r.h * 0.56);
  g.quadraticCurveTo(r.x + r.w * 0.5, r.y + r.h * 0.44, r.x + r.w + 2, r.y + r.h * 0.46);
  g.stroke();
  g.restore();
}

// Gạch chéo qua vùng bỏ trống (missing)
function drawSlash(g, r, lw, topLeftToBottomRight = false) {
  g.save();
  setPenStroke(g, lw);
  g.beginPath();
  if (topLeftToBottomRight) {
    g.moveTo(r.x + r.w * 0.04, r.y + r.h * 0.12);
    g.lineTo(r.x + r.w * 0.96, r.y + r.h * 0.92);
  } else {
    g.moveTo(r.x + r.w * 0.08, r.y + r.h * 0.92);
    g.lineTo(r.x + r.w * 0.92, r.y + r.h * 0.08);
  }
  g.stroke();
  g.restore();
}

// Gạch chân lượn sóng đỏ ngay dưới chỗ sai (essay error)
function drawWavyUnderline(g, r, lw, s) {
  g.save();
  setPenStroke(g, Math.max(1.8, lw * 0.72));
  const y = r.y + r.h + Math.max(2, lw * 0.5);
  const amp = Math.max(2, s * 0.12);
  const period = Math.max(10, s * 0.5);
  const step = 2;
  g.beginPath();
  for (let x = r.x; x <= r.x + r.w; x += step) {
    const py = y + Math.sin(((x - r.x) / period) * Math.PI * 2) * amp;
    if (x === r.x) g.moveTo(x, py);
    else g.lineTo(x, py);
  }
  g.stroke();
  g.restore();
}

// Khoanh elip đỏ (điểm tổng & điểm từng bài)
function drawEllipse(g, cx, cy, rx, ry, lw) {
  g.save();
  setPenStroke(g, lw);
  g.beginPath();
  g.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
  g.stroke();
  g.restore();
}

function formatMissingGroup(groupName, list) {
  if (!list || list.length === 0) return '';
  if (list.length === 1) {
    const sh = String(list[0].short || '').trim();
    const same = !sh || sh.toUpperCase() === groupName.toUpperCase() || groupName.toUpperCase().endsWith(sh.toUpperCase());
    const label = same ? groupName : `${groupName} (${sh})`;
    return `${label} bỏ trống: 0`;
  }
  const shorts = list.map((it) => String(it.short || '').trim()).filter(Boolean);
  const label = shorts.length ? `${groupName} (${shorts.join(', ')})` : groupName;
  return `${label} bỏ trống: 0`;
}

function formatMissingSummary(missingItems) {
  if (!missingItems || missingItems.length === 0) return '';
  const groups = [];
  for (const it of missingItems) {
    const gName = inferGroup(it);
    const prev = groups[groups.length - 1];
    if (prev && prev.group === gName) prev.items.push(it);
    else groups.push({ group: gName, items: [it] });
  }
  return groups.map((gr) => formatMissingGroup(gr.group, gr.items)).join('; ');
}

function wrapText(g, raw, size, maxW, bold = false) {
  const words = txt(raw).split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  g.save();
  g.font = penFont(size, bold);
  const lines = [];
  let cur = words[0];
  for (let i = 1; i < words.length; i++) {
    const next = `${cur} ${words[i]}`;
    if (g.measureText(next).width <= maxW) cur = next;
    else { lines.push(cur); cur = words[i]; }
  }
  lines.push(cur);
  g.restore();
  return lines;
}

// Dựng bản đồ mực lưới ô ~8px: độ sáng < 150 = có mực, ô có > 4% điểm mực = ô bận
function buildInkMap(g, W, H) {
  const cols = Math.ceil(W / INK_CELL);
  const rows = Math.ceil(H / INK_CELL);
  const data = g.getImageData(0, 0, W, H).data;
  const busy = new Uint8Array(cols * rows);
  for (let cy = 0; cy < rows; cy++) {
    const y0 = cy * INK_CELL;
    const y1 = Math.min(H, y0 + INK_CELL);
    for (let cx = 0; cx < cols; cx++) {
      const x0 = cx * INK_CELL;
      const x1 = Math.min(W, x0 + INK_CELL);
      const total = (x1 - x0) * (y1 - y0);
      let ink = 0;
      for (let py = y0; py < y1; py++) {
        let idx = (py * W + x0) * 4;
        for (let px = x0; px < x1; px++, idx += 4) {
          const lum = (data[idx] * 77 + data[idx + 1] * 150 + data[idx + 2] * 29) >> 8;
          if (lum < 150) ink += 1;
        }
      }
      if (ink > total * 0.04) busy[cy * cols + cx] = 1;
    }
  }
  const stride = cols + 1;
  const pref = new Int32Array((rows + 1) * stride);
  for (let cy = 0; cy < rows; cy++) {
    let rowSum = 0;
    const bOff = cy * cols;
    const pPrev = cy * stride;
    const pCur = (cy + 1) * stride;
    for (let cx = 0; cx < cols; cx++) {
      rowSum += busy[bOff + cx];
      pref[pCur + cx + 1] = pref[pPrev + cx + 1] + rowSum;
    }
  }
  const isInkFree = (x, y, w, h) => {
    const c0 = Math.max(0, Math.floor(x / INK_CELL));
    const r0 = Math.max(0, Math.floor(y / INK_CELL));
    const c1 = Math.min(cols, Math.ceil((x + w) / INK_CELL));
    const r1 = Math.min(rows, Math.ceil((y + h) / INK_CELL));
    if (c1 <= c0 || r1 <= r0) return true;
    return (pref[r1 * stride + c1] - pref[r0 * stride + c1] - pref[r1 * stride + c0] + pref[r0 * stride + c0]) === 0;
  };
  return { cols, rows, busy, isInkFree };
}

function overlapsPlaced(x, y, w, h, placed, gap = 4) {
  for (const p of placed) {
    if (x < p.x + p.w + gap && x + w + gap > p.x && y < p.y + p.h + gap && y + h + gap > p.y) return true;
  }
  return false;
}

// Tìm hình chữ nhật w×h không đè mực và không chồng placed, gần (preferX, preferY) nhất:
// thử phải cùng dòng trước, rồi trái, rồi lên/xuống dần. Trả về { x, y, clean }.
// Khi có maxR: chỉ tìm trong bán kính maxR; hết chỗ sạch thì chọn chỗ gần nhất trong bán kính không chồng nhãn khác (clean=false).
function findSpot(inkMap, W, H, w, h, preferX, preferY, placed, maxR) {
  const pad = 4;
  const px = Math.max(pad, Math.min(W - w - pad, preferX));
  const py = Math.max(pad, Math.min(H - h - pad, preferY));
  const inBounds = (x, y) => x >= pad && y >= pad && x + w <= W - pad && y + h <= H - pad;
  const ok = (x, y) => inBounds(x, y) && inkMap.isInkFree(x, y, w, h) && !overlapsPlaced(x, y, w, h, placed);
  if (ok(px, py)) return { x: px, y: py, clean: true };

  const step = INK_CELL;
  const bounded = maxR != null;
  const radius = bounded ? Math.max(0, Number(maxR) || 0) : Math.round(H * 0.25);
  // Cùng dòng: phải trước, rồi trái
  for (let dx = step; dx <= radius; dx += step) {
    if (ok(px + dx, py)) return { x: px + dx, y: py, clean: true };
  }
  for (let dx = step; dx <= radius; dx += step) {
    if (ok(px - dx, py)) return { x: px - dx, y: py, clean: true };
  }
  // Mở rộng lên/xuống dần
  for (let dy = step; dy <= radius; dy += step) {
    const maxDx = Math.floor(Math.sqrt(radius * radius - dy * dy));
    for (const sy of [dy, -dy]) {
      const y = py + sy;
      if (y < pad || y + h > H - pad) continue;
      if (ok(px, y)) return { x: px, y, clean: true };
      for (let dx = step; dx <= maxDx; dx += step) {
        if (ok(px + dx, y)) return { x: px + dx, y, clean: true };
        if (ok(px - dx, y)) return { x: px - dx, y, clean: true };
      }
    }
  }
  if (bounded) {
    // Hết chỗ sạch trong bán kính → chọn chỗ gần nhất trong bán kính không chồng nhãn đã đặt (cho phép đè mực)
    if (inBounds(px, py) && !overlapsPlaced(px, py, w, h, placed)) return { x: px, y: py, clean: false };
    let bestNoInk = null;
    const tryCand = (x, y, d) => {
      if (bestNoInk && d >= bestNoInk.d) return;
      if (inBounds(x, y) && !overlapsPlaced(x, y, w, h, placed)) bestNoInk = { x, y, d };
    };
    for (let dy = 0; dy <= radius; dy += step) {
      const maxDx = Math.floor(Math.sqrt(radius * radius - dy * dy));
      const ys = dy === 0 ? [py] : [py + dy, py - dy];
      for (const y of ys) {
        if (y < pad || y + h > H - pad) continue;
        tryCand(px, y, dy * dy);
        for (let dx = step; dx <= maxDx; dx += step) {
          const d = dx * dx + dy * dy;
          tryCand(px + dx, y, d);
          tryCand(px - dx, y, d);
        }
      }
    }
    if (bestNoInk) return { x: bestNoInk.x, y: bestNoInk.y, clean: false };
    // Quanh đó đã kín nhãn → nới bán kính 1 lần; vẫn kín → báo overlap để nơi gọi tự quyết (bỏ nhãn phụ thay vì đè)
    if (radius > 0 && radius < H * 0.17) return findSpot(inkMap, W, H, w, h, preferX, preferY, placed, H * 0.175);
    return { x: px, y: py, clean: false, overlap: true };
  }
  // Quanh chỗ muốn đặt đã kín (cuối trang chật) → tìm chỗ trống GẦN NHẤT trên cả trang, thay vì đặt đè lên các nhãn
  // đã vẽ (chữ chấm bị dính chồng vào nhau). Không có chỗ nào sạch mực → ít nhất không chồng nhãn khác.
  const coarse = step * 3;
  let best = null;
  let bestNoInk = null;
  for (let y = pad; y + h <= H - pad; y += coarse) {
    for (let x = pad; x + w <= W - pad; x += coarse) {
      if (overlapsPlaced(x, y, w, h, placed)) continue;
      const d = (x - px) ** 2 + (y - py) ** 2;
      if (inkMap.isInkFree(x, y, w, h)) { if (!best || d < best.d) best = { x, y, d }; }
      else if (!bestNoInk || d < bestNoInk.d) bestNoInk = { x, y, d };
    }
  }
  if (best) return { x: best.x, y: best.y, clean: true };
  if (bestNoInk) return { x: bestNoInk.x, y: bestNoInk.y, clean: false };
  return { x: px, y: py, clean: false };
}

// Kiểm tra box_2d (thang 0..1000) của câu khách quan có dùng để gạch/ghi tại chỗ được không:
// loại box không hợp lệ, cao > 60 hoặc rộng > 400, hoặc tâm nằm trong box của ý tự luận cùng trang.
function objectiveBoxUsable(it, items) {
  const r = it ? boxToRect(it.box_2d, 1000, 1000) : null;
  if (!r) return false;
  if (r.h > 60 || r.w > 400) return false;
  const cx = r.x + r.w / 2;
  const cy = r.y + r.h / 2;
  if (Array.isArray(items)) {
    for (const other of items) {
      if (!other || other === it) continue;
      if (other.kind !== 'essay' || other.status === 'missing') continue;
      if (other.page !== it.page) continue;
      const or = boxToRect(other.box_2d, 1000, 1000);
      if (or && cx >= or.x && cx <= or.x + or.w && cy >= or.y && cy <= or.y + or.h) return false;
    }
  }
  return true;
}

function inferGroup(it) {
  const g = String(it && it.group || '').trim();
  // "TL"/"Tự luận" là tên phần chứ không phải tên bài → suy tên bài từ short ("4a" → "B4")
  if (g && !/^(tl|tự\s*luận|tu\s*luan)$/i.test(g)) return g;
  const s = String(it && it.short || '').trim();
  const mObj = s.match(/^(TN|ĐS|DS|TLN)/i);
  if (mObj) return mObj[1].toUpperCase();
  const mRoman = s.match(/^([IVX]+)[.\s]/i);
  if (mRoman) return `B${mRoman[1].toUpperCase()}`;
  const mNum = s.match(/(\d+)/);
  if (mNum) return `B${mNum[1]}`;
  return s.slice(0, 6) || 'B1';
}

// Gộp các ý tự luận missing liền nhau cùng group trên cùng trang có box_2d
function computeMissingRuns(items, pageIndex, rectOf) {
  const missingRuns = new Map();
  const skippedMissing = new Set();
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (it.kind === 'objective' || it.status !== 'missing' || it.page !== pageIndex) continue;
    const r0 = rectOf(it.box_2d);
    if (!r0) continue;
    if (skippedMissing.has(i)) continue;
    const gName = inferGroup(it);
    const run = [it];
    let x0 = r0.x, y0 = r0.y, x1 = r0.x + r0.w, y1 = r0.y + r0.h;
    let j = i + 1;
    while (j < items.length) {
      const nxt = items[j];
      if (nxt.kind === 'objective' || nxt.status !== 'missing' || nxt.page !== pageIndex) break;
      if (inferGroup(nxt) !== gName) break;
      const rn = rectOf(nxt.box_2d);
      if (!rn) break;
      run.push(nxt);
      skippedMissing.add(j);
      x0 = Math.min(x0, rn.x);
      y0 = Math.min(y0, rn.y);
      x1 = Math.max(x1, rn.x + rn.w);
      y1 = Math.max(y1, rn.y + rn.h);
      j += 1;
    }
    missingRuns.set(i, { group: gName, list: run, rect: { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } });
  }
  return { missingRuns, skippedMissing };
}

// Tìm dải trống lớn nhất phía dưới trang (không đè mực học sinh và các nhãn đã đặt)
function findBottomFreeBand(inkMap, placed, W, H, marginX) {
  const startRow = Math.floor((H * 0.35) / INK_CELL);
  const x0 = marginX;
  const bw = W - marginX * 2;
  let bestY = H, bestH = 0;
  let runStart = -1;
  for (let ry = startRow; ry < inkMap.rows; ry++) {
    const y = ry * INK_CELL;
    const h = Math.min(INK_CELL, H - y);
    const free = inkMap.isInkFree(x0, y, bw, h) && !overlapsPlaced(x0, y, bw, h, placed, 6);
    if (free) {
      if (runStart < 0) runStart = y;
    } else if (runStart >= 0) {
      const rh = y - runStart;
      if (rh > bestH) { bestY = runStart; bestH = rh; }
      runStart = -1;
    }
  }
  if (runStart >= 0) {
    const rh = H - 8 - runStart;
    if (rh > bestH) { bestY = runStart; bestH = rh; }
  }
  return { y: bestY, h: bestH };
}

// pages: kết quả preparePages. final: { page_order, page_rotation, items[], teacher_comment, illegible_pages... }.
// page_rotation[i] = số độ xoay (theo chiều kim đồng hồ) để trang gốc i+1 đứng thẳng — ảnh chụp ngang/lộn ngược
// mà không có EXIF được xoay lại ở đây; tọa độ AI trả (theo ảnh gốc) được đổi theo.
// opts: { prefix, score, maxScore, header? }. Trả về [{ name, page (chỉ số trang gốc), file, filePage, rotate? }].
async function renderGradedPages(pages, final, opts = {}) {
  if (!pages || pages.length === 0) return [];
  fs.mkdirSync(GRADED_DIR, { recursive: true });
  const order = Array.isArray(final.page_order) ? final.page_order : pages.map((p) => p.index);
  const orderedPages = order.map((idx) => pages.find((p) => p.index === idx)).filter(Boolean);
  if (orderedPages.length === 0) return [];

  const items = final.items || [];
  const header = opts.header || null;
  const total = header && header.total != null ? Number(header.total) : (opts.score != null ? Number(opts.score) : null);
  const totalMax = header && header.totalMax != null ? Number(header.totalMax) : (opts.maxScore != null ? Number(opts.maxScore) : null);
  const autoParts = (header && Array.isArray(header.autoParts)) ? header.autoParts : [];
  const illegiblePages = new Set(Array.isArray(final.illegible_pages) ? final.illegible_pages : []);

  // Gom nhóm theo bài (group) để tính điểm từng bài + dòng chi tiết đầu bài
  const groupOrder = [];
  const groupMap = new Map();
  for (const it of items) {
    const gName = inferGroup(it);
    if (!groupMap.has(gName)) {
      const entry = { name: gName, points: 0, max: 0, hasIllegible: false, lastItem: null };
      groupMap.set(gName, entry);
      groupOrder.push(entry);
    }
    const gr = groupMap.get(gName);
    gr.points += Number(it.points) || 0;
    gr.max += Number(it.max_points) || 0;
    if (it.illegible) gr.hasIllegible = true;
    if (it.page && boxToRect(it.box_2d, 1000, 1000)) {
      gr.lastItem = it;
    }
  }

  // CỘNG HAI LẦN: kiểm tra tổng theo group và tổng theo từng ý
  const autoSum = autoParts.reduce((a, p) => a + (Number(p.points) || 0), 0);
  const sumByGroups = autoSum + groupOrder.reduce((a, gr) => a + gr.points, 0);
  const sumByItems = autoSum + items.reduce((a, it) => a + (Number(it.points) || 0), 0);
  if (Math.abs(sumByGroups - sumByItems) > 0.001) {
    console.warn(`[grading-pages] lệch tổng: theo group=${sumByGroups}, theo từng ý=${sumByItems}`);
  }

  // Dòng chi tiết (autoParts trước, rồi group) + dòng bỏ trống không vẽ tại chỗ + đáp án khách quan + lời phê
  const detailParts = [
    ...autoParts.map((p) => ({ label: p.label, points: p.points })),
    ...groupOrder.map((gr) => ({ label: gr.name, points: gr.points })),
  ];
  let detailStr = '';
  if (detailParts.length > 0) {
    const prefix = detailParts.map((p) => `${p.label}: ${fmt1(p.points)}`).join(' + ');
    const hasConvertedFlag = !!(header && typeof header.converted === 'boolean');
    if (hasConvertedFlag && header.converted) {
      const rawMax = header.rawMax != null ? Number(header.rawMax) : null;
      const rawPart = rawMax != null ? `${fmt1(sumByGroups)}/${fmt(rawMax)}` : fmt1(sumByGroups);
      detailStr = `${prefix} = ${rawPart}`;
      if (total != null) {
        detailStr += totalMax != null ? ` → ${fmt1(total)}/${fmt(totalMax)}` : ` → ${fmt1(total)}`;
      }
    } else {
      detailStr = `${prefix} = ${fmt1(sumByGroups)}`;
      if (total != null && Math.abs(sumByGroups - total) > 0.001) {
        detailStr += totalMax != null ? ` → ${fmt1(total)}/${fmt(totalMax)}` : ` → ${fmt1(total)}`;
      }
    }
  }

  // Câu khách quan sai/một phần/bỏ trống không vẽ tại chỗ → gom vào 1 dòng "Đáp án đúng: ..."
  const orderedPageSet = new Set(orderedPages.map((p) => p.index));
  const objSummaryParts = [];
  for (const it of items) {
    if (it.kind !== 'objective') continue;
    if (it.illegible || it.status === 'correct') continue;
    const canDrawInPlace = (it.status === 'wrong' || it.status === 'partial')
      && it.page && orderedPageSet.has(it.page) && objectiveBoxUsable(it, items);
    if (canDrawInPlace) continue;
    const ans = String(it.correct_answer || '').trim();
    if (!ans) continue;
    const label = String(it.short || '').trim() || inferGroup(it);
    objSummaryParts.push(`${label}: ${ans}`);
  }
  const objAnsStr = objSummaryParts.length ? `Đáp án đúng: ${objSummaryParts.join('; ')}` : '';

  // Tính inkMap trước cho các trang có ý tự luận missing kèm box_2d: chỉ gạch tại chỗ khi vùng gộp sạch mực,
  // ngược lại đưa vào missNoBoxStr để in cùng khối chi tiết ở trang đầu (giải phóng canvas tạm ngay).
  const pageInkCache = new Map();
  const inPlaceMissingByPage = new Map();
  const drawnMissingItems = new Set();
  for (const page of orderedPages) {
    const hasEssayMissingBox = items.some(
      (it) => it.kind !== 'objective' && it.status === 'missing' && it.page === page.index && boxToRect(it.box_2d, 1000, 1000),
    );
    if (!hasEssayMissingBox) continue;
    const img = await loadImage(page.jpeg);
    const rot = Array.isArray(final.page_rotation) ? Number(final.page_rotation[page.index - 1]) || 0 : 0;
    const tmp = rotatedCanvas(img, rot);
    const W = tmp.width, H = tmp.height;
    const inkMap = buildInkMap(tmp.getContext('2d'), W, H);
    tmp.width = 1; tmp.height = 1;
    pageInkCache.set(page.index, inkMap);
    const rectOf = (box) => boxToRect(rotateBox(box, rot), W, H);
    const { missingRuns } = computeMissingRuns(items, page.index, rectOf);
    const okRuns = new Map();
    for (const [startIdx, run] of missingRuns.entries()) {
      const mr = run.rect;
      if (inkMap.isInkFree(mr.x, mr.y, mr.w, mr.h)) {
        okRuns.set(startIdx, run);
        for (const it of run.list) drawnMissingItems.add(it);
      }
    }
    inPlaceMissingByPage.set(page.index, okRuns);
  }
  const missingNoBox = items.filter((it) => it.kind !== 'objective' && it.status === 'missing' && !drawnMissingItems.has(it));
  const missNoBoxStr = formatMissingSummary(missingNoBox);
  const rawComment = String(final.teacher_comment || '').trim() || String(final.feedback || '').trim().slice(0, 160);
  const commentStr = rawComment ? (/^lời phê\s*:/i.test(rawComment) ? rawComment : `Lời phê: ${rawComment}`) : '';

  const hb = final.header_boxes && typeof final.header_boxes === 'object' ? final.header_boxes : null;
  const hasHeaderBoxes = !!(hb && hb.page && orderedPages.some((p) => p.index === hb.page) && boxToRect(hb.score_box, 1000, 1000));
  let commentRendered = false;

  const out = [];
  let errNo = 0;
  for (let k = 0; k < orderedPages.length; k++) {
    const page = orderedPages[k];
    const img = await loadImage(page.jpeg);
    const rot = Array.isArray(final.page_rotation) ? Number(final.page_rotation[page.index - 1]) || 0 : 0;
    let c = rotatedCanvas(img, rot);
    const W = c.width, H = c.height;
    let g = c.getContext('2d');
    const rectOf = (box) => boxToRect(rotateBox(box, rot), W, H);
    const s = Math.max(26, Math.round(Math.min(W, H) * 0.035));
    const lw = Math.max(2, s * 0.09);
    // Cỡ chữ ghi điểm ~ chiều cao 1 dòng kẻ (≈ 2,2–2,6% chiều cao trang)
    const fsScore = Math.max(18, Math.round(H * 0.023));
    const localR = Math.round(H * 0.07);

    // Dựng (hoặc tái dùng) bản đồ mực trước khi vẽ bút đỏ
    const inkMap = pageInkCache.get(page.index) || buildInkMap(g, W, H);
    pageInkCache.delete(page.index);
    const placed = [];
    let pendingDetailFooter = null;
    let placeDetailBlock = null;

    const placeText = (raw, size, preferX, preferY, bold = false, maxR) => {
      const m = measurePen(g, raw, size, bold);
      const pos = findSpot(inkMap, W, H, m.w, m.h, preferX, preferY, placed, maxR);
      placed.push({ x: pos.x, y: pos.y, w: m.w, h: m.h });
      drawPenText(g, raw, pos.x, pos.y, size, bold, !pos.clean);
      return { ...pos, w: m.w, h: m.h };
    };

    // ── Điểm tổng + nhận xét trong ô in sẵn (header_boxes) ──
    if (hasHeaderBoxes && page.index === hb.page && total != null) {
      const sr = rectOf(hb.score_box);
      if (sr) {
        const scoreText = fmt1(total);
        let scoreSize = Math.max(24, Math.round(sr.h * 0.60));
        while (scoreSize > 20 && measurePen(g, scoreText, scoreSize, true).w > sr.w * 0.86) {
          scoreSize -= 2;
        }
        const sm = measurePen(g, scoreText, scoreSize, true);
        const cx = sr.x + sr.w / 2;
        const cy = sr.y + sr.h * 0.52;
        const rx = Math.max(sm.w * 0.62, sr.w * 0.48);
        const ry = Math.max(sm.h * 0.62, sr.h * 0.52);
        drawEllipse(g, cx, cy, rx, ry, Math.max(3.5, lw * 1.15));
        drawCenteredPenText(g, scoreText, cx, cy, scoreSize, true);
        placed.push({ x: cx - rx, y: cy - ry, w: rx * 2, h: ry * 2 });

        const cr = hb.comment_box ? rectOf(hb.comment_box) : null;
        if (cr) {
          const padX = Math.max(10, Math.round(cr.w * 0.025));
          const padY = Math.max(8, Math.round(cr.h * 0.05));
          const availW = Math.max(40, cr.w - padX * 2);
          const availH = Math.max(24, cr.h - padY * 2);
          let boxFs = Math.max(14, Math.round(fsScore * 0.82));
          let blocks = [];
          while (boxFs >= 11) {
            const lh = Math.ceil(boxFs * 1.32);
            const b = [];
            if (detailStr) b.push({ lines: wrapText(g, detailStr, boxFs, availW), gap: Math.round(boxFs * 0.35) });
            if (missNoBoxStr) b.push({ lines: wrapText(g, missNoBoxStr, boxFs, availW), gap: Math.round(boxFs * 0.25) });
            if (objAnsStr) b.push({ lines: wrapText(g, objAnsStr, boxFs, availW), gap: Math.round(boxFs * 0.25) });
            if (commentStr) b.push({ lines: wrapText(g, commentStr, boxFs, availW), gap: 0 });
            const totalH = b.reduce((acc, blk, idx) => acc + blk.lines.length * lh + (idx < b.length - 1 ? blk.gap : 0), 0);
            blocks = b;
            if (totalH <= availH) break;
            boxFs -= 1;
          }
          const lh = Math.ceil(boxFs * 1.32);
          let curY = cr.y + padY;
          for (let bi = 0; bi < blocks.length; bi++) {
            for (const ln of blocks[bi].lines) {
              if (curY + boxFs > cr.y + cr.h - 2) break;
              drawPenText(g, ln, cr.x + padX, curY, boxFs, false);
              curY += lh;
            }
            curY += blocks[bi].gap;
          }
          placed.push({ x: cr.x, y: cr.y, w: cr.w, h: cr.h });
          if (commentStr) commentRendered = true;
        } else {
          // comment_box null → dòng chi tiết + lời phê ngay dưới score_box ở chỗ trống
          const boxFs = Math.max(16, Math.round(fsScore * 0.8));
          const maxW = Math.min(W - sr.x - 24, Math.max(360, W * 0.65));
          let curY = Math.max(sr.y + sr.h, cy + ry) + 12;
          for (const raw of [detailStr, missNoBoxStr, objAnsStr, commentStr].filter(Boolean)) {
            for (const ln of wrapText(g, raw, boxFs, maxW)) {
              const pos = placeText(ln, boxFs, sr.x, curY, false);
              curY = Math.max(curY + pos.h + 6, pos.y + pos.h + 6);
            }
          }
          if (commentStr) commentRendered = true;
        }
      }
    } else if (!hasHeaderBoxes && k === 0 && total != null) {
      // ── Không có header_boxes: điểm tổng khoanh góc trên phải trang đầu + dòng chi tiết ──
      const scoreSize = Math.round(s * 1.9);
      const scoreText = fmt1(total);
      const sm = measurePen(g, scoreText, scoreSize, true);
      const rx = Math.max(sm.w * 0.68, scoreSize * 0.85);
      const ry = Math.max(sm.h * 0.68, scoreSize * 0.72);
      const circW = Math.ceil(rx * 2 + lw * 4);
      const circH = Math.ceil(ry * 2 + lw * 4);
      const circPos = findSpot(inkMap, W, H, circW, circH, W - circW - 24, 16, placed);
      placed.push({ x: circPos.x, y: circPos.y, w: circW, h: circH });
      const cx = circPos.x + circW / 2;
      const cy = circPos.y + circH / 2;
      drawEllipse(g, cx, cy, rx, ry, Math.max(3, lw * 1.15));
      drawCenteredPenText(g, scoreText, cx, cy, scoreSize, true, !circPos.clean);

      const detailSize = Math.max(16, Math.round(fsScore * 0.8));
      const detailMaxW = Math.min(W * 0.48, Math.max(360, W - 40));
      // Đặt CẢ KHỐI dòng chi tiết làm 1; không có chỗ sạch trên trang → nối dải trắng ở cuối trang này.
      // Đặt SAU nhãn từng ý / từng bài: đặt trước thì khối chiếm lề phải, đẩy nhãn điểm sang dòng của ý khác.
      const detailRawList = [detailStr, missNoBoxStr, objAnsStr].filter(Boolean);
      const lines = detailRawList.flatMap((raw) => wrapText(g, raw, detailSize, detailMaxW));
      if (lines.length) placeDetailBlock = () => {
        const ms = lines.map((ln) => measurePen(g, ln, detailSize));
        const gap = 8;
        const blockW = Math.min(W - 8, Math.max(...ms.map((m) => m.w)));
        const blockH = ms.reduce((a, m) => a + m.h, 0) + gap * (lines.length - 1);
        const pos = findSpot(inkMap, W, H, blockW, blockH, W - blockW - 20, circPos.y + circH + 10, placed);
        if (pos.clean) {
          placed.push({ x: pos.x, y: pos.y, w: blockW, h: blockH });
          let y = pos.y;
          lines.forEach((ln, i) => {
            drawPenText(g, ln, pos.x + blockW - ms[i].w, y, detailSize, false);
            y += ms[i].h + gap;
          });
        } else {
          pendingDetailFooter = { rawList: detailRawList, size: detailSize };
        }
      };
    }

    // Trang không đọc được → "?" to ở góc trên phải
    if (illegiblePages.has(page.index)) {
      const qSize = Math.round(s * 2.0);
      const qm = measurePen(g, '?', qSize, true);
      placeText('?', qSize, W - qm.w - 24, 24, true);
    }

    // ── Vẽ từng lỗi và từng ý trên trang ──
    const okMissingRuns = inPlaceMissingByPage.get(page.index);

    for (let idx = 0; idx < items.length; idx++) {
      const it = items[idx];
      const isObj = it.kind === 'objective';

      // Lỗi chi tiết của ý tự luận: gạch chân lượn sóng đỏ + ghi "→ {fix}" bên phải cùng dòng hoặc dòng trống ngay dưới
      if (!isObj) {
        for (const er of it.errors || []) {
          if (er.page !== page.index) continue;
          const r = rectOf(er.box_2d);
          if (!r) continue;
          errNo += 1;
          er.mark_no = errNo;
          drawWavyUnderline(g, r, lw, s);
          // AI đôi khi tự ghi sẵn "→" ở đầu → bỏ đi, không thì in thành "→ → −4·1"
          const fixRaw = (String(er.fix || '').trim() || String(er.note || '').trim().slice(0, 30)).replace(/^(?:(?:→|->|=>)\s*)+/, '');
          if (fixRaw) {
            const fixText = `→ ${fixRaw}`;
            const fixSize = Math.max(16, Math.round(fsScore * 0.85));
            const fm = measurePen(g, fixText, fixSize);
            const sameLineY = Math.max(4, Math.min(H - fm.h - 4, r.y + (r.h - fm.h) / 2));
            let foundRight = null;
            const maxRightX = Math.min(W - 12 - fm.w, r.x + r.w + 10 + localR);
            for (let x = r.x + r.w + 10; x <= maxRightX; x += INK_CELL) {
              if (inkMap.isInkFree(x, sameLineY, fm.w, fm.h) && !overlapsPlaced(x, sameLineY, fm.w, fm.h, placed)) {
                foundRight = { x, y: sameLineY };
                break;
              }
            }
            if (foundRight) {
              placed.push({ x: foundRight.x, y: foundRight.y, w: fm.w, h: fm.h });
              drawPenText(g, fixText, foundRight.x, foundRight.y, fixSize, false);
            } else {
              placeText(fixText, fixSize, r.x, r.y + r.h + Math.max(8, s * 0.28), false, localR);
            }
          }
        }
      }

      if (it.page !== page.index) continue;
      const r = rectOf(it.box_2d);
      if (!r) continue;

      if (isObj) {
        // Ý objective: đúng → bỏ qua; sai/một phần + box hợp lệ → gạch ngang + đáp án; missing không gạch chéo
        if (it.illegible) {
          const qSize = Math.max(20, Math.round(Math.min(s * 1.1, Math.max(20, r.h * 1.05))));
          placeText('?', qSize, r.x + r.w + 6, r.y + (r.h - qSize * 1.25) / 2, true, localR);
        } else if ((it.status === 'wrong' || it.status === 'partial') && objectiveBoxUsable(it, items)) {
          // Đúng một phần (vd Đúng/Sai được 3/4 ý) → không gạch cả dòng, chỉ ghi đáp án + điểm
          const isPartial = it.status === 'partial';
          if (!isPartial) drawStrike(g, r, lw);
          const key = String(it.correct_answer || '').trim();
          const ans = isPartial ? `${key ? `${key} ` : ''}(${fmt1(it.points)}/${fmt(it.max_points)})` : key;
          if (ans) {
            const ansSize = Math.max(16, Math.min(fsScore, Math.round(r.h * 0.85)));
            const am = measurePen(g, ans, ansSize, true);
            placeText(ans, ansSize, r.x + r.w + 6, r.y + (r.h - am.h) / 2, true, localR);
          }
        }
      } else {
        // Ý tự luận (essay)
        if (it.status === 'missing') {
          const run = okMissingRuns && okMissingRuns.get(idx);
          if (!run) continue;
          const mr = run.rect;
          const label = formatMissingGroup(run.group, run.list);
          drawSlash(g, mr, Math.max(1.2, s * 0.04), true);
          const mSize = Math.max(16, Math.round(fsScore * 0.85));
          placeText(label, mSize, mr.x + 8, Math.max(4, mr.y - Math.round(mSize * 0.2)), false, localR);
        } else {
          let scoreBody = '';
          let isBold = false;
          if (it.illegible) {
            scoreBody = '?';
            isBold = true;
          } else if (it.status === 'correct') {
            scoreBody = `đ ${fmt1(it.points)}`;
          } else if (it.status === 'partial') {
            scoreBody = it.max_points != null && Number(it.max_points) > 0
              ? `${fmt1(it.points)}/${fmt(it.max_points)}`
              : fmt1(it.points);
          } else {
            scoreBody = '0';
          }
          const shortName = String(it.short || '').trim();
          const scoreLabel = shortName ? `${shortName}: ${scoreBody}` : scoreBody;
          const sm = measurePen(g, scoreLabel, fsScore, isBold);
          const preferX = Math.min(W - sm.w - 24, Math.max(r.x + r.w + 14, Math.round(W * 0.74)));
          const preferY = Math.max(r.y, r.y + r.h - sm.h);
          placeText(scoreLabel, fsScore, preferX, preferY, isBold, localR);

          // remark: góp ý ngắn không trừ điểm, chữ nhỏ ~80% ở chỗ trống ngay dưới/bên phải dòng cuối của ý
          const rem = String(it.remark || '').trim();
          if (rem) {
            const remText = `(${rem})`;
            const remSize = Math.max(15, Math.round(fsScore * 0.8));
            const rm = measurePen(g, remText, remSize);
            const remPreferX = Math.max(20, Math.min(W - rm.w - 24, Math.round(r.x + r.w - rm.w * 0.65)));
            const remPreferY = r.y + r.h + 6;
            placeText(remText, remSize, remPreferX, remPreferY, false, localR);
          }
        }
      }
    }

    // ── Điểm từng BÀI: "B1: 2,0" trong ELIP đỏ ở BÊN PHẢI trang, ngang hàng dòng cuối của ý cuối cùng ──
    for (const gr of groupOrder) {
      if (!gr.lastItem || gr.lastItem.page !== page.index) continue;
      if (gr.lastItem.kind === 'objective' && !objectiveBoxUsable(gr.lastItem, items)) continue;
      const r = rectOf(gr.lastItem.box_2d);
      if (!r) continue;
      const gText = `${gr.name}: ${gr.hasIllegible ? '?' : fmt1(gr.points)}`;
      const gSize = fsScore;
      const gm = measurePen(g, gText, gSize, false);
      const rx = Math.max(gm.w * 0.62, gSize * 0.95);
      const ry = Math.max(gm.h * 0.64, gSize * 0.66);
      const cw = Math.ceil(rx * 2 + lw * 3);
      const ch = Math.ceil(ry * 2 + lw * 3);
      const preferX = Math.max(8, W - cw - Math.round(W * 0.06));
      const preferY = Math.max(4, r.y + r.h - ch);
      const pos = findSpot(inkMap, W, H, cw, ch, preferX, preferY, placed, localR);
      if (pos.overlap) continue; // hết chỗ → thôi, điểm bài đã có trong dòng cộng điểm
      placed.push({ x: pos.x, y: pos.y, w: cw, h: ch });
      const cx = pos.x + cw / 2;
      const cy = pos.y + ch / 2;
      drawEllipse(g, cx, cy, rx, ry, Math.max(2.2, lw * 0.85));
      drawCenteredPenText(g, gText, cx, cy, gSize, false, !pos.clean);
    }

    // Nối thêm dải trắng ở cuối canvas hiện tại (dùng cho khối chi tiết và/hoặc lời phê khi trang chật)
    const appendWhiteStrip = (extraH) => {
      const prevH = c.height;
      const c2 = createCanvas(W, prevH + extraH);
      const g2 = c2.getContext('2d');
      g2.fillStyle = '#fff';
      g2.fillRect(0, 0, W, prevH + extraH);
      g2.drawImage(c, 0, 0);
      c.width = 1; c.height = 1;
      c = c2;
      g = g2;
      return prevH;
    };

    if (placeDetailBlock) placeDetailBlock();

    // ── Khối dòng chi tiết nối cuối trang đầu nếu không có chỗ clean trên trang ──
    if (pendingDetailFooter) {
      const dSize = pendingDetailFooter.size;
      const marginX = Math.round(W * 0.08);
      const maxW = W - marginX * 2;
      const dLines = pendingDetailFooter.rawList.flatMap((raw) => wrapText(g, raw, dSize, maxW));
      const lineH = Math.ceil(dSize * 1.38);
      const padY = Math.round(dSize * 0.65);
      const needH = dLines.length * lineH + padY * 2;
      const prevH = appendWhiteStrip(needH + 16);
      const startY = prevH + 8 + padY;
      dLines.forEach((ln, idx) => {
        drawPenText(g, ln, marginX, startY + idx * lineH, dSize, false);
      });
    }

    // ── Cuối bài (trang cuối theo order): lời phê giáo viên (chỉ khi chưa ghi trong ô nhận xét) ──
    if (!commentRendered && k === orderedPages.length - 1 && commentStr) {
      const cSize = Math.max(18, Math.round(fsScore * 0.9));
      const marginX = Math.round(W * 0.08);
      const maxW = W - marginX * 2;
      const lines = wrapText(g, commentStr, cSize, maxW);
      const lineH = Math.ceil(cSize * 1.4);
      const padY = Math.round(cSize * 0.75);
      const needH = lines.length * lineH + padY * 2;
      const band = findBottomFreeBand(inkMap, placed, W, H, marginX);

      let startY;
      if (band.h >= needH) {
        startY = band.y + Math.min(48, Math.floor((band.h - needH) / 2)) + padY;
      } else {
        const prevH = appendWhiteStrip(needH + 24);
        startY = prevH + 12 + padY;
      }
      lines.forEach((ln, idx) => {
        drawPenText(g, ln, marginX, startY + idx * lineH, cSize, false);
      });
    }

    const name = `${opts.prefix || 'graded'}_${k + 1}.jpg`;
    fs.writeFileSync(path.join(GRADED_DIR, name), c.toBuffer('image/jpeg', 85));
    c.width = 1; c.height = 1;
    out.push({ name, page: page.index, file: page.file, filePage: page.filePage, ...(rot ? { rotate: rot } : {}) });
  }
  return out;
}

// Đo HƯỚNG DÒNG CHỮ của 1 trang (không gọi AI): dòng chữ + dòng kẻ vở tạo các dải mực song song → hình chiếu số
// điểm mực theo HÀNG dao động mạnh khi dòng nằm ngang, theo CỘT khi dòng nằm dọc. Dùng để bắt trang CHỤP NGANG
// TRONG KHUNG DỌC (khung ảnh đứng nhưng vở xoay 90°) mà AI chấm vẫn trả 0° — khung ảnh không cho biết gì.
// Trả về 'horizontal' | 'vertical' | null (không rõ).
async function textLineDirection(page, { maxEdge = 480, ratio = 1.35 } = {}) {
  const img = await loadImage(page.jpeg);
  const k = Math.min(1, maxEdge / Math.max(img.width, img.height));
  const W = Math.max(8, Math.round(img.width * k)), H = Math.max(8, Math.round(img.height * k));
  const c = createCanvas(W, H);
  c.getContext('2d').drawImage(img, 0, 0, W, H);
  const px = c.getContext('2d').getImageData(0, 0, W, H).data;
  c.width = 1;
  const gray = new Float32Array(W * H);
  for (let i = 0; i < W * H; i++) gray[i] = 0.299 * px[i * 4] + 0.587 * px[i * 4 + 1] + 0.114 * px[i * 4 + 2];
  // Ảnh tích phân → trung bình cục bộ (cửa sổ ~1/24 cạnh) → điểm "mực" = tối hơn nền xung quanh (chịu được bóng đổ)
  const I = new Float64Array((W + 1) * (H + 1));
  for (let y = 0; y < H; y++) {
    let row = 0;
    for (let x = 0; x < W; x++) { row += gray[y * W + x]; I[(y + 1) * (W + 1) + x + 1] = I[y * (W + 1) + x + 1] + row; }
  }
  const r = Math.max(4, Math.round(Math.max(W, H) / 48));
  // Bỏ viền 10% (mép vở, ngón tay, nền bàn) — chỉ đo phần giữa trang
  const x0 = Math.round(W * 0.1), x1 = Math.round(W * 0.9), y0 = Math.round(H * 0.1), y1 = Math.round(H * 0.9);
  const xs = [], ys = [];
  for (let y = y0; y < y1; y++) {
    const ya = Math.max(0, y - r), yb = Math.min(H, y + r + 1);
    for (let x = x0; x < x1; x++) {
      const xa = Math.max(0, x - r), xb = Math.min(W, x + r + 1);
      const sum = I[yb * (W + 1) + xb] - I[ya * (W + 1) + xb] - I[yb * (W + 1) + xa] + I[ya * (W + 1) + xa];
      const mean = sum / ((yb - ya) * (xb - xa));
      if (gray[y * W + x] < mean - 10) { xs.push(x); ys.push(y); }
    }
  }
  if (xs.length < (x1 - x0) * (y1 - y0) * 0.004) return null; // trang gần như trắng
  // Độ dao động của hình chiếu (làm mượt nhẹ): tổng |chênh lệch giữa 2 vị trí cách nhau 2px| / tổng mực.
  // Ảnh chụp hay nghiêng vài độ → chiếu theo vài góc nghiêng (±7°), lấy góc dao động mạnh nhất.
  const osc = (arr) => {
    const n = arr.length, sm = new Float64Array(n);
    for (let i = 0; i < n; i++) sm[i] = ((arr[i - 1] || 0) + arr[i] + (arr[i + 1] || 0)) / 3;
    let d = 0, tot = 0;
    for (let i = 0; i < n; i++) { tot += sm[i]; if (i >= 2) d += Math.abs(sm[i] - sm[i - 2]); }
    return tot > 0 ? d / tot : 0;
  };
  const SKEWS = [-0.12, -0.08, -0.04, 0, 0.04, 0.08, 0.12];
  const best = (along, across, len) => Math.max(...SKEWS.map((sk) => {
    const off = Math.ceil(Math.abs(sk) * len) + 1;
    const hist = new Float64Array(len + 2 * off);
    for (let i = 0; i < along.length; i++) {
      const b = Math.round(along[i] - sk * across[i]) + off;
      if (b >= 0 && b < hist.length) hist[b]++;
    }
    return osc(hist);
  }));
  const hRow = best(ys, xs, Math.max(W, H)); // dòng nằm ngang → chiếu theo hàng dao động mạnh
  const hCol = best(xs, ys, Math.max(W, H));
  if (hRow > hCol * ratio) return 'horizontal';
  if (hCol > hRow * ratio) return 'vertical';
  return null;
}

// Ảnh NHỎ của 1 trang sau khi xoay `deg` độ (để AI nhẹ kiểm tra chữ có đứng thẳng không) — JPEG cạnh dài ≤ maxEdge.
async function orientationPreview(page, deg, maxEdge = 768) {
  const img = await loadImage(page.jpeg);
  const c = rotatedCanvas(img, deg);
  const k = Math.min(1, maxEdge / Math.max(c.width, c.height));
  const out = createCanvas(Math.max(1, Math.round(c.width * k)), Math.max(1, Math.round(c.height * k)));
  out.getContext('2d').drawImage(c, 0, 0, out.width, out.height);
  const buf = out.toBuffer('image/jpeg', 80);
  c.width = 1; out.width = 1;
  return buf;
}

// Ảnh XEM TRƯỚC nhỏ từ file bài nộp gốc (cho AI so 2 bài nghi chép): tối đa maxPages trang, cạnh dài ≤ maxEdge.
// Ảnh JPG xoay theo EXIF; PDF lấy trang đầu. File đọc lỗi → bỏ qua. Trả mảng Buffer JPEG.
async function previewsFromFiles(filePaths, { maxPages = 2, maxEdge = 768 } = {}) {
  const out = [];
  for (const fp of filePaths || []) {
    if (out.length >= maxPages) break;
    try {
      const ext = path.extname(fp).toLowerCase();
      let c;
      if (ext === '.pdf') {
        const pgs = await renderPdfPages(fp);
        if (!pgs.length) continue;
        const first = pgs[0].canvas;
        const k = Math.min(1, maxEdge / Math.max(first.width, first.height));
        c = createCanvas(Math.max(1, Math.round(first.width * k)), Math.max(1, Math.round(first.height * k)));
        c.getContext('2d').drawImage(first, 0, 0, c.width, c.height);
        pgs.forEach((p) => { p.canvas.width = 1; p.canvas.height = 1; });
      } else {
        const buf = fs.readFileSync(fp);
        const img = await loadImage(buf);
        const orient = (ext === '.jpg' || ext === '.jpeg') ? jpegOrientation(buf) : 1;
        c = drawOriented(img, orient, maxEdge);
      }
      out.push(c.toBuffer('image/jpeg', 80));
      c.width = 1; c.height = 1;
    } catch (e) {
      console.warn('[grading-pages] không tạo được ảnh xem trước:', path.basename(fp), e.message);
    }
  }
  return out;
}

// Xóa các ảnh đã chấm cũ (danh sách tên file JSON hoặc mảng).
function removeGradedFiles(raw) {
  let list = raw;
  if (typeof raw === 'string') { try { list = JSON.parse(raw); } catch { list = null; } }
  const pages = Array.isArray(list) ? list : (list && Array.isArray(list.pages) ? list.pages : []);
  pages.forEach((p) => {
    const name = typeof p === 'string' ? p : p && p.name;
    if (!name || name.includes('/') || name.includes('\\')) return;
    const f = path.join(GRADED_DIR, name);
    if (fs.existsSync(f)) { try { fs.unlinkSync(f); } catch { /* ignore */ } }
  });
}

// Ảnh bài đã chấm gửi cho HỌC SINH: chỉ danh sách ảnh (bỏ phần đối chiếu nội bộ giữa các lần chấm AI).
function gradedPagesForStudent(raw) {
  try {
    const o = raw ? (typeof raw === 'string' ? JSON.parse(raw) : raw) : null;
    const pages = o && Array.isArray(o.pages) ? o.pages : [];
    return pages.length ? JSON.stringify({ pages }) : null;
  } catch { return null; }
}

module.exports = {
  preparePages, preparePagesRaw, renderPdfPageImages,
  // Vẽ kết quả lên ảnh cũng giải mã ảnh → cùng hàng đợi xử lý ảnh
  renderGradedPages: (...args) => withImageSlot(() => renderGradedPages(...args)),
  orientationPreview: (...args) => withImageSlot(() => orientationPreview(...args)),
  previewsFromFiles: (...args) => withImageSlot(() => previewsFromFiles(...args)),
  removeGradedFiles, gradedPagesForStudent, boxToRect, rotateBox, findSpot, objectiveBoxUsable, inferGroup, GRADED_DIR, textLineDirection };
