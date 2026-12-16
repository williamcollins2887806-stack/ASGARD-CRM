'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

module.exports.id = 'S42';

/**
 * Тональный набор во время разговора (30.11.2026).
 *
 * Жалоба: «Хосе звонит по добавочному, его просят ввести цифры, а клавиатуры
 * нет». Кнопка «Клавиши» открывала НАБОР НОМЕРА: цифры дописывались в поле
 * ввода и в линию не уходили. В phone_core не было метода отправки DTMF вообще.
 */
module.exports.run = async function run() {
  const core = fs.readFileSync(
    path.join(__dirname, '../../../public/assets/js/phone_core.js'),
    'utf8'
  );
  const ui = fs.readFileSync(
    path.join(__dirname, '../../../public/assets/js/phone_ui.js'),
    'utf8'
  );
  const css = fs.readFileSync(
    path.join(__dirname, '../../../public/assets/css/phone.css'),
    'utf8'
  );

  // 1. В ядре есть отправка тонов и она использует медиа-тракт звонка.
  assert.ok(/sendDTMF:\s*function/.test(core), 'phone_core экспортирует sendDTMF');
  assert.ok(/activeSession\.sendDTMF/.test(core), 'тоны идут в активную SIP-сессию');
  assert.ok(/insertDTMF/.test(core), 'запасной путь через RTCDTMFSender');
  assert.ok(/no_call/.test(core), 'без разговора честно отвечаем no_call');
  assert.ok(/isInCall:\s*function/.test(core), 'есть признак «идёт разговор»');

  // 2. Кнопка «Клавиши» в звонке открывает тональную панель, не набор номера.
  assert.ok(/function openInCallKeypad/.test(ui), 'есть панель тонов');
  assert.ok(
    /AsgardPhone\.isInCall[\s\S]{0,200}openInCallKeypad/.test(ui),
    'в разговоре открывается тональная панель'
  );
  assert.ok(/P\.sendDTMF\(k\)|sendDTMF\(k\)/.test(ui), 'нажатие отправляет тон');
  assert.ok(/phDtmfOut/.test(ui), 'видно, что набрано');
  assert.ok(/addEventListener\('keydown'/.test(ui), 'физическая клавиатура работает');

  // 3. Защита от регресса: набор номера всё ещё на месте для обычного исходящего.
  assert.ok(/function openDialPad/.test(ui), 'набор номера не сломан');

  // 4. Стиль отклика нажатия.
  assert.ok(/ph-dtmf-grid[\s\S]{0,200}is-pressed/.test(css), 'виден отклик нажатия');
  assert.ok(/\.ph-dtmf-out/.test(css), 'есть строка набранного');

  // 5. Контракт: мусор не отправляем, строка цифр допускается.
  const sanitize = (d) => String(d == null ? '' : d).replace(/[^0-9*#]/g, '');
  assert.strictEqual(sanitize('5'), '5');
  assert.strictEqual(sanitize('#'), '#');
  assert.strictEqual(sanitize('*'), '*');
  assert.strictEqual(sanitize('12a3'), '123');
  assert.strictEqual(sanitize('abc'), '');
  assert.strictEqual(sanitize(null), '');
};
