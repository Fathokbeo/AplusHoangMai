// Điểm từng bài giáo viên ghi trong ghi chú chấm ("Câu 1: 2đ Câu 2: 2đ ... Câu 5: 0,5đ") → server ÉP đúng mức đó,
// không phụ thuộc AI có nghe theo hay không. Hàm thuần, KHÔNG gọi AI.
const { keyGroup } = require('./itemAlign');

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const sum = (arr) => round2(arr.reduce((s, n) => s + n, 0));
const NUM = '\\d+(?:[.,]\\d+)?';
const ITEM = new RegExp(`(?:câu|bài)\\s*(\\d+|[ivx]+)\\s*([a-h])?\\s*[).]?\\s*[:=(–-]?\\s*(${NUM})\\s*(?:đ(?!\\p{L})|điểm|(?=\\s*(?:[;,.)\\n]|$|(?:câu|bài)(?!\\p{L}))))`, 'giu');

// Ghi chú → Map('B1' → 2, ...). Chỉ nhận khi tổng ĐÚNG bằng điểm phần tự luận (essayMax): ghi chú nói chuyện khác
// ("Câu 1: thiếu kết luận trừ 0,25đ") hoặc chia thiếu bài thì trả null, để AI tự đọc như cũ.
function parseNotePoints(note, essayMax) {
  const text = String(note || '').normalize('NFC');
  if (!text.trim() || !(essayMax > 0)) return null;
  const whole = new Map(), parts = new Map();
  for (const m of text.matchAll(ITEM)) {
    const group = `B${m[1].toUpperCase()}`;
    const pts = Number(m[3].replace(',', '.'));
    if (!(pts > 0)) return null;
    const into = m[2] ? parts : whole;
    const id = m[2] ? group + m[2].toUpperCase() : group;
    if (into.has(id)) return null; // ghi 2 lần, không biết lấy số nào
    into.set(id, pts);
  }
  const plan = new Map(whole);
  // Bài chỉ ghi điểm từng ý (Câu 1a: 1đ, Câu 1b: 1đ) → cộng thành điểm bài
  const byPart = new Map();
  parts.forEach((pts, id) => { const g = id.slice(0, -1); byPart.set(g, round2((byPart.get(g) || 0) + pts)); });
  byPart.forEach((pts, g) => { if (!plan.has(g)) plan.set(g, pts); });
  if (!plan.size || Math.abs(sum([...plan.values()]) - essayMax) > 0.01) return null;
  return plan;
}

// Chia lại `target` điểm cho các ý theo tỉ lệ cũ, bước 0,25, ý nào cũng còn ít nhất 0,25; tổng luôn đúng bằng target
// partial[i]: ý làm đúng một phần — bằng nhau thì nhường phần dư cho ý này, để còn chỗ trừ điểm
function split(maxes, target, partial) {
  const units = Math.round(target * 4);
  const total = sum(maxes);
  if (Math.abs(units / 4 - target) > 1e-9 || units < maxes.length) {
    const out = maxes.map((m) => round2((m * target) / total));
    out[out.length - 1] = round2(out[out.length - 1] + target - sum(out));
    return out;
  }
  const want = maxes.map((m) => (m / total) * units);
  const out = want.map((w) => Math.max(1, Math.floor(w + 1e-9)));
  const used = () => out.reduce((a, b) => a + b, 0);
  const pick = (score, ok) => out.map((_, i) => i).filter(ok).sort((a, b) => (Math.abs(score(b) - score(a)) > 1e-9 ? score(b) - score(a) : 0) || partial[b] - partial[a] || a - b)[0];
  while (used() < units) out[pick((i) => want[i] - out[i], () => true)] += 1;
  while (used() > units) out[pick((i) => out[i] - want[i], (i) => out[i] > 1)] -= 1;
  return out.map((u) => u / 4);
}

// Bài nào AI chia tổng khác ghi chú → chia lại điểm tối đa các ý, điểm đạt đổi theo tỉ lệ (đúng hết vẫn đủ điểm,
// sai hết vẫn 0). Trả { items, changed: [{ group, from, to }] }; đã khớp sẵn thì giữ nguyên.
function applyNotePoints(items, plan) {
  if (!plan) return { items, changed: [] };
  const changed = [];
  const out = items.slice();
  plan.forEach((target, group) => {
    const idx = out.map((_, i) => i).filter((i) => out[i].kind === 'essay' && out[i].max_points > 0 && keyGroup(out[i].key) === group);
    if (!idx.length) return;
    const from = sum(idx.map((i) => out[i].max_points));
    if (Math.abs(from - target) <= 0.01) return;
    const maxes = split(idx.map((i) => out[i].max_points), target, idx.map((i) => Number(out[i].points > 0 && out[i].points < out[i].max_points)));
    idx.forEach((i, n) => {
      const it = out[i], max = maxes[n];
      let points = 0;
      if (it.points >= it.max_points - 1e-9) points = max;
      else if (it.points > 0) {
        const raw = (it.points / it.max_points) * max;
        points = Math.abs(max * 4 - Math.round(max * 4)) < 1e-9 ? Math.round(raw * 4 + 1e-9) / 4 : round2(raw);
        // Làm đúng một phần không bị làm tròn thành đủ điểm / mất trắng (trừ ý chỉ có 0,25đ)
        if (max >= 0.5) points = Math.min(max - 0.25, Math.max(0.25, points));
      }
      out[i] = { ...it, max_points: max, points: round2(points), status: it.status === 'missing' ? 'missing' : points >= max - 1e-9 ? 'correct' : points <= 1e-9 ? 'wrong' : 'partial' };
    });
    changed.push({ group, from, to: target });
  });
  return { items: out, changed };
}

module.exports = { parseNotePoints, applyNotePoints };
