/**
 * Полный экран графика поступлений для директора:
 * свайп недель → полоска 7 дней → карточки выбранного дня.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { api } from '@/api/client';
import { formatMoneyShort } from '@/lib/utils';
import { useHaptic } from '@/hooks/useHaptic';
import './InflowSchedule.css';

const DOW = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];

function iso(d) {
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

function startOfWeek(d) {
  const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const wd = x.getDay();
  const diff = wd === 0 ? -6 : 1 - wd;
  x.setDate(x.getDate() + diff);
  return x;
}

function addDays(d, n) {
  const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  x.setDate(x.getDate() + n);
  return x;
}

function statusLabel(it) {
  if (it.due_is_preliminary) return 'предв.';
  const map = {
    overdue: 'просроч.',
    awaiting_sign: 'подпись',
    awaiting_pay: 'ждём',
    partial: 'частично',
    paid: 'оплачено'
  };
  return map[it.status_ui] || '';
}

export default function InflowSchedule() {
  const nav = useNavigate();
  const haptic = useHaptic();
  const today = useMemo(() => {
    const n = new Date();
    return new Date(n.getFullYear(), n.getMonth(), n.getDate());
  }, []);
  const [weekStart, setWeekStart] = useState(() => startOfWeek(today));
  const [selected, setSelected] = useState(() => iso(today));
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [paying, setPaying] = useState(null);

  const weekDays = useMemo(() => {
    return Array.from({ length: 7 }, (_, i) => {
      const d = addDays(weekStart, i);
      return { date: d, iso: iso(d) };
    });
  }, [weekStart]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const from = iso(addDays(weekStart, -7));
      const to = iso(addDays(weekStart, 20));
      const d = await api.get(`/billing/inflow-schedule?from=${from}&to=${to}&paid=0`);
      setData(d);
    } catch (e) {
      setData({ items: [], kpi: {}, error: e?.message || 'ошибка' });
    } finally {
      setLoading(false);
    }
  }, [weekStart]);

  useEffect(() => { load(); }, [load]);

  const byDay = useMemo(() => {
    const map = {};
    (data?.items || []).forEach((it) => {
      const d = it.due_date_effective || '_none';
      if (!map[d]) map[d] = { total: 0, items: [] };
      map[d].items.push(it);
      map[d].total += Number(it.amount_open) || 0;
    });
    return map;
  }, [data]);

  const dayItems = byDay[selected]?.items || [];
  const kpi = data?.kpi || {};

  const shiftWeek = (dir) => {
    haptic.light();
    const next = addDays(weekStart, dir * 7);
    setWeekStart(next);
    setSelected(iso(next));
  };

  const confirmPay = async (it) => {
    const kind = it.kind === 'advance' ? 'advance' : 'act';
    const id = kind === 'advance' ? it.invoice_id : it.act_id;
    const amount = Number(it.amount_open) || 0;
    if (!(amount > 0)) return;
    if (!window.confirm(`Зафиксировать поступление ${formatMoneyShort(amount)}?`)) return;
    setPaying(id);
    try {
      await api.post(`/billing/inflow/${kind}/${id}/confirm-pay`, {
        amount,
        payment_date: iso(today)
      });
      haptic.success?.();
      await load();
    } catch (e) {
      window.alert(e?.message || String(e));
    } finally {
      setPaying(null);
    }
  };

  return (
    <div className="inflow-page">
      <header className="inflow-page-head">
        <button type="button" className="inflow-back spring-tap" onClick={() => nav(-1)}>
          <ChevronLeft size={20} />
        </button>
        <div>
          <div className="inflow-page-title">Поступления</div>
          <div className="inflow-page-sub">кто нам должен и когда</div>
        </div>
      </header>

      <div className="inflow-page-kpi">
        <div className="is-overdue">
          <span className="k">Просрочено</span>
          <span className="v">{formatMoneyShort(kpi.overdue || 0)}</span>
        </div>
        <div>
          <span className="k">Неделя</span>
          <span className="v">{formatMoneyShort(kpi.this_week || 0)}</span>
        </div>
        <div>
          <span className="k">Месяц</span>
          <span className="v">{formatMoneyShort(kpi.this_month || 0)}</span>
        </div>
      </div>

      <div className="inflow-week-nav">
        <button type="button" className="spring-tap" onClick={() => shiftWeek(-1)} aria-label="Пред. неделя">
          <ChevronLeft size={18} />
        </button>
        <span>
          {weekDays[0].date.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' })}
          {' — '}
          {weekDays[6].date.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' })}
        </span>
        <button type="button" className="spring-tap" onClick={() => shiftWeek(1)} aria-label="След. неделя">
          <ChevronRight size={18} />
        </button>
      </div>

      <div className="inflow-days">
        {weekDays.map((d) => {
          const sum = byDay[d.iso]?.total || 0;
          const isToday = d.iso === iso(today);
          const isSel = d.iso === selected;
          return (
            <button
              key={d.iso}
              type="button"
              className={`inflow-day spring-tap${isToday ? ' is-today' : ''}${isSel ? ' is-sel' : ''}`}
              onClick={() => { haptic.light(); setSelected(d.iso); }}
            >
              <span className="dow">{DOW[d.date.getDay()]}</span>
              <span className="num">{d.date.getDate()}</span>
              <span className="sum">{sum > 0 ? formatMoneyShort(sum) : '·'}</span>
            </button>
          );
        })}
      </div>

      <div className="inflow-list">
        {loading && <div className="inflow-empty">Загрузка…</div>}
        {!loading && data?.error && <div className="inflow-empty is-err">{data.error}</div>}
        {!loading && !dayItems.length && (
          <div className="inflow-empty">На этот день поступлений нет</div>
        )}
        {dayItems.map((it) => (
          <div
            key={`${it.kind}-${it.id}`}
            className={`inflow-card is-${it.status_ui}${it.due_is_preliminary ? ' is-prelim' : ''}`}
          >
            <div className="inflow-card-top">
              <span className="tag">{it.kind === 'advance' ? 'аванс' : 'акт'}</span>
              <span className="tag">{statusLabel(it)}</span>
            </div>
            <div className="who">{it.counterparty || '—'}</div>
            <div className="what">{it.title}</div>
            {it.work_title ? <div className="work">{it.work_title}</div> : null}
            <div className="foot">
              <span className="amt">{formatMoneyShort(it.amount_open || 0)}</span>
              {it.status_ui !== 'paid' && (
                <button
                  type="button"
                  className="inflow-pay spring-tap"
                  disabled={paying === (it.kind === 'advance' ? it.invoice_id : it.act_id)}
                  onClick={() => confirmPay(it)}
                >
                  Деньги пришли
                </button>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
