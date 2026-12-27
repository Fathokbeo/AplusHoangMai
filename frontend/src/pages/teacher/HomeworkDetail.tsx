import { useState, useEffect, useRef } from 'react';
import { useParams, useNavigate, Link } from 'react-router-dom';
import api from '../../lib/api';
import { smartBackClick, canGoBackInApp } from '../../lib/smartBack';
import Modal from '../../components/Modal';
import GradingDetails from '../../components/GradingDetails';
import StructuredAnswerReview from '../../components/StructuredAnswerReview';
import FileViewer from '../../components/FileViewer';
import HomeworkReport, { ATTENDANCE_LABEL, type MarkUpdate, type ReportInfo } from '../../components/HomeworkReport';
import SubmitForStudentModal from '../../components/SubmitForStudentModal';
import { toast } from '../../components/Toast';
import { parsePartsConfig, hasObjectiveParts } from '../../lib/homeworkParts';
import { summarizeEssayFeedback, homeworkHasEssay } from '../../lib/feedbackSummary';
import { ChevronLeft, ChevronRight, Users, CheckCircle, XCircle, Clock, Bot, Star, Eye, Download, Repeat, Camera, AlertTriangle, Columns2, ShieldOff } from 'lucide-react';
import { gradedPageUrls, gradedReview } from '../../lib/gradedPages';
import CopyCompare, { aiVerdictText, type CopyFlag } from '../../components/CopyCompare';

// Bài bị cho 0 điểm vì KHÔNG TỰ VIẾT TAY (ảnh chụp màn hình / lời giải in sẵn / ảnh AI tạo): dòng chi tiết có zero_all.
// Trả về lý do (chuỗi) hoặc null.
function notHandwrittenZero(s: any): string | null {
  if (!s?.grading_details) return null;
  try {
    const arr = typeof s.grading_details === 'string' ? JSON.parse(s.grading_details) : s.grading_details;
    const d = Array.isArray(arr) ? arr.find((x: any) => x && x.zero_all === 'not_handwritten') : null;
    return d ? (d.comment || 'Bài nộp không phải bài tự viết tay → 0 điểm') : null;
  } catch { return null; }
}

function hasCopyZero(s: any): boolean {
  if (!s?.grading_details) return false;
  try {
    const arr = typeof s.grading_details === 'string' ? JSON.parse(s.grading_details) : s.grading_details;
    return Array.isArray(arr) && arr.some((x: any) => x && x.zero_all === 'copy');
  } catch { return false; }
}

// Danh sách URL file của một bài nộp (hỗ trợ cũ: 1 file, mới: nhiều file dạng JSON)
function submissionFileUrls(s: any): string[] {
  let names: string[] = [];
  if (s.files) { try { const a = JSON.parse(s.files); if (Array.isArray(a)) names = a; } catch { /* ignore */ } }
  if (names.length === 0 && s.file_path) names = [s.file_path];
  return names.map((n: string) => `/uploads/submissions/${n}`);
}

export default function HomeworkDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [hw, setHw] = useState<any>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [gradeModal, setGradeModal] = useState(false);
  const [grading, setGrading] = useState<any>(null);
  const [gradeForm, setGradeForm] = useState({ score: '', feedback: '', lesson: '', lessonScope: 'homework' as 'homework' | 'all' });
  // Sổ kinh nghiệm chấm AI của bài tập này (giáo viên đã dạy AI) + lỗi hay gặp của đề
  const [lessonsOpen, setLessonsOpen] = useState(false);
  const [lessonsData, setLessonsData] = useState<{ lessons: any[]; hints: string[] } | null>(null);
  const [loading, setLoading] = useState(false);
  const [regrading, setRegrading] = useState<number | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const reqIdRef = useRef(0);
  const [viewFiles, setViewFiles] = useState<string[] | null>(null);
  // Bài nộp đang mở ở chế độ "Xem bài chấm" (ảnh đã sửa + chi tiết từng câu + đối chiếu 2 lần AI chấm)
  const [viewGraded, setViewGraded] = useState<any>(null);
  // Học sinh có BÀI GỐC đang mở (để mũi tên chuyển sang bài trước / sau); null khi đang xem đề / đáp án
  const [viewFilesOf, setViewFilesOf] = useState<any>(null);
  // Chuyển sang bài học sinh trước (-1) / sau (+1) khi đang xem bài — gán lại mỗi lần render (xem studentNav bên dưới)
  const studentNav = useRef<((d: number) => void) | null>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!studentNav.current || e.altKey || e.ctrlKey || e.metaKey) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (e.key === 'ArrowLeft') { e.preventDefault(); studentNav.current(-1); }
      if (e.key === 'ArrowRight') { e.preventDefault(); studentNav.current(1); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  // Học sinh đang được giáo viên nộp hộ (mở hộp chụp ảnh / chọn file)
  const [submitFor, setSubmitFor] = useState<any>(null);
  // Thanh chọn: tất cả / đã nộp / chưa nộp (lọc danh sách) hoặc "Nhận xét" (khối nhận xét cả lớp)
  const [filter, setFilter] = useState<'all' | 'submitted' | 'missing' | 'review' | 'attention'>('all');
  // Cặp bài nghi chép đang mở ở chế độ so sánh 2 bài
  const [compare, setCompare] = useState<CopyFlag | null>(null);

  useEffect(() => {
    let cancelled = false;
    const reqId = ++reqIdRef.current;
    setHw(null);
    setLoadError(null);
    api.get(`/homework/${id}`)
      .then(({ data }) => {
        if (cancelled || reqId !== reqIdRef.current) return;
        setHw(data);
      })
      .catch((err) => {
        if (cancelled || reqId !== reqIdRef.current) return;
        setLoadError(err.response?.data?.message || 'Không tải được thông tin bài tập');
      });
    return () => { cancelled = true; };
  }, [id]);

  // Tự làm mới khi còn bài đang được AI chấm nền, để cập nhật điểm (lỗi nền thì giữ dữ liệu cũ, im lặng)
  useEffect(() => {
    const pending = hw?.submissions?.some((s: any) => s.grading_status === 'pending' || s.grading_status === 'grading'
      || (s.grading_status === 'scheduled' && hw?.soon_grading_at)); // đã hẹn chấm sớm → tự làm mới để thấy điểm
    if (!pending) return;
    let cancelled = false;
    const t = setInterval(() => {
      if (!cancelled) fetchHw(true);
    }, 8000);
    return () => { cancelled = true; clearInterval(t); };
  }, [hw, id]);

  const fetchHw = async (silent = false) => {
    const reqId = ++reqIdRef.current;
    if (!silent) setLoadError(null);
    try {
      const { data } = await api.get(`/homework/${id}`);
      if (reqId !== reqIdRef.current) return;
      setHw(data);
    } catch (err: any) {
      if (reqId !== reqIdRef.current || silent) return;
      const msg = err.response?.data?.message || 'Không tải được thông tin bài tập';
      if (!hw) setLoadError(msg);
      else toast.error(msg);
    }
  };

  // Điểm 10 phút / điểm danh: cập nhật ngay trên giao diện rồi lưu; lỗi → báo và tải lại số liệu thật
  const saveMarks = async (marks: MarkUpdate[]) => {
    const byId = new Map(marks.map((m) => [m.student_id, m]));
    setHw((prev: any) => prev && ({
      ...prev,
      roster: prev.roster.map((s: any) => (byId.has(s.student_id) ? { ...s, ...byId.get(s.student_id) } : s)),
    }));
    try {
      await api.put(`/homework/${id}/marks`, { marks });
    } catch (err: any) {
      toast.error(err?.response?.data?.message || 'Không lưu được, vui lòng thử lại');
      fetchHw();
      throw err;
    }
  };

  // "Bài học hôm nay" / "Ngày" ở mục Nhận xét: lưu xong mới cập nhật giao diện
  const saveReportInfo = async (info: ReportInfo) => {
    try {
      const { data } = await api.put(`/homework/${id}/report-info`, info);
      setHw((prev: any) => prev && ({ ...prev, ...data }));
    } catch (err: any) {
      toast.error(err?.response?.data?.message || 'Không lưu được, vui lòng thử lại');
      throw err;
    }
  };

  const openGrade = (sub: any) => {
    setGrading(sub);
    setGradeForm({ score: sub.score != null ? String(sub.score) : '', feedback: sub.feedback ?? '', lesson: '', lessonScope: 'homework' });
    setGradeModal(true);
  };

  const saveGrade = async () => {
    if (loading) return;
    const raw = String(gradeForm.score).trim();
    if (!raw) { toast.error('Vui lòng nhập điểm'); return; }
    const score = Number(raw.replace(',', '.'));
    const maxScore = Number(hw?.max_score);
    if (!Number.isFinite(score) || score < 0 || (Number.isFinite(maxScore) && score > maxScore)) {
      toast.error(`Điểm phải là số từ 0 đến ${hw.max_score}`);
      return;
    }
    setLoading(true);
    try {
      await api.put(`/submissions/${grading.id}/grade`, {
        score, feedback: gradeForm.feedback,
        // Bài AI đã chấm: lý do sửa điểm → AI học để lần sau chấm đúng hơn
        lesson: gradeForm.lesson, lesson_scope: gradeForm.lessonScope,
      });
      toast.success('Đã lưu điểm');
      setGradeModal(false);
      fetchHw();
    } catch (err: any) {
      toast.error(err.response?.data?.message || 'Không lưu được điểm');
    } finally {
      setLoading(false);
    }
  };

  const loadLessons = async () => {
    try {
      const { data } = await api.get(`/homework/${id}/ai-lessons`);
      setLessonsData(data);
    } catch (err: any) { toast.error(err.response?.data?.message || 'Không tải được kinh nghiệm chấm'); }
  };
  const openLessons = () => { setLessonsOpen(true); loadLessons(); };
  const removeLesson = async (l: any) => {
    const key = `lesson-${l.id}`;
    if (busyAction === key) return;
    if (!confirm('Xoá kinh nghiệm này? AI sẽ không áp dụng nó nữa.')) return;
    setBusyAction(key);
    try { await api.delete(`/ai-lessons/${l.id}`); loadLessons(); } catch (err: any) { toast.error(err.response?.data?.message || 'Không xoá được'); } finally { setBusyAction(null); }
  };

  // Chấm ngay các bài đang chờ đợt chấm gom (chạy nền, điểm cập nhật dần)
  const [gradingNow, setGradingNow] = useState(false);
  const gradeNow = async () => {
    if (gradingNow) return;
    setGradingNow(true);
    try {
      const { data } = await api.post(`/homework/${id}/grade-now`);
      toast.success(data.message);
      setTimeout(() => fetchHw(true), 3000);
    } catch (err: any) {
      toast.error(err.response?.data?.message || 'Không gửi được yêu cầu chấm');
    } finally {
      setGradingNow(false);
    }
  };

  const regrade = async (subId: number) => {
    setRegrading(subId);
    try {
      // Xếp vào hàng chấm lại (bấm nhiều bài liên tiếp sẽ được gom chấm chung) — điểm cập nhật sau ít phút
      const { data } = await api.post(`/submissions/${subId}/regrade`);
      toast.success(data?.message || 'Đã xếp chấm lại');
      fetchHw();
    } catch (err: any) {
      toast.error(err.response?.data?.message || 'Lỗi chấm bài');
    } finally {
      setRegrading(null);
    }
  };

  const scoreColor = (score: number, max: number) => {
    const ratio = score / max;
    if (ratio >= 0.8) return { bg: '#E8F5E9', color: '#2E7D32' };
    if (ratio >= 0.5) return { bg: '#FFF3E0', color: '#E65100' };
    return { bg: '#FFEBEE', color: '#C62828' };
  };

  // Xuất bảng điểm CẢ LỚP ra file Excel (.xlsx): STT, Họ và tên, Trạng thái, Điểm, Điểm 10p, Nhận xét, Điểm danh
  // + (bài có tự luận) cột "Nhận xét tự luận" chuẩn form ngắn gọn: đầy đủ / thiếu câu nào / sai câu nào.
  // Thứ tự lấy nguyên từ server (đã khớp với thứ tự đã kéo thả trong danh sách học sinh của lớp)
  const exportExcel = async () => {
    const rowsSrc = (hw.roster || []) as any[];
    if (rowsSrc.length === 0) { toast.error('Lớp chưa có học sinh'); return; }
    const XLSX = await import('xlsx');
    const overdue = hw.due_date ? new Date() > new Date(hw.due_date) : false;

    const essay = homeworkHasEssay(hw);
    const header = ['STT', 'Họ và tên', 'Trạng thái', 'Điểm', 'Điểm 10p', 'Nhận xét', ...(essay ? ['Nhận xét tự luận'] : []), 'Điểm danh'];
    const rows = rowsSrc.map((s: any, i: number) => [
      i + 1,
      s.full_name || '',
      s.submission_id ? 'Đã nộp' : 'Chưa nộp',
      s.submission_id
        ? (s.score ?? s.best_score ?? 'Chưa chấm') // lần mới đang chờ chấm → điểm cao nhất lần trước
        : (overdue ? 0 : ''),
      s.quiz_score ?? '',
      s.feedback || '',
      ...(essay ? [summarizeEssayFeedback(s, hw)] : []),
      s.attendance ? ATTENDANCE_LABEL[s.attendance as keyof typeof ATTENDANCE_LABEL] || '' : '',
    ]);
    const aoa = [
      [hw.title],
      [`Lớp: ${hw.class_title || ''}    Thang điểm: ${hw.max_score}`],
      [],
      header,
      ...rows,
    ];

    const ws = XLSX.utils.aoa_to_sheet(aoa);
    const lastCol = header.length - 1;
    ws['!cols'] = [{ wch: 6 }, { wch: 28 }, { wch: 10 }, { wch: 8 }, { wch: 9 }, { wch: 60 }, ...(essay ? [{ wch: 40 }] : []), { wch: 10 }];
    ws['!merges'] = [
      { s: { r: 0, c: 0 }, e: { r: 0, c: lastCol } },
      { s: { r: 1, c: 0 }, e: { r: 1, c: lastCol } },
    ];

    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Bảng điểm');
    const safeTitle = (hw.title || 'bai-tap').replace(/[\\/:*?"<>|]/g, '').trim().slice(0, 80);
    XLSX.writeFile(wb, `Bang diem - ${safeTitle}.xlsx`);
    toast.success('Đã xuất file Excel');
  };

  if (loadError && !hw) {
    return (
      <div className="card" style={{ padding: '2rem', textAlign: 'center', margin: '1rem auto', maxWidth: 460 }}>
        <div style={{ color: '#C62828', fontWeight: 600, marginBottom: 14 }}>{loadError}</div>
        <div style={{ display: 'flex', justifyContent: 'center', gap: 10 }}>
          <button className="btn btn-primary btn-sm" onClick={() => fetchHw(false)}>Tải lại</button>
          <button className="btn btn-ghost btn-sm" onClick={() => (canGoBackInApp() ? navigate(-1) : navigate('/teacher'))}>Quay lại</button>
        </div>
      </div>
    );
  }
  if (!hw) return <div style={{ padding: '2rem', color: '#999', textAlign: 'center' }}>Đang tải...</div>;

  // Danh sách CẢ LỚP (kèm bài nộp nếu có), thứ tự khớp với danh sách học sinh của lớp (server đã sort)
  // quá hạn mà chưa nộp → "Chưa nộp bài" + 0 điểm
  const roster: any[] = hw.roster || [];
  const isOverdue = hw.due_date ? new Date() > new Date(hw.due_date) : false;
  const submittedCount = roster.filter((s: any) => s.submission_id).length;
  const missingCount = roster.length - submittedCount;
  const scheduledCount = roster.filter((s: any) => s.grading_status === 'scheduled').length;
  const gradedRoster = roster.filter((s: any) => s.submission_id && s.score !== null && s.score !== undefined);
  const graded = gradedRoster.length;
  const avgScore = graded > 0 ? (gradedRoster.reduce((a: number, s: any) => a + Number(s.score), 0) / graded).toFixed(1) : '—';
  // ── Bài cần thầy cô chú ý: không tự viết tay (0đ) / nghi không tự viết tay / nghi chép bài ──
  const copyFlags: CopyFlag[] = hw.copy_flags || [];
  const activeFlags = copyFlags.filter((f) => !f.dismissed && (f.confirmed || f.ai_verdict !== 'no'));
  const aiClearedFlags = copyFlags.filter((f) => !f.dismissed && !f.confirmed && f.ai_verdict === 'no');
  // Cặp giáo viên đã bấm "Không phải chép": vẫn hiện mờ trong khung (cuối danh sách), không tính là cần chú ý
  const dismissedFlags = copyFlags.filter((f) => !!f.dismissed);
  const rosterBySub = new Map<number, any>(roster.filter((s: any) => s.submission_id).map((s: any) => [s.submission_id, s]));
  const attention = new Map<number, { zero: string | null; zeroConfirmed: boolean; suspect: boolean; copies: CopyFlag[] }>();
  // Hàng xử lý bài viết tay trong khung chú ý: chưa xử lý (0đ / nghi) và đã xử lý (GV xác nhận tự viết tay)
  const hwRows: { s: any; kind: 'zero' | 'suspect'; reason: string }[] = [];
  // Đã xử lý: verdict 'handwritten' (GV xác nhận tự viết tay) / 'not_handwritten' (GV xác nhận không tự viết tay · 0đ)
  const hwHandledRows: { s: any; verdict: 'handwritten' | 'not_handwritten' }[] = [];
  roster.forEach((s: any) => {
    if (!s.submission_id) return;
    const verdict = s.handwriting_verdict as 'handwritten' | 'not_handwritten' | null | undefined;
    const review = gradedReview(s.graded_pages);
    // GV đã xác nhận bài tự viết tay → không còn là "nghi" (chỉ hiện 1 hàng mờ trong khung)
    const zero = verdict === 'handwritten' ? null
      : notHandwrittenZero(s) || (verdict === 'not_handwritten' ? 'Giáo viên xác nhận bài không tự viết tay → 0 điểm' : null);
    const suspect = !zero && verdict !== 'handwritten' && !!review?.not_handwritten_suspect;
    const zeroConfirmed = !!zero && verdict === 'not_handwritten';
    if (verdict === 'handwritten') hwHandledRows.push({ s, verdict: 'handwritten' });
    else if (zeroConfirmed) hwHandledRows.push({ s, verdict: 'not_handwritten' });
    else if (zero) hwRows.push({ s, kind: 'zero', reason: review?.note || zero });
    else if (suspect) hwRows.push({ s, kind: 'suspect', reason: review?.note || 'Một lần AI chấm nghi bài không tự viết tay — vẫn giữ điểm, thầy cô xem lại' });
    const copies = activeFlags.filter((f) => f.sub_a === s.submission_id || f.sub_b === s.submission_id);
    if (zero || suspect || copies.length) attention.set(s.student_id, { zero, zeroConfirmed, suspect, copies });
  });
  const zeroCount = [...attention.values()].filter((a) => a.zero && !a.zeroConfirmed).length;
  const suspectCount = [...attention.values()].filter((a) => a.suspect).length;
  // Chỉ đếm bài CHƯA xử lý (bài GV đã xác nhận không tự viết tay vẫn có nhãn 0đ trong bảng nhưng không tính)
  const attentionCount = [...attention.values()].filter((a) => (a.zero && !a.zeroConfirmed) || a.suspect || a.copies.length > 0).length;
  // Khung chú ý hiện khi có bất kỳ hàng nào; còn mục chưa xử lý → viền đỏ, chỉ còn mục đã xử lý → xám
  const attentionBoxRows = hwRows.length + hwHandledRows.length + copyFlags.length;
  const attentionUnresolved = attentionCount > 0;
  const subName = (subId: number, fallback?: string | null) => rosterBySub.get(subId)?.full_name || fallback || `Bài #${subId}`;
  const setHandwriting = async (s: any, verdict: 'not_handwritten' | 'handwritten') => {
    const key = `hw-${s.submission_id}`;
    if (busyAction === key) return;
    if (verdict === 'not_handwritten' && !window.confirm('Xác nhận bài không tự viết tay? Bài sẽ bị 0 điểm (học sinh thấy sau hạn nộp).')) return;
    setBusyAction(key);
    try {
      const res = await api.post(`/homework/${id}/submissions/${s.submission_id}/handwriting`, { verdict });
      toast.success(res.data.message);
      fetchHw();
    } catch (err: any) { toast.error(err.response?.data?.message || 'Không cập nhật được'); } finally { setBusyAction(null); }
  };
  const undismissCopyFlag = async (f: CopyFlag) => {
    const key = `copy-${f.id}`;
    if (busyAction === key) return;
    setBusyAction(key);
    try {
      await api.post(`/homework/${id}/copy-flags/${f.id}/undismiss`);
      toast.success('Đã mở lại cờ nghi chép cho cặp này');
      setCompare(null);
      fetchHw();
    } catch (err: any) { toast.error(err.response?.data?.message || 'Không mở lại cờ được'); } finally { setBusyAction(null); }
  };
  const dismissCopyFlag = async (f: CopyFlag) => {
    const key = `copy-${f.id}`;
    if (busyAction === key) return;
    setBusyAction(key);
    try {
      await api.post(`/homework/${id}/copy-flags/${f.id}/dismiss`);
      toast.success('Đã bỏ cờ nghi chép cho cặp này');
      setCompare(null);
      fetchHw();
    } catch (err: any) { toast.error(err.response?.data?.message || 'Không bỏ cờ được'); } finally { setBusyAction(null); }
  };
  const confirmCopyFlag = async (f: CopyFlag) => {
    const key = `copy-${f.id}`;
    if (busyAction === key) return;
    if (!window.confirm('Xác nhận 2 em chép bài? Cả 2 bài sẽ bị 0 điểm và học sinh thấy ngay; còn hạn thì các em vẫn nộp lại được.')) return;
    setBusyAction(key);
    try {
      await api.post(`/homework/${id}/copy-flags/${f.id}/confirm`);
      toast.success('Đã xác nhận chép bài (0 điểm cả 2 bài)');
      setCompare(null);
      fetchHw();
    } catch (err: any) { toast.error(err.response?.data?.message || 'Không xác nhận được'); } finally { setBusyAction(null); }
  };
  const unconfirmCopyFlag = async (f: CopyFlag) => {
    const key = `copy-${f.id}`;
    if (busyAction === key) return;
    setBusyAction(key);
    try {
      await api.post(`/homework/${id}/copy-flags/${f.id}/unconfirm`);
      toast.success('Đã bỏ xác nhận chép bài và khôi phục điểm');
      setCompare(null);
      fetchHw();
    } catch (err: any) { toast.error(err.response?.data?.message || 'Không bỏ xác nhận được'); } finally { setBusyAction(null); }
  };
  // Hết bài cần chú ý mà vẫn đang chọn tab "Cần chú ý" → hiện tất cả
  const effFilter = filter === 'attention' && attentionCount === 0 ? 'all' : filter;
  const visibleRoster = roster.filter((s: any) =>
    effFilter === 'attention' ? attention.has(s.student_id)
      : effFilter === 'all' ? true : effFilter === 'submitted' ? !!s.submission_id : !s.submission_id);
  // Xem bài từng học sinh: nút ‹ Bài trước / Bài sau › (hoặc phím ← →) chuyển nhanh theo đúng thứ tự danh sách đang
  // lọc, chỉ qua các em có bài để xem. Em đã chấm → mở ảnh bài chấm; chưa chấm → mở ảnh bài gốc.
  const viewables = visibleRoster.filter((s: any) => s.submission_id && (gradedPageUrls(s.graded_pages).length > 0 || submissionFileUrls(s).length > 0));
  const openStudent = (s: any) => {
    if (gradedPageUrls(s.graded_pages).length > 0) { setViewFiles(null); setViewFilesOf(null); setViewGraded(s); }
    else { setViewGraded(null); setViewFilesOf(s); setViewFiles(submissionFileUrls(s)); }
  };
  const curStudent = viewGraded || (viewFiles ? viewFilesOf : null);
  const curIdx = curStudent ? viewables.findIndex((x: any) => x.student_id === curStudent.student_id) : -1;
  studentNav.current = curIdx >= 0 && viewables.length > 1
    ? (d: number) => { const next = viewables[curIdx + d]; if (next) openStudent(next); }
    : null;
  const navButtons = curIdx >= 0 && viewables.length > 1 && (
    <div style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
      <button className="btn btn-ghost btn-sm" disabled={curIdx <= 0} onClick={() => studentNav.current?.(-1)}
        title={curIdx > 0 ? `Bài trước: ${viewables[curIdx - 1].full_name} (phím ←)` : 'Đang ở bài đầu tiên'}>
        <ChevronLeft size={16} /> Bài trước
      </button>
      <span style={{ fontSize: '0.8rem', color: '#888', whiteSpace: 'nowrap' }}>{curIdx + 1}/{viewables.length}</span>
      <button className="btn btn-ghost btn-sm" disabled={curIdx >= viewables.length - 1} onClick={() => studentNav.current?.(1)}
        title={curIdx < viewables.length - 1 ? `Bài sau: ${viewables[curIdx + 1].full_name} (phím →)` : 'Đang ở bài cuối cùng'}>
        Bài sau <ChevronRight size={16} />
      </button>
    </div>
  );
  // Bài có thể AI chấm: có file đáp án tự luận hoặc có phần objective (có key)
  const aiGradable = !!hw.answer_file || hasObjectiveParts(parsePartsConfig(hw.parts_config));

  return (
    <div className="fade-in">
      {/* Header */}
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12, marginBottom: '1.5rem' }}>
        <Link to={`/teacher/classes/${hw.class_id}`} onClick={smartBackClick(navigate)} title="Quay lại trang trước" aria-label="Quay lại trang trước" style={{ color: '#888', textDecoration: 'none', display: 'flex', alignItems: 'center', marginTop: 4 }}>
          <ChevronLeft size={18} />
        </Link>
        <div style={{ flex: 1 }}>
          <div style={{ fontSize: '0.82rem', color: '#888', marginBottom: 4 }}>{hw.class_title}</div>
          <h1 style={{ margin: 0, fontSize: '1.4rem', fontWeight: 800 }}>{hw.title}</h1>
          {hw.description && <p style={{ color: '#888', margin: '4px 0 0', fontSize: '0.88rem' }}>{hw.description}</p>}
          {hw.grading_note && (
            <div style={{ marginTop: 8, padding: '0.6rem 0.8rem', background: '#F3E9FF', borderRadius: 8, fontSize: '0.8rem', color: '#6A1B9A', display: 'flex', gap: 6 }}>
              <Bot size={15} style={{ flexShrink: 0, marginTop: 1 }} />
              <span><strong>Ghi chú cho AI:</strong> {hw.grading_note}</span>
            </div>
          )}
        </div>
      </div>

      {/* Info cards */}
      <div className="stat-grid" style={{ marginBottom: '1.5rem' }}>
        <div className="stat-card">
          <div className="stat-icon" style={{ background: '#E3F2FD' }}><Users size={18} color="#1565C0" /></div>
          <div><div className="stat-value" style={{ color: '#1565C0' }}>{submittedCount}/{roster.length}</div><div className="stat-label">Đã nộp</div></div>
        </div>
        <div className="stat-card">
          <div className="stat-icon" style={{ background: '#FFEBEE' }}><XCircle size={18} color="#C62828" /></div>
          <div><div className="stat-value" style={{ color: '#C62828' }}>{missingCount}</div><div className="stat-label">Chưa nộp</div></div>
        </div>
        <div className="stat-card">
          <div className="stat-icon" style={{ background: '#E8F5E9' }}><CheckCircle size={18} color="#2E7D32" /></div>
          <div><div className="stat-value" style={{ color: '#2E7D32' }}>{graded}</div><div className="stat-label">Đã chấm</div></div>
        </div>
        <div className="stat-card">
          <div className="stat-icon" style={{ background: '#FFF3E0' }}><Star size={18} color="#E65100" /></div>
          <div>
            <div className="stat-value" style={{ color: '#E65100' }}>{avgScore}</div>
            <div className="stat-label">Điểm TB</div>
          </div>
        </div>
        {hw.due_date && (
          <div className="stat-card">
            <div className="stat-icon" style={{ background: '#F3E5F5' }}><Clock size={18} color="#6A1B9A" /></div>
            <div><div style={{ fontSize: '0.9rem', fontWeight: 700, color: '#6A1B9A' }}>{new Date(hw.due_date).toLocaleString('vi-VN', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit', year: 'numeric' })}</div><div className="stat-label">Hạn nộp</div></div>
          </div>
        )}
        {hw.max_attempts && (
          <div className="stat-card">
            <div className="stat-icon" style={{ background: '#EDE7F6' }}><Repeat size={18} color="#5E35B1" /></div>
            <div><div style={{ fontSize: '0.9rem', fontWeight: 700, color: '#5E35B1' }}>{hw.max_attempts} lần</div><div className="stat-label">Giới hạn nộp bài</div></div>
          </div>
        )}
      </div>

      {/* PDF buttons */}
      {(hw.pdf_file || hw.answer_file) && (
        <div style={{ display: 'flex', gap: 10, marginBottom: '1.5rem' }}>
          {hw.pdf_file && (
            <button className="btn btn-secondary" onClick={() => setViewFiles([`/uploads/homework/${hw.pdf_file}`])}>
              <Eye size={15} /> Xem đề bài
            </button>
          )}
          {hw.answer_file && (
            <button className="btn btn-success" onClick={() => setViewFiles([`/uploads/homework/${hw.answer_file}`])}>
              <Eye size={15} /> Xem đáp án
            </button>
          )}
        </div>
      )}

      {/* Danh sách cả lớp + bộ lọc đã nộp / chưa nộp */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
        <h2 className="section-title" style={{ margin: 0 }}>Danh sách lớp</h2>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          {/* Bộ lọc trạng thái nộp */}
          <div className="tab-strip" style={{ display: 'flex', gap: 4, background: '#F5F5F5', padding: 4, borderRadius: 10 }}>
            {([
              { key: 'all', label: `Tất cả (${roster.length})` },
              { key: 'submitted', label: `Đã nộp (${submittedCount})` },
              { key: 'missing', label: `Chưa nộp (${missingCount})` },
              ...(attentionCount > 0 ? [{ key: 'attention', label: `Cần chú ý (${attentionCount})` }] : []),
              { key: 'review', label: 'Nhận xét' },
            ] as { key: typeof filter; label: string }[]).map(({ key, label }) => (
              <button key={key} className="btn btn-sm" onClick={() => setFilter(key)} aria-current={effFilter === key}
                style={{ background: effFilter === key ? 'white' : 'transparent', boxShadow: effFilter === key ? '0 2px 6px rgba(0,0,0,0.08)' : 'none', color: key === 'attention' || effFilter === key ? '#C62828' : '#888', fontWeight: key === 'attention' ? 700 : undefined, border: 'none' }}>
                {key === 'attention' && <AlertTriangle size={12} style={{ marginRight: 4 }} />}{label}
              </button>
            ))}
          </div>
          <button className="btn btn-ghost btn-sm" onClick={openLessons} title="Kinh nghiệm chấm thầy cô đã dạy AI + lỗi nhiều học sinh mắc ở đề này">
            <Bot size={14} style={{ color: '#6A1B9A' }} /> Kinh nghiệm AI
          </button>
          {scheduledCount > 0 && (
            <button className="btn btn-secondary btn-sm" onClick={gradeNow} disabled={gradingNow}
              title={`AI sẽ tự chấm gom lúc ${hw.next_grading_at ? new Date(hw.next_grading_at).toLocaleString('vi-VN', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' }) : 'mốc chấm tới'}. Bấm để chấm luôn (vẫn chấm gom nhiều bài/lượt để tiết kiệm).`}>
              <Bot size={14} /> {gradingNow ? 'Đang gửi...' : `Chấm ngay (${scheduledCount} bài chờ)`}
            </button>
          )}
          <button className="btn btn-success btn-sm" onClick={exportExcel} disabled={roster.length === 0} title="Xuất bảng điểm cả lớp ra Excel">
            <Download size={14} /> Xuất Excel
          </button>
        </div>
      </div>
      {/* CẢNH BÁO: bài không tự viết tay / nghi không tự viết tay / cặp nghi chép bài — giáo viên phải thấy ngay */}
      {attentionBoxRows > 0 && (
        <div style={{ marginTop: 12, border: attentionUnresolved ? '2px solid #C62828' : '2px solid #CCC', background: attentionUnresolved ? '#FFF1F1' : '#FAFAFA', borderRadius: 10, padding: '0.75rem 1rem' }}>
          {(
            <>
              <div style={{ fontWeight: 800, color: attentionUnresolved ? '#C62828' : '#888', fontSize: '1rem', display: 'flex', alignItems: 'center', gap: 6 }}>
                {attentionUnresolved ? <><AlertTriangle size={18} /> ⚠ Cần thầy cô chú ý</> : <><CheckCircle size={18} /> Đã xử lý</>}
              </div>
              <ul style={{ margin: '6px 0 0', paddingLeft: 20, color: attentionUnresolved ? '#B71C1C' : '#888', fontSize: '0.88rem' }}>
                {zeroCount > 0 && <li><strong>{zeroCount} bài</strong> không tự viết tay (ảnh chụp màn hình / lời giải in sẵn / ảnh AI tạo) — đã cho 0 điểm</li>}
                {suspectCount > 0 && <li><strong>{suspectCount} bài</strong> nghi không tự viết tay</li>}
                {activeFlags.length > 0 && <li><strong>{activeFlags.length} cặp</strong> nghi chép bài</li>}
                {dismissedFlags.length > 0 && <li style={{ color: '#888' }}><strong>{dismissedFlags.length} cặp</strong> đã xác nhận không chép</li>}
              </ul>
            </>
          )}
          {hwRows.length > 0 && (
            <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
              {hwRows.map(({ s, kind, reason }) => {
                const confirmed = s.handwriting_verdict === 'not_handwritten';
                return (
                  <div key={`hw-${s.submission_id}`} style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: '0.84rem', padding: '6px 8px', background: 'white', borderRadius: 8, color: '#333', border: '1px solid #F5C6C6' }}>
                    <span style={{ flex: 1, minWidth: 240 }} title={reason}>
                      <strong style={{ color: '#C62828' }}>{s.full_name}</strong>
                      {' · '}<span style={{ color: kind === 'zero' ? '#C62828' : '#E65100', fontWeight: 700 }}>
                        {kind === 'zero' ? 'Không tự viết tay · 0đ' : 'Nghi không tự viết tay'}
                      </span>
                      {reason && <>{' · '}{reason.length > 160 ? reason.slice(0, 160) + '…' : reason}</>}
                    </span>
                    <button className="btn btn-secondary btn-sm" style={{ whiteSpace: 'nowrap' }} onClick={() => openStudent(s)}>
                      <Eye size={13} /> Xem bài
                    </button>
                    {confirmed ? (
                      <span style={{ background: '#C62828', color: 'white', fontWeight: 700, fontSize: '0.72rem', padding: '3px 9px', borderRadius: 99, whiteSpace: 'nowrap' }}>
                        GV ĐÃ XÁC NHẬN · 0đ
                      </span>
                    ) : (
                      <button className="btn btn-sm" disabled={busyAction === `hw-${s.submission_id}`} style={{ background: '#C62828', color: 'white', border: 'none', fontWeight: 700, whiteSpace: 'nowrap' }} onClick={() => setHandwriting(s, 'not_handwritten')}>
                        Đúng, không tự viết tay
                      </button>
                    )}
                    <button className="btn btn-ghost btn-sm" disabled={busyAction === `hw-${s.submission_id}`} style={{ whiteSpace: 'nowrap' }} onClick={() => setHandwriting(s, 'handwritten')}
                      title="Bài tự viết tay → khôi phục điểm">
                      Bài tự viết tay
                    </button>
                  </div>
                );
              })}
            </div>
          )}
          {copyFlags.length > 0 && (activeFlags.length + aiClearedFlags.length) > 0 && (
            <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
              {[...activeFlags, ...aiClearedFlags].map((f) => {
                const cleared = f.ai_verdict === 'no';
                return (
                  <div key={f.id} style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: '0.84rem', padding: '6px 8px', background: cleared ? '#F7F7F7' : 'white', borderRadius: 8, color: cleared ? '#999' : '#333', border: cleared ? '1px solid #EEE' : '1px solid #F5C6C6' }}>
                    <span style={{ flex: 1, minWidth: 240 }}>
                      <strong style={{ color: cleared ? '#999' : '#C62828' }}>{subName(f.sub_a, f.name_a)} ↔ {subName(f.sub_b, f.name_b)}</strong>
                      {' · '}{Math.round((f.score || 0) * 100)}%
                      {' · '}{(f.reasons || []).slice(0, 2).join('; ')}{(f.reasons || []).length > 2 ? '; …' : ''}
                      {' · '}<span style={{ color: cleared ? '#999' : f.ai_verdict === 'yes' ? '#C62828' : '#6A1B9A', fontWeight: f.ai_verdict === 'yes' ? 700 : undefined }}>
                        {cleared ? 'AI cho là không chép' : `AI: ${aiVerdictText(f)}`}
                      </span>
                    </span>
                    <button className="btn btn-secondary btn-sm" style={{ whiteSpace: 'nowrap' }} onClick={() => setCompare(f)}>
                      <Columns2 size={13} /> So sánh 2 bài
                    </button>
                    {f.confirmed ? (
                      <>
                        <span style={{ background: '#C62828', color: 'white', fontWeight: 700, fontSize: '0.72rem', padding: '3px 9px', borderRadius: 99, whiteSpace: 'nowrap' }}>
                          ĐÃ XÁC NHẬN CHÉP · 0đ
                        </span>
                        {(!hasCopyZero(rosterBySub.get(f.sub_a)) || !hasCopyZero(rosterBySub.get(f.sub_b))) && (
                          <button className="btn btn-sm" disabled={busyAction === `copy-${f.id}`} style={{ background: '#C62828', color: 'white', border: 'none', fontWeight: 700, whiteSpace: 'nowrap' }} onClick={() => confirmCopyFlag(f)}>
                            Xác nhận lại
                          </button>
                        )}
                        <button className="btn btn-ghost btn-sm" disabled={busyAction === `copy-${f.id}`} style={{ whiteSpace: 'nowrap' }} onClick={() => unconfirmCopyFlag(f)}>
                          Bỏ xác nhận
                        </button>
                      </>
                    ) : (
                      <button className="btn btn-sm" disabled={busyAction === `copy-${f.id}`} style={{ background: '#C62828', color: 'white', border: 'none', fontWeight: 700, whiteSpace: 'nowrap' }} onClick={() => confirmCopyFlag(f)}>
                        Xác nhận chép bài
                      </button>
                    )}
                    <button className="btn btn-ghost btn-sm" disabled={busyAction === `copy-${f.id}`} style={{ whiteSpace: 'nowrap' }} onClick={() => dismissCopyFlag(f)}>
                      <ShieldOff size={13} /> Không phải chép
                    </button>
                  </div>
                );
              })}
            </div>
          )}
          {/* Mục đã xử lý (hiện mờ, cuối danh sách): bài GV xác nhận tự viết tay, cặp GV xác nhận không chép */}
          {(hwHandledRows.length > 0 || dismissedFlags.length > 0) && (
            <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
              {hwHandledRows.map(({ s, verdict }) => (
                <div key={`hwok-${s.submission_id}`} style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: '0.84rem', padding: '6px 8px', background: '#F7F7F7', borderRadius: 8, color: '#999', border: '1px solid #EEE' }}>
                  <span style={{ flex: 1, minWidth: 240 }}>
                    <strong style={{ color: '#999' }}>{s.full_name}</strong>
                  </span>
                  {verdict === 'handwritten' ? (
                    <span style={{ background: '#E8F5E9', color: '#2E7D32', fontWeight: 700, fontSize: '0.72rem', padding: '3px 9px', borderRadius: 99, whiteSpace: 'nowrap' }}>
                      ✓ Đã xác nhận bài tự viết tay
                    </span>
                  ) : (
                    <span style={{ background: '#C62828', color: 'white', fontWeight: 700, fontSize: '0.72rem', padding: '3px 9px', borderRadius: 99, whiteSpace: 'nowrap' }}>
                      Đã xác nhận không tự viết tay · 0đ
                    </span>
                  )}
                  <button className="btn btn-secondary btn-sm" style={{ whiteSpace: 'nowrap' }} onClick={() => openStudent(s)}>
                    <Eye size={13} /> Xem bài
                  </button>
                  <button className="btn btn-ghost btn-sm" disabled={busyAction === `hw-${s.submission_id}`} style={{ whiteSpace: 'nowrap' }} onClick={() => setHandwriting(s, verdict === 'handwritten' ? 'not_handwritten' : 'handwritten')}
                    title={verdict === 'handwritten' ? 'Đổi ý: bài không tự viết tay → 0 điểm' : 'Đổi ý: bài tự viết tay → khôi phục điểm'}>
                    {verdict === 'handwritten' ? 'Đổi: không tự viết tay' : 'Đổi: bài tự viết tay'}
                  </button>
                </div>
              ))}
              {dismissedFlags.map((f) => (
                <div key={f.id} style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: '0.84rem', padding: '6px 8px', background: '#F7F7F7', borderRadius: 8, color: '#999', border: '1px solid #EEE' }}>
                  <span style={{ flex: 1, minWidth: 240 }}>
                    <strong style={{ color: '#999' }}>{subName(f.sub_a, f.name_a)} ↔ {subName(f.sub_b, f.name_b)}</strong>
                    {' · '}{Math.round((f.score || 0) * 100)}%
                    {' · '}{(f.reasons || []).slice(0, 2).join('; ')}{(f.reasons || []).length > 2 ? '; …' : ''}
                  </span>
                  <span style={{ background: '#E8F5E9', color: '#2E7D32', fontWeight: 700, fontSize: '0.72rem', padding: '3px 9px', borderRadius: 99, whiteSpace: 'nowrap' }}>
                    ✓ Đã xác nhận không chép bài
                  </span>
                  <button className="btn btn-secondary btn-sm" style={{ whiteSpace: 'nowrap' }} onClick={() => setCompare(f)}>
                    <Columns2 size={13} /> So sánh 2 bài
                  </button>
                  <button className="btn btn-ghost btn-sm" disabled={busyAction === `copy-${f.id}`} style={{ whiteSpace: 'nowrap' }} onClick={() => undismissCopyFlag(f)}>
                    Mở lại cờ
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
      {/* Mục "Nhận xét": tổng quan điểm, phổ điểm, nhận xét ngắn từng học sinh — thay cho bảng danh sách */}
      {effFilter === 'review' ? (
        <div style={{ marginTop: 12 }}><HomeworkReport hw={hw} roster={roster} onSaveMarks={saveMarks} onSaveInfo={saveReportInfo} /></div>
      ) : (
      <div className="table-wrap" style={{ marginTop: 12 }}>
        <table className="table-cards">
          <thead>
            <tr>
              <th>Học sinh</th>
              <th>Trạng thái</th>
              <th>Nộp lúc</th>
              <th>Bài làm</th>
              <th>Điểm</th>
              <th style={{ textAlign: 'right' }}>Thao tác</th>
            </tr>
          </thead>
          <tbody>
            {visibleRoster.map((s: any) => {
              const submitted = !!s.submission_id;
              const sc = submitted && s.score !== null ? scoreColor(s.score, hw.max_score) : null;
              const fileUrls = submitted ? submissionFileUrls(s) : [];
              const graded = submitted ? gradedPageUrls(s.graded_pages) : [];
              const review = submitted ? gradedReview(s.graded_pages) : null;
              const at = submitted ? new Date(s.submitted_at) : null;
              const att = attention.get(s.student_id);
              return (
                <tr key={s.student_id} style={att ? { background: '#FFF1F1' } : undefined}>
                  <td className="tc-main" style={att ? { borderLeft: '4px solid #C62828' } : undefined}>
                    <strong>{s.full_name}</strong><div style={{ fontSize: '0.76rem', color: '#999' }}>{s.username}</div>
                    {att && (
                      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 3, marginTop: 4 }}>
                        {att.zero && (
                          <span title={att.zero} style={{ background: '#C62828', color: 'white', fontWeight: 700, fontSize: '0.7rem', padding: '2px 8px', borderRadius: 99, whiteSpace: 'nowrap' }}>
                            Không tự viết tay · 0đ{!hw.is_overdue && <span style={{ fontWeight: 400, opacity: 0.9, marginLeft: 4 }}>(HS thấy sau hạn nộp)</span>}
                          </span>
                        )}
                        {att.suspect && (
                          <span title={review?.note || 'Một lần AI chấm nghi bài không tự viết tay — vẫn giữ điểm, thầy cô xem lại'}
                            style={{ background: '#FFF3E0', color: '#E65100', border: '1px solid #FFB74D', fontWeight: 700, fontSize: '0.7rem', padding: '1px 8px', borderRadius: 99, whiteSpace: 'nowrap' }}>
                            Nghi không tự viết tay
                          </span>
                        )}
                        {att.copies.map((f) => {
                          const other = f.sub_a === s.submission_id ? subName(f.sub_b, f.name_b) : subName(f.sub_a, f.name_a);
                          if (f.confirmed) {
                            if (hasCopyZero(s)) {
                              return (
                                <button key={f.id} type="button" onClick={() => setCompare(f)} title={`Đã xác nhận chép bài cùng ${other}\n→ Bấm để so sánh 2 bài`}
                                  style={{ background: '#C62828', color: 'white', border: 'none', fontWeight: 700, fontSize: '0.7rem', padding: '2px 8px', borderRadius: 99, cursor: 'pointer', whiteSpace: 'nowrap' }}>
                                  Chép bài · 0đ
                                </button>
                              );
                            }
                            return (
                              <button key={f.id} type="button" onClick={() => setCompare(f)} title={`Từng xác nhận chép cùng ${other}, học sinh đã nộp lại bài mới\n→ Bấm để so sánh 2 bài`}
                                style={{ background: 'white', color: '#C62828', border: '1.5px solid #C62828', fontWeight: 700, fontSize: '0.7rem', padding: '1px 8px', borderRadius: 99, cursor: 'pointer', whiteSpace: 'nowrap' }}>
                                Đã nộp lại (cờ chép cũ: {other})
                              </button>
                            );
                          }
                          return (
                            <button key={f.id} type="button" onClick={() => setCompare(f)} title={(f.reasons || []).join('\n') + '\n→ Bấm để so sánh 2 bài'}
                              style={{ background: 'white', color: '#C62828', border: '1.5px solid #C62828', fontWeight: 700, fontSize: '0.7rem', padding: '1px 8px', borderRadius: 99, cursor: 'pointer', whiteSpace: 'nowrap' }}>
                              Nghi chép: {other} ({Math.round((f.score || 0) * 100)}%){f.ai_verdict === 'yes' ? ' · AI xác nhận' : ''}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </td>
                  <td data-label="Trạng thái">
                    {submitted
                      ? <>
                          <span className="badge badge-green" style={{ whiteSpace: 'nowrap' }}><CheckCircle size={10} style={{ marginRight: 4 }} />Đã nộp</span>
                          {s.submitted_by && <div style={{ fontSize: '0.7rem', color: '#6A1B9A', marginTop: 3, whiteSpace: 'nowrap' }} title={s.submitted_by_name ? `Nộp hộ bởi ${s.submitted_by_name}` : undefined}>GV nộp hộ</div>}
                        </>
                      : isOverdue
                        ? <span className="badge badge-red" style={{ whiteSpace: 'nowrap' }}><XCircle size={10} style={{ marginRight: 4 }} />Chưa nộp bài</span>
                        : <span className="badge badge-gray">Chưa nộp</span>}
                  </td>
                  <td data-label="Nộp lúc" className={at ? undefined : 'tc-hide'} style={{ fontSize: '0.8rem', color: '#777', whiteSpace: 'nowrap' }}>
                    {at ? (
                      <div>
                        {at.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' })} · {at.toLocaleDateString('vi-VN', { day: '2-digit', month: '2-digit' })}
                        <div style={{ fontSize: '0.7rem', color: '#aaa' }}>Lần {s.submit_count || 1}{hw.max_attempts ? `/${hw.max_attempts}` : ''}</div>
                      </div>
                    ) : '—'}
                  </td>
                  <td data-label="Bài làm" className={submitted ? undefined : 'tc-hide'}>
                    {graded.length > 0 ? (
                      <button className="btn btn-ghost btn-sm" style={{ whiteSpace: 'nowrap', color: '#C62828' }} onClick={() => openStudent(s)}
                        title={review?.needs_teacher ? (review.note || 'Hai lần AI chấm lệch nhau nhiều — nên xem lại') : 'Ảnh bài làm đã chấm bút đỏ (đã xoay, sắp đúng thứ tự trang)'}>
                        <Eye size={13} /> Xem bài chấm
                        {review?.needs_teacher && <AlertTriangle size={13} color="#E65100" />}
                      </button>
                    ) : fileUrls.length > 0 ? (
                      <button className="btn btn-ghost btn-sm" style={{ whiteSpace: 'nowrap' }} onClick={() => openStudent(s)}>
                        <Eye size={13} /> Xem bài{fileUrls.length > 1 ? ` (${fileUrls.length})` : ''}
                      </button>
                    ) : submitted && s.structured_answers ? (
                      <span style={{ fontSize: '0.78rem', color: '#6A1B9A' }}>Đã làm bài</span>
                    ) : '—'}
                  </td>
                  <td data-label="Điểm" className={submitted || isOverdue ? undefined : 'tc-hide'} style={{ whiteSpace: 'nowrap' }}>
                    {submitted ? (
                      s.score !== null ? (
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                          <span style={{ background: sc?.bg, color: sc?.color, padding: '3px 10px', borderRadius: 99, fontWeight: 700, fontSize: '0.88rem' }}>
                            {s.score}/{hw.max_score}
                          </span>
                          {s.graded_by_ai
                            ? <span title="AI chấm" style={{ color: '#6A1B9A', display: 'inline-flex' }}><Bot size={14} /></span>
                            : <span title="Giáo viên chấm" style={{ fontSize: '0.68rem', color: '#1565C0', fontWeight: 700 }}>GV</span>}
                          {/* Đang chấm lại: vẫn hiện điểm cũ, báo rõ để giáo viên biết chưa phải điểm mới */}
                          {['pending', 'grading', 'scheduled'].includes(s.grading_status) && (
                            <span title="Điểm đang hiện là điểm cũ, sẽ tự cập nhật khi chấm xong" style={{ color: '#1565C0', fontSize: '0.76rem', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                              <Clock size={12} /> {s.grading_status === 'grading' ? 'Đang chấm lại...' : 'Chờ chấm lại'}
                            </span>
                          )}
                          {s.grading_status === 'failed' && <span style={{ color: '#C62828', fontSize: '0.76rem' }}>Chấm lại lỗi — điểm cũ</span>}
                        </span>
                      ) : s.grading_status === 'scheduled' ? (
                        <span title="Chờ đợt chấm gom (tối 21h30 / trước hạn nộp / giáo viên bấm Chấm ngay)" style={{ color: '#6A1B9A', fontSize: '0.8rem', display: 'inline-flex', alignItems: 'center', gap: 4, whiteSpace: 'nowrap' }}>
                          <Clock size={12} /> {hw.soon_grading_at ? 'Sắp chấm' : `Chờ chấm ${hw.next_grading_at ? new Date(hw.next_grading_at).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' }) : ''}`}
                        </span>
                      ) : (s.grading_status === 'pending' || s.grading_status === 'grading') ? (
                        <span style={{ color: '#1565C0', fontSize: '0.82rem', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                          <Bot size={12} /> Đang chấm...
                        </span>
                      ) : s.grading_status === 'failed' ? (
                        <span style={{ color: '#C62828', fontSize: '0.82rem' }}>Chấm lỗi</span>
                      ) : <span style={{ color: '#ccc' }}>Chưa chấm</span>
                    ) : isOverdue ? (
                      // Quá hạn không nộp → 0 điểm (khớp cách tính điểm TB & xếp hạng)
                      <span style={{ background: '#FFEBEE', color: '#C62828', padding: '3px 10px', borderRadius: 99, fontWeight: 700, fontSize: '0.88rem' }}>
                        0/{hw.max_score}
                      </span>
                    ) : <span style={{ color: '#ccc' }}>—</span>}
                  </td>
                  <td className="tc-actions">
                    <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end', flexWrap: 'nowrap' }}>
                      {submitted && (
                        <button className="btn btn-secondary btn-sm" style={{ whiteSpace: 'nowrap' }} onClick={() => openGrade({ ...s, id: s.submission_id })}>
                          <Star size={13} /> {s.score !== null ? 'Sửa điểm' : 'Chấm'}
                        </button>
                      )}
                      {submitted && aiGradable && (fileUrls.length > 0 || s.structured_answers) && (
                        <button className="btn btn-ghost btn-sm" onClick={() => regrade(s.submission_id)} disabled={regrading === s.submission_id} title="Chấm lại bằng AI" aria-label="Chấm lại bằng AI">
                          <Bot size={14} style={{ color: '#6A1B9A' }} />
                          {regrading === s.submission_id && '...'}
                        </button>
                      )}
                      <button className="btn btn-ghost btn-sm" style={{ whiteSpace: 'nowrap' }} onClick={() => setSubmitFor(s)}
                        title={submitted ? 'Nộp lại hộ học sinh (chụp ảnh / chọn file)' : 'Nộp hộ học sinh (chụp ảnh / chọn file)'}
                        aria-label={submitted ? 'Nộp lại hộ học sinh' : 'Nộp hộ học sinh'}>
                        <Camera size={14} />{!submitted && ' Nộp hộ'}
                      </button>
                    </div>
                  </td>
                </tr>
              );
            })}
            {roster.length === 0 && (
              <tr><td colSpan={6} style={{ textAlign: 'center', color: '#999', padding: '2rem' }}>Lớp chưa có học sinh</td></tr>
            )}
            {roster.length > 0 && visibleRoster.length === 0 && (
              <tr><td colSpan={6} style={{ textAlign: 'center', color: '#999', padding: '2rem' }}>Không có học sinh nào trong nhóm lọc này</td></tr>
            )}
          </tbody>
        </table>
      </div>
      )}

      {/* Grade Modal */}
      <Modal open={gradeModal} onClose={() => !loading && setGradeModal(false)} title={`Chấm điểm: ${grading?.full_name}`}
        footer={<><button className="btn btn-ghost" onClick={() => setGradeModal(false)} disabled={loading}>Hủy</button><button className="btn btn-primary" onClick={saveGrade} disabled={loading}>{loading ? 'Đang lưu...' : 'Lưu điểm'}</button></>}>
        <div className="form-group">
          <label className="label">Điểm (tối đa {hw.max_score})</label>
          <input className="input" type="text" inputMode="decimal" placeholder={`0 – ${hw.max_score}`} value={gradeForm.score} onChange={(e) => setGradeForm({ ...gradeForm, score: e.target.value })} />
        </div>
        <div className="form-group">
          <label className="label">Nhận xét</label>
          <textarea className="input" rows={4} placeholder="Nhận xét về bài làm..." value={gradeForm.feedback} onChange={(e) => setGradeForm({ ...gradeForm, feedback: e.target.value })} />
        </div>
        {!!grading?.graded_by_ai && (
          <div className="form-group" style={{ background: '#F3E5F5', borderRadius: 8, padding: '0.6rem 0.75rem' }}>
            <label className="label" style={{ display: 'flex', alignItems: 'center', gap: 6 }}><Bot size={14} /> Vì sao sửa điểm AI? (tuỳ chọn — AI sẽ học để lần sau chấm đúng hơn)</label>
            <textarea className="input" rows={2} placeholder={'Vd: Hình vẽ tay không cần đúng tỉ lệ, chỉ cần đúng quan hệ các điểm.\nVd: Thiếu điều kiện x ≠ 0 chỉ trừ 0,25đ, không trừ cả ý.'}
              value={gradeForm.lesson} onChange={(e) => setGradeForm({ ...gradeForm, lesson: e.target.value })} />
            <div style={{ display: 'flex', gap: 14, marginTop: 6, fontSize: '0.8rem', flexWrap: 'wrap' }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                <input type="radio" checked={gradeForm.lessonScope === 'homework'} onChange={() => setGradeForm({ ...gradeForm, lessonScope: 'homework' })} /> Chỉ áp dụng cho bài tập này
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                <input type="radio" checked={gradeForm.lessonScope === 'all'} onChange={() => setGradeForm({ ...gradeForm, lessonScope: 'all' })} /> Áp dụng cho mọi bài tập
              </label>
            </div>
          </div>
        )}
        {grading && submissionFileUrls(grading).length > 0 && (
          <button className="btn btn-ghost btn-sm" onClick={() => setViewFiles(submissionFileUrls(grading))}>
            <Eye size={13} /> Xem bài nộp{submissionFileUrls(grading).length > 1 ? ` (${submissionFileUrls(grading).length})` : ''}
          </button>
        )}
        {grading?.structured_answers && (
          <StructuredAnswerReview
            partsConfig={hw.parts_config}
            hsaConfig={hw.exam_type === 'hsa' ? hw.hsa_config : undefined}
            structuredAnswers={grading.structured_answers}
          />
        )}
        {grading?.grading_details && <GradingDetails details={grading.grading_details} />}
      </Modal>

      {/* Nộp hộ học sinh */}
      <SubmitForStudentModal open={!!submitFor} onClose={() => setSubmitFor(null)} homeworkId={id!} student={submitFor}
        resubmit={!!submitFor?.submission_id} onDone={() => fetchHw()} />

      {/* Sổ kinh nghiệm chấm AI của bài tập */}
      <Modal open={lessonsOpen} onClose={() => setLessonsOpen(false)} title="Kinh nghiệm chấm AI"
        footer={<button className="btn btn-ghost" onClick={() => setLessonsOpen(false)}>Đóng</button>}>
        <div style={{ fontSize: '0.82rem', color: '#555', lineHeight: 1.6 }}>
          AI không tự nhớ giữa các lần chấm, nên những dòng dưới đây được gửi kèm mỗi lần chấm. Thêm kinh nghiệm bằng cách
          <strong> Sửa điểm</strong> một bài AI đã chấm và ghi lý do.
        </div>
        <div style={{ fontWeight: 700, margin: '12px 0 6px' }}>Thầy cô đã dạy AI</div>
        {!lessonsData ? <div style={{ color: '#999' }}>Đang tải...</div> : lessonsData.lessons.length === 0 ? (
          <div style={{ color: '#999', fontSize: '0.82rem' }}>Chưa có kinh nghiệm nào.</div>
        ) : lessonsData.lessons.map((l: any) => (
          <div key={l.id} style={{ display: 'flex', gap: 8, alignItems: 'flex-start', padding: '6px 8px', background: '#FAFAFA', borderRadius: 6, marginBottom: 6, opacity: l.active ? 1 : 0.5 }}>
            <div style={{ flex: 1, fontSize: '0.82rem' }}>
              {l.lesson}
              <div style={{ fontSize: '0.72rem', color: '#999', marginTop: 2 }}>
                {l.homework_id ? 'Chỉ bài này' : 'Mọi bài tập'} · {l.created_by_name || '—'}{l.context ? ` · ${l.context}` : ''}
              </div>
            </div>
            <button className="btn btn-ghost btn-sm btn-icon" style={{ color: '#C62828' }} disabled={busyAction === `lesson-${l.id}`} onClick={() => removeLesson(l)} title="Xóa kinh nghiệm" aria-label="Xóa kinh nghiệm"><XCircle size={14} /></button>
          </div>
        ))}
        <div style={{ fontWeight: 700, margin: '12px 0 6px' }}>Lỗi nhiều học sinh mắc ở đề này (AI tự thống kê)</div>
        {lessonsData && lessonsData.hints.length === 0 && <div style={{ color: '#999', fontSize: '0.82rem' }}>Chưa đủ bài đã chấm để thống kê.</div>}
        {lessonsData?.hints.map((h, i) => <div key={i} style={{ fontSize: '0.82rem', padding: '3px 0' }}>• {h}</div>)}
        <div style={{ fontSize: '0.72rem', color: '#999', marginTop: 6 }}>Thống kê này để thầy cô tham khảo (lấy từ kết quả AI, chưa được kiểm tra) nên không gửi kèm khi chấm. Muốn AI chấm theo, hãy Sửa điểm bài đó và ghi lý do.</div>
      </Modal>

      {/* File Viewer Modal */}
      {viewFiles && (
        <FileViewer
          key={viewFilesOf ? `goc-${viewFilesOf.student_id}` : 'tai-lieu'}
          files={viewFiles}
          onClose={() => { setViewFiles(null); setViewFilesOf(null); }}
          title={viewFilesOf ? `Bài làm: ${viewFilesOf.full_name}` : undefined}
          headerExtra={viewFilesOf ? navButtons : undefined}
        />
      )}

      {/* So sánh 2 bài nghi chép nhau (ảnh bài gốc, 2 cột) */}
      {compare && (
        <CopyCompare
          key={`copy-${compare.id}`}
          flag={compare}
          subA={rosterBySub.get(compare.sub_a)}
          subB={rosterBySub.get(compare.sub_b)}
          onClose={() => setCompare(null)}
          onDismiss={() => dismissCopyFlag(compare)}
          onConfirm={() => confirmCopyFlag(compare)}
          onUnconfirm={() => unconfirmCopyFlag(compare)}
          onUndismiss={() => undismissCopyFlag(compare)}
        />
      )}

      {/* Xem bài chấm: ảnh bài làm AI đã sửa (đúng thứ tự trang, ✓/✗ từng câu, gạch chỗ sai) */}
      {viewGraded && (
        <FileViewer
          key={`cham-${viewGraded.student_id}`}
          files={gradedPageUrls(viewGraded.graded_pages)}
          onClose={() => setViewGraded(null)}
          title={`Bài chấm: ${viewGraded.full_name} — ${viewGraded.score ?? '?'}/${hw.max_score}`}
          headerExtra={<>
            {navButtons}
            {submissionFileUrls(viewGraded).length > 0 && (
              <button className="btn btn-ghost btn-sm" onClick={() => { const f = submissionFileUrls(viewGraded); setViewFilesOf(viewGraded); setViewGraded(null); setViewFiles(f); }}>Bài gốc</button>
            )}
          </>}
          aside={<GradedAside sub={viewGraded} />}
        />
      )}
    </div>
  );
}

// Cột bên phải khi xem bài chấm: cảnh báo cần xem lại, đối chiếu 2 lần AI chấm, chi tiết từng câu.
function GradedAside({ sub }: { sub: any }) {
  const review = gradedReview(sub.graded_pages);
  const diffs = (review?.comparison || []).filter((c) => Math.abs((c.run1_points ?? 0) - (c.run2_points ?? 0)) > 1e-9 || Math.abs((c.final_points ?? 0) - (c.run1_points ?? 0)) > 1e-9);
  return (
    <div>
      {review && (
        <div style={{ fontSize: '0.8rem', color: '#555', marginBottom: 10 }}>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {review.run1 && <span className="badge badge-gray">Lần 1: {review.run1.score}</span>}
            {review.run2 && <span className="badge badge-gray">Lần 2: {review.run2.score}</span>}
            {/* Chốt luôn là điểm đang lưu của bài (cùng số với tiêu đề) */}
            {review.final && <span className="badge badge-purple">Chốt: {sub.score ?? review.final.score}</span>}
          </div>
          {review.total?.converted && (
            <div style={{ marginTop: 4 }}>
              Tổng các câu {review.total.raw}/{review.total.raw_max} → quy về thang {review.total.max}: <strong>{review.total.score}</strong>
              <span style={{ color: '#E65100' }}> (các câu của bài tập cộng lại được {review.total.raw_max}, không phải {review.total.max} — kiểm tra lại số câu / điểm từng phần)</span>
            </div>
          )}
          {!review.total && review.final && review.final.score !== sub.score && (
            <div style={{ marginTop: 4, color: '#999' }}>Lần 1, Lần 2 của bài chấm cũ là điểm phần AI, chưa quy về thang điểm của bài.</div>
          )}
          {/* Model đã chấm — để đối chiếu bài lệch có phải do chấm bằng model yếu hơn (key hết lượt model mạnh) */}
          <div style={{ marginTop: 4, fontSize: '0.72rem', color: '#999' }}>
            Model: {[...new Set([review.run1?.model, review.run2?.model, review.final?.model].filter(Boolean))].join(', ') || '—'}
            {(review.group_size || 1) > 1 ? ` · chấm chung ${review.group_size} bài/lượt` : ''}
          </div>
          {review.needs_teacher && (
            <div style={{ marginTop: 8, padding: '6px 10px', background: '#FFF3E0', color: '#E65100', borderRadius: 8, display: 'flex', gap: 6, alignItems: 'flex-start' }}>
              <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 2 }} />
              <span>{review.note || 'Hai lần AI chấm lệch nhau nhiều — nên xem lại bài này.'}</span>
            </div>
          )}
          {review.rubric_note && (
            <div style={{ marginTop: 8, color: '#555' }}><strong>Cách chia điểm AI tự đặt:</strong> {review.rubric_note}</div>
          )}
          {review.skipped && (
            <div style={{ marginTop: 8, color: '#2E7D32' }}>Hai lần chấm khớp nhau ở mọi ý — không cần đối chiếu thêm.</div>
          )}
          {diffs.length > 0 && (
            <details style={{ marginTop: 8 }}>
              <summary style={{ cursor: 'pointer', fontWeight: 600 }}>Đối chiếu 2 lần chấm ({diffs.length} ý lệch)</summary>
              {diffs.map((c, i) => (
                <div key={i} style={{ marginTop: 6, padding: '6px 8px', background: '#FAFAFA', borderRadius: 6 }}>
                  <strong>{c.question}</strong>: lần 1 {c.run1_points} · lần 2 {c.run2_points} → chốt {c.final_points}
                  <div style={{ color: '#666', marginTop: 2 }}>{c.analysis}</div>
                </div>
              ))}
            </details>
          )}
        </div>
      )}
      <GradingDetails details={sub.grading_details} />
    </div>
  );
}
