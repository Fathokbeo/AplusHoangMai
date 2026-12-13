import { useState, useEffect } from 'react';
import api from '../../lib/api';
import { toast } from '../../components/Toast';
import { Wallet, Save } from 'lucide-react';

// Thẻ "Credit Claude" ở trang AI chấm bài: tiền Claude đã tiêu (ước tính theo bảng giá, theo ngày giờ VN) và trần
// chi tiêu mỗi ngày — chia đều tổng credit cho 30 ngày, hoặc tự đặt. Chạm trần → Claude nghỉ tới 0h, bài chờ Gemini.
type Mode = 'monthly' | 'daily' | 'off';
type Day = {
  day: string; usd: number; calls: number; input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number;
  submissions: number | null; submission_usd: number | null;
};
type Report = {
  settings: { mode: Mode | null; total_usd: number | null; daily_usd: number | null; start_day: string | null };
  effective_mode: Mode | 'env';
  daily_cap: number | null;
  today: {
    day: string; usd: number; calls: number; budget: number | null; over: boolean;
    est_per_submission: number; reserved: number; reserved_students: number; remaining: number | null; fits: number | null; canStart: boolean;
  };
  avg_per_submission: { usd: number; from: number };
  last30_usd: number;
  since_start_usd: number | null;
  remaining_usd: number | null;
  history: Day[];
};

const usd = (n: number | null | undefined) => (n == null ? '—' : `$${n.toFixed(n < 1 ? 3 : 2)}`);
const tok = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n || 0));
const dmy = (d: string) => d.split('-').reverse().join('/');

export default function ClaudeCredit({ hasKey = true }: { hasKey?: boolean }) {
  const [r, setR] = useState<Report | null>(null);
  const [mode, setMode] = useState<Mode>('monthly');
  const [total, setTotal] = useState('');
  const [daily, setDaily] = useState('');
  const [start, setStart] = useState('');
  const [saving, setSaving] = useState(false);

  const fill = (x: Report) => {
    setR(x);
    const s = x.settings;
    setMode(s.mode || (s.total_usd ? 'monthly' : 'off'));
    setTotal(s.total_usd != null ? String(s.total_usd) : '');
    setDaily(s.daily_usd != null ? String(s.daily_usd) : '');
    setStart(s.start_day || x.today.day);
  };
  const load = () => api.get('/admin/claude-budget').then((res) => setR(res.data)).catch(() => {});
  useEffect(() => {
    api.get('/admin/claude-budget').then((res) => fill(res.data)).catch(() => toast.error('Không tải được số liệu credit Claude'));
    const t = setInterval(load, 60_000);
    return () => clearInterval(t);
  }, []);

  const save = async () => {
    setSaving(true);
    try {
      const { data } = await api.put('/admin/claude-budget', { mode, total_usd: total, daily_usd: daily, start_day: start });
      toast.success(data.message);
      fill(data.report);
    } catch (e: any) {
      toast.error(e?.response?.data?.message || 'Không lưu được');
    } finally { setSaving(false); }
  };

  if (!r) return null;
  const cap = r.daily_cap;
  const pct = cap ? Math.min(100, (r.today.usd / cap) * 100) : 0;
  const previewCap = mode === 'monthly' ? (Number(total) > 0 ? Number(total) / 30 : null) : mode === 'daily' ? (Number(daily) > 0 ? Number(daily) : null) : null;

  return (
    <div className="card" style={{ padding: '1rem', marginBottom: 16 }}>
      <div style={{ fontWeight: 700, marginBottom: 8, display: 'flex', alignItems: 'center', gap: 6 }}><Wallet size={16} /> Credit Claude</div>
      {!hasKey && (
        <div style={{ fontSize: '0.8rem', color: '#E65100', background: '#FFF3E0', borderRadius: 8, padding: '6px 10px', marginBottom: 10 }}>
          Chưa có key Claude đang bật — Claude chưa chấm bài nào. Có thể cài giới hạn chi tiêu trước, rồi dán key dạng sk-ant-... ở ô "Thêm key" bên dưới.
        </div>
      )}

      {/* Hôm nay + tổng */}
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginBottom: 12 }}>
        <div style={{ flex: '1 1 220px', background: '#FAFAFA', borderRadius: 8, padding: '10px 12px' }}>
          <div style={{ fontSize: '0.75rem', color: '#888' }}>Hôm nay ({dmy(r.today.day)})</div>
          <div style={{ fontSize: '1.3rem', fontWeight: 700 }}>
            {usd(r.today.usd)} <span style={{ fontSize: '0.8rem', fontWeight: 400, color: '#888' }}>/ {cap != null ? `${usd(cap)} trần` : 'không giới hạn'}</span>
          </div>
          {cap != null && (
            <div style={{ height: 6, background: '#EEE', borderRadius: 3, marginTop: 6, overflow: 'hidden' }}>
              <div style={{ width: `${pct}%`, height: '100%', background: r.today.over ? '#C62828' : pct > 80 ? '#E65100' : '#2E7D32' }} />
            </div>
          )}
          <div style={{ fontSize: '0.72rem', color: '#888', marginTop: 4 }}>
            {r.today.calls} lượt gọi
            {r.today.reserved_students > 0 && <> · đang giữ {usd(r.today.reserved)} cho {r.today.reserved_students} bài đang chấm</>}
          </div>
          {r.today.fits != null && (r.today.canStart
            ? <div style={{ fontSize: '0.78rem', color: '#2E7D32', marginTop: 4 }}>Còn đủ cho khoảng <strong>{r.today.fits}</strong> bài hôm nay</div>
            : <span className="badge badge-red" style={{ marginTop: 4 }}>Không đủ cho thêm 1 bài — Claude nghỉ tới 0h</span>)}
        </div>
        <div style={{ flex: '1 1 220px', background: '#FAFAFA', borderRadius: 8, padding: '10px 12px' }}>
          <div style={{ fontSize: '0.75rem', color: '#888' }}>
            {r.settings.start_day ? `Từ ngày nạp ${dmy(r.settings.start_day)}` : '30 ngày gần nhất'}
          </div>
          <div style={{ fontSize: '1.3rem', fontWeight: 700 }}>
            {usd(r.since_start_usd ?? r.last30_usd)}
            {r.settings.total_usd != null && <span style={{ fontSize: '0.8rem', fontWeight: 400, color: '#888' }}> / {usd(r.settings.total_usd)}</span>}
          </div>
          {r.remaining_usd != null && <div style={{ fontSize: '0.8rem', color: '#2E7D32', marginTop: 4 }}>Còn lại ≈ {usd(r.remaining_usd)}</div>}
        </div>
        <div style={{ flex: '1 1 220px', background: '#FAFAFA', borderRadius: 8, padding: '10px 12px' }}>
          <div style={{ fontSize: '0.75rem', color: '#888' }}>Mỗi bài tốn khoảng</div>
          <div style={{ fontSize: '1.3rem', fontWeight: 700 }}>{usd(r.avg_per_submission.usd)}</div>
          <div style={{ fontSize: '0.72rem', color: '#888', marginTop: 4 }}>
            {r.avg_per_submission.from > 0
              ? `trung bình ${r.avg_per_submission.from} bài Claude chấm (14 ngày)`
              : 'ước tính ban đầu — sẽ tự chỉnh theo số liệu thật sau vài bài'}
            . Giữ chỗ {usd(r.today.est_per_submission)}/bài (dư 20%).
          </div>
        </div>
      </div>

      {/* Cài đặt trần */}
      <div style={{ fontSize: '0.85rem', marginBottom: 6, fontWeight: 600 }}>Giới hạn chi tiêu mỗi ngày</div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: '0.85rem' }}>
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <input type="radio" checked={mode === 'monthly'} onChange={() => setMode('monthly')} />
          Chia đều tổng credit cho 30 ngày — tổng credit
          <input className="input" style={{ width: 110 }} type="number" min="0" step="0.01" placeholder="USD" value={total} onChange={(e) => setTotal(e.target.value)} />
          USD, nạp ngày
          <input className="input" style={{ width: 150 }} type="date" value={start} onChange={(e) => setStart(e.target.value)} />
        </label>
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <input type="radio" checked={mode === 'daily'} onChange={() => setMode('daily')} />
          Tự đặt tối đa
          <input className="input" style={{ width: 110 }} type="number" min="0" step="0.01" placeholder="USD" value={daily} onChange={(e) => setDaily(e.target.value)} />
          USD mỗi ngày
        </label>
        <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <input type="radio" checked={mode === 'off'} onChange={() => setMode('off')} />
          Không giới hạn
        </label>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 8, flexWrap: 'wrap' }}>
        <button className="btn btn-primary btn-sm" onClick={save} disabled={saving}><Save size={14} /> {saving ? 'Đang lưu...' : 'Lưu'}</button>
        <span style={{ fontSize: '0.78rem', color: '#666' }}>
          {mode === 'off' ? 'Claude chấm không giới hạn khi Gemini hết lượt.'
            : previewCap ? `Trần mỗi ngày: ${usd(previewCap)} ≈ ${Math.floor(previewCap / r.today.est_per_submission)} bài. Chỉ nhận nhóm bài còn đủ tiền chấm trọn; không đủ → chờ Gemini / ngày mai.`
            : 'Nhập số USD.'}
        </span>
      </div>

      {/* Lịch sử */}
      {r.history.length > 0 && (
        <div className="table-wrap" style={{ marginTop: 12 }}>
          <table>
            <thead>
              <tr><th>Ngày</th><th>Đã tiêu</th><th>Số bài</th><th>TB/bài</th><th>Lượt gọi</th><th>Token vào</th><th>Đọc cache</th><th>Token ra</th></tr>
            </thead>
            <tbody>
              {r.history.map((d) => (
                <tr key={d.day}>
                  <td>{dmy(d.day)}</td>
                  <td style={{ fontWeight: 600, color: cap != null && d.usd >= cap ? '#C62828' : undefined }}>{usd(d.usd)}</td>
                  <td>{d.submissions || 0}</td>
                  <td>{d.submissions ? usd((d.submission_usd || 0) / d.submissions) : '—'}</td>
                  <td>{d.calls}</td>
                  <td>{tok(d.input_tokens + d.cache_write_tokens)}</td>
                  <td>{tok(d.cache_read_tokens)}</td>
                  <td>{tok(d.output_tokens)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div style={{ fontSize: '0.72rem', color: '#999', marginTop: 6 }}>
        Số tiền là ƯỚC TÍNH theo bảng giá (tính cả cache); số chính xác xem ở console.anthropic.com → Usage. Trước khi Claude chấm một nhóm bài, hệ thống giữ trước đủ tiền cho cả nhóm — không đủ thì không gửi. Nhóm đang chấm dở được chấm nốt, nhưng tiêu tới trần + 10% là Claude dừng hẳn tới 0h (bài còn lại chờ Gemini / ngày mai).
      </div>
    </div>
  );
}
