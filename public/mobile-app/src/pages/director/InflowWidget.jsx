/**
 * Виджет «Поступления» на пульсе директора: KPI + ближайшее + переход в ленту.
 */
import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ChevronRight } from 'lucide-react';
import { api } from '@/api/client';
import { formatMoneyShort } from '@/lib/utils';
import { useHaptic } from '@/hooks/useHaptic';
import './InflowWidget.css';

function fmtDateShort(iso) {
  if (!iso) return '—';
  const [y, m, d] = String(iso).split('-');
  if (!d) return iso;
  return `${d}.${m}`;
}

export default function InflowWidget() {
  const nav = useNavigate();
  const haptic = useHaptic();
  const [data, setData] = useState(null);
  const [err, setErr] = useState('');

  useEffect(() => {
    let alive = true;
    api.get('/billing/inflow-schedule?paid=0')
      .then((d) => { if (alive) setData(d); })
      .catch((e) => { if (alive) setErr(e?.message || 'нет данных'); });
    return () => { alive = false; };
  }, []);

  const open = () => {
    haptic.light();
    nav('/director-inflow');
  };

  if (err && !data) {
    return (
      <section className="inflow-w" data-reveal>
        <button type="button" className="inflow-w-head spring-tap" onClick={open}>
          <span className="jp2-sec-cap">Поступления</span>
          <span className="inflow-w-err">{err}</span>
          <ChevronRight size={16} />
        </button>
      </section>
    );
  }

  if (!data) {
    return (
      <section className="inflow-w" data-reveal>
        <div className="jp2-sec-cap">Поступления</div>
        <div className="inflow-w-skel" />
      </section>
    );
  }

  const kpi = data.kpi || {};
  const nearest = data.nearest;

  return (
    <section className="inflow-w" data-reveal>
      <button type="button" className="inflow-w-head spring-tap" onClick={open}>
        <span className="jp2-sec-cap">Поступления</span>
        <span className="jp2-sec-link">График</span>
        <ChevronRight size={16} className="jp2-contour-chev" />
      </button>

      <div className="inflow-w-kpis">
        <button type="button" className="inflow-w-kpi is-overdue spring-tap" onClick={open}>
          <span className="k">Просрочено</span>
          <span className="v">{formatMoneyShort(kpi.overdue || 0)}</span>
        </button>
        <button type="button" className="inflow-w-kpi spring-tap" onClick={open}>
          <span className="k">Неделя</span>
          <span className="v">{formatMoneyShort(kpi.this_week || 0)}</span>
        </button>
        <button type="button" className="inflow-w-kpi spring-tap" onClick={open}>
          <span className="k">Месяц</span>
          <span className="v">{formatMoneyShort(kpi.this_month || 0)}</span>
        </button>
      </div>

      {nearest ? (
        <button type="button" className="inflow-w-next spring-tap" onClick={open}>
          <span className="inflow-w-next-cap">Ближайшее</span>
          <span className="inflow-w-next-who">{nearest.counterparty || nearest.title}</span>
          <span className="inflow-w-next-meta">
            {formatMoneyShort(nearest.amount_open || 0)}
            {' · '}
            {nearest.due_is_preliminary ? 'предв. ' : ''}
            {fmtDateShort(nearest.due_date_effective)}
          </span>
        </button>
      ) : (
        <div className="inflow-w-empty">Открытых поступлений нет</div>
      )}
    </section>
  );
}
