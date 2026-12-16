/**
 * Контакты — три раздела: офис / рабочие / контрагенты.
 * Источник данных: GET /api/contacts?kind=office|crew|contractor (V504).
 *
 * В нижний тап-бар НЕ добавляется: вход через «Ещё» → «Персонал» → «Контакты».
 * Показывает телефоны, почту и позволяет добавить номер; удаление — только
 * офис-менеджеру, админу и директорам (проверяется и на сервере).
 */
import { useState, useEffect, useCallback, useMemo } from 'react';
import { useHaptic } from '@/hooks/useHaptic';
import { api } from '@/api/client';
import { PageShell } from '@/components/layout/PageShell';
import { BottomSheet } from '@/components/shared/BottomSheet';
import { EmptyState } from '@/components/shared/EmptyState';
import { SkeletonList } from '@/components/shared/SkeletonKit';
import { PullToRefresh } from '@/components/shared/PullToRefresh';
import { Search, X, Phone, Mail, Building2, ChevronRight } from 'lucide-react';

const KINDS = [
  { key: 'office', label: 'Офис' },
  { key: 'crew', label: 'Рабочие' },
  { key: 'contractor', label: 'Контрагенты' },
];

const DELETE_ROLES = ['OFFICE_MANAGER', 'ADMIN', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV'];

function initials(name) {
  return String(name || '?').trim().split(/\s+/).map((p) => p[0]).slice(0, 2).join('').toUpperCase() || '?';
}

function firstPhone(item) {
  const list = Array.isArray(item?.phones) ? item.phones : [];
  return list[0] ? list[0].phone : '';
}

function ContactCard({ item, onCall, onClose, canDelete, onDeletePhone, onAddPhone }) {
  if (!item) return null;
  const phones = Array.isArray(item.phones) ? item.phones : [];
  const fields = Array.isArray(item.fields) ? item.fields : [];
  const isExternal = item.kind !== 'office';

  return (
    <div className="pb-2">
      <div className="flex items-center gap-3 pb-3" style={{ borderBottom: '1px solid var(--border-light)' }}>
        <div className="avatar-hero w-14 h-14 text-xl">{initials(item.name)}</div>
        <div className="min-w-0 flex-1">
          <p className="text-[16px] font-bold c-primary truncate">{item.name}</p>
          {item.position && <p className="text-[12px] c-secondary truncate">{item.position}</p>}
          {item.organization && <p className="text-[11px] c-tertiary truncate">{item.organization}</p>}
        </div>
        <button onClick={onClose} className="btn-icon spring-tap" aria-label="Закрыть">
          <X size={18} />
        </button>
      </div>

      <div className="pt-2">
        {phones.length === 0 && (
          <div className="flex items-center gap-2 py-2.5" style={{ borderBottom: '1px solid var(--border-light)' }}>
            <span className="text-[11px] c-tertiary" style={{ width: 74, flexShrink: 0 }}>Телефон</span>
            <span className="text-[13px] c-tertiary">не указан</span>
          </div>
        )}
        {phones.map((p, i) => (
          <div key={p.id || p.phone + i} className="flex items-center gap-2 py-2.5"
            style={{ borderBottom: '1px solid var(--border-light)' }}>
            <span className="text-[11px] c-tertiary" style={{ width: 74, flexShrink: 0 }}>
              {i === 0 ? 'Телефон' : `Телефон ${i + 1}`}
            </span>
            <a href={`tel:${String(p.phone).replace(/[^\d+]/g, '')}`}
              className="text-[13px] flex-1 min-w-0 truncate" style={{ color: 'var(--info-t)' }}>
              {p.phone}
            </a>
            <button onClick={() => onCall(p.phone)} className="btn-icon spring-tap" aria-label="Позвонить">
              <Phone size={16} />
            </button>
            {isExternal && p.id && (
              <button onClick={() => onDeletePhone(p.id)} className="btn-icon spring-tap"
                aria-label="Удалить номер" style={{ color: 'var(--err-t)' }}>
                <X size={15} />
              </button>
            )}
          </div>
        ))}

        <div className="flex items-center gap-2 py-2.5" style={{ borderBottom: '1px solid var(--border-light)' }}>
          <span className="text-[11px] c-tertiary" style={{ width: 74, flexShrink: 0 }}>Почта</span>
          {item.email
            ? <a href={`mailto:${item.email}`} className="text-[13px] flex-1 min-w-0 truncate"
              style={{ color: 'var(--info-t)' }}>{item.email}</a>
            : <span className="text-[13px] c-tertiary">не указана</span>}
        </div>

        {fields.map(([k, v]) => (
          <div key={k} className="flex items-center gap-2 py-2.5" style={{ borderBottom: '1px solid var(--border-light)' }}>
            <span className="text-[11px] c-tertiary" style={{ width: 74, flexShrink: 0 }}>{k}</span>
            <span className="text-[13px] c-primary flex-1 min-w-0 truncate">{v}</span>
          </div>
        ))}
      </div>

      <div className="flex flex-wrap gap-2 pt-3">
        {phones.length > 0 && (
          <button onClick={() => onCall(phones[0].phone)}
            className="flex-1 min-w-[120px] rounded-xl py-2.5 text-[13px] font-semibold spring-tap"
            style={{ background: 'var(--info-t)', color: '#fff' }}>
            Позвонить
          </button>
        )}
        {isExternal && (
          <button onClick={() => onAddPhone(item)}
            className="flex-1 min-w-[120px] rounded-xl py-2.5 text-[13px] font-semibold spring-tap"
            style={{ background: 'var(--bg-surface-alt)', color: 'var(--text-primary)' }}>
            Добавить номер
          </button>
        )}
      </div>
      {isExternal && canDelete && (
        <p className="text-[11px] c-tertiary mt-2 text-center">
          Удаление контакта — в десктопной версии
        </p>
      )}
    </div>
  );
}

export default function Contacts() {
  const haptic = useHaptic();
  const [kind, setKind] = useState('office');
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [showSearch, setShowSearch] = useState(false);
  const [detail, setDetail] = useState(null);
  const [adding, setAdding] = useState(false);
  const [phoneDraft, setPhoneDraft] = useState('');
  const [saving, setSaving] = useState(false);

  const canDelete = useMemo(() => {
    try {
      const raw = localStorage.getItem('asgard_user');
      const u = raw ? JSON.parse(raw) : {};
      return DELETE_ROLES.includes(String(u.role || ''));
    } catch { return false; }
  }, []);

  const load = useCallback(async (nextKind) => {
    setLoading(true);
    setError('');
    try {
      const res = await api.get(`/contacts?kind=${nextKind}&limit=500`);
      setItems(Array.isArray(res?.items) ? res.items : []);
    } catch (e) {
      setError(e?.message || 'Не удалось загрузить контакты');
      setItems([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(kind); }, [kind, load]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return items;
    return items.filter((it) => {
      const phones = (it.phones || []).map((p) => p.phone).join(' ');
      return [it.name, it.position, it.organization, it.email, phones]
        .join(' ').toLowerCase().includes(q);
    });
  }, [items, search]);

  const grouped = useMemo(() => {
    const map = new Map();
    for (const it of filtered) {
      const letter = (String(it.name || '#').trim()[0] || '#').toUpperCase();
      if (!map.has(letter)) map.set(letter, []);
      map.get(letter).push(it);
    }
    return [...map.entries()].sort(([a], [b]) => a.localeCompare(b, 'ru'));
  }, [filtered]);

  const call = (phone) => {
    haptic.light();
    window.location.href = `tel:${String(phone).replace(/[^\d+]/g, '')}`;
  };

  const deletePhone = async (id) => {
    haptic.medium();
    try {
      await api.request(`/contacts/phones/${id}`, { method: 'DELETE' });
      const next = { ...detail, phones: (detail.phones || []).filter((p) => String(p.id) !== String(id)) };
      setDetail(next);
      setItems((prev) => prev.map((it) => (it.id === detail.id
        ? { ...it, phones: (it.phones || []).filter((p) => String(p.id) !== String(id)) }
        : it)));
      haptic.success();
    } catch (e) {
      haptic.error();
      setError(e?.message || 'Не удалось удалить номер');
    }
  };

  const addPhone = async () => {
    const phone = phoneDraft.trim();
    if (!phone || !detail) return;
    setSaving(true);
    try {
      const body = { phone };
      if (detail.kind === 'contractor') body.source = detail.source;
      const res = await api.post(`/contacts/${detail.kind}/${encodeURIComponent(detail.ref_id)}/phones`, body);
      const added = res?.phone || { phone };
      const nextPhones = (detail.phones || []).concat([{ id: added.id, phone: added.phone, source: 'extra' }]);
      setDetail({ ...detail, phones: nextPhones });
      setItems((prev) => prev.map((it) => (it.id === detail.id ? { ...it, phones: nextPhones } : it)));
      setAdding(false);
      setPhoneDraft('');
      haptic.success();
    } catch (e) {
      haptic.error();
      setError(e?.message || 'Не удалось добавить номер');
    } finally {
      setSaving(false);
    }
  };

  return (
    <PageShell
      title="Контакты"
      headerRight={
        <button onClick={() => { haptic.light(); setShowSearch(!showSearch); }}
          className="btn-icon spring-tap" aria-label="Поиск">
          <Search size={20} />
        </button>
      }
    >
      <PullToRefresh onRefresh={() => load(kind)}>
        {/* Сегменты разделов */}
        <div className="flex gap-1 px-1 pb-3">
          {KINDS.map((k) => {
            const active = kind === k.key;
            return (
              <button
                key={k.key}
                onClick={() => { haptic.light(); setKind(k.key); setSearch(''); setDetail(null); }}
                className="flex-1 rounded-lg py-2 text-[12px] font-semibold spring-tap"
                style={{
                  background: active ? 'color-mix(in srgb, var(--info-t) 14%, transparent)' : 'transparent',
                  color: active ? 'var(--info-t)' : 'var(--text-tertiary)',
                  border: active ? '1px solid color-mix(in srgb, var(--info-t) 30%, transparent)' : '1px solid transparent',
                }}
              >
                {k.label}
              </button>
            );
          })}
        </div>

        {error && (
          <div className="rounded-xl px-4 py-3 mb-3" onClick={() => setError('')}
            style={{
              background: 'color-mix(in srgb, var(--err-t) 12%, transparent)',
              border: '1px solid color-mix(in srgb, var(--err-t) 30%, transparent)',
            }}>
            <span className="text-sm" style={{ color: 'var(--err-t)' }}>{error}</span>
          </div>
        )}

        {showSearch && (
          <div className="px-1 pb-2" style={{ animation: 'fadeInUp 150ms var(--ease-spring) forwards' }}>
            <div className="search-bar">
              <Search size={16} className="c-tertiary" style={{ flexShrink: 0 }} />
              <input type="text" placeholder="Имя, должность, телефон" value={search}
                onChange={(e) => setSearch(e.target.value)} autoFocus />
              {search && <button onClick={() => setSearch('')} className="c-tertiary"><X size={16} /></button>}
            </div>
          </div>
        )}

        {loading && <SkeletonList count={8} />}

        {!loading && filtered.length === 0 && (
          <EmptyState
            icon={kind === 'contractor' ? Building2 : Search}
            title={search ? 'Ничего не найдено' : 'Пока пусто'}
            description={search
              ? `По запросу «${search}» никого нет`
              : kind === 'crew'
                ? 'В дружине пока нет рабочих'
                : kind === 'contractor'
                  ? 'У контрагентов не заполнены контактные лица'
                  : 'В офисе пока нет сотрудников'}
          />
        )}

        {!loading && grouped.map(([letter, rows]) => (
          <div key={letter} className="pb-1">
            <p className="text-[10px] font-bold px-1 py-1.5" style={{ color: 'var(--gold)', letterSpacing: '0.08em' }}>
              {letter}
            </p>
            {rows.map((it) => {
              const phone = firstPhone(it);
              return (
                <button
                  key={it.id}
                  onClick={() => { haptic.light(); setDetail(it); }}
                  className="card-glass w-full text-left px-3 py-2.5 spring-tap mb-1.5"
                >
                  <div className="flex items-center gap-3">
                    <div className="avatar-hero w-10 h-10 text-[13px]">{initials(it.name)}</div>
                    <div className="flex-1 min-w-0">
                      <p className="text-[14px] font-semibold leading-tight truncate c-primary">{it.name}</p>
                      <p className="text-[11px] mt-0.5 truncate c-secondary">
                        {[it.position, phone].filter(Boolean).join(' · ') || it.organization || '—'}
                      </p>
                    </div>
                    {phone ? (
                      <span
                        role="button"
                        tabIndex={0}
                        onClick={(e) => { e.stopPropagation(); call(phone); }}
                        onKeyDown={(e) => { if (e.key === 'Enter') { e.stopPropagation(); call(phone); } }}
                        className="btn-icon spring-tap"
                        style={{ color: 'var(--info-t)' }}
                        aria-label="Позвонить"
                      >
                        <Phone size={17} />
                      </span>
                    ) : <ChevronRight size={16} className="c-tertiary" />}
                  </div>
                </button>
              );
            })}
          </div>
        ))}
      </PullToRefresh>

      <BottomSheet open={!!detail} onClose={() => setDetail(null)} title="Контакт">
        {detail && (
          <ContactCard
            item={detail}
            onCall={call}
            onClose={() => setDetail(null)}
            canDelete={canDelete}
            onDeletePhone={deletePhone}
            onAddPhone={() => { setAdding(true); setPhoneDraft(''); }}
          />
        )}
        {adding && (
          <div className="mt-3">
            <input
              type="tel"
              inputMode="tel"
              value={phoneDraft}
              onChange={(e) => setPhoneDraft(e.target.value)}
              placeholder="+7 900 000-00-00"
              className="w-full rounded-xl px-3 py-2.5 text-[14px]"
              style={{ background: 'var(--bg-surface-alt)', color: 'var(--text-primary)' }}
            />
            <div className="flex gap-2 mt-2">
              <button onClick={() => setAdding(false)} className="flex-1 rounded-xl py-2.5 text-[13px] spring-tap"
                style={{ background: 'var(--bg-surface-alt)', color: 'var(--text-secondary)' }}>
                Отмена
              </button>
              <button onClick={addPhone} disabled={saving || !phoneDraft.trim()}
                className="flex-1 rounded-xl py-2.5 text-[13px] font-semibold spring-tap"
                style={{
                  background: 'var(--info-t)',
                  color: '#fff',
                  opacity: saving || !phoneDraft.trim() ? 0.5 : 1,
                }}>
                {saving ? 'Сохраняю…' : 'Добавить'}
              </button>
            </div>
          </div>
        )}
      </BottomSheet>
    </PageShell>
  );
}
