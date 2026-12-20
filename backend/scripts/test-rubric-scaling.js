// Quy đổi điểm phần AI chấm: rubric_total AI khai nhầm không được kéo điểm xuống khi các ý đã phủ đủ thang.
// Chạy: node scripts/test-rubric-scaling.js   (không gọi AI)
const assert = require('assert');
const { normalizeResult } = require('../src/services/aiGrading');
const { scaleToTarget } = require('../src/services/homeworkScoring');

const item = (q, pts, max = 1) => ({ question: q, short: q, kind: 'essay', points: pts, max_points: max, status: pts >= max ? 'correct' : 'partial', page: 1 });

// 1) Bài 12A0: tự luận 3 câu × 1đ (giáo viên đặt 3đ), HS được 1 + 1 + 0,75; AI khai rubric_total = 4
let r = normalizeResult({ rubric_total: 4, items: [item('Câu 13', 1), item('Câu 14', 1), item('Câu 15', 0.75)] }, 3, 2);
assert.strictEqual(r.score, 2.75, `tự luận phải 2,75 (được ${r.score})`);
// Cả bài: TN 2,5 + ĐS 2,0 (thang thô 7,5) → 7,25/7,5 → 9,67/10
assert.strictEqual(scaleToTarget(4.5 + r.score, 7.5, 10), 9.67);
console.log('  ✓ rubric_total khai nhầm (4) nhưng 3 câu đã đủ thang 3đ → 2,75 → cả bài 9,67');

// 2) AI THẬT SỰ bỏ sót 1 câu (chỉ liệt kê 2/3 câu, rubric_total = 3) → câu thiếu tính 0, không phóng điểm
r = normalizeResult({ rubric_total: 3, items: [item('Câu 13', 1), item('Câu 14', 1)] }, 3, 2);
assert.strictEqual(r.score, 2);
console.log('  ✓ bỏ sót câu → câu thiếu tính 0 (2/3)');

// 3) Biểu điểm gốc thang khác (4 câu × 1đ = 4) quy về thang giáo viên 3đ, đủ 4 câu → quy đổi như cũ
r = normalizeResult({ rubric_total: 4, items: [item('C1', 1), item('C2', 1), item('C3', 1), item('C4', 0)] }, 3, 2);
assert.strictEqual(r.score, 2.25);
console.log('  ✓ biểu điểm thang 4 đủ ý → quy về thang 3 (3/4 × 3 = 2,25)');

// 4) Không khai rubric_total → như cũ
r = normalizeResult({ items: [item('C1', 0.5), item('C2', 1)] }, 2, 1);
assert.strictEqual(r.score, 1.5);
console.log('  ✓ không có rubric_total');

console.log('quy đổi điểm phần AI chấm: tất cả test ĐẠT');
