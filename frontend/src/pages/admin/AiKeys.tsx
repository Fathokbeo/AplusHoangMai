import { useState, useEffect } from 'react';
import api from '../../lib/api';
import { toast } from '../../components/Toast';
import useIsMobile from '../../lib/useIsMobile';
import { KeyRound, Plus, Trash2, Eye, EyeOff, ShieldCheck, RefreshCw, Bot } from 'lucide-react';
import ClaudeCredit from './ClaudeCredit';
import ClaudeModels from './ClaudeModels';

// Trang "AI chấm bài": kho API key Gemini + Claude (key "sk-ant-..." tự nhận là Claude — ưu tiên cuối). Thêm nhiều
// key cùng lúc; hệ thống tự đổi key / đổi model khi một key chạm giới hạn. Key luôn hiển thị dạng che.
type ModelState = { model: string; until: number | null; reason: string | null };
type KeyRow = {
  id: number | null; source: 'db' | 'env'; provider?: 'gemini' | 'claude'; label: string; masked: string; active: boolean; calls: number;
  last_ok?: number | null; bad?: { until: number; reason: string } | null; models: ModelState[];
  last_error?: { at: number; model: string | null; message: string } | null;
  today?: UsageCounts | null; // lượt gọi Gemini hôm nay (ngày lượt của Google) của key này
};

// Đếm MỌI lượt gọi Gemini (cả lượt lỗi — Google vẫn trừ lượt) theo ngày lượt (reset nửa đêm giờ Thái Bình Dương ≈ 15h VN)
type Outcome = 'ok' | 'quota_day' | 'quota_minute' | 'overloaded' | 'timeout' | 'bad_output' | 'key_error' | 'cancelled' | 'other';
type UsageCounts = { calls: number } & Record<Outcome, number>;
type Usage = { day: string; total: UsageCounts; models: Record<string, UsageCounts> };
const ERROR_LABELS: [Outcome, string][] = [
  ['quota_day', 'hết lượt ngày'], ['quota_minute', 'chạm giới hạn/phút'], ['overloaded', 'quá tải'], ['timeout', 'quá giờ'],
  ['bad_output', 'trả kết quả hỏng/cắt cụt'], ['key_error', 'key lỗi'],
  ['cancelled', 'huỷ vì key khác trả lời trước'], ['other', 'lỗi khác'],
];
const errorsOf = (c: UsageCounts) => (c.calls || 0) - (c.ok || 0);
const errorDetail = (c: UsageCounts) => ERROR_LABELS.filter(([k]) => c[k] > 0).map(([k, l]) => `${l}: ${c[k]}`).join(', ');

// Bảng lượt gọi theo model: cột số hẹp nằm sát tên model, phần rộng còn lại dành cho lý do thất bại
const usageTh = { padding: '6px var(--usage-px)', fontSize: '0.72rem', whiteSpace: 'nowrap' } as const;
const usageTd = { padding: '6px var(--usage-px)', fontSize: '0.82rem' } as const;
const usageNum = { textAlign: 'right', whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' } as const;

const isClaude = (m: string) => m.startsWith('claude-');
const hhmm = (t: number) => new Date(t).toLocaleString('vi-VN', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' });

function keyStatus(k: KeyRow, strong: string[]) {
  if (!k.active) return { text: 'Đang tắt', cls: 'badge-gray' };
  if (k.bad) return { text: 'Key lỗi', cls: 'badge-red' };
  const strongRows = k.models.filter((m) => strong.includes(m.model));
  const limited = strongRows.filter((m) => m.until).length;
  if (strongRows.length && limited >= strongRows.length) {
    return k.models.some((m) => !strong.includes(m.model) && !m.until)
      ? { text: 'Hết model mạnh — còn dự phòng', cls: 'badge-orange' }
      : { text: 'Hết lượt mọi model', cls: 'badge-red' };
  }
  if (limited) return { text: `Hết lượt ${limited}/${strongRows.length} model mạnh`, cls: 'badge-orange' };
  return { text: 'Sẵn sàng', cls: 'badge-green' };
}

export default function AiKeys() {
  const isMobile = useIsMobile();
  const [data, setData] = useState<{ models: string[]; strong?: string[]; fallback?: string[]; keys: KeyRow[]; usage?: Usage } | null>(null);
  const [text, setText] = useState('');
  const [label, setLabel] = useState('');
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [tests, setTests] = useState<Record<string, { ok: boolean; message: string }>>({});

  const load = () => api.get('/admin/ai-keys').then((r) => setData(r.data)).catch((err: any) => toast.error(err.response?.data?.message || 'Không tải được danh sách key'));
  useEffect(() => {
    load();
    const t = setInterval(load, 30_000); // trạng thái hết lượt / dùng lại được thay đổi theo thời gian
    return () => clearInterval(t);
  }, []);

  const add = async () => {
    if (saving) return;
    if (!text.trim()) { toast.error('Dán ít nhất 1 key'); return; }
    setSaving(true);
    try {
      const { data: r } = await api.post('/admin/ai-keys', { keys: text, label });
      toast.success(r.message);
      setText(''); setLabel('');
      load();
    } catch (e: any) {
      toast.error(e?.response?.data?.message || 'Không thêm được key');
    } finally { setSaving(false); }
  };

  const toggle = async (k: KeyRow) => {
    try {
      await api.put(`/admin/ai-keys/${k.id}`, { active: !k.active });
      load();
    } catch (err: any) {
      toast.error(err.response?.data?.message || 'Không thể cập nhật trạng thái key');
    }
  };

  const remove = async (k: KeyRow) => {
    if (!confirm(`Xoá key ${k.masked}${k.label ? ` (${k.label})` : ''}? Không hoàn tác được.`)) return;
    try {
      await api.delete(`/admin/ai-keys/${k.id}`);
      toast.success('Đã xoá key');
      load();
    } catch (err: any) {
      toast.error(err.response?.data?.message || 'Không thể xóa key');
    }
  };

  // ── Sổ kinh nghiệm chấm AI (giáo viên dạy AI qua các lần sửa điểm + admin thêm kinh nghiệm chung) ──
  const [lessons, setLessons] = useState<any[] | null>(null);
  const [newLesson, setNewLesson] = useState('');
  const [savingLesson, setSavingLesson] = useState(false);
  const loadLessons = () => api.get('/admin/ai-lessons')
    .then((r) => setLessons(r.data))
    .catch((err: any) => {
      toast.error(err.response?.data?.message || 'Không tải được sổ kinh nghiệm');
      setLessons([]);
    });
  useEffect(() => { loadLessons(); }, []);
  const addLesson = async () => {
    if (savingLesson) return;
    if (newLesson.trim().length < 4) { toast.error('Nhập nội dung kinh nghiệm'); return; }
    setSavingLesson(true);
    try { await api.post('/admin/ai-lessons', { lesson: newLesson }); setNewLesson(''); toast.success('Đã thêm'); loadLessons(); }
    catch (e: any) { toast.error(e?.response?.data?.message || 'Không thêm được'); }
    finally { setSavingLesson(false); }
  };
  const toggleLesson = async (l: any) => {
    try {
      await api.put(`/ai-lessons/${l.id}`, { active: !l.active });
      loadLessons();
    } catch (err: any) {
      toast.error(err.response?.data?.message || 'Không thể cập nhật kinh nghiệm');
    }
  };
  const deleteLesson = async (l: any) => {
    if (!confirm('Xoá kinh nghiệm này? AI sẽ không áp dụng nó nữa.')) return;
    try {
      await api.delete(`/ai-lessons/${l.id}`);
      loadLessons();
    } catch (err: any) {
      toast.error(err.response?.data?.message || 'Không thể xóa kinh nghiệm');
    }
  };

  const testAll = async () => {
    setTesting(true);
    try {
      const { data: r } = await api.post('/admin/ai-keys/test');
      const map: Record<string, { ok: boolean; message: string }> = {};
      (r.results || []).forEach((x: any) => { map[x.masked] = { ok: x.ok, message: x.message }; });
      setTests(map);
      const bad = (r.results || []).filter((x: any) => !x.ok).length;
      if (bad) toast.error(`${bad} key không dùng được`); else toast.success('Tất cả key đều dùng được');
      load();
    } catch { toast.error('Không kiểm tra được'); } finally { setTesting(false); }
  };

  const models = data?.models || [];
  const strongAll = data?.strong || models;
  const strong = strongAll; // gồm cả model Claude (đứng cuối) — dùng để tính trạng thái key
  const geminiStrong = strongAll.filter((m) => !isClaude(m));
  const claudeList = strongAll.filter(isClaude);
  const fallback = data?.fallback || [];
  const keys = data?.keys || [];
  const usage = data?.usage;
  // Key còn ít nhất 1 model MẠNH dùng được
  const ready = keys.filter((k) => k.active && !k.bad && k.models.some((m) => strong.includes(m.model) && !m.until)).length;

  return (
    <div className="fade-in">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '1rem', gap: 12, flexWrap: 'wrap' }}>
        <h1 className="page-title" style={{ margin: 0, display: 'flex', alignItems: 'center', gap: 8 }}><Bot size={22} /> AI chấm bài</h1>
        <button className="btn btn-ghost btn-sm" onClick={testAll} disabled={testing || !keys.length}>
          <ShieldCheck size={14} /> {testing ? 'Đang kiểm tra...' : 'Kiểm tra tất cả key'}
        </button>
      </div>

      {usage && (
        <div className="card" style={{ padding: '1rem', marginBottom: 16, fontSize: '0.85rem', color: '#555', lineHeight: 1.6 }}>
          <div style={{ fontWeight: 700, marginBottom: 6, color: '#333' }}>
            Lượt gọi Gemini hôm nay <span style={{ fontWeight: 400, fontSize: '0.78rem', color: '#888' }}>(ngày lượt {usage.day}, reset ≈15h)</span>
          </div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
            <span className="badge badge-purple">Tổng: {usage.total.calls} lượt</span>
            <span className="badge badge-green">Thành công: {usage.total.ok}</span>
            <span className={`badge ${errorsOf(usage.total) ? 'badge-red' : 'badge-gray'}`}>
              Thất bại: {errorsOf(usage.total)}{usage.total.calls > 0 && ` (${Math.round((errorsOf(usage.total) / usage.total.calls) * 100)}%)`}
            </span>
          </div>
          {errorsOf(usage.total) > 0 && (
            <div style={{ marginTop: 6, fontSize: '0.8rem' }}><strong>Lý do thất bại:</strong> {errorDetail(usage.total)}</div>
          )}
          {Object.keys(usage.models).length > 0 && (
            <div style={{ marginTop: 10, overflowX: 'auto', ['--usage-px' as string]: isMobile ? '4px' : '10px' }}>
              <table>
                <thead>
                  <tr>
                    <th style={usageTh}>Model</th>
                    <th style={{ ...usageTh, ...usageNum }}>Lượt</th>
                    <th style={{ ...usageTh, ...usageNum }}>{isMobile ? 'Được' : 'Thành công'}</th>
                    <th style={{ ...usageTh, ...usageNum }}>{isMobile ? 'Lỗi' : 'Thất bại'}</th>
                    {!isMobile && <th style={{ ...usageTh, width: '100%', paddingLeft: 28 }}>Lý do thất bại</th>}
                  </tr>
                </thead>
                <tbody>
                  {Object.entries(usage.models).sort((a, b) => b[1].calls - a[1].calls).map(([m, c]) => (
                    <tr key={m}>
                      <td style={{ ...usageTd, width: isMobile ? '100%' : undefined }}>
                        <code style={{ whiteSpace: 'nowrap', fontSize: isMobile ? '0.76rem' : undefined }}>{m}</code>
                        {isMobile && errorsOf(c) > 0 && <div style={{ fontSize: '0.74rem', color: '#777', lineHeight: 1.4 }}>{errorDetail(c)}</div>}
                      </td>
                      <td style={{ ...usageTd, ...usageNum }}>{c.calls}</td>
                      <td style={{ ...usageTd, ...usageNum, color: c.ok ? '#2E7D32' : '#999' }}>{c.ok}</td>
                      <td style={{ ...usageTd, ...usageNum, color: errorsOf(c) ? '#C62828' : '#999', fontWeight: errorsOf(c) ? 600 : 400 }}>{errorsOf(c)}</td>
                      {!isMobile && <td style={{ ...usageTd, color: '#777', paddingLeft: 28 }}>{errorDetail(c) || '—'}</td>}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      <div className="card" style={{ padding: '1rem', marginBottom: 16, fontSize: '0.85rem', color: '#555', lineHeight: 1.6 }}>
        Thêm được nhiều API key Gemini và Claude. Thứ tự dùng khi chấm: model mạnh nhất được thử với <strong>tất cả</strong> các key,
        key nào hết lượt thì chuyển key khác; mọi key đều hết lượt model đó mới sang model mạnh tiếp theo.
        <strong> Dùng hết model mạnh của tất cả các key trước</strong>, sau đó mới tới model dự phòng.
        <div style={{ marginTop: 8, display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <strong style={{ fontSize: '0.8rem' }}>Model mạnh (ưu tiên):</strong>
          {geminiStrong.map((m, i) => <span key={m} className="badge badge-purple">{i + 1}. {m}</span>)}
        </div>
        <div style={{ marginTop: 6, display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <strong style={{ fontSize: '0.8rem' }}>Claude (ưu tiên cuối, trả phí):</strong>
          {claudeList.length
            ? claudeList.map((m) => <span key={m} className="badge badge-orange">{m}</span>)
            : <span style={{ fontSize: '0.75rem', color: '#888' }}>chưa có key Claude</span>}
          <span style={{ fontSize: '0.75rem', color: '#888' }}>
            — chỉ gọi khi mọi key Gemini đã hết lượt / quá tải lâu. Đề + đáp án và ảnh bài làm được cache nên lần chấm 2 và lượt đối chiếu chỉ tốn khoảng 1/10 tiền phần đó.
          </span>
        </div>

        {fallback.length > 0 && (
          <div style={{ marginTop: 6, display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <strong style={{ fontSize: '0.8rem' }}>Dự phòng (yếu hơn một chút):</strong>
            {fallback.map((m, i) => <span key={m} className="badge badge-gray">{strong.length + i + 1}. {m}</span>)}
            <span style={{ fontSize: '0.75rem', color: '#888' }}>— chỉ dùng khi mọi key hết lượt mọi model mạnh; bài chấm bằng tầng này được gắn cờ "nên xem lại".</span>
          </div>
        )}
        <div style={{ marginTop: 8 }}>
          Đang có <strong>{ready}</strong>/{keys.filter((k) => k.active).length} key còn lượt.
          Mỗi key free tier chỉ được khoảng 20 lượt/ngày cho mỗi model (1 bài cần 2–3 lượt) — key của project đã bật thanh toán thì không bị giới hạn này và chấm theo lô rẻ hơn 50%.
        </div>
      </div>

      {/* Luôn hiện: cài trần chi tiêu trước khi thêm key Claude cũng được */}
      <ClaudeCredit hasKey={keys.some((k) => k.provider === 'claude' && k.active)} />
      <ClaudeModels />

      <div className="card" style={{ padding: '1rem', marginBottom: 16 }}>
        <div style={{ fontWeight: 700, marginBottom: 8, display: 'flex', alignItems: 'center', gap: 6 }}><KeyRound size={16} /> Thêm key</div>
        <textarea className="input" rows={4} placeholder={'Dán API key, mỗi key 1 dòng — key Gemini (https://aistudio.google.com/apikey)\nhoặc key Claude dạng sk-ant-... (https://console.anthropic.com/settings/keys)'}
          value={text} onChange={(e) => setText(e.target.value)} style={{ fontFamily: 'monospace', fontSize: '0.82rem' }} />
        <div style={{ display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
          <input className="input" style={{ flex: '1 1 220px' }} placeholder="Ghi chú (tuỳ chọn), vd: Tài khoản cô Hương" value={label} onChange={(e) => setLabel(e.target.value)} />
          <button className="btn btn-primary" onClick={add} disabled={saving}><Plus size={15} /> {saving ? 'Đang thêm...' : 'Thêm key'}</button>
        </div>
      </div>

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Key</th>
              <th>Trạng thái</th>
              <th>Từng model</th>
              <th>Đã gọi</th>
              <th style={{ textAlign: 'right' }}>Thao tác</th>
            </tr>
          </thead>
          <tbody>
            {keys.map((k, i) => {
              const st = keyStatus(k, strong);
              const t = tests[k.masked];
              return (
                <tr key={`${k.source}-${k.id ?? i}-${k.masked}`} style={{ opacity: k.active ? 1 : 0.55 }}>
                  <td>
                    <code style={{ fontSize: '0.82rem' }}>{k.masked}</code>{' '}
                    <span className={`badge ${k.provider === 'claude' ? 'badge-orange' : 'badge-purple'}`} style={{ fontSize: '0.68rem' }}>
                      {k.provider === 'claude' ? 'Claude' : 'Gemini'}
                    </span>
                    <div style={{ fontSize: '0.74rem', color: '#999' }}>
                      {k.label || (k.source === 'env' ? 'Biến môi trường (.env / Render)' : 'Không ghi chú')}
                    </div>
                    {k.provider !== 'claude' && k.active && (
                      <div style={{ fontSize: '0.72rem', color: '#777' }}>
                        Hôm nay: {k.today?.calls || 0} lượt · {k.today?.ok || 0} thành công ·{' '}
                        <span style={{ color: k.today && errorsOf(k.today) ? '#C62828' : undefined }}>{k.today ? errorsOf(k.today) : 0} lỗi</span>
                        {k.today && errorsOf(k.today) > 0 && <div style={{ color: '#999', maxWidth: 280 }}>{errorDetail(k.today)}</div>}
                      </div>
                    )}
                  </td>
                  <td>
                    <span className={`badge ${st.cls}`} style={{ whiteSpace: 'nowrap' }}>{st.text}</span>
                    {k.bad && <div style={{ fontSize: '0.72rem', color: '#C62828', marginTop: 3, maxWidth: 260 }}>{k.bad.reason}</div>}
                    {t && <div style={{ fontSize: '0.72rem', color: t.ok ? '#2E7D32' : '#C62828', marginTop: 3, maxWidth: 260 }}>Kiểm tra: {t.message}</div>}
                  </td>
                  <td style={{ fontSize: '0.74rem' }}>
                    {k.active ? (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                        {k.models.map((m) => (
                          <span key={m.model} style={{ color: m.until ? '#E65100' : fallback.includes(m.model) ? '#888' : '#2E7D32', whiteSpace: 'nowrap' }}>
                            {m.until ? '⏳' : '✓'} {m.model}{m.until ? ` — ${m.reason}, dùng lại lúc ${hhmm(m.until)}` : ''}
                          </span>
                        ))}
                      </div>
                    ) : '—'}
                  </td>
                  <td style={{ fontSize: '0.82rem' }}>{k.calls || 0}</td>
                  <td>
                    <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
                      {k.source === 'db' && k.id != null ? (
                        <>
                          <button className="btn btn-ghost btn-sm btn-icon" onClick={() => toggle(k)} title={k.active ? 'Tạm tắt key' : 'Bật lại key'} aria-label={k.active ? 'Tạm tắt key' : 'Bật lại key'}>
                            {k.active ? <EyeOff size={14} /> : <Eye size={14} />}
                          </button>
                          <button className="btn btn-ghost btn-sm btn-icon" style={{ color: '#C62828' }} onClick={() => remove(k)} title="Xóa key" aria-label="Xóa key"><Trash2 size={14} /></button>
                        </>
                      ) : <span style={{ fontSize: '0.72rem', color: '#aaa' }}>Sửa trong .env</span>}
                    </div>
                  </td>
                </tr>
              );
            })}
            {data && keys.length === 0 && (
              <tr><td colSpan={5} style={{ textAlign: 'center', color: '#999', padding: '2rem' }}>Chưa có API key nào — AI chưa chấm bài được</td></tr>
            )}
          </tbody>
        </table>
      </div>
      <div style={{ marginTop: 8, fontSize: '0.75rem', color: '#999', display: 'flex', alignItems: 'center', gap: 4 }}>
        <RefreshCw size={11} /> Trạng thái tự làm mới mỗi 30 giây. Số lượt gọi tính từ lần khởi động server gần nhất.
      </div>

      <div className="card" style={{ padding: '1rem', marginTop: 20 }}>
        <div style={{ fontWeight: 700, marginBottom: 4, display: 'flex', alignItems: 'center', gap: 6 }}><Bot size={16} /> Sổ kinh nghiệm chấm</div>
        <div style={{ fontSize: '0.82rem', color: '#555', lineHeight: 1.6, marginBottom: 10 }}>
          AI không tự nhớ giữa các lần chấm, nên các kinh nghiệm dưới đây được gửi kèm mỗi lần chấm và AI <strong>bắt buộc</strong> làm theo
          (chỉ đứng sau ghi chú chấm của từng bài). Giáo viên thêm kinh nghiệm khi <strong>Sửa điểm</strong> một bài AI đã chấm và ghi lý do;
          admin có thể thêm kinh nghiệm chung ở đây.
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 12 }}>
          <input className="input" style={{ flex: '1 1 320px' }} placeholder="Vd: Bài hình vẽ tay không cần đúng tỉ lệ, chỉ cần đúng quan hệ các điểm"
            value={newLesson} onChange={(e) => setNewLesson(e.target.value)} />
          <button className="btn btn-primary" onClick={addLesson} disabled={savingLesson}><Plus size={15} /> {savingLesson ? 'Đang thêm...' : 'Thêm cho mọi bài'}</button>
        </div>
        {lessons === null ? <div style={{ color: '#999' }}>Đang tải...</div> : lessons.length === 0 ? (
          <div style={{ color: '#999', fontSize: '0.85rem' }}>Chưa có kinh nghiệm nào.</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {lessons.map((l) => (
              <div key={l.id} style={{ display: 'flex', gap: 8, alignItems: 'flex-start', padding: '8px 10px', background: '#FAFAFA', borderRadius: 8, opacity: l.active ? 1 : 0.5 }}>
                <div style={{ flex: 1, fontSize: '0.85rem' }}>
                  {l.lesson}
                  <div style={{ fontSize: '0.72rem', color: '#999', marginTop: 2 }}>
                    {l.homework_id ? `Chỉ bài: ${l.homework_title || `#${l.homework_id}`}` : 'Mọi bài tập'} · {l.created_by_name || '—'}
                    {l.context ? ` · ${l.context}` : ''} · {new Date(String(l.created_at).replace(' ', 'T') + (String(l.created_at).endsWith('Z') ? '' : 'Z')).toLocaleDateString('vi-VN')}
                  </div>
                </div>
                <button className="btn btn-ghost btn-sm btn-icon" onClick={() => toggleLesson(l)} title={l.active ? 'Tạm tắt kinh nghiệm' : 'Bật lại kinh nghiệm'} aria-label={l.active ? 'Tạm tắt kinh nghiệm' : 'Bật lại kinh nghiệm'}>
                  {l.active ? <EyeOff size={14} /> : <Eye size={14} />}
                </button>
                <button className="btn btn-ghost btn-sm btn-icon" style={{ color: '#C62828' }} onClick={() => deleteLesson(l)} title="Xóa kinh nghiệm" aria-label="Xóa kinh nghiệm"><Trash2 size={14} /></button>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
