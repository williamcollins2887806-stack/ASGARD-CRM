import { useState, useCallback } from 'react';
import { Printer, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { useHaptic } from '@/hooks/useHaptic';
import { printFile, printerTitle } from '@/lib/printFile';
import { PrintConfirmSheet } from '@/components/shared/PrintConfirmSheet';

/**
 * PrintButton — кнопка «Распечатать» рядом со «Скачать».
 *
 * Перед отправкой открывает лист с выбором принтера, чтобы было видно,
 * на какую очередь уходит файл.
 *
 * Стили:
 *   variant="tool"   — квадратная иконка 34×34 (панель инструментов вьюера);
 *   variant="button" — широкая кнопка с подписью (как «Скачать счёт»);
 *   variant="icon"   — компактная иконка без рамки (заголовки, строки).
 *
 * @param {{url:string, fileName?:string, title?:string, variant?:'tool'|'button'|'icon',
 *          label?:string, style?:object, className?:string, disabled?:boolean}} props
 */
export function PrintButton({
  url,
  fileName,
  title,
  variant = 'button',
  label = 'Распечатать',
  style,
  className = '',
  disabled = false,
  onDone,
}) {
  const haptic = useHaptic();
  const [busy, setBusy] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);

  const openConfirm = useCallback((e) => {
    if (e && e.stopPropagation) e.stopPropagation();
    if (busy || disabled || !url) return;
    haptic.light();
    setConfirmOpen(true);
  }, [busy, disabled, url, haptic]);

  const send = useCallback(async (printer, printerInfo) => {
    if (busy || disabled || !url) return;
    setBusy(true);
    try {
      await printFile({ url, fileName, title, printer });
      haptic.success();
      toast.success(`Отправлено на ${printerTitle(printerInfo) || printer || 'принтер'}`);
      setConfirmOpen(false);
      if (typeof onDone === 'function') onDone();
    } catch (err) {
      haptic.error();
      toast.error(err?.message || 'Не удалось отправить на печать');
    } finally {
      setBusy(false);
    }
  }, [busy, disabled, url, fileName, title, haptic, onDone]);

  const isDisabled = busy || disabled || !url;

  const sheet = (
    <PrintConfirmSheet
      open={confirmOpen}
      onClose={() => { if (!busy) setConfirmOpen(false); }}
      fileName={fileName || title || 'документ'}
      busy={busy}
      onConfirm={send}
    />
  );

  if (variant === 'tool') {
    return (
      <>
        <button
          type="button"
          onClick={openConfirm}
          disabled={isDisabled}
          aria-label={label}
          title={label}
          className={`spring-tap ${className}`}
          style={{
            display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
            width: 34, height: 34, borderRadius: 10,
            background: 'var(--bg-elevated)',
            border: '0.5px solid var(--border-norse)',
            color: isDisabled ? 'var(--text-tertiary)' : 'var(--text-primary)',
            opacity: isDisabled ? 0.5 : 1,
            ...style,
          }}
        >
          {busy ? <Loader2 size={16} className="animate-spin" /> : <Printer size={16} />}
        </button>
        {sheet}
      </>
    );
  }

  if (variant === 'icon') {
    return (
      <>
        <button
          type="button"
          onClick={openConfirm}
          disabled={isDisabled}
          aria-label={label}
          title={label}
          className={`spring-tap ${className}`}
          style={{
            display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
            width: 36, height: 36, borderRadius: 10,
            background: 'transparent', border: 0,
            color: isDisabled ? 'var(--text-tertiary)' : 'var(--text-primary)',
            opacity: isDisabled ? 0.5 : 1,
            ...style,
          }}
        >
          {busy ? <Loader2 size={16} className="animate-spin" /> : <Printer size={16} />}
        </button>
        {sheet}
      </>
    );
  }

  return (
    <>
      <button
        type="button"
        onClick={openConfirm}
        disabled={isDisabled}
        aria-label={label}
        className={`spring-tap ${className}`}
        style={{
          display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8,
          width: '100%', padding: '12px 14px', borderRadius: 12,
          fontSize: 14, fontWeight: 600,
          background: 'var(--bg-elevated)',
          color: isDisabled ? 'var(--text-tertiary)' : 'var(--text-primary)',
          border: '0.5px solid var(--border-norse)',
          opacity: isDisabled ? 0.6 : 1,
          ...style,
        }}
      >
        {busy ? <Loader2 size={16} className="animate-spin" /> : <Printer size={16} />}
        {busy ? 'Отправка…' : label}
      </button>
      {sheet}
    </>
  );
}

export default PrintButton;
