// Che/hiện điểm phạt 0 điểm phía học sinh:
//  - Không tự viết tay (AI phát hiện): trước hạn nộp thấy điểm AI gốc (raw_score), sau hạn thấy 0đ + lý do.
//  - Chép bài (giáo viên xác nhận): báo thẳng 0đ + lý do NGAY lập tức, không chờ hạn nộp.

function parseDetails(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

function findZeroAll(details) {
  return parseDetails(details).find(
    (d) => d && (d.zero_all === 'not_handwritten' || d.zero_all === 'copy'),
  ) || null;
}

function studentView(row, nowIso) {
  if (!row || typeof row !== 'object') return row;
  const zd = findZeroAll(row.grading_details);
  if (!zd) return { ...row, penalty: null };
  // Chép bài (giáo viên đã xác nhận) → báo thẳng ngay, không che trước hạn
  if (zd.zero_all === 'copy') {
    return {
      ...row,
      penalty: { kind: 'copy', note: zd.comment || '' },
    };
  }
  // Không tự viết tay → che trước hạn nếu có raw_score
  if (row.raw_score === null || row.raw_score === undefined) {
    return { ...row, penalty: null };
  }
  const now = nowIso || new Date().toISOString();
  const beforeDue = Boolean(row.due_date) && now < row.due_date;
  if (beforeDue) {
    return {
      ...row,
      score: row.raw_score,
      feedback: null,
      grading_details: null,
      graded_pages: null,
      penalty: null,
    };
  }
  return {
    ...row,
    penalty: { kind: zd.zero_all, note: zd.comment || '' },
  };
}

// Biểu thức SQL lấy điểm hiển thị cho học sinh (xếp hạng, điểm TB, điểm gần đây):
// chỉ bài phạt 'not_handwritten' trước hạn nộp mới dùng raw_score; 'copy' luôn tính 0 điểm ngay.
function studentScoreSql(s, h, nowParam) {
  return `CASE WHEN ${s}.penalty_kind = 'not_handwritten' AND ${s}.raw_score IS NOT NULL AND ${h}.due_date IS NOT NULL AND ${nowParam} < ${h}.due_date THEN ${s}.raw_score ELSE COALESCE(${s}.score, ${s}.best_score) END`;
}

module.exports = { studentView, studentScoreSql };
