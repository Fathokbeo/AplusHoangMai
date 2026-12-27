import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Minus, Plus } from 'lucide-react';

const MIN_ZOOM = 1;
const MAX_ZOOM = 5;
const STEP = 0.25;
const round2 = (n: number) => Math.round(n * 100) / 100;

// Cụm nút thu phóng nổi góc dưới giữa (dùng lại cho cả ZoomPane và PdfCanvasViewer)
export function ZoomPill({ zoom, setZoom, min = MIN_ZOOM, max = MAX_ZOOM }: {
  zoom: number;
  setZoom: (z: number) => void;
  min?: number;
  max?: number;
}) {
  const stop = (e: React.SyntheticEvent) => e.stopPropagation();
  return (
    <div
      onPointerDown={stop}
      onDoubleClick={stop}
      onClick={stop}
      style={{
        position: 'absolute', bottom: 14, left: '50%', transform: 'translateX(-50%)', zIndex: 5,
        display: 'flex', alignItems: 'center', gap: 2,
        background: 'rgba(32,32,40,0.72)', backdropFilter: 'blur(8px)', borderRadius: 99,
        boxShadow: '0 4px 16px rgba(0,0,0,0.35)', padding: 3,
      }}>
      <button
        type="button" className="zoom-pill-btn" title="Thu nhỏ" aria-label="Thu nhỏ"
        disabled={zoom <= min}
        onClick={() => setZoom(Math.max(min, round2(zoom - STEP)))}>
        <Minus size={15} />
      </button>
      <button
        type="button" title="Về 100%" aria-label="Về 100%"
        onClick={() => setZoom(1)}
        style={{
          background: 'transparent', border: 'none', color: '#fff',
          fontSize: '0.76rem', fontWeight: 700, minWidth: 44, textAlign: 'center',
          cursor: 'pointer', padding: '4px 4px', borderRadius: 99,
        }}>
        {Math.round(zoom * 100)}%
      </button>
      <button
        type="button" className="zoom-pill-btn" title="Phóng to" aria-label="Phóng to"
        disabled={zoom >= max}
        onClick={() => setZoom(Math.min(max, round2(zoom + STEP)))}>
        <Plus size={15} />
      </button>
    </div>
  );
}

// Khung thu phóng dựa vào cuộn thật của trình duyệt (không dùng CSS transform).
// Hỗ trợ: nút −/%/+, Ctrl/⌘+lăn chuột, nhấp đúp, chụm 2 ngón, kéo chuột trái để di chuyển.
export default function ZoomPane({ children, style }: {
  children: (zoom: number, box: { w: number; h: number }) => ReactNode;
  style?: CSSProperties;
}) {
  const outerRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState(1);
  const [box, setBox] = useState({ w: 0, h: 0 });
  const [dragging, setDragging] = useState(false);
  const [canPan, setCanPan] = useState(false);

  const zoomRef = useRef(1);

  // Neo điểm khi đổi zoom: lưu tỉ lệ (fx, fy) trong [data-zoom-content] và vị trí (vx, vy) trong khung cuộn
  const anchorRef = useRef<{ fx: number; fy: number; vx: number; vy: number } | null>(null);
  const dragRef = useRef<{ id: number; x: number; y: number; sx: number; sy: number; moved: boolean } | null>(null);

  // Đo kích thước khung NGOÀI để thanh cuộn hiện/ẩn không gây lặp đổi cỡ
  useEffect(() => {
    const el = outerRef.current;
    if (!el) return;
    const update = () => {
      const w = el.clientWidth, h = el.clientHeight;
      setBox((b) => (b.w === w && b.h === h ? b : { w, h }));
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const refreshCanPan = useCallback(() => {
    const sc = scrollRef.current;
    if (!sc) return;
    const scrollable = sc.scrollWidth > sc.clientWidth + 1 || sc.scrollHeight > sc.clientHeight + 1;
    setCanPan((prev) => (prev === scrollable ? prev : scrollable));
  }, []);

  // Đổi zoom có neo tại tọa độ màn hình (cx, cy); kẹp ở min/max mà không đổi thì bỏ qua
  const zoomAt = useCallback((next: number, cx: number, cy: number) => {
    const clamped = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, next));
    if (Math.abs(clamped - zoomRef.current) < 1e-4) return;
    const sc = scrollRef.current;
    const content = sc?.querySelector<HTMLElement>('[data-zoom-content]');
    if (sc && content) {
      const sRect = sc.getBoundingClientRect();
      const cRect = content.getBoundingClientRect();
      if (cRect.width > 0 && cRect.height > 0) {
        anchorRef.current = {
          fx: (cx - cRect.left) / cRect.width,
          fy: (cy - cRect.top) / cRect.height,
          vx: cx - sRect.left,
          vy: cy - sRect.top,
        };
      }
    }
    zoomRef.current = clamped;
    setZoom(clamped);
  }, []);

  // Nút bấm trên ZoomPill: neo ở chính giữa khung
  const zoomAtCenter = useCallback((next: number) => {
    const sc = scrollRef.current;
    if (!sc) {
      const clamped = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, next));
      if (Math.abs(clamped - zoomRef.current) >= 1e-4) {
        zoomRef.current = clamped;
        setZoom(clamped);
      }
      return;
    }
    const r = sc.getBoundingClientRect();
    zoomAt(next, r.left + sc.clientWidth / 2, r.top + sc.clientHeight / 2);
  }, [zoomAt]);

  // Sau khi render ở mức zoom mới, chỉnh scrollLeft/scrollTop để điểm neo đứng yên
  useLayoutEffect(() => {
    zoomRef.current = zoom;
    const sc = scrollRef.current;
    const anchor = anchorRef.current;
    anchorRef.current = null;
    if (sc && anchor) {
      const content = sc.querySelector<HTMLElement>('[data-zoom-content]');
      if (content) {
        const sRect = sc.getBoundingClientRect();
        const cRect = content.getBoundingClientRect();
        const curX = cRect.left + anchor.fx * cRect.width;
        const curY = cRect.top + anchor.fy * cRect.height;
        sc.scrollLeft += curX - (sRect.left + anchor.vx);
        sc.scrollTop += curY - (sRect.top + anchor.vy);
      }
    }
    refreshCanPan();
  }, [zoom, box, refreshCanPan]);

  // Listener gốc { passive: false } cho Ctrl/⌘+lăn chuột và chụm 2 ngón trên điện thoại
  useEffect(() => {
    const sc = scrollRef.current;
    if (!sc) return;

    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const factor = Math.exp(-e.deltaY * 0.002);
      zoomAt(zoomRef.current * factor, e.clientX, e.clientY);
    };

    let pinchDist = 0;
    let pinchZoom = 1;
    const distOf = (t: TouchList) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length === 2) {
        e.preventDefault();
        pinchDist = distOf(e.touches);
        pinchZoom = zoomRef.current;
      }
    };
    const onTouchMove = (e: TouchEvent) => {
      if (e.touches.length === 2 && pinchDist > 0) {
        e.preventDefault();
        const d = distOf(e.touches);
        const mx = (e.touches[0].clientX + e.touches[1].clientX) / 2;
        const my = (e.touches[0].clientY + e.touches[1].clientY) / 2;
        zoomAt(pinchZoom * (d / pinchDist), mx, my);
      }
    };
    const onTouchEnd = (e: TouchEvent) => {
      if (e.touches.length < 2) pinchDist = 0;
    };

    sc.addEventListener('wheel', onWheel, { passive: false });
    sc.addEventListener('touchstart', onTouchStart, { passive: false });
    sc.addEventListener('touchmove', onTouchMove, { passive: false });
    sc.addEventListener('touchend', onTouchEnd);
    sc.addEventListener('touchcancel', onTouchEnd);
    return () => {
      sc.removeEventListener('wheel', onWheel);
      sc.removeEventListener('touchstart', onTouchStart);
      sc.removeEventListener('touchmove', onTouchMove);
      sc.removeEventListener('touchend', onTouchEnd);
      sc.removeEventListener('touchcancel', onTouchEnd);
    };
  }, [zoomAt]);

  // Kéo chuột trái để di chuyển khi nội dung lớn hơn khung
  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType !== 'mouse' || e.button !== 0) return;
    const sc = scrollRef.current;
    if (!sc) return;
    if (sc.scrollWidth <= sc.clientWidth + 1 && sc.scrollHeight <= sc.clientHeight + 1) return;
    const r = sc.getBoundingClientRect(); // bấm trúng thanh cuộn thì để trình duyệt tự kéo
    if (e.clientX - r.left >= sc.clientWidth || e.clientY - r.top >= sc.clientHeight) return;
    setCanPan(true);
    dragRef.current = { id: e.pointerId, x: e.clientX, y: e.clientY, sx: sc.scrollLeft, sy: sc.scrollTop, moved: false };
    sc.setPointerCapture(e.pointerId);
    setDragging(true);
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    const sc = scrollRef.current;
    if (!d || d.id !== e.pointerId || !sc) return;
    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;
    if (!d.moved && Math.hypot(dx, dy) > 3) d.moved = true;
    sc.scrollLeft = d.sx - dx;
    sc.scrollTop = d.sy - dy;
  };

  const endDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d || d.id !== e.pointerId) return;
    dragRef.current = null;
    setDragging(false);
    const sc = scrollRef.current;
    if (sc && sc.hasPointerCapture(e.pointerId)) sc.releasePointerCapture(e.pointerId);

    // Nếu vừa kéo (hoặc thả chuột ngoài khung), chặn click phát sinh để không đóng modal overlay
    const r = outerRef.current?.getBoundingClientRect();
    const outside = !!r && (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom);
    if (d.moved || outside) {
      const stopClick = (ev: MouseEvent) => { ev.stopPropagation(); ev.preventDefault(); };
      window.addEventListener('click', stopClick, { capture: true, once: true });
      window.setTimeout(() => window.removeEventListener('click', stopClick, { capture: true }), 0);
    }
  };

  const onDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    zoomAt(Math.abs(zoomRef.current - 1) < 0.01 ? 2.5 : 1, e.clientX, e.clientY);
  };

  return (
    <div ref={outerRef} style={{ minWidth: 0, minHeight: 0, ...style, position: 'relative', overflow: 'hidden' }}>
      <div
        ref={scrollRef}
        onPointerEnter={refreshCanPan}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onDoubleClick={onDoubleClick}
        onDragStart={(e) => e.preventDefault()}
        style={{
          width: '100%', height: '100%', overflow: 'auto',
          touchAction: 'pan-x pan-y',
          cursor: dragging ? 'grabbing' : canPan ? 'grab' : undefined,
          userSelect: dragging ? 'none' : undefined,
        }}>
        {children(zoom, box)}
      </div>
      <ZoomPill zoom={zoom} setZoom={zoomAtCenter} min={MIN_ZOOM} max={MAX_ZOOM} />
    </div>
  );
}
