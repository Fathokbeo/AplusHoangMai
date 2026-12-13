// HỢP ĐỒNG — bài 0 điểm vì KHÔNG TỰ VIẾT TAY (AI phát hiện): học sinh chỉ biết SAU HẠN NỘP (trước hạn thấy điểm AI chấm).
// CHÉP BÀI (giáo viên xác nhận): báo THẲNG ngay, còn hạn vẫn nộp lại được. KHÔNG sửa file này khi cài đặt.
// Chạy: node scripts/test-penalty-after-due.js
const assert = require('assert');
const { DatabaseSync } = require('node:sqlite');
const pv = require('../src/services/penaltyView');
const cc = require('../src/services/copyCheck');

const PAST = '2026-12-01T10:00:00.000Z';
const FUTURE = '2026-12-30T10:00:00.000Z';
const NOW = '2026-12-13T10:00:00.000Z';

// ── penaltyView.studentView: che/hiện cho học sinh ───────────────────────────────────────────
const nhDetails = JSON.stringify([
  { question: 'Bài nộp', status: 'wrong', points: 0, zero_all: 'not_handwritten', comment: 'Không phải bài tự viết tay trình bày (ảnh chụp màn hình) → 0 điểm cả bài.' },
  { question: 'Câu 1', points: 0 },
]);
const copyDetails = JSON.stringify([
  { question: 'Bài nộp', status: 'wrong', points: 0, zero_all: 'copy', comment: 'Bài bị giáo viên xác định CHÉP BÀI → 0 điểm cả bài.' },
]);
const base = { score: 0, raw_score: 7.5, penalty_kind: 'not_handwritten', feedback: 'Bài nộp không phải bài tự viết tay...', grading_details: nhDetails, graded_pages: '["a.jpg"]' };

// Trước hạn: điểm AI chấm (raw_score), không lộ gì: không có penalty, ẩn nhận xét/chi tiết/ảnh chấm của bài bị phạt
let v = pv.studentView({ ...base, due_date: FUTURE }, NOW);
assert.strictEqual(v.score, 7.5);
assert.strictEqual(v.penalty, null);
assert.strictEqual(v.feedback, null);
assert.strictEqual(v.grading_details, null);
assert.strictEqual(v.graded_pages, null);
// Sau hạn: 0 điểm + lý do
v = pv.studentView({ ...base, due_date: PAST }, NOW);
assert.strictEqual(v.score, 0);
assert.deepStrictEqual(v.penalty, { kind: 'not_handwritten', note: 'Không phải bài tự viết tay trình bày (ảnh chụp màn hình) → 0 điểm cả bài.' });
assert.strictEqual(v.feedback, base.feedback, 'sau hạn giữ nguyên các trường khác');
v = pv.studentView({ ...base, penalty_kind: 'copy', grading_details: copyDetails, due_date: PAST }, NOW);
assert.strictEqual(v.penalty.kind, 'copy');
assert.ok(/CHÉP BÀI/.test(v.penalty.note));
// Chép bài giáo viên đã xác nhận → báo NGAY dù chưa hết hạn
v = pv.studentView({ ...base, penalty_kind: 'copy', grading_details: copyDetails, due_date: FUTURE }, NOW);
assert.strictEqual(v.score, 0);
assert.strictEqual(v.penalty.kind, 'copy');
// Bài không có hạn nộp → coi như đã hết hạn (báo ngay)
v = pv.studentView({ ...base, due_date: null }, NOW);
assert.strictEqual(v.score, 0);
assert.strictEqual(v.penalty.kind, 'not_handwritten');
// Bài bình thường: không đổi gì
const normal = { score: 8, raw_score: null, penalty_kind: null, feedback: 'Tốt', grading_details: '[{"question":"Câu 1","points":1}]', graded_pages: null, due_date: FUTURE };
assert.deepStrictEqual(pv.studentView(normal, NOW), { ...normal, penalty: null });
// Chưa chấm (score null) → không đổi
const ungraded = { score: null, raw_score: null, penalty_kind: null, feedback: null, grading_details: null, graded_pages: null, due_date: FUTURE };
assert.deepStrictEqual(pv.studentView(ungraded, NOW), { ...ungraded, penalty: null });
// SQL dùng cho truy vấn điểm phía học sinh (xếp hạng, tổng quan): điểm hiển thị theo hạn nộp
assert.strictEqual(typeof pv.studentScoreSql, 'function');
console.log('  ✓ studentView');

// ── SQL điểm phía học sinh ────────────────────────────────────────────────────────────────
const db = new DatabaseSync(':memory:');
db.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, full_name TEXT);
  CREATE TABLE homework (id INTEGER PRIMARY KEY, due_date TEXT);
  CREATE TABLE submissions (id INTEGER PRIMARY KEY, homework_id INTEGER, student_id INTEGER, score REAL, raw_score REAL,
    penalty_kind TEXT, best_score REAL, feedback TEXT, grading_details TEXT, graded_pages TEXT, submitted_at TEXT);`);
db.exec(`INSERT INTO users VALUES (1,'Em An'),(2,'Em Bình'),(3,'Em Chi');
  INSERT INTO homework VALUES (5,'${FUTURE}'),(6,'${PAST}');
  INSERT INTO submissions (id,homework_id,student_id,score,raw_score,penalty_kind) VALUES (51,5,1,0,7.5,'not_handwritten'),(52,5,2,6,NULL,NULL),(61,6,1,0,9,'not_handwritten'),(53,5,3,0,8,'copy')`);
const rows = db.prepare(`SELECT s.id, ${pv.studentScoreSql('s', 'h', '?')} shown FROM submissions s JOIN homework h ON h.id=s.homework_id ORDER BY s.id`).all(NOW);
assert.deepStrictEqual(rows.map((r) => [r.id, r.shown]), [[51, 7.5], [52, 6], [53, 0], [61, 0]], 'chép bài: 0 ngay; không tự viết tay: raw trước hạn');
console.log('  ✓ studentScoreSql');

// ── Giáo viên XÁC NHẬN chép bài → cả 2 em 0 điểm (giữ raw_score), bỏ xác nhận → trả lại như cũ ──────
db.exec("INSERT INTO homework VALUES (7,'" + FUTURE + "')");
db.exec(`INSERT INTO submissions (id,homework_id,student_id,score,raw_score,penalty_kind,feedback,grading_details,submitted_at) VALUES
  (71,7,1,8,NULL,NULL,'Bài làm tốt','[{"question":"Câu 1","points":2}]','2026-12-10T01:00:00Z'),
  (72,7,2,6.5,NULL,NULL,'Cần cố gắng','[{"question":"Câu 1","points":1}]','2026-12-10T02:00:00Z'),
  (73,7,3,0,5,'not_handwritten','Không tự viết tay','[{"question":"Bài nộp","zero_all":"not_handwritten","points":0}]','2026-12-10T03:00:00Z')`);
cc.ensureTables(db);
db.prepare(`INSERT INTO copy_flags (id,homework_id,sub_a,sub_b,student_a,student_b,score,layer,certain,reasons,dismissed,created_at)
  VALUES (900,7,71,72,1,2,0.95,'text',0,'["Cùng sai giống hệt ở Câu 1"]',0,'${NOW}'),
         (901,7,72,73,2,3,0.9,'image',0,'[]',0,'${NOW}')`).run();
const get = (id) => db.prepare('SELECT score, raw_score, penalty_kind, feedback, grading_details, submitted_at FROM submissions WHERE id=?').get(id);

cc.confirmFlag(db, 900);
let a = get(71), b = get(72);
assert.strictEqual(a.score, 0); assert.strictEqual(a.raw_score, 8);
assert.strictEqual(b.score, 0); assert.strictEqual(b.raw_score, 6.5);
assert.strictEqual(a.penalty_kind, 'copy');
assert.strictEqual(JSON.parse(a.grading_details)[0].zero_all, 'copy');
assert.ok(/chép bài/i.test(a.feedback));
assert.strictEqual(JSON.parse(a.grading_details).filter((d) => d.zero_all).length, 1);
let f = cc.flagsForHomework(db, 7).find((x) => x.id === 900);
assert.strictEqual(f.confirmed, true, 'flagsForHomework trả confirmed');
// Xác nhận 2 lần không phạt chồng / không mất raw_score
cc.confirmFlag(db, 900);
assert.strictEqual(get(71).raw_score, 8);
assert.strictEqual(JSON.parse(get(71).grading_details).filter((d) => d.zero_all).length, 1);
// Học sinh trước hạn: thấy NGAY 0 điểm + lý do chép bài
const hv = pv.studentView({ ...get(71), graded_pages: null, due_date: FUTURE }, NOW);
assert.strictEqual(hv.score, 0); assert.strictEqual(hv.penalty.kind, 'copy');
// Bỏ xác nhận → trả lại điểm/nhận xét/chi tiết cũ
cc.unconfirmFlag(db, 900);
a = get(71); b = get(72);
assert.strictEqual(a.score, 8); assert.strictEqual(a.raw_score, null); assert.strictEqual(a.penalty_kind, null);
assert.strictEqual(a.feedback, 'Bài làm tốt');
assert.strictEqual(a.grading_details, '[{"question":"Câu 1","points":2}]');
assert.strictEqual(b.score, 6.5);
assert.strictEqual(cc.flagsForHomework(db, 7).find((x) => x.id === 900).confirmed, false);
// Bài đã 0đ vì không tự viết tay bị xác nhận chép: raw_score giữ điểm AI gốc (5), bỏ xác nhận trả về trạng thái không tự viết tay
cc.confirmFlag(db, 901);
assert.strictEqual(get(73).raw_score, 5);
assert.strictEqual(get(73).score, 0);
cc.unconfirmFlag(db, 901);
assert.strictEqual(get(73).raw_score, 5);
assert.strictEqual(JSON.parse(get(73).grading_details)[0].zero_all, 'not_handwritten');
assert.strictEqual(get(73).penalty_kind, 'not_handwritten');
assert.strictEqual(get(72).score, 6.5);
// Chấm lại bài 71 (hàng chờ ghi điểm mới) khi cờ đang xác nhận → áp phạt lại
cc.confirmFlag(db, 900);
db.prepare("UPDATE submissions SET score=9, raw_score=NULL, feedback='Mới', grading_details='[]' WHERE id=71").run();
cc.applyConfirmedPenalties(db, 71);
a = get(71);
assert.strictEqual(a.score, 0); assert.strictEqual(a.raw_score, 9);
assert.strictEqual(JSON.parse(a.grading_details)[0].zero_all, 'copy');
// KHÔNG khóa nộp lại (đính chính): không còn isResubmitLocked
assert.strictEqual(cc.isResubmitLocked, undefined);
// So lại (chấm lại) mà cặp hết giống → cờ ĐÃ XÁC NHẬN không bị xóa
cc.recordAndCompare(db, { submissionId: 71, homeworkId: 7, studentId: 1, fingerprint: {} });
assert.ok(cc.flagsForHomework(db, 7).some((x) => x.id === 900 && x.confirmed), 'cờ đã xác nhận phải giữ');
// Em 72 NỘP LẠI (lần nộp mới, submitted_at khác) rồi được chấm → KHÔNG bị phạt lại
db.prepare("UPDATE submissions SET score=7, raw_score=NULL, penalty_kind=NULL, feedback='Lần 2', grading_details='[]', submitted_at='2026-12-12T00:00:00Z' WHERE id=72").run();
cc.applyConfirmedPenalties(db, 72);
assert.strictEqual(get(72).score, 7, 'lần nộp mới không bị phạt theo xác nhận cũ');
assert.strictEqual(get(72).penalty_kind, null);
// Giáo viên xác nhận lại cặp (lần nộp mới vẫn chép) → phạt lần nộp mới
cc.confirmFlag(db, 900);
assert.strictEqual(get(72).score, 0); assert.strictEqual(get(72).raw_score, 7);
// Bỏ cờ ("Không phải chép") → trả lại điểm của đúng lần nộp hiện tại
cc.dismissFlag(db, 900);
assert.strictEqual(get(71).score, 9);
assert.strictEqual(get(72).score, 7);
assert.strictEqual(get(72).feedback, 'Lần 2');
console.log('  ✓ confirmFlag / unconfirmFlag / applyConfirmedPenalties');

console.log('báo 0 điểm sau hạn nộp: tất cả test ĐẠT');
