import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Search, X, RefreshCw } from 'lucide-react';
import { PageShell } from '@/components/layout/PageShell';
import { PullToRefresh } from '@/components/shared/PullToRefresh';
import { EmptyState } from '@/components/shared/EmptyState';
import { SkeletonList } from '@/components/shared/SkeletonKit';
import { BottomSheet } from '@/components/shared/BottomSheet';
import { useHaptic } from '@/hooks/useHaptic';
import { api } from '@/api/client';
import { formatDate, formatMoney } from '@/lib/utils';

/**
 * D-586: «Все заявки и тендеры» — общая лента для всех ролей (мобильный паритет
 * с десктопной `#/feed`, `public/assets/js/unified_feed.js`).
 *
 * Один запрос `GET /api/unified-feed` — серверный поиск по всем источникам:
 * тендеры, заявки (почта/телефон/ручные), звонки, задачи, работы, закупки,
 * пропуска, заявки на персонал, HR, обучение, отпуска.
 *
 * Поиск живой (debounce 250 мс): «МНПЗ» → «АО «Газпромнефть-МНПЗ»» и
 * «Московский нефтеперерабатывающий завод»; фамилия → везде, где человек
 * автор/ответственный/упомянут; город → регион/площадка/адрес.
 * Суммы/ИНН/текст звонков приходят только тем ролям, у кого есть доступ
 * (фильтрация на сервере, клиент не решает).
 */

const KINDS = [
  { key: 'all',         label: 'Все',       icon: '🔎' },
  { key: 'tender',      label: 'Тендеры',   icon: '📋' },
  { key: 'application', label: 'Заявки',    icon: '📨' },
  { key: 'task',        label: 'Задачи',    icon: '✅' },
  { key: 'work',        label: 'Работы',    icon: '🏗️' },
  { key: 'procurement', label: 'Закупки',   icon: '📦' },
  { key: 'pass',        label: 'Пропуска',  icon: '🪪' },
  { key: 'staff',       label: 'Персонал',  icon: '👷' },
  { key: 'hr',          label: 'HR',        icon: '🗂️' },
  { key: 'training',    label: 'Обучение',  icon: '🎓' },
  { key: 'vacation',    label: 'Отпуска',   icon: '🌴' },
  { key: 'call',        label: 'Звонки',    icon: '📞' },
];
const KIND_META = Object.fromEntries(KINDS.map((k) => [k.key, k]));

const KIND_COLORS = {
  tender: 'var(--blue)', application: 'var(--gold)', task: 'var(--purple)',
  work: 'var(--green)', procurement: 'var(--orange)', pass: 'var(--blue)',
  staff: 'var(--green)', hr: 'var(--purple)', training: 'var(--gold)',
  vacation: 'var(--green)', call: 'var(--red)',
};

const PERIODS = [
  { value: 'all', label: 'Всё время' },
  { value: 'week', label: 'Неделя' },
  { value: 'month', label: 'Месяц' },
  { value: 'quarter', label: 'Квартал' },
];

const PAGE_LIMIT = 30;

/**
 * Куда ведёт карточка в мобильном приложении (сервер отдаёт ссылку
 * формата десктопа: `tenders?open=12`, `tasks?id=3`, `director-inbox?app=5`...).
 */
function mobileLink(link) {
  if (!link) return null;
  const raw = String(link).replace(/^#?\/?/, '');
  const [path, qs = ''] = raw.split('?');
  const p = new URLSearchParams(qs);
  switch (path) {
    case 'tenders': {
      const id = p.get('open') || p.get('id');
      return id ? `/tenders?open=${encodeURIComponent(id)}` : '/tenders';
    }
    case 'tasks': {
      const id = p.get('id');
      return id ? `/tasks?id=${encodeURIComponent(id)}` : '/tasks';
    }
    case 'pm-works': {
      const id = p.get('work_id') || p.get('id');
      return id ? `/works?work_id=${encodeURIComponent(id)}` : '/works';
    }
    case 'procurement': {
      const id = p.get('id');
      return id ? `/procurement?id=${encodeURIComponent(id)}` : '/procurement';
    }
    case 'director-inbox': {
      const id = p.get('app') || p.get('id');
      return id ? `/director-inbox?id=${encodeURIComponent(id)}` : '/director-inbox';
    }
    case 'telephony': {
      const id = p.get('id');
      return id ? `/telephony/calls/${encodeURIComponent(id)}` : '/telephony';
    }
    case 'pass-requests': return '/more';
    case 'hr-requests': return '/hr-requests';
    case 'training': return '/training';
    case 'office-schedule': return '/office-schedule';
    default: return null;
  }
}

function Highlight({ text, q }) {
  const safe = String(text || '');
  const words = String(q || '').trim().split(/\s+/).filter((w) => w.length >= 2);
  if (!words.length) return safe;
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const rx = new RegExp('(' + words.map(esc).join('|') + ')', 'gi');
  const parts = safe.split(rx);
  return parts.map((part, i) => (
    i % 2 === 1
      ? <mark key={i} style={{ background: 'var(--gold-glow)', color: 'var(--text-primary)', borderRadius: 3, padding: '0 2px' }}>{part}</mark>
      : <span key={i}>{part}</span>
  ));
}

function cardMeta(it) {
  const parts = [];
  if (it.customer_name) parts.push(['Клиент', it.customer_name]);
  if (it.place) parts.push(['Место', it.place]);
  if (it.author_name && it.author_name !== '—') parts.push(['Автор', it.author_name]);
  parts.push(['Ответственный', it.responsible_name || 'не назначен']);
  return parts;
}

export default function UnifiedFeed() {
  const navigate = useNavigate();
  const haptic = useHaptic();
  const [searchParams] = useSearchParams();
  const scrollRef = useRef(null);

  const [q, setQ] = useState(() => searchParams.get('q') || '');
  const [type, setType] = useState(() => searchParams.get('type') || 'all');
  const [period, setPeriod] = useState('all');
  const [mine, setMine] = useState(false);
  const [unassigned, setUnassigned] = useState(false);

  const [items, setItems] = useState([]);
  const [total, setTotal] = useState(0);
  const [counts, setCounts] = useState({});
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [shortQuery, setShortQuery] = useState(false);
  const [error, setError] = useState('');
  const [sheetItem, setSheetItem] = useState(null);

  const seqRef = useRef(0);
  const abortRef = useRef(null);
  const debounceRef = useRef(null);
  const offsetRef = useRef(0);

  // Живой поиск: печатаешь — через 250 мс обновляется список.
  const [qDebounced, setQDebounced] = useState(q);
  useEffect(() => {
    clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => setQDebounced(q), 250);
    return () => clearTimeout(debounceRef.current);
  }, [q]);

  const loadDebounced = useCallback(async (append = false) => {
    const seq = ++seqRef.current;
    if (abortRef.current) { try { abortRef.current.abort(); } catch (_) { /* noop */ } }
    abortRef.current = typeof AbortController !== 'undefined' ? new AbortController() : null;
    if (!append) { offsetRef.current = 0; setLoading(true); } else { setLoadingMore(true); }
    const params = new URLSearchParams();
    if (qDebounced.trim()) params.set('q', qDebounced.trim());
    if (type && type !== 'all') params.set('type', type);
    if (period && period !== 'all') params.set('period', period);
    if (mine) params.set('mine', '1');
    if (unassigned) params.set('unassigned', '1');
    params.set('limit', String(PAGE_LIMIT));
    params.set('offset', String(append ? offsetRef.current : 0));
    try {
      const res = await api.get(`/unified-feed?${params.toString()}`);
      if (seq !== seqRef.current) return;
      const rows = res?.items || [];
      setItems((prev) => (append ? prev.concat(rows) : rows));
      setTotal(res?.total || 0);
      setCounts(res?.counts || {});
      setShortQuery(!!res?.short_query);
      setError('');
      offsetRef.current = (append ? offsetRef.current : 0) + rows.length;
    } catch (e) {
      if (seq !== seqRef.current) return;
      if (!append) { setItems([]); setTotal(0); setCounts({}); }
      setError(e?.message || 'Не удалось загрузить ленту');
    } finally {
      if (seq === seqRef.current) { setLoading(false); setLoadingMore(false); }
    }
  }, [qDebounced, type, period, mine, unassigned]);

  useEffect(() => { loadDebounced(false); }, [loadDebounced]);

  const totalAll = useMemo(
    () => Object.values(counts || {}).reduce((a, b) => a + (Number(b) || 0), 0),
    [counts],
  );

  const openCard = (it) => {
    haptic.light();
    setSheetItem(it);
  };

  const openInSection = () => {
    const target = sheetItem ? mobileLink(sheetItem.link) : null;
    setSheetItem(null);
    if (target) navigate(target);
  };

  const shown = items.length;

  return (
    <PageShell title="Все заявки" showBack={false}>
      <PullToRefresh onRefresh={() => loadDebounced(false)} scrollRef={scrollRef}>
        <div ref={scrollRef} className="px-4 pb-6 flex flex-col gap-3">
          {/* Поиск */}          <div
            className="flex items-center gap-2 rounded-2xl px-3"
            style={{ background: 'var(--bg-surface)', border: '0.5px solid var(--border-norse)', minHeight: 46 }}
          >
            <Search size={18} style={{ color: 'var(--text-tertiary)', flexShrink: 0 }} />
            <input
              type="search"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="МНПЗ, фамилия, город, номер…"
              autoComplete="off"
              className="flex-1 bg-transparent outline-none text-[14px]"
              style={{ color: 'var(--text-primary)', minHeight: 44 }}
            />
            {q ? (
              <button
                type="button"
                onClick={() => { setQ(''); haptic.light(); }}
                aria-label="Очистить"
                style={{ color: 'var(--text-tertiary)', minHeight: 44, minWidth: 32 }}
              >
                <X size={18} />
              </button>
            ) : null}
          </div>

          {/* Чипы типов */}
          <div className="-mx-4 px-4 overflow-x-auto" style={{ WebkitOverflowScrolling: 'touch' }}>
            <div className="flex gap-2" style={{ width: 'max-content' }}>
              {KINDS.map((k) => {
                const active = type === k.key;
                const cnt = k.key === 'all' ? totalAll : (counts[k.key] || 0);
                return (
                  <button
                    key={k.key}
                    type="button"
                    onClick={() => { setType(k.key); haptic.light(); }}
                    className="rounded-full px-3 py-1.5 text-[12px] font-medium spring-tap"
                    style={{
                      background: active ? 'var(--gold-glow)' : 'var(--bg-surface)',
                      border: `0.5px solid ${active ? 'var(--gold)' : 'var(--border-norse)'}`,
                      color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {k.icon} {k.label}
                    <span style={{ opacity: 0.65, marginLeft: 4 }}>{cnt}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Быстрые фильтры */}
          <div className="flex gap-2 items-center flex-wrap">
            {[
              { id: 'mine', label: 'Только мои', value: mine, set: setMine },
              { id: 'unassigned', label: 'Без ответственного', value: unassigned, set: setUnassigned },
            ].map((f) => (
              <button
                key={f.id}
                type="button"
                onClick={() => { f.set(!f.value); haptic.light(); }}
                className="rounded-lg px-2.5 py-1.5 text-[12px] spring-tap"
                style={{
                  background: f.value ? 'var(--gold-glow)' : 'transparent',
                  border: `0.5px solid ${f.value ? 'var(--gold)' : 'var(--border-norse)'}`,
                  color: f.value ? 'var(--text-primary)' : 'var(--text-secondary)',
                }}
              >
                {f.label}
              </button>
            ))}
            <button
              type="button"
              onClick={() => {
                const idx = PERIODS.findIndex((p) => p.value === period);
                setPeriod(PERIODS[(idx + 1) % PERIODS.length].value);
                haptic.light();
              }}
              className="rounded-lg px-2.5 py-1.5 text-[12px] spring-tap ml-auto"
              style={{ background: 'transparent', border: '0.5px solid var(--border-norse)', color: 'var(--text-secondary)' }}
            >
              {PERIODS.find((p) => p.value === period)?.label || 'Всё время'}
            </button>
          </div>

          <div className="text-[12px]" style={{ color: 'var(--text-tertiary)' }}>
            {qDebounced.trim() ? `Найдено: ${total}` : `Всего записей: ${total}`}
          </div>

          {/* Список */}
          {loading ? (
            <SkeletonList count={4} />
          ) : error ? (
            <EmptyState
              icon={RefreshCw}
              title="Не удалось загрузить ленту"
              description={error}
            >
              <button
                type="button"
                onClick={() => loadDebounced(false)}
                className="rounded-xl px-4 py-2 text-[13px] font-medium spring-tap"
                style={{ background: 'var(--gold-glow)', color: 'var(--gold)', border: '0.5px solid var(--gold)' }}
              >
                Повторить
              </button>
            </EmptyState>
          ) : shortQuery ? (
            <EmptyState
              icon={Search}
              title="Введите ещё хотя бы один символ"
              description="Поиск запускается с двух символов"
            />
          ) : !items.length ? (
            <EmptyState
              icon={Search}
              title="Ничего не найдено"
              description={qDebounced.trim() ? `По запросу «${qDebounced.trim()}» записей нет` : 'Записей пока нет'}
            />
          ) : (
            <div className="flex flex-col gap-2">
              {items.map((it) => {
                const meta = KIND_META[it.kind] || { label: 'Запись', icon: '•' };
                const color = KIND_COLORS[it.kind] || 'var(--text-secondary)';
                const amount = it.amount != null && it.amount !== ''
                  ? formatMoney(it.amount, { short: true })
                  : '';
                const desc = it.description || '';
                const canOpen = !!mobileLink(it.link);
                return (
                  <button
                    key={`${it.kind}-${it.id}`}
                    type="button"
                    onClick={() => openCard(it)}
                    className="text-left rounded-2xl p-3 spring-tap"
                    style={{
                      background: 'color-mix(in srgb, var(--bg-surface) 92%, transparent)',
                      border: '0.5px solid var(--border-norse)',
                    }}
                  >
                    <div className="flex items-center gap-2 text-[11px]">
                      <span style={{ color, fontWeight: 600 }}>{meta.icon} {meta.label}</span>
                      {it.status_label ? (
                        <span
                          className="rounded-full px-2 py-0.5"
                          style={{ background: 'var(--bg-elevated)', color: 'var(--text-secondary)' }}
                        >
                          {it.status_label}
                        </span>
                      ) : null}
                      <span className="ml-auto" style={{ color: 'var(--text-tertiary)' }}>
                        {formatDate(it.event_at || it.created_at)}
                      </span>
                    </div>

                    <div className="mt-1.5 text-[14px] font-semibold" style={{ color: 'var(--text-primary)', lineHeight: 1.3 }}>
                      <Highlight text={it.title || '—'} q={qDebounced} />
                    </div>

                    <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                      {cardMeta(it).map(([label, value]) => (
                        <span key={label}>
                          <span style={{ color: 'var(--text-tertiary)' }}>{label}: </span>
                          <Highlight text={value} q={qDebounced} />
                        </span>
                      ))}
                      {amount ? (
                        <span className="ml-auto font-semibold" style={{ color: 'var(--green)' }}>{amount}</span>
                      ) : null}
                    </div>

                    {desc ? (
                      <div
                        className="mt-1.5 text-[12px]"
                        style={{
                          color: 'var(--text-tertiary)',
                          lineHeight: 1.45,
                          display: '-webkit-box',
                          WebkitLineClamp: 2,
                          WebkitBoxOrient: 'vertical',
                          overflow: 'hidden',
                        }}
                      >
                        <Highlight text={desc} q={qDebounced} />
                      </div>
                    ) : null}

                    {canOpen ? (
                      <div className="mt-1 text-[11px]" style={{ color: 'var(--gold)' }}>
                        Открыть →
                      </div>
                    ) : null}
                  </button>
                );
              })}

              {shown < total ? (
                <button
                  type="button"
                  onClick={() => loadDebounced(true)}
                  disabled={loadingMore}
                  className="w-full rounded-xl py-3 text-[13px] font-medium spring-tap"
                  style={{ background: 'var(--bg-surface)', border: '0.5px solid var(--border-norse)', color: 'var(--text-primary)' }}
                >
                  {loadingMore ? 'Загрузка…' : `Показать ещё (${shown} из ${total})`}
                </button>
              ) : null}
            </div>
          )}
        </div>
      </PullToRefresh>

      {/* Краткая карточка записи: не уводит из ленты, показывает суть.
          Переход в раздел — только явной кнопкой (и если роль имеет доступ). */}
      <BottomSheet
        open={!!sheetItem}
        onClose={() => setSheetItem(null)}
        title={sheetItem ? ((KIND_META[sheetItem.kind] || {}).label || 'Запись') : ''}
      >
        {sheetItem ? (() => {
          const it = sheetItem;
          const meta = KIND_META[it.kind] || { label: 'Запись', icon: '•' };
          const color = KIND_COLORS[it.kind] || 'var(--text-secondary)';
          const amount = it.amount != null && it.amount !== ''
            ? formatMoney(it.amount, { short: true })
            : '';
          const desc = String(it.description || '').trim();
          const rows = [
            ['Клиент', it.customer_name],
            ['Место', it.place],
            ['Автор', it.author_name && it.author_name !== '—' ? it.author_name : ''],
            ['Ответственный', it.responsible_name || 'не назначен'],
            ['Сумма', amount],
            ['Дата', formatDate(it.event_at || it.created_at)],
            ['ИНН', it.customer_inn || ''],
          ].filter(([, v]) => v);
          const canOpen = !!mobileLink(it.link);
          return (
            <div className="flex flex-col gap-3 pb-4">
              <div className="flex items-center gap-2 flex-wrap text-[12px]">
                <span style={{ color, fontWeight: 600 }}>{meta.icon} {meta.label}</span>
                {it.status_label ? (
                  <span
                    className="rounded-full px-2 py-0.5"
                    style={{ background: 'var(--bg-elevated)', color: 'var(--text-secondary)' }}
                  >
                    {it.status_label}
                  </span>
                ) : null}
              </div>
              <div className="text-[16px] font-semibold" style={{ color: 'var(--text-primary)', lineHeight: 1.3 }}>
                {it.title || '—'}
              </div>
              <div className="flex flex-col gap-1.5">
                {rows.map(([label, value]) => (
                  <div key={label} className="flex gap-2 text-[13px]" style={{ lineHeight: 1.4 }}>
                    <span className="shrink-0 w-[120px]" style={{ color: 'var(--text-tertiary)' }}>{label}</span>
                    <span className="flex-1 break-words" style={{ color: 'var(--text-primary)' }}>{value}</span>
                  </div>
                ))}
              </div>
              {desc ? (
                <div
                  className="text-[13px] pt-2"
                  style={{
                    color: 'var(--text-secondary)',
                    lineHeight: 1.5,
                    borderTop: '0.5px solid var(--border-norse)',
                  }}
                >
                  {desc}
                </div>
              ) : null}
              {canOpen ? (
                <button
                  type="button"
                  onClick={openInSection}
                  className="w-full rounded-xl py-3 text-[13px] font-medium spring-tap"
                  style={{ background: 'var(--gold-glow)', color: 'var(--gold)', border: '0.5px solid var(--gold)' }}
                >
                  Открыть в разделе
                </button>
              ) : null}
            </div>
          );
        })() : null}
      </BottomSheet>
    </PageShell>
  );
}
