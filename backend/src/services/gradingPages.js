// Chuẩn bị TRANG bài làm cho AI chấm + vẽ kết quả chấm lên ảnh bài làm.
//
// 1) preparePages(): mọi file học sinh nộp (ảnh JPG/PNG/WEBP, PDF nhiều trang) → danh sách TRANG ảnh JPEG
//    đánh số 1..N theo thứ tự nộp. Ảnh điện thoại được xoay đúng chiều theo EXIF, thu nhỏ vừa đủ đọc.
//    AI nhận đúng các ảnh này (kèm nhãn "TRANG k") nên tọa độ AI trả về khớp với ảnh ta vẽ lên.
// 2) renderGradedPages(): vẽ lên từng trang theo THỨ TỰ ĐÚNG (AI sắp xếp lại nếu học sinh chụp lộn trang):
//    ✓ xanh / ~ cam / ✗ đỏ cạnh từng ý kèm điểm, khoanh + gạch đỏ chỗ sai kèm số thứ tự lỗi,
//    điểm tổng ở đầu trang đầu. Lưu JPEG vào uploads/graded.
const fs = require('fs');
const path = require('path');
const { createCanvas, loadImage, GlobalFonts } = require('@napi-rs/canvas');

const MAX_EDGE = 2000;       // cạnh dài tối đa của 1 trang gửi AI (đủ đọc chữ viết tay, không quá tốn token)
const PDF_RENDER_WIDTH = 1600;
const GRADED_DIR = path.join(__dirname, '../../uploads/graded');

// Font cho chữ vẽ lên ảnh: chọn font hệ thống ĐỦ dấu tiếng Việt (ể, ọ, ấ...). Máy chủ không có font
// nào như vậy → chữ trên ảnh tự bỏ dấu (vẫn đọc được, không hiện ô vuông). Thêm font: đặt file .ttf
// vào thư mục trong biến GRADING_FONT_DIR.
const VI_FONTS = ['Arial', 'Segoe UI', 'DejaVu Sans', 'Noto Sans', 'Liberation Sans', 'Roboto', 'Open Sans', 'Ubuntu', 'Tahoma'];
let FONT = null;
try {
  if (process.env.GRADING_FONT_DIR) GlobalFonts.loadFontsFromDir(process.env.GRADING_FONT_DIR);
  const have = new Set(GlobalFonts.families.map((f) => f.family));
  FONT = VI_FONTS.find((f) => have.has(f)) || null;
} catch { FONT = null; }
const FONT_CSS = FONT ? `"${FONT}"` : 'sans-serif';
// Không có font tiếng Việt → bỏ dấu ("Điểm" → "Diem")
const txt = (s) => (FONT ? String(s) : String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D'));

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

// ── Vẽ kết quả chấm ───────────────────────────────────────────────────────────────────
const COLORS = { correct: '#1B8A2E', partial: '#E07000', wrong: '#D50000', missing: '#D50000' };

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

function drawCheck(g, x, y, s, color) {
  g.save();
  g.strokeStyle = color; g.lineWidth = Math.max(3, s * 0.14); g.lineCap = 'round'; g.lineJoin = 'round';
  g.beginPath(); g.moveTo(x, y + s * 0.55); g.lineTo(x + s * 0.38, y + s * 0.9); g.lineTo(x + s, y + s * 0.1); g.stroke();
  g.restore();
}
function drawCross(g, x, y, s, color) {
  g.save();
  g.strokeStyle = color; g.lineWidth = Math.max(3, s * 0.14); g.lineCap = 'round';
  g.beginPath(); g.moveTo(x + s * 0.1, y + s * 0.1); g.lineTo(x + s * 0.9, y + s * 0.9);
  g.moveTo(x + s * 0.9, y + s * 0.1); g.lineTo(x + s * 0.1, y + s * 0.9); g.stroke();
  g.restore();
}
function drawPartial(g, x, y, s, color) {
  g.save();
  g.strokeStyle = color; g.lineWidth = Math.max(3, s * 0.13); g.lineCap = 'round';
  g.beginPath(); g.arc(x + s / 2, y + s / 2, s * 0.42, 0, Math.PI * 2); g.stroke();
  g.beginPath(); g.moveTo(x + s * 0.25, y + s * 0.5); g.lineTo(x + s * 0.75, y + s * 0.5); g.stroke();
  g.restore();
}
function label(g, raw, x, y, size, color) {
  const text = txt(raw);
  g.save();
  g.font = `bold ${Math.round(size)}px ${FONT_CSS}`;
  const w = g.measureText(text).width;
  g.fillStyle = 'rgba(255,255,255,0.85)';
  g.fillRect(x - 3, y - size * 0.95, w + 6, size * 1.25);
  g.fillStyle = color;
  g.fillText(text, x, y);
  g.restore();
  return w;
}
const fmt = (n) => String(Math.round(Number(n) * 100) / 100).replace('.', ',');

// pages: kết quả preparePages. final: { page_order, page_rotation, items[] } đã chuẩn hóa (xem aiGrading.normalizeResult).
// page_rotation[i] = số độ xoay (theo chiều kim đồng hồ) để trang gốc i+1 đứng thẳng — ảnh chụp ngang/lộn ngược
// mà không có EXIF được xoay lại ở đây; tọa độ AI trả (theo ảnh gốc) được đổi theo.
// opts: { prefix (tên file), score, maxScore }. Trả về [{ name, page (chỉ số trang gốc), file, filePage }].
async function renderGradedPages(pages, final, opts = {}) {
  if (!pages || pages.length === 0) return [];
  fs.mkdirSync(GRADED_DIR, { recursive: true });
  const order = Array.isArray(final.page_order) ? final.page_order : pages.map((p) => p.index);
  const out = [];
  for (let k = 0; k < order.length; k++) {
    const page = pages.find((p) => p.index === order[k]);
    if (!page) continue;
    const img = await loadImage(page.jpeg);
    const rot = Array.isArray(final.page_rotation) ? Number(final.page_rotation[page.index - 1]) || 0 : 0;
    const c = rotatedCanvas(img, rot);
    const W = c.width, H = c.height;
    const g = c.getContext('2d');
    const rectOf = (box) => boxToRect(rotateBox(box, rot), W, H);
    const s = Math.max(26, Math.round(Math.min(W, H) * 0.035)); // cỡ dấu ✓/✗
    const fs1 = Math.max(18, Math.round(s * 0.62));            // cỡ chữ nhãn

    // Điểm tổng ở đầu trang đầu tiên (như giáo viên ghi điểm)
    if (k === 0 && opts.score != null) {
      label(g, `Điểm: ${fmt(opts.score)}/${fmt(opts.maxScore)}`, 16, fs1 * 1.6 + 6, fs1 * 1.6, COLORS.wrong);
      // Ý không có trên ảnh để đánh dấu: học sinh không làm, hoặc bị trừ điểm mà không định vị được
      const items = final.items || [];
      const validBox = (it) => it.page && boxToRect(it.box_2d, 1000, 1000);
      const notDone = items.filter((it) => it.status === 'missing').map((it) => `${it.short} (0/${fmt(it.max_points)})`);
      const unplaced = items.filter((it) => (it.status === 'partial' || it.status === 'wrong') && !validBox(it))
        .map((it) => `${it.short} (${fmt(it.points)}/${fmt(it.max_points)})`);
      let ly = fs1 * 1.6 + 6 + fs1 * 1.4;
      if (notDone.length) { label(g, `Không làm: ${notDone.join(', ')}`, 16, ly, fs1 * 0.85, COLORS.wrong); ly += fs1 * 1.2; }
      if (unplaced.length) label(g, `Bị trừ điểm (xem chi tiết): ${unplaced.join(', ')}`, 16, ly, fs1 * 0.85, COLORS.partial);
    }
    // Số trang đã sắp xếp (góc phải trên)
    label(g, `Trang ${k + 1}/${order.length}`, W - fs1 * 6.5, fs1 + 8, fs1 * 0.8, '#555');

    let errNo = 0;
    const placed = []; // tránh dấu chồng lên nhau
    for (const it of final.items || []) {
      // Gạch / khoanh chỗ sai
      for (const er of it.errors || []) {
        if (er.page !== page.index) continue;
        const r = rectOf(er.box_2d);
        if (!r) continue;
        errNo += 1;
        er.mark_no = errNo; // để danh sách lý do ghi "(1)", "(2)"... khớp số trên ảnh
        g.save();
        g.strokeStyle = COLORS.wrong; g.lineWidth = Math.max(3, s * 0.1);
        // khoanh đỏ (elip) quanh chỗ sai — không gạch đè lên chữ để vẫn đọc được bài làm
        g.beginPath();
        g.ellipse(r.x + r.w / 2, r.y + r.h / 2, r.w / 2 + s * 0.35, r.h / 2 + s * 0.3, 0, 0, Math.PI * 2);
        g.stroke();
        // gạch chân dưới chỗ sai
        g.beginPath(); g.moveTo(r.x, r.y + r.h + s * 0.45); g.lineTo(r.x + r.w, r.y + r.h + s * 0.45); g.stroke();
        // số thứ tự lỗi trong vòng tròn
        const cx = Math.max(s * 0.5, r.x - s * 0.95), cy = Math.max(s * 0.5, r.y);
        g.fillStyle = COLORS.wrong; g.beginPath(); g.arc(cx, cy, s * 0.42, 0, Math.PI * 2); g.fill();
        g.fillStyle = '#fff'; g.font = `bold ${Math.round(s * 0.5)}px ${FONT_CSS}`; g.textAlign = 'center'; g.textBaseline = 'middle';
        g.fillText(String(errNo), cx, cy + 1);
        g.restore();
        if (er.note) {
          const note = String(er.note).slice(0, 70);
          const ty = Math.min(H - 6, r.y + r.h + s * 0.45 + fs1 * 1.15);
          label(g, `(${errNo}) ${note}`, Math.max(4, Math.min(r.x, W - fs1 * 0.5 * note.length - 40)), ty, fs1 * 0.8, COLORS.wrong);
        }
      }
      // Dấu đúng/sai + điểm của ý
      if (it.page !== page.index) continue;
      const r = rectOf(it.box_2d);
      if (!r) continue;
      const color = COLORS[it.status] || COLORS.partial;
      // Dấu vừa với chiều cao dòng của ý (các câu trắc nghiệm nằm sát nhau) và căn giữa theo dòng đó
      const si = Math.round(Math.min(s, Math.max(18, r.h * 0.9)));
      const fi = Math.max(14, Math.round(si * 0.62));
      const text = `${it.short || ''} ${fmt(it.points)}/${fmt(it.max_points)}`.trim();
      g.save(); g.font = `bold ${fi}px ${FONT_CSS}`; const tw = g.measureText(txt(text)).width; g.restore();
      const w = si * 1.15 + tw + 8;
      let x = Math.min(W - w - 4, r.x + r.w + si * 0.4);
      // Ý ngắn (1 dòng) → căn giữa dòng; ý dài nhiều dòng → đặt ở dòng đầu của lời giải
      let y = Math.max(2, r.h <= si * 2.2 ? r.y + (r.h - si) / 2 : r.y);
      // Trùng chỗ với dấu đã vẽ → dịch sang PHẢI (giữ đúng dòng); hết chỗ mới xuống dưới
      for (let guard = 0; guard < 20; guard++) {
        const hit = placed.find((p) => x < p.x + p.w && x + w > p.x && y < p.y + p.h && y + si > p.y);
        if (!hit) break;
        if (hit.x + hit.w + 6 + w <= W) x = hit.x + hit.w + 6;
        else { x = Math.min(W - w - 4, r.x + r.w + si * 0.4); y = hit.y + hit.h + 2; }
      }
      placed.push({ x, y, w, h: si });
      if (it.status === 'correct') drawCheck(g, x, y, si, color);
      else if (it.status === 'partial') drawPartial(g, x, y, si, color);
      else drawCross(g, x, y, si, color);
      label(g, text, x + si * 1.15, y + si * 0.78, fi, color);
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
