// Kiểm tra vẽ bút đỏ: objectiveBoxUsable, findSpot có maxR, inferGroup "TL", và nối dải trắng khi trang dày chữ.
// Chạy: node scripts/test-graded-marks.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { createCanvas, loadImage } = require('@napi-rs/canvas');

const {
  findSpot,
  objectiveBoxUsable,
  inferGroup,
  renderGradedPages,
  removeGradedFiles,
  GRADED_DIR,
} = require('../src/services/gradingPages');

// 1) objectiveBoxUsable
{
  const essayOk = { kind: 'essay', status: 'correct', page: 1, box_2d: [200, 100, 600, 900] };
  const essayMiss = { kind: 'essay', status: 'missing', page: 1, box_2d: [650, 100, 800, 900] };
  const essayOtherPage = { kind: 'essay', status: 'partial', page: 2, box_2d: [50, 50, 180, 900] };
  const items = [essayOk, essayMiss, essayOtherPage];

  // Box hợp lệ, gọn, không nằm trong tự luận
  assert.strictEqual(objectiveBoxUsable({ kind: 'objective', page: 1, box_2d: [100, 100, 140, 220] }, items), true);
  // Ranh giới cao = 60, rộng = 400 vẫn hợp lệ
  assert.strictEqual(objectiveBoxUsable({ kind: 'objective', page: 1, box_2d: [100, 100, 160, 500] }, items), true);
  // Box không hợp lệ
  assert.strictEqual(objectiveBoxUsable({ kind: 'objective', page: 1, box_2d: null }, items), false);
  assert.strictEqual(objectiveBoxUsable({ kind: 'objective', page: 1, box_2d: [10, 10, 11, 11] }, items), false);
  // Quá cao (> 60) hoặc quá rộng (> 400)
  assert.strictEqual(objectiveBoxUsable({ kind: 'objective', page: 1, box_2d: [100, 100, 161, 200] }, items), false);
  assert.strictEqual(objectiveBoxUsable({ kind: 'objective', page: 1, box_2d: [100, 100, 140, 501] }, items), false);
  // Tâm nằm trong ý tự luận (khác missing) cùng trang → false
  assert.strictEqual(objectiveBoxUsable({ kind: 'objective', page: 1, box_2d: [300, 200, 340, 300] }, items), false);
  // Tâm nằm trong ý tự luận missing cùng trang → vẫn true
  assert.strictEqual(objectiveBoxUsable({ kind: 'objective', page: 1, box_2d: [700, 200, 740, 300] }, items), true);
  // Tâm nằm trong ý tự luận ở trang KHÁC → vẫn true
  assert.strictEqual(objectiveBoxUsable({ kind: 'objective', page: 1, box_2d: [80, 100, 120, 200] }, items), true);
}

// 2) findSpot có maxR: không nhảy ra ngoài bán kính; báo clean đúng
{
  const W = 800, H = 1000;
  const maxR = 70; // ~7% chiều cao
  const px = 400, py = 400;

  // Chỗ prefer sạch mực → clean=true ngay tại prefer
  const emptyInk = { isInkFree: () => true };
  const pClean = findSpot(emptyInk, W, H, 80, 24, px, py, [], maxR);
  assert.strictEqual(pClean.x, px);
  assert.strictEqual(pClean.y, py);
  assert.strictEqual(pClean.clean, true);

  // Quanh prefer toàn mực, chỉ góc trên trái sạch mực (cách > maxR) → có maxR phải ở trong bán kính, clean=false
  const farCleanInk = { isInkFree: (x, y) => x < 100 && y < 100 };
  const pBounded = findSpot(farCleanInk, W, H, 80, 24, px, py, [], maxR);
  assert.strictEqual(pBounded.clean, false);
  assert.ok(Math.hypot(pBounded.x - px, pBounded.y - py) <= maxR, `vượt maxR: ${JSON.stringify(pBounded)}`);

  // Chỗ prefer bị nhãn khác chiếm + toàn mực → chọn chỗ gần nhất trong maxR không chồng nhãn, clean=false
  const placed = [{ x: px - 10, y: py - 10, w: 100, h: 44 }];
  const pAvoid = findSpot(farCleanInk, W, H, 80, 24, px, py, placed, maxR);
  assert.strictEqual(pAvoid.clean, false);
  assert.ok(Math.hypot(pAvoid.x - px, pAvoid.y - py) <= maxR, `vượt maxR khi né nhãn: ${JSON.stringify(pAvoid)}`);
  const overlaps = placed.some((p) => pAvoid.x < p.x + p.w && pAvoid.x + 80 > p.x && pAvoid.y < p.y + p.h && pAvoid.y + 24 > p.y);
  assert.ok(!overlaps, `chồng nhãn đã đặt: ${JSON.stringify(pAvoid)}`);

  // Không truyền maxR → tìm khắp trang đến chỗ sạch (clean=true)
  const pGlobal = findSpot(farCleanInk, W, H, 60, 24, px, py, []);
  assert.strictEqual(pGlobal.clean, true);
  assert.ok(pGlobal.x < 100 && pGlobal.y < 100);
}

// 3) inferGroup với "TL" / "Tự luận"
{
  assert.strictEqual(inferGroup({ group: 'TL', short: '4a' }), 'B4');
  assert.strictEqual(inferGroup({ group: 'Tự luận', short: '4b' }), 'B4');
  assert.strictEqual(inferGroup({ group: 'tự luận', short: 'II.1' }), 'BII');
  assert.strictEqual(inferGroup({ group: 'B3', short: '3a' }), 'B3');
  assert.strictEqual(inferGroup({ group: 'TLN', short: 'TLN2' }), 'TLN');
}

// 4) Vẽ thật 1 trang tổng hợp dày chữ: kiểm ảnh nối dải trắng cao hơn gốc + có mực đỏ ở dải nối
(async () => {
  const W = 800, H = 1100;
  const c = createCanvas(W, H);
  const g = c.getContext('2d');
  g.fillStyle = '#fff';
  g.fillRect(0, 0, W, H);
  // Phủ kín các dòng chữ đen dày khắp trang để không còn chỗ sạch cho khối chi tiết và lời phê
  g.fillStyle = '#111';
  for (let y = 16; y < H - 16; y += 22) {
    g.fillRect(20, y, W - 40, 10);
  }
  const pageJpeg = c.toBuffer('image/jpeg', 85);
  c.width = 1; c.height = 1;

  const prefix = `test_marks_${process.pid}_${Date.now()}`;
  let rendered = [];
  try {
    const pages = [{ index: 1, file: 'dense.jpg', filePage: 1, width: W, height: H, jpeg: pageJpeg }];
    const final = {
      page_order: [1],
      page_rotation: [0],
      items: [
        { kind: 'objective', group: 'TN', short: 'TN1', status: 'correct', points: 0.25, max_points: 0.25, page: 1, box_2d: [60, 60, 95, 160] },
        { kind: 'objective', group: 'TN', short: 'TN2', status: 'wrong', points: 0, max_points: 0.25, correct_answer: 'C', page: 1, box_2d: [60, 200, 95, 300] },
        { kind: 'objective', group: 'TN', short: 'TN3', status: 'wrong', points: 0, max_points: 0.25, correct_answer: 'B', page: 1, box_2d: [60, 350, 95, 850] }, // rộng > 400 → không vẽ tại chỗ
        { kind: 'objective', group: 'ĐS', short: 'ĐS1', status: 'missing', points: 0, max_points: 1, correct_answer: 'S Đ S Đ', page: 1, box_2d: [120, 60, 155, 220] },
        { kind: 'essay', group: 'TL', short: '1a', status: 'correct', points: 1, max_points: 1, page: 1, box_2d: [220, 60, 360, 720] },
        {
          kind: 'essay', group: 'TL', short: '1b', status: 'partial', points: 0.5, max_points: 1, remark: 'thiếu kết luận',
          page: 1, box_2d: [380, 60, 540, 720],
          errors: [{ page: 1, box_2d: [420, 120, 450, 300], fix: 'đổi dấu' }],
        },
        { kind: 'essay', group: 'TL', short: '2a', status: 'missing', points: 0, max_points: 1, page: 1, box_2d: [600, 60, 720, 700] }, // có mực → không gạch, vào tóm tắt
      ],
      teacher_comment: 'Bài làm cẩn thận, chú ý trình bày kết luận ở câu 1b và hoàn thành câu 2a.',
    };
    rendered = await renderGradedPages(pages, final, {
      prefix,
      score: 9.75,
      maxScore: 10,
      header: { total: 9.75, totalMax: 10, converted: true, rawMax: 7.5 },
    });
    assert.strictEqual(rendered.length, 1);
    const outPath = path.join(GRADED_DIR, rendered[0].name);
    assert.ok(fs.existsSync(outPath), 'không tạo file ảnh ra');

    const outImg = await loadImage(outPath);
    assert.strictEqual(outImg.width, W);
    assert.ok(outImg.height > H, `ảnh dày chữ phải nối dải trắng cao hơn ${H}, thực tế: ${outImg.height}`);

    // Kiểm tra dải trắng nối thêm (y >= H) có chữ bút đỏ (khối chi tiết + lời phê)
    const chk = createCanvas(outImg.width, outImg.height - H);
    const cg = chk.getContext('2d');
    cg.drawImage(outImg, 0, -H);
    const px = cg.getImageData(0, 0, chk.width, chk.height).data;
    let redPixels = 0;
    for (let i = 0; i < px.length; i += 4) {
      if (px[i] > 180 && px[i + 1] < 80 && px[i + 2] < 80) redPixels += 1;
    }
    chk.width = 1; chk.height = 1;
    assert.ok(redPixels > 50, `dải trắng nối thêm không thấy chữ đỏ (redPixels=${redPixels})`);
  } finally {
    removeGradedFiles(rendered);
  }

  console.log('test-graded-marks: tất cả test ĐẠT');
})().catch((e) => { console.error(e); process.exit(1); });
