import { useState, useEffect } from 'react';
import { CheckCircle, XCircle, X, AlertCircle } from 'lucide-react';

type ToastType = 'success' | 'error' | 'info';

interface Toast {
  id: number;
  message: string;
  type: ToastType;
}

let toastId = 0;
let addToastFn: ((msg: string, type: ToastType) => void) | null = null;

export function toast(message: string, type: ToastType = 'info') {
  addToastFn?.(message, type);
}
toast.success = (msg: string) => toast(msg, 'success');
toast.error = (msg: string) => toast(msg, 'error');
toast.info = (msg: string) => toast(msg, 'info');

export default function ToastContainer() {
  const [toasts, setToasts] = useState<Toast[]>([]);

  useEffect(() => {
    addToastFn = (message: string, type: ToastType) => {
      const id = ++toastId;
      setToasts((t) => [...t, { id, message, type }]);
      // Thông báo nhiều dòng (vd "Nộp bài thành công" + giờ trả kết quả) → hiện lâu hơn để kịp đọc
      setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), message.includes('\n') ? 8000 : 4000);
    };
    return () => { addToastFn = null; };
  }, []);

  const remove = (id: number) => setToasts((t) => t.filter((x) => x.id !== id));

  const colors = { success: '#2E7D32', error: '#C62828', info: '#1565C0' };
  const icons = { success: CheckCircle, error: XCircle, info: AlertCircle };

  return (
    // pointerEvents 'none': thùng chứa này luôn nằm trên màn hình kề cả khi không có thông báo nào.
    // Nếu để mặc định, nó nuốt mọi thao tác chạm trong vùng của mình — trên điện thoại khi thu phóng
    // trang thì vùng đó phủ gần hết màn hình, làm các nút bên dưới (ví dụ nút 3 gạch) bấm không ăn.
    // Từng thẻ thông báo vẫn nhận chạm nhờ pointerEvents 'auto' bên dưới.
    <div style={{
      position: 'fixed', top: 16, right: 16, zIndex: 9999,
      display: 'flex', flexDirection: 'column', gap: 8,
      width: 280, maxWidth: 'calc(100vw - 32px)', pointerEvents: 'none',
    }}>
      {toasts.map(({ id, message, type }) => {
        const Icon = icons[type];
        return (
          <div
            key={id}
            role={type === 'error' ? 'alert' : 'status'}
            style={{
              background: colors[type],
              color: 'white',
              borderRadius: 10,
              padding: '0.75rem 1rem',
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              boxShadow: '0 4px 16px rgba(0,0,0,0.2)',
              animation: 'slideUp 0.25s ease',
              maxWidth: '100%',
              pointerEvents: 'auto',
            }}
          >
            <Icon size={18} style={{ flexShrink: 0 }} />
            <span style={{ flex: 1, fontSize: '0.9rem', fontWeight: 500, whiteSpace: 'pre-line' }}>{message}</span>
            <button
              type="button"
              aria-label="Đóng thông báo"
              onClick={() => remove(id)}
              style={{ background: 'none', border: 'none', color: 'rgba(255,255,255,0.7)', cursor: 'pointer', padding: 8, margin: -6, borderRadius: 4, display: 'flex' }}
            >
              <X size={15} />
            </button>
          </div>
        );
      })}
    </div>
  );
}
