// Ghi chú giáo viên chia điểm từng bài → AI chia lệch thì server ép về đúng ghi chú. Tái hiện bài 9118 lớp 7A0 (27/12/2026):
// ghi chú 2 + 2 + 2 + 1,5 + 0,5 = 8đ nhưng AI chia Bài 3 = 1,75đ, Bài 4 = 2đ → tổng 10,25.
// Chạy: node scripts/test-note-points.js   (không gọi AI)
const assert = require('assert');
const fs = require('fs'), os = require('os'), path = require('path');
const gemini = require('../src/services/geminiClient');
let replies = [], prompts = [], tasks = [];
gemini.generateJsonMulti = async (reqs) => reqs.map((q) => { prompts.push(q.parts[0].text); tasks.push(q.parts.at(-1).text); return { status: 'fulfilled', value: { json: replies.shift(), model: 'gemini-test', usage: {} } }; });
gemini.generateJson = async () => { throw new Error('không được gọi AI trong test'); };
require('../src/services/claudeBudget').recordSubmissions = () => {};
const { parseNotePoints, applyNotePoints } = require('../src/services/notePoints');
const { gradeGroup } = require('../src/services/aiGrading');
const { finalTotal, scoreStructured } = require('../src/services/homeworkScoring');
const { parsePartsConfig } = require('../src/services/homeworkParts');

const NOTE = 'Câu 1: 2đ Câu 2: 2đ Câu 3:2đ Câu 4:1,5 Câu 5: 0,5đ';
const plan = { B1: 2, B2: 2, B3: 2, B4: 1.5, B5: 0.5 };
const obj = (m) => m && Object.fromEntries(m);
const same = (note, max = 8) => assert.deepStrictEqual(obj(parseNotePoints(note, max)), plan, note);
same(NOTE);
same(NOTE.normalize('NFD'));
same('Bài 1 (2 điểm)\nBài 2 (2 điểm)\nBài 3 (2 điểm)\nBài 4 (1.5 điểm)\nBài 5 (0.5 điểm)');
same('câu 1 = 2; câu 2 = 2; câu 3 = 2; câu 4 = 1,5; câu 5 = 0,5. Thiếu kết luận trừ 0,25đ');
same('Câu 1a: 1đ, câu 1b: 1đ, câu 2: 2đ, câu 3: 2đ, câu 4: 1,5đ, câu 5: 0,5đ');
assert.strictEqual(parseNotePoints(NOTE, 7), null, 'tổng khác điểm tự luận → không ép');
assert.strictEqual(parseNotePoints('Câu 1: thiếu kết luận trừ 0,25đ', 8), null);
assert.strictEqual(parseNotePoints('Câu 1: 2đ, câu 1: 3đ, câu 2: 3đ', 8), null);
for (const n of ['', null, undefined]) assert.strictEqual(parseNotePoints(n, 8), null);

// Chia lại mọi kiểu: tổng luôn đúng ghi chú, không vượt điểm tối đa, đủ vẫn đủ, 0 vẫn 0
for (const target of [0.5, 1, 1.5, 2, 2.1, 3]) for (const ms of [[0.5, 0.75, 0.5], [1, 0.5, 0.5], [0.25, 0.25], [3], [0.3, 0.7, 1.4]]) {
  for (const f of [0, 0.5, 1]) {
    const its = ms.map((m, i) => ({ key: `B1${'ABC'[i]}`, kind: 'essay', max_points: m, points: m * f, status: 'partial' }));
    const { items } = applyNotePoints(its, new Map([['B1', target]]));
    assert.ok(Math.abs(items.reduce((s, x) => s + x.max_points, 0) - target) < 0.011, `${ms} → ${target}`);
    items.forEach((x) => { assert.ok(x.max_points > 0 && x.points >= 0 && x.points <= x.max_points); if (f === 0) assert.strictEqual(x.points, 0); if (f === 1) assert.strictEqual(x.points, x.max_points); });
  }
}
// Câu trắc nghiệm cùng số không bị đụng
const tn = [{ key: 'TN1', kind: 'objective', max_points: 0.25, points: 0.25 }];
assert.deepStrictEqual(applyNotePoints(tn, new Map([['B1', 2]])), { items: tn, changed: [] });

(async () => {
  const I = (short, max, pts) => ({ question: short, short, group: '', kind: /^(TN|ĐS)/.test(short) ? 'objective' : 'essay', max_points: max, points: pts, attempted: short !== '5', status: 'partial', page: 1, errors: [], reason: '' });
  const res = (items) => ({ page_rotation: [], page_order: [], rubric_total: 10.25, items, feedback: 'x', teacher_comment: 'x', comparison: [] });
  const dung = () => [I('TN1', 0.25, 0.25), I('TN2', 0.25, 0.25), I('TN3', 0.25, 0.25), I('TN4', 0.25, 0.25), I('ĐS1', 1, 0.75),
    I('1a', 0.75, 0.75), I('1b', 0.75, 0.75), I('1c', 0.5, 0.5), I('2a', 1, 1), I('2b', 1, 1),
    I('3a', 0.5, 0.5), I('3b', 0.75, 0.75), I('3c', 0.5, 0.5), I('4a', 1, 1), I('4b', 0.5, 0.5), I('4c', 0.5, 0.25), I('5', 0.5, 0)];
  const raw = JSON.stringify({
    multiple_choice: { enabled: true, answers: ['C', 'A', 'D', 'C'], points: [0.25, 0.25, 0.25, 0.25] },
    true_false: { enabled: true, answers: [['F', 'T', 'F', 'T']], points: [1], tfMode: 'even' }, essay: { enabled: true, points: 8 },
  });
  const cfg = parsePartsConfig(raw), det = scoreStructured(cfg, null);
  const { createCanvas } = require('@napi-rs/canvas');
  const img = path.join(os.tmpdir(), `note-points-${process.pid}.jpg`);
  const c = createCanvas(300, 400); c.getContext('2d').fillStyle = '#fff'; c.getContext('2d').fillRect(0, 0, 300, 400);
  fs.writeFileSync(img, c.toBuffer('image/jpeg', 80));
  const header = (ai) => ({ ...finalTotal({ cfg, det, ai, aiMax: 10, maxScore: 10 }), totalMax: 10, autoParts: [] });
  const grade = async (rs, gradingNote) => {
    replies = rs; prompts = []; tasks = [];
    const [r] = await gradeGroup({ answerFilePath: null, maxScore: 10, gradingNote, partsConfig: raw, scope: { multiple_choice: true, true_false: true, essay: true }, realtime: true }, [{ files: [img], header }]);
    if (!r.ok) throw r.error;
    return r;
  };
  const groupMax = (r, n) => r.marks.items.filter((x) => x.short.startsWith(n) && x.kind === 'essay').reduce((s, x) => s + x.max_points, 0);
  const check = (r) => {
    assert.deepStrictEqual(['1', '2', '3', '4', '5'].map((n) => groupMax(r, n)), [2, 2, 2, 1.5, 0.5]);
    const t = r.marks.review.total;
    assert.deepStrictEqual([t.raw_max, t.converted], [10, false], 'đủ 10đ, không phải quy đổi');
    assert.strictEqual(r.marks.review.final.score, t.raw, 'Chốt = tổng các câu');
  };
  // 1) Cả 2 lần đều chia lệch như bài thật
  let r = await grade([res(dung()), res(dung())], NOTE);
  check(r);
  assert.strictEqual(r.marks.review.final.score, 9); // mất 0,25 ĐS + 0,25 ở 4c + 0,5 Bài 5
  assert.match(r.marks.review.note, /Bài 3: 1.75đ → 2đ, Bài 4: 2đ → 1.5đ/);
  assert.match(prompts[0], /Bài 4 = 1.5đ/);
  // 2) Có lượt đối chiếu và lượt đó lại trả điểm tối đa sai → vẫn đúng ghi chú
  const other = dung(); other.find((x) => x.short === '4c').points = 0;
  r = await grade([res(dung()), res(other), res([I('4c', 0.5, 0.25)])], NOTE);
  check(r);
  // Ghi chú đứng trước mọi khối khác và được nhắc lại ở cả lần 1, lần 2, lượt đối chiếu
  assert.strictEqual(prompts.length, 3);
  prompts.forEach((t) => assert.ok(t.indexOf(NOTE) > 0 && t.indexOf(NOTE) < t.indexOf('CHỈ CHẤM CÁC PHẦN SAU') && t.indexOf(NOTE) < t.indexOf('ĐÁP ÁN CÁC PHẦN KHÁCH QUAN')));
  tasks.forEach((t) => assert.ok(t.includes(NOTE)));
  r.marks.review.comparison.forEach((x, i) => assert.strictEqual(x.final_points, r.marks.items[i].points));
  // Lần 2 ghi nhóm "TLN" cho câu tự luận (dữ liệu thật bài 9144) → vẫn là 1 câu, không cộng 2 lần thành 18đ
  const long = (x) => (x.kind === 'essay' ? { ...x, question: `Tự luận Bài ${x.short}` } : x);
  const tln = dung().map(long).map((x) => (x.kind === 'essay' ? { ...x, group: 'TLN' } : x));
  for (const second of [tln, tln.map((x) => ({ ...x, question: x.short })), tln.map((x) => (x.kind === 'essay' ? { ...x, short: `TLN${x.short}` } : x))]) {
    r = await grade([res(dung().map(long)), res(second), res([])], NOTE);
    check(r);
    assert.strictEqual(r.marks.items.length, dung().length);
    assert.ok(r.marks.items.every((x) => x.group !== 'TLN'));
  }
  // Câu trả lời ngắn thật vẫn là trả lời ngắn
  const { itemKey } = require('../src/services/itemAlign');
  assert.strictEqual(itemKey({ short: '9', group: 'TLN', kind: 'objective', question: 'Câu 9' }), 'TLN9');
  assert.strictEqual(itemKey({ short: '9', group: 'TLN', kind: 'essay', question: 'Trả lời ngắn câu 9' }), 'TLN9');
  assert.strictEqual(itemKey({ short: 'TLN1', kind: 'objective', question: 'TLN câu 1' }), 'TLN1');
  // 3) Không có ghi chú → giữ cách cũ
  r = await grade([res(dung()), res(dung())], '');
  assert.strictEqual(r.marks.review.total.raw_max, 10.25);
  tasks.forEach((t) => assert.ok(!t.includes('NHẮC LẠI')));
  fs.unlinkSync(img);
  console.log('điểm từng bài theo ghi chú: tất cả test ĐẠT');
})().catch((e) => { console.error(e); process.exit(1); });
