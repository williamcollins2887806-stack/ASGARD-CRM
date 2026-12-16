import { useState } from 'react';
import { api } from '@/api/client';
import { BottomSheet } from '@/components/shared/BottomSheet';
import { formatMoney } from '@/lib/utils';
import { useHaptic } from '@/hooks/useHaptic';

/**
 * CompanyAdjustSheet — корректировка ГЛАВНОЙ кассы компании (сейф).
 *
 * Отличается от личной корректировки (BalanceAdjustSheet):
 *   эта трогает cash_balance_log и видна всем как движение сейфа,
 *   личная — только баланс сотрудника.
 * Именно здесь вводят «кто принёс/забрал» наличные (D-457).
 */
export default function CompanyAdjustSheet({ open, onClose, onSaved, currentBalance = 0 }) {
  const haptic = useHaptic();
  const [sign, setSign] = useState(1);
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const [counterparty, setCounterparty] = useState('');
  const [saving, setSaving] = useState(false);

  const abs = Number(String(amount).replace(',', '.')) || 0;
  const canSubmit = abs > 0 && reason.trim().length > 0 && !saving;
  const after = Number(currentBalance || 0) + (sign > 0 ? abs : -abs);

  const close = () => {
    setSign(1); setAmount(''); setReason(''); setCounterparty(''); setSaving(false);
    onClose();
  };

  const submit = async () => {
    if (!canSubmit) return;
    haptic.light();
    setSaving(true);
    try {
      await api.post('/cash/balance/adjust', {
        amount: sign > 0 ? abs : -abs,
        description: reason.trim(),
        counterparty_name: counterparty.trim() || undefined,
      });
      haptic.success();
      window.alert(`Касса: ${formatMoney(after)}`);
      close();
      onSaved?.();
    } catch (e) {
      haptic.error();
      window.alert('Ошибка: ' + (e.body?.message || e.error || e.message || 'не удалось сохранить'));
      setSaving(false);
    }
  };

  return (
    <BottomSheet open={open} onClose={close} title="Корректировка кассы" maxHeight="88vh">
      <div className="flex flex-col gap-3 pb-4">
        <p className="text-[12px] leading-snug" style={{ color: 'var(--text-secondary)' }}>
          Движение денег в сейфе компании. Каждый раз указывайте причину и кто принёс или забрал.
        </p>

        <div className="flex gap-1.5">
          {[{ v: 1, l: '+ Пополнение' }, { v: -1, l: '− Списание' }].map((o) => (
            <button key={o.v} type="button"
              onClick={() => { haptic.light(); setSign(o.v); }}
              className="flex-1 spring-tap"
              style={{
                padding: '9px 6px', borderRadius: 12, fontSize: 12, fontWeight: 600,
                background: sign === o.v ? 'color-mix(in srgb, var(--gold) 15%, transparent)' : 'var(--bg-surface)',
                color: sign === o.v ? 'var(--gold)' : 'var(--text-secondary)',
                border: sign === o.v
                  ? '0.5px solid color-mix(in srgb, var(--gold) 30%, var(--border-norse))'
                  : '0.5px solid var(--border-norse)',
              }}>
              {o.l}
            </button>
          ))}
        </div>

        <div>
          <label className="input-label">Сумма (₽) *</label>
          <input type="number" inputMode="decimal" value={amount}
            onChange={(e) => setAmount(e.target.value)} placeholder="0"
            className="input-field" style={{ fontSize: 20, fontWeight: 700 }} />
        </div>

        <div>
          <label className="input-label">Причина *</label>
          <input type="text" value={reason} onChange={(e) => setReason(e.target.value)}
            placeholder="Сдача выручки / выдача под отчёт / ошибка"
            className="input-field" />
        </div>

        <div>
          <label className="input-label">Кто принёс / забрал</label>
          <input type="text" value={counterparty} onChange={(e) => setCounterparty(e.target.value)}
            placeholder="ФИО (необязательно)"
            className="input-field" />
        </div>

        <div className="rounded-xl px-3 py-2" style={{ background: 'var(--bg-surface)', border: '0.5px solid var(--border-norse)' }}>
          <div className="flex items-center justify-between text-[12px]">
            <span style={{ color: 'var(--text-secondary)' }}>В кассе сейчас</span>
            <strong style={{ color: 'var(--text-primary)' }}>{formatMoney(currentBalance)}</strong>
          </div>
          <div className="flex items-center justify-between text-[12px] mt-1">
            <span style={{ color: 'var(--text-secondary)' }}>Станет</span>
            <strong style={{ color: after < 0 ? 'var(--danger-ink)' : 'var(--text-primary)' }}>{formatMoney(after)}</strong>
          </div>
        </div>

        <button type="button" onClick={submit} disabled={!canSubmit}
          className="btn-primary spring-tap mt-1" style={{ opacity: canSubmit ? 1 : 0.5 }}>
          {saving ? 'Сохраняем…' : 'Сохранить'}
        </button>
      </div>
    </BottomSheet>
  );
}
