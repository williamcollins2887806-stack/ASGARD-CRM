/**
 * Печать из обычной CRM: файл с компьютера или файл CRM на офисный принтер.
 * Перед отправкой всегда показываем очередь (Canon MF750C), даже если она одна.
 */
window.AsgardPrint = (function () {
  'use strict';

  const STORE_KEY = 'asgard_print_printer';

  function token() {
    return (window.AsgardAuth && AsgardAuth.getToken && AsgardAuth.getToken())
      || localStorage.getItem('asgard_token')
      || '';
  }

  function toast(title, msg, type) {
    if (window.AsgardUI && AsgardUI.toast) AsgardUI.toast(title, msg, type || 'ok');
  }

  function esc(s) {
    if (window.AsgardUI && AsgardUI.esc) return AsgardUI.esc(s);
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function stripToken(url) {
    try {
      const u = new URL(String(url || ''), location.origin);
      u.searchParams.delete('token');
      return u.pathname + (u.search || '');
    } catch (_) {
      return String(url || '').replace(/([?&])token=[^&]*/g, '$1').replace(/[?&]$/, '');
    }
  }

  /** Превью архива без download=1 отдаёт JSON-разбор, а не байты файла. */
  function printableUrl(url) {
    const src = stripToken(url);
    if (!src) return src;
    try {
      const u = new URL(src, location.origin);
      if (/^\/api\/files\/preview\/archive\/\d+\/file$/.test(u.pathname)) {
        u.searchParams.set('download', '1');
      }
      return u.pathname + (u.search || '');
    } catch (_) {
      return src;
    }
  }

  /** Модалка печати должна быть выше чужих оверлеев, иначе клик уходит в iframe превью. */
  function liftPrintOverlay(overlay) {
    if (!overlay || !overlay.style) return;
    let maxZ = 10000;
    const nodes = document.body ? document.body.querySelectorAll('*') : [];
    for (let i = 0; i < nodes.length; i += 1) {
      const el = nodes[i];
      if (el === overlay || overlay.contains(el)) continue;
      const inlineZ = parseInt(el.style && el.style.zIndex, 10);
      if (Number.isFinite(inlineZ) && inlineZ > maxZ) maxZ = inlineZ;
      const cs = window.getComputedStyle(el);
      if (cs.position === 'fixed' || cs.position === 'sticky') {
        const z = parseInt(cs.zIndex, 10);
        if (Number.isFinite(z) && z > maxZ) maxZ = z;
      }
    }
    overlay.style.zIndex = String(maxZ + 10);
  }

  function printerTitle(p) {
    if (!p) return 'принтер';
    return p.title || p.name || 'принтер';
  }

  function printerStateLabel(p) {
    if (!p) return '';
    if (p.accepting === false) return 'не принимает задания';
    const st = String(p.state || '').toLowerCase();
    if (st === 'idle') return 'свободен';
    if (st === 'printing') return 'печатает';
    if (st === 'stopped' || st === 'disabled') return 'остановлен';
    return st;
  }

  async function apiJson(url, opts) {
    const headers = Object.assign({ Authorization: 'Bearer ' + token() }, (opts && opts.headers) || {});
    const r = await fetch(url, Object.assign({}, opts, { headers }));
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || j.message || ('Ошибка ' + r.status));
    return j;
  }

  async function fetchPrinters() {
    return apiJson('/api/print/printers');
  }

  function pickPrinter(list, def) {
    const saved = localStorage.getItem(STORE_KEY) || '';
    return (list.find((p) => p.name === saved)
      || list.find((p) => p.name === def)
      || list[0]
      || null);
  }

  function confirmDialog({ fileName }) {
    return new Promise((resolve) => {
      ensureStyles();
      if (!window.AsgardUI || !AsgardUI.showModal) {
        resolve(null);
        return;
      }
      const overlay = AsgardUI.showModal({
        title: 'Печать',
        html: '<div class="asr-print-dlg" data-print-dlg>'
          + '<div class="asr-print-file"><div class="asr-print-k">Файл</div><div class="asr-print-v">' + esc(fileName || 'документ') + '</div></div>'
          + '<div class="asr-print-k" style="margin:12px 0 6px">Принтер</div>'
          + '<div data-print-list class="asr-print-list">Загружаем список…</div>'
          + '<div class="asr-print-actions">'
          + '<button type="button" class="btn ghost" data-print-cancel>Отмена</button>'
          + '<button type="button" class="btn" data-print-ok disabled>Печать</button>'
          + '</div></div>',
        onMount: async () => {
          const root = overlay && overlay.querySelector('[data-print-dlg]');
          if (!root) { resolve(null); return; }
          const listEl = root.querySelector('[data-print-list]');
          const okBtn = root.querySelector('[data-print-ok]');
          const cancelBtn = root.querySelector('[data-print-cancel]');
          let selected = null;
          const finish = (val) => {
            try { AsgardUI.hideModal(); } catch (_) { /* ignore */ }
            resolve(val);
          };
          cancelBtn.onclick = () => finish(null);
          try {
            const data = await fetchPrinters();
            const list = Array.isArray(data.printers) ? data.printers : [];
            selected = pickPrinter(list, data.default_printer);
            if (!list.length) {
              listEl.innerHTML = '<div class="help">Принтер сейчас недоступен</div>';
              return;
            }
            const paint = () => {
              listEl.innerHTML = list.map((p) => {
                const on = selected && p.name === selected.name;
                return '<button type="button" class="asr-print-item' + (on ? ' is-on' : '') + '" data-pname="' + esc(p.name) + '">'
                  + '<b>' + esc(printerTitle(p)) + '</b>'
                  + '<span>' + esc(printerStateLabel(p) || p.name) + '</span>'
                  + '</button>';
              }).join('');
              listEl.querySelectorAll('[data-pname]').forEach((btn) => {
                btn.onclick = () => {
                  selected = list.find((p) => p.name === btn.getAttribute('data-pname')) || selected;
                  paint();
                };
              });
              okBtn.disabled = !selected;
              okBtn.textContent = selected ? ('Печать на ' + printerTitle(selected)) : 'Печать';
            };
            paint();
            okBtn.onclick = () => {
              if (!selected) return;
              try { localStorage.setItem(STORE_KEY, selected.name); } catch (_) { /* ignore */ }
              finish(selected);
            };
          } catch (e) {
            listEl.innerHTML = '<div class="help">' + esc(e.message || 'Не удалось получить список принтеров') + '</div>';
          }
        },
      });
      liftPrintOverlay(overlay);
    });
  }

  async function printUrl({ url, fileName, title }) {
    const src = printableUrl(url);
    if (!src) throw new Error('Не указан файл для печати');
    const printer = await confirmDialog({ fileName: fileName || title || 'документ' });
    if (!printer) return null;
    const res = await apiJson('/api/print', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: src,
        file_name: fileName || undefined,
        title: title || fileName || undefined,
        printer: printer.name,
      }),
    });
    toast('Печать', 'Отправлено на ' + printerTitle(printer));
    return res;
  }

  async function printLocalFile(file) {
    if (!file) throw new Error('Не выбран файл для печати');
    const printer = await confirmDialog({ fileName: file.name || 'файл' });
    if (!printer) return null;
    const fd = new FormData();
    fd.append('file', file, file.name || 'файл');
    fd.append('file_name', file.name || 'файл');
    fd.append('title', file.name || 'файл');
    fd.append('printer', printer.name);
    const r = await fetch('/api/print/upload', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token() },
      body: fd,
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || j.message || ('Ошибка ' + r.status));
    toast('Печать', 'Отправлено на ' + printerTitle(printer));
    return j;
  }

  function ensureStyles() {
    if (document.getElementById('asr-print-css')) return;
    const s = document.createElement('style');
    s.id = 'asr-print-css';
    s.textContent = ''
      + '.asr-print-page{max-width:560px}'
      + '.asr-print-card{padding:18px;border:1px solid var(--line);border-radius:14px;background:var(--card)}'
      + '.asr-print-card h2{margin:0 0 8px;font-size:18px}'
      + '.asr-print-card p{margin:0 0 14px;color:var(--muted);font-size:13px;line-height:1.45}'
      + '.asr-print-drop{display:flex;flex-direction:column;gap:10px}'
      + '.asr-print-name{margin-top:12px;font-size:13px}'
      + '.asr-print-file{padding:10px 12px;border-radius:10px;background:var(--bg2)}'
      + '.asr-print-k{font-size:11px;opacity:.7}'
      + '.asr-print-v{font-size:14px;font-weight:600;word-break:break-word}'
      + '.asr-print-list{display:flex;flex-direction:column;gap:8px}'
      + '.asr-print-item{display:flex;flex-direction:column;align-items:flex-start;gap:2px;width:100%;text-align:left;padding:10px 12px;border-radius:10px;border:1px solid var(--line);background:transparent;color:inherit;cursor:pointer}'
      + '.asr-print-item.is-on{border-color:var(--gold)}'
      + '.asr-print-item span{font-size:12px;opacity:.7}'
      + '.asr-print-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:16px}';
    document.head.appendChild(s);
  }

  async function render({ layout, title } = {}) {
    ensureStyles();
    const auth = window.AsgardAuth && AsgardAuth.requireUser ? await AsgardAuth.requireUser() : null;
    if (!auth) { location.hash = '#/login'; return; }

    const html = ''
      + '<div class="asr-print-page">'
      + '  <div class="asr-print-card">'
      + '    <h2>Печать файла</h2>'
      + '    <p>Выберите файл с компьютера. Перед отправкой покажем, на какой принтер уйдёт печать.</p>'
      + '    <div class="asr-print-drop">'
      + '      <input type="file" id="asrPrintFile" accept="image/*,.pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt,.csv,.rtf,.odt,.ods,.heic,.heif"/>'
      + '      <button type="button" class="btn" id="asrPrintGo" disabled>Выбрать принтер и напечатать</button>'
      + '    </div>'
      + '    <div class="asr-print-name help" id="asrPrintName">Файл не выбран</div>'
      + '  </div>'
      + '</div>';

    if (typeof layout === 'function') await layout(html, { title: title || 'Печать' });
    else if (window.layout) await window.layout(html, { title: title || 'Печать' });

    const input = document.getElementById('asrPrintFile');
    const go = document.getElementById('asrPrintGo');
    const nameEl = document.getElementById('asrPrintName');
    let current = null;
    if (input) {
      input.onchange = () => {
        current = input.files && input.files[0] ? input.files[0] : null;
        if (nameEl) nameEl.textContent = current ? current.name : 'Файл не выбран';
        if (go) go.disabled = !current;
      };
    }
    if (go) {
      go.onclick = async () => {
        if (!current) return;
        go.disabled = true;
        try {
          await printLocalFile(current);
        } catch (e) {
          toast('Печать', e.message || 'Не удалось отправить на печать', 'err');
        } finally {
          go.disabled = !current;
        }
      };
    }
  }

  return { printUrl, printLocalFile, fetchPrinters, render, stripToken, printableUrl };
})();

window.AsgardPrintPage = { render: function (opts) { return window.AsgardPrint.render(opts); } };
