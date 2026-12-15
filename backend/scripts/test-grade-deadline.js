// Hạn CẦN CÓ ĐIỂM: giao bài → mục tiêu có điểm cùng thứ tuần sau (18:00), chậm nhất hết Chủ nhật tuần sau;
// hạn nộp sớm hơn → theo hạn nộp. Bài chờ chấm xếp gấp trước. Chạy: node scripts/test-grade-deadline.js
const assert = require('assert');
const { gradeDeadlines, byGradingPriority } = require('../src/services/gradingQueue');
const vn = (t) => new Date(t + 7 * 3600_000).toISOString().slice(0, 16).replace('T', ' '); // in giờ VN

// Giao T2 14/12/2026 09:00 VN = 02:00 UTC (created_at lưu UTC kiểu CURRENT_TIMESTAMP)
let d = gradeDeadlines('2026-12-14 02:00:00', null);
assert.strictEqual(vn(d.target), '2026-12-21 18:00', 'T2 → T2 tuần sau');
assert.strictEqual(vn(d.latest), '2026-12-27 23:59', 'chậm nhất CN tuần sau');
// Giao T4 16/12 lúc 23:30 VN (= 16:30 UTC cùng ngày) → T4 23/12, CN 27/12
d = gradeDeadlines('2026-12-16 16:30:00', null);
assert.strictEqual(vn(d.target), '2026-12-23 18:00');
assert.strictEqual(vn(d.latest), '2026-12-27 23:59');
// Giao T4 lúc 01:00 VN (= 18:00 UTC hôm T3) → vẫn là T4 theo giờ VN
d = gradeDeadlines('2026-12-15 18:00:00', null);
assert.strictEqual(vn(d.target), '2026-12-23 18:00');
// Giao CN 20/12 → CN tuần sau (27/12) cho cả mục tiêu lẫn chậm nhất
d = gradeDeadlines('2026-12-20 03:00:00', null);
assert.strictEqual(vn(d.target), '2026-12-27 18:00');
assert.strictEqual(vn(d.latest), '2026-12-27 23:59');
// Giao T7 19/12 → T7 26/12, CN 27/12
d = gradeDeadlines('2026-12-19 03:00:00', null);
assert.strictEqual(vn(d.target), '2026-12-26 18:00');
assert.strictEqual(vn(d.latest), '2026-12-27 23:59');
// Hạn nộp sớm hơn → theo hạn nộp; hạn nộp xa hơn → vẫn 1 tuần
d = gradeDeadlines('2026-12-14 02:00:00', '2026-12-17T14:00:00.000Z');
assert.strictEqual(vn(d.target), '2026-12-17 21:00');
d = gradeDeadlines('2026-12-14 02:00:00', '2027-01-30T14:00:00.000Z');
assert.strictEqual(vn(d.target), '2026-12-21 18:00', 'hạn nộp xa → vẫn mục tiêu 1 tuần');
// Không có ngày giao → theo hạn nộp; không có gì → để cuối
assert.strictEqual(gradeDeadlines(null, null).target, Infinity);
console.log('  ✓ gradeDeadlines');

// Xếp thứ tự: chấm lại để cuối → GV nộp hộ → hạn cần có điểm sớm → nộp sớm
const rows = [
  { id: 1, regrade: 0, byStudent: 1, target: 300, submitted_at: '2026-12-15 10:00:00' }, // bài mới giao
  { id: 2, regrade: 0, byStudent: 1, target: 100, submitted_at: '2026-12-16 10:00:00' }, // sắp tới 1 tuần, nộp muộn hơn
  { id: 3, regrade: 1, byStudent: 1, target: 50, submitted_at: '2026-12-10 10:00:00' },  // chấm lại
  { id: 4, regrade: 0, byStudent: 0, target: 900, submitted_at: '2026-12-16 11:00:00' }, // giáo viên nộp hộ
  { id: 5, regrade: 0, byStudent: 1, target: 100, submitted_at: '2026-12-15 09:00:00' },
];
assert.deepStrictEqual(rows.slice().sort(byGradingPriority).map((r) => r.id), [4, 5, 2, 1, 3]);
console.log('hạn cần có điểm: tất cả test ĐẠT');
