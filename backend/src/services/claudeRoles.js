// Cấu hình model Claude theo từng vai trò + bật/tắt chế độ gửi lô (Message Batches, rẻ 50%).
// Lưu trong site_settings (key 'claude_models'); không có DB (test) → fallback Map trong bộ nhớ.

const SETTING_KEY = 'claude_models';

const MODEL_OPTIONS = [
  { id: 'claude-opus-5-6', label: 'Opus 5.6', price: '$4 / $20', note: 'chính xác nhất, đắt nhất' },
  { id: 'claude-sonnet-5-6', label: 'Sonnet 5.6', price: '$2 / $10', note: 'cân bằng' },
  { id: 'claude-haiku-5-5', label: 'Haiku 5.5', price: '$0.10 / $0.50', note: 'rẻ nhất' },
];

const ROLES = {
  // effort 'medium' (15/12/2026): phần suy nghĩ chiếm ~60% tiền lượt chấm 1; ý lệch vẫn có lượt phân xử (effort high)
  grade1: { label: 'Chấm lần 1', default: 'claude-sonnet-5-6', effort: 'medium' },
  grade2: { label: 'Chấm lần 2 (độc lập)', default: 'claude-haiku-5-5', effort: 'medium' },
  review: { label: 'Phân xử ý lệch', default: 'claude-opus-5-6', effort: 'high' },
  light: { label: 'Việc nhỏ (đọc đáp án)', default: 'claude-haiku-5-5', effort: 'low' },
};

const MODEL_IDS = new Set(MODEL_OPTIONS.map((m) => m.id));
// Cài đặt đã lưu từ trước 27/12/2026 ghi model 5.5 → tự hiểu là bản 5.6 cùng dòng (Haiku chưa có bản mới hơn 5.5)
const UPGRADED = { 'claude-opus-5-5': 'claude-opus-5-6', 'claude-sonnet-5-5': 'claude-sonnet-5-6' };
const current = (id) => UPGRADED[id] || id;
const memory = new Map();

function readRaw() {
  try {
    const db = require('../db/database').getDb();
    const row = db.prepare('SELECT value FROM site_settings WHERE key=?').get(SETTING_KEY);
    return row && row.value ? JSON.parse(row.value) : null;
  } catch {
    const v = memory.get(SETTING_KEY);
    return v ? JSON.parse(v) : null;
  }
}

function writeRaw(obj) {
  const raw = JSON.stringify(obj);
  try {
    const db = require('../db/database').getDb();
    db.prepare('INSERT INTO site_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(SETTING_KEY, raw);
  } catch {
    memory.set(SETTING_KEY, raw);
  }
}

function getSettings() {
  const saved = readRaw();
  const savedModels = saved && typeof saved.models === 'object' && saved.models ? saved.models : {};
  const models = {};
  for (const [role, def] of Object.entries(ROLES)) {
    const id = current(savedModels[role]);
    models[role] = MODEL_IDS.has(id) ? id : def.default;
  }
  const batch = saved && typeof saved.batch === 'boolean' ? saved.batch : true;
  return { models, batch };
}

function saveSettings(body = {}) {
  if (!body || typeof body !== 'object') throw new Error('Dữ liệu cài đặt không hợp lệ');
  const cur = getSettings();
  const nextModels = { ...cur.models };
  if (body.models !== undefined) {
    if (!body.models || typeof body.models !== 'object' || Array.isArray(body.models)) {
      throw new Error('Danh sách model không hợp lệ');
    }
    for (const [role, rawId] of Object.entries(body.models)) {
      const id = current(rawId);
      if (!Object.prototype.hasOwnProperty.call(ROLES, role)) {
        throw new Error(`Vai trò không hợp lệ: ${role}`);
      }
      if (!MODEL_IDS.has(id)) {
        throw new Error(`Model không hợp lệ cho vai trò ${role}: ${id}`);
      }
      nextModels[role] = id;
    }
  }
  const nextBatch = body.batch !== undefined ? Boolean(body.batch) : cur.batch;
  writeRaw({ models: nextModels, batch: nextBatch });
  return getSettings();
}

function modelFor(role) {
  const rawEnv = String(process.env.CLAUDE_GRADING_MODELS || '').trim();
  if (rawEnv && !/^(off|0|none)$/i.test(rawEnv)) {
    const first = rawEnv.split(',').map((s) => s.trim()).find((m) => /^claude-/.test(m));
    if (first) return first;
  }
  const s = getSettings();
  return s.models[role] || (ROLES[role] && ROLES[role].default) || ROLES.grade1.default;
}

function effortFor(role) {
  const env = String(process.env.CLAUDE_EFFORT || '').trim();
  if (env) return env;
  return (ROLES[role] && ROLES[role].effort) || 'medium';
}

function allRoleModels() {
  return [...new Set(Object.keys(ROLES).map((r) => modelFor(r)))];
}

function batchOn() {
  if (String(process.env.CLAUDE_BATCH || '').trim() === '0') return false;
  return Boolean(getSettings().batch);
}

module.exports = {
  MODEL_OPTIONS,
  ROLES,
  getSettings,
  saveSettings,
  modelFor,
  effortFor,
  allRoleModels,
  batchOn,
};
