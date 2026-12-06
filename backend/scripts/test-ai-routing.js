// Test thứ tự Gemini → Claude trong geminiClient.generateJson (không gọi mạng: thay hàm gọi API bằng hàm giả).
// Chạy: node backend/scripts/test-ai-routing.js
const assert = require('assert');
const path = require('path');

process.env.GEMINI_API_KEYS = 'AIzaFAKEgeminikey000000000000000';
process.env.CLAUDE_API_KEYS = 'sk-ant-api03-FAKEclaudekey0000000000';
delete process.env.CLAUDE_DAILY_BUDGET_USD;
// Không đọc DB / không ghi file thật trong backend/data (mốc hết lượt, tiền Claude đã tiêu)
const fs = require('fs');
const realWrite = fs.writeFileSync;
fs.writeFileSync = (p, ...a) => (String(p).includes(`${path.sep}data${path.sep}`) ? undefined : realWrite(p, ...a));
require.cache[require.resolve('../src/db/database')] = { exports: { getDb: () => { throw new Error('no db in test'); } } };

const keys = require('../src/services/aiKeys');
const cc = require('../src/services/claudeClient');
const gc = require('../src/services/geminiClient');

const log = [];
let claudeBehavior = () => ({ json: { ok: 'claude' }, model: 'claude-opus-5-5', usage: { costUsd: 0.01 } });
cc.generateClaude = async (model, parts, opts, key) => { log.push(`claude:${model}`); assert.ok(key.startsWith('sk-ant-')); return claudeBehavior(); };

// Gemini giả: thay https.request qua postJson? Đơn giản hơn: đánh dấu key Gemini hết lượt ngày cho mọi model.
(async () => {
  // 1) Key nhận đúng hãng
  const all = keys.allKeys();
  assert.deepStrictEqual(all.map((k) => k.provider).sort(), ['claude', 'gemini']);
  assert.deepStrictEqual(keys.keysFor('claude-opus-5-5', { rotate: false }), ['sk-ant-api03-FAKEclaudekey0000000000']);
  assert.deepStrictEqual(keys.keysFor('gemini-3.8-flash', { rotate: false }), ['AIzaFAKEgeminikey000000000000000']);

  // 2) Danh sách model: Claude đứng CUỐI
  const { strongModels, gradingModels } = require('../src/services/aiGrading');
  const sm = strongModels();
  assert.strictEqual(sm[sm.length - 1], 'claude-opus-5-5');
  assert.ok(sm.slice(0, -1).every((m) => m.startsWith('gemini-')));
  assert.strictEqual(gradingModels()[gradingModels().length - 1], 'claude-opus-5-5');

  // 3) Gemini hết lượt NGÀY mọi model → gọi Claude
  const gemModels = sm.filter((m) => m.startsWith('gemini-'));
  gemModels.forEach((m) => keys.markLimited('AIzaFAKEgeminikey000000000000000', m, 30, '429 quota [PerDay]'));
  const r = await gc.generateJson(sm, [{ text: 'đề' }], {});
  assert.strictEqual(r.json.ok, 'claude');
  assert.deepStrictEqual(log, ['claude:claude-opus-5-5']);

  // 4) Claude 429 → báo quota, có retryAt
  claudeBehavior = () => { const e = new Error('429 claude-opus-5-5: rate_limit_error'); e.status = 429; e.retryDelaySec = 0.001; throw e; };
  await assert.rejects(gc.generateJson(sm, [{ text: 'đề' }], {}), (e) => e.quota === true && e.retryAt > Date.now());

  // 5) Trần ngân sách: vượt → Claude biến khỏi danh sách model
  process.env.CLAUDE_DAILY_BUDGET_USD = '0.005';
  assert.ok(require('../src/services/claudeBudget').today().over, 'đã tiêu 0.01 > trần 0.005');
  assert.ok(!strongModels().includes('claude-opus-5-5'));
  delete process.env.CLAUDE_DAILY_BUDGET_USD;

  await new Promise((r) => setTimeout(r, 1500)); // key Claude hết "giới hạn/phút" giả của bước 4
  process.env.CLAUDE_API_KEYS = 'sk-ant-api03-FAKEclaudekey1111111111'; // key mới, chưa bị đánh dấu ở bước 4
  // 5b) Giữ chỗ theo nhóm: ước tính mặc định 0.8 × 1.2 = 0.96/bài; trần 2.0 (đã tiêu 0.01)
  const budget = require('../src/services/claudeBudget');
  process.env.CLAUDE_DAILY_BUDGET_USD = '2.0';
  claudeBehavior = () => ({ json: { ok: 'claude' }, model: 'claude-opus-5-5', usage: { costUsd: 1.5 } });
  log.length = 0;
  //   nhóm 3 em cần ≈2.88 > còn ≈1.99 → KHÔNG gọi Claude lần nào
  await assert.rejects(budget.withGroupTicket(3, () => gc.generateJson(sm, [{ text: 'đề' }], {})), (e) => e.quota === true && /không đủ/.test(e.message));
  assert.deepStrictEqual(log, [], 'nhóm không đủ ngân sách thì chưa tốn đồng nào');
  //   nhóm 1 em cần 0.96 → giữ chỗ; lượt 1 tiêu 1.5, lượt 2 vẫn chạy dù đã vượt trần (chấm cho xong bài)
  await budget.withGroupTicket(1, async () => {
    await gc.generateJson(sm, [{ text: 'đề' }], {});
    assert.ok(budget.today().reserved_students === 1);
    await gc.generateJson(sm, [{ text: 'đề' }], {});
  });
  assert.strictEqual(log.length, 2, 'nhóm đã giữ chỗ chạy đủ 2 lượt');
  assert.strictEqual(budget.today().reserved, 0, 'xong nhóm thì nhả chỗ');
  assert.ok(!budget.today().canStart && !strongModels().includes('claude-opus-5-5'), 'hết ngân sách → không nhận bài mới');
  //   chi phí mỗi bài → trung bình
  budget.recordSubmissions([0.5, 0.7, 0.6]);
  assert.ok(Math.abs(budget.estimatePerSubmission() - 0.72) < 1e-6, 'ước tính = TB 0.6 × 1.2');
  delete process.env.CLAUDE_DAILY_BUDGET_USD;

  // 6) Batch Google không bao giờ nhận model/key Claude
  assert.strictEqual(keys.batchKey('claude-opus-5-5'), null);

  console.log('định tuyến Gemini → Claude: tất cả test ĐẠT');
})().catch((e) => { console.error('TRƯỢT:', e); process.exit(1); });
