// Chỉ trích các trang ĐÁP ÁN / HƯỚNG DẪN CHẤM cần cho phạm vi chấm (thay vì gửi cả file PDF dài mỗi lượt).
// Dùng model nhẹ chọn trang 1 lần, kiểm tra lại bằng chữ trích từ PDF, rồi vẽ chỉ các trang đó ra ảnh JPEG.
// Mọi trường hợp chọn sai / file ngắn / lỗi → trả null để người gọi gửi nguyên file PDF như cũ.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { renderPdfPageImages } = require('./gradingPages');

// Ngưỡng ký tự chữ (bỏ khoảng trắng) để phân biệt PDF có lớp chữ với PDF scan (không có chữ)
const MIN_TEXT_CHARS = 50;
// Số file tối đa giữ ảnh trang đã vẽ trong RAM (đỡ vẽ lại giữa các nhóm học sinh cùng đề)
const IMAGE_CACHE_MAX = 8;

const sha1 = (s) => crypto.createHash('sha1').update(String(s)).digest('hex');

// Chuẩn hoá chuỗi tiếng Việt để so nhãn câu không phân biệt dấu / hoa thường / khoảng trắng thừa
function normText(s) {
  return String(s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

// Quyết định danh sách trang cuối cùng (1-based, tăng dần) hoặc null (= gửi cả file).
function decidePages({ total, picked, labels, pageTexts } = {}) {
  if (!Number.isInteger(total) || total < 4) return null;

  const base = [...new Set(
    (Array.isArray(picked) ? picked : [])
      .map(Number)
      .filter((p) => Number.isInteger(p) && p >= 1 && p <= total)
  )].sort((a, b) => a - b);
  if (!base.length) return null;

  const set = new Set(base);
  // Lấp khoảng trống đúng 1 trang giữa 2 trang được chọn
  for (let i = 0; i < base.length - 1; i++) {
    if (base[i + 1] - base[i] === 2) set.add(base[i] + 1);
  }
  // Thêm 1 trang kế sau trang cuối (lời giải thường tràn sang trang tiếp)
  const last = base[base.length - 1];
  if (last + 1 <= total) set.add(last + 1);

  const pages = [...set].sort((a, b) => a - b);
  // Chọn từ 60% số trang trở lên thì không đáng cắt
  if (pages.length * 10 >= total * 6) return null;

  // PDF có chữ: mọi nhãn câu cần chấm phải xuất hiện trong chữ của ít nhất 1 trang đã chọn
  const texts = Array.isArray(pageTexts) ? pageTexts : [];
  const totalChars = texts.reduce((sum, t) => sum + String(t || '').replace(/\s+/g, '').length, 0);
  const cleanLabels = (Array.isArray(labels) ? labels : []).map(normText).filter(Boolean);
  if (totalChars >= MIN_TEXT_CHARS && cleanLabels.length > 0) {
    const selectedNorm = pages.map((p) => normText(texts[p - 1] || ''));
    for (const lbl of cleanLabels) {
      if (!selectedNorm.some((t) => t.includes(lbl))) return null;
    }
  }

  return pages;
}

// Trích chữ từng trang của file PDF theo thứ tự num (1-based). Lỗi → [].
async function pdfPageTexts(filePath) {
  let parser;
  try {
    const { PDFParse } = require('pdf-parse');
    parser = new PDFParse({ data: fs.readFileSync(filePath) });
    const res = await parser.getText();
    const list = Array.isArray(res && res.pages) ? res.pages : [];
    if (!list.length) return [];
    const maxNum = list.reduce((m, pg) => Math.max(m, Number(pg && pg.num) || 0), 0);
    if (!maxNum) return [];
    const out = Array(maxNum).fill('');
    for (const pg of list) {
      const idx = Number(pg && pg.num) - 1;
      if (idx >= 0 && idx < maxNum) out[idx] = String(pg.text || '');
    }
    return out;
  } catch {
    return [];
  } finally {
    if (parser) await parser.destroy().catch(() => {});
  }
}

// Gọi model nhẹ xem PDF đáp án 1 lần để chọn các trang chứa đúng các câu trong phạm vi chấm.
async function selectAnswerPages(filePath, { contextText = '', generateJson, models } = {}) {
  if (typeof generateJson !== 'function' || !Array.isArray(models) || !models.length) return null;
  try {
    const pdfB64 = fs.readFileSync(filePath).toString('base64');
    const prompt = `Đây là file ĐÁP ÁN / HƯỚNG DẪN CHẤM (PDF).
Dưới đây là phạm vi cần chấm và ghi chú của giáo viên:
${String(contextText || '').trim() || '(Chấm toàn bộ các câu trong đề)'}

Nhiệm vụ: liệt kê TẤT CẢ số trang (đánh số từ 1) chứa ĐỀ / ĐÁP ÁN / LỜI GIẢI / BIỂU ĐIỂM của ĐÚNG các câu cần chấm (phần tự luận và phần khách quan nếu phạm vi có), kể cả trang lời giải viết tràn sang trang kế.
KHÔNG lấy trang lý thuyết, ví dụ minh họa hay các bài/câu khác ngoài phạm vi chấm.
Trả về DUY NHẤT 1 JSON hợp lệ (không markdown) theo mẫu:
{"pages":[18,19],"questions":[{"label":"Câu 22","page":18},{"label":"Câu 23","page":18},{"label":"Câu 24","page":19}]}`;

    const parts = [
      { text: prompt },
      { inlineData: { mimeType: 'application/pdf', data: pdfB64 } },
    ];
    const res = await generateJson(models, parts, { thinkingLevel: 'low', temperature: 0, maxOutputTokens: 2048 });
    const json = res && res.json;
    if (!json || typeof json !== 'object' || !Array.isArray(json.pages)) return null;
    const labels = (Array.isArray(json.questions) ? json.questions : [])
      .map((q) => (q && typeof q.label === 'string' ? q.label.trim() : ''))
      .filter(Boolean);
    return { pages: json.pages, labels };
  } catch {
    return null;
  }
}

// ── Bộ nhớ lưu lựa chọn trang (DB sqlite, lỗi DB thì dùng Map trong RAM) ────────────────────
let tableReady = false;
const memSelectionStore = new Map();

function getDefaultStore() {
  try {
    const db = require('../db/database').getDb();
    if (!tableReady) {
      db.exec(`CREATE TABLE IF NOT EXISTS answer_key_pages (
        cache_key TEXT PRIMARY KEY,
        pages TEXT,
        created_at TEXT
      )`);
      tableReady = true;
    }
    return {
      get(key) {
        const row = db.prepare('SELECT pages FROM answer_key_pages WHERE cache_key = ?').get(key);
        return row ? row.pages : undefined;
      },
      set(key, val) {
        const raw = typeof val === 'string' ? val : JSON.stringify(val);
        db.prepare('INSERT OR REPLACE INTO answer_key_pages (cache_key, pages, created_at) VALUES (?, ?, ?)')
          .run(key, raw, new Date().toISOString());
      },
    };
  } catch {
    return memSelectionStore;
  }
}

function parseStoredEntry(raw) {
  if (raw === undefined) return { hit: false };
  let val = raw;
  if (typeof val === 'string') {
    try { val = JSON.parse(val); } catch { return { hit: false }; }
  }
  if (Array.isArray(val)) {
    return { hit: true, pages: val.length ? val : null, total: null };
  }
  if (val && typeof val === 'object' && Array.isArray(val.pages)) {
    return { hit: true, pages: val.pages.length ? val.pages : null, total: Number.isInteger(val.total) ? val.total : null };
  }
  return { hit: false };
}

// ── Bộ nhớ đệm ảnh JPEG đã vẽ (LRU ≤ 8 file) ───────────────────────────────────────────────
const imageCache = new Map();

function getCachedImages(key) {
  if (!imageCache.has(key)) return null;
  const val = imageCache.get(key);
  imageCache.delete(key);
  imageCache.set(key, val);
  return val;
}

function setCachedImages(key, val) {
  if (imageCache.has(key)) imageCache.delete(key);
  else if (imageCache.size >= IMAGE_CACHE_MAX) {
    const oldest = imageCache.keys().next().value;
    if (oldest !== undefined) imageCache.delete(oldest);
  }
  imageCache.set(key, val);
}

// Lựa chọn trang đang hỏi AI (khóa cache → Promise<{ pages, total } | null>)
const inflight = new Map();

// Hỏi AI chọn trang + kiểm tra + lưu kết quả. Trả { pages, total, labels } hoặc null (gửi cả file).
// Lỗi AI (vd hết lượt) → null nhưng KHÔNG lưu, để lần sau thử lại.
async function chooseAndStore(filePath, cacheKey, store, { contextText, generateJson, models }) {
  const pageTexts = await pdfPageTexts(filePath);
  const total = pageTexts.length;
  if (total < 4) { store.set(cacheKey, []); return null; }
  const sel = await selectAnswerPages(filePath, { contextText, generateJson, models });
  if (!sel) return null;
  const pages = decidePages({ total, picked: sel.pages, labels: sel.labels, pageTexts });
  if (!pages) { store.set(cacheKey, []); return null; }
  store.set(cacheKey, { pages, total });
  return { pages, total, labels: sel.labels, picked: sel.pages };
}

// Trả về mảng parts ảnh các trang đáp án cần chấm, hoặc null (= gửi nguyên file PDF). Không bao giờ ném lỗi.
async function answerKeyParts(filePath, { contextText = '', generateJson, models, store } = {}) {
  try {
    if (!filePath || path.extname(filePath).toLowerCase() !== '.pdf') return null;
    if (!fs.existsSync(filePath)) return null;

    const activeStore = store && typeof store.get === 'function' && typeof store.set === 'function'
      ? store
      : getDefaultStore();
    const cacheKey = sha1(`${path.basename(filePath)}|${String(contextText || '')}`);

    let pages = null;
    let total = null;
    const stored = parseStoredEntry(activeStore.get(cacheKey));

    if (stored.hit) {
      pages = stored.pages;
      total = stored.total;
      if (!pages) return null;
      if (!total) {
        const pt = await pdfPageTexts(filePath);
        total = pt.length || pages[pages.length - 1];
      }
    } else if (inflight.has(cacheKey)) {
      // Nhiều nhóm học sinh cùng đề chấm song song → chỉ 1 lượt hỏi AI chọn trang, các nhóm khác chờ kết quả đó
      const sel = await inflight.get(cacheKey);
      if (!sel) return null;
      ({ pages, total } = sel);
    } else {
      let release;
      inflight.set(cacheKey, new Promise((r) => { release = r; }));
      try {
        const sel = await chooseAndStore(filePath, cacheKey, activeStore, { contextText, generateJson, models });
        release(sel);
        if (!sel) return null;
        ({ pages, total } = sel);
      } catch (e) {
        release(null);
        throw e;
      } finally {
        inflight.delete(cacheKey);
      }
    }
    const mtime = fs.statSync(filePath).mtimeMs;
    const imgKey = `${filePath}|${mtime}|${pages.join(',')}`;
    let imgs = getCachedImages(imgKey);
    if (!imgs) {
      const rendered = await renderPdfPageImages(filePath, pages);
      if (!rendered || rendered.length !== pages.length) return null;
      imgs = rendered.map((r) => ({ page: r.page, b64: r.jpeg.toString('base64') }));
      setCachedImages(imgKey, imgs);
    }

    const parts = [
      { text: `FILE ĐÁP ÁN / HƯỚNG DẪN CHẤM — chỉ trích các trang ${pages.join(', ')} (phần cần chấm) của file gốc ${total} trang:` },
    ];
    for (const im of imgs) {
      parts.push({ text: `ĐÁP ÁN – TRANG ${im.page}:` });
      parts.push({ inlineData: { mimeType: 'image/jpeg', data: im.b64 } });
    }
    // Gắn thông tin gọn để log ở aiGrading mà không làm thay đổi mảng parts khi duyệt/JSON
    Object.defineProperty(parts, 'meta', { value: { pages, total }, enumerable: false });
    return parts;
  } catch {
    return null;
  }
}

module.exports = {
  chooseAndStore,
  normText,
  decidePages,
  pdfPageTexts,
  selectAnswerPages,
  answerKeyParts,
};
