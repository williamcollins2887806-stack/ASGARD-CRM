/**
 * ASGARD CRM — предпросмотр вложений тендера без скачивания.
 * ═══════════════════════════════════════════════════════════════════════════
 * Задача (РП, 16.11.2026): «нажимаю на файл или архив и смотрю содержимое,
 * не скачивая. И скачать не весь архив, а один файл из него».
 *
 * Что умеет:
 *   • архив (7z/zip/rar/tar) — листинг, вход в папки, архив в архиве;
 *   • скачать ОДИН файл из архива, не выгружая весь;
 *   • Excel — таблицы по листам;
 *   • Word — текст;
 *   • PDF — встроенный просмотрщик;
 *   • картинки и TIF (TIF браузер не умеет — сервер отдаёт PNG);
 *   • текст/CSV — как есть.
 *
 * Навигация: одна модалка, внутри — хлебные крошки «архив → папка».
 * Ничего не скачивается автоматически: только то, что РП открыл.
 */
window.AsgardPreview = (function () {
  'use strict';

  const state = {
    docId: null,
    docName: '',
    filename: '',     // реальное имя файла на диске (uuid.ext) — для скачивания
    kind: '',
    innerFile: '',    // открытый файл внутри архива — его и печатаем, не zip
    inner: '',        // путь внутри архива (папка или вложенный архив)
    nested: '',       // путь внешнего архива, если файл в архиве-в-архиве
    crumbs: []        // [{ label, inner, nested }]
  };

  function tok() {
    return localStorage.getItem('asgard_token') || '';
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function human(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return n + ' Б';
    if (n < 1048576) return Math.round(n / 1024) + ' КБ';
    return (n / 1048576).toFixed(1) + ' МБ';
  }

  /**
   * Путь в HTML-атрибут и обратно через base64(UTF-8).
   *
   * Кириллица в data-атрибуте — источник тихих потерь: браузер нормализует
   * символы, и путь доезжает до сервера с U+FFFD (`%EF%BF%BD`), сервер
   * честно отвечает 400. На Апатите так не открывался ни один файл.
   *
   * base64 от encodeURIComponent — устойчиво ко всему: пробелы, «№», «Ё»,
   * скобки, слэши. escape/unescape не годятся (deprecated и ломают UTF-8).
   */
  function b64(s) {
    try {
      return btoa(encodeURIComponent(String(s || '')).replace(/%([0-9A-F]{2})/g,
        (_, h) => String.fromCharCode(parseInt(h, 16))));
    } catch (_) { return ''; }
  }

  function unb64(s) {
    try {
      return decodeURIComponent(Array.prototype.map.call(atob(String(s || '')),
        (c) => '%' + ('00' + c.charCodeAt(0).toString(16)).slice(-2)).join(''));
    } catch (_) { return ''; }
  }

  function apiUrl(p) {
    const sep = p.indexOf('?') === -1 ? '?' : '&';
    return p + sep + 'token=' + encodeURIComponent(tok());
  }

  function icon(kind, name) {
    const n = String(name || '').toLowerCase();
    if (kind === 'archive' || /\.(7z|zip|rar|tar|gz)$/.test(n)) return '🗜';
    if (kind === 'pdf' || /\.pdf$/.test(n)) return '📕';
    if (kind === 'tiff' || /\.tiff?$/.test(n)) return '🖼';
    if (kind === 'image') return '🖼';
    if (kind === 'sheet' || /\.(xlsx?|xlsm)$/.test(n)) return '📊';
    if (kind === 'doc' || /\.docx?$/.test(n)) return '📄';
    if (kind === 'text') return '📝';
    return '📎';
  }

  /* ───────────── стили (один раз, токены темы) ───────────── */
  function injectCss() {
    if (document.getElementById('asgard-preview-css')) return;
    const st = document.createElement('style');
    st.id = 'asgard-preview-css';
    st.textContent = `
/* ═══════════════════════════════════════════════════════════════════════
   Предпросмотр вложений — двухпанельный вид.
   Слева список (архив/папка), справа содержимое. Как в почте и файловых
   менеджерах: выбрал файл — сразу видишь его, без второго клика.
   Ширина панелей тянется мышью (resizer), состояние запоминается.
   ═══════════════════════════════════════════════════════════════════════ */
.apv{display:flex;flex-direction:column;height:min(86vh,960px);background:var(--bg1,#0b1220);border-radius:12px;overflow:hidden}

/* ── шапка ── */
.apv-head{display:flex;align-items:center;gap:12px;padding:14px 18px;border-bottom:1px solid var(--brd,#2a3550);
  background:linear-gradient(180deg,rgba(255,255,255,.035),transparent)}
.apv-head-ico{width:34px;height:34px;border-radius:9px;display:flex;align-items:center;justify-content:center;
  font-size:17px;background:linear-gradient(135deg,rgba(200,168,78,.22),rgba(200,168,78,.06));
  border:1px solid rgba(200,168,78,.3);flex-shrink:0}
.apv-head-txt{min-width:0;flex:1}
.apv-name{font-weight:650;color:var(--t1,#e8eefc);font-size:13.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
  letter-spacing:-.01em}
.apv-sub{color:var(--t3,#8a97b0);font-size:11px;margin-top:1px;display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.apv-chip{display:inline-flex;align-items:center;gap:4px;padding:1.5px 7px;border-radius:999px;font-size:10px;
  border:1px solid var(--brd,#2a3550);background:rgba(255,255,255,.03);color:var(--t2,#b6c2d9)}
.apv-acts{display:flex;gap:6px;flex-shrink:0}
.apv-btn{display:inline-flex;align-items:center;gap:6px;padding:7px 14px;border-radius:8px;border:1px solid var(--brd,#2a3550);
  background:var(--bg2,#141c2c);color:var(--t1,#e8eefc);font-size:12px;font-weight:550;cursor:pointer;
  transition:border-color .15s,color .15s,transform .1s}
.apv-btn:hover{border-color:var(--gold,#c8a84e);color:var(--gold,#c8a84e)}
.apv-btn:active{transform:scale(.98)}
.apv-btn--pri{background:linear-gradient(135deg,#1E4D8C,#2563EB);border-color:transparent;color:#fff;
  box-shadow:0 2px 10px rgba(37,99,235,.28)}
.apv-btn--pri:hover{color:#fff;filter:brightness(1.1)}

/* ── крошки ── */
.apv-crumbs{display:flex;align-items:center;gap:4px;padding:9px 18px;background:var(--bg2,#141c2c);
  border-bottom:1px solid var(--brd,#2a3550);font-size:12px;flex-wrap:wrap;min-height:38px}
.apv-crumb{color:var(--bsys-primary-1,#4A90D9);cursor:pointer;padding:3px 8px;border-radius:6px;
  transition:background .12s;white-space:nowrap}
.apv-crumb:hover{background:rgba(74,144,217,.13)}
.apv-crumb--cur{color:var(--t2,#b6c2d9);cursor:default;font-weight:600}
.apv-crumb--cur:hover{background:transparent}
.apv-sep{color:var(--t3,#8a97b0);opacity:.6}

/* ── рабочая зона: список + просмотр ── */
.apv-split{flex:1;display:flex;min-height:0;overflow:hidden}
.apv-list{width:44%;min-width:220px;max-width:70%;overflow:auto;border-right:1px solid var(--brd,#2a3550);
  padding:8px;background:var(--bg0,#080e1a)}
.apv-list--wide{width:100%;border-right:none}
.apv-grip{width:5px;cursor:col-resize;background:transparent;flex-shrink:0;position:relative;transition:background .15s}
.apv-grip:hover,.apv-grip.is-drag{background:var(--gold,#c8a84e)}
.apv-grip::after{content:'';position:absolute;top:50%;left:1px;width:3px;height:26px;margin-top:-13px;
  border-radius:2px;background:var(--brd,#2a3550)}
.apv-view{flex:1;min-width:0;overflow:auto;padding:14px 18px;background:var(--bg1,#0b1220)}

/* ── строки списка ── */
.apv-row{display:flex;align-items:center;gap:10px;padding:9px 10px;border-radius:8px;border:1px solid transparent;
  cursor:pointer;transition:background .12s,border-color .12s}
.apv-row:hover{background:var(--bg2,#141c2c);border-color:var(--brd,#2a3550)}
.apv-row.is-sel{background:rgba(74,144,217,.14);border-color:rgba(74,144,217,.45)}
.apv-ico{width:26px;height:26px;border-radius:7px;display:flex;align-items:center;justify-content:center;
  font-size:14px;flex-shrink:0;background:rgba(255,255,255,.04);border:1px solid var(--brd,#2a3550)}
.apv-row.is-sel .apv-ico{border-color:rgba(74,144,217,.5)}
.apv-ttl{flex:1;min-width:0;color:var(--t1,#e8eefc);font-size:12.5px;overflow:hidden;text-overflow:ellipsis;
  white-space:nowrap;line-height:1.3}
.apv-dir .apv-ttl{color:var(--bsys-primary-1,#4A90D9);font-weight:600}
.apv-meta{color:var(--t3,#8a97b0);font-size:10.5px;white-space:nowrap;flex-shrink:0;font-variant-numeric:tabular-nums}
.apv-row-acts{display:flex;gap:3px;opacity:0;transition:opacity .12s;flex-shrink:0}
.apv-row:hover .apv-row-acts,.apv-row.is-sel .apv-row-acts{opacity:1}
.apv-mini{padding:3px 9px;font-size:10.5px;border-radius:5px;border:1px solid var(--brd,#2a3550);
  background:transparent;color:var(--t2,#b6c2d9);cursor:pointer;transition:.12s;white-space:nowrap}
.apv-mini:hover{border-color:var(--gold,#c8a84e);color:var(--gold,#c8a84e);background:rgba(200,168,78,.08)}

/* ── таблицы ── */
.apv-tbl-wrap{overflow:auto;max-height:100%;border:1px solid var(--brd,#2a3550);border-radius:10px;
  background:var(--bg2,#141c2c)}
.apv-tbl{width:100%;border-collapse:separate;border-spacing:0;font-size:11.5px;
  font-variant-numeric:tabular-nums}
.apv-tbl th,.apv-tbl td{border-bottom:1px solid var(--brd,#2a3550);padding:6px 10px;text-align:left;
  color:var(--t1,#e8eefc);vertical-align:top;white-space:pre-wrap;word-break:break-word;min-width:60px}
.apv-tbl th{background:var(--bg3,#1b2536);font-weight:650;position:sticky;top:0;z-index:2;font-size:11px;
  letter-spacing:.02em;border-bottom:2px solid var(--gold,#c8a84e)33}
.apv-tbl td.apv-td-num{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}
.apv-tbl .apv-num{width:44px;min-width:44px;text-align:right;color:var(--t3,#8a97b0);font-size:10.5px;
  position:sticky;left:0;background:var(--bg2,#141c2c);z-index:1}
.apv-tbl th.apv-num{background:var(--bg3,#1b2536);z-index:3}
.apv-tbl tbody tr:nth-child(even) td{background:rgba(255,255,255,.02)}
.apv-tbl tbody tr:hover td{background:rgba(74,144,217,.08)}
.apv-tbl tbody tr:last-child td{border-bottom:none}
.apv-tabs{display:flex;gap:5px;margin-bottom:12px;flex-wrap:wrap}
.apv-tab{padding:5px 13px;border-radius:7px;border:1px solid var(--brd,#2a3550);background:transparent;
  color:var(--t2,#b6c2d9);font-size:11.5px;cursor:pointer;transition:.13s}
.apv-tab:hover{border-color:var(--gold,#c8a84e);color:var(--gold,#c8a84e)}
.apv-tab.is-on{background:rgba(74,144,217,.15);border-color:var(--bsys-primary-1,#4A90D9);color:var(--t1,#e8eefc);
  font-weight:600}

/* ── контент ── */
.apv-img{max-width:100%;height:auto;display:block;margin:0 auto;border-radius:8px;
  border:1px solid var(--brd,#2a3550);box-shadow:0 4px 24px rgba(0,0,0,.28)}
.apv-pdf{width:100%;height:100%;min-height:520px;border:none;border-radius:7px;background:#fff}
.apv-pdf-wrap{height:100%;display:flex;flex-direction:column}
/* Пометка «это выжимка, а не документ» (06.12.2026): без неё текст в блоке
   выглядел как сам файл и человек считал, что вложение пустое/битое. */
.apv-fallback-note{white-space:normal;margin:0 0 10px;padding:8px 11px;border-radius:7px;
  background:color-mix(in srgb, var(--warn,#e6a23c) 12%, transparent);
  border:1px solid color-mix(in srgb, var(--warn,#e6a23c) 40%, transparent);
  color:var(--warn-t,#e6a23c);font-size:11.5px;line-height:1.5}
.apv-pre{white-space:pre-wrap;word-break:break-word;font-family:ui-monospace,Menlo,Consolas,monospace;
  font-size:11.5px;line-height:1.6;color:var(--t1,#e8eefc);background:var(--bg2,#141c2c);padding:14px;
  border-radius:8px;border:1px solid var(--brd,#2a3550);margin:0}

/* ── состояния ── */
.apv-empty{text-align:center;color:var(--t3,#8a97b0);padding:60px 24px;font-size:13px;line-height:1.6}
.apv-empty-ico{font-size:34px;opacity:.35;display:block;margin-bottom:12px}
.apv-err{color:#e74c3c;font-size:12.5px;padding:16px;border:1px solid rgba(231,76,60,.35);border-radius:8px;
  background:rgba(231,76,60,.07);line-height:1.55}
.apv-spin{width:30px;height:30px;border:2.5px solid rgba(200,168,78,.2);border-top-color:var(--gold,#c8a84e);
  border-radius:50%;animation:apvspin .75s linear infinite;margin:40px auto}
@keyframes apvspin{to{transform:rotate(360deg)}}
.apv-load{text-align:center;padding:50px 20px;color:var(--t3,#8a97b0);font-size:12.5px}

/* ── мобильный: список сверху, просмотр снизу ── */
@media (max-width:820px){
  .apv-split{flex-direction:column}
  .apv-list{width:100%!important;max-width:none;border-right:none;border-bottom:1px solid var(--brd,#2a3550);
    max-height:38%}
  .apv-grip{display:none}
  .apv-view{padding:10px}
  .apv-head{padding:10px 12px;flex-wrap:wrap}
  .apv-name{font-size:12.5px}
}
`;
    document.head.appendChild(st);
  }

  /* ───────────── запросы ───────────── */
  async function getJson(url) {
    const r = await fetch(apiUrl(url), { headers: { Authorization: 'Bearer ' + tok() } });
    const ct = String(r.headers.get('content-type') || '');
    if (ct.indexOf('application/json') === -1) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return { raw: true };
    }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error((j && (j.error || j.message)) || ('HTTP ' + r.status));
    return j;
  }

  /* ───────────── рендер ───────────── */
  function listEl() { return document.querySelector('[data-apv-list]'); }
  function viewEl() { return document.querySelector('[data-apv-view]'); }
  function crumbsEl() { return document.querySelector('[data-apv-crumbs]'); }

  /** Загрузка в правой панели (список не трогаем). */
  function setViewBusy(msg) {
    const v = viewEl();
    if (v) v.innerHTML = '<div class="apv-load">' + esc(msg || 'Загружаю…') + '</div><div class="apv-spin"></div>';
  }

  /** Загрузка в левой панели (когда читаем новый архив). */
  function setListBusy(msg) {
    const l = listEl();
    if (l) l.innerHTML = '<div class="apv-load">' + esc(msg || 'Читаю архив…') + '</div><div class="apv-spin"></div>';
    setViewEmpty('Выберите файл слева');
  }

  function setViewError(msg) {
    const v = viewEl();
    if (v) v.innerHTML = '<div class="apv-err">' + esc(msg) + '</div>';
  }

  function setViewEmpty(msg, icon) {
    const v = viewEl();
    if (v) {
      v.innerHTML = '<div class="apv-empty"><span class="apv-empty-ico">' + (icon || '👁')
        + '</span>' + esc(msg || 'Выберите файл слева') + '</div>';
    }
  }

  function renderCrumbs() {
    const host = crumbsEl();
    if (!host) return;
    const parts = ['<span class="apv-crumb" data-apv-crumb="-1">' + esc(state.docName) + '</span>'];
    state.crumbs.forEach((c, i) => {
      parts.push('<span class="apv-sep">›</span>');
      const cur = i === state.crumbs.length - 1;
      parts.push('<span class="apv-crumb' + (cur ? ' apv-crumb--cur' : '') + '" data-apv-crumb="' + i + '">'
        + esc(c.label) + '</span>');
    });
    host.innerHTML = parts.join('');
    host.querySelectorAll('[data-apv-crumb]').forEach((el) => {
      el.addEventListener('click', () => {
        const idx = Number(el.getAttribute('data-apv-crumb'));
        if (idx < 0) { state.crumbs = []; state.inner = ''; state.nested = ''; openArchive(); return; }
        state.crumbs = state.crumbs.slice(0, idx + 1);
        const c = state.crumbs[idx];
        state.inner = c.inner; state.nested = c.nested || '';
        openArchive();
      });
    });
  }

  /** Листинг архива (или папки внутри архива). */
  async function openArchive() {
    state.innerFile = '';
    renderCrumbs();
    setListBusy('Читаю архив…');
    try {
      const q = [];
      if (state.inner) q.push('inner=' + encodeURIComponent(state.inner));
      // `nested` — путь вложенного архива. Без него листинг вложенного архива
      // читает верхний ZIP (дефект 20.11.2026).
      if (state.nested) q.push('nested=' + encodeURIComponent(state.nested));
      const url = '/api/files/preview/archive/' + state.docId + (q.length ? '?' + q.join('&') : '');
      const j = await getJson(url);
      if (!j || j.raw) { setListBusy('Не удалось прочитать архив'); return; }
      const prefix = state.inner ? state.inner.replace(/\/$/, '') + '/' : '';
      let rows = (j.entries || []).filter((e) => {
        const p = String(e.path || '');
        if (!p.startsWith(prefix)) return false;
        const rest = p.slice(prefix.length);
        return rest && rest.indexOf('/') === -1;
      });
      // ── Синтетические папки на клиенте (#2225) ──────────────────────────
      // Если бэкенд ещё без фикса (старый shell), а все файлы лежат в
      // «Папка/…» без записи самой «Папка» — на корне 0 строк. Собираем
      // виртуальные каталоги из первых сегментов.
      if (!rows.length && (j.entries || []).length) {
        const seen = new Set();
        (j.entries || []).forEach((e) => {
          const p = String(e.path || '');
          if (!p.startsWith(prefix)) return;
          const rest = p.slice(prefix.length);
          const seg = rest.split('/').filter(Boolean)[0];
          if (!seg || seen.has(seg)) return;
          // есть прямой ребёнок с таким именем — не дублируем
          if ((j.entries || []).some((x) => {
            const xp = String(x.path || '');
            return xp === prefix + seg || xp === prefix + seg + '/';
          })) return;
          seen.add(seg);
          rows.push({
            path: prefix + seg,
            name: seg,
            dir: true,
            size: 0,
            kind: 'dir'
          });
        });
      }
      // Сортировка: папки сверху, дальше по имени.
      rows.sort((a, b) => (b.dir ? 1 : 0) - (a.dir ? 1 : 0) || String(a.name).localeCompare(String(b.name), 'ru'));

      const l = listEl();
      if (!l) return;
      if (!rows.length) {
        l.innerHTML = '<div class="apv-empty">Папка пуста</div>';
        setViewEmpty('Выберите файл слева');
        return;
      }
      l.innerHTML = rows.map((e) => {
        const meta = e.dir ? '' : human(e.size);
        // ── Путь в атрибут — через data-URL-кодирование (дефект 16.11.2026) ─
        // `esc(e.path)` вставлял кириллицу прямо в HTML-атрибут. При чтении
        // через getAttribute путь выживал, но браузер нормализовал некоторые
        // символы, и в логах запрос уходил с `%EF%BF%BD` (U+FFFD) — сервер
        // отвечал 400 «некорректный путь». На Апатите не открывался НИ ОДИН
        // файл из архива: имена там сплошь русские.
        //
        // Кодируем через encodeURIComponent в JS и кладём в base64 — это
        // устойчиво к любой кодировке и спецсимволам.
        const enc = b64(e.path);
        return '<div class="apv-row' + (e.dir ? ' apv-dir' : '') + '"'
          + ' data-apv-entry="' + enc + '" data-apv-dir="' + (e.dir ? '1' : '0') + '"'
          + ' data-apv-kind="' + esc(e.kind || '') + '"'
          + ' title="' + esc(e.path) + '">'
          + '<span class="apv-ico">' + (e.dir ? '📁' : icon(e.kind, e.name)) + '</span>'
          + '<span class="apv-ttl">' + esc(e.name) + '</span>'
          + '<span class="apv-meta">' + esc(meta) + '</span>'
          + '<span class="apv-row-acts">'
          + (e.dir ? ''
            : '<button class="apv-mini" data-apv-dl="' + enc + '">Скачать</button>')
          + '</span></div>';
      }).join('');
      // Счётчик и объём — в подзаголовок шапки.
      updateHeadMeta(rows.length, j.files || 0, j.total_bytes);

      l.querySelectorAll('[data-apv-entry]').forEach((row) => {
        row.addEventListener('click', (ev) => {
          if (ev.target.closest('[data-apv-dl]')) return;
          const p = unb64(row.getAttribute('data-apv-entry'));
          const isDir = row.getAttribute('data-apv-dir') === '1';
          const kind = row.getAttribute('data-apv-kind');
          l.querySelectorAll('.apv-row').forEach((r) => r.classList.remove('is-sel'));
          row.classList.add('is-sel');
          if (isDir) {
            state.crumbs.push({ label: p.split('/').filter(Boolean).pop(), inner: p, nested: state.nested });
            state.inner = p;
            openArchive();
          } else if (kind === 'archive') {
            // ── Архив в архиве: сохраняем путь архива как `nested` ────────
            // Дефект 20.11.2026: раньше nested брался из предыдущей крошки,
            // поэтому файл внутри RAR искался в верхнем ZIP → «не найден».
            // Теперь: входим в архив → nested = путь этого архива,
            // inner = '' (корень архива). Дальше файлы внутри идут как
            // inner=<путь внутри>, nested=<путь архива>.
            state.crumbs.push({ label: p.split('/').filter(Boolean).pop(), inner: p, nested: state.nested });
            // Путь архива относительно текущего уровня:
            // если уже были в архиве — приклеиваем к его пути, иначе это путь в ZIP.
            state.nested = state.nested ? (state.nested + '/' + p) : p;
            state.inner = '';
            openNestedArchive();
          } else {
            openInnerFile(p);
          }
        });
      });
      l.querySelectorAll('[data-apv-dl]').forEach((btn) => {
        btn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          downloadInner(unb64(btn.getAttribute('data-apv-dl')));
        });
      });
    } catch (e) {
      setListBusy(e.message || 'Ошибка чтения архива');
    }
  }

  /** Открыть вложенный архив (архив в архиве). */
  async function openNestedArchive() {
    // Архив внутри архива: inner указывает на него, сервер извлечёт и прочитает.
    state.innerFile = '';
    renderCrumbs();
    setListBusy('Открываю архив внутри архива…');
    try {
      const j = await getJson('/api/files/preview/archive/' + state.docId
        + '?inner=' + encodeURIComponent(state.inner)
        + (state.nested ? '&nested=' + encodeURIComponent(state.nested) : ''));
      if (!j || j.raw) { setListBusy('Не удалось прочитать вложенный архив'); return; }
      const l = listEl();
      if (!l) return;
      const rows = (j.entries || []).slice()
        .sort((a, c) => (c.dir ? 1 : 0) - (a.dir ? 1 : 0) || String(a.name).localeCompare(String(c.name), 'ru'));
      if (!rows.length) { l.innerHTML = '<div class="apv-empty">Архив пуст</div>'; return; }
      l.innerHTML = rows.map((e) => '<div class="apv-row' + (e.dir ? ' apv-dir' : '') + '"'
        + ' data-apv-nentry="' + esc(e.path) + '" data-apv-dir="' + (e.dir ? '1' : '0') + '"'
        + ' data-apv-kind="' + esc(e.kind || '') + '">'
        + '<span class="apv-ico">' + (e.dir ? '📁' : icon(e.kind, e.name)) + '</span>'
        + '<span class="apv-ttl" title="' + esc(e.path) + '">' + esc(e.name) + '</span>'
        + '<span class="apv-meta">' + (e.dir ? '' : human(e.size)) + '</span>'
        + '<span class="apv-row-acts">'
        + (e.dir ? '' : '<button class="apv-mini" data-apv-dl2="' + esc(e.path) + '">Скачать</button>')
        + '</span></div>').join('');
      updateHeadMeta(rows.length, j.files || 0, j.total_bytes);
      l.querySelectorAll('[data-apv-nentry]').forEach((row) => {
        row.addEventListener('click', (ev) => {
          if (ev.target.closest('[data-apv-dl2]')) return;
          l.querySelectorAll('.apv-row').forEach((r) => r.classList.remove('is-sel'));
          row.classList.add('is-sel');
          if (row.getAttribute('data-apv-dir') === '1') {
            state.inner = row.getAttribute('data-apv-nentry');
            openNestedArchive();
          } else {
            openInnerFile(row.getAttribute('data-apv-nentry'));
          }
        });
      });
      l.querySelectorAll('[data-apv-dl2]').forEach((btn) => {
        btn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          downloadInner(btn.getAttribute('data-apv-dl2'));
        });
      });
    } catch (e) {
      setListBusy(e.message || 'Ошибка чтения вложенного архива');
    }
  }

  /**
   * URL файла внутри архива. Обязательно передаём `nested`, если файл лежит
   * во вложенном архиве (ZIP → RAR → файл). Без него сервер ищет путь
   * вложенного архива в ВЕРХНЕМ zip и отвечает «файл не найден в архиве»
   * (дефект 20.11.2026).
   *
   * @param {string} innerPath путь файла внутри архива
   * @param {object} [extra] доп. параметры (например `{download:'1'}`)
   */
  function archiveFileUrl(innerPath, extra) {
    var q = new URLSearchParams();
    q.set('inner', innerPath);
    if (state.nested) q.set('nested', state.nested);
    if (extra) Object.keys(extra).forEach(function (k) { q.set(k, extra[k]); });
    return '/api/files/preview/archive/' + state.docId + '/file?' + q.toString();
  }

  /** Открыть один файл из архива — в правой панели. */
  async function openInnerFile(innerPath) {
    state.innerFile = String(innerPath || '');
    setViewBusy('Открываю файл…');
    try {
      const url = archiveFileUrl(innerPath);
      const r = await fetch(apiUrl(url), { headers: { Authorization: 'Bearer ' + tok() } });
      const ct = String(r.headers.get('content-type') || '');
      const v = viewEl();
      if (!v) return;
      if (!r.ok) {
        let msg = 'HTTP ' + r.status;
        try { const j = await r.json(); msg = (j && j.error) || msg; } catch (_) {}
        setViewError(msg);
        return;
      }
      if (ct.indexOf('application/json') >= 0) {
        const j = await r.json();
        v.innerHTML = innerHead(innerPath) + renderExtract(j);
        bindExtract(j);
        return;
      }
      // Бинарный ответ: pdf или картинка (сервер уже конвертировал TIF в PNG).
      const blob = await r.blob();
      const objUrl = URL.createObjectURL(blob);
      const isPdf = ct.indexOf('pdf') >= 0;
      // Освобождаем память после закрытия модалки.
      setTimeout(() => URL.revokeObjectURL(objUrl), 600000);
      v.innerHTML = innerHead(innerPath)
        + (isPdf
          ? '<div class="apv-pdf-wrap"><iframe class="apv-pdf" src="' + objUrl + '"></iframe></div>'
          : '<img class="apv-img" src="' + objUrl + '" alt="">');
      bindInnerActs();
    } catch (e) {
      setViewError(e.message || 'Ошибка открытия файла');
    }
  }

  /** Шапка выбранного файла: имя, размер, кнопка скачать именно его. */
  function innerHead(innerPath) {
    const name = String(innerPath || '').split('/').pop() || 'Файл';
    return '<div style="display:flex;align-items:center;gap:10px;margin-bottom:12px;flex-wrap:wrap">'
      + '<span class="apv-ico">' + icon('', name) + '</span>'
      + '<b style="color:var(--t1,#e8eefc);font-size:12.5px;flex:1;min-width:0;overflow:hidden;'
      + 'text-overflow:ellipsis;white-space:nowrap">' + esc(name) + '</b>'
      + '<button class="apv-btn" data-apv-dl-inline="' + esc(innerPath) + '">⬇ Скачать</button>'
      + '<button class="apv-btn" data-apv-print-inner="' + esc(innerPath) + '">Печать</button>'
      + '</div>';
  }

  function bindInnerActs() {
    document.querySelectorAll('[data-apv-dl-inline]').forEach((btn) => {
      btn.addEventListener('click', () => downloadInner(btn.getAttribute('data-apv-dl-inline')));
    });
    document.querySelectorAll('[data-apv-print-inner]').forEach((btn) => {
      btn.addEventListener('click', () => printInner(btn.getAttribute('data-apv-print-inner')));
    });
  }

  function bindExtract(j) {
    bindInnerActs();
    document.querySelectorAll('[data-apv-back]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const dir = btn.getAttribute('data-apv-back');
        state.inner = dir;
        state.innerFile = '';
        if (state.inner && state.crumbs.length > 1) {
          state.crumbs = state.crumbs.slice(0, -1);
        }
        openArchive();
      });
    });
    document.querySelectorAll('[data-apv-sheet]').forEach((tab) => {
      tab.addEventListener('click', () => {
        document.querySelectorAll('[data-apv-sheet]').forEach((t) => t.classList.remove('is-on'));
        tab.classList.add('is-on');
        const idx = Number(tab.getAttribute('data-apv-sheet'));
        const host = document.querySelector('[data-apv-sheet-body]');
        if (host && j.sheets && j.sheets[idx]) host.innerHTML = sheetTable(j.sheets[idx]);
      });
    });
  }

  function sheetTable(sheet) {
    const rows = (sheet && sheet.rows) || [];
    if (!rows.length) return '<div class="apv-empty">Лист пуст</div>';
    // ── Читаемая таблица (дефект 16.11.2026: «полная шляпа») ───────────────
    // Раньше выводились все строки подряд узкой сеткой: числа прижимались
    // к тексту, пустые ячейки съедали ширину, шапка терялась при скролле.
    //
    // Что сделано: нумерация строк, определение шапки (первая непустая
    // строка с 2+ заполненными ячейками), выравнивание чисел вправо,
    // подсветка шапки, sticky-первая колонка, компактные пустые ячейки.
    const maxCols = rows.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 1), 0);
    const isNum = (v) => {
      const s = String(v == null ? '' : v).replace(/\s|\u00a0/g, '').replace(',', '.');
      return s !== '' && /^-?\d+(\.\d+)?$/.test(s);
    };
    // Шапка: первая строка, где 2+ непустых и нет чисел.
    let headIdx = -1;
    for (let i = 0; i < Math.min(3, rows.length); i += 1) {
      const cells = Array.isArray(rows[i]) ? rows[i] : [rows[i]];
      const filled = cells.filter((c) => String(c == null ? '' : c).trim() !== '').length;
      const nums = cells.filter((c) => isNum(c)).length;
      if (filled >= 2 && nums === 0) { headIdx = i; break; }
    }
    const body = headIdx >= 0 ? rows.slice(headIdx + 1) : rows;
    const head = headIdx >= 0 ? rows[headIdx] : null;

    const th = head
      ? '<thead><tr><th class="apv-num">#</th>'
        + head.map((c) => '<th>' + esc(c) + '</th>').join('')
        + (head.length < maxCols ? '<th></th>'.repeat(maxCols - head.length) : '')
        + '</tr></thead>'
      : '';
    const tb = '<tbody>' + body.map((r, ri) => {
      const cells = Array.isArray(r) ? r : [r];
      const tds = cells.map((c) => {
        const s = String(c == null ? '' : c);
        const num = isNum(s);
        // Числа с разделителем разрядов — читаемее для денег и объёмов.
        const shown = num && Math.abs(Number(s.replace(/\s|\u00a0/g, '').replace(',', '.'))) >= 1000
          ? Number(s.replace(/\s|\u00a0/g, '').replace(',', '.')).toLocaleString('ru-RU')
          : s;
        return '<td' + (num ? ' class="apv-td-num"' : '') + '>' + esc(shown) + '</td>';
      }).join('');
      return '<tr><td class="apv-num">' + (ri + 1) + '</td>' + tds
        + (cells.length < maxCols ? '<td></td>'.repeat(maxCols - cells.length) : '')
        + '</tr>';
    }).join('') + '</tbody>';
    return '<div class="apv-tbl-wrap"><table class="apv-tbl">' + th + tb + '</table></div>'
      + (sheet.truncated ? '<div class="apv-meta" style="margin-top:8px">Показаны первые '
        + rows.length + ' из ' + sheet.total_rows + ' строк</div>' : '');
  }

  /** Разбор JSON-ответа: таблица Excel, текст Word/PDF, сырой текст. */
  function renderExtract(j) {
    if (!j) return '<div class="apv-empty">Пусто</div>';
    if (j.sheets && j.sheets.length) {
      const tabs = j.sheets.map((s, i) => '<button class="apv-tab' + (i === 0 ? ' is-on' : '')
        + '" data-apv-sheet="' + i + '">' + esc(s.name) + '</button>').join('');
      return '<div class="apv-tabs">' + tabs + '</div>'
        + '<div data-apv-sheet-body>' + sheetTable(j.sheets[0]) + '</div>';
    }
    if (j.text != null) {
      return '<pre class="apv-pre">' + esc(j.text || '(пусто)') + '</pre>'
        + (j.truncated ? '<div class="apv-meta" style="margin-top:8px">Текст обрезан</div>' : '');
    }
    return '<div class="apv-empty">Предпросмотр для этого формата недоступен — скачайте файл</div>';
  }

  function toastPrint(msg, type) {
    if (window.AsgardUI && AsgardUI.toast) AsgardUI.toast('Печать', msg, type || 'err');
  }

  function printInner(innerPath) {
    const pathInner = String(innerPath || state.innerFile || '');
    if (!pathInner) {
      toastPrint('Сначала откройте файл внутри архива');
      return;
    }
    if (!window.AsgardPrint || !AsgardPrint.printUrl) {
      toastPrint('Модуль печати не загружен');
      return;
    }
    const name = pathInner.split('/').pop() || 'файл';
    AsgardPrint.printUrl({
      url: archiveFileUrl(pathInner, { download: '1' }),
      fileName: name,
      title: name,
    }).catch((e) => {
      toastPrint((e && e.message) || 'Не удалось отправить');
    });
  }

  function printCurrent(doc) {
    if (state.innerFile) {
      printInner(state.innerFile);
      return;
    }
    if (state.kind === 'archive') {
      toastPrint('Сначала откройте файл внутри архива');
      return;
    }
    const file = state.filename || (doc && doc.filename) || '';
    const url = file
      ? ('/api/files/download/' + encodeURIComponent(file))
      : ('/api/files/preview/doc/' + state.docId + '/content');
    if (!window.AsgardPrint || !AsgardPrint.printUrl) {
      toastPrint('Модуль печати не загружен');
      return;
    }
    AsgardPrint.printUrl({
      url,
      fileName: state.docName || file || 'документ',
      title: state.docName || file || 'документ',
    }).catch((e) => {
      toastPrint((e && e.message) || 'Не удалось отправить');
    });
  }

  /** Скачать один файл из архива. */
  async function downloadInner(innerPath) {
    try {
      const url = archiveFileUrl(innerPath, { download: '1' });
      const r = await fetch(apiUrl(url), { headers: { Authorization: 'Bearer ' + tok() } });
      if (!r.ok) {
        let msg = 'HTTP ' + r.status;
        try { const j = await r.json(); msg = (j && j.error) || msg; } catch (_) {}
        throw new Error(msg);
      }
      const blob = await r.blob();
      const name = String(innerPath).split('/').pop() || 'file';
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 30000);
    } catch (e) {
      if (window.AsgardUI && AsgardUI.toast) AsgardUI.toast('Предпросмотр', e.message, 'err');
    }
  }

  /** Обновить подзаголовок шапки: сколько файлов и общий объём. */
  function updateHeadMeta(rows, files, bytes) {
    const host = document.querySelector('[data-apv-sub]');
    if (!host) return;
    const parts = [];
    if (rows) parts.push('<span class="apv-chip">' + rows + ' элем.</span>');
    if (files) parts.push('<span class="apv-chip">' + files + ' файл.</span>');
    if (bytes) parts.push('<span class="apv-chip">' + human(bytes) + '</span>');
    if (parts.length) host.innerHTML = parts.join('');
  }

  /** Обычный документ (не архив). */
  async function openDoc() {
    setViewBusy('Открываю файл…');
    try {
      const info = await getJson('/api/files/preview/doc/' + state.docId);
      const v = viewEl();
      if (!v) return;
      // Реальное имя файла на диске (uuid.ext) — по нему строится ссылка
      // скачивания. Человеческое `name` («ТЗ.xlsx») не годится: эндпоинт
      // /api/files/download/ ищет документ по `filename` и отвечает 404.
      state.filename = info.filename || '';
      state.docName = String(info.name || state.docName || 'Файл');
      const contentUrl = apiUrl('/api/files/preview/doc/' + state.docId + '/content');
      // Одиночный файл — список не нужен, отдаём всю ширину содержимому.
      const l = listEl();
      if (l) l.classList.add('apv-list--wide'), (l.style.display = 'none');
      const grip = document.querySelector('[data-apv-grip]');
      if (grip) grip.style.display = 'none';
      const cr = crumbsEl();
      if (cr) cr.style.display = 'none';

      if (info.mode === 'pdf') {
        v.innerHTML = '<div class="apv-pdf-wrap"><iframe class="apv-pdf" src="' + contentUrl + '"></iframe></div>';
        return;
      }
      if (info.mode === 'image') {
        v.innerHTML = '<img class="apv-img" src="' + contentUrl + '" alt="">';
        return;
      }
      if (info.mode === 'archive') {
        // Архив: возвращаем двухпанельный вид.
        state.kind = 'archive';
        state.crumbs = [];
        if (l) { l.classList.remove('apv-list--wide'); l.style.display = ''; }
        if (grip) grip.style.display = '';
        if (cr) cr.style.display = '';
        applyLayout();
        await openArchive();
        return;
      }
      // extract: Word/Excel/текст.
      // ── 06.12.2026: приоритет — НАСТОЯЩИЙ документ ────────────────────
      // Сервер с этого дня конвертирует Word/Excel в PDF через LibreOffice
      // и отдаёт `application/pdf` (см. files.js). Тогда показываем встроенный
      // просмотрщик браузера — человек видит вёрстку, а не выжимку текста.
      // Если сервер вернул JSON — LibreOffice недоступен либо файл битый;
      // рисуем прежнюю таблицу/текст, но честно помечаем это как «выжимку».
      const r = await fetch(contentUrl, { headers: { Authorization: 'Bearer ' + tok() } });
      const ct = String(r.headers.get('content-type') || '');
      if (r.ok && ct.indexOf('application/pdf') >= 0) {
        const blob = await r.blob();
        const objUrl = URL.createObjectURL(blob);
        setTimeout(() => URL.revokeObjectURL(objUrl), 600000);
        const pages = r.headers.get('X-Doc-Pages') || '';
        v.innerHTML = '<div class="apv-pdf-wrap">'
          + '<iframe class="apv-pdf" src="' + objUrl + '" title="Предпросмотр документа"></iframe>'
          + '<div class="apv-meta">Документ как в Word/Excel' + (pages ? ' · страниц: ' + esc(pages) : '')
          + ' · <a href="' + objUrl + '" target="_blank" rel="noopener">открыть в новой вкладке</a></div>'
          + '</div>';
        return;
      }
      if (ct.indexOf('application/json') >= 0) {
        const j = await r.json();
        if (!r.ok) { setViewError((j && j.error) || 'Не удалось разобрать'); return; }
        const note = 'Показана текстовая выжимка: собрать вёрстку документа не удалось.';
        v.innerHTML = '<div class="apv-meta apv-fallback-note">' + note + '</div>' + renderExtract(j);
        bindExtract(j);
      } else if (!r.ok) {
        setViewError('HTTP ' + r.status);
      } else {
        // Сервер отдал картинку (TIF→PNG) — показываем.
        const blob = await r.blob();
        const objUrl = URL.createObjectURL(blob);
        setTimeout(() => URL.revokeObjectURL(objUrl), 600000);
        v.innerHTML = '<img class="apv-img" src="' + objUrl + '" alt="">';
      }
    } catch (e) {
      setViewError(e.message || 'Ошибка открытия файла');
    }
  }

  /** Применить сохранённую ширину списка (тянется мышью). */
  function applyLayout() {
    const l = listEl();
    if (!l) return;
    const saved = Number(localStorage.getItem('asgard_apv_split'));
    if (saved >= 22 && saved <= 70) l.style.width = saved + '%';
  }

  /** Ресайзер между панелями. */
  function bindGrip() {
    const grip = document.querySelector('[data-apv-grip]');
    const list = listEl();
    const split = document.querySelector('[data-apv-split]');
    if (!grip || !list || !split) return;
    let dragging = false;
    const onMove = (ev) => {
      if (!dragging) return;
      const rect = split.getBoundingClientRect();
      const x = (ev.touches ? ev.touches[0].clientX : ev.clientX) - rect.left;
      let pct = (x / rect.width) * 100;
      pct = Math.max(22, Math.min(70, pct));
      list.style.width = pct + '%';
      localStorage.setItem('asgard_apv_split', String(Math.round(pct)));
    };
    const stop = () => {
      dragging = false;
      grip.classList.remove('is-drag');
      document.body.style.userSelect = '';
    };
    grip.addEventListener('mousedown', (e) => {
      e.preventDefault(); dragging = true; grip.classList.add('is-drag');
      document.body.style.userSelect = 'none';
    });
    grip.addEventListener('touchstart', (e) => {
      dragging = true; grip.classList.add('is-drag');
    }, { passive: true });
    document.addEventListener('mousemove', onMove);
    document.addEventListener('touchmove', onMove, { passive: true });
    document.addEventListener('mouseup', stop);
    document.addEventListener('touchend', stop);
    applyLayout();
  }

  /* ───────────── публичный вход ───────────── */
  /**
   * Открыть предпросмотр.
   * @param {object} doc — { id, original_name|name, filename }
   */
  function open(doc) {
    const id = Number(doc && (doc.id || doc.doc_id));
    if (!Number.isFinite(id) || id <= 0) {
      if (window.AsgardUI && AsgardUI.toast) AsgardUI.toast('Предпросмотр', 'Нет id документа', 'err');
      return;
    }
    injectCss();
    state.docId = id;
    state.docName = String(doc.original_name || doc.name || doc.filename || 'Файл');
    state.filename = String(doc.filename || '');
    state.kind = '';
    state.innerFile = '';
    state.inner = '';
    state.nested = '';
    state.crumbs = [];

    if (window.AsgardUI && AsgardUI.showModal) {
      AsgardUI.showModal({
        title: 'Предпросмотр',
        icon: '👁',
        html: ''
          + '<div class="apv">'
          + '  <div class="apv-head">'
          + '    <span class="apv-head-ico">' + icon('', state.docName) + '</span>'
          + '    <div class="apv-head-txt">'
          + '      <div class="apv-name">' + esc(state.docName) + '</div>'
          + '      <div class="apv-sub" data-apv-sub></div>'
          + '    </div>'
          + '    <span class="apv-acts">'
          + '      <button class="apv-btn" data-apv-download>⬇ Скачать</button>'
          + '      <button class="apv-btn" data-apv-print>Печать</button>'
          + '    </span>'
          + '  </div>'
          + '  <div class="apv-crumbs" data-apv-crumbs></div>'
          + '  <div class="apv-split" data-apv-split>'
          + '    <div class="apv-list" data-apv-list></div>'
          + '    <div class="apv-grip" data-apv-grip></div>'
          + '    <div class="apv-view" data-apv-view></div>'
          + '  </div>'
          + '</div>'
      });
      // «Скачать» — целиком (для архива это весь архив, осознанно).
      setTimeout(() => {
        const dl = document.querySelector('[data-apv-download]');
        if (dl) {
          dl.addEventListener('click', () => {
            // ── Имя файла для скачивания (02.12.2026) ────────────────────
            // Раньше бралось `doc.filename || doc.original_name`, но почти все
            // вызывающие передают только `{id, original_name}` — `filename`
            // пуст, и ссылка получалась с человеческим именем. Эндпоинт ищет
            // документ по `filename` (uuid.xlsx на диске) → 404 «Файл не
            // найден». Приоритет теперь: имя из ответа сервера (`state.filename`),
            // затем переданное вызывающим, и только потом имя документа.
            const file = state.filename || doc.filename || '';
            // Для архива `openDoc` не вызывается, `state.filename` пуст — тогда
            // естественный фолбэк на content-эндпоинт (он работает по id),
            // а он отдаёт ровно тот же файл.
            const url = file
              ? apiUrl('/api/files/download/' + encodeURIComponent(file))
              : apiUrl('/api/files/preview/doc/' + state.docId + '/content');
            window.open(url, '_blank');
          });
        }
        const pr = document.querySelector('[data-apv-print]');
        if (pr) {
          pr.addEventListener('click', () => {
            printCurrent(doc);
          });
        }
        bindGrip();
      }, 30);
      openDoc();
      return;
    }

    // Fallback без AsgardUI: отдельное окно.
    window.open(apiUrl('/api/files/preview/doc/' + id + '/content'), '_blank');
  }

  /** Универсальный обработчик клика по документу: предпросмотр, если можно. */
  function openOrDownload(doc) {
    const id = Number(doc && (doc.id || doc.doc_id));
    if (Number.isFinite(id) && id > 0) { open(doc); return true; }
    return false;
  }

  // ── Глобальный делегат: ссылки вида «открыть файл» ──────────────────────
  // Список документов рендерится в разных модулях (тендер, канбан, заявки),
  // и в каждом свой esc/render. Вместо правки каждого — один обработчик на
  // документ: любой элемент с `data-apv-open="<docId>"` открывает предпросмотр.
  // Так новая страница получает функцию, просто поставив этот атрибут.
  if (!window.__apvDelegateBound) {
    window.__apvDelegateBound = true;
    document.addEventListener('click', function (ev) {
      const el = ev.target && ev.target.closest ? ev.target.closest('[data-apv-open]') : null;
      if (!el) return;
      const id = Number(el.getAttribute('data-apv-open'));
      if (!Number.isFinite(id) || id <= 0) return;
      ev.preventDefault();
      ev.stopPropagation();
      open({
        id,
        original_name: el.getAttribute('data-apv-name') || el.textContent || 'Файл',
        filename: el.getAttribute('data-apv-file') || ''
      });
    }, true);
  }

  return { open, openOrDownload };
})();
