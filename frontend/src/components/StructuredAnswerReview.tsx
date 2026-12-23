// Đối chiếu đáp án học sinh đã điền với đáp án đúng (key) — dùng cho giáo viên xem bài nộp.
import { parsePartsConfig, keyIsSet, parseHsaConfig, hsaKeyIsSet } from '../lib/homeworkParts';

interface Props {
  partsConfig?: any;      // parts_config đầy đủ (có answers/key)
  hsaConfig?: any;        // hsa_config đầy đủ (bài HSA: mỗi câu TN hoặc TLN)
  structuredAnswers: any; // structured_answers học sinh đã nộp
}

const TF = ['a', 'b', 'c', 'd'];
const conv = (v: any) => (v ? (String(v).toUpperCase().startsWith('T') ? 'Đúng' : 'Sai') : '—');

// Khớp trả lời ngắn giống backend/src/services/homeworkScoring.js (saMatch)
const normSA = (s: any) => String(s ?? '').trim().toLowerCase().replace(/\s+/g, '').replace(/,/g, '.');
function saNumeric(s: any): number | null {
  const t = normSA(s);
  if (/^[-+]?\d+(\.\d+)?$/.test(t)) return parseFloat(t);
  const m = t.match(/^([-+]?\d+(?:\.\d+)?)\/([-+]?\d+(?:\.\d+)?)$/);
  if (m) { const d = parseFloat(m[2]); if (d !== 0) return parseFloat(m[1]) / d; }
  return null;
}
function saMatch(stud: any, key: any): boolean {
  const ks = normSA(key);
  if (!ks) return false;
  if (normSA(stud) === ks) return true;
  const a = saNumeric(stud), b = saNumeric(key);
  return a !== null && b !== null && Math.abs(a - b) < 1e-9;
}

export default function StructuredAnswerReview({ partsConfig, hsaConfig, structuredAnswers }: Props) {
  let ans: any = structuredAnswers;
  if (typeof ans === 'string') { try { ans = JSON.parse(ans); } catch { ans = null; } }
  if (!ans) return null;

  const cell = (ok: boolean): React.CSSProperties => ({
    padding: '2px 8px', borderRadius: 6, fontWeight: 700, fontSize: '0.78rem',
    background: ok ? '#E8F5E9' : '#FFEBEE', color: ok ? '#2E7D32' : '#C62828',
  });

  // Bài HSA: ans.hsa là mảng chuỗi theo thứ tự hsaCfg.questions
  const hsaCfg = parseHsaConfig(hsaConfig);
  if (hsaCfg && Array.isArray(ans.hsa)) {
    return (
      <div style={{ marginTop: 12 }}>
        <strong style={{ fontSize: '0.83rem', color: '#1A1A2E' }}>Bài làm HSA của học sinh:</strong>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 8 }}>
          {hsaCfg.questions.map((q, i) => {
            const raw = String(ans.hsa[i] ?? '').trim();
            const got = raw || '—';
            const kindTxt = q.kind === 'multiple_choice' ? 'TN' : 'TLN';
            if (!hsaKeyIsSet(q)) {
              return <span key={i} style={neutral}>Câu {i + 1} ({kindTxt}): {got} (chưa có đáp án)</span>;
            }
            const ok = q.kind === 'multiple_choice'
              ? raw !== '' && raw.toUpperCase()[0] === q.answer.trim().toUpperCase()[0]
              : saMatch(raw, q.answer);
            return (
              <span key={i} style={cell(ok)}>
                Câu {i + 1} ({kindTxt}): {got}
                {!ok && (q.kind === 'multiple_choice' ? ` (đáp án ${q.answer.toUpperCase()})` : ` (đáp án "${q.answer}")`)}
              </span>
            );
          })}
        </div>
      </div>
    );
  }

  const cfg = parsePartsConfig(partsConfig);
  if (!cfg) return null;

  const enabled = (k: string) => (cfg as any)[k] && (cfg as any)[k].enabled;

  return (
    <div style={{ marginTop: 12 }}>
      <strong style={{ fontSize: '0.83rem', color: '#1A1A2E' }}>Bài làm có cấu trúc của học sinh:</strong>

      {enabled('multiple_choice') && Array.isArray(ans.multiple_choice) && (
        <div style={{ marginTop: 8 }}>
          <div style={subTitle}>Trắc nghiệm</div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {(cfg.multiple_choice.answers || []).map((key: string, i: number) => {
              const got = ans.multiple_choice[i] || '—';
              if (!keyIsSet('multiple_choice', key)) return <span key={i} style={neutral}>Câu {i + 1}: {got} (AI chấm)</span>;
              const ok = String(got).toUpperCase() === String(key).toUpperCase();
              return <span key={i} style={cell(ok)}>Câu {i + 1}: {got}{ok ? '' : ` (đáp án ${key})`}</span>;
            })}
          </div>
        </div>
      )}

      {enabled('true_false') && Array.isArray(ans.true_false) && (
        <div style={{ marginTop: 8 }}>
          <div style={subTitle}>Đúng / Sai</div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            {(cfg.true_false.answers || []).map((keyRow: string[], i: number) => {
              const unset = !keyIsSet('true_false', keyRow);
              return (
                <div key={i} style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                  <span style={{ fontSize: '0.78rem', fontWeight: 700, minWidth: 50 }}>Câu {i + 1}</span>
                  {TF.map((sub, j) => {
                    const got = (ans.true_false[i] || [])[j];
                    if (unset) return <span key={sub} style={neutral}>{sub}) {conv(got)}</span>;
                    const ok = got && String(got).toUpperCase()[0] === String(keyRow[j]).toUpperCase()[0];
                    return <span key={sub} style={cell(!!ok)}>{sub}) {conv(got)}{ok ? '' : ` (${conv(keyRow[j])})`}</span>;
                  })}
                  {unset && <span style={{ fontSize: '0.72rem', color: '#888' }}>(AI chấm)</span>}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {enabled('short_answer') && Array.isArray(ans.short_answer) && (
        <div style={{ marginTop: 8 }}>
          <div style={subTitle}>Trả lời ngắn</div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            {(cfg.short_answer.answers || []).map((key: string, i: number) => {
              const got = ans.short_answer[i] || '—';
              return (
                <div key={i} style={{ fontSize: '0.8rem' }}>
                  <strong>Câu {i + 1}:</strong> HS trả lời "<span style={{ color: '#1565C0' }}>{got}</span>"
                  {keyIsSet('short_answer', key)
                    ? <> — đáp án: "<span style={{ color: '#2E7D32' }}>{key}</span>"</>
                    : <span style={{ color: '#888' }}> — (AI chấm theo file đáp án)</span>}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

const subTitle: React.CSSProperties = { fontSize: '0.78rem', fontWeight: 700, color: '#6A1B9A', margin: '2px 0 4px' };
const neutral: React.CSSProperties = { padding: '2px 8px', borderRadius: 6, fontWeight: 700, fontSize: '0.78rem', background: '#EDE7F6', color: '#5E35B1' };
