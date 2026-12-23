import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import api from '../../lib/api';
import Modal from '../../components/Modal';
import FileViewer from '../../components/FileViewer';
import GradingDetails from '../../components/GradingDetails';
import PartsEditor from '../../components/PartsEditor';
import HsaEditor from '../../components/HsaEditor';
import { toast } from '../../components/Toast';
import useIsMobile from '../../lib/useIsMobile';
import { matchesNameSearch } from '../../lib/vietnameseName';
import { currentSchoolYear, schoolYearOptions, yearsIn } from '../../lib/schoolYear';
import {
  emptyPartsConfig, normalizePartsConfig, computeMaxScore, anyPartEnabled, emptyHsaConfig, parseHsaConfig, hsaMaxScore,
  PART_LABELS, PART_ORDER, type PartsConfig, type HsaConfig, type ExamType,
} from '../../lib/homeworkParts';
import { Plus, Edit, Trash2, Eye, EyeOff, FileText, Upload, RefreshCw, Download, Bot, ClipboardCheck, Search, X, ChevronLeft } from 'lucide-react';

// Trang "Thi thử" của admin:
//  - Bài làm: danh sách khách vãng lai đã thi (thông tin học sinh + điểm), xem bài, chấm lại, xuất Excel.
//  - Đề thi: soạn đề bằng đúng bộ công cụ của bài tập (đề PDF, đáp án, các phần / HSA, thời gian làm bài).

type Tab = 'attempts' | 'exams' | 'info';
const fmtTime = (iso?: string) => (iso ? new Date(iso).toLocaleString('vi-VN', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit', year: 'numeric' }) : '—');

function scoreTone(score: number, max: number) {
  const r = max > 0 ? score / max : 0;
  return r >= 0.8 ? { c: '#2E7D32', b: '#E8F5E9' } : r >= 0.5 ? { c: '#E65100', b: '#FFF3E0' } : { c: '#C62828', b: '#FFEBEE' };
}

function StatusCell({ a }: { a: any }) {
  if (a.score !== null && a.score !== undefined) {
    const t = scoreTone(a.score, a.max_score);
    return <span style={{ fontWeight: 800, color: t.c, background: t.b, borderRadius: 99, padding: '3px 10px', whiteSpace: 'nowrap' }}>{a.score}/{a.max_score}</span>;
  }
  if (a.grading_status === 'pending' || a.grading_status === 'grading') {
    return <span className="badge badge-blue" style={{ whiteSpace: 'nowrap', display: 'inline-flex', alignItems: 'center', gap: 4 }}><Bot size={11} /> Đang chấm</span>;
  }
  if (a.grading_status === 'failed') return <span className="badge badge-red" style={{ whiteSpace: 'nowrap' }}>Chấm lỗi</span>;
  return <span className="badge badge-gray" style={{ whiteSpace: 'nowrap' }}>Chưa chấm</span>;
}

// ── Bài làm ──────────────────────────────────────────────────────────────────
function AttemptsTab({ exams }: { exams: any[] }) {
  const isMobile = useIsMobile(1000);
  const [rows, setRows] = useState<any[] | null>(null);
  const [examId, setExamId] = useState('');
  const [q, setQ] = useState('');
  const [viewFiles, setViewFiles] = useState<string[] | null>(null);
  const [detail, setDetail] = useState<any>(null);
  const [regrading, setRegrading] = useState<number | null>(null);

  const load = async () => {
    try {
      const r = await api.get('/admin/mock-exams/attempts/list', { params: examId ? { exam_id: examId } : {} });
      setRows(r.data);
    } catch (err: any) {
      toast.error(err.response?.data?.message || 'Không thể tải danh sách bài làm');
      setRows([]);
    }
  };
  useEffect(() => {
    let cancelled = false;
    api.get('/admin/mock-exams/attempts/list', { params: examId ? { exam_id: examId } : {} })
      .then((r) => { if (!cancelled) setRows(r.data); })
      .catch((err: any) => {
        if (!cancelled) {
          toast.error(err.response?.data?.message || 'Không thể tải danh sách bài làm');
          setRows([]);
        }
      });
    return () => { cancelled = true; };
  }, [examId]);

  // Còn bài đang chấm → tự làm mới để cập nhật điểm
  useEffect(() => {
    if (!rows?.some((a) => a.grading_status === 'pending' || a.grading_status === 'grading')) return;
    let cancelled = false;
    const t = setInterval(() => {
      api.get('/admin/mock-exams/attempts/list', { params: examId ? { exam_id: examId } : {} })
        .then((r) => { if (!cancelled) setRows(r.data); })
        .catch(() => {});
    }, 8000);
    return () => { cancelled = true; clearInterval(t); };
  }, [rows, examId]);

  const visible = useMemo(() => (rows || []).filter((a) => !q.trim()
    || matchesNameSearch(a.full_name || '', q) || String(a.parent_phone || '').includes(q.replace(/\s/g, ''))
    || matchesNameSearch(a.school || '', q)), [rows, q]);

  const regrade = async (a: any) => {
    setRegrading(a.id);
    try { await api.post(`/admin/mock-exams/attempts/${a.id}/regrade`); toast.success('Đã chấm lại'); load(); }
    catch (err: any) { toast.error(err.response?.data?.message || 'Chấm lại lỗi'); }
    finally { setRegrading(null); }
  };
  const remove = async (a: any) => {
    if (!confirm(`Xóa bài làm của "${a.full_name}"? Không thể khôi phục.`)) return;
    try {
      await api.delete(`/admin/mock-exams/attempts/${a.id}`);
      toast.success('Đã xóa'); load();
    } catch (err: any) {
      toast.error(err.response?.data?.message || 'Không thể xóa bài làm');
    }
  };
  // "Lớp 9A · khối 9 · THCS X" — bỏ phần trống (bài nộp bằng tài khoản HS không có trường/ĐTB/SĐT)
  const classLine = (a: any, sep: string) => [a.class_name ? `Lớp ${a.class_name}` : '', a.grade ? `khối ${a.grade}` : '', a.school].filter(Boolean).join(sep);
  const exportExcel = async () => {
    const XLSX = await import('xlsx');
    const data = visible.map((a, i) => ({
      'STT': i + 1, 'Thời gian nộp': fmtTime(a.submitted_at), 'Họ tên': a.full_name + (a.student_id ? ` (TK ${a.student_username || 'HS'})` : ''), 'Khối': a.grade ?? '', 'Lớp': a.class_name, 'Trường': a.school,
      'ĐTB kì gần nhất': a.gpa, 'SĐT phụ huynh': a.parent_phone, 'Đề thi': a.exam_title,
      ...extraInfoOf(a),
      'Điểm': a.score ?? '', 'Thang điểm': a.max_score, 'Nhận xét': a.feedback || '',
    }));
    const ws = XLSX.utils.json_to_sheet(data);
    ws['!cols'] = [{ wch: 5 }, { wch: 18 }, { wch: 24 }, { wch: 6 }, { wch: 8 }, { wch: 26 }, { wch: 10 }, { wch: 14 }, { wch: 28 }, { wch: 8 }, { wch: 10 }, { wch: 60 }];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Thi thử');
    XLSX.writeFile(wb, `Danh sách thi thử ${new Date().toLocaleDateString('vi-VN').replace(/\//g, '-')}.xlsx`);
  };

  const fileUrls = (a: any) => (a.files || []).map((f: string) => `/uploads/mock_submissions/${f}`);

  return (
    <div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center', marginBottom: 14 }}>
        <select className="input" style={{ maxWidth: 280 }} value={examId} onChange={(e) => setExamId(e.target.value)}>
          <option value="">Tất cả đề thi</option>
          {exams.map((e) => <option key={e.id} value={e.id}>{e.title}</option>)}
        </select>
        <div style={{ position: 'relative', flex: '1 1 220px', maxWidth: 340 }}>
          <Search size={15} style={{ position: 'absolute', left: 11, top: '50%', transform: 'translateY(-50%)', color: '#999' }} />
          <input className="input" style={{ paddingLeft: 34 }} placeholder="Tìm tên, trường, SĐT…" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        <div style={{ marginLeft: 'auto', display: 'flex', gap: 8 }}>
          <button className="btn btn-ghost btn-sm" onClick={load}><RefreshCw size={14} /> Làm mới</button>
          <button className="btn btn-success btn-sm" onClick={exportExcel} disabled={visible.length === 0}><Download size={14} /> Xuất Excel</button>
        </div>
      </div>

      {rows === null ? <div style={{ color: '#999', padding: '2rem', textAlign: 'center' }}>Đang tải…</div>
        : visible.length === 0 ? (
          <div className="card" style={{ textAlign: 'center', color: '#999', padding: '2.5rem' }}>
            <ClipboardCheck size={34} style={{ opacity: 0.35, margin: '0 auto 8px', display: 'block' }} />
            Chưa có bài làm nào{q ? ' khớp tìm kiếm' : ''}.
          </div>
        ) : isMobile ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {visible.map((a) => (
              <div key={a.id} className="card" style={{ padding: '0.9rem' }}>
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontWeight: 700 }}>{a.full_name}<AccountBadge a={a} /></div>
                    <div style={{ fontSize: '0.8rem', color: '#777' }}>{classLine(a, ' · ')}</div>
                    {(a.gpa != null || a.parent_phone) && <div style={{ fontSize: '0.8rem', color: '#777' }}>{[a.gpa != null ? `ĐTB ${a.gpa}` : '', a.parent_phone ? `PH ${a.parent_phone}` : ''].filter(Boolean).join(' · ')}</div>}
                    <div style={{ fontSize: '0.78rem', color: '#999', marginTop: 2 }}>{a.exam_title} · {fmtTime(a.submitted_at)}</div>
                  </div>
                  <StatusCell a={a} />
                </div>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 10 }}>
                  <button className="btn btn-ghost btn-sm" onClick={() => setDetail(a)}><Eye size={13} /> Chi tiết</button>
                  {a.files.length > 0 && <button className="btn btn-ghost btn-sm" onClick={() => setViewFiles(fileUrls(a))}><FileText size={13} /> Bài làm ({a.files.length})</button>}
                  <button className="btn btn-ghost btn-sm" onClick={() => regrade(a)} disabled={regrading === a.id}><RefreshCw size={13} /> Chấm lại</button>
                  <button className="btn btn-ghost btn-sm" style={{ color: '#C62828' }} title="Xóa bài làm" aria-label="Xóa bài làm" onClick={() => remove(a)}><Trash2 size={13} /></button>
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr><th>Học sinh</th><th style={{ whiteSpace: 'nowrap' }}>ĐTB</th><th style={{ whiteSpace: 'nowrap' }}>SĐT phụ huynh</th><th>Đề thi</th><th>Điểm</th><th style={{ whiteSpace: 'nowrap' }}>Nộp lúc</th><th></th></tr>
              </thead>
              <tbody>
                {visible.map((a) => (
                  <tr key={a.id}>
                    {/* Họ tên + lớp/khối/trường gộp 1 ô cho gọn */}
                    <td style={{ minWidth: 180 }}>
                      <div style={{ fontWeight: 700, whiteSpace: 'nowrap' }}>{a.full_name}<AccountBadge a={a} /></div>
                      <div style={{ fontSize: '0.78rem', color: '#888' }}>{classLine(a, ' · ')}</div>
                    </td>
                    <td style={{ whiteSpace: 'nowrap' }}>{a.gpa}</td>
                    <td style={{ whiteSpace: 'nowrap' }}><a href={`tel:${a.parent_phone}`} style={{ color: '#1565C0' }}>{a.parent_phone}</a></td>
                    <td style={{ minWidth: 160, maxWidth: 260 }}>
                      <div title={a.exam_title} style={{ display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden', fontSize: '0.85rem' }}>{a.exam_title}</div>
                    </td>
                    <td style={{ whiteSpace: 'nowrap' }}><StatusCell a={a} /></td>
                    <td style={{ whiteSpace: 'nowrap', color: '#888', fontSize: '0.8rem' }}>{fmtTime(a.submitted_at)}</td>
                    <td style={{ whiteSpace: 'nowrap', textAlign: 'right' }}>
                      <button className="btn btn-ghost btn-sm btn-icon" title="Chi tiết bài làm" aria-label="Chi tiết bài làm" onClick={() => setDetail(a)}><Eye size={15} /></button>
                      {a.files.length > 0 && <button className="btn btn-ghost btn-sm btn-icon" title="Xem bài làm" aria-label="Xem bài làm" onClick={() => setViewFiles(fileUrls(a))}><FileText size={15} /></button>}
                      <button className="btn btn-ghost btn-sm btn-icon" title="Chấm lại bài làm" aria-label="Chấm lại bài làm" onClick={() => regrade(a)} disabled={regrading === a.id}><RefreshCw size={15} /></button>
                      <button className="btn btn-ghost btn-sm btn-icon" title="Xóa bài làm" aria-label="Xóa bài làm" style={{ color: '#C62828' }} onClick={() => remove(a)}><Trash2 size={15} /></button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

      <Modal open={!!detail} onClose={() => setDetail(null)} title={detail ? `Bài làm: ${detail.full_name}` : ''} size="lg">
        {detail && (
          <div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 10, marginBottom: 14 }}>
              {[
                ...(detail.student_id ? [['Tài khoản học sinh', detail.student_username || `#${detail.student_id}`]] : []),
                ['Lớp', detail.class_name], ['Trường', detail.school], ['ĐTB kì gần nhất', detail.gpa],
                ['SĐT phụ huynh', detail.parent_phone], ['Đề thi', detail.exam_title], ['Nộp lúc', fmtTime(detail.submitted_at)],
                ...Object.entries(extraInfoOf(detail)),
              ].filter(([, v]) => v !== '' && v != null).map(([k, v]) => (
                <div key={k} style={{ background: '#FAFAFA', borderRadius: 10, padding: '0.6rem 0.75rem' }}>
                  <div style={{ fontSize: '0.72rem', color: '#999' }}>{k}</div>
                  <div style={{ fontWeight: 600, fontSize: '0.9rem' }}>{v}</div>
                </div>
              ))}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10 }}>
              <StatusCell a={detail} />
              {detail.files.length > 0 && <button className="btn btn-ghost btn-sm" onClick={() => setViewFiles(fileUrls(detail))}><FileText size={13} /> Xem bài làm ({detail.files.length})</button>}
            </div>
            {detail.feedback && <div style={{ fontSize: '0.88rem', lineHeight: 1.6, color: '#444', marginBottom: 8 }}><strong>Nhận xét:</strong> {detail.feedback}</div>}
            <GradingDetails details={detail.grading_details} />
          </div>
        )}
      </Modal>
      {viewFiles && <FileViewer files={viewFiles} onClose={() => setViewFiles(null)} />}
    </div>
  );
}

// ── Đề thi ───────────────────────────────────────────────────────────────────
const emptyForm = {
  title: '', description: '', grade: '', max_score: '10', grading_note: '', exam_type: 'thpt' as ExamType, time_limit_minutes: '', display_order: '0', active: true,
  track: '', section_id: '', solution_video_url: '', school_year: '',
};
// Nhóm đề: lớp 6–12 (chia tiếp theo đề mục Giữa kì I, Cuối kì I…), TSA, HSA, "Mọi khối"
const TRACK_LABEL: Record<string, string> = { tsa: 'TSA', hsa: 'HSA' };
const catOf = (e: any) => (e.track ? String(e.track) : e.grade ? String(e.grade) : 'none');
const catLabel = (c: string) => (TRACK_LABEL[c] || (c === 'none' ? 'Mọi khối' : `Lớp ${c}`));
const CAT_ORDER = [...[6, 7, 8, 9, 10, 11, 12].map(String), 'tsa', 'hsa', 'none'];
const GRADE_OPTIONS = [6, 7, 8, 9, 10, 11, 12];

function ExamsTab({ exams, reload }: { exams: any[]; reload: () => void }) {
  const isMobile = useIsMobile();
  const [modal, setModal] = useState(false);
  const [editing, setEditing] = useState<any>(null);
  const [form, setForm] = useState(emptyForm);
  const [parts, setParts] = useState<PartsConfig>(emptyPartsConfig());
  const [hsa, setHsa] = useState<HsaConfig>(emptyHsaConfig());
  const [files, setFiles] = useState<{ pdf?: File; answer?: File }>({});
  const [saving, setSaving] = useState(false);
  // Lọc: 'all' = xem tất cả (chia mục theo lớp / TSA / HSA), '6'…'12', 'tsa', 'hsa', 'none' (mọi khối)
  const [filter, setFilter] = useState<string>('all');
  const [yearFilter, setYearFilter] = useState<string>('all');
  // Đề mục trong từng lớp (Giữa kì I, Cuối kì I…)
  const [sections, setSections] = useState<any[]>([]);
  const loadSections = () => api.get('/admin/mock-exams/sections')
    .then((r) => setSections(r.data))
    .catch((err: any) => toast.error(err.response?.data?.message || 'Không thể tải danh sách đề mục'));
  useEffect(() => { loadSections(); }, []);
  const sectionsOf = (grade: string | number) => sections.filter((x) => Number(x.grade) === Number(grade));
  const pdfRef = useRef<HTMLInputElement>(null);
  const answerRef = useRef<HTMLInputElement>(null);

  // Thêm đề: điền sẵn nhóm đang xem (lớp / TSA / HSA) và đề mục nếu bấm "+" trong 1 đề mục
  const openCreate = (preset: { section_id?: number } = {}) => {
    const track = filter === 'tsa' || filter === 'hsa' ? filter : '';
    const grade = /^\d+$/.test(filter) ? filter : '';
    setEditing(null);
    setForm({ ...emptyForm, track, grade, section_id: preset.section_id ? String(preset.section_id) : '', exam_type: track === 'hsa' ? 'hsa' : 'thpt', school_year: currentSchoolYear() });
    setParts(emptyPartsConfig()); setHsa(emptyHsaConfig()); setFiles({}); setModal(true);
  };
  const openEdit = (e: any) => {
    setEditing(e);
    setForm({
      title: e.title, description: e.description || '', grade: e.grade ? String(e.grade) : '', max_score: String(e.max_score ?? 10), grading_note: e.grading_note || '',
      exam_type: e.exam_type === 'hsa' ? 'hsa' : 'thpt', time_limit_minutes: e.time_limit_minutes ? String(e.time_limit_minutes) : '',
      display_order: String(e.display_order ?? 0), active: !!e.active,
      track: e.track || '', section_id: e.section_id ? String(e.section_id) : '', solution_video_url: e.solution_video_url || '',
      school_year: e.school_year || '',
    });
    setParts(normalizePartsConfig(e.parts_config));
    setHsa(parseHsaConfig(e.hsa_config) || emptyHsaConfig());
    setFiles({});
    setModal(true);
  };

  const save = async () => {
    if (!form.title.trim()) { toast.error('Cần tiêu đề đề thi'); return; }
    setSaving(true);
    try {
      const body = new FormData();
      Object.entries(form).forEach(([k, v]) => body.append(k, k === 'active' ? (v ? '1' : '0') : String(v)));
      body.append('parts_config', JSON.stringify(parts));
      body.append('hsa_config', JSON.stringify(hsa));
      if (files.pdf) body.append('pdf_file', files.pdf);
      if (files.answer) body.append('answer_file', files.answer);
      if (editing) await api.put(`/admin/mock-exams/${editing.id}`, body);
      else await api.post('/admin/mock-exams', body);
      toast.success(editing ? 'Đã cập nhật đề thi' : 'Đã thêm đề thi');
      setModal(false); reload();
    } catch (err: any) {
      toast.error(err.response?.data?.message || 'Lỗi lưu đề thi');
    } finally { setSaving(false); }
  };

  const toggleActive = async (e: any) => {
    try {
      const body = new FormData(); body.append('active', e.active ? '0' : '1');
      await api.put(`/admin/mock-exams/${e.id}`, body); reload();
    } catch (err: any) {
      toast.error(err.response?.data?.message || 'Không thể cập nhật trạng thái đề thi');
    }
  };
  const remove = async (e: any) => {
    if (!confirm(`Xóa đề "${e.title}"?\n\nToàn bộ ${e.attempt_count || 0} bài làm của đề này cũng bị xóa. Không thể khôi phục.`)) return;
    try {
      await api.delete(`/admin/mock-exams/${e.id}`); toast.success('Đã xóa đề thi'); reload();
    } catch (err: any) {
      toast.error(err.response?.data?.message || 'Không thể xóa đề thi');
    }
  };
  const removeFile = async (kind: 'pdf' | 'answer') => {
    if (!editing || !confirm(kind === 'pdf' ? 'Xóa file đề?' : 'Xóa file đáp án?')) return;
    try {
      await api.delete(`/admin/mock-exams/${editing.id}/files/${kind}`);
      setEditing({ ...editing, ...(kind === 'pdf' ? { pdf_file: null, pdf_name: null } : { answer_file: null, answer_name: null }) });
      reload();
    } catch (err: any) {
      toast.error(err.response?.data?.message || 'Không thể xóa file');
    }
  };

  const addSection = async (grade: string) => {
    const name = prompt(`Tên đề mục mới cho lớp ${grade} (vd: Giữa kì I, Ôn thi vào 10):`);
    if (!name || !name.trim()) return;
    try { await api.post('/admin/mock-exams/sections', { grade, name: name.trim() }); loadSections(); }
    catch (err: any) { toast.error(err.response?.data?.message || 'Không thêm được đề mục'); }
  };
  const renameSection = async (sec: any) => {
    const name = prompt('Đổi tên đề mục:', sec.name);
    if (!name || !name.trim() || name.trim() === sec.name) return;
    try { await api.put(`/admin/mock-exams/sections/${sec.id}`, { name: name.trim() }); loadSections(); }
    catch (err: any) { toast.error(err.response?.data?.message || 'Không thể đổi tên đề mục'); }
  };
  const removeSection = async (sec: any, count: number) => {
    if (!confirm(`Xoá đề mục "${sec.name}"?${count ? `\n\n${count} đề trong mục này KHÔNG bị xoá — chỉ chuyển về "Chưa phân mục".` : ''}`)) return;
    try { await api.delete(`/admin/mock-exams/sections/${sec.id}`); loadSections(); reload(); }
    catch (err: any) { toast.error(err.response?.data?.message || 'Không thể xóa đề mục'); }
  };
  // Đổi chỗ 2 đề mục liền nhau (↑ / ↓)
  const moveSection = async (list: any[], i: number, d: number) => {
    const a = list[i]; const b = list[i + d];
    if (!a || !b) return;
    try {
      await Promise.all([
        api.put(`/admin/mock-exams/sections/${a.id}`, { display_order: i + d + 1 }),
        api.put(`/admin/mock-exams/sections/${b.id}`, { display_order: i + 1 }),
      ]);
      loadSections();
    } catch (err: any) {
      toast.error(err.response?.data?.message || 'Không thể đổi thứ tự đề mục');
    }
  };

  const partSummary = (e: any) => {
    if (e.exam_type === 'hsa') { const c = parseHsaConfig(e.hsa_config); return c ? `HSA · ${c.questions.length} câu` : 'HSA'; }
    const c = normalizePartsConfig(e.parts_config);
    const on = PART_ORDER.filter((k) => (k === 'essay' ? c.essay.enabled : (c as any)[k].enabled));
    return on.length ? on.map((k) => PART_LABELS[k]).join(' · ') : 'Chưa chọn phần';
  };

  // Lọc theo năm học trước khi chia lớp/đề mục để số đếm trên chip khớp năm học đang chọn
  const years = yearsIn(exams);
  const hasBlankYear = exams.some((e) => !e.school_year);
  const filteredExams = exams.filter((e) => (yearFilter === 'all' ? true : yearFilter === '' ? !e.school_year : e.school_year === yearFilter));

  const byCat = new Map<string, any[]>();
  filteredExams.forEach((e) => { const c = catOf(e); byCat.set(c, [...(byCat.get(c) || []), e]); });
  const cats = [...CAT_ORDER, ...[...byCat.keys()].filter((c) => !CAT_ORDER.includes(c))];
  const chips: [string, string, number][] = [
    ['all', 'Tất cả', filteredExams.length],
    ...cats.filter((c) => c !== 'none' || byCat.has('none')).map((c): [string, string, number] => [c, catLabel(c), (byCat.get(c) || []).length]),
  ];
  const isGradeView = /^\d+$/.test(filter);
  const sectionName = (id: number) => sections.find((x) => x.id === id)?.name;

  const examCard = (e: any) => (
    <div key={e.id} className="card" style={{ padding: '1rem 1.1rem', opacity: e.active ? 1 : 0.6, display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8, flexWrap: 'wrap' }}>
        <div style={{ flex: '1 1 180px', minWidth: 0, fontWeight: 800, fontSize: '1rem', color: '#1A1A2E' }}>{e.title}</div>
        {e.school_year && <span className="badge badge-gray">{e.school_year}</span>}
        <span className="badge badge-blue">{catLabel(catOf(e))}</span>
        {!isGradeView && e.section_id && sectionName(e.section_id) && <span className="badge badge-purple">{sectionName(e.section_id)}</span>}
        {!e.active && <span className="badge badge-gray">Đang ẩn</span>}
      </div>
      {e.description && <div style={{ fontSize: '0.82rem', color: '#777', lineHeight: 1.5 }}>{e.description}</div>}
      <div style={{ fontSize: '0.78rem', color: '#6A1B9A', fontWeight: 600 }}>{partSummary(e)}</div>
      <div style={{ fontSize: '0.78rem', color: '#888' }}>
        Thang {e.max_score} điểm{e.time_limit_minutes ? ` · ${e.time_limit_minutes} phút` : ''} · {e.pdf_file ? 'có đề PDF' : 'chưa có đề PDF'} · {e.answer_file ? 'có đáp án' : 'chưa có đáp án'}{e.solution_video_url ? ' · có video chữa' : ''}
      </div>
      <div style={{ fontSize: '0.82rem', fontWeight: 700, color: '#1565C0' }}>{e.attempt_count || 0} bài làm</div>
      <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
        <a className="btn btn-ghost btn-sm" href={`/thi-thu/${e.id}`} target="_blank" rel="noreferrer"><Eye size={13} /> Xem trang thi</a>
        <span style={{ flex: 1 }} />
        <button className="btn btn-ghost btn-sm btn-icon" title={e.active ? 'Ẩn khỏi trang chủ' : 'Hiện trên trang chủ'} aria-label={e.active ? 'Ẩn khỏi trang chủ' : 'Hiện trên trang chủ'} onClick={() => toggleActive(e)}>{e.active ? <EyeOff size={14} /> : <Eye size={14} />}</button>
        <button className="btn btn-ghost btn-sm btn-icon" title="Sửa đề thi" aria-label="Sửa đề thi" onClick={() => openEdit(e)}><Edit size={14} /></button>
        <button className="btn btn-ghost btn-sm btn-icon" title="Xóa đề thi" aria-label="Xóa đề thi" style={{ color: '#C62828' }} onClick={() => remove(e)}><Trash2 size={14} /></button>
      </div>
    </div>
  );
  const grid = (list: any[]) => (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(300px, 100%), 1fr))', gap: 14 }}>{list.map(examCard)}</div>
  );
  const groupTitle = (title: string, n: number, extra?: ReactNode, color = '#2E7D32') => (
    <h3 style={{ margin: '0 0 10px', fontSize: '1.02rem', fontWeight: 800, color, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
      {title}<span style={{ fontSize: '0.8rem', fontWeight: 600, color: '#888' }}>{n} đề</span>{extra}
    </h3>
  );

  // Xem 1 lớp: chia theo đề mục (kể cả mục chưa có đề — để admin thấy và thêm đề), rồi "Chưa phân mục"
  const gradeView = () => {
    const list = byCat.get(filter) || [];
    const secs = sectionsOf(filter);
    const loose = list.filter((e) => !e.section_id || !secs.some((x) => x.id === e.section_id));
    return (
      <>
        {secs.map((sec, i) => {
          const inSec = list.filter((e) => e.section_id === sec.id);
          return (
            <section key={sec.id} style={{ marginBottom: 22, paddingLeft: 10, borderLeft: '4px solid #C8E6C9' }}>
              {groupTitle(sec.name, inSec.length, (
                <span style={{ display: 'inline-flex', gap: 2, marginLeft: 'auto' }}>
                  <button className="btn btn-ghost btn-sm" onClick={() => openCreate({ section_id: sec.id })}><Plus size={13} /> Thêm đề</button>
                  <button className="btn btn-ghost btn-sm btn-icon" title="Đưa đề mục lên" aria-label="Đưa đề mục lên" disabled={i === 0} onClick={() => moveSection(secs, i, -1)}>↑</button>
                  <button className="btn btn-ghost btn-sm btn-icon" title="Đưa đề mục xuống" aria-label="Đưa đề mục xuống" disabled={i === secs.length - 1} onClick={() => moveSection(secs, i, 1)}>↓</button>
                  <button className="btn btn-ghost btn-sm btn-icon" title="Đổi tên đề mục" aria-label="Đổi tên đề mục" onClick={() => renameSection(sec)}><Edit size={13} /></button>
                  <button className="btn btn-ghost btn-sm btn-icon" title="Xóa đề mục" aria-label="Xóa đề mục" style={{ color: '#C62828' }} onClick={() => removeSection(sec, inSec.length)}><Trash2 size={13} /></button>
                </span>
              ))}
              {inSec.length ? grid(inSec) : <div style={{ fontSize: '0.82rem', color: '#aaa', padding: '0.4rem 0 0.6rem' }}>Chưa có đề nào trong mục này.</div>}
            </section>
          );
        })}
        {loose.length > 0 && (
          <section style={{ marginBottom: 22, paddingLeft: 10, borderLeft: '4px solid #EEE' }}>
            {groupTitle('Chưa phân mục', loose.length, undefined, '#888')}
            {grid(loose)}
          </section>
        )}
        <button className="btn btn-ghost btn-sm" onClick={() => addSection(filter)}><Plus size={14} /> Thêm đề mục cho lớp {filter}</button>
      </>
    );
  };
  const visible = cats.filter((c) => (filter === 'all' ? byCat.has(c) : c === filter));

  return (
    <div>
      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', marginBottom: 14 }}>
        {years.length > 0 ? (
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: '0.85rem', color: '#666' }}>
            <span>Năm học:</span>
            <select className="input" style={{ width: 'auto', padding: '0.35rem 0.65rem', fontSize: '0.85rem' }} value={yearFilter} onChange={(e) => setYearFilter(e.target.value)}>
              <option value="all">Tất cả năm học</option>
              {years.map((y) => <option key={y} value={y}>{y}</option>)}
              {hasBlankYear && <option value="">Chưa ghi năm học</option>}
            </select>
          </label>
        ) : <span />}
        <button className="btn btn-primary" onClick={() => openCreate()}><Plus size={16} /> Thêm đề thi thử{filter !== 'all' && filter !== 'none' ? ` ${catLabel(filter).replace('Lớp', 'lớp')}` : ''}</button>
      </div>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 16 }}>
        {chips.map(([c, label, n]) => (
          <button key={c} onClick={() => setFilter(c)}
            className={`btn btn-sm ${filter === c ? 'btn-primary' : 'btn-ghost'}`} style={{ borderRadius: 999 }}>
            {label}{c === 'all' ? '' : ` · ${n}`}
          </button>
        ))}
      </div>
      {isGradeView ? gradeView() : exams.length === 0 ? (
        <div className="card" style={{ textAlign: 'center', color: '#999', padding: '2.5rem' }}>Chưa có đề thi thử nào. Bấm “Thêm đề thi thử” để tạo.</div>
      ) : visible.length === 0 ? (
        <div className="card" style={{ textAlign: 'center', color: '#999', padding: '2rem' }}>
          {filter === 'all' ? 'Không có đề thi thử nào khớp năm học đang chọn.' : `Chưa có đề ${catLabel(filter)} nào. Bấm “Thêm đề thi thử” để tạo.`}
        </div>
      ) : visible.map((c) => (
        <section key={c} style={{ marginBottom: 22 }}>
          {groupTitle(catLabel(c), (byCat.get(c) || []).length)}
          {grid(byCat.get(c) || [])}
        </section>
      ))}

      <Modal open={modal} onClose={() => setModal(false)} title={editing ? 'Sửa đề thi thử' : 'Thêm đề thi thử'} size="xl"
        footer={<>
          <button className="btn btn-ghost" onClick={() => setModal(false)}>Hủy</button>
          <button className="btn btn-primary" onClick={save} disabled={saving}>{saving ? 'Đang lưu…' : editing ? 'Lưu' : 'Thêm đề'}</button>
        </>}>
        <div className="form-group">
          <label className="label">Tiêu đề *</label>
          <input className="input" placeholder="vd: Đề thi thử vào 10 — Toán — Số 1" value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} />
        </div>
        <div className="form-group">
          <label className="label">Đề thuộc</label>
          <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : 'repeat(3, minmax(0, 1fr))', gap: 8 }}>
            <select className="input" value={form.track} onChange={(e) => {
              const track = e.target.value;
              setForm({ ...form, track, section_id: track ? '' : form.section_id, exam_type: track === 'hsa' && !editing ? 'hsa' : form.exam_type });
            }}>
              <option value="">Thi thử theo lớp</option>
              <option value="tsa">TSA — Đánh giá tư duy (Bách khoa)</option>
              <option value="hsa">HSA — Đánh giá năng lực (ĐHQG HN)</option>
            </select>
            {!form.track && (
              <select className="input" value={form.grade} onChange={(e) => setForm({ ...form, grade: e.target.value, section_id: '' })}>
                <option value="">Mọi khối lớp</option>
                {GRADE_OPTIONS.map((g) => <option key={g} value={g}>Lớp {g}</option>)}
              </select>
            )}
            {!form.track && form.grade && (
              <select className="input" value={form.section_id} onChange={(e) => setForm({ ...form, section_id: e.target.value })}>
                <option value="">Chưa phân mục</option>
                {sectionsOf(form.grade).map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
              </select>
            )}
          </div>
          <div style={{ fontSize: '0.72rem', color: '#888', marginTop: 4 }}>
            {form.track ? 'Đề hiện ở mục “' + form.track.toUpperCase() + '” trên trang Thi thử (không theo lớp).'
              : 'Khách chọn lớp → thấy đề của lớp đó, chia theo đề mục (Giữa kì I, Cuối kì I…); đề “Mọi khối lớp” hiện ở mọi lớp.'}
          </div>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : 'minmax(0, 1fr) minmax(0, 2fr)', gap: 12 }}>
          <div className="form-group">
            <label className="label">Năm học</label>
            <select className="input" value={form.school_year} onChange={(e) => setForm({ ...form, school_year: e.target.value })}>
              <option value="">— Không ghi —</option>
              {schoolYearOptions([editing?.school_year, form.school_year]).map((y) => <option key={y} value={y}>{y}</option>)}
            </select>
          </div>
          <div className="form-group">
            <label className="label">Link video chữa đề (YouTube) — khách xem được sau khi nộp bài</label>
            <input className="input" placeholder="https://youtube.com/watch?v=..." value={form.solution_video_url} onChange={(e) => setForm({ ...form, solution_video_url: e.target.value })} />
          </div>
        </div>
        <div className="form-group">
          <label className="label">Mô tả (hiện cho khách)</label>
          <textarea className="input" rows={2} placeholder="vd: Thời gian 90 phút, dành cho học sinh lớp 9" value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
        </div>
        <div className="form-group">
          <label className="label">Kiểu đề</label>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            {([['thpt', 'THPT (mặc định)', 'Trắc nghiệm / Đúng-Sai / Trả lời ngắn / Tự luận, quy đổi về thang điểm.'], ['hsa', 'HSA', 'Mỗi câu Trắc nghiệm hoặc Trả lời ngắn, 1 điểm/câu, không quy đổi.']] as const).map(([k, t, d]) => {
              const on = form.exam_type === k;
              return (
                <button key={k} type="button" onClick={() => setForm({ ...form, exam_type: k })} style={{
                  textAlign: 'left', flex: '1 1 240px', cursor: 'pointer', borderRadius: 10, padding: '8px 12px',
                  border: `1.5px solid ${on ? '#C62828' : '#DDD'}`, background: on ? '#FFF4F4' : 'white',
                }}>
                  <div style={{ fontSize: '0.85rem', fontWeight: 700 }}>{t}</div>
                  <div style={{ fontSize: '0.74rem', color: '#777', marginTop: 3, lineHeight: 1.5 }}>{d}</div>
                </button>
              );
            })}
          </div>
        </div>
        {form.exam_type === 'hsa' ? (
          <div className="form-group">
            <label className="label">Cấu hình câu hỏi (HSA)</label>
            <HsaEditor value={hsa} onChange={setHsa} />
          </div>
        ) : (
          <div className="form-group">
            <label className="label">Các phần của đề</label>
            <div style={{ fontSize: '0.75rem', color: '#888', margin: '2px 0 10px', lineHeight: 1.6 }}>
              Chỉ bật <strong>Tự luận</strong> → khách thấy <strong>2 trang đề song song</strong> và nộp ảnh bài làm bên dưới. Câu nào để trống đáp án → AI đọc từ File đáp án.
            </div>
            <PartsEditor value={parts} onChange={setParts} gradingNote={form.grading_note} onGradingNoteChange={(v) => setForm({ ...form, grading_note: v })} />
          </div>
        )}
        <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : 'repeat(3, minmax(0, 1fr))', gap: 12 }}>
          <div className="form-group">
            <label className="label">Thang điểm</label>
            {form.exam_type === 'hsa'
              ? <div className="input" style={{ background: '#F5F5F5', color: '#666' }}>{hsaMaxScore(hsa)} điểm (= số câu)</div>
              : <input className="input" type="number" min={1} step={0.5} value={form.max_score} onChange={(e) => setForm({ ...form, max_score: e.target.value })} />}
            {form.exam_type === 'thpt' && anyPartEnabled(parts) && (
              <div style={{ fontSize: '0.72rem', color: '#888', marginTop: 4 }}>Tổng điểm các câu: <strong>{computeMaxScore(parts)}</strong></div>
            )}
          </div>
          <div className="form-group">
            <label className="label">Thời gian làm bài (phút)</label>
            <input className="input" type="number" min={1} placeholder="Không giới hạn" value={form.time_limit_minutes} onChange={(e) => setForm({ ...form, time_limit_minutes: e.target.value })} />
          </div>
          <div className="form-group">
            <label className="label">Thứ tự hiển thị</label>
            <input className="input" type="number" min={0} value={form.display_order} onChange={(e) => setForm({ ...form, display_order: e.target.value })} />
          </div>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : 'minmax(0, 1fr) minmax(0, 1fr)', gap: 12 }}>
          {([['pdf', 'File đề (PDF) — khách xem khi làm bài', pdfRef], ['answer', 'File đáp án (PDF) — chỉ để AI chấm, không lộ ra ngoài', answerRef]] as const).map(([kind, label, ref]) => {
            const picked = files[kind];
            const saved = editing && (kind === 'pdf' ? editing.pdf_file : editing.answer_file);
            const savedName = editing && (kind === 'pdf' ? editing.pdf_name : editing.answer_name);
            return (
              <div key={kind} className="form-group">
                <label className="label">{label}</label>
                <div className="dropzone" style={{ padding: '1rem' }} onClick={() => ref.current?.click()}>
                  {picked ? <span style={{ color: '#2E7D32', fontSize: '0.85rem' }}>✓ {picked.name}</span>
                    : <span style={{ fontSize: '0.82rem' }}><Upload size={16} style={{ verticalAlign: 'middle' }} /> {saved ? 'Chọn file mới để thay' : 'Chọn PDF'}</span>}
                </div>
                <input ref={ref} type="file" accept=".pdf" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) setFiles({ ...files, [kind]: f }); e.target.value = ''; }} />
                {saved && !picked && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '0.8rem', marginTop: 6, color: '#555' }}>
                    <FileText size={13} color="#C62828" />
                    <a href={`/uploads/mock/${saved}`} target="_blank" rel="noreferrer" style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: '#1565C0' }}>{savedName || 'Đã có file'}</a>
                    <button type="button" className="btn btn-ghost btn-sm btn-icon" title="Xóa file" aria-label="Xóa file" onClick={() => removeFile(kind)}><X size={13} /></button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: '0.88rem', cursor: 'pointer' }}>
          <input type="checkbox" checked={form.active} onChange={(e) => setForm({ ...form, active: e.target.checked })} />
          Hiện đề này trên trang chủ cho khách thi thử
        </label>
      </Modal>
    </div>
  );
}

export default function MockExamManagement() {
  const [tab, setTab] = useState<Tab>('attempts');
  const [exams, setExams] = useState<any[]>([]);
  const loadExams = () => api.get('/admin/mock-exams')
    .then((r) => setExams(r.data))
    .catch((err: any) => toast.error(err.response?.data?.message || 'Không thể tải danh sách đề thi'));
  useEffect(() => { loadExams(); }, []);
  const totalAttempts = exams.reduce((s, e) => s + (e.attempt_count || 0), 0);

  return (
    <div className="fade-in">
      <Link to="/admin/overview" style={{ display: 'inline-flex', alignItems: 'center', gap: 4, color: '#888', textDecoration: 'none', fontSize: '0.85rem', marginBottom: 6 }}>
        <ChevronLeft size={15} /> Tổng quan
      </Link>
      <h1 className="page-title">Thi thử</h1>
      <p style={{ color: '#888', margin: '-0.5rem 0 1.25rem', fontSize: '0.9rem' }}>
        Khách vãng lai (không cần đăng nhập) chọn khối ở mục “Thi thử” để xem đề, điền thông tin học sinh khi bắt đầu làm; học sinh đã đăng nhập làm luôn không cần điền (nhãn “Tài khoản HS”). Kết quả gửi về đây.
      </p>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, background: '#F0F0F0', borderRadius: 10, padding: 4, marginBottom: 16, width: 'fit-content', maxWidth: '100%' }}>
        {([['attempts', `Bài làm (${totalAttempts})`], ['exams', `Đề thi (${exams.length})`], ['info', 'Thông tin cần điền']] as const).map(([k, l]) => (
          <button key={k} className="btn btn-sm" onClick={() => setTab(k)} style={{
            background: tab === k ? 'white' : 'transparent', color: tab === k ? '#C62828' : '#777', border: 'none',
            boxShadow: tab === k ? '0 2px 6px rgba(0,0,0,0.08)' : 'none',
          }}>{l}</button>
        ))}
      </div>
      {tab === 'attempts' ? <AttemptsTab exams={exams} /> : tab === 'exams' ? <ExamsTab exams={exams} reload={loadExams} /> : <InfoFieldsTab />}
    </div>
  );
}

// Các ô admin tự thêm (extra_info) → { 'Tên ô': giá trị }
function extraInfoOf(a: any): Record<string, string> {
  let list: any[];
  try { list = Array.isArray(a?.extra_info) ? a.extra_info : (a?.extra_info ? JSON.parse(a.extra_info) : []); } catch { list = []; }
  return Object.fromEntries(list.filter((x) => x && x.label).map((x) => [x.label, String(x.value ?? '')]));
}

// ── Tab "Thông tin cần điền": admin chỉnh các ô khách phải điền trước khi làm đề ─────────────────
const FIELD_TYPES: { v: string; l: string }[] = [
  { v: 'text', l: 'Chữ' }, { v: 'phone', l: 'Số điện thoại' }, { v: 'score', l: 'Điểm (0–10)' }, { v: 'number', l: 'Số' },
];
function InfoFieldsTab() {
  const [fields, setFields] = useState<any[] | null>(null);
  const [loadError, setLoadError] = useState('');
  const [saving, setSaving] = useState(false);
  const loadFields = () => {
    setLoadError('');
    setFields(null);
    api.get('/admin/mock-exams/info-fields')
      .then((r) => setFields(r.data))
      .catch((err: any) => {
        const msg = err.response?.data?.message || 'Không tải được cấu hình';
        setLoadError(msg);
        toast.error(msg);
      });
  };
  useEffect(() => { loadFields(); }, []);
  const set = (i: number, patch: any) => setFields((fs) => (fs || []).map((f, j) => (j === i ? { ...f, ...patch } : f)));
  const move = (i: number, d: number) => setFields((fs) => {
    const a = [...(fs || [])]; const j = i + d;
    if (j < 2 || j >= a.length || i < 2) return a; // họ tên + khối luôn đứng đầu
    [a[i], a[j]] = [a[j], a[i]]; return a;
  });
  const save = async () => {
    setSaving(true);
    try { const { data } = await api.put('/admin/mock-exams/info-fields', { fields }); setFields(data.fields); toast.success(data.message); }
    catch (e: any) { toast.error(e?.response?.data?.message || 'Không lưu được'); } finally { setSaving(false); }
  };
  if (loadError) {
    return (
      <div className="card" style={{ maxWidth: 860, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
        <span style={{ color: '#C62828', fontSize: '0.9rem' }}>{loadError}</span>
        <button className="btn btn-outline btn-sm" onClick={loadFields}><RefreshCw size={14} /> Thử lại</button>
      </div>
    );
  }
  if (!fields) return <div style={{ color: '#999' }}>Đang tải…</div>;
  return (
    <div className="card" style={{ maxWidth: 860 }}>
      <div style={{ fontSize: '0.85rem', color: '#666', lineHeight: 1.6, marginBottom: 12 }}>
        Chọn các ô khách phải điền trước khi làm đề thi thử. <strong>Họ tên</strong> và <strong>Khối lớp</strong> luôn bắt buộc (để biết bài của ai và lọc đề theo khối).
        Thêm ô riêng nếu cần (vd: “Facebook phụ huynh”, “Mục tiêu điểm thi”) — câu trả lời hiện trong danh sách bài làm và file Excel.
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {fields.map((f, i) => (
          <div key={f.key} style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', padding: '8px 10px', background: f.enabled ? '#FAFAFA' : '#F3F3F3', borderRadius: 8, opacity: f.enabled ? 1 : 0.6 }}>
            <input className="input" style={{ flex: '1 1 220px', minWidth: 0 }} value={f.label} maxLength={60} onChange={(e) => set(i, { label: e.target.value })} />
            {f.builtin ? (
              <span className="badge badge-gray" style={{ whiteSpace: 'nowrap' }}>Ô có sẵn</span>
            ) : (
              <select className="input" style={{ width: 150 }} value={f.type} onChange={(e) => set(i, { type: e.target.value })}>
                {FIELD_TYPES.map((t) => <option key={t.v} value={t.v}>{t.l}</option>)}
              </select>
            )}
            <label style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: '0.82rem', whiteSpace: 'nowrap' }}>
              <input type="checkbox" checked={!!f.enabled} disabled={f.locked} onChange={(e) => set(i, { enabled: e.target.checked })} /> Hiện
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: '0.82rem', whiteSpace: 'nowrap' }}>
              <input type="checkbox" checked={!!f.required} disabled={f.locked || !f.enabled} onChange={(e) => set(i, { required: e.target.checked })} /> Bắt buộc
            </label>
            {!f.locked && (
              <span style={{ display: 'inline-flex', gap: 2 }}>
                <button className="btn btn-ghost btn-sm btn-icon" title="Đưa ô lên" aria-label="Đưa ô lên" onClick={() => move(i, -1)} disabled={i <= 2}>↑</button>
                <button className="btn btn-ghost btn-sm btn-icon" title="Đưa ô xuống" aria-label="Đưa ô xuống" onClick={() => move(i, 1)} disabled={i >= fields.length - 1}>↓</button>
              </span>
            )}
            {!f.builtin && (
              <button className="btn btn-ghost btn-sm btn-icon" style={{ color: '#C62828' }} title="Xóa ô này" aria-label="Xóa ô này" onClick={() => setFields(fields.filter((_, j) => j !== i))}><Trash2 size={14} /></button>
            )}
          </div>
        ))}
      </div>
      <div style={{ display: 'flex', gap: 8, marginTop: 14, flexWrap: 'wrap' }}>
        <button className="btn btn-ghost btn-sm" onClick={() => setFields([...fields, { key: '', label: 'Ô mới', type: 'text', enabled: true, required: false, builtin: false }])}
          disabled={fields.filter((f) => !f.builtin).length >= 10}>
          <Plus size={14} /> Thêm ô
        </button>
        <button className="btn btn-primary btn-sm" onClick={save} disabled={saving} style={{ marginLeft: 'auto' }}>{saving ? 'Đang lưu…' : 'Lưu'}</button>
      </div>
    </div>
  );
}

// Nhãn cho bài nộp bằng tài khoản học sinh (không phải khách tự điền thông tin)
function AccountBadge({ a }: { a: any }) {
  if (!a.student_id) return null;
  return (
    <span title={`Nộp bằng tài khoản học sinh${a.student_username ? ` ${a.student_username}` : ''}`}
      style={{ marginLeft: 6, fontSize: '0.68rem', fontWeight: 700, color: '#2E7D32', background: '#E8F5E9', borderRadius: 6, padding: '1px 6px', whiteSpace: 'nowrap', verticalAlign: 'middle' }}>
      Tài khoản HS
    </span>
  );
}
