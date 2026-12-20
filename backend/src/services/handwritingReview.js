// Giáo viên XÉT bài "không tự viết tay" (ảnh chụp màn hình / lời giải in sẵn / ảnh AI tạo):
//  - 'not_handwritten' (Đúng, không tự viết tay): bài AI đã cho 0đ → giữ 0đ, ghi nhận đã xác nhận;
//    bài chỉ bị NGHI (AI vẫn giữ điểm) → cho 0đ cả bài, lưu bản cũ vào handwriting_restore để đổi ý trả lại.
//  - 'handwritten' (Bài tự viết tay): bài giáo viên đã cho 0đ → trả lại bản cũ; bài AI đã cho 0đ → trả điểm AI
//    chấm (raw_score) ngay, bỏ phạt, rồi xếp AI chấm lại (bỏ qua kết luận "không tự viết tay") để có lại chi tiết
//    từng câu + ảnh chấm đúng điểm.
// Cột submissions.handwriting_verdict lưu kết luận của giáo viên; chấm lại tôn trọng kết luận này (xem gradingQueue).
// Học sinh: phạt 'not_handwritten' vẫn che trước hạn nộp như bài AI cho 0đ (penaltyView).

const NOT_HANDWRITTEN_FEEDBACK = 'Bài nộp không phải bài em tự viết tay trình bày (ảnh chụp màn hình, lời giải in sẵn hoặc ảnh do AI tạo) nên được 0 điểm. Em hãy tự làm, viết tay lời giải rồi chụp lại bài làm để nộp.';
const TEACHER_ZERO_COMMENT = 'Giáo viên xác nhận bài nộp không phải bài em tự viết tay trình bày (ảnh chụp màn hình / lời giải in sẵn / ảnh AI tạo) → 0 điểm cả bài.';

function parseDetails(raw) {
  if (!raw) return [];
  try { const a = typeof raw === 'string' ? JSON.parse(raw) : raw; return Array.isArray(a) ? a : []; } catch { return []; }
}
function parseObj(raw) {
  if (!raw) return null;
  try { const o = JSON.parse(raw); return o && typeof o === 'object' ? o : null; } catch { return null; }
}

// Dòng chi tiết + nhận xét khi bài bị 0đ vì không tự viết tay (dùng chung với gradingQueue khi chấm lại)
function zeroDetails(details, comment, rawScore) {
  return [
    { question: 'Bài nộp', status: 'wrong', points: 0, zero_all: 'not_handwritten', raw_score: rawScore, comment },
    ...details.filter((d) => !(d && d.zero_all)).map((d) => ({ ...d, points: d.points != null ? 0 : d.points, status: 'wrong' })),
  ];
}

// Trả về { ok, message, regrade } — regrade=true: route cần xếp AI chấm lại bài này.
function setHandwritingVerdict(db, subId, verdict) {
  if (verdict !== 'handwritten' && verdict !== 'not_handwritten') return { ok: false, message: 'Kết luận không hợp lệ' };
  const sub = db.prepare('SELECT id, score, raw_score, penalty_kind, feedback, grading_details, handwriting_restore FROM submissions WHERE id=?').get(Number(subId));
  if (!sub) return { ok: false, message: 'Không tìm thấy bài nộp' };
  const details = parseDetails(sub.grading_details);
  const zr = details.find((d) => d && d.zero_all === 'not_handwritten');
  const copyZero = details.some((d) => d && d.zero_all === 'copy');
  const setVerdict = db.prepare('UPDATE submissions SET handwriting_verdict=? WHERE id=?');

  if (verdict === 'not_handwritten') {
    if (zr || copyZero || sub.score == null) {
      // Đã 0đ (AI cho / chép bài) hoặc chưa chấm (chấm xong sẽ tự cho 0đ) → chỉ ghi nhận kết luận
      setVerdict.run(verdict, sub.id);
      return { ok: true, message: sub.score == null ? 'Đã ghi nhận: bài không tự viết tay — chấm xong sẽ là 0 điểm' : 'Đã xác nhận bài không tự viết tay (0 điểm)' };
    }
    const restore = { score: sub.score, raw_score: sub.raw_score ?? null, penalty_kind: sub.penalty_kind ?? null, feedback: sub.feedback ?? null, grading_details: sub.grading_details ?? null };
    db.prepare("UPDATE submissions SET score=0, raw_score=?, penalty_kind='not_handwritten', feedback=?, grading_details=?, handwriting_verdict=?, handwriting_restore=? WHERE id=?")
      .run(sub.score, NOT_HANDWRITTEN_FEEDBACK, JSON.stringify(zeroDetails(details, TEACHER_ZERO_COMMENT, sub.score)), verdict, JSON.stringify(restore), sub.id);
    return { ok: true, message: 'Đã xác nhận bài không tự viết tay → 0 điểm (học sinh thấy sau hạn nộp)' };
  }

  // verdict === 'handwritten'
  const restore = parseObj(sub.handwriting_restore);
  if (zr && restore) {
    db.prepare('UPDATE submissions SET score=?, raw_score=?, penalty_kind=?, feedback=?, grading_details=?, handwriting_verdict=?, handwriting_restore=NULL WHERE id=?')
      .run(restore.score ?? null, restore.raw_score ?? null, restore.penalty_kind ?? null, restore.feedback ?? null, restore.grading_details ?? null, verdict, sub.id);
    return { ok: true, message: `Đã xác nhận bài tự viết tay — trả lại ${restore.score ?? '?'} điểm` };
  }
  if (zr) {
    const score = zr.raw_score != null ? zr.raw_score : sub.raw_score;
    const rest = details.filter((d) => !(d && d.zero_all));
    db.prepare('UPDATE submissions SET score=?, raw_score=NULL, penalty_kind=NULL, feedback=?, grading_details=?, handwriting_verdict=?, handwriting_restore=NULL WHERE id=?')
      .run(score ?? null, `Giáo viên xác nhận bài em tự viết tay — điểm ${score ?? '?'}. Nhận xét chi tiết sẽ cập nhật sau khi chấm lại.`, JSON.stringify(rest), verdict, sub.id);
    return { ok: true, regrade: true, message: `Đã xác nhận bài tự viết tay — trả lại ${score ?? '?'} điểm, AI đang chấm lại để cập nhật chi tiết` };
  }
  setVerdict.run(verdict, sub.id);
  return { ok: true, message: 'Đã xác nhận bài tự viết tay' };
}

module.exports = { setHandwritingVerdict, zeroDetails, NOT_HANDWRITTEN_FEEDBACK, TEACHER_ZERO_COMMENT };
