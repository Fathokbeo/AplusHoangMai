// HỢP ĐỒNG — tự giãn nhịp gọi Gemini để KHÔNG chạm giới hạn/phút (lượt/phút, token/phút) theo key × model.
// KHÔNG sửa file này khi cài đặt. Chạy: node backend/scripts/test-gemini-pacer.js   (không gọi mạng)
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const { EventEmitter } = require('events');

const K1 = 'AIzaFAKEpacerkey1000000000000000';
const K2 = 'AIzaFAKEpacerkey2000000000000000';
const K3 = 'AIzaFAKEpacerkey3000000000000000';
process.env.GEMINI_API_KEYS = [K1, K2, K3].join(',');
['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'CLAUDE_API_KEYS', 'ANTHROPIC_API_KEY', 'GEMINI_RPM', 'GEMINI_LITE_RPM', 'GEMINI_TPM', 'GEMINI_MODEL_GAP_MS', 'GEMINI_PACER'].forEach((k) => delete process.env[k]);
const realWrite = fs.writeFileSync;
fs.writeFileSync = (p, ...a) => (String(p).includes(`${path.sep}data${path.sep}`) ? undefined : realWrite(p, ...a));
require.cache[require.resolve('../src/db/database')] = { exports: { getDb: () => { throw new Error('no db in test'); } } };

const pacer = require('../src/services/geminiPacer');
const T = 1_800_000_000_000;
const M = 'gemini-4-hydrogen';

// ── 1) Mặc định: 5 lượt/phút (model Lite 10), 250.000 token vào/phút, cách nhau 1500ms/model ──────────
assert.deepStrictEqual(pacer.limits(K1, M), { rpm: 5, tpm: 250000 });
assert.deepStrictEqual(pacer.limits(K1, 'gemini-3.5-flash-lite'), { rpm: 10, tpm: 250000 });
assert.strictEqual(pacer.gapMs(), 1500);

// ── 2) Lượt/phút: cửa sổ trượt 62 giây (2 giây dự phòng lệch giờ), tính riêng từng key × model ─────────
for (let i = 0; i < 5; i++) { assert.strictEqual(pacer.waitMs(K1, M, 1000, T + i * 1000), 0); pacer.start(K1, M, 1000, T + i * 1000); }
assert.strictEqual(pacer.waitMs(K1, M, 1000, T + 5000), 57_000, 'lượt 6 phải chờ lượt đầu ra khỏi cửa sổ');
assert.strictEqual(pacer.waitMs(K2, M, 1000, T + 5000), 0, 'key khác không bị ảnh hưởng');
assert.strictEqual(pacer.waitMs(K1, 'gemini-3.8-flash', 1000, T + 5000), 0, 'model khác không bị ảnh hưởng');
assert.strictEqual(pacer.waitMs(K1, M, 1000, T + 62_000), 0);

// ── 3) Token/phút: ước tính trước, sửa lại theo số thật khi xong ─────────────────────────────────────
pacer._reset();
const t1 = pacer.start(K1, M, 200_000, T);
assert.strictEqual(pacer.waitMs(K1, M, 100_000, T + 2000), 60_000, 'vượt 250k token/phút → chờ');
assert.strictEqual(pacer.waitMs(K1, M, 50_000, T + 2000), 0, 'vừa đủ 250k → được gọi');
pacer.finish(t1, 120_000);
assert.strictEqual(pacer.waitMs(K1, M, 100_000, T + 2000), 0, 'token thật ít hơn ước tính');
pacer.finish(t1, undefined); // không có số thật → giữ nguyên
assert.strictEqual(pacer.waitMs(K1, M, 131_000, T + 2000), 60_000);
// Chờ đúng tới lúc ĐỦ chỗ (không phải tới lúc trống hẳn)
pacer._reset();
pacer.start(K1, M, 100_000, T); pacer.start(K1, M, 100_000, T + 10_000);
assert.strictEqual(pacer.waitMs(K1, M, 100_000, T + 20_000), 42_000);
// Một yêu cầu to hơn cả hạn mức: vẫn gọi được khi cửa sổ trống, không chờ vô tận
pacer._reset();
assert.strictEqual(pacer.waitMs(K1, M, 900_000, T), 0);

// ── 4) Học giới hạn THẬT từ lỗi 429 của Google (err.minuteLimits do geminiClient gắn) ───────────────────
pacer._reset();
pacer.learn(K1, M, { minuteLimits: [{ kind: 'rpm', value: 2 }] });
assert.deepStrictEqual(pacer.limits(K1, M), { rpm: 2, tpm: 250000 });
assert.deepStrictEqual(pacer.limits(K2, M), { rpm: 5, tpm: 250000 }, 'chỉ áp cho key đó');
pacer.learn(K1, M, { minuteLimits: [{ kind: 'tpm', value: 1_000_000 }, { kind: 'rpm', value: 1000 }] });
assert.deepStrictEqual(pacer.limits(K1, M), { rpm: 1000, tpm: 1_000_000 }, 'key trả phí: giới hạn cao hơn mặc định cũng học');
pacer.learn(K1, M, {}); pacer.learn(K1, M, null); pacer.learn(K1, M, { minuteLimits: [{ kind: 'rpm', value: 0 }, { kind: 'tpm', value: NaN }] });
assert.deepStrictEqual(pacer.limits(K1, M), { rpm: 1000, tpm: 1_000_000 }, 'giá trị 0/không hợp lệ → bỏ qua');

// ── 5) Ghi đè bằng biến môi trường (đọc lúc gọi, không đọc 1 lần lúc nạp); tắt hẳn bằng GEMINI_PACER=0 ──
pacer._reset();
process.env.GEMINI_RPM = '3'; process.env.GEMINI_LITE_RPM = '7'; process.env.GEMINI_TPM = '1000'; process.env.GEMINI_MODEL_GAP_MS = '0';
assert.deepStrictEqual(pacer.limits(K1, M), { rpm: 3, tpm: 1000 });
assert.deepStrictEqual(pacer.limits(K1, 'gemini-3.1-flash-lite'), { rpm: 7, tpm: 1000 });
assert.strictEqual(pacer.gapMs(), 0);
pacer.start(K1, M, 1000, T);
assert.ok(pacer.waitMs(K1, M, 1000, T) > 0);
process.env.GEMINI_PACER = '0';
assert.strictEqual(pacer.waitMs(K1, M, 1000, T), 0);
assert.strictEqual(pacer.gapMs(), 0);
['GEMINI_RPM', 'GEMINI_LITE_RPM', 'GEMINI_TPM', 'GEMINI_MODEL_GAP_MS', 'GEMINI_PACER'].forEach((k) => delete process.env[k]);

// ── 6) Ước tính token: chữ ≈ 1 token / 3 ký tự; mỗi ảnh 1120; PDF 1120 mỗi 150KB (ít nhất 1 trang) ─────────
assert.strictEqual(pacer.estimateTokens([{ text: 'a'.repeat(3000) }]), 1000);
assert.strictEqual(pacer.estimateTokens([{ inlineData: { mimeType: 'image/jpeg', data: 'x'.repeat(500_000) } }]), 1120);
assert.strictEqual(pacer.estimateTokens([{ inlineData: { mimeType: 'application/pdf', data: 'x'.repeat(100) } }]), 1120);
assert.strictEqual(pacer.estimateTokens([{ inlineData: { mimeType: 'application/pdf', data: 'x'.repeat(400_000) } }]), 2240); // 400.000 base64 = 300.000 byte = 2 × 150.000
assert.strictEqual(pacer.estimateTokens([]), 0);
console.log('  ✓ geminiPacer');

// ── 7) Nối vào geminiClient: giả lập https.request ───────────────────────────────────────────────────
const https = require('https');
let sent = []; // { model, key, at }
let answer; // (model, key) → { status, body, delay }
https.request = (url, o, cb) => {
  const model = String(url).match(/models\/([^:]+):/)[1];
  const key = o.headers['x-goog-api-key'];
  const req = new EventEmitter();
  req.setTimeout = () => {}; req.destroy = () => {};
  req.end = () => {
    sent.push({ model, key, at: Date.now() });
    const a = answer(model, key);
    setTimeout(() => {
      const res = new EventEmitter(); res.statusCode = a.status;
      cb(res);
      res.emit('data', Buffer.from(JSON.stringify(a.body))); res.emit('end');
    }, a.delay || 5);
  };
  return req;
};
const OK = { status: 200, body: { candidates: [{ content: { parts: [{ text: '{"ok":1}' }] } }], usageMetadata: { promptTokenCount: 777 } } };
const gc = require('../src/services/geminiClient');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const parts = [{ text: 'đề bài' }];
const B = 'gemini-3.8-flash';

(async () => {
  // 7a) 3 key × 2 lượt/phút = 6 lượt chạy ngay; lượt 7 KHÔNG được gửi đi (chờ), không sinh ra 429 nào
  process.env.GEMINI_MODEL_GAP_MS = '0'; process.env.GEMINI_RPM = '2';
  answer = () => OK;
  for (let i = 0; i < 6; i++) await gc.generateJson([M], parts, {});
  const per = {}; sent.forEach((s) => { per[s.key] = (per[s.key] || 0) + 1; });
  assert.deepStrictEqual(per, { [K1]: 2, [K2]: 2, [K3]: 2 });
  let done = false;
  gc.generateJson([M], parts, {}).then(() => { done = true; }, () => { done = true; });
  await sleep(300);
  assert.strictEqual(sent.length, 6, 'lượt vượt giới hạn phải chờ, không gửi');
  assert.strictEqual(done, false);
  // Còn model khác trong danh sách → dùng ngay model kế tiếp, không đứng chờ
  const r = await gc.generateJson([M, B], parts, {});
  assert.strictEqual(r.model, B);
  console.log('  ✓ không vượt lượt/phút, hết chỗ thì sang model kế tiếp');

  // 7b) Gọi dồn cùng lúc trên cùng model → các lượt được tách nhau ≥ GEMINI_MODEL_GAP_MS
  pacer._reset(); sent = [];
  process.env.GEMINI_RPM = '50'; process.env.GEMINI_MODEL_GAP_MS = '80';
  answer = () => ({ ...OK, delay: 200 });
  const C = 'gemini-3.7-flash';
  await Promise.all([1, 2, 3].map(() => gc.generateJson([C], parts, {})));
  const at = sent.filter((s) => s.model === C).map((s) => s.at).sort((a, b) => a - b);
  assert.strictEqual(at.length, 3);
  assert.strictEqual(new Set(sent.map((s) => s.key)).size, 3, 'vẫn chia đều các key');
  assert.ok(at[1] - at[0] >= 65 && at[2] - at[1] >= 65, `cách nhau: ${at[1] - at[0]}, ${at[2] - at[1]}`);
  console.log('  ✓ tách các lượt gọi dồn cùng model');

  // 7c) Đang chờ tới lượt mà model bị báo quá tải → KHÔNG gửi nữa, sang model kế tiếp (chỉ phí 1 lượt)
  pacer._reset(); sent = [];
  const D = 'gemini-3.6-flash', E = 'gemini-3.5-flash';
  answer = (m) => (m === D ? { status: 503, body: { error: { message: 'The model is overloaded', status: 'UNAVAILABLE' } } } : OK);
  const rs = await Promise.all([1, 2, 3].map(() => gc.generateJson([D, E], parts, {})));
  assert.ok(rs.every((x) => x.model === E));
  assert.strictEqual(sent.filter((s) => s.model === D).length, 1, 'chỉ 1 lượt mất vì quá tải');
  console.log('  ✓ quá tải: không gọi dồn');

  // 7e) Hết giờ nghỉ quá tải → chỉ 1 lượt THỬ DÒ, các nhóm khác vẫn dùng model kế tiếp cho tới khi dò thành công
  const realNow = Date.now; let skew = 0; Date.now = () => realNow() + skew;
  const nOf = (m) => sent.filter((s) => s.model === m).length;
  const run = (n) => Promise.all(Array.from({ length: n }, () => gc.generateJson([D, E], parts, {})));
  const jump = () => { skew += 121_000; sent = []; };
  const BUSY = { status: 503, body: { error: { message: 'The model is overloaded', status: 'UNAVAILABLE' } }, delay: 30 };
  process.env.GEMINI_MODEL_GAP_MS = '0';
  answer = (m) => (m === D ? BUSY : OK);
  jump(); await run(3);
  assert.strictEqual(nOf(D), 1, 'vẫn quá tải: chỉ mất 1 lượt dò');
  answer = (m) => (m === D ? { ...OK, delay: 60 } : OK);
  sent = []; await run(2);
  assert.strictEqual(nOf(D), 0, 'dò hỏng → nghỉ tiếp');
  jump(); await run(3);
  assert.strictEqual(nOf(D), 1, 'đang dò: nhóm khác chưa dùng');
  sent = []; await run(3);
  assert.strictEqual(nOf(D), 3, 'dò thành công → mở lại cho mọi nhóm');
  // Lượt dò gặp 429 của riêng 1 key → dò tiếp bằng key khác, không bỏ model
  answer = (m) => (m === D ? BUSY : OK); await run(1);
  let k429 = null;
  answer = (m, k) => { if (m !== D) return OK; if (!k429) k429 = k; return k === k429 ? { status: 429, body: { error: { message: 'Quota exceeded' } } } : OK; };
  jump();
  assert.strictEqual((await run(1))[0].model, D);
  assert.strictEqual(nOf(D), 2);
  // Lượt cũ (gửi TRƯỚC khi model báo quá tải) xong sau → không được mở lại model
  skew += 300_000; sent = [];
  answer = (m) => (m === D ? (nOf(D) === 1 ? { ...OK, delay: 150 } : BUSY) : OK);
  const slow = run(1); await sleep(20); await run(1); await slow;
  sent = []; await run(1);
  assert.strictEqual(nOf(D), 0, 'thành công của lượt cũ không xoá trạng thái quá tải');
  Date.now = realNow;
  console.log('  ✓ thử dò 1 lượt khi hết giờ nghỉ quá tải');

  // 7d) 429 theo phút → đọc quotaValue của Google và nhớ cho key đó
  pacer._reset(); sent = [];
  process.env.GEMINI_MODEL_GAP_MS = '0';
  const L = 'gemini-3.1-flash-lite';
  const minute429 = { status: 429, body: { error: { message: 'Quota exceeded', details: [
    { '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [
      { quotaId: 'GenerateRequestsPerMinutePerProjectPerModel-FreeTier', quotaValue: '4' },
      { quotaId: 'GenerateContentInputTokensPerModelPerMinute-FreeTier', quotaValue: '125000' },
      { quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier', quotaValue: '20' },
    ] }] } } };
  let first = null;
  answer = (m, k) => { if (!first) first = k; return k === first ? minute429 : OK; };
  await gc.generateJson([L], parts, {});
  assert.deepStrictEqual(pacer.limits(first, L), { rpm: 4, tpm: 125000 }, 'không lẫn giới hạn NGÀY vào giới hạn phút');
  console.log('  ✓ học giới hạn từ lỗi 429');

  console.log('OK test-gemini-pacer');
  process.exit(0); // lượt ở 7a còn đang chờ
})().catch((e) => { console.error(e); process.exit(1); });
