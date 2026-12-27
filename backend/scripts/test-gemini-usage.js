// HỢP ĐỒNG — đếm MỌI lượt gọi Gemini (kể cả lượt lỗi, vì Google vẫn trừ lượt) theo key × model × ngày lượt.
// KHÔNG sửa file này khi cài đặt. Chạy: node scripts/test-gemini-usage.js
const assert = require('assert');
const { DatabaseSync } = require('node:sqlite');
const gu = require('../src/services/geminiUsage');

// ── classify(err): lỗi → loại ────────────────────────────────────────────────────────────────
const E = (message, extra = {}) => Object.assign(new Error(message), extra);
assert.strictEqual(gu.classify(null), 'ok');
assert.strictEqual(gu.classify(E('429 RESOURCE_EXHAUSTED Quota exceeded [GenerateRequestsPerDayPerProjectPerModel-FreeTier]', { status: 429 })), 'quota_day');
assert.strictEqual(gu.classify(E('429 RESOURCE_EXHAUSTED quota PerDay', { status: 429 })), 'quota_day');
assert.strictEqual(gu.classify(E('429 RESOURCE_EXHAUSTED Quota exceeded [GenerateRequestsPerMinutePerProjectPerModel-FreeTier]', { status: 429 })), 'quota_minute');
assert.strictEqual(gu.classify(E('RESOURCE_EXHAUSTED')), 'quota_minute');
assert.strictEqual(gu.classify(E('503 UNAVAILABLE: The model is overloaded', { status: 503 })), 'overloaded');
assert.strictEqual(gu.classify(E('This model is currently experiencing high demand')), 'overloaded');
assert.strictEqual(gu.classify(E('Request timeout after 300s')), 'timeout');
assert.strictEqual(gu.classify(E('The operation was aborted')), 'timeout');
assert.strictEqual(gu.classify(E('gemini-4-hydrogen: JSON hỏng (finishReason=MAX_TOKENS)', { retryable: true })), 'bad_output');
assert.strictEqual(gu.classify(E('gemini-3.6-flash: AI không trả về JSON hợp lệ', { retryable: true })), 'bad_output');
assert.strictEqual(gu.classify(E('API key not valid', { status: 400 })), 'key_error');
assert.strictEqual(gu.classify(E('forbidden', { status: 403 })), 'key_error');
assert.strictEqual(gu.classify(E('500 INTERNAL', { status: 500 })), 'other');
assert.deepStrictEqual(gu.OUTCOMES, ['ok', 'quota_day', 'quota_minute', 'overloaded', 'timeout', 'bad_output', 'key_error', 'cancelled', 'other']);
console.log('  ✓ classify');

// ── quotaDay: ngày lượt của Google (reset lúc nửa đêm giờ Thái Bình Dương ≈ 15h VN) ──────────────
// 16/12 14:00 VN = 15/12 23:00 PST (UTC-8) → ngày lượt 2026-12-15; 16/12 16:00 VN = 16/12 01:00 PST → 2026-12-16
assert.strictEqual(gu.quotaDay(Date.parse('2026-12-16T07:00:00Z')), '2026-12-15');
assert.strictEqual(gu.quotaDay(Date.parse('2026-12-16T09:00:00Z')), '2026-12-16');
console.log('  ✓ quotaDay');

// ── record + stats với DB thật (node:sqlite) ────────────────────────────────────────────────
const db = new DatabaseSync(':memory:');
gu._setDb(db);
const T = Date.parse('2026-12-16T10:00:00Z'); // ngày lượt 2026-12-16
const KA = 'AIzaSyKEY_A_000000000000000000000000';
const KB = 'AIzaSyKEY_B_000000000000000000000000';
gu.record(KA, 'gemini-4-hydrogen', 'ok', T);
gu.record(KA, 'gemini-4-hydrogen', 'ok', T + 1000);
gu.record(KA, 'gemini-4-hydrogen', 'bad_output', T + 2000);
gu.record(KA, 'gemini-3.8-flash', 'quota_day', T + 3000);
gu.record(KB, 'gemini-4-hydrogen', 'overloaded', T + 4000);
gu.record(KB, 'gemini-4-hydrogen', 'ok', Date.parse('2026-12-15T10:00:00Z')); // ngày lượt khác
assert.throws(() => gu.record(KA, 'gemini-4-hydrogen', 'lạ', T), /outcome/);

// Không lưu key thật vào DB
const dump = JSON.stringify(db.prepare('SELECT * FROM gemini_calls').all());
assert.ok(!dump.includes(KA) && !dump.includes(KB), 'không lưu key thật');
assert.strictEqual(gu.keyId(KA).length, 16);

const s = gu.stats('2026-12-16');
assert.strictEqual(s.day, '2026-12-16');
assert.deepStrictEqual(s.total, { calls: 5, ok: 2, quota_day: 1, quota_minute: 0, overloaded: 1, timeout: 0, bad_output: 1, key_error: 0, cancelled: 0, other: 0 });
const a = s.keys[gu.keyId(KA)];
assert.strictEqual(a.calls, 4);
assert.strictEqual(a.ok, 2);
assert.deepStrictEqual(a.models['gemini-4-hydrogen'], { calls: 3, ok: 2, quota_day: 0, quota_minute: 0, overloaded: 0, timeout: 0, bad_output: 1, key_error: 0, cancelled: 0, other: 0 });
assert.strictEqual(a.models['gemini-3.8-flash'].quota_day, 1);
assert.strictEqual(s.keys[gu.keyId(KB)].calls, 1);
// theo model trên mọi key
assert.strictEqual(s.models['gemini-4-hydrogen'].calls, 4);
assert.strictEqual(s.models['gemini-4-hydrogen'].ok, 2);
// ngày khác
assert.strictEqual(gu.stats('2026-12-15').total.calls, 1);
// mặc định = ngày lượt hiện tại; ngày không có gì → 0
assert.strictEqual(gu.stats('2020-01-01').total.calls, 0);
assert.deepStrictEqual(gu.stats('2020-01-01').keys, {});
assert.strictEqual(typeof gu.stats().day, 'string');
// record không bao giờ ném lỗi vì DB (DB hỏng → bỏ qua / bộ nhớ)
gu._setDb({ prepare() { throw new Error('db hỏng'); }, exec() { throw new Error('db hỏng'); } });
gu.record(KA, 'gemini-4-hydrogen', 'ok', T);
console.log('  ✓ record / stats');

console.log('đếm lượt Gemini: tất cả test ĐẠT');
