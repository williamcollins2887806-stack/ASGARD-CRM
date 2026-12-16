'use strict';
/**
 * Собирает официальный регламент на фирменном бланке АСГАРД-СЕРВИС.
 *
 * Почему HTML→PDF, а не docx: нужна блок-схема, таблицы и точная вёрстка
 * бланка (шапка с эмблемой, колонтитул, нумерация). Puppeteer отдаёт
 * пиксель-в-пиксель то, что видно в браузере.
 */
const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer');

const ROOT = path.resolve(__dirname, '..');
const LOGO = path.join(ROOT, 'public/assets/img/asgard_logo.png');
const OUT_DIR = 'C:\\Users\\Nikita-ASGARD\\Desktop';
const OUT_PDF = path.join(OUT_DIR, 'Регламент анализа тендера — АСГАРД-СЕРВИС.pdf');
const OUT_HTML = path.join(ROOT, 'tmp', 'regulation-official.html');

const b64 = (p) => fs.readFileSync(p).toString('base64');
// Готовый значок: логотип на белом круге с золотым кантом. Собирается
// отдельным шагом (tmp/logo-badge.png), потому что прозрачный PNG с
// тёмными штрихами на тёмно-зелёной плашке не читается.
const LOGO_BADGE = path.join(ROOT, 'tmp/logo-badge.png');
const logo = b64(fs.existsSync(LOGO_BADGE) ? LOGO_BADGE : LOGO);

const COMPANY = {
  nameShort: 'ООО «Асгард-Сервис»',
  nameFull: 'Общество с ограниченной ответственностью «Асгард-Сервис»',
  inn: '7736244785',
  kpp: '770101001',
  ogrn: '1157746388128',
  addr: '105082, г. Москва, ул. Большая Почтовая, д. 55/59, стр. 1, пом. 37',
  phone: '+7 (499) 322-30-62',
  email: 'info@asgard-service.com',
  site: 'https://asgard-service.com',
  director: 'Кудряшов О.С.',
  directorFull: 'Кудряшов Олег Сергеевич',
  position: 'Генеральный директор'
};

const today = new Date();
const dateRu = String(today.getDate()).padStart(2, '0') + '.'
  + String(today.getMonth() + 1).padStart(2, '0') + '.' + today.getFullYear();
const docNo = 'АС-РП-' + today.getFullYear() + '-01';

const html = `<!doctype html>
<html lang="ru"><head><meta charset="utf-8"/>
<title>Регламент разбора тендера на этапе анализа</title>
<style>
  @page {
    size: A4;
    margin: 0;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; }
  /* Последний лист PDF не должен быть пустым: контейнер не тянем на всю
     высоту, иначе принтер добавляет страницу под него. */
  body {
    font-family: 'Times New Roman', Times, serif;
    font-size: 11.5pt;
    color: #14181d;
    line-height: 1.5;
    background: #fff;
  }
  .page {
    width: 210mm;
    /* min-height убран: с ним контейнер растягивался и PDF добавлял пустой
       лист в конце (проверено на реальном PDF: 7 страниц при 6 содержимых). */
    padding: 0;
    position: relative;
  }

  /* ── Шапка бланка: тёмно-зелёная плашка с золотой эмблемой ────────── */
  .masthead {
    background: linear-gradient(135deg, #06261c 0%, #0b3d2e 55%, #10503c 100%);
    color: #f2efe6;
    padding: 9mm 16mm 8mm;
    display: flex;
    align-items: center;
    gap: 8mm;
    border-bottom: 1.6mm solid #b08d3f;
    position: relative;
  }
  .masthead::after {
    content: '';
    position: absolute;
    left: 0; right: 0; bottom: -1.6mm;
    height: 0.4mm;
    background: #d9bd75;
  }
  .masthead .logo {
    flex: 0 0 auto;
    width: 26mm;
    height: 26mm;
    filter: drop-shadow(0 1.6mm 4mm rgba(0,0,0,0.32));
  }
  .masthead .logo img {
    width: 100%;
    height: 100%;
    object-fit: contain;
    display: block;
  }
  .masthead .who { flex: 1; min-width: 0; }
  .masthead .name {
    font-size: 19pt;
    font-weight: 700;
    letter-spacing: 0.06em;
    line-height: 1.1;
    color: #fff;
  }
  .masthead .tagline {
    font-size: 9.5pt;
    letter-spacing: 0.16em;
    text-transform: uppercase;
    color: #d9bd75;
    margin-top: 1.6mm;
  }
  .masthead .requisites {
    font-size: 8.4pt;
    line-height: 1.45;
    color: #cfe0d6;
    margin-top: 2.6mm;
  }
  .masthead .requisites b { color: #f2efe6; font-weight: 600; }

  /* ── Титул документа ──────────────────────────────────────────────── */
  .dochead {
    padding: 9mm 20mm 0;
    text-align: center;
  }
  .dochead .kicker {
    font-size: 8.6pt;
    letter-spacing: 0.22em;
    text-transform: uppercase;
    color: #6b7684;
  }
  .dochead h1 {
    font-size: 20pt;
    line-height: 1.16;
    margin: 3mm 0 2mm;
    color: #06261c;
    letter-spacing: 0.01em;
    font-weight: 700;
  }
  .dochead .sub {
    font-size: 11pt;
    color: #44505c;
    font-style: italic;
  }
  .docmeta {
    margin: 6mm 20mm 0;
    display: flex;
    justify-content: space-between;
    gap: 6mm;
    font-size: 9.4pt;
    color: #44505c;
    padding: 3mm 0;
    border-top: 0.3mm solid #d8d2c4;
    border-bottom: 0.3mm solid #d8d2c4;
  }
  .docmeta div { white-space: nowrap; }
  .docmeta b { color: #0b3d2e; }

  /* ── Тело ─────────────────────────────────────────────────────────── */
  .content { padding: 7mm 20mm 22mm; }
  h2 {
    font-size: 13pt;
    color: #0b3d2e;
    margin: 7mm 0 3mm;
    padding-bottom: 1.6mm;
    border-bottom: 0.4mm solid #b08d3f;
    letter-spacing: 0.02em;
    page-break-after: avoid;
  }
  h3 {
    font-size: 11.6pt;
    color: #14181d;
    margin: 5mm 0 2mm;
    page-break-after: avoid;
  }
  p { margin: 0 0 2.8mm; text-align: justify; }
  ul, ol { margin: 0 0 3mm 6mm; padding-left: 4mm; }
  li { margin-bottom: 1.6mm; }
  strong { color: #06261c; }

  /* ── Схема ────────────────────────────────────────────────────────── */
  .flow {
    margin: 4mm 0 5mm;
    padding: 4mm 5mm;
    background: #faf8f3;
    border: 0.35mm solid #e2dccc;
    border-radius: 2mm;
    /* Схема обязана быть целиком на одной странице: разрезанная по
       середине стрелки теряет смысл. */
    page-break-inside: avoid;
    break-inside: avoid;
  }
  .flow-title {
    font-size: 8.2pt;
    letter-spacing: 0.18em;
    text-transform: uppercase;
    color: #8a7a4e;
    margin-bottom: 3mm;
    text-align: center;
  }
  .step {
    border: 0.35mm solid #cdd6cf;
    border-left: 1.2mm solid #0b3d2e;
    background: #fff;
    padding: 2.2mm 3.4mm;
    border-radius: 1.5mm;
    margin: 0 auto;
    max-width: 138mm;
  }
  .step .n {
    display: inline-block;
    min-width: 5mm;
    height: 5mm;
    line-height: 5mm;
    text-align: center;
    border-radius: 50%;
    background: #0b3d2e;
    color: #fff;
    font-size: 8pt;
    font-weight: 700;
    margin-right: 1.8mm;
  }
  .step .t { font-weight: 700; font-size: 9.8pt; color: #06261c; }
  .step .d { font-size: 8.8pt; color: #52606d; margin-top: 0.8mm; margin-left: 6.8mm; }
  .step.accent { border-left-color: #b08d3f; background: #fffdf7; }
  .arrow {
    text-align: center;
    color: #b08d3f;
    font-size: 9pt;
    line-height: 1;
    margin: 1mm 0;
  }
  .branch {
    display: flex;
    gap: 3.4mm;
    justify-content: center;
    margin: 0 auto;
    max-width: 138mm;
  }
  .branch > div { flex: 1; }
  .branch-label {
    text-align: center;
    font-size: 8pt;
    color: #8a7a4e;
    margin-bottom: 1mm;
    letter-spacing: 0.08em;
    text-transform: uppercase;
  }

  /* ── Таблицы ──────────────────────────────────────────────────────── */
  table {
    width: 100%;
    border-collapse: collapse;
    margin: 3mm 0 4mm;
    font-size: 10pt;
    /* Строка не должна разрываться между страницами: половина строки
       «Тонны вместо м³» без последствия читается как ошибка вёрстки. */
    page-break-inside: auto;
    break-inside: auto;
  }
  thead { display: table-header-group; }
  tr {
    page-break-inside: avoid;
    break-inside: avoid;
  }
  th {
    background: #0b3d2e;
    color: #fff;
    text-align: left;
    padding: 2.2mm 2.6mm;
    font-weight: 600;
    font-size: 9.4pt;
    letter-spacing: 0.02em;
  }
  td {
    border-bottom: 0.25mm solid #ddd8cb;
    padding: 2.2mm 2.6mm;
    vertical-align: top;
  }
  tr:nth-child(even) td { background: #fbfaf6; }
  td.num { text-align: right; white-space: nowrap; }

  /* ── Врезки ───────────────────────────────────────────────────────── */
  .note {
    border-left: 1.2mm solid #b08d3f;
    background: #fdfaf2;
    padding: 3mm 4mm;
    margin: 3.5mm 0;
    font-size: 10.2pt;
    page-break-inside: avoid;
  }
  .note .h {
    font-weight: 700;
    color: #0b3d2e;
    display: block;
    margin-bottom: 1.2mm;
  }
  .warn {
    border-left: 1.2mm solid #a33a2a;
    background: #fdf4f2;
    padding: 3mm 4mm;
    margin: 3.5mm 0;
    font-size: 10.2pt;
    page-break-inside: avoid;
  }
  .warn .h { font-weight: 700; color: #8c2f22; display: block; margin-bottom: 1.2mm; }

  .checklist { list-style: none; margin-left: 0; padding-left: 0; }
  .checklist li { padding-left: 7mm; position: relative; margin-bottom: 1.8mm; }
  .checklist li::before {
    content: '';
    position: absolute;
    left: 0; top: 1.1mm;
    width: 3.6mm; height: 3.6mm;
    border: 0.35mm solid #0b3d2e;
    border-radius: 0.6mm;
  }

  /* ── Подпись ──────────────────────────────────────────────────────── */
  .sign {
    margin-top: 10mm;
    padding-top: 5mm;
    border-top: 0.3mm solid #d8d2c4;
    page-break-inside: avoid;
    break-inside: avoid;
  }
  .sign-title {
    font-size: 10pt;
    font-weight: 700;
    color: #0b3d2e;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    margin-bottom: 4mm;
  }
  .sign-row { display: flex; justify-content: space-between; gap: 10mm; align-items: flex-end; }
  .sign-row .pos { font-size: 10.4pt; color: #44505c; }
  .sign-row .line {
    border-bottom: 0.3mm solid #14181d;
    width: 52mm;
    height: 7mm;
  }
  .sign-row .name { font-size: 10pt; color: #14181d; white-space: nowrap; }
  .sign-note { font-size: 8.8pt; color: #7b8794; margin-top: 3mm; }
  .sign-sub {
    margin-top: 8mm;
    font-size: 11pt;
    page-break-after: avoid;
  }
  table.ack { margin-top: 2mm; }
  table.ack td { height: 9mm; }

  /* ── Колонтитул ───────────────────────────────────────────────────── */
  /* Раньше был `position: absolute; bottom: 10mm` внутри .page без
     min-height — он выходил за пределы контента и добавлял пустой лист
     в PDF. Теперь колонтитул идёт обычным потоком в конце документа. */
  .footline {
    margin: 0 20mm 10mm;
    border-top: 0.3mm solid #d8d2c4;
    padding-top: 2.4mm;
    display: flex;
    justify-content: space-between;
    font-size: 8.2pt;
    color: #8b95a1;
  }
  .footline b { color: #0b3d2e; }
  .pagebreak { page-break-before: always; }
</style></head>
<body>
<div class="page">

  <div class="masthead">
    <div class="logo"><img src="data:image/png;base64,${logo}" alt="АСГАРД"/></div>
    <div class="who">
      <div class="name">АСГАРД-СЕРВИС</div>
      <div class="tagline">Промышленная очистка · Монтаж · Сервис</div>
      <div class="requisites">
        ${COMPANY.nameFull}<br>
        ИНН <b>${COMPANY.inn}</b> · КПП <b>${COMPANY.kpp}</b> · ОГРН <b>${COMPANY.ogrn}</b><br>
        ${COMPANY.addr} · ${COMPANY.phone} · ${COMPANY.email}
      </div>
    </div>
  </div>

  <div class="dochead">
    <div class="kicker">Внутренний регламент</div>
    <h1>Разбор тендера<br>на этапе анализа</h1>
    <div class="sub">Порядок работы расчётчика в карточке «Отчёт РП»</div>
  </div>

  <div class="docmeta">
    <div>Документ <b>${docNo}</b></div>
    <div>Введён <b>${dateRu}</b></div>
    <div>Редакция <b>1.0</b></div>
  </div>

  <div class="content">

    <h2>1. Назначение</h2>
    <p>Регламент описывает один этап — <strong>анализ</strong>. На нём расчётчик
    читает документы тендера и заполняет карточку так, чтобы по ней можно было
    считать деньги. Просчёт — отдельный этап, здесь он не рассматривается.</p>

    <div class="note">
      <span class="h">Главное правило</span>
      Если данных нет — это вопрос заказчику, а не цифра. Молча додумать нельзя:
      по этой карточке считают деньги.
    </div>

    <h2 class="pagebreak">2. Порядок работы</h2>
    <p>Схема обязательна к соблюдению: шаги идут по порядку, пропуск шага 2
    делает всё остальное бессмысленным.</p>

    <div class="flow">
      <div class="flow-title">Порядок разбора тендера</div>

      <div class="step">
        <span class="n">1</span><span class="t">Открыть карточку</span>
        <div class="d">Дежурная очередь → свой тендер → «Отчёт»</div>
      </div>
      <div class="arrow">▼</div>

      <div class="step">
        <span class="n">2</span><span class="t">Прочитать документы — все, не только ТЗ</span>
        <div class="d">В комплекте 20–80 файлов. Нужные цифры часто лежат не там, где ждёшь.</div>
      </div>
      <div class="arrow">▼</div>

      <div class="step accent">
        <span class="n">3</span><span class="t">Проверить: всё ли нашлось?</span>
      </div>
      <div class="arrow">▼</div>

      <div class="branch">
        <div>
          <div class="branch-label">да</div>
          <div class="step">
            <span class="n">4</span><span class="t">Заполнить объёмы</span>
            <div class="d">Вид работ, способ, объём, единица, загрязнение, даты</div>
          </div>
        </div>
        <div>
          <div class="branch-label">нет</div>
          <div class="step">
            <span class="n">4а</span><span class="t">Догрузить документ<br>или записать вопрос</span>
            <div class="d">«Тендер» → «Догрузить документы». Файла нет — вопрос заказчику</div>
          </div>
        </div>
      </div>
      <div class="arrow">▼</div>

      <div class="step">
        <span class="n">5</span><span class="t">Часы — одним из трёх способов</span>
        <div class="d">По норме · люди × дни · вручную. Нет нормы — впиши часы и отметь в рисках</div>
      </div>
      <div class="arrow">▼</div>

      <div class="step">
        <span class="n">6</span><span class="t">Сроки и заезды</span>
        <div class="d">Дата начала, рабочих дней, заездов, смен в сутки. Карточка проверит: успеваем?</div>
      </div>
      <div class="arrow">▼</div>

      <div class="step">
        <span class="n">7</span><span class="t">Бригада</span>
        <div class="d">Состав и часы: сумма строк должна сойтись с итогом</div>
      </div>
      <div class="arrow">▼</div>

      <div class="step">
        <span class="n">8</span><span class="t">Материалы и оборудование</span>
        <div class="d">Заказчика — цена 0. Покупку — с ценой, иначе в себестоимость уйдёт ноль</div>
      </div>
      <div class="arrow">▼</div>

      <div class="step">
        <span class="n">9</span><span class="t">Вывод и вопросы заказчику</span>
        <div class="d">Суть, объём, риски, рекомендация + вопросы</div>
      </div>
      <div class="arrow">▼</div>

      <div class="step accent">
        <span class="n">10</span><span class="t">Самопроверка → закрыть анализ</span>
      </div>
    </div>

    <h2>3. Где искать данные</h2>
    <p>Главная ошибка — читать только ТЗ. Ищите по этому порядку.</p>

    <table>
      <thead><tr><th style="width:26%">Что ищем</th><th>Где искать</th></tr></thead>
      <tbody>
        <tr><td><strong>Объёмы работ</strong></td><td>ВД — ведомость дефектов (файл часто начинается с «ВД»), ВОР, «Список позиций», «Содержание услуг», смета, рабочие чертежи</td></tr>
        <tr><td><strong>Сроки</strong></td><td>ТЗ, проект договора, Приложение 1 «Состав и сроки», календарный график, приглашение на отбор</td></tr>
        <tr><td><strong>Кто даёт МТР</strong></td><td>ТЗ, проект договора: «материалы Подрядчика» / «материалы Заказчика»</td></tr>
        <tr><td><strong>Допуски, лицензии</strong></td><td>ТЗ, требования ОТиТБ, приложения 6.x</td></tr>
      </tbody>
    </table>

    <h3>Объёмы «не там, где написано» — три случая</h3>
    <table>
      <thead><tr><th style="width:34%">Случай</th><th>Что делать</th></tr></thead>
      <tbody>
        <tr><td>Ведомость в отдельном файле</td><td>Открыть полный список документов в «Тендере»: имя часто начинается с «ВД»</td></tr>
        <tr><td>Сводная ведомость пустая — её заполняет участник</td><td>Собрать объёмы по дефектовкам и чертежам. В рисках прямо написать, что сводной ведомости нет и цифры собраны по дефектовкам</td></tr>
        <tr><td>Файла нет в комплекте</td><td>Загрузить самому («Догрузить документы») или записать вопрос заказчику. Строку с придуманным числом не оставлять</td></tr>
      </tbody>
    </table>

    <div class="warn">
      <span class="h">Проверено на практике</span>
      На тендере № 2187 анализ утверждал, что ведомости дефектов нет. Ведомость
      лежала в комплекте — файл «ВД промывка растворопроводов…». Перед выводом
      «документа нет» проверьте весь комплект, а не только ТЗ.
    </div>

    <h2 class="pagebreak">4. Объёмы работ</h2>
    <p>По одной строке на работу. Кнопка «+ Добавить строку».</p>

    <table>
      <thead><tr><th style="width:26%">Поле</th><th>Что вписать</th></tr></thead>
      <tbody>
        <tr><td><strong>Что делаем</strong></td><td>Название работы из ведомости, своими словами</td></tr>
        <tr><td><strong>Вид работ</strong></td><td>Из справочника, например «Трубные пучки ТО»</td></tr>
        <tr><td><strong>Как выполняем</strong></td><td>Способ: ГДО, химциркуляция, демонтаж</td></tr>
        <tr><td><strong>Сколько · единица</strong></td><td>Ровно как в ведомости: т, м³, м², шт, компл.</td></tr>
        <tr><td><strong>Загрязнение</strong></td><td>Лёгкое, среднее, тяжёлое — влияет на норму</td></tr>
        <tr><td><strong>Когда</strong></td><td>Две даты: начало и конец. График строится по ним</td></tr>
      </tbody>
    </table>

    <div class="note">
      <span class="h">Единица решает</span>
      Норма подбирается по единице. «Шт» вместо «т» даст неверные часы. Для трубных
      пучков «шт» означает трубки, а не аппараты — норма другая.
    </div>

    <h2>5. Часы</h2>
    <p>Три способа, выбираются в строке:</p>
    <table>
      <thead><tr><th style="width:24%">Способ</th><th>Когда применять</th></tr></thead>
      <tbody>
        <tr><td><strong>По норме</strong></td><td>Выбрали вид работ и способ — часы пришли из справочника. Под цифрой видно источник</td></tr>
        <tr><td><strong>Люди × дни</strong></td><td>Нормы нет, но понятно, сколько человек и на сколько дней: чел × дн × 9,25 ч</td></tr>
        <tr><td><strong>Часы вручную</strong></td><td>Своё число. Оно главнее нормы</td></tr>
      </tbody>
    </table>

    <div class="note">
      <span class="h">Что входит в трудоёмкость</span>
      Только исполнители: слесарь, сварщик, монтажник, изолировщик, химик.
      Мастер, ИТР и наблюдающий идут в срок и ФОТ, но не в трудоёмкость.
    </div>

    <div class="warn">
      <span class="h">Если норма не подошла</span>
      Карточка напишет причину: «укажите длину трубки», «нет подходящей нормы».
      Не оставляйте пусто: дозаполните или поставьте свои часы и отметьте в
      рисках, что это оценка.
    </div>

    <h2>6. Сроки и заезды</h2>
    <ul>
      <li><strong>Дата начала</strong> — из ТЗ или договора.</li>
      <li><strong>Рабочих дней</strong> — сколько дней работаем.</li>
      <li><strong>Заездов</strong> — сколько раз бригада едет. От этого зависят дорога и мобилизация.</li>
      <li><strong>Смен в сутки, часов в смене</strong> — как работает объект.</li>
    </ul>

    <div class="note">
      <span class="h">Окно по документу — не срок работ</span>
      Карточка показывает «окно по документу» — календарный период из ТЗ, например
      05.04–30.04, 26 дней. Это граница заказчика. Объём может закрываться за
      неделю внутри месячного окна. Карточка считает срок от объёма и состава
      бригады и показывает оба числа отдельно.
    </div>

    <p>Ниже появится вердикт: «сходятся» или «не успеваем, нужно N человек». Если
    не успеваем — добавляйте людей, правьте срок или пишите в риски, что срок
    нереален.</p>

    <h3>Срок длинный: 2 года, 5 лет</h3>
    <p>Так бывает на рамочных договорах. Правила:</p>
    <ul>
      <li><strong>Заезды — по этапам, а не один на всё.</strong> Этап года — отдельный
      заезд со своими датами, иначе полоса растянется на весь период.</li>
      <li><strong>Масштаб оси — «квартал».</strong> На сроке больше года месячная ось
      даёт десятки колонок.</li>
      <li><strong>Полоса годов</strong> над осью делит график по годам.</li>
      <li><strong>В рисках отметить</strong>, что объём на годы — рамка, а не твёрдый
      заказ: фактический пойдёт по заявкам.</li>
    </ul>

    <h2>7. Бригада</h2>
    <p>Бригада подбирается сама из часов. Проверить три вещи:</p>
    <ul>
      <li>состав по ролям — слесарь, мастер, ИТР;</li>
      <li>сколько человек и на какой срок;</li>
      <li>сходятся ли часы по строкам с итогом.</li>
    </ul>
    <p>Состав правится руками: если знаете объект лучше — ваши числа главнее
    подобранных.</p>

    <h2>8. Материалы и оборудование</h2>
    <p>Кнопка «+ позиция». Для каждой позиции: название, количество, единица,
    источник, цена.</p>
    <table>
      <thead><tr><th style="width:30%">Источник</th><th>Цена</th></tr></thead>
      <tbody>
        <tr><td><strong>Заказчик</strong></td><td>0 — он даёт сам</td></tr>
        <tr><td><strong>Закупка</strong></td><td>Обязательна, иначе в себестоимость уйдёт ноль</td></tr>
        <tr><td><strong>Собственное</strong></td><td>По учётной стоимости</td></tr>
        <tr><td><strong>Аренда</strong></td><td>По ставке аренды</td></tr>
      </tbody>
    </table>
    <p>Оборудование не заводится дважды: комплект покупается один раз.</p>

    <h2>9. Вывод и вопросы заказчику</h2>
    <p>Четыре поля:</p>
    <ul>
      <li><strong>Суть для ТО</strong> — что за работа, в двух-трёх предложениях;</li>
      <li><strong>Объём коротко</strong> — откуда взяты цифры;</li>
      <li><strong>Риски</strong> — что может пойти не так и что не подтверждено;</li>
      <li><strong>Рекомендация</strong> — участвовать или нет и почему.</li>
    </ul>
    <p>Отдельно — <strong>вопросы заказчику</strong>. Пишите всё, без чего карточка не
    будет честной:</p>
    <ul>
      <li>срок выполнения по договору, если в ТЗ его нет;</li>
      <li>кто даёт материалы;</li>
      <li>полигон и тариф на утилизацию;</li>
      <li>критерии приёмки: визуальный контроль, испытания, контроль швов;</li>
      <li>нужны ли допуски и референсы;</li>
      <li>график остановок оборудования, если работы идут в окна ремонтов.</li>
    </ul>

    <h2>10. Самопроверка перед закрытием</h2>
    <ul class="checklist">
      <li>у каждой позиции есть объём и единица;</li>
      <li>у каждой позиции есть часы — норма или оценка;</li>
      <li>где оценка — это написано в рисках;</li>
      <li>единицы совпадают с ведомостью;</li>
      <li>сроки заполнены, вердикт не «не успеваем» без объяснения;</li>
      <li>бригада заполнена, сумма строк сходится с итогом;</li>
      <li>материалы заполнены, у закупок есть цена;</li>
      <li>вопросы заказчику записаны;</li>
      <li>тексты заполнены, а не оставлены пустыми.</li>
    </ul>
    <p>Анализ закрывается только когда все пункты отмечены.</p>

    <h2>11. Типичные ошибки</h2>
    <table>
      <thead><tr><th style="width:32%">Ошибка</th><th>Последствие</th></tr></thead>
      <tbody>
        <tr><td>Тонны вместо м³</td><td>Разные нормы, разница в цене кратная</td></tr>
        <tr><td>«Шт» вместо «аппарат»</td><td>Норма на трубки применена к аппарату</td></tr>
        <tr><td>Оценка без пометки</td><td>Через месяц никто не вспомнит, откуда цифра</td></tr>
        <tr><td>Объём из воздуха</td><td>Цена не имеет отношения к факту</td></tr>
        <tr><td>Забытые материалы</td><td>Себестоимость занижена: химия, абразив, леса</td></tr>
        <tr><td>Даты из нормативных актов</td><td>Сроком работ становится дата закона или постановления</td></tr>
        <tr><td>Календарное окно вместо срока</td><td>Бригада «работает» весь месяц вместо недели</td></tr>
      </tbody>
    </table>

    <div class="sign">
      <div class="sign-title">Утверждаю</div>
      <div class="sign-row">
        <div class="pos">${COMPANY.position}</div>
        <div class="line"></div>
        <div class="name">${COMPANY.director}</div>
      </div>
      <div class="sign-note">
        Регламент обязателен для расчётчиков и дежурных РП. Отклонения
        согласуются с руководителем отдела.
      </div>
    </div>

    <h3 class="sign-sub">Лист ознакомления</h3>
    <table class="ack">
      <thead><tr><th style="width:9%">№</th><th style="width:40%">Фамилия, имя, отчество</th><th style="width:26%">Должность</th><th>Дата · подпись</th></tr></thead>
      <tbody>
        <tr><td>1</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td></tr>
        <tr><td>2</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td></tr>
        <tr><td>3</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td></tr>
        <tr><td>4</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td></tr>
        <tr><td>5</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td></tr>
      </tbody>
    </table>

  </div>

  <div class="footline">
    <div><b>${COMPANY.nameShort}</b> · Регламент разбора тендера · ${docNo}</div>
    <div>${COMPANY.site}</div>
  </div>

</div>
</body></html>`;

fs.mkdirSync(path.dirname(OUT_HTML), { recursive: true });
fs.writeFileSync(OUT_HTML, html, 'utf8');

(async () => {
  const b = await puppeteer.launch({
    headless: 'new',
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    args: ['--no-sandbox', '--allow-file-access-from-files'],
    protocolTimeout: 180000
  });
  const p = await b.newPage();
  await p.goto('file:///' + OUT_HTML.replace(/\\/g, '/'), { waitUntil: 'networkidle0', timeout: 60000 });
  await p.pdf({
    path: OUT_PDF,
    format: 'A4',
    printBackground: true,
    margin: { top: 0, right: 0, bottom: 0, left: 0 }
  });
  await b.close();
  const st = fs.statSync(OUT_PDF);
  console.log('PDF: ' + OUT_PDF + ' (' + Math.round(st.size / 1024) + ' КБ)');
  console.log('HTML: ' + OUT_HTML);
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
