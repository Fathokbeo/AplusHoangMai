// Điểm cả bài chỉ có 1 con số: tái hiện 2 bài lớp 7A0 (27/12/2026): chốt 7,25 nhưng hiện 7,84; chốt 9 nhưng hiện 9,73.
// Biểu điểm thật 10đ (TN 4×0,25 + ĐS 1 + TLN 2×0,5 + TL 7) nhưng bài tập đặt TN 1 câu → tổng cấu hình 9,25.
// Chạy: node scripts/test-final-score.js   (không gọi AI: thay generateJsonMulti bằng kết quả giả)
const assert = require('assert');
const fs = require('fs'), os = require('os'), path = require('path');
const gemini = require('../src/services/geminiClient');
let replies = [];
gemini.generateJsonMulti = async (reqs) => reqs.map(() => ({ status: 'fulfilled', value: { json: replies.shift(), model: 'gemini-test', usage: {} } }));
gemini.generateJson = async () => { throw new Error('không được gọi AI trong test'); };
try { require('../src/services/claudeBudget').recordSubmissions = () => {}; } catch { /* bỏ qua */ }
const { gradeGroup, normalizeResult } = require('../src/services/aiGrading');
const { finalTotal, rawMaxScore, partMax, scoreStructured, rescoreForKeyChange } = require('../src/services/homeworkScoring');
const { parsePartsConfig } = require('../src/services/homeworkParts');
const { itemKey, isChild, dedupeItems, alignRuns } = require('../src/services/itemAlign');

const I = (short, max, pts, extra = {}) => {
  const obj = /^(TN|ĐS|TLN)/.test(short);
  return { question: short, short, group: '', kind: obj ? 'objective' : 'essay', max_points: max, points: pts, attempted: pts > 0, status: pts >= max ? 'correct' : pts > 0 ? 'partial' : 'missing', page: 0, errors: [], reason: '', ...extra };
};
const res = (items, rubric_total = 10) => ({ page_rotation: [], page_order: [], rubric_total, items, feedback: 'x', teacher_comment: 'x', comparison: [] });
const rawCfg = JSON.stringify({
  multiple_choice: { enabled: true, answers: ['C'], points: [0.25] },
  true_false: { enabled: true, answers: [['F', 'T', 'F', 'T']], points: [1], tfMode: 'even' },
  short_answer: { enabled: true, answers: ['13200000', '60'], points: [0.5, 0.5] },
  essay: { enabled: true, points: 7 },
});
const cfg = parsePartsConfig(rawCfg);
const det = scoreStructured(cfg, null); // học sinh không điền giao diện → AI chấm hết từ ảnh
const total = (ai, maxScore = 10) => finalTotal({ cfg, det, ai, aiMax: 9.25, maxScore });

(async () => {
  assert.strictEqual(rawMaxScore(cfg), 9.25, 'cấu hình phải ra thang thô 9,25 như bài thật');

  // ── Khoá ý ──
  const key = (short, group, kind) => itemKey({ short, group, kind });
  assert.strictEqual(key('Câu 5a'), key('5a'));
  assert.strictEqual(key('TN câu 3'), key('TN3'));
  assert.strictEqual(key('1', 'TN', 'objective'), key('TN1'));
  assert.notStrictEqual(key('1', 'TN', 'objective'), key('1', 'B1', 'essay'));
  assert.strictEqual(key('Đúng/Sai câu 1'), key('ĐS1'));
  assert.ok(isChild(key('5a'), key('5')) && !isChild(key('12'), key('1')) && !isChild(key('II.1'), key('I')));
  // Dữ liệu thật (bài 9157): lần 1 ghi "TN1"/"ĐS6", lần 2 ghi nhãn "1"/"6" kèm nhóm, có khi thiếu kind → vẫn là 1 câu
  assert.strictEqual(key('1', 'TN'), key('TN1'));
  assert.strictEqual(key('6', 'ĐS', 'essay'), key('ĐS6'));
  const [p, q] = alignRuns(dedupeItems([I('TN1', 0.25, 0.25), I('ĐS5', 0.25, 0.25), I('ĐS6', 0.25, 0.25)]), dedupeItems([I('1', 0.25, 0.25, { group: 'TN' }), I('6', 0.25, 0.25, { group: 'ĐS' })]));
  assert.deepStrictEqual([...new Set([...p, ...q].map((it) => it.key))].sort(), ['TN1', 'ĐS5', 'ĐS6'].sort());
  // Nhóm "TL" chung chung → bài thật
  assert.strictEqual(normalizeResult(res([I('4a', 1, 1, { group: 'TL' })], 1), 1, 1).items[0].group, 'B4');
  // "4" (hình vẽ 0,5) bên cạnh 4a, 4b là ý riêng, không phải trùng
  assert.strictEqual(dedupeItems([I('4', 0.5, 0.5), I('4a', 1, 1), I('4b', 1, 1)]).length, 3);
  assert.strictEqual(dedupeItems([I('5', 0.5, 0), I('5a', 0.25, 0), I('5b', 0.25, 0)]).length, 2);
  // 1 lần bỏ sót hẳn 4c: không bị coi là trùng
  const [x, y] = alignRuns(dedupeItems([I('4a', 1, 1), I('4b', 1, 1)]), dedupeItems([I('4a', 1, 1), I('4b', 1, 1), I('4c', 1, 1)]));
  assert.deepStrictEqual([x.length, y.length], [2, 3]);
  console.log('  ✓ khoá ý, ý trùng, ý thiếu');

  // ── Bài 7,84: 2 lần chấm tách ý khác nhau (B5 ↔ 5a+5b, ĐS1 ↔ 4 ý lẻ, 1 lần gắn nhóm "TL") ──
  const head = [I('TN1', 0.25, 0.25), I('TN2', 0.25, 0.25), I('TN3', 0.25, 0.25), I('TN4', 0.25, 0.25)];
  const body = [I('TLN1', 0.5, 0.5), I('TLN2', 0.5, 0.5), I('1a', 0.5, 0.5), I('1b', 0.5, 0.5), I('1c', 0.5, 0.5), I('2a', 0.5, 0.5), I('2b', 0.5, 0.5), I('3a', 0.5, 0.5), I('3b', 0.5, 0.5), I('3c', 0.5, 0)];
  const run1 = res([...head, I('ĐS1', 1, 1), ...body, I('4a', 1, 1), I('4b', 0.75, 0.75), I('4c', 0.75, 0.25), I('B5', 0.5, 0)]);
  const run2 = res([...head, I('ĐS5', 0.25, 0.25), I('ĐS6', 0.25, 0), I('ĐS7', 0.25, 0.25), I('ĐS8', 0.25, 0.25), ...body,
    I('Bài 4a', 1, 1, { group: 'TL' }), I('Bài 4b', 0.75, 0.5, { group: 'TL' }), I('Bài 4c', 0.75, 0.25, { group: 'TL' }), I('5a', 0.25, 0), I('5b', 0.25, 0)]);
  const review = res([I('ĐS1', 1, 0.75), I('4b', 0.75, 0.75)]);
  replies = [run1, run2, review];
  const img = path.join(os.tmpdir(), `final-score-${process.pid}.jpg`);
  const { createCanvas } = require('@napi-rs/canvas');
  const c = createCanvas(300, 400); c.getContext('2d').fillStyle = '#fff'; c.getContext('2d').fillRect(0, 0, 300, 400);
  fs.writeFileSync(img, c.toBuffer('image/jpeg', 80));
  const header = (ai) => ({ ...total(ai), totalMax: 10, autoParts: [] });
  const [r] = await gradeGroup({ answerFilePath: null, maxScore: 9.25, partsConfig: rawCfg, scope: { multiple_choice: true, true_false: true, short_answer: true, essay: true }, realtime: true },
    [{ files: [img], header }]);
  fs.unlinkSync(img);
  if (!r.ok) throw r.error;
  const sum = (f) => Math.round(r.details.reduce((s, d) => s + d[f], 0) * 100) / 100;
  const rv = r.marks.review;
  assert.strictEqual(sum('max_points'), 10, 'không câu nào bị tính 2 lần');
  assert.strictEqual(sum('points'), 8.25);
  assert.strictEqual(rv.final.score, 8.25, 'nhãn Chốt = tổng các câu');
  assert.strictEqual(total(r.totals).total, 8.25, 'điểm lưu DB = nhãn Chốt');
  assert.strictEqual(rv.total.converted, false);
  assert.deepStrictEqual([rv.run1.score, rv.run2.score, rv.spread], [8.5, 8, 0.5], 'Lần 1 / Lần 2 cùng thang với Chốt');
  assert.strictEqual(rv.comparison.length, r.details.length, 'mỗi câu 1 dòng đối chiếu');
  console.log('  ✓ bài 7,84: các ý không trùng, tổng các câu = Chốt = điểm lưu');

  // ── Bài 9,73: AI chỉ chấm đúng cấu hình 9,25 → quy đổi 1 lần, ra bước tròn, có ghi rõ quy đổi ──
  const t = total({ sumPts: 9, sumMax: 9.25, rubricTotal: 9.25 });
  assert.deepStrictEqual(t, { total: 9.75, raw: 9, rawMax: 9.25, converted: true });
  // Mọi điểm phần AI đều ra bước 0,25
  for (let p = 0; p <= 9.25; p += 0.25) for (const m of [9.25, 10, 10.5, 10.75]) assert.strictEqual((total({ sumPts: p, sumMax: m, rubricTotal: 10 }).total * 4) % 1, 0);
  console.log('  ✓ bài 9,73 → 9,75, không còn số lẻ');

  // ── Không đổi hành vi khác ──
  const thpt = parsePartsConfig(JSON.stringify({ multiple_choice: { enabled: true, answers: Array(12).fill('A'), points: Array(12).fill(0.25) } }));
  const d7 = scoreStructured(thpt, { multiple_choice: [...Array(7).fill('A'), ...Array(5).fill('B')] });
  assert.strictEqual(finalTotal({ cfg: thpt, det: d7, ai: null, aiMax: 10, maxScore: 10 }).total, 5.83, 'bài chỉ máy chấm giữ cách tính cũ');
  // Máy chấm TN/ĐS/TLN + AI chấm tự luận, cấu hình đúng 10đ, ĐS theo thang THPT ra 0,1 → giữ nguyên tổng
  const full = parsePartsConfig(JSON.stringify({ multiple_choice: { enabled: true, answers: Array(12).fill('A'), points: Array(12).fill(0.25) }, true_false: { enabled: true, answers: [['T', 'T', 'T', 'T']], points: [1] }, essay: { enabled: true, points: 6 } }));
  const df = scoreStructured(full, { multiple_choice: Array(12).fill('A'), true_false: [['T', 'F', 'F', 'F']] });
  assert.strictEqual(finalTotal({ cfg: full, det: df, ai: { sumPts: 5.5, sumMax: 6, rubricTotal: 6 }, aiMax: partMax(full, 'essay'), maxScore: 10 }).total, 8.6);
  // Tự luận chưa nộp (không ai chấm) → vẫn tính vào thang
  assert.strictEqual(finalTotal({ cfg: full, det: df, ai: null, aiMax: 10, maxScore: 10 }).total, 3.1);
  // AI bỏ sót ý → tính 0, không phóng điểm
  assert.strictEqual(finalTotal({ cfg: full, det: df, ai: { sumPts: 3, sumMax: 3, rubricTotal: 6 }, aiMax: 6, maxScore: 10 }).total, 6.1);
  assert.strictEqual(typeof rescoreForKeyChange, 'function');
  console.log('  ✓ bài máy chấm, bài hỗn hợp, ý bỏ sót');
  console.log('điểm cả bài: tất cả test ĐẠT');
})().catch((e) => { console.error(e); process.exit(1); });
