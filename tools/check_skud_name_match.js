/**
 * Проверка матчинга СКУД: опечатки ловятся, чужие люди не склеиваются.
 * Класс дефекта: «Изметьева» ≠ «Изместьева» → человека не найти (07.12.2026).
 */
const S = require('../src/services/skud-people');

let fail = 0;
const check = (n, ok, ev) => { if (ok) console.log('PASS ' + n); else { fail++; console.log('FAIL ' + n + ' :: ' + ev); } };

const STAFF = [
  { staff_id: 311, name: 'Изместьева Александра Андреевна', user_id: 4707, role: 'TO' },
  { staff_id: 260, name: 'Иванова Елена Васильевна', user_id: 1, role: 'TO' },
  { staff_id: 246, name: 'Морозов Иван', user_id: 2, role: 'TO' },
  { staff_id: 263, name: 'Климакин Дмитрий Владимирович', user_id: 3, role: 'HEAD_PM' },
  { staff_id: 256, name: 'Путков Дмитрий Вадимович', user_id: 4, role: 'PM' },
];

// 1. Главный кейс: пропущенная «с».
let r = S.matchCandidates('Изметьева Александра Андреевна', STAFF);
check('Изметьева (без «с») → найден кандидат Изместьева',
  !!r.best && r.best.staff_id === 311, JSON.stringify(r.best));
check('уверенность не 100% (это догадка, офис-менеджер проверит)',
  r.confidence > 0.7 && r.confidence < 1, 'conf=' + r.confidence);

// 2. Точное совпадение по-прежнему 1.0.
r = S.matchCandidates('Изместьева Александра Андреевна', STAFF);
check('точное ФИО → conf 1.0', r.confidence === 1, 'conf=' + r.confidence);

// 3. Инициалы с опечаткой.
r = S.matchCandidates('Изметьева А.А.', STAFF);
check('«Изметьева А.А.» → найден', !!r.best && r.best.staff_id === 311, JSON.stringify(r.best));

// 4. Совсем другая фамилия — кандидатов НЕТ (не притягиваем за уши).
r = S.matchCandidates('Известкова Мария Петровна', STAFF);
check('чужая фамилия → нет кандидатов', !r.best && r.candidates.length === 0,
  'candidates=' + r.candidates.length);

// 5. Короткие фамилии не склеиваются.
const shortStaff = [
  { staff_id: 1, name: 'Ли Анна', user_id: 1, role: 'TO' },
  { staff_id: 2, name: 'Лу Пётр', user_id: 2, role: 'TO' },
];
r = S.matchCandidates('Лу Анна', shortStaff);
check('короткие фамилии «Ли»/«Лу» не склеиваются',
  !r.best || r.best.staff_id === 2, JSON.stringify(r.best));

// 6. Другое имя при похожей фамилии — не угадываем вслепую.
r = S.matchCandidates('Изместьев Пётр Сергеевич', STAFF);
check('похожая фамилия + другое имя → низкая уверенность (<0.7)',
  !r.best || r.confidence < 0.7, 'conf=' + r.confidence + ' best=' + (r.best && r.best.name));

// 7. Двойная опечатка в длинной фамилии.
r = S.matchCandidates('Климакин Дмитрий Владимирович', STAFF);
check('длинная фамилия без опечаток — точное', r.confidence === 1, 'conf=' + r.confidence);

// 8. Пропущенная буква в длинной (11 букв) — до 2 правок разрешено.
r = S.matchCandidates('Климакн Дмитрий Владимирович', STAFF);
check('«Климакн» (пропущена «и») → найден',
  !!r.best && r.best.staff_id === 263, JSON.stringify(r.best));

// 9. Слишком далёкая фамилия не проходит порог.
r = S.matchCandidates('Клименко Дмитрий Владимирович', STAFF);
check('«Клименко» ≠ «Климакин» — не склеиваем',
  !r.best || r.best.staff_id !== 263, JSON.stringify(r.best));

// 10. Пустое ФИО не падает.
r = S.matchCandidates('', STAFF);
check('пустое ФИО → пустой результат без исключения',
  !r.best && r.candidates.length === 0, JSON.stringify(r));

console.log(fail ? 'FAILS: ' + fail : 'ALL PASS');
process.exit(fail ? 1 : 0);
