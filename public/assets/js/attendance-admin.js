/**
 * Attendance 3.0 — админ-экран (/attendance-admin).
 *
 * Очередь, планшеты, геозона, история, дружина, блокировки, аудит.
 * Действия без window.prompt. Событие алкотеста не удаляется.
 * Дизайн — стандартный для CRM.
 */

/* eslint-disable no-undef */

(function () {
  'use strict';

  const API = '/api/attendance-admin';
  const DEV_API = '/api/attendance';
  let scopedWork = null;
  let scopedTitle = '';
  let mountRoot = null;

  function withWork(path) {
    if (!scopedWork) return path;
    return path + (path.indexOf('?') >= 0 ? '&' : '?') + 'work_id=' + encodeURIComponent(scopedWork);
  }

  function hdr() {
    const token = localStorage.getItem('asgard_token');
    return {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
    };
  }

  async function api(path, method, body, base) {
    const res = await fetch((base || API) + path, {
      method: method || 'GET',
      headers: hdr(),
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (_) { data = { raw: text }; }
    if (!res.ok) {
      const err = new Error((data && (data.error || data.message)) || ('HTTP ' + res.status));
      err.status = res.status;
      err.body = data;
      throw err;
    }
    return data;
  }

  function esc(s) {
    return String(s === null || s === undefined ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function fmtTime(iso) {
    if (!iso) return '—';
    return new Date(iso).toLocaleString('ru-RU', {
      day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit',
    });
  }

  function fmtRemaining(sec) {
    const s = Math.max(0, Number(sec) || 0);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    return h > 0 ? h + ' ч ' + m + ' мин' : m + ' мин';
  }

  const STATUS_LABEL = {
    accepted: 'принято',
    needs_review: 'на проверке',
    error_not_in_crew: 'не в бригаде',
    error_face: 'лицо не совпало',
    rejected: 'отклонено',
    duplicate: 'дубль',
    alco_required: 'нужен алкотест',
    alco_positive: 'нетрезв',
    false_error: 'ложная ошибка',
  };

  const FACE_STATUS = {
    ok: { label: 'Готов', tone: 'ok' },
    no_photo: { label: 'Нет фото', tone: 'warn' },
    no_consent: { label: 'Нет согласия', tone: 'err' },
    no_face: { label: 'Нет шаблона', tone: 'warn' },
    low_quality: { label: 'Слабый эталон', tone: 'warn' },
  };

  const CSS = `
    .aa-root { padding: 20px; max-width: 1480px; }
    .aa-head { display:flex; align-items:flex-start; justify-content:space-between; gap:16px; margin-bottom:18px; flex-wrap:wrap; }
    .aa-head h1 { margin:0 0 4px; font-size:22px; color:var(--t1); }
    .aa-sub { font-size:12.5px; color:var(--t3); }
    .aa-tabs { display:flex; gap:4px; margin-bottom:16px; border-bottom:1px solid var(--brd); padding-bottom:8px; flex-wrap:wrap; }
    .aa-tab { padding:8px 16px; font-size:13px; border-radius:8px 8px 0 0; border:none; background:transparent;
              color:var(--t2); cursor:pointer; font-family:inherit; font-weight:600; }
    .aa-tab.on { border-bottom:2px solid var(--gold); color:var(--gold); }
    .aa-filters { display:flex; gap:8px; flex-wrap:wrap; margin-bottom:14px; align-items:center; }
    .aa-f { padding:6px 12px; border-radius:99px; border:1px solid var(--brd); background:transparent;
            color:var(--t2); font-size:12px; cursor:pointer; font-family:inherit; font-weight:600; }
    .aa-f.on { background:rgba(91,141,239,.14); border-color:var(--gold); color:var(--t1); }
    .aa-card { border:1px solid var(--brd); border-radius:10px; padding:14px; margin-bottom:10px; background:var(--bg2); }
    .aa-card-top { display:flex; justify-content:space-between; gap:12px; flex-wrap:wrap; }
    .aa-meta { font-size:12.5px; color:var(--t2); margin-top:6px; line-height:1.45; }
    .aa-actions { display:flex; gap:6px; flex-wrap:wrap; margin-top:10px; }
    .aa-st { padding:3px 9px; border-radius:99px; font-size:11px; font-weight:700; display:inline-block; white-space:nowrap; }
    .aa-st.ok { background:rgba(34,197,94,.14); color:#16a34a; }
    .aa-st.warn { background:rgba(245,158,11,.14); color:#b45309; }
    .aa-st.err { background:rgba(239,68,68,.14); color:#dc2626; }
    .aa-btn { padding:6px 12px; border-radius:7px; font-size:12px; font-weight:600; cursor:pointer;
              border:1px solid var(--brd); background:var(--bg1); color:var(--t1); font-family:inherit; }
    .aa-btn.p { background:var(--gold); color:#111; border-color:var(--gold); }
    .aa-btn.d { color:#dc2626; border-color:rgba(239,68,68,.35); }
    .aa-empty { padding:28px; text-align:center; color:var(--t3); }
    .aa-sum { display:flex; gap:10px; flex-wrap:wrap; margin-bottom:14px; }
    .aa-sum div { border:1px solid var(--brd); border-radius:8px; padding:8px 12px; min-width:110px; }
    .aa-sum b { display:block; font-size:18px; color:var(--t1); }
    .aa-sum span { font-size:11px; color:var(--t3); }
    .aa-field { display:flex; flex-direction:column; gap:4px; font-size:12px; color:var(--t2); }
    .aa-field input, .aa-field select, .aa-field textarea {
      background:var(--bg1); color:var(--t1); border:1px solid var(--brd); border-radius:7px;
      padding:7px 9px; font-family:inherit; font-size:13px; }
    .aa-map { height:280px; border:1px solid var(--brd); border-radius:10px; margin:10px 0; }
    .aa-map-yandex { overflow:hidden; }
    .aa-map-failed { display:flex; align-items:center; justify-content:center; }
    .aa-map-error { padding:16px; text-align:center; font-size:12.5px; color:var(--t2); }
    .aa-modal { position:fixed; inset:0; background:rgba(0,0,0,.45); display:flex; align-items:center; justify-content:center; z-index:22000; }
    .aa-root { min-width:0; }
    .aa-embed { padding:0; max-width:none; }
    .aa-embed .aa-head { margin-bottom:10px; }
    .aa-embed .aa-sub { margin:0; }
    .aa-embed .aa-sum { gap:8px; }
    .aa-embed .aa-sum div { min-width:84px; padding:6px 10px; background:var(--bg2); }
    .aa-embed .aa-sum b { font-size:16px; }
    .aa-embed .aa-tabs { margin-bottom:12px; }
    .aa-embed .aa-card { background:var(--bg2); }
    .aa-person { display:flex; gap:10px; align-items:flex-start; min-width:0; }
    .aa-person b { color:var(--t1); }
    .aa-dialog { width:min(520px, 92vw); background:var(--bg1); color:var(--t1); border:1px solid var(--brd);
                 border-radius:12px; padding:16px; }
    .aa-dialog h2 { margin:0 0 10px; font-size:16px; }
    .aa-token { font-family:ui-monospace, Consolas, monospace; word-break:break-all; background:var(--bg2);
                border:1px solid var(--brd); border-radius:8px; padding:10px; }
    .aa-table { width:100%; border-collapse:collapse; font-size:13px; }
    .aa-table th, .aa-table td { text-align:left; padding:8px 6px; border-bottom:1px solid var(--brd); vertical-align:top; }
    .aa-photo { width:48px; height:48px; object-fit:cover; border-radius:8px; background:var(--bg1); }
    .aa-shots { display:flex; gap:8px; align-items:flex-start; }
    .aa-shot { display:flex; flex-direction:column; gap:3px; align-items:center; }
    .aa-shot span { font-size:10px; color:var(--t3); line-height:1; }
    .aa-frame { width:72px; height:72px; cursor:pointer; }
    .aa-frame.is-empty { cursor:default; opacity:.45; }
  `;

  const FILTERS = [
    { id: 'problems', label: 'Все проблемы' },
    { id: 'not_in_crew', label: 'Не в бригаде' },
    { id: 'no_face', label: 'Лицо' },
    { id: 'review', label: 'На проверке' },
    { id: 'no_alco', label: 'Нет алкотеста' },
    { id: 'alco_block', label: 'Алко-блок' },
    { id: 'open_shifts', label: 'Незакрытая смена' },
    { id: 'no_photo', label: 'Нет фото' },
    { id: 'no_consent', label: 'Нет согласия' },
    { id: 'offline', label: 'Часы устройства' },
    { id: 'lottery', label: 'Обход жеребьёвки' },
    { id: 'all', label: 'Все' },
  ];

  const TABS = [
    { id: 'queue', label: 'Отметки' },
    { id: 'tablets', label: 'Планшеты' },
    { id: 'geo', label: 'Геозона' },
    { id: 'history', label: 'История' },
    { id: 'crew', label: 'Дружина' },
    { id: 'blocks', label: 'Блокировки' },
    { id: 'audit', label: 'Аудит' },
  ];

  let maps = [];

  function dropMaps() {
    maps.forEach(function (m) {
      try { if (m.destroy) m.destroy(); else m.remove(); } catch (_) {}
    });
    maps = [];
  }

  // Координата (0, 0) — Гвинейский залив, а не объект. Пустая форма даёт
  // Number('') === 0, поэтому нулевую точку считаем «не задано».
  function isRealPoint(lat, lng) {
    var a = Number(lat), b = Number(lng);
    if (!isFinite(a) || !isFinite(b)) return false;
    if (a < -90 || a > 90 || b < -180 || b > 180) return false;
    return !(a === 0 && b === 0);
  }

  // Ключ карт отдаёт бэкенд (/api/geo/config), чтобы не хардкодить его в JS.
  var mapsKeyPromise = null;
  function getMapsKey() {
    if (!mapsKeyPromise) {
      mapsKeyPromise = api('/config', 'GET', null, '/api/geo')
        .then(function (r) { return (r && r.yandex_maps_api_key) || ''; })
        .catch(function () { return ''; });
    }
    return mapsKeyPromise;
  }

  var ymapsPromise = null;
  function loadYandexMaps() {
    if (window.AsgardYandexMaps && typeof AsgardYandexMaps.load === 'function') {
      return AsgardYandexMaps.load();
    }
    if (window.ymaps) return Promise.resolve(window.ymaps);
    if (ymapsPromise) return ymapsPromise;
    ymapsPromise = getMapsKey().then(function (key) {
      if (!key) throw new Error('Ключ Яндекс.Карт не настроен');
      return new Promise(function (resolve, reject) {
        var s = document.createElement('script');
        s.src = 'https://api-maps.yandex.ru/2.1/?apikey=' + encodeURIComponent(key) + '&lang=ru_RU&load=package.full';
        s.async = true;
        s.onerror = function () {
          ymapsPromise = null;
          reject(new Error('Не удалось загрузить Яндекс.Карты'));
        };
        s.onload = function () {
          if (!window.ymaps) {
            ymapsPromise = null;
            reject(new Error('Яндекс.Карты недоступны'));
            return;
          }
          window.ymaps.ready(function () { resolve(window.ymaps); });
        };
        document.head.appendChild(s);
      });
    }).catch(function (e) {
      ymapsPromise = null;
      throw e;
    });
    return ymapsPromise;
  }

  function tone(status) {
    if (status === 'accepted') return 'ok';
    if (status === 'needs_review' || status === 'alco_required') return 'warn';
    return 'err';
  }

  function geoLabel(verdict) {
    const map = {
      inside: 'внутри зоны',
      outside: 'вне зоны',
      unknown: 'зона не проверена',
      no_fix: 'нет координат',
      no_geofence: 'геозона не задана',
    };
    return map[verdict] || verdict || 'нет вердикта';
  }

  function faceLabel(verdict) {
    const map = {
      MATCH: 'совпало',
      NO_MATCH: 'не совпало',
      AMBIGUOUS: 'неоднозначно',
      NO_FACE: 'лица нет',
      LOW_QUALITY: 'слабое фото',
    };
    return map[verdict] || verdict || 'нет';
  }

  function alcoLabel(result, required) {
    if (!result) return required ? 'результат не получен' : 'не назначался';
    const map = { drunk: 'нетрезв', sober: 'трезв', pass: 'трезв', fail: 'нетрезв' };
    return map[result] || result;
  }

  function ask(title, fieldsHtml) {
    return new Promise(function (resolve) {
      const wrap = document.createElement('div');
      wrap.className = 'aa-modal';
      wrap.innerHTML = '<div class="aa-dialog"><h2>' + esc(title) + '</h2>'
        + fieldsHtml
        + '<div class="aa-actions"><button type="button" class="aa-btn p" data-ok>Сохранить</button>'
        + '<button type="button" class="aa-btn" data-cancel>Отмена</button></div></div>';
      document.body.appendChild(wrap);
      wrap.querySelector('[data-cancel]').onclick = function () { wrap.remove(); resolve(null); };
      wrap.querySelector('[data-ok]').onclick = function () {
        const data = {};
        wrap.querySelectorAll('[name]').forEach(function (el) { data[el.name] = el.value; });
        wrap.remove();
        resolve(data);
      };
    });
  }

  function reasonField(label) {
    return '<label class="aa-field">' + esc(label)
      + '<textarea name="reason" rows="3" required></textarea></label>';
  }

  async function renderSummary(root) {
    const box = root.querySelector('#aa_summary');
    try {
      const data = await api(withWork('/today'));
      const s = data.summary || {};
      const items = [
        ['Отметок', s.total],
        ['Принято', s.accepted],
        ['На проверке', s.needs_review],
        ['Не в бригаде', s.not_in_crew],
        ['Лицо', s.face_errors],
        ['Алко ждёт', s.alco_pending],
        ['Нетрезв', s.alco_positive],
        ['Планшет', s.from_tablet],
        ['Телефон', s.from_phone],
      ];
      box.innerHTML = items.map(function (it) {
        return '<div><b>' + esc(it[1] == null ? '0' : it[1]) + '</b><span>' + esc(it[0]) + '</span></div>';
      }).join('');
    } catch (e) {
      box.innerHTML = '<div class="aa-empty">Сводка дня недоступна: ' + esc(e.message) + '</div>';
    }
  }

  const frameUrls = [];

  function dropFrames() {
    frameUrls.forEach(function (url) {
      try { URL.revokeObjectURL(url); } catch (_) { /* ignore */ }
    });
    frameUrls.length = 0;
  }

  function shotPair(m) {
    const card = m.photo_url
      ? '<img class="aa-photo" src="' + esc(m.photo_url) + '" alt="Фото карточки">'
      : '<div class="aa-photo" title="В карточке нет фото"></div>';
    const frame = m.has_frame
      ? '<img class="aa-photo aa-frame" data-frame="' + esc(m.id) + '" alt="Кадр отметки">'
      : '<div class="aa-photo aa-frame is-empty" title="Кадр отметки не сохранён"></div>';
    return '<div class="aa-shots">'
      + '<div class="aa-shot">' + card + '<span>эталон</span></div>'
      + '<div class="aa-shot">' + frame + '<span>кадр</span></div>'
      + '</div>';
  }

  async function hydrateFrames(root) {
    const imgs = root.querySelectorAll('img[data-frame]');
    const token = localStorage.getItem('asgard_token');
    for (let i = 0; i < imgs.length; i += 1) {
      const img = imgs[i];
      const id = img.getAttribute('data-frame');
      try {
        const res = await fetch(API + '/marks/' + id + '/frame', {
          headers: token ? { Authorization: 'Bearer ' + token } : {},
        });
        if (!res.ok) {
          img.classList.add('is-empty');
          img.removeAttribute('data-frame');
          continue;
        }
        const url = URL.createObjectURL(await res.blob());
        frameUrls.push(url);
        img.src = url;
        img.onclick = function () { window.open(url, '_blank', 'noopener'); };
      } catch (_) {
        img.classList.add('is-empty');
      }
    }
  }

  function markCard(m) {
    const src = m.source === 'tablet' ? 'планшет' : (m.source === 'phone' ? 'телефон' : (m.source || '—'));
    const gps = (m.geo_lat != null && m.geo_lng != null)
      ? (Number(m.geo_lat).toFixed(5) + ', ' + Number(m.geo_lng).toFixed(5)
        + (m.geo_accuracy != null ? ' ±' + Math.round(m.geo_accuracy) + ' м' : '')
        + (m.geo_verdict ? ' · ' + geoLabel(m.geo_verdict) : ''))
      : 'нет координат';
    const photo = shotPair(m);
    const when = scopedWork
      ? esc(fmtTime(m.captured_at))
      : (esc(m.work_title) + ' · ' + esc(fmtTime(m.captured_at)));
    const actions = [];
    actions.push('<button class="aa-btn" data-a="retry" data-id="' + m.id + '">Повторить выход</button>');
    if (m.status === 'error_not_in_crew') {
      actions.push('<button class="aa-btn" data-a="bind" data-id="' + m.id + '">Привязать к работе</button>');
    }
    if (m.status === 'needs_review') {
      actions.push('<button class="aa-btn p" data-a="approve" data-id="' + m.id + '">Подтвердить</button>');
    }
    actions.push('<button class="aa-btn d" data-a="reject" data-id="' + m.id + '">Отклонить</button>');
    actions.push('<button class="aa-btn" data-a="false" data-id="' + m.id + '">Ложная</button>');
    actions.push('<button class="aa-btn" data-a="enroll" data-emp="' + m.employee_id + '">Переснять эталон</button>');
    if (m.block_id) {
      actions.push('<button class="aa-btn d" data-a="lift" data-block="' + m.block_id + '">Снять блок</button>');
    }
    return '<article class="aa-card">'
      + '<div class="aa-card-top"><div class="aa-person">' + photo
      + '<div><b>' + esc(m.fio) + '</b>'
      + '<div class="aa-meta">' + when + '</div></div></div>'
      + '<span class="aa-st ' + tone(m.status) + '">' + esc(STATUS_LABEL[m.status] || m.status) + '</span></div>'
      + '<div class="aa-meta">Источник: ' + esc(src)
      + ' · устройство: ' + esc(m.device_name || (m.device_id ? ('#' + m.device_id) : 'не указано'))
      + '<br>GPS: ' + esc(gps)
      + '<br>Лицо: ' + esc(faceLabel(m.face_verdict)) + (m.face_score != null ? ' · ' + Number(m.face_score).toFixed(3) : '')
      + '<br>Алко: ' + esc(alcoLabel(m.alco_result, m.alco_required))
      + (m.photo_url ? '' : '<br>В карточке нет фото')
      + (m.has_consent === false ? '<br>Нет согласия на биометрию' : '')
      + (m.device_clock_skew_s != null && Math.abs(m.device_clock_skew_s) > 300
        ? '<br>Расхождение часов: ' + esc(m.device_clock_skew_s) + ' с' : '')
      + (m.comment ? '<br>' + esc(m.comment) : '')
      + '</div><div class="aa-actions">' + actions.join('') + '</div></article>';
  }

  async function renderQueue(root, state) {
    const body = root.querySelector('#aa_body');
    body.innerHTML = '<div class="aa-empty">Загрузка…</div>';
    try {
      const data = await api(withWork('/queue?filter=' + encodeURIComponent(state.filter)));
      const marks = data.marks || [];
      let shiftHtml = '';
      if (state.filter === 'problems' || state.filter === 'open_shifts') {
        const shifts = await api(withWork('/shifts'));
        const open = shifts.shifts || [];
        shiftHtml = open.map(function (s) {
          return '<article class="aa-card"><div class="aa-card-top"><div><b>Смена не закрыта</b>'
            + '<div class="aa-meta">' + esc(s.work_title || s.work_id)
            + ' · мастер: ' + esc(s.master_fio || 'не указан')
            + '<br>Открыта: ' + esc(fmtTime(s.started_at))
            + ' · длится ' + esc(fmtRemaining(s.open_seconds))
            + '</div></div><span class="aa-st warn">незакрытая смена</span></div></article>';
        }).join('');
      }
      body.innerHTML = (shiftHtml || marks.length)
        ? shiftHtml + marks.map(markCard).join('')
        : '<div class="aa-empty">В этой очереди записей нет</div>';
      await hydrateFrames(body);
    } catch (e) {
      body.innerHTML = '<div class="aa-empty">Ошибка: ' + esc(e.message) + '</div>';
      return;
    }
    body.onclick = async function (ev) {
      const b = ev.target.closest('[data-a]');
      if (!b) return;
      const act = b.getAttribute('data-a');
      const id = b.getAttribute('data-id');
      try {
        if (act === 'retry') {
          await api('/marks/' + id + '/retry', 'POST', {});
        } else if (act === 'bind') {
          let workId = scopedWork;
          if (!workId) {
            const works = await api('/works');
            const opts = (works.works || []).map(function (w) {
              return '<option value="' + w.id + '">' + esc(w.id + ' · ' + w.work_title) + '</option>';
            }).join('');
            const ans = await ask('Привязать к работе',
              '<label class="aa-field">Работа<select name="work_id">' + opts + '</select></label>');
            if (!ans) return;
            workId = Number(ans.work_id);
          }
          await api('/marks/' + id + '/bind', 'POST', { work_id: Number(workId) });
        } else if (act === 'approve' || act === 'reject' || act === 'false') {
          const ans = await ask(
            act === 'approve' ? 'Подтвердить отметку' : (act === 'reject' ? 'Отклонить отметку' : 'Пометить ложной'),
            reasonField('Причина')
          );
          if (!ans || !String(ans.reason || '').trim()) return;
          const path = act === 'false' ? '/false' : ('/' + act);
          await api('/marks/' + id + path, 'POST', { reason: ans.reason.trim() });
        } else if (act === 'enroll') {
          await api('/faces/enroll', 'POST', { employee_id: Number(b.getAttribute('data-emp')) });
        } else if (act === 'lift') {
          const ans = await ask('Снять блокировку', reasonField('Причина снятия'));
          if (!ans || !String(ans.reason || '').trim()) return;
          await api('/blocks/' + b.getAttribute('data-block') + '/lift', 'POST', { reason: ans.reason.trim() });
        }
        await renderQueue(root, state);
        await renderSummary(root);
      } catch (e) {
        alert(e.message);
      }
    };
  }

  async function renderTablets(root) {
    const body = root.querySelector('#aa_body');
    body.innerHTML = '<div class="aa-empty">Загрузка…</div>';
    let devices = [];
    let works = [];
    try {
      const d = await api(withWork('/devices'), 'GET', null, DEV_API);
      devices = (d.devices || []).slice().sort(function (a, b) {
        return (a.revoked_at ? 1 : 0) - (b.revoked_at ? 1 : 0);
      });
      if (!scopedWork) {
        const w = await api('/works');
        works = w.works || [];
      }
    } catch (e) {
      body.innerHTML = '<div class="aa-empty">Ошибка: ' + esc(e.message) + '</div>';
      return;
    }
    const opts = works.map(function (w) {
      return '<option value="' + w.id + '">' + esc(w.id + ' · ' + w.work_title) + '</option>';
    }).join('');
    const workField = scopedWork
      ? '<input type="hidden" id="aa_dev_work" value="' + esc(scopedWork) + '">'
      : '<label class="aa-field">Объект<select id="aa_dev_work">' + opts + '</select></label>';
    body.innerHTML = '<div class="aa-card"><div class="aa-filters">'
      + workField
      + '<label class="aa-field">Имя планшета<input id="aa_dev_name" value="Планшет мастера"></label>'
      + '<button class="aa-btn p" id="aa_dev_create">Создать планшет</button></div>'
      + '<div class="aa-meta">Код из шести цифр показывается один раз. На планшете откройте /tablet/ и введите его. Логин и пароль не нужны.</div></div>'
      + (devices.length ? devices.map(function (d) {
          return '<article class="aa-card"><div class="aa-card-top"><div><b>' + esc(d.name) + '</b>'
            + '<div class="aa-meta">' + esc(d.work_title || d.work_id)
            + '<br>Модель: ' + esc(d.model_id || 'ещё не выходил на связь')
            + ' · версия: ' + esc(d.app_version || 'ещё не выходил на связь')
            + '<br>Синхронизация: ' + esc(fmtTime(d.last_sync_at))
            + (d.revoke_reason ? '<br>Причина отзыва: ' + esc(d.revoke_reason) : '')
            + '</div></div>'
            + (d.revoked_at ? '<span class="aa-st err">отозван</span>' : '<span class="aa-st ok">действует</span>')
            + '</div>'
            + (d.revoked_at ? '' : '<div class="aa-actions"><button class="aa-btn" data-reissue="' + d.id + '">Новый код</button><button class="aa-btn d" data-rev="' + d.id + '">Отозвать</button></div>')
            + '</article>';
        }).join('') : '<div class="aa-empty">Планшетов ещё нет</div>');

    function showDeviceCode(token) {
      const wrap = document.createElement('div');
      wrap.className = 'aa-modal';
      wrap.innerHTML = '<div class="aa-dialog"><h2>Код планшета</h2>'
        + '<p>Запишите код сейчас. Повторно сервер его не покажет.</p>'
        + '<div class="aa-token" id="aa_token_val">' + esc(token) + '</div>'
        + '<p class="aa-meta">На планшете откройте https://asgard-crm.ru/tablet/ и введите эти шесть цифр.</p>'
        + '<div class="aa-actions"><button class="aa-btn p" data-close>Закрыть</button></div></div>';
      document.body.appendChild(wrap);
      wrap.querySelector('[data-close]').onclick = function () { wrap.remove(); renderTablets(root); };
    }

    body.querySelector('#aa_dev_create').onclick = async function () {
      try {
        const created = await api('/devices', 'POST', {
          work_id: Number(body.querySelector('#aa_dev_work').value),
          name: body.querySelector('#aa_dev_name').value,
        }, DEV_API);
        showDeviceCode(created.token);
      } catch (e) { alert(e.message); }
    };
    body.onclick = async function (ev) {
      const again = ev.target.closest('[data-reissue]');
      if (again) {
        try {
          const issued = await api('/devices/' + again.getAttribute('data-reissue') + '/reissue', 'POST', {}, DEV_API);
          showDeviceCode(issued.token);
        } catch (e) { alert(e.message); }
        return;
      }
      const b = ev.target.closest('[data-rev]');
      if (!b) return;
      const ans = await ask('Отозвать планшет', reasonField('Причина отзыва'));
      if (!ans || !String(ans.reason || '').trim()) return;
      try {
        await api('/devices/' + b.getAttribute('data-rev') + '/revoke', 'POST', { reason: ans.reason.trim() }, DEV_API);
        await renderTablets(root);
      } catch (e) { alert(e.message); }
    };
  }

  async function renderGeo(root, state) {
    const body = root.querySelector('#aa_body');
    dropMaps();
    if (scopedWork) state.geoWork = scopedWork;
    let opts = '';
    if (!scopedWork) {
      const works = await api('/works');
      const list = works.works || [];
      if (!state.geoWork && list.length) state.geoWork = list[0].id;
      opts = list.map(function (w) {
        return '<option value="' + w.id + '"' + (Number(w.id) === Number(state.geoWork) ? ' selected' : '') + '>'
          + esc(w.id + ' · ' + w.work_title) + '</option>';
      }).join('');
    }
    const geoWorkField = scopedWork
      ? '<input type="hidden" id="aa_geo_work" value="' + esc(scopedWork) + '">'
      : '<label class="aa-field">Объект<select id="aa_geo_work">' + opts + '</select></label>';
    body.innerHTML = '<div class="aa-filters">'
      + geoWorkField
      + '<label class="aa-field">Радиус, м<input id="aa_geo_r" type="number" min="1" max="1000" value="500"></label>'
      + '<button class="aa-btn p" id="aa_geo_save">Сохранить геозону</button></div>'
      + '<div class="aa-meta" id="aa_geo_hint">Клик по карте ставит центр. Радиус до 1000 м, по умолчанию 500 м.</div>'
      + '<div id="aa_geo_map" class="aa-map"></div>';

    const hint = body.querySelector('#aa_geo_hint');
    const mapEl = body.querySelector('#aa_geo_map');
    let center = null;
    let circle = null;
    let map = null;
    let placemark = null;
    let loadToken = 0;
    function setHint(text) { if (hint) hint.textContent = text; }

    function draw(lat, lng, radius, focus) {
      center = { lat: lat, lng: lng };
      if (!map) return;
      if (circle) { map.geoObjects.remove(circle); circle = null; }
      if (placemark) { map.geoObjects.remove(placemark); placemark = null; }
      circle = new window.ymaps.Circle(
        [[lat, lng], radius],
        {},
        { strokeColor: '#5b8def', strokeOpacity: 0.7, strokeWidth: 2, fillColor: '#5b8def', fillOpacity: 0.18 }
      );
      placemark = new window.ymaps.Placemark([lat, lng], {}, {
        preset: 'islands#blueDotIcon',
      });
      map.geoObjects.add(circle);
      map.geoObjects.add(placemark);
      if (focus) {
        try {
          map.setBounds(circle.geometry.getBounds(), { checkZoomRange: true, zoomMargin: 28, duration: 200 });
        } catch (_) {
          map.setCenter([lat, lng], Math.max(map.getZoom(), 14), { duration: 200 });
        }
      }
    }

    function applySaved(g) {
      body.querySelector('#aa_geo_r').value = g.radius_m;
      draw(Number(g.lat), Number(g.lng), Number(g.radius_m), true);
      setHint('Сохранено: ' + Number(g.lat).toFixed(6) + ', ' + Number(g.lng).toFixed(6)
        + ', радиус ' + g.radius_m + ' м' + (g.site_address ? ' · ' + g.site_address : ''));
    }

    async function load() {
      const token = ++loadToken;
      const workId = Number(body.querySelector('#aa_geo_work').value);
      state.geoWork = workId;
      const data = await api('/geofences?work_id=' + workId, 'GET', null, DEV_API);
      if (token !== loadToken) return;
      const all = data.geofences || [];
      const g = all[0];
      const work = data.work || all[0] || {};
      if (g && isRealPoint(g.lat, g.lng)) {
        applySaved(g);
        return;
      }
      // Геозоны ещё нет (или записана нулевая точка 0,0 — океан): показываем
      // координаты объекта из sites, чтобы РП видел реальное место, а не воду.
      const siteLat = work.site_lat != null ? Number(work.site_lat) : null;
      const siteLng = work.site_lng != null ? Number(work.site_lng) : null;
      body.querySelector('#aa_geo_r').value = g ? g.radius_m : 500;
      if (siteLat !== null && siteLng !== null && isRealPoint(siteLat, siteLng)) {
        draw(siteLat, siteLng, Number(body.querySelector('#aa_geo_r').value) || 500, true);
        setHint('Геозона ещё не задана. На карте — объект из CRM: проверьте точку и сохраните.');
      } else {
        setHint('Геозона ещё не задана, координат объекта в CRM нет. Найдите место и кликните по карте.');
      }
    }

    async function initMap() {
      try {
        const Y = await loadYandexMaps();
        if (!mapEl || !document.body.contains(mapEl)) return;
        map = new Y.Map(mapEl, {
          center: [58.6, 49.66],
          zoom: 12,
          controls: ['zoomControl'],
        });
        if (map.options && typeof map.options.set === 'function') {
          map.options.set('yandexMapDisablePoiInteractivity', true);
        }
        maps.push({
          destroy: function () { try { map.destroy(); } catch (_) {} },
        });
        map.events.add('click', function (e) {
          const coords = e.get('coords');
          const lat = Number(coords[0]);
          const lng = Number(coords[1]);
          if (!isRealPoint(lat, lng)) return;
          const r = Number(body.querySelector('#aa_geo_r').value) || 500;
          draw(lat, lng, Math.min(1000, Math.max(1, r)), false);
        });
        mapEl.classList.add('aa-map-yandex');
        const fitGeo = function () {
          try { map.container.fitToViewport(); } catch (_) { /* ignore */ }
        };
        setTimeout(fitGeo, 50);
        setTimeout(fitGeo, 300);
        if (typeof ResizeObserver === 'function') {
          const ro = new ResizeObserver(fitGeo);
          ro.observe(mapEl);
        }
        await load();
      } catch (e) {
        if (mapEl) {
          mapEl.classList.add('aa-map-failed');
          mapEl.innerHTML = '<div class="aa-map-error">' + esc(e.message || 'Карта недоступна') + '</div>';
        }
        setHint('Карта недоступна. ' + (e.message || ''));
      }
    }

    body.querySelector('#aa_geo_r').onchange = function () {
      const r = Math.min(1000, Math.max(1, Number(this.value) || 500));
      this.value = r;
      if (!center || !map) return;
      draw(center.lat, center.lng, r, false);
    };
    const geoWorkEl = body.querySelector('#aa_geo_work');
    if (geoWorkEl && geoWorkEl.tagName === 'SELECT') {
      geoWorkEl.onchange = function () { load().catch(function (e) { alert(e.message); }); };
    }
    body.querySelector('#aa_geo_save').onclick = async function () {
      if (!center) { alert('Сначала поставьте центр на карте'); return; }
      const radius = Number(body.querySelector('#aa_geo_r').value);
      if (!isRealPoint(center.lat, center.lng)) {
        alert('Центр геозоны не может быть в точке 0, 0. Кликните по карте в нужном месте.');
        return;
      }
      try {
        await api('/geofences/' + state.geoWork, 'PUT', {
          lat: center.lat, lng: center.lng, radius_m: radius,
        }, DEV_API);
        await load();
      } catch (e) { alert(e.message); }
    };
    await initMap();
  }

  async function renderHistory(root, state) {
    const body = root.querySelector('#aa_body');
    dropMaps();
    const devices = await api(withWork('/devices'), 'GET', null, DEV_API);
    const works = scopedWork ? { works: [] } : await api('/works');
    const f = state.hist || (state.hist = {});
    const histWorkField = scopedWork
      ? '<input type="hidden" id="h_work" value="' + esc(scopedWork) + '">'
      : '<label class="aa-field">Объект<select id="h_work"><option value="">Все</option>'
        + (works.works || []).map(function (w) { return '<option value="' + w.id + '">' + esc(w.work_title) + '</option>'; }).join('')
        + '</select></label>';
    body.innerHTML = '<div class="aa-filters">'
      + histWorkField
      + '<label class="aa-field">Сотрудник<input id="h_emp" value="' + esc(f.employee_id || '') + '" placeholder="ФИО или id"></label>'
      + '<label class="aa-field">С<input id="h_from" type="date" value="' + esc(f.from || '') + '"></label>'
      + '<label class="aa-field">По<input id="h_to" type="date" value="' + esc(f.to || '') + '"></label>'
      + '<label class="aa-field">Статус<select id="h_status"><option value="">Все</option>'
      + Object.keys(STATUS_LABEL).map(function (k) { return '<option value="' + k + '">' + esc(STATUS_LABEL[k]) + '</option>'; }).join('')
      + '</select></label>'
      + '<label class="aa-field">Источник<select id="h_source"><option value="">Все</option><option value="tablet">Планшет</option><option value="phone">Телефон</option></select></label>'
      + '<label class="aa-field">Устройство<select id="h_dev"><option value="">Все</option>'
      + (devices.devices || []).map(function (d) { return '<option value="' + d.id + '">' + esc(d.name) + '</option>'; }).join('')
      + '</select></label>'
      + '<button class="aa-btn p" id="h_go">Показать</button>'
      + '<button class="aa-btn" id="h_csv">Экспорт</button></div>'
      + '<div id="aa_hist_map" class="aa-map"></div><div id="aa_hist_list"></div>';

    async function load() {
      const q = new URLSearchParams();
      const work = body.querySelector('#h_work').value;
      const emp = body.querySelector('#h_emp').value;
      const from = body.querySelector('#h_from').value;
      const to = body.querySelector('#h_to').value;
      const status = body.querySelector('#h_status').value;
      const source = body.querySelector('#h_source').value;
      const dev = body.querySelector('#h_dev').value;
      if (work) q.set('work_id', work);
      if (emp) q.set('employee_id', emp);
      if (from) q.set('from', from);
      if (to) q.set('to', to);
      if (status) q.set('status', status);
      if (source) q.set('source', source);
      if (dev) q.set('device_id', dev);
      const data = await api('/history?' + q.toString());
      state.histRows = data.marks || [];
      const histEl = body.querySelector('#aa_hist_map');
      const pts = (data.map_points || []).filter(function (p) { return isRealPoint(p.lat, p.lng); });
      try {
        const Y = await loadYandexMaps();
        if (histEl && document.body.contains(histEl)) {
          const map = new Y.Map(histEl, {
            center: pts.length ? [Number(pts[0].lat), Number(pts[0].lng)] : [58.6, 49.66],
            zoom: pts.length ? 14 : 11,
            controls: ['zoomControl'],
          });
          maps.push({ destroy: function () { try { map.destroy(); } catch (_) {} } });
          const fitHist = function () {
            try { map.container.fitToViewport(); } catch (_) { /* ignore */ }
          };
          setTimeout(fitHist, 50);
          setTimeout(fitHist, 300);
          if (typeof ResizeObserver === 'function') {
            const ro = new ResizeObserver(fitHist);
            ro.observe(histEl);
          }
          pts.forEach(function (p) {
            const pm = new Y.Placemark([Number(p.lat), Number(p.lng)], {
              balloonContent: esc(p.fio) + ' · ' + esc(STATUS_LABEL[p.status] || p.status),
            });
            map.geoObjects.add(pm);
          });
        }
      } catch (e) {
        if (histEl) {
          histEl.classList.add('aa-map-failed');
          histEl.innerHTML = '<div class="aa-map-error">' + esc(e.message || 'Карта недоступна') + '</div>';
        }
      }
      body.querySelector('#aa_hist_list').innerHTML = state.histRows.length
        ? state.histRows.map(function (m) {
            const src = m.source === 'tablet' ? 'планшет' : (m.source === 'phone' ? 'телефон' : (m.source || '—'));
            return '<article class="aa-card"><div class="aa-card-top"><div class="aa-person">' + shotPair(m)
              + '<div><b>' + esc(m.fio) + '</b>'
              + '<div class="aa-meta">' + (scopedWork ? '' : (esc(m.work_title) + ' · ')) + esc(fmtTime(m.captured_at))
              + '<br>Источник: ' + esc(src) + ' · устройство: ' + esc(m.device_name || 'не указано')
              + '<br>GPS: ' + esc(geoLabel(m.geo_verdict)) + '</div></div></div>'
              + '<span class="aa-st ' + tone(m.status) + '">' + esc(STATUS_LABEL[m.status] || m.status) + '</span></div></article>';
          }).join('')
        : '<div class="aa-empty">За выбранный период отметок нет</div>';
      await hydrateFrames(body);
    }

    body.querySelector('#h_go').onclick = function () { dropMaps(); dropFrames(); load().catch(function (e) { alert(e.message); }); };
    body.querySelector('#h_csv').onclick = function () {
      const rows = state.histRows || [];
      const head = ['id', 'время', 'сотрудник', 'объект', 'источник', 'устройство', 'статус', 'gps'];
      const lines = [head.join(';')].concat(rows.map(function (m) {
        return [m.id, m.captured_at, m.fio, m.work_title, m.source, m.device_name || '', m.status, m.geo_verdict || '']
          .map(function (v) { return '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"'; }).join(';');
      }));
      const blob = new Blob(['\ufeff' + lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'attendance-history.csv';
      a.click();
    };
    await load();
  }

  async function renderCrew(root) {
    const body = root.querySelector('#aa_body');
    body.innerHTML = '<div class="aa-empty">Загрузка…</div>';
    try {
      const works = scopedWork ? { works: [] } : await api('/works');
      const selected = scopedWork ? String(scopedWork) : (window.__aaCrewWork || '');
      const data = await api('/faces' + (selected ? ('?work_id=' + encodeURIComponent(selected)) : ''));
      const status = window.__aaCrewStatus || '';
      const rows = (data.employees || []).filter(function (e) { return !status || e.face_status === status; });
      const opts = '<option value="">Все объекты</option>' + (works.works || []).map(function (w) {
        return '<option value="' + w.id + '"' + (String(w.id) === String(selected) ? ' selected' : '') + '>' + esc(w.id + ' · ' + w.work_title) + '</option>';
      }).join('');
      const statusOpts = '<option value="">Все статусы</option>' + Object.keys(FACE_STATUS).map(function (k) {
        return '<option value="' + k + '"' + (k === status ? ' selected' : '') + '>' + esc(FACE_STATUS[k].label) + '</option>';
      }).join('');
      const crewWorkField = scopedWork
        ? ''
        : '<label class="aa-field">Объект<select id="aa_crew_work">' + opts + '</select></label>';
      body.innerHTML = '<div class="aa-filters">' + crewWorkField
        + '<label class="aa-field">Статус<select id="aa_crew_status">' + statusOpts + '</select></label></div>'
        + (rows.length ? rows.map(function (e) {
        const st = FACE_STATUS[e.face_status] || { label: e.face_status, tone: 'warn' };
        return '<article class="aa-card"><div class="aa-card-top"><div><b>' + esc(e.fio) + '</b>'
          + '<div class="aa-meta">' + esc(e.position || '') + ' · фото карточки: ' + (e.has_photo ? 'есть' : 'нет')
          + ' · согласие: ' + (e.consent ? 'есть' : 'нет') + '</div></div>'
          + '<span class="aa-st ' + st.tone + '">' + esc(st.label) + '</span></div>'
          + '<div class="aa-actions"><button class="aa-btn" data-enroll="' + e.employee_id + '">Переснять эталон</button></div></article>';
      }).join('') : '<div class="aa-empty">Сотрудников нет</div>');
      const sel = body.querySelector('#aa_crew_work');
      if (sel) sel.onchange = function () { window.__aaCrewWork = sel.value; renderCrew(root); };
      const stSel = body.querySelector('#aa_crew_status');
      if (stSel) stSel.onchange = function () { window.__aaCrewStatus = stSel.value; renderCrew(root); };
    } catch (e) {
      body.innerHTML = '<div class="aa-empty">Ошибка: ' + esc(e.message) + '</div>';
      return;
    }
    body.onclick = async function (ev) {
      const b = ev.target.closest('[data-enroll]');
      if (!b) return;
      try {
        await api('/faces/enroll', 'POST', { employee_id: Number(b.getAttribute('data-enroll')) });
        await renderCrew(root);
      } catch (e) { alert(e.message); }
    };
  }

  async function renderBlocks(root) {
    const body = root.querySelector('#aa_body');
    const data = await api(withWork('/blocks'));
    const rows = data.blocks || [];
    body.innerHTML = rows.length ? rows.map(function (b) {
      return '<article class="aa-card"><div class="aa-card-top"><div><b>' + esc(b.fio) + '</b>'
        + '<div class="aa-meta">' + esc(b.work_title || '') + ' · ещё ' + esc(fmtRemaining(b.remaining_s))
        + '<br>' + esc(b.reason || '') + '</div></div>'
        + '<button class="aa-btn d" data-lift="' + b.id + '">Снять блок</button></div></article>';
    }).join('') : '<div class="aa-empty">Действующих блокировок нет</div>';
    body.onclick = async function (ev) {
      const btn = ev.target.closest('[data-lift]');
      if (!btn) return;
      const ans = await ask('Снять блокировку', reasonField('Причина снятия'));
      if (!ans || !String(ans.reason || '').trim()) return;
      try {
        await api('/blocks/' + btn.getAttribute('data-lift') + '/lift', 'POST', { reason: ans.reason.trim() });
        await renderBlocks(root);
      } catch (e) { alert(e.message); }
    };
  }

  async function renderAudit(root) {
    const body = root.querySelector('#aa_body');
    const data = await api(withWork('/audit'));
    const rows = data.entries || [];
    body.innerHTML = rows.length ? rows.map(function (a) {
      return '<article class="aa-card"><div class="aa-card-top"><div><b>' + esc(a.action) + '</b>'
        + '<div class="aa-meta">' + esc(fmtTime(a.at))
        + ' · ' + esc(a.actor_fio || a.actor_role || 'система')
        + (a.work_id ? ' · объект ' + esc(a.work_id) : '')
        + (a.reason ? '<br>' + esc(a.reason) : '')
        + '</div></div></div></article>';
    }).join('') : '<div class="aa-empty">Записей аудита нет</div>';
  }

  async function renderShell(container, state) {
    if (!container) return;
    const embedded = !!scopedWork;
    container.innerHTML = '<style>' + CSS + '</style>'
      + '<div class="aa-root' + (embedded ? ' aa-embed' : '') + '">'
      + '<div class="aa-head"><div>'
      + (embedded ? '' : '<h1>Выход на смену</h1>')
      + '<div class="aa-sub">' + esc(embedded
        ? (scopedTitle + ' · планшет, геозона и допуск только этой работы')
        : (scopedTitle || 'Очередь, планшеты, геозона, история и допуск')) + '</div>'
      + '</div></div>'
      + '<div id="aa_summary" class="aa-sum"></div>'
      + '<div class="aa-tabs" id="aa_tabs"></div>'
      + '<div id="aa_filters" class="aa-filters"></div>'
      + '<div id="aa_body"></div>'
      + '</div>';
    const root = container.querySelector('.aa-root');
    root.querySelector('#aa_tabs').innerHTML = TABS.map(function (t) {
      return '<button class="aa-tab' + (state.tab === t.id ? ' on' : '') + '" data-tab="' + t.id + '">' + t.label + '</button>';
    }).join('');
    root.querySelector('#aa_filters').innerHTML = state.tab === 'queue'
      ? FILTERS.map(function (f) {
        return '<button class="aa-f' + (state.filter === f.id ? ' on' : '') + '" data-filter="' + f.id + '">' + f.label + '</button>';
      }).join('')
      : '';
    root.querySelector('#aa_tabs').onclick = function (ev) {
      const b = ev.target.closest('[data-tab]');
      if (!b) return;
      state.tab = b.getAttribute('data-tab');
      renderShell(mountRoot, state);
    };
    root.querySelector('#aa_filters').onclick = function (ev) {
      const b = ev.target.closest('[data-filter]');
      if (!b) return;
      state.filter = b.getAttribute('data-filter');
      renderShell(mountRoot, state);
    };
    await renderSummary(root);
    dropMaps();
    dropFrames();
    try {
      if (state.tab === 'queue') await renderQueue(root, state);
      else if (state.tab === 'tablets') await renderTablets(root);
      else if (state.tab === 'geo') await renderGeo(root, state);
      else if (state.tab === 'history') await renderHistory(root, state);
      else if (state.tab === 'crew') await renderCrew(root);
      else if (state.tab === 'blocks') await renderBlocks(root);
      else await renderAudit(root);
    } catch (e) {
      root.querySelector('#aa_body').innerHTML = '<div class="aa-empty">Ошибка: ' + esc(e.message) + '</div>';
    }
  }

  function mount(container, options) {
    mountRoot = container;
    scopedWork = options && options.workId ? Number(options.workId) : null;
    scopedTitle = (options && options.workTitle) || '';
    const state = {
      tab: (options && options.tab) || 'queue',
      filter: (options && options.filter) || ((options && options.embedded) ? 'all' : 'problems'),
      geoWork: scopedWork || null,
    };
    return renderShell(container, state);
  }

  window.AsgardAttendanceAdmin = { mount: mount };
})();
