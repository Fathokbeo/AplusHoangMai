// HỢP ĐỒNG — phát hiện bài chép nhau (3 lớp). KHÔNG sửa file này khi cài đặt.
// Chạy: node scripts/test-copy-check.js   (DB SQLite trong bộ nhớ qua node:sqlite, không gọi AI thật)
//   Lớp 1: ảnh trùng (sha256 file, dHash từng trang).  Lớp 2: nội dung chép lại (student_work) + chỗ SAI trùng nhau,
//   đáp án khách quan sai trùng nhau.  Lớp 3: Gemini Flash xem ảnh 2 bài xác nhận (chỉ cặp bị nghi, không chắc chắn).
const assert = require('assert');
const { DatabaseSync } = require('node:sqlite');
const { createCanvas } = require('@napi-rs/canvas');
const cc = require('../src/services/copyCheck');

const out = [];
const ok = (name) => out.push(`  ✓ ${name}`);

// Ảnh giả: nền trắng + vài khối "chữ" theo seed
function pageJpeg(seed, { w = 900, h = 1200, quality = 85 } = {}) {
  const c = createCanvas(w, h); const g = c.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, w, h); g.fillStyle = '#123';
  let s = seed;
  const rnd = () => { s = (s * 9301 + 49297) % 233280; return s / 233280; };
  for (let i = 0; i < 40; i++) g.fillRect(rnd() * w * 0.8, rnd() * h * 0.9, 60 + rnd() * 300, 10 + rnd() * 25);
  return c.toBuffer('image/jpeg', quality);
}

const essay = (question, student_work, status = 'correct', errors = []) => ({ question, kind: 'essay', status, student_work, errors });
const LONG_A = 'Ta có f(x) = x^2 - 4x + 3. Xét f(x) = 0 ⇔ x = 1 hoặc x = 3. Lập bảng biến thiên: hàm nghịch biến trên (-∞; 2), đồng biến trên (2; +∞). Giá trị nhỏ nhất bằng -1 tại x = 2. Kết luận min f = -1.';
const LONG_B = 'Đặt t = sin x, điều kiện -1 ≤ t ≤ 1. Phương trình trở thành 2t^2 + t - 1 = 0 nên t = 1/2 hoặc t = -1. Với t = 1/2 thì x = π/6 + k2π hoặc x = 5π/6 + k2π. Với t = -1 thì x = -π/2 + k2π.';
const WRONG_STEP = 'V = π∫(1 - x^2)dx từ -1 đến 1 = π(x - x^3/3) = 4π/3 ⇒ a = 4, b = 3, S = 7';

(async () => {
  // ── Hàm thuần ────────────────────────────────────────────────────────────────────────────
  assert.strictEqual(cc.normalizeText('  X =  1 ;  Y=2 '), cc.normalizeText('x=1;y=2'), 'bỏ khoảng trắng, không phân biệt hoa thường');
  assert.strictEqual(cc.jaccard(cc.shingles('abcdef'), cc.shingles('abcdef')), 1);
  assert.ok(cc.jaccard(cc.shingles(LONG_A), cc.shingles(LONG_B)) < 0.2, 'hai lời giải khác nhau → độ giống thấp');
  assert.strictEqual(cc.hamming('0000000000000000', '000000000000000f'), 4);
  ok('normalizeText / shingles / jaccard / hamming');

  // dHash: cùng ảnh nén lại / đổi cỡ (như gửi qua Zalo) → gần trùng; ảnh khác → xa
  const h1 = await cc.dhashFromJpeg(pageJpeg(7));
  const h1b = await cc.dhashFromJpeg(pageJpeg(7, { w: 600, h: 800, quality: 40 }));
  const h2 = await cc.dhashFromJpeg(pageJpeg(99));
  assert.match(h1, /^[0-9a-f]{16}$/);
  assert.ok(cc.hamming(h1, h1b) <= cc.THRESHOLDS.pageHamming, `ảnh nén lại phải gần trùng (hamming=${cc.hamming(h1, h1b)})`);
  assert.ok(cc.hamming(h1, h2) > cc.THRESHOLDS.pageHamming + 4, `ảnh khác phải xa (hamming=${cc.hamming(h1, h2)})`);
  ok('dhashFromJpeg');

  // ── So sánh 2 dấu vân tay ───────────────────────────────────────────────────────────────
  const fp = (o) => cc.buildFingerprint(o);
  // Lớp 1a: cùng file (sha256)
  let r = cc.compareFingerprints(fp({ fileHashes: ['aaa'] }), fp({ fileHashes: ['aaa'] }));
  assert.ok(r.flag && r.layer === 'image' && r.certain && r.score === 1, JSON.stringify(r));
  // Lớp 1b: trang gần trùng (dHash)
  r = cc.compareFingerprints(fp({ fileHashes: ['a1'], pageHashes: [h1] }), fp({ fileHashes: ['b1'], pageHashes: [h1b] }));
  assert.ok(r.flag && r.layer === 'image' && r.score >= 0.9, JSON.stringify(r));
  assert.ok(r.reasons.length > 0 && r.reasons.every((x) => typeof x === 'string'));
  // Không trùng gì
  r = cc.compareFingerprints(fp({ fileHashes: ['a1'], pageHashes: [h1] }), fp({ fileHashes: ['b1'], pageHashes: [h2] }));
  assert.ok(!r.flag, JSON.stringify(r));
  ok('lớp 1: ảnh trùng');

  // Lớp 2: hai lời giải ĐÚNG, viết khác nhau → không nghi
  r = cc.compareFingerprints(
    fp({ items: [essay('Tự luận Câu 1', LONG_A), essay('Tự luận Câu 2', LONG_B)] }),
    fp({ items: [essay('Tự luận Câu 1', 'f(x) = (x-1)(x-3), đỉnh parabol tại x = 2, f(2) = -1 nên giá trị nhỏ nhất là -1.'), essay('Tự luận Câu 2', 'sin x = 1/2 hoặc sin x = -1, giải ra các họ nghiệm π/6, 5π/6, -π/2 cộng k2π.')] }),
  );
  assert.ok(!r.flag, JSON.stringify(r));
  // Lớp 2: SAI giống hệt nhau ở 2 câu → nghi chép
  const wrongItems = [
    essay('Tự luận Câu 23', WRONG_STEP, 'partial', ['thiếu bình phương']),
    essay('Tự luận Câu 24', 'f(2) = 4a^2 - 1/4 = 1/4 ⇒ a = 1/2 ⇒ giá trị lớn nhất a = 1/2', 'wrong', ['thay sai x = 2']),
    essay('Tự luận Câu 22', LONG_A),
  ];
  r = cc.compareFingerprints(fp({ items: wrongItems }), fp({ items: wrongItems.map((it) => ({ ...it, student_work: it.student_work.replace(/ /g, '  ') })) }));
  assert.ok(r.flag && r.layer === 'text' && !r.certain && r.score >= 0.8, JSON.stringify(r));
  assert.ok(r.reasons.some((x) => /Câu 23|Câu 24/.test(x)), 'lý do phải nêu câu sai trùng');
  ok('lớp 2: nội dung + chỗ sai trùng');

  // Lớp 2: khách quan — 5 câu trắc nghiệm cùng chọn SAI giống nhau → nghi; chỉ trùng câu đúng → không
  const mcKey = ['A', 'B', 'C', 'D', 'A', 'B', 'C', 'D'];
  const mcDetails = (ans) => ans.map((a, i) => ({ question: `Trắc nghiệm câu ${i + 1}`, status: a === mcKey[i] ? 'correct' : 'wrong' }));
  const copyAns = ['B', 'C', 'D', 'A', 'B', 'B', 'C', 'D']; // 5 câu đầu sai
  r = cc.compareFingerprints(
    fp({ details: mcDetails(copyAns), structuredAnswers: { multiple_choice: copyAns } }),
    fp({ details: mcDetails(copyAns), structuredAnswers: JSON.stringify({ multiple_choice: copyAns }) }),
  );
  assert.ok(r.flag && r.layer === 'objective', JSON.stringify(r));
  r = cc.compareFingerprints(
    fp({ details: mcDetails(mcKey), structuredAnswers: { multiple_choice: mcKey } }),
    fp({ details: mcDetails(mcKey), structuredAnswers: { multiple_choice: mcKey } }),
  );
  assert.ok(!r.flag, 'đúng hết giống nhau không phải chép: ' + JSON.stringify(r));
  ok('lớp 2: khách quan sai trùng');

  // ── DB: ghi dấu vân tay + so với các bài khác cùng bài tập ───────────────────────────────
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, full_name TEXT);
           CREATE TABLE submissions (id INTEGER PRIMARY KEY, homework_id INTEGER, student_id INTEGER);`);
  db.exec("INSERT INTO users VALUES (1,'Em An'),(2,'Em Bình'),(3,'Em Chi'),(4,'Em Dũng')");
  db.exec('INSERT INTO submissions VALUES (11,5,1),(12,5,2),(13,5,3),(14,6,4)');
  cc.ensureTables(db);
  let flags = cc.recordAndCompare(db, { submissionId: 11, homeworkId: 5, studentId: 1, fingerprint: fp({ fileHashes: ['x1'], items: wrongItems }) });
  assert.deepStrictEqual(flags, [], 'bài đầu tiên chưa có gì để so');
  flags = cc.recordAndCompare(db, { submissionId: 13, homeworkId: 5, studentId: 3, fingerprint: fp({ fileHashes: ['x3'], items: [essay('Tự luận Câu 22', LONG_B)] }) });
  assert.deepStrictEqual(flags, []);
  flags = cc.recordAndCompare(db, { submissionId: 12, homeworkId: 5, studentId: 2, fingerprint: fp({ fileHashes: ['x2'], items: wrongItems }) });
  assert.strictEqual(flags.length, 1, 'chỉ cặp An–Bình');
  assert.deepStrictEqual([flags[0].sub_a, flags[0].sub_b], [11, 12], 'sub_a < sub_b');
  // Bài khác bài tập (homework 6) không so
  flags = cc.recordAndCompare(db, { submissionId: 14, homeworkId: 6, studentId: 4, fingerprint: fp({ fileHashes: ['x1'], items: wrongItems }) });
  assert.deepStrictEqual(flags, []);
  // Danh sách cờ của bài tập: có tên 2 em, lý do, chưa có kết luận AI
  let list = cc.flagsForHomework(db, 5);
  assert.strictEqual(list.length, 1);
  assert.deepStrictEqual([list[0].name_a, list[0].name_b], ['Em An', 'Em Bình']);
  assert.ok(Array.isArray(list[0].reasons) && list[0].reasons.length > 0);
  assert.strictEqual(list[0].ai_verdict, null);
  // Chấm lại bài 12 → cờ cũ của bài 12 được tính lại (không nhân đôi)
  cc.recordAndCompare(db, { submissionId: 12, homeworkId: 5, studentId: 2, fingerprint: fp({ fileHashes: ['x2'], items: wrongItems }) });
  assert.strictEqual(cc.flagsForHomework(db, 5).length, 1, 'không nhân đôi khi chấm lại');
  // Giáo viên bấm "Không phải chép" → ẩn, chấm lại cũng KHÔNG hiện lại cặp đó
  cc.dismissFlag(db, list[0].id);
  assert.strictEqual(cc.flagsForHomework(db, 5).length, 0);
  flags = cc.recordAndCompare(db, { submissionId: 12, homeworkId: 5, studentId: 2, fingerprint: fp({ fileHashes: ['x2'], items: wrongItems }) });
  assert.strictEqual(flags.length, 0);
  assert.strictEqual(cc.flagsForHomework(db, 5).length, 0);
  // Cùng 1 học sinh không bao giờ tự so với mình
  cc.recordAndCompare(db, { submissionId: 15, homeworkId: 5, studentId: 3, fingerprint: fp({ fileHashes: ['x3'], items: [essay('Tự luận Câu 22', LONG_B)] }) });
  assert.ok(cc.flagsForHomework(db, 5).every((f) => f.student_a !== f.student_b));
  ok('recordAndCompare / flagsForHomework / dismissFlag');

  // ── Lớp 3: Gemini Flash xác nhận (hàm generateJson + ảnh xem trước được tiêm vào) ─────────
  db.exec('INSERT INTO submissions VALUES (21,7,1),(22,7,2)');
  flags = cc.recordAndCompare(db, { submissionId: 21, homeworkId: 7, studentId: 1, fingerprint: fp({ fileHashes: ['y1'], items: wrongItems }) });
  flags = cc.recordAndCompare(db, { submissionId: 22, homeworkId: 7, studentId: 2, fingerprint: fp({ fileHashes: ['y2'], items: wrongItems }) });
  assert.strictEqual(flags.length, 1);
  const seen = [];
  const res = await cc.verifyFlagWithAi(db, flags[0].id, {
    generateJson: async (models, parts) => {
      seen.push({ models, images: parts.filter((p) => p.inlineData).length });
      return { json: { copied: 'yes', note: 'Cùng sai bước thay cận ở câu 23' }, model: models[0] };
    },
    previewsFor: async (subId) => [pageJpeg(subId)],
  });
  assert.deepStrictEqual(res.verdict, 'yes');
  assert.strictEqual(seen.length, 1);
  assert.strictEqual(seen[0].images, 2, 'gửi ảnh của cả 2 bài');
  assert.ok(seen[0].models.length > 0 && JSON.stringify(seen[0].models) === JSON.stringify(['gemini-3-flash-preview']),
    'lớp 3 chỉ dùng Gemini Flash (không Lite, không Claude): ' + seen[0].models.join(','));
  list = cc.flagsForHomework(db, 7);
  assert.strictEqual(list[0].ai_verdict, 'yes');
  assert.ok(/câu 23/i.test(list[0].ai_note));
  // AI lỗi → cờ vẫn giữ, ai_verdict 'error' (không làm hỏng việc chấm)
  db.exec('INSERT INTO submissions VALUES (31,8,1),(32,8,2)');
  cc.recordAndCompare(db, { submissionId: 31, homeworkId: 8, studentId: 1, fingerprint: fp({ fileHashes: ['z1'], items: wrongItems }) });
  const f8 = cc.recordAndCompare(db, { submissionId: 32, homeworkId: 8, studentId: 2, fingerprint: fp({ fileHashes: ['z2'], items: wrongItems }) });
  const res8 = await cc.verifyFlagWithAi(db, f8[0].id, { generateJson: async () => { throw new Error('429'); }, previewsFor: async () => [pageJpeg(1)] });
  assert.strictEqual(res8.verdict, 'error');
  assert.strictEqual(cc.flagsForHomework(db, 8).length, 1);
  // Cặp chắc chắn (cùng file) → không cần gọi AI
  assert.strictEqual(cc.needsAiCheck({ certain: true }), false);
  assert.strictEqual(cc.needsAiCheck({ certain: false }), true);
  ok('lớp 3: verifyFlagWithAi');

  console.log(out.join('\n'));
  console.log('phát hiện chép bài: tất cả test ĐẠT');
})().catch((e) => { console.error(e); process.exit(1); });
