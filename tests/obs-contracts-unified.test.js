'use strict';

/**
 * tests/obs-contracts-unified.test.js
 *
 * V493: единый реестр договоров + предпросмотр письма.
 *
 * Заказчик 14.11.2026 (дословно):
 *   • «предпросмотр не изменился, окно уезжает вправо, а слева баннер»;
 *   • «шапка справа — текст наезжает под логотип»;
 *   • «нет переносов — текст растягивается по всей ширине»;
 *   • «откуда берутся договора субподряда, почему их нельзя создать,
 *      где они лежат, нужна пометка ОБС».
 *
 * Тест держит каждую из этих правок, чтобы они не откатились молча.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

test('V493/1: заглушка предпросмотра скрывается вместе с листом', () => {
  const css = read('public/assets/css/doc-hub.css');
  // Класс заглушки имеет display:flex, который перебивает браузерный [hidden].
  assert.ok(/\.dh-obs-preview__empty\[hidden\][\s\S]{0,80}display:\s*none\s*!important/.test(css),
    'есть явное правило скрытия заглушки');
  assert.ok(/\.dh-obs-preview__empty\.is-gone/.test(css),
    'есть класс-дублёр is-gone');
  // Лист не должен «жить отдельным островом»: обёртка центрируется, лист не шире панели.
  assert.ok(/\.dh-obs-prev-scaler\s*\{[\s\S]{0,400}margin:\s*0\s+auto/.test(css),
    'лист центрируется в панели');
  assert.ok(/\.dh-obs-frame\s*\{[\s\S]{0,200}max-width:\s*100%/.test(css),
    'лист не шире панели');

  const js = read('public/assets/js/obs-letter-modal.js');
  assert.ok(/classList\.add\('is-gone'\)/.test(js), 'модалка снимает заглушку классом');
  assert.ok(/function showPreviewFrame/.test(js), 'лист и обёртка показываются вместе');
});

test('V493/2: шапка Word не наезжает на логотип', () => {
  const src = read('src/services/obs-letter-docx.js');
  assert.ok(/w:ind w:left="4320"/.test(src),
    'реквизитам шапки дан левый отступ 7.6 см');
  // Правка ограничена шапкой: поиск идёт до таблицы «Исх. №».
  assert.ok(/Исх\. №/.test(src), 'граница шапки — таблица «Исх. №»');
});

test('V493/3: выравнивание по ширине, Enter = новый абзац', () => {
  const js = read('public/assets/js/obs-letter-modal.js');
  assert.ok(/raw\.split\(\/\\n\+\//.test(js),
    'каждый Enter даёт новый абзац');

  const svc = read('src/services/obs-letter.js');
  // V494: заказчик 16.11.2026 вернул выравнивание по ширине. Безопасно, потому
  // что одиночный Enter больше не остаётся внутри абзаца.
  assert.ok(/\.body p\s*\{[\s\S]{0,600}text-align:\s*justify/.test(svc),
    'HTML-письмо выравнивается по ширине');
  assert.ok(!/w:jc w:val="both"\/>[\s\S]{0,80}w:jc w:val="left"/.test(read('src/services/obs-letter-docx.js')),
    'Word не перебивает выравнивание шаблона (остаётся both)');
});

test('V493/4: договоры — единый реестр, ОБС это флаг', () => {
  const mig = read('migrations/V493__contracts_obs_flag.sql');
  for (const col of ['is_obs', 'obs_limit', 'obs_agreement_id', 'is_active']) {
    assert.ok(new RegExp(`ADD COLUMN IF NOT EXISTS ${col}`).test(mig), `колонка ${col} добавлена`);
  }
  assert.ok(/subcontract_agreements/.test(mig), 'связь с лимитом сохранена');

  const route = read('src/routes/contracts.js');
  assert.ok(/fastify\.post\('\/'/.test(route), 'договор можно создать через API');
  assert.ok(/fastify\.patch\('\/:id'/.test(route), 'договор можно изменить');
  assert.ok(/fastify\.delete\('\/:id'/.test(route), 'пустой договор можно удалить');
  assert.ok(/counterparty_inn/.test(route), 'есть фильтр по контрагенту');

  const svc = read('src/services/contract-obs-link.js');
  assert.ok(/ensureObsAgreement/.test(svc), 'лимит заводится автоматически');
  assert.ok(/syncContract/.test(svc), 'флаг ОБС синхронизируется с лимитом');
});

test('V493/5: модалка ОБС берёт договоры из реестра по контрагенту', () => {
  const route = read('src/routes/doc-registry.js');
  assert.ok(/FROM contracts ct/.test(route), 'obs-options читает реестр договоров');
  assert.ok(/ct\.is_obs = TRUE/.test(route), 'в списке только ОБС-договоры');
  assert.ok(/same_party/.test(route), 'договоры контрагента счёта идут первыми');

  const js = read('public/assets/js/obs-letter-modal.js');
  assert.ok(/dhObsSubCustomer/.test(js), 'есть выбор заказчика');
  assert.ok(/function fillSubCustomers/.test(js), 'заказчики собираются из договоров');
  assert.ok(/function openNewContract/.test(js), 'договор можно создать из модалки');
  assert.ok(/\/api\/contracts/.test(js), 'создание идёт на сервер, а не в IndexedDB');
});

test('V493/6: реестр договоров сохраняет на сервер и показывает ОБС', () => {
  const js = read('public/assets/js/contracts.js');
  assert.ok(/apiFetchJson\('\/api\/contracts'/.test(js), 'создание через POST /api/contracts');
  assert.ok(/method: 'PATCH'/.test(js), 'изменение через PATCH');
  assert.ok(/is_obs/.test(js), 'форма знает про флаг ОБС');
  assert.ok(/obs_limit/.test(js), 'форма знает про лимит ОБС');
  // Раньше ошибка сервера тонула в локальном кэше — теперь показывается.
  assert.ok(/Не удалось сохранить/.test(js), 'ошибка сохранения видна человеку');
});
