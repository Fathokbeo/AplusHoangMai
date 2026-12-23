import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { X } from 'lucide-react';

interface Props {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  size?: 'default' | 'lg' | 'xl';
  footer?: ReactNode;
}

// Các modal đang mở, cái mở sau nằm cuối: Esc chỉ đóng cái trên cùng, và chỉ mở lại cuộn trang khi đã đóng hết.
const openStack: symbol[] = [];

export default function Modal({ open, onClose, title, children, size = 'default', footer }: Props) {
  const closeRef = useRef(onClose);
  useEffect(() => { closeRef.current = onClose; });
  // Chỉ đóng khi cả NHẤN lẫn THẢ đều ở nền tối — kéo chuột bôi đen chữ trong ô rồi thả ra ngoài không làm mất form
  const downOnBackdrop = useRef(false);

  useEffect(() => {
    if (!open) return;
    const id = Symbol('modal');
    openStack.push(id);
    document.body.style.overflow = 'hidden';
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && openStack[openStack.length - 1] === id) closeRef.current();
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      openStack.splice(openStack.indexOf(id), 1);
      if (!openStack.length) document.body.style.overflow = '';
    };
  }, [open]);

  if (!open) return null;

  return (
    <div
      className="modal-overlay"
      onMouseDown={(e) => { downOnBackdrop.current = e.target === e.currentTarget; }}
      onClick={(e) => { if (e.target === e.currentTarget && downOnBackdrop.current) onClose(); }}
    >
      <div role="dialog" aria-modal="true" aria-label={title} className={`modal ${size === 'lg' ? 'modal-lg' : size === 'xl' ? 'modal-xl' : ''}`}>
        <div className="modal-header">
          <span className="modal-title">{title}</span>
          <button type="button" className="modal-close" onClick={onClose} aria-label="Đóng" title="Đóng"><X size={18} /></button>
        </div>
        <div>{children}</div>
        {footer && <div className="modal-footer">{footer}</div>}
      </div>
    </div>
  );
}
