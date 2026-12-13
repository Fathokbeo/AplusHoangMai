// Tổng kết tháng: bài thuộc tháng theo "Ngày" ở mục Nhận xét (ưu tiên), chưa ghi → ngày tạo; các buổi xếp theo ngày.
// Chạy: node scripts/test-month-anchor.js   (DB SQLite trong bộ nhớ, không đụng dữ liệu thật)
const assert = require('assert');
const { DatabaseSync } = require('node:sqlite'); // cùng API prepare/run/all như better-sqlite3
const { classMonthlySummary, classMonths } = require('../src/services/classRanking');

const db = new DatabaseSync(':memory:');
db.exec(`
  CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, full_name TEXT, active INTEGER DEFAULT 1);
  CREATE TABLE class_students (class_id INTEGER, student_id INTEGER, sort_order INTEGER);
  CREATE TABLE homework (id INTEGER PRIMARY KEY, class_id INTEGER, title TEXT, due_date TEXT, created_at TEXT, report_date TEXT, max_score REAL, report_marks TEXT, report_test TEXT);
  CREATE TABLE submissions (id INTEGER PRIMARY KEY, homework_id INTEGER, student_id INTEGER, score REAL, best_score REAL);
  CREATE TABLE homework_marks (homework_id INTEGER, student_id INTEGER, quiz_score REAL);
  CREATE TABLE class_month_tests (class_id INTEGER, student_id INTEGER, ym TEXT, score REAL);
`);
db.prepare("INSERT INTO users VALUES (1,'hs1','Học Sinh 1',1)").run();
db.prepare('INSERT INTO class_students VALUES (1,1,1)').run();
const ins = db.prepare('INSERT INTO homework (id,class_id,title,due_date,created_at,report_date,max_score) VALUES (?,1,?,?,?,?,10)');
ins.run(1, 'tạo 30/11, Ngày 02/12', '2026-12-02T12:00:00Z', '2026-11-30 03:00:00', '2026-12-02');
ins.run(2, 'tạo 05/12, chưa ghi Ngày', '2026-12-06T12:00:00Z', '2026-12-05 03:00:00', null);
ins.run(3, 'tạo 01/12, Ngày 09/12', '2026-12-09T12:00:00Z', '2026-12-01 03:00:00', '2026-12-09');
ins.run(4, 'tạo 10/12, Ngày 04/12', '2026-12-05T12:00:00Z', '2026-12-10 03:00:00', '2026-12-04');
ins.run(5, 'tạo 12/11, chưa ghi', '2026-11-13T12:00:00Z', '2026-11-12 03:00:00', null);
ins.run(6, 'tạo 20/11, Ngày cũ 19/11 (tháng cũ giữ ngày tạo)', '2026-11-21T12:00:00Z', '2026-11-20 03:00:00', '2026-11-19');
ins.run(7, 'tạo 31/12 tối giờ VN, chưa ghi', null, '2026-12-31 18:00:00', null); // 01/01/2027 01:00 giờ VN
ins.run(8, 'tạo 12/12, Ngày rỗng', null, '2026-12-12 03:00:00', '');

db.prepare('INSERT INTO submissions (homework_id,student_id,score) VALUES (1,1,8)').run();
{
  const dec = classMonthlySummary(db, 1, '2026-12', '2026-12-13T05:00:00Z');
  assert.deepStrictEqual(dec.sessions.map((s) => s.id), [1, 4, 2, 3, 8], 'tháng 12 xếp theo ngày: 02,04,05,09,12');
  assert.deepStrictEqual(dec.sessions.map((s) => s.day), ['2026-12-02', '2026-12-04', '2026-12-05', '2026-12-09', '2026-12-12']);
  const nov = classMonthlySummary(db, 1, '2026-11', '2026-12-13T05:00:00Z');
  assert.deepStrictEqual(nov.sessions.map((s) => s.id), [5, 6], 'tháng 11: bài 1 đã chuyển sang tháng 12');
  const jan = classMonthlySummary(db, 1, '2027-01', '2026-12-13T05:00:00Z');
  assert.deepStrictEqual(jan.sessions.map((s) => s.id), [7], 'ngày tạo tính theo giờ VN');
  assert.strictEqual(dec.students.length, 1, 'có dòng học sinh');
}
assert.deepStrictEqual(classMonths(db, 1), ['2027-01', '2026-12', '2026-11']);
console.log('tổng kết tháng theo Ngày nhận xét: tất cả test ĐẠT');
