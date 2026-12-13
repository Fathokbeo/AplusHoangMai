import { useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { ChevronRight, ChevronDown, Bot, CalendarCheck, CalendarClock, CalendarDays, School } from 'lucide-react';
import api from '../lib/api';
import { formatDeadlineRemaining } from '../lib/homeworkParts';
import { SectionHeader, urgencyColor, EmptyState, SubmitProgress } from './overviewUi';
import useIsMobile from '../lib/useIsMobile';

// Phần "Tổng quát" cho giáo viên (và admin): bài đến hạn HÔM NAY, bài sắp đến hạn kèm tỉ lệ đã nộp,
// danh sách lớp kèm số liệu. Mỗi dòng bấm thẳng vào trang bài tập / lớp.
// `replaceDeadlines`: nếu truyền vào thì hiện nội dung này thay cho hai mục "Hôm nay" / "Sắp đến hạn" (trang admin).
export default function TeachingOverview({ onLoad, replaceDeadlines }: { onLoad?: (ov: any) => void; replaceDeadlines?: ReactNode }) {
  const isMobile = useIsMobile();
  const [ov, setOv] = useState<any>(null);
  const [now, setNow] = useState(() => Date.now());
  // Mục "Trong tuần" thu gọn / mở ra — nhớ lựa chọn trên máy này
  const [weekOpen, setWeekOpen] = useState(() => localStorage.getItem('ov_week_open') !== '0');
  const toggleWeek = () => setWeekOpen((v) => { localStorage.setItem('ov_week_open', v ? '0' : '1'); return !v; });

  useEffect(() => {
    // "Hôm nay" theo giờ máy người dùng
    const from = new Date(); from.setHours(0, 0, 0, 0);
    const to = new Date(); to.setHours(23, 59, 59, 999);
    // Tuần này: thứ Hai 00:00 → Chủ nhật 23:59 (giờ máy người dùng)
    const wFrom = new Date(from); wFrom.setDate(wFrom.getDate() - ((wFrom.getDay() + 6) % 7));
    const wTo = new Date(wFrom); wTo.setDate(wTo.getDate() + 6); wTo.setHours(23, 59, 59, 999);
    api.get('/teacher/overview', { params: { from: from.toISOString(), to: to.toISOString(), week_from: wFrom.toISOString(), week_to: wTo.toISOString() } })
      .then((r) => { setOv(r.data); onLoad?.(r.data); })
      .catch(() => setOv({ today: [], upcoming: [], classes: [], ai_pending: 0 }));
    const t = setInterval(() => setNow(Date.now()), 30000); // đồng hồ đếm ngược hạn nộp
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  if (!ov) return null;

  const today: any[] = ov.today || [];
  const week: any[] = ov.week || [];
  const weekday = (iso: string) => new Date(iso).toLocaleDateString('vi-VN', { weekday: 'short' });
  const dm = (iso: string) => { const d = new Date(iso); return `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}`; };
  const upcoming: any[] = ov.upcoming || [];
  const classes: any[] = ov.classes || [];
  const hm = (iso: string) => new Date(iso).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });

  return (
    <div>
      {ov.ai_pending > 0 && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, background: '#E3F2FD', color: '#1565C0', borderRadius: 10, padding: '0.7rem 1rem', marginBottom: 18, fontSize: '0.9rem' }}>
          <Bot size={18} /> Có <strong>{ov.ai_pending}</strong> bài nộp đang chờ / đang được AI chấm — điểm sẽ tự cập nhật.
        </div>
      )}

      {replaceDeadlines ?? (
      <div style={{ display: 'grid', gridTemplateColumns: isMobile ? 'minmax(0, 1fr)' : 'minmax(0, 1fr) minmax(0, 1fr)', gap: 24, alignItems: 'start' }}>
        <section>
          <SectionHeader title="Hôm nay" count={today.length}
            action={<span style={{ fontSize: '0.82rem', color: '#999' }}>{new Date().toLocaleDateString('vi-VN', { weekday: 'long', day: 'numeric', month: 'numeric' })}</span>} />
          {today.length === 0 ? (
            <EmptyState icon={<CalendarCheck size={30} />} title="Hôm nay không có bài nào đến hạn" text="Bài có hạn nộp trong ngày sẽ hiện ở đây." />
          ) : (
            <div className="list">
              {today.map((h) => {
                const left = new Date(h.due_date).getTime() - now;
                const passed = left <= 0;
                return (
                  <Link key={h.id} to={`/teacher/homework/${h.id}`} className="list-row">
                    <span style={{ width: 52, flexShrink: 0, textAlign: 'center' }}>
                      <span style={{ display: 'block', fontWeight: 700, fontSize: '1rem', color: passed ? '#999' : urgencyColor(left) }}>{hm(h.due_date)}</span>
                      <span style={{ display: 'block', fontSize: '0.7rem', color: '#999' }}>hạn nộp</span>
                    </span>
                    <div className="list-row-main">
                      <div className="list-row-title">{h.title}</div>
                      <div className="list-row-sub">
                        {h.class_title} · {passed
                          ? <span style={{ color: '#999' }}>đã hết hạn</span>
                          : <span style={{ color: urgencyColor(left), fontWeight: 600 }}>còn {formatDeadlineRemaining(left)}</span>}
                      </div>
                      <SubmitProgress submitted={h.submitted} total={h.total} muted={passed} />
                    </div>
                    {h.to_grade > 0 && <span className="badge badge-orange" style={{ whiteSpace: 'nowrap' }}>{h.to_grade} chờ GV chấm</span>}
                    <ChevronRight size={18} color="#CCC" />
                  </Link>
                );
              })}
            </div>
          )}

          {/* Trong tuần: các bài có hạn nộp trong tuần này (thứ Hai → Chủ nhật, trừ hôm nay) — bấm tiêu đề để thu gọn / mở */}
          <div style={{ marginTop: 20 }}>
            <SectionHeader
              title={<button type="button" onClick={toggleWeek} aria-expanded={weekOpen}
                style={{ all: 'unset', cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                {weekOpen ? <ChevronDown size={18} /> : <ChevronRight size={18} />} Trong tuần
              </button>}
              count={week.length}
              action={<button type="button" className="btn btn-ghost btn-sm" onClick={toggleWeek} style={{ fontSize: '0.8rem', color: '#999' }}>{weekOpen ? 'Thu gọn' : 'Mở ra'}</button>} />
            {weekOpen && (week.length === 0 ? (
              <EmptyState icon={<CalendarDays size={30} />} title="Tuần này không có bài nào khác đến hạn" text="Bài có hạn nộp từ thứ Hai đến Chủ nhật tuần này (trừ hôm nay) sẽ hiện ở đây." />
            ) : (
              <div className="list">
                {week.map((h) => {
                  const left = new Date(h.due_date).getTime() - now;
                  const passed = left <= 0;
                  return (
                    <Link key={h.id} to={`/teacher/homework/${h.id}`} className="list-row">
                      <span style={{ width: 52, flexShrink: 0, textAlign: 'center' }}>
                        <span style={{ display: 'block', fontWeight: 700, fontSize: '0.95rem', color: passed ? '#999' : urgencyColor(left), textTransform: 'capitalize' }}>{weekday(h.due_date)}</span>
                        <span style={{ display: 'block', fontSize: '0.7rem', color: '#999' }}>{dm(h.due_date)} · {hm(h.due_date)}</span>
                      </span>
                      <div className="list-row-main">
                        <div className="list-row-title">{h.title}</div>
                        <div className="list-row-sub">
                          {h.class_title} · {passed
                            ? <span style={{ color: '#999' }}>đã hết hạn</span>
                            : <span style={{ color: urgencyColor(left), fontWeight: 600 }}>còn {formatDeadlineRemaining(left)}</span>}
                        </div>
                        <SubmitProgress submitted={h.submitted} total={h.total} muted={passed} />
                      </div>
                      {h.to_grade > 0 && <span className="badge badge-orange" style={{ whiteSpace: 'nowrap' }}>{h.to_grade} chờ GV chấm</span>}
                      <ChevronRight size={18} color="#CCC" />
                    </Link>
                  );
                })}
              </div>
            ))}
          </div>
        </section>

        <section>
          <SectionHeader title="Sắp đến hạn" count={upcoming.length} />
          {upcoming.length === 0 ? (
            <EmptyState icon={<CalendarClock size={30} />} title="Không có bài nào sắp đến hạn" text="Các bài có hạn từ ngày mai trở đi." />
          ) : (
            <div className="list">
              {upcoming.map((h) => {
                const left = new Date(h.due_date).getTime() - now;
                return (
                  <Link key={h.id} to={`/teacher/homework/${h.id}`} className="list-row">
                    <div className="list-row-main">
                      <div className="list-row-title">{h.title}</div>
                      <div className="list-row-sub">{h.class_title} · <span style={{ color: urgencyColor(left), fontWeight: 600 }}>còn {formatDeadlineRemaining(left)}</span></div>
                      <SubmitProgress submitted={h.submitted} total={h.total} />
                    </div>
                    {h.to_grade > 0 && <span className="badge badge-orange" style={{ whiteSpace: 'nowrap' }}>{h.to_grade} chờ GV chấm</span>}
                    <ChevronRight size={18} color="#CCC" />
                  </Link>
                );
              })}
            </div>
          )}
        </section>
      </div>
      )}

      {/* Lớp học: bấm để vào lớp */}
      <section style={{ marginTop: '2rem' }}>
        <SectionHeader title="Lớp học" count={classes.length} />
        {classes.length === 0 ? (
          <EmptyState icon={<School size={30} />} title="Chưa có lớp nào" text="Vào một khóa học để tạo lớp." />
        ) : (
          <div className="list">
            {classes.map((c) => {
              const left = c.next_due ? new Date(c.next_due).getTime() - now : null;
              return (
                <Link key={c.id} to={`/teacher/classes/${c.id}`} className="list-row">
                  <span style={{ width: 42, height: 42, borderRadius: 10, background: '#FFEBEE', color: '#C62828', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                    <School size={20} />
                  </span>
                  <div className="list-row-main">
                    <div className="list-row-title">{c.title}{c.course_title && <span style={{ color: '#999', fontWeight: 500 }}> · {c.course_title}</span>}</div>
                    <div className="list-row-sub">
                      {c.student_count} học sinh · {c.homework_count} bài tập
                      {c.class_avg !== null && <> · TB tháng <strong style={{ color: '#E65100' }}>{c.class_avg}</strong></>}
                      {left !== null && <> · hạn gần nhất <span style={{ color: urgencyColor(left), fontWeight: 600 }}>còn {formatDeadlineRemaining(left)}</span></>}
                    </div>
                  </div>
                  {c.ai_waiting > 0 && <span className="badge badge-blue" style={{ whiteSpace: 'nowrap' }} title="Bài nộp đang chờ / đang được AI chấm — điểm sẽ tự cập nhật">{c.ai_waiting} chờ AI chấm</span>}
                  {c.to_grade > 0 && <span className="badge badge-orange" style={{ whiteSpace: 'nowrap' }} title="Bài cần giáo viên chấm tay: bài tập chưa có đáp án, hoặc AI chấm lỗi nhiều lần (bấm chấm lại / chấm tay)">{c.to_grade} chờ GV chấm</span>}
                  <ChevronRight size={18} color="#CCC" />
                </Link>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
