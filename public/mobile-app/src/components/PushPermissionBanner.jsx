/**
 * D-558 (01.12.2026, заказчик): «не приходит пуш директору, когда пришёл новый
 * счёт на согласование. Сделай красиво».
 *
 * ПОЧЕМУ НЕ ПРИХОДИЛО. Подписка на пуш создаётся в OfficePushBootstrap, но там
 * стояло `if (push.permission !== 'granted') return;` — если человек НИ РАЗУ не
 * дал разрешение, бутстрап молча выходил и НИКОГДА не спрашивал. У Гажилиева и
 * Кудряшова было 0 подписок: разрешение не запрошено ни разу.
 *
 * ЧТО ЗДЕСЬ. Баннер, который сам предлагает включить уведомления — заметно, в
 * нужном месте (главная директора и очередь согласования), с понятным текстом
 * про счета. Нажатие = user gesture, поэтому запрос разрешения законен.
 */
import { useState, useEffect, useCallback } from 'react';
import { Bell, X, Check } from 'lucide-react';
import { toast } from 'sonner';
import { usePushSubscription } from '@/hooks/usePushSubscription';

const DISMISS_KEY = 'asgard_push_prompt_dismissed_at';
/** Повторно не надоедаем 7 дней после «позже». */
const DISMISS_DAYS = 7;

function recentlyDismissed() {
  try {
    const v = Number(localStorage.getItem(DISMISS_KEY) || 0);
    if (!v) return false;
    return (Date.now() - v) < DISMISS_DAYS * 24 * 3600 * 1000;
  } catch { return false; }
}

/**
 * @param {{ variant?: 'wide'|'compact', title?: string, text?: string }} props
 */
export function PushPermissionBanner({ variant = 'wide', title, text } = {}) {
  const push = usePushSubscription({ kind: 'office' });
  const [hidden, setHidden] = useState(true);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const ok = push.supported && !push.subscribed && !recentlyDismissed();
    // Показываем только когда механизм реально доступен и подписки ещё нет.
    setHidden(!ok);
  }, [push.supported, push.subscribed]);

  const enable = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await push.subscribe();
      if (res.ok) {
        toast.success('Уведомления включены', {
          description: 'Теперь вы узнаете о новых счетах на согласование сразу.',
        });
        setHidden(true);
      } else if (res.reason === 'denied') {
        toast.error('Уведомления запрещены', {
          description: 'Разрешите их в настройках браузера: меню → Настройки сайта → Уведомления.',
          duration: 7000,
        });
      } else {
        toast.error('Не удалось включить', { description: res.reason || 'Повторите позже' });
      }
    } finally {
      setBusy(false);
    }
  }, [push, busy]);

  const later = useCallback(() => {
    try { localStorage.setItem(DISMISS_KEY, String(Date.now())); } catch { /* */ }
    setHidden(true);
  }, []);

  if (hidden) return null;

  const TITLE = title || 'Включите уведомления о счетах';
  const TEXT = text || 'Когда придёт новый счёт на согласование — сообщим сразу. Без уведомлений вы узнаете о нём, только открыв CRM.';

  if (variant === 'compact') {
    return (
      <div
        className="rounded-2xl px-3.5 py-3 flex items-start gap-3"
        style={{
          background: 'color-mix(in srgb, var(--gold) 12%, var(--bg-surface-alt))',
          border: '0.5px solid color-mix(in srgb, var(--gold) 34%, var(--border-norse))',
        }}
      >
        <Bell size={17} style={{ color: 'var(--gold)', flex: '0 0 auto', marginTop: 1 }} />
        <div style={{ minWidth: 0, flex: '1 1 auto' }}>
          <p style={{ fontSize: 13, fontWeight: 700, color: 'var(--text-primary)' }}>{TITLE}</p>
          <p style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginTop: 3, lineHeight: 1.4 }}>{TEXT}</p>
          <div className="flex gap-2" style={{ marginTop: 8 }}>
            <button
              type="button"
              onClick={enable}
              disabled={busy}
              className="spring-tap"
              style={{
                minHeight: 34, padding: '0 14px', borderRadius: 10, fontSize: 12.5, fontWeight: 700,
                background: 'var(--gold)', color: 'var(--on-gold, #1a1206)', border: 'none',
                opacity: busy ? 0.6 : 1,
              }}
            >
              {busy ? 'Включаем…' : 'Включить'}
            </button>
            <button
              type="button"
              onClick={later}
              className="spring-tap"
              style={{
                minHeight: 34, padding: '0 12px', borderRadius: 10, fontSize: 12.5,
                background: 'transparent', color: 'var(--text-tertiary)',
                border: '0.5px solid var(--border-norse)',
              }}
            >
              Позже
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      className="rounded-2xl px-4 py-3.5"
      style={{
        background: 'linear-gradient(135deg, color-mix(in srgb, var(--gold) 14%, var(--bg-surface)), color-mix(in srgb, var(--blue) 7%, var(--bg-surface)))',
        border: '0.5px solid color-mix(in srgb, var(--gold) 36%, var(--border-norse))',
        position: 'relative',
      }}
    >
      <button
        type="button"
        onClick={later}
        aria-label="Скрыть"
        style={{
          position: 'absolute', top: 8, right: 8, width: 28, height: 28,
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          background: 'transparent', border: 'none', color: 'var(--text-tertiary)', cursor: 'pointer',
        }}
      >
        <X size={15} />
      </button>
      <div className="flex items-start gap-3">
        <div
          className="flex items-center justify-center"
          style={{
            width: 36, height: 36, borderRadius: 11, flex: '0 0 auto',
            background: 'color-mix(in srgb, var(--gold) 22%, transparent)',
          }}
        >
          <Bell size={19} style={{ color: 'var(--gold)' }} />
        </div>
        <div style={{ minWidth: 0, paddingRight: 22 }}>
          <p style={{ fontSize: 14.5, fontWeight: 800, color: 'var(--text-primary)', lineHeight: 1.25 }}>
            {TITLE}
          </p>
          <p style={{ fontSize: 12.5, color: 'var(--text-secondary)', marginTop: 4, lineHeight: 1.45 }}>
            {TEXT}
          </p>
          <div className="flex gap-2" style={{ marginTop: 11 }}>
            <button
              type="button"
              onClick={enable}
              disabled={busy}
              className="spring-tap flex items-center gap-1.5"
              style={{
                minHeight: 40, padding: '0 16px', borderRadius: 12, fontSize: 13.5, fontWeight: 800,
                background: 'var(--gold)', color: 'var(--on-gold, #1a1206)', border: 'none',
                opacity: busy ? 0.6 : 1,
              }}
            >
              {busy ? 'Включаем…' : (<><Check size={15} /> Включить уведомления</>)}
            </button>
            <button
              type="button"
              onClick={later}
              className="spring-tap"
              style={{
                minHeight: 40, padding: '0 14px', borderRadius: 12, fontSize: 13,
                background: 'transparent', color: 'var(--text-tertiary)',
                border: '0.5px solid var(--border-norse)',
              }}
            >
              Позже
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

export default PushPermissionBanner;
