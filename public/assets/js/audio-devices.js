/**
 * Выбор аудиоустройств для телефонии. (23.11.2026)
 *
 * Жалоба: «подключил наушники, но CRM их не видит и использует микрофон
 * ноутбука». Причина — constraints без deviceId.
 *
 * ПОЧЕМУ НЕ ХВАТАЕТ ПРОСТО СПИСКА (23.11.2026, вторая итерация).
 * В Windows названия устройств — это ЗВУКОВАЯ КАРТА, а не бренд:
 * Razer через 3.5-мм разъём виден как «Наушники (Realtek(R) Audio)».
 * Плюс браузер отдаёт по 3 записи на один кодек («набор микрофонов»,
 * «по умолчанию», «оборудование»). По названию выбрать невозможно.
 *
 * Поэтому добавлено:
 *   - группировка: служебные записи браузера отдельно от физических;
 *   - «Проверить» для выхода — играет тон в выбранное устройство;
 *   - индикатор уровня микрофона — видно, слышит ли гарнитура голос.
 */
(function () {
  'use strict';

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function P() { return window.AsgardPhone || null; }

  /**
   * Уведомление (02.12.2026). Раньше проверялось `if (window.toast)` —
   * такого глобала в проекте нет (ui.js отдаёт функцию только внутри
   * `AsgardUI`), поэтому условие всегда ложно и сообщения молча терялись:
   * «Телефония не загружена» и ошибка микрофона не показывались никогда.
   */
  function notify(title, msg, kind) {
    try {
      if (window.AsgardUI && typeof window.AsgardUI.toast === 'function') {
        window.AsgardUI.toast(title, msg, kind || 'ok');
        return true;
      }
    } catch (_) {}
    return false;
  }

  function open() {
    var phone = P();
    if (!phone || typeof phone.listAudioDevices !== 'function') {
      notify('Звук', 'Телефония не загружена', 'err');
      return;
    }

    var back = document.createElement('div');
    back.className = 'qm-backdrop';
    back.innerHTML =
      '<div class="qm-shell" style="width:min(520px,100%);max-height:88vh" role="dialog" aria-modal="true">' +
        '<div class="qm-head">' +
          '<div class="qm-head__top">' +
            '<div style="flex:1;min-width:0">' +
              '<h2 class="qm-title">Звук</h2>' +
              '<div class="qm-sub">Микрофон и наушники для звонков</div>' +
            '</div>' +
            '<button type="button" class="qm-close" data-ad-close aria-label="Закрыть">×</button>' +
          '</div>' +
        '</div>' +
        '<div style="flex:1;min-height:0;overflow-y:auto;padding:14px 16px" id="adBody">' +
          '<div style="color:var(--t3);font-size:12px">Загрузка устройств…</div>' +
        '</div>' +
        '<div class="qm-foot">' +
          '<span class="qm-foot__hint" id="adHint">Выбор запоминается</span>' +
          '<span class="qm-foot__spacer"></span>' +
          '<button type="button" class="qm-btn qm-btn--primary" data-ad-close>Готово</button>' +
        '</div>' +
      '</div>';

    function close() { back.remove(); document.removeEventListener('keydown', onKey); }
    function onKey(e) { if (e.key === 'Escape') close(); }
    document.addEventListener('keydown', onKey);
    back.addEventListener('click', function (e) {
      if (e.target === back) return close();
      if (e.target.closest && e.target.closest('[data-ad-close]')) return close();
    });
    document.body.appendChild(back);

    function hint(txt) {
      var h = back.querySelector('#adHint');
      if (h) h.textContent = txt;
    }

    /** Одна строка устройства. */
    function row(d, name, selected, onPick, extraBtn) {
      var hintBits = [];
      if (d.isHeadsetMic || (d.recommended && d.isHeadsetMic)) hintBits.push('гарнитура — берите это');
      else if (d.recommended) hintBits.push('рекомендуем сейчас');
      else if (d.isComm) hintBits.push('устройство связи Windows (как Max), если джека нет');
      else if (d.isLaptopArray) hintBits.push('это микрофоны ноутбука, не гарнитура');
      else if (d.isHardware) hintBits.push('физическое устройство');
      if (d.isDefault) hintBits.push('обычный Default Device Windows');
      var warn = d.isLaptopArray || d.isDefault;
      return '<label class="ad-opt' + (selected ? ' is-on' : '') + (warn ? ' ad-opt--warn' : '') + (d.recommended ? ' ad-opt--ok' : '') + '" data-id="' + esc(d.id) + '">' +
        '<input type="radio" name="' + name + '" value="' + esc(d.id) + '"' + (selected ? ' checked' : '') + '>' +
        '<span class="ad-opt__body">' +
          '<span class="ad-opt__title">' + esc(d.label) + '</span>' +
          (hintBits.length ? '<span class="ad-opt__hint">' + esc(hintBits.join(' · ')) + '</span>' : '') +
        '</span>' +
        (extraBtn || '') +
      '</label>';
    }

    function render() {
      var body = back.querySelector('#adBody');
      phone.listAudioDevices().then(function (res) {
        if (res.error) {
          body.innerHTML = '<div style="color:#f87171;font-size:13px">' + esc(res.error) + '</div>';
          return;
        }
        var prefs = phone.audioPrefs();

        // Гарнитура (джек) → communications → железо → Array в конце.
        var sortDev = function (a, b) {
          var w = function (x) {
            if (x.recommended || x.isHeadsetMic) return 0;
            if (x.isComm) return 1;
            if (x.isHardware && !x.isLaptopArray) return 2;
            if (x.isHardware) return 3;
            if (x.isDefault) return 4;
            return 5;
          };
          return w(a) - w(b);
        };
        var ins = res.inputs.slice();
        var outs = res.outputs.slice().sort(sortDev);

        // Chrome иногда не показывает id=communications в enumerateDevices.
        var comm = ins.filter(function (d) { return d.isComm; })[0];
        if (!comm) {
          comm = {
            id: 'communications',
            label: 'Как в Max / Teams (устройство связи Windows)',
            rawLabel: 'communications',
            isComm: true,
            recommended: false,
            isSystem: true,
            isDefault: false,
            isHardware: false,
            isLaptopArray: false,
            isHeadsetMic: false,
          };
          ins.unshift(comm);
        }
        // listAudioDevices уже вызвал ensurePreferredAudioPrefs — перечитаем.
        prefs = phone.audioPrefs();
        ins.sort(sortDev);

        // Добить выбор, если prefs ещё пусты (гонка).
        var prefId = res.preferredInputId || (ins.filter(function (d) { return d.recommended; })[0] || {}).id;
        if (prefId && prefs.input !== prefId) {
          var curMeta = ins.filter(function (d) { return d.id === prefs.input; })[0];
          if (!prefs.input || (curMeta && (curMeta.isLaptopArray || curMeta.isDefault || curMeta.isComm))) {
            var jack = ins.filter(function (d) { return d.isHeadsetMic; })[0];
            var useId = (jack && jack.id) || prefId;
            prefs.input = useId;
            phone.switchInputDevice(useId);
          }
        }
        if (res.preferredOutputId && (!prefs.output || prefs.output !== res.preferredOutputId)) {
          var curOut = outs.filter(function (d) { return d.id === prefs.output; })[0];
          var outBad = !prefs.output || !curOut
            || /динамик|speaker|display audio|aq27/i.test(String(curOut.rawLabel || curOut.label || ''));
          if (outBad) {
            prefs.output = res.preferredOutputId;
            phone.switchOutputDevice(res.preferredOutputId);
          }
        }

        var inHtml = ins.length
          ? ins.map(function (d) {
            return row(d, 'adIn', d.id === prefs.input, null,
              '<button type="button" class="ad-test" data-ad-mic="' + esc(d.id) + '">Уровень</button>');
          }).join('')
          : '<div style="color:var(--t3);font-size:12px">Микрофоны не найдены</div>';

        var outHtml = outs.length
          ? outs.map(function (d) {
            return row(d, 'adOut', d.id === prefs.output, null,
              '<button type="button" class="ad-test" data-ad-test="' + esc(d.id) + '">Тон</button>');
          }).join('')
          : '<div style="color:var(--t3);font-size:12px">Браузер не даёт список выходов — переключите наушники в Windows.</div>';

        // Подсказка: при mini-jack бренд не отображается в принципе.
        //
        // ВАЖНО (23.11.2026): у заказчика Razer подключён mini-jack (3.5 мм).
        // При аналоговом подключении Windows и браузер НЕ ВИДЯТ бренд:
        // для них это кодек Realtek на материнской плате, к которому воткнут
        // джек. Поэтому в списке «Realtek», а не «Razer» — это не ошибка и
        // не потеря устройства.
        //
        // Отличие только по РАЗЪЁМУ: зелёный = «Наушники» (выход),
        // розовый = микрофон. Если гарнитура воткнута в зелёный разъём —
        // выбирать надо строку со словом «Наушники», а не «Динамики».
        var brandHint = '<div class="ad-note">' +
          '<b>Автовыбор.</b> Если воткнута гарнитура — берём «Микрофон (Realtek)» (джек), ' +
          'не «Набор микрофонов» ноутбука. Нет джека — штатный / связь Windows.<br>' +
          '1. Зелёная строка — текущая рекомендация. Кнопка <b>Уровень</b> — проверка.<br>' +
          '2. Слушать — «Наушники (Realtek)», не «Динамики». Кнопка <b>Тон</b>.<br>' +
          '3. Выбор пишется в браузер и переживает перезагрузку ПК (пока не смените вручную).' +
          '</div>';

        body.innerHTML =
          '<div class="ad-label">Микрофон</div>' +
          '<div style="margin-bottom:8px">' + inHtml + '</div>' +
          '<div id="adLevel" class="ad-level" style="display:none">' +
            '<div class="ad-level__bar"><span id="adLevelFill"></span></div>' +
            '<span id="adLevelTxt" class="ad-level__txt">—</span>' +
          '</div>' +
          '<div class="ad-label" style="margin-top:16px">Наушники (куда слушать)</div>' +
          '<div>' + outHtml + '</div>' +
          brandHint;

        // ВАЖНО (23.11.2026): НЕ вызываем render() после выбора.
        // Первая версия перерисовывала весь список, и radio сбрасывался:
        // обработчик change срабатывал на элементе, который в момент
        // асинхронного ответа уже уничтожался, а новый render() читал
        // prefs ДО того, как switchInputDevice успевал сохранить выбор.
        // Из-за этого «нажимаю — отметка сразу убирается» (жалоба заказчика).
        // Теперь обновляем только классы строк, DOM не пересоздаём.
        function markSelected(name, id) {
          body.querySelectorAll('input[name="' + name + '"]').forEach(function (inp) {
            var wrap = inp.closest('.ad-opt');
            if (wrap) wrap.classList.toggle('is-on', inp.value === id && inp.checked);
          });
        }

        body.querySelectorAll('input[name="adIn"]').forEach(function (r) {
          r.addEventListener('change', function () {
            var id = r.value;
            markSelected('adIn', id);   // подсветка сразу, не ждём ответа
            phone.switchInputDevice(id).then(function (x) {
              if (!x.ok) {
                notify('Микрофон', x.error, 'err');
                hint('Не удалось открыть микрофон: ' + (x.error || ''));
                return;
              }
              if (x.isLaptopArray) {
                hint('Выбран встроенный микрофон ноутбука («' + (x.label || '') + '»). '
                  + 'Для гарнитуры нужен джек в розовом разъёме — проверьте кнопкой Уровень.');
              } else {
                hint((x.replaced ? 'Микрофон сменён в разговоре: ' : 'Микрофон выбран: ')
                  + '«' + (x.label || id) + '»');
              }
            });
          });
        });

        body.querySelectorAll('input[name="adOut"]').forEach(function (r) {
          r.addEventListener('change', function () {
            var id = r.value;
            markSelected('adOut', id);
            phone.switchOutputDevice(id).then(function (x) {
              if (x.applied) {
                hint('Наушники переключены — нажмите «Тон», чтобы убедиться');
              } else {
                hint('Браузер не дал сменить выход. В Windows: Параметры → Звук → Вывод → Наушники');
              }
            });
          });
        });

        // «Тон» — проиграть звук в конкретное устройство.
        body.querySelectorAll('[data-ad-test]').forEach(function (b) {
          b.addEventListener('click', function (e) {
            e.preventDefault();
            e.stopPropagation();
            var id = b.getAttribute('data-ad-test');
            // Сразу отмечаем эту строку как выбранный выход.
            var radio = body.querySelector('input[name="adOut"][value="' + id.replace(/"/g, '\\"') + '"]');
            if (radio) { radio.checked = true; markSelected('adOut', id); }
            hint('Играю тон в выбранное устройство…');
            phone.switchOutputDevice(id).then(function () {
              return phone.testOutputDevice(id);
            }).then(function (x) {
              hint(x.ok
                ? 'Тон проигран. Слышно в наушниках? Если в колонках ноутбука — выбраны «Динамики».'
                : ('Ошибка: ' + x.error));
            });
          });
        });

        // «Уровень» — замер микрофона.
        body.querySelectorAll('[data-ad-mic]').forEach(function (b) {
          b.addEventListener('click', function (e) {
            e.preventDefault();
            e.stopPropagation();
            var id = b.getAttribute('data-ad-mic');
            var radio = body.querySelector('input[name="adIn"][value="' + id.replace(/"/g, '\\"') + '"]');
            if (radio) { radio.checked = true; markSelected('adIn', id); }
            var box = body.querySelector('#adLevel');
            var fill = body.querySelector('#adLevelFill');
            var txt = body.querySelector('#adLevelTxt');
            if (box) box.style.display = '';
            hint('Говорите в микрофон гарнитуры — 2 секунды…');
            phone.micLevelOnce(id).then(function (x) {
              if (!x.ok) { hint('Ошибка: ' + x.error); return; }
              if (fill) fill.style.width = Math.max(4, x.level) + '%';
              if (txt) txt.textContent = x.level + '%';
              var lab = x.label || '';
              var laptop = /набор микрофонов|microphone array/i.test(lab);
              if (x.level > 12) {
                hint(laptop
                  ? 'Слышит ноутбук (' + x.level + '%): «' + lab + '». Говорите в гарнитуру — если шкала не растёт, микрофон гарнитуры не подключён (розовый разъём).'
                  : 'Микрофон слышит: ' + x.level + '% — «' + lab + '»');
              } else {
                hint('Тишина (' + x.level + '%) — микрофон выключен или это не тот вход');
              }
            });
          });
        });

        if (ins.length <= 1 && outs.length <= 1) {
          hint('Система видит одно устройство — подключите гарнитуру');
        }
      });
    }

    render();
  }

  window.AsgardAudioDevices = { open: open };
})();
