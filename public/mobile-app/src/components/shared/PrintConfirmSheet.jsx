import { useEffect, useState } from 'react';
import { Printer, Loader2 } from 'lucide-react';
import { BottomSheet } from '@/components/shared/BottomSheet';
import {
  fetchPrinters,
  printerTitle,
  printerStateLabel,
  PRINT_PRINTER_KEY,
} from '@/lib/printFile';

/**
 * Лист подтверждения печати: имя файла + выбор очереди.
 * Даже если принтер один, человек видит, куда уйдёт задание.
 */
export function PrintConfirmSheet({
  open,
  onClose,
  fileName,
  busy = false,
  onConfirm,
}) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [printers, setPrinters] = useState([]);
  const [selected, setSelected] = useState('');

  useEffect(() => {
    if (!open) return undefined;
    let cancelled = false;
    setLoading(true);
    setError('');
    fetchPrinters()
      .then((data) => {
        if (cancelled) return;
        const list = Array.isArray(data?.printers) ? data.printers : [];
        setPrinters(list);
        const saved = localStorage.getItem(PRINT_PRINTER_KEY) || '';
        const def = data?.default_printer || '';
        const pick = list.find((p) => p.name === saved)
          || list.find((p) => p.name === def)
          || list[0]
          || null;
        setSelected(pick ? pick.name : def);
        if (!list.length) setError('Принтер сейчас недоступен');
      })
      .catch((e) => {
        if (!cancelled) setError(e?.message || 'Не удалось получить список принтеров');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => { cancelled = true; };
  }, [open]);

  const current = printers.find((p) => p.name === selected) || null;
  const title = printerTitle(current) || 'Canon MF750C';

  const confirm = () => {
    if (!selected || busy) return;
    try { localStorage.setItem(PRINT_PRINTER_KEY, selected); } catch (_) { /* ignore */ }
    if (typeof onConfirm === 'function') onConfirm(selected, current);
  };

  return (
    <BottomSheet
      open={open}
      onClose={busy ? () => {} : onClose}
      title="Печать"
      maxHeight="70vh"
      footer={(
        <div style={{ display: 'flex', gap: 8, padding: '8px 16px 16px' }}>
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="spring-tap"
            style={{
              flex: 1, padding: '12px 14px', borderRadius: 12, fontSize: 14, fontWeight: 600,
              background: 'var(--bg-elevated)', color: 'var(--text-primary)',
              border: '0.5px solid var(--border-norse)', opacity: busy ? 0.6 : 1,
            }}
          >
            Отмена
          </button>
          <button
            type="button"
            onClick={confirm}
            disabled={busy || loading || !selected}
            className="spring-tap"
            style={{
              flex: 1.4, padding: '12px 14px', borderRadius: 12, fontSize: 14, fontWeight: 600,
              background: 'var(--gold)', color: '#1a1a1a', border: 0,
              opacity: busy || loading || !selected ? 0.6 : 1,
              display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 8,
            }}
          >
            {busy ? <Loader2 size={16} className="animate-spin" /> : <Printer size={16} />}
            {busy ? 'Отправка…' : `Печать на ${title}`}
          </button>
        </div>
      )}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12, paddingBottom: 8 }}>
        <div
          style={{
            padding: '12px 14px', borderRadius: 12,
            background: 'var(--bg-elevated)', border: '0.5px solid var(--border-norse)',
          }}
        >
          <div style={{ fontSize: 11, color: 'var(--text-tertiary)', marginBottom: 4 }}>Файл</div>
          <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--text-primary)', wordBreak: 'break-word' }}>
            {fileName || 'документ'}
          </div>
        </div>

        <div style={{ fontSize: 11, letterSpacing: '.4px', textTransform: 'uppercase', color: 'var(--text-tertiary)', paddingLeft: 4 }}>
          Принтер
        </div>

        {loading && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: 'var(--text-secondary)', fontSize: 13 }}>
            <Loader2 size={16} className="animate-spin" /> Загружаем список…
          </div>
        )}
        {error && !loading && (
          <div style={{ fontSize: 13, color: 'var(--danger-ink, var(--danger))' }}>{error}</div>
        )}
        {!loading && printers.map((p) => {
          const on = p.name === selected;
          return (
            <button
              key={p.name}
              type="button"
              onClick={() => setSelected(p.name)}
              className="spring-tap"
              style={{
                display: 'flex', alignItems: 'center', gap: 10, textAlign: 'left',
                padding: '12px 14px', borderRadius: 12,
                background: on ? 'color-mix(in srgb, var(--gold) 14%, var(--bg-surface))' : 'var(--bg-surface)',
                border: on ? '0.5px solid var(--gold)' : '0.5px solid var(--border-norse)',
                color: 'var(--text-primary)',
              }}
            >
              <Printer size={18} style={{ color: on ? 'var(--gold)' : 'var(--text-secondary)', flexShrink: 0 }} />
              <span style={{ flex: 1, minWidth: 0 }}>
                <span style={{ display: 'block', fontSize: 14, fontWeight: 600 }}>{printerTitle(p)}</span>
                <span style={{ display: 'block', fontSize: 12, color: 'var(--text-tertiary)', marginTop: 2 }}>
                  {printerStateLabel(p) || p.name}
                </span>
              </span>
            </button>
          );
        })}
      </div>
    </BottomSheet>
  );
}

export default PrintConfirmSheet;
