/**
 * Meet 3.0 — общий слой API для календаря, карточки встречи и протоколов.
 *
 * Один модуль на все три поверхности:
 *   • календарь и карточка встречи — /api/calendar/*, /api/meetings/*
 *   • протоколы — /api/protocols/*
 *
 * Почему не в каждом файле своя обёртка: раньше calendar.js и meetings_page.js
 * имели по собственной копии fetch-хелпера и разошлись в обработке ошибок.
 */
(function (global) {
  'use strict';

  function token() {
    try {
      if (global.AsgardAuth && typeof AsgardAuth.getToken === 'function') {
        const t = AsgardAuth.getToken();
        if (t) return t;
      }
    } catch (_) { /* падаем на localStorage */ }
    return localStorage.getItem('asgard_token') || '';
  }

  /**
   * Запрос к API.
   * @param {string} path  — '/api/...'
   * @param {object} [opts] — { method, body, raw, signal }
   *   body: объект → JSON, FormData → как есть
   *   raw: true → вернуть Response (для файлов)
   */
  async function api(path, opts) {
    const o = opts || {};
    const headers = { Accept: 'application/json' };
    const t = token();
    if (t) headers.Authorization = 'Bearer ' + t;

    let body = o.body;
    const isForm = typeof FormData !== 'undefined' && body instanceof FormData;
    if (body != null && !isForm && typeof body !== 'string') {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      body = JSON.stringify(body);
    }

    const res = await fetch(path, {
      method: o.method || (body != null ? 'POST' : 'GET'),
      headers,
      body,
      cache: 'no-store',
      credentials: 'same-origin',
      signal: o.signal
    });

    if (o.raw) {
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        throw new Error(j.error || j.message || ('HTTP ' + res.status));
      }
      return res;
    }

    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch (_) { json = null; }

    if (!res.ok) {
      const msg = (json && (json.error || json.message)) || ('HTTP ' + res.status);
      const err = new Error(msg);
      err.status = res.status;
      err.payload = json;
      throw err;
    }
    return json;
  }

  /* ══════════════════════════════════════════════════════════════════════════
     Типы событий, напоминания, повторы (совместимо с прежним календарём)
     ══════════════════════════════════════════════════════════════════════════ */

  const EVENT_TYPES = [
    { code: 'meeting',  label: 'Встреча',           color: '#4D9BE8', short: 'Встреча' },
    { code: 'call',     label: 'Звонок',            color: '#A78BFA', short: 'Звонок' },
    { code: 'visit',    label: 'Выезд к клиенту',   color: '#3DDC97', short: 'Выезд' },
    { code: 'deadline', label: 'Дедлайн',           color: '#E5484D', short: 'Дедлайн' },
    { code: 'reminder', label: 'Напоминание',       color: '#F0C24A', short: 'Напоминание' },
    { code: 'other',    label: 'Другое',            color: '#7A8BA5', short: 'Другое' }
  ];

  function eventTypeInfo(code) {
    return EVENT_TYPES.find((t) => t.code === code) || EVENT_TYPES[EVENT_TYPES.length - 1];
  }

  const REMINDER_OPTS = [
    { value: '0',    label: 'Не напоминать' },
    { value: '5',    label: 'За 5 минут' },
    { value: '15',   label: 'За 15 минут' },
    { value: '30',   label: 'За 30 минут' },
    { value: '60',   label: 'За час' },
    { value: '1440', label: 'За день' }
  ];

  const RECUR_OPTS = [
    { value: 'NONE',    label: 'Не повторять' },
    { value: 'DAILY',   label: 'Каждый день' },
    { value: 'WEEKLY',  label: 'Каждую неделю' },
    { value: 'MONTHLY', label: 'Каждый месяц' }
  ];

  const RSVP_LABEL = {
    pending: 'Ждёт ответа',
    accepted: 'Буду',
    tentative: 'Возможно',
    declined: 'Не смогу'
  };

  const STATUS_MAP = {
    scheduled: 'Запланирована',
    in_progress: 'Идёт',
    completed: 'Завершена',
    cancelled: 'Отменена'
  };

  const STATUS_TONE = {
    scheduled: 'info',
    in_progress: 'gold',
    completed: 'ok',
    cancelled: 'danger'
  };

  const ITEM_TYPES = {
    note:     { label: 'Заметка',   short: 'Заметка' },
    decision: { label: 'Решение',   short: 'Решение' },
    action:   { label: 'Действие',  short: 'Действие' },
    question: { label: 'Вопрос',    short: 'Вопрос' }
  };

  /* ══════════════════════════════════════════════════════════════════════════
     Даты
     ══════════════════════════════════════════════════════════════════════════ */

  const MONTHS_RU = ['январь', 'февраль', 'март', 'апрель', 'май', 'июнь',
    'июль', 'август', 'сентябрь', 'октябрь', 'ноябрь', 'декабрь'];
  const MONTHS_RU_GEN = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня',
    'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
  const DAYS_RU_SHORT = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'];
  const DAYS_RU_LONG = ['понедельник', 'вторник', 'среда', 'четверг', 'пятница', 'суббота', 'воскресенье'];

  function pad2(n) { return String(n).padStart(2, '0'); }

  /** Дата → 'YYYY-MM-DD' */
  function ymd(d) {
    const x = d instanceof Date ? d : new Date(d);
    if (Number.isNaN(x.getTime())) return '';
    return `${x.getFullYear()}-${pad2(x.getMonth() + 1)}-${pad2(x.getDate())}`;
  }

  /** 'YYYY-MM-DD' → Date (локальная полночь, без сдвига часового пояса) */
  function parseYmd(s) {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s || ''));
    if (!m) return null;
    return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  }

  function daysInMonth(y, m) { return new Date(y, m + 1, 0).getDate(); }

  /** Смещение первого дня месяца: Пн = 0 */
  function firstWeekdayOffset(y, m) {
    const d = new Date(y, m, 1).getDay();
    return d === 0 ? 6 : d - 1;
  }

  function startOfWeek(date) {
    const d = new Date(date);
    const shift = d.getDay() === 0 ? 6 : d.getDay() - 1;
    d.setDate(d.getDate() - shift);
    d.setHours(0, 0, 0, 0);
    return d;
  }

  function addDays(date, n) {
    const d = new Date(date);
    d.setDate(d.getDate() + n);
    return d;
  }

  function hhmm(v) {
    const s = String(v || '');
    const m = /^(\d{1,2}):(\d{2})/.exec(s);
    return m ? `${pad2(m[1])}:${m[2]}` : '';
  }

  /** «14 ноября, пятница» */
  function formatDateHuman(s) {
    const d = parseYmd(s);
    if (!d) return String(s || '');
    const dow = (d.getDay() + 6) % 7;
    return `${d.getDate()} ${MONTHS_RU_GEN[d.getMonth()]}, ${DAYS_RU_LONG[dow]}`;
  }

  /** «14 ноя» — компактно для списков */
  function formatDateShort(s) {
    const d = parseYmd(s);
    if (!d) return String(s || '');
    return `${d.getDate()} ${MONTHS_RU_GEN[d.getMonth()].slice(0, 3)}`;
  }

  /** Метка месяца для заголовка реестра: «Ноябрь 2026» */
  function monthLabel(key) {
    const m = /^(\d{4})-(\d{2})$/.exec(String(key || ''));
    if (!m) return key;
    const name = MONTHS_RU[Number(m[2]) - 1] || '';
    return name.charAt(0).toUpperCase() + name.slice(1) + ' ' + m[1];
  }

  /** Ключ группировки 'YYYY-MM' по дате */
  function monthKey(s) {
    const m = /^(\d{4})-(\d{2})/.exec(String(s || ''));
    return m ? `${m[1]}-${m[2]}` : 'без даты';
  }

  /** «через 2 ч 15 мин» / «сейчас» / «12 мин назад» */
  function relativeTime(dateLike) {
    const d = dateLike instanceof Date ? dateLike : new Date(dateLike);
    if (Number.isNaN(d.getTime())) return '';
    const diff = d.getTime() - Date.now();
    const abs = Math.abs(diff);
    const mins = Math.round(abs / 60000);
    let txt;
    if (mins < 1) return 'сейчас';
    if (mins < 60) txt = mins + ' мин';
    else if (mins < 60 * 24) {
      const h = Math.floor(mins / 60);
      const m = mins % 60;
      txt = h + ' ч' + (m ? ' ' + m + ' мин' : '');
    } else {
      const days = Math.floor(mins / (60 * 24));
      txt = days + ' дн';
    }
    return diff >= 0 ? 'через ' + txt : txt + ' назад';
  }

  function sameDay(a, b) { return ymd(a) === ymd(b); }

  /* ══════════════════════════════════════════════════════════════════════════
     Календарь и встречи
     ══════════════════════════════════════════════════════════════════════════ */

  /** Лента событий: личные события + встречи, где я участник */
  async function loadFeed({ from, to } = {}) {
    const q = new URLSearchParams({ limit: '1000' });
    if (from) q.set('date_from', from);
    if (to) q.set('date_to', to);
    const r = await api('/api/calendar/feed?' + q.toString());
    return r?.items || r?.events || [];
  }

  function createEvent(body) { return api('/api/calendar', { method: 'POST', body }); }
  function updateEvent(id, body) { return api('/api/calendar/' + id, { method: 'PUT', body }); }
  function deleteEvent(id) { return api('/api/calendar/' + id, { method: 'DELETE' }); }

  function createMeeting(body) { return api('/api/meetings', { method: 'POST', body }); }
  function updateMeeting(id, body) { return api('/api/meetings/' + id, { method: 'PUT', body }); }
  function deleteMeeting(id) { return api('/api/meetings/' + id, { method: 'DELETE' }); }
  function loadMeeting(id) { return api('/api/meetings/' + id); }
  function loadMeetings(params) {
    const q = new URLSearchParams();
    Object.entries(params || {}).forEach(([k, v]) => { if (v != null) q.set(k, String(v)); });
    return api('/api/meetings?' + q.toString()).then((d) => d?.meetings || []);
  }
  function rsvp(id, status, comment) {
    return api('/api/meetings/' + id + '/rsvp', { method: 'PUT', body: { status, comment: comment || '' } });
  }
  function addMinutes(meetingId, body) {
    return api('/api/meetings/' + meetingId + '/minutes', { method: 'POST', body });
  }
  function updateMinute(meetingId, itemId, body) {
    return api('/api/meetings/' + meetingId + '/minutes/' + itemId, { method: 'PUT', body });
  }
  function createTaskFromMinute(meetingId, itemId) {
    return api('/api/meetings/' + meetingId + '/minutes/' + itemId + '/create-task', { method: 'POST' });
  }
  function finalizeMeeting(id, minutesText) {
    return api('/api/meetings/' + id + '/finalize', { method: 'PUT', body: { minutes_text: minutesText } });
  }
  function loadAvailability(userIds, from, to) {
    const q = new URLSearchParams({ user_ids: (userIds || []).join(','), from, to });
    return api('/api/calendar/availability?' + q.toString());
  }
  function findTime(body) { return api('/api/calendar/find-time', { method: 'POST', body }); }

  /* Кого можно приглашать на встречу.
     FIELD_WORKER и BOT исключены осознанно: это полевые рабочие и служебный
     аккаунт, у них нет рабочего места в офисе и ICS-календаря. В базе их 67 из
     108 активных, и именно из-за них список участников выглядел свалкой.
     Внешних людей приглашаем по email — ниже есть поле для гостей. */
  const OFFICE_ROLES = new Set([
    'ADMIN', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV',
    'PM', 'HEAD_PM', 'TO', 'HEAD_TO', 'BUH', 'HR', 'HR_MANAGER',
    'PROC', 'WAREHOUSE', 'OFFICE_MANAGER', 'CHIEF_ENGINEER'
  ]);

  function isOfficeUser(u) {
    if (!u) return false;
    const role = String(u.role || '').toUpperCase();
    if (role === 'FIELD_WORKER' || role === 'BOT') return false;
    /* Если роль неизвестна, но человек есть в users — не выкидываем:
       лучше показать лишнего офисного, чем потерять нового сотрудника,
       которому ещё не проставили роль. */
    if (!role) return true;
    return OFFICE_ROLES.has(role);
  }

  let _usersCache = null;
  /**
   * @param {boolean} force — сбросить кэш
   * @param {{officeOnly?: boolean}} [opts] — officeOnly по умолчанию true:
   *   для встреч нужны только офисные сотрудники.
   */
  function loadUsers(force, opts) {
    const officeOnly = !(opts && opts.officeOnly === false);
    if (_usersCache && !force) {
      return Promise.resolve(officeOnly ? _usersCache.filter(isOfficeUser) : _usersCache);
    }
    return api('/api/users?limit=500&is_active=true')
      .then((d) => {
        const list = (d?.users || []).filter((u) => u.is_active !== false && (u.name || u.login));
        _usersCache = list;
        return officeOnly ? list.filter(isOfficeUser) : list;
      })
      .catch(() => []);
  }

  /* ══════════════════════════════════════════════════════════════════════════
     Протоколы
     ══════════════════════════════════════════════════════════════════════════ */

  function loadProtocols(params) {
    const q = new URLSearchParams();
    Object.entries(params || {}).forEach(([k, v]) => {
      if (v != null && v !== '') q.set(k, String(v));
    });
    return api('/api/protocols?' + q.toString());
  }
  function loadProtocol(id) { return api('/api/protocols/' + id); }
  function createProtocol(body) { return api('/api/protocols', { method: 'POST', body }); }
  function updateProtocol(id, body) { return api('/api/protocols/' + id, { method: 'PUT', body }); }
  function deleteProtocol(id) { return api('/api/protocols/' + id, { method: 'DELETE' }); }
  function loadTemplates() { return api('/api/protocols/templates').then((d) => d?.templates || []); }
  function protocolFromMeeting(meetingId) {
    return api('/api/protocols/from-meeting/' + meetingId, { method: 'POST', body: {} });
  }
  function aiDraft(body) { return api('/api/protocols/ai-draft', { method: 'POST', body }); }

  /** Файл → текст (multipart). Не через api(): FormData идёт как есть. */
  async function extractFile(file) {
    const fd = new FormData();
    fd.append('file', file, file.name);
    return api('/api/protocols/extract', { method: 'POST', body: fd });
  }

  /** Резюме кандидата → текст (multipart). Отдельно от /extract: свой allowlist. */
  async function extractResume(file) {
    const fd = new FormData();
    fd.append('file', file, file.name);
    return api('/api/protocols/resume-extract', { method: 'POST', body: fd });
  }

  /** Приложить резюме к сохранённому протоколу (текст уже извлечён). */
  function attachResume(id, body) {
    return api('/api/protocols/' + id + '/resume', { method: 'POST', body });
  }

  /** Пересобрать заключение ИИ по сохранённому протоколу (и по резюме). */
  function reanalyzeProtocol(id) {
    return api('/api/protocols/' + id + '/reanalyze', { method: 'POST', body: {} });
  }

  /**
   * Скачать .docx протокола.
   * Не отдаём ссылку напрямую: файл за авторизацией.
   */
  async function downloadProtocolDocx(id, fallbackName) {
    const res = await api('/api/protocols/' + id + '/docx', { raw: true });
    const blob = await res.blob();
    let name = fallbackName || ('protocol-' + id + '.docx');
    const cd = res.headers.get('Content-Disposition') || '';
    const star = /filename\*=UTF-8''([^;]+)/i.exec(cd);
    if (star) {
      try { name = decodeURIComponent(star[1]); } catch (_) { /* оставляем fallback */ }
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    return name;
  }

  /* ══════════════════════════════════════════════════════════════════════════
     Мелкие утилиты
     ══════════════════════════════════════════════════════════════════════════ */

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function initials(name) {
    const base = String(name || '?').replace(/\([^)]*\)/g, ' ').trim();
    const parts = base.split(/\s+/).filter(Boolean).slice(0, 2);
    const out = parts.map((s) => {
      const m = s.match(/[\u0400-\u04FFa-zA-Z]/);
      return m ? m[0].toUpperCase() : '';
    }).join('');
    return out || '?';
  }

  /** Короткое имя: «Кудряшов О.С.» из «Кудряшов Олег Сергеевич» */
  /**
   * Короткое имя: «Климакин Дмитрий Владимирович» → «Климакин Д.В.».
   *
   * Ответственных в протоколе бывает несколько, и бэкенд хранит их одной
   * строкой через «/» («Климакин Д.В. / Зубань Р.В.»). Без разбора по «/»
   * получалось «Климакин Д./.З.Р.» — читать невозможно.
   */
  function shortName(name) {
    const raw = String(name || '').trim();
    if (!raw) return '';
    return raw.split(/\s*[\/,;]\s*/).filter(Boolean).map((part) => {
      const parts = part.split(/\s+/).filter(Boolean);
      if (parts.length < 2) return parts[0] || '';
      return parts[0] + ' ' + parts.slice(1).map((p) => p[0].toUpperCase() + '.').join('');
    }).join(' / ');
  }

  function plural(n, one, few, many) {
    const a = Math.abs(n) % 100;
    const b = a % 10;
    if (a > 10 && a < 20) return many;
    if (b > 1 && b < 5) return few;
    if (b === 1) return one;
    return many;
  }

  /** Безопасная вставка SVG (наш собственный набор, не пользовательский ввод) */
  const ICON = {
    calendar: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/></svg>',
    clock: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
    pin: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s7-6.5 7-12a7 7 0 1 0-14 0c0 5.5 7 12 7 12z"/><circle cx="12" cy="10" r="2.5"/></svg>',
    users: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/></svg>',
    plus: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
    left: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"/></svg>',
    right: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18l6-6-6-6"/></svg>',
    search: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>',
    doc: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M9 13h6M9 17h6"/></svg>',
    download: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="M7 10l5 5 5-5"/><path d="M12 15V3"/></svg>',
    sparkle: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z"/><path d="M19 15l.9 2.1L22 18l-2.1.9L19 21l-.9-2.1L16 18l2.1-.9z"/></svg>',
    upload: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="M17 8l-5-5-5 5"/><path d="M12 3v12"/></svg>',
    video: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M23 7l-7 5 7 5V7z"/><rect x="1" y="5" width="15" height="14" rx="2"/></svg>',
    mic: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><path d="M12 19v3"/></svg>',
    check: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5"/></svg>',
    x: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>',
    trash: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/></svg>',
    edit: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.12 2.12 0 0 1 3 3L12 15l-4 1 1-4z"/></svg>',
    template: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18M9 21V9"/></svg>',
    arrow: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14M12 5l7 7-7 7"/></svg>',
    refresh: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><path d="M21 3v5h-5"/></svg>'
  };

  global.AsgardMeetAPI = {
    api,
    token,
    EVENT_TYPES,
    eventTypeInfo,
    REMINDER_OPTS,
    RECUR_OPTS,
    RSVP_LABEL,
    STATUS_MAP,
    STATUS_TONE,
    ITEM_TYPES,
    MONTHS_RU,
    MONTHS_RU_GEN,
    DAYS_RU_SHORT,
    DAYS_RU_LONG,
    ymd,
    parseYmd,
    daysInMonth,
    firstWeekdayOffset,
    startOfWeek,
    addDays,
    hhmm,
    formatDateHuman,
    formatDateShort,
    monthLabel,
    monthKey,
    relativeTime,
    sameDay,
    loadFeed,
    createEvent,
    updateEvent,
    deleteEvent,
    createMeeting,
    updateMeeting,
    deleteMeeting,
    loadMeeting,
    loadMeetings,
    rsvp,
    addMinutes,
    updateMinute,
    createTaskFromMinute,
    finalizeMeeting,
    loadAvailability,
    findTime,
    loadUsers,
    OFFICE_ROLES,
    isOfficeUser,
    loadProtocols,
    loadProtocol,
    createProtocol,
    updateProtocol,
    deleteProtocol,
    loadTemplates,
    protocolFromMeeting,
    aiDraft,
    extractFile,
    extractResume,
    attachResume,
    reanalyzeProtocol,
    downloadProtocolDocx,
    esc,
    initials,
    shortName,
    plural,
    ICON
  };
})(typeof window !== 'undefined' ? window : global);
