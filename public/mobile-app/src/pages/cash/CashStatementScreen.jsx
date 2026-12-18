import { useState, useEffect, useCallback, useMemo } from 'react';
import { api } from '@/api/client';
import { BottomSheet } from '@/components/shared/BottomSheet';
import { formatMoney } from '@/lib/utils';
import { useHaptic } from '@/hooks/useHaptic';
import { SkeletonList } from '@/components/shared/SkeletonKit';
import { PrintButton } from '@/components/shared/PrintButton';

/**
 * CashStatementScreen — выписка (D-457).
 *
 * Один экран на два слоя, как и в десктопе:
 *   cashbox  — главная касса компании (сейф)
 *   holders  — все подотчёты (куда деньги ушли после выдачи)
 *   personal — своя выписка (для мобильного «Моя касса»)
 *
 * Слои не смешиваются: выдача уменьшает сейф и одновременно увеличивает
 * подотчёт. Один общий список дал бы двойной счёт одной суммы.
 */

const MOVEMENT_LABELS = {
  cash_request:   'Аванс из кассы',
  cash_expense:   'Расход по подотчёту',
  worker_payment: 'Выплата рабочему',
  work_expense:   'Расход по объекту',
  holder_adjust:  'Корректировка',
  cash_return:    'Возврат в кассу',
  handover:       'Передача от СЗ',
};

const ROLE_LABELS = {
  PM: 'РП', HEAD_PM: 'Рук. РП', HEAD_TO: 'Рук. ТО', TO: 'ТО',
  OFFICE_MANAGER: 'Офис-менеджер', BUH: 'Бухгалтерия',
  DIRECTOR_GEN: 'Ген. дир.', DIRECTOR_COMM: 'Комм. дир.', DIRECTOR_DEV: 'Директор', ADMIN: 'Админ',
};

const ROLE_CHIPS = [
  { code: 'PM', label: 'РП' },
  { code: 'HEAD_TO', label: 'ТО' },
  { code: 'TO', label: 'ТО (линейный)' },
  { code: 'OFFICE_MANAGER', label: 'Офис' },
];

const CASH_TYPE_CHIPS = [
  { code: 'all', label: 'Все' },
  { code: 'income', label: 'Пополнения' },
  { code: 'expense', label: 'Списания' },
  { code: 'issue', label: 'Выдачи' },
  { code: 'return', label: 'Возвраты' },
];

function fmtDate(v) {
  if (!v) return '—';
  const m = String(v).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[3]}.${m[2]}`;
  return String(v);
}

function defaultPeriod() {
  const t = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const f = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  return { from: f(new Date(t.getFullYear(), t.getMonth(), 1)), to: f(t) };
}

export default function CashStatementScreen({
  open, onClose, layer = 'personal', userId = null,
}) {
  const haptic = useHaptic();
  const dp = useMemo(defaultPeriod, []);
  const [from, setFrom] = useState(dp.from);
  const [to, setTo] = useState(dp.to);
  const [view, setView] = useState('short');
  const [roleFilter, setRoleFilter] = useState('');
  const [cashType, setCashType] = useState('all');
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [detail, setDetail] = useState(null);
  const [xlsxBusy, setXlsxBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const q = new URLSearchParams({ from, to, view });
      let path;
      if (layer === 'cashbox') {
        path = '/cash/balance/statement';
        if (cashType !== 'all') q.set('type', cashType);
      } else if (layer === 'holders') {
        path = '/cash/company-statement';
        if (roleFilter) q.set('roles', roleFilter);
      } else {
        path = '/cash/statement';
        if (userId) q.set('pm_id', String(userId));
      }
      const res = await api.get(`${path}?${q.toString()}`);
      setData(res);
    } catch (e) {
      setError(e.body?.error || e.message || 'не удалось загрузить');
      setData(null);
    } finally {
      setLoading(false);
    }
  }, [from, to, view, layer, roleFilter, cashType, userId]);

  useEffect(() => { if (open) load(); }, [open, load]);

  const openDetail = async (kind, id) => {
    if (!kind || !id) return;
    haptic.light();
    try {
      const res = await api.get(`/cash/movement/${kind}/${id}`);
      setDetail(res);
    } catch {
      /* карточка недоступна — не ломаем экран */
    }
  };

  // D-457: Excel — паритет с vanilla cash_admin (оба слоя + личная выписка)
  const downloadXlsx = async () => {
    if (xlsxBusy) return;
    haptic.medium();
    setXlsxBusy(true);
    try {
      const q = new URLSearchParams({ from, to, view, format: 'xlsx' });
      let path;
      let filePrefix;
      if (layer === 'cashbox') {
        path = '/api/cash/balance/statement';
        if (cashType !== 'all') q.set('type', cashType);
        filePrefix = 'Выписка_касса_';
      } else if (layer === 'holders') {
        path = '/api/cash/company-statement';
        if (roleFilter) q.set('roles', roleFilter);
        filePrefix = 'Выписка_подотчеты_';
      } else {
        path = '/api/cash/statement';
        if (userId) q.set('pm_id', String(userId));
        filePrefix = 'Выписка_моя_';
      }
      const token = api.getToken();
      const resp = await fetch(`${path}?${q.toString()}`, {
        headers: { ...(token && { Authorization: `Bearer ${token}` }) },
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const blob = await resp.blob();
      const objUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = objUrl;
      a.download = `${filePrefix}${from}_${to}.xlsx`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(objUrl), 1000);
    } catch (e) {
      window.alert('Не удалось скачать Excel: ' + (e.message || 'ошибка'));
    } finally {
      setXlsxBusy(false);
    }
  };

  const summary = data?.summary || {};
  const ops = data?.operations || [];
  const isCashbox = layer === 'cashbox';

  return (
    <BottomSheet open={open} onClose={onClose}
      title={isCashbox ? 'Касса компании' : layer === 'holders' ? 'Подотчёты' : 'Моя выписка'}
      maxHeight="94vh">
      <div className="flex flex-col gap-2 pb-4">
        {/* Период */}
        <div className="flex items-center gap-2">
          <input type="date" value={from} onChange={(e) => setFrom(e.target.value)}
            className="input-field flex-1" style={{ fontSize: 12 }} />
          <span style={{ color: 'var(--text-tertiary)', fontSize: 12 }}>—</span>
          <input type="date" value={to} onChange={(e) => setTo(e.target.value)}
            className="input-field flex-1" style={{ fontSize: 12 }} />
        </div>

        {/* Кратко / полно + Excel */}
        <div className="flex gap-1.5">
          {[{ v: 'short', l: 'Кратко' }, { v: 'full', l: 'Полно' }].map((o) => (
            <button key={o.v} type="button"
              onClick={() => { haptic.light(); setView(o.v); }}
              className="flex-1 spring-tap"
              style={{
                padding: '7px 8px', borderRadius: 10, fontSize: 12, fontWeight: 600,
                background: view === o.v ? 'color-mix(in srgb, var(--gold) 15%, transparent)' : 'var(--bg-surface)',
                color: view === o.v ? 'var(--gold)' : 'var(--text-secondary)',
                border: view === o.v
                  ? '0.5px solid color-mix(in srgb, var(--gold) 30%, var(--border-norse))'
                  : '0.5px solid var(--border-norse)',
              }}>
              {o.l}
            </button>
          ))}
          <button type="button" onClick={downloadXlsx} disabled={xlsxBusy}
            className="spring-tap shrink-0"
            aria-label="Скачать Excel"
            style={{
              padding: '7px 12px', borderRadius: 10, fontSize: 12, fontWeight: 700,
              background: 'color-mix(in srgb, var(--gold) 12%, var(--bg-surface))',
              color: 'var(--gold)',
              border: '0.5px solid color-mix(in srgb, var(--gold) 35%, var(--border-norse))',
              opacity: xlsxBusy ? 0.6 : 1,
            }}>
            {xlsxBusy ? '…' : '📥 Excel'}
          </button>
          <PrintButton
            variant="icon"
            label="Распечатать выписку"
            url={(() => {
              const q = new URLSearchParams({ from, to, view, format: 'xlsx' });
              if (layer === 'cashbox') {
                if (cashType !== 'all') q.set('type', cashType);
                return `/api/cash/balance/statement?${q.toString()}`;
              }
              if (layer === 'holders') {
                if (roleFilter) q.set('roles', roleFilter);
                return `/api/cash/company-statement?${q.toString()}`;
              }
              if (userId) q.set('pm_id', String(userId));
              return `/api/cash/statement?${q.toString()}`;
            })()}
            fileName={`Выписка_${layer}_${from}_${to}.xlsx`}
            title={`Выписка ${from} — ${to}`}
            style={{
              width: 40, height: 34, borderRadius: 10,
              background: 'color-mix(in srgb, var(--gold) 12%, var(--bg-surface))',
              color: 'var(--gold)',
              border: '0.5px solid color-mix(in srgb, var(--gold) 35%, var(--border-norse))',
            }}
          />
        </div>

        {/* Фильтры слоя */}
        {isCashbox && (
          <div className="flex gap-1.5 overflow-x-auto no-scrollbar">
            {CASH_TYPE_CHIPS.map((c) => (
              <button key={c.code} type="button"
                onClick={() => { haptic.light(); setCashType(c.code); }}
                className="shrink-0 px-3 py-1.5 rounded-full text-[11px] font-semibold spring-tap"
                style={{
                  background: cashType === c.code ? 'color-mix(in srgb, var(--blue) 15%, var(--bg-surface))' : 'transparent',
                  color: cashType === c.code ? 'var(--blue)' : 'var(--text-tertiary)',
                  border: cashType === c.code
                    ? '0.5px solid color-mix(in srgb, var(--blue) 35%, var(--border-light))'
                    : '0.5px solid transparent',
                }}>
                {c.label}
              </button>
            ))}
          </div>
        )}

        {layer === 'holders' && (
          <div className="flex gap-1.5 overflow-x-auto no-scrollbar">
            {ROLE_CHIPS.map((r) => (
              <button key={r.code} type="button"
                onClick={() => {
                  haptic.light();
                  setRoleFilter(roleFilter === r.code ? '' : r.code);
                }}
                className="shrink-0 px-3 py-1.5 rounded-full text-[11px] font-semibold spring-tap"
                style={{
                  background: roleFilter === r.code ? 'color-mix(in srgb, var(--blue) 15%, var(--bg-surface))' : 'transparent',
                  color: roleFilter === r.code ? 'var(--blue)' : 'var(--text-tertiary)',
                  border: roleFilter === r.code
                    ? '0.5px solid color-mix(in srgb, var(--blue) 35%, var(--border-light))'
                    : '0.5px solid transparent',
                }}>
                {r.label}
              </button>
            ))}
          </div>
        )}

        {/* Сводка */}
        {data && (
          <div className="rounded-xl px-3 py-2.5"
            style={{ background: 'var(--bg-surface)', border: '0.5px solid var(--border-norse)' }}>
            {isCashbox ? (
              <>
                <Row label="Остаток на начало" value={formatMoney(summary.opening_balance)} />
                <Row label="Приход" value={`+${formatMoney(summary.total_in)}`} color="var(--green)" />
                <Row label="Расход" value={`−${formatMoney(summary.total_out)}`} color="var(--danger-ink)" />
                <Row label="В кассе сейчас" value={formatMoney(summary.current_balance)} bold />
              </>
            ) : (
              <>
                <Row label="Движений" value={String(summary.operations_count || ops.length)} />
                <Row label="Приход" value={`+${formatMoney(summary.total_in)}`} color="var(--green)" />
                <Row label="Расход" value={`−${formatMoney(summary.total_out)}`} color="var(--danger-ink)" />
                <Row label="Нетто" value={formatMoney(summary.total_net ?? summary.closing_balance)} bold />
              </>
            )}
          </div>
        )}

        {loading && <SkeletonList count={4} />}
        {error && (
          <p className="text-[12px] px-1" style={{ color: 'var(--danger-ink)' }}>⚠ {error}</p>
        )}

        {!loading && !error && ops.length === 0 && (
          <p className="text-center text-[12px] py-8" style={{ color: 'var(--text-tertiary)' }}>
            За период движений нет
          </p>
        )}

        {/* Список */}
        {!loading && ops.map((op, i) => {
          const isIn = op.type === 'income';
          const isInfo = op.type === 'info';
          const kindLabel = isCashbox
            ? (op.change_type === 'cash_issued' ? 'Выдача'
              : op.change_type === 'return' ? 'Возврат'
              : (op.amount >= 0 ? 'Пополнение' : 'Списание'))
            : (MOVEMENT_LABELS[op.source] || op.source);
          const clickable = isCashbox
            ? () => openDetail('cashbox', op.id)
            : () => openDetail(op.source, op.ref_id);

          return (
            <button key={`${op.date}-${op.id || op.ref_id}-${i}`} type="button"
              onClick={clickable}
              className="w-full text-left rounded-xl px-3 py-2.5 spring-tap"
              style={{
                background: 'var(--bg-surface)',
                border: '0.5px solid var(--border-norse)',
                opacity: isInfo ? 0.55 : 1,
              }}>
              <div className="flex items-start justify-between gap-2">
                <div className="flex-1 min-w-0">
                  <p className="text-[13px] font-semibold truncate" style={{ color: 'var(--text-primary)' }}>
                    {isCashbox
                      ? (op.description || kindLabel)
                      : `${op.holder_name || ''} · ${op.description || kindLabel}`}
                  </p>
                  <p className="text-[11px] mt-0.5 truncate" style={{ color: 'var(--text-tertiary)' }}>
                    {fmtDate(op.date)} · {kindLabel}
                    {view === 'full' && op.work_title ? ` · ${op.work_title}` : ''}
                  </p>
                </div>
                <span className="text-[14px] font-bold shrink-0"
                  style={{ color: isInfo ? 'var(--text-tertiary)' : isIn ? 'var(--green)' : 'var(--danger-ink)' }}>
                  {isIn ? '+' : isInfo ? '' : '−'}{formatMoney(Math.abs(op.amount))}
                </span>
              </div>
            </button>
          );
        })}

        {/* Деталь */}
        {detail && (
          <BottomSheet open={!!detail} onClose={() => setDetail(null)} title="Карточка движения" maxHeight="80vh">
            <DetailBody detail={detail} />
          </BottomSheet>
        )}
      </div>
    </BottomSheet>
  );
}

function Row({ label, value, color, bold }) {
  return (
    <div className="flex items-center justify-between text-[12px] py-0.5">
      <span style={{ color: 'var(--text-secondary)' }}>{label}</span>
      <strong style={{ color: color || 'var(--text-primary)', fontWeight: bold ? 800 : 600 }}>{value}</strong>
    </div>
  );
}

function DetailBody({ detail }) {
  const kind = detail.kind;
  const rows = [];
  const push = (l, v) => {
    if (v === null || v === undefined || v === '') return;
    rows.push([l, String(v)]);
  };

  if (kind === 'cashbox') {
    const op = detail.operation || {};
    push('Сумма', formatMoney(op.change_amount));
    push('Остаток после', formatMoney(op.amount));
    push('Назначение', op.description);
    push('Кто принёс/забрал', op.counterparty_name);
    push('Провёл', op.user_name);
    if (op.related_request_id) push('Заявка', `#${op.related_request_id}${op.request_purpose ? ' · ' + op.request_purpose : ''}`);
    push('Сотрудник', op.request_owner_name);
  } else if (kind === 'cash_request') {
    const r = detail.request || {};
    push('Сотрудник', r.user_name);
    push('Сумма заявки', formatMoney(r.amount));
    push('Фактически выдано', formatMoney(r.issued_amount));
    push('Статус', r.status);
    push('Цель', r.purpose);
    push('Работа', r.work_title);
    push('Выдал', r.issued_by_name);
  } else if (kind === 'cash_expense') {
    const e = detail.expense || {};
    push('Сотрудник', e.user_name);
    push('Сумма', formatMoney(e.amount));
    push('Описание', e.description);
    push('Категория', e.category);
    push('Работа', e.work_title);
  } else if (kind === 'worker_payment') {
    const p = detail.payment || {};
    push('Сотрудник', p.employee_fio);
    push('Тип', p.type);
    push('Сумма', formatMoney(p.amount));
    push('Способ', p.payment_method);
    push('Выдал', p.paid_by_name);
    push('Работа', p.work_title);
  } else if (kind === 'work_expense') {
    const e = detail.expense || {};
    push('Сумма', formatMoney(e.amount));
    push('Категория', e.category);
    push('Описание', e.description);
    push('Поставщик', e.supplier);
    push('Работа', e.work_title);
    push('Оплатил', e.paid_by_name);
  } else if (kind === 'holder_adjust') {
    const a = detail.adjustment || {};
    push('Сотрудник', a.user_name);
    push('Роль', ROLE_LABELS[a.user_role] || a.user_role);
    push('Сумма', formatMoney(a.amount));
    push('Причина', a.reason);
    push('Внёс', a.created_by_name);
  } else if (kind === 'cash_return') {
    const r = detail.return || {};
    push('Сотрудник', r.user_name);
    push('Сумма', formatMoney(r.amount));
    push('Заметка', r.note);
    push('Подтвердил', r.confirmed_by_name);
  } else if (kind === 'handover') {
    const h = detail.handover || {};
    push('Самозанятый', h.worker_fio);
    push('Получатель', h.pm_name);
    push('Сумма', formatMoney(h.received_amount));
    push('Статус', h.status);
    push('Работа', h.work_title);
  }

  if (!rows.length) {
    return <p className="text-[12px] py-4 text-center" style={{ color: 'var(--text-tertiary)' }}>Нет данных</p>;
  }

  return (
    <div className="flex flex-col pb-4">
      {rows.map(([l, v]) => (
        <div key={l} className="flex items-baseline justify-between gap-3 py-2"
          style={{ borderBottom: '0.5px dashed var(--border-norse)' }}>
          <span className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>{l}</span>
          <strong className="text-[13px] text-right" style={{ color: 'var(--text-primary)' }}>{v}</strong>
        </div>
      ))}
    </div>
  );
}
