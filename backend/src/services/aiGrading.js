const fs = require('fs');
const path = require('path');
const { parsePartsConfig, partEnabled, describeAnswerKey, describeStudentAnswers } = require('./homeworkParts');
const { generateJson, generateJsonMulti, isQuotaError } = require('./geminiClient');
const { withCacheBreak, isClaudeModel, processedImageSize, imageLimits } = require('./claudeClient');
const claudeRoles = require('./claudeRoles');
const { itemKey, keyGroup, dedupeItems, alignRuns } = require('./itemAlign');
const { parseNotePoints, applyNotePoints } = require('./notePoints');
const { partMax } = require('./homeworkScoring');
const { preparePages, renderGradedPages, orientationPreview, textLineDirection } = require('./gradingPages');

// ── Chọn model ───────────────────────────────────────────────────────────────────────
// Thứ tự ưu tiên khi chấm (xoay vòng ở geminiClient.generateJson):
//   1) TẦNG MẠNH: lần lượt từng model mạnh, mỗi model thử HẾT các API key trong kho rồi mới sang model sau
//      → dùng hết model mạnh của TẤT CẢ các key trước.
//   2) TẦNG DỰ PHÒNG (yếu hơn một chút): chỉ dùng khi mọi key đã hết lượt mọi model mạnh; bài chấm bằng
//      tầng này được gắn cờ "nên xem lại" cho giáo viên.
// Không bao giờ dùng bản Lite để chấm. Ghi đè: GEMINI_GRADING_MODELS / GEMINI_FALLBACK_MODELS="m1,m2,...".
const DEFAULT_GRADING_MODELS = [
  'gemini-helium',      // ra 12/2026, bản kế nhiệm Hydrogen (27/12/2026 thầy yêu cầu dùng cả hai) — chưa đo với điểm giáo viên
  'gemini-4-hydrogen',  // đo thực tế: chấm sát giáo viên nhất trong các model đã thử; dùng khi Helium hết lượt
  'gemini-3.8-flash',
  'gemini-3.7-flash',
  'gemini-3.6-flash',
  'gemini-3.5-flash',
];
// Không còn tầng dự phòng: 05/12/2026 thầy yêu cầu KHÔNG chấm bằng gemini-3-flash-preview (chấm rộng tay hơn giáo
// viên). Hết lượt cả tầng mạnh → bài chờ tới lúc Google reset quota (≈15h) chứ không hạ model.
const DEFAULT_FALLBACK_MODELS = [];
// Model cấm dùng để chấm, kể cả khi biến môi trường ghi vào. Bài đã chấm bằng model này được chấm lại (gradingQueue).
const BANNED_MODELS = ['gemini-3-flash-preview'];
const allowed = (m) => !BANNED_MODELS.includes(m);
// Việc nhẹ (đọc bảng đáp án, tóm tắt chủ đề) → Lite trước để dành quota model mạnh cho chấm bài.
const LITE_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-flash-lite-latest', 'gemini-2.5-flash-lite', ...DEFAULT_GRADING_MODELS];

const envList = (name) => String(process.env[name] || '').split(',').map((s) => s.trim()).filter(Boolean);
// ── Claude: ƯU TIÊN CUỐI, chỉ có mặt khi kho key có key Claude ("sk-ant-..."). geminiClient.generateJson chỉ gọi
// Claude khi mọi key Gemini đã hết lượt (quá 90 giây) / mọi model Gemini quá tải lâu → không tốn credit khi Gemini còn chấm được.
// Model + effort theo từng vai trò cấu hình ở claudeRoles.js; ghi đè CLAUDE_GRADING_MODELS="m1,...", tắt hẳn: CLAUDE_GRADING_MODELS=off.
function claudeModelsFor(role) {
  if (/^(off|0|none)$/i.test(String(process.env.CLAUDE_GRADING_MODELS || '').trim())) return [];
  try { if (!require('./aiKeys').hasProvider('claude')) return []; } catch { return []; }
  // Ngân sách hôm nay không còn đủ cho thêm 1 bài (đã tiêu + đang giữ chỗ) → tạm bỏ Claude tới 0h, hàng chờ đợi Gemini
  try { if (!require('./claudeBudget').today().canStart) return []; } catch { /* bỏ qua */ }
  const m = claudeRoles.modelFor(role);
  return m ? [m] : [];
}
const claudeModels = () => claudeModelsFor('grade1');
// Lượt 2 của Gemini ưu tiên model mạnh KHÁC lượt 1: Hydrogen trước, rồi Helium (27/12/2026 thầy yêu cầu hai model này luôn đứng đầu);
// hai model khác nhau dễ bắt chỗ đọc nhầm của nhau hơn. Lượt 1 + đối chiếu vẫn Helium trước, rồi Hydrogen. Ghi đè GEMINI_PASS2_MODEL
// (off = như lượt 1). Chỉ đổi thứ tự trong danh sách sẵn có → không bao giờ thêm bản Lite / model bị cấm.
function pass2First(models) {
  const want = String(process.env.GEMINI_PASS2_MODEL || 'gemini-4-hydrogen').trim();
  if (!want || /^(off|0|none)$/i.test(want) || !models.includes(want)) return models;
  return [want, ...models.filter((m) => m !== want)];
}
function withRole(models, role) {
  if (!Array.isArray(models)) return models;
  const list = role === 'grade2' ? pass2First(models) : models;
  if (!list.some((m) => /^claude-/.test(m))) return list;
  return [...list.filter((m) => !/^claude-/.test(m)), ...claudeModelsFor(role)];
}
function strongModels() {
  const env = envList('GEMINI_GRADING_MODELS').filter(allowed);
  return [...(env.length ? env : DEFAULT_GRADING_MODELS), ...claudeModelsFor('grade1')];
}
function fallbackModels() {
  const strong = strongModels();
  const env = envList('GEMINI_FALLBACK_MODELS');
  return (env.length ? env : DEFAULT_FALLBACK_MODELS).filter((m) => allowed(m) && !strong.includes(m));
}
// Tầng hàng đợi được dùng ngay: toàn bộ tầng MẠNH (model chính xác nhất đứng đầu, hết lượt thì sang model mạnh
// kế tiếp). Trước đây chỉ dùng 1 model chính → model đó có rất ít lượt miễn phí/ngày nên bài bị hoãn dồn hàng trăm.
// Chỉ khi hết cả tầng mạnh mới hoãn bài rồi mới dùng tầng dự phòng. Ghi đè: GEMINI_PRECISE_MODELS.
function preciseModels() {
  const env = envList('GEMINI_PRECISE_MODELS').filter(allowed);
  return env.length ? [...env, ...claudeModelsFor('grade1')] : strongModels();
}
// Toàn bộ thứ tự dùng khi chấm: tầng mạnh trước, tầng dự phòng sau
function gradingModels() {
  return [...strongModels(), ...fallbackModels()];
}
// Việc nhẹ (đọc đáp án, tóm tắt chủ đề): Lite Gemini trước; hết hẳn mới tới Claude (1 lượt/đề, effort thấp → vài xu)
const liteModels = () => [...LITE_MODELS, ...claudeModelsFor('light')];

function fileToBase64(filePath) {
  return fs.readFileSync(filePath).toString('base64');
}

function getMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const map = { '.pdf': 'application/pdf', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };
  return map[ext] || 'application/octet-stream';
}

function buildInlinePart(filePath) {
  return { inlineData: { data: fileToBase64(filePath), mimeType: getMimeType(filePath) } };
}

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
// Lời nhận xét cho bài nộp chỉ là ảnh chụp màn hình / lời giải in sẵn (0 điểm cả bài)
const NOT_HANDWRITTEN_FEEDBACK = 'Bài nộp không phải bài em tự viết tay trình bày (ảnh chụp màn hình, lời giải in sẵn hoặc ảnh do AI tạo) nên được 0 điểm. Em hãy tự làm, viết tay lời giải rồi chụp lại bài làm để nộp.';

// ── JSON schema kết quả chấm (Gemini responseSchema). Thứ tự trường = thứ tự AI viết: chép lại bài làm
//    → đối chiếu, nêu lý do → mới cho điểm (điểm là KẾT LUẬN của lý do, không phải đoán trước).
const ITEM_SCHEMA = {
  type: 'OBJECT',
  properties: {
    question: { type: 'STRING', description: 'Tên ý đầy đủ, vd "Tự luận Bài I.1", "Tự luận Bài 3b", "TN câu 2"' },
    short: { type: 'STRING', description: 'Nhãn rất ngắn để vẽ lên ảnh, vd "I.1", "3b", "TN2"' },
    group: { type: 'STRING', description: 'Tên bài/phần lớn chứa ý, dạng "B1", "B2", "TN", "ĐS", "TLN" (≤ 6 ký tự)' },
    kind: { type: 'STRING', enum: ['objective', 'essay'], description: 'Loại ý: objective (trắc nghiệm, đúng/sai, trả lời ngắn) hoặc essay (tự luận)' },
    max_points: { type: 'NUMBER', description: 'Điểm tối đa của ý theo biểu điểm' },
    page: { type: 'INTEGER', description: 'Số TRANG (1..N) chứa bài làm ý này; 0 nếu học sinh không làm' },
    box_2d: { type: 'ARRAY', items: { type: 'INTEGER' }, description: '[ymin, xmin, ymax, xmax] thang 0-1000 bao phần bài làm ý này trên trang' },
    student_work: { type: 'STRING', description: 'Chép lại ngắn gọn học sinh đã viết gì cho ý này (hoặc "không làm")' },
    attempted: { type: 'BOOLEAN', description: 'Học sinh CÓ viết bài làm cho ý này trong ảnh không' },
    illegible: { type: 'BOOLEAN', description: 'true nếu bài làm ý này không đọc được (mờ, nhòe, mất nét)' },
    correct_answer: { type: 'STRING', description: 'Đáp án đúng ngắn của ý objective (vd "B", "Đ S Đ Đ", "0,5"); ý tự luận để rỗng ""' },
    remark: { type: 'STRING', description: 'Góp ý ngắn KHÔNG trừ điểm (≤ 12 từ, vd "nên giải thích vì sao √x nguyên"); không có thì ""' },
    reason: { type: 'STRING', description: 'Đối chiếu với đáp án/biểu điểm: đúng ở đâu, sai ở bước nào, vì sao trừ điểm' },
    errors: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          page: { type: 'INTEGER' },
          box_2d: { type: 'ARRAY', items: { type: 'INTEGER' } },
          note: { type: 'STRING', description: 'Ghi chú lỗi rất ngắn (≤ 12 từ)' },
          fix: { type: 'STRING', description: 'Lời sửa ngắn ≤ 8 từ, ghi sau dấu "→" (vd "= -7/24"); để rỗng nếu không cần' },
        },
        required: ['page', 'box_2d', 'note'],
        propertyOrdering: ['page', 'box_2d', 'note', 'fix'],
      },
    },
    error_types: {
      type: 'ARRAY',
      items: { type: 'STRING', enum: ['TT', 'TB', 'DD', 'KT', 'KL'] },
      description: 'Loại lỗi của ý (rỗng nếu đúng hết / không làm): TT tính toán sai; TB trình bày, lập luận chưa chặt chẽ, thiếu bước, thiếu điều kiện; DD đọc đề sai/sót yêu cầu; KT sai kiến thức, sai công thức/phương pháp; KL thiếu/sai kết luận, kí hiệu, đơn vị',
    },
    status: { type: 'STRING', enum: ['correct', 'partial', 'wrong', 'missing'] },
    points: { type: 'NUMBER', description: 'Điểm đạt được của ý (0..max_points)' },
  },
  required: ['question', 'short', 'max_points', 'page', 'student_work', 'attempted', 'reason', 'status', 'points'],
  propertyOrdering: ['question', 'short', 'group', 'kind', 'max_points', 'page', 'box_2d', 'student_work', 'attempted', 'illegible', 'correct_answer', 'remark', 'reason', 'errors', 'error_types', 'status', 'points'],
};

const GRADE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    page_order: { type: 'ARRAY', items: { type: 'INTEGER' }, description: 'Thứ tự đọc ĐÚNG của các trang (hoán vị của 1..N): phần tử đầu là trang chứa câu/bài ĐẦU TIÊN của đề' },
    page_rotation: {
      type: 'ARRAY',
      description: 'Hướng của TỪNG trang ảnh (đủ 1..N): số độ phải xoay ảnh THEO CHIỀU KIM ĐỒNG HỒ để chữ đứng thẳng',
      items: {
        type: 'OBJECT',
        properties: {
          page: { type: 'INTEGER' },
          rotate: { type: 'INTEGER', description: 'Chỉ 0, 90, 180 hoặc 270. 0 chữ đã thẳng; 90 đầu dòng chữ đang quay về bên TRÁI ảnh; 180 chữ lộn ngược; 270 đầu dòng chữ đang quay về bên PHẢI ảnh' },
        },
        required: ['page', 'rotate'],
        propertyOrdering: ['page', 'rotate'],
      },
    },
    illegible_pages: { type: 'ARRAY', items: { type: 'INTEGER' }, description: 'Các trang (chỉ số gốc 1..N) không đọc được' },
    header_boxes: {
      type: 'OBJECT',
      description: 'Ô ghi điểm và ô nhận xét in sẵn ở đầu tờ giấy kiểm tra (tờ 1), nếu có; không có thì page = 0',
      properties: {
        page: { type: 'INTEGER', description: 'Trang (chỉ số gốc) chứa 2 ô này; 0 nếu tờ giấy không có ô Điểm' },
        score_box: { type: 'ARRAY', items: { type: 'INTEGER' }, description: 'box_2d của ô trống bên dưới chữ "Điểm"' },
        comment_box: { type: 'ARRAY', items: { type: 'INTEGER' }, description: 'box_2d của ô trống bên dưới chữ "Nhận xét của thầy/cô giáo"' },
      },
      required: ['page'],
      propertyOrdering: ['page', 'score_box', 'comment_box'],
    },
    blank_pages: { type: 'ARRAY', items: { type: 'INTEGER' }, description: 'Các trang trắng / trang nháp không có bài làm' },
    not_handwritten: { type: 'BOOLEAN', description: 'true CHỈ KHI không có trang nào là bài học sinh TỰ VIẾT TAY trình bày: mọi trang có nội dung đều là ảnh chụp màn hình, ảnh chụp lời giải/đáp án đánh máy hoặc in sẵn (từ mạng, app giải bài, sách giải...), hoặc ảnh "chữ viết tay trên giấy" do AI tạo ra. Có ít nhất 1 trang học sinh thật sự viết tay → false' },
    not_handwritten_note: { type: 'STRING', description: 'Khi not_handwritten=true: mô tả ngắn các ảnh là gì và dấu hiệu nhận ra (vd "ảnh chụp màn hình lời giải trên mạng", "ảnh AI tạo: nét chữ giống hệt nhau, giấy phẳng không bóng"); ngược lại để ""' },
    rubric_total: { type: 'NUMBER', description: 'Tổng điểm GỐC theo biểu điểm của tất cả các ý trong phạm vi chấm' },
    rubric_note: { type: 'STRING', description: 'Cách AI tự chia điểm khi HDC thiếu điểm chi tiết (để rỗng "" nếu theo đúng biểu điểm)' },
    items: { type: 'ARRAY', items: ITEM_SCHEMA },
    feedback: { type: 'STRING' },
    teacher_comment: { type: 'STRING', description: 'Lời phê 1–2 câu cuối bài: một điểm mạnh và một điều cần cố gắng, giọng động viên (≤ 200 ký tự)' },
  },
  required: ['page_rotation', 'page_order', 'not_handwritten', 'rubric_total', 'items', 'feedback', 'teacher_comment'],
  propertyOrdering: ['page_rotation', 'page_order', 'header_boxes', 'illegible_pages', 'blank_pages', 'not_handwritten', 'not_handwritten_note', 'rubric_total', 'rubric_note', 'items', 'feedback', 'teacher_comment'],
};

const REVIEW_SCHEMA = {
  type: 'OBJECT',
  properties: {
    comparison: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          question: { type: 'STRING' },
          run1_points: { type: 'NUMBER' },
          run2_points: { type: 'NUMBER' },
          analysis: { type: 'STRING', description: 'Xem lại bài làm thật: lần nào chấm sai, sai vì sao (đọc nhầm chữ, bỏ sót bước, áp sai biểu điểm...)' },
          final_points: { type: 'NUMBER' },
        },
        required: ['question', 'run1_points', 'run2_points', 'analysis', 'final_points'],
        propertyOrdering: ['question', 'run1_points', 'run2_points', 'analysis', 'final_points'],
      },
    },
    page_rotation: GRADE_SCHEMA.properties.page_rotation,
    page_order: GRADE_SCHEMA.properties.page_order,
    header_boxes: GRADE_SCHEMA.properties.header_boxes,
    illegible_pages: GRADE_SCHEMA.properties.illegible_pages,
    blank_pages: GRADE_SCHEMA.properties.blank_pages,
    rubric_total: GRADE_SCHEMA.properties.rubric_total,
    rubric_note: GRADE_SCHEMA.properties.rubric_note,
    items: GRADE_SCHEMA.properties.items,
    feedback: { type: 'STRING' },
    teacher_comment: GRADE_SCHEMA.properties.teacher_comment,
  },
  required: ['comparison', 'page_rotation', 'page_order', 'rubric_total', 'items', 'feedback', 'teacher_comment'],
  propertyOrdering: ['comparison', 'page_rotation', 'page_order', 'header_boxes', 'illegible_pages', 'blank_pages', 'rubric_total', 'rubric_note', 'items', 'feedback', 'teacher_comment'],
};

// Lý do ngắn (≤ 70 ký tự) để ghi cạnh chỗ khoanh: ưu tiên câu nói về chỗ sai/thiếu
function shortReason(reason) {
  const parts = String(reason || '').split(/(?<=[.;])\s+|,\s*nhưng\s+|\s+nhưng\s+/i).map((s) => s.trim()).filter(Boolean);
  const hit = parts.find((s) => /sai|thiếu|nhầm|không|chưa|lỗi|trừ/i.test(s)) || parts[0] || 'Chưa đúng';
  const t = hit.replace(/\(\s*[-−+]?\s*\d+([.,]\d+)?\s*đ[^)]*\)/gi, '').replace(/\s+/g, ' ').trim();
  return t.length > 70 ? `${t.slice(0, 67)}…` : t;
}

// Suy nhóm bài/phần lớn từ nhãn ngắn khi AI không trả group ('5a'→'B5', 'I.2'→'BI', 'TN3'→'TN', 'Câu 2'→'B2')
function inferGroup(short) {
  const s = String(short || '').trim();
  if (!s) return '';
  if (/^TLN(?:\b|\d)/i.test(s)) return 'TLN';
  if (/^TN(?:\b|\d)/i.test(s)) return 'TN';
  if (/^(?:ĐS|DS|Đ\/S|D\/S)(?:\b|\d)/i.test(s)) return 'ĐS';
  const body = s.replace(/^(?:Bài|Câu|B|C)\.?\s*/i, '');
  const roman = body.match(/^([IVX]+)(?:[.\s)\-a-z0-9]|$)/);
  if (roman) return `B${roman[1]}`.slice(0, 6);
  const num = body.match(/^(\d+)/);
  if (num) return `B${num[1]}`.slice(0, 6);
  return s.slice(0, 6);
}

// Chuẩn hóa kết quả AI → items hợp lệ + điểm do SERVER cộng (không tin con số tổng AI tự ghi).
//  - ý học sinh không làm (attempted=false / status missing / không có trang) → 0 điểm
//  - điểm từng ý bị kẹp trong [0, max_points]
//  - max_points là điểm GỐC theo biểu điểm; quy đổi về thang = tổng điểm đạt × thang / tổng biểu điểm.
//    Mẫu số lấy max(tổng max_points các ý, rubric_total AI khai): AI bỏ sót ý nào thì ý đó tính 0 điểm,
//    KHÔNG phóng điểm lên (chính lỗi "làm 2/4 ý vẫn đủ điểm" trước đây).
//    NGOẠI LỆ: tổng max_points các ý ĐÚNG BẰNG thang phần AI chấm (giáo viên đặt) → các ý đã phủ đủ thang,
//    rubric_total lớn hơn là AI khai nhầm (cộng cả câu ngoài bài giao…) → mẫu số = tổng các ý. Trước đây
//    (12A0, 20/12/2026) 3 câu tự luận 1đ, AI khai rubric_total=4 → 2,75đ bị quy về 2,0đ, cả bài 8,67 thay vì 9,67.
//  - có quy đổi thì làm tròn theo bước SCORE_STEP (mặc định 0,25). Đây là điểm PHẦN AI; điểm cả bài: homeworkScoring.finalTotal.
//  - ý liệt kê 2 lần ("B5" + "5a", "5b") chỉ tính 1 lần (itemAlign.dedupeItems).
// Claude được xin toạ độ PIXEL (xem claudeClient.toPixelWording) → đổi box_2d / errors / header_boxes về thang
// 0–1000 theo kích thước ảnh Claude thực sự xử lý (trang k = pages[k-1]). Gemini: giữ nguyên.
function claudePixelBoxesToNorm(raw, pages, model) {
  if (!raw || typeof raw !== 'object' || !isClaudeModel(model) || !Array.isArray(pages)) return raw;
  const dims = (pg) => {
    const p = pages[Number(pg) - 1];
    if (!p || !(p.width > 0) || !(p.height > 0)) return null;
    const [w, h] = processedImageSize(p.width, p.height, imageLimits(model));
    return { w, h };
  };
  const conv = (box, pg) => {
    const d = dims(pg);
    if (!d || !Array.isArray(box) || box.length !== 4 || !box.every((v) => Number.isFinite(Number(v)))) return box;
    const [y1, x1, y2, x2] = box.map(Number);
    return [y1 / d.h, x1 / d.w, y2 / d.h, x2 / d.w].map((v) => Math.round(Math.max(0, Math.min(1, v)) * 1000));
  };
  const out = { ...raw };
  if (Array.isArray(raw.items)) {
    out.items = raw.items.map((it) => (it && typeof it === 'object' ? {
      ...it,
      box_2d: conv(it.box_2d, it.page),
      errors: Array.isArray(it.errors) ? it.errors.map((e) => (e && typeof e === 'object' ? { ...e, box_2d: conv(e.box_2d, e.page) } : e)) : it.errors,
    } : it));
  }
  const hb = raw.header_boxes;
  if (hb && typeof hb === 'object') out.header_boxes = { ...hb, score_box: conv(hb.score_box, hb.page), comment_box: conv(hb.comment_box, hb.page) };
  return out;
}

// Các ý AI liệt kê có tổng điểm tối đa đúng bằng thang phần AI chấm → đã đủ ý, không cần rubric_total
const coversScale = (sumMax, maxScore) => maxScore > 0 && Math.abs(sumMax - maxScore) < 0.01;

// notePlan: điểm từng bài theo ghi chú giáo viên (notePoints.parseNotePoints) — null thì theo điểm AI chia
function normalizeResult(raw, maxScore, pageCount, notePlan = null) {
  const validPage = (p) => Number.isInteger(Number(p)) && Number(p) >= 1 && Number(p) <= pageCount;
  const { items, changed: noteAdjusted } = applyNotePoints(dedupeItems((Array.isArray(raw && raw.items) ? raw.items : [])
    .filter((it) => it && (it.question || it.short))
    .map((it) => {
      const max = round2(Math.max(0, Number(it.max_points) || 0));
      let pts = Math.max(0, Math.min(max, Number(it.points) || 0));
      let status = ['correct', 'partial', 'wrong', 'missing'].includes(it.status) ? it.status : 'partial';
      const attempted = it.attempted !== false && status !== 'missing';
      if (!attempted) { pts = 0; status = 'missing'; }
      else if (max > 0 && pts >= max - 1e-9) status = 'correct';
      else if (pts <= 1e-9) status = 'wrong';
      else status = 'partial';
      const page = validPage(it.page) ? Number(it.page) : 0;
      const short = String(it.short || it.question || '').slice(0, 14);
      const kind = it.kind === 'objective' || it.kind === 'essay' ? it.kind : 'essay';
      let group = String(it.group || '').trim().slice(0, 6) || inferGroup(short);
      // AI ghi nhóm chung chung "TL" / xếp nhầm TLN vào ĐS → lấy nhóm theo nhãn ý ("4a" → B4, "TLN1" → TLN)
      const byKey = keyGroup(itemKey({ short, question: it.question, group, kind }));
      if (/^(TL|TỰ LU|TULUAN)/i.test(group) && !/^TLN/i.test(group) ? /^B(\d|[IVX])/.test(byKey) : /^(TN|ĐS|TLN)$/.test(byKey)) group = byKey;
      // Điểm lẻ do AI ghi (vd 0,33 ở ý 0,5đ) → về bước 0,25 của biểu điểm
      if (kind === 'essay' && Math.abs(max * 4 - Math.round(max * 4)) < 1e-9 && pts < max) pts = Math.min(max, Math.round(pts * 4) / 4);
      return {
        question: String(it.question || it.short).slice(0, 100),
        short,
        group,
        kind,
        max_points: round2(max),
        points: round2(pts),
        status,
        attempted,
        illegible: Boolean(it.illegible),
        correct_answer: String(it.correct_answer || '').trim().slice(0, 20),
        remark: String(it.remark || '').trim().replace(/^\(|\)$/g, '').slice(0, 80),
        student_work: String(it.student_work || '').slice(0, 400),
        reason: String(it.reason || '').slice(0, 700),
        page,
        box_2d: Array.isArray(it.box_2d) ? it.box_2d.slice(0, 4).map(Number) : null,
        errors: (Array.isArray(it.errors) ? it.errors : [])
          .filter((e) => e && validPage(e.page) && Array.isArray(e.box_2d))
          .slice(0, 6)
          .map((e) => ({
            page: Number(e.page),
            box_2d: e.box_2d.slice(0, 4).map(Number),
            note: String(e.note || '').slice(0, 90),
            fix: String(e.fix || '').trim().slice(0, 60),
          })),
        error_types: status === 'correct' || status === 'missing' ? []
          : [...new Set((Array.isArray(it.error_types) ? it.error_types : []).filter((t) => ['TT', 'TB', 'DD', 'KT', 'KL'].includes(t)))],
      };
    })
    // Ý bị trừ điểm mà AI quên khoanh chỗ sai → tự khoanh vùng bài làm của ý đó, ghi lý do ngắn
    // (để ảnh chấm luôn khớp với nhận xét: ý nào bị trừ điểm đều có dấu khoanh đỏ + chú thích).
    .map((it) => {
      if ((it.status === 'partial' || it.status === 'wrong') && it.errors.length === 0 && it.page
        && Array.isArray(it.box_2d) && it.box_2d.length === 4 && it.box_2d.every(Number.isFinite)) {
        it.errors = [{ page: it.page, box_2d: it.box_2d.slice(), note: shortReason(it.reason), fix: '', auto: true }];
      }
      return it;
    })), notePlan);

  const sumMax = round2(items.reduce((s, it) => s + it.max_points, 0));
  const sumPts = round2(items.reduce((s, it) => s + it.points, 0));
  const rubricTotal = Number(raw && raw.rubric_total) > 0 ? Number(raw.rubric_total) : 0;
  const denom = coversScale(sumMax, maxScore) ? sumMax : Math.max(sumMax, rubricTotal || maxScore);
  let score = maxScore > 0 && denom > 0 ? (sumPts * maxScore) / denom : sumPts;
  const step = Number(process.env.SCORE_STEP) > 0 ? Number(process.env.SCORE_STEP) : 0.25;
  // Chỉ làm tròn khi phải quy đổi; các ý đã đủ thang → điểm = đúng tổng các ý
  score = coversScale(denom, maxScore) ? round2(score) : round2(Math.round(score / step + 1e-9) * step);
  score = Math.max(0, Math.min(maxScore, score));

  // Thứ tự trang: phải là hoán vị của 1..N, thiếu trang nào thì nối vào cuối.
  // AI không trả page_order → suy từ các ý (items liệt kê theo thứ tự đề: trang chứa ý đầu tiên đứng trước).
  let order = (Array.isArray(raw && raw.page_order) ? raw.page_order : []).map(Number).filter((p) => validPage(p));
  order = [...new Set(order)];
  const orderGiven = order.length > 0;
  if (!orderGiven) items.forEach((it) => { if (it.page && !order.includes(it.page)) order.push(it.page); });
  if (!orderGiven && order.length) {
    // trang không có ý nào (trang nháp, trang tiếp nối) → đứng ngay sau trang nộp liền trước nó
    for (let i = 1; i <= pageCount; i++) {
      if (order.includes(i)) continue;
      const prev = order.indexOf(i - 1);
      order.splice(prev >= 0 ? prev + 1 : order.length, 0, i);
    }
  }
  for (let i = 1; i <= pageCount; i++) if (!order.includes(i)) order.push(i);

  // Hướng từng trang (số độ xoay theo chiều kim đồng hồ để chữ đứng thẳng): mảng N phần tử theo chỉ số trang gốc.
  // Nhận cả dạng [{ page, rotate }] (AI trả) lẫn [0, 90, ...] (đã chuẩn hóa từ lần trước).
  const rotation = Array.from({ length: pageCount }, () => 0);
  const rawRot = Array.isArray(raw && raw.page_rotation) ? raw.page_rotation : [];
  rawRot.forEach((r, i) => {
    const page = r && typeof r === 'object' ? Number(r.page) : i + 1;
    const deg = ((Math.round(Number(r && typeof r === 'object' ? r.rotate : r) / 90) * 90) % 360 + 360) % 360;
    if (validPage(page) && Number.isFinite(deg)) rotation[page - 1] = deg;
  });

  const illegiblePages = [...new Set((Array.isArray(raw && raw.illegible_pages) ? raw.illegible_pages : []).map(Number).filter(validPage))];
  const blankPages = [...new Set((Array.isArray(raw && raw.blank_pages) ? raw.blank_pages : []).map(Number).filter(validPage))];

  return {
    score, sumMax, sumPts, rubricTotal, items, note_adjusted: noteAdjusted, page_order: order, page_order_given: orderGiven,
    page_rotation: rotation, page_rotation_given: rawRot.length > 0,
    feedback: String((raw && raw.feedback) || '').slice(0, 1500),
    rubric_note: String((raw && raw.rubric_note) || '').trim().slice(0, 400),
    teacher_comment: String((raw && raw.teacher_comment) || '').trim().slice(0, 200),
    illegible_pages: illegiblePages,
    blank_pages: blankPages,
    header_boxes: normHeaderBoxes(raw && raw.header_boxes, validPage),
    // Chỉ true khi AI trả ĐÚNG true (thiếu / sai kiểu → coi như bài viết tay, không bao giờ cho 0 oan)
    not_handwritten: !!(raw && raw.not_handwritten === true),
    not_handwritten_note: String((raw && raw.not_handwritten_note) || '').trim().slice(0, 200),
  };
}

// Ô "Điểm" + ô "Nhận xét của thầy/cô giáo" in sẵn ở tờ 1 → để ghi điểm tổng và lời phê đúng chỗ như giáo viên.
// Không có / sai định dạng → null (bước vẽ tự ghi ở góc trên trang đầu và cuối bài).
function normHeaderBoxes(hb, validPage) {
  const okBox = (b) => Array.isArray(b) && b.length === 4 && b.every((v) => Number.isFinite(Number(v)))
    && Number(b[2]) - Number(b[0]) >= 20 && Number(b[3]) - Number(b[1]) >= 20;
  if (!hb || !validPage(hb.page) || !okBox(hb.score_box)) return null;
  return {
    page: Number(hb.page),
    score_box: hb.score_box.slice(0, 4).map(Number),
    comment_box: okBox(hb.comment_box) ? hb.comment_box.slice(0, 4).map(Number) : null,
  };
}

// items → grading_details lưu DB (giữ các trường cũ question/status/comment để giao diện + nhận xét
// tự động hiện có vẫn chạy; thêm points/max_points).
function toDetails(items) {
  return items.map((it) => {
    const errTxt = it.errors.length
      ? ' Lỗi: ' + it.errors.map((e, i) => `(${e.mark_no || i + 1}) ${e.note}`).join('; ') + '.'
      : '';
    const base = it.status === 'missing' ? `Không làm ý này. ${it.reason}`.trim() : it.reason;
    return {
      question: it.question,
      status: it.status === 'missing' ? 'wrong' : it.status,
      comment: `${base}${errTxt}`.slice(0, 900),
      points: it.points,
      max_points: it.max_points,
      label: it.short,              // nhãn ngắn của ý ("5a", "I.2") — để gom nhận xét "câu 5abc, 6b"
      group: it.group,
      illegible: it.illegible,
      error_types: it.error_types,  // TT/TB/DD/KT/KL — để nhận xét theo loại lỗi
    };
  });
}

// Schema khi chấm GỘP nhiều học sinh trong 1 lượt gọi: mảng students, mỗi phần tử là kết quả của 1 học sinh.
const groupOf = (schema) => ({
  type: 'OBJECT',
  properties: {
    students: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: { student: { type: 'INTEGER', description: 'Số thứ tự học sinh (S1 → 1, S2 → 2, ...)' }, ...schema.properties },
        required: ['student', ...schema.required],
        propertyOrdering: ['student', ...schema.propertyOrdering],
      },
    },
  },
  required: ['students'],
});
const GROUP_GRADE_SCHEMA = groupOf(GRADE_SCHEMA);
const GROUP_REVIEW_SCHEMA = groupOf(REVIEW_SCHEMA);

// Chỉ gửi các trang đáp án cần chấm (answerKeyPages) thay vì cả file PDF. ANSWER_KEY_TRIM=on/off ghi đè mặc định.
const ANSWER_KEY_TRIM_DEFAULT = true; // đã thử trên đề thật 13/12/2026 (vd đề 20 trang → gửi 2 trang lời giải tự luận)
const answerKeyTrimOn = () => (process.env.ANSWER_KEY_TRIM ? process.env.ANSWER_KEY_TRIM === 'on' : ANSWER_KEY_TRIM_DEFAULT);

// Phạm vi AI cần chấm (scope do hàng đợi truyền vào) + các khối prompt phụ thuộc phạm vi. Bài cũ (không cfg) → chấm
// toàn bộ kiểu tự luận. Dùng chung cho gradeGroup và việc chọn trang đáp án (answerKeyPages) để 2 bên khớp nhau.
function gradingScope(cfg, scope = null, gradingNote = '', notePlan = null) {
  const gradePart = (k) => {
    if (!cfg) return false;
    if (k === 'essay') return scope ? !!scope.essay : partEnabled(cfg, 'essay');
    return partEnabled(cfg, k) && (scope ? !!scope[k] : true);
  };
  const objOnly = { multiple_choice: gradePart('multiple_choice'), true_false: gradePart('true_false'), short_answer: gradePart('short_answer') };
  const gradeObjective = objOnly.multiple_choice || objOnly.true_false || objOnly.short_answer;
  const gradeEssay = cfg ? gradePart('essay') : true;
  const hasNote = !!(gradingNote && gradingNote.trim());
  const noteBlock = hasNote
    ? `\nGHI CHÚ CHẤM CỦA GIÁO VIÊN (ƯU TIÊN CAO NHẤT):\n"""${gradingNote.trim()}"""\n${notePlan ? `ĐIỂM TỐI ĐA TỪNG BÀI TỰ LUẬN (bắt buộc, tổng các ý trong mỗi bài phải ĐÚNG BẰNG số này; "Câu" trong ghi chú là bài TỰ LUẬN, không phải câu trắc nghiệm cùng số): ${[...notePlan].map(([g, p]) => `Bài ${g.slice(1)} = ${p}đ`).join('; ')}. Đáp án chia khác thì chia lại các ý cho khớp.\n` : ''}`
    : '';
  const answerKeyBlock = gradeObjective
    ? `\nĐÁP ÁN CÁC PHẦN KHÁCH QUAN (key chính thức):\n${describeAnswerKey(cfg, objOnly)}\n`
    : '';
  const scopeNames = [];
  if (objOnly.multiple_choice) scopeNames.push('TRẮC NGHIỆM');
  if (objOnly.true_false) scopeNames.push('ĐÚNG/SAI');
  if (objOnly.short_answer) scopeNames.push('TRẢ LỜI NGẮN');
  if (gradeEssay) scopeNames.push('TỰ LUẬN');
  const scopeBlock = cfg
    ? `\nCHỈ CHẤM CÁC PHẦN SAU (phần khác hệ thống đã tự chấm, BỎ QUA, không liệt kê): ${scopeNames.join(', ') || '(không có)'}\n`
    : '';

  return { objOnly, gradeObjective, gradeEssay, hasNote, noteBlock, answerKeyBlock, scopeBlock };
}

// ── CHẤM 1 NHÓM HỌC SINH (cùng bài tập, cùng phạm vi chấm) ──────────────────────────────────
// Nhiều học sinh trong CÙNG một lượt gọi → tiết kiệm lượt gọi/ngày (giới hạn RPD của Google); đề + đáp án
// chỉ gửi 1 lần cho cả nhóm. Quy trình mỗi học sinh giữ nguyên: 2 lần chấm độc lập (2 lượt gọi cho CẢ nhóm),
// server so từng ý, học sinh nào có ý lệch thì gom chung 1 lượt đối chiếu, rồi vẽ ảnh chấm cho từng em.
// common: { answerFilePath, maxScore, gradingNote, partsConfig, scope, models, realtime, lessons, hints }
// students: [{ files, studentAnswers, annotatePrefix }]
// Trả về mảng cùng thứ tự: { ok: true, score, feedback, details, marks, raw } | { ok: false, error }.
// Mỗi nhóm chạy trong 1 "vé" ngân sách Claude: chỉ khi nhóm thật sự cần Claude mới giữ chỗ cho đủ cả nhóm
function gradeGroup(common, students) {
  return require('./claudeBudget').withGroupTicket((students || []).length, () => gradeGroupInner(common, students));
}

async function gradeGroupInner(common, students) {
  const { answerFilePath, maxScore = 10, gradingNote = '', partsConfig = null, scope = null, models: modelsOverride = null, realtime = false, urgent = false, lessons = [], hints = [] } = common;
  const cfg = parsePartsConfig(partsConfig);
  // Bài tự luận nằm trong phạm vi chấm + ghi chú chia đủ điểm từng bài → ép đúng mức đó (AI hay tự chia lệch)
  const notePlan = !cfg || (scope ? scope.essay : partEnabled(cfg, 'essay')) ? parseNotePoints(gradingNote, cfg ? partMax(cfg, 'essay') : maxScore) : null;
  const { objOnly, gradeObjective, gradeEssay, hasNote, noteBlock, answerKeyBlock, scopeBlock } = gradingScope(cfg, scope, gradingNote, notePlan);
  const hasAnswerFile = !!answerFilePath && fs.existsSync(answerFilePath);

  // ── Chuẩn bị bài làm từng học sinh (lỗi riêng em nào thì chỉ em đó lỗi) ──────────────────
  const results = students.map(() => null);
  const S = []; // { i (vị trí trong students), idx (S1, S2...), pages, N, studentBlock, annotatePrefix }
  for (let i = 0; i < students.length; i++) {
    const st = students[i];
    try {
      const studentText = (cfg && gradeObjective && st.studentAnswers) ? describeStudentAnswers(cfg, st.studentAnswers) : '';
      const subPaths = (Array.isArray(st.files) ? st.files : [st.files]).filter(Boolean);
      for (const p of subPaths) if (!fs.existsSync(p)) throw new Error('File bài nộp không tồn tại');
      if (subPaths.length === 0 && !studentText) throw new Error('Không có bài làm để AI chấm');
      const pages = subPaths.length ? await preparePages(subPaths) : [];
      S.push({
        i, idx: S.length + 1, pages, N: pages.length, annotatePrefix: st.annotatePrefix || null,
        header: typeof st.header === 'function' ? st.header : null,
        trustHandwriting: !!st.trustHandwriting, // giáo viên đã xác nhận bài tự viết tay → bỏ qua kết luận "không tự viết tay"
        studentBlock: studentText ? `\nĐÁP ÁN HỌC SINH ĐÃ ĐIỀN Ở GIAO DIỆN (dùng CHÍNH cái này làm bài làm phần khách quan, không dò trong ảnh):\n${studentText}\n` : '',
      });
    } catch (error) {
      results[i] = { ok: false, error };
    }
  }
  if (!S.length) return results;
  const multi = S.length > 1;

  // Sổ kinh nghiệm: giáo viên đã sửa điểm AI trước đây và ghi lý do → AI phải tuân theo khi gặp tình huống tương tự
  const hasLessons = Array.isArray(lessons) && lessons.length > 0;
  const lessonBlock = hasLessons
    ? `\nKINH NGHIỆM CHẤM CỦA TRUNG TÂM (giáo viên đã sửa điểm AI ở các lần trước — gặp tình huống tương tự thì BẮT BUỘC chấm theo):\n${lessons.map((l) => `- ${l}`).join('\n')}\n`
    : '';
  // Lỗi nhiều em đã mắc ở chính đề này → chỉ để soi kỹ, không được mặc định trừ điểm
  const hintBlock = Array.isArray(hints) && hints.length
    ? `\nLỖI NHIỀU HỌC SINH ĐÃ MẮC Ở ĐỀ NÀY (CHỈ để soi thật kỹ đúng các chỗ này; TUYỆT ĐỐI không mặc định trừ điểm — chỉ trừ khi THẤY ĐÚNG lỗi đó trong bài của học sinh đang chấm):\n${hints.map((h) => `- ${h}`).join('\n')}\n`
    : '';

  const ruleLines = [];
  if (objOnly.multiple_choice) ruleLines.push('- TRẮC NGHIỆM: mỗi câu là 1 ý; đúng đáp án = đủ điểm câu, sai/bỏ trống = 0.');
  if (objOnly.true_false) {
    const tfEven = !!(cfg && cfg.true_false && cfg.true_false.tfMode === 'even');
    ruleLines.push(tfEven
      ? '- ĐÚNG/SAI (mỗi câu 4 ý a,b,c,d): mỗi câu là 1 ý; mỗi ý a/b/c/d đúng = 25% điểm câu.'
      : '- ĐÚNG/SAI (mỗi câu 4 ý a,b,c,d): mỗi câu là 1 ý; chuẩn THPT — đúng 1 ý = 10%, 2 ý = 25%, 3 ý = 50%, cả 4 ý = 100% điểm câu.');
  }
  if (objOnly.short_answer) ruleLines.push('- TRẢ LỜI NGẮN: mỗi câu là 1 ý; chấp nhận dạng tương đương về toán học ("1/2" = "0,5").');
  if (gradeEssay) ruleLines.push(
    '- TỰ LUẬN: chấm như giáo viên chấm thi thật, đối chiếu TỪNG BƯỚC với đáp án và biểu điểm (không chỉ nhìn đáp số). Bước nào trong biểu điểm có điểm riêng mà học sinh làm đúng thì cho điểm bước đó; cách làm khác mà đúng vẫn cho đủ điểm; lỗi kéo theo chỉ trừ MỘT lần (bước sau làm đúng phương pháp với kết quả sai từ trước vẫn được điểm bước đó).\n'
    + '  Khi biểu điểm KHÔNG quy định riêng thì áp dụng: • Bài đại số/giải tích/xác suất chỉ ghi đáp số, không có lời giải → tối đa 50% điểm ý. • Bài hình: thiếu hình vẽ minh họa → tối đa 50%; chỉ có hình vẽ, không có lời giải → tối đa 25%; nhiều lỗi cùng lúc lấy mức trần THẤP NHẤT.'
  );
  // Nguyên tắc chấm thoáng, có lợi cho học sinh và khớp giáo viên chấm tay.
  ruleLines.push(
    '- THANG ĐIỂM: chia nhỏ đến 0,25 điểm; tổng điểm theo thang ở trang đáp án hoặc ghi chú giáo viên. Nếu hướng dẫn chấm (HDC) thiếu điểm chi tiết thì tự chia hợp lý theo các bước lời giải và ghi rõ cách chia vào rubric_note (để rỗng "" nếu theo đúng biểu điểm).\n'
    + '- CHẤM THOÁNG, CÓ LỢI CHO HỌC SINH (chỉ khi ghi chú giáo viên không nói khác): chỉ trừ điểm khi chỉ ra được bước/yêu cầu cụ thể của biểu điểm mà học sinh làm sai hoặc thiếu.\n'
    + '  • Chữ xấu/mờ/sửa đè/viết hai đáp án: chọn cách hiểu có lợi cho học sinh nếu hợp lí; cách làm khác mà đúng → đủ điểm; lỗi kéo theo chỉ trừ MỘT lần (bước sau làm đúng phương pháp trên kết quả sai từ trước vẫn được điểm bước đó). Vẫn TUYỆT ĐỐI KHÔNG cho điểm ý học sinh không viết gì.\n'
    + '  • Không đọc được: phần/trang không đọc được → đặt illegible=true (ở ý) và ghi số trang vào illegible_pages. KHÔNG tự cho 0 chỉ vì không đọc được — nếu đoán được hợp lí thì cho điểm có lợi; không đoán được thì để points = 0 nhưng vẫn đặt illegible=true để giáo viên xem lại.\n'
    + '  • Hình vẽ tay: KHÔNG đo độ dài/số đo trên hình; chỉ trừ khi sai QUAN HỆ (điểm nằm sai tia/sai phía, thiếu điểm, không thẳng hàng, sai trung điểm, thiếu yếu tố đề yêu cầu vẽ).\n'
    + '  • Lỗi hình thức nhỏ (đơn vị, kí hiệu, viết tắt) mà biểu điểm không có điểm riêng: CÙNG một lỗi lặp lại nhiều ý chỉ trừ MỘT lần 0,25đ cho cả bài; đáp số đúng mà chỉ sai đơn vị thì không trừ quá 0,25đ.\n'
    + '  • Điểm của ý phải KHỚP với lý do: cộng đúng các bước được cho điểm trong reason (đã nói bước nào đạt thì phải được điểm bước đó).'
  );
  // Bài nộp không tự viết tay (ảnh chụp màn hình / lời giải in sẵn / ảnh chữ viết tay do AI tạo) → hệ thống cho 0 điểm cả bài (xem gradeGroup)
  ruleLines.push(
    '- BÀI KHÔNG TỰ VIẾT TAY: nếu KHÔNG có trang nào là bài học sinh tự viết tay trình bày — mọi trang có nội dung chỉ là ảnh chụp màn hình (điện thoại/máy tính), ảnh chụp lời giải/đáp án đánh máy hoặc in sẵn (từ mạng, app giải bài, sách giải, bài của người khác in ra), hoặc ảnh "chữ viết tay trên giấy" do AI TẠO RA — thì đặt not_handwritten=true và ghi not_handwritten_note nêu rõ dấu hiệu (cả bài sẽ bị 0 điểm). '
    + 'Dấu hiệu ảnh chữ viết tay do AI tạo (cần THẤY RÕ NHIỀU dấu hiệu cùng lúc, không dựa vào 1 dấu hiệu): cùng một chữ/số lặp lại giống hệt nhau từng nét như phông chữ; dòng chữ thẳng tắp, đều tăm tắp suốt cả trang, không một vết tẩy xóa/gạch sửa/nháp; giấy phẳng tuyệt đối, ánh sáng đều, không bóng tay/bóng điện thoại, không nếp gấp, dòng kẻ giấy không khớp phối cảnh với chữ; chữ/kí hiệu toán bị méo thành kí tự vô nghĩa, số bị biến dạng, chữ tràn ra ngoài lề/lẫn vào dòng kẻ; lời giải trình bày như sách giải, không có dấu vết suy nghĩ của học sinh; logo/watermark của app tạo ảnh. '
    + 'Chỉ cần CÓ 1 trang học sinh thật sự viết tay trình bày thì not_handwritten=false. Phiếu in sẵn đề mà học sinh viết tay lời giải/đáp án lên vẫn là viết tay; chữ đẹp, chữ nắn nót, ảnh scan bằng app (CamScanner…) làm giấy trắng phẳng, chữ xấu, ảnh mờ, ảnh chụp nghiêng đều KHÔNG phải lí do để đặt true. Còn phân vân → false.'
  );

  // ── Prompt chia 2 phần để Gemini tự CACHE phần đầu: phần ĐẦU giống nhau cho mọi bài nộp của cùng một bài
  //    tập (luật chấm + file đáp án), phần SAU là bài làm từng học sinh + nhiệm vụ của lượt gọi.
  const intro = `Bạn là giáo viên Toán chấm bài cực kỳ cẩn thận. Chấm bài làm của học sinh trên thang ${maxScore} điểm cho phần được giao.
${noteBlock}${scopeBlock}${answerKeyBlock}${lessonBlock}${hintBlock}
LUẬT CHẤM MẶC ĐỊNH:
${ruleLines.join('\n')}

THỨ TỰ ƯU TIÊN KHI CHẤM (để các quy định không xung đột):
1. ${hasNote ? 'GHI CHÚ CHẤM CỦA GIÁO VIÊN ở trên là cao nhất: cách chia điểm từng câu/từng ý, mức trừ điểm cho từng loại lỗi, yêu cầu khoanh/chú thích... trong ghi chú LUÔN được áp dụng, kể cả khi khác biểu điểm trong file đáp án hay luật mặc định.' : '(Giáo viên không có ghi chú riêng.)'}
${hasLessons ? `2. KINH NGHIỆM CHẤM CỦA TRUNG TÂM ở trên: đứng ngay sau ghi chú chấm của bài này (mâu thuẫn thì theo ghi chú của bài này), cao hơn biểu điểm file đáp án và luật mặc định.
` : ''}${hasLessons ? '3' : '2'}. Biểu điểm / hướng dẫn chấm trong FILE ĐÁP ÁN: dùng cho mọi điều ghi chú của giáo viên không nói tới (vd điểm từng bước nhỏ bên trong 1 ý).
${hasLessons ? '4' : '3'}. Luật chấm mặc định ở trên: CHỈ dùng để lấp chỗ mà các mục trên đều không quy định.
Kết hợp: (a) điểm tối đa từng ý lấy theo mức ưu tiên cao nhất có quy định; (b) MỘT lỗi chỉ bị trừ MỘT lần — ghi chú giáo viên đã có mức trừ cho loại lỗi đó (vd "thiếu kết luận trừ 0,25đ") thì dùng đúng mức đó, KHÔNG trừ thêm theo luật mặc định cho cùng lỗi; (c) các lỗi KHÁC NHAU trong cùng 1 ý thì cộng dồn mức trừ, nhưng điểm ý không xuống dưới 0 và không vượt điểm tối đa của ý; (d) trong reason ghi rõ từng khoản trừ và căn cứ, vd "−0,25 thiếu điều kiện x ≠ 2 (theo ghi chú GV)".

CÁCH CHẤM BẮT BUỘC (để không cho điểm sai):
1. Lập DANH SÁCH TẤT CẢ CÁC Ý NHỎ NHẤT có điểm riêng theo biểu điểm (vd Bài 1 có a, b, c, d → 4 ý riêng; Bài I có 1), 2), 3) → 3 ý riêng; trắc nghiệm mỗi câu 1 ý). max_points của từng ý LẤY theo THỨ TỰ ƯU TIÊN ở trên (ghi chú giáo viên → biểu điểm file đáp án → chia hợp lý đến 0,25đ và ghi rõ cách chia vào rubric_note). max_points ghi đúng ĐIỂM GỐC trong biểu điểm (vd ý được 0,5đ thì ghi 0.5), KHÔNG tự quy đổi; rubric_total = tổng điểm gốc các ý trong phạm vi chấm — nếu khác thang ${maxScore} thì hệ thống tự quy đổi. Liệt kê ĐỦ mọi ý của đề trong phạm vi chấm — kể cả ý học sinh KHÔNG làm.
2. Với TỪNG ý: tìm bài làm của ý đó trong các trang ảnh, chép lại ngắn gọn (student_work). Nếu KHÔNG tìm thấy bài làm cho ý đó → attempted=false, status "missing", points = 0. TUYỆT ĐỐI không cho điểm ý mà học sinh không viết gì; không suy ra "chắc học sinh biết làm". Nếu học sinh có viết nhưng chữ/ảnh không đọc được → đặt illegible=true (đoán được hợp lí thì cho điểm có lợi; không đoán được thì points = 0 nhưng vẫn illegible=true).
3. So với đáp án từng bước, ghi reason: đúng ở đâu, SAI Ở BƯỚC NÀO, sai thế nào (vd "dòng 3 tính 15/24 - 22/24 = 7/24, sai dấu, đúng là -7/24"), thiếu gì, vì sao trừ điểm. Rồi mới cho points (0..max_points, chia đến 0,25).
4. Bút đỏ & phân loại: với mỗi chỗ sai, ghi vào errors: trang, box_2d bao đúng chỗ viết sai (dòng/biểu thức sai), note ngắn, và fix ≤ 8 từ (lời sửa ngắn ghi sau "→", vd "= -7/24"). BẮT BUỘC: ý nào bị trừ điểm (points < max_points) mà học sinh CÓ làm thì phải có ÍT NHẤT 1 phần tử errors khoanh đúng chỗ sai/thiếu (thiếu bước/thiếu kết luận → khoanh chỗ lẽ ra phải viết, ngay sau dòng cuối của ý đó) — giáo viên đối chiếu nhận xét với dấu khoanh trên ảnh. Ghi error_types cho ý bị trừ điểm: TT tính toán sai; TB trình bày/lập luận chưa chặt chẽ, thiếu bước, thiếu điều kiện; DD đọc đề sai/sót yêu cầu; KT sai kiến thức/công thức/phương pháp; KL thiếu/sai kết luận, kí hiệu, đơn vị (có thể nhiều loại).
   short = nhãn ngắn theo đúng số câu/ý của đề, dạng "5a", "6b", "I.2", "TN3" (không thêm chữ "Câu"). group = bài/phần lớn chứa ý, dạng "B1", "B2", "TN", "ĐS", "TLN". kind = "objective" (trắc nghiệm, đúng/sai, trả lời ngắn) hoặc "essay" (tự luận); ý objective ghi correct_answer ngắn gọn (vd "B", "Đ S Đ Đ", "0,5"), ý tự luận để rỗng "".
5. page và box_2d của ý: vùng bài làm của ý đó. box_2d = [ymin, xmin, ymax, xmax] thang 0–1000 theo chiều cao/chiều rộng của CHÍNH ẢNH ĐÃ NHẬN (ảnh gốc, CHƯA xoay — kể cả khi ảnh đang nằm ngang/lộn ngược; hệ thống tự đổi tọa độ khi xoay).
6. page_rotation: ảnh có thể bị chụp NẰM NGANG hoặc LỘN NGƯỢC. Với TỪNG trang, cho biết phải xoay ảnh bao nhiêu độ THEO CHIỀU KIM ĐỒNG HỒ để chữ đứng thẳng: 0 = đã thẳng; 90 = đầu dòng chữ (phía trên của chữ) đang quay về bên TRÁI ảnh; 180 = chữ lộn ngược; 270 = đầu dòng chữ đang quay về bên PHẢI ảnh. Liệt kê đủ mọi trang.
7. page_order: học sinh hay chụp/ghép LỘN THỨ TỰ trang — KHÔNG mặc định theo thứ tự nhãn TRANG. Xác định thứ tự đọc đúng dựa vào số bài/số câu (Bài 1 trước Bài 2, ý a trước ý b), lời giải viết tiếp từ trang trước sang, số trang học sinh tự ghi nếu có; tờ 2 ghép đúng theo họ tên, nét chữ và số thứ tự câu. Phần tử đầu là trang chứa câu đầu tiên của đề. Trang trắng/nháp không có bài làm ghi vào blank_pages và đặt ở cuối page_order; trang không đọc được ghi vào illegible_pages.
8. teacher_comment: lời phê 1–2 câu cuối bài gồm một điểm mạnh và một điều cần cố gắng, giọng động viên (≤ 200 ký tự).
9. header_boxes: nếu tờ giấy kiểm tra có in sẵn ô "Điểm" và ô "Nhận xét của thầy/cô giáo" (thường ở tờ 1), ghi page và box_2d phần TRỐNG bên trong từng ô (theo ảnh gốc chưa xoay); không có thì page = 0. remark: góp ý ngắn không trừ điểm cho ý đó (vd "nên giải thích vì sao √x nguyên"), không có thì "".

CÁCH ĐỌC ẢNH: ảnh có thể nằm ngang/lộn ngược — tự xoay khi đọc; chữ viết tay có thể xấu, mờ, nghiêng, tẩy xóa — đọc thật kỹ từng dòng, dùng ngữ cảnh toán học để nhận đúng số, dấu, phân số, lũy thừa. Phần bị gạch xóa không tính. Bỏ qua mọi dấu chấm/điểm bằng mực đỏ của người khác nếu có trên ảnh — tự chấm độc lập. Khi chữ xấu, mờ, sửa đè hoặc viết hai đáp án: chọn cách hiểu có lợi cho học sinh nếu hợp lí; phần không đọc được thì đánh dấu illegible=true / illegible_pages để giáo viên xem lại.
${hasAnswerFile ? '\nTài liệu đính kèm ngay sau đây là FILE ĐÁP ÁN / HƯỚNG DẪN CHẤM chính thức (lấy đáp án và biểu điểm từng ý ở đây).' : ''}`;

  let keyParts = null;
  // Chỉ cắt khi có chấm TỰ LUẬN (đáp án khách quan đã nằm sẵn trong answerKeyBlock dạng chữ)
  if (hasAnswerFile && gradeEssay && answerKeyTrimOn()) {
    keyParts = await require('./answerKeyPages').answerKeyParts(answerFilePath, { contextText: `${scopeBlock}${answerKeyBlock}${noteBlock}`, generateJson: urgent ? (m, p, o) => generateJson(m, p, { ...o, urgent: true }) : generateJson, models: liteModels() });
    if (keyParts && keyParts.meta) {
      console.log(`[AI grading] đáp án: gửi trang ${keyParts.meta.pages.join(',')} / ${keyParts.meta.total} trang`);
    }
  }

  const baseParts = [{ text: intro }];
  if (hasAnswerFile) baseParts.push(...(keyParts || [{ text: 'FILE ĐÁP ÁN / HƯỚNG DẪN CHẤM:' }, buildInlinePart(answerFilePath)]));
  // Điểm cache cho Claude (Gemini bỏ qua): phần đầu (luật + đáp án) dùng chung cho MỌI nhóm của đề này
  withCacheBreak(baseParts[baseParts.length - 1]);

  // Bài làm 1 học sinh. Nhóm nhiều em: mỗi em có tiêu đề "HỌC SINH Sk" và nhãn trang "Sk – TRANG j" riêng.
  const studentParts = (s) => {
    const parts = [];
    const pageLabel = (p) => (multi ? `S${s.idx} – TRANG ${p.index}` : `TRANG ${p.index}`)
      + (s.pages.length > 1 ? ` (file ${p.file}${p.filePage > 1 || /\.pdf$/i.test(p.file) ? `, trang ${p.filePage}` : ''})` : '')
      + (p.width && p.height ? ` [ảnh ${p.width}×${p.height} px]` : '');
    parts.push({
      text: (multi ? `\n===== HỌC SINH S${s.idx} =====` : '') + s.studentBlock
        + (s.N ? `\nBÀI LÀM CỦA ${multi ? `HỌC SINH S${s.idx}` : 'HỌC SINH'} GỒM ${s.N} TRANG ẢNH, mỗi ảnh có nhãn "${multi ? `S${s.idx} – ` : ''}TRANG k" đứng ngay trước:`
          : '\n(Không có ảnh bài làm — chỉ chấm theo đáp án học sinh đã điền.)'),
    });
    s.pages.forEach((p) => {
      parts.push({ text: `${pageLabel(p)}:` });
      // base64 tạo 1 lần cho mỗi trang, dùng chung cho 2 lượt chấm đối chiếu và mọi lần thử lại (đỡ RAM)
      if (!p.b64) p.b64 = p.jpeg.toString('base64');
      parts.push({ inlineData: { mimeType: 'image/jpeg', data: p.b64 } });
    });
    return parts;
  };
  // Điểm cache thứ 2 ở cuối bài làm: lần chấm 2 và lượt đối chiếu dùng lại ảnh bài làm đã cache (Claude, ~0,1× giá)
  const partsFor = (subset) => {
    const arr = [...baseParts, ...subset.flatMap(studentParts)];
    arr[arr.length - 1] = withCacheBreak({ ...arr[arr.length - 1] });
    return arr;
  };
  const groupNote = (subset) => (multi
    ? `\nLƯỢT NÀY CÓ ${subset.length} HỌC SINH (${subset.map((s) => `S${s.idx}`).join(', ')}) LÀM CÙNG ĐỀ: chấm RIÊNG TỪNG HỌC SINH theo đúng CÁCH CHẤM BẮT BUỘC, tuyệt đối không lẫn bài làm của em này sang em khác. Trả về mảng students, mỗi phần tử có student = số thứ tự học sinh (S2 → 2); page/page_order/errors.page là số TRANG trong bài của CHÍNH học sinh đó (nhãn "S2 – TRANG 3" → page 3).`
    : '');

  // Ghi chú đứng đầu lời dặn, còn đáp án + ảnh bài làm rất dài chen giữa → nhắc lại ngay trước khi AI chấm / đối chiếu
  const noteReminder = hasNote ? `\nNHẮC LẠI — GHI CHÚ CỦA GIÁO VIÊN LUÔN ĐỨNG TRÊN HẾT, trái với biểu điểm trong file đáp án thì BỎ biểu điểm, theo ghi chú:${noteBlock}` : '';

  const gradeTask = (variant, subset) => ({
    text: (variant === 1
      ? `NHIỆM VỤ: Chấm độc lập bài làm trên theo đúng CÁCH CHẤM BẮT BUỘC. feedback: nhận xét tổng quan ngắn bằng tiếng Việt. teacher_comment: lời phê 1–2 câu cuối bài (một điểm mạnh + một điều cần cố gắng, giọng động viên).`
      : `NHIỆM VỤ: Chấm độc lập bài làm trên. Làm theo trình tự: (a) trước hết đọc và CHÉP LẠI toàn bộ bài làm từng ý thật chính xác vào student_work, (b) sau đó mới đối chiếu với đáp án/biểu điểm từng bước để cho điểm. Áp dụng đúng CÁCH CHẤM BẮT BUỘC. feedback: nhận xét tổng quan ngắn bằng tiếng Việt. teacher_comment: lời phê 1–2 câu cuối bài (một điểm mạnh + một điều cần cố gắng, giọng động viên).`)
      + groupNote(subset) + noteReminder + ' Trả về JSON theo schema.',
  });

  const all = modelsOverride || gradingModels();
  const usage = [];
  const genOpts = { thinkingLevel: 'high', mediaResolution: 'MEDIA_RESOLUTION_HIGH', maxOutputTokens: multi ? 65536 : 32768, ...(urgent ? { urgent: true } : {}) };
  // Batch (rẻ 50%) cho chấm nền; giáo viên bấm "chấm lại" đang chờ kết quả → gọi thường (realtime).
  const useBatch = !realtime && !urgent;
  const gradeReq = (v, subset) => {
    const role = v === 1 ? 'grade1' : 'grade2';
    return {
      models: withRole(all, role),
      parts: [...partsFor(subset), gradeTask(v, subset)],
      opts: { ...genOpts, claudeEffort: claudeRoles.effortFor(role), schema: multi ? GROUP_GRADE_SCHEMA : GRADE_SCHEMA },
    };
  };
  // JSON trả về → Map(idx học sinh → kết quả đã chuẩn hóa). Claude trả toạ độ PIXEL → đổi về 0–1000 trước.
  const extract = (r, subset, plan = notePlan) => {
    const out = new Map();
    if (!multi) { out.set(subset[0].idx, { ...normalizeResult(claudePixelBoxesToNorm(r.json, subset[0].pages, r.model), maxScore, subset[0].N, plan), model: r.model, raw: r.json }); return out; }
    (Array.isArray(r.json && r.json.students) ? r.json.students : []).forEach((x) => {
      const s = subset.find((y) => y.idx === Number(x && x.student));
      if (s && !out.has(s.idx)) out.set(s.idx, { ...normalizeResult(claudePixelBoxesToNorm(x, s.pages, r.model), maxScore, s.N, plan), model: r.model, raw: x });
    });
    return out;
  };

  // ── LẦN 1 + LẦN 2: chấm độc lập cả nhóm (2 lượt gọi), cùng ưu tiên model mạnh nhất ─────────────
  const run1 = new Map();
  const run2 = new Map();
  const errs = {};
  const [s1, s2] = await generateJsonMulti([gradeReq(1, S), gradeReq(2, S)], { batch: useBatch });
  [[s1, run1, 1], [s2, run2, 2]].forEach(([s, m, v]) => {
    if (s.status === 'fulfilled') {
      usage.push({ step: `run${v}`, model: s.value.model, usage: s.value.usage, students: S.length, who: S.map((x) => x.idx) });
      extract(s.value, S).forEach((val, k) => m.set(k, val));
    } else {
      errs[v] = s.reason;
      console.error(`[AI grading] lần ${v} lỗi: ${s.reason && s.reason.message}`);
    }
  });
  // Em nào thiếu 1 lần chấm (lỗi tạm thời / AI bỏ sót em đó) → chấm bù cho đúng các em đó, 1 lượt gọi
  for (const [v, m] of [[1, run1], [2, run2]]) {
    const missing = S.filter((s) => !m.has(s.idx) && (run1.has(s.idx) || run2.has(s.idx)));
    if (!missing.length) continue;
    try {
      const req = gradeReq(v, missing);
      const r = await generateJson(req.models, req.parts, { ...req.opts, claudeBatch: useBatch });
      usage.push({ step: `run${v}`, model: r.model, usage: r.usage, students: missing.length, who: missing.map((x) => x.idx) });
      extract(r, missing).forEach((val, k) => m.set(k, val));
    } catch (err) {
      errs[v] = err;
      console.error(`[AI grading] chấm bù lần ${v} lỗi: ${err.message}`);
    }
  }

  // ── ĐỐI CHIẾU: server so từng ý; em nào có ý LỆCH thì gom chung 1 lượt gọi đối chiếu ────────────
  const per = new Map(); // idx → { r1, r2, keys, m1, m2, disputed, comparison, final, reviewModel, reviewSkipped }
  S.forEach((s) => {
    const r1 = run1.get(s.idx) || null;
    const r2 = run2.get(s.idx) || null;
    const p = { r1, r2, final: null, comparison: [], reviewModel: null, reviewSkipped: false, disputed: [] };
    if (r1 && r2) {
      // 2 lần chấm tách ý khác nhau (B5 ↔ 5a + 5b) → đưa về cùng cách tách trước khi so, tránh tính trùng 1 câu
      const [a1, a2] = alignRuns(r1.items, r2.items);
      p.m1 = new Map(a1.map((it) => [it.key, it]));
      p.m2 = new Map(a2.map((it) => [it.key, it]));
      p.keys = [...new Set([...p.m1.keys(), ...p.m2.keys()])];
      p.disputed = p.keys.filter((k) => {
        const a = p.m1.get(k), b = p.m2.get(k);
        return !a || !b || Math.abs(a.points - b.points) > 1e-9 || Math.abs(a.max_points - b.max_points) > 1e-9;
      });
      p.comparison = p.keys.map((k) => ({
        key: k,
        question: (p.m1.get(k) || p.m2.get(k)).question,
        run1_points: p.m1.has(k) ? p.m1.get(k).points : null,
        run2_points: p.m2.has(k) ? p.m2.get(k).points : null,
        final_points: null,
        analysis: p.disputed.includes(k) ? '' : 'Hai lần chấm khớp nhau.',
      }));
      if (!p.disputed.length) {
        p.reviewSkipped = true;
        p.final = r1;
        p.comparison.forEach((c) => { c.final_points = c.run1_points; });
      }
    }
    per.set(s.idx, p);
  });

  const toReview = S.filter((s) => { const p = per.get(s.idx); return p.r1 && p.r2 && p.disputed.length; });
  if (toReview.length) {
    const brief = (it) => it && ({ question: it.question, max_points: it.max_points, points: it.points, student_work: it.student_work, reason: it.reason });
    const block = (s) => {
      const p = per.get(s.idx);
      const agreed = p.keys.filter((k) => !p.disputed.includes(k)).map((k) => `${p.m1.get(k).question} (${p.m1.get(k).points}/${p.m1.get(k).max_points})`);
      return `${multi ? `HỌC SINH S${s.idx}:\n` : ''}HAI LẦN CHẤM ĐỘC LẬP ĐÃ KHỚP NHAU Ở CÁC Ý (giữ nguyên, KHÔNG cần trả về): ${agreed.join('; ') || '(không có)'}.
CÁC Ý HAI LẦN CHẤM LỆCH NHAU (cần đối chiếu):
${p.disputed.map((k) => `- ${(p.m1.get(k) || p.m2.get(k)).question}: LẦN 1 ${JSON.stringify(brief(p.m1.get(k)) || 'không liệt kê ý này')} | LẦN 2 ${JSON.stringify(brief(p.m2.get(k)) || 'không liệt kê ý này')}`).join('\n')}`;
    };
    const reviewTask = {
      text: `${toReview.map(block).join('\n\n')}

NHIỆM VỤ — ĐỐI CHIẾU VÀ CHỐT ĐIỂM CÁC Ý LỆCH${multi ? ' (làm RIÊNG cho từng học sinh ở trên)' : ''}:
1. comparison: với TỪNG ý lệch, mở lại đúng trang bài làm, đọc lại thật kỹ, đối chiếu biểu điểm và viết analysis: lần nào chấm SAI, VÌ SAO sai (đọc nhầm chữ/số, bỏ sót ý không làm, cho điểm ý học sinh không viết, áp sai biểu điểm, bỏ sót bước sai, trừ lỗi biểu điểm không có...), rồi final_points.
2. Không "chia trung bình" cho êm — điểm chốt là điểm ĐÚNG theo bài làm thật, theo THỨ TỰ ƯU TIÊN (ghi chú giáo viên trước nhất) và nguyên tắc CHẤM THOÁNG, CÓ LỢI CHO HỌC SINH (mỗi lỗi / lỗi kéo theo chỉ trừ một lần, chữ mờ/sửa đè chọn cách hiểu có lợi nếu hợp lí, không đọc được thì đánh dấu illegible=true), và phải KHỚP với analysis.
3. items: CHỈ trả về các ý lệch ở trên (đúng tên ý), với points = final_points, max_points là điểm gốc theo biểu điểm, group/kind/correct_answer/illegible đầy đủ, reason nêu rõ lý do, errors khoanh đúng chỗ sai (kèm fix ≤ 8 từ), page + box_2d chính xác. rubric_total = tổng điểm gốc của TẤT CẢ các ý trong phạm vi chấm; ghi rubric_note nếu tự chia điểm. page_order: thứ tự đúng của các trang (kèm illegible_pages, blank_pages nếu có).
4. feedback: nhận xét tổng quan ngắn bằng tiếng Việt cho cả bài. teacher_comment: lời phê 1–2 câu cuối bài (một điểm mạnh + một điều cần cố gắng, giọng động viên).${groupNote(toReview)}${noteReminder}
Trả về JSON theo schema.`,
    };
    try {
      const [rv] = await generateJsonMulti([{
        models: withRole(all, 'review'),
        parts: [...partsFor(toReview), reviewTask],
        opts: { ...genOpts, claudeEffort: claudeRoles.effortFor('review'), schema: multi ? GROUP_REVIEW_SCHEMA : REVIEW_SCHEMA },
      }], { batch: useBatch });
      if (rv.status !== 'fulfilled') throw rv.reason;
      const r = rv.value;
      usage.push({ step: 'review', model: r.model, usage: r.usage, students: toReview.length, who: toReview.map((x) => x.idx) });
      const reviewed = extract(r, toReview, null); // chỉ có các ý lệch → chưa ép điểm bài ở đây, ép sau khi ghép đủ ý
      toReview.forEach((s) => {
        const p = per.get(s.idx);
        const rvw = reviewed.get(s.idx);
        if (!rvw) return; // AI bỏ sót em này → xử lý như đối chiếu lỗi bên dưới
        p.reviewModel = r.model;
        const [ra] = alignRuns(rvw.items, p.keys.map((k) => p.m1.get(k) || p.m2.get(k)));
        const mr = new Map(ra.map((it) => [it.key, it]));
        // Ghép: ý khớp lấy theo lần 1; ý lệch lấy theo lần đối chiếu (AI quên trả ý nào → lấy lần chấm CHẶT hơn)
        const merged = p.keys.map((k) => {
          if (!p.disputed.includes(k)) return p.m1.get(k);
          if (mr.has(k)) return mr.get(k);
          const a = p.m1.get(k), b = p.m2.get(k);
          return !a ? b : !b ? a : (a.points <= b.points ? a : b);
        });
        p.final = normalizeResult({
          // normalizeResult luôn điền đủ page_order → phải xem AI có THẬT SỰ trả không, nếu không thì giữ của lần 1
          page_order: rvw.page_order_given ? rvw.page_order : p.r1.page_order,
          page_rotation: rvw.page_rotation_given ? rvw.page_rotation : p.r1.page_rotation,
          rubric_total: rvw.rubricTotal || p.r1.rubricTotal,
          rubric_note: rvw.rubric_note || p.r1.rubric_note,
          teacher_comment: rvw.teacher_comment || p.r1.teacher_comment,
          illegible_pages: rvw.illegible_pages.length ? rvw.illegible_pages : p.r1.illegible_pages,
          blank_pages: rvw.blank_pages.length ? rvw.blank_pages : p.r1.blank_pages,
          header_boxes: rvw.header_boxes || p.r1.header_boxes,
          items: merged,
          feedback: rvw.feedback || p.r1.feedback,
        }, maxScore, s.N, notePlan);
        const comps = Array.isArray(rvw.raw && rvw.raw.comparison) ? rvw.raw.comparison : [];
        const cr = new Map(comps.map((c) => [itemKey({ question: c.question }), c]));
        p.comparison.forEach((c, i) => {
          const it = merged[i];
          const fromAi = cr.get(itemKey({ question: c.question })) || cr.get(c.key);
          c.final_points = p.final.items.length === merged.length ? p.final.items[i].points : it.points;
          if (fromAi && fromAi.analysis) c.analysis = String(fromAi.analysis).slice(0, 600);
        });
      });
    } catch (err) {
      console.error(`[AI grading] đối chiếu lỗi: ${err.message}`);
    }
  }

  // Tiền Claude của 1 em (từ các lượt gọi Claude có em đó); ghi số bài + tiền vào thống kê để ước tính trung bình mỗi bài
  const claudeUsdOf = (idx) => Math.round(usage
    .filter((u) => /^claude-/.test(String(u.model || '')) && Array.isArray(u.who) && u.who.includes(idx))
    .reduce((a, u) => a + (Number(u.usage && u.usage.costUsd) || 0) / u.who.length, 0) * 10000) / 10000;
  try { require('./claudeBudget').recordSubmissions(S.filter((s) => run1.has(s.idx) || run2.has(s.idx)).map((s) => claudeUsdOf(s.idx))); } catch { /* bỏ qua */ }

  // ── Kết quả từng học sinh ───────────────────────────────────────────────────────────────────
  // Có bước nào (chấm lần 1/2, đối chiếu) không chạy trên tầng chính xác nhất → gắn cờ "nên xem lại"
  const precise = [...new Set([...preciseModels(), ...claudeRoles.allRoleModels()])];
  const fallbackUsed = [...new Set(usage.map((u) => u.model).filter((m) => m && !precise.includes(m)))];
  const usedFallback = fallbackUsed.length > 0;
  for (const s of S) {
    const p = per.get(s.idx);
    const { r1, r2 } = p;
    if (!r1 && !r2) {
      const e1 = errs[1], e2 = errs[2];
      const err = new Error(`Chấm bài thất bại (cả 2 lần chấm đều lỗi): ${(e1 || e2 || { message: 'AI không trả kết quả cho bài này' }).message}`);
      err.quota = !!(e1 && e2 && isQuotaError(e1) && isQuotaError(e2));
      // Cả 2 lần đều vướng quá tải / hết lượt (lỗi tạm) → hàng đợi hẹn lại, không tính là chấm hỏng
      err.overloaded = !err.quota && !!(e1 && e2 && (e1.overloaded || e1.quota || isQuotaError(e1)) && (e2.overloaded || e2.quota || isQuotaError(e2)));
      err.retryAt = (e1 && e1.retryAt) || (e2 && e2.retryAt) || null;
      results[s.i] = { ok: false, error: err };
      continue;
    }
    // Đối chiếu lỗi / chỉ 1 lần chấm thành công: 2 lần lệch ≤ 0,25 → lấy lần 1; lệch nhiều → lấy lần CHẤM
    // CHẶT HƠN (điểm thấp hơn) và gắn cờ để giáo viên xem lại.
    let final = p.final;
    if (!final) {
      if (r1 && r2) final = Math.abs(r1.score - r2.score) <= 0.25 ? r1 : (r1.score <= r2.score ? r1 : r2);
      else final = r1 || r2;
      const mf = final === r2 ? p.m2 : p.m1;
      p.comparison.forEach((c) => { if (c.final_points == null && mf && mf.has(c.key)) c.final_points = mf.get(c.key).points; });
    }
    // Bài nộp không tự viết tay (ảnh chụp màn hình / lời giải in sẵn / ảnh AI tạo) → 0 điểm CẢ BÀI. Chỉ khi MỌI lần chấm
    // thành công đều nhận như vậy (1 lần nghi, lần kia không → giữ điểm, gắn cờ giáo viên xem lại) để tránh cho 0 oan.
    const handVotes = s.trustHandwriting ? [] : [r1, r2].filter(Boolean);
    const notHandwritten = handVotes.length > 0 && handVotes.every((r) => r.not_handwritten);
    const notHandwrittenSuspect = !notHandwritten && handVotes.some((r) => r.not_handwritten);
    const notHandNote = (handVotes.find((r) => r.not_handwritten_note) || {}).not_handwritten_note || '';
    // Giữ bài làm THẬT (trước khi đổi 0 điểm) để làm dấu vân tay phát hiện chép bài
    const workItems = final.items;
    if (notHandwritten) {
      final = {
        ...final,
        score: 0,
        sumPts: 0,
        items: final.items.map((it) => ({ ...it, points: 0, status: 'wrong', errors: [], reason: `Bài nộp không phải bài tự viết tay trình bày${notHandNote ? ` (${notHandNote})` : ''} → 0 điểm.` })),
        feedback: NOT_HANDWRITTEN_FEEDBACK,
        teacher_comment: 'Em cần tự làm và viết tay bài làm, không nộp ảnh chụp lời giải.',
      };
    }
    // Mọi con số hiển thị (Lần 1 / Lần 2 / Chốt / trên ảnh / lưu DB) đều là điểm CẢ BÀI trên thang giáo viên đặt, cùng 1 hàm
    const totalsOf = (r) => ({ sumPts: r.sumPts, sumMax: r.sumMax, rubricTotal: r.rubricTotal });
    const wholeOf = (r) => (s.header ? s.header(totalsOf(r)) : { total: r.score, raw: r.sumPts, rawMax: r.sumMax, totalMax: maxScore, converted: !coversScale(r.sumMax, maxScore) });
    const whole = wholeOf(final);
    const t1 = r1 && wholeOf(r1).total, t2 = r2 && wholeOf(r2).total;
    const spread = r1 && r2 ? round2(Math.abs(t1 - t2)) : null;
    const extraItems = whole.converted && final.sumMax > maxScore + 0.01;
    const missingItems = final.rubricTotal > 0 && final.sumMax < final.rubricTotal - 0.01 && !coversScale(final.sumMax, maxScore);
    const reviewFailed = r1 && r2 && !p.reviewSkipped && !p.reviewModel;
    const illegibleItems = final.items.filter((it) => it.illegible).map((it) => ({ short: it.short, page: it.page }));
    const hasIllegible = illegibleItems.length > 0 || final.illegible_pages.length > 0;
    // Cộng hai lần: tổng điểm theo từng nhóm group rồi cộng lại phải bằng sumPts (sai số 0,001)
    const groupTotals = new Map();
    final.items.forEach((it) => {
      const g = it.group || '';
      groupTotals.set(g, round2((groupTotals.get(g) || 0) + it.points));
    });
    const sumByGroup = round2([...groupTotals.values()].reduce((a, b) => a + b, 0));
    const sumMismatch = Math.abs(sumByGroup - final.sumPts) > 0.001;
    if (sumMismatch) console.warn(`[AI grading] Cộng hai lần lệch điểm: sumByGroup=${sumByGroup} != sumPts=${final.sumPts}`);
    const notes = [];
    if (notHandwritten) notes.push(`Bài nộp không có trang học sinh tự viết tay (ảnh chụp màn hình / lời giải in sẵn / ảnh AI tạo)${notHandNote ? `: ${notHandNote}` : ''} → 0 điểm cả bài. Giáo viên xem lại nếu AI nhận nhầm.`);
    if (notHandwrittenSuspect) notes.push(`Một lần chấm nghi bài không phải tự viết tay (ảnh chụp màn hình / lời giải in sẵn / ảnh AI tạo)${notHandNote ? `: ${notHandNote}` : ''}, lần kia không — vẫn giữ điểm, giáo viên xem lại.`);
    if (spread == null) notes.push('Chỉ chấm được 1 lần (lần còn lại lỗi) — nên xem lại.');
    if (reviewFailed) notes.push('Lần đối chiếu không chạy được — điểm lấy theo lần chấm chặt hơn.');
    if (missingItems) notes.push(`AI chỉ liệt kê các ý có tổng ${final.sumMax}/${final.rubricTotal} điểm biểu điểm — phần thiếu tính 0 điểm, nên xem lại.`);
    if (extraItems) notes.push(`Các ý AI chấm có tổng ${final.sumMax} điểm, bài tập đặt ${maxScore} điểm cho phần này — đã quy đổi, nên xem lại số câu / điểm từng phần của bài tập.`);
    if (spread != null && spread > 1) notes.push(`Hai lần chấm lệch ${spread} điểm — nên xem lại.`);
    if (usedFallback) notes.push(`Model chấm chính (${precise.join(', ')}) quá tải / hết lượt quá lâu nên bài này chấm bằng model dự phòng (${fallbackUsed.join(', ')}, kém chính xác hơn) — nên xem lại.`);
    if (hasIllegible) {
      const illegParts = [];
      if (illegibleItems.length) illegParts.push(`ý ${illegibleItems.map((x) => x.short).join(', ')}`);
      if (final.illegible_pages.length) illegParts.push(`trang ${final.illegible_pages.join(', ')}`);
      notes.push(`Có phần không đọc được (? ở ${illegParts.join('/')}) — giáo viên xem lại.`);
    }
    const adjusted = [...new Map([r1, r2, final].flatMap((r) => (r && r.note_adjusted) || []).map((a) => [a.group, a])).values()];
    if (adjusted.length) notes.push(`AI chia điểm khác ghi chú giáo viên (${adjusted.map((a) => `Bài ${a.group.slice(1)}: ${a.from}đ → ${a.to}đ`).join(', ')}) — hệ thống đã chỉnh về đúng ghi chú.`);
    if (sumMismatch) notes.push(`Cộng điểm theo nhóm (${sumByGroup}) lệch tổng điểm (${final.sumPts}) — giáo viên xem lại.`);
    const needsTeacher = spread == null || spread > 1 || reviewFailed || missingItems || extraItems || usedFallback || hasIllegible || sumMismatch || adjusted.length > 0
      || notHandwritten || notHandwrittenSuspect;
    const review = {
      run1: r1 ? { score: t1, model: r1.model } : null,
      run2: r2 ? { score: t2, model: r2.model } : null,
      final: { score: whole.total, model: p.reviewModel || (final === r2 ? r2.model : r1 && r1.model) },
      // Tổng các câu / tổng tối đa → điểm cả bài (converted = phải quy đổi vì tổng các câu khác thang)
      total: { raw: whole.raw, raw_max: whole.rawMax, score: whole.total, max: whole.totalMax, converted: whole.converted },
      spread,
      skipped: p.reviewSkipped,
      needs_teacher: needsTeacher,
      note: notes.join(' '),
      used_fallback: usedFallback,
      not_handwritten: notHandwritten,
      not_handwritten_suspect: notHandwrittenSuspect,
      group_size: S.length, // số học sinh chấm chung 1 lượt gọi
      illegible: illegibleItems,
      rubric_note: final.rubric_note,
      comparison: p.comparison,
      usage,
      // Tiền Claude (USD, ước tính) cho RIÊNG bài này: mỗi lượt gọi chia đều cho số em trong lượt
      claude_usd: claudeUsdOf(s.idx),
    };

    // Vẽ kết quả lên ảnh bài làm (đúng thứ tự trang)
    let graded = [];
    if (s.annotatePrefix && s.N) {
      try { final = await verifyPageRotation(s.pages, final, [r1, r2]); } catch (e) { console.warn(`[AI grading] kiểm tra chiều xoay lỗi: ${e.message}`); }
      try {
        graded = await renderGradedPages(s.pages, final, {
          prefix: s.annotatePrefix,
          score: whole.total,
          maxScore,
          header: whole,
        });
      } catch (err) {
        console.error(`[AI grading] vẽ ảnh chấm lỗi: ${err.message}`);
      }
    }
    console.log(`[AI grading]${multi ? ` S${s.idx}/${S.length}` : ''} lần 1=${r1 ? `${t1} (${r1.model})` : 'lỗi'}, lần 2=${r2 ? `${t2} (${r2.model})` : 'lỗi'} → chốt ${whole.total}/${whole.totalMax}${p.reviewModel ? ` (đối chiếu ${p.reviewModel})` : ''}`);
    results[s.i] = {
      ok: true,
      score: final.score, // phần AI, trên thang phần AI
      totals: totalsOf(final), // để tính điểm cả bài (homeworkScoring.finalTotal)
      // 0 điểm CẢ BÀI (kể cả phần máy tự chấm) — hàng chờ (gradingQueue.finalize) áp dụng
      zero_all: notHandwritten ? { reason: 'not_handwritten', feedback: NOT_HANDWRITTEN_FEEDBACK, note: notHandNote } : null,
      // Dấu vân tay bài làm (dHash từng trang + nội dung từng ý) — copyCheck so với bài các bạn cùng bài tập
      fingerprint: {
        page_hashes: (s.pages || []).map((p) => p.dhash).filter(Boolean),
        items: workItems.map((it) => ({ question: it.question, kind: it.kind, status: it.status, student_work: it.student_work, errors: (it.errors || []).map((e) => e.note).filter(Boolean) })),
      },
      feedback: final.feedback,
      details: toDetails(final.items),
      // items: vị trí + kết quả từng ý (không kèm lời giải) để vẽ lại ảnh chấm mà không cần gọi AI lại
      marks: {
        pages: graded,
        review,
        items: final.items.map((it) => ({
          short: it.short,
          group: it.group,
          kind: it.kind,
          status: it.status,
          points: it.points,
          max_points: it.max_points,
          illegible: it.illegible,
          correct_answer: it.correct_answer,
          remark: it.remark,
          page: it.page,
          box_2d: it.box_2d,
          errors: it.errors,
        })),
        page_order: final.page_order,
        page_rotation: final.page_rotation,
        teacher_comment: final.teacher_comment,
        rubric_note: final.rubric_note,
        illegible_pages: final.illegible_pages,
        blank_pages: final.blank_pages,
        header_boxes: final.header_boxes,
      },
      raw: { run1: r1, run2: r2, final },
    };
  }
  return results;
}

// ── Kiểm tra lại chiều xoay trang trước khi vẽ bút đỏ ─────────────────────────────────────────────
// AI chấm hay nhầm 90° ↔ 270° (13/12/2026: Claude trả 90 cho trang phải xoay 270 → ảnh chấm ra chữ LỘN NGƯỢC, nhãn
// điểm dồn cục ở mép trang). Cho model nhẹ xem các bản xoay của CÙNG trang, hỏi bản nào chữ đứng thẳng — so sánh
// trực tiếp bằng mắt chắc hơn nhiều so với đoán "đầu dòng chữ quay về bên nào". Chỉ kiểm tra trang AI bảo phải xoay,
// trang chụp NGANG, hoặc các lượt chấm trả khác nhau. Lỗi / không chắc → giữ như AI trả.
const ORIENT_PROMPT = `Các ảnh dưới đây là CÙNG MỘT trang bài làm viết tay, chỉ khác nhau góc xoay. Ảnh nào có chữ viết ĐỨNG THẲNG, đọc được bình thường từ trái sang phải, từ trên xuống dưới (không nằm ngang, không lộn ngược)?
Chỉ trả về JSON THUẦN: {"upright": "<chữ cái của ảnh đó>"}. Không chắc thì {"upright": ""}.`;
async function verifyPageRotation(pages, final, runs) {
  if (!Array.isArray(final.page_rotation) || !Array.isArray(pages)) return final;
  const rot = [...final.page_rotation];
  let changed = false;
  for (const page of pages) {
    const i = page.index - 1;
    if (i < 0 || i >= rot.length) continue;
    const deg = Number(rot[i]) || 0;
    const disagree = runs.filter(Boolean).some((r) => Array.isArray(r.page_rotation) && (Number(r.page_rotation[i]) || 0) !== deg);
    const landscape = page.width > page.height * 1.1;
    // Hướng dòng chữ đo trực tiếp trên ảnh (không tốn lượt AI): bắt trang vở xoay ngang nằm trong KHUNG ẢNH DỌC
    // mà cả 2 lượt chấm đều trả 0° (20/12/2026: ảnh chấm ra chữ nằm dọc, bút đỏ vẽ ngang)
    let dir = null;
    try { dir = await textLineDirection(page); } catch { dir = null; }
    const conflict = !!dir && ((dir === 'vertical') !== (deg % 180 !== 0));
    if (!deg && !disagree && !landscape && !conflict) continue;
    // Bản AI chọn + bản xoay thêm 180°; trang chụp ngang / dòng chữ nằm dọc mà AI chọn 0/180 → thêm cả 2 hướng đứng
    const cands = [deg, (deg + 180) % 360];
    if ((landscape || conflict) && deg % 180 === 0) cands.push(90, 270);
    else if (conflict) cands.push(0, 180);
    const letters = ['A', 'B', 'C', 'D'];
    try {
      const imgs = [];
      for (const d of cands) imgs.push(await orientationPreview(page, d));
      const parts = [{ text: ORIENT_PROMPT }];
      imgs.forEach((b, k) => { parts.push({ text: `Ảnh ${letters[k]}:` }, { inlineData: { data: b.toString('base64'), mimeType: 'image/jpeg' } }); });
      const r = await generateJson(liteModels(), parts, { thinkingLevel: 'low', claudeEffort: claudeRoles.effortFor('light'), temperature: 0, maxOutputTokens: 256 });
      const k = letters.indexOf(String((r.json && r.json.upright) || '').trim().toUpperCase().slice(0, 1));
      if (k > 0 && k < cands.length) {
        console.log(`[AI grading] trang ${page.index}: AI chấm bảo xoay ${deg}° nhưng kiểm tra lại (${r.model}) chữ đứng thẳng khi xoay ${cands[k]}° → sửa`);
        rot[i] = cands[k];
        changed = true;
      }
    } catch (e) {
      console.warn(`[AI grading] không kiểm tra lại được chiều xoay trang ${page.index}: ${e.message}`);
    }
  }
  return changed ? { ...final, page_rotation: rot } : final;
}

// Chấm 1 bài (giáo viên bấm "chấm lại", bài thi thử...): nhóm 1 học sinh.
async function gradeSubmission(answerFilePath, submissionFilePaths, maxScore = 10, gradingNote = '', opts = {}) {
  const { partsConfig = null, scope = null, studentAnswers = null, annotatePrefix = null, models = null, realtime = false, urgent = false, lessons = [], hints = [], header = null, trustHandwriting = false } = opts;
  const [r] = await gradeGroup(
    { answerFilePath, maxScore, gradingNote, partsConfig, scope, models, realtime, urgent, lessons, hints },
    [{ files: submissionFilePaths, studentAnswers, annotatePrefix, header, trustHandwriting }],
  );
  if (!r.ok) throw r.error;
  return r;
}

// ── Đọc FILE ĐÁP ÁN để trích đáp án (key) các câu objective giáo viên để trống ──────────
// cfg: parts_config đã parse. missing: { multiple_choice:[idx], true_false:[idx], short_answer:[idx] }
// Trả về { multiple_choice:['A',...], true_false:[['T','F','T','F'],...], short_answer:['12',...] }
async function extractAnswerKey(answerFilePath, cfg, missing) {
  if (!answerFilePath || !fs.existsSync(answerFilePath)) throw new Error('Không có file đáp án để AI đọc');

  const wants = [];
  if (partEnabled(cfg, 'multiple_choice') && missing.multiple_choice && missing.multiple_choice.length) {
    wants.push(`- "multiple_choice": mảng ${cfg.multiple_choice.count} phần tử, mỗi phần tử là 1 chữ "A"/"B"/"C"/"D" — đáp án đúng của câu 1..${cfg.multiple_choice.count} (đúng thứ tự).`);
  }
  if (partEnabled(cfg, 'true_false') && missing.true_false && missing.true_false.length) {
    wants.push(`- "true_false": mảng ${cfg.true_false.count} phần tử, mỗi phần tử là mảng 4 giá trị "T"(Đúng)/"F"(Sai) cho 4 ý a,b,c,d của câu đó (đúng thứ tự câu 1..${cfg.true_false.count}).`);
  }
  if (partEnabled(cfg, 'short_answer') && missing.short_answer && missing.short_answer.length) {
    wants.push(`- "short_answer": mảng ${cfg.short_answer.count} phần tử, mỗi phần tử là đáp án ngắn (chuỗi) của câu 1..${cfg.short_answer.count} (đúng thứ tự).`);
  }
  if (wants.length === 0) return {};

  const prompt = `Đây là FILE ĐÁP ÁN (có thể là bảng đáp án, hoặc bài giải đầy đủ) của một đề kiểm tra.
Hãy ĐỌC THẬT KỸ toàn bộ tài liệu và TRÍCH ra ĐÁP ÁN ĐÚNG CUỐI CÙNG của các phần khách quan sau.
Chỉ trả về JSON THUẦN (không kèm giải thích, không markdown), gồm ĐÚNG các khóa dưới đây:
${wants.join('\n')}

Yêu cầu BẮT BUỘC:
- Đáp án có thể nằm trong bảng tô đậm, ô đáp án, dòng "Đáp án:", hoặc suy ra từ lời giải — hãy tìm cho ra.
- Giữ ĐÚNG THỨ TỰ câu: phần tử thứ 0 = câu 1, thứ 1 = câu 2, ...
- Trắc nghiệm: mỗi câu chỉ 1 chữ in hoa "A"/"B"/"C"/"D".
- Đúng/Sai: mỗi câu là mảng 4 phần tử cho ý a,b,c,d; dùng "T" nếu ý đó ĐÚNG, "F" nếu ý đó SAI.
- Trả lời ngắn: ghi đúng đáp án (số/biểu thức) như trong file.
- Câu nào THỰC SỰ không tìm thấy đáp án thì để null tại vị trí đó (đừng đoán bừa).`;

  const r = await generateJson(liteModels(), [{ text: prompt }, buildInlinePart(answerFilePath)], { thinkingLevel: 'low', claudeEffort: claudeRoles.effortFor('light'), temperature: 0.1, maxOutputTokens: 4096 });
  const out = normalizeExtractedKey(r.json, cfg);
  const cnt = (a) => (Array.isArray(a) ? a.filter((x) => x != null).length : 0);
  console.log(`[aiGrading] Trích đáp án từ file (${r.model}): TN=${cnt(out.multiple_choice)} ĐS=${cnt(out.true_false)} TLN=${cnt(out.short_answer)}`);
  return out;
}

// ── "Quy chuẩn nhận xét" (rubric): 1 câu mô tả chủ đề của đề, tạo 1 lần khi giáo viên lưu đáp án ─────
async function generateFeedbackRubric(answerFilePath) {
  if (!answerFilePath || !fs.existsSync(answerFilePath)) return null;

  const prompt = `Đây là FILE ĐÁP ÁN (bảng đáp án hoặc bài giải đầy đủ) của một đề bài tập.
NHIỆM VỤ: đọc khái quát toàn bộ tài liệu và cho biết chủ đề/nội dung/dạng bài CHÍNH của cả đề, viết ĐÚNG 1 CÂU NGẮN GỌN (dưới 25 từ, tiếng Việt). Câu này sẽ được dùng để tự động nhắc học sinh kiểu "cần cẩn thận hơn khi làm các dạng bài về ...", nên hãy viết sao cho ghép được sau cụm đó (ví dụ: "phương trình bậc hai và định lý Vi-ét", "hình học tọa độ trong mặt phẳng").

Chỉ trả về JSON THUẦN (không kèm giải thích, không markdown): {"overview": "<câu mô tả>"}`;

  const r = await generateJson(liteModels(), [{ text: prompt }, buildInlinePart(answerFilePath)], { thinkingLevel: 'low', claudeEffort: claudeRoles.effortFor('light'), temperature: 0.1, maxOutputTokens: 1024 });
  const overview = String((r.json && r.json.overview) || '').trim().slice(0, 150);
  console.log(`[aiGrading] Đã tạo quy chuẩn nhận xét (${r.model}): "${overview}"`);
  return overview ? { overview } : null;
}

// Chuẩn hóa kết quả AI trả về → đúng kiểu mong đợi cho từng phần.
function normalizeExtractedKey(parsed, cfg) {
  const out = {};
  if (partEnabled(cfg, 'multiple_choice') && Array.isArray(parsed.multiple_choice)) {
    out.multiple_choice = parsed.multiple_choice.map((v) => {
      const c = String(v == null ? '' : v).trim().toUpperCase().charAt(0);
      return /[ABCD]/.test(c) ? c : null;
    });
  }
  if (partEnabled(cfg, 'true_false') && Array.isArray(parsed.true_false)) {
    out.true_false = parsed.true_false.map((row) => {
      if (!Array.isArray(row)) return null;
      const r = row.slice(0, 4).map((v) => (String(v == null ? '' : v).trim().toUpperCase().startsWith('T') ? 'T' : (String(v).trim().toUpperCase().startsWith('F') ? 'F' : null)));
      return r.length === 4 && r.every((x) => x) ? r : null;
    });
  }
  if (partEnabled(cfg, 'short_answer') && Array.isArray(parsed.short_answer)) {
    out.short_answer = parsed.short_answer.map((v) => (v == null ? null : String(v).trim()));
  }
  return out;
}

module.exports = { claudePixelBoxesToNorm, coversScale, gradingScope, liteModels, withRole, gradeSubmission, gradeGroup, verifyPageRotation, extractAnswerKey, generateFeedbackRubric, normalizeResult, gradingModels, strongModels, fallbackModels, preciseModels, BANNED_MODELS };
