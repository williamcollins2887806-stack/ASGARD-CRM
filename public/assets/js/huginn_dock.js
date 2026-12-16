/**
 * Huginn dock — ROUND-6 Telegram-inspired craft (blocks 9–16).
 * API/SSE unchanged; Lucide via HuginnIcons.
 */
(function (global) {
  'use strict';

  const PANEL_W = 400;
  const GROUP_MS = 5 * 60 * 1000;
  const AV_PALETTE = ['#3B82F6', '#8B5CF6', '#EC4899', '#F59E0B', '#10B981', '#06B6D4', '#EF4444', '#6366F1'];
  const QUICK_EMOJI = ['👍', '❤️', '🔥', '😂', '🎉', '✅'];
  let root = null;
  let hoverTimer = null;
  let activeRecordPress = null;
  let recordGestureBound = false;
  let state = {
    collapsed: localStorage.getItem('hg_dock_collapsed') === '1',
    tab: 'huginn',
    listTab: 'all',
    mobileNav: 'chats',
    chats: [],
    chatId: null,
    messages: [],
    stories: [],
    presence: {},
    stickers: [],
    sheet: null,
    callStrip: null,
    recording: null,
    recordMode: (function () {
      try { return localStorage.getItem('hg_record_mode') === 'circle' ? 'circle' : 'voice'; } catch (_) { return 'voice'; }
    })(),
    knownMsgIds: new Set(),
    firstUnreadId: null,
    stickToBottom: true,
    searchQ: '',
    pendingFile: null,
    pins: [],
    drafts: {},
    replyTo: null,
    contactsQ: '',
    contactsSort: (function () {
      try { var s = localStorage.getItem('hg_contacts_sort'); return (s === 'online' || s === 'date') ? s : 'name'; } catch (_) { return 'name'; }
    })(),
    // V504: раздел справочника контактов — office | crew | contractor.
    contactsKind: (function () {
      try {
        var k = localStorage.getItem('hg_contacts_kind');
        return (k === 'crew' || k === 'contractor') ? k : 'office';
      } catch (_) { return 'office'; }
    })(),
    // Данные разделов из /api/contacts: { office: [], crew: [], contractor: [] }.
    contactsData: {},
    contactsExtra: {},   // ref_id → добавленные номера (после POST, без перезагрузки)
    contactsLoading: false,
    lang: (function () { try { return localStorage.getItem('hg_lang') === 'en' ? 'en' : 'ru'; } catch (_) { return 'ru'; } })(),
    selectedContactUid: null,
    contactsDirectory: null,
    /* F10 */
    folders: [],
    activeFolderId: null,
    /* list hybrid: multi-select → folder */
    listEditMode: false,
    selectedChatIds: new Set(),
    /* birthday banners (no geo) */
    birthdays: [],
    /* F11 AI editor sheet */
    aiEditor: null,
    /* §E Mimir thread */
    isMimirThread: false,
    mimirChatId: null,
    /* settings: profile detail vs FX edit */
    settingsProfileOpen: false,
    settingsEditOpen: false,
    /* F3 connecting subtitle (SSE/WS gap or forced via _capture) */
    connecting: false
  };

  // Measure the visible system navigation pill instead of assuming a fixed 56/64px clearance.
  // The nav is attached to <body> for backdrop-filter, so publish its dimensions on :root.
  let hgBottomNavSizeObserver = null;
  function syncHuginnBottomNavClearance() {
    const doc = document.documentElement;
    const nav = document.querySelector('.hg-bottom-nav');
    if (!doc || !nav) return;
    let style;
    try { style = global.getComputedStyle(nav); } catch (_) { return; }
    if (!style || style.display === 'none') {
      doc.style.removeProperty('--hg-bottom-nav-height');
      doc.style.removeProperty('--hg-bottom-nav-clearance');
      return;
    }
    const rect = nav.getBoundingClientRect();
    const height = Math.ceil(rect.height || nav.offsetHeight || parseFloat(style.height) || 0);
    // Computed 'bottom' resolves calc(14px + env(safe-area-inset-bottom)) to the
    // actual device inset on browsers which expose a resolved computed value.
    const bottomValue = parseFloat(style.bottom);
    const bottom = Number.isFinite(bottomValue) ? Math.max(0, bottomValue) : 14;
    if (height <= 0) return;
    doc.style.setProperty('--hg-bottom-nav-height', height + 'px');
    doc.style.setProperty('--hg-bottom-nav-clearance', Math.ceil(height + bottom + 8) + 'px');
  }

  function observeHuginnBottomNav() {
    const nav = document.querySelector('.hg-bottom-nav');
    if (!nav) return;
    if (hgBottomNavSizeObserver) {
      try { hgBottomNavSizeObserver.disconnect(); } catch (_) {}
      hgBottomNavSizeObserver = null;
    }
    syncHuginnBottomNavClearance();
    if (typeof global.ResizeObserver === 'function') {
      hgBottomNavSizeObserver = new global.ResizeObserver(syncHuginnBottomNavClearance);
      hgBottomNavSizeObserver.observe(nav);
    }
  }

  // Track the actual visible viewport (not a guessed keyboard height).
  // Mobile browsers/WebViews resize VisualViewport when the system keyboard opens.
  function syncHuginnViewport() {
    const vv = global.visualViewport;
    const doc = document.documentElement;
    if (!doc) return;
    const height = vv && Number.isFinite(vv.height) && vv.height > 0
      ? vv.height
      : (global.innerHeight || doc.clientHeight || 0);
    const width = vv && Number.isFinite(vv.width) && vv.width > 0
      ? vv.width
      : (global.innerWidth || doc.clientWidth || 0);
    const offsetTop = vv && Number.isFinite(vv.offsetTop) ? vv.offsetTop : 0;
    const offsetLeft = vv && Number.isFinite(vv.offsetLeft) ? vv.offsetLeft : 0;
    if (height > 0) doc.style.setProperty('--hg-visual-viewport-height', height + 'px');
    if (width > 0) doc.style.setProperty('--hg-visual-viewport-width', width + 'px');
    doc.style.setProperty('--hg-visual-viewport-top', Math.max(0, offsetTop) + 'px');
    doc.style.setProperty('--hg-visual-viewport-left', Math.max(0, offsetLeft) + 'px');
    syncHuginnBottomNavClearance();
  }

  function bindHuginnViewport() {
    if (global._hgViewportGeometryBound) return;
    global._hgViewportGeometryBound = true;
    syncHuginnViewport();
    global.addEventListener('resize', syncHuginnViewport, { passive: true });
    global.addEventListener('orientationchange', syncHuginnViewport, { passive: true });
    if (global.visualViewport) {
      global.visualViewport.addEventListener('resize', syncHuginnViewport, { passive: true });
      global.visualViewport.addEventListener('scroll', syncHuginnViewport, { passive: true });
    }
  }

  bindHuginnViewport();

  let hgComposerSizeObserver = null;
  function clearHgComposerSizeObserver() {
    if (!hgComposerSizeObserver) return;
    try { hgComposerSizeObserver.disconnect(); } catch (_) {}
    hgComposerSizeObserver = null;
  }

  function observeHgComposerSize(panel) {
    clearHgComposerSizeObserver();
    const thread = panel && panel.querySelector('.hg-thread');
    const composer = thread && thread.querySelector('.hg-composer');
    if (!thread || !composer) return;

    const updateClearance = () => {
      if (!thread.isConnected || !composer.isConnected) return;
      const height = Math.ceil(composer.getBoundingClientRect().height);
      if (height <= 0) return;
      const value = height + 'px';
      if (thread.style.getPropertyValue('--hg-composer-height') !== value) {
        thread.style.setProperty('--hg-composer-height', value);
      }
    };
    updateClearance();
    if (typeof global.ResizeObserver === 'function') {
      hgComposerSizeObserver = new global.ResizeObserver(updateClearance);
      hgComposerSizeObserver.observe(composer);
    }
  }

  function draftKey(cid) { return 'hg_draft_' + cid; }
  function loadDraft(cid) {
    try { return localStorage.getItem(draftKey(cid)) || ''; } catch (_) { return ''; }
  }
  function saveDraft(cid, text) {
    try {
      if (text) localStorage.setItem(draftKey(cid), text);
      else localStorage.removeItem(draftKey(cid));
    } catch (_) {}
  }

  /** Lazy Lucide pack — resolve at use-time so defer-order is safe */
  const ICO = new Proxy({}, {
    get(_t, name) {
      const pack = (global.HuginnIcons && global.HuginnIcons.ICO) || {};
      return pack[name] || '';
    }
  });

  function humanizeDisplayText(raw, m) {
    const original = String(raw == null ? '' : raw).trim();
    let text = original;
    const type = (m && m.message_type) || 'text';
    const hasTech = (s) => /\b(seed|live|dbg|catchup|probe|matrix|round\s*5|round5|e2e)([-_][\w.-]*)?\b/i.test(String(s || ''));
    const stripTech = (s) => String(s || '')
      .replace(/\b(seed|live|dbg|catchup|probe|matrix|round\s*5|round5|e2e)([-_][\w.-]*)?\b/gi, '')
      .replace(/[-_]{2,}/g, ' ')
      .replace(/\s*[—–-]\s*$/g, '')
      .replace(/^\s*[—–-]\s*/g, '')
      .replace(/\s{2,}/g, ' ')
      .trim();
    const byType = () => {
      if (type === 'image') return 'Фото';
      if (type === 'video') return 'Видео';
      if (type === 'voice') return 'Голосовое сообщение';
      if (type === 'circle') return 'Видеосообщение';
      if (type === 'sticker') return 'Стикер';
      if (type === 'file' || type === 'document') return 'Файл';
      return 'Сообщение';
    };

    if (m && m.is_system) {
      const cleaned = stripTech(text);
      if (/звонок|call/i.test(cleaned || text)) return cleaned || 'Звонок';
      return cleaned || 'Системное сообщение';
    }
    if (type === 'call_event') return stripTech(text) || 'Звонок';
    if (/^matrix[-_]edited([-_]|$)/i.test(original)) return 'Сообщение отредактировано';
    if (hasTech(original) || /ROUND\s*5|E2E/i.test(original)) {
      const cleaned = stripTech(text);
      // seed residue like "B 0 — ответ коллеги" / "A — must not show" → generic label
      if (!cleaned || hasTech(cleaned) || /must not show/i.test(cleaned)) return byType();
      if (/^(A|B)\s*\d*\s*[—\-:]/i.test(cleaned)) return byType();
      if (/\d+\s*[—\-]\s*(ответ|проверка)/i.test(cleaned)) return byType();
      if (cleaned.length < 16 && /\d/.test(cleaned)) return byType();
      return cleaned;
    }
    text = stripTech(text);
    return text || original || byType();
  }

  function humanizeChatName(name) {
    return String(name || 'Чат')
      .replace(/\b(E2E|ROUND\s*5|ROUND5|BP-Test|seed|matrix|PerShot)\b/gi, '')
      .replace(/[-_]{2,}/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim() || 'Чат';
  }

  /** Display title for list/thread — direct chats show peer, not legacy «Me — Peer». */
  function displayChatName(chat) {
    if (!chat) return 'Чат';
    if (chat.is_mimir || chat.type === 'mimir') return humanizeChatName(chat.name || 'Мимир');
    if (!isGroupChat(chat)) {
      if (chat.direct_user_name) return humanizeChatName(chat.direct_user_name);
      const raw = String(chat.name || chat.title || '');
      if (raw.includes(' — ')) {
        const tail = raw.split(' — ').pop().trim();
        if (tail) return humanizeChatName(tail);
      }
      return humanizeChatName(raw || 'Чат');
    }
    return humanizeChatName(chat.name || chat.title || 'Чат');
  }

  function peerFirstName(chat) {
    const nm = displayChatName(chat);
    return String(nm || 'Собеседник').split(/\s+/)[0] || 'Собеседник';
  }

  function isJunkChatName(name) {
    const n = String(name || '');
    return /^PerShot\b/i.test(n)
      || /\b(E2E|ROUND5|BP-Test|seed|matrix)\b/i.test(n)
      || /^matrix[-_]/i.test(n)
      || /^cap-|^probe-|dbg[-_]/i.test(n);
  }

  function avatarColor(name) {
    const s = String(name || '?');
    let h = 0;
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
    return AV_PALETTE[h % AV_PALETTE.length];
  }

  /** ТЗ §1.2: дефолтный аватар — мягкий ГРАДИЕНТ (не плоская заливка). */
  function avatarGradient(name) {
    const s = String(name || '?');
    let h = 0;
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
    const a = AV_PALETTE[h % AV_PALETTE.length];
    const b = AV_PALETTE[(h + 3) % AV_PALETTE.length];
    return `linear-gradient(140deg, ${a} 0%, ${b} 100%)`;
  }

  function reactionCount(v) {
    if (Array.isArray(v)) return v.length;
    if (v && typeof v === 'object') return Object.keys(v).length;
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  }

  function reactionHasMe(v, uid) {
    if (!Array.isArray(v)) return false;
    return v.some((x) => Number(x) === Number(uid));
  }

  const token = () => localStorage.getItem('asgard_token') || '';
  // Standalone /h/ PWA manages its own screen stack (and only it): the system
  // Back button should close a thread, not the whole app.
  const WANTS_HISTORY = (typeof location !== 'undefined')
    && /^\/h\//.test(location.pathname);
  const myId = () => {
    try {
      const u = JSON.parse(localStorage.getItem('asgard_user') || '{}');
      return u.id || u.user_id || null;
    } catch (_) { return null; }
  };

  /** Роль текущего пользователя — нужна для права удаления контакта. */
  const myRole = () => {
    try {
      const u = (global.AsgardAuth && AsgardAuth.user) || JSON.parse(localStorage.getItem('asgard_user') || '{}');
      return String((u && u.role) || '');
    } catch (_) { return ''; }
  };
  // Удалять контакт может только офис-менеджер, админ и директора (V504).
  const CONTACT_DELETE_ROLES = ['OFFICE_MANAGER', 'ADMIN', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV'];
  const canDeleteContacts = () => CONTACT_DELETE_ROLES.indexOf(myRole()) >= 0;

  async function api(path, opts = {}) {
    const res = await fetch(path, {
      ...opts,
      headers: {
        Authorization: 'Bearer ' + token(),
        ...(opts.body && !(opts.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
        ...(opts.headers || {})
      },
      body: opts.body && !(opts.body instanceof FormData) && typeof opts.body === 'object'
        ? JSON.stringify(opts.body)
        : opts.body
    });
    let data = {};
    try { data = await res.json(); } catch (_) {}
    if (!res.ok) {
      const err = new Error((data && data.error) || ('HTTP ' + res.status));
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }

  function initials(name) {
    return String(name || '?').trim().split(/\s+/).map((p) => p[0]).slice(0, 2).join('').toUpperCase() || '?';
  }

  /**
   * Avatar style: if a picture URL is given, use it centered with a transparent
   * background (background-position:center is REQUIRED — otherwise the image is
   * anchored top-left and looks off-center). Otherwise a deterministic colour.
   */
  function avatarStyle(url, name) {
    const u = url ? String(url).trim() : '';
    if (u) {
      return `background-color:transparent;background-image:url('${esc(u)}');background-size:cover;background-position:center;background-repeat:no-repeat`;
    }
    return `background:${avatarGradient(name)}`;
  }

  /** Inner text for an avatar: '' when a picture is shown, initials otherwise. */
  function avatarInner(url, name) {
    return url ? '' : esc(initials(name));
  }

  function formatBytes(n) {
    const v = Number(n) || 0;
    if (v < 1024) return v + ' B';
    if (v < 1024 * 1024) return (v / 1024).toFixed(1) + ' KB';
    return (v / (1024 * 1024)).toFixed(1) + ' MB';
  }

  function showToast(text) {
    if (!root) return;
    root.querySelectorAll('.hg-toast').forEach((el) => el.remove());
    const t = document.createElement('div');
    t.className = 'hg-toast';
    t.textContent = text;
    const host = root.querySelector('.hg-thread') || root;
    host.appendChild(t);
    setTimeout(() => t.remove(), 2200);
  }

  function ensureDom() {
    if (root && document.body && document.body.contains(root)) return root;
    // If navigation removed the dock, don't leave a pending long-press or
    // document-level pointer handlers attached to its old chat rows.
    if (root) cleanupChatRowGestures(root);
    if (root && root.parentNode) {
      try { root.parentNode.removeChild(root); } catch (_) {}
    }
    // Drop any orphan docks from prior script reloads (before creating new)
    document.querySelectorAll('#huginnDock, .hg-chrome').forEach((el) => {
      try { el.remove(); } catch (_) {}
    });
    root = document.createElement('div');
    root.className = 'hg-chrome' + (state.collapsed ? ' is-collapsed' : '');
    root.id = 'huginnDock';
    root.innerHTML = `
      <section class="hg-panel" id="hgPanel"></section>
      <div class="hg-sheets-host" id="hgSheetsHost"></div>
      <aside class="hg-rail" aria-label="Huginn rail">
        <button type="button" class="hg-rail-btn" data-hg-tab="mimir" title="Мимир">
          ${ICO.sparkles || ICO.ai}
          <span>Мимир</span>
        </button>
        <button type="button" class="hg-rail-btn" data-hg-tab="huginn" title="Хугинн">
          ${ICO.chats || ICO.empty}
          <span>Хугинн</span>
          <span class="hg-rail-badge" data-rail-badge="huginn" hidden>0</span>
        </button>
        <button type="button" class="hg-rail-btn" data-hg-tab="contacts" title="Контакты">
          ${ICO.contacts || ICO.user || ICO.empty}
          <span>Контакты</span>
        </button>
        <button type="button" class="hg-rail-btn" data-hg-tab="phone" title="Звонки">
          ${ICO.phone || ICO.calls}
          <span>Звонки</span>
          <span class="hg-rail-dot" aria-hidden="true"></span>
          <span class="hg-rail-badge" data-rail-badge="phone" hidden>0</span>
        </button>
      </aside>
      <nav class="hg-bottom-nav hg-glass" data-role="nav" aria-label="Huginn mobile">
        <button type="button" data-mnav="chats" class="is-active" aria-label="Чаты">
          <span class="hg-nav-ico">${ICO.chats}<span class="hg-nav-badge" data-nav-badge hidden>0</span></span>
          <span class="hg-nav-label">Чаты</span>
        </button>
        <button type="button" data-mnav="contacts" aria-label="Контакты">
          <span class="hg-nav-ico">${ICO.contacts || ICO.user || ICO.empty}</span>
          <span class="hg-nav-label">Контакты</span>
        </button>
        <button type="button" data-mnav="calls" aria-label="Звонки">
          <span class="hg-nav-ico">${ICO.phone || ICO.calls}</span>
          <span class="hg-nav-label">Звонки</span>
        </button>
        <button type="button" data-mnav="settings" aria-label="Настройки">
          <span class="hg-nav-ico">${ICO.settings}<span class="hg-nav-dot" data-nav-dot aria-hidden="true" hidden>!</span></span>
          <span class="hg-nav-label">Настройки</span>
        </button>
      </nav>
      <button type="button" class="hg-nav-search hg-glass" data-role="fab" id="hgNavSearch" aria-label="Поиск">${ICO.search || ''}</button>
    `;
    document.body.appendChild(root);
    // Float nav/FAB on body so backdrop-filter samples list (not flattened inside chrome stack)
    const bottomNavEl = root.querySelector('.hg-bottom-nav');
    const navSearch = root.querySelector('#hgNavSearch');
    if (bottomNavEl) document.body.appendChild(bottomNavEl);
    if (navSearch) document.body.appendChild(navSearch);
    observeHuginnBottomNav();
    syncHuginnViewport();
    bindComposerChrome();
    syncNavIconStrokes();
    if (navSearch) {
      navSearch.onclick = () => {
        state.chatId = null;
        state.tab = 'huginn';
        state.mobileNav = 'chats';
        renderPanel();
        setTimeout(() => {
          const s = root.querySelector('#hgSearch');
          if (s) s.focus();
        }, 0);
      };
    }
    if (!state.collapsed) {
      root.classList.add('is-offscreen');
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          if (!root) return;
          root.classList.remove('is-offscreen');
          notifyLayout();
        });
      });
    }
    root.querySelectorAll('.hg-rail-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tab = btn.getAttribute('data-hg-tab');
        if (!tab) return;
        // Toggle: same active tab while open → collapse (D-260)
        if (!state.collapsed && state.tab === tab) {
          setCollapsed(true);
          return;
        }
        // Leaving mimir tab: clear mimir-thread lock so chatId doesn't bleed into huginn list
        if (tab !== 'mimir' && state.isMimirThread) {
          state.isMimirThread = false;
          if (state.chatId === state.mimirChatId) state.chatId = null;
        }
        state.tab = tab;
        setCollapsed(false);
        syncRailActive();
        renderPanel();
        syncRailBadge();
      });
    });
    applyPhoneRail();
    document.querySelectorAll('.hg-bottom-nav [data-mnav]').forEach((btn) => {
      btn.addEventListener('click', () => {
        haptic('light');
        state.mobileNav = btn.getAttribute('data-mnav');
        document.querySelectorAll('.hg-bottom-nav [data-mnav]').forEach((b) => b.classList.toggle('is-active', b === btn));
        syncNavIconStrokes();
        if (state.mobileNav === 'chats') {
          state.tab = 'huginn';
          state.chatId = null;
          setCollapsed(false);
          renderPanel();
        } else if (state.mobileNav === 'calls') {
          state.tab = 'calls';
          state.chatId = null;
          setCollapsed(false);
          renderPanel();
          haptic('tab');
        } else if (state.mobileNav === 'contacts') {
          state.tab = 'contacts';
          state.chatId = null;
          loadContactsDirectory().then(() => { setCollapsed(false); renderPanel(); });
          haptic('tab');
        } else if (state.mobileNav === 'settings') {
          state.tab = 'settings';
          state.chatId = null;
          setCollapsed(false);
          renderPanel();
          haptic('tab');
        }
      });
    });
    if (!root._hgKeys) {
      root._hgKeys = true;
      document.addEventListener('keydown', onGlobalKey);
    }
    syncBodyPad();
    notifyLayout();
    return root;
  }

  /** PBX-телефония живёт в phone_ui.js; док только хранит состояние кнопки рейла. */
  const phoneRail = { visible: false, status: 'offline', badge: 0 };

  function applyPhoneRail() {
    if (!root) return;
    const btn = root.querySelector('.hg-rail-btn[data-hg-tab="phone"]');
    if (!btn) return;
    // Единая вкладка «Звонки»: кнопка видна всегда. Точка — наличие телефонии/линии.
    if (btn.hidden) btn.hidden = false;
    const st = phoneRail.status || 'offline';
    if (btn.getAttribute('data-phone-status') !== st) btn.setAttribute('data-phone-status', st);
    const badge = btn.querySelector('[data-rail-badge="phone"]');
    if (badge) {
      const n = Number(phoneRail.badge) || 0;
      if (badge.hidden !== (n === 0)) badge.hidden = n === 0;
      const txt = n > 99 ? '99+' : String(n);
      if (n > 0 && badge.textContent !== txt) badge.textContent = txt;
    }
  }

  function setPhoneRail(opts) {
    Object.assign(phoneRail, opts || {});
    applyPhoneRail();
  }

  function isRailVisible() {
    const rail = root && root.querySelector('.hg-rail');
    return !!rail && getComputedStyle(rail).display !== 'none';
  }

  function isUsable() {
    return !!(root && document.body && document.body.contains(root)
      && !root.classList.contains('is-offscreen') && isRailVisible());
  }

  function syncRailActive() {
    if (!root) return;
    // Вкладка «Звонки» может быть выбрана как 'calls' (мобильный) — это та же кнопка рейла.
    const activeTab = state.tab === 'calls' ? 'phone' : state.tab;
    root.querySelectorAll('.hg-rail-btn').forEach((b) => {
      b.classList.toggle('is-active', b.getAttribute('data-hg-tab') === activeTab);
    });
  }

  function openTab(tab) {
    if (!root) return;
    state.tab = tab;
    setCollapsed(false);
    syncRailActive();
    renderPanel();
    notifyLayout();
  }

  function notifyLayout() {
    try {
      document.dispatchEvent(new CustomEvent('huginn-dock', {
        detail: { type: 'layout', tab: state.tab, collapsed: state.collapsed }
      }));
    } catch (_) {}
  }

  function syncBodyPad() {
    document.body.classList.toggle('hg-dock-open', !state.collapsed);
    document.body.classList.toggle('hg-dock-collapsed', state.collapsed);
  }

  /**
   * A10: красный «!» на «Настройках» — только при реальном событии:
   *  (а) у пользователя не указан телефон; (б) есть непройденный обязательный урок.
   *  Если оба закрыты — индикатор скрыт. Больше ничего не зажигает «!».
   */
  async function refreshSettingsDot() {
    if (!root) return;
    const dot = root.querySelector('[data-nav-dot]');
    if (!dot) return;
    let needPhone = false;
    let needLesson = false;
    try {
      const me = window.AsgardAuth && AsgardAuth.user ? AsgardAuth.user : JSON.parse(localStorage.getItem('asgard_user') || '{}');
      needPhone = !(me && me.phone && String(me.phone).replace(/\D/g, '').length >= 10);
    } catch (_) {}
    try {
      const r = await api('/api/office-academy/reminder');
      needLesson = !!(r && r.show && Number(r.mandatory_pending) > 0);
    } catch (_) {}
    const show = needPhone || needLesson;
    dot.hidden = !show;
    state._settingsDot = show;
  }

  function syncRailBadge() {
    if (!root) return;
    const n = state.chats.reduce((s, c) => s + (Number(c.unread_count) || 0), 0);
    const label = n > 99 ? '99+' : String(n);
    document.querySelectorAll('#huginnDock [data-rail-badge="huginn"], .hg-bottom-nav [data-nav-badge]').forEach((el) => {
      el.toggleAttribute('hidden', n === 0);
      if (n > 0) el.textContent = label;
    });
  }

  /** P9.3: SVG presentation attr must match CSS (1.9 inactive / 2.25 active). */
  function syncNavIconStrokes() {
    if (!root) return;
    document.querySelectorAll('.hg-bottom-nav button').forEach((btn) => {
      const sw = btn.classList.contains('is-active') ? '2.25' : '1.9';
      btn.querySelectorAll('.hg-nav-ico > svg, .hg-nav-ico svg').forEach((svg) => {
        if (svg.closest('.hg-nav-badge')) return;
        svg.setAttribute('stroke-width', sw);
        svg.style.strokeWidth = sw;
      });
    });
  }

  /** P4.5 — tails используют асимметричный border-radius (DS §5.5 r17/tail7). */

  function syncFloatNavBodyClasses() {
    if (!root) return;
    document.body.classList.toggle('hg-thread-open', root.classList.contains('is-thread'));
    document.body.classList.toggle('hg-composer-focus', root.classList.contains('is-composer-focus'));
    document.body.classList.toggle('hg-recording', root.classList.contains('is-recording'));
  }

  /** Hide nav while focus is inside composer (or open emoji/attach), or while recording. */
  function bindComposerChrome() {
    if (!root || root._hgComposerChromeBound) return;
    root._hgComposerChromeBound = true;
    root.addEventListener('focusin', (e) => {
      const composer = root.querySelector('.hg-composer');
      if (!composer) return;
      if (composer.contains(e.target) || e.target.closest('.hg-sheet-stickers, .hg-attach-menu')) {
        root.classList.add('is-composer-focus');
        syncFloatNavBodyClasses();
        if (e.target && e.target.id === 'hgInput' && typeof e.target.scrollIntoView === 'function') {
          try { e.target.scrollIntoView({ block: 'nearest' }); } catch (_) {}
        }
      }
    });
    root.addEventListener('focusout', (e) => {
      const composer = root.querySelector('.hg-composer');
      if (!composer) return;
      const rt = e.relatedTarget;
      const stickers = root.querySelector('.hg-sheet-stickers');
      const attachMenu = root.querySelector('.hg-attach-menu');
      if (composer.contains(rt) || stickers?.contains(rt) || attachMenu?.contains(rt)) return;
      // defer — click on attach/smile may briefly lose focus before relatedTarget settles
      requestAnimationFrame(() => {
        if (!root) return;
        const ae = document.activeElement;
        const st = root.querySelector('.hg-sheet-stickers');
        const am = root.querySelector('.hg-attach-menu');
        const c = root.querySelector('.hg-composer');
        if (c?.contains(ae) || st?.contains(ae) || am?.contains(ae) || st || am) return;
        if (!root.classList.contains('is-recording')) {
          root.classList.remove('is-composer-focus');
          syncFloatNavBodyClasses();
        }
      });
    });
    document.addEventListener('pointerdown', (e) => {
      if (!root) return;
      const t = e.target;
      const stickers = root.querySelector('.hg-sheet-stickers');
      const attachMenu = root.querySelector('.hg-attach-menu');
      const composer = root.querySelector('.hg-composer');
      if (stickers && !stickers.contains(t) && !(composer && composer.contains(t))) {
        stickers.remove();
        const smile = root.querySelector('#hgStickers');
        if (smile) smile.classList.remove('is-open');
      }
      if (attachMenu && !attachMenu.contains(t) && !(composer && composer.contains(t) && t.closest('#hgAttach'))) {
        if (!t.closest('#hgAttach')) attachMenu.remove();
      }
      if (t.closest && t.closest('.hg-bubble, .hg-msgs')) {
        if (stickers) {
          stickers.remove();
          const smile = root.querySelector('#hgStickers');
          if (smile) smile.classList.remove('is-open');
        }
        if (attachMenu) attachMenu.remove();
      }
    }, true);
  }

  function setRecordingChrome(on) {
    if (!root) return;
    root.classList.toggle('is-recording', !!on);
    if (on) root.classList.add('is-composer-focus');
    syncFloatNavBodyClasses();
  }

  function setCollapsed(v) {
    state.collapsed = !!v;
    localStorage.setItem('hg_dock_collapsed', state.collapsed ? '1' : '0');
    if (root) root.classList.toggle('is-collapsed', state.collapsed);
    syncBodyPad();
    notifyLayout();
  }

  function onGlobalKey(e) {
    if (!root || state.collapsed) {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k' && !state.collapsed) {
        /* fallthrough when open */
      }
    }
    if (e.key === 'Escape') {
      if (document.querySelector('.hg-lightbox')) {
        document.querySelectorAll('.hg-lightbox').forEach((el) => el.remove());
        e.preventDefault();
        return;
      }
      if (root.querySelector('.hg-float, .hg-sheet, .hg-attach-menu')) {
        clearFloats();
        const smile = root.querySelector('#hgStickers');
        if (smile) smile.classList.remove('is-open');
        e.preventDefault();
      }
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      const search = root.querySelector('#hgSearch');
      if (search) {
        e.preventDefault();
        setCollapsed(false);
        state.chatId = null;
        renderPanel();
        setTimeout(() => {
          const s = root.querySelector('#hgSearch');
          if (s) s.focus();
        }, 0);
      }
    }
  }

  async function loadFolders() {
    try {
      const data = await api('/api/chat-groups/folders');
      const rawFolders = data.folders || [];
      const seenFolder = new Set();
      state.folders = rawFolders.filter((f) => {
        const key = String(f.name || '').trim().toLowerCase();
        if (!key || seenFolder.has(key)) return false;
        seenFolder.add(key);
        return true;
      });
      if (state.activeFolderId == null && data.active_folder_id != null && !state._folderClearedForCompose) {
        // Папки убраны из UI (решение 12.10) — активную папку не восстанавливаем,
        // иначе список чатов окажется отфильтрованным и «пустым».
        state.activeFolderId = null;
      }
      state._folderClearedForCompose = false;
    } catch (_) {
      state.folders = state.folders || [];
    }
  }

  async function loadChats() {
    let q = '/api/chat-groups?archived=false';
    if (state.activeFolderId) q += '&folder_id=' + encodeURIComponent(state.activeFolderId);
    try {
      const data = await api(q);
      state.chats = (data.chats || data.items || [])
        .filter((c) => !isJunkChatName(c && c.name))
        .filter((c) => !c._seed && Number(c.id) > 0);
      state.chatsError = null;
    } catch (e) {
      // Never let a list failure kill mount() (was the «пустой экран» cause):
      // keep whatever we had and surface an honest reason in the UI.
      state.chats = state.chats || [];
      state.chatsError = (e && e.status) === 401 ? 'auth' : 'load';
      if ((e && e.status) === 401) state.unauthorized = true;
    }
    return state.chats;
  }

  /**
   * Host for sheets (compose / invite / story / profile / call). Шиты живут в
   * ОТДЕЛЬНОМ слое .hg-sheets-host, а НЕ внутри #hgPanel: renderPanel() перезаписывает
   * panel.innerHTML (входящее SSE-сообщение, presence, loadStories) и раньше стирал
   * открытый шит прямо под руками. Слой создаётся один раз и не трогается рендером.
   */
  function sheetHost() {
    if (!root) return null;
    let host = root.querySelector('.hg-sheets-host');
    if (!host) {
      host = document.createElement('div');
      host.className = 'hg-sheets-host';
      root.appendChild(host);
    }
    return host;
  }

  /** After create/direct: refresh list (reset folder if needed) and open thread. */
  async function ensureChatOpened(chat, extras) {
    if (!chat || !chat.id) return;
    const cid = Number(chat.id);
    const merged = { ...chat, ...(extras || {}) };
    const nm = displayChatName(merged);
    state.tab = 'huginn';
    state.mobileNav = 'chats';
    // New chat may be outside active folder — show under «Все» and persist
    if (state.activeFolderId != null) {
      state.activeFolderId = null;
      state._folderClearedForCompose = true;
      try {
        await api('/api/chat-groups/folders/active', {
          method: 'PUT',
          body: { folder_id: null }
        });
      } catch (_) {}
    }
    try {
      await loadChats();
    } catch (_) {}
    if (!state.chats.some((c) => Number(c.id) === cid)) {
      state.chats.unshift({
        id: cid,
        name: nm,
        title: nm,
        direct_user_name: merged.direct_user_name || (!isGroupChat(merged) ? nm : null),
        direct_user_id: merged.direct_user_id || merged.peer_user_id || null,
        is_group: !!merged.is_group,
        type: merged.type || (merged.is_group ? 'group' : 'direct'),
        unread_count: 0,
        member_count: merged.member_count || (merged.is_group ? 2 : 2)
      });
    } else {
      const row = state.chats.find((c) => Number(c.id) === cid);
      if (row && !isGroupChat(merged)) {
        if (merged.direct_user_name) row.direct_user_name = merged.direct_user_name;
        if (merged.direct_user_id || merged.peer_user_id) {
          row.direct_user_id = merged.direct_user_id || merged.peer_user_id;
        }
        row.name = nm;
      }
    }
    await openChat(cid);
  }

  const HUGINN_PICKER_SKIP_ROLES = new Set([
    'FIELD_WORKER', 'GUEST', 'huginn_guest', 'HUGINN_GUEST'
  ]);

  function isWritableComposeUser(u) {
    if (!u) return false;
    if (u.is_active === false || u.is_active === 'false') return false;
    const role = String(u.role || '');
    if (HUGINN_PICKER_SKIP_ROLES.has(role)) return false;
    return true;
  }

  function composeUserStatus(u) {
    if (u.last_seen_at || u.last_login_at) {
      return 'был(а) ' + formatSeen(u.last_seen_at || u.last_login_at);
    }
    return 'нет в Хугинне';
  }

  /* F11 AI affordance thresholds. Telegram-like: the «Ai» control shows once
     the draft is worth rewriting — a few words OR a multi-line draft, not only
     after four literal line breaks (visual wrapping never produced \n before). */
  const AI_MIN_WORDS = 4;
  const AI_MIN_LINES = 3;

  function countComposerLines(text) {
    const t = String(text || '');
    if (!t.trim()) return 0;
    return t.split(/\r?\n/).length;
  }

  function countComposerWords(text) {
    const t = String(text || '').trim();
    if (!t) return 0;
    return t.split(/\s+/).filter(Boolean).length;
  }

  /* Eligible = a few words or a multi-line draft (idle stays hidden). */
  function aiEligible(text) {
    const t = String(text || '');
    if (!t.trim()) return false;
    return countComposerWords(t) >= AI_MIN_WORDS || countComposerLines(t) >= AI_MIN_LINES;
  }

  function syncAiComposerBtn() {
    const btn = root && root.querySelector('#hgAiEditorBtn');
    const input = root && root.querySelector('#hgInput');
    if (!btn || !input) return;
    btn.hidden = !aiEligible(input.value);
  }

  async function loadStories() {
    try {
      const data = await api('/api/chat-groups/stories/feed');
      state.stories = data.stories || [];
    } catch (_) { state.stories = []; }
  }

  function bdayBannersEnabled() {
    try { return localStorage.getItem('hg_bday_banners') !== '0'; } catch (_) { return true; }
  }

  function bdayDismissedSet() {
    try {
      return new Set(JSON.parse(localStorage.getItem('hg_bday_dismissed') || '[]').map(Number));
    } catch (_) { return new Set(); }
  }

  function dismissBirthday(id) {
    const set = bdayDismissedSet();
    set.add(Number(id));
    try { localStorage.setItem('hg_bday_dismissed', JSON.stringify([...set])); } catch (_) {}
  }

  async function loadBirthdays() {
    if (!bdayBannersEnabled()) {
      state.birthdays = [];
      return;
    }
    try {
      const data = await api('/api/birthdays?days=7');
      const dismissed = bdayDismissedSet();
      state.birthdays = (data.items || []).filter((it) =>
        (it.is_today || Number(it.days_until) <= 3) && !dismissed.has(Number(it.id))
      ).slice(0, 5);
    } catch (_) { state.birthdays = []; }
  }

  async function openChat(id) {
    const cid = Number(id);
    const existing = state.chats.find((c) => Number(c.id) === cid);
    if (!cid || cid < 0 || (existing && existing._seed)) {
      showToast('Чат недоступен');
      return;
    }
    // Push a History entry so the system Back button returns to the list (PWA).
    if (WANTS_HISTORY && !state._threadPushed) {
      state._threadPushed = true;
      try { history.pushState({ hg: 'thread', id: cid }, '', location.pathname + location.search); } catch (_) {}
    }
    state.chatId = cid;
    state.knownMsgIds = new Set();
    state.stickToBottom = true;
    state.pins = [];
    state.replyTo = null;
    // Detect mimir chat (is_mimir flag or type=mimir)
    const existingForTab = state.chats.find((c) => Number(c.id) === cid);
    state.isMimirThread = !!(existingForTab && (existingForTab.is_mimir || existingForTab.type === 'mimir'));
    state.tab = state.isMimirThread ? 'mimir' : 'huginn';
    const data = await api('/api/chat-groups/' + id + '/messages');
    state.messages = data.messages || data.items || [];
    state.messages.forEach((m) => state.knownMsgIds.add(Number(m.id)));
    try {
      const pins = await api('/api/chat-groups/' + id + '/pins');
      state.pins = pins.pins || [];
    } catch (_) { state.pins = []; }
    const chat = state.chats.find((c) => Number(c.id) === Number(id));
    const unread = chat ? Number(chat.unread_count) || 0 : 0;
    if (unread > 0 && state.messages.length) {
      const idx = Math.max(0, state.messages.length - unread);
      state.firstUnreadId = state.messages[idx] && state.messages[idx].id;
    } else {
      state.firstUnreadId = null;
    }
    if (chat) chat.unread_count = 0;
    renderPanel();
    const last = state.messages[state.messages.length - 1];
    if (last) {
      api('/api/chat-groups/' + id + '/read', { method: 'POST', body: { last_message_id: last.id } }).catch(() => {});
    }
    refreshPeerPresence();
    scrollMsgs(true);
  }

  /** Returns true when the current open chat is the Mimir AI thread. */
  function isMimirMode() {
    if (state.isMimirThread) return true;
    const chat = state.chats.find((c) => Number(c.id) === Number(state.chatId));
    return !!(chat && (chat.is_mimir || chat.type === 'mimir'));
  }

  /**
   * Resolves the Mimir chat (creates if missing), loads messages,
   * then re-renders the panel in mimir-thread mode.
   */
  async function openMimirThread() {
    const data = await api('/api/chat-groups/mimir');
    const id = Number(data.chat_id || (data.chat && data.chat.id) || 0);
    if (!id) throw new Error(data.error || 'Мимир-чат не найден');
    state.mimirChatId = id;
    state.isMimirThread = true;
    state.tab = 'mimir';
    state.knownMsgIds = new Set();
    state.stickToBottom = true;
    state.pins = [];
    state.replyTo = null;
    state.chatId = id;
    if (!state.chats.some((c) => Number(c.id) === id)) {
      state.chats.unshift({ id, name: 'Мимир', is_mimir: true, type: 'mimir', member_count: 1, unread_count: 0 });
    } else {
      const c = state.chats.find((x) => Number(x.id) === id);
      if (c) { c.is_mimir = true; c.name = c.name || 'Мимир'; }
    }
    const msgs = await api('/api/chat-groups/' + id + '/messages');
    state.messages = msgs.messages || msgs.items || [];
    state.messages.forEach((m) => state.knownMsgIds.add(Number(m.id)));
    try {
      const pins = await api('/api/chat-groups/' + id + '/pins');
      state.pins = pins.pins || [];
    } catch (_) { state.pins = []; }
    renderPanel();
    scrollMsgs(true);
  }

  async function refreshOpenChat() {
    if (!state.chatId) return;
    const data = await api('/api/chat-groups/' + state.chatId + '/messages');
    const list = data.messages || data.items || [];
    let added = 0;
    for (const m of list) {
      const mid = Number(m.id);
      if (!state.knownMsgIds.has(mid)) {
        state.knownMsgIds.add(mid);
        state.messages.push(m);
        added += 1;
      }
    }
    if (added) {
      renderMessagesIntoBox();
      if (state.stickToBottom) scrollMsgs(true);
      else updateScrollFab();
    }
  }

  function isGroupChat(chat) {
    if (!chat) return false;
    if (chat.is_group || chat.isGroup) return true;
    const name = String(chat.name || chat.title || '');
    /* Company office chat is always a group in TG REF / prod UX (clone may label type=direct mc=2). */
    if (/офис\s*асгард/i.test(name)) return true;
    const n = Number(chat.member_count || chat.members_count || 0)
      || (Array.isArray(chat.members) ? chat.members.length : 0);
    /* Member count wins over mislabeled type=direct (prod/clone drift: mc=19 + type=direct) */
    if (n > 2) return true;
    const t = String(chat.type || chat.chat_type || chat.kind || '').toLowerCase();
    if (t === 'direct' || t === 'dm' || t === 'private') return false;
    if (t === 'group' || t === 'supergroup' || t === 'channel') return true;
    if (!t && n === 0) {
      if (/бригада|группа|канал/i.test(name)) return true;
    }
    return false;
  }

  function setConnecting(on) {
    state.connecting = !!on;
    const el = root && root.querySelector('[data-hg-presence]');
    if (!el) return;
    if (state.connecting) {
      el.classList.remove('is-online');
      el.classList.add('is-connecting');
      el.textContent = 'соединение…';
      return;
    }
    el.classList.remove('is-connecting');
    refreshPeerPresence();
  }

  async function refreshPeerPresence() {
    const chat = state.chats.find((c) => Number(c.id) === Number(state.chatId));
    const el = root && root.querySelector('[data-hg-presence]');
    if (!chat || !el) return;
    if (state.connecting) {
      el.classList.remove('is-online');
      el.classList.add('is-connecting');
      el.textContent = 'соединение…';
      return;
    }
    el.classList.remove('is-connecting');
    const memberCount = Number(chat.member_count || chat.members_count) || (chat.members && chat.members.length) || 0;
    if (isGroupChat(chat)) {
      const n = memberCount || 0;
      el.classList.remove('is-online');
      el.textContent = n ? (n + ' участник' + (n === 1 ? '' : (n >= 2 && n <= 4 ? 'а' : 'ов'))) : 'группа';
      return;
    }
    const peers = (chat.members || []).map((m) => m.user_id || m.id).filter((id) => id && Number(id) !== Number(myId()));
    if (!peers.length && (chat.peer_user_id || chat.direct_user_id)) {
      peers.push(chat.peer_user_id || chat.direct_user_id);
    }
    if (!peers.length) {
      el.textContent = '';
      return;
    }
    try {
      const data = await api('/api/chat-groups/presence?user_ids=' + peers.join(','));
      (data.presence || []).forEach((p) => { state.presence[p.user_id] = p; });
      const p = (data.presence || [])[0];
      if (p) {
        el.classList.toggle('is-online', !!p.online);
        // E5: в подзаголовке — только статус (имя уже в заголовке выше).
        el.textContent = p.online
          ? 'в сети'
          : (p.last_seen_at ? ('был(а) ' + formatSeen(p.last_seen_at)) : 'не в сети');
      } else {
        el.classList.remove('is-online');
        el.textContent = 'не в сети';
      }
    } catch (_) {
      el.textContent = '';
    }
  }

  function formatSeen(iso) {
    try {
      const d = new Date(iso);
      const diff = (Date.now() - d.getTime()) / 60000;
      if (diff < 1) return 'только что';
      if (diff < 60) return Math.floor(diff) + ' мин назад';
      return d.toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    } catch (_) { return ''; }
  }

  function isNearBottom(box, px) {
    if (!box) return true;
    return (box.scrollHeight - box.scrollTop - box.clientHeight) <= (px || 40);
  }

  function scrollMsgs(force) {
    const box = root && root.querySelector('.hg-msgs');
    if (!box) return;
    if (force || state.stickToBottom) {
      box.scrollTop = box.scrollHeight;
      state.stickToBottom = true;
    }
    updateScrollFab();
  }

  function updateScrollFab() {
    const box = root && root.querySelector('.hg-msgs');
    const fab = root && root.querySelector('#hgScrollFab');
    if (!box || !fab) return;
    const dist = box.scrollHeight - box.scrollTop - box.clientHeight;
    fab.classList.toggle('is-visible', dist > 200);
  }

  function groupMessages(list) {
    const sorted = (list || []).slice().sort((a, b) => {
      const ta = a.created_at ? new Date(a.created_at).getTime() : 0;
      const tb = b.created_at ? new Date(b.created_at).getTime() : 0;
      if (ta !== tb) return ta - tb;
      return (Number(a.id) || 0) - (Number(b.id) || 0);
    });
    const groups = [];
    let cur = null;
    for (const m of sorted) {
      const mine = Number(m.user_id) === Number(myId());
      const sys = !!(m.is_system || m.message_type === 'call_event');
      const t = m.created_at ? new Date(m.created_at).getTime() : 0;
      if (sys) {
        if (cur) groups.push(cur);
        cur = null;
        groups.push({ system: true, messages: [m] });
        continue;
      }
      const sameAuthor = cur && !cur.system && cur.mine === mine && Number(cur.userId) === Number(m.user_id);
      const close = cur && sameAuthor && (t - cur.lastTs) <= GROUP_MS;
      if (!close) {
        if (cur) groups.push(cur);
        cur = { mine, userId: m.user_id, lastTs: t, messages: [m], system: false };
      } else {
        cur.messages.push(m);
        cur.lastTs = t;
      }
    }
    if (cur) groups.push(cur);
    return groups;
  }

  function renderReactions(m) {
    const reacts = m.reactions && typeof m.reactions === 'object' ? m.reactions : null;
    if (!reacts) return '';
    const uid = myId();
    const keys = Object.keys(reacts).filter((k) => reactionCount(reacts[k]) > 0);
    if (!keys.length) return '';
    return `<div class="hg-reacts">${keys.map((k) => {
      const n = Math.min(99, reactionCount(reacts[k]));
      const mine = reactionHasMe(reacts[k], uid) || (Array.isArray(m.my_reactions) && m.my_reactions.includes(k));
      return `<button type="button" data-react="${esc(k)}" data-mid="${m.id}" class="${mine ? 'is-mine' : ''}">${esc(k)}${n > 1 ? ' ' + n : ''}</button>`;
    }).join('')}</div>`;
  }

  function voiceWaveBars(seed, opts) {
    let s = Number(seed) || 1;
    const n = (opts && opts.count) || 52;
    const playedFrac = opts && Number.isFinite(opts.played) ? Math.max(0, Math.min(1, opts.played)) : 0;
    const bars = [];
    for (let i = 0; i < n; i++) {
      s = (s * 1103515245 + 12345) & 0x7fffffff;
      const h = 2 + (s % 13); /* S07: ~2–14 pt peaks, denser pack */
      const played = playedFrac > 0 && i / n < playedFrac ? ' is-played' : '';
      bars.push(`<i class="${played.trim()}" style="height:${h}px"></i>`);
    }
    return bars.join('');
  }

  function renderMediaBody(m, display) {
    const type = m.message_type || 'text';
    // Mimir (AI) detection must live here too: renderMediaBody is also called
    // from paths where renderMessage's local `isAi` is not in scope.
    const isAi = !!(m.is_mimir_bot || m.is_mimir || (Number(m.user_id) === 0 && isMimirMode()));
    if (type === 'voice' && m.file_url) {
      const dur = (m.metadata && m.metadata.duration) || m.duration || '';
      const tr = m.metadata && m.metadata.transcript;
      const trPending = !!(m.metadata && m.metadata.transcript_status === 'pending');
      const time = m.created_at
        ? new Date(m.created_at).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
        : '';
      // TG-like layout: round play | bars | [Aa transcript] ; duration + time beneath.
      const durationValue = dur || m.file_duration || 0;
      let body = `<div class="hg-voice" data-voice-src="${esc(m.file_url)}">
        <button type="button" class="hg-voice-play" aria-label="Воспроизвести">${ICO.play}</button>
        <div class="hg-voice-wave" aria-hidden="true">${voiceWaveBars(m.id)}</div>
        <button type="button" class="hg-voice-aa" aria-label="Расшифровка" title="Расшифровка">Aa</button>
        <span class="hg-voice-dur">${esc(durationValue ? formatMediaDuration(durationValue) : '0:00')}</span>
        ${time ? `<span class="hg-voice-time">${esc(time)}</span>` : ''}
        <audio preload="none" data-protected-url="${esc(m.file_url)}" hidden></audio>
      </div>`;
      // Transcript lives in a collapsible block; «Aa» toggles it (auto-loaded).
      const trInner = tr ? esc(tr) : (trPending ? 'Расшифровка…' : 'Расшифровки пока нет');
      body += `<div class="hg-transcript" data-transcript hidden>${trInner}</div>`;
      return body;
    }
    if (type === 'circle' && m.file_url) {
      // TG-like: tap toggles play/pause; ring shows progress; not looped forever.
      return `<div class="hg-circle-wrap" data-circle><video class="hg-circle" data-protected-url="${esc(m.file_url)}" playsinline preload="none"></video><svg class="hg-circle-progress" viewBox="0 0 100 100" aria-hidden="true"><circle cx="50" cy="50" r="48"/></svg><span class="hg-circle-play" aria-hidden="true">${ICO.play || ''}</span></div>`;
    }
    if (type === 'image' && m.file_url) {
      return `<img class="hg-media-photo" src="${esc(m.file_url)}" alt="Фото" data-lightbox="${esc(m.file_url)}">`;
    }
    if (type === 'video' && m.file_url) {
      return `<div class="hg-media-video" data-play>
        <video src="${esc(m.file_url)}" preload="metadata"></video>
        <div class="hg-play">${ICO.play}</div>
      </div>`;
    }
    if ((type === 'file' || type === 'document') && (m.file_url || m.file_name)) {
      const name = m.file_name || m.metadata && m.metadata.file_name || 'Файл';
      const size = m.file_size || (m.metadata && m.metadata.file_size) || 0;
      const href = m.file_url ? esc(m.file_url) : '';
      return `<a class="hg-file-card" ${href ? `href="${href}" download target="_blank" rel="noopener"` : 'role="group"'} data-file="1">
        <div class="hg-file-ico">${ICO.file}</div>
        <div class="hg-file-meta">
          <div class="hg-file-name">${esc(name)}</div>
          <div class="hg-file-size">${esc(formatBytes(size))}</div>
        </div>
        ${href ? `<span class="hg-file-dl">${ICO.download || '↓'}</span>` : ''}
      </a>`;
    }
    if (type === 'sticker') {
      if (m.file_url) return `<img src="${esc(m.file_url)}" alt="sticker" width="120" height="120">`;
      return `<span style="font-size:40px;line-height:1">${esc(display)}</span>`;
    }
    if (type === 'poll' || (m.metadata && m.metadata.poll)) {
      const poll = m.metadata.poll || m.poll || {};
      const title = poll.title || display || 'Опрос';
      const opts = Array.isArray(poll.options) ? poll.options : [];
      return `<div class="hg-poll" role="group" aria-label="${esc(title)}">
        <div class="hg-poll-title">${esc(title)}</div>
        ${opts.map((o) => {
          const label = typeof o === 'string' ? o : (o.text || o.label || '');
          const pct = typeof o === 'object' ? (Number(o.pct) || Number(o.percent) || 0) : 0;
          return `<div class="hg-poll-opt"><div class="hg-poll-bar" style="width:${Math.min(100, pct)}%"></div><span>${esc(label)}</span></div>`;
        }).join('')}
      </div>`;
    }
    if (type === 'call_event') return `${ICO.phone} ${esc(display || 'Звонок')}`;
    /* A11: чек-лист интерактивный — пункты из API (id) кликабельны (PATCH is_done). */
    if (type === 'checklist' || type === 'todo' || (m.metadata && Array.isArray(m.metadata.checklist)) || (m.metadata && Array.isArray(m.metadata.checklist_items))) {
      const items = (m.metadata && (m.metadata.checklist_items || m.metadata.checklist)) || m.checklist || [];
      const list = Array.isArray(items) && items.length
        ? items
        : String(display || '').split(/\n+/).filter(Boolean).map((t) => ({ text: t, done: false }));
      return `<div class="hg-checklist" role="group" aria-label="Чеклист">
        <div class="hg-checklist-title">${esc((m.metadata && m.metadata.title) || 'Чеклист')}</div>
        ${list.map((it, i) => {
          const text = typeof it === 'string' ? it : (it.text || it.label || '');
          const done = !!(typeof it === 'object' && (it.is_done || it.done || it.checked));
          const id = typeof it === 'object' && it.id != null ? it.id : '';
          const clickable = id !== '';
          return `<button type="button" class="hg-checklist-row${done ? ' is-done' : ''}"${clickable ? ` data-check-item="${id}"` : ' disabled'}>
            <span class="hg-checklist-box" aria-hidden="true">${done ? '✓' : ''}</span>
            <span class="hg-checklist-text">${esc(text || ('Пункт ' + (i + 1)))}</span>
          </button>`;
        }).join('')}
      </div>`;
    }
    return isAi ? renderAiMarkdown(display) : esc(display);
  }

  /**
   * Minimal, XSS-safe markdown for AI (Mimir) replies. The model emits
   * `**bold**`, `*italic*`, `# headings`, lists and `| tables |`, which used to
   * arrive as literal asterisks and pipes (raw escaped text).
   * Input is escaped FIRST, then a closed set of inline/block rules is applied,
   * so no HTML from the model can reach the DOM.
   */
  function renderAiMarkdown(text) {
    let html = esc(String(text || ''));
    if (!html) return '';
    html = html.replace(/```(\w*)\n([\s\S]*?)```/g, (mm, lang, code) => `<pre class="hg-ai-code"><code>${code.trim()}</code></pre>`);
    html = html.replace(/`([^`\n]+)`/g, '<code class="hg-ai-inline">$1</code>');
    // E6: markdown-ссылки [текст](url) → реальные <a>. URL уже escaped выше,
    // поэтому разрешаем только безопасные схемы (http/https/#/относительные).
    html = html.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (mm, label, href) => {
      const h = String(href).replace(/&amp;/g, '&');
      const safe = /^(https?:\/\/|\/|#)/i.test(h);
      if (!safe) return label;
      const target = /^https?:\/\//i.test(h) ? ' target="_blank" rel="noopener noreferrer"' : '';
      return `<a class="hg-ai-link" href="${esc(h)}"${target}>${label}</a>`;
    });
    html = html.replace(/^### (.+)$/gm, '<div class="hg-ai-h3">$1</div>');
    html = html.replace(/^## (.+)$/gm, '<div class="hg-ai-h2">$1</div>');
    html = html.replace(/^# (.+)$/gm, '<div class="hg-ai-h2">$1</div>');
    html = html.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    // single-asterisk emphasis and *Heading* (common LLM output) → bold text
    html = html.replace(/\*([^*\n]+)\*/g, '<strong>$1</strong>');
    html = html.replace(/_([^_\n]+)_/g, '<em>$1</em>');
    html = html.replace(/^- (.+)$/gm, '<div class="hg-ai-li">$1</div>');
    html = html.replace(/^(\d+)\. (.+)$/gm, '<div class="hg-ai-li"><span class="hg-ai-li-n">$1.</span> $2</div>');
    html = html.replace(/(\|.+\|(?:\r?\n|$))+/g, (block) => {
      const rows = block.trim().split('\n').filter((r) => r.trim());
      if (rows.length < 2) return block;
      let out = '<table class="hg-ai-table">';
      let head = true;
      for (const row of rows) {
        if (/^\|[\s\-:|]+\|$/.test(row.trim())) { head = false; continue; }
        const cells = row.split('|').filter((c) => c.trim() !== '');
        const tag = head ? 'th' : 'td';
        out += '<tr>' + cells.map((c) => `<${tag}>${c.trim()}</${tag}>`).join('') + '</tr>';
        if (head) head = false;
      }
      return out + '</table>';
    });
    html = html.replace(/^---$/gm, '<hr class="hg-ai-hr">');
    html = html.replace(/\n/g, '<br>');
    html = html.replace(/(<br>){3,}/g, '<br><br>');
    return html;
  }

  function deliveryStatus(m) {
    if (!m) return 'delivered';
    if (m._failed || m.delivery_status === 'failed') return 'failed';
    if (String(m.id).indexOf('tmp-') === 0 || m.delivery_status === 'sending') return 'sending';
    if (m.delivery_status === 'sent') return 'sent';
    if (m.read_at || m.is_read || m.delivery_status === 'read') return 'read';
    return m.delivery_status || 'delivered';
  }

  function renderTicks(m, mine) {
    if (!mine) return '';
    const st = deliveryStatus(m);
    const one = ICO.check || '✓';
    const two = ICO['check-check'] || '✓✓';
    if (st === 'sending') return `<span class="hg-ticks is-sending" title="Отправляется" aria-label="Отправляется">${one}</span>`;
    if (st === 'sent') return `<span class="hg-ticks" title="Отправлено" aria-label="Отправлено">${one}</span>`;
    if (st === 'failed') {
      return `<span class="hg-ticks is-failed" data-retry="${esc(String(m.id))}" title="Повторить" aria-label="Ошибка отправки">!</span>`;
    }
    if (st === 'read') return `<span class="hg-ticks is-read" title="Прочитано" aria-label="Прочитано">${two}</span>`;
    return `<span class="hg-ticks" title="Доставлено" aria-label="Доставлено">${two}</span>`;
  }

  function normalizeReply(m) {
    if (!m) return null;
    if (m.reply_to && typeof m.reply_to === 'object') return m.reply_to;
    if (m.reply && typeof m.reply === 'object') return m.reply;
    if (m.metadata && m.metadata.reply) return m.metadata.reply;
    if (m.reply_id || m.reply_text || m.reply_user_name) {
      return {
        id: m.reply_id,
        message: m.reply_text || '',
        user_name: m.reply_user_name || 'Сообщение'
      };
    }
    return null;
  }

  function renderReplyPreview(m) {
    const r = normalizeReply(m);
    if (!r) return '';
    const name = r.user_name || r.sender_name || peerLabelForUser(r.user_id) || 'Сообщение';
    const text = humanizeDisplayText(r.message || r.text || '', r);
    const color = avatarColor(name);
    return `<div class="hg-reply" data-jump="${esc(String(r.id || ''))}" style="--hg-reply-accent:${color}">
      <div class="hg-reply-bar" style="background:${color}"></div>
      <div class="hg-reply-body">
        <div class="hg-reply-name" style="color:${color}">${esc(name)}</div>
        <div class="hg-reply-text">${esc(text)}</div>
      </div>
    </div>`;
  }

  function haptic(kind) {
    try {
      if (navigator.vibrate) {
        if (kind === 'error') navigator.vibrate([30, 40, 30]);
        else if (kind === 'medium') navigator.vibrate(18);
        else navigator.vibrate(12);
      }
    } catch (_) {}
  }

  /**
   * ТЗ §1.7 — ripple-эффект от точки касания. Делегированный: не требует
   * пере-навешивания при каждом renderPanel. Уважает prefers-reduced-motion.
   */
  function attachRippleDelegate(panel) {
    if (!panel || panel._hgRippleBound) return;
    panel._hgRippleBound = true;
    panel.addEventListener('pointerdown', (e) => {
      if (e.pointerType !== 'touch' && e.pointerType !== 'pen' && e.pointerType !== 'mouse') return;
      const host = e.target.closest(
        '.hg-chat-row,.hg-contact-row,.hg-settings-row,.hg-bubble,.hg-bottom-nav button,.hg-icon-btn,.hg-send'
      );
      if (!host) return;
      // The "off" mode suppresses decoration but leaves native press/focus feedback.
      if (document.documentElement.getAttribute('data-hg-fx') === 'off') return;
      try {
        const r = host.getBoundingClientRect();
        const size = Math.max(r.width, r.height);
        const span = document.createElement('span');
        span.className = 'hg-ripple';
        span.style.width = span.style.height = size + 'px';
        // Точка касания через токены канона DS §11.4 (--hg-ripple-x/y).
        span.style.setProperty('--hg-ripple-x', Math.round(e.clientX - r.left) + 'px');
        span.style.setProperty('--hg-ripple-y', Math.round(e.clientY - r.top) + 'px');
        span.style.left = (e.clientX - r.left - size / 2) + 'px';
        span.style.top = (e.clientY - r.top - size / 2) + 'px';
        host.appendChild(span);
        setTimeout(() => { try { span.remove(); } catch (_) {} }, 560);
      } catch (_) {}
    }, { passive: true });
  }

  function renderReplyBar() {
    if (!state.replyTo) return '';
    const m = state.replyTo;
    const name = m.user_name || peerLabelForUser(m.user_id) || 'Сообщение';
    const text = humanizeDisplayText(m.message || m.text || '', m);
    const color = avatarColor(name);
    /* S58 REF — reply strip ABOVE composer row (not nested in input capsule) */
    return `<div class="hg-composer-reply hg-composer-reply--above" id="hgReplyBar" style="--hg-reply-accent:${color}">
      <div class="hg-reply-bar" style="background:${color}"></div>
      <div class="hg-reply-body">
        <div class="hg-reply-name" style="color:${color}">В ответ ${esc(name)}</div>
        <div class="hg-reply-text">${esc(text)}</div>
      </div>
      <button type="button" class="hg-icon-btn" id="hgReplyClear" aria-label="Отменить ответ" title="Отменить"><span aria-hidden="true">✕</span></button>
    </div>`;
  }

  function wireReplyClear(panel) {
    const clr = panel && panel.querySelector('#hgReplyClear');
    if (clr) clr.onclick = () => { state.replyTo = null; setReplyTo(null); };
  }

  function setReplyTo(msg) {
    state.replyTo = msg || null;
    const panel = root && root.querySelector('#hgPanel');
    if (!panel || !state.chatId) return;
    const existing = panel.querySelector('#hgReplyBar');
    if (existing) existing.remove();
    const wrap = panel.querySelector('.hg-input-wrap');
    if (wrap) wrap.classList.remove('has-reply');
    const composer = panel.querySelector('.hg-composer');
    const row = panel.querySelector('.hg-composer-row');
    if (state.replyTo && composer && row) {
      row.insertAdjacentHTML('beforebegin', renderReplyBar());
      wireReplyClear(panel);
    }
    const input = panel.querySelector('#hgInput');
    if (input) {
      input.placeholder = state.replyTo ? 'Сообщение' : 'Сообщение';
      input.focus();
    }
  }

  function dayKey(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    return d.getFullYear() + '-' + d.getMonth() + '-' + d.getDate();
  }

  function formatDayLabel(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    const now = new Date();
    const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const startMsg = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    const diff = Math.round((startToday - startMsg) / 86400000);
    if (diff === 0) return 'Сегодня';
    if (diff === 1) return 'Вчера';
    const opts = { day: 'numeric', month: 'long' };
    if (d.getFullYear() !== now.getFullYear()) opts.year = 'numeric';
    return d.toLocaleDateString('ru-RU', opts);
  }

  function renderMessage(m, opts) {
    opts = opts || {};
    const mine = Number(m.user_id) === Number(myId());
    const type = m.message_type || 'text';
    const display = humanizeDisplayText(m.message || m.text || '', m);
    let cls = mine ? 'me' : 'them';
    if (m.is_system || type === 'call_event') cls = 'system';
    // Mimir AI messages get is-ai class and AI badge
    const isAi = !!(m.is_mimir_bot || m.is_mimir || (Number(m.user_id) === 0 && isMimirMode()));
    if (isAi && cls === 'them') cls += ' is-ai';
    const thinkCls = m._thinking ? ' _thinking' : '';
    const aiBadge = isAi && cls.includes('them') ? '<span class="hg-mimir-badge">AI</span>' : '';
    const body = renderMediaBody(m, display);
    const time = m.created_at ? new Date(m.created_at).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }) : '';
    const showMeta = opts.showMeta !== false || deliveryStatus(m) === 'failed';
    const ticks = mine ? renderTicks(m, true) : '';
    const meta = showMeta
      ? `<span class="hg-meta"><span class="hg-time">${esc(time)}${m.edited_at ? ' ред.' : ''}</span>${ticks}</span>`
      : '';
    const fwdName = m.forwarded_from_name || m.forwarded_from || (m.metadata && m.metadata.forwarded_from);
    const forwarded = fwdName
      ? `<div class="hg-forwarded">Переслано от ${esc(fwdName)}</div>`
      : '';
    const bounce = m._bounce ? ' is-bounce' : '';
    const lastCls = opts.last ? ' is-last' : '';
    return `<div class="hg-bubble ${cls} ${esc(type)}${bounce}${thinkCls}${lastCls}" data-mid="${m.id}">
      ${aiBadge}
      ${forwarded}
      ${renderReplyPreview(m)}
      ${body}
      ${meta}
      ${renderReactions(m)}
    </div>`;
  }

  function peerLabelForUser(userId) {
    const chat = state.chats.find((c) => Number(c.id) === Number(state.chatId));
    const members = (chat && chat.members) || [];
    const m = members.find((x) => Number(x.user_id || x.id) === Number(userId));
    if (m) return m.name || m.full_name || chat.name || 'Коллега';
    const msg = state.messages.find((x) => Number(x.user_id) === Number(userId));
    return (msg && (msg.user_name || msg.sender_name)) || (chat && chat.name) || 'Коллега';
  }

  function renderMessagesHtml(list) {
    if (!list || !list.length) {
      return `<div class="hg-empty hg-empty-thread">${ICO.empty || ICO.inbox || ''}
        <h3>Нет сообщений</h3>
        <p>Напишите первое сообщение в этот чат</p>
      </div>`;
    }
    const groups = groupMessages(list);
    let html = '';
    let lastDay = null;
    const maybeDate = (m) => {
      const dk = dayKey(m && m.created_at);
      if (!dk || dk === lastDay) return '';
      lastDay = dk;
      return `<div class="hg-date-sep"><span>${esc(formatDayLabel(m.created_at))}</span></div>`;
    };
    const maybeUnread = (m) => {
      if (state.firstUnreadId && Number(m.id) === Number(state.firstUnreadId)) {
        return `<div class="hg-unread-sep">Непрочитанные сообщения</div>`;
      }
      return '';
    };
    for (const g of groups) {
      if (g.system) {
        for (const m of g.messages) {
          html += maybeDate(m);
          html += maybeUnread(m);
          html += renderMessage(m, { showMeta: true });
        }
        continue;
      }
      html += maybeDate(g.messages[0]);
      if (g.mine) {
        const lastMineIdx = g.messages.length - 1;
        html += `<div class="hg-msg-group me">`;
        g.messages.forEach((m, i) => {
          html += maybeUnread(m);
          html += `<div class="hg-msg-row me"><div class="hg-msg-stack">${renderMessage(m, { showMeta: true, last: i === lastMineIdx })}</div></div>`;
        });
        html += `</div>`;
      } else {
        const label = peerLabelForUser(g.userId);
        const avHtml = `<div class="hg-msg-av" style="background:${avatarGradient(label)}">${esc(initials(label))}</div>`;
        const lastIdx = g.messages.length - 1;
        html += `<div class="hg-msg-group them">`;
        g.messages.forEach((m, i) => {
          html += maybeUnread(m);
          const lead = i === 0;
          html += `<div class="hg-msg-row them${lead ? ' is-lead' : ' is-cont'}">`;
          if (lead) html += avHtml;
          html += `<div class="hg-msg-stack">${renderMessage(m, { showMeta: i === lastIdx, last: i === lastIdx })}</div>`;
          html += `</div>`;
        });
        html += `</div>`;
      }
    }
    return html;
  }

  function renderMessagesIntoBox() {
    const box = root && root.querySelector('.hg-msgs');
    if (!box) return;
    releaseProtectedChatMedia(box);
    box.innerHTML = renderMessagesHtml(state.messages);
    wireMsgInteractions(box);
  }

  function wireMsgInteractions(box) {
    if (!box) return;
    box.querySelectorAll('[data-lightbox]').forEach((img) => {
      img.onclick = () => openLightbox(img.getAttribute('data-lightbox'));
    });
    box.querySelectorAll('[data-play]').forEach((wrap) => {
      wrap.onclick = () => {
        const v = wrap.querySelector('video');
        if (!v) return;
        if (v.paused) { v.controls = true; v.play(); wrap.querySelector('.hg-play')?.remove(); }
        else v.pause();
      };
    });
    box.querySelectorAll('[data-react]').forEach((btn) => {
      btn.onclick = () => toggleReaction(Number(btn.getAttribute('data-mid')), btn.getAttribute('data-react'), btn);
    });
    box.querySelectorAll('.hg-reply[data-jump]').forEach((el) => {
      el.onclick = (e) => {
        e.stopPropagation();
        const id = el.getAttribute('data-jump');
        const target = box.querySelector('.hg-bubble[data-mid="' + id + '"]');
        if (target) {
          target.scrollIntoView({ behavior: 'smooth', block: 'center' });
          target.classList.add('is-flash');
          setTimeout(() => target.classList.remove('is-flash'), 900);
        }
      };
    });
    box.querySelectorAll('.hg-checklist-row[data-check-item]').forEach((row) => {
      row.onclick = async (e) => {
        e.stopPropagation();
        const id = row.getAttribute('data-check-item');
        if (!id) return;
        const wasDone = row.classList.contains('is-done');
        // Оптимистично
        row.classList.toggle('is-done', !wasDone);
        const boxEl = row.querySelector('.hg-checklist-box');
        if (boxEl) boxEl.textContent = !wasDone ? '✓' : '';
        try {
          await api('/api/chat-groups/checklist/' + id, { method: 'PATCH', body: { is_done: !wasDone } });
        } catch (_) {
          // откат при ошибке
          row.classList.toggle('is-done', wasDone);
          if (boxEl) boxEl.textContent = wasDone ? '✓' : '';
          showToast('Не удалось обновить пункт');
        }
      };
    });
    box.querySelectorAll('.hg-voice').forEach((wrap) => {
      const btn = wrap.querySelector('.hg-voice-play');
      const audio = wrap.querySelector('audio');
      const wave = wrap.querySelector('.hg-voice-wave');
      if (!btn || !audio) return;
      const bars = () => Array.from(wave ? wave.querySelectorAll('i') : []);
      const paint = (frac) => {
        const list = bars();
        const upto = Math.round(list.length * Math.max(0, Math.min(1, frac || 0)));
        list.forEach((b, i) => b.classList.toggle('is-played', i < upto));
      };
      const syncBtn = (playing) => {
        btn.innerHTML = playing ? (ICO.pause || ICO.play) : ICO.play;
        btn.setAttribute('aria-label', playing ? 'Пауза' : 'Воспроизвести');
        wrap.classList.toggle('is-playing', playing);
      };
      btn.onclick = async (e) => {
        e.stopPropagation();
        try {
          if (!audio.src) await ensureProtectedChatMedia(audio);
          if (audio.paused) await audio.play(); else audio.pause();
        } catch (error) {
          showToast(error.message || 'Не удалось загрузить голосовое сообщение');
        }
      };
      audio.onplay = () => syncBtn(true);
      audio.onpause = () => syncBtn(false);
      audio.onended = () => { syncBtn(false); paint(0); wrap.classList.remove('is-playing'); };
      // Waveform follows real playback; clicking it seeks (TG-like scrub).
      audio.ontimeupdate = () => {
        const d = audio.duration;
        if (Number.isFinite(d) && d > 0) paint(audio.currentTime / d);
      };
      if (wave) {
        wave.style.cursor = 'pointer';
        wave.onclick = (e) => {
          e.stopPropagation();
          const d = audio.duration;
          if (!Number.isFinite(d) || d <= 0) return;
          const r = wave.getBoundingClientRect();
          const frac = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
          audio.currentTime = frac * d;
          paint(frac);
        };
      }
      // «Aa» — show/hide the transcript block (transcript is auto-loaded).
      const aa = wrap.querySelector('.hg-voice-aa');
      const bubble = wrap.closest('.hg-bubble');
      const trBox = bubble && bubble.querySelector('.hg-transcript');
      if (aa && trBox) {
        aa.onclick = (e) => {
          e.stopPropagation();
          const show = trBox.hidden;
          trBox.hidden = !show;
          aa.classList.toggle('is-active', show);
        };
      } else if (aa) {
        aa.onclick = (e) => { e.stopPropagation(); };
      }
    });
    // Circles: tap toggles play/pause + progress ring (was an auto-loop).
    box.querySelectorAll('[data-circle]').forEach((wrap) => {
      const video = wrap.querySelector('video');
      const prog = wrap.querySelector('.hg-circle-progress circle');
      const badge = wrap.querySelector('.hg-circle-play');
      if (!video) return;
      const LEN = 2 * Math.PI * 48;
      if (prog) { prog.style.strokeDasharray = String(LEN); prog.style.strokeDashoffset = String(LEN); }
      const sync = () => {
        const d = video.duration;
        const frac = (Number.isFinite(d) && d > 0) ? (video.currentTime / d) : 0;
        if (prog) prog.style.strokeDashoffset = String(LEN * (1 - frac));
        if (badge) badge.style.opacity = video.paused ? '1' : '0';
      };
      wrap.onclick = async () => {
        try {
          if (!video.src) await ensureProtectedChatMedia(video);
          if (video.paused) await video.play(); else video.pause();
        } catch (error) {
          showToast(error.message || 'Не удалось загрузить видеосообщение');
        }
      };
      video.onplay = () => { wrap.classList.add('is-playing'); sync(); };
      video.onpause = () => { wrap.classList.remove('is-playing'); sync(); };
      video.ontimeupdate = sync;
      video.onended = () => { video.currentTime = 0; sync(); };
    });
    box.querySelectorAll('.hg-ticks.is-failed[data-retry]').forEach((el) => {
      el.onclick = (e) => {
        e.stopPropagation();
        retryFailed(el.getAttribute('data-retry'));
      };
    });
  }

  async function retryFailed(tmpId) {
    const m = state.messages.find((x) => String(x.id) === String(tmpId));
    if (!m || !state.chatId) return;
    m._failed = false;
    m.delivery_status = 'sending';
    renderMessagesIntoBox();
    haptic('send');
    const body = { text: m.message || m.text || '' };
    if (m.reply_to_id || (m.reply_to && m.reply_to.id)) {
      body.reply_to_id = Number(m.reply_to_id || m.reply_to.id);
    }
    const data = await api('/api/chat-groups/' + state.chatId + '/messages', {
      method: 'POST',
      body
    });
    if (data.message) {
      state.messages = state.messages.filter((x) => String(x.id) !== String(tmpId));
      if (!state.knownMsgIds.has(data.message.id)) {
        state.knownMsgIds.add(data.message.id);
        state.messages.push(data.message);
      }
      renderPanel();
    } else {
      m._failed = true;
      m.delivery_status = 'failed';
      haptic('error');
      renderMessagesIntoBox();
      showToast(data.error || 'Не удалось отправить');
    }
  }

  function openLightbox(src) {
    document.querySelectorAll('.hg-lightbox').forEach((el) => el.remove());
    const el = document.createElement('div');
    el.className = 'hg-lightbox';
    el.innerHTML = `<button type="button" class="hg-lightbox-close hg-glass" data-role="media-chrome" aria-label="Закрыть">${ICO.close || ICO.x}</button><img src="${esc(src)}" alt="">`;
    document.body.appendChild(el);
    el.querySelector('.hg-lightbox-close').onclick = () => el.remove();
    el.onclick = (e) => { if (e.target === el) el.remove(); };
  }

  function emptyListHtml(kind, q) {
    if (kind === 'search') {
      return `<div class="hg-empty">${ICO.search || ''}
        <h3>Ничего не найдено</h3>
        <p>Ничего не найдено по запросу «${esc(q || '')}»</p>
      </div>`;
    }
    return `<div class="hg-empty">${ICO.inbox || ICO.empty || ''}
      <h3>Пока пусто</h3>
      <p>Начните диалог или пригласите коллегу</p>
      <button type="button" class="hg-empty-cta" id="hgEmptyNew">+ Новый чат</button>
    </div>`;
  }

  // One axis resolver shared by row gestures and the list-edge spring.
  // Small/diagonal movements remain pending; ambiguous gestures are cancelled.
  const HG_GESTURE_START_PX = 12;
  const HG_GESTURE_X_MIN_PX = 18;
  const HG_GESTURE_Y_MIN_PX = 16;
  const HG_GESTURE_AMBIGUOUS_PX = 32;
  const HG_SWIPE_TRIGGER_PX = 52;
  const HG_SWIPE_MAX_PX = 104;
  const HG_LONG_PRESS_MS = 560;
  const HG_PEEK_MOVE_SLOP_PX = 8;

  function classifyHgGestureAxis(dx, dy) {
    const ax = Math.abs(dx);
    const ay = Math.abs(dy);
    if (Math.max(ax, ay) < HG_GESTURE_START_PX) return '';
    if (ax >= HG_GESTURE_X_MIN_PX && ax > ay * 1.12) return 'x';
    if (ay >= HG_GESTURE_Y_MIN_PX && ay > ax * 1.08) return 'y';
    if (Math.max(ax, ay) > HG_GESTURE_AMBIGUOUS_PX) return 'cancelled';
    return '';
  }

  function cleanupChatRowGestures(container) {
    if (!container) return;
    container.querySelectorAll('.hg-chat-row').forEach((row) => {
      if (typeof row._hgSwipeCleanup === 'function') row._hgSwipeCleanup();
    });
  }

  let lastPanelTab = null;
  let lastThreadState = null;
  function renderPanel() {
    const panel = root.querySelector('#hgPanel');
    if (!panel) return;
    // Release protected media object URLs before any full chat/panel rerender.
    // Also terminate a capture if navigation switched away from its owning chat.
    if (state.recording && state.recording.chatId != null && Number(state.recording.chatId) !== Number(state.chatId)) {
      cancelRecording(true);
    }
    releaseProtectedChatMedia(panel);
    clearHgComposerSizeObserver();
    // renderPanel can replace the entire panel while a pointer is still down.
    cleanupChatRowGestures(panel);
    attachRippleDelegate(panel);
      const tabChanged = state.tab !== lastPanelTab;
      const enteringContacts = state.tab === 'contacts' && lastPanelTab !== 'contacts';
      if (tabChanged) {
        lastPanelTab = state.tab;
        syncRailActive();
        Promise.resolve().then(notifyLayout);
      }
    if (root) {
      root.classList.toggle('is-thread', !!(state.chatId && (state.tab === 'huginn' || state.isMimirThread)));
      syncFloatNavBodyClasses();
    }
    // Плавный переход также при входе/выходе из треда (не только смена вкладки):
    // раньше openChat не менял tab → fade не срабатывал (аудит, P1 #3).
    const isThreadNow = !!(state.chatId && (state.tab === 'huginn' || state.isMimirThread));
    const viewChanged = tabChanged || isThreadNow !== lastThreadState;
    lastThreadState = isThreadNow;
    if (!state.collapsed && viewChanged) {
      panel.style.opacity = '0';
      requestAnimationFrame(() => { panel.style.opacity = '1'; });
    } else if (!state.collapsed) {
      panel.style.opacity = '1';
    }

    if (state.tab === 'mimir') {
      // If thread already resolved: fall through to chatId render block below
      if (state.isMimirThread && state.chatId) {
        /* intentional fall-through — chatId block handles thread chrome */
      } else {
        // Show loading, resolve async
        panel.innerHTML = `
          <div class="hg-panel-head">
            <h2>Мимир</h2>
            <button type="button" class="hg-icon-btn" data-collapse title="Свернуть">${ICO.close || '✕'}</button>
          </div>
          <div class="hg-list" style="padding:16px">
            <p style="margin:0;font:400 var(--hg-font-preview) var(--hg-font);color:var(--hg-muted)">Открываю чат с Мимиром…</p>
          </div>`;
        panel.querySelector('[data-collapse]').onclick = () => setCollapsed(true);
        if (!state._mimirLoading) {
          state._mimirLoading = true;
          openMimirThread().then(() => { state._mimirLoading = false; }).catch((e) => {
            state._mimirLoading = false;
            panel.innerHTML = `
              <div class="hg-panel-head">
                <h2>Мимир</h2>
                <button type="button" class="hg-icon-btn" data-collapse title="Свернуть">${ICO.close || '✕'}</button>
              </div>
              <div class="hg-list" style="padding:16px">
                <p style="margin:0 0 12px;font:400 var(--hg-font-preview) var(--hg-font);color:var(--hg-muted)">${esc(e.message || 'Не удалось открыть Мимир')}</p>
                <button type="button" class="hg-chip" id="hgMimirRetry">Повторить</button>
              </div>`;
            panel.querySelector('[data-collapse]').onclick = () => setCollapsed(true);
            const retryBtn = panel.querySelector('#hgMimirRetry');
            if (retryBtn) retryBtn.onclick = () => { state.chatId = null; state.isMimirThread = false; renderPanel(); };
          });
        }
        return;
      }
    }

    if (state.tab === 'calls' || state.tab === 'phone') {
      if (global.AsgardPhoneUI && typeof global.AsgardPhoneUI.renderPanel === 'function') {
        global.AsgardPhoneUI.renderPanel(panel);
      } else {
        panel.innerHTML = `
          <div class="hg-panel-head">
            <h2>Звонки</h2>
            <button type="button" class="hg-icon-btn" data-collapse>${ICO.close || '✕'}</button>
          </div>
          <div class="hg-list" style="padding:16px">
            <p style="margin:0;font:400 var(--hg-font-preview) var(--hg-font);color:var(--hg-muted)">Телефония недоступна на этой странице.</p>
          </div>`;
        panel.querySelector('[data-collapse]').onclick = () => setCollapsed(true);
      }
      return;
    }

      if (state.tab === 'contacts') {
        // Сброс «залипшего» фильтра: contactsQ жил вечно, поэтому после любого
        // поиска список оставался отфильтрованным (казалось, что контакты
        // пропали). При входе в таб всегда показываем полный список.
        if (enteringContacts) state.contactsQ = '';
        // V504: при первом входе подгружаем активный раздел. Офис теперь тоже
        // из /api/contacts — иначе в него попадали полевые рабочие.
        const needsLoad = enteringContacts && !Array.isArray(state.contactsData[state.contactsKind]);
        if (needsLoad) {
          loadContactsKind(state.contactsKind).then(() => renderContactsPanel(panel));
          return;
        }
        renderContactsPanel(panel);
        return;
      }
    if (state.tab === 'settings') {
      renderSettingsPanel(panel);
      return;
    }

    if (state.chatId) {
      const chat = state.chats.find((c) => c.id === state.chatId) || { name: 'Чат' };
      const mimirMode = isMimirMode();
      const cname = mimirMode ? 'Мимир' : displayChatName(chat);
      const avUrl = mimirMode ? '' : (chat.avatar_url || chat.photo_url || chat.image_url
        || (/офис\s*асгард/i.test(cname) ? '/assets/img/huginn/office-asgard.png' : ''));
      const avStyle = avUrl
        ? `background-image:url('${esc(avUrl)}');background-size:cover;background-position:center;background-color:transparent`
        : `background:${avatarGradient(cname)}`;
      const avInner = avUrl ? '' : esc(initials(cname));
      const pin = (state.pins && state.pins[0]) || null;
      const pinMsgId = pin && (pin.message_id || pin.id || (pin.message && pin.message.id));
      const pinText = pin
        ? humanizeDisplayText(
          (pin.message && (pin.message.message || pin.message.text)) || pin.message || pin.text || '',
          pin.message || pin
        )
        : '';
      const pinBanner = pin
        ? `<div class="hg-pin-banner hg-glass" data-role="pin" id="hgPinBanner" data-pin-mid="${pinMsgId || ''}" role="button" tabindex="0" aria-label="Закреплённое сообщение: ${esc(pinText)}">
            <div class="hg-pin-body">
              <div class="hg-pin-label">Закреплённое сообщение</div>
              <div class="hg-pin-text">${esc(pinText)}</div>
            </div>
            <div class="hg-pin-ico" aria-hidden="true">${ICO.pinList || ICO.pin || ICO.bookmark || '📌'}</div>
          </div>`
        : '';
      const draft = loadDraft(state.chatId);
      const isMuted = !!(chat.is_muted || (chat.muted_until && new Date(chat.muted_until).getTime() > Date.now())
        || (isGroupChat(chat) && /офис/i.test(String(chat.name || chat.title || ''))));
      const mutedBell = isMuted ? `<span class="hg-mute-ico" aria-label="Без звука">${ICO.mute || ''}</span>` : '';
      const memberN = Number(chat.member_count || chat.members_count)
        || (Array.isArray(chat.members) ? chat.members.length : 0);
      // TG back-badge = unread in OTHER chats (not current thread)
      const chatId = Number(chat.id || chat.chat_id);
      const unreadAbove = state.chats.reduce((n, c) => {
        const id = Number(c.id || c.chat_id);
        if (chatId && id === chatId) return n;
        return n + (Number(c.unread_count) || 0);
      }, 0);
      const attachPrev = state.pendingFile
        ? `<div class="hg-attach-prev"><div class="hg-attach-prev-item" id="hgAttachPrev">
            ${state.pendingFile.preview
              ? `<img src="${esc(state.pendingFile.preview)}" alt="">`
              : `<div style="padding:8px;font-size:11px;color:var(--hg-muted)">${esc(state.pendingFile.name || 'Файл')}</div>`}
            <button type="button" class="hg-attach-x" id="hgAttachClear" title="Убрать">${ICO.close}</button>
          </div></div>`
        : '';
      // Mimir: static "ИИ" presence, no async peer lookup
      const presenceHtml = mimirMode
        ? 'ИИ'
        : (memberN > 1 ? (memberN + ' участник' + (memberN >= 5 || memberN === 0 ? 'ов' : (memberN === 1 ? '' : 'а'))) : '…');
      const titleExtra = mimirMode ? '<span class="hg-mimir-badge">AI</span>' : '';
      panel.innerHTML = `
        <div class="hg-thread">
          ${state.callStrip || ''}
          <div class="hg-float-chrome${pinBanner ? ' has-pin' : ''}">
          <div class="hg-thread-head" role="banner" aria-label="Заголовок чата" id="hgThreadHead">
            <button type="button" class="hg-icon-btn hg-back-cluster hg-glass" data-role="header" id="hgBack" aria-label="Назад к списку" title="Назад">
              <span class="hg-back-chevron" aria-hidden="true">${ICO.back || '←'}</span>
              <span class="hg-back-badge" id="hgBackBadge" ${unreadAbove > 0 ? '' : 'hidden'} aria-label="${unreadAbove > 0 ? unreadAbove + ' непрочитанных' : ''}">${unreadAbove > 99 ? '99+' : (unreadAbove || 0)}</span>
            </button>
            <div class="hg-thread-title hg-glass" data-role="header">
              <strong aria-level="1"><span class="hg-title-text">${esc(cname)}</span>${titleExtra}${mutedBell}</strong>
              <span data-hg-presence aria-live="polite">${presenceHtml}</span>
            </div>
            <button type="button" class="hg-thread-av-btn" id="hgThreadProfile" aria-label="Профиль чата">
              <div class="hg-thread-av" style="${avStyle}">${avInner}</div>
            </button>
            <div class="hg-thread-actions">
              ${!mimirMode && !isGroupChat(chat) ? `<button type="button" class="hg-icon-btn" id="hgCallAudio" title="Звонок" aria-label="Звонок">${ICO.phone}</button>` : ''}
              ${!mimirMode && !isGroupChat(chat) ? `<button type="button" class="hg-icon-btn" id="hgCallVideo" title="Видеозвонок" aria-label="Видеозвонок">${ICO.video || ICO.camera || '🎥'}</button>` : ''}
              <button type="button" class="hg-icon-btn" id="hgThreadMore" title="Ещё" aria-label="Ещё">${ICO.more || ICO['more-horizontal']}</button>
            </div>
          </div>
          ${pinBanner}
          </div>
          <div class="hg-msgs-wrap">
            <div class="hg-msgs">${renderMessagesHtml(state.messages)}</div>
            <button type="button" class="hg-scroll-fab" id="hgScrollFab" title="Вниз">${ICO.scrollDown || ICO['chevron-down'] || '↓'}</button>
          </div>
          <div class="hg-composer${mimirMode ? ' is-mimir' : ''}">
            ${state.recording && state.recording.kind === 'voice' ? renderVoiceRecordingHtml(state.recording) : ''}
            ${attachPrev}
            ${state.replyTo ? renderReplyBar() : ''}
            <div class="hg-composer-row${state.recording && state.recording.kind === 'voice' && ['recording', 'paused', 'stopping'].includes(state.recording.status) ? ' is-hidden-for-rec' : ''}">
              <div class="hg-composer-left">
                <button type="button" class="hg-tool hg-ai-btn hg-glass" data-role="composer" id="hgAiEditorBtn" hidden aria-label="ИИ-редактор" title="ИИ-редактор">${ICO.sparkles || ICO.ai || '✦'}<span class="hg-ai-btn-label">Ai</span></button>
                <button type="button" class="hg-tool hg-attach-out hg-glass is-mic" data-role="composer" id="hgAttach" aria-label="Прикрепить файл" title="Вложение">${ICO.attach}</button>
              </div>
              <div class="hg-input-wrap hg-glass" data-role="composer">
                <div class="hg-input-main">
                  <textarea id="hgInput" rows="1" placeholder="${mimirMode ? 'Спросите Мимира…' : 'Сообщение'}" aria-label="Сообщение">${esc(draft)}</textarea>
                  <button type="button" class="hg-emoji-btn" id="hgStickers" aria-label="Стикеры" title="Стикеры">${ICO.smile || ICO.emoji || ICO.sticker}</button>
                </div>
              </div>
              <button type="button" class="hg-send hg-glass ${mimirMode ? 'is-send' : 'is-mic'}" data-role="composer" id="hgSend" aria-label="${mimirMode ? 'Отправить' : 'Голосовое сообщение'}" title="${mimirMode ? 'Отправить' : 'Голос / Отправить'}">${mimirMode ? (ICO.sendUp || ICO['arrow-up'] || ICO.send || '↑') : ICO.mic}</button>
            </div>
            <!-- keyboard suggest removed -->
            <input type="file" id="hgFile" class="hg-file-hidden" tabindex="-1" aria-hidden="true" accept="image/*,video/*,audio/*,*/*">
          </div>
        </div>`;
      wireThread(panel);
      wireReplyClear(panel);
      observeHgComposerSize(panel);
      if (!mimirMode) refreshPeerPresence();
      scrollMsgs(true);
      return;
    }

    const unreadSum = state.chats.reduce((n, c) => n + (Number(c.unread_count) || 0), 0);
    const onlineCount = state.chats.reduce((n, c) => {
      const pid = c.direct_user_id || c.peer_user_id;
      const on = (c.is_online === true) || (pid && state.presence[pid] && state.presence[pid].online);
      return n + (on ? 1 : 0);
    }, 0);
    const bdayHtml = (state.birthdays || []).map((b) => {
      const when = b.is_today ? 'сегодня' : ('через ' + b.days_until + ' дн.');
      const congrats = b.is_today
        ? `<button type="button" class="hg-bday-congrats" data-bday-gift="${b.id}" data-bday-name="${esc(b.name)}" data-bday-age="${b.age != null ? b.age : ''}">Поздравить</button>`
        : '';
      return `<div class="hg-bday-card hg-glass" data-role="card" data-bday="${b.id}">
        <div class="hg-bday-av" style="background:${avatarGradient(b.name)}">${esc(initials(b.name))}</div>
        <div class="hg-bday-meta"><strong>${esc(b.name)}</strong><span>ДР ${esc(when)}</span>${congrats}</div>
        <button type="button" class="hg-bday-x" data-bday-dismiss="${b.id}" aria-label="Скрыть">✕</button>
      </div>`;
    }).join('');
    const stories = state.stories || [];
    const myStory = stories.find((s) => Number(s.user_id) === Number(myId()));
    const others = stories.filter((s) => Number(s.user_id) !== Number(myId()));
    const meUser = (global.AsgardAuth && AsgardAuth.user) || JSON.parse(localStorage.getItem('asgard_user') || '{}');
    const myName = meUser.name || meUser.full_name || 'Я';
    const myAvatar = meUser.avatar_url || '';
    // Own circle is always first (view own story, or «+» to add one).
    let storiesHtml = myStory
      ? `<button type="button" class="hg-story-item is-mine" data-story="${myStory.id}" title="Моя история">
          <div class="hg-story-ring is-mine"><div class="hg-story-av" style="${myAvatar ? avatarStyle(myAvatar, myName) : `background:${avatarGradient(myName)}`}">${avatarInner(myAvatar, myName)}</div></div>
          <span class="hg-story-label">Моя</span>
        </button>`
      : `<button type="button" class="hg-story-item is-mine is-add" id="hgStoryAdd" title="Добавить историю">
          <div class="hg-story-ring is-mine"><div class="hg-story-av" style="${myAvatar ? avatarStyle(myAvatar, myName) : `background:${avatarGradient(myName)}`}">${avatarInner(myAvatar, myName)}<span class="hg-story-plus" aria-hidden="true">+</span></div></div>
          <span class="hg-story-label">Моя</span>
        </button>`;
    // Other people's stories next. Show the story MEDIA in the ring (the user
    // complained the circle showed no story preview until opened).
    storiesHtml += others.map((s) => {
      const nm = s.user_name || 'Story';
      const media = s.media_url || s.image_url || s.file_url || '';
      const isVideo = s.media_type === 'video' || /\.(mp4|webm|mov)(\?|$)/i.test(String(media));
      const unread = !s.viewed;
      const inner = media
        ? `<video class="hg-story-av" src="${esc(media)}" muted playsinline preload="metadata"></video>`
        : `<div class="hg-story-av" style="${s.avatar_url ? avatarStyle(s.avatar_url, nm) : `background:${avatarGradient(nm)}`}">${avatarInner(s.avatar_url, nm)}</div>`;
      void isVideo;
      return `<button type="button" class="hg-story-item${unread ? ' is-unread' : ''}" data-story="${s.id}" title="${esc(nm)}">
        <div class="hg-story-ring">${inner}</div>
        <span class="hg-story-label">${esc((nm || '').split(/\s+/)[0] || '—')}</span>
      </button>`;
    }).join('');
    // If nobody has a story yet, still keep the rail alive with recent direct
    // chats (tap opens the chat) so the row is never a lone «+».
    if (!others.length) {
      const peers = (state.chats || [])
        .filter((c) => !c.is_group && !c.is_mimir && (c.peer_user_id || c.direct_user_id))
        .slice(0, 10);
      storiesHtml += peers.map((c) => {
        const nm = displayChatName(c);
        const uid = c.peer_user_id || c.direct_user_id;
        const online = c.is_online === true || (state.presence[uid] && state.presence[uid].online);
        return `<button type="button" class="hg-story-item is-peer" data-peer-chat="${c.id}" title="${esc(nm)}">
          <div class="hg-story-ring is-peer${online ? ' is-online' : ''}"><div class="hg-story-av" style="background:${avatarGradient(nm)}">${esc(initials(nm))}</div></div>
          <span class="hg-story-label">${esc((nm || '').split(/\s+/)[0] || '—')}</span>
        </button>`;
      }).join('');
    }
    try {
      document.body.classList.toggle('hg-list-edit', !!state.listEditMode);
    } catch (_) {}
    const editBar = state.listEditMode
      ? `<div class="hg-list-edit-bar hg-glass" data-role="edit-action" id="hgListEditBar">
          <button type="button" class="hg-edit-action" id="hgEditReadAll" ${state.selectedChatIds.size ? '' : 'disabled'}>Прочитать все</button>
          <button type="button" class="hg-edit-action" id="hgEditArchive" ${state.selectedChatIds.size ? '' : 'disabled'}>В архив</button>
          <button type="button" class="hg-edit-action is-danger" id="hgEditDelete" ${state.selectedChatIds.size ? '' : 'disabled'}>Удалить</button>
        </div>`
      : '';
    panel.innerHTML = `
      <div class="hg-panel-head hg-list-head-hybrid">
        <button type="button" class="hg-head-edit" id="hgListEdit">${state.listEditMode ? 'Готово' : 'Изм.'}</button>
        <h2>Чаты</h2>
        <div class="hg-head-actions">
          <button type="button" class="hg-list-me-btn" id="hgListMe" title="Мой профиль" aria-label="Мой профиль"
            style="${myAvatar ? avatarStyle(myAvatar, myName) : `background:${avatarGradient(myName)}`}">${avatarInner(myAvatar, myName)}</button>
          <button type="button" class="hg-icon-btn" id="hgCompose" title="Написать">${ICO.compose || ICO.pen || '✎'}</button>
          <button type="button" class="hg-icon-btn" data-collapse title="Свернуть">${ICO.close || '✕'}</button>
        </div>
      </div>
      ${bdayHtml ? `<div class="hg-bday-rail" id="hgBdayRail">${bdayHtml}</div>` : ''}
      <div class="hg-stories-rail" id="hgStoriesRail" aria-label="Истории">${storiesHtml}</div>
      ${editBar}
      <input class="hg-search" id="hgSearch" placeholder="Поиск" value="${esc(state.searchQ || '')}" />
      <div class="hg-list" id="hgList"></div>`;
    panel.querySelector('[data-collapse]').onclick = () => setCollapsed(true);
    const editBtn = panel.querySelector('#hgListEdit');
    if (editBtn) {
      editBtn.onclick = () => {
        state.listEditMode = !state.listEditMode;
        if (!state.listEditMode) {
          state.selectedChatIds = new Set();
          try { document.body.classList.remove('hg-list-edit'); } catch (_) {}
        }
        renderPanel();
      };
    }
    const selectedIds = () => [...state.selectedChatIds].filter((id) => Number(id) > 0);
    const exitEdit = async (toast) => {
      state.listEditMode = false;
      state.selectedChatIds = new Set();
      try { document.body.classList.remove('hg-list-edit'); } catch (_) {}
      await loadChats();
      if (toast) showToast(toast);
      renderPanel();
    };
    const readAllBtn = panel.querySelector('#hgEditReadAll');
    if (readAllBtn) {
      readAllBtn.onclick = async () => {
        const ids = selectedIds();
        if (!ids.length) return;
        for (const id of ids) {
          try { await api('/api/chat-groups/' + id + '/read', { method: 'POST', body: {} }); } catch (_) {}
        }
        await exitEdit('Прочитано: ' + ids.length);
      };
    }
    const archiveBtn = panel.querySelector('#hgEditArchive');
    if (archiveBtn) {
      archiveBtn.onclick = async () => {
        const ids = selectedIds();
        if (!ids.length) return;
        for (const id of ids) {
          try {
            await api('/api/chat-groups/' + id + '/archive', { method: 'PUT', body: { archive: true } });
          } catch (e) {
            showToast(e.message || 'Архив');
            return;
          }
        }
        await exitEdit('В архиве: ' + ids.length);
      };
    }
    const deleteBtn = panel.querySelector('#hgEditDelete');
    if (deleteBtn) {
      deleteBtn.onclick = async () => {
        const ids = selectedIds();
        if (!ids.length) return;
        if (!(await hgConfirm({ title: 'Удалить чаты?', body: 'Выбрано: ' + ids.length, okText: 'Удалить', danger: true }))) return;
        for (const id of ids) {
          try {
            await api('/api/chat-groups/' + id, { method: 'DELETE' });
          } catch (e) {
            showToast(e.message || 'Удаление недоступно');
            return;
          }
        }
        await exitEdit('Удалено: ' + ids.length);
      };
    }
    panel.querySelectorAll('[data-bday-dismiss]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        dismissBirthday(btn.getAttribute('data-bday-dismiss'));
        state.birthdays = (state.birthdays || []).filter(
          (b) => Number(b.id) !== Number(btn.getAttribute('data-bday-dismiss'))
        );
        renderPanel();
      };
    });
    panel.querySelectorAll('[data-bday-gift]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const id = Number(btn.getAttribute('data-bday-gift'));
        const name = btn.getAttribute('data-bday-name') || '';
        const ageRaw = btn.getAttribute('data-bday-age');
        const age = ageRaw === '' || ageRaw == null ? null : Number(ageRaw);
        if (global.AsgardBirthdayGreet && AsgardBirthdayGreet.openSendFor) {
          AsgardBirthdayGreet.openSendFor(id, name, age);
        } else {
          location.hash = '#/birthdays';
        }
      };
    });
    panel.querySelectorAll('[data-story]').forEach((btn) => {
      btn.onclick = () => openStoryViewer(Number(btn.getAttribute('data-story')));
    });
    const storyAdd = panel.querySelector('#hgStoryAdd');
    if (storyAdd) {
      storyAdd.onclick = () => openStoryComposer();
    }
    panel.querySelectorAll('[data-peer-chat]').forEach((btn) => {
      btn.onclick = () => openChat(Number(btn.getAttribute('data-peer-chat')));
    });
    renderChatList(state.searchQ);
    renderPresenceStrip();
    panel.querySelector('#hgSearch').oninput = (e) => {
      state.searchQ = e.target.value;
      renderChatList(e.target.value);
    };
    // Stories rail follows the real chat-list scroll direction. A small
    // accumulated delta filters touch jitter; reversing direction reveals it
    // before the list reaches the top. The rail and list remain in normal flow,
    // so collapsing the rail gives the list the freed height automatically.
    const listEl = panel.querySelector('#hgList');
    const railEl = panel.querySelector('#hgStoriesRail');
    if (listEl && railEl) {
      const JITTER_PX = 10;
      let lastTop = Math.max(0, listEl.scrollTop || 0);
      let pendingDelta = 0;
      let direction = 0;
      let hiddenState = false;
      let raf = 0;

      const setHidden = (hide) => {
        hiddenState = !!hide;
        railEl.classList.toggle('is-hidden', hiddenState);
        railEl.setAttribute('aria-hidden', hiddenState ? 'true' : 'false');
        railEl.toggleAttribute('inert', hiddenState);
      };
      const syncScrollState = () => {
        raf = 0;
        const top = Math.max(0, listEl.scrollTop || 0);
        const maxScroll = Math.max(0, listEl.scrollHeight - listEl.clientHeight);
        if (maxScroll <= 1 || top <= 0) {
          pendingDelta = 0;
          direction = 0;
          lastTop = top;
          setHidden(false);
          return;
        }

        const delta = top - lastTop;
        lastTop = top;
        if (Math.abs(delta) < 0.5) return;
        // Collapsing the rail increases the list viewport and can clamp
        // scrollTop at the bottom. Do not mistake that layout correction for
        // a real upward gesture that should reveal the rail.
        if (hiddenState && delta < 0 && top >= maxScroll - 2) {
          pendingDelta = 0;
          direction = 0;
          return;
        }
        const nextDirection = delta > 0 ? 1 : -1;
        if (nextDirection !== direction) {
          direction = nextDirection;
          pendingDelta = delta;
        } else {
          pendingDelta += delta;
        }

        if (direction > 0 && !hiddenState && pendingDelta >= JITTER_PX) {
          setHidden(true);
          pendingDelta = 0;
        } else if (direction < 0 && hiddenState && pendingDelta <= -JITTER_PX) {
          setHidden(false);
          pendingDelta = 0;
        }
      };

      // The list node is created once per panel render; this guard prevents
      // duplicate listeners if the same node is initialized more than once.
      if (!listEl._hgRailBound) {
        listEl._hgRailBound = true;
        listEl.addEventListener('scroll', () => {
          if (raf) return;
          raf = requestAnimationFrame(syncScrollState);
        }, { passive: true });
      }
      // Each newly rendered panel starts in a safe visible state. Short lists
      // and restored scroll positions are normalized without waiting for input.
      setHidden(false);
      syncScrollState();
    }

    // Touch-only boundary spring for the actual chat-list scroller. Let the
    // browser own all in-range scrolling/inertia; cancel movement only when a
    // predominantly vertical drag is pulling beyond a measured edge.
    if (listEl && !listEl._hgOverscrollSpringBound) {
      listEl._hgOverscrollSpringBound = true;
      const MAX_PULL = 34;
      const RESISTANCE = 0.32;
      let startX = 0;
      let startY = 0;
      let lastY = 0;
      let pull = 0;
      let dragging = false;
      let axis = '';
      let activeTouchId = null;

      const setPull = (value, animate) => {
        pull = Math.max(-MAX_PULL, Math.min(MAX_PULL, value));
        listEl.classList.toggle('hg-overscroll-active', !animate && Math.abs(pull) > 0.1);
        listEl.classList.toggle('hg-overscroll-returning', !!animate);
        listEl.style.setProperty('--hg-list-spring-y', pull.toFixed(2) + 'px');
      };
      const resetPull = () => {
        dragging = false;
        axis = '';
        activeTouchId = null;
        setPull(0, true);
      };
      const onTouchStart = (event) => {
        if (!event.touches || event.touches.length !== 1) {
          resetPull();
          return;
        }
        const touch = event.touches[0];
        const firstChild = listEl.firstElementChild;
        if (firstChild) {
          const translated = getComputedStyle(firstChild).translate;
          const parts = String(translated || '').split(' ');
          const currentY = parts.length > 1 ? parseFloat(parts[1]) : 0;
          if (Number.isFinite(currentY)) pull = Math.max(-MAX_PULL, Math.min(MAX_PULL, currentY));
        }
        startX = touch.clientX;
        startY = touch.clientY;
        lastY = touch.clientY;
        activeTouchId = touch.identifier;
        dragging = true;
        axis = '';
        // Continue from the in-flight spring position to avoid a visible jump.
        setPull(pull, false);
      };
      const onTouchMove = (event) => {
        if (!dragging || activeTouchId === null || !event.touches) return;
        let touch = null;
        for (let i = 0; i < event.touches.length; i++) {
          if (event.touches[i].identifier === activeTouchId) { touch = event.touches[i]; break; }
        }
        if (!touch) return;
        const dx = touch.clientX - startX;
        const dy = touch.clientY - lastY;
        lastY = touch.clientY;
        if (!axis) {
          // Match the row recognizer so the edge spring cannot steal a diagonal
          // swipe with a different, earlier direction decision.
          axis = classifyHgGestureAxis(touch.clientX - startX, touch.clientY - startY);
          if (!axis) return;
        }
        if (axis !== 'y') return;

        const maxScroll = Math.max(0, listEl.scrollHeight - listEl.clientHeight);
        if (maxScroll <= 1) {
          if (pull !== 0) setPull(0, false);
          return;
        }
        const atTop = listEl.scrollTop <= 1;
        const atBottom = listEl.scrollTop >= maxScroll - 1;
        const fingerDelta = dy;
        const pastTop = atTop && fingerDelta > 0;
        const pastBottom = atBottom && fingerDelta < 0;
        if (!pastTop && !pastBottom) {
          if (Math.abs(pull) > 0.1) setPull(0, true);
          return;
        }
        if (event.cancelable) event.preventDefault();
        const next = pull + fingerDelta * RESISTANCE;
        setPull(pastTop ? Math.max(0, next) : Math.min(0, next), false);
      };
      const onTouchEnd = (event) => {
        if (activeTouchId !== null && event.changedTouches) {
          let matched = false;
          for (let i = 0; i < event.changedTouches.length; i++) {
            if (event.changedTouches[i].identifier === activeTouchId) { matched = true; break; }
          }
          if (!matched) return;
        }
        resetPull();
      };
      listEl.addEventListener('touchstart', onTouchStart, { passive: true });
      listEl.addEventListener('touchmove', onTouchMove, { passive: false });
      listEl.addEventListener('touchend', onTouchEnd, { passive: true });
      listEl.addEventListener('touchcancel', onTouchEnd, { passive: true });
    }
    // Вкладки списка убраны (решение заказчика). «Контакты» доступны из
    // нижней навигации / rail, inline-режим больше не переключается.
    panel.querySelector('#hgCompose').onclick = () => {
      openComposeSheet();
    };
    const meBtn = panel.querySelector('#hgListMe');
    if (meBtn) {
      meBtn.onclick = () => {
        state.tab = 'settings';
        state.mobileNav = 'settings';
        state.settingsProfileOpen = false;
        state.settingsEditOpen = false;
        state.chatId = null;
        renderPanel();
      };
    }
  }

  async function openComposeSheet() {
    clearFloats();
    root.querySelectorAll('.hg-compose-sheet,.hg-chat-profile,.hg-invite-sheet').forEach((el) => el.remove());
    const host = sheetHost();
    const el = document.createElement('div');
    el.className = 'hg-compose-sheet hg-sheet';
    el.setAttribute('data-role', 'card');
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-label', 'Новый чат');
    // Группы не нужны (решение заказчика) — только личные чаты.
    el.innerHTML = `
      <div class="hg-compose-head">
        <button type="button" class="hg-icon-btn hg-compose-x" id="hgComposeClose" aria-label="Закрыть"><span aria-hidden="true">✕</span></button>
        <strong>Новый чат</strong>
        <button type="button" class="hg-icon-btn hg-compose-ok" id="hgComposeDone" aria-label="Готово" disabled><span aria-hidden="true">✓</span></button>
      </div>
      <button type="button" class="hg-compose-invite-cta" id="hgComposeInvite">${ICO.invite || ICO.userPlus || '+'} Пригласить в Хугинн</button>
      <div class="hg-compose-search-wrap">
        <span class="hg-compose-search-ico" aria-hidden="true">${ICO.search || '🔍'}</span>
        <input class="hg-search" id="hgComposeSearch" placeholder="Поиск" />
      </div>
      <div class="hg-compose-body">
        <div class="hg-compose-list" id="hgComposeList"><div class="hg-empty">Загрузка…</div></div>
        <div class="hg-compose-index" id="hgComposeIndex" aria-hidden="true"></div>
      </div>`;
    host.appendChild(el);
    const selected = new Set();
    const listEl = el.querySelector('#hgComposeList');
    const doneBtn = el.querySelector('#hgComposeDone');
    el.querySelector('#hgComposeClose').onclick = () => el.remove();
    el.querySelector('#hgComposeInvite').onclick = () => {
      el.remove();
      openInviteSheet();
    };

    function syncModeUi() {
      doneBtn.disabled = selected.size === 0;
      doneBtn.hidden = false;
    }
    syncModeUi();

    async function loadUsers(q) {
      let users = [];
      try {
        const qs = new URLSearchParams({ is_active: 'true', limit: '200' });
        if (q) qs.set('search', q);
        const data = await api('/api/users?' + qs.toString());
        users = data.users || data.items || (Array.isArray(data) ? data : []);
      } catch (_) {
        users = contactRowsFromChats().map((r) => ({ id: r.user_id, name: r.name, is_active: true }));
      }
      const me = myId();
      users = (users || [])
        .filter((u) => Number(u.id || u.user_id) !== Number(me))
        .filter(isWritableComposeUser);
      if (q) {
        const qq = String(q).toLowerCase();
        users = users.filter((u) => String(u.name || u.full_name || u.login || '').toLowerCase().includes(qq));
      }
      users.sort((a, b) => String(a.name || a.full_name || '').localeCompare(String(b.name || b.full_name || ''), 'ru'));
      let html = '';
      let last = '';
      for (const u of users) {
        const uid = u.id || u.user_id;
        const nm = u.name || u.full_name || u.login || ('User ' + uid);
        const letter = (nm.trim().charAt(0) || '#').toUpperCase();
        if (letter !== last) {
          last = letter;
          html += `<div class="hg-contact-letter">${esc(letter)}</div>`;
        }
        const on = selected.has(Number(uid));
        html += `<button type="button" class="hg-contact-row hg-compose-row${on ? ' is-selected' : ''}" data-uid="${uid}">
          <span class="hg-compose-check${on ? ' is-on' : ''}" aria-hidden="true"></span>
          <div class="hg-contact-av" style="background:${avatarGradient(nm)}">${esc(initials(nm))}</div>
          <div class="hg-contact-meta"><div class="hg-contact-name">${esc(nm)}</div>
          <div class="hg-contact-status">${esc(composeUserStatus(u))}</div></div>
        </button>`;
      }
      if (!users.length) {
        listEl.innerHTML = `<div class="hg-empty">${q ? 'Никого не найдено' : 'Нет доступных контактов'}</div>
          <button type="button" class="hg-compose-invite-cta" id="hgComposeInviteEmpty">${ICO.invite || '+'} Пригласить в Хугинн</button>`;
        const emptyInv = listEl.querySelector('#hgComposeInviteEmpty');
        if (emptyInv) emptyInv.onclick = () => { el.remove(); openInviteSheet(); };
      } else {
        listEl.innerHTML = html;
      }
      const idx = el.querySelector('#hgComposeIndex');
      if (idx) {
        const letters = [...new Set((users || []).map((u) => {
          const nm = u.name || u.full_name || u.login || '#';
          return (nm.trim().charAt(0) || '#').toUpperCase();
        }))].slice(0, 16);
        idx.innerHTML = letters.map((L) => `<span>${esc(L)}</span>`).join('');
      }
      listEl.querySelectorAll('.hg-compose-row').forEach((row) => {
        row.onclick = async () => {
          const uid = Number(row.getAttribute('data-uid'));
          // Только личный чат (группы убраны).
          try {
            const data = await api('/api/chat-groups/direct', { method: 'POST', body: { user_id: uid } });
            const chat = data.chat || data;
            el.remove();
            await ensureChatOpened(chat);
          } catch (e) {
            showToast(e.message || 'Не удалось открыть чат');
            loadUsers(el.querySelector('#hgComposeSearch').value);
          }
        };
      });
    }

    let t = null;
    el.querySelector('#hgComposeSearch').oninput = (e) => {
      clearTimeout(t);
      t = setTimeout(() => loadUsers(e.target.value), 180);
    };
    await loadUsers('');
  }

  /** In-chat message search (backend GET /:id/messages?search=). */
  async function openInChatSearch() {
    if (!state.chatId) return;
    clearFloats();
    const host = sheetHost();
    root.querySelectorAll('.hg-search-sheet').forEach((el) => el.remove());
    const el = document.createElement('div');
    el.className = 'hg-search-sheet hg-sheet hg-compose-sheet';
    el.setAttribute('data-role', 'card');
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-label', 'Поиск в чате');
    el.innerHTML = `
      <div class="hg-compose-head">
        <button type="button" class="hg-icon-btn hg-compose-x" id="hgSearchClose" aria-label="Закрыть"><span aria-hidden="true">✕</span></button>
        <strong>Поиск в чате</strong>
        <span style="width:32px"></span>
      </div>
      <div class="hg-compose-search-wrap">
        <span class="hg-compose-search-ico" aria-hidden="true">${ICO.search || '🔍'}</span>
        <input class="hg-search" id="hgSearchInput" placeholder="Найти сообщение" />
      </div>
      <div class="hg-compose-body"><div class="hg-compose-list" id="hgSearchResults"><div class="hg-empty">Введите запрос</div></div></div>`;
    host.appendChild(el);
    el.querySelector('#hgSearchClose').onclick = () => el.remove();
    const listEl = el.querySelector('#hgSearchResults');
    let t = null;
    const run = async (q) => {
      const query = String(q || '').trim();
      if (query.length < 2) { listEl.innerHTML = '<div class="hg-empty">Введите запрос</div>'; return; }
      try {
        const data = await api('/api/chat-groups/' + state.chatId + '/messages?search=' + encodeURIComponent(query) + '&limit=50');
        const msgs = data.messages || data.items || [];
        if (!msgs.length) { listEl.innerHTML = '<div class="hg-empty">Ничего не найдено</div>'; return; }
        listEl.innerHTML = msgs.map((m) => {
          const nm = m.user_name || m.name || 'Сообщение';
          return `<button type="button" class="hg-contact-row" data-mid="${m.id}">
            <div class="hg-contact-av" style="background:${avatarGradient(nm)}">${esc(initials(nm))}</div>
            <div class="hg-contact-meta"><div class="hg-contact-name">${esc(nm)}</div>
            <div class="hg-contact-status">${esc(humanizeDisplayText(m.message || '', m)).slice(0, 80)}</div></div>
          </button>`;
        }).join('');
        listEl.querySelectorAll('[data-mid]').forEach((row) => {
          row.onclick = () => {
            const mid = Number(row.getAttribute('data-mid'));
            el.remove();
            scrollToMessage(mid);
          };
        });
      } catch (e) {
        listEl.innerHTML = '<div class="hg-empty">' + esc(e.message || 'Ошибка поиска') + '</div>';
      }
    };
    el.querySelector('#hgSearchInput').oninput = (e) => {
      clearTimeout(t);
      t = setTimeout(() => run(e.target.value), 220);
    };
    setTimeout(() => { const inp = el.querySelector('#hgSearchInput'); if (inp) inp.focus(); }, 0);
  }

  function scrollToMessage(mid) {
    const box = root && root.querySelector('.hg-msgs');
    if (!box) return;
    const bubble = box.querySelector('.hg-bubble[data-mid="' + mid + '"]');
    if (!bubble) { showToast('Сообщение не в текущей ленте'); return; }
    try { bubble.scrollIntoView({ block: 'center' }); } catch (_) {}
    bubble.classList.add('is-highlight');
    setTimeout(() => bubble.classList.remove('is-highlight'), 1600);
  }

  /** Карточка участника «Инфо»: данные сотрудника из CRM (read-only модалка). */
  async function openMemberInfo(m) {
    clearFloats();
    const host = sheetHost();
    root.querySelectorAll('.hg-mediainfo-sheet').forEach((el) => el.remove());
    const nm = m.name || m.user_name || ('Участник ' + (m.user_id || m.id));
    const uid = Number(m.user_id || m.id) || null;
    const el = document.createElement('div');
    el.className = 'hg-mediainfo-sheet hg-sheet hg-compose-sheet';
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-label', 'Информация об участнике');
    el.innerHTML = `
      <div class="hg-compose-head">
        <button type="button" class="hg-icon-btn hg-compose-x" id="hgMemInfoClose" aria-label="Закрыть"><span aria-hidden="true">✕</span></button>
        <strong>Информация</strong>
        <span class="hg-icon-btn" aria-hidden="true"></span>
      </div>
      <div class="hg-compose-body">
        <div class="hg-member-info">
          <div class="hg-contact-av hg-member-info-av" style="background:${avatarGradient(nm)}">${esc(initials(nm))}</div>
          <div class="hg-member-info-name">${esc(nm)}</div>
          <div class="hg-member-info-role">${esc(m.role || 'участник')}</div>
        </div>
        <div class="hg-member-info-rows" id="hgMemInfoRows"><div class="hg-empty-s">Загрузка…</div></div>
      </div>`;
    host.appendChild(el);
    const close = () => el.remove();
    el.querySelector('#hgMemInfoClose').onclick = close;
    const rowsEl = el.querySelector('#hgMemInfoRows');
    let emp = null;
    if (uid) { try { const d = await api('/api/staff/employees/' + uid); emp = d.employee || d.user || d; } catch (_) { emp = null; } }
    const row = (k, v) => (v ? `<div class="hg-settings-kv"><span class="hg-settings-k">${esc(k)}</span><span class="hg-settings-v">${esc(String(v))}</span></div>` : '');
    const html = [
      row('Имя', (emp && (emp.full_name || emp.name)) || nm),
      row('Роль', (emp && emp.role_name) || m.role || 'участник'),
      row('Телефон', emp && (emp.phone || m.phone)),
      row('Email', emp && emp.email),
      row('Город', emp && emp.city),
      row('Должность', emp && emp.position)
    ].join('');
    rowsEl.innerHTML = html || '<div class="hg-empty-s">Дополнительных данных нет</div>';
  }

  /** Add members to a group chat (POST /:id/members). */
  async function openAddMembers(existing) {
    if (!state.chatId) return;
    clearFloats();
    const have = new Set((existing || []).map((m) => Number(m.user_id || m.id)));
    const host = sheetHost();
    root.querySelectorAll('.hg-addmem-sheet').forEach((el) => el.remove());
    const el = document.createElement('div');
    el.className = 'hg-addmem-sheet hg-sheet hg-compose-sheet';
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-label', 'Добавить участников');
    el.innerHTML = `
      <div class="hg-compose-head">
        <button type="button" class="hg-icon-btn hg-compose-x" id="hgAddMemClose" aria-label="Закрыть"><span aria-hidden="true">✕</span></button>
        <strong>Добавить</strong>
        <button type="button" class="hg-icon-btn hg-compose-ok" id="hgAddMemDone" aria-label="Готово" disabled><span aria-hidden="true">✓</span></button>
      </div>
      <div class="hg-compose-search-wrap">
        <span class="hg-compose-search-ico" aria-hidden="true">${ICO.search || '🔍'}</span>
        <input class="hg-search" id="hgAddMemSearch" placeholder="Поиск" />
      </div>
      <div class="hg-compose-body"><div class="hg-compose-list" id="hgAddMemList"><div class="hg-empty">Загрузка…</div></div></div>`;
    host.appendChild(el);
    el.querySelector('#hgAddMemClose').onclick = () => el.remove();
    const selected = new Set();
    const listEl = el.querySelector('#hgAddMemList');
    const doneBtn = el.querySelector('#hgAddMemDone');
    let candidates = [];
    try {
      const data = await api('/api/users?is_active=true&limit=200');
      candidates = (data.users || data.items || []).filter((u) => !have.has(Number(u.id || u.user_id)));
    } catch (_) { candidates = []; }
    const render = (q) => {
      const qq = String(q || '').toLowerCase().trim();
      const rows = candidates.filter((u) => !qq || String(u.name || u.login || '').toLowerCase().includes(qq));
      if (!rows.length) { listEl.innerHTML = '<div class="hg-empty">Никого не найдено</div>'; return; }
      listEl.innerHTML = rows.map((u) => {
        const uid = u.id || u.user_id;
        const nm = u.name || u.login || ('#' + uid);
        const on = selected.has(Number(uid));
        return `<button type="button" class="hg-contact-row hg-compose-row${on ? ' is-selected' : ''}" data-uid="${uid}">
          <span class="hg-compose-check${on ? ' is-on' : ''}" aria-hidden="true"></span>
          <div class="hg-contact-av" style="background:${avatarGradient(nm)}">${esc(initials(nm))}</div>
          <div class="hg-contact-meta"><div class="hg-contact-name">${esc(nm)}</div></div>
        </button>`;
      }).join('');
      listEl.querySelectorAll('.hg-compose-row').forEach((row) => {
        row.onclick = () => {
          const uid = Number(row.getAttribute('data-uid'));
          if (selected.has(uid)) selected.delete(uid); else selected.add(uid);
          doneBtn.disabled = selected.size === 0;
          render(el.querySelector('#hgAddMemSearch').value);
        };
      });
    };
    render('');
    el.querySelector('#hgAddMemSearch').oninput = (e) => render(e.target.value);
    doneBtn.onclick = async () => {
      const ids = [...selected];
      if (!ids.length) return;
      try {
        for (const uid of ids) {
          await api('/api/chat-groups/' + state.chatId + '/members', { method: 'POST', body: { user_id: uid } });
        }
        el.remove();
        showToast('Добавлено: ' + ids.length);
        await openChatProfile();
      } catch (e) {
        showToast(e.message || 'Не удалось добавить');
      }
    };
  }

  /** Compose and publish a story (POST /api/stories). */
  async function openStoryComposer() {
    clearFloats();
    const host = sheetHost();
    root.querySelectorAll('.hg-story-sheet').forEach((el) => el.remove());
    const el = document.createElement('div');
    el.className = 'hg-story-sheet hg-sheet hg-compose-sheet';
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-label', 'Новая история');
    el.innerHTML = `
      <div class="hg-sheet__header">
        <button type="button" class="hg-sheet__close" id="hgStoryClose" aria-label="Закрыть"><span aria-hidden="true">✕</span></button>
        <strong>История</strong>
      </div>
      <div class="hg-invite-fields">
        <input id="hgStoryFile" type="file" accept="image/*,video/*" hidden />
        <button type="button" class="hg-dropzone" id="hgStoryDrop" aria-label="Выбрать фото или видео">
          <span class="hg-dropzone-ico" aria-hidden="true">${ICO.upload || ICO.image || ICO.attach || '⬆'}</span>
          <span class="hg-dropzone-title">Нажмите, чтобы выбрать фото или видео</span>
          <span class="hg-dropzone-sub">Максимум 10 МБ</span>
        </button>
        <div class="hg-dropzone-preview" id="hgStoryPreview" hidden></div>
        <input id="hgStoryCaption" placeholder="Подпись (необязательно)" />
      </div>
      <button type="button" class="hg-invite-submit" id="hgStoryPublish" disabled>Опубликовать</button>`;
    host.appendChild(el);
    const fileInput = el.querySelector('#hgStoryFile');
    const drop = el.querySelector('#hgStoryDrop');
    const preview = el.querySelector('#hgStoryPreview');
    const publishBtn = el.querySelector('#hgStoryPublish');
    const captionInput = el.querySelector('#hgStoryCaption');

    const MAX_STORY_BYTES = 10 * 1024 * 1024;
    const hasPayload = () => !!((fileInput.files && fileInput.files[0]) || (captionInput.value || '').trim());
    const syncPublish = () => { publishBtn.disabled = !hasPayload(); };

    const renderPreview = () => {
      const file = fileInput.files && fileInput.files[0];
      if (!file) { preview.hidden = true; preview.innerHTML = ''; return; }
      const url = URL.createObjectURL(file);
      preview.hidden = false;
      preview.innerHTML = /^video\//.test(file.type)
        ? `<video src="${url}" muted playsinline></video>`
        : `<img src="${url}" alt="">`;
      preview.dataset.url = url;
    };
    const setFile = (file) => {
      if (file && file.size > MAX_STORY_BYTES) {
        showToast('Файл больше 10 МБ');
        return;
      }
      if (file) {
        try {
          const dt = new DataTransfer();
          dt.items.add(file);
          fileInput.files = dt.files;
        } catch (_) {}
      }
      renderPreview();
      syncPublish();
    };

    const openPicker = () => fileInput.click();
    drop.onclick = openPicker;
    fileInput.onchange = () => setFile(fileInput.files && fileInput.files[0]);
    captionInput.oninput = syncPublish;
    ['dragenter', 'dragover'].forEach((ev) => drop.addEventListener(ev, (e) => {
      e.preventDefault(); drop.classList.add('is-drag');
    }));
    ['dragleave', 'drop'].forEach((ev) => drop.addEventListener(ev, (e) => {
      e.preventDefault(); drop.classList.remove('is-drag');
    }));
    drop.addEventListener('drop', (e) => {
      const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (file) setFile(file);
    });

    el.querySelector('#hgStoryClose').onclick = () => el.remove();
    syncPublish();
    el.querySelector('#hgStoryPublish').onclick = async () => {
      const caption = (el.querySelector('#hgStoryCaption').value || '').trim();
      const file = fileInput.files && fileInput.files[0];
      if (!file && !caption) { showToast('Добавьте файл или подпись'); return; }
      const btn = el.querySelector('#hgStoryPublish');
      btn.disabled = true;
      try {
        let mediaUrl = null;
        if (file) {
          const fd = new FormData();
          fd.append('file', file, file.name || 'story');
          const up = await fetch('/api/chat-groups/upload', {
            method: 'POST',
            headers: { Authorization: 'Bearer ' + token() },
            body: fd
          });
          const upData = await up.json().catch(() => ({}));
          if (!up.ok) throw new Error(upData.error || 'Не удалось загрузить файл');
          mediaUrl = upData.url || upData.file_url || null;
        }
        await api('/api/stories', {
          method: 'POST',
          body: {
            content: caption || 'История',
            media_url: mediaUrl,
            media_type: mediaUrl ? (file && /^video\//.test(file.type) ? 'video' : 'image') : 'text'
          }
        });
        el.remove();
        showToast('История опубликована');
        loadStories().then(() => renderPanel());
      } catch (e) {
        showToast(e.message || 'Не удалось опубликовать');
        btn.disabled = false;
      }
    };
  }

  async function openChatProfile() {
    if (!state.chatId) return;
    clearFloats();
    root.querySelectorAll('.hg-compose-sheet,.hg-chat-profile,.hg-invite-sheet').forEach((el) => el.remove());
    const chat = state.chats.find((c) => Number(c.id) === Number(state.chatId)) || {};
    const title = displayChatName(chat);
    const host = sheetHost();
    const el = document.createElement('div');
    el.className = 'hg-chat-profile hg-sheet';
    el.setAttribute('data-role', 'card');
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-label', 'Профиль чата');
    const isGroup = isGroupChat(chat);
    const avUrl = chat.avatar_url || chat.photo_url || chat.image_url
      || (/офис\s*асгард/i.test(title) ? '/assets/img/huginn/office-asgard.png' : '');
    const avStyle = avUrl
      ? `background-image:url('${esc(avUrl)}');background-size:cover;background-position:center;background-color:transparent`
      : `background:${avatarGradient(title)}`;
    const avInner = avUrl ? '' : esc(initials(title));
    el.innerHTML = `
      <div class="hg-profile-head hg-profile-head--group">
        <button type="button" class="hg-icon-btn hg-profile-back" id="hgProfileClose" aria-label="Назад"><span class="hg-profile-back-chevron" aria-hidden="true">‹</span></button>
        <div class="hg-profile-av" style="${avStyle}">${avInner}</div>
        <div class="hg-profile-titles">
          <div class="hg-profile-name">${esc(title)}</div>
          <div class="hg-profile-sub" id="hgProfileSub">…</div>
        </div>
        <button type="button" class="hg-icon-btn hg-profile-more-gal hg-glass" id="hgProfileMoreGal" aria-label="Поиск" hidden>${ICO.search || '<span aria-hidden="true">🔍</span>'}</button>
        <div class="hg-profile-actions">
          <button type="button" class="hg-profile-act" id="hgProfileMute" aria-label="Без звука">
            <span class="hg-profile-act-ico">${ICO.bell || ICO.mute || '🔔'}</span><span>звук</span>
          </button>
          <button type="button" class="hg-profile-act" id="hgProfileSearch" aria-label="Поиск">
            <span class="hg-profile-act-ico">${ICO.search || '🔍'}</span><span>поиск</span>
          </button>
          <button type="button" class="hg-profile-act" id="hgProfileMore" aria-label="Ещё">
            <span class="hg-profile-act-ico">${ICO.more || '⋯'}</span><span>ещё</span>
          </button>
        </div>
      </div>
      ${!isGroup ? `<div class="hg-profile-segment hg-glass" data-role="segment" role="tablist">
        <button type="button" class="hg-profile-seg is-active" data-stab="publications">Публикации</button>
        <button type="button" class="hg-profile-seg" data-stab="archive">Архив</button>
      </div>` : ''}
      <div class="hg-profile-tabs" role="tablist">
        ${isGroup ? '<button type="button" class="hg-profile-tab is-active" data-stab="members">Участники</button>' : ''}
        <button type="button" class="hg-profile-tab" data-stab="media">Медиа</button>
        <button type="button" class="hg-profile-tab" data-stab="files">Файлы</button>
        <button type="button" class="hg-profile-tab" data-stab="voice">Голосовые</button>
        <button type="button" class="hg-profile-tab" data-stab="links">Ссылки</button>
      </div>
      <div class="hg-profile-body" id="hgProfileBody"><div class="hg-empty">Загрузка…</div></div>`;
    host.appendChild(el);
    el.querySelector('#hgProfileClose').onclick = () => el.remove();
    const searchBtn = el.querySelector('#hgProfileSearch');
    if (searchBtn) searchBtn.onclick = () => openInChatSearch();
    const openSoundMenu = () => {
      el.querySelectorAll('.hg-sound-menu').forEach((m) => m.remove());
      const menu = document.createElement('div');
      menu.className = 'hg-attach-menu hg-glass hg-sound-menu';
      menu.setAttribute('data-role', 'menu');
      menu.innerHTML = `<button type="button" data-mute="8h">${ICO.clock || '⏱'} Выключить на время…</button>
        <button type="button" data-mute="forever">${ICO.bellOff || ICO.mute || '🔇'} Выключить звук</button>
        <button type="button" data-mute="1d">${ICO.settings || '⚙'} Настроить</button>
        <button type="button" data-mute="off" class="is-danger">${ICO.bellOff || '🔕'} Выкл. уведомления</button>`;
      el.appendChild(menu);
      menu.querySelectorAll('[data-mute]').forEach((btn) => {
        btn.onclick = async () => {
          const mode = btn.getAttribute('data-mute');
          try {
            if (mode === 'off') {
              await api('/api/chat-groups/' + state.chatId + '/mute', { method: 'PUT', body: { until: null } });
              showToast('Звук включён');
            } else {
              const ms = mode === '1d' ? 24 * 3600 * 1000 : (mode === 'forever' ? 3650 * 24 * 3600 * 1000 : 8 * 3600 * 1000);
              const until = new Date(Date.now() + ms).toISOString();
              await api('/api/chat-groups/' + state.chatId + '/mute', { method: 'PUT', body: { until } });
              showToast(mode === 'forever' ? 'Звук выключен' : ('Без звука: ' + btn.textContent));
            }
          } catch (e) {
            showToast(e.message || 'Mute error');
          }
          menu.remove();
        };
      });
    };
    const openProfileMoreMenu = () => {
      const ch = state.chats.find((c) => Number(c.id) === Number(state.chatId)) || chat;
      const isFav = !!ch.is_favorite;
      el.querySelectorAll('.hg-profile-menu').forEach((m) => m.remove());
      const menu = document.createElement('div');
      menu.className = 'hg-attach-menu hg-glass hg-profile-menu';
      menu.setAttribute('data-role', 'menu');
      menu.innerHTML = `        <button type="button" data-a="favorite" class="${isFav ? 'is-active' : ''}">${isFav ? '★' : '☆'} ${isFav ? 'Убрать из избранного' : 'В избранное'}</button>
        <button type="button" data-a="sound">${ICO.bell || '🔔'} Звук…</button>
        <button type="button" data-a="search">${ICO.search || '🔍'} Поиск</button>
        <button type="button" data-a="leave" class="is-danger">${ICO.x || '✕'} Покинуть</button>`;
      el.appendChild(menu);
      menu.querySelector('[data-a="sound"]').onclick = () => { menu.remove(); openSoundMenu(); };
      menu.querySelector('[data-a="search"]').onclick = () => { menu.remove(); openInChatSearch(); };
      menu.querySelector('[data-a="favorite"]').onclick = async () => {
        menu.remove();
        if (!state.chatId) return;
        try {
          await api('/api/chat-groups/' + state.chatId, { method: 'PUT', body: { is_favorite: !isFav } });
          const ch = state.chats.find((c) => Number(c.id) === Number(state.chatId));
          if (ch) ch.is_favorite = !isFav;
          showToast(!isFav ? 'В избранном' : 'Убрано из избранного');
          renderPanel();
        } catch (e) { showToast(e.message || 'Не удалось'); }
      };
      menu.querySelector('[data-a="leave"]').onclick = async () => {
        menu.remove();
        if (!state.chatId) return;
        try {
          await api('/api/chat-groups/' + state.chatId + '/members/' + myId(), { method: 'DELETE' });
          showToast('Вы покинули чат');
          state.chats = state.chats.filter((c) => Number(c.id) !== Number(state.chatId));
          el.remove();
          closeChat();
        } catch (e) {
          showToast(e.message || 'Не удалось покинуть чат');
        }
      };
    };
    el.querySelector('#hgProfileMore').onclick = () => openProfileMoreMenu();
    const moreGal = el.querySelector('#hgProfileMoreGal');
    if (moreGal) moreGal.onclick = () => openInChatSearch();
    el.querySelector('#hgProfileMute').onclick = () => openSoundMenu();

    let shared = { media: [], files: [], links: [], voices: [] };
    let members = [];
    let activeProfileTab = isGroup ? 'members' : 'publications';
    const body = el.querySelector('#hgProfileBody');
    const syncProfileMeta = (tab) => {
      const sub = el.querySelector('#hgProfileSub');
      if (!sub) return;
      const nMem = members.length || chat.member_count || 0;
      const gallery = tab === 'media' || tab === 'files' || tab === 'voice' || tab === 'links'
        || tab === 'publications' || tab === 'archive';
      el.classList.toggle('is-media-gallery', gallery);
      const moreGalBtn = el.querySelector('#hgProfileMoreGal');
      if (moreGalBtn) moreGalBtn.hidden = !gallery;
      el.querySelectorAll('.hg-profile-tab[data-stab="members"]').forEach((b) => {
        b.style.display = gallery ? 'none' : '';
      });
      const seg = el.querySelector('.hg-profile-segment');
      if (seg) {
        const showSeg = !isGroup && (tab === 'publications' || tab === 'archive' || tab === 'media');
        seg.style.display = showSeg ? '' : 'none';
      }
      if (tab === 'media' || tab === 'publications') {
        const n = (shared.media || []).length;
        const nVid = (shared.media || []).filter((m) => m.message_type === 'video' || m.message_type === 'circle').length;
        const nPhoto = Math.max(0, n - nVid);
        sub.textContent = n
          ? (nVid ? (nPhoto + ' фото, ' + nVid + ' видео') : (n + ' фото'))
          : (isGroup ? ((nMem ? (nMem + ' участников') : '')) : peerFirstName(chat));
      } else if (tab === 'archive') {
        sub.textContent = 'Архив публикаций';
      } else if (tab === 'files') {
        const nFiles = (shared.files || []).filter((f) => {
          const t = String(f.message_type || '');
          if (t === 'image' || t === 'video' || t === 'circle' || t === 'voice') return false;
          const n = String(f.original_name || f.file_name || f.name || '');
          return !(/^seed-photo/i.test(n) || /\.(png|jpe?g|gif|webp)$/i.test(n));
        }).length;
        sub.textContent = nFiles + ' файлов';
      } else if (tab === 'voice') {
        sub.textContent = ((shared.voices || []).length || 0) + ' голосовых сообщений';
      } else if (tab === 'links') {
        sub.textContent = ((shared.links || []).length || 0) + ' ссылок';
      } else if (tab === 'members') {
        sub.textContent = nMem + ' участников';
      } else {
        sub.textContent = nMem + ' участников';
      }
    };
    const renderMediaGrid = (items, emptyLabel) => {
      body.innerHTML = items.length
        ? `<div class="hg-shared-grid">${items.map((m) =>
          `<button type="button" class="hg-shared-cell" data-src="${esc(m.file_url || m.url || '')}">
            ${m.message_type === 'circle' || m.message_type === 'video'
              ? `<video src="${esc(m.file_url || '')}" muted playsinline></video>`
              : `<img src="${esc(m.file_url || m.url || '')}" alt="" loading="eager" onerror="this.style.display='none';this.parentElement.style.background='color-mix(in srgb, var(--blue-l,#4A90D9) 55%, var(--bg3,#1C2130))'">`}
          </button>`).join('')}</div>`
        : `<div class="hg-empty">${esc(emptyLabel || 'Нет медиа')}</div>`;
      body.querySelectorAll('.hg-shared-cell').forEach((cell) => {
        cell.onclick = () => { const src = cell.getAttribute('data-src'); if (src) openLightbox(src); };
      });
    };
    const openMemberMenu = (m) => {
      el.querySelectorAll('.hg-member-menu').forEach((x) => x.remove());
      const nm = m.name || m.user_name || ('User ' + (m.user_id || m.id));
      const menu = document.createElement('div');
      menu.className = 'hg-attach-menu hg-glass hg-member-menu';
      menu.setAttribute('data-role', 'menu');
      menu.innerHTML = `<div class="hg-member-preview">
          <div class="hg-contact-av" style="background:${avatarGradient(nm)}">${esc(initials(nm))}</div>
          <div><strong>${esc(nm)}</strong><div class="hg-muted">${esc(m.role || 'участник')}</div></div>
        </div>
        <button type="button" data-a="msg">Написать</button>
        <button type="button" data-a="info">Инфо</button>
        <button type="button" data-a="tags">Метки…</button>
        <button type="button" data-a="kick" class="is-danger">Исключить</button>`;
      el.appendChild(menu);
      menu.querySelector('[data-a="msg"]').onclick = async () => {
        menu.remove();
        const uid = m.user_id || m.id;
        if (!uid) return;
        try {
          const data = await api('/api/chat-groups/direct', { method: 'POST', body: { user_id: uid } });
          el.remove();
          await openChat((data.chat || data).id);
        } catch (e) { showToast(e.message || 'Чат'); }
      };
      menu.querySelector('[data-a="info"]').onclick = () => { openMemberInfo(m); menu.remove(); };
      menu.querySelector('[data-a="tags"]').onclick = () => { openMemberTags(m, el); menu.remove(); };
      menu.querySelector('[data-a="kick"]').onclick = async () => {
        const uid = m.user_id || m.id;
        menu.remove();
        if (!uid || !state.chatId) return;
        try {
          await api('/api/chat-groups/' + state.chatId + '/members/' + uid, { method: 'DELETE' });
          showToast('Участник исключён');
          el.remove();
          await openChatProfile();
        } catch (err) {
          showToast(err.message || 'Не удалось исключить');
        }
      };
    };
    const renderTab = (tab) => {
      activeProfileTab = tab;
      el.querySelectorAll('.hg-profile-tab, .hg-profile-seg').forEach((b) => {
        b.classList.toggle('is-active', b.getAttribute('data-stab') === tab);
      });
      syncProfileMeta(tab === 'publications' || tab === 'archive' ? 'media' : tab);
      if (tab === 'publications' || tab === 'media') {
        renderMediaGrid(shared.media || [], tab === 'publications' ? 'Нет публикаций' : 'Нет медиа');
        return;
      }
      if (tab === 'archive') {
        renderMediaGrid([], 'Архив пуст');
        return;
      }
      if (tab === 'files') {
        const fmtSize = (n) => {
          const b = Number(n) || 0;
          if (b <= 0) return '0 Б';
          if (b < 1024) return b + ' Б';
          if (b < 1024 * 1024) return (Math.round((b / 1024) * 10) / 10) + ' Кб';
          return (Math.round((b / (1024 * 1024)) * 10) / 10) + ' Мб';
        };
        const fmtWhen = (iso) => {
          if (!iso) return '';
          try {
            const d = new Date(iso);
            if (Number.isNaN(d.getTime())) return '';
            return d.toLocaleString('ru-RU', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
          } catch (_) { return ''; }
        };
        const fileBadge = (name, mime) => {
          const n = String(name || '');
          const m = String(mime || '');
          if (/\.pdf$/i.test(n) || /pdf/i.test(m)) return '<span class="hg-file-badge is-pdf">pdf</span>';
          if (/\.docx?$/i.test(n) || /word|msword|officedocument\.word/i.test(m)) return '<span class="hg-file-badge is-doc">doc</span>';
          if (/\.xlsx?$/i.test(n) || /excel|spreadsheet/i.test(m)) return '<span class="hg-file-badge is-xls">xls</span>';
          if (/\.(zip|rar|7z)$/i.test(n) || /zip|rar/i.test(m)) return '<span class="hg-file-badge is-zip">zip</span>';
          if (/\.(png|jpe?g|gif|webp)$/i.test(n) || /^image\//i.test(m)) return '<span class="hg-file-badge is-img">img</span>';
          return `<span class="hg-file-badge is-generic">${ICO.file || '📄'}</span>`;
        };
        const items = (shared.files || []).filter((f) => {
          const t = String(f.message_type || '');
          if (t === 'image' || t === 'video' || t === 'circle' || t === 'voice') return false;
          const n = String(f.original_name || f.file_name || f.name || '');
          if (/^seed-photo/i.test(n) || /\.(png|jpe?g|gif|webp)$/i.test(n)) return false;
          return true;
        });
        body.innerHTML = items.length
          ? `<div class="hg-shared-list hg-glass" data-role="card">${items.map((f) => {
            const name = f.original_name || f.file_name || f.name || 'файл';
            const size = fmtSize(f.file_size || (f.metadata && f.metadata.file_size) || 0);
            const when = fmtWhen(f.created_at || f.sent_at || f.timestamp);
            const sub = [size, when].filter(Boolean).join(' • ');
            return `<a class="hg-shared-file" href="${esc(f.file_url || f.url || '#')}" target="_blank" rel="noopener">
              <span class="hg-shared-file-ico">${fileBadge(name, f.mime_type || f.mime)}</span>
              <span class="hg-shared-file-meta">
                <span class="hg-shared-file-name">${esc(name)}</span>
                <span class="hg-shared-file-sub">${esc(sub || 'файл')}</span>
              </span>
            </a>`;
          }).join('')}</div>`
          : '<div class="hg-empty">Нет файлов</div>';
        return;
      }
      if (tab === 'links') {
        const items = shared.links || [];
        body.innerHTML = items.length
          ? `<div class="hg-shared-list hg-glass" data-role="card">${items.map((l) => {
            const title = l.title || l.url || 'Ссылка';
            const host = (() => { try { return new URL(l.url).hostname; } catch (_) { return l.url || ''; } })();
            return `<a class="hg-shared-file" href="${esc(l.url)}" target="_blank" rel="noopener">
              <span class="hg-shared-file-ico"><span class="hg-file-badge is-generic">${ICO.globe || '🔗'}</span></span>
              <span class="hg-shared-file-meta">
                <span class="hg-shared-file-name">${esc(title)}</span>
                <span class="hg-shared-file-sub">${esc(host)}</span>
              </span>
            </a>`;
          }).join('')}</div>`
          : '<div class="hg-empty">Нет ссылок</div>';
        return;
      }
      if (tab === 'voice') {
        const items = shared.voices || [];
        body.innerHTML = items.length
          ? `<div class="hg-shared-list hg-glass" data-role="card">${items.map((v) => {
            const who = v.user_name || v.sender_name || v.name || 'Голос';
            const dur = v.file_duration || v.duration || '0:00';
            return `<button type="button" class="hg-shared-voice" data-src="${esc(v.file_url || '')}">
              <span class="hg-shared-file-ico hg-shared-voice-ico">${ICO.play || '▶'}</span>
              <span class="hg-shared-file-meta">
                <span class="hg-shared-file-name">${esc(who)}</span>
                <span class="hg-shared-file-sub">${esc(String(dur))}</span>
              </span>
            </button>`;
          }).join('')}</div>`
          : '<div class="hg-empty">Нет голосовых</div>';
        body.querySelectorAll('.hg-shared-voice').forEach((btn) => {
          btn.onclick = () => {
            const src = btn.getAttribute('data-src');
            if (!src) return;
            const a = new Audio(src);
            a.play().catch(() => {});
          };
        });
        return;
      }
      if (tab === 'members') {
        const addBtn = `<button type="button" class="hg-add-members" id="hgAddMembers">${ICO.userPlus || ICO.users || '+'} Добавить участников</button>`;
        body.innerHTML = addBtn + (members.length
          ? `<div class="hg-members-card hg-glass" data-role="card">${members.map((m, idx) => {
            const nm = m.name || m.user_name || ('User ' + (m.user_id || m.id));
            const role = String(m.role || 'участник').toLowerCase();
            const badge = /owner|владел/i.test(role) ? '<span class="hg-role-badge is-owner">владелец</span>'
              : /admin|админ/i.test(role) ? '<span class="hg-role-badge is-admin">админ</span>' : '';
            const online = !!(m.is_online || m.online || /в\s*сети/i.test(String(m.status || '')));
            const statusTxt = online
              ? 'в сети'
              : (m.last_seen_at ? ('был(а) ' + formatSeen(m.last_seen_at)) : 'был(а) недавно');
            return `<button type="button" class="hg-member-row" data-member-idx="${idx}">
              <div class="hg-contact-av" style="background:${avatarGradient(nm)}">${esc(initials(nm))}</div>
              <div class="hg-member-meta">
                <div class="hg-member-name">${esc(nm)}</div>
                <div class="hg-member-sub ${online ? 'is-online' : ''}">${esc(statusTxt)}</div>
              </div>
              ${badge}
            </button>`;
          }).join('')}</div>`
          : '<div class="hg-empty">Нет участников</div>');
        const add = body.querySelector('#hgAddMembers');
        if (add) add.onclick = () => openAddMembers(members);
        body.querySelectorAll('.hg-member-row').forEach((row) => {
          const idx = Number(row.getAttribute('data-member-idx'));
          row.onclick = () => openMemberMenu(members[idx] || {});
        });
      }
    };
    el.querySelectorAll('.hg-profile-tab, .hg-profile-seg').forEach((btn) => {
      btn.onclick = () => renderTab(btn.getAttribute('data-stab'));
    });
    renderTab(activeProfileTab);

    try {
      const detail = await api('/api/chat-groups/' + state.chatId);
      members = detail.members || [];
      if (detail.chat) {
        if (detail.chat.direct_user_name) chat.direct_user_name = detail.chat.direct_user_name;
        if (detail.chat.direct_user_id) chat.direct_user_id = detail.chat.direct_user_id;
        const nmEl = el.querySelector('.hg-profile-name');
        if (nmEl) nmEl.textContent = displayChatName(detail.chat);
      }
    } catch (_) { /* keep peer subtitle from initial renderTab */ }
    try {
      const sh = await api('/api/chat-groups/' + state.chatId + '/shared');
      if (sh && (sh.media || sh.files || sh.links || sh.voices)) shared = sh;
    } catch (_) {}
    renderTab(activeProfileTab);
  }

  /**
   * Viewer историй с полным жестовым набором (P0 аудита, ТЗ §2.6):
   *  - тап справа/слева → следующая/предыдущая история (в пределах чужих);
   *  - удержание → пауза (таймер и видео останавливаются);
   *  - swipe вниз → закрыть, swipe влево/вправо → переключение;
   *  - прогресс-бары с авто-переходом (5s для фото, длительность для видео).
   */
  async function openStoryViewer(storyId) {
    const all = (state.stories || []).slice();
    let idx = all.findIndex((s) => Number(s.id) === Number(storyId));
    if (idx < 0) return;
    clearFloats();
    root.querySelectorAll('.hg-story-viewer').forEach((el) => el.remove());
    const el = document.createElement('div');
    el.className = 'hg-story-viewer';
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-label', 'История');
    document.body.appendChild(el);

    let barTimer = null;
    let rafId = null;
    let paused = false;
    let startTs = 0;
    let elapsed = 0;

    const story = () => all[idx];
    const durMs = () => {
      const s = story();
      const media = s.media_url || s.file_url || s.image_url;
      const isVideo = s.media_type === 'video' || /\.(mp4|webm|mov)(\?|$)/i.test(String(media || ''));
      return isVideo ? 15000 : 5000;
    };

    const stopTimers = () => {
      if (barTimer) { clearTimeout(barTimer); barTimer = null; }
      if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
    };

    const markViewed = () => {
      const s = story();
      try {
        api('/api/chat-groups/stories/' + s.id + '/view', { method: 'POST', body: {} });
        s.viewed = true;
        const railBtn = root.querySelector('[data-story="' + s.id + '"]');
        if (railBtn) railBtn.classList.remove('is-unread');
      } catch (_) {}
    };

    const render = () => {
      stopTimers();
      const s = story();
      const media = s.media_url || s.file_url || s.image_url;
      const isVideo = s.media_type === 'video' || /\.(mp4|webm|mov)(\?|$)/i.test(String(media || ''));
      const bars = all.map((_, i) => `<i class="hg-story-bar${i < idx ? ' is-done' : ''}${i === idx ? ' is-active' : ''}"><b></b></i>`).join('');
      el.innerHTML = `
        <div class="hg-story-bars">${bars}</div>
        <button type="button" class="hg-story-viewer-close" aria-label="Закрыть">${ICO.close || '✕'}</button>
        <div class="hg-story-viewer-meta">${esc(s.user_name || 'Story')}</div>
        <div class="hg-story-nav hg-story-nav-prev" aria-hidden="true"></div>
        <div class="hg-story-nav hg-story-nav-next" aria-hidden="true"></div>
        <div class="hg-story-viewer-body">
          ${media
            ? (isVideo
              ? `<video src="${esc(media)}" autoplay playsinline></video>`
              : `<img src="${esc(media)}" alt="">`)
            : `<div class="hg-story-viewer-text">${esc(s.caption || s.text || 'История')}</div>`}
        </div>`;

      el.querySelector('.hg-story-viewer-close').onclick = (e) => { e.stopPropagation(); close(); };

      const vid = el.querySelector('video');
      const total = () => (vid && vid.duration && isFinite(vid.duration) ? vid.duration * 1000 : durMs());
      const bar = () => el.querySelector('.hg-story-bar.is-active b');

      const tick = () => {
        if (paused) return;
        const passed = elapsed + (performance.now() - startTs);
        const pct = Math.min(100, (passed / total()) * 100);
        const b = bar();
        if (b) b.style.width = pct + '%';
        if (pct >= 100) { next(); return; }
        rafId = requestAnimationFrame(tick);
      };

      const begin = () => {
        startTs = performance.now();
        if (vid) { try { if (paused) vid.pause(); else vid.play().catch(() => {}); } catch (_) {} }
        rafId = requestAnimationFrame(tick);
      };

      // Тап-зоны: левая треть — назад, правая треть — вперёд, центр — пауза/плей.
      const prevZone = el.querySelector('.hg-story-nav-prev');
      const nextZone = el.querySelector('.hg-story-nav-next');
      prevZone.onclick = (e) => { e.stopPropagation(); prev(); };
      nextZone.onclick = (e) => { e.stopPropagation(); next(); };

      // Удержание (>180мс) → пауза; короткий тап → пауза/продолжить.
      const body = el.querySelector('.hg-story-viewer-body');
      const pausePlayback = () => {
        if (paused) return;
        paused = true;
        elapsed += performance.now() - startTs;
        if (vid) { try { vid.pause(); } catch (_) {} }
        if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
      };
      const resumePlayback = () => {
        if (!paused) return;
        paused = false;
        startTs = performance.now();
        if (vid) { try { vid.play().catch(() => {}); } catch (_) {} }
        rafId = requestAnimationFrame(tick);
      };
      let pressTimer = null;
      let longPressed = false;
      body.addEventListener('pointerdown', () => {
        longPressed = false;
        clearTimeout(pressTimer);
        pressTimer = setTimeout(() => { longPressed = true; pausePlayback(); }, 180);
      });
      body.addEventListener('pointerup', () => {
        clearTimeout(pressTimer);
        if (longPressed) { resumePlayback(); return; }
        // Короткий тап по центру — переключить паузу.
        if (paused) resumePlayback(); else pausePlayback();
      });
      body.addEventListener('pointercancel', () => { clearTimeout(pressTimer); if (paused) resumePlayback(); });

      // Свайпы: вниз — закрыть; влево/вправо — переключение.
      let sx = 0, sy = 0, tracking = false;
      body.addEventListener('touchstart', (e) => {
        const t = e.touches && e.touches[0]; if (!t) return;
        sx = t.clientX; sy = t.clientY; tracking = true;
      }, { passive: true });
      body.addEventListener('touchend', (e) => {
        if (!tracking) return; tracking = false;
        const t = (e.changedTouches && e.changedTouches[0]) || null;
        if (!t) return;
        const dx = t.clientX - sx, dy = t.clientY - sy;
        if (Math.abs(dy) > 60 && Math.abs(dy) > Math.abs(dx)) {
          if (dy > 0) close();
          return;
        }
        if (Math.abs(dx) > 50) { if (dx < 0) next(); else prev(); }
      }, { passive: true });

      if (vid) {
        vid.addEventListener('loadedmetadata', begin, { once: true });
        setTimeout(begin, 60);
      } else {
        begin();
      }
      markViewed();
    };

    const next = () => {
      if (idx < all.length - 1) { idx += 1; render(); }
      else close();
    };
    const prev = () => {
      if (idx > 0) { idx -= 1; render(); }
      else { elapsed = 0; render(); }
    };
    const close = () => {
      stopTimers();
      el.remove();
      document.removeEventListener('keydown', onKey);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') close();
      else if (e.key === 'ArrowRight') next();
      else if (e.key === 'ArrowLeft') prev();
    };
    document.addEventListener('keydown', onKey);
    el.onclick = (e) => { if (e.target === el) close(); };
    render();
  }

  /** «На линии» — presence peers, not Instagram stories */
  function renderPresenceStrip() {
    const box = root.querySelector('#hgPresence');
    if (!box) return;
    const onlinePeers = [];
    const seen = new Set();
    state.chats.forEach((c) => {
      const members = c.members || [];
      members.forEach((m) => {
        const uid = m.user_id || m.id;
        if (!uid || Number(uid) === Number(myId()) || seen.has(Number(uid))) return;
        const p = state.presence[uid];
        if (p && p.online) {
          seen.add(Number(uid));
          onlinePeers.push({
            user_id: uid,
            name: m.name || m.full_name || c.name || 'Коллега',
            chat_id: c.id
          });
        }
      });
      if (c.peer_user_id && state.presence[c.peer_user_id] && state.presence[c.peer_user_id].online) {
        if (!seen.has(Number(c.peer_user_id))) {
          seen.add(Number(c.peer_user_id));
          onlinePeers.push({
            user_id: c.peer_user_id,
            name: c.name || 'Коллега',
            chat_id: c.id
          });
        }
      }
    });
    // Fallback: recent chat peers (compact), label «На линии».
    // Prefer the global presence map (presence/all) so users with no open chat
    // are still visible; fall back to chat rows only when nobody is online.
    let items = [];
    const dir = state.contactsDirectory || [];
    if (Array.isArray(dir) && dir.length) {
      items = dir
        .filter((u) => u.online)
        .slice(0, 8)
        .map((u) => ({ user_id: u.user_id, name: u.name, chat_id: u.chat_id || 0 }));
    }
    if (!items.length) items = onlinePeers.slice(0, 8);
    if (!items.length) {
      items = state.chats.filter((c) => !c.is_mimir).slice(0, 6).map((c) => ({
        user_id: c.peer_user_id || c.direct_user_id || c.id,
        name: c.name || 'Чат',
        chat_id: c.id,
        soft: true
      }));
    }
    if (!items.length) {
      const wrap = root.querySelector('#hgPresenceWrap');
      if (wrap) wrap.hidden = true;
      box.innerHTML = '';
      return;
    }
    const wrap = root.querySelector('#hgPresenceWrap');
    if (wrap) wrap.hidden = false;
    box.innerHTML = items.map((p) => {
      const nm = p.name || 'Коллега';
      return `<button type="button" class="hg-presence-item" data-pcid="${p.chat_id || ''}" data-puid="${p.user_id}" title="${esc(nm)}">
        <div class="hg-presence-av${!p.soft ? ' is-online' : ''}" style="background:${avatarGradient(nm)}">${esc(initials(nm))}</div>
        <span class="hg-presence-label">${esc((nm || '').split(/\s+/)[0] || '—')}</span>
      </button>`;
    }).join('');
    box.querySelectorAll('[data-pcid]').forEach((el) => {
      el.onclick = async () => {
        const cid = Number(el.getAttribute('data-pcid'));
        if (cid > 0) { openChat(cid); return; }
        const uid = Number(el.getAttribute('data-puid'));
        if (uid > 0) {
          try {
            const data = await api('/api/chat-groups/direct', { method: 'POST', body: { user_id: uid } });
            await ensureChatOpened(data.chat || data, { direct_user_id: uid, direct_user_name: el.getAttribute('title') });
          } catch (e) { showToast(e.message || 'Не удалось открыть чат'); }
        }
      };
    });
  }

  function renderChatList(q) {
    const box = root.querySelector('#hgList');
    if (!box) return;
    // Keep row DOM stable during SSE/presence refreshes. Replacing every row
    // on every event caused flicker, restarted visual states and lost scroll anchors.
    // Search and intentional filtering still redraw when the displayed IDs change.
    const query = (q || '').toLowerCase().trim();
    // Honest state: if the list failed to load (e.g. guest 403), say so instead
    // of pretending the user has no chats.
    if (state.chatsError && !(state.chats && state.chats.length)) {
      box.innerHTML = state.chatsError === 'auth'
        ? `<div class="hg-empty"><div class="hg-empty-t">Сессия истекла</div><div class="hg-empty-s">Войдите заново</div></div>`
        : `<div class="hg-empty"><div class="hg-empty-t">Не удалось загрузить чаты</div><div class="hg-empty-s">Проверьте соединение и обновите</div></div>`;
      return;
    }
    let rows = state.chats.filter((c) => !query || String(c.name || '').toLowerCase().includes(query));
    // Групповые чаты не нужны (решение заказчика). Личные переписки и чат с
    // Мимиром остаются — Мимир доступен именно из чата (в тап-баре его нет).
    rows = rows.filter((c) => !c.is_group);
    if (!rows.length) {
      box.innerHTML = emptyListHtml(query ? 'search' : 'empty', q);
      const cta = box.querySelector('#hgEmptyNew');
      if (cta) cta.onclick = () => { openComposeSheet(); };
      return;
    }
    const rowHtml = (c) => {
      const draft = loadDraft(c.id) || (c._seedDraft ? String(c.last_message || '') : '');
      const rawPrev = c.last_message || c.last_message_text || '';
      const prevType = c.last_message_type || (
        /фото|image/i.test(rawPrev) ? 'image'
          : /файл|file|document|📄/i.test(rawPrev) ? 'file'
            : 'text'
      );
      let prev = humanizeDisplayText(rawPrev, { message_type: prevType });
      if (prevType === 'image' && !/📷/.test(prev)) prev = '📷 ' + (prev || 'Фото');
      else if ((prevType === 'file' || prevType === 'document') && !/📄/.test(prev)) prev = '📄 ' + (prev || 'Файл');
      else if (prevType === 'video' && !/🎬/.test(prev)) prev = '🎬 ' + (prev || 'Видео');
      else if (prevType === 'voice') prev = '🎤 ' + (prev || 'Голосовое');
      const cname = displayChatName(c);
      const t = c.last_message_at
        ? new Date(c.last_message_at).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
        : '';
      const unread = Number(c.unread_count) || 0;
      const muted = c.muted_until && new Date(c.muted_until).getTime() > Date.now();
      const pinned = !!(c.is_pinned || c.pinned_at);
      const mineLast = Number(c.last_message_user_id) === Number(myId());
      const peerId = c.peer_user_id || c.direct_user_id;
      const online = !!(peerId && ((c.is_online === true) || (state.presence[peerId] && state.presence[peerId].online)));
      const readCls = (c.last_message_is_read || c.last_read) ? ' is-read' : '';
      const ticks = (!unread && mineLast && !draft) ? `<span class="hg-ticks${readCls}">✓✓</span>` : '';
      // Honest last-seen for direct chats (contacts/header already show it; here
      // only when there is no message preview, to avoid noise on a busy chat).
      const seenIso = (peerId && !isGroupChat(c))
        ? (c.direct_user_last_seen_at || (state.presence[peerId] && state.presence[peerId].last_seen_at) || null)
        : null;
      const seenHtml = (!online && seenIso && !draft && !rawPrev)
        ? `<span class="hg-chat-seen">был(а) ${esc(formatSeen(seenIso))}</span>`
        : '';
      const prevHtml = draft
        ? `<span class="hg-draft">Черновик: </span>${esc(draft)}`
        : `${ticks}${esc(prev)}${seenHtml}`;
      const peerAv = c.peer_avatar || c.avatar_url || c.direct_user_avatar || '';
      const avStyle = peerAv
        ? avatarStyle(peerAv, cname)
        : (c._seedColor ? `background:${c._seedColor}` : avatarStyle('', cname));
      const avText = peerAv ? '' : esc(initials(cname));
      const pinIco = pinned ? `<span class="hg-chat-icons" title="Закреплён">${ICO.pin || ''}</span>` : '';
      const muteIco = muted ? `<span class="hg-chat-icons" title="Без звука">${ICO.mute || ICO['volume-x'] || ''}</span>` : '';
      const selected = state.selectedChatIds.has(Number(c.id));
      const check = state.listEditMode
        ? `<span class="hg-chat-check${selected ? ' is-on' : ''}" aria-hidden="true"></span>`
        : '';
      return `<button type="button" class="hg-chat-row${Number(c.id) === Number(state.chatId) ? ' is-active' : ''}${selected ? ' is-selected' : ''}${state.listEditMode ? ' is-edit' : ''}" data-cid="${c.id}">
        ${check}
        <div class="hg-chat-av${online ? ' is-online' : ''}" style="${avStyle}">${avText}</div>
        <div class="hg-chat-name">${esc(cname)}${muteIco}</div>
        <div class="hg-chat-time">${pinIco}${esc(t)}</div>
        <div class="hg-chat-prev${unread ? ' is-unread' : ''}">${prevHtml}</div>
        ${unread > 0 ? `<span class="hg-badge${muted ? ' is-muted' : ''}">${unread > 99 ? '99+' : unread}</span>` : '<span></span>'}
      </button>`;
    };
    const pinnedRows = rows.filter((c) => !!(c.is_pinned || c.pinned_at));
    const ordinary = rows.filter((c) => !(c.is_pinned || c.pinned_at));
    let html = '';
    if (pinnedRows.length) {
      html += `<div class="hg-pinned-block" data-role="pinned">
        <div class="hg-pinned-label">Закреплённые</div>
        ${pinnedRows.map(rowHtml).join('')}
      </div>`;
    }
    if (ordinary.length) {
      if (pinnedRows.length) html += `<div class="hg-list-sep" aria-hidden="true"></div>`;
      html += ordinary.map(rowHtml).join('');
    }
    // Preserve the list node/scroll position and existing row elements when only
    // message previews, timestamps, unread counters or presence have changed.
    // This avoids re-running row entrance/gesture setup on every SSE event.
    const renderSignature = rows.map((chat) => String(chat.id)).join(',');
    const previousSignature = box.getAttribute('data-render-signature');
    if (previousSignature !== renderSignature || box.innerHTML === '') {
      box.innerHTML = html;
      box.setAttribute('data-render-signature', renderSignature);
      box.querySelectorAll('[data-cid]').forEach((el) => {
        el.onclick = () => {
          if (Date.now() < (el._hgGestureSuppressUntil || 0)) return;
          const cid = Number(el.getAttribute('data-cid'));
          if (state.listEditMode) {
            if (state.selectedChatIds.has(cid)) state.selectedChatIds.delete(cid);
            else state.selectedChatIds.add(cid);
            renderPanel();
            return;
          }
          openChat(cid);
        };
        wireChatRowSwipe(el);
      });
    } else {
      // IDs and ordering are unchanged: patch only row contents/classes in place.
      // Retain each row DOM node and its gesture listeners while applying fresh state.
      const nextRows = new Map();
      const nextDoc = document.createElement('div');
      nextDoc.innerHTML = html;
      nextDoc.querySelectorAll('[data-cid]').forEach((el) => nextRows.set(el.getAttribute('data-cid'), el));
      box.querySelectorAll('[data-cid]').forEach((current) => {
        const next = nextRows.get(current.getAttribute('data-cid'));
        if (!next) return;
        if (current.className !== next.className) current.className = next.className;
        if (current.innerHTML !== next.innerHTML) current.innerHTML = next.innerHTML;
      });
      // Update separators/pinned block labels only when row ordering is unchanged.
      const currentStructure = Array.from(box.children).map((el) => el.className).join('|');
      const nextStructure = Array.from(nextDoc.children).map((el) => el.className).join('|');
      if (currentStructure !== nextStructure) {
        // Structural grouping changed (e.g. pinned state) so replace the list once.
        cleanupChatRowGestures(box);
        box.innerHTML = html;
        box.querySelectorAll('[data-cid]').forEach((el) => {
          el.onclick = () => {
            if (Date.now() < (el._hgGestureSuppressUntil || 0)) return;
            const cid = Number(el.getAttribute('data-cid'));
            if (state.listEditMode) {
              if (state.selectedChatIds.has(cid)) state.selectedChatIds.delete(cid);
              else state.selectedChatIds.add(cid);
              renderPanel();
              return;
            }
            openChat(cid);
          };
          wireChatRowSwipe(el);
        });
      }
    }
    syncRailBadge();
  }

  function closeChatPeek() {
    if (!root) return;
    const peek = root.querySelector('.hg-peek-backdrop');
    if (peek) {
      peek.classList.add('is-closing');
      setTimeout(() => peek.remove(), 180);
    }
  }

  function openChatPeek(chat) {
    if (!root || !chat) return;
    closeChatPeek();
    const raw = chat.last_message || chat.last_message_text || '';
    const type = chat.last_message_type || 'text';
    const preview = humanizeDisplayText(raw, { message_type: type });
    const name = displayChatName(chat);
    const avatar = chat.peer_avatar || chat.avatar_url || chat.direct_user_avatar || '';
    const backdrop = document.createElement('div');
    backdrop.className = 'hg-peek-backdrop';
    backdrop.innerHTML = `
      <section class="hg-peek-card" role="dialog" aria-modal="true" aria-label="Предварительный просмотр чата">
        <button type="button" class="hg-peek-close" aria-label="Закрыть">×</button>
        <div class="hg-peek-head">
          <div class="hg-chat-av hg-peek-avatar" style="${avatar ? avatarStyle(avatar, name) : avatarStyle('', name)}">${avatar ? '' : esc(initials(name))}</div>
          <div class="hg-peek-title-wrap"><div class="hg-peek-title">${esc(name)}</div><div class="hg-peek-sub">${Number(chat.unread_count) ? esc(String(chat.unread_count)) + ' непрочитанных' : 'Предварительный просмотр'}</div></div>
        </div>
        <div class="hg-peek-message"><div class="hg-peek-message-label">Последнее сообщение</div><div class="hg-peek-message-text">${esc(preview || 'Пока нет сообщений')}</div></div>
        <button type="button" class="hg-peek-open">Открыть чат</button>
      </section>`;
    backdrop.addEventListener('click', (event) => {
      if (event.target === backdrop) closeChatPeek();
    });
    backdrop.querySelector('.hg-peek-close').onclick = closeChatPeek;
    backdrop.querySelector('.hg-peek-open').onclick = () => {
      closeChatPeek();
      openChat(Number(chat.id));
    };
    root.appendChild(backdrop);
    requestAnimationFrame(() => backdrop.classList.add('is-open'));
  }

  /**
   * Direction-aware row gestures: right = archive, left = existing delete flow,
   * long press = preview. In-range/vertical movement remains native scrolling.
   */
  function wireChatRowSwipe(row) {
    if (!row || row._hgSwipe) return;
    row._hgSwipe = true;

    const TRIG = HG_SWIPE_TRIGGER_PX;
    const MAX_OFFSET = HG_SWIPE_MAX_PX;
    let gesture = null;
    let longPressTimer = 0;
    let returnTimer = 0;
    let documentTracking = false;

    let action = row.parentElement && row.parentElement.querySelector(':scope > .hg-swipe-action');
    if (!action) {
      action = document.createElement('div');
      action.className = 'hg-swipe-action';
      action.setAttribute('aria-hidden', 'true');
      row.parentElement.insertBefore(action, row);
    }

    const clearLongPress = () => {
      if (longPressTimer) clearTimeout(longPressTimer);
      longPressTimer = 0;
    };
    const stopTracking = () => {
      if (!documentTracking) return;
      document.removeEventListener('pointermove', onMove, true);
      document.removeEventListener('pointerup', onUp, true);
      document.removeEventListener('pointercancel', onCancel, true);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('blur', onWindowBlur);
      documentTracking = false;
    };
    const startTracking = () => {
      if (documentTracking) return;
      // Document capture keeps tracking if the pointer leaves the row and is
      // removed immediately at each terminal state, including blur/unmount.
      document.addEventListener('pointermove', onMove, { passive: true, capture: true });
      document.addEventListener('pointerup', onUp, { passive: true, capture: true });
      document.addEventListener('pointercancel', onCancel, { passive: true, capture: true });
      document.addEventListener('visibilitychange', onVisibilityChange);
      window.addEventListener('blur', onWindowBlur);
      documentTracking = true;
    };
    const resetRow = (animate = true) => {
      if (returnTimer) clearTimeout(returnTimer);
      returnTimer = 0;
      row.classList.remove('hg-swipe-active');
      if (animate) row.classList.add('hg-swipe-returning');
      else row.classList.remove('hg-swipe-returning');
      row.style.transform = '';
      row.style.removeProperty('--hg-swipe-progress');
      action.classList.remove('is-archive', 'is-delete', 'is-visible');
      action.textContent = '';
      action.style.opacity = '';
      if (animate) {
        returnTimer = setTimeout(() => {
          row.classList.remove('hg-swipe-returning');
          returnTimer = 0;
        }, 220);
      }
    };
    const paint = (dx) => {
      const offset = Math.max(-MAX_OFFSET, Math.min(MAX_OFFSET, dx));
      row.classList.add('hg-swipe-active');
      row.classList.remove('hg-swipe-returning');
      if (returnTimer) clearTimeout(returnTimer);
      returnTimer = 0;
      row.style.transform = 'translate3d(' + offset + 'px,0,0)';
      row.style.setProperty('--hg-swipe-progress', String(Math.min(1, Math.abs(offset) / TRIG)));
      action.classList.toggle('is-archive', offset > 0);
      action.classList.toggle('is-delete', offset < 0);
      action.textContent = offset > 0 ? 'Архив' : (offset < 0 ? 'Удалить' : '');
      action.style.opacity = String(Math.min(1, Math.abs(offset) / 48));
    };

    const runAction = async (s) => {
      if (row._hgActionPending) return;
      row._hgActionPending = true;
      try {
        const chat = state.chats.find((c) => Number(c.id) === s.cid);
        if (!chat) {
          resetRow(true);
          return;
        }
        haptic('medium');
        if (s.dx > 0) {
          await api('/api/chat-groups/' + s.cid + '/archive', { method: 'PUT', body: { archive: true } });
          state.chats = state.chats.filter((c) => Number(c.id) !== s.cid);
          showToast('Чат архивирован');
        } else {
          if (!(await hgConfirm({ title: 'Удалить чат?', body: displayChatName(chat), okText: 'Удалить', danger: true }))) {
            resetRow(true);
            return;
          }
          await api('/api/chat-groups/' + s.cid, { method: 'DELETE' });
          state.chats = state.chats.filter((c) => Number(c.id) !== s.cid);
          showToast('Чат удалён');
        }
        renderPanel();
      } catch (err) {
        resetRow(true);
        showToast(err.message || 'Не удалось выполнить действие');
      } finally {
        row._hgActionPending = false;
      }
    };

    const cancelGesture = (suppressClick = true, animate = true) => {
      clearLongPress();
      gesture = null;
      stopTracking();
      if (suppressClick) row._hgGestureSuppressUntil = Date.now() + 400;
      resetRow(animate);
    };

    const onDown = (e) => {
      if (e.isPrimary === false) return;
      if (state.listEditMode || row._hgActionPending || (e.pointerType === 'mouse' && e.button !== 0)) return;
      if (e.target.closest('button:not(.hg-chat-row), a, input, textarea, select')) return;
      if (gesture) cancelGesture(true, false);
      // A fresh pointer sequence must not inherit click suppression from an old scroll.
      row._hgGestureSuppressUntil = 0;
      clearLongPress();
      resetRow(false);

      const cid = Number(row.getAttribute('data-cid'));
      gesture = {
        id: e.pointerId,
        x: e.clientX,
        y: e.clientY,
        lastX: e.clientX,
        lastY: e.clientY,
        dx: 0,
        dy: 0,
        mode: 'pending',
        cid,
        peeked: false
      };
      startTracking();
      longPressTimer = setTimeout(() => {
        if (!gesture || gesture.id !== e.pointerId || gesture.mode !== 'pending') return;
        const chat = state.chats.find((c) => Number(c.id) === cid);
        if (!chat) return;
        longPressTimer = 0;
        gesture.mode = 'peek';
        gesture.peeked = true;
        row._hgGestureSuppressUntil = Date.now() + 700;
        openChatPeek(chat);
      }, HG_LONG_PRESS_MS);
    };

    const onMove = (e) => {
      if (!gesture || gesture.id !== e.pointerId) return;
      const dx = e.clientX - gesture.x;
      const dy = e.clientY - gesture.y;
      gesture.lastX = e.clientX;
      gesture.lastY = e.clientY;
      gesture.dx = dx;
      gesture.dy = dy;

      if (Math.max(Math.abs(dx), Math.abs(dy)) >= HG_PEEK_MOVE_SLOP_PX) clearLongPress();
      if (gesture.mode === 'peek' || gesture.mode === 'vertical' || gesture.mode === 'cancelled') return;

      if (gesture.mode === 'pending') {
        const axis = classifyHgGestureAxis(dx, dy);
        if (!axis) return;
        clearLongPress();
        if (axis === 'x') {
          gesture.mode = 'horizontal';
        } else {
          // Let native scrolling/inertia handle vertical and ambiguous movement.
          gesture.mode = axis;
          cancelGesture(true, true);
          return;
        }
      }
      if (gesture && gesture.mode === 'horizontal') paint(dx);
    };

    const onUp = (e) => {
      if (!gesture || gesture.id !== e.pointerId) return;
      const s = gesture;
      s.lastX = e.clientX;
      s.lastY = e.clientY;
      s.dx = e.clientX - s.x;
      s.dy = e.clientY - s.y;
      if (s.mode === 'pending') {
        const axis = classifyHgGestureAxis(s.dx, s.dy);
        if (axis === 'x') s.mode = 'horizontal';
        else if (axis) s.mode = axis;
      }
      clearLongPress();
      gesture = null;
      stopTracking();

      if (s.mode === 'peek' || s.peeked) {
        row._hgGestureSuppressUntil = Date.now() + 700;
        resetRow(false);
        return;
      }

      const moved = Math.max(Math.abs(s.dx), Math.abs(s.dy)) >= HG_PEEK_MOVE_SLOP_PX;
      const horizontalAtRelease = Math.abs(s.dx) > Math.abs(s.dy) * 1.12;
      if (s.mode === 'horizontal' && Math.abs(s.dx) >= TRIG && horizontalAtRelease) {
        row._hgGestureSuppressUntil = Date.now() + 700;
        // Keep the row revealed while the real API/confirmation is pending.
        // Successful refresh removes it; cancellation or failure animates it home.
        runAction(s);
      } else {
        if (moved || s.mode === 'horizontal' || s.mode === 'vertical' || s.mode === 'cancelled') {
          row._hgGestureSuppressUntil = Date.now() + 400;
        }
        resetRow(true);
      }
    };

    const onCancel = (e) => {
      if (!gesture || gesture.id !== e.pointerId) return;
      cancelGesture(true, true);
    };
    const onLostCapture = (e) => {
      if (!gesture || gesture.id !== e.pointerId) return;
      cancelGesture(true, true);
    };
    const onWindowBlur = () => {
      if (gesture) cancelGesture(true, true);
      else stopTracking();
    };
    const onVisibilityChange = () => {
      if (document.hidden && gesture) cancelGesture(true, true);
    };
    const onContextMenu = (e) => {
      e.preventDefault();
    };

    row.addEventListener('pointerdown', onDown, { passive: true });
    row.addEventListener('lostpointercapture', onLostCapture, { passive: true });
    row.addEventListener('contextmenu', onContextMenu);

    row._hgSwipeCleanup = () => {
      clearLongPress();
      gesture = null;
      stopTracking();
      if (returnTimer) clearTimeout(returnTimer);
      returnTimer = 0;
      resetRow(false);
      row.removeEventListener('pointerdown', onDown);
      row.removeEventListener('lostpointercapture', onLostCapture);
      row.removeEventListener('contextmenu', onContextMenu);
      row._hgSwipe = false;
      row._hgSwipeCleanup = null;
    };
  }

  /** Contacts source: full Huginn directory (all active users), not just chats. */
  async function loadContactsDirectory() {
    try {
      const data = await api('/api/chat-groups/directory');
      state.contactsDirectory = data.users || [];
    } catch (_) {
      state.contactsDirectory = state.contactsDirectory || [];
    }
    return state.contactsDirectory;
  }

  /* ══════════════════════════════════════════════════════════════════════
     V504: справочник контактов — три раздела (офис / рабочие / контрагенты).
     Данные разделов «рабочие» и «контрагенты» приходят из /api/contacts.
     Офис остаётся на прежнем источнике (chat-groups/directory), чтобы НЕ
     ломать существующее поведение: левый клик = чат, правый = звонки/чат.
     ══════════════════════════════════════════════════════════════════════ */

  const CONTACT_KINDS = [
    ['office', 'Офис'],
    ['crew', 'Рабочие'],
    ['contractor', 'Контрагенты']
  ];

  function contactsSegmentsHtml() {
    // Счётчики — из того же источника, что и строки списка. Раньше офис считался
    // по state.contactsDirectory (все аккаунты Хугинна, включая полевых рабочих),
    // поэтому в шапке висело 93 при 26 строках в списке.
    return `<div class="hg-contact-segs" role="tablist" aria-label="Раздел контактов">` +
      CONTACT_KINDS.map(([k, label]) => {
        const active = state.contactsKind === k;
        const n = (state.contactsData[k] || []).length;
        return `<button type="button" class="hg-contact-seg${active ? ' is-active' : ''}"
            data-seg="${k}" role="tab" aria-selected="${active}">${esc(label)}${n ? `<span class="hg-contact-seg-n">${n}</span>` : ''}</button>`;
      }).join('') + `</div>`;
  }

  /** Загрузка раздела из /api/contacts. Все три раздела — один источник. */
  async function loadContactsKind(kind, force) {
    if (!force && Array.isArray(state.contactsData[kind])) return state.contactsData[kind];
    state.contactsLoading = true;
    try {
      const data = await api('/api/contacts?kind=' + encodeURIComponent(kind) + '&limit=500');
      state.contactsData[kind] = data.items || [];
    } catch (e) {
      state.contactsData[kind] = state.contactsData[kind] || [];
      showToast(e.message || 'Не удалось загрузить контакты');
    } finally {
      state.contactsLoading = false;
    }
    return state.contactsData[kind];
  }

  /** Аватар-инициалы для внешних контактов (без картинки). */
  function externalContactAvatar(item) {
    const nm = item.name || 'Контакт';
    return `<div class="hg-contact-av" style="background:${avatarGradient(nm)}">${esc(initials(nm))}</div>`;
  }

  function contactRowsFromChats() {
    const dir = state.contactsDirectory;
    if (Array.isArray(dir) && dir.length) {
      return dir
        .filter((u) => Number(u.user_id) !== Number(myId()))
        .map((u) => ({
          user_id: u.user_id,
          name: u.name || 'Контакт',
          chat_id: u.chat_id || 0,
          online: !!u.online,
          last_seen_at: u.last_seen_at || null,
          is_huginn_guest: !!u.is_huginn_guest,
          has_huginn: u.has_huginn !== false,
          avatar_url: u.avatar_url || null
        }));
    }
    const map = new Map();
    state.chats.forEach((c) => {
      const members = c.members || [];
      if (members.length) {
        members.forEach((m) => {
          const uid = m.user_id || m.id;
          if (!uid || Number(uid) === Number(myId()) || map.has(Number(uid))) return;
          map.set(Number(uid), {
            user_id: uid,
            name: m.name || m.full_name || displayChatName(c) || 'Контакт',
            chat_id: c.id
          });
        });
      } else if (c.peer_user_id || c.direct_user_id) {
        const uid = c.peer_user_id || c.direct_user_id;
        if (!map.has(Number(uid))) {
          map.set(Number(uid), {
            user_id: uid,
            name: displayChatName(c) || c.direct_user_name || 'Контакт',
            chat_id: c.id
          });
        }
      }
    });
    return [...map.values()].sort((a, b) => String(a.name).localeCompare(String(b.name), 'ru'));
  }

  /** Contacts rendered INSIDE the chat list (tab «Контакты»), Telegram-like. */
  function renderContactsInline(listEl) {
    if (!listEl) return;
    const q = (state.contactsQ || '').toLowerCase().trim();
    const dir = state.contactsDirectory || [];
    if (!dir.length) { listEl.innerHTML = '<div class="hg-empty">Загрузка…</div>'; return; }
    let rows = contactRowsFromChats();
    if (q) rows = rows.filter((r) => String(r.name || '').toLowerCase().includes(q));
    rows = rows.slice().sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'ru'));
    if (!rows.length) {
      listEl.innerHTML = emptyListHtml(q ? 'search' : 'empty', state.contactsQ);
      return;
    }
    let lastLetter = '';
    let html = '';
    for (const r of rows) {
      const nm = humanizeChatName(r.name);
      const letter = (nm.trim().charAt(0) || '#').toUpperCase();
      if (letter !== lastLetter) {
        lastLetter = letter;
        html += `<div class="hg-contact-letter">${esc(letter)}</div>`;
      }
      const p = state.presence[r.user_id];
      const isOnline = r.online != null ? r.online : !!(p && p.online);
      const seen = r.last_seen_at || (p && p.last_seen_at);
      const statusTxt = isOnline ? 'в сети' : (seen ? ('был(а) ' + formatSeen(seen)) : 'не в сети');
      const hasChat = Number(r.chat_id) > 0;
      // «Есть в Хугинне» (не рабочий/не бот, либо гость) → можно написать;
      // остальным (field/без аккаунта) — только пригласить.
      const canWrite = r.has_huginn !== false || hasChat;
      if (!canWrite) {
        html += `<button type="button" class="hg-contact-row is-invite" data-invite-uid="${r.user_id}" data-invite-name="${esc(nm)}">
          <div class="hg-contact-av" style="background:${avatarGradient(nm)}">${esc(initials(nm))}</div>
          <div class="hg-contact-meta">
            <div class="hg-contact-name">${esc(nm)}</div>
            <div class="hg-contact-status"><span class="hg-status-dot is-off"></span>ещё не в Хугинне</div>
          </div>
          <span class="hg-contact-invite">Пригласить</span>
        </button>`;
        continue;
      }
      html += `<button type="button" class="hg-contact-row" data-cid="${r.chat_id || ''}" data-uid="${r.user_id}">
        <div class="hg-contact-av" style="${r.avatar_url ? avatarStyle(r.avatar_url, nm) : `background:${avatarGradient(nm)}`}">${r.avatar_url ? '' : esc(initials(nm))}</div>
        <div class="hg-contact-meta">
          <div class="hg-contact-name">${esc(nm)}</div>
          <div class="hg-contact-status"><span class="hg-status-dot ${isOnline ? 'is-online' : 'is-off'}"></span>${esc(statusTxt)}</div>
        </div>
      </button>`;
    }
    listEl.innerHTML = html;
    listEl.querySelectorAll('.hg-contact-row.is-invite').forEach((el) => {
      const uid = Number(el.getAttribute('data-invite-uid'));
      // ПКМ и по «ещё не в Хугинне»: можно позвонить, если номер есть в CRM.
      el.oncontextmenu = (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        openContactMenu(uid, ev.clientX, ev.clientY);
      };
      attachContactLongPress(el, (x, y) => openContactMenu(uid, x, y));
      el.onclick = () => openInviteSheet({ name: el.getAttribute('data-invite-name') });
    });
    listEl.querySelectorAll('.hg-contact-row:not(.is-invite)').forEach((el) => {
      const uidAttr = Number(el.getAttribute('data-uid'));
      // Правая кнопка мыши: компактное меню «Позвонить через Mango / Позвонить в Huginn / Открыть чат».
      el.oncontextmenu = (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        openContactMenu(uidAttr, ev.clientX, ev.clientY);
      };
      // Тач-экраны: правого клика нет — долгое нажатие даёт то же меню.
      // Короткий тап остаётся прежним (чат / приглашение).
      attachContactLongPress(el, (x, y) => openContactMenu(uidAttr, x, y));
      el.onclick = async () => {
        const cid = Number(el.getAttribute('data-cid'));
        const uid = uidAttr;
        if (cid > 0) { openChat(cid); return; }
        if (uid > 0) {
          try {
            const data = await api('/api/chat-groups/direct', { method: 'POST', body: { user_id: uid } });
            const row = (state.contactsDirectory || []).find((u) => Number(u.user_id) === uid);
            await ensureChatOpened(data.chat || data, {
              direct_user_id: uid,
              direct_user_name: (row && row.name) || null,
              name: (row && row.name) || null
            });
          } catch (e) {
            showToast(e.message || 'Не удалось открыть чат');
          }
        }
      };
    });
  }

  /** Телефоны из карточки: первичный + добавленные (state.contactsExtra). */
  function externalPhones(item) {
    const base = Array.isArray(item.phones) ? item.phones.slice() : [];
    const extra = state.contactsExtra[item.id];
    if (Array.isArray(extra)) {
      for (const p of extra) {
        if (!base.some((b) => String(b.phone) === String(p.phone))) base.push(p);
      }
    }
    return base;
  }

  /**
   * Список раздела «Рабочие» / «Контрагенты». Группировка по буквам, как в
   * остальных разделах. Клик по строке открывает карточку контакта.
   * @param {HTMLElement} listEl
   * @param {'crew'|'contractor'} kind
   * @param {Array} [prefiltered] уже отфильтрованный список (поиск)
   */
  function renderExternalContacts(listEl, kind, prefiltered) {
    if (!listEl) return;
    const rows = Array.isArray(prefiltered)
      ? prefiltered
      : (Array.isArray(state.contactsData[kind]) ? state.contactsData[kind] : []);
    if (!rows.length) {
      const q = (state.contactsQ || '').trim();
      listEl.innerHTML = `<div class="hg-empty">${q ? (ICO.search || '') : (ICO.inbox || ICO.empty || '')}
        <h3>${q ? 'Ничего не найдено' : 'Пока пусто'}</h3>
        <p>${q
          ? `По запросу «${esc(q)}» никого нет`
          : (kind === 'crew' ? 'В дружине пока нет рабочих' : 'У контрагентов не заполнены контактные лица')}</p>
      </div>`;
      return;
    }
    let lastLetter = '';
    let html = '';
    for (const it of rows) {
      const nm = humanizeChatName(it.name);
      const letter = (nm.trim().charAt(0) || '#').toUpperCase();
      if (letter !== lastLetter) {
        lastLetter = letter;
        html += `<div class="hg-contact-letter" data-letter-head="${esc(letter)}">${esc(letter)}</div>`;
      }
      const phones = externalPhones(it);
      const sub = [it.position, phones[0] && phones[0].phone].filter(Boolean).join(' · ');
      html += `<button type="button" class="hg-contact-row hg-contact-row--ext" data-ext-id="${esc(it.id)}" data-ext-kind="${esc(kind)}">
        ${externalContactAvatar(it)}
        <div class="hg-contact-meta">
          <div class="hg-contact-name">${esc(nm)}</div>
          <div class="hg-contact-status">${esc(sub || it.organization || '—')}</div>
        </div>
        ${phones.length ? `<span class="hg-contact-call" data-ext-call="${esc(it.id)}" role="button" aria-label="Позвонить">${ICO.phone || '📞'}</span>` : ''}
      </button>`;
    }
    listEl.innerHTML = html;
  }

  /** Правое меню для рабочего / контрагента: звонок по номеру + карточка. */
  function openExternalContactMenu(item, x, y) {
    if (!item) return;
    clearFloats();
    const phones = externalPhones(item);
    const items = [];
    if (phones.length) {
      items.push(`<button type="button" data-cm="mango">${ICO.phone || '📞'}<span>Позвонить через Mango</span></button>`);
    }
    items.push(`<button type="button" data-cm="card">${ICO.user || '👤'}<span>Карточка контакта</span></button>`);
    if (!items.length) return;

    const el = document.createElement('div');
    el.className = 'hg-float hg-glass';
    el.setAttribute('data-role', 'menu');
    el.innerHTML = `<div class="hg-float-head">${esc(humanizeChatName(item.name))}${phones[0] ? ' · ' + esc(phones[0].phone) : ''}</div>
      <div class="hg-float-actions">${items.join('')}</div>`;
    placeFloat(el, x, y);
    el.onclick = (e) => {
      const btn = e.target.closest('[data-cm]');
      if (!btn) return;
      const a = btn.getAttribute('data-cm');
      clearFloats();
      if (a === 'mango') { callExternalByPhone(phones[0].phone, item.name); return; }
      if (a === 'card') { openContactCard(item); }
    };
  }

  /** Звонок по номеру без users.id: софтфон, иначе серверный путь Mango. */
  async function callExternalByPhone(phone, name) {
    const num = String(phone || '').trim();
    if (!num) { showToast('У контакта не заполнен номер'); return; }
    const P = window.AsgardPhone;
    if (P && (P.outboundAsk || P.outbound)) {
      try {
        const dial = P.outboundAsk || P.outbound;
        const r = await dial.call(P, num);
        if (r && r.cancelled) return;
        if (r && r.via === 'webrtc') { showToast('Звонок ' + (name || '') + ' — в браузере'); return; }
        if (r && (r.via === 'mobile' || r.via === 'gsm')) {
          showToast('Звонок ' + (name || '') + ' — примите на телефоне');
          return;
        }
        showToast('Звонок ' + (name || ''));
        return;
      } catch (e) {
        showToast(e.message || 'Не удалось позвонить');
        return;
      }
    }
    showToast('Софтфон недоступен — позвоните с телефона: ' + num);
  }

  /** Карточка контакта: все номера по отдельности, почта, доп. поля. */
  function openContactCard(item) {
    if (!item) return;
    clearFloats();
    const phones = externalPhones(item);
    const fields = Array.isArray(item.fields) ? item.fields : [];
    const isExt = item.kind !== 'office';
    const rowsHtml = phones.length
      ? phones.map((p, i) => `
        <div class="hg-cc-row">
          <span class="hg-cc-k">${i === 0 ? 'Телефон' : 'Телефон ' + (i + 1)}</span>
          <a class="hg-cc-v hg-cc-tel" href="tel:${esc(String(p.phone).replace(/[^\d+]/g, ''))}">${esc(p.phone)}</a>
          <button type="button" class="hg-cc-call" data-cc-call="${esc(p.phone)}" aria-label="Позвонить ${esc(p.phone)}">${ICO.phone || '📞'}</button>
          ${isExt && p.id ? `<button type="button" class="hg-cc-del" data-cc-del="${esc(p.id)}" aria-label="Удалить номер">${ICO.close || '✕'}</button>` : ''}
        </div>`).join('')
      : `<div class="hg-cc-row"><span class="hg-cc-k">Телефон</span><span class="hg-cc-v hg-cc-empty">не указан</span></div>`;

    const el = document.createElement('div');
    el.className = 'hg-sheet hg-contact-card';
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-label', 'Карточка контакта');
    el.innerHTML = `
      <div class="hg-cc-head">
        ${externalContactAvatar(item)}
        <div class="hg-cc-id">
          <div class="hg-cc-name">${esc(humanizeChatName(item.name))}</div>
          ${item.position ? `<div class="hg-cc-pos">${esc(item.position)}</div>` : ''}
          ${item.organization ? `<div class="hg-cc-org">${esc(item.organization)}</div>` : ''}
        </div>
        <button type="button" class="hg-cc-close" data-cc-close aria-label="Закрыть">${ICO.close || '✕'}</button>
      </div>
      <div class="hg-cc-fields">${rowsHtml}
        <div class="hg-cc-row">
          <span class="hg-cc-k">Почта</span>
          ${item.email
            ? `<a class="hg-cc-v" href="mailto:${esc(item.email)}">${esc(item.email)}</a>`
            : `<span class="hg-cc-v hg-cc-empty">не указана</span>`}
        </div>
        ${fields.map(([k, v]) => `<div class="hg-cc-row"><span class="hg-cc-k">${esc(k)}</span><span class="hg-cc-v">${esc(v)}</span></div>`).join('')}
      </div>
      <div class="hg-cc-actions">
        ${phones.length ? `<button type="button" class="hg-cc-btn is-primary" data-cc-call="${esc(phones[0].phone)}">Позвонить</button>` : ''}
        ${isExt ? `<button type="button" class="hg-cc-btn" data-cc-add="${esc(item.id)}">Добавить номер</button>` : ''}
        ${isExt && canDeleteContacts() ? `<button type="button" class="hg-cc-btn is-danger" data-cc-remove="${esc(item.id)}">Удалить контакт</button>` : ''}
      </div>`;
    // Карточку монтируем в hg-sheets-host: там уже выстроены слои (z-index 4000)
    // и pointer-events для шторок. Прямой appendChild в root оставлял карточку
    // под .hg-rail — клики по кнопкам уходили «сквозь» неё в список.
    (sheetHost() || root || document.body).appendChild(el);

    el.querySelector('[data-cc-close]').onclick = () => el.remove();
    el.querySelectorAll('[data-cc-call]').forEach((btn) => {
      btn.onclick = () => callExternalByPhone(btn.getAttribute('data-cc-call'), item.name);
    });
    el.querySelectorAll('[data-cc-del]').forEach((btn) => {
      btn.onclick = async () => {
        const id = btn.getAttribute('data-cc-del');
        const ok = await hgConfirm({
          title: 'Удалить номер?',
          body: 'Номер пропадёт из карточки. Данные самого контакта останутся.',
          okText: 'Удалить',
          danger: true
        });
        if (!ok) return;
        try {
          await api('/api/contacts/phones/' + id, { method: 'DELETE' });
          removePhoneFromState(item, id);
          el.remove();
          openContactCard(item);
          renderContactsPanel(panelRef(), { keepFocus: true });
        } catch (e) {
          showToast(e.message || 'Не удалось удалить номер');
        }
      };
    });
    const addBtn = el.querySelector('[data-cc-add]');
    if (addBtn) addBtn.onclick = () => openAddPhoneSheet(item);
    const rmBtn = el.querySelector('[data-cc-remove]');
    if (rmBtn) rmBtn.onclick = () => {
      showToast('Удаление контакта доступно офис-менеджеру и директорам');
    };
  }

  /** Локально убираем номер, чтобы карточка обновилась без перезагрузки. */
  function removePhoneFromState(item, phoneId) {
    const list = state.contactsExtra[item.id];
    if (Array.isArray(list)) {
      state.contactsExtra[item.id] = list.filter((p) => String(p.id) !== String(phoneId));
    }
    const row = (state.contactsData[item.kind] || []).find((r) => r.id === item.id);
    if (row && Array.isArray(row.phones)) {
      row.phones = row.phones.filter((p) => String(p.id) !== String(phoneId));
    }
  }

  /** Шторка «добавить ещё один номер». */
  function openAddPhoneSheet(item) {
    clearFloats();
    const el = document.createElement('div');
    el.className = 'hg-sheet hg-confirm-sheet';
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-label', 'Добавить номер');
    el.innerHTML = `
      <div class="hg-confirm-title">Добавить номер</div>
      <div class="hg-confirm-body">${esc(humanizeChatName(item.name))}</div>
      <input type="tel" class="hg-confirm-input" inputmode="tel" placeholder="+7 900 000-00-00" />
      <input type="text" class="hg-confirm-input" placeholder="Подпись (необязательно)" />
      <div class="hg-confirm-actions">
        <button type="button" class="hg-confirm-btn" data-cancel>Отмена</button>
        <button type="button" class="hg-confirm-btn is-primary" data-ok>Добавить</button>
      </div>`;
    (sheetHost() || root || document.body).appendChild(el);
    const [phoneInp, labelInp] = el.querySelectorAll('input');
    el.querySelector('[data-cancel]').onclick = () => el.remove();
    el.querySelector('[data-ok]').onclick = async () => {
      const phone = String(phoneInp.value || '').trim();
      if (!phone) { phoneInp.focus(); return; }
      try {
        const body = { phone, label: String(labelInp.value || '').trim() || null };
        if (item.kind === 'contractor') body.source = item.source;
        const res = await api(`/api/contacts/${item.kind}/${encodeURIComponent(item.ref_id)}/phones`, {
          method: 'POST', body
        });
        const added = res.phone || {};
        if (!state.contactsExtra[item.id]) state.contactsExtra[item.id] = [];
        state.contactsExtra[item.id].push({ id: added.id, phone: added.phone, label: added.label, source: 'extra' });
        const row = (state.contactsData[item.kind] || []).find((r) => r.id === item.id);
        if (row) {
          row.phones = (row.phones || []).concat([{ id: added.id, phone: added.phone, label: added.label, source: 'extra' }]);
        }
        el.remove();
        openContactCard(item);
        renderContactsPanel(panelRef(), { keepFocus: true });
        showToast('Номер добавлен');
      } catch (e) {
        showToast(e.message || 'Не удалось добавить номер');
      }
    };
  }

  /** Панель дока (карточка открывается поверх неё). */
  function panelRef() {
    return root && root.querySelector('#hgPanel');
  }

  /**
   * Контекстное меню контакта (ПКМ). Набор действий зависит от данных:
   *   в Huginn + есть номер → Mango + Huginn + чат (без «Пригласить»);
   *   в Huginn, без номера  → Huginn + чат;
   *   нет в Huginn + номер  → Mango + «Пригласить»;
   *   нет в Huginn, без номера → только «Пригласить».
   */
  function openContactMenu(uid, x, y) {
    if (!uid) return;
    clearFloats();
    const row = (state.contactsDirectory || []).find((u) => Number(u.user_id) === uid) || {};
    const nm = humanizeChatName(row.name || 'Контакт');
    const phone = row.phone || null;
    const hasHuginn = row.has_huginn !== false;
    const canChat = hasHuginn || Number(row.chat_id) > 0;

    const items = [];
    if (phone) {
      items.push(`<button type="button" data-cm="mango">${ICO.phone || '📞'}<span>Позвонить через Mango</span></button>`);
    }
    if (hasHuginn) {
      items.push(`<button type="button" data-cm="huginn">${ICO.phone || '📞'}<span>Позвонить в Huginn</span></button>`);
    }
    if (canChat) {
      items.push(`<button type="button" data-cm="chat">${ICO.compose || '💬'}<span>Открыть чат</span></button>`);
    }
    if (!hasHuginn) {
      items.push(`<button type="button" data-cm="invite">${ICO.invite || ICO.userPlus || '➕'}<span>Пригласить</span></button>`);
    }
    // V504: карточка контакта. Существующие пункты и их условия не меняются —
    // новый пункт только добавляется в конец списка.
    items.push(`<button type="button" data-cm="card">${ICO.user || '👤'}<span>Карточка контакта</span></button>`);
    if (!items.length) return;

    const el = document.createElement('div');
    el.className = 'hg-float hg-glass';
    el.setAttribute('data-role', 'menu');
    el.innerHTML = `<div class="hg-float-head">${esc(nm)}${phone ? ' · ' + esc(phone) : ''}</div>
      <div class="hg-float-actions">${items.join('')}</div>`;
    placeFloat(el, x, y);
    el.onclick = async (e) => {
      const btn = e.target.closest('[data-cm]');
      if (!btn || btn.disabled) return;
      const a = btn.getAttribute('data-cm');
      clearFloats();
      if (a === 'mango') { callContactViaMango(uid, nm); return; }
      if (a === 'huginn') {
        try {
          if (window.HuginnCall && HuginnCall.start) await HuginnCall.start('audio');
        } catch (err) { showToast(err.message || 'Не удалось позвонить в Huginn'); }
        return;
      }
      if (a === 'invite') { openInviteSheet({ name: nm }); return; }
      if (a === 'card') {
        // Офисный контакт: берём полные данные из справочника /api/contacts,
        // чтобы в карточке были должность, отдел и все номера. Если запрос
        // не удался — показываем минимум из directory (поведение не падает).
        const dirRow = (state.contactsDirectory || []).find((u) => Number(u.user_id) === uid) || {};
        const fallback = {
          id: 'office:' + uid,
          kind: 'office',
          ref_id: String(uid),
          name: dirRow.name || nm,
          position: '',
          organization: '',
          email: '',
          phones: phone ? [{ phone }] : [],
          fields: []
        };
        api('/api/contacts?kind=office&limit=500')
          .then((res) => {
            const full = (res && res.items || []).find((it) => String(it.ref_id) === String(uid));
            openContactCard(full || fallback);
          })
          .catch(() => openContactCard(fallback));
        return;
      }
      if (a === 'chat') {
        const cid = Number(row.chat_id);
        if (cid > 0) { openChat(cid); return; }
        try {
          const data = await api('/api/chat-groups/direct', { method: 'POST', body: { user_id: uid } });
          await ensureChatOpened(data.chat || data, { direct_user_id: uid, direct_user_name: row.name });
        } catch (err) { showToast(err.message || 'Не удалось открыть чат'); }
      }
    };
  }

  /** Звонок контакту: всегда сначала из браузера (WebRTC), GSM — только как fallback. */
  async function callContactViaMango(uid, nm) {
    const row = (state.contactsDirectory || []).find((u) => Number(u.user_id) === uid) || {};
    const phone = row.phone;
    if (!phone) { showToast('У контакта не заполнен номер в CRM'); return; }
    const P = window.AsgardPhone;
    if (P && (P.outboundAsk || P.outbound)) {
      try {
        // Спрашиваем канал: иначе при неготовом SIP звонок молча уходил
        // на мобильный оператора («сначала мне, потом клиенту»).
        const dial = P.outboundAsk || P.outbound;
        const r = await dial.call(P, phone, { hint: nm || '' });
        if (r && r.cancelled) return;
        if (r && r.via === 'webrtc') { showToast('Звонок ' + (nm || '') + ' — в браузере'); return; }
        if (r && (r.via === 'mobile' || r.via === 'gsm')) {
          showToast('Звонок ' + (nm || '') + ' — примите на телефоне');
          return;
        }
        showToast('Звонок ' + (nm || ''));
        return;
      } catch (e) {
        showToast(e.message || 'Не удалось позвонить');
        return;
      }
    }
    // Нет софтфона на странице — серверный путь.
    try {
      const r = await api('/api/chat-groups/contacts/' + uid + '/call', { method: 'POST' });
      showToast('Звонок ' + (nm || '') + (r && r.via === 'gsm' ? ' — примите на телефоне' : ''));
    } catch (e) {
      showToast(e.message || 'Не удалось позвонить');
    }
  }

  /** A3: меню сортировки контактов; выбор сохраняется в localStorage. */
  function openContactSortMenu() {
    clearFloats();
    const host = sheetHost();
    root.querySelectorAll('.hg-sort-sheet').forEach((el) => el.remove());
    const cur = state.contactsSort || 'name';
    const opts = [
      ['name', 'По имени'],
      ['online', 'По онлайну'],
      ['date', 'По дате']
    ];
    const el = document.createElement('div');
    el.className = 'hg-sheet hg-sort-sheet';
    el.setAttribute('role', 'menu');
    el.innerHTML = `<div class="hg-confirm-title">Сортировка</div>` + opts.map(([k, label]) =>
      `<button type="button" class="hg-sort-row${k === cur ? ' is-active' : ''}" data-sort="${k}">
        <span>${esc(label)}</span>${k === cur ? '<span aria-hidden="true">✓</span>' : ''}
      </button>`).join('');
    (root || host).appendChild(el);
    el.querySelectorAll('[data-sort]').forEach((btn) => {
      btn.onclick = () => {
        state.contactsSort = btn.getAttribute('data-sort');
        try { localStorage.setItem('hg_contacts_sort', state.contactsSort); } catch (_) {}
        el.remove();
        renderPanel();
      };
    });
  }

  async function renderContactsPanel(panel, opts) {
    // opts.keepFocus — не пересоздавать шапку/поле поиска (иначе ввод теряет
    // фокус после первой буквы: panel.innerHTML перерисовывался целиком).
    const keepFocus = !!(opts && opts.keepFocus);
    const q = (state.contactsQ || '').toLowerCase().trim();
    // V504: раздел «Рабочие» / «Контрагенты» — отдельный экран списка и карточки.
    // Офис рендерится прежним кодом ниже без изменений.
    if (state.contactsKind !== 'office') {
      return renderExternalContactsPanel(panel, { keepFocus });
    }
    if (!state.contactsDirectory || !state.contactsDirectory.length) {
      if (!keepFocus) panel.innerHTML = '<div class="hg-empty">Загрузка…</div>';
      await loadContactsDirectory();
    }
    // V504: источник строк — список графика офиса из /api/contacts (26 человек),
    // а не directory (94 аккаунта, включая полевых рабочих). Признаки «есть
    // чат / есть Хугинн / онлайн» берём из directory по user_id, поэтому
    // прежнее поведение кликов сохраняется.
    if (!Array.isArray(state.contactsData.office)) {
      if (!keepFocus) panel.innerHTML = '<div class="hg-empty">Загрузка…</div>';
      await loadContactsKind('office');
    }
    const officeRows = Array.isArray(state.contactsData.office) ? state.contactsData.office : [];
    const dirByUid = new Map();
    (state.contactsDirectory || []).forEach((u) => {
      if (u && u.user_id) dirByUid.set(Number(u.user_id), u);
    });
    let rows = officeRows.map((it) => {
      const uid = Number(it.user_id) || 0;
      const dir = dirByUid.get(uid) || {};
      return {
        user_id: uid,
        name: it.name,
        chat_id: dir.chat_id || 0,
        online: it.online != null ? it.online : !!dir.online,
        last_seen_at: it.last_seen_at || dir.last_seen_at || null,
        is_huginn_guest: !!dir.is_huginn_guest,
        has_huginn: dir.has_huginn !== false,
        avatar_url: it.avatar_url || dir.avatar_url || null,
        position: it.position || '',
        phone: it.phones && it.phones[0] ? it.phones[0].phone : (dir.phone || '')
      };
    });
    if (q) rows = rows.filter((r) => String(r.name || '').toLowerCase().includes(q));
    const letters = 'АБВГДЕЁЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
    // A3: выбор сортировки сохраняется; применяем до группировки по буквам.
    const sortMode = state.contactsSort || 'name';
    const statusRank = (r) => {
      const online = r.online != null ? r.online : !!((state.presence[r.user_id] || {}).online);
      return online ? 0 : 1;
    };
    rows = rows.slice().sort((a, b) => {
      if (sortMode === 'online') {
        const d = statusRank(a) - statusRank(b);
        if (d) return d;
      } else if (sortMode === 'date') {
        const ta = new Date(a.last_message_at || a.created_at || 0).getTime();
        const tb = new Date(b.last_message_at || b.created_at || 0).getTime();
        if (tb !== ta) return tb - ta;
      }
      return String(a.name || '').localeCompare(String(b.name || ''), 'ru');
    });
    const onlineCount = rows.filter((r) => (r.online != null ? r.online : (state.presence[r.user_id] || {}).online)).length;
    let listHtml = '';
    if (!rows.length) {
      listHtml = emptyListHtml(q ? 'search' : 'empty', state.contactsQ);
    } else {
      let lastLetter = '';
      for (const r of rows) {
        const nm = humanizeChatName(r.name);
        const letter = (nm.trim().charAt(0) || '#').toUpperCase();
        if (letter !== lastLetter) {
          lastLetter = letter;
          listHtml += `<div class="hg-contact-letter" data-letter-head="${esc(letter)}">${esc(letter)}</div>`;
        }
        const p = state.presence[r.user_id];
        const isOnline = r.online != null ? r.online : !!(p && p.online);
        const seen = r.last_seen_at || (p && p.last_seen_at);
        const statusMap = {
          online: ['is-online', 'в сети'],
          vacation: ['is-away', 'в отпуске'],
          meeting: ['is-busy', 'на встрече'],
          dnd: ['is-busy', 'не беспокоить'],
          off: ['is-off', seen ? ('был(а) ' + formatSeen(seen)) : 'не в сети']
        };
        const statusKey = (p && p.status) || (isOnline ? 'online' : 'off');
        const [dotCls, status] = statusMap[statusKey] || statusMap.off;
        const contactActive =
          (Number(r.chat_id) > 0 && Number(r.chat_id) === Number(state.chatId)) ||
          (Number(r.user_id) > 0 && Number(r.user_id) === Number(state.selectedContactUid));
        if (Number(r.chat_id) <= 0 && r.has_huginn === false) {
          // Not in Huginn yet (field worker without an account) → invite only.
          listHtml += `<button type="button" class="hg-contact-row is-invite" data-invite-uid="${r.user_id}" data-invite-name="${esc(nm)}">
            <div class="hg-contact-av" style="background:${avatarGradient(nm)}">${esc(initials(nm))}</div>
            <div class="hg-contact-meta">
              <div class="hg-contact-name">${esc(nm)}</div>
              <div class="hg-contact-status"><span class="hg-status-dot is-off"></span>ещё не в Хугинне</div>
            </div>
            <span class="hg-contact-invite">Пригласить</span>
          </button>`;
          continue;
        }
        listHtml += `<button type="button" class="hg-contact-row${contactActive ? ' is-active' : ''}" data-cid="${r.chat_id || ''}" data-uid="${r.user_id}">
          <div class="hg-contact-av" style="${r.avatar_url ? avatarStyle(r.avatar_url, nm) : `background:${avatarGradient(nm)}`}">${r.avatar_url ? '' : esc(initials(nm))}</div>
          <div class="hg-contact-meta">
            <div class="hg-contact-name">${esc(nm)}</div>
            <div class="hg-contact-status"><span class="hg-status-dot ${dotCls}"></span>${esc(status)}</div>
          </div>
        </button>`;
      }
    }
    // Привязка обработчиков строк/индекса — общая для обеих ветвей рендера.
    // Раньше в ветке keepFocus стоял ранний return ДО этой привязки: после
    // ввода в поиске список обновлялся, но контакты переставали кликаться.
    const wireContacts = () => {
      // A9: алфавитный индекс — клик скроллит к букве.
      panel.querySelectorAll('#hgAlpha [data-letter]').forEach((el) => {
        el.onclick = () => {
          const L = el.getAttribute('data-letter');
          const head = panel.querySelector('.hg-contact-letter[data-letter-head="' + (window.CSS && CSS.escape ? CSS.escape(L) : L) + '"]');
          if (head) head.scrollIntoView({ block: 'start', behavior: 'smooth' });
        };
      });
      panel.querySelectorAll('.hg-contact-row.is-invite').forEach((el) => {
        const uid = Number(el.getAttribute('data-invite-uid'));
        el.oncontextmenu = (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          openContactMenu(uid, ev.clientX, ev.clientY);
        };
        attachContactLongPress(el, (x, y) => openContactMenu(uid, x, y));
        el.onclick = () => openInviteSheet({ name: el.getAttribute('data-invite-name') });
      });
      panel.querySelectorAll('.hg-contact-row:not(.is-invite)').forEach((el) => {
        const uidAttr = Number(el.getAttribute('data-uid'));
        // Правая кнопка: звонок через Mango / Huginn / чат / приглашение.
        el.oncontextmenu = (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          openContactMenu(uidAttr, ev.clientX, ev.clientY);
        };
        el.onclick = async () => {
          const cid = Number(el.getAttribute('data-cid'));
          const uid = Number(el.getAttribute('data-uid'));
          state.selectedContactUid = uid || null;
          panel.querySelectorAll('.hg-contact-row').forEach((row) => {
            row.classList.toggle('is-active', row === el);
          });
          if (cid > 0) { state.tab = 'huginn'; state.mobileNav = 'chats'; openChat(cid); return; }
          if (uid > 0) {
            try {
              const data = await api('/api/chat-groups/direct', { method: 'POST', body: { user_id: uid } });
              const chat = data.chat || data;
              state.tab = 'huginn';
              state.mobileNav = 'chats';
              const row = state.contactsDirectory && state.contactsDirectory.find((u) => Number(u.user_id) === uid);
              await ensureChatOpened(chat, {
                direct_user_id: uid,
                direct_user_name: (row && row.name) || null,
                name: (row && row.name) || null
              });
            } catch (e) {
              showToast(e.message || 'Не удалось открыть чат');
            }
            return;
          }
          showToast('Контакт недоступен');
        };
      });
    };

    // При keepFocus обновляем ТОЛЬКО список и алфавитный индекс: шапка с полем
    // поиска остаётся живой, каретка и фокус сохраняются.
    if (keepFocus) {
      const listEl = panel.querySelector('#hgContactList');
      if (listEl) listEl.innerHTML = listHtml;
      const alphaEl = panel.querySelector('#hgAlpha');
      if (alphaEl) {
        const present = new Set(rows.map((r) => (humanizeChatName(r.name).trim().charAt(0) || '#').toUpperCase()));
        alphaEl.innerHTML = letters.map((L) => `<span data-letter="${L}"${present.has(L) ? '' : ' class="is-dim"'}>${L}</span>`).join('');
      }
      // Обновляем счётчик «в сети», если он есть в шапке.
      const cap = panel.querySelector('#hgOnlineCount');
      if (cap) cap.textContent = onlineCount ? (onlineCount + ' в сети') : '';
      // ВАЖНО: строки пересозданы → заново вешаем обработчики.
      wireContacts();
      return;
    }
    panel.innerHTML = `
      <div class="hg-contacts">
        <div class="hg-contacts-head">
          <button type="button" class="hg-link-btn" id="hgContactSort">Сортировка</button>
          <h2>Контакты</h2>
          <button type="button" class="hg-icon-btn" id="hgContactAdd" title="Добавить">${ICO.plus || '+'}</button>
        </div>
        ${contactsSegmentsHtml()}
        <div class="hg-presence-wrap" id="hgPresenceWrap" hidden>
        <div class="hg-presence-caption">В сети</div>
        <div class="hg-presence" id="hgPresence"></div>
      </div>
      <input class="hg-search" id="hgContactSearch" placeholder="Поиск" value="${esc(state.contactsQ || '')}" />
        <div class="hg-contacts-body">
          <div class="hg-contacts-list" id="hgContactList">${listHtml}</div>
          <div class="hg-alpha-index" id="hgAlpha">${letters.map((L) => `<span data-letter="${L}">${L}</span>`).join('')}</div>
        </div>
      </div>`;
    wireContactSegments(panel);
    panel.querySelector('#hgContactSearch').oninput = (e) => {
      state.contactsQ = e.target.value;
      // keepFocus: перерисовываем только список — иначе фокус терялся на первой
      // же букве и «дальше не даёт вводить, пока не наведёшь на инпут».
      renderContactsPanel(panel, { keepFocus: true });
    };
    panel.querySelector('#hgContactSort').onclick = () => openContactSortMenu();
    panel.querySelector('#hgContactAdd').onclick = () => {
      if (state.contactsKind === 'office') { inviteSomeone(); return; }
      openAddContactSheet(state.contactsKind);
    };
    wireContacts();
  }

  /**
   * Экран раздела «Рабочие» / «Контрагенты»: поиск + список + карточка.
   * Поиск локальный по уже загруженному списку — без запроса на каждую букву.
   */
  async function renderExternalContactsPanel(panel, opts) {
    const keepFocus = !!(opts && opts.keepFocus);
    const kind = state.contactsKind;
    const q = (state.contactsQ || '').toLowerCase().trim();

    if (!Array.isArray(state.contactsData[kind])) {
      if (!keepFocus) panel.innerHTML = '<div class="hg-empty">Загрузка…</div>';
      await loadContactsKind(kind);
    }

    const letters = 'АБВГДЕЁЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
    const all = Array.isArray(state.contactsData[kind]) ? state.contactsData[kind] : [];
    const rows = q
      ? all.filter((it) => [it.name, it.position, it.organization, it.email]
        .concat((it.phones || []).map((p) => p.phone))
        .join(' ').toLowerCase().includes(q))
      : all;

    if (keepFocus) {
      const listEl = panel.querySelector('#hgContactList');
      if (listEl) renderExternalContacts(listEl, kind, rows);
      const alphaEl = panel.querySelector('#hgAlpha');
      if (alphaEl) {
        const present = new Set(rows.map((r) => (humanizeChatName(r.name).trim().charAt(0) || '#').toUpperCase()));
        alphaEl.innerHTML = letters.map((L) =>
          `<span data-letter="${L}"${present.has(L) ? '' : ' class="is-dim"'}>${L}</span>`).join('');
      }
      wireContactSegments(panel);
      return;
    }

    panel.innerHTML = `
      <div class="hg-contacts">
        <div class="hg-contacts-head">
          <button type="button" class="hg-link-btn" id="hgContactSort" disabled
            style="visibility:hidden">Сортировка</button>
          <h2>Контакты</h2>
          <button type="button" class="hg-icon-btn" id="hgContactAdd" title="Добавить">${ICO.plus || '+'}</button>
        </div>
        ${contactsSegmentsHtml()}
        <input class="hg-search" id="hgContactSearch" placeholder="Имя, должность, телефон"
          value="${esc(state.contactsQ || '')}" />
        <div class="hg-contacts-body">
          <div class="hg-contacts-list" id="hgContactList"></div>
          <div class="hg-alpha-index" id="hgAlpha"></div>
        </div>
      </div>`;
    renderExternalContacts(panel.querySelector('#hgContactList'), kind, rows);
    const alphaEl = panel.querySelector('#hgAlpha');
    if (alphaEl) {
      const present = new Set(rows.map((r) => (humanizeChatName(r.name).trim().charAt(0) || '#').toUpperCase()));
      alphaEl.innerHTML = letters.map((L) =>
        `<span data-letter="${L}"${present.has(L) ? '' : ' class="is-dim"'}>${L}</span>`).join('');
    }
    wireContactSegments(panel);
    panel.querySelector('#hgContactSearch').oninput = (e) => {
      state.contactsQ = e.target.value;
      renderExternalContactsPanel(panel, { keepFocus: true });
    };
    panel.querySelector('#hgContactAdd').onclick = () => openAddContactSheet(kind);
  }

  /** Переключение разделов + клики по строкам внешних контактов. */
  function wireContactSegments(panel) {
    panel.querySelectorAll('.hg-contact-seg').forEach((btn) => {
      btn.onclick = async () => {
        const kind = btn.getAttribute('data-seg');
        if (!kind || kind === state.contactsKind) return;
        state.contactsKind = kind;
        state.contactsQ = '';
        state.selectedContactUid = null;
        try { localStorage.setItem('hg_contacts_kind', kind); } catch (_) {}
        await loadContactsKind(kind);
        // Перерисовываем без keepFocus: шапка и поле поиска должны обновиться
        // под новый раздел (счётчики, placeholder).
        renderContactsPanel(panel);
      };
    });
    // Алфавитный индекс — общий для всех разделов (в офисе он вешается отдельно).
    panel.querySelectorAll('#hgAlpha [data-letter]').forEach((el) => {
      if (el.onclick) return;
      el.onclick = () => {
        const L = el.getAttribute('data-letter');
        const head = panel.querySelector('.hg-contact-letter[data-letter-head="' + (window.CSS && CSS.escape ? CSS.escape(L) : L) + '"]');
        if (head) head.scrollIntoView({ block: 'start', behavior: 'smooth' });
      };
    });
    // Строки внешних контактов: клик — карточка, правый клик — меню звонка.
    panel.querySelectorAll('.hg-contact-row--ext').forEach((el) => {
      const id = el.getAttribute('data-ext-id');
      const kind = el.getAttribute('data-ext-kind');
      const item = (state.contactsData[kind] || []).find((r) => r.id === id);
      if (!item) return;
      const callBtn = el.querySelector('[data-ext-call]');
      if (callBtn) {
        callBtn.onclick = (ev) => {
          ev.stopPropagation();
          const phones = externalPhones(item);
          if (!phones.length) { showToast('У контакта не заполнен номер'); return; }
          if (phones.length === 1) { callExternalByPhone(phones[0].phone, item.name); return; }
          openExternalContactMenu(item, ev.clientX, ev.clientY);
        };
      }
      el.oncontextmenu = (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        openExternalContactMenu(item, ev.clientX, ev.clientY);
      };
      attachContactLongPress(el, (x, y) => openExternalContactMenu(item, x, y));
      el.onclick = () => openContactCard(item);
    });
  }

  /**
   * Долгое нажатие для строк контакта на тач-экранах: правого клика там нет.
   * Мышь не трогаем — у неё есть contextmenu. Отменяется при сдвиге/уходе.
   */
  function attachContactLongPress(el, cb) {
    if (!el || el._hgContactLp) return;
    el._hgContactLp = true;
    let timer = 0;
    let moved = false;
    let start = null;
    const cancel = () => { if (timer) { clearTimeout(timer); timer = 0; } };
    el.addEventListener('pointerdown', (ev) => {
      if (ev.pointerType === 'mouse') return;
      moved = false;
      start = { x: ev.clientX, y: ev.clientY };
      cancel();
      timer = setTimeout(() => {
        timer = 0;
        if (moved) return;
        if (navigator.vibrate) { try { navigator.vibrate(12); } catch (_) {} }
        cb(ev.clientX, ev.clientY);
      }, 450);
    }, { passive: true });
    el.addEventListener('pointermove', (ev) => {
      if (!start) return;
      if (Math.abs(ev.clientX - start.x) > 10 || Math.abs(ev.clientY - start.y) > 10) {
        moved = true;
        cancel();
      }
    }, { passive: true });
    el.addEventListener('pointerup', cancel, { passive: true });
    el.addEventListener('pointercancel', cancel, { passive: true });
    el.addEventListener('pointerleave', cancel, { passive: true });
  }

  /** Форма добавления: рабочий или контакт контрагента. */
  function openAddContactSheet(kind) {
    clearFloats();
    const el = document.createElement('div');
    el.className = 'hg-sheet hg-add-contact';
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-label', kind === 'crew' ? 'Новый рабочий' : 'Новый контакт');
    const title = kind === 'crew' ? 'Новый рабочий' : 'Новый контакт контрагента';
    el.innerHTML = `
      <div class="hg-confirm-title">${title}</div>
      <div class="hg-ac-form">
        <input type="text" class="hg-confirm-input" name="name" placeholder="ФИО" />
        <input type="text" class="hg-confirm-input" name="position" placeholder="${kind === 'crew' ? 'Специальность' : 'Должность'}" />
        ${kind === 'crew'
          ? `<input type="text" class="hg-confirm-input" name="city" placeholder="Город" />`
          : `<input type="text" class="hg-confirm-input" name="inn" placeholder="ИНН организации" inputmode="numeric" />`}
        <input type="tel" class="hg-confirm-input" name="phone" placeholder="+7 900 000-00-00" inputmode="tel" />
        <input type="email" class="hg-confirm-input" name="email" placeholder="Почта (необязательно)" />
      </div>
      <div class="hg-confirm-actions">
        <button type="button" class="hg-confirm-btn" data-cancel>Отмена</button>
        <button type="button" class="hg-confirm-btn is-primary" data-ok>Добавить</button>
      </div>`;
    (sheetHost() || root || document.body).appendChild(el);
    const val = (n) => String((el.querySelector(`[name="${n}"]`) || {}).value || '').trim();
    el.querySelector('[data-cancel]').onclick = () => el.remove();
    el.querySelector('[data-ok]').onclick = async () => {
      const name = val('name');
      if (name.length < 2) { el.querySelector('[name="name"]').focus(); return; }
      const body = {
        name,
        position: val('position'),
        phone: val('phone'),
        email: val('email')
      };
      try {
        if (kind === 'crew') {
          body.city = val('city');
          const res = await api('/api/contacts/crew', { method: 'POST', body });
          if (res.item) (state.contactsData.crew || (state.contactsData.crew = [])).push(res.item);
        } else {
          body.inn = val('inn');
          const res = await api('/api/contacts/contractor', { method: 'POST', body: { ...body, target: 'customers' } });
          if (res.item) (state.contactsData.contractor || (state.contactsData.contractor = [])).push(res.item);
        }
        el.remove();
        renderContactsPanel(panelRef());
        showToast(kind === 'crew' ? 'Рабочий добавлен' : 'Контакт добавлен');
      } catch (e) {
        showToast(e.message || 'Не удалось добавить');
      }
    };
  }

  function applyFxMode(mode) {
    const allowed = { full: 1, reduced: 1, off: 1 };
    let stored = null;
    try {
      // F0: DS key hg_power_saving; one-time migrate from ROUND-7 hg_fx
      stored = localStorage.getItem('hg_power_saving');
      if (!stored) {
        const legacy = localStorage.getItem('hg_fx');
        if (legacy && allowed[legacy]) {
          stored = legacy;
          localStorage.setItem('hg_power_saving', legacy);
          localStorage.removeItem('hg_fx');
        }
      }
    } catch (_) {}
    let fx = allowed[mode] ? mode : (allowed[stored] ? stored : 'full');
    if (!allowed[fx]) fx = 'full';
    try {
      if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches && fx === 'full') {
        fx = 'reduced';
      }
    } catch (_) {}
    const dock = (root && root.id === 'huginnDock' ? root : null) || document.getElementById('huginnDock');
    if (dock) {
      dock.classList.remove('hg-power-full', 'hg-power-reduced', 'hg-power-off');
      dock.classList.add('hg-power-' + fx);
    }
    // Bridge: keep data-hg-fx for any leftover ROUND-7 selectors
    document.documentElement.setAttribute('data-hg-fx', fx);
    try { localStorage.setItem('hg_power_saving', fx); } catch (_) {}
    return fx;
  }

  /** Выбор файла аватара → загрузка → PUT /api/users/me → обновление UI. */
  async function pickAndUploadAvatar() {
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = 'image/*';
    inp.style.display = 'none';
    inp.onchange = async () => {
      const file = inp.files && inp.files[0];
      inp.remove();
      if (!file) return;
      try {
        showToast('Загружаю фото…');
        const fd = new FormData();
        fd.append('file', file, file.name || 'avatar');
        const up = await fetch('/api/chat-groups/upload', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + token() },
          body: fd
        });
        const upData = await up.json().catch(() => ({}));
        if (!up.ok || !upData.url) throw new Error(upData.error || 'Не удалось загрузить фото');
        const res = await api('/api/users/me', {
          method: 'PUT',
          body: { avatar_url: upData.url }
        });
        // Mirror into the local session so avatars update without a reload.
        try {
          const u = JSON.parse(localStorage.getItem('asgard_user') || '{}');
          u.avatar_url = (res && res.user && res.user.avatar_url) || upData.url;
          localStorage.setItem('asgard_user', JSON.stringify(u));
        } catch (_) {}
        showToast('Фото обновлено');
        renderPanel();
      } catch (e) {
        showToast(e.message || 'Не удалось обновить фото');
      }
    };
    document.body.appendChild(inp);
    inp.click();
  }

  /** Иконка-трубка направления звонка (вид как в ТГ). */
  // Единая вкладка «Звонки» рендерится phone_ui.js (журнал + панель оператора) —
  // см. ветку state.tab === 'calls' || 'phone' в renderPanel. Отдельного дубля нет.

  /** Универсальный шит настроек Хугинна (Оформление/Язык/Данные). */
  function openSettingsSheet(title, bodyHtml, wire) {
    clearFloats();
    const host = sheetHost();
    root.querySelectorAll('.hg-set-sheet').forEach((el) => el.remove());
    const el = document.createElement('div');
    el.className = 'hg-sheet hg-set-sheet';
    el.setAttribute('role', 'dialog');
    el.innerHTML = `<div class="hg-confirm-title">${esc(title)}</div>${bodyHtml}`;
    (root || host).appendChild(el);
    if (typeof wire === 'function') wire(el);
    return el;
  }

  function openAppearanceSheet() {
    const cur = document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
    const row = (k, label) => `<button type="button" class="hg-sort-row${k === cur ? ' is-active' : ''}" data-theme-set2="${k}"><span>${label}</span>${k === cur ? '<span aria-hidden="true">✓</span>' : ''}</button>`;
    openSettingsSheet('Оформление', row('dark', 'Тёмная тема') + row('light', 'Светлая тема'), (el) => {
      el.querySelectorAll('[data-theme-set2]').forEach((b) => {
        b.onclick = () => {
          const t = b.getAttribute('data-theme-set2');
          if (typeof window.__hgSetTheme === 'function') window.__hgSetTheme(t);
          else { document.documentElement.setAttribute('data-theme', t); try { localStorage.setItem('asgard_theme', t); } catch (_) {} }
          el.remove();
          renderPanel();
        };
      });
    });
  }

  function openLanguageSheet() {
    const cur = state.lang === 'en' ? 'en' : 'ru';
    const row = (k, label) => `<button type="button" class="hg-sort-row${k === cur ? ' is-active' : ''}" data-lang="${k}"><span>${label}</span>${k === cur ? '<span aria-hidden="true">✓</span>' : ''}</button>`;
    openSettingsSheet('Язык', row('ru', 'Русский') + row('en', 'English'), (el) => {
      el.querySelectorAll('[data-lang]').forEach((b) => {
        b.onclick = () => {
          state.lang = b.getAttribute('data-lang');
          try { localStorage.setItem('hg_lang', state.lang); } catch (_) {}
          el.remove();
          renderPanel();
        };
      });
    });
  }

  async function openDataSheet() {
    const el = openSettingsSheet('Данные и память', `<div class="hg-data-rows" id="hgDataRows"><div class="hg-empty-s">Подсчёт…</div></div>`, null);
    const rowsEl = el.querySelector('#hgDataRows');
    let usage = '—';
    try {
      if (navigator.storage && navigator.storage.estimate) {
        const e = await navigator.storage.estimate();
        usage = ((e.usage || 0) / 1048576).toFixed(1) + ' МБ';
      }
    } catch (_) {}
    rowsEl.innerHTML = `
      <div class="hg-settings-kv"><span class="hg-settings-k">Занято кэшем</span><span class="hg-settings-v">${esc(usage)}</span></div>
      <button type="button" class="hg-confirm-btn is-danger" id="hgDataClear" style="margin-top:10px">Очистить кэш</button>`;
    el.querySelector('#hgDataClear').onclick = async () => {
      try { const keys = await caches.keys(); await Promise.all(keys.map((k) => caches.delete(k))); } catch (_) {}
      try { localStorage.removeItem('asgard_mobile_state'); } catch (_) {}
      showToast('Кэш очищен');
      el.remove();
    };
  }

  /** A1: Уведомления и звуки — реальные настройки из API. */
  async function openNotifySettingsSheet() {
    let s = { push_enabled: true, sound_enabled: true };
    try { const r = await api('/api/chat-groups/user/settings/notifications'); s = (r && r.settings) || s; } catch (_) {}
    const el = openSettingsSheet('Уведомления и звуки', `
      <button type="button" class="hg-sort-row" data-notify="push"><span>Push-уведомления</span><span data-val="push">${s.push_enabled ? 'Вкл' : 'Выкл'}</span></button>
      <button type="button" class="hg-sort-row" data-notify="sound"><span>Звук</span><span data-val="sound">${s.sound_enabled ? 'Вкл' : 'Выкл'}</span></button>`, null);
    const save = async (patch) => {
      try { await api('/api/chat-groups/user/settings/notifications', { method: 'PUT', body: Object.assign({}, s, patch) }); } catch (_) {}
    };
    el.querySelector('[data-notify="push"]').onclick = () => {
      s.push_enabled = !s.push_enabled;
      el.querySelector('[data-val="push"]').textContent = s.push_enabled ? 'Вкл' : 'Выкл';
      save({ push_enabled: s.push_enabled });
    };
    el.querySelector('[data-notify="sound"]').onclick = () => {
      s.sound_enabled = !s.sound_enabled;
      el.querySelector('[data-val="sound"]').textContent = s.sound_enabled ? 'Вкл' : 'Выкл';
      save({ sound_enabled: s.sound_enabled });
    };
  }

  /** A1: Конфиденциальность — реальные настройки из API. */
  async function openPrivacySettingsSheet() {
    let s = { show_online: true, show_phone: true, allow_messages_from: 'everyone', last_seen_visibility: 'everyone' };
    try { const r = await api('/api/chat-groups/user/settings/privacy'); s = (r && r.settings) || s; } catch (_) {}
    const visLabel = { everyone: 'Все', contacts: 'Контакты', nobody: 'Никто' };
    const el = openSettingsSheet('Конфиденциальность', `
      <button type="button" class="hg-sort-row" data-priv="show_online"><span>Показывать «в сети»</span><span data-val="show_online">${s.show_online ? 'Да' : 'Нет'}</span></button>
      <button type="button" class="hg-sort-row" data-priv="show_phone"><span>Показывать телефон</span><span data-val="show_phone">${s.show_phone ? 'Да' : 'Нет'}</span></button>
      <button type="button" class="hg-sort-row" data-priv="last_seen_visibility"><span>Кто видит «был(а)»</span><span data-val="last_seen_visibility">${esc(visLabel[s.last_seen_visibility] || 'Все')}</span></button>
      <button type="button" class="hg-sort-row" data-priv="allow_messages_from"><span>Кто может писать</span><span data-val="allow_messages_from">${esc(visLabel[s.allow_messages_from] || 'Все')}</span></button>`, null);
    const save = async () => { try { await api('/api/chat-groups/user/settings/privacy', { method: 'PUT', body: s }); } catch (_) {} };
    const cycleVis = (v) => (v === 'everyone' ? 'contacts' : (v === 'contacts' ? 'nobody' : 'everyone'));
    el.querySelector('[data-priv="show_online"]').onclick = () => { s.show_online = !s.show_online; el.querySelector('[data-val="show_online"]').textContent = s.show_online ? 'Да' : 'Нет'; save(); };
    el.querySelector('[data-priv="show_phone"]').onclick = () => { s.show_phone = !s.show_phone; el.querySelector('[data-val="show_phone"]').textContent = s.show_phone ? 'Да' : 'Нет'; save(); };
    el.querySelector('[data-priv="last_seen_visibility"]').onclick = () => { s.last_seen_visibility = cycleVis(s.last_seen_visibility); el.querySelector('[data-val="last_seen_visibility"]').textContent = visLabel[s.last_seen_visibility]; save(); };
    el.querySelector('[data-priv="allow_messages_from"]').onclick = () => { s.allow_messages_from = cycleVis(s.allow_messages_from); el.querySelector('[data-val="allow_messages_from"]').textContent = visLabel[s.allow_messages_from]; save(); };
  }

  function renderSettingsPanel(panel) {
    const meLocal = (global.AsgardAuth && AsgardAuth.user) || JSON.parse(localStorage.getItem('asgard_user') || '{}');
    let me = meLocal;
    const name = me.name || me.full_name || me.login || 'Пользователь';
    const shortName = name.split(' ')[0] || name;
    const phone = me.phone || '—';
    const role = me.role || '—';
    const email = me.email || '—';
    const uname = me.username ? ('@' + me.username) : (me.login ? ('@' + me.login) : '—');
    const fx = applyFxMode(localStorage.getItem('hg_power_saving') || localStorage.getItem('hg_fx'));
    // "Энергосбережение" is ON whenever effects are reduced or disabled.
    // The effective mode includes the existing prefers-reduced-motion fallback.
    const powerSavingEnabled = fx !== 'full';
    const quick = [
      { label: 'Мой профиль', ico: ICO.user || ICO.contacts || '👤', tone: 'is-red', set: 'profile' },
      { label: 'Избранное', ico: ICO.bookmark || ICO.pin || '🔖', tone: 'is-blue', set: 'favorites' },
      { label: 'Недавние звонки', ico: ICO.phone || ICO.calls || '📞', tone: 'is-green', set: 'calls' }
    ];
    const groups = [
      [
        { label: 'Уведомления и звуки', ico: ICO.bell || '🔔', tone: 'is-red', key: 'notify' },
        { label: 'Конфиденциальность', ico: ICO.lock || '🔒', tone: 'is-grey', key: 'privacy' },
        { label: 'Данные и память', ico: ICO.database || ICO.file || '💾', tone: 'is-green', key: 'data' },
        { label: 'Оформление', ico: ICO.palette || ICO.settings || '🎨', tone: 'is-blue', key: 'appearance' }
      ],
      [
        { label: 'Энергосбережение', ico: ICO.battery || '🔋', tone: 'is-yellow', key: 'fx', value: powerSavingEnabled ? 'Вкл.' : 'Выкл.' },
        { label: 'Язык', ico: ICO.languages || ICO.globe || '🌐', tone: 'is-purple', key: 'lang', value: (state.lang === 'en' ? 'English' : 'Русский') }
      ]
    ];
    const showProfile = !!state.settingsProfileOpen && !state.settingsEditOpen;
    const showEdit = !!state.settingsEditOpen;
    const quickTop = quick.slice(0, 1);
    const quickRest = quick.slice(1);
    const headTitle = showProfile ? 'Профиль' : shortName;
    const headBtn = showProfile ? 'Назад' : (showEdit ? 'Готово' : 'Изм.');
    panel.innerHTML = `
      <div class="hg-settings${showProfile || showEdit ? ' is-profile' : ' is-root'}">
        <div class="hg-settings-head">
          <strong class="hg-settings-title">${esc(headTitle)}</strong>
          <button type="button" class="hg-settings-edit" id="hgSettingsEdit">${headBtn}</button>
        </div>
        <div class="hg-settings-profile${!showProfile && !showEdit ? ' is-clickable' : ''}" id="hgSettingsProfileCard" role="${!showProfile && !showEdit ? 'button' : 'group'}" tabindex="${!showProfile && !showEdit ? '0' : '-1'}">
          <div class="hg-settings-av" style="${me.avatar_url ? avatarStyle(me.avatar_url, name) : `background:${avatarGradient(name)}`}">${avatarInner(me.avatar_url, name)}</div>
          <div class="hg-settings-name">${esc(name)}</div>
          <div class="hg-settings-sub"><span class="hg-settings-shield" aria-hidden="true">1</span>${esc(phone)} · ${esc(uname)}</div>
          ${!showProfile && !showEdit ? `<button type="button" class="hg-settings-photo-btn" id="hgSettingsPhoto">${ICO.camera || '📷'} Изменить фотографию</button>` : ''}
        </div>
        ${showProfile ? `
        <div class="hg-settings-card hg-glass hg-settings-profile-detail" data-role="card" id="hgMyProfileDetail">
          <div class="hg-settings-kv"><span class="hg-settings-k">Имя</span><span class="hg-settings-v">${esc(name)}</span></div>
          <div class="hg-settings-kv"><span class="hg-settings-k">Роль</span><span class="hg-settings-v">${esc(role)}</span></div>
          <div class="hg-settings-kv"><span class="hg-settings-k">Телефон</span><span class="hg-settings-v">${esc(phone)}</span></div>
          <div class="hg-settings-kv"><span class="hg-settings-k">Email</span><span class="hg-settings-v">${esc(email)}</span></div>
          <div class="hg-settings-kv"><span class="hg-settings-k">Логин</span><span class="hg-settings-v">${esc(uname)}</span></div>
        </div>` : ''}
        ${!showProfile && !showEdit ? `
        <div class="hg-settings-alert hg-glass" data-role="card">
          <div class="hg-settings-alert-head"><span class="hg-settings-alert-bang">!</span><strong class="hg-settings-alert-title">${esc(phone)} всё ещё Ваш номер?</strong></div>
          <div class="hg-settings-alert-body">Чтобы вы всегда могли войти в аккаунт, подтвердите номер. <button type="button" class="hg-settings-alert-link" id="hgSettingsPhoneMore">Подробнее</button></div>
          <button type="button" class="hg-settings-alert-action" data-phone-keep="1">Оставить ${esc(phone)}</button>
          <button type="button" class="hg-settings-alert-action" data-phone-change="1">Изменить номер</button>
        </div>
        <div class="hg-settings-card hg-glass" data-role="card">
          ${quickTop.map((it) => `<button type="button" class="hg-settings-row" data-set="${esc(it.set)}" data-label="${esc(it.label)}">
            <span class="hg-settings-ico ${it.tone}">${it.ico}</span>
            <span class="hg-settings-label">${esc(it.label)}</span>
            <span class="hg-settings-chev">${ICO.chevronRight || '›'}</span>
          </button>`).join('')}
        </div>
        <div class="hg-settings-card hg-glass" data-role="card">
          ${quickRest.map((it) => `<button type="button" class="hg-settings-row" data-set="${esc(it.set)}" data-label="${esc(it.label)}">
            <span class="hg-settings-ico ${it.tone}">${it.ico}</span>
            <span class="hg-settings-label">${esc(it.label)}</span>
            <span class="hg-settings-chev">${ICO.chevronRight || '›'}</span>
          </button>`).join('')}
        </div>
        ${groups.map((items) => `<div class="hg-settings-card hg-settings-card--secondary hg-glass" data-role="card">
          ${items.map((it) => `<button type="button" class="hg-settings-row" data-set="${esc(it.key || it.label)}" data-label="${esc(it.label)}">
            <span class="hg-settings-ico ${it.tone}">${it.ico}</span>
            <span class="hg-settings-label">${esc(it.label)}</span>
            ${it.value ? `<span class="hg-settings-value">${esc(it.value)}</span>` : ''}
            <span class="hg-settings-chev">${ICO.chevronRight || '›'}</span>
          </button>`).join('')}
        </div>`).join('')}` : ''}
        ${showEdit ? `
        <div class="hg-settings-card hg-glass" data-role="card">
          <div class="hg-settings-row hg-settings-row--static">
            <span class="hg-settings-ico is-yellow">${ICO.battery || '🔋'}</span>
            <span class="hg-settings-label">Эффекты</span>
          </div>
          <div class="hg-fx-toggle" role="group" aria-label="Эффекты">
            ${['full', 'reduced', 'off'].map((m) => {
              const labels = { full: 'Все', reduced: 'Меньше', off: 'Выкл.' };
              return `<button type="button" class="hg-fx-btn${fx === m ? ' is-active' : ''}" data-fx="${m}">${labels[m]}</button>`;
            }).join('')}
          </div>
        </div>` : ''}
        ${!showProfile ? `<button type="button" class="hg-settings-logout" id="hgLogout">Выйти</button>` : ''}
      </div>`;
    panel.querySelectorAll('[data-fx]').forEach((btn) => {
      btn.onclick = () => {
        applyFxMode(btn.getAttribute('data-fx'));
        renderSettingsPanel(panel);
      };
    });
    const photoBtn = panel.querySelector('#hgSettingsPhoto');
    if (photoBtn) photoBtn.onclick = () => pickAndUploadAvatar();
    panel.querySelectorAll('[data-phone-keep],[data-phone-change],#hgSettingsPhoneMore').forEach((btn) => {
      btn.onclick = () => {
        if (btn.id === 'hgSettingsPhoneMore') {
          openSettingsSheet('Номер телефона', `<div class="hg-confirm-body">Этот номер привязан к вашему аккаунту и используется для входа. Смена номера оформляется через отдел кадров.</div>`, null);
          return;
        }
        if (btn.getAttribute('data-phone-change')) {
          // A2: смена номера = смена логина (security-sensitive) — self-service не делаем.
          openSettingsSheet('Изменить номер', `<div class="hg-confirm-body">Смена номера выполняется через отдел кадров.</div>`, null);
          return;
        }
        // «Оставить» — подтверждение текущего номера: просто убираем карточку.
        const card = panel.querySelector('.hg-settings-alert');
        if (card) card.remove();
        showToast('Номер подтверждён');
      };
    });
    const logoutBtn = panel.querySelector('#hgLogout');
    if (logoutBtn) {
      logoutBtn.onclick = async () => {
        if (!(await hgConfirm({ title: 'Выйти из аккаунта?', okText: 'Выйти', danger: true }))) return;
        try {
          localStorage.removeItem('asgard_token');
          localStorage.removeItem('auth_token');
          localStorage.removeItem('asgard_user');
        } catch (_) {}
        // В PWA /h/ остаёмся на экране входа /h/; в CRM возвращаемся на логин.
        const inPwa = /^\/h\//.test(location.pathname);
        location.href = inPwa ? '/h/' : '/';
      };
    }
    const editBtn = panel.querySelector('#hgSettingsEdit');
    if (editBtn) {
      editBtn.onclick = () => {
        if (showProfile) {
          state.settingsProfileOpen = false;
          state.settingsEditOpen = false;
        } else if (showEdit) {
          state.settingsEditOpen = false;
          state.settingsProfileOpen = false;
        } else {
          state.settingsEditOpen = true;
          state.settingsProfileOpen = false;
        }
        renderSettingsPanel(panel);
      };
    }
    const profileCard = panel.querySelector('#hgSettingsProfileCard');
    if (profileCard && !showProfile && !showEdit) {
      const openProfileDetail = () => {
        state.settingsProfileOpen = true;
        state.settingsEditOpen = false;
        renderSettingsPanel(panel);
        enrichMyProfile(panel);
      };
      profileCard.onclick = (e) => {
        if (e.target.closest('#hgSettingsPhoto')) return;
        openProfileDetail();
      };
      profileCard.onkeydown = (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openProfileDetail(); }
      };
    }
    panel.querySelectorAll('[data-set]').forEach((btn) => {
      btn.onclick = () => {
        const set = btn.getAttribute('data-set') || '';
        if (set === 'calls') { state.tab = 'calls'; state.mobileNav = 'calls'; renderPanel(); return; }
        if (set === 'favorites') { state.tab = 'huginn'; state.mobileNav = 'chats'; renderPanel(); return; }
        if (set === 'appearance') { openAppearanceSheet(); return; }
        if (set === 'lang') { openLanguageSheet(); return; }
        if (set === 'data') { openDataSheet(); return; }
        if (set === 'fx') { state.settingsEditOpen = true; renderSettingsPanel(panel); return; }
        if (set === 'notify') { openNotifySettingsSheet(); return; }
        if (set === 'privacy') { openPrivacySettingsSheet(); return; }
        if (set === 'profile') {
          state.settingsProfileOpen = true;
          state.settingsEditOpen = false;
          renderSettingsPanel(panel);
          enrichMyProfile(panel);
          return;
        }
        // Все ключи выше обработаны; сюда попадать нечему.
      };
    });
    if (showProfile) enrichMyProfile(panel);
  }

  async function enrichMyProfile(panel) {
    try {
      const data = await api('/api/users/me');
      const u = data.user || data;
      if (!u) return;
      try {
        const cur = JSON.parse(localStorage.getItem('asgard_user') || '{}');
        localStorage.setItem('asgard_user', JSON.stringify({ ...cur, ...u }));
      } catch (_) {}
      const detail = panel && panel.querySelector('#hgMyProfileDetail');
      if (!detail) return;
      const name = u.name || u.full_name || u.login || '—';
      const phone = u.phone || '—';
      const role = u.role || '—';
      const email = u.email || '—';
      const uname = u.login ? ('@' + u.login) : '—';
      detail.innerHTML = `
        <div class="hg-settings-kv"><span class="hg-settings-k">Имя</span><span class="hg-settings-v">${esc(name)}</span></div>
        <div class="hg-settings-kv"><span class="hg-settings-k">Роль</span><span class="hg-settings-v">${esc(role)}</span></div>
        <div class="hg-settings-kv"><span class="hg-settings-k">Телефон</span><span class="hg-settings-v">${esc(phone)}</span></div>
        <div class="hg-settings-kv"><span class="hg-settings-k">Email</span><span class="hg-settings-v">${esc(email)}</span></div>
        <div class="hg-settings-kv"><span class="hg-settings-k">Логин</span><span class="hg-settings-v">${esc(uname)}</span></div>`;
      const av = panel.querySelector('.hg-settings-av');
      const nm = panel.querySelector('.hg-settings-name');
      const sub = panel.querySelector('.hg-settings-sub');
      if (av) { av.style.background = avatarColor(name); av.textContent = initials(name); }
      if (nm) nm.textContent = name;
      if (sub) sub.innerHTML = `<span class="hg-settings-shield" aria-hidden="true">1</span>${esc(phone)} · ${esc(uname)}`;
    } catch (_) {}
  }

  function syncSendButton() {
    const input = root && root.querySelector('#hgInput');
    const send = root && root.querySelector('#hgSend');
    if (!input || !send) return;
    if (state.recording && ['recording', 'paused', 'stopping'].includes(state.recording.status)) {
      send.classList.remove('is-mic', 'is-send', 'is-ready');
      send.classList.add('is-recording');
      send.innerHTML = ICO.stop || ICO.square || ICO.close;
      send.setAttribute('aria-label', 'Остановить запись');
      send.title = 'Стоп';
      return;
    }
    const has = !!(input.value || '').trim() || !!state.pendingFile;
    const wasSend = send.classList.contains('is-send');
    // Mimir mode: always show send icon, never mic
    if (isMimirMode()) {
      send.classList.add('is-send');
      send.classList.remove('is-mic', 'is-recording');
      send.classList.toggle('is-ready', has);
      send.innerHTML = ICO.sendUp || ICO['arrow-up'] || ICO.send || '↑';
      send.setAttribute('aria-label', 'Отправить');
      send.title = 'Отправить';
      if (has && !wasSend) { send.style.animation = 'none'; void send.offsetWidth; send.style.animation = ''; }
      return;
    }
    send.classList.toggle('is-send', has);
    send.classList.toggle('is-mic', !has);
    send.classList.toggle('is-ready', has);
    send.classList.remove('is-recording');
    send.innerHTML = has ? (ICO.sendUp || ICO['arrow-up'] || ICO.send) : (state.recordMode === 'circle' ? (ICO.videoMessage || ICO.circleMsg || ICO.video) : ICO.mic);
    send.setAttribute('aria-label', has ? 'Отправить' : (state.recordMode === 'circle' ? 'Видеокружок: нажмите для смены режима, удерживайте для записи' : 'Голосовое сообщение: нажмите для смены режима, удерживайте для записи'));
    send.title = has ? 'Отправить' : (state.recordMode === 'circle' ? 'Видеокружок' : 'Голосовое сообщение');
    if (has && !wasSend) {
      send.style.animation = 'none';
      // reflow to retrigger enter animation
      void send.offsetWidth;
      send.style.animation = '';
    }
  }

  function showQuickReact(bubble) {
    if (!root || !bubble) return;
    root.querySelectorAll('.hg-quick-react').forEach((el) => el.remove());
    const mid = Number(bubble.getAttribute('data-mid'));
    if (!mid) return;
    const wrap = root.querySelector('.hg-msgs-wrap') || root.querySelector('.hg-thread');
    if (!wrap) return;
    const br = bubble.getBoundingClientRect();
    const wr = wrap.getBoundingClientRect();
    const el = document.createElement('div');
    el.className = 'hg-quick-react hg-glass';
    el.setAttribute('data-role', 'menu');
    el.innerHTML = QUICK_EMOJI.map((e) => `<button type="button" data-qe="${e}">${e}</button>`).join('');
    wrap.appendChild(el);
    const left = Math.max(8, Math.min(br.left - wr.left + br.width / 2 - el.offsetWidth / 2, wr.width - el.offsetWidth - 8));
    const top = Math.max(8, br.top - wr.top - el.offsetHeight - 8);
    el.style.left = left + 'px';
    el.style.top = top + 'px';
    el.querySelectorAll('[data-qe]').forEach((btn) => {
      btn.onclick = () => toggleReaction(mid, btn.getAttribute('data-qe'));
    });
  }

  function openAttachMenu() {
    const existing = root && root.querySelector('.hg-attach-menu');
    if (existing) { existing.remove(); return; }
    clearFloats();
    const thread = root.querySelector('.hg-thread');
    if (!thread) return;
    const el = document.createElement('div');
    el.className = 'hg-attach-menu hg-glass';
    el.setAttribute('data-role', 'menu');
    el.setAttribute('role', 'menu');
    el.innerHTML = `
      <button type="button" data-kind="image" role="menuitem">${ICO.image}<span>Фото</span></button>
      <button type="button" data-kind="file" role="menuitem">${ICO.file}<span>Файл</span></button>
      <button type="button" data-kind="checklist" role="menuitem">${ICO.check || ICO.list || '☑'}<span>Чек-лист</span></button>
    `;
    thread.appendChild(el);
    if (root) root.classList.add('is-composer-focus');
    el.querySelectorAll('[data-kind]').forEach((btn) => {
      btn.onclick = () => {
        const kind = btn.getAttribute('data-kind');
        el.remove();
        if (kind === 'checklist') { openChecklistComposer(); return; }
        const file = root.querySelector('#hgFile');
        if (kind === 'image') file.accept = 'image/*';
        else file.accept = '*/*';
        file.click();
      };
    });
  }

  /** A11: создание чек-листа — пункты построчно, отправляем вместе с сообщением. */
  function openChecklistComposer() {
    clearFloats();
    const host = sheetHost();
    root.querySelectorAll('.hg-checklist-sheet').forEach((el) => el.remove());
    const el = document.createElement('div');
    el.className = 'hg-sheet hg-checklist-sheet hg-compose-sheet';
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-label', 'Чек-лист');
    el.innerHTML = `
      <div class="hg-compose-head">
        <button type="button" class="hg-icon-btn hg-compose-x" id="hgClClose" aria-label="Закрыть"><span aria-hidden="true">✕</span></button>
        <strong>Чек-лист</strong>
        <button type="button" class="hg-icon-btn hg-compose-ok" id="hgClDone" aria-label="Отправить"><span aria-hidden="true">✓</span></button>
      </div>
      <div class="hg-compose-body">
        <input class="hg-search" id="hgClTitle" placeholder="Название (необязательно)" />
        <textarea class="hg-search" id="hgClItems" rows="6" placeholder="Пункты — каждый с новой строки"></textarea>
      </div>`;
    host.appendChild(el);
    el.querySelector('#hgClClose').onclick = () => el.remove();
    const ta = el.querySelector('#hgClItems');
    setTimeout(() => { try { ta.focus(); } catch (_) {} }, 30);
    el.querySelector('#hgClDone').onclick = async () => {
      const items = String(ta.value || '').split(/\n+/).map((t) => t.trim()).filter(Boolean);
      if (!items.length) { showToast('Добавьте пункты'); return; }
      const title = String(el.querySelector('#hgClTitle').value || '').trim();
      el.remove();
      try {
        await api('/api/chat-groups/' + state.chatId + '/messages', {
          method: 'POST',
          body: {
            text: title || 'Чек-лист',
            message_type: 'checklist',
            metadata: title ? { title } : {},
            checklist: items.map((t) => ({ text: t }))
          }
        });
        showToast('Чек-лист отправлен');
        await refreshOpenChat();
      } catch (e) { showToast(e.message || 'Не удалось отправить'); }
    };
  }

  /** Back from a thread: also unwind the History entry we pushed for it. */
  function goBack() {
    if (state.recording) cancelRecording(true);
    if (activeRecordPress) {
      activeRecordPress.cancelled = true;
      clearTimeout(activeRecordPress.timerId);
      activeRecordPress = null;
    }
    state.chatId = null;
    state.replyTo = null;
    if (state.isMimirThread || state.tab === 'mimir') {
      state.isMimirThread = false;
      state.tab = 'huginn';
    }
    if (WANTS_HISTORY && state._threadPushed) {
      state._threadPushed = false;
      // popstate handler will renderPanel; fall back to a direct render if not.
      try { history.back(); } catch (_) { renderPanel(); }
      setTimeout(() => { if (!state.chatId) renderPanel(); }, 60);
      return;
    }
    renderPanel();
  }

  function wireThread(panel) {
    panel.querySelector('#hgBack').onclick = () => goBack();
    const head = panel.querySelector('#hgThreadHead');
    const msgsBox = panel.querySelector('.hg-msgs');
    if (head && msgsBox) {
      // Было: на КАЖДЫЙ кадр скролла писался --hg-header-h (offsetHeight → reflow)
      // и пересчитывался unread-badge (reduce по чатам) → шапка «прыгала», лаги.
      // Стало: класс — только при смене порога; высота — максимум раз в кадр;
      // unread-badge считается один раз при монтировании, не на скролле.
      let lastScrolled = null;
      const syncHeadScroll = () => {
        const scrolled = msgsBox.scrollTop > 8;
        if (scrolled !== lastScrolled) {
          lastScrolled = scrolled;
          head.classList.toggle('is-scrolled', scrolled);
        }
      };
      const unreadAbove = state.chats.reduce((n, c) => {
        if (c.id === state.chatId) return n;
        return n + (Number(c.unread_count) || 0);
      }, 0);
      const badge = panel.querySelector('#hgBackBadge');
      if (badge) {
        const show = unreadAbove > 0;
        badge.toggleAttribute('hidden', !show);
        if (show) {
          badge.textContent = unreadAbove > 99 ? '99+' : String(unreadAbove);
          badge.setAttribute('aria-label', unreadAbove + ' непрочитанных');
        }
      }
      let headRaf = 0;
      const syncHeadHeight = () => {
        headRaf = 0;
        const h = head.offsetHeight || 56;
        panel.querySelector('.hg-thread')?.style.setProperty('--hg-header-h', h + 'px');
      };
      msgsBox.addEventListener('scroll', () => {
        syncHeadScroll();
        if (headRaf) return;
        headRaf = requestAnimationFrame(syncHeadHeight);
      }, { passive: true });
      syncHeadScroll();
      syncHeadHeight();
      if (badge) {
        badge.onclick = (e) => {
          e.stopPropagation();
          const first = msgsBox.querySelector('.hg-unread-sep') || msgsBox.querySelector('.hg-bubble');
          if (first) first.scrollIntoView({ behavior: 'smooth', block: 'start' });
        };
      }
    }
    const pinEl = panel.querySelector('#hgPinBanner');
    if (pinEl) {
      const jumpPin = () => {
        const pin = state.pins && state.pins[0];
        const id = pinEl.getAttribute('data-pin-mid')
          || (pin && (pin.message_id || pin.id || (pin.message && pin.message.id)));
        const target = id && msgsBox && msgsBox.querySelector('.hg-bubble[data-mid="' + id + '"]');
        if (target) {
          target.scrollIntoView({ behavior: 'smooth', block: 'center' });
          target.classList.add('is-pin-flash');
          setTimeout(() => target.classList.remove('is-pin-flash'), 1200);
        } else {
          showToast('Закреплённое сообщение не в текущей ленте');
        }
      };
      pinEl.onclick = jumpPin;
      pinEl.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); jumpPin(); } };
    }
    const profileBtn = panel.querySelector('#hgThreadProfile');
    if (profileBtn) {
      profileBtn.onclick = () => { openChatProfile(); };
    }
    const replyClr = panel.querySelector('#hgReplyClear');
    if (replyClr) replyClr.onclick = () => setReplyTo(null);
    const sendBtn = panel.querySelector('#hgSend');
    wireRecordingButton(sendBtn);
    const input = panel.querySelector('#hgInput');
    let morphTimer = null;
    input.addEventListener('input', () => {
      input.style.height = 'auto';
      input.style.height = Math.min(140, input.scrollHeight) + 'px';
      syncAiComposerBtn();
      if (state.chatId) saveDraft(state.chatId, (input.value || '').trim());
      clearTimeout(morphTimer);
      morphTimer = setTimeout(() => syncSendButton(), 50);
    });
    if ((input.value || '').trim()) {
      input.style.height = 'auto';
      input.style.height = Math.min(140, input.scrollHeight) + 'px';
      syncSendButton();
    }
    const coarse = window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
    input.addEventListener('keydown', (e) => {
      // F12: iPad / desktop Cmd|Ctrl+Enter → send (always)
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        sendBtn.click();
        return;
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        if (coarse || window.innerWidth <= 768) return; // mobile: newline
        e.preventDefault();
        sendBtn.click();
        return;
      }
      if (e.key === 'ArrowUp' && !(input.value || '').trim()) {
        e.preventDefault();
        editLastOwn();
      }
    });
    panel.querySelector('#hgAttach').onclick = openAttachMenu;
    panel.querySelector('#hgFile').onchange = () => {
      const file = panel.querySelector('#hgFile').files[0];
      if (!file) return;
      const isImg = /^image\//.test(file.type);
      if (isImg) {
        const url = URL.createObjectURL(file);
        state.pendingFile = { file, name: file.name, preview: url };
        renderPanel();
      } else {
        state.pendingFile = { file, name: file.name, preview: null };
        renderPanel();
      }
    };
    const clearAtt = panel.querySelector('#hgAttachClear');
    if (clearAtt) clearAtt.onclick = () => { state.pendingFile = null; renderPanel(); };
    const stickersBtn = panel.querySelector('#hgStickers');
    if (stickersBtn) stickersBtn.onclick = openStickers;
    const callBtn = panel.querySelector('#hgCallAudio');
    if (callBtn) callBtn.onclick = () => startHuginnCall('audio');
    const callVideoBtn = panel.querySelector('#hgCallVideo');
    if (callVideoBtn) callVideoBtn.onclick = () => startHuginnCall('video');
    const moreBtn = panel.querySelector('#hgThreadMore');
    if (moreBtn) {
      moreBtn.onclick = (ev) => {
        const el = document.createElement('div');
        el.className = 'hg-float hg-glass';
    el.setAttribute('data-role', 'menu');
        el.innerHTML = `<div class="hg-float-actions">
          <button type="button" data-a="invite">${ICO.invite}<span>Пригласить</span></button>
          <button type="button" data-a="collapse">${ICO.close}<span>Свернуть</span></button>
        </div>`;
        placeFloat(el, ev.clientX, ev.clientY);
        el.onclick = (e) => {
          const a = e.target.closest('[data-a]') && e.target.closest('[data-a]').getAttribute('data-a');
          if (!a) return;
          clearFloats();
          if (a === 'invite') inviteSomeone();
          if (a === 'collapse') setCollapsed(true);
        };
      };
    }
    const msgs = panel.querySelector('.hg-msgs');
    msgs.addEventListener('contextmenu', (e) => {
      const bubble = e.target.closest('.hg-bubble');
      if (!bubble || bubble.classList.contains('system')) return;
      e.preventDefault();
      openMsgMenu(Number(bubble.getAttribute('data-mid')), e.clientX, e.clientY);
    });
    msgs.addEventListener('dblclick', (e) => {
      // Чек-лист внутри сообщения должен обрабатывать повторные нажатия
      // только как переключение пункта, без быстрого добавления реакции.
      if (e.target.closest('.hg-checklist-row[data-check-item], .hg-checklist')) return;
      const bubble = e.target.closest('.hg-bubble');
      if (!bubble || bubble.classList.contains('system')) return;
      toggleReaction(Number(bubble.getAttribute('data-mid')), '👍');
    });
    // ТЗ 2.2 (P0) — свайп по сообщению → ответ. Тянем пузырь за пальцем,
    // порог 56px запускает setReplyTo (как в Telegram). Один жест на экране.
    let swipe = null;
    const SWIPE_TRIGGER = 56;
    const SWIPE_MAX = 84;
    msgs.addEventListener('touchstart', (e) => {
      const bubble = e.target.closest('.hg-bubble');
      if (!bubble || bubble.classList.contains('system')) return;
      const t = e.touches && e.touches[0];
      if (!t) return;
      swipe = { bubble, x: t.clientX, y: t.clientY, dx: 0, active: false, mid: Number(bubble.getAttribute('data-mid')) };
    }, { passive: true });
    msgs.addEventListener('touchmove', (e) => {
      if (!swipe) return;
      const t = e.touches && e.touches[0];
      if (!t) return;
      const dx = t.clientX - swipe.x;
      const dy = t.clientY - swipe.y;
      // Вертикальный скролл важнее: не перехватываем, если ушли вниз/вверх.
      if (!swipe.active && Math.abs(dy) > Math.abs(dx)) { swipe = null; return; }
      swipe.active = true;
      swipe.dx = Math.max(-SWIPE_MAX, Math.min(SWIPE_MAX, dx));
      swipe.bubble.style.transition = 'none';
      swipe.bubble.style.transform = 'translateX(' + swipe.dx + 'px)';
    }, { passive: true });
    const endSwipe = () => {
      if (!swipe) return;
      const s = swipe;
      swipe = null;
      const b = s.bubble;
      b.style.transition = 'transform 180ms cubic-bezier(.34,1.36,.64,1)';
      b.style.transform = '';
      if (Math.abs(s.dx) >= SWIPE_TRIGGER) {
        const msg = state.messages.find((m) => Number(m.id) === Number(s.mid));
        if (msg) { haptic('medium'); setReplyTo(msg); }
      }
    };
    msgs.addEventListener('touchend', endSwipe, { passive: true });
    msgs.addEventListener('touchcancel', endSwipe, { passive: true });
    // B12 hover 400ms / long-press
    msgs.addEventListener('pointerover', (e) => {
      const bubble = e.target.closest('.hg-bubble');
      if (!bubble || bubble.classList.contains('system')) return;
      clearTimeout(hoverTimer);
      hoverTimer = setTimeout(() => showQuickReact(bubble), 400);
    });
    msgs.addEventListener('pointerout', (e) => {
      if (!e.target.closest('.hg-bubble')) return;
      clearTimeout(hoverTimer);
    });
    let pressTimer = null;
    msgs.addEventListener('pointerdown', (e) => {
      // Не открываем quick-reaction при удержании пункта чек-листа.
      if (e.target.closest('.hg-checklist-row[data-check-item], .hg-checklist')) {
        clearTimeout(pressTimer);
        return;
      }
      const bubble = e.target.closest('.hg-bubble');
      if (!bubble || bubble.classList.contains('system')) return;
      pressTimer = setTimeout(() => showQuickReact(bubble), 450);
    });
    msgs.addEventListener('pointerup', () => clearTimeout(pressTimer));
    msgs.addEventListener('pointercancel', () => clearTimeout(pressTimer));
    msgs.addEventListener('scroll', () => {
      state.stickToBottom = isNearBottom(msgs, 40);
      updateScrollFab();
      root.querySelectorAll('.hg-quick-react').forEach((el) => el.remove());
    });
    const fab = panel.querySelector('#hgScrollFab');
    if (fab) fab.onclick = () => scrollMsgs(true);
    wireMsgInteractions(msgs);
    const stop = panel.querySelector('#hgRecStop');
    if (stop) stop.onclick = () => {
      if (state.recording && state.recording.status === 'preview') sendRecording();
      else finishRecordingPreview();
    };
    const cancelRec = panel.querySelector('#hgRecCancel');
    if (cancelRec) cancelRec.onclick = () => cancelRecording();
    const pauseRec = panel.querySelector('#hgRecPause');
    if (pauseRec) pauseRec.onclick = () => togglePauseRecording();
    const aiBtn = panel.querySelector('#hgAiEditorBtn');
    if (aiBtn) aiBtn.onclick = () => openAiEditorSheet();
    syncSendButton();
    syncAiComposerBtn();
    updateScrollFab();
    // Swipe-back (mobile): edge swipe right closes thread
    const thread = panel.querySelector('.hg-thread');
    if (thread && !thread._hgSwipe) {
      thread._hgSwipe = true;
      let sx = 0; let sy = 0; let tracking = false;
      thread.addEventListener('touchstart', (e) => {
        const t = e.changedTouches[0];
        if (!t || t.clientX > 28) { tracking = false; return; }
        sx = t.clientX; sy = t.clientY; tracking = true;
      }, { passive: true });
      thread.addEventListener('touchend', (e) => {
        if (!tracking) return;
        tracking = false;
        const t = e.changedTouches[0];
        if (!t) return;
        const dx = t.clientX - sx;
        const dy = Math.abs(t.clientY - sy);
        if (dx > 80 && dy < 60) {
          haptic('tab');
          goBack();
        }
      }, { passive: true });
    }
  }

  async function editLastOwn() {
    const mine = [...state.messages].reverse().find((m) =>
      Number(m.user_id) === Number(myId()) && !m.is_system && (m.message_type || 'text') === 'text'
    );
    if (!mine) { showToast('Нет своего сообщения для правки'); return; }
    const next = await hgPrompt({ title: 'Редактировать сообщение', value: mine.message || mine.text || '', okText: 'Сохранить' });
    if (next == null) return;
    const data = await api('/api/chat-groups/' + state.chatId + '/messages/' + mine.id, {
      method: 'PUT',
      body: { text: next }
    });
    if (data && data.success !== false && !data.error) {
      mine.message = next;
      mine.edited_at = new Date().toISOString();
      renderMessagesIntoBox();
    } else {
      showToast(data.error || 'Не удалось сохранить');
    }
  }

  async function sendText() {
    const input = root.querySelector('#hgInput');
    const text = (input && input.value || '').trim();
    if (!text || !state.chatId) return;
    const msgs = root.querySelector('.hg-msgs');
    const wasAtBottom = msgs
      ? (msgs.scrollHeight - msgs.scrollTop - msgs.clientHeight < 100)
      : true;
    input.value = '';
    input.style.height = 'auto';
    saveDraft(state.chatId, '');
    const reply = state.replyTo;
    state.replyTo = null;
    syncSendButton();
    haptic('send');
    const optimistic = {
      id: 'tmp-' + Date.now(),
      user_id: myId(),
      message: text,
      message_type: 'text',
      created_at: new Date().toISOString(),
      delivery_status: 'sending',
      reply_to_id: reply ? reply.id : null,
      reply_to: reply || null,
      reply_id: reply ? reply.id : null,
      reply_text: reply ? (reply.message || reply.text || '') : null,
      reply_user_name: reply ? (reply.user_name || peerLabelForUser(reply.user_id)) : null
    };
    optimistic._bounce = true;
    state.messages.push(optimistic);
    state.stickToBottom = wasAtBottom;
    renderPanel();
    // keep composer focused after send (nav stays hidden)
    requestAnimationFrame(() => {
      const inp = root && root.querySelector('#hgInput');
      if (inp) {
        inp.focus({ preventScroll: true });
        if (root) root.classList.add('is-composer-focus');
      }
      if (wasAtBottom) {
        const box = root && root.querySelector('.hg-msgs');
        if (box) box.scrollTo({ top: box.scrollHeight, behavior: 'smooth' });
      }
      const bub = root && root.querySelector('.hg-bubble[data-mid="' + optimistic.id + '"]');
      if (bub) setTimeout(() => { bub.classList.remove('is-bounce'); delete optimistic._bounce; }, 240);
    });
    const body = { text };
    if (reply && reply.id) body.reply_to_id = Number(reply.id);

    // ── Mimir AI path ─────────────────────────────────────────────
    if (isMimirMode()) {
      // Мост на складскую корзину (без LLM / без мутаций)
      const cartBridge = /^\/(корзина|cart|склад-корзина)\b/i.test(text)
        || /^(собери\s+корзину|нужен\s+список\s+на\s+склад|открой\s+корзину\s+склада)\b/i.test(text);
      if (cartBridge) {
        const replyMd = 'Откройте сборку списка на складе — там AI подберёт позиции, а в корзину попадёт только после вашего подтверждения.\n\n[Открыть сборку на складе](#/warehouse-v2?tab=catalog&assist=1)';
        state.messages = state.messages.filter((m) => m.id !== optimistic.id);
        state.messages.push({
          id: 'mimir-cart-' + Date.now(),
          user_id: myId(),
          message: text,
          message_type: 'text',
          created_at: new Date().toISOString(),
          delivery_status: 'sent'
        });
        state.messages.push({
          id: 'mimir-cart-bot-' + Date.now(),
          user_id: 0,
          message: replyMd,
          message_type: 'text',
          created_at: new Date().toISOString(),
          is_mimir_bot: true,
          user_name: 'Мимир'
        });
        renderMessagesIntoBox();
        try {
          if (location.hash.includes('/warehouse')) {
            if (window.AsgardWarehouseCart && typeof AsgardWarehouseCart.openAssist === 'function') {
              AsgardWarehouseCart.openAssist();
            } else {
              location.hash = '#/warehouse-v2?tab=catalog&assist=1';
            }
          } else {
            location.hash = '#/warehouse-v2?tab=catalog&assist=1';
          }
        } catch (_) {}
        return;
      }

      // Show AI-is-thinking placeholder
      const thinkingId = 'mimir-think-' + Date.now();
      const thinkingMsg = {
        id: thinkingId, user_id: 0, message: '…', message_type: 'text',
        created_at: new Date().toISOString(), is_mimir_bot: true, user_name: 'Мимир', _thinking: true
      };
      state.messages.push(thinkingMsg);
      const tBox = root && root.querySelector('.hg-msgs');
      if (tBox) { renderMessagesIntoBox(); if (wasAtBottom) tBox.scrollTo({ top: tBox.scrollHeight, behavior: 'smooth' }); }

      let data;
      try {
        data = await api('/api/chat-groups/' + state.chatId + '/mimir', { method: 'POST', body: { message: text } });
      } catch (e) {
        state.messages = state.messages.filter((m) => m.id !== thinkingId);
        optimistic._failed = true;
        optimistic.delivery_status = 'failed';
        haptic('error');
        renderMessagesIntoBox();
        showToast(e.message || 'Ошибка связи с Мимиром');
        return;
      }

      // Remove thinking bubble
      state.messages = state.messages.filter((m) => m.id !== thinkingId);

      if (data.user_message || data.mimir_message) {
        state.messages = state.messages.filter((m) => m.id !== optimistic.id);
        const userMsg = data.user_message;
        const aiMsg = data.mimir_message;
        if (userMsg && userMsg.id && !state.knownMsgIds.has(Number(userMsg.id))) {
          state.knownMsgIds.add(Number(userMsg.id));
          state.messages.push(Object.assign({}, userMsg, { delivery_status: 'delivered' }));
        }
        if (aiMsg) {
          const normalized = Object.assign({}, aiMsg, {
            is_mimir: true, is_mimir_bot: true, user_id: 0,
            user_name: aiMsg.user_name || 'Мимир', delivery_status: 'delivered'
          });
          if (normalized.id && !state.knownMsgIds.has(Number(normalized.id))) {
            state.knownMsgIds.add(Number(normalized.id));
            state.messages.push(normalized);
          }
        }
      } else if (data.error) {
        optimistic._failed = true;
        optimistic.delivery_status = 'failed';
        haptic('error');
        renderMessagesIntoBox();
        showToast(data.error || 'Мимир не ответил');
        return;
      }

      renderPanel();
      requestAnimationFrame(() => {
        const inp = root && root.querySelector('#hgInput');
        if (inp) { inp.focus({ preventScroll: true }); if (root) root.classList.add('is-composer-focus'); }
        if (wasAtBottom) { const box = root && root.querySelector('.hg-msgs'); if (box) box.scrollTo({ top: box.scrollHeight, behavior: 'smooth' }); }
      });
      return;
    }
    // ── Regular chat path ─────────────────────────────────────────
    const data = await api('/api/chat-groups/' + state.chatId + '/messages', {
      method: 'POST',
      body
    });
    if (data.message) {
      state.messages = state.messages.filter((m) => m.id !== optimistic.id);
      if (!state.knownMsgIds.has(data.message.id)) {
        state.knownMsgIds.add(data.message.id);
        data.message.delivery_status = data.message.is_read ? 'read' : 'delivered';
        state.messages.push(data.message);
      }
      renderPanel();
      requestAnimationFrame(() => {
        const inp = root && root.querySelector('#hgInput');
        if (inp) {
          inp.focus({ preventScroll: true });
          if (root) root.classList.add('is-composer-focus');
        }
        if (wasAtBottom) {
          const box = root && root.querySelector('.hg-msgs');
          if (box) box.scrollTo({ top: box.scrollHeight, behavior: 'smooth' });
        }
      });
    } else {
      optimistic._failed = true;
      optimistic.delivery_status = 'failed';
      haptic('error');
      renderMessagesIntoBox();
      showToast(data.error || 'Не удалось отправить');
    }
  }


  function renderVoiceRecordingHtml(recording) {
    const preview = recording.status === 'preview' || recording.status === 'sending';
    const sending = recording.status === 'sending';
    return '<div class="hg-rec-overlay" data-role="rec-chrome" data-status="' + esc(recording.status) + '">' +
      '<div class="hg-rec-overlay-inner">' +
        '<div class="hg-rec-left"><span class="hg-rec-dot"></span>' +
          '<span class="hg-rec-timer" id="hgRecTimer">' + esc(recording.timerText || '0:00,00') + '</span>' +
          '<span class="hg-rec-caption">' + (sending ? 'Отправка…' : preview ? 'Прослушайте запись' : recording.status === 'paused' ? 'Пауза' : 'Запись голоса') + '</span>' +
        '</div>' +
        (preview ? '<audio class="hg-rec-preview-audio" controls preload="metadata" src="' + esc(recording.previewUrl || '') + '"></audio>' :
          '<div class="hg-rec-wave" aria-label="Визуализация звука">' + recordingWaveHtml() + '</div>') +
        '<div class="hg-rec-right">' +
          '<button type="button" class="hg-rec-cancel" id="hgRecCancel" aria-label="Отмена"' + (sending ? ' disabled' : '') + '>Отмена</button>' +
          (preview ? '' : '<button type="button" class="hg-rec-pause" id="hgRecPause" aria-label="' + (recording.status === 'paused' ? 'Продолжить' : 'Пауза') + '">' + (recording.status === 'paused' ? (ICO.play || '▶') : (ICO.pause || 'Ⅱ')) + '</button>') +
          '<button type="button" class="hg-rec-send" id="hgRecStop" aria-label="' + (preview ? 'Отправить' : 'Остановить запись') + '"' + (sending ? ' disabled' : '') + '>' + (preview ? (sending ? '…' : (ICO.sendUp || ICO['arrow-up'] || '↑')) : (ICO.stop || ICO.square || '■')) + '</button>' +
        '</div>' +
      '</div></div>';
  }


  async function uploadSelected(file, messageType, durationSeconds, options) {
    options = options || {};
    if (!file || !state.chatId) throw new Error('Нет активного чата или файла');
    const fallbackName = options.fileName || (messageType === 'circle' ? 'circle.webm' : messageType === 'voice' ? 'voice.webm' : 'attachment');
    const fd = new FormData();
    if (messageType) fd.append('message_type', messageType);
    if (Number.isFinite(Number(durationSeconds)) && Number(durationSeconds) > 0) {
      fd.append('file_duration', String(Math.max(1, Math.round(Number(durationSeconds)))));
    }
    fd.append('file', file, file.name || fallbackName);
    const res = await fetch('/api/chat-groups/' + state.chatId + '/upload-file', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token() },
      body: fd
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error) {
      const messages = {
        413: 'Файл слишком большой (макс. 50 МБ)',
        415: 'Формат записи не поддерживается сервером',
        403: 'Нет доступа к этому чату',
        401: 'Сессия истекла. Войдите заново'
      };
      throw new Error(data.error || messages[res.status] || 'Не удалось отправить медиа (' + res.status + ')');
    }
    if (!data.message || !data.message.id) throw new Error('Сервер не подтвердил сохранение сообщения');
    const message = data.message;
    if (!state.knownMsgIds.has(Number(message.id))) {
      state.knownMsgIds.add(Number(message.id));
      state.messages.push(message);
      state.stickToBottom = true;
    }
    if (!options.deferRender) renderPanel();
    return message;
  }

  function getProtectedChatMediaUrl(fileUrl) {
    const raw = String(fileUrl || '');
    const match = raw.match(/(?:^|\/)uploads\/chat\/([A-Za-z0-9_.-]+)(?:[?#]|$)/);
    if (!match || !state.chatId) return null;
    return '/api/chat-groups/' + Number(state.chatId) + '/files/' + encodeURIComponent(match[1]);
  }

  async function ensureProtectedChatMedia(mediaEl) {
    if (!mediaEl) throw new Error('Медиаэлемент не найден');
    if (mediaEl.dataset.objectUrl && mediaEl.src) return mediaEl.src;
    if (mediaEl._hgMediaPromise) return mediaEl._hgMediaPromise;
    const url = getProtectedChatMediaUrl(mediaEl.getAttribute('data-protected-url'));
    if (!url) throw new Error('Некорректная ссылка на медиафайл');
    mediaEl._hgMediaPromise = (async () => {
      const res = await fetch(url, { headers: { Authorization: 'Bearer ' + token() } });
      if (!res.ok) throw new Error(res.status === 403 ? 'Нет доступа к медиафайлу' : 'Не удалось загрузить медиафайл');
      const blob = await res.blob();
      if (!blob.size) throw new Error('Медиафайл пуст');
      const objectUrl = URL.createObjectURL(blob);
      mediaEl.dataset.objectUrl = objectUrl;
      mediaEl.src = objectUrl;
      if (typeof mediaEl.load === 'function') mediaEl.load();
      return objectUrl;
    })().catch((error) => {
      mediaEl._hgMediaPromise = null;
      throw error;
    });
    return mediaEl._hgMediaPromise;
  }

  function releaseProtectedChatMedia(container) {
    if (!container || typeof URL === 'undefined' || typeof URL.revokeObjectURL !== 'function') return;
    container.querySelectorAll('audio[data-object-url],video[data-object-url]').forEach((mediaEl) => {
      try { mediaEl.pause(); } catch (_) {}
      try { URL.revokeObjectURL(mediaEl.dataset.objectUrl); } catch (_) {}
      delete mediaEl.dataset.objectUrl;
      mediaEl.removeAttribute('src');
    });
  }

  function formatRecTimer(sec) {
    const totalMs = Math.max(0, Math.floor(sec * 100));
    const m = Math.floor(totalMs / 6000);
    const s = Math.floor((totalMs % 6000) / 100);
    const cs = totalMs % 100;
    return m + ':' + String(s).padStart(2, '0') + ',' + String(cs).padStart(2, '0');
  }

  function formatMediaDuration(value) {
    let seconds = 0;
    if (typeof value === 'string' && value.includes(':')) {
      const parts = value.split(':').map(Number);
      if (parts.length === 2 && parts.every(Number.isFinite)) seconds = parts[0] * 60 + parts[1];
      else if (parts.length === 3 && parts.every(Number.isFinite)) seconds = parts[0] * 3600 + parts[1] * 60 + parts[2];
    } else {
      const numeric = Number(value);
      if (Number.isFinite(numeric)) seconds = numeric;
    }
    seconds = Math.max(0, Math.floor(seconds));
    return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
  }

  function recordingElapsed(recording) {
    if (!recording || !recording.startedAt) return 0;
    const now = recording.pausedAt ? recording.pausedAt : Date.now();
    return Math.max(0, now - recording.startedAt - (recording.pausedTotalMs || 0)) / 1000;
  }

  function toggleRecordMode() {
    const input = root && root.querySelector('#hgInput');
    if (isMimirMode() || (input && input.value.trim()) || state.pendingFile || state.recording) return;
    state.recordMode = state.recordMode === 'circle' ? 'voice' : 'circle';
    try { localStorage.setItem('hg_record_mode', state.recordMode); } catch (_) {}
    syncSendButton();
  }

  function bindRecordPointerLifecycle() {
    if (recordGestureBound) return;
    recordGestureBound = true;
    document.addEventListener('pointerup', (event) => {
      const press = activeRecordPress;
      if (!press || press.pointerId !== event.pointerId) return;
      clearTimeout(press.timerId);
      press.released = true;
      if (!press.started) {
        activeRecordPress = null;
        toggleRecordMode();
        return;
      }
      if (state.recording && state.recording.press === press
        && (state.recording.status === 'recording' || state.recording.status === 'paused')) {
        finishRecordingPreview();
      }
      activeRecordPress = null;
    }, true);
    document.addEventListener('pointercancel', (event) => {
      const press = activeRecordPress;
      if (!press || press.pointerId !== event.pointerId) return;
      clearTimeout(press.timerId);
      press.cancelled = true;
      activeRecordPress = null;
      if (state.recording && state.recording.press === press) cancelRecording(true);
    }, true);
  }

  function wireRecordingButton(sendBtn) {
    if (!sendBtn) return;
    bindRecordPointerLifecycle();
    bindRecordingLifecycle();
    sendBtn.onpointerdown = (event) => {
      if (isMimirMode() || state.recording) return;
      const input = root && root.querySelector('#hgInput');
      if ((input && input.value.trim()) || state.pendingFile) return;
      if (!event.isPrimary || (event.pointerType === 'mouse' && event.button !== 0)) return;
      event.preventDefault();
      if (activeRecordPress) return;
      const press = {
        pointerId: event.pointerId,
        pointerType: event.pointerType,
        mode: state.recordMode === 'circle' ? 'circle' : 'voice',
        started: false,
        released: false,
        cancelled: false,
        timerId: null
      };
      activeRecordPress = press;
      press.timerId = setTimeout(() => {
        if (activeRecordPress !== press || press.cancelled || press.released) return;
        press.started = true;
        recordMedia(press.mode, press).catch((error) => {
          if (state.recording && state.recording.press === press) cancelRecording(true);
          if (!press.cancelled) showToast(error.message || 'Не удалось начать запись');
        });
      }, 230);
    };
    sendBtn.oncontextmenu = (event) => event.preventDefault();
    sendBtn.onclick = (event) => {
      const input = root && root.querySelector('#hgInput');
      const hasPayload = !!((input && input.value.trim()) || state.pendingFile);
      if (!isMimirMode() && !hasPayload) {
        event.preventDefault();
        if (event.detail === 0) toggleRecordMode();
        return;
      }
      if (state.recording) return;
      if (state.pendingFile && state.pendingFile.file) {
        const file = state.pendingFile.file;
        state.pendingFile = null;
        uploadSelected(file).catch((error) => showToast(error.message || 'Не удалось загрузить файл'));
        return;
      }
      sendText();
    };
  }

  function clearRecordingRuntime(recording) {
    if (!recording) return;
    if (recording.timerId) {
      clearInterval(recording.timerId);
      recording.timerId = null;
    }
    if (recording.waveRaf) {
      cancelAnimationFrame(recording.waveRaf);
      recording.waveRaf = null;
    }
    try { if (recording.audioSource) recording.audioSource.disconnect(); } catch (_) {}
    try { if (recording.analyser) recording.analyser.disconnect(); } catch (_) {}
    recording.audioSource = null;
    recording.analyser = null;
    recording.drawWave = null;
    if (recording.audioContext && recording.audioContext.state !== 'closed') {
      try { recording.audioContext.close().catch(() => {}); } catch (_) {}
    }
    recording.audioContext = null;
    if (recording.stream) {
      recording.stream.getTracks().forEach((track) => {
        try { track.stop(); } catch (_) {}
      });
      recording.stream = null;
    }
  }

  function clearRecordingPreview(recording) {
    if (recording && recording.previewUrl) {
      try { URL.revokeObjectURL(recording.previewUrl); } catch (_) {}
      recording.previewUrl = null;
    }
    if (recording && recording.blob) recording.blob = null;
  }

  function clearRecordingUi() {
    document.querySelectorAll('.hg-circle-record').forEach((element) => element.remove());
    document.body.classList.remove('hg-circle-recording');
    setRecordingChrome(false);
  }

  function recordingWaveHtml() {
    return Array.from({ length: 28 }, (_, index) =>
      '<i style="height:' + (4 + ((index * 7) % 9)) + 'px"></i>'
    ).join('');
  }

  function startVoiceWaveform(recording) {
    if (!recording || !recording.stream) return;
    if (recording.drawWave) {
      recording.waveRaf = requestAnimationFrame(recording.drawWave);
      return;
    }
    const AudioContextClass = global.AudioContext || global.webkitAudioContext;
    if (!AudioContextClass) return;
    try {
      const context = new AudioContextClass();
      const source = context.createMediaStreamSource(recording.stream);
      const analyser = context.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      recording.audioContext = context;
      recording.audioSource = source;
      recording.analyser = analyser;
      const samples = new Uint8Array(analyser.fftSize);
      const draw = () => {
        if (state.recording !== recording || recording.status !== 'recording') return;
        analyser.getByteTimeDomainData(samples);
        let total = 0;
        for (let i = 0; i < samples.length; i++) {
          const value = (samples[i] - 128) / 128;
          total += value * value;
        }
        const level = Math.min(1, Math.sqrt(total / samples.length) * 3.2);
        const bars = root && root.querySelectorAll('.hg-rec-wave i');
        if (bars && bars.length) {
          bars.forEach((bar, index) => {
            const wave = 0.25 + (0.75 * Math.abs(Math.sin((index + 1) * 1.7 + Date.now() / 130)));
            bar.style.height = Math.max(3, 4 + level * wave * 26) + 'px';
          });
        }
        recording.waveRaf = requestAnimationFrame(draw);
      };
      recording.drawWave = draw;
      if (context.state === 'suspended') context.resume().catch(() => {});
      recording.waveRaf = requestAnimationFrame(draw);
    } catch (_) {}
  }

  function updateCircleRecordingUi(recording) {
    const overlay = document.querySelector('.hg-circle-record');
    if (!overlay || !recording) return;
    const timer = overlay.querySelector('#hgCircleTimer');
    if (timer) timer.textContent = recording.timerText || formatRecTimer(recordingElapsed(recording));
    const ring = overlay.querySelector('.hg-circle-progress circle');
    if (ring) {
      const length = 2 * Math.PI * 47;
      const elapsed = recordingElapsed(recording);
      ring.style.strokeDasharray = String(length);
      ring.style.strokeDashoffset = String(length * (1 - Math.min(1, elapsed / recording.maxDurationSec)));
    }
    overlay.classList.toggle('is-paused', recording.status === 'paused');
    const label = overlay.querySelector('.hg-circle-status-label');
    if (label) label.textContent = recording.status === 'paused' ? 'Пауза' : 'Запись кружка';
    const pause = overlay.querySelector('#hgCirclePause');
    if (pause) pause.innerHTML = recording.status === 'paused' ? (ICO.play || '▶') : (ICO.pause || 'Ⅱ');
  }

  function mountCircleOverlay(recording) {
    document.querySelectorAll('.hg-circle-record').forEach((element) => element.remove());
    const overlay = document.createElement('div');
    overlay.className = 'hg-circle-record' + (recording.status === 'preview' || recording.status === 'sending' ? ' is-preview' : '');
    overlay.setAttribute('data-role', 'circle-record');
    const preview = recording.status === 'preview' || recording.status === 'sending';
    overlay.innerHTML = '<div class="hg-circle-topbar">' +
      '<button type="button" class="hg-circle-flip" id="hgCircleFlip" aria-label="Переключить камеру"' + (preview ? ' hidden' : '') + '>' + (ICO.video || ICO.camera || '↻') + '</button>' +
      '<div class="hg-circle-status"><span class="hg-rec-dot"></span>' +
        '<span class="hg-rec-timer" id="hgCircleTimer">' + esc(recording.timerText || '0:00,00') + '</span>' +
        '<span class="hg-circle-status-label">' + (preview ? (recording.status === 'sending' ? 'Отправка…' : 'Предпросмотр') : recording.status === 'paused' ? 'Пауза' : 'Запись кружка') + '</span></div></div>' +
      '<div class="hg-circle-stage"><video class="hg-circle-preview" playsinline ' + (preview ? 'controls' : 'muted autoplay') + '></video>' +
        '<svg class="hg-circle-progress" viewBox="0 0 100 100" aria-hidden="true"><circle cx="50" cy="50" r="47"/></svg>' +
        '<div class="hg-circle-fallback" aria-hidden="true"></div></div>' +
      '<div class="hg-circle-controls">' +
        '<button type="button" class="hg-circle-cancel" id="hgCircleCancel"' + (recording.status === 'sending' ? ' disabled' : '') + '>Отмена</button>' +
        '<button type="button" class="hg-circle-pause" id="hgCirclePause"' + (preview ? ' hidden' : '') + '>' + (recording.status === 'paused' ? (ICO.play || '▶') : (ICO.pause || 'Ⅱ')) + '</button>' +
        '<button type="button" class="hg-circle-send" id="hgCircleAction" aria-label="' + (preview ? 'Отправить' : 'Остановить запись') + '"' + (recording.status === 'sending' ? ' disabled' : '') + '>' +
          (preview ? (recording.status === 'sending' ? '…' : (ICO.sendUp || ICO['arrow-up'] || '↑')) : (ICO.stop || ICO.square || '■')) + '</button></div>';
    document.body.appendChild(overlay);
    const video = overlay.querySelector('video');
    if (preview && recording.previewUrl) {
      video.src = recording.previewUrl;
      video.muted = false;
      video.controls = recording.status !== 'sending';
      video.load();
      overlay.classList.add('has-stream');
      overlay.querySelector('.hg-circle-fallback').hidden = true;
    } else if (recording.stream && video) {
      video.srcObject = recording.stream;
      video.muted = true;
      video.autoplay = true;
      video.play().catch(() => {});
      overlay.classList.add('has-stream');
    }
    overlay.querySelector('#hgCircleCancel').onclick = () => cancelRecording();
    const pause = overlay.querySelector('#hgCirclePause');
    if (pause) pause.onclick = () => togglePauseRecording();
    overlay.querySelector('#hgCircleAction').onclick = () => {
      if (preview) sendRecording();
      else finishRecordingPreview();
    };
    const flip = overlay.querySelector('#hgCircleFlip');
    if (flip && !preview) {
      flip.onclick = async () => {
        const track = recording.stream && recording.stream.getVideoTracks()[0];
        if (!track || typeof track.applyConstraints !== 'function') {
          showToast('Переключение камеры не поддерживается устройством');
          return;
        }
        const next = recording.facing === 'user' ? 'environment' : 'user';
        try {
          await track.applyConstraints({ facingMode: { ideal: next } });
          recording.facing = next;
        } catch (_) {
          showToast('Не удалось переключить камеру на этом устройстве');
        }
      };
    }
    updateCircleRecordingUi(recording);
    return overlay;
  }

  function finishRecordingPreview() {
    const recording = state.recording;
    if (!recording || (recording.status !== 'recording' && recording.status !== 'paused')) return;
    recording.status = 'stopping';
    if (recording.rec && recording.rec.state !== 'inactive') {
      try { recording.rec.stop(); } catch (_) {}
    }
  }

  function togglePauseRecording() {
    const recording = state.recording;
    if (!recording || !recording.rec) return;
    try {
      if (recording.status === 'recording') {
        if (typeof recording.rec.pause !== 'function' || recording.rec.state !== 'recording') {
          showToast('Пауза записи не поддерживается браузером');
          return;
        }
        recording.rec.pause();
        recording.pausedAt = Date.now();
        recording.status = 'paused';
      } else if (recording.status === 'paused') {
        if (typeof recording.rec.resume !== 'function' || recording.rec.state !== 'paused') {
          showToast('Продолжение записи не поддерживается браузером');
          return;
        }
        recording.rec.resume();
        recording.pausedTotalMs += Date.now() - recording.pausedAt;
        recording.pausedAt = 0;
        recording.status = 'recording';
      } else return;
      if (recording.kind === 'circle') {
        mountCircleOverlay(recording);
      } else {
        renderPanel();
        if (recording.status === 'recording') startVoiceWaveform(recording);
      }
    } catch (error) {
      showToast(error.message || 'Не удалось изменить состояние записи');
    }
  }

  function cancelRecording(silent) {
    const recording = state.recording;
    if (!recording) return;
    recording.discard = true;
    if (recording.rec && recording.rec.state !== 'inactive') {
      try { recording.rec.stop(); return; } catch (_) {}
    }
    clearRecordingRuntime(recording);
    clearRecordingPreview(recording);
    state.recording = null;
    clearRecordingUi();
    if (!silent && root && state.chatId) renderPanel();
  }

  function restoreComposerAfterRecording() {
    if (activeRecordPress) {
      clearTimeout(activeRecordPress.timerId);
      activeRecordPress.cancelled = true;
      activeRecordPress = null;
    }
    document.body.classList.remove('hg-circle-recording');
    if (root) {
      root.classList.remove('is-recording');
      const row = root.querySelector('.hg-composer-row');
      if (row) row.classList.remove('is-hidden-for-rec');
    }
    setRecordingChrome(false);
  }

  async function sendRecording() {
    const recording = state.recording;
    if (!recording || recording.status !== 'preview' || !recording.blob) return;
    if (recording.blob.size > 50 * 1024 * 1024) {
      showToast('Запись превышает лимит 50 МБ. Отмените её и запишите короче');
      return;
    }
    recording.status = 'sending';
    if (recording.kind === 'voice') renderPanel();
    else mountCircleOverlay(recording);
    const mime = recording.blob.type || (recording.kind === 'circle' ? 'video/webm' : 'audio/webm');
    const ext = mime.toLowerCase().includes('mp4') ? (recording.kind === 'circle' ? 'mp4' : 'm4a')
      : mime.toLowerCase().includes('ogg') ? 'ogg' : 'webm';
    const fileName = (recording.kind === 'circle' ? 'circle.' : 'voice.') + ext;
    const file = typeof File === 'function'
      ? new File([recording.blob], fileName, { type: mime })
      : recording.blob;
    try {
      await uploadSelected(file, recording.kind === 'circle' ? 'circle' : 'voice',
        recording.durationSeconds, { deferRender: true, fileName });
    } catch (error) {
      recording.status = 'preview';
      showToast(error.message || 'Не удалось отправить запись');
      if (recording.kind === 'circle') mountCircleOverlay(recording);
      else renderPanel();
      return;
    }

    // The server has confirmed the message. Always clear capture chrome and
    // restore the normal composer before rebuilding the current chat thread.
    clearRecordingPreview(recording);
    state.recording = null;
    clearRecordingUi();
    restoreComposerAfterRecording();
    if (root && state.chatId) renderPanel();
  }

  async function recordMedia(kind, press) {
    if (state.recording) return;
    if (!global.isSecureContext || !navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      throw new Error('Запись доступна только в защищённом контексте HTTPS и в поддерживаемом браузере');
    }
    if (typeof MediaRecorder === 'undefined') throw new Error('Браузер не поддерживает запись медиа');
    let stream = null;
    try {
      const constraints = kind === 'circle'
        ? {
          audio: { echoCancellation: true, noiseSuppression: true },
          video: { facingMode: { ideal: 'user' }, width: { ideal: 480 }, height: { ideal: 480 }, frameRate: { ideal: 24, max: 30 } }
        }
        : { audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } };
      stream = await navigator.mediaDevices.getUserMedia(constraints);
      if (press && (press.released || press.cancelled)) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      const candidates = kind === 'circle'
        ? ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4']
        : ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4', 'audio/webm'];
      let mime = '';
      if (typeof MediaRecorder.isTypeSupported === 'function') {
        mime = candidates.find((candidate) => MediaRecorder.isTypeSupported(candidate)) || '';
      }
      const recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
      const chunks = [];
      const recording = {
        rec: recorder,
        stream,
        chatId: Number(state.chatId),
        chunks,
        kind,
        press,
        status: 'recording',
        startedAt: Date.now(),
        pausedAt: 0,
        pausedTotalMs: 0,
        elapsed: 0,
        durationSeconds: 0,
        timerText: '0:00,00',
        timerId: null,
        waveRaf: null,
        audioContext: null,
        audioSource: null,
        analyser: null,
        drawWave: null,
        previewUrl: null,
        blob: null,
        discard: false,
        facing: 'user',
        maxDurationSec: kind === 'circle' ? 15 : 60
      };
      recorder.ondataavailable = (event) => {
        if (event.data && event.data.size > 0) chunks.push(event.data);
      };
      recorder.onerror = () => {
        recording.discard = true;
        showToast('Ошибка во время записи');
        cancelRecording(true);
      };
      recorder.onstop = () => {
        clearRecordingRuntime(recording);
        recording.durationSeconds = recordingElapsed(recording);
        if (recording.discard || state.recording !== recording || !chunks.length) {
          clearRecordingPreview(recording);
          if (state.recording === recording) state.recording = null;
          clearRecordingUi();
          if (root && state.chatId) renderPanel();
          return;
        }
        const actualMime = recorder.mimeType || mime || (kind === 'circle' ? 'video/webm' : 'audio/webm');
        const blob = new Blob(chunks, { type: actualMime });
        if (!blob.size || recording.durationSeconds < 0.35) {
          state.recording = null;
          clearRecordingUi();
          showToast('Запись слишком короткая — попробуйте ещё раз');
          if (root && state.chatId) renderPanel();
          return;
        }
        recording.blob = blob;
        recording.previewUrl = URL.createObjectURL(blob);
        recording.status = 'preview';
        recording.timerText = formatRecTimer(recording.durationSeconds);
        if (kind === 'circle') mountCircleOverlay(recording);
        else renderPanel();
      };

      recorder.start(250);
      state.recording = recording;
      setRecordingChrome(true);
      if (kind === 'circle') {
        document.body.classList.add('hg-circle-recording');
        mountCircleOverlay(recording);
      } else {
        renderPanel();
        startVoiceWaveform(recording);
      }
      recording.timerId = setInterval(() => {
        if (state.recording !== recording || (recording.status !== 'recording' && recording.status !== 'paused')) return;
        recording.elapsed = recordingElapsed(recording);
        recording.timerText = formatRecTimer(recording.elapsed);
        if (kind === 'circle') updateCircleRecordingUi(recording);
        else {
          const timer = root && root.querySelector('#hgRecTimer');
          if (timer) timer.textContent = recording.timerText;
        }
        if (recording.elapsed >= recording.maxDurationSec) finishRecordingPreview();
      }, 100);
    } catch (error) {
      if (stream) stream.getTracks().forEach((track) => { try { track.stop(); } catch (_) {} });
      if (state.recording && state.recording.press === press) {
        clearRecordingRuntime(state.recording);
        state.recording = null;
        clearRecordingUi();
      }
      throw error;
    }
  }

  function bindRecordingLifecycle() {
    if (window._hgRecordingLifecycleBound) return;
    window._hgRecordingLifecycleBound = true;
    window.addEventListener('pagehide', () => {
      if (state.recording) cancelRecording(true);
      if (activeRecordPress) {
        activeRecordPress.cancelled = true;
        clearTimeout(activeRecordPress.timerId);
        activeRecordPress = null;
      }
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && state.recording) cancelRecording();
    });
  }

  async function openStickers() {
    const smile = root && root.querySelector('#hgStickers');
    const existing = root && root.querySelector('.hg-sheet-stickers');
    if (existing) {
      existing.remove();
      if (smile) smile.classList.remove('is-open');
      return;
    }
    clearFloats();
    const FALLBACK = ['👍', '❤️', '🔥', '👏', '😂', '🎉', '✅', '🚀', '💼', '📌', '🎯', '⭐'];
    const sheet = document.createElement('div');
    sheet.className = 'hg-sheet hg-sheet-stickers hg-glass';
    sheet.setAttribute('data-role', 'menu');
    sheet.setAttribute('role', 'dialog');
    sheet.setAttribute('aria-label', 'Эмодзи');
    const emojiGrid = FALLBACK.map((e) =>
      `<button type="button" class="hg-sticker-emoji" data-emoji="${e}" title="${e}">${e}</button>`
    ).join('');
    sheet.innerHTML = `<div class="hg-sticker-label">Эмодзи</div><div class="hg-sticker-grid" data-sticker-grid="1" data-emoji-grid="1">${emojiGrid}</div><div class="hg-sticker-packs" id="hgStickerPacks"></div><button type="button" class="hg-sheet-close" data-close>Закрыть</button>`;
    const thread = root.querySelector('.hg-thread');
    if (!thread) return;
    thread.appendChild(sheet);
    if (smile) smile.classList.add('is-open');
    if (root) root.classList.add('is-composer-focus');
    sheet.querySelector('[data-close]').onclick = () => {
      sheet.remove();
      if (smile) smile.classList.remove('is-open');
    };
    // Stickers catalog (backend /stickers); emoji grid stays as a quick fallback.
    api('/api/chat-groups/stickers').then((cat) => {
      const packs = (cat && cat.packs) || [];
      const box = sheet.querySelector('#hgStickerPacks');
      if (!box || !packs.length) return;
      box.innerHTML = packs.map((p) => `<div class="hg-sticker-label">${esc(p.name || p.slug)}</div>
        <div class="hg-sticker-grid">${(p.stickers || []).map((s) => `<button type="button" class="hg-sticker-emoji" data-sid="${s.id}" title="Стикер">${s.emoji || '🖼'}</button>`).join('')}</div>`).join('');
      box.querySelectorAll('[data-sid]').forEach((btn) => {
        btn.onclick = async () => {
          try {
            const d = await api('/api/chat-groups/' + state.chatId + '/stickers', {
              method: 'POST', body: { sticker_id: Number(btn.getAttribute('data-sid')) }
            });
            const msg = d.message || d;
            if (msg && msg.id) {
              state.knownMsgIds.add(Number(msg.id));
              state.messages.push(msg);
              state.stickToBottom = true;
              renderPanel();
            }
          } catch (e) { showToast(e.message || 'Стикер'); }
          sheet.remove();
          if (smile) smile.classList.remove('is-open');
        };
      });
    }).catch(() => {});
    sheet.querySelectorAll('[data-emoji]').forEach((btn) => {
      btn.onclick = async () => {
        const emoji = btn.getAttribute('data-emoji');
        const data2 = await api('/api/chat-groups/' + state.chatId + '/messages', {
          method: 'POST',
          body: { text: emoji, message_type: 'sticker' }
        });
        if (data2.message || data2.id) {
          const msg = data2.message || data2;
          state.knownMsgIds.add(Number(msg.id));
          state.messages.push(msg);
          state.stickToBottom = true;
          renderPanel();
        }
        sheet.remove();
        if (smile) smile.classList.remove('is-open');
      };
    });
  }

  /** Метки участника чата (chat_member_tags): добавить/удалить чипы. */
  async function openMemberTags(m, hostEl) {
    const uid = m.user_id || m.id;
    const chatId = state.chatId;
    if (!uid || !chatId) return;
    const nm = m.name || m.user_name || ('User ' + uid);
    hostEl.querySelectorAll('.hg-tags-pop').forEach((x) => x.remove());
    const pop = document.createElement('div');
    pop.className = 'hg-attach-menu hg-glass hg-tags-pop';
    pop.setAttribute('data-role', 'menu');
    pop.innerHTML = `<div class="hg-tags-title">Метки · ${esc(nm)}</div>
      <div class="hg-tags-list" id="hgTagsList"><span class="hg-muted">Загрузка…</span></div>
      <div class="hg-tags-add">
        <input id="hgTagInput" placeholder="Новая метка" maxlength="32" />
        <button type="button" id="hgTagAdd" class="hg-chip">Добавить</button>
      </div>
      <button type="button" class="hg-sheet-close" data-close>Закрыть</button>`;
    hostEl.appendChild(pop);
    pop.querySelector('[data-close]').onclick = () => pop.remove();

    const renderTags = async () => {
      const list = pop.querySelector('#hgTagsList');
      try {
        const { tags } = await api('/api/chat-groups/' + chatId + '/members/' + uid + '/tags');
        list.innerHTML = (tags || []).length
          ? tags.map((t) => `<span class="hg-tag-chip">${esc(t.tag)}<button type="button" data-del="${t.id}" aria-label="Убрать">✕</button></span>`).join('')
          : '<span class="hg-muted">Пока нет меток</span>';
        list.querySelectorAll('[data-del]').forEach((b) => {
          b.onclick = async () => {
            try { await api('/api/chat-groups/' + chatId + '/members/' + uid + '/tags/' + b.getAttribute('data-del'), { method: 'DELETE' }); } catch (_) {}
            renderTags();
          };
        });
      } catch (e) { list.innerHTML = `<span class="hg-muted">${esc(e.message || 'Ошибка')}</span>`; }
    };
    pop.querySelector('#hgTagAdd').onclick = async () => {
      const inp = pop.querySelector('#hgTagInput');
      const tag = (inp.value || '').trim();
      if (!tag) return;
      try {
        await api('/api/chat-groups/' + chatId + '/members/' + uid + '/tags', { method: 'POST', body: { tag } });
        inp.value = '';
        renderTags();
      } catch (e) { showToast(e.message || 'Не удалось добавить метку'); }
    };
    renderTags();
  }

  function clearFloats() {
    if (!root) return;
    root.querySelectorAll('.hg-float, .hg-sheet, .hg-attach-menu, .hg-compose-sheet, .hg-chat-profile, .hg-ai-sheet').forEach((el) => el.remove());
    const smile = root.querySelector('#hgStickers');
    if (smile) smile.classList.remove('is-open');
  }

  /**
   * Подтверждение в стиле дока (вместо нативного confirm).
   * Возвращает Promise<boolean>. Работает и в CRM, и на мобильном /h/.
   */
  function hgConfirm({ title, body, okText, cancelText, danger } = {}) {
    return new Promise((resolve) => {
      clearFloats();
      const host = sheetHost() || document.body;
      const el = document.createElement('div');
      el.className = 'hg-sheet hg-confirm-sheet';
      el.setAttribute('role', 'dialog');
      el.setAttribute('aria-label', title || 'Подтверждение');
      el.innerHTML = `
        <div class="hg-confirm-title">${esc(title || 'Подтверждение')}</div>
        ${body ? `<div class="hg-confirm-body">${esc(body)}</div>` : ''}
        <div class="hg-confirm-actions">
          <button type="button" class="hg-confirm-btn" data-cancel>${esc(cancelText || 'Отмена')}</button>
          <button type="button" class="hg-confirm-btn is-primary${danger ? ' is-danger' : ''}" data-ok>${esc(okText || 'OK')}</button>
        </div>`;
      (root || host).appendChild(el);
      const done = (v) => { el.remove(); resolve(v); };
      el.querySelector('[data-cancel]').onclick = () => done(false);
      el.querySelector('[data-ok]').onclick = () => done(true);
    });
  }

  /** Ввод строки в стиле дока (вместо нативного prompt). Promise<string|null>. */
  function hgPrompt({ title, value, placeholder, okText } = {}) {
    return new Promise((resolve) => {
      clearFloats();
      const host = sheetHost() || document.body;
      const el = document.createElement('div');
      el.className = 'hg-sheet hg-confirm-sheet';
      el.setAttribute('role', 'dialog');
      el.setAttribute('aria-label', title || 'Ввод');
      el.innerHTML = `
        <div class="hg-confirm-title">${esc(title || '')}</div>
        <input type="text" class="hg-confirm-input" value="${esc(value || '')}" placeholder="${esc(placeholder || '')}" />
        <div class="hg-confirm-actions">
          <button type="button" class="hg-confirm-btn" data-cancel>Отмена</button>
          <button type="button" class="hg-confirm-btn is-primary" data-ok>${esc(okText || 'Готово')}</button>
        </div>`;
      (root || host).appendChild(el);
      const input = el.querySelector('.hg-confirm-input');
      const done = (v) => { el.remove(); resolve(v); };
      el.querySelector('[data-cancel]').onclick = () => done(null);
      el.querySelector('[data-ok]').onclick = () => done(input.value.trim() || null);
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') done(input.value.trim() || null); });
      setTimeout(() => { try { input.focus(); input.select(); } catch (_) {} }, 30);
    });
  }

  /**
   * Расположить всплывающее меню в пределах панели Huginn (не только чат-треда).
   * В списке контактов `.hg-thread` нет — поэтому host берём универсально.
   */
  function placeFloat(el, clientX, clientY) {
    clearFloats();
    const host = (root && root.querySelector('#hgPanel')) || root;
    if (!host) return;
    host.appendChild(el);
    const rect = host.getBoundingClientRect();
    const w = 260;
    const h = 230;
    let left = clientX - rect.left;
    let top = clientY - rect.top;
    left = Math.max(8, Math.min(left, Math.max(8, rect.width - w - 8)));
    top = Math.max(8, Math.min(top, Math.max(8, rect.height - h - 8)));
    el.style.left = left + 'px';
    el.style.top = top + 'px';
  }

  async function toggleReaction(messageId, emoji, btnEl) {
    if (!messageId || !emoji || !state.chatId) return;
    haptic('light');
    const data = await api('/api/chat-groups/' + state.chatId + '/messages/' + messageId + '/reaction', {
      method: 'POST',
      body: { emoji }
    });
    const msg = state.messages.find((m) => Number(m.id) === Number(messageId));
    if (msg) {
      if (data && data.reactions && typeof data.reactions === 'object') {
        msg.reactions = data.reactions;
      } else {
        const uid = myId();
        msg.reactions = Object.assign({}, msg.reactions || {});
        let arr = Array.isArray(msg.reactions[emoji]) ? msg.reactions[emoji].slice() : [];
        const idx = arr.findIndex((x) => Number(x) === Number(uid));
        if (idx >= 0) arr.splice(idx, 1);
        else arr.push(uid);
        if (!arr.length) delete msg.reactions[emoji];
        else msg.reactions[emoji] = arr;
      }
      const uid = myId();
      msg.my_reactions = Object.keys(msg.reactions || {}).filter((k) => reactionHasMe(msg.reactions[k], uid));
    }
    if (btnEl) {
      btnEl.classList.add('is-pop');
      setTimeout(() => btnEl.classList.remove('is-pop'), 320);
    }
    clearFloats();
    root && root.querySelectorAll('.hg-quick-react').forEach((el) => el.remove());
    renderMessagesIntoBox();
  }

  function openReactions(messageId, x, y) {
    const el = document.createElement('div');
    el.className = 'hg-float hg-glass';
    el.setAttribute('data-role', 'menu');
    const emojis = ['👍', '❤️', '🔥', '👏', '😂', '👀', '✅', '❗'];
    el.innerHTML = `<div class="hg-float-grid">${emojis.map((e) =>
      `<button type="button" data-e="${e}">${e}</button>`
    ).join('')}</div>`;
    placeFloat(el, x, y);
    el.querySelectorAll('[data-e]').forEach((btn) => {
      btn.onclick = () => toggleReaction(messageId, btn.getAttribute('data-e'));
    });
  }

  function openMsgMenu(messageId, x, y) {
    const pinnedIds = new Set((state.pins || []).map((p) => Number(p.message_id || (p.message && p.message.id))));
    const target = state.messages.find((m) => Number(m.id) === Number(messageId));
    const mine = !!(target && Number(target.user_id) === Number(myId()));
    const chat = state.chats.find((c) => Number(c.id) === Number(state.chatId)) || {};
    const canDeleteAll = mine || !!(chat.my_role === 'owner' || chat.my_role === 'admin'
      || chat.is_owner === true || chat.is_admin === true);
    const el = document.createElement('div');
    el.className = 'hg-float hg-glass';
    el.setAttribute('data-role', 'menu');
    el.innerHTML = `<div class="hg-float-actions">
      <button type="button" data-a="react">${ICO.smile}<span>Реакция</span></button>
      <button type="button" data-a="reply">${ICO.reply}<span>Ответить</span></button>
      <button type="button" data-a="pin">${ICO.pin || ICO.bookmark || '📌'}<span>${pinnedIds.has(Number(messageId)) ? 'Открепить' : 'Закрепить'}</span></button>
      <button type="button" data-a="forward">${ICO.forward}<span>Переслать</span></button>
      <button type="button" data-a="copy">${ICO.copy}<span>Копировать</span></button>
      <button type="button" data-a="delete-me">${ICO.trash}<span>Удалить у себя</span></button>
      ${canDeleteAll ? `<button type="button" class="danger" data-a="delete">${ICO.trash}<span>Удалить у всех</span></button>` : ''}
    </div>`;
    placeFloat(el, x, y);
    el.onclick = async (e) => {
      const btn = e.target.closest('[data-a]');
      if (!btn) return;
      const a = btn.getAttribute('data-a');
      const msg = state.messages.find((m) => Number(m.id) === Number(messageId));
      if (a === 'react') { openReactions(messageId, x, y); return; }
      if (a === 'pin') {
        try {
          if (pinnedIds.has(Number(messageId))) {
            await api('/api/chat-groups/' + state.chatId + '/pin/' + messageId, { method: 'DELETE' });
            state.pins = (state.pins || []).filter((p) => Number(p.message_id || (p.message && p.message.id)) !== Number(messageId));
            showToast('Откреплено');
          } else {
            await api('/api/chat-groups/' + state.chatId + '/pin/' + messageId, { method: 'POST', body: {} });
            const m = state.messages.find((x) => Number(x.id) === Number(messageId));
            state.pins = [{ message_id: Number(messageId), message: m || null }];
            showToast('Закреплено');
          }
          renderPanel();
        } catch (err) {
          showToast(err.message || 'Не удалось закрепить');
        }
        return;
      }
      if (a === 'copy' && msg) {
        try { await navigator.clipboard.writeText(humanizeDisplayText(msg.message || '', msg)); } catch (_) {}
      }
      if (a === 'delete-me' && msg) {
        await api('/api/chat-groups/' + state.chatId + '/messages/' + messageId + '?scope=me', { method: 'DELETE' });
        state.messages = state.messages.filter((m) => Number(m.id) !== Number(messageId));
        renderPanel();
        return;
      }
      if (a === 'delete' && msg) {
        await api('/api/chat-groups/' + state.chatId + '/messages/' + messageId, { method: 'DELETE' });
        state.messages = state.messages.filter((m) => Number(m.id) !== Number(messageId));
        renderPanel();
        return;
      }
      if (a === 'forward' && msg) {
        openForwardSheet(messageId);
        return;
      }
      if (a === 'reply' && msg) {
        setReplyTo(msg);
      }
      clearFloats();
    };
  }

  /** Шит пересылки: список чатов вместо prompt('ID'). */
  async function openForwardSheet(messageId) {
    clearFloats();
    const host = sheetHost();
    root.querySelectorAll('.hg-forward-sheet').forEach((el) => el.remove());
    const el = document.createElement('div');
    el.className = 'hg-forward-sheet hg-sheet hg-compose-sheet';
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-label', 'Переслать сообщение');
    el.innerHTML = `
      <div class="hg-compose-head">
        <button type="button" class="hg-icon-btn hg-compose-x" id="hgFwdClose" aria-label="Закрыть"><span aria-hidden="true">✕</span></button>
        <strong>Переслать</strong>
        <span class="hg-icon-btn" aria-hidden="true"></span>
      </div>
      <div class="hg-compose-search-wrap">
        <span class="hg-compose-search-ico" aria-hidden="true">${ICO.search || '🔍'}</span>
        <input class="hg-search" id="hgFwdSearch" placeholder="Поиск чата" />
      </div>
      <div class="hg-compose-body"><div class="hg-compose-list" id="hgFwdList"><div class="hg-empty">Загрузка…</div></div></div>`;
    host.appendChild(el);
    el.querySelector('#hgFwdClose').onclick = () => el.remove();
    const listEl = el.querySelector('#hgFwdList');
    const chats = (state.chats || []).filter((c) => !c._seed && Number(c.id) > 0);
    const render = (q) => {
      const qq = String(q || '').toLowerCase().trim();
      const rows = chats.filter((c) => !qq || String(c.name || '').toLowerCase().includes(qq));
      if (!rows.length) { listEl.innerHTML = '<div class="hg-empty">Нет чатов</div>'; return; }
      listEl.innerHTML = rows.map((c) => {
        const nm = displayChatName ? displayChatName(c) : (c.name || 'Чат');
        return `<button type="button" class="hg-contact-row hg-compose-row" data-cid="${c.id}">
          <div class="hg-contact-av" style="${avatarStyle(c.peer_avatar || c.avatar_url || '', nm)}">${avatarInner(c.peer_avatar || c.avatar_url || '', nm)}</div>
          <div class="hg-contact-meta"><div class="hg-contact-name">${esc(nm)}</div></div>
        </button>`;
      }).join('');
      listEl.querySelectorAll('.hg-compose-row').forEach((r) => {
        r.onclick = async () => {
          const cid = Number(r.getAttribute('data-cid'));
          try {
            await api('/api/chat-groups/' + state.chatId + '/messages/' + messageId + '/forward', {
              method: 'POST',
              body: { target_chat_id: cid }
            });
            el.remove();
            showToast('Переслано');
          } catch (e) { showToast(e.message || 'Не удалось переслать'); }
        };
      });
    };
    render('');
    el.querySelector('#hgFwdSearch').oninput = (e) => render(e.target.value);
  }

  async function openInviteSheet(opts) {
    clearFloats();
    const preset = opts || {};
    root.querySelectorAll('.hg-invite-sheet').forEach((el) => el.remove());
    const host = sheetHost();
    const el = document.createElement('div');
    el.className = 'hg-invite-sheet hg-sheet hg-compose-sheet';
    el.setAttribute('data-role', 'card');
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-label', 'Пригласить в Хугинн');
    el.innerHTML = `
      <div class="hg-sheet__header">
        <button type="button" class="hg-sheet__close" id="hgInviteClose" aria-label="Закрыть"><span aria-hidden="true">✕</span></button>
        <strong>Пригласить</strong>
      </div>
      <div class="hg-invite-fields">
        <input id="hgInviteName" class="h-field" placeholder="Имя (необязательно)" autocomplete="name" value="${esc(preset.name || '')}" />
        <input id="hgInvitePhone" class="h-field" placeholder="Телефон" inputmode="tel" autocomplete="tel" />
        <input id="hgInviteEmail" class="h-field" placeholder="Email" inputmode="email" autocomplete="email" />
      </div>
      <div class="hg-invite-modes" role="tablist" aria-label="Куда отправить">
        <button type="button" class="hg-compose-mode is-active" data-ich="auto" role="tab" aria-selected="true">Авто</button>
        <button type="button" class="hg-compose-mode" data-ich="email" role="tab" aria-selected="false">На почту</button>
        <button type="button" class="hg-compose-mode" data-ich="sms" role="tab" aria-selected="false">По SMS</button>
        <button type="button" class="hg-compose-mode" data-ich="none" role="tab" aria-selected="false">Только ссылка</button>
      </div>
      <button type="button" class="hg-invite-submit" id="hgInviteSubmit">Отправить приглашение</button>
      <div class="hg-invite-hint">Ссылка действует 24 часа. «Авто»: MAX → SMS → почта. Ссылку всегда можно скопировать и переслать вручную.</div>
      <div class="hg-invite-result" id="hgInviteResult" hidden></div>`;
    host.appendChild(el);
    el.querySelector('#hgInviteClose').onclick = () => el.remove();
  let channel = 'auto';
  const ichBtns = Array.from(el.querySelectorAll('[data-ich]'));
  const modesEl = el.querySelector('.hg-invite-modes');
  if (modesEl) modesEl.style.setProperty('--hg-seg-n', String(ichBtns.length || 1));
  const slideSeg = (btn) => {
    const idx = ichBtns.indexOf(btn);
    if (modesEl && idx >= 0) modesEl.style.setProperty('--hg-segment-offset', (idx * 100) + '%');
  };
  el.querySelectorAll('[data-ich]').forEach((btn) => {
    btn.onclick = () => {
      channel = btn.getAttribute('data-ich');
      el.querySelectorAll('[data-ich]').forEach((b) => {
        const on = b === btn;
        b.classList.toggle('is-active', on);
        b.setAttribute('aria-selected', on ? 'true' : 'false');
      });
      slideSeg(btn);
      const needEmail = channel === 'email';
      const needPhone = channel === 'sms';
      // «Авто» пробует всё: подсвечиваем оба поля как активные.
      el.querySelector('#hgInviteEmail').style.opacity = needPhone ? '0.5' : '1';
      el.querySelector('#hgInvitePhone').style.opacity = needEmail ? '0.5' : '1';
    };
  });
    const submit = el.querySelector('#hgInviteSubmit');
    const resultBox = el.querySelector('#hgInviteResult');
    const showResult = (fullUrl, delivery, inviteUrl) => {
      const CH = { max: 'MAX', sms: 'SMS', email: 'почту', none: null };
      let sentText;
      if (delivery && delivery.sent) {
        const chName = CH[delivery.channel] || delivery.channel;
        sentText = 'Отправлено в ' + esc(chName) + (delivery.to ? ' на ' + esc(delivery.to) : '');
      } else if (delivery && delivery.error) {
        // Честно показываем, ЧТО пробовали: каскад мог не найти ни одного канала
        // (номер не в MAX, Mango не подтверждает доставку, email не указан).
        const tried = (delivery.attempts || []).map((a) => (CH[a.channel] || a.channel) + (a.ok ? '✓' : '✗')).join(' ');
        sentText = 'Автодоставка не удалась' + (tried ? ' (' + esc(tried) + ')' : '') + '. Ссылку можно скопировать и переслать вручную.';
      } else {
        sentText = 'Ссылка готова — скопируйте и отправьте вручную.';
      }
      resultBox.hidden = false;
      // Ссылка показывается ВСЕГДА (раньше её видел только отправитель в чате):
      // если SMS/MAX не дошли — можно переслать любым своим каналом.
      resultBox.innerHTML = `<div class="hg-invite-result-text">${sentText}</div>
        <div class="hg-invite-link-row">
          <input class="hg-invite-link-input h-field" id="hgInviteLinkInput" readonly value="${esc(fullUrl)}" />
          <button type="button" class="hg-invite-copy" id="hgInviteCopy">Скопировать</button>
        </div>`;
      const copy = resultBox.querySelector('#hgInviteCopy');
      if (copy) copy.onclick = async () => {
        try { await navigator.clipboard.writeText(fullUrl); showToast('Ссылка скопирована'); } catch (_) {
          const inp = resultBox.querySelector('#hgInviteLinkInput');
          if (inp) { inp.focus(); inp.select(); try { document.execCommand('copy'); showToast('Ссылка скопирована'); } catch (_) {} }
        }
      };
      // Автовыделение ссылки по тапу — чтобы удобно было копировать на телефоне.
      const linkInp = resultBox.querySelector('#hgInviteLinkInput');
      if (linkInp) linkInp.onclick = () => { try { linkInp.select(); } catch (_) {} };
    };
    submit.onclick = async () => {
      const phone = (el.querySelector('#hgInvitePhone').value || '').trim();
      const email = (el.querySelector('#hgInviteEmail').value || '').trim();
      const displayName = (el.querySelector('#hgInviteName').value || '').trim() || phone || email || null;
      if (channel === 'email' && !email) { showToast('Укажите email'); return; }
      if (channel === 'sms' && !phone) { showToast('Укажите телефон'); return; }
      // «Авто»: достаточно ЛЮБОГО контакта — каскад выберет доступный канал.
      if (channel === 'auto' && !phone && !email) { showToast('Укажите телефон или email'); return; }
      if (channel === 'none' && !phone && !email) { showToast('Укажите телефон или email'); return; }
      submit.disabled = true;
      try {
        const body = { phone: phone || null, email: email || null, display_name: displayName, channel };
        if (opts && opts.chatId) body.chat_id = opts.chatId;
        else if (state.chatId) body.chat_id = state.chatId;
        const data = await api('/api/chat-groups/invites', { method: 'POST', body });
        if (data.full_url) {
          showResult(data.full_url, data.delivery, data.invite_url);
          const ch = data.delivery && data.delivery.channel;
          const chHuman = { max: 'MAX', sms: 'SMS', email: 'почту' }[ch];
          showToast(data.delivery && data.delivery.sent
            ? ('Приглашение отправлено' + (chHuman ? ' в ' + chHuman : ''))
            : 'Ссылка готова — скопируйте и перешлите');
          submit.disabled = false;
        } else {
          showToast(data.error || 'Не удалось создать приглашение');
          submit.disabled = false;
        }
      } catch (e) {
        showToast(e.message || 'Ошибка приглашения');
        submit.disabled = false;
      }
    };
  }

  async function inviteSomeone() {
    await openInviteSheet({ chatId: state.chatId || null });
  }

  /* F11 AI Editor sheet — /api/chat-groups/ai/* (not Mimir) */
  async function openAiEditorSheet() {
    const input = root && root.querySelector('#hgInput');
    const original = (input && input.value) || '';
    if (!aiEligible(original)) {
      showToast('ИИ-редактор: наберите хотя бы пару слов');
      return;
    }
    clearFloats();
    root.querySelectorAll('.hg-ai-sheet,.hg-ai-style-sheet').forEach((el) => el.remove());
    let styles = { presets: [], custom: [] };
    try {
      styles = await api('/api/chat-groups/ai/styles');
    } catch (_) {}
    const el = document.createElement('div');
    el.className = 'hg-ai-sheet hg-sheet hg-glass';
    el.setAttribute('data-role', 'card');
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-label', 'ИИ-редактор');
    const tabIco = {
      translate: ICO.languages || ICO.globe || '🌐',
      style: ICO.wand || ICO.sparkles || '✨',
      grammar: ICO.check || ICO['check-circle'] || '✓'
    };
    const genBtn = `<button type="button" class="hg-ai-style" data-style="clarify"><span class="hg-ai-style-ico">💬</span><span>Генерация</span></button>`;
    const createBtn = `<button type="button" class="hg-ai-style" data-new-style="1"><span class="hg-ai-style-ico">✨</span><span>Создать</span></button>`;
    const presetOrder = ['formal', 'viking', 'short', 'tribal', 'corp', 'zen', 'biblical', 'friendly', 'clarify'];
    const presets = styles.presets || [];
    const byId = Object.fromEntries(presets.map((s) => [s.id, s]));
    const ordered = presetOrder.map((id) => byId[id]).filter(Boolean)
      .concat(presets.filter((s) => !presetOrder.includes(s.id)));
    const presetHtml = ordered.map((s) =>
      `<button type="button" class="hg-ai-style" data-style="${esc(s.id)}"><span class="hg-ai-style-ico">${esc(s.icon_emoji || '✦')}</span><span>${esc(s.name)}</span></button>`
    ).join('');
    const customHtml = (styles.custom || []).map((s) =>
      `<button type="button" class="hg-ai-style" data-style-id="${s.id}"><span class="hg-ai-style-ico">${esc(s.icon_emoji || '✦')}</span><span>${esc(s.name)}</span></button>`
    ).join('');
    el.innerHTML = `
      <div class="hg-ai-sheet-head">
        <button type="button" class="hg-ai-close hg-ai-close--circle" aria-label="Закрыть"><span aria-hidden="true">✕</span></button>
        <strong>ИИ-редактор</strong>
        <span class="hg-ai-info hg-ai-close--circle" title="Обработка на сервере CRM, тексты не используются для обучения моделей">ⓘ</span>
      </div>
      <div class="hg-ai-tabs" role="tablist">
        <button type="button" class="hg-ai-tab" data-tab="translate"><span class="hg-ai-tab-ico">${tabIco.translate}</span><span>Перевод</span></button>
        <button type="button" class="hg-ai-tab is-active" data-tab="style"><span class="hg-ai-tab-ico">${tabIco.style}</span><span>Стилизация</span></button>
        <button type="button" class="hg-ai-tab" data-tab="grammar"><span class="hg-ai-tab-ico">${tabIco.grammar}</span><span>Исправление</span></button>
      </div>
      <div class="hg-ai-body">
        <div class="hg-ai-pane" data-pane="translate" hidden>
          <div class="hg-ai-label-row"><span>Оригинал: русский</span>
            <button type="button" class="hg-ai-link" data-expand-orig="1">развернуть</button>
          </div>
          <div class="hg-ai-orig">${esc(original)}</div>
          <label class="hg-ai-label hg-ai-lang-row">Перевод
            <select id="hgAiLang" class="hg-ai-lang"><option value="английский">английский</option><option value="немецкий">немецкий</option><option value="китайский">китайский</option></select>
          </label>
        </div>
        <div class="hg-ai-pane" data-pane="style">
          <div class="hg-ai-styles">${genBtn}${createBtn}${presetHtml}${customHtml}</div>
          <input type="text" class="hg-ai-field hg-ai-field--pill" id="hgAiStylePrompt" placeholder="Генерация текста, формул, таблиц…" maxlength="500" readonly value="">
        </div>
        <div class="hg-ai-pane" data-pane="grammar" hidden>
          <div class="hg-ai-label-row"><span>Оригинал</span>
            <button type="button" class="hg-ai-link" data-expand-orig="1">развернуть</button>
          </div>
          <div class="hg-ai-orig">${esc(original)}</div>
        </div>
        <div class="hg-ai-result-box">
          <div class="hg-ai-label-row"><span>Результат</span>
            <div class="hg-ai-result-tools">
              <label class="hg-ai-emoji-tog hg-ai-emoji-radio"><input type="checkbox" id="hgAiEmoji"> <span class="hg-ai-radio"></span> Эмодзи</label>
              <button type="button" class="hg-ai-tool-btn" id="hgAiCopy" title="Копировать" aria-label="Копировать"><span aria-hidden="true">⧉</span></button>
            </div>
          </div>
          <div class="hg-ai-result" id="hgAiResult"></div>
          <div class="hg-ai-error" id="hgAiError" hidden></div>
        </div>
      </div>
      <div class="hg-ai-actions">
        <button type="button" class="hg-ai-primary hg-ai-primary--pill" id="hgAiRun">Сгенерировать</button>
        <button type="button" class="hg-ai-round" id="hgAiRefresh" title="Повторить" aria-label="Повторить">${ICO.refresh || ICO.rotate || '↻'}</button>
        <button type="button" class="hg-ai-primary hg-ai-primary--pill" id="hgAiApply" hidden>Применить</button>
        <button type="button" class="hg-ai-round" id="hgAiSend" hidden title="Отправить">${ICO.send || '➤'}</button>
      </div>`;
    const thread = root.querySelector('.hg-thread') || root;
    thread.appendChild(el);
    let tab = 'style';
    let styleId = 'formal';
    let lastOut = '';
    const setTab = (t) => {
      tab = t;
      el.querySelectorAll('.hg-ai-tab').forEach((b) => b.classList.toggle('is-active', b.getAttribute('data-tab') === t));
      el.querySelectorAll('.hg-ai-pane').forEach((p) => { p.hidden = p.getAttribute('data-pane') !== t; });
    };
    el.querySelectorAll('.hg-ai-tab').forEach((b) => { b.onclick = () => setTab(b.getAttribute('data-tab')); });
    el.querySelector('.hg-ai-close').onclick = () => el.remove();
    el.querySelectorAll('.hg-ai-style').forEach((b) => {
      b.onclick = async () => {
        if (b.getAttribute('data-new-style')) {
          openNewStyleSheet(async (created) => {
            if (created && created.style) {
              styleId = String(created.style.id);
              showToast('Стиль создан');
              el.remove();
              openAiEditorSheet();
            }
          });
          return;
        }
        el.querySelectorAll('.hg-ai-style').forEach((x) => x.classList.remove('is-active'));
        b.classList.add('is-active');
        styleId = b.getAttribute('data-style-id') || b.getAttribute('data-style') || 'formal';
      };
    });
    const runBtn = el.querySelector('#hgAiRun');
    const applyBtn = el.querySelector('#hgAiApply');
    const sendBtn = el.querySelector('#hgAiSend');
    const refreshBtn = el.querySelector('#hgAiRefresh');
    const resultEl = el.querySelector('#hgAiResult');
    const errEl = el.querySelector('#hgAiError');
    const copyBtn = el.querySelector('#hgAiCopy');
    el.querySelectorAll('[data-expand-orig]').forEach((b) => {
      b.onclick = () => {
        el.querySelectorAll('.hg-ai-orig').forEach((o) => o.classList.toggle('is-expanded'));
      };
    });
    const runRewrite = async () => {
      runBtn.disabled = true;
      if (refreshBtn) refreshBtn.disabled = true;
      resultEl.textContent = '…';
      if (errEl) { errEl.hidden = true; errEl.textContent = ''; }
      try {
        const body = {
          text: original,
          mode: tab === 'translate' ? 'translate' : (tab === 'style' ? 'style' : 'grammar'),
          emoji: !!(el.querySelector('#hgAiEmoji') && el.querySelector('#hgAiEmoji').checked)
        };
        if (body.mode === 'translate') body.target_lang = el.querySelector('#hgAiLang').value;
        if (body.mode === 'style') body.style_id = styleId;
        const data = await api('/api/chat-groups/ai/rewrite', { method: 'POST', body });
        if (data.error || (!data.text && data.ok === false)) {
          throw new Error(data.error || 'ИИ недоступен');
        }
        lastOut = data.text || '';
        resultEl.textContent = lastOut;
        /* After result: Применить (primary) + round send; refresh stays for retry */
        if (lastOut) {
          runBtn.hidden = true;
          applyBtn.hidden = false;
          sendBtn.hidden = false;
          if (refreshBtn) refreshBtn.hidden = true;
        } else {
          runBtn.hidden = false;
          applyBtn.hidden = true;
          sendBtn.hidden = true;
          if (refreshBtn) refreshBtn.hidden = false;
        }
      } catch (e) {
        lastOut = '';
        resultEl.textContent = '';
        applyBtn.hidden = true;
        sendBtn.hidden = true;
        runBtn.hidden = false;
        runBtn.textContent = 'Сгенерировать';
        if (refreshBtn) refreshBtn.hidden = false;
        const msg = e.message || 'Ошибка ИИ';
        if (errEl) {
          errEl.hidden = false;
          errEl.textContent = msg + ' — нажмите «Повторить»';
        } else {
          resultEl.textContent = msg;
        }
        showToast(msg);
      }
      runBtn.disabled = false;
      if (refreshBtn) refreshBtn.disabled = false;
    };
    runBtn.onclick = runRewrite;
    if (refreshBtn) refreshBtn.onclick = runRewrite;
    if (copyBtn) {
      copyBtn.onclick = async () => {
        if (!lastOut) return;
        try {
          await navigator.clipboard.writeText(lastOut);
          showToast('Скопировано');
        } catch (_) {
          showToast('Не удалось скопировать');
        }
      };
    }
    applyBtn.onclick = () => {
      if (!input || !lastOut) return;
      input.value = lastOut;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      el.remove();
    };
    sendBtn.onclick = () => {
      if (!input || !lastOut) return;
      input.value = lastOut;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      el.remove();
      const send = root.querySelector('#hgSend');
      if (send) send.click();
    };
  }

  function openNewStyleSheet(onCreated) {
    root.querySelectorAll('.hg-ai-style-sheet').forEach((el) => el.remove());
    const el = document.createElement('div');
    el.className = 'hg-ai-style-sheet hg-sheet hg-glass';
    el.setAttribute('data-role', 'card');
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-label', 'Новый стиль');
    el.innerHTML = `
      <div class="hg-ai-sheet-head">
        <button type="button" class="hg-ai-close hg-ai-close--circle" aria-label="Закрыть"><span aria-hidden="true">✕</span></button>
        <strong>Новый стиль</strong>
        <span style="width:36px"></span>
      </div>
      <div class="hg-ai-body hg-ai-body--new-style">
        <div class="hg-ai-style-avatar" aria-hidden="true"><span class="hg-ai-style-face">☺+</span></div>
        <input type="text" class="hg-ai-field hg-ai-field--pill" id="hgNewStyleName" placeholder="Название стиля (например, «Pirate»)" maxlength="64">
        <textarea class="hg-ai-field hg-ai-field-area hg-ai-field--pill" id="hgNewStylePrompt" placeholder="Инструкция (например: «Пиши как лихой пират. Используй слова «йо-хо-хо», «полундра», «приятель» и говори о сокровищах и море»)" rows="4" maxlength="4000"></textarea>
      </div>
      <div class="hg-ai-actions hg-ai-actions--stack">
        <label class="hg-ai-emoji-tog hg-ai-profile-tog hg-ai-emoji-radio" id="hgNewStylePublicRow">
          <input type="checkbox" id="hgNewStylePublic"> <span class="hg-ai-radio" aria-hidden="true"></span>
          <span>Со ссылкой на мой профиль</span>
        </label>
        <button type="button" class="hg-ai-primary hg-ai-primary--pill" id="hgNewStyleCreate">Создать</button>
      </div>`;
    const host = root.querySelector('.hg-thread') || root;
    host.appendChild(el);
    el.querySelector('.hg-ai-close').onclick = () => el.remove();
    el.querySelector('#hgNewStyleCreate').onclick = async () => {
      const name = (el.querySelector('#hgNewStyleName').value || '').trim();
      const promptText = (el.querySelector('#hgNewStylePrompt').value || '').trim();
      if (!name || !promptText) {
        showToast('Укажите название и инструкцию');
        return;
      }
      try {
        const created = await api('/api/chat-groups/ai/styles', {
          method: 'POST',
          body: { name, prompt: promptText, icon_emoji: '✦' }
        });
        const withProfile = !!(el.querySelector('#hgNewStylePublic') && el.querySelector('#hgNewStylePublic').checked);
        if (withProfile && created.style && created.style.id) {
          try {
            await api('/api/chat-groups/ai/styles/' + created.style.id + '/share', {
              method: 'POST',
              body: { with_profile_link: true }
            });
          } catch (_) {}
        }
        el.remove();
        if (typeof onCreated === 'function') onCreated(created);
      } catch (e) {
        showToast(e.message || 'Ошибка создания стиля');
      }
    };
  }

  /* F11 AI Editor — chips removed (visual wave) */

  /** 1:1 call via HuginnCall (LiveKit). Replaces the old PBX dial-to-phone path. */
  async function startHuginnCall(kind) {
    const chat = state.chats.find((c) => Number(c.id) === Number(state.chatId)) || {};
    if (isMimirMode() || isGroupChat(chat)) {
      showToast('Звонок доступен в личном чате');
      return;
    }
    if (!global.HuginnCall) {
      showToast('Звонки недоступны');
      return;
    }
    try {
      await global.HuginnCall.start(kind);
    } catch (e) {
      const msg = e && e.message ? e.message : 'Не удалось позвонить';
      showToast(msg.includes('занят') ? 'Трубка занята' : msg);
    }
  }

  /** Чаты: закреплённые сверху, затем по времени последнего сообщения (TG-порядок). */
  function sortChatsByActivity() {
    state.chats.sort((a, b) => {
      const pa = (a.is_pinned || a.pinned_at) ? 1 : 0;
      const pb = (b.is_pinned || b.pinned_at) ? 1 : 0;
      if (pa !== pb) return pb - pa;
      const ta = a.last_message_at ? new Date(a.last_message_at).getTime() : 0;
      const tb = b.last_message_at ? new Date(b.last_message_at).getTime() : 0;
      return tb - ta;
    });
  }

  function ingestMessage(msg, chatId) {
    if (!msg || msg.id == null) return false;
    const mid = Number(msg.id);
    const cid = Number(chatId || msg.chat_id);
    if (!Number.isFinite(mid)) return false;
    const chat = state.chats.find((c) => Number(c.id) === cid);
    if (chat) {
      chat.last_message = humanizeDisplayText(msg.message || '', msg);
      chat.last_message_at = msg.created_at || new Date().toISOString();
      chat.last_message_type = msg.message_type || chat.last_message_type;
      if (msg.user_id != null) chat.last_message_user_id = msg.user_id;
      if (cid !== Number(state.chatId)) {
        chat.unread_count = (Number(chat.unread_count) || 0) + 1;
      }
      // Поднять чат наверх и обновить бейдж — даже если док свёрнут/на другой вкладке.
      sortChatsByActivity();
    }
    // Бейдж рейла/иконки обновляем ВСЕГДА (не зависит от смонтированного списка).
    syncRailBadge();
    if (cid !== Number(state.chatId)) {
      // Список виден — перерисуем; иначе достаточно бейджа + сортировки в state.
      const listBox = root && root.querySelector('#hgList');
      if (listBox) {
        renderChatList(root.querySelector('#hgSearch') && root.querySelector('#hgSearch').value);
      }
    }
    if (cid === Number(state.chatId) && !state.knownMsgIds.has(mid)) {
      state.knownMsgIds.add(mid);
      state.messages.push(msg);
      const box = root && root.querySelector('.hg-msgs');
      if (box) {
        const near = isNearBottom(box, 40);
        renderMessagesIntoBox();
        if (near) scrollMsgs(true);
        else updateScrollFab();
      } else {
        renderPanel();
      }
      api('/api/chat-groups/' + cid + '/read', {
        method: 'POST',
        body: { last_message_id: mid }
      }).catch(() => {});
      return true;
    }
    if (!state.chatId) {
      renderChatList(root.querySelector('#hgSearch') && root.querySelector('#hgSearch').value);
      renderPresenceStrip();
    }
    return false;
  }

  function onLiveEvent(event, data) {
    if (event === 'chat:new_message' && data) {
      const msg = data.message || data;
      const chatId = data.chat_id || (msg && msg.chat_id);
      ingestMessage(msg, chatId);
    }
    if (event === 'chat:read' && data && Number(data.chat_id) === Number(state.chatId)) {
      state.messages.forEach((m) => {
        if (Number(m.user_id) === Number(myId()) && Number(m.id) <= Number(data.message_id)) m.is_read = true;
      });
      renderMessagesIntoBox();
    }
    if (event === 'chat:transcript_ready' && data && Number(data.chat_id) === Number(state.chatId)) {
      const m = state.messages.find((x) => Number(x.id) === Number(data.message_id));
      if (m) {
        m.metadata = Object.assign({}, m.metadata || {}, { transcript: data.transcript, transcript_status: 'done' });
        // Patch thread only — avoid full panel rebuild lag
        if (root && root.querySelector('.hg-msgs')) renderMessagesIntoBox();
        else renderPanel();
      }
    }
    if (event === 'presence:online' || event === 'presence:offline') {
      if (data && data.user_id) {
        // Socket event is a HINT ONLY — never a source of truth. Writing
        // `online` from the socket was the «миражи» source (a hidden tab keeps
        // its SSE socket alive). Reconcile from the honest last_seen_at endpoint
        // and repaint; state.presence.online is then only ever honest.
        warmPresence();
        refreshPeerPresence();
        if (!state.chatId) renderPanel();
        else renderChatList(state.searchQ);
      }
    }
    if (event === 'chat:message_deleted' && data) {
      const mid = Number(data.message_id);
      if (!mid) return;
      const chat = state.chats.find((c) => Number(c.id) === Number(data.chat_id));
      if (chat && chat.last_message_id && Number(chat.last_message_id) === mid) chat.last_message = '';
      if (Number(data.chat_id) === Number(state.chatId)) {
        state.messages = state.messages.filter((m) => Number(m.id) !== mid);
        renderMessagesIntoBox();
      }
      renderChatList(state.searchQ);
    }
    if (event === 'chat:message_edited' && data) {
      const mid = Number(data.message_id);
      if (Number(data.chat_id) !== Number(state.chatId) || !mid) return;
      const m = state.messages.find((x) => Number(x.id) === mid);
      if (m) {
        m.message = data.message != null ? data.message : m.message;
        m.is_edited = true;
        renderMessagesIntoBox();
      }
    }
    if (event === 'chat:cleared' && data && Number(data.chat_id) === Number(state.chatId)) {
      state.messages = [];
      renderMessagesIntoBox();
    }
    if (event === 'chat:deleted' && data && data.chat_id != null) {
      state.chats = state.chats.filter((c) => Number(c.id) !== Number(data.chat_id));
      if (Number(data.chat_id) === Number(state.chatId)) closeChat();
      renderChatList(state.searchQ);
    }
  }

  /** Pull own profile (avatar_url/name) into localStorage before first render. */
  async function refreshMyAvatar() {
    try {
      const data = await api('/api/users/me');
      const u = data && (data.user || data);
      if (!u) return;
      const cur = JSON.parse(localStorage.getItem('asgard_user') || '{}');
      const merged = { ...cur, ...u };
      localStorage.setItem('asgard_user', JSON.stringify(merged));
      if (global.AsgardAuth) global.AsgardAuth.user = merged;
    } catch (_) { /* best-effort */ }
  }

  /** Bulk presence map for the whole chat list + contacts (not just the open chat). */
  async function warmPresence() {
    try {
      const data = await api('/api/chat-groups/presence/all');
      (data.presence || []).forEach((p) => {
        state.presence[p.user_id] = Object.assign({}, state.presence[p.user_id] || {}, p);
      });
    } catch (_) {}
  }

  let _presenceTimer = null;
  function startPresencePolling() {
    if (_presenceTimer) return;
    _presenceTimer = setInterval(() => { warmPresence().then(() => {
      if (!state.chatId && state.tab === 'huginn') { renderChatList(state.searchQ); renderPresenceStrip(); }
    }); }, 30000);
  }

  let _mounting = null;
  async function mount() {
    if (!token()) return;
    if (_mounting) return _mounting;
    _mounting = (async () => {
      applyFxMode(localStorage.getItem('hg_power_saving') || localStorage.getItem('hg_fx'));
      ensureDom();
      // Parallel loaders must not take each other down: if chats 403/401 (guest
      // permission gap) the dock still has to render with an honest state.
      await Promise.allSettled([loadFolders(), loadChats(), loadStories(), loadBirthdays()]);
      // Own avatar must be fresh on boot: without this the «Моя» circle falls
      // back to initials until the user opens Settings (enrichMyProfile).
      await refreshMyAvatar();
      syncRailBadge();
      refreshSettingsDot();
      try { await warmPresence(); } catch (_) {}
      renderPanel();
      if (global.HuginnSSE) {
        global.HuginnSSE.start();
        global.HuginnSSE.on('*', onLiveEvent);
        // ТЗ/DS §5.3 (S56–S58): показывать «соединение…» в шапке чата, когда
        // лента SSE рвётся, и снимать при восстановлении. Раньше setConnecting
        // вызывался только из capture-API и в рантайме не работал.
        global.HuginnSSE.on('connected', () => setConnecting(false));
        global.HuginnSSE.on('error', () => setConnecting(true));
      }
      if (global.HuginnCall) {
        global.HuginnCall.mount();
        // Причина завершения звонка — тостом, а не молчаливым закрытием
        // оверлея (жалоба «модалка открылась и сразу закрылась»).
        if (typeof global.HuginnCall.on === 'function') {
          global.HuginnCall.on('notice', (e) => {
            const msg = e && e.message;
            if (msg) showToast(msg);
          });
        }
      }
      startPresencePolling();
    })().finally(() => { _mounting = null; });
    return _mounting;
  }

  function closeChat() {
    state.chatId = null;
    state.messages = [];
    state.settingsProfileOpen = false;
    state.settingsEditOpen = false;
    renderPanel();
  }

  // Standalone PWA: system/gesture Back unwinds the in-app stack.
  if (WANTS_HISTORY && typeof window !== 'undefined') {
    window.addEventListener('popstate', () => {
      if (state.chatId) {
        state._threadPushed = false;
        state.chatId = null;
        state.replyTo = null;
        if (state.isMimirThread || state.tab === 'mimir') {
          state.isMimirThread = false;
          state.tab = 'huginn';
        }
        renderPanel();
      }
    });
  }

  global.HuginnDock = {
    mount,
    open: (tab) => {
      setCollapsed(false);
      if (tab && typeof tab === 'string') state.tab = tab;
      else state.tab = 'huginn';
      syncRailActive();
      renderPanel();
      notifyLayout();
    },
    collapse: () => setCollapsed(true),
    openTab,
    getTab: () => state.tab,
    getChatId: () => state.chatId,
    getState: () => state,
    isCollapsed: () => state.collapsed,
    isPanelOpen: (tab) => !!root && !state.collapsed && state.tab === tab,
    // Alias used by huginn_ting.js when polling the Ting panel. Without it the
    // 30s refresh exits immediately and the room list never updates.
    isTabOpen: (tab) => !!root && state.tab === tab,
    isUsable,
    setPhoneRail,
    openChat,
    closeChat,
    refreshOpenChat,
    _showQuickReact: showQuickReact,
    PANEL_W,
    /** Capture/SBS helpers — not for product UI */
    _capture: {
      getState: () => state,
      patchState: (fn) => { if (typeof fn === 'function') fn(state); },
      setTab: (tab) => { state.tab = tab; renderPanel(); },
      setMobileNav: (nav) => {
        state.mobileNav = nav;
        if (root) {
          root.querySelectorAll('[data-mnav]').forEach((b) => {
            b.classList.toggle('is-active', b.getAttribute('data-mnav') === nav);
          });
        }
        renderPanel();
      },
      rerender: () => renderPanel(),
      syncBadge: () => syncRailBadge(),
      /** Visual-only record chrome for capture (no MediaRecorder). */
      showRecChrome: (kind = 'voice') => {
        state.recording = {
          kind,
          chatId: Number(state.chatId),
          status: 'recording',
          facing: 'user',
          maxDurationSec: kind === 'circle' ? 15 : 60,
          locked: false,
          label: kind === 'circle' ? 'Запись кружка…' : 'Запись голоса…',
          timerText: kind === 'circle' ? '0:00,00' : '0:02,02',
          elapsed: kind === 'circle' ? 0 : 2.02,
          discard: false,
          rec: { state: 'recording', stop() {} },
          cancel: () => {},
          send: () => {}
        };
        setRecordingChrome(true);
        if (kind === 'circle') {
          mountCircleOverlay(state.recording);
          document.body.classList.add('hg-circle-recording');
        } else {
          renderPanel();
        }
      },
      clearRecChrome: () => {
        clearRecordingUi();
        document.body.classList.remove('hg-circle-recording');
        state.recording = null;
        setRecordingChrome(false);
        renderPanel();
      },
      /** Visual-only outgoing voice bubble for S07 capture. */
      showVoiceDemo: () => {
        const box = root && root.querySelector('.hg-msgs');
        if (!box) return;
        box.querySelectorAll('.hg-capture-voice').forEach((el) => el.remove());
        box.querySelectorAll('.hg-bubble').forEach((b) => { b.setAttribute('data-cap-hide', '1'); b.style.display = 'none'; });
        const pauseIco = ICO.pause || '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>';
        const el = document.createElement('div');
        el.className = 'hg-bubble me voice hg-capture-voice';
        el.setAttribute('data-mid', 'capture-voice');
        el.innerHTML = `<div class="hg-voice is-paused" data-voice-src="">
          <button type="button" class="hg-voice-play" aria-label="Пауза">${pauseIco}</button>
          <div class="hg-voice-wave" aria-hidden="true">${voiceWaveBars(11, { count: 52, played: 0.7 })}</div>
          <span class="hg-voice-dur">0:11</span>
        </div>
        <span class="hg-meta"><span class="hg-time">21:09</span><span class="hg-ticks is-read">✓✓</span></span>`;
        box.appendChild(el);
        el.scrollIntoView({ block: 'center' });
        const ta = root.querySelector('#hgInput');
        if (ta) { ta.value = ''; ta.dispatchEvent(new Event('input', { bubbles: true })); }
      },
      clearVoiceDemo: () => {
        const box = root && root.querySelector('.hg-msgs');
        if (!box) return;
        box.querySelectorAll('.hg-capture-voice').forEach((el) => el.remove());
        box.querySelectorAll('.hg-bubble[data-cap-hide]').forEach((b) => {
          b.removeAttribute('data-cap-hide');
          b.style.display = '';
        });
      },
      setConnecting: (on) => setConnecting(!!on),
      setListEdit: (on) => {
        state.listEditMode = !!on;
        if (!on) state.selectedChatIds = new Set();
        else if (!state.selectedChatIds.size && state.chats[0]) {
          state.selectedChatIds = new Set([Number(state.chats[0].id)]);
        }
        try { document.body.classList.toggle('hg-list-edit', !!on); } catch (_) {}
        renderPanel();
      },
      setReplyDemo: () => {
        const msg = state.messages.find((m) => (m.message || m.text)) || {
          id: 'cap-reply', user_id: 0, user_name: 'Коллега', message: 'Исходное сообщение для ответа'
        };
        setReplyTo(msg);
      },
      /** Открыть композер приглашения / истории (для захвата и e2e). */
      openInvite: () => openInviteSheet(),
      openStory: () => openStoryComposer(),
      openStoryViewer: (id) => openStoryViewer(id)
    }
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      if (document.body && document.body.dataset.huginnAutostart !== '0') {
        // autostart only if shell opted in
      }
    });
  }
})(typeof window !== 'undefined' ? window : global);
