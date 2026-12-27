// Khớp danh sách Ý giữa các lượt chấm AI. Mỗi lượt có thể đặt tên / tách ý khác nhau ("B5" ↔ "5a" + "5b",
// "Câu 1" ↔ "TN1", nhóm "TL" ↔ "B4") → nếu chỉ gộp theo tên thì 1 câu bị tính 2 lần, tổng biểu điểm phình ra
// và điểm bị quy đổi sai. Hàm thuần, KHÔNG gọi AI.
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

const OBJ = [
  ['TLN', /^(?:tln|trảlờingắn)(?:câu)?/],
  ['TN', /^(?:tn|trắcnghiệm)(?:câu)?/],
  ['ĐS', /^(?:đs|ds|đ[/-]s|đúng[/-]?sai)(?:câu)?/],
];

// AI viết tắt nhầm "TLN" cho TỰ LUẬN (27/12/2026: 3 bài lớp 7A0, "Tự luận Bài 1a" mang nhóm TLN → cộng 2 lần, tổng 18đ).
// Câu ghi rõ "Tự luận" / "Bài ...", hoặc ý loại essay nhóm TLN mà tên không nói trả lời ngắn → là tự luận.
function mislabeledEssay(it) {
  const q = String((it && it.question) || '').normalize('NFC').toLowerCase().trim();
  if (/^(?:tự luận|bài\s*(?:\d|[ivx]))/.test(q)) return true;
  return String((it && it.group) || '').trim().toUpperCase() === 'TLN' && it.kind === 'essay' && !/^(?:tln|trả lời ngắn)/.test(q);
}

// Nhãn → khoá chuẩn: 'TN3', 'ĐS1', 'B5A', 'BI.2'. Không nhận ra → nhãn viết liền.
function itemKey(it) {
  const essay = mislabeledEssay(it);
  const full = String((it && (it.short || it.question)) || '').normalize('NFC').toLowerCase().replace(/\s+/g, '');
  const s = essay ? full.replace(/^tln[.:-]*(?=\d)/, '') : full;
  const clean = (t) => t.replace(/[)(:,;]/g, '').replace(/^[.\-]+|[.\-]+$/g, '').replace(/(\d)[.\-](?=[a-zđ])/g, '$1').toUpperCase();
  for (const [name, re] of OBJ) if (re.test(s)) return name + clean(s.replace(re, ''));
  const body = clean(s.replace(/^(?:tựluận|tl)[.:-]*/, '').replace(/^(?:bài|câu|ý|b|c)\.?(?=\d|[ivx]+(?:[.)\d]|$))/, ''));
  const grp = String((it && it.group) || '').trim().toUpperCase().replace('DS', 'ĐS');
  if (!essay && ['TN', 'ĐS', 'TLN'].includes(grp)) return grp + body; // nhãn chỉ có số ("1"), nhóm "TN"
  if (/^(?:\d|[IVX]+(?:\.|\d|$))/.test(body)) return `B${body}`;
  if (/^[A-ZĐ]$/.test(body) && /^B\d+$/.test(grp)) return grp + body; // short "a", group "B1"
  return body || s.toUpperCase();
}

// Nhóm (bài / phần) của khoá: 'B5A' → 'B5', 'ĐS1' → 'ĐS', 'BI.2' → 'BI'
function keyGroup(k) {
  const m = k.match(/^(TLN|TN|ĐS)/) || k.match(/^B(?:\d+|[IVX]+)/);
  return m ? m[0] : k;
}

// k là ý con của p: 'B5A' của 'B5', 'ĐS1B' của 'ĐS1', 'TN' (cả phần) chứa 'TN3'. 'B12' KHÔNG phải con của 'B1'.
const isChild = (k, p) => k !== p && k.startsWith(p) && !(/\d$/.test(p) && /^\d/.test(k.slice(p.length)))
  && !(/^B[IVX]+$/.test(p) && /^[IVX]/.test(k.slice(p.length)));

const sum = (arr, f) => round2(arr.reduce((s, it) => s + (Number(it[f]) || 0), 0));

// Gộp nhiều ý con thành 1 ý
function fold(items, key, label) {
  if (items.length === 1) return { ...items[0], key };
  const max = sum(items, 'max_points'), points = sum(items, 'points');
  const attempted = items.some((it) => it.attempted !== false && it.status !== 'missing');
  const first = items.find((it) => it.page) || items[0];
  const join = (f, sep) => items.map((it) => it[f]).filter(Boolean).join(sep);
  return {
    ...first,
    key,
    question: label.question,
    short: label.short,
    group: keyGroup(key),
    max_points: max,
    points,
    attempted,
    status: !attempted ? 'missing' : points >= max - 1e-9 ? 'correct' : points <= 1e-9 ? 'wrong' : 'partial',
    illegible: items.some((it) => it.illegible),
    correct_answer: join('correct_answer', ' ').slice(0, 20),
    remark: join('remark', '; ').slice(0, 80),
    student_work: join('student_work', ' | ').slice(0, 400),
    reason: items.map((it) => `${it.short}: ${it.reason || it.status}`).join(' ').slice(0, 700),
    errors: items.flatMap((it) => it.errors || []).slice(0, 6),
    error_types: [...new Set(items.flatMap((it) => it.error_types || []))],
  };
}

// 1 lượt chấm: gắn key (không trùng) + bỏ ý "cả bài" khi AI vừa liệt kê cả bài vừa liệt kê các ý con của nó
// (tổng điểm tối đa bằng nhau). Khác tổng (vd "4" = hình vẽ 0,5 bên cạnh 4a, 4b) → là ý riêng, giữ lại.
function dedupeItems(items) {
  const seen = new Map();
  const out = (items || []).map((it) => {
    const k = itemKey(it);
    const n = (seen.get(k) || 0) + 1;
    seen.set(k, n);
    return { ...it, key: n > 1 ? `${k}#${n}` : k };
  });
  return out.filter((p) => {
    const kids = out.filter((it) => isChild(it.key, p.key));
    return !kids.length || Math.abs(sum(kids, 'max_points') - p.max_points) > 0.01;
  });
}

// Đưa 2 lượt chấm về CÙNG cách tách ý: chỗ nào bên này ghi 1 ý, bên kia tách nhỏ → gộp bên tách nhỏ lại.
// Cùng 1 nhóm mà 2 bên đánh số khác hẳn nhau (ĐS1 ↔ ĐS5..ĐS8) → mỗi bên gộp thành 1 ý của cả nhóm.
function alignRuns(a, b) {
  let A = a.slice(), B = b.slice();
  const collapse = (list, other) => {
    let out = list;
    for (const p of other) {
      if (list.some((it) => it.key === p.key)) continue;
      const kids = out.filter((it) => isChild(it.key, p.key));
      if (!kids.length) continue;
      const at = out.indexOf(kids[0]);
      const one = fold(kids, p.key, p);
      out = out.filter((it) => !kids.includes(it));
      out.splice(at, 0, one);
    }
    return out;
  };
  A = collapse(A, B);
  B = collapse(B, A);
  const groups = new Set([...A, ...B].map((it) => keyGroup(it.key)));
  for (const g of groups) {
    const ga = A.filter((it) => keyGroup(it.key) === g), gb = B.filter((it) => keyGroup(it.key) === g);
    if (!ga.length || !gb.length) continue;
    const ka = new Set(ga.map((it) => it.key)), kb = new Set(gb.map((it) => it.key));
    if (ka.size === kb.size && [...ka].every((k) => kb.has(k))) continue;
    const disjoint = ![...ka].some((k) => kb.has(k));
    // Còn ý chung + tổng khác nhau → 1 bên bỏ sót ý thật, giữ nguyên để bước đối chiếu xử lý
    if (!disjoint && Math.abs(sum(ga, 'max_points') - sum(gb, 'max_points')) > 0.01) continue;
    const label = { question: g, short: g };
    const put = (list, grp) => {
      const at = list.indexOf(grp[0]);
      const out = list.filter((it) => !grp.includes(it));
      out.splice(at, 0, fold(grp, g, label));
      return out;
    };
    A = put(A, ga);
    B = put(B, gb);
  }
  return [A, B];
}

module.exports = { itemKey, keyGroup, isChild, dedupeItems, alignRuns };
