// Toạ độ khoanh lỗi / gạch chân khi chấm bằng Claude: Claude trả PIXEL (prompt đã đổi), hệ thống đổi về 0–1000.
// Chạy: node scripts/test-claude-coords.js   (không gọi AI)
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { createCanvas } = require('@napi-rs/canvas');
const cc = require('../src/services/claudeClient');
const { claudePixelBoxesToNorm } = require('../src/services/aiGrading');
const { preparePages } = require('../src/services/gradingPages');

(async () => {
  // 1) Kích thước Claude xử lý — khớp ví dụ trong tài liệu Anthropic
  assert.deepStrictEqual(cc.processedImageSize(1075, 1520, { maxEdge: 1568, maxTokens: 1568 }), [924, 1307]);
  assert.deepStrictEqual(cc.processedImageSize(1500, 2000, cc.imageLimits('claude-sonnet-5-5')), [1500, 2000]);
  assert.deepStrictEqual(cc.imageLimits('claude-haiku-4-5-20251001'), { maxEdge: 1568, maxTokens: 1568 });
  console.log('  ✓ kích thước ảnh Claude xử lý (tầng thường / độ phân giải cao)');

  // 2) Prompt & schema gửi Claude: "thang 0–1000" → toạ độ PIXEL; Gemini giữ nguyên
  const txt = cc.toClaudeContent([{ text: 'box_2d = [ymin, xmin, ymax, xmax] thang 0–1000 theo chiều cao' }])[0].text;
  assert.ok(/PIXEL/.test(txt) && !/0–1000/.test(txt), txt);
  const sch = cc.toJsonSchema({ type: 'ARRAY', description: '[ymin, xmin, ymax, xmax] thang 0-1000 bao phần bài làm' });
  assert.ok(/PIXEL/.test(sch.description));
  console.log('  ✓ prompt/schema gửi Claude xin toạ độ pixel');

  // 3) Đổi pixel → 0–1000 theo đúng trang (trang 1: 1500×2000, trang 2: 1000×1000)
  const pages = [{ width: 1500, height: 2000 }, { width: 1000, height: 1000 }];
  const raw = {
    items: [{ page: 1, box_2d: [426, 150, 500, 1200], errors: [{ page: 1, box_2d: [1300, 75, 1400, 1500], note: 'x' }] },
      { page: 2, box_2d: [100, 200, 300, 400], errors: [] }],
    header_boxes: { page: 1, score_box: [100, 1200, 300, 1450], comment_box: [0, 0, 0, 0] },
  };
  const out = claudePixelBoxesToNorm(raw, pages, 'claude-sonnet-5-5');
  assert.deepStrictEqual(out.items[0].box_2d, [213, 100, 250, 800]);
  assert.deepStrictEqual(out.items[0].errors[0].box_2d, [650, 50, 700, 1000]);
  assert.deepStrictEqual(out.items[1].box_2d, [100, 200, 300, 400]);
  assert.deepStrictEqual(out.header_boxes.score_box, [50, 800, 150, 967]);
  // Gemini → giữ nguyên
  assert.strictEqual(claudePixelBoxesToNorm(raw, pages, 'gemini-3.8-flash'), raw);
  // Trang không có / box hỏng → giữ nguyên, không ném lỗi
  const odd = claudePixelBoxesToNorm({ items: [{ page: 9, box_2d: [1, 2, 3, 4] }, { page: 1, box_2d: ['a'] }] }, pages, 'claude-opus-5-5');
  assert.deepStrictEqual(odd.items[0].box_2d, [1, 2, 3, 4]);
  console.log('  ✓ đổi toạ độ pixel → 0–1000 theo đúng trang; Gemini giữ nguyên');

  // 4) Trang ảnh vượt giới hạn Claude (2000×2000) được thu nhỏ trước khi gửi → nhãn trang ghi đúng kích thước Claude thấy
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coords-'));
  const f = path.join(dir, 'sq.jpg');
  const c = createCanvas(2000, 2000); const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, 2000, 2000);
  fs.writeFileSync(f, c.toBuffer('image/jpeg', 80));
  process.env.GRADING_IMAGE_IN_PROCESS = '1';
  const [pg] = await preparePages([f]);
  assert.deepStrictEqual([pg.width, pg.height], [1932, 1932]);
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('  ✓ trang 2000×2000 thu về 1932×1932 (Claude không tự thu nhỏ)');

  console.log('toạ độ chấm bằng Claude: tất cả test ĐẠT');
})().catch((e) => { console.error(e); process.exit(1); });
