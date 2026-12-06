import { useState, useEffect } from 'react';
import api from '../../lib/api';
import { toast } from '../../components/Toast';
import { Cpu, Save } from 'lucide-react';

// Thẻ "Model Claude": chọn model cho từng lượt Claude chấm (lần 1, lần 2 độc lập, phân xử ý lệch, việc nhỏ) và bật
// Batch API (rẻ 50%, kết quả về sau vài phút). Mặc định Sonnet + Haiku chấm, Opus chỉ phân xử các ý hai lần lệch nhau.
type Role = 'grade1' | 'grade2' | 'review' | 'light';
type Option = { id: string; label: string; price: string; note: string };
type Info = {
  models: Record<Role, string>;
  batch: boolean;
  options: Option[];
  roles: Record<Role, { label: string; default: string; effort: string }>;
};

const HINT: Record<Role, string> = {
  grade1: 'Lượt chấm chính — 2 lượt khớp nhau thì chốt điểm lượt này',
  grade2: 'Lượt chấm độc lập để đối chiếu với lần 1',
  review: 'Chỉ chạy khi 2 lượt lệch nhau, chỉ chấm lại các ý lệch',
  light: 'Đọc bảng đáp án trắc nghiệm, khung chấm — 1 lần mỗi đề',
};
const ORDER: Role[] = ['grade1', 'grade2', 'review', 'light'];

export default function ClaudeModels() {
  const [info, setInfo] = useState<Info | null>(null);
  const [models, setModels] = useState<Record<Role, string> | null>(null);
  const [batch, setBatch] = useState(true);
  const [saving, setSaving] = useState(false);

  const fill = (x: Info) => { setInfo(x); setModels(x.models); setBatch(x.batch); };
  useEffect(() => {
    api.get('/admin/claude-models').then((r) => fill(r.data)).catch(() => toast.error('Không tải được cài đặt model Claude'));
  }, []);

  const save = async () => {
    setSaving(true);
    try {
      const { data } = await api.put('/admin/claude-models', { models, batch });
      toast.success(data.message);
      fill({ ...info!, ...data.settings });
    } catch (e: any) {
      toast.error(e?.response?.data?.message || 'Không lưu được');
    } finally { setSaving(false); }
  };

  if (!info || !models) return null;
  const changed = batch !== info.batch || ORDER.some((r) => models[r] !== info.models[r]);

  return (
    <div className="card" style={{ padding: '1rem', marginBottom: 16 }}>
      <div style={{ fontWeight: 700, marginBottom: 4, display: 'flex', alignItems: 'center', gap: 6 }}><Cpu size={16} /> Model Claude theo từng lượt chấm</div>
      <div style={{ fontSize: '0.78rem', color: '#666', marginBottom: 10 }}>
        Mỗi bài chấm 2 lượt độc lập bằng 2 model khác nhau; lượt nào lệch thì model phân xử chấm lại đúng các ý lệch. Giá ghi theo USD / 1 triệu token (vào / ra).
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(230px, 1fr))', gap: 10 }}>
        {ORDER.map((role) => (
          <label key={role} style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: '0.85rem' }}>
            <span style={{ fontWeight: 600 }}>{info.roles[role]?.label || role}</span>
            <select className="input" value={models[role]} onChange={(e) => setModels({ ...models, [role]: e.target.value })}>
              {info.options.map((o) => (
                <option key={o.id} value={o.id}>{o.label} — {o.price} ({o.note}){o.id === info.roles[role]?.default ? ' · mặc định' : ''}</option>
              ))}
            </select>
            <span style={{ fontSize: '0.72rem', color: '#888' }}>{HINT[role]} · mức suy nghĩ: {info.roles[role]?.effort}</span>
          </label>
        ))}
      </div>
      <label style={{ display: 'flex', alignItems: 'flex-start', gap: 8, marginTop: 12, fontSize: '0.85rem' }}>
        <input type="checkbox" checked={batch} onChange={(e) => setBatch(e.target.checked)} style={{ marginTop: 3 }} />
        <span>
          <strong>Gửi theo lô (Batch API) — rẻ 50%</strong>
          <span style={{ display: 'block', fontSize: '0.75rem', color: '#888' }}>
            Bài chấm nền gom lại gửi một lần, kết quả thường về sau vài phút (tối đa vài giờ). Giáo viên bấm "Chấm lại" vẫn chấm ngay, không qua lô.
          </span>
        </span>
      </label>
      <div style={{ marginTop: 10 }}>
        <button className="btn btn-primary btn-sm" onClick={save} disabled={saving || !changed}><Save size={14} /> {saving ? 'Đang lưu...' : 'Lưu'}</button>
      </div>
    </div>
  );
}
