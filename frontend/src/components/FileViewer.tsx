import { lazy, Suspense, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight, Download, FileText } from 'lucide-react';
import useIsMobile from '../lib/useIsMobile';
import ZoomPane, { ZoomPill } from './ZoomPane';

const PdfCanvasViewer = lazy(() => import('./PdfCanvasViewer'));
const isPdf = (url: string) => url.split('?')[0].toLowerCase().endsWith('.pdf');

// Xem 1 hoặc nhiều tài liệu (ảnh / PDF). Có điều hướng + dải thumbnail khi nhiều file.
// title: tiêu đề (mặc định "Xem tài liệu"). aside: nội dung cột bên phải (vd chi tiết chấm từng câu) —
// màn hình hẹp thì xếp xuống dưới ảnh. headerExtra: nút thêm ở thanh tiêu đề.
export default function FileViewer({ files, onClose, title, aside, headerExtra }: {
  files: string[]; onClose: () => void; title?: string; aside?: ReactNode; headerExtra?: ReactNode;
}) {
  const [idx, setIdx] = useState(0);
  const [pdfZoom, setPdfZoom] = useState<{ url: string; z: number }>({ url: '', z: 1 });
  const [nat, setNat] = useState<{ url: string; w: number; h: number } | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const lastScrolledUrlRef = useRef<string | null>(null);
  const isMobile = useIsMobile(899);

  const count = files?.length || 0;
  const i = count > 0 ? Math.min(idx, count - 1) : 0;
  const url = count > 0 ? files[i] : '';
  const curNat = nat && nat.url === url ? nat : null;
  const curPdfZoom = pdfZoom.url === url ? pdfZoom.z : 1;

  // Chuyển sang trang ảnh khác: giữ mức zoom, cuộn về mép trên và giữa theo chiều ngang
  useLayoutEffect(() => {
    if (!curNat || lastScrolledUrlRef.current === url) return;
    const sc = wrapRef.current?.parentElement;
    if (!sc) return;
    sc.scrollTop = 0;
    sc.scrollLeft = Math.max(0, (sc.scrollWidth - sc.clientWidth) / 2);
    lastScrolledUrlRef.current = url;
  }, [url, curNat]);

  if (!files || files.length === 0) return null;
  const wide = !isMobile;
  const multi = files.length > 1;
  const go = (delta: number) => setIdx((p) => (p + delta + files.length) % files.length);

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div style={{ background: 'white', borderRadius: 12, width: '90vw', height: '90vh', overflow: 'hidden', display: 'flex', flexDirection: 'column' }}
        onClick={(e) => e.stopPropagation()}>
        <div style={{ padding: '0.75rem 1rem', borderBottom: '1px solid #EEE', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span style={{ fontWeight: 600, minWidth: 0 }}>{title || 'Xem tài liệu'} {multi && <span style={{ color: '#888', fontWeight: 400 }}>({i + 1}/{files.length})</span>}</span>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            {headerExtra}
            <a className="btn btn-ghost btn-sm" href={url} target="_blank" rel="noreferrer"><Download size={13} /> Tải về</a>
            <button className="btn btn-ghost btn-sm" onClick={onClose}>Đóng</button>
          </div>
        </div>

        <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: wide ? 'row' : 'column' }}>
        <div style={{ flex: 1, minWidth: 0, minHeight: wide ? 0 : '55%', position: 'relative', overflow: 'hidden', background: '#2A2A35' }}>
          {isPdf(url)
            ? isMobile ? (
              <div style={{ width: '100%', height: '100%', position: 'relative' }}>
                <Suspense fallback={<div style={{ color: '#fff', textAlign: 'center', padding: '2rem' }}>Đang tải PDF...</div>}>
                  <PdfCanvasViewer url={url} zoom={curPdfZoom} />
                </Suspense>
                <ZoomPill zoom={curPdfZoom} setZoom={(z) => setPdfZoom({ url, z })} min={1} max={3} />
              </div>
            ) : <iframe src={url} style={{ width: '100%', height: '100%', border: 'none', background: 'white' }} title="PDF" />
            : (
              <ZoomPane style={{ width: '100%', height: '100%' }}>
                {(zoom, box) => {
                  // Cỡ ở 100%: vừa cả rộng lẫn cao trong khung, không phóng to ảnh nhỏ hơn khung; làm tròn xuống để 100% không hiện thanh cuộn
                  const sized = curNat && box.w > 0 && box.h > 0;
                  const fit = sized ? Math.min(1, box.w / curNat.w, box.h / curNat.h) : 1;
                  return (
                    <div ref={wrapRef} style={{ display: 'flex', minWidth: '100%', minHeight: '100%', width: 'fit-content' }}>
                      <img
                        key={url}
                        data-zoom-content=""
                        src={url}
                        alt={`Trang ${i + 1}`}
                        draggable={false}
                        onLoad={(e) => setNat({ url, w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
                        style={sized
                          ? { width: Math.floor(curNat.w * fit * zoom), height: Math.floor(curNat.h * fit * zoom), margin: 'auto', display: 'block', flexShrink: 0 }
                          : { maxWidth: '100%', maxHeight: '100%', objectFit: 'contain', margin: 'auto', display: 'block', color: '#ddd' }}
                      />
                    </div>
                  );
                }}
              </ZoomPane>
            )}

          {multi && (
            <>
              <button onClick={() => go(-1)} aria-label="Tài liệu trước" title="Tài liệu trước" style={navBtnStyle('left')}><ChevronLeft size={22} /></button>
              <button onClick={() => go(1)} aria-label="Tài liệu tiếp theo" title="Tài liệu tiếp theo" style={navBtnStyle('right')}><ChevronRight size={22} /></button>
            </>
          )}
        </div>
        {aside && (
          <div style={{
            width: wide ? 380 : '100%', flexShrink: 0, overflowY: 'auto', padding: '0.75rem 1rem',
            borderLeft: wide ? '1px solid #EEE' : 'none', borderTop: wide ? 'none' : '1px solid #EEE', maxHeight: wide ? 'none' : '45%',
          }}>
            {aside}
          </div>
        )}
        </div>

        {multi && (
          <div style={{ display: 'flex', gap: 6, padding: 8, overflowX: 'auto', borderTop: '1px solid #EEE', background: '#FAFAFA' }}>
            {files.map((f, k) => (
              <button key={k} onClick={() => setIdx(k)} title={`Trang ${k + 1}`} aria-label={`Trang ${k + 1}`}
                style={{
                  width: 56, height: 56, flexShrink: 0, borderRadius: 8, overflow: 'hidden', cursor: 'pointer', padding: 0,
                  border: k === i ? '2px solid #C62828' : '2px solid transparent', background: '#EEE',
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                }}>
                {isPdf(f)
                  ? <FileText size={20} color="#C62828" />
                  : <img src={f} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function navBtnStyle(side: 'left' | 'right'): React.CSSProperties {
  return {
    position: 'absolute', top: '50%', transform: 'translateY(-50%)', [side]: 12, zIndex: 4,
    width: 40, height: 40, borderRadius: '50%', border: 'none', cursor: 'pointer',
    background: 'rgba(0,0,0,0.45)', color: 'white', display: 'flex', alignItems: 'center', justifyContent: 'center',
  } as React.CSSProperties;
}
