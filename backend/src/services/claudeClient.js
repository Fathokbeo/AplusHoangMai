// Gọi Claude (Anthropic Messages API) cùng hình dạng với generateOnce của geminiClient
// để vòng xoay key/model có thể gọi thay Gemini. Ưu tiên prompt caching để tiết kiệm credit.

const crypto = require('crypto');

const DEFAULT_TIMEOUT_MS = 10 * 60_000;
const CACHE_TTL_MS = 5 * 60_000;
const CACHE_WAIT_MAX_MS = 120_000;
const IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

// Bảng giá USD / 1M token (input / output); model khác dùng giá opus làm mặc định
const PRICING = [
  ['claude-opus-5-5', { input: 4, output: 20 }],
  ['claude-sonnet-5-5', { input: 2, output: 10 }],
  ['claude-haiku-5-5', { input: 0.1, output: 0.5 }],
  ['claude-fable-5-2', { input: 8, output: 40 }],
];
const DEFAULT_PRICE = { input: 4, output: 20 };

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

const isClaudeModel = (model) => typeof model === 'string' && /^claude-/.test(model);
const isClaudeKey = (key) => typeof key === 'string' && /^sk-ant-/.test(key);

// Gắn dấu đặt cache_control sau phần này (không enumerable để JSON.stringify gửi Gemini không thấy)
function withCacheBreak(part) {
  if (part && typeof part === 'object') {
    Object.defineProperty(part, 'cacheBreak', { value: true, enumerable: false, configurable: true });
  }
  return part;
}

// Chuyển schema kiểu Gemini (TYPE viết hoa, propertyOrdering) → JSON Schema chuẩn cho Claude
function toJsonSchema(geminiSchema) {
  if (!geminiSchema || typeof geminiSchema !== 'object') return geminiSchema;
  const out = {};
  if (geminiSchema.type) out.type = String(geminiSchema.type).toLowerCase();
  if (geminiSchema.description !== undefined) out.description = geminiSchema.description;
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
      block = { type: 'text', text: p.text };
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

function buildUsage(model, u = {}) {
  const input = Number(u.input_tokens) || 0;
  const output = Number(u.output_tokens) || 0;
  const cacheWrite = Number(u.cache_creation_input_tokens) || 0;
  const cacheRead = Number(u.cache_read_input_tokens) || 0;
  const p = priceFor(model);
  const costUsd = (input * p.input + cacheWrite * p.input * 1.25 + cacheRead * p.input * 0.1 + output * p.output) / 1e6;
  return {
    promptTokenCount: input + cacheWrite + cacheRead,
    candidatesTokenCount: output,
    cachedContentTokenCount: cacheRead,
    cacheWriteTokens: cacheWrite,
    costUsd,
    provider: 'claude',
  };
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

function parseClaudeResponse(model, msg) {
  const stopReason = msg && msg.stop_reason;
  if (stopReason === 'refusal') {
    const err = new Error(`${model}: AI từ chối trả lời (stop_reason=refusal)`);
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
  return { json, model, usage: buildUsage(model, msg && msg.usage), stopReason };
}

function resolveEffort(opts) {
  if (process.env.CLAUDE_EFFORT) return process.env.CLAUDE_EFFORT;
  if (opts.thinkingLevel === 'low') return 'low';
  if (opts.thinkingLevel === 'high') return 'high';
  return 'medium';
}

async function generateClaude(model, parts, opts = {}, key) {
  if (!key) throw new Error('Chưa có API key Claude');
  const baseContent = toClaudeContent(parts);
  // max_tokens tính CẢ phần suy nghĩ (effort cao nghĩ nhiều) → cho dư gấp đôi để JSON không bị cắt cụt (cắt cụt = gọi lại,
  // tốn tiền gấp đôi). Chỉ tính tiền token thật sự sinh ra nên trần cao không tốn thêm. Model 5.5 cho tối đa 128K.
  const maxTokens = Math.min(128000, Math.max(16000, (Number(opts.maxOutputTokens) || 32000) * 2));
  const effort = resolveEffort(opts);
  const jsonSchema = opts.schema ? toJsonSchema(opts.schema) : null;
  const schemaHash = jsonSchema ? sha256(JSON.stringify(jsonSchema)) : null;

  const client = clientFactory(key, opts);

  const runStream = async (content, useFormat) => {
    const outputConfig = { effort };
    if (useFormat && jsonSchema) outputConfig.format = { type: 'json_schema', schema: jsonSchema };
    const params = {
      model,
      max_tokens: maxTokens,
      messages: [{ role: 'user', content }],
      output_config: outputConfig,
    };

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

  let useFormat = Boolean(jsonSchema && !unsupportedSchemas.has(schemaHash));
  let content = jsonSchema && !useFormat ? appendSchemaInstruction(baseContent, jsonSchema) : baseContent;

  let msg;
  try {
    msg = await runStream(content, useFormat);
  } catch (e) {
    if (useFormat && e && e.status === 400 && /schema|output_config|format|json_schema/i.test(rawErrorMessage(e))) {
      unsupportedSchemas.add(schemaHash);
      try {
        msg = await runStream(appendSchemaInstruction(baseContent, jsonSchema), false);
      } catch (e2) {
        throw mapError(model, e2);
      }
    } else {
      throw mapError(model, e);
    }
  }

  // Log token + tiền mỗi lượt do vòng xoay key (geminiClient.generateClaude) ghi
  return parseClaudeResponse(model, msg);
}

module.exports = {
  isClaudeModel,
  isClaudeKey,
  withCacheBreak,
  toJsonSchema,
  toClaudeContent,
  generateClaude,
  _setClientFactory,
};
