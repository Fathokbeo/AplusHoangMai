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

// Font cho chữ vẽ lên ảnh: ưu tiên font viết tay có dấu tiếng Việt, không có thì dùng font hệ thống + italic.
// Máy chủ không có font nào đủ dấu → tự bỏ dấu. Thêm font: đặt file .ttf vào thư mục trong biến GRADING_FONT_DIR.
const VI_FONTS = ['Arial', 'Segoe UI', 'DejaVu Sans', 'Noto Sans', 'Liberation Sans', 'Roboto', 'Open Sans', 'Ubuntu', 'Tahoma'];
const HAND_FONTS = ['Patrick Hand', 'Pangolin', 'Itim', 'Segoe Print', 'Ink Free', 'Comic Sans MS'];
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
  PEN_FONT = HAND_FONTS.find((f) => have.has(f) && hasViGlyphs(f)) || FONT;
} catch { FONT = null; PEN_FONT = null; }
const PEN_FONT_CSS = PEN_FONT ? `"${PEN_FONT}"` : 'sans-serif';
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
    pages.push({ index: pages.length + 1, file, filePage, width: canvas.width, height: canvas.height, jpeg: canvas.toBuffer('image/jpeg', 88) });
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

// Góc nghiêng nhẹ cố định theo vị trí (−3°…−1°), không dùng Math.random
function tiltAngle(x, y, maxDeg = 3) {
  const span = Math.max(0, (maxDeg - 1) * 10);
  const h = span > 0 ? Math.abs(Math.round(x * 7 + y * 13)) % (Math.round(span) + 1) : 0;
  return (-maxDeg + h * 0.1) * (Math.PI / 180);
}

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

function drawPenText(g, raw, x, y, size, bold = false, maxTiltDeg = 3) {
  const text = txt(raw);
  const angle = tiltAngle(x, y, maxTiltDeg);
  g.save();
  g.font = penFont(size, bold);
  g.fillStyle = RED;
  g.textBaseline = 'top';
  g.translate(x, y);
  g.rotate(angle);
  g.fillText(text, 0, 0);
  g.restore();
}

function drawCenteredPenText(g, raw, cx, cy, size, bold = false) {
  const text = txt(raw);
  g.save();
  g.font = penFont(size, bold);
  g.fillStyle = RED;
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.translate(cx, cy);
  g.rotate(tiltAngle(cx, cy));
  g.fillText(text, 0, 0);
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
function drawSlash(g, r, lw) {
  g.save();
  setPenStroke(g, lw);
  g.beginPath();
  g.moveTo(r.x + r.w * 0.08, r.y + r.h * 0.92);
  g.lineTo(r.x + r.w * 0.92, r.y + r.h * 0.08);
  g.stroke();
  g.restore();
}

// Gạch chân dưới chỗ sai (essay error)
function drawUnderline(g, r, lw) {
  g.save();
  setPenStroke(g, lw);
  const y = r.y + r.h + Math.max(2, lw * 0.55);
  g.beginPath();
  g.moveTo(r.x, y + 1);
  g.quadraticCurveTo(r.x + r.w * 0.5, y - 1.5, r.x + r.w, y + 0.5);
  g.stroke();
  g.restore();
}

// Khoanh tròn / elip kiểu bút tay (điểm tổng & điểm từng bài)
function drawCircle(g, cx, cy, rx, ry, lw) {
  g.save();
  setPenStroke(g, lw);
  g.translate(cx, cy);
  g.rotate(tiltAngle(cx, cy));
  g.beginPath();
  const steps = 40;
  for (let i = 0; i <= steps; i++) {
    const t = -0.3 + (i / steps) * Math.PI * 2.12;
    const wobble = 1 + 0.025 * Math.sin(t * 2 + 0.7);
    const px = Math.cos(t) * rx * wobble;
    const py = Math.sin(t) * ry * wobble;
    if (i === 0) g.moveTo(px, py);
    else g.lineTo(px, py);
  }
  g.stroke();
  g.restore();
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
// thử phải cùng dòng trước, rồi trái, rồi lên/xuống dần (bán kính tối đa ~25% chiều cao trang).
function findSpot(inkMap, W, H, w, h, preferX, preferY, placed) {
  const pad = 4;
  const px = Math.max(pad, Math.min(W - w - pad, preferX));
  const py = Math.max(pad, Math.min(H - h - pad, preferY));
  const ok = (x, y) => (
    x >= pad && y >= pad && x + w <= W - pad && y + h <= H - pad
    && inkMap.isInkFree(x, y, w, h)
    && !overlapsPlaced(x, y, w, h, placed)
  );
  if (ok(px, py)) return { x: px, y: py };

  const step = INK_CELL;
  const maxR = Math.round(H * 0.25);
  // Cùng dòng: phải trước, rồi trái
  for (let dx = step; dx <= maxR; dx += step) {
    if (ok(px + dx, py)) return { x: px + dx, y: py };
  }
  for (let dx = step; dx <= maxR; dx += step) {
    if (ok(px - dx, py)) return { x: px - dx, y: py };
  }
  // Mở rộng lên/xuống dần
  for (let dy = step; dy <= maxR; dy += step) {
    const maxDx = Math.floor(Math.sqrt(maxR * maxR - dy * dy));
    for (const sy of [dy, -dy]) {
      const y = py + sy;
      if (y < pad || y + h > H - pad) continue;
      if (ok(px, y)) return { x: px, y };
      for (let dx = step; dx <= maxDx; dx += step) {
        if (ok(px + dx, y)) return { x: px + dx, y };
        if (ok(px - dx, y)) return { x: px - dx, y };
      }
    }
  }
  return { x: px, y: py };
}

function inferGroup(it) {
  if (it.group && String(it.group).trim()) return String(it.group).trim();
  const s = String(it.short || '').trim();
  const mObj = s.match(/^(TN|ĐS|DS|TLN)/i);
  if (mObj) return mObj[1].toUpperCase();
  const mRoman = s.match(/^([IVX]+)[.\s]/i);
  if (mRoman) return `B${mRoman[1].toUpperCase()}`;
  const mNum = s.match(/(\d+)/);
  if (mNum) return `B${mNum[1]}`;
  return s.slice(0, 6) || 'B1';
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

  // Gom nhóm theo bài (group) để tính điểm từng bài + dòng chi tiết trang 1
  const groupOrder = [];
  const groupMap = new Map();
  for (const it of items) {
    const gName = inferGroup(it);
    if (!groupMap.has(gName)) {
      const entry = { name: gName, points: 0, max: 0, hasEssay: false, hasIllegible: false, firstEssayItem: null };
      groupMap.set(gName, entry);
      groupOrder.push(entry);
    }
    const gr = groupMap.get(gName);
    gr.points += Number(it.points) || 0;
    gr.max += Number(it.max_points) || 0;
    if (it.kind !== 'objective') {
      gr.hasEssay = true;
      if (it.illegible) gr.hasIllegible = true;
      if (!gr.firstEssayItem && it.page && boxToRect(it.box_2d, 1000, 1000)) {
        gr.firstEssayItem = it;
      }
    }
  }

  // CỘNG HAI LẦN: kiểm tra tổng theo group và tổng theo từng ý
  const autoSum = autoParts.reduce((a, p) => a + (Number(p.points) || 0), 0);
  const sumByGroups = autoSum + groupOrder.reduce((a, gr) => a + gr.points, 0);
  const sumByItems = autoSum + items.reduce((a, it) => a + (Number(it.points) || 0), 0);
  if (Math.abs(sumByGroups - sumByItems) > 0.001) {
    console.warn(`[grading-pages] lệch tổng: theo group=${sumByGroups}, theo từng ý=${sumByItems}`);
  }

  const out = [];
  let errNo = 0;
  for (let k = 0; k < orderedPages.length; k++) {
    const page = orderedPages[k];
    const img = await loadImage(page.jpeg);
    const rot = Array.isArray(final.page_rotation) ? Number(final.page_rotation[page.index - 1]) || 0 : 0;
    let c = rotatedCanvas(img, rot);
    const W = c.width, H = c.height;
    const g = c.getContext('2d');
    const rectOf = (box) => boxToRect(rotateBox(box, rot), W, H);
    const s = Math.max(26, Math.round(Math.min(W, H) * 0.035));
    const lw = Math.max(2, s * 0.09);
    const fs1 = Math.max(18, Math.round(s * 0.62));

    // Dựng bản đồ mực trước khi vẽ bút đỏ
    const inkMap = buildInkMap(g, W, H);
    const placed = [];

    const placeText = (raw, size, preferX, preferY, bold = false, maxTiltDeg = 3) => {
      const m = measurePen(g, raw, size, bold);
      const pos = findSpot(inkMap, W, H, m.w, m.h, preferX, preferY, placed);
      placed.push({ x: pos.x, y: pos.y, w: m.w, h: m.h });
      drawPenText(g, raw, pos.x, pos.y, size, bold, maxTiltDeg);
      return { ...pos, w: m.w, h: m.h };
    };

    // ── Trang 1: điểm tổng khoanh tròn góc trên phải + dòng chi tiết + Không làm ──
    if (k === 0 && total != null) {
      const scoreSize = Math.round(s * 1.9);
      const scoreText = fmt(total);
      const sm = measurePen(g, scoreText, scoreSize, true);
      const rx = Math.max(sm.w * 0.68, scoreSize * 0.85);
      const ry = Math.max(sm.h * 0.68, scoreSize * 0.72);
      const circW = Math.ceil(rx * 2 + lw * 4);
      const circH = Math.ceil(ry * 2 + lw * 4);
      const circPos = findSpot(inkMap, W, H, circW, circH, W - circW - 24, 16, placed);
      placed.push({ x: circPos.x, y: circPos.y, w: circW, h: circH });
      const cx = circPos.x + circW / 2;
      const cy = circPos.y + circH / 2;
      drawCircle(g, cx, cy, rx, ry, Math.max(3, lw * 1.15));
      drawCenteredPenText(g, scoreText, cx, cy, scoreSize, true);

      // Dòng chi tiết ngay dưới điểm tổng
      const detailSize = Math.max(16, Math.round(fs1 * 0.88));
      const detailMaxW = Math.min(W * 0.48, Math.max(360, W - 40));
      let curY = circPos.y + circH + 10;

      const parts = [
        ...groupOrder.map((gr) => ({ label: gr.name, points: gr.points })),
        ...autoParts.map((p) => ({ label: p.label, points: p.points })),
      ];
      if (parts.length > 0) {
        let detailStr = `${parts.map((p) => `${p.label}: ${fmt(p.points)}`).join(' + ')} = ${fmt(sumByGroups)}`;
        if (Math.abs(sumByGroups - total) > 0.001) {
          detailStr += totalMax != null ? ` → ${fmt(total)}/${fmt(totalMax)}` : ` → ${fmt(total)}`;
        }
        const dLines = wrapText(g, detailStr, detailSize, detailMaxW);
        for (const ln of dLines) {
          const lm = measurePen(g, ln, detailSize);
          const pos = placeText(ln, detailSize, W - lm.w - 20, curY, false, 1.5);
          curY = Math.max(curY + lm.h + 8, pos.y + pos.h + 8);
        }
      }

      // Dòng thứ hai: ý missing không có box_2d
      const missingNoBox = items.filter((it) => it.status === 'missing' && !(it.page && boxToRect(it.box_2d, 1000, 1000)));
      if (missingNoBox.length > 0) {
        const missStr = `Không làm: ${missingNoBox.map((it) => it.short || inferGroup(it)).join(', ')}`;
        const mLines = wrapText(g, missStr, detailSize, detailMaxW);
        for (const ln of mLines) {
          const lm = measurePen(g, ln, detailSize);
          const pos = placeText(ln, detailSize, W - lm.w - 20, curY, false, 1.5);
          curY = Math.max(curY + lm.h + 8, pos.y + pos.h + 8);
        }
      }
    }

    // Trang không đọc được → "?" to ở góc trên phải
    if (illegiblePages.has(page.index)) {
      const qSize = Math.round(s * 2.0);
      const qm = measurePen(g, '?', qSize, true);
      placeText('?', qSize, W - qm.w - 24, 24, true);
    }

    // ── Vẽ từng lỗi và từng ý trên trang ──
    for (const it of items) {
      const isObj = it.kind === 'objective';

      // Lỗi chi tiết của ý tự luận: gạch chân chỗ sai + ghi "→ {fix}" vào chỗ trống gần đó
      if (!isObj) {
        for (const er of it.errors || []) {
          if (er.page !== page.index) continue;
          const r = rectOf(er.box_2d);
          if (!r) continue;
          errNo += 1;
          er.mark_no = errNo;
          drawUnderline(g, r, lw);
          const fixRaw = String(er.fix || '').trim() || String(er.note || '').trim().slice(0, 30);
          if (fixRaw) {
            const fixSize = Math.max(16, Math.round(fs1 * 0.88));
            const fm = measurePen(g, `→ ${fixRaw}`, fixSize);
            placeText(`→ ${fixRaw}`, fixSize, r.x + r.w + 8, r.y + (r.h - fm.h) / 2, false, 2);
          }
        }
      }

      if (it.page !== page.index) continue;
      const r = rectOf(it.box_2d);
      if (!r) continue;

      if (isObj) {
        // Ý objective: đúng → không ghi gì; sai → gạch ngang + ghi correct_answer; missing → gạch chéo + ghi correct_answer
        if (it.illegible) {
          const qSize = Math.max(20, Math.round(Math.min(s * 1.1, Math.max(20, r.h * 1.05))));
          placeText('?', qSize, r.x + r.w + 6, r.y + (r.h - qSize * 1.25) / 2, true);
        } else if (it.status === 'correct') {
          // Không ghi gì
        } else {
          if (it.status === 'missing') drawSlash(g, r, lw);
          else drawStrike(g, r, lw);
          const ans = String(it.correct_answer || '').trim();
          if (ans) {
            const ansSize = Math.max(16, Math.min(fs1, Math.round(r.h * 0.85)));
            const am = measurePen(g, ans, ansSize, true);
            placeText(ans, ansSize, r.x + r.w + 6, r.y + (r.h - am.h) / 2, true);
          }
        }
      } else {
        // Ý tự luận (essay)
        const si = Math.round(Math.min(s, Math.max(18, r.h * 0.9)));
        const anchorY = r.h <= si * 2.2 ? r.y + (r.h - si) / 2 : r.y;
        if (it.illegible) {
          const qSize = Math.round(s * 1.2);
          placeText('?', qSize, r.x + r.w + 8, anchorY, true);
        } else if (it.status === 'correct') {
          const dSize = Math.max(20, Math.round(s * 0.95));
          placeText('đ', dSize, r.x + r.w + 8, anchorY, false);
        } else if (it.status === 'missing') {
          drawSlash(g, r, lw);
          const zSize = Math.max(18, Math.round(fs1 * 0.95));
          placeText('0', zSize, r.x + r.w + 8, anchorY, false);
        } else {
          // partial / wrong: ghi điểm ý nhỏ cạnh ý (vd "0,5")
          const ptSize = Math.max(16, Math.round(fs1 * 0.88));
          placeText(fmt(it.points), ptSize, r.x + r.w + 8, anchorY, false);
        }
      }
    }

    // ── Điểm từng BÀI (essay group): khoanh tròn ở lề trái ngang ý đầu tiên của group ──
    for (const gr of groupOrder) {
      if (!gr.hasEssay || !gr.firstEssayItem) continue;
      if (gr.firstEssayItem.page !== page.index) continue;
      const r = rectOf(gr.firstEssayItem.box_2d);
      if (!r) continue;
      const gText = gr.hasIllegible ? '?' : fmt(gr.points);
      const gSize = Math.max(20, Math.round(s * 0.88));
      const gm = measurePen(g, gText, gSize, true);
      const rx = Math.max(gm.w * 0.7, gSize * 0.72);
      const ry = Math.max(gm.h * 0.68, gSize * 0.68);
      const cw = Math.ceil(rx * 2 + lw * 3);
      const ch = Math.ceil(ry * 2 + lw * 3);
      // Lề trái ngang ý đầu tiên; lề trái quá hẹp → đặt lề phải
      const preferX = r.x >= cw + 14 ? Math.max(8, r.x - cw - 12) : Math.min(W - cw - 8, r.x + r.w + 14);
      const preferY = Math.max(8, r.y + (Math.min(r.h, ch) - ch) / 2);
      const pos = findSpot(inkMap, W, H, cw, ch, preferX, preferY, placed);
      placed.push({ x: pos.x, y: pos.y, w: cw, h: ch });
      const cx = pos.x + cw / 2;
      const cy = pos.y + ch / 2;
      drawCircle(g, cx, cy, rx, ry, lw);
      drawCenteredPenText(g, gText, cx, cy, gSize, true);
    }

    // ── Cuối bài (trang cuối theo order): lời phê giáo viên viết tay đỏ ──
    if (k === orderedPages.length - 1) {
      const comment = String(final.teacher_comment || '').trim() || String(final.feedback || '').trim().slice(0, 160);
      if (comment) {
        const cSize = Math.max(20, Math.round(fs1 * 1.05));
        const marginX = Math.round(W * 0.08);
        const maxW = W - marginX * 2;
        const lines = wrapText(g, comment, cSize, maxW);
        const lineH = Math.ceil(cSize * 1.45);
        const padY = Math.round(cSize * 0.8);
        const needH = lines.length * lineH + padY * 2;
        const band = findBottomFreeBand(inkMap, placed, W, H, marginX);

        let targetG = g;
        let startY;
        if (band.h >= needH) {
          startY = band.y + Math.min(48, Math.floor((band.h - needH) / 2)) + padY;
        } else {
          const extraH = needH + 24;
          const c2 = createCanvas(W, H + extraH);
          const g2 = c2.getContext('2d');
          g2.fillStyle = '#fff';
          g2.fillRect(0, 0, W, H + extraH);
          g2.drawImage(c, 0, 0);
          c = c2;
          targetG = g2;
          startY = H + 12 + padY;
        }
        lines.forEach((ln, idx) => {
          drawPenText(targetG, ln, marginX, startY + idx * lineH, cSize, false, 1.4);
        });
      }
    }

    const name = `${opts.prefix || 'graded'}_${k + 1}.jpg`;
    fs.writeFileSync(path.join(GRADED_DIR, name), c.toBuffer('image/jpeg', 85));
    out.push({ name, page: page.index, file: page.file, filePage: page.filePage, ...(rot ? { rotate: rot } : {}) });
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
  preparePages, preparePagesRaw,
  // Vẽ kết quả lên ảnh cũng giải mã ảnh → cùng hàng đợi xử lý ảnh
  renderGradedPages: (...args) => withImageSlot(() => renderGradedPages(...args)),
  removeGradedFiles, gradedPagesForStudent, boxToRect, rotateBox, GRADED_DIR };
