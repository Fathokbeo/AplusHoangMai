import { useEffect, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import api from '../../lib/api';
import PublicLayout from '../../components/PublicLayout';
import FileViewer from '../../components/FileViewer';
import VideoPlayer from '../../components/VideoPlayer';
import { PAGE_MAX } from '../../lib/layout';
import { MOCK_GRADES as GRADES } from '../../lib/mockInfoFields';
import { BookMarked, PlayCircle, FileText, ExternalLink, ArrowLeft, ChevronRight, Video, FileCheck, type LucideIcon } from 'lucide-react';

// Đề cương ôn tập — khách vãng lai (không cần đăng nhập) và học sinh đều xem được:
//   /de-cuong        chọn lớp 6–12 → các đề cương của lớp, chia theo đề mục (Giữa kì I, Cuối kì I…)
//   /de-cuong/:id    nội dung + video bài giảng + đáp án (file PDF / ảnh hoặc link) + video bài chữa (nếu có)
// Học sinh đã đăng nhập xem cùng nội dung đó ngay trong trang học: /student/outlines, /student/outlines/:id.

export type OutlineVideoData = { url: string; is_file: boolean } | null;
export type OutlineData = {
  id: number; grade: number; section_id: number | null; title: string; content: string; updated_at?: string;
  lecture_video: OutlineVideoData; solution_video: OutlineVideoData;
  answer_files: { url: string; name: string }[]; answer_url: string | null;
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
export function OutlineBrowser({ basePath }: { basePath: string }) {
  const [params, setParams] = useSearchParams();
  const [all, setAll] = useState<OutlineData[] | null>(null);
  const [sections, setSections] = useState<OutlineSection[]>([]);
  const [grade, setGrade] = useState<number | null>(() => {
    const q = params.get('lop');
    if (isGrade(q)) return Number(q);
    try { const s = localStorage.getItem(GRADE_KEY); return isGrade(s) ? Number(s) : null; } catch { return null; }
  });

  useEffect(() => {
    api.get('/public/outlines').then((r) => setAll(r.data)).catch(() => setAll([]));
    api.get('/public/outlines/sections').then((r) => setSections(r.data)).catch(() => setSections([]));
  }, []);

  const pick = (g: number) => {
    setGrade(g);
    try { localStorage.setItem(GRADE_KEY, String(g)); } catch { /* bỏ qua */ }
    params.set('lop', String(g));
    setParams(params, { replace: true });
  };

  const ofGrade = (g: number) => (all || []).filter((o) => Number(o.grade) === g);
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

  return (
    <>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 18 }}>
        {GRADES.map((g) => {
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

      {!grade ? (
        <div className="card" style={{ textAlign: 'center', color: '#888', padding: '2.5rem' }}>Chọn lớp ở trên để xem các đề cương ôn tập.</div>
      ) : all === null ? <div style={{ color: '#999' }}>Đang tải…</div> : list.length === 0 ? (
        <div className="card" style={{ textAlign: 'center', color: '#888', padding: '2.5rem' }}>Hiện chưa có đề cương lớp {grade} nào. Quay lại sau nhé!</div>
      ) : (
        <>
          <h2 className="section-title" style={{ margin: '0 0 1rem' }}>Đề cương lớp {grade}</h2>
          {groups.map((g) => (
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

function Block({ icon: Icon, title, children }: { icon: LucideIcon; title: string; children: ReactNode }) {
  return (
    <div className="card" style={{ padding: '1.1rem 1.2rem', marginBottom: 16 }}>
      <h3 style={{ margin: '0 0 12px', fontSize: '1rem', fontWeight: 800, color: '#1A1A2E', display: 'flex', alignItems: 'center', gap: 8 }}>
        <Icon size={18} color="#C62828" /> {title}
      </h3>
      {children}
    </div>
  );
}

// Nội dung 1 đề cương (dùng chung cho khách và học sinh). backTo: đường dẫn quay về danh sách
export function OutlineView({ outline: o, backTo }: { outline: OutlineData; backTo: string }) {
  const [viewer, setViewer] = useState<number | null>(null);
  const hasAnswer = o.answer_files.length > 0 || !!o.answer_url;
  return (
    <>
      <Link to={backTo} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, color: '#888', textDecoration: 'none', fontSize: '0.85rem', marginBottom: 8 }}>
        <ArrowLeft size={15} /> Đề cương lớp {o.grade}
      </Link>
      <h1 className="page-title" style={{ margin: '0 0 6px' }}>{o.title}</h1>
      <div style={{ marginBottom: 16 }}><Features o={o} /></div>

      {o.content && (
        <div className="card" style={{ padding: '1.1rem 1.2rem', marginBottom: 16, whiteSpace: 'pre-wrap', lineHeight: 1.7, fontSize: '0.92rem', color: '#333', overflowWrap: 'anywhere' }}>
          {o.content}
        </div>
      )}

      {o.lecture_video && (
        <Block icon={Video} title="Video bài giảng"><OutlineVideo video={o.lecture_video} label="Video bài giảng" /></Block>
      )}

      {hasAnswer && (
        <Block icon={FileCheck} title="Đáp án">
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            {o.answer_files.map((f, i) => (
              <button key={f.url} type="button" className="btn btn-ghost" style={{ border: '1px solid #E0E0E0', maxWidth: '100%' }} onClick={() => setViewer(i)}>
                <FileText size={15} color="#C62828" />
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{f.name || `Đáp án ${i + 1}`}</span>
              </button>
            ))}
            {o.answer_url && (
              <a className="btn btn-ghost" href={o.answer_url} target="_blank" rel="noreferrer" style={{ border: '1px solid #E0E0E0' }}>
                <ExternalLink size={15} /> Mở link đáp án
              </a>
            )}
          </div>
        </Block>
      )}

      {o.solution_video && (
        <Block icon={PlayCircle} title="Video bài chữa"><OutlineVideo video={o.solution_video} label="Video bài chữa" /></Block>
      )}

      {!o.content && !o.lecture_video && !hasAnswer && !o.solution_video && (
        <div className="card" style={{ textAlign: 'center', color: '#888', padding: '2rem' }}>Đề cương này chưa có nội dung.</div>
      )}

      {viewer != null && (
        <FileViewer key={viewer} title={`Đáp án — ${o.title}`} files={rotate(o.answer_files.map((f) => f.url), viewer)} onClose={() => setViewer(null)} />
      )}
    </>
  );
}
// FileViewer mở từ file đầu tiên → xoay danh sách để file vừa bấm hiện trước
const rotate = <T,>(a: T[], i: number) => [...a.slice(i), ...a.slice(0, i)];

// Tải 1 đề cương theo :id rồi hiện
export function OutlineDetailLoader({ backBase }: { backBase: string }) {
  const { id } = useParams();
  const navigate = useNavigate();
  const [o, setO] = useState<OutlineData | null | undefined>(undefined);
  useEffect(() => {
    setO(undefined);
    api.get(`/public/outlines/${id}`).then((r) => setO(r.data)).catch(() => setO(null));
  }, [id]);
  if (o === undefined) return <div style={{ color: '#999' }}>Đang tải…</div>;
  if (o === null) return (
    <div className="card" style={{ textAlign: 'center', color: '#888', padding: '2.5rem' }}>
      Không tìm thấy đề cương (có thể đã bị ẩn hoặc xoá).
      <div style={{ marginTop: 12 }}><button className="btn btn-primary btn-sm" onClick={() => navigate(backBase)}>Về danh sách đề cương</button></div>
    </div>
  );
  return <OutlineView outline={o} backTo={`${backBase}?lop=${o.grade}`} />;
}

// ─────────────── Trang công khai ───────────────
export function OutlineList() {
  return (
    <PublicLayout>
      <section style={{ maxWidth: PAGE_MAX, margin: '0 auto', padding: '2rem' }}>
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
      <section style={{ maxWidth: PAGE_MAX, margin: '0 auto', padding: '2rem' }}>
        <OutlineDetailLoader backBase="/de-cuong" />
      </section>
    </PublicLayout>
  );
}

// ─────────────── Trong trang học của học sinh ───────────────
export function StudentOutlines() {
  return (
    <div className="fade-in">
      <h1 className="page-title">Đề cương</h1>
      <p style={{ color: '#888', margin: '-0.5rem 0 1.25rem', fontSize: '0.9rem' }}>
        Đề cương ôn tập theo từng lớp: video bài giảng, đáp án và video bài chữa (nếu có).
      </p>
      <OutlineBrowser basePath="/student/outlines" />
    </div>
  );
}

export function StudentOutlineDetail() {
  return <div className="fade-in"><OutlineDetailLoader backBase="/student/outlines" /></div>;
}
