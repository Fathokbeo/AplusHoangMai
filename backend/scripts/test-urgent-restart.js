// Bài bấm chấm lại / chấm ngay vẫn là bài GẤP sau khi server khởi động lại giữa chừng (27/12/2026: cập nhật web lúc lớp
// 7A0 đang chấm → 30 bài mất cờ gấp, chạy theo đường chậm). Chạy: node scripts/test-urgent-restart.js (DB trong RAM)
const assert = require('assert');
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(':memory:');
db.exec("CREATE TABLE submissions (id INTEGER PRIMARY KEY, grading_status TEXT, grading_urgent INTEGER DEFAULT 0)");
const ins = db.prepare('INSERT INTO submissions (id, grading_status) VALUES (?, ?)');
[[1, 'grading'], [2, 'scheduled'], [3, 'scheduled'], [4, 'grading']].forEach((r) => ins.run(...r));
require.cache[require.resolve('../src/db/database')] = { exports: { getDb: () => db } };
const q = require('../src/services/gradingQueue');
const flag = () => db.prepare('SELECT id FROM submissions WHERE grading_urgent=1 ORDER BY id').all().map((r) => r.id);

q.markUrgent([1, 2, 4]);
assert.deepStrictEqual(flag(), [1, 2, 4]);
q.clearUrgent(4); // chấm xong
db.prepare("UPDATE submissions SET grading_status='done' WHERE id=4").run();
assert.deepStrictEqual(flag(), [1, 2]);
q._urgentIds.clear(); // server khởi động lại → mất hết bộ nhớ
q._loadUrgent(db);
assert.deepStrictEqual([...q._urgentIds].sort(), [1, 2], 'bài đang chấm dở / đang chờ vẫn gấp; bài khác không');
q.clearUrgent(1);
assert.deepStrictEqual(flag(), [2]);
console.log('bài gấp qua khởi động lại: tất cả test ĐẠT');
process.exit(0);
