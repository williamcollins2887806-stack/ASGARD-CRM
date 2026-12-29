/**
 * Attendance 3.0 — вкладка РП в полевом модуле.
 *
 * ADR-7: ОТДЕЛЬНАЯ вкладка, не внутри «Разногласий». Основание: «Разногласия» —
 * это споры по табелю, которые РП уже умеет разбирать; отметки — это GPS,
 * биометрия и алкотест: другой набор данных и другой набор действий.
 *
 * Что РП МОЖЕТ (раздел 25 архитектуры):
 *   - подтвердить или отклонить GPS-исключение с причиной;
 *   - посмотреть историю по работе;
 *   - задать центр и радиус геозоны объекта (до 1000 м, по умолчанию 500 м).
 *
 * Чего РП НЕ МОЖЕТ (и кнопок для этого здесь нет намеренно):
 *   - подтвердить обязательный алкотест вместо мастера;
 *   - снять алкоблокировку;
 *   - подменить сотрудника в QR-тикете;
 *   - обойти несовпадение лица.
 */

/* eslint-disable no-undef */

(function () {
  'use strict';

  const API = '/api/pm/attendance';

  function hdr() {
    const token = localStorage.getItem('asgard_token');
    return {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
    };
  }

  async function api(path, method, body) {
    const res = await fetch(API + path, {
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

  function isRealPoint(lat, lng) {
    var a = Number(lat), b = Number(lng);
    if (!isFinite(a) || !isFinite(b)) return false;
    if (a < -90 || a > 90 || b < -180 || b > 180) return false;
    return !(a === 0 && b === 0);
  }

  var geoMap = null;
  function dropGeoMap() {
    if (!geoMap) return;
    try { geoMap.destroy(); } catch (_) { /* ignore */ }
    geoMap = null;
  }

  function geoLabel(code) {
    const map = {
      geo_outside: 'Вне зоны объекта',
      geo_low_accuracy: 'Неточный GPS',
      geo_no_coords: 'Нет координат',
      geo_mock: 'Подозрение на подмену GPS',
    };
    return map[code] || esc(code || '—');
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Очередь отметок
  // ───────────────────────────────────────────────────────────────────────────

  async function renderMarks(root, work) {
    root.innerHTML = '<div class="help">Загрузка очереди…</div>';

    let data;
    try {
      data = await api('/queue?work_id=' + work.id);
    } catch (e) {
      root.innerHTML = '<div class="help" style="color:var(--err-t)">Ошибка: ' + esc(e.message) + '</div>';
      return;
    }

    const marks = data.marks || [];

    root.innerHTML = `
      <style>
        .att-card { background:var(--bg2); border:1px solid var(--brd); border-radius:12px; padding:14px 16px; margin-bottom:10px; }
        .att-card.geo { border-color: rgba(245,158,11,.4); background: linear-gradient(135deg, rgba(245,158,11,.05), var(--bg2)); }
        .att-head { display:flex; gap:12px; align-items:flex-start; flex-wrap:wrap; margin-bottom:8px; }
        .att-emp { font-weight:700; color:var(--t1); font-size:14px; }
        .att-meta { font-size:11.5px; color:var(--t3); margin-top:3px; }
        .att-geo { display:inline-flex; gap:6px; align-items:center; padding:4px 10px; border-radius:99px;
                   background:rgba(245,158,11,.14); color:#b45309; font-size:12px; font-weight:600; }
        .att-coords { font-family:ui-monospace,monospace; font-size:11.5px; color:var(--t3); margin-top:6px; }
        .att-actions { display:flex; gap:8px; flex-wrap:wrap; margin-top:10px; }
        .att-btn { padding:8px 14px; border-radius:8px; font-size:13px; font-weight:600; cursor:pointer; border:none; font-family:inherit; }
        .att-btn.ok { background:#22c55e; color:#fff; }
        .att-btn.no { background:rgba(239,68,68,.15); color:#ef4444; border:1px solid rgba(239,68,68,.3); }
        .att-btn:disabled { opacity:.5; cursor:not-allowed; }
        .att-empty { padding:28px; text-align:center; color:var(--t3); }
        .att-legend { font-size:12.5px; color:var(--t2); background:rgba(91,141,239,.07);
                      border-left:3px solid #5b8def; padding:10px 14px; border-radius:0 8px 8px 0; margin-bottom:14px; }
      </style>

      <div class="att-legend">
        GPS-исключения по работе. Подтверждение вернёт отметку в табель;
        отклонение требует причины. Алкотест здесь подтвердить нельзя — это решает только мастер.
      </div>

      <div id="att_list"></div>
    `;

    const list = root.querySelector('#att_list');

    if (!marks.length) {
      list.innerHTML = '<div class="att-empty">Исключений нет — все отметки в порядке</div>';
      return;
    }

    list.innerHTML = marks.map(function (m) {
      const coords = m.geo_lat !== null && m.geo_lat !== undefined
        ? '<div class="att-coords">' + Number(m.geo_lat).toFixed(6) + ', ' + Number(m.geo_lng).toFixed(6)
          + (m.geo_accuracy !== null ? ' · точность &plusmn;' + Math.round(m.geo_accuracy) + ' м' : '')
          + (m.geo_distance_m !== null ? ' · до центра ' + Math.round(m.geo_distance_m) + ' м' : '')
          + '</div>'
        : '<div class="att-coords">координаты отсутствуют</div>';

      return '<div class="att-card geo" data-mark="' + m.id + '">'
        + '<div class="att-head"><div>'
        + '<div class="att-emp">' + esc(m.fio) + '</div>'
        + '<div class="att-meta">' + esc(m.work_title) + ' · ' + esc(fmtTime(m.captured_at))
        + ' · ' + (m.source === 'phone' ? 'телефон' : 'планшет') + '</div>'
        + '</div><span class="att-geo">' + geoLabel(m.error_code) + '</span></div>'
        + coords
        + '<div class="att-actions">'
        + '<button class="att-btn ok" data-act="approve" data-id="' + m.id + '">Подтвердить GPS</button>'
        + '<button class="att-btn no" data-act="reject" data-id="' + m.id + '">Отклонить</button>'
        + '</div></div>';
    }).join('');

    list.addEventListener('click', async function (ev) {
      const btn = ev.target.closest('[data-act]');
      if (!btn || btn.disabled) return;

      const id = btn.getAttribute('data-id');
      const act = btn.getAttribute('data-act');
      // Блокируем сразу: РП не должен применить решение дважды случайным тапом.
      btn.disabled = true;

      try {
        if (act === 'approve') {
          const comment = window.prompt('Комментарий (необязательно)', '');
          if (comment === null) { btn.disabled = false; return; }
          await api('/marks/' + id + '/approve', 'POST', { comment: comment || '' });
          btn.textContent = 'Подтверждено';
        } else {
          const reason = window.prompt('Причина отклонения (обязательно)');
          if (!reason || !reason.trim()) { btn.disabled = false; return; }
          await api('/marks/' + id + '/reject', 'POST', { reason: reason.trim() });
          btn.textContent = 'Отклонено';
        }
        setTimeout(function () { renderMarks(root, work); }, 600);
      } catch (e) {
        btn.disabled = false;
        window.alert(e.message || 'Не удалось применить решение');
      }
    });
  }

  // ───────────────────────────────────────────────────────────────────────────
  // История
  // ───────────────────────────────────────────────────────────────────────────

  async function renderHistory(root, work) {
    root.innerHTML = '<div class="help">Загрузка истории…</div>';

    let data;
    try {
      data = await api('/history?work_id=' + work.id + '&limit=100');
    } catch (e) {
      root.innerHTML = '<div class="help" style="color:var(--err-t)">Ошибка: ' + esc(e.message) + '</div>';
      return;
    }

    const marks = data.marks || [];

    function statusLabel(s) {
      const map = {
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
      return map[s] || s;
    }

    function tone(s) {
      if (s === 'accepted') return 'ok';
      if (s === 'rejected' || s === 'alco_positive' || s === 'error_face') return 'err';
      return 'warn';
    }

    root.innerHTML = '<style>'
      + '.att-hrow { display:grid; grid-template-columns:1.4fr 1fr .9fr .9fr .9fr; gap:10px;'
      + '  padding:10px 12px; border-bottom:1px solid var(--brd); font-size:12.5px; align-items:center; }'
      + '.att-hrow.head { font-weight:700; color:var(--t3); font-size:11px; text-transform:uppercase;'
      + '  letter-spacing:.04em; border-bottom:2px solid var(--brd); }'
      + '.att-hrow:hover:not(.head) { background:rgba(255,255,255,.03); }'
      + '.att-st { padding:3px 9px; border-radius:99px; font-size:11px; font-weight:700; display:inline-block; }'
      + '.att-st.ok { background:rgba(34,197,94,.14); color:#16a34a; }'
      + '.att-st.warn { background:rgba(245,158,11,.14); color:#b45309; }'
      + '.att-st.err { background:rgba(239,68,68,.14); color:#dc2626; }'
      + '</style>'
      + '<div class="att-hrow head"><div>Сотрудник</div><div>Время</div><div>Источник</div>'
      + '<div>Статус</div><div>Кто решил</div></div>'
      + (marks.length
        ? marks.map(function (m) {
          return '<div class="att-hrow">'
            + '<div>' + esc(m.fio) + '</div>'
            + '<div>' + esc(fmtTime(m.captured_at)) + '</div>'
            + '<div>' + (m.source === 'phone' ? 'телефон' : 'планшет') + '</div>'
            + '<div><span class="att-st ' + tone(m.status) + '">' + esc(statusLabel(m.status)) + '</span></div>'
            + '<div>' + esc(m.decided_by_fio || '—') + '</div>'
            + '</div>';
        }).join('')
        : '<div class="att-empty">История пуста</div>');
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Геозона
  // ───────────────────────────────────────────────────────────────────────────

  async function renderGeo(root, work) {
    root.innerHTML = '<div class="help">Загрузка геозоны…</div>';

    let data;
    try {
      data = await api('/geo/' + work.id);
    } catch (e) {
      root.innerHTML = '<div class="help" style="color:var(--err-t)">Ошибка: ' + esc(e.message) + '</div>';
      return;
    }

    const g = data.geofence;
    const suggested = data.suggested;
    // Если своей зоны нет, но у объекта есть координаты — подставляем их:
    // РП не должен искать точку вручную, когда CRM уже знает адрес.
    const lat = g ? Number(g.lat) : (suggested ? Number(suggested.lat) : null);
    const lng = g ? Number(g.lng) : (suggested ? Number(suggested.lng) : null);
    const radius = g ? g.radius_m : 500;

    dropGeoMap();
    root.innerHTML = '<style>'
      + '.geo-box { background:var(--bg2); border:1px solid var(--brd); border-radius:12px; padding:16px; max-width:720px; }'
      + '.geo-row { display:flex; gap:12px; margin-bottom:12px; flex-wrap:wrap; }'
      + '.geo-field { flex:1; min-width:150px; }'
      + '.geo-field label { display:block; font-size:11px; color:var(--t3); text-transform:uppercase;'
      + '  letter-spacing:.04em; margin-bottom:5px; font-weight:600; }'
      + '.geo-field input { width:100%; padding:9px 12px; border-radius:8px; border:1px solid var(--brd);'
      + '  background:var(--bg1); color:var(--t1); font-size:13px; font-family:inherit; box-sizing:border-box; }'
      + '.geo-slider { width:100%; margin:6px 0; }'
      + '.geo-hint { font-size:12px; color:var(--t3); margin-top:6px; }'
      + '.geo-map { height:280px; border-radius:12px; border:1px solid var(--brd);'
      + '  margin-bottom:14px; position:relative; overflow:hidden; background:var(--bg1); }'
      + '.geo-map-error { padding:16px; color:var(--err-t, #dc2626); font-size:13px; }'
      + '.geo-save { padding:10px 18px; border-radius:8px; border:none; background:#22c55e; color:#fff;'
      + '  font-size:13px; font-weight:700; cursor:pointer; font-family:inherit; }'
      + '.geo-save:disabled { opacity:.5; cursor:not-allowed; }'
      + '.geo-err { color:#dc2626; font-size:12.5px; margin-top:8px; }'
      + '</style>'
      + '<div class="geo-box">'
      + '<div class="geo-hint" id="geo_map_hint">Клик по карте ставит центр зоны.</div>'
      + '<div id="att_geo_map" class="geo-map"></div>'
      + '<div class="geo-row">'
      + '<div class="geo-field"><label>Широта</label>'
      + '<input id="geo_lat" value="' + (isRealPoint(lat, lng) ? lat : '') + '" placeholder="58.603900" /></div>'
      + '<div class="geo-field"><label>Долгота</label>'
      + '<input id="geo_lng" value="' + (isRealPoint(lat, lng) ? lng : '') + '" placeholder="49.668000" /></div>'
      + '</div>'
      + '<div><label style="font-size:11px;color:var(--t3);text-transform:uppercase;letter-spacing:.04em;font-weight:600">'
      + 'Радиус: <span id="geo_r_val">' + radius + '</span> м</label>'
      + '<input id="geo_r" class="geo-slider" type="range" min="20" max="1000" step="5" value="' + radius + '" />'
      + '<div class="geo-hint">До 1000 метров, по умолчанию 500.</div></div>'
      + (!g && suggested
        ? '<div class="geo-hint">Координаты подставлены из адреса объекта в CRM. Проверьте и сохраните, если точка верная.</div>'
        : '')
      + '<div id="geo_err" class="geo-err"></div>'
      + '<button id="geo_save" class="geo-save" style="margin-top:12px">Сохранить геозону</button>'
      + '</div>';

    const rInput = root.querySelector('#geo_r');
    const rVal = root.querySelector('#geo_r_val');
    const latInput = root.querySelector('#geo_lat');
    const lngInput = root.querySelector('#geo_lng');
    const mapEl = root.querySelector('#att_geo_map');
    let circle = null;
    let placemark = null;

    function drawPoint(a, b, focus) {
      if (!geoMap || !window.ymaps || !isRealPoint(a, b)) return;
      var r = Number(rInput.value) || 500;
      if (circle) { geoMap.geoObjects.remove(circle); circle = null; }
      if (placemark) { geoMap.geoObjects.remove(placemark); placemark = null; }
      circle = new window.ymaps.Circle(
        [[a, b], r],
        {},
        { strokeColor: '#5b8def', strokeOpacity: 0.7, strokeWidth: 2, fillColor: '#5b8def', fillOpacity: 0.18 }
      );
      placemark = new window.ymaps.Placemark([a, b], {}, { preset: 'islands#blueDotIcon' });
      geoMap.geoObjects.add(circle);
      geoMap.geoObjects.add(placemark);
      if (focus) {
        try {
          geoMap.setBounds(circle.geometry.getBounds(), { checkZoomRange: true, zoomMargin: 28, duration: 200 });
        } catch (_) {
          geoMap.setCenter([a, b], Math.max(geoMap.getZoom(), 14), { duration: 200 });
        }
      }
    }

    function syncFromInputs() {
      var a = Number(latInput.value);
      var b = Number(lngInput.value);
      drawPoint(a, b, true);
    }

    rInput.addEventListener('input', function () {
      rVal.textContent = rInput.value;
      drawPoint(Number(latInput.value), Number(lngInput.value), false);
    });
    latInput.addEventListener('change', syncFromInputs);
    lngInput.addEventListener('change', syncFromInputs);

    (async function initGeoMap() {
      try {
        if (!window.AsgardYandexMaps || typeof AsgardYandexMaps.load !== 'function') {
          throw new Error('Загрузчик Яндекс.Карт не подключён');
        }
        const Y = await AsgardYandexMaps.load();
        if (!mapEl || !document.body.contains(mapEl)) return;
        const start = isRealPoint(lat, lng) ? [Number(lat), Number(lng)] : [58.6, 49.66];
        geoMap = new Y.Map(mapEl, {
          center: start,
          zoom: isRealPoint(lat, lng) ? 16 : 12,
          controls: ['zoomControl'],
        });
        if (geoMap.options && typeof geoMap.options.set === 'function') {
          geoMap.options.set('yandexMapDisablePoiInteractivity', true);
        }
        const fitGeo = function () {
          try { geoMap.container.fitToViewport(); } catch (_) { /* ignore */ }
        };
        setTimeout(fitGeo, 50);
        setTimeout(fitGeo, 300);
        if (typeof ResizeObserver === 'function') {
          const ro = new ResizeObserver(fitGeo);
          ro.observe(mapEl);
        }
        geoMap.events.add('click', function (e) {
          const coords = e.get('coords');
          const a = Number(coords[0]);
          const b = Number(coords[1]);
          if (!isRealPoint(a, b)) return;
          latInput.value = a.toFixed(6);
          lngInput.value = b.toFixed(6);
          drawPoint(a, b, true);
        });
        if (isRealPoint(lat, lng)) drawPoint(Number(lat), Number(lng), true);
      } catch (e) {
        if (mapEl) {
          mapEl.innerHTML = '<div class="geo-map-error">' + esc(e.message || 'Карта недоступна') + '</div>';
        }
      }
    })();

    root.querySelector('#geo_save').addEventListener('click', async function (ev) {
      const btn = ev.currentTarget;
      const err = root.querySelector('#geo_err');
      const latV = Number(root.querySelector('#geo_lat').value);
      const lngV = Number(root.querySelector('#geo_lng').value);
      const rV = Number(rInput.value);

      err.textContent = '';
      if (!Number.isFinite(latV) || !Number.isFinite(lngV)) {
        err.textContent = 'Укажите широту и долготу';
        return;
      }
      if (latV === 0 && lngV === 0) {
        err.textContent = 'Координаты 0, 0 — это не объект. Укажите реальную точку.';
        return;
      }
      if (latV < -90 || latV > 90 || lngV < -180 || lngV > 180) {
        err.textContent = 'Широта — от -90 до 90, долгота — от -180 до 180';
        return;
      }
      if (!(rV > 0 && rV <= 1000)) {
        err.textContent = 'Радиус должен быть от 1 до 1000 метров';
        return;
      }

      btn.disabled = true;
      btn.textContent = 'Сохраняем…';
      try {
        await api('/geo/' + work.id, 'PUT', { lat: latV, lng: lngV, radius_m: rV });
        btn.textContent = 'Сохранено';
        setTimeout(function () { renderGeo(root, work); }, 700);
      } catch (e) {
        btn.disabled = false;
        btn.textContent = 'Сохранить геозону';
        err.textContent = e.message || 'Не удалось сохранить';
      }
    });
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Точка входа вкладки
  // ───────────────────────────────────────────────────────────────────────────

  /**
   * Отрисовать вкладку внутри полевого модуля.
   *
   * @param container — DOM-узел, куда рисовать
   * @param work      — { id, work_title }
   * @param user      — текущий пользователь
   */
  async function renderFieldTab(container, work, user) {
    if (!container || !work) return;

    const state = { tab: 'marks' };

    container.innerHTML = '<style>'
      + '.att-tabs { display:flex; gap:4px; margin-bottom:16px; border-bottom:1px solid var(--brd); padding-bottom:8px; flex-wrap:wrap; }'
      + '.att-tab { padding:8px 16px; font-size:13px; border-radius:8px 8px 0 0; border:none; background:transparent;'
      + '  color:var(--t2); cursor:pointer; font-family:inherit; font-weight:600; }'
      + '.att-tab.on { border-bottom:2px solid var(--gold); color:var(--gold); }'
      + '.att-tab .att-badge { background:#ef4444; color:#fff; border-radius:99px; padding:1px 7px;'
      + '  font-size:11px; margin-left:5px; }'
      + '</style>'
      + '<div class="att-tabs">'
      + '<button class="att-tab on" data-atab="marks">Отметки'
      + '<span class="att-badge" id="att_badge" style="display:none">0</span></button>'
      + '<button class="att-tab" data-atab="history">История</button>'
      + '<button class="att-tab" data-atab="geo">Геозона</button>'
      + '</div>'
      + '<div id="att_content"></div>';

    const content = container.querySelector('#att_content');
    const tabs = container.querySelectorAll('[data-atab]');
    const badges = container.querySelector('#att_badge');

    async function paint() {
      dropGeoMap();
      tabs.forEach(function (b) {
        b.classList.toggle('on', b.getAttribute('data-atab') === state.tab);
      });
      if (state.tab === 'marks') await renderMarks(content, work);
      else if (state.tab === 'history') await renderHistory(content, work);
      else await renderGeo(content, work);
    }

    container.querySelector('.att-tabs').addEventListener('click', function (ev) {
      const b = ev.target.closest('[data-atab]');
      if (!b) return;
      state.tab = b.getAttribute('data-atab');
      paint();
    });

    // Бейдж необработанных: тот же счётчик, что и очередь, иначе цифры разойдутся.
    try {
      const c = await api('/count?work_id=' + work.id);
      if (badges && c.count > 0) {
        badges.textContent = c.count;
        badges.style.display = '';
      }
    } catch (_) { /* бейдж не критичен для работы */ }

    paint();
  }

  window.AsgardAttendanceTab = { renderFieldTab: renderFieldTab };
})();
