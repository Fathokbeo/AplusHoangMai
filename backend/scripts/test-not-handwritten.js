// Hợp đồng: bài nộp CHỈ là ảnh chụp màn hình / lời giải in sẵn (không có trang viết tay) → 0 điểm cả bài, nhưng chỉ khi
// MỌI lần chấm đều nhận như vậy; 1 lần nghi, 1 lần không → giữ điểm, gắn cờ giáo viên xem lại. Không gọi AI thật.
// Chạy: node backend/scripts/test-not-handwritten.js
const assert = require('assert');
const path = require('path');

process.env.GEMINI_API_KEYS = 'AIzaFAKEgeminikey000000000000000';
delete process.env.CLAUDE_API_KEYS;
const fs = require('fs');
const realWrite = fs.writeFileSync;
fs.writeFileSync = (p, ...a) => (String(p).includes(`${path.sep}data${path.sep}`) ? undefined : realWrite(p, ...a));
require.cache[require.resolve('../src/db/database')] = { exports: { getDb: () => { throw new Error('no db in test'); } } };

// AI giả: trả lần lượt các JSON trong `answers`
let answers = [];
const fakeGenerate = async () => {
  if (!answers.length) throw new Error('hết câu trả lời giả');
  return { json: answers.shift(), model: 'gemini-4-hydrogen', usage: {} };
};
const gcPath = require.resolve('../src/services/geminiClient');
const realGc = require(gcPath);
require.cache[gcPath].exports = {
  ...realGc,
  generateJson: fakeGenerate,
  generateJsonMulti: (reqs) => Promise.allSettled(reqs.map(() => fakeGenerate())),
};
const { gradeGroup, normalizeResult } = require('../src/services/aiGrading');

const run = (points, notHand, note = '') => ({
  not_handwritten: notHand,
  not_handwritten_note: note,
  rubric_total: 1,
  items: [{ question: 'TN câu 1', short: 'TN1', points, max_points: 1, attempted: true, status: points >= 1 ? 'correct' : 'wrong', reason: 'chấm', errors: [] }],
  feedback: 'ok',
  teacher_comment: 'tốt',
});
// Phần trắc nghiệm học sinh chụp ảnh nộp (AI đọc) — đủ để chạy cả luồng chấm 2 lần + quyết định cuối mà không cần ảnh thật
const common = { maxScore: 1, realtime: true, partsConfig: { multiple_choice: { enabled: true, count: 1, points: 1, answers: ['A'] } }, scope: { multiple_choice: true } };
const gradeOne = async () => (await gradeGroup(common, [{ files: [], studentAnswers: { multiple_choice: ['A'] } }]))[0];

let n = 0;
const t = async (name, fn) => { await fn(); n++; console.log('ok', name); };

(async () => {
  await t('normalizeResult: chỉ true khi AI trả đúng true; thiếu → false', () => {
    assert.strictEqual(normalizeResult(run(1, true), 1, 1).not_handwritten, true);
    assert.strictEqual(normalizeResult(run(1, 'true'), 1, 1).not_handwritten, false);
    const noField = run(1, false);
    delete noField.not_handwritten;
    assert.strictEqual(normalizeResult(noField, 1, 1).not_handwritten, false);
  });

  await t('cả 2 lần chấm đều nhận là ảnh chụp màn hình → 0 điểm cả bài, cờ giáo viên xem lại', async () => {
    answers = [run(1, true, 'ảnh chụp màn hình lời giải trên mạng'), run(1, true)];
    const r = await gradeOne();
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.score, 0);
    assert.ok(r.zero_all && r.zero_all.reason === 'not_handwritten', 'phải có zero_all để hàng chờ cho 0 cả bài');
    assert.match(r.zero_all.note, /ảnh chụp màn hình/);
    assert.ok(r.details.every((d) => d.points === 0));
    assert.strictEqual(r.marks.review.not_handwritten, true);
    assert.strictEqual(r.marks.review.needs_teacher, true);
    assert.match(r.marks.review.note, /0 điểm cả bài/);
    assert.strictEqual(answers.length, 0, 'khớp điểm → không gọi lượt đối chiếu');
  });

  await t('1 lần nghi, 1 lần không → giữ điểm, chỉ gắn cờ xem lại', async () => {
    answers = [run(1, true), run(1, false)];
    const r = await gradeOne();
    assert.strictEqual(r.score, 1);
    assert.strictEqual(r.zero_all, null);
    assert.strictEqual(r.marks.review.not_handwritten, false);
    assert.strictEqual(r.marks.review.not_handwritten_suspect, true);
    assert.strictEqual(r.marks.review.needs_teacher, true);
  });

  await t('bài viết tay bình thường → không đổi gì', async () => {
    answers = [run(1, false), run(1, false)];
    const r = await gradeOne();
    assert.strictEqual(r.score, 1);
    assert.strictEqual(r.zero_all, null);
    assert.strictEqual(r.marks.review.not_handwritten_suspect, false);
  });

  await t('chỉ 1 lần chấm thành công và lần đó nhận là ảnh chụp → 0 điểm', async () => {
    answers = [run(1, true)]; // lần 2 lỗi (hết câu trả lời giả)
    const r = await gradeOne();
    assert.strictEqual(r.score, 0);
    assert.ok(r.zero_all);
  });

  console.log(`bài không tự viết tay → 0 điểm: ${n} test ĐẠT`);
})().catch((e) => { console.error('TRƯỢT:', e); process.exit(1); });
