import { useCallback, useEffect, useState } from 'react';
import { X } from 'lucide-react';

/**
 * D-580 (WP10): модалка задания глубокого ресёрча на мобильном — паритет с
 * десктопом: фазы/прогресс, счётчики, журнал источников (URL, статус, фрагмент,
 * факты), отчёт, кнопки Остановить/Продолжить.
 */
export default function MimirResearchJobSheet({ id, onClose }) {
  const [job, setJob] = useState(null);
  const [sources, setSources] = useState([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const token = (() => { try { return localStorage.getItem('asgard_token') || localStorage.getItem('token') || ''; } catch { return ''; } })();
  const headers = () => ({ Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' });

  const load = useCallback(async () => {
    if (!id) return;
    try {
      const [r1, r2] = await Promise.all([
        fetch(`/api/mimir/research/jobs/${encodeURIComponent(id)}`, { headers: headers() }),
        fetch(`/api/mimir/research/jobs/${encodeURIComponent(id)}/sources`, { headers: headers() }).catch(() => null),
      ]);
      const d1 = await r1.json();
      if (!r1.ok || !d1.job) throw new Error((d1 && d1.error) || 'Задание не найдено');
      setJob(d1.job);
      if (r2 && r2.ok) { const d2 = await r2.json(); setSources((d2 && d2.sources) || []); }
      setError('');
    } catch (e) { setError(e.message || 'Ошибка'); }
  }, [id]);

  useEffect(() => {
    if (!id) return undefined;
    load();
    const t = setInterval(() => {
      setJob((prev) => {
        if (prev && ['done', 'error', 'cancelled', 'partial'].includes(prev.status)) return prev;
        load();
        return prev;
      });
    }, 5000);
    return () => clearInterval(t);
  }, [id, load]);

  if (!id) return null;

  const act = async (a) => {
    setBusy(true);
    try {
      const r = await fetch(`/api/mimir/research/jobs/${encodeURIComponent(id)}/${a}`, { method: 'POST', headers: headers(), body: '{}' });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || d.ok === false) throw new Error(d.error || 'Ошибка');
      await load();
    } catch (e) { setError(e.message); } finally { setBusy(false); }
  };

  const stat = job ? (job.status === 'done' ? 'готово' : (job.status === 'error' ? 'ошибка' : (job.status === 'cancelled' ? 'отменено' : (job.phase || job.status)))) : '';

  return (
    <div
      role="dialog"
      aria-label="Задание глубокого ресёрча"
      className="fixed inset-0 z-[110] flex flex-col justify-end"
      style={{ background: 'rgba(0,0,0,0.55)' }}
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div
        className="flex flex-col rounded-t-2xl overflow-hidden"
        style={{ background: 'var(--bg-primary)', borderTop: '0.5px solid var(--border-norse)', maxHeight: '92vh', paddingBottom: 'calc(var(--safe-bottom) + 12px)' }}
      >
        <div className="flex items-center justify-between px-4 pt-3 pb-2 shrink-0">
          <div className="min-w-0">
            <p className="text-[15px] font-semibold truncate" style={{ color: 'var(--text-primary)' }}>
              {job ? `Глубокий ресёрч #${job.id}` : 'Ресёрч'}
            </p>
            {job && (
              <p className="text-[11px] mt-0.5" style={{ color: 'var(--text-tertiary)' }}>
                {stat} · {Number(job.progress) || 0}% · найдено {Number(job.sources_found) || 0} · прочитано {Number(job.sources_read) || 0} · проверено {Number(job.sources_verified) || 0}
              </p>
            )}
          </div>
          <button type="button" onClick={onClose} aria-label="Закрыть" className="btn-icon spring-tap" style={{ color: 'var(--text-secondary)', minWidth: 36, minHeight: 36 }}>
            <X size={20} />
          </button>
        </div>

        <div className="overflow-y-auto px-4 pb-2" style={{ minHeight: 0 }}>
          {error && <p className="text-[12px] py-2" style={{ color: 'var(--danger, #e05555)' }}>{error}</p>}
          {job && (
            <>
              <p className="text-[12.5px] mb-2" style={{ color: 'var(--text-secondary)' }}>{job.topic}</p>
              {job.report_summary && (
                <p className="text-[12px] mb-2 rounded-xl px-3 py-2" style={{ background: 'var(--bg-surface-alt)', color: 'var(--text-primary)' }}>
                  {job.report_summary}
                </p>
              )}

              {sources.length > 0 && (
                <>
                  <p className="text-[11px] mt-3 mb-1 uppercase tracking-wide" style={{ color: 'var(--text-tertiary)' }}>Журнал источников ({sources.length})</p>
                  <div className="flex flex-col gap-1.5">
                    {sources.slice(0, 80).map((s) => {
                      const isUrl = /^https?:/i.test(s.url || '');
                      return (
                        <div key={s.id} className="rounded-xl px-2.5 py-2" style={{ background: 'var(--bg-surface-alt)', border: '0.5px solid var(--border-norse)' }}>
                          <div className="text-[12px] break-words" style={{ color: 'var(--text-primary)' }}>
                            <span className="text-[10px] mr-1.5" style={{ color: s.status === 'ok' ? 'var(--gold)' : 'var(--text-tertiary)' }}>[{s.status}]</span>
                            {isUrl ? (
                              <a href={s.url} target="_blank" rel="noopener noreferrer" style={{ color: 'var(--gold)', textDecoration: 'underline' }}>{s.title || s.url}</a>
                            ) : (s.title || s.url)}
                          </div>
                          <div className="text-[11px] mt-0.5" style={{ color: 'var(--text-tertiary)' }}>
                            {s.kind} · {s.reliability}{s.chars ? ` · ${s.chars} симв.` : ''}
                          </div>
                          {s.excerpt && (
                            <p className="text-[11px] mt-1" style={{ color: 'var(--text-tertiary)' }}>{String(s.excerpt).slice(0, 220)}</p>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </>
              )}

              {job.report_md && (
                <>
                  <p className="text-[11px] mt-3 mb-1 uppercase tracking-wide" style={{ color: 'var(--text-tertiary)' }}>Отчёт</p>
                  <pre className="text-[12px] leading-[1.55] rounded-xl p-3 whitespace-pre-wrap break-words" style={{ background: 'var(--bg-surface-alt)', color: 'var(--text-primary)', border: '0.5px solid var(--border-norse)' }}>
                    {job.report_md}
                  </pre>
                </>
              )}

              {job.error_text && <p className="text-[12px] mt-2" style={{ color: 'var(--danger, #e05555)' }}>{job.error_text}</p>}

              <div className="flex gap-2 mt-3">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => act('cancel')}
                  className="flex-1 rounded-xl text-[12px] spring-tap"
                  style={{ height: 36, background: 'transparent', border: '0.5px solid var(--danger, #e05555)', color: 'var(--danger, #e05555)' }}
                >
                  Остановить
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => act('resume')}
                  className="flex-1 rounded-xl text-[12px] spring-tap"
                  style={{ height: 36, background: 'var(--bg-surface-alt)', border: '0.5px solid var(--border-norse)', color: 'var(--text-primary)' }}
                >
                  Продолжить
                </button>
              </div>
            </>
          )}
          {!job && !error && <p className="text-[12px] py-3" style={{ color: 'var(--text-tertiary)' }}>Загружаю…</p>}
        </div>
      </div>
    </div>
  );
}
