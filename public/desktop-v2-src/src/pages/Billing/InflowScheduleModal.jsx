/**
 * Модалка графика поступлений (паритет vanilla AsgardBillingInflow).
 */
import { useEffect, useMemo, useState } from 'react';
import { useModal } from '@/modals';
import { MCard, MHead, MBody, MFoot, Btn } from '@/modals/parts';
import { toast } from '@/modals/Notifications';
import { api } from '@/api/client';
import { fmtMoney } from './api';
import ActSignConfirmModal from '../Acts/ActSignConfirmModal';

const DOW = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];
const MON = ['янв', 'фев', 'мар', 'апр', 'май', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];

function addDaysISO(iso, days) {
  const [y, m, d] = String(iso).split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  dt.setDate(dt.getDate() + days);
  return dt.getFullYear() + '-' + String(dt.getMonth() + 1).padStart(2, '0') + '-' + String(dt.getDate()).padStart(2, '0');
}

function todayISO() {
  const n = new Date();
  return n.getFullYear() + '-' + String(n.getMonth() + 1).padStart(2, '0') + '-' + String(n.getDate()).padStart(2, '0');
}

function buildDays(from, to) {
  const out = [];
  let cur = from;
  let guard = 0;
  while (cur <= to && guard < 400) {
    out.push(cur);
    cur = addDaysISO(cur, 1);
    guard += 1;
  }
  return out;
}

function moneyShort(n) {
  const x = Number(n) || 0;
  if (Math.abs(x) >= 1e6) return (x / 1e6).toFixed(1).replace('.0', '') + ' млн';
  if (Math.abs(x) >= 1e3) return Math.round(x / 1e3) + ' тыс';
  return Math.round(x).toLocaleString('ru-RU');
}

export default function InflowScheduleModal() {
  const { close, open } = useModal();
  const today = todayISO();
  const [from, setFrom] = useState(addDaysISO(today, -7));
  const [to, setTo] = useState(addDaysISO(today, 37));
  const [status, setStatus] = useState('');
  const [q, setQ] = useState('');
  const [paid, setPaid] = useState(false);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);

  const load = async () => {
    setLoading(true);
    try {
      const qs = new URLSearchParams({
        from, to, paid: paid ? '1' : '0', status: status || '', q: q || ''
      });
      const d = await api('/api/billing/inflow-schedule?' + qs.toString());
      setData(d);
    } catch (e) {
      toast.error(e?.message || String(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { load(); }, [from, to, status, paid]); // eslint-disable-line react-hooks/exhaustive-deps

  const days = useMemo(() => buildDays(from, to), [from, to]);
  const items = data?.items || [];
  const kpi = data?.kpi || {};

  const onPeriod = (val) => {
    const t = todayISO();
    if (val === '2w') { setFrom(addDaysISO(t, -3)); setTo(addDaysISO(t, 14)); }
    else if (val === '2m') { setFrom(addDaysISO(t, -7)); setTo(addDaysISO(t, 60)); }
    else if (val === 'q') { setFrom(addDaysISO(t, -14)); setTo(addDaysISO(t, 90)); }
    else { setFrom(addDaysISO(t, -7)); setTo(addDaysISO(t, 37)); }
  };

  const confirmPay = async (it) => {
    const kind = it.kind === 'advance' ? 'advance' : 'act';
    const id = kind === 'advance' ? it.invoice_id : it.act_id;
    try {
      await api('/api/billing/inflow/' + kind + '/' + id + '/confirm-pay', {
        method: 'POST',
        body: { amount: it.amount_open, payment_date: todayISO() }
      });
      toast.success('Поступление зафиксировано');
      load();
    } catch (e) {
      toast.error(e?.message || String(e));
    }
  };

  return (
    <MCard className="inflow-modal-wide">
      <MHead icon="📊" title="График поступлений" subtitle="кто нам должен и когда" onClose={close} />
      <MBody>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 12 }}>
          <div className="inflow-kpi-item is-overdue" style={{ padding: 8, border: '1px solid var(--brd)', borderRadius: 8 }}>
            <div className="k">Просрочено</div>
            <div className="v">{fmtMoney(kpi.overdue || 0)}</div>
          </div>
          <div style={{ padding: 8, border: '1px solid var(--brd)', borderRadius: 8 }}>
            <div className="k">Неделя</div>
            <div className="v">{fmtMoney(kpi.this_week || 0)}</div>
          </div>
          <div style={{ padding: 8, border: '1px solid var(--brd)', borderRadius: 8 }}>
            <div className="k">Месяц</div>
            <div className="v">{fmtMoney(kpi.this_month || 0)}</div>
          </div>
          <div style={{ padding: 8, border: '1px solid var(--brd)', borderRadius: 8 }}>
            <div className="k">Предв.</div>
            <div className="v">{fmtMoney(kpi.preliminary || 0)}</div>
          </div>
        </div>

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 12 }}>
          <select className="inp" defaultValue="1m" onChange={(e) => onPeriod(e.target.value)}>
            <option value="2w">2 недели</option>
            <option value="1m">Месяц + неделя</option>
            <option value="2m">2 месяца</option>
            <option value="q">Квартал</option>
          </select>
          <select className="inp" value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="">Все открытые</option>
            <option value="overdue">Просрочка</option>
            <option value="awaiting_sign">Ждут подписи</option>
            <option value="awaiting_pay">Ждём оплату</option>
            <option value="advance">Авансы</option>
            <option value="prelim">Предварительные</option>
          </select>
          <input className="inp" placeholder="Контрагент…" value={q} onChange={(e) => setQ(e.target.value)} onBlur={load} />
          <label style={{ display: 'inline-flex', gap: 6, alignItems: 'center', fontSize: 13 }}>
            <input type="checkbox" checked={paid} onChange={(e) => setPaid(e.target.checked)} /> оплаченные
          </label>
          <Btn variant="ghost" onClick={load}>Обновить</Btn>
        </div>

        {loading ? <p className="c-t2">Загрузка…</p> : (
          <div style={{ overflow: 'auto', maxHeight: '58vh', border: '1px solid var(--brd)', borderRadius: 12 }}>
            <div style={{
              display: 'grid',
              gridTemplateColumns: `240px repeat(${days.length}, 56px)`,
              position: 'sticky', top: 0, background: 'var(--bg3, var(--bg2))', zIndex: 2
            }}>
              <div style={{ padding: 8, fontSize: 12, color: 'var(--t2)' }}>Контрагент / документ</div>
              {days.map((d) => {
                const dt = new Date(d + 'T00:00:00');
                const isToday = d === (data?.today || today);
                return (
                  <div key={d} style={{
                    textAlign: 'center', padding: 6, fontSize: 11,
                    background: isToday ? 'color-mix(in srgb, var(--gold) 18%, transparent)' : undefined
                  }}>
                    <div>{DOW[dt.getDay()]}</div>
                    <div style={{ fontWeight: 700 }}>{dt.getDate()}</div>
                    <div>{MON[dt.getMonth()]}</div>
                  </div>
                );
              })}
            </div>
            {!items.length && <div style={{ padding: 24, textAlign: 'center', color: 'var(--t2)' }}>Нет поступлений в периоде</div>}
            {items.map((it) => (
              <div
                key={`${it.kind}-${it.id}`}
                style={{
                  display: 'grid',
                  gridTemplateColumns: `240px repeat(${days.length}, 56px)`,
                  borderTop: '1px solid var(--brd)',
                  minHeight: 48
                }}
              >
                <div style={{ padding: '6px 8px', position: 'sticky', left: 0, background: 'var(--bg2)' }}>
                  <div style={{ fontWeight: 600, fontSize: 12 }}>{it.counterparty || '—'}</div>
                  <div style={{ fontSize: 11, color: 'var(--t2)' }}>
                    {it.kind === 'advance' ? 'аванс' : 'акт'} · {it.title}
                    {it.due_is_preliminary ? ' · предв.' : ''}
                  </div>
                  <div style={{ fontSize: 12, fontWeight: 700 }}>{fmtMoney(it.amount_open)}</div>
                  <div style={{ display: 'flex', gap: 4, marginTop: 4 }}>
                    {it.status_ui === 'awaiting_sign' && it.kind === 'act' && (
                      <Btn variant="ghost" onClick={() => open(<ActSignConfirmModal actId={it.act_id} onSigned={load} />)}>
                        Подписать
                      </Btn>
                    )}
                    {it.status_ui !== 'paid' && (
                      <Btn variant="ghost" onClick={() => confirmPay(it)}>Оплата</Btn>
                    )}
                  </div>
                </div>
                {days.map((d) => {
                  const isToday = d === (data?.today || today);
                  const isDue = it.due_date_effective === d;
                  return (
                    <div key={d} style={{
                      display: 'flex', alignItems: 'center', justifyContent: 'center',
                      background: isToday ? 'color-mix(in srgb, var(--gold) 12%, transparent)' : undefined
                    }}>
                      {isDue && (
                        <span style={{
                          fontSize: 11, fontWeight: 700, padding: '2px 4px', borderRadius: 6,
                          background: it.status_ui === 'overdue'
                            ? 'color-mix(in srgb, var(--err) 25%, transparent)'
                            : it.due_is_preliminary
                              ? 'color-mix(in srgb, var(--amber) 25%, transparent)'
                              : 'color-mix(in srgb, var(--ok) 25%, transparent)'
                        }}>
                          {moneyShort(it.amount_open)}
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        )}
      </MBody>
      <MFoot align="end"><Btn onClick={close}>Закрыть</Btn></MFoot>
    </MCard>
  );
}
