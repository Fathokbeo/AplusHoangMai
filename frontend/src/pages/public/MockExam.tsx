import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { Link, Navigate, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import api from '../../lib/api';
import PublicLayout from '../../components/PublicLayout';
import SubmitHomeworkView from '../../components/SubmitHomeworkView';
import GradingDetails from '../../components/GradingDetails';
import FileViewer from '../../components/FileViewer';
import VideoPlayer from '../../components/VideoPlayer';
import StructuredAnswerReview from '../../components/StructuredAnswerReview';
import Modal from '../../components/Modal';
import { type StudentAnswers } from '../../components/PartsSolver';
import { toast } from '../../components/Toast';
import { useAuth } from '../../contexts/AuthContext';
import { useStudentLevels, hasLevels, type StudentLevels } from '../../lib/studentLevels';
import { PAGE_MAX } from '../../lib/layout';
import {
  parsePartsConfig, hasObjectiveParts, hasEssay, emptyStudentAnswers, parseHsaConfig, emptyHsaStudentAnswers,
  PART_LABELS, PART_ORDER, type PartKey,
} from '../../lib/homeworkParts';
import { DEFAULT_INFO_FIELDS, MOCK_GRADES as GRADES, validateInfoValues, displayValue, type InfoField, type InfoValues } from '../../lib/mockInfoFields';
import { yearsIn } from '../../lib/schoolYear';
import { ClipboardCheck, Clock, FileText, ChevronRight, CheckCircle2, RotateCcw, ArrowLeft, Edit, Loader2, Image as ImageIcon, PlayCircle } from 'lucide-react';

// Thi thử cho khách vãng lai (KHÔNG cần đăng nhập):
//   /thi-thu       chọn khối 6–12 → thấy ngay các đề của khối; bấm "Làm bài" lần đầu → điền thông tin (admin
//                  tự chỉnh các ô cần điền) → vào làm bài. Thông tin chỉ lưu trên máy này.
//   /thi-thu/:id   làm bài (giao diện làm bài như học sinh) → "vui lòng chờ" → điểm + thông tin
// Chưa điền thông tin mà vào thẳng /thi-thu/:id → về /thi-thu?lam=<id> để điền rồi làm luôn đề đó.
// Bài làm + thông tin gửi về trang "Thi thử" của admin.

const INFO_KEY = 'aplus-mock-info';          // thông tin đã điền (chỉ lưu trên máy này)
const GRADE_KEY = 'aplus-mock-grade';        // khối đang xem
const resultKey = (id: string | number) => `aplus-mock-result-${id}`; // giữ kết quả khi tải lại trang

const store = {
  get<T>(k: string): T | null { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : null; } catch { return null; } },
  set(k: string, v: unknown) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* bỏ qua */ } },
  del(k: string) { try { localStorage.removeItem(k); } catch { /* bỏ qua */ } },
};

// Các ô thông tin admin đã cấu hình (tải 1 lần mỗi trang)
function useInfoFields(): InfoField[] | null {
  const [fields, setFields] = useState<InfoField[] | null>(null);
  useEffect(() => {
    api.get('/public/mock-exams/info-fields').then((r) => setFields(r.data)).catch(() => setFields(DEFAULT_INFO_FIELDS));
  }, []);
  return fields;
}

const storedInfo = (): InfoValues => {
  const i = store.get<Record<string, any>>(INFO_KEY) || {};
  return Object.fromEntries(Object.entries(i).map(([k, v]) => [k, String(v ?? '')]));
};
// Thông tin đã lưu có đủ & đúng theo cấu hình hiện tại không (admin đổi ô bắt buộc → điền bổ sung)
const savedInfo = (fields: InfoField[] | null): InfoValues | null => {
  if (!fields) return null;
  const i = storedInfo();
  return Object.keys(validateInfoValues(fields, i)).length === 0 ? i : null;
};

// Tóm tắt các phần của đề: "Trắc nghiệm 12 · Đúng/Sai 4 · Tự luận"
function partsSummary(exam: any): string {
  if (exam.exam_type === 'hsa') { const c = parseHsaConfig(exam.hsa_config); return c ? `HSA · ${c.questions.length} câu` : 'HSA'; }
  const cfg = parsePartsConfig(exam.parts_config);
  if (!cfg) return 'Tự luận';
  return PART_ORDER.filter((k: PartKey) => (k === 'essay' ? cfg.essay.enabled : (cfg as any)[k].enabled))
    .map((k) => `${PART_LABELS[k]}${k === 'essay' ? '' : ` ${(cfg as any)[k].count}`}`).join(' · ');
}

// Thẻ tóm tắt thông tin học sinh theo đúng các ô đã cấu hình (dùng ở danh sách đề, lúc làm bài và trang kết quả).
// values: thông tin đã điền, hoặc bản ghi kết quả từ server (có extra_info cho các ô thêm).
function InfoSummary({ fields, values, onEdit }: { fields: InfoField[] | null; values: Record<string, any>; onEdit?: () => void }) {
  const v: Record<string, any> = { ...values };
  (Array.isArray(values.extra_info) ? values.extra_info : []).forEach((x: any) => { if (x && x.key) v[x.key] = x.value; });
  const list = fields || DEFAULT_INFO_FIELDS;
  const name = String(v.full_name || '');
  const rest = list.filter((f) => f.key !== 'full_name').map((f) => ({ f, s: displayValue(f, v[f.key]) })).filter((x) => x.s);
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', background: '#F9F9F9', borderRadius: 10, padding: '0.7rem 0.9rem', fontSize: '0.85rem', color: '#555' }}>
      <strong style={{ color: '#1A1A2E' }}>{name}</strong>
      {rest.map(({ f, s }) => <span key={f.key} title={f.label}>{f.type === 'grade' ? s : f.key === 'class_name' ? `Lớp ${s}` : `${f.label}: ${s}`}</span>)}
      {onEdit && <button type="button" className="btn btn-ghost btn-sm" style={{ marginLeft: 'auto' }} onClick={onEdit}><Edit size={13} /> Sửa thông tin</button>}
    </div>
  );
}

// Học sinh đã đăng nhập: không cần điền thông tin, bài nộp gắn với tài khoản và gửi về trung tâm
function StudentNotice({ name }: { name: string }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 10, background: '#E8F5E9', borderRadius: 10, padding: '0.7rem 0.9rem', fontSize: '0.85rem', color: '#2E7D32' }}>
      <CheckCircle2 size={16} style={{ flexShrink: 0 }} />
      <span>Đang thi bằng tài khoản học sinh <strong style={{ color: '#1A1A2E' }}>{name}</strong> — không cần điền thông tin, kết quả tự gửi về trung tâm.</span>
    </div>
  );
}

// "Kết quả của em": các bài thi thử học sinh đã nộp bằng tài khoản, theo khối/kỳ thi đang chọn.
// Bấm "Xem lại" → mở trang kết quả của bài đó (như lúc vừa nộp).
function StudentMockResults({ cat, sections }: { cat: string; sections: any[] }) {
  const navigate = useNavigate();
  const [rows, setRows] = useState<any[] | null>(null);
  useEffect(() => {
    api.get('/student/mock-attempts')
      .then((r) => setRows(r.data))
      .catch(() => { toast.error('Không thể tải kết quả thi thử'); setRows([]); });
  }, []);
  if (!rows) return <div style={{ color: '#999' }}>Đang tải…</div>;
  const isTrack = !GRADES.includes(Number(cat));
  const list = rows.filter((a) => (isTrack ? a.track === cat : !a.track && (!a.grade || Number(a.grade) === Number(cat))));
  const secName = (id: number | null) => sections.find((s) => s.id === id)?.name;
  const open = (a: any) => { store.set(resultKey(a.exam_id), { id: a.id, token: a.token }); navigate(`/thi-thu/${a.exam_id}`); };
  if (!list.length) return (
    <div className="card" style={{ textAlign: 'center', color: '#888', padding: '2.5rem' }}>
      Em chưa làm đề thi thử {isTrack ? cat.toUpperCase() : `lớp ${cat}`} nào. Chọn “Tất cả đề” để bắt đầu nhé!
    </div>
  );
  return (
    <div className="list">
      {list.map((a) => {
        const done = a.score !== null && a.score !== undefined;
        const ratio = done && a.max_score > 0 ? a.score / a.max_score : 0;
        const tone = !done ? { c: '#888', b: '#F2F2F2' } : ratio >= 0.8 ? { c: '#2E7D32', b: '#E8F5E9' } : ratio >= 0.5 ? { c: '#E65100', b: '#FFF3E0' } : { c: '#C62828', b: '#FFEBEE' };
        return (
          <button key={a.id} type="button" className="list-row" onClick={() => open(a)} style={{ width: '100%', textAlign: 'left', background: 'white', border: 'none', cursor: 'pointer' }}>
            <div className="list-row-main">
              <div className="list-row-title">{a.exam_title}</div>
              <div className="list-row-sub">
                {[secName(a.section_id), new Date(a.submitted_at).toLocaleString('vi-VN', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit', year: 'numeric' })].filter(Boolean).join(' · ')}
              </div>
            </div>
            <span style={{ background: tone.b, color: tone.c, fontWeight: 700, fontSize: '0.88rem', padding: '4px 10px', borderRadius: 99, whiteSpace: 'nowrap' }}>
              {done ? `${a.score}/${a.max_score}` : 'Đang chấm'}
            </span>
            <ChevronRight size={18} color="#CCC" />
          </button>
        );
      })}
    </div>
  );
}

// Khung trang danh sách: trang công khai (PublicLayout) hoặc nhúng trong khung trang học sinh
function Shell({ embedded, children }: { embedded: boolean; children: ReactNode }) {
  if (embedded) return <div className="fade-in">{children}</div>;
  return <PublicLayout><section style={{ maxWidth: PAGE_MAX, margin: '0 auto', padding: '2rem' }}>{children}</section></PublicLayout>;
}

// Trang Thi thử của học sinh: chờ biết khối em đang học rồi mới hiện (chỉ hiện đúng khối đó)
export function StudentMockExams() {
  const levels = useStudentLevels();
  if (!levels) return <div style={{ color: '#999', padding: '2rem' }}>Đang tải…</div>;
  return <MockExamList embedded levels={levels} />;
}

// Form điền thông tin theo cấu hình
function InfoForm({ fields, values, onChange, touched, onTouch }: {
  fields: InfoField[]; values: InfoValues; onChange: (v: InfoValues) => void;
  touched: Record<string, boolean>; onTouch: (k: string) => void;
}) {
  const errors = validateInfoValues(fields, values);
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 14 }}>
      {fields.map((f) => {
        const err = touched[f.key] && errors[f.key];
        const style = err ? { borderColor: '#C62828' } : undefined;
        return (
          <div key={f.key} className="form-group" style={{ marginBottom: 0 }}>
            <label className="label">{f.label}{f.required ? ' *' : ''}</label>
            {f.type === 'grade' ? (
              <select className="input" value={values[f.key] || ''} onChange={(e) => onChange({ ...values, [f.key]: e.target.value })} onBlur={() => onTouch(f.key)} style={style}>
                <option value="">— Chọn khối —</option>
                {GRADES.map((g) => <option key={g} value={g}>Lớp {g}</option>)}
              </select>
            ) : (
              <input className="input" value={values[f.key] || ''} placeholder={f.placeholder || ''} onChange={(e) => onChange({ ...values, [f.key]: e.target.value })}
                onBlur={() => onTouch(f.key)} style={style}
                inputMode={f.type === 'phone' ? 'tel' : f.type === 'score' || f.type === 'number' ? 'decimal' : undefined}
                autoComplete={f.key === 'full_name' ? 'name' : f.type === 'phone' ? 'tel' : undefined} />
            )}
            {err && <div style={{ fontSize: '0.75rem', color: '#C62828', marginTop: 4 }}>{err}</div>}
          </div>
        );
      })}
    </div>
  );
}

// ─────────────────────── /thi-thu: chọn khối → danh sách đề → điền thông tin khi bắt đầu làm ───────────────────────
// Nhóm đề: '6'…'12' (theo lớp) hoặc 'tsa' / 'hsa' (thi đánh giá tư duy / năng lực — không theo lớp)
const TRACKS: { key: 'tsa' | 'hsa'; label: string; full: string }[] = [
  { key: 'tsa', label: 'TSA', full: 'Đánh giá tư duy (TSA) — ĐH Bách khoa Hà Nội' },
  { key: 'hsa', label: 'HSA', full: 'Đánh giá năng lực (HSA) — ĐHQG Hà Nội' },
];
const isCat = (v: unknown): v is string => typeof v === 'string' && (GRADES.includes(Number(v)) || TRACKS.some((t) => t.key === v));
const examCatLabel = (exam: any) => (exam.track ? String(exam.track).toUpperCase() : exam.grade ? `Lớp ${exam.grade}` : 'Mọi khối');

// embedded: hiện trong khung trang học sinh (/student/mock-exams) thay vì trang công khai
// levels: khối / kỳ thi học sinh đang học → chỉ hiện các khối đó (không suy ra được thì hiện tất cả)
export function MockExamList({ embedded = false, levels }: { embedded?: boolean; levels?: StudentLevels | null }) {
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const fields = useInfoFields();
  const { user } = useAuth();
  const isStudent = user?.role === 'student';
  const [allExams, setAllExams] = useState<any[] | null>(null);
  const [sections, setSections] = useState<any[]>([]);
  const [yearFilter, setYearFilter] = useState<string>('all');
  const limited = hasLevels(levels);
  const shownGrades = limited ? GRADES.filter((g) => levels.grades.includes(g)) : GRADES;
  const shownTracks = limited ? TRACKS.filter((t) => levels.tracks.includes(t.key)) : TRACKS;
  const allowed = [...shownGrades.map(String), ...shownTracks.map((t) => t.key)];
  const [cat, setCat] = useState<string | null>(() => {
    const ok = (v: unknown): v is string => isCat(v) && allowed.includes(v);
    const q = params.get('khoi');
    if (ok(q)) return q;
    const s = String(storedInfo().grade || '');
    if (ok(s)) return s;
    const g = String(store.get<string | number>(GRADE_KEY) ?? '');
    if (ok(g)) return g;
    return limited ? allowed[0] : null; // học sinh: mở sẵn khối đầu tiên em đang học
  });
  // Ô thả xuống: 'all' | key đề mục (s<id> / rest) | 'results' (Kết quả của em — chỉ trang học sinh)
  const [sec, setSec] = useState<string>('all');
  const [info, setInfo] = useState<InfoValues>(() => storedInfo());
  const [form, setForm] = useState<{ exam: any | null } | null>(null); // hộp điền thông tin (exam = đề sẽ làm sau khi điền)
  const [touched, setTouched] = useState<Record<string, boolean>>({});
  const hasInfo = !!savedInfo(fields);

  useEffect(() => {
    api.get('/public/mock-exams').then((r) => setAllExams(r.data)).catch(() => { toast.error('Không thể tải danh sách đề thi thử'); setAllExams([]); });
    api.get('/public/mock-exams/sections').then((r) => setSections(r.data)).catch(() => setSections([]));
  }, []);

  const pickCat = (c: string) => {
    setCat(c);
    if (sec !== 'results') setSec('all');
    store.set(GRADE_KEY, c);
    params.set('khoi', c);
    setParams(params, { replace: true });
  };

  // Bấm "Làm bài": đã có đủ thông tin → vào làm luôn; chưa có → hiện hộp điền (khối điền sẵn theo đề / tab)
  const openStart = (exam: any) => {
    const examGrade = exam.grade && GRADES.includes(Number(exam.grade)) ? String(exam.grade) : '';
    if (isStudent) { navigate(`/thi-thu/${exam.id}`); return; } // học sinh đã đăng nhập: vào làm luôn
    const s = savedInfo(fields);
    if (s) {
      if (examGrade && s.grade !== examGrade) store.set(INFO_KEY, { ...s, grade: examGrade });
      navigate(`/thi-thu/${exam.id}`);
      return;
    }
    const tabGrade = cat && GRADES.includes(Number(cat)) ? cat : '';
    // Đề TSA/HSA: thường là học sinh lớp 12
    setInfo((prev) => ({ ...prev, grade: examGrade || prev.grade || tabGrade || (exam.track ? '12' : '') }));
    setTouched({});
    setForm({ exam });
  };

  // ?lam=<id>: vào thẳng link đề khi chưa điền thông tin → mở hộp điền cho đúng đề đó
  useEffect(() => {
    const lam = Number(params.get('lam'));
    if (!lam || !allExams || !fields) return;
    const e = allExams.find((x) => x.id === lam);
    params.delete('lam');
    setParams(params, { replace: true });
    if (e) {
      const c = e.track ? String(e.track) : e.grade ? String(e.grade) : null;
      if (isCat(c)) setCat(c);
      openStart(e);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allExams, fields]);

  const confirmInfo = () => {
    if (!fields) return;
    setTouched(Object.fromEntries(fields.map((f) => [f.key, true])));
    if (Object.keys(validateInfoValues(fields, info)).length) { toast.error('Vui lòng điền đủ và đúng thông tin học sinh'); return; }
    store.set(INFO_KEY, info);
    const exam = form && form.exam;
    setForm(null);
    if (exam) navigate(`/thi-thu/${exam.id}`);
  };

  // Lọc theo năm học trước khi chia lớp/đề mục để số đếm trên chip khớp năm học đang chọn
  const years = yearsIn(allExams || []);
  const hasBlankYear = (allExams || []).some((e) => !e.school_year);
  const filteredAll = (allExams || []).filter((e) => (yearFilter === 'all' ? true : yearFilter === '' ? !e.school_year : e.school_year === yearFilter));

  // Đề của 1 nhóm: lớp → đề của lớp đó + đề "mọi khối"; TSA/HSA → đề loại đó
  const examsOf = (c: string) => filteredAll.filter((e) => (
    TRACKS.some((t) => t.key === c) ? e.track === c : !e.track && (e.grade == null || Number(e.grade) === Number(c))
  ));
  const exams = cat ? examsOf(cat) : [];
  const track = TRACKS.find((t) => t.key === cat);
  // Lớp: chia theo đề mục (Giữa kì I, Cuối kì I…) đúng thứ tự admin xếp; đề chưa phân mục / mọi khối → "Đề khác"
  const groups: { key: string; title: string | null; list: any[] }[] = [];
  if (cat && !track) {
    sections.filter((s) => Number(s.grade) === Number(cat)).forEach((s) => {
      const list = exams.filter((e) => e.section_id === s.id);
      if (list.length) groups.push({ key: `s${s.id}`, title: s.name, list });
    });
    const rest = exams.filter((e) => !groups.some((g) => g.list.includes(e)));
    if (rest.length) groups.push({ key: 'rest', title: groups.length ? 'Đề khác' : null, list: rest });
  } else if (exams.length) groups.push({ key: 'all', title: null, list: exams });
  const titled = groups.filter((g) => g.title);
  const shownGroups = groups.some((g) => g.key === sec) ? groups.filter((g) => g.key === sec) : groups;

  const chip = (c: string, label: string, accent: string) => {
    const n = allExams ? examsOf(c).length : null;
    const on = cat === c;
    return (
      <button key={c} type="button" onClick={() => pickCat(c)} className="btn btn-sm"
        style={{
          borderRadius: 99, padding: '0.45rem 1rem', fontWeight: 700, whiteSpace: 'nowrap', flexShrink: 0,
          background: on ? accent : 'white', color: on ? 'white' : '#444',
          border: on ? `1px solid ${accent}` : '1px solid #E0E0E0', boxShadow: on ? '0 2px 8px rgba(0,0,0,0.18)' : 'none',
        }}>
        {label}{n != null ? <span style={{ fontWeight: 500, opacity: 0.8 }}> · {n} đề</span> : null}
      </button>
    );
  };

  return (
    <Shell embedded={embedded}>
        <h1 className="page-title" style={{ margin: 0 }}>Thi thử</h1>
        <p style={{ color: '#888', margin: '4px 0 1.25rem', fontSize: '0.9rem' }}>
          {embedded ? 'Làm đề thi thử ngay trên web, không cần điền thông tin — bài làm gắn với tài khoản của bạn.' : 'Làm đề thi thử miễn phí ngay trên web, không cần tài khoản.'}{' '}
          {limited ? `Chỉ hiện đề ${[...shownGrades.map((g) => `lớp ${g}`), ...shownTracks.map((t) => t.label)].join(', ')} — đúng khối em đang học; nộp bài` : 'Chọn khối lớp hoặc kỳ thi TSA / HSA để xem các đề; nộp bài'} xong hệ thống chấm, trả điểm kèm bài chấm, đáp án và video chữa (nếu có).
        </p>

        {/* Lọc năm học (chỉ hiện khi có ít nhất 1 năm học) */}
        {years.length > 0 && (
          <div style={{ marginBottom: 12 }}>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: '0.85rem', color: '#666' }}>
              <span>Năm học:</span>
              <select className="input" style={{ width: 'auto', padding: '0.35rem 0.65rem', fontSize: '0.85rem' }} value={yearFilter} onChange={(e) => setYearFilter(e.target.value)}>
                <option value="all">Tất cả năm học</option>
                {years.map((y) => <option key={y} value={y}>{y}</option>)}
                {hasBlankYear && <option value="">Chưa ghi năm học</option>}
              </select>
            </label>
          </div>
        )}

        {/* Chọn khối lớp / kỳ thi */}
        <div className="tab-strip" style={{ display: 'flex', gap: 8, marginBottom: 16, alignItems: 'center' }}>
          {shownGrades.map((g) => chip(String(g), `Lớp ${g}`, '#C62828'))}
          {shownGrades.length > 0 && shownTracks.length > 0 && <span style={{ width: 1, height: 26, background: '#E0E0E0', margin: '0 4px', flexShrink: 0 }} />}
          {shownTracks.map((t) => chip(t.key, t.label, '#1565C0'))}
        </div>

        {/* Lọc theo đề mục (Giữa kì I, Cuối kì I…) + mục Kết quả của em (học sinh) */}
        {cat && (titled.length > 0 || embedded) && (
          <div style={{ marginBottom: 16 }}>
            <select className="input" aria-label="Đề mục" value={sec} onChange={(e) => setSec(e.target.value)}
              style={{ width: 'auto', minWidth: 220, maxWidth: '100%', padding: '0.45rem 0.75rem', fontSize: '0.9rem', fontWeight: 600 }}>
              <option value="all">Tất cả đề{groups.length ? ` (${exams.length})` : ''}</option>
              {titled.map((g) => <option key={g.key} value={g.key}>{g.title} ({g.list.length})</option>)}
              {embedded && <option value="results">Kết quả của em</option>}
            </select>
          </div>
        )}

        {isStudent ? (
          <div style={{ marginBottom: 16 }}><StudentNotice name={user!.full_name} /></div>
        ) : hasInfo && (
          <div style={{ marginBottom: 16 }}>
            <InfoSummary fields={fields} values={info} onEdit={() => { setTouched({}); setForm({ exam: null }); }} />
          </div>
        )}

        {!cat ? (
          <div className="card" style={{ textAlign: 'center', color: '#888', padding: '2.5rem' }}>Chọn khối lớp hoặc kỳ thi TSA / HSA ở trên để xem các đề thi thử.</div>
        ) : sec === 'results' ? <StudentMockResults cat={cat} sections={sections} /> : allExams === null ? <div style={{ color: '#999' }}>Đang tải…</div> : exams.length === 0 ? (
          <div className="card" style={{ textAlign: 'center', color: '#888', padding: '2.5rem' }}>
            Hiện chưa có đề thi thử {track ? track.label : `lớp ${cat}`} nào. Quay lại sau nhé!
          </div>
        ) : (
          <>
            <h2 className="section-title" style={{ margin: '0 0 1rem' }}>{track ? `Đề thi thử ${track.full}` : `Đề thi thử lớp ${cat}`}</h2>
            {shownGroups.map((g) => (
              <div key={g.key} style={{ marginBottom: 26 }}>
                {g.title && (
                  <h3 style={{ margin: '0 0 12px', fontSize: '1.02rem', fontWeight: 800, color: '#1A1A2E', display: 'flex', alignItems: 'center', gap: 8, borderLeft: '4px solid #C62828', paddingLeft: 10 }}>
                    {g.title} <span style={{ fontSize: '0.8rem', fontWeight: 600, color: '#999' }}>{g.list.length} đề</span>
                  </h3>
                )}
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))', gap: 20 }}>
                  {g.list.map((e) => <MockExamCard key={e.id} exam={e} onStart={() => openStart(e)} />)}
                </div>
              </div>
            ))}
          </>
        )}

      {/* Điền thông tin học sinh: trước khi làm bài lần đầu, hoặc khi bấm "Sửa thông tin" */}
      <Modal open={!!form} onClose={() => setForm(null)} size="lg"
        title={form && form.exam ? `Thông tin học sinh — ${form.exam.title}` : 'Thông tin học sinh'}
        footer={<>
          <button className="btn btn-ghost" style={{ whiteSpace: 'nowrap', flexShrink: 0 }} onClick={() => setForm(null)}>Hủy</button>
          <button className="btn btn-primary" style={{ whiteSpace: 'nowrap', flexShrink: 0 }} onClick={confirmInfo} disabled={!fields}>
            {form && form.exam ? <>Bắt đầu làm bài <ChevronRight size={16} /></> : 'Lưu thông tin'}
          </button>
        </>}>
        <div style={{ fontSize: '0.85rem', color: '#888', margin: '0 0 14px' }}>
          Trung tâm dùng thông tin này để gửi kết quả và tư vấn lộ trình học. Chỉ cần điền một lần trên máy này.
        </div>
        {fields ? (
          <InfoForm fields={fields} values={info} onChange={setInfo} touched={touched} onTouch={(k) => setTouched((t) => ({ ...t, [k]: true }))} />
        ) : <div style={{ color: '#999' }}>Đang tải…</div>}
      </Modal>
    </Shell>
  );
}

export function MockExamCard({ exam, onStart }: { exam: any; onStart?: () => void }) {
  return (
    <div style={{ background: 'white', borderRadius: 12, overflow: 'hidden', boxShadow: '0 2px 12px rgba(0,0,0,0.07)', transition: 'transform 0.2s, box-shadow 0.2s', display: 'flex', flexDirection: 'column' }}
      onMouseEnter={(e) => { e.currentTarget.style.transform = 'translateY(-4px)'; e.currentTarget.style.boxShadow = '0 8px 24px rgba(0,0,0,0.12)'; }}
      onMouseLeave={(e) => { e.currentTarget.style.transform = ''; e.currentTarget.style.boxShadow = '0 2px 12px rgba(0,0,0,0.07)'; }}>
      <div style={{ height: 90, background: 'linear-gradient(135deg, #C62828, #1565C0)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <ClipboardCheck size={36} color="rgba(255,255,255,0.8)" />
      </div>
      <div style={{ padding: '1rem', display: 'flex', flexDirection: 'column', flex: 1 }}>
        <h3 style={{ margin: '0 0 6px', fontSize: '1rem', fontWeight: 700, color: '#1A1A2E' }}>{exam.title}</h3>
        {exam.description && <p style={{ margin: '0 0 8px', fontSize: '0.85rem', color: '#888', lineHeight: 1.5 }}>{exam.description}</p>}
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 12px', fontSize: '0.78rem', color: '#999', marginBottom: 12 }}>
          <span>{examCatLabel(exam)}</span>
          <span>{partsSummary(exam)}</span>
          {exam.time_limit_minutes && <span><Clock size={12} style={{ verticalAlign: 'middle', marginRight: 3 }} />{exam.time_limit_minutes} phút</span>}
          <span>Thang {exam.max_score} điểm</span>
        </div>
        {onStart ? (
          <button className="btn btn-outline btn-sm" style={{ width: '100%', justifyContent: 'center', marginTop: 'auto' }} onClick={onStart}>
            Làm bài <ChevronRight size={13} />
          </button>
        ) : (
          <Link to={`/thi-thu/${exam.id}`} style={{ textDecoration: 'none', marginTop: 'auto' }}>
            <button className="btn btn-outline btn-sm" style={{ width: '100%', justifyContent: 'center' }}>
              Làm bài <ChevronRight size={13} />
            </button>
          </Link>
        )}
      </div>
    </div>
  );
}

// ─────────────────────────────── /thi-thu/:id: làm bài ───────────────────────────────
type Step = 'ready' | 'exam' | 'result';

export default function MockExamTake() {
  const { id = '' } = useParams();
  return <MockExamTakeInner key={id} id={id} />;
}

function MockExamTakeInner({ id }: { id: string }) {
  const fields = useInfoFields();
  const { user, loading: authLoading } = useAuth();
  const isStudent = user?.role === 'student';
  const listPath = isStudent ? '/student/mock-exams' : '/thi-thu'; // học sinh quay về trang Thi thử trong khung học sinh
  const [, setInfoTick] = useState(0);
  const info = savedInfo(fields);
  const [editOpen, setEditOpen] = useState(false);
  const [editInfo, setEditInfo] = useState<InfoValues>(() => storedInfo());
  const [editTouched, setEditTouched] = useState<Record<string, boolean>>({});
  const [exam, setExam] = useState<any>(null);
  const [notFound, setNotFound] = useState(false);
  // Đã nộp đề này trên máy này → mở thẳng màn kết quả
  const [step, setStep] = useState<Step>(() => (store.get(resultKey(id)) ? 'result' : 'ready'));
  const [answers, setAnswers] = useState<StudentAnswers>({ multiple_choice: [], true_false: [], short_answer: [] });
  const [hsaAnswers, setHsaAnswers] = useState<string[]>([]);
  const [files, setFiles] = useState<File[]>([]);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<any>(null);
  const [attempt, setAttempt] = useState<{ id: number; token: string } | null>(() => store.get(resultKey(id)));

  useEffect(() => {
    let cancelled = false;
    api.get(`/public/mock-exams/${id}`)
      .then((r) => { if (!cancelled) setExam(r.data); })
      .catch(() => { if (!cancelled) setNotFound(true); });
    return () => { cancelled = true; };
  }, [id]);

  // Màn kết quả: hỏi điểm định kỳ cho tới khi chấm xong
  useEffect(() => {
    if (step !== 'result' || !attempt) return;
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const tick = async () => {
      try {
        const { data } = await api.get(`/public/mock-exams/attempts/${attempt.id}`, { params: { token: attempt.token } });
        if (stop) return;
        setResult(data);
        if (data.grading_status === 'pending' || data.grading_status === 'grading') timer = setTimeout(tick, 4000);
      } catch (err: any) {
        if (stop) return;
        const status = err?.response?.status;
        if (status === 404 || status === 403) {
          store.del(resultKey(id));
          setAttempt(null);
          setStep('ready');
        } else {
          // Lỗi mạng hoặc 5xx: giữ token và thử lại ở lần sau
          timer = setTimeout(tick, 5000);
        }
      }
    };
    tick();
    return () => { stop = true; if (timer) clearTimeout(timer); };
  }, [step, attempt, id]);

  const isHsa = exam?.exam_type === 'hsa';
  const cfg = exam && !isHsa ? parsePartsConfig(exam.parts_config) : null;
  const hsaCfg = exam && isHsa ? parseHsaConfig(exam.hsa_config) : null;
  const objective = isHsa ? true : hasObjectiveParts(cfg);
  const essay = isHsa ? false : (hasEssay(cfg) || !cfg);
  const essayOnly = !isHsa && essay && !objective && !!exam?.has_pdf;
  const deadline = startedAt && exam?.time_limit_minutes ? startedAt + exam.time_limit_minutes * 60e3 : null;

  const start = () => {
    setAnswers(emptyStudentAnswers(cfg));
    setHsaAnswers(emptyHsaStudentAnswers(hsaCfg));
    setFiles([]);
    setStartedAt(Date.now());
    setStep('exam');
  };

  const addFiles = (incoming: FileList | File[]) => setFiles((prev) => {
    const merged = [...prev];
    Array.from(incoming).forEach((f) => { if (!merged.some((x) => x.name === f.name && x.size === f.size)) merged.push(f); });
    return merged.slice(0, 12);
  });

  const submit = useCallback(async () => {
    if (!info && !isStudent) return;
    if (!isHsa && !objective && files.length === 0) { toast.error('Chọn ít nhất một ảnh bài làm'); return; }
    setSubmitting(true);
    try {
      const body = new FormData();
      if (isStudent) {
        // Tài khoản học sinh: máy chủ lấy họ tên/lớp từ tài khoản; chỉ gửi khối (đề không ghi khối thì lấy khối đang xem)
        const g = exam?.grade || (exam?.track ? 12 : store.get<string | number>(GRADE_KEY));
        if (g && GRADES.includes(Number(g))) body.append('grade', String(g));
      } else if (info) Object.entries(info).forEach(([k, v]) => body.append(k, v));
      files.forEach((f) => body.append('files', f));
      if (isHsa) body.append('structured_answers', JSON.stringify({ hsa: hsaAnswers }));
      else if (objective) body.append('structured_answers', JSON.stringify(answers));
      const { data } = await api.post(`/public/mock-exams/${id}/attempts`, body);
      const a = { id: data.id, token: data.token };
      store.set(resultKey(id), a);
      setAttempt(a);
      setStep('result');
    } catch (err: any) {
      toast.error(err.response?.data?.message || 'Nộp bài không thành công, vui lòng thử lại');
    } finally { setSubmitting(false); }
  }, [id, info, isStudent, exam, files, answers, hsaAnswers, isHsa, objective]);

  const leaveExam = () => {
    if (confirm('Thoát khỏi bài làm? Các câu đã làm sẽ không được lưu.')) setStep('ready');
  };
  const retake = () => { store.del(resultKey(id)); setAttempt(null); setResult(null); setStep('ready'); };

  const openEditInfo = () => {
    setEditInfo(storedInfo());
    setEditTouched({});
    setEditOpen(true);
  };

  const saveEditInfo = () => {
    if (!fields) return;
    setEditTouched(Object.fromEntries(fields.map((f) => [f.key, true])));
    if (Object.keys(validateInfoValues(fields, editInfo)).length) {
      toast.error('Vui lòng điền đủ và đúng thông tin học sinh');
      return;
    }
    store.set(INFO_KEY, editInfo);
    setEditOpen(false);
    setInfoTick((t) => t + 1);
  };

  // Chưa điền đủ thông tin học sinh → về /thi-thu điền rồi làm luôn đề này (trừ khi đang xem lại kết quả đã nộp)
  if (fields && !authLoading && !isStudent && !info && !attempt) return <Navigate to={`/thi-thu?lam=${id}`} replace />;

  const viewingResult = step === 'result' && !!attempt;
  if (notFound && !viewingResult) return (
    <PublicLayout>
      <div style={{ maxWidth: 560, margin: '4rem auto', textAlign: 'center', padding: '0 1rem' }}>
        <h1 className="page-title">Đề thi không còn mở</h1>
        <p style={{ color: '#777' }}>Đề này đã đóng hoặc không tồn tại.</p>
        <Link to={listPath} className="btn btn-primary" style={{ marginTop: 12 }}>Xem các đề khác</Link>
      </div>
    </PublicLayout>
  );
  if (!exam && !viewingResult) return <PublicLayout><div style={{ padding: '4rem', textAlign: 'center', color: '#999' }}>Đang tải đề…</div></PublicLayout>;

  return (
    <PublicLayout>
      <section style={{ maxWidth: 760, margin: '0 auto', padding: '2rem 1rem 3rem' }}>
        <Link to={listPath} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, color: '#888', textDecoration: 'none', fontSize: '0.85rem' }}>
          <ArrowLeft size={15} /> Các đề thi thử
        </Link>
        <h1 className="page-title" style={{ margin: '8px 0 6px' }}>{exam?.title || result?.exam_title || 'Kết quả thi thử'}</h1>
        {exam && (
          <>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              <span className="badge badge-purple">{partsSummary(exam)}</span>
              <span className="badge badge-gray"><Clock size={11} style={{ marginRight: 4 }} />{exam.time_limit_minutes ? `${exam.time_limit_minutes} phút` : 'Không giới hạn thời gian'}</span>
              <span className="badge badge-gray">Thang {exam.max_score} điểm</span>
              {exam.has_pdf && <span className="badge badge-gray"><FileText size={11} style={{ marginRight: 4 }} />Có đề PDF</span>}
            </div>
            {exam.description && <p style={{ color: '#666', lineHeight: 1.6, margin: '12px 0 0', fontSize: '0.9rem' }}>{exam.description}</p>}
          </>
        )}

        {step === 'result' ? (
          <ResultCard result={result} fields={fields} onRetake={notFound ? undefined : retake} attempt={attempt} />
        ) : exam && (
          <div className="card" style={{ marginTop: '1.25rem' }}>
            <h2 className="section-title" style={{ margin: '0 0 10px' }}>Thông tin học sinh</h2>
            {isStudent ? <StudentNotice name={user!.full_name} />
              : info && <InfoSummary fields={fields} values={info} onEdit={openEditInfo} />}
            <button className="btn btn-primary" style={{ width: '100%', justifyContent: 'center', marginTop: 16 }} onClick={start}>
              Bắt đầu làm bài <ChevronRight size={16} />
            </button>
            {exam.time_limit_minutes && (
              <div style={{ fontSize: '0.8rem', color: '#999', textAlign: 'center', marginTop: 8 }}>
                Đồng hồ {exam.time_limit_minutes} phút bắt đầu chạy khi bạn bấm nút{isHsa ? ' — hết giờ bài tự nộp' : ''}.
              </div>
            )}
          </div>
        )}
      </section>

      <Modal open={editOpen} onClose={() => setEditOpen(false)} size="lg" title="Sửa thông tin học sinh"
        footer={<>
          <button className="btn btn-ghost" style={{ whiteSpace: 'nowrap', flexShrink: 0 }} onClick={() => setEditOpen(false)}>Hủy</button>
          <button className="btn btn-primary" style={{ whiteSpace: 'nowrap', flexShrink: 0 }} onClick={saveEditInfo} disabled={!fields}>Lưu thông tin</button>
        </>}>
        {fields ? (
          <InfoForm fields={fields} values={editInfo} onChange={setEditInfo} touched={editTouched} onTouch={(k) => setEditTouched((t) => ({ ...t, [k]: true }))} />
        ) : <div style={{ color: '#999' }}>Đang tải…</div>}
      </Modal>

      {exam && (
        <SubmitHomeworkView
          open={step === 'exam'}
          onClose={leaveExam}
          title={exam.title}
          pdfUrl={exam.has_pdf ? `/api/public/mock-exams/${exam.id}/pdf` : null}
          submitObjective={objective}
          submitEssay={essay}
          cfg={cfg}
          studentAnswers={answers}
          onAnswersChange={setAnswers}
          examType={isHsa ? 'hsa' : 'thpt'}
          hsaCfg={hsaCfg}
          hsaAnswers={hsaAnswers}
          onHsaAnswersChange={setHsaAnswers}
          submitFiles={files}
          onAddFiles={addFiles}
          onRemoveFile={(i) => setFiles((prev) => prev.filter((_, j) => j !== i))}
          loading={submitting}
          canDoSubmit={isHsa || objective || files.length > 0}
          onSubmit={submit}
          examDeadline={isHsa ? deadline : null}
          dueDate={!isHsa && deadline ? new Date(deadline).toISOString() : null}
          essayPages={essayOnly}
        />
      )}
    </PublicLayout>
  );
}

// Kết quả: "vui lòng chờ" khi đang chấm → điểm + thông tin học sinh + chi tiết từng câu
function ResultCard({ result, fields, onRetake, attempt }: { result: any; fields: InfoField[] | null; onRetake?: () => void; attempt: { id: number; token: string } | null }) {
  const listPath = useAuth().user?.role === 'student' ? '/student/mock-exams' : '/thi-thu';
  const grading = !result || result.grading_status === 'pending' || result.grading_status === 'grading';
  if (grading) return (
    <div className="card" style={{ marginTop: '1.25rem', textAlign: 'center', padding: '2rem 1.25rem' }}>
      <Loader2 size={34} color="#1565C0" className="animate-spin" style={{ margin: '0 auto', display: 'block' }} />
      <div style={{ fontWeight: 700, fontSize: '1.05rem', marginTop: 12 }}>Đã nộp bài — vui lòng chờ trong giây lát</div>
      <div style={{ color: '#888', fontSize: '0.88rem', marginTop: 4 }}>Hệ thống đang chấm bài, điểm và nhận xét sẽ hiện ngay tại đây. Bạn không cần tải lại trang.</div>
      {result && <div style={{ marginTop: 16, textAlign: 'left' }}><InfoSummary fields={fields} values={result} /></div>}
    </div>
  );
  if (result.score === null || result.score === undefined) return (
    <div className="card" style={{ marginTop: '1.25rem', textAlign: 'center' }}>
      <CheckCircle2 size={36} color="#2E7D32" style={{ margin: '0 auto', display: 'block' }} />
      <div style={{ fontWeight: 700, fontSize: '1.05rem', marginTop: 10 }}>Đã nộp bài thành công</div>
      <div style={{ color: '#888', fontSize: '0.88rem', marginTop: 4 }}>Trung tâm sẽ chấm và liên hệ phụ huynh để báo kết quả.</div>
      <div style={{ marginTop: 14, textAlign: 'left' }}><InfoSummary fields={fields} values={result} /></div>
      <div style={{ textAlign: 'left' }}><ReviewSection review={result.review} attempt={attempt} /></div>
      {onRetake && <button className="btn btn-ghost btn-sm" style={{ marginTop: 14 }} onClick={onRetake}><RotateCcw size={14} /> Làm lại đề</button>}
    </div>
  );
  const ratio = result.max_score > 0 ? result.score / result.max_score : 0;
  const tone = ratio >= 0.8 ? { c: '#2E7D32', b: '#E8F5E9' } : ratio >= 0.5 ? { c: '#E65100', b: '#FFF3E0' } : { c: '#C62828', b: '#FFEBEE' };
  return (
    <div className="card" style={{ marginTop: '1.25rem' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 14, marginBottom: 12 }}>
        <div style={{ width: 72, height: 72, borderRadius: '50%', display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 800, fontSize: '1.4rem', background: tone.b, color: tone.c, flexShrink: 0 }}>
          {result.score}
        </div>
        <div>
          <div style={{ fontSize: '0.8rem', color: '#888' }}>Điểm bài thi thử</div>
          <div style={{ fontWeight: 800, fontSize: '1.15rem' }}>{result.score}/{result.max_score} điểm</div>
        </div>
      </div>
      <InfoSummary fields={fields} values={result} />
      {result.feedback && (
        <div style={{ fontSize: '0.88rem', color: '#555', lineHeight: 1.6, marginTop: 12 }}>
          <strong>Nhận xét:</strong> {result.feedback}
        </div>
      )}
      <ReviewSection review={result.review} attempt={attempt} />
      <GradingDetails details={result.grading_details} />
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 16 }}>
        {onRetake && <button className="btn btn-ghost btn-sm" onClick={onRetake}><RotateCcw size={14} /> Làm lại đề</button>}
        <Link to={listPath} className="btn btn-outline btn-sm">Thử đề khác</Link>
        {listPath === '/thi-thu' && <a href="/#contact" className="btn btn-primary btn-sm">Đăng ký học thử</a>}
      </div>
    </div>
  );
}

// Xem lại sau khi thi xong: bài chấm (ảnh AI sửa trên bài làm), đáp án (file + đáp án từng câu), video chữa
function ReviewSection({ review, attempt }: { review: any; attempt: { id: number; token: string } | null }) {
  const [view, setView] = useState<{ title: string; files: string[] } | null>(null);
  const [video, setVideo] = useState(false);
  if (!review || !attempt) return null;
  const base = `/api/public/mock-exams/attempts/${attempt.id}`;
  const q = `?token=${encodeURIComponent(attempt.token)}`;
  const graded = Array.from({ length: review.graded_pages || 0 }, (_, i) => `${base}/graded/${i}.jpg${q}`);
  const answerUrl = review.answer_file_name ? `${base}/answer/${review.answer_file_name}${q}` : null;
  const objective = review.exam_type !== 'hsa' && hasObjectiveParts(parsePartsConfig(review.parts_config)) && review.structured_answers;
  if (!graded.length && !answerUrl && !review.solution_video_url && !objective) return null;
  return (
    <div style={{ marginTop: 16, padding: '0.9rem 1rem', background: '#F7F9FC', borderRadius: 10, border: '1px solid #E3EAF5' }}>
      <div style={{ fontWeight: 800, fontSize: '0.95rem', color: '#1A1A2E', marginBottom: 10 }}>Xem lại bài thi</div>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        {graded.length > 0 && (
          <button className="btn btn-primary btn-sm" onClick={() => setView({ title: 'Bài chấm', files: graded })}>
            <ImageIcon size={14} /> Xem bài chấm ({graded.length} trang)
          </button>
        )}
        {answerUrl && (
          <button className="btn btn-success btn-sm" onClick={() => setView({ title: 'Đáp án', files: [answerUrl] })}>
            <FileText size={14} /> Xem đáp án
          </button>
        )}
        {review.solution_video_url && (
          <button className="btn btn-secondary btn-sm" onClick={() => setVideo(true)}>
            <PlayCircle size={14} /> Video chữa đề
          </button>
        )}
      </div>
      {objective && <StructuredAnswerReview partsConfig={review.parts_config} structuredAnswers={review.structured_answers} />}
      {view && <FileViewer files={view.files} title={view.title} onClose={() => setView(null)} />}
      <Modal open={video} onClose={() => setVideo(false)} title="Video chữa đề" size="xl">
        {video && <VideoPlayer url={review.solution_video_url} type="youtube" />}
      </Modal>
    </div>
  );
}
