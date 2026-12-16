/**
 * ASGARD CRM — PBX admin settings & reports (vanilla)
 */
window.AsgardTelephonyAdmin = (function () {
  'use strict';

  var esc = function (s) {
    if (s == null) return '';
    var d = document.createElement('div');
    d.appendChild(document.createTextNode(String(s)));
    return d.innerHTML;
  };
  var toast = function (title, msg, type) {
    if (window.AsgardUI && AsgardUI.toast) AsgardUI.toast(title, msg || '', type || 'ok');
  };

  function token() {
    return localStorage.getItem('asgard_token') || '';
  }

  function pbxApi(path, opts) {
    opts = opts || {};
    var headers = { Authorization: 'Bearer ' + token() };
    if (opts.body) headers['Content-Type'] = 'application/json';
    return fetch('/api/telephony/pbx' + path, {
      method: opts.method || 'GET',
      headers: headers,
      body: opts.body || undefined,
    }).then(function (r) {
      return r.text().then(function (t) {
        var j = {};
        try { j = t ? JSON.parse(t) : {}; } catch (_) { j = { raw: t }; }
        if (!r.ok) throw new Error(j.error || 'HTTP ' + r.status);
        return j;
      });
    });
  }

  var _sub = 'settings';

  function renderShell(container) {
    container.innerHTML =
      '<div class="pbx-admin">' +
        '<div class="pbx-subtabs" id="pbxSubtabs">' +
          '<button type="button" class="pbx-subtab" data-sub="settings">Настройки PBX</button>' +
          '<button type="button" class="pbx-subtab" data-sub="journal">Журнал PBX</button>' +
          '<button type="button" class="pbx-subtab" data-sub="staff">Операторы</button>' +
          '<button type="button" class="pbx-subtab" data-sub="missed">Пропущенные</button>' +
          '<button type="button" class="pbx-subtab" data-sub="health">Состояние</button>' +
        '</div>' +
        '<div id="pbxAdminBody" class="pbx-panel">Загрузка…</div>' +
      '</div>';
    container.querySelectorAll('.pbx-subtab').forEach(function (btn) {
      btn.addEventListener('click', function () {
        _sub = btn.getAttribute('data-sub');
        paintSubtabs(container);
        loadSub(container.querySelector('#pbxAdminBody'));
      });
    });
    paintSubtabs(container);
    loadSub(container.querySelector('#pbxAdminBody'));
  }

  function paintSubtabs(container) {
    container.querySelectorAll('.pbx-subtab').forEach(function (b) {
      b.classList.toggle('pbx-subtab--active', b.getAttribute('data-sub') === _sub);
    });
  }

  function loadSub(body) {
    if (!body) return;
    body.innerHTML = '<div class="skeleton" style="height:120px;border-radius:8px"></div>';
    if (_sub === 'settings') renderSettings(body);
    else if (_sub === 'journal') renderJournal(body);
    else if (_sub === 'staff') renderStaff(body);
    else if (_sub === 'missed') renderMissed(body);
    else if (_sub === 'health') renderHealth(body);
  }

  function renderSettings(body) {
    Promise.all([
      pbxApi('/settings'),
      pbxApi('/transfer/staff').catch(function () { return { staff: [] }; }),
    ]).then(function (pair) {
      var cfg = pair[0] || {};
      var staff = (pair[1] && pair[1].staff) || [];
      var lines = cfg.lines || cfg.trunks || [];
      var linesHtml = Array.isArray(lines) && lines.length
        ? lines.map(function (l, i) {
            return '<div class="pbx-field"><label>Линия ' + (i + 1) +
              '<input type="text" data-line="' + i + '" value="' + esc(l.name || l.did || '') + '"></label></div>';
          }).join('')
        : '<div class="help" style="font-size:13px;color:var(--t2);line-height:1.5">' +
            'Входящая линия одна и приходит на Asterisk напрямую из Mango (номера задаются в ЛК Mango, ' +
            'а не здесь). Приём звонков настраивается не номерами, а режимом операторов: ' +
            '<b>«На линии»</b> (браузер) или <b>«На мобильный»</b> — панель «Телефон».' +
            '<br>Проверить: встать на линию и позвонить на номер организации.</div>';

      var strategy = cfg.routing_mode || cfg.dial_strategy || 'duty_first';
      if (strategy === 'parallel') strategy = 'simultaneous';
      var whFrom = (cfg.work_hours && cfg.work_hours.mon && cfg.work_hours.mon.start) || cfg.work_hours_from || '09:00';
      var whTo = (cfg.work_hours && cfg.work_hours.mon && cfg.work_hours.mon.end) || cfg.work_hours_to || '18:00';
      var dutyUntil = cfg.duty_until || '';
      if (!dutyUntil && whTo) {
        var parts = whTo.split(':');
        var dh = (parseInt(parts[0], 10) || 18) + 2;
        if (dh > 23) dh = 23;
        dutyUntil = (dh < 10 ? '0' : '') + dh + ':' + (parts[1] || '00');
      }

      var lateSec = cfg.late_fallback_sec != null ? cfg.late_fallback_sec : 50;
      var lateList = Array.isArray(cfg.late_fallback)
        ? cfg.late_fallback
        : (Array.isArray(cfg.backups) ? cfg.backups : []);
      while (lateList.length < 3) lateList.push({ user_id: '', ring_sec: 30 });
      lateList = lateList.slice(0, 3);

      function staffOptions(selectedId) {
        var opts = '<option value="">— не звонить —</option>';
        staff.forEach(function (s) {
          var id = String(s.user_id);
          var mob = s.mobile_phone ? ' · ' + s.mobile_phone : '';
          opts += '<option value="' + esc(id) + '"' +
            (String(selectedId || '') === id ? ' selected' : '') + '>' +
            esc((s.name || ('#' + id)) + mob) + '</option>';
        });
        return opts;
      }

      var lateRowsHtml = lateList.map(function (row, i) {
        return '<div class="pbx-field"><label>Резерв ' + (i + 1) +
          '<select id="pbxLateUser' + i + '">' + staffOptions(row.user_id) + '</select></label></div>';
      }).join('');

      body.innerHTML =
        '<div class="pbx-settings-shell">' +
          '<div class="pbx-settings-scroll">' +
            '<div class="pbx-grid">' +
              '<div class="pbx-field"><label>Стратегия дозвона<select id="pbxDialStrategy">' +
                [
                  { v: 'duty_first', l: 'Сначала дежурный РП' },
                  { v: 'round_robin', l: 'По кругу' },
                  { v: 'ordered', l: 'Строго по порядку' },
                  { v: 'simultaneous', l: 'Всем сразу' },
                ].map(function (o) {
                  return '<option value="' + o.v + '"' + (strategy === o.v ? ' selected' : '') + '>' + o.l + '</option>';
                }).join('') +
              '</select></label></div>' +
              '<div class="pbx-field"><label>Начало рабочего дня<input type="time" id="pbxWorkFrom" value="' + esc(whFrom) + '"></label></div>' +
              '<div class="pbx-field"><label>Конец рабочего дня<input type="time" id="pbxWorkTo" value="' + esc(whTo) + '"></label></div>' +
              '<div class="pbx-field"><label>Дежурство до<input type="time" id="pbxDutyUntil" value="' + esc(dutyUntil) + '"><span class="help" style="display:block;font-size:11px;color:var(--t3);margin-top:4px">После конца смены дежурный остаётся на линии до этого времени</span></label></div>' +
              '<div class="pbx-field"><label><input type="checkbox" id="pbxRec"' + (cfg.recording_enabled !== false ? ' checked' : '') + '> Запись разговоров</label></div>' +
              '<div class="pbx-field"><label><input type="checkbox" id="pbxAi"' + (cfg.ai_postcall_enabled ? ' checked' : '') + '> AI после звонка</label></div>' +
              '<div class="pbx-field"><label><input type="checkbox" id="pbxGreetingCrm"' + (cfg.greeting_in_crm !== false ? ' checked' : '') + '> Приветствие в CRM<span class="help" style="display:block;font-size:11px;color:var(--t3);margin-top:4px">Выкл. — приветствие озвучивает Mango IVR (настраивается в ЛК Mango)</span></label></div>' +
            '</div>' +
            '<div class="pbx-field" style="margin-top:12px"><label>Текст приветствия<textarea id="pbxGreeting" rows="2">' + esc(cfg.greeting_text || '') + '</textarea></label></div>' +
            '<div class="pbx-field"><label>Текст вне часов<textarea id="pbxAfterHours" rows="2">' + esc(cfg.after_hours_text || '') + '</textarea></label></div>' +
            '<h4 style="margin:16px 0 8px;color:var(--t2)">Резерв, если никто не взял</h4>' +
            '<p class="help" style="font-size:12px;color:var(--t3);margin:0 0 8px;line-height:1.45">' +
              'Если никто не взял — звоним на мобильный без подтверждения. Сначала ждём N секунд ' +
              'участников первого круга, затем резерв по порядку, затем дежурного РП.' +
            '</p>' +
            '<div class="pbx-grid">' +
              '<div class="pbx-field"><label>Ждать, сек<input type="number" id="pbxLateSec" min="10" max="120" value="' + esc(String(lateSec)) + '"></label></div>' +
              lateRowsHtml +
            '</div>' +
            '<h4 style="margin:16px 0 8px;color:var(--t2)">Линии</h4>' + linesHtml +
          '</div>' +
          '<div class="pbx-settings-footer">' +
            '<button type="button" class="btn btn--primary" id="pbxSaveSettings">Сохранить</button>' +
          '</div>' +
        '</div>';

      body.querySelector('#pbxSaveSettings').addEventListener('click', function () {
        var strat = (body.querySelector('#pbxDialStrategy') || {}).value || 'duty_first';
        var from = (body.querySelector('#pbxWorkFrom') || {}).value || '09:00';
        var to = (body.querySelector('#pbxWorkTo') || {}).value || '18:00';
        var duty = (body.querySelector('#pbxDutyUntil') || {}).value || '';
        var routing = strat === 'simultaneous' ? 'parallel' : strat;
        var lateFallbackSec = parseInt((body.querySelector('#pbxLateSec') || {}).value, 10);
        if (!Number.isFinite(lateFallbackSec) || lateFallbackSec < 1) lateFallbackSec = 50;
        var lateFallback = [];
        for (var i = 0; i < 3; i++) {
          var sel = body.querySelector('#pbxLateUser' + i);
          var uid = sel && sel.value ? parseInt(sel.value, 10) : null;
          if (!uid) continue;
          var st = staff.find(function (s) { return Number(s.user_id) === uid; });
          lateFallback.push({
            user_id: uid,
            mobile: st && st.mobile_phone ? String(st.mobile_phone).replace(/\D/g, '') : undefined,
            ring_sec: 30,
          });
        }
        var next = Object.assign({}, cfg, {
          routing_mode: routing,
          dial_strategy: strat,
          parallel_ring: routing === 'parallel',
          work_hours_from: from,
          work_hours_to: to,
          duty_until: duty || undefined,
          work_hours: {
            mon: { start: from, end: to },
            tue: { start: from, end: to },
            wed: { start: from, end: to },
            thu: { start: from, end: to },
            fri: { start: from, end: to },
            sat: null,
            sun: null,
          },
          recording_enabled: !!(body.querySelector('#pbxRec') && body.querySelector('#pbxRec').checked),
          ai_postcall_enabled: !!(body.querySelector('#pbxAi') && body.querySelector('#pbxAi').checked),
          greeting_in_crm: !!(body.querySelector('#pbxGreetingCrm') && body.querySelector('#pbxGreetingCrm').checked),
          greeting_text: (body.querySelector('#pbxGreeting') || {}).value,
          after_hours_text: (body.querySelector('#pbxAfterHours') || {}).value,
          late_fallback_sec: lateFallbackSec,
          late_fallback: lateFallback,
          backups: lateFallback,
        });
        pbxApi('/settings', { method: 'PUT', body: JSON.stringify(next) })
          .then(function () { toast('PBX', 'Настройки сохранены', 'ok'); })
          .catch(function (e) { toast('PBX', e.message, 'err'); });
      });
    }).catch(function (e) {
      body.innerHTML = '<p style="color:var(--err-t)">' + esc(e.message) + '</p>';
    });
  }

  function renderJournal(body) {
    pbxApi('/reports/journal?limit=80').then(function (data) {
      var items = data.items || [];
      if (!items.length) {
        body.innerHTML = '<p style="color:var(--t3)">Записей пока нет</p>';
        return;
      }
      body.innerHTML =
        '<table class="pbx-table"><thead><tr><th>Время</th><th>От</th><th>Кому</th><th>Тип</th><th>Исход</th><th></th></tr></thead><tbody>' +
        items.map(function (row) {
          var t = row.started_at ? new Date(row.started_at).toLocaleString('ru-RU') : '—';
          return '<tr>' +
            '<td>' + esc(t) + '</td>' +
            '<td>' + esc(row.from_number || '') + '</td>' +
            '<td>' + esc(row.to_number || '') + '</td>' +
            '<td>' + esc(row.call_type || '') + '</td>' +
            '<td>' + esc(row.outcome || '') + '</td>' +
            '<td><button type="button" class="btn btn--sm" data-timeline="' + esc(row.pbx_uid || row.id) + '">Таймлайн</button></td>' +
          '</tr>';
        }).join('') +
        '</tbody></table>';
      body.querySelectorAll('[data-timeline]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          openTimeline(btn.getAttribute('data-timeline'));
        });
      });
    }).catch(function (e) {
      body.innerHTML = '<p style="color:var(--err-t)">' + esc(e.message) + '</p>';
    });
  }

  function openTimeline(callId) {
    pbxApi('/reports/timeline/' + encodeURIComponent(callId)).then(function (data) {
      var legs = data.legs || [];
      var html = '<div style="max-height:360px;overflow:auto"><ul style="margin:0;padding-left:18px;color:var(--t2)">';
      legs.forEach(function (leg) {
        html += '<li>' + esc(leg.leg_type || leg.event || 'leg') + ' — ' + esc(leg.started_at || '') + '</li>';
      });
      html += '</ul></div>';
      if (window.AsgardUI && AsgardUI.showModal) {
        AsgardUI.showModal({ title: 'Таймлайн ' + callId, html: html, wide: true });
      }
    }).catch(function (e) { toast('Таймлайн', e.message, 'err'); });
  }

  function renderStaff(body) {
    pbxApi('/reports/staff').then(function (data) {
      var staff = data.staff || [];
      body.innerHTML =
        '<table class="pbx-table"><thead><tr><th>Сотрудник</th><th>Роль</th><th>На линии</th><th>Режим</th><th>SIP</th><th>Miss streak</th></tr></thead><tbody>' +
        staff.map(function (s) {
          return '<tr><td>' + esc(s.name) + '</td><td>' + esc(s.role) + '</td><td>' + (s.on_line ? 'да' : 'нет') +
            '</td><td>' + esc(s.receive_mode || '') + '</td><td>' + (s.webrtc_registered ? 'ok' : '—') +
            '</td><td>' + (s.miss_streak != null ? s.miss_streak : '') + '</td></tr>';
        }).join('') +
        '</tbody></table>';
    }).catch(function (e) {
      body.innerHTML = '<p style="color:var(--err-t)">' + esc(e.message) + '</p>';
    });
  }

  function renderMissed(body) {
    pbxApi('/reports/missed').then(function (data) {
      var items = data.items || [];
      if (!items.length) {
        body.innerHTML = '<p style="color:var(--t3)">Пропущенных нет</p>';
        return;
      }
      body.innerHTML =
        '<table class="pbx-table"><thead><tr><th>Время</th><th>Номер</th><th>Ожидание, с</th><th>ИНН</th></tr></thead><tbody>' +
        items.map(function (r) {
          return '<tr><td>' + esc(r.started_at ? new Date(r.started_at).toLocaleString('ru-RU') : '') +
            '</td><td>' + esc(r.from_number || '') + '</td><td>' + (r.wait_seconds != null ? r.wait_seconds : '') +
            '</td><td>' + esc(r.client_inn || '') + '</td></tr>';
        }).join('') +
        '</tbody></table>';
    }).catch(function (e) {
      body.innerHTML = '<p style="color:var(--err-t)">' + esc(e.message) + '</p>';
    });
  }

  function renderHealth(body) {
    pbxApi('/health').then(function (h) {
      var ok = h && (h.ok === true || h.status === 'ok');
      body.innerHTML =
        '<p class="' + (ok ? 'pbx-health-ok' : 'pbx-health-bad') + '">' +
          (ok ? 'PBX command channel доступен' : 'Проблема: ' + esc(h.error || h.message || 'unknown')) +
        '</p><pre style="margin-top:12px;font-size:12px;color:var(--t3);overflow:auto">' + esc(JSON.stringify(h, null, 2)) + '</pre>';
    }).catch(function (e) {
      body.innerHTML = '<p class="pbx-health-bad">' + esc(e.message) + '</p>';
    });
  }

  return {
    renderTab: function (container) {
      renderShell(container);
    },
  };
})();
