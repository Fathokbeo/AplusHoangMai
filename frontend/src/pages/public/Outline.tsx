import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import api from '../../lib/api';
import PublicLayout from '../../components/PublicLayout';
import PdfCanvasViewer from '../../components/PdfCanvasViewer';
import useIsMobile from '../../lib/useIsMobile';
import VideoPlayer from '../../components/VideoPlayer';
import { toast } from '../../components/Toast';
import { PAGE_MAX } from '../../lib/layout';
import { MOCK_GRADES as GRADES } from '../../lib/mockInfoFields';
import { useStudentLevels } from '../../lib/studentLevels';
import { yearsIn } from '../../lib/schoolYear';
import { BookMarked, PlayCircle, FileText, ExternalLink, ArrowLeft, ChevronRight, Video, FileCheck, Download, Minus, Plus, type LucideIcon } from 'lucide-react';

// Đề cương ôn tập — khách vãng lai (không cần đăng nhập) và học sinh đều xem được:
//   /de-cuong        chọn lớp 6–12 → các đề cương của lớp, chia theo đề mục (Giữa kì I, Cuối kì I…)
//   /de-cuong/:id    nội dung + video bài giảng + đáp án (file PDF / ảnh hoặc link) + video bài chữa (nếu có)
// Học sinh đã đăng nhập xem cùng nội dung đó ngay trong trang học: /student/outlines, /student/outlines/:id.

export type OutlineVideoData = { url: string; is_file: boolean } | null;
export type OutlineData = {
  id: number; grade: number; section_id: number | null; school_year?: string | null; title: string; content: string; updated_at?: string;
  lecture_video: OutlineVideoData; solution_video: OutlineVideoData;
  outline_files: { url: string; name: string }[]; answer_files: { url: string; name: string }[]; answer_url: string | null;
};
export type OutlineSection = { id: number; grade: number; name: string; display_order: number };

const GRADE_KEY = 'aplus-outline-grade';
const isGrade = (v: unknown) => GRADES.includes(Number(v));

// Link phát được ngay trên trang (YouTube, Vimeo, file video trực tiếp); link khác → mở tab mới
const PLAYABLE = /(youtube\.com|youtu\.be|vimeo\.com|facebook\.com\/.*\/videos|\.(mp4|webm|ogg|mov|m4v|m3u8)(\?|#|$))/i;
export const isPlayable = (v: NonNullable<OutlineVideoData>) => v.is_file || PLAYABLE.test(v.url);

export function OutlineVideo({ video, label }: { video: NonNullable<OutlineVideoData>; label: string }) {
  if (isPlayable(video)) return <VideoPlayer url={video.url} type="url" />;
  return (
    <a className="btn btn-ghost" href={video.url} target="_blank" rel="noreferrer" style={{ border: '1px solid #E0E0E0' }}>
      <ExternalLink size={15} /> Mở {label.toLowerCase()}
    </a>
  );
}

// Huy hiệu những thứ đề cương có (hiện trên thẻ)
function Features({ o }: { o: OutlineData }) {
  const items: [boolean, LucideIcon, string][] = [
    [o.outline_files.length > 0, FileText, 'File đề cương'],
    [!!o.lecture_video, Video, 'Video bài giảng'],
    [o.answer_files.length > 0 || !!o.answer_url, FileCheck, 'Đáp án'],
    [!!o.solution_video, PlayCircle, 'Video chữa'],
  ];
  return (
    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
      {items.filter(([on]) => on).map(([, Icon, label]) => (
        <span key={label} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: '0.74rem', fontWeight: 600, color: '#AD1457', background: '#FCE4EC', borderRadius: 99, padding: '2px 9px' }}>
          <Icon size={12} /> {label}
        </span>
      ))}
    </div>
  );
}

function OutlineCard({ o, to }: { o: OutlineData; to: string }) {
  return (
    <Link to={to} className="card" style={{ padding: '1.1rem 1.2rem', display: 'flex', flexDirection: 'column', gap: 8, textDecoration: 'none', color: 'inherit', transition: 'box-shadow 0.15s, transform 0.15s' }}
      onMouseEnter={(e) => { e.currentTarget.style.boxShadow = '0 6px 18px rgba(0,0,0,0.1)'; e.currentTarget.style.transform = 'translateY(-2px)'; }}
      onMouseLeave={(e) => { e.currentTarget.style.boxShadow = ''; e.currentTarget.style.transform = ''; }}>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
        <div style={{ width: 38, height: 38, borderRadius: 10, background: '#FFEBEE', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
          <BookMarked size={19} color="#C62828" />
        </div>
        <div style={{ flex: 1, minWidth: 0, fontWeight: 800, fontSize: '1rem', color: '#1A1A2E', lineHeight: 1.35 }}>{o.title}</div>
      </div>
      {o.content && (
        <div style={{ fontSize: '0.83rem', color: '#777', lineHeight: 1.5, display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden', whiteSpace: 'pre-line' }}>{o.content}</div>
      )}
      <Features o={o} />
      <div style={{ marginTop: 'auto', paddingTop: 4, color: '#C62828', fontWeight: 700, fontSize: '0.85rem', display: 'flex', alignItems: 'center', gap: 2 }}>
        Xem đề cương <ChevronRight size={15} />
      </div>
    </Link>
  );
}

// Chọn lớp → danh sách đề cương (dùng ở trang công khai và trong trang học của học sinh)
// only: chỉ hiện các lớp này (trang học sinh — đúng khối em đang học); không truyền / rỗng = mọi lớp
export function OutlineBrowser({ basePath, only }: { basePath: string; only?: number[] }) {
  const [params, setParams] = useSearchParams();
  const shown = only && only.length ? GRADES.filter((g) => only.includes(g)) : GRADES;
  const [all, setAll] = useState<OutlineData[] | null>(null);
  const [sections, setSections] = useState<OutlineSection[]>([]);
  const [yearFilter, setYearFilter] = useState<string>('all');
  const [grade, setGrade] = useState<number | null>(() => {
    const ok = (v: unknown) => isGrade(v) && shown.includes(Number(v));
    const q = params.get('lop');
    if (ok(q)) return Number(q);
    try { const s = localStorage.getItem(GRADE_KEY); if (ok(s)) return Number(s); } catch { /* bỏ qua */ }
    return shown.length < GRADES.length ? shown[0] : null; // học sinh: mở sẵn lớp đầu tiên em đang học
  });

  useEffect(() => {
    api.get('/public/outlines').then((r) => setAll(r.data)).catch(() => { toast.error('Không thể tải danh sách đề cương'); setAll([]); });
    api.get('/public/outlines/sections').then((r) => setSections(r.data)).catch(() => setSections([]));
  }, []);

  const [sec, setSec] = useState('all'); // ô thả xuống đề mục (Giữa kì I, Cuối kì I…)
  const pick = (g: number) => {
    setGrade(g);
    setSec('all');
    try { localStorage.setItem(GRADE_KEY, String(g)); } catch { /* bỏ qua */ }
    params.set('lop', String(g));
    setParams(params, { replace: true });
  };

  // Lọc theo năm học trước khi chia lớp/đề mục để số đếm trên chip khớp năm học đang chọn
  const years = yearsIn(all || []);
  const hasBlankYear = (all || []).some((o) => !o.school_year);
  const filteredAll = (all || []).filter((o) => (yearFilter === 'all' ? true : yearFilter === '' ? !o.school_year : o.school_year === yearFilter));

  const ofGrade = (g: number) => filteredAll.filter((o) => Number(o.grade) === g);
  const list = grade ? ofGrade(grade) : [];
  // Chia theo đề mục đúng thứ tự admin xếp; đề cương chưa phân mục → "Đề cương khác"
  const groups: { key: string; title: string | null; list: OutlineData[] }[] = [];
  if (grade) {
    sections.filter((s) => Number(s.grade) === grade).forEach((s) => {
      const l = list.filter((o) => o.section_id === s.id);
      if (l.length) groups.push({ key: `s${s.id}`, title: s.name, list: l });
    });
    const rest = list.filter((o) => !groups.some((g) => g.list.includes(o)));
    if (rest.length) groups.push({ key: 'rest', title: groups.length ? 'Đề cương khác' : null, list: rest });
  }

  const titled = groups.filter((g) => g.title);
  const shownGroups = groups.some((g) => g.key === sec) ? groups.filter((g) => g.key === sec) : groups;

  return (
    <>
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
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 18 }}>
        {shown.map((g) => {
          const on = grade === g;
          const n = all ? ofGrade(g).length : null;
          return (
            <button key={g} type="button" onClick={() => pick(g)} className="btn btn-sm" style={{
              borderRadius: 99, padding: '0.45rem 1rem', fontWeight: 700,
              background: on ? '#C62828' : 'white', color: on ? 'white' : '#444',
              border: on ? '1px solid #C62828' : '1px solid #E0E0E0', boxShadow: on ? '0 2px 8px rgba(0,0,0,0.18)' : 'none',
            }}>
              Lớp {g}{n != null ? <span style={{ fontWeight: 500, opacity: 0.8 }}> · {n}</span> : null}
            </button>
          );
        })}
      </div>

      {grade && titled.length > 0 && (
        <div style={{ marginBottom: 16 }}>
          <select className="input" aria-label="Đề mục" value={sec} onChange={(e) => setSec(e.target.value)}
            style={{ width: 'auto', minWidth: 220, maxWidth: '100%', padding: '0.45rem 0.75rem', fontSize: '0.9rem', fontWeight: 600 }}>
            <option value="all">Tất cả đề cương ({list.length})</option>
            {titled.map((g) => <option key={g.key} value={g.key}>{g.title} ({g.list.length})</option>)}
          </select>
        </div>
      )}

      {!grade ? (
        <div className="card" style={{ textAlign: 'center', color: '#888', padding: '2.5rem' }}>Chọn lớp ở trên để xem các đề cương ôn tập.</div>
      ) : all === null ? <div style={{ color: '#999' }}>Đang tải…</div> : list.length === 0 ? (
        <div className="card" style={{ textAlign: 'center', color: '#888', padding: '2.5rem' }}>Hiện chưa có đề cương lớp {grade} nào. Quay lại sau nhé!</div>
      ) : (
        <>
          <h2 className="section-title" style={{ margin: '0 0 1rem' }}>Đề cương lớp {grade}</h2>
          {shownGroups.map((g) => (
            <div key={g.key} style={{ marginBottom: 26 }}>
              {g.title && (
                <h3 style={{ margin: '0 0 12px', fontSize: '1.02rem', fontWeight: 800, color: '#1A1A2E', display: 'flex', alignItems: 'center', gap: 8, borderLeft: '4px solid #C62828', paddingLeft: 10 }}>
                  {g.title} <span style={{ fontSize: '0.8rem', fontWeight: 600, color: '#999' }}>{g.list.length} đề cương</span>
                </h3>
              )}
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(260px, 100%), 1fr))', gap: 18 }}>
                {g.list.map((o) => <OutlineCard key={o.id} o={o} to={`${basePath}/${o.id}`} />)}
              </div>
            </div>
          ))}
        </>
      )}
    </>
  );
}

// ─────────────── Xem 1 đề cương (kiểu YouTube) ───────────────
// Trái: khung xem lớn (file đề cương / video / đáp án đang chọn) + tiêu đề và nội dung bên dưới.
// Phải: danh sách lựa chọn (File đề cương, Video bài giảng, Đáp án, Video bài chữa) + đề cương khác cùng lớp.
// Mục đang xem nằm trên đường dẫn (?xem=…) để gửi link đúng phần cho người khác.
type ViewItem = {
  key: string; group: string; short: string; label: string; icon: LucideIcon; color: string;
  file?: string; video?: NonNullable<OutlineVideoData>;
  name?: string; // tên file gốc khi tải về
};
// Link tải về được: file đề cương / đáp án, hoặc video đã tải lên máy chủ (video là link YouTube… thì không tải được)
function downloadOf(it: ViewItem, title: string): { url: string; name: string } | null {
  if (it.file) return { url: it.file, name: it.name || it.label };
  if (it.video?.is_file) {
    const ext = (it.video.url.split('?')[0].match(/\.\w+$/) || ['.mp4'])[0];
    return { url: it.video.url, name: `${title} - ${it.group}${ext}` };
  }
  return null;
}
const isPdfUrl = (url: string) => url.split('?')[0].toLowerCase().endsWith('.pdf');
const ZOOM_MIN = 0.5, ZOOM_MAX = 3, ZOOM_STEP = 0.25;
const round2 = (n: number) => Math.round(n * 100) / 100;

function viewItemsOf(o: OutlineData): ViewItem[] {
  const multi = (n: number, i: number) => (n > 1 ? ` (${i + 1}/${n})` : '');
  const nth = (n: number, i: number) => (n > 1 ? ` ${i + 1}` : ''); // tên ngắn trên thanh chọn (điện thoại)
  return [
    ...o.outline_files.map((f, i): ViewItem => ({ key: `de-${i + 1}`, group: 'Đề cương', short: `Đề cương${nth(o.outline_files.length, i)}`, label: f.name || `Đề cương${multi(o.outline_files.length, i)}`, icon: FileText, color: '#C62828', file: f.url, name: f.name })),
    ...(o.lecture_video ? [{ key: 'bai-giang', group: 'Video bài giảng', short: 'Bài giảng', label: 'Video bài giảng', icon: Video, color: '#1565C0', video: o.lecture_video }] : []),
    ...o.answer_files.map((f, i): ViewItem => ({ key: `dap-an-${i + 1}`, group: 'Đáp án', short: `Đáp án${nth(o.answer_files.length, i)}`, label: f.name || `Đáp án${multi(o.answer_files.length, i)}`, icon: FileCheck, color: '#2E7D32', file: f.url, name: f.name })),
    ...(o.solution_video ? [{ key: 'video-chua', group: 'Video bài chữa', short: 'Video chữa', label: 'Video bài chữa', icon: PlayCircle, color: '#AD1457', video: o.solution_video }] : []),
  ];
}

// Khung xem file: PDF vẽ bằng pdf.js (chạy được cả trên điện thoại) + nút phóng to/nhỏ; ảnh thì ôm sát ảnh, không nền đen thừa
function FileStage({ url, height }: { url: string; height: string }) {
  const [zoom, setZoom] = useState(1);
  useEffect(() => setZoom(1), [url]);
  if (!isPdfUrl(url)) {
    return (
      <div style={{ background: '#F5F5F5', borderRadius: 12, overflow: 'hidden', display: 'flex', justifyContent: 'center' }}>
        <img src={url} alt="" style={{ maxWidth: '100%', maxHeight: height, width: 'auto', height: 'auto', objectFit: 'contain', display: 'block' }} />
      </div>
    );
  }
  return (
    <div style={{ position: 'relative', height, background: '#2A2A35', borderRadius: 12, overflow: 'hidden' }}>
      <PdfCanvasViewer url={url} zoom={zoom} />
      <div style={{
        position: 'absolute', bottom: 14, right: 14, display: 'flex', alignItems: 'center', gap: 2,
        background: 'rgba(32,32,40,0.72)', backdropFilter: 'blur(8px)', borderRadius: 99, boxShadow: '0 4px 16px rgba(0,0,0,0.35)', padding: 3,
      }}>
        <button type="button" className="zoom-pill-btn" title="Thu nhỏ" aria-label="Thu nhỏ" disabled={zoom <= ZOOM_MIN} onClick={() => setZoom((z) => Math.max(ZOOM_MIN, round2(z - ZOOM_STEP)))}><Minus size={15} /></button>
        <span style={{ fontSize: '0.76rem', fontWeight: 700, color: '#fff', minWidth: 40, textAlign: 'center' }}>{Math.round(zoom * 100)}%</span>
        <button type="button" className="zoom-pill-btn" title="Phóng to" aria-label="Phóng to" disabled={zoom >= ZOOM_MAX} onClick={() => setZoom((z) => Math.min(ZOOM_MAX, round2(z + ZOOM_STEP)))}><Plus size={15} /></button>
      </div>
    </div>
  );
}

// "Ảnh thu nhỏ" giống danh sách video bên phải của YouTube
function Thumb({ icon: Icon, color, active }: { icon: LucideIcon; color: string; active?: boolean }) {
  return (
    <div style={{ width: 96, height: 56, borderRadius: 8, flexShrink: 0, background: `${color}14`, border: active ? `2px solid ${color}` : '2px solid transparent', display: 'flex', alignItems: 'center', justifyContent: 'center', position: 'relative' }}>
      <Icon size={24} color={color} />
      {active && <span style={{ position: 'absolute', bottom: 3, right: 4, fontSize: '0.6rem', fontWeight: 800, color: 'white', background: color, borderRadius: 4, padding: '0 4px' }}>ĐANG XEM</span>}
    </div>
  );
}

const rowStyle = (active: boolean): React.CSSProperties => ({
  display: 'flex', alignItems: 'center', gap: 10, width: '100%', textAlign: 'left', cursor: 'pointer', font: 'inherit', color: 'inherit',
  padding: 8, borderRadius: 10, border: 'none', textDecoration: 'none', background: active ? '#FFEBEE' : 'transparent', transition: 'background 0.15s',
});
const hoverOn = (active: boolean) => ({
  onMouseEnter: (e: React.MouseEvent<HTMLElement>) => { if (!active) e.currentTarget.style.background = '#F2F2F2'; },
  onMouseLeave: (e: React.MouseEvent<HTMLElement>) => { if (!active) e.currentTarget.style.background = 'transparent'; },
});
// Nút chọn mục trên điện thoại (dạng viên thuốc, vuốt ngang)
const chipStyle = (on: boolean, color: string): React.CSSProperties => ({
  display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0, whiteSpace: 'nowrap', cursor: 'pointer', font: 'inherit', textDecoration: 'none',
  fontSize: '0.85rem', fontWeight: 700, padding: '8px 14px', borderRadius: 99,
  background: on ? color : 'white', color: on ? 'white' : '#333', border: on ? `1px solid ${color}` : '1px solid #E0E0E0',
  boxShadow: on ? '0 2px 8px rgba(0,0,0,0.15)' : 'none',
});
const clamp2: React.CSSProperties = { overflow: 'hidden', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflowWrap: 'anywhere' };

function RowText({ group, color, label, bold }: { group?: string; color?: string; label: string; bold?: boolean }) {
  return (
    <div style={{ minWidth: 0, flex: 1 }}>
      {group && <div style={{ fontSize: '0.72rem', fontWeight: 700, color, textTransform: 'uppercase', letterSpacing: 0.3 }}>{group}</div>}
      <div style={{ fontSize: '0.86rem', fontWeight: bold ? 800 : 600, color: '#1A1A2E', lineHeight: 1.35, ...clamp2 }}>{label}</div>
    </div>
  );
}

// Nội dung 1 đề cương (dùng chung cho khách và học sinh). basePath: đường dẫn danh sách (/de-cuong hoặc /student/outlines)
export function OutlineView({ outline: o, basePath }: { outline: OutlineData; basePath: string }) {
  const wide = !useIsMobile(960);
  const [params, setParams] = useSearchParams();
  const [others, setOthers] = useState<OutlineData[]>([]);
  const items = viewItemsOf(o);
  const current = items.find((it) => it.key === params.get('xem')) || items[0] || null;
  const dl = current ? downloadOf(current, o.title) : null;
  const stageRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    api.get('/public/outlines', { params: { grade: o.grade } })
      .then((r) => setOthers(r.data.filter((x: OutlineData) => x.id !== o.id))).catch(() => setOthers([]));
  }, [o.id, o.grade]);

  const pick = (key: string) => {
    params.set('xem', key);
    setParams(params, { replace: true });
    // Điện thoại: khung xem bị cuộn khuất (vd đổi từ PDF cao sang video thấp) thì cuộn lên cho thấy mục vừa chọn.
    // Đo SAU khi khung đã đổi cỡ (khung hình mới vẽ xong).
    if (!wide) requestAnimationFrame(() => requestAnimationFrame(() => {
      const el = stageRef.current;
      if (el && el.getBoundingClientRect().top < 60) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }));
  };

  const stage = !current ? (
    <div className="card" style={{ textAlign: 'center', color: '#888', padding: '2.5rem' }}>Đề cương này chưa có file hay video nào — xem nội dung bên dưới.</div>
  ) : current.video ? (
    isPlayable(current.video) ? <VideoPlayer key={current.key} url={current.video.url} type="url" /> : (
      <div style={{ aspectRatio: '16/9', background: '#1A1A2E', borderRadius: 12, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 12, color: 'rgba(255,255,255,0.8)', padding: 16, textAlign: 'center' }}>
        <current.icon size={40} />
        <div style={{ fontSize: '0.9rem' }}>Video này mở ở trang gốc</div>
        <a className="btn btn-primary" href={current.video.url} target="_blank" rel="noreferrer"><ExternalLink size={15} /> Mở {current.group.toLowerCase()}</a>
      </div>
    )
  ) : <FileStage url={current.file!} height={wide ? 'max(480px, calc(100vh - 190px))' : '62vh'} />;

  const info = (
    <div style={{ marginTop: 14 }}>
      <h1 className="page-title" style={{ margin: '0 0 8px', overflowWrap: 'anywhere' }}>{o.title}</h1>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 12 }}>
        <span className="badge badge-blue">Lớp {o.grade}</span>
        <Features o={o} />
        {dl && (
          // download: tải hẳn file về máy (giữ tên gốc) thay vì mở trong tab mới
          <a className="btn btn-primary btn-sm" href={dl.url} download={dl.name} style={{ marginLeft: 'auto' }}>
            <Download size={14} /> Tải {current!.group.toLowerCase()} về
          </a>
        )}
      </div>
      {o.content && (
        <div style={{ background: '#ECECEC', borderRadius: 12, padding: '0.9rem 1.1rem', whiteSpace: 'pre-wrap', lineHeight: 1.7, fontSize: '0.92rem', color: '#333', overflowWrap: 'anywhere' }}>
          {o.content}
        </div>
      )}
    </div>
  );

  const side = (
    <div>
      {wide && (items.length > 0 || o.answer_url) && (
        <div className="card" style={{ padding: 8, marginBottom: 14 }}>
          <div style={{ padding: '6px 8px 8px', fontWeight: 800, fontSize: '0.95rem', color: '#1A1A2E' }}>Trong đề cương này</div>
          {items.map((it) => {
            const on = current?.key === it.key;
            return (
              <button key={it.key} type="button" onClick={() => pick(it.key)} style={rowStyle(on)} {...hoverOn(on)}>
                <Thumb icon={it.icon} color={it.color} active={on} />
                <RowText group={it.group} color={it.color} label={it.label} bold={on} />
              </button>
            );
          })}
          {o.answer_url && (
            <a href={o.answer_url} target="_blank" rel="noreferrer" style={rowStyle(false)} {...hoverOn(false)}>
              <Thumb icon={ExternalLink} color="#2E7D32" />
              <RowText group="Đáp án" color="#2E7D32" label="Mở link đáp án ↗" />
            </a>
          )}
        </div>
      )}
      {others.length > 0 && (
        <div>
          <div style={{ fontWeight: 800, fontSize: '0.95rem', color: '#1A1A2E', margin: '4px 8px 6px' }}>Đề cương khác — Lớp {o.grade}</div>
          {others.map((x) => (
            <Link key={x.id} to={`${basePath}/${x.id}`} style={rowStyle(false)} {...hoverOn(false)}>
              <Thumb icon={BookMarked} color="#C62828" />
              <div style={{ minWidth: 0, flex: 1 }}>
                <div style={{ fontSize: '0.86rem', fontWeight: 700, color: '#1A1A2E', lineHeight: 1.35, ...clamp2 }}>{x.title}</div>
                <div style={{ fontSize: '0.75rem', color: '#888', marginTop: 2 }}>{viewItemsOf(x).length} mục{x.solution_video ? ' · có video chữa' : ''}</div>
              </div>
            </Link>
          ))}
        </div>
      )}
    </div>
  );

  return (
    <>
      <Link to={`${basePath}?lop=${o.grade}`} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, color: '#888', textDecoration: 'none', fontSize: '0.85rem', marginBottom: 10 }}>
        <ArrowLeft size={15} /> Đề cương lớp {o.grade}
      </Link>
      {wide ? (
        <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) 380px', gap: 24, alignItems: 'start' }}>
          <div style={{ minWidth: 0 }}>{stage}{info}</div>
          <div style={{ position: 'sticky', top: 86, maxHeight: 'calc(100vh - 100px)', overflowY: 'auto' }}>{side}</div>
        </div>
      ) : (
        <>
          <div ref={stageRef} style={{ scrollMarginTop: 80 }}>{stage}</div>
          {/* Điện thoại: thanh chọn mục nằm ngay dưới khung xem (vuốt ngang), như các tab dưới video YouTube */}
          {(items.length > 1 || o.answer_url) && (
            <div style={{ display: 'flex', gap: 8, overflowX: 'auto', padding: '12px 2px 2px', margin: '0 -2px', scrollbarWidth: 'none' }}>
              {items.map((it) => {
                const on = current?.key === it.key;
                return (
                  <button key={it.key} type="button" onClick={() => pick(it.key)} style={chipStyle(on, it.color)}>
                    <it.icon size={15} /> {it.short}
                  </button>
                );
              })}
              {o.answer_url && (
                <a href={o.answer_url} target="_blank" rel="noreferrer" style={chipStyle(false, '#2E7D32')}><ExternalLink size={15} /> Link đáp án</a>
              )}
            </div>
          )}
          {info}
          <div style={{ marginTop: 18 }}>{side}</div>
        </>
      )}
    </>
  );
}

// Tải 1 đề cương theo :id rồi hiện
export function OutlineDetailLoader({ backBase }: { backBase: string }) {
  const { id } = useParams();
  const navigate = useNavigate();
  const [o, setO] = useState<OutlineData | null | undefined>(undefined);
  useEffect(() => {
    let cancelled = false;
    setO(undefined);
    api.get(`/public/outlines/${id}`)
      .then((r) => { if (!cancelled) setO(r.data); })
      .catch(() => { if (!cancelled) setO(null); });
    return () => { cancelled = true; };
  }, [id]);
  if (o === undefined) return <div style={{ color: '#999' }}>Đang tải…</div>;
  if (o === null) return (
    <div className="card" style={{ textAlign: 'center', color: '#888', padding: '2.5rem' }}>
      Không tìm thấy đề cương (có thể đã bị ẩn hoặc xoá).
      <div style={{ marginTop: 12 }}><button className="btn btn-primary btn-sm" onClick={() => navigate(backBase)}>Về danh sách đề cương</button></div>
    </div>
  );
  return <OutlineView key={o.id} outline={o} basePath={backBase} />;
}

// ─────────────── Trang công khai ───────────────
export function OutlineList() {
  return (
    <PublicLayout>
      <section style={{ maxWidth: PAGE_MAX, margin: '0 auto', padding: 'clamp(1rem, 4vw, 2rem)' }}>
        <h1 className="page-title" style={{ margin: 0 }}>Đề cương</h1>
        <p style={{ color: '#888', margin: '4px 0 1.25rem', fontSize: '0.9rem' }}>
          Đề cương ôn tập miễn phí theo từng lớp, không cần tài khoản. Mỗi đề cương có video bài giảng, đáp án và video bài chữa (nếu có).
        </p>
        <OutlineBrowser basePath="/de-cuong" />
      </section>
    </PublicLayout>
  );
}

export default function OutlineDetail() {
  return (
    <PublicLayout>
      <section style={{ maxWidth: PAGE_MAX, margin: '0 auto', padding: 'clamp(1rem, 4vw, 2rem)' }}>
        <OutlineDetailLoader backBase="/de-cuong" />
      </section>
    </PublicLayout>
  );
}

// ─────────────── Trong trang học của học sinh ───────────────
// Học sinh chỉ thấy đề cương đúng khối đang học (học TSA / HSA → đề cương lớp 12); không suy ra được → mọi lớp
export function StudentOutlines() {
  const levels = useStudentLevels();
  const only = levels ? [...new Set([...levels.grades, ...(levels.tracks.length ? [12] : [])])] : [];
  return (
    <div className="fade-in">
      <h1 className="page-title">Đề cương</h1>
      <p style={{ color: '#888', margin: '-0.5rem 0 1.25rem', fontSize: '0.9rem' }}>
        Đề cương ôn tập {only.length ? `lớp ${[...only].sort((x, y) => x - y).join(', ')} — đúng khối em đang học` : 'theo từng lớp'}: video bài giảng, đáp án và video bài chữa (nếu có).
      </p>
      {levels ? <OutlineBrowser basePath="/student/outlines" only={only} /> : <div style={{ color: '#999' }}>Đang tải…</div>}
    </div>
  );
}

export function StudentOutlineDetail() {
  return <div className="fade-in"><OutlineDetailLoader backBase="/student/outlines" /></div>;
}
