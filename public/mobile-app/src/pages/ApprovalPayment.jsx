import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { toast } from 'sonner';
import { useSearchParams } from 'react-router-dom';
import { useHaptic } from '@/hooks/useHaptic';
import { api } from '@/api/client';
import { useAuthStore } from '@/stores/authStore';
import { PageShell } from '@/components/layout/PageShell';
import { BottomSheet } from '@/components/shared/BottomSheet';
import { EmptyState } from '@/components/shared/EmptyState';
import { SkeletonList } from '@/components/shared/SkeletonKit';
import { PullToRefresh } from '@/components/shared/PullToRefresh';
import { CreditCard, ChevronRight, Check, X } from 'lucide-react';
import { formatMoney } from '@/lib/utils';

/**
 * Очередь оплаты на телефоне.
 * Бухгалтерия: те же фильтры/сорт, что на десктопе (контрагент, инициатор,
 * номер, сначала срочные). Директор: партии + счета на согласование.
 */
const BUH_ROLES = ['BUH', 'ADMIN'];
const DIRECTOR_ROLES = ['ADMIN', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV'];

const STAGE = {
  awaiting_dir: { label: 'У директора', cls: 'c-gold' },
  pending_payment: { label: 'К оплате', cls: 'c-blue' },
  paid: { label: 'Оплачен', cls: 'c-green' },
  rejected: { label: 'Отклонён', cls: 'c-red' },
};

function ymd(v) {
  if (!v) return null;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  const m = String(v).match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : null;
}

function dueText(it) {
  const d = ymd(it.due_date);
  if (d) {
    const ru = d.split('-').reverse().join('.');
    return it.due_label ? `до ${ru} · ${it.due_label}` : `до ${ru}`;
  }
  return it.due_label || 'оплатить сразу';
}

function dueColor(tone) {
  return tone === 'green' ? '#3ECF8E'
    : tone === 'yellow' ? '#F5C045'
      : tone === 'red' ? '#FF6B6B' : 'var(--text-tertiary)';
}

/** Сорт как на десктопе (approval_payment.js renderBuhTable). */
function sortBuhLike(rows, mode) {
  const rank = (it) => {
    if (!ymd(it.due_date)) return 3;
    const t = it.due_tone || 'none';
    if (t === 'red') return 0;
    if (t === 'yellow') return 1;
    return 2;
  };
  const createdAt = (it) => {
    const t = new Date(it.created_at || it.at || it.updated_at || 0).getTime();
    return Number.isFinite(t) ? t : 0;
  };
  return rows.slice().sort((a, b) => {
    const da = ymd(a.due_date) || '9999-99-99';
    const db = ymd(b.due_date) || '9999-99-99';
    if (mode === 'due_desc') return da < db ? 1 : da > db ? -1 : 0;
    if (mode === 'due_asc') return da < db ? -1 : da > db ? 1 : 0;
    const ra = rank(a); const rb = rank(b);
    if (ra !== rb) return ra - rb;
    if (ra === 3) return createdAt(a) - createdAt(b);
    return da < db ? -1 : da > db ? 1 : 0;
  });
}

export default function ApprovalPayment() {
  const haptic = useHaptic();
  const user = useAuthStore((s) => s.user);
  const role = user?.role;
  const isBuh = BUH_ROLES.includes(role);
  const isDirector = DIRECTOR_ROLES.includes(role);
  const [searchParams] = useSearchParams();
  const deepId = Number(searchParams.get('id')) || null;
  const deepOpened = useRef(null);

  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [openBatch, setOpenBatch] = useState(null);
  const [busy, setBusy] = useState(false);

  const [q, setQ] = useState('');
  const [cp, setCp] = useState('');
  const [init, setInit] = useState('');
  const [sort, setSort] = useState('urgent_first');

  /* D-575 (16.12.2026, заказчик): галочка «напоминать о сроке оплаты» и
     почта, куда придут напоминания. Настройка личная — каждый видит свою. */
  const [rem, setRem] = useState(null);
  const [remBusy, setRemBusy] = useState(false);
  const [remEdit, setRemEdit] = useState(false);
  const [remEmail, setRemEmail] = useState('');

  const loadReminder = useCallback(async () => {
    try {
      const r = await api.get('/payment-invoices/reminder-settings');
      setRem(r || null);
      setRemEmail(r?.email || r?.defaultEmail || '');
    } catch { setRem(null); }
  }, []);

  useEffect(() => { loadReminder(); }, [loadReminder]);

  const saveReminder = useCallback(async (next) => {
    if (remBusy) return;
    setRemBusy(true);
    try {
      const payload = {
        enabled: next.enabled === true,
        email: String(next.email ?? remEmail ?? '').trim(),
        cc: Array.isArray(rem?.cc) ? rem.cc : [],
      };
      const r = await api.put('/payment-invoices/reminder-settings', payload);
      setRem((cur) => ({ ...(cur || {}), ...(r || payload) }));
      setRemEmail(payload.email || r?.defaultEmail || '');
      setRemEdit(false);
      haptic.light();
      toast.success(payload.enabled ? 'Напоминания о сроке включены' : 'Напоминания о сроке выключены');
    } catch (e) {
      toast.error(e?.message || 'Не удалось сохранить настройку');
    } finally { setRemBusy(false); }
  }, [rem, remEmail, remBusy, haptic]);

  const fetchData = useCallback(async () => {
    setLoading(true);
    try {
      if (isBuh) {
        // Очередь оплаты — только pending_payment, как десктоп «Счета к оплате».
        const res = await api.get('/payment-invoices?status=pending_payment&limit=100');
        setRows(res?.items || []);
      } else if (isDirector) {
        // 08.12.2026: НЕ my?all=1 — туда попадали awaiting_dir и оплаченные,
        // виджет «К оплате» выглядел рандомным. Директору здесь — только
        // ждущие его решения; согласованные смотреть в director-approvals.
        const res = await api.get('/payment-invoices?status=awaiting_dir&limit=100');
        setRows(res?.items || []);
      } else {
        const res = await api.get('/payment-invoices/my?all=1');
        setRows(res?.items || []);
      }
    } catch {
      setRows([]);
    } finally {
      setLoading(false);
    }
  }, [isBuh, isDirector]);
  useEffect(() => { fetchData(); }, [fetchData]);

  useEffect(() => {
    if (!deepId || loading) return;
    if (deepOpened.current === deepId) return;
    deepOpened.current = deepId;
    const hit = rows.find((r) => Number(r.id) === deepId);
    if (hit) {
      haptic.light();
      setOpenBatch({ id: null, single: hit });
      return;
    }
    (async () => {
      try {
        const one = await api.get(`/payment-invoices/${deepId}`);
        if (one && (one.id || one.payment)) {
          const pay = one.payment || one;
          haptic.light();
          setOpenBatch({ id: null, single: pay });
        }
      } catch { /* нет доступа */ }
    })();
  }, [deepId, loading, rows, haptic]);

  const counterparties = useMemo(() => {
    const s = new Set();
    rows.forEach((r) => { if (r.supplier_name) s.add(String(r.supplier_name)); });
    return [...s].sort((a, b) => a.localeCompare(b, 'ru'));
  }, [rows]);

  const initiators = useMemo(() => {
    const s = new Set();
    rows.forEach((r) => { if (r.initiator_name) s.add(String(r.initiator_name)); });
    return [...s].sort((a, b) => a.localeCompare(b, 'ru'));
  }, [rows]);

  const visible = useMemo(() => {
    let pool = rows;
    if (cp) pool = pool.filter((r) => String(r.supplier_name || '') === cp);
    if (init) pool = pool.filter((r) => String(r.initiator_name || '') === init);
    if (q.trim()) {
      const needle = q.trim().toLowerCase();
      pool = pool.filter((r) => [r.supplier_name, r.invoice_number, r.initiator_name, r.basis_text, r.title]
        .filter(Boolean).some((v) => String(v).toLowerCase().includes(needle)));
    }
    return isBuh ? sortBuhLike(pool, sort) : pool;
  }, [rows, cp, init, q, sort, isBuh]);

  const groups = useMemo(() => {
    if (isBuh) return { batches: [], singles: visible };
    const byBatch = new Map();
    const singles = [];
    for (const r of visible) {
      if (r.batch_id) {
        if (!byBatch.has(r.batch_id)) byBatch.set(r.batch_id, []);
        byBatch.get(r.batch_id).push(r);
      } else singles.push(r);
    }
    return { batches: [...byBatch.entries()], singles };
  }, [visible, isBuh]);

  const openOne = async (batchId) => {
    haptic.light();
    try {
      const d = await api.get('/payment-invoices/batches/' + batchId);
      setOpenBatch({ id: batchId, batch: d.batch, items: d.items || [], summary: d.summary || {} });
    } catch { setOpenBatch(null); }
  };

  const total = visible.reduce((s, r) => s + Number(r.amount || 0), 0);
  const waiting = visible.filter((r) => r.status === 'awaiting_dir').length;
  const urgent = isBuh
    ? visible.filter((r) => ymd(r.due_date) && (r.due_tone === 'red' || r.due_tone === 'yellow')).length
    : 0;

  return (
    <PageShell title={isBuh ? 'Оплаты' : 'Согласование счетов'}>
      <PullToRefresh onRefresh={fetchData}>
        {!loading && (
          <div className="card-hero mb-3" style={{ animation: 'fadeInUp var(--motion-normal) var(--ease-spring) forwards' }}>
            <p className="input-label">{isBuh ? 'К оплате' : 'На согласовании'}</p>
            <p className="text-[24px] font-bold c-primary">{formatMoney(total)}</p>
            <p className="text-[12px] mt-1 c-secondary">
              Счетов: {visible.length}
              {waiting ? ` · ждут решения: ${waiting}` : ''}
              {urgent ? ` · срочных: ${urgent}` : ''}
            </p>
          </div>
        )}

        {/* D-575 (16.12.2026): личные напоминания о сроке оплаты.
            Галочка + адрес почты, куда придёт крон. Настройка каждого
            сотрудника своя — чужую он не видит и не меняет. */}
        {rem && (
          <div
            className="card-glass px-4 py-3 mb-3"
            style={{ animation: 'fadeInUp var(--motion-normal) var(--ease-spring) 40ms both' }}
          >
            <div className="flex items-start gap-3">
              <div className="min-w-0 flex-1">
                <p className="text-[13px] font-semibold c-primary">Напоминать о сроке оплаты</p>
                <p className="text-[11px] c-tertiary mt-0.5" style={{ lineHeight: 1.4 }}>
                  В 17:00 дня оплаты, если счёт не согласован или не оплачен.
                  Счета без срока не напоминаем.
                </p>
              </div>
              <button
                type="button"
                disabled={remBusy}
                onClick={() => saveReminder({ enabled: !rem.enabled })}
                aria-label="Напоминать о сроке оплаты"
                className="spring-tap shrink-0"
                style={{
                  width: 46, height: 28, borderRadius: 999, border: 'none',
                  background: rem.enabled ? 'var(--gold)' : 'var(--bg-elevated)',
                  position: 'relative', transition: 'background 200ms ease',
                  opacity: remBusy ? 0.6 : 1,
                }}
              >
                <span
                  style={{
                    position: 'absolute', top: 3, left: rem.enabled ? 21 : 3,
                    width: 22, height: 22, borderRadius: 999, background: '#fff',
                    boxShadow: '0 1px 3px rgba(0,0,0,.25)',
                    transition: 'left 200ms var(--ease-spring)',
                  }}
                />
              </button>
            </div>

            <div
              className="mt-2 pt-2 flex items-start justify-between gap-2"
              style={{ borderTop: '0.5px solid var(--border-norse)' }}
            >
              {!remEdit ? (
                <>
                  <div className="min-w-0 flex-1">
                    <p className="text-[10.5px] c-tertiary">Письма придут на</p>
                    <p className="text-[12.5px] c-primary truncate">
                      {remEmail || rem.defaultEmail || 'почта не указана'}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => { haptic.light(); setRemEdit(true); }}
                    className="text-[12px] font-semibold spring-tap shrink-0"
                    style={{ color: 'var(--gold)', padding: '4px 6px' }}
                  >
                    Изменить
                  </button>
                </>
              ) : (
                <div className="flex-1">
                  <input
                    type="email"
                    inputMode="email"
                    value={remEmail}
                    onChange={(e) => setRemEmail(e.target.value)}
                    placeholder="name@company.ru"
                    className="w-full rounded-xl px-3 py-2 text-[13px]"
                    style={{ background: 'var(--bg-surface-alt)', color: 'var(--text-primary)', border: '0.5px solid var(--border-norse)', outline: 'none' }}
                  />
                  <div className="flex gap-2 mt-2">
                    <button
                      type="button"
                      disabled={remBusy}
                      onClick={() => saveReminder({ enabled: rem.enabled, email: remEmail })}
                      className="btn-action btn-primary spring-tap"
                      style={{ flex: 1, opacity: remBusy ? 0.6 : 1 }}
                    >
                      Сохранить
                    </button>
                    <button
                      type="button"
                      onClick={() => { setRemEdit(false); setRemEmail(rem.email || rem.defaultEmail || ''); }}
                      className="spring-tap"
                      style={{
                        padding: '9px 12px', borderRadius: 12, fontSize: 12.5, fontWeight: 600,
                        background: 'var(--bg-elevated)', border: '0.5px solid var(--border-norse)',
                        color: 'var(--text-secondary)',
                      }}
                    >
                      Отмена
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        {/* Фильтры бухгалтерии — паритет с десктопом D-552 */}
        {isBuh && !loading && rows.length > 0 && (
          <div className="flex flex-col gap-2 mb-3">
            <input
              type="search"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Номер счёта, контрагент…"
              className="rounded-xl px-3 py-2.5 text-[13px]"
              style={{ background: 'var(--bg-card)', color: 'var(--text-primary)', border: '1px solid var(--border-subtle)' }}
            />
            <div className="flex gap-2">
              <select
                value={cp}
                onChange={(e) => setCp(e.target.value)}
                className="flex-1 rounded-xl px-2.5 py-2 text-[12px]"
                style={{ background: 'var(--bg-card)', color: 'var(--text-primary)', border: '1px solid var(--border-subtle)' }}
              >
                <option value="">Контрагент · все</option>
                {counterparties.map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
              <select
                value={init}
                onChange={(e) => setInit(e.target.value)}
                className="flex-1 rounded-xl px-2.5 py-2 text-[12px]"
                style={{ background: 'var(--bg-card)', color: 'var(--text-primary)', border: '1px solid var(--border-subtle)' }}
              >
                <option value="">Инициатор · все</option>
                {initiators.map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
            </div>
            <select
              value={sort}
              onChange={(e) => setSort(e.target.value)}
              className="rounded-xl px-2.5 py-2 text-[12px]"
              style={{ background: 'var(--bg-card)', color: 'var(--text-primary)', border: '1px solid var(--border-subtle)' }}
            >
              <option value="urgent_first">Сначала срочные</option>
              <option value="due_desc">Срок: от поздних к ранним</option>
              <option value="due_asc">Срок: от ранних к поздним</option>
            </select>
          </div>
        )}

        {loading ? <SkeletonList count={4} /> : visible.length === 0 ? (          <EmptyState icon={CreditCard} iconColor="var(--green)" iconBg="rgba(48,209,88,0.1)"
            title={isBuh ? (rows.length ? 'Ничего по фильтру' : 'Нет платежей') : 'Нет счетов на согласовании'}
            description={isBuh ? (rows.length ? 'Сбросьте фильтр' : 'Очередь оплат пуста') : 'Новые счета появятся здесь'} />
        ) : (
          <div className="flex flex-col gap-2 pb-4">
            {groups.batches.map(([bid, items], bi) => {
              const sum = items.reduce((s, x) => s + Number(x.amount || 0), 0);
              const pend = items.filter((x) => x.status === 'awaiting_dir').length;
              return (
                <button key={'b' + bid}
                  onClick={() => openOne(bid)}
                  className="w-full text-left card-glass px-4 py-3 spring-tap"
                  style={{ animation: `fadeInUp var(--motion-normal) var(--ease-spring) ${bi * 40}ms both` }}>
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 mb-0.5">
                        <span className="status-badge c-gold" style={{ background: 'color-mix(in srgb, var(--gold) 15%, transparent)' }}>
                          Партия №{bid}
                        </span>
                        <span className="text-[10px] c-tertiary">{items.length} {items.length === 1 ? 'счёт' : 'счетов'}</span>
                      </div>
                      <p className="text-[14px] font-semibold c-primary">{formatMoney(sum)}</p>
                      <p className="text-[11px] c-tertiary mt-0.5">
                        {items[0]?.supplier_name || '—'}{items.length > 1 ? ` +${items.length - 1}` : ''}
                        {pend ? ` · ждут: ${pend}` : ''}
                      </p>
                    </div>
                    <ChevronRight size={16} className="c-tertiary" style={{ flexShrink: 0, marginTop: 2 }} />
                  </div>
                </button>
              );
            })}
            {groups.singles.map((item, i) => {
              const st = STAGE[item.status] || { label: item.status, cls: 'c-tertiary' };
              const dl = ymd(item.approval_deadline);
              const dlRu = dl ? dl.split('-').reverse().join('.') : null;
              return (
                <button key={item.id} onClick={() => { haptic.light(); setOpenBatch({ id: null, single: item }); }}
                  className="w-full text-left card-glass px-4 py-3 spring-tap"
                  style={{
                    animation: `fadeInUp var(--motion-normal) var(--ease-spring) ${(groups.batches.length + i) * 40}ms both`,
                    borderLeft: item.is_urgent
                      ? '3px solid var(--red)'
                      : (item.due_tone && item.due_tone !== 'none'
                        ? `3px solid ${dueColor(item.due_tone)}` : undefined),
                  }}>
                  <div className="flex flex-wrap gap-1.5 mb-1.5">
                    {item.is_urgent && (
                      <div
                        className="px-2 py-1 rounded-md text-[10.5px] font-extrabold tracking-wide"
                        style={{
                          background: 'color-mix(in srgb, var(--red) 18%, transparent)',
                          color: 'var(--red)',
                          border: '0.5px solid color-mix(in srgb, var(--red) 45%, transparent)',
                        }}
                      >
                        ⚡ СРОЧНО!!!!
                      </div>
                    )}
                    {item.is_paused && (
                      <div
                        className="px-2 py-1 rounded-md text-[10.5px] font-bold"
                        style={{
                          background: 'color-mix(in srgb, var(--gold) 18%, transparent)',
                          color: 'var(--gold)',
                          border: '0.5px solid color-mix(in srgb, var(--gold) 45%, transparent)',
                          maxWidth: '100%',
                        }}
                        title={item.pause_reason || ''}
                      >
                        ⏸ На паузе{item.pause_reason ? `: ${String(item.pause_reason).slice(0, 36)}` : ''}
                      </div>
                    )}
                  </div>
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-[14px] font-semibold c-primary truncate">{item.supplier_name || '—'}</p>
                      <div className="flex items-center gap-2 mt-1 flex-wrap">
                        <span className="text-[12px] font-semibold c-gold">{formatMoney(item.amount)}</span>
                        {!isBuh && <span className={`text-[10px] ${st.cls}`}>{st.label}</span>}
                        {item.invoice_number && <span className="text-[10px] c-tertiary">№ {item.invoice_number}</span>}
                      </div>
                      {/* D-576: директор видит сначала «согласовать до», потом срок оплаты */}
                      {(dlRu || isBuh) && (
                        <p className="text-[11px] mt-1 font-semibold"
                          style={{ color: dlRu ? 'var(--red)' : dueColor(item.due_tone || 'none') }}>
                          {dlRu ? `Согласовать до ${dlRu}` : dueText(item)}
                          {isBuh && dlRu ? ` · ${dueText(item)}` : ''}
                          {item.initiator_name ? ` · от ${String(item.initiator_name).split(' ')[0]}` : ''}
                        </p>
                      )}
                    </div>
                    <ChevronRight size={16} className="c-tertiary" style={{ flexShrink: 0, marginTop: 2 }} />
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </PullToRefresh>

      <BatchSheet
        data={openBatch}
        busy={busy}
        isBuh={isBuh}
        isDirector={isDirector}
        onClose={() => setOpenBatch(null)}
        onDone={() => { setOpenBatch(null); fetchData(); }}
        setBusy={setBusy}
      />
    </PageShell>
  );
}

/** Экран партии / одиночного счёта. */
function BatchSheet({ data, busy, isBuh, isDirector, onClose, onDone, setBusy }) {
  const haptic = useHaptic();
  const [checked, setChecked] = useState(() => new Set());
  const [pp, setPp] = useState('');
  const [ppDate, setPpDate] = useState(new Date().toISOString().slice(0, 10));
  const items = data?.items || [];
  const single = data?.single;

  useEffect(() => { setChecked(new Set()); setPp(''); }, [data?.id, single?.id]);

  const pending = items.filter((x) => x.status === 'awaiting_dir');
  const isPausedIt = (x) => !!(x && (x.is_paused || (x.pause_reason && String(x.pause_reason).trim())));
  /* D-560q (двенадцатый L3-аудит 13.12.2026): возвращённый бухгалтерией счёт
     лежит в `status='pending_payment'`, но `payment_status='rework'` — платить
     по нему нечего. Раньше он попадал в «К оплате» (кнопка «Оплатить» на
     экране, отказ 409 на сервере). Очередь — только реальная.
     V573: счёт на паузе инициатора тоже не в очереди оплаты. */
  const payable = items.filter((x) => x.status === 'pending_payment'
    && !['rework', 'question'].includes(String(x.payment_status || '').toLowerCase())
    && !isPausedIt(x));
  const toggle = (id) => {
    haptic.light();
    setChecked((prev) => {
      const n = new Set(prev);
      n.has(id) ? n.delete(id) : n.add(id);
      return n;
    });
  };
  const allOn = () => { haptic.medium(); setChecked(new Set(pending.filter((x) => !isPausedIt(x)).map((x) => x.id))); };
  const allOff = () => { haptic.light(); setChecked(new Set()); };

  const decide = async (mode) => {
    const ids = [...checked];
    if (!ids.length) return;
    setBusy(true);
    try {
      await api.post(`/payment-invoices/batches/${data.id}/decide`,
        mode === 'approve' ? { approve: ids } : { reject: ids });
      haptic.success?.();
      onDone();
    } catch (e) {
      haptic.error?.();
      toast.error((e && (e.message || (e.body && e.body.error))) || 'Не удалось выполнить решение');
    }
    finally { setBusy(false); }
  };

  const payOne = async (id) => {
    if (!pp.trim()) return;
    setBusy(true);
    try {
      await api.post(`/payment-invoices/${id}/pay-bank`, { pp_number: pp.trim(), pp_date: ppDate });
      haptic.success?.();
      onDone();
    } catch (e) {
      /* D-560n (девятый L3-аудит 13.12.2026): отказ гасился одной вибрацией —
         бухгалтер нажимал «Оплатить», ничего не происходило и причина была
         не видна. Сервер отвечает 409 с текстом («счёт уже оплачен другим ПП»,
         «уже выданы наличные») — показываем его. */
      haptic.error?.();
      const msg = (e && (e.message || (e.body && e.body.error))) || 'Платёж не проведён';
      toast.error(msg);
    } finally { setBusy(false); }
  };

  if (single) {
    const st = STAGE[single.status] || { label: single.status, cls: 'c-tertiary' };
    return (
      <BottomSheet open onClose={onClose} title="Счёт" maxHeight="90vh">
        <div className="flex flex-col gap-3 pb-6">
          {single.is_urgent && (
            <div
              className="rounded-xl px-3.5 py-2.5 text-[13px] font-extrabold"
              style={{
                background: 'color-mix(in srgb, var(--red) 18%, transparent)',
                border: '1px solid color-mix(in srgb, var(--red) 45%, transparent)',
                color: 'var(--red)',
              }}
            >
              ⚡ СРОЧНО!!!! — счёт помечен инициатором
            </div>
          )}
          {single.is_paused && (
            <div
              className="rounded-xl px-3.5 py-2.5 text-[12.5px]"
              style={{
                background: 'color-mix(in srgb, var(--gold) 14%, transparent)',
                border: '1px solid color-mix(in srgb, var(--gold) 40%, transparent)',
                lineHeight: 1.4,
                wordBreak: 'break-word',
              }}
            >
              <span className="font-extrabold" style={{ color: 'var(--gold)' }}>⏸ На паузе</span>
              {single.pause_reason ? <> — {single.pause_reason}</> : null}
              <p className="text-[11px] c-tertiary mt-1">Согласовать или оплатить нельзя, пока инициатор не снимет паузу.</p>
            </div>
          )}
          <div>
            <p className="input-label">Поставщик</p>
            <p className="text-[16px] font-semibold c-primary">{single.supplier_name || '—'}</p>
          </div>
          <div className="flex items-center gap-3">
            <div><p className="input-label">Сумма</p><p className="text-[18px] font-bold c-primary">{formatMoney(single.amount)}</p></div>
            <div><p className="input-label">Статус</p><p className={`text-[13px] font-semibold ${st.cls}`}>{st.label}</p></div>
          </div>
          {single.approval_deadline && (
            <div>
              <p className="input-label">Согласовать до</p>
              <p className="text-[14px] font-semibold" style={{ color: 'var(--red)' }}>
                {String(ymd(single.approval_deadline)).split('-').reverse().join('.')}
              </p>
            </div>
          )}
          <div>
            <p className="input-label">Срок оплаты</p>
            <p className="text-[14px] font-semibold" style={{ color: dueColor(single.due_tone || 'none') }}>
              {dueText(single)}
            </p>
          </div>
          {single.invoice_number && <div><p className="input-label">Счёт</p><p className="text-[14px] c-primary">№ {single.invoice_number}</p></div>}
          {single.contract_basis_number && <div><p className="input-label">Договор</p><p className="text-[14px] c-primary">{single.contract_basis_number}</p></div>}
          {single.dir_note && String(single.dir_note).trim() && (
            <div
              className="rounded-xl px-3.5 py-3"
              style={{
                background: 'color-mix(in srgb, var(--blue) 10%, var(--bg-card))',
                borderLeft: '3px solid var(--blue)',
              }}
            >
              <p className="input-label" style={{ marginBottom: 4 }}>Комментарий директора</p>
              <p className="text-[13.5px] c-primary" style={{ whiteSpace: 'pre-wrap', lineHeight: 1.45 }}>
                {single.dir_note}
              </p>
            </div>
          )}
          {single.vat_amount ? <div><p className="input-label">НДС</p><p className="text-[14px] c-primary">{formatMoney(single.vat_amount)}{single.vat_rate ? ` (${single.vat_rate}%)` : ''}</p></div> : null}
          {single.has_file && (
            <a href={`/api/payment-invoices/preview/${single.id}?token=${encodeURIComponent(localStorage.getItem('asgard_token') || '')}`}
              target="_blank" rel="noreferrer"
              className="w-full rounded-xl px-4 py-3 text-center font-semibold spring-tap"
              style={{ background: 'var(--bg-card)', color: 'var(--text-primary)' }}>
              Открыть счёт
            </a>
          )}
          {/* D-560n: у счёта с движением денег форма ПП не показывается — раньше
              она висела, потому что `issue-cash` не меняет `status`.
              D-560o: и у возвращённого бухгалтерией (`payment_status='rework'). */}
          {isBuh
            && !(String(single.status) === 'paid'
              || ['paid', 'cash_issued', 'cash_received', 'expense_reported']
                .includes(String(single.payment_status || ''))
              || single.pp_number || single.pp_date || single.pp_file_path || single.payment_doc_id)
            && String(single.status) === 'pending_payment'
            && ['pending_payment', 'awaiting_payment']
              .includes(String(single.payment_status || '').toLowerCase()) && (
            <div className="mt-1 p-3 rounded-xl" style={{ background: 'var(--bg-card)' }}>
              <p className="input-label">Платёжное поручение</p>
              <div className="flex gap-2">
                <input value={pp} onChange={(e) => setPp(e.target.value)} placeholder="№ п/п"
                  className="flex-1 rounded-lg px-3 py-2 text-[14px]"
                  style={{ background: 'var(--bg-elevated)', color: 'var(--text-primary)', border: '1px solid var(--border-subtle)' }} />
                <input type="date" value={ppDate} onChange={(e) => setPpDate(e.target.value)}
                  className="rounded-lg px-2 py-2 text-[13px]"
                  style={{ background: 'var(--bg-elevated)', color: 'var(--text-primary)', border: '1px solid var(--border-subtle)' }} />
              </div>
              <button
                disabled={busy || !pp.trim() || !!single.is_paused}
                onClick={() => payOne(single.id)}
                title={single.is_paused ? 'Счёт на паузе инициатора' : undefined}
                className="w-full mt-2 py-3 rounded-xl font-semibold spring-tap"
                style={{
                  background: (pp.trim() && !single.is_paused) ? 'var(--green)' : 'var(--bg-elevated)',
                  color: (pp.trim() && !single.is_paused) ? '#000' : 'var(--text-tertiary)',
                  opacity: busy ? 0.5 : 1,
                }}
              >
                {single.is_paused ? 'На паузе — оплата недоступна' : 'Оплачено'}
              </button>
            </div>
          )}
        </div>
      </BottomSheet>
    );
  }

  if (!data?.id) return null;

  return (
    <BottomSheet open onClose={onClose} title={`Партия №${data.id}`} maxHeight="92vh">
      <div className="flex flex-col gap-2 pb-6">
        <div className="flex items-center justify-between mb-1">
          <p className="text-[12px] c-secondary">
            {items.length} {items.length === 1 ? 'счёт' : 'счетов'} · ждут решения: {pending.length}
          </p>
          {pending.length > 0 && (
            <div className="flex gap-1.5">
              <button onClick={allOn} className="text-[11px] font-semibold px-2.5 py-1 rounded-lg spring-tap"
                style={{ background: 'color-mix(in srgb, var(--blue) 15%, transparent)', color: 'var(--text-primary)' }}>Все</button>
              <button onClick={allOff} className="text-[11px] font-semibold px-2.5 py-1 rounded-lg spring-tap"
                style={{ background: 'var(--bg-card)', color: 'var(--text-secondary)' }}>Снять</button>
            </div>
          )}
        </div>

        {items.map((it) => {
          const isPending = it.status === 'awaiting_dir';
          const paused = isPausedIt(it);
          /* D-560n: кнопка «Оплатить» висела у счёта, где деньги уже двигались
             (касса или ПП): `issue-cash` статус не меняет, и `isPayable` по
             `status='pending_payment'` оставался истинным. Нажатие гасилось
             молча. Теперь те же шесть признаков, что в `hasPayMoney`. */
          const hasMoney = String(it.status) === 'paid'
            || ['paid', 'cash_issued', 'cash_received', 'expense_reported']
              .includes(String(it.payment_status || ''))
            || !!it.pp_number || !!it.pp_date || !!it.pp_file_path || !!it.payment_doc_id
            || it.is_partial === true || Number(it.paid_parts) > 0 || Number(it.paid_amount) > 0;
          /* D-560o: возвращённый бухгалтерией счёт имеет
             `status='pending_payment'`, а `payment_status='rework'` — кнопка
             «Оплатить» висела и на нём. Очередь оплаты — это
             `payment_status='pending_payment'`, а не отсутствие факта денег.
             V573: на паузе инициатора — не платим. */
          const psLower = String(it.payment_status || '').toLowerCase();
          const isPayable = !hasMoney && !paused
            && String(it.status) === 'pending_payment'
            && (psLower === 'pending_payment' || psLower === 'awaiting_payment');
          const isPaid = it.status === 'paid' || it.payment_status === 'paid';
          const st = STAGE[it.status] || { label: it.status, cls: 'c-tertiary' };
          const on = checked.has(it.id);
          return (
            <div key={it.id}
              className="rounded-xl px-3 py-2.5"
              style={{
                background: isPaid ? 'color-mix(in srgb, var(--green) 6%, var(--bg-card))' : 'var(--bg-card)',
                border: `1px solid ${on ? 'color-mix(in srgb, var(--gold) 60%, transparent)' : 'var(--border-subtle)'}`,
              }}>
              <div className="flex items-start gap-2.5">
                {isPending && (
                  <button onClick={() => { if (!paused) toggle(it.id); }} disabled={paused} aria-label="Выбрать счёт"
                    className="spring-tap flex items-center justify-center"
                    style={{
                      width: 24, height: 24, borderRadius: 7, flexShrink: 0, marginTop: 2,
                      background: on ? 'var(--gold)' : 'var(--bg-card)',
                      border: `2px solid ${on ? 'var(--gold)' : 'var(--border-strong)'}`,
                      opacity: paused ? 0.4 : 1,
                    }}>
                    {on ? <Check size={14} style={{ color: '#000' }} /> : null}
                  </button>
                )}
                <div className="min-w-0 flex-1">
                  <p className="text-[13.5px] font-semibold c-primary truncate">{it.supplier_name || '—'}</p>
                  <div className="flex items-center gap-2 mt-0.5 flex-wrap">
                    <span className="text-[12px] font-semibold c-gold">{formatMoney(it.amount)}</span>
                    <span className={`text-[10px] font-semibold ${st.cls}`}>{st.label}</span>
                    {it.invoice_number && <span className="text-[10px] c-tertiary">№ {it.invoice_number}</span>}
                  </div>
                  <p className="text-[10px] mt-0.5 font-semibold" style={{ color: dueColor(it.due_tone || 'none') }}>
                    {dueText(it)}
                  </p>
                  {paused && (
                    <div className="mt-1.5 rounded-md px-2 py-1"
                      style={{ background: 'color-mix(in srgb, var(--gold) 14%, transparent)', borderLeft: '3px solid var(--gold)' }}>
                      <p className="text-[10.5px] font-bold" style={{ color: 'var(--gold)' }}>
                        ⏸ На паузе{it.pause_reason ? `: ${String(it.pause_reason).slice(0, 80)}` : ''}
                      </p>
                      <p className="text-[10px] c-tertiary">Согласовать или оплатить нельзя, пока инициатор не снимет паузу.</p>
                    </div>
                  )}
                  {isPaid && it.pp_number && <p className="text-[10px] c-tertiary mt-0.5">п/п {it.pp_number}</p>}
                  {/* D-561 (14.12.2026, заказчик): «для ОБС-счетов баннер ОБС»
                      и рядом с «Скачать счёт» — скачать письмо Word/PDF. На
                      десктопе это уже было, на телефоне бухгалтерия не видела. */}
                  {it.is_obs && (
                    <div className="mt-1.5 rounded-md px-2 py-1"
                      style={{ background: 'color-mix(in srgb, #7c3aed 12%, transparent)', borderLeft: '3px solid #7c3aed' }}>
                      <p className="text-[10px] font-semibold" style={{ color: '#7c3aed' }}>
                        ОБС · оплата через отдельный банковский счёт
                      </p>
                      {it.has_obs_letter ? (
                        <div className="flex gap-1.5 mt-1">
                          <a href={`/api/doc-registry/${it.obs_letter_doc_id}/letter-file?format=docx&token=${encodeURIComponent(localStorage.getItem('asgard_token') || '')}`}
                            target="_blank" rel="noreferrer"
                            className="text-[10px] font-semibold px-2 py-0.5 rounded-md"
                            style={{ background: 'var(--bg-elevated)', color: 'var(--text-secondary)' }}>Письмо Word</a>
                          <a href={`/api/doc-registry/${it.obs_letter_doc_id}/letter-file?format=pdf&token=${encodeURIComponent(localStorage.getItem('asgard_token') || '')}`}
                            target="_blank" rel="noreferrer"
                            className="text-[10px] font-semibold px-2 py-0.5 rounded-md"
                            style={{ background: 'var(--bg-elevated)', color: 'var(--text-secondary)' }}>Письмо PDF</a>
                        </div>
                      ) : (
                        <p className="text-[10px] mt-0.5" style={{ color: '#b45309' }}>письма ещё нет</p>
                      )}
                    </div>
                  )}
                </div>
                <div className="flex flex-col gap-1 shrink-0">
                  {isPayable && isBuh && (
                    <button onClick={() => payOne(it.id)}
                      className="text-[10px] font-semibold px-2 py-1 rounded-md spring-tap"
                      style={{ background: 'color-mix(in srgb, var(--blue) 18%, transparent)', color: 'var(--text-primary)' }}>
                      Оплатить
                    </button>
                  )}
                  {it.has_file && (
                    <a href={`/api/payment-invoices/preview/${it.id}?token=${encodeURIComponent(localStorage.getItem('asgard_token') || '')}`}
                      target="_blank" rel="noreferrer"
                      className="text-[10px] font-semibold px-2 py-1 rounded-md text-center"
                      style={{ background: 'var(--bg-elevated)', color: 'var(--text-secondary)' }}>Счёт</a>
                  )}
                </div>
              </div>
            </div>
          );
        })}

        {isBuh && payable.length > 0 && (
          <div className="mt-2 p-3 rounded-xl" style={{ background: 'var(--bg-card)' }}>
            <p className="input-label">Платёжное поручение</p>
            <div className="flex gap-2">
              <input value={pp} onChange={(e) => setPp(e.target.value)} placeholder="№ п/п"
                className="flex-1 rounded-lg px-3 py-2 text-[14px]"
                style={{ background: 'var(--bg-elevated)', color: 'var(--text-primary)', border: '1px solid var(--border-subtle)' }} />
              <input type="date" value={ppDate} onChange={(e) => setPpDate(e.target.value)}
                className="rounded-lg px-2 py-2 text-[13px]"
                style={{ background: 'var(--bg-elevated)', color: 'var(--text-primary)', border: '1px solid var(--border-subtle)' }} />
            </div>
            <p className="text-[10px] c-tertiary mt-1">Укажите № и нажмите «Оплатить» у нужного счёта.</p>
          </div>
        )}

        {isDirector && pending.length > 0 && (
          <div className="flex gap-2 mt-2">
            <button disabled={busy || !checked.size} onClick={() => decide('reject')}
              className="flex-1 py-3 rounded-xl font-semibold spring-tap flex items-center justify-center gap-1.5"
              style={{
                background: checked.size ? 'color-mix(in srgb, var(--red) 14%, transparent)' : 'var(--bg-card)',
                color: checked.size ? 'var(--text-primary)' : 'var(--text-tertiary)',
                opacity: busy ? 0.5 : 1,
              }}>
              <X size={16} /> Отклонить
            </button>
            <button disabled={busy || !checked.size} onClick={() => decide('approve')}
              className="flex-[1.4] py-3 rounded-xl font-semibold spring-tap flex items-center justify-center gap-1.5"
              style={{
                background: checked.size ? 'var(--green)' : 'var(--bg-card)',
                color: checked.size ? '#000' : 'var(--text-tertiary)',
                opacity: busy ? 0.5 : 1,
              }}>
              <Check size={16} /> Согласовать {checked.size ? `(${checked.size})` : ''}
            </button>
          </div>
        )}
        {isDirector && pending.length === 0 && (
          <p className="text-[12px] c-tertiary text-center py-2">Все счета этой партии рассмотрены</p>
        )}
        {isDirector && pending.some((x) => isPausedIt(x)) && (
          <p className="text-[11px] c-tertiary text-center">
            Счета на паузе инициатора пропускаются в партии — согласовать их нельзя до снятия паузы.
          </p>
        )}
      </div>
    </BottomSheet>
  );
}
