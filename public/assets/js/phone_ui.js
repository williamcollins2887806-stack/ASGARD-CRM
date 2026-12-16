/**
 * ASGARD CRM — PBX softphone UI (header + cards)
 */
(function () {
  'use strict';

  // Телефония — DENY-список (синхронно с canUseTelephony на бэке).
  // Whitelist отсекал реальные рабочие роли (OFFICE_MANAGER) — заменено 16.10.2026.
  var TEL_DENY_ROLES = ['BOT', 'FIELD_WORKER'];
  var esc = function (s) {
    if (s == null) return '';
    var d = document.createElement('div');
    d.appendChild(document.createTextNode(String(s)));
    return d.innerHTML;
  };
  var toast = function (title, msg, type) {
    if (window.AsgardUI && AsgardUI.toast) AsgardUI.toast(title, msg || '', type || 'ok');
  };

  var dom = {};
  var timerId = null;
  var timerStart = 0;
  var noteTimer = null;
  var noteKey = 'asgard_phone_note';
  var dockMini = false;
  var incomingPulseTimer = null;
  var ringbackTimer = null;
  // true, когда абонент уже дозванивается (есть ответ 180/early) — тогда
  // панель показывает «Гудки…», а не «Соединение…».
  var ringingStarted = false;
  var transferMode = 'blind';
  var transferChannel = 'webrtc';
  var soundEnabled = localStorage.getItem('tel:sound') !== '0';
  var audioCtx = null;
  // Гибрид с Huginn-рейлом: пока док доступен, звонок живёт в его панели (#hgPanel),
  // .ph-card / .ph-bar остаются запасным UI для узких экранов и /h/ без дока.
  var uiMode = 'idle'; // idle | incoming | incall
  var lastIncoming = null;
  var lastCallDetail = null;
  var callStartedAt = 0;
  var panelEl = null;
  var autoOpened = null;
  var missedUnack = 0;
  var railStatus = 'offline';
  var badgeTimer = null;
  var SVG = function (paths) {
    return '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + paths + '</svg>';
  };
  var SVG_DOCK = function (paths) {
    return '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + paths + '</svg>';
  };
  var SVG_FILL = function (paths) {
    return '<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" stroke="none" aria-hidden="true">' + paths + '</svg>';
  };
  var SVG_STROKE = function (paths) {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"'
      + ' stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + paths + '</svg>';
  };
  // Иконка-трубка направления звонка для строки журнала (вид как в ТГ):
  // отдельный элемент слева от аватара, а не стрелка поверх круга.
  var CALL_DIR_SVG = {
    out: SVG_STROKE('<path d="M18 15.5v2.6a1.8 1.8 0 0 1-2 1.8 17.8 17.8 0 0 1-7.7-2.7 17.5 17.5 0 0 1-5.4-5.4A17.8 17.8 0 0 1 .2 4a1.8 1.8 0 0 1 1.8-2h2.6a1.8 1.8 0 0 1 1.8 1.6c.1.9.3 1.7.6 2.5a1.8 1.8 0 0 1-.4 1.9L5.5 9.1a14.4 14.4 0 0 0 5.4 5.4l1.1-1.1a1.8 1.8 0 0 1 1.9-.4c.8.3 1.6.5 2.5.6A1.8 1.8 0 0 1 18 15.5z"/><path d="M15 4h6v6"/><path d="M21 4l-7 7"/>'),
    in: SVG_STROKE('<path d="M18 15.5v2.6a1.8 1.8 0 0 1-2 1.8 17.8 17.8 0 0 1-7.7-2.7 17.5 17.5 0 0 1-5.4-5.4A17.8 17.8 0 0 1 .2 4a1.8 1.8 0 0 1 1.8-2h2.6a1.8 1.8 0 0 1 1.8 1.6c.1.9.3 1.7.6 2.5a1.8 1.8 0 0 1-.4 1.9L5.5 9.1a14.4 14.4 0 0 0 5.4 5.4l1.1-1.1a1.8 1.8 0 0 1 1.9-.4c.8.3 1.6.5 2.5.6A1.8 1.8 0 0 1 18 15.5z"/><path d="M21 10h-6V4"/><path d="M15 10l6-6"/>'),
    missed: SVG_STROKE('<path d="M18 15.5v2.6a1.8 1.8 0 0 1-2 1.8 17.8 17.8 0 0 1-7.7-2.7 17.5 17.5 0 0 1-5.4-5.4A17.8 17.8 0 0 1 .2 4a1.8 1.8 0 0 1 1.8-2h2.6a1.8 1.8 0 0 1 1.8 1.6c.1.9.3 1.7.6 2.5a1.8 1.8 0 0 1-.4 1.9L5.5 9.1a14.4 14.4 0 0 0 5.4 5.4l1.1-1.1a1.8 1.8 0 0 1 1.9-.4c.8.3 1.6.5 2.5.6A1.8 1.8 0 0 1 18 15.5z"/><path d="M14 4h7v7"/><path d="M21 4l-7 7"/>')
  };
  var ICON = {
    mic: SVG_FILL('<path d="M12 14c1.66 0 3-1.34 3-3V5c0-1.66-1.34-3-3-3S9 3.34 9 5v6c0 1.66 1.34 3 3 3zm5.3-3c0 3-2.54 5.1-5.3 5.1S6.7 14 6.7 11H5c0 3.41 2.72 6.23 6 6.72V21h2v-3.28c3.28-.49 6-3.31 6-6.72h-1.7z"/>'),
    micOff: SVG_FILL('<path d="M19 11h-1.7c0 .74-.16 1.43-.43 2.05l1.23 1.23c.56-.98.9-2.09.9-3.28zm-4.02.17c0-.06.02-.11.02-.17V5c0-1.66-1.34-3-3-3-.06 0-.11.02-.17.02l3.15 3.15zM4.41 2.86 3 4.27l6 6V11c0 1.66 1.34 3 3 3 .23 0 .44-.03.65-.08l1.66 1.66c-.7.33-1.48.52-2.31.52-2.76 0-5.3-2.1-5.3-5.1H5c0 3.41 2.72 6.23 6 6.72V21h2v-3.28c.91-.13 1.77-.45 2.54-.9L19.73 21l1.41-1.41L4.41 2.86z"/>'),
    hold: SVG_FILL('<rect x="5" y="3" width="5" height="18" rx="1.5"/><rect x="14" y="3" width="5" height="18" rx="1.5"/>'),
    keypad: SVG_FILL('<circle cx="5" cy="5" r="2"/><circle cx="12" cy="5" r="2"/><circle cx="19" cy="5" r="2"/><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/><circle cx="5" cy="19" r="2"/><circle cx="12" cy="19" r="2"/><circle cx="19" cy="19" r="2"/>'),
    transfer: SVG_FILL('<path d="M8 4v3H3v3h5v3l5-4.5L8 4zm8 16v-3h5v-3h-5v-3l-5 4.5L16 20z"/>'),
    hangup: SVG_FILL('<path d="M6.62 10.79c1.44 2.83 3.76 5.14 6.59 6.59l2.2-2.2c.27-.27.67-.36 1.02-.24 1.12.37 2.33.57 3.57.57.55 0 1 .45 1 1V20c0 .55-.45 1-1 1C10.61 21 3 13.39 3 4c0-.55.45-1 1-1h3.5c.55 0 1 .45 1 1 0 1.25.2 2.45.57 3.57.11.35.03.74-.25 1.02l-2.2 2.2z"/>'),
    call: SVG_FILL('<path d="M20 15.5c-1.25 0-2.45-.2-3.57-.57-.35-.11-.74-.03-1.02.25l-2.2 2.2a15.05 15.05 0 0 1-6.59-6.59l2.2-2.2c.28-.28.36-.67.25-1.02A11.36 11.36 0 0 1 8.5 4c0-.55-.45-1-1-1H4a1 1 0 0 0-1 1c0 9.39 7.61 17 17 17a1 1 0 0 0 1-1v-3.5c0-.55-.45-1-1-1z"/>'),
    browser: SVG_FILL('<path d="M3 4h18a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1h-7v2h3v2H8v-2h3v-2H3a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1zm1 2v8h16V6H4z"/>'),
    mobile: SVG_FILL('<path d="M8 1h8a2 2 0 0 1 2 2v18a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V3a2 2 0 0 1 2-2zm4 19a1.25 1.25 0 1 0 0-2.5A1.25 1.25 0 0 0 12 20z"/>'),
    micCheck: SVG_FILL('<path d="M12 14c1.66 0 3-1.34 3-3V5c0-1.66-1.34-3-3-3S9 3.34 9 5v6c0 1.66 1.34 3 3 3zm5.3-3c0 3-2.54 5.1-5.3 5.1S6.7 14 6.7 11H5c0 3.41 2.72 6.23 6 6.72V21h2v-3.28c3.28-.49 6-3.31 6-6.72h-1.7z"/>'),
    dial: SVG_FILL('<path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm1 5v4.2l2.6 1.5-.9 1.55L11 12.4V7h2z"/>'),
    offline: SVG_FILL('<path d="M12 2a1.5 1.5 0 0 1 1.5 1.5v7a1.5 1.5 0 0 1-3 0v-7A1.5 1.5 0 0 1 12 2zm6.36 4.64a1.25 1.25 0 0 1 0 1.77 7.5 7.5 0 1 1-10.72 0 1.25 1.25 0 1 1 1.77-1.77 5 5 0 1 0 7.18 0 1.25 1.25 0 0 1 1.77 0z"/>'),
    note: SVG_FILL('<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6zm0 2.5L17.5 8H14V4.5zM8 13h8v1.8H8V13zm0 3.7h6V18.5H8V16.7z"/>'),
    chevronDown: SVG_FILL('<path d="M7.41 8.59 12 13.17l4.59-4.58L18 10l-6 6-6-6z"/>'),
    chevronUp: SVG_FILL('<path d="M7.41 15.41 12 10.83l4.59 4.58L18 14l-6-6-6 6z"/>'),
  };

// Звук и аудио-контекст объявлены ВЫШЕ (строки 33-34) из localStorage.
// Здесь стояли повторные `var soundEnabled = true; var audioCtx = null;` —
// они затирали прочитанную настройку, и выключенный звук включался снова
// после каждой перезагрузки страницы.
var ringAudio = null;

  /**
   * Рингтон: зацикленный аудиофайл (assets/sounds/ring.ogg|mp3),
   * fallback — короткий WebAudio-бип, если файл недоступен.
   */
  function startRingtone() {
    if (isMobileReceiveMode()) { stopRingtone(); return; }
    if (!soundEnabled || document.body.classList.contains('is-gallery')) return;
    try {
      if (!ringAudio) {
        ringAudio = document.createElement('audio');
        ringAudio.loop = true;
        ringAudio.preload = 'auto';
        ringAudio.volume = 0.6;
        var ogg = document.createElement('source');
        ogg.src = 'assets/sounds/ring.ogg';
        ogg.type = 'audio/ogg';
        var mp3 = document.createElement('source');
        mp3.src = 'assets/sounds/ring.mp3';
        mp3.type = 'audio/mpeg';
        ringAudio.appendChild(ogg);
        ringAudio.appendChild(mp3);
      }
      var p = ringAudio.play();
      if (p && p.catch) {
        p.catch(function () { playTone('ring'); });
      }
    } catch (_) {
      playTone('ring');
    }
  }

  function stopRingtone() {
    try {
      if (ringAudio) {
        ringAudio.pause();
        ringAudio.currentTime = 0;
      }
    } catch (_) { /* ignore */ }
  }

  /**
   * Гудок ожидания (ringback) для ИСХОДЯЩЕГО вызова: пока абонент не ответил,
   * оператор слышит стандартный «длинный гудок». JsSIP без early-media не
   * отдаёт удалённый ringback, поэтому генерируем сами (WebAudio), громкость
   * низкая — чтобы не перекрывать медиа, если провайдер шлёт свой гудок.
   * Останавливается при connected/ended, чтобы не мешать разговору.
   */
  function startRingback() {
    if (!soundEnabled || document.body.classList.contains('is-gallery')) return;
    if (ringbackTimer) return;
    ensureAudioCtx();
    function beep() {
      try {
        if (!audioCtx) ensureAudioCtx();
        // Autoplay policy: без resume() контекст остаётся 'suspended' и гудка
        // НЕТ. Пробуем резюмировать (звонок инициирован кликом — жест был).
        if (audioCtx.state === 'suspended' && audioCtx.resume) {
          audioCtx.resume().catch(function () {});
        }
        var o = audioCtx.createOscillator();
        var g = audioCtx.createGain();
        o.connect(g); g.connect(audioCtx.destination);
        var now = audioCtx.currentTime;
        // 425 Гц (стандарт РФ) — 1с звон + 4с пауза = «длинный гудок».
        // Раннее медиа на этой сборке Asterisk не пробрасывается (нет 183/
        // progressinband), поэтому двойного гудка не будет.
        o.frequency.value = 425;
        g.gain.setValueAtTime(0.0001, now);
        g.gain.exponentialRampToValueAtTime(0.035, now + 0.05);
        g.gain.setValueAtTime(0.035, now + 0.95);
        g.gain.exponentialRampToValueAtTime(0.0001, now + 1.0);
        o.type = 'sine';
        o.start(now); o.stop(now + 1.05);
      } catch (_) { /* без звука — не критично */ }
    }
    beep();
    ringbackTimer = setInterval(beep, 4000);
  }

  /** Общий AudioContext + разблокировка по первому жесту (autoplay policy). */
  function ensureAudioCtx() {
    try {
      if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      if (audioCtx.state === 'suspended' && audioCtx.resume) audioCtx.resume().catch(function () {});
    } catch (_) { audioCtx = null; }
  }

  function stopRingback() {
    if (ringbackTimer) { clearInterval(ringbackTimer); ringbackTimer = null; }
  }

  function playTone(kind) {
    if (!soundEnabled || document.body.classList.contains('is-gallery')) return;
    try {
      audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
      var o = audioCtx.createOscillator();
      var g = audioCtx.createGain();
      o.connect(g); g.connect(audioCtx.destination);
      var now = audioCtx.currentTime;
      if (kind === 'ring') { o.frequency.value = 440; g.gain.setValueAtTime(0.0001, now); g.gain.exponentialRampToValueAtTime(0.04, now + 0.05); g.gain.exponentialRampToValueAtTime(0.0001, now + 0.35); }
      else if (kind === 'ok') { o.frequency.value = 660; g.gain.setValueAtTime(0.0001, now); g.gain.exponentialRampToValueAtTime(0.05, now + 0.03); g.gain.exponentialRampToValueAtTime(0.0001, now + 0.22); }
      else { o.frequency.value = 220; g.gain.setValueAtTime(0.0001, now); g.gain.exponentialRampToValueAtTime(0.04, now + 0.04); g.gain.exponentialRampToValueAtTime(0.0001, now + 0.28); }
      o.type = 'sine';
      o.start(now); o.stop(now + 0.4);
    } catch (_) {}
  }

  function menuItem(action, ico, title, sub, danger) {
    return (
      '<button type="button" class="ph-menu-item' + (danger ? ' ph-menu-item--danger' : '') + '" data-action="' + action + '">' +
        '<span class="ph-menu-item__ico">' + ico + '</span>' +
        '<span class="ph-menu-item__body">' +
          '<span class="ph-menu-item__title">' + title + '</span>' +
          (sub ? '<span class="ph-menu-item__sub">' + sub + '</span>' : '') +
        '</span>' +
      '</button>'
    );
  }

  function initialsFrom(name, phone) {
    var s = String(name || '').trim();
    // Инициалы строим ТОЛЬКО из букв. Если «имя» — это номер («+7 (916)…»),
    // из него получались «+(»: режем по пробелам и брали '+' и '('. См. баг «+(».
    if (/[A-Za-zА-Яа-яЁё]/.test(s)) {
      var parts = s.split(/\s+/).map(function (w) {
        return w.replace(/[^A-Za-zА-Яа-яЁё]/g, '');
      }).filter(Boolean);
      if (parts.length >= 2) return (parts[0].charAt(0) + parts[1].charAt(0)).toUpperCase();
      if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    }
    // Чистый номер → без текста: раньше возвращали последние 2 цифры и в круге
    // висело «55» (последние цифры номера), что выглядело как случайное число.
    // Теперь показываем иконку трубки — так делают TG/WhatsApp.
    return '';
  }

  /** Внутренность аватара: инициалы либо иконка трубки для несохранённого номера. */
  function avatarInner(name, phone) {
    var ini = initialsFrom(name, phone);
    if (ini) return esc(ini);
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"'
      + ' stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
      + '<path d="M18 15.5v2.6a1.8 1.8 0 0 1-2 1.8 17.8 17.8 0 0 1-7.7-2.7 17.5 17.5 0 0 1-5.4-5.4A17.8 17.8 0 0 1 .2 4a1.8 1.8 0 0 1 1.8-2h2.6a1.8 1.8 0 0 1 1.8 1.6c.1.9.3 1.7.6 2.5a1.8 1.8 0 0 1-.4 1.9L5.5 9.1a14.4 14.4 0 0 0 5.4 5.4l1.1-1.1a1.8 1.8 0 0 1 1.9-.4c.8.3 1.6.5 2.5.6A1.8 1.8 0 0 1 18 15.5z"/></svg>';
  }

  /**
   * Аватар строки звонка: как в Контактах — цветной кружок по имени/номеру,
   * инициалы (или фото контакта, если известно). Раньше пустой кружок с
   * иконкой трубки не совпадал с Контактами (жалоба 11.10.2026).
   */
  function avatarHtml(name, phone, photoUrl) {
    var color = avatarColor(name || phone || '?');
    var photo = photoUrl ? String(photoUrl).trim() : '';
    var inner;
    if (photo) {
      inner = '<img src="' + esc(photo) + '" alt="" loading="lazy">';
    } else {
      var ini = initialsFrom(name, phone);
      // Неизвестный номер: показываем последние 2 цифры, чтобы кружок не пустовал
      // (уникальность как в Контактах), иначе иконку трубки.
      if (!ini) {
        var d = String(phone || '').replace(/\D/g, '');
        ini = d.length >= 2 ? d.slice(-2) : '';
      }
      inner = ini ? esc(ini) : avatarInner(name, phone);
    }
    return '<div class="ph-ios-av" style="background:' + color + '" aria-hidden="true">' + inner + '</div>';
  }

  function dockBtn(id, ico, label, extraClass) {
    return (
      '<div class="ph-dock-item">' +
        '<button type="button" class="ph-iconbtn' + (extraClass ? ' ' + extraClass : '') + '" id="' + id + '" title="' + label + '" aria-label="' + label + '" data-tooltip="' + label + '">' + ico + '</button>' +
        '<span>' + label + '</span>' +
      '</div>'
    );
  }

  function userRole() {
    try {
      var a = window.AsgardAuth && AsgardAuth.getAuth && AsgardAuth.getAuth();
      if (a && a.user) return a.user.role || '';
    } catch (_) {}
    return '';
  }

  /** Телефония доступна всем активным, кроме служебных ролей (совпадает с сервером). */
  function canUseTelephony() {
    var role = userRole();
    if (!role) return false;
    if (TEL_DENY_ROLES.indexOf(role) !== -1) return false;
    return true;
  }

  function fmtPhone(p) {
    var d = String(p || '').replace(/\D/g, '');
    if (d.length === 11 && d.charAt(0) === '7') {
      return '+7 (' + d.substr(1, 3) + ') ' + d.substr(4, 3) + '-' + d.substr(7, 2) + '-' + d.substr(9, 2);
    }
    return p || '—';
  }

  function fmtTimer(ms) {
    var s = Math.floor(ms / 1000);
    var m = Math.floor(s / 60);
    s = s % 60;
    return (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s;
  }

  function ensureShell() {
    if (dom.root) return;
    var slot = document.getElementById('asgardPhoneSlot');
    if (!slot) {
      var badges = document.querySelector('.topbar .badges');
      if (badges) {
        slot = document.createElement('span');
        slot.id = 'asgardPhoneSlot';
        badges.insertBefore(slot, badges.firstChild);
      }
    }
    if (slot && !dom.btn) {
      dom.btn = document.createElement('button');
      dom.btn.type = 'button';
      dom.btn.className = 'ph-btn ph-btn--offline';
      dom.btn.id = 'asgardPhoneBtn';
      dom.btn.title = 'Телефон PBX';
      dom.btn.innerHTML = '<span class="ph-btn-icon" aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.127.96.361 1.903.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.907.339 1.85.573 2.81.7A2 2 0 0 1 22 16.92z"/></svg></span><span class="ph-btn-label">Телефон</span><span class="ph-btn-dot"></span>';
      dom.btn.addEventListener('click', toggleMenu);
      slot.appendChild(dom.btn);
    }

    dom.menu = document.getElementById('asgardPhoneMenu');
    if (!dom.menu) {
      dom.menu = document.createElement('div');
      dom.menu.id = 'asgardPhoneMenu';
      dom.menu.className = 'ph-menu';
      dom.menu.style.display = 'none';
      document.body.appendChild(dom.menu);
    }

    dom.incoming = document.getElementById('asgardPhoneIncoming');
    if (!dom.incoming) {
      dom.incoming = document.createElement('div');
      dom.incoming.id = 'asgardPhoneIncoming';
      dom.incoming.className = 'ph-card ph-card--incoming';
      dom.incoming.style.display = 'none';
      document.body.appendChild(dom.incoming);
    }

    dom.incall = document.getElementById('asgardPhoneIncall');
    if (!dom.incall) {
      dom.incall = document.createElement('div');
      dom.incall.id = 'asgardPhoneIncall';
      dom.incall.className = 'ph-bar';
      dom.incall.style.display = 'none';
      document.body.appendChild(dom.incall);
    }

    dom.takeover = document.getElementById('asgardPhoneTakeover');
    if (!dom.takeover) {
      dom.takeover = document.createElement('div');
      dom.takeover.id = 'asgardPhoneTakeover';
      dom.takeover.className = 'ph-takeover';
      dom.takeover.style.display = 'none';
        dom.takeover.innerHTML = '<div class="ph-takeover-inner"><p>Телефон активен в другой вкладке</p><button type="button" class="btn sm primary" id="phClaimTab">Перехватить</button></div>';      document.body.appendChild(dom.takeover);
      dom.takeover.querySelector('#phClaimTab').addEventListener('click', function () {
        if (window.AsgardPhone) AsgardPhone.claimTab().catch(function (e) { toast('Телефон', e.message, 'err'); });
      });
    }

    dom.audioBanner = document.getElementById('asgardPhoneAudioBanner');
    if (!dom.audioBanner) {
      dom.audioBanner = document.createElement('div');
      dom.audioBanner.id = 'asgardPhoneAudioBanner';
      dom.audioBanner.className = 'ph-audio-banner';
      dom.audioBanner.style.display = 'none';
      dom.audioBanner.innerHTML = '<span>Звук звонка заблокирован браузером</span><button type="button" class="btn sm ghost" id="phUnblockAudio">Включить</button>';
      document.body.appendChild(dom.audioBanner);
      dom.audioBanner.querySelector('#phUnblockAudio').addEventListener('click', function () {
        if (window.AsgardPhone) AsgardPhone.playRemoteAudio().then(function () { dom.audioBanner.style.display = 'none'; });
      });
    }

    document.addEventListener('click', function (e) {
      if (!dom.menu || dom.menu.style.display === 'none') return;
      if (dom.menu.contains(e.target) || (dom.btn && dom.btn.contains(e.target))) return;
      dom.menu.style.display = 'none';
    });
  }

  function setBtnState(st) {
    railStatus = st || 'offline';
    syncRail();
    if (!dom.btn) return;
    dom.btn.className = 'ph-btn ph-btn--' + (st || 'offline');
    var dot = dom.btn.querySelector('.ph-btn-dot');
    if (dot) dot.className = 'ph-btn-dot ph-dot--' + (st || 'offline');
  }

  function dock() {
    var D = window.HuginnDock;
    if (!D || typeof D.isUsable !== 'function' || !D.isUsable()) return null;
    return D;
  }

  function panelShown() {
    var D = dock();
    return !!(D && panelEl && document.body.contains(panelEl)
      && (D.isPanelOpen('phone') || D.isPanelOpen('calls')));
  }

  function syncRail() {
    var D = window.HuginnDock;
    if (!D || typeof D.setPhoneRail !== 'function') return;
    D.setPhoneRail({ visible: true, status: railStatus, badge: missedUnack });
  }

  /** Шапочная кнопка «Телефон» дублирует рейл — прячем, пока док доступен. */
  function syncHeaderBtn() {
    if (!dom.btn) return;
    var hide = !!dock();
    dom.btn.style.display = hide ? 'none' : '';
    if (hide && dom.menu) dom.menu.style.display = 'none';
  }

  function refreshBadge() {
    if (document.hidden) return Promise.resolve();
    return fetch('/api/telephony/missed?scope=mine&acknowledged=false&limit=6', {
      headers: { Authorization: 'Bearer ' + (localStorage.getItem('asgard_token') || '') },
    }).then(function (r) { return r.ok ? r.json() : null; }).then(function (data) {
      if (!data) return null;
      missedUnack = Number(data.unacknowledged) || 0;
      syncRail();
      return data;
    }).catch(function () { return null; });
  }

  function renderOfflineMenu() {
    dom.menu.innerHTML =
      '<div class="ph-menu-head">Телефон PBX</div>' +
      menuItem('online-browser', ICON.browser, 'На линии', 'Звонки в браузере') +
      menuItem('online-mobile', ICON.mobile, 'На линии', 'Переадресация на мобильный') +
      menuItem('mic', ICON.micCheck, 'Проверить микрофон', 'Доступ к устройству') +
      // ВЫБОР ЗВУКА (23.11.2026): подключили наушники, а звонит микрофон
      // ноутбука — здесь выбирается устройство ввода и вывода.
      menuItem('audio-devices', ICON.micCheck, 'Звук', 'Микрофон и наушники');
    bindMenuActions();
  }

  function renderOnlineMenu() {
    dom.menu.innerHTML =
      '<div class="ph-menu-head">На линии</div>' +
      menuItem('dial', ICON.dial, 'Набрать номер', 'Исходящий звонок') +
      menuItem('offline', ICON.offline, 'Сойти с линии', 'Статус offline', true);
    bindMenuActions();
  }

  function bindMenuActions() {
    dom.menu.querySelectorAll('[data-action]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        dom.menu.style.display = 'none';
        runPhoneAction(btn.getAttribute('data-action'));
      });
    });
  }

  function runPhoneAction(act) {
    var P = window.AsgardPhone;
    if (!P) return;
    if (act === 'online-browser') {
      P.checkMic().then(function (m) {
        if (!m.ok) toast('Микрофон', m.error || 'нет доступа', 'warn');
        return P.goOnline('browser');
      }).then(function (r) {
        if (r && r.reason === 'takeover') showTakeover(true);
        else syncUi(P.getState());
      }).catch(function (e) { toast('Телефон', e.message, 'err'); });
    } else if (act === 'online-mobile') {
      P.goOnline('mobile').then(function (r) {
        if (r && r.reason === 'takeover') showTakeover(true);
        else syncUi(P.getState());
      }).catch(function (e) { toast('Телефон', e.message, 'err'); });
    } else if (act === 'offline') {
      P.goOffline().then(function () { syncUi(P.getState()); });
    } else if (act === 'mic') {
      P.checkMic().then(function (m) {
        // Показываем НАЗВАНИЕ устройства (23.11.2026): иначе «Доступ есть»
        // ничего не говорит о том, слушает ли система наушники.
        var msg = m.ok
          ? ('Слушает: ' + (m.label || 'устройство по умолчанию'))
          : (m.error || 'ошибка');
        toast('Микрофон', msg, m.ok ? 'ok' : 'err');
      });
    } else if (act === 'audio-devices') {
      // Выбор микрофона и наушников. Без этой кнопки сотрудник не мог
      // переключить звук на гарнитуру — браузер брал системное устройство.
      if (window.AsgardAudioDevices) {
        window.AsgardAudioDevices.open();
      } else {
        toast('Звук', 'Модуль выбора устройств не загружен', 'err');
      }
    } else if (act === 'dial') {
      openDialPad('');
    }
  }

  function toggleMenu() {
    ensureShell();
    var P = window.AsgardPhone;
    if (!P) return;
    var D = dock();
    if (D) { dom.menu.style.display = 'none'; D.openTab('phone'); return; }
    var st = P.getState();
    if (dom.menu.style.display === 'block') {
      dom.menu.style.display = 'none';
      return;
    }
    if (st === 'offline') renderOfflineMenu();
    else renderOnlineMenu();
    var rect = dom.btn.getBoundingClientRect();
    dom.menu.style.display = 'block';
    dom.menu.style.top = rect.bottom + 8 + 'px';
    dom.menu.style.right = Math.max(8, window.innerWidth - rect.right) + 'px';
  }

  function showTakeover(on) {
    ensureShell();
    dom.takeover.style.display = on ? 'flex' : 'none';
  }

  function tickCallTimer() {
    var txt = fmtTimer(Date.now() - (timerStart || Date.now()));
    document.querySelectorAll('.ph-js-timer').forEach(function (el) { el.textContent = txt; });
  }

  function startCallTimer() {
    if (!timerStart) timerStart = Date.now();
    tickCallTimer();
    if (timerId) return;
    timerId = setInterval(tickCallTimer, 1000);
  }

  function stopCallTimer() {
    if (timerId) clearInterval(timerId);
    timerId = null;
    timerStart = 0;
  }

  function incomingView(detail) {
    var num = detail.number || '';
    var lookup = (detail.callMeta && detail.callMeta.lookup) || detail.lookup || {};
    var sub = fmtPhone(num);
    if (lookup.company) sub += ' · ' + lookup.company;
    return {
      title: lookup.name || lookup.client_name || fmtPhone(num),
      sub: sub,
      ini: initialsFrom(lookup.name || lookup.client_name, num),
    };
  }

  function isMobileReceiveMode() {
    var P = window.AsgardPhone;
    if (P && P.isMobileReceive && P.isMobileReceive()) return true;
    if (P && P.getMode && P.getMode() === 'mobile') return true;
    var meta = (P && P.getCallMeta && P.getCallMeta()) || {};
    return meta.via === 'mobile' || !!meta.answered_mobile;
  }

  function renderIncoming(detail) {
    ensureShell();
    lastIncoming = detail || {};
    uiMode = 'incoming';
    setBtnState('ring');
    // Мобильный режим: GSM уже звонит — в браузере музыку не играем.
    if (isMobileReceiveMode()) {
      stopRingtone();
    } else {
      startRingtone();
    }
    var D = dock();
    if (D) {
      if (!D.isPanelOpen('phone')) {
        if (!autoOpened) autoOpened = { prevTab: D.getTab(), wasCollapsed: D.isCollapsed() };
        D.openTab('phone');
      } else {
        paintPanel();
      }
      if (panelShown()) { hideIncomingCard(); return; }
    }
    showIncomingCard(lastIncoming);
  }

  /**
   * Входящий на МОБИЛЬНЫЙ оператора: тихий баннер без звука.
   * Клик открывает карточку с «Я ответил» и переводом.
   *
   * ВАЖНО (12.11.2026): при открытом доке Хугинна карточка .ph-card не видна —
   * звонок живёт в панели #hgPanel. Раньше здесь рисовалась только карточка,
   * поэтому в PWA с открытой панелью оператор не видел ничего.
   */
  function renderMobileIncoming(detail) {
    ensureShell();
    lastIncoming = detail || {};
    uiMode = 'incoming';
    setBtnState('ring');
    stopRingtone();
    // Док открыт → показываем в панели, как обычный входящий.
    var D = dock();
    if (D) {
      if (!D.isPanelOpen('phone')) {
        if (!autoOpened) autoOpened = { prevTab: D.getTab(), wasCollapsed: D.isCollapsed() };
        D.openTab('phone');
      } else {
        paintPanel();
      }
      if (panelShown()) { hideIncomingCard(); return; }
    }
    if (!dom.incoming) return;
    var v = incomingView(lastIncoming);
    dom.incoming.className = 'ph-card ph-card--incoming ph-card--mobile ph-card--quiet';
    dom.incoming.innerHTML =
      '<div class="ph-card-inner">' +
        '<div class="ph-card-top">' +
          '<div class="ph-avatar" aria-hidden="true">' + (v.ini ? esc(v.ini) : '☎') + '</div>' +
          '<div class="ph-card-meta">' +
            '<div class="ph-card-title">Звонок на телефон' + (lastIncoming.is_duty ? ' (дежурный)' : '') + '</div>' +
            '<div class="ph-card-name">' + esc(v.title) + '</div>' +
            '<div class="ph-card-sub">' + esc(v.sub) + ' · ответьте с телефона</div>' +
          '</div>' +
        '</div>' +
        '<div class="ph-card-actions">' +
          '<button type="button" class="ph-act ph-act--answer" id="phOpenMobileCard" data-tooltip="Открыть карточку">Открыть</button>' +
          '<button type="button" class="ph-act ph-act--transfer" id="phQuietTransfer" data-tooltip="Перевести">Перевести</button>' +
          '<button type="button" class="ph-act ph-act--ghost" id="phQuietHide" data-tooltip="Скрыть">Скрыть</button>' +
        '</div>' +
      '</div>';
    dom.incoming.style.display = 'block';
    clearTimeout(incomingPulseTimer);

    var openBtn = dom.incoming.querySelector('#phOpenMobileCard');
    if (openBtn) openBtn.onclick = function () { showIncomingCard(lastIncoming); };
    var trBtn = dom.incoming.querySelector('#phQuietTransfer');
    if (trBtn) trBtn.onclick = openTransferModal;
    var hideBtn = dom.incoming.querySelector('#phQuietHide');
    if (hideBtn) hideBtn.onclick = hideIncomingCard;
  }

  function showIncomingCard(detail) {
    ensureShell();
    var v = incomingView(detail);
    var title = v.title;
    var sub = v.sub;
    var ini = v.ini;
    var mobile = isMobileReceiveMode();
    dom.incoming.className = 'ph-card ph-card--incoming' + (mobile ? ' ph-card--mobile' : '');
    var actions = mobile
      ? (
          '<button type="button" class="ph-act ph-act--answer" id="phMobileAnswered" data-tooltip="Ответил на телефоне">Я ответил</button>' +
          '<button type="button" class="ph-act ph-act--transfer" id="phIncomingTransfer" data-tooltip="Перевести">Перевести</button>' +
          '<button type="button" class="ph-act ph-act--hangup" id="phDecline" data-tooltip="Сбросить (Esc)">Сбросить</button>'
        )
      : (
          '<button type="button" class="ph-act ph-act--answer" id="phAnswer" data-tooltip="Ответить (Space)">Ответить</button>' +
          '<button type="button" class="ph-act ph-act--hangup" id="phDecline" data-tooltip="Сбросить (Esc)">Сбросить</button>'
        );
    dom.incoming.innerHTML =
      '<div class="ph-card-inner">' +
        '<div class="ph-card-top">' +
          '<div class="ph-avatar" aria-hidden="true">' + (ini ? esc(ini) : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M18 15.5v2.6a1.8 1.8 0 0 1-2 1.8 17.8 17.8 0 0 1-7.7-2.7 17.5 17.5 0 0 1-5.4-5.4A17.8 17.8 0 0 1 .2 4a1.8 1.8 0 0 1 1.8-2h2.6a1.8 1.8 0 0 1 1.8 1.6c.1.9.3 1.7.6 2.5a1.8 1.8 0 0 1-.4 1.9L5.5 9.1a14.4 14.4 0 0 0 5.4 5.4l1.1-1.1a1.8 1.8 0 0 1 1.9-.4c.8.3 1.6.5 2.5.6A1.8 1.8 0 0 1 18 15.5z"/></svg>') + '</div>' +
          '<div class="ph-card-meta">' +
            '<div class="ph-card-title">' + (mobile ? 'Звонок на мобильный' : 'Входящий звонок') + '</div>' +
            '<div class="ph-card-name">' + esc(title) + '</div>' +
            '<div class="ph-card-sub">' + esc(sub) + (mobile ? ' · ответьте с телефона' : '') + '</div>' +
          '</div>' +
        '</div>' +
        '<div class="ph-card-actions">' + actions + '</div>' +
      '</div>';
    dom.incoming.style.display = 'block';
    clearTimeout(incomingPulseTimer);
    incomingPulseTimer = setTimeout(function () {
      if (dom.incoming && dom.incoming.style.display === 'block') {
        dom.incoming.classList.add('ph-card--incoming-pulse');
      }
    }, 8000);
    var ans = dom.incoming.querySelector('#phAnswer');
    if (ans) {
      ans.onclick = function () {
        AsgardPhone.answer().catch(function (e) { toast('Телефон', e.message, 'err'); });
      };
    }
    var mobAns = dom.incoming.querySelector('#phMobileAnswered');
    if (mobAns) {
      mobAns.onclick = function () {
        var r = AsgardPhone.markMobileAnswered && AsgardPhone.markMobileAnswered();
        if (!r || !r.ok) toast('Телефон', (r && r.reason) || 'Не удалось', 'err');
      };
    }
    var tr = dom.incoming.querySelector('#phIncomingTransfer');
    if (tr) tr.onclick = openTransferModal;
    dom.incoming.querySelector('#phDecline').onclick = function () {
      AsgardPhone.hangup();
    };
  }

  function hideIncomingCard() {
    clearTimeout(incomingPulseTimer);
    if (dom.incoming) {
      dom.incoming.classList.remove('ph-card--incoming-pulse');
      dom.incoming.style.display = 'none';
    }
  }

  function hideIncoming() {
    hideIncomingCard();
    stopRingtone();
    lastIncoming = null;
    if (uiMode === 'incoming') uiMode = 'idle';
  }

  function renderIncall(detail) {
    ensureShell();
    hideIncoming();
    uiMode = 'incall';
    if (detail && detail.number) lastCallDetail = detail;
    else if (!lastCallDetail) lastCallDetail = detail || {};
    setBtnState('incall');
    startCallTimer();
    if (dock() && panelShown()) {
      hideIncallBar();
      paintPanel();
      return;
    }
    showIncallBar(lastCallDetail);
  }

  function openPhoneInDock() {
    var D = dock();
    if (D) D.openTab('phone');
  }

  /** Пилюля разговора. При живом доке — всегда mini (таймер + сброс), клик возвращает в панель. */
  function showIncallBar(detail) {
    var hybrid = !!dock();
    var mini = hybrid || dockMini;
    var meta = (window.AsgardPhone && AsgardPhone.getCallMeta()) || {};
    var num = detail.number || meta.number || '';
    var note = localStorage.getItem(noteKey + ':' + num) || '';
    var mobile = isMobileReceiveMode();
    var isMuted = window.AsgardPhone && AsgardPhone.isMuted && AsgardPhone.isMuted();
    var isHeld = window.AsgardPhone && AsgardPhone.getState() === 'held';
    var noteOpen = !!String(note || '').trim() && !mini;
    var miniLabel = hybrid ? 'Открыть в панели' : (dockMini ? 'Развернуть' : 'Свернуть');
    dom.incall.className = 'ph-bar' + (isHeld ? ' ph-bar--hold' : '') + (noteOpen ? ' is-note-open' : '') + (mini ? ' ph-bar--mini' : '') + (mobile ? ' ph-bar--mobile' : '');
    var mediaBtns = mobile
      ? ''
      : (
          dockBtn('phMute', isMuted ? ICON.micOff : ICON.mic, isMuted ? 'Вкл. мик' : 'Микрофон', isMuted ? 'ph-iconbtn--active' : '') +
          dockBtn('phHold', ICON.hold, isHeld ? 'Снять' : 'Удерж.', isHeld ? 'ph-iconbtn--active' : '') +
          dockBtn('phKeypad', ICON.keypad, 'Клавиши', '')
        );
    dom.incall.innerHTML =
      '<div class="ph-bar-actions">' +
        '<div class="ph-bar-meta">' +
          '<span class="ph-bar-timer ph-js-timer" id="phIncallTimer">00:00</span>' +
          '<span class="ph-bar-num">' + esc(fmtPhone(num)) + (mobile ? ' · моб.' : '') + '</span>' +
        '</div>' +
        mediaBtns +
        dockBtn('phTransfer', ICON.transfer, 'Перевод', '') +
        dockBtn('phNoteToggle', ICON.note, 'Заметка', noteOpen ? 'ph-iconbtn--active' : '') +
        '<div class="ph-dock-item ph-dock-item--keep ph-dock-item--mini-toggle">' +
          '<button type="button" class="ph-iconbtn ph-iconbtn--mini" id="phDockMini" title="' + miniLabel + '" aria-label="' + miniLabel + '" data-tooltip="' + miniLabel + '">' + (mini ? ICON.chevronUp : ICON.chevronDown) + '</button>' +
        '</div>' +
        dockBtn('phHangup', ICON.hangup, 'Сброс', 'ph-iconbtn--danger') +
      '</div>' +
      '<textarea class="ph-note" id="phNote" placeholder="Заметка…" rows="1">' + esc(note) + '</textarea>';
    dom.incall.style.display = 'flex';
    tickCallTimer();

    var miniBtn = dom.incall.querySelector('#phDockMini');
    if (miniBtn) {
      miniBtn.onclick = function (e) {
        e.stopPropagation();
        if (hybrid) { openPhoneInDock(); return; }
        dockMini = !dockMini;
        showIncallBar(detail);
      };
    }
    if (mini) {
      dom.incall.onclick = function (e) {
        if (e.target && (e.target.id === 'phHangup' || e.target.closest('#phHangup'))) return;
        if (e.target && (e.target.id === 'phDockMini' || e.target.closest('#phDockMini'))) return;
        if (hybrid) { openPhoneInDock(); return; }
        dockMini = false;
        showIncallBar(detail);
      };
    } else {
      dom.incall.onclick = null;
    }

    dom.incall.querySelector('#phHangup').onclick = function () { playTone('end'); AsgardPhone.hangup(); };
    var holdEl = dom.incall.querySelector('#phHold');
    if (holdEl) {
      holdEl.onclick = function () {
        var held = AsgardPhone.getState() === 'held';
        var holdBtn = dom.incall.querySelector('#phHold');
        AsgardPhone.hold(!held).then(function () {
          if (holdBtn) holdBtn.classList.toggle('ph-iconbtn--active', !held);
          dom.incall.classList.toggle('ph-bar--hold', !held);
          var lab = holdBtn && holdBtn.parentElement && holdBtn.parentElement.querySelector('span');
          if (lab) lab.textContent = !held ? 'Снять' : 'Удерж.';
        }).catch(function (e) { toast('Телефон', e.message, 'err'); });
      };
    }
    var keypadEl = dom.incall.querySelector('#phKeypad');
    if (keypadEl) {
      keypadEl.onclick = function () {
        // Тот же выбор, что и в панели: в разговоре — тоны, иначе — набор.
        if (window.AsgardPhone && AsgardPhone.isInCall && AsgardPhone.isInCall()) {
          openInCallKeypad(num);
        } else {
          openDialPad(num);
        }
      };
    }
    dom.incall.querySelector('#phTransfer').onclick = openTransferModal;
    var muteEl = dom.incall.querySelector('#phMute');
    if (muteEl) {
      muteEl.onclick = function () {
        var next = !(AsgardPhone.isMuted && AsgardPhone.isMuted());
        var muteBtn = dom.incall.querySelector('#phMute');
        AsgardPhone.setMuted(next).then(function () {
          if (muteBtn) {
            muteBtn.classList.toggle('ph-iconbtn--active', next);
            muteBtn.innerHTML = next ? ICON.micOff : ICON.mic;
            var lab = muteBtn.parentElement && muteBtn.parentElement.querySelector('span');
            if (lab) lab.textContent = next ? 'Вкл. мик' : 'Микрофон';
          }
        }).catch(function (e) { toast('Телефон', e.message, 'err'); });
      };
    }
    var noteEl = dom.incall.querySelector('#phNote');
    var noteToggle = dom.incall.querySelector('#phNoteToggle');
    if (noteToggle) {
      noteToggle.onclick = function () {
        var open = dom.incall.classList.toggle('is-note-open');
        noteToggle.classList.toggle('ph-iconbtn--active', open);
        if (open && noteEl) {
          noteEl.focus();
        }
      };
    }
    noteEl.addEventListener('input', function () {
      clearTimeout(noteTimer);
      noteTimer = setTimeout(function () {
        localStorage.setItem(noteKey + ':' + num, noteEl.value);
      }, 400);
    });
  }

  function hideIncallBar() {
    if (dom.incall) dom.incall.style.display = 'none';
  }

  function hideIncall() {
    stopCallTimer();
    hideIncallBar();
    lastCallDetail = null;
    if (uiMode === 'incall') uiMode = 'idle';
  }

  // ── Панель «Телефон» в Huginn-доке ─────────────────────────────────────────

  var _apiGetFailToast = Object.create(null);
  function apiGet(url) {
    return fetch(url, {
      headers: { Authorization: 'Bearer ' + (localStorage.getItem('asgard_token') || '') },
    }).then(function (r) {
      if (r.ok) return r.json();
      if (!_apiGetFailToast[url]) {
        _apiGetFailToast[url] = true;
        toast('Телефон', 'Не удалось загрузить ' + url.replace(/^\/api\/telephony\/?/, '') + ' (' + r.status + ')', 'warn');
      }
      return null;
    }).catch(function () {
      if (!_apiGetFailToast[url]) {
        _apiGetFailToast[url] = true;
        toast('Телефон', 'Сеть: ' + url.replace(/^\/api\/telephony\/?/, ''), 'warn');
      }
      return null;
    });
  }

  var panelData = { missed: null, recent: null, loadedAt: 0, loading: false, opStatus: null, transferStatus: null };

  function loadPanelData(force) {
    if (panelData.loading) return;
    if (!force && panelData.loadedAt && Date.now() - panelData.loadedAt < 30000) return;
    panelData.loading = true;
    Promise.all([
      refreshBadge(),
      apiGet('/api/telephony/me/summary'),
      apiGet('/api/telephony/pbx/operator/status'),
      // Fallback history if summary recent empty (mine + legs)
      apiGet('/api/telephony/missed?scope=mine&limit=8'),
      // Звонки Хугинн (VoIP) — те же «свои» входящие/исходящие, но идут через LiveKit.
      apiGet('/api/chat-groups/calls/history?limit=50')
    ]).then(function (res) {
      var badge = res[0] || {};
      var sum = res[1] || {};
      var missedList = (badge && badge.items) || (res[3] && res[3].items) || [];
      // If "mine" empty but summary reports office_unack — fetch office queue for full-view roles
      panelData.missed = missedList;
      panelData.recent = (sum && sum.recent) || [];
      panelData.huginn = (res[4] && res[4].calls) || [];
      panelData.opStatus = res[2] || panelData.opStatus;
      panelData.canSeeOffice = !!(sum && sum.can_see_office);
      panelData.officeUnack = Number(sum && sum.office_unack) || 0;
      panelData.loadedAt = Date.now();
      if ((!panelData.missed || !panelData.missed.length) && panelData.canSeeOffice) {
        return apiGet('/api/telephony/missed?scope=office&acknowledged=false&limit=8').then(function (off) {
          if (off && off.items && off.items.length) {
            panelData.missed = off.items;
            panelData.missedScope = 'office';
          }
        });
      }
    }).finally(function () {
      panelData.loading = false;
      if (panelShown() && currentPanelView() === 'idle') paintPanel();
    });
  }

  function currentPanelView() {
    if (uiMode === 'incoming') return 'incoming';
    if (uiMode === 'incall') return 'incall';
    var P = window.AsgardPhone;
    if (P && P.getState() === 'ringing') {
      var meta = P.getCallMeta() || {};
      if (meta.direction === 'outbound') return 'dialing';
    }
    return 'idle';
  }

  function savePanelNote() {
    if (!panelEl) return;
    var n = panelEl.querySelector('#phDpNote');
    if (!n) return;
    clearTimeout(noteTimer);
    localStorage.setItem(noteKey + ':' + (n.getAttribute('data-num') || ''), n.value);
  }

  function panelHead(title, sub) {
    var close = (window.HuginnIcons && HuginnIcons.ICO && HuginnIcons.ICO.close) || '×';
    return '<div class="hg-panel-head">' +
      '<h2>' + esc(title) + (sub ? ' <span class="ph-dp-headsub">' + esc(sub) + '</span>' : '') + '</h2>' +
      '<button type="button" class="hg-icon-btn" data-ph-dp="collapse" title="Свернуть" aria-label="Свернуть">' + close + '</button>' +
    '</div>';
  }

  /** Звонки Хугинна (VoIP) → та же строка журнала, что и телефония. */
  function huginnRows() {
    var arr = panelData.huginn || [];
    return arr.map(function (c) {
      var out = c.direction === 'out';
      return {
        id: 'hg_' + c.id,
        source: 'huginn',
        chat_id: c.chat_id || 0,
        peer_name: c.peer_name || 'Сотрудник',
        kind: c.kind || 'audio',
        direction: out ? 'outbound' : 'inbound',
        call_type: c.missed ? 'missed' : (out ? 'outbound' : 'inbound'),
        created_at: c.created_at,
        duration_seconds: c.duration_sec || 0,
        answered_at: c.answered_at,
        status: c.status,
        missed: !!c.missed
      };
    });
  }

  /** Слить телефонию (Mango) и Хугинн в единый журнал по времени. */
  function mergeRecent(telephony, huginn) {
    var out = (telephony || []).slice();
    (huginn || []).forEach(function (r) { out.push(r); });
    out.sort(function (a, b) {
      return new Date(b.created_at || 0) - new Date(a.created_at || 0);
    });
    return out;
  }

  // Палитра как в Контактах/чатах (huginn_dock AV_PALETTE) — единый вид.
  var AV_PALETTE = ['#3B82F6', '#8B5CF6', '#EC4899', '#F59E0B', '#10B981', '#06B6D4', '#EF4444', '#6366F1'];
  function avatarColor(name) {
    var s = String(name || '?');
    var h = 0;
    for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
    return AV_PALETTE[h % AV_PALETTE.length];
  }

  function callRowHtml(it, kind, online, count, totalDuration) {
    var missed = kind === 'missed';
    var isHuginn = it.source === 'huginn';
    var num = missed ? it.from_number : (it.direction === 'outbound' ? it.to_number : it.from_number);
    var name = it.peer_name || it.caller_name || it.client_name || fmtPhone(num || '');
    var dirCls = missed || it.call_type === 'missed' ? 'is-missed' : (it.direction === 'outbound' ? 'is-out' : 'is-in');
    var dirLabel = missed || it.call_type === 'missed'
      ? 'Пропущенный'
      : (it.direction === 'outbound' ? 'Исходящий' : 'Входящий');
    if (!missed && it.duration_seconds) {
      dirLabel += ' (' + Math.max(1, Number(it.duration_seconds) || 0) + ' сек.)';
    }
    // Вид как в ТГ: слева иконка-трубка направления, затем круг-аватар,
    // затем имя/номер и время. Бейдж источника показываем только у Хугинна.
    var srcBadge = isHuginn ? '<span class="ph-ios-src is-huginn">Хугинн</span>' : '';
    var when = fmtWhen(it.created_at);
    var dirIco = missed || it.call_type === 'missed'
      ? '<span class="hg-call-dir is-missed" aria-hidden="true">' + CALL_DIR_SVG.missed + '</span>'
      : (it.direction === 'outbound'
        ? '<span class="hg-call-dir is-out" aria-hidden="true">' + CALL_DIR_SVG.out + '</span>'
        : '<span class="hg-call-dir is-in" aria-hidden="true">' + CALL_DIR_SVG.in + '</span>');
    // Повтор звонка: у Хугинна — по chat_id (data-ph-call-hg), у Манго — по номеру.
    // data-ph-call присутствует буквально в обоих случаях (гейт phone-number-tap).
    var hgAttr = isHuginn ? (' data-ph-call-hg="' + esc(it.chat_id || '') + '"') : '';
    var hasTarget = isHuginn ? (Number(it.chat_id) > 0) : !!num;
    var callBtn = hasTarget
      ? '<button type="button" class="ph-ios-call" data-ph-call="' + esc(num || '') + '"' + hgAttr + ' aria-label="Позвонить" title="Позвонить">' + (ICON && ICON.call ? ICON.call : '📞') + '</button>'
      : '';
    // «2 раза» — как в телефоне: несколько подряд звонков одного номера.
    var repeatBadge = (count && count > 1)
      ? '<span class="ph-ios-repeat" title="Звонков подряд: ' + count +
        (totalDuration ? ' · всего ' + fmtTimer(totalDuration * 1000) : '') + '">' + count + ' раза</span>'
      : '';
    return '<div class="ph-dp-row ph-ios-row ' + dirCls + '" data-ph-open="' + (missed ? 'missed' : 'log') + '" data-id="' + esc(it.id) + '">' +
      dirIco +
      '<div class="ph-ios-av-wrap">' +
        // Цвет по имени/номеру — как в Контактах; для известных контактов
        // подставляем аватар/инициалы из тех же данных (caller_name/photo).
        avatarHtml(name, num, it.avatar_url) +
      '</div>' +
      '<div class="ph-dp-row-main" data-ph-call="' + esc(num || '') + '"' + hgAttr + ' title="Позвонить">' +
        '<div class="ph-dp-row-name">' + esc(name) + repeatBadge + '</div>' +
        '<div class="ph-dp-row-meta">' + esc(dirLabel) + ' ' + srcBadge + '</div>' +
      '</div>' +
      '<div class="ph-ios-right">' +
        '<span class="ph-ios-when">' + esc(when) + '</span>' +
        callBtn +
        '<button type="button" class="ph-ios-info" data-ph-open="' + (missed ? 'missed' : 'log') + '" data-id="' + esc(it.id) + '" aria-label="Инфо">ⓘ</button>' +
      '</div>' +
    '</div>';
  }

  function fmtWhen(ts) {
    if (!ts) return '';
    var d = new Date(ts);
    if (isNaN(d.getTime())) return '';
    var now = new Date();
    var hm = d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
    if (d.toDateString() === now.toDateString()) return hm;
    var y = new Date(now); y.setDate(now.getDate() - 1);
    if (d.toDateString() === y.toDateString()) return 'вчера ' + hm;
    return d.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' }) + ' ' + hm;
  }

  /** Последние 10 цифр номера строки журнала ('' если номера нет). */
  function rowPhoneTail(it) {
    var raw = it.client_number
      || (it.direction === 'outbound' || it.call_type === 'outbound'
        ? (it.line_number || it.to_number)
        : (it.from_number || it.number || it.caller_number))
      || '';
    return String(raw).replace(/\D/g, '').slice(-10);
  }

  /**
   * Схлопывание подряд идущих звонков одного номера — ТОЛЬКО для панели дока.
   * На странице /telephony строки НЕ склеиваем: там из строки открывается
   * карточка, и объединённая строка мешает открыть конкретный звонок.
   */
  function groupRepeatedRows(list) {
    var WINDOW_MS = 3 * 60 * 60 * 1000;
    var out = [];
    var byKey = {};
    for (var i = 0; i < (list || []).length; i++) {
      var it = list[i];
      var ph = rowPhoneTail(it);
      var dir = it.direction || it.call_type || '';
      var key = (ph || ('id:' + it.id)) + '|' + dir;
      var t = new Date(it.started_at || it.created_at || it.ts || 0).getTime();
      var prev = byKey[key];
      if (prev && Math.abs((prev.time || 0) - t) <= WINDOW_MS) {
        prev.count += 1;
        prev.totalDuration += Number(it.duration_seconds || it.duration) || 0;
        prev.time = t;
        continue;
      }
      var g = {
        lead: it,
        count: 1,
        totalDuration: Number(it.duration_seconds || it.duration) || 0,
        key: key,
        time: t,
      };
      byKey[key] = g;
      out.push(g);
    }
    return out;
  }

  function lineBannersHtml(opSt) {
    opSt = opSt || panelData.opStatus || {};
    var banners = [];
    if (opSt.on_line) {
      banners.push('<div class="ph-dp-hint">Пока вы на линии, автоблокировка PIN отключена. Ctrl+Shift+L — отойти и заблокировать.</div>');
      var noSip = !opSt.webrtc_registered && !opSt.has_sip;
      var noMob = !opSt.has_mobile && !opSt.mobile_phone;
      if (opSt.receive_mode === 'browser' && !opSt.webrtc_registered) {
        banners.push('<div class="ph-dp-banner ph-dp-banner--err">SIP не зарегистрирован — входящие в браузер не придут. Перезайдите на линию.</div>');
      } else if (noSip && noMob) {
        banners.push('<div class="ph-dp-banner ph-dp-banner--err">Вас не дозвонятся: нет SIP и нет мобильного.</div>');
      } else if (noSip && opSt.receive_mode !== 'mobile') {
        banners.push('<div class="ph-dp-banner ph-dp-banner--warn">SIP не зарегистрирован — входящие пойдут на мобильный (если указан).</div>');
      }
      if (typeof opSt.minutes_to_work_end === 'number' && opSt.minutes_to_work_end >= 0 && opSt.minutes_to_work_end <= 5 && opSt.work_hours_active) {
        banners.push('<div class="ph-dp-banner ph-dp-banner--warn">Рабочий день заканчивается — с линии снимут в конце смены' +
          (opSt.duty_until ? ' (дежурный до ' + esc(opSt.duty_until) + ')' : '') + '.</div>');
      }
      if (!opSt.work_hours_active) {
        banners.push('<div class="ph-dp-banner ph-dp-banner--warn">Вне рабочих часов. Дежурный остаётся до ' + esc(opSt.duty_until || '—') + '.</div>');
      }
      if (opSt.online_count === 1) {
        banners.push('<div class="ph-dp-hint">Сейчас на линии только вы — входящие пойдут вам.</div>');
      }
      // ОКНО ПОВЕРХ ВСЕХ ПРИЛОЖЕНИЙ (Windows PWA, 28.10.2026). Без клика
      // браузер не даёт открыть плавающее окно, поэтому показываем кнопку один
      // раз — дальше окно живёт само и разворачивается на входящем звонке.
      try {
        var CP = window.AsgardCallPopup;
        if (CP && CP.isSupported && CP.isSupported() && !CP.isArmed()) {
          banners.push('<div class="ph-dp-banner ph-dp-banner--warn">' +
            'Не видите звонок, когда работаете в другом окне? ' +
            '<button type="button" class="btn sm" data-cp-enable style="margin-left:8px">Включить окно поверх всех</button>' +
            '</div>');
        }
      } catch (_) {}
    }
    if (panelData.transferStatus) {
      var ts = panelData.transferStatus;
      var label = ({ trying: 'Перевод…', answered: 'Перевод: ответил', noanswer: 'Перевод: не ответил', returned: 'Перевод: возврат', failed: 'Перевод не удался' })[ts.status] || ('Перевод: ' + ts.status);
      banners.push('<div class="ph-dp-banner">' + esc(label) + '</div>');
    }
    return banners.join('');
  }

  var phoneListFilter = 'all'; // all | missed
  var phoneDialOpen = false;

  function peerFallbackRecent() {
    /* Visual seed from Huginn chats when telephony journal empty (clone / offline). */
    try {
      var dock = window.HuginnDock;
      var chats = (dock && dock._capture && dock._capture.getState)
        ? (dock._capture.getState().chats || [])
        : [];
      if (!chats.length && dock && typeof dock.getChats === 'function') chats = dock.getChats() || [];
      return (chats || []).slice(0, 8).map(function (c, i) {
        var name = c.name || c.title || c.direct_user_name || ('Контакт ' + (i + 1));
        return {
          id: 'peer-' + (c.id || i),
          client_name: name,
          direction: i % 3 === 0 ? 'inbound' : 'outbound',
          duration_seconds: 8 + (i * 7) % 40,
          created_at: new Date(Date.now() - i * 3600 * 1000).toISOString(),
          from_number: '',
          to_number: ''
        };
      });
    } catch (_) { return []; }
  }

  function idlePanelHtml() {
    var P = window.AsgardPhone;
    var st = P ? P.getState() : 'offline';
    var online = st !== 'offline';
    var mode = P && P.getMode ? P.getMode() : '';
    var missed = panelData.missed || [];
    var recent = panelData.recent || [];
    var peers = peerFallbackRecent();
    /* Prefer live journal; while API loads or empty — seed from Huginn chats for S14 chrome */
    if (!recent.length && phoneListFilter !== 'missed') recent = peers;
    // Единый журнал: телефония (Манго) + звонки Хугинна, по СВОИМ звонкам.
    if (phoneListFilter !== 'missed') recent = mergeRecent(recent, huginnRows());
    if (phoneListFilter === 'missed' && !missed.length && panelData.missed !== null) {
      /* keep empty missed honestly */
    }
    var list = phoneListFilter === 'missed' ? missed : recent;
    var listKind = phoneListFilter === 'missed' ? 'missed' : 'log';
    /* ПОВТОРНЫЕ ЗВОНКИ (12.11.2026): как в любом телефоне — подряд идущие
       звонки одного номера схлопываются в одну строку с пометкой «2 раза».
       Раньше «+7 953 …» висел двумя одинаковыми строками. */
    var listGroups = groupRepeatedRows(list);
    var stillBoot = panelData.missed === null && panelData.recent === null && !!panelData.loading && !peers.length;
    var listHtml = stillBoot
      ? '<div class="ph-dp-empty">Загрузка…</div>'
      : (listGroups.length
        ? listGroups.map(function (g) {
            return callRowHtml(
              g.lead,
              listKind === 'missed' || g.lead.call_type === 'missed' ? 'missed' : 'log',
              online,
              g.count,
              g.totalDuration
            );
          }).join('')
        : '<div class="ph-dp-empty">' + (phoneListFilter === 'missed' ? 'Нет пропущенных' : 'Нет недавних звонков') + '</div>');
    var dialBlock = phoneDialOpen
      ? ((online
          ? '<div class="ph-dp-line is-on">' +
              '<span class="ph-dp-line-dot" aria-hidden="true"></span>' +
              '<div class="ph-dp-line-txt"><b>На линии</b><span>' + (mode === 'mobile' ? 'звонки идут на мобильный' : 'звонки в браузере') + '</span></div>' +
              '<button type="button" class="ph-dp-btn ph-dp-btn--ghost" data-ph-act="offline">Сойти с линии</button>' +
            '</div>'
          : '<div class="ph-dp-line">' +
              '<div class="ph-dp-line-txt"><b>Не на линии</b><span>Выберите, куда принимать звонки</span></div>' +
              '<div class="ph-dp-line-btns">' +
                '<button type="button" class="ph-dp-btn ph-dp-btn--primary" data-ph-act="online-browser">В браузере</button>' +
                '<button type="button" class="ph-dp-btn" data-ph-act="online-mobile">На мобильный</button>' +
              '</div>' +
              '<button type="button" class="ph-dp-link" data-ph-act="mic">Проверить микрофон</button>' +
              // Смена микрофона/наушников на лету, без выхода с линии.
              '<button type="button" class="ph-dp-link" data-ph-act="audio-devices">Микрофон и наушники</button>' +
            '</div>') +
        lineBannersHtml() +
        '<form class="ph-dp-dial" data-ph-dp="dial">' +
          '<input type="tel" class="ph-dp-input" id="phDpDial" data-phone-mask="off" placeholder="+7…" autocomplete="off">' +
          '<button type="submit" class="ph-dp-btn ph-dp-btn--primary">Позвонить</button>' +
        '</form>')
      : '';
    return '<div class="hg-panel-head ph-ios-head">' +
        '<button type="button" class="ph-ios-edit" data-ph-dp="edit-toggle">Изм.</button>' +
        '<div class="ph-ios-seg" role="tablist">' +
          '<button type="button" class="ph-ios-seg-btn' + (phoneListFilter === 'all' ? ' is-active' : '') + '" data-ph-filter="all">Все</button>' +
          '<button type="button" class="ph-ios-seg-btn' + (phoneListFilter === 'missed' ? ' is-active' : '') + '" data-ph-filter="missed">Пропущ.</button>' +
        '</div>' +
        '<button type="button" class="hg-icon-btn" data-ph-dp="collapse" title="Свернуть" aria-label="Свернуть">' +
          ((window.HuginnIcons && HuginnIcons.ICO && HuginnIcons.ICO.close) || '×') +
        '</button>' +
      '</div>' +
      '<div class="ph-dp ph-dp--ios">' +
        '<button type="button" class="ph-ios-new" data-ph-dp="new-call">' +
          '<span class="ph-ios-new-ico" aria-hidden="true">' + ICON.hangup + '</span>' +
          '<span>Новый звонок</span>' +
        '</button>' +
        dialBlock +
        '<div class="ph-dp-sec">' +
          '<div class="ph-dp-sec-head ph-ios-sec"><span>Недавние звонки</span></div>' +
          listHtml +
        '</div>' +
      '</div>';
  }

  function incomingPanelHtml() {
    var v = incomingView(lastIncoming || {});
    var mobile = isMobileReceiveMode();
    var acts = mobile
      ? (
          '<button type="button" class="ph-act ph-act--answer" data-ph-dp="mobile-answered" title="Ответил на телефоне">Я ответил</button>' +
          '<button type="button" class="ph-act ph-act--transfer" data-ph-dp="transfer" title="Перевести">Перевести</button>' +
          // ОПРОСНЫЙ ЛИСТ в мобильном баннере (22.11.2026): оператор на
          // телефоне печатать не может, но открыть лист и увидеть, что ИИ
          // уже заполнил, — может. Это главный сценарий «я не заполнил».
          '<button type="button" class="ph-act" data-ph-dp="questionnaire" title="Опросный лист">Лист</button>' +
          '<button type="button" class="ph-act ph-act--hangup" data-ph-dp="hangup" title="Сбросить (Esc)">Сбросить</button>'
        )
      : (
          '<button type="button" class="ph-act ph-act--answer" data-ph-dp="answer" title="Ответить (Space)">Ответить</button>' +
          '<button type="button" class="ph-act ph-act--hangup" data-ph-dp="hangup" title="Сбросить (Esc)">Сбросить</button>'
        );
    return panelHead(mobile ? 'Звонок на мобильный' : 'Входящий звонок') +
      '<div class="ph-dp ph-dp--call">' +
        '<div class="ph-dp-who">' +
          '<div class="ph-dp-avatar is-ring" aria-hidden="true">' + esc(v.ini) + '</div>' +
          '<div class="ph-dp-who-name">' + esc(v.title) + '</div>' +
          '<div class="ph-dp-who-sub">' + esc(v.sub) + '</div>' +
        '</div>' +
        '<div class="ph-dp-callacts">' + acts + '</div>' +
        (function () {
          var P2 = window.AsgardPhone;
          var m = P2 && P2.getMode ? P2.getMode() : '';
          var reg = P2 && P2.getSipRegistered ? P2.getSipRegistered() : false;
          if (m === 'mobile' || mobile) {
            return '<div class="ph-dp-banner ph-dp-banner--warn">Ответьте с телефона. Здесь — перевод или «Я ответил».</div>';
          }
          if (!reg) {
            return '<div class="ph-dp-banner ph-dp-banner--warn">SIP не зарегистрирован — отвечать нечем. Перезайдите на линию.</div>';
          }
          return '';
        })() +
        '<div class="ph-dp-hint">' + (mobile ? 'Esc — сбросить' : 'Space — ответить, Esc — сбросить') + '</div>' +
      '</div>';
  }

  function dialingPanelHtml() {
    var P = window.AsgardPhone;
    var meta = (P && P.getCallMeta()) || {};
    var num = meta.number || '';
    var lookup = meta.lookup || {};
    var title = lookup.name || lookup.client_name || fmtPhone(num);
    return panelHead('Исходящий звонок') +
      '<div class="ph-dp ph-dp--call">' +
        '<div class="ph-dp-who">' +
          '<div class="ph-dp-avatar is-ring" aria-hidden="true">' + avatarInner(lookup.name || lookup.client_name, num) + '</div>' +
          '<div class="ph-dp-who-name">' + esc(title) + '</div>' +
          '<div class="ph-dp-who-sub">' + (ringingStarted ? 'Гудки… абонент дозванивается' : 'Соединение…') + '</div>' +
        '</div>' +
        '<div class="ph-dp-callacts">' +
          '<button type="button" class="ph-act ph-act--hangup" data-ph-dp="hangup">Отменить</button>' +
        '</div>' +
      '</div>';
  }

  function incallPanelHtml() {
    var P = window.AsgardPhone;
    var meta = (P && P.getCallMeta()) || {};
    var detail = lastCallDetail || {};
    var num = detail.number || meta.number || '';
    var lookup = meta.lookup || detail.lookup || {};
    var title = lookup.name || lookup.client_name || fmtPhone(num);
    var sub = fmtPhone(num);
    if (lookup.company) sub += ' · ' + lookup.company;
    var mobile = isMobileReceiveMode();
    var isMuted = !!(P && P.isMuted && P.isMuted());
    var isHeld = !!(P && P.getState() === 'held');
    var note = localStorage.getItem(noteKey + ':' + num) || '';
    function ctl(act, icon, label, active, danger) {
      return '<button type="button" class="ph-dp-ctl' + (active ? ' is-active' : '') + (danger ? ' is-danger' : '') + '" data-ph-dp="' + act + '">' +
        icon + '<span>' + esc(label) + '</span></button>';
    }
    var ctls = mobile
      ? ctl('transfer', ICON.transfer, 'Перевод', false)
      : (
          ctl('mute', isMuted ? ICON.micOff : ICON.mic, isMuted ? 'Вкл. мик' : 'Микрофон', isMuted) +
          ctl('hold', ICON.hold, isHeld ? 'Снять' : 'Удержание', isHeld) +
          ctl('keypad', ICON.keypad, 'Клавиши', false) +
          ctl('transfer', ICON.transfer, 'Перевод', false)
        );
    var volBlock = mobile ? '' : (
      '<div class="ph-dp-vol">' +
        '<span class="ph-dp-vol-ico" aria-hidden="true">' + (ICON.volume || ICON.speaker || '🔊') + '</span>' +
        '<input type="range" class="ph-dp-vol-range" id="phVolRange" min="0" max="3" step="0.1" value="' +
          (window.AsgardPhone && AsgardPhone.getVolume ? AsgardPhone.getVolume() : 1.6) + '" aria-label="Громкость собеседника">' +
        '<span class="ph-dp-vol-val ph-js-volval">' + Math.round((window.AsgardPhone && AsgardPhone.getVolume ? AsgardPhone.getVolume() : 1.6) * 100) + '%</span>' +
      '</div>'
    );
    return panelHead(mobile ? 'Разговор (мобильный)' : 'Разговор', isHeld ? 'на удержании' : '') +
      '<div class="ph-dp ph-dp--call">' +
        '<div class="ph-dp-who">' +
          '<div class="ph-dp-avatar' + (isHeld ? ' is-held' : ' is-live') + '" aria-hidden="true">' + avatarInner(lookup.name || lookup.client_name, num) + '</div>' +
          '<div class="ph-dp-who-name">' + esc(title) + '</div>' +
          '<div class="ph-dp-who-sub">' + esc(sub) + (mobile ? ' · на телефоне' : '') + '</div>' +
          '<div class="ph-dp-timer ph-js-timer">' + fmtTimer(Date.now() - (timerStart || Date.now())) + '</div>' +
        '</div>' +
        '<div class="ph-dp-ctls">' + ctls + '</div>' +
        volBlock +
        '<button type="button" class="ph-act ph-act--hangup ph-dp-hangup" data-ph-dp="hangup" title="Завершить (Esc)">Завершить</button>' +
        '<label class="ph-dp-notelbl">Заметка к звонку' +
          '<textarea class="ph-dp-note" id="phDpNote" data-num="' + esc(num) + '" rows="4" placeholder="Что обсудили…">' + esc(note) + '</textarea>' +
        '</label>' +
        '<div class="ph-dp-hint">' + (mobile ? 'Esc — завершить' : 'M — микрофон, H — удержание, Esc — завершить') + '</div>' +
      '</div>';
  }

  function paintPanel() {
    if (!panelEl || !document.body.contains(panelEl)) return;
    savePanelNote();
    var view = currentPanelView();
    var html = view === 'incoming' ? incomingPanelHtml()
      : view === 'incall' ? incallPanelHtml()
      : view === 'dialing' ? dialingPanelHtml()
      : idlePanelHtml();
    panelEl.innerHTML = html;
    panelEl.setAttribute('data-ph-view', view);
    if (view === 'idle') loadPanelData(false);
    if (view === 'incall') {
      tickCallTimer();
      var noteEl = panelEl.querySelector('#phDpNote');
      if (noteEl) {
        noteEl.addEventListener('input', function () {
          clearTimeout(noteTimer);
          noteTimer = setTimeout(function () {
            localStorage.setItem(noteKey + ':' + (noteEl.getAttribute('data-num') || ''), noteEl.value);
          }, 400);
        });
      }
      // Регулятор громкости входящего (0..3x). Пишем в localStorage через API.
      var volEl = panelEl.querySelector('#phVolRange');
      if (volEl && window.AsgardPhone && AsgardPhone.setVolume) {
        var volVal = panelEl.querySelector('.ph-js-volval');
        volEl.addEventListener('input', function () {
          var v = AsgardPhone.setVolume(volEl.value);
          if (volVal) volVal.textContent = Math.round(v * 100) + '%';
        });
      }
    }
  }

  function onPanelClick(e) {
    var t = e.target;
    if (!t || !t.closest) return;
    var P = window.AsgardPhone;
    // Включение окна поверх всех приложений (нужен клик пользователя).
    var cpBtn = t.closest('[data-cp-enable]');
    if (cpBtn) {
      var CP = window.AsgardCallPopup;
      if (CP && CP.open) {
        CP.open().then(function (r) {
          if (r && r.ok) {
            toast('Телефон', 'Окно звонка включено — будет поверх всех приложений', 'ok');
            CP.setOnLine(true);
          } else {
            toast('Телефон', 'Не удалось открыть окно: ' + ((r && r.reason) || 'браузер не поддерживает'), 'err');
          }
          panelData.loadedAt = 0;
          paintPanel();
        });
      }
      return;
    }
    var filterBtn = t.closest('[data-ph-filter]');
    if (filterBtn) {
      phoneListFilter = filterBtn.getAttribute('data-ph-filter') === 'missed' ? 'missed' : 'all';
      paintPanel();
      return;
    }
    var actBtn = t.closest('[data-ph-act]');
    if (actBtn) { runPhoneAction(actBtn.getAttribute('data-ph-act')); return; }
    // Повтор звонка через Хугинн (VoIP): открыть чат и запустить 1:1 звонок.
    var hgCallBtn = t.closest('[data-ph-call-hg]');
    if (hgCallBtn) {
      e.stopPropagation();
      var hgCid = Number(hgCallBtn.getAttribute('data-ph-call-hg'));
      if (hgCid > 0 && window.HuginnDock && HuginnDock.openChat) {
        Promise.resolve(HuginnDock.openChat(hgCid)).then(function () {
          if (window.HuginnCall && HuginnCall.start) return HuginnCall.start('audio');
        }).catch(function (err) { toast('Звонок', (err && err.message) || 'Не удалось', 'err'); });
      }
      return;
    }
    var callBtn = t.closest('[data-ph-call]');
    if (callBtn) {
      e.stopPropagation();
      var num = callBtn.getAttribute('data-ph-call');
      var rowEl = t.closest('.ph-dp-row');
      var nameEl = rowEl && rowEl.querySelector('.ph-dp-row-name');
      openNumberActions(num, nameEl ? nameEl.textContent : '');
      return;
    }
    var b = t.closest('[data-ph-dp]');
    if (b) {
      var a0 = b.getAttribute('data-ph-dp');
      if (a0 === 'new-call') {
        phoneDialOpen = !phoneDialOpen;
        paintPanel();
        return;
      }
      if (a0 === 'edit-toggle') {
        toast('Телефон', 'Режим изменения — скоро', 'ok');
        return;
      }
      if (a0 === 'collapse') {
        if (window.HuginnDock && HuginnDock.collapse) HuginnDock.collapse();
        return;
      }
    }
    var row = t.closest('[data-ph-open]');
    if (row) {
      var id = row.getAttribute('data-id');
      if (String(id || '').indexOf('peer-') === 0) return;
      location.hash = '#/telephony?tab=' + row.getAttribute('data-ph-open') + (id ? '&id=' + encodeURIComponent(id) : '');
      return;
    }
    if (!b || !P) return;
    var a = b.getAttribute('data-ph-dp');
    if (a === 'collapse') {
      if (window.HuginnDock && HuginnDock.collapse) HuginnDock.collapse();
    } else if (a === 'answer') {
      P.answer().catch(function (err) { toast('Телефон', err.message, 'err'); });
    } else if (a === 'mobile-answered') {
      var r = P.markMobileAnswered && P.markMobileAnswered();
      if (!r || !r.ok) toast('Телефон', (r && r.reason) || 'Не удалось', 'err');
    } else if (a === 'hangup') {
      playTone('end');
      P.hangup();
    } else if (a === 'mute') {
      var next = !(P.isMuted && P.isMuted());
      P.setMuted(next).then(paintPanel).catch(function (err) { toast('Телефон', err.message, 'err'); });
    } else if (a === 'hold') {
      P.hold(P.getState() !== 'held').then(paintPanel).catch(function (err) { toast('Телефон', err.message, 'err'); });
    } else if (a === 'keypad') {
      // ВО ВРЕМЯ РАЗГОВОРА — тональный набор в линию (30.11.2026).
      // Раньше здесь всегда открывался набор НОМЕРА: цифры падали в поле
      // ввода и никуда не уходили — «просят ввести добавочный, а клавиатуры
      // нет». Теперь: есть разговор → DTMF в звонок; нет → набор номера.
      var Pk = window.AsgardPhone;
      if (Pk && Pk.isInCall && Pk.isInCall()) {
        var d2 = lastCallDetail || {};
        openInCallKeypad(d2.number || (Pk.getCallMeta && (Pk.getCallMeta() || {}).number) || '');
      } else {
        var d = lastCallDetail || {};
        openDialPad(d.number || (P.getCallMeta() || {}).number || '');
      }
    } else if (a === 'transfer') {
      openTransferModal();
    } else if (a === 'questionnaire') {
      // Опросный лист из баннера. Звонок берём из меты текущего вызова;
      // если его нет — по последнему входящему.
      var meta = (P.getCallMeta && P.getCallMeta()) || lastCallDetail || {};
      var callId = meta.history_id || meta.call_id_local || meta.historyId || null;
      if (window.AsgardQm) {
        if (callId) window.AsgardQm.openByCall(callId);
        else window.AsgardQm.open({});
      } else {
        toast('Телефон', 'Модалка опросного листа не загружена', 'err');
      }
    }
  }

  function onPanelSubmit(e) {
    var f = e.target;
    if (!f || f.getAttribute('data-ph-dp') !== 'dial') return;
    e.preventDefault();
    var inp = f.querySelector('#phDpDial');
    var n = inp ? String(inp.value || '').trim() : '';
    if (!n || !window.AsgardPhone) return;
    var dial = AsgardPhone.outboundAsk || AsgardPhone.outbound;
    dial.call(AsgardPhone, n).then(function (r) {
      if (r && r.cancelled) return;
    }).catch(function (err) { toast('Телефон', err.message, 'err'); });
  }

  /** Вызывается HuginnDock.renderPanel при активном табе phone.
   *  Док может быть свёрнут / рейл скрыт — тогда панель не видна (panelShown=false),
   *  и прятать fallback (.ph-card/.ph-bar) нельзя: пользователь останется без UI звонка. */
  function renderPanel(el) {
    if (!el) return;
    if (panelEl !== el) {
      panelEl = el;
      if (!el.__phDpBound) {
        el.__phDpBound = true;
        var mine = function () {
          return !!el.getAttribute('data-ph-view') && !!window.HuginnDock
            && (HuginnDock.getTab() === 'phone' || HuginnDock.getTab() === 'calls');
        };
        el.addEventListener('click', function (e) { if (mine()) onPanelClick(e); });
        el.addEventListener('submit', function (e) { if (mine()) onPanelSubmit(e); });
      }
    }
    if (panelShown()) {
      hideIncomingCard();
      hideIncallBar();
      paintPanel();
      return;
    }
    paintPanel();
    if (uiMode === 'incall') showIncallBar(lastCallDetail || {});
    else if (uiMode === 'incoming') showIncomingCard(lastIncoming || {});
  }

  /** Док перерисовал/свернул панель: перекладываем звонок между панелью и запасным UI. */
  function onDockLayout() {
    syncHeaderBtn();
    if (panelEl && !panelShown()) {
      savePanelNote();
      if (panelEl.getAttribute('data-ph-view') && !(window.HuginnDock && HuginnDock.getTab && (HuginnDock.getTab() === 'phone' || HuginnDock.getTab() === 'calls'))) {
        panelEl.removeAttribute('data-ph-view');
      }
    }
    if (panelShown()) {
      hideIncomingCard();
      hideIncallBar();
      paintPanel();
      return;
    }
    if (uiMode === 'incall') showIncallBar(lastCallDetail || {});
    else if (uiMode === 'incoming') showIncomingCard(lastIncoming || {});
  }

  /**
   * ЗАВЕРШЕНИЕ ЗВОНКА — закрыть всё, что осталось (16.11.2026).
   *
   * Жалоба: «завершил звонок на телефоне — баннер не ушёл, пришлось нажимать
   * "Я ответил" и "Завершить"». Нажатие переводило UI в incall, и уже потом
   * «Завершить» его убирало. Правильно: конец звонка закрывает баннер сам.
   *
   * Вызывается из app.js по SSE call:ended. Работает идемпотентно: повторный
   * вызов на уже закрытом UI ничего не ломает.
   */
  function applyCallEnded(opts) {
    opts = opts || {};
    stopRingtone();
    stopRingback();
    ringingStarted = false;
    hideIncomingCard();
    hideIncallBar();
    lastIncoming = null;
    lastCallDetail = null;
    uiMode = 'idle';
    // Панель дока: если открыт экран разговора — вернуть к журналу.
    try {
      if (dock() && panelShown()) {
        panelData.loadedAt = 0;
        paintPanel();
      }
    } catch (_) { /* панель могла быть не инициализирована */ }
    restoreAfterCall();
    syncUi('idle');
    setBtnState('idle');
    if (!panelShown()) refreshBadge();
  }

  function restoreAfterCall() {
    var D = dock();
    var prev = autoOpened;
    autoOpened = null;
    if (!D || !prev) return;
    if (D.getTab() !== 'phone') return;
    if (prev.prevTab && prev.prevTab !== 'phone') D.openTab(prev.prevTab);
    if (prev.wasCollapsed) D.collapse();
  }

  /**
   * Клик по номеру в журнале: предложить действие, а не молча открывать журнал.
   * Позвонить (через Mango), набрать номер, скопировать.
   */
  function openNumberActions(num, name) {
    var digits = String(num || '').replace(/[^\d+]/g, '');
    if (!digits) return;
    if (!window.AsgardUI || !AsgardUI.showModal) {
      var P0 = window.AsgardPhone;
      if (P0) {
        var d0 = P0.outboundAsk || P0.outbound;
        d0.call(P0, digits).then(function (r) {
          if (r && r.cancelled) return;
        }).catch(function (e) { toast('Телефон', e.message, 'err'); });
      }
      return;
    }
    var html =
      '<div class="ph-num-head">' + esc(name || fmtPhone(digits)) + '<span>' + esc(fmtPhone(digits)) + '</span></div>' +
      '<div class="ph-num-actions">' +
        '<button type="button" class="btn primary" id="phNumCall">Позвонить</button>' +
        '<button type="button" class="btn ghost" id="phNumDial">Набрать вручную</button>' +
        '<button type="button" class="btn ghost" id="phNumCopy">Скопировать номер</button>' +
      '</div>';
    var overlay = AsgardUI.showModal({ title: 'Номер', html: html, wide: false });
    var modalEl = overlay.querySelector('.cr-m');
    if (modalEl) modalEl.classList.add('ph-modal');
    var body = overlay.querySelector('#modalBody') || overlay;
    body.querySelector('#phNumCall').onclick = function () {
      AsgardUI.closeModal && AsgardUI.closeModal();
      var P = window.AsgardPhone;
      if (!P) return;
      var d = P.outboundAsk || P.outbound;
      d.call(P, digits).then(function (r) {
        if (r && r.cancelled) return;
      }).catch(function (e) { toast('Телефон', e.message, 'err'); });
    };
    body.querySelector('#phNumDial').onclick = function () {
      AsgardUI.closeModal && AsgardUI.closeModal();
      openDialPad(digits);
    };
    body.querySelector('#phNumCopy').onclick = function () {
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(digits);
        toast('Телефон', 'Номер скопирован', 'ok');
      } catch (_) { toast('Телефон', digits, 'ok'); }
      AsgardUI.closeModal && AsgardUI.closeModal();
    };
  }

  /**
   * ТОНАЛЬНЫЙ НАБОР ВО ВРЕМЯ РАЗГОВОРА (30.11.2026).
   *
   * Отдельно от openDialPad: здесь цифры отправляются в живой звонок как DTMF
   * (AsgardPhone.sendDTMF), а не дописываются в номер. Нужно для голосовых
   * меню и «введите добавочный» — Хосе звонит по добавочному, а клавиатуры
   * в трубке нет.
   */
  function openInCallKeypad(number) {
    if (!window.AsgardUI || !AsgardUI.showModal) return;
    var html =
      '<div class="ph-num-head">' + esc(fmtPhone(number || '')) +
        '<span>Тоны уходят в разговор</span></div>' +
      '<div class="ph-dial-grid ph-dtmf-grid" id="phDtmfGrid"></div>' +
      '<div class="ph-dtmf-out" id="phDtmfOut" aria-live="polite"></div>' +
      '<p class="call-section-hint" style="margin:10px 0 0">' +
        'Нажимайте цифры — собеседник услышит тоны. Для добавочного наберите его номер.</p>';
    var overlay = AsgardUI.showModal({ title: 'Клавиши в разговоре', html: html, wide: false });
    var modalEl = overlay.querySelector('.cr-m');
    if (modalEl) modalEl.classList.add('ph-modal');
    var body = overlay.querySelector('#modalBody') || overlay;
    var grid = body.querySelector('#phDtmfGrid');
    var out = body.querySelector('#phDtmfOut');
    var typed = '';

    function press(k) {
      var P = window.AsgardPhone;
      if (!P || !P.sendDTMF) return;
      P.sendDTMF(k).then(function (r) {
        if (r && r.ok) {
          typed += k;
          if (out) out.textContent = 'Набрано: ' + typed;
          // Короткий визуальный отклик нажатия.
          var b = grid && grid.querySelector('[data-k="' + k + '"]');
          if (b) {
            b.classList.add('is-pressed');
            setTimeout(function () { b.classList.remove('is-pressed'); }, 120);
          }
        } else {
          toast('Телефон', 'Тон не отправлен: разговор не активен', 'err');
        }
      });
    }

    if (grid) {
      '123456789*0#'.split('').forEach(function (k) {
        var b = document.createElement('button');
        b.type = 'button';
        b.className = 'ph-dial-key';
        b.setAttribute('data-k', k);
        b.textContent = k;
        b.onclick = function () { press(k); };
        grid.appendChild(b);
      });
    }

    // Физическая клавиатура тоже должна работать: оператор часто набирает
    // добавочный вслепую, не глядя в модалку.
    function onKey(ev) {
      if (!ev || ev.ctrlKey || ev.altKey || ev.metaKey) return;
      var k = ev.key;
      if (!/^[0-9*#]$/.test(k)) return;
      var tag = (ev.target && ev.target.tagName) || '';
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;
      ev.preventDefault();
      press(k);
    }
    document.addEventListener('keydown', onKey);
    var closeBtn = overlay.querySelector('.cr-m-close, [data-close]');
    var cleanup = function () { document.removeEventListener('keydown', onKey); };
    if (closeBtn) closeBtn.addEventListener('click', cleanup);
    var origClose = AsgardUI.closeModal;
    // Снимаем слушатель при любом закрытии модалки.
    document.addEventListener('keydown', function esc(ev) {
      if (ev.key === 'Escape') { cleanup(); document.removeEventListener('keydown', esc); }
    });
    void origClose;
  }

  function openDialPad(prefill) {
    if (!window.AsgardUI || !AsgardUI.showModal) return;
    var html =
      '<label class="ph-dial-label">Номер<input type="tel" class="inp" id="phDialNum" data-phone-mask="off" value="' + esc(prefill || '') + '" placeholder="+7…"></label>' +
      '<div class="ph-dial-grid" id="phDialGrid"></div>' +
      '<button type="button" class="btn primary ph-dial-call" id="phDialCall">Позвонить</button>';
    var overlay = AsgardUI.showModal({ title: 'Набор номера', html: html, wide: false });
    var modalEl = overlay.querySelector('.cr-m');
    if (modalEl) modalEl.classList.add('ph-modal');
    var body = overlay.querySelector('#modalBody') || overlay;
    var grid = body.querySelector('#phDialGrid');
    if (grid) {
      '123456789*0#'.split('').forEach(function (k) {
        var b = document.createElement('button');
        b.type = 'button';
        b.className = 'ph-dial-key';
        b.textContent = k;
        b.onclick = function () {
          var inp = body.querySelector('#phDialNum');
          if (inp) inp.value += k;
        };
        grid.appendChild(b);
      });
    }
    var callBtn = body.querySelector('#phDialCall');
    if (callBtn) {
      callBtn.onclick = function () {
        var n = (body.querySelector('#phDialNum') || {}).value;
        var dial = AsgardPhone.outboundAsk || AsgardPhone.outbound;
        dial.call(AsgardPhone, n).then(function (r) {
          if (r && r.cancelled) return;
          AsgardUI.closeModal && AsgardUI.closeModal();
        }).catch(function (e) { toast('Телефон', e.message, 'err'); });
      };
    }
  }

  function openTransferModal() {
    if (!window.AsgardUI || !AsgardUI.showModal) return;
    transferMode = 'blind';
    transferChannel = 'webrtc';
    // ШАГ 1 — выбор сотрудника. Раньше сразу показывались переключатели
    // «в браузер / на мобильный», приходилось выбирать канал ДО фамилии.
    // Теперь: сначала человек, статус линии виден в списке, канал выбирается
    // на шаге подтверждения (27.10.2026).
    var html =
      '<input type="search" class="inp" id="phTrSearch" placeholder="Поиск сотрудника…">' +
      '<div class="ph-tr-list" id="phTrList">Загрузка…</div>' +
      '<div class="ph-tr-hint" id="phTrHint">Выберите сотрудника — дальше подтверждение</div>';
    var overlay = AsgardUI.showModal({ title: 'Перевод звонка', html: html });
    var modalEl = overlay.querySelector('.cr-m');
    if (modalEl) modalEl.classList.add('ph-modal');
    var body = overlay.querySelector('#modalBody') || overlay;
    var listEl = body.querySelector('#phTrList');
    var staff = [];

    Promise.all([
      fetch('/api/telephony/employees', { headers: { Authorization: 'Bearer ' + (localStorage.getItem('asgard_token') || '') } }).then(function (r) { return r.json(); }),
      fetch('/api/telephony/pbx/transfer/staff', { headers: { Authorization: 'Bearer ' + (localStorage.getItem('asgard_token') || '') } })
        .then(function (r) { return r.ok ? r.json() : { staff: [] }; })
        .catch(function () { return { staff: [] }; }),
    ]).then(function (parts) {
      var emps = (parts[0] && parts[0].employees) || [];
      var online = {};
      ((parts[1] && parts[1].staff) || []).forEach(function (s) { online[s.user_id] = s; });
      staff = emps.map(function (e) {
        var st = online[e.id] || {};
        return {
          id: e.id,
          name: e.name || e.full_name,
          phone: st.sip_username || e.phone || e.internal_phone || st.mobile_phone,
          on_line: !!st.on_line,
          // canWeb — можно ли перевести в браузер: нужен живой SIP-контакт.
          canWeb: !!(st.on_line && st.webrtc_registered && st.sip_username),
          hasMobile: !!(st.mobile_phone || e.phone || e.internal_phone),
          mode: st.receive_mode,
        };
      });
      // На линии — сверху: их и нужно переводить в браузер.
      staff.sort(function (a, b) {
        if (a.on_line !== b.on_line) return a.on_line ? -1 : 1;
        return String(a.name || '').localeCompare(String(b.name || ''), 'ru');
      });
      paintStaff('');
    }).catch(function () {
      if (listEl) listEl.textContent = 'Не удалось загрузить список';
    });

    /** ШАГ 2 — подтверждение: куда именно и кому. */
    function openConfirm(emp) {
      // Кнопка «В СРМ» доступна только когда человек реально на линии в браузере,
      // иначе перевод в пустоту = потеря клиента.
      var webDisabled = !emp.canWeb;
      var mobDisabled = !emp.hasMobile;
      var html2 =
        '<div class="ph-tr-confirm">' +
          '<div class="ph-tr-confirm__who">' + esc(emp.name) + '</div>' +
          '<div class="ph-tr-confirm__status">' +
            (emp.on_line
              ? (emp.canWeb ? 'На линии (браузер доступен)' : 'На линии, но браузер не зарегистрирован')
              : 'Не на линии') +
          '</div>' +
          '<div class="ph-seg" role="group" aria-label="Куда переводить">' +
            '<button type="button" class="ph-seg__btn' + (emp.canWeb ? ' is-active' : '') + '" data-chan="webrtc"' + (webDisabled ? ' disabled title="Сотрудник не на линии"' : '') + '>В СРМ (браузер)</button>' +
            '<button type="button" class="ph-seg__btn' + (!emp.canWeb && mobDisabled ? '' : (emp.canWeb ? '' : ' is-active')) + '" data-chan="mobile"' + (mobDisabled ? ' disabled' : '') + '>На мобильный</button>' +
          '</div>' +
          '<div class="ph-tr-confirm__actions">' +
            '<button type="button" class="btn btn--ghost" id="phTrCancel">Отмена</button>' +
            '<button type="button" class="btn primary" id="phTrDo">Перевести</button>' +
          '</div>' +
          '<div class="ph-tr-hint">Если не ответят — звонок вернётся к вам.</div>' +
        '</div>';
      var ov2 = AsgardUI.showModal({ title: 'Подтверждение перевода', html: html2 });
      var m2 = ov2.querySelector('.cr-m');
      if (m2) m2.classList.add('ph-modal');
      var b2 = ov2.querySelector('#modalBody') || ov2;
      // Текущий выбор канала: браузер, если доступен, иначе мобильный.
      var chan = emp.canWeb ? 'webrtc' : 'mobile';
      b2.querySelectorAll('.ph-seg__btn[data-chan]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          if (btn.disabled) return;
          b2.querySelectorAll('.ph-seg__btn[data-chan]').forEach(function (b) { b.classList.remove('is-active'); });
          btn.classList.add('is-active');
          chan = btn.getAttribute('data-chan') || 'mobile';
        });
      });
      b2.querySelector('#phTrCancel').addEventListener('click', function () {
        AsgardUI.closeModal && AsgardUI.closeModal();
      });
      b2.querySelector('#phTrDo').addEventListener('click', function () {
        AsgardUI.closeModal && AsgardUI.closeModal();
        doTransfer(emp, chan);
      });
    }

    function doTransfer(emp, chan) {
      var tid = emp.id != null ? emp.id : emp.phone;
      panelData.transferStatus = { status: 'trying', target: tid };
      AsgardPhone.transfer(transferMode || 'blind', tid, chan).then(function () {
        playTone('ok');
        toast('Перевод', 'Переводим на ' + emp.name + '…', 'ok');
        if (panelShown()) paintPanel();
      }).catch(function (e) {
        panelData.transferStatus = { status: 'failed', target: tid };
        toast('Перевод', e.message, 'err');
        if (panelShown()) paintPanel();
      });
    }

    function paintStaff(q) {
      q = (q || '').toLowerCase();
      var rows = staff.filter(function (s) { return !q || (s.name || '').toLowerCase().indexOf(q) >= 0; });
      if (!listEl) return;
      if (!rows.length) {
        listEl.innerHTML = '<div class="ph-tr-empty">Никого не найдено</div>';
        return;
      }
      listEl.innerHTML = rows.map(function (s) {
        var on = !!s.on_line;
        var badge = on
          ? (s.canWeb ? '<span class="ph-tr-badge ph-tr-badge--web">на линии</span>'
                      : '<span class="ph-tr-badge ph-tr-badge--mob">только моб.</span>')
          : '<span class="ph-tr-badge ph-tr-badge--off">не в сети</span>';
        return '<button type="button" class="ph-tr-row" data-id="' + s.id + '" data-phone="' + esc(s.phone || '') + '">' +
          '<span class="ph-tr-ava" aria-hidden="true">' + avatarInner(s.name, s.phone) +
            '<span class="ph-tr-dot ' + (on ? 'ph-tr-dot--on' : 'ph-tr-dot--off') + '"></span>' +
          '</span>' +
          '<span class="ph-tr-name">' + esc(s.name) + '</span>' +
          badge +
        '</button>';
      }).join('');
      listEl.querySelectorAll('.ph-tr-row').forEach(function (row) {
        row.addEventListener('click', function () {
          var id = row.getAttribute('data-id');
          var emp = null;
          for (var i = 0; i < staff.length; i++) {
            if (String(staff[i].id) === String(id)) { emp = staff[i]; break; }
          }
          if (emp) openConfirm(emp);
        });
      });
    }

    var search = body.querySelector('#phTrSearch');
    if (search) search.addEventListener('input', (window.AsgardDebounce ? AsgardDebounce(function () { paintStaff(search.value); }, 200) : function () { paintStaff(search.value); }));
  }

  function syncUi(st) {
    ensureShell();
    if (st === 'offline') {
      setBtnState('offline');
      hideIncoming();
      hideIncall();
      showTakeover(false);
    } else if (st === 'on_line_browser' || st === 'on_line_mobile') {
      setBtnState('online');
      hideIncoming();
      hideIncall();
    } else if (st === 'ringing') {
      setBtnState('ring');
    } else if (st === 'in_call' || st === 'held') {
      setBtnState('incall');
    }
    syncHeaderBtn();
    if (panelShown()) paintPanel();
  }

  function onPhoneEvent(ev) {
    var d = ev.detail || {};
    var type = d.type;
    var P = window.AsgardPhone;
    if (!P) return;
    if (type === 'takeover') showTakeover(true);
    if (type === 'leader') showTakeover(false);
    if (type === 'on_line_count' || type === 'line_join') {
      // MULTI-LINE (V442): на линии может быть несколько человек. Показываем
      // счётчик, чтобы было понятно, что линия не эксклюзивна.
      var cnt = (d && (d.count || (d.data && d.data.on_line_count))) || null;
      if (cnt != null) toast('Телефон', 'На линии: ' + cnt, 'ok');
      if (panelShown()) paintPanel();
      return;
    }
    if (type === 'transfer_failed') {
      // ИНЦИДЕНТ 28.10.2026: перевод не удался — клиент ОСТАЛСЯ на линии.
      // Показываем причину явно, чтобы оператор не сбрасывал вызов и не звонил
      // коллеге вручную (это теряло клиента).
      var dd = (d && d.detail) || d || {};
      toast('Перевод не выполнен', (dd.reason || 'неизвестная причина') + '. Клиент на линии — повторите перевод', 'err');
      panelData.loadedAt = 0;
      syncUi(P.getState());
      if (panelShown()) paintPanel();
      return;
    }
    if (type === 'line_taken' || type === 'line_taken_by_me') {
      // MULTI-LINE (V442): снятие линии теперь означает НЕ перехват коллегой,
      // а фоновую гигиену (stale heartbeat / конец смены). Разговор не рвём —
      // applyLineTaken() сам решает (keptCall) и оставляет медиа живым.
      var P2 = window.AsgardPhone;
      if (type === 'line_taken') {
        var d2 = (d && d.detail) || d || {};
        var kept = !!(d2.in_call || d2.keptCall);
        if (kept) {
          toast('Телефон', 'Вы сняты с линии (нет активности). Разговор продолжается — по завершении встаньте на линию снова', 'warn');
        } else {
          toast('Телефон', 'Вы сняты с линии', 'warn');
        }
        if (P2 && P2.getState && P2.getState() !== 'offline' && !kept) {
          try { P2.goOffline(); } catch (_) { /* ignore */ }
        }
      } else {
        toast('Телефон', 'Вы на линии', 'ok');
      }
      panelData.loadedAt = 0;
      syncUi(P2 ? P2.getState() : 'offline');
      if (panelShown()) paintPanel();
      return;
    }
    if (type === 'state' || type === 'ready') {
      syncUi(P.getState());
      // Гудок ожидания для исходящего: старт на 'ringing', стоп при ответе/конце.
      if (P.getState() === 'ringing') {
        var cm = P.getCallMeta && P.getCallMeta();
        if (cm && cm.direction === 'outbound') startRingback(); else stopRingback();
      } else {
        stopRingback();
      }
    }
    if (type === 'incoming') renderIncoming(d);
    if (type === 'incoming_mobile') renderMobileIncoming(d);
    if (type === 'progress') {
      // Абонент дозванивается: показать «Гудки…».
      ringingStarted = true;
      if (panelShown() && currentPanelView() === 'dialing') paintPanel();
    }
    if (type === 'lookup' && uiMode === 'incoming' && panelShown()) paintPanel();
    if (type === 'mute' && uiMode === 'incall' && panelShown()) paintPanel();
    if (type === 'connected' || (type === 'state' && P.getState() === 'in_call')) { stopRingback(); ringingStarted = false; renderIncall(d); }
    if (type === 'ended' || type === 'failed' || type === 'hangup') {
      stopRingback();
      hideIncoming();
      hideIncall();
      restoreAfterCall();
      panelData.loadedAt = 0;
      syncUi(P.getState());
      if (!panelShown()) refreshBadge();
      if (AsgardPhone.consumePendingReload && AsgardPhone.consumePendingReload()) {
        setTimeout(function () { location.reload(); }, 450);
      }
    }
    if (type === 'transfer' || type === 'transfer_status') {
      panelData.transferStatus = {
        status: (d.status || (d.detail && d.detail.status) || 'trying'),
        target: d.target,
      };
      toast('Перевод', ({
        trying: 'Перевод…',
        answered: 'Абонент ответил',
        noanswer: 'Не ответил — возврат',
        returned: 'Звонок вернулся',
        failed: 'Перевод не удался',
      })[panelData.transferStatus.status] || panelData.transferStatus.status, 'info');
      if (panelShown()) paintPanel();
    }
    if (type === 'audio_blocked') dom.audioBanner.style.display = 'flex';
  }

  function bindTelLinks() {
    document.addEventListener('click', function (e) {
      var a = e.target.closest && e.target.closest('a[href^="tel:"]');
      if (!a) return;
      if (!window.AsgardPhone) return;
      // Исходящий: спрашиваем канал (браузер / «сначала мне»), иначе при
      // неготовом SIP звонок молча уходил на мобильный оператора.
      e.preventDefault();
      var num = a.getAttribute('href').replace(/^tel:/i, '');
      var dial = AsgardPhone.outboundAsk || AsgardPhone.outbound;
      dial.call(AsgardPhone, num).then(function (r) {
        if (r && r.cancelled) return;
      }).catch(function (err) { toast('Телефон', err.message, 'err'); });
    }, true);
  }

  function tryInitAfterLayout() {
    var hadBtn = !!dom.btn;
    ensureShell();
    if (!window.AsgardPhone) return;
    // Без шапочной кнопки (нет #asgardPhoneSlot) — не звать syncUi:
    // ensureShell всё равно создаёт .ph-card/.ph-bar → MutationObserver → цикл
    // syncUi → paintPanel → mutation → … (страница зависает).
    if (!dom.btn) {
      syncRail();
      syncHeaderBtn();
      return;
    }
    // Не гонять полный syncUi на каждый MutationObserver-тик:
    // иначе paint incoming → DOM mutation → syncUi(offline) → hideIncoming.
    // Также не затирать видимый incall/ring кнопкой «ringing» из ядра.
    if (!hadBtn) {
      syncUi(AsgardPhone.getState());
      return;
    }
    syncHeaderBtn();
    if (uiMode === 'incall') setBtnState('incall');
    else if (uiMode === 'incoming') setBtnState('ring');
    else setBtnState(mapPhoneBtnState(AsgardPhone.getState()));
  }

  function mapPhoneBtnState(st) {
    if (st === 'on_line_browser' || st === 'on_line_mobile') return 'online';
    if (st === 'ringing') return 'ring';
    if (st === 'in_call' || st === 'held') return 'incall';
    return 'offline';
  }

  function isTypingTarget(el) {
    if (!el) return false;
    var tag = (el.tagName || '').toLowerCase();
    return tag === 'input' || tag === 'textarea' || tag === 'select' || el.isContentEditable;
  }

  function ensureHotkeyHint() {
    var hint = document.getElementById('phHotkeyHint');
    if (hint) return hint;
    hint = document.createElement('div');
    hint.id = 'phHotkeyHint';
    hint.className = 'ph-hotkey-hint';
    hint.innerHTML =
      '<div><kbd>Space</kbd> ответить</div>' +
      '<div><kbd>Esc</kbd> сброс</div>' +
      '<div><kbd>M</kbd> микрофон</div>' +
      '<div><kbd>H</kbd> удержание</div>' +
      '<div><kbd>?</kbd> эта подсказка</div>';
    document.body.appendChild(hint);
    return hint;
  }

  var hotkeysBound = false;
  function bindHotkeys() {
    if (hotkeysBound) return;
    hotkeysBound = true;
    document.addEventListener('keydown', function (e) {
      if (isTypingTarget(e.target)) return;
      if (e.key === '?' || (e.shiftKey && e.key === '/')) {
        e.preventDefault();
        ensureHotkeyHint().classList.toggle('is-open');
        return;
      }
      if (!window.AsgardPhone) return;
      var incomingOpen = uiMode === 'incoming';
      var incallOpen = uiMode === 'incall';
      if (e.key === 'Escape') {
        var hint = document.getElementById('phHotkeyHint');
        if (hint && hint.classList.contains('is-open')) { hint.classList.remove('is-open'); return; }
        if (incomingOpen) { e.preventDefault(); AsgardPhone.hangup(); return; }
        if (incallOpen) { e.preventDefault(); playTone('end'); AsgardPhone.hangup(); return; }
      }
      if (e.code === 'Space' && incomingOpen) {
        e.preventDefault();
        if (isMobileReceiveMode()) {
          var mr = AsgardPhone.markMobileAnswered && AsgardPhone.markMobileAnswered();
          if (!mr || !mr.ok) toast('Телефон', (mr && mr.reason) || 'Не удалось', 'err');
        } else {
          AsgardPhone.answer().catch(function (err) { toast('Телефон', err.message, 'err'); });
        }
        return;
      }
      if (!incallOpen) return;
      if (isMobileReceiveMode()) return; // mute/hold только для WebRTC
      if (e.key === 'm' || e.key === 'M') {
        e.preventDefault();
        var next = !(AsgardPhone.isMuted && AsgardPhone.isMuted());
        AsgardPhone.setMuted(next).catch(function (err) { toast('Телефон', err.message, 'err'); });
      } else if (e.key === 'h' || e.key === 'H') {
        e.preventDefault();
        var held = AsgardPhone.getState() === 'held';
        AsgardPhone.hold(!held).catch(function (err) { toast('Телефон', err.message, 'err'); });
      }
    });
  }

  var phoneUiReady = false;
  function ensurePhoneUiBound() {
    if (!canUseTelephony()) return false;
    if (!phoneUiReady) {
      phoneUiReady = true;
      document.addEventListener('asgard-phone', onPhoneEvent);
      bindTelLinks();
      document.addEventListener('asgard-phone', function (ev) {
        if (ev.detail && ev.detail.type === 'audio_blocked') sessionStorage.setItem('asgard_phone_audio_blocked', '1');
      });
      document.addEventListener('huginn-dock', onDockLayout);
      var resizeT = null;
      window.addEventListener('resize', function () {
        clearTimeout(resizeT);
        resizeT = setTimeout(onDockLayout, 200);
      });
      document.addEventListener('visibilitychange', function () {
        if (!document.hidden) refreshBadge();
      });
      refreshBadge();
      badgeTimer = setInterval(refreshBadge, 120000);
    }
    bindHotkeys();
    tryInitAfterLayout();
    if (sessionStorage.getItem('asgard_phone_audio_blocked')) {
      dom.audioBanner && (dom.audioBanner.style.display = 'flex');
    }
    return true;
  }

  function init() {
    ensurePhoneUiBound();
    var obs = new MutationObserver(function () {
      if (document.getElementById('asgardPhoneSlot') || document.querySelector('.topbar .badges') || window.AsgardAuth) {
        ensurePhoneUiBound();
      }
    });
    if (document.body) obs.observe(document.body, { childList: true, subtree: true });
  }

  window.AsgardPhoneUI = {
    init: init,
    fmtPhone: fmtPhone,
    openDialPad: openDialPad,
    openHotkeyHelp: function () { ensureHotkeyHint().classList.add('is-open'); },
    renderPanel: renderPanel,
    // Закрытие баннера/панели по факту окончания звонка (SSE call:ended).
    applyCallEnded: applyCallEnded,
    // Тестовый хук: позволяет отрисовать строку журнала без входа в CRM
    // (визуальная проверка вида списка звонков).
    __renderCallRow: callRowHtml,
    // Тестовые хуки для проверки аватаров (инициалы/иконка трубки).
    __initialsFrom: initialsFrom,
    __avatarInner: avatarInner,
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
