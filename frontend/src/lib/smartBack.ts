import type { MouseEvent } from 'react';
import { useNavigate } from 'react-router-dom';

// Nút "Quay lại" thông minh: vào trang từ đâu thì quay về đúng trang đó (vd bấm lớp từ trang Tổng quan → quay về
// Tổng quan, không nhảy sang trang khóa học). Mở thẳng link / tải lại trang (chưa có trang trước trong web) →
// về trang mặc định `fallback`.
export function canGoBackInApp(): boolean {
  const idx = (window.history.state as { idx?: number } | null)?.idx;
  return typeof idx === 'number' && idx > 0;
}

export function useSmartBack(fallback: string) {
  const navigate = useNavigate();
  return () => (canGoBackInApp() ? navigate(-1) : navigate(fallback));
}

// Dùng cho <Link to={fallback} onClick={smartBackClick(navigate)}>: giữ link thật (mở tab mới vẫn được)
export function smartBackClick(navigate: (delta: number) => void) {
  return (e: MouseEvent) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    if (canGoBackInApp()) { e.preventDefault(); navigate(-1); }
  };
}
