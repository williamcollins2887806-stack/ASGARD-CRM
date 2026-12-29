/**
 * Общая папка офиса — проводник (vanilla).
 * API: /api/shared-drive · визуал: assets/css/shared-drive.css
 *
 * Транспорт на бэкенде — FUSE-мост через libsmbclient (ядро CIFS не годится:
 * на прод-ядре нет nls_utf8, кириллица в именах превращается в «?»).
 */
window.AsgardSharedDrivePage = (function () {
  'use strict';

  const ALL_ROLES = [
    'ADMIN', 'PM', 'HEAD_PM', 'TO', 'HEAD_TO', 'BUH', 'HR', 'HR_MANAGER', 'PROC',
    'WAREHOUSE', 'CHIEF_ENGINEER', 'OFFICE_MANAGER',
    'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV',
  ];

  // Офисный и системный мусор — прячем и на клиенте (бэкенд тоже фильтрует).
  const JUNK = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini', '$RECYCLE.BIN', 'System Volume Information']);
  const JUNK_RE = /^(~\$|\.smbdelete|\._)/;

  const ICONS = {
    chev: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6"/></svg>',
    folder: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round"><path d="M3 7a2 2 0 012-2h3.5l2 2.5H19a2 2 0 012 2V17a2 2 0 01-2 2H5a2 2 0 01-2-2V7z"/></svg>',
    folderOpen: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round"><path d="M3 7a2 2 0 012-2h3.5l2 2.5H19a2 2 0 012 2V10H6l-3 9V7z"/><path d="M3 19l3-9h16l-3 9H3z"/></svg>',
    file: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M14 3H7a2 2 0 00-2 2v14a2 2 0 002 2h10a2 2 0 002-2V8l-5-5z"/><path d="M14 3v5h5"/></svg>',
    pdf: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M14 3H7a2 2 0 00-2 2v14a2 2 0 002 2h10a2 2 0 002-2V8l-5-5z"/><path d="M14 3v5h5"/><path d="M9 17v-4h1.5a1.5 1.5 0 010 3H9" stroke-width="1.6"/></svg>',
    doc: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M14 3H7a2 2 0 00-2 2v14a2 2 0 002 2h10a2 2 0 002-2V8l-5-5z"/><path d="M14 3v5h5"/><path d="M8.5 12h7M8.5 15h7M8.5 18h4" stroke-width="1.6"/></svg>',
    xls: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M14 3H7a2 2 0 00-2 2v14a2 2 0 002 2h10a2 2 0 002-2V8l-5-5z"/><path d="M14 3v5h5"/><path d="M9 12h6M9 16h6M12 12v7" stroke-width="1.5"/></svg>',
    img: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><rect x="4" y="5" width="16" height="14" rx="2"/><circle cx="9" cy="10" r="1.6"/><path d="M4.5 17l4.5-4.5 3 3 2.5-2.5 4 4"/></svg>',
    zip: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M14 3H7a2 2 0 00-2 2v14a2 2 0 002 2h10a2 2 0 002-2V8l-5-5z"/><path d="M14 3v5h5"/><path d="M10 7v2M12 9v2M10 11v2M12 13v2" stroke-width="1.5"/></svg>',
    arrowUp: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M5 12l7-7 7 7"/></svg>',
    arrowDn: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M19 12l-7 7-7-7"/></svg>',
    dl: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v12M6 10l6 6 6-6"/><path d="M4 20h16"/></svg>',
    print: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M7 8V4h10v4"/><rect x="5" y="8" width="14" height="8" rx="1.5"/><path d="M7 16h10v4H7z"/></svg>',
    eye: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="2.8"/></svg>',
    copy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 012-2h8"/></svg>',
    'copy-win': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 012-2h8"/></svg>',
    pen: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M17 3l4 4L8 20H4v-4L17 3z"/></svg>',
    trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M3 6h18M8 6V4h8v2M6 6l1 15h10l1-15"/></svg>',
    open: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M3 7a2 2 0 012-2h3.5l2 2.5H19a2 2 0 012 2V17a2 2 0 01-2 2H5a2 2 0 01-2-2V7z"/></svg>',
    zipDl: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M14 3H7a2 2 0 00-2 2v14a2 2 0 002 2h10a2 2 0 002-2V8l-5-5z"/><path d="M14 3v5h5"/></svg>',
    menu: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/></svg>',
    tiles: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>',
    up: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 16V4M6 10l6-6 6 6"/><path d="M4 20h16"/></svg>',
    refresh: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"><path d="M21 12a9 9 0 11-3-6.7"/><path d="M21 3v6h-6"/></svg>',
  };

  const state = {
    path: '',
    items: [],
    sel: null,
    sort: 'mtime',
    dir: -1,
    view: 'list',
    q: '',
    hist: [],
    hi: -1,
    loading: false,
    loadError: null,
    office: false,
    canWrite: false,
    treeOpen: {},
    parents: [],
    layoutFn: null,
    searchTimer: null,
    // Глобальный поиск по индексу (миграция V569)
    search: null,       // { query, found, items, index }
    searchBusy: false,
    searchMode: false,
    addressMode: false, // адресная строка вместо крошек
  };

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));

  /* ── Утилиты ─────────────────────────────────────────────────────── */
  function token() {
    return (window.AsgardAuth && AsgardAuth.getToken && AsgardAuth.getToken()) || localStorage.getItem('token') || '';
  }

  function api(path, params) {
    const usp = new URLSearchParams();
    Object.entries(params || {}).forEach(([k, v]) => {
      if (v !== undefined && v !== null) usp.set(k, v);
    });
    const qs = usp.toString();
    return fetch('/api/shared-drive' + path + (qs ? '?' + qs : ''), {
      headers: { Authorization: 'Bearer ' + token() },
    }).then(async (r) => {
      if (r.status === 401) {
        location.hash = '#/login';
        throw new Error('Требуется вход');
      }
      const ct = r.headers.get('content-type') || '';
      if (ct.includes('application/json')) {
        const j = await r.json();
        if (!r.ok) throw new Error(j.error || j.message || 'Ошибка ' + r.status);
        return j;
      }
      if (!r.ok) throw new Error('Ошибка ' + r.status);
      return r;
    });
  }

  function kindOf(ext) {
    const e = String(ext || '').toLowerCase();
    if (e === '.pdf') return 'pdf';
    if (['.doc', '.docx', '.rtf', '.odt'].includes(e)) return 'doc';
    if (['.xls', '.xlsx', '.ods', '.csv'].includes(e)) return 'xls';
    if (['.jpg', '.jpeg', '.png', '.gif', '.bmp', '.webp', '.svg'].includes(e)) return 'img';
    if (['.zip', '.rar', '.7z', '.tar', '.gz'].includes(e)) return 'zip';
    if (['.txt', '.xml', '.sig', '.db', '.ini', '.log'].includes(e)) return 'txt';
    return 'other';
  }

  function extOf(name) {
    const m = /(\.[^.\\/]+)$/.exec(String(name || ''));
    return m ? m[1].toLowerCase() : '';
  }

  function iconFor(it) {
    if (it.is_dir) return ICONS.folder;
    return ICONS[kindOf(it.ext || extOf(it.name))] || ICONS.file;
  }

  function sizeStr(b) {
    if (b == null || b === '') return '—';
    if (b < 1024) return b + ' Б';
    if (b < 1048576) return (b / 1024).toFixed(1).replace('.', ',') + ' КБ';
    if (b < 1073741824) return (b / 1048576).toFixed(1).replace('.', ',') + ' МБ';
    return (b / 1073741824).toFixed(2).replace('.', ',') + ' ГБ';
  }

  function dateStr(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (isNaN(d)) return '—';
    const p = (n) => String(n).padStart(2, '0');
    return p(d.getDate()) + '.' + p(d.getMonth() + 1) + '.' + d.getFullYear() + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  function isJunk(name) {
    return JUNK.has(name) || JUNK_RE.test(name);
  }

  /* ── Пути: Windows ↔ внутренний формат ───────────────────────────────
   * Пользователь вставляет путь из Проводника: \\192.168.22.10\WorkFolder\…
   * Надо принять его и открыть папку. Обратно — скопировать в том же виде.
   */
  const UNC_ROOT = '\\\\192.168.22.10\\WorkFolder';

  /** Внутренний путь → путь как в Проводнике Windows. */
  function windowPath(relPath) {
    const parts = String(relPath || '').split('/').filter(Boolean);
    return parts.length ? UNC_ROOT + '\\' + parts.join('\\') : UNC_ROOT;
  }

  /** Путь от пользователя → внутренний ('' = корень). null = не разобрать. */
  function normalizeInputPath(input) {
    let s = String(input || '').trim().replace(/^["']|["']$/g, '');
    if (!s) return '';

    // Схлопываем повторные разделители: \\host\\share\\\\dir → \\host\share\dir
    s = s.replace(/[\\/]{2,}/g, '\\\\');

    // UNC-варианты: \\host\share\...  и  //host/share/...
    const unc = /^(?:\\\\|\/\/)([^\\/]+)[\\/]+([^\\/]+)[\\/]?(.*)$/i.exec(s);
    if (unc) {
      const host = unc[1].toLowerCase();
      const share = unc[2].toLowerCase();
      if (host !== '192.168.22.10' || share !== 'workfolder') return null;
      s = unc[3] || '';
    }

    // Одиночный ведущий слэш означает корень шары
    s = s.replace(/^[\\/]+/, '');
    const segs = s.split(/[\\/]+/).filter(Boolean);

    // Точка в текущей папке — остаёмся на месте
    if (segs.length === 1 && segs[0] === '.') return state.path;

    if (segs.some((x) => x === '..')) return null;
    return segs.join('/');
  }

  /** Отправить путь из адресной строки: папка — открыть, файл — показать. */
  async function submitAddress(raw) {
    const rel = normalizeInputPath(raw);
    state.addressMode = false;

    if (rel === null) {
      toast('Общая папка', 'Не удалось разобрать путь. Пример: ' + windowPath('ObshayaAsgard/Тендеры'), 'err');
      paintChrome();
      return;
    }

    // Проверяем, папка это или файл: запрашиваем листинг, при ошибке — файл.
    try {
      const data = await api('/list', { path: rel });
      state.addressMode = false;
      go(data.path || '');
    } catch (e) {
      // Возможно, ввели файл — открываем его папку
      const slash = rel.lastIndexOf('/');
      if (slash > 0) {
        const dir = rel.slice(0, slash);
        toast('Общая папка', 'Это файл — открываю его папку');
        go(dir);
      } else {
        toast('Общая папка', 'Папка не найдена: ' + raw, 'err');
        paintChrome();
      }
    }
  }

  /** Копирует путь в формате Windows. */
  async function copyPath(relPath, isDir) {
    const wp = windowPath(relPath);
    // 1) Современный API (работает на https и с разрешением)
    try {
      await navigator.clipboard.writeText(wp);
      toast('Скопировано', wp);
      return;
    } catch (_) { /* нет разрешения — идём дальше */ }

    // 2) Запасной путь через скрытое поле: работает без разрешений,
    //    но требует пользовательского жеста — мы внутри обработчика клика.
    try {
      const ta = document.createElement('textarea');
      ta.value = wp;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
      document.body.appendChild(ta);
      ta.select();
      ta.setSelectionRange(0, wp.length);
      const ok = document.execCommand('copy');
      ta.remove();
      toast(ok ? 'Скопировано' : 'Путь', ok ? wp : wp);
      return;
    } catch (_) { /* и это не сработало */ }

    // 3) Совсем без клипборда — показываем путь, чтобы скопировать вручную
    window.prompt('Путь (Ctrl+C, чтобы скопировать):', wp);
  }

  function toast(title, msg, kind) {
    if (window.AsgardUI && AsgardUI.toast) return AsgardUI.toast(title, msg, kind);
    // eslint-disable-next-line no-console
    console[kind === 'err' ? 'error' : 'log'](title + ': ' + msg);
  }

  /* ── Навигация ───────────────────────────────────────────────────── */
  async function load(path, opts) {
    const push = !opts || opts.push !== false;
    const force = !!(opts && opts.force);
    state.loading = true;
    paintBody();
    try {
      const params = { path: path || '' };
      if (force) params.refresh = '1';
      const data = await api('/list', params);
      state.path = data.path || '';
      state.items = (data.items || []).filter((i) => !isJunk(i.name));
      state.office = !!data.office;
      state.canWrite = !!data.can_write;
      state.loadError = null;
      state.sel = null;
      state.q = '';
      state.searchMode = false;
      state.search = null;

      if (push) {
        state.hist = state.hist.slice(0, state.hi + 1);
        state.hist.push(state.path);
        state.hi = state.hist.length - 1;
      }
      // раскрываем дерево по текущему пути
      if (state.path) {
        state.parents = state.path.split('/');
        let acc = '';
        state.parents.forEach((seg) => { acc = acc ? acc + '/' + seg : seg; state.treeOpen[acc] = true; });
      } else {
        state.parents = [];
      }
    } catch (e) {
      toast('Общая папка', e.message, 'err');
      state.items = [];
      state.loadError = String(e && e.message || e);
    } finally {
      // снимаем флаг ДО отрисовки, иначе скелетон не заменится списком
      state.loading = false;
      paintChrome();
      paintBody();
    }
  }

  function go(path) {
    if (path === state.path) return;
    load(path, { push: true });
  }

  function goUp() {
    if (!state.path) return;
    const parts = state.path.split('/');
    parts.pop();
    go(parts.join('/'));
  }

  function goBack() {
    if (state.hi <= 0) return;
    state.hi--;
    load(state.hist[state.hi], { push: false });
  }

  function goFwd() {
    if (state.hi >= state.hist.length - 1) return;
    state.hi++;
    load(state.hist[state.hi], { push: false });
  }

  /* ── Рендер: каркас ──────────────────────────────────────────────── */
  function shellHtml() {
    return ''
      + '<div class="sd-root">'
      + '  <div class="sd-toolbar">'
      + '    <button class="sd-btn" data-act="back" title="Назад (Alt+←)"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 12H5M12 19l-7-7 7-7"/></svg></button>'
      + '    <button class="sd-btn" data-act="fwd" title="Вперёд (Alt+→)"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14M12 5l7 7-7 7"/></svg></button>'
      + '    <button class="sd-btn" data-act="up" title="На уровень вверх (Backspace)">' + ICONS.arrowUp + '</button>'
      + '    <div class="sd-sep"></div>'
      + '    <div class="sd-crumbs" id="sdCrumbs"></div>'
      + '    <div class="sd-search">'
      + '      <svg class="sd-search-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>'
      + '      <input id="sdQ" type="search" placeholder="Поиск по всему диску…" autocomplete="off">'
      + '      <span class="sd-kbd">Ctrl+K</span>'
      + '    </div>'
      + '    <div class="sd-sep"></div>'
      + '    <button class="sd-btn" data-act="view" id="sdViewBtn" title="Вид: список / плитка">' + ICONS.menu + '</button>'
      + '    <button class="sd-btn" data-act="refresh" title="Обновить">' + ICONS.refresh + '</button>'
      + '    <button class="sd-btn sd-btn-primary" data-act="upload" id="sdUploadBtn" title="Загрузить файл">' + ICONS.up + ' Загрузить</button>'
      + '  </div>'
      + '  <div class="sd-banner" id="sdBanner" style="display:none"></div>'
      + '  <div class="sd-body">'
      + '    <div class="sd-side" id="sdSide"></div>'
      + '    <div class="sd-files" id="sdFiles"></div>'
      + '    <div class="sd-prev" id="sdPrev"></div>'
      + '  </div>'
      + '  <div class="sd-status">'
      + '    <span id="sdSt1"></span><span id="sdSt2" class="sd-st-dim"></span>'
      + '    <span class="sd-st-right" id="sdSt3"></span>'
      + '    <span class="sd-st-hint" title="Список обновляется автоматически; кнопка «Обновить» перечитывает папку с сервера">ⓘ</span>'
      + '  </div>'
      + '</div>';
  }

  /* ── Рендер: хлебные крошки и кнопки ─────────────────────────────── */
  function paintChrome() {
    const cr = $('sdCrumbs');
    if (!cr) return;

    const segs = state.path ? state.path.split('/') : [];
    const all = [{ label: 'Общая папка', path: '' }].concat(
      segs.map((s, i) => ({ label: s, path: segs.slice(0, i + 1).join('/') }))
    );
    const show = all.length > 4 ? [all[0], { ell: true }].concat(all.slice(-2)) : all;

    // Режим адресной строки: как в Windows — клик по пустому месту в крошках
    // превращает их в поле ввода полного пути.
    if (state.addressMode) {
      cr.innerHTML = '<input id="sdAddr" class="sd-addr" type="text" spellcheck="false" '
        + 'placeholder="Введите путь или вставьте из Проводника" value="' + esc(windowPath(state.path)) + '">';
      const inp = $('sdAddr');
      if (inp) {
        inp.focus();
        // ставим курсор в конец
        const v = inp.value;
        inp.value = '';
        inp.value = v;
        inp.onkeydown = (e) => {
          if (e.key === 'Enter') { e.preventDefault(); submitAddress(inp.value); }
          else if (e.key === 'Escape') { e.preventDefault(); state.addressMode = false; paintChrome(); }
        };
        inp.onblur = () => {
          // не выходим, если ушли в другое окно (например, вставить путь)
          setTimeout(() => {
            if (state.addressMode && document.activeElement !== $('sdAddr')) {
              state.addressMode = false;
              paintChrome();
            }
          }, 120);
        };
      }
      const b0 = $('sdBanner');
      if (b0) b0.style.display = state.office ? 'flex' : 'none';
      return;
    }

    cr.innerHTML = show.map((c, i) => {
      const pre = i ? '<span class="sd-crumb-sep">▸</span>' : '';
      if (c.ell) return pre + '<span class="sd-crumb sd-crumb-ell">…</span>';
      const cur = i === show.length - 1 ? ' sd-crumb-cur' : '';
      return pre + '<span class="sd-crumb' + cur + '" data-path="' + esc(c.path) + '" title="Кликните по пустому месту — введёте путь">' + esc(c.label) + '</span>';
    }).join('');

    cr.querySelectorAll('.sd-crumb[data-path]').forEach((el) => {
      el.onclick = (e) => {
        e.stopPropagation();
        go(el.dataset.path);
      };
    });

    // Клик по пустому месту в крошках — ввод пути вручную
    cr.title = 'Кликните по пустому месту, чтобы ввести путь';
    cr.onclick = (e) => {
      if (e.target !== cr && !e.target.classList.contains('sd-crumb-sep') && !e.target.classList.contains('sd-crumb-ell')) return;
      state.addressMode = true;
      paintChrome();
    };

    const b = $('sdBanner');
    if (b) {
      if (state.office) {
        b.style.display = 'flex';
        b.innerHTML = '<span>Офис: файлы читаются по локальной сети</span>';
      } else {
        b.style.display = 'none';
      }
    }

    const btn = (act) => document.querySelector('.sd-toolbar [data-act="' + act + '"]');
    const setDis = (el, dis) => { if (el) el.disabled = !!dis; };
    setDis(btn('back'), state.hi <= 0);
    setDis(btn('fwd'), state.hi >= state.hist.length - 1);
    setDis(btn('up'), !state.path);
    const up = $('sdUploadBtn');
    if (up) {
      up.style.display = state.canWrite ? '' : 'none';
    }
  }

  /* ── Рендер: дерево слева ────────────────────────────────────────── */
  function paintSide() {
    const side = $('sdSide');
    if (!side) return;

    // Дерево строится из текущего пути — без рекурсивного обхода (334 ГБ).
    let h = '<div class="sd-side-sec">Общая папка</div>';
    h += '<div class="sd-node' + (state.path === '' ? ' sd-node-active' : '') + '" data-path="" style="padding-left:9px">'
      + '<span class="sd-node-fi">' + ICONS.folder + '</span><span class="sd-node-lbl">Корень</span></div>';

    let acc = '';
    state.parents.forEach((seg, i) => {
      acc = acc ? acc + '/' + seg : seg;
      const active = acc === state.path;
      h += '<div class="sd-node' + (active ? ' sd-node-active' : '') + '" data-path="' + esc(acc) + '" style="padding-left:' + (9 + (i + 1) * 13) + 'px">'
        + '<span class="sd-node-fi">' + ICONS.folder + '</span>'
        + '<span class="sd-node-lbl">' + esc(seg) + '</span></div>';
    });

    h += '<div class="sd-side-sec">Быстрый доступ</div>';
    h += '<div class="sd-node sd-node-quick" data-goto="ObshayaAsgard">'
      + '<span class="sd-node-fi">' + ICONS.folderOpen + '</span><span class="sd-node-lbl">ObshayaAsgard</span></div>';
    h += '<div class="sd-node sd-node-quick" data-goto="ObshayaAsgard/Тендеры">'
      + '<span class="sd-node-fi">' + ICONS.folder + '</span><span class="sd-node-lbl">Тендеры</span></div>';
    h += '<div class="sd-node sd-node-quick" data-goto="ObshayaAsgard/Учредительные документы">'
      + '<span class="sd-node-fi">' + ICONS.folder + '</span><span class="sd-node-lbl">Учредительные</span></div>';

    side.innerHTML = h;
    side.querySelectorAll('[data-path]').forEach((el) => {
      el.onclick = () => go(el.dataset.path);
    });
    side.querySelectorAll('[data-goto]').forEach((el) => {
      el.onclick = () => go(el.dataset.goto);
    });
  }

  /* ── Глобальный поиск по индексу ─────────────────────────────────── */
  async function runSearch(query) {
    if (!query || query.length < 2) {
      state.search = null;
      state.searchMode = false;
      paintBody();
      return;
    }

    state.searchBusy = true;
    state.searchMode = true;
    paintBody();

    try {
      const data = await api('/search', { q: query, limit: 200 });
      state.search = data;
    } catch (e) {
      state.search = { error: e.message, items: [] };
    } finally {
      state.searchBusy = false;
      paintBody();
    }
  }

  /** Результаты поиска → вид, совместимый с таблицей файлов. */
  function searchAsItems() {
    if (!state.search || !state.search.items) return [];
    return state.search.items.map((r) => ({
      name: r.name,
      is_dir: r.is_dir,
      size: r.size,
      mtime: r.mtime,
      ext: r.ext,
      _searchPath: r.path,
      _parentDir: r.dir,
    }));
  }

  /* ── Рендер: список файлов ───────────────────────────────────────── */
  function visibleItems() {
    if (state.searchMode) return searchAsItems();

    let items = state.items.slice();
    if (state.q) {
      const q = state.q.toLowerCase();
      items = items.filter((i) => i.name.toLowerCase().includes(q));
    }
    const d = state.dir;
    items.sort((a, b) => {
      if (a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1;
      let r = 0;
      if (state.sort === 'name') r = a.name.localeCompare(b.name, 'ru');
      else if (state.sort === 'mtime') r = new Date(a.mtime || 0) - new Date(b.mtime || 0);
      else if (state.sort === 'size') r = (a.size || 0) - (b.size || 0);
      else if (state.sort === 'type') r = (a.ext || '').localeCompare(b.ext || '');
      return r * d;
    });
    return items;
  }

  function paintBody() {
    paintSide();
    const files = $('sdFiles');
    if (!files) return;

    // Глобальный поиск: своя панель с результатами и указанием папки
    if (state.searchMode) {
      paintSearchResults(files);
      return;
    }

    if (state.loading) {
      files.innerHTML = '<div class="sd-skel">' + Array.from({ length: 8 }, () => '<div class="sd-skel-row"></div>').join('') + '</div>';
      paintStatus([]);
      return;
    }

    const items = visibleItems();
    if (!items.length) {
      files.innerHTML = '<div class="sd-empty">' + ICONS.folder
        + '<div class="sd-empty-t">' + (state.q ? 'Ничего не найдено по «' + esc(state.q) + '»' : (state.loadError ? 'Не удалось открыть папку' : 'Папка пуста')) + '</div>'
        + '<div class="sd-empty-s">' + (state.q ? 'Попробуйте другое слово' : (state.loadError ? esc(state.loadError) : 'Здесь нет файлов и подпапок')) + '</div></div>';
      paintStatus(items);
      return;
    }

    if (state.view === 'tiles') {
      let h = '<div class="sd-tiles">';
      items.forEach((it, i) => {
        const k = it.is_dir ? 'dir' : kindOf(it.ext);
        h += '<div class="sd-tile' + (state.sel === i ? ' sd-tile-sel' : '') + '" data-i="' + i + '">'
          + '<span class="sd-fi sd-fi-' + k + '">' + iconFor(it) + '</span>'
          + '<span class="sd-tile-name">' + esc(it.name) + '</span></div>';
      });
      files.innerHTML = h + '</div>';
    } else {
      const arr = '<span class="sd-arr">' + (state.dir > 0 ? ICONS.arrowUp : ICONS.arrowDn) + '</span>';
      let h = '<div class="sd-thead">'
        + '<div class="sd-th' + (state.sort === 'name' ? ' sd-th-act' : '') + '" data-s="name">Имя ' + arr + '</div>'
        + '<div class="sd-th' + (state.sort === 'mtime' ? ' sd-th-act' : '') + '" data-s="mtime">Дата ' + arr + '</div>'
        + '<div class="sd-th' + (state.sort === 'type' ? ' sd-th-act' : '') + '" data-s="type">Тип ' + arr + '</div>'
        + '<div class="sd-th sd-th-num' + (state.sort === 'size' ? ' sd-th-act' : '') + '" data-s="size">Размер ' + arr + '</div>'
        + '</div>';
      items.forEach((it, i) => {
        const k = it.is_dir ? 'dir' : kindOf(it.ext);
        const type = it.is_dir ? 'Папка' : ((it.ext || '').replace('.', '').toUpperCase() || 'Файл');
        h += '<div class="sd-row' + (state.sel === i ? ' sd-row-sel' : '') + '" data-i="' + i + '">'
          + '<div class="sd-cell"><span class="sd-fi sd-fi-' + k + '">' + iconFor(it) + '</span>'
          + '<span class="sd-name">' + esc(it.name) + '</span></div>'
          + '<div class="sd-cell sd-cell-dim">' + dateStr(it.mtime) + '</div>'
          + '<div class="sd-cell sd-cell-dim">' + type + '</div>'
          + '<div class="sd-cell sd-cell-num">' + sizeStr(it.size) + '</div>'
          + '</div>';
      });
      files.innerHTML = h;
    }

    files.querySelectorAll('.sd-th').forEach((el) => {
      el.onclick = () => {
        const s = el.dataset.s;
        if (state.sort === s) state.dir = -state.dir;
        else { state.sort = s; state.dir = 1; }
        paintBody();
      };
    });

    files.querySelectorAll('[data-i]').forEach((el) => {
      const i = Number(el.dataset.i);
      el.onclick = () => { state.sel = i; paintBody(); paintPrev(items[i]); };
      el.ondblclick = () => {
        const it = items[i];
        if (it.is_dir) go(joinPath(state.path, it.name));
        else openFile(it);
      };
      el.oncontextmenu = (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        state.sel = i;
        files.querySelectorAll('.sd-row-sel,.sd-tile-sel').forEach((n) => n.classList.remove('sd-row-sel', 'sd-tile-sel'));
        el.classList.add(state.view === 'tiles' ? 'sd-tile-sel' : 'sd-row-sel');
        paintPrev(items[i]);
        showCtx(ev, items[i]);
      };
    });

    paintStatus(items);
  }

  /* ── Рендер результатов поиска ───────────────────────────────────── */
  function paintSearchResults(files) {
    if (state.searchBusy) {
      files.innerHTML = '<div class="sd-skel">' + Array.from({ length: 6 }, () => '<div class="sd-skel-row"></div>').join('') + '</div>';
      paintStatus([]);
      return;
    }

    const s = state.search;
    if (!s || s.error) {
      files.innerHTML = '<div class="sd-empty">' + ICONS.eye
        + '<div class="sd-empty-t">Поиск недоступен</div>'
        + '<div class="sd-empty-s">' + esc(s && s.error ? s.error : 'Неизвестная ошибка') + '</div></div>';
      paintStatus([]);
      return;
    }

    const items = searchAsItems();
    const idx = s.index || {};

    // Плашка о состоянии индекса: первый прогон идёт минутами
    let banner = '';
    if (idx.running) {
      banner = '<div class="sd-idx-note">'
        + '<span class="sd-spin"></span>'
        + 'Индекс строится: ' + (idx.scanned ? Number(idx.scanned).toLocaleString('ru-RU') : 0) + ' файлов. '
        + 'Результаты будут полнее через несколько минут.'
        + '</div>';
    }

    if (!items.length) {
      files.innerHTML = banner + '<div class="sd-empty">' + ICONS.eye
        + '<div class="sd-empty-t">Ничего не найдено по «' + esc(s.query || '') + '»</div>'
        + '<div class="sd-empty-s">Попробуйте другое слово или короче</div></div>';
      paintStatus([]);
      return;
    }

    const q = String(s.query || '').toLowerCase();
    const mark = (name) => {
      const low = name.toLowerCase();
      const at = low.indexOf(q);
      if (at < 0) return esc(name);
      return esc(name.slice(0, at))
        + '<mark class="sd-mark">' + esc(name.slice(at, at + q.length)) + '</mark>'
        + esc(name.slice(at + q.length));
    };

    let h = banner + '<div class="sd-thead sd-thead-search">'
      + '<div class="sd-th">Файл</div>'
      + '<div class="sd-th">Папка</div>'
      + '<div class="sd-th sd-th-num">Размер</div>'
      + '</div>';

    items.forEach((it, i) => {
      const k = it.is_dir ? 'dir' : kindOf(it.ext);
      h += '<div class="sd-row sd-row-search' + (state.sel === i ? ' sd-row-sel' : '') + '" data-i="' + i + '">'
        + '<div class="sd-cell"><span class="sd-fi sd-fi-' + k + '">' + iconFor(it) + '</span>'
        + '<span class="sd-name">' + mark(it.name) + '</span></div>'
        + '<div class="sd-cell sd-cell-dim sd-cell-path" title="' + esc(it._parentDir) + '">'
        + esc(it._parentDir || 'корень') + '</div>'
        + '<div class="sd-cell sd-cell-num">' + sizeStr(it.size) + '</div>'
        + '</div>';
    });

    files.innerHTML = h;

    files.querySelectorAll('[data-i]').forEach((el) => {
      const i = Number(el.dataset.i);
      el.onclick = () => { state.sel = i; paintSearchResults(files); paintSearchResultPrev(items[i]); };
      el.ondblclick = () => {
        // Открываем папку файла и подсвечиваем его — как в Explorer
        const it = items[i];
        state.searchMode = false;
        state.search = null;
        state.q = '';
        const qEl = $('sdQ');
        if (qEl) qEl.value = '';
        go(it._parentDir || '');
      };
    });

    const found = s.found != null ? s.found : items.length;
    const s1 = $('sdSt1'), s2 = $('sdSt2');
    if (s1) s1.textContent = 'Найдено: ' + found;
    if (s2) s2.textContent = 'по всему диску';
  }

  function paintSearchResultPrev(it) {
    const prev = $('sdPrev');
    if (!prev || !it) return;
    const k = it.is_dir ? 'dir' : kindOf(it.ext);
    let h = '<div class="sd-prev-head">'
      + '<span class="sd-fi sd-fi-' + k + ' sd-fi-lg">' + iconFor(it) + '</span>'
      + '<div class="sd-prev-meta"><div class="sd-prev-name">' + esc(it.name) + '</div>'
      + '<div class="sd-prev-sub">' + esc(it._parentDir || 'корень') + '</div></div></div>';
    h += '<div class="sd-prev-act">'
      + '<button class="sd-pbtn sd-pbtn-pri" data-pact="goto">' + ICONS.open + ' Открыть папку</button>';
    if (!it.is_dir) {
      h += '<button class="sd-pbtn" data-pact="download">' + ICONS.dl + ' Скачать</button>';
      h += '<button class="sd-pbtn" data-pact="print">' + ICONS.print + ' Печать</button>';
    }
    h += '</div><div class="sd-prev-body"></div>';
    prev.innerHTML = h;

    prev.querySelectorAll('[data-pact]').forEach((el) => {
      el.onclick = () => {
        if (el.dataset.pact === 'goto') {
          state.searchMode = false; state.search = null; state.q = '';
          const qEl = $('sdQ'); if (qEl) qEl.value = '';
          go(it._parentDir || '');
        } else if (el.dataset.pact === 'print') {
          printDriveFile(it, it._searchPath || '');
        } else {
          const url = '/api/shared-drive/download?path=' + encodeURIComponent(it._searchPath || '')
            + '&token=' + encodeURIComponent(token());
          const a = document.createElement('a');
          a.href = url; a.download = it.name;
          document.body.appendChild(a); a.click(); a.remove();
        }
      };
    });
  }

  function paintStatus(items) {
    const folders = items.filter((i) => i.is_dir).length;
    const filesN = items.length - folders;
    const total = items.reduce((s, i) => s + (i.size || 0), 0);
    const s1 = $('sdSt1'), s2 = $('sdSt2'), s3 = $('sdSt3');
    if (s1) s1.textContent = items.length + ' объ.';
    if (s2) s2.textContent = folders ? folders + ' папок · ' + filesN + ' файлов' : filesN + ' файлов';
    if (s3) s3.textContent = total ? sizeStr(total) : '';
  }

  function joinPath(base, name) {
    return base ? base + '/' + name : name;
  }

  /* ── Панель предпросмотра ────────────────────────────────────────── */
  function paintPrev(it) {
    const prev = $('sdPrev');
    if (!prev) return;

    if (!it) {
      prev.innerHTML = '<div class="sd-prev-empty">' + ICONS.eye
        + '<div>Выберите файл,<br>чтобы увидеть содержимое</div></div>';
      return;
    }

    const k = it.is_dir ? 'dir' : kindOf(it.ext);
    const typeLabel = it.is_dir ? 'Папка' : ((it.ext || '').replace('.', '').toUpperCase() || 'Файл');

    let h = '<div class="sd-prev-head">'
      + '<span class="sd-fi sd-fi-' + k + ' sd-fi-lg">' + iconFor(it) + '</span>'
      + '<div class="sd-prev-meta"><div class="sd-prev-name">' + esc(it.name) + '</div>'
      + '<div class="sd-prev-sub">' + esc(typeLabel) + (it.size != null ? ' · ' + sizeStr(it.size) : '') + '</div>'
      + '</div>'
      + (it.is_dir ? '' : '<button class="sd-prev-expand" data-pact="fullscreen" title="Открыть на весь экран">'
          + '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">'
          + '<path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/></svg></button>')
      + '</div>';

    h += '<div class="sd-prev-act">';
    if (it.is_dir) {
      h += '<button class="sd-pbtn sd-pbtn-pri" data-pact="open">' + ICONS.open + ' Открыть</button>';
      h += '<button class="sd-pbtn" data-pact="copypath">' + ICONS.copy + ' Путь</button>';
    } else {
      const canRender = ['pdf', 'doc', 'xls', 'img', 'txt'].includes(k);
      h += '<button class="sd-pbtn sd-pbtn-pri" data-pact="open">' + ICONS.eye + ' Открыть</button>';
      h += '<button class="sd-pbtn" data-pact="download">' + ICONS.dl + ' Скачать</button>';
      h += '<button class="sd-pbtn" data-pact="print">' + ICONS.print + ' Печать</button>';
      h += '<button class="sd-pbtn" data-pact="copypath">' + ICONS.copy + ' Путь</button>';
      if (!canRender) {
        h += '<div class="sd-prev-note">Для этого типа предпросмотр недоступен — только скачивание</div>';
      }
    }
    h += '</div>';

    h += '<div class="sd-prev-body" id="sdPrevBody"></div>';
    prev.innerHTML = h;

    prev.querySelectorAll('[data-pact]').forEach((el) => {
      el.onclick = () => {
        if (el.dataset.pact === 'open') {
          if (it.is_dir) go(joinPath(state.path, it.name));
          else openFile(it);
        } else if (el.dataset.pact === 'download') {
          downloadFile(it);
        } else if (el.dataset.pact === 'print') {
          printDriveFile(it);
        } else if (el.dataset.pact === 'copypath') {
          copyPath(joinPath(state.path, it.name), it.is_dir);
        } else if (el.dataset.pact === 'fullscreen') {
          openFullscreen(it);
        }
      };
    });

    loadPreview(it);
  }

  function loadPreview(it) {
    const body = $('sdPrevBody');
    if (!body || it.is_dir) return;

    const full = joinPath(state.path, it.name);
    const k = kindOf(it.ext);
    const tk = encodeURIComponent(token());

    if (k === 'img') {
      const url = '/api/shared-drive/preview?path=' + encodeURIComponent(full) + '&token=' + tk;
      body.innerHTML = '<div class="sd-imgwrap"><img src="' + url + '" alt=""></div>';
      return;
    }
    if (k === 'pdf') {
      const url = '/api/shared-drive/preview?path=' + encodeURIComponent(full) + '&token=' + tk;
      body.innerHTML = '<iframe class="sd-pdf" src="' + url + '#toolbar=1&view=FitH"></iframe>';
      return;
    }
    if (k === 'doc' || k === 'xls') {
      body.innerHTML = '<div class="sd-prev-load"><span class="sd-spin"></span>Готовим просмотр…</div>';
      const url = '/api/shared-drive/render?path=' + encodeURIComponent(full) + '&token=' + tk;
      // Проверяем, что конвертация удалась, потом показываем iframe
      fetch(url, { method: 'HEAD' }).then((r) => {
        if (!r.ok) throw new Error('не удалось подготовить');
        body.innerHTML = '<iframe class="sd-pdf" src="' + url + '#toolbar=1&view=FitH"></iframe>';
      }).catch(() => {
        body.innerHTML = '<div class="sd-prev-note">Не удалось подготовить просмотр. Скачайте файл.</div>';
      });
      return;
    }
    if (k === 'txt') {
      body.innerHTML = '<div class="sd-prev-load">Читаем текст…</div>';
      fetch('/api/shared-drive/preview?path=' + encodeURIComponent(full), {
        headers: { Authorization: 'Bearer ' + token() },
      })
        .then((r) => r.text())
        .then((t) => { body.innerHTML = '<pre class="sd-txt">' + esc(t.slice(0, 8000)) + '</pre>'; })
        .catch(() => { body.innerHTML = '<div class="sd-prev-note">Не удалось прочитать</div>'; });
      return;
    }
    if (k === 'zip') {
      body.innerHTML = '<div class="sd-prev-note">Архив. Скачайте, чтобы распаковать.</div>';
      return;
    }

    body.innerHTML = '<div class="sd-prev-note">Предпросмотр для этого типа недоступен</div>';
  }

  /* ── Действия с файлами ──────────────────────────────────────────── */

  /* Полноэкранный просмотр: двойной клик, Enter или кнопка «Открыть».
   * Правая панель — быстрая подсказка (мелкое превью), а «Открыть» должно
   * показывать документ целиком, как в Проводнике по двойному клику.
   * Свой оверлей, а не AsgardUI.showModal: у модалки своя шапка, кнопки
   * закрытия и ограничения по ширине — для просмотрщика это лишнее. */
  function openFullscreen(it) {
    const k = it.is_dir ? 'dir' : kindOf(it.ext);
    if (it.is_dir) { go(joinPath(state.path, it.name)); return; }

    const full = joinPath(state.path, it.name);
    const tk = encodeURIComponent(token());

    let prev = $('sdViewer');
    if (!prev) {
      prev = document.createElement('div');
      prev.id = 'sdViewer';
      prev.className = 'sd-viewer';
      document.body.appendChild(prev);
    }

    let bodyHtml = '';
    let extraClass = '';
    if (k === 'img') {
      const url = '/api/shared-drive/preview?path=' + encodeURIComponent(full) + '&token=' + tk;
      bodyHtml = '<img class="sd-viewer-img" src="' + url + '" alt="">';
      extraClass = ' sd-viewer--img';
    } else if (k === 'pdf') {
      const url = '/api/shared-drive/preview?path=' + encodeURIComponent(full) + '&token=' + tk;
      bodyHtml = '<iframe class="sd-viewer-frame" src="' + url + '#toolbar=1&view=FitH"></iframe>';
    } else if (k === 'doc' || k === 'xls') {
      const url = '/api/shared-drive/render?path=' + encodeURIComponent(full) + '&token=' + tk;
      bodyHtml = '<div class="sd-viewer-load"><span class="sd-spin"></span>Готовим просмотр…</div>';
      extraClass = ' sd-viewer--load';
      // конвертация идёт секунды — сначала проверяем, что PDF готов
      fetch(url, { method: 'HEAD' }).then((r) => {
        if (!r.ok) throw new Error('не удалось');
        const host = $('sdViewerBody');
        if (host && host.dataset.open === full) {
          host.dataset.open = '';
          host.innerHTML = '<iframe class="sd-viewer-frame" src="' + url + '#toolbar=1&view=FitH"></iframe>';
        }
      }).catch(() => {
        const host = $('sdViewerBody');
        if (host && host.dataset.open === full) {
          host.innerHTML = '<div class="sd-prev-note">Не удалось подготовить просмотр. Скачайте файл.</div>';
        }
      });
    } else if (k === 'txt') {
      bodyHtml = '<div class="sd-viewer-load">Читаем текст…</div>';
      fetch('/api/shared-drive/preview?path=' + encodeURIComponent(full), {
        headers: { Authorization: 'Bearer ' + token() },
      }).then((r) => r.text()).then((t) => {
        const host = $('sdViewerBody');
        if (host && host.dataset.open === full) {
          host.dataset.open = '';
          host.innerHTML = '<pre class="sd-viewer-txt">' + esc(t.slice(0, 200000)) + '</pre>';
        }
      }).catch(() => {});
    } else if (k === 'zip') {
      bodyHtml = '<div class="sd-viewer-load">Архив нельзя показать целиком — скачайте его.</div>';
      extraClass = ' sd-viewer--load';
    } else {
      bodyHtml = '<div class="sd-viewer-load">Для этого типа предпросмотр недоступен — только скачивание.</div>';
      extraClass = ' sd-viewer--load';
    }

    const dlUrl = '/api/shared-drive/download?path=' + encodeURIComponent(full) + '&token=' + tk;

    prev.innerHTML = ''
      + '<div class="sd-viewer-back" data-vclose></div>'
      + '<div class="sd-viewer-wrap' + extraClass + '" role="dialog" aria-modal="true">'
      + '  <div class="sd-viewer-head">'
      + '    <span class="sd-fi sd-fi-' + k + ' sd-fi-lg">' + iconFor(it) + '</span>'
      + '    <div class="sd-viewer-title">'
      + '      <div class="sd-viewer-name">' + esc(it.name) + '</div>'
      + '      <div class="sd-viewer-sub">' + esc((it.ext || '').replace('.', '').toUpperCase() || 'Файл')
      + (it.size != null ? ' · ' + sizeStr(it.size) : '') + '</div>'
      + '    </div>'
      + '    <button class="sd-viewer-btn" data-vact="download" title="Скачать">' + ICONS.dl + ' Скачать</button>'
      + '    <button class="sd-viewer-btn" data-vact="print" title="Печать">' + ICONS.print + ' Печать</button>'
      + '    <button class="sd-viewer-btn" data-vact="copypath" title="Копировать путь">' + ICONS.copy + ' Путь</button>'
      + '    <button class="sd-viewer-close" data-vact="close" title="Закрыть (Esc)">×</button>'
      + '  </div>'
      + '  <div class="sd-viewer-body" id="sdViewerBody" data-open="' + esc(full) + '">' + bodyHtml + '</div>'
      + '</div>';

    prev.classList.add('sd-viewer--on');
    document.body.classList.add('sd-viewer-lock');

    prev.querySelectorAll('[data-vact], [data-vclose]').forEach((el) => {
      el.onclick = (e) => {
        e.stopPropagation();
        const act = el.dataset.vact;
        if (act === 'close' || el === prev.querySelector('[data-vclose]')) return closeViewer();
        if (act === 'download') {
          const a = document.createElement('a');
          a.href = dlUrl; a.download = it.name;
          document.body.appendChild(a); a.click(); a.remove();
          return;
        }
        if (act === 'print') {
          printDriveFile(it, full);
          return;
        }
        if (act === 'copypath') return copyPath(full, false);
      };
    });
  }

  function closeViewer() {
    const prev = $('sdViewer');
    if (prev) { prev.innerHTML = ''; prev.classList.remove('sd-viewer--on'); }
    document.body.classList.remove('sd-viewer-lock');
  }

  function openFile(it) {
    if (it.is_dir) { go(joinPath(state.path, it.name)); return; }
    const k = kindOf(it.ext);
    if (['pdf', 'doc', 'xls', 'img', 'txt', 'zip', 'other'].includes(k)) {
      state.sel = visibleItems().indexOf(it);
      paintBody();
      paintPrev(it);
      openFullscreen(it);
      return;
    }
    downloadFile(it);
  }

  function downloadFile(it) {
    const full = joinPath(state.path, it.name);
    const url = '/api/shared-drive/download?path=' + encodeURIComponent(full) + '&token=' + encodeURIComponent(token());
    const a = document.createElement('a');
    a.href = url;
    a.download = it.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  function printDriveFile(it, fullPath) {
    const full = fullPath || it._searchPath || joinPath(state.path, it.name);
    const url = '/api/shared-drive/download?path=' + encodeURIComponent(full);
    if (!window.AsgardPrint || !AsgardPrint.printUrl) {
      toast('Печать', 'Модуль печати не загружен', 'err');
      return;
    }
    AsgardPrint.printUrl({ url, fileName: it.name, title: it.name }).catch((e) => {
      toast('Печать', e.message || 'Не удалось отправить', 'err');
    });
  }

  function showCtx(ev, it) {
    let el = $('sdCtx');
    if (!el) {
      el = document.createElement('div');
      el.id = 'sdCtx';
      el.className = 'sd-ctx';
      document.body.appendChild(el);
    }

    const rows = it.is_dir
      ? [['open', 'Открыть'], null, ['copy-win', 'Копировать путь', 'Ctrl+Shift+C'], ['rename', 'Переименовать', 'F2'], null, ['trash', 'В корзину', 'Del']]
      : [['open', 'Открыть'], ['download', 'Скачать'], ['print', 'Распечатать'], null, ['copy-win', 'Копировать путь', 'Ctrl+Shift+C'], ['rename', 'Переименовать', 'F2'], null, ['trash', 'В корзину', 'Del']];

    const allowed = new Set(state.canWrite ? rows : rows.filter((r) => !r || ['open', 'download', 'print', 'copy', 'copy-win'].includes(r[0])));

    el.innerHTML = rows.map((r) => {
      if (!r) return '<div class="sd-ctx-sep"></div>';
      const dis = !allowed.has(r) || !state.canWrite && !['open', 'download', 'print', 'copy', 'copy-win'].includes(r[0]);
      return '<div class="sd-ctx-item' + (r[0] === 'trash' ? ' sd-ctx-danger' : '') + (dis ? ' sd-ctx-dis' : '') + '" data-cact="' + r[0] + '">'
        + (ICONS[r[0]] || '') + '<span>' + r[1] + '</span>' + (r[2] ? '<span class="sd-ctx-hk">' + r[2] + '</span>' : '') + '</div>';
    }).join('');

    el.style.display = 'block';
    const w = 210, hh = rows.length * 31 + 12;
    el.style.left = Math.min(ev.clientX, window.innerWidth - w - 8) + 'px';
    el.style.top = Math.min(ev.clientY, window.innerHeight - hh - 8) + 'px';

    el.querySelectorAll('[data-cact]').forEach((node) => {
      node.onclick = async (e) => {
        e.stopPropagation();
        el.style.display = 'none';
        if (node.classList.contains('sd-ctx-dis')) return;
        const act = node.dataset.cact;
        const full = joinPath(state.path, it.name);
        if (act === 'open') return it.is_dir ? go(full) : openFile(it);
        if (act === 'download') return downloadFile(it);
        if (act === 'print') return printDriveFile(it);
        if (act === 'copy') {
          return copyPath(full, it.is_dir);
        }
        if (act === 'copy-win') {
          // полный путь файла в формате Проводника
          return copyPath(joinPath(state.path, it.name), it.is_dir);
        }
        if (act === 'rename') return renameItem(full, it.name);
        if (act === 'trash') return trashItem(full, it.name);
      };
    });
  }

  async function renameItem(full, current) {
    const name = window.prompt('Новое имя', current);
    if (!name || name === current) return;
    try {
      await api('/rename', null) && null; // no-op, ниже POST
      const r = await fetch('/api/shared-drive/rename', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: full, name }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || 'Не удалось переименовать');
      toast('Общая папка', 'Переименовано');
      go(state.path);
    } catch (e) {
      toast('Общая папка', e.message, 'err');
    }
  }

  async function trashItem(full, name) {
    if (!window.confirm('Переместить «' + name + '» в корзину?')) return;
    try {
      const r = await fetch('/api/shared-drive/trash', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: full }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || 'Не удалось удалить');
      toast('Общая папка', 'Перемещено в _crm_trash');
      go(state.path);
    } catch (e) {
      toast('Общая папка', e.message, 'err');
    }
  }

  function pickUpload() {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.onchange = async () => {
      const files = Array.from(input.files || []);
      for (const f of files) {
        try {
          toast('Общая папка', 'Загружаю ' + f.name + '…');
          const fd = new FormData();
          fd.append('file', f, f.name);
          const r = await fetch('/api/shared-drive/upload?path=' + encodeURIComponent(state.path), {
            method: 'POST',
            headers: { Authorization: 'Bearer ' + token() },
            body: fd,
          });
          const j = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error(j.error || 'Ошибка загрузки');
          toast('Общая папка', 'Загружено: ' + j.name);
        } catch (e) {
          toast('Общая папка', f.name + ': ' + e.message, 'err');
        }
      }
      go(state.path);
    };
    input.click();
  }

  /* ── Обработчики ─────────────────────────────────────────────────── */
  function bind(root) {
    const q = $('sdQ');
    if (q) {
      q.oninput = () => {
        clearTimeout(state.searchTimer);
        state.searchTimer = setTimeout(() => {
          const v = q.value.trim();
          state.q = v;
          state.sel = null;
          // 2+ символа — ищем по всему диску, иначе обычный листинг
          if (v.length >= 2) runSearch(v);
          else { state.searchMode = false; state.search = null; paintBody(); }
        }, 260);
      };
    }

    root.querySelectorAll('.sd-toolbar [data-act]').forEach((el) => {
      el.onclick = () => {
        const act = el.dataset.act;
        if (act === 'back') return goBack();
        if (act === 'fwd') return goFwd();
        if (act === 'up') return goUp();
        if (act === 'refresh') return load(state.path, { push: false, force: true });
        if (act === 'upload') return pickUpload();
        if (act === 'view') {
          state.view = state.view === 'list' ? 'tiles' : 'list';
          el.innerHTML = state.view === 'list' ? ICONS.menu : ICONS.tiles;
          paintBody();
          return;
        }
      };
    });

    document.addEventListener('click', (e) => {
      const c = $('sdCtx');
      if (c && !e.target.closest('.sd-ctx')) c.style.display = 'none';
    });

    if (!window.__sdKeysBound) {
      window.__sdKeysBound = true;
      document.addEventListener('keydown', (e) => {
        if (!location.hash.startsWith('#/shared-drive')) return;
        const inInput = document.activeElement && ['INPUT', 'TEXTAREA'].includes(document.activeElement.tagName);
        if ((e.ctrlKey || e.metaKey) && e.key === 'k') {
          e.preventDefault();
          const qq = $('sdQ');
          if (qq) { qq.focus(); qq.select(); }
          return;
        }
        // Ctrl+L — как в Проводнике и браузере: ввод пути вручную
        if ((e.ctrlKey || e.metaKey) && (e.key === 'l' || e.key === 'L')) {
          e.preventDefault();
          state.addressMode = true;
          paintChrome();
          return;
        }
        // Ctrl+Shift+C — скопировать путь выделенного (в формате Windows)
        if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'c' || e.key === 'C')) {
          const items0 = visibleItems();
          if (state.sel != null && items0[state.sel]) {
            e.preventDefault();
            const it = items0[state.sel];
            copyPath(it._searchPath || joinPath(state.path, it.name), it.is_dir);
          }
          return;
        }
        if (inInput && e.key !== 'Escape') return;
        if (e.key === 'Escape') {
          const v = $('sdViewer');
          if (v && v.classList.contains('sd-viewer--on')) { closeViewer(); return; }
          const c = $('sdCtx');
          if (c) c.style.display = 'none';
          return;
        }
        if (e.key === 'Backspace') { e.preventDefault(); return goUp(); }
        if (e.key === 'ArrowLeft' && e.altKey) return goBack();
        if (e.key === 'ArrowRight' && e.altKey) return goFwd();

        const items = visibleItems();
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          if (!items.length) return;
          let i = state.sel == null ? -1 : state.sel;
          i = e.key === 'ArrowDown' ? Math.min(i + 1, items.length - 1) : Math.max(i - 1, 0);
          state.sel = i;
          paintBody();
          paintPrev(items[i]);
          const row = document.querySelector('[data-i="' + i + '"]');
          if (row) row.scrollIntoView({ block: 'nearest' });
          return;
        }
        if (e.key === 'Enter') {
          if (state.sel == null || !items[state.sel]) return;
          const it = items[state.sel];
          if (it.is_dir) go(joinPath(state.path, it.name));
          else openFile(it);
        }
      });
    }
  }

  /* ── Точка входа ─────────────────────────────────────────────────── */
  async function render({ layout: layoutFn, title } = {}) {
    const auth = await window.AsgardAuth.requireUser();
    if (!auth) { location.hash = '#/login'; return; }
    const user = auth.user || {};
    if (!ALL_ROLES.includes(user.role) && user.role !== 'ADMIN') {
      toast('Общая папка', 'Раздел недоступен для вашей роли', 'err');
      location.hash = '#/home';
      return;
    }

    state.layoutFn = layoutFn;
    state.path = '';
    state.hist = [];
    state.hi = -1;
    state.items = [];
    state.sel = null;

    const html = shellHtml();
    if (typeof layoutFn === 'function') {
      await layoutFn(html, { title: title || 'Общая папка' });
    } else if (layoutFn && layoutFn.innerHTML !== undefined) {
      layoutFn.innerHTML = html;
    } else if (window.layout) {
      await window.layout(html, { title: title || 'Общая папка' });
    }

    bind(document);
    await load('', { push: true });
  }

  return { render };
})();
