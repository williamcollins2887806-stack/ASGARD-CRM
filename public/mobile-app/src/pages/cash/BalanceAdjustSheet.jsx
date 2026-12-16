import { useState } from 'react';
import { api } from '@/api/client';
import { BottomSheet } from '@/components/shared/BottomSheet';
import { formatMoney } from '@/lib/utils';
import { useHaptic } from '@/hooks/useHaptic';

/**
 * BalanceAdjustSheet — личная корректировка баланса подотчёта (D-457).
 *
 * Зачем: при запуске системы у людей уже есть наличные на руках. Без этой
 * формы их некуда ввести, и первый же расход покажет фальшивый минус.
 *
 * Чего не делает: не двигает главную кассу компании (сейф). Деньги на руках
 * у сотрудника — не деньги в кассе, смешивать нельзя.
 */
export default function BalanceAdjustSheet({ open, onClose, onSaved }) {
  const haptic = useHaptic();
  const [sign, setSign] = useState(1);
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);

  const abs = Number(String(amount).replace(',', '.')) || 0;
  const canSubmit = abs > 0 && reason.trim().length > 0 && !saving;

  const reset = () => {
    setSign(1); setAmount(''); setReason(''); setSaving(false);
  };

  const close = () => { reset(); onClose(); };

  const submit = async () => {
    if (!canSubmit) return;
    haptic.light();
    setSaving(true);
    try {
      const res = await api.post('/cash/my-balance/adjust', {
        amount: sign > 0 ? abs : -abs,
        reason: reason.trim(),
      });
      haptic.success();
      window.alert(
        `Баланс скорректирован: ${formatMoney(res?.balance_after || 0)}`
      );
      reset();
      onClose();
      onSaved?.();
    } catch (e) {
      haptic.error();
      window.alert('Ошибка: ' + (e.body?.message || e.message || 'не удалось сохранить'));
      setSaving(false);
    }
  };

  return (
    <BottomSheet open={open} onClose={close} title="Корректировка баланса" maxHeight="88vh">
      <div className="flex flex-col gap-3 pb-4">
        <p className="text-[12px] leading-snug" style={{ color: 'var(--text-secondary)' }}>
          Введите наличные, которые у вас уже есть на руках. Это не касса компании — только ваш учёт.
        </p>

        <div>
          <label className="input-label">Направление</label>
          <div className="flex gap-1.5 mt-1">
            {[{ v: 1, l: '+ Пополнить' }, { v: -1, l: '− Списать' }].map((o) => (
              <button
                key={o.v}
                type="button"
                onClick={() => { haptic.light(); setSign(o.v); }}
                className="flex-1 spring-tap"
                style={{
                  padding: '9px 6px',
                  borderRadius: 12,
                  background: sign === o.v
                    ? 'color-mix(in srgb, var(--gold) 15%, transparent)'
                    : 'var(--bg-surface)',
                  color: sign === o.v ? 'var(--gold)' : 'var(--text-secondary)',
                  border: sign === o.v
                    ? '0.5px solid color-mix(in srgb, var(--gold) 30%, var(--border-norse))'
                    : '0.5px solid var(--border-norse)',
                  fontWeight: 600,
                  fontSize: 12,
                }}
              >
                {o.l}
              </button>
            ))}
          </div>
        </div>

        <div>
          <label className="input-label">Сумма (₽) *</label>
          <input
            type="number"
            inputMode="decimal"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            placeholder="0"
            className="input-field"
            style={{ fontSize: 20, fontWeight: 700 }}
          />
        </div>

        <div>
          <label className="input-label">Причина *</label>
          <input
            type="text"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="Остаток на руках на дату запуска"
            className="input-field"
          />
          <p className="text-[11px] mt-1" style={{ color: 'var(--text-tertiary)' }}>
            Останется в истории и будет видна директору в выписке.
          </p>
        </div>

        <button
          type="button"
          onClick={submit}
          disabled={!canSubmit}
          className="btn-primary spring-tap mt-1"
          style={{ opacity: canSubmit ? 1 : 0.5 }}
        >
          {saving ? 'Сохраняем…' : 'Сохранить'}
        </button>
      </div>
    </BottomSheet>
  );
}
