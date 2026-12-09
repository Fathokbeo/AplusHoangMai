// Hợp đồng: giáo viên SỬA đáp án trắc nghiệm / đúng-sai / trả lời ngắn → bài đã chấm tự cập nhật điểm phần máy chấm,
// không gọi AI, không đụng phần tự luận AI đã chấm.  Chạy: node backend/scripts/test-rescore-key.js
const assert = require('assert');
const { rescoreForKeyChange, scoreStructured, round2 } = require('../src/services/homeworkScoring');

let n = 0;
const t = (name, fn) => { fn(); n++; console.log('ok', name); };

const cfg = (mc, tf, sa, essay = true) => JSON.stringify({
  multiple_choice: { enabled: true, count: mc.length, answers: mc },
  true_false: { enabled: true, count: tf.length, answers: tf },
  short_answer: { enabled: true, count: sa.length, answers: sa },
  essay: { enabled: essay, points: 3 },
});
// raw max = 4×0.25 + 1×1 + 2×0.5 + 3 = 6  → thang 10: hệ số 10/6
const OLD = cfg(['A', 'B', 'C', 'D'], [['T', 'T', 'F', 'F']], ['2', 'x']);
const ANS = JSON.stringify({ multiple_choice: ['A', 'C', 'C', 'D'], true_false: [['T', 'F', 'F', 'F']], short_answer: ['1/2', 'x'] });
const detailsOf = (rawCfg, ans, extra = [{ question: 'Bài 1', status: 'partial', comment: 'tự luận AI chấm' }]) =>
  JSON.stringify([...scoreStructured(rawCfg, ans).details, ...extra]);

t('sửa 1 câu trắc nghiệm → +điểm đúng câu đó (quy đổi thang), giữ phần tự luận', () => {
  const NEW = cfg(['A', 'C', 'C', 'D'], [['T', 'T', 'F', 'F']], ['2', 'x']);
  const r = rescoreForKeyChange({ oldCfg: OLD, newCfg: NEW, structuredAnswers: ANS, score: 5, gradingDetails: detailsOf(OLD, ANS), maxScore: 10 });
  assert(r, 'phải trả kết quả');
  assert.strictEqual(r.score, round2(5 + 0.25 * 10 / 6));
  assert.deepStrictEqual(r.changed, ['Trắc nghiệm câu 2']);
  const d = r.details.find((x) => x.question === 'Trắc nghiệm câu 2');
  assert.strictEqual(d.status, 'correct');
  assert(r.details.some((x) => x.question === 'Bài 1' && x.comment === 'tự luận AI chấm'), 'giữ nguyên chi tiết tự luận');
  assert.strictEqual(r.details.length, JSON.parse(detailsOf(OLD, ANS)).length, 'không thêm/bớt dòng');
});

t('sửa đáp án làm học sinh từ đúng thành sai → trừ điểm, không âm', () => {
  const NEW = cfg(['B', 'B', 'C', 'D'], [['T', 'T', 'F', 'F']], ['2', 'x']);
  const r = rescoreForKeyChange({ oldCfg: OLD, newCfg: NEW, structuredAnswers: ANS, score: 0.1, gradingDetails: detailsOf(OLD, ANS), maxScore: 10 });
  assert.strictEqual(r.score, 0);
  assert.strictEqual(r.details.find((x) => x.question === 'Trắc nghiệm câu 1').status, 'wrong');
});

t('không vượt thang điểm', () => {
  const NEW = cfg(['A', 'C', 'C', 'D'], [['T', 'T', 'F', 'F']], ['2', 'x']);
  const r = rescoreForKeyChange({ oldCfg: OLD, newCfg: NEW, structuredAnswers: ANS, score: 9.9, gradingDetails: detailsOf(OLD, ANS), maxScore: 10 });
  assert.strictEqual(r.score, 10);
});

t('đúng/sai: đổi 1 ý → điểm theo thang bậc đúng/sai', () => {
  const NEW = cfg(['A', 'B', 'C', 'D'], [['T', 'F', 'F', 'F']], ['2', 'x']);
  const delta = scoreStructured(NEW, ANS).score - scoreStructured(OLD, ANS).score;
  assert(delta > 0);
  const r = rescoreForKeyChange({ oldCfg: OLD, newCfg: NEW, structuredAnswers: ANS, score: 5, gradingDetails: detailsOf(OLD, ANS), maxScore: 10 });
  assert.strictEqual(r.score, round2(5 + delta * 10 / 6));
  assert.deepStrictEqual(r.changed, ['Đúng/Sai câu 1']);
  assert.strictEqual(r.details.find((x) => x.question === 'Đúng/Sai câu 1').status, 'correct');
});

t('trả lời ngắn: so khớp linh hoạt (1/2 = 0,5)', () => {
  const NEW = cfg(['A', 'B', 'C', 'D'], [['T', 'T', 'F', 'F']], ['0,5', 'x']);
  const r = rescoreForKeyChange({ oldCfg: OLD, newCfg: NEW, structuredAnswers: ANS, score: 5, gradingDetails: detailsOf(OLD, ANS), maxScore: 10 });
  assert.strictEqual(r.score, round2(5 + 0.5 * 10 / 6));
  assert.strictEqual(r.details.find((x) => x.question === 'Trả lời ngắn câu 1').status, 'correct');
});

t('chỉ đổi chữ hoa/thường hoặc không đổi gì → null', () => {
  const NEW = cfg(['a', 'B', 'C', 'D'], [['T', 'T', 'F', 'F']], [' 2 ', 'X']);
  assert.strictEqual(rescoreForKeyChange({ oldCfg: OLD, newCfg: NEW, structuredAnswers: ANS, score: 5, gradingDetails: detailsOf(OLD, ANS), maxScore: 10 }), null);
  assert.strictEqual(rescoreForKeyChange({ oldCfg: OLD, newCfg: OLD, structuredAnswers: ANS, score: 5, gradingDetails: detailsOf(OLD, ANS), maxScore: 10 }), null);
});

t('câu trước đó CHƯA có đáp án (giáo viên mới điền) → không tự tính lại (điểm cũ có thể từ đáp án AI đọc file)', () => {
  const O2 = cfg(['A', '', 'C', 'D'], [['T', 'T', 'F', 'F']], ['2', 'x']);
  const N2 = cfg(['A', 'C', 'C', 'D'], [['T', 'T', 'F', 'F']], ['2', 'x']);
  assert.strictEqual(rescoreForKeyChange({ oldCfg: O2, newCfg: N2, structuredAnswers: ANS, score: 5, gradingDetails: detailsOf(O2, ANS), maxScore: 10 }), null);
});

t('học sinh không điền phần đó trên giao diện (AI chấm từ ảnh) → null', () => {
  const A2 = JSON.stringify({ true_false: [['T', 'F', 'F', 'F']], short_answer: ['1/2', 'x'] });
  const NEW = cfg(['A', 'C', 'C', 'D'], [['T', 'T', 'F', 'F']], ['2', 'x']);
  assert.strictEqual(rescoreForKeyChange({ oldCfg: OLD, newCfg: NEW, structuredAnswers: A2, score: 5, gradingDetails: detailsOf(OLD, A2), maxScore: 10 }), null);
});

t('đổi số câu / điểm từng câu → null (cần chấm lại đầy đủ)', () => {
  const NEW = cfg(['A', 'C', 'C', 'D', 'A'], [['T', 'T', 'F', 'F']], ['2', 'x']);
  assert.strictEqual(rescoreForKeyChange({ oldCfg: OLD, newCfg: NEW, structuredAnswers: ANS, score: 5, gradingDetails: detailsOf(OLD, ANS), maxScore: 10 }), null);
  const P = JSON.parse(cfg(['A', 'C', 'C', 'D'], [['T', 'T', 'F', 'F']], ['2', 'x'])); P.multiple_choice.points = [0.5, 0.5, 0.5, 0.5];
  assert.strictEqual(rescoreForKeyChange({ oldCfg: OLD, newCfg: JSON.stringify(P), structuredAnswers: ANS, score: 5, gradingDetails: detailsOf(OLD, ANS), maxScore: 10 }), null);
});

t('chi tiết cũ không có dòng của câu đó → vẫn cập nhật điểm, thêm dòng mới vào cuối phần máy chấm không bắt buộc; không lỗi', () => {
  const NEW = cfg(['A', 'C', 'C', 'D'], [['T', 'T', 'F', 'F']], ['2', 'x']);
  const r = rescoreForKeyChange({ oldCfg: OLD, newCfg: NEW, structuredAnswers: ANS, score: 5, gradingDetails: null, maxScore: 10 });
  assert.strictEqual(r.score, round2(5 + 0.25 * 10 / 6));
  assert(Array.isArray(r.details));
});

console.log(`\n${n} test PASS`);
