import { useEffect, useState } from 'react';
import type { CSSProperties } from 'react';
import { useLocation } from 'react-router-dom';
import { ExternalLink, MessageCircle } from 'lucide-react';
import api from '../lib/api';
import Modal from './Modal';
import FacebookIcon from './FacebookIcon';
import { MOBILE_TABBAR_H } from './MobileNav';

interface AssistantClass {
  id: number;
  title: string;
}

interface AssistantItem {
  id: number;
  full_name: string;
  url: string | null;
  classes: AssistantClass[];
}

const SCROLL_THRESHOLD = 8;
const hasUrl = (a: AssistantItem) => !!a.url;
const isFacebookUrl = (url: string) => /facebook\.com|fb\.com|m\.me/i.test(url);

// Nút nổi để học sinh mở nhanh trang cá nhân của trợ giảng. Đặt góc dưới TRÁI: các nút "Nộp bài", "Xem"…
// đều nằm ở cột phải của thẻ, đặt bên phải sẽ che mất.
export default function AssistantContactButton({ mobile }: { mobile: boolean }) {
  const { pathname } = useLocation();
  const [assistants, setAssistants] = useState<AssistantItem[]>([]);
  const [open, setOpen] = useState(false);
  const [compact, setCompact] = useState(false);

  // Gọi API một lần khi mount; lỗi thì im lặng, không hiện nút
  useEffect(() => {
    let cancelled = false;
    api.get<AssistantItem[]>('/student/assistants')
      .then((res) => {
        if (!cancelled && Array.isArray(res.data)) setAssistants(res.data);
      })
      .catch(() => {
        // Im lặng khi lỗi mạng hoặc API
      });
    return () => { cancelled = true; };
  }, []);

  // Cuộn xuống thì thu gọn thành bong bóng tròn, cuộn lên hoặc ở đầu trang thì hiện lại chữ
  useEffect(() => {
    let lastY = window.scrollY;
    const onScroll = () => {
      const y = window.scrollY;
      if (y <= SCROLL_THRESHOLD) {
        setCompact(false);
        lastY = y;
        return;
      }
      const delta = y - lastY;
      if (Math.abs(delta) < SCROLL_THRESHOLD) return;
      setCompact(delta > 0);
      lastY = y;
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  // Đang ở trang lớp học thì ưu tiên trợ giảng của lớp đó; không ai có url thì xét tất cả
  const classMatch = pathname.match(/^\/student\/classes\/(\d+)(?:\/|$)/);
  const classId = classMatch ? Number(classMatch[1]) : null;
  const classAssistants = classId !== null
    ? assistants.filter((a) => a.classes.some((c) => c.id === classId))
    : null;
  const activeList = classAssistants && classAssistants.some(hasUrl)
    ? classAssistants
    : assistants;

  if (!activeList.some(hasUrl)) return null;

  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const pillStyle: CSSProperties = {
    position: 'fixed',
    left: mobile ? 12 : 24,
    bottom: mobile ? `calc(${MOBILE_TABBAR_H + 12}px + env(safe-area-inset-bottom))` : 24,
    zIndex: 90,
    height: 44,
    minWidth: 44,
    padding: compact ? '0 12px' : '0 16px',
    borderRadius: 999,
    background: '#3A7D5C',
    color: '#FFFFFF',
    fontWeight: 700,
    fontSize: '0.9rem',
    lineHeight: 1.6, // đủ cao để dấu nặng / chân chữ không bị overflow:hidden cắt
    boxShadow: '0 4px 14px rgba(0, 0, 0, 0.22)',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    textDecoration: 'none',
    border: 'none',
    cursor: 'pointer',
    fontFamily: 'inherit',
    transition: reducedMotion ? 'none' : 'padding 220ms ease',
  };

  const labelStyle: CSSProperties = {
    display: 'inline-block',
    overflow: 'hidden',
    whiteSpace: 'nowrap',
    maxWidth: compact ? 0 : 160,
    opacity: compact ? 0 : 1,
    marginLeft: compact ? 0 : 8,
    transition: reducedMotion ? 'none' : 'max-width 220ms ease, opacity 180ms ease, margin-left 220ms ease',
  };

  const content = (
    <>
      <MessageCircle size={20} color="#FFFFFF" aria-hidden="true" style={{ flexShrink: 0 }} />
      <span style={labelStyle}>Liên hệ trợ giảng</span>
    </>
  );

  // Đúng 1 trợ giảng: mở thẳng liên kết tab mới
  if (activeList.length === 1) {
    const single = activeList[0];
    return (
      <a
        href={single.url!}
        target="_blank"
        rel="noopener noreferrer"
        aria-label="Liên hệ trợ giảng"
        title="Liên hệ trợ giảng"
        style={pillStyle}
      >
        {content}
      </a>
    );
  }

  // Từ 2 trợ giảng trở lên: mở danh sách trong Modal
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label="Liên hệ trợ giảng"
        title="Liên hệ trợ giảng"
        style={pillStyle}
      >
        {content}
      </button>

      <Modal open={open} onClose={() => setOpen(false)} title="Liên hệ trợ giảng">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {activeList.map((assistant) => {
            const url = assistant.url;
            const classText = assistant.classes.length > 0
              ? `Lớp ${assistant.classes.map((c) => c.title.replace(/^lớp\s+/i, '')).join(', ')}`
              : '';

            if (url) {
              return (
                <a
                  key={assistant.id}
                  href={url}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={() => setOpen(false)}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 12,
                    padding: '12px 14px',
                    borderRadius: 12,
                    border: '1px solid #E5EFEA',
                    background: '#F7FBF9',
                    color: '#1A1A2E',
                    textDecoration: 'none',
                  }}
                >
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontWeight: 700, fontSize: '0.95rem', color: '#1A1A2E' }}>
                      {assistant.full_name}
                    </div>
                    {classText && (
                      <div style={{ fontSize: '0.82rem', color: '#556B60', marginTop: 2 }}>
                        {classText}
                      </div>
                    )}
                  </div>
                  <span style={{ color: '#3A7D5C', flexShrink: 0, display: 'inline-flex', alignItems: 'center' }}>
                    {isFacebookUrl(url) ? <FacebookIcon size={18} /> : <ExternalLink size={17} aria-hidden="true" />}
                  </span>
                </a>
              );
            }

            return (
              <div
                key={assistant.id}
                aria-disabled="true"
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 12,
                  padding: '12px 14px',
                  borderRadius: 12,
                  border: '1px solid #EEEEEE',
                  background: '#F5F5F5',
                  color: '#888888',
                  cursor: 'not-allowed',
                }}
              >
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontWeight: 700, fontSize: '0.95rem', color: '#777777' }}>
                    {assistant.full_name}
                  </div>
                  {classText && (
                    <div style={{ fontSize: '0.82rem', color: '#999999', marginTop: 2 }}>
                      {classText}
                    </div>
                  )}
                  <div style={{ fontSize: '0.8rem', color: '#999999', marginTop: 2 }}>
                    Chưa có trang cá nhân
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </Modal>
    </>
  );
}
