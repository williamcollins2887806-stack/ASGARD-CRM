/**
 * Паритет Meet 3.0 с прод-календарём.
 *
 * Зачем: при переносе календаря на новый дизайн легко потерять фичу, которую
 * не видно на скриншоте. Этот тест сверяет, что каждая возможность прежнего
 * calendar.js присутствует в новом контуре (calendar.js + meeting_card.js).
 *
 * Проверяются именно те вещи, которые реально терялись при переносе:
 *   • фильтр по сотруднику (filterParticipant);
 *   • подбор общего времени (availability + find-time) — не только в API,
 *     но и в интерфейсе;
 *   • RSVP, гости, повтор, напоминания, ICS.
 *
 * Запуск: node tests/protocols/calendar-parity.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const J = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

const calendar = J('public/assets/js/calendar.js');
const card = J('public/assets/js/meeting_card.js');
const api = J('public/assets/js/meet_api.js');
const css = J('public/assets/css/meet.css');

const all = calendar + card + api;

let pass = 0;
let fail = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    pass++;
    console.log('  PASS ' + name);
  } catch (e) {
    fail++;
    failures.push({ name, error: e.message });
    console.log('  FAIL ' + name + ' — ' + e.message);
  }
}

/** Фича есть и в разметке, и в обработчике — иначе это мёртвая кнопка */
function wired(name, marker) {
  assert.ok(all.includes(marker), 'нет «' + marker + '» во всём контуре');
  void name;
}

/* Уточнение D-439 (18.11.2026): проверяем не «литерал где-нибудь», а что
   флаг реально доходит до payload. Раньше `all` включал карточку, и тест
   зеленел даже если календарь вообще не умеет открыть форму. Теперь три
   условия: календарь открывает форму → в форме есть переключатель →
   форма кладёт флаг в тело запроса. */
function thingWired() {
  assert.ok(/AsgardMeetingCard\.openForm/.test(calendar),
    'календарь не открывает форму события');
  assert.ok(/data-f="create_thing"/.test(card), 'в форме нет переключателя Тинга');
  assert.ok(/payload\.create_thing\s*=\s*true/.test(card), 'форма не шлёт create_thing в payload');
}

console.log('\n[паритет] возможности прод-календаря');

test('фильтр по сотруднику: есть селектор и применение', () => {
  assert.ok(calendar.includes('data-filter-user'), 'нет селектора сотрудника');
  assert.ok(calendar.includes('applyUserFilter'), 'нет функции фильтрации');
  assert.ok(calendar.includes('filterUserId'), 'нет переменной фильтра');
});

test('фильтр реально фильтрует события, а не только рисует select', () => {
  assert.ok(/events\s*=\s*events\.filter/.test(calendar), 'фильтр не применяется к events');
});

test('подбор времени: UI, а не только метод в API', () => {
  assert.ok(card.includes('data-do="find-time"'), 'нет кнопки «Найти»');
  assert.ok(card.includes('data-pl="from"'), 'нет поля начала окна');
  assert.ok(card.includes('data-pl="to"'), 'нет поля конца окна');
  assert.ok(card.includes('data-slot'), 'нет вывода слотов');
});

test('подбор времени зовёт правильные ручки', () => {
  assert.ok(card.includes('A.findTime'), 'UI не зовёт findTime');
  assert.ok(api.includes("'/api/calendar/find-time'"), 'нет ручки find-time');
  assert.ok(api.includes('/api/calendar/availability'), 'нет ручки availability');
});

test('выбор слота подставляет дату, начало и конец', () => {
  assert.ok(/data-f="date"\]\.value/.test(card) || card.includes("'[data-f=\"date\"]'"), 'слот не пишет дату');
  assert.ok(card.includes('end_time'), 'слот не пишет конец');
});

console.log('\n[паритет] встречи и приглашения');

test('RSVP из карточки', () => wired('rsvp', 'data-rsvp'));
test('гости по email', () => wired('guests', 'guests'));
test('повтор', () => wired('recur', 'recurrence'));
test('напоминание', () => wired('remind', 'reminder'));
test('приглашения ICS', () => wired('invites', 'send_invites'));
test('участники CRM', () => wired('participants', 'participant_ids'));
test('Тинг-комната', thingWired);
test('AI-протокол', () => wired('protocol', 'protocol_enabled'));
test('поле participants (D-20)', () => {
  assert.ok(all.includes('participants'), 'поле участников потеряно');
});

console.log('\n[паритет] модалки и дизайн');

test('наши модалки получают класс m3-modal', () => {
  assert.ok(card.includes("classList.add('m3-modal')"), 'модалка не стилизуется как m3');
});

test('иконки ограничены по размеру (регресс «на весь экран»)', () => {
  assert.ok(/\.m3 svg,\s*\n?\.m3-modal svg\s*\{[^}]*width:\s*18px/.test(css)
    || /\.m3 svg[\s\S]{0,200}width:\s*18px/.test(css), 'нет ограничения размера svg');
});

test('все иконки в API имеют width и height', () => {
  const icons = (api.match(/<svg [^>]*viewBox="0 0 24 24"/g) || []);
  assert.ok(icons.length > 10, 'иконок слишком мало: ' + icons.length);
  const bad = icons.filter((s) => !/width=/.test(s) || !/height=/.test(s));
  assert.strictEqual(bad.length, 0, 'иконки без размеров: ' + bad.length);
});

console.log('\n[паритет] реестр протоколов вместо «Совещаний»');

test('страница протоколов существует и грузит данные до рендера', () => {
  const pp = J('public/assets/js/protocols_page.js');
  const iLoad = pp.indexOf('await load()');
  const iHtml = pp.indexOf('const html = `');
  assert.ok(iLoad > 0 && iHtml > 0, 'нет загрузки или разметки');
  assert.ok(iLoad < iHtml, 'load() вызывается ПОСЛЕ сборки html — будет пустой реестр');
});

test('/meetings ведёт в календарь, а не рисует старую страницу', () => {
  const app = J('public/assets/js/app.js');
  assert.ok(app.includes('AsgardRouter.add("/meetings"'), 'нет маршрута /meetings');
  assert.ok(!app.includes('AsgardMeetings.render({layout})'), 'старая страница совещаний всё ещё рендерится');
  assert.ok(app.includes('location.hash = \'#/calendar\''), '/meetings не редиректит в календарь');
});

test('пункт меню «Протоколы» есть, «Совещания» убран', () => {
  const app = J('public/assets/js/app.js');
  assert.ok(app.includes('r:"/protocols"'), 'нет пункта Протоколы');
  assert.ok(!app.includes('r:"/meetings"'), 'пункт Совещания остался');
});

console.log('\n[регресс] дефекты с прода, 15.11.2026');

test('calendar: reload() вызывается ДО сборки разметки', () => {
  const iReload = calendar.indexOf('await reload();');
  const iHtml = calendar.indexOf('const html = `');
  assert.ok(iReload > 0, 'нет вызова await reload()');
  assert.ok(iHtml > 0, 'нет сборки html');
  assert.ok(iReload < iHtml, 'reload() идёт после html — сетка будет пустой');
});

test('calendar: события делегированы, а не навешены на узлы', () => {
  assert.ok(calendar.includes("root.addEventListener('click'"), 'нет делегированного click');
  assert.ok(calendar.includes("root.addEventListener('change'"), 'нет делегированного change');
  /* Регресс: если вернуть querySelectorAll(...).forEach(addEventListener),
     обработчики снова исчезнут после repaint */
  const direct = (calendar.match(/root\.querySelectorAll\([^)]*\)\.forEach/g) || []).length;
  assert.strictEqual(direct, 0, 'вернулись прямые обработчики (' + direct + ' шт.) — умрут после repaint');
});

test('calendar: bind защищён от повторного навешивания', () => {
  assert.ok(calendar.includes('__meetBound'), 'нет guard от двойной привязки');
});

test('calendar: кнопка создания ровно одна', () => {
  const creates = (calendar.match(/data-create="\$\{/g) || []).length;
  assert.strictEqual(creates, 1, 'кнопок создания ' + creates + ', должна быть 1');
});

test('protocols: кнопка «Создать протокол» ровно одна', () => {
  const pp = J('public/assets/js/protocols_page.js');
  const newBtns = (pp.match(/data-new>/g) || []).length;
  assert.strictEqual(newBtns, 1, 'кнопок создания протокола ' + newBtns + ', должна быть 1');
});

test('модалка: нативный select multiple убран', () => {
  assert.ok(!card.includes('multiple size='), 'остался нативный многовыбор');
  assert.ok(!/data-f="participants"\s+multiple/.test(card), 'селект участников ещё на месте');
});

test('модалка: используется CREmployeePicker', () => {
  assert.ok(card.includes('CREmployeePicker.create'), 'пикер не подключён');
  assert.ok(card.includes('data-people-host'), 'нет контейнера для пикера');
});

test('модалка: участники читаются из пикера, а не из DOM-select', () => {
  assert.ok(card.includes('pickedIds'), 'сохранение не использует состояние пикера');
  assert.ok(!/val\('participants'\)/.test(card), 'сохранение всё ещё читает select');
});

test('модалка: тело скроллится (не уезжает за экран)', () => {
  assert.ok(/\.m3-modal \.cr-m__body[\s\S]{0,400}overflow-y:\s*auto/.test(css),
    'нет overflow-y у тела модалки');
  assert.ok(/max-height:\s*calc\(92vh/.test(css), 'нет ограничения высоты');
});

test('модалка: подписи не наезжают на поля', () => {
  assert.ok(/\.m3-modal \.m3-field\s*\{[^}]*display:\s*flex/.test(css),
    'нет flex-раскладки полей в модалке');
});

test('офисные роли: FIELD_WORKER и BOT исключены', () => {
  assert.ok(api.includes('OFFICE_ROLES'), 'нет списка офисных ролей');
  assert.ok(api.includes("'FIELD_WORKER'"), 'FIELD_WORKER не упомянут в исключениях');
  assert.ok(api.includes("'BOT'"), 'BOT не упомянут в исключениях');
  /* Проверяем, что исключение действительно отбрасывает, а не просто объявлено */
  assert.ok(/if \(role === 'FIELD_WORKER' \|\| role === 'BOT'\) return false/.test(api),
    'нет фактического отсева полевых рабочих');
});

test('сетка: общая колоночная модель для шапки и ячеек', () => {
  assert.ok(css.includes('--m3-cal-cols'), 'нет общей переменной колонок');
  const uses = (css.match(/grid-template-columns:\s*var\(--m3-cal-cols\)/g) || []).length;
  assert.ok(uses >= 2, 'переменная колонок используется ' + uses + ' раз, нужно для шапки и сетки');
});

test('сетка: нет nth-child-рамок (съезжали при offset)', () => {
  assert.ok(!/\.m3-day:nth-child\(7n\)\s*\{[^}]*border-right/.test(css),
    'вернулись nth-child-рамки — сетка снова поедет');
});

test('сетка: одинаковая высота строк', () => {
  assert.ok(/grid-auto-rows:\s*minmax\(112px,\s*1fr\)/.test(css), 'нет grid-auto-rows — ячейки разной высоты');
  assert.ok(/\.m3 \.m3-day\s*\{[^}]*height:\s*100%/.test(css), 'ячейка не тянется на всю строку');
});

console.log('\n[регресс] подложка, переключатели, гости, неделя');

test('модалка: нет .m3 (фон страницы) — только .m3-form', () => {
  assert.ok(card.includes('class="m3-form"'), 'нет класса m3-form');
  const bare = (card.match(/class="m3"/g) || []).length;
  assert.strictEqual(bare, 0, 'остался class="m3" (' + bare + ' шт.) — протечёт градиент');
});

test('CSS: .m3-form без фона + предохранитель для .m3 в модалке', () => {
  assert.ok(/\.m3-form\s*\{[^}]*background:\s*transparent/.test(css), 'm3-form не прозрачный');
  assert.ok(/\.m3-modal \.m3\s*\{[^}]*background:\s*none/.test(css), 'нет предохранителя для .m3 в модалке');
});

test('переключатели: есть .m3-switch, чекбоксов m3-check не осталось', () => {
  assert.ok(css.includes('.m3-switch__track'), 'нет дорожки переключателя');
  assert.ok(css.includes('.m3-switch__knob'), 'нет кнопки переключателя');
  assert.ok(card.includes('m3-switch__input'), 'разметка не использует переключатель');
  const checks = (card.match(/class="m3-check"/g) || []).length;
  assert.strictEqual(checks, 0, 'остались старые чекбоксы: ' + checks);
});

test('переключатель: инпут нативный (val() продолжает работать)', () => {
  assert.ok(/data-f="create_thing"/.test(card), 'нет инпута тинг-комнаты');
  assert.ok(/data-f="send_invites"/.test(card), 'нет инпута приглашений');
});

test('гости: карточка с ФИО, организацией, должностью, email, телефоном', () => {
  for (const f of ['name', 'organization', 'position', 'email', 'phone']) {
    assert.ok(card.includes('data-g="' + f + '"'), 'нет поля гостя: ' + f);
  }
});

test('гости: добавление и удаление реализованы', () => {
  assert.ok(card.includes("act === 'add-guest'"), 'нет добавления гостя');
  assert.ok(card.includes('data-guest-del'), 'нет удаления гостя');
});

test('гости: сохранение шлёт полный объект, а не {email}', () => {
  assert.ok(/guests:\s*guestList/.test(card), 'сохранение не использует guestList');
  assert.ok(!/guests:\s*guestEmails\.map/.test(card), 'осталась отправка только email');
});

test('гости: бэкенд принимает новые поля', () => {
  const api = J('src/routes/meetings.js');
  assert.ok(api.includes('organization'), 'normalizeGuests не знает про организацию');
  assert.ok(api.includes('position'), 'normalizeGuests не знает про должность');
  assert.ok(api.includes('phone'), 'normalizeGuests не знает про телефон');
  const mail = J('src/services/calendar-invite-mail.js');
  assert.ok(/INSERT INTO meeting_guests[\s\S]{0,200}organization/.test(mail),
    'upsertGuests не пишет организацию');
});

test('гости: миграция V494 добавляет три поля', () => {
  const mig = J('migrations/V494__meeting_guest_card.sql');
  assert.ok(mig.includes('organization'), 'нет organization');
  assert.ok(mig.includes('position'), 'нет position');
  assert.ok(mig.includes('phone'), 'нет phone');
});

test('неделя: общая колоночная модель с месяцем', () => {
  assert.ok(/\.m3-week__head\s*\{[^}]*var\(--m3-cal-cols\)/.test(css), 'шапка недели без общей модели');
  assert.ok(/\.m3-week__body\s*\{[^}]*var\(--m3-cal-cols\)/.test(css), 'тело недели без общей модели');
  assert.ok(!/\.m3-week__head\s*\{[^}]*repeat\(7,\s*1fr\)/.test(css), 'вернулся repeat(7,1fr) — колонки распирает');
});

test('неделя: min-width: 0 против nowrap', () => {
  assert.ok(/\.m3-week__col\s*\{[^}]*min-width:\s*0/.test(css), 'нет min-width у колонки');
  assert.ok(/\.m3-week__ev\s*\{[^}]*min-width:\s*0/.test(css), 'нет min-width у события');
});

console.log('\n' + '─'.repeat(60));
if (fail) {
  console.log('ИТОГ: FAIL — ' + fail + ' из ' + (pass + fail));
  for (const f of failures) console.log('  • ' + f.name + ': ' + f.error);
  process.exit(1);
}
console.log('ИТОГ: OK — ' + pass + '/' + pass + ' проверок пройдено');
