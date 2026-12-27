// Gọi Claude (Anthropic Messages API) cùng hình dạng với generateOnce của geminiClient
// để vòng xoay key/model có thể gọi thay Gemini. Ưu tiên prompt caching để tiết kiệm credit.

const crypto = require('crypto');

const DEFAULT_TIMEOUT_MS = 10 * 60_000;
const CACHE_TTL_MS = 5 * 60_000;
const CACHE_WAIT_MAX_MS = 120_000;
const IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

// Bảng giá USD / 1M token (input / output); model khác dùng giá opus làm mặc định
const PRICING = [
  ['claude-opus-5-6', { input: 4, output: 20 }],
  ['claude-sonnet-5-6', { input: 2, output: 10 }],
  ['claude-opus-5-5', { input: 4, output: 20 }],
  ['claude-sonnet-5-5', { input: 2, output: 10 }],
  ['claude-haiku-5-5', { input: 0.1, output: 0.5 }],
  ['claude-fable-5-2', { input: 8, output: 40 }],
];
const DEFAULT_PRICE = { input: 4, output: 20 };

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

const isClaudeModel = (model) => typeof model === 'string' && /^claude-/.test(model);
const isClaudeKey = (key) => typeof key === 'string' && /^sk-ant-/.test(key);

// ── Toạ độ trên ảnh ─────────────────────────────────────────────────────────────────────────────
// Tài liệu Anthropic (Vision › Coordinates and bounding boxes): Claude làm KÉM khi xin toạ độ chuẩn hoá 0–1000,
// tốt nhất với toạ độ PIXEL trên ảnh nó xử lý. Prompt chấm bài viết cho Gemini ("thang 0–1000") → khi gửi Claude
// đổi thành toạ độ pixel; aiGrading quy đổi lại về 0–1000 (claudePixelBoxesToNorm). Lỗi cũ (20/12/2026): gạch chân,
// điểm từng bài vẽ lệch xuống dưới ~×1,2, rơi vào dòng khác / chỗ giấy trắng.
const NORM_RE = /thang\s*0\s*[–-]\s*1000/g;
const PIXEL_WORDING = 'tính bằng PIXEL trên chính ảnh đó (gốc (0,0) ở góc trên-trái; chiều rộng × chiều cao ảnh ghi ở nhãn trang)';
const toPixelWording = (t) => (typeof t === 'string' ? t.replace(NORM_RE, PIXEL_WORDING) : t);

// Claude 4.7 trở về sau: tầng độ phân giải cao (cạnh ≤ 2576 px, ≤ 4784 token ảnh); model cũ hơn: 1568 / 1568
function imageLimits(model) {
  const m = /^claude-[a-z]+-(\d+)(?:-(\d+))?/.exec(String(model || ''));
  const major = m ? Number(m[1]) : 0, minor = m && m[2] && m[2].length <= 2 ? Number(m[2]) : 0;
  const high = major >= 5 || (major === 4 && minor >= 7);
  return high ? { maxEdge: 2576, maxTokens: 4784 } : { maxEdge: 1568, maxTokens: 1568 };
}
const roundHalfEven = (v) => { const f = Math.floor(v); return v - f !== 0.5 ? Math.round(v) : (f % 2 === 0 ? f : f + 1); };
// Kích thước ảnh Claude THỰC SỰ xử lý (đã thu nhỏ nếu vượt giới hạn) — theo hàm mẫu trong tài liệu Anthropic
function processedImageSize(width, height, { maxEdge = 2576, maxTokens = 4784 } = {}) {
  const fits = (w, h) => Math.ceil(w / 28) * 28 <= maxEdge && Math.ceil(h / 28) * 28 <= maxEdge
    && Math.ceil(w / 28) * Math.ceil(h / 28) <= maxTokens;
  if (fits(width, height)) return [width, height];
  if (height > width) { const [h, w] = processedImageSize(height, width, { maxEdge, maxTokens }); return [w, h]; }
  const ar = width / height;
  let lo = 1, hi = width;
  while (lo + 1 < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (fits(mid, Math.max(roundHalfEven(mid / ar), 1))) lo = mid; else hi = mid;
  }
  return [lo, Math.max(roundHalfEven(lo / ar), 1)];
}

// Gắn dấu đặt cache_control sau phần này (không enumerable để JSON.stringify gửi Gemini không thấy)
function withCacheBreak(part) {
  if (part && typeof part === 'object') {
    Object.defineProperty(part, 'cacheBreak', { value: true, enumerable: false, configurable: true });
  }
  return part;
}

// Tạo bản sao sâu bỏ hết cache_control (dùng cho Batch API: ghi cache +25% giá mà lô gần như không đọc lại)
function stripCacheControl(val) {
  if (Array.isArray(val)) return val.map(stripCacheControl);
  if (val && typeof val === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (k === 'cache_control') continue;
      out[k] = stripCacheControl(v);
    }
    return out;
  }
  return val;
}

// Chuyển schema kiểu Gemini (TYPE viết hoa, propertyOrdering) → JSON Schema chuẩn cho Claude
function toJsonSchema(geminiSchema) {
  if (!geminiSchema || typeof geminiSchema !== 'object') return geminiSchema;
  const out = {};
  if (geminiSchema.type) out.type = String(geminiSchema.type).toLowerCase();
  if (geminiSchema.description !== undefined) out.description = toPixelWording(geminiSchema.description);
  if (Array.isArray(geminiSchema.enum)) out.enum = geminiSchema.enum.slice();
  if (geminiSchema.items) out.items = toJsonSchema(geminiSchema.items);
  if (geminiSchema.properties && typeof geminiSchema.properties === 'object') {
    const props = {};
    const ordered = Array.isArray(geminiSchema.propertyOrdering) ? geminiSchema.propertyOrdering : [];
    const keys = [
      ...ordered.filter((k) => Object.prototype.hasOwnProperty.call(geminiSchema.properties, k)),
      ...Object.keys(geminiSchema.properties).filter((k) => !ordered.includes(k)),
    ];
    for (const k of keys) props[k] = toJsonSchema(geminiSchema.properties[k]);
    out.properties = props;
  }
  if (Array.isArray(geminiSchema.required)) out.required = geminiSchema.required.slice();
  if (out.type === 'object') out.additionalProperties = false;
  return out;
}

// Đổi parts kiểu Gemini → mảng content block của Anthropic, giữ tối đa 4 điểm cache cuối
function toClaudeContent(parts) {
  const blocks = [];
  const cacheIdx = [];
  for (const p of parts || []) {
    if (!p || typeof p !== 'object') continue;
    let block = null;
    if (typeof p.text === 'string') {
      block = { type: 'text', text: toPixelWording(p.text) };
    } else if (p.inlineData && p.inlineData.data) {
      const mime = String(p.inlineData.mimeType || '').toLowerCase();
      if (mime === 'application/pdf') {
        block = { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: p.inlineData.data } };
      } else if (IMAGE_MIMES.has(mime)) {
        block = { type: 'image', source: { type: 'base64', media_type: mime, data: p.inlineData.data } };
      }
    }
    if (!block) continue;
    if (p.cacheBreak) {
      block.cache_control = { type: 'ephemeral' };
      cacheIdx.push(blocks.length);
    }
    blocks.push(block);
  }
  if (cacheIdx.length > 4) {
    for (let i = 0; i < cacheIdx.length - 4; i++) delete blocks[cacheIdx[i]].cache_control;
  }
  return blocks;
}

// Factory mặc định: require lười @anthropic-ai/sdk và cache client theo apiKey
const clientCache = new Map();
const defaultClientFactory = (apiKey, opts = {}) => {
  let c = clientCache.get(apiKey);
  if (!c) {
    const Anthropic = require('@anthropic-ai/sdk');
    c = new Anthropic({ apiKey, maxRetries: 1, timeout: opts.timeoutMs || DEFAULT_TIMEOUT_MS });
    clientCache.set(apiKey, c);
  }
  return c;
};
let clientFactory = defaultClientFactory;

function _setClientFactory(fn) {
  clientCache.clear();
  clientFactory = typeof fn === 'function' ? fn : defaultClientFactory;
}

// Nhớ các schema bị API từ chối (400 về format/schema) để lần sau bỏ output_config.format luôn
const unsupportedSchemas = new Set();

// Chờ cache ấm: prefixKey → { warm: Promise, resolve, at, settled }
const warmCache = new Map();

function pruneWarmCache(now) {
  for (const [k, v] of warmCache) {
    if (now - v.at >= CACHE_TTL_MS) warmCache.delete(k);
  }
}

function computePrefixKey(key, model, content) {
  let lastIdx = -1;
  for (let i = content.length - 1; i >= 0; i--) {
    if (content[i] && content[i].cache_control) { lastIdx = i; break; }
  }
  if (lastIdx < 0) return null;
  return sha256(`${key}\0${model}\0${JSON.stringify(content.slice(0, lastIdx + 1))}`);
}

function appendSchemaInstruction(content, jsonSchema) {
  const note = `\nTrả về DUY NHẤT 1 object JSON (không markdown) đúng JSON Schema sau: ${JSON.stringify(jsonSchema)}`;
  const next = content.slice();
  for (let i = next.length - 1; i >= 0; i--) {
    if (next[i] && next[i].type === 'text') {
      next[i] = { ...next[i], text: next[i].text + note };
      return next;
    }
  }
  next.push({ type: 'text', text: note.trimStart() });
  return next;
}

function priceFor(model) {
  const m = String(model || '');
  for (const [prefix, p] of PRICING) {
    if (m.startsWith(prefix)) return p;
  }
  return DEFAULT_PRICE;
}

function buildUsage(model, u = {}, { batch = false } = {}) {
  const input = Number(u.input_tokens) || 0;
  const output = Number(u.output_tokens) || 0;
  const cacheWrite = Number(u.cache_creation_input_tokens) || 0;
  const cacheRead = Number(u.cache_read_input_tokens) || 0;
  const p = priceFor(model);
  const factor = batch ? 0.5 : 1;
  const costUsd = ((input * p.input + cacheWrite * p.input * 1.25 + cacheRead * p.input * 0.1 + output * p.output) / 1e6) * factor;
  const out = {
    promptTokenCount: input + cacheWrite + cacheRead,
    candidatesTokenCount: output,
    cachedContentTokenCount: cacheRead,
    cacheWriteTokens: cacheWrite,
    costUsd,
    provider: 'claude',
  };
  if (batch) out.batch = true;
  return out;
}

function rawErrorMessage(e) {
  return String((e && e.error && e.error.error && e.error.error.message) || (e && e.message) || e || '');
}

function mapError(model, e) {
  const raw = rawErrorMessage(e);
  const status = e && e.status;
  const isOverloaded = status === 529 || /overloaded/i.test(raw);

  let msg = `${status || 'ERR'} ${model}: ${raw.slice(0, 300)}`;
  if (isOverloaded && !/overloaded/i.test(msg)) msg += ' (overloaded)';
  const err = new Error(msg);

  if (status === 429) {
    err.status = 429;
    const ra = e.headers && typeof e.headers.get === 'function' ? e.headers.get('retry-after') : null;
    const sec = ra != null ? parseFloat(String(ra)) : NaN;
    if (Number.isFinite(sec)) err.retryDelaySec = sec;
  } else if (isOverloaded) {
    err.status = 503;
    err.retryable = true;
  } else if (!status || status === 500 || status === 502 || status === 503 || status === 504) {
    if (status) err.status = status;
    err.retryable = true;
  } else if (status === 401 || status === 403) {
    err.status = status;
  } else if (status === 400 && /credit balance|billing|usage limit|spend limit/i.test(raw)) {
    err.status = 400;
    err.creditOut = true;
  } else if (status === 404) {
    err.status = 404;
    err.retryable = true;
  } else if (status) {
    err.status = status;
  }
  return err;
}

function parseMessage(model, msg, opts = {}, { batch = false } = {}) {
  const stopReason = msg && msg.stop_reason;
  if (stopReason === 'refusal') {
    const err = new Error(`${model}: AI từ chối trả lời (stop_reason=refusal)`);
    err.retryable = true;
    throw err;
  }
  // Model 5.6: JSON không khớp schema → vẫn trả 200 nhưng nội dung có thể cụt, không được dùng để cho điểm → gọi lại
  if (stopReason === 'schema_enforcement_failed') {
    const err = new Error(`${model}: AI không trả về JSON hợp lệ (stop_reason=${stopReason})`);
    err.retryable = true;
    throw err;
  }
  const text = Array.isArray(msg && msg.content)
    ? msg.content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('')
    : '';
  if (!text) {
    const err = new Error(`${model}: không có nội dung trả về (stop_reason=${stopReason})`);
    err.retryable = true;
    throw err;
  }
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    const m = text.match(/\{[\s\S]*\}/);
    if (!m) {
      const err = new Error(`${model}: AI không trả về JSON hợp lệ (stop_reason=${stopReason})`);
      err.retryable = true;
      throw err;
    }
    try {
      json = JSON.parse(m[0]);
    } catch {
      const err = new Error(`${model}: JSON hỏng (stop_reason=${stopReason})`);
      err.retryable = true;
      throw err;
    }
  }
  return { json, model, usage: buildUsage(model, msg && msg.usage, { batch }), stopReason };
}

function resolveEffort(opts = {}) {
  if (process.env.CLAUDE_EFFORT) return process.env.CLAUDE_EFFORT;
  if (opts && opts.claudeEffort) return opts.claudeEffort;
  if (opts && opts.thinkingLevel === 'low') return 'low';
  if (opts && opts.thinkingLevel === 'high') return 'high';
  return 'medium';
}

function buildParams(model, parts, opts = {}) {
  const baseContent = toClaudeContent(parts);
  // max_tokens tính CẢ phần suy nghĩ (effort cao nghĩ nhiều) → cho dư gấp đôi để JSON không bị cắt cụt (cắt cụt = gọi lại,
  // tốn tiền gấp đôi). Chỉ tính tiền token thật sự sinh ra nên trần cao không tốn thêm. Model 5.5 / 5.6 cho tối đa 128K.
  const maxTokens = Math.min(128000, Math.max(16000, (Number(opts.maxOutputTokens) || 32000) * 2));
  const effort = resolveEffort(opts);
  const jsonSchema = opts.schema ? toJsonSchema(opts.schema) : null;
  const schemaHash = jsonSchema ? sha256(JSON.stringify(jsonSchema)) : null;
  const useFormat = Boolean(jsonSchema && !opts._noFormat && !unsupportedSchemas.has(schemaHash));
  const content = jsonSchema && !useFormat ? appendSchemaInstruction(baseContent, jsonSchema) : baseContent;
  const outputConfig = { effort };
  if (useFormat && jsonSchema) outputConfig.format = { type: 'json_schema', schema: jsonSchema };
  return {
    model,
    max_tokens: maxTokens,
    messages: [{ role: 'user', content }],
    output_config: outputConfig,
  };
}

async function generateClaude(model, parts, opts = {}, key) {
  if (!key) throw new Error('Chưa có API key Claude');
  const client = clientFactory(key, opts);

  const runStream = async (params) => {
    const content = params.messages[0].content;
    const prefixKey = computePrefixKey(key, model, content);
    let ownedEntry = null;
    if (prefixKey) {
      const now = Date.now();
      pruneWarmCache(now);
      const existing = warmCache.get(prefixKey);
      if (existing && !existing.settled) {
        let timer;
        try {
          await Promise.race([
            existing.warm,
            new Promise((r) => { timer = setTimeout(r, CACHE_WAIT_MAX_MS); if (timer.unref) timer.unref(); }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      } else if (!existing) {
        let resolveWarm;
        const warm = new Promise((r) => { resolveWarm = r; });
        ownedEntry = { warm, resolve: resolveWarm, at: now, settled: false };
        warmCache.set(prefixKey, ownedEntry);
      }
    }

    const markWarm = () => {
      if (ownedEntry && !ownedEntry.settled) {
        ownedEntry.settled = true;
        ownedEntry.resolve();
      }
    };

    let started = false;
    try {
      const s = client.messages.stream(params);
      s.on('streamEvent', (ev) => {
        if (ev && ev.type === 'message_start') {
          started = true;
          markWarm();
        }
      });
      return await s.finalMessage();
    } catch (e) {
      if (ownedEntry && !started && warmCache.get(prefixKey) === ownedEntry) warmCache.delete(prefixKey);
      throw e;
    } finally {
      markWarm();
    }
  };

  const params = buildParams(model, parts, opts);
  const useFormat = Boolean(params.output_config && params.output_config.format);

  let msg;
  try {
    msg = await runStream(params);
  } catch (e) {
    if (useFormat && e && e.status === 400 && /schema|output_config|format|json_schema/i.test(rawErrorMessage(e))) {
      const jsonSchema = opts.schema ? toJsonSchema(opts.schema) : null;
      if (jsonSchema) unsupportedSchemas.add(sha256(JSON.stringify(jsonSchema)));
      try {
        msg = await runStream(buildParams(model, parts, { ...opts, _noFormat: true }));
      } catch (e2) {
        throw mapError(model, e2);
      }
    } else {
      throw mapError(model, e);
    }
  }

  // Log token + tiền mỗi lượt do vòng xoay key (geminiClient.generateClaude) ghi
  return parseMessage(model, msg, opts, { batch: false });
}

// ── MESSAGE BATCHES API (−50% giá mọi token, lưu DB để restart không trả tiền lần 2) ────────────────
const MAX_BATCH_REQS = 100;
const MAX_BATCH_BYTES = 100 * 1024 * 1024;
const BATCH_RETENTION_MS = 3 * 86_400_000;

const batchGatherMs = () => (Number(process.env.CLAUDE_BATCH_GATHER_MS) > 0 ? Number(process.env.CLAUDE_BATCH_GATHER_MS) : 20_000);
const batchPollMs = () => (Number(process.env.CLAUDE_BATCH_POLL_MS) > 0 ? Number(process.env.CLAUDE_BATCH_POLL_MS) : 30_000);
const batchMaxWaitMs = () => (Number(process.env.CLAUDE_BATCH_MAX_WAIT_MIN) > 0 ? Number(process.env.CLAUDE_BATCH_MAX_WAIT_MIN) : 180) * 60_000;

let batchTableReady = false;
const memBatchRows = new Map(); // fallback khi không có DB (test)

function batchDb() {
  try {
    const db = require('../db/database').getDb();
    if (!batchTableReady) {
      db.exec(`CREATE TABLE IF NOT EXISTS claude_batch_requests (
        custom_id TEXT PRIMARY KEY,
        key_hash TEXT,
        batch_id TEXT,
        status TEXT,
        result TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )`);
      batchTableReady = true;
    }
    return db;
  } catch {
    return null;
  }
}

function batchStoreGet(customId) {
  const db = batchDb();
  if (db) {
    return db.prepare('SELECT custom_id, key_hash, batch_id, status, result, created_at FROM claude_batch_requests WHERE custom_id=?').get(customId) || null;
  }
  return memBatchRows.get(customId) || null;
}

function batchStoreUpsertQueued(customId, keyHash) {
  const db = batchDb();
  if (db) {
    db.prepare(`INSERT INTO claude_batch_requests (custom_id, key_hash, batch_id, status, result, created_at)
      VALUES (?, ?, NULL, 'queued', NULL, CURRENT_TIMESTAMP)
      ON CONFLICT(custom_id) DO UPDATE SET key_hash=excluded.key_hash, batch_id=NULL, status='queued', result=NULL, created_at=CURRENT_TIMESTAMP`)
      .run(customId, keyHash);
    return;
  }
  memBatchRows.set(customId, { custom_id: customId, key_hash: keyHash, batch_id: null, status: 'queued', result: null, created_at: Date.now() });
}

function batchStoreMarkPending(customIds, batchId) {
  const db = batchDb();
  if (db) {
    const upd = db.prepare("UPDATE claude_batch_requests SET status='pending', batch_id=? WHERE custom_id=?");
    db.transaction(() => customIds.forEach((id) => upd.run(batchId, id)))();
    return;
  }
  customIds.forEach((id) => {
    const row = memBatchRows.get(id);
    if (row) { row.status = 'pending'; row.batch_id = batchId; }
  });
}

function batchStoreMarkSucceeded(customId, resultStr) {
  const db = batchDb();
  if (db) {
    db.prepare("UPDATE claude_batch_requests SET status='succeeded', result=? WHERE custom_id=?").run(resultStr, customId);
    return;
  }
  const row = memBatchRows.get(customId);
  if (row) { row.status = 'succeeded'; row.result = resultStr; }
  else memBatchRows.set(customId, { custom_id: customId, key_hash: null, batch_id: null, status: 'succeeded', result: resultStr, created_at: Date.now() });
}

function batchStoreDelete(customId) {
  const db = batchDb();
  if (db) { db.prepare('DELETE FROM claude_batch_requests WHERE custom_id=?').run(customId); return; }
  memBatchRows.delete(customId);
}

function batchStorePendingByBatch(batchId) {
  const db = batchDb();
  if (db) {
    return db.prepare("SELECT custom_id FROM claude_batch_requests WHERE batch_id=? AND status='pending'").all(batchId).map((r) => r.custom_id);
  }
  const out = [];
  for (const r of memBatchRows.values()) {
    if (r.batch_id === batchId && r.status === 'pending') out.push(r.custom_id);
  }
  return out;
}

function batchStorePruneOld() {
  const db = batchDb();
  if (db) {
    db.prepare("DELETE FROM claude_batch_requests WHERE created_at < datetime('now','-3 days')").run();
    return;
  }
  const cutoff = Date.now() - BATCH_RETENTION_MS;
  for (const [k, r] of memBatchRows) {
    if (Number(r.created_at) < cutoff) memBatchRows.delete(k);
  }
}

function fallbackError(msg) {
  const e = new Error(msg);
  e.fallback = true;
  return e;
}

const batchWaiters = new Map(); // custom_id → [{ resolve, reject, model, opts }]
const lotsByKey = new Map();    // key → { key, reqs: [{ customId, params, bytes, model, opts }], bytes, timer, opts }
const activeBatches = new Map(); // batchId → { key, opts, startedAt, timer }

function settleBatchWaiters(customId, fn) {
  const list = batchWaiters.get(customId) || [];
  batchWaiters.delete(customId);
  list.forEach((w, idx) => fn(w, idx));
}

function dropBatch(batchId, why) {
  const entry = activeBatches.get(batchId);
  if (entry && entry.timer) clearTimeout(entry.timer);
  activeBatches.delete(batchId);
  const ids = batchStorePendingByBatch(batchId);
  ids.forEach((id) => {
    batchStoreDelete(id);
    settleBatchWaiters(id, (w) => w.reject(fallbackError(why)));
  });
}

async function collectBatchResults(batchId, client) {
  let ok = 0;
  let bad = 0;
  const iterable = await client.messages.batches.results(batchId);
  for await (const r of iterable) {
    const id = r.custom_id;
    if (r.result && r.result.type === 'succeeded') {
      ok += 1;
      const msg = r.result.message;
      batchStoreMarkSucceeded(id, JSON.stringify(msg));
      settleBatchWaiters(id, (w, idx) => {
        try {
          const parsed = parseMessage(w.model, msg, w.opts, { batch: true });
          if (idx > 0 && parsed.usage) parsed.usage.costUsd = 0;
          w.resolve(parsed);
        } catch (err) {
          batchStoreDelete(id); // kết quả hỏng (JSON cắt cụt / sai dạng) → không lưu lại, lần sau gửi lại
          w.reject(err);
        }
      });
    } else {
      bad += 1;
      const why = r.result && r.result.type === 'errored'
        ? ((r.result.error && r.result.error.error && r.result.error.error.message) || (r.result.error && r.result.error.message) || 'lỗi')
        : (r.result ? r.result.type : 'lỗi');
      batchStoreDelete(id);
      settleBatchWaiters(id, (w) => w.reject(fallbackError(`yêu cầu trong lô ${r.result ? r.result.type : 'lỗi'}: ${why}`)));
    }
  }
  console.log(`[claude-batch] lô ${batchId} xong: ${ok}/${bad}`);
  batchStorePendingByBatch(batchId).forEach((id) => {
    batchStoreDelete(id);
    settleBatchWaiters(id, (w) => w.reject(fallbackError('thiếu kết quả trong lô')));
  });
}

function scheduleBatchPoll(batchId) {
  const entry = activeBatches.get(batchId);
  if (!entry) return;
  entry.timer = setTimeout(() => pollBatch(batchId), batchPollMs());
}

async function pollBatch(batchId) {
  const entry = activeBatches.get(batchId);
  if (!entry) return;
  entry.timer = null;
  const client = clientFactory(entry.key, entry.opts);
  if (Date.now() - entry.startedAt >= batchMaxWaitMs()) {
    activeBatches.delete(batchId);
    try { await client.messages.batches.cancel(batchId); } catch { /* bỏ qua lỗi cancel */ }
    dropBatch(batchId, `lô ${batchId} quá thời gian chờ`);
    return;
  }
  let batch;
  try {
    batch = await client.messages.batches.retrieve(batchId);
  } catch (err) {
    if (err && err.status === 404) {
      dropBatch(batchId, `lô ${batchId} không còn trên máy chủ`);
      return;
    }
    console.warn(`[claude-batch] hỏi lô ${batchId} lỗi: ${err.message}`);
    if (activeBatches.has(batchId)) scheduleBatchPoll(batchId);
    return;
  }
  if (batch && batch.processing_status === 'ended') {
    activeBatches.delete(batchId);
    try {
      await collectBatchResults(batchId, client);
    } catch (err) {
      dropBatch(batchId, `đọc kết quả lô ${batchId} lỗi: ${err.message}`);
    }
    return;
  }
  if (activeBatches.has(batchId)) scheduleBatchPoll(batchId);
}

function watchBatch(batchId, key, opts) {
  if (activeBatches.has(batchId)) return;
  activeBatches.set(batchId, { key, opts, startedAt: Date.now(), timer: null });
  scheduleBatchPoll(batchId);
}

async function flushLot(key) {
  const lot = lotsByKey.get(key);
  if (!lot) return;
  lotsByKey.delete(key);
  if (lot.timer) clearTimeout(lot.timer);
  const reqs = lot.reqs;
  if (!reqs.length) return;
  batchStorePruneOld();
  try {
    const client = clientFactory(key, lot.opts);
    const batch = await client.messages.batches.create({
      requests: reqs.map((r) => ({ custom_id: r.customId, params: r.params })),
    });
    batchStoreMarkPending(reqs.map((r) => r.customId), batch.id);
    console.log(`[claude-batch] đã gửi lô ${batch.id}: ${reqs.length} yêu cầu`);
    watchBatch(batch.id, key, lot.opts);
  } catch (err) {
    reqs.forEach((r) => batchStoreDelete(r.customId));
    const mapped = mapError(reqs[0].model, err);
    if (mapped.status !== 429) mapped.fallback = true;
    reqs.forEach((r) => settleBatchWaiters(r.customId, (w) => w.reject(mapped)));
  }
}

async function generateClaudeBatch(model, parts, opts = {}, key) {
  if (!key) throw new Error('Chưa có API key Claude');
  const params = stripCacheControl(buildParams(model, parts, opts));
  const body = JSON.stringify(params);
  const keyHash = sha256(key);
  const customId = sha256(body + keyHash).slice(0, 60);

  const row = batchStoreGet(customId);
  if (row && row.status === 'succeeded' && row.result) {
    try {
      const parsed = parseMessage(model, JSON.parse(row.result), opts, { batch: true });
      if (parsed.usage) parsed.usage.costUsd = 0;
      return parsed;
    } catch {
      batchStoreDelete(customId); // kết quả đã lưu không dùng được → gửi lại
    }
  }

  return new Promise((resolve, reject) => {
    const existing = batchWaiters.get(customId);
    if (existing) {
      existing.push({ resolve, reject, model, opts });
      return;
    }
    batchWaiters.set(customId, [{ resolve, reject, model, opts }]);

    if (row && row.status === 'pending' && row.batch_id) {
      watchBatch(row.batch_id, key, opts);
      return;
    }

    batchStoreUpsertQueued(customId, keyHash);
    let lot = lotsByKey.get(key);
    if (!lot) {
      lot = { key, reqs: [], bytes: 0, timer: null, opts };
      lotsByKey.set(key, lot);
    }
    lot.reqs.push({ customId, params, bytes: body.length, model, opts });
    lot.bytes += body.length;
    if (lot.reqs.length >= MAX_BATCH_REQS || lot.bytes >= MAX_BATCH_BYTES) {
      flushLot(key);
    } else if (!lot.timer) {
      lot.timer = setTimeout(() => flushLot(key), batchGatherMs());
    }
  });
}

module.exports = {
  isClaudeModel,
  isClaudeKey,
  withCacheBreak,
  stripCacheControl,
  toJsonSchema,
  toClaudeContent,
  imageLimits,
  processedImageSize,
  buildParams,
  buildUsage,
  parseMessage,
  resolveEffort,
  generateClaude,
  generateClaudeBatch,
  _setClientFactory,
};
