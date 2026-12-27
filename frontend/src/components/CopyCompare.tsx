import { useEffect, useState } from 'react';
import { X, ShieldOff, Bot, AlertTriangle } from 'lucide-react';
import RotatedImage from './RotatedImage';
import ZoomPane from './ZoomPane';
import { originalPagesInOrder } from '../lib/gradedPages';

// Cặp bài nghi chép nhau (server: copyCheck.flagsForHomework)
export type CopyFlag = {
  id: number;
  sub_a: number;
  sub_b: number;
  student_a?: number;
  student_b?: number;
  name_a?: string | null;
  name_b?: string | null;
  score: number;
  layer: 'image' | 'text' | 'objective' | null;
  certain: boolean;
  reasons: string[];
  ai_verdict: 'yes' | 'no' | 'unsure' | 'error' | null;
  ai_note?: string | null;
  confirmed?: boolean;
  dismissed?: boolean; // giáo viên đã bấm "Không phải chép"
};

export const AI_VERDICT_LABEL: Record<string, string> = {
  yes: 'xác nhận chép', no: 'cho là không chép', unsure: 'chưa chắc', error: 'chưa kiểm tra được',
};
export const aiVerdictText = (f: CopyFlag) => (f.certain && !f.ai_verdict ? 'không cần (trùng file)' : f.ai_verdict ? AI_VERDICT_LABEL[f.ai_verdict] || f.ai_verdict : 'đang kiểm tra');

// Danh sách URL file bài nộp GỐC (cũ: 1 file, mới: nhiều file dạng JSON)
function submissionFileUrls(s: any): string[] {
  if (!s) return [];
  let names: string[] = [];
  if (s.files) { try { const a = JSON.parse(s.files); if (Array.isArray(a)) names = a; } catch { /* ignore */ } }
  if (names.length === 0 && s.file_path) names = [s.file_path];
  return names.map((n: string) => `/uploads/submissions/${n}`);
}
const isPdf = (url: string) => url.split('?')[0].toLowerCase().endsWith('.pdf');
function hasCopyZero(s: any): boolean {
  if (!s?.grading_details) return false;
  try {
    const arr = typeof s.grading_details === 'string' ? JSON.parse(s.grading_details) : s.grading_details;
    return Array.isArray(arr) && arr.some((x: any) => x && x.zero_all === 'copy');
  } catch { return false; }
}

// So sánh 2 bài nghi chép nhau: 2 cột (màn hình hẹp xếp dọc), mỗi cột toàn bộ ảnh bài gốc xếp dọc, cuộn được.
export default function CopyCompare({ flag, subA, subB, onClose, onDismiss, onConfirm, onUnconfirm, onUndismiss }: {
  flag: CopyFlag; subA: any; subB: any; onClose: () => void; onDismiss: () => void | Promise<void>;
  onConfirm?: () => void | Promise<void>; onUnconfirm?: () => void | Promise<void>;
  onUndismiss?: () => void | Promise<void>;
}) {
  const [wide, setWide] = useState(typeof window !== 'undefined' ? window.innerWidth >= 900 : true);
  const [busy, setBusy] = useState(false);
  const run = async (fn?: () => void | Promise<void>) => {
    if (!fn || busy) return;
    setBusy(true);
    try { await fn(); } finally { setBusy(false); }
  };
  useEffect(() => {
    const onResize = () => setWide(window.innerWidth >= 900);
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('resize', onResize);
    window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('resize', onResize); window.removeEventListener('keydown', onKey); };
  }, [onClose]);

  const nameA = subA?.full_name || flag.name_a || 'Học sinh A';
  const nameB = subB?.full_name || flag.name_b || 'Học sinh B';
  const pct = Math.round((flag.score || 0) * 100);

  const column = (name: string, sub: any) => {
    // Ưu tiên: ảnh gốc đã xoay đúng chiều & sắp theo thứ tự trang AI đọc; không có → danh sách file gốc như cũ
    const ordered = sub ? originalPagesInOrder(sub.graded_pages) : [];
    const useOrdered = ordered.length > 0;
    // Dùng thứ tự mới: file gốc nào không có trong danh sách trang đã chấm vẫn hiện ở cuối (không mất trang)
    const urls = useOrdered ? submissionFileUrls(sub).filter((u) => !ordered.some((p) => p.url === u)) : submissionFileUrls(sub);
    // File PDF: chỉ hiện iframe 1 lần cho mỗi file, giữ vị trí lần đầu xuất hiện
    const seenPdf = new Set<string>();
    const orderedItems = ordered.filter((p) => {
      if (!isPdf(p.url)) return true;
      if (seenPdf.has(p.url)) return false;
      seenPdf.add(p.url);
      return true;
    });
    return (
      <div style={{ flex: wide ? 1 : 'none', minWidth: 0, minHeight: 0, height: wide ? 'auto' : '80vh', display: 'flex', flexDirection: 'column', borderLeft: '1px solid #EEE' }}>
        <div style={{ padding: '6px 10px', fontWeight: 700, background: '#FFF1F1', color: '#C62828', borderBottom: '1px solid #F5C6C6' }}>
          {name}{sub?.score != null ? <span style={{ fontWeight: 400, color: '#777' }}> · {sub.score} điểm</span> : null}
          {useOrdered && <div style={{ fontWeight: 400, fontSize: '0.72rem', color: '#888' }}>Đã xoay &amp; sắp theo thứ tự trang AI đọc</div>}
        </div>
        <ZoomPane style={{ flex: 1, background: '#2A2A35' }}>
          {(zoom) => (
            <div data-zoom-content="" style={{ width: `${zoom * 100}%`, padding: 8, display: 'flex', flexDirection: 'column', gap: 8 }}>
              {urls.length === 0 && orderedItems.length === 0 && <div style={{ color: '#ddd', textAlign: 'center', padding: '2rem' }}>Không có ảnh bài nộp</div>}
              {orderedItems.map((p, k) => (isPdf(p.url)
                ? <iframe key={`o${k}`} src={p.url} title={`${name} — file PDF`} style={{ width: '100%', height: '80vh', border: 'none', background: 'white', flexShrink: 0 }} />
                : <RotatedImage key={`o${k}`} src={p.url} rotate={p.rotate} alt={`${name} — trang ${k + 1}`} />))}
              {urls.map((u, k) => (isPdf(u)
                ? <iframe key={k} src={u} title={`${name} — file ${k + 1}`} style={{ width: '100%', height: '80vh', border: 'none', background: 'white', flexShrink: 0 }} />
                : <img key={k} src={u} alt={`${name} — trang ${k + 1}`} draggable={false} style={{ width: '100%', height: 'auto', display: 'block', background: 'white', flexShrink: 0 }} />))}
            </div>
          )}
        </ZoomPane>
      </div>
    );
  };

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div style={{ background: 'white', borderRadius: 12, width: '96vw', height: '94vh', overflow: 'hidden', display: 'flex', flexDirection: 'column' }}
        onClick={(e) => e.stopPropagation()}>
        <div style={{ padding: '0.75rem 1rem', borderBottom: '1px solid #EEE', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span style={{ fontWeight: 700, color: '#C62828', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <AlertTriangle size={16} /> So sánh bài: {nameA} ↔ {nameB}
            <span style={{ fontWeight: 400, color: '#888' }}>· giống {pct}%</span>
          </span>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            {flag.dismissed ? (
              <>
                <span style={{ background: '#E8F5E9', color: '#2E7D32', fontWeight: 700, fontSize: '0.78rem', padding: '3px 10px', borderRadius: 99, whiteSpace: 'nowrap' }}>
                  ✓ Đã xác nhận không chép bài
                </span>
                {onUndismiss && (
                  <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => run(onUndismiss)} title="Mở lại cờ nghi chép cho cặp này">
                    Mở lại cờ
                  </button>
                )}
              </>
            ) : flag.confirmed ? (
              <>
                <span style={{ background: '#C62828', color: 'white', fontWeight: 700, fontSize: '0.72rem', padding: '3px 9px', borderRadius: 99, whiteSpace: 'nowrap' }}>
                  ĐÃ XÁC NHẬN CHÉP · 0đ
                </span>
                {onConfirm && (!hasCopyZero(subA) || !hasCopyZero(subB)) && (
                  <button className="btn btn-sm" disabled={busy} style={{ background: '#C62828', color: 'white', border: 'none', fontWeight: 700, whiteSpace: 'nowrap' }}
                    onClick={() => run(onConfirm)} title="Có em đã nộp lại bài mới — bấm để xác nhận phạt lại">
                    Xác nhận lại
                  </button>
                )}
                {onUnconfirm && (
                  <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => run(onUnconfirm)} title="Bỏ xác nhận chép bài và khôi phục điểm cũ">
                    Bỏ xác nhận
                  </button>
                )}
              </>
            ) : onConfirm && (
              <button className="btn btn-sm" disabled={busy} style={{ background: '#C62828', color: 'white', border: 'none', fontWeight: 700, whiteSpace: 'nowrap' }}
                onClick={() => run(onConfirm)} title="Xác nhận 2 em chép bài (0 điểm cả 2 bài, HS thấy ngay)">
                Xác nhận chép bài
              </button>
            )}
            {!flag.dismissed && (
              <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => run(onDismiss)} title="Bỏ cờ nghi chép cho cặp này (chấm lại cũng không hiện lại)">
                <ShieldOff size={13} /> Không phải chép
              </button>
            )}
            <button className="btn btn-ghost btn-sm" onClick={onClose}><X size={13} /> Đóng</button>
          </div>
        </div>
        <div style={{ padding: '0.5rem 1rem', borderBottom: '1px solid #EEE', fontSize: '0.82rem', background: '#FFFAFA', maxHeight: '20vh', overflowY: 'auto' }}>
          <ul style={{ margin: 0, paddingLeft: 18, color: '#B71C1C' }}>
            {(flag.reasons || []).map((r, i) => <li key={i}>{r}</li>)}
          </ul>
          <div style={{ marginTop: 4, color: flag.ai_verdict === 'yes' ? '#C62828' : '#555', display: 'flex', gap: 6, alignItems: 'flex-start' }}>
            <Bot size={14} style={{ flexShrink: 0, marginTop: 2, color: '#6A1B9A' }} />
            <span><strong>AI:</strong> {aiVerdictText(flag)}{flag.ai_note && flag.ai_verdict !== 'error' ? ` — ${flag.ai_note}` : ''}</span>
          </div>
        </div>
        <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: wide ? 'row' : 'column', overflowY: wide ? 'hidden' : 'auto' }}>
          {column(nameA, subA)}
          {column(nameB, subB)}
        </div>
      </div>
    </div>
  );
}
