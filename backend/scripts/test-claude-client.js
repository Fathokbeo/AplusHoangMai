// Test hợp đồng cho src/services/claudeClient.js — KHÔNG gọi mạng (client giả qua _setClientFactory).
// Chạy: node backend/scripts/test-claude-client.js   (thoát mã 0 = đạt)
const assert = require('assert');
const cc = require('../src/services/claudeClient');

const calls = [];
const order = []; // nhật ký thứ tự gửi / bắt đầu trả lời (test 7)
let script = []; // mỗi phần tử: (params) => ({ events, final }) | throw
function fakeStream(params) {
  const step = script.shift();
  const handlers = {};
  const s = {
    on(ev, fn) { (handlers[ev] = handlers[ev] || []).push(fn); return s; },
    async finalMessage() {
      const r = await step(params);
      await new Promise((res) => setTimeout(res, 20));
      order.push('start');
      (handlers.streamEvent || []).forEach((fn) => fn({ type: 'message_start' }, {}));
      await new Promise((res) => setTimeout(res, r.delay || 30));
      return r.final;
    },
  };
  return s;
}
cc._setClientFactory((apiKey) => ({ messages: { stream: (params) => { calls.push({ apiKey, params }); return fakeStream(params); } } }));

const ok = (json, usage = {}) => () => ({
  final: {
    model: 'claude-opus-5-6', stop_reason: 'end_turn',
    content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: JSON.stringify(json) }],
    usage: { input_tokens: 100, output_tokens: 50, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, ...usage },
  },
});
const apiErr = (status, message, headers = {}) => () => {
  const e = new Error(message); e.status = status; e.headers = new Headers(headers); e.error = { error: { message } }; throw e;
};

(async () => {
  // 1) Nhận diện
  assert.strictEqual(cc.isClaudeModel('claude-opus-5-6'), true);
  assert.strictEqual(cc.isClaudeModel('gemini-3.8-flash'), false);
  assert.strictEqual(cc.isClaudeKey('sk-ant-api03-xxxxxxxxxxxxxxxxxxxxxxxx'), true);
  assert.strictEqual(cc.isClaudeKey('AIzaSyxxxxxxxxxxxxxxxxxxxxxxxx'), false);

  // 2) Đổi schema kiểu Gemini → JSON Schema
  const js = cc.toJsonSchema({
    type: 'OBJECT',
    properties: {
      a: { type: 'STRING', description: 'x' },
      b: { type: 'ARRAY', items: { type: 'INTEGER', enum: [0, 90] } },
      c: { type: 'OBJECT', properties: { d: { type: 'NUMBER' } }, required: ['d'], propertyOrdering: ['d'] },
    },
    required: ['a'],
    propertyOrdering: ['b', 'a', 'c'],
  });
  assert.strictEqual(js.type, 'object');
  assert.strictEqual(js.additionalProperties, false);
  assert.deepStrictEqual(Object.keys(js.properties), ['b', 'a', 'c'], 'thứ tự thuộc tính theo propertyOrdering');
  assert.strictEqual(js.properties.b.items.type, 'integer');
  assert.deepStrictEqual(js.properties.b.items.enum, [0, 90]);
  assert.strictEqual(js.properties.c.additionalProperties, false);
  assert.ok(!JSON.stringify(js).includes('propertyOrdering'));

  // 3) Đổi parts → content block + điểm cache
  const base = cc.withCacheBreak({ text: 'luật chấm' });
  const parts = [
    base,
    { inlineData: { mimeType: 'application/pdf', data: 'UEZE' } },
    cc.withCacheBreak({ inlineData: { mimeType: 'image/jpeg', data: 'SlBH' } }),
    { text: 'NHIỆM VỤ' },
  ];
  assert.strictEqual(JSON.stringify(base), '{"text":"luật chấm"}', 'dấu cache không lọt vào JSON gửi Gemini');
  const blocks = cc.toClaudeContent(parts);
  assert.strictEqual(blocks[0].type, 'text');
  assert.strictEqual(blocks[1].type, 'document');
  assert.strictEqual(blocks[1].source.media_type, 'application/pdf');
  assert.strictEqual(blocks[2].type, 'image');
  assert.deepStrictEqual(blocks[0].cache_control, { type: 'ephemeral' });
  assert.deepStrictEqual(blocks[2].cache_control, { type: 'ephemeral' });
  assert.ok(!blocks[1].cache_control && !blocks[3].cache_control);

  // 4) Gọi thành công: tham số đúng, trả JSON + usage
  const KEY = 'sk-ant-api03-aaaaaaaaaaaaaaaaaaaaaaaa' + Date.now(); // khoá riêng mỗi lần chạy: kết quả lô lưu trong DB 3 ngày, dùng lại khoá thì lần chạy sau trượt
  script = [ok({ x: 1 }, { cache_read_input_tokens: 900 })];
  const schema = { type: 'OBJECT', properties: { x: { type: 'INTEGER' } }, required: ['x'] };
  const r = await cc.generateClaude('claude-opus-5-6', parts, { schema, thinkingLevel: 'high', maxOutputTokens: 32768, temperature: 0.1, mediaResolution: 'HIGH' }, KEY);
  assert.deepStrictEqual(r.json, { x: 1 });
  assert.strictEqual(r.model, 'claude-opus-5-6');
  assert.strictEqual(r.usage.cachedContentTokenCount, 900);
  assert.ok(r.usage.costUsd > 0);
  const p = calls[calls.length - 1].params;
  assert.strictEqual(calls[calls.length - 1].apiKey, KEY);
  assert.strictEqual(p.model, 'claude-opus-5-6');
  assert.strictEqual(p.output_config.effort, 'high');
  assert.strictEqual(p.output_config.format.type, 'json_schema');
  assert.ok(p.max_tokens >= 32768);
  assert.ok(!('temperature' in p) && !('thinking' in p && p.thinking.type !== 'adaptive'), 'không gửi temperature / budget_tokens');
  assert.strictEqual(p.messages[0].role, 'user');

  // 5) Lỗi → thuộc tính để vòng xoay key xử lý
  const catchErr = async (step) => { script = [step]; try { await cc.generateClaude('claude-opus-5-6', [{ text: 'a' }], {}, KEY); } catch (e) { return e; } throw new Error('lẽ ra phải lỗi'); };
  let e = await catchErr(apiErr(429, 'rate_limit_error', { 'retry-after': '17' }));
  assert.strictEqual(e.status, 429); assert.strictEqual(e.retryDelaySec, 17);
  e = await catchErr(apiErr(529, 'Overloaded'));
  assert.ok(e.retryable && /overloaded/i.test(e.message));
  e = await catchErr(apiErr(401, 'invalid x-api-key'));
  assert.strictEqual(e.status, 401);
  e = await catchErr(apiErr(400, 'Your credit balance is too low to access the Anthropic API.'));
  assert.ok(e.creditOut);
  e = await catchErr(apiErr(404, 'model: not_found'));
  assert.ok(e.retryable);
  e = await catchErr(() => ({ final: { model: 'claude-opus-5-6', stop_reason: 'schema_enforcement_failed', content: [{ type: 'text', text: '{"a":1}' }], usage: {} } }));
  assert.ok(e.retryable && /schema_enforcement_failed/.test(e.message), 'JSON sai schema không được dùng để cho điểm');
  e = await catchErr(() => ({ final: { model: 'claude-opus-5-6', stop_reason: 'refusal', content: [], usage: {} } }));
  assert.ok(e.retryable);

  // 6) Schema bị từ chối (400 nói về output_config / schema) → tự gọi lại KHÔNG có format, vẫn ra JSON
  script = [apiErr(400, 'output_config.format.schema: unsupported keyword'), ok({ y: 2 })];
  const r2 = await cc.generateClaude('claude-opus-5-6', [{ text: 'a' }], { schema: { type: 'OBJECT', properties: { y: { type: 'INTEGER' } } } }, KEY);
  assert.deepStrictEqual(r2.json, { y: 2 });
  assert.ok(!calls[calls.length - 1].params.output_config.format, 'lần gọi lại bỏ format');

  // 7) Hai lượt cùng tiền tố cache chạy song song → lượt sau CHỜ lượt đầu bắt đầu trả lời (đọc được cache) mới gửi
  order.length = 0;
  const timed = (tag) => () => { order.push(`${tag}:send`); return { ...ok({ t: tag })(), delay: 80 }; };
  script = [timed('A'), timed('B')];
  const pre = [cc.withCacheBreak({ text: 'tiền tố chung rất dài' })];
  const t0 = Date.now();
  const pa = cc.generateClaude('claude-opus-5-6', [...pre, { text: 'lần 1' }], {}, KEY).then((x) => { order.push('A:done'); return x; });
  const pb = cc.generateClaude('claude-opus-5-6', [...pre, { text: 'lần 2' }], {}, KEY).then((x) => { order.push('B:done'); return x; });
  await Promise.all([pa, pb]);
  assert.strictEqual(order[0], 'A:send');
  assert.ok(order.indexOf('B:send') > order.indexOf('start'), 'B chỉ gửi sau khi A đã bắt đầu trả lời (cache đã ghi)');
  assert.ok(Date.now() - t0 < 1000, 'không chờ quá lâu');

  // 8) resolveEffort: env CLAUDE_EFFORT > opts.claudeEffort > opts.thinkingLevel
  delete process.env.CLAUDE_EFFORT;
  assert.strictEqual(cc.resolveEffort({ claudeEffort: 'low', thinkingLevel: 'high' }), 'low');
  assert.strictEqual(cc.resolveEffort({ thinkingLevel: 'high' }), 'high');
  process.env.CLAUDE_EFFORT = 'medium';
  assert.strictEqual(cc.resolveEffort({ claudeEffort: 'high' }), 'medium');
  delete process.env.CLAUDE_EFFORT;

  // 9) Batch API: 2 yêu cầu cùng key → đúng 1 lần create; costUsd = nửa giá realtime; gọi lại y hệt → không create, costUsd = 0
  process.env.CLAUDE_BATCH_GATHER_MS = '30';
  process.env.CLAUDE_BATCH_POLL_MS = '20';
  process.env.CLAUDE_BATCH_MAX_WAIT_MIN = '1';
  let batchCreateCount = 0;
  let batchCancelCount = 0;
  let batchSeq = 0;
  let batchNeverEnds = false;
  const batchStore = new Map();
  cc._setClientFactory((apiKey) => ({
    messages: {
      stream: (params) => { calls.push({ apiKey, params }); return fakeStream(params); },
      batches: {
        async create({ requests }) {
          batchCreateCount += 1;
          const id = `msgbatch_${++batchSeq}`;
          batchStore.set(id, { requests, polls: 0 });
          return { id, processing_status: 'in_progress' };
        },
        async retrieve(id) {
          const b = batchStore.get(id);
          b.polls += 1;
          if (batchNeverEnds) return { id, processing_status: 'in_progress' };
          return { id, processing_status: b.polls >= 2 ? 'ended' : 'in_progress' };
        },
        async results(id) {
          const b = batchStore.get(id);
          return (async function* () {
            for (const req of b.requests) {
              yield {
                custom_id: req.custom_id,
                result: {
                  type: 'succeeded',
                  message: {
                    model: req.params.model,
                    stop_reason: 'end_turn',
                    content: [{ type: 'text', text: JSON.stringify({ q: req.params.messages[0].content[0].text }) }],
                    usage: { input_tokens: 1000, output_tokens: 500, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
                  },
                },
              };
            }
          }());
        },
        async cancel(id) {
          batchCancelCount += 1;
          return { id, processing_status: 'canceling' };
        },
      },
    },
  }));

  const [b1, b2] = await Promise.all([
    cc.generateClaudeBatch('claude-sonnet-5-6', [{ text: 'batch-req-1' }], { claudeEffort: 'high' }, KEY),
    cc.generateClaudeBatch('claude-sonnet-5-6', [{ text: 'batch-req-2' }], { claudeEffort: 'medium' }, KEY),
  ]);
  assert.strictEqual(batchCreateCount, 1, '2 yêu cầu cùng key phải gom thành đúng 1 lần create');
  assert.deepStrictEqual(b1.json, { q: 'batch-req-1' });
  assert.deepStrictEqual(b2.json, { q: 'batch-req-2' });
  const rtCost = cc.buildUsage('claude-sonnet-5-6', { input_tokens: 1000, output_tokens: 500 }).costUsd;
  assert.strictEqual(b1.usage.batch, true);
  assert.ok(Math.abs(b1.usage.costUsd - rtCost * 0.5) < 1e-12, 'costUsd lô phải bằng đúng nửa giá realtime');

  // Gọi lại y hệt → lấy kết quả đã lưu, không create thêm, costUsd = 0
  const b1Again = await cc.generateClaudeBatch('claude-sonnet-5-6', [{ text: 'batch-req-1' }], { claudeEffort: 'high' }, KEY);
  assert.strictEqual(batchCreateCount, 1, 'gọi lại y hệt không được tạo lô mới');
  assert.deepStrictEqual(b1Again.json, { q: 'batch-req-1' });
  assert.strictEqual(b1Again.usage.costUsd, 0, 'dùng lại kết quả đã lưu thì costUsd = 0');

  // 10) Batch quá MAX_WAIT → cancel + reject e.fallback=true
  batchNeverEnds = true;
  process.env.CLAUDE_BATCH_MAX_WAIT_MIN = '0.0005'; // 30ms
  await assert.rejects(
    cc.generateClaudeBatch('claude-sonnet-5-6', [{ text: 'batch-timeout-req' }], {}, KEY),
    (err) => err && err.fallback === true,
  );
  assert.strictEqual(batchCancelCount, 1, 'quá hạn chờ phải gọi batches.cancel');

  console.log('claudeClient: tất cả test hợp đồng ĐẠT');
})().catch((e) => { console.error('TRƯỢT:', e); process.exit(1); });
