// Test thứ tự Gemini → Claude, vai trò model/effort, và Claude Batch (không gọi mạng).
// Chạy: node backend/scripts/test-ai-routing.js
const assert = require('assert');
const path = require('path');

process.env.GEMINI_API_KEYS = 'AIzaFAKEgeminikey000000000000000';
process.env.CLAUDE_API_KEYS = 'sk-ant-api03-FAKEclaudekey0000000000';
delete process.env.CLAUDE_DAILY_BUDGET_USD;
delete process.env.CLAUDE_GRADING_MODELS;
delete process.env.CLAUDE_EFFORT;
delete process.env.CLAUDE_BATCH;
// Không đọc DB / không ghi file thật trong backend/data (mốc hết lượt, tiền Claude đã tiêu)
const fs = require('fs');
const realWrite = fs.writeFileSync;
fs.writeFileSync = (p, ...a) => (String(p).includes(`${path.sep}data${path.sep}`) ? undefined : realWrite(p, ...a));
require.cache[require.resolve('../src/db/database')] = { exports: { getDb: () => { throw new Error('no db in test'); } } };

const keys = require('../src/services/aiKeys');
const cc = require('../src/services/claudeClient');
const gc = require('../src/services/geminiClient');
const claudeRoles = require('../src/services/claudeRoles');
const aiGrading = require('../src/services/aiGrading');

const realGenerateClaude = cc.generateClaude;
const realGenerateClaudeBatch = cc.generateClaudeBatch;

const log = [];
let claudeBehavior = (model) => ({ json: { ok: 'claude' }, model, usage: { costUsd: 0.01 } });
cc.generateClaude = async (model, parts, opts, key) => {
  log.push({ model, effort: cc.resolveEffort(opts), claudeEffort: opts && opts.claudeEffort });
  assert.ok(key.startsWith('sk-ant-'));
  return claudeBehavior(model, parts, opts, key);
};

(async () => {
  // 1) Key nhận đúng hãng
  const all = keys.allKeys();
  assert.deepStrictEqual(all.map((k) => k.provider).sort(), ['claude', 'gemini']);
  assert.deepStrictEqual(keys.keysFor('claude-sonnet-5-6', { rotate: false }), ['sk-ant-api03-FAKEclaudekey0000000000']);
  assert.deepStrictEqual(keys.keysFor('gemini-3.8-flash', { rotate: false }), ['AIzaFAKEgeminikey000000000000000']);

  // 2) Danh sách model: Claude đứng CUỐI (mặc định grade1 = claude-sonnet-5-6)
  const { strongModels, gradingModels } = aiGrading;
  const sm = strongModels();
  // Lượt 2 Gemini ưu tiên gemini-3.8-flash; lượt 1 / đối chiếu giữ Helium đầu, Hydrogen kế tiếp; Claude vẫn đứng cuối
  const p2 = aiGrading.withRole(sm, 'grade2');
  assert.strictEqual(p2[0], 'gemini-3.8-flash');
  assert.deepStrictEqual(p2.slice(1, 3), ['gemini-helium', 'gemini-4-hydrogen']);
  assert.strictEqual(p2.length, sm.length);
  assert.strictEqual(p2[p2.length - 1], 'claude-haiku-5-5');
  assert.strictEqual(aiGrading.withRole(sm, 'grade1')[0], 'gemini-helium');
  assert.strictEqual(aiGrading.withRole(sm, 'review')[0], 'gemini-helium');
  process.env.GEMINI_PASS2_MODEL = 'off';
  assert.strictEqual(aiGrading.withRole(sm, 'grade2')[0], 'gemini-helium');
  delete process.env.GEMINI_PASS2_MODEL;
  assert.strictEqual(sm[sm.length - 1], 'claude-sonnet-5-6');
  assert.ok(sm.slice(0, -1).every((m) => m.startsWith('gemini-')));
  assert.strictEqual(gradingModels()[gradingModels().length - 1], 'claude-sonnet-5-6');

  // 3) Gemini hết lượt NGÀY mọi model → gọi Claude
  const gemModels = [...new Set([
    ...sm.filter((m) => m.startsWith('gemini-')),
    'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-flash-lite-latest', 'gemini-2.5-flash-lite',
  ])];
  gemModels.forEach((m) => keys.markLimited('AIzaFAKEgeminikey000000000000000', m, 30, '429 quota [PerDay]'));
  const r = await gc.generateJson(sm, [{ text: 'đề' }], {});
  assert.strictEqual(r.json.ok, 'claude');
  assert.deepStrictEqual(log.map((x) => x.model), ['claude-sonnet-5-6']);

  // 4) Claude 429 → báo quota, có retryAt
  claudeBehavior = () => { const e = new Error('429 claude-sonnet-5-6: rate_limit_error'); e.status = 429; e.retryDelaySec = 0.001; throw e; };
  await assert.rejects(gc.generateJson(sm, [{ text: 'đề' }], {}), (e) => e.quota === true && e.retryAt > Date.now());

  // 5) Trần ngân sách: vượt → Claude biến khỏi danh sách model
  process.env.CLAUDE_DAILY_BUDGET_USD = '0.005';
  assert.ok(require('../src/services/claudeBudget').today().over, 'đã tiêu 0.01 > trần 0.005');
  assert.ok(!strongModels().includes('claude-sonnet-5-6'));
  delete process.env.CLAUDE_DAILY_BUDGET_USD;

  await new Promise((res) => setTimeout(res, 1500)); // key Claude hết "giới hạn/phút" giả của bước 4
  process.env.CLAUDE_API_KEYS = 'sk-ant-api03-FAKEclaudekey1111111111'; // key mới, chưa bị đánh dấu ở bước 4
  // 5b) Giữ chỗ theo nhóm: ước tính 0.25 × 1.2 = 0.30/bài (đặt qua env, không phụ thuộc mặc định); trần 0.70 (đã tiêu 0.01 → còn 0.69)
  process.env.CLAUDE_EST_PER_SUBMISSION_USD = '0.25';
  const budget = require('../src/services/claudeBudget');
  process.env.CLAUDE_DAILY_BUDGET_USD = '0.70';
  claudeBehavior = (model) => ({ json: { ok: 'claude' }, model, usage: { costUsd: 0.5 } });
  log.length = 0;
  //   nhóm 3 em cần ≈0.90 > còn ≈0.69 → KHÔNG gọi Claude lần nào
  await assert.rejects(budget.withGroupTicket(3, () => gc.generateJson(sm, [{ text: 'đề' }], {})), (e) => e.quota === true && /không đủ/.test(e.message));
  assert.deepStrictEqual(log, [], 'nhóm không đủ ngân sách thì chưa tốn đồng nào');
  //   nhóm 1 em cần 0.30 → giữ chỗ; lượt 1 tiêu 0.5, lượt 2 vẫn chạy dù đã vượt trần (chấm cho xong bài)
  await budget.withGroupTicket(1, async () => {
    await gc.generateJson(sm, [{ text: 'đề' }], {});
    assert.ok(budget.today().reserved_students === 1);
    await gc.generateJson(sm, [{ text: 'đề' }], {});
  });
  assert.strictEqual(log.length, 2, 'nhóm đã giữ chỗ chạy đủ 2 lượt');
  assert.strictEqual(budget.today().reserved, 0, 'xong nhóm thì nhả chỗ');
  assert.ok(!budget.today().canStart && !strongModels().includes('claude-sonnet-5-6'), 'hết ngân sách → không nhận bài mới');
  //   chi phí mỗi bài → trung bình
  budget.recordSubmissions([0.5, 0.7, 0.6]);
  assert.ok(Math.abs(budget.estimatePerSubmission() - 0.72) < 1e-6, 'ước tính = TB 0.6 × 1.2');

  // 5c) TRẦN CỨNG: nhóm đã giữ chỗ cũng dừng khi tiêu tới trần + 10%
  const spentNow = budget.today().usd; // ≈3.01
  process.env.CLAUDE_DAILY_BUDGET_USD = String(spentNow + 1.0); // còn 1.0 ≥ 0.72 → giữ chỗ được; trần cứng = trần × 1.1
  claudeBehavior = () => ({ json: { ok: 'claude' }, model: 'claude-sonnet-5-6', usage: { costUsd: 1.5 } });
  log.length = 0;
  await assert.rejects(budget.withGroupTicket(1, async () => {
    await gc.generateJson(sm, [{ text: 'đề' }], {}); // tiêu 1.5 → vượt trần cứng
    await gc.generateJson(sm, [{ text: 'đề' }], {}); // bị chặn dù nhóm đã giữ chỗ
  }), (e) => e.quota === true && /trần cứng/.test(e.message));
  assert.strictEqual(log.length, 1, 'chỉ lượt đầu chạy, lượt sau bị trần cứng chặn');
  assert.ok(budget.today().hard_stop);

  // 5d) Ngân sách còn ít + đang có nhóm khác chấm → nhóm mới chờ (hẹn lại ~2 phút), không giữ chỗ chồng lên
  process.env.CLAUDE_DAILY_BUDGET_USD = String(budget.today().usd + 1.8); // còn 1.8: nhóm A giữ 0.72, còn 1.08 < 2 × 0.72
  let releaseA;
  const holdA = new Promise((r) => { releaseA = r; });
  claudeBehavior = async () => { await holdA; return { json: { ok: 'claude' }, model: 'claude-sonnet-5-6', usage: { costUsd: 0.01 } }; };
  log.length = 0;
  const groupA = budget.withGroupTicket(1, () => gc.generateJson(sm, [{ text: 'đề A' }], {}));
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(budget.today().reserved_students, 1, 'nhóm A đã giữ chỗ');
  await assert.rejects(budget.withGroupTicket(1, () => gc.generateJson(sm, [{ text: 'đề B' }], {})),
    (e) => e.quota === true && /chờ xong/.test(e.message) && e.retryAt - Date.now() < 5 * 60_000);
  releaseA();
  await groupA;
  assert.strictEqual(log.length, 1, 'chỉ nhóm A gọi Claude');
  delete process.env.CLAUDE_DAILY_BUDGET_USD;

  // 6) Batch Google không bao giờ nhận model/key Claude
  assert.strictEqual(keys.batchKey('claude-sonnet-5-6'), null);

  // 7) Model + effort theo vai trò: lượt 1 (sonnet/high), lượt 2 (haiku/medium), đối chiếu (opus/high), light (haiku/low)
  log.length = 0;
  let stepIdx = 0;
  const gradingResponses = [
    { items: [{ question: 'TN câu 1', short: 'TN1', points: 1, max_points: 1, attempted: true, status: 'correct' }], feedback: 'ok' },
    { items: [{ question: 'TN câu 1', short: 'TN1', points: 0, max_points: 1, attempted: true, status: 'wrong' }], feedback: 'ok' },
    { items: [{ question: 'TN câu 1', short: 'TN1', points: 1, max_points: 1, attempted: true, status: 'correct' }], comparison: [{ question: 'TN câu 1', final_points: 1, analysis: 'đúng' }], feedback: 'ok' },
  ];
  claudeBehavior = (model) => {
    const json = gradingResponses[stepIdx++] || { overview: 'phương trình bậc hai' };
    return { json, model, usage: { costUsd: 0.01 } };
  };
  const common = {
    maxScore: 1,
    realtime: true,
    partsConfig: { multiple_choice: { enabled: true, count: 1, points: 1, answers: ['A'] } },
    scope: { multiple_choice: true },
  };
  const [gRes] = await aiGrading.gradeGroup(common, [{ files: [], studentAnswers: { multiple_choice: ['A'] } }]);
  assert.strictEqual(gRes.ok, true);
  assert.strictEqual(gRes.marks.review.used_fallback, false, 'model Claude theo vai trò không bị coi là model dự phòng');
  const rubric = await aiGrading.generateFeedbackRubric(__filename);
  assert.strictEqual(rubric.overview, 'phương trình bậc hai');
  assert.deepStrictEqual(log.map((x) => [x.model, x.effort]), [
    ['claude-sonnet-5-6', 'medium'],
    ['claude-haiku-5-5', 'medium'],
    ['claude-opus-5-6', 'high'],
    ['claude-haiku-5-5', 'low'],
  ]);

  // 8) saveSettings đổi grade2 → sonnet thì lượt 2 dùng sonnet; id lạ / vai trò lạ → throw
  assert.throws(() => claudeRoles.saveSettings({ models: { grade2: 'claude-khong-ton-tai' } }), /Model không hợp lệ/);
  assert.throws(() => claudeRoles.saveSettings({ models: { roleLa: 'claude-sonnet-5-6' } }), /Vai trò không hợp lệ/);
  claudeRoles.saveSettings({ models: { grade2: 'claude-sonnet-5-6' } });
  log.length = 0;
  stepIdx = 0;
  gradingResponses[1] = gradingResponses[0]; // khớp điểm → không cần đối chiếu
  await aiGrading.gradeGroup(common, [{ files: [], studentAnswers: { multiple_choice: ['A'] } }]);
  assert.deepStrictEqual(log.map((x) => [x.model, x.effort]), [
    ['claude-sonnet-5-6', 'medium'],
    ['claude-sonnet-5-6', 'medium'],
  ]);
  // Cài đặt cũ còn ghi model 5.5 → hiểu là bản 5.6 cùng dòng, không rơi về mặc định
  claudeRoles.saveSettings({ models: { grade2: 'claude-opus-5-5' } });
  assert.strictEqual(claudeRoles.modelFor('grade2'), 'claude-opus-5-6');
  claudeRoles.saveSettings({ models: { grade2: 'claude-haiku-5-5' } }); // trả lại mặc định
  // Gemini Helium phải được gửi mức suy nghĩ như các model Gemini mạnh khác
  assert.ok(aiGrading.strongModels().includes('gemini-helium'));

  // 9) Tích hợp Claude Batch qua geminiClient: gom lô, quá MAX_WAIT → cancel + rơi về realtime, CLAUDE_BATCH=0 → không tạo lô
  cc.generateClaude = realGenerateClaude;
  cc.generateClaudeBatch = realGenerateClaudeBatch;
  process.env.CLAUDE_BATCH_GATHER_MS = '25';
  process.env.CLAUDE_BATCH_POLL_MS = '20';
  process.env.CLAUDE_BATCH_MAX_WAIT_MIN = '1';

  let batchCreateCalls = 0;
  let batchCancelCalls = 0;
  let streamCalls = 0;
  let hangBatch = false;
  let bSeq = 0;
  const bMap = new Map();
  cc._setClientFactory(() => ({
    messages: {
      stream(params) {
        streamCalls += 1;
        const handlers = {};
        return {
          on(ev, fn) { (handlers[ev] = handlers[ev] || []).push(fn); return this; },
          async finalMessage() {
            (handlers.streamEvent || []).forEach((fn) => fn({ type: 'message_start' }));
            return {
              model: params.model,
              stop_reason: 'end_turn',
              content: [{ type: 'text', text: JSON.stringify({ via: 'realtime', text: params.messages[0].content[0].text }) }],
              usage: { input_tokens: 1000, output_tokens: 200 },
            };
          },
        };
      },
      batches: {
        async create({ requests }) {
          batchCreateCalls += 1;
          const id = `b_${++bSeq}`;
          bMap.set(id, { requests, polls: 0 });
          return { id, processing_status: 'in_progress' };
        },
        async retrieve(id) {
          const b = bMap.get(id);
          b.polls += 1;
          return { id, processing_status: !hangBatch && b.polls >= 1 ? 'ended' : 'in_progress' };
        },
        async results(id) {
          const b = bMap.get(id);
          return (async function* () {
            for (const req of b.requests) {
              yield {
                custom_id: req.custom_id,
                result: {
                  type: 'succeeded',
                  message: {
                    model: req.params.model,
                    stop_reason: 'end_turn',
                    content: [{ type: 'text', text: JSON.stringify({ via: 'batch', text: req.params.messages[0].content[0].text }) }],
                    usage: { input_tokens: 1000, output_tokens: 200 },
                  },
                },
              };
            }
          }());
        },
        async cancel(id) {
          batchCancelCalls += 1;
          return { id, processing_status: 'canceling' };
        },
      },
    },
  }));

  // 9a) 2 yêu cầu cùng key qua generateJsonMulti(batch:true) → 1 lần create, nửa giá
  const [m1, m2] = await gc.generateJsonMulti([
    { models: sm, parts: [{ text: 'multi-batch-1' }], opts: { claudeEffort: 'high' } },
    { models: sm, parts: [{ text: 'multi-batch-2' }], opts: { claudeEffort: 'medium' } },
  ], { batch: true });
  assert.strictEqual(m1.status, 'fulfilled');
  assert.strictEqual(m2.status, 'fulfilled');
  assert.strictEqual(batchCreateCalls, 1);
  assert.strictEqual(m1.value.json.via, 'batch');
  assert.strictEqual(m1.value.usage.batch, true);

  // 9b) Batch quá MAX_WAIT → cancel + rơi về realtime, vẫn có kết quả
  hangBatch = true;
  process.env.CLAUDE_BATCH_MAX_WAIT_MIN = '0.0005'; // 30ms
  const fallbackRes = await gc.generateJson(sm, [{ text: 'timeout-fallback-1' }], { claudeBatch: true });
  assert.strictEqual(batchCancelCalls, 1, 'quá MAX_WAIT phải cancel lô');
  assert.strictEqual(streamCalls, 1, 'sau khi cancel phải rơi về realtime');
  assert.strictEqual(fallbackRes.json.via, 'realtime');

  // 9c) CLAUDE_BATCH=0 → không gọi batches.create
  hangBatch = false;
  process.env.CLAUDE_BATCH_MAX_WAIT_MIN = '1';
  process.env.CLAUDE_BATCH = '0';
  const createBefore = batchCreateCalls;
  const noBatchRes = await gc.generateJson(sm, [{ text: 'no-batch-env' }], { claudeBatch: true });
  assert.strictEqual(batchCreateCalls, createBefore, 'CLAUDE_BATCH=0 không được gọi batches.create');
  assert.strictEqual(noBatchRes.json.via, 'realtime');
  delete process.env.CLAUDE_BATCH;

  console.log('định tuyến Gemini → Claude: tất cả test ĐẠT');
})().catch((e) => { console.error('TRƯỢT:', e); process.exit(1); });
