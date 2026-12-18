import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useAuthStore } from '@/stores/authStore';
import { useHaptic } from '@/hooks/useHaptic';
import { toast } from 'sonner';
import { api } from '@/api/client';
import { PageShell } from '@/components/layout/PageShell';
import { BottomSheet } from '@/components/shared/BottomSheet';
import { EmptyState } from '@/components/shared/EmptyState';
import { SkeletonList } from '@/components/shared/SkeletonKit';
import { PullToRefresh } from '@/components/shared/PullToRefresh';
import { DocumentPreviewSheet } from '@/components/shared/DocumentPreviewSheet';
import { PrintButton } from '@/components/shared/PrintButton';
import { Check, X as XIcon, MessageCircle, Wallet, Clock, ChevronRight, AlertTriangle, Paperclip, FileText } from 'lucide-react';
import { formatMoney, relativeTime } from '@/lib/utils';
import { downloadProtected } from '@/lib/fileDownload';
import { PushPermissionBanner } from '@/components/PushPermissionBanner';

/**
 * D-548 (01.12.2026): цвет и иконка для баннера «что за расход».
 * Тона совпадают с десктопом (approval_payment.js), чтобы директор видел
 * одинаковую картину на компе и телефоне.
 */
function spendTone(code) {
  return code === 'office' ? '#2563eb'
    : code === 'warehouse' ? '#7c3aed'
      : code === 'work' ? '#0f766e'
        : code === 'other' ? '#b45309' : '#6b7280';
}
function spendIcon(code) {
  return code === 'office' ? '🏢'
    : code === 'warehouse' ? '📦'
      : code === 'work' ? '🏗'
        : code === 'other' ? '🧾' : '❔';
}

/** D-562: цвет акцента категории — тот же, что на десктопе. */
function spendColor(code) {
  return code === 'office' ? '#2563EB'
    : code === 'warehouse' ? '#7C3AED'
      : code === 'work' ? '#0F766E'
        : code === 'other' ? '#B45309' : 'var(--text-tertiary)';
}

/** D-559/D-562: цвет срока оплаты — яркие цвета, читаемые в обеих темах.
    Раньше брали `var(--ok)`/`var(--warn)` — тёмные служебные оттенки,
    на тёмном фоне их не видно (жалоба: «светофора нет»). */
function dueToneColor(tone) {
  return tone === 'green' ? '#3ECF8E'
    : tone === 'yellow' ? '#F5C045'
      : tone === 'red' ? '#FF6B6B' : 'var(--text-tertiary)';
}

/** 08.12.2026: срок оплаты в карточке директора — дата / после действия / сразу / не указано. */
function formatPayDueForDir(pay) {
  if (!pay) return 'Не указано · оплатить сразу';
  const raw = pay.due_date || pay.payment_due_at;
  if (raw) {
    const d = String(raw).slice(0, 10).split('-').reverse().join('.');
    return pay.due_label ? `до ${d} · ${pay.due_label}` : `до ${d}`;
  }
  const intentMap = {
    after_delivery: 'После получения груза / услуги',
    relative: 'Отложенная (срок из письма)',
    within: 'Отложенная (срок из письма)',
    urgent: 'Оплатить сразу (срочно)',
    today: 'Оплатить сразу (срочно)',
    tomorrow: 'Завтра',
    explicit_date: 'К указанной дате (дата в счёте не найдена)',
  };
  if (intentMap[pay.initiator_intent]) return intentMap[pay.initiator_intent];
  const pk = {
    prepay: 'Предоплата — до услуги',
    postpay: 'Постоплата — после услуги',
    partial: 'По графику платежей',
  };
  if (pk[pay.payment_kind]) return pk[pay.payment_kind];
  if (pay.pay_timing === 'deferred') return 'Отложенная · дата не указана';
  return 'Не указано · оплатить сразу';
}

/**
 * DirectorApprovals — главная страница согласования cash_requests для DIRECTOR_COMM.
 *
 * Бизнес-логика (Stage W):
 *   • DIRECTOR_COMM открывает на мобилке → видит все ожидающие запросы (status='requested')
 *   • Сортировка: новые сверху по created_at
 *   • Тап → BottomSheet «Заявка на выдачу»: кто/сумма/категория/назначение/комментарий + «🏦 В кассе: X → После: X−amount»
 *   • 3 кнопки: ✅ Одобрить / ❓ Уточнить / ❌ Отказать (большие, тапабельные ≥56px)
 *   • Push: подписка на `asgard:cash:changed` → авто-refresh списка
 */

/* ── 12 категорий (стандарт Stage W) ───────────────────────────── */
const CASH_CATEGORIES = {
  fuel_service:     { icon: '⛽', label: 'ГСМ служ.' },
  fuel_personal:    { icon: '⛽', label: 'ГСМ личн.' },
  taxi:             { icon: '🚕', label: 'Такси' },
  accommodation:    { icon: '🏨', label: 'Проживание' },
  food_brigade:     { icon: '🍲', label: 'Продукты бригаде' },
  materials:        { icon: '🧱', label: 'Материалы' },
  tool:             { icon: '🔧', label: 'Инструмент' },
  tech_rent:        { icon: '🚛', label: 'Аренда техники' },
  communication:    { icon: '📞', label: 'Связь/интернет' },
  representational: { icon: '🥂', label: 'Представит.' },
  urgent_repair:    { icon: '🚨', label: 'Срочный ремонт' },
  other:            { icon: '📦', label: 'Другое' },
};

function getCategoryIcon(code) {
  return (CASH_CATEGORIES[code] || {}).icon || '💼';
}
function getCategoryLabel(code) {
  return (CASH_CATEGORIES[code] || {}).label || (code || '—');
}

/* ── Тип заявки → подпись ──────────────────────────────────────── */
const TYPE_LABELS = {
  advance: 'Аванс',
  office:  'Офис',
  other:   'Прочее',
};

export default function DirectorApprovals() {
  const user      = useAuthStore((s) => s.user);
  const navigate  = useNavigate();
  const haptic    = useHaptic();
  // 17.10.2026: тап по виджету на главной открывает нужную вкладку
  // (/director-approvals?tab=payouts|cash|invoices|plan) — так «выплаты» из
  // виджета ведут сразу к выплатам, а не на «Кассу» по умолчанию.
  const [searchParams, setSearchParams] = useSearchParams();

  const [pending,     setPending]     = useState([]);
  // 19.10.2026: одобренные, но ещё не выданные заявки (виджет «К исполнению»).
  const [cashToIssue, setCashToIssue] = useState([]);
  const [balance,     setBalance]     = useState(null);
  const [loading,     setLoading]     = useState(true);
  const [opened,      setOpened]      = useState(null);
  const [actionBusy,  setActionBusy]  = useState(false);
  // V391: единый экран директора = 4 вкладки (заказчик 15.10.2026).
  // 17.10.2026: стартовую вкладку берём из URL (?tab=...) — тап по виджету
  // на главной ведёт СРАЗУ на нужную очередь (счета/выплаты/касса/план).
  const [tab,         setTab]         = useState(() => {
    const t = searchParams.get('tab');
    return ['cash', 'invoices', 'payouts', 'plan'].includes(t) ? t : 'cash';
  });
  // Выплаты (корзина Димы)
  const [payBatch,    setPayBatch]    = useState([]);
  // 19.10.2026: одобрено, но не выплачено (виджет «Выплаты к выплате»).
  const [payToPay,    setPayToPay]    = useState([]);
  const [payBusy,     setPayBusy]     = useState(false);
  // План на 1-е число
  const [plan,        setPlan]        = useState(null);
  const [invoices,    setInvoices]    = useState([]);
  // 19.10.2026: счета, одобренные директором и ждущие оплаты бухгалтерией.
  const [invoicesToPay, setInvoicesToPay] = useState([]);
  const [invBusy,     setInvBusy]     = useState(false);
  // V391: шторка причины возврата — вместо window.prompt (не премиум-уровень).
  // askReason = { title, onConfirm } | null
  const [askReason,   setAskReason]   = useState(null);
  const [reasonText,  setReasonText]  = useState('');

  /* ── Loader ────────────────────────────────────────────────── */
  const fetchData = useCallback(async () => {
    setLoading(true);
    try {
      const [reqRes, approvedRes, balRes, payRes, invRes, invPaidRes, toPayRes] = await Promise.all([
        api.get('/cash/all?status=requested').catch(() => null),
        // 19.10.2026: виджет «К исполнению» считает approved (одобрено → ждёт
        // ВЫДАЧИ). Раньше вкладка их не показывала — директор видел на главной
        // «2 к выдаче», а в очереди их не было. Теперь показываем обе секции.
        api.get('/cash/all?status=approved').catch(() => null),
        api.get('/cash/balance').catch(() => null),
        api.get('/payout-cart/pending').catch(() => null),
        api.get('/payment-invoices?status=awaiting_dir').catch(() => null),
        // 19.10.2026: одобренные директором счета, ждущие оплаты бухгалтерией —
        // ровно то, что считает виджет «Счета к оплате» (toExecute.invoices).
        api.get('/payment-invoices?status=pending_payment&limit=100').catch(() => null),
        // 19.10.2026: одобренные, но не выплаченные — ровно то, что считает
        // виджет «Выплаты к выплате» (toExecute.payouts). Без этого цифры
        // на главной и на вкладке расходились.
        api.get('/payout-cart/to-pay').catch(() => null),
      ]);

      let rows = api.extractRows(reqRes) || [];
      // Бэк может вернуть весь список — на всякий случай фильтруем по статусу
      rows = rows.filter((r) => r.status === 'requested');
      // Сверху самые срочные = старые сверху? Нет — новые сверху, чтоб не пропустить свежее.
      // По контракту: «Сортировка: сверху самые срочные (по created_at)».
      // Интерпретируем как «давно ждут» = старые сверху (срочнее).
      rows.sort((a, b) => new Date(a.created_at || 0) - new Date(b.created_at || 0));
      setPending(rows);

      // «К выдаче»: одобренные, но ещё не выданные — те же, что считает
      // виджет «К исполнению» (director-summary/queues → toExecute.cash).
      let toIssue = api.extractRows(approvedRes) || [];
      toIssue = toIssue.filter((r) => r.status === 'approved');
      toIssue.sort((a, b) => new Date(a.created_at || 0) - new Date(b.created_at || 0));
      setCashToIssue(toIssue);

      setBalance(balRes);
      // V391: список выплат от Димы
      const payItems = (payRes && (payRes.items || payRes.rows)) || [];
      setPayBatch(Array.isArray(payItems) ? payItems : []);
      // «К выплате»: одобрено, но перевод ещё не выполнен.
      const toPayItems = (toPayRes && (toPayRes.items || toPayRes.rows)) || [];
      setPayToPay(Array.isArray(toPayItems) ? toPayItems : []);
      // V391: счета, ждущие решения директора
      let inv = api.extractRows(invRes) || [];
      if (!inv.length && invRes && Array.isArray(invRes)) inv = invRes;
      setInvoices(Array.isArray(inv) ? inv : []);
      // 19.10.2026: «Счета к оплате» из виджета «К исполнению» = одобрены
      // директором и ждут оплаты бухгалтерией (pending_payment). Раньше на
      // вкладке их не было — только awaiting_dir. Теперь показываем отдельно.
      let toPayInv = api.extractRows(invPaidRes) || [];
      if (!toPayInv.length && invPaidRes && Array.isArray(invPaidRes)) toPayInv = invPaidRes;
      toPayInv = Array.isArray(toPayInv) ? toPayInv.slice() : [];
      // 08.12.2026: сверху свежие по дате согласования, максимум 100.
      toPayInv.sort((a, b) => {
        const ta = new Date(a.dir_approved_at || a.updated_at || 0).getTime();
        const tb = new Date(b.dir_approved_at || b.updated_at || 0).getTime();
        return tb - ta;
      });
      setInvoicesToPay(toPayInv.slice(0, 100));
    } catch {
      setPending([]);
      setCashToIssue([]);
      setPayToPay([]);
      setInvoicesToPay([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { fetchData(); }, [fetchData]);

  // 17.10.2026: синхронизируем вкладку с URL — при обновлении страницы и
  // возврате «назад» директор попадает на ту же очередь, а не на «Кассу».
  useEffect(() => {
    const cur = searchParams.get('tab');
    if (cur !== tab) {
      const next = new URLSearchParams(searchParams);
      next.set('tab', tab);
      setSearchParams(next, { replace: true });
    }
  }, [tab, searchParams, setSearchParams]);

  /* ── Push-event subscription (asgard:cash:changed) ─────────── */
  useEffect(() => {
    const handler = () => { fetchData(); };
    window.addEventListener('asgard:cash:changed', handler);
    // Дополнительно — мягкий polling 60с (на случай отсутствия push)
    const t = setInterval(fetchData, 60000);
    return () => {
      window.removeEventListener('asgard:cash:changed', handler);
      clearInterval(t);
    };
  }, [fetchData]);

  /* ── RBAC-guard ────────────────────────────────────────────── */
  const role = user?.role || '';
  const isAuthorized =
    role === 'DIRECTOR_COMM' ||
    role === 'DIRECTOR_GEN' ||
    role === 'DIRECTOR_DEV' ||
    role === 'ADMIN';

  /* ── V391: шторка причины (замена window.prompt) ───────────── */
  /**
   * ДИАГНОЗ зависания (22.10.2026). Раньше было так:
   *
   *   const closeReasonSheet = (value) => {
   *     setAskReason((cur) => { if (cur) cur.resolve(value); return null; });
   *   };
   *
   * `resolve()` внутри апдейтера — это ПОБОЧНЫЙ ЭФФЕКТ В ФАЗЕ РЕНДЕРА. React
   * может вызвать апдейтер дважды или во время отрисовки другого компонента;
   * обещание разрешается «не в тот момент», его продолжение запускает setState и
   * сетевой запрос прямо в рендере — планировщик встаёт, кнопки перестают
   * отвечать. Это и есть «нажимаю Вернуть, и всё зависает».
   *
   * Теперь resolve живёт в ref и вызывается ВНЕ React — в обработчике события.
   */
  const reasonResolveRef = useRef(null);
  const openReasonSheet = useCallback((title) => {
    setReasonText('');
    return new Promise((resolve) => {
      reasonResolveRef.current = resolve;
      setAskReason({ title });
    });
  }, []);

  const closeReasonSheet = useCallback((value) => {
    // Сначала снимаем сам ref и закрываем шторку — чисто, без side-effect в апдейтере.
    const resolve = reasonResolveRef.current;
    reasonResolveRef.current = null;
    setAskReason(null);
    setReasonText('');
    // Разрешаем обещание последним и вне рендера — вызывающий код продолжит работу.
    if (resolve) resolve(value);
  }, []);

  /* ── Действия ──────────────────────────────────────────────── */
  const handleAction = useCallback(async (action) => {
    if (!opened || actionBusy) return;
    setActionBusy(true);
    try {
      if (action === 'approve') {
        haptic.success();
        await api.put(`/cash/${opened.id}/approve`);
      } else if (action === 'reject') {
        const comment = await openReasonSheet('Причина отказа');
        if (comment == null) { setActionBusy(false); return; }
        haptic.medium();
        await api.put(`/cash/${opened.id}/reject`, { comment });
      } else if (action === 'question') {
        const message = await openReasonSheet('Что уточнить у автора?');
        if (message == null) { setActionBusy(false); return; }
        haptic.light();
        await api.put(`/cash/${opened.id}/question`, { message, comment: message });
      }
      // Локально убираем заявку из pending
      setPending((p) => p.filter((r) => r.id !== opened.id));
      setOpened(null);
      // Сообщаем другим подписчикам
      window.dispatchEvent(new CustomEvent('asgard:cash:changed'));
    } catch (e) {
      haptic.error();
      toast.error(e.message || 'не удалось выполнить');
    } finally {
      setActionBusy(false);
    }
  }, [opened, actionBusy, haptic, openReasonSheet]);

  const cashBalance = useMemo(() => {
    if (!balance) return 0;
    return Number(
      balance.total_balance ?? balance.balance ?? balance.on_hand ?? 0
    );
  }, [balance]);

  /* ── V391: решения по списку выплат ─────────────────────────── */
  const payDecide = useCallback(async (itemId, action) => {
    if (payBusy) return;
    if (action === 'reject') {
      // Причина обязательна — спрашиваем шторкой, не браузерным prompt.
      const reason = await openReasonSheet('Возврат выплаты Дмитрию Путкову');
      if (reason == null) return;
      setPayBusy(true);
      try {
        haptic.medium();
        await api.post(`/payout-cart/items/${itemId}/reject`, { reason });
        setPayBatch((p) => p.filter((x) => x.item_id !== itemId));
      } catch (e) {
        haptic.error();
        toast.error(e.message || 'не удалось выполнить');
      } finally { setPayBusy(false); }
      return;
    }
    setPayBusy(true);
    try {
      haptic.success();
      await api.post(`/payout-cart/items/${itemId}/approve`);
      setPayBatch((p) => p.filter((x) => x.item_id !== itemId));
    } catch (e) {
      haptic.error();
      toast.error(e.message || 'не удалось выполнить');
    } finally { setPayBusy(false); }
  }, [payBusy, haptic]);

  const payApproveAll = useCallback(async () => {
    if (!payBatch.length || payBusy) return;
    setPayBusy(true);
    try {
      haptic.success();
      await api.post(`/payout-cart/batch/${payBatch[0].batch_id}/approve-all`);
      setPayBatch([]);
    } catch (e) {
      haptic.error();
      toast.error(e.message || 'не удалось утвердить');
    } finally { setPayBusy(false); }
  }, [payBatch, payBusy, haptic]);

  /* ── V391: вернуть весь список с причиной ─────────────────────── */
  const payRejectAll = useCallback(async () => {
    if (!payBatch.length || payBusy) return;
    const reason = await openReasonSheet('Возврат всего списка');
    if (reason == null) return;
    setPayBusy(true);
    try {
      haptic.medium();
      await api.post(`/payout-cart/batch/${payBatch[0].batch_id}/reject`, { reason });
      setPayBatch([]);
    } catch (e) {
      haptic.error();
      toast.error(e.message || 'не удалось вернуть');
    } finally { setPayBusy(false); }
  }, [payBatch, payBusy, haptic, openReasonSheet]);

  /* ── V391: план на 1-е число ───────────────────────────────── */
  const loadPlan = useCallback(async () => {
    try {
      const now = new Date();
      const y = now.getMonth() === 11 ? now.getFullYear() + 1 : now.getFullYear();
      const m = now.getMonth() === 11 ? 1 : now.getMonth() + 2;
      const res = await api.get(`/payout-plan/${y}/${m}`);
      setPlan(res);
    } catch { setPlan(null); }
  }, []);

  useEffect(() => { if (tab === 'plan') loadPlan(); }, [tab, loadPlan]);

  /* ── V391: решения по счетам ───────────────────────────────── */
  /**
   * Решение по счёту. `payTiming` приходит из деталки («Сразу» / «Отложенная»):
   * бэкенд его читает (POST /:id/dir-approve → pay_timing), а десктоп шлёт.
   * Раньше мобильный звал эндпоинт без тела, и выбор срока не сохранялся.
   */
  const invoiceDecide = useCallback(async (id, action, payTiming, paySourceArg, dirNoteArg) => {
    if (invBusy) return;
    if (action === 'reject') {
      const reason = await openReasonSheet('Возврат счёта поставщику');
      if (reason == null) return;
      setInvBusy(true);
      try {
        haptic.medium();
        await api.post(`/payment-invoices/${id}/dir-reject`, { comment: reason });
        setInvoices((p) => p.filter((x) => x.id !== id));
      } catch (e) {
        haptic.error();
        toast.error(e.message || 'не удалось выполнить');
      } finally { setInvBusy(false); }
      return;
    }
    setInvBusy(true);
    try {
      haptic.success();
      await api.post(`/payment-invoices/${id}/dir-approve`, {
        // D-546: pay_timing директор больше не выбирает. Не передаём поле —
        // сервер оставит то, что пришло из счёта (`pay_timing` не меняется).
        ...(paySourceArg ? { payment_source: paySourceArg } : {}),
        // 01.12.2026: способ оплаты теперь выбирает ДИРЕКТОР в деталке
        // («Через ОБС» / «С расчётного счёта»). Раньше здесь было жёстко
        // 'regular', и выбор ОБС с телефона был невозможен вообще.
        ...(paySourceArg ? { payment_source: paySourceArg } : {}),
        // Записка бухгалтеру — её видит бухгалтерия на оплате.
        ...(dirNoteArg && dirNoteArg.trim() ? { dir_note: dirNoteArg.trim() } : {}),
      });
      setInvoices((p) => p.filter((x) => x.id !== id));
    } catch (e) {
      haptic.error();
      toast.error(e.message || 'не удалось выполнить');
    } finally { setInvBusy(false); }
  }, [invBusy, haptic, openReasonSheet]);

  if (!isAuthorized) {
    return (
      <PageShell title="Согласование" showBack>
        <div className="p-6">
          <div
            className="dapr-no-access rounded-2xl p-5 text-center"
            style={{
              background: 'color-mix(in srgb, var(--red-soft) 8%, var(--bg-surface))',
              border: '0.5px solid color-mix(in srgb, var(--red-soft) 25%, var(--border-norse))',
            }}
          >
            <AlertTriangle size={32} style={{ color: 'var(--red)', margin: '0 auto 8px' }} />
            <p style={{ color: 'var(--text-primary)', fontWeight: 600 }}>
              Доступ только для коммерческого директора
            </p>
            <p className="mt-1" style={{ color: 'var(--text-secondary)', fontSize: 13 }}>
              Ваша роль: {role || '—'}
            </p>
          </div>
        </div>
      </PageShell>
    );
  }

  return (
    <PageShell
      title="Согласование"
      showBack
      onBack={() => navigate('/')}
    >
      {/* D-558: баннер «включите уведомления». Стоит ПЕРВЫМ на экране, куда
          директор заходит по работе — иначе он не узнает, что пуш можно
          включить (раньше это пряталось в настройках, до которых не доходят). */}
      <div style={{ marginBottom: 12 }}>
        <PushPermissionBanner
          variant="compact"
          title="Уведомления о новых счетах"
          text="Включите — и узнаете о счёте сразу, не открывая CRM."
        />
      </div>
      <PullToRefresh onRefresh={fetchData}>
        {/* ─── Header: count + balance ─────────────────────── */}
        <div
          className="dapr-header rounded-2xl px-5 py-4 mb-3"
          style={{
            background:
              'linear-gradient(135deg, color-mix(in srgb, var(--blue) 14%, var(--bg-surface)), color-mix(in srgb, var(--gold) 6%, var(--bg-surface)))',
            border: '0.5px solid color-mix(in srgb, var(--blue) 25%, var(--border-norse))',
            animation: 'fadeInUp var(--motion-normal) var(--ease-spring) forwards',
          }}
        >
          <div className="flex items-baseline justify-between gap-3">
            <div>
              <p
                className="dapr-count"
                style={{ fontSize: 28, fontWeight: 800, color: 'var(--text-primary)', lineHeight: 1.05 }}
              >
                {tab === 'payouts' ? payBatch.length : tab === 'invoices' ? invoices.length : pending.length}
              </p>
              <p
                className="dapr-count-label"
                style={{ fontSize: 13, color: 'var(--text-secondary)', fontWeight: 600 }}
              >
                {(() => {
                  const n = tab === 'payouts' ? payBatch.length : tab === 'invoices' ? invoices.length : pending.length;
                  return n === 0 ? 'нет ожидающих' : 'ждут согласования';
                })()}
              </p>
            </div>
            <div style={{ textAlign: 'right' }}>
              <p
                className="dapr-balance"
                style={{ fontSize: 11, fontWeight: 700, letterSpacing: 0.8, textTransform: 'uppercase', color: 'var(--text-tertiary)' }}
              >
                🏦 В кассе
              </p>
              <p style={{ fontSize: 18, fontWeight: 700, color: 'var(--gold)', marginTop: 2 }}>
                {formatMoney(cashBalance, { short: true })}
              </p>
            </div>
          </div>
        </div>

        {/* ─── V391: Вкладки — Касса / Счета / Выплаты / План ── */}
        <div className="dapr-tabs flex gap-1.5 overflow-x-auto pb-1 mb-3">
          {[
            { id: 'cash',     label: 'Касса',   n: pending.length },
            { id: 'invoices', label: 'Счета',   n: invoices.length },
            { id: 'payouts',  label: 'Выплаты', n: payBatch.length },
            { id: 'plan',     label: 'План',    n: 0 },
          ].map((t) => (
            <button
              key={t.id}
              onClick={() => { haptic.light(); setTab(t.id); }}
              className="spring-tap shrink-0"
              style={{
                display: 'inline-flex', alignItems: 'center', gap: 6,
                padding: '10px 14px', borderRadius: 999, fontSize: 13, fontWeight: 600,
                minHeight: 44,
                background: tab === t.id
                  ? 'color-mix(in srgb, var(--gold) 16%, var(--bg-surface))'
                  : 'color-mix(in srgb, var(--bg-surface) 80%, transparent)',
                border: tab === t.id
                  ? '0.5px solid color-mix(in srgb, var(--gold) 45%, var(--border-norse))'
                  : '0.5px solid var(--border-norse)',
                color: tab === t.id ? 'var(--text-primary)' : 'var(--text-secondary)',
              }}
            >
              {t.label}
              {t.n > 0 && (
                <span
                  style={{
                    minWidth: 18, height: 18, padding: '0 5px', borderRadius: 999,
                    background: 'var(--value)', color: 'var(--value-ink)',
                    fontSize: 11, fontWeight: 800, display: 'inline-flex',
                    alignItems: 'center', justifyContent: 'center',
                  }}
                >
                  {t.n}
                </span>
              )}
            </button>
          ))}
        </div>

        {/* ─── List (по вкладкам) ──────────────────────────── */}
        {loading ? (
          <SkeletonList count={4} />
        ) : tab === 'cash' ? (
          pending.length === 0 && cashToIssue.length === 0 ? (
            <EmptyState
              icon={Check}
              iconColor="var(--green)"
              iconBg="color-mix(in srgb, var(--green) 10%, transparent)"
              title="Всё согласовано"
              description="Новые заявки появятся здесь автоматически"
            />
          ) : (
            <div className="flex flex-col gap-2 pb-4">
              {/* D-457: полный контур кассы — в /m/cash-admin; здесь компактная очередь */}
              <button
                type="button"
                className="spring-tap"
                onClick={() => { haptic.light(); navigate('/cash-admin'); }}
                style={{
                  display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                  padding: '10px 14px', borderRadius: 12, textAlign: 'left',
                  background: 'color-mix(in srgb, var(--gold) 10%, var(--bg-surface))',
                  border: '0.5px solid color-mix(in srgb, var(--gold) 35%, var(--border-norse))',
                  color: 'var(--text-primary)', fontSize: 13, fontWeight: 600,
                }}
              >
                <span>
                  {pending.length > 0
                    ? `${pending.length} в кассе · открыть Кассу (упр.)`
                    : 'Касса (упр.) — выдача, выписка, сводка'}
                </span>
                <ChevronRight size={16} style={{ opacity: 0.7 }} />
              </button>
              {/* 19.10.2026: секция «К выдаче» — одобрено, но деньги ещё не
                  выданы. Это ровно то, что считает виджет «К исполнению»,
                  поэтому цифры на главной и здесь теперь сходятся. */}
              {cashToIssue.length > 0 && (
                <div className="flex flex-col gap-2">
                  <div
                    className="px-1 pt-1 pb-0.5 flex items-center gap-2"
                    style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-secondary)' }}
                  >
                    <span
                      style={{
                        width: 7, height: 7, borderRadius: 999,
                        background: 'var(--orange, #ff9f0a)', display: 'inline-block',
                      }}
                    />
                    К ВЫДАЧЕ · {cashToIssue.length}
                    <span style={{ fontWeight: 500, opacity: 0.7 }}>
                      на {formatMoney(cashToIssue.reduce((s, r) => s + Number(r.amount || 0), 0))}
                    </span>
                  </div>
                  {cashToIssue.map((req, i) => (
                    <RequestCard
                      key={`issue-${req.id}`}
                      req={req}
                      index={i}
                      onTap={() => { haptic.light(); setOpened(req); }}
                    />
                  ))}
                </div>
              )}

              {pending.length > 0 && (
                <div className="flex flex-col gap-2">
                  {cashToIssue.length > 0 && (
                    <div
                      className="px-1 pt-2 pb-0.5 flex items-center gap-2"
                      style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-secondary)' }}
                    >
                      <span
                        style={{
                          width: 7, height: 7, borderRadius: 999,
                          background: 'var(--accent, #0a84ff)', display: 'inline-block',
                        }}
                      />
                      ЖДУТ РЕШЕНИЯ · {pending.length}
                    </div>
                  )}
                  {pending.map((req, i) => (
                    <RequestCard
                      key={req.id}
                      req={req}
                      index={i}
                      onTap={() => { haptic.light(); setOpened(req); }}
                    />
                  ))}
                </div>
              )}
            </div>
          )
        ) : tab === 'payouts' ? (
          <PayoutsTab
            items={payBatch}
            toPay={payToPay}
            busy={payBusy}
            onDecide={payDecide}
            onApproveAll={payApproveAll}
            onRejectAll={payRejectAll}
          />
        ) : tab === 'invoices' ? (
          <InvoicesTab
            items={invoices}
            toPay={invoicesToPay}
            busy={invBusy}
            onDecide={invoiceDecide}
            focusApproved={searchParams.get('focus') === 'approved'}
          />
        ) : (
          <PlanTab plan={plan} />
        )}
      </PullToRefresh>

      {opened && (
        <RequestDetailSheet
          req={opened}
          cashBalance={cashBalance}
          busy={actionBusy}
          onAction={handleAction}
          onClose={() => setOpened(null)}
        />
      )}

      {/* V391: причина возврата — своя шторка вместо window.prompt */}
      <BottomSheet
        open={!!askReason}
        onClose={() => closeReasonSheet(null)}
        title={askReason?.title || 'Причина возврата'}
        footer={
          <div className="flex gap-2">
            <button
              onClick={() => closeReasonSheet(null)}
              className="spring-tap flex-1"
              style={{
                minHeight: 46, borderRadius: 14, fontWeight: 600, fontSize: 14,
                background: 'transparent', border: '0.5px solid var(--border-norse)',
                color: 'var(--text-secondary)',
              }}
            >
              Отмена
            </button>
            <button
              onClick={() => { if (reasonText.trim()) closeReasonSheet(reasonText.trim()); }}
              disabled={!reasonText.trim()}
              className="spring-tap flex-1"
              style={{
                minHeight: 46, borderRadius: 14, fontWeight: 700, fontSize: 14,
                background: reasonText.trim()
                  ? 'color-mix(in srgb, var(--red-soft) 18%, var(--bg-surface))'
                  : 'color-mix(in srgb, var(--text-tertiary) 12%, var(--bg-surface))',
                border: '0.5px solid color-mix(in srgb, var(--red-soft) 40%, var(--border-norse))',
                color: 'var(--text-primary)',
                opacity: reasonText.trim() ? 1 : 0.55,
              }}
            >
              Вернуть с причиной
            </button>
          </div>
        }
      >
        <div className="px-1 pb-2">
          <p style={{ fontSize: 12.5, color: 'var(--text-secondary)', marginBottom: 10 }}>
            Причина обязательна — её увидит отправитель.
          </p>
          <textarea
            value={reasonText}
            onChange={(e) => setReasonText(e.target.value)}
            rows={3}
            // БЕЗ autoFocus (22.10.2026): он поднимал клавиатуру сразу при открытии
            // шторки, и на iOS она перекрывала кнопки «Отмена» / «Вернуть с причиной» —
            // директор не мог завершить действие. Теперь клавиатура появляется только
            // по осознанному тапу в поле, а шторка сама поднимается над ней (см. BottomSheet).
            inputMode="text"
            enterKeyHint="done"
            placeholder="Например: уточните сумму, нет лимита НПД, неверный получатель"
            style={{
              width: '100%', minHeight: 96, padding: 12, borderRadius: 12, fontSize: 15,
              background: 'color-mix(in srgb, var(--bg-surface) 92%, transparent)',
              border: '0.5px solid var(--border-norse)',
              color: 'var(--text-primary)', resize: 'none',
            }}
          />
        </div>
      </BottomSheet>
    </PageShell>
  );
}

/* ══════════════════════════════════════════════════════════════
   V391: Вкладка «Выплаты» — список от Димы Путкова
   ══════════════════════════════════════════════════════════════ */
function PayoutsTab({ items, toPay, busy, onDecide, onApproveAll, onRejectAll }) {
  const toPayList = Array.isArray(toPay) ? toPay : [];
  /** 27.10.2026: просмотр уже согласованной выплаты (заказчик: не открывалась). */
  const [viewOpened, setViewOpened] = useState(null);
  if ((!items || !items.length) && !toPayList.length) {
    return (
      <div className="pb-4">
        <EmptyState
          icon={Check}
          iconColor="var(--green)"
          iconBg="color-mix(in srgb, var(--green) 10%, transparent)"
          title="Всё согласовано"
          description="Дмитрий Путков ещё не отправлял новую корзину"
        />
      </div>
    );
  }
  // 19.10.2026: если на согласовании пусто, но есть одобренные-невыплаченные —
  // показываем только секцию «К выплате», без пустой шапки «ждёт решения».
  if (!items || !items.length) {
    return (
      <div className="flex flex-col gap-2 pb-4">
        <PayoutToPaySection list={toPayList} onOpen={setViewOpened} />
        {viewOpened && <PayoutViewSheet item={viewOpened} onClose={() => setViewOpened(null)} />}
      </div>
    );
  }
  const totalTransfer = items.reduce((s, x) => s + Number(x.transfer_amount || 0), 0);
  const totalGot = items.reduce((s, x) => s + Number(x.info_amount || 0), 0);
  const totalPay = items.reduce((s, x) => s + Number(x.pay_amount || 0), 0);

  return (
    <div className="flex flex-col gap-2 pb-4">
      <div
        className="rounded-2xl px-4 py-3 mb-1"
        style={{
          background: 'linear-gradient(135deg, color-mix(in srgb, var(--gold) 14%, var(--bg-surface)), var(--bg-surface))',
          border: '0.5px solid color-mix(in srgb, var(--gold) 30%, var(--border-norse))',
        }}
      >
        <p style={{ fontSize: 11, fontWeight: 700, letterSpacing: 0.6, textTransform: 'uppercase', color: 'var(--text-tertiary)' }}>
          Всего к переводу · {items.length} чел.
        </p>
        <p style={{ fontSize: 26, fontWeight: 800, color: 'var(--gold)', lineHeight: 1.1, marginTop: 2 }}>
          {formatMoney(totalTransfer)}
        </p>
        <div className="flex justify-between mt-2" style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
          <span>Выплачиваем <b style={{ color: 'var(--text-primary)' }}>{formatMoney(totalPay)}</b></span>
          <span>Налог/сбор <b style={{ color: 'var(--text-primary)' }}>{formatMoney(totalTransfer - totalGot)}</b></span>
        </div>
        <div className="flex justify-between mt-1" style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
          <span>Получат работники</span>
          <b style={{ color: 'var(--green)' }}>{formatMoney(totalGot)}</b>
        </div>
        <p style={{ fontSize: 10.5, color: 'var(--text-tertiary)', marginTop: 8, lineHeight: 1.4 }}>
          Рабочий получит уведомление и подтвердит получение кодом. Каждый — отдельно.
        </p>
      </div>

      {items.map((it, i) => (
        <PayoutCard key={it.item_id || it.employee_id} it={it} index={i} busy={busy} onDecide={onDecide} />
      ))}

      <button
        onClick={onApproveAll}
        disabled={busy}
        className="spring-tap w-full"
        style={{
          marginTop: 6, minHeight: 46, borderRadius: 14, fontWeight: 700, fontSize: 14,
          background: 'color-mix(in srgb, var(--green) 18%, var(--bg-surface))',
          border: '0.5px solid color-mix(in srgb, var(--green) 45%, var(--border-norse))',
          color: 'var(--text-primary)', opacity: busy ? 0.6 : 1,
        }}
      >
        Согласовать всех ({items.length})
      </button>
      <button
        onClick={onRejectAll}
        disabled={busy}
        className="spring-tap w-full"
        style={{
          marginTop: 6, minHeight: 44, borderRadius: 14, fontWeight: 600, fontSize: 13.5,
          background: 'transparent',
          border: '0.5px solid color-mix(in srgb, var(--red-soft) 40%, var(--border-norse))',
          color: 'var(--text-secondary)', opacity: busy ? 0.6 : 1,
        }}
      >
        Вернуть весь список
      </button>

      {/* 19.10.2026: «К выплате» — одобрено, но перевод ещё не выполнен.
          Это ровно те позиции, что считает виджет «К исполнению» на главной,
          поэтому число на виджете и здесь теперь совпадает.
          27.10.2026: карточки КЛИКАБЕЛЬНЫ — открываются на просмотр. */}
      <PayoutToPaySection list={toPayList} onOpen={setViewOpened} />
      {viewOpened && <PayoutViewSheet item={viewOpened} onClose={() => setViewOpened(null)} />}
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════
   19.10.2026: секция «К выплате» на вкладке «Выплаты».
   Показывает позиции, которые директор уже одобрил, но деньги рабочим
   ещё не переведены. Данные: GET /api/payout-cart/to-pay (тот же срез,
   что toExecute.payouts в /director-summary/queues).
   ══════════════════════════════════════════════════════════════ */
function PayoutToPaySection({ list, onOpen }) {
  if (!list || !list.length) return null;
  const total = list.reduce((s, x) => s + Number(x.pay_amount || 0), 0);
  return (
    <div className="flex flex-col gap-2 mt-3">
      <div
        className="px-1 flex items-center gap-2"
        style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-secondary)' }}
      >
        <span
          style={{
            width: 7, height: 7, borderRadius: 999,
            background: 'var(--orange, #ff9f0a)', display: 'inline-block',
          }}
        />
        К ВЫПЛАТЕ · {list.length}
        <span style={{ fontWeight: 500, opacity: 0.7 }}>на {formatMoney(total)}</span>
      </div>
      {list.map((it, i) => (
        <button
          key={it.item_id || it.id || i}
          type="button"
          onClick={() => onOpen?.(it)}
          className="rounded-2xl w-full text-left spring-tap"
          style={{
            background: 'color-mix(in srgb, var(--bg-surface) 92%, transparent)',
            border: '0.5px solid color-mix(in srgb, var(--orange, #ff9f0a) 35%, var(--border-norse))',
            padding: '12px 14px',
            animation: `fadeInUp var(--motion-normal) var(--ease-spring) ${i * 35}ms both`,
            cursor: 'pointer',
          }}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <p style={{ fontSize: 14.5, fontWeight: 700, color: 'var(--text-primary)', lineHeight: 1.2 }}>
                {it.fio || `Сотрудник #${it.employee_id}`}
              </p>
              <p style={{ fontSize: 11, color: 'var(--text-tertiary)', marginTop: 2 }}>
                {it.kind ? `Тип: ${it.kind} · ` : ''}
                {it.period_month && it.period_year ? `за ${it.period_month}.${it.period_year} · ` : ''}
                ждёт перевода
              </p>
            </div>
            <span className="flex items-center gap-1.5" style={{ flexShrink: 0 }}>
              <span style={{ fontSize: 15.5, fontWeight: 800, color: 'var(--text-primary)' }}>
                {formatMoney(Number(it.pay_amount || 0))}
              </span>
              <ChevronRight size={16} style={{ color: 'var(--text-tertiary)' }} />
            </span>
          </div>
        </button>
      ))}
      <p style={{ fontSize: 10.5, color: 'var(--text-tertiary)', padding: '0 4px', lineHeight: 1.4 }}>
        Решение принято. Выплату выполняет сотрудник выплат — позиции исчезнут
        отсюда после подтверждения перевода.
      </p>
    </div>
  );
}

function PayoutCard({ it, index, busy, onDecide }) {
  const tag = it.is_self_employed
    ? { t: 'СЗ', bg: 'color-mix(in srgb, var(--blue) 12%, transparent)', c: 'var(--blue)' }
    : it.official_transfer
      ? { t: 'НДФЛ +15%', bg: 'color-mix(in srgb, var(--purple) 14%, transparent)', c: 'var(--purple)' }
      : { t: 'Наличные', bg: 'color-mix(in srgb, var(--text-tertiary) 12%, transparent)', c: 'var(--text-secondary)' };
  const fio = it.fio || '—';
  const parts = fio.split(' ');
  const shortFio = parts.slice(0, 2).join(' ');
  const initials = ((parts[0] || '')[0] || '') + ((parts[1] || '')[0] || '');
  const got = Number(it.info_amount || 0);
  const total = Number(it.transfer_amount || 0);
  const pay = Number(it.pay_amount || 0);
  const tax = total - got;
  // Ставка/природа сбора — как в рендере mApprovals («сбор+НДС 22%» / «+15% НДФЛ» / «1:1»).
  const taxNote = it.is_self_employed ? 'сбор+НДС 22%' : (it.official_transfer ? '+15% НДФЛ' : '1:1');

  return (
    <div
      className="rounded-2xl"
      style={{
        background: 'color-mix(in srgb, var(--bg-surface) 92%, transparent)',
        border: it.reapproved
          ? '0.5px solid color-mix(in srgb, var(--gold) 45%, var(--border-norse))'
          : '0.5px solid var(--border-norse)',
        padding: '14px 16px',
        animation: `fadeInUp var(--motion-normal) var(--ease-spring) ${index * 35}ms both`,
      }}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-start gap-2.5 min-w-0">
          {/* Аватар с инициалами — как m-card__ic в рендере */}
          <div
            aria-hidden="true"
            style={{
              width: 36, height: 36, borderRadius: 999, flexShrink: 0,
              display: 'grid', placeItems: 'center',
              fontSize: 12.5, fontWeight: 800, color: '#fff',
              background: 'linear-gradient(150deg, var(--blue), color-mix(in srgb, var(--blue) 60%, #000))',
              letterSpacing: 0.3,
            }}
          >
            {initials}
          </div>
          <div className="min-w-0">
            <p style={{ fontSize: 15, fontWeight: 700, color: 'var(--text-primary)', lineHeight: 1.2 }}>{shortFio}</p>
            <div className="flex items-center gap-1.5 mt-1 flex-wrap">
              <span style={{ fontSize: 10.5, fontWeight: 700, padding: '2px 7px', borderRadius: 999, background: tag.bg, color: tag.c }}>{tag.t}</span>
              {it.reapproved && (
                <span style={{ fontSize: 10.5, fontWeight: 700, padding: '2px 7px', borderRadius: 999, background: 'color-mix(in srgb, var(--gold) 18%, transparent)', color: 'var(--gold)' }}>
                  повторно
                </span>
              )}
              <span style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>
                {it.kind === 'advance' ? 'Аванс' : 'Зарплата'}{it.payee_fio ? ` · через ${it.payee_fio.split(' ')[0]}` : ''}
              </span>
            </div>
          </div>
        </div>
        <span style={{ fontSize: 16, fontWeight: 800, color: 'var(--text-primary)', whiteSpace: 'nowrap' }}>{formatMoney(pay)}</span>
      </div>

      <div className="mt-2.5" style={{ display: 'grid', gap: 4 }}>
        <MKV label="Остаток" value={formatMoney(Number(it.carry_debt || 0) - Number(it.carry_advance || 0))} />
        <MKV label="Начислено" value={formatMoney(Number(it.accrued || 0))} />
        <MKV label="Выплачиваем" value={formatMoney(pay)} />
        <MKV label={`Налог / сбор (${taxNote})`} value={formatMoney(tax)} />
        <MKV label="Всего к переводу" value={formatMoney(total)} color="var(--gold)" bold />
        <MKV label="Человеку придёт" value={formatMoney(got)} color="var(--green)" bold />
        {it.is_self_employed && it.se_remaining != null && (
          <MKV label="Лимит НПД свободно" value={formatMoney(Number(it.se_remaining))} />
        )}
      </div>

      {/* Статус-бейдж состояния позиции — как в рендере */}
      <div className="flex items-center justify-between mt-2.5">
        <span
          style={{
            fontSize: 11, fontWeight: 700, padding: '3px 9px', borderRadius: 999,
            background: 'color-mix(in srgb, var(--gold) 15%, transparent)',
            color: 'var(--gold)',
            border: '0.5px solid color-mix(in srgb, var(--gold) 35%, transparent)',
          }}
        >
          {it.reapproved ? 'правка после согласования' : 'ждёт вашего решения'}
        </span>
      </div>

      {it.comment && (
        <p className="mt-2" style={{ fontSize: 11.5, color: 'var(--text-tertiary)', fontStyle: 'italic' }}>«{it.comment}» — Дима</p>
      )}

      <div className="flex gap-2 mt-3">
        <button
          onClick={() => onDecide(it.item_id, 'approve')}
          disabled={busy}
          className="spring-tap flex-1"
          style={{
            minHeight: 40, borderRadius: 12, fontWeight: 700, fontSize: 13,
            background: 'color-mix(in srgb, var(--green) 18%, var(--bg-surface))',
            border: '0.5px solid color-mix(in srgb, var(--green) 45%, var(--border-norse))',
            color: 'var(--text-primary)', opacity: busy ? 0.6 : 1,
          }}
        >
          Согласовать
        </button>
        <button
          onClick={() => onDecide(it.item_id, 'reject')}
          disabled={busy}
          className="spring-tap"
          style={{
            minHeight: 40, padding: '0 16px', borderRadius: 12, fontWeight: 600, fontSize: 13,
            background: 'transparent',
            border: '0.5px solid var(--border-norse)', color: 'var(--text-secondary)',
            opacity: busy ? 0.6 : 1,
          }}
        >
          Вернуть
        </button>
      </div>
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════
   V391: Вкладка «Счета» — счета, ждущие решения директора
   ══════════════════════════════════════════════════════════════ */
/** TTL 72ч: бейдж остатка на решение директора. */
function ttlBadge(expiresAt) {
  if (!expiresAt) return null;
  const left = new Date(expiresAt) - Date.now();
  if (left <= 0) return <span style={{ fontSize: 10.5, fontWeight: 700, color: 'var(--red)' }}>срок истёк</span>;
  const h = Math.floor(left / 3600000);
  const m = Math.floor((left % 3600000) / 60000);
  const urgent = h < 12;
  return (
    <span style={{ fontSize: 10.5, fontWeight: 600, color: urgent ? 'var(--red)' : 'var(--text-tertiary)' }}>
      ⏱ {h} ч {m} мин
    </span>
  );
}

function InvoicesTab({ items, toPay, busy, onDecide, focusApproved = false }) {
  const toPayList = Array.isArray(toPay) ? toPay : [];
  /** 20.10.2026: раскрытый счёт для детального просмотра. */
  const [opened, setOpened] = useState(null);
  const approvedAnchorRef = useRef(null);
  useEffect(() => {
    if (!focusApproved || !approvedAnchorRef.current) return;
    const t = setTimeout(() => {
      try { approvedAnchorRef.current.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch (_) { /* */ }
    }, 120);
    return () => clearTimeout(t);
  }, [focusApproved, toPayList.length]);
  /**
   * 27.10.2026: счёт, открытый из блока «К ОПЛАТЕ» — только посмотреть.
   * Заказчик: «согласованные счета не могу открыть». Теперь открываются,
   * но без кнопок решения (решение уже принято).
   */
  const [viewOpened, setViewOpened] = useState(null);
  /** Срок оплаты, выбранный в деталке: уходит на бэкенд при согласовании. */
  const [payTiming, setPayTiming] = useState('immediate');
  /* 01.12.2026: способ оплаты и записка бухгалтерии — директор решает
     в момент согласования (на десктопе так уже было, на мобильном нет). */
  const [paySource, setPaySource] = useState('regular');
  const [dirNote, setDirNote] = useState('');
  /* D-544 (01.12.2026): подтверждение перед решением. `null` — кнопки видны;
     `{action}` — вместо них баннер «Точно …?». Живёт в компоненте ЛИСТА
     (InvoiceDetailSheet его не имеет: у деталки свои пропсы), поэтому
     передаётся вниз вместе с сеттером. */
  const [confirmAsk, setConfirmAsk] = useState(null);
  if ((!items || !items.length) && !toPayList.length) {
    return (
      <div className="pb-4">
        <EmptyState
          icon={Check}
          iconColor="var(--green)"
          iconBg="color-mix(in srgb, var(--green) 10%, transparent)"
          title="Нет счетов на согласовании"
          description="Все счета рассмотрены"
        />
      </div>
    );
  }
  // С виджета «К исполнению → Счета к оплате» (?focus=approved): сначала
  // согласованные (только pending_payment), без каши awaiting_dir сверху.
  if (focusApproved) {
    return (
      <div className="flex flex-col gap-2 pb-4" ref={approvedAnchorRef}>
        <InvoicesToPaySection list={toPayList} onOpen={setViewOpened} highlight />
        {items?.length > 0 && (
          <p style={{ fontSize: 11, color: 'var(--text-tertiary)', padding: '8px 4px 0' }}>
            Ещё на согласовании: {items.length} — ниже или вкладка без фильтра.
          </p>
        )}
        {viewOpened && (
          <InvoiceDetailSheet
            invoice={viewOpened}
            readOnly
            onClose={() => setViewOpened(null)}
          />
        )}
      </div>
    );
  }

  // 19.10.2026: если на согласовании пусто, но есть счета к оплате (одобрены,
  // ждут бухгалтерию) — показываем только их, без пустой шапки.
  if (!items || !items.length) {
    return (
      <div className="flex flex-col gap-2 pb-4">
        <InvoicesToPaySection list={toPayList} onOpen={setViewOpened} />
        {viewOpened && (
          <InvoiceDetailSheet
            invoice={viewOpened}
            readOnly
            onClose={() => setViewOpened(null)}
          />
        )}
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-2 pb-4">
      {items.map((inv, i) => (
        <div
          key={inv.id}
          className="rounded-2xl"
          style={{
            background: 'color-mix(in srgb, var(--bg-surface) 92%, transparent)',
            border: '0.5px solid var(--border-norse)',
            padding: '14px 16px',
            animation: `fadeInUp var(--motion-normal) var(--ease-spring) ${i * 35}ms both`,
          }}
        >
          {/* 20.10.2026: карточка счёта раскрывается. Раньше были только
              «Согласовать»/«Вернуть» без возможности посмотреть счёт —
              директор не видел ни реквизитов, ни файла (жалоба заказчика). */}
          <button
            type="button"
            onClick={() => {
              // Сброс срока оплаты под конкретный счёт: иначе выбор, сделанный
              // для одного счёта, «протекал» в другой и уходил на бэкенд.
              setPayTiming(inv.pay_timing === 'deferred' ? 'deferred' : 'immediate');
              // D-546: сам ВЫБОР срока директору больше не показывается (это
              // приоритет бухгалтерии). Состояние оставляем только как чтение
              // значения из счёта — в запрос оно не уходит.
              // 01.12.2026: способ оплаты тоже под конкретный счёт. Если инициатор
              // просил ОБС — подставляем ОБС (директор подтвердит или снимет),
              // иначе «с расчётного счёта». Записку начинаем с чистой.
              setPaySource(inv.initiator_obs_wanted || inv.dir_payment_source === 'obs' ? 'obs' : 'regular');
              setDirNote('');
              // Сброс подтверждения: иначе баннер «Точно согласовать?» от
              // предыдущего счёта оставался висеть на новом.
              setConfirmAsk(null);
              setOpened(inv);
            }}
            className="w-full text-left spring-tap"
            aria-label={`Открыть счёт ${inv.supplier_name || inv.id}`}
          >
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <p style={{ fontSize: 15, fontWeight: 700, color: 'var(--text-primary)', lineHeight: 1.2 }}>
                  {inv.supplier_name || `Счёт #${inv.id}`}
                </p>
                <p style={{ fontSize: 11.5, color: 'var(--text-tertiary)', marginTop: 2 }}>
                  {inv.basis_text ? String(inv.basis_text).slice(0, 60) : 'Основание не указано'}
                </p>
                {/* D-548 (01.12.2026, заказчик): «нужен баннер — что за расход,
                    какая категория: работа — объект, офис — отдел, склад — склад.
                    И если есть РП или ответственный — показать».
                    Текст собирает сервер (spendLabel), поэтому десктоп и телефон
                    печатают одно и то же. */}
                {/* D-576 (17.12.2026, заказчик): директор на телефоне смотрит
                    вкладку «Согласования» (/director-approvals), а не
                    «Очередь оплаты» — баннер СРОЧНО нужен и здесь. */}
                {inv.is_urgent && (
                  <div
                    style={{
                      marginTop: 7, padding: '6px 10px', borderRadius: 8,
                      background: 'color-mix(in srgb, var(--err, #c8293b) 16%, transparent)',
                      borderLeft: '3px solid var(--err, #c8293b)',
                      fontSize: 12, fontWeight: 800, color: 'var(--err, #c8293b)',
                    }}
                  >
                    ⚡ СРОЧНО!!!!
                  </div>
                )}
                {inv.is_paused && (
                  <div
                    style={{
                      marginTop: 7, padding: '6px 10px', borderRadius: 8,
                      background: 'color-mix(in srgb, var(--gold) 16%, transparent)',
                      borderLeft: '3px solid var(--gold)',
                      fontSize: 12, fontWeight: 700, color: 'var(--gold)',
                      wordBreak: 'break-word',
                    }}
                    title={inv.pause_reason || ''}
                  >
                    ⏸ На паузе{inv.pause_reason ? `: ${String(inv.pause_reason).slice(0, 48)}` : ''}
                  </div>
                )}
                {/* D-576: «согласовать до» — до срока оплаты. */}
                {inv.approval_deadline && (
                  <div style={{ marginTop: 6, fontSize: 11.5, fontWeight: 700, color: 'var(--err, #c8293b)' }}>
                    Согласовать до {String(inv.approval_deadline).slice(0, 10).split('-').reverse().join('.')}
                  </div>
                )}
                {inv.spend && (
                  <div
                    className="flex items-center flex-wrap"
                    style={{
                      gap: 6, marginTop: 7, padding: '6px 9px', borderRadius: 8,
                      background: `color-mix(in srgb, ${spendTone(inv.spend.code)} 11%, transparent)`,
                      borderLeft: `3px solid ${spendTone(inv.spend.code)}`,
                    }}
                  >
                    <span style={{ fontSize: 12, fontWeight: 700, color: spendTone(inv.spend.code) }}>
                      {spendIcon(inv.spend.code)} {inv.spend.label}
                    </span>
                    {inv.spend.detail && (
                      <span style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>· {inv.spend.detail}</span>
                    )}
                    {inv.spend.missing && (
                      <span style={{ fontSize: 11, fontWeight: 600, color: '#b45309' }}>· {inv.spend.missing}</span>
                    )}
                    {inv.responsible && (
                      <span style={{ fontSize: 10.5, color: 'var(--text-tertiary)', marginLeft: 'auto' }}>
                        {inv.responsible_role || ''}: {inv.responsible}
                      </span>
                    )}
                  </div>
                )}
                {/* D-561 (14.12.2026, заказчик): директор должен видеть в СПИСКЕ,
                    что счёт пришёл повторно после доработки, и что он ОБС —
                    иначе он открывает каждый счёт, чтобы это узнать. */}
                {(inv.is_resubmit || inv.is_obs) && (
                  <div className="flex items-center flex-wrap" style={{ gap: 6, marginTop: 7 }}>
                    {inv.is_resubmit && (
                      <span
                        style={{
                          fontSize: 10.5, fontWeight: 800, padding: '3px 8px', borderRadius: 999,
                          background: 'color-mix(in srgb, var(--gold) 18%, transparent)',
                          color: 'var(--gold)',
                          border: '0.5px solid color-mix(in srgb, var(--gold) 40%, transparent)',
                        }}
                        title={inv.rework_label || 'Счёт подан заново после возврата'}
                      >
                        ↻ ПЕРЕДЕЛКА{inv.resubmit_count > 1 ? ` · ${inv.resubmit_count}-й раз` : ''}
                      </span>
                    )}
                    {inv.is_obs && (
                      <span
                        style={{
                          fontSize: 10.5, fontWeight: 800, padding: '3px 8px', borderRadius: 999,
                          background: 'color-mix(in srgb, #7c3aed 16%, transparent)',
                          color: '#7c3aed',
                          border: '0.5px solid color-mix(in srgb, #7c3aed 38%, transparent)',
                        }}
                        title="Оплата через отдельный банковский счёт (ОБС)"
                      >
                        ОБС
                      </span>
                    )}
                  </div>
                )}
                {/* D-549: счёт пришёл директору, но он превысил лимит автоплатежа.
                    Без пояснения выглядит как обычный счёт, хотя причина в лимите. */}
                {inv.limit_exceeded_rule && (
                  <div
                    className="flex items-center flex-wrap"
                    style={{
                      gap: 6, marginTop: 7, padding: '6px 9px', borderRadius: 8,
                      background: 'color-mix(in srgb, var(--gold) 14%, transparent)',
                      borderLeft: '3px solid var(--gold)',
                    }}
                  >
                    <span style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--text-primary)' }}>
                      Выше лимита автоплатежа
                    </span>
                    <span style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                      {formatMoney(Number(inv.limit_exceeded_rule.amount || 0))} из{' '}
                      {formatMoney(Number(inv.limit_exceeded_rule.limit || 0))}
                    </span>
                  </div>
                )}
                {/* 17.10: директору нужно больше контекста — от кого счёт и сколько осталось на решение (TTL 72ч). */}
                <div className="flex items-center gap-2 mt-1.5 flex-wrap">
                  {inv.initiator_name && (
                    <span style={{ fontSize: 10.5, color: 'var(--text-tertiary)' }}>от {String(inv.initiator_name).split(' ')[0]}</span>
                  )}
                  {inv.supplier_inn && (
                    <span style={{ fontSize: 10.5, color: 'var(--text-tertiary)' }}>ИНН {inv.supplier_inn}</span>
                  )}
                  {inv.has_file && (
                    <span className="inline-flex items-center gap-0.5" style={{ fontSize: 10.5, color: 'var(--blue-fill)' }}>
                      <Paperclip size={10} /> файл
                    </span>
                  )}
                  {/* D-559/D-562: цвет срока по рабочим дням. Тон считает сервер
                      (work_calendar), здесь — точка и подпись. Точка 9px с
                      ореолом: на телефоне мелкий цветной текст не читается. */}
                  {inv.due_tone && inv.due_tone !== 'none' && (
                    <span
                      className="inline-flex items-center gap-1.5"
                      style={{
                        fontSize: 11, fontWeight: 800,
                        color: dueToneColor(inv.due_tone),
                      }}
                    >
                      <span style={{
                        width: 9, height: 9, borderRadius: '50%', flex: '0 0 auto',
                        background: dueToneColor(inv.due_tone), display: 'inline-block',
                        boxShadow: '0 0 0 2.5px ' + dueToneColor(inv.due_tone) + '2E',
                      }} />
                      {inv.due_label || ''}
                    </span>
                  )}
                  {ttlBadge(inv.approval_expires_at)}
                </div>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <span style={{ fontSize: 16, fontWeight: 800, color: 'var(--text-primary)' }}>
                  {formatMoney(Number(inv.amount || 0))}
                </span>
                <ChevronRight size={16} style={{ color: 'var(--text-tertiary)' }} />
              </div>
            </div>
          </button>
          <div className="flex gap-2 mt-3">
            <button
              onClick={() => onDecide(inv.id, 'approve')}
              disabled={busy || !!inv.is_paused}
              title={inv.is_paused ? 'Счёт на паузе инициатора' : undefined}
              className="spring-tap flex-1"
              style={{
                minHeight: 40, borderRadius: 12, fontWeight: 700, fontSize: 13,
                background: 'var(--ok)', color: 'var(--on-ok)',
                border: 'none', opacity: (busy || inv.is_paused) ? 0.45 : 1,
              }}
            >
              Согласовать
            </button>
            <button
              onClick={() => onDecide(inv.id, 'reject')}
              disabled={busy || !!inv.is_paused}
              title={inv.is_paused ? 'Счёт на паузе инициатора' : undefined}
              className="spring-tap flex-1"
              style={{
                minHeight: 40, borderRadius: 12, fontWeight: 600, fontSize: 13,
                background: 'var(--bg-elevated)',
                border: '0.5px solid var(--border-norse)', color: 'var(--text-secondary)',
                opacity: (busy || inv.is_paused) ? 0.45 : 1,
              }}
            >
              Вернуть
            </button>
          </div>
        </div>
      ))}

      {/* 19.10.2026: счета, одобренные директором и ждущие оплаты бухгалтерией.
          Ровно то, что считает виджет «Счета к оплате» на главной.
          27.10.2026: карточки КЛИКАБЕЛЬНЫ — открываются в режиме просмотра. */}
      <div ref={approvedAnchorRef}>
        <InvoicesToPaySection list={toPayList} onOpen={setViewOpened} />
      </div>

      {/* 20.10.2026: деталка счёта с превью файла (на десктопе это есть). */}
      {opened && (
        <InvoiceDetailSheet
          invoice={opened}
          busy={busy}
          payTiming={payTiming}
          onPayTiming={setPayTiming}
          paySource={paySource}
          onPaySource={setPaySource}
          dirNote={dirNote}
          onDirNote={setDirNote}
          confirmAsk={confirmAsk}
          setConfirmAsk={setConfirmAsk}
          onClose={() => setOpened(null)}
          onDecide={(id, action) => {
            setOpened(null);
            onDecide(id, action, payTiming, paySource, dirNote);
            setDirNote('');
          }}
        />
      )}

      {/* 27.10.2026: просмотр согласованного счёта — без кнопок решения. */}
      {viewOpened && (
        <InvoiceDetailSheet
          invoice={viewOpened}
          readOnly
          onClose={() => setViewOpened(null)}
        />
      )}
    </div>
  );
}

/**
 * PayoutViewSheet — просмотр УЖЕ СОГЛАСОВАННОЙ выплаты (27.10.2026).
 *
 * Заказчик: согласованные позиции не открывались. Здесь показываем состав
 * выплаты (сколько переведено, сколько к получению, удержание) без кнопок
 * решения — они уже не нужны.
 *
 * Расчёт повторяет `PayoutCard`, чтобы цифры не разошлись:
 *   transfer_amount — сумма перевода, info_amount — что получит сотрудник,
 *   pay_amount — к выплате, tax = transfer − info (сбор/НДФЛ).
 */
function PayoutViewSheet({ item, onClose }) {
  if (!item) return null;
  const got = Number(item.info_amount || 0);
  const transfer = Number(item.transfer_amount || 0);
  const pay = Number(item.pay_amount || 0);
  const tax = transfer - got;
  const taxNote = item.is_self_employed ? 'сбор + НДС 22%' : (item.official_transfer ? 'НДФЛ 15%' : '1:1');

  const rows = [
    ['Сотрудник', item.fio],
    item.kind ? ['Тип выплаты', item.kind] : null,
    (item.period_month && item.period_year) ? ['Период', `${item.period_month}.${item.period_year}`] : null,
    item.employee_id ? ['ID сотрудника', String(item.employee_id)] : null,
    item.batch_id ? ['Корзина', `№${item.batch_id}`] : null,
  ].filter(Boolean);

  return (
    <BottomSheet open onClose={onClose} title={item.fio ? `Выплата · ${String(item.fio).split(' ').slice(0, 2).join(' ')}` : 'Выплата'} maxHeight="90vh">
      <div className="flex flex-col gap-3 pb-4">
        <div className="rounded-2xl px-4 py-3" style={{ background: 'var(--bg-surface-alt)' }}>
          <p style={{ fontSize: 11.5, color: 'var(--text-tertiary)', textTransform: 'uppercase', letterSpacing: '.05em' }}>
            К выплате
          </p>
          <p style={{ fontSize: 26, fontWeight: 800, color: 'var(--text-primary)', lineHeight: 1.15, marginTop: 2 }}>
            {formatMoney(pay)}
          </p>
        </div>

        {rows.length > 0 && (
          <div className="rounded-2xl overflow-hidden" style={{ border: '0.5px solid var(--border-norse)' }}>
            {rows.map(([label, value], i) => (
              <div
                key={label}
                className="flex items-start justify-between gap-3 px-3.5 py-2.5"
                style={{ borderTop: i ? '0.5px solid var(--border-norse)' : 'none' }}
              >
                <span style={{ fontSize: 12.5, color: 'var(--text-tertiary)', flexShrink: 0 }}>{label}</span>
                <span style={{ fontSize: 13.5, color: 'var(--text-primary)', textAlign: 'right', fontWeight: 600 }}>{value || '—'}</span>
              </div>
            ))}
          </div>
        )}

        {/* Состав суммы: перевод, удержание, к получению */}
        <div className="rounded-2xl px-3.5 py-3" style={{ background: 'var(--bg-surface-alt)' }}>
          <p style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--text-secondary)', marginBottom: 8 }}>Состав суммы</p>
          <div className="flex flex-col gap-1.5">
            {transfer > 0 && (
              <div className="flex justify-between gap-2">
                <span style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>Сумма перевода</span>
                <span style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--text-primary)' }}>{formatMoney(transfer)}</span>
              </div>
            )}
            {tax > 0 && (
              <div className="flex justify-between gap-2">
                <span style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>Удержано ({taxNote})</span>
                <span style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--text-primary)' }}>−{formatMoney(tax)}</span>
              </div>
            )}
            {got > 0 && (
              <div className="flex justify-between gap-2">
                <span style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>К получению</span>
                <span style={{ fontSize: 12.5, fontWeight: 700, color: 'var(--gold)' }}>{formatMoney(got)}</span>
              </div>
            )}
          </div>
        </div>

        <div
          className="rounded-2xl px-4 py-3"
          style={{ background: 'var(--bg-surface-alt)', border: '0.5px solid var(--border-norse)' }}
        >
          <p style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-secondary)' }}>Выплата согласована</p>
          <p style={{ fontSize: 11.5, color: 'var(--text-tertiary)', marginTop: 3, lineHeight: 1.4 }}>
            Ждёт перевода. Позиция исчезнет отсюда после подтверждения выплаты.
          </p>
        </div>
      </div>
    </BottomSheet>
  );
}

/* ══════════════════════════════════════════════════════════════
   20.10.2026: карточка счёта для директора.
   Догружает полную карточку GET /api/payment-invoices/:id — как десктоп
   (public/assets/js/approval_payment.js). Показывает поставщика с реквизитами,
   № и дату счёта, основание, договор с флагом «нет в CRM», объект, просьбу
   инициатора, НДС, позиции и превью файла.
   ══════════════════════════════════════════════════════════════ */
function InvoiceDetailSheet({ invoice, busy, payTiming: payTimingProp, onPayTiming, paySource: paySourceProp, onPaySource, dirNote: dirNoteProp, onDirNote, confirmAsk, setConfirmAsk, onClose, onDecide, readOnly = false }) {
  const [full, setFull] = useState(null);
  const [loading, setLoading] = useState(true);
  const [previewOpen, setPreviewOpen] = useState(false);
  // 04.12.2026: отдельная шторка для платёжки — у неё свой URL и имя файла.
  const [proofOpen, setProofOpen] = useState(false);
  const payTiming = payTimingProp || invoice?.pay_timing || 'immediate';
  const setPayTiming = onPayTiming || (() => {});
  /* 01.12.2026 (заказчик): «когда директор нажимает согласовать, его спросят,
     платим через ОБС или с РС, и поле комментарий для бухгалтерии».
     На десктопе это уже было, на мобильном — нет: директор согласовывал,
     ничего не выбирая, и способ оплаты молча уходил как «с расчётного счёта». */
  const paySource = paySourceProp || invoice?.dir_payment_source || 'regular';
  const setPaySource = onPaySource || (() => {});
  const dirNote = dirNoteProp || '';
  const setDirNote = onDirNote || (() => {});

  // Полная карточка: поставщик с реквизитами, registry_doc, work_label.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const d = await api.get(`/payment-invoices/${invoice.id}`);
        if (!cancelled) setFull(d || null);
      } catch {
        if (!cancelled) setFull(null); // работаем на данных из списка
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [invoice.id]);

  const pay = { ...invoice, ...(full || {}) };
  const supplier = pay.supplier || {};
  const reg = pay.registry_doc || {};
  const isRequest = !!(pay.is_request || pay.package_type === 'request' || reg.package_type === 'request');
  const reqKindLabel = { transport: 'Перевозка', waste: 'Вывоз / утилизация', service: 'Услуга' }[pay.request_kind] || 'Заявка';
  const reqTermsLabel = {
    prepaid: 'Предоплата', postpaid: 'Постоплата', on_completion: 'По факту — счёт после услуги',
  }[pay.request_terms] || 'условия не указаны';

  // Файл: сначала PNG-превью (лучше на iOS), оригинал — по кнопке.
  const previewUrl = pay.has_file ? `/api/payment-invoices/preview/${pay.id}` : null;
  const fileUrl = pay.has_file ? (pay.file_url || `/api/payment-invoices/${pay.id}/file`) : null;

  /** Читаемое название просьбы инициатора. */
  const intentRu = (v) => ({
    urgent: 'Срочно', today: 'Сегодня', tomorrow: 'Завтра',
    this_week: 'На этой неделе', planned: 'По плану', none: '',
  }[v] || '');

  const rows = isRequest ? [
    ['Исполнитель', pay.supplier_name],
    supplier.inn ? ['ИНН / КПП', `${supplier.inn}${supplier.kpp ? ' / ' + supplier.kpp : ''}`] : null,
    pay.initiator_name ? ['От кого заявка', pay.initiator_name] : null,
    (reg.invoice_number || pay.invoice_number)
      ? ['Заявка №', `${reg.invoice_number || pay.invoice_number}${(reg.invoice_date || pay.invoice_date) ? ' от ' + String(reg.invoice_date || pay.invoice_date).slice(0, 10) : ''}`]
      : null,
    ['Вид заявки', reqKindLabel],
    pay.request_route ? ['Маршрут / объект', pay.request_route] : null,
    ['Условия оплаты', reqTermsLabel],
    ['Срок оплаты', pay.request_period || formatPayDueForDir(pay)],
    ['Счёт', 'ещё не выставлен — платёж после услуги'],
    ['Сумма', formatMoney(Number(pay.amount || 0))],
  ].filter(Boolean) : [
    ['Поставщик', pay.supplier_name],
    supplier.inn ? ['ИНН / КПП', `${supplier.inn}${supplier.kpp ? ' / ' + supplier.kpp : ''}`] : null,
    pay.initiator_name ? ['От кого счёт', pay.initiator_name] : null,
    (reg.invoice_number || pay.invoice_number)
      ? ['Счёт №', `${reg.invoice_number || pay.invoice_number}${(reg.invoice_date || pay.invoice_date) ? ' от ' + String(reg.invoice_date || pay.invoice_date).slice(0, 10) : ''}`]
      : null,
    ['Основание', pay.basis_text || pay.basis_type],
    pay.contract_basis_number
      ? ['Договор', `${pay.contract_basis_number}${pay.contract_missing ? ' · нет в CRM' : ' · есть в CRM'}`]
      : null,
    pay.work_hint ? ['Объект', `${pay.work_hint}${pay.work_id ? '' : ' · не привязан'}`] : null,
    pay.approval_deadline
      ? ['Согласовать до', String(pay.approval_deadline).slice(0, 10).split('-').reverse().join('.')]
      : null,
    ['Срок оплаты', formatPayDueForDir(pay)],
    (pay.initiator_intent && intentRu(pay.initiator_intent))
      ? ['Просьба инициатора', intentRu(pay.initiator_intent)]
      : null,
    pay.vat_amount != null ? ['НДС', formatMoney(Number(pay.vat_amount))] : null,
    ['Сумма', formatMoney(Number(pay.amount || 0))],
  ].filter(Boolean);

  const lines = Array.isArray(pay.line_items_json)
    ? pay.line_items_json
    : (() => { try { return JSON.parse(pay.line_items_json || '[]'); } catch { return []; } })();

  return (
    <>
      <BottomSheet
        open
        onClose={onClose}
        title={pay.supplier_name
          ? `${isRequest ? 'Заявка' : 'Счёт'} · ${pay.supplier_name}`
          : `${isRequest ? 'Заявка' : 'Счёт'} #${pay.id}`}
        maxHeight="90vh"
      >
        <div className="flex flex-col gap-3 pb-4">
          {loading && <SkeletonList count={3} />}

          {!loading && (
            <>
              {pay.is_urgent && (
                <div
                  className="rounded-2xl px-3.5 py-2.5"
                  style={{
                    background: 'color-mix(in srgb, var(--err, #c8293b) 16%, transparent)',
                    border: '1px solid color-mix(in srgb, var(--err, #c8293b) 45%, transparent)',
                    fontSize: 13, fontWeight: 800, color: 'var(--err, #c8293b)',
                  }}
                >
                  ⚡ СРОЧНО!!!! — счёт помечен инициатором
                </div>
              )}
              {pay.is_paused && (
                <div
                  className="rounded-2xl px-3.5 py-2.5"
                  style={{
                    background: 'color-mix(in srgb, var(--gold) 14%, transparent)',
                    border: '1px solid color-mix(in srgb, var(--gold) 40%, transparent)',
                    fontSize: 12.5, lineHeight: 1.4, wordBreak: 'break-word',
                  }}
                >
                  <span style={{ fontWeight: 800, color: 'var(--gold)' }}>⏸ На паузе</span>
                  {pay.pause_reason ? <> — {pay.pause_reason}</> : null}
                  <p style={{ fontSize: 11, color: 'var(--text-tertiary)', marginTop: 4 }}>
                    Согласовать нельзя, пока инициатор не снимет паузу.
                  </p>
                </div>
              )}
              {isRequest && (
                <div className="rounded-2xl px-4 py-3" style={{ background: 'color-mix(in srgb, #7c3aed 12%, var(--bg-surface))', border: '0.5px solid color-mix(in srgb, #7c3aed 35%, transparent)' }}>
                  <p style={{ fontSize: 12.5, fontWeight: 700, color: 'var(--text-primary)' }}>Это заявка, не счёт</p>
                  <p style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginTop: 2 }}>
                    Согласование суммы. В бухгалтерию не уйдёт, пока инициатор не приложит счёт.
                  </p>
                </div>
              )}
              {/* Сумма и статус — крупно, первое, что смотрит директор */}
              <div className="rounded-2xl px-4 py-3" style={{ background: 'var(--bg-surface-alt)' }}>
                <p style={{ fontSize: 11.5, color: 'var(--text-tertiary)', textTransform: 'uppercase', letterSpacing: '.05em' }}>{isRequest ? 'По заявке' : 'К оплате'}</p>
                <p style={{ fontSize: 26, fontWeight: 800, color: 'var(--text-primary)', lineHeight: 1.15, marginTop: 2 }}>
                  {formatMoney(Number(pay.amount || 0))}
                </p>
                <div className="flex items-center gap-2 mt-1.5 flex-wrap">
                  {pay.status_label && (
                    <span className="px-2 py-0.5 rounded-full" style={{ fontSize: 11, fontWeight: 700, background: 'var(--soft-value)', color: 'var(--on-soft-value)' }}>
                      {pay.status_label}
                    </span>
                  )}
                  {ttlBadge(pay.approval_expires_at)}
                </div>
              </div>

              {/* D-561 (14.12.2026, заказчик): «будет ли видно директором, что
                  его уже согласовывали ранее, что это переделка». Раньше
                  переподача стирала прошлое решение и счёт приходил как новый.
                  Баннер стоит ДО реквизитов: это первое, что должен понять
                  директор, открывая счёт повторно. */}
              {pay.is_resubmit && (
                <div
                  className="rounded-2xl px-3.5 py-3"
                  style={{
                    background: 'color-mix(in srgb, var(--gold) 12%, transparent)',
                    border: '0.5px solid color-mix(in srgb, var(--gold) 34%, transparent)',
                    borderLeftWidth: 3,
                    borderLeftColor: 'var(--gold)',
                  }}
                >
                  <p style={{ fontSize: 12, fontWeight: 800, color: 'var(--gold)', marginBottom: 4 }}>
                    ↻ ПЕРЕДЕЛКА{pay.resubmit_count > 1 ? ` (${pay.resubmit_count}-й раз)` : ''}
                  </p>
                  {pay.prev_approved_label ? (
                    <p style={{ fontSize: 12.5, lineHeight: 1.45, color: 'var(--text-primary)' }}>
                      Ранее счёт уже согласовывали: <b>{pay.prev_approved_short || pay.prev_approved_name}</b>
                      {pay.prev_approved_at ? ` · ${new Date(pay.prev_approved_at).toLocaleDateString('ru-RU')}` : ''}.
                      Сейчас он подан заново после возврата.
                    </p>
                  ) : (
                    <p style={{ fontSize: 12.5, lineHeight: 1.45, color: 'var(--text-primary)' }}>
                      Счёт подан заново после возврата на доработку.
                    </p>
                  )}
                  {pay.prev_return_comment ? (
                    <p style={{ fontSize: 11.5, lineHeight: 1.45, color: 'var(--text-secondary)', marginTop: 5 }}>
                      Причина возврата: {pay.prev_return_comment}
                      {pay.prev_return_by_name ? ` (${pay.prev_return_by_name})` : ''}
                    </p>
                  ) : null}
                  {pay.prev_dir_comment ? (
                    <p style={{ fontSize: 11.5, lineHeight: 1.45, color: 'var(--text-tertiary)', marginTop: 4 }}>
                      Записка при прошлом согласовании: {pay.prev_dir_comment}
                    </p>
                  ) : null}
                </div>
              )}

              {/* D-561: ОБС — оплата через отдельный банковский счёт. Директор
                  видит способ оплаты и письмо-основание до решения, а не после. */}
              {pay.is_obs && (
                <div
                  className="rounded-2xl px-3.5 py-3"
                  style={{
                    background: 'color-mix(in srgb, #7c3aed 10%, transparent)',
                    border: '0.5px solid color-mix(in srgb, #7c3aed 30%, transparent)',
                    borderLeftWidth: 3,
                    borderLeftColor: '#7c3aed',
                  }}
                >
                  <p style={{ fontSize: 12, fontWeight: 800, color: '#7c3aed', marginBottom: 4 }}>
                    ОБС · оплата через отдельный банковский счёт
                  </p>
                  <p style={{ fontSize: 11.5, color: 'var(--text-secondary)', lineHeight: 1.4 }}>
                    Платёж идёт не с расчётного счёта — требуется письмо-основание.
                  </p>
                  {pay.has_obs_letter ? (
                    <div className="flex gap-2 mt-2.5">
                      <button
                        type="button"
                        className="spring-tap"
                        style={{
                          flex: 1, padding: '8px 10px', borderRadius: 10, fontSize: 12, fontWeight: 600,
                          background: 'color-mix(in srgb, #7c3aed 14%, transparent)',
                          border: '0.5px solid color-mix(in srgb, #7c3aed 35%, var(--border-norse))',
                          color: 'var(--text-primary)',
                        }}
                        onClick={async () => {
                          try {
                            await downloadProtected(
                              `/api/doc-registry/${pay.obs_letter_doc_id}/letter-file?format=docx`,
                              `Письмо-ОБС-${pay.invoice_number || pay.id}.docx`,
                            );
                          } catch (e) { toast.error(e?.message || 'Не удалось скачать Word'); }
                        }}
                      >
                        ⬇ Письмо Word
                      </button>
                      <button
                        type="button"
                        className="spring-tap"
                        style={{
                          flex: 1, padding: '8px 10px', borderRadius: 10, fontSize: 12, fontWeight: 600,
                          background: 'color-mix(in srgb, #7c3aed 14%, transparent)',
                          border: '0.5px solid color-mix(in srgb, #7c3aed 35%, var(--border-norse))',
                          color: 'var(--text-primary)',
                        }}
                        onClick={async () => {
                          try {
                            await downloadProtected(
                              `/api/doc-registry/${pay.obs_letter_doc_id}/letter-file`,
                              `Письмо-ОБС-${pay.invoice_number || pay.id}.pdf`,
                            );
                          } catch (e) { toast.error(e?.message || 'Не удалось скачать PDF'); }
                        }}
                      >
                        ⬇ Письмо PDF
                      </button>
                      <PrintButton
                        variant="icon"
                        label="Распечатать письмо PDF"
                        url={`/api/doc-registry/${pay.obs_letter_doc_id}/letter-file`}
                        fileName={`Письмо-ОБС-${pay.invoice_number || pay.id}.pdf`}
                        title={`Письмо-ОБС-${pay.invoice_number || pay.id}`}
                        style={{
                          width: 40, borderRadius: 10,
                          background: 'color-mix(in srgb, #7c3aed 14%, transparent)',
                          border: '0.5px solid color-mix(in srgb, #7c3aed 35%, var(--border-norse))',
                          color: 'var(--text-primary)',
                        }}
                      />
                    </div>
                  ) : (
                    <p style={{ fontSize: 11, color: 'var(--text-tertiary)', marginTop: 5 }}>
                      Письмо ещё не сформировано
                      {pay.obs_letter_status === 'generating' ? ' (формируется)' : ''}.
                    </p>
                  )}
                </div>
              )}

              {/* D-564 (02.12.2026, заказчик): «инициатор может написать
                  комментарий директору — зачем оплачивать этот счёт».
                  Показываем ОТДЕЛЬНОЙ выделенной плашкой над реквизитами:
                  директор должен прочитать объяснение, а не искать его
                  в общем списке полей. */}
              {pay.initiator_note ? (
                <div
                  className="rounded-2xl px-3.5 py-3"
                  style={{
                    background: 'color-mix(in srgb, var(--blue-fill) 10%, transparent)',
                    borderLeft: '3px solid var(--blue-fill)',
                    border: '0.5px solid color-mix(in srgb, var(--blue-fill) 26%, transparent)',
                    borderLeftWidth: 3,
                  }}
                >
                  <p style={{ fontSize: 11, fontWeight: 700, color: 'var(--blue-fill)', marginBottom: 4 }}>
                    ✍️ Комментарий инициатора
                  </p>
                  <p style={{
                    fontSize: 13.5, lineHeight: 1.45, color: 'var(--text-primary)',
                    whiteSpace: 'pre-wrap', wordBreak: 'break-word',
                  }}>
                    {pay.initiator_note}
                  </p>
                </div>
              ) : null}

              {/* 04.12.2026 (заказчик): «инициатор может написать комментарий
                  бухгалтеру… бухгалтер увидит баннер». Директору тоже полезно:
                  он видит, о чём попросили бухгалтерию, и решает с учётом этого. */}
              {pay.initiator_buh_note ? (
                <div
                  className="rounded-2xl px-3.5 py-3"
                  style={{
                    background: 'color-mix(in srgb, var(--gold) 10%, transparent)',
                    border: '0.5px solid color-mix(in srgb, var(--gold) 26%, transparent)',
                    borderLeftWidth: 3,
                    borderLeftColor: 'var(--gold)',
                  }}
                >
                  <p style={{ fontSize: 11, fontWeight: 700, color: 'var(--gold)', marginBottom: 4 }}>
                    ✎ Инициатор написал бухгалтерии
                  </p>
                  <p style={{
                    fontSize: 13.5, lineHeight: 1.45, color: 'var(--text-primary)',
                    whiteSpace: 'pre-wrap', wordBreak: 'break-word',
                  }}>
                    {pay.initiator_buh_note}
                  </p>
                  {pay.initiator_buh_note_reply ? (
                    <p style={{
                      marginTop: 8, paddingTop: 8, fontSize: 12.5, lineHeight: 1.45,
                      color: 'var(--text-secondary)', borderTop: '0.5px solid var(--border-norse)',
                    }}>
                      <b>Ответ бухгалтерии:</b> {pay.initiator_buh_note_reply}
                    </p>
                  ) : null}
                </div>
              ) : null}

              {/* 04.12.2026 (заказчик): «ни инициатор ни директор не видят
                  платёжки». У оплаченного счёта показываем документ, которым
                  заплатили: подпись ПП, кто/когда и кнопка открыть. */}
              {(pay.status === 'paid' || pay.payment_status === 'paid') ? (
                <div
                  className="rounded-2xl px-3.5 py-3"
                  style={{
                    background: 'color-mix(in srgb, var(--green) 8%, transparent)',
                    border: '0.5px solid color-mix(in srgb, var(--green) 26%, transparent)',
                    borderLeftWidth: 3,
                    borderLeftColor: 'var(--green)',
                  }}
                >
                  <p style={{ fontSize: 11, fontWeight: 700, color: 'var(--green)', marginBottom: 4 }}>
                    ✓ Оплата
                  </p>
                  <p style={{ fontSize: 13.5, fontWeight: 600, color: 'var(--text-primary)' }}>
                    {pay.pp_label || 'Оплачено'}
                    {(pay.paid_by_name || pay.paid_at) ? (
                      <span style={{ fontWeight: 400, fontSize: 11.5, color: 'var(--text-tertiary)' }}>
                        {' · '}{pay.paid_by_name || ''}
                        {pay.paid_by_name && pay.paid_at ? ' · ' : ''}
                        {pay.paid_at ? String(pay.paid_at).slice(0, 16).replace('T', ' ') : ''}
                      </span>
                    ) : null}
                  </p>
                  {pay.payment_comment ? (
                    <p style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 4 }}>
                      {pay.payment_comment}
                    </p>
                  ) : null}
                  {(pay.has_pp_file || pay.pp_file_url) ? (
                    <button
                      type="button"
                      onClick={() => setProofOpen(true)}
                      className="spring-tap mt-2"
                      style={{
                        padding: '9px 12px', borderRadius: 11, fontSize: 12.5, fontWeight: 600,
                        background: 'color-mix(in srgb, var(--green) 14%, transparent)',
                        border: '0.5px solid color-mix(in srgb, var(--green) 35%, var(--border-norse))',
                        color: 'var(--text-primary)',
                      }}
                    >
                      Открыть платёжку
                    </button>
                  ) : (
                    <p style={{ fontSize: 11.5, color: 'var(--text-tertiary)', marginTop: 4 }}>
                      Оплачено без платёжного поручения
                    </p>
                  )}
                </div>
              ) : null}
              <div className="rounded-2xl overflow-hidden" style={{ border: '0.5px solid var(--border-norse)' }}>
                {rows.map(([label, value], i) => (
                  <div
                    key={label}
                    className="flex items-start justify-between gap-3 px-3.5 py-2.5"
                    style={{ borderTop: i ? '0.5px solid var(--border-norse)' : 'none' }}
                  >
                    <span style={{ fontSize: 12.5, color: 'var(--text-tertiary)', flexShrink: 0 }}>{label}</span>
                    <span style={{ fontSize: 13.5, color: 'var(--text-primary)', textAlign: 'right', fontWeight: 600 }}>
                      {value || '—'}
                    </span>
                  </div>
                ))}
              </div>

              {/* Позиции счёта */}
              {lines.length > 0 && (
                <div className="rounded-2xl px-3.5 py-3" style={{ background: 'var(--bg-surface-alt)' }}>
                  <p style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--text-secondary)', marginBottom: 8 }}>
                    Позиции ({lines.length})
                  </p>
                  <div className="flex flex-col gap-1.5">
                    {lines.slice(0, 12).map((l, i) => (
                      <div key={i} className="flex items-start justify-between gap-2">
                        <span style={{ fontSize: 12.5, color: 'var(--text-primary)' }} className="min-w-0 truncate">
                          {l.name || l.title || l.description || `Позиция ${i + 1}`}
                        </span>
                        <span style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--text-secondary)', flexShrink: 0 }}>
                          {l.sum != null ? formatMoney(Number(l.sum)) : (l.amount != null ? formatMoney(Number(l.amount)) : '')}
                        </span>
                      </div>
                    ))}
                    {lines.length > 12 && (
                      <span style={{ fontSize: 11.5, color: 'var(--text-tertiary)' }}>и ещё {lines.length - 12}…</span>
                    )}
                  </div>
                </div>
              )}

              {/* Файл счёта: превью на месте, без ухода в новую вкладку */}
              {pay.has_file ? (
                <button
                  type="button"
                  onClick={() => setPreviewOpen(true)}
                  className="w-full flex items-center justify-between rounded-2xl px-4 py-3 spring-tap"
                  style={{ background: 'var(--bg-elevated)', border: '0.5px solid var(--border-norse)' }}
                >
                  <span className="flex items-center gap-2" style={{ fontSize: 14, fontWeight: 600, color: 'var(--text-primary)' }}>
                    <FileText size={17} style={{ color: 'var(--blue-fill)' }} />
                    {pay.file_name || 'Открыть счёт'}
                  </span>
                  <span className="flex items-center gap-1" style={{ fontSize: 12.5, color: 'var(--blue-fill)', fontWeight: 600 }}>
                    Просмотр <ChevronRight size={15} />
                  </span>
                </button>
              ) : (
                <div className="rounded-2xl px-4 py-3" style={{ background: 'var(--bg-elevated)', border: '0.5px solid var(--border-norse)' }}>
                  <span style={{ fontSize: 13, color: 'var(--text-tertiary)' }}>Файл к счёту не приложен</span>
                </div>
              )}

              {/* Способ оплаты и комментарий бухгалтерии.
                  01.12.2026 (заказчик): директор решает это В МОМЕНТ
                  согласования, а не бухгалтер потом. Инициатор мог поставить
                  галочку «оплатить через ОБС» — здесь директор её подтверждает
                  или снимает, и может написать записку бухгалтеру. */}
              {/* D-548: тот же баннер категории, что в списке. В деталке он нужен,
                  потому что директор решает ЗДЕСЬ и не должен возвращаться
                  в список, чтобы вспомнить, на что расход. */}
              {pay.spend && (
                <div
                  className="flex items-center flex-wrap rounded-2xl px-3.5 py-2.5"
                  style={{
                    gap: 6,
                    background: `color-mix(in srgb, ${spendTone(pay.spend.code)} 11%, var(--bg-surface-alt))`,
                    borderLeft: `3px solid ${spendTone(pay.spend.code)}`,
                  }}
                >
                  <span style={{ fontSize: 13, fontWeight: 800, color: spendTone(pay.spend.code) }}>
                    {spendIcon(pay.spend.code)} {pay.spend.label}
                  </span>
                  {pay.spend.detail && (
                    <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>· {pay.spend.detail}</span>
                  )}
                  {pay.responsible && (
                    <span style={{ fontSize: 11, color: 'var(--text-tertiary)', marginLeft: 'auto' }}>
                      {pay.responsible_role || ''}: {pay.responsible}
                    </span>
                  )}
                </div>
              )}

              {!readOnly && (
              <>
              <div className="rounded-2xl px-3.5 py-3" style={{ background: 'var(--bg-surface-alt)' }}>
                <p style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--text-secondary)', marginBottom: 8 }}>Как платим</p>
                <div className="flex gap-2">
                  {[['obs', 'Через ОБС'], ['regular', 'С расчётного счёта']].map(([v, label]) => (
                    <button
                      key={v}
                      type="button"
                      onClick={() => setPaySource(v)}
                      className="spring-tap flex-1"
                      style={{
                        minHeight: 40, borderRadius: 12, fontSize: 13, fontWeight: 700,
                        background: paySource === v ? 'var(--blue-fill)' : 'var(--bg-elevated)',
                        color: paySource === v ? 'var(--text-on-accent)' : 'var(--text-secondary)',
                        border: '0.5px solid var(--border-norse)',
                      }}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                {invoice?.initiator_obs_wanted && paySource !== 'obs' && (
                  <p style={{ fontSize: 11, color: 'var(--text-tertiary)', marginTop: 6, lineHeight: 1.35 }}>
                    Инициатор просил оплатить через ОБС. Выбор выше — окончательный.
                  </p>
                )}
                {invoice?.initiator_obs_wanted && paySource === 'obs' && (
                  <p style={{ fontSize: 11, color: 'var(--text-tertiary)', marginTop: 6, lineHeight: 1.35 }}>
                    Подтверждаете просьбу инициатора — оплата через ОБС.
                  </p>
                )}
              </div>

              <div className="rounded-2xl px-3.5 py-3" style={{ background: 'var(--bg-surface-alt)' }}>
                <p style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--text-secondary)', marginBottom: 6 }}>Комментарий для бухгалтерии</p>
                <textarea
                  value={dirNote}
                  onChange={(e) => setDirNote(e.target.value.slice(0, 2000))}
                  placeholder="Необязательно. Увидит бухгалтер на оплате."
                  rows={2}
                  style={{
                    width: '100%', borderRadius: 10, padding: '9px 11px', fontSize: 13,
                    background: 'var(--bg-elevated)', color: 'var(--text-primary)',
                    border: '0.5px solid var(--border-norse)', resize: 'vertical',
                    fontFamily: 'inherit', lineHeight: 1.4,
                  }}
                />
              </div>
              </>
              )}

              {/* D-546 (01.12.2026, заказчик): «проверь, что убрал у директора
                  выбор оплаты отложенная или сразу» — УБРАН.
                  Срочность задаёт инициатор и срок в счёте; директор решает
                  «платим или нет» и «через ОБС или с РС». Выбор срока у него
                  создавал лишний вопрос на каждом счёте. */}

              {/* Действия. В режиме просмотра (счёт уже одобрен) кнопок нет —
                  вместо них понятная подпись, чтобы не искать, почему нельзя
                  нажать. Решение принято, дальше счёт ведёт бухгалтерия. */}
              {readOnly ? (
                <div
                  className="rounded-2xl px-4 py-3"
                  style={{ background: 'var(--bg-surface-alt)', border: '0.5px solid var(--border-norse)' }}
                >
                  <p style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-secondary)' }}>
                    Счёт согласован
                  </p>
                  <p style={{ fontSize: 11.5, color: 'var(--text-tertiary)', marginTop: 3, lineHeight: 1.4 }}>
                    Ждёт оплаты бухгалтерией. Изменения здесь недоступны.
                  </p>
                </div>
              ) : confirmAsk ? (
                /* D-544 (01.12.2026, заказчик): «после нажатия Согласовать —
                   баннер "точно согласовать", чтобы случайно не нажать.
                   То же для возврата». Баннер ЗАМЕНЯЕТ кнопки, а не висит над
                   ними: промах пальцем по «Согласовать» больше не отправляет
                   запрос, нужно осознанно нажать вторую кнопку. */
                <div
                  className="rounded-2xl px-4 py-3.5"
                  role="alertdialog"
                  aria-live="assertive"
                  style={{
                    background: confirmAsk.action === 'reject'
                      ? 'color-mix(in srgb, var(--red) 9%, var(--bg-surface))'
                      : 'color-mix(in srgb, var(--ok) 9%, var(--bg-surface))',
                    border: `0.5px solid ${confirmAsk.action === 'reject'
                      ? 'color-mix(in srgb, var(--red) 34%, var(--border-norse))'
                      : 'color-mix(in srgb, var(--ok) 34%, var(--border-norse))'}`,
                  }}
                >
                  <p style={{ fontSize: 14.5, fontWeight: 800, color: 'var(--text-primary)', lineHeight: 1.3 }}>
                    {confirmAsk.action === 'reject' ? 'Точно вернуть счёт на доработку?' : 'Точно согласовать этот счёт?'}
                  </p>
                  <p style={{ fontSize: 12.5, color: 'var(--text-secondary)', marginTop: 5, lineHeight: 1.4 }}>
                    {pay.supplier_name || 'Счёт'} · {formatMoney(pay.amount)} ₽
                  </p>
                  <p style={{ fontSize: 11.5, color: 'var(--text-tertiary)', marginTop: 3, lineHeight: 1.4 }}>
                    {confirmAsk.action === 'reject'
                      ? 'Уйдёт инициатору с вашей причиной. Пока он не исправит, оплаты не будет.'
                      : `Пойдёт бухгалтерии на оплату ${paySource === 'obs' ? 'через ОБС' : 'с расчётного счёта'}. Вернуть в очередь директора из интерфейса нельзя.`}
                  </p>
                  <div className="flex gap-2" style={{ marginTop: 11 }}>
                    <button
                      type="button"
                      onClick={() => onDecide(pay.id, confirmAsk.action)}
                      disabled={busy}
                      className="spring-tap flex-1"
                      style={{
                        minHeight: 46, borderRadius: 13, fontSize: 14, fontWeight: 800,
                        background: confirmAsk.action === 'reject' ? 'var(--red)' : 'var(--ok)',
                        color: confirmAsk.action === 'reject' ? 'var(--on-red, #fff)' : 'var(--on-ok)',
                        border: 'none', opacity: busy ? 0.6 : 1,
                      }}
                    >
                      {confirmAsk.action === 'reject' ? 'Да, вернуть' : 'Да, согласовать'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmAsk(null)}
                      disabled={busy}
                      className="spring-tap flex-1"
                      style={{
                        minHeight: 46, borderRadius: 13, fontSize: 14, fontWeight: 700,
                        background: 'var(--bg-elevated)', color: 'var(--text-secondary)',
                        border: '0.5px solid var(--border-norse)',
                      }}
                    >
                      Отмена
                    </button>
                  </div>
                </div>
              ) : (
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setConfirmAsk({ action: 'approve' })}
                  disabled={busy || !!pay.is_paused}
                  title={pay.is_paused ? 'Счёт на паузе инициатора' : undefined}
                  className="spring-tap flex-1"
                  style={{
                    minHeight: 48, borderRadius: 14, fontSize: 14.5, fontWeight: 800,
                    background: 'var(--ok)', color: 'var(--on-ok)', border: 'none',
                    opacity: (busy || pay.is_paused) ? 0.45 : 1,
                  }}
                >
                  Согласовать
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmAsk({ action: 'reject' })}
                  disabled={busy || !!pay.is_paused}
                  title={pay.is_paused ? 'Счёт на паузе инициатора' : undefined}
                  className="spring-tap flex-1"
                  style={{
                    minHeight: 48, borderRadius: 14, fontSize: 14.5, fontWeight: 700,
                    background: 'var(--bg-elevated)', color: 'var(--text-secondary)',
                    border: '0.5px solid var(--border-norse)', opacity: busy ? 0.6 : 1,
                  }}
                >
                  Вернуть
                </button>
              </div>
              )}
            </>
          )}
        </div>
      </BottomSheet>

      {/* Вьюер файла поверх деталки */}
      <DocumentPreviewSheet
        open={previewOpen}
        onClose={() => setPreviewOpen(false)}
        title={pay.file_name || `Счёт #${pay.id}`}
        subtitle={pay.supplier_name}
        fileName={pay.file_name || `invoice-${pay.id}.pdf`}
        fileUrl={fileUrl}
        previewUrl={previewUrl}
      />

      {/* 04.12.2026: платёжка директору (тот же вьюер, другой эндпоинт). */}
      <DocumentPreviewSheet
        open={proofOpen}
        onClose={() => setProofOpen(false)}
        title="Платёжное поручение"
        fileName={pay.pp_file_name || 'платёжка'}
        fileUrl={pay.pp_file_url || (pay.has_pp_file ? `/api/payment-invoices/${pay.id}/pp-file` : undefined)}
      />
    </>
  );
}

/* ══════════════════════════════════════════════════════════════
   19.10.2026: секция «К оплате» на вкладке «Счета».
   Одобрено директором → у бухгалтерии, деньги ещё не перечислены.
   Данные: GET /api/payment-invoices?status=pending_payment
   (тот же срез, что toExecute.invoices в /director-summary/queues).
   ══════════════════════════════════════════════════════════════ */
/**
 * InvoicesToPaySection — счета, ОДОБРЕННЫЕ директором и ждущие оплаты.
 *
 * ДЕФЕКТ, который здесь исправлен (27.10.2026). Заказчик: «счета, которые уже
 * согласованы и стоят к оплате, я не могу открыть». Причина: этот блок выводил
 * строки как простой `<div>` БЕЗ обработчика — ни клика, ни деталки. Директор
 * видел поставщика и сумму, но не мог посмотреть реквизиты, позиции и файл.
 *
 * Теперь карточка открывается в том же `InvoiceDetailSheet`, что и счета на
 * согласовании, но в режиме ПРОСМОТРА (`readOnly`): решение уже принято,
 * поэтому кнопки «Согласовать»/«Вернуть» и выбор срока оплаты не показываем.
 */
function InvoicesToPaySection({ list, onOpen, highlight = false }) {
  const [q, setQ] = useState('');
  if (!list || !list.length) {
    if (!highlight) return null;
    return (
      <div className="rounded-2xl px-4 py-5 text-center" style={{ border: '0.5px solid var(--border-norse)' }}>
        <p style={{ fontSize: 14, fontWeight: 650, color: 'var(--text-primary)' }}>Нет согласованных счетов</p>
        <p style={{ fontSize: 12, color: 'var(--text-tertiary)', marginTop: 4 }}>
          Сюда попадают только уже одобренные — ждут оплаты бухгалтерией.
        </p>
      </div>
    );
  }
  const filtered = (() => {
    const needle = String(q || '').trim().toLowerCase();
    if (!needle) return list;
    return list.filter((inv) => [inv.supplier_name, inv.invoice_number, inv.initiator_name, inv.basis_text]
      .filter(Boolean).some((v) => String(v).toLowerCase().includes(needle)));
  })();
  const total = filtered.reduce((s, x) => s + Number(x.amount || 0), 0);
  return (
    <div className="flex flex-col gap-2 mt-3">
      <div
        className="px-1 flex items-center gap-2 flex-wrap"
        style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-secondary)' }}
      >
        <span
          style={{
            width: 7, height: 7, borderRadius: 999,
            background: 'var(--orange, #ff9f0a)', display: 'inline-block',
          }}
        />
        СОГЛАСОВАННЫЕ · {filtered.length}{filtered.length !== list.length ? ` из ${list.length}` : ''}
        <span style={{ fontWeight: 500, opacity: 0.7 }}>на {formatMoney(total)}</span>
      </div>
      <input
        type="search"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        placeholder="Контрагент, номер, инициатор…"
        className="rounded-xl px-3 py-2 text-[13px]"
        style={{
          background: 'var(--bg-elevated)', color: 'var(--text-primary)',
          border: '0.5px solid var(--border-norse)',
        }}
      />
      <p style={{ fontSize: 10.5, color: 'var(--text-tertiary)', padding: '0 4px' }}>
        Сверху — последние по дате согласования (до 100). Оплату проводит бухгалтерия.
      </p>
      {filtered.map((inv, i) => (
        <button
          key={inv.id || i}
          type="button"
          onClick={() => onOpen?.(inv)}
          className="rounded-2xl w-full text-left spring-tap"
          style={{
            background: 'color-mix(in srgb, var(--bg-surface) 92%, transparent)',
            border: '0.5px solid color-mix(in srgb, var(--orange, #ff9f0a) 35%, var(--border-norse))',
            padding: '12px 14px',
            animation: `fadeInUp var(--motion-normal) var(--ease-spring) ${i * 35}ms both`,
            cursor: 'pointer',
          }}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              {inv.is_urgent && (
                <div
                  className="inline-block"
                  style={{
                    marginBottom: 5, padding: '3px 8px', borderRadius: 6,
                    background: 'color-mix(in srgb, var(--err, #c8293b) 16%, transparent)',
                    fontSize: 11, fontWeight: 800, color: 'var(--err, #c8293b)',
                  }}
                >
                  ⚡ СРОЧНО!!!!
                </div>
              )}
              {inv.is_paused && (
                <div
                  style={{
                    marginBottom: 6, padding: '5px 9px', borderRadius: 8,
                    background: 'color-mix(in srgb, var(--gold) 14%, transparent)',
                    borderLeft: '3px solid var(--gold)',
                    fontSize: 11.5, fontWeight: 700, color: 'var(--gold)',
                    wordBreak: 'break-word',
                  }}
                >
                  ⏸ На паузе{inv.pause_reason ? `: ${String(inv.pause_reason).slice(0, 80)}` : ''}
                </div>
              )}
              <p style={{ fontSize: 14.5, fontWeight: 700, color: 'var(--text-primary)', lineHeight: 1.2 }}>
                {inv.supplier_name || `Счёт #${inv.id}`}
              </p>
              <p style={{ fontSize: 11, color: 'var(--text-tertiary)', marginTop: 2 }}>
                {inv.initiator_name ? `от ${String(inv.initiator_name).split(' ')[0]} · ` : ''}
                {inv.dir_approved_at
                  ? `согласован ${new Date(inv.dir_approved_at).toLocaleDateString('ru-RU')}`
                  : 'одобрен, ждёт оплаты'}
              </p>
              {inv.spend && (
                <p style={{ fontSize: 10.5, fontWeight: 700, marginTop: 3, color: spendColor(inv.spend.code) }}>
                  {spendIcon(inv.spend.code)} {inv.spend.label}
                  {inv.spend.detail ? ` · ${inv.spend.detail}` : ''}
                </p>
              )}
              <p className="inline-flex items-center gap-1.5" style={{
                fontSize: 11, fontWeight: 800, marginTop: 3,
                color: dueToneColor(inv.due_tone || 'none'),
              }}>
                <span style={{
                  width: 9, height: 9, borderRadius: '50%', flex: '0 0 auto',
                  background: dueToneColor(inv.due_tone || 'none'), display: 'inline-block',
                  boxShadow: '0 0 0 2.5px ' + dueToneColor(inv.due_tone || 'none') + '2E',
                }} />
                {formatPayDueForDir(inv)}
              </p>
            </div>
            <span className="flex items-center gap-1.5" style={{ flexShrink: 0 }}>
              <span style={{ fontSize: 15.5, fontWeight: 800, color: 'var(--text-primary)' }}>
                {formatMoney(Number(inv.amount || 0))}
              </span>
              <ChevronRight size={16} style={{ color: 'var(--text-tertiary)' }} />
            </span>
          </div>
        </button>
      ))}
      {!filtered.length && (
        <p style={{ fontSize: 12, color: 'var(--text-tertiary)', textAlign: 'center', padding: 12 }}>
          Ничего не найдено по фильтру
        </p>
      )}
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════
   V391: Вкладка «План» — планирование выплат на 1-е число
   ══════════════════════════════════════════════════════════════ */
function PlanTab({ plan }) {
  if (!plan) {
    return <div className="pb-4"><SkeletonList count={4} /></div>;
  }
  const rows = (plan.rows || []).filter((r) => Number(r.to_pay) > 0 || Number(r.max_amount) > 0);
  const totalToPay = rows.reduce((s, r) => s + Number(r.to_pay || 0), 0);
  const approvedSum = rows.filter((r) => r.approved).reduce((s, r) => s + Number(r.to_transfer || 0), 0);
  const approvedCnt = rows.filter((r) => r.approved).length;

  return (
    <div className="flex flex-col gap-2 pb-4">
      <div
        className="rounded-2xl px-4 py-3"
        style={{
          background: 'linear-gradient(135deg, color-mix(in srgb, var(--blue) 12%, var(--bg-surface)), var(--bg-surface))',
          border: '0.5px solid color-mix(in srgb, var(--blue) 28%, var(--border-norse))',
        }}
      >
        <p style={{ fontSize: 11, fontWeight: 700, letterSpacing: 0.6, textTransform: 'uppercase', color: 'var(--text-tertiary)' }}>
          К выплате всего · {rows.length} чел.
        </p>
        <p style={{ fontSize: 26, fontWeight: 800, color: 'var(--text-primary)', lineHeight: 1.1, marginTop: 2 }}>
          {formatMoney(totalToPay)}
        </p>
        <div className="mt-2">
          <div className="flex justify-between" style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
            <span>Согласовано</span>
            <span><b style={{ color: 'var(--green)' }}>{formatMoney(approvedSum)}</b> · {approvedCnt}/{rows.length}</span>
          </div>
          <div style={{ height: 6, borderRadius: 3, background: 'color-mix(in srgb, var(--text-tertiary) 20%, transparent)', marginTop: 6, overflow: 'hidden' }}>
            <div style={{ height: '100%', width: `${rows.length ? Math.round(approvedCnt / rows.length * 100) : 0}%`, background: 'var(--green)', borderRadius: 3, transition: 'width 300ms ease' }} />
          </div>
        </div>
      </div>

      {rows.length === 0 ? (
        <EmptyState
          icon={Wallet}
          iconColor="var(--gold)"
          iconBg="color-mix(in srgb, var(--gold) 10%, transparent)"
          title="Нет данных за период"
          description="План появится после закрытия табеля"
        />
      ) : (
        rows.slice(0, 40).map((r, i) => (
          <div
            key={r.employee_id}
            className="rounded-2xl"
            style={{
              background: r.approved
                ? 'color-mix(in srgb, var(--green) 8%, var(--bg-surface))'
                : 'color-mix(in srgb, var(--bg-surface) 92%, transparent)',
              border: r.approved
                ? '0.5px solid color-mix(in srgb, var(--green) 32%, var(--border-norse))'
                : '0.5px solid var(--border-norse)',
              padding: '12px 14px',
              animation: `fadeInUp var(--motion-normal) var(--ease-spring) ${i * 25}ms both`,
            }}
          >
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <p style={{ fontSize: 14.5, fontWeight: 700, color: 'var(--text-primary)', lineHeight: 1.2 }}>
                  {(r.fio || '—').split(' ').slice(0, 2).join(' ')}
                </p>
                <p style={{ fontSize: 11, color: 'var(--text-tertiary)', marginTop: 2 }}>
                  {r.is_self_employed ? 'СЗ' : r.is_officially_employed ? 'НДФЛ +15%' : 'Наличные'}
                  {r.is_self_employed && r.se_remaining != null ? ` · лимит свободно ${formatMoney(r.se_remaining, { short: true })}` : ''}
                </p>
              </div>
              <div style={{ textAlign: 'right' }}>
                <p style={{ fontSize: 15, fontWeight: 800, color: 'var(--text-primary)' }}>{formatMoney(r.to_pay)}</p>
                <p style={{ fontSize: 11, color: 'var(--gold)' }}>макс. {formatMoney(r.max_amount, { short: true })}</p>
              </div>
            </div>
          </div>
        ))
      )}
      {rows.length > 40 && (
        <p style={{ textAlign: 'center', fontSize: 12, color: 'var(--text-tertiary)' }}>
          и ещё {rows.length - 40} получателей… (полный план — на десктопе)
        </p>
      )}
    </div>
  );
}

function MKV({ label, value, color, bold }) {
  return (
    <div className="flex justify-between" style={{ fontSize: 12.5 }}>
      <span style={{ color: 'var(--text-tertiary)' }}>{label}</span>
      <span style={{ color: color || 'var(--text-primary)', fontWeight: bold ? 700 : 600, fontVariantNumeric: 'tabular-nums' }}>{value}</span>
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════
   RequestCard — карточка заявки в списке
   ══════════════════════════════════════════════════════════════ */
function RequestCard({ req, index, onTap }) {
  const author =
    req.user_fio ||
    req.user_name ||
    req.author_fio ||
    req.author_name ||
    (req.user_login ? `@${req.user_login}` : '—');
  const amount = Number(req.amount || 0);

  // Сколько ждёт — раскраска
  const waitingMs = Date.now() - new Date(req.created_at || Date.now()).getTime();
  const waitingH = Math.floor(waitingMs / 3600000);
  const isUrgent = waitingH >= 24;

  return (
    <button
      onClick={onTap}
      className="dapr-card w-full text-left spring-tap"
      style={{
        background: 'color-mix(in srgb, var(--bg-surface) 92%, transparent)',
        backdropFilter: 'blur(8px)',
        WebkitBackdropFilter: 'blur(8px)',
        border: isUrgent
          ? '0.5px solid color-mix(in srgb, var(--red-soft) 30%, var(--border-norse))'
          : '0.5px solid var(--border-norse)',
        borderRadius: 16,
        padding: '14px 16px',
        animation: `fadeInUp var(--motion-normal) var(--ease-spring) ${index * 35}ms both`,
      }}
    >
      <div className="dapr-card-top flex items-start justify-between gap-2">
        <p
          className="dapr-card-author"
          style={{
            fontSize: 15, fontWeight: 700, color: 'var(--text-primary)',
            lineHeight: 1.2, minWidth: 0, flex: 1,
            overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
          }}
        >
          {author}
        </p>
        <div className="flex items-center gap-1.5 shrink-0">
          <span
            className="dapr-card-amount"
            style={{ fontSize: 16, fontWeight: 800, color: 'var(--gold)' }}
          >
            {formatMoney(amount, { short: true })}
          </span>
          <ChevronRight size={14} style={{ color: 'var(--text-tertiary)' }} />
        </div>
      </div>

      <div
        className="dapr-card-mid flex items-center gap-1.5 mt-1.5 flex-wrap"
        style={{ minHeight: 18 }}
      >
        <span
          className="dapr-cat"
          style={{
            display: 'inline-flex', alignItems: 'center', gap: 4,
            fontSize: 11, fontWeight: 600,
            padding: '2px 8px', borderRadius: 999,
            background: 'color-mix(in srgb, var(--blue) 10%, transparent)',
            color: 'var(--blue)',
          }}
        >
          <span style={{ fontSize: 13 }}>{getCategoryIcon(req.category)}</span>
          {getCategoryLabel(req.category)}
        </span>
        {req.purpose && (
          <span
            className="dapr-purpose"
            style={{
              fontSize: 12, color: 'var(--text-secondary)',
              overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
              maxWidth: 220,
            }}
          >
            · {req.purpose}
          </span>
        )}
      </div>

      <div
        className="dapr-card-bot flex items-center gap-1 mt-2"
        style={{ fontSize: 11, color: isUrgent ? 'var(--red)' : 'var(--text-tertiary)' }}
      >
        <Clock size={11} />
        <span style={{ fontWeight: isUrgent ? 700 : 500 }}>
          {relativeTime(req.created_at)}
        </span>
        {isUrgent && (
          <span style={{ marginLeft: 6, fontWeight: 700 }}>· ждёт {waitingH}ч</span>
        )}
      </div>
    </button>
  );
}

/* ══════════════════════════════════════════════════════════════
   RequestDetailSheet — BottomSheet с деталями + 3 кнопки
   ══════════════════════════════════════════════════════════════ */
function RequestDetailSheet({ req, cashBalance, busy, onAction, onClose }) {
  const author =
    req.user_fio ||
    req.user_name ||
    req.author_fio ||
    req.author_name ||
    (req.user_login ? `@${req.user_login}` : '—');

  const amount = Number(req.amount || 0);
  const cashAfter = cashBalance - amount;
  const willBeNegative = cashAfter < 0;

  const useSe = !!req.use_se_payee;

  return (
    <BottomSheet open onClose={onClose} title="Заявка на выдачу">
      <div className="dapr-detail flex flex-col gap-3 pb-4">
        {/* ── Поля ─────────────────────────────────────────── */}
        <div
          className="rounded-xl overflow-hidden"
          style={{ border: '0.5px solid var(--border-norse)' }}
        >
          <DKV label="Кто" value={author} />
          <DKV label="Тип" value={TYPE_LABELS[req.type] || req.type || '—'} />
          <DKV label="Сумма" value={formatMoney(amount)} valueColor="var(--gold)" valueBold />
          <DKV
            label="Категория"
            value={
              <span>
                <span style={{ marginRight: 6 }}>{getCategoryIcon(req.category)}</span>
                {getCategoryLabel(req.category)}
              </span>
            }
          />
          <DKV label="Назначение" value={req.purpose || '—'} multiline />
          {req.work_title && <DKV label="Проект" value={req.work_title} />}
          {req.created_at && <DKV label="Создано" value={relativeTime(req.created_at)} />}
        </div>

        {/* ── Пояснительная записка ────────────────────────── */}
        {req.cover_letter && (
          <div
            className="dapr-d-letter rounded-xl px-4 py-3"
            style={{
              background: 'color-mix(in srgb, var(--blue) 6%, var(--bg-surface))',
              border: '0.5px solid color-mix(in srgb, var(--blue) 20%, var(--border-norse))',
            }}
          >
            <p style={{ fontSize: 11, fontWeight: 700, letterSpacing: 0.6, color: 'var(--text-tertiary)', textTransform: 'uppercase', marginBottom: 4 }}>
              📝 Пояснительная записка
            </p>
            <p style={{ fontSize: 14, color: 'var(--text-primary)', whiteSpace: 'pre-wrap', lineHeight: 1.4 }}>
              {req.cover_letter}
            </p>
          </div>
        )}

        {/* ── Описание «Другое» ────────────────────────────── */}
        {req.category === 'other' && req.category_other_desc && (
          <div
            className="dapr-d-other rounded-xl px-4 py-3"
            style={{
              background: 'color-mix(in srgb, var(--gold) 6%, var(--bg-surface))',
              border: '0.5px solid color-mix(in srgb, var(--gold) 20%, var(--border-norse))',
            }}
          >
            <p style={{ fontSize: 11, fontWeight: 700, letterSpacing: 0.6, color: 'var(--text-tertiary)', textTransform: 'uppercase', marginBottom: 4 }}>
              «Другое» — описание
            </p>
            <p style={{ fontSize: 14, color: 'var(--text-primary)', whiteSpace: 'pre-wrap', lineHeight: 1.4 }}>
              {req.category_other_desc}
            </p>
          </div>
        )}

        {/* ── СЗ-перевод flag ─────────────────────────────── */}
        {useSe && (
          <div
            className="rounded-xl px-4 py-3 flex items-center gap-2"
            style={{
              background: 'color-mix(in srgb, var(--green) 8%, var(--bg-surface))',
              border: '0.5px solid color-mix(in srgb, var(--green) 25%, var(--border-norse))',
            }}
          >
            <span style={{ fontSize: 18 }}>💳</span>
            <div style={{ flex: 1 }}>
              <p style={{ fontSize: 13, color: 'var(--green)', fontWeight: 700 }}>
                Выдача через СЗ-перевод
              </p>
              <p style={{ fontSize: 11, color: 'var(--text-tertiary)', marginTop: 2 }}>
                Не из кассы — на лимит самозанятого
                {req.se_payee_fio && ` · ${req.se_payee_fio}`}
              </p>
            </div>
          </div>
        )}

        {/* ── Balance preview ─────────────────────────────── */}
        <div
          className={`dapr-balance-preview rounded-xl px-4 py-3 ${willBeNegative ? 'warn' : 'ok'}`}
          style={{
            background: willBeNegative
              ? 'color-mix(in srgb, var(--red-soft) 10%, var(--bg-surface))'
              : 'color-mix(in srgb, var(--green) 8%, var(--bg-surface))',
            border: willBeNegative
              ? '0.5px solid color-mix(in srgb, var(--red-soft) 30%, var(--border-norse))'
              : '0.5px solid color-mix(in srgb, var(--green) 20%, var(--border-norse))',
          }}
        >
          <div className="flex items-center justify-between gap-2">
            <div>
              <p style={{ fontSize: 11, color: 'var(--text-tertiary)', fontWeight: 600 }}>🏦 В кассе</p>
              <p style={{ fontSize: 15, fontWeight: 700, color: 'var(--text-primary)' }}>
                {formatMoney(cashBalance)}
              </p>
            </div>
            <span style={{ fontSize: 18, color: 'var(--text-tertiary)' }}>→</span>
            <div style={{ textAlign: 'right' }}>
              <p style={{ fontSize: 11, color: 'var(--text-tertiary)', fontWeight: 600 }}>После</p>
              <p
                style={{
                  fontSize: 15, fontWeight: 700,
                  color: willBeNegative ? 'var(--red)' : 'var(--green)',
                }}
              >
                {useSe ? formatMoney(cashBalance) /* СЗ не трогает кассу */ : formatMoney(cashAfter)}
              </p>
            </div>
          </div>
          {willBeNegative && !useSe && (
            <div className="error mt-2 flex items-center gap-1.5" style={{ color: 'var(--red)', fontSize: 12, fontWeight: 600 }}>
              <AlertTriangle size={13} /> Не хватит в кассе!
            </div>
          )}
        </div>

        {/* ── Действия ────────────────────────────────────── */}
        <div className="dapr-actions flex flex-col gap-2 mt-1">
          <button
            className="dapr-btn dapr-approve"
            onClick={() => onAction('approve')}
            disabled={busy}
            style={{
              minHeight: 56,
              borderRadius: 16,
              fontSize: 16,
              fontWeight: 700,
              background: 'color-mix(in srgb, var(--green) 18%, transparent)',
              color: 'var(--green)',
              border: '0.5px solid color-mix(in srgb, var(--green) 30%, var(--border-norse))',
              display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8,
              opacity: busy ? 0.6 : 1,
              transition: 'opacity var(--motion-fast)',
            }}
          >
            <Check size={20} /> Одобрить
          </button>

          <button
            className="dapr-btn dapr-question"
            onClick={() => onAction('question')}
            disabled={busy}
            style={{
              minHeight: 56,
              borderRadius: 16,
              fontSize: 16,
              fontWeight: 700,
              background: 'color-mix(in srgb, var(--blue) 14%, transparent)',
              color: 'var(--blue)',
              border: '0.5px solid color-mix(in srgb, var(--blue) 28%, var(--border-norse))',
              display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8,
              opacity: busy ? 0.6 : 1,
            }}
          >
            <MessageCircle size={20} /> Уточнить
          </button>

          <button
            className="dapr-btn dapr-reject"
            onClick={() => onAction('reject')}
            disabled={busy}
            style={{
              minHeight: 56,
              borderRadius: 16,
              fontSize: 16,
              fontWeight: 700,
              background: 'color-mix(in srgb, var(--red-soft) 14%, transparent)',
              color: 'var(--red)',
              border: '0.5px solid color-mix(in srgb, var(--red-soft) 28%, var(--border-norse))',
              display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8,
              opacity: busy ? 0.6 : 1,
            }}
          >
            <XIcon size={20} /> Отказать
          </button>
        </div>
      </div>
    </BottomSheet>
  );
}

/* ── Маленький KV-ряд ──────────────────────────────────────── */
function DKV({ label, value, valueColor, valueBold, multiline }) {
  return (
    <div
      className="dapr-d-kv px-4 py-3"
      style={{
        background: 'var(--bg-surface)',
        borderBottom: '0.5px solid var(--border-norse)',
        display: 'flex',
        justifyContent: 'space-between',
        alignItems: multiline ? 'flex-start' : 'center',
        gap: 12,
      }}
    >
      <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-tertiary)', textTransform: 'uppercase', letterSpacing: 0.4, whiteSpace: 'nowrap' }}>
        {label}
      </span>
      <span
        style={{
          fontSize: 14,
          color: valueColor || 'var(--text-primary)',
          fontWeight: valueBold ? 700 : 500,
          textAlign: 'right',
          whiteSpace: multiline ? 'pre-wrap' : 'normal',
          wordBreak: 'break-word',
        }}
      >
        {value}
      </span>
    </div>
  );
}
