// Trần Claude: Chủ nhật đặt riêng, ngày thường chia đều phần còn lại. Chạy: node scripts/test-claude-sunday.js
const assert = require('assert');
const b = require('../src/services/claudeBudget');
const near = (a, x) => assert.ok(Math.abs(a - x) < 0.001, `${a} ≠ ${x}`);

// Chia đều 30 ngày như cũ
let c = b.capsOf({ mode: 'monthly', total_usd: 132 });
near(c.weekday, 4.4); near(c.sunday, 4.4);
// Chủ nhật 10$: 4,2857 Chủ nhật/30 ngày → ngày thường (132 − 42,857) / 25,714 = 3,4667
c = b.capsOf({ mode: 'monthly', total_usd: 132, sunday_usd: 10 });
near(c.sunday, 10); near(c.weekday, (132 - 10 * 30 / 7) / (30 - 30 / 7));
near(c.weekday * (30 - 30 / 7) + c.sunday * 30 / 7, 132); // vẫn tiêu đúng tổng credit
// Tự đặt mỗi ngày + Chủ nhật riêng
c = b.capsOf({ mode: 'daily', daily_usd: 3, sunday_usd: 8 });
near(c.weekday, 3); near(c.sunday, 8);
// Không giới hạn → bỏ qua trần Chủ nhật
assert.deepStrictEqual(b.capsOf({ mode: 'off', sunday_usd: 8 }), { weekday: null, sunday: null });
// Chủ nhật quá lớn → ngày thường 0
assert.strictEqual(b.capsOf({ mode: 'monthly', total_usd: 20, sunday_usd: 10 }).weekday, 0);
// dailyCap theo đúng thứ trong tuần (giờ VN): 13/12/2026 là Chủ nhật, 14/12 là thứ Hai
assert.ok(b.isSunday('2026-12-13') && !b.isSunday('2026-12-14'));
near(b.dailyCap({ mode: 'daily', daily_usd: 3, sunday_usd: 8 }, '2026-12-13'), 8);
near(b.dailyCap({ mode: 'daily', daily_usd: 3, sunday_usd: 8 }, '2026-12-14'), 3);
console.log('trần Claude Chủ nhật riêng: tất cả test ĐẠT');
