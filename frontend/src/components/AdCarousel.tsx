import { useState, useEffect, useCallback } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';

interface Ad {
  id: number;
  image_path: string;
  title?: string;
  link?: string;
}

interface Props {
  ads: Ad[];
}

export default function AdCarousel({ ads }: Props) {
  const [current, setCurrent] = useState(0);

  const next = useCallback(() => setCurrent((c) => (ads.length ? (c + 1) % ads.length : 0)), [ads.length]);
  const prev = () => setCurrent((c) => (ads.length ? (c - 1 + ads.length) % ads.length : 0));

  useEffect(() => {
    if (ads.length > 0 && current >= ads.length) setCurrent(0);
  }, [ads.length, current]);

  useEffect(() => {
    if (ads.length <= 1) return;
    const timer = setInterval(next, 5000);
    return () => clearInterval(timer);
  }, [ads.length, next]);

  if (!ads.length) return null;

  const safeIndex = current < ads.length ? current : 0;
  const ad = ads[safeIndex];
  const content = (
    <div style={{ position: 'relative', overflow: 'hidden', borderRadius: 16 }}>
      <img
        src={`/uploads/ads/${ad.image_path}`}
        alt={ad.title || 'Quảng cáo'}
        /* Tỉ lệ cố định 12:5 (khuyên dùng ảnh 1920 × 800) — mọi ảnh quảng cáo hiển thị cùng khung */
        style={{ width: '100%', aspectRatio: '12 / 5', objectFit: 'cover', display: 'block' }}
      />
      {ad.title && (
        <div style={{
          position: 'absolute', bottom: 0, left: 0, right: 0,
          background: 'linear-gradient(transparent, rgba(0,0,0,0.6))',
          padding: '2rem 1.5rem 1.5rem',
          color: 'white', fontWeight: 700, fontSize: '1.2rem'
        }}>
          {ad.title}
        </div>
      )}

      {ads.length > 1 && (
        <>
          <button
            type="button"
            aria-label="Quảng cáo trước"
            title="Quảng cáo trước"
            onClick={(e) => { e.preventDefault(); e.stopPropagation(); prev(); }}
            style={{
              position: 'absolute', left: 12, top: '50%', transform: 'translateY(-50%)',
              background: 'rgba(255,255,255,0.9)', border: 'none', borderRadius: '50%',
              width: 36, height: 36, display: 'flex', alignItems: 'center', justifyContent: 'center',
              cursor: 'pointer', boxShadow: '0 2px 8px rgba(0,0,0,0.2)'
            }}
          >
            <ChevronLeft size={18} />
          </button>
          <button
            type="button"
            aria-label="Quảng cáo tiếp theo"
            title="Quảng cáo tiếp theo"
            onClick={(e) => { e.preventDefault(); e.stopPropagation(); next(); }}
            style={{
              position: 'absolute', right: 12, top: '50%', transform: 'translateY(-50%)',
              background: 'rgba(255,255,255,0.9)', border: 'none', borderRadius: '50%',
              width: 36, height: 36, display: 'flex', alignItems: 'center', justifyContent: 'center',
              cursor: 'pointer', boxShadow: '0 2px 8px rgba(0,0,0,0.2)'
            }}
          >
            <ChevronRight size={18} />
          </button>
          <div style={{ position: 'absolute', bottom: 4, left: '50%', transform: 'translateX(-50%)', display: 'flex', gap: 2 }}>
            {ads.map((_, i) => (
              <button
                key={i}
                type="button"
                aria-label={`Xem quảng cáo ${i + 1}`}
                title={`Xem quảng cáo ${i + 1}`}
                onClick={(e) => { e.preventDefault(); e.stopPropagation(); setCurrent(i); }}
                style={{
                  minHeight: 24, minWidth: 24, padding: '8px 4px',
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                  background: 'transparent', border: 'none', cursor: 'pointer',
                }}
              >
                <span style={{
                  display: 'block',
                  width: i === safeIndex ? 20 : 8, height: 8, borderRadius: 99,
                  background: i === safeIndex ? 'white' : 'rgba(255,255,255,0.5)',
                  transition: 'all 0.3s'
                }} />
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );

  if (ad.link) {
    return <a href={ad.link} target="_blank" rel="noopener noreferrer">{content}</a>;
  }
  return content;
}
