// Rà các bài AI đã chấm TRƯỚC khi sửa cách tính điểm cả bài (27/12/2026): bài nào điểm đang lưu khác điểm tính lại.
// CHỈ ĐỌC — không sửa điểm, không gọi AI.   Chạy: node scripts/audit-final-scores.js [đường dẫn mathweb.db]
const path = require('path');
const Database = require('better-sqlite3');
const { parsePartsConfig } = require('../src/services/homeworkParts');
const { scoreStructured, rawMaxScore, partMax, finalTotal } = require('../src/services/homeworkScoring');
const { dedupeItems, keyGroup } = require('../src/services/itemAlign');

const db = new Database(process.argv[2] || path.join(__dirname, '../data/mathweb.db'), { readonly: true, fileMustExist: true });
const r2 = (n) => Math.round(n * 100) / 100;
const parse = (s) => { try { return JSON.parse(s); } catch { return null; } };
// Bỏ bài giáo viên đã tự sửa điểm (graded_by_ai=0) và bài bị phạt 0 điểm
const rows = db.prepare(`SELECT s.id, s.score, s.structured_answers, s.graded_pages, u.full_name, h.id hw_id, h.title, h.max_score, h.parts_config, c.title class_title
  FROM submissions s JOIN homework h ON h.id=s.homework_id JOIN users u ON u.id=s.student_id LEFT JOIN classes c ON c.id=h.class_id
  WHERE s.grading_status='done' AND s.graded_by_ai=1 AND s.penalty_kind IS NULL AND s.score IS NOT NULL AND s.graded_pages IS NOT NULL
  ORDER BY h.id, u.full_name`).all();

let checked = 0, hwId = null;
const changed = [], suspect = [];
for (const s of rows) {
  const g = parse(s.graded_pages);
  if (!g || !Array.isArray(g.items) || !g.items.length || (g.review && g.review.total)) continue; // đã chấm bằng cách tính mới
  checked += 1;
  const cfg = parsePartsConfig(s.parts_config);
  const det = scoreStructured(cfg, s.structured_answers);
  const auto = cfg ? ['multiple_choice', 'true_false', 'short_answer'].reduce((a, k) => a + (det.gradedParts[k] ? partMax(cfg, k) : 0), 0) : 0;
  const aiMax = cfg ? r2(rawMaxScore(cfg) - auto) : s.max_score;
  const items = dedupeItems(g.items);
  const sum = (f) => r2(items.reduce((a, it) => a + (Number(it[f]) || 0), 0));
  const t = finalTotal({ cfg, det, ai: { sumPts: sum('points'), sumMax: sum('max_points'), rubricTotal: 0 }, aiMax, maxScore: s.max_score });
  const row = { ...s, next: t.total, sumMax: sum('max_points'), aiMax, cfgMax: cfg ? rawMaxScore(cfg) : null };
  // Các ý không cộng đúng thang phần AI (trùng câu, sót câu, hoặc bài tập đã đổi điểm sau khi chấm), hoặc phần TN/ĐS/TLN
  // vượt điểm cấu hình (vd ĐS1 + "ĐS câu 5–8" là 1 câu) → không tính lại chắc chắn được → chấm lại
  const over = cfg && [['TN', 'multiple_choice'], ['ĐS', 'true_false'], ['TLN', 'short_answer']].some(([g, k]) => (
    items.reduce((a, it) => a + (keyGroup(it.key) === g ? Number(it.max_points) || 0 : 0), 0) > partMax(cfg, k) + 0.01));
  if (over || Math.abs(row.sumMax - aiMax) > 0.01) suspect.push(row);
  else if (Math.abs(t.total - s.score) > 0.001) changed.push(row);
}
const print = (list, fn) => list.forEach((s) => {
  if (s.hw_id !== hwId) {
    hwId = s.hw_id;
    console.log(`\nBài tập #${s.hw_id} "${s.title}" — ${s.class_title || ''}: thang ${s.max_score}, các câu cấu hình cộng được ${s.cfgMax ?? '—'}${s.cfgMax != null && Math.abs(s.cfgMax - s.max_score) > 0.001 ? '  ⚠ KHÁC THANG' : ''}`);
  }
  console.log(`  #${s.id} ${s.full_name}: ${fn(s)}`);
});
console.log(`Đã xem ${checked} bài AI chấm theo cách cũ.`);
console.log(`\n── ${changed.length} bài có điểm lưu KHÁC điểm tính lại ──`);
print(changed, (s) => `đang lưu ${s.score} → tính lại ${s.next}`);
hwId = null;
console.log(`\n── ${suspect.length} bài có câu bị trùng / sót / lệch biểu điểm → nên bấm "Chấm lại" ──`);
print(suspect, (s) => `đang lưu ${s.score}; các ý cộng tối đa ${s.sumMax}, bài tập đặt ${s.aiMax}`);
