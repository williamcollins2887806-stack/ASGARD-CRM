import { useState, useEffect, useCallback, useMemo } from 'react';
import {
  Inbox, Receipt, Plus, ChevronRight, RefreshCw, Clock, CheckCircle2,
  AlertCircle, PackageOpen, Wallet, Building2, FileText, Camera, Upload, Trash2,
  RotateCcw
} from 'lucide-react';
import { toast } from 'sonner';
import { PageShell } from '@/components/layout/PageShell';
import { PullToRefresh } from '@/components/shared/PullToRefresh';
import { EmptyState } from '@/components/shared/EmptyState';
import { SkeletonList } from '@/components/shared/SkeletonKit';
import { BottomSheet } from '@/components/shared/BottomSheet';
import { DocumentPreviewSheet } from '@/components/shared/DocumentPreviewSheet';
import { PrintButton } from '@/components/shared/PrintButton';
import { useHaptic } from '@/hooks/useHaptic';
import { useAuthStore } from '@/stores/authStore';
import { api } from '@/api/client';
import { formatMoney } from '@/lib/utils';
import { downloadProtected } from '@/lib/fileDownload';
import { InvoiceUploadSheet } from './my-requests/InvoiceUploadSheet';

/**
 * D-369 (заказчик 23.10.2026): «Мои заявки» на мобильном — паритет с десктопом.
 * ═══════════════════════════════════════════════════════════════════════════
 * Десктопная страница `#/my-procurement` (public/assets/js/procurement-page.js)
 * имеет две вкладки: «Закупки» и «Счета на оплату». Здесь тот же состав:
 *
 *   • «Счета на согласование» — РАБОЧАЯ на 100%: загрузка пачки файлов,
 *     распознавание, правка всех полей, черновик, отправка директору,
 *     отслеживание этапа. Это ядро задачи: сотрудник должен отправить счёт
 *     с телефона, не подходя к ноутбуку.
 *   • «Заявки на закупку» — пока заглушка (как просил заказчик), но данные
 *     для неё уже приходят с сервера: когда раздел включат, менять API не надо.
 *
 * ДАННЫЕ. Один запрос `GET /api/my-requests` — он считает то же самое, что
 * десктопные `/payment-invoices/my` и `/procurement`. Клиентской склейки нет
 * намеренно: иначе списки разъедутся при первой же правке фильтра на десктопе.
 */

/** Этапы счёта — совпадают с бэкендом (services/my-invoices.js: stageOf). */
const STAGE_META = {
  draft: { label: 'Черновик', hint: 'Ещё не отправлен директору', icon: FileText, tone: 'var(--text-tertiary)' },
  dir: { label: 'У директора', hint: 'Ждёт решения', icon: Clock, tone: 'var(--gold)' },
  paused: { label: 'На паузе', hint: 'Согласование и оплата остановлены', icon: Clock, tone: 'var(--gold)' },
  invoice: { label: 'Ждёт счёт', hint: 'Заявка согласована — приложите счёт', icon: FileText, tone: '#7c3aed' },
  buh: { label: 'У бухгалтерии', hint: 'Согласован, ждёт оплаты', icon: Wallet, tone: 'var(--blue)' },
  paid: { label: 'Оплачен', hint: 'Платёж проведён', icon: CheckCircle2, tone: 'var(--green)' },
  rejected: { label: 'Возвращён', hint: 'Нужна доработка', icon: AlertCircle, tone: 'var(--red)' },
  rework: { label: 'Возвращён бухгалтерией', hint: 'Нужна доработка', icon: AlertCircle, tone: 'var(--red)' },
  expired: { label: 'В архиве', hint: 'Не согласован за 7 дней', icon: Inbox, tone: 'var(--text-tertiary)' },
  other: { label: 'В работе', hint: '', icon: Inbox, tone: 'var(--text-tertiary)' }
};

/** Фильтры-чипы по этапам. */
const STAGE_FILTERS = [
  { id: 'all', label: 'Все' },
  { id: 'urgent', label: 'Срочные' },
  { id: 'dir', label: 'У директора' },
  { id: 'buh', label: 'Ждут оплаты' },
  { id: 'draft', label: 'Черновики' },
  { id: 'paid', label: 'Оплачены' },
  // D-560: возвращённые директором и бухгалтерией — одним чипом. Раньше ключ
  // `rework` не существовал, и счёт, возвращённый бухгалтерией, попадал в
  // «В работе» — инициатор не находил его фильтром и не знал причину.
  { id: 'rejected', label: 'Возвращены', match: ['rejected', 'rework'] }
];

const TAB_KEY = 'my_requests_tab';

/**
 * Роли, которые на десктопе видят ВСЕ счета (`/my?all=1`), а не только свои.
 * Держим синхронно с `seesAllInvoices` в `src/services/my-invoices.js`:
 * сервер всё равно перепроверит, но клиент не должен просить лишнего.
 */
const PRIVILEGED_MOBILE_ROLES = new Set(['ADMIN', 'BUH', 'PROC', 'HEAD_PM', 'HEAD_TO',
  'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV']);

export default function MyRequests() {
  const haptic = useHaptic();
  const user = useAuthStore((s) => s.user);
  const role = user?.role;

  const [tab, setTab] = useState(() => {
    try { return sessionStorage.getItem(TAB_KEY) === 'purchases' ? 'purchases' : 'invoices'; } catch { return 'invoices'; }
  });
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState('all');
  const [detail, setDetail] = useState(null);       // выбранный счёт
  const [preview, setPreview] = useState(null);     // { id, title }
  // 04.12.2026: шторка просмотра платёжки (файл требует авторизации).
  const [proofOpen, setProofOpen] = useState(false);
  // uploadOpen: true — новый счёт; { draftId } — продолжить черновик;
  // { substituteId } — подмена счёта у бухгалтерии (V573).
  const [uploadOpen, setUploadOpen] = useState(false);
  const [reasonSheet, setReasonSheet] = useState(null); // { mode: 'pause'|'return', id }
  // V573: снятие паузы с просроченным сроком — своя шторка вместо window.prompt.
  const [unpauseFor, setUnpauseFor] = useState(null);

  const switchTab = (t) => {
    haptic.light();
    setTab(t);
    try { sessionStorage.setItem(TAB_KEY, t); } catch { /* приватный режим */ }
  };

  const load = useCallback(async ({ quiet = false } = {}) => {
    if (!quiet) setLoading(true);
    setError('');
    try {
      // D-369 (дефект, найденный верификатором): без `all=1` директор, главбух,
      // закупщик, HEAD_PM и ADMIN видели на мобилке «Счетов пока нет» — сервис
      // режет по created_by. На десктопе те же роли видят все счета
      // (procurement-page.js зовёт /my?all=1). Согласовывать и следить за
      // оплатой они обязаны и с телефона, поэтому просим тот же объём.
      const all = PRIVILEGED_MOBILE_ROLES.has(role) ? '?all=1' : '';
      const res = await api.get('/my-requests' + all);
      setData(res || null);
    } catch (e) {
      // 403 = нет доступа к разделу; это не «сбой сети», показываем честно.
      setError(e?.status === 403 ? 'Нет доступа к разделу' : (e?.message || 'Не удалось загрузить'));
      if (!quiet) toast.error(e?.message || 'Не удалось загрузить заявки');
    } finally {
      setLoading(false);
    }
  }, []);

  /* D-560 (12.12.2026): реестр возвращённых грузится отдельно и с серверным
     фильтром. Причина: у директора 261 счёт компании при лимите 200 —
     возвращённые просто не попадали в общую выборку, и «отдельного реестра»
     не получалось. Общий список остаётся как был, реестр его дополняет. */
  const [returned, setReturned] = useState({ items: [], total: 0 });
  const loadReturned = useCallback(async () => {
    try {
      const res = await api.get('/payment-invoices/returned');
      setReturned({ items: res?.items || [], total: res?.total || 0 });
    } catch { /* реестр не критичен для остальных вкладок */ }
  }, []);

  useEffect(() => { load(); loadReturned(); }, [load, loadReturned]);

  /* 15.12.2026 (заказчик): «счёт вернули, его удалили — он удалится из
     "Возвращённых" или останется мусорить?»
     Дефект был реальный: после удаления страница перезагружала ТОЛЬКО общий
     список (`load`), а реестр возвращённых (`returned`) оставался в памяти —
     удалённая строка висела в чипе «Возвращены» и в плитке «Возвращено» до
     перезагрузки страницы. Теперь любое действие, меняющее состав реестра
     (удаление, отзыв, переподача, приложение счёта), обновляет ОБА источника. */
  const reloadAll = useCallback(async () => {
    await Promise.all([load({ quiet: true }), loadReturned()]);
  }, [load, loadReturned]);

  /** Убрать счёт из локальных списков сразу, не дожидаясь ответа сети. */
  const forgetInvoice = useCallback((id) => {
    const n = Number(id);
    setReturned((cur) => {
      const prev = cur.items || [];
      const items = prev.filter((x) => Number(x.id) !== n);
      const removed = prev.length - items.length;
      return { items, total: Math.max(0, (Number(cur.total) || 0) - removed) };
    });
    // Общий список держим в том же состоянии: чип «Возвращены» склеивает реестр
    // с общей выборкой, и строка, оставшаяся там, вернулась бы на экран до
    // окончания reloadAll.
    setData((cur) => {
      if (!cur?.invoices?.items) return cur;
      const items = cur.invoices.items.filter((x) => Number(x.id) !== n);
      if (items.length === cur.invoices.items.length) return cur;
      return { ...cur, invoices: { ...cur.invoices, items } };
    });
  }, []);

  /* 04.12.2026: перечитать карточку счёта после правки записки бухгалтерии —
     иначе инициатор видел бы старый текст до перезагрузки страницы. */
  const reloadDetail = useCallback(async () => {
    if (!detail || !detail.id) return;
    try {
      const fr = await api.get(`/payment-invoices/${detail.id}`);
      if (fr) setDetail((cur) => ({ ...cur, ...fr }));
    } catch { /* карточка останется со старыми данными — не блокер */ }
  }, [detail]);

  const invoices = data?.invoices?.items || [];
  const kpi = data?.invoices?.kpi || {};
  const purchases = data?.purchases || { available: false, items: [] };

  const filtered = useMemo(() => {
    if (filter === 'all') return invoices;
    // D-576: чип «Срочные» — только помеченные срочными (метка инициатора).
    if (filter === 'urgent') return invoices.filter((x) => x.is_urgent === true);
    // D-560: чип «Возвращены» — из отдельного реестра (серверный фильтр,
    // полный охват), а не из обрезанной общей выборки.
    if (filter === 'rejected') {
      const merged = [...returned.items];
      // Дополняем тем, что уже пришло в общем списке (если реестр не догрузился).
      invoices.forEach((x) => {
        if (['rejected', 'rework'].includes(x.stage?.code)
          && !merged.some((m) => Number(m.id) === Number(x.id))) merged.push(x);
      });
      return merged;
    }
    const f = STAGE_FILTERS.find((s) => s.id === filter);
    const keys = (f && f.match) || [filter];
    // V573: счёт на паузе остаётся в своей вкладке (директор/бухгалтерия).
    if (filter === 'dir' || filter === 'buh') {
      return invoices.filter((x) => {
        const c = x.stage?.code || 'other';
        if (c === filter) return true;
        if (c !== 'paused') return false;
        return filter === 'buh' ? x.status === 'pending_payment' : x.status === 'awaiting_dir';
      });
    }
    return invoices.filter((x) => keys.includes(x.stage?.code || 'other'));
  }, [invoices, filter, returned]);

  // ── Карточка счёта ─────────────────────────────────────────────────────
  function InvoiceCard({ item, index }) {
    const meta = STAGE_META[item.stage?.code] || STAGE_META.other;
    const Icon = meta.icon;
    const amount = Number(item.amount) || 0;
    const noContract = item.contract_missing === true;
    return (
      <button
        type="button"
        onClick={() => { haptic.light(); setDetail(item); }}
        className="w-full text-left card-glass px-4 py-3 spring-tap"
        style={{
          animation: `fadeInUp var(--motion-normal) var(--ease-spring) ${index * 40}ms both`,
          borderLeft: item.is_urgent ? '3px solid var(--red)' : undefined,
        }}
      >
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
              ⏸ На паузе{item.pause_reason ? `: ${String(item.pause_reason).slice(0, 40)}` : ''}
            </div>
          )}
        </div>
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <p className="text-[15px] font-semibold leading-tight c-primary truncate">
              {formatMoney(amount)}
            </p>
            <p className="text-[12px] mt-0.5 c-secondary truncate">
              {item.supplier_name || 'Контрагент не распознан'}
            </p>
          </div>
          <div className="flex items-center gap-1.5 flex-shrink-0">
            <span
              className="px-2 py-0.5 rounded-full text-[10px] font-semibold whitespace-nowrap"
              style={{ background: `color-mix(in srgb, ${meta.tone} 16%, transparent)`, color: meta.tone }}
            >
              {meta.label}
            </span>
            <ChevronRight size={16} className="c-tertiary" />
          </div>
        </div>

        <div className="flex items-center gap-2 mt-2 flex-wrap">
          {item.invoice_number && (
            <span className="text-[10px] c-tertiary">№ {item.invoice_number}</span>
          )}
          {item.invoice_date && (
            <span className="text-[10px] c-tertiary">от {fmtDate(item.invoice_date)}</span>
          )}
          {Number(item.lines_count) > 0 && (
            <span className="text-[10px] c-tertiary">
              {item.lines_count} {plural(item.lines_count, 'позиция', 'позиции', 'позиций')}
            </span>
          )}
          {item.work_title && (
            <span className="text-[10px] c-blue truncate" style={{ maxWidth: 150 }}>{item.work_title}</span>
          )}
          {noContract && (
            <span className="text-[10px] font-semibold" style={{ color: 'var(--gold)' }}>нет договора</span>
          )}
          {item.spend_kind && (
            <span className="text-[10px] c-tertiary">{spendLabel(item.spend_kind)}</span>
          )}
          {/* D-561 (14.12.2026, заказчик): «в карточках мои заявки тоже баннер
              ОБС». Держим рядом с суммой, чтобы способ оплаты не терялся. */}
          {item.is_obs && (
            <span
              className="text-[10px] font-bold px-1.5 py-0.5 rounded"
              style={{ background: 'color-mix(in srgb, #7c3aed 16%, transparent)', color: '#7c3aed' }}
            >
              ОБС
            </span>
          )}
          {item.is_resubmit && (
            <span
              className="text-[10px] font-bold px-1.5 py-0.5 rounded"
              style={{ background: 'color-mix(in srgb, var(--gold) 18%, transparent)', color: 'var(--gold)' }}
            >
              переделка
            </span>
          )}
          {/* D-576: срок «согласовать до» — отдельно от срока оплаты. */}
          {item.approval_deadline && (
            <span
              className="text-[10px] font-semibold px-1.5 py-0.5 rounded"
              style={{ background: 'color-mix(in srgb, var(--red) 12%, transparent)', color: 'var(--red)' }}
            >
              согласовать до {fmtDate(item.approval_deadline)}
            </span>
          )}
        </div>

        {/* D-560 (найдено L3-верификатором 12.12.2026): причина возврата
            существовала только в открытой шторке. В списке человек видел
            «Отозван» и не знал, что исправлять. Первую строку причины
            показываем прямо здесь. */}
        {item.is_returned && (() => {
          const raw = item.return_reason
            || (item.auto_closed
              ? 'Черновик закрыт автоматически — счёт не отправлялся на согласование'
              /* D-560f (L3-аудит 12.12.2026): здесь было «возврат сделан директором»,
                 если `returned_by` не равен 'buh'. Но у 16 из 37 возвращённых
                 комментария нет вообще и автора в БД нет — сервер теперь честно
                 отдаёт `returned_by: null`. Ветка `else` подставляла директора
                 на пустом месте: подпись была, человека не было. */
              : (item.returned_by === 'buh'
                ? 'Причина не указана — возврат сделала бухгалтерия без комментария'
                : item.returned_by === 'dir'
                  ? 'Причина не указана — возврат сделал директор без комментария'
                  : item.returned_by === 'initiator'
                    ? 'Причина не указана — счёт возвращён инициатором'
                    : 'Возвращён без указания причины и автора — уточните у бухгалтерии'));
          if (!raw) return null;
          const first = String(raw).split('\n').map((s) => s.trim()).filter(Boolean)[0] || '';
          const cut = first.length > 110 ? first.slice(0, 107) + '…' : first;
          const who = item.returned_by === 'buh' ? 'Бухгалтерия'
            : (item.returned_by === 'dir' ? 'Директор'
              : (item.returned_by === 'initiator' ? 'Инициатор' : 'Система'));
          return (
            <div className="flex items-start gap-1.5 mt-2" style={{ paddingTop: 8, borderTop: '0.5px solid var(--border-norse)' }}>
              <span className="text-[10px] font-semibold flex-shrink-0" style={{ color: 'var(--red)' }}>
                ↩ {who}
              </span>
              <span className="text-[10.5px] c-secondary flex-1" style={{ lineHeight: 1.35 }}>{cut}</span>
            </div>
          );
        })()}
      </button>
    );
  }

  // ── Вкладка «Заявки на закупку» (заглушка) ──────────────────────────────
  function PurchasesTab() {
    return (
      <div className="flex flex-col gap-3 pb-4">
        <div
          className="rounded-2xl px-5 py-6"
          style={{
            background: 'linear-gradient(150deg, color-mix(in srgb, var(--gold) 12%, var(--bg-surface)), var(--bg-surface))',
            border: '0.5px solid color-mix(in srgb, var(--gold) 22%, var(--border-norse))'
          }}
        >
          <div
            className="flex items-center justify-center mb-3"
            style={{
              width: 56, height: 56, borderRadius: 16, margin: '0 auto',
              background: 'linear-gradient(180deg, color-mix(in srgb, var(--gold) 20%, transparent), transparent)',
              border: '0.5px solid color-mix(in srgb, var(--gold) 30%, var(--border-norse))'
            }}
          >
            <PackageOpen size={26} style={{ color: 'var(--gold)' }} />
          </div>
          <p className="text-[16px] font-semibold c-primary text-center">Раздел в разработке</p>
          <p className="text-[12.5px] c-secondary text-center mt-1.5" style={{ lineHeight: 1.5 }}>
            Заявки на закупку скоро будут здесь: создание, позиции, статусы и согласование.
            Счета на оплату уже работают полностью.
          </p>
          <button
            type="button"
            onClick={() => switchTab('invoices')}
            className="btn-primary spring-tap mt-4"
          >
            Перейти к счетам
          </button>
        </div>

        {purchases.items?.length > 0 && (
          <div>
            <p className="input-label mb-2">Ваши заявки (просмотр)</p>
            <div className="flex flex-col gap-2">
              {purchases.items.slice(0, 5).map((p) => (
                <div key={p.id} className="card-glass px-4 py-3" style={{ opacity: 0.75 }}>
                  <p className="text-[13px] font-medium c-primary truncate">{p.title}</p>
                  <p className="text-[11px] c-tertiary mt-0.5">
                    #{p.id} · {formatMoney(p.total_sum)} · {p.items_count} поз.
                  </p>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    );
  }

  // ── Шторка деталей счёта ───────────────────────────────────────────────
  function DetailSheet() {
    if (!detail) return null;
    const meta = STAGE_META[detail.stage?.code] || STAGE_META.other;
    const Icon = meta.icon;
    const isDraft = detail.status === 'draft';
    /* V573: действия инициатора — пауза, отзыв, возврат, подмена.
       Только свой счёт (или ADMIN), без денег и частичных платежей. */
    const isMine = Number(detail.created_by) === Number(user?.id) || String(user?.role || '') === 'ADMIN';
    const canInitAct = isMine && !hasPayMoney(detail)
      && ['awaiting_dir', 'pending_payment'].includes(String(detail.status || ''));
    /* D-560e (верификатор 12.12.2026): кто вправе переподать счёт.
       Сервер (`approvalService.resubmit`) пускает ТОЛЬКО инициатора и ADMIN —
       остальным отвечает 403. Кнопку показываем по тому же правилу, иначе
       телефоне предлагал заведомо запрещённое действие (директор и закупщик
       видели её у всех 37 возвращённых). */
    const canResubmit = (() => {
      if (!detail.is_returned || detail.auto_closed) return false;
      const meId = Number(user?.id);
      const isInitiator = Number(detail.created_by) === meId;
      const isAdmin = String(user?.role || '') === 'ADMIN';
      return isInitiator || isAdmin;
    })();
    /* D-576 (16.12.2026): инициатор может поменять «Согласовать до» и
       «Срочный» у своего счёта, пока он ждёт директора. */
    const canFixIntent = String(detail.status) === 'awaiting_dir'
      && Number(detail.created_by) === Number(user?.id);
    const patchIntent = async (patch) => {
      try {
        const upd = await api.patch(`/payment-invoices/${detail.id}`, patch);
        setDetail((cur) => ({ ...cur, ...(upd || {}), ...patch }));
        load({ quiet: true });
        haptic.light();
      } catch (e) {
        toast.error(e?.message || 'Не удалось сохранить');
      }
    };
    return (
      <BottomSheet open onClose={() => setDetail(null)} title="Счёт на оплату" maxHeight="88vh">
        <div className="flex flex-col gap-3 pb-3">
          {detail.is_urgent && (
            <div
              className="rounded-xl px-3.5 py-2.5 text-[12.5px] font-extrabold"
              style={{
                background: 'color-mix(in srgb, var(--red) 18%, transparent)',
                border: '1px solid color-mix(in srgb, var(--red) 45%, transparent)',
                color: 'var(--red)',
              }}
            >
              ⚡ СРОЧНО!!!! — счёт помечен инициатором
            </div>
          )}
          {detail.is_paused && (
            <div
              className="rounded-xl px-3.5 py-2.5 text-[12.5px]"
              style={{
                background: 'color-mix(in srgb, var(--gold) 14%, transparent)',
                border: '1px solid color-mix(in srgb, var(--gold) 40%, transparent)',
                color: 'var(--text-primary)',
                lineHeight: 1.4,
                wordBreak: 'break-word',
              }}
            >
              <span className="font-extrabold" style={{ color: 'var(--gold)' }}>⏸ На паузе</span>
              {detail.pause_reason ? <> — {detail.pause_reason}</> : null}
              {detail.paused_by_name ? (
                <span className="c-tertiary text-[11px] block mt-1">поставил: {detail.paused_by_name}</span>
              ) : null}
            </div>
          )}
          {/* Сумма + этап */}
          <div className="card-hero">
            <p className="input-label">К оплате</p>
            <p className="text-[26px] font-bold c-primary leading-tight">{formatMoney(detail.amount)}</p>
            <div className="flex items-center gap-1.5 mt-1.5">
              <Icon size={14} style={{ color: meta.tone }} />
              <span className="text-[12px] font-semibold" style={{ color: meta.tone }}>{meta.label}</span>
              {meta.hint && <span className="text-[11px] c-tertiary">· {meta.hint}</span>}
            </div>
            {/* D-576: дедлайн согласования — ДО срока оплаты. */}
            {detail.approval_deadline && (
              <div className="flex items-center gap-1.5 mt-1.5">
                <span style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--red)' }}>
                  Согласовать до {String(detail.approval_deadline).slice(0, 10).split('-').reverse().join('.')}
                </span>
              </div>
            )}
            {/* 04.12.2026 (заказчик): кто согласовал — видно сразу, без раскрытия истории. */}
            {detail.dir_approved_at && (detail.dir_approved_short || detail.dir_approved_name) && (
              <div className="flex items-center gap-1.5 mt-1.5">
                <span className="text-[10px] font-bold" style={{ color: 'var(--green)' }}>✓</span>
                <span className="text-[11px] c-secondary">
                  Согласовано: <b className="c-primary">{detail.dir_approved_short || detail.dir_approved_name}</b>
                </span>
              </div>
            )}
            {/* D-559: срок оплаты с цветом — инициатор должен видеть, когда платить. */}
            {detail.due_date && (
              <div className="flex items-center gap-1.5 mt-1.5">
                <span style={{
                  width: 6, height: 6, borderRadius: '50%', display: 'inline-block',
                  background: detail.due_tone === 'red' ? '#FF6B6B'
                    : detail.due_tone === 'yellow' ? '#F5C045'
                      : '#3ECF8E',
                }} />
                <span style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                  оплатить до {String(detail.due_date).slice(0, 10).split('-').reverse().join('.')}
                </span>
                {detail.due_label && (
                  <span style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>· {detail.due_label}</span>
                )}
              </div>
            )}
            {/* D-549: счёт прошёл бухгалтерии без директора. Инициатор должен
                видеть это сразу — иначе выглядит, будто согласование потерялось. */}
            {detail.auto_approved && (
              <div
                className="mt-2 rounded-lg px-2.5 py-1.5"
                style={{
                  background: 'color-mix(in srgb, var(--green) 12%, transparent)',
                  borderLeft: '3px solid var(--green)',
                  fontSize: 11.5, color: 'var(--text-secondary)', lineHeight: 1.4,
                }}
              >
                <strong style={{ color: 'var(--text-primary)' }}>Без согласования директора</strong>
                {' · '}
                {detail.auto_approve_reason === 'unlimited'
                  ? 'контрагент в списке автоплатежа, без ограничений'
                  : `в пределах лимита ${formatMoney(Number(detail.auto_approve_rule?.limit || 0))}`}
              </div>
            )}
            {detail.limit_exceeded_rule && (
              <div
                className="mt-2 rounded-lg px-2.5 py-1.5"
                style={{
                  background: 'color-mix(in srgb, var(--gold) 14%, transparent)',
                  borderLeft: '3px solid var(--gold)',
                  fontSize: 11.5, color: 'var(--text-secondary)', lineHeight: 1.4,
                }}
              >
                <strong style={{ color: 'var(--text-primary)' }}>Выше лимита автоплатежа</strong>
                {' · '}
                {formatMoney(Number(detail.limit_exceeded_rule.amount || 0))} из{' '}
                {formatMoney(Number(detail.limit_exceeded_rule.limit || 0))} — ушёл директору
              </div>
            )}
          </div>

          {/* D-561 (14.12.2026, заказчик): «для ОБС-счетов баннер ОБС» +
              «скачать ворд/пдф письма по ОБС». Письмо формирует система или
              человек в реестре документов; сервер отдаёт id САМОГО СВЕЖЕГО
              живого письма, поэтому пересозданное письмо скачивается, а не
              первое. */}
          {detail.is_obs && (
            <div
              className="card-glass px-4 py-3"
              style={{ borderLeft: '3px solid #7c3aed' }}
            >
              <div className="flex items-center gap-2">
                <Building2 size={16} style={{ color: '#7c3aed' }} />
                <span className="text-[12.5px] font-bold" style={{ color: '#7c3aed' }}>
                  ОБС · оплата через отдельный банковский счёт
                </span>
              </div>
              <p className="text-[11.5px] c-secondary mt-1" style={{ lineHeight: 1.4 }}>
                Счёт оплачивается не с расчётного счёта. Требуется письмо-основание по 275-ФЗ.
              </p>
              {detail.has_obs_letter ? (
                <div className="flex gap-2 mt-2.5">
                  <button
                    type="button"
                    className="spring-tap"
                    style={{
                      flex: 1, padding: '9px 10px', borderRadius: 11, fontSize: 12.5, fontWeight: 600,
                      background: 'color-mix(in srgb, #7c3aed 12%, transparent)',
                      border: '0.5px solid color-mix(in srgb, #7c3aed 35%, var(--border-norse))',
                      color: 'var(--text-primary)',
                    }}
                    onClick={async () => {
                      try {
                        haptic.light();
                        await downloadProtected(
                          `/api/doc-registry/${detail.obs_letter_doc_id}/letter-file?format=docx`,
                          `Письмо-ОБС-${detail.invoice_number || detail.id}.docx`,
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
                      flex: 1, padding: '9px 10px', borderRadius: 11, fontSize: 12.5, fontWeight: 600,
                      background: 'color-mix(in srgb, #7c3aed 12%, transparent)',
                      border: '0.5px solid color-mix(in srgb, #7c3aed 35%, var(--border-norse))',
                      color: 'var(--text-primary)',
                    }}
                    onClick={async () => {
                      try {
                        haptic.light();
                        await downloadProtected(
                          `/api/doc-registry/${detail.obs_letter_doc_id}/letter-file`,
                          `Письмо-ОБС-${detail.invoice_number || detail.id}.pdf`,
                        );
                      } catch (e) { toast.error(e?.message || 'Не удалось скачать PDF'); }
                    }}
                  >
                    ⬇ Письмо PDF
                  </button>
                  <PrintButton
                    variant="icon"
                    label="Распечатать письмо PDF"
                    url={`/api/doc-registry/${detail.obs_letter_doc_id}/letter-file`}
                    fileName={`Письмо-ОБС-${detail.invoice_number || detail.id}.pdf`}
                    title={`Письмо-ОБС-${detail.invoice_number || detail.id}`}
                    style={{
                      width: 42, borderRadius: 11,
                      background: 'color-mix(in srgb, #7c3aed 12%, transparent)',
                      border: '0.5px solid color-mix(in srgb, #7c3aed 35%, var(--border-norse))',
                      color: 'var(--text-primary)',
                    }}
                  />
                </div>
              ) : (
                <p className="text-[11px] c-tertiary mt-1.5">
                  Письмо ещё не сформировано — оно появится в реестре документов
                  {detail.obs_letter_status === 'generating' ? ' (формируется)' : ''}.
                </p>
              )}
            </div>
          )}

          {/* D-561: «переделка» — инициатор тоже должен видеть, что счёт уже
              согласовывали и вернули, а не что он подан впервые. */}
          {detail.is_resubmit && detail.prev_approved_label && (
            <div
              className="card-glass px-4 py-3"
              style={{ borderLeft: '3px solid var(--gold)' }}
            >
              <p className="text-[12.5px] font-bold" style={{ color: 'var(--gold)' }}>
                Переделка{detail.resubmit_count > 1 ? ` (${detail.resubmit_count}-й раз)` : ''}
              </p>
              <p className="text-[11.5px] c-secondary mt-1" style={{ lineHeight: 1.4 }}>
                {detail.prev_approved_label}. Счёт подан заново после возврата.
              </p>
              {detail.prev_return_comment && (
                <p className="text-[11px] c-tertiary mt-1" style={{ lineHeight: 1.4 }}>
                  Причина возврата: {detail.prev_return_comment}
                </p>
              )}
            </div>
          )}

          {/* 04.12.2026 (заказчик): «ни инициатор ни директор не видят платёжки».
              Документ оплаты раньше лежал только в БД. Показываем сразу под
              суммой: подпись ПП, кто и когда оплатил, открыть/скачать файл. */}
          {isPaidOrHasPp(detail) && (
            <div
              className="card-glass px-4 py-3"
              style={{ borderLeft: '3px solid var(--green)' }}
            >
              <p className="input-label mb-1.5">Оплата</p>
              <div className="flex items-center gap-2 flex-wrap">
                <span style={{ color: 'var(--green)', fontWeight: 800 }}>✓</span>
                <span className="text-[13px] font-semibold c-primary">
                  {detail.pp_label || 'Оплачено'}
                </span>
                {(detail.paid_by_name || detail.paid_at) && (
                  <span className="text-[11px] c-tertiary">
                    {detail.paid_by_name || ''}
                    {detail.paid_by_name && detail.paid_at ? ' · ' : ''}
                    {detail.paid_at ? fmtDateTime(detail.paid_at) : ''}
                  </span>
                )}
              </div>
              {detail.payment_comment && (
                <p className="text-[11.5px] c-secondary mt-1.5">{detail.payment_comment}</p>
              )}
              {detail.pp_file_url ? (
                <div className="flex gap-2 mt-2.5">
                  <button
                    type="button"
                    className="spring-tap"
                    onClick={() => setProofOpen(true)}
                    style={{
                      flex: 1, padding: '9px 10px', borderRadius: 11, fontSize: 12.5, fontWeight: 600,
                      background: 'color-mix(in srgb, var(--green) 12%, transparent)',
                      border: '0.5px solid color-mix(in srgb, var(--green) 35%, var(--border-norse))',
                      color: 'var(--text-primary)',
                    }}
                  >
                    Открыть платёжку
                  </button>
                </div>
              ) : (
                <p className="text-[11px] c-tertiary mt-1.5">Оплачено без платёжного поручения</p>
              )}
            </div>
          )}

          {/* D-577 (16.12.2026, заказчик): «система видела остаток оплаты
              например 50 %». У счёта, оплаченного частями, показываем сколько
              уже ушло и сколько осталось. Без этого инициатор видел «оплачен»
              у счёта с непокрытым остатком и не понимал, закрыт ли он. */}
          {Array.isArray(detail.parts) && detail.parts.length > 0 && (
            <div
              className="card-glass px-4 py-3"
              style={{
                borderLeft: '3px solid ' + (Number(detail.remain_amount) > 0 ? 'var(--amber, #f59e0b)' : 'var(--green)'),
              }}
            >
              <p className="input-label mb-1.5">
                Оплата частями — {detail.paid_parts || 0} из {detail.total_parts || detail.parts.length}
              </p>
              <div className="flex flex-col gap-1.5">
                {detail.parts.map((p) => (
                  <div key={p.no} className="flex items-center justify-between gap-2 text-[12px]">
                    <span className="c-secondary">
                      Часть {p.no + 1}
                      {p.pct != null ? ` · ${p.pct}%` : ''}
                    </span>
                    <span className="flex items-center gap-2">
                      <span className="c-primary font-semibold">{formatMoney(p.amount)}</span>
                      <span style={{ color: p.is_paid ? 'var(--green)' : 'var(--amber, #f59e0b)', fontWeight: 700 }}>
                        {p.is_paid ? '✓ оплачено' : 'ждёт'}
                      </span>
                    </span>
                  </div>
                ))}
              </div>
              <p className="text-[11.5px] mt-2 c-secondary">
                Оплачено <strong>{formatMoney(detail.paid_amount)}</strong>
                {Number(detail.remain_amount) > 0
                  ? <> · остаток <strong style={{ color: 'var(--amber, #f59e0b)' }}>{formatMoney(detail.remain_amount)}</strong></>
                  : ' · счёт закрыт'}
              </p>
            </div>
          )}

          {/* 04.12.2026: записка бухгалтерии. Инициатор видит свою просьбу и
              ОТВЕТ, и может написать/обновить её прямо здесь. */}
          <BuhNoteCard
            detail={detail}
            onSaved={() => reloadDetail()}
          />

          {/* Реквизиты */}
          <div className="card-glass px-4 py-3">
            <Row label="Контрагент" value={detail.supplier_name || '—'} />
            <Row label="ИНН" value={detail.counterparty_inn || detail.supplier_inn || detail.inn || '—'} />
            <Row label="Счёт" value={detail.invoice_number || '—'} />
            <Row label="Дата счёта" value={detail.invoice_date ? fmtDate(detail.invoice_date) : '—'} />
            <Row label="Сумма без НДС" value={detail.amount_net != null ? formatMoney(detail.amount_net) : '—'} />
            <Row label="НДС" value={detail.vat_amount != null ? formatMoney(detail.vat_amount) : '—'} />
            <Row label="Договор" value={detail.contract_basis_number || (detail.contract_missing ? 'не найден в CRM' : 'не указан')} />
            <Row label="Объект" value={detail.work_title || detail.work_hint || 'не выбран'} />
            <Row label="Вид расхода" value={detail.spend_kind ? spendLabel(detail.spend_kind) : 'не указан'} />
            {detail.sf_due_at && <Row label="Срок СФ" value={fmtDate(detail.sf_due_at)} />}
            {detail.service_done_at && <Row label="Услуга оказана" value={fmtDate(detail.service_done_at)} />}
            <Row label="Позиций" value={String(detail.lines_count || 0)} />
          </div>

          {/* Timeline — что уже произошло */}
          <div className="card-glass px-4 py-3">
            <p className="input-label mb-2">История</p>
            <Timeline
              created={detail.created_at}
              submitted={detail.submitted_at}
              approved={detail.dir_approved_at}
              approvedBy={detail.dir_approved_short || detail.dir_approved_name || null}
              paid={detail.buh_acted_at}
              rejected={detail.status === 'rejected'}
            />
          </div>

          {/* Файл */}
          {(detail.file_path || detail.file_name) && (
            <button
              type="button"
              onClick={() => { haptic.light(); setPreview({ id: detail.id, title: detail.invoice_number ? `Счёт №${detail.invoice_number}` : 'Счёт' }); }}
              className="card-glass px-4 py-3 flex items-center gap-2 spring-tap w-full text-left"
            >
              <FileText size={18} style={{ color: 'var(--gold)' }} />
              <span className="text-[13px] c-primary flex-1 truncate">{detail.file_name || 'Скан счёта'}</span>
              <ChevronRight size={16} className="c-tertiary" />
            </button>
          )}

          {/* D-576: инициатор может поменять «Согласовать до» и «Срочный»
              у своего счёта, пока он ждёт директора. */}
          {canFixIntent && (
            <div className="card-glass px-4 py-3 flex flex-col gap-2">
              <p className="input-label" style={{ marginBottom: 0 }}>Условия согласования</p>
              <div className="flex items-center gap-2">
                <input
                  type="date"
                  className="input-field"
                  style={{ flex: 1 }}
                  value={String(detail.approval_deadline || '').slice(0, 10)}
                  onChange={(e) => patchIntent({ approval_deadline: e.target.value || null })}
                />
                <button
                  type="button"
                  onClick={() => patchIntent({ is_urgent: !detail.is_urgent })}
                  className="spring-tap"
                  style={{
                    padding: '9px 12px', borderRadius: 12, fontSize: 12, fontWeight: 700,
                    background: detail.is_urgent
                      ? 'color-mix(in srgb, var(--red) 18%, transparent)'
                      : 'var(--bg-elevated)',
                    border: `0.5px solid ${detail.is_urgent
                      ? 'color-mix(in srgb, var(--red) 50%, transparent)'
                      : 'var(--border-norse)'}`,
                    color: detail.is_urgent ? 'var(--red)' : 'var(--text-secondary)',
                    whiteSpace: 'nowrap',
                  }}
                >
                  ⚡ {detail.is_urgent ? 'Срочный' : 'Срочным'}
                </button>
              </div>
              <p className="text-[10.5px] c-tertiary" style={{ lineHeight: 1.35 }}>
                «Согласовать до» — дата, к которой директор должен согласовать счёт.
                Не путать со сроком оплаты.
              </p>
            </div>
          )}

          {isDraft && (
            <>
              <p className="text-[11.5px] c-tertiary text-center px-2">
                Черновик: счёт ещё не отправлен директору и не попал в реестр.
              </p>
              {/* D-369 (дефект, найденный верификатором): сохранённый черновик
                  нельзя было ни продолжить, ни удалить — мастер открывался
                  только с нуля из файлов, и «сохранил, вышел, вернулся» не
                  работало. Теперь черновик можно дозаполнить или убрать. */}
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => {
                    haptic.light();
                    const d = detail;
                    setDetail(null);
                    setUploadOpen({ draftId: d.id });
                  }}
                  className="btn-action btn-primary spring-tap"
                  style={{ flex: 2 }}
                >
                  Продолжить заполнение
                </button>                <button
                  type="button"
                  onClick={async () => {
                    if (!window.confirm('Удалить черновик счёта? Действие необратимо.')) return;
                    try {
                      const id = detail.id;
                      await api.delete(`/payment-invoices/${id}`);
                      haptic.success();
                      toast.success('Черновик удалён');
                      setDetail(null);
                      forgetInvoice(id);
                      reloadAll();
                    } catch (e) { toast.error(e?.message || 'Не удалось удалить'); }
                  }}
                  className="btn-action spring-tap"
                  style={{ background: 'color-mix(in srgb, var(--red) 12%, transparent)', border: '0.5px solid color-mix(in srgb, var(--red) 30%, transparent)', color: 'var(--red)' }}
                  aria-label="Удалить черновик"
                >
                  <Trash2 size={15} />
                </button>
              </div>
            </>
          )}

          {/* V573: действия инициатора — пауза, отзыв, возврат, подмена.
              D-545/D-560k: только свой счёт без движения денег. */}
          {canInitAct && (() => {
            const st = String(detail.status || '');
            const paused = !!detail.is_paused;
            return (
              <div
                className="card-glass px-4 py-3 flex flex-col gap-2"
                style={{ borderColor: 'color-mix(in srgb, var(--gold) 30%, transparent)' }}
              >
                <p className="text-[13px] font-semibold c-primary">Действия по счёту</p>
                <p className="text-[11.5px] c-tertiary" style={{ lineHeight: 1.4 }}>
                  {st === 'pending_payment'
                    ? 'Счёт у бухгалтерии. Можно поставить на паузу, отозвать в черновик, вернуть или подменить файл.'
                    : 'Счёт у директора. Можно поставить на паузу, отозвать в черновик или вернуть с причиной.'}
                </p>
                <div className="flex flex-col gap-2" style={{ marginTop: 4 }}>
                  {!paused ? (
                    <button
                      type="button"
                      className="btn-action spring-tap"
                      style={{
                        width: '100%',
                        background: 'color-mix(in srgb, var(--gold) 14%, transparent)',
                        border: '0.5px solid color-mix(in srgb, var(--gold) 40%, transparent)',
                      }}
                      onClick={() => { haptic.light(); setReasonSheet({ mode: 'pause', id: detail.id }); }}
                    >
                      ⏸ Поставить на паузу
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn-action spring-tap"
                      style={{
                        width: '100%',
                        background: 'color-mix(in srgb, var(--green) 14%, transparent)',
                        border: '0.5px solid color-mix(in srgb, var(--green) 40%, transparent)',
                        color: 'var(--green)',
                      }}
                      onClick={async () => {
                        const due = detail.due_date ? String(detail.due_date).slice(0, 10) : null;
                        const today = new Date().toISOString().slice(0, 10);
                        if (due && due < today) {
                          haptic.light();
                          setUnpauseFor({ id: detail.id, due });
                          return;
                        }
                        try {
                          const res = await api.post(`/payment-invoices/${detail.id}/unpause`, {});
                          haptic.success();
                          toast.success('Пауза снята — счёт снова в очереди');
                          setDetail((cur) => ({ ...cur, ...(res?.payment || {}), is_paused: false, pause_reason: null }));
                          reloadAll();
                        } catch (e) { toast.error(e?.message || 'Не удалось снять паузу'); }
                      }}
                    >
                      ▶ Снять паузу
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn-action spring-tap"
                    style={{
                      width: '100%',
                      background: 'color-mix(in srgb, var(--gold) 10%, transparent)',
                      border: '0.5px solid color-mix(in srgb, var(--gold) 35%, transparent)',
                    }}
                    onClick={async () => {
                      const msg = st === 'pending_payment'
                        ? 'Отозвать счёт в черновик? Он уйдёт из очереди бухгалтерии; после правок отправьте директору заново.'
                        : 'Отозвать счёт с согласования? Он вернётся в черновик — директор его больше не увидит.';
                      if (!window.confirm(msg)) return;
                      try {
                        await api.post(`/payment-invoices/${detail.id}/withdraw`, {});
                        haptic.success();
                        toast.success('Счёт отозван — вернулся в черновик');
                        setDetail(null);
                        reloadAll();
                      } catch (e) { toast.error(e?.message || 'Не удалось отозвать'); }
                    }}
                  >
                    Отозвать в черновик
                  </button>
                  <button
                    type="button"
                    className="btn-action spring-tap"
                    style={{
                      width: '100%',
                      background: 'color-mix(in srgb, var(--red) 10%, transparent)',
                      border: '0.5px solid color-mix(in srgb, var(--red) 35%, transparent)',
                      color: 'var(--red)',
                    }}
                    onClick={() => { haptic.light(); setReasonSheet({ mode: 'return', id: detail.id }); }}
                  >
                    Вернуть счёт
                  </button>
                  {st === 'pending_payment' && !paused && detail.has_file !== false && (
                    <button
                      type="button"
                      className="btn-action btn-primary spring-tap"
                      style={{ width: '100%' }}
                      onClick={() => {
                        haptic.light();
                        const id = detail.id;
                        setDetail(null);
                        setUploadOpen({ substituteId: id });
                      }}
                    >
                      Подменить счёт
                    </button>
                  )}
                </div>
              </div>
            );
          })()}

          {detail.is_returned && (
            <div
              className="card-glass px-4 py-3"
              style={{ borderColor: 'color-mix(in srgb, var(--red) 30%, transparent)' }}
            >
              <p className="text-[13px] font-semibold c-primary">
                {detail.returned_by === 'buh' ? 'Возвращён бухгалтерией'
                  : detail.returned_by === 'dir' ? 'Возвращён директором'
                    : detail.returned_by === 'initiator' ? 'Возвращён инициатором'
                    /* D-560f: автора в данных нет — не выдумываем человека. */
                    : detail.auto_closed ? 'Закрыт автоматически'
                      : 'Возвращён — автор не указан'}
              </p>
              {/* D-560: причина приходит готовым полем `return_reason` из
                  /my-requests. Раньше читали `dir_comment` из строки списка,
                  а сервер его не отдавал — блок не рисовался никогда. */}
              {detail.return_reason ? (
                <p className="text-[12.5px] c-primary mt-2" style={{ lineHeight: 1.45, whiteSpace: 'pre-wrap' }}>
                  <span className="c-tertiary">Причина: </span>{detail.return_reason}
                </p>
              ) : (
                <p className="text-[12px] mt-2" style={{ lineHeight: 1.45, color: 'var(--text-tertiary)' }}>
                  {/* D-560 (L3-сертификация 12.12.2026): здесь стояло «счёт
                      возвращён до 30.11.2026». На данных это неправда: все такие
                      записи закрыты в декабре, и почти все — неотправленные
                      черновики, которые закрыл крон, а не человек. */}
                  {detail.auto_closed
                    ? 'Счёт не отправлялся на согласование — черновик закрыт автоматически. Чтобы вернуть в работу, исправьте и подайте заново.'
                    : detail.returned_by === 'buh'
                      ? 'Причина не указана: бухгалтерия вернула счёт без комментария. Уточните у бухгалтерии.'
                      : detail.returned_by === 'dir'
                        ? 'Причина не указана: директор вернул счёт без комментария. Уточните у директора.'
                        /* D-560f: ни комментария, ни автора — не подставляем директора. */
                        : 'Причина и автор возврата не указаны. Уточните у бухгалтерии, почему счёт вернули.'}
                </p>
              )}
              {detail.returned_at && (
                <p className="text-[11px] c-tertiary mt-1">
                  {new Date(detail.returned_at).toLocaleString('ru-RU', {
                    day: '2-digit', month: '2-digit', year: 'numeric',
                    hour: '2-digit', minute: '2-digit',
                  })}
                </p>
              )}
              <p className="text-[11.5px] c-tertiary mt-2" style={{ lineHeight: 1.4 }}>
                Исправьте и подайте заново. Если чинить не будете — можно удалить:
                скан и запись пропадут безвозвратно.
              </p>
              {/* D-560c (12.12.2026): кнопки переподачи не было НИГДЕ в интерфейсе.
                  Бэкенд-цикл (resubmit → awaiting_dir) я починил, но человек не мог
                  им воспользоваться: только «удалить и загрузить заново». Цикл
                  «увидел причину → исправил → подал заново» без этой кнопки рвался. */}
              {canResubmit && (
                <button
                  type="button"
                  onClick={async () => {
                    if (!window.confirm(
                      'Подать счёт директору заново?\n\nОн снова уйдёт на согласование. '
                      + 'Убедитесь, что причину возврата вы уже исправили.'
                    )) return;
                    try {
                      const id = detail.id;
                      await api.post(`/approval/payment_invoices/${id}/resubmit`, {});
                      haptic.success();
                      toast.success('Счёт подан директору заново');
                      setDetail(null);
                      forgetInvoice(id);
                      reloadAll();
                    } catch (e) { toast.error(e?.message || 'Не удалось подать заново'); }
                  }}
                  className="btn-action spring-tap"
                  style={{
                    marginTop: 10, width: '100%',
                    background: 'color-mix(in srgb, var(--green) 14%, transparent)',
                    border: '0.5px solid color-mix(in srgb, var(--green) 40%, transparent)',
                    color: 'var(--green)',
                  }}
                >
                  <RotateCcw size={15} style={{ marginRight: 6, display: 'inline' }} />
                  Подать заново директору
                </button>
              )}
              <button
                type="button"
                onClick={async () => {
                  const title = detail.supplier_name || `Счёт #${detail.id}`;
                  const sum = formatMoney(detail.amount);
                  if (!window.confirm(
                    `Удалить возвращённый счёт?\n\n${title} · ${sum}\n\nДействие необратимо.`
                  )) return;
                  try {
                    const id = detail.id;
                    await api.delete(`/payment-invoices/${id}`);
                    haptic.success();
                    toast.success('Возвращённый счёт удалён');
                    setDetail(null);
                    forgetInvoice(id);
                    reloadAll();
                  } catch (e) { toast.error(e?.message || 'Не удалось удалить'); }
                }}
                className="btn-action spring-tap"
                style={{
                  marginTop: 10, width: '100%',
                  background: 'color-mix(in srgb, var(--red) 12%, transparent)',
                  border: '0.5px solid color-mix(in srgb, var(--red) 35%, transparent)',
                  color: 'var(--red)',
                }}
              >
                <Trash2 size={15} style={{ marginRight: 6, display: 'inline' }} />
                Удалить счёт
              </button>
            </div>
          )}

          {detail.status === 'awaiting_invoice' && (
            <div
              className="card-glass px-4 py-3"
              style={{ borderColor: 'color-mix(in srgb, #7c3aed 35%, transparent)' }}
            >
              <p className="text-[13px] font-semibold c-primary">Заявка согласована — нужен счёт</p>
              <p className="text-[11.5px] c-tertiary mt-1" style={{ lineHeight: 1.4 }}>
                Директор одобрил заявку. Приложите счёт исполнителя — он уйдёт на согласование оплаты.
              </p>
              <label
                className="btn-action spring-tap"
                style={{
                  marginTop: 10, width: '100%', display: 'block', textAlign: 'center',
                  background: 'color-mix(in srgb, #7c3aed 14%, transparent)',
                  border: '0.5px solid color-mix(in srgb, #7c3aed 40%, transparent)',
                  color: 'var(--text-primary)', cursor: 'pointer',
                }}
              >
                Приложить счёт
                <input
                  type="file"
                  accept=".pdf,.jpg,.jpeg,.png,.doc,.docx,.xls,.xlsx"
                  hidden
                  onChange={async (e) => {
                    const file = e.target.files?.[0];
                    if (!file) return;
                    try {
                      const fd = new FormData();
                      fd.append('file', file);
                      await api.postForm(`/payment-invoices/${detail.id}/attach-invoice`, fd);
                      haptic.success();
                      toast.success('Счёт приложен — снова у директора');
                      setDetail(null);
                      reloadAll();
                    } catch (err) {
                      toast.error(err?.message || 'Не удалось приложить счёт');
                    }
                  }}
                />
              </label>
            </div>
          )}
        </div>
      </BottomSheet>
    );
  }

  const showInvoices = tab === 'invoices';

  return (
    <PageShell
      title="Мои заявки"
      headerRight={
        <button
          type="button"
          onClick={() => { haptic.light(); reloadAll(); }}
          className="btn-icon spring-tap"
          aria-label="Обновить"
        >
          <RefreshCw size={18} className={loading ? 'animate-spin' : ''} />
        </button>
      }
    >
      <PullToRefresh onRefresh={reloadAll}>
        {/* Сегмент-контрол вкладок */}
        <div className="flex gap-1.5 px-1 pb-3">
          <button
            type="button"
            onClick={() => switchTab('invoices')}
            className="filter-pill spring-tap flex-1"
            data-active={showInvoices ? 'true' : undefined}
          >
            Счета на согласование
          </button>
          <button
            type="button"
            onClick={() => switchTab('purchases')}
            className="filter-pill spring-tap flex-1"
            data-active={!showInvoices ? 'true' : undefined}
          >
            Заявки на закупку
          </button>
        </div>

        {loading && !data ? (
          <SkeletonList count={5} />
        ) : error ? (
          <EmptyState
            icon={AlertCircle}
            iconColor="var(--red)"
            iconBg="color-mix(in srgb, var(--red) 10%, transparent)"
            title="Не удалось загрузить"
            description={error}
          >
            <button type="button" onClick={() => load()} className="btn-primary spring-tap mt-2">Повторить</button>
          </EmptyState>
        ) : showInvoices ? (
          <>
            {/* KPI: плитки десктопа (procurement-page.js:1802-1808).
                «Срочные» убрал: `initiator_intent='urgent'` не выставляется ни в
                одном месте кода (проверено верификатором: 0 из 41 счёта), то есть
                плитка всегда показывала бы 0 и занимала место в узком экране.
                Вместо неё — «Черновики»: это actionable, у пользователя есть
                недосланные счета, и их видно сразу.
                15.12.2026 (заказчик): «страница на телефоне может
                перемещаться влево-вправо». Причина замерена в chromium:
                ряд из 6 плиток на `flex` требовал 421px при экране 393px,
                и `main` становился горизонтальным скроллером — панорамировалась
                ВСЯ страница (гейт: mainScrollW 437 > 393). Сетка 3×2 держит
                ширину экрана и показывает все шесть плиток без прокрутки. */}
            {invoices.length > 0 && (
              <div className="grid grid-cols-3 gap-1.5 pb-3 px-0.5">
                <KpiTile label="Всего" value={kpi.total || 0} tone="var(--text-primary)" delay={0} />
                <KpiTile label="Черновики" value={kpi.draft || 0} tone="var(--text-secondary)" delay={45} />
                <KpiTile label="У директора" value={kpi.dir || 0} tone="var(--gold)" delay={90} />
                <KpiTile label="Ждут оплаты" value={kpi.buh || 0} tone="var(--blue)" delay={135} />
                {/* D-560: возвращённые — отдельной плиткой. Раньше их счётчик
                    терялся между «оплачено», и инициатор не замечал, что счёт
                    вернули с замечанием.
                    D-560b (L3-верификация 12.12.2026): считаем по ОТДЕЛЬНОМУ
                    реестру (`returned.total`), а не по `kpi.returned`. Тот
                    считается из общей выборки с лимитом 200, поэтому плитка
                    показывала 33 при реальных 37 возвращённых. */}
                <KpiTile label="Возвращено" value={returned.total || kpi.returned || 0} tone="var(--red)" delay={160} />
                <KpiTile label="Оплачено" value={kpi.paid || 0} tone="var(--green)" delay={180} />
              </div>
            )}

            {/* Чипы этапов.
                15.12.2026 (заказчик): «нажимаю на разделы «Черновики»,
                «Возвращены» — открываются через раз». Причина: чипы не влезали
                в экран (замер: 553px при 361px) и лежали в горизонтальном
                скроллере. Тап в таком скроллере отменяется, как только палец
                сдвинулся на пару пикселей по горизонтали — браузер считает это
                панорамой, и синтезированный click не рождается. Теперь чипы
                переносятся на вторую строку: горизонтального скролла нет,
                отменять тап нечему. */}
            <div className="flex gap-1.5 px-1 pb-3 flex-wrap">
              {STAGE_FILTERS.map((f) => (
                <button
                  key={f.id}
                  type="button"
                  onClick={() => { haptic.light(); setFilter(f.id); }}
                  className="filter-pill spring-tap"
                  data-active={filter === f.id ? 'true' : undefined}
                >
                  {f.label}
                </button>
              ))}
            </div>

            {filtered.length === 0 ? (
              <EmptyState
                icon={Receipt}
                iconColor="var(--gold)"
                iconBg="color-mix(in srgb, var(--gold) 10%, transparent)"
                title={filter === 'all' ? 'Счетов пока нет' : 'В этом этапе пусто'}
                description={filter === 'all'
                  ? 'Загрузите счёт с телефона — он появится здесь и уйдёт директору после подтверждения'
                  : 'Выберите другой этап или загрузите новый счёт'}
              >
                <button
                  type="button"
                  onClick={() => { haptic.medium(); setUploadOpen(true); }}
                  className="btn-primary spring-tap mt-2"
                >
                  <Plus size={16} style={{ marginRight: 6 }} />Загрузить счёт
                </button>
              </EmptyState>
            ) : (
              <div className="flex flex-col gap-2 pb-24">
                {filtered.map((item, i) => <InvoiceCard key={item.id} item={item} index={i} />)}
              </div>
            )}
          </>
        ) : (
          <PurchasesTab />
        )}
      </PullToRefresh>

      {/* FAB: создать счёт (только на вкладке счетов) */}
      {showInvoices && (
        <button
          type="button"
          onClick={() => { haptic.medium(); setUploadOpen(true); }}
          aria-label="Загрузить счёт"
          style={{
            position: 'fixed',
            right: 18,
            bottom: 'calc(var(--tabbar-total) + 18px)',
            width: 56, height: 56, borderRadius: 18,
            display: 'grid', placeItems: 'center',
            background: 'var(--gold-gradient)',
            boxShadow: '0 8px 24px -8px var(--gold-glow), 0 2px 8px rgba(0,0,0,.35)',
            zIndex: 40
          }}
        >
          <Plus size={26} style={{ color: '#0a0a0c' }} />
        </button>
      )}

      {uploadOpen && (
        <InvoiceUploadSheet
          draftId={typeof uploadOpen === 'object' ? uploadOpen.draftId : null}
          substituteId={typeof uploadOpen === 'object' ? uploadOpen.substituteId : null}
          onClose={() => setUploadOpen(false)}
          onDone={() => { setUploadOpen(false); reloadAll(); }}
        />
      )}

      {reasonSheet && (
        <ReasonActionSheet
          mode={reasonSheet.mode}
          invoiceId={reasonSheet.id}
          onClose={() => setReasonSheet(null)}
          onDone={(payment) => {
            setReasonSheet(null);
            if (reasonSheet.mode === 'return') {
              setDetail(null);
            } else if (payment) {
              setDetail((cur) => (cur ? { ...cur, ...payment, is_paused: true } : cur));
            }
            reloadAll();
          }}
        />
      )}

      {unpauseFor && (
        <UnpauseDueDateSheet
          invoiceId={unpauseFor.id}
          oldDue={unpauseFor.due}
          onClose={() => setUnpauseFor(null)}
          onDone={(payment) => {
            setUnpauseFor(null);
            if (payment) setDetail((cur) => (cur ? { ...cur, ...payment, is_paused: false, pause_reason: null } : cur));
            reloadAll();
          }}
        />
      )}

      <DetailSheet />

      <DocumentPreviewSheet
        open={!!preview}
        onClose={() => setPreview(null)}
        title={preview?.title || 'Счёт'}
        fileName={preview?.title || 'счёт'}
        fileUrl={preview ? `/api/payment-invoices/${preview.id}/file` : undefined}
        previewUrl={preview ? `/api/payment-invoices/preview/${preview.id}` : undefined}
      />

      {/* 04.12.2026: платёжка инициатору. Тот же вьюер — файл отдаёт
          `/pp-file`, который тоже требует токен и умеет отдать PDF/картинку. */}
      <DocumentPreviewSheet
        open={proofOpen}
        onClose={() => setProofOpen(false)}
        title="Платёжное поручение"
        fileName={detail?.pp_file_name || 'платёжка'}
        fileUrl={detail?.pp_file_url || undefined}
      />
    </PageShell>
  );
}

/* ─── Мелкие компоненты и хелперы ─────────────────────────────────────── */

function KpiTile({ label, value, tone, delay = 0 }) {
  return (
    <div
      className="flex-1 rounded-2xl px-2.5 py-2.5"
      style={{
        background: 'color-mix(in srgb, var(--bg-surface) 88%, transparent)',
        border: '0.5px solid var(--border-norse)',
        animation: `fadeInUp var(--motion-normal) var(--ease-spring) ${delay}ms both`
      }}
    >
      <p className="text-[19px] font-bold leading-none" style={{ color: tone }}>{value}</p>
      <p className="text-[9.5px] mt-1 c-tertiary" style={{ letterSpacing: '.02em' }}>{label}</p>
    </div>
  );
}

function Row({ label, value }) {
  return (
    <div className="flex items-start justify-between gap-3 py-1.5" style={{ borderBottom: '0.5px solid var(--border-norse)' }}>
      <span className="text-[11.5px] c-tertiary flex-shrink-0">{label}</span>
      <span className="text-[12.5px] c-primary text-right" style={{ wordBreak: 'break-word' }}>{value}</span>
    </div>
  );
}

/** Timeline: что уже произошло со счётом. */
function Timeline({ created, submitted, approved, paid, rejected, approvedBy }) {
  const steps = [
    { key: 'created', label: 'Счёт загружен', at: created },
    { key: 'submitted', label: 'Отправлен директору', at: submitted },
    // 04.12.2026 (заказчик): «видно, кто согласовал». Без автора «Согласован»
    // ничего не объясняет — при споре инициатор и бухгалтерия ищут конкретного
    // человека. approvedBy — короткое имя с сервера (dir_approved_short).
    { key: 'approved', label: 'Согласован', at: approved, by: approvedBy },
    { key: 'paid', label: 'Оплачен', at: paid }
  ].filter((s) => s.at);
  if (!steps.length) return <p className="text-[12px] c-tertiary">Нет событий</p>;
  return (
    <div className="flex flex-col gap-2">
      {steps.map((s, i) => {
        const last = i === steps.length - 1;
        return (
          <div key={s.key} className="flex items-start gap-2.5">
            <div className="flex flex-col items-center" style={{ paddingTop: 3 }}>
              <span
                style={{
                  width: 7, height: 7, borderRadius: 99,
                  background: last && rejected ? 'var(--red)' : (last ? 'var(--green)' : 'var(--text-tertiary)'),
                  boxShadow: last ? '0 0 0 3px color-mix(in srgb, var(--green) 18%, transparent)' : 'none'
                }}
              />
              {i < steps.length - 1 && (
                <span style={{ width: 1, height: 16, background: 'var(--border-norse)', marginTop: 2 }} />
              )}
            </div>
            <div className="flex-1 min-w-0">
              <p className="text-[12px] c-primary leading-tight">
                {s.label}
                {s.by ? <span className="c-secondary font-semibold"> · {s.by}</span> : null}
              </p>
              <p className="text-[10.5px] c-tertiary mt-0.5">{fmtDateTime(s.at)}</p>
            </div>
          </div>
        );
      })}
    </div>
  );
}

function spendLabel(k) {
  return { work: 'Работы', warehouse: 'Склад', office: 'Офис', other: 'Прочее' }[k] || k;
}

/** 04.12.2026: счёт оплачен или у него есть платёжка — есть что показать. */
function isPaidOrHasPp(d) {
  if (!d) return false;
  const paid = String(d.status) === 'paid' || String(d.payment_status) === 'paid';
  return paid || !!d.has_pp || !!d.has_pp_file;
}

/**
 * D-560k (L3-аудит 13.12.2026): зеркало `hasPaymentFacts` на сервере —
 * по счёту двигались деньги (оплата, наличные, отчёт о расходе) или есть
 * реквизиты платёжки. Такой счёт нельзя ни отозвать, ни вернуть.
 */
function hasPayMoney(d) {
  if (!d) return false;
  const ps = String(d.payment_status || '').toLowerCase();
  if (['paid', 'cash_issued', 'cash_received', 'expense_reported'].includes(ps)) return true;
  if (String(d.status || '').toLowerCase() === 'paid') return true;
  if (String(d.pp_number || '').trim() || d.pp_date
    || String(d.pp_file_path || '').trim() || d.payment_doc_id) return true;
  /* V573/V568: частичная оплата — остаток > 0 при paid_parts, или is_partial. */
  if (d.is_partial === true) return true;
  if (d.has_payment_parts === true) return true;
  if (Number(d.paid_parts) > 0) return true;
  if (Number(d.paid_parts_count) > 0) return true;
  if (Number(d.paid_amount) > 0) return true;
  if (['partial', 'paid'].includes(String(d.registry_pay_status || d.pay_status || '').toLowerCase())) return true;
  return false;
}

/** V573: шторка причины для паузы / возврата инициатором. */
function ReasonActionSheet({ mode, invoiceId, onClose, onDone }) {
  const haptic = useHaptic();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const isPause = mode === 'pause';
  const title = isPause ? 'Поставить на паузу' : 'Вернуть счёт';
  const hint = isPause
    ? 'Директор и бухгалтерия увидят причину и не смогут согласовать или оплатить, пока вы не снимете паузу.'
    : 'Счёт уйдёт из цепочки согласования. Причина сохранится в «Возвращённых».';
  const submit = async () => {
    const reason = String(text || '').trim();
    if (!reason) { toast.error('Укажите причину'); return; }
    setBusy(true);
    try {
      const path = isPause
        ? `/payment-invoices/${invoiceId}/pause`
        : `/payment-invoices/${invoiceId}/initiator-return`;
      const res = await api.post(path, { reason });
      haptic.success();
      toast.success(isPause ? 'Счёт на паузе' : 'Счёт возвращён');
      onDone?.(res?.payment || null);
    } catch (e) {
      toast.error(e?.message || 'Не удалось выполнить');
    } finally {
      setBusy(false);
    }
  };
  return (
    <BottomSheet open onClose={onClose} title={title} maxHeight="70vh">
      <div className="flex flex-col gap-3 pb-3">
        <p className="text-[12px] c-tertiary" style={{ lineHeight: 1.4 }}>{hint}</p>
        <textarea
          className="input-field"
          rows={4}
          placeholder="Причина…"
          value={text}
          onChange={(e) => setText(e.target.value)}
          maxLength={isPause ? 500 : 1000}
          style={{ resize: 'vertical', minHeight: 96 }}
        />
        <button
          type="button"
          className="btn-action btn-primary spring-tap"
          disabled={busy || !String(text).trim()}
          onClick={submit}
          style={{ width: '100%' }}
        >
          {busy ? 'Сохраняем…' : title}
        </button>
      </div>
    </BottomSheet>
  );
}

/** V573: снятие паузы с просроченным сроком — выбрать новый срок оплаты (без window.prompt). */
function UnpauseDueDateSheet({ invoiceId, oldDue, onClose, onDone }) {
  const haptic = useHaptic();
  const [due, setDue] = useState(() => {
    const d = new Date(); d.setDate(d.getDate() + 1);
    return d.toISOString().slice(0, 10);
  });
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    const v = String(due || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) { toast.error('Укажите новую дату'); return; }
    setBusy(true);
    try {
      const res = await api.post(`/payment-invoices/${invoiceId}/unpause`, { due_date: v });
      haptic.success();
      toast.success('Пауза снята — счёт снова в очереди');
      onDone?.(res?.payment || null);
    } catch (e) {
      toast.error(e?.message || 'Не удалось снять паузу');
    } finally { setBusy(false); }
  };
  return (
    <BottomSheet open onClose={onClose} title="Новый срок оплаты" maxHeight="70vh">
      <div className="flex flex-col gap-3 pb-3">
        <p className="text-[12px] c-tertiary" style={{ lineHeight: 1.4 }}>
          Срок оплаты{oldDue ? ` (${String(oldDue).split('-').reverse().join('.')})` : ''} уже прошёл.
          Укажите новый — счёт вернётся в очередь бухгалтерии.
        </p>
        <input
          type="date"
          value={due}
          onChange={(e) => setDue(e.target.value)}
          className="input-field"
        />
        <button
          type="button"
          className="btn-action btn-primary spring-tap"
          disabled={busy}
          onClick={submit}
          style={{ width: '100%' }}
        >
          {busy ? 'Сохраняем…' : 'Снять паузу'}
        </button>
      </div>
    </BottomSheet>
  );
}

/**
 * 04.12.2026 (заказчик): «инициатор может написать комментарий бухгалтеру…
 * бухгалтер когда откроет карточку увидит баннер».
 *
 * Раньше канала не было: `initiator_note` адресован директору и до
 * бухгалтерии не доходил. Здесь инициатор пишет/правит просьбу и видит ответ.
 */
function BuhNoteCard({ detail, onSaved }) {
  const [text, setText] = useState(detail?.initiator_buh_note || '');
  const [busy, setBusy] = useState(false);
  const haptic = useHaptic();

  // Счёт переключили — подставляем его текст, а не оставляем чужой.
  useEffect(() => { setText(detail?.initiator_buh_note || ''); }, [detail?.id]);

  if (!detail?.id) return null;
  const has = !!String(detail.initiator_buh_note || '').trim();
  const reply = String(detail.initiator_buh_note_reply || '').trim();

  const send = async (value) => {
    setBusy(true);
    try {
      await api.post(`/payment-invoices/${detail.id}/buh-note`, { text: value });
      haptic.success?.();
      toast.success(value ? 'Бухгалтерия увидит комментарий в карточке' : 'Комментарий убран');
      onSaved?.();
    } catch (e) {
      haptic.error?.();
      toast.error(e?.message || 'Не отправлено');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="card-glass px-4 py-3"
      style={has ? { borderLeft: '3px solid var(--gold)' } : undefined}
    >
      <div className="flex items-center gap-2 mb-1.5">
        <span style={{ color: 'var(--gold)', fontWeight: 800 }}>✎</span>
        <p className="input-label" style={{ margin: 0 }}>Комментарий бухгалтерии</p>
        {has && !reply && (
          <span className="text-[10px] c-tertiary">· ждёт ответа</span>
        )}
      </div>
      {has && (
        <p className="text-[12.5px] c-primary" style={{ lineHeight: 1.5, whiteSpace: 'pre-wrap' }}>
          {detail.initiator_buh_note}
        </p>
      )}
      {has && detail.initiator_buh_note_at && (
        <p className="text-[10.5px] c-tertiary mt-1">
          {detail.initiator_buh_note_by_name || ''}{' '}
          {detail.initiator_buh_note_at ? '· ' + fmtDateTime(detail.initiator_buh_note_at) : ''}
        </p>
      )}
      {reply && (
        <div
          className="mt-2 rounded-lg px-2.5 py-2"
          style={{
            background: 'color-mix(in srgb, var(--green) 10%, transparent)',
            borderLeft: '2px solid var(--green)',
          }}
        >
          <p className="text-[10.5px] font-semibold c-secondary mb-0.5">Ответ бухгалтерии</p>
          <p className="text-[12px] c-primary" style={{ lineHeight: 1.5, whiteSpace: 'pre-wrap' }}>{reply}</p>
        </div>
      )}
      <textarea
        rows={2}
        maxLength={2000}
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="Например: прошу оплатить до пятницы · уточните реквизиты"
        className="w-full rounded-xl px-3 py-2 text-[13px] c-primary mt-2"
        style={{ background: 'var(--bg-surface-alt)', border: '0.5px solid var(--border-norse)', outline: 'none', lineHeight: 1.45 }}
      />
      <div className="flex gap-2 mt-2">
        <button
          type="button"
          disabled={busy}
          onClick={() => send(text.trim())}
          className="btn-action btn-primary spring-tap"
          style={{ flex: 1, opacity: busy ? 0.6 : 1 }}
        >
          {has ? 'Обновить' : 'Отправить бухгалтеру'}
        </button>
        {has && (
          <button
            type="button"
            disabled={busy}
            onClick={() => { setText(''); send(''); }}
            className="spring-tap"
            style={{
              padding: '9px 12px', borderRadius: 12, fontSize: 12.5, fontWeight: 600,
              background: 'var(--bg-elevated)', border: '0.5px solid var(--border-norse)',
              color: 'var(--text-secondary)', opacity: busy ? 0.6 : 1,
            }}
          >
            Убрать
          </button>
        )}
      </div>
    </div>
  );
}

function fmtDate(d) {
  if (!d) return '—';
  const s = String(d).slice(0, 10);
  const [y, m, day] = s.split('-');
  return y && m && day ? `${day}.${m}.${y}` : s;
}

function fmtDateTime(d) {
  if (!d) return '';
  try {
    return new Date(d).toLocaleString('ru-RU', {
      day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit'
    });
  } catch { return String(d).slice(0, 16); }
}

function plural(n, one, few, many) {
  const a = Math.abs(n) % 100;
  const b = a % 10;
  if (a > 10 && a < 20) return many;
  if (b > 1 && b < 5) return few;
  if (b === 1) return one;
  return many;
}
