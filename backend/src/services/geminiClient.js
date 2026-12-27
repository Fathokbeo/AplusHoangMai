// Gọi Gemini qua REST (generateContent) — điều khiển đủ các tham số mới (thinking, độ phân giải ảnh,
// JSON schema) mà SDK @google/generative-ai cũ không hỗ trợ. Có fallback lần lượt qua danh sách model
// khi dính hết quota / quá tải / model không tồn tại.

const API = 'https://generativelanguage.googleapis.com/v1beta/models';
const REQUEST_TIMEOUT_MS = 6 * 60_000; // model có "thinking" chấm bài nhiều trang có thể mất vài phút
const OVERLOAD_RETRY_MS = 10 * 60_000; // mọi model đều quá tải → hẹn chấm lại sau 10 phút

// POST JSON bằng module https (KHÔNG dùng fetch: fetch của Node tự ngắt sau 300s chờ phản hồi, trong khi
// model có suy luận chấm bài nhiều trang lúc máy chủ Google đông có thể lâu hơn).
function postJson(url, key, payload, timeoutMs, signal) {
  const https = require('https');
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      const e = new Error('cancelled');
      e.cancelled = true;
      return reject(e);
    }
    let settled = false;
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      fn(val);
    };
    const req = https.request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': key, 'content-length': Buffer.byteLength(payload) },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let body = {};
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { body = {}; }
        finish(resolve, { ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, body });
      });
      res.on('error', (e) => finish(reject, e));
    });
    const onAbort = () => req.destroy(Object.assign(new Error('cancelled'), { cancelled: true }));
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
    req.on('error', (e) => finish(reject, e));
    req.end(payload);
  });
}

const keys = require('./aiKeys');
const pacer = require('./geminiPacer');
const claude = require('./claudeClient');
const claudeRoles = require('./claudeRoles');
const geminiKeys = () => keys.allKeys().filter((k) => k.provider === 'gemini');

// Tiền Claude đã tiêu + trần mỗi ngày (cài ở trang Admin → AI chấm bài): xem claudeBudget.js
const budget = require('./claudeBudget');
const claudeSpendToday = () => budget.today();

// ── Chốt RAM: mỗi lượt gọi chấm giữ thân yêu cầu cả chục MB (ảnh base64). Nhiều nhóm chạy song song + thử lại
// khi quá tải → V8 chưa kịp dọn rác, tiến trình phình ~3GB, VPS 4GB (không swap) giết server (05/12/2026).
// Trước mỗi lượt gọi: RAM tiến trình vượt GEMINI_RSS_SOFT_MB (mặc định 1400) → dọn rác chủ động, vẫn cao thì chờ.
let forceGc = typeof global.gc === 'function' ? global.gc : null;
if (!forceGc) {
  try { require('v8').setFlagsFromString('--expose_gc'); forceGc = require('vm').runInNewContext('gc'); } catch { forceGc = null; }
}
// Đo bộ nhớ đang thực sự dùng (heap JS + Buffer ảnh), không đo RSS: RSS không tụt ngay sau khi dọn rác
const rssMb = () => { const m = process.memoryUsage(); return (m.heapUsed + m.external) / 1048576; };
async function memoryGate() {
  const soft = Math.max(400, Number(process.env.GEMINI_RSS_SOFT_MB) || 1400);
  if (rssMb() < soft) return;
  const until = Date.now() + 5 * 60_000;
  let warned = false;
  while (Date.now() < until) {
    if (forceGc) { try { forceGc(); } catch { /* bỏ qua */ } }
    if (rssMb() < soft) return;
    if (!warned) { warned = true; console.warn(`[gemini] RAM server ${Math.round(rssMb())}MB > ${soft}MB → tạm chờ trước khi gọi tiếp`); }
    await new Promise((r) => setTimeout(r, 3000));
  }
}

// Lỗi có nên thử model tiếp theo không: hết quota (429), quá tải (5xx), model bị gỡ / không có quyền (404/403).
function isRetryableModelError(err) {
  if (err && err.retryable) return true;
  const msg = String(err && err.message);
  return /429|quota|RESOURCE_EXHAUSTED|503|500|overloaded|UNAVAILABLE|404|not found|timeout|aborted|fetch failed/i.test(msg);
}

function isQuotaError(err) {
  return /429|quota|RESOURCE_EXHAUSTED/i.test(String(err && err.message));
}

// Thân request generateContent cho 1 model.
// parts: mảng phần tử { text } | { inlineData: { mimeType, data(base64) } }
// opts: { schema, thinkingLevel ('low'|'medium'|'high'), mediaResolution, maxOutputTokens, temperature }
function buildRequest(model, parts, opts = {}) {
  const generationConfig = {
    responseMimeType: 'application/json',
    maxOutputTokens: opts.maxOutputTokens || 32768,
  };
  if (opts.schema) generationConfig.responseSchema = opts.schema;
  if (opts.temperature != null) generationConfig.temperature = opts.temperature;
  if (opts.mediaResolution) generationConfig.mediaResolution = opts.mediaResolution;
  // Gemini 3.x/4/Helium: thinkingLevel; Gemini 2.5: thinkingBudget (-1 = tự động)
  if (/^gemini-(3|4|helium)/.test(model)) generationConfig.thinkingConfig = { thinkingLevel: opts.thinkingLevel || 'high' };
  else if (/^gemini-2\.5/.test(model)) generationConfig.thinkingConfig = { thinkingBudget: -1 };
  return { contents: [{ role: 'user', parts }], generationConfig };
}

function apiError(model, status, body) {
  const msg = (body && body.error && body.error.message) || `HTTP ${status}`;
  const err = new Error(`${status} ${model}: ${String(msg).slice(0, 300)}`);
  err.status = status;
  // Google ghi thời gian nên chờ (RetryInfo.retryDelay = "35s"): giới hạn theo PHÚT thì chờ ngắn,
  // giới hạn theo NGÀY (free tier 20 lượt/ngày/model) thì cả chục tiếng.
  const ri = ((body && body.error && body.error.details) || []).find((d) => d && /RetryInfo/.test(d['@type'] || ''));
  if (ri && ri.retryDelay) err.retryDelaySec = parseFloat(String(ri.retryDelay)) || null;
  // Hết lượt NGÀY nằm ở QuotaFailure.violations[].quotaId ("...PerDay...") chứ không ở câu báo lỗi → ghi thêm vào
  // message để aiKeys.markLimited cho key nghỉ tới lúc reset thay vì thử lại sau ~30 giây
  const qf = ((body && body.error && body.error.details) || []).find((d) => d && /QuotaFailure/.test(d['@type'] || ''));
  if (qf && JSON.stringify(qf.violations || []).match(/PerDay/i)) err.message += ' [PerDay]';
  // Tên hạn mức bị chạm (theo phút / token / ngày) — để log biết chính xác vì sao bị từ chối
  const ids = qf ? [...new Set((qf.violations || []).map((v) => v && v.quotaId).filter(Boolean))] : [];
  if (ids.length) err.message += ` [quota: ${ids.join(', ').slice(0, 200)}]`;
  // Hạn mức theo phút do Google báo về để pacer học theo từng key × model (không lấy PerDay)
  if (qf && Array.isArray(qf.violations)) {
    const ml = qf.violations
      .filter((v) => v && /PerMinute/i.test(String(v.quotaId || '')) && Number(v.quotaValue) > 0)
      .map((v) => ({ kind: /token/i.test(String(v.quotaId)) ? 'tpm' : 'rpm', value: Number(v.quotaValue) }));
    if (ml.length) err.minuteLimits = ml;
  }
  return err;
}

// GenerateContentResponse → { json, model, usage }
function parseResponse(model, body) {
  const cand = body && body.candidates && body.candidates[0];
  const text = cand && cand.content && Array.isArray(cand.content.parts)
    ? cand.content.parts.filter((p) => !p.thought && typeof p.text === 'string').map((p) => p.text).join('')
    : '';
  if (!text) {
    const err = new Error(`${model}: không có nội dung trả về (finishReason=${cand && cand.finishReason})`);
    err.retryable = true;
    throw err;
  }
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    const m = text.match(/\{[\s\S]*\}/);
    if (!m) { const err = new Error(`${model}: AI không trả về JSON hợp lệ`); err.retryable = true; throw err; }
    try { json = JSON.parse(m[0]); } catch { const err = new Error(`${model}: JSON hỏng (finishReason=${cand.finishReason})`); err.retryable = true; throw err; }
  }
  return { json, model, usage: body.usageMetadata || {} };
}

// Đếm mọi lượt THẬT SỰ gửi tới Google (cả lượt lỗi — Google vẫn trừ lượt). Đếm lỗi thì bỏ qua, không ảnh hưởng lượt gọi.
const geminiUsage = require('./geminiUsage');
function countCall(key, model, errOrOutcome) {
  try {
    const outcome = typeof errOrOutcome === 'string' ? errOrOutcome : geminiUsage.classify(errOrOutcome);
    geminiUsage.record(key, model, outcome);
  } catch { /* bỏ qua */ }
}

// Gọi 1 lần với 1 key cụ thể.
async function generateOnce(model, parts, opts = {}, key = null) {
  const k = key || (geminiKeys()[0] || {}).key;
  if (!k) throw new Error('Chưa có API key Gemini nào (thêm ở trang Admin → AI chấm bài, hoặc GEMINI_API_KEY)');
  await memoryGate();
  if (opts.signal && opts.signal.aborted) {
    const err = new Error(`${model}: cancelled`);
    err.cancelled = true;
    throw err;
  }
  let res;
  try {
    // Gửi dạng Buffer (UTF-8) — không giữ thêm bản chuỗi trong lúc upload chậm
    const body = Buffer.from(JSON.stringify(buildRequest(model, parts, opts)), 'utf8');
    res = await postJson(`${API}/${model}:generateContent`, k, body, opts.timeoutMs || REQUEST_TIMEOUT_MS, opts.signal);
  } catch (e) {
    if ((opts.signal && opts.signal.aborted) || e.cancelled || e.message === 'cancelled') {
      const err = new Error(`${model}: cancelled`);
      err.cancelled = true;
      countCall(k, model, 'cancelled');
      throw err;
    }
    const err = new Error(`${model}: ${e.message}`);
    err.retryable = true;
    countCall(k, model, err);
    throw err;
  }
  if (!res.ok || res.body.error) {
    const err = apiError(model, res.status, res.body);
    countCall(k, model, err);
    throw err;
  }
  let out;
  try {
    out = parseResponse(model, res.body);
  } catch (e) {
    // Google trả 200 nhưng nội dung rỗng / JSON hỏng / bị cắt cụt → vẫn mất lượt
    countCall(k, model, 'bad_output');
    throw e;
  }
  countCall(k, model, 'ok');
  return out;
}

// Key sai / hết hạn / project chưa bật Gemini API → bỏ key đó, dùng key khác (không phải lỗi của model).
function isKeyError(err) {
  return (err && (err.status === 401 || err.status === 403)) || /API_KEY_INVALID|API key not valid|API key expired|PERMISSION_DENIED|SERVICE_DISABLED/i.test(String(err && err.message));
}

// Gọi với xoay vòng: lần lượt từng MODEL (theo thứ tự ưu tiên — chỉ model mạnh), trong mỗi model thử
// lần lượt từng KEY còn lượt. Key chạm giới hạn → ghi lại thời điểm dùng lại được rồi đổi key ngay; hết
// key cho model này → sang model tiếp theo. Tất cả đang chờ ngắn (giới hạn/phút) → đợi rồi thử lại.
// Trả về { json, model, usage, key (đã che) }.
// Model đang quá tải (503 của Google, chung cho mọi key) → mọi nhóm chấm bỏ qua model đó một lúc, dùng ngay model
// kế tiếp, thay vì từng nhóm tự chờ 10+20+40 giây rồi mới đổi (05/12/2026: 3.8-flash/3.7-flash quá tải cả đêm).
const overloadedUntil = new Map();
const OVERLOAD_COOLDOWN_MS = () => Math.max(10_000, Number(process.env.GEMINI_OVERLOAD_COOLDOWN_MS) || 120_000);
const modelOverloaded = (model) => (overloadedUntil.get(model) || 0) > Date.now();
// Hết giờ nghỉ → chỉ 1 lượt THỬ DÒ: đóng model thêm 30 giây cho các nhóm khác, dò thành công mới mở lại cho mọi nhóm
// (24/12/2026: 142/150 lượt lỗi là quá tải).
const overloadedAt = new Map(); // model → lúc báo quá tải gần nhất
const PROBE_MS = 30_000;
// Trước khi gửi: null = model đang đóng; 0 = đang mở; số khác = lượt này là lượt dò (mốc đóng nó vừa đặt)
function claimModel(model) {
  if (!overloadedUntil.has(model)) return 0;
  if (modelOverloaded(model)) return null;
  const until = Date.now() + PROBE_MS;
  overloadedUntil.set(model, until);
  return until;
}

// Gộp lỗi khi cả Gemini và Claude đều thất bại
function mergeAiErrors(gErr, cErr) {
  if (!gErr) return cErr;
  // Cả hai đều hết lượt/quá tải → hẹn lại theo bên nào có lại sớm hơn
  const ta = gErr.retryAt, tb = cErr.retryAt;
  cErr.retryAt = ta && tb ? Math.min(ta, tb) : (ta || tb || null);
  const temporary = (e) => e.quota || e.overloaded || isQuotaError(e);
  cErr.quota = !!(gErr.quota && cErr.quota);
  cErr.overloaded = !cErr.quota && temporary(gErr) && temporary(cErr);
  return cErr;
}

// Chuẩn hoá lỗi cuối khi hết cách ở Gemini (dùng chung cho generateGemini và generateGeminiUrgent)
function finishGeminiError(models, lastErr) {
  const err = lastErr || new Error(models.some(modelOverloaded) ? '503 UNAVAILABLE: mọi model đang quá tải' : 'Không có model/key nào để gọi');
  if (isQuotaError(err) || models.every((m) => !keys.keysFor(m).length)) {
    err.quota = true;
    err.retryAt = keys.nextAvailableAt(models);
  } else if (/503|overloaded|UNAVAILABLE|high demand|timeout/i.test(String(err.message))) {
    // Mọi model trong danh sách đang quá tải (lỗi tạm của Google) → hàng đợi hẹn chấm lại sau, không tính lần thử
    err.overloaded = true;
    err.retryAt = Date.now() + OVERLOAD_RETRY_MS;
  }
  return err;
}

// ── Điểm vào chung: Gemini trước (miễn phí / rẻ), Claude là ƯU TIÊN CUỐI ─────────────────────────────
// models có thể lẫn cả "gemini-..." lẫn "claude-...". Chỉ khi Gemini không chấm được (mọi key hết lượt quá 90 giây,
// hoặc mọi model quá tải quá lâu) mới gọi Claude — giới hạn/phút của Gemini hồi nhanh nên chờ ngắn rẻ hơn trả credit.
async function generateJson(models, parts, opts = {}) {
  const claudeModels = models.filter(claude.isClaudeModel);
  const gModels = models.filter((m) => !claude.isClaudeModel(m));
  const useGemini = gModels.length > 0 && keys.hasProvider('gemini');
  const useClaude = claudeModels.length > 0 && keys.hasProvider('claude');
  if (!useGemini && !useClaude) throw new Error('Chưa có API key AI nào (thêm key Gemini hoặc Claude ở trang Admin → AI chấm bài, hoặc GEMINI_API_KEY)');
  if (opts.urgent) {
    const claudeOpts = { ...opts, claudeBatch: false };
    if (!useGemini) return generateClaude(claudeModels, parts, claudeOpts);
    if (!useClaude) return generateGeminiUrgent(gModels, parts, { ...opts, claudeBackup: false });
    const gAbort = new AbortController();
    let claudePromise = null;
    return new Promise((resolve, reject) => {
      let done = false;
      let gDone = false, gErr = null;
      let cDone = false, cErr = null;
      const tryBothFailed = () => {
        if (!done && gDone && cDone) { done = true; reject(mergeAiErrors(gErr, cErr)); }
      };
      const startClaude = () => {
        if (claudePromise) return;
        claudePromise = generateClaude(claudeModels, parts, claudeOpts);
        claudePromise.then((r) => {
          if (done) return;
          done = true;
          gAbort.abort();
          resolve(r);
        }, (err) => {
          cDone = true;
          cErr = err;
          tryBothFailed();
        });
      };
      generateGeminiUrgent(gModels, parts, { ...opts, claudeBackup: true }, {
        signal: gAbort.signal,
        onSoftTimeout: () => {
          if (done) return;
          console.warn('[ai] Gemini gấp quá hạn chờ → gọi Claude song song');
          startClaude();
        },
      }).then((r) => {
        if (done) return;
        done = true;
        resolve(r);
      }, (err) => {
        gDone = true;
        gErr = err;
        if (done) return;
        if (!claudePromise) {
          if (!(err.quota || err.overloaded || isRetryableModelError(err) || isKeyError(err))) {
            done = true;
            reject(err);
            return;
          }
          console.warn(`[ai] Gemini gấp không chấm được (${String(err.message).replace(/\s+/g, ' ').slice(0, 120)}) → dùng Claude ngay`);
          startClaude();
        } else {
          tryBothFailed();
        }
      });
    });
  }
  let gErr = null;
  if (useGemini) {
    try {
      return await generateGemini(gModels, parts, { ...opts, claudeBackup: useClaude });
    } catch (err) {
      // Lỗi do chính yêu cầu (vd 400 sai tham số) thì Claude cũng không cứu được → báo luôn
      if (!useClaude || !(err.quota || err.overloaded || isRetryableModelError(err) || isKeyError(err))) throw err;
      gErr = err;
      console.warn(`[ai] Gemini không chấm được (${String(err.message).replace(/\s+/g, ' ').slice(0, 120)}) → dùng Claude (ưu tiên cuối)`);
    }
  }
  try {
    return await generateClaude(claudeModels, parts, opts);
  } catch (cErr) {
    throw mergeAiErrors(gErr, cErr);
  }
}

// Claude: lần lượt từng model Claude × từng key Claude. Cùng một đề (cùng phần đầu prompt) luôn bắt đầu từ CÙNG
// một key → cache prompt (đề + đáp án) nằm ở tổ chức của key đó được dùng lại, đỡ ~90% tiền phần đầu.
async function generateClaude(models, parts, opts = {}) {
  // Giữ chỗ ngân sách: lượt đầu của nhóm giữ đủ tiền cho cả nhóm; không đủ thì KHÔNG gửi (chưa tốn đồng nào)
  const claim = budget.claimForCall();
  if (!claim.ok) {
    console.warn(`[claude] ${claim.reason}`);
    const e = new Error(`429 ${claim.reason}`);
    e.quota = true;
    e.retryAt = claim.retryAt;
    throw e;
  }
  let lastErr;
  const useBatch = Boolean(opts.claudeBatch && claudeRoles.batchOn());
  const first = (parts.find((p) => p && typeof p.text === 'string') || {}).text || '';
  const sticky = parseInt(require('crypto').createHash('sha1').update(first).digest('hex').slice(0, 8), 16);
  const busyUntil = Date.now() + 10 * 60_000;
  for (let round = 0; round < 3; round++) {
    let skippedBusy = false;
    for (const model of models) {
      let list = keys.keysFor(model, { rotate: false });
      if (list.length > 1) { const off = sticky % list.length; list = [...list.slice(off), ...list.slice(0, off)]; }
      let modelBroken = false;
      for (const key of list) {
        if (!keys.usableNow(key, model)) continue;
        if (!useBatch && keys.busy(key, model)) { skippedBusy = true; continue; }
        let overloadTries = 0;
        for (;;) {
          const t0 = Date.now();
          try {
            let r;
            let usedBatch = false;
            if (useBatch) {
              try {
                r = await claude.generateClaudeBatch(model, parts, opts, key);
                usedBatch = true;
              } catch (bErr) {
                if (!bErr || !bErr.fallback) throw bErr;
                console.warn(`[claude] ${model} [${keys.mask(key)}] lô lỗi (${String(bErr.message).replace(/\s+/g, ' ').slice(0, 120)}) → gọi trực tiếp`);
                keys.acquire(key, model);
                try { r = await claude.generateClaude(model, parts, opts, key); } finally { keys.release(key, model); }
              }
            } else {
              keys.acquire(key, model);
              try { r = await claude.generateClaude(model, parts, opts, key); } finally { keys.release(key, model); }
            }
            keys.markOk(key);
            const u = r.usage || {};
            budget.recordSpend(u);
            // Luôn ghi log (kể cả không bật GRADING_DEBUG) để theo dõi tiền Claude đã tiêu
            console.log(`[claude] ${r.model || model}${usedBatch ? ' (lô −50%)' : ''} [${keys.mask(key)}] OK ${Math.round((Date.now() - t0) / 1000)}s in=${u.promptTokenCount || 0} cacheR=${u.cachedContentTokenCount || 0} cacheW=${u.cacheWriteTokens || 0} out=${u.candidatesTokenCount || 0} ≈$${(u.costUsd || 0).toFixed(4)}`);
            return { ...r, model: r.model || model, key: keys.mask(key) };
          } catch (err) {
            lastErr = err;
            const msg = String(err.message).replace(/\s+/g, ' ').slice(0, 140);
            if (err.status === 429) {
              keys.markLimited(key, model, err.retryDelaySec, err.message);
              console.warn(`[claude] ${model} [${keys.mask(key)}] chạm giới hạn/phút → đổi key (${msg})`);
              break;
            }
            if (err.creditOut) {
              keys.markBad(key, err.message, 6);
              console.warn(`[claude] key ${keys.mask(key)} hết credit / chạm hạn mức chi tiêu → bỏ key 6 giờ (nạp xong bấm "Kiểm tra key") (${msg})`);
              break;
            }
            if (isKeyError(err)) {
              keys.markBad(key, err.message);
              console.warn(`[claude] key ${keys.mask(key)} lỗi (${msg}) → bỏ key này 1 giờ`);
              break;
            }
            if (!err.retryable) throw err;
            if (/overloaded/i.test(String(err.message)) && overloadTries < 2) {
              const wait = 15_000 * 2 ** overloadTries++;
              console.warn(`[claude] ${model} quá tải → chờ ${wait / 1000}s thử lại`);
              await new Promise((res) => setTimeout(res, wait));
              continue;
            }
            console.warn(`[claude] ${model} không khả dụng sau ${Math.round((Date.now() - t0) / 1000)}s (${msg}) → thử model/vòng tiếp theo`);
            modelBroken = true;
            break;
          }
        }
        if (modelBroken) break;
      }
    }
    if (skippedBusy && Date.now() < busyUntil) {
      await new Promise((res) => setTimeout(res, 3000));
      round -= 1;
      continue;
    }
    const wait = keys.nextAvailableAt(models) - Date.now();
    if (wait > 90_000) break;
    if (wait > 0) {
      console.warn(`[claude] mọi key Claude đang chạm giới hạn/phút → chờ ${Math.ceil(wait / 1000)}s`);
      await new Promise((res) => setTimeout(res, wait + 500));
    }
  }
  const err = lastErr || new Error('Không có key Claude nào dùng được');
  if (err.status === 429 || err.creditOut || isKeyError(err) || models.every((m) => !keys.keysFor(m).length)) {
    err.quota = true;
    err.retryAt = keys.nextAvailableAt(models);
  } else if (err.retryable) {
    err.overloaded = true;
    err.retryAt = Date.now() + OVERLOAD_RETRY_MS;
  }
  throw err;
}

async function generateGemini(models, parts, opts = {}) {
  let lastErr;
  const overloadRetries = opts.overloadRetries ?? 3;
  if (!geminiKeys().length) throw new Error('Chưa có API key Gemini nào (thêm ở trang Admin → AI chấm bài, hoặc GEMINI_API_KEY)');
  const estTokens = pacer.estimateTokens(parts);
  // Chờ key rảnh / model hết quá tải tối đa 10 phút (không tính vào 3 vòng thử). Có Claude dự phòng → chỉ chờ 5 phút
  // rồi nhường Claude, để bài không đứng quá lâu khi Gemini quá tải kéo dài.
  const busyUntil = Date.now() + (opts.claudeBackup ? 5 : 10) * 60_000;
  for (let round = 0; round < 3; round++) {
    let skippedBusy = false;
    let skippedOverload = false;
    for (const model of models) {
      if (models.length > 1 && modelOverloaded(model)) { skippedOverload = true; continue; }
      let overloadTries = 0;
      let modelBroken = false;
      for (const key of keys.keysFor(model)) {
        if (!keys.usableNow(key, model)) continue; // nhóm chạy song song khác vừa báo key này hết lượt model này
        if (keys.busy(key, model)) { skippedBusy = true; continue; } // đang có lượt khác chạy cặp này → key/model khác
        if (pacer.waitMs(key, model, estTokens) > 0) { skippedBusy = true; continue; } // sắp chạm giới hạn/phút → key/model khác
        for (;;) {
          const t0 = Date.now();
          let probe = 0;
          try {
            let r;
            let aborted = null;
            keys.acquire(key, model);
            try {
              const gap = pacer.nextSlot(model);
              if (gap > 0) await new Promise((res) => setTimeout(res, gap));
              if (!keys.usableNow(key, model)) { aborted = 'key'; }
              else if (models.length > 1 && (probe = claimModel(model)) === null) { skippedOverload = true; aborted = 'model'; }
              else {
                const ticket = pacer.start(key, model, estTokens);
                const sentAt = Date.now();
                r = await generateOnce(model, parts, opts, key);
                // Lượt gửi trước lần báo quá tải gần nhất thì không chứng tỏ model đã hết quá tải
                if (sentAt > (overloadedAt.get(model) || 0)) overloadedUntil.delete(model);
                pacer.finish(ticket, r.usage && r.usage.promptTokenCount);
              }
            } finally {
              keys.release(key, model);
            }
            if (aborted === 'key') break;
            if (aborted === 'model') { modelBroken = true; break; }
            keys.markOk(key);
            if (process.env.GRADING_DEBUG) console.log(`[gemini] ${model} [${keys.mask(key)}] OK ${Math.round((Date.now() - t0) / 1000)}s`, JSON.stringify(r.usage));
            return { ...r, key: keys.mask(key) };
          } catch (err) {
            lastErr = err;
            // Lượt dò hỏng vì lý do khác quá tải (key hết lượt, key lỗi...) → trả quyền dò cho lượt kế tiếp
            if (probe && overloadedUntil.get(model) === probe) overloadedUntil.set(model, Date.now());
            if (err.status === 429 || isQuotaError(err)) {
              pacer.learn(key, model, err);
              keys.markLimited(key, model, err.retryDelaySec, err.message);
              console.warn(`[gemini] ${model} [${keys.mask(key)}] hết lượt → đổi key (${err.retryDelaySec ? `thử lại sau ${err.retryDelaySec}s; ` : ''}${String(err.message).replace(/\s+/g, ' ').slice(0, 120)} ${(String(err.message).match(/\[(PerDay|quota:[^\]]*)\]/g) || []).join(' ')})`);
              break; // key tiếp theo
            }
            if (isKeyError(err)) {
              keys.markBad(key, err.message);
              console.warn(`[gemini] key ${keys.mask(key)} lỗi (${String(err.message).slice(0, 100)}) → bỏ key này 1 giờ`);
              break;
            }
            if (!isRetryableModelError(err)) throw err;
            const overloaded = /503|overloaded|UNAVAILABLE|high demand/i.test(String(err.message));
            // Quá tải là của MODEL (đổi key không giúp gì). Còn model khác → đánh dấu model này quá tải cho mọi nhóm,
            // sang model kế tiếp ngay. Chỉ còn 1 model → chờ 10s, 20s, 40s rồi thử lại.
            if (overloaded && models.length > 1) {
              overloadedAt.set(model, Date.now());
              overloadedUntil.set(model, Date.now() + OVERLOAD_COOLDOWN_MS());
              console.warn(`[gemini] ${model} quá tải → tạm bỏ model này ${Math.round(OVERLOAD_COOLDOWN_MS() / 1000)}s, dùng model kế tiếp`);
              modelBroken = true;
              break;
            }
            if (overloaded && overloadTries < overloadRetries) {
              const wait = 10_000 * 2 ** overloadTries++;
              console.warn(`[gemini] ${model} quá tải → chờ ${wait / 1000}s thử lại`);
              await new Promise((res) => setTimeout(res, wait));
              continue;
            }
            console.warn(`[gemini] ${model} không khả dụng sau ${Math.round((Date.now() - t0) / 1000)}s (${String(err.message).slice(0, 140)}) → thử model tiếp theo`);
            modelBroken = true;
            break;
          }
        }
        if (modelBroken) break; // lỗi của model → bỏ qua các key còn lại, sang model khác
      }
    }
    // Mọi cặp còn lượt đều đang bận (nhóm khác đang chạy) → chờ chút rồi thử lại, không tính là 1 vòng thử
    if ((skippedBusy || skippedOverload) && Date.now() < busyUntil) {
      // skippedOverload: mọi model còn lại đều đang quá tải → chờ model sớm hết "tạm bỏ" nhất (tối đa 30s)
      const soonest = Math.min(...models.map((m) => overloadedUntil.get(m) || 0).filter((t) => t > Date.now()), Date.now() + 30_000);
      await new Promise((res) => setTimeout(res, skippedBusy ? 3000 : Math.max(1000, soonest - Date.now())));
      round -= 1;
      continue;
    }
    // Không còn cặp key × model nào dùng được: chỉ chờ nếu sắp có lại (≤ 90s), không thì báo hết lượt
    const wait = keys.nextAvailableAt(models) - Date.now();
    if (wait > 90_000) break;
    if (wait > 0) {
      console.warn(`[gemini] tất cả key đang chạm giới hạn/phút → chờ ${Math.ceil(wait / 1000)}s`);
      await new Promise((res) => setTimeout(res, wait + 500));
    }
  }
  throw finishGeminiError(models, lastErr);
}

// Đua nhiều lượt Gemini cho yêu cầu GẤP: mở nhiều key/model song song, lỗi thì mở thay ngay, có kết quả đầu tiên
// thì huỷ các lượt còn lại. Toàn tiến trình giới hạn GEMINI_URGENT_GLOBAL lượt gấp cùng lúc.
let urgentGlobalActive = 0;
function generateGeminiUrgent(models, parts, opts = {}, hooks = {}) {
  if (!geminiKeys().length) return Promise.reject(new Error('Chưa có API key Gemini nào (thêm ở trang Admin → AI chấm bài, hoặc GEMINI_API_KEY)'));
  const startN = Math.max(1, Number(process.env.GEMINI_URGENT_START) || 2);
  const hedgeMs = Math.max(10, Number(process.env.GEMINI_URGENT_HEDGE_MS) || 20_000);
  const maxParallel = Math.max(1, Number(process.env.GEMINI_URGENT_PARALLEL) || 3);
  const maxMs = Math.max(50, Number(process.env.GEMINI_URGENT_MAX_MS) || 150_000);
  const globalMax = Math.max(1, Number(process.env.GEMINI_URGENT_GLOBAL) || 16);
  const maxAttempts = 12;
  const estTokens = pacer.estimateTokens(parts);
  const deadline = Date.now() + maxMs;

  return new Promise((resolve, reject) => {
    let settled = false;
    let stoppedSpawning = false;
    let totalStarted = 0;
    let lastErr = null;
    const inFlight = new Set(); // Set<AbortController>
    const modelCount = new Map();
    const brokenModels = new Set();
    const usedKeys = new Set();
    let maxTimer = null, hedgeTimer = null, busyTimer = null;

    const clearHedge = () => { if (hedgeTimer) { clearTimeout(hedgeTimer); hedgeTimer = null; } };
    const clearBusy = () => { if (busyTimer) { clearTimeout(busyTimer); busyTimer = null; } };
    const cleanup = (abortAll = true) => {
      if (maxTimer) { clearTimeout(maxTimer); maxTimer = null; }
      clearHedge();
      clearBusy();
      if (hooks && hooks.signal) hooks.signal.removeEventListener('abort', onExtAbort);
      if (abortAll) inFlight.forEach((ac) => ac.abort());
    };
    const onExtAbort = () => {
      if (settled) return;
      settled = true;
      cleanup(true);
      const e = new Error('cancelled');
      e.cancelled = true;
      reject(e);
    };
    if (hooks && hooks.signal) {
      if (hooks.signal.aborted) { onExtAbort(); return; }
      hooks.signal.addEventListener('abort', onExtAbort, { once: true });
    }

    const capNow = () => (urgentGlobalActive >= globalMax ? 1 : maxParallel);

    const pickKey = (m, state) => {
      const list = keys.keysFor(m);
      const ordered = [...list.filter((k) => !usedKeys.has(k)), ...list.filter((k) => usedKeys.has(k))];
      for (const key of ordered) {
        if (!keys.usableNow(key, m)) continue;
        if (keys.busy(key, m) || pacer.waitMs(key, m, estTokens) > 0) { state.sawBusy = true; continue; }
        return key;
      }
      return null;
    };

    const pickPair = () => {
      const state = { sawBusy: false };
      const candidates = models.filter((m) => !brokenModels.has(m));
      const normal = candidates.filter((m) => !modelOverloaded(m))
        .sort((a, b) => (modelCount.get(a) || 0) - (modelCount.get(b) || 0));
      for (const m of normal) {
        const key = pickKey(m, state);
        if (key) return { model: m, key, sawBusy: state.sawBusy };
      }
      // Hết model không quá tải mà không còn lượt nào đang chạy → thử mỗi model chưa thử 1 lần dù đang đánh dấu quá tải
      if (inFlight.size === 0) {
        const untried = candidates.filter((m) => modelOverloaded(m) && (modelCount.get(m) || 0) === 0);
        for (const m of untried) {
          const key = pickKey(m, state);
          if (key) return { model: m, key, sawBusy: state.sawBusy };
        }
      }
      return { model: null, key: null, sawBusy: state.sawBusy };
    };

    const scheduleHedge = () => {
      if (settled || stoppedSpawning || hedgeTimer || totalStarted >= maxAttempts) return;
      if (inFlight.size >= capNow()) return;
      hedgeTimer = setTimeout(() => {
        hedgeTimer = null;
        if (settled || stoppedSpawning) return;
        if (inFlight.size < capNow() && totalStarted < maxAttempts) {
          const p = pickPair();
          if (p.model) launchAttempt(p.model, p.key);
        }
        scheduleHedge();
      }, hedgeMs);
    };

    // Hết cách. Chưa có lỗi nào từ Google = chỉ do mọi key đang bận / chạm nhịp phút → lỗi TẠM (sang Claude / hẹn lại sớm)
    const giveUp = () => {
      settled = true;
      cleanup(true);
      const err = finishGeminiError(models, lastErr);
      if (!lastErr && !err.quota && !err.overloaded) { err.overloaded = true; err.retryAt = Date.now() + 60_000; }
      reject(err);
    };

    const checkExhausted = (sawBusy) => {
      if (settled || inFlight.size > 0) return;
      if (sawBusy && !stoppedSpawning && !opts.claudeBackup && Date.now() < deadline) {
        if (!busyTimer) {
          busyTimer = setTimeout(() => {
            busyTimer = null;
            if (!settled) pump(1);
          }, Math.min(3000, Math.max(50, deadline - Date.now())));
        }
        return;
      }
      giveUp();
    };

    const launchAttempt = (model, key) => {
      modelCount.set(model, (modelCount.get(model) || 0) + 1);
      usedKeys.add(key);
      keys.acquire(key, model);
      urgentGlobalActive += 1;
      totalStarted += 1;
      const ac = new AbortController();
      inFlight.add(ac);
      const t0 = Date.now();

      (async () => {
        try {
          const gap = pacer.nextSlot(model);
          if (gap > 0) {
            await new Promise((res) => {
              const t = setTimeout(res, gap);
              ac.signal.addEventListener('abort', () => { clearTimeout(t); res(); }, { once: true });
            });
          }
          if (settled || ac.signal.aborted) return;
          const ticket = pacer.start(key, model, estTokens);
          const sentAt = Date.now();
          const r = await generateOnce(model, parts, { ...opts, signal: ac.signal }, key);
          if (sentAt > (overloadedAt.get(model) || 0)) overloadedUntil.delete(model);
          pacer.finish(ticket, r.usage && r.usage.promptTokenCount);
          keys.markOk(key);
          if (settled) return;
          settled = true;
          inFlight.delete(ac);
          cleanup(true);
          if (process.env.GRADING_DEBUG) console.log(`[gemini] (gấp) ${model} [${keys.mask(key)}] OK ${Math.round((Date.now() - t0) / 1000)}s`);
          resolve({ ...r, key: keys.mask(key) });
        } catch (err) {
          if (settled || err.cancelled || ac.signal.aborted) return;
          lastErr = err;
          if (err.status === 429 || isQuotaError(err)) {
            pacer.learn(key, model, err);
            keys.markLimited(key, model, err.retryDelaySec, err.message);
            console.warn(`[gemini] (gấp) ${model} [${keys.mask(key)}] hết lượt → đổi key`);
          } else if (isKeyError(err)) {
            keys.markBad(key, err.message);
            console.warn(`[gemini] (gấp) key ${keys.mask(key)} lỗi → bỏ key 1 giờ`);
          } else if (!isRetryableModelError(err)) {
            settled = true;
            inFlight.delete(ac);
            cleanup(true);
            reject(err);
            return;
          } else if (/503|overloaded|UNAVAILABLE|high demand/i.test(String(err.message))) {
            overloadedAt.set(model, Date.now());
            overloadedUntil.set(model, Date.now() + OVERLOAD_COOLDOWN_MS());
            brokenModels.add(model);
            console.warn(`[gemini] (gấp) ${model} quá tải → đổi model`);
          } else {
            brokenModels.add(model);
            console.warn(`[gemini] (gấp) ${model} lỗi (${String(err.message).slice(0, 120)}) → đổi model`);
          }
        } finally {
          inFlight.delete(ac);
          urgentGlobalActive = Math.max(0, urgentGlobalActive - 1);
          keys.release(key, model);
          if (!settled) pump(1);
        }
      })();
    };

    const pump = (want = 1) => {
      if (settled) return;
      let sawBusy = false;
      for (let i = 0; i < want; i++) {
        if (stoppedSpawning || totalStarted >= maxAttempts || inFlight.size >= capNow()) break;
        const p = pickPair();
        if (p.sawBusy) sawBusy = true;
        if (!p.model) break;
        launchAttempt(p.model, p.key);
      }
      if (inFlight.size > 0) scheduleHedge();
      else checkExhausted(sawBusy);
    };

    maxTimer = setTimeout(() => {
      maxTimer = null;
      if (settled) return;
      stoppedSpawning = true;
      clearHedge();
      clearBusy();
      if (inFlight.size === 0) { giveUp(); return; }
      if (hooks && typeof hooks.onSoftTimeout === 'function') hooks.onSoftTimeout();
    }, maxMs);

    pump(startN);
  });
}

// ── BATCH MODE (giảm 50% giá) ─────────────────────────────────────────────────────────────
// Gửi nhiều request trong 1 "lô"; Google xử lý trong vài phút → tối đa 24 giờ. Chỉ dùng được với key
// mà project đã bật thanh toán (ghi riêng từng key). Tắt bằng GEMINI_BATCH=0. Lỗi bất kỳ → gọi thường.
const BATCH_POLL_MS = 30_000;
const BATCH_MAX_BYTES = 18 * 1024 * 1024; // giới hạn lô inline của Google: 20MB

// Còn key nào có thể chạy batch không (chưa bị đánh dấu "không hỗ trợ batch") — để hàng đợi chọn số bài song song
function batchEnabled() {
  if (process.env.GEMINI_BATCH === '0') return false;
  return keys.allKeys().some((k) => keys.batchUsable(k.key));
}

// Có giới hạn thời gian: kết nối treo không được làm đợt chấm (đang chờ lô) đứng mãi — bài sẽ kẹt "đang chấm".
async function apiGet(pathName, key, timeoutMs = 60_000) {
  const https = require('https');
  return new Promise((resolve, reject) => {
    const req = https.get(`https://generativelanguage.googleapis.com/v1beta/${pathName}`, { headers: { 'x-goog-api-key': key } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let body = {};
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { body = {}; }
        resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, body });
      });
      res.on('error', reject);
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

// Trạng thái + kết quả lô: tài liệu Google ghi 2 kiểu đường dẫn → đọc cả hai.
function batchState(b) {
  return String((b && (b.state || (b.metadata && b.metadata.state) || (b.done ? 'JOB_STATE_SUCCEEDED' : ''))) || '');
}
function batchResponses(b) {
  const holders = [b && b.dest, b && b.response, b && b.output, b && b.metadata && b.metadata.output, b && b.metadata && b.metadata.dest];
  for (const h of holders) {
    const ir = h && (h.inlinedResponses || h.inlined_responses);
    if (ir) return Array.isArray(ir) ? ir : (ir.inlinedResponses || ir.inlined_responses || []);
  }
  return null;
}

// Chạy 1 lô trên 1 model bằng 1 key. requests: [{ parts, opts }]. Trả về mảng { json, model, usage } | Error.
async function runBatch(model, requests, key, { maxWaitMs, label = 'cham-bai' } = {}) {
  const body = JSON.stringify({
    batch: {
      display_name: `${label}-${Date.now()}`,
      input_config: {
        requests: {
          requests: requests.map((r, i) => ({ request: buildRequest(model, r.parts, r.opts), metadata: { key: `r${i}` } })),
        },
      },
    },
  });
  if (Buffer.byteLength(body) > BATCH_MAX_BYTES) { const e = new Error('lô quá lớn'); e.fallback = true; throw e; }
  const created = await postJson(`${API}/${model}:batchGenerateContent`, key, body, 120_000)
    .catch((e) => { countCall(key, model, e); throw e; });
  if (!created.ok || created.body.error) {
    const err = apiError(model, created.status, created.body);
    countCall(key, model, err);
    if (created.status === 429 || isQuotaError(err)) { keys.markLimited(key, model, err.retryDelaySec, err.message); err.nextKey = true; throw err; }
    // Key chưa bật thanh toán / không hỗ trợ batch → đánh dấu RIÊNG key này 6 tiếng, thử key khác
    if (created.status === 400 || created.status === 403 || /FAILED_PRECONDITION|PERMISSION/i.test(String(err.message))) {
      keys.markBatchOff(key, 6);
      console.warn(`[gemini] Batch không dùng được với key ${keys.mask(key)} (${String(err.message).slice(0, 100)})`);
      err.nextKey = true;
    }
    throw err;
  }
  const name = created.body.name || (created.body.metadata && created.body.metadata.name);
  countCall(key, model, 'ok'); // lượt tạo lô (kết quả từng yêu cầu trong lô không đếm riêng)
  if (!name) { const e = new Error('không có tên lô'); e.fallback = true; throw e; }
  console.log(`[gemini] Đã gửi lô ${name} (${model}, key ${keys.mask(key)}, ${requests.length} yêu cầu) — chờ kết quả`);

  const t0 = Date.now();
  for (;;) {
    await new Promise((res) => setTimeout(res, BATCH_POLL_MS));
    const r = await apiGet(name, key).catch(() => null);
    if (!r || !r.ok) continue;
    const b = r.body;
    const st = batchState(b);
    if (/SUCCEEDED/.test(st)) {
      const list = batchResponses(b);
      if (!list) { const e = new Error(`lô ${name} xong nhưng không đọc được kết quả`); e.fallback = true; throw e; }
      const byKey = new Map(list.map((x, i) => [(x.metadata && x.metadata.key) || `r${i}`, x]));
      keys.markOk(key);
      console.log(`[gemini] Lô ${name} xong sau ${Math.round((Date.now() - t0) / 1000)}s`);
      return requests.map((_, i) => {
        const x = byKey.get(`r${i}`);
        if (!x || x.error || !x.response) return new Error(`${model}: lô trả lỗi ${JSON.stringify((x && x.error) || 'không có').slice(0, 200)}`);
        try { return { ...parseResponse(model, x.response), key: keys.mask(key) }; } catch (e) { return e; }
      });
    }
    if (/FAILED|CANCELLED|EXPIRED/.test(st)) { const e = new Error(`lô ${name}: ${st}`); e.fallback = true; throw e; }
    if (Date.now() - t0 > maxWaitMs) {
      await postJson(`${API.replace('/models', '')}/${name}:cancel`, key, '{}', 60_000).catch(() => {});
      const e = new Error(`lô ${name} quá ${Math.round(maxWaitMs / 60000)} phút chưa xong — huỷ, gọi thường`);
      e.fallback = true;
      throw e;
    }
  }
}

// Chạy nhiều request: ưu tiên Batch (rẻ 50%) trên key hỗ trợ, lỗi thì gọi thường (vẫn xoay key/model).
// requests: [{ parts, opts, models }]. Trả về mảng kiểu Promise.allSettled ({ status, value | reason }).
async function generateJsonMulti(requests, { batch = true, maxWaitMin } = {}) {
  const withBatch = (r) => ({ ...(r.opts || {}), claudeBatch: !!batch });
  const realtime = () => Promise.allSettled(requests.map((r) => generateJson(r.models, r.parts, withBatch(r))));
  if (!batch || process.env.GEMINI_BATCH === '0') return realtime();
  const maxWaitMs = (Number(maxWaitMin || process.env.GEMINI_BATCH_MAX_WAIT_MIN) || 180) * 60_000;
  for (const model of requests[0].models) {
    for (let key = keys.batchKey(model); key; key = keys.batchKey(model)) {
      try {
        const out = await runBatch(model, requests, key, { maxWaitMs });
        // Request nào trong lô lỗi → gọi thường riêng request đó
        return Promise.all(out.map(async (v, i) => {
          if (!(v instanceof Error)) return { status: 'fulfilled', value: v };
          console.warn(`[gemini] ${v.message} → gọi thường yêu cầu này`);
          try { return { status: 'fulfilled', value: await generateJson(requests[i].models, requests[i].parts, withBatch(requests[i])) }; } catch (e) { return { status: 'rejected', reason: e }; }
        }));
      } catch (err) {
        if (err.nextKey) continue; // key này hết lượt / không hỗ trợ batch → key khác
        if (err.fallback) { console.warn(`[gemini] ${err.message}`); return realtime(); }
        if (!isRetryableModelError(err)) throw err;
        console.warn(`[gemini] lô trên ${model} lỗi (${String(err.message).slice(0, 120)}) → thử model tiếp theo`);
        break;
      }
    }
  }
  return realtime();
}

function claudeBatchActive() {
  try {
    if (!claudeRoles.batchOn() || !keys.hasProvider('claude')) return false;
    if (!budget.today().canStart) return false;
    const gModels = require('./aiGrading').strongModels().filter((m) => !claude.isClaudeModel(m));
    if (!gModels.length) return true;
    return keys.nextAvailableAt(gModels) > Date.now() + 90_000;
  } catch {
    return false;
  }
}

module.exports = { generateJson, generateJsonMulti, generateGemini, generateGeminiUrgent, claudeSpendToday, claudeBatchActive, generateOnce, isRetryableModelError, isQuotaError, isKeyError, batchEnabled, apiGet };
