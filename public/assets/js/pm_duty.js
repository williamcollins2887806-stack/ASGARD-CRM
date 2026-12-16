/**
 * PM Calculations page — #/pm-calculations (alias #/pm-duty)
 * Visual shell: hero, rating badge, tabs, queue, gantt, leaderboard.
 * RpReviewModal / calc business logic untouched.
 */
window.AsgardPmDutyPage = (function () {
  const { esc, toast, showModal, hideModal } = AsgardUI;
  const API = AsgardRegistryApi;
  const fmtDate = (v) => API.fmtDate(v);

  const ALLOWED = ['ADMIN', 'PM', 'HEAD_PM', 'TO', 'HEAD_TO', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV'];
  const ASSIGN = ['ADMIN', 'TO', 'HEAD_TO', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV'];
  const LEADERBOARD = ['ADMIN', 'HEAD_PM', 'TO', 'HEAD_TO', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV'];
  const WRITE_NORMS = ['ADMIN', 'PM', 'HEAD_PM', 'TO', 'HEAD_TO'];

  const QUEUE_TABS = [
    { id: 'analysis', label: 'Анализ' },
    { id: 'calc', label: 'Просчёты' },
    { id: 'mine', label: 'Мои' },
    { id: 'archive', label: 'Архив' },
    // ── Мимир (требование РП 17.11.2026) ──────────────────────────────────
    // «Рядом с Анализ, Мои, Просчёты, Справочник — вкладка Мимир. Открываю
    // его и открывается окно как чат с ГПТ на весь экран». Вкладка стоит
    // в этом же ряду, но чат НЕ встраивается внутрь: он открывается
    // полноэкранным оверлеем (z-index 20080), иначе в него неудобно писать.
    { id: 'mimir', label: 'Мимир' },
    { id: 'norms', label: 'Справочник' }
  ];

  function userRoles(user) {
    if (!user) return [];
    if (window.AsgardAuth && typeof AsgardAuth.normalizeUserRoles === 'function') {
      return AsgardAuth.normalizeUserRoles(user);
    }
    return user.role ? [user.role] : [];
  }

  function userCan(user, roles) {
    if (!user) return false;
    if (user.role === 'ADMIN') return true;
    const rs = userRoles(user);
    return roles.some((r) => rs.includes(r));
  }

  function isoDate(d) {
    const x = d || new Date();
    try {
      return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Europe/Moscow',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
      }).format(x instanceof Date ? x : new Date(x));
    } catch (_) {
      const y = x instanceof Date ? x : new Date(x);
      return y.getFullYear() + '-' + String(y.getMonth() + 1).padStart(2, '0') + '-' + String(y.getDate()).padStart(2, '0');
    }
  }

  function addDays(dateStr, n) {
    const d = new Date(dateStr + 'T12:00:00');
    d.setDate(d.getDate() + n);
    return isoDate(d);
  }

  function weekPreset(kind) {
    const today = new Date();
    const dow = today.getDay();
    const monOffset = dow === 0 ? -6 : 1 - dow;
    const mon = new Date(today);
    mon.setDate(today.getDate() + monOffset);
    const fri = new Date(mon);
    fri.setDate(mon.getDate() + 4);
    if (kind === 'today6') {
      return { start: isoDate(today), end: addDays(isoDate(today), 6) };
    }
    if (kind === 'thisWeek') {
      return { start: isoDate(mon), end: isoDate(fri) };
    }
    if (kind === 'nextWeek') {
      mon.setDate(mon.getDate() + 7);
      fri.setDate(fri.getDate() + 7);
      return { start: isoDate(mon), end: isoDate(fri) };
    }
    return { start: isoDate(today), end: addDays(isoDate(today), 6) };
  }

  function parseHashTab() {
    const h = location.hash || '';
    const q = h.indexOf('?');
    if (q < 0) return 'analysis';
    const params = new URLSearchParams(h.slice(q + 1));
    let t = params.get('tab') || 'analysis';
    if (t === 'drafts' || t === 'need_report') t = t === 'need_report' ? 'analysis' : 'calc';
    if (t === 'my_reviewed') t = 'archive';
    return QUEUE_TABS.some((x) => x.id === t) ? t : 'analysis';
  }

  function queueSourceLabel(row, tab) {
    if (row.queue_source) return row.queue_source;
    if (tab === 'analysis') return 'Дежурная очередь';
    if (tab === 'mine') {
      if (row.phase === 'calc') return 'Просчёт';
      if (row.analysis_owner_name) return 'Хозяин: ' + row.analysis_owner_name;
      if (row.started_by_name) return 'Начал: ' + row.started_by_name;
      return 'Моё участие';
    }
    if (row.created_by_name) return 'Назначил ТО';
    return '—';
  }

  function tabHint(tab) {
    if (tab === 'analysis') return 'Быстрый анализ: подаём / не подаём (дежурная очередь «рассмотрение»)';
    if (tab === 'calc') return 'Назначили мне + черновики — полный просчёт со сметой';
    if (tab === 'mine') return 'Тендеры, которые вы начинали или считали. Пока анализ не закрыт — можно править вместе с дежурным.';
    if (tab === 'norms') return 'Нормы выработки, химия, оборудование — мини-калькулятор без ИИ';
    if (tab === 'mimir') return 'Чат по тендеру: документы, контрагент, анализ и просчёт. Открывается на весь экран';
    return 'Закрытые отчёты — бывший «Свод расчётов»';
  }

  function moneyRu(n) {
    const v = Number(n);
    if (!Number.isFinite(v) || v <= 0) return '';
    return v.toLocaleString('ru-RU', { maximumFractionDigits: 0 }) + ' ₽';
  }

  /**
   * Баннер участия: платное / бесплатное.
   *
   * Платное — заметно, потому что это деньги и решение: с суммой, если
   * заполнена (`participation_fee`). Бесплатное — норма по умолчанию (1353 из
   * 1364 тендеров), поэтому ярлык в заголовке был бы шумом: 12 одинаковых
   * «Бесплатно» в списке не читаются, а платное в них теряется. Тихая
   * подпись в мете — информация есть, ряд не забит.
   *
   * @param {object} row
   * @param {'title'|'meta'} slot — где рисуем
   */
  function participationBadgeHtml(row, slot) {
    const isPaid = row.participation_paid === true || row.participation_paid === 't';
    if (slot === 'meta') {
      if (isPaid) return '';
      if (row.participation_paid === false || row.participation_paid === 'f') {
        return '<span class="pm-duty-meta-note">участие бесплатное</span>';
      }
      return '';
    }
    if (!isPaid) return '';
    const fee = moneyRu(row.participation_fee);
    return '<span class="pm-duty-pay is-paid" title="Участие в тендере платное' +
      (fee ? ': ' + fee : '') + '">' +
      '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true">' +
      '<rect x="2" y="6" width="20" height="12" rx="2"/><circle cx="12" cy="12" r="2.4"/></svg>' +
      'Платное участие' + (fee ? ' · ' + esc(fee) : '') + '</span>';
  }

  /**
   * Колокольчик непрочитанных сообщений ТО в чате карточки.
   * Молчит, когда читать нечего — иначе значок теряет смысл.
   */
  function threadBellHtml(row) {
    const n = Number(row.thread_unread) || 0;
    if (!n) return '';
    const last = row.last_message || null;
    let tip = n + ' непрочитанных сообщений ТО в чате';
    if (last && last.author) {
      tip += ' · последнее от ' + last.author;
      if (last.body) tip += ': ' + String(last.body).slice(0, 90);
    }
    return '<button type="button" class="pm-duty-bell has-unread" data-id="' + row.id + '" ' +
      'title="' + esc(tip) + '" aria-label="' + esc(tip) + '">' +
      '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
      'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>' +
      '<span class="pm-duty-bell-count">' + (n > 99 ? '99+' : n) + '</span>' +
      '</button>';
  }

  /** Кого привлёк ТО: инициалы в кружках + имена текстом при 1–2 участниках. */
  function collaboratorsHtml(row) {
    const list = Array.isArray(row.collaborators) ? row.collaborators : [];
    if (!list.length) return '';
    const initials = (name) => String(name || '?').trim().split(/\s+/).slice(0, 2)
      .map((w) => w.charAt(0).toUpperCase()).join('') || '?';
    const names = list.map((c) => String(c && c.name || '').trim()).filter(Boolean);
    const shown = names.slice(0, 3).join(', ') + (names.length > 3 ? ' +' + (names.length - 3) : '');
    return '<span class="pm-duty-collab" title="Привлечённые участники: ' + esc(names.join(', ')) + '">' +
      '<span class="pm-duty-collab-avs" aria-hidden="true">' +
        list.slice(0, 3).map((c) =>
          '<span class="pm-duty-collab-av" title="' + esc(c.name) + '">' + esc(initials(c.name)) + '</span>'
        ).join('') +
        (list.length > 3 ? '<span class="pm-duty-collab-av pm-duty-collab-av--more">+' + (list.length - 3) + '</span>' : '') +
      '</span>' +
      '<span class="pm-duty-collab-names">' + esc(shown) + '</span>' +
    '</span>';
  }


  function queueStatusLabel(row) {
    if (row.is_final) return 'Отчёт готов';
    if (row.needs_calc || row.need_calc_label) return 'Нужен просчёт';
    if (row.phase === 'calc' || row.analysis_finalized_at) return 'Анализ закрыт · просчёт';
    if (row.decision === 'submit') return 'Подаём';
    if (row.decision === 'reject') return 'Не подаём';
    if (row.review_id && !row.is_final) return 'Черновик';
    return 'Новый';
  }

  // Открытые — относительно сегодня. Закрытые (Архив) — относительно даты
  // закрытия: видно, ушли ли в просрочку / горели / закрыли в сроке.
  // KPI «просрочено» закрытые всё равно не считает (см. queueKpis).
  function deadlineTone(docsDeadline, opts) {
    const closed = !!(opts && (opts.closed || opts.is_final));
    if (!docsDeadline) return { cls: 'pm-duty-dl--none', label: 'без срока' };
    const d = String(docsDeadline).slice(0, 10);
    const asOfRaw = closed && opts && opts.asOf ? opts.asOf : null;
    const asOf = asOfRaw ? String(asOfRaw).slice(0, 10) : isoDate();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf)) {
      return { cls: 'pm-duty-dl--none', label: closed ? 'закрыт' : 'без срока' };
    }
    if (d < asOf) return { cls: 'pm-duty-dl--over', label: 'просрочен' };
    const soon = addDays(asOf, 3);
    if (d <= soon) return { cls: 'pm-duty-dl--hot', label: 'горит' };
    return { cls: 'pm-duty-dl--ok', label: 'в сроке' };
  }

  function gradeClass(grade) {
    const g = String(grade || 'E').toUpperCase();
    return 'pm-duty-grade pm-duty-grade--' + g.toLowerCase();
  }

  function ratingRingSvg(score, grade) {
    const s = Math.max(0, Math.min(100, Number(score) || 0));
    const r = 42;
    const c = 2 * Math.PI * r;
    const offset = c * (1 - s / 100);
    const tone = String(grade || 'E').toLowerCase();
    return '<svg class="pm-duty-ring pm-duty-ring--' + tone + '" viewBox="0 0 100 100" aria-hidden="true">' +
      '<circle class="pm-duty-ring-track" cx="50" cy="50" r="' + r + '" fill="none"/>' +
      '<circle class="pm-duty-ring-val" cx="50" cy="50" r="' + r + '" fill="none" ' +
        'stroke-dasharray="' + c.toFixed(2) + '" stroke-dashoffset="' + offset.toFixed(2) + '" ' +
        'transform="rotate(-90 50 50)"/>' +
      '</svg>';
  }

  function periodProgress(start, end) {
    if (!start || !end) return null;
    const s = new Date(String(start).slice(0, 10) + 'T12:00:00').getTime();
    const e = new Date(String(end).slice(0, 10) + 'T12:00:00').getTime();
    const n = new Date(isoDate() + 'T12:00:00').getTime();
    if (!(e > s)) return 100;
    const p = ((n - s) / (e - s)) * 100;
    return Math.max(0, Math.min(100, Math.round(p)));
  }

  function initials(name) {
    const parts = String(name || '?').trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return '?';
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0][0] + parts[1][0]).toUpperCase();
  }

  function renderDutyGantt(items) {
    if (!items || !items.length) {
      return '<div class="pm-duty-gantt pm-duty-gantt--empty"><p class="muted">Нет периодов в графике</p></div>';
    }
    const nowStr = isoDate();
    const viewStart = addDays(nowStr, -3);
    const viewEnd = addDays(nowStr, 21);
    const startMs = new Date(viewStart + 'T12:00:00').getTime();
    const endMs = new Date(viewEnd + 'T12:00:00').getTime();
    const span = Math.max(1, endMs - startMs);

    function pctIso(iso) {
      const t = new Date(String(iso).slice(0, 10) + 'T12:00:00').getTime();
      return ((t - startMs) / span) * 100;
    }

    function intersectsViewport(ps, pe) {
      const a = String(ps).slice(0, 10);
      const b = String(pe).slice(0, 10);
      return a <= viewEnd && b >= viewStart;
    }

    const visible = (items || []).filter((r) => intersectsViewport(r.period_start, r.period_end));
    if (!visible.length) {
      return '<div class="pm-duty-gantt pm-duty-gantt--empty"><p class="muted">Нет периодов в ближайшие 3 недели</p></div>';
    }

    const byPm = new Map();
    visible.forEach((r) => {
      const key = String(r.pm_user_id);
      if (!byPm.has(key)) {
        byPm.set(key, { pm_user_id: r.pm_user_id, pm_name: r.pm_name, periods: [] });
      }
      byPm.get(key).periods.push(r);
    });

    const groups = Array.from(byPm.values()).sort((a, b) => {
      const aAct = a.periods.some((p) => nowStr >= String(p.period_start).slice(0, 10) && nowStr <= String(p.period_end).slice(0, 10));
      const bAct = b.periods.some((p) => nowStr >= String(p.period_start).slice(0, 10) && nowStr <= String(p.period_end).slice(0, 10));
      if (aAct !== bAct) return aAct ? -1 : 1;
      return String(a.pm_name || '').localeCompare(String(b.pm_name || ''), 'ru');
    });

    const nowPct = Math.max(0, Math.min(100, pctIso(nowStr)));
    const ticks = [];
    for (let i = 0; i <= 4; i++) {
      const d = addDays(viewStart, Math.round((i / 4) * 24));
      ticks.push({
        left: (i / 4) * 100,
        label: d.slice(8, 10) + '.' + d.slice(5, 7)
      });
    }

    let html = '<div class="pm-duty-gantt">' +
      '<div class="pm-duty-gantt-scale">' +
      ticks.map((t) => '<span style="left:' + t.left + '%">' + esc(t.label) + '</span>').join('') +
      '</div>';

    groups.slice(0, 16).forEach((g) => {
      const active = g.periods.some((p) => nowStr >= String(p.period_start).slice(0, 10) && nowStr <= String(p.period_end).slice(0, 10));
      const bars = g.periods.map((r) => {
        let leftIso = String(r.period_start).slice(0, 10);
        // exclusive end (+1 день) — inclusive period_end рисуется целиком
        let rightIso = addDays(String(r.period_end).slice(0, 10), 1);
        if (leftIso < viewStart) leftIso = viewStart;
        const viewRight = addDays(viewEnd, 1);
        if (rightIso > viewRight) rightIso = viewRight;
        const left = Math.max(0, Math.min(100, pctIso(leftIso)));
        const right = Math.max(0, Math.min(100, pctIso(rightIso)));
        const w = right - left;
        if (w <= 0.05) return '';
        const barActive = nowStr >= String(r.period_start).slice(0, 10) && nowStr <= String(r.period_end).slice(0, 10);
        const tip = (r.pm_name ? r.pm_name + ': ' : '') + fmtDate(r.period_start) + ' — ' + fmtDate(r.period_end);
        return '<div class="pm-duty-gantt-bar' + (barActive ? ' active' : '') + '" style="left:' + left + '%;width:' + w + '%" title="' +
          esc(tip) + '"></div>';
      }).join('');

      html += '<div class="pm-duty-gantt-row' + (active ? ' is-active' : '') + '">' +
        '<div class="pm-duty-gantt-who" title="' + esc(g.pm_name || '') + '">' +
          '<span class="pm-duty-avatar" aria-hidden="true">' + esc(initials(g.pm_name)) + '</span>' +
          '<span class="pm-duty-gantt-name">' + esc(g.pm_name) + '</span>' +
        '</div>' +
        '<div class="pm-duty-gantt-track">' +
          '<div class="pm-duty-gantt-today" style="left:' + nowPct + '%" title="Сегодня ' + esc(nowStr) + '"></div>' +
          bars +
        '</div>' +
      '</div>';
    });
    return html + '</div>';
  }

  function openRatingDrawer(payload) {
    const r = payload && (payload.rating || payload);
    const user = (payload && payload.user) || {};
    if (!r || r.empty) {
      toast(r && r.empty ? 'Недостаточно данных для оценки в этом окне' : 'Нет данных рейтинга', 'err');
      return;
    }
    const comps = r.components || {};
    const pens = r.penalties || {};
    const bons = r.bonuses || {};
    const recs = r.recommendations || [];

    const row = (key, label) => {
      const c = comps[key] || {};
      const score = c.score != null ? c.score : 0;
      return '<div class="pm-duty-break-row">' +
        '<div class="pm-duty-break-meta"><span>' + esc(label) + '</span><strong>' + score + '</strong></div>' +
        '<div class="pm-duty-break-bar"><i style="width:' + Math.max(0, Math.min(100, score)) + '%"></i></div>' +
        '<div class="pm-duty-break-sub muted">' + esc(describeComp(key, c)) + '</div>' +
      '</div>';
    };

    function describeComp(key, c) {
      if (key === 'take') return 'Взято ' + (c.taken || 0) + ' из пула ' + (c.pool || 0);
      if (key === 'completion') return 'Закрыто ' + (c.done || 0) + ' из взятых ' + (c.taken || 0);
      if (key === 'speed') {
        return c.median_hours != null
          ? ('Медиана ' + c.median_hours + ' ч · цель ' + (c.target_hours || 24) + ' ч')
          : 'Мало закрытий для медианы';
      }
      if (key === 'discipline') return 'Отказы с причиной ' + (c.reject_with_preset || 0) + '/' + (c.reject_total || 0);
      if (key === 'collab') {
        // Приглашение без активности тоже показываем: иначе «0 из норма 3» читается
        // как «я никого не привлекал», хотя коллега приглашён и ещё не отреагировал.
        const parts = [];
        if (c.active) parts.push('активных ' + c.active);
        if (c.pending) parts.push('ожидают ' + c.pending);
        const detail = parts.length ? ' (' + parts.join(' · ') + ')' : '';
        return 'Приглашений ' + (c.invites || 0) + ' · зачтено ' + (c.active || 0) +
          (c.pending ? ' + ' + c.pending + '×0.5' : '') + ' / норма ' + (c.norm || 3) + detail;
      }
      return '';
    }

    const penLines = [];
    if (pens.overdue && pens.overdue.points) penLines.push('Просрочки: −' + pens.overdue.points + ' (' + (pens.overdue.count || 0) + ')');
    if (pens.abandoned && pens.abandoned.points) penLines.push('Брошенные: −' + pens.abandoned.points + ' (' + (pens.abandoned.count || 0) + ')');
    if (pens.reject_no_preset && pens.reject_no_preset.points) penLines.push('Отказ без пресета: −' + pens.reject_no_preset.points);
    if (pens.registry_cancel && pens.registry_cancel.points) penLines.push('Хаотичная отмена: −' + pens.registry_cancel.points);

    const bonusLines = [];
    if (bons.collab_active && bons.collab_active.points) {
      bonusLines.push('Привлечение коллег: +' + bons.collab_active.points);
    }
    if (bons.volume && bons.volume.points) {
      bonusLines.push('Объём закрытий (' + (bons.volume.count || 0) + '): +' + bons.volume.points);
    }

    const windowLabel = r.window_kind === 'duty'
      ? 'смена'
      : (r.window_kind === 'd90' ? '90 дней' : '30 дней');

    const html =
      '<div class="pm-duty-drawer">' +
        '<div class="pm-duty-drawer-head">' +
          '<div class="' + gradeClass(r.grade) + '">' + esc(r.grade || '—') + '</div>' +
          '<div>' +
            '<div class="pm-duty-drawer-score">' + esc(String(r.score != null ? r.score : '—')) + '<small>/100</small></div>' +
            '<div class="muted">' + esc(user.name || 'РП') + ' · ' + esc(windowLabel) +
              (r.period_start ? (' · ' + fmtDate(r.period_start) + '–' + fmtDate(r.period_end)) : '') +
            '</div>' +
          '</div>' +
        '</div>' +
        '<div class="pm-duty-break-list">' +
          row('take', 'Покрытие очереди') +
          row('completion', 'Закрытие анализа') +
          row('speed', 'Скорость') +
          row('discipline', 'Дисциплина') +
          row('collab', 'Коллаборация') +
        '</div>' +
        (penLines.length
          ? '<div class="pm-duty-drawer-block"><h4>Штрафы хаоса</h4><ul>' + penLines.map((x) => '<li>' + esc(x) + '</li>').join('') + '</ul></div>'
          : '') +
        (bonusLines.length
          ? '<div class="pm-duty-drawer-block"><h4>Бонусы</h4><ul>' + bonusLines.map((x) => '<li>' + esc(x) + '</li>').join('') + '</ul></div>'
          : '') +
        '<div class="pm-duty-drawer-block"><h4>Рекомендации</h4><ul class="pm-duty-recs">' +
          (recs.length ? recs.map((x) => '<li>' + esc(x) + '</li>').join('') : '<li class="muted">Нет рекомендаций</li>') +
        '</ul></div>' +
      '</div>';

    showModal({
      title: 'Эффективность анализа',
      wide: true,
      html: html
    });
  }

  async function render({ layout, title, query }) {
    const auth = await AsgardAuth.requireUser();
    if (!auth) { location.hash = '#/login'; return; }
    const user = auth.user;
    if (!userCan(user, ALLOWED)) {
      toast('Нет доступа', 'err');
      location.hash = '#/home';
      return;
    }

    const canAssign = userCan(user, ASSIGN);
    const canLeaderboard = userCan(user, LEADERBOARD);

    let tab = (query && query.tab) || parseHashTab();
    let items = [];
    let roster = [];
    let duty = null;
    let isDuty = false;
    let banner = null;
    let queueMode = 'duty';
    let pms = [];
    let form = { pm_user_id: '', period_start: '', period_end: '' };
    let editId = null;
    let myRating = null;
    let dutyRating = null;
    let leaderboard = [];
    let lbWindow = 'd30';
    let tabCounts = {};

    async function loadQueue() {
      if (tab === 'norms') {
        items = [];
        banner = null;
        queueMode = 'duty';
        return;
      }
      const d = await API.loadPmDutyQueue(tab);
      items = d.items || [];
      banner = d.banner;
      duty = d.duty;
      isDuty = !!d.is_duty;
      queueMode = d.queue_mode || (isDuty ? 'duty' : 'preview');
    }

    /** Счётчики вкладок: каждая вкладка — свой WHERE, поэтому считаем все сразу. */
    async function loadCounts() {
      try {
        const c = await API.loadPmDutyQueueCounts();
        tabCounts = c || {};
      } catch (_) {
        tabCounts = {};
      }
    }

    async function loadRoster() {
      const d = await API.loadPmDutyRoster(50);
      roster = d.items || [];
    }

    async function loadCurrent() {
      const d = await API.loadPmDutyCurrent();
      duty = d.duty || duty;
      if (d.is_duty != null) isDuty = !!d.is_duty;
      else if (duty && duty.pm_user_id) isDuty = Number(duty.pm_user_id) === Number(user.id);
    }

    async function loadRatings() {
      try {
        const meDuty = await API.loadPmDutyRatingMe('duty');
        dutyRating = meDuty.rating || null;
      } catch (_) { dutyRating = null; }
      try {
        const me30 = await API.loadPmDutyRatingMe('d30');
        myRating = me30.rating || null;
      } catch (_) { myRating = null; }
      if (canLeaderboard) {
        try {
          const lb = await API.loadPmDutyLeaderboard(lbWindow === 'd90' ? '90' : '30', 12);
          leaderboard = lb.items || [];
        } catch (_) { leaderboard = []; }
      }
    }

    function queueKpis() {
      const today = isoDate();
      let overdue = 0;
      let hot = 0;
      let drafts = 0;
      items.forEach((row) => {
        // Закрытые отчёты не входят в «просрочено / горят» — иначе Архив
        // раздувает KPI по историческим docs_deadline.
        if (row.is_final) return;
        const d = row.docs_deadline ? String(row.docs_deadline).slice(0, 10) : '';
        if (d && d < today) overdue += 1;
        else if (d && d <= addDays(today, 3)) hot += 1;
        if (row.review_id && !row.analysis_finalized_at) drafts += 1;
      });
      return { total: items.length, overdue, hot, drafts };
    }

    function renderHero() {
      // Hero/бейдж: всегда предпочитаем d30; duty=0 / empty не маскируют живой d30.
      const d30Ok = myRating && !myRating.empty;
      const dutyOk = dutyRating && !dutyRating.empty;
      const rating = d30Ok ? myRating : (dutyOk ? dutyRating : null);
      const ratingWindowLabel = rating && rating.window_kind === 'duty' ? 'смены' : '30 дней';
      const dutyChip = (isDuty && dutyOk && rating && rating.window_kind !== 'duty')
        ? ('<span class="pm-duty-rating-duty-chip" title="Рейтинг текущей смены">смена · ' +
            esc(String(dutyRating.grade || '')) + ' ' + esc(String(dutyRating.score)) + '</span>')
        : '';
      const progress = duty ? periodProgress(duty.period_start, duty.period_end) : null;
      const kpis = tab === 'norms' ? null : queueKpis();
      const who = duty && duty.pm_name
        ? ('<strong>' + esc(duty.pm_name) + '</strong>')
        : '<span class="muted">не назначен</span>';
      const topRec = rating && rating.recommendations && rating.recommendations[0]
        ? rating.recommendations[0]
        : '';

      const badge = rating
        ? ('<button type="button" class="pm-duty-rating-badge" id="pmDutyRatingBadge" title="Расшифровка эффективности · ' + ratingWindowLabel + '">' +
            '<div class="pm-duty-rating-visual">' +
              ratingRingSvg(rating.score, rating.grade) +
              '<div class="pm-duty-rating-core">' +
                '<span class="' + gradeClass(rating.grade) + '">' + esc(rating.grade) + '</span>' +
                '<span class="pm-duty-rating-score">' + esc(String(rating.score)) + '</span>' +
              '</div>' +
            '</div>' +
            '<span class="pm-duty-rating-label">рейтинг · ' + ratingWindowLabel + '</span>' +
            dutyChip +
            (topRec ? '<span class="pm-duty-rating-tip">' + esc(topRec) + '</span>' : '') +
            '<span class="pm-duty-rating-cta">подробнее</span></button>')
        : '<div class="pm-duty-rating-badge is-empty"><span class="pm-duty-rating-score">—</span><span class="pm-duty-rating-label">рейтинг появится после расчёта</span></div>';

      return '<section class="pm-duty-hero' + (isDuty ? ' is-you' : '') + '">' +
        '<div class="pm-duty-hero-glow" aria-hidden="true"></div>' +
        '<div class="pm-duty-hero-main">' +
          '<div class="pm-duty-hero-kicker">Дежурство РП · быстрый анализ</div>' +
          '<div class="pm-duty-hero-title">Дежурный: ' + who +
            (isDuty ? ' <span class="pm-duty-chip pm-duty-chip--you">это вы</span>' : '') +
          '</div>' +
          (duty && duty.period_start
            ? ('<div class="pm-duty-hero-period">' +
                '<span>' + esc(fmtDate(duty.period_start)) + ' — ' + esc(fmtDate(duty.period_end)) + '</span>' +
                (progress != null
                  ? ('<div class="pm-duty-progress-wrap"><span class="pm-duty-progress-label">' + progress + '% периода</span>' +
                      '<div class="pm-duty-progress" aria-label="Прогресс периода"><i style="width:' + progress + '%"></i></div></div>')
                  : '') +
              '</div>')
            : '<div class="pm-duty-hero-period muted">Нет активного периода в графике</div>') +
          (kpis
            ? ('<div class="pm-duty-kpi-strip">' +
                '<div class="pm-duty-kpi"><b>' + kpis.total + '</b><span>в этой вкладке</span></div>' +
                '<div class="pm-duty-kpi"><b>' + kpis.drafts + '</b><span>черновики</span></div>' +
                '<div class="pm-duty-kpi' + (kpis.hot ? ' is-hot' : '') + '"><b>' + kpis.hot + '</b><span>горят</span></div>' +
                '<div class="pm-duty-kpi' + (kpis.overdue ? ' is-over' : '') + '"><b>' + kpis.overdue + '</b><span>просрочено</span></div>' +
              '</div>')
            : '') +
        '</div>' +
        '<div class="pm-duty-hero-side">' + badge + '</div>' +
      '</section>';
    }

    function renderTabs() {
      function badgeCount(id) {
        if (tabCounts && tabCounts[id] != null) return Number(tabCounts[id]) || 0;
        return id === tab ? items.length : null;
      }
      return '<div class="pm-duty-tabs-wrap">' +
        '<div class="pm-duty-tabs" role="tablist">' +
        QUEUE_TABS.map((t) => {
          const n = badgeCount(t.id);
          return '<button type="button" role="tab" class="pm-duty-tab' + (tab === t.id ? ' is-active' : '') +
            '" data-tab="' + t.id + '" aria-selected="' + (tab === t.id ? 'true' : 'false') + '">' +
            esc(t.label) +
            (n ? '<em>' + n + '</em>' : '') +
          '</button>';
        }).join('') +
        '</div>' +
        '<p class="pm-duty-tab-hint muted">' + esc(tabHint(tab)) + '</p></div>';
    }

    function renderQueue() {
      if (!items.length) {
        const emptyTitle = tab === 'analysis' && !isDuty
          ? 'Очередь анализа пуста'
          : 'Пока пусто';
        const emptyBody = (banner && banner.message)
          ? banner.message
          : (tab === 'analysis'
            ? 'Когда появятся тендеры в «рассмотрение», они будут здесь с дедлайнами и статусом.'
            : 'В этой вкладке пока нет записей.');
        return '<div class="pm-duty-empty">' +
          '<div class="pm-duty-empty-icon" aria-hidden="true">◇</div>' +
          '<h4>' + esc(emptyTitle) + '</h4>' +
          '<p>' + esc(emptyBody) + '</p>' +
        '</div>';
      }

      const previewCount = items.filter((x) => x.preview || x.queue_mode === 'preview').length;
      const liveBar = tab === 'analysis' && !isDuty
        ? ('<div class="pm-duty-livebar">' +
            '<span class="pm-duty-live-dot" aria-hidden="true"></span>' +
            '<strong>' + items.length + '</strong> в очереди анализа' +
            (previewCount ? (' · <span class="muted">' + previewCount + ' просмотр</span>') : '') +
            (queueMode.indexOf('oversight') >= 0 ? ' · <span class="pm-duty-live-tag">обзор ТО</span>' : '') +
          '</div>')
        : (tab === 'analysis' && isDuty
          ? ('<div class="pm-duty-livebar is-duty">' +
              '<span class="pm-duty-live-dot" aria-hidden="true"></span>' +
              '<strong>' + items.length + '</strong> на вас как на дежурного' +
            '</div>')
          : '');

      return liveBar + '<div class="pm-duty-queue">' + items.map((row, idx) => {
        const st = queueStatusLabel(row);
        const isPreview = !!(row.preview || row.queue_mode === 'preview') && row.can_report !== true;
        const canReport = (typeof row.can_report === 'boolean')
          ? row.can_report
          : (((tab === 'analysis' || tab === 'calc') && !row.is_final)
            || (tab === 'mine' && !!row.can_edit));
        const canOpen = tab === 'archive' || (tab === 'mine' && !row.can_edit)
          || (isPreview && tab === 'analysis')
          || (tab === 'analysis' && !canReport);
        const src = queueSourceLabel(row, tab);
        const tone = deadlineTone(row.docs_deadline, {
          closed: !!row.is_final,
          // closed_at из лога finalize; updated_at после финала врёт (бампы).
          asOf: row.closed_at || row.analysis_finalized_at || row.review_updated_at || null
        });
        let actionBtn = '';
        if (canReport && !isPreview) {
          actionBtn = '<button type="button" class="btn mini duty-report" data-id="' + row.id + '">Отчёт</button>';
        } else if (canOpen || isPreview) {
          actionBtn = '<button type="button" class="btn mini ghost duty-report" data-id="' + row.id + '" data-preview="' + (isPreview ? '1' : '0') + '">' +
            (isPreview ? 'Смотреть' : 'Открыть') + '</button>';
        }
        const pillCls = row.is_final ? ' ok' : ((st === 'Нужен просчёт' || st === 'Черновик') ? ' warn' : '');
        const needCalcTag = (row.needs_calc || st === 'Нужен просчёт')
          ? ' <span class="pm-duty-need-calc-tag">Нужен просчёт</span>' : '';
        const showUrgency = !row.is_final;
        const payBadge = participationBadgeHtml(row, 'title');
        const collab = collaboratorsHtml(row);
        const bell = threadBellHtml(row);
        // Комментарий ТО — отдельной строкой: он объясняет, почему карточка
        // здесь («Можно Гуськову на рассмотрение»), и это первое, что читают.
        const commentLine = row.comment_short
          ? '<div class="pm-duty-to-comment" title="' + esc(row.comment_to || '') + '">' +
              '<span class="pm-duty-to-comment-tag">ТО</span>' +
              '<span class="pm-duty-to-comment-text">' + esc(row.comment_short) + '</span>' +
            '</div>'
          : '';
        return '<article class="pm-duty-row ' + tone.cls + (isPreview ? ' is-preview' : '') + '" style="--i:' + idx + '">' +
          '<div class="pm-duty-row-id">#' + row.id + '</div>' +
          '<div class="pm-duty-row-main">' +
            '<div class="pm-duty-row-title">' + esc(row.customer_name || '—') +
              needCalcTag +
              (isPreview ? ' <span class="pm-duty-preview-tag">просмотр</span>' : '') +
              (showUrgency && row.deadline_hot ? ' <span class="pm-duty-hot-tag">дедлайн ≤2д</span>' : '') +
              (showUrgency && row.stale_idle && !row.deadline_hot ? ' <span class="pm-duty-stale-tag">без движения 24ч+</span>' : '') +
              payBadge +
            '</div>' +
            '<div class="pm-duty-row-sub muted" title="' + esc(row.tender_title || '') + '">' + esc(row.tender_title || '') + '</div>' +
            commentLine +
            '<div class="pm-duty-row-meta">' +
              '<span class="pm-duty-dl ' + tone.cls + '">' + esc(fmtDate(row.docs_deadline)) + ' · ' + esc(tone.label) + '</span>' +
              '<span class="muted">' + esc(src) + '</span>' +
              participationBadgeHtml(row, 'meta') +
              collab +
            '</div>' +
          '</div>' +
          '<div class="pm-duty-row-status"><span class="pill' + pillCls + '">' + esc(st) + '</span>' + bell + '</div>' +
          '<div class="pm-duty-row-act">' + actionBtn + '</div>' +
        '</article>';
      }).join('') + '</div>';
    }

    function renderAssignAndRoster() {
      if (tab === 'norms') return '';

      if (!canAssign) {
        if (!roster.length) return '';
        return '<section class="pm-duty-roster-panel is-readonly" id="pm-duty-roster">' +
          '<div class="pm-duty-section-head"><h3>График дежурств</h3>' +
            '<span class="muted">ближайшие периоды</span></div>' +
          renderDutyGantt(roster) +
        '</section>';
      }

      const presetBtns =
        '<div class="pm-duty-presets">' +
        '<button type="button" class="btn mini ghost" data-preset="today6">Сегодня+6</button>' +
        '<button type="button" class="btn mini ghost" data-preset="thisWeek">Пн–Пт</button>' +
        '<button type="button" class="btn mini ghost" data-preset="nextWeek">След. неделя</button></div>';

      return '<section class="pm-duty-roster-panel" id="pm-duty-roster">' +
        '<div class="pm-duty-section-head"><h3>График дежурств</h3>' +
          '<span class="muted">назначение и лента периодов</span></div>' +
        '<div class="pm-duty-assign">' +
          '<h4>' + (editId ? 'Редактировать период' : 'Назначить дежурного') + '</h4>' +
          presetBtns +
          '<div class="pm-duty-assign-form">' +
            '<label>РП<select class="inp" id="dutyPm"><option value="">—</option>' +
              pms.map((p) => '<option value="' + p.id + '"' + (String(form.pm_user_id) === String(p.id) ? ' selected' : '') + '>' + esc(p.name) + '</option>').join('') +
            '</select></label>' +
            '<label>С<input type="date" class="inp" id="dutyStart" value="' + esc(form.period_start) + '"/></label>' +
            '<label>По<input type="date" class="inp" id="dutyEnd" value="' + esc(form.period_end) + '"/></label>' +
            '<button type="button" class="btn mini" id="dutyAssign">' + (editId ? 'Сохранить' : 'Назначить') + '</button>' +
            (editId ? '<button type="button" class="btn mini ghost" id="dutyCancelEdit">Отмена</button>' : '') +
          '</div>' +
        '</div>' +
        renderDutyGantt(roster) +
        '<div class="pm-duty-roster-table-wrap"><table class="tnd-table asg pm-duty-roster-table"><thead><tr>' +
          '<th>РП</th><th>С</th><th>По</th><th>Назначил</th><th></th></tr></thead><tbody>' +
          roster.map((r) => '<tr' + (editId === r.id ? ' class="is-editing"' : '') + '><td>' + esc(r.pm_name) + '</td><td>' +
            fmtDate(r.period_start) + '</td><td>' + fmtDate(r.period_end) + '</td><td>' + esc(r.assigned_by_name || '—') + '</td>' +
            '<td class="pm-duty-roster-acts"><button type="button" class="btn mini ghost duty-edit" data-id="' + r.id + '">Изменить</button> ' +
            '<button type="button" class="btn mini ghost duty-del" data-id="' + r.id + '">Удалить</button></td></tr>').join('') +
          '</tbody></table>' +
          (roster.length ? '' : '<p class="muted">Нет записей</p>') +
        '</div></section>';
    }

    function renderLeaderboard() {
      if (!canLeaderboard || tab === 'norms') return '';
      return '<section class="pm-duty-lb-panel">' +
        '<div class="pm-duty-section-head"><h3>Рейтинг РП</h3>' +
          '<div class="pm-duty-lb-switch">' +
            '<button type="button" class="btn mini' + (lbWindow === 'd30' ? '' : ' ghost') + '" data-lb="d30">30 дней</button>' +
            '<button type="button" class="btn mini' + (lbWindow === 'd90' ? '' : ' ghost') + '" data-lb="d90">90 дней</button>' +
          '</div></div>' +
        (leaderboard.length
          ? ('<ol class="pm-duty-lb">' + leaderboard.map((row, idx) =>
              '<li class="pm-duty-lb-item" style="--i:' + idx + '" data-user-id="' + row.user_id + '">' +
                '<span class="pm-duty-lb-rank">' + (row.rank || '') + '</span>' +
                '<span class="pm-duty-avatar">' + esc(initials(row.pm_name)) + '</span>' +
                '<span class="pm-duty-lb-name">' + esc(row.pm_name || ('#' + row.user_id)) + '</span>' +
                '<span class="' + gradeClass(row.grade) + '">' + esc(row.grade) + '</span>' +
                '<span class="pm-duty-lb-score">' + esc(String(row.score)) + '</span>' +
              '</li>').join('') + '</ol>')
          : '<p class="muted">Пока нет снапшотов рейтинга — появятся после суточного пересчёта или первого открытия.</p>') +
      '</section>';
    }

    function renderPage() {
      let bannerHtml = '';
      const showBannerAbove = items.length > 0 || tab === 'norms';
      if (showBannerAbove && banner && banner.message) {
        bannerHtml = '<div class="pm-duty-banner warn">' + esc(banner.message) + '</div>';
      } else if (showBannerAbove && !isDuty && tab === 'analysis') {
        bannerHtml = '<div class="pm-duty-banner">Вы не дежурный.' +
          (duty && duty.pm_name ? ' Сейчас: ' + esc(duty.pm_name) + '.' : '') +
          ' Обратитесь к TO / рук. ТО.</div>';
      }

      const body = tab === 'norms'
        ? '<div id="workNormsRoot" class="pm-duty-norms" style="min-height:520px"></div>'
        : (bannerHtml + renderQueue());

      return '<div class="pm-duty-page">' +
        renderHero() +
        renderAssignAndRoster() +
        renderLeaderboard() +
        '<section class="pm-duty-queue-panel">' +
          renderTabs() +
          body +
        '</section>' +
        '</div>';
    }

    /**
     * D-348 (29.10.2026). Счётчик поколений отрисовки. Переключение вкладки
     * запускает запросы, а ответы приходят не по порядку: медленный ответ
     * СТАРОЙ вкладки мог прийти после быстрого ответа новой и перерисовать
     * экран чужими данными (выглядело как «страница дважды грузится» и мигание
     * чужого списка). Номер поколения отсекает такие ответы.
     */
    let renderSeq = 0;

    async function refreshUI() {
      const seq = ++renderSeq;
      await Promise.all([
        loadQueue(),
        loadCounts(),
        loadCurrent(),
        tab !== 'norms' ? loadRoster() : Promise.resolve(),
        loadRatings()
      ]);
      if (seq !== renderSeq) return;   // ответ от устаревшего переключения
      await layout(renderPage(), { title: title || 'Просчёты РП' });
      if (seq !== renderSeq) return;   // за время layout() переключили вкладку
      bindEvents();
      if (tab === 'norms' && window.AsgardWorkNormsUi) {
        const el = document.getElementById('workNormsRoot');
        if (el) {
          AsgardWorkNormsUi.mount({
            mountEl: el,
            canWrite: userCan(user, WRITE_NORMS)
          });
        }
      }
    }

    function bindEvents() {
      document.querySelectorAll('[data-tab]').forEach((b) => {
        b.addEventListener('click', () => {
          const next = b.dataset.tab;
          if (next === tab) return;   // повторный клик по активной вкладке ничего не грузит
          tab = next;
          /**
           * D-348 (29.10.2026). Раньше здесь было И `location.hash = ...`, И
           * `refreshUI()`. Смена хэша — это `hashchange`, а на него подписан
           * `AsgardRouter.start()` → он заново вызывает `render()` всей страницы.
           * В итоге на одно переключение вкладки приходилось ДВА полных цикла:
           *   1) наш refreshUI()    — 6 запросов + layout()
           *   2) router → render()  — ещё 6 запросов + layout()
           * Пользователь видел, что «страница как будто 2 раза грузится».
           *
           * Теперь единственный источник правды — хэш: он и адресную строку
           * обновляет, и запускает один рендер через роутер. Если хэш уже
           * такой (например, пришли с #/all-estimates), роутер молчит —
           * тогда обновляем сами.
           */
          const want = '#/pm-calculations?tab=' + next;
          // ── Вкладка «Мимир» открывает ЧАТ, а не подстраницу (17.11.2026) ──
          // Требование РП: вкладка стоит в ряду «Анализ / Просчёты / Мои /
          // Архив / Справочник», но открывает полноэкранный чат. Встраивать
          // его внутрь нельзя: модалки просчёта перекрывают панель, и писать
          // в чат невозможно. Поэтому — оверлей z-index 20080, а вкладка
          // остаётся на прежнем месте (возврат не нужен).
          if (next === 'mimir') {
            if (window.AsgardMimirChat && typeof window.AsgardMimirChat.open === 'function') {
              // Первый тендер из очереди подставляем как контекст, чтобы чат
              // не открывался «в пустоту»: РП обычно идёт из своего списка.
              var firstTender = (items || []).map(function (x) {
                return Number(x.tender_id || x.id) || null;
              }).filter(Boolean)[0] || null;
              window.AsgardMimirChat.open(firstTender ? { tender_id: firstTender } : {});
            } else if (window.AsgardUI && AsgardUI.toast) {
              AsgardUI.toast('Мимир', 'Чат не загружен — обновите страницу', 'err');
            }
            return;
          }
          if (location.hash === want) refreshUI();
          else location.hash = want;
        });
      });
      document.querySelectorAll('[data-preset]').forEach((b) => {
        b.addEventListener('click', () => {
          const p = weekPreset(b.dataset.preset);
          form.period_start = p.start;
          form.period_end = p.end;
          const s = document.getElementById('dutyStart');
          const e = document.getElementById('dutyEnd');
          if (s) s.value = p.start;
          if (e) e.value = p.end;
        });
      });
      document.querySelectorAll('[data-lb]').forEach((b) => {
        b.addEventListener('click', async () => {
          lbWindow = b.dataset.lb === 'd90' ? 'd90' : 'd30';
          await loadRatings();
          await layout(renderPage(), { title: title || 'Просчёты РП' });
          bindEvents();
        });
      });
      document.getElementById('pmDutyRatingBadge')?.addEventListener('click', async () => {
        const uid = user.id;
        // Drawer открывает то же окно, что на бейдже (d30 по умолчанию; duty только если d30 empty)
        const d30Ok = myRating && !myRating.empty;
        const win = d30Ok ? 'd30' : (isDuty ? 'duty' : 'd30');
        try {
          const d = await API.loadPmDutyRatingBreakdown(uid, win);
          openRatingDrawer(d);
        } catch (e) {
          openRatingDrawer({ rating: (d30Ok ? myRating : (dutyRating || myRating)), user: { name: user.name } });
        }
      });
      document.querySelectorAll('.pm-duty-lb-item').forEach((el) => {
        el.addEventListener('click', async () => {
          const uid = el.dataset.userId;
          try {
            const d = await API.loadPmDutyRatingBreakdown(uid, lbWindow);
            openRatingDrawer(d);
          } catch (e) {
            toast(e.message || 'Не удалось открыть расшифровку', 'err');
          }
        });
      });
      document.getElementById('dutyAssign')?.addEventListener('click', async () => {
        form.pm_user_id = document.getElementById('dutyPm')?.value;
        form.period_start = document.getElementById('dutyStart')?.value;
        form.period_end = document.getElementById('dutyEnd')?.value;
        if (!form.pm_user_id || !form.period_start || !form.period_end) {
          toast('Заполните все поля', 'err');
          return;
        }
        try {
          if (editId) {
            await API.updatePmDutyRoster(editId, {
              pm_user_id: Number(form.pm_user_id),
              period_start: form.period_start,
              period_end: form.period_end
            });
            toast('Период обновлён', 'ok');
          } else {
            await API.savePmDutyRoster({
              pm_user_id: Number(form.pm_user_id),
              period_start: form.period_start,
              period_end: form.period_end
            });
            toast('Дежурный назначен', 'ok');
          }
          editId = null;
          form = { pm_user_id: '', period_start: '', period_end: '' };
          refreshUI();
        } catch (e) {
          toast(e.message || 'Ошибка назначения', 'err');
        }
      });
      document.getElementById('dutyCancelEdit')?.addEventListener('click', () => {
        editId = null;
        form = { pm_user_id: '', period_start: '', period_end: '' };
        refreshUI();
      });
      document.querySelectorAll('.duty-edit').forEach((btn) => {
        btn.addEventListener('click', () => {
          const r = roster.find((x) => String(x.id) === btn.dataset.id);
          if (!r) return;
          editId = r.id;
          form = {
            pm_user_id: r.pm_user_id,
            period_start: String(r.period_start).slice(0, 10),
            period_end: String(r.period_end).slice(0, 10)
          };
          refreshUI();
        });
      });
      document.querySelectorAll('.duty-del').forEach((btn) => {
        btn.addEventListener('click', () => {
          if (!confirm('Удалить период дежурства?')) return;
          API.deletePmDutyRoster(btn.dataset.id).then(() => {
            toast('Удалено', 'ok');
            refreshUI();
          }).catch((e) => toast(e.message, 'err'));
        });
      });
      document.querySelectorAll('.duty-report').forEach((btn) => {
        btn.addEventListener('click', () => {
          const row = items.find((x) => String(x.id) === btn.dataset.id);
          if (!row) return;
          const analysisClosed = !!row.analysis_finalized_at;
          const isPreview = btn.dataset.preview === '1' || !!(row.preview && !row.can_report);
          let readOnly = tab === 'archive' || !!row.is_final
            || (tab === 'mine' && analysisClosed)
            || isPreview;
          // ── Режим по вкладке и по факту расчёта (21.11.2026) ────────────
          // Вкладка «Просчёты» — человек осознанно хочет считать: ведём в
          // просчёт. Но «анализ закрыт» само по себе не значит, что просчёт
          // существует: при отсутствии цены/сметы (и при «не подаём») честнее
          // открыть анализ со статусом и решением, чем пустую calc-форму.
          let mode;
          if (tab === 'calc') {
            mode = 'calc';
          } else if (window.AsgardRegistryApi && AsgardRegistryApi.reviewDisplayMode) {
            mode = AsgardRegistryApi.reviewDisplayMode(row);
          } else {
            mode = analysisClosed ? 'calc' : 'analysis';
          }
          const opts = { readOnly, mode };
          try {
            const u = JSON.parse(localStorage.getItem('asgard_user') || '{}');
            const r = u.role || '';
            const dirs = ['DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV'];
            if (dirs.includes(r)) {
              opts.role = 'viewer';
              opts.readOnly = true;
            } else if (r === 'HEAD_TO') {
              opts.readOnly = true;
              opts.role = row.is_final ? 'to' : 'viewer';
            } else if (tab === 'mine' && analysisClosed) {
              opts.readOnly = true;
              opts.role = 'viewer';
            } else if (isPreview) {
              opts.role = 'viewer';
              opts.readOnly = true;
            }
          } catch (_) { /* ignore */ }
          if (mode === 'calc' && window.AsgardRpCalcModal) {
            AsgardRpCalcModal.open(row, pms, refreshUI, opts);
          } else if (window.AsgardRpReviewModal) {
            AsgardRpReviewModal.open(row, pms, refreshUI, opts);
          }
        });
      });
      // ── Колокольчик: непрочитанные сообщения ТО в чате карточки ──────────
      // Клик ведёт туда, где эти сообщения читают, а не просто в начало
      // карточки: человек уже знает, что они есть, ему нужно их прочитать.
      // После возврата очередь перезагружается — значок не должен врать.
      document.querySelectorAll('.pm-duty-bell').forEach((btn) => {
        btn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          const row = items.find((x) => String(x.id) === btn.dataset.id);
          if (!row) return;
          if (window.AsgardRpReviewModal) {
            AsgardRpReviewModal.open(row, pms, refreshUI, {
              readOnly: tab === 'archive' || !!row.is_final,
              mode: row.analysis_finalized_at ? 'calc' : 'analysis',
              initialTab: 'thread'
            });
          }
        });
      });
    }

    pms = await API.loadUsers('PM,HEAD_PM');
    await refreshUI();

    // Deep-link из уведомления: #/pm-calculations?tender=2231&rp_tab=team
    // Раньше ссылка только открывала список — РП не понимал, куда смотреть.
    try {
      const deepTid = Number((query && query.tender) || 0);
      const deepTab = String((query && query.rp_tab) || '').trim();
      if (deepTid && window.AsgardRpReviewModal) {
        let row = (items || []).find((x) => Number(x.id) === deepTid || Number(x.tender_id) === deepTid);
        if (!row) {
          const d = await API.loadRpReview(deepTid);
          row = d && d.tender ? d.tender : { id: deepTid };
          if (d && d.review) {
            row.analysis_finalized_at = d.review.analysis_finalized_at;
            row.is_final = d.review.is_final;
            row.work_price = d.review.work_price;
          }
        }
        const analysisClosed = !!row.analysis_finalized_at;
        let mode = 'analysis';
        if (window.AsgardRegistryApi && AsgardRegistryApi.reviewDisplayMode) {
          mode = AsgardRegistryApi.reviewDisplayMode(row);
        } else {
          mode = analysisClosed ? 'calc' : 'analysis';
        }
        const openOpts = {
          mode,
          initialTab: deepTab === 'team' ? 'team' : (deepTab || 'report')
        };
        if (mode === 'calc' && window.AsgardRpCalcModal) {
          AsgardRpCalcModal.open(row, pms, refreshUI, openOpts);
        } else {
          AsgardRpReviewModal.open(row, pms, refreshUI, openOpts);
        }
        // Снять tender= из адреса, чтобы F5/hashchange не открывали снова.
        try {
          const clean = '#/pm-calculations?tab=' + encodeURIComponent(tab);
          if (location.hash !== clean) {
            history.replaceState(null, '', location.pathname + location.search + clean);
          }
        } catch (_) { /* ignore */ }
      }
    } catch (e) {
      toast(e.message || ('Не удалось открыть тендер #' + ((query && query.tender) || '')), 'err');
    }
  }

  /** Модалка графика дежурств — для ТО из реестра и др. */
  async function openRosterModal(onSaved) {
    const auth = await AsgardAuth.requireUser();
    if (!auth) return;
    const user = auth.user;
    if (!userCan(user, ASSIGN)) {
      toast('Нет прав на график дежурств', 'err');
      return;
    }

    let roster = [];
    let duty = null;
    let pms = [];
    let form = { pm_user_id: '', period_start: '', period_end: '' };
    let editId = null;

    async function reload() {
      const [r, d] = await Promise.all([API.loadPmDutyRoster(50), API.loadPmDutyCurrent()]);
      roster = r.items || [];
      duty = d.duty || d;
    }

    function paint() {
      const presetBtns =
        '<div class="pm-duty-presets">' +
        '<button type="button" class="btn mini ghost" data-preset="today6">Сегодня+6</button>' +
        '<button type="button" class="btn mini ghost" data-preset="thisWeek">Пн–Пт</button>' +
        '<button type="button" class="btn mini ghost" data-preset="nextWeek">След. неделя</button></div>';
      const body =
        '<div class="pm-duty-modal-shell">' +
        (duty && duty.pm_name
          ? '<p class="pm-duty-modal-current">Текущий: <strong>' + esc(duty.pm_name) + '</strong> · ' +
            fmtDate(duty.period_start) + ' — ' + fmtDate(duty.period_end) + '</p>'
          : '') +
        '<div class="pm-duty-assign"><h4>Назначить</h4>' + presetBtns +
        '<div class="pm-duty-assign-form">' +
        '<label>РП<select class="inp" id="dutyPmModal"><option value="">—</option>' +
        pms.map((p) => '<option value="' + p.id + '"' + (String(form.pm_user_id) === String(p.id) ? ' selected' : '') + '>' + esc(p.name) + '</option>').join('') +
        '</select></label>' +
        '<label>С<input type="date" class="inp" id="dutyStartModal" value="' + esc(form.period_start) + '"/></label>' +
        '<label>По<input type="date" class="inp" id="dutyEndModal" value="' + esc(form.period_end) + '"/></label>' +
        '<button type="button" class="btn mini" id="dutyAssignModal">' + (editId ? 'Сохранить' : 'Назначить') + '</button>' +
        (editId ? '<button type="button" class="btn mini ghost" id="dutyCancelEditModal">Отмена</button>' : '') +
        '</div></div>' +
        renderDutyGantt(roster) +
        '<table class="tnd-table asg pm-duty-roster-table"><thead><tr><th>РП</th><th>С</th><th>По</th><th>Назначил</th><th></th></tr></thead><tbody>' +
        roster.map((r) => '<tr><td>' + esc(r.pm_name) + '</td><td>' + fmtDate(r.period_start) + '</td><td>' + fmtDate(r.period_end) + '</td><td>' + esc(r.assigned_by_name || '—') + '</td>' +
        '<td><button type="button" class="btn mini ghost duty-edit-modal" data-id="' + r.id + '">Изменить</button> ' +
        '<button type="button" class="btn mini ghost duty-del-modal" data-id="' + r.id + '">Удалить</button></td></tr>').join('') +
        '</tbody></table></div>';
      const host = document.getElementById('pmDutyRosterBody');
      if (host) host.innerHTML = body;
      bindModal();
    }

    function bindModal() {
      document.querySelectorAll('#pmDutyRosterBody [data-preset]').forEach((b) => {
        b.onclick = () => {
          const p = weekPreset(b.dataset.preset);
          form.period_start = p.start;
          form.period_end = p.end;
          const s = document.getElementById('dutyStartModal');
          const e = document.getElementById('dutyEndModal');
          if (s) s.value = p.start;
          if (e) e.value = p.end;
        };
      });
      const assignBtn = document.getElementById('dutyAssignModal');
      if (assignBtn) assignBtn.onclick = async () => {
        form.pm_user_id = document.getElementById('dutyPmModal')?.value;
        form.period_start = document.getElementById('dutyStartModal')?.value;
        form.period_end = document.getElementById('dutyEndModal')?.value;
        if (!form.pm_user_id || !form.period_start || !form.period_end) {
          toast('Заполните все поля', 'err');
          return;
        }
        try {
          if (editId) {
            await API.updatePmDutyRoster(editId, {
              pm_user_id: Number(form.pm_user_id),
              period_start: form.period_start,
              period_end: form.period_end
            });
            toast('Период обновлён', 'ok');
          } else {
            await API.savePmDutyRoster({
              pm_user_id: Number(form.pm_user_id),
              period_start: form.period_start,
              period_end: form.period_end
            });
            toast('Дежурный назначен', 'ok');
          }
          editId = null;
          form = { pm_user_id: '', period_start: '', period_end: '' };
          await reload();
          paint();
          onSaved && onSaved();
        } catch (e) {
          toast(e.message || 'Ошибка назначения', 'err');
        }
      };
      const cancelEditBtn = document.getElementById('dutyCancelEditModal');
      if (cancelEditBtn) cancelEditBtn.onclick = () => {
        editId = null;
        form = { pm_user_id: '', period_start: '', period_end: '' };
        paint();
      };
      document.querySelectorAll('.duty-edit-modal').forEach((btn) => {
        btn.onclick = () => {
          const r = roster.find((x) => String(x.id) === btn.dataset.id);
          if (!r) return;
          editId = r.id;
          form = {
            pm_user_id: r.pm_user_id,
            period_start: String(r.period_start).slice(0, 10),
            period_end: String(r.period_end).slice(0, 10)
          };
          paint();
        };
      });
      document.querySelectorAll('.duty-del-modal').forEach((btn) => {
        btn.onclick = () => {
          if (!confirm('Удалить период дежурства?')) return;
          API.deletePmDutyRoster(btn.dataset.id).then(async () => {
            toast('Удалено', 'ok');
            await reload();
            paint();
            onSaved && onSaved();
          }).catch((e) => toast(e.message, 'err'));
        };
      });
    }

    pms = await API.loadUsers('PM,HEAD_PM');
    await reload();
    showModal({
      title: 'График дежурств РП',
      wide: true,
      html: '<div id="pmDutyRosterBody" class="pm-duty-modal-shell"><p class="muted">Загрузка…</p></div>',
      onMount: () => paint()
    });
  }

  return { render, openRosterModal, openRatingDrawer };
})();
