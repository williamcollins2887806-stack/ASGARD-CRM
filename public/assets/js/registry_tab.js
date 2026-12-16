/**
 * Registry tab — unified TO tender spreadsheet (#/tenders → Реестр)
 * Action rows highlighted in-place; column sort with reset; default sort: action-first then deadline
 */
window.AsgardRegistryTab = (function () {
  // D-246: guard на этапе загрузки модуля — не падать ReferenceError'ом
  // (уходил в /api/client-errors от YandexBot, 20.28.31). Если зависимости ещё не подняты,
  // модуль не активируется, а не рушит страницу.
  if (typeof window.AsgardUI === 'undefined' || typeof window.AsgardRegistryApi === 'undefined') {
    console.error('[registry] AsgardRegistryTab: AsgardUI/AsgardRegistryApi missing — модуль не активирован');
    return { mount: function () {}, unmount: function () {} };
  }
  const { esc, showModal, hideModal } = AsgardUI;
  const _uiToast = AsgardUI.toast;
  /** Compat: toast(msg, 'err'|'ok'|'warn') — AsgardUI expects (title, msg, type). */
  function toast(a, b, c) {
    if (b === 'err' || b === 'ok' || b === 'warn') {
      const title = b === 'err' ? 'Ошибка' : b === 'warn' ? 'Внимание' : 'Готово';
      return _uiToast(title, a, b);
    }
    return _uiToast(a, b || '', c || 'ok');
  }
  const API = AsgardRegistryApi;
  const M = () => window.AsgardMoney;
  const timers = {};
  let mountEl = null;
  let state = {
    subtab: 'registry', period: 'current', burnOnly: false, statusFilter: '',
    searchQ: '', searchInput: '', limit: 1000, sortKey: null, sortDir: 1,
    hideOthers: false, hideOthersUserId: null,
    periodFilter: null,
    archiveSearch: null,
    colFilters: { id: '', customer_name: '', tender_title: '', created_by_name: '', created_at: '', docs_deadline: '' }
  };
  let periodWidget = null;
  let onRefreshCb = null;
  let onOpenWinCb = null;
  let onClearBurnCb = null;
  let onOpenArchiveCb = null;
  let pmsCache = [];
  let toUsersCache = [];
  let rowsCache = [];
  let clickBound = false;
  let deepLinkHandled = false;
  let dutyInfo = null;
  let outcomeQueueItems = [];
  let outcomeQueueExpanded = false;
  const STALE_MS = 62 * 24 * 60 * 60 * 1000;

  const DUTY_VIEW_ROLES = ['TO', 'HEAD_TO', 'ADMIN', 'PM', 'HEAD_PM', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV'];
  const DUTY_ASSIGN_ROLES = ['ADMIN', 'TO', 'HEAD_TO', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV'];

  function dutyUser() {
    try {
      return JSON.parse(localStorage.getItem('asgard_user') || '{}');
    } catch (_) { return {}; }
  }

  function userCanDuty(roles) {
    const u = dutyUser();
    if (!u || !u.role) return false;
    if (u.role === 'ADMIN') return true;
    const rs = (window.AsgardAuth && typeof AsgardAuth.normalizeUserRoles === 'function')
      ? AsgardAuth.normalizeUserRoles(u)
      : (u.role ? [u.role] : []);
    return roles.some((r) => rs.includes(r));
  }

  function canViewDutyBar() {
    return userCanDuty(DUTY_VIEW_ROLES);
  }

  function canEditDutyRoster() {
    return userCanDuty(DUTY_ASSIGN_ROLES);
  }

  function renderOutcomeQueueBar() {
    if (!outcomeQueueItems.length) return '';
    const rows = outcomeQueueItems.map((item) => {
      let candidates = item.match_candidates;
      if (typeof candidates === 'string') {
        try { candidates = JSON.parse(candidates); } catch (_) { candidates = []; }
      }
      if (!Array.isArray(candidates)) candidates = [];
      const candHtml = candidates.slice(0, 3).map((c) =>
        '<div class="reg-outcome-cand" style="display:flex;gap:8px;align-items:center;margin-top:6px;flex-wrap:wrap">' +
        '<span class="muted" style="font-size:12px">' + esc(c.supplier_name || c.title || 'Контракт #' + c.id) +
        (c.price != null ? ' · ' + esc(String(c.price)) + ' ₽' : '') + '</span>' +
        '<button type="button" class="btn mini reg-outcome-accept" data-qid="' + item.id + '" data-cid="' + esc(String(c.id)) + '">Подтвердить</button>' +
        '</div>'
      ).join('');
      return '<div class="reg-outcome-item" style="padding:10px 0;border-bottom:1px solid var(--line,var(--brd))">' +
        '<strong>#' + esc(String(item.tender_id)) + '</strong> ' + esc(item.customer_name || '') +
        '<div class="muted" style="font-size:12px;margin-top:2px">' + esc(item.tender_title || '') + '</div>' +
        candHtml +
        '<button type="button" class="btn mini ghost reg-outcome-reject" data-qid="' + item.id + '" style="margin-top:6px">Отклонить все</button>' +
        '</div>';
    }).join('');
    return '<div class="reg-outcome-queue" style="margin:0 0 12px;padding:12px;border:1px solid #ca8a04;border-radius:8px;background:rgba(66,32,6,0.35)">' +
      '<div style="display:flex;align-items:center;gap:8px;margin-bottom:8px">' +
      '<span style="font-weight:600">TenderGuru: неоднозначные матчи (' + outcomeQueueItems.length + ')</span>' +
      '<button type="button" class="btn mini ghost" id="regOutcomeQueueToggle">' + (outcomeQueueExpanded ? 'Свернуть' : 'Развернуть') + '</button>' +
      '</div>' +
      (outcomeQueueExpanded ? rows : '<p class="muted" style="margin:0;font-size:12px">Подтвердите победителя или отклоните ложные совпадения.</p>') +
      '</div>';
  }

  function bindOutcomeQueueHandlers() {
    document.getElementById('regOutcomeQueueToggle')?.addEventListener('click', () => {
      outcomeQueueExpanded = !outcomeQueueExpanded;
      rerenderOutcomeQueueOnly();
    });
    mountEl.querySelectorAll('.reg-outcome-accept').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const qid = btn.dataset.qid;
        const cid = btn.dataset.cid;
        try {
          await API.acceptOutcomeMatchQueue(qid, cid);
          toast('Победитель записан', 'ok');
          await loadOutcomeQueue();
          refresh();
        } catch (e) {
          toast(e.message || 'Ошибка', 'err');
        }
      });
    });
    mountEl.querySelectorAll('.reg-outcome-reject').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const qid = btn.dataset.qid;
        if (!confirm('Отклонить все варианты для этого тендера?')) return;
        try {
          await API.rejectOutcomeMatchQueue(qid);
          toast('Отклонено', 'ok');
          await loadOutcomeQueue();
          rerenderOutcomeQueueOnly();
        } catch (e) {
          toast(e.message || 'Ошибка', 'err');
        }
      });
    });
  }

  async function loadOutcomeQueue() {
    if (!userCanDuty(['TO', 'HEAD_TO', 'ADMIN', 'PM', 'HEAD_PM'])) {
      outcomeQueueItems = [];
      return;
    }
    try {
      const d = await API.loadOutcomeMatchQueue();
      outcomeQueueItems = d.items || [];
    } catch (_) {
      outcomeQueueItems = [];
    }
  }

  function rerenderOutcomeQueueOnly() {
    if (!mountEl) return;
    const existing = mountEl.querySelector('.reg-outcome-queue');
    const html = renderOutcomeQueueBar();
    if (existing && existing.parentNode) {
      if (html) {
        const wrap = document.createElement('div');
        wrap.innerHTML = html;
        existing.parentNode.replaceChild(wrap.firstChild, existing);
        bindOutcomeQueueHandlers();
      } else {
        existing.remove();
      }
    } else if (html) {
      const duty = mountEl.querySelector('.reg-duty-bar');
      const wrap = document.createElement('div');
      wrap.innerHTML = html;
      const node = wrap.firstChild;
      if (duty && duty.nextSibling) duty.parentNode.insertBefore(node, duty.nextSibling);
      else mountEl.insertBefore(node, mountEl.firstChild);
      bindOutcomeQueueHandlers();
    }
  }

  function renderDutyBar() {
    if (!canViewDutyBar()) return '';
    const pm = dutyInfo && dutyInfo.pm_name;
    const period = pm && dutyInfo.period_start
      ? esc(API.fmtDate(dutyInfo.period_start)) + ' — ' + esc(API.fmtDate(dutyInfo.period_end))
      : '';
    const inner = pm
      ? '🛡 Дежурный РП: <strong>' + esc(pm) + '</strong>' + (period ? ' · ' + period : '')
      : '<span class="muted">Дежурный РП не назначен на текущий период</span>';
    const editBtn = canEditDutyRoster()
      ? '<button type="button" class="btn mini" id="regOpenDutyRoster" style="margin-left:auto">График дежурств</button>'
      : '';
    return '<div class="reg-duty-bar alert" style="display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:10px;padding:10px 12px">' +
      '<span>' + inner + '</span>' + editBtn + '</div>';
  }

  const STATUS_CLASS = {
    рассмотрение: 'reg-st-review',
    готовим: 'reg-st-prep',
    подались: 'reg-st-submitted',
    выиграли: 'reg-st-won',
    проиграли: 'reg-st-lost',
    отмена: 'reg-st-cancel'
  };

  function currentUserRole() {
    try {
      const u = JSON.parse(localStorage.getItem('asgard_user') || '{}');
      return u.role || '';
    } catch (_) { return ''; }
  }

  const DIRECTOR_ROLES = ['DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV'];
  // Кто может править mutable-часть карточки тендера (синхронно с бэком, D-189).
  const FULL_CARD_EDIT_ROLES = ['ADMIN', 'TO', 'HEAD_TO'];
  // Immutable (заказчик/ИНН, НМЦ, файлы) — только ADMIN.
  const IMMUTABLE_CARD_ADMIN_ONLY = ['ADMIN'];
  // РП правит только комментарий ТО.
  const COMMENT_ONLY_ROLES = ['PM', 'HEAD_PM'];
  // Поля, которые фиксируются при заведении карточки и дальше не меняются никем, кроме ADMIN.
  // Срок подачи сюда НЕ входит: тендеры переносят, и это рабочее поле ТО (D-237).
  const IMMUTABLE_CARD_FIELDS = ['customer', 'price'];
  function canEditFullCard() { return FULL_CARD_EDIT_ROLES.includes(currentUserRole()); }
  function canEditCommentOnly() { return COMMENT_ONLY_ROLES.includes(currentUserRole()); }
  function canEditImmutable() { return IMMUTABLE_CARD_ADMIN_ONLY.includes(currentUserRole()); }
  // Срок подачи правит тот же круг, что и остальную mutable-часть карточки: ТО/HEAD_TO/ADMIN
  // (бэк, D-237). Раньше был immutable — из-за этого ячейка была серой и ТО ловил 403.
  function canEditDeadlineCell() { return canEditFullCard(); }

  /**
   * Хозяин ОТКРЫТОГО анализа — текущий пользователь? (ТО взял анализ кнопкой
   * «Анализирую сам», либо дежурный РП ведёт его.)
   *
   * Нужно, чтобы ТО, ведущий анализ, открывал его РЕДАКТИРУЕМЫМ: иначе он не может
   * ни вести анализ, ни заполнить обязательный чек-лист. Ветки ниже исторически
   * («ТО всегда смотрит как ТО») закрывают модалку всем ТО без исключения — это и был
   * дефект D-203/B. Закрытый анализ по-прежнему только для чтения.
   */
  function ownsOpenAnalysis(row) {
    if (!row) return false;
    const rev = row.rp_review || {};
    if (row.analysis_finalized_at || rev.analysis_finalized_at) return false;
    const myId = Number((dutyUser() || {}).id) || 0;
    if (!myId) return false;
    const ownerId = Number(
      row.analysis_owner_user_id || rev.analysis_owner_user_id || rev.started_by_user_id || 0
    ) || 0;
    return ownerId > 0 && ownerId === myId;
  }

  function openRpReviewModal(row, opts) {
    opts = opts || {};
    // Если анализ открыт и ведёт его сам пользователь — не навязываем read-only/роль «ТО».
    const ownsAnalysis = ownsOpenAnalysis(row);
    if (row.review_unread && API.markRegistryReviewSeen) {
      API.markRegistryReviewSeen(row.id).catch(function () {});
      row.review_unread = false;
    }
    const role = currentUserRole();
    const isTo = role === 'TO' || role === 'HEAD_TO' || role === 'ADMIN';
    const isDirector = DIRECTOR_ROLES.includes(role);
    const final = !!row.rp_review?.is_final;
    const _rev = row.rp_review || {};
    // ── Режим — по факту расчёта, а не по факту закрытия анализа (21.11.2026) ─
    // Раньше закрытый анализ всегда означал `calc`, и ТО по «Отчёту» открывал
    // пустую форму просчёта с «Смета не рассчитана» — при том что просчёта
    // ещё нет (или РП вообще сказал «не подаём»). Теперь режим выбирается по
    // наличию расчёта: цена / смета / финал → просчёт, иначе анализ.
    const phaseMode = (window.AsgardRegistryApi && AsgardRegistryApi.reviewDisplayMode)
      ? AsgardRegistryApi.reviewDisplayMode(row)
      : ((row.analysis_finalized_at || _rev.analysis_finalized_at) ? 'calc' : 'analysis');
    if (isDirector) {
      opts = Object.assign({ role: 'viewer', readOnly: true, mode: phaseMode }, opts);
    } else if (role === 'HEAD_TO' && !opts.forceEdit) {
      opts = Object.assign({
        role: opts.viewAsTo !== false ? 'to' : 'viewer',
        readOnly: true,
        mode: opts.mode || phaseMode
      }, opts);
      if (ownsAnalysis) { opts.readOnly = false; opts.role = ''; }
    } else if (isTo && opts.viewAsTo !== false && !opts.forceEdit) {
      // ТО обычно смотрит как ТО (readOnly), даже до финала — иначе UI коллаба.
      // Исключение: ТО, который сам ведёт открытый анализ (D-203/B).
      if (!ownsAnalysis) {
        opts = Object.assign({ role: 'to', readOnly: true, mode: opts.mode || phaseMode }, opts);
      }
    }
    const mode = opts.mode || phaseMode;
    opts.mode = mode;
    if (mode === 'calc' && window.AsgardRpCalcModal) {
      AsgardRpCalcModal.open(row, pmsCache, refresh, opts);
    } else if (window.AsgardRpReviewModal) {
      AsgardRpReviewModal.open(row, pmsCache, refresh, opts);
    }
  }

  function debounce(key, fn, delay) {
    clearTimeout(timers[key]);
    timers[key] = setTimeout(fn, delay || 400);
  }

  function formatMoney(v) {
    if (M() && M().formatMoney) return M().formatMoney(v);
    if (v == null || v === '') return '—';
    const n = Number(v);
    if (!Number.isFinite(n)) return String(v);
    return n.toLocaleString('ru-RU', { maximumFractionDigits: 0 }) + ' ₽';
  }

  function formatSubmissionCell(row) {
    const withV = row.submission_price_with_vat != null ? Number(row.submission_price_with_vat) : null;
    const exV = row.submission_price != null ? Number(row.submission_price) : null;
    if ((!withV || !(withV > 0)) && (!exV || !(exV > 0))) return null;
    const vatPct = Number(row.vat_pct) || (M() && M().VAT_DEFAULT_PCT) || 22;
    if (M() && M().formatMoneyVat) {
      return M().formatMoneyVat(withV > 0 ? withV : M().withVat(exV, vatPct), vatPct, { exVat: exV > 0 ? exV : undefined });
    }
    const total = withV > 0 ? withV : Math.round(exV * (1 + vatPct / 100));
    return { withVat: formatMoney(total), vatLine: 'в т.ч. НДС ' + formatMoney(Math.round((total - (exV || total / (1 + vatPct / 100))) * 100) / 100) };
  }

  function fmtShortDate(value) {
    if (!value) return '—';
    const s = String(value).slice(0, 10);
    const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    return m ? (m[3] + '.' + m[2] + '.' + m[1].slice(2)) : (API.fmtDate ? API.fmtDate(value) : s);
  }

  function fmtFullDate(value) {
    if (!value) return '—';
    const s = String(value).slice(0, 10);
    const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    return m ? (m[3] + '.' + m[2] + '.' + m[1]) : fmtShortDate(value);
  }

  /** Mon–Fri business days (parity with src/lib/business-days.js). */
  function subBusinessDaysClient(iso, n) {
    const s = String(iso || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
    const [y, mo, d] = s.split('-').map(Number);
    const cur = new Date(y, mo - 1, d);
    let left = Math.max(0, Math.floor(Number(n) || 0));
    while (left > 0) {
      cur.setDate(cur.getDate() - 1);
      const day = cur.getDay();
      if (day !== 0 && day !== 6) left -= 1;
    }
    const yy = cur.getFullYear();
    const mm = String(cur.getMonth() + 1).padStart(2, '0');
    const dd = String(cur.getDate()).padStart(2, '0');
    return yy + '-' + mm + '-' + dd;
  }

  function previewAnalysisDeadline(docsDeadline, paid, createdAt) {
    const docs = String(docsDeadline || '').slice(0, 10);
    if (!docs) return null;
    const n = paid ? 5 : 3;
    let deadline = subBusinessDaysClient(docs, n);
    const created = String(createdAt || new Date().toISOString()).slice(0, 10);
    if (deadline && created && deadline < created) deadline = created;
    return { deadline, days: n, tight: !!(deadline && created && deadline === created && subBusinessDaysClient(docs, n) < created) };
  }

  function participationCell(row) {
    if (row.participation_paid) {
      const fee = row.participation_fee != null ? formatMoney(row.participation_fee) : 'платно';
      return '<span class="reg-participation-paid" title="Платный сбор за участие (сгорит при проигрыше)">' + esc(fee) + '</span>';
    }
    return '<span class="reg-participation-free muted" title="Участие без платы">бесплатно</span>';
  }

  /**
   * Inline-редактор сбора за участие в строке реестра.
   *
   * Зачем: сбор раньше можно было поставить только через модалку карточки
   * (двойной клик по ячейке «Тендер / заказчик»), а ТО ведёт реестр построчно —
   * клик по самой ячейке быстрее и не уводит из таблицы.
   *
   * Сохранение идёт тем же составным PATCH `participation`, что и модалка:
   * бэкенд сам пересчитывает `analysis_deadline` (5 раб. дн. при платном
   * участии, 3 без). Валидация повторяет серверную — «платно» без суммы > 0
   * до запроса не доходит.
   */
  function openParticipationEditor(cell, row) {
    if (!cell || !row || cell.querySelector('.reg-part-edit')) return;
    const paid0 = !!row.participation_paid;
    const fee0 = row.participation_fee != null && Number(row.participation_fee) > 0
      ? fmtMoneyInput(row.participation_fee) : '';
    cell.innerHTML =
      '<div class="reg-part-edit">' +
        '<label class="reg-part-paid"><input type="checkbox" class="reg-part-chk"' + (paid0 ? ' checked' : '') + '/> платно</label>' +
        '<input class="inp reg-part-fee" type="text" inputmode="decimal" placeholder="₽"' +
          ' value="' + esc(fee0) + '"' + (paid0 ? '' : ' hidden') + '/>' +
      '</div>';
    const chk = cell.querySelector('.reg-part-chk');
    const feeInp = cell.querySelector('.reg-part-fee');
    const sync = () => {
      const paid = !!chk.checked;
      feeInp.hidden = !paid;
      if (!paid) feeInp.value = '';
      else feeInp.focus();
    };
    chk.addEventListener('change', sync);
    sync();

    let done = false;
    const cancel = () => {
      if (done) return;
      done = true;
      cell.innerHTML = participationCell(row);
    };
    const save = async () => {
      if (done) return;
      const paid = !!chk.checked;
      const raw = String(feeInp.value || '').trim();
      const fee = paid ? parseMoneyInput(raw) : null;
      if (paid && !(fee > 0)) {
        toast('Укажите стоимость платного участия', 'warn');
        feeInp.focus();
        return;
      }
      if (!paid && !paid0) { cancel(); return; }
      done = true;
      try {
        const d = await API.patchRegistryField(row.id, 'participation', {
          participation_paid: paid,
          participation_fee: paid ? fee : null
        });
        if (d && d.tender) Object.assign(row, d.tender);
        Object.assign(row, { participation_paid: paid, participation_fee: paid ? fee : null });
        toast('Сбор обновлён', 'ok');
        refresh();
        onRefreshCb && onRefreshCb();
      } catch (e) {
        done = false;
        toast(e.message || 'Ошибка сохранения', 'err');
        cell.innerHTML = participationCell(row);
      }
    };
    feeInp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); save(); }
      if (e.key === 'Escape') { e.preventDefault(); cancel(); }
    });
    feeInp.addEventListener('blur', () => { setTimeout(save, 120); });
    chk.addEventListener('blur', () => { setTimeout(save, 120); });
  }

  function analysisDeadlineCell(row) {
    const dl = row.analysis_deadline ? String(row.analysis_deadline).slice(0, 10) : '';
    if (!dl) return '<span class="muted">—</span>';
    const today = new Date();
    const tIso = today.getFullYear() + '-' + String(today.getMonth() + 1).padStart(2, '0') + '-' + String(today.getDate()).padStart(2, '0');
    let tone = 'reg-adl-ok';
    let title = 'Внутренний срок анализа';
    if (dl < tIso) {
      tone = 'reg-adl-overdue';
      title = 'Просрочен внутренний срок анализа';
    } else {
      const tomorrow = new Date(today.getFullYear(), today.getMonth(), today.getDate());
      let left = 0;
      const cur = new Date(tomorrow);
      const end = new Date(dl.slice(0, 4), Number(dl.slice(5, 7)) - 1, Number(dl.slice(8, 10)));
      while (cur < end) {
        cur.setDate(cur.getDate() + 1);
        const day = cur.getDay();
        if (day !== 0 && day !== 6) left += 1;
      }
      if (left <= 1) {
        tone = 'reg-adl-soon';
        title = 'До внутреннего срока ≤1 раб. день';
      }
    }
    return '<span class="reg-adl-badge ' + tone + '" title="' + esc(title) + '">' + esc(fmtShortDate(dl)) + '</span>';
  }

  function tenderHasWork(row) {
    if (row.has_work === true || row.has_work === 't' || row.has_work === 1) return true;
    if (row.work_assigned_pm_id) return true;
    if (row.work_id) return true;
    return false;
  }

  function isTestGarbage(row) {
    const c = String(row.customer_name || '').trim();
    const t = String(row.tender_title || '').trim();
    const cl = c.toLowerCase();
    const tl = t.toLowerCase();
    if (/^st-/i.test(t) || /^st-/i.test(c)) return true;
    if (tl.includes('auto-tender') || cl.includes('auto-tender')) return true;
    if (cl === 'новый заказчик' && (!t || tl === 'новый тендер')) return true;
    if (!c && tl === 'новый тендер') return true;
    if (/<script|javascript:|<iframe|<embed|admin-matrix|conc-8 race|audit-3 update/i.test(t + c)) return true;
    if (/&#60;script|&lt;script/i.test(t + c)) return true;
    if (cl === 'ооо "валидация"' || cl.includes('кавычки & <теги>')) return true;
    if (row.source_pre_tender_id) return true;
    const comment = String(row.comment_to || '').toLowerCase();
    if (comment.includes('авто-tender из pre_tender') || comment.includes('создано из заявки #') || comment.includes('быстрый путь из заявки')) return true;
    const by = String(row.created_by_name || '');
    if (/^test (to|admin)$/i.test(by)) return true;
    return false;
  }

  function isStaleForActions(row) {
    const now = Date.now();
    if (row.docs_deadline) {
      const dl = new Date(row.docs_deadline).getTime();
      if (!Number.isNaN(dl) && dl < now - STALE_MS) return true;
    }
    const period = String(row.period || '');
    if (period && period < '2026-01') return true;
    return false;
  }

  /** Новые сверху: срок подачи → период → id (не created_at — сбивается при импорте). */
  function compareRecencyDesc(a, b) {
    const da = a.docs_deadline ? new Date(a.docs_deadline).getTime() : -Infinity;
    const db = b.docs_deadline ? new Date(b.docs_deadline).getTime() : -Infinity;
    if (da !== db) return db - da;
    const pa = String(a.period || '');
    const pb = String(b.period || '');
    if (pa !== pb) return pb.localeCompare(pa);
    return (Number(b.id) || 0) - (Number(a.id) || 0);
  }

  const STATUS_ORDER = { рассмотрение: 0, готовим: 1, подались: 2, выиграли: 3, проиграли: 4, отмена: 5 };

  const STATUS_LEGEND = [
    { value: 'рассмотрение', label: 'Рассмотрение', cls: 'reg-st-review' },
    { value: 'готовим', label: 'Готовим', cls: 'reg-st-prep' },
    { value: 'подались', label: 'Подались', cls: 'reg-st-submitted' },
    { value: 'выиграли', label: 'Выиграли', cls: 'reg-st-won' },
    { value: 'проиграли', label: 'Проиграли', cls: 'reg-st-lost' },
    { value: 'отмена', label: 'Отмена', cls: 'reg-st-cancel' }
  ];

  const SORT_COLUMNS = [
    { key: '_work', label: 'Тендер / заказчик' },
    { key: 'tender_price', label: 'НМЦ' },
    { key: 'submission_price_with_vat', label: 'Подача' },
    { key: 'docs_deadline', label: 'Срок', filterKey: 'docs_deadline' },
    { key: 'participation_fee', label: 'Сбор' },
    { key: 'registry_status', label: 'Статус' },
    { key: 'analyst_name', label: 'Аналитик' },
    { key: 'calculator_user_name', label: 'Считает' },
    { key: '_rp_sort', label: 'Отчёт' },
    { key: 'comment_to', label: 'Коммент' },
    { key: 'created_by_name', label: 'Внёс', filterKey: 'created_by_name' },
    { key: 'created_at', label: 'Добавлен', filterKey: 'created_at' },
    { key: '_action_sort', label: 'Действие' }
  ];

  const COL_FILTER_KEYS = ['id', 'customer_name', 'tender_title', 'created_by_name', 'created_at', 'docs_deadline'];

  function hasColFilters() {
    return COL_FILTER_KEYS.some((k) => String(state.colFilters[k] || '').trim());
  }

  function clearAllFilters() {
    state.statusFilter = '';
    state.searchQ = '';
    state.searchInput = '';
    state.burnOnly = false;
    state.archiveSearch = null;
    COL_FILTER_KEYS.forEach((k) => { state.colFilters[k] = ''; });
    if (typeof onClearBurnCb === 'function') onClearBurnCb();
  }

  function getRowActionState(row) {
    const st = row.registry_status || 'рассмотрение';
    const rev = row.rp_review;
    if (st === 'выиграли' && !tenderHasWork(row)) {
      return { needs: true, type: 'won', label: 'Создать работу', tone: 'success' };
    }
    if (st === 'отмена' || st === 'проиграли') {
      return { needs: false, type: null, label: '', tone: null };
    }
    // РП закрыл «Не подаём» — тендер остаётся в реестре, ТО сам кидает в архив
    if (rev && rev.is_final && rev.decision === 'reject' && st !== 'отмена') {
      return { needs: true, type: 'rp_reject', label: 'РП: не подаём → в архив', tone: 'danger' };
    }
    if (st !== 'рассмотрение') {
      return { needs: false, type: null, label: '', tone: null };
    }
    if (rev && rev.director_review_status === 'pending') {
      return { needs: true, type: 'director_wait', label: 'Согласование директора', tone: 'warn' };
    }
    if (rev && rev.is_final) {
      return { needs: true, type: 'decide', label: 'Решение по отчёту', tone: 'info' };
    }
    if (rev && rev.analysis_finalized_at && !rev.is_final) {
      // D-537: подпись называет ФАКТИЧЕСКОГО владельца просчёта. Раньше стояло
      // «считает дежурный РП» жёстко — а при «ТО считает сам» просчёт ведёт ТО,
      // и подпись вводила в заблуждение (кто в работе — не видно).
      const calcName = row.calculator_user_name
        || (row.rp_review && row.rp_review.calculator_name) || '';
      return {
        needs: true,
        type: 'analysis_assign',
        label: calcName ? ('Анализ готов · считает ' + calcName) : 'Анализ готов · считает дежурный РП',
        tone: 'info'
      };
    }
    return { needs: true, type: 'wait', label: 'Ждёт анализ РП', tone: 'warn' };
  }

  function actionSortRank(row) {
    const a = getRowActionState(row);
    if (!a.needs) return 99;
    const ranks = { won: 0, rp_reject: 1, decide: 2, analysis_assign: 3, assign: 4, draft: 5, wait: 6 };
    return ranks[a.type] != null ? ranks[a.type] : 50;
  }

  function rpSortRank(row) {
    const rev = row.rp_review;
    if (rev && rev.is_final) return 3;
    if (rev && rev.analysis_finalized_at && !rev.is_final) return 2;
    if (rev && !rev.is_final) return 1;
    return 0;
  }

  function sortFieldValue(row, key) {
    switch (key) {
      case 'registry_no':
        return row.registry_no != null ? Number(row.registry_no) : (Number(row.id) || 0);
      case 'tender_price':
        return row.tender_price != null && Number.isFinite(Number(row.tender_price)) ? Number(row.tender_price) : -Infinity;
      case 'submission_price_with_vat':
        return row.submission_price_with_vat != null && Number.isFinite(Number(row.submission_price_with_vat))
          ? Number(row.submission_price_with_vat) : -Infinity;
      case 'docs_deadline':
        return row.docs_deadline ? new Date(row.docs_deadline).getTime() : -Infinity;
      case 'analysis_deadline':
        return row.analysis_deadline ? new Date(row.analysis_deadline).getTime() : -Infinity;
      case 'participation_fee':
        if (row.participation_paid) {
          return row.participation_fee != null && Number.isFinite(Number(row.participation_fee))
            ? Number(row.participation_fee) : 0;
        }
        return -1;
      case 'created_at':
        return row.created_at ? new Date(row.created_at).getTime() : -Infinity;
      case 'registry_status':
        return STATUS_ORDER[row.registry_status || 'рассмотрение'] != null
          ? STATUS_ORDER[row.registry_status || 'рассмотрение'] : 9;
      case 'analyst_name':
        return row.analyst_name || row.rp_review?.analyst_name || '';
      case 'calculator_user_name':
        return row.calculator_user_name || row.rp_review?.calculator_name || '';
      case '_rp_sort':
        return rpSortRank(row);
      case '_work':
        // Объединённая колонка «Тендер / заказчик» — сортируем по названию тендера
        return row.tender_title || '';
      case '_action_sort':
        return actionSortRank(row);
      default:
        return row[key] != null ? row[key] : '';
    }
  }

  function compareField(a, b, key) {
    const av = sortFieldValue(a, key);
    const bv = sortFieldValue(b, key);
    if (typeof av === 'number' && typeof bv === 'number') return av - bv;
    return String(av).localeCompare(String(bv), 'ru', { sensitivity: 'base' });
  }

  function sortRows(rows) {
    if (!state.sortKey) {
      return rows.slice().sort((a, b) => {
        const na = getRowActionState(a).needs ? 0 : 1;
        const nb = getRowActionState(b).needs ? 0 : 1;
        if (na !== nb) return na - nb;
        return compareRecencyDesc(a, b);
      });
    }
    const key = state.sortKey;
    const dir = state.sortDir;
    return rows.slice().sort((a, b) => dir * compareField(a, b, key));
  }

  function countActionRows(rows) {
    return rows.filter((r) => getRowActionState(r).needs).length;
  }

  function renderSortTh(key, label, filterKey) {
    // Объединённая колонка «Тендер / заказчик»: название сверху, заказчик+ИНН снизу
    if (key === '_work') {
      return '<th class="reg-th-wrap reg-th-work">' +
        '<button type="button" class="reg-th-sort" data-sort="tender_title">Тендер / заказчик</button>' +
        '</th>';
    }
    const active = state.sortKey === key;
    const ind = active ? (state.sortDir === 1 ? '▲' : '▼') : '';
    const extraTh = key === 'participation_fee' ? ' reg-th-participation'
      : (key === 'analysis_deadline' ? ' reg-th-analysis'
        : (key === 'docs_deadline' ? ' reg-th-date'
          : (key === 'tender_price' || key === 'submission_price_with_vat' ? ' reg-th-money'
            : (key === 'registry_no' ? ' reg-th-no' : ''))));
    const title = key === 'analysis_deadline'
      ? 'Внутренний срок анализа (срок подачи минус 3 или 5 раб. дней)'
      : (key === 'participation_fee' ? 'Сбор за участие в тендере' : '');
    let h = '<th class="reg-th-wrap' + extraTh + '"' + (title ? ' title="' + esc(title) + '"' : '') + '>' +
      '<button type="button" class="reg-th-sort' + (active ? ' reg-th-sort-active' : '') + '" data-sort="' + key + '">' +
      esc(label) + (ind ? ' <span class="reg-sort-ind">' + ind + '</span>' : '') + '</button>';
    if (filterKey) {
      const v = state.colFilters[filterKey] || '';
      h += '<input class="inp reg-col-filter" data-col-filter="' + filterKey + '" value="' + esc(v) + '" placeholder="фильтр…" title="Фильтр по колонке"/>';
    } else {
      // Spacer keeps header labels on one baseline when only some columns have filters
      h += '<span class="reg-col-filter-spacer" aria-hidden="true"></span>';
    }
    return h + '</th>';
  }

  function filterRows(rows) {
    let list = rows.filter((r) => !isTestGarbage(r));
    if (state.hideOthers && state.hideOthersUserId) {
      const me = Number(state.hideOthersUserId);
      list = list.filter((r) => {
        const calc = Number(r.calculator_user_id || 0);
        const created = Number(r.created_by_user_id || r.created_by || 0);
        return calc === me || created === me;
      });
    }
    if (state.statusFilter) list = list.filter((r) => (r.registry_status || 'рассмотрение') === state.statusFilter);
    const cf = state.colFilters || {};
    const idQ = String(cf.id || '').trim().toLowerCase();
    const custQ = String(cf.customer_name || '').trim().toLowerCase();
    const titleQ = String(cf.tender_title || '').trim().toLowerCase();
    const byQ = String(cf.created_by_name || '').trim().toLowerCase();
    const addedQ = String(cf.created_at || '').trim().toLowerCase();
    const dlQ = String(cf.docs_deadline || '').trim().toLowerCase();
    if (idQ) {
      list = list.filter((r) => {
        const no = String(r.registry_no != null ? r.registry_no : '');
        const id = String(r.id || '');
        return no.toLowerCase().includes(idQ) || id.toLowerCase().includes(idQ);
      });
    }
    if (custQ) list = list.filter((r) => String(r.customer_name || '').toLowerCase().includes(custQ));
    if (titleQ) list = list.filter((r) => String(r.tender_title || '').toLowerCase().includes(titleQ));
    if (byQ) list = list.filter((r) => String(r.created_by_name || '').toLowerCase().includes(byQ));
    if (addedQ) {
      list = list.filter((r) => {
        const iso = String(r.created_at || '').toLowerCase();
        const short = fmtShortDate(r.created_at).toLowerCase();
        return iso.includes(addedQ) || short.includes(addedQ);
      });
    }
    if (dlQ) {
      list = list.filter((r) => {
        const iso = String(r.docs_deadline || '').toLowerCase();
        const short = fmtShortDate(r.docs_deadline).toLowerCase();
        return iso.includes(dlQ) || short.includes(dlQ);
      });
    }
    return list;
  }

  function scoreTooltip(score) {
    if (!score || !score.top_reject_reasons) return '';
    return score.top_reject_reasons.map((r) => (r.reason || r.label || r) + (r.count ? ' (' + r.count + ')' : '')).join('\n');
  }

  function statusLabel(st) {
    const hit = API.REGISTRY_STATUSES.find((s) => s.value === st);
    return hit ? hit.label : st;
  }

  function statusPill(st, rowId) {
    const cls = STATUS_CLASS[st] || '';
    return '<button type="button" class="pill reg-status-pill reg-status-change ' + cls + '" data-id="' + rowId + '" title="Нажмите, чтобы сменить статус">' + esc(statusLabel(st)) + '</button>';
  }

  async function applyStatusChange(row, nextOrBody) {    const payload = typeof nextOrBody === 'string' ? { registry_status: nextOrBody } : (nextOrBody || {});
    const nextStatus = payload.registry_status;
    const st = row.registry_status || 'рассмотрение';
    if (nextStatus === st && !payload.submission_price && !payload.submission_price_with_vat) return;
    if (nextStatus === 'проиграли' && window.AsgardLossReasonModal) {
      return new Promise((resolve) => {
        AsgardLossReasonModal.open(row, (lossPayload) => API.patchRegistryStatus(row.id, lossPayload).then(() => {
          refresh();
          onRefreshCb && onRefreshCb();
          resolve();
        }), () => resolve());
      });
    }
    await API.patchRegistryStatus(row.id, payload);
    if (nextStatus === 'выиграли') {
      openWinModal(row);
    }
    toast('Статус: ' + statusLabel(nextStatus), 'ok');
    refresh();
    onRefreshCb && onRefreshCb();
  }

  /**
   * Разбор суммы из поля ввода. Раньше здесь стоял `digits()` = `replace(/\D/g,'')`,
   * который УСЕКАЛ копейки: сохранённую базу `111,37` поле показывало как «111», и при
   * сохранении без правок в PATCH уходило `111` (D-244, найдено сертификацией D-243).
   *
   * Возвращает ЧИСЛО или NaN, если формат непонятен/неоднозначен. NaN здесь — не «ноль»:
   * вызывающий ОБЯЗАН заблокировать сохранение и сказать пользователю, а не молча подставить
   * другое поле или предзаполнение (иначе «ввёл одно, ушло другое» — тот же класс дефекта).
   *
   * Правила (ru-локаль, суммы — рубли с копейками):
   *   «1 000 000», «1000000», «₽ 1000»        → целое;
   *   «111,37», «111.37», «1000,50»            → копейки (1–2 цифры после разделителя);
   *   «1.000.000», «1,000», «1,000,000»        → разделители тысяч (группы по 3);
   *   «1,000.50», «1.000,50»                    → тысячи + копейки;
   *   «12.34.56», «abc», «-5», «1e15», «0.005» → NaN (неоднозначно/не сумма).
   */
  function parseMoneyInput(v) {
    const raw = String(v == null ? '' : v).trim();
    if (!raw) return NaN;
    let s = raw.replace(/[\s\u00a0\u2009₽]/g, '');
    if (!/^[\d.,]+$/.test(s)) return NaN; // мусор/минус/экспонента — не молчаливый ноль
    s = s.replace(/[.,]+$/, '');          // «1000.» — хвостовой разделитель не значим
    if (!s) return NaN;

    // Десятичный разделитель — ПОСЛЕДНИЙ из «,»/«.», и только если после него 1–2 цифры.
    let decIdx = -1;
    for (let i = s.length - 1; i >= 0; i--) {
      if (s[i] === ',' || s[i] === '.') {
        const after = s.length - 1 - i;
        if (after >= 1 && after <= 2) decIdx = i;
        break;
      }
    }
    const intPart = decIdx >= 0 ? s.slice(0, decIdx) : s;
    const fracPart = decIdx >= 0 ? s.slice(decIdx + 1) : '';

    let intDigits = '';
    if (intPart) {
      const parts = intPart.split(/[.,]/);
      if (parts.some((p) => !/^\d+$/.test(p))) return NaN;
      if (parts.length === 1) {
        intDigits = parts[0];
      } else {
        const sepChars = intPart.match(/[.,]/g) || [];
        if (sepChars.some((c) => c !== sepChars[0])) return NaN; // смесь «1.000,000» — неоднозначно
        if (parts[0] === '0') return NaN;                        // «0.005» — не сумма
        if (parts[0].length < 1 || parts[0].length > 3) return NaN;
        for (let i = 1; i < parts.length; i++) if (parts[i].length !== 3) return NaN;
        intDigits = parts.join('');
      }
    }
    const n = Number((intDigits || '0') + (fracPart ? '.' + fracPart : ''));
    return isFinite(n) && n >= 0 ? n : NaN;
  }

  /**
   * Показ суммы в поле ввода: целые — без дробной части, копейки — «111,37» (запятая,
   * как принято в РФ). Без потери точности: то, что показано, и уйдёт в PATCH.
   */
  function fmtMoneyInput(v) {
    const n = Number(v);
    if (!isFinite(n) || n <= 0) return '';
    return Number.isInteger(n) ? String(n) : n.toFixed(2).replace('.', ',');
  }

  async function openStatusModal(row) {
    const st = row.registry_status || 'рассмотрение';
    // Ставка НДС: ЕДИНСТВЕННЫЙ источник — настройка `vat_default_pct` (прямое указание заказчика).
    // `row.vat_pct` здесь НЕ участвует: у колонки tenders.vat_pct DEFAULT 20, и на проде так у 1401
    // из 1410 строк — 20 из карточки перебивал настройку 22, поэтому в модалке «подались» было 20 %.
    // Если настройки нет/она не число — берём действующую ставку из константы модуля (22, канон D-190),
    // а не значение карточки: 20 — это дрейф схемы, а не реальная ставка.
    const vatSetting = await AsgardDB.getSettingNumber('vat_default_pct', { min: 0, max: 100 });
    const vatPct = vatSetting != null
      ? vatSetting
      : ((M() && M().VAT_DEFAULT_PCT) || 22);
    const suggested = (M() && M().suggestSubmissionPrices) ? M().suggestSubmissionPrices(row, vatPct) : { exVat: null, withVat: null, vatPct };
    const sugEx = suggested.exVat > 0 ? fmtMoneyInput(suggested.exVat) : '';
    const sugWith = suggested.withVat > 0 ? fmtMoneyInput(suggested.withVat) : '';
    const sugHint = suggested.withVat != null
      ? ' Предложена сумма из отчёта РП (' + formatMoney(suggested.withVat) + ').'
      : '';
    const html = '<p class="reg-status-modal-hint">' + esc(row.customer_name || '') + ' — ' + esc((row.tender_title || '').slice(0, 80)) + '</p>' +
      '<label>Статус<select class="inp" id="regStatusPick" style="width:100%;margin-top:4px">' +
      API.REGISTRY_STATUSES.map((s) =>
        '<option value="' + s.value + '"' + (st === s.value ? ' selected' : '') + '>' + esc(s.label) + '</option>'
      ).join('') + '</select></label>' +
      '<div id="regStatusMoney" class="reg-status-money" style="display:none">' +
      '<p class="reg-status-money-title">С какой суммой подались?' + esc(sugHint) + '</p>' +
      '<label>Без НДС, ₽<input class="inp" id="regSubEx" type="text" value="' + esc(sugEx) + '" placeholder="цифры или ориентир" style="width:100%;margin-top:4px"/></label>' +
      '<label style="margin-top:8px;display:block">С НДС ' + vatPct + '%, ₽<input class="inp" id="regSubWith" type="text" value="' + esc(sugWith) + '" placeholder="цифры или ориентир" style="width:100%;margin-top:4px"/></label>' +
      '<p class="reg-status-vat" id="regSubVatLine"></p>' +
      '</div>' +
      '<div id="regStatusCancelReason" style="display:none;margin-top:10px">' +
      '<label>Причина отмены <small class="muted">(необязательно)</small>' +
      '<textarea class="inp" id="regArchiveReason" rows="2" placeholder="Напр.: закупка отменена заказчиком" style="width:100%;margin-top:4px"></textarea></label></div>' +
      '<p class="muted" style="font-size:11px;margin:10px 0 0">Отчёт РП «Подаём» → <strong>Готовим</strong>. «Подались» — когда заявку реально подали на площадке.</p>' +
      '<div style="display:flex;gap:8px;margin-top:14px">' +
      '<button type="button" class="btn" id="regStatusSave">Сохранить</button>' +
      '<button type="button" class="btn ghost" id="regStatusCancel">Отмена</button></div>';
    showModal({
      title: 'Статус тендера #' + row.id,
      html,
      onMount: () => {
        const pick = document.getElementById('regStatusPick');
        const moneyBox = document.getElementById('regStatusMoney');
        const cancelBox = document.getElementById('regStatusCancelReason');
        const exInp = document.getElementById('regSubEx');
        const withInp = document.getElementById('regSubWith');
        const vatLine = document.getElementById('regSubVatLine');
        const syncVis = () => {
          if (moneyBox) moneyBox.style.display = (pick?.value === 'подались') ? '' : 'none';
          if (cancelBox) cancelBox.style.display = (pick?.value === 'отмена') ? '' : 'none';
        };
        const showSumError = (msg) => {
          if (!vatLine) return;
          vatLine.textContent = msg || 'Не понимаю формат суммы — проверьте ввод';
          vatLine.style.color = 'var(--err-t,#ff5b5b)';
        };
        const updateVat = () => {
          const wRaw = String(withInp?.value || '').trim();
          const eRaw = String(exInp?.value || '').trim();
          const w = parseMoneyInput(wRaw);
          const e = parseMoneyInput(eRaw);
          if (!vatLine) return;
          vatLine.style.color = '';
          // Нечисловой/неоднозначный ввод НЕ подменяем молча — показываем ошибку и
          // уходим (сохранение тоже заблокировано ниже), иначе «ввёл одно, ушло другое».
          if ((wRaw && !isFinite(w)) || (eRaw && !isFinite(e))) { showSumError(''); return; }
          if ((wRaw && w === 0) || (eRaw && e === 0)) { showSumError('Сумма должна быть больше нуля'); return; }
          if (w > 0) {
            const base = e > 0 ? e : (M() ? M().withoutVat(w, vatPct) : Math.round(w / (1 + vatPct / 100)));
            vatLine.textContent = 'в т.ч. НДС ' + vatPct + '%: ' + formatMoney(Math.round((w - base) * 100) / 100);
          } else vatLine.textContent = '';
        };
        pick?.addEventListener('change', syncVis);
        syncVis();
        updateVat();
        exInp?.addEventListener('input', () => {
          const n = parseMoneyInput(exInp.value);
          if (isFinite(n) && n > 0 && withInp) {
            // Показываем копейки, если они есть, — «видно = уйдёт в PATCH» (D-244).
            withInp.value = fmtMoneyInput(M() ? M().withVat(n, vatPct) : n * (1 + vatPct / 100));
          }
          updateVat();
        });
        withInp?.addEventListener('input', () => {
          const n = parseMoneyInput(withInp.value);
          if (isFinite(n) && n > 0 && exInp) {
            exInp.value = fmtMoneyInput(M() ? M().withoutVat(n, vatPct) : n / (1 + vatPct / 100));
          }
          updateVat();
        });
        document.getElementById('regStatusCancel')?.addEventListener('click', hideModal);
        document.getElementById('regStatusSave')?.addEventListener('click', async () => {
          const next = pick?.value || st;
          try {
            if (next === 'подались') {
              const exRaw = String(exInp?.value || '').trim();
              const withRaw = String(withInp?.value || '').trim();
              const finalNoVat = parseMoneyInput(exRaw);
              const finalWithVat = parseMoneyInput(withRaw);
              // Нечисловой/неоднозначный формат блокируем ЯВНО: молча подставлять другое
              // поле (или предзаполнение) — это «ввёл одно, ушло другое» (D-244, лицо 3/7).
              if ((exRaw && !isFinite(finalNoVat)) || (withRaw && !isFinite(finalWithVat))) {
                toast('Не понимаю формат суммы — проверьте ввод', 'warn');
                return;
              }
              // Явно введённый НОЛЬ — не «пустое поле». Иначе он молча подменялся значением
              // из другого поля/предзаполнения (поле «0», а в PATCH 1 000 000) — тот же класс
              // «ввёл одно, ушло другое» (D-244, сертификация прохода 2).
              if ((exRaw && Number(finalNoVat) === 0) || (withRaw && Number(finalWithVat) === 0)) {
                toast('Сумма должна быть больше нуля', 'warn');
                return;
              }
              const exN = isFinite(finalNoVat) ? finalNoVat : 0;
              const withN = isFinite(finalWithVat) ? finalWithVat : 0;
              if (!exN && !withN) {
                toast('Укажите сумму подачи', 'warn');
                return;
              }
              // Инвариант денег на границе записи: база — без НДС, а сумма с НДС ВСЕГДА
              // выводится из базы по ставке-настройке. Иначе у уже поданных «20 %-эпохи»
              // тендеров в PATCH ушла бы сохранённая 20 %-пара (111/135 → 1.2162 ≠ 1.22)
              // под меткой ставки 22 % — молчаливая несогласованность (D-243, лицо 7).
              const baseNoVat = exN > 0
                ? exN
                : (M() ? M().withoutVat(withN, vatPct) : Math.round(withN / (1 + vatPct / 100)));
              const sumWithVat = exN > 0
                ? (M() ? M().withVat(exN, vatPct) : Math.round(exN * (1 + vatPct / 100)))
                : withN;
              await applyStatusChange(row, {
                registry_status: next,
                submission_price: baseNoVat,
                submission_price_with_vat: sumWithVat,
                vat_pct: vatPct
              });
            } else if (next === 'отмена') {
              const reasonEl = document.getElementById('regArchiveReason');
              const reason = reasonEl ? String(reasonEl.value || '') : '';
              await applyStatusChange(row, {
                registry_status: next,
                archive_reason: reason
              });
            } else {
              await applyStatusChange(row, next);
            }
            hideModal();
          } catch (e) { toast(e.message, 'err'); }
        });
      }
    });
  }

  function fmtAdded(iso) {
    if (!iso) return '—';
    try {
      return new Date(iso).toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric' });
    } catch (_) { return '—'; }
  }

  /** «Андросов Никита Андреевич» → «Андросов Н.А.» (сокращает ширину колонок). */
  function shortFio(name) {
    const s = String(name || '').trim();
    if (!s || s === '—') return '—';
    const parts = s.split(/\s+/);
    if (parts.length < 2) return s;
    const initials = parts.slice(1).map((p) => (p[0] ? p[0].toUpperCase() + '.' : '')).join('');
    return parts[0] + ' ' + initials;
  }

  function renderCustomerCell(row) {
    const name = row.customer_name || '—';
    const inn = row.customer_inn
      ? '<small class="muted" style="display:block;font-size:10px;margin-top:2px">ИНН ' + esc(row.customer_inn) + '</small>'
      : '';
    return '<span class="reg-cell-text reg-customer" title="' + esc(name) + '">' + esc(name) + '</span>' + inn;
  }

  function bindFormCustomerSuggest(inp) {
    if (!inp || inp._regSuggestBound) return;
    inp._regSuggestBound = true;
    const wrap = inp.closest('label') || inp.parentElement;
    if (!wrap) return;
    wrap.style.position = 'relative';
    let dd = wrap.querySelector('.reg-form-cust-dd');
    if (!dd) {
      dd = document.createElement('div');
      dd.className = 'reg-form-cust-dd';
      dd.style.cssText = 'display:none;position:absolute;left:0;right:0;top:100%;z-index:300;background:var(--bg);border:1px solid var(--brd);max-height:220px;overflow:auto;box-shadow:0 6px 16px rgba(0,0,0,.35)';
      wrap.appendChild(dd);
    }
    inp.addEventListener('input', () => {
      const v = inp.value.trim();
      if (v.length < 2) { dd.style.display = 'none'; return; }
      debounce('form-suggest', () => {
        API.suggestCustomers(v).then((items) => {
          if (!items.length) { dd.style.display = 'none'; return; }
          dd.innerHTML = items.slice(0, 8).map((it) => {
            const name = it.name || it.value || it.label || '';
            const inn = it.inn || '';
            const addr = it.address || '';
            return '<div class="reg-cust-opt" data-name="' + esc(name) + '" data-inn="' + esc(inn) + '" style="padding:6px 8px;cursor:pointer;border-bottom:1px solid var(--brd)">' +
              esc(name) +
              (inn ? '<br/><small class="muted">ИНН ' + esc(inn) + '</small>' : '') +
              (addr ? '<br/><small class="muted">' + esc(String(addr).slice(0, 60)) + '</small>' : '') +
              '</div>';
          }).join('');
          dd.style.display = 'block';
          dd.querySelectorAll('.reg-cust-opt').forEach((opt) => {
            opt.addEventListener('mousedown', (e) => {
              e.preventDefault();
              inp.value = opt.dataset.name;
              if (opt.dataset.inn) inp.dataset.inn = opt.dataset.inn;
              dd.style.display = 'none';
            });
          });
        });
      }, 300);
    });
    inp.addEventListener('blur', () => setTimeout(() => { dd.style.display = 'none'; }, 150));
  }

  function renderPurchaseCell(row) {
    if (row.purchase_url) {
      return '<a href="' + esc(row.purchase_url) + '" target="_blank" rel="noopener noreferrer" class="btn mini ghost" title="Ссылка на закупку">↗</a>';
    }
    return '<span class="muted">—</span>';
  }

  function openDetail(row) {
    if (window.AsgardRegistryDetail) {
      AsgardRegistryDetail.open(row, refresh);
      return;
    }
    openRowFormModal(row, false);
  }

  function openRowFormModal(row, isNew) {
    // st/dl — снимки для formHtml(). После создания строки их обязательно пересчитать:
    // иначе экран «Загрузите документы» рисуется из пустых/устаревших значений (D-198).
    let st = row.registry_status || 'рассмотрение';
    let dl = row.docs_deadline ? API.fmtDateIso(row.docs_deadline) : '';
    let tenderId = row.id || null;
    let savedNew = false;
    let docsMode = false;

    function formHtml(showDocs) {
      const docsBlock = showDocs
        ? '<div id="regDocsHost"></div>'
        : (isNew ? API.renderRegistryDocsPlaceholderHtml() : '<div id="regDocsHost"></div>');
      const paid = !!row.participation_paid;
      const feeVal = row.participation_fee != null ? row.participation_fee : '';
      // Правка карточки (D-189/D-237):
      //  - immutable (заказчик/ИНН, НМЦК) — только ADMIN, при создании заполняются свободно;
      //  - PM/HEAD_PM — только комментарий ТО;
      //  - срок подачи, «Платное участие», ссылка, статус, комментарий — доступны ТО и после загрузки документов.
      const fullEdit = isNew || canEditFullCard();
      const commentOnly = !isNew && canEditCommentOnly();
      const dis = (field) => {
        if (isNew) return '';
        if (commentOnly) return field === 'comment' ? '' : ' disabled';
        if (IMMUTABLE_CARD_FIELDS.indexOf(field) >= 0) return canEditImmutable() ? '' : ' disabled';
        if (fullEdit) return '';
        return ' disabled';
      };
      const immutNote = (!isNew && !commentOnly && !canEditImmutable())
        ? '<p class="muted" style="font-size:11px;margin:-4px 0 0">Заказчик, ИНН и НМЦ зафиксированы при заведении карточки. Остальные поля, включая срок подачи, доступны для правки.</p>'
        : '';
      return '<div class="reg-form-modal" style="display:grid;gap:10px">' +
        '<label style="position:relative">Заказчик <small class="muted">(название или ИНН — подскажем из ДаДата)</small>' +
        '<input class="inp" id="regFormCustomer" data-inn="' + esc(row.customer_inn || '') + '" value="' + esc(row.customer_name || '') + '" placeholder="Начните вводить…" style="width:100%;margin-top:4px"' + dis('customer') + '/></label>' +
        '<label>Тендер<input class="inp" id="regFormTitle" value="' + esc(row.tender_title || '') + '" style="width:100%;margin-top:4px"' + dis('title') + '/></label>' +
        '<div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">' +
        '<label>НМЦ<input class="inp" id="regFormPrice" type="number" value="' + (row.tender_price != null ? row.tender_price : '') + '" style="width:100%;margin-top:4px"' + dis('price') + '/></label>' +
        '<label>Срок подачи <span class="req">*</span><input class="inp" id="regFormDeadline" type="date" value="' + dl + '" required style="width:100%;margin-top:4px"' + dis('deadline') + '/></label></div>' +
        immutNote +
        '<p class="muted" id="regFormAnalysisHint" style="font-size:11px;margin:-4px 0 0"></p>' +
        '<label style="display:flex;align-items:center;gap:8px;margin:0">' +
        '<input type="checkbox" id="regFormPaid"' + (paid ? ' checked' : '') + (commentOnly ? ' disabled' : '') + '/>' +
        ' Платное участие</label>' +
        '<label id="regFormFeeWrap" style="' + (paid ? '' : 'display:none;') + '">Ориентировочная стоимость (сгорит при проигрыше), ₽' +
        '<input class="inp" id="regFormFee" type="number" min="1" step="0.01" value="' + esc(feeVal) + '" style="width:100%;margin-top:4px"' + (commentOnly ? ' disabled' : '') + '/></label>' +
        '<label>Ссылка на закупку<input class="inp" id="regFormPurchaseUrl" type="url" value="' + esc(row.purchase_url || '') + '" placeholder="zakupki.gov.ru / B2B…" style="width:100%;margin-top:4px"' + dis('purchase') + '/></label>' +
        '<label>Статус<select class="inp" id="regFormStatus" style="width:100%;margin-top:4px"' + dis('status') + '>' +
        API.REGISTRY_STATUSES.map((s) =>
          '<option value="' + s.value + '"' + (st === s.value ? ' selected' : '') + '>' + esc(s.label) + '</option>'
        ).join('') + '</select></label>' +
        '<label>Комментарий<textarea class="inp" id="regFormComment" rows="3" style="width:100%;margin-top:4px"' + dis('comment') + '>' + esc(row.comment_to || '') + '</textarea></label>' +
        docsBlock +
        '<div style="display:flex;gap:8px;margin-top:4px">' +
        (showDocs
          ? ((fullEdit || commentOnly) ? '<button type="button" class="btn" id="regFormSave">Сохранить</button>' : '') +
            '<button type="button" class="btn ghost" id="regFormDone">Готово</button>'
          : '<button type="button" class="btn" id="regFormSave">' + (isNew ? 'Добавить' : 'Сохранить') + '</button>' +
            '<button type="button" class="btn ghost" id="regFormCancel">Отмена</button>') + '</div></div>';
    }

    function syncPaidFeeUi() {
      const paid = !!document.getElementById('regFormPaid')?.checked;
      const wrap = document.getElementById('regFormFeeWrap');
      if (wrap) wrap.style.display = paid ? '' : 'none';
      updateAnalysisHint();
    }

    function updateAnalysisHint() {
      const el = document.getElementById('regFormAnalysisHint');
      if (!el) return;
      const docs = document.getElementById('regFormDeadline')?.value || '';
      const paid = !!document.getElementById('regFormPaid')?.checked;
      const prev = previewAnalysisDeadline(docs, paid, row.created_at || null);
      if (!prev || !prev.deadline) {
        el.textContent = '';
        return;
      }
      let msg = 'Внутренний срок анализа: ' + fmtFullDate(prev.deadline) +
        ' (' + prev.days + ' раб. дн. до подачи)';
      if (prev.tight) msg += ' · мало времени до подачи';
      el.textContent = msg;
      el.style.color = prev.tight ? 'var(--warn, #b45309)' : '';
    }

    function mountForm(showDocs) {
      docsMode = !!showDocs;
      const root = document.querySelector('.reg-form-modal')?.closest('.modal-body') || document.querySelector('.reg-form-modal')?.parentElement;
      const modalRoot = document.querySelector('.reg-form-modal');
      // Подсказки/связки полей нужны и в режиме документов — там теперь тоже можно править (D-189).
      bindFormCustomerSuggest(document.getElementById('regFormCustomer'));
      document.getElementById('regFormPaid')?.addEventListener('change', syncPaidFeeUi);
      document.getElementById('regFormDeadline')?.addEventListener('change', updateAnalysisHint);
      document.getElementById('regFormDeadline')?.addEventListener('input', updateAnalysisHint);
      syncPaidFeeUi();
      document.getElementById('regFormCancel')?.addEventListener('click', () => {
        hideModal();
        if (savedNew || !isNew) {
          refresh();
          onRefreshCb && onRefreshCb();
        }
      });
      if (showDocs && tenderId && modalRoot) {
        API.bindRegistryDocs(modalRoot, tenderId);
        setTimeout(() => {
          modalRoot.querySelector('#regDocsHost')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }, 80);
      }
      document.getElementById('regFormDone')?.addEventListener('click', () => {
        hideModal();
        refresh();
        onRefreshCb && onRefreshCb();
      });
      document.getElementById('regFormSave')?.addEventListener('click', async () => {
        const custInp = document.getElementById('regFormCustomer');
        const paid = !!document.getElementById('regFormPaid')?.checked;
        const feeRaw = document.getElementById('regFormFee')?.value;
        const fee = feeRaw === '' || feeRaw == null ? null : Number(feeRaw);
        if (paid && !(fee > 0)) {
          toast('Укажите ориентировочную стоимость платного участия', 'err');
          return;
        }
        const body = {
          customer_name: custInp?.value?.trim() || '',
          customer_inn: custInp?.dataset?.inn?.trim() || null,
          tender_title: document.getElementById('regFormTitle')?.value?.trim() || '',
          tender_price: (() => {
            const v = document.getElementById('regFormPrice')?.value;
            return v === '' || v == null ? null : Number(v);
          })(),
          docs_deadline: document.getElementById('regFormDeadline')?.value || null,
          purchase_url: document.getElementById('regFormPurchaseUrl')?.value?.trim() || null,
          comment_to: document.getElementById('regFormComment')?.value || '',
          participation_paid: paid,
          participation_fee: paid ? fee : null
        };
        const nextStatus = document.getElementById('regFormStatus')?.value || st;
        if (!body.docs_deadline) {
          toast('Укажите дату подачи (срок)', 'err');
          return;
        }
        try {
          if (isNew) {
            if (!body.customer_name && !body.tender_title) {
              toast('Укажите заказчика или тендер', 'err');
              return;
            }
            let res;
            try {
              res = await API.createRegistryRowWithDupConfirm(
                Object.assign({}, body, { registry_status: nextStatus })
              );
            } catch (e) {
              if (e && e.cancelled) return;
              throw e;
            }
            tenderId = res.tender?.id || res.id;
            // D-198: экран «Загрузите документы» ниже рисуется из `row` (formHtml читает
            // row.customer_name / row.tender_title / row.tender_price / dl / st). Бэк отдаёт
            // строку через RETURNING *, поэтому переносим её в `row` целиком — иначе поля
            // показываются пустыми, а `isNew` остаётся true и «Сохранить» создаёт дубль.
            if (res.tender) Object.assign(row, res.tender);
            row.id = tenderId;
            // Значения из формы — источник правды для только что созданной строки
            // (на случай, если бэк нормализовал/обрезал ввод).
            row.customer_name = body.customer_name;
            row.customer_inn = body.customer_inn;
            row.tender_title = body.tender_title;
            row.tender_price = body.tender_price;
            row.docs_deadline = body.docs_deadline;
            row.purchase_url = body.purchase_url;
            row.comment_to = body.comment_to;
            row.registry_status = nextStatus;
            row.participation_paid = paid;
            row.participation_fee = paid ? fee : null;
            // Пересчитываем снимки, которые читает formHtml().
            st = nextStatus;
            dl = row.docs_deadline ? API.fmtDateIso(row.docs_deadline) : '';
            // Строка создана: дальше это ПРАВКА уже существующей карточки, а не создание
            // новой (закрывает повторный POST и PATCH /undefined).
            isNew = false;
            savedNew = true;
            toast('Строка добавлена — загрузите документы ниже', 'ok');
            if (typeof AsgardUI.replaceModal === 'function') {
              AsgardUI.replaceModal({
                title: 'Загрузите документы · строка #' + tenderId,
                html: formHtml(true),
                wide: true
              });
            } else {
              hideModal();
              showModal({
                title: 'Загрузите документы · строка #' + tenderId,
                html: formHtml(true),
                wide: true,
                onMount: () => mountForm(true)
              });
              return;
            }
            mountForm(true);
          } else {
            // PM/HEAD_PM шлют только комментарий — остальное бэк всё равно отвергнет 403 (D-189).
            // Срок подачи (docs_deadline) шлём только тем, кто вправе его менять (ТО/HEAD_TO/ADMIN):
            // РП его не правит, а лишний PATCH дал бы 403 (D-237).
            const commentOnlySave = canEditCommentOnly();
            const fields = commentOnlySave
              ? ['comment_to']
              : (canEditDeadlineCell()
                ? ['customer_name', 'customer_inn', 'tender_title', 'tender_price', 'docs_deadline', 'purchase_url', 'comment_to']
                : ['customer_name', 'customer_inn', 'tender_title', 'purchase_url', 'comment_to']);
            for (const f of fields) {
              const prev = row[f];
              let next = body[f];
              if (f === 'docs_deadline') {
                if (API.fmtDateIso(prev) === next) continue;
              } else if (f === 'tender_price') {
                const pn = prev != null ? Number(prev) : null;
                const nn = next != null ? Number(next) : null;
                if (pn === nn) continue;
              } else if ((prev != null ? prev : '') === (next != null ? next : '')) {
                continue;
              }
              await API.patchRegistryField(row.id, f, next);
            }
            const prevPaid = !!row.participation_paid;
            const prevFee = row.participation_fee != null ? Number(row.participation_fee) : null;
            if (!commentOnlySave && (prevPaid !== paid || prevFee !== (paid ? fee : null))) {
              await API.patchRegistryField(row.id, 'participation', {
                participation_paid: paid,
                participation_fee: paid ? fee : null
              });
            }
            if (!commentOnlySave && nextStatus !== st) {
              await applyStatusChange(row, nextStatus);
              hideModal();
              refresh();
              onRefreshCb && onRefreshCb();
              return;
            }
            // В режиме документов модалку не закрываем: ТО правит карточку, не теряя список файлов.
            if (docsMode) {
              row.customer_name = body.customer_name;
              row.customer_inn = body.customer_inn;
              row.tender_title = body.tender_title;
              row.tender_price = body.tender_price;
              if (canEditDeadlineCell()) row.docs_deadline = body.docs_deadline;
              row.purchase_url = body.purchase_url;
              row.comment_to = body.comment_to;
              row.participation_paid = paid;
              row.participation_fee = paid ? fee : null;
              toast('Сохранено', 'ok');
              refresh();
              onRefreshCb && onRefreshCb();
              return;
            }
            toast('Сохранено', 'ok');
            hideModal();
            refresh();
            onRefreshCb && onRefreshCb();
          }
        } catch (e) { toast(e.message, 'err'); }
      });
    }

    showModal({
      title: isNew ? 'Новая строка реестра' : 'Редактирование #' + row.id,
      html: formHtml(!!tenderId && !isNew),
      wide: true,
      onMount: () => mountForm(!!tenderId && !isNew)
    });
  }

  function openAddRowModal() {
    openRowFormModal({
      customer_name: '',
      tender_title: '',
      tender_price: null,
      docs_deadline: null,
      registry_status: 'рассмотрение',
      comment_to: ''
    }, true);
  }

  /**
   * Кнопка ТКП в реестре:
   *  - нет ТКП + просчёт готов → «ТКП через ИИ» (создать);
   *  - ТКП уже есть → «ТКП создано» (открыть существующее для правки/скачивания).
   * Логика «можно ли» — в tkp-ai-modal.js.
   */
  function tkpAiButton(row) {
    if (!window.AsgardTkpAi) return '';
    let offer = false;
    let open = false;
    try {
      offer = typeof AsgardTkpAi.canOffer === 'function' && AsgardTkpAi.canOffer(row);
      open = typeof AsgardTkpAi.canOpen === 'function' && AsgardTkpAi.canOpen(row);
    } catch (_) { offer = false; open = false; }
    // open достаточно: id может добраться openExisting по tender_id,
    // если API ещё не отдал tkp_id (на проде так и пропала кнопка).
    if (open) {
      const tidAttr = row.tkp_id
        ? (' data-tkp-id="' + Number(row.tkp_id) + '"')
        : '';
      return '<button type="button" class="btn mini reg-tkp-open" data-id="' + row.id + '"'
        + tidAttr
        + ' title="ТКП уже создано — открыть для правки и скачивания Word/PDF"'
        + ' style="margin-top:6px">📄 ТКП создано</button>';
    }
    if (!offer) return '';
    return '<button type="button" class="btn mini reg-tkp-ai" data-id="' + row.id + '"'
      + ' title="Сформировать ТКП по готовому просчёту: ИИ пишет текст, суммы берём из просчёта"'
      + ' style="margin-top:6px">🤖 ТКП через ИИ</button>';
  }

  function rpCell(row) {    const rev = row.rp_review;
    const qIcon = threadQuestionIcon(row);
    let core = '';
    if (rev && rev.director_review_status === 'pending') {
      core = '<button type="button" class="pill warn reg-rp-view" data-id="' + row.id + '">У директора</button>';
    } else if (rev && rev.director_review_status === 'rejected') {
      core = '<button type="button" class="reg-rp-decision reg-rp-decision-reject reg-rp-view" data-id="' + row.id + '" title="Отклонено директором">✕ Отклонено</button>';
    } else if (rev && rev.director_review_status === 'approved') {
      // Просчёт прошёл через директора: «Цена согласована» + ИИ-кнопка.
      // Раньше здесь кнопки не было — при согласовании директором ТКП через ИИ
      // было недоступно, хотя просчёт закрыт.
      core = '<button type="button" class="pill ok reg-rp-view" data-id="' + row.id + '">Цена согласована</button>' +
        '<div class="muted" style="font-size:10px;margin-top:2px">Отчёт готов</div>' +
        tkpAiButton(row);
    } else if (rev && rev.is_final && rev.decision === 'reject') {
      core = '<button type="button" class="reg-rp-decision reg-rp-decision-reject reg-rp-view" data-id="' + row.id + '" title="РП рекомендует не подавать">✕ Не подаём</button>';
    } else if (rev && rev.is_final && rev.decision === 'submit') {
      // Ниже порога директор не вызывался — цена зафиксирована просчётом РП.
      core = '<button type="button" class="pill ok reg-rp-view" data-id="' + row.id + '">Цена согласована</button>' +
        '<div class="muted" style="font-size:10px;margin-top:2px">Отчёт готов</div>' +
        tkpAiButton(row);
    } else if (rev && rev.is_final) {
      core = '<button type="button" class="pill ok reg-rp-view" data-id="' + row.id + '">Отчёт готов</button>';
    } else if (rev && rev.analysis_finalized_at && !rev.is_final) {
      if (rev.decision === 'submit') {
        core = '<button type="button" class="reg-rp-decision reg-rp-decision-submit reg-rp-view" data-id="' + row.id + '">Подаём</button>' +
          '<div class="muted" style="font-size:10px;margin-top:2px">Анализ готов</div>';
      } else if (rev.decision === 'reject') {
        core = '<button type="button" class="reg-rp-decision reg-rp-decision-reject reg-rp-view" data-id="' + row.id + '">Не подаём</button>' +
          '<div class="muted" style="font-size:10px;margin-top:2px">Анализ готов</div>';
      } else {
        core = '<button type="button" class="pill ok reg-rp-view" data-id="' + row.id + '">Анализ готов</button>';
      }
    } else if (rev && !rev.is_final) {
      let pre = '';
      if (rev.decision === 'submit') {
        pre = '<div class="reg-rp-predec reg-rp-predec-submit">предв. Подаём</div>';
      } else if (rev.decision === 'reject') {
        pre = '<div class="reg-rp-predec reg-rp-predec-reject">предв. Не подаём</div>';
      }
      core = '<button type="button" class="pill warn reg-rp-view" data-id="' + row.id + '">Черновик</button>' + pre;
    } else {
      core = '<span class="pill muted">ожидает</span>';
    }
    return '<div class="reg-rp-cell">' + qIcon + core + '</div>';
  }

  function threadQuestionIcon(row) {
    const n = Number(row.thread_unread_count) || 0;
    const preview = row.thread_last_question_preview;
    if (!n && !preview) return '';
    const who = row.thread_last_question_author ? (row.thread_last_question_author + ': ') : '';
    const tip = preview
      ? (who + preview)
      : ('Есть вопросы РП' + (n ? ' (' + n + ')' : ''));
    const badge = n > 0 ? '<span class="reg-thread-q-badge">' + (n > 9 ? '9+' : n) + '</span>' : '';
    return '<button type="button" class="reg-thread-q-btn reg-rp-chat" data-id="' + row.id + '" title="' + esc(tip) + '">⚠' + badge + '</button>';
  }

  function actionControls(row, action) {
    if (!action.needs) return '';
    if (action.type === 'won') {
      const opts = pmsCache.map((p) => '<option value="' + p.id + '">' + esc(p.name) + '</option>').join('');
      return '<select class="inp reg-win-pm" data-id="' + row.id + '" style="min-width:140px;font-size:12px"><option value="">РП на работу</option>' + opts +
        '</select><button type="button" class="btn mini reg-win-go" data-id="' + row.id + '">OK</button>';
    }
    if (action.type === 'decide') {
      return '<button type="button" class="pill ok mini reg-rp-view" data-id="' + row.id + '">Смотреть отчёт</button>' +
        tkpAiButton(row);
    }
    if (action.type === 'rp_reject') {
      return '<button type="button" class="btn mini ghost reg-rp-view" data-id="' + row.id + '">Открыть</button>' +
        '<button type="button" class="btn mini reg-to-archive" data-id="' + row.id + '">В архив</button>';
    }
    if (action.type === 'draft') {
      return '<button type="button" class="btn mini ghost reg-rp-view" data-id="' + row.id + '">Открыть</button>';
    }
    if (action.type === 'analysis_assign' || action.type === 'assign') {
      const calcName = row.calculator_user_name || row.rp_review?.calculator_name || '';
      const calcId = row.calculator_user_id != null ? Number(row.calculator_user_id)
        : (row.rp_review && row.rp_review.calculator_user_id != null ? Number(row.rp_review.calculator_user_id) : null);
      const mine = calcId != null && calcId === Number((dutyUser() || {}).id);
      let h = '<button type="button" class="btn mini ghost reg-rp-view" data-id="' + row.id + '">Открыть</button>';
      // «Считаю сам» — только если просчёт ещё не за мной: иначе кнопка предлагает
      // забрать у себя же и путает (D-537).
      if (!mine) {
        h += '<button type="button" class="btn mini ghost reg-self-calc" data-id="' + row.id + '">Считаю сам</button>';
      }
      if (calcName) {
        h += '<span class="muted" style="font-size:11px;margin-left:4px">' + esc(calcName) + (mine ? ' — вы' : '') + ' считает</span>';
      } else if (!mine) {
        h += '<span class="muted" style="font-size:11px;margin-left:4px">считает дежурный РП</span>';
      }
      return h;
    }
    if (action.type === 'director_wait') {
      return '<span class="pill warn">Ожидает директора</span>' +
        '<button type="button" class="btn mini ghost reg-rp-view" data-id="' + row.id + '" style="margin-left:6px">Открыть</button>';
    }
    if (action.type === 'wait') {
      const calcName = row.calculator_user_name || row.rp_review?.calculator_name || '';
      // Анализ ведёт дежурный РП; ТО может взять анализ сам — зеркало «Считаю сам» (D-203).
      const canTakeAnalysis = ['TO', 'HEAD_TO', 'ADMIN'].includes(currentUserRole());
      const ownerId = row.analysis_owner_user_id || row.rp_review?.analysis_owner_user_id || null;
      const ownerName = row.analyst_name || row.rp_review?.analyst_name || '';
      const mine = ownerId != null && Number(ownerId) === Number((dutyUser() || {}).id);
      let h = '<button type="button" class="btn mini ghost reg-rp-view" data-id="' + row.id + '">Открыть</button>';
      if (canTakeAnalysis && !mine) {
        h += '<button type="button" class="btn mini ghost reg-analysis-self" data-id="' + row.id + '"' +
          (ownerId ? ' title="Анализ уже ведёт ' + esc(ownerName) + '"' : '') + '>Анализирую сам</button>';
      }
      if (calcName) {
        h += '<span class="muted" style="font-size:11px;margin-left:4px">' + esc(calcName) + ' считает</span>';
      }
      return h;
    }
    return '';
  }

  function renderActionCell(row) {
    const action = getRowActionState(row);
    if (!action.needs) return '<span class="muted">—</span>';
    const controls = actionControls(row, action);
    return '<div class="reg-action-head reg-action-tone-' + action.tone + '">' +
      '<span class="reg-action-dot"></span>' +
      '<span class="reg-action-label">' + esc(action.label) + '</span></div>' +
      (controls ? '<div class="reg-action-controls">' + controls + '</div>' : '');
  }

  function openWinModal(tender) {
    if (typeof onOpenWinCb === 'function') { onOpenWinCb(tender); return; }
    const html = '<p>' + esc(tender.customer_name) + ' — ' + esc(tender.tender_title) + '</p>' +
      '<label>РП на работу<select class="inp" id="winWorkPm" style="width:100%;margin-top:4px"><option value="">— выберите —</option></select></label>' +
      '<div style="display:flex;gap:8px;margin-top:16px">' +
      '<button type="button" class="btn" id="winWorkSubmit">Создать работу</button>' +
      '<button type="button" class="btn ghost" id="winWorkCancel">Отмена</button></div>';
    showModal({
      title: 'Выиграли — создать работу',
      html,
      wide: true,
      onMount: () => {
        const sel = document.getElementById('winWorkPm');
        pmsCache.forEach((p) => {
          const o = document.createElement('option');
          o.value = p.id;
          o.textContent = p.name;
          if (tender.responsible_pm_id === p.id) o.selected = true;
          sel.appendChild(o);
        });
        document.getElementById('winWorkCancel')?.addEventListener('click', hideModal);
        document.getElementById('winWorkSubmit')?.addEventListener('click', async () => {
          const pmId = Number(document.getElementById('winWorkPm')?.value);
          if (!pmId) { toast('Выберите РП', 'err'); return; }
          try {
            await API.createRegistryWork(tender.id, pmId);
            toast('Работа создана', 'ok');
            hideModal();
            refresh();
            onRefreshCb && onRefreshCb();
          } catch (e) { toast(e.message, 'err'); }
        });
      }
    });
  }

  function renderLegend() {
    let h = '<div class="reg-status-legend">';
    STATUS_LEGEND.forEach((s) => {
      const active = state.statusFilter === s.value ? ' active' : '';
      h += '<button type="button" class="reg-legend-chip' + active + ' ' + s.cls + '" data-leg="' + s.value + '">' +
        '<span class="reg-legend-swatch"></span>' + esc(s.label) + '</button>';
    });
    if (state.statusFilter) {
      h += '<button type="button" class="btn mini ghost" id="regLegendClear">Все</button>';
    }
    return h + '</div>';
  }

  function handleDeepLink(rows) {
    if (deepLinkHandled || !rows.length) return;
    const hash = location.hash || '';
    const qs = hash.includes('?') ? hash.split('?')[1] : '';
    const params = new URLSearchParams(qs);
    const tid = params.get('id') || params.get('open');
    if (!tid) return;
    const row = rows.find((r) => String(r.id) === String(tid));
    if (!row) return;
    deepLinkHandled = true;
    const extra = params.get('rp') === 'chat' ? { initialTab: 'thread' } : {};
    openRpReviewModal(row, Object.assign({ viewAsTo: true }, extra));
  }

  function ensurePeriodFilter(legacyPeriod) {
    if (state.periodFilter) return state.periodFilter;
    if (window.TenderPeriodFilter) {
      state.periodFilter = window.TenderPeriodFilter.fromLegacyPeriod(
        legacyPeriod != null ? legacyPeriod : state.period
      );
    } else {
      state.periodFilter = {
        mode: 'month',
        month: state.period === 'current' ? '' : (state.period || ''),
        quick: 'all',
        dateFrom: '',
        dateTo: '',
        dateField: 'created_at'
      };
    }
    return state.periodFilter;
  }

  function mountPeriodWidget() {
    const host = document.getElementById('regPeriodHost');
    if (!host) return;
    if (periodWidget && periodWidget.destroy) {
      try { periodWidget.destroy(); } catch (_) {}
      periodWidget = null;
    }
    ensurePeriodFilter();
    if (!window.TenderPeriodFilterUI) {
      host.innerHTML = '<select class="inp" id="regPeriodSel"></select>';
      const sel = host.querySelector('#regPeriodSel');
      API.buildRegistryPeriodOptions().forEach((o) => {
        const opt = document.createElement('option');
        opt.value = o.value;
        opt.textContent = o.label;
        if (o.value === state.period) opt.selected = true;
        sel.appendChild(opt);
      });
      sel.addEventListener('change', (e) => {
        state.period = e.target.value;
        state.periodFilter = window.TenderPeriodFilter
          ? window.TenderPeriodFilter.fromLegacyPeriod(state.period)
          : null;
        state.burnOnly = false;
        if (typeof onClearBurnCb === 'function') onClearBurnCb();
        refresh();
      });
      return;
    }
    periodWidget = window.TenderPeriodFilterUI.mount(host, {
      state: state.periodFilter,
      onChange: (next) => {
        state.periodFilter = next;
        if (window.TenderPeriodFilter) {
          const q = window.TenderPeriodFilter.toQueryParams(next);
          state.period = q.period || '';
        }
        state.burnOnly = false;
        if (typeof onClearBurnCb === 'function') onClearBurnCb();
        refresh();
      }
    });
  }

  function renderToolbar(total, periodOptions, actionCount) {
    const statusOpts = '<option value="">Все статусы</option>' + API.REGISTRY_STATUSES.map((s) =>
      '<option value="' + s.value + '"' + (state.statusFilter === s.value ? ' selected' : '') + '>' + esc(s.label) + '</option>'
    ).join('');
    return '<div class="reg-toolbar">' +
      '<label class="reg-toolbar-field reg-toolbar-search"><span class="muted">Поиск</span>' +
      '<input class="inp" id="regSearchInp" placeholder="Заказчик, № реестра, предмет…" value="' + esc(state.searchInput) + '"/></label>' +
      '<div class="reg-toolbar-field reg-toolbar-period"><span class="muted">Период</span>' +
      '<div id="regPeriodHost"></div></div>' +
      '<label class="reg-toolbar-field"><span class="muted">Статус</span>' +
      '<select class="inp" id="regStatusSel">' + statusOpts + '</select></label>' +
      '<span class="reg-toolbar-meta muted">' + total + ' тендеров' +
      (actionCount ? ' · ' + actionCount + ' требуют действия' : '') + '</span>' +
      (state.burnOnly ? '<button type="button" class="reg-burn-chip" id="regBurnClear">🔥 Горящие ×</button>' : '') +
      '<label class="reg-toolbar-field"><span class="muted">Строк</span>' +
      '<select class="inp" id="regLimitSel">' +
      [100, 500, 1000, 2000].map((n) =>
        '<option value="' + n + '"' + (state.limit === n ? ' selected' : '') + '>' + (n >= 1000 ? (n / 1000) + 'k' : String(n)) + '</option>'
      ).join('') + '</select></label>' +
      '<button type="button" class="btn mini ghost" id="regSortReset"' + (state.sortKey ? '' : ' hidden') + '>↺ Сброс сортировки</button>' +
      '<button type="button" class="btn mini ghost" id="regFiltersReset"' +
      ((state.statusFilter || state.searchQ || hasColFilters() || state.burnOnly) ? '' : ' hidden') +
      '>Сбросить все фильтры</button>' +
      '<button type="button" class="btn mini" id="regAddRow">+ Строка</button>' +
      '<button type="button" class="btn mini ghost" id="regRefresh">↻</button>' +
      '<a href="#/pm-calculations" class="btn mini ghost">Просчёты РП</a>' +
      '</div>' +
      '<p class="muted reg-toolbar-hint">Период: месяц / даты от–до · фильтр по дате внесения или сроку подачи · статус — клик по плашке</p>';
  }

  function renderRow(row) {
    const st = row.registry_status || 'рассмотрение';
    const cls = STATUS_CLASS[st] || '';
    const action = getRowActionState(row);
    const rpPill = rpCell(row);
    const score = row.score;
    const scoreTxt = score ? score.win_chance_pct + '% (' + (score.tenders_count || 0) + ')' : '—';
    const scoreTitle = esc(scoreTooltip(score));
    const calcName = row.calculator_user_name || row.rp_review?.calculator_name || '—';
    const title = row.tender_title || '—';
    const docIcon = (row.doc_count > 0) ? '<span title="Есть документы" style="margin-right:4px">📎</span>' : '';
    const actionCls = action.needs ? ' reg-row-needs-action reg-action-tone-' + action.tone : '';
    const rejectCls = (row.rp_review && row.rp_review.is_final && row.rp_review.decision === 'reject' && st !== 'отмена')
      ? ' reg-row-rp-reject' : '';
    const unreadCls = row.review_unread ? ' reg-row-unread' : '';
    const regNo = row.registry_no != null ? row.registry_no : row.id;
    const unreadDot = row.review_unread ? '<span class="reg-unread-dot" title="Новый отчёт"></span>' : '';
    const submission = formatSubmissionCell(row);
    const submitHtml = submission
      ? ('<div class="reg-submit-cell"><div class="reg-submit-main">' + esc(submission.withVat) + '</div>' +
         '<div class="reg-submit-vat muted">' + esc(submission.vatLine) + '</div></div>')
      : '<span class="muted">—</span>';
    const comment = row.comment_to || '';
    const dlIso = row.docs_deadline ? API.fmtDateIso(row.docs_deadline) : '';
    // Собираем ФИО для title объединённой ячейки (видно при наведении)
    const cpTitle = [title, row.customer_name || '—', row.customer_inn ? 'ИНН ' + row.customer_inn : ''].filter(Boolean).join(' · ');
    return '<tr class="reg-row ' + cls + actionCls + rejectCls + unreadCls + '" data-id="' + row.id + '">' +
      '<td class="reg-editable reg-cell-work" title="' + esc(cpTitle) + '">' +
      '<div class="reg-work-top"><span class="reg-no-inline" title="№ реестра">' + unreadDot + esc(regNo) + '</span>' +
      '<span class="reg-cell-text reg-title">' + docIcon + esc(title) + '</span></div>' +
      renderCustomerCell(row) +
      '</td>' +
      '<td class="reg-col-money"><span class="reg-cell-text reg-price-text" title="' + esc(formatMoney(row.tender_price)) + '">' + esc(formatMoney(row.tender_price)) + '</span></td>' +
      '<td class="reg-col-money reg-col-submit">' + submitHtml + '</td>' +
      '<td class="reg-col-date reg-deadline-cell' + (canEditDeadlineCell() ? '' : ' reg-deadline-readonly') +
      '" data-id="' + row.id + '" data-value="' + esc(dlIso) + '"' +
      (canEditDeadlineCell() ? ' title="Клик — изменить срок"' : ' title="Срок подачи меняет ТО или администратор"') + '>' +
      '<span class="reg-cell-text reg-deadline-text">' + esc(fmtShortDate(row.docs_deadline)) + '</span></td>' +
      '<td class="reg-col-participation reg-participation-cell' + (canEditFullCard() ? ' reg-participation-editable' : '') +
      '" data-id="' + row.id + '"' +
      (canEditFullCard() ? ' title="Клик — изменить сбор за участие"' : ' title="Сбор за участие меняет ТО"') + '>' +
      participationCell(row) + '</td>' +
      '<td>' + statusPill(st, row.id) + '</td>' +
      '<td class="muted reg-col-person" style="font-size:12px" title="' + esc(row.analyst_name || '') + '">' + esc(shortFio(row.analyst_name)) + '</td>' +
      '<td class="muted reg-col-person" style="font-size:12px" title="' + esc(calcName) + '">' + esc(shortFio(calcName)) + '</td>' +
      '<td>' + rpPill + '</td>' +
      '<td class="reg-col-comment"><div class="reg-comment-full">' + (comment ? esc(comment) : '<span class="muted">—</span>') + '</div></td>' +
      '<td class="muted reg-col-person" style="font-size:11px" title="' + esc(row.created_by_name || '') + '">' + esc(shortFio(row.created_by_name)) + '</td>' +
      '<td class="muted reg-col-date" style="font-size:11px" title="' + esc(row.created_at || '') + '">' + esc(fmtShortDate(row.created_at)) + '</td>' +
      '<td class="reg-purchase-cell">' + renderPurchaseCell(row) + '</td>' +
      '<td class="reg-action-cell">' + renderActionCell(row) + '</td>' +
      '<td><button type="button" class="btn mini ghost reg-detail" data-id="' + row.id + '" title="Карточка">⋯</button></td>' +
      '</tr>';
  }

  function renderTableHead() {
    return SORT_COLUMNS.map((c) => renderSortTh(c.key, c.label, c.filterKey)).join('') +
      '<th class="reg-th-nosort" title="Ссылка на закупку">↗</th>' +
      '<th class="reg-th-nosort"></th>';
  }

  function renderTable(rows) {
    const filtered = filterRows(rows);
    const sorted = sortRows(filtered);
    if (!filtered.length) {
      return renderArchiveSearchBar() +
        '<div class="reg-empty">' +
        '<div class="reg-empty-ic" aria-hidden="true">' + (state.burnOnly ? '🔥' : '📋') + '</div>' +
        '<div class="reg-empty-title">' + (state.burnOnly ? 'Нет горящих дедлайнов' : 'Нет записей за период') + '</div>' +
        '<div class="reg-empty-msg">' + (state.burnOnly
          ? 'Снимите фильтр или смените период — возможно, всё уже обработано.'
          : (state.archiveSearch && state.archiveSearch.total > 0
            ? 'В активных нет — но в архиве есть совпадения (плашка выше).'
            : 'Смените период или добавьте строку вручную.')) + '</div>' +
        '<div class="reg-empty-actions">' +
        (state.burnOnly ? '<button type="button" class="btn mini" id="regBurnClearEmpty">Сбросить горящие</button>' : '') +
        '<button type="button" class="btn mini" id="regAddRowEmpty">+ Строка</button>' +
        '</div></div>';
    }
    let html = renderArchiveSearchBar() +
      '<div class="reg-table-wrap"><table class="tnd-table asg reg-table"><thead><tr>' +
      renderTableHead() +
      '</tr></thead><tbody>';
    sorted.forEach((row) => { html += renderRow(row); });
    html += '</tbody></table></div>';
    const shown = sorted.length;
    html += '<div class="reg-footer muted">' +
      '<span>Всего: <strong>' + (state.totalCount != null ? state.totalCount : shown) + '</strong></span>' +
      '<span>Показано: <strong>' + shown + '</strong> из ' + (state.totalCount != null ? state.totalCount : shown) + '</span>' +
      (state.totalCount != null && state.totalCount > shown
        ? '<span class="muted">· загружено ' + rows.length + ', увеличьте «Строк»</span>' : '') +
      '</div>';
    return html;
  }

  /**
   * Плашка «в архиве тоже есть» над таблицей реестра.
   *
   * Зачем: отменённая строка живёт во вкладке «Архив», а поиск в активных её
   * не показывал — люди заводили дубль, потому что «тендер пропал». Плашка
   * честно говорит, что находка есть, и уводит в архив с тем же запросом.
   */
  function renderArchiveSearchBar() {
    const a = state.archiveSearch;
    if (!a || !(a.total > 0)) return '';
    // При фильтре «Отмена» человек уже смотрит архив — плашка не нужна.
    if (state.statusFilter === 'отмена') return '';
    const clip = (s) => {
      const t = String(s || '').trim();
      return t.length > 40 ? t.slice(0, 40) + '…' : t;
    };
    const names = (a.items || [])
      .slice(0, 2)
      .map((it) => esc(clip(it.customer_name || it.tender_title || ('#' + it.id))))
      .filter(Boolean)
      .join(' · ');
    const more = a.total > 2 ? ' и ещё ' + (a.total - 2) : '';
    return '<div class="reg-archive-found" role="status">' +
      '<span class="reg-archive-found__ic" aria-hidden="true">📁</span>' +
      '<span class="reg-archive-found__txt">В архиве найдено <b>' + a.total + '</b>' +
        (names ? ': ' + names + more : '') +
        ' по запросу «' + esc(a.q || state.searchQ || '') + '»</span>' +
      '<button type="button" class="btn mini reg-archive-found__go">Открыть архив</button>' +
      '</div>';
  }

  function bindArchiveSearchBar() {
    mountEl.querySelectorAll('.reg-archive-found__go').forEach((btn) => {
      btn.addEventListener('click', () => {
        const q = state.searchQ || '';
        if (!q) return;
        // onOpenArchive уводит на вкладку «Архив» с периодом «Всё время»
        if (typeof onOpenArchiveCb === 'function') {
          onOpenArchiveCb(q);
          return;
        }
        // Без колбэка остаёмся внутри: показываем архив этим же запросом.
        state.subtab = 'archive';
        state.archiveSearch = null;
        refresh();
      });
    });
  }

  function renderSkeleton() {
    let rows = '';
    for (let i = 0; i < 8; i++) rows += '<div class="reg-skeleton-row" style="animation-delay:' + (i * 40) + 'ms"></div>';
    return '<div class="reg-skeleton" aria-busy="true" aria-label="Загрузка реестра">' + rows + '</div>';
  }

  function rerenderTable() {
    if (!mountEl) return;
    const periodOptions = API.buildRegistryPeriodOptions();
    const actionCount = countActionRows(filterRows(rowsCache));
    const wrap = mountEl.querySelector('.reg-table-wrap');
    const footer = mountEl.querySelector('.reg-footer');
    if (wrap) {
      const sorted = sortRows(filterRows(rowsCache));
      const tbody = wrap.querySelector('tbody');
      const thead = wrap.querySelector('thead tr');
      if (tbody) tbody.innerHTML = sorted.map((row) => renderRow(row)).join('');
      if (thead) thead.innerHTML = renderTableHead();
      if (footer) {
        const shown = sorted.length;
        footer.innerHTML = '<span>Всего: <strong>' + (state.totalCount != null ? state.totalCount : shown) + '</strong></span>' +
          '<span>Показано: <strong>' + shown + '</strong> из ' + (state.totalCount != null ? state.totalCount : shown) + '</span>' +
          (state.totalCount != null && state.totalCount > shown
            ? '<span class="muted">· загружено ' + rowsCache.length + ', увеличьте «Строк»</span>' : '');
      }
      const resetBtn = document.getElementById('regSortReset');
      if (resetBtn) resetBtn.hidden = !state.sortKey;
      const filtersReset = document.getElementById('regFiltersReset');
      if (filtersReset) {
        filtersReset.hidden = !(state.statusFilter || state.searchQ || hasColFilters() || state.burnOnly);
      }
      const countSpan = mountEl.querySelector('.reg-toolbar .muted');
      if (countSpan) {
        countSpan.innerHTML = (state.totalCount != null ? state.totalCount : rowsCache.length) + ' тендеров' +
          (actionCount ? ' · ' + actionCount + ' нуждают действия' : '') +
          (state.burnOnly ? ' · горящие' : '');
      }
      const legWrap = mountEl.querySelector('.reg-status-legend');
      if (legWrap && legWrap.parentNode) {
        const newLeg = document.createElement('div');
        newLeg.innerHTML = renderLegend();
        legWrap.parentNode.replaceChild(newLeg.firstChild, legWrap);
        bindLegendHandlers();
      }
      bindTable(rowsCache);
      bindSortHandlers();
      bindColFilterHandlers();
    } else {
      mountEl.innerHTML = renderToolbar(state.totalCount, periodOptions, actionCount) +
        renderLegend() + renderTable(rowsCache);
      bindDetailDelegation();
      bindTable(rowsCache);
      bindSortHandlers();
      bindColFilterHandlers();
      bindToolbarHandlers(periodOptions);
      bindLegendHandlers();
    }
  }

  function bindLegendHandlers() {
    mountEl.querySelectorAll('.reg-legend-chip').forEach((btn) => {
      btn.addEventListener('click', () => {
        const v = btn.getAttribute('data-leg') || '';
        state.statusFilter = state.statusFilter === v ? '' : v;
        const sel = document.getElementById('regStatusSel');
        if (sel) sel.value = state.statusFilter;
        rerenderTable();
      });
    });
    document.getElementById('regLegendClear')?.addEventListener('click', () => {
      state.statusFilter = '';
      const sel = document.getElementById('regStatusSel');
      if (sel) sel.value = '';
      rerenderTable();
    });
  }

  function bindSortHandlers() {
    mountEl.querySelectorAll('.reg-th-sort').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        const k = btn.getAttribute('data-sort');
        if (!k) return;
        if (state.sortKey === k) state.sortDir *= -1;
        else { state.sortKey = k; state.sortDir = 1; }
        rerenderTable();
      });
    });
  }

  function bindToolbarHandlers(periodOptions) {
    const searchInp = document.getElementById('regSearchInp');
    if (searchInp) {
      searchInp.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        state.searchInput = searchInp.value;
        state.searchQ = state.searchInput.trim();
        refresh();
      });
      searchInp.addEventListener('input', (e) => {
        state.searchInput = e.target.value;
      });
      searchInp.setAttribute('placeholder', 'Заказчик, № реестра, предмет… (Enter)');
      searchInp.title = 'Поиск запускается по Enter';
    }
    mountPeriodWidget();
    document.getElementById('regStatusSel')?.addEventListener('change', (e) => {
      state.statusFilter = e.target.value;
      rerenderTable();
      const legWrap = mountEl.querySelector('.reg-status-legend');
      if (legWrap) {
        const parent = legWrap.parentNode;
        const newLeg = document.createElement('div');
        newLeg.innerHTML = renderLegend();
        parent.replaceChild(newLeg.firstChild, legWrap);
        bindLegendHandlers();
      }
    });
    document.getElementById('regAddRow')?.addEventListener('click', openAddRowModal);
    document.getElementById('regAddRowEmpty')?.addEventListener('click', openAddRowModal);
    document.getElementById('regRefresh')?.addEventListener('click', refresh);
    const clearBurn = () => {
      state.burnOnly = false;
      if (typeof onClearBurnCb === 'function') onClearBurnCb();
      refresh();
    };
    document.getElementById('regBurnClear')?.addEventListener('click', clearBurn);
    document.getElementById('regBurnClearEmpty')?.addEventListener('click', clearBurn);
    document.getElementById('regLimitSel')?.addEventListener('change', (e) => {
      state.limit = Number(e.target.value) || 1000;
      refresh();
    });
    document.getElementById('regSortReset')?.addEventListener('click', () => {
      state.sortKey = null;
      state.sortDir = 1;
      rerenderTable();
    });
    document.getElementById('regFiltersReset')?.addEventListener('click', () => {
      clearAllFilters();
      const searchInp2 = document.getElementById('regSearchInp');
      if (searchInp2) searchInp2.value = '';
      const statusSel = document.getElementById('regStatusSel');
      if (statusSel) statusSel.value = '';
      refresh();
    });
    document.getElementById('regOpenDutyRoster')?.addEventListener('click', () => {
      if (window.AsgardPmDutyPage && AsgardPmDutyPage.openRosterModal) {
        AsgardPmDutyPage.openRosterModal(() => refresh());
      } else {
        location.hash = '#/pm-calculations';
      }
    });
  }

  function bindColFilterHandlers() {
    mountEl.querySelectorAll('.reg-col-filter').forEach((inp) => {
      inp.addEventListener('click', (e) => e.stopPropagation());
      inp.addEventListener('mousedown', (e) => e.stopPropagation());
      inp.addEventListener('input', (e) => {
        const key = inp.getAttribute('data-col-filter');
        if (!key) return;
        state.colFilters[key] = e.target.value;
        debounce('col-filter-' + key, () => {
          rerenderTable();
          const filtersReset = document.getElementById('regFiltersReset');
          if (filtersReset) {
            filtersReset.hidden = !(state.statusFilter || state.searchQ || hasColFilters() || state.burnOnly);
          }
        }, 200);
      });
    });
  }

  function bindDetailDelegation() {
    if (!mountEl || clickBound) return;
    clickBound = true;
    mountEl.addEventListener('click', (e) => {
      const btn = e.target.closest('.reg-detail');
      if (!btn) return;
      e.preventDefault();
      e.stopPropagation();
      const id = Number(btn.dataset.id);
      const row = rowsCache.find((r) => Number(r.id) === id);
      if (!row) {
        toast('Строка не найдена', 'err');
        return;
      }
      openDetail(row);
    });
  }

  function bindTable(rows) {
    mountEl.querySelectorAll('.reg-status-change').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const id = Number(btn.dataset.id);
        const row = rows.find((r) => r.id === id);
        if (row) openStatusModal(row);
      });
    });
    mountEl.querySelectorAll('.reg-participation-cell').forEach((cell) => {
      const id = Number(cell.dataset.id);
      const row = rows.find((r) => r.id === id);
      cell.addEventListener('click', (e) => {
        if (e.target.closest('.reg-part-edit')) return;
        if (!canEditFullCard()) {
          toast('Сбор за участие меняет ТО', 'warn');
          return;
        }
        if (row) openParticipationEditor(cell, row);
      });
    });
    mountEl.querySelectorAll('.reg-editable').forEach((cell) => {
      cell.addEventListener('dblclick', (e) => {
        if (e.target.closest('button, select, a')) return;
        const tr = cell.closest('tr');
        const id = Number(tr?.dataset.id);
        const row = rows.find((r) => r.id === id);
        if (row) openRowFormModal(row, false);
      });
    });
    mountEl.querySelectorAll('.reg-win-go').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = Number(btn.dataset.id);
        const pmId = Number(mountEl.querySelector('.reg-win-pm[data-id="' + id + '"]')?.value);
        if (!pmId) { toast('Выберите РП', 'err'); return; }
        try {
          await API.createRegistryWork(id, pmId);
          toast('Работа создана', 'ok');
          refresh();
          onRefreshCb && onRefreshCb();
        } catch (e) { toast(e.message, 'err'); }
      });
    });
    mountEl.querySelectorAll('.reg-analysis-self').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = Number(btn.dataset.id);
        API.assignRegistryAnalysis(id).then((res) => {
          toast('Вы ведёте анализ' + (res?.analysis_owner_name ? ': ' + res.analysis_owner_name : ''), 'ok');
          const row = rows.find((r) => r.id === id);
          if (row && window.AsgardRpReviewModal) AsgardRpReviewModal.open(row, pmsCache, refresh, { mode: 'analysis' });
          else refresh();
        }).catch((e) => toast(e.message, 'err'));
      });
    });
    mountEl.querySelectorAll('.reg-self-calc').forEach((btn) => {
      btn.addEventListener('click', () => {
        API.assignRegistryCalculator(Number(btn.dataset.id), 'to').then(() => {
          toast('Вы назначены считающим', 'ok');
          const row = rows.find((r) => r.id === Number(btn.dataset.id));
          // Режим — по наличию расчёта: у только что назначенного считающего
          // просчёта ещё нет, значит открываем анализ (пустая calc-форма на
          // DEFAULT_PARAMS выглядела как посчитанный просчёт).
          const mode = (window.AsgardRegistryApi && AsgardRegistryApi.reviewDisplayMode)
            ? AsgardRegistryApi.reviewDisplayMode(row)
            : 'analysis';
          if (row && mode === 'calc' && window.AsgardRpCalcModal) {
            AsgardRpCalcModal.open(row, pmsCache, refresh, { mode: 'calc' });
          } else if (row && window.AsgardRpReviewModal) {
            AsgardRpReviewModal.open(row, pmsCache, refresh, { mode: mode });
          } else {
            refresh();
          }
        }).catch((e) => toast(e.message, 'err'));
      });
    });
    mountEl.querySelectorAll('.reg-to-archive').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const id = Number(btn.dataset.id);
        const row = rows.find((r) => r.id === id);
        if (!row) return;
        const ok = window.confirm(
          'Отправить в архив?\n\n' +
          (row.customer_name || '') + ' — ' + ((row.tender_title || '').slice(0, 80)) +
          '\n\nРП рекомендовал не подавать. После архива тендер уйдёт во вкладку «Архив».'
        );
        if (!ok) return;
        try {
          await API.archiveRegistryRow(id, 'РП: не подаём — подтверждено ТО');
          toast('Тендер в архиве', 'ok');
          refresh();
          onRefreshCb && onRefreshCb();
        } catch (err) { toast(err.message || 'Ошибка архива', 'err'); }
      });
    });
    mountEl.querySelectorAll('.reg-rp-edit, .reg-rp-view').forEach((el) => {
      el.addEventListener('click', () => {
        const row = rows.find((r) => r.id === Number(el.dataset.id));
        if (!row) return;
        const isView = el.classList.contains('reg-rp-view');
        // D-203/B: кнопка «Открыть» в ячейке помечена reg-rp-view, то есть по классу
        // она всегда «просмотр». Но хозяин открытого анализа (ТО, взявший анализ сам,
        // или дежурный) обязан попасть в редактируемую модалку — иначе он не сможет
        // вести анализ и заполнить обязательный чек-лист.
        const readOnly = isView && !ownsOpenAnalysis(row);
        // Режим — по наличию расчёта, а не по одному факту закрытия анализа:
        // закрытый анализ без цены/сметы открывался пустой calc-формой.
        const mode = (window.AsgardRegistryApi && AsgardRegistryApi.reviewDisplayMode)
          ? AsgardRegistryApi.reviewDisplayMode(row)
          : 'analysis';
        openRpReviewModal(row, { readOnly, mode, viewAsTo: isView && readOnly });
      });
    });
    mountEl.querySelectorAll('.reg-tkp-ai').forEach((el) => {
      el.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const row = rows.find((r) => r.id === Number(el.dataset.id));
        if (!row) return;
        if (!window.AsgardTkpAi) { toast('Модуль ТКП через ИИ не загружен', 'err'); return; }
        AsgardTkpAi.open({ tenderId: row.id, row, onDone: () => { refresh(); onRefreshCb && onRefreshCb(); } });
      });
    });
    mountEl.querySelectorAll('.reg-tkp-open').forEach((el) => {
      el.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const row = rows.find((r) => r.id === Number(el.dataset.id));
        if (!row) return;
        if (!window.AsgardTkpAi || typeof AsgardTkpAi.openExisting !== 'function') {
          const tid = Number(el.dataset.tkpId) || Number(row.tkp_id);
          if (tid && window.AsgardTkpPage && typeof AsgardTkpPage.openEdit === 'function') {
            AsgardTkpPage.openEdit(tid);
          } else if (tid) {
            window.location.hash = '#tkp?id=' + tid;
          }
          return;
        }
        AsgardTkpAi.openExisting(row);
      });
    });
    mountEl.querySelectorAll('.reg-rp-chat').forEach((el) => {
      el.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const row = rows.find((r) => r.id === Number(el.dataset.id));
        if (!row) return;
        let mode = 'analysis';
        if (row.rp_review?.analysis_finalized_at && (!window.AsgardRegistryApi || AsgardRegistryApi.reviewDisplayMode(row) === 'calc')) {
          mode = 'calc';
        }
        openRpReviewModal(row, { viewAsTo: true, mode, initialTab: 'thread', readOnly: true });
      });
    });
    mountEl.querySelectorAll('.reg-deadline-cell').forEach((cell) => {
      cell.addEventListener('click', (e) => {
        // Без прав редактор не открываем (иначе 403 от бэка, D-189/D-237).
        if (!canEditDeadlineCell()) {
          toast('Срок подачи меняет ТО или администратор', 'warn');
          return;
        }
        if (e.target.closest('input')) return;
        e.preventDefault();
        e.stopPropagation();
        if (cell.querySelector('input')) return;
        const id = Number(cell.dataset.id);
        const row = rows.find((r) => r.id === id);
        if (!row) return;
        const cur = cell.dataset.value || '';
        const inp = document.createElement('input');
        inp.type = 'date';
        inp.className = 'inp reg-deadline-inp';
        inp.value = cur;
        inp.style.cssText = 'width:100%;min-width:120px;font-size:12px';
        cell.innerHTML = '';
        cell.appendChild(inp);
        inp.focus();
        const save = async () => {
          const v = inp.value;
          if (!v) {
            toast('Дата подачи обязательна', 'err');
            inp.focus();
            return;
          }
          if (v === cur) {
            refresh();
            return;
          }
          try {
            await API.patchRegistryField(id, 'docs_deadline', v);
            toast('Срок обновлён', 'ok');
            refresh();
            onRefreshCb && onRefreshCb();
          } catch (err) {
            toast(err.message || 'Ошибка', 'err');
            refresh();
          }
        };
        inp.addEventListener('blur', () => { setTimeout(save, 100); });
        inp.addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter') { ev.preventDefault(); inp.blur(); }
          if (ev.key === 'Escape') { refresh(); }
        });
      });
    });
  }

  async function refresh() {
    if (!mountEl) return;
    if (periodWidget && periodWidget.destroy) {
      try { periodWidget.destroy(); } catch (_) {}
      periodWidget = null;
    }
    mountEl.innerHTML = renderSkeleton();
    const periodOptions = API.buildRegistryPeriodOptions();
    try {
      if (canViewDutyBar()) {
        try {
          const dutyRes = await API.loadPmDutyCurrent();
          dutyInfo = dutyRes.duty || dutyRes;
        } catch (_) {
          dutyInfo = null;
        }
      } else {
        dutyInfo = null;
      }
      const d = await API.loadRegistry({
        subtab: state.subtab,
        period: state.period,
        periodFilter: ensurePeriodFilter(),
        burn: state.burnOnly,
        limit: state.limit,
        q: state.searchQ || undefined
      });
      const rows = d.items || [];
      rowsCache = rows;
      state.totalCount = d.total != null ? d.total : rows.length;
      // Архивные совпадения по тому же запросу — рисуются плашкой над таблицей.
      state.archiveSearch = d.archive_search && d.archive_search.total > 0 ? d.archive_search : null;
      await loadOutcomeQueue();
      if (typeof window !== 'undefined' && window.location.hash.indexOf('outcome_queue=1') >= 0) {
        outcomeQueueExpanded = true;
      }
      const actionCount = countActionRows(filterRows(rows));
      mountEl.innerHTML = renderDutyBar() + renderOutcomeQueueBar() + renderToolbar(state.totalCount, periodOptions, actionCount) +
        renderLegend() + renderTable(rows);
      bindDetailDelegation();
      bindTable(rows);
      bindSortHandlers();
      bindColFilterHandlers();
      bindToolbarHandlers(periodOptions);
      bindLegendHandlers();
      bindOutcomeQueueHandlers();
      bindArchiveSearchBar();
      handleDeepLink(rows);
    } catch (e) {
      mountEl.innerHTML = '<p class="err">Ошибка загрузки: ' + esc(e.message) + '</p>';
    }
  }

  return {
    /**
     * Только для гейтов (tools/verify_registry_vat_from_settings.js): открыть модалку
     * смены статуса на поданной строке без похода в реестр. В проде не используется.
     * Держать рядом с mount(), чтобы при рефакторинге было видно, что это тест-хук.
     */
    _test: {
      openStatusModal,
      parseMoneyInput,
      fmtMoneyInput,
    },
    mount(el, opts) {
      mountEl = el;
      opts = opts || {};
      state.subtab = opts.subtab || 'registry';
      state.period = opts.period != null ? opts.period : 'current';
      state.periodFilter = window.TenderPeriodFilter
        ? window.TenderPeriodFilter.fromLegacyPeriod(state.period)
        : null;
      state.burnOnly = !!opts.burnOnly;
      state.hideOthers = !!opts.hideOthers;
      state.hideOthersUserId = opts.hideOthersUserId != null ? Number(opts.hideOthersUserId) : null;
      state.statusFilter = '';
      state.archiveSearch = null;
      onRefreshCb = opts.onRefresh;
      onOpenWinCb = opts.onOpenWin;
      onClearBurnCb = opts.onClearBurn;
      onOpenArchiveCb = opts.onOpenArchive;
      // Переход в архив из плашки: запрос подставляем один раз, иначе он
      // «залипнет» и следующие заходы в архив будут открываться с чужим поиском.
      if (opts.initialSearch != null) {
        state.searchQ = String(opts.initialSearch).trim();
        state.searchInput = state.searchQ;
      }
      if (!window.__regOutcomeQueueEv) {
        window.__regOutcomeQueueEv = true;
        window.addEventListener('asgard:registry:show-outcome-queue', () => {
          outcomeQueueExpanded = true;
          loadOutcomeQueue().then(() => rerenderOutcomeQueueOnly());
        });
      }
      Promise.all([
        API.loadUsers('PM,HEAD_PM'),
        API.loadUsers('TO,HEAD_TO')
      ]).then(([pms, tos]) => {
        pmsCache = pms || [];
        toUsersCache = tos || [];
      }).catch(() => {});
      refresh();
    },
    setBurnOnly(on) {
      state.burnOnly = !!on;
      if (mountEl) refresh();
    },
    setPeriod(p) {
      state.period = p;
      state.periodFilter = window.TenderPeriodFilter
        ? window.TenderPeriodFilter.fromLegacyPeriod(p)
        : null;
      state.burnOnly = false;
      if (mountEl) refresh();
    },
    setSubtab(sub) {
      state.subtab = sub || 'registry';
      if (mountEl) refresh();
    },
    refresh,
    unmount() {
      if (periodWidget && periodWidget.destroy) {
        try { periodWidget.destroy(); } catch (_) {}
      }
      periodWidget = null;
      mountEl = null;
      rowsCache = [];
      clickBound = false;
      Object.keys(timers).forEach((k) => clearTimeout(timers[k]));
    }
  };
})();
