/**
 * ASGARD CRM — PBX softphone core (vanilla, single-tab via Web Locks)
 * Exposes window.AsgardPhone
 */
(function () {
  'use strict';

  var STATES = {
    offline: 'offline',
    on_line_browser: 'on_line_browser',
    on_line_mobile: 'on_line_mobile',
    ringing: 'ringing',
    in_call: 'in_call',
    held: 'held',
  };

  var LOCK_NAME = 'asgard-pbx-softphone';
  var BC_NAME = 'asgard-phone-tab';
  // Телефония — DENY-список (синхронно с canUseTelephony на бэке и в phone_ui.js).
  // Здесь роль не гейтится (гейт — в phone_ui.js); комментарий оставлен, чтобы
  // при добавлении проверки в этом файле не возродить whitelist (16.10.2026).
  var TEL_DENY_ROLES = ['BOT', 'FIELD_WORKER'];

  var state = STATES.offline;
  var mode = null;
  var onDuty = false;
  var isLeader = false;
  var takeover = false;
  var credentials = null;
  var pcConfig = null;
  var ua = null;
  var activeSession = null;
  var consultSession = null;
  var remoteAudio = null;
  var localStream = null;
  var callMeta = {};
  var _pendingReload = false;
  var micMuted = false;
  var _hbTimer = null;
  // ИНЦИДЕНТ 30.10.2026: было 45000, но в фоновой вкладке Chromium душит
  // таймеры — реальные интервалы доходили до 5 минут (13:40:59 → 13:46:05),
  // и сервер считал оператора недоступным. 20 секунд дают запас: даже при
  // троекратном пропуске таймера TTL сервера (4 мин) не будет превышен.
  var HEARTBEAT_MS = 20000;
  // Пометка «был на линии» для возврата после перезагрузки страницы.
  var REJOIN_KEY = 'asgard_phone_rejoin';
  var LAST_MODE_KEY = 'asgard_phone_last_mode';

  function rememberLastMode(m) {
    try {
      if (m === 'mobile' || m === 'browser' || m === 'both') {
        localStorage.setItem(LAST_MODE_KEY, m);
        localStorage.setItem('asgard_phone_mode', m);
      }
    } catch (_) {}
  }

  function defaultReceiveMode() {
    try {
      var saved = localStorage.getItem(LAST_MODE_KEY) || localStorage.getItem('asgard_phone_mode');
      if (saved === 'mobile' || saved === 'browser' || saved === 'both') return saved;
    } catch (_) {}
    // Без сохранённого выбора: mobile, если есть телефон в статусе (подтянется
    // с сервера позже); иначе browser. Здесь телефона ещё нет — browser.
    return 'mobile';
  }
  // JsSIP (эта сборка) НЕ умеет trickle ICE: перед отправкой INVITE он ждёт
  // iceGatheringState === "complete". Chrome/Chromium может держать сбор ~40с
  // даже когда ВСЕ нужные кандидаты собраны за ~1.2с (прямой замер в живом
  // Chrome 10.10.2026: host+srflx+relay есть за 1.2с, complete — через 40с).
  // Поэтому принудительно финализируем сбор через хук ready() из события
  // icecandidate. Это работает во всех браузерах (Chrome/Firefox/Safari):
  // ready() — это API JsSIP, а не поведение браузера.
  //
  // Значения подобраны по замеру: host ~5мс, srflx ~40-135мс, relay ~380-1200мс.
  // Целимся в «мгновенный» финиш сразу после ПЕРВОГО публичного кандидата
  // (srflx/relay), но с коротким дозреванием, чтобы не потерять остальные.
  var ICE_RELAY_GRACE_MS = 250;    // relay уже есть -> короткая пауза на дозревание
  var ICE_GATHER_GRACE_MS = 400;   // srflx есть (relay ещё нет) -> пауза, ждём relay
  var ICE_GATHER_QUIET_MS = 800;   // тишина после последнего кандидата
  var ICE_GATHER_MAX_MS = 1500;    // жёсткий потолок от первого кандидата
  var sipRegistered = false;
  var _wsBroken = false;

  var bc = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(BC_NAME) : null;

  function isOnLineState(st) {
    st = st || state;
    return st === STATES.on_line_browser || st === STATES.on_line_mobile ||
      st === STATES.ringing || st === STATES.in_call || st === STATES.held;
  }

  function sendHeartbeat() {
    if (!isOnLineState()) return;
    pbxApi('/operator/heartbeat', { method: 'POST', body: '{}' }).catch(function () {});
  }

  function startHeartbeat() {
    stopHeartbeat();
    sendHeartbeat();
    _hbTimer = setInterval(sendHeartbeat, HEARTBEAT_MS);
  }

  function stopHeartbeat() {
    if (_hbTimer) {
      clearInterval(_hbTimer);
      _hbTimer = null;
    }
  }

  function beaconGoOffline() {
    try {
      var t = token();
      var url = '/api/telephony/pbx/operator/status';
      var body = JSON.stringify({ on_line: false });
      // ПЕРЕЗАГРУЗКА (инцидент 28.10.2026): Ctrl+Shift+R тоже вызывает pagehide,
      // поэтому мы честно уходим офлайн, но запоминаем намерение «был на линии».
      // sessionStorage живёт до закрытия вкладки: после reload вернёмся сами,
      // а при реальном закрытии вкладки флаг исчезнет и линия останется снятой.
      try {
        var rm = mode || defaultReceiveMode();
        sessionStorage.setItem(REJOIN_KEY, rm);
        rememberLastMode(rm);
      } catch (_) {}
      if (navigator.sendBeacon) {
        var blob = new Blob([body], { type: 'application/json' });
        // sendBeacon can't set Authorization — use keepalive fetch
      }
      if (typeof fetch === 'function') {
        fetch(url, {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' },
          body: body,
          keepalive: true,
        }).catch(function () {});
      }
    } catch (_) {}
  }

  function onPageHide() {
    if (isOnLineState()) beaconGoOffline();
  }

  /**
   * Страховка от случайного закрытия окна во время разговора.
   *
   * ИСПРАВЛЕНО 16.11.2026. Жалоба: «пришёл звонок — выскочил баннер
   * "Закрыть приложение?"». Это встроенный диалог браузера, который
   * показывает наш beforeunload.
   *
   * Причина: блокировка срабатывала на ЛЮБОЙ звонок в состоянии ringing/
   * in_call, включая звонок на МОБИЛЬНЫЙ. Но при мобильном звонке браузер
   * не участвует в разговоре (его ведёт телефон), и закрывать окно безопасно —
   * блокировать пользователя незачем.
   *
   * Теперь блокируем только WebRTC-разговор в браузере, где закрытие окна
   * действительно обрывает звонок.
   */
  function onBeforeUnload(e) {
    var inActiveState = state === STATES.ringing || state === STATES.in_call || state === STATES.held;
    if (inActiveState) {
      // Мобильный звонок: медиа нет, разговор идёт по GSM. Не мешаем закрыть.
      // Проверяем напрямую по данным звонка: api.isMobileReceive() объявлен
      // ниже по файлу, и в момент срабатывания beforeunload ссылаться на
      // внешний объект рискованно.
      var mobile = (mode === 'mobile') || !!(callMeta && callMeta.via === 'mobile');
      if (!mobile) {
        e.preventDefault();
        e.returnValue = '';
        return '';
      }
      return;
    }
    if (isOnLineState()) beaconGoOffline();
  }

  function onVisibilityHeartbeat() {
    // Возврат в вкладку/окно: сразу сообщаем серверу, что мы живы. Пока вкладка
    // была скрыта, браузер мог не отправлять heartbeat минутами, и на сервере
    // оператор считался недоступным (инцидент 30.10.2026: звонок ушёл на
    // мобильный, хотя человек стоял на линии в браузере).
    if (document.visibilityState === 'visible' && isOnLineState()) sendHeartbeat();
  }

  // Страховка для свёрнутого/фонового окна: visibilitychange там не всегда
  // приходит. Периодический дешёвый пинг «мы живы» — только когда на линии.
  if (!window.__asgardHbGuard) {
    window.__asgardHbGuard = setInterval(function () {
      if (isOnLineState()) sendHeartbeat();
    }, 60000);
  }

  function maybeConsumePendingReload() {
    if (!_pendingReload) return;
    if (state === STATES.ringing || state === STATES.in_call || state === STATES.held) return;
    _pendingReload = false;
    setTimeout(function () { location.reload(); }, 450);
  }

  window.addEventListener('pagehide', onPageHide);
  window.addEventListener('beforeunload', onBeforeUnload);
  document.addEventListener('visibilitychange', onVisibilityHeartbeat);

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
      return r.text().then(function (text) {
        var body = {};
        try { body = text ? JSON.parse(text) : {}; } catch (_) { body = { raw: text }; }
        if (!r.ok) {
          var err = new Error(body.error || body.message || 'HTTP ' + r.status);
          // Правка 5-клиент: пробрасываем via/reason, чтобы отличить
          // «звони из браузера» (409 via:'webrtc') от прочих ошибок.
          if (body.via) err.via = body.via;
          if (body.reason) err.reason = body.reason;
          err.status = r.status;
          throw err;
        }
        return body;
      });
    });
  }

  function emit(type, detail) {
    detail = detail || {};
    detail.state = state;
    detail.mode = mode;
    detail.isLeader = isLeader;
    detail.takeover = takeover;
    try {
      document.dispatchEvent(new CustomEvent('asgard-phone', { detail: Object.assign({ type: type }, detail) }));
    } catch (_) {}
    if (bc && isLeader) {
      try { bc.postMessage({ type: type, detail: detail, from: 'leader' }); } catch (_) {}
    }
  }

  function setState(next, extra) {
    var changed = state !== next;
    if (changed) state = next;
    if (changed) emit('state', extra || {});
    // Окно синхронизируем ВСЕГДА, даже если состояние формально не изменилось.
    // Баг 02.11.2026: после сброса 'ended' пытался вернуть то же on_line_*,
    // setState выходил по раннему return, syncCallPopup не вызывался — и в окне
    // оставался «Разговор» с прошлым номером.
    try { syncCallPopup(); } catch (_) {}
  }

  /**
   * ОКНО ПОВЕРХ ВСЕХ ПРИЛОЖЕНИЙ (Windows PWA).
   * Оператор работает в другом окне и не видит тост внутри вкладки.
   *
   * ИСПРАВЛЕНО 02.11.2026 (жалоба «окно всегда торчит, бесит»): раньше окно
   * висело постоянно, пока человек на линии. Теперь — ТОЛЬКО на время звонка:
   * всплыло на входящем, показало разговор, закрылось после завершения.
   * Так же ведёт себя приложение Битрикс24, на которое ссылался заказчик.
   */
  function syncCallPopup() {
    var P = window.AsgardCallPopup;
    if (!P || !P.isSupported || !P.isSupported()) return;
    var onLine = state === STATES.on_line_browser || state === STATES.on_line_mobile;
    if (state === STATES.ringing && callMeta && callMeta.direction === 'inbound') {
      var info = callMeta.lookup || {};
      P.showCall({
        state: 'ringing',
        number: callMeta.number || '',
        name: info.name || info.contact_person || info.company || '',
      });
    } else if (state === STATES.in_call || state === STATES.held) {
      var info2 = (callMeta && callMeta.lookup) || {};
      P.showCall({
        state: 'incall',
        number: (callMeta && callMeta.number) || '',
        name: info2.name || info2.contact_person || info2.company || '',
      });
    } else if (onLine) {
      // На линии, но звонка нет — окно НЕ показываем (оно не нужно).
      P.clearCall();
      P.setOnLine(true);
    } else {
      P.clearCall();
      P.setOnLine(false);
    }
  }

  function wsUrlFromCreds(creds) {
    var raw = creds.ws_url || '/pbx/ws';
    if (/^wss?:\/\//i.test(raw)) return raw;
    var proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    if (raw.charAt(0) !== '/') raw = '/' + raw;
    return proto + '//' + location.host + raw;
  }

  function sipDomainFromWs(ws) {
    try {
      var u = new URL(ws);
      return u.hostname;
    } catch (_) {
      return location.hostname;
    }
  }

  function hasJsSIP() {
    return typeof window.JsSIP !== 'undefined' && window.JsSIP && window.JsSIP.UA;
  }

  function ensureRemoteAudio() {
    if (!remoteAudio) {
      remoteAudio = document.createElement('audio');
      remoteAudio.id = 'asgard-phone-remote-audio';
      remoteAudio.autoplay = true;
      remoteAudio.playsInline = true;
      remoteAudio.style.display = 'none';
      document.body.appendChild(remoteAudio);
      applyRemoteVolume();
    }
    return remoteAudio;
  }

  // Громкость входящего (0..3, где 1 = обычная). Значение хранится локально,
  // по умолчанию слегка усилено (1.6), т.к. WebRTC-приём на 8 кГц звучит тихо.
  // Гейн делаем через WebAudio GainNode — HTMLAudioElement.volume>1 не работает.
  var remoteVolume = parseFloat(localStorage.getItem('asgard_phone_volume') || '1.6');
  var remoteGain = null;
  var remoteSrc = null;
  var audioCtxRemote = null;

  function applyRemoteVolume() {
    if (remoteAudio) { try { remoteAudio.volume = 1.0; } catch (_) {} }
    if (remoteGain) { try { remoteGain.gain.value = remoteVolume; } catch (_) {} }
  }

  /**
   * Куда играет входящий звук звонка.
   *
   * КОРЕНЬ «в Windows гарнитура ок, в CRM — колонки» (23.11.2026):
   * усиление идёт через WebAudio GainNode → audioCtx.destination.
   * destination ВСЕГДА системный Default Output; setSinkId на <audio>
   * при volume=0 не слышен. Нужен audioCtx.setSinkId(prefs.output)
   * (Chrome) + запасной путь через <audio setSinkId>.
   */
  function applyRemoteSink() {
    var prefs = loadAudioPrefs();
    var id = prefs && prefs.output ? String(prefs.output) : '';
    var tasks = [];
    if (id && audioCtxRemote && typeof audioCtxRemote.setSinkId === 'function') {
      tasks.push(audioCtxRemote.setSinkId(id).catch(function (e) {
        console.warn('[phone] AudioContext.setSinkId:', e && e.message);
        return false;
      }));
    }
    if (remoteAudio && id && typeof remoteAudio.setSinkId === 'function') {
      tasks.push(remoteAudio.setSinkId(id).catch(function (e) {
        console.warn('[phone] audio.setSinkId:', e && e.message);
        return false;
      }));
    }
    return Promise.all(tasks).then(function (res) {
      return res.some(function (x) { return x !== false; });
    });
  }

  function wireRemoteGain(stream) {
    if (!stream) return;
    try {
      var Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      audioCtxRemote = audioCtxRemote || new Ctx();
      if (audioCtxRemote.state === 'suspended' && audioCtxRemote.resume) {
        audioCtxRemote.resume().catch(function () {});
      }
      if (remoteSrc) { try { remoteSrc.disconnect(); } catch (_) {} }
      remoteSrc = audioCtxRemote.createMediaStreamSource(stream);
      remoteGain = audioCtxRemote.createGain();
      remoteGain.gain.value = remoteVolume;
      remoteSrc.connect(remoteGain);
      // Усиленный звук — в AudioContext; <audio> беззвучный (без двойного play).
      remoteGain.connect(audioCtxRemote.destination);
      if (remoteAudio) { try { remoteAudio.volume = 0; } catch (_) {} }
      applyRemoteSink();
    } catch (e) {
      // WebAudio недоступен — играем через элемент + setSinkId.
      if (remoteAudio) {
        try { remoteAudio.volume = 1.0; } catch (_) {}
        applyRemoteSink();
      }
    }
  }

  function attachSessionMedia(session) {
    var audio = ensureRemoteAudio();
    session.on('peerconnection', function (data) {
      var pc = data.peerconnection;
      pc.addEventListener('track', function (ev) {
        if (ev.streams && ev.streams[0]) { audio.srcObject = ev.streams[0]; wireRemoteGain(ev.streams[0]); }
      });
    });
    session.connection && session.connection.addEventListener('track', function (ev) {
      if (ev.streams && ev.streams[0]) { audio.srcObject = ev.streams[0]; wireRemoteGain(ev.streams[0]); }
    });
  }

  function normalizePhone(num) {
    return String(num || '').replace(/\D/g, '');
  }

  function sessionNumber(session) {
    if (!session) return '';
    var ri = session.remote_identity;
    if (ri && ri.uri) return ri.uri.user || String(ri.uri).replace(/^sip:/i, '').split('@')[0];
    return callMeta.number || '';
  }

  function bindSession(session) {
    activeSession = session;
    attachSessionMedia(session);
    attachIceFastFinish(session);
    session.on('accepted', function () {
      setState(STATES.in_call, { number: sessionNumber(session), callMeta: callMeta });
      emit('connected', { number: sessionNumber(session) });
    });
    // Удалённый ответ 180/183: абонент дозванивается (гудки). На этой сборке
    // early-media не пробрасывается, но событие приходит -> UI показывает
    // «Гудки…», а гудок генерирует панель (WebAudio).
    session.on('progress', function () {
      emit('progress', { number: sessionNumber(session) });
    });
    session.on('hold', function () {
      setState(STATES.held, { number: sessionNumber(session) });
    });
    session.on('unhold', function () {
      setState(STATES.in_call, { number: sessionNumber(session) });
    });
    session.on('ended', function () {
      activeSession = null;
      micMuted = false;
      // Порядок важен (баг 02.11.2026 «окно продолжало показывать разговор»):
      // сначала переводим состояние в «на линии» — setState вызывает
      // syncCallPopup, который закрывает окно, — и только ПОТОМ чистим callMeta.
      // Раньше callMeta={} стоял выше, и syncCallPopup читал уже пустой объект.
      if (onDuty) setState(mode === 'mobile' ? STATES.on_line_mobile : STATES.on_line_browser);
      else setState(STATES.offline);
      callMeta = {};
      emit('ended', {});
      maybeConsumePendingReload();
    });
    session.on('failed', function (data) {
      activeSession = null;
      // ПРАВКА 5c: если локальный исходящий упал из-за протухшего контакта
      // (Asterisk → SIP 404/480), JsSIP даёт cause NOT_FOUND/UNAVAILABLE.
      // Делаем ОДИН retry (ensureRegistered → повтор локально или серверный путь).
      // Whitelist ТОЧНЫЙ: BUSY/NO_ANSWER/REJECTED/CANCELED и пр. — НЕ ретраим.
      var cause = data && (data.cause || (data.message && data.message.cause));
      var retryable = /^(UNAVAILABLE|NOT_FOUND)$/i.test(String(cause || ''));
      if (retryable && pendingOutbound && !outboundRetried) {
        try { retryViaServer(pendingOutbound); } catch (_) {}
      }
      pendingOutbound = null;
      // Тот же порядок, что и в 'ended'.
      if (onDuty) setState(mode === 'mobile' ? STATES.on_line_mobile : STATES.on_line_browser);
      else setState(STATES.offline);
      callMeta = {};
      emit('failed', { cause: cause || null });
      maybeConsumePendingReload();
    });
  }

  /**
   * Принудительное завершение сбора ICE-кандидатов.
   *
   * Контекст (замер в живом Chrome 10.10.2026, asgard-crm.ru):
   *   no iceServers    -> gathering complete за 135мс (но нет srflx/relay -> тишина)
   *   stun:наш coturn  -> все кандидаты за ~100мс, complete ЧЕРЕЗ ~40с
   *   turn:udp наш     -> то же, complete ~40с
   *   turn:tcp наш     -> complete за 218мс (но браузер за NAT часто НЕ поднимает
   *                       TCP-кандидата -> риск тишины; поэтому TCP-only не годится)
   *
   * Итог: дело не в доступности сервера, а в том, что Chromium долго НЕ
   * объявляет gathering завершённым. JsSIP ждёт именно это событие, поэтому
   * INVITE уходил на «Позвонить» только через 40с.
   *
   * Решение: слушаем session.on('icecandidate') и сами зовём ready() (который
   * JsSIP передаёт вместе с каждым кандидатом), как только собрали достаточно
   * кандидатов. Работает во всех браузерах, т.к. ready() — это API JsSIP.
   */
  function attachIceFastFinish(session) {
    var done = false;
    var firstAt = 0;
    var quietTimer = null;
    var maxTimer = null;
    var finishTimer = null;
    function finish(reason) {
      if (done) return;
      done = true;
      if (quietTimer) clearTimeout(quietTimer);
      if (maxTimer) clearTimeout(maxTimer);
      if (finishTimer) clearTimeout(finishTimer);
      try {
        if (typeof session._iceFinish === 'function') session._iceFinish();
      } catch (e) {
        emit('error', { message: 'ICE fast-finish: ' + (e && e.message ? e.message : e) });
      }
      try { debugIce('finish: ' + reason); } catch (_) {}
    }
    function finishAfter(ms, reason) {
      if (done || finishTimer) return;
      finishTimer = setTimeout(function () { finish(reason); }, ms);
    }
    function armQuiet() {
      if (quietTimer) clearTimeout(quietTimer);
      quietTimer = setTimeout(function () { finish('quiet ' + ICE_GATHER_QUIET_MS + 'ms'); }, ICE_GATHER_QUIET_MS);
    }
    function armMax() {
      if (maxTimer) return;
      maxTimer = setTimeout(function () { finish('max ' + ICE_GATHER_MAX_MS + 'ms'); }, ICE_GATHER_MAX_MS);
    }
    session.on('icecandidate', function (data) {
      // ВАЖНО: JsSIP отдаёт ОДИН объект {candidate, ready}, а не два аргумента.
      if (!data) return;
      if (typeof data.ready === 'function') session._iceFinish = data.ready;
      var cand = data.candidate;
      if (!cand) { finish('end-of-candidates'); return; }
      if (!firstAt) { firstAt = Date.now(); armMax(); }
      var typ = cand.type || '';
      // Самый ранний безопасный момент: есть публичный кандидат (собеседник
      // сможет достучаться). relay — надёжнее всего, srflx — тоже публичный.
      if (typ === 'relay') {
        finishAfter(ICE_RELAY_GRACE_MS, 'relay + ' + ICE_RELAY_GRACE_MS + 'ms');
      } else if (typ === 'srflx') {
        finishAfter(ICE_GATHER_GRACE_MS, 'srflx + ' + ICE_GATHER_GRACE_MS + 'ms');
      }
      armQuiet();
      try { debugIce('cand: ' + typ); } catch (_) {}
    });
  }

  function debugIce(msg) {
    if (!window.ASGARD_PHONE_DEBUG) return;
    try { console.debug('[phone:ice] ' + msg); } catch (_) {}
  }

  function onIncomingSession(session) {
    if (!onDuty) {
      try { session.terminate({ status_code: 486, reason_phrase: 'Busy Here' }); } catch (_) {}
      return;
    }
    if (activeSession && activeSession !== session) {
      try { session.terminate({ status_code: 486, reason_phrase: 'Busy Here' }); } catch (_) {}
      return;
    }
    bindSession(session);
    var num = sessionNumber(session);
    callMeta = { number: num, direction: 'inbound', sessionId: session.id };
    setState(STATES.ringing, { number: num, callMeta: callMeta });
    emit('incoming', { number: num, callMeta: callMeta });
    lookupCaller(num).then(function (info) {
      callMeta.lookup = info;
      emit('lookup', { number: num, lookup: info });
    }).catch(function () {});
  }

  function lookupCaller(phone) {
    var digits = normalizePhone(phone);
    if (!digits) return Promise.resolve(null);
    return fetch('/api/telephony/pbx/lookup/' + encodeURIComponent(digits), {
      headers: { Authorization: 'Bearer ' + token() },
    }).then(function (r) { return r.ok ? r.json() : null; });
  }

  // Провижининг эндпоинта — ОДИН раз за жизнь страницы (не на каждую
  // регистрацию). Раньше provision звался при каждом ensureRegistered/register,
  // а серверный provision делал `pjsip reload` → сбрасывал контакты ВСЕМ
  // операторам (инцидент 16.10.2026).
  var _provisioned = false;
  // Идентичность текущего UA (uri+пароль) — чтобы не пересоздавать его зря.
  var _uaUri = null;
  var _uaPassword = null;
  function provisionOnce() {
    if (_provisioned) return;
    _provisioned = true;
    pbxApi('/softphone/provision', { method: 'POST', body: '{}' }).catch(function () {});
  }

  function startUA(creds) {
    if (!hasJsSIP()) {
      emit('warn', { message: 'JsSIP не загружен — только UI/API режим' });
      return;
    }
    // ПРАВКА C (16.10.2026): если UA уже поднят с ТЕМИ ЖЕ кредами — не трогаем
    // его. Раньше каждый startUA делал ua.stop() → UNREGISTER + закрытие WS,
    // и регистрация «мигала» (Unavailable) при каждой перерегистрации.
    var wsUri = wsUrlFromCreds(creds);
    var domUri = sipDomainFromWs(wsUri);
    var wantUri = 'sip:' + creds.sip_username + '@' + domUri;
    if (ua && _uaUri === wantUri && _uaPassword === (creds.sip_password || '')) {
      // Тот же эндпоинт/пароль — переиспользуем живой UA (при необходимости
      // JsSIP сам поддержит регистрацию refresh-ем).
      return;
    }
    if (ua) {
      try { ua.stop(); } catch (_) {}
      ua = null;
    }
    var ws = wsUri;
    var domain = domUri;
    var socket = new window.JsSIP.WebSocketInterface(ws);
    var uri = 'sip:' + creds.sip_username + '@' + domain;
    var configuration = {
      sockets: [socket],
      uri: uri,
      password: creds.sip_password || '',
      register: true,
      // Регистрация на 5 минут: JsSIP сам шлёт REGISTER-refresh до истечения
      // (инцидент 12.10.2026: с дефолтными 600с контакт отваливался в
      // «due to shutdown» → Unreachable → исходящий молча уходил на мобильный).
      register_expires: 300,
      session_timers: false,
    };
    // ICE-серверы: STUN + TURN (relay). TURN критичен, когда NAT не пробивается:
    // без него у браузера только приватные кандидаты и в звонке никого не слышно.
    var iceServers = (creds.ice_servers && creds.ice_servers.length)
      ? creds.ice_servers
      : [
        { urls: creds.stun || 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' },
      ];
    configuration.pcConfig = { iceServers: iceServers, iceCandidatePoolSize: 2 };
    // Запоминаем отдельно: JsSIP читает pcConfig из аргументов call()/answer(),
    // а не из конфигурации UA (см. комментарий в outbound()).
    pcConfig = configuration.pcConfig;
    ua = new window.JsSIP.UA(configuration);
    _uaUri = wantUri;
    _uaPassword = creds.sip_password || '';
    sipRegistered = false;
    _wsBroken = false;
    ua.on('connected', function () { emit('sip', { event: 'connected' }); });
    ua.on('disconnected', function () { sipRegistered = false; _wsBroken = true; emit('sip', { event: 'disconnected' }); });
    ua.on('registered', function () {
      sipRegistered = true;
      _wsBroken = false;
      emit('sip', { event: 'registered' });
      // SIP жив → отмечаем webrtc_registered, но ЛИНИЮ не занимаем:
      // «зарегистрирован для исходящих» != «на линии для входящих».
      pbxApi('/operator/webrtc', { method: 'POST', body: JSON.stringify({ registered: true }) }).catch(function () {});
    });
    ua.on('unregistered', function () {
      sipRegistered = false;
      emit('sip', { event: 'unregistered' });
      pbxApi('/operator/webrtc', { method: 'POST', body: JSON.stringify({ registered: false }) }).catch(function () {});
    });
    ua.on('registrationFailed', function (e) {
      sipRegistered = false;
      emit('error', { message: 'SIP регистрация: ' + (e && e.cause ? e.cause : 'failed') });
    });
    ua.on('newRTCSession', function (data) {
      var session = data.session;
      if (data.originator === 'remote') onIncomingSession(session);
      else {
        bindSession(session);
        callMeta = { number: sessionNumber(session), direction: 'outbound', sessionId: session.id };
        setState(STATES.ringing, { number: callMeta.number, outbound: true });
      }
    });
    ua.start();

    // Вкладку могли свернуть/заморозить → JS не выполнялся, REGISTER-refresh не
    // ушёл, контакт в Asterisk протух. Возвращаемся — сразу перерегистрируемся,
    // не дожидаясь, пока оператор нажмёт «Позвонить» и уйдёт в мобильный callback
    // (инцидент 12.10.2026: «сначала звонит мой телефон, а не цель»).
    if (!document.__asgardVisHook) {
      document.__asgardVisHook = true;
      document.addEventListener('visibilitychange', function () {
        if (document.hidden) return;
        if (!sipRegistered) {
          try { api.ensureRegistered().then(function () { api.waitRegistered(4000); }).catch(function () {}); } catch (_) {}
        }
        // ПРАВКА F: сверка линии — если в БД нас уже сняли (забрал другой),
        // а локально считаем себя «на линии» → честно уходим офлайн.
        try { checkLineOwnership(); } catch (_) {}
      });
    }

    // ПРАВКА F: раз в 60с сверяем on_line с сервером. Страховка на случай,
    // если SSE-событие call:line_taken не дошло (reconnect/PWA/фон).
    if (!_lineCheckTimer) {
      _lineCheckTimer = setInterval(function () { try { checkLineOwnership(); } catch (_) {} }, 60000);
      if (_lineCheckTimer.unref) _lineCheckTimer.unref();
    }
  }

  var _lineCheckTimer = null;
  function checkLineOwnership() {
    if (!onDuty) return;
    // ПЕРЕЗАГРУЗКА/ДЕПЛОЙ (инцидент 28.10.2026): пока мы на линии, любая
    // просадка бэкенда (restart asgard-crm на деплое, 502 от nginx) возвращала
    // on_line=false или не отвечала вовсе. Раньше это могло трактоваться как
    // «вас сняли» и выкидывало оператора. Различаем два случая:
    //   • ответ 200 с on_line=false  → нас действительно сняли (гигиена/смена);
    //   • ошибка/таймаут/не-200      → это сбой связи, НЕ повод уходить с линии.
    fetch('/api/telephony/pbx/operator/status', { headers: { Authorization: 'Bearer ' + token() } })
      .then(function (r) {
        if (!r.ok) return null; // 502/503/504 при рестарте — не снятие
        return r.json().catch(function () { return null; });
      })
      .then(function (st) {
        if (!st || typeof st.on_line === 'undefined') return;
        // MULTI-LINE (V442): линию больше никто не «забирает» — быть на линии
        // могут все сразу. Значит on_line=false у нас может быть только если
        // нас сняла фоновая гигиена (stale heartbeat / конец смены).
        // Разговор при этом НЕ прерываем (keptCall).
        if (st.on_line === false && onDuty) {
          var res = api.applyLineTaken();
          emit('line_taken', { reason: 'status_poll', in_call: !!(res && res.keptCall) });
        }
      })
      .catch(function () { /* сеть недоступна — линию не трогаем */ });
  }

  var _lockRelease = null;
  var lockHeld = false;

  function holdLeaderLock() {
    if (lockHeld) return Promise.resolve(true);
    if (!navigator.locks || !navigator.locks.request) {
      isLeader = true;
      takeover = false;
      lockHeld = true;
      return Promise.resolve(true);
    }
    return navigator.locks.request(LOCK_NAME, { ifAvailable: true }, function (lock) {
      if (!lock) {
        isLeader = false;
        takeover = true;
        lockHeld = false;
        emit('takeover', {});
        return undefined;
      }
      isLeader = true;
      lockHeld = true;
      takeover = false;
      emit('leader', {});
      navigator.locks.request(LOCK_NAME, function () {
        return new Promise(function (resolve) {
          _lockRelease = resolve;
        });
      });
      return undefined;
    }).then(function () { return isLeader; }).catch(function () {
      isLeader = true;
      lockHeld = true;
      return true;
    });
  }

  function releaseLeader() {
    isLeader = false;
    takeover = false;
    lockHeld = false;
    if (_lockRelease) {
      try { _lockRelease(); } catch (_) {}
      _lockRelease = null;
    }
  }

  if (bc) {
    bc.onmessage = function (ev) {
      var msg = ev.data || {};
      if (msg.from === 'leader' && !isLeader) {
        takeover = true;
        emit('takeover', msg.detail || {});
      }
      if (msg.type === 'request-leader' && isLeader) {
        bc.postMessage({ type: 'leader-busy' });
      }
    };
  }

  // ── ПРАВКА 5+5c: retry исходящего при протухшем контакте ──
  // outboundRetried: не более ОДНОГО retry на звонок (защита от цикла).
  // pendingOutbound: номер текущего исходящего (для retry из session 'failed').
  var outboundRetried = false;
  var pendingOutbound = null;

  /* ====================================================================
   * ВЫБОР АУДИОУСТРОЙСТВ (23.11.2026)
   *
   * Жалоба: «подключил наушники, но CRM их не видит и использует микрофон
   * ноутбука». Причина: везде стояло getUserMedia({audio:true}) и
   * mediaConstraints:{audio:true} — без deviceId. Браузер берёт СИСТЕМНОЕ
   * устройство по умолчанию, а оно в Windows не всегда переключается на
   * наушники при подключении (особенно Bluetooth и USB-гарнитуры).
   *
   * Теперь: список устройств + явный deviceId в constraints, выбор в
   * localStorage, смена устройства в разговоре без разрыва звонка.
   * ==================================================================== */

  var AUDIO_PREFS_KEY = 'asgard_audio_devices';

  function loadAudioPrefs() {
    try {
      var raw = localStorage.getItem(AUDIO_PREFS_KEY);
      var d = raw ? JSON.parse(raw) : null;
      return {
        input: (d && d.input) || '',
        output: (d && d.output) || '',
      };
    } catch (_) {
      return { input: '', output: '' };
    }
  }

  function saveAudioPrefs(prefs) {
    try { localStorage.setItem(AUDIO_PREFS_KEY, JSON.stringify(prefs)); } catch (_) {}
  }

  /**
   * Служебный id (default / communications) vs hardware GUID.
   * Chrome отвергает { exact: 'default'|'communications' } — OverconstrainedError.
   */
  function isAudioAliasId(id) {
    var s = String(id || '');
    return s === 'default' || s === 'communications'
      || /^default/.test(s) || /communications/.test(s);
  }

  /**
   * Гарнитурный вход (джек Realtek «Микрофон», не Array) vs штатный ноут.
   * Канон 23.11.2026: всегда предпочитать гарнитуру, иначе штатный.
   */
  function isLaptopArrayLabel(raw) {
    return /набор микрофонов|microphone array|array microphone/i.test(String(raw || ''));
  }

  function isHeadsetMicDevice(d) {
    if (!d || d.isLaptopArray || d.isComm || d.isDefault) return false;
    var raw = String(d.rawLabel || d.label || '');
    if (isLaptopArrayLabel(raw)) return false;
    if (/headset|headphone\s*mic|гарнитур/i.test(raw)) return true;
    // «Микрофон (Realtek)» без Array — джек 3.5 мм (стенд 23.11.2026).
    if (/микрофон|microphone/i.test(raw) && /realtek/i.test(raw)) return true;
    return false;
  }

  function pickPreferredInput(inputs) {
    var list = Array.isArray(inputs) ? inputs : [];
    var jack = list.filter(isHeadsetMicDevice);
    var hw = jack.filter(function (d) { return d.isHardware; })[0] || jack[0];
    if (hw) return hw;
    var comm = list.filter(function (d) { return d.isComm; })[0];
    if (comm) return comm;
    var other = list.filter(function (d) {
      return !d.isLaptopArray && !d.isDefault && !d.isComm;
    })[0];
    return other || list[0] || null;
  }

  function pickPreferredOutput(outputs) {
    var list = Array.isArray(outputs) ? outputs : [];
    var hp = list.filter(function (d) {
      var raw = String(d.rawLabel || d.label || '');
      return /наушник|headphone|headset/i.test(raw) && !d.isDefault && !/динамик|speaker/i.test(raw);
    });
    return hp.filter(function (d) { return d.isHardware; })[0]
      || hp[0]
      || list.filter(function (d) { return d.isComm; })[0]
      || list[0]
      || null;
  }

  /**
   * Если prefs пусты / залипли на Array / stale id — поставить гарнитуру
   * (или штатный, если джека нет). Вызывать после enumerateDevices.
   */
  function ensurePreferredAudioPrefs(marked) {
    var prefs = loadAudioPrefs();
    var changed = false;
    var inputs = (marked && marked.inputs) || [];
    var outputs = (marked && marked.outputs) || [];

    var curIn = inputs.filter(function (d) { return d.id === prefs.input; })[0];
    var prefIn = pickPreferredInput(inputs);
    var badIn = !prefs.input
      || !curIn
      || curIn.isLaptopArray
      || curIn.isDefault
      || (curIn.isComm && prefIn && isHeadsetMicDevice(prefIn));
    if (badIn && prefIn && prefs.input !== prefIn.id) {
      prefs.input = prefIn.id;
      changed = true;
    }

    var curOut = outputs.filter(function (d) { return d.id === prefs.output; })[0];
    var prefOut = pickPreferredOutput(outputs);
    var badOut = !prefs.output
      || !curOut
      || /динамик|speaker|display audio|aq27/i.test(String(curOut.rawLabel || curOut.label || ''));
    if (badOut && prefOut && prefs.output !== prefOut.id) {
      prefs.output = prefOut.id;
      changed = true;
    }

    if (changed) saveAudioPrefs(prefs);
    return prefs;
  }

  /**
   * Media constraints с явным устройством.
   *
   * Предпочтение: сохранённый вход (обычно джек «Микрофон Realtek»).
   * Пустой prefs → communications как запас до первого enumerate.
   */
  function audioConstraints() {
    var prefs = loadAudioPrefs();
    var id = String((prefs && prefs.input) || '');
    if (!id) id = 'communications';
    var isAlias = isAudioAliasId(id);
    return {
      audio: {
        deviceId: isAlias ? { ideal: id } : { exact: id },
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
      video: false,
    };
  }

  /** Направить звук на выбранный выход (наушники): AudioContext + <audio>. */
  function applyOutputDevice(audioEl) {
    if (audioEl) remoteAudio = audioEl;
    else ensureRemoteAudio();
    var prefs = loadAudioPrefs();
    if (!prefs.output) return Promise.resolve(false);
    return applyRemoteSink();
  }

  /**
   * Список устройств для UI.
   * enumerateDevices отдаёт пустые label без разрешения на микрофон,
   * поэтому сначала просим доступ — иначе список «Микрофон 1, 2...»
   * без имён, и наушники не отличить.
   */
  function listAudioDevices() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) {
      return Promise.resolve({ inputs: [], outputs: [], error: 'enumerateDevices недоступен' });
    }
    var warm = Promise.resolve();
    if (navigator.mediaDevices.getUserMedia) {
      // Warm-up тоже через communications — иначе Chrome «залипает» на Array
      // и в списке/уровне кажется, что гарнитуры нет.
      warm = navigator.mediaDevices.getUserMedia({
        audio: { deviceId: { ideal: 'communications' } }, video: false,
      })
        .then(function (s) { s.getTracks().forEach(function (t) { t.stop(); }); })
        .catch(function () {
          return navigator.mediaDevices.getUserMedia({ audio: true })
            .then(function (s) { s.getTracks().forEach(function (t) { t.stop(); }); })
            .catch(function () { /* отказали — покажем что есть */ });
        });
    }
    return warm.then(function () {
      return navigator.mediaDevices.enumerateDevices();
    }).then(function (list) {
      var inputs = [];
      var outputs = [];
      (list || []).forEach(function (d) {
        if (d.kind === 'audioinput') {
          inputs.push({ id: d.deviceId, label: d.label || ('Микрофон ' + (inputs.length + 1)) });
        } else if (d.kind === 'audiooutput') {
          outputs.push({ id: d.deviceId, label: d.label || ('Динамик ' + (outputs.length + 1)) });
        }
      });

      // РАЗДЕЛЕНИЕ «СИСТЕМНОГО» И «РЕАЛЬНОГО» УСТРОЙСТВА (23.11.2026).
      //
      // Windows: два «умолчания» — Default Device и Default Communications.
      // Max/Teams → Communications; Chrome без deviceId → Default (часто Array).
      // Плюс Chrome дублирует кодек (default / communications / hardware GUID).
      var markKind = function (d, arr) {
        var raw = String(d.label || '');
        var label = raw.toLowerCase();
        var id = String(d.deviceId || '');
        // Сначала deviceId — надёжнее локализованной подписи.
        var isComm = id === 'communications' || /^communications/.test(id);
        var isDefault = !isComm && (id === 'default' || /^default/.test(id));
        if (!isComm && !isDefault) {
          if (/^связь\s*[—-]/.test(label) || /^communications\s*[—-]/.test(label)) isComm = true;
          else if (/^по умолчанию\s*[—-]/.test(label) || /^default\s*[—-]/.test(label)) isDefault = true;
        }
        var isHw = (!isDefault && !isComm) && (
          /^оборудование\s*[—-]/.test(label) || (id !== '' && id !== 'default' && id !== 'communications')
        );
        var isLaptopArray = isLaptopArrayLabel(raw) && /realtek/i.test(raw);
        var friendly = raw || ('Устройство ' + (arr.length + 1));
        if (isComm) {
          friendly = 'Как в Max / Teams (устройство связи Windows)';
        } else if (isDefault) {
          // Для выходов не пишем «микрофон» — только общее «по умолчанию».
          friendly = 'Обычное «по умолчанию» Windows';
        } else if (isLaptopArray) {
          friendly = friendly.replace(/^(оборудование\s*[—-]?\s*)?/i, '')
            .replace(/\s*\(realtek[^)]*\)\s*$/i, '').trim();
          friendly = 'Встроенный микрофон ноутбука'
            + (friendly ? ' — ' + friendly : '')
            + ' (Realtek)';
        }
        var marked = {
          id: d.deviceId,
          label: friendly,
          rawLabel: raw,
          isDefault: isDefault,
          isComm: isComm,
          isHardware: !!isHw,
          isLaptopArray: !!(isLaptopArray && !isComm),
          isSystem: isDefault || isComm || id === '',
          recommended: false,
          isHeadsetMic: false,
        };
        marked.isHeadsetMic = isHeadsetMicDevice(marked);
        return marked;
      };
      var markedInputs = inputs.map(function (d) { return markKind(d, inputs); });
      var markedOutputs = outputs.map(function (d) { return markKind(d, outputs); });
      var preferredIn = pickPreferredInput(markedInputs);
      markedInputs.forEach(function (d) {
        d.recommended = !!(preferredIn && d.id === preferredIn.id);
      });
      var preferredOut = pickPreferredOutput(markedOutputs);
      var marked = {
        inputs: markedInputs,
        outputs: markedOutputs,
        error: null,
        preferredInputId: preferredIn ? preferredIn.id : '',
        preferredOutputId: preferredOut ? preferredOut.id : '',
        hasHeadphoneHint: markedOutputs.some(function (d) {
          return /наушник|headphone|headset/i.test(String(d.rawLabel || d.label || ''));
        }),
      };
      ensurePreferredAudioPrefs(marked);
      return marked;
    }).catch(function (e) {
      return { inputs: [], outputs: [], error: e.message || String(e) };
    });
  }

  /**
   * ПРОЗВОНИТЬ устройство: воспроизвести короткий тон и замерить уровень.
   * Нужно, когда названия не помогают («Realtek» и там, и там) — сотрудник
   * должен УСЛЫШАТЬ, где его гарнитура. (23.11.2026)
   *
   * @param {string} deviceId — выход, куда играть
   * @returns {Promise<{ok:boolean, error?:string}>}
   */
  function testOutputDevice(deviceId) {
    // ВАЖНО (23.11.2026): первая версия играла тон в ctx.destination
    // (всегда системный выход) и только вызывала setSinkId на чужом
    // <audio> — тон шёл в динамики ноутбука, даже когда выбраны
    // «Наушники». Теперь тон пишем в MediaStream и играем через
    // <audio setSinkId=выбранный> — слышно именно из выбранного устройства.
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return Promise.resolve({ ok: false, error: 'AudioContext недоступен' });

    return Promise.resolve().then(function () {
      var ctx = new AC();
      var dest = ctx.createMediaStreamDestination();
      var osc = ctx.createOscillator();
      var gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = 660;
      gain.gain.value = 0.18;
      osc.connect(gain);
      gain.connect(dest);

      var el = document.createElement('audio');
      el.autoplay = true;
      el.srcObject = dest.stream;

      var sinkP = (deviceId && typeof el.setSinkId === 'function')
        ? el.setSinkId(deviceId).catch(function (e) {
          console.warn('[phone] setSinkId для тона:', e && e.message);
        })
        : Promise.resolve();

      return sinkP.then(function () {
        osc.start();
        return new Promise(function (resolve) {
          setTimeout(function () {
            try { osc.stop(); } catch (_) {}
            try { el.pause(); el.srcObject = null; } catch (_) {}
            try { ctx.close(); } catch (_) {}
            resolve({ ok: true });
          }, 500);
        });
      });
    }).catch(function (e) {
      return { ok: false, error: e.message || String(e) };
    });
  }

  /**
   * Замерить уровень выбранного микрофона: 0..100.
   * Показывает, слышит ли гарнитура голос — «Realtek» в названии ничего
   * не говорит о том, работает ли конкретный вход.
   */
  function micLevelOnce(deviceId) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      return Promise.resolve({ ok: false, error: 'getUserMedia недоступен' });
    }
    var cons;
    if (!deviceId) {
      cons = audioConstraints();
    } else {
      var mid = String(deviceId);
      var alias = isAudioAliasId(mid);
      cons = {
        audio: {
          deviceId: alias ? { ideal: mid } : { exact: mid },
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
        video: false,
      };
    }

    return navigator.mediaDevices.getUserMedia(cons).then(function (stream) {
      var AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) { stream.getTracks().forEach(function (t) { t.stop(); }); return { ok: false, error: 'AudioContext' }; }
      var ctx = new AC();
      var src = ctx.createMediaStreamSource(stream);
      var an = ctx.createAnalyser();
      an.fftSize = 512;
      src.connect(an);
      var buf = new Uint8Array(an.frequencyBinCount);

      return new Promise(function (resolve) {
        var peak = 0;
        var started = Date.now();
        var timer = setInterval(function () {
          an.getByteFrequencyData(buf);
          var max = 0;
          for (var i = 0; i < buf.length; i++) if (buf[i] > max) max = buf[i];
          if (max > peak) peak = max;
          if (Date.now() - started > 1800) {
            clearInterval(timer);
            try { ctx.close(); } catch (_) {}
            stream.getTracks().forEach(function (t) { t.stop(); });
            resolve({ ok: true, level: Math.round((peak / 255) * 100), label: (stream.getAudioTracks()[0] || {}).label || null });
          }
        }, 100);
      });
    }).catch(function (e) {
      return { ok: false, error: e.message || String(e) };
    });
  }

  /**
   * Сменить микрофон. В активном разговоре заменяем трек в живом
   * RTCPeerConnection — звонок не рвётся.
   */
  function switchInputDevice(deviceId) {
    var prefs = loadAudioPrefs();
    prefs.input = deviceId || '';
    saveAudioPrefs(prefs);

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      return Promise.resolve({ ok: false, error: 'getUserMedia недоступен' });
    }

    // Берём constraints для КОНКРЕТНОГО id, а не только из prefs:
    // иначе между save и getUserMedia мог проскочить старый exact.
    var cons;
    var id = String(deviceId || '') || 'communications';
    var isAlias = isAudioAliasId(id);
    cons = {
      audio: {
        deviceId: isAlias ? { ideal: id } : { exact: id },
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
      video: false,
    };

    return navigator.mediaDevices.getUserMedia(cons).then(function (stream) {
      var track = stream.getAudioTracks()[0];
      if (!track) return { ok: false, error: 'нет аудиотрека' };

      var replaced = false;
      try {
        if (typeof activeSession !== 'undefined' && activeSession) {
          var pc = activeSession.connection;
          if (pc && pc.getSenders) {
            pc.getSenders().forEach(function (sender) {
              if (sender && sender.track && sender.track.kind === 'audio') {
                try { sender.replaceTrack(track); replaced = true; } catch (_) {}
              }
            });
          }
        }
      } catch (_) { /* не в разговоре — просто запомнили выбор */ }

      // Если трек не заменили в звонке — останавливаем временный stream,
      // иначе микрофон остаётся «занят» до перезагрузки вкладки.
      if (!replaced) {
        try { stream.getTracks().forEach(function (t) { t.stop(); }); } catch (_) {}
      }

      return {
        ok: true,
        replaced: replaced,
        label: track.label || null,
        // Подсказка UI: «Набор микрофонов» = ноут, не гарнитура.
        isLaptopArray: /набор микрофонов|microphone array/i.test(String(track.label || '')),
      };
    }).catch(function (e) {
      return { ok: false, error: e.message || String(e) };
    });
  }

  /** Сменить выход (наушники/колонки). */
  function switchOutputDevice(deviceId) {
    var prefs = loadAudioPrefs();
    prefs.output = deviceId || '';
    saveAudioPrefs(prefs);
    var el = (typeof ensureRemoteAudio === 'function') ? ensureRemoteAudio() : null;
    return applyOutputDevice(el).then(function (ok) {
      return { ok: true, applied: ok };
    });
  }

  /** Constraints для answer() — JsSIP читает их из аргументов, не из UA. */
  function answerConstraints() {
    return audioConstraints();
  }

  function placeLocalCall(digits) {
    if (!(ua && hasJsSIP() && sipRegistered)) return null;
    var domain = credentials ? sipDomainFromWs(wsUrlFromCreds(credentials)) : location.hostname;
    var session = ua.call('sip:' + digits + '@' + domain, {
      mediaConstraints: audioConstraints(),
      pcConfig: pcConfig,
    });
    if (session) bindSession(session);
    setState(STATES.ringing, { number: digits, outbound: true });
    return { ok: true, via: 'webrtc' };
  }

  /** Серверный путь исходящего. При 409 via:'webrtc' — повторить локально
   *  (сервер по AMI-факту сказал, что браузер доступен — правка 5). */
  function callViaServer(digits, via) {
    return pbxApi('/call/outbound', { method: 'POST', body: JSON.stringify({ number: digits, via: via || null }) })
      .then(function (r) {
        if (r && r.channel) callMeta.channel = r.channel;
        if (r && r.pbx_uid) callMeta.pbx_uid = r.pbx_uid;
        setState(STATES.ringing, { number: digits, outbound: true });
        return r;
      })
      .catch(function (e) {
        var msg = String((e && e.message) || '');
        var viaErr = e && e.via;
        // 409 via:'webrtc' → сервер говорит: браузер доступен (AMI-факт).
        // Не показываем ошибку — повторяем звонок из браузера.
        // НО: если сотрудник ЯВНО выбрал мобильный, 409 игнорируем — он не
        // хочет в браузер, у него может не быть гарнитуры.
        if (via === 'mobile') {
          throw e;
        }
        if (viaErr === 'webrtc' || /инициируется из браузера|webrtc/i.test(msg)) {
          var r = null;
          try { r = placeLocalCall(digits); } catch (_) {}
          if (r) return r;
          throw new Error('Браузер не на связи. Обновите страницу (F5) и повторите.');
        }
        throw e;
      });
  }

  /**
   * Retry протухшего локального звонка (5c): Asterisk вернул UNAVAILABLE/NOT_FOUND
   * (контакт протух) → поднимаем регистрацию и повторяем; если не поднялось за
   * 2с — идём серверным путём (там правка 5 решит по AMI-факту).
   * Вызывается ТОЛЬКО из session 'failed' при точном whitelist cause и один раз.
   */
  function retryViaServer(digits) {
    if (outboundRetried) return Promise.resolve(false);
    outboundRetried = true;
    return api.ensureRegistered()
      .then(function () { return api.waitRegistered(2000); })
      .then(function (ok) {
        if (ok && ua && hasJsSIP() && sipRegistered) {
          try { return !!placeLocalCall(digits); } catch (_) { /* ниже серверный путь */ }
        }
        return callViaServer(digits).then(function () { return true; });
      })
      .catch(function () { return false; });
  }

  var api = {
    STATES: STATES,
    getState: function () { return state; },
    getMode: function () { return mode; },
    isLeader: function () { return isLeader; },
    isTakeover: function () { return takeover; },
    isInCallOrRinging: function () {
      return state === STATES.ringing || state === STATES.in_call || state === STATES.held;
    },
    isOnLine: function () { return isOnLineState(); },
    shouldDeferShellReload: function () {
      return api.isInCallOrRinging() ||
        state === STATES.on_line_browser ||
        state === STATES.on_line_mobile;
    },
    markPendingReload: function () { _pendingReload = true; emit('reload_deferred', {}); },
    consumePendingReload: function () {
      var v = _pendingReload;
      _pendingReload = false;
      return v;
    },
    getCallMeta: function () { return Object.assign({}, callMeta); },

    /** Apply SSE/AGI ring metadata (channel, pbx_uid) before answer/transfer. */
    applyIncoming: function (meta) {
      meta = meta || {};
      callMeta = Object.assign({}, callMeta, {
        number: meta.number || meta.from || meta.from_number || callMeta.number,
        direction: 'inbound',
        channel: meta.channel || callMeta.channel || null,
        pbx_uid: meta.pbx_uid || (meta.call_id ? String(meta.call_id).replace(/^pbx_/, '') : callMeta.pbx_uid) || null,
        call_id: meta.call_id || callMeta.call_id || null,
        history_id: meta.history_id || callMeta.history_id || null,
        lookup: meta.lookup || callMeta.lookup || {},
        via: mode === 'mobile' ? 'mobile' : (callMeta.via || null),
      });
      setState(STATES.ringing, { number: callMeta.number, callMeta: callMeta });
      emit('incoming', { number: callMeta.number, callMeta: callMeta });
      return callMeta;
    },

    /**
     * Входящий ушёл на МОБИЛЬНЫЙ оператора (via='mobile').
     * Браузер ничего не звенит и не поднимает WebRTC — только тихий баннер
     * с карточкой. Перевод доступен по pbx_uid после «Я ответил».
     */
    applyMobileIncoming: function (meta) {
      meta = meta || {};
      callMeta = Object.assign({}, callMeta, {
        number: meta.number || meta.from || meta.from_number || callMeta.number,
        direction: 'inbound',
        channel: meta.channel || callMeta.channel || null,
        pbx_uid: meta.pbx_uid || (meta.call_id ? String(meta.call_id).replace(/^pbx_/, '') : callMeta.pbx_uid) || null,
        call_id: meta.call_id || callMeta.call_id || null,
        history_id: meta.history_id || callMeta.history_id || null,
        lookup: meta.lookup || callMeta.lookup || {},
        via: 'mobile',
        is_duty: !!meta.is_duty,
      });
      // Баннер не зависит от режима приёма: звонок уже на телефоне.
      // Режим 'browser' у дежурного — норма, его не переключаем.
      setState(STATES.ringing, { number: callMeta.number, callMeta: callMeta });
      emit('incoming_mobile', { number: callMeta.number, callMeta: callMeta });
      return callMeta;
    },

    /**
     * Оператор ответил на мобильном: UI → in_call без WebRTC-сессии.
     * Нужно, чтобы открыть «Перевести» (кнопка живёт в incall).
     */
    markMobileAnswered: function () {
      // Звонок пришёл на телефон — неважно, какой режим стоял у оператора
      // (дежурный может быть в 'browser', но принимает с мобильного).
      if (mode !== 'mobile' && !(callMeta && callMeta.via === 'mobile')) {
        return { ok: false, reason: 'not_mobile' };
      }
      if (state !== STATES.ringing && state !== STATES.in_call) {
        return { ok: false, reason: 'not_ringing' };
      }
      callMeta = Object.assign({}, callMeta, { via: 'mobile', answered_mobile: true });
      setState(STATES.in_call, { number: callMeta.number, callMeta: callMeta });
      emit('connected', { number: callMeta.number, callMeta: callMeta, via: 'mobile' });
      return { ok: true };
    },

    isMobileReceive: function () {
      return mode === 'mobile' || !!(callMeta && callMeta.via === 'mobile');
    },

    checkMic: function () {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        return Promise.resolve({ ok: false, error: 'getUserMedia недоступен' });
      }
      // Проверяем ИМЕННО выбранное устройство (23.11.2026). Раньше стояло
      // {audio:true} — проверялся микрофон по умолчанию, и «проверка прошла»
      // ничего не говорила о гарнитуре, которую подключил сотрудник.
      return navigator.mediaDevices.getUserMedia(audioConstraints())
        .then(function (stream) {
          var track = stream.getAudioTracks()[0];
          var label = track ? track.label : null;
          localStream = stream;
          stream.getTracks().forEach(function (t) { t.stop(); });
          localStream = null;
          // Отдаём название устройства — сотрудник увидит, что реально слушает.
          return { ok: true, label: label };
        })
        .catch(function (e) {
          return { ok: false, error: e.message || String(e) };
        });
    },

    /**
     * Регистрация SIP без постановки на линию.
     * Сотрудник может звонить из браузера, но входящие к нему не идут.
     */
    register: function (receiveMode) {
      receiveMode = receiveMode === 'mobile' ? 'mobile' : 'browser';
      rememberLastMode(receiveMode);
      return holdLeaderLock().then(function (got) {
        if (!got) return { ok: false, reason: 'takeover' };
        mode = receiveMode;
        return pbxApi('/softphone/credentials')
          .then(function (creds) {
            credentials = creds;
            if (!creds.sip_password) {
              return pbxApi('/softphone/credentials?regenerate=1').then(function (c2) {
                credentials = c2;
                startUA(c2);
              });
            }
          startUA(creds);
          return { ok: true, mode: receiveMode };
        })
        .catch(function (e) {
          releaseLeader();
          mode = null;
          throw e;
        });
    });
  },

    /**
     * Ленивая регистрация SIP «для исходящих» без занятия линии.
     * Нужна, чтобы любой сотрудник мог звонить ИЗ БРАУЗЕРА (медиа в браузере),
     * не вставая на линию и не перехватывая входящие у дежурного.
     *
     * Намеренно НЕ берёт leader-lock и не ставит on_line:
     *  - регистрация только для исходящих безопасна и в нескольких вкладках;
     *  - иначе вкладка, позвонившая один раз, «заперла» бы кнопку «На линии»
     *    в остальных вкладках того же браузера.
     */
    ensureRegistered: function () {
      if (sipRegistered && ua) return Promise.resolve({ ok: true, already: true });
      if (!mode) mode = defaultReceiveMode();
      return pbxApi('/softphone/credentials')
        .then(function (creds) {
          credentials = creds;
          if (!creds.sip_password) {
            return pbxApi('/softphone/credentials?regenerate=1').then(function (c2) {
              credentials = c2;
              startUA(c2);
              provisionOnce();
              return { ok: true, mode: mode, outboundOnly: true };
            });
          }
          startUA(creds);
          provisionOnce();
          return { ok: true, mode: mode, outboundOnly: true };
        });
    },

    /** Ждём фактическую SIP-регистрацию (событие registered), макс ~4с. */
    waitRegistered: function (timeoutMs) {
      if (sipRegistered) return Promise.resolve(true);
      var deadline = Date.now() + (timeoutMs || 4000);
      return new Promise(function (resolve) {
        (function poll() {
          if (sipRegistered) return resolve(true);
          if (Date.now() > deadline) return resolve(false);
          setTimeout(poll, 150);
        })();
      });
    },

    /** Встать на линию (multi-line, V442): SIP + on_line=true у себя.
     *  Других операторов НЕ снимаем — на линии может быть несколько человек,
     *  входящий звонит всем и достаётся первому ответившему. */
    goOnDuty: function (receiveMode) {
      if (receiveMode !== 'mobile' && receiveMode !== 'browser' && receiveMode !== 'both') {
        receiveMode = defaultReceiveMode();
      }
      if (receiveMode !== 'mobile') receiveMode = 'browser';
      rememberLastMode(receiveMode);
      try { sessionStorage.setItem(REJOIN_KEY, receiveMode); } catch (_) {}
      // ПРАВКА D (16.10.2026): идемпотентность — если уже на линии в этом же
      // режиме с живой регистрацией, НЕ повторяем register()+claim-line.
      if (onDuty && mode === receiveMode && sipRegistered && ua) {
        return Promise.resolve({ ok: true, already: true, mode: receiveMode });
      }
      return api.register(receiveMode).then(function (r) {
        if (!r.ok) return r;
        return pbxApi('/operator/claim-line', {
          method: 'POST',
          body: JSON.stringify({ receive_mode: receiveMode }),
        }).then(function (claim) {
          onDuty = true;
          setState(receiveMode === 'mobile' ? STATES.on_line_mobile : STATES.on_line_browser);
          startHeartbeat();
          emit('on_line_count', { count: (claim && claim.onLineCount) || 1 });
          return { ok: true, ...claim };
        }).catch(function (e) {
          stopHeartbeat();
          onDuty = false;
          setState(STATES.offline);
          throw e;
        });
      });
    },

    /** Совместимость: «на линии» = регистрация + постановка (кнопка в панели). */
    goOnline: function (receiveMode) {
      return api.goOnDuty(receiveMode);
    },

    /** Локально сойти с линии без серверного вызова.
     *
     * Вызывается, когда сервер сообщил on_line=false: фоновая гигиена
     * (stale heartbeat / конец смены) сняла нас с очереди входящих.
     * MULTI-LINE (V442): линию больше никто не «забирает» — перехвата нет.
     *
     * ИНЦИДЕНТ 27.10.2026: если идёт разговор — медиа НЕ трогаем (не зовём
     * terminate/ua.stop), иначе снятие с линии обрывало живого клиента.
     */
    applyLineTaken: function () {
      stopHeartbeat();
      var inCall = !!activeSession && (state === STATES.in_call || state === STATES.held);
      if (inCall) {
        // Разговор не прерываем: гасим только присутствие, чтобы новые
        // входящие не шли на нас. Режим (mode) НЕ обнуляем — нужен для
        // повторной постановки после reload.
        onDuty = false;
        isLeader = false;
        releaseLeader();
        emit('line_released', { reason: 'line_released', inCall: true });
        return { ok: true, reason: 'line_released', keptCall: true };
      }
      if (activeSession) {
        try { activeSession.terminate(); } catch (_) {}
        activeSession = null;
      }
      if (ua) { try { ua.stop(); } catch (_) {} ua = null; }
      // mode сохраняем — иначе после снятия гигиеной F5 ставит browser.
      credentials = null;
      onDuty = false;
      setState(STATES.offline);
      releaseLeader();
      emit('offline', {});
      maybeConsumePendingReload();
      return { ok: true, reason: 'line_taken' };
    },

    goOffline: function () {
      stopHeartbeat();
      // Явный сход: режим в localStorage (следующая постановка), REJOIN снимаем —
      // иначе F5 вернул бы на линию против решения. pagehide/beacon сам
      // пишет REJOIN перед уходом (reload → возврат).
      try {
        rememberLastMode(mode || defaultReceiveMode());
        sessionStorage.removeItem(REJOIN_KEY);
      } catch (_) {}
      return pbxApi('/operator/status', { method: 'POST', body: JSON.stringify({ on_line: false }) })
        .catch(function () {})
        .then(function () {
          if (activeSession) {
            try { activeSession.terminate(); } catch (_) {}
            activeSession = null;
          }
          if (ua) {
            try { ua.stop(); } catch (_) {}
            ua = null;
          }
          // mode не обнуляем — дефолт для следующей постановки.
          credentials = null;
          onDuty = false;
          setState(STATES.offline);
          releaseLeader();
          emit('offline', {});
          maybeConsumePendingReload();
          return { ok: true };
        });
    },

    answer: function () {
      if (!activeSession && !callMeta.channel && !callMeta.pbx_uid) {
        emit('error', { message: 'Телефон не зарегистрирован / нет активного звонка' });
        return Promise.reject(new Error('Телефон не зарегистрирован / нет активного звонка'));
      }
      if (activeSession) {
        try {
          // pcConfig и здесь: JsSIP читает его из аргументов answer(), не из UA.
          activeSession.answer({ mediaConstraints: audioConstraints(), pcConfig: pcConfig });
        } catch (e) {
          return Promise.reject(e);
        }
      }
      return pbxApi('/call/answer', {
        method: 'POST',
        body: JSON.stringify({
          channel: callMeta.channel,
          pbx_uid: callMeta.pbx_uid,
          call_id: callMeta.call_id,
        }),
      }).then(function () {
        setState(STATES.in_call);
        return { ok: true };
      });
    },

    hangup: function () {
      if (activeSession) {
        try { activeSession.terminate(); } catch (_) {}
      }
      var uid = '';
      try {
        var a = JSON.parse(localStorage.getItem('asgard_user') || '{}');
        uid = (a && a.id) || (a && a.user && a.user.id) || '';
      } catch (_) {}
      return pbxApi('/call/hangup', { method: 'POST', body: JSON.stringify({
        channel: callMeta.channel,
        pbx_uid: callMeta.pbx_uid,
        call_id: callMeta.call_id,
        user_id: uid || undefined,
        direction: callMeta.direction,
        // ОТКАЗ vs ЗАВЕРШЕНИЕ (02.11.2026). Пока звонок ещё звонит и его не
        // подняли, снимаем ТОЛЬКО свой канал: при параллельном обзвоне один
        // оператор не должен рвать звонок другому. При активном разговоре
        // сбрасываем все плечи — клиент должен уйти.
        decline: state === STATES.ringing,
        state: state === STATES.ringing ? 'ringing' : 'incall',
      }) })
        .catch(function () {})
        .then(function () {
          // Порядок: сначала состояние (закроет окно), потом очистка callMeta.
          setState(onDuty ? (mode === 'mobile' ? STATES.on_line_mobile : STATES.on_line_browser) : STATES.offline);
          callMeta = {};
          emit('hangup', {});
          maybeConsumePendingReload();
          return { ok: true };
        });
    },

    transferStatus: function (status, extra) {
      emit('transfer_status', Object.assign({ status: status || 'unknown' }, extra || {}));
    },

    setMuted: function (on) {
      micMuted = on !== false;
      if (localStream) {
        localStream.getAudioTracks().forEach(function (t) {
          t.enabled = !micMuted;
        });
      }
      if (activeSession) {
        try {
          if (micMuted && activeSession.mute) activeSession.mute({ audio: true });
          else if (!micMuted && activeSession.unmute) activeSession.unmute({ audio: true });
        } catch (_) {}
      }
      emit('mute', { muted: micMuted });
      return Promise.resolve({ ok: true, muted: micMuted });
    },

    isMuted: function () {
      return micMuted;
    },

    /**
     * ТОНАЛЬНЫЙ НАБОР ВО ВРЕМЯ РАЗГОВОРА (30.11.2026).
     *
     * Жалоба: «Хосе звонит по добавочному, его просят ввести цифры, а
     * клавиатуры нет». Кнопка «Клавиши» в панели существовала, но открывала
     * НАБОР НОМЕРА (openDialPad) — нажатия дописывались в поле ввода и никуда
     * не уходили. Отправить DTMF в живой звонок было нечем: в phone_core
     * вообще не было метода.
     *
     * Теперь: если идёт разговор — цифры уходят в медиа-тракт через
     * RTCDTMFSender (session.sendDTMF у JsSIP). Если разговора нет — просто
     * добавляем к набираемому номеру, как раньше.
     *
     * @param {string} digit — '0'..'9', '*', '#', допускается строка
     * @returns {Promise<{ok:boolean, sent?:string, reason?:string}>}
     */
    sendDTMF: function (digit) {
      var chunk = String(digit == null ? '' : digit).replace(/[^0-9*#]/g, '');
      if (!chunk) return Promise.resolve({ ok: false, reason: 'empty' });
      if (!activeSession) return Promise.resolve({ ok: false, reason: 'no_call' });

      // JsSIP: RTCSession.sendDTMF(digit|string, {duration, interToneGap})
      try {
        if (typeof activeSession.sendDTMF === 'function') {
          activeSession.sendDTMF(chunk, { duration: 200, interToneGap: 120 });
          emit('dtmf', { digits: chunk });
          return Promise.resolve({ ok: true, sent: chunk });
        }
      } catch (e) {
        return Promise.resolve({ ok: false, reason: (e && e.message) || 'send_failed' });
      }

      // Запасной путь: пир-соединение уже поднято, но session-метода нет
      // (другая сборка JsSIP). Берём sender из общего PC.
      try {
        var pc = activeSession.connection;
        if (pc && pc.getSenders) {
          var sender = pc.getSenders().find(function (s) { return s.dtmf; });
          if (sender && sender.dtmf) {
            sender.dtmf.insertDTMF(chunk, 200, 120);
            emit('dtmf', { digits: chunk });
            return Promise.resolve({ ok: true, sent: chunk });
          }
        }
      } catch (_) { /* ниже вернём причину */ }

      return Promise.resolve({ ok: false, reason: 'dtmf_unavailable' });
    },

    /** Идёт ли разговор (для панели: показывать переключатель в наборе/в звонке). */
    isInCall: function () {
      return !!activeSession && (state === STATES.in_call || state === STATES.held);
    },

    hold: function (holdOn) {
      var wantHold = holdOn !== false;
      if (activeSession && activeSession.isReady && activeSession.isReady()) {
        try {
          if (wantHold && activeSession.hold) activeSession.hold();
          else if (!wantHold && activeSession.unhold) activeSession.unhold();
        } catch (_) {}
      }
      return pbxApi('/call/hold', {
        method: 'POST',
        body: JSON.stringify({ channel: callMeta.channel, hold: wantHold }),
      }).then(function () {
        setState(wantHold ? STATES.held : STATES.in_call);
        return { ok: true, hold: wantHold };
      });
    },

    transfer: function (kind, target, targetMode) {
      kind = kind === 'consult' ? 'consult' : 'blind';
      // Для WebRTC-звонка канала в Asterisk ещё нет (плечо переводит Asterisk по
      // pbx_uid). Передаём pbx_uid и call_id — сервер сам найдёт канал.
      // target_mode: 'webrtc' (СРМ) или 'mobile' (телефон) — выбор оператора.
      var body = { channel: callMeta.channel, pbx_uid: callMeta.pbx_uid, call_id: callMeta.call_id, target: target, mode: kind, target_mode: targetMode || undefined };
      if (kind === 'consult' && consultSession) {
        body.consult_channel = consultSession.id;
      }
      return pbxApi('/call/transfer', { method: 'POST', body: JSON.stringify(body) })
        .then(function (r) {
          emit('transfer', { kind: kind, target: target });
          return r;
        })
        .catch(function (e) {
          var msg = (e && e.message) || '';
          // ИНЦИДЕНТ 28.10.2026: перевод «не удался» — НЕ дозваниваемся сами.
          // Раньше при ошибке канала фронт звонил на цель через /call/outbound
          // (transfer:'gsm'), то есть оператор сбрасывал клиента и звонил коллеге
          // как обычный исходящий («Дима сбросил меня и сам созвонился с Викой,
          // а должен был перевести»). Это потеря живого клиента — запрещено.
          // Правильное поведение при неудаче: оставить клиента на линии и
          // показать оператору причину, разговор не рвать.
          var why = /channel required/i.test(msg)
            ? 'не нашли плечо звонка в Asterisk'
            : msg;
          emit('transfer_failed', { kind: kind, target: target, reason: why });
          throw new Error('Перевод не выполнен (' + why + '). Клиент остался на линии — повторите перевод.');
        });
    },

    /**
     * Исходящий звонок.
     *
     * @param {string} number
     * @param {string} [via] — 'webrtc' | 'mobile'. Не задан = автовыбор
     *   (как было: браузер, если зарегистрирован, иначе мобильный).
     *
     * ВЫБОР КАНАЛА (22.11.2026). Раньше система решала сама, и сотрудник
     * без гарнитуры не мог позвонить: браузер зарегистрирован — звонок
     * уходил только туда. Теперь UI спрашивает «говорить в браузере» или
     * «сначала позвонить мне», и решение передаётся сюда.
     *
     * Режим 'mobile': Asterisk сначала звонит СОТРУДНИКУ на телефон, тот
     * берёт — и только тогда набирается клиент. Запись идёт: в контексте
     * outbound-crm стоит MixMonitor.
     */
    outbound: function (number, via) {
      var digits = normalizePhone(number);
      if (!digits) return Promise.reject(new Error('Некорректный номер'));
      callMeta = { number: digits, direction: 'outbound', requestedVia: via || null };
      // ПРАВКА 5c (12.10.2026): сброс ограничителя retry в НАЧАЛЕ нового звонка —
      // иначе после первого retry повторные звонки в той же сессии не смогли бы
      // сделать fallback (флаг остался бы взведён от прошлого звонка).
      outboundRetried = false;
      pendingOutbound = digits;

      // Явно выбран мобильный — не пытаемся поднимать WebRTC вообще.
      // Иначе на телефоне с плохим микрофоном звонок уйдёт в браузер,
      // которого сотрудник не просил.
      if (via === 'mobile') {
        setState(STATES.ringing, { number: digits, outbound: true, via: 'mobile' });
        return callViaServer(digits, 'mobile').then(function (r) {
          // Сервер отвечает via:'gsm' (канал mango-trunk); для UI это «mobile».
          return Object.assign({}, r || {}, { via: 'mobile' });
        });
      }

      // Явно выбран браузер: поднимаем SIP и звоним оттуда. Если поднять
      // не удалось — падаем на серверный путь, чтобы звонок не сорвался.
      var prep = (sipRegistered && ua) ? Promise.resolve(true) : api
        .ensureRegistered()
        .then(function () { return api.waitRegistered(4000); })
        .catch(function () { return false; });
      return prep.then(function (ok) {
        if (ok && ua && hasJsSIP() && sipRegistered) {
          var domain = credentials ? sipDomainFromWs(wsUrlFromCreds(credentials)) : location.hostname;
          // ВАЖНО (корень тишины в звонках, 10.10.2026): JsSIP НЕ берёт pcConfig
          // из конфигурации UA — он читает его из аргументов call():
          //   u = R.cloneObject(n.pcConfig, { iceServers: [] })
          // Поэтому без явной передачи iceServers здесь сбор кандидатов идёт с
          // пустым списком STUN/TURN → в SDP только приватные host-кандидаты
          // (srflx=0, relay=0) → медиа-путь не строится и в трубке тишина.
          var session = ua.call('sip:' + digits + '@' + domain, {
            mediaConstraints: audioConstraints(),
            pcConfig: pcConfig,
          });
          if (session) bindSession(session);
          setState(STATES.ringing, { number: digits, outbound: true });
          return { ok: true, via: 'webrtc' };
        }
        // WebRTC не поднялся. Раньше здесь молча уходили на callViaServer(null) →
        // Asterisk звонил СОТРУДНИКУ на мобильный, потом клиенту (инцидент
        // 23.11.2026: «набирал из браузера — сначала позвонил мне, потом Путкову»).
        // На мобильный — ТОЛЬКО при явном via:'mobile' (ветка выше). Иначе
        // либо дожимаем браузер через 409-ретрай, либо честная ошибка.
        if (via === 'webrtc') {
          return callViaServer(digits, 'webrtc');
        }
        return Promise.reject(new Error(
          'Браузер не на связи. Обновите страницу (F5) или выберите «Сначала позвонить мне».'
        ));
      });
    },

  /**
   * ВЫБОР АУДИОУСТРОЙСТВ (23.11.2026).
   *
   * Жалоба: «подключил наушники, но CRM их не видит и использует микрофон
   * ноутбука». Причина: везде стояло getUserMedia({audio:true}) и
   * mediaConstraints:{audio:true} — без deviceId. Браузер берёт СИСТЕМНОЕ
   * устройство по умолчанию, а оно в Windows не всегда переключается на
   * наушники при подключении (особенно Bluetooth и USB-гарнитуры).
   *
   * Теперь: список устройств + явный deviceId в constraints. Выбор
   * запоминается в localStorage и переживает перезагрузку. Устройство можно
   * сменить в разговоре — трек заменяется без разрыва звонка.
   *
   * Ниже — публичные методы объекта AsgardPhone; сами функции объявлены
   * выше по модулю (audioConstraints, listAudioDevices и т.д.).
   */

  /**
   * Исходящий с выбором канала. Единая точка для ВСЕХ кнопок «позвонить»:
   * из журнала, из карточки контакта, из набора номера.
   *
   * Спрашиваем каждый раз (решение заказчика): обстоятельства меняются —
   * гарнитура сломалась, сижу в машине, шумно в цеху. Выбор запоминается
   * только как предустановка в диалоге, но не отключает вопрос.
   *
   * @param {string} number
   * @param {object} [opts] — {silent:true} чтобы не спрашивать (внутренние
   *   переадресации, где канал уже определён)
   */
  outboundAsk: function (number, opts) {
    opts = opts || {};
    var self = this;
    if (opts.silent || !window.AsgardOutboundChoice) {
      return self.outbound(number, opts.via);
    }
    return window.AsgardOutboundChoice.ask(number, opts.hint).then(function (via) {
      if (!via) return { ok: false, cancelled: true };   // передумал
      return self.outbound(number, via);
    });
  },

  /* ── Публичный API устройств ─────────────────────────────────────── */

  listAudioDevices: listAudioDevices,
  audioPrefs: loadAudioPrefs,
  ensurePreferredAudioPrefs: function () {
    return listAudioDevices().then(function (res) {
      return { prefs: loadAudioPrefs(), devices: res };
    });
  },
  audioConstraints: audioConstraints,
  answerConstraints: answerConstraints,
  switchInputDevice: switchInputDevice,
  switchOutputDevice: switchOutputDevice,
  testOutputDevice: testOutputDevice,
  micLevelOnce: micLevelOnce,
  applyOutputDevice: function () {
    return applyOutputDevice((typeof ensureRemoteAudio === 'function') ? ensureRemoteAudio() : null);
  },

    claimTab: function () {
      // Перехват линии: SIP-регистрация + снятие on_line у прежнего владельца
      // (не только между вкладками одного браузера).
      var m = mode || defaultReceiveMode();
      return api.goOffline().then(function () {
        return api.goOnDuty(m);
      });
    },

    playRemoteAudio: function () {
      var a = ensureRemoteAudio();
      if (a.srcObject) return a.play().catch(function (e) { emit('audio_blocked', { error: e.message }); });
      return Promise.resolve();
    },

    /** Громкость входящего звука (0..3). 1 = обычная, >1 — усиление. */
    setVolume: function (v) {
      var n = Number(v);
      if (!Number.isFinite(n)) return remoteVolume;
      remoteVolume = Math.max(0, Math.min(3, n));
      try { localStorage.setItem('asgard_phone_volume', String(remoteVolume)); } catch (_) {}
      applyRemoteVolume();
      if (remoteGain) { try { remoteGain.gain.value = remoteVolume; } catch (_) {} }
      // Если WebAudio не поднялся (например, запрет политики) — применим к элементу.
      if (remoteAudio && !remoteGain) { try { remoteAudio.volume = Math.min(1, remoteVolume); } catch (_) {} }
      emit('volume', { volume: remoteVolume });
      return remoteVolume;
    },
    getVolume: function () { return remoteVolume; },

    getSipRegistered: function () { return sipRegistered; },
  };

  window.AsgardPhone = api;
  emit('ready', {});

  // ВОЗВРАТ НА ЛИНИЮ ПОСЛЕ ПЕРЕЗАГРУЗКИ (инцидент 28.10.2026).
  // Оператор стоял на линии, нажал Ctrl+Shift+R — pagehide снял on_line=false,
  // и после загрузки сотрудник оказывался «не на линии» без объяснения.
  // Если пометка о намерении есть (sessionStorage), сами встаём обратно.
  // Пометка НЕ переживает закрытие вкладки, поэтому случайный уход с линии
  // через закрытие окна не превращается в бесконечный авто-возврат.
  try {
    var rejoinMode = sessionStorage.getItem(REJOIN_KEY);
    if (rejoinMode && !isOnLineState()) {
      sessionStorage.removeItem(REJOIN_KEY);
      setTimeout(function () {
        api.goOnline(rejoinMode === 'mobile' ? 'mobile' : 'browser').catch(function () {});
      }, 800);
    }
  } catch (_) {}

  // Клик-ту-колл (CRM) открывает этот URL после приёма вызова на телефоне оператора.
  try {
    if (/[?&]call=1/.test(location.search)) {
      var savedMode = null;
      try { savedMode = localStorage.getItem(LAST_MODE_KEY) || localStorage.getItem('asgard_phone_mode'); } catch (_) {}
      if (!isOnLineState() && savedMode) {
        var cleanUrl = location.pathname + location.hash;
        try { history.replaceState(null, '', cleanUrl); } catch (_) {}
        setTimeout(function () {
          api.goOnline(savedMode === 'mobile' ? 'mobile' : 'browser').catch(function () {});
        }, 600);
      }
    }
  } catch (_) {}
})();
