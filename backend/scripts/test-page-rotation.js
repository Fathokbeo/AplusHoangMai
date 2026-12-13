// Ảnh chấm: kiểm tra lại chiều xoay trang (AI hay nhầm 90 ↔ 270 → chữ lộn ngược) + nhãn điểm không đè nhau khi trang chật.
// Chạy: node scripts/test-page-rotation.js   (không gọi AI thật: thay generateJson bằng hàm giả)
const assert = require('assert');
const path = require('path');
const { createCanvas } = require('@napi-rs/canvas');

const gcPath = require.resolve('../src/services/geminiClient');
const calls = [];
let answer = 'B';
require.cache[gcPath] = { id: gcPath, filename: gcPath, loaded: true, exports: {
  generateJson: async (models, parts) => { calls.push(parts.filter((p) => p.inlineData).length); return { json: { upright: answer }, model: 'fake-lite' }; },
  generateJsonMulti: async () => { throw new Error('không dùng'); },
  isQuotaError: () => false,
} };
const { verifyPageRotation } = require('../src/services/aiGrading');
const { findSpot } = require('../src/services/gradingPages');

const jpeg = (w, h) => { const c = createCanvas(w, h); const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, w, h); g.fillStyle = '#000'; g.fillRect(10, 10, 40, 8); return c.toBuffer('image/jpeg', 80); };
const portrait = { index: 1, width: 600, height: 800, jpeg: jpeg(600, 800) };
const landscape = { index: 2, width: 800, height: 600, jpeg: jpeg(800, 600) };

(async () => {
  // 1) AI bảo 90, kiểm tra lại thấy bản xoay thêm 180 (B) mới đứng thẳng → 270
  answer = 'B'; calls.length = 0;
  let f = await verifyPageRotation([landscape], { page_rotation: [0, 90] }, []);
  assert.deepStrictEqual(f.page_rotation, [0, 270]); assert.deepStrictEqual(calls, [2]);

  // 2) AI đúng (A) → giữ nguyên, trả lại đúng object cũ
  answer = 'A'; const keep = { page_rotation: [90] };
  f = await verifyPageRotation([{ ...landscape, index: 1 }], keep, []);
  assert.strictEqual(f, keep);

  // 3) Trang dọc, AI bảo 0, 2 lượt cùng 0 → không gọi kiểm tra
  calls.length = 0;
  f = await verifyPageRotation([portrait], { page_rotation: [0] }, [{ page_rotation: [0] }, { page_rotation: [0] }]);
  assert.deepStrictEqual(f.page_rotation, [0]); assert.strictEqual(calls.length, 0);

  // 4) Trang dọc nhưng 2 lượt lệch nhau (0 vs 180) → kiểm tra; trả B → 180
  answer = 'B'; calls.length = 0;
  f = await verifyPageRotation([portrait], { page_rotation: [0] }, [{ page_rotation: [0] }, { page_rotation: [180] }]);
  assert.deepStrictEqual(f.page_rotation, [180]); assert.deepStrictEqual(calls, [2]);

  // 5) Trang ngang AI bảo 0 → cho xem 4 hướng (0,180,90,270); trả D → 270
  answer = 'D'; calls.length = 0;
  f = await verifyPageRotation([{ ...landscape, index: 1 }], { page_rotation: [0] }, []);
  assert.deepStrictEqual(f.page_rotation, [270]); assert.deepStrictEqual(calls, [4]);

  // 6) Không chắc / trả linh tinh → giữ như AI
  answer = ''; f = await verifyPageRotation([{ ...landscape, index: 1 }], { page_rotation: [90] }, []);
  assert.deepStrictEqual(f.page_rotation, [90]);

  // 7) findSpot: quanh chỗ muốn đặt đã kín nhãn → tìm chỗ khác trên trang, KHÔNG đè lên nhãn đã có
  const W = 600, H = 800;
  const inkMap = { isInkFree: (x, y) => y < 700 ? false : true }; // chỉ dải dưới cùng sạch mực
  const placed = [{ x: 0, y: 700, w: 300, h: 100 }];
  const pos = findSpot(inkMap, W, H, 120, 40, 100, 740, placed);
  const overlaps = placed.some((p) => pos.x < p.x + p.w && pos.x + 120 > p.x && pos.y < p.y + p.h && pos.y + 40 > p.y);
  assert.ok(!overlaps, `nhãn bị đè: ${JSON.stringify(pos)}`);
  assert.ok(pos.y >= 700, 'vẫn ưu tiên chỗ sạch mực');

  // 8) Cả trang kín mực → vẫn không chồng lên nhãn khác
  const allInk = { isInkFree: () => false };
  const pos2 = findSpot(allInk, W, H, 120, 40, 100, 100, [{ x: 0, y: 0, w: 600, h: 300 }]);
  assert.ok(pos2.y >= 300 - 4, `đè nhãn: ${JSON.stringify(pos2)}`);

  console.log('ảnh chấm: kiểm tra chiều xoay + nhãn không đè nhau: tất cả test ĐẠT');
})().catch((e) => { console.error(e); process.exit(1); });
