// Chia bài chờ chấm thành nhóm gọi AI: gom ĐỦ tối đa n em/lượt, số dư chia đều, KHÔNG bỏ lại em nào (không chờ gom đủ).
// Chạy: node scripts/test-group-split.js
const assert = require('assert');
const { splitEven } = require('../src/services/gradingQueue');
const sizes = (len, n) => splitEven(Array.from({ length: len }, (_, i) => i), n).map((g) => g.length);
assert.deepStrictEqual(sizes(0, 3), []);
assert.deepStrictEqual(sizes(1, 3), [1], 'còn lẻ 1 em vẫn chấm ngay');
assert.deepStrictEqual(sizes(2, 3), [2], 'còn lẻ 2 em vẫn chấm ngay');
assert.deepStrictEqual(sizes(3, 3), [3]);
assert.deepStrictEqual(sizes(4, 3), [2, 2]);
assert.deepStrictEqual(sizes(6, 3), [3, 3], 'trước đây giờ học có thể thành 6 lượt × 1 em');
assert.deepStrictEqual(sizes(7, 3), [3, 2, 2]);
assert.deepStrictEqual(sizes(10, 3), [3, 3, 2, 2]);
// đủ mọi em, đúng thứ tự, không trùng
const all = splitEven(Array.from({ length: 11 }, (_, i) => i), 3);
assert.deepStrictEqual(all.flat(), Array.from({ length: 11 }, (_, i) => i));
assert.ok(all.every((g) => g.length >= 1 && g.length <= 3));
assert.deepStrictEqual(sizes(5, 1), [1, 1, 1, 1, 1]);
console.log('chia nhóm chấm: tất cả test ĐẠT');
