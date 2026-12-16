/**
 * Выбор канала для ИСХОДЯЩЕГО звонка. (22.11.2026)
 *
 * ЗАЧЕМ. Часть сотрудников не имеет гарнитуры: звонить из браузера им нечем.
 * Раньше выбор делался автоматически (зарегистрирован браузер — звоним оттуда),
 * и такой сотрудник оставался без связи. Теперь перед набором спрашиваем:
 *
 *   «Говорить в браузере»        — микрофон и наушники на компьютере
 *   «Сначала позвонить мне»      — Asterisk звонит сотруднику, тот берёт,
 *                                  и только потом набирается клиент
 *
 * ПО РЕШЕНИЮ ЗАКАЗЧИКА диалог показывается КАЖДЫЙ раз: выбор запоминается
 * как предустановка (подсвечена), но отключить вопрос нельзя — обстоятельства
 * меняются (гарнитура сломалась, сижу в машине).
 *
 * Запись работает в обоих случаях: в контексте outbound-crm стоит MixMonitor.
 */
(function () {
  'use strict';

  var LS_KEY = 'asgard_outbound_via';

  /** Последний выбор — только как предустановка в диалоге. */
  function lastChoice() {
    try {
      var v = localStorage.getItem(LS_KEY);
      return v === 'mobile' || v === 'webrtc' ? v : null;
    } catch (_) { return null; }
  }

  function remember(via) {
    try { localStorage.setItem(LS_KEY, via); } catch (_) {}
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  /**
   * Спросить канал. Возвращает Promise<'webrtc'|'mobile'|null>.
   * null = сотрудник передумал и закрыл диалог.
   */
  function ask(number, hint) {
    return new Promise(function (resolve) {
      var preset = lastChoice() || 'webrtc';
      var done = false;

      var back = document.createElement('div');
      back.className = 'qm-backdrop';
      back.setAttribute('data-obc', '1');
      back.innerHTML =
        '<div class="qm-shell" style="width:min(400px,100%);max-height:none" role="dialog" aria-modal="true" aria-label="Как позвонить">' +
          '<div class="qm-head">' +
            '<div class="qm-head__top">' +
              '<div style="flex:1;min-width:0">' +
                '<h2 class="qm-title">Позвонить</h2>' +
                '<div class="qm-sub">' + esc(number || '') + (hint ? ' · ' + esc(hint) : '') + '</div>' +
              '</div>' +
              '<button type="button" class="qm-close" data-obc-cancel aria-label="Отмена">×</button>' +
            '</div>' +
          '</div>' +
          '<div style="padding:6px 0">' +
            '<label class="obc-opt' + (preset === 'webrtc' ? ' is-on' : '') + '" data-obc-pick="webrtc">' +
              '<input type="radio" name="obcVia" value="webrtc"' + (preset === 'webrtc' ? ' checked' : '') + '>' +
              '<span class="obc-opt__body">' +
                '<span class="obc-opt__title">Говорить в браузере</span>' +
                '<span class="obc-opt__hint">Нужны микрофон и наушники на компьютере</span>' +
              '</span>' +
            '</label>' +
            '<label class="obc-opt' + (preset === 'mobile' ? ' is-on' : '') + '" data-obc-pick="mobile">' +
              '<input type="radio" name="obcVia" value="mobile"' + (preset === 'mobile' ? ' checked' : '') + '>' +
              '<span class="obc-opt__body">' +
                '<span class="obc-opt__title">Сначала позвонить мне</span>' +
                '<span class="obc-opt__hint">Возьму трубку — система соединит с клиентом</span>' +
              '</span>' +
            '</label>' +
          '</div>' +
          '<div class="qm-foot">' +
            '<span class="qm-foot__hint">Запись разговора включена в обоих случаях</span>' +
            '<span class="qm-foot__spacer"></span>' +
            '<button type="button" class="qm-btn qm-btn--primary" data-obc-go>Позвонить</button>' +
          '</div>' +
        '</div>';

      function finish(v) {
        if (done) return;
        done = true;
        document.removeEventListener('keydown', onKey);
        back.remove();
        if (v) remember(v);
        resolve(v);
      }

      function chosen() {
        var r = back.querySelector('input[name="obcVia"]:checked');
        return r ? r.value : preset;
      }

      function onKey(e) {
        if (e.key === 'Escape') { e.preventDefault(); finish(null); }
        else if (e.key === 'Enter') { e.preventDefault(); finish(chosen()); }
      }

      back.addEventListener('click', function (e) {
        if (e.target === back) return finish(null);
        var pick = e.target.closest && e.target.closest('[data-obc-pick]');
        if (pick) {
          var v = pick.getAttribute('data-obc-pick');
          var r = back.querySelector('input[value="' + v + '"]');
          if (r) r.checked = true;
          back.querySelectorAll('[data-obc-pick]').forEach(function (el) {
            el.classList.toggle('is-on', el.getAttribute('data-obc-pick') === v);
          });
          return;
        }
        if (e.target.closest && e.target.closest('[data-obc-go]')) {
          finish(chosen());
          return;
        }
        if (e.target.closest && e.target.closest('[data-obc-cancel]')) {
          finish(null);
        }
      });

      document.addEventListener('keydown', onKey);
      document.body.appendChild(back);
      var go = back.querySelector('[data-obc-go]');
      if (go) go.focus();
    });
  }

  window.AsgardOutboundChoice = {
    ask: ask,
    lastChoice: lastChoice,
    remember: remember,
  };
})();
