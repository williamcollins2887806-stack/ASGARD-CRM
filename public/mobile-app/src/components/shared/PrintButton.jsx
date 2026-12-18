import { useState, useCallback } from 'react';
import { Printer, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { useHaptic } from '@/hooks/useHaptic';
import { printFile } from '@/lib/printFile';

/**
 * PrintButton — кнопка «Распечатать» рядом со «Скачать».
 *
 * Зачем отдельный компонент: мест со «Скачать» в мобильной CRM больше полутора
 * десятков, и везде один и тот же сценарий — заблокировать кнопку на время
 * запроса, отправить URL файла на сервер (/api/print), показать тост и не
 * дать нажать дважды. Копипаста этого в каждый экран неизбежно разъедется.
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

  const onClick = useCallback(async (e) => {
    if (e && e.stopPropagation) e.stopPropagation();
    if (busy || disabled || !url) return;
    haptic.light();
    setBusy(true);
    try {
      await printFile({ url, fileName, title });
      haptic.success();
      toast.success('Отправлено на принтер');
      if (typeof onDone === 'function') onDone();
    } catch (err) {
      haptic.error();
      toast.error(err?.message || 'Не удалось отправить на печать');
    } finally {
      setBusy(false);
    }
  }, [busy, disabled, url, fileName, title, haptic, onDone]);

  const isDisabled = busy || disabled || !url;

  if (variant === 'tool') {
    return (
      <button
        type="button"
        onClick={onClick}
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
    );
  }

  if (variant === 'icon') {
    return (
      <button
        type="button"
        onClick={onClick}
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
    );
  }

  // variant="button" — широкая кнопка, паритет с «Скачать …»
  return (
    <button
      type="button"
      onClick={onClick}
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
  );
}

export default PrintButton;
