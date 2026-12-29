/**
 * АСГАРД CRM — Настраиваемый дашборд
 * Этап 40
 */
window.AsgardCustomDashboard = (function(){

  // Стили виджетов готовности (однократно)
  (function injectReadinessWidgetCSS(){
    if(document.getElementById('dwr-widget-css')) return;
    const st=document.createElement('style'); st.id='dwr-widget-css';
    st.textContent=`
      .dwr-wrap{ display:flex; flex-direction:column; gap:8px; }
      .dwr-sec-title{ font-size:12px; font-weight:700; color:var(--t2); margin:2px 0; }
      .dwr-card{ display:flex; align-items:center; gap:12px; padding:10px 12px; background:var(--bg3); border-radius:var(--r-sm,8px); border:1px solid var(--brd); }
      .dwr-ring{ flex:0 0 auto; line-height:0; }
      .dwr-body{ flex:1; min-width:0; }
      .dwr-name{ font-weight:600; font-size:13px; color:var(--t1); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
      .dwr-sub{ font-size:12px; color:var(--t3); margin-top:1px; }
      .dwr-meta{ display:flex; flex-wrap:wrap; gap:8px; font-size:11px; color:var(--t3); margin-top:3px; align-items:center; }
      .dwr-dl{ margin-left:auto; }
      .dwr-blk{ color:var(--err-t,#e0524d); font-weight:600; }
      .dwr-arow{ padding:9px 12px; background:var(--bg3); border-radius:var(--r-sm,8px); border:1px solid var(--brd); }
      .dwr-stat{ display:flex; flex-wrap:wrap; gap:6px; margin-top:5px; }
      .dwr-chip{ font-size:11px; background:var(--bg2); border:1px solid var(--brd); border-radius:999px; padding:2px 8px; color:var(--t2); }
      .rdw-stage{ border:1px solid var(--brd); border-radius:10px; padding:10px 12px; margin-bottom:8px; background:var(--bg2); }
      .rdw-stage-h{ display:flex; justify-content:space-between; font-weight:600; font-size:13px; color:var(--t1); }
      .rdw-items{ margin:6px 0; display:flex; flex-direction:column; gap:3px; }
      .rdw-item{ display:flex; justify-content:space-between; gap:10px; font-size:12px; color:var(--t2); }
    `;
    document.head.appendChild(st);
  })();

  const WIDGET_CAT = {
    welcome: 'action', kpi_strip: 'action', notifications: 'info', my_works: 'works',
    my_readiness: 'works', director_readiness: 'works', tenders_funnel: 'works',
    money_summary: 'money', equipment_value: 'money', birthdays: 'info', approvals: 'action',
    calendar: 'info', quick_actions: 'action', receipt_scanner: 'action',
    telephony_status: 'info', overdue_works: 'works', permits_expiry: 'works',
    team_workload: 'works', tender_dynamics: 'works', kpi_summary: 'money',
    gantt_mini: 'works', cash_balance: 'money', my_cash_balance: 'money',
    equipment_alerts: 'works', payroll_pending: 'money', todo: 'action',
    pre_tenders: 'works', bank_summary: 'money', platform_alerts: 'info',
    my_mail: 'info', academy: 'info',
    director_pulse: 'action',
    pm_analysis_rating: 'works', pm_analysis_leaderboard: 'works'
  };

  const WIDGET_TYPES = {
    kpi_strip: { name: 'Сводка', icon: '', size: 'full', cat: 'action', roles: ['*'], render: renderKpiStrip },
    welcome: { name: 'Приветствие', icon: '', size: 'normal', cat: 'action', bare: true, roles: ['*'], render: renderWelcome },
    notifications: { name: 'Уведомления', icon: '🔔', size: 'normal', roles: ['*'], render: renderNotifications },
    my_works: { name: 'Мои работы', icon: '🔧', size: 'normal', roles: ['PM','HEAD_PM'], render: renderMyWorks },
    my_readiness: { name: 'Мои проекты', icon: '🎯', size: 'wide', roles: ['PM','HEAD_PM'], render: renderMyReadiness },
    director_readiness: { name: 'Готовность по РП', icon: '🚦', size: 'wide', roles: ['ADMIN','HEAD_PM','DIRECTOR_*'], render: renderDirectorReadiness },
    tenders_funnel: { name: 'Воронка', icon: '📊', size: 'normal', roles: ['ADMIN','TO','HEAD_TO','PM','DIRECTOR_*'], render: renderFunnel },
    money_summary: { name: 'Финансы', icon: '💰', size: 'normal', roles: ['ADMIN','DIRECTOR_*'], render: renderMoney },
    equipment_value: { name: 'Стоимость ТМЦ', icon: '📦', size: 'normal', roles: ['ADMIN','CHIEF_ENGINEER','DIRECTOR_*'], render: renderEquipmentValue },
    birthdays: { name: 'Дни рождения', icon: '🎂', size: 'normal', roles: ['*'], render: renderBirthdays },
    approvals: { name: 'Согласования', icon: '✅', size: 'normal', roles: ['ADMIN','HEAD_PM','DIRECTOR_*'], render: renderApprovals },
    calendar: { name: 'Календарь', icon: '📅', size: 'normal', roles: ['*'], render: renderCalendar },
    quick_actions: { name: 'Быстрые действия', icon: '⚡', size: 'normal', roles: ['*'], render: renderQuickActions },
    // 01.12.2026: Мимир на главной. Роли офис-менеджера, бухгалтерии, кадров,
    // закупок и кладовщика не имели его в меню — виджет даёт вход из чата.
    mimir_widget: { name: 'Мимир', icon: 'ᛗ', size: 'normal', roles: ['*'], render: renderMimirWidget },
    receipt_scanner: { name: 'Сканер чеков', icon: '📷', size: 'normal', roles: ['PM','HEAD_PM'], render: renderReceiptScanner },
    telephony_status: { name: 'Телефония', icon: '📞', size: 'normal', roles: ['*'], render: renderTelephonyStatus },
    // ─── M16: Новые виджеты ───
    overdue_works: {
      name: 'Просроченные работы', icon: '⚠️', size: 'wide',
      roles: ['ADMIN','PM','HEAD_PM','DIRECTOR_*'], render: renderOverdueWorks
    },
    permits_expiry: {
      name: 'Истекающие допуски', icon: '🛡️', size: 'wide',
      roles: ['ADMIN','HR','HR_MANAGER','HEAD_TO','CHIEF_ENGINEER','DIRECTOR_*'], render: renderPermitsExpiry
    },
    team_workload: {
      name: 'Загрузка РП', icon: '📊', size: 'wide',
      roles: ['ADMIN','HEAD_PM','DIRECTOR_*'], render: renderTeamWorkload
    },
    tender_dynamics: {
      name: 'Динамика тендеров', icon: '📈', size: 'wide',
      roles: ['ADMIN','TO','HEAD_TO','DIRECTOR_*'], render: renderTenderDynamics
    },
    kpi_summary: {
      name: 'KPI сводка', icon: '🎯', size: 'wide',
      roles: ['ADMIN','DIRECTOR_*'], render: renderKpiSummary
    },
    director_pulse: {
      name: 'Пульс директора', icon: '📊', size: 'wide',
      roles: ['ADMIN','DIRECTOR_*'], render: renderDirectorPulse
    },
    gantt_mini: {
      name: 'Ближайшие дедлайны', icon: '⏰', size: 'normal',
      roles: ['ADMIN','PM','HEAD_PM','DIRECTOR_*'], render: renderGanttMini
    },
    cash_balance: {
      name: 'Баланс КАССА', icon: '💵', size: 'normal',
      roles: ['ADMIN','BUH','DIRECTOR_*'], render: renderCashBalance
    },
    my_cash_balance: {
      name: 'Мои подотчётные', icon: '💰', size: 'normal',
      roles: ['*'], render: renderMyCashBalance
    },
    equipment_alerts: {
      name: 'Оборудование • Алерты', icon: '🔧', size: 'normal',
      roles: ['ADMIN','CHIEF_ENGINEER','WAREHOUSE','DIRECTOR_*'], render: renderEquipmentAlerts
    },
    payroll_pending: {
      name: 'Ведомости (ожидание)', icon: '💰', size: 'normal',
      roles: ['ADMIN','BUH','PM','HEAD_PM','DIRECTOR_*'], render: renderPayrollPending
    },
    todo: {
      name: 'Мои задачи', icon: '✅', size: 'normal',
      roles: ['*'], render: renderTodo
    },
    pre_tenders: {
      name: 'Заявки', icon: '📨', size: 'normal',
      roles: ['ADMIN','HEAD_TO','DIRECTOR_*'], render: renderPreTenders
    },
    // ─── Phase 10: Интеграции ───
    bank_summary: {
      name: 'Банковская сводка', icon: '🏦', size: 'normal',
      roles: ['ADMIN','BUH','DIRECTOR_*'], render: renderBankSummary
    },
    platform_alerts: {
      name: 'Тендерные площадки', icon: '🏗️', size: 'normal',
      roles: ['ADMIN','TO','HEAD_TO','DIRECTOR_*'], render: renderPlatformAlerts
    },
    my_mail: {
      name: 'Моя почта', icon: '✉️', size: 'normal',
      roles: ['*'], render: renderMyMail
    },
    academy: {
      name: 'Залы Асгарда', icon: '🏛️', size: 'normal',
      roles: ['*'], render: renderAcademy
    },
    pm_analysis_rating: {
      name: 'Мой рейтинг анализа', icon: '📈', size: 'normal', cat: 'works',
      roles: ['PM', 'HEAD_PM', 'ADMIN'], render: renderPmAnalysisRating
    },
    pm_analysis_leaderboard: {
      name: 'Рейтинг РП (анализ)', icon: '🏆', size: 'wide', cat: 'works',
      roles: ['ADMIN', 'HEAD_PM', 'TO', 'HEAD_TO', 'DIRECTOR_*'], render: renderPmAnalysisLeaderboard
    },

  };

  const DEFAULT_LAYOUTS = {
    ADMIN: ['kpi_strip','director_pulse','welcome','kpi_summary','pm_analysis_leaderboard','pre_tenders','quick_actions','overdue_works','tenders_funnel','my_mail','notifications'],
    PM: ['kpi_strip','welcome','pm_analysis_rating','my_readiness','quick_actions','my_mail','todo','notifications'],
    TO: ['kpi_strip','welcome','quick_actions','pm_analysis_leaderboard','tenders_funnel','tender_dynamics','my_mail','notifications'],
    HEAD_TO: ['kpi_strip','welcome','my_cash_balance','pm_analysis_leaderboard','pre_tenders','platform_alerts','tender_dynamics','tenders_funnel','my_mail','notifications'],
    HEAD_PM: ['kpi_strip','welcome','pm_analysis_leaderboard','director_readiness','team_workload','overdue_works','gantt_mini','my_mail','notifications'],
    CHIEF_ENGINEER: ['kpi_strip','welcome','equipment_value','equipment_alerts','my_mail','notifications'],
    HR: ['kpi_strip','welcome','permits_expiry','birthdays','my_mail','notifications'],
    HR_MANAGER: ['kpi_strip','welcome','permits_expiry','birthdays','team_workload','my_mail','notifications'],
    BUH: ['kpi_strip','welcome','cash_balance','bank_summary','money_summary','my_mail','notifications'],
    DEFAULT: ['kpi_strip','welcome','my_mail','notifications','todo']
  };

  async function getUserLayout(userId, role) {
    try {
      const s = await AsgardDB.get('settings', 'dash_layout_' + userId);
      if (s?.value_json) return JSON.parse(s.value_json);
    } catch(e) {}
    if (role?.startsWith('DIRECTOR')) return DEFAULT_LAYOUTS.ADMIN;
    // M16: Поддержка новых ролей
    if (DEFAULT_LAYOUTS[role]) return DEFAULT_LAYOUTS[role];
    return DEFAULT_LAYOUTS.DEFAULT;
  }

  async function saveUserLayout(userId, layout) {
    await AsgardDB.put('settings', { key: 'dash_layout_' + userId, value_json: JSON.stringify(layout) });
  }

  async function render({ layout: pageLayout, title }) {
    const auth = await AsgardAuth.requireUser();
    if (!auth) { location.hash = "#/login"; return; }
    const user = auth.user;
    let userLayout = await getUserLayout(user.id, user.role);
    // M16: Расширенная проверка ролей (HEAD_* наследуют виджеты базовых ролей)
    const available = Object.entries(WIDGET_TYPES).filter(([id, w]) => {
      if (w.roles.includes('*')) return true;
      const r = user.role || '';
      return w.roles.some(wr => {
        if (wr.endsWith('*')) return r.startsWith(wr.slice(0, -1));
        if (wr === r) return true;
        if (r === 'HEAD_TO' && wr === 'TO') return true;
        if (r === 'HEAD_PM' && wr === 'PM') return true;
        if (r === 'HR_MANAGER' && wr === 'HR') return true;
        if (r === 'CHIEF_ENGINEER' && wr === 'WAREHOUSE') return true;
        return false;
      });
    });

    const dateStr = new Date().toLocaleDateString('ru-RU', { weekday: 'long', day: 'numeric', month: 'long' });

    function widgetHtml(id) {
      const w = WIDGET_TYPES[id];
      if (!w) return '';
      const cat = w.cat || WIDGET_CAT[id] || 'info';
      const sizeClass = w.size === 'wide' ? ' wide' : (w.size === 'full' ? ' full' : '');
      const bareClass = w.bare ? ' bare' : '';
      if (id === 'kpi_strip') {
        return '<div class="dash-widget-v2 full kpi-strip-widget" data-id="' + id + '" data-cat="' + cat + '" draggable="true">' +
          '<button class="btn-remove kpi-remove" data-id="' + id + '">×</button>' +
          '<div class="dw-body kpi-strip-inner" id="wc_' + id + '">Загрузка...</div></div>';
      }
      if (w.bare) {
        return '<div class="dash-widget-v2' + sizeClass + bareClass + '" data-id="' + id + '" data-cat="' + cat + '" draggable="true">' +
          '<div class="dw-head" style="border-bottom:none;padding-bottom:0">' +
            '<span class="drag-handle">≡</span>' +
            '<span style="flex:1"></span>' +
            '<button class="btn-remove" data-id="' + id + '">×</button>' +
          '</div>' +
          '<div class="dw-body" id="wc_' + id + '">Загрузка...</div></div>';
      }
      return '<div class="dash-widget-v2' + sizeClass + '" data-id="' + id + '" data-cat="' + cat + '" draggable="true">' +
        '<div class="dw-head">' +
          '<span class="drag-handle">≡</span>' +
          '<span class="dw-cat-dot"></span>' +
          '<span class="dw-label">' + esc(w.name) + '</span>' +
          '<button class="btn-remove" data-id="' + id + '">×</button>' +
        '</div>' +
        '<div class="dw-body" id="wc_' + id + '">Загрузка...</div>' +
      '</div>';
    }

    const html = '<div class="custom-dash">' +
      '<div class="dash-head">' +
        '<div>' +
          '<h2 class="dash-head-title"><span class="dash-head-rune">\u16DF</span> Зал Ярла</h2>' +
          '<div class="dash-head-meta">' + esc(dateStr) + ' \u00B7 ' + esc(user.role) + '</div>' +
        '</div>' +
        '<div class="dash-head-actions">' +
          '<button class="btn ghost" id="btnAddW">+ Виджет</button>' +
          '<button class="btn ghost" id="btnResetW">&#8634; Сброс</button>' +
        '</div>' +
      '</div>' +
      '<div id="pmDutyBanner" style="display:none;margin-bottom:12px"></div>' +
      '<div class="dash-grid-v2" id="dashGrid">' +
        userLayout.map(id => widgetHtml(id)).join('') +
      '</div>' +
    '</div>';

    await pageLayout(html, { title: title || 'Мой дашборд' });

    /* PM duty banner for PM / HEAD_PM / TO */
    (async function renderPmDutyBanner() {
      const el = document.getElementById('pmDutyBanner');
      if (!el || !window.AsgardRegistryApi) return;
      const PM_ROLES = ['PM', 'HEAD_PM', 'TO', 'HEAD_TO', 'ADMIN'];
      if (!PM_ROLES.includes(user.role)) return;
      try {
        const auth = await AsgardAuth.getAuth();
        const meId = auth?.user?.id;
        const d = await AsgardRegistryApi.loadPmDutyCurrent();
        const duty = d.duty || d;
        if (!duty || !duty.pm_name) return;
        el.style.display = '';
        const isMe = meId && duty.pm_user_id === meId;
        const _fmt = (d) => (window.AsgardRegistryApi ? AsgardRegistryApi.fmtDate(d) : String(d || '').slice(0, 10));
        el.innerHTML = '<div class="alert' + (isMe ? ' ok' : '') + ' pm-duty-home-banner" style="display:flex;align-items:center;gap:12px;flex-wrap:wrap">' +
          '<span>' + (isMe ? '🛡 <strong>Вы дежурный РП</strong>' : '🛡 Дежурный РП: <strong>' + _esc(duty.pm_name) + '</strong>') +
          ' · ' + _esc(_fmt(duty.period_start)) + ' — ' + _esc(_fmt(duty.period_end)) + '</span>' +
          '<span id="pmDutyBannerRating" class="muted" style="font-size:12px"></span>' +
          '<a href="#/pm-calculations" class="btn mini ghost" style="margin-left:auto">Просчёты РП</a></div>';
        if (isMe && AsgardRegistryApi.loadPmDutyRatingMe) {
          AsgardRegistryApi.loadPmDutyRatingMe('d30').then((res) => {
            const r = res.rating;
            const slot = document.getElementById('pmDutyBannerRating');
            if (!slot || !r || r.empty) return;
            slot.innerHTML = 'рейтинг · 30 дн. <strong>' + _esc(String(r.score)) + '</strong> · ' + _esc(r.grade || '');
          }).catch(() => {});
        }
      } catch (_) { /* ignore */ }
    })();

    /* perf: parallel widget render — all widgets load simultaneously */
    await Promise.allSettled(userLayout.map(async function(id) {
      const w = WIDGET_TYPES[id];
      if (w && w.render) {
        const el = document.getElementById('wc_' + id);
        if (el) {
          try { await w.render(el, user); }
          catch(e) { el.innerHTML = '<div style="color:var(--t3);padding:12px;text-align:center">Ошибка загрузки</div>'; }
        }
      }
    }));

    // === M16: Drag & Drop ===
    let dragSrc = null;
    document.querySelectorAll('.dash-widget-v2').forEach(w => {
      w.addEventListener('dragstart', e => {
        dragSrc = w;
        w.classList.add('dragging');
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', w.dataset.id);
      });
      w.addEventListener('dragend', () => {
        w.classList.remove('dragging');
        document.querySelectorAll('.dash-widget-v2').forEach(x => x.classList.remove('drag-over'));
      });
      w.addEventListener('dragover', e => {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        if (w !== dragSrc) w.classList.add('drag-over');
      });
      w.addEventListener('dragleave', () => w.classList.remove('drag-over'));
      w.addEventListener('drop', async e => {
        e.preventDefault();
        w.classList.remove('drag-over');
        if (!dragSrc || dragSrc === w) return;
        const fromId = dragSrc.dataset.id;
        const toId = w.dataset.id;
        const fromIdx = userLayout.indexOf(fromId);
        const toIdx = userLayout.indexOf(toId);
        if (fromIdx < 0 || toIdx < 0) return;
        // Swap positions
        userLayout.splice(fromIdx, 1);
        userLayout.splice(toIdx, 0, fromId);
        await saveUserLayout(user.id, userLayout);
        render({ layout: pageLayout, title });
      });
    });

    document.querySelectorAll('.btn-remove').forEach(btn => {
      btn.onclick = async () => {
        const id = btn.dataset.id;
        const newLayout = userLayout.filter(x => x !== id);
        await saveUserLayout(user.id, newLayout);
        render({ layout: pageLayout, title });
      };
    });

    document.getElementById('btnAddW')?.addEventListener('click', () => {
      const curr = new Set(userLayout);
      const avail = available.filter(([id]) => !curr.has(id));
      const html = '<div style="display:grid;grid-template-columns:repeat(3,1fr);gap:12px">' +
        avail.map(([id, w]) => {
          const cat = w.cat || WIDGET_CAT[id] || 'info';
          return '<div class="widget-pick" data-id="' + id + '" style="padding:16px;border:1px solid var(--brd);border-left:2px solid var(--' + (cat === 'works' ? 'red' : cat === 'money' ? 'gold' : cat === 'action' ? 'ok' : 'blue') + ');border-radius:var(--r-md);cursor:pointer;background:var(--bg3);transition:all 0.15s ease">' +
            '<div style="font-size:13px;font-weight:600;color:var(--t1)">' + esc(w.name) + '</div>' +
            (w.size === 'wide' ? '<div style="font-size:10px;color:var(--t3);margin-top:4px">широкий</div>' : '') +
            (w.size === 'full' ? '<div style="font-size:10px;color:var(--t3);margin-top:4px">на всю ширину</div>' : '') +
          '</div>';
        }).join('') +
        (avail.length === 0 ? '<div style="grid-column:1/-1;text-align:center;padding:20px;color:var(--t3)">Все виджеты добавлены</div>' : '') +
      '</div>';
      AsgardUI.showModal('Добавить виджет', html);
      document.querySelectorAll('.widget-pick').forEach(el => {
        el.onclick = async () => {
          userLayout.push(el.dataset.id);
          await saveUserLayout(user.id, userLayout);
          AsgardUI.hideModal();
          render({ layout: pageLayout, title });
        };
      });
    });

    document.getElementById('btnResetW')?.addEventListener('click', async () => {
      if (!confirm('Сбросить раскладку на стандартную?')) return;
      const def = user.role?.startsWith('DIRECTOR') ? DEFAULT_LAYOUTS.ADMIN : (DEFAULT_LAYOUTS[user.role] || DEFAULT_LAYOUTS.DEFAULT);
      await saveUserLayout(user.id, def);
      render({ layout: pageLayout, title });
    });
  }

  function _dwEmpty(msg) { return '<div class="dw-empty">' + esc(msg) + '</div>'; }
  function _dwLink(href, text) { return '<a href="' + href + '" class="dw-link">' + esc(text) + '</a>'; }
  function _dwRow(t1, t2) {
    return '<div class="dw-row"><div class="dw-row-t1">' + esc(t1) + '</div>' +
      (t2 ? '<div class="dw-row-t2">' + esc(t2) + '</div>' : '') + '</div>';
  }

  async function renderKpiStrip(el, user) {
    const now = new Date();
    const role = user.role || '';
    const isPm = role === 'PM' || role === 'HEAD_PM';
    const cards = [];

    try {
      const works = (await AsgardDB.getAll('works') || []).filter(w => {
        if (!_isClosedWork(w.work_status)) {
          if (isPm) return w.pm_id === user.id;
          return true;
        }
        return false;
      });
      const overdue = works.filter(w => w.end_plan && new Date(w.end_plan) < now).length;
      const soon = works.filter(w => {
        if (!w.end_plan) return false;
        const d = Math.round((new Date(w.end_plan) - now) / 86400000);
        return d >= 0 && d < 7;
      }).length;
      cards.push({ tone: 'err', num: String(overdue), lab: 'Просрочено', sub: overdue === 1 ? 'работа' : 'работы', href: '#/pm-works' });
      cards.push({ tone: 'warn', num: String(soon), lab: 'Дедлайн < 7д', sub: '', href: '#/gantt-works' });
    } catch (e) {
      cards.push({ tone: 'err', num: '—', lab: 'Просрочено', sub: '', href: '#/pm-works' });
      cards.push({ tone: 'warn', num: '—', lab: 'Дедлайн < 7д', sub: '', href: '#/gantt-works' });
    }

    let cashNum = '—';
    try {
      const auth = await AsgardAuth.getAuth();
      const resp = await fetch('/api/cash/my-balance', { headers: { Authorization: 'Bearer ' + auth.token } });
      if (resp.ok) {
        const d = await resp.json();
        cashNum = d.balance > 0 ? formatMoney(d.balance) : '0';
      }
    } catch (e) { /* noop */ }
    cards.push({ tone: 'gold', num: cashNum, lab: 'Подотчётные', sub: '', href: '#/cash' });

    let unreadTotal = 0;
    try {
      const notifs = (await AsgardDB.byIndex('notifications', 'user_id', user.id) || []).filter(x => !x.is_read);
      unreadTotal += notifs.length;
    } catch (e) { /* noop */ }
    try {
      const auth = await AsgardAuth.getAuth();
      const mailResp = await fetch('/api/my-mail/stats', { headers: { Authorization: 'Bearer ' + auth.token } });
      if (mailResp.ok) {
        const ms = await mailResp.json();
        unreadTotal += ms.unread || 0;
      }
    } catch (e) { /* noop */ }
    cards.push({ tone: 'info', num: String(unreadTotal), lab: 'Непрочитано', sub: 'уведомления + почта', href: '#/notifications' });

    el.innerHTML = '<div class="dw-kpi-strip">' + cards.map(c =>
      '<a class="dw-kpi-card" data-tone="' + c.tone + '" href="' + c.href + '" onclick="location.hash=\'' + c.href.slice(1) + '\';return false">' +
        '<div class="dw-kpi-num">' + esc(c.num) + '</div>' +
        '<div class="dw-kpi-lab">' + esc(c.lab) + '</div>' +
        (c.sub ? '<div class="dw-kpi-sub">' + esc(c.sub) + '</div>' : '') +
      '</a>'
    ).join('') + '</div>';
  }

  async function renderWelcome(el, user) {
    const hour = new Date().getHours();
    const _fullName = user.name || user.login;
    // Единое обращение «Имя Отчество» (см. src/lib/person-name.js).
    const name = (window.AsgardPersonName
      ? AsgardPersonName.namePatronymic(_fullName, user.patronymic)
      : (_fullName || "").split(" ")[0]) || _fullName;

    let greetLabel;
    if (hour >= 6 && hour < 12) greetLabel = 'Доброе утро';
    else if (hour >= 12 && hour < 18) greetLabel = 'Добрый день';
    else if (hour >= 18 && hour < 22) greetLabel = 'Добрый вечер';
    else greetLabel = 'Доброй ночи';

    const sagas = [
      'План — щит. Факт — сталь.',
      'Срок не ждёт. Действие решает.',
      'Казна любит порядок — держи цифры честными.',
      'Клятва дана — доведи дело до конца.',
      'Время — клинок. Береги его.',
      'Сильнейший — тот, кто держит слово.',
      'Честь дороже золота. Но золото тоже считай.'
    ];
    const saga = sagas[Math.floor(Math.random() * sagas.length)];
    const dateStr = new Date().toLocaleDateString('ru-RU', { weekday: 'long', day: 'numeric', month: 'long' });

    el.innerHTML =
      '<div class="dw-welcome">' +
        '<div class="dw-welcome-greet">' + esc(greetLabel) + ', ' + esc(name) + '</div>' +
        '<div class="dw-welcome-meta">' + esc(user.role) + ' \u00B7 ' + esc(dateStr) + '</div>' +
        '<div class="dw-welcome-saga">\u00AB' + esc(saga) + '\u00BB</div>' +
      '</div>';
  }

  async function renderNotifications(el, user) {
    const n = (await AsgardDB.byIndex('notifications','user_id',user.id)||[]).filter(x=>!x.is_read).slice(0,5);
    if (!n.length) { el.innerHTML = _dwEmpty('Нет уведомлений'); return; }
    el.innerHTML = n.map(x => _dwRow(x.title, (x.message || '').slice(0, 60))).join('') +
      _dwLink('#/notifications', 'Все уведомления \u2192');
  }

  async function renderMyWorks(el, user) {
    const w = (await AsgardDB.getAll('works')||[]).filter(x=>x.pm_id===user.id&&!_isClosedWork(x.work_status)).slice(0,5);
    if (!w.length) { el.innerHTML = _dwEmpty('Нет активных работ'); return; }
    el.innerHTML = w.map(x => _dwRow(x.work_title, (x.customer_name || '') + ' \u00B7 ' + (x.work_status || ''))).join('') +
      _dwLink('#/pm-works', 'Все работы \u2192');
  }

  // ── Helpers готовности/статуса работ для виджетов РП и директора ──────────
  const _esc = (window.AsgardUI && AsgardUI.esc) ? AsgardUI.esc : (s => String(s==null?'':s).replace(/[&<>"']/g, c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])));
  // 23.06.2026 BUG-FIX (🟡 S1): PREP/CLOSED — из единого AsgardWorksShared.
  // Старая локальная копия CLOSED-списка (16 значений) расходилась с big_screen.js
  // и PmWorks/api.js. Теперь единый канон для всех vanilla-страниц.
  const _WS = window.AsgardWorksShared || null;
  const _isClosedWork = (ws) => _WS && _WS.isClosedWork
    ? _WS.isClosedWork(ws)
    : ['закрыт','закрыта','закрыто','работы сдали','завершена','завершено','завершен','завершён','сдан','сдана','сдано','отменена','отменено','отменён','отменен','отмена'].includes(String(ws||'').trim().toLowerCase());
  // Признак «в подготовке» — ТОЛЬКО статус (start_in_work_date на проде почти не заполняется).
  const _isPrep = (w) => _WS && _WS.isPrepWork
    ? _WS.isPrepWork(w)
    : ['Новая','Подготовка','Мобилизация'].includes(w && w.work_status || '');
  function _readyColor(p){ return p>=80?'var(--ok-t)':(p>=50?'var(--amber,#e0a500)':'var(--err-t)'); }

  async function _authToken(){ try{ const a=await AsgardAuth.getAuth(); return a.token; }catch(e){ return localStorage.getItem('asgard_token')||localStorage.getItem('auth_token'); } }

  async function _readinessSummary(ids){
    if(!ids.length) return {};
    try{
      const tok = await _authToken();
      const r = await fetch('/api/work-readiness/summary?ids='+ids.join(','), { headers:{ Authorization:'Bearer '+tok } });
      return r.ok ? await r.json() : {};
    }catch(e){ return {}; }
  }
  async function _finSummary(id){
    try{
      const tok = await _authToken();
      const r = await fetch('/api/works/'+id+'/financial-summary', { headers:{ Authorization:'Bearer '+tok } });
      return r.ok ? await r.json() : null;
    }catch(e){ return null; }
  }
  function _daysLeft(dateStr){
    if(!dateStr) return null;
    const d = new Date(dateStr); if(isNaN(d)) return null;
    return Math.round((d - new Date()) / 86400000);
  }
  function _miniRing(pct){
    const p = Math.max(0, Math.min(100, Math.round(pct||0)));
    const col = _readyColor(p);
    return '<span class="dwr-ring" data-pct="'+p+'" data-col="'+_esc(col)+'"><canvas width="44" height="44"></canvas></span>';
  }
  function _drawRings(scope){
    (scope||document).querySelectorAll('.dwr-ring canvas').forEach(cv=>{
      const host = cv.parentElement; const p = Number(host.getAttribute('data-pct'))||0; const col = host.getAttribute('data-col');
      try{
        const dpr=window.devicePixelRatio||1, size=44; cv.width=size*dpr; cv.height=size*dpr; cv.style.width=size+'px'; cv.style.height=size+'px';
        const ctx=cv.getContext('2d'); ctx.setTransform(dpr,0,0,dpr,0,0);
        const cx=size/2,cy=size/2,r=17,lw=5,s=Math.max(0,Math.min(100,p));
        ctx.clearRect(0,0,size,size); ctx.lineWidth=lw; ctx.lineCap='round';
        ctx.strokeStyle='rgba(120,140,180,.22)'; ctx.beginPath(); ctx.arc(cx,cy,r,0,Math.PI*2); ctx.stroke();
        const c = col && col.indexOf('var(')<0 ? col : (s>=80?'#22c55e':s>=50?'#e0a500':'#ef4444');
        ctx.strokeStyle=c; ctx.beginPath(); ctx.arc(cx,cy,r,-Math.PI/2,-Math.PI/2+(s/100)*Math.PI*2,false); ctx.stroke();
        ctx.fillStyle=c; ctx.font='bold 12px system-ui'; ctx.textAlign='center'; ctx.textBaseline='middle'; ctx.fillText(s+'%',cx,cy+1);
      }catch(e){}
    });
  }

  // ── Виджет РП «Мои проекты»: 2 фазы (подготовка → готовность, в работе → статус) ──
  async function renderMyReadiness(el, user){
    const esc = AsgardUI.esc, money = AsgardUI.moneyRub || AsgardMoney.formatMoney;
    const all = (await AsgardDB.getAll('works')||[]).filter(w => w.pm_id===user.id && !_isClosedWork(w.work_status));
    if(!all.length){ el.innerHTML = _dwEmpty('Нет активных проектов'); return; }
    const prep = all.filter(_isPrep);
    const active = all.filter(w => !_isPrep(w));
    const summary = await _readinessSummary(prep.map(w=>w.id));

    let html = '';
    // Фаза подготовки — карточки готовности
    if(prep.length){
      html += '<div class="dwr-sec-title">В подготовке</div>';
      html += prep.map(w=>{
        const s = summary[w.id] || {};
        const pct = s.overall_percent||0;
        const dl = _daysLeft(s.start_plan || w.start_plan);
        const dlTxt = dl==null ? '' : (dl<0 ? '<span style="color:var(--err-t)">старт просрочен '+Math.abs(dl)+' дн.</span>' : 'до старта '+dl+' дн.');
        const blk = s.blocker_label ? '<span class="dwr-blk">⚠ '+esc(s.blocker_label)+'</span>' : '';
        return '<div class="dwr-card" data-work="'+w.id+'">'+
          _miniRing(pct)+
          '<div class="dwr-body">'+
            '<div class="dwr-name">'+esc(w.work_title||w.customer_name||('Работа #'+w.id))+'</div>'+
            '<div class="dwr-sub">'+esc(w.customer_name||'')+' · '+esc(w.work_status||'')+'</div>'+
            '<div class="dwr-meta"><span>'+(s.stages_done||0)+'/'+(s.stages_total||0)+' этапов</span>'+blk+'<span class="dwr-dl">'+dlTxt+'</span></div>'+
          '</div>'+
          '<button class="btn mini ghost dwr-open" data-work="'+w.id+'">Детали</button>'+
        '</div>';
      }).join('');
    }
    // Фаза в работе — статус (маржа/сроки/перерасход) — грузим финсводку
    if(active.length){
      html += '<div class="dwr-sec-title" style="margin-top:10px">В работе</div>';
      html += '<div id="dwr-active-'+user.id+'">'+active.map(w=>'<div class="dwr-arow" data-work="'+w.id+'"><div class="dwr-name">'+esc(w.work_title||('Работа #'+w.id))+'</div><div class="dwr-sub">загрузка статуса…</div></div>').join('')+'</div>';
    }
    el.innerHTML = '<div class="dwr-wrap">'+html+'</div>' + _dwLink('#/pm-works', 'Все работы \u2192');
    _drawRings(el);

    // Догружаем статус активных работ (параллельно, без блокировки)
    active.forEach(async w=>{
      const fin = await _finSummary(w.id);
      const row = el.querySelector('.dwr-arow[data-work="'+w.id+'"]'); if(!row) return;
      if(!fin){ row.querySelector('.dwr-sub').textContent = 'нет данных'; return; }
      const margin = fin.profit ? Number(fin.profit.margin||0) : null;
      const mCol = margin==null ? 'var(--t3)' : (margin>=15?'var(--ok-t)':(margin>=0?'var(--amber,#e0a500)':'var(--err-t)'));
      const cp = fin.work_meta ? Number(fin.work_meta.cost_plan||0) : 0;
      const cf = fin.work_meta ? Number(fin.work_meta.cost_fact||0) : 0;
      const over = cp>0 ? Math.round((cf-cp)/cp*100) : null;
      const overTxt = over==null ? '' : (over>0 ? '<span style="color:var(--err-t)">перерасход +'+over+'%</span>' : '<span style="color:var(--ok-t)">в смете '+over+'%</span>');
      const dl = fin.timeline ? _daysLeft(fin.timeline.end_plan) : _daysLeft(w.end_plan);
      const dlTxt = dl==null ? '' : (dl<0 ? '<span style="color:var(--err-t)">просрочка '+Math.abs(dl)+' дн.</span>' : dl+' дн. до конца');
      const pay = fin.payments ? Number(fin.payments.payment_pct||0) : 0;
      row.innerHTML =
        '<div class="dwr-name">'+esc(w.work_title||('Работа #'+w.id))+'</div>'+
        '<div class="dwr-stat">'+
          '<span class="dwr-chip">маржа <b style="color:'+mCol+'">'+(margin==null?'—':margin.toFixed(1)+'%')+'</b></span>'+
          (overTxt?'<span class="dwr-chip">'+overTxt+'</span>':'')+
          (dlTxt?'<span class="dwr-chip">'+dlTxt+'</span>':'')+
          '<span class="dwr-chip">оплата '+pay+'%</span>'+
        '</div>';
    });

    // Клик «Детали» → drawer этапов готовности + override
    el.querySelectorAll('.dwr-open').forEach(b=> b.addEventListener('click', e=>{ e.stopPropagation(); openReadinessDrawer(Number(b.getAttribute('data-work')), user); }));
  }

  // ── Drawer: этапы готовности по работе + принудительное закрытие ───────────
  async function openReadinessDrawer(workId, user){
    const esc = AsgardUI.esc;
    AsgardUI.showDrawer({ title:'Готовность проекта', width:'wide', html:'<div id="rdw-body">Загрузка…</div>', onMount: async ()=>{
      const tok = await _authToken();
      let data=null;
      try{ const r=await fetch('/api/work-readiness/'+workId,{headers:{Authorization:'Bearer '+tok}}); if(r.ok) data=await r.json(); }catch(e){}
      const body = document.getElementById('rdw-body'); if(!body) return;
      if(!data){ body.innerHTML='<div class="help">Не удалось загрузить</div>'; return; }
      const canOverride = ['PM','HEAD_PM','ADMIN','DIRECTOR_GEN','DIRECTOR_COMM','DIRECTOR_DEV'].includes(user.role);
      body.innerHTML =
        '<div style="display:flex;align-items:center;gap:12px;margin-bottom:12px">'+_miniRing(data.overall_percent)+
        '<div><div style="font-weight:700">'+esc(data.work_title||'')+'</div><div class="help">Общая готовность '+data.overall_percent+'% · '+data.stages_done+'/'+data.stages_total+' этапов</div></div></div>'+
        data.stages.filter(s=>s.applicable).map(s=>{
          const col=_readyColor(s.percent);
          const items=(s.items||[]).map(it=>'<div class="rdw-item"><span>'+(it.ok?'✅':'⬜')+' '+esc(it.name)+'</span><span class="help">'+esc(it.detail||'')+'</span></div>').join('');
          const ovBtn = canOverride ? '<button class="btn mini ghost rdw-ov" data-stage="'+s.stage+'" data-on="'+(s.forced?1:0)+'">'+(s.forced?'Снять закрытие':'Закрыть этап')+'</button>' : '';
          return '<div class="rdw-stage">'+
            '<div class="rdw-stage-h"><span>'+s.icon+' '+esc(s.label)+(s.forced?' <span class="dwr-blk">принудительно</span>':'')+'</span>'+
            '<span style="color:'+col+';font-weight:700">'+s.percent+'%</span></div>'+
            '<div class="rdw-items">'+items+'</div>'+ovBtn+
          '</div>';
        }).join('');
      _drawRings(body);
      body.querySelectorAll('.rdw-ov').forEach(b=> b.addEventListener('click', async ()=>{
        const stage=b.getAttribute('data-stage'); const on=b.getAttribute('data-on')==='1';
        b.disabled=true;
        try{
          if(on){ await fetch('/api/work-readiness/'+workId+'/override/'+stage,{method:'DELETE',headers:{Authorization:'Bearer '+tok}}); }
          else { await fetch('/api/work-readiness/'+workId+'/override',{method:'POST',headers:{Authorization:'Bearer '+tok,'Content-Type':'application/json'},body:JSON.stringify({stage,forced_done:true})}); }
          openReadinessDrawer(workId, user); // перерисовать
        }catch(e){ AsgardUI.toast('Ошибка', e.message, 'err'); b.disabled=false; }
      }));
    }});
  }

  // ── Виджет директора «Готовность по РП» ───────────────────────────────────
  async function renderDirectorReadiness(el, user){
    const esc = AsgardUI.esc, money = AsgardUI.moneyRub || AsgardMoney.formatMoney;
    const works = (await AsgardDB.getAll('works')||[]).filter(w=>!_isClosedWork(w.work_status));
    const users = (await AsgardDB.getAll('users')||[]);
    const userMap = new Map(users.map(u=>[u.id,u]));
    const prep = works.filter(_isPrep);
    const summary = await _readinessSummary(prep.map(w=>w.id));

    // Группируем работы-в-подготовке по РП
    const byPm = new Map();
    prep.forEach(w=>{ if(!w.pm_id) return; if(!byPm.has(w.pm_id)) byPm.set(w.pm_id,[]); byPm.get(w.pm_id).push(w); });
    if(!byPm.size){ el.innerHTML='<div class="help" style="text-align:center;padding:16px 0">Нет проектов в подготовке</div>'; return; }

    const rows = [];
    for(const [pmId, list] of byPm){
      const pm = userMap.get(pmId);
      let sum=0, cnt=0, hot=0;
      list.forEach(w=>{ const s=summary[w.id]; if(s){ sum+=s.overall_percent||0; cnt++; const dl=_daysLeft(s.start_plan||w.start_plan); if((s.overall_percent||0)<60 && dl!=null && dl<=14) hot++; } });
      const avg = cnt? Math.round(sum/cnt):0;
      rows.push({ pmId, name: pm? (pm.name||pm.login||('РП #'+pmId)) : ('РП #'+pmId), works:list.length, avg, hot, list });
    }
    rows.sort((a,b)=> a.avg-b.avg); // самые проблемные сверху

    el.innerHTML = '<div class="dwr-wrap">'+rows.map(r=>{
      const light = r.hot>0 ? '🔴' : (r.avg<70 ? '🟡' : '🟢');
      return '<div class="dwr-card dwr-pm" data-pm="'+r.pmId+'">'+
        _miniRing(r.avg)+
        '<div class="dwr-body">'+
          '<div class="dwr-name">'+light+' '+esc(r.name)+'</div>'+
          '<div class="dwr-meta"><span>'+r.works+' в подготовке</span>'+(r.hot?'<span class="dwr-blk">'+r.hot+' горящих</span>':'')+'</div>'+
        '</div>'+
        '<button class="btn mini ghost dwr-pm-open" data-pm="'+r.pmId+'">Работы →</button>'+
      '</div>';
    }).join('')+'</div>';
    _drawRings(el);

    el.querySelectorAll('.dwr-pm-open').forEach(b=> b.addEventListener('click', e=>{
      e.stopPropagation();
      const r = rows.find(x=>String(x.pmId)===b.getAttribute('data-pm')); if(!r) return;
      AsgardUI.showDrawer({ title:'Проекты: '+r.name, width:'wide', html:
        '<div class="dwr-wrap">'+r.list.map(w=>{ const s=summary[w.id]||{}; return '<div class="dwr-card" style="cursor:pointer" onclick="location.hash=\'#/pm-works\'">'+_miniRing(s.overall_percent||0)+'<div class="dwr-body"><div class="dwr-name">'+esc(w.work_title||('Работа #'+w.id))+'</div><div class="dwr-meta"><span>'+(s.stages_done||0)+'/'+(s.stages_total||0)+' этапов</span>'+(s.blocker_label?'<span class="dwr-blk">⚠ '+esc(s.blocker_label)+'</span>':'')+'</div></div></div>'; }).join('')+'</div>',
        onMount: ()=> _drawRings(document)
      });
    }));
  }

  async function renderFunnel(el, user) {
    const _allT = await AsgardDB.getAll("tenders")||[]; const y = new Date().getFullYear(); const t = _allT.filter(x => String(x.year) === String(y) || (x.period || "").startsWith(String(y)));
    const total = t.length;

    // Color map for known statuses
    const colorMap = {
      '\u041a\u043e\u043d\u0442\u0440\u0430\u043a\u0442': 'var(--ok-t)',
      '\u0412\u044b\u0438\u0433\u0440\u0430\u043b\u0438': 'var(--ok)',
      '\u0422\u041a\u041f \u0441\u043e\u0433\u043b\u0430\u0441\u043e\u0432\u0430\u043d\u043e': 'var(--gold)',
      '\u0421\u043e\u0433\u043b\u0430\u0441\u043e\u0432\u0430\u043d\u0438\u0435 \u0422\u041a\u041f': 'var(--amber)',
      '\u041d\u043e\u0432\u044b\u0439': 'var(--info)',
      '\u041a\u043b\u0438\u0435\u043d\u0442 \u0441\u043e\u0433\u043b\u0430\u0441\u0438\u043b\u0441\u044f': '#22c55e',
      '\u041a\u043b\u0438\u0435\u043d\u0442 \u043e\u0442\u043a\u0430\u0437\u0430\u043b\u0441\u044f': 'var(--err-t)',
      '\u041f\u0440\u043e\u0438\u0433\u0440\u0430\u043b\u0438': 'var(--red)'
    };
    var defaultColor = 'var(--t3)';

    // Build dynamic status list from actual data
    var statusCounts = {};
    t.forEach(function(x) {
      var st = x.tender_status || '\u0411\u0435\u0437 \u0441\u0442\u0430\u0442\u0443\u0441\u0430';
      statusCounts[st] = (statusCounts[st] || 0) + 1;
    });
    var sts = Object.entries(statusCounts).sort(function(a,b){ return b[1]-a[1]; });
    var maxCount = Math.max(sts.length ? sts[0][1] : 1, 1);

    // Won count
    var wonStatuses = ['\u041a\u043e\u043d\u0442\u0440\u0430\u043a\u0442', '\u0412\u044b\u0438\u0433\u0440\u0430\u043b\u0438', '\u041a\u043b\u0438\u0435\u043d\u0442 \u0441\u043e\u0433\u043b\u0430\u0441\u0438\u043b\u0441\u044f'];
    var won = t.filter(function(x){ return wonStatuses.includes(x.tender_status); }).length;
    var conv = total > 0 ? Math.round((won / total) * 100) : 0;

    el.innerHTML = '<div style="display:flex;flex-direction:column;gap:8px">' +
      '<div style="display:flex;justify-content:space-between;font-size:12px;color:var(--t2);margin-bottom:4px">' +
        '<span>\u0412\u0441\u0435\u0433\u043e: <b style="color:var(--gold)">' + total + '</b></span>' +
        '<span>\u041a\u043e\u043d\u0432\u0435\u0440\u0441\u0438\u044f: <b style="color:var(--ok-t)">' + conv + '%</b></span>' +
      '</div>' +
      sts.map(function(entry) {
        var name = entry[0], c = entry[1];
        var pct = Math.round((c / maxCount) * 100);
        var color = colorMap[name] || defaultColor;
        return '<div style="display:flex;gap:8px;align-items:center">' +
          '<div style="width:130px;font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--t2)">' + esc(name) + '</div>' +
          '<div style="flex:1;background:var(--bg3);border-radius:4px;height:20px;overflow:hidden;border:1px solid var(--brd)">' +
            '<div style="height:100%;width:' + pct + '%;background:' + color + ';transition:width 0.3s;border-radius:3px"></div>' +
          '</div>' +
          '<div style="width:30px;text-align:right;font-weight:700;font-size:12px;color:var(--t1)">' + c + '</div>' +
        '</div>';
      }).join('') +
      '<a href="#/tenders" class="btn mini ghost" style="margin-top:4px;font-size:11px">\u0412\u0441\u0435 \u0442\u0435\u043d\u0434\u0435\u0440\u044b \u2192</a>' +
    '</div>';
  }

  async function renderMoney(el, user) {
    const [works, tenders] = await Promise.all([
      AsgardDB.getAll('works'),
      AsgardDB.getAll('tenders')
    ]);
    const w = works || [];
    const t = tenders || [];
    const y = new Date().getFullYear();

    function tenderMatchesYear(tender) {
      return String(tender.year) === String(y) || (tender.period || '').startsWith(String(y));
    }

    const tenderIds = new Set(t.filter(tenderMatchesYear).map(x => x.id));

    const yWorks = w.filter(x => {
      // 23.06.2026 BUG-FIX (🟡 S4): унифицирована fallback-цепочка с :1040 ниже.
      // Раньше тут было `start_fact || start_plan || start_in_work_date`,
      // а ниже `start_fact || start_plan || created_at` — два разных порядка
      // в одном файле приводили к расхождению агрегатов «Сумма за год» в двух
      // дашборд-виджетах. Канон: start_fact (когда РП реально вышел) → start_plan
      // → start_in_work_date → created_at.
      const d = x.start_fact || x.start_plan || x.start_in_work_date || x.created_at;
      if (d && new Date(d).getFullYear() === y) return true;
      if (x.tender_id && tenderIds.has(x.tender_id)) return true;
      return false;
    });

    const sum = yWorks.reduce((s,x) => s + (Number(x.contract_value) || 0), 0);
    el.innerHTML = '<div style="text-align:center;padding:8px 0"><div style="font-size:26px;font-weight:900;color:var(--gold)">'+formatMoney(sum)+'</div><div style="font-size:12px;color:var(--t3);margin-top:6px">Сумма договоров за '+y+' г.</div></div>';
  }

  async function renderBirthdays(el, user) {
    let todayPeers = [];
    try {
      const auth = await AsgardAuth.getAuth();
      const token = auth && auth.token;
      if (token) {
        const r = await fetch('/api/birthday-gifts/today', {
          headers: { Authorization: 'Bearer ' + token }
        });
        const j = await r.json();
        todayPeers = (j.items || []).filter((it) => !it.is_me);
      }
    } catch (_) { todayPeers = []; }

    if (todayPeers.length) {
      el.innerHTML = todayPeers.map((p) =>
        '<div style="padding:10px 0;display:flex;gap:10px;align-items:center;justify-content:space-between">' +
          '<div><div style="font-weight:600;font-size:13px">' + esc(p.name) + '</div>' +
          '<div class="help">' + (p.age != null
            ? ('Сегодня ' + (window.AsgardBirthdayGreet && AsgardBirthdayGreet.formatYearsRu
              ? AsgardBirthdayGreet.formatYearsRu(p.age)
              : (p.age + ' лет')))
            : 'Сегодня!') + '</div></div>' +
          '<button type="button" class="btn mini" data-bd-home-gift="' + p.id + '" data-bd-name="' + esc(p.name) + '" data-bd-age="' + (p.age != null ? p.age : '') + '" ' + (p.already_sent ? 'disabled' : '') + '>' +
          (p.already_sent ? 'Готово' : 'Поздравить') + '</button></div>'
      ).join('') +
      '<div style="margin-top:8px"><a href="#/birthdays" class="btn mini ghost">Все дни рождения</a></div>';
      el.querySelectorAll('[data-bd-home-gift]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const id = Number(btn.getAttribute('data-bd-home-gift'));
          const name = btn.getAttribute('data-bd-name') || '';
          const ageRaw = btn.getAttribute('data-bd-age');
          const age = ageRaw === '' || ageRaw == null ? null : Number(ageRaw);
          if (window.AsgardBirthdayGreet) AsgardBirthdayGreet.openSendFor(id, name, age);
          else location.hash = '#/birthdays';
        });
      });
      return;
    }

    try {
      const auth = await AsgardAuth.getAuth();
      const token = auth && auth.token;
      if (token) {
        const r = await fetch('/api/birthdays?days=30', {
          headers: { Authorization: 'Bearer ' + token }
        });
        const j = await r.json();
        const up = (j.items || []).slice(0, 5);
        if (!up.length) { el.innerHTML = '<div class="help" style="text-align:center">Нет ДР</div>'; return; }
        el.innerHTML = up.map((e) =>
          '<div style="padding:10px 0;display:flex;gap:10px"><div style="width:28px;height:28px;border-radius:50%;background:color-mix(in srgb, var(--gold) 30%, transparent);display:grid;place-items:center;font-size:12px;color:var(--gold)">✦</div><div><div style="font-weight:600;font-size:13px">' +
          esc(e.name) + '</div><div class="help">' + (e.is_today || e.days_until === 0 ? 'Сегодня!' : ('Через ' + e.days_until + ' дн.')) +
          '</div></div></div>'
        ).join('') + '<div style="margin-top:8px"><a href="#/birthdays" class="btn mini ghost">Открыть</a></div>';
        return;
      }
    } catch (_) { /* fallback below */ }

    const emps = await AsgardDB.getAll('employees')||[];
    const today = new Date();
    const up = emps.filter(e=>e.birth_date).map(e=>{
      const bd = new Date(e.birth_date);
      const ty = new Date(today.getFullYear(),bd.getMonth(),bd.getDate());
      if (ty<today) ty.setFullYear(today.getFullYear()+1);
      return {...e, days:Math.ceil((ty-today)/(1000*60*60*24))};
    }).filter(e=>e.days<=30).sort((a,b)=>a.days-b.days).slice(0,5);
    if (!up.length) { el.innerHTML = '<div class="help" style="text-align:center">Нет ДР</div>'; return; }
    el.innerHTML = up.map(e=>'<div style="padding:10px 0;display:flex;gap:10px"><div style="font-size:24px">✦</div><div><div style="font-weight:600;font-size:13px">'+esc(e.fio||e.full_name)+'</div><div class="help">'+(e.days===0?'Сегодня!':'Через '+e.days+' дн.')+'</div></div></div>').join('');
  }

  async function renderApprovals(el, user) {
    const b = (await AsgardDB.getAll('bonus_requests')||[]).filter(x=>x.status==='pending');
    el.innerHTML = '<div style="text-align:center;padding:8px 0"><div style="font-size:48px;font-weight:900;color:'+(b.length?'var(--gold)':'var(--ok-t)')+'">'+b.length+'</div><div style="font-size:12px;color:var(--t3);margin-top:4px">Ожидают согласования</div>'+(b.length?'<a href="#/bonus-approval" class="btn mini" style="margin-top:14px;border:1px solid var(--gold);color:var(--gold)">Перейти</a>':'')+'</div>';
  }

  async function renderCalendar(el, user) {
    const d = new Date();
    el.innerHTML = '<div style="text-align:center;padding:4px 0"><div style="font-size:13px;color:var(--gold);text-transform:capitalize;font-weight:600">'+d.toLocaleString('ru-RU',{month:'long',year:'numeric'})+'</div><div style="font-size:60px;font-weight:900;color:var(--t1);line-height:1.1;margin:8px 0">'+d.getDate()+'</div><div style="font-size:13px;color:var(--t3);text-transform:capitalize">'+d.toLocaleString('ru-RU',{weekday:'long'})+'</div><a href="#/calendar" class="btn mini ghost" style="margin-top:14px;border:1px solid var(--brd)">Календарь</a></div>';
  }

  async function renderQuickActions(el, user) {
    const acts = [];
    if (['ADMIN','TO'].includes(user.role)||user.role?.startsWith('DIRECTOR')) acts.push({l:'Тендер',h:'#/tenders?new=1'});
    if (user.role==='PM' || user.role==='HEAD_PM') acts.push({l:'Чек',a:'scan'});
    acts.push({l:'Чат',h:'#/chat'});
    acts.push({l:'Календарь',h:'#/calendar'});
    el.innerHTML = '<div class="dw-quick-grid">' + acts.map(a => {
      if (a.h) return '<a class="dw-quick-btn" href="' + a.h + '" onclick="location.hash=\'' + a.h.slice(1) + '\';return false">' + esc(a.l) + '</a>';
      return '<button type="button" class="dw-quick-btn" data-action="' + a.a + '">' + esc(a.l) + '</button>';
    }).join('') + '</div>';
    el.querySelector('[data-action="scan"]')?.addEventListener('click',()=>{if(window.AsgardReceiptScanner)AsgardReceiptScanner.openScanner();});
  }

  async function renderReceiptScanner(el, user) {
    el.innerHTML = '<div style="text-align:center"><div style="font-size:48px;margin-bottom:12px">📷</div><button class="btn primary" onclick="if(window.AsgardReceiptScanner)AsgardReceiptScanner.openScanner()" style="width:100%">Сканировать чек</button><div class="help" style="margin-top:8px">Быстрый ввод расходов</div></div>';
  }

  /**
   * Виджет «Мимир» на главной (этап 19г, 01.12.2026).
   *
   * Требование: у ролей, которым Мимир был недоступен из меню (офис-менеджер,
   * бухгалтерия, кадры, закупки, кладовщик), должна быть карточка на главной,
   * которая открывает чат и там же даёт создать беседу.
   *
   * Данные не тянем на главной: лишний запрос к истории чата на каждую
   * загрузку дашборда. Показываем три последние беседы, только если они уже
   * пришли с сервера (AsgardMimirChat.lastChats), иначе — просто кнопку.
   */
  async function renderMimirWidget(el, user) {
    var lastChats = [];
    try {
      if (window.AsgardMimirChat && typeof window.AsgardMimirChat.recent === 'function') {
        lastChats = window.AsgardMimirChat.recent() || [];
      }
    } catch (_) { lastChats = []; }

    var list = lastChats.slice(0, 3).map(function (c) {
      // Не #/mimir: этот роут открывает боковой HuginnDock, а нужен
      // полноэкранный AsgardMimirChat (дефект 11.12.2026).
      return '<button type="button" class="dwm-row" data-dwm-chat="'
        + esc(String(c.id || '')) + '">'
        + '<span class="dwm-row-t">' + esc(c.title || 'Беседа') + '</span>'
        + (c.last_message_at ? '<span class="dwm-row-d">' + esc(new Date(c.last_message_at).toLocaleDateString('ru-RU')) + '</span>' : '')
        + '</button>';
    }).join('');

    el.innerHTML = '<div class="dwm">'
      + '<div class="dwm-head">'
      + '<span class="dwm-ic">ᛗ</span>'
      + '<div><div class="dwm-t">Мимир</div>'
      + '<div class="dwm-s">Инженер-сметчик: разбор, просчёт, письма, склад</div></div>'
      + '</div>'
      + (list ? '<div class="dwm-list">' + list + '</div>' : '')
      + '<div class="dwm-acts">'
      + '<button type="button" class="dwm-btn primary" data-dwm-act="new">Новый чат</button>'
      + '<button type="button" class="dwm-btn" data-dwm-act="list">Все чаты</button>'
      + '</div></div>';

    ensureWidgetStyles();
    bindMimirWidget(el);
  }

  /**
   * Кнопки виджета → основной чат Мимира (mimir_chat_app), не правый dock.
   */
  function bindMimirWidget(el) {
    if (!el || el.dataset.dwmBound === '1') return;
    el.dataset.dwmBound = '1';
    el.addEventListener('click', function (ev) {
      var btn = ev.target && ev.target.closest
        ? ev.target.closest('[data-dwm-act], [data-dwm-chat]')
        : null;
      if (!btn || !el.contains(btn)) return;
      ev.preventDefault();
      var M = window.AsgardMimirChat;
      if (!M || typeof M.open !== 'function') {
        try {
          if (window.AsgardToast) AsgardToast.error('Чат Мимира ещё не загружен — обновите страницу');
        } catch (_) {}
        return;
      }
      var act = btn.getAttribute('data-dwm-act');
      var chatId = btn.getAttribute('data-dwm-chat');
      if (chatId) {
        M.open({ conversation_id: chatId });
        return;
      }
      if (act === 'list') {
        M.open({ list: true });
        return;
      }
      M.open({ new: true });
    });
  }

  /** Стили виджета — один раз на страницу. */
  function ensureWidgetStyles() {
    if (document.getElementById('dwm-styles')) return;
    var st = document.createElement('style');
    st.id = 'dwm-styles';
    st.textContent = ''
      + '.dwm{display:flex;flex-direction:column;gap:12px}'
      + '.dwm-head{display:flex;gap:10px;align-items:center}'
      + '.dwm-ic{width:34px;height:34px;border-radius:9px;display:flex;align-items:center;'
      + 'justify-content:center;font-size:17px;font-weight:700;background:var(--gold-bg);color:var(--gold)}'
      + '.dwm-t{font-size:14px;font-weight:650;color:var(--t1)}'
      + '.dwm-s{font-size:11.5px;color:var(--t3);margin-top:2px}'
      + '.dwm-list{display:flex;flex-direction:column;gap:2px}'
      + '.dwm-row{display:flex;justify-content:space-between;gap:8px;padding:7px 9px;'
      + 'border-radius:7px;text-decoration:none;color:var(--t1);width:100%;'
      + 'border:0;background:transparent;cursor:pointer;font:inherit;text-align:left}'
      + '.dwm-row:hover{background:var(--bg3)}'
      + '.dwm-row-t{font-size:12.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}'
      + '.dwm-row-d{font-size:10.5px;color:var(--t3);flex-shrink:0}'
      + '.dwm-acts{display:flex;gap:8px}'
      + '.dwm-btn{flex:1;text-align:center;padding:8px 12px;border-radius:8px;'
      + 'font-size:12.5px;font-weight:600;text-decoration:none;color:var(--t1);'
      + 'border:1px solid var(--brd);background:var(--bg2);cursor:pointer;font-family:inherit}'
      + '.dwm-btn.primary{background:var(--gold);color:#1a1000;border-color:transparent}'
      + '.dwm-btn:hover{filter:brightness(1.06)}';
    document.head.appendChild(st);
  }

  async function renderTelephonyStatus(el, user) {
  try {
    const auth = await AsgardAuth.getAuth();
    const token = auth.token;
    
    // Load dispatcher status and recent calls in parallel
    const [settingsRes, callsRes] = await Promise.all([
      fetch('/api/telephony/call-control/settings', { headers: { 'Authorization': 'Bearer ' + token } }).catch(() => null),
      fetch('/api/telephony/calls?limit=5&_sort=-created_at', { headers: { 'Authorization': 'Bearer ' + token } }).catch(() => null)
    ]);
    
    const settings = settingsRes ? await settingsRes.json().catch(() => ({})) : {};
    const callsData = callsRes ? await callsRes.json().catch(() => ({ calls: [] })) : { calls: [] };
    const calls = (callsData.calls || callsData.rows || []).slice(0, 5);
    
    const isDispatcher = settings.is_dispatcher;
    const dispatcherName = settings.current_dispatcher_name || '';
    
    // Dispatcher status section
    let dispatcherHtml;
    if (isDispatcher) {
      dispatcherHtml = `
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:12px">
          <span style="width:10px;height:10px;border-radius:50%;background:var(--green,#4ade80);box-shadow:0 0 8px var(--green,#4ade80);flex-shrink:0"></span>
          <span style="font-weight:600;color:var(--green,#4ade80)">Диспетчер активен</span>
        </div>`;
    } else if (dispatcherName) {
      dispatcherHtml = `
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:12px">
          <span style="width:10px;height:10px;border-radius:50%;background:var(--amber,#fbbf24);flex-shrink:0"></span>
          <span style="color:var(--text-sec)">Диспетчер: <b style="color:var(--text)">${dispatcherName}</b></span>
        </div>`;
    } else {
      dispatcherHtml = `
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:12px">
          <span style="width:10px;height:10px;border-radius:50%;background:var(--t3);flex-shrink:0"></span>
          <span style="color:var(--text-sec)">Диспетчер не активен</span>
        </div>`;
    }
    
    // Recent calls section
    let callsHtml = '';
    if (calls.length > 0) {
      const dirIcons = { inbound: '↙', outbound: '↗', missed: '↩', internal: '⇄' };
      const dirColors = { inbound: 'var(--green,#4ade80)', outbound: 'var(--info,#60a5fa)', missed: 'var(--red,#f87171)', internal: 'var(--amber,#fbbf24)' };
      
      callsHtml = calls.map(c => {
        const dir = c.direction || 'inbound';
        const icon = dirIcons[dir] || '↙';
        const color = dirColors[dir] || 'var(--text-sec)';
        const phone = c.from_number || c.to_number || c.caller_id || '—';
        const time = c.created_at ? new Date(c.created_at).toLocaleTimeString('ru-RU', {hour:'2-digit',minute:'2-digit'}) : '';
        const dur = c.duration_seconds ? Math.floor(c.duration_seconds/60) + ':' + String(c.duration_seconds%60).padStart(2,'0') : '0:00';
        
        return `<div style="display:flex;align-items:center;gap:8px;padding:4px 0;font-size:12px">
          <span style="color:${color};font-size:14px;width:18px;text-align:center">${icon}</span>
          <span style="flex:1;color:var(--text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${phone}</span>
          <span style="color:var(--text-sec);flex-shrink:0">${dur}</span>
          <span style="color:var(--text-sec);flex-shrink:0;font-size:11px">${time}</span>
        </div>`;
      }).join('');
      
      callsHtml = `<div style="border-top:1px solid var(--brd);padding-top:8px;margin-top:4px">
        <div style="font-size:11px;color:var(--text-sec);text-transform:uppercase;letter-spacing:.5px;margin-bottom:6px">Последние звонки</div>
        ${callsHtml}
      </div>`;
    } else {
      callsHtml = '<div style="color:var(--text-sec);font-size:12px;text-align:center;padding:8px 0">Нет звонков</div>';
    }
    
    // Link to telephony page
    const linkHtml = `<a href="#/telephony" class="btn mini ghost" style="margin-top:10px;display:block;text-align:center;font-size:12px">📞 Журнал звонков →</a>`;
    
    el.innerHTML = dispatcherHtml + callsHtml + linkHtml;
    
  } catch(e) {
    el.innerHTML = '<div class="help" style="text-align:center;color:var(--red)">Ошибка загрузки</div>';
  }
  }

  async function renderEquipmentValue(el, user) {
    el.innerHTML = '<div style="text-align:center"><div class="help">Загрузка...</div></div>';
    
    try {
      const auth = await AsgardAuth.getAuth();
      const resp = await fetch('/api/equipment/balance-value', {
        headers: { 'Authorization': 'Bearer ' + auth.token }
      });
      const data = await resp.json();
      
      if (!data.success) {
        el.innerHTML = '<div class="help" style="text-align:center">Нет доступа</div>';
        return;
      }
      
      const deprecPercent = data.total_purchase_value > 0 
        ? Math.round((data.total_depreciation / data.total_purchase_value) * 100) 
        : 0;
      
      el.innerHTML = `
        <div style="text-align:center">
          <div style="font-size:28px;font-weight:700;color:var(--gold)">${formatMoney(data.total_book_value)}</div>
          <div class="help" style="margin-bottom:12px">Балансовая стоимость</div>
          
          <div style="display:flex;gap:16px;justify-content:center;font-size:12px">
            <div>
              <div style="font-weight:600;color:var(--text-muted)">Закупка</div>
              <div>${formatMoney(data.total_purchase_value)}</div>
            </div>
            <div>
              <div style="font-weight:600;color:var(--amber)">Амортиз.</div>
              <div>${formatMoney(data.total_depreciation)} (${deprecPercent}%)</div>
            </div>
          </div>
          
          <div style="margin-top:12px;background:var(--bg-elevated);border-radius:6px;height:8px;overflow:hidden">
            <div style="height:100%;width:${100 - deprecPercent}%;background:linear-gradient(90deg,var(--gold),var(--green));transition:width 0.5s"></div>
          </div>
          
          <div style="margin-top:12px;font-size:11px;color:var(--text-muted)">
            ${data.total_items} ед. на балансе
            ${data.expiring_soon?.count > 0 ? `<br><span style="color:var(--amber)">⚠️ ${data.expiring_soon.count} скоро истекает</span>` : ''}
            ${data.auto_written_off > 0 ? `<br><span style="color:var(--red)">🗑️ ${data.auto_written_off} автосписано</span>` : ''}
          </div>
          
          <a href="#/warehouse" class="btn mini ghost" style="margin-top:12px">📦 Склад</a>
        </div>
      `;
    } catch(e) {
      el.innerHTML = '<div class="help" style="text-align:center;color:var(--red)">Ошибка загрузки</div>';
    }
  }

  // ─── M16: Рендер новых виджетов ───

  async function renderOverdueWorks(el, user) {
    const works = await AsgardDB.getAll('works');
    const now = new Date();
    const overdue = works.filter(w => {
      if (!w.end_plan) return false;
      if (_isClosedWork(w.work_status)) return false;
      return new Date(w.end_plan) < now;
    }).sort((a,b) => new Date(a.end_plan) - new Date(b.end_plan)).slice(0, 8);

    if (!overdue.length) {
      el.innerHTML = '<div style="text-align:center;padding:20px"><div style="font-size:40px;margin-bottom:8px">✅</div><div class="help">Просроченных работ нет</div></div>';
      return;
    }
    el.innerHTML = '<div style="font-size:12px;color:var(--red);font-weight:700;margin-bottom:8px">⚠️ ' + overdue.length + ' просроченных</div>' +
      overdue.map(w => {
        const days = Math.round((now - new Date(w.end_plan)) / 86400000);
        return '<div style="padding:10px 0;display:flex;justify-content:space-between;gap:8px">' +
          '<div style="font-size:12px;font-weight:600;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(w.work_title || ('ID ' + w.id)) + '</div>' +
          '<div style="font-size:11px;color:var(--red);white-space:nowrap">+' + days + ' дн.</div>' +
        '</div>';
      }).join('') +
      '<a href="#/all-works" class="btn mini ghost" style="margin-top:8px;font-size:11px">Все работы →</a>';
  }

  async function renderPermitsExpiry(el, user) {
    const permits = await AsgardDB.getAll('permits') || [];
    const employees = await AsgardDB.getAll('employees') || [];
    const empMap = new Map(employees.map(e => [e.id, e.full_name || e.name || '']));
    const now = new Date();

    // Classify permits
    const groups = { expired: [], critical: [], warning: [], upcoming: [] };

    permits.forEach(p => {
      if (!p.expiry_date) return;
      const exp = new Date(p.expiry_date);
      const days = Math.round((exp - now) / 86400000);
      const name = empMap.get(p.employee_id) || p.employee_name || p.fio || '\u2014';
      const type = p.permit_type || p.type || p.category || '';
      const item = { name, type, days, date: p.expiry_date, id: p.id, eid: p.employee_id };

      if (days < 0) groups.expired.push(item);
      else if (days <= 14) groups.critical.push(item);
      else if (days <= 30) groups.warning.push(item);
      else if (days <= 60) groups.upcoming.push(item);
    });

    // Sort each group
    groups.expired.sort((a, b) => a.days - b.days);
    groups.critical.sort((a, b) => a.days - b.days);
    groups.warning.sort((a, b) => a.days - b.days);
    groups.upcoming.sort((a, b) => a.days - b.days);

    const total = groups.expired.length + groups.critical.length + groups.warning.length + groups.upcoming.length;
    if (!total) {
      el.innerHTML = '<div style="text-align:center;padding:20px"><div style="font-size:40px;margin-bottom:8px">\u2705</div><div class="help">\u0412\u0441\u0435 \u0434\u043e\u043f\u0443\u0441\u043a\u0438 \u0432 \u043f\u043e\u0440\u044f\u0434\u043a\u0435</div></div>';
      return;
    }

    function fmtDate(d) {
      if (!d) return '';
      try { return new Date(d).toLocaleDateString('ru-RU', {day:'2-digit',month:'2-digit',year:'numeric'}); } catch(e) { return d; }
    }

    function badge(count, color, label) {
      if (!count) return '';
      return '<div style="display:inline-flex;align-items:center;gap:4px;padding:3px 10px;border-radius:12px;font-size:12px;font-weight:700;background:' + color + '20;color:' + color + '">' +
        '<span>' + count + '</span><span style="font-weight:400;font-size:11px">' + label + '</span></div>';
    }

    function renderGroup(items, color, maxShow) {
      if (!items.length) return '';
      var shown = items.slice(0, maxShow || 10);
      var html = shown.map(function(it) {
        var daysText = it.days === 0 ? '\u0421\u0435\u0433\u043e\u0434\u043d\u044f' : it.days < 0 ? Math.abs(it.days) + ' \u0434\u043d. \u043d\u0430\u0437\u0430\u0434' : it.days + ' \u0434\u043d.';
        return '<tr>' +
          '<td style="padding:4px 6px;font-size:12px;font-weight:600;max-width:160px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' +
            '<a href="#/employees/' + (it.eid || '') + '" style="color:inherit;text-decoration:none">' + esc(it.name) + '</a></td>' +
          '<td style="padding:4px 6px;font-size:11px;color:var(--t3);max-width:120px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(it.type) + '</td>' +
          '<td style="padding:4px 6px;font-size:11px;color:var(--t3);white-space:nowrap">' + fmtDate(it.date) + '</td>' +
          '<td style="padding:4px 6px;font-size:12px;font-weight:700;color:' + color + ';white-space:nowrap;text-align:right">' + daysText + '</td>' +
        '</tr>';
      }).join('');
      if (items.length > maxShow) {
        html += '<tr><td colspan="4" style="padding:4px 6px;font-size:11px;color:var(--t3);text-align:center">\u0438 \u0435\u0449\u0451 ' + (items.length - maxShow) + '...</td></tr>';
      }
      return html;
    }

    var html = '<div style="display:flex;flex-wrap:wrap;gap:6px;margin-bottom:10px">' +
      badge(groups.expired.length, 'var(--red,#ef4444)', '\u0438\u0441\u0442\u0435\u043a\u043b\u0438') +
      badge(groups.critical.length, '#f97316', '< 14 \u0434\u043d.') +
      badge(groups.warning.length, 'var(--amber,#f59e0b)', '< 30 \u0434\u043d.') +
      badge(groups.upcoming.length, '#3b82f6', '< 60 \u0434\u043d.') +
    '</div>';

    html += '<div class="tbl-wrap">';
    html += '<table style="width:100%;border-collapse:collapse">';

    if (groups.expired.length) {
      html += '<tr><td colspan="4" style="padding:6px 4px 2px;font-size:11px;font-weight:700;color:var(--red,#ef4444);text-transform:uppercase;border-bottom:1px solid var(--red,#ef4444)30">\u2716 \u0418\u0441\u0442\u0435\u043a\u043b\u0438</td></tr>';
      html += renderGroup(groups.expired, 'var(--red,#ef4444)', 10);
    }
    if (groups.critical.length) {
      html += '<tr><td colspan="4" style="padding:6px 4px 2px;font-size:11px;font-weight:700;color:#f97316;text-transform:uppercase;border-bottom:1px solid #f9731630">\u26a0 \u041a\u0440\u0438\u0442\u0438\u0447\u043d\u043e (\u0434\u043e 14 \u0434\u043d.)</td></tr>';
      html += renderGroup(groups.critical, '#f97316', 20);
    }
    if (groups.warning.length) {
      html += '<tr><td colspan="4" style="padding:6px 4px 2px;font-size:11px;font-weight:700;color:var(--amber,#f59e0b);text-transform:uppercase;border-bottom:1px solid var(--amber,#f59e0b)30">\u23f0 \u0414\u043e 30 \u0434\u043d.</td></tr>';
      html += renderGroup(groups.warning, 'var(--amber,#f59e0b)', 20);
    }
    if (groups.upcoming.length) {
      html += '<tr><td colspan="4" style="padding:6px 4px 2px;font-size:11px;font-weight:700;color:#3b82f6;text-transform:uppercase;border-bottom:1px solid #3b82f630">\U0001f4c5 \u0414\u043e 60 \u0434\u043d.</td></tr>';
      html += renderGroup(groups.upcoming, '#3b82f6', 15);
    }

    html += '</table></div>';
    html += '<a href="#/permits" class="btn mini ghost" style="margin-top:8px;font-size:11px">\u0412\u0441\u0435 \u0434\u043e\u043f\u0443\u0441\u043a\u0438 \u2192</a>';

    el.innerHTML = html;
  }

  async function renderTeamWorkload(el, user) {
    const works = await AsgardDB.getAll('works');
    const employees = await AsgardDB.getAll('employees') || [];
    const users = await AsgardDB.getAll('users') || [];

    // Build PM map: find all unique pm_ids from works
    const pmIds = [...new Set(works.filter(w => w.pm_id).map(w => w.pm_id))];

    // Map pm_id to name (from users or employees)
    const userMap = new Map(users.map(u => [u.id, u.name || u.login || '']));
    const empMap = new Map(employees.map(e => [e.user_id, e.full_name || '']));

    const data = pmIds.map(pmId => {
      const pmWorks = works.filter(w => w.pm_id === pmId);
      const completed = pmWorks.filter(w => _isClosedWork(w.work_status)).length;
      const active = pmWorks.length - completed;
      var name = userMap.get(pmId) || '';
      if (!name) { for (var [uid, fn] of empMap) { if (uid === pmId) { name = fn; break; } } }
      if (!name) name = 'PM #' + pmId;
      return { name: name, total: pmWorks.length, active: active, completed: completed, id: pmId };
    }).filter(d => d.total > 0).sort((a,b) => b.total - a.total);

    if (!data.length) {
      el.innerHTML = '<div class="help" style="text-align:center;padding:20px">\u041d\u0435\u0442 \u0440\u0430\u0431\u043e\u0442 \u0441 \u0420\u041f</div>';
      return;
    }
    const max = Math.max(...data.map(d => d.total), 1);
    el.innerHTML = data.map(d => {
      const pctDone = Math.round((d.completed / max) * 100);
      const pctActive = Math.round((d.active / max) * 100);
      const color = d.active > 5 ? 'var(--err-t)' : d.active > 2 ? 'var(--amber)' : 'var(--ok)';
      // Short name (surname only)
      const shortName = (d.name || '').split(' ')[0];
      return '<div style="display:flex;align-items:center;gap:8px;margin:5px 0">' +
        '<div style="width:100px;font-size:12px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="' + esc(d.name) + '">' + esc(shortName) + '</div>' +
        '<div style="flex:1;background:var(--bg-elevated);border-radius:4px;height:18px;overflow:hidden;display:flex">' +
          '<div style="height:100%;width:' + pctDone + '%;background:var(--ok-t);transition:width .3s"></div>' +
          '<div style="height:100%;width:' + pctActive + '%;background:' + color + ';transition:width .3s"></div>' +
        '</div>' +
        '<div style="width:45px;text-align:right;font-size:11px;white-space:nowrap"><b>' + d.total + '</b> <span style="color:var(--t3)">(' + d.active + ')</span></div>' +
      '</div>';
    }).join('') +
    '<div style="display:flex;flex-wrap:wrap;gap:10px;margin-top:10px;padding-top:8px;border-top:1px solid var(--brd);font-size:10px;color:var(--t3)">' +
      '<span style="display:flex;align-items:center;gap:3px"><span style="display:inline-block;width:8px;height:8px;background:var(--ok-t);border-radius:2px"></span>\u0421\u0434\u0430\u043d\u043e</span>' +
      '<span style="display:flex;align-items:center;gap:3px"><span style="display:inline-block;width:8px;height:8px;background:var(--ok);border-radius:2px"></span>\u0412 \u043d\u043e\u0440\u043c\u0435 (1-2)</span>' +
      '<span style="display:flex;align-items:center;gap:3px"><span style="display:inline-block;width:8px;height:8px;background:var(--amber);border-radius:2px"></span>\u041d\u0430\u0433\u0440\u0443\u0437\u043a\u0430 (3-5)</span>' +
      '<span style="display:flex;align-items:center;gap:3px"><span style="display:inline-block;width:8px;height:8px;background:var(--err-t);border-radius:2px"></span>\u041f\u0435\u0440\u0435\u0433\u0440\u0443\u0437\u043a\u0430 (6+)</span>' +
      '<span style="margin-left:auto">\u0412\u0441\u0435\u0433\u043e (\u0430\u043a\u0442\u0438\u0432\u043d\u044b\u0445)</span>' +
    '</div>';
  }

  async function renderTenderDynamics(el, user) {
    const tenders = await AsgardDB.getAll('tenders') || [];
    const now = new Date();
    const months = [];
    for (let i = 5; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const key = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
      const label = d.toLocaleDateString('ru-RU', { month: 'short' });
      const mTenders = tenders.filter(t => (t.period || '').startsWith(key) || (t.created_at || '').startsWith(key));
      const won = mTenders.filter(t => t.tender_status === 'Выиграли').length;
      months.push({ label, total: mTenders.length, won });
    }
    const max = Math.max(...months.map(m => m.total), 1);
    el.innerHTML = '<div style="display:flex;align-items:flex-end;gap:6px;height:100px;padding-top:8px">' +
      months.map(m => {
        const h = Math.max(4, Math.round((m.total / max) * 80));
        const wh = m.total > 0 ? Math.round((m.won / m.total) * h) : 0;
        return '<div style="flex:1;display:flex;flex-direction:column;align-items:center;gap:2px">' +
          '<div style="font-size:10px;font-weight:700;color:var(--t1)">' + m.total + '</div>' +
          '<div style="width:100%;height:' + h + 'px;border-radius:4px;overflow:hidden;display:flex;flex-direction:column;justify-content:flex-end">' +
            '<div style="height:' + (h - wh) + 'px;background:var(--red)"></div>' +
            '<div style="height:' + wh + 'px;background:var(--ok)"></div>' +
          '</div>' +
          '<div style="font-size:10px;color:var(--t3)">' + esc(m.label) + '</div>' +
        '</div>';
      }).join('') +
    '</div>' +
    '<div style="display:flex;gap:12px;margin-top:10px;font-size:10px;color:var(--t2)">' +
      '<span><span style="display:inline-block;width:8px;height:8px;background:var(--red);border-radius:2px;margin-right:4px"></span>Всего</span>' +
      '<span><span style="display:inline-block;width:8px;height:8px;background:var(--ok);border-radius:2px;margin-right:4px"></span>Выиграно</span>' +
    '</div>';
  }

  async function renderKpiSummary(el, user) {
    const [tenders, works] = await Promise.all([
      AsgardDB.getAll('tenders'),
      AsgardDB.getAll('works')
    ]);
    const y = new Date().getFullYear();
    const yTenders = tenders.filter(t => String(t.year) === String(y) || (t.period || '').startsWith(y));
    const yWorks = works.filter(w => {
      // 23.06.2026 BUG-FIX (🟡 S4): синхронизирована fallback-цепочка с другим
      // годовым агрегатом на :641 (раньше тут не было start_in_work_date — работы
      // с заполненным только start_in_work_date выпадали из «Сдано работ»).
      const d = w.start_fact || w.start_plan || w.start_in_work_date || w.created_at;
      return d && new Date(d).getFullYear() === y;
    });
    const won = yTenders.filter(t => t.tender_status === 'Выиграли').length;
    const conv = yTenders.length > 0 ? Math.round((won / yTenders.length) * 100) : 0;
    const revenue = yWorks.reduce((s, w) => s + (Number(w.contract_value) || 0), 0);
    const done = yWorks.filter(w => _isClosedWork(w.work_status)).length;

    el.innerHTML = '<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">' +
      '<div style="text-align:center;padding:14px 18px;background:var(--bg3);border-radius:var(--r-md);border:1px solid var(--brd)"><div style="font-size:10px;color:var(--t3);text-transform:uppercase;font-weight:800;letter-spacing:0.05em">Тендеров</div><div style="font-size:24px;font-weight:900;color:var(--red)">' + yTenders.length + '</div></div>' +
      '<div style="text-align:center;padding:14px 18px;background:var(--bg3);border-radius:var(--r-md);border:1px solid var(--brd)"><div style="font-size:10px;color:var(--t3);text-transform:uppercase;font-weight:800;letter-spacing:0.05em">Конверсия</div><div style="font-size:24px;font-weight:900;color:var(--ok-t)">' + conv + '%</div></div>' +
      '<div style="text-align:center;padding:14px 18px;background:var(--bg3);border-radius:var(--r-md);border:1px solid var(--brd)"><div style="font-size:10px;color:var(--t3);text-transform:uppercase;font-weight:800;letter-spacing:0.05em">Выручка</div><div style="font-size:18px;font-weight:900;color:var(--gold)">' + formatMoney(revenue) + '</div></div>' +
      '<div style="text-align:center;padding:14px 18px;background:var(--bg3);border-radius:var(--r-md);border:1px solid var(--brd)"><div style="font-size:10px;color:var(--t3);text-transform:uppercase;font-weight:800;letter-spacing:0.05em">Сдано работ</div><div style="font-size:24px;font-weight:900;color:var(--ok-t)">' + done + '/' + yWorks.length + '</div></div>' +
    '</div>';
  }

  /* ── Пульс директора: сводка с переходом на дашборд ─────────────────────
     03.11.2026: виджет для Главной. Данные — те же эндпоинты, что у дашборда
     (/api/director-analytics/*), а не IndexedDB: часы СКУД и активность СРМ
     в локальном кэше не лежат. */
  async function renderDirectorPulse(el, user) {
    const tok = localStorage.getItem('asgard_token') || '';
    const hdr = { Authorization: 'Bearer ' + tok };
    async function jget(url) {
      try {
        const r = await fetch(url, { headers: hdr, cache: 'no-store' });
        if (!r.ok) return null;
        return await r.json();
      } catch (_) { return null; }
    }

    const [ov, th] = await Promise.all([
      jget('/api/director-analytics/overview?period=month'),
      jget('/api/director-analytics/team-hours?period=week')
    ]);

    if (!ov) {
      el.innerHTML = _dwEmpty('Не удалось загрузить сводку');
      return;
    }

    const t = ov.tenders || {};
    const a = ov.applications || {};
    const w = ov.works || {};
    const norm = (th && th.norm) || {};
    const avg = (th && th.avg) || {};
    const dq = (th && th.data_quality) || {};

    const underPct = norm.under_pct;
    const underColor = underPct == null ? 'var(--t3)' : underPct >= 50 ? 'var(--err-t)' : underPct >= 25 ? 'var(--warn-t)' : 'var(--ok-t)';

    function cell(cap, val, sub, color) {
      return '<div style="text-align:center;padding:13px 10px;background:var(--bg3);border-radius:var(--r-md);border:1px solid var(--brd)">' +
        '<div style="font-size:10px;color:var(--t3);text-transform:uppercase;font-weight:800;letter-spacing:0.05em">' + esc(cap) + '</div>' +
        '<div style="font-size:23px;font-weight:900;letter-spacing:-0.02em;color:' + (color || 'var(--t1)') + '">' + esc(String(val)) + '</div>' +
        '<div style="font-size:10.5px;color:var(--t3);margin-top:1px">' + esc(sub) + '</div></div>';
    }

    const hoursLine = dq.last_import
      ? 'Офис ' + _pulseH(avg.office_minutes_per_day) + '/день · СРМ ' + _pulseH(avg.crm_minutes_per_day) + '/день'
      : 'Отчёт СКУД не загружен — часы офиса не считаются';

    el.innerHTML =
      '<div style="display:grid;grid-template-columns:repeat(4,1fr);gap:10px">' +
        cell('Тендеры', t.total != null ? t.total : '—', 'выиграли ' + (t.won || 0), 'var(--red)') +
        cell('Заявки', a.total != null ? a.total : '—', 'в контуре', 'var(--gold)') +
        cell('Работы', w.active != null ? w.active : '—', (w.pause || 0) + ' на паузе', 'var(--ok-t)') +
        cell('Норма', underPct == null ? '—' : underPct + '%', (norm.people_under || 0) + ' из ' + (norm.people_total || 0), underColor) +
      '</div>' +
      '<div style="margin-top:10px;padding:9px 12px;border-radius:var(--r-sm);background:var(--bg3);border:1px solid var(--brd);display:flex;align-items:center;gap:8px;font-size:11.5px;color:var(--t2)">' +
        '<span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(hoursLine) + '</span>' +
        '<span style="color:var(--gold);font-weight:700;white-space:nowrap">Открыть дашборд →</span>' +
      '</div>' +
      '<div style="margin-top:8px">' + _dwLink('#/dashboard', 'Дашборд руководителя \u2192') + '</div>';

    // Вся карточка кликабельна — директор не должен целиться в мелкую ссылку.
    const host = el.closest('.dw-card') || el;
    if (host && !host._pulseBound) {
      host._pulseBound = true;
      host.style.cursor = 'pointer';
      host.addEventListener('click', (e) => {
        if (e.target.closest('a')) return;
        location.hash = '#/dashboard';
      });
    }
  }

  function _pulseH(minutes) {
    if (minutes == null) return '—';
    const m = Math.abs(Math.round(Number(minutes)));
    return Math.floor(m / 60) + ':' + String(m % 60).padStart(2, '0');
  }

  async function renderGanttMini(el, user) {
    const works = await AsgardDB.getAll('works');
    const now = new Date();
    const soon = works.filter(w => {
      if (!w.end_plan) return false;
      if (_isClosedWork(w.work_status)) return false;
      const d = new Date(w.end_plan);
      const days = Math.round((d - now) / 86400000);
      return days >= 0 && days <= 30;
    }).sort((a, b) => new Date(a.end_plan) - new Date(b.end_plan)).slice(0, 6);

    if (!soon.length) {
      el.innerHTML = _dwEmpty('Нет дедлайнов в ближайшие 30 дней');
      return;
    }
    el.innerHTML = soon.map(w => {
      const days = Math.round((new Date(w.end_plan) - now) / 86400000);
      const color = days <= 3 ? 'var(--err-t)' : days <= 7 ? 'var(--warn-t)' : 'var(--t3)';
      return '<div class="dw-row-flex">' +
        '<div style="flex:1;min-width:0"><div class="dw-row-t1">' + esc(w.work_title || '') + '</div></div>' +
        '<div style="font-size:12px;font-weight:700;color:' + color + ';white-space:nowrap">' + days + ' дн.</div>' +
      '</div>';
    }).join('') + _dwLink('#/gantt-works', 'Гантт \u2192');
  }

  async function renderCashBalance(el, user) {
    try {
      // D-458: админ-виджет больше не считает «выдано не закрыто» по local-кэшу
      // заявок. Единый источник — /api/cash/summary (calcAllPmBalances):
      // там баланс на руках с учётом выплат рабочим и расходов по объектам.
      const auth = await AsgardAuth.getAuth();
      const resp = await fetch('/api/cash/summary', {
        headers: { 'Authorization': 'Bearer ' + (auth?.token || '') }
      });
      if (!resp.ok) { el.innerHTML = '<div class="help" style="text-align:center">Нет данных КАССА</div>'; return; }
      const rows = await resp.json();
      const list = Array.isArray(rows) ? rows : (rows.items || []);
      const onHand = list.reduce((s, r) => s + (Number(r.balance) || 0), 0);
      const positive = list.filter(r => Number(r.balance) > 0).length;
      const negative = list.filter(r => Number(r.balance) < 0).length;

      el.innerHTML = '<div style="text-align:center">' +
        '<div style="font-size:28px;font-weight:700;color:var(--gold)">' + formatMoney(onHand) + '</div>' +
        '<div class="help">На руках у подотчётников</div>' +
        '<div style="margin-top:12px;font-size:13px;color:var(--amber);font-weight:600">' + positive + ' с остатком' +
          (negative ? ' · ' + negative + ' в минусе' : '') + '</div>' +
        '<a href="#/cash-admin" class="btn mini ghost" style="margin-top:10px;font-size:11px">Касса (упр.) →</a>' +
      '</div>';
    } catch(e) {
      el.innerHTML = '<div class="help" style="text-align:center">Нет данных КАССА</div>';
    }
  }

  function _bindQuickExpenseBtn(el) {
    el?.querySelector('#dashQuickExpenseBtn')?.addEventListener('click', () => {
      if (window.AsgardCashPage?.openQuickExpenseFromWidget) {
        AsgardCashPage.openQuickExpenseFromWidget();
      } else {
        location.hash = '#/cash?quickExpense=1';
      }
    });
  }

  async function renderMyCashBalance(el, user) {
    try {
      const auth = await AsgardAuth.getAuth();
      const resp = await fetch('/api/cash/my-balance', {
        headers: { 'Authorization': 'Bearer ' + auth.token }
      });
      if (!resp.ok) { el.innerHTML = '<div class="help" style="text-align:center">—</div>'; return; }
      const d = await resp.json();
      const hasBalance = d.balance > 0;
      const hasActive = d.active_requests > 0;
      const isHeadTo = user?.role === 'HEAD_TO';
      const spentLabel = isHeadTo ? 'Выплачено' : 'Потрачено';
      const spentVal = isHeadTo ? (d.cash_payouts_workers ?? d.spent) : d.spent;
      // D-457: «Списать» видно всем с cash — минус = свои
      const spendActions =
        '<div style="display:flex;gap:8px;justify-content:center;margin-top:10px;flex-wrap:wrap">' +
          '<button type="button" class="btn mini primary" id="dashQuickExpenseBtn">Списать</button>' +
          '<a href="#/cash" class="btn mini ghost">Касса →</a></div>';
      if (!hasBalance && !hasActive) {
        el.innerHTML = '<div style="text-align:center;padding:12px">' +
          '<div style="font-size:32px;margin-bottom:8px">✅</div>' +
          '<div class="help">Нет подотчётных средств · можно списать из своих</div>' + spendActions + '</div>';
        _bindQuickExpenseBtn(el);
        return;
      }
      el.innerHTML = '<div style="text-align:center">' +
        '<div style="font-size:28px;font-weight:700;color:' + (hasBalance ? 'var(--amber)' : 'var(--green)') + '">' +
          formatMoney(d.balance) + '</div>' +
        '<div class="help" style="margin-top:4px">На руках</div>' +
        '<div style="display:flex;gap:12px;justify-content:center;margin-top:12px;font-size:12px">' +
          '<div><span style="color:var(--t3)">Получено:</span> <b>' + formatMoney(d.issued) + '</b></div>' +
          '<div><span style="color:var(--t3)">' + spentLabel + ':</span> <b>' + formatMoney(spentVal) + '</b></div>' +
        '</div>' +
        (d.active_requests > 0 ? '<div style="margin-top:8px;font-size:12px;color:var(--amber)">' + d.active_requests + ' активных заявок</div>' : '') +
        spendActions + '</div>';
      _bindQuickExpenseBtn(el);
    } catch(e) {
      el.innerHTML = '<div class="help" style="text-align:center">Ошибка загрузки</div>';
    }
  }

  async function renderEquipmentAlerts(el, user) {
    try {
      const auth = await AsgardAuth.getAuth();
      const resp = await fetch('/api/equipment/maintenance/upcoming', {
        headers: { 'Authorization': 'Bearer ' + auth.token }
      });
      const data = await resp.json();
      const items = (data.upcoming || data.items || data.equipment || []).slice(0, 5);
      if (!items.length) {
        el.innerHTML = '<div style="text-align:center;padding:20px"><div style="font-size:40px;margin-bottom:8px">✅</div><div class="help">Всё обслужено</div></div>';
        return;
      }
      el.innerHTML = '<div style="font-size:12px;color:var(--amber);font-weight:700;margin-bottom:8px">🔧 Требуется ТО</div>' +
        items.map(i => '<div style="padding:7px 0;font-size:12px">' +
          '<div style="font-weight:600">' + esc(i.name || i.equipment_name || '') + '</div>' +
          '<div class="help">' + esc((i.next_maintenance || i.next_calibration) ? new Date(i.next_maintenance || i.next_calibration).toLocaleDateString('ru-RU') : '—') + '</div>' +
        '</div>').join('') +
        '<a href="#/warehouse" class="btn mini ghost" style="margin-top:8px;font-size:11px">Склад →</a>';
    } catch(e) {
      el.innerHTML = '<div class="help" style="text-align:center">Ошибка загрузки</div>';
    }
  }

  async function renderPayrollPending(el, user) {
    try {
      const sheets = (await AsgardDB.all('payroll_sheets') || []).filter(s => s.status === 'pending');
      const oneTime = (await AsgardDB.all('one_time_payments') || []).filter(s => s.status === 'pending');
      const total = sheets.length + oneTime.length;
      el.innerHTML = `
        <div style="font-size:28px;font-weight:900;color:${total > 0 ? 'var(--gold)' : 'var(--green)'}">${total}</div>
        <div class="help">ведомостей / разовых на согласовании</div>
        ${sheets.length ? '<a href="#/payroll" style="color:var(--blue);font-size:13px">Ведомости →</a>' : ''}
        ${oneTime.length ? ' <a href="#/one-time-pay" style="color:var(--blue);font-size:13px;margin-left:8px">Разовые →</a>' : ''}
      `;
    } catch(e) {
      el.innerHTML = '<div class="help" style="text-align:center">Ошибка загрузки</div>';
    }
  }

  async function renderTodo(el, user) {
    try {
      const auth = await AsgardAuth.getAuth();
      const resp = await fetch('/api/tasks/todo', {
        headers: { 'Authorization': 'Bearer ' + auth.token }
      });
      const data = await resp.json();
      const items = (data.items || data || []).slice(0, 8);
      if (!items.length) {
        el.innerHTML = _dwEmpty('Нет задач') + _dwLink('#/todo', 'Открыть');
        return;
      }
      const pending = items.filter(i => !i.done);
      el.innerHTML = pending.slice(0, 5).map(i =>
        '<div class="dw-todo-item"><span class="dw-todo-dot"></span>' +
        '<span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(i.text || i.title || '') + '</span></div>'
      ).join('') + _dwLink('#/todo', 'Все задачи \u2192');
    } catch(e) {
      el.innerHTML = _dwEmpty('Ошибка загрузки');
    }
  }

  async function renderPreTenders(el, user) {
    try {
      const auth = await AsgardAuth.getAuth();
      const resp = await fetch('/api/pre-tenders/stats', {
        headers: { 'Authorization': 'Bearer ' + auth.token }
      });
      const data = await resp.json();
      if (!data.success) { el.innerHTML = '<div class="help" style="text-align:center">Нет данных</div>'; return; }

      const total = (data.total_new || 0) + (data.total_in_review || 0) + (data.total_need_docs || 0);
      el.innerHTML = '<div style="display:flex;gap:16px;justify-content:center;margin-bottom:12px">' +
        '<div style="text-align:center"><div style="font-size:22px;font-weight:900;color:var(--info)">' + (data.total_new || 0) + '</div><div style="font-size:10px;color:var(--text-muted)">Новых</div></div>' +
        '<div style="text-align:center"><div style="font-size:22px;font-weight:900;color:var(--amber)">' + (data.total_in_review || 0) + '</div><div style="font-size:10px;color:var(--text-muted)">На рассмотрении</div></div>' +
        '<div style="text-align:center"><div style="font-size:22px;font-weight:900;color:var(--t2)">' + (data.total_need_docs || 0) + '</div><div style="font-size:10px;color:var(--text-muted)">Нужны документы</div></div>' +
      '</div>';

      // Мини-список последних 5
      try {
        const listResp = await fetch('/api/pre-tenders/?status=new&limit=5', {
          headers: { 'Authorization': 'Bearer ' + auth.token }
        });
        const listData = await listResp.json();
        if (listData.items?.length) {
          const colorDots = { green: 'var(--ok-t)', yellow: 'var(--amber)', red: 'var(--err-t)', gray: 'var(--t2)' };
          el.insertAdjacentHTML('beforeend', listData.items.map(function(i) {
            var dot = colorDots[i.ai_color] || colorDots.gray;
            return '<div style="padding:10px 0;display:flex;align-items:center;gap:8px;font-size:12px">' +
              '<div style="width:10px;height:10px;border-radius:50%;background:' + dot + ';flex-shrink:0"></div>' +
              '<div style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(i.customer_name || i.email_from_name || '-') + '</div>' +
              '<div style="color:var(--text-muted);font-size:10px">' + (i.created_at ? new Date(i.created_at).toLocaleDateString('ru-RU') : '') + '</div>' +
            '</div>';
          }).join(''));
        }
      } catch(e2) {}

      el.insertAdjacentHTML('beforeend', '<a href="#/pre-tenders" class="btn mini ghost" style="margin-top:8px;font-size:11px;display:block;text-align:center">Все заявки →</a>');
    } catch(e) {
      el.innerHTML = '<div class="help" style="text-align:center">Ошибка загрузки</div>';
    }
  }

  // ─── Phase 10: Банковская сводка ───
  async function renderBankSummary(el, user) {
    try {
      const auth = await AsgardAuth.getAuth();
      const resp = await fetch('/api/integrations/bank/stats', {
        headers: { 'Authorization': 'Bearer ' + auth.token }
      });
      const data = await resp.json();
      if (!data.success) { el.innerHTML = '<div class="help" style="text-align:center">Нет данных</div>'; return; }

      const s = data.stats || data;
      el.innerHTML = '<div style="display:flex;gap:12px;flex-wrap:wrap;justify-content:center;margin-bottom:8px">' +
        '<div style="text-align:center"><div style="font-size:20px;font-weight:900;color:var(--ok-t)">' + formatMoney(s.total_income || 0) + '</div><div style="font-size:10px;color:var(--text-muted)">Приход</div></div>' +
        '<div style="text-align:center"><div style="font-size:20px;font-weight:900;color:var(--err-t)">' + formatMoney(s.total_expense || 0) + '</div><div style="font-size:10px;color:var(--text-muted)">Расход</div></div>' +
      '</div>' +
      '<div style="text-align:center;margin-bottom:8px"><span style="font-size:11px;color:var(--text-muted)">Нераспред.: </span><span style="font-weight:700;color:var(--amber)">' + (s.unclassified || s.unclassified_count || 0) + '</span></div>';

      // Последние 5 транзакций
      try {
        const txResp = await fetch('/api/integrations/bank/transactions?limit=5&sort=transaction_date&order=desc', {
          headers: { 'Authorization': 'Bearer ' + auth.token }
        });
        const txData = await txResp.json();
        if (txData.items?.length) {
          el.insertAdjacentHTML('beforeend', txData.items.map(function(t) {
            var color = t.direction === 'income' ? 'var(--ok-t)' : 'var(--err-t)';
            var sign = t.direction === 'income' ? '+' : '-';
            return '<div style="padding:10px 0;display:flex;align-items:center;gap:6px;font-size:11px">' +
              '<div style="color:' + color + ';font-weight:700;white-space:nowrap">' + sign + formatMoney(Math.abs(t.amount)) + '</div>' +
              '<div style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--text-muted)">' + esc(t.counterparty_name || t.payment_purpose || '-') + '</div>' +
            '</div>';
          }).join(''));
        }
      } catch(e2) {}

      el.insertAdjacentHTML('beforeend', '<a href="#/integrations" class="btn mini ghost" style="margin-top:8px;font-size:11px;display:block;text-align:center">Банк / 1С →</a>');
    } catch(e) {
      el.innerHTML = '<div class="help" style="text-align:center">Ошибка загрузки</div>';
    }
  }

  // ─── Phase 10: Тендерные площадки ───
  async function renderPlatformAlerts(el, user) {
    try {
      const auth = await AsgardAuth.getAuth();
      const resp = await fetch('/api/integrations/platforms/stats', {
        headers: { 'Authorization': 'Bearer ' + auth.token }
      });
      const data = await resp.json();
      if (!data.success) { el.innerHTML = '<div class="help" style="text-align:center">Нет данных</div>'; return; }

      const s = data.stats || data;
      el.innerHTML = '<div style="display:flex;gap:14px;justify-content:center;margin-bottom:10px">' +
        '<div style="text-align:center"><div style="font-size:20px;font-weight:900;color:var(--info)">' + (s.total || 0) + '</div><div style="font-size:10px;color:var(--text-muted)">Всего</div></div>' +
        '<div style="text-align:center"><div style="font-size:20px;font-weight:900;color:var(--ok-t)">' + (s.completed || 0) + '</div><div style="font-size:10px;color:var(--text-muted)">Разобрано</div></div>' +
        '<div style="text-align:center"><div style="font-size:20px;font-weight:900;color:var(--amber)">' + (s.pending || 0) + '</div><div style="font-size:10px;color:var(--text-muted)">Ожидают</div></div>' +
      '</div>';

      // Ближайшие дедлайны
      try {
        var dlResp = await fetch('/api/integrations/platforms?parse_status=completed&sort=application_deadline&order=asc&limit=5', {
          headers: { 'Authorization': 'Bearer ' + auth.token }
        });
        var dlData = await dlResp.json();
        if (dlData.items?.length) {
          var now = Date.now();
          el.insertAdjacentHTML('beforeend', dlData.items.filter(function(p) {
            return p.application_deadline && new Date(p.application_deadline) > new Date();
          }).slice(0, 4).map(function(p) {
            var dl = new Date(p.application_deadline);
            var daysLeft = Math.ceil((dl - now) / 86400000);
            var urgColor = daysLeft <= 2 ? 'var(--err-t)' : daysLeft <= 5 ? 'var(--amber)' : 'var(--ok-t)';
            return '<div style="padding:10px 0;display:flex;align-items:center;gap:6px;font-size:11px">' +
              '<div style="width:8px;height:8px;border-radius:50%;background:' + urgColor + ';flex-shrink:0"></div>' +
              '<div style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(p.customer_name || p.purchase_number || '-') + '</div>' +
              '<div style="color:' + urgColor + ';font-size:10px;font-weight:700;white-space:nowrap">' + daysLeft + 'д</div>' +
            '</div>';
          }).join(''));
        }
      } catch(e2) {}

      el.insertAdjacentHTML('beforeend', '<a href="#/integrations" class="btn mini ghost" style="margin-top:8px;font-size:11px;display:block;text-align:center">Все площадки →</a>');
    } catch(e) {
      el.innerHTML = '<div class="help" style="text-align:center">Ошибка загрузки</div>';
    }
  }

  function esc(s){return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');}
  function formatMoney(n) { return (AsgardUI.moneyRub || AsgardMoney.formatMoney)(n); }


  // ========== Widget: My Mail ==========
  async function renderMyMail(el, user) {
    el.innerHTML = '<div class="dash-loading">\u2709\ufe0f Loading mail...</div>';

    try {
      const auth = await AsgardAuth.getAuth();
      const token = auth?.token;
      if (!token) { el.innerHTML = '<div class="help">Not authorized</div>'; return; }

      let stats = null;
      let emails = [];
      let mailType = 'personal';
      let pageUrl = '#/my-mail';

      // Try personal mail
      try {
        const resp = await fetch('/api/my-mail/stats', {
          headers: { 'Authorization': 'Bearer ' + token }
        });
        if (resp.ok) {
          stats = await resp.json();
          if (stats.total > 0) {
            const emailsResp = await fetch('/api/my-mail/emails?limit=5&folder_type=inbox', {
              headers: { 'Authorization': 'Bearer ' + token }
            });
            if (emailsResp.ok) {
              const emailsData = await emailsResp.json();
              emails = emailsData.emails || [];
            }
          }
        }
      } catch(e) { console.warn('[Dashboard] Personal mail check failed:', e.message); }

      // Fallback to company mailbox — только для ADMIN/DIRECTOR и только если личная почта НЕ подключена
      // PM, TO и др. без личной почты видят "Почта не подключена" (не все письма компании)
      const _MAILBOX_ROLES = ['ADMIN','DIRECTOR_GEN','DIRECTOR_COMM','DIRECTOR_DEV'];
      if ((!stats || stats.configured === false) && _MAILBOX_ROLES.includes(user && user.role)) {
        try {
          const resp = await fetch('/api/mailbox/stats', {
            headers: { 'Authorization': 'Bearer ' + token }
          });
          if (resp.ok) {
            stats = await resp.json();
            mailType = 'company';
            pageUrl = '#/mailbox';
            if (stats.inbox_total > 0) {
              const emailsResp = await fetch('/api/mailbox/emails?limit=5&folder=inbox', {
                headers: { 'Authorization': 'Bearer ' + token }
              });
              if (emailsResp.ok) {
                const emailsData = await emailsResp.json();
                emails = emailsData.emails || [];
              }
            }
          }
        } catch(e) { console.warn('[Dashboard] Company mail check failed:', e.message); }
      }

      const unread = stats ? (stats.unread || 0) : 0;
      const total = stats ? (mailType === 'company' ? (stats.inbox_total || 0) : (stats.total || 0)) : 0;

      // No mail configured
      if (!stats || (total === 0 && unread === 0 && emails.length === 0)) {
        var isAdm = user && (user.role === 'ADMIN' || (user.role||'').startsWith('DIRECTOR'));
        el.innerHTML = _dwEmpty('Почта не подключена') +
          (isAdm ? _dwLink('#/my-mail', 'Настроить') : '');
        return;
      }

      var listHtml = '';
      if (emails.length > 0) {
        listHtml = emails.slice(0, 4).map(function(e) {
          var from = e.from_name || e.from_address || e.email_from_name || e.email_from || '';
          var subj = e.subject || e.email_subject || '(без темы)';
          var date = e.created_at || e.received_at || e.date;
          var ago = date ? _mailAgo(new Date(date)) : '';
          return '<div class="dw-row" style="cursor:pointer" onclick="location.hash=\'' + pageUrl.slice(1) + '\'">' +
            '<div style="display:flex;justify-content:space-between;gap:8px">' +
              '<span class="dw-row-t1" style="' + (e.is_read ? '' : 'font-weight:700') + '">' + esc(from) + '</span>' +
              '<span style="font-size:10px;color:var(--t3);flex-shrink:0">' + esc(ago) + '</span>' +
            '</div>' +
            '<div class="dw-row-t2">' + esc(subj) + '</div>' +
          '</div>';
        }).join('');
      } else {
        listHtml = _dwEmpty('Нет писем');
      }

      el.innerHTML = listHtml + _dwLink(pageUrl, 'Открыть почту \u2192');
    } catch(e) {
      el.innerHTML = '<div class="help">\u041e\u0448\u0438\u0431\u043a\u0430 \u0437\u0430\u0433\u0440\u0443\u0437\u043a\u0438 \u043f\u043e\u0447\u0442\u044b</div>';
      console.warn('[Dashboard] Mail widget error:', e);
    }
  }

  function _mailAgo(date) {
    if (!date || isNaN(date.getTime())) return '';
    var now = new Date();
    var diff = Math.floor((now - date) / 1000);
    if (diff < 60) return '\u0441\u0435\u0439\u0447\u0430\u0441';
    if (diff < 3600) return Math.floor(diff / 60) + ' \u043c\u0438\u043d';
    if (diff < 86400) return Math.floor(diff / 3600) + ' \u0447';
    if (diff < 604800) return Math.floor(diff / 86400) + ' \u0434\u043d';
    return date.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' });
  }

  // ── Виджет Академии Асгарда ──────────────────────────────────
  async function renderAcademy(el) {
    var token = localStorage.getItem('asgard_token');
    var headers = { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' };

    try {
      var [lessonsResp, statsResp] = await Promise.all([
        fetch('/api/office-academy/lessons', { headers: headers }).then(function(r) { return r.ok ? r.json() : null; }),
        fetch('/api/office-academy/stats', { headers: headers }).then(function(r) { return r.ok ? r.json() : null; }).catch(function() { return null; })
      ]);
    } catch(e) {
      el.innerHTML = '<div style="text-align:center;padding:12px;color:var(--t3);font-size:12px">Не удалось загрузить</div>';
      return;
    }

    if (!lessonsResp) {
      el.innerHTML = '<div style="text-align:center;padding:12px;color:var(--t3);font-size:12px">Нет данных</div>';
      return;
    }

    var total = lessonsResp.total || 0;
    var passed = lessonsResp.passed || 0;
    var mandatoryPending = lessonsResp.mandatory_pending || 0;
    var rank = lessonsResp.rank || (statsResp && statsResp.rank);
    var streak = (statsResp && statsResp.streak) || 0;
    var totalXp = (statsResp && statsResp.total_xp) || lessonsResp.total_xp || 0;
    var pct = total > 0 ? Math.round(passed / total * 100) : 0;

    var rankHtml = '';
    if (rank) {
      var rc = rank.color || '#6b7280';
      rankHtml = '<span style="display:inline-flex;align-items:center;gap:4px;background:' + rc + '15;border:1px solid ' + rc + '30;border-radius:6px;padding:2px 8px;font-size:12px;font-weight:700;color:' + rc + '">' + (rank.icon || '📜') + ' ' + AsgardUI.esc(rank.name || '') + '</span>';
    }

    var badgesHtml = '';
    if (streak > 0) {
      var sc = streak >= 3 ? '#c8a84b' : 'var(--t3)';
      badgesHtml += '<span style="font-size:11px;font-weight:700;color:' + sc + ';background:rgba(200,168,75,.1);border-radius:5px;padding:1px 6px">🔥 ' + streak + '</span> ';
    }
    if (totalXp > 0) {
      badgesHtml += '<span style="font-size:11px;font-weight:700;color:#7b61ff;background:rgba(123,97,255,.1);border-radius:5px;padding:1px 6px">⚡ ' + totalXp + '</span>';
    }

    var alertHtml = '';
    if (mandatoryPending > 0) {
      var firstMandatory = (lessonsResp.lessons || []).find(function(l) { return l.is_mandatory && !l.passed; });
      alertHtml = '<div style="display:flex;align-items:center;gap:8px;background:rgba(239,68,68,.08);border:1px solid rgba(239,68,68,.18);border-radius:8px;padding:7px 10px;margin-top:8px">' +
        '<span style="font-size:14px">⚠️</span>' +
        '<div style="flex:1"><div style="font-size:11px;font-weight:700;color:#ef4444">' + mandatoryPending + ' обязательн' + (mandatoryPending === 1 ? 'ый свиток' : mandatoryPending < 5 ? 'ых свитка' : 'ых свитков') + '</div>' +
        (firstMandatory ? '<div style="font-size:10px;color:var(--t3);margin-top:1px">' + AsgardUI.esc(firstMandatory.cover_icon || '') + ' ' + AsgardUI.esc(firstMandatory.title || '') + '</div>' : '') +
        '</div></div>';
    } else if (total > 0) {
      alertHtml = '<div style="display:flex;align-items:center;gap:6px;background:rgba(34,197,94,.06);border:1px solid rgba(34,197,94,.12);border-radius:8px;padding:6px 10px;margin-top:8px">' +
        '<span style="font-size:13px">✅</span>' +
        '<span style="font-size:11px;font-weight:600;color:#22c55e">Все обязательные свитки сданы</span></div>';
    }

    var pctColor = pct >= 80 ? '#22c55e' : pct >= 40 ? '#f59e0b' : 'var(--t3)';

    el.innerHTML =
      '<div style="cursor:pointer" onclick="location.hash=\'#/office-academy\'">' +
        '<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:10px">' +
          rankHtml +
          '<div style="display:flex;gap:4px;align-items:center">' + badgesHtml + '</div>' +
        '</div>' +
        '<div style="display:flex;justify-content:space-between;margin-bottom:4px">' +
          '<span style="font-size:12px;font-weight:600;color:var(--t2)">Пройдено ' + passed + ' из ' + total + '</span>' +
          '<span style="font-size:12px;font-weight:700;color:' + pctColor + '">' + pct + '%</span>' +
        '</div>' +
        '<div style="height:5px;border-radius:3px;overflow:hidden;background:var(--bg3)">' +
          '<div style="height:100%;border-radius:3px;width:' + pct + '%;background:linear-gradient(90deg,#c8a84b,#7b61ff);transition:width .5s"></div>' +
        '</div>' +
        alertHtml +
        '<div style="margin-top:8px;text-align:center;font-size:11px;font-weight:600;color:#7b61ff">Открыть Залы Асгарда →</div>' +
      '</div>';

    // Авто-обновление виджета: каждые 60 сек + при возврате на вкладку.
    // Раньше баннер «пройти лекции» застывал — даже после прохождения теста
    // в другой вкладке он показывал старое число обязательных.
    if (!el._academyRefreshBound) {
      el._academyRefreshBound = true;
      el._academyRefreshTimer = setInterval(function() {
        if (!document.hidden && el.isConnected) renderAcademy(el);
        else if (!el.isConnected) clearInterval(el._academyRefreshTimer);
      }, 60000);
      var visHandler = function() {
        if (!document.hidden && el.isConnected) renderAcademy(el);
      };
      document.addEventListener('visibilitychange', visHandler);
      // Освободить listener когда узел уйдёт из DOM
      el._academyRefreshCleanup = function() {
        document.removeEventListener('visibilitychange', visHandler);
        if (el._academyRefreshTimer) clearInterval(el._academyRefreshTimer);
      };
    }
  }

  async function renderPmAnalysisRating(el) {
    el.innerHTML = '<div class="muted" style="padding:12px;text-align:center">Загрузка…</div>';
    if (!window.AsgardRegistryApi || !AsgardRegistryApi.loadPmDutyRatingMe) {
      el.innerHTML = '<div class="muted" style="padding:12px">API рейтинга недоступен</div>';
      return;
    }
    try {
      const res = await AsgardRegistryApi.loadPmDutyRatingMe('d30');
      const r = res.rating || {};
      if (r.empty) {
        el.innerHTML = '<div class="muted" style="padding:12px;text-align:center">Рейтинг появится после первых закрытий анализа</div>';
        return;
      }
      const rec = (r.recommendations && r.recommendations[0]) || 'Открыть расшифровку на странице дежурства';
      el.innerHTML =
        '<div style="cursor:pointer" onclick="location.hash=\'#/pm-calculations\'">' +
          '<div style="display:flex;align-items:center;gap:12px;margin-bottom:10px">' +
            '<div class="pm-duty-grade pm-duty-grade--' + AsgardUI.esc(String(r.grade || 'e').toLowerCase()) + '" style="width:36px;height:36px;font-size:16px">' +
              AsgardUI.esc(r.grade || '—') +
            '</div>' +
            '<div>' +
              '<div style="font-size:28px;font-weight:700;line-height:1">' + AsgardUI.esc(String(r.score != null ? r.score : '—')) + '</div>' +
              '<div class="muted" style="font-size:11px">рейтинг анализа · 30 дней</div>' +
            '</div>' +
          '</div>' +
          '<div style="font-size:12px;color:var(--t2);line-height:1.4">' + AsgardUI.esc(rec) + '</div>' +
          '<div style="margin-top:10px;font-size:11px;font-weight:600;color:var(--primary,#5b8def)">Подробнее →</div>' +
        '</div>';
    } catch (e) {
      el.innerHTML = '<div class="muted" style="padding:12px;text-align:center">Нет данных рейтинга</div>';
    }
  }

  async function renderPmAnalysisLeaderboard(el) {
    el.innerHTML = '<div class="muted" style="padding:12px;text-align:center">Загрузка…</div>';
    if (!window.AsgardRegistryApi || !AsgardRegistryApi.loadPmDutyLeaderboard) {
      el.innerHTML = '<div class="muted" style="padding:12px">API рейтинга недоступен</div>';
      return;
    }
    try {
      const res = await AsgardRegistryApi.loadPmDutyLeaderboard('30', 8);
      const items = res.items || [];
      if (!items.length) {
        el.innerHTML = '<div class="muted" style="padding:12px;text-align:center">Пока пусто — откройте «Просчёты РП»</div>';
        return;
      }
      el.innerHTML =
        '<div style="display:flex;flex-direction:column;gap:6px">' +
          items.map((row) =>
            '<div style="display:grid;grid-template-columns:24px 1fr 28px 36px;gap:8px;align-items:center;font-size:13px">' +
              '<span class="muted">' + AsgardUI.esc(String(row.rank || '')) + '</span>' +
              '<span style="font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + AsgardUI.esc(row.pm_name || '') + '</span>' +
              '<span class="pm-duty-grade pm-duty-grade--' + AsgardUI.esc(String(row.grade || 'e').toLowerCase()) + '" style="width:24px;height:24px;font-size:11px">' +
                AsgardUI.esc(row.grade || '') +
              '</span>' +
              '<strong style="text-align:right">' + AsgardUI.esc(String(row.score)) + '</strong>' +
            '</div>'
          ).join('') +
          '<a href="#/pm-calculations" style="margin-top:6px;font-size:11px;font-weight:600;color:var(--primary,#5b8def)">Все на странице дежурства →</a>' +
        '</div>';
    } catch (e) {
      el.innerHTML = '<div class="muted" style="padding:12px;text-align:center">Нет доступа или данных</div>';
    }
  }

  return { render, WIDGET_TYPES };
})();
