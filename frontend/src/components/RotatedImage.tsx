import { useEffect, useRef, useState } from 'react';

// Ảnh xoay đúng chiều: rotate = số độ (90/180/270) theo chiều kim đồng hồ, tính SAU khi trình duyệt đã áp EXIF.
// Vẽ vào <canvas> để khung ảnh có đúng kích thước sau khi xoay (90/270 đổi chiều rộng/cao).
// Không xoay → <img> thường; tải lỗi → <img> xoay bằng CSS.
const IMG_STYLE = { width: '100%', height: 'auto', display: 'block', background: 'white', flexShrink: 0 } as const;

export default function RotatedImage({ src, rotate, alt }: { src: string; rotate?: number; alt?: string }) {
  const deg = ((Math.round((Number(rotate) || 0) / 90) * 90) % 360 + 360) % 360;
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!deg) return;
    setFailed(false);
    let cancelled = false;
    const img = new Image();
    img.onload = () => {
      if (cancelled) return;
      const canvas = canvasRef.current;
      const ctx = canvas?.getContext('2d');
      if (!canvas || !ctx) { setFailed(true); return; }
      const w = img.naturalWidth, h = img.naturalHeight;
      const swap = deg === 90 || deg === 270;
      canvas.width = swap ? h : w;
      canvas.height = swap ? w : h;
      ctx.save();
      ctx.translate(canvas.width / 2, canvas.height / 2);
      ctx.rotate((deg * Math.PI) / 180); // canvas xoay dương = chiều kim đồng hồ
      ctx.drawImage(img, -w / 2, -h / 2);
      ctx.restore();
    };
    img.onerror = () => { if (!cancelled) setFailed(true); };
    img.src = src; // cùng nguồn (same-origin) nên canvas không bị "tainted"
    return () => { cancelled = true; };
  }, [src, deg]);

  if (!deg) return <img src={src} alt={alt} style={IMG_STYLE} />;
  if (failed) {
    // Dự phòng: xoay bằng CSS (90/270 có thể lệch khung, nhưng vẫn đứng thẳng)
    return (
      <div style={{ width: '100%', overflow: 'hidden', background: 'white', flexShrink: 0 }}>
        <img src={src} alt={alt} style={{ ...IMG_STYLE, transform: `rotate(${deg}deg)` }} />
      </div>
    );
  }
  return (
    <canvas ref={canvasRef} role="img" aria-label={alt}
      style={{ width: '100%', height: 'auto', display: 'block', background: 'white', flexShrink: 0 }} />
  );
}
