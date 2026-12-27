// HỢP ĐỒNG — chấm GẤP (giáo viên bấm "Chấm lại" / "Chấm ngay"): gọi song song nhiều key, Gemini lỗi → Claude ngay.
// Chạy: node scripts/test-urgent-grading.js   (không gọi mạng, không ghi DB)
const assert = require('assert');
const fs = require('fs'), path = require('path'), https = require('https');
const { EventEmitter } = require('events');
const G = Array.from({ length: 6 }, (_, i) => `AIzaFAKEurgent${i}00000000000000000`);
process.env.GEMINI_API_KEYS = G.join(',');
process.env.CLAUDE_API_KEYS = 'sk-ant-api03-urgenturgenturgenturgent';
['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'ANTHROPIC_API_KEY', 'CLAUDE_GRADING_MODELS'].forEach((k) => delete process.env[k]);
Object.assign(process.env, { GEMINI_MODEL_GAP_MS: '0', GEMINI_URGENT_HEDGE_MS: '60', GEMINI_URGENT_MAX_MS: '400', GEMINI_URGENT_PARALLEL: '3', GEMINI_URGENT_START: '2' });
const realWrite = fs.writeFileSync;
fs.writeFileSync = (p, ...a) => (String(p).includes(`${path.sep}data${path.sep}`) ? undefined : realWrite(p, ...a));
require.cache[require.resolve('../src/db/database')] = { exports: { getDb: () => { throw new Error('no db in test'); } } };
['log', 'warn'].forEach((k) => { const o = console[k]; console[k] = (...a) => (/^\[(gemini|claude|ai)\]/.test(String(a[0])) ? undefined : o(...a)); });

// Mạng giả: handler(model, key, n) → { status, body, ms } ; ms = Infinity: treo
let handler, calls, live, peak;
const reset = (h) => { handler = h; calls = []; live = 0; peak = 0; };
https.request = (url, opts, cb) => {
  const req = new EventEmitter();
  const model = String(url).match(/models\/([^:]+):/)[1], key = opts.headers['x-goog-api-key'];
  const c = { model, key, at: Date.now(), destroyed: false };
  let done = false;
  const end = () => { if (!done) { done = true; live -= 1; } };
  req.setTimeout = () => req;
  req.destroy = (e) => { if (done) return req; c.destroyed = true; end(); setImmediate(() => req.emit('error', e || new Error('aborted'))); return req; };
  req.end = () => {
    calls.push(c); live += 1; peak = Math.max(peak, live);
    const r = handler(model, key, calls.length);
    if (r.ms === Infinity) return;
    setTimeout(() => {
      if (done) return; end();
      const res = new EventEmitter(); res.statusCode = r.status; cb(res);
      res.emit('data', Buffer.from(JSON.stringify(r.body))); res.emit('end');
    }, r.ms || 1);
  };
  return req;
};
const ok = (tag, ms) => ({ status: 200, ms, body: { candidates: [{ content: { parts: [{ text: JSON.stringify({ tag }) }] } }], usageMetadata: { promptTokenCount: 10 } } });
const err = (status, message, ms) => ({ status, ms, body: { error: { message } } });
const over = (ms) => err(503, 'The model is overloaded', ms);
const hang = { ms: Infinity };

const claude = require('../src/services/claudeClient');
let claudeCalls = 0, claudeFn;
claude.generateClaude = async (model) => { claudeCalls += 1; return claudeFn(model); };
const budget = require('../src/services/claudeBudget');
budget.claimForCall = () => ({ ok: true }); budget.recordSpend = () => {};
const { generateJson } = require('../src/services/geminiClient');
const claudeOk = async (model) => ({ json: { tag: 'claude' }, model, usage: {} });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const run = (models, extra = {}) => generateJson(models, [{ text: 'x' }], { urgent: true, ...extra });
// Mỗi ca dùng tên model riêng → trạng thái "quá tải" của ca trước không ảnh hưởng
const M = (n, k = 3) => Array.from({ length: k }, (_, i) => `gemini-3-t${n}${'abc'[i]}`);
const C = 'claude-sonnet-5-6';

(async () => {
  claudeFn = claudeOk;
  // 1) Lượt đầu treo → lượt khác (key khác, model khác) trả trước được dùng; các lượt thừa bị HUỶ
  let m = M(1);
  reset((model) => (model === m[0] ? hang : ok(model, 30)));
  let r = await run([...m, C]);
  assert.strictEqual(r.json.tag, m[1]);
  await wait(20);
  assert.ok(calls.length >= 2 && new Set(calls.map((c) => c.key)).size === calls.length, 'mỗi lượt 1 key khác nhau');
  assert.ok(calls.find((c) => c.model === m[0]).destroyed, 'lượt treo phải bị huỷ khi đã có kết quả');
  assert.strictEqual(live, 0);
  assert.strictEqual(claudeCalls, 0, 'Gemini chấm được thì không tốn tiền Claude');

  // 2) 1 lượt lỗi → mở NGAY lượt thay thế, không chờ nhịp; không vượt quá số lượt song song
  m = M(2);
  reset((model) => (model === m[2] ? ok(model, 5) : over(5)));
  let t0 = Date.now();
  r = await run([...m, C]);
  assert.strictEqual(r.json.tag, m[2]);
  assert.ok(Date.now() - t0 < 300);
  m = M(22);
  reset(() => hang);
  await run([...m, C]);
  assert.ok(peak === 3, `tối đa 3 lượt song song (đo được ${peak})`);
  await wait(20); assert.strictEqual(live, 0, 'xong việc không còn lượt nào treo');
  assert.strictEqual(claudeCalls, 1, 'quá GEMINI_URGENT_MAX_MS không ai trả lời → Claude');

  // 3) Mọi model quá tải → sang Claude ngay, không ngồi chờ 30 giây / 5 phút
  claudeCalls = 0; m = M(3);
  reset(() => over(5));
  t0 = Date.now();
  r = await run([...m, C]);
  assert.strictEqual(r.json.tag, 'claude');
  assert.ok(Date.now() - t0 < 1500, `mất ${Date.now() - t0}ms`);
  assert.strictEqual(new Set(calls.map((c) => c.model)).size, 3, 'thử đủ mọi model trước khi tốn tiền');
  // Model vừa bị báo quá tải: chấm gấp vẫn thử lại 1 lần (quá tải thường chớp nhoáng) rồi mới sang Claude
  reset((model) => (model === m[1] ? ok('hoi', 5) : over(5)));
  r = await run([...m, C]);
  assert.strictEqual(r.json.tag, 'hoi');

  // 4) Quá hạn: Claude được gọi nhưng lượt Gemini đang chạy KHÔNG bị bỏ — ai xong trước dùng người đó
  claudeCalls = 0; m = M(4, 1);
  reset(() => ok('gemini-cham', 600));
  claudeFn = async (model) => { await wait(1500); return claudeOk(model); };
  r = await run([...m, C]);
  assert.strictEqual(r.json.tag, 'gemini-cham');
  assert.strictEqual(claudeCalls, 1);
  // Claude lỗi mà Gemini còn đang chạy → vẫn chờ Gemini
  m = M(5, 1);
  reset(() => ok('gemini-cuu', 700));
  claudeFn = async () => { const e = new Error('529 overloaded_error'); e.status = 400; throw e; };
  r = await run([...m, C]);
  assert.strictEqual(r.json.tag, 'gemini-cuu');

  // 5) 400 do chính yêu cầu → báo luôn, không thử key khác, không gọi Claude
  claudeCalls = 0; claudeFn = claudeOk; m = M(6);
  reset(() => err(400, 'Invalid argument', 5));
  await assert.rejects(run([...m, C]), /Invalid argument/);
  assert.strictEqual(claudeCalls, 0);

  // 6) Không có Claude, mọi model quá tải → lỗi có cờ overloaded + retryAt (hàng đợi dựa vào đó để hẹn lại)
  m = M(7);
  reset(() => over(5));
  await assert.rejects(run(m), (e) => e.overloaded === true && e.retryAt > Date.now());
  // 429: đổi key trên cùng model vẫn chấm được
  m = M(8, 1);
  reset((model, key, n) => (n <= 2 ? err(429, 'RESOURCE_EXHAUSTED', 5) : ok('key-khac', 5)));
  r = await run([...m, C]);
  assert.strictEqual(r.json.tag, 'key-khac');

  // Mọi key đang bận với bài khác → sang Claude ngay; không có Claude → lỗi tạm, hẹn lại sớm
  const keys = require('../src/services/aiKeys');
  claudeCalls = 0; m = M(10, 1);
  reset(() => ok('khong-duoc-goi', 5));
  G.forEach((k) => keys.acquire(k, m[0]));
  r = await run([...m, C]);
  assert.strictEqual(r.json.tag, 'claude'); assert.strictEqual(calls.length, 0);
  await assert.rejects(run(m), (e) => e.overloaded === true && e.retryAt > Date.now());
  G.forEach((k) => keys.release(k, m[0]));

  // 7) Không urgent: hành vi cũ — 1 lượt mỗi lúc
  m = M(9);
  reset((model) => ok(model, 120));
  r = await generateJson([...m, C], [{ text: 'x' }], {});
  assert.strictEqual(r.json.tag, m[0]); assert.strictEqual(calls.length, 1);

  // 8) Chia nhóm cho bài gấp: ít bài → mỗi em 1 lượt gọi (nhiều key, nhanh); nhiều bài → vẫn gom tối đa 3
  const { urgentGroupSize } = require('../src/services/gradingQueue');
  assert.deepStrictEqual([[1, 15], [5, 15], [7, 15], [10, 15], [31, 15], [4, 1]].map(([n, k]) => urgentGroupSize(n, k)), [1, 1, 1, 2, 3, 3]);
  console.log('chấm gấp: tất cả test ĐẠT');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
