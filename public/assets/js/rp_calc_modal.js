/**
 * RP Calc Modal — просчёт (vanilla desktop)
 * window.AsgardRpCalcModal = { open, openDemo, buildEmailPreviewHtml, renderSmetaTableHtml }
 */
window.AsgardRpCalcModal = (function () {
  'use strict';

  /** Активная сессия просчёта — для «В просчёт» из work_norms_ui */
  let activeRpCalcSession = null;

  const UI = window.AsgardUI || {};
  const esc = UI.esc || function (s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  };
  const toast = UI.toast || function () {};
  const showModal = UI.showModal || function () {};
  const hideModal = UI.hideModal || UI.closeModal || function () {};
  const replaceModal = UI.replaceModal || null;

  const TABS = [
    { id: 'inputs', label: 'Вводные' },
    { id: 'dv', label: 'Объёмы' },
    // «МТР» — аббревиатура, которую знает снабжение, но не РП на первой
    // неделе. Пишем по-русски: материалы и оборудование (21.11.2026).
    { id: 'tech', label: 'Бригада и материалы' },
    { id: 'smeta', label: 'Смета' },
    { id: 'mimir', label: 'Мимир' },
    { id: 'checklist', label: 'Чек-лист' },
    { id: 'files', label: 'Файлы' },
    { id: 'tender', label: 'Тендер' }
  ];

  const PCT_KEYS = { fot_tax: 1, overhead: 1, contingency: 1, consumables_pct: 1, vat: 1, income_tax: 1 };
  // Ставки, у которых в подписи показываем происхождение (категория объекта).
  const RATE_KEYS = { rate_worker: 1, rate_master: 1, rate_itr: 1 };
  const SMETA_UNITS = [
    'чел·смен', 'чел', 'чел·дн', 'чел·ночь', 'чел·поездка',
    'компл', 'рейс', 'шт', 'сут', 'дн', 'смен', 'усл.'
  ];
  const DEFAULT_DIRECTOR_ACTION = 'Согласовать цену и подачу тендера — или отклонить с комментарием';

  function pctLabel(fraction) {
    const n = Number(fraction);
    if (!Number.isFinite(n)) return '';
    const pct = Math.round(n * 1000) / 10;
    return Number.isInteger(pct) ? String(Math.round(pct)) : String(pct);
  }

  function unitSelectHtml(current) {
    const cur = String(current || '').trim();
    const opts = SMETA_UNITS.slice();
    if (cur && opts.indexOf(cur) < 0) opts.unshift(cur);
    return '<select class="rp-calc-unit" data-fld="unit" title="Единица измерения">' +
      opts.map(function (u) {
        return '<option value="' + esc(u) + '"' + (u === cur ? ' selected' : '') + '>' + esc(u) + '</option>';
      }).join('') +
      '</select>';
  }

  function rollupDisplayName(r, params) {
    const p = params || {};
    if (r.sumExpr === 'fot_tax') {
      return 'Налог / взносы на ФОТ (' + pctLabel(p.fot_tax != null ? p.fot_tax : 0.55) + '%)';
    }
    if (r.sumExpr === 'overhead') {
      return 'Накладные расходы (' + pctLabel(p.overhead != null ? p.overhead : 0) + '%)';
    }
    if (r.sumExpr === 'contingency') {
      return 'Непредвиденные (' + pctLabel(p.contingency != null ? p.contingency : 0) + '%)';
    }
    if (r.sumExpr === 'income_tax_amount') {
      return 'Налог на прибыль (' + pctLabel(p.income_tax != null ? p.income_tax : 0.25) + '%)';
    }
    return r.name || '';
  }

  // Адресное согласование: ровно 4 получателя, минимум один.
  // Порог берём с бэкенда (settings.director_tender_threshold_rub); это лишь fallback (D-185).
  const DIRECTOR_THRESHOLD_FALLBACK = 10000000;
  const APPROVAL_RECIPIENTS = [
    { code: 'DIRECTOR_GEN', label: 'Генеральный директор' },
    { code: 'DIRECTOR_DEV', label: 'Директор по развитию' },
    { code: 'DIRECTOR_COMM', label: 'Коммерческий директор' },
    { code: 'HEAD_TO', label: 'Рук. тендерного отдела (Хосе)' }
  ];

  function recipientLabelByCode(code) {
    const f = APPROVAL_RECIPIENTS.filter(function (x) { return x.code === code; })[0];
    return f ? f.label : code;
  }

  /* ── helpers ───────────────────────────────────────────── */

  function fmtMoney(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return '—';
    if (UI.moneyRub) return UI.moneyRub(n);
    if (window.AsgardMoney && AsgardMoney.formatMoney) return AsgardMoney.formatMoney(n);
    return Math.round(n).toLocaleString('ru-RU') + ' ₽';
  }

  function fmtDate(v) {
    if (!v) return '—';
    const s = String(v).slice(0, 10);
    const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    return m ? m[3] + '.' + m[2] + '.' + m[1] : s;
  }

  function authToken() {
    try {
      if (window.AsgardAuth && typeof AsgardAuth.getAuth === 'function') {
        const a = AsgardAuth.getAuth();
        if (a && a.token) return a.token;
      }
    } catch (_) { /* ignore */ }
    return localStorage.getItem('asgard_token') || localStorage.getItem('auth_token') || '';
  }

  /**
   * Тост ui.js все английские ошибки сжимает в «Не удалось выполнить».
   * Здесь переводим частые сбои в понятный русский ДО тоста — РП видит
   * причину, а не пустышку (03.12.2026, просчёт №1403).
   */
  function humanizeCalcError(err, fallback) {
    const raw = err && typeof err === 'object'
      ? String(err.message || err.error || '')
      : String(err || '');
    const s = raw.trim();
    if (!s) return fallback || 'Не удалось выполнить';
    if (/[А-Яа-яЁё]/.test(s)) return s;
    const low = s.toLowerCase();
    if (/is not defined/i.test(s)) {
      const m = s.match(/([A-Za-z_$][\w$]*)\s+is not defined/i);
      const name = m && m[1] ? m[1] : '';
      return name
        ? ('Сбой скрипта просчёта («' + name + '») — обновите страницу (Ctrl+F5)')
        : 'Сбой скрипта просчёта — обновите страницу (Ctrl+F5)';
    }
    if (/cannot read propert/i.test(low)) {
      return 'Сбой данных карточки — закройте и откройте снова';
    }
    if (/notfounderror|replacechild|hierarchy request/i.test(low)) {
      return 'Сбой отрисовки — закройте карточку и откройте снова';
    }
    if (/failed to fetch|networkerror|net::/i.test(low)) return 'Нет связи с сервером';
    if (/unauthorized|401/.test(low)) return 'Сессия истекла — войдите снова';
    if (/forbidden|403/.test(low)) return 'Нет доступа к этому просчёту';
    if (/conflict|409|изменил/i.test(low)) {
      return 'Карточку изменил кто-то ещё — закройте и откройте снова';
    }
    if (/timeout|timed out/.test(low)) return 'Превышено время ожидания';
    if (/^http\s*\d+/i.test(s)) return 'Сервер не принял запрос (' + s + ')';
    return fallback || s;
  }

  function api() {
    return window.AsgardRegistryApi || null;
  }

  function loadRpReview(tenderId) {
    const A = api();
    if (A && typeof A.getRpReview === 'function') return A.getRpReview(tenderId);
    if (A && typeof A.loadRpReview === 'function') return A.loadRpReview(tenderId);
    return fetch('/api/tenders/' + tenderId + '/rp-review', {
      headers: { Authorization: 'Bearer ' + authToken(), Accept: 'application/json' }
    }).then(function (r) {
      return r.json().then(function (d) {
        if (!r.ok) throw new Error(d.error || d.message || ('HTTP ' + r.status));
        return d;
      });
    });
  }

  function saveRpReview(tenderId, body) {
    const A = api();
    if (A && typeof A.saveRpReview === 'function') return A.saveRpReview(tenderId, body);
    return fetch('/api/tenders/' + tenderId + '/rp-review', {
      method: 'PUT',
      headers: {
        Authorization: 'Bearer ' + authToken(),
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify(body || {})
    }).then(function (r) {
      return r.json().then(function (d) {
        if (!r.ok) throw new Error(d.error || d.message || ('HTTP ' + r.status));
        return d;
      });
    });
  }

  function uploadKind(kind, tenderId, file) {
    const A = api();
    if (kind === 'estimate' && A && A.uploadRpEstimate) return A.uploadRpEstimate(tenderId, file);
    if (kind === 'tkp' && A && A.uploadRpTkp) return A.uploadRpTkp(tenderId, file);
    if (kind === 'report' && A && A.uploadRpReport) return A.uploadRpReport(tenderId, file);
    const fd = new FormData();
    fd.append('file', file);
    return fetch('/api/tenders/' + tenderId + '/rp-review/' + kind, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + authToken() },
      body: fd
    }).then(function (r) {
      return r.json().then(function (d) {
        if (!r.ok) throw new Error(d.error || d.message || ('HTTP ' + r.status));
        return d;
      });
    });
  }

  // Открытые — к сегодня. Закрытые — к дате закрытия (статус на момент финала).
  function deadlineTone(deadline, opts) {
    const closed = !!(opts && (opts.closed || opts.is_final));
    if (!deadline) return { cls: 'none', label: 'Срок не указан' };
    const day = String(deadline).slice(0, 10);
    let asOfMs = Date.now();
    if (closed && opts && opts.asOf) {
      const raw = String(opts.asOf);
      const parsed = new Date(/T/.test(raw) ? raw : (raw.slice(0, 10) + 'T23:59:59'));
      if (Number.isFinite(parsed.getTime())) asOfMs = parsed.getTime();
    }
    const d = new Date(day + 'T23:59:59');
    if (!Number.isFinite(d.getTime())) return { cls: 'none', label: fmtDate(deadline) };
    const days = Math.ceil((d.getTime() - asOfMs) / 86400000);
    if (days < 0) return { cls: 'over', label: 'Просрочен · ' + fmtDate(deadline) };
    if (days <= 2) return { cls: 'hot', label: 'Горит · ' + fmtDate(deadline) };
    return { cls: 'ok', label: 'До ' + fmtDate(deadline) };
  }

  function parseReportJson(raw) {
    let r = raw;
    if (typeof r === 'string') {
      try { r = JSON.parse(r || '{}'); } catch (_) { r = {}; }
    }
    return r && typeof r === 'object' ? r : {};
  }

  function S() {
    return window.AsgardSmeta || null;
  }

  function ensureEstimate(seed) {
    const sm = S();
    if (!sm || typeof sm.recalcAsgardSmeta !== 'function') {
      return seed && seed.totals ? seed : {
        template: 'asgard_v1',
        meta: {},
        params: {},
        rows: [],
        totals: { cost: 0, price_no_vat: 0, price_with_vat: 0 }
      };
    }
    if (seed && seed.template === 'asgard_v1' && Array.isArray(seed.rows) && seed.rows.length) {
      return sm.recalcAsgardSmeta(seed);
    }
    const base = {
      template: 'asgard_v1',
      meta: (seed && seed.meta) || {},
      // ВАЖНО: наценку в params НЕ подставляем. Иначе бэкенд не отличает
      // «РП задал 1.5 руками» от «пришёл дефолт», и ступенчатая наценка
      // (2.00 / 1.70 / 1.50 / 1.35 по себестоимости) не включается никогда.
      // Пустые params → расчёт сам выберет ступень; задаст РП — уважим.
      params: (seed && seed.params) || {},
      rows: (sm.skeletonRows && sm.skeletonRows()) || []
    };
    return sm.recalcAsgardSmeta(base);
  }

  function demoTender() {
    return {
      id: null,
      registry_no: 'DEMO-1042',
      customer_name: 'Крупный промышленный заказчик',
      tender_title: 'Очистка ёмкостей и трубопроводов на производственной площадке',
      tender_price: 12840000,
      docs_deadline: new Date(Date.now() + 4 * 86400000).toISOString().slice(0, 10),
      work_start: '2026-10-12',
      work_end: '2026-10-28',
      region: 'Мурманская область',
      object_name: 'Площадка №3 — участок ХВО',
      purchase_url: '',
      nmck: 12840000,
      platform: 'ЭТП (демо)',
      registry_status: 'анализ'
    };
  }

  function demoEstimate(tender) {
    const sm = S();
    const params = sm && sm.segezhaFixtureParams
      ? sm.segezhaFixtureParams()
      : {
        shifts_per_day: 2,
        workers_per_shift: 6,
        masters_per_shift: 1,
        work_days: 14,
        road_days: 2,
        mob_days: 3,
        trip_count: 2,
        rate_worker: 6000,
        rate_master: 7500,
        rate_itr: 10000,
        rate_road: 3000,
        meals: 1000,
        lodging: 1400,
        siz: 15000,
        fot_tax: 0.55,
        overhead: 0.12,
        contingency: 0.07,
        markup: 1.45,
        material_markup: 1.25,
        vat: 0.22
      };
    return ensureEstimate({
      template: 'asgard_v1',
      meta: {
        title: 'Просчёт — демо',
        customer: tender.customer_name,
        object: tender.object_name || '',
        executor: 'ООО «АСГАРД-Сервис»',
        work_schedule: '14 раб.сут · 2 смены · 2 выезда',
        terms: 'Аванс 30% · окончательный расчёт по акту'
      },
      params
    });
  }

  function demoFiles() {
    return {
      estimate: { name: 'Смета_просчёт_v3.xlsx', size: 184320 },
      tkp: { name: 'ТКП_заказчику.pdf', size: 256000 },
      report: { name: 'Отчёт_РП.docx', size: 92160 },
      mockList: [
        { kind: 'estimate', name: 'Смета_просчёт_v3.xlsx', size: '180 КБ' },
        { kind: 'tkp', name: 'ТКП_заказчику.pdf', size: '250 КБ' },
        { kind: 'report', name: 'Отчёт_РП.docx', size: '90 КБ' },
        { kind: 'tz', name: 'ТЗ_площадка.pdf', size: '1.2 МБ' }
      ]
    };
  }

  /* ── email / smeta HTML (export) ───────────────────────── */

  function renderSmetaTableHtml(estimate) {
    const est = estimate && estimate.totals ? estimate : ensureEstimate(estimate || {});
    const rows = est.rows || [];
    const meta = est.meta || {};
    const totals = est.totals || {};
    // Колонка «Доля, %» в письме — только если доля реально где-то меньше 100%.
    const withShare = rows.some(function (r) {
      return r.kind === 'line' && r.sharePct != null && r.sharePct !== ''
        && Number(r.sharePct) > 0 && Number(r.sharePct) < 1;
    });
    const COLS = withShare ? 7 : 6;
    const cell = 'padding:6px 8px;border-bottom:1px solid #eef1f6';
    let body = '';
    let pendingSection = null;
    let sectionHasLines = false;

    function flushSection() {
      if (pendingSection && sectionHasLines) {
        body += pendingSection;
      }
      pendingSection = null;
      sectionHasLines = false;
    }

    rows.forEach(function (r) {
      if (r.kind === 'section') {
        flushSection();
        pendingSection = '<tr style="background:#1b2a4a;color:#fff">' +
          '<td colspan="' + COLS + '" style="padding:9px 10px;font-weight:700;font-size:12px;letter-spacing:.04em">' +
          esc(r.name || '') + '</td></tr>';
        return;
      }
      if (r.kind === 'info') {
        // Перечень (блок F): показываем всегда, в суммы не входит.
        if (pendingSection) { body += pendingSection; pendingSection = null; }
        sectionHasLines = true;
        body += '<tr>' +
          '<td style="' + cell + ';color:#6b7280;font-size:12px">' + esc(r.code || '') + '</td>' +
          '<td style="' + cell + ';font-size:13px">' + esc(r.name || '') + '</td>' +
          '<td style="' + cell + ';font-size:12px;color:#6b7280">' + esc(r.unit || '') + '</td>' +
          '<td style="' + cell + ';text-align:right;font-size:13px">' + esc(r.qty != null ? String(r.qty) : '') + '</td>' +
          '<td style="' + cell + ';text-align:right;font-size:13px">' + esc(fmtMoneyPlain(r.price).replace(' ₽', '')) + '</td>' +
          (withShare ? '<td style="' + cell + ';text-align:right;font-size:12px;color:#6b7280">—</td>' : '') +
          '<td style="' + cell + ';text-align:right;font-size:12px;color:#6b7280" title="Справочно: в себестоимость не входит">' +
          esc(Number(r.sum) > 0 ? fmtMoneyPlain(r.sum) + ' спр.' : 'справочно') + '</td>' +
          '</tr>';
        return;
      }
      if (r.kind === 'line') {
        const sum = Number(r.sum) || 0;
        if (!(sum > 0)) return;
        if (pendingSection) {
          body += pendingSection;
          pendingSection = null;
        }
        sectionHasLines = true;
        const share = r.sharePct != null && r.sharePct !== '' ? Number(r.sharePct) : 1;
        const shareCell = withShare
          ? '<td style="' + cell + ';text-align:right;font-size:13px">' +
            esc(r.section === 'G' ? (Math.round(share * 1000) / 10) + '%' : '') + '</td>'
          : '';
        const sumTitle = share < 1
          ? 'Из ' + fmtMoneyPlain(Number(r.qty) * Number(r.price)) + ' в себестоимость входит ' + (Math.round(share * 1000) / 10) + '%'
          : '';
        body += '<tr>' +
          '<td style="' + cell + ';color:#6b7280;font-size:12px">' + esc(r.code || '') + '</td>' +
          '<td style="' + cell + ';font-size:13px">' + esc(r.name || '') + '</td>' +
          '<td style="' + cell + ';font-size:12px;color:#6b7280">' + esc(r.unit || '') + '</td>' +
          '<td style="' + cell + ';text-align:right;font-size:13px">' + esc(String(r.qty != null ? r.qty : '')) + '</td>' +
          '<td style="' + cell + ';text-align:right;font-size:13px">' + esc(fmtMoneyPlain(r.price).replace(' ₽', '')) + '</td>' +
          shareCell +
          '<td style="' + cell + ';text-align:right;font-weight:700;font-size:13px"' + (sumTitle ? ' title="' + esc(sumTitle) + '"' : '') + '>' +
          esc(fmtMoneyPlain(r.sum)) + '</td>' +
          '</tr>';
        return;
      }
      if (r.kind === 'subtotal' || r.kind === 'rollup') {
        if (r.kind === 'subtotal' && !sectionHasLines && !(Number(r.sum) > 0)) return;
        flushSection();
        const strong = r.sumExpr === 'cost' || r.sumExpr === 'price_with_vat' || r.sumExpr === 'price_no_vat' || r.sumExpr === 'direct' || r.sumExpr === 'net_profit';
        const label = r.kind === 'rollup' ? rollupDisplayName(r, est.params || {}) : (r.name || '');
        body += '<tr style="background:' + (strong ? '#faf6e8' : '#f8fafc') + '">' +
          '<td colspan="' + (COLS - 1) + '" style="padding:8px 10px;text-align:right;font-weight:700;font-size:13px;color:#1b2a4a">' + esc(label) + '</td>' +
          '<td style="padding:8px 10px;text-align:right;font-weight:800;font-size:13px;color:' + (strong ? '#a8862e' : '#1b2a4a') + '">' +
          esc(fmtMoneyPlain(r.sum)) + '</td></tr>';
      }
    });
    flushSection();

    const header = withShare
      ? '<th style="text-align:right;padding:8px 10px;font-size:11px;color:#6b7280;border-bottom:1px solid #e5e7eb">Доля, %</th>'
      : '';

    let pre = '';
    if (meta.work_start_plan || meta.work_duration_days) {
      pre += '<div style="font-size:12px;color:#6b7280;margin:0 0 6px">' +
        'Начало работ (план): <b style="color:#1b2a4a">' + esc(fmtDateRu(meta.work_start_plan) || '—') + '</b>' +
        ' · примерный срок: <b style="color:#1b2a4a">' + esc(meta.work_duration_days ? meta.work_duration_days + ' сут' : '—') + '</b>' +
        ' · окончание (план): <b style="color:#1b2a4a">' + esc(fmtDateRu(meta.work_end_plan_calc) || '—') + '</b></div>';
    }

    let post = '';
    if (Number(totals.equipment) > 0) {
      const parts = [];
      if (Number(totals.equipment_purchase) > 0) {
        parts.push('закупка долей: ' + fmtMoneyPlain(totals.equipment_purchase)
          + (Number(totals.equipment_purchase_full) > 0 ? ' из ' + fmtMoneyPlain(totals.equipment_purchase_full) : ''));
      }
      if (Number(totals.equipment_rental) > 0) parts.push('аренда техники: ' + fmtMoneyPlain(totals.equipment_rental));
      post += '<div style="font-size:12px;color:#6b7280;margin:0 0 8px">' +
        'Оборудование в себестоимости: <b style="color:#1b2a4a">' + esc(fmtMoneyPlain(totals.equipment)) + '</b>' +
        (parts.length ? ' (' + esc(parts.join('; ')) + ')' : '') +
        ' · наценка на оборудование не начисляется</div>';
    }
    if (Number(totals.equipment_planned) > 0) {
      post += '<div style="font-size:12px;color:#6b7280;margin:0 0 8px">Планируемое оборудование по перечню (справочно, в расходы не входит): ' +
        esc(fmtMoneyPlain(totals.equipment_planned)) + '</div>';
    }

    return pre +
      '<table style="width:100%;border-collapse:collapse;margin:12px 0 4px;font-family:Arial,Helvetica,sans-serif">' +
      '<thead><tr style="background:#f8fafc">' +
      '<th style="text-align:left;padding:8px 10px;font-size:11px;color:#6b7280;border-bottom:1px solid #e5e7eb">Код</th>' +
      '<th style="text-align:left;padding:8px 10px;font-size:11px;color:#6b7280;border-bottom:1px solid #e5e7eb">Статья</th>' +
      '<th style="text-align:left;padding:8px 10px;font-size:11px;color:#6b7280;border-bottom:1px solid #e5e7eb">Ед.</th>' +
      '<th style="text-align:right;padding:8px 10px;font-size:11px;color:#6b7280;border-bottom:1px solid #e5e7eb">Кол-во</th>' +
      '<th style="text-align:right;padding:8px 10px;font-size:11px;color:#6b7280;border-bottom:1px solid #e5e7eb">Цена, ₽</th>' +
      header +
      '<th style="text-align:right;padding:8px 10px;font-size:11px;color:#6b7280;border-bottom:1px solid #e5e7eb">Сумма</th>' +
      '</tr></thead><tbody>' + body + '</tbody></table>' + post;
  }

  function fmtMoneyPlain(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return '—';
    return Math.round(n).toLocaleString('ru-RU') + ' ₽';
  }

  /* Канон: work_price — цена работ БЕЗ НДС. Если сметы нет, резолвим пару
     work_price/work_price_ex_vat через AsgardMoney (src/services/work-price.js). */
  function moneyExVat(totals, review) {
    const t = totals || {};
    if (t.price_no_vat != null) return t.price_no_vat;
    const M = window.AsgardMoney;
    if (M && M.resolveWorkPrice) return M.resolveWorkPrice(review || {}).exVat;
    return review ? review.work_price : null;
  }

  function moneyWithVat(totals, review) {
    const t = totals || {};
    if (t.price_with_vat != null) return t.price_with_vat;
    const M = window.AsgardMoney;
    if (M && M.resolveWorkPrice) return M.resolveWorkPrice(review || {}).withVat;
    return review ? review.work_price : null;
  }

  function textBlock(label, value) {
    const v = String(value || '').trim();
    if (!v) return '';
    return '<div style="margin:0 0 12px">' +
      '<div style="font-size:11px;color:#6b7280;font-weight:700;letter-spacing:.04em;text-transform:uppercase;margin-bottom:4px">' +
      esc(label) + '</div>' +
      '<div style="font-size:14px;line-height:1.5;white-space:pre-wrap">' + esc(v) + '</div></div>';
  }

  /** Блок чистой прибыли для письма директору (D-184). Пустой, если движок ещё не отдал поля. */
  function renderProfitBlockHtml(totals) {
    const t = totals || {};
    if (t.net_profit == null && t.margin_rub == null) return '';
    function row(label, value, strong) {
      return '<div style="font-size:14px;margin:4px 0' + (strong ? ';margin-top:10px' : '') + '">' + esc(label) + ': <b>' +
        esc(fmtMoneyPlain(value)) + '</b></div>';
    }
    let h = '<div style="margin-top:12px;padding-top:10px;border-top:1px dashed #e0d5ae">';
    h += row('Маржа (без НДС − себестоимость)', t.margin_rub);
    if (t.income_tax_amount != null) {
      h += row('Налог на прибыль' + (t.income_tax_pct != null ? ' (' + pctLabel(t.income_tax_pct / 100) + '%)' : ''),
        t.income_tax_amount);
    }
    h += '<div style="font-size:20px;font-weight:800;margin-top:8px;color:#15803d">ЧИСТАЯ ПРИБЫЛЬ: ' +
      esc(fmtMoneyPlain(t.net_profit)) + '</div>';
    if (t.profit_per_person_shift != null) {
      h += '<div style="font-size:13px;color:#5c4a00;margin-top:6px">Прибыль на чел·смену: <b>' +
        esc(fmtMoneyPlain(t.profit_per_person_shift)) + '</b>' +
        (Number(t.person_shifts) > 0 ? ' (чел·смен: ' + esc(String(t.person_shifts)) + ')' : '') + '</div>';
    }
    h += '</div>';
    return h;
  }

  function buildEmailPreviewHtml(opts) {
    opts = opts || {};
    const tender = opts.tender || {};
    const review = opts.review || {};
    const estimate = opts.estimate && opts.estimate.totals
      ? opts.estimate
      : ensureEstimate(opts.estimate || {});
    const t = estimate.totals || {};
    const decideUrl = opts.decideUrl || '#';
    const filesUrl = opts.filesUrl || '#';
    const title = tender.tender_title || tender.title || 'Просчёт по тендеру';
    const meta = estimate.meta || {};
    // Приоритет: плановые даты сметы → даты карточки → свободный режим работ.
    const planDates = [fmtDate(meta.work_start_plan), fmtDate(meta.work_end_plan_calc)]
      .filter(function (x) { return x && x !== '—'; }).join(' — ');
    const planSchedule = planDates
      ? (meta.work_duration_days ? planDates + ' (' + meta.work_duration_days + ' сут)' : planDates)
      : '';
    const when = planSchedule ||
      [fmtDate(tender.work_start), fmtDate(tender.work_end)]
        .filter(function (x) { return x && x !== '—'; }).join(' — ') ||
      meta.work_schedule || '—';
    const where = tender.object_name || tender.region ||
      (estimate.meta && estimate.meta.object) || '—';
    const rj = parseReportJson(review.report_json);
    const pmName = opts.pmName || review.calculator_name || review.finalized_by_name || 'РП';
    const decisionUntil = opts.decisionUntil || tender.docs_deadline || null;
    const decisionUntilLabel = decisionUntil
      ? (fmtDate(decisionUntil) + ' (дедлайн подачи документации)')
      : '72 часа с момента письма';
    const actionNeeded = rj.director_action || rj.action_needed || DEFAULT_DIRECTOR_ACTION;
    const workDesc = rj.summary || rj.work_description ||
      (estimate.meta && estimate.meta.title) || title;
    const rpComment = rj.recommendation || rj.rp_comment || rj.comment || '';
    const expectedFrom = String(opts.expectedFrom || '').trim();
    const recipientLabel = String(opts.recipientLabel || '').trim();

    const filesList = Array.isArray(opts.files) ? opts.files : [];
    const rpFiles = filesList.filter(function (f) {
      return /estimate|tkp|report|просч|ткп|отчёт|отчет|смет/i.test(String(f.kind || f.kind_label || f.name || ''));
    });
    const tenderFiles = filesList.filter(function (f) {
      return rpFiles.indexOf(f) < 0;
    });
    function filesMini(list, empty) {
      if (!list.length) return '<div style="font-size:13px;color:#6b7280">' + esc(empty) + '</div>';
      return list.map(function (f) {
        return '<div style="font-size:13px;padding:4px 0;border-bottom:1px solid #eef1f6">📎 ' +
          esc(f.name || f.original_name || 'файл') +
          (f.kind_label || f.kind ? ' <span style="color:#6b7280">· ' + esc(f.kind_label || f.kind) + '</span>' : '') +
          '</div>';
      }).join('');
    }

    return '<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8">' +
      '<meta name="viewport" content="width=device-width,initial-scale=1">' +
      '<title>Просчёт</title></head>' +
      '<body style="margin:0;padding:0;background:#eef1f6;font-family:Arial,Helvetica,sans-serif;color:#1b2a4a;">' +
      '<div style="max-width:680px;margin:0 auto;padding:20px 16px 40px;">' +
      '<div style="background:#fff;border-radius:14px;overflow:hidden;box-shadow:0 8px 24px rgba(27,42,74,.08);">' +
      '<div style="background:#1b2a4a;color:#fff;padding:20px 22px;">' +
      '<div style="font-size:12px;letter-spacing:.08em;color:#c9a227;font-weight:700;">АСГАРД · ПРОСЧЁТ НА СОГЛАСОВАНИЕ</div>' +
      '<div style="font-size:19px;font-weight:700;margin-top:6px;line-height:1.3">' + esc(title) + '</div>' +
      (recipientLabel ? '<div style="margin-top:10px;font-size:14px;color:#e8eefc">Здравствуйте, ' + esc(recipientLabel) + '.</div>' : '') +
      '<div style="margin-top:12px;display:inline-block;background:rgba(201,162,39,.2);border:1px solid rgba(201,162,39,.45);' +
      'color:#f5e6b0;padding:6px 12px;border-radius:8px;font-size:13px;font-weight:700">' +
      'Решить до: ' + esc(decisionUntilLabel) + '</div>' +
      '</div>' +
      '<div style="padding:22px 22px 28px;">' +
      '<div style="padding:14px 16px;background:#fff8e6;border:1px solid #f0d78c;border-radius:10px;margin-bottom:16px">' +
      '<div style="font-size:11px;font-weight:800;letter-spacing:.05em;color:#8a6d1a;text-transform:uppercase;margin-bottom:6px">Решение для директора</div>' +
      '<div style="font-size:15px;line-height:1.45;font-weight:600">' + esc(actionNeeded) + '</div>' +
      (expectedFrom ? '<div style="font-size:13px;color:#5c4a00;margin-top:10px;padding-top:10px;border-top:1px solid #f0d78c">' +
        '<b>Согласование ожидается от:</b> ' + esc(expectedFrom) + '</div>' : '') +
      '<div style="font-size:12px;color:#8a6d1a;margin-top:8px">Ссылка на решение действует 72 часа.</div></div>' +
      '<table style="width:100%;border-collapse:collapse;margin-bottom:14px;font-size:14px">' +
      '<tr><td style="padding:6px 0;color:#6b7280;width:120px">Заказчик</td><td style="padding:6px 0;font-weight:700">' +
      esc(tender.customer_name || (estimate.meta && estimate.meta.customer) || '—') + '</td></tr>' +
      '<tr><td style="padding:6px 0;color:#6b7280">№</td><td style="padding:6px 0;font-weight:700">' +
      esc(tender.registry_no || tender.id || '—') + '</td></tr>' +
      '<tr><td style="padding:6px 0;color:#6b7280">Когда</td><td style="padding:6px 0;font-weight:700">' + esc(when) + '</td></tr>' +
      '<tr><td style="padding:6px 0;color:#6b7280">Где</td><td style="padding:6px 0;font-weight:700">' + esc(where) + '</td></tr>' +
      '<tr><td style="padding:6px 0;color:#6b7280">Считал</td><td style="padding:6px 0;font-weight:700">' + esc(pmName) + '</td></tr>' +
      '</table>' +
      textBlock('Описание работ', workDesc) +
      textBlock('Комментарий РП', rpComment) +
      '<div style="font-size:13px;font-weight:800;color:#1b2a4a;margin:18px 0 6px;letter-spacing:.04em">СМЕТА</div>' +
      renderSmetaTableHtml(estimate) +
      '<div style="margin:18px 0 8px;padding:16px 18px;background:linear-gradient(180deg,#faf6e8,#f8fafc);border-radius:12px;border:1px solid #e8dfc0">' +
      '<div style="font-size:11px;color:#8a6d1a;margin-bottom:8px;font-weight:800;letter-spacing:.05em;text-transform:uppercase">Итоги для решения</div>' +
      '<div style="font-size:14px;margin:4px 0">Себестоимость без НДС: <b>' + esc(fmtMoneyPlain(t.cost)) + '</b></div>' +
      '<div style="font-size:14px;margin:4px 0">Цена без НДС: <b>' + esc(fmtMoneyPlain(moneyExVat(t, review))) + '</b></div>' +
      '<div style="font-size:26px;font-weight:800;margin-top:10px;color:#1b2a4a;letter-spacing:-.02em">С НДС: ' +
      esc(fmtMoneyPlain(moneyWithVat(t, review))) + '</div>' +
      renderProfitBlockHtml(t) + '</div>' +
      '<a href="' + esc(decideUrl) + '" style="display:block;background:#15803d;color:#fff;text-decoration:none;text-align:center;' +
      'padding:16px 18px;border-radius:12px;font-weight:800;font-size:17px;margin:20px 0 10px;">Согласовать</a>' +
      '<a href="' + esc(decideUrl) + '" style="display:block;background:#b91c1c;color:#fff;text-decoration:none;text-align:center;' +
      'padding:16px 18px;border-radius:12px;font-weight:800;font-size:17px;">Отказать</a>' +
      '<a href="' + esc(filesUrl) + '" style="display:block;background:#1b2a4a;color:#fff;text-decoration:none;text-align:center;' +
      'padding:18px 18px;border-radius:12px;font-weight:800;font-size:17px;margin:18px 0 8px;">Файлы тендера и просчёта</a>' +
      '<div style="margin-top:14px;padding:12px 14px;background:#f8fafc;border-radius:10px;border:1px solid #e5e7eb">' +
      '<div style="font-size:12px;font-weight:800;color:#1b2a4a;margin-bottom:6px">Файлы РП (просчёт)</div>' +
      filesMini(rpFiles, 'Пока не прикреплены') +
      '<div style="font-size:12px;font-weight:800;color:#1b2a4a;margin:12px 0 6px">Файлы тендера</div>' +
      filesMini(tenderFiles, 'См. по кнопке выше') +
      '</div>' +
      '<p style="font-size:12px;color:#6b7280;margin:16px 0 0;line-height:1.45">Ссылка действует 72 ч.</p>' +
      '</div></div></div></body></html>';
  }

  /* ── render shell ──────────────────────────────────────── */

  /** Порог согласования из state — общий и для renderShell, и для сессии (D-185). */
  function stateDirectorThreshold(state) {
    const t = Number(state && state.directorThreshold);
    return Number.isFinite(t) && t > 0 ? t : DIRECTOR_THRESHOLD_FALLBACK;
  }

  /** Нужно ли согласование директора: цена без НДС >= порога. Общий хелпер (D-185). */
  function stateApprovalNeeded(state) {
    const totals = (state && state.estimate && state.estimate.totals) || {};
    const noVat = Number(totals.price_no_vat);
    return Number.isFinite(noVat) && noVat >= stateDirectorThreshold(state);
  }

  /**
   * Требуется ли согласование по РЕШЕНИЮ РП (23.10.2026).
   *
   * Заказчик: «до 10 млн без НДС согласование не нужно; свыше — только если РП сам
   * поставил галочку "отправить на согласование"; без галочки идёт сразу в "Готовим"».
   *
   * Раньше порог был жёстким триггером: свыше 10 млн согласование навязывалось, и
   * отказаться РП не мог. Теперь порог — лишь УСЛОВИЕ ВОЗМОЖНОСТИ, а решение за РП.
   *
   * ВАЖНО: `state` передаётся аргументом. Функция живёт на уровне модуля, а `state`
   * создаётся внутри `createSession()`. Пока она читала `state` из замыкания, любой
   * вызов падал с `ReferenceError: state is not defined` — и кнопка «Отправить
   * просчёт» молча ничего не делала (preview не достраивался).
   *
   * @param {object} state — состояние сессии (см. createSession)
   * @returns {boolean}
   */
  function wantApproval(state) {
    return !!state && stateApprovalNeeded(state) && state.wantApproval === true;
  }

  /** Чипы техплана в шапке: срок, бригада, МТР, человеко-часы. */
  function techChipsHtml(state) {
    const ui = window.AsgardTechPlanUI;
    if (!ui) return '';
    const rj = parseReportJson(state.review && state.review.report_json);
    const plan = state.techPlan || ui.readPlan(rj, state.estimate || {});
    return ui.chipsHtml(plan, { hideEmpty: true });
  }

  /**
   * Диагностика разбора ведомости — баннер над вкладками.
   *
   * ── Зачем ────────────────────────────────────────────────────────────────
   * Бэкенд считает, полно ли разобрана ведомость: сколько позиций нашлось,
   * сколько ожидалось, был ли ответ модели обрезан. Но в модалке этих данных
   * не было — РП видел позиции и не знал, что половина ведомости потерялась.
   *
   * Показываем ТОЛЬКО когда есть что сказать: полный разбор баннером
   * не украшаем. Три состояния:
   *   • разбор неполный — красный, с числами и подсказкой что делать;
   *   • нужна сверка — жёлтый, числа для сверки с ведомостью;
   *   • всё хорошо — баннера нет.
   */
  function renderParseDiagnostics(state) {
    const rj = parseReportJson(state.review && state.review.report_json) || {};
    const incomplete = !!rj.incomplete;
    const reviewHint = rj.review_hint ? String(rj.review_hint) : '';
    if (!incomplete && !reviewHint) return '';

    const expected = Number(rj.expected_rows) || 0;
    const found = Number(rj.found_positions) || 0;
    const valid = Number(rj.valid_positions) || 0;
    const rounds = Number(rj.generation_rounds) || 0;

    // Числа показываем только те, что есть: не выводим «0 из 0».
    const facts = [];
    if (found) facts.push('найдено позиций: ' + found);
    if (valid && valid !== found) facts.push('годных: ' + valid);
    if (expected) facts.push('в документах строк с объёмом: ' + expected);
    if (rounds > 1) facts.push('разбор шёл в ' + rounds + ' прохода');

    if (incomplete) {
      const note = rj.incomplete_note
        ? String(rj.incomplete_note)
        : 'Разбор ведомости неполный — часть строк могла не попасть в просчёт.';
      return '<div class="rp-calc-diag rp-calc-diag--bad" role="alert" data-rp-diag="incomplete">' +
        '<div class="rp-calc-diag__title">Разбор неполный</div>' +
        '<div class="rp-calc-diag__note">' + esc(note) + '</div>' +
        (facts.length ? '<div class="rp-calc-diag__facts">' + esc(facts.join(' · ')) + '</div>' : '') +
        '<div class="rp-calc-diag__hint">Проверьте ведомость на вкладке «ДВ» и при необходимости повторите разбор.</div>' +
        '</div>';
    }

    return '<div class="rp-calc-diag rp-calc-diag--warn" role="status" data-rp-diag="review">' +
      '<div class="rp-calc-diag__title">Сверьте с ведомостью</div>' +
      '<div class="rp-calc-diag__note">' + esc(reviewHint) + '</div>' +
      (facts.length ? '<div class="rp-calc-diag__facts">' + esc(facts.join(' · ')) + '</div>' : '') +
      '</div>';
  }

  /**
   * Прогресс заполнения в chrome (редизайн 21.11.2026).
   *
   * Считаем не «сколько разделов», а шесть вещей, без которых просчёт не
   * отдать: объёмы, бригада, сроки, материалы, смета, решение РП. Раньше
   * единственным индикатором готовности был цвет KPI — по нему нельзя было
   * понять, чего именно не хватает.
   */
  function renderChromeProgress(state) {
    const est = state.estimate || {};
    const p = est.params || {};
    const totals = est.totals || {};
    const rj = parseReportJson(state.review && state.review.report_json);
    const tech = (window.AsgardTechPlanUI && state.techPlan) || {};
    const crew = Array.isArray(tech.crew) ? tech.crew : [];
    const mtr = Array.isArray(tech.mtr) ? tech.mtr : [];
    const positions = Array.isArray(rj.dv_positions) ? rj.dv_positions
      : (Array.isArray(state.dvRows) ? state.dvRows : []);

    const checks = [
      ['Объёмы', positions.length > 0],
      ['Бригада', crew.length > 0],
      ['Сроки', Number(p.work_days) > 0 || Number(p.trip_count) > 0],
      ['Материалы', mtr.length > 0],
      ['Смета', !!(totals && Number(totals.cost) > 0)],
      ['Решение', !!(state.brief && String(state.brief.director_action || '').trim())
        || !!(rj && String(rj.recommendation || '').trim())]
    ];
    const done = checks.filter((c) => c[1]).length;
    const pct = Math.round((done / checks.length) * 100);
    const missing = checks.filter((c) => !c[1]).map((c) => c[0]);
    const title = missing.length
      ? 'Осталось: ' + missing.join(', ')
      : 'Все блоки заполнены';
    return '<div class="rp-calc-progress" title="' + esc(title) + '">' +
      '<span class="rp-calc-progress__label">Заполнено <b>' + done + '</b>/' + checks.length + ' блоков</span>' +
      '<span class="rp-calc-progress__track"><span class="rp-calc-progress__fill" style="width:' + pct + '%"></span></span>' +
      '</div>';
  }

  /**
   * Пишет ли текущий пользователь в ЛИЧНЫЙ черновик, а не в финал.
   *
   * Уровень модуля, а не createSession: эту функцию вызывает renderShell,
   * которая объявлена ВЫШЕ createSession. Когда она жила внутри сессии,
   * вызов из футера падал с ReferenceError — РП видел тост «Не удалось
   * выполнить» и карточка не открывалась (27.11.2026).
   */
  function isDraftOnlyState(state) {
    if (!state) return false;
    const r = state.review;
    if (!r) return false;
    if (r.is_real_final_owner) return false;
    return !state.readOnly;
  }

  function renderShell(state) {
    const t = state.tender || {};
    const rev = state.review || {};
    const closed = !!rev.is_final;
    const dl = deadlineTone(t.docs_deadline, {
      closed: closed,
      asOf: rev.closed_at || rev.analysis_finalized_at || rev.updated_at || null
    });
    const est = state.estimate || {};
    const totals = est.totals || {};
    const tab = state.tab || 'inputs';
    const demo = !!state.demo;
    // Смета посчитана? Если нет — не показываем выдуманные цифры из дефолтного скелета.
    const ready = demo || !!state.smetaReady;
    const money = ready ? fmtMoney : function () { return '—'; };

    const tabsHtml = TABS.map(function (tb) {
      return '<button type="button" class="rp-calc-tab' + (tab === tb.id ? ' is-active' : '') +
        '" data-rp-tab="' + tb.id + '" role="tab" aria-selected="' + (tab === tb.id ? 'true' : 'false') + '">' +
        esc(tb.label) + '</button>';
    }).join('');

    return '<div class="rp-calc-modal' + (state.embedded ? ' rp-calc-modal--embedded' : '') + '" data-rp-calc-root="1">' +
      '<div class="rp-calc-hero">' +
      '<div class="rp-calc-hero__main">' +
      '<div class="rp-calc-hero__kicker">АСГАРД · ПРОСЧЁТ' + (demo ? ' · демо' : '') + '</div>' +
      '<h2 class="rp-calc-hero__title">Просчёт</h2>' +
      '<div class="rp-calc-hero__sub">' +
      '<span>№ <b>' + esc(t.registry_no || t.id || '—') + '</b></span>' +
      '<span>' + esc(t.customer_name || '—') + '</span>' +
      '</div></div>' +
      '<div class="rp-calc-hero__side">' +
      '<span class="rp-calc-tech-chips" data-tech-chips>' + techChipsHtml(state) + '</span>' +
      '<span class="rp-calc-badge">' + (demo ? 'Демо' + (state.readOnly ? '' : '') : 'РП') + '</span>' +
      '<span class="rp-calc-dl rp-calc-dl--' + dl.cls + '">' + esc(dl.label) + '</span>' +
      '<button type="button" class="btn ghost rp-calc-open-analysis" data-rp-act="open-analysis" ' +
      'title="Открыть карточку анализа РП в режиме просмотра">Открыть анализ</button>' +
      '</div></div>' +
      renderChromeProgress(state) +
      '<div class="rp-calc-tabs-wrap"><div class="rp-calc-tabs" role="tablist">' + tabsHtml + '</div></div>' +
      '<div class="rp-calc-body">' +
      renderParseDiagnostics(state) +
      // `ready` — это «смета посчитана». Показываем баннер только на пустой
      // форме: если деньги уже есть (данные карточки посчитаны), баннер
      // «Смета не рассчитана» противоречил бы цифрам ниже (21.11.2026).
      ((ready || (state.smetaReady && Number(((state.estimate || {}).totals || {}).price_no_vat) > 0))
        ? '' : renderSmetaNeededBanner(state)) +
      renderTeamDrafts(state) +
      renderInputs(state) +
      renderDv(state) +
      renderTech(state) +
      renderSmeta(state) +
      renderMimir(state) +
      renderChecklist(state) +
      renderFiles(state) +
      renderTender(state) +
      '</div>' +
      '<div class="rp-calc-footer">' +
      '<div class="rp-calc-footer__kpis">' +
      '<div class="rp-calc-footer__kpi"><span>Себестоимость</span><b data-kpi="cost">' + esc(money(totals.cost)) + '</b></div>' +
      (ready && Number(totals.equipment) > 0
        ? '<div class="rp-calc-footer__kpi"><span>Оборудование в с/с</span><b data-kpi="equipment">' + esc(money(totals.equipment)) + '</b></div>'
        : '') +
      '<div class="rp-calc-footer__kpi"><span>Цена без НДС</span><b data-kpi="price_no_vat">' + esc(money(totals.price_no_vat)) + '</b></div>' +
      '<div class="rp-calc-footer__kpi is-gold"><span>Цена с НДС</span><b data-kpi="price_with_vat">' + esc(money(totals.price_with_vat)) + '</b></div>' +
      '<div class="rp-calc-footer__kpi is-profit"><span>Чистая прибыль' +
        (ready && totals.income_tax_pct != null ? ' (после ' + esc(pctLabel(totals.income_tax_pct / 100)) + '%)' : '') +
        '</span><b data-kpi="net_profit">' + esc(money(totals.net_profit)) + '</b></div>' +
      (ready && totals.profit_per_person_shift != null
        ? '<div class="rp-calc-footer__kpi"><span>Прибыль / чел·смен' +
          (Number(totals.person_shifts) > 0 ? ' (' + esc(String(totals.person_shifts)) + ')' : '') +
          '</span><b data-kpi="profit_per_person_shift">' + esc(fmtMoney(totals.profit_per_person_shift)) + '</b></div>'
        : '') +
      '</div>' +
      '<div class="rp-calc-footer__acts">' +
      '<span class="rp-calc-save-state" data-rp-save-state></span>' +
      (state.readOnly
        ? '<span class="muted" style="font-size:12px">Только просмотр</span>'
        : (demo
          ? '<button type="button" class="btn ghost" data-rp-act="demo-draft">Сохранить черновик</button>' +
            '<button type="button" class="btn primary" data-rp-act="demo-send">Отправить директору</button>'
          // ── Кнопка черновика видна ВСЕГДА (27.11.2026) ────────────────────
          // Было `disabled` при `!ready`, и у участника с недосчитанной сметой
          // кнопки не было вовсе — Денис нажал «сохранить», получил ошибку и
          // не нашёл, куда сохранить. Черновик — личная копия, считать её
          // готовой не обязательно: сохраняем что есть.
          : '<button type="button" class="btn ghost" data-rp-act="save-draft">' +
            (isDraftOnlyState(state) ? 'Сохранить мой черновик' : 'Сохранить черновик') + '</button>' +
            (isDraftOnlyState(state)
              ? '<span class="muted" style="font-size:12px">ваш черновик, финал не меняется</span>'
              : '<button type="button" class="btn primary" data-rp-act="send-director"' + (state.busy || !ready ? ' disabled' : '') +
                (ready ? '' : ' title="Сначала рассчитайте смету"') + '>' +
                esc(stateApprovalNeeded(state) ? 'Отправить директору' : 'Завершить просчёт') + '</button>'))) +
      '</div></div></div>';
  }

  /**
   * Черновики привлечённых РП — хозяин фазы видит чужую работу и берёт в финал.
   * Тот же контур, что в карточке анализа (team_drafts + import-draft).
   */
  function renderTeamDrafts(state) {
    if (state.demo || state.readOnly) return '';
    const rev = state.review || {};
    // Панель только хозяину фазы: соисполнитель пишет свой my-draft, чужие не трогает.
    if (!rev.is_real_final_owner) return '';
    const drafts = Array.isArray(state.teamDrafts) ? state.teamDrafts : [];
    const collabs = Array.isArray(state.collaborators) ? state.collaborators : [];
    if (!drafts.length && !collabs.length) return '';

    let cards = '';
    if (!drafts.length) {
      cards = '<p class="muted" style="margin:0">Привлечённые РП ещё не сохранили свой черновик просчёта</p>';
    } else {
      cards = drafts.map(function (d) {
        const dj = d.draft_json || {};
        const ready = d.status === 'ready';
        const price = dj.work_price != null ? dj.work_price
          : (dj.asgard_smeta && dj.asgard_smeta.totals
            ? dj.asgard_smeta.totals.price_no_vat : null);
        const when = d.updated_at
          ? new Date(d.updated_at).toLocaleString('ru-RU')
          : '';
        return '<div class="rp-calc-team-draft" style="border:1px solid var(--border,rgba(0,0,0,.08));border-radius:8px;padding:10px 12px;margin-bottom:8px">' +
          '<div style="display:flex;justify-content:space-between;gap:8px;align-items:center">' +
            '<strong>' + esc(d.author_name || 'РП') +
              (ready ? ' · <span style="color:var(--ok,#4ade80)">готово</span>' : '') +
            '</strong>' +
            '<span class="muted" style="font-size:11px">' + esc(when) + '</span>' +
          '</div>' +
          (price != null
            ? '<div class="muted" style="font-size:12px;margin-top:4px">Цена без НДС: <b>' +
              esc(fmtMoney(price)) + '</b></div>'
            : '<div class="muted" style="font-size:12px;margin-top:4px">Цена ещё не посчитана</div>') +
          '<div style="margin-top:8px;display:flex;gap:6px;flex-wrap:wrap">' +
            '<button type="button" class="btn mini" data-rp-import-draft="' + esc(String(d.id)) +
              '" data-files="1">Взять в финал (поля+файлы)</button>' +
            '<button type="button" class="btn mini ghost" data-rp-import-draft="' + esc(String(d.id)) +
              '" data-files="0">Только поля</button>' +
          '</div></div>';
      }).join('');
    }

    const collabNote = collabs.length
      ? '<div class="muted" style="font-size:12px;margin-bottom:8px">Привлечено: ' +
        esc(collabs.map(function (c) { return c.pm_name || c.name || ('#' + c.pm_user_id); }).join(', ')) +
        '</div>'
      : '';

    return '<div class="rp-calc-card rp-calc-team" data-rp-team-drafts="1">' +
      '<div class="rp-calc-card__head">Черновики команды' +
        (drafts.length ? ' · ' + drafts.length : '') +
      '</div>' +
      '<p class="rp-calc-hint">Каждый привлечённый РП пишет свою копию. Выберите, чей черновик берёте в финал просчёта.</p>' +
      collabNote +
      cards +
      '</div>';
  }

  /**
   * Баннер «смета не рассчитана». Показываем, пока в отчёте нет `asgard_smeta`
   * (ни переноса из анализа, ни ручного старта) — иначе просчёт рисовал бы
   * дефолтный скелет с одной и той же суммой у всех карточек.
   */
  function renderSmetaNeededBanner(state) {
    // Только просмотр: активные кнопки расчёта здесь — мёртвый путь (правки не сохраняются),
    // поэтому показываем лишь пояснение.
    if (state.readOnly) {
      // Директор и ТО в просмотре видят «нет расчёта» даже когда снимок
      // анализа с настоящей сметой заполнен: проверка снимка была только в
      // ветке редактирования. Сообщаем, что расчёт есть, но не перенесён.
      const snapHas = !!(state.analysisSmeta && state.analysisSmeta.totals
        && (state.analysisSmeta.totals.price_no_vat != null || state.analysisSmeta.totals.cost != null));
      return '<div class="rp-calc-need-smeta"><strong>Смета не рассчитана</strong>' +
        '<p class="muted">' + (snapHas
          ? 'В карточке есть расчёт из анализа, но он не перенесён в просчёт. РП может сделать это на вкладке «Смета».'
          : 'В карточке нет расчёта — просмотр без данных.') + '</p></div>';
    }
    const hasAnalysis = !!(state.analysisSmeta && state.analysisSmeta.totals
      && (state.analysisSmeta.totals.price_no_vat != null || state.analysisSmeta.totals.cost != null));
    // ── Баннер только когда считать реально нечего (21.11.2026) ──────────
    // Раньше он висел всегда, пока есть «smetaReady» из сметы анализа — даже
    // когда в просчёте уже посчитаны деньги из данных карточки. Получалось
    // противоречие: сверху «Смета не рассчитана», ниже — сумма. Теперь баннер
    // показывается только на пустой форме.
    const totalsNow = (state.estimate && state.estimate.totals) || {};
    // ── Признак «уже посчитано» — деньги, а не только флаг (21.11.2026) ──
    // `smetaReady` ставится при инициализации из сметы анализа. Но цифры
    // могут быть посчитаны и без него — из данных карточки. Тогда баннер
    // «Смета не рассчитана» противоречил сумме ниже. Смотрим на РЕЗУЛЬТАТ.
    const moneyReady = Number(totalsNow.price_no_vat) > 0
      || Number(totalsNow.cost) > 0;
    if (moneyReady) return '';
    let h = '<div class="rp-calc-need-smeta">';
    h += '<strong>Смета не рассчитана</strong>';
    h += '<p class="muted">Можно взять готовый расчёт из анализа — или начать считать руками: '
      + 'движок построит смету по введённым данным, без Мимира. Пока расчёта нет, '
      + 'цифры просчёта не показываются, чтобы не выдавать дефолтный скелет за результат.</p>';
    h += '<div class="rp-calc-need-smeta__acts">';
    if (hasAnalysis) {
      h += '<button type="button" class="btn primary" data-rp-act="take-analysis-smeta">Взять расчёт из анализа</button>';
    }
    // ── Ручной старт (19.11.2026) ──────────────────────────────────────────
    // Главный путь, когда Мимир не отработал: РП заполнил карточку руками,
    // и смета должна посчитаться по этим данным. Кнопка стоит первой, если
    // переносить из анализа нечего.
    h += '<button type="button" class="btn' + (hasAnalysis ? ' ghost' : ' primary') + '" '
      + 'data-rp-act="start-skeleton" title="Построить смету по введённым вручную данным">'
      + 'Начать расчёт вручную</button>';
    h += '</div>';
    // Тот же стиль, что в шапке анализа: главный вход в расчёт, а не
    // второстепенная кнопка. Подпись объясняет, что именно произойдёт.
    // ── Чат вместо модалки разбора (01.12.2026) ──────────────────────────
    // Заказчик: весь разбор идёт через агента в чате, модалку убрать.
    // Здесь остаётся один вход — в чат, где агент считает смету и МТР.
    if (window.AsgardMimirChat) {
      h += '<button type="button" class="rp-mimir-cta" data-rp-act="open-mimir">'
        + '<span class="rp-mimir-cta__icon" aria-hidden="true">✦</span>'
        + '<span class="rp-mimir-cta__text">'
          + '<span class="rp-mimir-cta__title">Спросить Мимира</span>'
          + '<span class="rp-mimir-cta__sub">Расчёт в чате: смета, МТР, бригада, сроки</span>'
        + '</span>'
        + '<span class="rp-mimir-cta__go" aria-hidden="true">→</span>'
        + '</button>';
    }
    h += '</div>';
    return h;
  }

  /**
   * Вкладка «Бригада и МТР».
   *
   * Раньше бригада задавалась тремя параметрами («рабочих в смене», «мастеров
   * в смене»), а оборудование — одной справочной строкой. Из этого нельзя
   * собрать ни ТКП по позициям, ни ответ заказчику «сколько кого». Здесь —
   * таблицы по ролям и по МТР, один источник для анализа, просчёта и ТО.
   */
  function renderTech(state) {
    const active = state.tab === 'tech' ? ' is-active' : '';
    const est = state.estimate || {};
    const rj = parseReportJson(state.review && state.review.report_json);
    // GAP-9: колонка tender_rp_reviews.tech_json — fallback, если в report_json пусто
    if (state.review && state.review.tech_json && !rj.tech_json) {
      rj.tech_json = state.review.tech_json;
    }
    const ui = window.AsgardTechPlanUI;
    if (!ui) {
      return '<div class="rp-calc-panel' + active + '" data-panel="tech">' +
        '<div class="rp-calc-card"><div class="rp-calc-card__head">Бригада и МТР</div>' +
        '<p class="muted">Модуль техплана не загружен — обновите страницу.</p></div></div>';
    }
    const plan = ui.readPlan(rj, est);
    // Сохраняем строки МТР, которые РП уже добавил в этой сессии: перерисовка
    // модалки (переключение вкладки, нажатие кнопки) не должна их затирать.
    // Раньше каждое перерисовывание брало план заново, и правки МТР исчезали
    // до автосейва (баг 10.11.2026).
    if (state.techPlan && Array.isArray(state.techPlan.mtr) && state.techPlan.mtr.length
        && (!Array.isArray(plan.mtr) || !plan.mtr.length)) {
      plan.mtr = state.techPlan.mtr;
    }
    if (state.techPlan && Array.isArray(state.techPlan.crew) && state.techPlan.crew.length
        && (!Array.isArray(plan.crew) || !plan.crew.length)) {
      plan.crew = state.techPlan.crew;
    }
    state.techPlan = plan;
    return '<div class="rp-calc-panel' + active + '" data-panel="tech">' +
      '<p class="rp-calc-hint">Сроки, состав бригады и перечень МТР. Это то, что уходит в ТКП ' +
      'отдельными позициями и что видит ТО. Со склада подставляется инвентарный номер — ' +
      'подтверждение за вами.</p>' +
      '<div id="rpCalcTechHost">' + ui.editorHtml(plan, { readOnly: !!state.readOnly, stock: state.stock || [] }) + '</div>' +
      '</div>';
  }

  /**
   * Вкладка «Объёмы»: ДВ из анализа с людьми, сроками и источником каждой цифры.
   *
   * Раньше в просчёте не было видно, из чего сложился срок: позиции терялись
   * между анализом и сметой. Здесь они собраны в одном месте и связаны с
   * калибровкой справочника.
   */
  function renderDv(state) {
    const active = state.tab === 'dv' ? ' is-active' : '';
    const rj = parseReportJson(state.review && state.review.report_json);
    const positions = Array.isArray(rj.dv_positions) ? rj.dv_positions : [];
    // calc_plan приходит в двух видах: объект { positions, work_days } после
    // расчёта плана и МАССИВ позиций после закрытия анализа
    // (tkp_quick.js finalize: calc_plan: plan — там просто массив).
    const rawPlan = rj.calc_plan;
    const plan = Array.isArray(rawPlan) ? { positions: rawPlan } : (rawPlan || {});
    const calc = Array.isArray(plan.positions) ? plan.positions : [];
    const byPos = {};
    calc.forEach((c) => { if (c.position_id) byPos[c.position_id] = c; });

    if (!positions.length) {
      // Из пустой ДВ должен быть ВЫХОД: раньше здесь был тупик — текст без
      // кнопки добавления, и РП, удаливший все позиции, не мог вернуться.
      return '<div class="rp-calc-panel' + active + '" data-panel="dv">' +
        '<div class="rp-calc-card"><div class="rp-calc-card__head">Объёмы работ' +
        (state.readOnly ? '' : '<button type="button" class="btn mini rp-calc-dv-add" data-act="dv-add">+ Позиция</button>') +
        '</div>' +
        '<p class="muted">Ведомостей пока нет. Можно добавить позиции вручную — ' +
        'или запустить «Анализ Мимир», он разберёт ТЗ и выпишет объёмы.</p></div></div>';
    }

    const srcMap = { norm: 'справочник', expert: 'оценка', analog: 'аналог', history: 'история' };

    // Откуда взят ОБЪЁМ работ (требование РП 07.11.2026): РП должен видеть
    // доказательство — из ведомости заказчика цифра, из ТЗ, по паспорту
    // оборудования или досчитана по геометрии.
    const volSrcMap = {
      vor: 'из ВОР',
      tz: 'из ТЗ',
      passport: 'по паспорту',
      'passport-web': 'паспорт из сети',
      history: 'из истории',
      geometry: 'по геометрии',
      rp: 'введено РП'
    };
    const volSrcCls = {
      vor: ' is-vor',
      tz: ' is-tz',
      passport: ' is-passport',
      'passport-web': ' is-passport',
      history: ' is-history',
      geometry: ' is-geometry',
      rp: ' is-rp'
    };
    const hasPlan = calc.length > 0;
    // Сводка гарант / не гарант (только метка, на цену не влияет).
    let warrantyYes = 0;
    let warrantyNo = 0;
    positions.forEach((p) => {
      if (p && p.is_warranty === true) warrantyYes += 1;
      else if (p && p.is_warranty === false) warrantyNo += 1;
    });
    const warrantySummary = (warrantyYes || warrantyNo)
      ? '<span class="rp-calc-dv-warranty-sum" title="Пометка на объёмах. На цену не влияет.">'
        + (warrantyYes ? 'гарант: <b>' + warrantyYes + '</b>' : '')
        + (warrantyYes && warrantyNo ? ' · ' : '')
        + (warrantyNo ? 'не гарант: <b>' + warrantyNo + '</b>' : '')
        + '</span>'
      : '';

    // Позиции — карточками, как в анализе: на 9 колонок в модалке не читается.
    // ── Позиции — строками таблицы, как в анализе ──────────────────────────
    // Ведомость читают построчно, поэтому правка — строка таблицы, а не
    // карточка-анкета. На 628 позициях карточки растягивали вкладку на
    // десятки тысяч пикселей (жалоба 12.11.2026).
    const UNITS = ['м3', 'м2', 'п.м', 'т', 'шт', 'кг', 'компл', 'Гкал', 'апп.', 'м'];

    // ── Постраничный показ ────────────────────────────────────────────────
    // 628 строк в DOM — это ~10 тысяч узлов: браузер начинает тормозить на
    // каждом нажатии клавиши в поле. Показываем по 150 и даём «показать ещё».
    // Правка при этом не теряется: обработчики висят на контейнере.
    const PAGE = 150;
    const shown = Math.min(positions.length, Number(state.dvShown) || PAGE);

    let rows = '';
    positions.slice(0, shown).forEach((p, idx) => {
      const c = byPos[p.id] || {};
      const src = c.source ? srcMap[c.source] || c.source : null;
      const srcCls = c.source === 'norm' ? ' is-norm' : (c.source === 'expert' ? ' is-expert' : '');
      const objects = Array.isArray(p.objects)
        ? p.objects.map((o) => o.tag || o.type).filter(Boolean) : [];
      const method = (p.method_name && p.category_name
        ? p.category_name + ' · ' + p.method_name
        : (p.method_name || p.category_name
          || [p.category_code, p.method_code].filter(Boolean).join('.'))) || null;
      const extraUnit = p.unit && UNITS.indexOf(p.unit) === -1
        ? '<option value="' + esc(p.unit) + '" selected>' + esc(p.unit) + '</option>' : '';
      const rowCls = p.needs_classification ? ' is-warn' : (p.confidence === 'low' ? ' is-low' : '');

      rows += '<div class="rp-dv-row' + rowCls + '" data-dv-pos="' + esc(p.id) + '" data-dv-idx="' + idx + '">' +
        '<div class="rp-dv-row__num">' + (idx + 1) + '</div>' +
        '<div class="rp-dv-row__name">' +
          '<input class="rp-dv-field rp-dv-field--name" data-dv-field="name" ' +
            'value="' + esc(p.name || '') + '" placeholder="Что делаем" ' +
            'aria-label="Наименование работ"/>' +
          '<input class="rp-dv-field rp-dv-field--method" data-dv-field="method_name" ' +
            'value="' + esc(p.method_name || p.category_name || '') + '" ' +
            'placeholder="метод: чистка, гидродинамика…" aria-label="Метод"/>' +
          (objects.length
            ? '<span class="rp-dv-row__tags">' +
              objects.slice(0, 4).map((t) => '<em>' + esc(t) + '</em>').join('') + '</span>' : '') +
        '</div>' +
        '<div class="rp-dv-row__qty">' +
          '<input class="rp-dv-field rp-dv-field--vol" type="number" step="any" min="0" ' +
            'data-dv-field="volume" ' +
            'value="' + (p.volume != null ? esc(String(p.volume)) : '') + '" ' +
            'placeholder="0" aria-label="Объём"/>' +
          '<select class="rp-dv-field rp-dv-field--unit" data-dv-field="unit" aria-label="Единица">' +
            '<option value="">—</option>' + extraUnit +
            UNITS.map((u) => '<option value="' + esc(u) + '"' + (u === p.unit ? ' selected' : '') + '>' +
              esc(u) + '</option>').join('') +
          '</select>' +
          // Кратность — рядом с объёмом, потому что она умножает объём.
          // Без неё двух- и четырёхкратные чистки считались за один проход.
          '<input class="rp-dv-field rp-dv-field--clean" type="number" step="1" min="1" ' +
            'data-dv-field="clean_count" ' +
            'value="' + (p.clean_count != null ? esc(String(p.clean_count)) : '') + '" ' +
            'placeholder="1" title="Число чисток за год (кратность)" aria-label="Число чисток"/>' +
        '</div>' +
        '<div class="rp-dv-row__foul">' +
          '<select class="rp-dv-field rp-dv-field--foul" data-dv-field="fouling" aria-label="Отложения">' +
            '<option value="">—</option>' +
            '<option value="light"' + (p.fouling === 'light' ? ' selected' : '') + '>лёгкие</option>' +
            '<option value="medium"' + (p.fouling === 'medium' ? ' selected' : '') + '>средние</option>' +
            '<option value="heavy"' + (p.fouling === 'heavy' ? ' selected' : '') + '>тяжёлые</option>' +
          '</select>' +
        '</div>' +
        '<div class="rp-dv-row__warranty">' +
          '<select class="rp-dv-field rp-dv-field--warranty" data-dv-field="is_warranty" ' +
            'aria-label="Гарант или не гарант" title="Пометка: гарантийная работа или нет. На цену не влияет.">' +
            '<option value="">—</option>' +
            '<option value="true"' + (p.is_warranty === true ? ' selected' : '') + '>гарант</option>' +
            '<option value="false"' + (p.is_warranty === false ? ' selected' : '') + '>не гарант</option>' +
          '</select>' +
        '</div>' +
        '<div class="rp-dv-row__period">' +
          '<input class="rp-dv-field rp-dv-field--period" data-dv-field="period" ' +
            'value="' + esc(p.period || '') + '" placeholder="когда" ' +
            'title="Период работ. Одна работа в разные месяцы — разные строки и заезды" ' +
            'aria-label="Период работ"/>' +
        '</div>' +
        // План и источник — узкими колонками: их читают, но не правят.
        '<div class="rp-dv-row__plan">' +
          (hasPlan && (c.people != null || c.days != null)
            ? '<span title="Люди по плану">' + (c.people != null ? esc(String(c.people)) : '—') + ' чел</span>' +
              '<span title="Сутки по плану">' + (c.days != null ? esc(String(c.days)) : '—') + ' сут</span>'
            : (src ? '<span class="rp-dv-source' + srcCls + '" title="' + esc(c.explain || '') + '">' +
              esc(src) + '</span>' : '')) +
        '</div>' +
        '<button type="button" class="rp-dv-row__del" data-act="dv-del" data-dv-idx="' + idx + '" ' +
          'title="Удалить строку" aria-label="Удалить строку">' +
          '<svg width="13" height="13" viewBox="0 0 14 14" aria-hidden="true">' +
            '<path d="M2 2l10 10M12 2L2 12" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>' +
          '</svg></button>' +
        // Откуда объём и чем работаем — второй строкой, только когда есть что
        // сказать. В карточках это занимало 4 строки на позицию.
        ((p.volume_source && p.volume_source !== 'none') || p.tech_equip || c.source_ref
          || p.is_warranty === true || p.is_warranty === false
          ? '<div class="rp-dv-row__src">' +
            (p.is_warranty === true
              ? '<span class="rp-dv-warranty-badge is-yes">Гарант</span> '
              : (p.is_warranty === false
                ? '<span class="rp-dv-warranty-badge is-no">Не гарант</span> ' : '')) +
            (p.volume_source && p.volume_source !== 'none'
              ? '<span class="rp-dv-volsrc-badge' + (volSrcCls[p.volume_source] || '') + '">' +
                esc(volSrcMap[p.volume_source] || p.volume_source) + '</span> ' : '') +
            (p.volume_proof ? '<span>' + esc(p.volume_proof) + '</span> ' : '') +
            (p.tech_equip ? '<span class="rp-dv-row__tech">' + esc(p.tech_equip) + '</span>' : '') +
            (c.source_ref ? '<span class="rp-dv-row__ref">' + esc(c.source_ref) + '</span>' : '') +
            '</div>'
          : '') +
        '</div>';
    });

    return '<div class="rp-calc-panel' + active + '" data-panel="dv">' +
      '<div class="rp-calc-card">' +
      '<div class="rp-calc-card__head">Объёмы работ · <span data-dv-count>' + positions.length + '</span> позиц.' +
        (warrantySummary ? ' · ' + warrantySummary : '') +
        '<button type="button" class="btn mini rp-calc-dv-add" data-act="dv-add">+ Позиция</button>' +
        '<button type="button" class="btn mini rp-calc-dv-plan" data-act="plan-dv">' +
        (hasPlan ? 'Пересчитать план' : 'Рассчитать людей и сроки') + '</button>' +
      '</div>' +
      '<p class="rp-calc-hint">Если Мимир ошибся в объёме, единице или названии — правьте прямо здесь, ' +
        'изменения сохранятся. Лишнюю позицию можно удалить, недостающую — добавить.</p>' +
      (hasPlan
        ? '<div class="rp-calc-dv-summary">' +
            (plan.crews ? '<span>Бригад: <b>' + esc(String(plan.crews)) + '</b>'
              // `|| 5` подставлял выдуманную бригаду, когда плана состава нет:
              // на карточке с 3 или 12 людьми стояло «5 чел». Прочерк честнее.
              + (plan.crew_size != null ? ' × ' + esc(String(plan.crew_size)) + ' чел' : '')
              + '</span>' : '') +
            (Number(plan.work_days) > 0
              ? '<span title="Трудосутки всего объёма при текущем числе бригад — знаменатель ФОТ и проживания">'
                + 'Трудосуток: <b>' + esc(String(plan.work_days)) + '</b>'
                + (plan.trip_count > 1 && plan.work_days_per_trip != null
                  ? ' <i class="rp-plan-fit">≈' + esc(String(plan.work_days_per_trip))
                    + ' на заезд, выездов ' + esc(String(plan.trip_count)) + '</i>'
                  : '')
                + '</span>'
              : '') +
            (plan.window_days
              ? '<span>Срок заказчика: <b>' + esc(String(plan.window_days)) + ' сут</b>' +
                (plan.fits_window === true
                  ? ' <i class="rp-plan-fit is-ok">укладываемся</i>'
                  : ' <i class="rp-plan-fit is-bad">не укладываемся</i>') + '</span>'
              : '') +
            (Array.isArray(plan.visit_window_check) && plan.visit_window_check.some((w) => w && w.checked && w.ok === false)
              ? '<span class="rp-plan-fit is-bad">Не влезает в окно: ' +
                esc(plan.visit_window_check.filter((w) => w && w.checked && w.ok === false)
                  .map((w) => w.label || 'заезд').join(', ')) + '</span>'
              : '') +
            (plan.people_total ? '<span>Людей на объекте: <b>' + esc(String(plan.people_total)) + '</b></span>' : '') +
            (plan.total_crew_days ? '<span title="Сколько смен отработает вся бригада за весь объём">Всего смен бригады: <b>' + esc(String(plan.total_crew_days)) + '</b></span>' : '') +
            (Array.isArray(plan.crew) && plan.crew.length
              ? '<span>Состав: ' + plan.crew.map((c) => esc(c.role || c.role_code) + ' ' + esc(String(c.count))).join(' · ') + '</span>'
              : '') +
          '</div>' +
          (Array.isArray(plan.warnings) && plan.warnings.length
            ? '<ul class="rp-calc-dv-warn">' +
              plan.warnings.map((w) => '<li>' + esc(w) + '</li>').join('') + '</ul>'
            : '')
        : '<p class="rp-calc-dv-empty">План ещё не считан. Нажмите «Рассчитать людей и сроки» — ' +
          'Мимир подберёт бригаду и срок по каждой позиции и покажет, откуда взял цифру.</p>') +
      // Таблица: шапка колонок + строки. Ширины заданы сеткой в CSS, чтобы
      // шапка и строки совпадали без <table> с его «системными» контролами.
      '<div class="rp-dv-table">' +
        '<div class="rp-dv-head" aria-hidden="true">' +
          '<span></span>' +
          '<span>Наименование · метод</span>' +
          '<span>Объём · ед. · чист.</span>' +
          '<span>Отложения</span>' +
          '<span title="Пометка. На цену не влияет.">Гарант</span>' +
          '<span>Период</span>' +
          '<span>' + (hasPlan ? 'Люди · сутки' : 'Источник') + '</span>' +
          '<span></span>' +
        '</div>' +
        '<div class="rp-dv-list">' + rows + '</div>' +
      '</div>' +
      (shown < positions.length
        ? '<div class="rp-dv-more">' +
          '<button type="button" class="rp-dv-more__btn" data-act="dv-more">' +
            'Показать ещё ' + Math.min(PAGE, positions.length - shown) + ' из ' +
            (positions.length - shown) + ' оставшихся</button>' +
          '<span class="rp-dv-more__hint">показано ' + shown + ' из ' + positions.length + '</span>' +
          '</div>'
        : '') +
      '<p class="rp-calc-hint">Источник <b>«справочник»</b> — из наших норм (код показан рядом, ' +
        'это официальная цифра). <b>«оценка»</b> — Мимир прикинул сам, цифра уйдёт в калибровку ' +
        'после сохранения.</p>' +
      '</div></div>';
  }

  /** Список файлов, добавленных РП: имя, размер, статус OCR, удаление. */
  function extraFilesHtml(state) {
    const list = Array.isArray(state.extraFiles) ? state.extraFiles : [];
    if (!list.length) {
      return '<p class="muted" style="font-size:12px">Файлы не добавлены. Если ТЗ неполное — приложите его сюда.</p>';
    }
    return list.map(function (f, i) {
      const status = f.status === 'uploading' ? 'загрузка…'
        : f.status === 'error' ? 'ошибка'
          : (f.ocrChars ? 'распознано ' + Math.round(f.ocrChars / 1000) + ' тыс. симв.'
            : 'без текста');
      const cls = f.status === 'error' ? ' is-err' : (f.status === 'uploading' ? ' is-busy' : '');
      return '<div class="rp-calc-extra-file' + cls + '">' +
        '<span class="rp-calc-extra-file__name">📎 ' + esc(f.name || 'file') + '</span>' +
        '<span class="rp-calc-extra-file__meta">' + esc(status) + '</span>' +
        '<button type="button" class="btn mini ghost" data-rp-extra-del="' + i + '" title="Убрать">✕</button>' +
        '</div>';
    }).join('');
  }

  function renderInputs(state) {    const est = state.estimate || {};
    const meta = est.meta || {};
    const p = est.params || {};
    const sm = S();
    const labels = (sm && sm.PARAM_LABELS) || [];
    // Категория объекта: из rate-basis (живой ответ) или из параметров сметы.
    // Объявляем здесь, на уровне функции, — нужно и в шапке параметров.
    // `state.rateBasis` приходит асинхронно ПОСЛЕ первого рендера, поэтому
    // опираемся сначала на p.site_category (он уже в смете), иначе подпись
    // не появится никогда.
    const CAT_RU = {
      ground: 'Земля, обычные условия',
      ground_hard: 'Земля, тяжёлые условия',
      mlsp: 'МЛСП — морская платформа',
      warehouse: 'Склад / цех'
    };
    const catCode = (state.rateBasis && state.rateBasis.category) || p.site_category || '';
    const catLabel = catCode ? (CAT_RU[catCode] || catCode) : '';
    const active = state.tab === 'inputs' ? ' is-active' : '';
    const rj = parseReportJson(state.review && state.review.report_json);
    const summary = state.brief && state.brief.summary != null ? state.brief.summary : (rj.summary || '');
    const rpComment = state.brief && state.brief.rp_comment != null ? state.brief.rp_comment : (rj.recommendation || rj.rp_comment || '');
    const directorAction = state.brief && state.brief.director_action != null
      ? state.brief.director_action
      : (rj.director_action || DEFAULT_DIRECTOR_ACTION);

    let paramRows = labels.map(function (metaRow) {
      let val = p[metaRow.key];
      let show = val;
      let step = 'any';
      let unit = metaRow.unit || '';
      if (PCT_KEYS[metaRow.key]) {
        show = Math.round(Number(val) * 10000) / 100;
        step = '0.1';
        unit = '%';
      }
      // ── Обоснование ставки (22.11.2026) ────────────────────────────────
      // Раньше ставка приходила из дефолта в коде (5500) без объяснений:
      // РП не понимал, откуда цифра и почему она одна на все объекты.
      // Теперь у ставок рабочего/мастера подписано, из какой категории
      // тарифной сетки они взяты.
      let rateNote = esc(metaRow.note || '');
      if (RATE_KEYS[metaRow.key]) {
        // Источник ставки кладём в параметры сметы при загрузке rate-basis:
        // state.rateBasis живёт только в памяти и теряется при перерисовке.
        const lbl = p.rate_source_label
          || (state.rateBasis && state.rateBasis.category
            ? (state.rateBasis.category_label || state.rateBasis.category) + ' · '
              + (state.rateBasis.source === 'field_tariff_grid' ? 'тарифная сетка' : 'дефолт')
            : '');
        if (lbl) rateNote = esc(lbl);
      }
      // Категория объекта отдельной строкой над параметрами: в PARAM_LABELS её
      // нет, а РП должен видеть, из какой категории взята ставка.
      return '<tr><td>' + esc(metaRow.label) + '</td>' +
        '<td><input type="number" step="' + step + '" data-rp-param="' + esc(metaRow.key) + '" value="' + esc(show) + '"/></td>' +
        '<td class="unit">' + esc(unit) + '</td>' +
        '<td class="note">' + rateNote + '</td></tr>';
    }).join('');

    return '<div class="rp-calc-panel' + active + '" data-panel="inputs">' +
      '<p class="rp-calc-hint">Метаданные, описание для директора и параметры бригады. Параметры пересчитывают смету.</p>' +
      // ── Данные от РП ────────────────────────────────────────────────────────
      // РП может уточнить то, чего нет в документах: свободное описание работ
      // и свои файлы (ТЗ, ведомость, паспорт оборудования). Мимир читает это
      // ПЕРВЫМ, до документов тендера, и расхождения отмечает в рисках.
      // Раньше эти поля жили только в мастере Quick — из карточки просчёта их
      // не было видно (задача Димы 10.11.2026).
      '<div class="rp-calc-card"><div class="rp-calc-card__head">Данные от РП — Мимир читает в первую очередь</div>' +
      '<p class="rp-calc-hint">Если в ТЗ нет объёмов или оно неполное — опишите работу здесь и приложите свои документы. ' +
      'Это дополняет ТЗ, а не заменяет его.</p>' +
      '<div class="rp-calc-field" style="margin-bottom:10px"><label>Дополнительное описание работы</label>' +
      '<textarea class="inp" rows="4" data-rp-extra="manual_tz" maxlength="100000" ' +
      'placeholder="Опишите вкратце, что делаем: аппараты, объёмы, метод, ограничения. AI прочитает это вместе с приложенными документами.">' +
      esc(state.manualTz || '') + '</textarea>' +
      '<div class="rp-calc-hint">До 100 000 символов. Добавляется к ТЗ из документов, приоритет — выше документов.</div></div>' +
      '<div class="rp-calc-card__head" style="border:0;padding-top:0">Свои файлы ТЗ</div>' +
      '<div class="rp-calc-extra-files" data-rp-extra-files>' + extraFilesHtml(state) + '</div>' +
      '<div class="rp-calc-extra-add">' +
      // ВАЖНО: input скрыт атрибутом hidden. Раньше он лежал рядом БЕЗ hidden,
      // и браузер рисовал вторую кнопку «Выбрать файлы · Файл не выбран» —
      // рядом с нашей «Добавить файл(ы)». Две кнопки об одном действии.
      '<button type="button" class="rp-calc-btn-add" data-rp-act="extra-add">' +
        '<svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true" fill="none">' +
          '<path d="M8 3v10M3 8h10" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>' +
        '</svg>' +
        'Добавить файлы</button>' +
      '<span class="rp-calc-extra-add__hint">PDF, DOCX, XLSX, JPG, PNG</span>' +
      '<input type="file" data-rp-extra-input multiple hidden ' +
      'accept=".pdf,.doc,.docx,.xls,.xlsx,.jpg,.jpeg,.png,.webp,.txt,.csv,.zip,.rar,.7z"/>' +
      '</div></div>' +
      '<div class="rp-calc-card"><div class="rp-calc-card__head">Объект и условия</div>' +
      '<div class="rp-calc-grid">' +
      field('customer', 'Заказчик', meta.customer || state.tender.customer_name || '') +
      field('object', 'Объект', meta.object || state.tender.object_name || '') +
      field('work_schedule', 'График / сроки (расшифровка)', meta.work_schedule || '') +
      dateField('work_start_plan', 'Дата начала работ (план)', meta.work_start_plan || '') +
      daysField('work_duration_days', 'Примерный срок работ, суток', meta.work_duration_days) +
      field('terms', 'Условия оплаты', meta.terms || '') +
      '</div>' +
      '<div class="rp-calc-hint" data-rp-dates-hint>' + esc(datesHintText(meta)) + '</div>' +
      '</div>' +
      '<div class="rp-calc-card"><div class="rp-calc-card__head">Для директора</div>' +
      '<div class="rp-calc-field" style="margin-bottom:12px"><label>Описание работ</label>' +
      '<textarea class="inp" rows="3" data-rp-brief="summary" placeholder="Что за работа, объём, особенности…">' +
      esc(summary) + '</textarea></div>' +
      '<div class="rp-calc-field" style="margin-bottom:12px"><label>Комментарий РП</label>' +
      '<textarea class="inp" rows="3" data-rp-brief="rp_comment" placeholder="Риски, допущения, на что обратить внимание…">' +
      esc(rpComment) + '</textarea></div>' +
      '<div class="rp-calc-field"><label>Решение для директора</label>' +
      '<textarea class="inp" rows="2" data-rp-brief="director_action" placeholder="Согласовать цену и подачу — или отклонить с комментарием">' +
      esc(directorAction) + '</textarea></div>' +
      '</div>' +
      '<div class="rp-calc-card"><div class="rp-calc-card__head">Параметры расчёта</div>' +
      (catLabel
        ? '<div class="rp-calc-rate-src">Категория объекта: <b>' + esc(catLabel) + '</b>'
          + (state.rateBasis && state.rateBasis.source === 'field_tariff_grid'
            ? ' · ставки из тарифной сетки' : '') + '</div>'
        : '') +
      '<table class="rp-calc-params"><thead><tr>' +
      '<th>Параметр</th><th>Значение</th><th>Ед.</th><th>Примечание</th>' +
      '</tr></thead><tbody>' + (paramRows || '<tr><td colspan="4" class="muted">AsgardSmeta не загружен</td></tr>') +
      '</tbody></table></div>' + renderVisitsCard(state) + '</div>';
  }

  /**
   * Разбивка по заездам в просчёте.
   *
   * Дорога, проживание, пайковые и мобилизация умножаются на число выездов.
   * РП должен видеть, из чего сложилось это число: график пришёл из анализа,
   * и здесь его можно проверить и поправить (trip_count в параметрах).
   * Если режим не подтверждён на анализе — честно предупреждаем.
   */
  function renderVisitsCard(state) {
    const est = state.estimate || {};
    const params = est.params || {};
    const rj = parseReportJson(state.review && state.review.report_json);
    const vp = rj.visit_plan || null;
    const trips = Number(params.trip_count) || (vp && Number(vp.trip_count)) || 0;

    // Разбивка заездов лежит в смете (report_json.asgard_smeta.schedule.trips),
    // иначе — в visit_plan анализа.
    const rjSmeta = (rj && rj.asgard_smeta) || null;
    const schedule = (rjSmeta && rjSmeta.schedule)
      || (est && est.schedule)
      || {};
    const list = (Array.isArray(schedule.trips) && schedule.trips.length
      ? schedule.trips
      : (vp && Array.isArray(vp.visits) ? vp.visits : []));

    const unconfirmed = !!(params.visit_mode_unconfirmed
      || (vp && vp.unconfirmed));

    if (!trips && !list.length && !unconfirmed) return '';

    let rows = '';
    if (list.length) {
      // Календарные дни из периода: visit_plan часто несёт только
      // period_start/end без work_days — иначе колонка «Дней работ» всегда «—»
      // даже после того, как РП вписал даты на анализе (#2215).
      const dayCount = function (a, b) {
        const s = String(a || '').slice(0, 10);
        const e = String(b || '').slice(0, 10) || s;
        if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || !/^\d{4}-\d{2}-\d{2}$/.test(e)) return null;
        const t1 = Date.parse(s + 'T00:00:00Z');
        const t2 = Date.parse(e + 'T00:00:00Z');
        if (!isFinite(t1) || !isFinite(t2) || t2 < t1) return null;
        return Math.round((t2 - t1) / 86400000) + 1;
      };
      rows = list.map(function (t, i) {
        const label = t.label || ('Заезд ' + (i + 1));
        const from = t.from || t.period_start;
        const to = t.to || t.period_end;
        const dates = [from, to].filter(Boolean).join(' — ') || 'даты не указаны';
        const days = t.days != null ? t.days
          : (t.work_days != null ? t.work_days : dayCount(from, to));
        return '<tr><td>' + (i + 1) + '</td><td>' + esc(label) + '</td>' +
          '<td>' + esc(dates) + '</td>' +
          '<td>' + esc(days != null ? days : '—') + '</td></tr>';
      }).join('');
    }

    return '<div class="rp-calc-card rp-calc-visits">' +
      '<div class="rp-calc-card__head">Заезды на объект' +
        '<span class="rp-calc-visits__count">' + (trips || 1) + ' выезд(ов)</span>' +
      '</div>' +
      (unconfirmed
        ? '<div class="rp-calc-visits__warn">Режим заездов не подтверждён на анализе. ' +
          'Дорога, проживание и пайковые посчитаны по ' + (trips || 1) +
          ' выезд(ам). Проверьте число выездов в параметрах расчёта.</div>'
        : '') +
      // ── Правка числа выездов ПРЯМО ЗДЕСЬ ────────────────────────────────
      // Раньше карточка была только для чтения, а менять число выездов
      // можно было лишь на другой вкладке — РП видел «5 выездов», не
      // понимая, где это исправить. Теперь правка на месте: она пишет в
      // params.trip_count, а смета пересчитывает дорогу, проживание,
      // пайковые и мобилизацию по новому числу.
      (state.readOnly ? '' :
        '<div class="rp-calc-visits__edit">' +
          '<label for="rpCalcTrips">Число выездов бригады</label>' +
          '<input class="inp" type="number" min="1" max="60" step="1" id="rpCalcTrips"' +
            ' data-rp-trips="1" value="' + esc(String(trips || 1)) + '">' +
          '<span class="rp-calc-visits__hint">Дорога, проживание, пайковые и мобилизация ' +
            'умножаются на это число</span>' +
        '</div>') +
      (rows
        ? '<table class="rp-calc-visits__table"><thead><tr>' +
          '<th>#</th><th>Заезд</th><th>Период</th><th>Дней работ</th>' +
          '</tr></thead><tbody>' + rows + '</tbody></table>'
        : '') +
      '</div>';
  }

  function field(key, label, value) {
    return '<div class="rp-calc-field"><label>' + esc(label) + '</label>' +
      '<input class="inp" data-rp-meta="' + esc(key) + '" value="' + esc(value) + '"/></div>';
  }

  function dateField(key, label, value) {
    return '<div class="rp-calc-field"><label>' + esc(label) + '</label>' +
      '<input class="inp" type="date" data-rp-meta="' + esc(key) + '" value="' + esc(value || '') + '"/></div>';
  }

  function daysField(key, label, value) {
    return '<div class="rp-calc-field"><label>' + esc(label) + '</label>' +
      '<input class="inp" type="number" min="0" step="1" data-rp-meta="' + esc(key) + '" value="' +
      esc(value != null && value !== '' ? value : '') + '" placeholder="например 14"/></div>';
  }

  function fmtDateRu(iso) {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ''));
    return m ? (m[3] + '.' + m[2] + '.' + m[1]) : '';
  }

  /** Подсказка о датах работ для вкладки «Вводные» и шапки сметы. */
  function datesHintText(meta) {
    const start = fmtDateRu(meta && meta.work_start_plan);
    const days = meta && meta.work_duration_days ? Number(meta.work_duration_days) : null;
    const end = fmtDateRu(meta && meta.work_end_plan_calc);
    if (start && days && end) return 'Окончание (расчётно): ' + end + ' — ' + days + ' сут с ' + start + '.';
    if (start || days) return 'Укажите и дату начала, и срок — окончание посчитается автоматически.';
    return 'Необязательно: дата начала и примерный срок попадут в смету, письмо директору и Excel.';
  }

  function renderSmeta(state) {
    const est = state.estimate || {};
    const rows = est.rows || [];
    const totals = est.totals || {};
    const params = est.params || {};
    const meta = est.meta || {};
    const active = state.tab === 'smeta' ? ' is-active' : '';
    const ready = !!state.demo || !!state.smetaReady;
    const money = ready ? fmtMoney : function () { return '—'; };
    // Колонка «Доля, %» нужна, если в смете есть блок закупки оборудования (G).
    const withShare = rows.some(function (r) { return r.kind === 'line' && r.section === 'G'; });
    const COLS = withShare ? 7 : 6;
    // ── «+ строка» во ВСЕХ денежных разделах (27.11.2026) ──────────────────
    // Было только F/G/H, и РП не мог дописать мобилизацию в D, реагент в E
    // или проживание в C — приходилось просить программиста. Кнопка одна
    // и та же; раздел влияет только на дефолтные kind/unit.
    const ADD_SECTIONS = { A: true, B: true, C: true, D: true, E: true, F: true, G: true, H: true };
    let pendingSec = '';
    let secOpen = false;
    let curSec = null;
    let curSecKind = null;
    const addRowDone = {}; // раздел → кнопка «+ строка» уже показана (ровно одна на блок)
    const parts = [];

    function addRowBtn(sec) {
      if (!sec || !ADD_SECTIONS[sec] || addRowDone[sec]) return;
      addRowDone[sec] = true;
      const label = sec === 'F' ? '+ позиция перечня' : '+ строка';
      parts.push('<tr class="rp-calc-addrow"><td colspan="' + COLS + '">' +
        '<button type="button" class="btn mini ghost" data-add-row="' + esc(sec) + '">' + esc(label) + '</button>' +
        (sec === 'G' ? '<span class="muted" style="margin-left:10px;font-size:11px">доля — сколько % цены закупки входит в себестоимость (наценка не начисляется)</span>' : '') +
        '</td></tr>');
    }

    function flushAddRow() {
      if (secOpen) addRowBtn(curSec);
    }

    rows.forEach(function (r) {
      if (r.kind === 'section') {
        flushAddRow();
        pendingSec = '<tr class="rp-calc-sec"><td colspan="' + COLS + '">' + esc(r.name || '') + '</td></tr>';
        secOpen = false;
        curSec = r.section || null;
        curSecKind = null;
        return;
      }
      if (r.kind === 'info') {
        // Блок F: перечень оборудования — справочно, в суммы не входит.
        if (pendingSec) { parts.push(pendingSec); pendingSec = ''; }
        secOpen = true;
        curSecKind = 'info';
        const infoSum = Number(r.sum) > 0 ? fmtMoney(r.sum) + ' спр.' : 'справочно';
        parts.push('<tr class="rp-calc-line is-info" data-row-id="' + esc(r.id) + '">' +
          '<td>' + esc(r.code || '') + '</td>' +
          '<td><input class="rp-calc-cell-name" data-fld="name" value="' + esc(r.name || '') +
          '" placeholder="Что за техника / оборудование"/></td>' +
          '<td class="rp-calc-unit-cell">' + unitSelectHtml(r.unit) + '</td>' +
          '<td class="num"><input class="rp-calc-cell" type="number" step="1" data-fld="qty" ' +
          'value="' + esc(r.qty != null ? r.qty : '') + '" placeholder="кол-во"/></td>' +
          '<td class="num"><input class="rp-calc-cell" type="number" step="1" data-fld="price" ' +
          'value="' + esc(r.price != null ? r.price : '') + '" placeholder="₽ за ед." title="Справочная цена, в расходы не входит"/></td>' +
          (withShare ? '<td class="num"></td>' : '') +
          '<td class="num muted" data-fld="sum" title="Справочно: в себестоимость не входит">' + esc(infoSum) + '</td></tr>');
        return;
      }
      if (r.kind === 'line') {
        // Письмо: скрываем sum≤0. В модалке скрываем только пустые (qty=0 и sum=0),
        // чтобы РП мог ввести цену по строкам с дефолтным qty (оборудование и т.п.).
        if (!(Number(r.sum) > 0) && !(Number(r.qty) > 0) && !r.override) return;
        if (pendingSec) { parts.push(pendingSec); pendingSec = ''; }
        secOpen = true;
        curSecKind = 'line';
        const share = r.sharePct != null && r.sharePct !== '' ? Number(r.sharePct) : 1;
        const isG = r.section === 'G';
        const full = Number(r.qty) * Number(r.price);
        const sumTitle = share < 1
          ? 'Из ' + fmtMoney(full) + ' в себестоимость входит ' + (Math.round(share * 1000) / 10) + '%'
          : 'Сумма строки';
        parts.push('<tr class="rp-calc-line' + (r.override ? ' is-override' : '') + '" data-row-id="' + esc(r.id) + '">' +
          '<td>' + esc(r.code || '') + '</td>' +
          '<td><input class="rp-calc-cell-name" data-fld="name" value="' + esc(r.name || '') +
          '" placeholder="Название статьи" title="Статья сметы"/></td>' +
          '<td class="rp-calc-unit-cell">' + unitSelectHtml(r.unit) + '</td>' +
          '<td class="num"><input class="rp-calc-cell" type="number" step="0.01" data-fld="qty" ' +
          'value="' + esc(r.qty != null ? r.qty : 0) + '" placeholder="кол-во" title="Количество в выбранных единицах"/></td>' +
          '<td class="num"><input class="rp-calc-cell" type="number" step="1" data-fld="price" ' +
          'value="' + esc(r.price != null ? r.price : 0) + '" placeholder="₽ за ед." title="Цена за единицу, ₽"/></td>' +
          (withShare ? '<td class="num">' + (isG
            ? '<input class="rp-calc-cell" type="number" min="0" max="100" step="1" data-fld="sharePct" value="' +
              esc(Math.round(share * 10000) / 100) + '" title="Сколько % цены закупки входит в себестоимость"/>'
            : '') + '</td>' : '') +
          '<td class="num" data-fld="sum" title="' + esc(sumTitle) + '">' + esc(fmtMoney(r.sum)) + '</td></tr>');
        return;
      }
      if (r.kind === 'subtotal' && !secOpen) return;
      if (ADD_SECTIONS[curSec]) addRowBtn(curSec);
      pendingSec = '';
      const strong = r.sumExpr === 'cost' || r.sumExpr === 'price_with_vat' || r.sumExpr === 'price_no_vat' || r.sumExpr === 'net_profit';
      const cls = r.kind === 'rollup' ? 'rp-calc-rollup' : 'rp-calc-subtotal';
      const label = r.kind === 'rollup' ? rollupDisplayName(r, params) : (r.name || '');
      parts.push('<tr class="' + cls + (strong ? ' is-strong' : '') + '"' +
        (r.sumExpr ? ' data-sum-expr="' + esc(r.sumExpr) + '"' : '') + '>' +
        '<td colspan="' + (COLS - 1) + '" class="num">' + esc(label) + '</td>' +
        '<td class="num">' + esc(fmtMoney(r.sum)) + '</td></tr>');
    });
    flushAddRow();
    const body = parts.join('');
    const taxPct = pctLabel(params.fot_tax != null ? params.fot_tax : 0.55);
    const equipKpi = Number(totals.equipment) > 0
      ? '<div class="kpi"><span>Оборудование в с/с</span><b>' + esc(money(totals.equipment)) + '</b></div>'
      : '';

    // Смета не рассчитана: не показываем таблицу со скелетом и выдуманные итоги.
    if (!ready) {
      return '<div class="rp-calc-panel' + active + '" data-panel="smeta">' +
        '<div class="rp-calc-smeta-empty"><p class="muted">Смета не рассчитана. ' +
        'Возьмите расчёт из анализа или начните считать — баннер сверху.</p></div></div>';
    }

    return '<div class="rp-calc-panel' + active + '" data-panel="smeta">' +
      '<p class="rp-calc-hint">Строки с нулевой суммой скрыты. Ед. — выпадающий список. ' +
      'Кол-во, цена и доля: правка фиксирует override. Налог на ФОТ сейчас <b>' + esc(taxPct) + '%</b> (параметры на вкладке «Вводные»).</p>' +
      '<div class="rp-calc-smeta-dates">' +
      '<span>Начало работ (план): <b>' + esc(meta.work_start_plan ? fmtDateRu(meta.work_start_plan) : '—') + '</b></span>' +
      '<span>Примерный срок: <b>' + esc(meta.work_duration_days ? meta.work_duration_days + ' сут' : '—') + '</b></span>' +
      '<span>Окончание (план): <b>' + esc(meta.work_end_plan_calc ? fmtDateRu(meta.work_end_plan_calc) : '—') + '</b></span>' +
      '</div>' +
      '<div class="rp-calc-smeta-wrap"><table class="rp-calc-smeta">' +
      '<thead><tr><th>Код</th><th>Статья</th><th>Ед.</th><th class="num">Кол-во</th><th class="num">Цена</th>' +
      (withShare ? '<th class="num">Доля, %</th>' : '') +
      '<th class="num">Сумма</th></tr></thead>' +
      '<tbody>' + (body || '<tr><td colspan="' + COLS + '" style="padding:16px;text-align:center;color:var(--muted)">Нет строк</td></tr>') +
      '</tbody></table>' +
      '<div class="rp-calc-smeta-totals">' +
      '<div class="kpi"><span>Себестоимость</span><b>' + esc(money(totals.cost)) + '</b></div>' +
      equipKpi +
      '<div class="kpi"><span>Без НДС</span><b>' + esc(money(totals.price_no_vat)) + '</b></div>' +
      '<div class="kpi is-gold"><span>С НДС</span><b>' + esc(money(totals.price_with_vat)) + '</b></div>' +
      '<div class="kpi is-profit"><span>Маржа</span><b>' + esc(money(totals.margin_rub)) + '</b></div>' +
      '<div class="kpi"><span>Налог на прибыль' +
        (totals.income_tax_pct != null ? ' (' + esc(pctLabel(totals.income_tax_pct / 100)) + '%)' : '') +
        '</span><b>' + esc(money(totals.income_tax_amount)) + '</b></div>' +
      '<div class="kpi is-profit"><span>Чистая прибыль</span><b>' + esc(money(totals.net_profit)) + '</b></div>' +
      (totals.profit_per_person_shift != null
        ? '<div class="kpi is-profit"><span>Прибыль / чел·смен' +
          (Number(totals.person_shifts) > 0 ? ' (' + esc(String(totals.person_shifts)) + ')' : '') +
          '</span><b>' + esc(money(totals.profit_per_person_shift)) + '</b></div>'
        : '') +
      '</div></div></div>';
  }

  function renderFiles(state) {
    const active = state.tab === 'files' ? ' is-active' : '';
    const files = state.files || {};
    const readOnly = !!state.readOnly;
    const kinds = [
      { id: 'estimate', title: 'Смета', hint: 'XLSX / PDF' },
      { id: 'tkp', title: 'ТКП', hint: 'PDF / DOCX' },
      { id: 'report', title: 'Отчёт РП', hint: 'DOCX / PDF' }
    ];
    const drops = kinds.map(function (k) {
      const f = files[k.id];
      const name = f && (f.name || f.original_name || f.file_name);
      const links = name ? fileLinksHtml(f) : '';
      return '<div class="rp-calc-drop' + (name ? ' has-file' : '') + '" data-drop="' + k.id + '" tabindex="0">' +
        '<strong>' + esc(k.title) + '</strong>' +
        '<div class="hint">' + (name ? 'Заменено — перетащите новый файл' : 'Перетащите файл или кликните · ' + k.hint) + '</div>' +
        (name ? '<div class="fname">📎 ' + esc(name) + links + '</div>' : '') +
        '<input type="file" hidden data-file-input="' + k.id + '" accept=".pdf,.doc,.docx,.xls,.xlsx,.png,.jpg,.jpeg"/>' +
        '</div>';
    }).join('');

    // Документы тендера (ТЗ, чертежи, паспорта): приходят из GET /:id/rp-review → tender_files.
    // Раньше их в просчёте не было вообще — РП не мог открыть или скачать (D-187).
    const tenderFiles = Array.isArray(state.tenderFiles) ? state.tenderFiles : [];
    let tenderList = '';
    if (tenderFiles.length) {
      tenderList = '<div class="rp-calc-file-sec"><h4>Документы тендера</h4><ul class="rp-calc-file-list">' +
        tenderFiles.map(function (f) {
          const name = f.original_name || f.name || 'файл';
          return '<li data-tender-file="' + esc(name) + '"><span class="tag">' + esc(f.type || 'Документ') + '</span>' +
            '<span style="flex:1">' + esc(name) + '</span>' +
            fileLinksHtml(f) + '</li>';
        }).join('') + '</ul></div>';
    }

    let list = '';
    if (state.demo && Array.isArray(files.mockList) && files.mockList.length) {
      list = '<ul class="rp-calc-file-list">' + files.mockList.map(function (f) {
        return '<li><span class="tag">' + esc(f.kind) + '</span><span style="flex:1">' + esc(f.name) +
          '</span><span class="muted">' + esc(f.size || '') + '</span></li>';
      }).join('') + '</ul>';
    }

    return '<div class="rp-calc-panel' + active + '" data-panel="files">' +
      '<p class="rp-calc-hint">Вложения к просчёту. В демо загрузка опциональна — показан пример комплекта файлов.</p>' +
      '<div class="rp-calc-drops">' + drops + '</div>' + list + tenderList + '</div>';
  }

  /** Ссылки «Просмотр» и «Скачать» для документа (D-187). */
  function fileLinksHtml(f) {
    if (!f) return '';
    // Бэкенд отдаёт download_url / id / original_name, но НЕ filename.
    // Раньше просмотр строился только по f.filename — его никогда нет,
    // поэтому кнопка «Просмотр» не появлялась ни у одного файла.
    const base = f.download_url || f.file_url || '';
    const token = localStorage.getItem('asgard_token') || '';
    const withTok = (u) => (u && token ? u + (u.indexOf('?') >= 0 ? '&' : '?') + 'token=' + encodeURIComponent(token) : u);

    const url = withTok(base);
    if (!url) return '';
    const name = f.original_name || f.name || f.filename || '';
    const parts = [];

    // Просмотр: /api/files/preview/:filename (files.js:313) — inline.
    // filename теперь приходит с бэкенда (добавлен в SELECT в pm-duty.js).
    const previewUrl = f.filename
      ? withTok('/api/files/preview/' + encodeURIComponent(f.filename))
      : '';
    if (previewUrl) {
      parts.push('<a class="rp-calc-file-link" href="' + esc(previewUrl) + '" target="_blank" rel="noopener" ' +
        'title="Открыть в новой вкладке">Просмотр</a>');
    }
    parts.push('<a class="rp-calc-file-link" href="' + esc(url) + '" download="' + esc(name) + '" title="Скачать">Скачать</a>');
    return '<span class="rp-calc-file-links">' + parts.join('') + '</span>';
  }

  /**
   * Вкладка «Мимир» — открыть полноэкранный чат по этому тендеру.
   * Панель внутри вкладки не нужна: чат занимает весь экран, иначе в него
   * неудобно писать (требование РП 17.11.2026).
   */
  function bindMimirOpen(root) {
    const btn = root.querySelector('[data-rp-mimir-open]');
    if (!btn) return;
    if (btn.getAttribute('data-bound') === '1') return;
    btn.setAttribute('data-bound', '1');
    btn.addEventListener('click', function () {
      const tid = Number(btn.getAttribute('data-rp-mimir-open')) || 0;
      if (!tid) return;
      if (!window.AsgardMimirChat || typeof window.AsgardMimirChat.open !== 'function') {
        if (window.AsgardUI && AsgardUI.toast) AsgardUI.toast('Мимир', 'Чат не загружен — обновите страницу', 'err');
        return;
      }
      window.AsgardMimirChat.open({ tender_id: tid });
    });
  }

  /** Вкладка «Чек-лист» — ответы анализа только для чтения (D-203). */
  function renderChecklist(state) {
    const active = state.tab === 'checklist' ? ' is-active' : '';
    return '<div class="rp-calc-panel' + active + '" data-panel="checklist">' +
      '<p class="rp-calc-hint">Чек-лист звонка клиенту, заполненный при анализе. Только для чтения.</p>' +
      '<div id="rpCalcChecklistHost"><p class="muted">Откройте вкладку — данные загрузятся.</p></div>' +
      '</div>';
  }

  /**
   * Вкладка «Мимир» — вход в полноэкранный чат по этому тендеру.
   *
   * Требование РП (17.11.2026): «открываю просчёт РП, там рядом с анализ,
   * мои просчёт, справочник — вкладка Асгард ГПТ или Мимир. Открываю его и
   * открывается окно как чат с ГПТ на весь экран».
   *
   * Вкладка НЕ встраивает чат внутрь — она открывает полноэкранный оверлей
   * (z-index 20080, выше модалок). Иначе чат оказывается под модалкой и в
   * него нельзя писать — ровно эта ошибка была в прежней боковой панели.
   */
  function renderMimir(state) {
    const active = state.tab === 'mimir' ? ' is-active' : '';
    const t = state.tender || {};
    const tid = Number(t.id) || 0;
    return '<div class="rp-calc-panel' + active + '" data-panel="mimir">' +
      '<div class="rp-calc-card" style="text-align:center;padding:32px 20px">' +
      '<div style="font-size:26px;margin-bottom:8px">ᛗ</div>' +
      '<h3 style="margin:0 0 6px;font-size:15px">Мимир — чат по этому тендеру</h3>' +
      '<p class="rp-calc-hint" style="margin:0 auto 16px;max-width:520px">' +
      'Видит карточку тендера, заказчика и историю с ним, документы, анализ, ' +
      'ведомость объёмов, МТР, план и просчёт. Обсуждает ТОЛЬКО этот тендер. ' +
      'Документы подгружает по запросу — полные тексты в контекст не льются.</p>' +
      '<button type="button" class="btn primary" data-rp-mimir-open="' + tid + '">' +
      'Открыть чат</button>' +
      '</div></div>';
  }

  function renderTender(state) {
    const t = state.tender || {};
    const active = state.tab === 'tender' ? ' is-active' : '';
    function ro(label, value) {
      return '<div class="rp-calc-ro"><div class="lbl">' + esc(label) + '</div><div class="val">' + esc(value || '—') + '</div></div>';
    }
    return '<div class="rp-calc-panel' + active + '" data-panel="tender">' +
      '<p class="rp-calc-hint">Карточка тендера только для чтения.</p>' +
      '<div class="rp-calc-card">' +
      ro('Реестр №', t.registry_no || t.id) +
      ro('Заказчик', t.customer_name) +
      ro('Предмет', t.tender_title) +
      ro('НМЦ / цена', t.tender_price != null ? fmtMoney(t.tender_price) : (t.nmck != null ? fmtMoney(t.nmck) : '—')) +
      ro('Срок подачи', fmtDate(t.docs_deadline)) +
      ro('Регион', t.region) +
      ro('Объект', t.object_name) +
      ro('Площадка', t.platform) +
      ro('Статус реестра', t.registry_status) +
      (t.purchase_url
        ? '<div class="rp-calc-ro"><div class="lbl">Ссылка</div><div class="val"><a href="' + esc(t.purchase_url) +
          '" target="_blank" rel="noreferrer">' + esc(t.purchase_url) + '</a></div></div>'
        : '') +
      '</div></div>';
  }

  /* ── session / bind ────────────────────────────────────── */

  function createSession(initial) {
    const state = {
      tender: initial.tender || {},
      review: initial.review || null,
      estimate: ensureEstimate(initial.estimate),
      files: initial.files || { estimate: null, tkp: null, report: null },
      tenderFiles: initial.tenderFiles || [],
      tab: initial.tab || 'inputs',
      demo: !!initial.demo,
      embedded: !!initial.embedded,
      // Читаем из opts: без этого «Только просмотр» и роль не доходили до модалки (D-185).
      readOnly: !!initial.readOnly,
      role: initial.role || '',
      directorThreshold: initial.directorThreshold || DIRECTOR_THRESHOLD_FALLBACK,
      /**
       * Решение РП о согласовании (23.10.2026). По умолчанию — НЕ отправлять:
       * согласование включается только осознанным действием РП (галочкой).
       * До этой правки порог сам навязывал отправку директору, и отказаться было нельзя.
       */
      wantApproval: false,
      // Смета просчёта готова? Пока false — «скелет» с дефолтными параметрами не показываем
      // и не сохраняем: иначе у всех карточек одна и та же сумма (2 818 084,50 ₽).
      // true только если смета пришла из анализа/Мимира или РП явно начал считать вручную.
      smetaReady: !!initial.smetaReady,
      // Техплан (бригада/МТР/сроки). Грузится из отчёта, правится на вкладке
      // «Бригада и МТР», переносится в смету при любом изменении.
      techPlan: initial.techPlan || null,
      stock: [],
      // Смета из снимка анализа — источник кнопки «Взять расчёт из анализа».
      analysisSmeta: initial.analysisSmeta || null,
      // Данные от РП: свободное описание + свои файлы. Уходят в расчёт Мимира
      // с приоритетом выше документов тендера.
      manualTz: initial.manualTz || '',
      extraFiles: [],
      // Черновики привлечённых РП (фаза calc) — хозяин берёт в финал.
      teamDrafts: Array.isArray(initial.teamDrafts) ? initial.teamDrafts : [],
      collaborators: Array.isArray(initial.collaborators) ? initial.collaborators : [],
      saving: false,
      savedAt: null,
      busy: false,
      onRefresh: initial.onRefresh || null,
      root: null,
      hostEl: initial.hostEl || null,
      pms: initial.pms || [],
      normTraceBaseline: initial.normTraceBaseline || null
    };

    function captureNormTraceBaseline() {
      const trace = (state.estimate && state.estimate.meta && state.estimate.meta.norm_trace) || null;
      if (trace) {
        try {
          state.normTraceBaseline = JSON.parse(JSON.stringify(trace));
        } catch (_) {
          state.normTraceBaseline = trace;
        }
      }
    }

    function normCrewChangedVsTrace() {
      const trace = state.estimate && state.estimate.meta && state.estimate.meta.norm_trace;
      const base = state.normTraceBaseline;
      if (!trace || !base) return false;
      const p = state.estimate.params || {};
      const wd = Number(p.work_days);
      const w = Number(p.workers_per_shift);
      const m = Number(p.masters_per_shift);
      if (Number.isFinite(wd) && Number(base.work_days) !== wd) return true;
      const bc = base.crew || {};
      const baseW = Number(bc.workers_per_shift != null ? bc.workers_per_shift : bc.exec);
      const baseM = Number(bc.masters_per_shift != null ? bc.masters_per_shift : bc.master);
      if (Number.isFinite(w) && Number.isFinite(baseW) && w !== baseW) return true;
      if (Number.isFinite(m) && Number.isFinite(baseM) && m !== baseM) return true;
      return false;
    }

    function pushNormFeedbackFromSmeta() {
      if (state.demo || state.readOnly) return Promise.resolve(null);
      if (!normCrewChangedVsTrace()) return Promise.resolve(null);
      const trace = state.estimate.meta.norm_trace;
      const p = state.estimate.params || {};
      const body = {
        rate_code: trace.rate_code,
        rate_id: trace.rate_id,
        category_code: trace.category,
        work_days: Number(p.work_days),
        workers_per_shift: Number(p.workers_per_shift),
        masters_per_shift: Number(p.masters_per_shift),
        inputs: trace.inputs,
        comment: 'Калибровка нормы из правок просчёта РП (mimir_smeta)',
        mode: 'average'
      };
      return fetch('/api/work-norms/rates/from-smeta-edit', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + authToken(),
          'Content-Type': 'application/json',
          Accept: 'application/json'
        },
        body: JSON.stringify(body)
      }).then(function (r) {
        return r.json().then(function (d) {
          if (!r.ok) throw new Error(d.error || 'HTTP ' + r.status);
          return d;
        });
      });
    }

    function applyNormPreview(payload) {
      if (!payload || !payload.results) return;
      state.smetaReady = true;
      state.estimate = ensureEstimate(state.estimate);
      state.estimate.params = state.estimate.params || {};
      if (Number(payload.results.work_days) > 0) {
        state.estimate.params.work_days = Number(payload.results.work_days);
      }
      const crew = payload.crew || {};
      if (Number(crew.exec) > 0) state.estimate.params.workers_per_shift = Number(crew.exec);
      if (Number(crew.master) > 0) state.estimate.params.masters_per_shift = Number(crew.master);
      // Смета считает людей по crew[], а не по params (applyTechPlanRows).
      // Без переноса в crew «Применить норму» не меняло численность бригады —
      // тост говорил «перенесено», а в смете оставались прежние люди.
      if (state.estimate.crew == null || !state.estimate.crew.length) {
        const next = [];
        const m = Number(crew.master) || 0;
        const e = Number(crew.exec) || 0;
        if (m > 0) next.push({ role_code: 'master', role: 'Мастер', count: m });
        if (e > 0) next.push({ role_code: 'worker', role: 'Слесарь', count: e });
        if (next.length) state.estimate.crew = next;
      }
      state.estimate.meta = state.estimate.meta || {};
      state.estimate.meta.norm_trace = {
        rate_code: payload.rate && payload.rate.code,
        rate_id: payload.rate && payload.rate.id,
        work_days: payload.results.work_days,
        crew: {
          master: crew.master,
          exec: crew.exec,
          workers_per_shift: Number(crew.exec) || null,
          masters_per_shift: Number(crew.master) || null
        },
        category: payload.category_code,
        method: payload.method_code,
        inputs: payload.inputs || null,
        preview: {
          work_days: payload.results.work_days,
          person_shifts: payload.results.person_shifts,
          trace: payload.trace
        }
      };
      captureNormTraceBaseline();
      recalc(true);
      scheduleAutosave();
      toast('Нормы', 'Параметры бригады и сроков перенесены в просчёт', 'ok');
    }

    function getRoot() {
      if (state.hostEl && state.hostEl.isConnected) {
        const inner = state.hostEl.querySelector('[data-rp-calc-root]');
        if (inner) return inner;
      }
      if (state.root && state.root.isConnected) return state.root;
      return document.querySelector('[data-rp-calc-root]');
    }

    // D-443: Chromium при innerHTML/replaceChild синхронно шлёт blur на focused
    // input → blur снова зовёт recalc(true) → nested paint → NotFoundError.
    let painting = false;

    function paint(keepFocus) {
      if (painting) return;
      painting = true;
      try {
      let focusParam = null;
      let focusRowId = null;
      let focusFld = null;
      if (keepFocus) {
        const active = document.activeElement;
        if (active && active.getAttribute) {
          focusParam = active.getAttribute('data-rp-param');
          focusFld = active.getAttribute('data-fld');
          const tr = active.closest && active.closest('[data-row-id]');
          focusRowId = tr && tr.getAttribute('data-row-id');
        }
      }
      const html = renderShell(state);
      if (state.embedded && state.hostEl) {
        state.hostEl.innerHTML = html;
        state.root = state.hostEl.querySelector('[data-rp-calc-root]') || state.hostEl.firstElementChild;
      } else if (replaceModal) {
        replaceModal({
          title: 'Просчёт',
          subtitle: state.tender.customer_name || '',
          icon: '🧮',
          html: html,
          wide: true,
          fullscreen: true
        });
        state.root = document.querySelector('[data-rp-calc-root]');
      } else if (state.root) {
        const parent = state.root.parentNode;
        if (parent) {
          const wrap = document.createElement('div');
          wrap.innerHTML = html;
          const next = wrap.firstElementChild;
          parent.replaceChild(next, state.root);
          state.root = next;
        }
      }
      bind();
      if (state.readOnly) {
        // Read-only (D-185): поля отключаем физически. Раньше блокировались только
        // кнопки, а ввод в поля всё равно менял локальную модель — правки «протекали»
        // в просмотр. Ссылки/табы/кнопки остаются живыми.
        const roRoot = getRoot();
        if (roRoot) {
          roRoot.querySelectorAll('input, select, textarea').forEach(function (el) {
            el.disabled = true;
          });
        }
      }
      if (keepFocus) {
        const root = getRoot();
        if (root) {
          setTimeout(function () {
            if (focusParam) {
              const el = root.querySelector('[data-rp-param="' + focusParam + '"]');
              if (el) { el.focus(); if (el.select) el.select(); }
            } else if (focusRowId && focusFld) {
              const el = root.querySelector(
                'tr[data-row-id="' + focusRowId + '"] [data-fld="' + focusFld + '"]'
              );
              if (el) { el.focus(); if (el.select) el.select(); }
            }
          }, 0);
        }
      }
      } finally {
        painting = false;
      }
    }

    function syncMetaFromDom(root) {
      if (!root) return;
      state.estimate.meta = state.estimate.meta || {};
      state.brief = state.brief || {};
      root.querySelectorAll('[data-rp-meta]').forEach(function (inp) {
        state.estimate.meta[inp.getAttribute('data-rp-meta')] = inp.value;
      });
      root.querySelectorAll('[data-rp-brief]').forEach(function (inp) {
        state.brief[inp.getAttribute('data-rp-brief')] = inp.value;
      });
      // ── Число выездов из карточки заездов ────────────────────────────────
      // Правка прямо в карточке: пишем в params.trip_count, и пересчёт
      // умножает дорогу, проживание, пайковые и мобилизацию по новому числу.
      const tripsInp = root.querySelector('[data-rp-trips]');
      if (tripsInp) {
        const n = Number(tripsInp.value);
        if (Number.isFinite(n) && n >= 1) {
          state.estimate.params = state.estimate.params || {};
          state.estimate.params.trip_count = Math.min(60, Math.round(n));
        }
      }
    }

    /** Только пересчёт модели, без перерисовки (для «живого» ввода). */
    function recalcModel() {
      const sm = S();
      // ── Считаем, как только есть данные (21.11.2026) ────────────────────
      // Раньше движок не гонялся без флага `smetaReady`, который ставился
      // ТОЛЬКО кнопкой «Начать расчёт вручную». РП листал вниз, заполнял
      // бригаду и объёмы — а цифры не появлялись, пока он не найдёт кнопку.
      // Это лишний гейт: если анализ закрыт и данные пришли из карточки,
      // считать можно сразу.
      if (!state.demo && !state.smetaReady) {
        if (!hasDataToCount()) return;
        state.smetaReady = true;
        state.manualCalc = true;
      }
      if (sm && sm.recalcAsgardSmeta) {
        state.estimate = sm.recalcAsgardSmeta(state.estimate);
      }
    }

    /**
     * Есть ли из чего считать: позиции и/или бригада из карточки анализа.
     * Пустая форма не должна выдавать дефолтный скелет за результат — это
     * именно то, от чего защищал старый флаг.
     */
    function hasDataToCount() {
      const est = state.estimate || {};
      const crew = Array.isArray(est.crew) ? est.crew : [];
      const dv = Array.isArray(est.dv_positions) ? est.dv_positions : [];
      const plan = state.techPlan || {};
      const planCrew = Array.isArray(plan.crew) ? plan.crew : [];
      const planMtr = Array.isArray(plan.mtr) ? plan.mtr : [];
      return (dv.length > 0 && dv.some((p) => Number(p && p.volume) > 0))
        || crew.some((c) => Number(c && c.count) > 0)
        || planCrew.some((c) => Number(c && c.count) > 0)
        || planMtr.some((m) => String(m && m.name || '').trim());
    }

    function recalc(keepFocus) {
      recalcModel();
      paint(keepFocus);
    }

    /* ── Техплан: бригада и МТР ──────────────────────────────────────────
     * Правки идут в state.techPlan, затем план переносится в смету (crew/mtr),
     * пересчёт строит строки A/F. Без этого ТКП разбивалось бы по старым
     * трём параметрам, а не по реальным ролям. */

    /** Перерисовать только блок техплана (без полного paint — не терять фокус). */
    function repaintTech() {
      const root = getRoot();
      if (!root) return;
      const host = root.querySelector('#rpCalcTechHost');
      const ui = window.AsgardTechPlanUI;
      if (!host || !ui) return;
      host.innerHTML = ui.editorHtml(state.techPlan || {}, {
        readOnly: !!state.readOnly,
        stock: state.stock || []
      });
      bindTech(root);
    }

    function applyTechToEstimate() {
      const sm = S();
      const plan = state.techPlan;
      if (!plan || !sm || !sm.recalcAsgardSmeta) return;
      const est = JSON.parse(JSON.stringify(state.estimate || {}));
      // Переносим техплан в смету: строки A (роли) и F (перечень) строятся из него.
      est.schedule = plan.schedule || est.schedule || {};
      est.crew = Array.isArray(plan.crew) ? plan.crew : (est.crew || []);
      est.mtr = Array.isArray(plan.mtr) ? plan.mtr : (est.mtr || []);
      est.params = est.params || {};
      if (plan.schedule) {
        if (Number(plan.schedule.work_days) > 0) est.params.work_days = Number(plan.schedule.work_days);
        if (Number(plan.schedule.shift_hours) > 0) est.params.shift_hours = Number(plan.schedule.shift_hours);
        // ── Производительные часы смены (дефект 14.11.2026, тендер 2138) ──
        // План считает срок от h_net (12 ч смены минус обед/ПЗР/пересменка =
        // 9.25 ч). Смета брала полные 12 ч, и человеко-часы расходились с
        // планом на 33 %, а с ними ФОТ и цена в ТКП.
        // Передаём h_net и числа из плана, чтобы обе стороны считали по
        // одному нормативу. Если план их не дал — смета выведет сама.
        if (Number(plan.schedule.h_net) > 0) est.params.h_net = Number(plan.schedule.h_net);
        if (Number(plan.schedule.crews) > 0) est.params.crews = Number(plan.schedule.crews);
        if (Number(plan.schedule.headcount_shift) > 0) est.params.headcount_shift = Number(plan.schedule.headcount_shift);
        // '24/7' — валидный режим, но Number('24/7') = NaN, поэтому прежняя
        // проверка `Number(...) > 0` молча выбрасывала его, и смены оставались
        // дефолтными. Понимаем и строку '24/7' (это 2 смены по 12 часов).
        const sm = String(plan.schedule.shift_mode == null ? '' : plan.schedule.shift_mode).trim();
        const modeNum = sm === '24/7' ? 2 : Number(sm);
        if (Number.isFinite(modeNum) && modeNum > 0) est.params.shifts_per_day = modeNum;
        else if (Number(plan.schedule.shifts_per_day) > 0) est.params.shifts_per_day = Number(plan.schedule.shifts_per_day);
        if (Number(plan.schedule.trip_count) > 0) est.params.trip_count = Number(plan.schedule.trip_count);
        if (plan.schedule.start_plan) {
          est.meta = est.meta || {};
          est.meta.work_start_plan = plan.schedule.start_plan;
          if (Number(plan.schedule.work_days) > 0) est.meta.work_duration_days = Number(plan.schedule.work_days);
        }
      }
      state.estimate = sm.recalcAsgardSmeta(est);
    }

    function bindTech(root) {
      const ui = window.AsgardTechPlanUI;
      if (!ui || !root || state.readOnly) return;
      const host = root.querySelector('#rpCalcTechHost');
      if (!host) return;

      const syncPlan = function () {
        state.techPlan = ui.collect(host, state.techPlan || { schedule: {}, crew: [], mtr: [] });
        applyTechToEstimate();
        // ── Цифры на экране обязаны обновиться СРАЗУ (04.12.2026) ────────
        // `applyTechToEstimate` пересчитывает модель, но НЕ трогает DOM:
        // KPI в футере и суммы строк оставались от прежнего состава/МТР.
        // Денис менял цену материала и долю в себестоимости — пересчёт в
        // `state.estimate` был верный, а на экране висели старые суммы.
        // Выглядело как «не сохраняется», хотя сохранялось.
        // `patchTotals` (а не полный `paint`) — чтобы не сбросить курсор
        // в поле, где человек печатает.
        try { patchTotals(document.activeElement); } catch (_) { /* не блокер */ }
        scheduleAutosave();
      };

      // Сроки и числовые поля: живой ввод обновляет модель, перерисовка — на change.
      host.querySelectorAll('[data-tech]').forEach(function (el) {
        el.addEventListener('input', syncPlan);
        el.addEventListener('change', function () { syncPlan(); repaintTech(); });
      });

      host.querySelectorAll('[data-crew]').forEach(function (el) {
        el.addEventListener('input', syncPlan);
        el.addEventListener('change', function () { syncPlan(); repaintTech(); });
      });

      host.querySelectorAll('[data-mtr]').forEach(function (el) {
        el.addEventListener('input', syncPlan);
        el.addEventListener('change', function () { syncPlan(); repaintTech(); });
      });

      host.querySelectorAll('[data-tech-add]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          syncPlan();
          state.techPlan = ui.addRow(state.techPlan, btn.getAttribute('data-tech-add'));
          repaintTech();
        });
      });

      host.querySelectorAll('[data-crew-del]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          syncPlan();
          state.techPlan = ui.removeRow(state.techPlan, 'crew', Number(btn.getAttribute('data-crew-del')));
          applyTechToEstimate();
          repaintTech();
          try { patchTotals(document.activeElement); } catch (_) { /* не блокер */ }
          scheduleAutosave();
        });
      });

      host.querySelectorAll('[data-mtr-del]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          syncPlan();
          state.techPlan = ui.removeRow(state.techPlan, 'mtr', Number(btn.getAttribute('data-mtr-del')));
          applyTechToEstimate();
          repaintTech();
          try { patchTotals(document.activeElement); } catch (_) { /* не блокер */ }
          scheduleAutosave();
        });
      });

      host.querySelectorAll('[data-mtr-take]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          syncPlan();
          state.techPlan = ui.takeFromStock(state.techPlan, Number(btn.getAttribute('data-mtr-take')));
          applyTechToEstimate();
          repaintTech();
          try { patchTotals(document.activeElement); } catch (_) { /* не блокер */ }
          scheduleAutosave();
        });
      });
    }

    /** Склад подсказок. Грузим один раз, повторная отрисовка — по факту загрузки. */
    let stockLoading = false;
    function loadTechStockAndRepaint() {
      const ui = window.AsgardTechPlanUI;
      if (!ui || state.readOnly) return;
      if (Array.isArray(state.stock) && state.stock.length) return;
      if (stockLoading) return;
      stockLoading = true;
      ui.loadStock().then(function (rows) {
        stockLoading = false;
        if (!rows || !rows.length) return;
        state.stock = rows;
        repaintTech();
      }).catch(function () { stockLoading = false; });
    }

    /* ── Debounce + автосейв черновика (D-186) ─────────────────────────
     * РП жаловался, что смета не пересчитывается, пока не нажмёшь «Сохранить
     * черновик». Теперь: ввод → локальный пересчёт мгновенно (он дешёвый),
     * а сохранение на сервер — через 2.5 с тишины, с индикатором в футере. */
    let autosaveTimer = null;
    let autosaveIndicatorTimer = null;

    function autosaveAllowed() {
      if (state.demo || state.readOnly) return false;
      if (!state.tender || !state.tender.id) return false;
      const r = state.review;
      if (!r || r.is_final) return false;
      // ── Привлечённый РП: черновик участника (01.12.2026) ────────────────
      // Раньше автосохранение требовало `is_real_final_owner`, поэтому у
      // привлечённого РП оно не работало вообще: правил — и всё висело в
      // памяти вкладки до ручного «Сохранить черновик». Участник пишет в
      // свой черновик, а цена просчёта у него не финальная, поэтому запрет
      // «без цены не сохраняем» на него не распространяется.
      if (isDraftOnlyState(state)) return true;
      // Смета не рассчитана → сохранять нечего (иначе уйдёт пустышка/дефолтный скелет).
      if (!state.demo && !state.smetaReady) return false;
      // Без посчитанной цены автосейв запрещён: buildPayload отправил бы work_price=null,
      // а пустой work_price в PUT обнуляет цену просчёта (D-176). Ручное сохранение
      // остаётся доступным — там пользователь видит результат нажатия.
      const totals = (state.estimate && state.estimate.totals) || {};
      if (totals.price_no_vat == null) return false;
      // Только РЕАЛЬНЫЙ владелец фазы. is_final_owner бэкенд выставляет и
      // директору/админу (isWide), а на PUT они получают 403 need_override —
      // автосейв молча упирался в 403 раз в 2.5 с, индикатор врал «не сохранено».
      return !!r.is_real_final_owner;
    }

    function paintSaveIndicator(text, kind) {
      const root = getRoot();
      if (!root) return;
      const el = root.querySelector('[data-rp-save-state]');
      if (!el) return;
      el.textContent = text;
      el.className = 'rp-calc-save-state' + (kind ? ' is-' + kind : '');
    }

    function autosaveNow(silent) {
      if (!autosaveAllowed()) return;
      clearTimeout(autosaveTimer);
      if (!silent) paintSaveIndicator('Сохранение…', 'busy');
      save(false, { auto: true });
    }

    /** Срочное сохранение при уходе: keepalive + страховка в localStorage. */
    function autosaveUrgent() {
      if (!autosaveAllowed()) return;
      clearTimeout(autosaveTimer);
      stashCalc();
      save(false, { auto: true, urgent: true });
    }

    function scheduleAutosave() {
      if (!autosaveAllowed()) return;
      clearTimeout(autosaveTimer);
      paintSaveIndicator('Черновик не сохранён…', 'dirty');
      autosaveTimer = setTimeout(function () { autosaveNow(); }, 2500);
    }

    // ── Периодическое автосохранение (01.12.2026) ─────────────────────────
    // `scheduleAutosave` ждёт 2.5 с тишины; при непрерывном вводе (смета,
    // ведомость) таймер перезапускается и до сервера не доходит НИЧЕГО.
    // Требование: черновик сохраняется каждые 30 секунд, пока карточку
    // правят. Сохраняем только при реальных изменениях, иначе каждые 30 с
    // в базу летел бы пустой UPDATE и сбивал `updated_at` коллегам.
    let autosaveInterval = null;
    let lastAutosaveFingerprint = '';

    function calcFingerprint() {
      try {
        return JSON.stringify({
          e: state.estimate || null,
          r: state.reportJson || null,
          d: state.decision || null,
          w: state.workPrice != null ? state.workPrice : null
        });
      } catch (_) { return String(Date.now()); }
    }

    /** Проверка «есть ли что сохранять» без записи в базу. */
    function hasUnsavedCalc() {
      return calcFingerprint() !== lastAutosaveFingerprint;
    }

    function startCalcAutosave() {
      stopCalcAutosave();
      lastAutosaveFingerprint = calcFingerprint();
      autosaveInterval = setInterval(function () {
        if (!autosaveAllowed()) return;
        if (!hasUnsavedCalc()) return;
        autosaveNow(true);
      }, 30000);
    }

    function stopCalcAutosave() {
      if (autosaveInterval) clearInterval(autosaveInterval);
      autosaveInterval = null;
    }

    /** Отметить состояние сохранённым — зовётся ТОЛЬКО после успешного ответа. */
    function markCalcSaved() {
      lastAutosaveFingerprint = calcFingerprint();
    }

    /** Дописать несохранённое при уходе со страницы. */
    function flushCalcSave() {
      if (!autosaveAllowed() || !hasUnsavedCalc()) return;
      clearTimeout(autosaveTimer);
      autosaveUrgent();
    }

    /** Ключ страховки для просчёта (переживает F5 и деплой). */
    function calcStashKey() {
      const uid = state.review && state.review.author_user_id
        ? state.review.author_user_id : 'me';
      return 'rpcalc_unsaved_' + uid + '_' + (state.tender && state.tender.id ? state.tender.id : 0);
    }

    /** Положить несохранённое в localStorage перед уходом. */
    function stashCalc() {
      try {
        localStorage.setItem(calcStashKey(), JSON.stringify({
          at: new Date().toISOString(),
          estimate: state.estimate || null
        }));
      } catch (_) { /* приватный режим/переполнение */ }
    }

    /**
     * Страховку просчёта по ответу НЕ снимаем (01.12.2026).
     * Причина та же, что в карточке анализа: несколько сохранений идут
     * подряд, ответы приходят вперемешку, и ответ предыдущего запроса стирал
     * страховку более новых правок. Снимается при открытии — в
     * `restoreCalcStash`, если данные уже на сервере.
     */
    function clearCalcStash() {
      /* no-op: см. комментарий выше */
    }

    /**
     * Восстановить несохранённую смету после перезагрузки/деплоя.
     * Только если сервер отдал пустую смету: иначе затрём более свежее.
     */
    function restoreCalcStash() {
      let raw = null;
      try { raw = localStorage.getItem(calcStashKey()); } catch (_) { return false; }
      if (!raw) return false;
      let d = null;
      try { d = JSON.parse(raw); } catch (_) { return false; }
      if (!d || !d.estimate || !Array.isArray(d.estimate.rows) || !d.estimate.rows.length) return false;
      const cur = state.estimate || {};
      const curHas = Array.isArray(cur.rows) && cur.rows.length > 0;
      if (curHas) {
        // Сервер уже отдал смету — значит несохранённое либо ушло, либо
        // устарело. Страховку снимаем, чтобы не всплывала позже.
        try { localStorage.removeItem(calcStashKey()); } catch (_) { /* ignore */ }
        return false;
      }
      state.estimate = d.estimate;
      state.smetaFromDraft = true;
      try { localStorage.removeItem(calcStashKey()); } catch (_) { /* ignore */ }
      toast('Черновик восстановлен',
        'Ваши правки от ' + String(d.at || '').slice(11, 16)
        + ' не успели сохраниться — вернул их в просчёт. Сохраните ещё раз.', 'warn');
      return true;
    }

    /** Обёртка для полей: мгновенный локальный пересчёт + отложенный автосейв. */
    function onFieldInput(handler) {
      return function (ev) {
        // Read-only: любое событие ввода игнорируем, даже если поле разблокировали
        // из консоли — правки в просмотре недопустимы (D-185).
        if (state.readOnly) return;
        handler(ev);
        patchTotals(ev && ev.target);
        scheduleAutosave();
      };
    }

    // Точечное обновление цифр без перерисовки модалки: полный paint() на каждый
    // символ сбрасывал бы каретку в поле ввода (D-186). Полная перерисовка
    // (показ/скрытие строк) делается на blur/change.
    function patchTotals(activeEl) {
      const root = getRoot();
      if (!root) return;
      if (!state.demo && !state.smetaReady) return; // смета не посчитана — цифры не трогаем
      const est = state.estimate || {};
      const totals = est.totals || {};
      const rows = est.rows || [];

      function setKpi(name, value) {
        if (value == null) return;
        root.querySelectorAll('[data-kpi="' + name + '"]').forEach(function (el) {
          el.textContent = fmtMoney(value);
        });
      }
      setKpi('cost', totals.cost);
      setKpi('equipment', totals.equipment);
      setKpi('price_no_vat', totals.price_no_vat);
      setKpi('price_with_vat', totals.price_with_vat);
      setKpi('margin_rub', totals.margin_rub);
      setKpi('income_tax_amount', totals.income_tax_amount);
      setKpi('net_profit', totals.net_profit);
      setKpi('profit_per_person_shift', totals.profit_per_person_shift);

      root.querySelectorAll('tr[data-row-id]').forEach(function (tr) {
        const id = tr.getAttribute('data-row-id');
        const row = rows.find(function (r) { return r.id === id; });
        if (!row) return;
        const sumCell = tr.querySelector('[data-fld="sum"]');
        if (sumCell && row.kind !== 'subtotal' && row.kind !== 'rollup') {
          sumCell.textContent = row.kind === 'info'
            ? (Number(row.sum) > 0 ? fmtMoney(row.sum) + ' спр.' : 'справочно')
            : fmtMoney(row.sum);
        }
        if (row.kind === 'line' && row.qtyExpr && !row.override) {
          const qtyInp = tr.querySelector('[data-fld="qty"]');
          // Не двигаем значение в поле, где сейчас курсор (иначе рвём ввод).
          if (qtyInp && qtyInp !== activeEl && document.activeElement !== qtyInp) {
            qtyInp.value = row.qty != null ? row.qty : 0;
          }
        }
      });

      root.querySelectorAll('tr[data-sum-expr]').forEach(function (tr) {
        const expr = tr.getAttribute('data-sum-expr');
        const tds = tr.querySelectorAll('td');
        const last = tds[tds.length - 1];
        if (last && totals[expr] != null) last.textContent = fmtMoney(totals[expr]);
      });

      // Кнопка зависит от порога И решения РП: до порога согласование невозможно,
      // свыше порога — возможно, но РП волен отказаться (23.10.2026).
      const btn = root.querySelector('[data-rp-act="send-director"]');
      if (btn && !state.readOnly) {
        btn.textContent = approvalWanted() ? 'Отправить директору' : 'Завершить просчёт';
      }
    }

    function bind() {
      const root = getRoot();
      if (!root) return;
      state.root = root;

      root.querySelectorAll('[data-rp-tab]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          syncMetaFromDom(root);
          state.tab = btn.getAttribute('data-rp-tab');
          paint();
          if (state.tab === 'checklist' && state.tender && state.tender.id && window.AsgardAnalysisChecklist) {
            window.AsgardAnalysisChecklist.renderInto('rpCalcChecklistHost', state.tender.id, { wordUrl: null });
          }
          if (state.tab === 'mimir') bindMimirOpen(root);
          if (state.tab === 'tech') loadTechStockAndRepaint();
        });
      });
      if (state.tab === 'mimir') bindMimirOpen(root);

      // ── Правка объёмов прямо в просчёте ──────────────────────────────────
      // Жалоба РП 09.11.2026: на вкладке «Объёмы» всё было только для чтения,
      // и если Мимир ошибся — исправить было негде, кроме карточки анализа.
      // Теперь объёмы правятся здесь: это то место, где РП принимает решение.
      const dvRoot = root.querySelector('[data-panel="dv"]');

      /** Читает текущие позиции из отчёта. */
      function dvPositions() {
        const rjNow = parseReportJson(state.review && state.review.report_json) || {};
        return Array.isArray(rjNow.dv_positions) ? rjNow.dv_positions : [];
      }

      /** Пишет позиции в отчёт и помечает карточку изменённой. */
      function dvSave(list) {
        const rjNow = parseReportJson(state.review && state.review.report_json) || {};
        rjNow.dv_positions = list;
        // Правка РП отменяет автоматические метки: модель больше не отвечает
        // за эти строки. Снимаем «нужен метод» только там, где РП заполнил.
        list.forEach(function (p) {
          if (p.name && p.volume != null && p.unit) delete p.needs_classification;
        });
        if (state.review) {
          state.review.report_json = typeof state.review.report_json === 'string'
            ? JSON.stringify(rjNow) : rjNow;
        }
        state.dvDirty = true;
        // ── Ручной ввод включает смету (19.11.2026) ────────────────────────
        // Раньше без флага «смета готова» движок не гонялся вообще: РП
        // вписывал объёмы руками, а цифры не появлялись — он решал, что
        // просчёт сломан. Первая же осмысленная строка (с названием и
        // объёмом) — это и есть старт расчёта руками.
        const meaningful = list.some(function (p) {
          return p && String(p.name || '').trim() && Number(p.volume) > 0;
        });
        if (meaningful && !state.smetaReady) {
          state.smetaReady = true;
          state.manualCalc = true;
          toast('Смета', 'Расчёт запущен по введённым данным', 'ok');
        }
        const cnt = root.querySelector('[data-dv-count]');
        if (cnt) cnt.textContent = String(list.length);
        // Обновляем сводку в футере: смета пересчитывается при сохранении.
        const warn = root.querySelector('[data-dv-dirty-hint]');
        if (warn) warn.hidden = false;
      }

      /** Перерисовывает вкладку «Объёмы», сохраняя позицию скролла. */
      function dvRerender() {
        const body = root.querySelector('.rp-calc-body');
        if (!body) return;
        const scroll = body.scrollTop;
        body.innerHTML = renderDv(state);
        dvBind();
        try { body.scrollTop = scroll; } catch (_) {}
      }

      /** Навешивает обработчики на текущую разметку ДВ. */
      function dvBind() {
        const panel = root.querySelector('[data-panel="dv"]');
        if (!panel) return;

        // Постраничный показ: 628 строк в DOM — это ~10 тысяч узлов, и
        // браузер начинает тормозить на каждом нажатии клавиши в поле.
        panel.querySelectorAll('[data-act="dv-more"]').forEach(function (btn) {
          btn.addEventListener('click', function () {
            state.dvShown = (Number(state.dvShown) || 150) + 150;
            dvRerender();
          });
        });

        // Удаление позиции.
        panel.querySelectorAll('[data-act="dv-del"]').forEach(function (btn) {
          btn.addEventListener('click', function () {
            const idx = Number(btn.getAttribute('data-dv-idx'));
            const list = dvPositions();
            if (!Number.isFinite(idx) || idx < 0 || idx >= list.length) return;
            list.splice(idx, 1);
            dvSave(list);
            dvRerender();
          });
        });

        // Добавление позиции: пустая строка, которую РП заполнит.
        const addBtn = panel.querySelector('[data-act="dv-add"]');
        if (addBtn) {
          addBtn.addEventListener('click', function () {
            const list = dvPositions();
            list.push({
              name: '',
              volume: null,
              unit: 'м3',
              volume_source: 'rp',
              is_warranty: null,
              needs_classification: true
            });
            dvSave(list);
            dvRerender();
            // Ставим курсор в название новой строки — чтобы сразу печатать.
            const inputs = root.querySelectorAll('[data-dv-field="name"]');
            const last = inputs[inputs.length - 1];
            if (last) { last.focus(); }
          });
        }

        // Правка полей.
        panel.querySelectorAll('[data-dv-field]').forEach(function (inp) {
          const field = inp.getAttribute('data-dv-field');
          const card = inp.closest('[data-dv-idx]');
          const idx = card ? Number(card.getAttribute('data-dv-idx')) : NaN;
          function apply() {
            const list = dvPositions();
            if (!Number.isFinite(idx) || idx < 0 || idx >= list.length) return;
            let v = inp.value;
            if (field === 'volume') v = v === '' ? null : Number(v);
            // Кратность — целое от 1. Пустое поле означает «не задано»:
            // подставлять 1 молча нельзя, иначе РП не увидит, что данных нет.
            if (field === 'clean_count') {
              const n = Number(v);
              v = v === '' || !Number.isFinite(n) || n <= 0 ? null : Math.round(n);
            }
            if (field === 'is_warranty') {
              v = v === 'true' ? true : (v === 'false' ? false : null);
            }
            if (field === 'name' && !String(v).trim()) return;
            list[idx][field] = v;
            // Ручная правка объёма, единицы или кратности — источник теперь РП.
            if (field === 'volume' || field === 'unit') list[idx].volume_source = 'rp';
            dvSave(list);
            // Сводка гарант/не гарант в шапке — перерисовать вкладку.
            if (field === 'is_warranty') dvRerender();
          }
          inp.addEventListener('change', apply);
          if (inp.tagName === 'INPUT' && inp.type !== 'number') inp.addEventListener('input', apply);
        });
      }

      if (dvRoot) dvBind();

      // Расчёт плана прямо на вкладке «Объёмы»: без него люди/сроки/источник
      // остаются пустыми, и таблица выглядит недоделанной.
      root.addEventListener('click', async function (ev) {
        const planBtn = ev.target.closest('[data-act="plan-dv"]');
        if (!planBtn || planBtn.disabled) return;
        if (!state.tender || !state.tender.id) return;
        planBtn.disabled = true;
        const prev = planBtn.textContent;
        planBtn.textContent = 'Считаю…';
        try {
          // Берём сессию анализа этого тендера: план строится по её ДВ.
          // /sessions отдаёт только свои и незакрытые сессии, поэтому если
          // анализ вёл дежурный РП или он уже закрыт, сессии не будет —
          // тогда считаем план прямо по позициям карточки (без сессии).
          const auth = 'Bearer ' + (localStorage.getItem('asgard_token') || '');
          const list = await fetch('/api/tkp-quick/sessions', { headers: { Authorization: auth } })
            .then(function (r) { return r.json(); }).catch(function () { return {}; });
          let own = null;
          for (const s of (list.sessions || [])) {
            const st = await fetch('/api/tkp-quick/sessions/' + encodeURIComponent(s.session_uid) + '/stage', {
              headers: { Authorization: auth }
            }).then(function (r) { return r.ok ? r.json() : null; }).catch(function () { return null; });
            if (st && String(st.tender_id) === String(state.tender.id)) { own = { session_uid: s.session_uid }; break; }
          }

          let out = null;
          if (own) {
            const res = await fetch('/api/tkp-quick/sessions/' + encodeURIComponent(own.session_uid) + '/stage/calc-plan', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: auth },
              body: JSON.stringify({})
            });
            out = await res.json().catch(function () { return {}; });
            if (!res.ok || !out || !out.ok) out = null;
          }

          // Запасной путь: считаем по позициям карточки, без сессии анализа.
          if (!out) {
            const rjNow = parseReportJson(state.review && state.review.report_json);
            const posNow = Array.isArray(rjNow.dv_positions) ? rjNow.dv_positions : [];
            if (!posNow.length) throw new Error('Нет позиций для плана — сначала разберите ТЗ');
            const res2 = await fetch('/api/tenders/' + state.tender.id + '/rp-review/calc-plan', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: auth },
              body: JSON.stringify({
                positions: posNow,
                date_window: (state.tender && state.tender.days_to_deadline) || null
              })
            });
            out = await res2.json().catch(function () { return {}; });
            if (!res2.ok || !out || !out.ok) {
              throw new Error(out && out.error ? out.error : 'План не посчитан');
            }
          }

          // Кладём план в карточку и сохраняем, чтобы он жил после перезагрузки.
          const rj = parseReportJson(state.review && state.review.report_json);
          rj.calc_plan = out.plan || null;
          // Состав бригады из плана кладём в техплан карточки: оттуда его
          // читает смета (строки A). Иначе роли (мастер, слесари, химик)
          // считаются в плане, но в деньгах не появляются.
          if (out.plan && Array.isArray(out.plan.crew) && out.plan.crew.length) {
            rj.tech_json = rj.tech_json || {};
            rj.tech_json.crew = out.plan.crew;
            if (out.plan.work_days > 0) {
              rj.tech_json.schedule = Object.assign({}, rj.tech_json.schedule || {}, {
                work_days: out.plan.work_days
              });
            }
            if (out.plan.crew_breakdown) rj.tech_json.crew_breakdown = out.plan.crew_breakdown;
          }
          // expected_updated_at обязателен: без него бэкенд не проверяет
          // блокировку и PUT затирает чужой report_json (tech_json, бриф,
          // решение директора), если карточку открыли двое (находка аудита).
          const lockToken = state.review && state.review.updated_at;
          const putBody = { mode: 'calc', report_json: rj };
          if (lockToken) putBody.expected_updated_at = lockToken;
          const put = await fetch('/api/tenders/' + state.tender.id + '/rp-review', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json', Authorization: auth },
            body: JSON.stringify(putBody)
          });
          if (put.ok) {
            const pd = await put.json().catch(function () { return {}; });
            if (pd.review) state.review = pd.review;
          }
          paint();
        } catch (e) {
          planBtn.disabled = false;
          planBtn.textContent = prev;
          toast('Объёмы', e.message || 'Не удалось посчитать план', 'err');
        }
      });

      bindTech(root);

      // Тексты «Описание работ / Комментарий РП / Что нужно сделать» — живой ввод + автосейв (D-186).
      root.querySelectorAll('[data-rp-brief]').forEach(function (inp) {
        const key = inp.getAttribute('data-rp-brief');
        const applyBrief = function () {
          if (state.readOnly) return; // read-only: правки брифа недопустимы (D-185)
          state.brief = state.brief || {};
          state.brief[key] = inp.value;
          scheduleAutosave();
        };
        inp.addEventListener('input', applyBrief);
        inp.addEventListener('change', applyBrief);
      });

      // ── Число выездов: правка в карточке заездов → пересчёт сметы ────────
      // Дорога, проживание, пайковые и мобилизация умножаются на число
      // выездов. РП меняет число здесь — и итоги обязаны пересчитаться
      // сразу, иначе карточка показывает одно, а смета считает другое.
      root.querySelectorAll('[data-rp-trips]').forEach(function (inp) {
        const applyTrips = function () {
          if (state.readOnly) return;
          const n = Number(inp.value);
          if (!Number.isFinite(n) || n < 1) return;
          state.estimate.params = state.estimate.params || {};
          state.estimate.params.trip_count = Math.min(60, Math.round(n));
        };
        inp.addEventListener('input', function () {
          applyTrips();
          recalcModel();
          scheduleAutosave();
        });
        inp.addEventListener('change', function () {
          applyTrips();
          recalc();
          scheduleAutosave();
        });
      });

      root.querySelectorAll('[data-rp-meta]').forEach(function (inp) {
        const applyMeta = function () {
          if (state.readOnly) return; // read-only: метаданные не правим (D-185)
          const key = inp.getAttribute('data-rp-meta');
          state.estimate.meta = state.estimate.meta || {};
          state.estimate.meta[key] = inp.value;
        };
        // Живой ввод: обновляем модель, полная перерисовка — на blur/change (D-186).
        inp.addEventListener('input', function () {
          applyMeta();
          const key = inp.getAttribute('data-rp-meta');
          if (key === 'work_start_plan' || key === 'work_duration_days') recalcModel();
          scheduleAutosave();
        });
        inp.addEventListener('change', function () {
          applyMeta();
          const key = inp.getAttribute('data-rp-meta');
          // Даты работ: пересчёт обновляет окончание в подсказке и шапке сметы.
          if (key === 'work_start_plan' || key === 'work_duration_days') recalc(true);
          else scheduleAutosave();
        });
        inp.addEventListener('blur', function () {
          if (painting) return; // D-443: не nested-paint во время innerHTML
          const key = inp.getAttribute('data-rp-meta');
          if (key === 'work_start_plan' || key === 'work_duration_days') recalc(true);
        });
      });

      root.querySelectorAll('[data-rp-param]').forEach(function (inp) {
        const applyParam = function () {
          if (state.readOnly) return; // read-only: параметры расчёта не правим (D-185)
          const key = inp.getAttribute('data-rp-param');
          let v = Number(inp.value);
          if (!Number.isFinite(v)) v = 0;
          if (PCT_KEYS[key]) v = v / 100;
          state.estimate.params = state.estimate.params || {};
          state.estimate.params[key] = v;
          // Ручной выбор наценки помечаем флагом. Без него бэкенд не отличает
          // «РП выбрал 1.5» от «пришёл дефолт 1.5» и подменяет выбор ступенью.
          if (key === 'markup' || key === 'markup_multiplier') {
            state.estimate.params.markup_chosen = 1;
          }
        };
        // На «input» — мгновенный локальный пересчёт, на «change»/blur — полная перерисовка.
        // Раньше был только «change», поэтому смета «не считалась», пока не уйдёшь из поля (D-186).
        inp.addEventListener('input', onFieldInput(function () {
          applyParam();
          recalcModel();
          patchTotals(inp);
        }));
        inp.addEventListener('change', function (ev) {
          applyParam();
          recalc(true);
          scheduleAutosave();
        });
        inp.addEventListener('blur', function () {
          if (painting) return; // D-443
          recalc(true);
        });
      });

      root.querySelectorAll('tr[data-row-id] [data-fld]').forEach(function (inp) {
        const applyRow = function () {
          if (state.readOnly) return null; // read-only: строки сметы не правим (D-185)
          const tr = inp.closest('tr[data-row-id]');
          const id = tr && tr.getAttribute('data-row-id');
          const row = (state.estimate.rows || []).find(function (r) { return r.id === id; });
          if (!row) return null;
          const fld = inp.getAttribute('data-fld');
          if (fld === 'qty' || fld === 'price') {
            row[fld] = Number(inp.value) || 0;
            row.override = true;
          } else if (fld === 'sharePct') {
            // Ввод в процентах (30) → доля 0.3; пусто → 1 (вся цена закупки).
            const pct = Number(inp.value);
            if (!Number.isFinite(pct) || String(inp.value).trim() === '') delete row.sharePct;
            else row.sharePct = Math.max(0, Math.min(100, pct)) / 100;
            row.override = true;
          } else if (fld === 'unit') {
            row.unit = inp.value;
            row.override = true;
          } else {
            row[fld] = inp.value;
          }
          return row;
        };
        inp.addEventListener('input', onFieldInput(function () {
          applyRow();
          recalcModel();
          patchTotals(inp);
        }));
        inp.addEventListener('change', function () {
          applyRow();
          recalc(true);
          scheduleAutosave();
        });
        inp.addEventListener('blur', function () {
          if (painting) return; // D-443
          recalc(true);
        });
      });

      // «+ строка» в блоках F (перечень), G (закупка), H (аренда).
      root.querySelectorAll('[data-add-row]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          if (state.readOnly) return; // read-only: добавление строк запрещено (D-185)
          const sec = btn.getAttribute('data-add-row');
          const rows = state.estimate.rows || [];
          const info = sec === 'F';
          const same = rows.filter(function (r) { return r.section === sec; });
          // Дефолтная единица по разделу: в A — чел·смен, в C — чел·дн,
          // в D — рейс, в E — компл. Иначе РП получал «шт» в командировочных.
          const SEC_UNIT = {
            A: 'чел·смен', B: 'компл', C: 'чел·дн', D: 'рейс', E: 'компл',
            F: 'шт', G: 'компл', H: 'смена'
          };
          const row = {
            id: sec.toLowerCase() + '_u_' + Date.now(),
            kind: info ? 'info' : 'line',
            section: sec,
            code: sec + (same.length + 1),
            name: '',
            unit: SEC_UNIT[sec] || 'шт',
            qty: info ? null : 1,
            price: info ? null : 0,
            override: true,
            editable: { qty: true, price: true, name: true, note: true }
          };
          if (sec === 'G') row.sharePct = 1;
          // В конец блока: перед его subtotal, иначе перед следующим разделом после него.
          let insertAt = rows.length;
          let seenSame = false;
          for (let i = 0; i < rows.length; i += 1) {
            const r = rows[i];
            if (r.section === sec) {
              seenSame = true;
              if (r.kind === 'subtotal' || r.kind === 'rollup') { insertAt = i; break; }
            } else if (seenSame) {
              insertAt = i;
              break;
            }
          }
          rows.splice(insertAt, 0, row);
          state.estimate.rows = rows;
          state.tab = 'smeta';
          recalc(false);
          const root2 = getRoot();
          const el = root2 && root2.querySelector('tr[data-row-id="' + row.id + '"] [data-fld="name"]');
          if (el) el.focus();
        });
      });

      root.querySelectorAll('[data-drop]').forEach(function (zone) {
        const kind = zone.getAttribute('data-drop');
        const fileInp = zone.querySelector('[data-file-input="' + kind + '"]');
        /**
         * D-347 (29.10.2026). Клик по ссылкам «Просмотр»/«Скачать» внутри зоны
         * всплывал до обработчика зоны и вызывал `fileInp.click()`. Активация
         * пользователя к этому моменту уже израсходована переходом по ссылке,
         * и браузер писал: «File chooser dialog can only be shown with a user
         * activation». Теперь по ссылкам и любым элементам внутри `.fname`
         * диалог не открываем — только по самой зоне.
         */
        function isFileLink(target) {
          return !!(target && target.closest && target.closest('a, .rp-calc-file-links, .rp-calc-file-link'));
        }
        zone.addEventListener('click', function (e) {
          if (isFileLink(e.target)) return;   // клик по ссылке — не повод открывать выбор файла
          if (fileInp) fileInp.click();
        });
        // Клавиатура: зона имеет tabindex=0, значит должна работать и с Enter/Space.
        zone.addEventListener('keydown', function (e) {
          if (e.key !== 'Enter' && e.key !== ' ') return;
          if (isFileLink(e.target)) return;
          e.preventDefault();
          if (fileInp) fileInp.click();
        });
        zone.addEventListener('dragover', function (e) {
          e.preventDefault();
          zone.classList.add('is-drag');
        });
        zone.addEventListener('dragleave', function () { zone.classList.remove('is-drag'); });
        zone.addEventListener('drop', function (e) {
          e.preventDefault();
          zone.classList.remove('is-drag');
          const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
          if (f) handleFile(kind, f);
        });
        if (fileInp) {
          fileInp.addEventListener('change', function () {
            const f = fileInp.files && fileInp.files[0];
            if (f) handleFile(kind, f);
            fileInp.value = '';
          });
        }
      });

      root.querySelectorAll('[data-rp-act]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          const act = btn.getAttribute('data-rp-act');
          if (act === 'save-draft') save(false);
          else if (act === 'send-director') openSendPreview();
          else if (act === 'open-analysis') openAnalysisView();
          else if (act === 'take-analysis-smeta') takeAnalysisSmeta();
          else if (act === 'start-skeleton') startSkeleton();
          else if (act === 'open-mimir') openMimirQuick();
          else if (act === 'extra-add') pickExtraFiles();
          else if (act === 'demo-draft') toast('Демо', 'Черновик сохранён локально (без API)', 'ok');
          else if (act === 'demo-send') openSendPreview();
        });
      });

      // Черновики команды → в финал (тот же import-draft, что в анализе).
      root.querySelectorAll('[data-rp-import-draft]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          const draftId = Number(btn.getAttribute('data-rp-import-draft'));
          const includeFiles = btn.getAttribute('data-files') !== '0';
          importTeamDraft(draftId, includeFiles);
        });
      });

      // ── Данные от РП ─────────────────────────────────────────────────────
      // Свободное описание: сохраняется в state и уходит в расчёт первым.
      const manualEl = root.querySelector('[data-rp-extra="manual_tz"]');
      if (manualEl) {
        manualEl.addEventListener('input', function () {
          state.manualTz = manualEl.value;
          scheduleAutosave();
        });
      }
      const extraInput = root.querySelector('[data-rp-extra-input]');
      if (extraInput) {
        extraInput.addEventListener('change', function () {
          uploadExtraFiles(Array.prototype.slice.call(extraInput.files || []));
          extraInput.value = '';
        });
      }
      root.querySelectorAll('[data-rp-extra-del]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          const idx = Number(btn.getAttribute('data-rp-extra-del'));
          if (!Number.isInteger(idx)) return;
          state.extraFiles.splice(idx, 1);
          paint();
        });
      });
    }

    /**
     * Черновик привлечённого РП → финал просчёта.
     * Сервер мержит draft_json в report_json; здесь подтягиваем смету на экран.
     */
    function importTeamDraft(draftId, includeFiles) {
      if (!state.tender || !state.tender.id || !draftId) return;
      if (state.readOnly || state.demo) return;
      if (!state.review || !state.review.is_real_final_owner) {
        toast('Нет доступа', 'В финал может взять только хозяин просчёта', 'err');
        return;
      }
      const ok = window.confirm(
        includeFiles
          ? 'Заменить финал просчёта черновиком коллеги (поля и файлы)?'
          : 'Заменить только поля финала черновиком коллеги (файлы оставить)?'
      );
      if (!ok) return;
      const A = api();
      if (!A || typeof A.importRpDraft !== 'function') {
        toast('Ошибка', 'API импорта не загружен — обновите страницу', 'err');
        return;
      }
      state.busy = true;
      paint();
      A.importRpDraft(state.tender.id, {
        draft_id: draftId,
        include_files: !!includeFiles
      }).then(function (res) {
        if (res && res.review) {
          state.review = res.review;
          state.review.is_real_final_owner = true;
          state.review.is_final_owner = true;
          state.review.can_finalize = true;
        }
        return loadRpReview(state.tender.id);
      }).then(function (d) {
        if (!d) return;
        if (d.review) {
          state.review = d.review;
          state.review.is_final_owner = !!d.is_final_owner;
          state.review.is_real_final_owner = !!d.is_real_final_owner;
          state.review.can_finalize = !!d.can_finalize;
        }
        state.teamDrafts = Array.isArray(d.team_drafts) ? d.team_drafts : [];
        state.collaborators = Array.isArray(d.collaborators) ? d.collaborators : [];
        state.files = {
          estimate: d.estimate_file || null,
          tkp: d.tkp_file || null,
          report: d.report_file || null
        };
        const rj = parseReportJson(d.review && d.review.report_json);
        const seed = rj.asgard_smeta || null;
        if (seed && seed.template === 'asgard_v1' && Array.isArray(seed.rows) && seed.rows.length) {
          state.estimate = ensureEstimate(seed);
          state.smetaReady = true;
        }
        if (rj.work_price != null || (d.review && d.review.work_price != null)) {
          /* цена уже в review / totals после ensureEstimate */
        }
        toast('Импорт', 'Черновик коллеги взят в финал просчёта', 'ok');
        paint();
        if (typeof state.onRefresh === 'function') {
          try { state.onRefresh(); } catch (_) { /* ignore */ }
        }
      }).catch(function (e) {
        toast('Ошибка', humanizeCalcError(e, 'Не удалось взять черновик в финал'), 'err');
      }).finally(function () {
        state.busy = false;
        try { paint(); } catch (_) { /* ignore */ }
      });
    }

    /** Смета из снимка анализа → в просчёт (кнопка «Взять расчёт из анализа»). */
    function takeAnalysisSmeta() {
      const src = state.analysisSmeta;
      if (!src) { toast('Нет данных', 'В анализе нет рассчитанной сметы', 'err'); return; }
      const sm = S();
      const seed = src.template === 'asgard_v1' && Array.isArray(src.rows) && src.rows.length
        ? src
        : { ...src, meta: { ...(src.meta || {}), customer: state.tender.customer_name || (src.meta && src.meta.customer) } };
      const est = sm && sm.recalcAsgardSmeta ? sm.recalcAsgardSmeta(seed) : seed;
      if (!est || !Array.isArray(est.rows) || !est.rows.length) {
        toast('Ошибка', 'Смета в анализе неполная — начните расчёт заново', 'err');
        return;
      }
      state.estimate = est;
      state.smetaReady = true;
      toast('Готово', 'Расчёт из анализа перенесён в просчёт', 'ok');
      // Автосейв подхватит — владельцу просчёта останется доработать и завершить.
      paint();
      scheduleAutosave();
    }

    /** Явный старт расчёта: скелет + ручные данные из карточки. */
    function startSkeleton() {
      state.smetaReady = true;
      state.manualCalc = true;
      // ── Ручной старт подхватывает введённое (19.11.2026) ────────────────
      // Раньше кнопка только включала флаг и гоняла дефолтный скелет:
      // объёмы, бригада и сроки, вписанные РП в карточку анализа, в смету
      // не попадали. Теперь переносим их до пересчёта — движок строит
      // строки A/F по фактическим данным, а не по шаблону.
      try {
        const rj = parseReportJson(state.review && state.review.report_json) || {};
        state.estimate = ensureEstimate(state.estimate);

        // Объёмы: позиции ДВ → в смету пойдут как основание расчёта.
        const dv = Array.isArray(rj.dv_positions) ? rj.dv_positions : [];
        if (dv.length) {
          state.estimate.dv_positions = dv;
        }

        // Бригада и сроки: crew.work_days + visits_work из анализа.
        const crew = rj.analysis_crew || null;
        if (crew && Array.isArray(crew.roles) && crew.roles.length) {
          state.estimate.crew = crew.roles.map(function (r) {
            return {
              role_code: r.role_code || r.code,
              role: r.role || r.label,
              count: Number(r.count) || 1,
              shifts_per_day: r.shifts_per_day || null
            };
          });
          if (Number(crew.work_days) > 0) {
            state.estimate.params.work_days = Number(crew.work_days);
          }
          if (Number(crew.shifts_per_day) > 0) {
            state.estimate.params.shifts_per_day = Number(crew.shifts_per_day);
          }
        }

        // Заезды: без них дорога и мобилизация считаются как один выезд.
        const vp = rj.visit_plan || null;
        if (vp && Array.isArray(vp.visits) && vp.visits.length) {
          // ── Бригада заезда — в смету сразу (01.12.2026) ─────────────────
          // `start-skeleton` собирал окна заездов БЕЗ состава, и смета считала
          // ФОТ одной общей бригадой за весь срок: «3 слесаря в марте, 5 в
          // апреле» до денег не доезжали. Мержим `analysis_crew.visits[]` по
          // id/метке — тем же правилом, что и просчёт на сервере.
          const crewByVisit = (crew && Array.isArray(crew.visits)) ? crew.visits : [];
          state.estimate.visits_work = vp.visits.map(function (v, i) {
            const vid = v.id != null ? String(v.id) : null;
            const lbl = String(v.label || '').trim();
            const hit = crewByVisit.find(function (m) {
              return m && ((vid && String(m.id) === vid)
                || (lbl && String(m.label || '').trim() === lbl));
            });
            const roles = (hit && Array.isArray(hit.roles)) ? hit.roles : [];
            const crewList = roles.map(function (r) {
              return {
                role_code: String((r && (r.role_code || r.code)) || '').toLowerCase(),
                count: Math.max(0, Math.round(Number(r && r.count) || 0)),
                shifts_per_day: Number(r && r.shifts_per_day) > 0 ? Number(r.shifts_per_day) : null
              };
            }).filter(function (c) { return c.role_code && c.count > 0; });
            const producers = crewList.filter(function (c) {
              return ['itr', 'safety', 'pto'].indexOf(c.role_code) < 0;
            }).reduce(function (s, c) { return s + c.count; }, 0);
            return {
              id: vid || ('v' + (i + 1)),
              label: lbl || ('Заезд ' + (i + 1)),
              period_start: v.period_start || null,
              period_end: v.period_end || null,
              work_days: Number(v.work_days) > 0 ? Number(v.work_days) : null,
              person_hours: Number(v.person_hours) > 0 ? Number(v.person_hours) : null,
              people: producers > 0 ? producers : null,
              crew: crewList.length ? crewList : null,
              crew_source: crewList.length ? 'rp' : null
            };
          });
          if (Number(vp.trip_count) > 0) {
            state.estimate.params.trip_count = Number(vp.trip_count);
          }
        }

        // МТР: то, что РП вписал руками, идёт в расходы как есть.
        const mtr = Array.isArray(rj.mtr) ? rj.mtr
          : (Array.isArray(rj.mtr_suggestions) ? rj.mtr_suggestions : []);
        const mtrActive = mtr.filter(function (m) { return m && !m.removed_by_rp && m.name; });
        if (mtrActive.length) state.estimate.mtr = mtrActive;
      } catch (e) {
        // Перенос не удался — смета всё равно посчитается по скелету,
        // но РП увидит, что данные не подхватились, а не молчание.
        console.warn('[rp_calc] start-skeleton: перенос ручных данных не удался', e);
      }

      recalcModel();
      paint();
      scheduleAutosave();
    }

    /**
     * Quick-сессия для данных от РП.
     *
     * Файлы и описание принимает Мимир-Quick (у него уже есть OCR, разбор
     * архивов и привязка к тендеру). Поэтому из просчёта мы поднимаем ту же
     * сессию, что использует мастер Quick, и пишем в неё — иначе пришлось бы
     * дублировать весь конвейер извлечения текста.
     */
    let rpSessionUid = null;
    let rpSessionBusy = null;

    function ensureRpSession() {
      if (rpSessionUid) return Promise.resolve(rpSessionUid);
      if (rpSessionBusy) return rpSessionBusy;
      const tenderId = state.tender && state.tender.id;
      if (!tenderId) return Promise.resolve(null);
      rpSessionBusy = fetch('/api/tenders/' + tenderId + '/rp-review/start-quick', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + authToken(),
          'Content-Type': 'application/json',
          Accept: 'application/json'
        },
        body: JSON.stringify({ phase: 'calc' })
      }).then(function (r) {
        return r.json().catch(function () { return {}; });
      }).then(function (d) {
        rpSessionUid = (d && (d.session_uid || (d.session && d.session.session_uid))) || null;
        return rpSessionUid;
      }).catch(function () { return null; }).then(function (v) {
        rpSessionBusy = null;
        return v;
      });
      return rpSessionBusy;
    }

    /** Отправить описание РП в сессию (дополнением, не заменой). */
    function pushManualTz() {
      const text = String(state.manualTz || '').trim();
      if (!text) return Promise.resolve(false);
      return ensureRpSession().then(function (uid) {
        if (!uid) return false;
        return fetch('/api/tkp-quick/sessions/' + encodeURIComponent(uid) + '/text', {
          method: 'POST',
          headers: {
            Authorization: 'Bearer ' + authToken(),
            'Content-Type': 'application/json',
            Accept: 'application/json'
          },
          body: JSON.stringify({ text: text, mode: 'append' })
        }).then(function (r) { return r.ok; }).catch(function () { return false; });
      });
    }

    /** Выбор файлов РП. */
    function pickExtraFiles() {
      const root = getRoot();
      const input = root && root.querySelector('[data-rp-extra-input]');
      if (input) input.click();
    }

    /** Загрузка файлов РП в ту же Quick-сессию (OCR там же). */
    function uploadExtraFiles(files) {
      if (!files || !files.length) return;
      files.forEach(function (file) {
        state.extraFiles.push({ name: file.name, size: file.size, status: 'uploading' });
      });
      paint();
      ensureRpSession().then(function (uid) {
        if (!uid) {
          state.extraFiles.forEach(function (f) { if (f.status === 'uploading') f.status = 'error'; });
          paint();
          toast('Файлы', 'Не удалось открыть сессию Мимира', 'err');
          return;
        }
        const jobs = files.map(function (file, i) {
          const idx = state.extraFiles.length - files.length + i;
          const fd = new FormData();
          fd.append('file', file, file.name);
          return fetch('/api/tkp-quick/sessions/' + encodeURIComponent(uid) + '/upload', {
            method: 'POST',
            headers: { Authorization: 'Bearer ' + authToken() },
            body: fd
          }).then(function (r) { return r.json().catch(function () { return {}; }); })
            .then(function (d) {
              const rec = state.extraFiles[idx];
              if (!rec) return;
              if (d && (d.ok || d.ocr_chars != null)) {
                rec.status = 'ok';
                rec.ocrChars = Number(d.ocr_chars) || 0;
                rec.filename = d.filename || rec.name;
              } else {
                rec.status = 'error';
                rec.error = (d && (d.message || d.error)) || 'не распознано';
              }
            })
            .catch(function (e) {
              const rec = state.extraFiles[idx];
              if (rec) { rec.status = 'error'; rec.error = String((e && e.message) || e); }
            });
        });
        return Promise.all(jobs).then(function () { paint(); });
      });
    }

    /**
     * Чат Мимира вместо модалки разбора (01.12.2026).
     *
     * Здесь был запуск мастера Quick со сметой в отдельном окне. Заказчик
     * попросил убрать: расчёт ведёт агент в чате, результат он сам пишет в
     * карточку. Модалка дублировала карточку и уводила РП из чата.
     */
    function openMimirQuick() {
      if (window.AsgardMimirChat && typeof window.AsgardMimirChat.open === 'function') {
        window.AsgardMimirChat.open({ tender_id: state.tender && state.tender.id });
      } else {
        toast('Мимир', 'Чат Мимира не загружен — обновите страницу', 'err');
      }
    }

    function handleFile(kind, file) {
      if (state.demo) {
        state.files[kind] = { name: file.name, size: file.size };
        if (!state.files.mockList) state.files.mockList = [];
        state.files.mockList = state.files.mockList.filter(function (x) { return x.kind !== kind; });
        state.files.mockList.unshift({
          kind: kind,
          name: file.name,
          size: Math.round(file.size / 1024) + ' КБ'
        });
        paint();
        toast('Файл', file.name + ' (демо)', 'ok');
        return;
      }
      if (!state.tender || !state.tender.id) {
        toast('Ошибка', 'Нет ID тендера', 'err');
        return;
      }
      state.busy = true;
      paint();
      uploadKind(kind, state.tender.id, file).then(function (d) {
        const f = d.estimate_file || d.tkp_file || d.report_file || d.file || { name: file.name };
        state.files[kind] = f;
        if (d.review) state.review = d.review;
        /**
         * D-347 (29.10.2026). Загрузка файла на бэкенде двигает `updated_at`
         * (`UPDATE ... updated_at = NOW()`), а клиент об этом не знал и продолжал
         * слать старый `expected_updated_at` → 409 «Отчёт изменился у другого
         * пользователя» на следующем же сохранении. Симптом РП: «добавляю ТКП —
         * отправить не даёт, выхожу-захожу — даёт».
         *
         * Теперь бэкенд возвращает `review_updated_at`, и мы обновляем токен
         * блокировки сразу. Если сервер его не прислал (старая версия) — сбрасываем
         * токен, чтобы не словить ложный конфликт: лучше пусть lock проверит сам
         * сервер, чем блокировать отправку из-за собственной загрузки.
         */
        if (!state.review) state.review = {};
        if (d.review_updated_at) state.review.updated_at = d.review_updated_at;
        else state.review.updated_at = null;
        toast('Загружено', file.name, 'ok');
      }).catch(function (e) {
        toast('Ошибка', e.message || 'Не удалось загрузить', 'err');
      }).finally(function () {
        state.busy = false;
        paint();
      });
    }

    function approvalNeeded() {
      return stateApprovalNeeded(state);
    }

    /**
     * Нужно ли согласование С УЧЁТОМ решения РП (23.10.2026).
     * `approvalNeeded()` — только порог (нужен для показа галочки);
     * `approvalWanted()` — порог И галочка РП. Именно по нему решается исход.
     */
    function approvalWanted() {
      return wantApproval(state);
    }

    /** Порог согласования: с бэкенда, иначе 10 млн (D-185). */
    function directorThreshold() {
      return stateDirectorThreshold(state);
    }

    function selectedRecipients() {
      const list = Array.isArray(state.approvalRecipients) && state.approvalRecipients.length
        ? state.approvalRecipients
        : ['DIRECTOR_GEN'];
      return list.slice();
    }

    function buildPayload(finalize) {
      syncMetaFromDom(getRoot());
      const sm = S();
      // ── Смета есть — значит считать можно (02.12.2026) ──────────────────
      // Здесь было `ready = state.demo || state.smetaReady`. Флаг
      // `smetaReady` поднимается не на всех путях (данные пришли из карточки,
      // автостарт, восстановление черновика) — а `state.estimate` при этом
      // уже содержит посчитанные строки.
      //
      // Следствие для соисполнителя: смета на экране есть (50 строк), но в
      // черновик уходил только `report_json` без `asgard_smeta`. Денис
      // заполнил просчёт #2215, вышел — вернулся в пустую форму. Именно это
      // и произошло. Отсутствие флага не должно означать «сметы нет»: если
      // строки посчитаны, они обязаны сохраниться.
      const estRows = state.estimate && Array.isArray(state.estimate.rows)
        ? state.estimate.rows.length : 0;
      const ready = !!state.demo || !!state.smetaReady || estRows > 0;
      if (ready && sm && sm.recalcAsgardSmeta) state.estimate = sm.recalcAsgardSmeta(state.estimate);
      const totals = state.estimate.totals || {};
      const rj = parseReportJson(state.review && state.review.report_json);
      rj.mode = 'calc';
      // Без посчитанной сметы не перезаписываем серверную смету «пустышкой».
      if (ready) {
        rj.asgard_smeta = state.estimate;
        rj.cost_without_vat = totals.cost != null ? Math.round(totals.cost) : null;
        if (state.estimate.meta && state.estimate.meta.norm_trace) {
          rj.ai_meta = rj.ai_meta || {};
          rj.ai_meta.norm_trace = state.estimate.meta.norm_trace;
        }
      } else if (rj.asgard_smeta == null) {
        delete rj.cost_without_vat;
      }
      // Техплан: пишем и в отчёт (его читают анализ и ТО), и наверх — сервер
      // обновляет tech_json из этого поля. Без него правки «Бригада и МТР»
      // остались бы только в смете и не доехали до карточки ТО.
      if (state.techPlan) {
        rj.tech_json = state.techPlan;
      } else if (state.estimate && Array.isArray(state.estimate.crew) && state.estimate.crew.length) {
        rj.tech_json = {
          schedule: state.estimate.schedule || {},
          crew: state.estimate.crew,
          mtr: state.estimate.mtr || [],
          man_hours_total: (totals && totals.man_hours != null) ? totals.man_hours : null,
          filled_by: 'rp',
          updated_at: new Date().toISOString()
        };
      }
      if (state.brief) {
        if (state.brief.summary != null) rj.summary = state.brief.summary;
        if (state.brief.rp_comment != null) {
          rj.recommendation = state.brief.rp_comment;
          rj.rp_comment = state.brief.rp_comment;
        }
        if (state.brief.director_action != null) rj.director_action = state.brief.director_action;
      }
      if (state.estimate.meta) {
        if (state.estimate.meta.work_schedule) rj.duration_note = state.estimate.meta.work_schedule;
        if (state.estimate.meta.terms) rj.payment_terms = state.estimate.meta.terms;
      }
      const body = {
        decision: 'submit',
        report_kind: 'work',
        report_json: rj,
        // Техплан отдельным полем: сервер пишет его в tender_rp_reviews.tech_json
        // (поле в report_json оставляем для совместимости чтения карточками).
        tech_json: rj.tech_json || null,
        // Канон: work_price — цена работ БЕЗ НДС (порог директора тоже без НДС).
        work_price: totals.price_no_vat != null ? Math.round(totals.price_no_vat) : null,
        finalize: !!finalize,
        expected_updated_at: state.review && state.review.updated_at ? state.review.updated_at : null
      };
      /**
       * Решение РП о согласовании (23.10.2026).
       *
       * Бэкенд включает согласование ТОЛЬКО при `request_director_approval === true`
       * и цене выше порога. Без этого флага отчёт идёт сразу в «Готовим» — таково
       * требование заказчика. Флаг шлём всегда при финализации (не только когда
       * согласование нужно): иначе бэкенд не отличит «РП отказался» от «фронт не умеет».
       */
      if (finalize) {
        body.request_director_approval = approvalWanted();
        // Получателей шлём только когда согласование реально нужно — иначе
        // бэкенд справедливо ругается «выберите получателя» на пустом списке.
        if (body.request_director_approval) body.approval_recipients = selectedRecipients();
      }
      return body;
    }

    function collectFilesForEmail() {
      const out = [];
      const files = state.files || {};
      ['estimate', 'tkp', 'report'].forEach(function (k) {
        const f = files[k];
        if (!f) return;
        out.push({
          name: f.name || f.original_name || f.file_name || k,
          kind: k,
          kind_label: k === 'estimate' ? 'Смета' : (k === 'tkp' ? 'ТКП' : 'Отчёт РП')
        });
      });
      if (Array.isArray(files.mockList)) {
        files.mockList.forEach(function (f) {
          out.push(f);
        });
      }
      return out;
    }

    /** Просмотр анализа РП без права правки — доступен всем, кто видит просчёт (D-188). */
    function openAnalysisView() {
      const M = window.AsgardRpReviewModal;
      if (!M || !M.open) {
        toast('Недоступно', 'Модуль карточки РП не загружен', 'err');
        return;
      }
      syncMetaFromDom(getRoot());
      // mode:'analysis' + readOnly + viewer → модалка рендерит снимок анализа без полей ввода.
      M.open(state.tender || {}, state.pms || [], function () { /* no-op: просмотр */ }, {
        mode: 'analysis',
        readOnly: true,
        role: 'viewer',
        initialTab: 'report'
      });
    }

    function openSendPreview() {
      syncMetaFromDom(getRoot());
      if (!state.demo && !state.smetaReady) {
        toast('Смета не рассчитана', 'Сначала возьмите расчёт из анализа или начните считать', 'err');
        return;
      }
      const sm = S();
      if (sm && sm.recalcAsgardSmeta) state.estimate = sm.recalcAsgardSmeta(state.estimate);
      const rj = parseReportJson(state.review && state.review.report_json);
      if (state.brief) {
        rj.summary = state.brief.summary || rj.summary;
        rj.recommendation = state.brief.rp_comment || rj.recommendation;
        rj.rp_comment = state.brief.rp_comment || rj.rp_comment;
        rj.director_action = state.brief.director_action || rj.director_action;
      }
      const need = approvalNeeded();          // порог: согласование ВОЗМОЖНО
      const totals = (state.estimate && state.estimate.totals) || {};
      const noVat = Number(totals.price_no_vat) || 0;
      // Цена 0 — это не «ниже порога», это незаполненный просчёт. Раньше
      // оверлей писал «согласование не требуется» и отправлял отчёт
      // с work_price = 0 (находка аудита 06.11).
      if (!state.demo && !(noVat > 0)) {
        toast('Просчёт', 'Сначала посчитайте смету: цена работ равна нулю', 'err');
        return;
      }

      function buildHtml() {
        const codes = approvalWanted() ? selectedRecipients() : [];
        const expectedFrom = codes.map(recipientLabelByCode).join(', ');
        return buildEmailPreviewHtml({
          tender: state.tender,
          review: Object.assign({}, state.review || {}, { report_json: rj }),
          estimate: state.estimate,
          decideUrl: '#',
          filesUrl: '#',
          pmName: (state.review && (state.review.calculator_name || state.review.finalized_by_name)) || 'РП',
          decisionUntil: state.tender && state.tender.docs_deadline,
          files: collectFilesForEmail(),
          expectedFrom: expectedFrom,
          recipientLabel: codes.length === 1 ? recipientLabelByCode(codes[0]) : ''
        });
      }

      // Фиксированный оверлей на весь viewport — иначе дежурство/реестр
      // «просвечивают» и склеиваются с письмом на одном кадре.
      document.querySelectorAll('.rp-calc-mail-preview').forEach(function (el) {
        try { el.remove(); } catch (_) {}
      });
      const overlay = document.createElement('div');
      overlay.className = 'rp-calc-mail-preview';
      /**
       * Три состояния вместо двух (23.10.2026, требование заказчика).
       *
       *  1. Цена НИЖЕ порога — согласование невозможно, показываем пояснение.
       *  2. Цена ВЫШЕ порога + галочка СНЯТА — отчёт уйдёт сразу в ТО, объясняем это.
       *  3. Цена ВЫШЕ порога + галочка СТОИТ — выбор получателей и предпросмотр письма.
       *
       * Раньше было жёстко: до порога — «сразу в Готовим», после — «выбирайте получателя»,
       * и отказаться было нельзя. Теперь порог лишь открывает ВОЗМОЖНОСТЬ, решает РП.
       */
      const toBlock = need
        ? ('<div class="rp-calc-mail-preview__to">' +
            '<label class="rp-calc-approve-toggle">' +
              '<input type="checkbox" data-approve-flag' + (state.wantApproval ? ' checked' : '') + '>' +
              '<span class="rp-calc-approve-toggle__box" aria-hidden="true"></span>' +
              '<span class="rp-calc-approve-toggle__text">' +
                '<b>Отправить на согласование директору</b>' +
                '<span class="rp-calc-approve-toggle__hint">Цена без НДС ' + esc(fmtMoney(noVat)) +
                ' выше порога ' + esc(fmtMoney(directorThreshold())) +
                '. Без галочки отчёт уйдёт сразу в ТО, минуя директора.</span>' +
              '</span>' +
            '</label>' +
            '<div data-approve-recipients' + (state.wantApproval ? '' : ' hidden') + '>' +
              '<div class="rp-calc-mail-preview__to-head">Кому на согласование' +
              '<span class="rp-calc-mail-preview__to-hint">достаточно согласия любого одного</span></div>' +
              '<div class="rp-calc-mail-preview__to-list">' +
              APPROVAL_RECIPIENTS.map(function (r) {
                const on = selectedRecipients().indexOf(r.code) >= 0;
                return '<label class="rp-calc-mail-preview__to-item' + (on ? ' is-on' : '') + '" title="' + esc(r.label) + '">' +
                  '<input type="checkbox" data-rcpt="' + r.code + '"' + (on ? ' checked' : '') + '>' +
                  '<span class="rp-calc-mail-preview__chip">' + esc(r.label) + '</span></label>';
              }).join('') +
              '</div>' +
              '<div class="rp-calc-mail-preview__to-warn" hidden>Выберите хотя бы одного получателя</div>' +
            '</div>' +
          '</div>')
        : ('<div class="rp-calc-mail-preview__skip">Согласование не требуется: цена без НДС ' +
            esc(fmtMoney(noVat)) + ' ниже порога ' + esc(fmtMoney(directorThreshold())) +
            '. Тендер сразу уйдёт в «Готовим», письмо не отправляется.</div>');
      overlay.innerHTML =
        '<div class="rp-calc-mail-preview__bar">' +
        '<div><strong>Предпросмотр письма директору</strong>' +
        '<div class="muted" style="font-size:12px;margin-top:2px">Так письмо уйдёт на почту. Проверьте и подтвердите.</div></div>' +
        '<div class="rp-calc-mail-preview__acts">' +
        '<button type="button" class="btn ghost" data-mail-prev="back">Назад · править</button>' +
        '<button type="button" class="btn primary" data-mail-prev="ok">' +
        (state.demo ? 'ОК (демо)'
          : (approvalWanted() ? 'ОК · отправить на согласование' : 'ОК · завершить просчёт')) + '</button>' +
        '</div></div>' +
        toBlock +
        '<iframe class="rp-calc-mail-preview__frame" title="Предпросмотр письма"></iframe>';
      document.body.appendChild(overlay);
      document.body.style.overflow = 'hidden';
      const frame = overlay.querySelector('.rp-calc-mail-preview__frame');
      function paintFrame() {
        if (!frame) return;
        const html = buildHtml();
        try { frame.srcdoc = html; } catch (_) {
          const doc = frame.contentDocument || frame.contentWindow.document;
          doc.open(); doc.write(html); doc.close();
        }
      }
      paintFrame();

      if (need) {
        // Галочка «отправить на согласование» — решение РП (23.10.2026).
        // Снята → отчёт уходит сразу в ТО; блок выбора получателей скрывается,
        // а кнопка и предпросмотр письма перерисовываются под новое решение.
        const flag = overlay.querySelector('[data-approve-flag]');
        const rcptBox = overlay.querySelector('[data-approve-recipients]');
        if (flag) {
          flag.addEventListener('change', function () {
            state.wantApproval = !!flag.checked;
            if (rcptBox) rcptBox.hidden = !state.wantApproval;
            const okBtn = overlay.querySelector('[data-mail-prev="ok"]');
            if (okBtn) {
              okBtn.textContent = approvalWanted()
                ? 'ОК · отправить на согласование'
                : 'ОК · завершить просчёт';
            }
            overlay.querySelectorAll('[data-rcpt]').forEach(function (cb) {
              cb.disabled = !state.wantApproval;
            });
            paintFrame();
          });
        }
        overlay.querySelectorAll('[data-rcpt]').forEach(function (cb) {
          cb.addEventListener('change', function () {
            const on = [];
            overlay.querySelectorAll('[data-rcpt]').forEach(function (x) {
              if (x.checked) on.push(x.getAttribute('data-rcpt'));
              const lbl = x.closest('.rp-calc-mail-preview__to-item');
              if (lbl) lbl.classList.toggle('is-on', x.checked);
            });
            state.approvalRecipients = on;
            const warn = overlay.querySelector('.rp-calc-mail-preview__to-warn');
            if (warn) warn.hidden = on.length > 0;
            paintFrame();
          });
        });
      }

      function closeMailPreview() {
        overlay.remove();
        if (!document.querySelector('.cr-m-overlay.cr-m-overlay--visible')) {
          document.body.style.overflow = '';
        }
      }

      overlay.querySelector('[data-mail-prev="back"]').addEventListener('click', function () {
        closeMailPreview();
      });
      overlay.querySelector('[data-mail-prev="ok"]').addEventListener('click', function () {
        // Получателей требуем ТОЛЬКО если РП выбрал согласование. Без галочки
        // список не нужен — отчёт идёт прямо в ТО (23.10.2026).
        if (approvalWanted() && selectedRecipients().length === 0) {
          const warn = overlay.querySelector('.rp-calc-mail-preview__to-warn');
          if (warn) warn.hidden = false;
          return;
        }
        overlay.remove();
        if (!document.querySelector('.cr-m-overlay.cr-m-overlay--visible')) {
          document.body.style.overflow = '';
        }
        if (state.demo) {
          toast('Демо', 'Письмо подтверждено (без отправки)', 'ok');
          return;
        }
        save(true);
      });
    }

    /* ── Кто пишет в ЛИЧНЫЙ черновик, а не в финал (27.11.2026) ───────────
     * Соисполнитель (Денис) открыл просчёт и правил смету. «Сохранить»
     * уходило в ПУТ /rp-review финального отчёта — сервер отвечал 403
     * (need_override), потому что финал принадлежит владельцу. Правильный
     * путь для участника — /rp-review/my-draft: личная копия, которую потом
     * можно перенести в финал через import-draft.
     *
     * Логика — в модульной isDraftOnlyState() выше: renderShell вызывается
     * ДО createSession, и локальная функция была бы не видна (баг 27.11.2026).
     */
    function isDraftOnly() {
      return isDraftOnlyState(state);
    }

    /** Черновик: report_json + деньги + служебные поля, без финализации. */
    function saveAsDraft(opts) {
      if (!state.tender || !state.tender.id) {
        toast('Ошибка', 'Нет ID тендера', 'err');
        return;
      }
      const urgent = !!(opts && opts.urgent);
      let body;
      try {
        body = buildPayload(false);
      } catch (e) {
        toast('Ошибка', humanizeCalcError(e, 'Не удалось собрать черновик'), 'err');
        return;
      }
      state.busy = true;
      paintSaveIndicator('Сохранение черновика…', 'busy');
      paint();
      const payload = {
        phase: 'calc',
        draft_json: {
          ...(body.report_json || {}),
          work_price: body.work_price != null ? body.work_price : null,
          saved_as: 'participant_draft',
        },
        status: 'working',
        expected_updated_at: state.myDraftUpdatedAt || undefined,
      };
      // ── Черновик участника: через `api()`, а не `API` (02.12.2026) ──────
      // Здесь стояло `API.saveRpMyDraft(...)` — а `API` в этом модуле не
      // существует: правильное имя — `api()` (хелпер, возвращающий
      // `window.AsgardRegistryApi`). Каждое автосохранение просчёта у
      // соисполнителя падало с `ReferenceError: API is not defined` —
      // Денис заполнил смету, вышел и потерял всё, а в интерфейсе висело
      // «Ошибка. Не удалось выполнить».
      //
      // Если реестрового API нет (старая сборка), сохраняем прямым PUT —
      // терять работу из-за отсутствия хелпера нельзя.
      const A = api();
      const savePromise = (A && typeof A.saveRpMyDraft === 'function')
        ? A.saveRpMyDraft(state.tender.id, payload, { keepalive: urgent })
        : fetch('/api/tenders/' + state.tender.id + '/rp-review/my-draft', {
          method: 'PUT',
          headers: {
            Authorization: 'Bearer ' + authToken(),
            'Content-Type': 'application/json',
            Accept: 'application/json'
          },
          body: JSON.stringify(payload),
          keepalive: urgent
        }).then(function (r) {
          return r.json().then(function (d) {
            if (!r.ok) throw new Error(d.error || d.message || ('HTTP ' + r.status));
            return d;
          });
        });
      savePromise.then(function (d) {
        state.busy = false;
        if (d && d.draft && d.draft.updated_at) state.myDraftUpdatedAt = d.draft.updated_at;
        // Отпечаток — только после успеха: иначе автосохранение решит,
        // что данные в базе, и промолчит при сбое.
        markCalcSaved();
        clearCalcStash();
        paintSaveIndicator('Черновик сохранён', 'ok');
        toast('Сохранено', 'Ваш черновик сохранён. Владелец просчёта увидит его и сможет перенести в финал.', 'ok');
        paint();
      }).catch(function (e) {
        state.busy = false;
        const msg = humanizeCalcError(e, 'Не удалось сохранить черновик');
        paintSaveIndicator('Не сохранено', 'err');
        toast('Ошибка', msg, 'err');
        try { paint(); } catch (_) { /* не маскируем ошибку сохранения */ }
      });
    }

    function save(finalize, opts) {
      if (state.demo) return;
      if (!state.tender || !state.tender.id) {
        toast('Ошибка', 'Нет ID тендера', 'err');
        return;
      }
      // Финализацию и обычное сохранение делает только владелец. Участник
      // идёт в личный черновик — иначе 403 и потерянная работа.
      if (isDraftOnly() || (opts && opts.asDraft)) {
        return saveAsDraft(opts);
      }
      const auto = !!(opts && opts.auto);
      const urgent = !!(opts && opts.urgent);
      let body;
      try {
        body = buildPayload(finalize);
      } catch (e) {
        toast('Ошибка', humanizeCalcError(e, 'Не удалось собрать просчёт'), 'err');
        return;
      }
      state.busy = true;
      if (!auto) {
        try { paint(); } catch (_) { /* индикатор busy не критичен */ }
      } else paintSaveIndicator('Сохранение…', 'busy');
      if (urgent) body.__keepalive = true;
      saveRpReview(state.tender.id, body).then(function (d) {
        if (d.review) state.review = d.review;
        return pushNormFeedbackFromSmeta().then(function (normRes) {
          if (normRes && normRes.message) {
            toast('Нормы', normRes.message, 'ok');
            captureNormTraceBaseline();
          }
          return d;
        }).catch(function (ne) {
          if (!auto) toast('Нормы', ne.message || 'Не удалось обновить норму', 'err');
          return d;
        });
      }).then(function (d) {
        if (!d) return;
        if (auto) {
          state.busy = false;
          // Только после фактического ответа сервера, иначе автосохранение
          // посчитает правки уже записанными и промолчит.
          markCalcSaved();
          clearCalcStash();
          paintSaveIndicator('Черновик сохранён', 'ok');
          if (autosaveIndicatorTimer) clearTimeout(autosaveIndicatorTimer);
          autosaveIndicatorTimer = setTimeout(function () { paintSaveIndicator('', ''); }, 4000);
          return;
        }
        // D-347: текст тоста врал. При финализации он ВСЕГДА писал «Просчёт ушёл
        // директору», даже когда согласование не запрашивали и отчёт по факту уходил
        // сразу в ТО. РП видел «ушёл директору» и шёл выяснять, почему директор ждёт.
        // Теперь говорим по фактическому исходу (см. request_director_approval).
        let okTitle = 'Сохранено';
        let okMsg = 'Черновик просчёта сохранён';
        if (finalize) {
          okTitle = 'Отправлено';
          okMsg = approvalWanted()
            ? 'Просчёт отправлен директору на согласование'
            : 'Просчёт завершён и ушёл в ТО (согласование не требуется)';
        }
        toast(okTitle, okMsg, 'ok');
        if (typeof state.onRefresh === 'function') {
          try { state.onRefresh(); } catch (_) { /* ignore */ }
        }
        if (finalize) { stopCalcAutosave(); hideModal(); }
        else paint();
      }).catch(function (e) {
        if (auto) {
          state.busy = false;
          // Конфликт optimistic lock на автосейве не спамим тостом — показываем в индикаторе.
          paintSaveIndicator('Не сохранено: ' + humanizeCalcError(e, 'ошибка'), 'err');
          return;
        }
        toast('Ошибка', humanizeCalcError(e, 'Не удалось сохранить'), 'err');
      }).finally(function () {
        state.busy = false;
        if (!finalize && !auto) {
          try { paint(); } catch (_) { /* данные уже на сервере — экран обновится при следующем открытии */ }
        }
      });
    }

    captureNormTraceBaseline();

    return {
      state: state,
      paint: paint,
      bind: bind,
      recalc: recalc,
      applyNormPreview: applyNormPreview,
      // open() живёт СНАРУЖИ createSession — без экспорта автосейв
      // падал с ReferenceError: startCalcAutosave is not defined (03.12.2026).
      startCalcAutosave: startCalcAutosave,
      stopCalcAutosave: stopCalcAutosave,
      restoreCalcStash: restoreCalcStash,
      flushCalcSave: flushCalcSave,
      save: save
    };
  }

  /* ── public API ────────────────────────────────────────── */

  function open(tender, pms, onRefresh, opts) {
    opts = opts || {};
    tender = tender || {};
    const session = createSession({
      tender: tender,
      pms: pms || [],
      onRefresh: onRefresh,
      tab: opts.tab || 'inputs',
      demo: false,
      embedded: false,
      estimate: null,
      files: { estimate: null, tkp: null, report: null },
      readOnly: opts.readOnly,
      role: opts.role,
      directorThreshold: opts.directorThreshold
    });
    activeRpCalcSession = session;

    showModal({
      title: 'Просчёт',
      subtitle: tender.customer_name || '',
      icon: '🧮',
      html: '<div class="rp-calc-modal"><p class="muted" style="padding:24px">Загрузка просчёта…</p></div>',
      wide: true,
      fullscreen: true,
      onMount: function () {
        if (!tender.id) {
          toast('Ошибка', 'Не указан тендер', 'err');
          return;
        }
        loadRpReview(tender.id).then(function (d) {
          if (d.tender) Object.assign(session.state.tender, d.tender);
          session.state.review = d.review || null;
          // Флаги прав приходят НА ВЕРХНЕМ уровне ответа, а не внутри review
          // (pm-duty.js: final_owner_user_id, is_final_owner, is_real_final_owner,
          // can_finalize). Без этого мержа autosaveAllowed() всегда видел
          // undefined и автосохранение не работало ни у кого — РП терял правки.
          if (session.state.review) {
            session.state.review.is_final_owner = !!d.is_final_owner;
            session.state.review.is_real_final_owner = !!d.is_real_final_owner;
            session.state.review.can_finalize = !!d.can_finalize;
            if (d.final_owner_user_id != null) session.state.review.final_owner_user_id = d.final_owner_user_id;
            if (d.final_owner_name) session.state.review.final_owner_name = d.final_owner_name;
          }
          // Порог согласования приходит с бэкенда — фронт больше не хардкодит 10 млн (D-185).
          if (d.director_threshold != null) {
            const th = Number(d.director_threshold);
            if (Number.isFinite(th) && th > 0) session.state.directorThreshold = th;
          }
          const rj = parseReportJson(d.review && d.review.report_json);
          // ── Личный черновик участника (27.11.2026) ────────────────────────
          // Если пользователь не владелец фазы, его правки живут в my-draft.
          // Подгружаем их и показываем вместо финального отчёта — иначе он
          // видит чужую смету и не понимает, где его работа.
          if (!session.state.review || !session.state.review.is_real_final_owner) {
            // Промисом, а не await: loadRpReview().then(...) — не async-функция.
            try {
              // ── Загрузка черновика через `api()` (02.12.2026) ────────────
              // Тут стояло `API.loadRpMyDraft` — `API` не существует, поэтому
              // у соисполнителя НЕ только не сохранялся черновик, но и не
              // подгружался: он открывал просчёт и видел чужую финальную
              // смету вместо своей работы.
              const A2 = api();
              const maybe = (A2 && typeof A2.loadRpMyDraft === 'function')
                ? A2.loadRpMyDraft(tender.id, 'calc')
                : null;
              if (maybe && typeof maybe.then === 'function') {
                maybe.then(function (draft) {
                  if (draft && draft.draft && draft.draft.draft_json) {
                    const dj = draft.draft.draft_json;
                    if (dj.asgard_smeta) {
                      // ── ЧС: черновик НЕ должен стирать состав из карточки ──
                      // Этот промис резолвится ПОСЛЕ синхронного блока ниже, где
                      // в смету уже перенесены бригада и срок из карточки.
                      // Раньше здесь стояло голое `Object.assign({}, dj.asgard_smeta)`:
                      // оно перекрывало перенос целиком, и РП видел в просчёте не
                      // свои 5 слесарей / 9 дней, а старые 4 / 6 из черновика —
                      // выглядело как «всё слетело» (#2231, 04.12.2026).
                      // Теперь: берём смету черновика, но состав и срок из
                      // карточки накатываем ПОВЕРХ — карточка свежее.
                      session.state.estimate = Object.assign({}, dj.asgard_smeta);
                      session.state.smetaFromDraft = true;
                      try {
                        if (typeof session.applyCardCrew === 'function') {
                          session.applyCardCrew();
                        }
                        // Пересчёт обязателен: состав и срок уже из карточки,
                        // а totals остались от сметы черновика — без этого
                        // экран показал бы новые часы со старыми деньгами.
                        session.state.estimate = ensureEstimate(session.state.estimate);
                      } catch (_) { /* перенос не критичен */ }
                      if (typeof session.paint === 'function') session.paint();
                    }
                    session.state.myDraftUpdatedAt = draft.draft.updated_at || null;
                    session.state.loadedDraft = true;
                  }
                }).catch(function () { /* черновика нет — работаем с финалом */ });
              }
            } catch (_) { /* черновика нет */ }
          }
          // Смету берём только «настоящую»: (1) уже сохранённую в отчёте, (2) из снимка анализа
          // (закрытие анализа переносит туда asgard_smeta). Дефолтный скелет НЕ сеем — иначе
          // у всех карточек одна и та же сумма (см. renderSmetaNeededBanner).
          const seed = rj.asgard_smeta || null;
          const seedOk = !!(seed && seed.template === 'asgard_v1' && Array.isArray(seed.rows) && seed.rows.length);
          // Страховка от «пустого просчёта»: сметы нет ни в отчёте, ни в снимке
          // анализа — считать нечего, значит показываем анализ, а не скелет формы
          // с DEFAULT_PARAMS (3 слесаря, 10 суток). Иначе пользователь видит
          // рабочие поля с выдуманными числами и читает это как просчёт.
          // ── Просчёт больше не «выбрасывает» в анализ (21.11.2026) ────────
          // Раньше при отсутствии готовой сметы просчёт принудительно открывал
          // АНАЛИЗ. РП с вкладки «Просчёты» нажимал «Отчёт» — и снова попадал
          // в анализ, хотя тот уже закрыт (замкнутый круг, жалоба РП).
          //
          // Правильно: режим выбрал сам человек. Хочет считать — открываем
          // просчёт и подтягиваем данные из карточки анализа (объёмы, бригаду,
          // МТР). Пустая форма без данных остаётся честно пустой и объясняет,
          // что заполнять — баннер уже это делает.
          if (!seedOk && opts.mode !== 'calc') {
            const snap = (d.analysis_snapshot && d.analysis_snapshot.asgard_smeta)
              || (rj.analysis_snapshot && rj.analysis_snapshot.asgard_smeta)
              || null;
            const hasCardData = (Array.isArray(rj.dv_positions) && rj.dv_positions.length > 0)
              || !!(rj.analysis_crew && Array.isArray(rj.analysis_crew.roles) && rj.analysis_crew.roles.length);
            if (!snap && !hasCardData && window.AsgardRpReviewModal) {
              hideModal();
              window.AsgardRpReviewModal.open(tender, pms || [], onRefresh || function () {},
                { mode: 'analysis' });
              return;
            }
          }
          session.state.analysisSmeta = (d.analysis_snapshot && d.analysis_snapshot.asgard_smeta)
            || (rj.analysis_snapshot && rj.analysis_snapshot.asgard_smeta)
            || null;
          session.state.smetaReady = seedOk;
          // ── Данные карточки анализа в просчёт (21.11.2026) ──────────────
          // РП заполнил объёмы, бригаду, заезды и МТР в карточке — здесь они
          // должны быть уже внутри, без нажатия «взять расчёт из анализа».
          // Иначе он листает вниз, видит пустые поля и думает, что данные
          // потерялись. Просчёт — продолжение карточки, а не отдельный ввод.
          session.state.cardData = {
            dv_positions: Array.isArray(rj.dv_positions) ? rj.dv_positions : [],
            analysis_crew: rj.analysis_crew || null,
            visit_plan: rj.visit_plan || null,
            mtr: Array.isArray(rj.mtr_suggestions) ? rj.mtr_suggestions
              : (Array.isArray(rj.mtr) ? rj.mtr : []),
            work_days: rj.calc_plan && Array.isArray(rj.calc_plan) && rj.calc_plan[0]
              ? Number(rj.calc_plan[0].work_days) || null : null,
            // Категория объекта из анализа: от неё зависит ставка смены.
            // Без неё смета возьмёт дефолт из кода (5500), и ФОТ разойдётся
            // с тарифной сеткой. Три источника по порядку: report_json,
            // снимок анализа из ответа (`d`), снимок внутри rj. При закрытом
            // анализе `rj` часто пуст, а категория есть только в снимке.
            site_category: rj.site_category
              || (d.analysis_snapshot && d.analysis_snapshot.site_category)
              || (rj.analysis_snapshot && rj.analysis_snapshot.site_category)
              || null
          };
          session.state.estimate = ensureEstimate(seed || {
            meta: {
              customer: session.state.tender.customer_name || '',
              object: session.state.tender.object_name || '',
              title: 'Просчёт',
              executor: 'ООО «АСГАРД-Сервис»'
            }
          });
          if (!session.state.estimate.meta.norm_trace && rj.ai_meta && rj.ai_meta.norm_trace) {
            session.state.estimate.meta = session.state.estimate.meta || {};
            session.state.estimate.meta.norm_trace = rj.ai_meta.norm_trace;
          }
          // Переносим данные карточки в смету сразу: объёмы, бригада, заезды,
          // МТР. Так просчёт открывается «уже заполненным» — РП продолжает
          // считать, а не вводит всё заново.
          try {
            const cd = session.state.cardData || {};
            if (cd.dv_positions.length) {
              session.state.estimate.dv_positions = cd.dv_positions;
            }
            /**
             * Перенос состава и срока из карточки анализа в смету.
             *
             * Вынесено в отдельную функцию, потому что вызывать её надо ДВА
             * раза: сразу при открытии и ПОВТОРНО после асинхронной подгрузки
             * личного черновика. Раньше черновик приходил вторым и своим
             * `Object.assign({}, dj.asgard_smeta)` затирал уже перенесённый
             * состав — РП видел в просчёте числа не из карточки (#2231, 04.12).
             *
             * Источник истины — карточка: если РП расставил 5 слесарей и 9
             * дней, смета обязана взять именно их, а не базовую бригаду
             * crew-plan и не пересчитанный срок.
             */
            session.applyCardCrew = function () {
              const est = session.state.estimate;
              if (!est) return;
              const crew0 = (session.state.cardData || {}).analysis_crew;
              if (crew0 && Array.isArray(crew0.roles) && crew0.roles.length) {
                est.crew = crew0.roles.map(function (r) {
                  return {
                    role_code: r.role_code || r.code,
                    role: r.role || r.label,
                    count: Number(r.count) || 1,
                    shifts_per_day: r.shifts_per_day || null
                  };
                });
                est.params = est.params || {};
                if (Number(crew0.work_days) > 0) est.params.work_days = Number(crew0.work_days);
                if (Number(crew0.shifts_per_day) > 0) est.params.shifts_per_day = Number(crew0.shifts_per_day);
                // Срок задан РП руками — смета не имеет права пересчитывать его
                // из человеко-часов. Без этой версии deriveWorkDaysFromWorks
                // подменяла 9 дней на 6 (600 чел·ч / (4 чел × 20,25 ч)),
                // и в просчёте стоял срок, которого РП не задавал.
                if (Number(crew0.work_days) > 0) est.calc_formula_version = 2;
              }
            };
            const crew = cd.analysis_crew;
            if (crew) session.applyCardCrew();
            if (cd.visit_plan && Number(cd.visit_plan.trip_count) > 0) {
              session.state.estimate.params = session.state.estimate.params || {};
              session.state.estimate.params.trip_count = Number(cd.visit_plan.trip_count);
            }
            if (cd.visit_plan && Array.isArray(cd.visit_plan.visits) && cd.visit_plan.visits.length) {
              session.state.estimate.visits_work = cd.visit_plan.visits;
            }
            // ── Бригада на заезд доезжает до денег (01.12.2026) ───────────
            // Раньше здесь копировались только общий состав и окна заездов:
            // `analysis_crew.visits[]` (правка РП по каждому выезду) терялась,
            // и просчёт «вёз» всех в каждый заезд, а ФОТ считал одной
            // бригадой за весь срок. Теперь, если состав по заездам задан
            // руками, он уходит в `visits_work` вместе с окнами: смета
            // берёт людей заезда, а не сумму общего состава.
            const crewByVisit = (Array.isArray(crew && crew.visits)) ? crew.visits : [];
            const planVisits = (cd.visit_plan && Array.isArray(cd.visit_plan.visits))
              ? cd.visit_plan.visits : [];
            if (crewByVisit.length && planVisits.length) {
              const dayCount = function (a, b) {
                const s = String(a || '').slice(0, 10);
                const e = String(b || '').slice(0, 10) || s;
                if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || !/^\d{4}-\d{2}-\d{2}$/.test(e)) return 0;
                const t1 = Date.parse(s + 'T00:00:00Z');
                const t2 = Date.parse(e + 'T00:00:00Z');
                if (!isFinite(t1) || !isFinite(t2) || t2 < t1) return 0;
                return Math.round((t2 - t1) / 86400000) + 1;
              };
              const out = [];
              planVisits.forEach(function (v, vi) {
                if (!v) return;
                const vid = v.id != null ? String(v.id) : null;
                const lbl = String(v.label || '').trim();
                const hit = crewByVisit.find(function (m) {
                  return m && ((vid && String(m.id) === vid)
                    || (lbl && String(m.label || '').trim() === lbl));
                });
                const roles = (hit && Array.isArray(hit.roles)) ? hit.roles : [];
                if (!roles.length) return;
                const crewList = roles.map(function (r) {
                  return {
                    role_code: String((r && (r.role_code || r.code)) || '').toLowerCase(),
                    count: Math.max(0, Math.round(Number(r && r.count) || 0)),
                    shifts_per_day: Number(r && r.shifts_per_day) > 0 ? Number(r.shifts_per_day) : null
                  };
                }).filter(function (c) { return c.role_code && c.count > 0; });
                if (!crewList.length) return;
                const producers = crewList.filter(function (c) {
                  return ['itr', 'safety', 'pto'].indexOf(c.role_code) < 0;
                }).reduce(function (s, c) { return s + c.count; }, 0);
                const days = dayCount(v.period_start, v.period_end);
                out.push({
                  id: vid || ('v' + (vi + 1)),
                  label: lbl || ('Заезд ' + (vi + 1)),
                  people: producers > 0 ? producers
                    : crewList.reduce(function (s, c) { return s + c.count; }, 0),
                  work_days: days > 0 ? days : (Number(v.work_days) > 0 ? Number(v.work_days) : 0),
                  crew: crewList,
                  crew_source: 'rp'
                });
              });
              if (out.length) session.state.estimate.visits_work = out;
            }
            if (cd.mtr.length) {
              session.state.estimate.mtr = cd.mtr;
            }
            // Пересчёт после переноса: иначе visits_work/crew уже в estimate,
            // а totals ещё от старого ensureEstimate — РП видит чужие цифры.
            try {
              session.state.estimate = ensureEstimate(session.state.estimate);
            } catch (_) { /* оставим как есть — форма всё равно откроется */ }

            // ── Ставки из тарифной сетки по категории объекта (22.11.2026) ──
            // До этого просчёт брал rate_worker/rate_master из дефолтов в коде
            // (5500/7000) независимо от объекта: категория ни на что не влияла.
            // Теперь запрашиваем ставки у сервера по категории из анализа.
            //
            // БАГ 03.12.2026: здесь стояло `tenderId`, которого в open() нет
            // (есть `tender.id`). На любой карточке с site_category (у
            // Газпромнефть-СМ №1403 — ground) летел ReferenceError. Его
            // глотал catch ниже, ставки не подтягивались, а если ошибка
            // всплывала выше — тост ui.js превращал английский текст в
            // бессмысленное «Не удалось выполнить».
            if (cd.site_category && tender && tender.id) {
              fetch('/api/tenders/' + tender.id + '/rate-basis', {
                headers: { Authorization: 'Bearer ' + authToken() }
              }).then(function (rr) {
                return rr.ok ? rr.json() : null;
              }).then(function (rb) {
                if (!rb) return;
                session.state.rateBasis = rb;
                session.state.estimate.params = session.state.estimate.params || {};
                const p = session.state.estimate.params;
                if (Number(rb.rate_worker) > 0) p.rate_worker = Number(rb.rate_worker);
                if (Number(rb.rate_master) > 0) p.rate_master = Number(rb.rate_master);
                if (Number(rb.rate_itr) > 0) p.rate_itr = Number(rb.rate_itr);
                if (rb.category) p.site_category = rb.category;
                // Метка источника хранится В ПАРАМЕТРАХ сметы, а не только в
                // state: paint() пересобирает разметку из estimate, и подпись
                // «тарифная сетка» иначе оставалась пустой.
                p.rate_source_label = (rb.category_label || rb.category || '')
                  + ' · ' + (rb.source === 'field_tariff_grid' ? 'тарифная сетка' : 'дефолт');
                try {
                  session.state.estimate = ensureEstimate(session.state.estimate);
                  if (typeof session.paint === 'function') session.paint();
                } catch (_) { /* перерисовка не критична */ }
              }).catch(function () { /* сеть — остаются дефолты */ });
            }
          } catch (_) { /* перенос не критичен: форма откроется пустой, но честной */ }
          if (session.state.estimate.meta && session.state.estimate.meta.norm_trace) {
            try {
              session.state.normTraceBaseline = JSON.parse(JSON.stringify(session.state.estimate.meta.norm_trace));
            } catch (_) { /* ignore */ }
          }
          session.state.files = {
            estimate: d.estimate_file || null,
            tkp: d.tkp_file || null,
            report: d.report_file || null
          };
          session.state.tenderFiles = Array.isArray(d.tender_files) ? d.tender_files : [];
          // Снимок анализа РП — для кнопки «Открыть анализ (просмотр)».
          session.state.analysisSnapshot = d.analysis_snapshot || rj.analysis_snapshot || null;
          // Черновики привлечённых РП — хозяин фазы видит и берёт в финал.
          session.state.teamDrafts = Array.isArray(d.team_drafts) ? d.team_drafts : [];
          session.state.collaborators = Array.isArray(d.collaborators) ? d.collaborators : [];
          // Отрисовка отдельно от загрузки: если bind/paint упадёт, карточка
          // уже с данными — не валим весь open одним красным тостом.
          try {
            session.paint();
          } catch (paintErr) {
            console.warn('[rp-calc] paint failed', paintErr);
            toast('Просчёт', humanizeCalcError(paintErr, 'Карточка открыта, но часть экрана не собралась'), 'warn');
          }
          // ── Восстановить несохранённое после F5/деплоя (01.12.2026) ────
          // БАГ 03.12.2026: restoreCalcStash/startCalcAutosave/flushCalcSave
          // живут ВНУТРИ createSession. open() снаружи вызывал их по имени —
          // ReferenceError → тост «Сбой скрипта просчёта» при живой карточке.
          try {
            if (typeof session.restoreCalcStash === 'function' && session.restoreCalcStash()) {
              session.paint();
            }
          } catch (_) { /* нет доступа */ }
          if (typeof session.startCalcAutosave === 'function') session.startCalcAutosave();
          if (!window.__rpCalcLeaveHooked) {
            window.__rpCalcLeaveHooked = true;
            window.addEventListener('beforeunload', function () {
              const s = activeRpCalcSession;
              if (s && typeof s.flushCalcSave === 'function') s.flushCalcSave();
            });
            document.addEventListener('visibilitychange', function () {
              if (document.visibilityState !== 'hidden') return;
              const s = activeRpCalcSession;
              if (s && typeof s.flushCalcSave === 'function') s.flushCalcSave();
            });
            // Закрытие крестиком/Esc/подложкой идёт мимо hideModal —
            // ловим общий сигнал из ui.js (01.12.2026).
            document.addEventListener('asgard:modal-closing', function () {
              const s = activeRpCalcSession;
              if (s && typeof s.flushCalcSave === 'function') s.flushCalcSave();
            });
          }
        }).catch(function (e) {
          console.warn('[rp-calc] open failed', e);
          toast('Ошибка', humanizeCalcError(e, 'Не удалось загрузить просчёт'), 'err');
        });
      }
    });
  }

  function openDemo(containerEl) {
    const tender = demoTender();
    const files = demoFiles();
    const estimate = demoEstimate(tender);
    const embedded = !!(containerEl && containerEl.nodeType === 1);

    const session = createSession({
      tender: tender,
      estimate: estimate,
      files: files,
      demo: true,
      embedded: embedded,
      tab: 'inputs',
      review: {
        decision: 'submit',
        work_price: estimate.totals && estimate.totals.price_no_vat,
        report_json: {
          mode: 'calc',
          asgard_smeta: estimate,
          cost_without_vat: estimate.totals && estimate.totals.cost
        }
      }
    });

    if (embedded) {
      containerEl.setAttribute('data-rp-calc-host', '1');
      session.state.hostEl = containerEl;
      session.paint();
      return session;
    }

    showModal({
      title: 'Просчёт (демо)',
      subtitle: tender.customer_name,
      icon: '🧮',
      html: renderShell(session.state),
      wide: true,
      fullscreen: true,
      onMount: function () {
        session.state.root = document.querySelector('[data-rp-calc-root]');
        session.bind();
      }
    });
    return session;
  }

  window.AsgardRpCalc = window.AsgardRpCalc || {};
  window.AsgardRpCalc.applyNormPreview = function (payload) {
    if (activeRpCalcSession && typeof activeRpCalcSession.applyNormPreview === 'function') {
      activeRpCalcSession.applyNormPreview(payload);
      return;
    }
    toast('Просчёт', 'Откройте карточку просчёта, чтобы перенести норму', 'err');
  };

  // Тест-хук: рендер вкладки «Объёмы» без открытия модалки. Нужен, чтобы
  // проверять таблицу, правку на месте и отсутствие карточек в CI
  // (tests/ui-calc-dv-table.test.js). Поведения не меняет.
  function __renderDvForTest(state) {
    return renderDv(state || {});
  }

  return {
    open: open,
    openDemo: openDemo,
    buildEmailPreviewHtml: buildEmailPreviewHtml,
    renderSmetaTableHtml: renderSmetaTableHtml,
    __renderDvForTest: __renderDvForTest,
    // ── Состояние просчёта для живых проверок (01.12.2026) ──────────────
    // Нужен, чтобы живой прогон на клоне видел, что именно ушло в смету:
    // число выездов, разрез по заездам и состав бригады каждого. Без этого
    // «просчёт увидел карточку» проверялось только глазами.
    __stateForTest: function () { return activeRpCalcSession && activeRpCalcSession.state ? activeRpCalcSession.state : null; }
  };
})();
