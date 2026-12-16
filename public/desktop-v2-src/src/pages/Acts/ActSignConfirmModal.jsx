/**
 * Модалка подтверждения подписания акта: сумма + срок оплаты.
 */
import { useEffect, useState } from 'react';
import { useModal } from '@/modals';
import { MCard, MHead, MBody, MFoot, Btn, Field } from '@/modals/parts';
import { DatePicker, MoneyInput } from '@/inputs/Inputs';
import { toast } from '@/modals/Notifications';
import { api } from '@/api/client';

export default function ActSignConfirmModal({ actId, onSigned }) {
  const { close } = useModal();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [ctx, setCtx] = useState(null);
  const [signedDate, setSignedDate] = useState('');
  const [amount, setAmount] = useState('');
  const [dueDate, setDueDate] = useState('');
  const [dueTouched, setDueTouched] = useState(false);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    api('/api/billing/acts/' + actId + '/sign-context')
      .then((d) => {
        if (!alive) return;
        setCtx(d);
        setSignedDate(d.suggested?.signed_date || '');
        setAmount(d.suggested?.expected_amount ?? '');
        setDueDate(d.suggested?.expected_payment_date || '');
      })
      .catch((e) => {
        toast.error(e?.message || String(e));
        close();
      })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [actId, close]);

  const recalcDue = (signed) => {
    if (dueTouched || !ctx?.delay) return;
    const days = Number(ctx.delay.days) || 30;
    if (!signed) return;
    const [y, m, d] = signed.split('-').map(Number);
    const dt = new Date(y, m - 1, d);
    if (ctx.delay.dayType === 'work') {
      let left = days;
      while (left > 0) {
        dt.setDate(dt.getDate() + 1);
        const wd = dt.getDay();
        if (wd !== 0 && wd !== 6) left -= 1;
      }
    } else {
      dt.setDate(dt.getDate() + days);
    }
    const iso = dt.getFullYear() + '-' + String(dt.getMonth() + 1).padStart(2, '0') + '-' + String(dt.getDate()).padStart(2, '0');
    setDueDate(iso);
  };

  const save = async () => {
    setSaving(true);
    try {
      await api('/api/billing/acts/' + actId + '/confirm-sign', {
        method: 'POST',
        body: {
          signed_date: signedDate,
          expected_amount: Number(amount),
          expected_payment_date: dueDate
        }
      });
      toast.success('Акт подписан, срок оплаты зафиксирован');
      onSigned?.();
      close();
    } catch (e) {
      toast.error(e?.message || String(e));
    } finally {
      setSaving(false);
    }
  };

  const act = ctx?.act;

  return (
    <MCard>
      <MHead icon="✍" title="Акт подписан" subtitle={act ? `№ ${act.act_number || act.id}` : ''} onClose={close} accent="ok" />
      <MBody>
        {loading ? <p className="c-t2">Загрузка…</p> : (
          <>
            <p className="c-t2" style={{ marginBottom: 12 }}>
              {act?.customer_name || ''}
              {ctx?.delay?.label ? ` · ${ctx.delay.label}` : ''}
            </p>
            <div className="grid-2 gap-10">
              <Field label="Дата подписания">
                <DatePicker
                  value={signedDate}
                  onChange={(v) => {
                    setSignedDate(v || '');
                    recalcDue(v || '');
                  }}
                />
              </Field>
              <Field label="Срок оплаты">
                <DatePicker
                  value={dueDate}
                  onChange={(v) => {
                    setDueTouched(true);
                    setDueDate(v || '');
                  }}
                />
              </Field>
            </div>
            <Field label="Сумма к ожиданию">
              <MoneyInput value={amount} onChange={setAmount} />
            </Field>
          </>
        )}
      </MBody>
      <MFoot align="end">
        <Btn onClick={close}>Отмена</Btn>
        <Btn variant="primary" disabled={loading || saving} onClick={save}>Подтвердить</Btn>
      </MFoot>
    </MCard>
  );
}
