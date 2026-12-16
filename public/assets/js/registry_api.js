/**
 * Registry API helpers — shared by registry_tab, platform_tenders, pm_duty
 */
window.AsgardRegistryApi = (function () {
  function token() {
    return localStorage.getItem('asgard_token') || '';
  }

  function headers(json) {
    const h = { Authorization: 'Bearer ' + token() };
    if (json) h['Content-Type'] = 'application/json';
    return h;
  }

  async function api(path, opts) {
    opts = opts || {};
    const init = {
      method: opts.method || 'GET',
      headers: headers(!!opts.body),
      body: opts.body ? JSON.stringify(opts.body) : undefined
    };
    // ── keepalive: дослать запрос после закрытия страницы (01.12.2026) ────
    // При F5, закрытии вкладки и перезагрузке после деплоя обычный fetch
    // браузер отменяет — правки РП терялись. `keepalive: true` разрешает
    // досылку. Ограничение браузера: тело ≤ 64 КБ, поэтому при большом
    // отчёте флаг не ставим — иначе запрос не уйдёт вовсе, а страховка в
    // localStorage уже сохранена.
    if (opts.keepalive) {
      const len = init.body ? init.body.length : 0;
      if (len <= 60000) init.keepalive = true;
    }
    const r = await fetch(path, init);
    const d = await r.json().catch(() => ({}));
    if (!r.ok) {
      const err = new Error(d.message || d.error || ('HTTP ' + r.status));
      err.status = r.status;
      err.data = d;
      throw err;
    }
    return d;
  }

  function formatRegistryDupLines(items) {
    return (items || []).slice(0, 5).map((d) =>
      '#' + d.id + ' · ' + (d.created_by_name || '—') + ' · ' +
      (d.registry_status || d.tender_status || '—') +
      (d.match_type === 'exact' ? ' · точное' : (d.match_type === 'similar' ? ' · похоже' : '')) +
      (d.tender_title ? '\n   ' + d.tender_title : '')
    ).join('\n');
  }

  /** 409 duplicate_tender → confirm → retry с confirm_duplicate. */
  async function confirmRegistryDuplicateOrAbort(err) {
    const data = err && err.data;
    if (!(err && err.status === 409 && data && data.error === 'duplicate_tender')) {
      throw err;
    }
    const lines = formatRegistryDupLines(data.items || []);
    const ok = confirm(
      (data.message || 'Похожий тендер уже есть в CRM.') +
      (lines ? '\n\n' + lines : '') +
      '\n\nВсё равно создать дубль?'
    );
    return !!ok;
  }

  const REGISTRY_STATUSES = [
    { value: 'рассмотрение', label: 'Рассмотрение' },
    { value: 'готовим', label: 'Готовим' },
    { value: 'подались', label: 'Подались' },
    { value: 'выиграли', label: 'Выиграли' },
    { value: 'проиграли', label: 'Проиграли' },
    { value: 'отмена', label: 'Отмена' }
  ];

  function buildRegistryPeriodOptions() {
    const now = new Date();
    const y = now.getFullYear();
    const pad = (n) => String(n).padStart(2, '0');
    const opts = [
      { value: 'current', label: 'Текущий месяц' },
      { value: '', label: 'Все тендеры' },
      { value: 'year:' + y, label: 'За ' + y + ' год' },
      { value: 'year:' + (y - 1), label: 'За ' + (y - 1) + ' год' }
    ];
    for (let i = 0; i < 12; i++) {
      const d = new Date(y, now.getMonth() - i, 1);
      const ym = d.getFullYear() + '-' + pad(d.getMonth() + 1);
      opts.push({
        value: ym,
        label: d.toLocaleDateString('ru-RU', { month: 'long', year: 'numeric' })
      });
    }
    return opts;
  }

  function periodLabel(value, options) {
    if (value === 'current') return 'Текущий месяц';
    if (!value) return 'Все тендеры';
    const hit = (options || buildRegistryPeriodOptions()).find((o) => o.value === value);
    return hit ? hit.label : value;
  }

  function fmtDate(value) {
    if (!value) return '—';
    if (window.AsgardUI && AsgardUI.formatDate) return AsgardUI.formatDate(value);
    const s = String(value).slice(0, 10);
    const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    return m ? `${m[3]}.${m[2]}.${m[1]}` : s;
  }

  function fmtDateIso(value) {
    if (!value) return '';
    const d = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(d.getTime())) return String(value).slice(0, 10);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  function formatDocBytes(n) {
    if (!n) return '';
    if (n < 1024) return n + ' Б';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' КБ';
    return (n / 1024 / 1024).toFixed(1) + ' МБ';
  }

  function docDownloadHref(doc) {
    if (window.AsgardFileDownload && AsgardFileDownload.fileDownloadUrl) {
      return AsgardFileDownload.fileDownloadUrl(doc);
    }
    let url = doc.file_url || doc.download_url || '';
    if (!url && doc.filename) url = '/api/files/download/' + encodeURIComponent(doc.filename);
    if (url && url.startsWith('/api/files/download/')) {
      const t = token();
      if (t && !/[?&]token=/.test(url)) url += '?token=' + encodeURIComponent(t);
    }
    return url;
  }

  function canManageRegistryDocs() {
    try {
      const u = JSON.parse(localStorage.getItem('asgard_user') || '{}');
      return ['TO', 'HEAD_TO', 'ADMIN'].includes(u.role || '');
    } catch (_) {
      return false;
    }
  }

  function renderRegistryDocsPlaceholderHtml() {
    return '<hr style="margin:12px 0"/>' +
      '<label class="muted" style="font-size:12px;font-weight:600">Документы (ТЗ и прочее)</label>' +
      '<div style="margin-top:8px;padding:14px;border:2px dashed var(--brd,var(--line));border-radius:8px;background:var(--bg-2,rgba(255,255,255,0.02))">' +
      '<p style="font-size:13px;margin:0 0 10px;line-height:1.45">① Заполните поля выше и нажмите <strong>Добавить</strong><br/>' +
      '② Затем загрузите ТЗ и другие файлы — кнопка и зона загрузки появятся здесь</p>' +
      '<button type="button" class="btn mini" disabled tabindex="-1" style="opacity:0.55;cursor:not-allowed">📎 Добавить файлы</button>' +
      '<span class="muted" style="font-size:11px;margin-left:8px">РП увидит документы в просчёте</span></div>';
  }

  function renderRegistryDocsHtml(docs, canEdit) {
    const esc = (s) => (window.AsgardUI && AsgardUI.esc) ? AsgardUI.esc(s) : String(s || '');
    let list = '';
    if (!docs || !docs.length) {
      list = '<div class="muted" style="font-size:12px;padding:8px 0">Документов пока нет.</div>';
    } else {
      list = '<div class="reg-docs-list" style="display:grid;gap:6px;margin-top:8px">' +
        docs.map((d) => {
          const label = esc(d.original_name || d.filename || d.name || 'файл');
          const href = esc(docDownloadHref(d));
          const delBtn = canEdit ? ' <button type="button" class="btn mini ghost reg-doc-del" data-id="' + d.id + '" title="Удалить">×</button>' : '';
          return '<div class="reg-docs-row" style="display:flex;align-items:center;gap:8px;font-size:13px">' +
            '<span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' +
            (href ? '<a href="' + href + '" target="_blank" rel="noopener noreferrer">📄 ' + label + '</a>' : '📄 ' + label) +
            (d.size ? ' <span class="muted">(' + esc(formatDocBytes(d.size)) + ')</span>' : '') +
            '</span>' + delBtn + '</div>';
        }).join('') + '</div>';
    }
    const upload = canEdit
      ? '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:8px">' +
        '<button type="button" class="btn mini" id="regDocsPick">📎 Добавить файлы</button>' +
        '<input type="file" id="regDocsInput" multiple accept=".pdf,.doc,.docx,.xls,.xlsx,.zip,.rar,.jpg,.jpeg,.png,.txt,.csv,.xml" style="display:none"/>' +
        '<span class="muted" style="font-size:11px">РП увидит документы в просчёте</span></div>' +
        '<div id="regDocsDrop" style="margin-top:8px;border:2px dashed var(--brd,var(--line));border-radius:8px;padding:12px;text-align:center;font-size:12px;color:var(--t3,var(--muted))">Перетащите файлы сюда</div>'
      : '';
    return '<hr style="margin:12px 0"/>' +
      '<label class="muted" style="font-size:12px">Документы (ТЗ и прочее)</label>' +
      upload + list;
  }

  function bindRegistryDocs(root, tenderId, onChange) {
    if (!root || !tenderId) return;
    const canEdit = canManageRegistryDocs();
    let docs = [];
    const toastFn = (msg, kind) => {
      if (window.AsgardUI && AsgardUI.toast) AsgardUI.toast(msg, kind);
    };

    function paint() {
      const host = root.querySelector('#regDocsHost');
      if (!host) return;
      host.innerHTML = renderRegistryDocsHtml(docs, canEdit);
      bindControls();
    }

    async function reload() {
      try {
        docs = await loadTenderDocs(tenderId);
      } catch (e) {
        docs = [];
        toastFn(e.message || 'Ошибка загрузки документов', 'err');
      }
      paint();
      onChange && onChange(docs);
    }

    async function uploadFiles(fileList) {
      if (!canEdit || !fileList || !fileList.length) return;
      let ok = 0;
      for (const f of Array.from(fileList)) {
        try {
          await uploadTenderFile(tenderId, f, 'Документ');
          ok++;
        } catch (e) {
          toastFn((f.name || 'файл') + ': ' + (e.message || e), 'err');
        }
      }
      if (ok) toastFn('Загружено файлов: ' + ok, 'ok');
      await reload();
    }

    function bindControls() {
      root.querySelector('#regDocsPick')?.addEventListener('click', () => {
        root.querySelector('#regDocsInput')?.click();
      });
      const input = root.querySelector('#regDocsInput');
      if (input) {
        input.onchange = (e) => {
          uploadFiles(e.target.files);
          e.target.value = '';
        };
      }
      const drop = root.querySelector('#regDocsDrop');
      if (drop) {
        drop.ondragover = (e) => { e.preventDefault(); drop.style.borderColor = 'var(--gold)'; };
        drop.ondragleave = () => { drop.style.borderColor = ''; };
        drop.ondrop = (e) => {
          e.preventDefault();
          drop.style.borderColor = '';
          uploadFiles(e.dataTransfer?.files);
        };
      }
      root.querySelectorAll('.reg-doc-del').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const id = btn.dataset.id;
          if (!id || !confirm('Удалить документ?')) return;
          try {
            await deleteTenderDoc(id);
            toastFn('Документ удалён', 'ok');
            await reload();
          } catch (e) {
            toastFn(e.message || 'Ошибка удаления', 'err');
          }
        });
      });
    }

    reload();
  }

  function loadTenderDocs(tenderId) {
    // Исключаем документы рп-контура и дубли «Смета»/«ТКП»: иначе в карточке анализа
    // и в «Документах ТО» один и тот же файл показывается дважды (D-187).
    const exclude = 'rp_estimate,rp_report,rp_tkp,Смета,ТКП';
    return fetch('/api/files?tender_id=' + encodeURIComponent(tenderId) +
      '&limit=200&cascade=false&exclude_types=' + encodeURIComponent(exclude), {
      headers: headers()
    }).then((r) => r.json().then((d) => {
      if (!r.ok) throw new Error(d.error || d.message || ('HTTP ' + r.status));
      return d.files || d.rows || d.items || [];
    }));
  }

  function uploadTenderFile(tenderId, file, type) {
    const fd = new FormData();
    fd.append('file', file);
    fd.append('tender_id', String(tenderId));
    fd.append('type', type || 'Документ');
    return fetch('/api/files/upload', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token() },
      body: fd
    }).then((r) => r.json().then((d) => {
      if (!r.ok) throw new Error(d.error || d.message || ('HTTP ' + r.status));
      return d;
    }));
  }

  function deleteTenderDoc(docId) {
    return api('/api/files/' + docId, { method: 'DELETE' });
  }

  /**
   * Есть ли у тендера РЕАЛЬНЫЙ просчёт (а не только закрытый анализ).
   *
   * Зачем: «анализ закрыт» долго считалось синонимом «просчёт начат», и ТО
   * открывал по кнопке «Отчёт» пустую форму с баннером «Смета не рассчитана».
   * Просчёт существует, если есть финал, цена работ, файл сметы или посчитанная
   * смета в отчёте / снимке анализа.
   *
   * @param {object} row — строка реестра (rp_review внутри) или сам review
   * @returns {boolean}
   */
  function calcEvidence(row) {
    const rev = (row && row.rp_review) || row || {};
    if (!rev || typeof rev !== 'object') return false;
    if (rev.is_final) return true;
    if (Number(rev.work_price) > 0) return true;
    if (rev.estimate_file_id) return true;
    if (rev.tkp_file_id) return true;
    let rj = rev.report_json;
    if (typeof rj === 'string') {
      try { rj = JSON.parse(rj || '{}'); } catch (_) { rj = {}; }
    }
    rj = rj && typeof rj === 'object' ? rj : {};
    const sm = rj.asgard_smeta || (rj.analysis_snapshot && rj.analysis_snapshot.asgard_smeta);
    const t = sm && sm.totals;
    if (t && (Number(t.price_no_vat) > 0 || Number(t.cost) > 0)) return true;
    // Себестоимость, введённая руками в просчёте, — тоже след расчёта.
    return Number(rj.cost_without_vat) > 0;
  }

  /**
   * В каком режиме открывать карточку по кнопке «Отчёт».
   *
   * 「analysis」 — показываем статус, решение и анализ (просчёта ещё нет);
   * 「calc」   — есть что смотреть в просчёте.
   * При решении «не подаём» просчёта не бывает по определению: РП отказался.
   *
   * @param {object} row — строка реестра или review
   * @returns {'analysis'|'calc'}
   */
  function reviewDisplayMode(row) {
    const rev = (row && row.rp_review) || row || {};
    if (rev && rev.decision === 'reject') return 'analysis';
    return calcEvidence(row) ? 'calc' : 'analysis';
  }

  return {
    api,
    REGISTRY_STATUSES,
    buildRegistryPeriodOptions,
    periodLabel,
    fmtDate,
    fmtDateIso,
    loadRegistry(params) {
      const q = new URLSearchParams();
      q.set('subtab', params.subtab || 'registry');
      q.set('limit', String(params.limit != null ? params.limit : 500));
      if (params.periodFilter && window.TenderPeriodFilter) {
        window.TenderPeriodFilter.appendSearchParams(q, params.periodFilter);
      } else if (params.period !== undefined) {
        q.set('period', params.period);
      }
      if (params.date_from) q.set('date_from', params.date_from);
      if (params.date_to) q.set('date_to', params.date_to);
      if (params.date_field) q.set('date_field', params.date_field);
      if (params.burn) q.set('burn', '1');
      if (params.q) q.set('q', params.q);
      return api('/api/tenders/registry?' + q);
    },
    createRegistryRow(body) {
      return api('/api/tenders/registry', { method: 'POST', body: body || {} });
    },
    /** Создать строку; при дубле спросит подтверждение и повторит с confirm_duplicate. */
    async createRegistryRowWithDupConfirm(body) {
      try {
        return await api('/api/tenders/registry', { method: 'POST', body: body || {} });
      } catch (err) {
        const ok = await confirmRegistryDuplicateOrAbort(err);
        if (!ok) {
          const cancel = new Error('cancelled by duplicate check');
          cancel.cancelled = true;
          throw cancel;
        }
        return api('/api/tenders/registry', {
          method: 'POST',
          body: Object.assign({}, body || {}, { confirm_duplicate: true })
        });
      }
    },
    findRegistryDuplicates(opts) {
      const q = new URLSearchParams();
      if (opts?.title) q.set('title', opts.title);
      if (opts?.purchase_url) q.set('purchase_url', opts.purchase_url);
      if (opts?.customer_inn) q.set('customer_inn', opts.customer_inn);
      if (opts?.customer_name || opts?.customer) {
        q.set('customer_name', opts.customer_name || opts.customer);
      }
      return api('/api/tenders/registry/find-duplicates?' + q);
    },
    formatRegistryDupLines,
    confirmRegistryDuplicateOrAbort,
    patchRegistryField(id, field, value) {
      return api('/api/tenders/registry/' + id, { method: 'PATCH', body: { field, value } });
    },
    patchRegistryStatus(id, body) {
      const payload = typeof body === 'string' ? { registry_status: body } : (body || {});
      return api('/api/tenders/registry/' + id + '/status', { method: 'PATCH', body: payload });
    },
    archiveRegistryRow(id, archive_reason) {
      return api('/api/tenders/registry/' + id + '/archive', {
        method: 'POST',
        body: { archive_reason: archive_reason || 'РП: не подаём — архив ТО' }
      });
    },
    acceptPlatformCandidate(id, body) {
      return api('/api/tenders/registry/platform/' + id + '/accept', {
        method: 'POST',
        body: body || {}
      });
    },
    async acceptPlatformCandidateWithDupConfirm(id) {
      try {
        return await api('/api/tenders/registry/platform/' + id + '/accept', {
          method: 'POST',
          body: {}
        });
      } catch (err) {
        const ok = await confirmRegistryDuplicateOrAbort(err);
        if (!ok) {
          const cancel = new Error('cancelled by duplicate check');
          cancel.cancelled = true;
          throw cancel;
        }
        return api('/api/tenders/registry/platform/' + id + '/accept', {
          method: 'POST',
          body: { confirm_duplicate: true }
        });
      }
    },
    dismissPlatformCandidate(id, duplicate) {
      return api('/api/tenders/registry/platform/' + id + '/dismiss', { method: 'POST', body: { duplicate: !!duplicate } });
    },
    createRegistryWork(tenderId, pm_id) {
      return api('/api/tenders/registry/' + tenderId + '/create-work', { method: 'POST', body: { pm_id } });
    },
    loadTenderGuruSettings() {
      return api('/api/tenders/registry/tenderguru/settings');
    },
    saveTenderGuruSettings(body) {
      return api('/api/tenders/registry/tenderguru/settings', { method: 'PUT', body: body });
    },
    testTenderGuruApi() {
      return api('/api/tenders/registry/tenderguru/test');
    },
    syncTenderGuruNow(force) {
      return api('/api/tenders/registry/tenderguru/sync', { method: 'POST', body: force ? { force: true } : {} });
    },
    enrichOutcomeFromTenderGuru(tenderId, opts) {
      return api('/api/tenders/registry/' + tenderId + '/enrich-outcome', {
        method: 'POST',
        body: opts && opts.force ? { force: true } : {}
      });
    },
    enrichOutcomeBatch(limit) {
      return api('/api/tenders/registry/enrich-outcome-batch', {
        method: 'POST',
        body: limit != null ? { limit } : {}
      });
    },
    loadOutcomeMatchQueue() {
      return api('/api/tenders/registry/outcome-match-queue');
    },
    acceptOutcomeMatchQueue(id, candidateId) {
      return api('/api/tenders/registry/outcome-match-queue/' + id + '/accept', {
        method: 'POST',
        body: candidateId != null ? { candidate_id: candidateId } : {}
      });
    },
    rejectOutcomeMatchQueue(id) {
      return api('/api/tenders/registry/outcome-match-queue/' + id + '/reject', { method: 'POST' });
    },
    loadPmDutyCurrent() {
      return api('/api/pm-duty/current');
    },
    loadPmDutyRoster(limit, opts) {
      const q = new URLSearchParams();
      q.set('limit', String(limit || 50));
      if (opts && opts.from) q.set('from', String(opts.from).slice(0, 10));
      if (opts && opts.to) q.set('to', String(opts.to).slice(0, 10));
      return api('/api/pm-duty/roster?' + q.toString());
    },
    savePmDutyRoster(body) {
      return api('/api/pm-duty/roster', { method: 'POST', body: body });
    },
    updatePmDutyRoster(id, body) {
      return api('/api/pm-duty/roster/' + id, { method: 'PUT', body: body });
    },
    deletePmDutyRoster(id) {
      return api('/api/pm-duty/roster/' + id, { method: 'DELETE' });
    },
    loadPmDutyQueue(tab) {
      return api('/api/pm-duty/queue?tab=' + (tab || 'analysis'));
    },
    loadPmDutyQueueCounts() {
      return api('/api/pm-duty/queue/counts');
    },
    loadPmDutyRatingMe(window) {
      return api('/api/pm-duty/rating/me?window=' + encodeURIComponent(window || 'duty'));
    },
    loadPmDutyLeaderboard(window, limit) {
      return api('/api/pm-duty/rating/leaderboard?window=' + encodeURIComponent(window || '30') +
        (limit ? '&limit=' + limit : ''));
    },
    loadPmDutyRatingBreakdown(userId, window) {
      return api('/api/pm-duty/rating/' + userId + '/breakdown?window=' + encodeURIComponent(window || 'd30'));
    },
    loadRpReview(tenderId) {
      return api('/api/tenders/' + tenderId + '/rp-review');
    },
    saveRpReview(tenderId, body) {
      // __keepalive — служебный флаг (см. callApiOptions): при закрытии
      // страницы обычный fetch браузер отменяет, keepalive досылает.
      const keep = !!(body && body.__keepalive);
      return api('/api/tenders/' + tenderId + '/rp-review', {
        method: 'PUT', body: body, keepalive: keep
      });
    },
    clearRpAnalysis(tenderId) {
      return api('/api/tenders/' + tenderId + '/rp-review/clear-analysis', {
        method: 'POST', body: {}
      });
    },
    saveRpMyDraft(tenderId, body, opts) {
      const keep = !!(opts && opts.keepalive);
      return api('/api/tenders/' + tenderId + '/rp-review/my-draft', {
        method: 'PUT', body: body || {}, keepalive: keep
      });
    },
    loadRpMyDraft(tenderId, phase) {
      const q = phase ? ('?phase=' + encodeURIComponent(phase)) : '';
      return api('/api/tenders/' + tenderId + '/rp-review/my-draft' + q);
    },
    importRpDraft(tenderId, body) {
      return api('/api/tenders/' + tenderId + '/rp-review/import-draft', { method: 'POST', body: body || {} });
    },
    startRpQuick(tenderId, body) {
      return api('/api/tenders/' + tenderId + '/rp-review/start-quick', { method: 'POST', body: body || {} });
    },
    mimirApplyRpReview(tenderId, body) {
      return api('/api/tenders/' + tenderId + '/rp-review/mimir-apply', { method: 'POST', body: body || {} });
    },
    revokeRpCollaborator(tenderId, pmId) {
      return api('/api/tenders/' + tenderId + '/rp-review/invite/' + pmId, { method: 'DELETE' });
    },
    uploadRpDraftFile(tenderId, kind, file, phase) {
      const fd = new FormData();
      fd.append('file', file);
      const q = phase ? ('?phase=' + encodeURIComponent(phase)) : '';
      return fetch('/api/tenders/' + tenderId + '/rp-review/my-draft/' + kind + q, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token() },
        body: fd
      }).then((r) => r.json().then((d) => {
        if (!r.ok) throw new Error(d.error || d.message || ('HTTP ' + r.status));
        return d;
      }));
    },
    uploadRpEstimate(tenderId, file) {
      const fd = new FormData();
      fd.append('file', file);
      return fetch('/api/tenders/' + tenderId + '/rp-review/estimate', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token() },
        body: fd
      }).then((r) => r.json().then((d) => {
        if (!r.ok) throw new Error(d.error || d.message || ('HTTP ' + r.status));
        return d;
      }));
    },
    uploadRpReport(tenderId, file) {
      const fd = new FormData();
      fd.append('file', file);
      return fetch('/api/tenders/' + tenderId + '/rp-review/report', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token() },
        body: fd
      }).then((r) => r.json().then((d) => {
        if (!r.ok) throw new Error(d.error || d.message || ('HTTP ' + r.status));
        return d;
      }));
    },
    uploadRpTkp(tenderId, file) {
      const fd = new FormData();
      fd.append('file', file);
      return fetch('/api/tenders/' + tenderId + '/rp-review/tkp', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token() },
        body: fd
      }).then((r) => r.json().then((d) => {
        if (!r.ok) throw new Error(d.error || d.message || ('HTTP ' + r.status));
        return d;
      }));
    },
    directorDecisionRpReview(tenderId, body) {
      return api('/api/tenders/' + tenderId + '/rp-review/director-decision', { method: 'POST', body: body || {} });
    },
    loadDirectorReviewQueue() {
      return api('/api/tenders/director-review-queue');
    },
    loadDirectorReviewQueueCount() {
      return api('/api/tenders/director-review-queue/count');
    },
    markDirectorReviewSeen(tenderId) {
      return api('/api/tenders/' + tenderId + '/director-review-seen', { method: 'POST' });
    },
    inviteRpCollaborator(tenderId, pm_user_id) {
      return api('/api/tenders/' + tenderId + '/rp-review/invite', { method: 'POST', body: { pm_user_id } });
    },
    toDecisionRpReview(tenderId, body) {
      return api('/api/tenders/' + tenderId + '/rp-review/to-decision', { method: 'POST', body: body || {} });
    },
    // D-450: вернуть тендер на этап «Анализ». Заполненные поля остаются,
    // системный снимок закрытия уходит в журнал (analysis_snapshots_archive).
    reopenAnalysis(tenderId, body) {
      return api('/api/tenders/' + tenderId + '/rp-review/reopen-analysis', { method: 'POST', body: body || {} });
    },
    loadRpReviewMessages(tenderId) {
      return api('/api/tenders/' + tenderId + '/rp-review/messages');
    },
    postRpReviewMessage(tenderId, body, files) {
      const fd = new FormData();
      fd.append('body', body || '');
      (files || []).forEach((f) => fd.append('file', f));
      return fetch('/api/tenders/' + tenderId + '/rp-review/messages', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token() },
        body: fd
      }).then((r) => r.json().then((d) => {
        if (!r.ok) throw new Error(d.error || d.message || ('HTTP ' + r.status));
        return d;
      }));
    },
    suggestCustomers(q) {
      return fetch('/api/customers/suggest?q=' + encodeURIComponent(q) + '&type=party', { headers: headers() })
        .then((r) => r.json())
        .then((d) => d.suggestions || d.items || [])
        .catch(() => []);
    },
    assignRegistryCalculator(id, kind, user_id) {
      const body = { kind };
      if (user_id) body.user_id = user_id;
      return api('/api/tenders/registry/' + id + '/assign-calculator', { method: 'POST', body });
    },
    // ТО берёт анализ сам (зеркало «Считаю сам» для просчёта).
    assignRegistryAnalysis(id) {
      return api('/api/tenders/registry/' + id + '/assign-analysis', { method: 'POST', body: {} });
    },
    loadAnalysisChecklist(id) {
      return api('/api/tenders/' + id + '/analysis-checklist');
    },
    saveAnalysisChecklist(id, body) {
      return api('/api/tenders/' + id + '/analysis-checklist', { method: 'PUT', body });
    },
    analysisChecklistWordUrl(id) {
      return '/api/tenders/' + id + '/analysis-checklist.docx';
    },
    markRegistryReviewSeen(id) {
      return api('/api/tenders/registry/' + id + '/review-seen', { method: 'POST' });
    },
    loadRegistryHistory(id) {
      return api('/api/tenders/registry/' + id + '/history');
    },
    loadTenderComments(id) {
      return api('/api/tenders/' + id + '/comments');
    },
    loadUsers(role) {
      const q = role ? '?role=' + encodeURIComponent(role) + '&limit=200' : '?limit=200';
      return api('/api/users' + q).then((d) => d.users || d.items || []);
    },
    calcEvidence,
    reviewDisplayMode,
    loadTenderDocs,
    uploadTenderFile,
    deleteTenderDoc,
    canManageRegistryDocs,
    formatDocBytes,
    docDownloadHref,
    renderRegistryDocsHtml,
    renderRegistryDocsPlaceholderHtml,
    bindRegistryDocs
  };
})();
