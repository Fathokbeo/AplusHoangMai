// HỢP ĐỒNG — chỉ gửi cho AI các trang ĐÁP ÁN cần chấm (thay vì cả file PDF dài). KHÔNG sửa file này khi cài đặt.
// Chạy: node scripts/test-answer-key-pages.js   (không gọi AI thật; PDF thử tự tạo trong scratch)
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const akp = require('../src/services/answerKeyPages');
const claude = require('../src/services/claudeClient');

// PDF tối giản N trang, mỗi trang 1 dòng chữ (ASCII) — đủ để pdf-parse đọc chữ + vẽ trang
function makePdf(lines) {
  const objs = [];
  const add = (s) => { objs.push(s); return objs.length; };
  const font = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const kids = [];
  const pagesId = lines.length * 2 + 2; // id của /Pages (thêm sau cùng)
  for (const t of lines) {
    const stream = `BT /F1 24 Tf 72 700 Td (${t}) Tj ET`;
    const c = add(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
    kids.push(add(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Contents ${c} 0 R /Resources << /Font << /F1 ${font} 0 R >> >> >>`));
  }
  const pages = add(`<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`);
  assert.strictEqual(pages, pagesId);
  const cat = add(`<< /Type /Catalog /Pages ${pages} 0 R >>`);
  let out = '%PDF-1.4\n';
  const offs = [];
  objs.forEach((o, i) => { offs.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root ${cat} 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(out, 'latin1');
}

(async () => {
  // ── decidePages: quy tắc an toàn (null = gửi CẢ file như cũ) ───────────────────────────────
  const texts20 = Array.from({ length: 20 }, (_, i) => (i === 17 ? 'Cau 22 loi giai ... Cau 23' : i === 18 ? 'Cau 24 loi giai' : `Ly thuyet trang ${i + 1}`));
  const L = (...a) => a;
  // chọn 18,19 → thêm trang kế sau trang cuối (lời giải hay tràn sang): 18,19,20
  assert.deepStrictEqual(akp.decidePages({ total: 20, picked: [19, 18, 18], labels: L('Câu 22', 'Câu 23', 'Câu 24'), pageTexts: texts20 }), [18, 19, 20]);
  // khoảng trống 1 trang giữa 2 trang chọn → lấp luôn
  assert.deepStrictEqual(akp.decidePages({ total: 20, picked: [10, 12], labels: [], pageTexts: [] }), [10, 11, 12, 13]);
  // số trang ngoài phạm vi bị bỏ; không còn gì → null
  assert.strictEqual(akp.decidePages({ total: 20, picked: [0, 25, -1], labels: [], pageTexts: [] }), null);
  assert.strictEqual(akp.decidePages({ total: 20, picked: [], labels: [], pageTexts: [] }), null);
  // file ngắn (< 4 trang) → không cắt
  assert.strictEqual(akp.decidePages({ total: 3, picked: [2], labels: [], pageTexts: [] }), null);
  // chọn ≥ 60% số trang → không đáng cắt
  assert.strictEqual(akp.decidePages({ total: 10, picked: [1, 2, 3, 4, 5, 6], labels: [], pageTexts: [] }), null);
  // PDF có chữ mà nhãn câu cần chấm KHÔNG có trên trang đã chọn → AI chọn nhầm → null (gửi cả file)
  assert.strictEqual(akp.decidePages({ total: 20, picked: [3, 4], labels: L('Câu 22'), pageTexts: texts20 }), null);
  // so nhãn không phân biệt dấu / hoa thường / khoảng trắng ("Câu 22" khớp "Cau  22")
  assert.deepStrictEqual(akp.decidePages({ total: 20, picked: [18], labels: L('câu 22'), pageTexts: texts20 }), [18, 19]);
  // PDF scan (không có chữ) → không kiểm được nhãn → tin lựa chọn
  assert.deepStrictEqual(akp.decidePages({ total: 20, picked: [18], labels: L('Câu 22'), pageTexts: Array(20).fill('') }), [18, 19]);
  console.log('  ✓ decidePages');

  // ── PDF thật: đọc chữ từng trang, chọn trang, vẽ ra ảnh ─────────────────────────────────
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'akp-'));
  const pdf = path.join(dir, 'dapan.pdf');
  fs.writeFileSync(pdf, makePdf(Array.from({ length: 12 }, (_, i) => (i === 9 ? 'Cau 22 va Cau 23 loi giai' : i === 10 ? 'Cau 24 loi giai' : `Ly thuyet ${i + 1}`))));
  const pt = await akp.pdfPageTexts(pdf);
  assert.strictEqual(pt.length, 12);
  assert.ok(/Cau 22/.test(pt[9]) && /Cau 24/.test(pt[10]), JSON.stringify(pt));
  console.log('  ✓ pdfPageTexts');

  const calls = [];
  const fakeAi = async (models, parts, opts) => {
    calls.push({ models, parts, opts });
    return { json: { pages: [10, 11], questions: [{ label: 'Câu 22', page: 10 }, { label: 'Câu 23', page: 10 }, { label: 'Câu 24', page: 11 }] }, model: models[0] };
  };
  const mem = new Map(); // thay DB: bộ nhớ đệm lựa chọn theo (file + phạm vi chấm)
  const ctx = '\nCHỈ CHẤM CÁC PHẦN SAU: TỰ LUẬN\nGHI CHÚ: Câu 22; 23; 24 chấm mỗi câu 1 điểm';
  const parts = await akp.answerKeyParts(pdf, { contextText: ctx, generateJson: fakeAi, models: ['gemini-3.5-flash-lite'], store: mem });
  assert.ok(Array.isArray(parts), 'phải trả parts');
  const imgs = parts.filter((p) => p.inlineData);
  assert.strictEqual(imgs.length, 3, 'trang 10, 11 + trang kế 12');
  assert.ok(imgs.every((p) => p.inlineData.mimeType === 'image/jpeg' && p.inlineData.data.length > 1000));
  const txt = parts.filter((p) => typeof p.text === 'string').map((p) => p.text).join('\n');
  assert.ok(/10/.test(txt) && /12 trang/.test(txt), 'ghi rõ trích trang nào / file gốc bao nhiêu trang: ' + txt);
  assert.strictEqual(calls.length, 1);
  assert.ok(calls[0].parts.some((p) => p.inlineData && p.inlineData.mimeType === 'application/pdf'), 'gửi PDF gốc cho model nhẹ để chọn trang');
  assert.ok(calls[0].parts.some((p) => typeof p.text === 'string' && p.text.includes('Câu 22; 23; 24')), 'gửi kèm phạm vi chấm + ghi chú GV');
  // Lần 2 cùng file + cùng phạm vi → dùng lại lựa chọn, KHÔNG gọi AI nữa
  const parts2 = await akp.answerKeyParts(pdf, { contextText: ctx, generateJson: fakeAi, models: ['x'], store: mem });
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(parts2.filter((p) => p.inlineData).length, 3);
  // AI chọn nhầm trang (nhãn không có trên trang) → null (người gọi gửi cả file)
  const wrongAi = async () => ({ json: { pages: [2], questions: [{ label: 'Câu 22', page: 2 }] }, model: 'm' });
  assert.strictEqual(await akp.answerKeyParts(pdf, { contextText: ctx + ' (khác)', generateJson: wrongAi, models: ['m'], store: new Map() }), null);
  // AI lỗi → null, không ném lỗi
  assert.strictEqual(await akp.answerKeyParts(pdf, { contextText: ctx, generateJson: async () => { throw new Error('429'); }, models: ['m'], store: new Map() }), null);
  // Không phải PDF → null
  const jpg = path.join(dir, 'a.jpg'); fs.writeFileSync(jpg, Buffer.from([0xff, 0xd8, 0xff]));
  assert.strictEqual(await akp.answerKeyParts(jpg, { contextText: ctx, generateJson: fakeAi, models: ['m'], store: new Map() }), null);
  console.log('  ✓ answerKeyParts');

  // ── Gửi theo lô (Batch API): bỏ hết cache_control (ghi cache +25% giá mà lô gần như không đọc lại) ──
  const params = { model: 'claude-sonnet-5-5', messages: [{ role: 'user', content: [
    { type: 'text', text: 'a', cache_control: { type: 'ephemeral' } },
    { type: 'image', source: {}, cache_control: { type: 'ephemeral' } },
    { type: 'text', text: 'b' },
  ] }], system: [{ type: 'text', text: 's', cache_control: { type: 'ephemeral' } }] };
  const stripped = claude.stripCacheControl(params);
  assert.ok(!JSON.stringify(stripped).includes('cache_control'), JSON.stringify(stripped));
  assert.ok(JSON.stringify(params).includes('cache_control'), 'không sửa object gốc');
  console.log('  ✓ stripCacheControl');

  fs.rmSync(dir, { recursive: true, force: true });
  console.log('trích trang đáp án cần chấm: tất cả test ĐẠT');
})().catch((e) => { console.error(e); process.exit(1); });
