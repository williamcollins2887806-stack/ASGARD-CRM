/**
 * ASGARD CRM - Push Notifications Client Module
 * Handles subscription, badge, notification preferences, install prompt
 * Session 15: Badge polling, notification click handler, install prompt
 */
window.AsgardPush = (function() {
  var STORAGE_KEY = 'asgard_push_subscribed';
  var PREFS_KEY = 'asgard_push_prefs';
  var _badgeInterval = null;
  var _deferredInstallPrompt = null;

  // ── Check Support ──
  function isSupported() {
    return 'serviceWorker' in navigator &&
           'PushManager' in window &&
           'Notification' in window;
  }

  function getPermissionState() {
    if (!isSupported()) return 'unsupported';
    return Notification.permission;
  }

  function isSubscribed() {
    return localStorage.getItem(STORAGE_KEY) === '1';
  }

  // ── Get VAPID Key from server ──
  async function getVapidKey() {
    try {
      var resp = await fetch('/api/push/vapid-key');
      var data = await resp.json();
      return data.publicKey;
    } catch (e) {
      console.error('[Push] Failed to get VAPID key:', e);
      return null;
    }
  }

  // ── Convert VAPID key to Uint8Array ──
  function urlBase64ToUint8Array(base64String) {
    var padding = '='.repeat((4 - base64String.length % 4) % 4);
    var base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
    var raw = atob(base64);
    var arr = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; i++) arr[i] = raw.charCodeAt(i);
    return arr;
  }

  // ── Subscribe to push ──
  async function subscribe() {
    if (!isSupported()) return { success: false, reason: 'unsupported' };

    var permission = await Notification.requestPermission();
    if (permission !== 'granted') {
      return { success: false, reason: 'denied' };
    }
    return subscribeSilent();
  }

  /**
   * Subscribe/refresh WITHOUT prompting (permission must be granted already).
   * Used at startup and on pushsubscriptionchange so a rotated/stale endpoint
   * (e.g. an old Apple subscription) is replaced silently.
   */
  async function subscribeSilent() {
    if (!isSupported() || Notification.permission !== 'granted') {
      return { success: false, reason: 'no_permission' };
    }

    try {
      var vapidKey = await getVapidKey();
      if (!vapidKey) return { success: false, reason: 'no_vapid_key' };

      var reg = await navigator.serviceWorker.ready;
      var subscription = await reg.pushManager.getSubscription();
      if (!subscription) {
        subscription = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(vapidKey)
        });
      }

      var sub = subscription.toJSON();
      var auth = window.AsgardAuth ? AsgardAuth.getAuth() : null;
      if (!auth) return { success: false, reason: 'not_authenticated' };

      var resp = await fetch('/api/push/subscribe', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + auth.token
        },
        body: JSON.stringify({
          endpoint: sub.endpoint,
          keys: sub.keys,
          device_info: getDeviceInfo()
        })
      });

      if (resp.ok) {
        localStorage.setItem(STORAGE_KEY, '1');
        return { success: true };
      }

      return { success: false, reason: 'server_error' };
    } catch (e) {
      console.error('[Push] Subscribe error:', e);
      return { success: false, reason: e.message };
    }
  }

  // ── Unsubscribe ──
  async function unsubscribe() {
    try {
      var reg = await navigator.serviceWorker.ready;
      var subscription = await reg.pushManager.getSubscription();
      if (subscription) {
        var endpoint = subscription.endpoint;
        await subscription.unsubscribe();

        var auth = window.AsgardAuth ? AsgardAuth.getAuth() : null;
        if (auth) {
          await fetch('/api/push/unsubscribe', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': 'Bearer ' + auth.token
            },
            body: JSON.stringify({ endpoint: endpoint })
          });
        }
      }

      localStorage.removeItem(STORAGE_KEY);
      return { success: true };
    } catch (e) {
      console.error('[Push] Unsubscribe error:', e);
      return { success: false, reason: e.message };
    }
  }

  // ── Device Info ──
  function getDeviceInfo() {
    var ua = navigator.userAgent;
    if (/iPhone|iPad/.test(ua)) return 'iOS ' + ((/OS (\d+)/.exec(ua)) || ['',''])[1];
    if (/Android/.test(ua)) return 'Android';
    if (/Mac/.test(ua)) return 'macOS';
    if (/Windows/.test(ua)) return 'Windows';
    if (/Linux/.test(ua)) return 'Linux';
    return 'Unknown';
  }

  // ═══════════════════════════════════════════════════════════════
  // BADGE — composite count (notifications + approvals + chats)
  // ═══════════════════════════════════════════════════════════════
  async function updateBadge() {
    if (!('setAppBadge' in navigator)) return;

    try {
      var auth = window.AsgardAuth ? AsgardAuth.getAuth() : null;
      if (!auth) return;

      var resp = await fetch('/api/push/badge-count', {
        headers: { 'Authorization': 'Bearer ' + auth.token }
      });
      if (!resp.ok) return;

      var data = await resp.json();
      var count = data.count || 0;

      if (count > 0) {
        navigator.setAppBadge(count);
      } else {
        navigator.clearAppBadge();
      }
    } catch (e) {
      // Silently fail — badge is not critical
    }
  }

  function startBadgePolling() {
    if (_badgeInterval) return;
    updateBadge();
    _badgeInterval = setInterval(updateBadge, 60000); // каждые 60 секунд
  }

  function stopBadgePolling() {
    if (_badgeInterval) {
      clearInterval(_badgeInterval);
      _badgeInterval = null;
    }
  }

  // ═══════════════════════════════════════════════════════════════
  // NOTIFICATION CLICK handler — from Service Worker message
  // ═══════════════════════════════════════════════════════════════
  function initNotificationClickHandler() {
    if (!('serviceWorker' in navigator)) return;

    navigator.serviceWorker.addEventListener('message', function(event) {
      var msg = event.data;
      if (!msg) return;

      // Push action click (Variant B: app handles the action)
      if (msg.type === 'NOTIFICATION_CLICK') {
        var url = msg.url || '';
        // Check if URL has action params
        var qIndex = url.indexOf('?');
        if (qIndex !== -1) {
          var search = url.substring(qIndex + 1);
          var params = new URLSearchParams(search);
          var action = params.get('action');
          var entityType = params.get('type');
          var entityId = params.get('id');

          if (action && entityType && entityId) {
            // Navigate to approvals page and trigger the action
            var hashPart = url.substring(0, qIndex);
            location.hash = hashPart || '/approvals';
            // Dispatch custom event for approval module to pick up
            setTimeout(function() {
              window.dispatchEvent(new CustomEvent('push-action', {
                detail: { action: action, entityType: entityType, entityId: entityId, actionType: params.get('action_type') }
              }));
            }, 300);
            updateBadge();
            return;
          }
        }
        // Simple navigation
        if (url.startsWith('#')) {
          location.hash = url.substring(1);
        } else if (url.startsWith('/')) {
          location.hash = url;
        } else {
          location.hash = url;
        }
        updateBadge();
        return;
      }

      // Offline action queued
      if (msg.type === 'ACTION_QUEUED') {
        if (window.M && M.Toast) {
          M.Toast({ message: 'Действие будет выполнено при восстановлении связи', type: 'warning', duration: 4000 });
        }
        return;
      }

      // Background Sync completed
      if (msg.type === 'SYNC_COMPLETE') {
        if (window.M && M.Toast) {
          M.Toast({ message: 'Отложенные действия выполнены (' + msg.processed + ')', type: 'success' });
        }
        updateBadge();
        return;
      }
    });
  }

  // ═══════════════════════════════════════════════════════════════
  // INSTALL PROMPT — предложение установить на главный экран
  // ═══════════════════════════════════════════════════════════════
  function isYandexBrowser() {
    return /YaBrowser|Yandex/i.test(navigator.userAgent || '');
  }

  function initInstallPrompt() {
    // Install не зависит от PushManager — слушаем BIP всегда.
    window.addEventListener('beforeinstallprompt', function(e) {
      e.preventDefault();
      _deferredInstallPrompt = e;
      var dismissed = parseInt(localStorage.getItem('asgard_install_dismissed') || '0', 10);
      if (dismissed >= 3) return;
      setTimeout(function() {
        if (_deferredInstallPrompt) showInstallBanner();
      }, 30000);
    });

    if (isIOS() && !isStandalone()) {
      var dismissed = parseInt(localStorage.getItem('asgard_install_dismissed') || '0', 10);
      if (dismissed >= 3) return;
      setTimeout(function() { showIOSInstallBanner(); }, 30000);
    } else if (isYandexBrowser() && !isStandalone() && !_deferredInstallPrompt) {
      var yd = parseInt(localStorage.getItem('asgard_install_dismissed') || '0', 10);
      if (yd < 3) {
        setTimeout(function() { showManualInstallBanner('yandex'); }, 45000);
      }
    }
  }

  function isIOS() {
    return /iPhone|iPad|iPod/.test(navigator.userAgent) && !window.MSStream;
  }

  function isStandalone() {
    return window.matchMedia('(display-mode: standalone)').matches ||
           window.navigator.standalone === true;
  }

  function installInstructionHtml(kind) {
    if (kind === 'yandex') {
      return ''
        + '<div style="font-size:13px;color:var(--t1);line-height:1.55">'
        +   '<div style="margin-bottom:8px">В Яндекс.Браузере:</div>'
        +   '<ol style="margin:0;padding-left:18px">'
        +     '<li>Откройте меню ⋮</li>'
        +     '<li>Выберите «Установить сайт» или «Добавить на рабочий стол»</li>'
        +     '<li>Подтвердите установку</li>'
        +   '</ol>'
        + '</div>';
    }
    if (kind === 'ios') {
      return ''
        + '<div style="font-size:13px;color:var(--t1);line-height:1.6">'
        +   '<div style="margin-bottom:8px">1) Нажмите «Поделиться»</div>'
        +   '<div>2) Выберите «На экран Домой»</div>'
        + '</div>';
    }
    return '<div style="font-size:13px;color:var(--t2)">Установите приложение через меню браузера: «Установить» / «Добавить на главный экран».</div>';
  }

  function showInstallToastCard(html, onPrimary, primaryLabel) {
    var host = document.getElementById('asgard-install-card');
    if (host) host.remove();
    host = document.createElement('div');
    host.id = 'asgard-install-card';
    host.setAttribute('role', 'dialog');
    host.style.cssText = 'position:fixed;z-index:100050;left:16px;right:16px;bottom:16px;max-width:420px;margin:0 auto;padding:16px;border-radius:16px;background:var(--bg2,#121a2b);border:1px solid var(--brd);box-shadow:0 12px 40px rgba(0,0,0,.35);display:grid;gap:12px';
    host.innerHTML = html
      + '<div style="display:grid;gap:8px;grid-template-columns:1fr 1fr">'
      +   '<button type="button" id="asgardInstallPrimary" class="btn" style="height:44px">' + (primaryLabel || 'Установить') + '</button>'
      +   '<button type="button" id="asgardInstallDismiss" class="btn ghost" style="height:44px">Не сейчас</button>'
      + '</div>';
    document.body.appendChild(host);
    host.querySelector('#asgardInstallPrimary').onclick = function () {
      host.remove();
      if (onPrimary) onPrimary();
    };
    host.querySelector('#asgardInstallDismiss').onclick = function () {
      var c = parseInt(localStorage.getItem('asgard_install_dismissed') || '0', 10);
      localStorage.setItem('asgard_install_dismissed', String(c + 1));
      host.remove();
    };
  }

  function promptInstall() {
    if (isStandalone()) {
      if (window.AsgardUI && AsgardUI.toast) AsgardUI.toast('PWA', 'Уже установлено', 'ok');
      return Promise.resolve({ ok: true, installed: true });
    }
    if (_deferredInstallPrompt) {
      return _deferredInstallPrompt.prompt().then(function () {
        return _deferredInstallPrompt.userChoice;
      }).then(function (result) {
        _deferredInstallPrompt = null;
        return { ok: true, outcome: result && result.outcome };
      }).catch(function (e) {
        return { ok: false, error: e.message };
      });
    }
    var kind = isIOS() ? 'ios' : (isYandexBrowser() ? 'yandex' : 'manual');
    showManualInstallBanner(kind);
    return Promise.resolve({ ok: true, manual: true, kind: kind });
  }

  function showManualInstallBanner(kind) {
    var title = kind === 'yandex' ? 'Установка в Яндекс.Браузере' : (kind === 'ios' ? 'Установка на iPhone' : 'Установка приложения');
    var body = ''
      + '<div style="display:flex;align-items:center;gap:12px">'
      +   '<img src="./assets/img/icon-96.png" width="48" height="48" style="border-radius:12px" alt="ASGARD">'
      +   '<div><div style="font-size:15px;font-weight:700;color:var(--t1)">' + title + '</div>'
      +   '<div style="font-size:12px;color:var(--t2);margin-top:2px">АСГАРД CRM на рабочий стол</div></div></div>'
      + installInstructionHtml(kind);
    if (window.M && M.BottomSheet) {
      var content = document.createElement('div');
      content.innerHTML = body + '<button type="button" id="btnInstallManualOk" class="btn" style="margin-top:12px;width:100%;height:48px">Понятно</button>';
      var sheet = M.BottomSheet({ title: 'Установка', content: content });
      content.querySelector('#btnInstallManualOk').onclick = function () {
        var c = parseInt(localStorage.getItem('asgard_install_dismissed') || '0', 10);
        localStorage.setItem('asgard_install_dismissed', String(c + 1));
        sheet.close();
      };
      return;
    }
    showInstallToastCard(body, function () {}, 'Понятно');
  }

  function showInstallBanner() {
    var body = ''
      + '<div style="display:flex;align-items:center;gap:12px">'
      +   '<img src="./assets/img/icon-96.png" width="48" height="48" style="border-radius:12px" alt="ASGARD">'
      +   '<div><div style="font-size:15px;font-weight:700;color:var(--t1)">Установить АСГАРД CRM</div>'
      +   '<div style="font-size:12px;color:var(--t2);margin-top:2px">Быстрый доступ с главного экрана</div></div></div>';

    function doPrompt() {
      if (_deferredInstallPrompt) {
        _deferredInstallPrompt.prompt();
        _deferredInstallPrompt.userChoice.then(function (result) {
          if (result.outcome === 'accepted' && window.AsgardUI && AsgardUI.toast) {
            AsgardUI.toast('PWA', 'Приложение установлено', 'ok');
          }
          _deferredInstallPrompt = null;
        });
      } else {
        showManualInstallBanner(isYandexBrowser() ? 'yandex' : (isIOS() ? 'ios' : 'manual'));
      }
    }

    if (window.M && M.BottomSheet) {
      var content = document.createElement('div');
      content.innerHTML = body
        + '<div style="display:grid;gap:10px;margin-top:12px">'
        +   '<button id="btnInstallYes" type="button" class="btn" style="height:52px">Установить</button>'
        +   '<button id="btnInstallNo" type="button" class="btn ghost" style="height:48px">Не сейчас</button>'
        + '</div>';
      var sheet = M.BottomSheet({ title: 'Установка', content: content });
      content.querySelector('#btnInstallYes').onclick = function () { sheet.close(); doPrompt(); };
      content.querySelector('#btnInstallNo').onclick = function () {
        var c = parseInt(localStorage.getItem('asgard_install_dismissed') || '0', 10);
        localStorage.setItem('asgard_install_dismissed', String(c + 1));
        sheet.close();
      };
      return;
    }
    showInstallToastCard(body, doPrompt, 'Установить');
  }

  function showIOSInstallBanner() {
    if (!window.M || !M.BottomSheet) return;

    var content = document.createElement('div');
    content.innerHTML = ''
      + '<div style="display:grid;gap:14px">'
      +   '<div style="display:flex;align-items:center;gap:14px;padding:16px;border-radius:16px;background:var(--bg3);border:1px solid var(--brd)">'
      +     '<img src="./assets/img/icon-96.png" width="48" height="48" style="border-radius:12px" alt="ASGARD">'
      +     '<div>'
      +       '<div style="font-size:15px;font-weight:700;color:var(--t1)">Установить АСГАРД CRM</div>'
      +       '<div style="font-size:12px;color:var(--t2);margin-top:2px">Добавьте на экран «Домой»</div>'
      +     '</div>'
      +   '</div>'
      +   '<div style="padding:16px;border-radius:16px;background:var(--bg3);border:1px solid var(--brd)">'
      +     '<div style="font-size:13px;color:var(--t1);line-height:1.6">'
      +       '<div style="display:flex;align-items:center;gap:8px;margin-bottom:8px"><span style="font-size:20px">1️⃣</span> Нажмите <span style="display:inline-flex;align-items:center;gap:3px;padding:2px 8px;border-radius:6px;background:rgba(0,122,255,0.15);font-weight:600;font-size:12px"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#007aff" stroke-width="2.5" stroke-linecap="round"><path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8"/><polyline points="16 6 12 2 8 6"/><line x1="12" y1="2" x2="12" y2="15"/></svg> Поделиться</span></div>'
      +       '<div style="display:flex;align-items:center;gap:8px"><span style="font-size:20px">2️⃣</span> Выберите «На экран Домой»</div>'
      +     '</div>'
      +   '</div>'
      +   '<div style="text-align:center;padding:8px 0">'
      +     '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" style="animation:100%{transform:translateY(0)}50%{transform:translateY(-8px)}}</style>'
      +   '<button id="btnIOSClose" type="button" style="height:48px;width:100%;border-radius:16px;border:1px solid var(--brd);background:var(--bg3);color:var(--t2);font-size:14px;font-weight:700;cursor:pointer">Понятно</button>'
      + '</div>';

    var sheet = M.BottomSheet({ title: 'Установка на iPhone', content: content });
    content.querySelector('#btnIOSClose').addEventListener('click', function() {
      var c = parseInt(localStorage.getItem('asgard_install_dismissed') || '0', 10);
      localStorage.setItem('asgard_install_dismissed', String(c + 1));
      sheet.close();
    });
  }

  // ── Notification Preferences ──
  function getPrefs() {
    try {
      return JSON.parse(localStorage.getItem(PREFS_KEY) || '{}');
    } catch (e) { return {}; }
  }

  function savePrefs(prefs) {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  }

  function isTypeEnabled(type) {
    var prefs = getPrefs();
    if (prefs[type] === false) return false;
    return true;
  }

  function setTypeEnabled(type, enabled) {
    var prefs = getPrefs();
    prefs[type] = !!enabled;
    savePrefs(prefs);
  }

  // ── Show enable prompt (non-intrusive) ──
  function showEnablePrompt() {
    if (!isSupported()) return;
    if (isSubscribed()) return;
    if (Notification.permission === 'denied') return;

    var dismissed = parseInt(localStorage.getItem('asgard_push_dismissed') || '0', 10);
    if (dismissed >= 3) return;

    setTimeout(function() {
      if (isSubscribed()) return;

      if (window.M && M.BottomSheet) {
        var promptId = 'push-prompt-' + Math.random().toString(36).slice(2, 8);
        var content = document.createElement('div');
        var hint = /iPhone|iPad/.test(navigator.userAgent)
          ? 'Добавьте CRM на экран Домой и разрешите уведомления в Safari на iPhone.'
          : 'Включите push, чтобы быстро получать важные события CRM.';

        content.innerHTML = ''
          + '<div style="display:grid;gap:14px">'
          +   '<div style="padding:18px;border-radius:18px;background:var(--hero-grad);box-shadow:var(--hero-shadow);color:#fff;overflow:hidden">'
          +     '<div style="font-size:11px;font-weight:600;letter-spacing:1.1px;opacity:.7;text-transform:uppercase;margin-bottom:6px">ASGARD MOBILE</div>'
          +     '<div style="font-size:22px;font-weight:800;line-height:1.1;letter-spacing:-.5px;margin-bottom:8px">Push-уведомления</div>'
          +     '<div style="font-size:13px;line-height:1.45;opacity:.86">' + hint + '</div>'
          +   '</div>'
          +   '<div style="display:grid;gap:10px">'
          +     '<div style="display:flex;gap:10px;align-items:flex-start;padding:14px 16px;border-radius:16px;background:var(--surface-alt);border:1px solid var(--border)"><div style="font-size:18px;line-height:1">🔔</div><div><div style="font-size:14px;font-weight:700;color:var(--text);margin-bottom:2px">Задачи, чаты, согласования</div><div style="font-size:12px;line-height:1.45;color:var(--text-sec)">Будьте в курсе важных событий, даже когда CRM закрыта.</div></div></div>'
          +     '<div style="display:flex;gap:10px;align-items:flex-start;padding:14px 16px;border-radius:16px;background:var(--surface-alt);border:1px solid var(--border)"><div style="font-size:18px;line-height:1">⚙️</div><div><div style="font-size:14px;font-weight:700;color:var(--text);margin-bottom:2px">Гибкие типы уведомлений</div><div style="font-size:12px;line-height:1.45;color:var(--text-sec)">Нужные push можно настроить прямо в профиле.</div></div></div>'
          +   '</div>'
          +   '<div style="display:grid;gap:10px;padding-top:2px">'
          +     '<button id="' + promptId + '-yes" type="button" style="height:52px;border:none;border-radius:16px;background:var(--hero-grad);color:#fff;font-size:15px;font-weight:800;letter-spacing:-.2px;box-shadow:var(--fab-shadow);cursor:pointer">Включить уведомления</button>'
          +     '<button id="' + promptId + '-no" type="button" style="height:48px;border-radius:16px;border:1px solid var(--border);background:var(--surface-alt);color:var(--text-sec);font-size:14px;font-weight:700;cursor:pointer">Позже</button>'
          +   '</div>'
          + '</div>';

        var sheet = M.BottomSheet({ title: 'Уведомления', content: content });
        var yesBtn = content.querySelector('#' + promptId + '-yes');
        var noBtn = content.querySelector('#' + promptId + '-no');

        yesBtn.addEventListener('click', async function() {
          yesBtn.disabled = true;
          yesBtn.textContent = 'Подключаем...';
          var result = await subscribe();
          sheet.close();
          if (result.success) {
            M.Toast({ message: 'Push-уведомления включены', type: 'success' });
          } else if (result.reason === 'denied') {
            M.Toast({ message: 'Доступ к уведомлениям отклонен', type: 'warning' });
          } else {
            M.Toast({ message: 'Не удалось включить уведомления', type: 'danger' });
          }
        });

        noBtn.addEventListener('click', function() {
          var c = parseInt(localStorage.getItem('asgard_push_dismissed') || '0', 10);
          localStorage.setItem('asgard_push_dismissed', String(c + 1));
          sheet.close();
        });
        return;
      }

      // Desktop fallback — use AsgardUI modal
      if (window.AsgardUI && AsgardUI.showModal) {
        var modalHtml = '<div class="cr-push-prompt">'
          + '<p>Включите push-уведомления, чтобы получать важные события CRM даже когда вкладка закрыта.</p>'
          + '<div class="cr-push-prompt__actions">'
          + '<button class="btn primary" id="pushPromptYes">Включить уведомления</button>'
          + '<button class="btn ghost" id="pushPromptNo">Позже</button>'
          + '</div></div>';
        AsgardUI.showModal('Push-уведомления', modalHtml);
        var yesD = document.getElementById('pushPromptYes');
        var noD = document.getElementById('pushPromptNo');
        if (yesD) yesD.addEventListener('click', async function() {
          yesD.disabled = true;
          yesD.textContent = 'Подключаем...';
          var result = await subscribe();
          AsgardUI.hideModal();
          if (result.success) {
            AsgardUI.toast('Уведомления', 'Push-уведомления включены');
          } else if (result.reason === 'denied') {
            AsgardUI.toast('Уведомления', 'Доступ к уведомлениям отклонен браузером', 'err');
          } else {
            AsgardUI.toast('Уведомления', 'Не удалось включить: ' + (result.reason || 'ошибка'), 'err');
          }
        });
        if (noD) noD.addEventListener('click', function() {
          var c = parseInt(localStorage.getItem('asgard_push_dismissed') || '0', 10);
          localStorage.setItem('asgard_push_dismissed', String(c + 1));
          AsgardUI.hideModal();
        });
        return;
      }
    }, 5000);
  }

  // ── Init ──
  function init() {
    // Install — всегда, даже без PushManager (Яндекс и др.)
    initInstallPrompt();

    if (!isSupported()) return;

    // Badge polling
    startBadgePolling();

    // Notification click handler
    initNotificationClickHandler();

    // SW may rotate the endpoint — re-subscribe silently so the server never
    // holds a dead subscription (that broke push for closed tabs).
    if (navigator.serviceWorker && navigator.serviceWorker.addEventListener) {
      navigator.serviceWorker.addEventListener('message', function (ev) {
        if (ev.data && ev.data.type === 'PUSH_RESUBSCRIBE') subscribeSilent().catch(function () {});
      });
    }

    // Already granted → refresh subscription silently on every start (heals a
    // stale/rotated endpoint without waiting for a manual re-enable).
    if (Notification.permission === 'granted') {
      subscribeSilent().catch(function () {});
      return;
    }

    // D-317: без разрешения директор не получит ни одного пуша о заявке.
    // Разрешение НЕЛЬЗЯ просить жестом — только по клику. Поэтому показываем
    // заметную плашку для согласующих ролей, а не «вежливое» всплытие раз в
    // сессию (его закрывали и забывали — в проде 0 подписок у всех директоров).
    if (isApproverRole() && !isPushDismissedStrong()) {
      showApproverBanner();
      return;
    }

    // First time: gentle prompt.
    showEnablePrompt();
  }

  /** Роль, для которой пуш о согласовании критичен. */
  function isApproverRole() {
    try {
      var u = JSON.parse(localStorage.getItem('asgard_user') || '{}');
      var r = String(u.role || '').toUpperCase();
      return /^DIRECTOR/.test(r) || r === 'BUH' || r === 'ADMIN' || r === 'OFFICE_MANAGER';
    } catch (e) { return false; }
  }

  /** «Не напоминать 7 дней» — отдельно от «Позже» (тот всего 3 раза). */
  function isPushDismissedStrong() {
    var until = parseInt(localStorage.getItem('asgard_push_snooze_until') || '0', 10);
    return until && Date.now() < until;
  }

  /**
   * D-317: ПЛАШКА «включите push» для тех, кому приходят заявки.
   * Причина: у всех трёх директоров в проде было 0 подписок, хотя VAPID
   * настроен и уведомления в CRM создаются. Мягкое всплытие они закрыли.
   * Здесь — постоянная строка внизу с понятной ценой: «иначе не узнаете о
   * новом счёте, пока не откроете CRM».
   */
  function showApproverBanner() {
    if (document.getElementById('asgard-push-cta')) return;
    var existing = document.getElementById('asgard-push-banner');
    if (existing) return;

    var host = document.createElement('div');
    host.id = 'asgard-push-cta';
    host.setAttribute('role', 'region');
    host.setAttribute('aria-label', 'Push-уведомления');
    host.style.cssText = [
      'position:fixed', 'z-index:100040', 'left:16px', 'right:16px', 'bottom:16px',
      'max-width:520px', 'margin:0 auto', 'padding:14px 16px', 'border-radius:14px',
      'background:var(--bg2,#121a2b)', 'border:1px solid var(--brd,#334155)',
      'box-shadow:0 14px 44px rgba(0,0,0,.4)', 'display:grid', 'gap:10px',
      'font-family:inherit'
    ].join(';');
    host.innerHTML = ''
      + '<div style="display:flex;gap:11px;align-items:flex-start">'
      +   '<div aria-hidden="true" style="width:30px;height:30px;border-radius:9px;flex:0 0 auto;display:flex;align-items:center;justify-content:center;background:color-mix(in srgb,var(--blue,#1E4D8C) 18%,transparent);color:var(--blue-l,#4A90D9);font-size:15px">🔔</div>'
      +   '<div style="min-width:0">'
      +     '<div style="font-size:14px;font-weight:700;color:var(--t1,#e2e8f0);line-height:1.25">Включите уведомления о заявках</div>'
      +     '<div style="font-size:12px;line-height:1.45;color:var(--t2,#94a3b8);margin-top:3px">'
      +       'Без них вы не узнаете о новом счёте на согласование, пока не откроете CRM. Напомним через 12 ч и далее раз в сутки — но только если включено.'
      +     '</div>'
      +   '</div>'
      + '</div>'
      + '<div style="display:grid;gap:8px;grid-template-columns:1fr auto">'
      +   '<button type="button" id="asgard-push-enable" style="height:38px;border:0;border-radius:10px;cursor:pointer;font-size:13px;font-weight:700;background:var(--blue,#1E4D8C);color:#fff">Включить уведомления</button>'
      +   '<button type="button" id="asgard-push-snooze" style="height:38px;padding:0 14px;border-radius:10px;cursor:pointer;font-size:12.5px;font-weight:600;background:transparent;border:1px solid var(--brd,#334155);color:var(--t2,#94a3b8)">Через 7 дней</button>'
      + '</div>';
    document.body.appendChild(host);

    var btn = host.querySelector('#asgard-push-enable');
    var snooze = host.querySelector('#asgard-push-snooze');
    if (btn) btn.addEventListener('click', async function () {
      btn.disabled = true;
      btn.textContent = 'Подключаем…';
      var res = await subscribe();
      if (res.success) {
        host.remove();
        if (window.AsgardUI && AsgardUI.toast) AsgardUI.toast('Уведомления', 'Включены — о заявках узнаете сразу', 'ok');
      } else {
        btn.disabled = false;
        btn.textContent = 'Попробовать снова';
        if (window.AsgardUI && AsgardUI.toast) {
          AsgardUI.toast('Не удалось', res.reason === 'denied'
            ? 'Разрешите уведомления в настройках сайта браузера'
            : 'Причина: ' + (res.reason || 'неизвестна'), 'err');
        }
      }
    });
    if (snooze) snooze.addEventListener('click', function () {
      localStorage.setItem('asgard_push_snooze_until', String(Date.now() + 7 * 86400000));
      host.remove();
    });
  }

  // ── Notification preferences UI (for settings page) ──
  function renderInstallSettingsBlock() {
    if (isStandalone()) {
      return '<div class="card" style="margin-top:14px"><h3>Установка приложения</h3>'
        + '<div class="help">АСГАРД уже установлен как приложение.</div></div>';
    }
    return '<div class="card" style="margin-top:14px"><h3>Установка приложения</h3>'
      + '<div class="help" style="margin-bottom:10px">Добавьте CRM на рабочий стол. Работает и без push; в Яндекс.Браузере — через меню «Установить сайт».</div>'
      + '<button type="button" class="btn" id="btnPwaInstall">Установить</button></div>';
  }

  function renderSettingsSection() {
    var supported = isSupported();
    var subscribed = isSubscribed();
    var permission = getPermissionState();
    var prefs = getPrefs();

    var TYPES = [
      { key: 'task_assigned', label: 'Новая задача' },
      { key: 'status_changed', label: 'Изменение статуса' },
      { key: 'comment', label: 'Новый комментарий' },
      { key: 'deadline', label: 'Приближение дедлайна' },
      { key: 'system', label: 'Системные уведомления' },
      { key: 'chat_message', label: 'Сообщения в чате' },
      { key: 'approval', label: 'Согласования' },
      { key: 'payment', label: 'Оплата' }
    ];

    var html = renderInstallSettingsBlock();
    html += '<div class="card" style="margin-top:14px">';
    html += '<h3>🔔 Push-уведомления</h3>';

    if (!supported) {
      html += '<div class="help">Ваш браузер не поддерживает push-уведомления.</div>';
    } else if (permission === 'denied') {
      html += '<div class="help" style="color:var(--red,#ef4444)">Push-уведомления заблокированы в настройках браузера. Разрешите их в настройках сайта.</div>';
    } else {
      html += '<div style="display:flex;align-items:center;gap:12px;margin-bottom:14px">';
      html += '<span>Статус: ' + (subscribed ? '<b style="color:var(--ok-t)">Включены</b>' : '<b style="color:var(--t3)">Выключены</b>') + '</span>';
      if (subscribed) {
        html += '<button class="btn ghost" id="btnPushOff">Отключить</button>';
      } else {
        html += '<button class="btn" id="btnPushOn">Включить уведомления</button>';
      }
      html += '</div>';

      if (subscribed) {
        html += '<div class="help" style="margin-bottom:10px">Выберите типы уведомлений:</div>';
        html += '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:8px">';
        TYPES.forEach(function(t) {
          var checked = prefs[t.key] !== false ? 'checked' : '';
          html += '<label style="display:flex;align-items:center;gap:8px;cursor:pointer">';
          html += '<input type="checkbox" ' + checked + ' data-push-type="' + t.key + '" class="push-type-cb"/>';
          html += '<span>' + t.label + '</span></label>';
        });
        html += '</div>';
      }
    }

    html += '</div>';
    return html;
  }

  function bindSettingsEvents() {
    var btnInstall = document.getElementById('btnPwaInstall');
    if (btnInstall) {
      btnInstall.addEventListener('click', function () {
        promptInstall();
      });
    }

    var btnOn = document.getElementById('btnPushOn');
    if (btnOn) {
      btnOn.addEventListener('click', async function() {
        var result = await subscribe();
        if (result.success) {
          window.AsgardUI && AsgardUI.toast('Push', 'Уведомления включены!', 'ok');
          // Перерисовать блок настроек. Прежнее `location.hash = location.hash`
          // не вызывает hashchange (значение не изменилось), поэтому
          // настройки оставались старыми до ручной перезагрузки.
          if (typeof HashChangeEvent === 'function') {
            window.dispatchEvent(new HashChangeEvent('hashchange'));
          }
        } else {
          window.AsgardUI && AsgardUI.toast('Push', 'Не удалось: ' + (result.reason || 'ошибка'), 'err');
        }
      });
    }

    var btnOff = document.getElementById('btnPushOff');
    if (btnOff) {
      btnOff.addEventListener('click', async function() {
        await unsubscribe();
        window.AsgardUI && AsgardUI.toast('Push', 'Уведомления отключены', 'ok');
        // Та же причина, что выше: самоприсваивание hash не перерисовывает.
        if (typeof HashChangeEvent === 'function') {
          window.dispatchEvent(new HashChangeEvent('hashchange'));
        }
      });
    }

    document.querySelectorAll('.push-type-cb').forEach(function(cb) {
      cb.addEventListener('change', function() {
        setTypeEnabled(cb.dataset.pushType, cb.checked);
      });
    });
  }

  return {
    isSupported: isSupported,
    isSubscribed: isSubscribed,
    getPermissionState: getPermissionState,
    subscribe: subscribe,
    subscribeSilent: subscribeSilent,
    unsubscribe: unsubscribe,
    updateBadge: updateBadge,
    startBadgePolling: startBadgePolling,
    stopBadgePolling: stopBadgePolling,
    init: init,
    showEnablePrompt: showEnablePrompt,
    showApproverBanner: showApproverBanner,
    isApproverRole: isApproverRole,
    renderSettingsSection: renderSettingsSection,
    bindSettingsEvents: bindSettingsEvents,
    isTypeEnabled: isTypeEnabled,
    setTypeEnabled: setTypeEnabled,
    showInstallBanner: showInstallBanner,
    showManualInstallBanner: showManualInstallBanner,
    promptInstall: promptInstall,
    isStandalone: isStandalone,
    isYandexBrowser: isYandexBrowser
  };
})();
