// Test: giáo viên xét bài "không tự viết tay" + cặp "Không phải chép" vẫn liệt kê + nhận xét chép bài ghi tên bạn.
// Chạy: node scripts/test-handwriting-review.js
const assert = require('assert');
const { DatabaseSync } = require('node:sqlite');
const hr = require('../src/services/handwritingReview');
const cc = require('../src/services/copyCheck');

const NOW = '2026-12-20T00:00:00Z';
const db = new DatabaseSync(':memory:');
db.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, full_name TEXT);
  CREATE TABLE submissions (id INTEGER PRIMARY KEY, homework_id INTEGER, student_id INTEGER, score REAL, raw_score REAL,
    penalty_kind TEXT, feedback TEXT, grading_details TEXT, submitted_at TEXT, handwriting_verdict TEXT, handwriting_restore TEXT);
  INSERT INTO users VALUES (1,'Nguyễn An'),(2,'Trần Bình'),(3,'Lê Chi');`);
const get = (id) => db.prepare('SELECT * FROM submissions WHERE id=?').get(id);
const det = (id) => JSON.parse(get(id).grading_details || '[]');

// ── Bài NGHI (AI giữ điểm) → GV xác nhận không tự viết tay → 0đ; đổi ý → trả lại nguyên như cũ ──
db.exec(`INSERT INTO submissions (id,homework_id,student_id,score,feedback,grading_details,submitted_at) VALUES
  (1,7,1,8,'Bài tốt','[{"question":"Câu 1","points":2,"status":"correct"}]','2026-12-10T01:00:00Z')`);
let r = hr.setHandwritingVerdict(db, 1, 'not_handwritten');
assert.ok(r.ok && !r.regrade);
let s = get(1);
assert.strictEqual(s.score, 0);
assert.strictEqual(s.raw_score, 8);
assert.strictEqual(s.penalty_kind, 'not_handwritten');
assert.strictEqual(s.handwriting_verdict, 'not_handwritten');
assert.strictEqual(det(1)[0].zero_all, 'not_handwritten');
assert.strictEqual(det(1)[1].points, 0);
assert.strictEqual(s.feedback, hr.NOT_HANDWRITTEN_FEEDBACK);
// Bấm lại lần nữa không phạt chồng
hr.setHandwritingVerdict(db, 1, 'not_handwritten');
assert.strictEqual(det(1).filter((d) => d.zero_all).length, 1);
r = hr.setHandwritingVerdict(db, 1, 'handwritten');
assert.ok(r.ok && !r.regrade);
s = get(1);
assert.strictEqual(s.score, 8);
assert.strictEqual(s.raw_score, null);
assert.strictEqual(s.penalty_kind, null);
assert.strictEqual(s.feedback, 'Bài tốt');
assert.strictEqual(det(1)[0].points, 2);
assert.strictEqual(s.handwriting_verdict, 'handwritten');
assert.strictEqual(s.handwriting_restore, null);
console.log('  ✓ bài nghi: xác nhận 0đ ↔ trả lại điểm cũ');

// ── Bài AI đã cho 0đ → GV xác nhận đúng → giữ 0đ; GV bảo bài tự viết tay → trả raw_score + cần chấm lại ──
db.exec(`INSERT INTO submissions (id,homework_id,student_id,score,raw_score,penalty_kind,feedback,grading_details) VALUES
  (2,7,2,0,6.5,'not_handwritten','x','[{"question":"Bài nộp","zero_all":"not_handwritten","raw_score":6.5,"points":0},{"question":"Câu 1","points":0,"status":"wrong"}]')`);
r = hr.setHandwritingVerdict(db, 2, 'not_handwritten');
assert.ok(r.ok);
assert.strictEqual(get(2).score, 0);
assert.strictEqual(get(2).handwriting_verdict, 'not_handwritten');
r = hr.setHandwritingVerdict(db, 2, 'handwritten');
assert.ok(r.ok && r.regrade, 'bài AI cho 0đ → cần chấm lại');
s = get(2);
assert.strictEqual(s.score, 6.5);
assert.strictEqual(s.penalty_kind, null);
assert.ok(!det(2).some((d) => d.zero_all));
assert.strictEqual(s.handwriting_verdict, 'handwritten');
console.log('  ✓ bài AI cho 0đ: giữ 0đ / trả điểm + chấm lại');

// ── Kết luận sai → lỗi; bài chưa chấm → chỉ ghi nhận ──
assert.strictEqual(hr.setHandwritingVerdict(db, 2, 'abc').ok, false);
db.exec("INSERT INTO submissions (id,homework_id,student_id,score) VALUES (3,7,3,NULL)");
assert.ok(hr.setHandwritingVerdict(db, 3, 'not_handwritten').ok);
assert.strictEqual(get(3).score, null);
assert.strictEqual(get(3).handwriting_verdict, 'not_handwritten');
console.log('  ✓ kết luận sai / bài chưa chấm');

// ── Chép bài: nhận xét ghi rõ chép bài của bạn nào; cặp "Không phải chép" vẫn liệt kê khi includeDismissed ──
db.exec(`INSERT INTO submissions (id,homework_id,student_id,score,feedback,grading_details,submitted_at) VALUES
  (11,8,1,7,'a','[]','t1'),(12,8,2,6,'b','[]','t2'),(13,8,3,5,'c','[]','t3')`);
cc.ensureTables(db);
db.prepare(`INSERT INTO copy_flags (id,homework_id,sub_a,sub_b,student_a,student_b,score,layer,certain,reasons,dismissed,created_at)
  VALUES (50,8,11,12,1,2,0.95,'text',0,'[]',0,'${NOW}'),(51,8,12,13,2,3,0.9,'text',0,'[]',0,'${NOW}')`).run();
cc.confirmFlag(db, 50);
assert.ok(get(11).feedback.includes('Trần Bình'), get(11).feedback);
assert.ok(get(12).feedback.includes('Nguyễn An'), get(12).feedback);
assert.ok(det(11)[0].comment.includes('Trần Bình'));
cc.confirmFlag(db, 51); // em Bình chép cả của Chi → nhận xét ghi cả 2 bạn
assert.ok(get(12).feedback.includes('Nguyễn An') && get(12).feedback.includes('Lê Chi'), get(12).feedback);
assert.ok(get(13).feedback.includes('Trần Bình'));
cc.unconfirmFlag(db, 51);
assert.ok(get(12).feedback.includes('Nguyễn An') && !get(12).feedback.includes('Lê Chi'), get(12).feedback);
assert.strictEqual(get(13).score, 5, 'Chi được trả điểm');
cc.dismissFlag(db, 51);
assert.strictEqual(cc.flagsForHomework(db, 8).length, 1, 'mặc định bỏ cờ đã dismiss');
const all = cc.flagsForHomework(db, 8, { includeDismissed: true });
assert.strictEqual(all.length, 2);
assert.strictEqual(all.find((f) => f.id === 51).dismissed, true);
cc.undismissFlag(db, 51);
assert.strictEqual(cc.flagsForHomework(db, 8).length, 2);
console.log('  ✓ nhận xét chép bài ghi tên bạn / cặp đã bỏ cờ vẫn liệt kê / mở lại cờ');

console.log('xét bài viết tay + chép bài: tất cả test ĐẠT');
