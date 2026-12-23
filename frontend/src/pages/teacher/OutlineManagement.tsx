import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import api from '../../lib/api';
import Modal from '../../components/Modal';
import FileViewer from '../../components/FileViewer';
import { toast } from '../../components/Toast';
import { useAuth } from '../../contexts/AuthContext';
import useIsMobile from '../../lib/useIsMobile';
import { MOCK_GRADES } from '../../lib/mockInfoFields';
import { currentSchoolYear, schoolYearOptions, yearsIn } from '../../lib/schoolYear';
import type { OutlineData, OutlineSection, OutlineVideoData } from '../public/Outline';
import { Plus, Edit, Trash2, Eye, EyeOff, FileText, Upload, X, ChevronLeft, Video, PlayCircle, FileCheck, Link2, ExternalLink } from 'lucide-react';

// Trang "Đề cương" của admin / giáo viên (/admin/outlines, /teacher/outlines): soạn đề cương cho từng lớp 6–12
// gồm nội dung, video bài giảng, đáp án (file PDF / ảnh hoặc link) và video bài chữa (không bắt buộc).
// Đề cương đang hiện → khách vãng lai (mục "Đề cương" ở trang chủ) và học sinh đều xem được.
// Giáo viên chỉ sửa / xoá đề cương do mình tạo; admin sửa được tất cả.

type ManagedOutline = OutlineData & { active: boolean; display_order: number; creator_name: string | null; can_edit: boolean };
type VideoKind = 'lecture_video' | 'solution_video';
type VideoInput = { mode: 'file' | 'link'; link: string; file?: File };

const emptyForm = { title: '', grade: '', section_id: '', school_year: '', content: '', answer_url: '', display_order: '0', active: true };
const emptyVideo = (): VideoInput => ({ mode: 'file', link: '' });
const videoInputOf = (v: OutlineVideoData): VideoInput => (v && !v.is_file ? { mode: 'link', link: v.url } : emptyVideo());
const MAX_ANSWER_FILES = 10;

function VideoField({ label, hint, saved, value, onChange, onRemoveSaved }: {
  label: string; hint: string; saved: OutlineVideoData; value: VideoInput; onChange: (v: VideoInput) => void; onRemoveSaved?: () => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const tab = (mode: VideoInput['mode'], text: string) => (
    <button type="button" className="btn btn-sm" onClick={() => onChange({ ...value, mode })} style={{
      background: value.mode === mode ? 'white' : 'transparent', color: value.mode === mode ? '#C62828' : '#777', border: 'none',
      boxShadow: value.mode === mode ? '0 2px 6px rgba(0,0,0,0.08)' : 'none',
    }}>{text}</button>
  );
  return (
    <div className="form-group">
      <label className="label">{label}</label>
      <div style={{ display: 'inline-flex', gap: 4, background: '#F0F0F0', borderRadius: 10, padding: 3, marginBottom: 8 }}>
        {tab('file', 'Tải file video')}{tab('link', 'Dán link (YouTube…)')}
      </div>
      {value.mode === 'file' ? (
        <>
          <div className="dropzone" style={{ padding: '1rem' }} onClick={() => ref.current?.click()}>
            {value.file ? <span style={{ color: '#2E7D32', fontSize: '0.85rem' }}>✓ {value.file.name}</span>
              : <span style={{ fontSize: '0.82rem' }}><Upload size={16} style={{ verticalAlign: 'middle' }} /> {saved?.is_file ? 'Chọn video mới để thay' : 'Chọn file video (tối đa 500MB)'}</span>}
          </div>
          <input ref={ref} type="file" accept="video/*" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) onChange({ ...value, file: f }); e.target.value = ''; }} />
        </>
      ) : (
        <input className="input" placeholder="https://www.youtube.com/watch?v=…" value={value.link} onChange={(e) => onChange({ ...value, link: e.target.value, file: undefined })} />
      )}
      {saved && !value.file && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '0.8rem', marginTop: 6, color: '#555' }}>
          {saved.is_file ? <Video size={13} color="#C62828" /> : <Link2 size={13} color="#C62828" />}
          <a href={saved.url} target="_blank" rel="noreferrer" style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: '#1565C0' }}>
            {saved.is_file ? 'Đang dùng file video đã tải lên' : `Đang dùng link: ${saved.url}`}
          </a>
          {onRemoveSaved && <button type="button" className="btn btn-ghost btn-sm btn-icon" title="Xóa video" aria-label="Xóa video" onClick={onRemoveSaved}><X size={13} /></button>}
        </div>
      )}
      <div style={{ fontSize: '0.72rem', color: '#888', marginTop: 4 }}>{hint}</div>
    </div>
  );
}

type FileKind = 'outline_files' | 'answer_files';
const noPicked = (): Record<FileKind, File[]> => ({ outline_files: [], answer_files: [] });

// Ô chọn nhiều file PDF / ảnh: file vừa chọn (chưa lưu) + danh sách file đã lưu (bấm tên để xem, X để xoá)
function FilesField({ label, saved, picked, onPick, onView, onRemoveSaved }: {
  label: string; saved: { url: string; name: string }[]; picked: File[];
  onPick: (files: File[]) => void; onView: (url: string) => void; onRemoveSaved: (url: string) => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  return (
    <div className="form-group">
      <label className="label">{label}</label>
      <div className="dropzone" style={{ padding: '1rem' }} onClick={() => ref.current?.click()}>
        {picked.length ? <span style={{ color: '#2E7D32', fontSize: '0.85rem' }}>✓ {picked.map((f) => f.name).join(', ')}</span>
          : <span style={{ fontSize: '0.82rem' }}><Upload size={16} style={{ verticalAlign: 'middle' }} /> Chọn file PDF hoặc ảnh{saved.length ? ' để thêm' : ''}</span>}
      </div>
      <input ref={ref} type="file" accept=".pdf,image/*" multiple hidden onChange={(e) => { const fs = Array.from(e.target.files || []); if (fs.length) onPick([...picked, ...fs]); e.target.value = ''; }} />
      {picked.length > 0 && <button type="button" className="btn btn-ghost btn-sm" style={{ marginTop: 4 }} onClick={() => onPick([])}><X size={12} /> Bỏ các file vừa chọn</button>}
      {saved.map((f) => (
        <div key={f.url} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '0.8rem', marginTop: 6, color: '#555' }}>
          <FileText size={13} color="#C62828" />
          <button type="button" onClick={() => onView(f.url)} style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: '#1565C0', background: 'none', border: 'none', padding: 0, textAlign: 'left', cursor: 'pointer', font: 'inherit' }}>{f.name}</button>
          <button type="button" className="btn btn-ghost btn-sm btn-icon" title="Xóa file" aria-label="Xóa file" onClick={() => onRemoveSaved(f.url)}><X size={13} /></button>
        </div>
      ))}
    </div>
  );
}

export default function OutlineManagement() {
  const { user } = useAuth();
  const isMobile = useIsMobile();
  const [outlines, setOutlines] = useState<ManagedOutline[] | null>(null);
  const [sections, setSections] = useState<OutlineSection[]>([]);
  const [gradeFilter, setGradeFilter] = useState<'all' | number>('all');
  const [yearFilter, setYearFilter] = useState<string>('all');
  const [modal, setModal] = useState(false);
  const [editing, setEditing] = useState<ManagedOutline | null>(null);
  const [form, setForm] = useState(emptyForm);
  const [videos, setVideos] = useState<Record<VideoKind, VideoInput>>({ lecture_video: emptyVideo(), solution_video: emptyVideo() });
  const [picked, setPicked] = useState<Record<FileKind, File[]>>(noPicked()); // file vừa chọn, chưa lưu
  const [saving, setSaving] = useState<number | null>(null); // % tải lên (null = không lưu)
  const [viewer, setViewer] = useState<string[] | null>(null);

  const load = () => api.get('/teacher/outlines')
    .then((r) => setOutlines(r.data))
    .catch((err) => { toast.error(err.response?.data?.message || 'Không tải được danh sách đề cương'); setOutlines([]); });
  useEffect(() => {
    load();
    api.get('/public/outlines/sections').then((r) => setSections(r.data)).catch(() => setSections([]));
  }, []);

  const sectionName = (id: number | null) => sections.find((s) => s.id === id)?.name;
  const gradeSections = sections.filter((s) => Number(s.grade) === Number(form.grade));

  const openCreate = () => {
    setEditing(null);
    setForm({ ...emptyForm, grade: typeof gradeFilter === 'number' ? String(gradeFilter) : '', school_year: currentSchoolYear() });
    setVideos({ lecture_video: emptyVideo(), solution_video: emptyVideo() });
    setPicked(noPicked()); setModal(true);
  };
  const openEdit = (o: ManagedOutline) => {
    setEditing(o);
    setForm({
      title: o.title, grade: String(o.grade), section_id: o.section_id ? String(o.section_id) : '', school_year: o.school_year || '', content: o.content || '',
      answer_url: o.answer_url || '', display_order: String(o.display_order ?? 0), active: !!o.active,
    });
    setVideos({ lecture_video: videoInputOf(o.lecture_video), solution_video: videoInputOf(o.solution_video) });
    setPicked(noPicked()); setModal(true);
  };
  // Sau khi xoá file / video trong form: tải lại và cập nhật bản đang sửa
  const refreshEditing = async (id: number) => {
    try {
      const r = await api.get('/teacher/outlines');
      setOutlines(r.data);
      setEditing(r.data.find((x: ManagedOutline) => x.id === id) || null);
    } catch (err: any) {
      toast.error(err.response?.data?.message || 'Không tải lại được đề cương');
    }
  };

  const save = async () => {
    if (saving != null) return;
    if (!form.title.trim()) { toast.error('Cần tiêu đề đề cương'); return; }
    if (!form.grade) { toast.error('Chọn lớp cho đề cương'); return; }
    if ((editing?.answer_files.length || 0) + picked.answer_files.length > MAX_ANSWER_FILES) { toast.error(`Tối đa ${MAX_ANSWER_FILES} file đáp án`); return; }
    if ((editing?.outline_files.length || 0) + picked.outline_files.length > MAX_ANSWER_FILES) { toast.error(`Tối đa ${MAX_ANSWER_FILES} file đề cương`); return; }
    setSaving(0);
    try {
      const body = new FormData();
      Object.entries(form).forEach(([k, v]) => body.append(k, k === 'active' ? (v ? '1' : '0') : String(v)));
      (['lecture_video', 'solution_video'] as VideoKind[]).forEach((k) => {
        const v = videos[k];
        if (v.mode === 'file' && v.file) body.append(`${k}_file`, v.file);
        if (v.mode === 'link') body.append(`${k}_link`, v.link.trim());
      });
      (['outline_files', 'answer_files'] as FileKind[]).forEach((k) => picked[k].forEach((f) => body.append(k, f)));
      const cfg = { onUploadProgress: (e: any) => e.total && setSaving(Math.round((e.loaded / e.total) * 100)) };
      if (editing) await api.put(`/teacher/outlines/${editing.id}`, body, cfg);
      else await api.post('/teacher/outlines', body, cfg);
      toast.success(editing ? 'Đã cập nhật đề cương' : 'Đã thêm đề cương');
      setModal(false); load();
    } catch (err: any) {
      toast.error(err.response?.data?.message || 'Lỗi lưu đề cương');
    } finally { setSaving(null); }
  };

  const toggleActive = async (o: ManagedOutline) => {
    const body = new FormData(); body.append('active', o.active ? '0' : '1');
    try { await api.put(`/teacher/outlines/${o.id}`, body); load(); } catch (err: any) { toast.error(err.response?.data?.message || 'Lỗi cập nhật'); }
  };
  const remove = async (o: ManagedOutline) => {
    if (!confirm(`Xóa đề cương "${o.title}"?\n\nFile đề cương, video và file đáp án đã tải lên cũng bị xóa. Không thể khôi phục.`)) return;
    try { await api.delete(`/teacher/outlines/${o.id}`); toast.success('Đã xóa đề cương'); load(); } catch (err: any) { toast.error(err.response?.data?.message || 'Lỗi xóa'); }
  };
  const removeVideo = async (kind: VideoKind) => {
    if (!editing || !confirm(kind === 'lecture_video' ? 'Xóa video bài giảng?' : 'Xóa video bài chữa?')) return;
    try {
      await api.delete(`/teacher/outlines/${editing.id}/files/${kind}`);
      setVideos((v) => ({ ...v, [kind]: emptyVideo() }));
      await refreshEditing(editing.id);
    } catch (err: any) {
      toast.error(err.response?.data?.message || 'Không xóa được video');
    }
  };
  const removeFile = async (kind: FileKind, url: string) => {
    if (!editing || !confirm(kind === 'answer_files' ? 'Xóa file đáp án này?' : 'Xóa file đề cương này?')) return;
    const file = decodeURIComponent(url.split('/').pop() || '');
    try {
      await api.delete(`/teacher/outlines/${editing.id}/${kind === 'answer_files' ? 'answers' : 'outline-files'}/${encodeURIComponent(file)}`);
      await refreshEditing(editing.id);
    } catch (err: any) {
      toast.error(err.response?.data?.message || 'Không xóa được file');
    }
  };

  // Lọc theo năm học trước khi chia lớp để số đếm trên chip khớp năm học đang chọn
  const rawList = outlines || [];
  const years = yearsIn(rawList);
  const hasBlankYear = rawList.some((o) => !o.school_year);
  const list = rawList.filter((o) => (yearFilter === 'all' ? true : yearFilter === '' ? !o.school_year : o.school_year === yearFilter));
  const byGrade = new Map<number, ManagedOutline[]>();
  list.forEach((o) => byGrade.set(Number(o.grade), [...(byGrade.get(Number(o.grade)) || []), o]));
  const gradeOrder = [...MOCK_GRADES, ...[...byGrade.keys()].filter((g) => !MOCK_GRADES.includes(g)).sort((a, b) => a - b)];
  const visible = gradeOrder
    .filter((g) => (gradeFilter === 'all' ? byGrade.has(g) : g === gradeFilter))
    .map((g): [number, ManagedOutline[]] => [g, byGrade.get(g) || []])
    .filter(([, l]) => l.length > 0);
  const base = user?.role === 'admin' ? '/admin' : '/teacher';

  return (
    <div className="fade-in">
      <Link to={`${base}/overview`} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, color: '#888', textDecoration: 'none', fontSize: '0.85rem', marginBottom: 6 }}>
        <ChevronLeft size={15} /> {user?.role === 'admin' ? 'Tổng quan' : 'Tổng quát'}
      </Link>
      <div className="page-head" style={{ marginBottom: '0.5rem' }}>
        <h1 className="page-title" style={{ margin: 0 }}>Đề cương</h1>
        <button className="btn btn-primary" onClick={openCreate}><Plus size={16} /> Thêm đề cương{typeof gradeFilter === 'number' ? ` lớp ${gradeFilter}` : ''}</button>
      </div>
      <p style={{ color: '#888', margin: '0 0 1.25rem', fontSize: '0.9rem' }}>
        Soạn đề cương ôn tập cho từng lớp: nội dung, video bài giảng, đáp án và video bài chữa. Đề cương đang hiện thì học sinh và khách (mục “Đề cương” ở trang chủ) đều xem được.
      </p>

      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', marginBottom: 16 }}>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {([['all', 'Tất cả', list.length], ...MOCK_GRADES.map((g) => [g, `Lớp ${g}`, (byGrade.get(g) || []).length])] as ['all' | number, string, number][]).map(([g, label, n]) => (
            <button key={String(g)} onClick={() => setGradeFilter(g)} className={`btn btn-sm ${gradeFilter === g ? 'btn-primary' : 'btn-ghost'}`} style={{ borderRadius: 999 }}>
              {label}{g === 'all' ? '' : ` · ${n}`}
            </button>
          ))}
        </div>
        {years.length > 0 && (
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: '0.85rem', color: '#666' }}>
            <span>Năm học:</span>
            <select className="input" style={{ width: 'auto', padding: '0.35rem 0.65rem', fontSize: '0.85rem' }} value={yearFilter} onChange={(e) => setYearFilter(e.target.value)}>
              <option value="all">Tất cả năm học</option>
              {years.map((y) => <option key={y} value={y}>{y}</option>)}
              {hasBlankYear && <option value="">Chưa ghi năm học</option>}
            </select>
          </label>
        )}
      </div>

      {outlines === null ? <div style={{ color: '#999' }}>Đang tải…</div> : visible.length === 0 ? (
        <div className="card" style={{ textAlign: 'center', color: '#999', padding: '2.5rem' }}>
          {gradeFilter === 'all' ? 'Chưa có đề cương nào.' : `Chưa có đề cương lớp ${gradeFilter}.`} Bấm “Thêm đề cương” để tạo.
        </div>
      ) : visible.map(([g, items]) => (
        <section key={g} style={{ marginBottom: 22 }}>
          <h3 style={{ margin: '0 0 10px', fontSize: '1.02rem', fontWeight: 800, color: '#2E7D32', display: 'flex', alignItems: 'center', gap: 8 }}>
            Lớp {g} <span style={{ fontSize: '0.8rem', fontWeight: 600, color: '#888' }}>{items.length} đề cương</span>
          </h3>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(300px, 100%), 1fr))', gap: 14 }}>
            {items.map((o) => (
              <div key={o.id} className="card" style={{ padding: '1rem 1.1rem', opacity: o.active ? 1 : 0.6, display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8, flexWrap: 'wrap' }}>
                  <div style={{ flex: '1 1 180px', minWidth: 0, fontWeight: 800, fontSize: '1rem', color: '#1A1A2E' }}>{o.title}</div>
                  {o.school_year && <span className="badge badge-gray">{o.school_year}</span>}
                  {sectionName(o.section_id) && <span className="badge badge-blue">{sectionName(o.section_id)}</span>}
                  {!o.active && <span className="badge badge-gray">Đang ẩn</span>}
                </div>
                {o.content && <div style={{ fontSize: '0.82rem', color: '#777', lineHeight: 1.5, display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden', whiteSpace: 'pre-line' }}>{o.content}</div>}
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, fontSize: '0.78rem', color: '#666' }}>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3, color: o.outline_files.length ? '#2E7D32' : '#BBB' }}>
                    <FileText size={12} /> File đề{o.outline_files.length ? ` (${o.outline_files.length})` : ''}
                  </span>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3, color: o.lecture_video ? '#2E7D32' : '#BBB' }}><Video size={12} /> Bài giảng</span>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3, color: o.answer_files.length || o.answer_url ? '#2E7D32' : '#BBB' }}>
                    <FileCheck size={12} /> Đáp án{o.answer_files.length ? ` (${o.answer_files.length} file)` : ''}
                  </span>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3, color: o.solution_video ? '#2E7D32' : '#BBB' }}><PlayCircle size={12} /> Video chữa</span>
                </div>
                {o.creator_name && <div style={{ fontSize: '0.75rem', color: '#999' }}>Người soạn: {o.creator_name}</div>}
                <div style={{ display: 'flex', gap: 6, marginTop: 6, alignItems: 'center' }}>
                  {o.active
                    ? <a className="btn btn-ghost btn-sm" href={`/de-cuong/${o.id}`} target="_blank" rel="noreferrer"><ExternalLink size={13} /> Xem trang</a>
                    : o.answer_files.length > 0 && <button className="btn btn-ghost btn-sm" onClick={() => setViewer(o.answer_files.map((f) => f.url))}><FileText size={13} /> Xem đáp án</button>}
                  <span style={{ flex: 1 }} />
                  {o.can_edit && <>
                    <button className="btn btn-ghost btn-sm btn-icon" title={o.active ? 'Ẩn khỏi học sinh và khách' : 'Hiện cho học sinh và khách'} aria-label={o.active ? 'Ẩn đề cương' : 'Hiện đề cương'} onClick={() => toggleActive(o)}>{o.active ? <EyeOff size={14} /> : <Eye size={14} />}</button>
                    <button className="btn btn-ghost btn-sm btn-icon" title="Sửa đề cương" aria-label="Sửa đề cương" onClick={() => openEdit(o)}><Edit size={14} /></button>
                    <button className="btn btn-ghost btn-sm btn-icon" title="Xóa đề cương" aria-label="Xóa đề cương" style={{ color: '#C62828' }} onClick={() => remove(o)}><Trash2 size={14} /></button>
                  </>}
                </div>
              </div>
            ))}
          </div>
        </section>
      ))}

      <Modal open={modal} onClose={() => saving == null && setModal(false)} title={editing ? 'Sửa đề cương' : 'Thêm đề cương'} size="lg"
        footer={<>
          <button className="btn btn-ghost" onClick={() => setModal(false)} disabled={saving != null}>Hủy</button>
          <button className="btn btn-primary" onClick={save} disabled={saving != null}>
            {saving != null ? `Đang lưu… ${saving}%` : editing ? 'Lưu' : 'Thêm đề cương'}
          </button>
        </>}>
        <div className="form-group">
          <label className="label">Tiêu đề *</label>
          <input className="input" placeholder="vd: Đề cương ôn tập Giữa kì I — Toán 9" value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} />
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : 'repeat(4, minmax(0, 1fr))', gap: 12 }}>
          <div className="form-group">
            <label className="label">Lớp *</label>
            <select className="input" value={form.grade} onChange={(e) => setForm({ ...form, grade: e.target.value, section_id: '' })}>
              <option value="">— Chọn lớp —</option>
              {MOCK_GRADES.map((g) => <option key={g} value={g}>Lớp {g}</option>)}
            </select>
          </div>
          <div className="form-group">
            <label className="label">Đề mục</label>
            <select className="input" value={form.section_id} onChange={(e) => setForm({ ...form, section_id: e.target.value })} disabled={!form.grade}>
              <option value="">Không phân mục</option>
              {gradeSections.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          </div>
          <div className="form-group">
            <label className="label">Năm học</label>
            <select className="input" value={form.school_year} onChange={(e) => setForm({ ...form, school_year: e.target.value })}>
              <option value="">— Không ghi —</option>
              {schoolYearOptions([editing?.school_year, form.school_year]).map((y) => <option key={y} value={y}>{y}</option>)}
            </select>
          </div>
          <div className="form-group">
            <label className="label">Thứ tự hiển thị</label>
            <input className="input" type="number" min={0} value={form.display_order} onChange={(e) => setForm({ ...form, display_order: e.target.value })} />
          </div>
        </div>
        <div className="form-group">
          <label className="label">Nội dung đề cương</label>
          <textarea className="input" rows={5} placeholder="Các dạng bài cần ôn, phạm vi kiến thức, lời dặn…" value={form.content} onChange={(e) => setForm({ ...form, content: e.target.value })} />
        </div>

        <FilesField label={`File đề cương — PDF / ảnh, xem trước ngay trên trang (tối đa ${MAX_ANSWER_FILES} file)`}
          saved={editing?.outline_files || []} picked={picked.outline_files}
          onPick={(fs) => setPicked({ ...picked, outline_files: fs })}
          onView={(url) => setViewer([url])} onRemoveSaved={(url) => removeFile('outline_files', url)} />

        <VideoField label="Video bài giảng" hint="Tải file video lên hoặc dán link YouTube / Google Drive."
          saved={editing?.lecture_video || null} value={videos.lecture_video}
          onChange={(v) => setVideos({ ...videos, lecture_video: v })}
          onRemoveSaved={editing?.lecture_video ? () => removeVideo('lecture_video') : undefined} />

        <FilesField label={`Đáp án — file PDF / ảnh (tối đa ${MAX_ANSWER_FILES} file)`}
          saved={editing?.answer_files || []} picked={picked.answer_files}
          onPick={(fs) => setPicked({ ...picked, answer_files: fs })}
          onView={(url) => setViewer([url])} onRemoveSaved={(url) => removeFile('answer_files', url)} />
        <div className="form-group">
          <label className="label">Link đáp án (không bắt buộc)</label>
          <input className="input" placeholder="https://drive.google.com/…" value={form.answer_url} onChange={(e) => setForm({ ...form, answer_url: e.target.value })} />
        </div>

        <VideoField label="Video bài chữa (không bắt buộc)" hint="Chỉ hiện cho học sinh / khách khi có video."
          saved={editing?.solution_video || null} value={videos.solution_video}
          onChange={(v) => setVideos({ ...videos, solution_video: v })}
          onRemoveSaved={editing?.solution_video ? () => removeVideo('solution_video') : undefined} />

        <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: '0.88rem', cursor: 'pointer' }}>
          <input type="checkbox" checked={form.active} onChange={(e) => setForm({ ...form, active: e.target.checked })} />
          Hiện đề cương này cho học sinh và khách
        </label>
      </Modal>

      {viewer && <FileViewer files={viewer} title="Đáp án" onClose={() => setViewer(null)} />}
    </div>
  );
}
