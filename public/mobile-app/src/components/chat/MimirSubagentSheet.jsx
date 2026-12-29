import { useEffect, useState } from 'react';
import { X } from 'lucide-react';

/**
 * D-580 (WP8): модалка субагента на мобильном (как в Cursor) — паритет с десктопом.
 * Показывает: запрос Мимира агенту (prompt_sent), полный ответ (answer_text),
 * факты/источники/что сделал (tool_calls), статус/токены.
 */
export default function MimirSubagentSheet({ id, onClose }) {
  const [sb, setSb] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!id) return undefined;
    let alive = true;
    const token = (() => { try { return localStorage.getItem('asgard_token') || localStorage.getItem('token') || ''; } catch { return ''; } })();
    fetch(`/api/mimir-chat/subagent/${encodeURIComponent(id)}`, { headers: { Authorization: `Bearer ${token}` } })
      .then((r) => r.json())
      .then((d) => {
        if (!alive) return;
        if (d && d.subagent) setSb(d.subagent);
        else setError(d && d.error ? d.error : 'Субагент не найден');
      })
      .catch((e) => { if (alive) setError(e.message || 'Ошибка'); });
    return () => { alive = false; };
  }, [id]);

  if (!id) return null;

  const stat = sb ? (sb.status === 'done' ? 'готово' : (sb.status === 'error' ? 'ошибка' : (sb.status === 'cancelled' ? 'отменён' : 'работает…'))) : '';
  const ms = sb && sb.started_at && sb.finished_at
    ? Math.max(0, Math.round((new Date(sb.finished_at) - new Date(sb.started_at)) / 100) / 10)
    : 0;

  return (
    <div
      role="dialog"
      aria-label="Субагент Мимира"
      className="fixed inset-0 z-[110] flex flex-col justify-end"
      style={{ background: 'rgba(0,0,0,0.55)' }}
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div
        className="flex flex-col rounded-t-2xl overflow-hidden"
        style={{
          background: 'var(--bg-primary)',
          borderTop: '0.5px solid var(--border-norse)',
          maxHeight: '90vh',
          paddingBottom: 'calc(var(--safe-bottom) + 12px)',
        }}
      >
        <div className="flex items-center justify-between px-4 pt-3 pb-2 shrink-0">
          <div className="min-w-0">
            <p className="text-[15px] font-semibold truncate" style={{ color: 'var(--text-primary)' }}>
              {sb ? `Агент · ${sb.type || 'agent'}` : 'Субагент'}
            </p>
            {sb && (
              <p className="text-[11px] mt-0.5" style={{ color: 'var(--text-tertiary)' }}>
                {stat}{ms ? ` · ${ms} с` : ''} · токены {Number(sb.tokens_in) || 0}→{Number(sb.tokens_out) || 0}
              </p>
            )}
          </div>
          <button type="button" onClick={onClose} aria-label="Закрыть" className="btn-icon spring-tap" style={{ color: 'var(--text-secondary)', minWidth: 36, minHeight: 36 }}>
            <X size={20} />
          </button>
        </div>

        <div className="overflow-y-auto px-4 pb-2" style={{ minHeight: 0 }}>
          {error && <p className="text-[12px] py-3" style={{ color: 'var(--danger, #e05555)' }}>{error}</p>}
          {!sb && !error && <p className="text-[12px] py-3" style={{ color: 'var(--text-tertiary)' }}>Загружаю…</p>}
          {sb && (
            <>
              {sb.goal && (
                <p className="text-[12.5px] mb-2" style={{ color: 'var(--text-secondary)' }}>{sb.goal}</p>
              )}
              <p className="text-[11px] mt-3 mb-1 uppercase tracking-wide" style={{ color: 'var(--text-tertiary)' }}>Запрос Мимира агенту</p>
              <pre className="text-[12px] leading-[1.5] rounded-xl p-3 whitespace-pre-wrap break-words" style={{ background: 'var(--bg-surface-alt)', color: 'var(--text-primary)', border: '0.5px solid var(--border-norse)' }}>
                {sb.prompt_sent || '—'}
              </pre>

              <p className="text-[11px] mt-3 mb-1 uppercase tracking-wide" style={{ color: 'var(--text-tertiary)' }}>Ответ агента</p>
              <pre className="text-[12px] leading-[1.5] rounded-xl p-3 whitespace-pre-wrap break-words" style={{ background: 'var(--bg-surface-alt)', color: 'var(--text-primary)', border: '0.5px solid var(--border-norse)' }}>
                {sb.answer_text || sb.result_summary || '—'}
              </pre>

              {Array.isArray(sb.facts) && sb.facts.length > 0 && (
                <>
                  <p className="text-[11px] mt-3 mb-1 uppercase tracking-wide" style={{ color: 'var(--text-tertiary)' }}>Факты ({sb.facts.length})</p>
                  <div className="text-[12px] leading-[1.55]" style={{ color: 'var(--text-secondary)' }}>
                    {sb.facts.slice(0, 30).map((f, i) => (
                      <p key={i} className="mb-1">• {f && typeof f === 'object' ? f.text : String(f)}{f && f.source ? ` — ${f.source}` : ''}</p>
                    ))}
                  </div>
                </>
              )}

              {Array.isArray(sb.sources) && sb.sources.length > 0 && (
                <>
                  <p className="text-[11px] mt-3 mb-1 uppercase tracking-wide" style={{ color: 'var(--text-tertiary)' }}>Источники ({sb.sources.length})</p>
                  <div className="text-[12px] leading-[1.55]" style={{ color: 'var(--text-secondary)' }}>
                    {sb.sources.slice(0, 30).map((s, i) => (
                      <p key={i} className="mb-1 break-words">• {s && (s.name || s.title || s.url || JSON.stringify(s))}</p>
                    ))}
                  </div>
                </>
              )}

              {Array.isArray(sb.tool_calls) && sb.tool_calls.length > 0 && (
                <>
                  <p className="text-[11px] mt-3 mb-1 uppercase tracking-wide" style={{ color: 'var(--text-tertiary)' }}>Что сделал агент ({sb.tool_calls.length})</p>
                  <div className="text-[12px] leading-[1.55]" style={{ color: 'var(--text-secondary)' }}>
                    {sb.tool_calls.map((t, i) => (
                      <p key={i} className="mb-1">
                        {t.ok ? '✓' : '✗'} {t.name} · {Number(t.ms) || 0} мс · {Number(t.chars) || 0} симв.
                        {t.error ? ` · ${t.error}` : ''}
                      </p>
                    ))}
                  </div>
                </>
              )}

              {sb.error_text && (
                <>
                  <p className="text-[11px] mt-3 mb-1 uppercase tracking-wide" style={{ color: 'var(--text-tertiary)' }}>Ошибка</p>
                  <p className="text-[12px]" style={{ color: 'var(--danger, #e05555)' }}>{sb.error_text}</p>
                </>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
