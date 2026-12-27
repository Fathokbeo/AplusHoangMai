// Chấm điểm tự động (deterministic) cho các phần khách quan: trắc nghiệm, đúng/sai, trả lời ngắn.
// Phần tự luận do AI chấm (xem aiGrading.js). Tệp này KHÔNG gọi AI.
const { parsePartsConfig, partEnabled, keyIsSet, parseHsaConfig, hsaKeyIsSet } = require('./homeworkParts');

// Cách chia điểm phần Đúng/Sai theo số ý đúng (TỈ LỆ trên điểm câu):
//   'thpt' (chuẩn THPT): 0,1,2,3,4 ý → 0, 0.1, 0.25, 0.5, 1.0
//   'even' (chia đều):   mỗi ý đúng = 25% điểm câu → 0, 0.25, 0.5, 0.75, 1.0
const TF_LADDER = [0, 0.1, 0.25, 0.5, 1.0];
const TF_LADDER_EVEN = [0, 0.25, 0.5, 0.75, 1.0];
// Mảng tỉ lệ điểm Đúng/Sai theo cách chia điểm giáo viên chọn (mặc định 'thpt').
function tfLadder(cfg) {
  const mode = cfg && cfg.true_false && cfg.true_false.tfMode;
  return mode === 'even' ? TF_LADDER_EVEN : TF_LADDER;
}
const DEFAULT_POINTS = { multiple_choice: 0.25, true_false: 1, short_answer: 0.5 };
const DEFAULT_ESSAY_POINTS = 3;

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

// Mảng điểm của 1 phần objective, khớp số câu; thiếu/không hợp lệ → điểm mặc định của phần.
function partPoints(cfg, key) {
  const p = cfg[key] || {};
  const n = Array.isArray(p.answers) ? p.answers.length : (parseInt(p.count) || 0);
  const pts = Array.isArray(p.points) ? p.points : [];
  const def = DEFAULT_POINTS[key] ?? 0;
  const out = [];
  for (let i = 0; i < n; i++) out.push(typeof pts[i] === 'number' && pts[i] >= 0 ? pts[i] : def);
  return out;
}

function essayPoints(cfg) {
  if (!partEnabled(cfg, 'essay')) return 0;
  const v = Number(cfg.essay.points);
  return isFinite(v) && v >= 0 ? v : DEFAULT_ESSAY_POINTS;
}

// Tổng điểm tối đa của 1 phần
function partMax(cfg, key) {
  if (key === 'essay') return essayPoints(cfg);
  if (!partEnabled(cfg, key)) return 0;
  return round2(partPoints(cfg, key).reduce((a, b) => a + b, 0));
}

// Tổng điểm tối đa của cả bài (= thang điểm)
function computeMaxScore(raw) {
  const cfg = parsePartsConfig(raw);
  if (!cfg) return null;
  let total = 0;
  ['multiple_choice', 'true_false', 'short_answer', 'essay'].forEach((k) => { total += partMax(cfg, k); });
  return round2(total);
}

// ── Khớp đáp án trả lời ngắn (linh hoạt) ────────────────────────────────
// Chuẩn hóa: bỏ khoảng trắng, hạ chữ thường, đổi dấu phẩy thập phân thành chấm.
function normSA(s) {
  return String(s == null ? '' : s).trim().toLowerCase().replace(/\s+/g, '').replace(/,/g, '.');
}
// Quy về số nếu có thể (kể cả phân số a/b) để so sánh tương đương: "1/2"="0.5", "2"="2.0".
function saNumeric(s) {
  const t = normSA(s);
  if (/^[-+]?\d+(\.\d+)?$/.test(t)) return parseFloat(t);
  const m = t.match(/^([-+]?\d+(?:\.\d+)?)\/([-+]?\d+(?:\.\d+)?)$/);
  if (m) { const d = parseFloat(m[2]); if (d !== 0) return parseFloat(m[1]) / d; }
  return null;
}
function saMatch(stud, key) {
  const ks = normSA(key);
  if (ks === '') return false; // không có đáp án thì không tự chấm đúng
  if (normSA(stud) === ks) return true;
  const a = saNumeric(stud), b = saNumeric(key);
  if (a !== null && b !== null) return Math.abs(a - b) < 1e-9;
  return false;
}

const up1 = (v) => String(v == null ? '' : v).trim().toUpperCase().charAt(0);

// Một phần objective có dữ liệu học sinh điền hay không
function partAnswered(arr, kind) {
  if (!Array.isArray(arr)) return false;
  if (kind === 'true_false') return arr.some((r) => Array.isArray(r) && r.some((v) => v));
  return arr.some((v) => String(v == null ? '' : v).trim() !== '');
}

// Chấm các phần objective dựa trên đáp án (key) + bài làm có cấu trúc của học sinh.
// Trả về: { score, details[], gradedParts{set}, pendingAi[] (phần bật nhưng HS chưa điền) }
// Detail báo "chưa có đáp án" (câu để trống mà cũng không đọc được từ file đáp án).
function unresolvedDetail(label, i) {
  return { question: `${label} câu ${i + 1}`, status: 'partial', comment: 'Chưa có đáp án để chấm — cần giáo viên kiểm tra' };
}

// Số câu của một phần đã có đáp án (key) sẵn
function setKeyCount(key, arr) {
  return (Array.isArray(arr) ? arr : []).filter((v) => keyIsSet(key, v)).length;
}

function scoreStructured(rawCfg, rawAns) {
  const cfg = parsePartsConfig(rawCfg);
  // pendingAi: HS không điền giao diện (AI dò ảnh). aiKeyless: HS có điền nhưng cả phần CHƯA có đáp án (AI đọc file đáp án + đáp án HS điền).
  // partStats: thống kê đúng/sai từng câu mỗi phần (để tạo nhận xét khái quát KHÔNG dùng AI, xem composeAutoFeedback).
  // partScore: điểm thô máy chấm được của từng phần khách quan (ghi lên ảnh bài chấm: "TN: 2,5 + ...").
  const result = { score: 0, details: [], gradedParts: {}, pendingAi: [], aiKeyless: [], unresolved: [], partStats: {}, partScore: {} };
  if (!cfg) return result;

  let ans = rawAns;
  if (typeof ans === 'string') { try { ans = JSON.parse(ans); } catch { ans = null; } }
  ans = ans && typeof ans === 'object' ? ans : {};

  // Trắc nghiệm
  if (partEnabled(cfg, 'multiple_choice')) {
    const key = cfg.multiple_choice.answers || [];
    const pts = partPoints(cfg, 'multiple_choice');
    const stud = ans.multiple_choice;
    if (!partAnswered(stud, 'multiple_choice')) { result.pendingAi.push('multiple_choice'); }
    else if (setKeyCount('multiple_choice', key) === 0) { result.aiKeyless.push('multiple_choice'); }
    else {
      result.gradedParts.multiple_choice = true;
      const stat = { total: 0, correct: 0, wrongIdx: [] };
      key.forEach((k, i) => {
        if (!keyIsSet('multiple_choice', k)) { result.unresolved.push(['multiple_choice', i]); result.details.push(unresolvedDetail('Trắc nghiệm', i)); return; }
        stat.total++;
        const got = up1(stud[i]);
        const ok = got !== '' && got === up1(k);
        if (ok) { result.score += pts[i]; result.partScore.multiple_choice = (result.partScore.multiple_choice || 0) + pts[i]; stat.correct++; } else { stat.wrongIdx.push(i); }
        result.details.push({
          question: `Trắc nghiệm câu ${i + 1}`,
          status: ok ? 'correct' : 'wrong',
          comment: ok ? `Đúng (+${round2(pts[i])}đ)` : `Chọn ${up1(stud[i]) || '—'}, đáp án đúng ${String(k).toUpperCase()}`,
        });
      });
      result.partStats.multiple_choice = stat;
    }
  }

  // Đúng / Sai
  if (partEnabled(cfg, 'true_false')) {
    const key = cfg.true_false.answers || [];
    const pts = partPoints(cfg, 'true_false');
    const stud = ans.true_false;
    if (!partAnswered(stud, 'true_false')) { result.pendingAi.push('true_false'); }
    else if (setKeyCount('true_false', key) === 0) { result.aiKeyless.push('true_false'); }
    else {
      result.gradedParts.true_false = true;
      const ladder = tfLadder(cfg);
      // wrongSub: tổng số Ý (a,b,c,d) sai TRÊN CẢ PHẦN — dùng để quyết định có nhắc "Đúng/Sai" trong
      // nhận xét khái quát hay không (xem composeAutoFeedback), khác wrongIdx (đếm theo CÂU).
      const stat = { total: 0, correct: 0, wrongIdx: [], wrongSub: 0 };
      key.forEach((krow, i) => {
        if (!keyIsSet('true_false', krow)) { result.unresolved.push(['true_false', i]); result.details.push(unresolvedDetail('Đúng/Sai', i)); return; }
        stat.total++;
        const srow = Array.isArray(stud[i]) ? stud[i] : [];
        const k = Array.isArray(krow) ? krow : [];
        let correct = 0;
        const subTxt = [];
        for (let j = 0; j < 4; j++) {
          const kk = up1(k[j]);
          const sv = up1(srow[j]);
          const ok = sv !== '' && sv === kk;
          if (ok) correct++;
          subTxt.push(`${'abcd'[j]}:${sv === 'T' ? 'Đ' : sv === 'F' ? 'S' : '—'}${ok ? '✓' : '✗'}`);
        }
        const earned = round2((pts[i] || 0) * ladder[correct]);
        result.score += earned;
        result.partScore.true_false = (result.partScore.true_false || 0) + earned;
        stat.wrongSub += 4 - correct;
        if (correct === 4) stat.correct++; else stat.wrongIdx.push(i);
        const status = correct === 4 ? 'correct' : correct === 0 ? 'wrong' : 'partial';
        result.details.push({
          question: `Đúng/Sai câu ${i + 1}`,
          status,
          comment: `Đúng ${correct}/4 ý (+${earned}đ) — ${subTxt.join(' ')}`,
        });
      });
      result.partStats.true_false = stat;
    }
  }

  // Trả lời ngắn
  if (partEnabled(cfg, 'short_answer')) {
    const key = cfg.short_answer.answers || [];
    const pts = partPoints(cfg, 'short_answer');
    const stud = ans.short_answer;
    if (!partAnswered(stud, 'short_answer')) { result.pendingAi.push('short_answer'); }
    else if (setKeyCount('short_answer', key) === 0) { result.aiKeyless.push('short_answer'); }
    else {
      result.gradedParts.short_answer = true;
      const stat = { total: 0, correct: 0, wrongIdx: [] };
      key.forEach((k, i) => {
        if (!keyIsSet('short_answer', k)) { result.unresolved.push(['short_answer', i]); result.details.push(unresolvedDetail('Trả lời ngắn', i)); return; }
        stat.total++;
        const got = stud[i];
        const ok = saMatch(got, k);
        if (ok) { result.score += pts[i]; result.partScore.short_answer = (result.partScore.short_answer || 0) + pts[i]; stat.correct++; } else { stat.wrongIdx.push(i); }
        result.details.push({
          question: `Trả lời ngắn câu ${i + 1}`,
          status: ok ? 'correct' : 'wrong',
          comment: ok ? `Đúng (+${round2(pts[i])}đ)` : `Trả lời "${String(got == null ? '' : got).trim() || '—'}", đáp án "${k}"`,
        });
      });
      result.partStats.short_answer = stat;
    }
  }

  result.score = round2(result.score);
  return result;
}

// Chấm bài kiểu HSA: mỗi câu tự chọn Trắc nghiệm hoặc Trả lời ngắn, luôn 1 điểm/câu, cộng dồn thành
// điểm cuối (KHÔNG quy đổi thang 10). Câu chưa có đáp án (giáo viên chưa nhập) → 'partial', không cộng
// điểm, cần giáo viên kiểm tra (không có đường AI đọc file đáp án như THPT).
function scoreHsa(rawCfg, rawAns) {
  const cfg = parseHsaConfig(rawCfg);
  const result = { score: 0, details: [] };
  if (!cfg) return result;

  let ans = rawAns;
  if (typeof ans === 'string') { try { ans = JSON.parse(ans); } catch { ans = null; } }
  const list = ans && Array.isArray(ans.hsa) ? ans.hsa : [];

  cfg.questions.forEach((q, i) => {
    const kindTxt = q.kind === 'multiple_choice' ? 'TN' : 'TLN';
    if (!hsaKeyIsSet(q)) {
      result.details.push({ question: `Câu ${i + 1} (${kindTxt})`, status: 'partial', comment: 'Chưa có đáp án để chấm — cần giáo viên kiểm tra' });
      return;
    }
    const got = list[i];
    const ok = q.kind === 'multiple_choice' ? (up1(got) !== '' && up1(got) === up1(q.answer)) : saMatch(got, q.answer);
    if (ok) result.score += 1;
    result.details.push({
      question: `Câu ${i + 1} (${kindTxt})`,
      status: ok ? 'correct' : 'wrong',
      comment: ok ? 'Đúng (+1đ)' : (q.kind === 'multiple_choice'
        ? `Chọn ${up1(got) || '—'}, đáp án đúng ${String(q.answer).toUpperCase()}`
        : `Trả lời "${String(got == null ? '' : got).trim() || '—'}", đáp án "${q.answer}"`),
    });
  });

  result.score = round2(result.score);
  return result;
}

// Tổng điểm THÔ (sum tất cả các câu + tự luận) của một cfg đã parse.
function rawMaxScore(cfg) {
  if (!cfg) return 0;
  return round2(['multiple_choice', 'true_false', 'short_answer', 'essay'].reduce((s, k) => s + partMax(cfg, k), 0));
}

// Quy đổi điểm thô về thang giáo viên chọn: final = rawEarned / rawMax × scale.
function scaleToTarget(rawEarned, rawMax, scale) {
  const s = Number(scale);
  if (!isFinite(s) || s <= 0 || !(rawMax > 0)) return round2(rawEarned);
  return round2((Number(rawEarned) || 0) * s / rawMax);
}

// Bước làm tròn khi phải QUY ĐỔI thang điểm (mặc định 0,25 như giáo viên chấm tay)
const scoreStep = () => (Number(process.env.SCORE_STEP) > 0 ? Number(process.env.SCORE_STEP) : 0.25);
const roundStep = (n) => round2(Math.round(n / scoreStep() + 1e-9) * scoreStep());

// ĐIỂM CẢ BÀI — nơi DUY NHẤT tính điểm chốt (lưu DB, vẽ lên ảnh, nhãn Lần 1 / Lần 2 / Chốt đều lấy từ đây).
//  ai: { sumPts, sumMax, rubricTotal } của phần AI chấm (null = bài chỉ có máy chấm), aiMax: thang phần AI theo cấu hình.
//  - Điểm tối đa các câu cộng lại ĐÚNG bằng thang bài → điểm = tổng các câu, không quy đổi, không làm tròn.
//  - Khác thang → quy đổi MỘT lần rồi làm tròn theo bước 0,25 (trước đây quy đổi + làm tròn 2 lần → 7,25 thành 7,84).
//  - Bài chỉ máy chấm: giữ cách tính cũ (2 số lẻ).
// Trả { total, raw, rawMax, converted }: raw/rawMax = tổng điểm / tổng tối đa của các câu đang hiển thị.
function finalTotal({ cfg, det, ai, aiMax, maxScore }) {
  const scale = Number(maxScore) > 0 ? Number(maxScore) : null;
  const clamp = (n) => (scale ? Math.max(0, Math.min(scale, n)) : Math.max(0, n));
  const detScore = (det && det.score) || 0;
  const cfgMax = cfg ? rawMaxScore(cfg) : 0;
  if (!ai) {
    const total = clamp(cfg ? scaleToTarget(detScore, cfgMax, maxScore) : detScore);
    return { total, raw: round2(detScore), rawMax: cfgMax || scale, converted: !!(cfg && scale && Math.abs(cfgMax - scale) > 0.001) };
  }
  const autoMax = cfg ? round2(['multiple_choice', 'true_false', 'short_answer'].reduce((s, k) => s + (det && det.gradedParts && det.gradedParts[k] ? partMax(cfg, k) : 0), 0)) : 0;
  const part = Number(aiMax) > 0 ? Number(aiMax) : (scale || ai.sumMax);
  const raw = round2(detScore + ai.sumPts);
  const near = (a, b) => Math.abs(a - b) < 0.01;
  // Phần không ai chấm được (chưa nộp tự luận, chưa có đáp án...) vẫn tính vào thang, điểm 0
  const uncovered = cfg ? Math.max(0, round2(cfgMax - autoMax - part)) : 0;
  if (scale && uncovered < 0.01 && near(autoMax + ai.sumMax, scale)) return { total: clamp(raw), raw, rawMax: scale, converted: false };
  // AI bỏ sót ý → ý thiếu tính 0 (mẫu số theo tổng biểu điểm), không phóng điểm lên
  const denom = near(ai.sumMax, part) ? ai.sumMax : Math.max(ai.sumMax, ai.rubricTotal || part);
  const aiRaw = denom > 0 ? (ai.sumPts * part) / denom : ai.sumPts;
  const whole = cfg ? cfgMax : part;
  const same = near(denom, part) && (!scale || near(whole, scale));
  const exact = scale && whole > 0 ? ((detScore + aiRaw) * scale) / whole : detScore + aiRaw;
  return { total: clamp(same ? raw : roundStep(exact)), raw, rawMax: round2(autoMax + uncovered + denom), converted: !same };
}

const PART_LABEL_TXT = { multiple_choice: 'Trắc nghiệm', true_false: 'Đúng/Sai', short_answer: 'Trả lời ngắn' };

// ── Giáo viên SỬA đáp án → tự cập nhật điểm bài đã chấm (KHÔNG gọi AI) ─────────────────────────
// Hàm thuần: so cfg cũ/mới, chỉ tính lại các câu ĐỔI đáp án (cũ và mới đều đã có key) thuộc phần máy chấm
// (HS điền giao diện). Cấu trúc bài đổi (số câu, điểm câu, bật/tắt phần, tự luận, cách chia Đ/S) → null.
// Trả null nếu không có gì cần đổi, ngược lại { score, details, changed }.
const OBJ_KEYS = ['multiple_choice', 'true_false', 'short_answer'];
function normKey(kind, v) {
  if (kind === 'multiple_choice') return up1(v);
  if (kind === 'true_false') return (Array.isArray(v) ? v.slice(0, 4) : []).map(up1).join('');
  return normSA(v);
}
function partCount(cfg, key) {
  const p = cfg[key] || {};
  return { n: Array.isArray(p.answers) ? p.answers.length : 0, count: parseInt(p.count) || 0 };
}
function rescoreForKeyChange({ oldCfg, newCfg, structuredAnswers, score, gradingDetails, maxScore, byAi = false } = {}) {
  const oc = parsePartsConfig(oldCfg);
  const nc = parsePartsConfig(newCfg);
  if (!oc || !nc) return null;

  // Cấu trúc phải giữ nguyên
  for (const k of OBJ_KEYS) {
    const oe = partEnabled(oc, k), ne = partEnabled(nc, k);
    if (oe !== ne) return null;
    if (!oe) continue;
    const a = partCount(oc, k), b = partCount(nc, k);
    if (a.n !== b.n || a.count !== b.count) return null;
    const pa = partPoints(oc, k), pb = partPoints(nc, k);
    if (pa.length !== pb.length || pa.some((v, i) => v !== pb[i])) return null;
  }
  if (partEnabled(oc, 'essay') !== partEnabled(nc, 'essay') || essayPoints(oc) !== essayPoints(nc)) return null;
  if (partEnabled(oc, 'true_false') && tfLadder(oc) !== tfLadder(nc)) return null;

  // Câu đổi đáp án
  let changedQs = [];
  OBJ_KEYS.forEach((k) => {
    if (!partEnabled(oc, k)) return;
    const oa = oc[k].answers || [], na = nc[k].answers || [];
    oa.forEach((ov, i) => {
      const nv = na[i];
      if (keyIsSet(k, ov) && keyIsSet(k, nv) && normKey(k, ov) !== normKey(k, nv)) changedQs.push([k, i]);
    });
  });
  if (!changedQs.length) return null;

  const cmp = JSON.parse(JSON.stringify(oc));
  changedQs.forEach(([k, i]) => {
    const nv = nc[k].answers[i];
    cmp[k].answers[i] = Array.isArray(nv) ? nv.slice() : nv;
  });
  const oldDet = scoreStructured(oc, structuredAnswers);
  const newDet = scoreStructured(cmp, structuredAnswers);
  changedQs = changedQs.filter(([k]) => oldDet.gradedParts[k] && newDet.gradedParts[k]);
  if (!changedQs.length) return null;
  // Phần không được máy chấm không cộng điểm ở cả 2 lần chấm → chênh lệch chỉ đến từ các câu đổi còn lại
  const deltaRaw = round2(newDet.score - oldDet.score);

  const ms = Number(maxScore);
  const hi = isFinite(ms) && ms > 0 ? ms : Infinity;
  let next = (Number(score) || 0) + scaleToTarget(deltaRaw, rawMaxScore(oc), maxScore);
  // Bài có AI chấm mà phải quy đổi thang → vẫn giữ bước tròn như lúc chấm (xem finalTotal)
  if (byAi && Math.abs(rawMaxScore(oc) - ms) > 0.001) next = roundStep(next);
  next = round2(Math.max(0, Math.min(hi, next)));

  let details = gradingDetails;
  if (typeof details === 'string') { try { details = JSON.parse(details); } catch { details = null; } }
  details = Array.isArray(details) ? details.slice() : [];
  const changed = [];
  changedQs.forEach(([k, i]) => {
    const label = `${PART_LABEL_TXT[k]} câu ${i + 1}`;
    changed.push(label);
    const row = newDet.details.find((d) => d.question === label);
    if (!row) return;
    details = details.map((d) => (d && d.question === label ? { ...row } : d));
  });
  return { score: next, details, changed };
}

// Nhận xét khái quát cho phần khách quan (trắc nghiệm/đúng-sai/trả lời ngắn) — KHÔNG dùng AI ở đây,
// chọn theo MẪU + thang điểm (quy đổi thang 10), theo đúng yêu cầu giáo viên:
//   >=9đ: khen, không liệt kê lỗi.
//   >=8đ / >=7đ: khen có điều kiện — liệt kê phần còn sai (nếu đạt ngưỡng) + nhắc chủ đề bài.
//   >=5đ: nhắc chung cả 3 phần + luyện tập thêm.
//   <5đ: nhắc học lại + luyện tập thêm.
// Ngưỡng liệt kê 1 phần vào câu nhận xét: Trắc nghiệm sai ≥2 câu; Đúng/Sai sai ≥2 Ý (không phải câu);
// Trả lời ngắn sai ≥1 câu.
// pct10: điểm quy đổi thang 10 — bài KHÔNG có tự luận: điểm phần khách quan; bài CÓ tự luận: điểm cả bài.
// partStats: xem scoreStructured. topic: rubric.overview do AI soạn sẵn ĐÚNG 1 LẦN khi tạo/cập nhật
// đáp án (xem aiGrading.generateFeedbackRubric + routes/homework.js) — có thể null nếu chưa có/lỗi.
// opts.essayNote: câu ngắn về phần Tự luận (xem essayIssueNote) — chỉ ghép vào khi điểm < 9.
// opts.hasObjective (mặc định true): bài có phần khách quan (để câu mức 5–7đ nhắc "Trắc nghiệm, ...").
function composeAutoFeedback(pct10, partStats, topic, opts = {}) {
  const topicTxt = topic || 'các dạng bài trong bài tập này';
  const hasObjective = opts.hasObjective !== false;
  const mc = partStats && partStats.multiple_choice;
  const tf = partStats && partStats.true_false;
  const sa = partStats && partStats.short_answer;
  const wrongParts = [];
  if (mc && mc.wrongIdx.length >= 2) wrongParts.push(PART_LABEL_TXT.multiple_choice);
  if (tf && (tf.wrongSub || 0) >= 2) wrongParts.push(PART_LABEL_TXT.true_false);
  if (sa && sa.wrongIdx.length >= 1) wrongParts.push(PART_LABEL_TXT.short_answer);

  if (pct10 >= 9) return 'Con làm bài tốt, cố gắng phát huy.';
  const essayNote = opts.essayNote || '';
  // Các ý còn hạn chế, nối bằng dấu phẩy: "còn sai phần Trả lời ngắn, Phần Tự luận còn trình bày thiếu câu 1"
  const issues = [];
  if (wrongParts.length) issues.push(`còn sai phần ${wrongParts.join(', ')}`);
  if (essayNote) issues.push(essayNote);
  if (pct10 >= 8) {
    return issues.length
      ? `Con làm bài khá tốt tuy nhiên ${issues.join(', ')} và cẩn thận hơn khi làm các dạng bài về ${topicTxt}.`
      : 'Con làm bài khá tốt, cố gắng phát huy hơn nữa.';
  }
  if (pct10 >= 7) {
    return issues.length
      ? `Con làm bài khá ổn tuy nhiên ${issues.join(', ')} và cẩn thận hơn khi làm các dạng bài về ${topicTxt}.`
      : 'Con làm bài khá ổn, cố gắng phát huy hơn nữa.';
  }
  if (pct10 >= 5) {
    const mid = [hasObjective ? 'cần cẩn thận hơn khi làm Trắc nghiệm, Đúng/Sai, Trả lời ngắn' : '', essayNote].filter(Boolean).join(', ');
    return `Con đã nắm được kiến thức tuy nhiên còn nhiều sai sót${mid ? `, ${mid}` : ''} và luyện tập thêm các bài tập về ${topicTxt}.`;
  }
  return `Con còn sai sót nhiều khi làm bài tập${essayNote ? `, ${essayNote}` : ''}, cần chú ý học lại và luyện tập thêm các bài toán về ${topicTxt}.`;
}

// ── Nhận xét NGẮN cho phần Tự luận (thay cho đoạn nhận xét dài của AI) ─────────────────────────
// Dựa vào kết quả AI chấm TỪNG CÂU tự luận (status + lời giải thích):
//   - đúng hết → '' (không nhận xét)
//   - bỏ trống/không làm          → "không làm câu …"
//   - đúng một phần, thiếu bước/hình/lời giải → "trình bày thiếu câu …"
//   - làm sai (tính sai, nhầm…)   → "cần cẩn thận hơn câu …"
// Kết quả dạng: "Phần Tự luận còn trình bày thiếu câu 1, cần cẩn thận hơn câu 2, không làm câu 3".
const ESSAY_NOT_DONE_RE = /không làm|chưa làm|bỏ trống|để trống|bỏ qua|không có (bài|lời giải)|không thấy (bài|lời giải)/i;
const ESSAY_MISSING_RE = /thiếu|chưa đầy đủ|chưa đủ|sơ sài|chỉ ghi đáp số|không trình bày|chưa trình bày|không có hình|không vẽ hình/i;
const ESSAY_WRONG_RE = /sai|nhầm|không đúng|không chính xác/i;
const OBJECTIVE_Q_RE = /^\s*(tn\b|trắc nghiệm|đúng\s*[-/]\s*sai|đ\/s|tln\b|trả lời ngắn)/i;

// "Tự luận câu 4.2c" / "Câu 2 (Tự luận)" → "4.2c" / "2"
function essayQuestionLabel(q) {
  const s = String(q || '');
  const m = s.match(/câu\s*([0-9]+[a-zđ]?(?:\s*[.,]\s*[0-9a-z]+)*)/i);
  if (m) return m[1].replace(/\s+/g, '');
  return s.replace(/tự\s*luận/i, '').replace(/[():\-–]/g, ' ').trim() || s;
}

// Lọc các câu tự luận trong danh sách chi tiết AI trả về (bỏ các câu khách quan AI chấm hộ, nếu có)
function essayDetailsOf(aiDetails) {
  return (aiDetails || []).filter((d) => d && !OBJECTIVE_Q_RE.test(String(d.question || '')));
}

function essayIssueNote(essayDetails) {
  const missing = [];
  const careless = [];
  const notDone = [];
  const add = (arr, v) => { if (!arr.includes(v)) arr.push(v); };
  (essayDetails || []).forEach((d) => {
    if (!d || d.status === 'correct') return;
    const label = essayQuestionLabel(d.question);
    const c = String(d.comment || '');
    if (ESSAY_NOT_DONE_RE.test(c)) add(notDone, label);
    else if (d.status === 'partial' && (ESSAY_MISSING_RE.test(c) || !ESSAY_WRONG_RE.test(c))) add(missing, label);
    else add(careless, label);
  });
  const parts = [];
  if (missing.length) parts.push(`trình bày thiếu câu ${missing.join(', ')}`);
  if (careless.length) parts.push(`cần cẩn thận hơn câu ${careless.join(', ')}`);
  if (notDone.length) parts.push(`không làm câu ${notDone.join(', ')}`);
  return parts.length ? `Phần Tự luận còn ${parts.join(', ')}` : '';
}

// ── Nhận xét CHI TIẾT mà NGẮN cho bài CÓ tự luận (phụ huynh / giáo viên đọc qua là hiểu) ─────────
// Ví dụ: "Con làm bài khá tốt. Tự luận: tính toán sai câu 6b, 8d; lập luận chưa chặt chẽ câu 5abc;
//         chưa làm câu 7. Trắc nghiệm sai câu 3, 7. Con cần cẩn thận khi tính toán và trình bày lời giải
//         chặt chẽ hơn khi làm các bài về <chủ đề>."
const ERR_PHRASE = {
  TT: 'tính toán sai',
  TB: 'lập luận, trình bày chưa chặt chẽ',
  DD: 'đọc đề chưa kĩ',
  KT: 'nhầm kiến thức',
  KL: 'thiếu hoặc sai kết luận',
};
const ERR_ADVICE = {
  TT: 'cẩn thận khi tính toán, thử lại kết quả',
  TB: 'trình bày lời giải đủ bước, chặt chẽ hơn',
  DD: 'đọc kĩ yêu cầu đề',
  KT: 'ôn lại kiến thức, công thức',
  KL: 'ghi đủ điều kiện và kết luận',
};
const ERR_ORDER = ['TT', 'TB', 'DD', 'KT', 'KL'];

// Nhãn ý: ưu tiên label AI trả về ("5a"), không có thì rút từ tên câu ("Tự luận câu 5a" → "5a")
function itemLabel(d) {
  const l = String(d.label || '').replace(/^\s*(câu|bài)\s*/i, '').trim();
  return l || essayQuestionLabel(d.question);
}

// Gộp nhãn cùng câu: ["5a","5b","5c","6b"] → "5abc, 6b"; nhãn khác dạng giữ nguyên
function compressLabels(labels) {
  const uniq = [...new Set(labels.filter(Boolean))];
  const groups = new Map();
  const order = [];
  uniq.forEach((l) => {
    const m = l.match(/^(.*?\d)\s*([a-zđ])$/i);
    const key = m ? m[1] : `\u0000${l}`;
    if (!groups.has(key)) { groups.set(key, []); order.push(key); }
    groups.get(key).push(m ? m[2].toLowerCase() : l);
  });
  return order.map((k) => (k.startsWith('\u0000') ? groups.get(k)[0] : k + groups.get(k).sort().join(''))).join(', ');
}

// Phân loại lỗi các ý tự luận chưa đạt: { TT: ['6b'], TB: ['5a',...], notDone: ['7'] }
function essayErrorGroups(essayDetails) {
  const groups = { notDone: [] };
  ERR_ORDER.forEach((k) => { groups[k] = []; });
  (essayDetails || []).forEach((d) => {
    if (!d || d.status === 'correct') return;
    const label = itemLabel(d);
    const c = String(d.comment || '');
    if (ESSAY_NOT_DONE_RE.test(c) && !(Array.isArray(d.error_types) && d.error_types.length)) { groups.notDone.push(label); return; }
    let types = Array.isArray(d.error_types) ? d.error_types.filter((t) => ERR_ORDER.includes(t)) : [];
    if (!types.length) {
      // Bài chấm trước đây (chưa có error_types) → đoán theo lời giải thích
      if (/tính|sai dấu|nhầm dấu|kết quả sai|đáp số sai|biến đổi sai/i.test(c)) types = ['TT'];
      else if (/đọc đề|hiểu sai đề|sót/i.test(c)) types = ['DD'];
      else if (/kiến thức|công thức|định lý|định lí|tính chất|phương pháp/i.test(c)) types = ['KT'];
      else if (/kết luận|kí hiệu|ký hiệu|đơn vị/i.test(c)) types = ['KL'];
      else types = ['TB'];
    }
    types.forEach((t) => groups[t].push(label));
  });
  return groups;
}

function composeEssayFeedback(pct10, partStats, topic, essayDetails, opts = {}) {
  const groups = opts.essayNotSubmitted ? null : essayErrorGroups(essayDetails);
  const essayParts = [];
  if (opts.essayNotSubmitted) essayParts.push('chưa nộp bài làm');
  else {
    ERR_ORDER.forEach((k) => { if (groups[k].length) essayParts.push(`${ERR_PHRASE[k]} câu ${compressLabels(groups[k])}`); });
    if (groups.notDone.length) essayParts.push(`chưa làm câu ${compressLabels(groups.notDone)}`);
  }
  // Phần khách quan: nêu số câu sai (máy chấm) — câu AI chấm hộ không có số thứ tự thì nói chung
  const objParts = [];
  Object.entries(PART_LABEL_TXT).forEach(([k, name]) => {
    const st = partStats && partStats[k];
    if (!st || !st.wrongIdx || !st.wrongIdx.length) return;
    const idx = st.wrongIdx.filter((i) => i >= 0).map((i) => i + 1);
    objParts.push(idx.length ? `${name} sai câu ${idx.join(', ')}` : `${name} còn câu sai`);
  });

  const opener = pct10 >= 9 ? 'Con làm bài tốt.'
    : pct10 >= 8 ? 'Con làm bài khá tốt.'
    : pct10 >= 7 ? 'Con làm bài khá ổn.'
    : pct10 >= 5 ? 'Con đã nắm được kiến thức nhưng còn nhiều sai sót.'
    : 'Con còn sai sót nhiều, cần học lại kiến thức.';
  if (!essayParts.length && !objParts.length) return 'Con làm bài tốt, trình bày đầy đủ, cố gắng phát huy.';

  const sentences = [opener];
  if (essayParts.length) sentences.push(`Tự luận: ${essayParts.join('; ')}.`);
  if (objParts.length) sentences.push(`${objParts.join('; ')}.`);
  // Lời khuyên: theo 2 loại lỗi nhiều nhất (nếu có), kèm chủ đề bài
  const top = groups ? ERR_ORDER.filter((k) => groups[k].length).sort((a, b) => groups[b].length - groups[a].length).slice(0, 2) : [];
  const topicTxt = topic ? ` khi làm các bài về ${topic}` : '';
  if (top.length) sentences.push(`Con cần ${top.map((k) => ERR_ADVICE[k]).join(' và ')}${topicTxt}.`);
  else if (groups && groups.notDone.length) sentences.push(`Con cần hoàn thành đủ các câu${topicTxt}.`);
  else if (objParts.length) sentences.push(`Con cần cẩn thận hơn${topicTxt}.`);
  return sentences.join(' ');
}

module.exports = {
  composeEssayFeedback,
  compressLabels,
  essayErrorGroups,
  TF_LADDER,
  TF_LADDER_EVEN,
  tfLadder,
  DEFAULT_POINTS,
  round2,
  partPoints,
  essayPoints,
  partMax,
  computeMaxScore,
  rawMaxScore,
  scaleToTarget,
  finalTotal,
  roundStep,
  saMatch,
  scoreStructured,
  scoreHsa,
  rescoreForKeyChange,
  composeAutoFeedback,
  essayIssueNote,
  essayDetailsOf,
};
