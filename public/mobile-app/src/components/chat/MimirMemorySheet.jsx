import { useCallback, useEffect, useState } from 'react';
import { X, Trash2, Star } from 'lucide-react';

/**
 * D-580 (WP7): «Память Мимира» на мобильном — паритет с десктопной модалкой.
 * Тот же API `/api/mimir/memory`: список фактов, правка, удалить, закрепить,
 * личные инструкции, тумблер «Использовать память», экспорт, «Удалить всю».
 */
export default function MimirMemorySheet({ open, onClose }) {
  const [memories, setMemories] = useState([]);
  const [instructions, setInstructions] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const token = (() => {
    try { return localStorage.getItem('asgard_token') || localStorage.getItem('token') || ''; } catch { return ''; }
  })();
  const headers = () => ({ Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' });
  const API = '/api/mimir/memory';

  const load = useCallback(async () => {
    setLoading(true); setError('');
    try {
      const r = await fetch(API, { headers: headers() });
      const d = await r.json();
      if (!r.ok || d.ok === false) throw new Error(d.error || 'Не удалось загрузить память');
      setMemories(d.memories || []);
      setInstructions(d.instructions || '');
      setEnabled(!(d.memory_enabled === false));
    } catch (e) {
      setError(e.message || 'Ошибка');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { if (open) load(); }, [open, load]);

  if (!open) return null;

  const call = async (method, path, body) => {
    setBusy(true);
    try {
      const r = await fetch(API + path, { method, headers: headers(), body: body ? JSON.stringify(body) : undefined });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || d.ok === false) throw new Error(d.error || 'Ошибка');
      return d;
    } finally { setBusy(false); }
  };

  return (
    <div
      role="dialog"
      aria-label="Память Мимира"
      className="fixed inset-0 z-[100] flex flex-col justify-end"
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
          <div>
            <p className="text-[15px] font-semibold" style={{ color: 'var(--text-primary)' }}>Память Мимира</p>
            <p className="text-[11px] mt-0.5" style={{ color: 'var(--text-tertiary)' }}>
              Предпочтения и правила, общие для всех ваших чатов
            </p>
          </div>
          <button type="button" onClick={onClose} aria-label="Закрыть" className="btn-icon spring-tap" style={{ color: 'var(--text-secondary)' }}>
            <X size={20} />
          </button>
        </div>

        <div className="overflow-y-auto px-4 pb-2" style={{ minHeight: 0 }}>
          {loading && <p className="text-[12px] py-4" style={{ color: 'var(--text-tertiary)' }}>Загружаю…</p>}
          {error && <p className="text-[12px] py-2" style={{ color: 'var(--danger, #e05555)' }}>{error}</p>}

          {!loading && !error && (
            <>
              <label className="flex items-center gap-2 py-2 text-[13px]" style={{ color: 'var(--text-primary)' }}>
                <input
                  type="checkbox"
                  checked={enabled}
                  disabled={busy}
                  onChange={async (e) => {
                    const v = e.target.checked;
                    setEnabled(v);
                    try { await call('PUT', '/enabled', { enabled: v }); } catch (err) { setEnabled(!v); setError(err.message); }
                  }}
                />
                Использовать память
              </label>

              <p className="text-[11px] mt-2 mb-1" style={{ color: 'var(--text-tertiary)' }}>Личные инструкции (приоритет выше фактов)</p>
              <textarea
                value={instructions}
                onChange={(e) => setInstructions(e.target.value)}
                rows={2}
                className="w-full rounded-xl px-3 py-2 text-[13px] outline-none"
                style={{ background: 'var(--bg-surface-alt)', color: 'var(--text-primary)', border: '0.5px solid var(--border-norse)' }}
              />
              <button
                type="button"
                disabled={busy}
                onClick={async () => {
                  try { await call('PUT', '/instructions', { instructions }); } catch (err) { setError(err.message); }
                }}
                className="mt-2 px-3 rounded-xl text-[12px] spring-tap"
                style={{ height: 36, background: 'var(--bg-surface-alt)', border: '0.5px solid var(--border-norse)', color: 'var(--text-primary)' }}
              >
                Сохранить инструкции
              </button>

              <p className="text-[11px] mt-4 mb-1" style={{ color: 'var(--text-tertiary)' }}>
                Факты и предпочтения ({memories.length})
              </p>
              {!memories.length && (
                <p className="text-[12px] py-2" style={{ color: 'var(--text-tertiary)' }}>
                  Пока пусто. Скажите в чате «запомни, что…».
                </p>
              )}
              {memories.map((m) => (
                <div
                  key={m.id}
                  className="flex items-start gap-2 py-2"
                  style={{ borderTop: '0.5px solid var(--border-norse)' }}
                >
                  <div className="flex-1 min-w-0 text-[12.5px] leading-[1.45]" style={{ color: 'var(--text-primary)' }}>
                    <span className="text-[10px] mr-1.5" style={{ color: 'var(--gold)' }}>{m.kind || 'fact'}</span>
                    {m.text}
                  </div>
                  <button
                    type="button"
                    aria-label="Закрепить"
                    disabled={busy}
                    onClick={async () => {
                      try {
                        await call('PUT', `/${m.id}`, { pinned: !m.pinned });
                        setMemories((prev) => prev.map((x) => (x.id === m.id ? { ...x, pinned: !x.pinned } : x)));
                      } catch (err) { setError(err.message); }
                    }}
                    style={{ color: m.pinned ? 'var(--gold)' : 'var(--text-tertiary)', minWidth: 36, minHeight: 36 }}
                  >
                    <Star size={16} fill={m.pinned ? 'currentColor' : 'none'} />
                  </button>
                  <button
                    type="button"
                    aria-label="Удалить"
                    disabled={busy}
                    onClick={async () => {
                      try {
                        await call('DELETE', `/${m.id}`);
                        setMemories((prev) => prev.filter((x) => x.id !== m.id));
                      } catch (err) { setError(err.message); }
                    }}
                    style={{ color: 'var(--text-tertiary)', minWidth: 36, minHeight: 36 }}
                  >
                    <Trash2 size={16} />
                  </button>
                </div>
              ))}

              {memories.length > 0 && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={async () => {
                    if (!window.confirm('Удалить всю личную память Мимира? Это необратимо.')) return;
                    try {
                      await call('DELETE', '');
                      setMemories([]);
                    } catch (err) { setError(err.message); }
                  }}
                  className="mt-2 px-3 rounded-xl text-[12px] spring-tap"
                  style={{ height: 36, background: 'transparent', border: '0.5px solid var(--danger, #e05555)', color: 'var(--danger, #e05555)' }}
                >
                  Удалить всю память
                </button>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
