/**
 * ГЛОБАЛЬНЫЕ ФУНКЦИИ ДЛЯ ГЕНЕРАЦИИ ОПЦИЙ ПЕРИОДОВ
 */
window.generatePeriodOptions = function(selectedValue) {
  const months = ["Янв","Фев","Мар","Апр","Май","Июн","Июл","Авг","Сен","Окт","Ноя","Дек"];
  const options = ['<option value="">Все периоды</option>'];
  const now = new Date();
  for (let i = 0; i < 24; i++) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const value = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
    const label = months[d.getMonth()] + ' ' + d.getFullYear();
    const selected = (value === selectedValue) ? ' selected' : '';
    options.push('<option value="' + value + '"' + selected + '>' + label + '</option>');
  }
  return options.join('');
};

window.generateYearOptions = function(selectedValue) {
  const options = ['<option value="">Все годы</option>'];
  const currentYear = new Date().getFullYear();
  for (let year = currentYear; year >= currentYear - 5; year--) {
    const selected = (String(year) === String(selectedValue)) ? ' selected' : '';
    options.push('<option value="' + year + '"' + selected + '>' + year + '</option>');
  }
  return options.join('');
};

const generatePeriodOptions = window.generatePeriodOptions;
const generateYearOptions = window.generateYearOptions;
console.log('[ASGARD] Global period functions loaded');

(function syncAsgardBannerH() {
  function apply() {
    var b = document.getElementById('asgard-v2-banner');
    var vis = b && !b.hidden && !b.classList.contains('is-dismissed');
    if (vis) {
      try {
        vis = window.getComputedStyle(b).display !== 'none';
      } catch (e) {}
    }
    document.documentElement.style.setProperty('--banner-h', vis ? (b.offsetHeight + 'px') : '0px');
  }
  function bind() {
    apply();
    var b = document.getElementById('asgard-v2-banner');
    if (!b || typeof ResizeObserver === 'undefined') return;
    if (b._bannerRO) return;
    b._bannerRO = new ResizeObserver(apply);
    b._bannerRO.observe(b);
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bind);
  } else {
    bind();
  }
  window.addEventListener('resize', apply);
})();


(function(){
  const { $, $$, esc, toast, showModal } = AsgardUI;
  const MOBILE_V2_ENABLED = window.ASGARD_FLAGS?.MOBILE_V2_ENABLED !== false;
  try{ if(window.AsgardTheme) AsgardTheme.init(); }catch(e){}

  // Глобальная функция для мобильной совместимости кнопок
  //
  // 30.11.2026 (жалоба директора: «на телефоне кнопки не работают, нажимаю —
  // ничего не происходит или происходит через раз»).
  //
  // ЧТО БЫЛО НЕ ТАК. Функция вешала touchend с `preventDefault()` +
  // `stopPropagation()` и вызывала обработчик, а следом click отсекался флагом
  // `touchHandled`. На практике порядок событий браузера не гарантирован:
  // на iOS/Android click иногда приходит ДО touchend, иногда не приходит вовсе.
  // Итог — обработчик то срабатывал дважды, то не срабатывал ни разу.
  // Хуже: `stopPropagation` на touchend ломал делегирование — клики по
  // вложенным элементам (иконкам внутри кнопки) не доходили до контейнера.
  //
  // КАК ТЕПЕРЬ. Никаких preventDefault/stopPropagation. Один слушатель click
  // (он же срабатывает от касания на всех современных мобильных браузерах),
  // плюс точечная страховка: если браузер за 700 мс так и не прислал click —
  // вызываем обработчик по touchend. Двойного срабатывания нет: после клика
  // ставим метку времени и touchend её видит.
  function addMobileClick(el, handler) {
    if (!el) return;
    if (el.__mobileClickBound) return;   // второй раз не вешаем
    el.__mobileClickBound = true;

    let lastRun = 0;
    const run = (e) => {
      const now = Date.now();
      if (now - lastRun < 350) return;   // защита от дребезга, не от касания
      lastRun = now;
      try { handler(e); } catch (err) { console.warn('[addMobileClick]', err); }
    };

    el.addEventListener('click', run);

    // Страховка для случаев, когда click не приходит (старые WebView,
    // перетаскивание пальца). Флаг гасится, как только click отработал.
    el.addEventListener('touchend', (e) => {
      if (Date.now() - lastRun < 350) return;  // click уже сработал
      // Не мешаем скроллу/жестам: только короткое касание без движения.
      const t = e.changedTouches && e.changedTouches[0];
      if (!t) return;
      const moved = Math.abs(t.clientX - (el.__touchStartX || t.clientX))
        + Math.abs(t.clientY - (el.__touchStartY || t.clientY));
      if (moved > 18) return;                  // палец ехал — это скролл
      run(e);
    }, { passive: true });

    el.addEventListener('touchstart', (e) => {
      const t = e.touches && e.touches[0];
      if (!t) return;
      el.__touchStartX = t.clientX;
      el.__touchStartY = t.clientY;
    }, { passive: true });

    // Ensure button is clickable (fix potential CSS issues)
    el.style.touchAction = 'manipulation';
    el.style.cursor = 'pointer';
    if (!el.style.pointerEvents) el.style.pointerEvents = 'auto';
  }

  // Make it globally available
  window.addMobileClick = addMobileClick;

  // Определяем базовый путь к assets (для работы из подпапок типа /tools/)
  const ASSETS_BASE = (function(){
    const scripts = document.querySelectorAll('script[src*="app.js"]');
    for(const s of scripts){
      const src = s.getAttribute('src') || '';
      // Ищем путь к app.js и извлекаем базу
      const match = src.match(/^(.*?)assets\/js\/app\.js/);
      if(match) return match[1] + 'assets/';
    }
    return 'assets/';
  })();

  // 30 цитат в стиле викингов для загрузочного экрана
  const LOADING_QUOTES = [
    "Драккар готовится к походу... Асгард ждёт своих воинов.",
    "Один видит всё. И твои дела — тоже.",
    "Тор куёт молнии, а мы — контракты.",
    "Путь к Вальгалле лежит через порядок в делах.",
    "Руны складываются... Летопись загружается.",
    "Мудрый ярл сначала считает, потом бьёт.",
    "Фрейя благословляет тех, кто ведёт учёт честно.",
    "Великие саги начинаются с первого клика.",
    "Рагнарёк подождёт — сначала сдай отчёт.",
    "Асгард-Сервис: где каждый тендер — это поход.",
    "Локи хитёр, но наш калькулятор хитрее.",
    "Валькирии уносят героев. CRM — уносит хаос.",
    "Слава тому, кто закрывает работы вовремя!",
    "Мёд победы сладок. Особенно после согласования.",
    "Хеймдалль стережёт Биврёст. Мы стережём дедлайны.",
    "Не буди спящего дракона. Буди спящий просчёт.",
    "Скандинавский порядок в каждой цифре.",
    "Слово Ярла — закон. Но дашборд — доказательство.",
    "Дружина сильна учётом, а не криком.",
    "Ветер наполняет паруса. Данные наполняют отчёты.",
    "Берсерк в бою, педант в расчётах.",
    "Фенрир грызёт цепи. Мы грызём сроки.",
    "Иггдрасиль крепок корнями. Бизнес — цифрами.",
    "Сегодня — CRM. Завтра — Вальгалла продаж!",
    "Готовим руны... Загружаем мудрость предков.",
    "Тысяча походов начинается с одного входа.",
    "Лёд и пламя. Расходы и доходы.",
    "Боги Асгарда смотрят на твои KPI.",
    "Где викинг — там победа. Где CRM — там порядок.",
    "Сага продолжается... Добро пожаловать, воин!"
  ];

  window.ASGARD_LOADING_QUOTES = LOADING_QUOTES;

  /* Wave 4: Hide inline splash screen */
  function hideSplashScreen() {
    var splash = document.getElementById('asgard-splash');
    if (!splash) return;
    splash.style.opacity = '0';
    setTimeout(function() {
      if (splash.parentNode) splash.parentNode.removeChild(splash);
    }, 400);
  }
  window.hideSplashScreen = hideSplashScreen;

  const MOTTOS={
    "/home":"Сталь и порядок. Пусть каждый день приносит добычу.",
    "/feed":"Всё в одном месте: ввёл слово — видно, чья заявка и на кого перевести.",
    "/tenders":"Видим цель. Берём след. Ведём до победы.",
    "/pm-calcs":"Сроки видны. Силы рассчитаны. Риск под контролем.",
    "/approvals":"Слово Ярла — закон. Счёт должен быть чист.",
    "/pm-works":"Клятва дана — доведи дело до конца.",
    "/readiness":"Готов к походу — половина победы.",
    "/readiness-board":"Видеть всё поле — значит управлять боем.",
    "/all-works":"Дело идёт по плану — пока цифры честны.",
    "/all-estimates":"Счёт точен. Решение крепко. Ошибки не проходят.",
    "/kpi-works":"Кто ведёт путь — тот отвечает за след.",
    "/kpi-money":"Казна любит порядок. Долг не терпит тени.",
    "/personnel":"В дружине сила. В учёте — порядок. В деле — честь.",
    "/employee":"Сильна дружина, где помнят имена и дела.",
    "/workers-schedule":"Кто где стоит — тот и держит фронт.",
    "/settings":"Настрой верно — и путь станет прямым.",
    "/customers":"Храни имена и печати — и договор будет крепок.",
    "/customer":"Храни имена и печати — и договор будет крепок.",
    "/hr-requests":"Дружина сильна, когда строем управляют руны.",
    "/proc-requests":"Запас крепок, когда список точен.",
    "/login":"Вход в зал. У каждого своя доля ответственности.",
    "/register":"Пусть имя будет честным, а роль — ясной.",
    "/cash":"Деньги любят счёт. Каждый рубль — на виду.",
    "/cash-admin":"Контроль — залог доверия. Считай и подтверждай.",
    "/tasks":"Дело назначено — доведи до конца.",
    "/tasks-admin":"Ярл видит все задачи. Порядок в дружине.",
    "/personal-kanban":"Свои подэтапы — путь к ясности.",
    "/director-inbox":"Все врата заявок здесь.",
    "/director-analytics":"Тендеры · заявки · работы — один контур."
  };

  const DIRECTOR_ROLES = ["DIRECTOR_COMM","DIRECTOR_GEN","DIRECTOR_DEV"]; // legacy DIRECTOR removed in Stage 25
  const HEAD_ROLES = ["HEAD_TO","HEAD_PM"]; // M15: Руководители отделов
  const OFFICE_ROLES = ["TO","PM","HR","HR_MANAGER","BUH","OFFICE_MANAGER","WAREHOUSE","CHIEF_ENGINEER",...HEAD_ROLES,...DIRECTOR_ROLES,"ADMIN"];
  const ALL_ROLES = [...OFFICE_ROLES,"PROC"];
  // Журнал «Звонки ИИ» содержит суммы счетов, поставщиков и записи разговоров —
  // только роли с доступом к финансовым данным (в синхроне с JOURNAL_ROLES на бэке).
  const AI_CALLS_ROLES = ["ADMIN",...DIRECTOR_ROLES,"BUH","PROC","OFFICE_MANAGER","PM","HEAD_PM"];

  // D-196: склад — доступ строго по матрице бэкенда (WMS_READ в src/routes/warehouse-ops.js
  // и warehouse-map.js). OFFICE_MANAGER в неё НЕ входит: раньше пункт меню и роут пускали его
  // (roles:ALL_ROLES), а API отдавал 403 — мёртвая страница. Держим в синхроне с бэком.
  const WH_READ_ROLES = ["ADMIN","WAREHOUSE","CHIEF_ENGINEER",...DIRECTOR_ROLES,"PM","HEAD_PM","PROC","BUH"];


  window.__ASG_SHARED_TABLE_CSS__ = `
<style>
  table.asg{width:100%; border-collapse:separate; border-spacing:0 6px;}
  table.asg th{font-size:11px; color:var(--text-secondary); font-weight:700; text-align:left; padding:0 10px; font-family:var(--font-sans)}
  table.asg td{padding:10px; background:var(--bg-card); border:none; vertical-align:top; font-family:var(--font-sans); font-size:13px}
  table.asg tr td:first-child{border-top-left-radius:8px;border-bottom-left-radius:8px;}
  table.asg tr td:last-child{border-top-right-radius:8px;border-bottom-right-radius:8px;}
  table.asg tr:hover td{background:var(--bg-elevated)}
  .tools{display:flex; gap:10px; flex-wrap:wrap; align-items:end}
  .tools .field{min-width:220px}
  .kpi{display:grid; grid-template-columns:repeat(auto-fit,minmax(140px,1fr)); gap:12px}
  .kpi .k{background:var(--bg-card); border:none; border-radius:8px; padding:14px}
  .kpi .k .t{font-size:11px; color:var(--text-secondary); font-weight:700; font-family:var(--font-sans)}
  .kpi .k .v{font-size:22px; font-weight:800; margin-top:6px; color:var(--gold); font-family:var(--font-sans)}
  .kpi .k .s{font-size:12px; color:var(--text-secondary); margin-top:6px}
  .chart{background:var(--bg-card); border:none; border-radius:8px; padding:16px}
  .chart h3{font-size:14px; font-weight:700; color:var(--text-primary); margin:0 0 12px 0; font-family:var(--font-sans)}
  .barrow{display:grid; grid-template-columns: minmax(100px,200px) 1fr minmax(80px,auto); gap:12px; align-items:center; margin:6px 0; font-size:13px}
  .barrow > div:first-child{overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--text-secondary)}
  .barrow > div:last-child{text-align:right; white-space:nowrap; color:var(--text-primary)}
  .bar{height:14px; border-radius:999px; background:var(--bg3); overflow:hidden}
  .bar > div{height:100%}
</style>
`;

  // ═══════════════════════════════════════════════════════════════════════════
  // NAVIGATION GROUPS — Business Viking 2026 Design System
  // 9 групп навигации с иконками и раскрывающимися секциями
  // ═══════════════════════════════════════════════════════════════════════════
  const NAV_GROUPS = [
    { id: "home",     label: "Главная",       icon: "<svg width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='2'><path d='m3 9 9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z'/></svg>", defaultExpanded: true },
    { id: "tenders",  label: "Тендеры",       icon: "<svg width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='2'><path d='M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2'/><rect width='8' height='4' x='8' y='2' rx='1' ry='1'/></svg>", defaultExpanded: false },
    { id: "works",    label: "Работы",        icon: "<svg width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='2'><path d='M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z'/></svg>", defaultExpanded: false },
    { id: "finance",  label: "Финансы",       icon: "<svg width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='2'><line x1='12' x2='12' y1='2' y2='22'/><path d='M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6'/></svg>", defaultExpanded: false },
    { id: "resources",label: "Ресурсы",       icon: "<svg width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='2'><path d='m7.5 4.27 9 5.15'/><path d='M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z'/><path d='m3.3 7 8.7 5 8.7-5'/><path d='M12 22V12'/></svg>", defaultExpanded: false },
    { id: "personnel",label: "Персонал",      icon: "<svg width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='2'><path d='M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2'/><circle cx='9' cy='7' r='4'/><path d='M22 21v-2a4 4 0 0 0-3-3.87'/><path d='M16 3.13a4 4 0 0 1 0 7.75'/></svg>", defaultExpanded: true },
    { id: "comm",     label: "Коммуникации",  icon: "<svg width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='2'><path d='m3 21 1.9-5.7a8.5 8.5 0 1 1 3.8 3.8z'/></svg>", defaultExpanded: false },
    { id: "analytics",label: "Аналитика",     icon: "<svg width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='2'><line x1='18' x2='18' y1='20' y2='10'/><line x1='12' x2='12' y1='20' y2='4'/><line x1='6' x2='6' y1='20' y2='14'/></svg>", defaultExpanded: false },
    { id: "system",   label: "Система",       icon: "<svg width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='2'><circle cx='12' cy='12' r='3'/><path d='M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z'/></svg>", defaultExpanded: false }
  ];

  // M1: Добавлено поле p (permission key) и g (group id) для модульных ролей
  const NAV=[
    // ── ГЛАВНАЯ ──
    {r:"/home",l:"Зал Ярла",d:"Порталы и сводка",roles:ALL_ROLES,i:"home",p:"home",g:"home"},
    // D-586: «Все заявки и тендеры» — общая лента для всех ролей (диспетчер,
    // офис, РП, ТО, склад). Видна всем без исключений, живёт первой после Зала.
    {r:"/feed",l:"Все заявки и тендеры",d:"Поиск по заявкам, тендерам и задачам",roles:ALL_ROLES,i:"requests",p:"feed",g:"home"},
    {r:"/dashboard",l:"Дашборд руководителя",d:"Тендеры · заявки · работы · команда",roles:["ADMIN",...DIRECTOR_ROLES],i:"dashboard",p:"dashboard",g:"home"},
    {r:"/my-dashboard",l:"Мой дашборд",d:"Настраиваемые виджеты",roles:["ADMIN","PM","TO","HR","OFFICE_MANAGER","BUH",...DIRECTOR_ROLES,...HEAD_ROLES],i:"dashboard",p:"my_dashboard",g:"home"},
    {r:"/big-screen",l:"Большой Экран",d:"Авто-ротация KPI для монитора",roles:["ADMIN",...DIRECTOR_ROLES,...HEAD_ROLES],i:"dashboard",p:"big_screen",g:"home"},
    {r:"/command-map",l:"Командный экран",d:"Живой офис: люди, объекты, вахта, рейсы",roles:["ADMIN",...DIRECTOR_ROLES,...HEAD_ROLES],i:"dashboard",p:"command_map",g:"home"},
    {r:"/calendar",l:"Календарь встреч",d:"Встречи, участники, протоколы",roles:ALL_ROLES,i:"schedule",p:"calendar",g:"home"},
    {r:"/birthdays",l:"Дни рождения",d:"Офисный календарь ДР",roles:ALL_ROLES,i:"birthdays",p:"birthdays",g:"home"},
    {r:"/tasks",l:"Мои задачи",d:"Задачи и Todo-список",roles:ALL_ROLES,i:"approvals",p:"tasks",g:"home"},
    {r:"/help",l:"Помощь коллеги",d:"Любой → любому, с чатом",roles:ALL_ROLES,i:"approvals",p:"tasks",g:"comm"},

    // ── ТЕНДЕРЫ ──
    // 21.06.2026: убрал DIRECTOR_ROLES из меню /pre-tenders — путаница с /director-inbox.
    // У директоров вход в заявки только через «Распределение заявок по РП» (/director-inbox);
    // ТО и HEAD_TO работают на /pre-tenders с reject-формами, документами и статусами обработки.
    // 27.06.2026: пункт «Заявки (ТО)» сведён в /director-inbox (см. ниже).
    {r:"/tenders",l:"Сага Тендеров",d:"Реестр + воронка",roles:["ADMIN","TO","HEAD_TO",...DIRECTOR_ROLES],i:"tenders",p:"tenders",g:"tenders"},
    {r:"/customers",l:"Карта Контрагентов",d:"Справочник организаций",roles:["ADMIN","TO","HEAD_TO","PM","HEAD_PM","OFFICE_MANAGER",...DIRECTOR_ROLES],i:"customers",p:"customers",g:"tenders"},

    // ── РАБОТЫ ──
    {r:"/pm-calcs",l:"Просчёты (inbox)",d:"Входящие от ТО",roles:["ADMIN","PM","HEAD_PM",...DIRECTOR_ROLES],i:"pmcalcs",p:"pm_calcs",g:"works",navHide:true},
    {r:"/pm-calculations",l:"Просчёты РП",d:"Анализ, просчёты и архив отчётов",roles:["ADMIN","PM","HEAD_PM","TO","HEAD_TO",...DIRECTOR_ROLES],i:"pmcalcs",p:"pm_duty",g:"tenders"},
    {r:"/to-calcs",l:"Мои просчёты (ТО)",d:"Тендеры, которые я считаю сам",roles:["ADMIN","TO","HEAD_TO"],i:"pmcalcs",p:"to_calcs",g:"tenders",navHide:true},
    {r:"/head-to-approvals",l:"Согласование (ТО)",d:"Просчёты ТО на согласование",roles:["ADMIN","HEAD_TO"],i:"approvals",p:"head_to_approvals",g:"tenders",navHide:true},
    {r:"/calculator",l:"Калькулятор ᚱ",d:"Расчёт стоимости работ",roles:["ADMIN","PM","TO","HEAD_PM","HEAD_TO",...DIRECTOR_ROLES],i:"calculator",p:"calculator",g:"works"},
    {r:"/approvals",l:"Согласование",d:"Решения Ярла",roles:["ADMIN","HEAD_PM",...DIRECTOR_ROLES],i:"approvals",p:"approvals",g:"works",navHide:true},
    {r:"/bonus-approval",l:"Согласование премий",d:"Премии рабочим",roles:["ADMIN","PM","HEAD_PM",...DIRECTOR_ROLES],i:"approvals",p:"bonus_approval",g:"works"},
    {r:"/pm-works",l:"Мои работы (РП)",d:"Проекты РП",roles:["ADMIN","PM","HEAD_PM","HEAD_TO",...DIRECTOR_ROLES],i:"pmworks",p:"pm_works",g:"works"},
    {r:"/readiness",l:"Готовность проектов",d:"Готовность к старту по этапам",roles:["ADMIN","PM","HEAD_PM",...DIRECTOR_ROLES],i:"pmworks",p:"pm_works",g:"works"},
    {r:"/all-works",l:"Свод Контрактов",d:"Все работы",roles:["ADMIN","HEAD_PM","HEAD_TO",...DIRECTOR_ROLES],i:"allworks",p:"all_works",g:"works"},
    {r:"/all-estimates",l:"Свод Расчётов",d:"Все просчёты",roles:["ADMIN","BUH","HEAD_PM",...DIRECTOR_ROLES],i:"allestimates",p:"all_estimates",g:"works",navHide:true},
    {r:"/gantt-calcs",l:"Гантт: Просчёты",d:"Пересечения по срокам",roles:["ADMIN","PM","HEAD_PM",...DIRECTOR_ROLES],i:"ganttcalcs",p:"gantt",g:"works"},
    {r:"/gantt-works",l:"Гантт: Работы",d:"План и факты",roles:["ADMIN","PM","HEAD_PM",...DIRECTOR_ROLES],i:"ganttworks",p:"gantt",g:"works"},
    {r:"/tasks-admin",l:"Управление задачами",d:"Контроль задач",roles:["ADMIN"],i:"approvals",p:"tasks_admin",g:"works"},
    {r:"/kanban",l:"Канбан-доска",d:"Визуальное управление задачами",roles:ALL_ROLES,i:"approvals",p:"kanban",g:"works"},
    // Старый «Мой канбан» (substages) убран из NAV — функцию покрывает v3.
    // Маршрут /personal-kanban ниже редиректит на /personal-kanban-v3 для обратной совместимости.
    {r:"/personal-kanban-v3",l:"Мой канбан",d:"8 колонок: Новые → Просчёт → Согласование → КП → Победа → В работе",roles:["PM","HEAD_PM","TO","HEAD_TO","ADMIN",...DIRECTOR_ROLES],i:"approvals",p:"personal_kanban",g:"works"},
    // Вернул в NAV: v3-канбан не имеет UI «Назначить РП», эта функция нужна директору для маршрутизации заявок.
    // 21.06.2026: переименован «Корзина заявок» → «Распределение заявок по РП» — теперь явно
    // отличается от ТО-страницы /pre-tenders.
    {r:"/director-inbox",l:"Маркетплейс заявок",d:"Свободные заявки + распределение РП",roles:["ADMIN","DIRECTOR_GEN","DIRECTOR_COMM","DIRECTOR_DEV","HEAD_PM","PM"],i:"alerts",p:"director_inbox",g:"tenders"},
    {r:"/director-tender-approvals",l:"Согласование тендеров",d:"Просчёты РП от 10 млн без НДС",roles:["ADMIN","DIRECTOR_GEN","DIRECTOR_COMM","DIRECTOR_DEV"],i:"approvals",p:"director_tender_approvals",g:"tenders"},

    // ── ФИНАНСЫ ──
    {r:"/finances",l:"Финансы",d:"Аналитика и реестр",roles:["ADMIN","BUH",...DIRECTOR_ROLES],i:"finances",p:"finances",g:"finance"},
    {r:"/billing",l:"Счета и акты",d:"Выставление, PDF, оплата",roles:["ADMIN","PM","HEAD_PM","BUH","TO","HEAD_TO",...DIRECTOR_ROLES],i:"finances",p:"invoices",g:"finance"},
    {r:"/invoices",l:"Счета и оплаты",d:"Выставление и отслеживание",roles:["ADMIN","PM","HEAD_PM","BUH","TO","HEAD_TO",...DIRECTOR_ROLES],i:"finances",p:"invoices",g:"finance",navHide:true},
    {r:"/acts",l:"Акты",d:"Акты выполненных работ",roles:["ADMIN","PM","HEAD_PM","BUH","TO","HEAD_TO",...DIRECTOR_ROLES],i:"buh",p:"acts",g:"finance",navHide:true},
    {r:"/buh-registry",l:"Реестр расходов",d:"Бухгалтерский реестр",roles:["ADMIN","BUH",...DIRECTOR_ROLES],i:"finances",p:"buh_registry",g:"finance"},
    {r:"/doc-hub",l:"Реестр документов",d:"Счета, СФ, УПД · хаб",roles:["ADMIN","BUH","PM","HEAD_PM","TO","HEAD_TO","PROC","WAREHOUSE","OFFICE_MANAGER",...DIRECTOR_ROLES],i:"finances",p:"doc_hub",g:"finance"},
    {r:"/office-expenses",l:"Офисные расходы",d:"Реестр компании · согласование",roles:["ADMIN","OFFICE_MANAGER",...DIRECTOR_ROLES],i:"office",p:"office_expenses",g:"finance"},
    {r:"/cash",l:"Касса",d:"Запросить · списать · отчитаться · выписка",roles:[...ALL_ROLES,"FIELD_WORKER"],i:"finances",p:"cash",g:"finance"},
    {r:"/cash-admin",l:"Касса (управление)",d:"Очередь · выдача · выписка сейфа и подотчётов",roles:["ADMIN","BUH",...DIRECTOR_ROLES],i:"finances",p:"cash_admin",g:"finance"},
    {r:"/approval-payment",l:"Очередь оплаты",d:"Оплата согласованных заявок",roles:["ADMIN","BUH",...DIRECTOR_ROLES],i:"finances",p:"approval_payment",g:"finance"},
    {r:"/my-timesheet",l:"Табель моей дружины",d:"Смены, ставки ₽, суточные · закрытие месяца",roles:["PM","HEAD_PM"],i:"calendar",p:"my_timesheet",g:"personnel"},
    {r:"/payouts",l:"Выплаты",d:"Ведомость выплат и расчётные листы",roles:["ADMIN","BUH",...DIRECTOR_ROLES],perm:"payouts",i:"finances",p:"payouts",g:"finance"},
    {r:"/self-employed",l:"Самозанятые",d:"Реестр СЗ и договора",roles:["ADMIN","BUH",...DIRECTOR_ROLES],i:"finances",p:"payroll",g:"finance"},
    {r:"/one-time-pay",l:"Разовые оплаты",d:"Такси, топливо, разовые",roles:["ADMIN","PM","HEAD_PM","BUH",...DIRECTOR_ROLES],i:"finances",p:"payroll",g:"finance"},
    {r:"/reports/payroll",l:"Отчёты по выплатам",d:"Сводный табель, ФОТ, суточные, Excel",roles:["ADMIN","BUH",...DIRECTOR_ROLES],i:"finances",p:"reports-payroll",g:"finance"},

    // ── РЕСУРСЫ ──
    {r:"/tkp",l:"ТКП",d:"Коммерческие предложения",roles:["ADMIN","PM","HEAD_PM","TO","HEAD_TO",...DIRECTOR_ROLES],i:"tenders",p:"tkp",g:"resources"},
    {r:"/pass-requests",l:"Заявки на пропуск",d:"Оформление пропусков",roles:["ADMIN","PM","HEAD_PM","TO","HEAD_TO","HR","HR_MANAGER",...DIRECTOR_ROLES],i:"approvals",p:"pass_requests",g:"resources"},
    {r:"/procurement",l:"Закупки",d:"Реестр заявок (закупщик)",
 roles:["ADMIN","PROC","BUH","DIRECTOR_GEN","DIRECTOR_COMM","DIRECTOR_DEV"],
 i:"approvals",p:"procurement",g:"resources"},
    {r:"/my-procurement",l:"Мои заявки",d:"Заявки на закупку и счета на оплату — подача и статусы",
 roles:["PM","HEAD_PM","WAREHOUSE","ADMIN","PROC","TO","HEAD_TO","BUH","OFFICE_MANAGER",...DIRECTOR_ROLES],
 i:"approvals",p:"procurement",g:"resources"},
    {r:"/suppliers-catalog",l:"Поставщики и цены",d:"Справочник поставщиков, каталог товаров, база цен",
 roles:["ADMIN","PROC","PM","HEAD_PM","BUH","DIRECTOR_GEN","DIRECTOR_COMM","DIRECTOR_DEV"],
 i:"approvals",p:"procurement",g:"resources"},
{r:"/assembly",l:"Сбор на складе",d:"Ведомости сборки и мобилизации → Склад",
 roles:["ADMIN","PM","HEAD_PM","WAREHOUSE","DIRECTOR_GEN","DIRECTOR_COMM","DIRECTOR_DEV"],
 i:"backup",p:"warehouse",g:"resources"},
    {r:"/warehouse-v2",l:"Склад",d:"Каталог, наличие, оборудование, ячейки, сборка, готовность",roles:WH_READ_ROLES,i:"backup",p:"warehouse",g:"resources"},
    {r:"/my-equipment",l:"Моё оборудование",d:"Выданное мне",roles:["PM","HEAD_PM","CHIEF_ENGINEER",...DIRECTOR_ROLES,"ADMIN"],i:"pmworks",p:"my_equipment",g:"resources"},
    {r:"/correspondence",l:"Корреспонденция",d:"Входящие и исходящие",roles:["ADMIN","OFFICE_MANAGER","DIRECTOR_COMM","DIRECTOR_GEN","DIRECTOR_DEV","PM","HEAD_PM","TO","HEAD_TO"],i:"correspondence",p:"correspondence",g:"resources"},
    /* 25.11.2026: TO/HEAD_TO — рук ТО ведёт реестр.
       09.12.2026: PM/HEAD_PM — РП: просмотр, создание, правка. */
    {r:"/contracts",l:"Реестр договоров",d:"Договоры: реквизиты, счета, письма, акты, скан",roles:["ADMIN","OFFICE_MANAGER","BUH","TO","HEAD_TO","PM","HEAD_PM",...DIRECTOR_ROLES],i:"proxies",p:"contracts",g:"resources"},
    {r:"/seals",l:"Реестр печатей",d:"Учёт и передача",roles:["ADMIN","OFFICE_MANAGER",...DIRECTOR_ROLES],i:"proxies",p:"seals",g:"resources"},
    {r:"/proxies",l:"Доверенности",d:"Реестр и бланки",roles:["ADMIN","OFFICE_MANAGER",...DIRECTOR_ROLES],i:"proxies",p:"proxies",g:"resources"},
    // Общая папка офиса: \\192.168.22.10\WorkFolder через FUSE-мост asgard-share.
    // Доступ всем авторизованным (решение владельца), запись — ADMIN/OFFICE_MANAGER.
    {r:"/shared-drive",l:"Общая папка",d:"Файлы офиса: тендеры, проекты, документы",roles:ALL_ROLES,i:"backup",p:"shared_drive",g:"resources"},
    {r:"/print",l:"Печать",d:"Файл с компьютера на офисный принтер",roles:ALL_ROLES,i:"backup",p:"shared_drive",g:"resources"},

    // ── ПЕРСОНАЛ ──
    {r:"/personnel",l:"Дружина",d:"Сотрудники",roles:["ADMIN","HR","HR_MANAGER","PM","HEAD_PM","TO","HEAD_TO","OFFICE_MANAGER",...DIRECTOR_ROLES],i:"workers",p:"personnel",g:"personnel"},
    {r:"/mlsp-passes",l:"МЛСП · пропуска",d:"Генератор бланков, реестр SLA, сводка рейсов",roles:["ADMIN","HR","HR_MANAGER","OFFICE_MANAGER","PM","HEAD_PM","TO","HEAD_TO",...DIRECTOR_ROLES],i:"travel",p:"mlsp_passes",g:"personnel"},
    {r:"/hr-requests",l:"Заявки персонала",d:"HR-заявки",roles:["ADMIN","HR","HR_MANAGER",...DIRECTOR_ROLES],i:"workers",p:"hr_requests",g:"personnel"},
    {r:"/collections",l:"Подборки дружины",d:"Именные списки сотрудников",roles:["ADMIN","HR","HR_MANAGER",...DIRECTOR_ROLES],i:"workers",p:"personnel",g:"personnel"},
    {r:"/permits",l:"Разрешения и допуски",d:"Сроки действия, матрица",roles:["ADMIN","HR","HR_MANAGER","TO","HEAD_TO","PM","CHIEF_ENGINEER",...DIRECTOR_ROLES],i:"workers",p:"permits",g:"personnel"},
    {r:"/nd-permits",l:"Электронные наряды",d:"Формы 924н/528, риски, конструктор",roles:["ADMIN","PM","HEAD_PM","TO","HEAD_TO","CHIEF_ENGINEER",...DIRECTOR_ROLES],i:"workers",p:"permits",g:"personnel"},
    {r:"/permit-applications",l:"Заявки на оформление",d:"Реестры разрешений подрядчикам",roles:["ADMIN","HR","HR_MANAGER","TO","HEAD_TO",...DIRECTOR_ROLES],i:"workers",p:"permit_applications",g:"personnel"},
    {r:"/training",l:"Обучение",d:"Заявки на обучение",roles:ALL_ROLES,i:"school",p:"training_applications",g:"personnel"},
    {r:"/office-academy",l:"Академия Асгарда",d:"Корпоративное обучение — уроки и квизы",roles:ALL_ROLES,i:"school",p:"office_academy",g:"personnel"},
    {r:"/office-schedule",l:"График: Офис",d:"Статусы по дням",roles:ALL_ROLES,i:"schedule",p:"office_schedule",g:"personnel"},
    {r:"/workers-schedule",l:"График: Рабочие",d:"Бронь и доступность",roles:["ADMIN","HR","HR_MANAGER",...DIRECTOR_ROLES],i:"workers",p:"workers_schedule",g:"personnel"},
    {r:"/hr-rating",l:"Рейтинг Дружины",d:"Оценки и средний балл",roles:["ADMIN","HR","HR_MANAGER",...DIRECTOR_ROLES],i:"rating",p:"hr_rating",g:"personnel"},
    {r:"/travel",l:"Логистика дружины",d:"Жильё, билеты, направления, обучение",roles:["ADMIN","OFFICE_MANAGER","HR","HR_MANAGER","PM",...DIRECTOR_ROLES],i:"travel",p:"travel",g:"personnel"},
    {r:"/timesheet",l:"Табель",d:"Общий табель дружины: все рабочие за месяц, ФОТ, Excel",roles:["ADMIN","BUH","HR","HR_MANAGER","PROC",...DIRECTOR_ROLES],perm:"timesheet_global",i:"calendar",p:"timesheet",g:"personnel"},
    {r:"/timesheet-warehouse",l:"Табель учёта работы на складе",d:"Отметки склада · закрытие месяца",roles:["ADMIN","WAREHOUSE",...DIRECTOR_ROLES],i:"calendar",p:"timesheet_warehouse",g:"personnel"},
    {r:"/timesheet-medical",l:"Табель учёта МО/обучения/иной транспорт",d:"Медосмотры, обучение, корабль, вертолёт",roles:["ADMIN","TO","HEAD_TO",...DIRECTOR_ROLES],i:"calendar",p:"timesheet_medical",g:"personnel"},
    {r:"/timesheet-travel",l:"Табель учёта дороги",d:"Отметки дороги · закрытие месяца",roles:["ADMIN","OFFICE_MANAGER","HEAD_TO",...DIRECTOR_ROLES],i:"calendar",p:"timesheet_travel",g:"personnel"},
    {r:"/site-crew",l:"Кто на объектах",d:"Матрица бригад: кто где, снять/добавить",roles:["ADMIN","HEAD_TO",...DIRECTOR_ROLES],i:"workers",p:"site_crew",g:"personnel"},
    {r:"/payroll-dashboard",l:"Финансы персонала",d:"Дашборд выплат",roles:["ADMIN","BUH",...DIRECTOR_ROLES],i:"money",p:"payroll_dashboard",g:"personnel"},
    {r:"/official-employees",l:"Официально устроенные",d:"Оклады и статусы",roles:["ADMIN","BUH",...DIRECTOR_ROLES],i:"workers",p:"official_employees",g:"personnel"},
    {r:"/training-board",l:"Обучение и допуски",d:"Допуски и обучение рабочих",roles:["ADMIN","TO","HEAD_TO",...DIRECTOR_ROLES],i:"school",p:"training_board",g:"personnel"},
    // D-457: «Баланс подотчётников» отдельным пунктом меню больше не нужен —
    // эта же сводка живёт во вкладке «Сводка» на #/cash-admin. Роут оставлен
    // как deep-link для старых ссылок и закладок.
    // {r:"/pm-balance",l:"Баланс подотчётников",...}

    // ── КОММУНИКАЦИИ ──
    // «Хугинн» убран из левого меню — доступ через правый rail dock; deep-link /messenger остаётся
    // Meet 3.0: «Совещания» влились в календарь, протоколы получили свою страницу.
    {r:"/protocols",l:"Протоколы",d:"Реестр, шаблоны, протокол из текста",roles:ALL_ROLES,i:"schedule",p:"protocols",g:"comm"},
    {r:"/ting",l:"Тинг",d:"Разовые звонки по ссылке",roles:ALL_ROLES,i:"schedule",p:"ting",g:"comm"},
    {r:"/alerts",l:"Уведомления",d:"Воронья почта",roles:ALL_ROLES,i:"alerts",p:"alerts",g:"comm"},
    {r:"/telegram",l:"Telegram",d:"Уведомления и SMS",roles:["ADMIN"],i:"alerts",p:"telegram_admin",g:"comm"},
    {r:"/telephony",l:"Телефония",d:"Звонки и маршрутизация",roles:["ADMIN","TO","HEAD_TO","PM","HEAD_PM",...DIRECTOR_ROLES],i:"telephony",p:"telephony",g:"comm"},
    {r:"/ai-calls",l:"Звонки ИИ",d:"Журнал звонков голосового ИИ-агента",roles:AI_CALLS_ROLES,i:"telephony",p:"ai_calls",g:"comm"},
    {r:"/call-reports",l:"Аналитика звонков",d:"AI-отчёты по звонкам",roles:["ADMIN",...DIRECTOR_ROLES],i:"telephony",p:"call_reports",g:"comm"},

    // ── АНАЛИТИКА ──
    {r:"/analytics",l:"Аналитика Ярла",d:"KPI работ и денег",roles:["ADMIN",...DIRECTOR_ROLES],i:"kpiworks",p:"analytics",g:"analytics"},
    {r:"/user-requests",l:"Заявки пользователей",d:"Одобрение регистраций",roles:["ADMIN"],i:"requests",p:"users_admin",g:"analytics"},

    // ── СИСТЕМА ──
    {r:"/settings",l:"Настройки",d:"Справочники и цвета",roles:["ADMIN"],i:"settings",p:"settings",g:"system"},
    {r:"/admin/timesheet-settings",l:"Ставки этапов",d:"Склад / МО / дорога в ₽",roles:["ADMIN","DIRECTOR_GEN","DIRECTOR_COMM","DIRECTOR_DEV","BUH"],i:"settings",p:"admin_timesheet_settings",g:"system"},
    // D-549: контрагенты, чьи счета идут бухгалтерии без директора.
    {r:"/auto-approve-settings",l:"Счета без согласования",d:"Контрагенты и лимиты",roles:["ADMIN","OFFICE_MANAGER","DIRECTOR_GEN","DIRECTOR_COMM","DIRECTOR_DEV","DIRECTOR","BUH","HEAD_PM"],i:"settings",p:"auto_approve_settings",g:"system"},
    // D-552: история платежей — дата оплаты, ПП, кто отметил.
    {r:"/paid-register",l:"Оплаченные счета",d:"История платежей с датами",roles:["ADMIN","BUH","PROC","HEAD_PM","DIRECTOR_GEN","DIRECTOR_COMM","DIRECTOR_DEV","DIRECTOR"],i:"finances",p:"paid_register",g:"fin"},
    {r:"/backup",l:"Резервные копии",d:"Экспорт/импорт базы",roles:["ADMIN"],i:"backup",p:"backup",g:"system"},
    {r:"/sync",l:"PostgreSQL Sync",d:"Синхронизация с сервером",roles:["ADMIN"],i:"backup",p:"sync",g:"system"},
    {r:"/diag",l:"Диагностика",d:"Версия, база, self-test",roles:["ADMIN"],i:"diag",p:"diag",g:"system"},
    {r:"/system-panel",l:"Панель сервера",d:"Сервер, логи, Мимир",roles:["ADMIN"],i:"server",p:"system_panel",g:"system"},

    // M15: Аналитика для руководителей отделов
    {r:"/to-analytics",l:"Хроники Тендерного Отдела",d:"KPI тендерных специалистов",roles:["ADMIN","HEAD_TO",...DIRECTOR_ROLES],i:"kpiworks",p:"to_analytics",g:"analytics"},
    {r:"/pm-analytics",l:"Хроники Руководителей Проектов",d:"KPI и загрузка РП",roles:["ADMIN","HEAD_PM",...DIRECTOR_ROLES],i:"kpiworks",p:"pm_analytics",g:"analytics"},
    {r:"/readiness-board",l:"Готовность по РП",d:"Сводка готовности проектов всех РП",roles:["ADMIN","HEAD_PM",...DIRECTOR_ROLES],i:"kpiworks",p:"pm_analytics",g:"analytics"},
    {r:"/engineer-dashboard",l:"Кузница Инженера",d:"Склад, оборудование, ТО",roles:["ADMIN","CHIEF_ENGINEER"],i:"backup",p:"engineer_dashboard",g:"analytics"},
    {r:"/pm-prizes",l:"Призы рабочих",d:"Запросы на выдачу призов",roles:["ADMIN","PM","HEAD_PM",...DIRECTOR_ROLES],i:"kpiworks",p:"pm_prizes",g:"analytics"},
    {r:"/gamification-dashboard",l:"Геймификация",d:"Монеты, призы, квесты рабочих",roles:["ADMIN",...DIRECTOR_ROLES,...HEAD_ROLES,"HR","HR_MANAGER"],i:"kpiworks",p:"gamification_dashboard",g:"analytics"},
    {r:"/gamification-leaderboard",l:"Рейтинг рабочих",d:"Зал Одина — турнир и рейтинг",roles:["ADMIN","PM","HEAD_PM",...DIRECTOR_ROLES,"HR","HR_MANAGER"],i:"kpiworks",p:"gamification_leaderboard",g:"analytics"},
    // 13.10.2026: /gamification-admin скрыт из меню и закрыт баннером «Страница на ремонте».
    {r:"/object-map",l:"Карта объектов",d:"География работ",roles:["ADMIN",...DIRECTOR_ROLES,...HEAD_ROLES],i:"kpiworks",p:"object_map",g:"analytics"},

    // Фаза 8+9: Почта + AI-анализ заявок (объединено)
    {r:"/my-mail",l:"Моя почта",d:"Персональная почта сотрудника",roles:ALL_ROLES,i:"email",p:"my_mail",g:"comm"},
    {r:"/mailbox",l:"Почта и заявки",d:"Входящие / исходящие + AI-анализ",roles:["ADMIN","DIRECTOR_GEN","DIRECTOR_COMM","DIRECTOR_DEV","HEAD_TO"],i:"workers",p:"mailbox",g:"comm"},
    {r:"/mail-settings",l:"Настройки почты",d:"Аккаунты, правила, шаблоны",roles:["ADMIN","DIRECTOR_GEN"],i:"backup",p:"mail_settings",g:"comm"},

    // Фаза 10: Интеграции
    {r:"/integrations",l:"Интеграции",d:"Банк/1С, Тендерные площадки, ERP",roles:["ADMIN","BUH","DIRECTOR_GEN","DIRECTOR_COMM","DIRECTOR_DEV","HEAD_TO","TO"],i:"backup",p:"integrations",g:"comm"},
  ];

  // Mobile tab group detection
  function getMobileTabGroup(route) {
    const r = route || '';
    if (['/home','/dashboard','/director-analytics','/my-dashboard','/big-screen','/calendar','/birthdays','/welcome','/alerts'].some(p => r.startsWith(p))) return 'home';
    if (['/tasks','/kanban','/reminders','/approvals','/bonus-approval'].some(p => r.startsWith(p))) return 'tasks';
    if (['/mail','/my-mail','/mailbox','/mail-settings'].some(p => r.startsWith(p))) return 'mail';
    if (['/chat'].some(p => r.startsWith(p))) return 'chat';
    if (['/pm-works','/all-works','/gantt','/calculator','/pm-calcs','/all-estimates'].some(p => r.startsWith(p))) return 'works';
    return 'more';
  }

  // v8.1 — Update chat tab badge with unread count
  function updateChatTabBadge() {
    try {
      var chatTab = document.querySelector('.m-tab[data-tab="chat"]');
      if (!chatTab) return;
      var existingBadge = chatTab.querySelector('.m-tab-unread');
      if (window.AsgardDB && window.AsgardAuth && AsgardAuth.user) {
        AsgardDB.byIndex('chat_groups','members',AsgardAuth.user.id).then(function(groups) {
          var total = 0;
          if (groups) groups.forEach(function(g) { total += (g.unread_count || 0); });
          if (total > 0) {
            if (!existingBadge) {
              existingBadge = document.createElement('span');
              existingBadge.className = 'm-tab-unread';
              chatTab.appendChild(existingBadge);
            }
            existingBadge.textContent = total > 99 ? '99+' : total;
            existingBadge.style.display = '';
          } else if (existingBadge) {
            existingBadge.style.display = 'none';
          }
        }).catch(function(){});
      }
    } catch(e) {}
  }



  // ═══════════════════════════════════════════════════════════════
  // MOBILE: Role-based tab configuration
  // ═══════════════════════════════════════════════════════════════
  function getMobileTabsForRole(role) {
    // v8.0.0 — Tabs per role. Mail + Chat for ALL. MiMir auto-inserted in middle.
    const directors = [
      { id: 'home',  route: '#/home',    icon: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none"><path d="M3 9.5L12 3l9 6.5V20a2 2 0 01-2 2H5a2 2 0 01-2-2V9.5z" stroke="currentColor" stroke-width="1.8"/><path d="M9 22V14h6v8" stroke="currentColor" stroke-width="1.8"/><path d="M12 3L12 7" stroke="var(--gold, #D4A843)" stroke-width="1.5" opacity=".6"/><circle cx="12" cy="10" r="1.5" fill="var(--gold, #D4A843)" opacity=".4"/></svg>', label: '\u0413\u043B\u0430\u0432\u043D\u0430\u044F' },
      { id: 'tasks', route: '#/tasks',   icon: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none"><rect x="4" y="3" width="16" height="18" rx="2" stroke="currentColor" stroke-width="1.8"/><polyline points="9 11 11 13 15 9" stroke="var(--gold, #D4A843)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><line x1="8" y1="7" x2="16" y2="7" stroke="currentColor" stroke-width="1" opacity=".3"/><line x1="8" y1="17" x2="14" y2="17" stroke="currentColor" stroke-width="1" opacity=".3"/></svg>', label: '\u0417\u0430\u0434\u0430\u0447\u0438' },
      { id: 'mail',  route: '#/my-mail', icon: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none"><rect x="3" y="5" width="18" height="14" rx="2" stroke="currentColor" stroke-width="1.8"/><polyline points="3 7 12 14 21 7" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><circle cx="18" cy="8" r="2" fill="var(--gold, #D4A843)" opacity=".5"/></svg>', label: '\u041F\u043E\u0447\u0442\u0430' },
      { id: 'more',  route: '#/more',    icon: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="5" r="1.5" fill="currentColor"/><circle cx="12" cy="12" r="1.5" fill="currentColor"/><circle cx="12" cy="19" r="1.5" fill="currentColor"/><circle cx="12" cy="12" r="8" stroke="var(--gold, #D4A843)" stroke-width="0.75" opacity=".2"/></svg>',  label: '\u0415\u0449\u0451' }
    ];
    const pmEngineer = directors;
    const mapping = {
      'ADMIN': directors,
      'DIRECTOR_GEN': directors, 'DIRECTOR_COMM': directors, 'DIRECTOR_DEV': directors,
      'HEAD_TO': directors, 'HEAD_PM': directors,
      'PM': pmEngineer, 'PROJECT_MANAGER': pmEngineer,
      'ENGINEER': pmEngineer, 'ENGINEER_PTO': pmEngineer, 'CHIEF_ENGINEER': pmEngineer,
      'TO': directors,
      'BUH': directors, 'ACCOUNTANT': directors,
      'HR': directors, 'HR_MANAGER': directors,
      'LAWYER': directors, 'SECRETARY': directors, 'OFFICE_MANAGER': directors,
      'WAREHOUSE': directors, 'PROC': directors
    };
    return mapping[role] || directors;
  }

  // Nav icon mapping for mobile grid
  function getNavIcon(name) {
    const icons = {
      'home':'<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/></svg>',
      'dashboard':'<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/></svg>',
      'schedule':'<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="2" ry="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>',
      'birthdays':'<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>',
      'approvals':'<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 11 12 14 22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/></svg>',
      'tenders':'<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/><polyline points="10 9 9 9 8 9"/></svg>',
      'funnel':'<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/></svg>',
      'customers':'<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="2" width="16" height="20" rx="2"/><line x1="9" y1="6" x2="9" y2="6.01"/><line x1="15" y1="6" x2="15" y2="6.01"/><line x1="9" y1="10" x2="9" y2="10.01"/><line x1="15" y1="10" x2="15" y2="10.01"/><line x1="9" y1="14" x2="15" y2="14"/></svg>',
      'pmworks':'<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/></svg>',
      'finances':'<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="1" x2="12" y2="23"/><path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/></svg>',
      'buh':'<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2" ry="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>',
      'office':'<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/></svg>',
      'backup':'<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="21 8 21 21 3 21 3 8"/><rect x="1" y="3" width="22" height="5"/><line x1="10" y1="12" x2="14" y2="12"/></svg>',
      'workers':'<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>',
      'rating':'<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>',
      'travel':'<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.8 19.2L16 11l3.5-3.5C21 6 21.5 4 21 3c-1-.5-3 0-4.5 1.5L13 8 4.8 6.2c-.5-.1-.9.1-1.1.5l-.3.5c-.2.5-.1 1 .3 1.3L9 12l-2 3H4l-1 1 3 2 2 3 1-1v-3l3-2 3.5 5.3c.3.4.8.5 1.3.3l.5-.2c.4-.3.6-.7.5-1.2z"/></svg>',
      'correspondence':'<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"/><polyline points="22 6 12 13 2 6"/></svg>',
      'alerts':'<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>',
      'settings':'<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>',
      'proxies':'<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>',
      'requests':'<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="22 12 16 12 14 15 10 15 8 12 2 12"/><path d="M5.45 5.11L2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/></svg>',
      'kpiworks':'<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></svg>',
      'server':'<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="2" width="20" height="8" rx="2" ry="2"/><rect x="2" y="14" width="20" height="8" rx="2" ry="2"/><line x1="6" y1="6" x2="6.01" y2="6"/><line x1="6" y1="18" x2="6.01" y2="18"/></svg>',
    };
    return icons[name] || '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="16"/><line x1="8" y1="12" x2="16" y2="12"/></svg>';
  }

  /** Update ALL notification badge elements (bell, sidebar, mobile tab) */
  function updateNotifBadges(count) {
    var badges = document.querySelectorAll('.bellcount, .notif-badge, .m-tab-badge');
    badges.forEach(function(b) {
      if (count > 0) {
        b.textContent = count > 99 ? '99+' : String(count);
        b.classList.remove('cr-field-hidden');
        b.style.display = '';
      } else {
        b.style.display = 'none';
      }
    });
    // If no .bellcount element exists yet (initial render), create it
    if (count > 0 && !document.querySelector('.bellcount')) {
      var btn = document.getElementById('btnBell');
      if (btn) {
        var span = document.createElement('span');
        span.className = 'bellcount';
        span.textContent = count > 99 ? '99+' : String(count);
        btn.appendChild(span);
      }
    }
  }

  async function layout(body,{title,motto,rightBadges=[]}={}){
    // Сохраняем позицию скролла меню
    const sidenav = document.querySelector('.sidenav');
    const savedScroll = sidenav ? sidenav.scrollTop : (window.__ASG_NAV_SCROLL__ || 0);
    
    let auth=await AsgardAuth.requireUser();
    // Retry once if auth failed but token exists (race condition after login)
    if (!auth && (localStorage.getItem('asgard_token') || localStorage.getItem('auth_token'))) {
      await new Promise(r => setTimeout(r, 300));
      auth = await AsgardAuth.requireUser();
    }
    const user=auth?auth.user:null;
    const role=user?user.role:"GUEST";
    const cur=AsgardRouter.current();
    let unreadCount=0; /* perf: non-blocking notifications */
    if(user && user.id){
      /* Load notifications in background — don't block page render */
      AsgardDB.byIndex("notifications","user_id", user.id).then(function(nots) {
        unreadCount = (nots||[]).filter(function(n){return !n.is_read;}).length;
        updateNotifBadges(unreadCount);
      }).catch(function(){});
    }
// Prevent duplicate/stale global listeners between navigations / logout-login.
try{
  if(window.__ASG_BELL_DOC_CLICK__) document.removeEventListener("click", window.__ASG_BELL_DOC_CLICK__);
  if(window.__ASG_BELL_DOC_ESC__) document.removeEventListener("keydown", window.__ASG_BELL_DOC_ESC__);
  window.__ASG_BELL_DOC_CLICK__ = null;
  window.__ASG_BELL_DOC_ESC__ = null;
}catch(_){}


    const roleAllowed = (need, actual)=>{
      if(actual==="ADMIN") return true;
      if(!Array.isArray(need)) return false;
      if(need.includes(actual)) return true;
      if(need.includes("DIRECTOR") && window.AsgardAuth && AsgardAuth.isDirectorRole && AsgardAuth.isDirectorRole(actual)) return true;
      return false;
    };

    // M1: Получаем пермишены и настройки меню для фильтрации навигации
    const permissions = (window.AsgardAuth && AsgardAuth.getPermissions) ? AsgardAuth.getPermissions() : {};
    const menuSettings = (window.AsgardAuth && AsgardAuth.getMenuSettings) ? AsgardAuth.getMenuSettings() : {};
    const hiddenRoutes = menuSettings.hidden_routes || [];

    // Фильтруем NAV по ролям (permissions НЕ фильтруют меню — только API доступ)
    const filteredNav = (role==="GUEST") ? [] : NAV.filter(n => {
      // 1. Проверка по ролям
      if (!roleAllowed(n.roles, role)) {
        // 1b. Персональный грант: показываем пункт, если выдан пермишен (напр. timesheet_global)
        const permOk = n.perm && window.AsgardAuth && AsgardAuth.hasPermission && AsgardAuth.hasPermission(n.perm, 'read');
        if (!permOk) return false;
      }
      // 2. Скрытые пользователем вкладки
      if (hiddenRoutes.includes('#' + n.r)) return false;
      if (n.navHide) return false;
      // 3. Скрыто у всех, кроме администратора (19.10.2026)
      if (role !== 'ADMIN' && isAdminOnlyHidden(n.r)) return false;
      return true;
    });

    // Группируем по g (group id)
    const groupedNav = {};
    for (const n of filteredNav) {
      const gid = n.g || "home";
      if (!groupedNav[gid]) groupedNav[gid] = [];
      groupedNav[gid].push(n);
    }

    // Рендерим группы
    let navHtml = "";
    if (role !== "GUEST") {
      for (const group of NAV_GROUPS) {
        const items = groupedNav[group.id];
        if (!items || items.length === 0) continue;

        const isExpanded = window.AsgardTheme && AsgardTheme.isNavGroupExpanded
          ? AsgardTheme.isNavGroupExpanded(group.id, group.defaultExpanded)
          : group.defaultExpanded;

        const hasActiveItem = items.some(n => cur === n.r);
        const expandedClass = (isExpanded || hasActiveItem) ? "expanded" : "";

        navHtml += `<div class="nav-group ${expandedClass}" data-group="${esc(group.id)}">
          <button class="nav-group-header" type="button" aria-expanded="${isExpanded || hasActiveItem}">
            <span class="nav-group-icon">${group.icon}</span>
            <span class="nav-group-label">${esc(group.label)}</span>
            <span class="nav-group-count">${items.length}</span>
            <span class="nav-group-chevron">▾</span>
          </button>
          <div class="nav-group-items" data-group-label="${esc(group.label)}">
            ${items.map(n => {
              const a = (cur === n.r) ? "active" : "";
              return `<a class="navitem ${a}" href="#${n.r}">
                <div class="ico"><img src="assets/icons/nav/${esc(n.i)}.svg" alt="" loading="lazy"/></div>
                <div class="lbl"><div class="name">${esc(n.l)}</div><div class="desc">${esc(n.d)}</div></div>
              </a>`;
            }).join("")}
          </div>
        </div>`;
      }
    }    const switchCtl = (user && window.AsgardAuth && AsgardAuth.canSwitch) ? AsgardAuth.canSwitch(user) : null;
    let switchHtml = "";
    if(user && switchCtl){
      const cur = user.role;
      const target = (cur===switchCtl.a) ? switchCtl.b : switchCtl.a;
      const rt = (window.AsgardAuth && AsgardAuth.roleTitle) ? AsgardAuth.roleTitle : (x=>x);
      const lbl = `Режим: ${rt(cur)} → ${rt(target)}`;
      switchHtml = `<button class="btn ghost" id="btnSwitchRole" data-target="${esc(target)}">${esc(lbl)}</button>`;
    }

    const authBtns = user
      ? `<div class="pill"><div class="who">${esc(window.AsgardPersonName ? AsgardPersonName.namePatronymic(user.name, user.patronymic) : user.name)}</div><div class="role">${esc(role)}</div></div>${switchHtml}<button class="btn red" id="btnLogout">Выйти</button>`
      : `<button class="btn" id="btnLoginGo">Войти</button><button class="btn ghost" id="btnRegGo">Регистрация</button>`;

    const logo = ASSETS_BASE + "img/logo.png";
    const _isMobile = window.innerWidth <= 768 ||
      (window.innerWidth <= 1024 && window.innerHeight <= 500 &&
       window.matchMedia('(orientation: landscape) and (hover: none)').matches);

    // ═══════════════════════════════════════════════════════════════
    // MOBILE V3 — если mobile v3 активна, передаём управление core.js
    // ═══════════════════════════════════════════════════════════════
    const MOBILE_V3_ACTIVE = window.ASGARD_FLAGS?.MOBILE_V3_ENABLED === true;
    if (MOBILE_V3_ACTIVE && _isMobile && window.App && window.Router && window.DS) {
      try { if (window.AsgardSessionGuard) AsgardSessionGuard.destroy(); } catch(e) {}
      window.removeEventListener('hashchange', window.__ASG_MOBILE_HASH__);
      window.removeEventListener('hashchange', window._flyoutHashHandler);
      // App.init() вызывается из core.js на DOMContentLoaded — здесь просто выходим
      console.log('[ASGARD] Mobile v3 active — desktop app.js yielding control');
      return;
    }

    // ═══════════════════════════════════════════════════════════════
    // MOBILE V2 (LEGACY) — полностью отдельный UI при ≤768px
    // ═══════════════════════════════════════════════════════════════
    const mobileV2Routes = new Set(['/welcome','/login','/register','/home','/dashboard','/my-dashboard','/big-screen','/engineer-dashboard','/pre-tenders','/funnel','/tenders','/customers','/customer','/tkp','/calculator','/pm-calcs','/to-calcs','/head-to-approvals','/approvals','/bonus-approval','/pm-works','/all-works','/all-estimates','/gantt','/gantt-calcs','/gantt-works','/gantt-objects','/kanban','/tasks','/tasks-admin','/pm-consents','/finances','/billing','/invoices','/acts','/buh-registry','/office-expenses','/cash','/cash-admin','/payroll','/payroll-sheet','/payroll-grid','/my-timesheet','/timesheet','/timesheet-warehouse','/timesheet-medical','/timesheet-travel','/self-employed','/one-time-pay','/pass-requests','/procurement','/assembly','/warehouse','/my-equipment','/correspondence','/contracts','/seals','/proxies','/personnel','/mlsp-passes','/employee','/hr-requests','/collections','/permits','/permit-applications','/permit-application-form','/training','/office-schedule','/workers-schedule','/hr-rating','/travel','/birthdays','/messenger','/chat','/mail','/my-mail','/mailbox','/alerts','/meetings','/telegram','/telephony','/mail-settings','/integrations','/mango','/kpi-works','/kpi-money','/to-analytics','/pm-analytics','/readiness','/readiness-board','/object-map','/calendar','/settings','/admin/timesheet-settings','/backup','/sync','/diag','/system-panel','/more','/user-requests','/reminders','/inbox-applications','/mimir','/test','/test-table']);
    if (MOBILE_V2_ENABLED && _isMobile && window.App && window.M && window.DS && mobileV2Routes.has(cur)) {
      try { if (window.AsgardSessionGuard) AsgardSessionGuard.destroy(); } catch(e) {}
      window.removeEventListener('hashchange', window.__ASG_MOBILE_HASH__);
      window.removeEventListener('hashchange', window._flyoutHashHandler);
      await App.init();
      return;
    }
    if (MOBILE_V2_ENABLED && _isMobile && user) {
      const mobileTabs = getMobileTabsForRole(role);
      const curTabGroup = getMobileTabGroup(cur);

      $("#app").innerHTML = `<div class="m-app">
        <header class="m-header">
          ${(['/home','/dashboard','/my-dashboard','/tasks','/kanban','/reminders','/approvals','/my-mail','/chat','/pm-works','/all-works','/more','/welcome','/login'].includes(cur))
            ? '<a class="m-brand" href="#/home"><img src="' + logo + '" alt="АСГАРД"/></a>'
            : '<button class="m-back-btn" id="btnMobileBack" aria-label="Назад"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"/></svg></button>'}
          <h1 class="m-title">${esc(title||"")}</h1>
          <div class="m-header-actions">
            ${unreadCount ? `<button class="m-hdr-btn" id="btnMobileNotif" aria-label="\u0423\u0432\u0435\u0434\u043E\u043C\u043B\u0435\u043D\u0438\u044F" style="position:relative"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg><span class="m-tab-badge" style="top:-4px;right:-4px;position:absolute">${unreadCount}</span></button>` : `<button class="m-hdr-btn" id="btnMobileNotif"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg></button>`}
          </div>
        </header>
        <div class="m-content" role="main">
          <div id="layout">${body}</div>
        </div>
        <nav class="m-tabbar" role="navigation" aria-label="\u041E\u0441\u043D\u043E\u0432\u043D\u0430\u044F \u043D\u0430\u0432\u0438\u0433\u0430\u0446\u0438\u044F" id="mTabbar">
          ${mobileTabs.map((t, i) => {
            return `<a class="m-tab ${curTabGroup === t.id ? 'active' : ''}" href="${t.route}" data-tab="${t.id}"><span class="m-tab-icon">${t.icon}</span><span class="m-tab-label">${t.label}</span></a>`;
          }).join('')}
        </nav>
        
      </div>`;

      // Mobile event handlers
      const btnMobileNotif = document.getElementById('btnMobileNotif');
      if (btnMobileNotif) btnMobileNotif.addEventListener('click', () => { location.hash = '#/alerts'; });
      const btnMobileBack = document.getElementById('btnMobileBack');
      if (btnMobileBack) btnMobileBack.addEventListener('click', () => { history.back(); });

      // Update tab bar on hashchange
      if (window.__ASG_MOBILE_HASH__) window.removeEventListener('hashchange', window.__ASG_MOBILE_HASH__);
      window.__ASG_MOBILE_HASH__ = () => {
        const newCur = AsgardRouter.current();
        const newGroup = getMobileTabGroup(newCur);
        // Haptic feedback on navigation
        if (navigator.vibrate) navigator.vibrate(10);
        document.querySelectorAll('.m-tab').forEach(tab => {
          tab.classList.toggle('active', tab.dataset.tab === newGroup);
        });
        // Update chat unread badge
        updateChatTabBadge();
      };
      window.addEventListener('hashchange', window.__ASG_MOBILE_HASH__);

      // v8.8.7c — Smart tab re-tap: if tapping the already-active tab group,
      // navigate to that tab's root route instead of pushing duplicate history
      const tabbar = document.getElementById('mTabbar');
      if (tabbar && !tabbar.dataset.smartTap) {
        tabbar.dataset.smartTap = '1';
        tabbar.addEventListener('click', (e) => {
          const tab = e.target.closest('.m-tab');
          if (!tab) return;
          const tabId = tab.dataset.tab;
          const curRoute = AsgardRouter.current();
          const curGroup = getMobileTabGroup(curRoute);
          if (tabId === curGroup && curRoute !== tab.getAttribute('href').replace('#','')) {
            // User is on a sub-page of this tab group, tapping the tab goes to tab root
            e.preventDefault();
            location.hash = tab.getAttribute('href');
          }
        });
      }

      // v8.1 — Periodic chat badge update
      setInterval(updateChatTabBadge, 10000);
      updateChatTabBadge();

      return;
    }

    // ═══════════════════════════════════════════════════════════════
    // DESKTOP LAYOUT — стандартный UI при >768px
    // ═══════════════════════════════════════════════════════════════
    $("#app").innerHTML = `<div class="app">
      <aside class="sidenav">
        <div class="sidebar-header">
          <a class="brand" href="#/welcome" aria-label="На главную">
            <img src="${logo}" alt="АСГАРД‑СЕРВИС" onerror="this.style.display='none'"/>
            <div class="brand-text">
              <div class="h">АСГАРД</div>
              <div class="s">CRM • ᚠᚢᚦᚨᚱᚲ</div>
            </div>
          </a>
          <!-- sidebar-toggle removed: icon rail is always 60px -->
        </div>
        <nav class="nav">
          ${navHtml || `<div class="help" style="padding:16px">Войдите, чтобы открыть разделы.</div>`}
        </nav>
        <div class="sidefoot">
          ${user ? '<button class="sidebar-search-btn" id="btnSidebarSearch" type="button" aria-label="Поиск" title="Поиск (Ctrl+K)"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg></button>' : ''}
          ${authBtns}
          <button class="btn ghost" id="btnBackup" style="display:none">
            <span class="btn-icon"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/><polyline points="7 3 7 8 15 8"/></svg></span>
            <span class="btn-text">Экспорт/Импорт</span>
          </button>
          ${user ? '<button class="btn ghost" id="btnNavCustomize" style="display:none"><span class="btn-icon"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="vertical-align:-2px"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg></span><span class="btn-text">Настроить меню</span></button>' : ''}
        </div>
      </aside>
      <div class="nav-overlay" id="navOverlay"></div>
      <main class="main">
        <div class="topbar">
          <div class="mnav"><button class="iconbtn" id="btnMenu" aria-label="Меню"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="4" x2="20" y1="6" y2="6"/><line x1="4" x2="20" y1="12" y2="12"/><line x1="4" x2="20" y1="18" y2="18"/></svg></button></div>
          <div class="title">
            <nav class="breadcrumbs" aria-label="Навигация">
              <a href="#/home">Главная</a>
              ${cur && cur !== '/home' ? `<span class="bc-sep">›</span><span class="bc-current">${esc(title||"")}</span>` : ''}
            </nav>
            <h1 class="page-title">${esc(title||"")}</h1>
          </div>
          <div class="badges">${[
  ...(user ? [
    `<span id="asgardPhoneSlot"></span>`,
    `<a class="v2-switch v2-switch--to-new" href="#/home" title="CRM 2.0 (временно скрыто)" style="display:none"><span class="v2-switch-rune">ᛞ</span><span class="v2-switch-label">CRM 2.0</span><span class="v2-switch-arrow">→</span></a>`,
    `<button class="themebtn" id="btnTheme" type="button" title="Переключить тему" aria-label="Переключить тему"><svg id="themeIcon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/></svg></button>`,
    `<button class="topbar-search" id="btnTopSearch" type="button" title="Поиск (Ctrl+K)"><span class="ts-icon"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg></span><span class="ts-label">Поиск</span><kbd class="ts-kbd">⌘K</kbd></button>`,
    `<button class="bellbtn" id="btnBell" type="button" aria-label="Уведомления">
      <span class="bell"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg></span>
      <span class="belltext">Уведомления</span>
      ${unreadCount?`<span class="bellcount">${unreadCount}</span>`:''}
    </button>
    <div class="bellpop" id="bellPop" style="display:none">
      <div class="bellpop-head">
        <div><b>Воронья почта</b></div>
        <button class="xbtn asg-icon-btn" id="bellClose" type="button" aria-label="Закрыть"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg></button>
      </div>
      <div class="bellpop-list" id="bellList"></div>
      <div class="bellpop-foot">
        <a class="btn" style="padding:6px 10px" href="#/alerts" id="bellAll">Все уведомления</a>
        <button class="btn ghost" style="padding:6px 10px" id="bellMarkAll" type="button">Прочитано</button>
      </div>
    </div>`
  ] : []),
  ...rightBadges.map(b=>`<span class="badge">${esc(b)}</span>`)
].join("")}</div>
        </div>
        <div id="layout">${body}</div>
        <div class="runesep" aria-hidden="true"></div>
        <hr class="hr"/>
        <div class="credit">ᚠᚹ Сей сайт выкован Androsov'ым — да служит АСГАРД-СЕРВИС ᚹᚠ</div>
      </main>

      <!-- Mobile Tab Bar removed: now rendered in mobile layout above -->
    </div>`;


    // Mobile nav (burger) - используем addMobileClick для надёжной работы на мобильных
    const closeNav = ()=>document.body.classList.remove("nav-open");
    const toggleNav = ()=>document.body.classList.toggle("nav-open");
    addMobileClick($("#btnMenu"), toggleNav);
    addMobileClick($("#navOverlay"), closeNav);
    $$(".navitem").forEach(a=>addMobileClick(a, closeNav));
    // Gap: left-nav «Телефония» → Huginn phone rail when dock is usable
    $$('.navitem[href="#/telephony"]').forEach((a) => {
      if (a.dataset.phoneRailBound) return;
      a.dataset.phoneRailBound = '1';
      a.addEventListener('click', () => {
        const D = window.HuginnDock;
        if (D && typeof D.isUsable === 'function' && D.isUsable() && typeof D.open === 'function') {
          try { D.open('phone'); } catch (_) {}
        }
      });
    });
    // Deep-links старого мессенджера / Мимира → только правый Huginn dock
    $$('.navitem[href="#/messenger"], .navitem[href="#/chat"], .navitem[href="#/chat-groups"], .m-tab[href="#/chat"], .m-tab[href="#/messenger"]').forEach((a) => {
      if (a.dataset.huginnDockBound) return;
      a.dataset.huginnDockBound = '1';
      a.addEventListener('click', (ev) => {
        const D = window.HuginnDock;
        if (D && typeof D.open === 'function') {
          ev.preventDefault();
          try {
            if (typeof D.mount === 'function') D.mount();
            D.open('huginn');
          } catch (_) {}
        }
      });
    });
    $$('.navitem[href="#/mimir"]').forEach((a) => {
      if (a.dataset.mimirDockBound) return;
      a.dataset.mimirDockBound = '1';
      a.addEventListener('click', (ev) => {
        const D = window.HuginnDock;
        if (D && typeof D.open === 'function') {
          ev.preventDefault();
          try {
            if (typeof D.mount === 'function') D.mount();
            D.open('mimir');
          } catch (_) {}
        }
      });
    });
    if(window.__ASG_DOC_ESC_NAV__) document.removeEventListener("keydown", window.__ASG_DOC_ESC_NAV__);
    window.__ASG_DOC_ESC_NAV__ = (e)=>{ if(e.key==="Escape") closeNav(); };
    document.addEventListener("keydown", window.__ASG_DOC_ESC_NAV__);

    // Sidebar toggle — disabled (icon rail is always 60px)
    // const sidebarToggle = $("#btnSidebarToggle");
    // if (sidebarToggle) { ... }

    // ── Flyout navigation: show/hide submenu on hover (desktop) and click (mobile) ──
    // Clean up previous document-level listeners to prevent duplicates across layout() calls
    if (window._flyoutOutsideClick) document.removeEventListener("click", window._flyoutOutsideClick);
    if (window._flyoutEscHandler) document.removeEventListener("keydown", window._flyoutEscHandler);
    if (window._flyoutHashHandler) window.removeEventListener("hashchange", window._flyoutHashHandler);

    (function initFlyoutNav() {
      let currentFlyout = null;
      let hideTimer = null;

      function showFlyout(group) {
        const header = group.querySelector(".nav-group-header");
        const items = group.querySelector(".nav-group-items");
        if (!header || !items) return;

        if (currentFlyout && currentFlyout !== items) {
          currentFlyout.classList.remove("flyout-open");
        }

        const rect = header.getBoundingClientRect();
        const sidebarWidth = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--sidebar-width')) || 60;

        items.style.left = sidebarWidth + "px";
        items.style.top = Math.max(0, rect.top) + "px";

        items.classList.add("flyout-open");

        const flyoutRect = items.getBoundingClientRect();
        if (flyoutRect.bottom > window.innerHeight) {
          items.style.top = Math.max(0, window.innerHeight - flyoutRect.height - 8) + "px";
        }

        currentFlyout = items;
        clearTimeout(hideTimer);
      }

      function hideFlyout(delay) {
        clearTimeout(hideTimer);
        hideTimer = setTimeout(() => {
          if (currentFlyout) {
            currentFlyout.classList.remove("flyout-open");
            currentFlyout = null;
          }
        }, delay || 150);
      }

      function cancelHide() {
        clearTimeout(hideTimer);
      }

      $$(".nav-group").forEach(group => {
        const header = group.querySelector(".nav-group-header");
        const items = group.querySelector(".nav-group-items");
        if (!header || !items) return;

        group.dataset.flyoutBound = "1";

        header.addEventListener("mouseenter", () => showFlyout(group));
        header.addEventListener("mouseleave", () => hideFlyout(200));
        items.addEventListener("mouseenter", cancelHide);
        items.addEventListener("mouseleave", () => hideFlyout(150));

        addMobileClick(header, (e) => {
          e.preventDefault();
          e.stopPropagation();
          if (currentFlyout === items && items.classList.contains("flyout-open")) {
            hideFlyout(0);
          } else {
            showFlyout(group);
          }
        });
      });

      // Document-level listeners — stored on window for cleanup on next layout()
      window._flyoutOutsideClick = (e) => {
        if (currentFlyout && !e.target.closest(".nav-group")) hideFlyout(0);
      };
      document.addEventListener("click", window._flyoutOutsideClick);

      window._flyoutEscHandler = (e) => {
        if (e.key === "Escape" && currentFlyout) hideFlyout(0);
      };
      document.addEventListener("keydown", window._flyoutEscHandler);

      window._flyoutHashHandler = () => hideFlyout(0);
      window.addEventListener("hashchange", window._flyoutHashHandler);
    })();

    addMobileClick($("#btnLogout"), ()=>{ if(confirm('Выйти из системы?')){ try{AsgardSessionGuard.destroy();}catch(e){} AsgardAuth.logout(); toast("Выход","Сессия завершена"); location.hash="#/welcome"; } });
    addMobileClick($("#btnLoginGo"), ()=>location.hash="#/login");
    addMobileClick($("#btnRegGo"), ()=>location.hash="#/register");
    addMobileClick($("#btnBackup"), backupModal);

    // Sidebar search button → open global search
    const btnSideSearch = $("#btnSidebarSearch");
    if (btnSideSearch) {
      addMobileClick(btnSideSearch, () => {
        if (window.AsgardSearch && AsgardSearch.open) AsgardSearch.open();
      });
    }

    // Topbar search button → open global search
    addMobileClick($("#btnTopSearch"), () => {
      if (window.AsgardSearch) AsgardSearch.open();
    });

    // M16: Nav customization button
    const btnNavCust = document.getElementById('btnNavCustomize');
    if (btnNavCust && user) {
      addMobileClick(btnNavCust, async () => {
        // Load current nav prefs
        let navPrefs = { hidden: [], order: [] };
        try {
          const np = await AsgardDB.get('settings', 'nav_prefs_' + user.id);
          if (np?.value_json) navPrefs = JSON.parse(np.value_json);
        } catch(e) {}

        const allAllowed = NAV.filter(n => roleAllowed(n.roles, role));
        const hidSet = new Set(navPrefs.hidden || []);

        // Sort by current order
        const ordered = [...allAllowed];
        const oMap = new Map((navPrefs.order || []).map((r, i) => [r, i]));
        ordered.sort((a, b) => {
          const ai = oMap.has(a.r) ? oMap.get(a.r) : 999;
          const bi = oMap.has(b.r) ? oMap.get(b.r) : 999;
          return ai - bi;
        });

        let modalHtml = '<div style="max-height:60vh;overflow-y:auto">';
        modalHtml += '<div class="help" style="margin-bottom:12px">Снимите галочку чтобы скрыть пункт. Перетаскивайте для изменения порядка.</div>';
        modalHtml += '<div id="navCustList">';

        ordered.forEach(n => {
          const checked = !hidSet.has(n.r) ? 'checked' : '';
          modalHtml += '<div class="nav-cust-item" data-route="' + esc(n.r) + '" draggable="true" style="display:flex;align-items:center;gap:10px;padding:12px 16px;border:1px solid var(--line);border-radius:6px;margin-bottom:4px;cursor:grab;background:var(--bg-card)">';
          modalHtml += '<span style="color:var(--text-muted);cursor:grab"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="4" x2="20" y1="6" y2="6"/><line x1="4" x2="20" y1="12" y2="12"/><line x1="4" x2="20" y1="18" y2="18"/></svg></span>';
          modalHtml += '<input type="checkbox" ' + checked + ' data-route="' + esc(n.r) + '" class="nav-vis-cb"/>';
          modalHtml += '<span style="flex:1;font-size:13px">' + esc(n.l) + '</span>';
          modalHtml += '</div>';
        });

        modalHtml += '</div>';
        modalHtml += '<div style="margin-top:12px;display:flex;gap:8px">';
        modalHtml += '<button class="btn primary" id="navCustSave">Сохранить</button>';
        modalHtml += '<button class="btn ghost" id="navCustReset">Сброс</button>';
        modalHtml += '</div></div>';

        showModal('Настройка меню', modalHtml);

        // Drag & Drop для порядка
        const list = document.getElementById('navCustList');
        if (list) {
          let dragItem = null;
          list.querySelectorAll('.nav-cust-item').forEach(item => {
            item.addEventListener('dragstart', e => { dragItem = item; item.style.opacity = '0.4'; });
            item.addEventListener('dragend', () => { item.style.opacity = '1'; });
            item.addEventListener('dragover', e => { e.preventDefault(); item.style.borderColor = 'var(--gold)'; });
            item.addEventListener('dragleave', () => { item.style.borderColor = 'var(--line)'; });
            item.addEventListener('drop', e => {
              e.preventDefault();
              item.style.borderColor = 'var(--line)';
              if (dragItem && dragItem !== item) {
                const parent = item.parentNode;
                const items = [...parent.children];
                const fromIdx = items.indexOf(dragItem);
                const toIdx = items.indexOf(item);
                if (fromIdx < toIdx) parent.insertBefore(dragItem, item.nextSibling);
                else parent.insertBefore(dragItem, item);
              }
            });
          });
        }

        // Save
        document.getElementById('navCustSave')?.addEventListener('click', async () => {
          const items = document.querySelectorAll('.nav-cust-item');
          const newOrder = [...items].map(i => i.dataset.route);
          const newHidden = [];
          document.querySelectorAll('.nav-vis-cb').forEach(cb => {
            if (!cb.checked) newHidden.push(cb.dataset.route);
          });
          await AsgardDB.put('settings', {
            key: 'nav_prefs_' + user.id,
            value_json: JSON.stringify({ order: newOrder, hidden: newHidden })
          });
          AsgardUI.hideModal();
          toast('Меню', 'Настройки сохранены. Обновите страницу.');
          location.reload();
        });

        // Reset
        document.getElementById('navCustReset')?.addEventListener('click', async () => {
          await AsgardDB.put('settings', {
            key: 'nav_prefs_' + user.id,
            value_json: JSON.stringify({ order: [], hidden: [] })
          });
          AsgardUI.hideModal();
          location.reload();
        });
      });
    }

    addMobileClick($("#btnSwitchRole"), async (e)=>{
      const target = e.currentTarget.getAttribute('data-target');
      const ok = await AsgardAuth.setActiveRole(target);
      if(ok){ toast('Режим', 'Переключено на '+target); location.hash='#/home'; }
      else { toast('Ошибка','Не удалось переключить режим','err'); }
    });

    
    // Theme toggle
    try{
      if($("#btnTheme")){
        const b = $("#btnTheme");
        const ic = $("#themeIcon");
        const sunSVG = '<circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/>';
        const moonSVG = '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>';
        function syncTheme(){
          if(!b || !document.contains(b)) return;
          const t = (window.AsgardTheme?AsgardTheme.get():"dark")==="light" ? "light" : "dark";
          const msg = (t==="light") ? "Переключить на тёмную тему" : "Переключить на светлую тему";
          b.title = msg;
          try{ b.setAttribute("aria-label", msg); }catch(e){}
          if(ic) ic.innerHTML = (t==="light") ? moonSVG : sunSVG;
        }
        syncTheme();
        addMobileClick(b, ()=>{
          // Анимация вращения иконки
          if(ic){
            ic.style.transition = 'transform 0.4s ease';
            ic.style.transform = 'rotate(180deg) scale(0.8)';
            setTimeout(()=>{
              if(window.AsgardTheme) AsgardTheme.toggleSimple();
              syncTheme();
              ic.style.transform = 'rotate(360deg) scale(1)';
              setTimeout(()=>{ ic.style.transition = ''; ic.style.transform = ''; }, 400);
            }, 200);
          } else {
            if(window.AsgardTheme) AsgardTheme.toggleSimple();
            syncTheme();
          }
        });
        window.addEventListener("asgard:theme", syncTheme);
      }
    }catch(e){}
    // __ASG_THEME_BTN__
// Bell popover
    if(user && $("#btnBell") && $("#bellPop")){
      const btn = $("#btnBell");
      const pop = $("#bellPop");
      const list = $("#bellList");
      const closeBtn = $("#bellClose");
      const markAllBtn = $("#bellMarkAll");

      async function loadBell(){
        let items=[];
        if(!user || !user.id) return;
        try{ items = await AsgardDB.byIndex("notifications","user_id", user.id); }catch(e){ items=[]; }
        items.sort((a,b)=>String(b.created_at||"").localeCompare(String(a.created_at||"")));
        items = items.slice(0,8);
        if(!items.length){
          list.innerHTML = `<div class="help" style="padding:10px">Нет уведомлений.</div>`;
          return;
        }
        list.innerHTML = items.map(n=>{
          const when = n.created_at ? AsgardUI.formatDateTime(n.created_at) : "—";
          const dot = n.is_read ? `<span class="dot" style="background:var(--t2)"></span>` : `<span class="dot" style="background:var(--amber)"></span>`;
          const link = n.link || n.link_hash || "#/alerts";
          // Не показываем «[object Object]», если поле пришло объектом.
          const tTitle = (typeof n.title === 'string' ? n.title : (n.title && (n.title.title || n.title.text))) || "Уведомление";
          const tMsg = (typeof n.message === 'string' ? n.message : (n.message && (n.message.message || n.message.text))) || "";
          return `<a class="bellitem" href="${esc(link)}" data-nid="${n.id}">
            <div class="belli">${dot}</div>
            <div class="bellc">
              <div class="belltt"><b>${esc(tTitle)}</b></div>
              <div class="bellmsg">${esc(tMsg)}</div>
              <div class="bellwhen">${esc(when)}</div>
            </div>
          </a>`;
        }).join("");

        // Mark read on click and close popover
        $$(".bellitem").forEach(a=>a.addEventListener("click", async ()=>{
          const id = Number(a.getAttribute("data-nid"));
          try{
            const n = await AsgardDB.get("notifications", id);
            if(n && !n.is_read){
              n.is_read=true; await AsgardDB.put("notifications", n);
              // Decrement badge
              const cur = document.querySelector('.bellcount');
              const v = cur ? parseInt(cur.textContent,10)||0 : 0;
              updateNotifBadges(Math.max(0, v - 1));
            }
          }catch(e){}
          hide();
        }));
      }

      const hide = ()=>{ pop.style.display = "none"; };
      const show = async ()=>{ await loadBell(); pop.style.display = "block"; };
      const toggle = async ()=>{ (pop.style.display==="block") ? hide() : await show(); };

      addMobileClick(btn, async (e)=>{ e.preventDefault(); e.stopPropagation(); await toggle(); });
      addMobileClick(closeBtn, (e)=>{ e.preventDefault(); hide(); });
      document.addEventListener("click", (e)=>{
        if(pop.style.display!=="block") return;
        if(pop.contains(e.target) || btn.contains(e.target)) return;
        hide();
      });
      document.addEventListener("keydown", (e)=>{ if(e.key==="Escape") hide(); });

      addMobileClick(markAllBtn, async ()=>{
        if(!user || !user.id) return;
        let items=[];
        try{ items = await AsgardDB.byIndex("notifications","user_id", user.id); }catch(e){ items=[]; }
        for(const n of items){ if(n && !n.is_read){ n.is_read=true; await AsgardDB.put("notifications", n); } }
        await loadBell();
        updateNotifBadges(0);
        toast("Прочитано", "Лента очищена", "ok");
      });
    }
    
    // Восстанавливаем позицию скролла меню
    requestAnimationFrame(()=>{
      const nav = document.querySelector('.sidenav');
      if(nav && savedScroll > 0){
        nav.scrollTop = savedScroll;
      }
      // Сохраняем при скролле
      if(nav){
        nav.addEventListener('scroll', ()=>{
          window.__ASG_NAV_SCROLL__ = nav.scrollTop;
        }, {passive: true});
      }
      // Скроллим вверх только при смене маршрута (не при повторном рендере)
      const newMain = document.querySelector('.main');
      if (newMain && window.__ASG_LAST_ROUTE__ !== window.location.hash) {
        newMain.scrollTop = 0;
      }
      window.__ASG_LAST_ROUTE__ = window.location.hash;
    });
    
    // Сигнал для подсказок Мимира: лейаут готов
    window.dispatchEvent(new CustomEvent('asgard:layout-ready'));
  }

  // D-595: экспорт layout для страниц, которые перерисовывают себя сами
  // (office_academy, contracts, bonus_approval и др. читают window.layout).
  // Раньше присваивание было внутри placeholder(), которую никто не вызывал →
  // глобал не появлялся и refresh падал с «layout is not a function».
  window.layout = layout;

  async function pageWelcome(){
    if (shouldUseMobileV2Entry()) {
      await App.init();
      return;
    }
    // Public landing (no auth). Залогиненного не кидаем слепо на главную —
    // после F5/SW-reload hash мог схлопнуться в #/welcome; вернём последний экран.
    const auth = AsgardAuth.getAuth();
    if(auth && auth.user){
      let target = "#/home";
      try {
        const last = (window.AsgardRouter && AsgardRouter.peekLastRoute)
          ? AsgardRouter.peekLastRoute()
          : (localStorage.getItem("asgard_last_route") || "");
        if (last) target = last;
      } catch (_) {}
      if (location.hash !== target) location.hash = target;
      return;
    }

    // SVG Norse Emblem — Ægishjálmur (Helm of Awe)
    const emblemSVG = `
      <svg viewBox="0 0 300 300" class="norse-emblem" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <radialGradient id="emblemGlow">
            <stop offset="0%" stop-color="#fbbf24" stop-opacity="0.2"/>
            <stop offset="70%" stop-color="#fbbf24" stop-opacity="0.05"/>
            <stop offset="100%" stop-color="#fbbf24" stop-opacity="0"/>
          </radialGradient>
          <linearGradient id="goldGrad" x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stop-color="#fde68a"/>
            <stop offset="50%" stop-color="#fbbf24"/>
            <stop offset="100%" stop-color="#b45309"/>
          </linearGradient>
          <!-- Stave template for Ægishjálmur -->
          <g id="aegisStave" stroke="url(#goldGrad)" fill="none" stroke-linecap="round">
            <line x1="0" y1="0" x2="0" y2="-88" stroke-width="2.5"/>
            <line x1="0" y1="-88" x2="-11" y2="-74" stroke-width="2"/>
            <line x1="0" y1="-88" x2="11" y2="-74" stroke-width="2"/>
            <line x1="-13" y1="-50" x2="13" y2="-50" stroke-width="2"/>
            <line x1="-13" y1="-50" x2="-19" y2="-62" stroke-width="1.5"/>
            <line x1="13" y1="-50" x2="19" y2="-62" stroke-width="1.5"/>
            <line x1="-8" y1="-30" x2="8" y2="-30" stroke-width="1.5"/>
          </g>
          <path id="runeRingPath" d="M150,150 m-115,0 a115,115 0 1,1 230,0 a115,115 0 1,1 -230,0" fill="none"/>
        </defs>
        <!-- Glow -->
        <circle cx="150" cy="150" r="148" fill="url(#emblemGlow)"/>
        <!-- Outer rings -->
        <circle cx="150" cy="150" r="132" stroke="url(#goldGrad)" stroke-width="1.5" fill="none" opacity="0.3"/>
        <circle cx="150" cy="150" r="127" stroke="url(#goldGrad)" stroke-width="0.5" fill="none" opacity="0.15"/>
        <!-- Rune ring (rotating via CSS) -->
        <g class="rune-ring">
          <text fill="#fbbf24" font-size="11" opacity="0.35" letter-spacing="3">
            <textPath href="#runeRingPath">ᚠ ᚢ ᚦ ᚨ ᚱ ᚲ ᚷ ᚹ ᚺ ᚾ ᛁ ᛃ ᛇ ᛈ ᛉ ᛊ ᛏ ᛒ ᛖ ᛗ ᛚ ᛜ ᛞ ᛟ</textPath>
          </text>
        </g>
        <!-- Ægishjálmur — 8 staves -->
        <use href="#aegisStave" transform="translate(150,150) rotate(0)"/>
        <use href="#aegisStave" transform="translate(150,150) rotate(45)"/>
        <use href="#aegisStave" transform="translate(150,150) rotate(90)"/>
        <use href="#aegisStave" transform="translate(150,150) rotate(135)"/>
        <use href="#aegisStave" transform="translate(150,150) rotate(180)"/>
        <use href="#aegisStave" transform="translate(150,150) rotate(225)"/>
        <use href="#aegisStave" transform="translate(150,150) rotate(270)"/>
        <use href="#aegisStave" transform="translate(150,150) rotate(315)"/>
        <!-- Center -->
        <circle cx="150" cy="150" r="8" fill="url(#goldGrad)" opacity="0.7"/>
        <circle cx="150" cy="150" r="13" stroke="url(#goldGrad)" stroke-width="1.5" fill="none" opacity="0.4"/>
        <!-- Cardinal dots -->
        <circle cx="150" cy="14" r="3" fill="#fbbf24" opacity="0.5"/>
        <circle cx="286" cy="150" r="3" fill="#fbbf24" opacity="0.5"/>
        <circle cx="150" cy="286" r="3" fill="#fbbf24" opacity="0.5"/>
        <circle cx="14" cy="150" r="3" fill="#fbbf24" opacity="0.5"/>
      </svg>
    `;

    // Generate floating rune particles
    const RUNE_CHARS = ['ᚠ','ᚢ','ᚦ','ᚨ','ᚱ','ᚲ','ᚷ','ᚹ','ᚺ','ᚾ','ᛁ','ᛃ','ᛇ','ᛈ','ᛉ','ᛊ','ᛏ','ᛒ','ᛖ','ᛗ','ᛚ','ᛟ'];
    let runeParticlesHTML = '<div class="rune-particles" aria-hidden="true">';
    for (let i = 0; i < 14; i++) {
      const ch = RUNE_CHARS[i % RUNE_CHARS.length];
      const left = 5 + Math.round((i / 14) * 90);
      const delay = (i * 0.7).toFixed(1);
      const dur = (7 + (i % 5) * 1.5).toFixed(1);
      runeParticlesHTML += `<span class="rune-particle" style="left:${left}%;animation-delay:${delay}s;animation-duration:${dur}s">${ch}</span>`;
    }
    runeParticlesHTML += '</div>';

    // Полностраничный Welcome без sidebar
    const appEl = $("#app");
    if (!appEl) {
      console.warn("[pageWelcome] #app element not found, skipping render");
      return;
    }
    appEl.innerHTML = `
      <div class="welcome-page">
        <div class="welcome-bg">
          <div class="aurora aurora-1"></div>
          <div class="aurora aurora-2"></div>
          <div class="aurora aurora-3"></div>
          <div class="welcome-stars"></div>
        </div>
        ${runeParticlesHTML}

        <div class="welcome-content">
          <div class="welcome-header">
            <div class="welcome-logo-wrap">
              <img src="${ASSETS_BASE}img/logo.png" alt="АСГАРД" class="welcome-logo" onerror="this.style.display='none'"/>
              <div class="welcome-logo-ring"></div>
            </div>
            <div class="welcome-brand">
              <div class="welcome-title">АСГАРД‑СЕРВИС</div>
              <div class="welcome-subtitle">Управляй. Контролируй. Побеждай.</div>
              <div class="welcome-runes">ᚠᚢᚦᚨᚱᚲ • CRM SYSTEM</div>
            </div>
          </div>

          <div class="welcome-emblem">
            ${emblemSVG}
          </div>

          <div class="welcome-motto">
            «Сталь и порядок. Пусть каждый день приносит добычу.»
          </div>

          <div class="welcome-desc">
            <span class="welcome-desc-item">&#9670; Порядок в делах</span>
            <span class="welcome-desc-sep">•</span>
            <span class="welcome-desc-item">&#9670; Честный счёт</span>
            <span class="welcome-desc-sep">•</span>
            <span class="welcome-desc-item">&#9670; Быстрые решения</span>
          </div>

          <div class="welcome-actions" id="welcomeActions">
            <button class="btn welcome-btn" id="btnShowLogin" type="button" style="touch-action:manipulation;-webkit-tap-highlight-color:transparent;user-select:none;position:relative;z-index:10">
              <span class="welcome-btn-text">Войти</span>
              <span class="welcome-btn-glow"></span>
            </button>
          </div>

          <!-- Биометрический вход (Phase 3) -->
          <div id="biometricLoginContainer" style="display:none"></div>

          <!-- Форма входа: Шаг 1 — логин/пароль -->
          <div class="welcome-form" id="loginForm" style="display:none">
            <div class="welcome-form-title">Вход в Асгард</div>
            <div class="welcome-form-fields">
              <div class="field">
                <label for="w_login">Логин</label>
                <input id="w_login" name="login" placeholder="Введите логин" autocomplete="username"/>
              </div>
              <div class="field">
                <label for="w_pass">Пароль</label>
                <input id="w_pass" name="password" type="password" placeholder="Введите пароль" autocomplete="current-password"/>
              </div>
              <div class="field-row">
                <label class="checkbox-label">
                  <input id="w_remember" type="checkbox"/>
                  <span>Запомнить меня</span>
                </label>
              </div>
            </div>
            <div class="welcome-form-actions">
              <button class="btn" id="btnDoLogin">Далее</button>
              <button class="btn ghost" id="btnBackToWelcome">Назад</button>
            </div>
          </div>

          <!-- Форма: Шаг 2 — ввод PIN (виртуальная клавиатура) -->
          <div class="welcome-form" id="pinForm" style="display:none">
            <div class="welcome-form-title" style="margin-bottom:4px">Введите PIN</div>
            <div class="welcome-form-subtitle" id="pinUserName" style="margin-bottom:12px"></div>
            <div id="pinKeypadContainer" style="display:flex;flex-direction:column;align-items:center"></div>
            <div style="margin-top:12px;text-align:center">
              <button class="btn ghost" id="btnBackToLogin" style="font-size:13px">Назад к логину</button>
            </div>
          </div>

          <!-- Форма: Первый вход — смена пароля + PIN -->
          <div class="welcome-form" id="setupForm" style="display:none">
            <div class="welcome-form-title">Первый вход</div>
            <div class="welcome-form-subtitle" id="setupUserName"></div>
            <div class="help" style="margin-bottom:16px; color:var(--muted); text-align:center">
              Создайте новый пароль и PIN-код для защиты вашего аккаунта
            </div>
            <div class="welcome-form-fields">
              <div class="field">
                <label for="s_pass">Новый пароль (мин. 6 символов)</label>
                <input id="s_pass" name="new_password" type="password" placeholder="Придумайте надёжный пароль" autocomplete="new-password"/>
              </div>
              <div class="field">
                <label for="s_pass2">Повторите пароль</label>
                <input id="s_pass2" name="confirm_password" type="password" placeholder="Повторите пароль" autocomplete="new-password"/>
              </div>
              <div class="field" style="text-align:center">
                <label style="display:block;margin-bottom:8px">PIN-код (4 цифры)</label>
                <input id="s_pin" type="hidden" value=""/>
                <div id="setupPinKeypadContainer" style="display:flex;flex-direction:column;align-items:center"></div>
              </div>
            </div>
            <div class="welcome-form-actions">
              <button class="btn" id="btnSetupCredentials">Сохранить и войти</button>
            </div>
          </div>

          <div class="welcome-footer">
            <div class="welcome-runes-bottom">ᚠᚹ Сей сайт выкован для АСГАРД‑СЕРВИС ᚹᚠ</div>
          </div>
        </div>
      </div>
    `;

    // State для многошагового входа
    let loginState = { userId: null, userName: null, remember: false };

    // Обработчики
    const loginForm = $("#loginForm");
    const pinForm = $("#pinForm");
    const setupForm = $("#setupForm");
    const welcomeActions = $("#welcomeActions");
    const welcomePage = appEl.querySelector(".welcome-page");

    function setAuthMode(on){
      if (welcomePage) welcomePage.classList.toggle("is-auth", !!on);
    }

    function showLogin(){
      setAuthMode(true);
      welcomeActions.style.display = "none";
      pinForm.style.display = "none";
      setupForm.style.display = "none";
      loginForm.style.display = "block";
      setTimeout(()=>$("#w_login")?.focus(), 100);

      // Show biometric login button if available (Phase 3)
      (async function(){
        try {
          if (window.AsgardWebAuthn && await AsgardWebAuthn.isSupported() && AsgardWebAuthn.getLastUsername()) {
            var bCont = document.getElementById('biometricLoginContainer');
            if (bCont) { bCont.style.display = 'block'; AsgardWebAuthn.renderLoginButton('biometricLoginContainer'); }
          }
        } catch(e){}
      })();
    }

    var _loginPinKeypad = null;
    function showPin(){
      setAuthMode(true);
      welcomeActions.style.display = "none";
      loginForm.style.display = "none";
      setupForm.style.display = "none";
      pinForm.style.display = "block";
      $("#pinUserName").textContent = loginState.userName || "";
      /* Виртуальная клавиатура */
      var container = $("#pinKeypadContainer");
      if (container && window.AsgardSessionGuard && AsgardSessionGuard.createPinKeypad) {
        if (_loginPinKeypad) _loginPinKeypad.destroy();
        var hasBio = false;
        try {
          if (window.AsgardWebAuthn && AsgardWebAuthn.isSupported) {
            var r = AsgardWebAuthn.isSupported();
            if (r && typeof r.then === "function") {
              r.then(function(ok){ if(ok && _loginPinKeypad) { /* TODO: refresh with bio */ } });
            } else { hasBio = !!r; }
          }
        } catch(e){}
        _loginPinKeypad = AsgardSessionGuard.createPinKeypad(container, {
          showBiometric: hasBio,
          onComplete: function(pin, ctrl) {
            /* PIN передан напрямую */
            verifyPinVirtual(pin, ctrl);
          },
          onBiometric: function() {
            tryLoginBiometric();
          }
        });
      }
    }

var _setupPinKeypad = null;
    var _setupPinValue = "";
    function showSetup(){
      setAuthMode(true);
      welcomeActions.style.display = "none";
      loginForm.style.display = "none";
      pinForm.style.display = "none";
      setupForm.style.display = "block";
      $("#setupUserName").textContent = loginState.userName || "";
      setTimeout(function(){ var sp = $("#s_pass"); if(sp) sp.focus(); }, 100);
      /* Virtual PIN keypad for setup */
      var container = $("#setupPinKeypadContainer");
      if (container && window.AsgardSessionGuard && AsgardSessionGuard.createPinKeypad) {
        if (_setupPinKeypad) _setupPinKeypad.destroy();
        _setupPinValue = "";
        _setupPinKeypad = AsgardSessionGuard.createPinKeypad(container, {
          showBiometric: false,
          onComplete: function(pin, ctrl) {
            _setupPinValue = pin;
            var si = $("#s_pin"); if(si) si.value = pin;
            ctrl.success();
            if (_setupPinKeypad) _setupPinKeypad.setHint("PIN установлен");
          }
        });
      }
    }

    function showWelcome(){
      setAuthMode(false);
      loginForm.style.display = "none";
      pinForm.style.display = "none";
      setupForm.style.display = "none";
      welcomeActions.style.display = "flex";
      loginState = { userId: null, userName: null, remember: false };
    }

    // Используем глобальную addMobileClick для мобильной совместимости
    const btnShowLogin = $("#btnShowLogin");
    if (btnShowLogin) {
      addMobileClick(btnShowLogin, showLogin);
      // Direct onclick as fallback for mobile
      btnShowLogin.onclick = function(e) { e.preventDefault(); showLogin(); };
    }
    addMobileClick($("#btnBackToWelcome"), showWelcome);
    addMobileClick($("#btnBackToLogin"), showLogin);

    // Шаг 1: проверка логина/пароля
    async function doLogin(){
      const login = $("#w_login")?.value?.trim()||"";
      const pass = $("#w_pass")?.value||"";
      const remember = $("#w_remember").checked;
      if(!login || !pass){ toast("Ошибка","Заполните логин и пароль","err"); return; }

      try{
        const result = await AsgardAuth.loginStep1({login, password:pass});
        loginState.userId = result.userId;
        loginState.userName = result.userName;
        loginState.login = login;
        loginState.remember = remember;

        if(result.status === 'ok'){
          // Успешный вход - показываем loading screen
          await showLoadingScreen();
          return;
        } else if(result.status === 'need_setup'){
          // Первый вход - нужно сменить пароль и установить PIN
          showSetup();
        } else if(result.status === 'need_pin'){
          // Обычный вход - нужен PIN
          showPin();
        }
      }catch(e){
        toast("Ошибка", e.message||"Неверный логин или пароль", "err");
      }
    }
    addMobileClick($("#btnDoLogin"), doLogin);

    // Enter для логина
    ["w_login","w_pass"].forEach(id=>{
      const el = $("#"+id);
      if(el) el.addEventListener("keydown", (e)=>{ if(e.key==="Enter") $("#btnDoLogin").click(); });
    });

    // Шаг 2a: ввод PIN (через виртуальную клавиатуру)
    async function verifyPinVirtual(pin, ctrl){
      if(!pin || pin.length !== 4){ if(ctrl) ctrl.error("Введите 4 цифры"); return; }
      try{
        await AsgardAuth.verifyPin({
          userId: loginState.userId,
          pin: pin,
          remember: loginState.remember
        });
        if(ctrl) ctrl.success();
        await showLoadingScreen();
      }catch(e){
        if(ctrl) ctrl.error(e.message||"Неверный PIN");
        else toast("Ошибка", e.message||"Неверный PIN", "err");
      }
    }

    async function tryLoginBiometric(){
      if (!window.AsgardWebAuthn || !AsgardWebAuthn.loginWithBiometric) return;
      try {
        var username = loginState.login || localStorage.getItem("asgard_last_login") || "";
        if (!username) { toast("Ошибка", "Не удалось определить логин", "err"); return; }
        await AsgardWebAuthn.loginWithBiometric(username);
        await showLoadingScreen();
      } catch(e) {
        console.log("[Biometric] suppressed error:", e.message); /* silent — no toast */
        if(_loginPinKeypad) _loginPinKeypad.setHint("Используйте ПИН-код", true);
      }
    }

    // Шаг 2b: первый вход - установка пароля и PIN
    async function setupCredentials(){
      const pass1 = $("#s_pass")?.value||"";
      const pass2 = $("#s_pass2")?.value||"";
      const pin = _setupPinValue || $("#s_pin")?.value || "";

      if(!pass1 || pass1.length < 6){ toast("Ошибка","Пароль минимум 6 символов","err"); return; }
      if(pass1 !== pass2){ toast("Ошибка","Пароли не совпадают","err"); return; }
      if(!pin || !/^\d{4}$/.test(pin)){ toast("Ошибка","PIN должен быть 4 цифры","err"); return; }

      try{
        await AsgardAuth.setupCredentials({
          userId: loginState.userId,
          newPassword: pass1,
          pin: pin
        });
        await showLoadingScreen();
      }catch(e){
        toast("Ошибка", e.message||"Не удалось сохранить", "err");
      }
    }
    addMobileClick($("#btnSetupCredentials"), setupCredentials);
  }

  // Загрузочный экран после успешного входа
  async function showLoadingScreen(){
    hideSplashScreen();
    // v8.8.5a: centered loading overlay on document.body
    var overlay = document.createElement('div');
    overlay.id = 'asgard-loading-overlay';
    overlay.className = 'loading-screen';
    overlay.style.background = 'linear-gradient(135deg, var(--bg1) 0%, var(--bg2) 50%, var(--bg3) 100%)';
    var q = LOADING_QUOTES[Math.floor(Math.random() * LOADING_QUOTES.length)];
    overlay.innerHTML = '<div style="text-align:center;padding:20px;">'
      + '<img src="' + ASSETS_BASE + 'img/logo.png" style="width:80px;height:80px;border-radius:20px;margin-bottom:24px;animation:none;" onerror="this.style.display=\'none\'">'
      + '<div style="position:relative;width:60px;height:60px;margin:0 auto 24px;">'
      + '<div style="position:absolute;inset:0;border:3px solid var(--brd);border-top-color:#e2b340;border-radius:50%;animation:spin 1s linear infinite;"></div>'
      + '<div style="position:absolute;inset:6px;border:3px solid var(--brd);border-bottom-color:#4fc3f7;border-radius:50%;animation:spin 1.5s linear infinite reverse;"></div>'
      + '</div>'
      + '<div style="color:var(--t2);font-size:13px;max-width:260px;line-height:1.5;font-style:italic;">' + esc(q) + '</div>'
      + '<div style="margin-top:16px;color:var(--t3);font-size:11px;letter-spacing:3px;">ASGARD</div>'
      + '</div>';
    document.body.appendChild(overlay);
    if (!document.getElementById('asgard-loading-keyframes')) {
      var st = document.createElement('style');
      st.id = 'asgard-loading-keyframes';
      st.textContent = '@keyframes spin{to{transform:rotate(360deg)}}@keyframes pulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:0.7;transform:scale(0.95)}}';
      document.head.appendChild(st);
    }
    await new Promise(function(resolve){ setTimeout(resolve, 600); }); /* perf fix: was 2500ms */
    var ov = document.getElementById('asgard-loading-overlay');
    if (ov) ov.remove();
    // Баннер привязки ФИО из СКУД — ДО гейта присутствия.
    // showPresenceGate() ждёт, пока сотрудник ответит, и блокирует выполнение:
    // всё, что стоит после него, до ответа не запускается. Баннер должен
    // появиться сразу после входа, поэтому монтируем раньше.
    try {
      if (window.AsgardSkudBanner) {
        var _bs = AsgardAuth.getAuth();
        if (_bs && _bs.user) AsgardSkudBanner.mount({ auth: _bs });
      }
    } catch(e) {}
    // ГЕЙТ присутствия: офисный сотрудник должен отметить «где я сегодня», иначе СРМ заблокирован
    try { await showPresenceGate(); } catch(e) { console.warn("[PresenceGate] error:", e); }
    // Deep link: вернуть на сохранённый URL после логина (или последний экран до вылета)
    var returnUrl = sessionStorage.getItem('asgard_return_url');
    if (returnUrl) sessionStorage.removeItem('asgard_return_url');
    if (!returnUrl && window.AsgardRouter && AsgardRouter.peekLastRoute) {
      try { returnUrl = AsgardRouter.peekLastRoute(); } catch (e) { returnUrl = ""; }
    }
    if (!returnUrl) {
      try { returnUrl = localStorage.getItem("asgard_last_route") || ""; } catch (e) { returnUrl = ""; }
    }
    if (returnUrl && window.AsgardRouter && AsgardRouter.isPersistableHash && !AsgardRouter.isPersistableHash(returnUrl)) {
      returnUrl = "";
    }
    location.hash = returnUrl || "#/home";
    // Post-login init
    try {
      if (loginState.login && window.AsgardWebAuthn) {
        AsgardWebAuthn.saveLastUsername(loginState.login);
      }
    } catch(e) {}
    try { if (window.AsgardPush) AsgardPush.init(); } catch(e) {}
    try { if (window.AsgardWebAuthn) AsgardWebAuthn.showRegistrationPrompt(); } catch(e) {}
    try { if (window.AsgardSessionGuard) AsgardSessionGuard.init(); } catch(e) { console.warn("[SessionGuard] init error:", e); }
    try {
      if (window.AsgardBirthdayGreet) {
        setTimeout(function () {
          try { AsgardBirthdayGreet.maybeShow(); } catch (e) {}
        }, 1600);
      }
    } catch (e) {}
  }

  // ─── ГЕЙТ присутствия: недельная отметка (премиальный экран) ───────────────
  // Заказчик (18.10.2026): сотрудник заполняет РАБОЧУЮ НЕДЕЛЮ (пн–пт) целиком.
  // UI — отдельный компонент public/assets/js/presence_week.js (кастомные селекты,
  // SVG-иконки, токены темы). Контракт API прежний: GET/POST /api/daily-presence/week.
  // ─── ГЕЙТ присутствия: ДВА уровня, строго по порядку ─────────────────────
  // 1) НЕДЕЛЬНЫЙ (presence_week.js) — раскладка пн–пт на неделю вперёд.
  //    Спрашиваем раз в неделю, если неделя ещё не заполнена.
  // 2) ДНЕВНОЙ (presence_day.js) — «где ты сегодня» + сверка с табелем.
  //    Спрашиваем каждый день, но НЕ повторно в тот же день: компонент сам
  //    читает GET /today и молчит, если на сегодня отметка уже есть. Поэтому
  //    после заполнения недели (где сегодняшний день отмечен) окно дня не
  //    появится — а если сегодняшний день оставили пустым, появится.
  //    Это исключает «два раза про одно и то же» (заказчик, 21.10.2026).
  // Оба — fail-open: если сеть/модуль недоступны, вход не блокируем.
  async function showPresenceGate(){
    var auth = (window.AsgardAuth && AsgardAuth.getAuth) ? AsgardAuth.getAuth() : null;
    if (!auth || !auth.token) return;

    // 1. Неделя — первым делом.
    if (window.AsgardPresenceWeek && AsgardPresenceWeek.mount) {
      try { await AsgardPresenceWeek.mount({ auth: auth }); }
      catch (e) { console.warn('[PresenceGate/week] error:', e); }
    }

    // 2. День — компонент сам проверит /today: если сегодня уже отмечено
    //    (в том числе только что в неделе), окно не покажется.
    if (window.AsgardPresenceDay && AsgardPresenceDay.mount) {
      try { await AsgardPresenceDay.mount({ auth: auth }); }
      catch (e) { console.warn('[PresenceGate/day] error:', e); }
    }
  }


  async function backupModal(){
    const html = `
      <div class="help">Экспорт и импорт работают внутри браузера. Это способ переносить данные между ПК (вручную).</div>
      <hr class="hr"/>
      <div style="display:flex; gap:10px; flex-wrap:wrap">
        <button class="btn" id="btnExport">Скачать экспорт</button>
        <button class="btn ghost" id="btnImport">Импорт</button>
      </div>
      <div class="hr"></div>
      <input type="file" id="importFile" accept="application/json"/>
      <div class="help" style="margin-top:8px">Импорт восстановит данные из резервной копии.</div>
    `;
    showModal("Резервное копирование", html);

    $("#btnExport").addEventListener("click", async ()=>{
      const payload = await AsgardDB.exportJSON();
      const blob = new Blob([JSON.stringify(payload,null,2)], {type:"application/json"});
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href=url;
      a.download=`asgard_crm_backup_${new Date().toISOString().slice(0,10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      toast("Экспорт","Файл скачан");
    });

    $("#btnImport").addEventListener("click", async ()=>{
      const f=$("#importFile").files[0];
      if(!f){ toast("Импорт","Выберите файл", "err"); return; }
      let payload=null;
      try{ payload=JSON.parse(await f.text()); }catch(_){ toast("Импорт","Некорректный JSON","err"); return; }
      await AsgardDB.importJSON(payload,{wipe:true});
      toast("Импорт","Данные восстановлены. Перезагрузите страницу.");
    });
  }

  function shouldUseMobileV2Entry() {
    // Mobile v3 takes over completely
    if (window.ASGARD_FLAGS?.MOBILE_V3_ENABLED === true) return false;
    const _isMobile = window.innerWidth <= 768 ||
      (window.innerWidth <= 1024 && window.innerHeight <= 500 &&
       window.matchMedia('(orientation: landscape) and (hover: none)').matches);
    return MOBILE_V2_ENABLED && _isMobile && window.App && window.M && window.DS;
  }

  async function pageLogin(){
    if (shouldUseMobileV2Entry()) {
      await App.init();
      return;
    }
    // Redirect to welcome if not logged in - main entry point is now welcome page
    const s = AsgardAuth.getSession();
    if(!s || !s.user_id){
      location.hash = "#/welcome";
      return;
    }
    // If already logged in — deep link / last route / home
    var returnUrl = sessionStorage.getItem('asgard_return_url');
    if (returnUrl) sessionStorage.removeItem('asgard_return_url');
    if (!returnUrl && window.AsgardRouter && AsgardRouter.peekLastRoute) {
      try { returnUrl = AsgardRouter.peekLastRoute(); } catch (e) { returnUrl = ""; }
    }
    location.hash = returnUrl || "#/home";
  }

  async function pageRegister(){
    if (shouldUseMobileV2Entry()) {
      await App.init();
      return;
    }
    // Redirect to welcome - registration is now on welcome page
    location.hash = "#/welcome";
  }

  async function pageHome(){
    const auth=await AsgardAuth.requireUser();
    if(!auth){
      if (location.hash && location.hash !== '#/login' && location.hash !== '#/' && location.hash !== '#/home') {
        sessionStorage.setItem('asgard_return_url', location.hash);
      }
      location.hash="#/login"; return;
    }

    // Делегируем рендер в AsgardCustomDashboard
    if (window.AsgardCustomDashboard) {
      await AsgardCustomDashboard.render({
        layout: async (html, opts) => {
          await layout(html, { title: opts?.title || "Главная" });
        },
        title: "Главная"
      });
    } else {
      // Fallback если custom_dashboard не загружен
      await layout('<div class="panel"><h2>Загрузка дашборда...</h2></div>', { title: "Главная" });
    }
  }

  /* ── Old pageHome removed — delegated to AsgardCustomDashboard ── */
  async function _pageHome_LEGACY_UNUSED(){ /* dead code — kept for reference */
    const user=null;
    const sagas = [
      "План — щит. Факт — сталь.",
      "Срок не ждёт. Действие решает.",
      "Казна любит порядок — держи цифры честными.",
      "Клятва дана — доведи дело до конца.",
      "Время — клинок. Береги его."
    ];
    const saga = sagas[Math.floor(Math.random()*sagas.length)];

    // Viking greetings based on time of day
    const hour = new Date().getHours();
    const vikingGreetings = {
      morning: [ // 6-12
        "Вель комен, {name}! Солнце встаёт — и твоя слава.",
        "Хайль, {name}! Утро несёт новые битвы.",
        "Слава Одину, {name} здесь! Да будет день богатым.",
        "Восход приветствует тебя, {name}! К делам!"
      ],
      day: [ // 12-18
        "Хайль, воин {name}! Путь до Вальгаллы идёт через дела.",
        "Тор благословляет, {name}! Продолжай свой поход.",
        "Дружина сильна, {name} на посту! За работу.",
        "{name}, день в разгаре — время крепить славу!"
      ],
      evening: [ // 18-22
        "Вечер, {name}! Время считать добычу дня.",
        "Хайль, {name}! Сумерки близки, но дела не ждут.",
        "{name}, закат зовёт — заверши начатое.",
        "Валькирии поют, {name}. Заканчивай достойно."
      ],
      night: [ // 22-6
        "Поздний час, {name}! Истинные воины не спят.",
        "Ночь тиха, {name}. Время для мудрых решений.",
        "{name} бодрствует! Один тоже не дремлет.",
        "Звёзды смотрят, {name}. Работай во славу!"
      ]
    };

    let greetingPool;
    if (hour >= 6 && hour < 12) greetingPool = vikingGreetings.morning;
    else if (hour >= 12 && hour < 18) greetingPool = vikingGreetings.day;
    else if (hour >= 18 && hour < 22) greetingPool = vikingGreetings.evening;
    else greetingPool = vikingGreetings.night;

    const vikingGreeting = greetingPool[Math.floor(Math.random() * greetingPool.length)]
      .replace('{name}', (window.AsgardPersonName ? AsgardPersonName.namePatronymic(user.name, user.patronymic) : user.name) || user.login);

    const tenders=await AsgardDB.all("tenders");
    const works=await AsgardDB.all("works");
    const estimates=await AsgardDB.all("estimates");

    const fmtRub = (v) => (AsgardUI.moneyRub || AsgardMoney.formatMoney)(v);
    const today = new Date();
    const dayMs = 24*60*60*1000;

    const myTenders = (user.role==="PM") ? tenders.filter(t=>t.responsible_pm_id===user.id) : tenders;
    const myWorks = (user.role==="PM") ? works.filter(w=>w.pm_id===user.id) : works;
    const myEstimates = (user.role==="PM") ? estimates.filter(e=>e.pm_id===user.id) : estimates;

    // PM KPI (по завершённым контрактам)
    let pmProfit=0, pmRevenue=0, pmDone=0, pmProfitPerDay=null;
    if(user.role==="PM"){
      const done = (myWorks||[]).filter(w=>String(w.work_status||"")==="Работы сдали");
      pmDone = done.length;
      for(const w of done){
        const cv = Number(w.contract_value||0);
        const cost = (w.cost_fact!=null && w.cost_fact!=='') ? Number(w.cost_fact||0) : Number(w.cost_plan||0);
        pmRevenue += cv;
        pmProfit += (cv - cost);
      }
      const emp = user.employment_date ? new Date(String(user.employment_date).slice(0,10)) : null;
      if(emp && !isNaN(emp.getTime())){
        const days = Math.max(1, Math.floor((today.getTime()-emp.getTime())/dayMs)+1);
        pmProfitPerDay = pmProfit / days;
      }
    }

    const portalsByRole = {
      TO: [ ['#/tenders','Тендеры'], ['#/mlsp-passes','МЛСП · пропуска'], ['#/calculator','ᚱ Калькулятор'], ['#/tasks','Задачи'], ['#/birthdays','ДР'], ['#/alerts','Уведомления'] ],
      PM: [ ['#/calculator','ᚱ Калькулятор'], ['#/pm-works','Работы'], ['#/payroll','Расчёты'], ['#/tasks','Задачи'], ['#/cash','Касса'], ['#/travel','Логистика'], ['#/gantt','<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px"><line x1="18" x2="18" y1="20" y2="10"/><line x1="12" x2="12" y1="20" y2="4"/><line x1="6" x2="6" y1="20" y2="14"/></svg> Гантт'], ['#/alerts','Уведомления'] ],
      DIRECTOR_COMM: [ ['#/dashboard','<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px"><line x1="18" x2="18" y1="20" y2="10"/><line x1="12" x2="12" y1="20" y2="4"/><line x1="6" x2="6" y1="20" y2="14"/></svg> Дашборд'], ['#/mlsp-passes','МЛСП · пропуска'], ['#/calculator','ᚱ Калькулятор'], ['#/big-screen','<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px"><rect width="20" height="15" x="2" y="7" rx="2" ry="2"/><polyline points="17 2 12 7 7 2"/></svg> Big Screen'], ['#/gantt','<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px"><line x1="18" x2="18" y1="20" y2="10"/><line x1="12" x2="12" y1="20" y2="4"/><line x1="6" x2="6" y1="20" y2="14"/></svg> Гантт'], ['#/approvals','Согласование'], ['#/payroll','Расчёты'], ['#/tasks-admin','Задачи'], ['#/finances','Деньги'], ['#/birthdays','ДР'] ],
      DIRECTOR_GEN: [ ['#/dashboard','<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px"><line x1="18" x2="18" y1="20" y2="10"/><line x1="12" x2="12" y1="20" y2="4"/><line x1="6" x2="6" y1="20" y2="14"/></svg> Дашборд'], ['#/mlsp-passes','МЛСП · пропуска'], ['#/calculator','ᚱ Калькулятор'], ['#/big-screen','<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px"><rect width="20" height="15" x="2" y="7" rx="2" ry="2"/><polyline points="17 2 12 7 7 2"/></svg> Big Screen'], ['#/gantt','<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px"><line x1="18" x2="18" y1="20" y2="10"/><line x1="12" x2="12" y1="20" y2="4"/><line x1="6" x2="6" y1="20" y2="14"/></svg> Гантт'], ['#/approvals','Согласование'], ['#/payroll','Расчёты'], ['#/tasks-admin','Задачи'], ['#/finances','Деньги'], ['#/birthdays','ДР'] ],
      DIRECTOR_DEV: [ ['#/dashboard','<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px"><line x1="18" x2="18" y1="20" y2="10"/><line x1="12" x2="12" y1="20" y2="4"/><line x1="6" x2="6" y1="20" y2="14"/></svg> Дашборд'], ['#/mlsp-passes','МЛСП · пропуска'], ['#/calculator','ᚱ Калькулятор'], ['#/big-screen','<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px"><rect width="20" height="15" x="2" y="7" rx="2" ry="2"/><polyline points="17 2 12 7 7 2"/></svg> Big Screen'], ['#/gantt','<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px"><line x1="18" x2="18" y1="20" y2="10"/><line x1="12" x2="12" y1="20" y2="4"/><line x1="6" x2="6" y1="20" y2="14"/></svg> Гантт'], ['#/approvals','Согласование'], ['#/payroll','Расчёты'], ['#/tasks-admin','Задачи'], ['#/finances','Деньги'], ['#/birthdays','ДР'] ],
      DIRECTOR: [ ['#/dashboard','<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px"><line x1="18" x2="18" y1="20" y2="10"/><line x1="12" x2="12" y1="20" y2="4"/><line x1="6" x2="6" y1="20" y2="14"/></svg> Дашборд'], ['#/calculator','ᚱ Калькулятор'], ['#/big-screen','<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px"><rect width="20" height="15" x="2" y="7" rx="2" ry="2"/><polyline points="17 2 12 7 7 2"/></svg> Big Screen'], ['#/gantt','<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px"><line x1="18" x2="18" y1="20" y2="10"/><line x1="12" x2="12" y1="20" y2="4"/><line x1="6" x2="6" y1="20" y2="14"/></svg> Гантт'], ['#/approvals','Согласование'], ['#/tasks-admin','Задачи'], ['#/finances','Деньги'], ['#/birthdays','ДР'] ],
      HR: [ ['#/personnel','Персонал'], ['#/tasks','Задачи'], ['#/travel','Логистика'], ['#/workers-schedule','График'], ['#/hr-rating','Рейтинг'], ['#/alerts','Уведомления'] ],
      PROC: [ ['#/procurement','Заявки'], ['#/timesheet','Табель'], ['#/birthdays','ДР'], ['#/alerts','Уведомления'] ],
      BUH: [ ['#/buh-registry','Реестр расходов'], ['#/timesheet','Табель'], ['#/tasks','Задачи'], ['#/finances','Деньги'], ['#/birthdays','ДР'], ['#/alerts','Уведомления'] ],
      OFFICE_MANAGER: [ ['#/cash','Касса'], ['#/office-expenses','Офис.расходы'], ['#/contracts','Договоры'], ['#/customers','Контрагенты'], ['#/tasks','Задачи'], ['#/travel','Логистика'], ['#/proxies','Доверенности'], ['#/correspondence','Корреспонденция'] ],
      ADMIN: [ ['#/dashboard','<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px"><line x1="18" x2="18" y1="20" y2="10"/><line x1="12" x2="12" y1="20" y2="4"/><line x1="6" x2="6" y1="20" y2="14"/></svg> Дашборд'], ['#/mlsp-passes','МЛСП · пропуска'], ['#/calculator','ᚱ Калькулятор'], ['#/big-screen','<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px"><rect width="20" height="15" x="2" y="7" rx="2" ry="2"/><polyline points="17 2 12 7 7 2"/></svg> Big Screen'], ['#/gantt','<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px"><line x1="18" x2="18" y1="20" y2="10"/><line x1="12" x2="12" y1="20" y2="4"/><line x1="6" x2="6" y1="20" y2="14"/></svg> Гантт'], ['#/user-requests','Пользователи'], ['#/finances','Деньги'], ['#/settings','Настройки'] ],
      // M15: Новые роли + M16: Big Screen
      HEAD_TO: [ ['#/tenders','Тендеры'], ['#/personnel','Дружина'], ['#/mlsp-passes','МЛСП · пропуска'], ['#/calculator','ᚱ Калькулятор'], ['#/big-screen','<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px"><rect width="20" height="15" x="2" y="7" rx="2" ry="2"/><polyline points="17 2 12 7 7 2"/></svg> Big Screen'], ['#/to-analytics','Аналитика отдела'], ['#/alerts','Уведомления'] ],
      HEAD_PM: [ ['#/all-works','Свод работ'], ['#/calculator','ᚱ Калькулятор'], ['#/big-screen','<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px"><rect width="20" height="15" x="2" y="7" rx="2" ry="2"/><polyline points="17 2 12 7 7 2"/></svg> Big Screen'], ['#/pm-analytics','Аналитика РП'], ['#/approvals','Согласование'], ['#/gantt','<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px"><line x1="18" x2="18" y1="20" y2="10"/><line x1="12" x2="12" y1="20" y2="4"/><line x1="6" x2="6" y1="20" y2="14"/></svg> Гантт'] ],
      CHIEF_ENGINEER: [ ['#/warehouse','Склад'], ['#/engineer-dashboard','Аналитика склада'], ['#/my-equipment','Моё оборудование'], ['#/alerts','Уведомления'] ],
      HR_MANAGER: [ ['#/personnel','Персонал'], ['#/calculator','ᚱ Калькулятор'], ['#/travel','Логистика'], ['#/workers-schedule','График'], ['#/permits','Допуски'], ['#/hr-rating','Рейтинг'] ]
    };
    const portals = portalsByRole[user.role] || portalsByRole.ADMIN;

    const pmBlock = (user.role!=="PM") ? "" : `
      <div class="card">
        <h3>Моя добыча (PM)</h3>
        <div class="help">Считается по завершённым работам (статус «Работы сдали»), прибыль = контракт − (факт если есть иначе план).</div>
        <div class="kpi" style="grid-template-columns:repeat(4,minmax(160px,1fr)); margin-top:10px">
          <div class="k"><div class="t">Завершено</div><div class="v">${pmDone}</div><div class="s">контрактов</div></div>
          <div class="k"><div class="t">Выручка</div><div class="v">${fmtRub(pmRevenue)}</div><div class="s">по контрактам</div></div>
          <div class="k"><div class="t">Прибыль</div><div class="v">${fmtRub(pmProfit)}</div><div class="s">чистая (упрощённо)</div></div>
          <div class="k"><div class="t">Прибыль/день</div><div class="v">${pmProfitPerDay==null?'—':fmtRub(Math.round(pmProfitPerDay))}</div><div class="s">от даты трудоустройства</div></div>
        </div>
      </div>
    `;

    // Виджет баланса кассы — у кого есть cash:read
    let cashWidgetHtml = "";
    if (window.AsgardAuth && AsgardAuth.hasPermission && AsgardAuth.hasPermission('cash', 'read')) {
      cashWidgetHtml = `
        <div class="card" id="cashBalanceWidget">
          <h3>Моя касса</h3>
          <div class="help">На руках · минус = свои · выписка во вкладке</div>
          <div id="cashBalanceData" style="margin-top:10px">
            <div class="text-center"><div class="spinner-border spinner-border-sm"></div> Загрузка...</div>
          </div>
          <div style="margin-top:10px;display:flex;gap:8px;flex-wrap:wrap">
            <button type="button" class="btn primary" id="homeQuickExpenseBtn">Списать</button>
            <a href="#/cash" class="btn ghost">Открыть кассу</a>
          </div>
        </div>
      `;
    }

    const body = `
      <div class="panel">
        <div class="row" style="justify-content:space-between; gap:12px; flex-wrap:wrap">
          <div>
            <div class="viking-greeting">
              <span class="rune-icon">ᛟ</span>
              <span class="greeting-text">${esc(vikingGreeting)}</span>
            </div>
            <div class="help" style="margin-top:4px">Роль: <b>${esc(user.role)}</b> · Логин: <b>${esc(user.login)}</b></div>
            <div class="saga-line" style="margin-top:8px"><span class="saga-badge">Сага дня</span> ${esc(saga)}</div>
          </div>
          <div class="row" style="gap:10px; flex-wrap:wrap">
            ${portals.map(p=>`<a class="btn" href="${p[0]}">${esc(p[1])}</a>`).join("")}
          </div>
        </div>
        <hr class="hr"/>
        <div class="kpi" style="grid-template-columns:repeat(4,minmax(160px,1fr))">
          <div class="k"><div class="t">Тендеров</div><div class="v">${tenders.length}</div><div class="s">в базе</div></div>
          <div class="k"><div class="t">Просчётов</div><div class="v">${estimates.length}</div><div class="s">версий</div></div>
          <div class="k"><div class="t">Работ</div><div class="v">${works.length}</div><div class="s">контрактов</div></div>
          <div class="k"><div class="t">Мои объекты</div><div class="v">${(user.role==='PM')?myWorks.length:myTenders.length}</div><div class="s">по роли</div></div>
        </div>
      </div>

      <div class="grid" style="margin-top:14px">
        ${pmBlock}
        ${cashWidgetHtml}

        <!-- Виджет задач от руководства -->
        <div class="card span-6" id="tasksWidget">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px">
            <h3 style="margin:0">Мои задачи</h3>
            <a href="#/tasks" class="btn" style="padding:4px 12px; font-size:12px">Все задачи</a>
          </div>
          <div id="tasksWidgetContent">
            <div class="text-center"><div class="spinner-border spinner-border-sm"></div> Загрузка...</div>
          </div>
        </div>

        <!-- Виджет Todo-список -->
        <div class="card span-6" id="todoWidget">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px">
            <h3 style="margin:0">Мой список дел</h3>
            <a href="#/tasks" class="btn" style="padding:4px 12px; font-size:12px">Открыть</a>
          </div>
          <div id="todoWidgetContent">
            <div class="text-center"><div class="spinner-border spinner-border-sm"></div> Загрузка...</div>
          </div>
        </div>

        <!-- Виджет допусков для HR/TO -->
        <div class="card span-6" id="permitsWidget" style="display:none">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px">
            <h3 style="margin:0">Допуски сотрудников</h3>
            <a href="#/permits" class="btn" style="padding:4px 12px; font-size:12px">Открыть</a>
          </div>
          <div id="permitsWidgetContent">
            <div class="text-center"><div class="spinner-border spinner-border-sm"></div> Загрузка...</div>
          </div>
        </div>

        <!-- Виджет встреч (Meet 3.0) -->
        <div class="card span-6" id="meetingsWidget">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px">
            <h3 style="margin:0"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px"><rect width="18" height="18" x="3" y="4" rx="2" ry="2"/><line x1="16" x2="16" y1="2" y2="6"/><line x1="8" x2="8" y1="2" y2="6"/><line x1="3" x2="21" y1="10" y2="10"/></svg> Ближайшие встречи</h3>
            <a href="#/calendar" class="btn" style="padding:4px 12px; font-size:12px">Все</a>
          </div>
          <div id="meetingsWidgetContent">
            <div class="text-center"><div class="spinner-border spinner-border-sm"></div> Загрузка...</div>
          </div>
        </div>

        <!-- Виджет телефонии -->
        <div class="card span-3"><h3>Телефон PBX</h3><p>Приём звонков — кнопка «Телефон» в шапке (WebRTC).</p></div>
        
        <!-- Виджет сканера чеков для PM -->
        ${user.role === 'PM' ? `
        <div class="card span-3">
          <h3><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px"><path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3"/></svg> Быстрый ввод расходов</h3>
          <p class="help">Сканируйте чеки камерой для автоматического добавления расходов по работам</p>
          <button class="btn primary" onclick="AsgardReceiptScanner.openScanner()" style="width:100%;margin-top:10px">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px"><path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3"/></svg> Сканировать чек
          </button>
        </div>
        ` : ''}
        
        <div class="card span-6">
          <h3>Порядок и дисциплина</h3>
          <p>Данные хранятся на сервере PostgreSQL.</p>
        </div>
        <div class="card span-6">
          <h3>Маршрут</h3>
          <p>Сроки → просчёт → согласование → контракт → рейтинг дружины. Все ключевые блоки доступны по меню слева.</p>
        </div>
      </div>
    `;
    await layout(body, {title:"Зал Ярла • Меню", rightBadges:[`Роль: ${user.role}`, `Логин: ${user.login}`]});
    
    if (window.AsgardPhoneUI && AsgardPhoneUI.init) {
      setTimeout(function () { AsgardPhoneUI.init(); }, 50);
    }

    // Баланс кассы — у всех с виджетом (cash:read). «Списать» — всем (D-457).
    if (document.getElementById('cashBalanceData')) {
      (async () => {
        try {
          const auth = AsgardAuth.getAuth();
          const resp = await fetch('/api/cash/my-balance', {
            headers: { 'Authorization': 'Bearer ' + (auth?.token || '') }
          });
          if (resp.ok) {
            const data = await resp.json();
            const formatMoney = (v) => (AsgardUI.moneyRub || AsgardMoney.formatMoney)(v);
            const spentLabel = user.role === 'HEAD_TO' ? 'Выплачено' : 'Потрачено';
            const spentVal = user.role === 'HEAD_TO' ? (data.cash_payouts_workers ?? data.spent) : data.spent;
            document.getElementById('cashBalanceData').innerHTML = `
              <div class="kpi" style="grid-template-columns:repeat(3,1fr)">
                <div class="k"><div class="t">На руках</div><div class="v" style="color:${data.balance > 0 ? 'var(--err-t)' : 'var(--ok-t)'}">${formatMoney(data.balance)}</div></div>
                <div class="k"><div class="t">Получено</div><div class="v">${formatMoney(data.issued)}</div></div>
                <div class="k"><div class="t">${spentLabel}</div><div class="v">${formatMoney(spentVal)}</div></div>
              </div>
              ${data.active_requests > 0 ? `<div class="help" style="margin-top:8px">${data.active_requests} заявок в работе</div>` : ''}
            `;
          } else {
            document.getElementById('cashBalanceData').innerHTML = '<div class="text-muted">Не удалось загрузить</div>';
          }
        } catch (e) {
          document.getElementById('cashBalanceData').innerHTML = '<div class="text-muted">Ошибка загрузки</div>';
        }
      })();
      document.getElementById('homeQuickExpenseBtn')?.addEventListener('click', () => {
        if (window.AsgardCashPage?.openQuickExpenseFromWidget) {
          AsgardCashPage.openQuickExpenseFromWidget();
        } else {
          location.hash = '#/cash?quickExpense=1';
        }
      });
    }

    // Загружаем виджет задач
    if (document.getElementById('tasksWidgetContent') && window.AsgardAuth && AsgardAuth.hasPermission && AsgardAuth.hasPermission('tasks', 'read')) {
      (async () => {
        try {
          const auth = AsgardAuth.getAuth();
          const resp = await fetch('/api/tasks/my', {
            headers: { 'Authorization': 'Bearer ' + (auth?.token || '') }
          });
          if (resp.ok) {
            const tasks = await resp.json();
            const activeTasks = tasks.filter(t => t.status !== 'done').slice(0, 4);
            if (activeTasks.length === 0) {
              document.getElementById('tasksWidgetContent').innerHTML = '<div class="text-muted">Нет активных задач</div>';
            } else {
              const priorityColors = {urgent: 'var(--err-t)', high: 'var(--orange)', normal: 'var(--info)', low: 'var(--t2)'};
              const statusLabels = {new: 'Новая', accepted: 'Принята', in_progress: 'В работе'};
              document.getElementById('tasksWidgetContent').innerHTML = activeTasks.map(t => {
                const deadlineStr = t.deadline ? AsgardUI.formatDate(t.deadline) : '';
                const isOverdue = t.deadline && new Date(t.deadline) < new Date();
                return `<div style="padding:12px 16px; margin-bottom:8px; background:rgba(42,59,102,.35); border-left:3px solid ${priorityColors[t.priority] || 'var(--info)'}; border-radius:6px">
                  <div style="font-weight:600">${esc(t.title)}</div>
                  <div style="font-size:12px; color:rgba(184,196,231,.85); margin-top:4px">
                    <span style="background:${priorityColors[t.priority] || 'var(--info)'}20; color:${priorityColors[t.priority] || 'var(--info)'}; border:1px solid ${priorityColors[t.priority] || 'var(--info)'}40; padding:2px 6px; border-radius:3px; font-size:10px">${statusLabels[t.status] || t.status}</span>
                    ${deadlineStr ? `<span style="margin-left:8px; ${isOverdue ? 'color:var(--err-t)' : ''}">${deadlineStr}</span>` : ''}
                  </div>
                </div>`;
              }).join('');
            }
          } else {
            document.getElementById('tasksWidgetContent').innerHTML = '<div class="text-muted">Не удалось загрузить</div>';
          }
        } catch (e) {
          document.getElementById('tasksWidgetContent').innerHTML = '<div class="text-muted">Ошибка загрузки</div>';
        }
      })();
    } else if (document.getElementById('tasksWidgetContent')) {
      document.getElementById('tasksWidgetContent').innerHTML = '<div class="text-muted">Нет доступа</div>';
    }

    // Загружаем виджет todo
    if (document.getElementById('todoWidgetContent') && window.AsgardAuth && AsgardAuth.hasPermission && AsgardAuth.hasPermission('tasks', 'read')) {
      (async () => {
        try {
          const auth = AsgardAuth.getAuth();
          const resp = await fetch('/api/tasks/todo', {
            headers: { 'Authorization': 'Bearer ' + (auth?.token || '') }
          });
          if (resp.status === 403) {
            document.getElementById('todoWidgetContent').innerHTML = '<div class="text-muted">Нет доступа</div>';
            return;
          }
          if (resp.ok) {
            const todos = await resp.json();
            const list = Array.isArray(todos) ? todos : (todos.items || todos.todos || []);
            const activeTodos = list.filter(t => !t.done).slice(0, 5);
            if (activeTodos.length === 0) {
              document.getElementById('todoWidgetContent').innerHTML = '<div class="text-muted">Список дел пуст</div>';
            } else {
              document.getElementById('todoWidgetContent').innerHTML = activeTodos.map(t =>
                `<div style="padding:12px 16px; margin-bottom:6px; background:rgba(42,59,102,.25); border-radius:4px; display:flex; align-items:center; gap:8px">
                  <span style="color:var(--info)">○</span>
                  <span>${esc(t.text)}</span>
                </div>`
              ).join('');
            }
          } else {
            document.getElementById('todoWidgetContent').innerHTML = '<div class="text-muted">Не удалось загрузить</div>';
          }
        } catch (e) {
          document.getElementById('todoWidgetContent').innerHTML = '<div class="text-muted">Ошибка загрузки</div>';
        }
      })();
    } else if (document.getElementById('todoWidgetContent')) {
      document.getElementById('todoWidgetContent').innerHTML = '<div class="text-muted">Нет доступа</div>';
    }

    // Загружаем виджет допусков для HR/TO/ADMIN
    if (document.getElementById('permitsWidget') && window.AsgardAuth && AsgardAuth.hasPermission && AsgardAuth.hasPermission('permits', 'read')) {
      const showWidget = ['HR', 'TO', 'ADMIN'].includes(user.role) || DIRECTOR_ROLES.includes(user.role);
      if (showWidget) {
        document.getElementById('permitsWidget').style.display = 'block';
        (async () => {
          try {
            const auth = AsgardAuth.getAuth();
            const resp = await fetch('/api/permits/stats', {
              headers: { 'Authorization': 'Bearer ' + (auth?.token || '') }
            });
            if (resp.ok) {
              const stats = await resp.json();
              if (stats.expired > 0 || stats.expiring_14 > 0 || stats.expiring_30 > 0) {
                document.getElementById('permitsWidgetContent').innerHTML = `
                  <div class="kpi" style="grid-template-columns:repeat(3,1fr); margin-top:8px">
                    <div class="k"><div class="t">Истекли</div><div class="v" style="color:var(--red)">${stats.expired || 0}</div></div>
                    <div class="k"><div class="t">14 дн.</div><div class="v" style="color:var(--amber)">${stats.expiring_14 || 0}</div></div>
                    <div class="k"><div class="t">30 дн.</div><div class="v" style="color:var(--yellow,var(--amber))">${stats.expiring_30 || 0}</div></div>
                  </div>
                `;
              } else {
                document.getElementById('permitsWidgetContent').innerHTML = '<div class="text-muted" style="color:var(--green)">Все допуски в норме</div>';
              }
            } else {
              document.getElementById('permitsWidgetContent').innerHTML = '<div class="text-muted">Не удалось загрузить</div>';
            }
          } catch (e) {
            document.getElementById('permitsWidgetContent').innerHTML = '<div class="text-muted">Ошибка загрузки</div>';
          }
        })();
      }
    }

    // Виджет встреч (Meet 3.0): тот же календарь, отдельного модуля совещаний больше нет
    if (document.getElementById('meetingsWidgetContent') && window.AsgardCalendarPage) {
      (async () => {
        try {
          const html = await AsgardCalendarPage.renderWidget();
          document.getElementById('meetingsWidgetContent').innerHTML = html;
        } catch (e) {
          document.getElementById('meetingsWidgetContent').innerHTML = '<div class="text-muted">Ошибка загрузки</div>';
        }
      })();
    }
  }

  // ── «Страница на ремонте»: скрытые страницы (ключ = хэш-роут без слэша) ─────
  // Их нет в левом меню, а ЛЮБОЙ прямой переход закрыт баннером ниже.
  const MAINTENANCE_PAGES = {
    'gamification-admin':  'Управление геймификацией',
    'preview-calc-report': 'Превью модалки просчёта',
    'tenderguru-settings': 'Настройки TenderGuru',
    'pm-consents':         'Согласия РП',
    'estimate-report':     'Отчёт просчёта',
    'kpi-money':           'Аналитика Ярла • Деньги',
    'field-tariffs':       'Тарифная сетка • Поле',
    'mango':               'Настройки телефонии Mango',
    'reminders':           'Напоминания',
    'payment-invoices':    'Счета на оплату',
    'command-map-flat':    'Гео-карта'
  };
  function routeKey(route){
    return String(route || '').replace(/^\/+/, '').split('?')[0].split('/')[0];
  }
  function isMaintenance(route){
    return Object.prototype.hasOwnProperty.call(MAINTENANCE_PAGES, routeKey(route));
  }

  // ── Скрыто у ВСЕХ, КРОМЕ администратора (19.10.2026) ────────────────────────
  // В левом меню не показывается никому, кроме ADMIN; прямой переход для
  // не-админов закрыт баннером. Админ видит и меню, и страницы как обычно.
  const ADMIN_ONLY_HIDDEN = {
    'my-dashboard':        'Мой дашборд',
    'bonus-approval':      'Согласование премий',
    'gantt-calcs':         'Гантт: Просчёты',
    'kanban':              'Канбан-доска',
    'one-time-pay':        'Разовые оплаты',
    'pass-requests':       'Заявки на пропуск',
    'training':            'Обучение',
    'all-works':           'Свод Контрактов',
    'tasks-admin':         'Управление задачами',
    'collections':         'Подборки Дружины',
    'hr-requests':         'Заявки персонала',
    'permit-applications': 'Заявки на оформление разрешений',
    'workers-schedule':    'График: Рабочие',
    'site-crew':           'Кто на объектах',
    'training-board':      'Обучение и допуски',
    // D-457: pm-balance убран из ADMIN_ONLY_HIDDEN — сводка перенесена
    // во вкладку «Сводка» на #/cash-admin, но старые ссылки должны открываться.
    'alerts':              'Уведомления'
  };
  function isAdminOnlyHidden(route){
    return Object.prototype.hasOwnProperty.call(ADMIN_ONLY_HIDDEN, routeKey(route));
  }
  /** Текущая роль из локальной сессии (синхронно). */
  function currentRole(){
    try {
      const a = window.AsgardAuth && AsgardAuth.getAuth && AsgardAuth.getAuth();
      return (a && a.user && a.user.role) || null;
    } catch (_) { return null; }
  }
  function maintenanceCard(name){
    return `<div class="panel" style="max-width:660px;margin:48px auto;text-align:center;padding:32px 28px">
      <div style="font-size:40px;line-height:1;margin-bottom:10px">🛠️</div>
      <h2 style="margin:0 0 8px;font-family:'Cinzel',Georgia,serif;color:var(--t1)">Страница на ремонте</h2>
      <div class="help" style="margin:0 0 6px">Раздел «${esc(name)}» временно скрыт: он не доработан и/или им не пользуются.</div>
      <div class="help" style="margin:0 0 18px">Вернём его, как только он снова понадобится.</div>
      <a class="btn primary" href="#/home">На главную</a>
    </div>`;
  }

  async function placeholder(title){
    const auth=await AsgardAuth.requireUser();
    if(!auth){ location.hash="#/login"; return; }
    const body = `<div class="panel">
      <div class="help">Раздел подключён и защищён ролями. Бизнес‑функции будут добавлены в следующем блоке.</div>
      <hr class="hr"/>
      <div class="help">Ближайшее: реестр, карточки, переходы статусов, документы (ссылки), Гантт и аналитика.</div>
    </div>`;
    await layout(body, {title});
  }

  async function boot({startRouter=true}={}){
    // await AsgardSeed.ensureSeed(); // disabled - needs auth
    try{ await AsgardTemplates.ensureDefaultDocsSettings(); }catch(e){}

    /* «Страница на ремонте»: перехватываем роуты, помеченные в MAINTENANCE_PAGES —
       вместо их обработчика показываем баннер. Патч ставится ДО регистраций ниже,
       поэтому работает для ВСЕХ точек входа (прямой адрес, закладка, сторонний вызов).
       ADMIN_ONLY_HIDDEN закрыт так же, но ТОЛЬКО для не-админов: у ADMIN работает как обычно. */
    (function(){
      var _origAdd = AsgardRouter.add;
      AsgardRouter.add = function(path, handler, opts){
        if (isMaintenance(path)) {
          var _name = MAINTENANCE_PAGES[routeKey(path)] || path;
          return _origAdd.call(AsgardRouter, path, function(){
            return layout(maintenanceCard(_name), { title: 'Страница на ремонте' });
          }, opts);
        }
        if (isAdminOnlyHidden(path)) {
          var _aName = ADMIN_ONLY_HIDDEN[routeKey(path)] || path;
          return _origAdd.call(AsgardRouter, path, function(){
            if (currentRole() === 'ADMIN') return handler.apply(this, arguments);
            return layout(maintenanceCard(_aName), { title: 'Страница на ремонте' });
          }, opts);
        }
        return _origAdd.call(AsgardRouter, path, handler, opts);
      };
    })();

    AsgardRouter.add("/welcome", pageWelcome, {auth:false});
    AsgardRouter.add("/login", pageLogin, {auth:false});
    AsgardRouter.add("/register", pageRegister, {auth:false});
    AsgardRouter.add("/home", pageHome, {auth:true, roles:ALL_ROLES});
    // D-586: общая лента «Все заявки и тендеры» — всем ролям, без ограничений.
    AsgardRouter.add("/feed", ({query})=>AsgardUnifiedFeedPage.render({layout, title:"Все заявки и тендеры", query}), {auth:true, roles:ALL_ROLES});
    AsgardRouter.add("/dashboard", ()=>AsgardDirectorAnalyticsPage.render({layout, title:"Дашборд руководителя"}), {auth:true, roles:["ADMIN",...DIRECTOR_ROLES]});
    AsgardRouter.add("/director-analytics", ()=>{ location.hash = "#/dashboard"; }, {auth:true, roles:["ADMIN",...DIRECTOR_ROLES]});
    AsgardRouter.add("/pm-prizes", ()=>AsgardPmPrizesPage.render({layout, title:"Призы рабочих"}), {auth:true, roles:["ADMIN","PM","HEAD_PM",...DIRECTOR_ROLES]});
    AsgardRouter.add("/gamification-dashboard", ()=>AsgardGamificationDashboard.render({layout, title:"Геймификация — Дашборд"}), {auth:true, roles:["ADMIN",...DIRECTOR_ROLES,...HEAD_ROLES,"HR","HR_MANAGER"]});
    AsgardRouter.add("/gamification-leaderboard", ()=>AsgardGamificationLeaderboard.render({layout, title:"Рейтинг рабочих"}), {auth:true, roles:["ADMIN","PM","HEAD_PM",...DIRECTOR_ROLES,"HR","HR_MANAGER"]});
    AsgardRouter.add("/gamification-admin", ()=>AsgardGamificationCrud.render({layout, title:"Геймификация — Управление"}), {auth:true, roles:["ADMIN",...DIRECTOR_ROLES,"HR","HR_MANAGER","OFFICE_MANAGER"]});
    AsgardRouter.add("/calendar", ()=>AsgardCalendarPage.render({layout, title:"Календарь встреч"}), {auth:true, roles:ALL_ROLES});
    AsgardRouter.add("/birthdays", ()=>AsgardBirthdaysPage.render({layout, title:"Дни рождения"}), {auth:true, roles:ALL_ROLES});

    AsgardRouter.add("/contracts", ()=>AsgardContractsPage.render({layout, title:"Реестр договоров"}), {auth:true, roles:["ADMIN","OFFICE_MANAGER","BUH","TO","HEAD_TO","PM","HEAD_PM",...DIRECTOR_ROLES]}); // 09.12.2026: + РП
    AsgardRouter.add("/seals", ()=>AsgardSealsPage.render({layout, title:"Реестр печатей"}), {auth:true, roles:["ADMIN","OFFICE_MANAGER",...DIRECTOR_ROLES]});
    AsgardRouter.add("/permits", () => {
      // Permissions verified inside AsgardPermitsPage.render() AFTER requireUser() refresh.
      // The early hasPermission() check was using stale localStorage and blocking PM users
      // who have can_read=true in role_presets but haven't refreshed their asgard_permissions yet.
      AsgardPermitsPage.render({layout, title:"Разрешения и допуски"});
    }, {auth:true, roles:["ADMIN","HR","HR_MANAGER","TO","HEAD_TO","PM","CHIEF_ENGINEER",...DIRECTOR_ROLES]});
    AsgardRouter.add("/nd-permits", () => {
      if (window.AsgardNdPermits) AsgardNdPermits.renderCatalog({layout, title:"Электронные наряды-допуски"});
      else layout('<div class="help">Модуль nd-permits.js не загружен</div>', {title:"Наряды"});
    }, {auth:true, roles:["ADMIN","PM","HEAD_PM","TO","HEAD_TO","CHIEF_ENGINEER",...DIRECTOR_ROLES]});
    AsgardRouter.add("/permit-applications", ()=>AsgardPermitApplications.render({layout, title:"Заявки на оформление разрешений"}), {auth:true, roles:["ADMIN","HR","HR_MANAGER","TO","HEAD_TO",...DIRECTOR_ROLES]});
    AsgardRouter.add("/permit-application-form", ({query})=>AsgardPermitApplications.renderForm({layout, title: query?.id ? "Редактирование заявки" : "Новая заявка", query}), {auth:true, roles:["ADMIN","HR","HR_MANAGER","TO","HEAD_TO",...DIRECTOR_ROLES]});
    // 27.06.2026: /pre-tenders сведена в единый маркетплейс /director-inbox.
    AsgardRouter.add("/pre-tenders", ()=>{ location.hash = "#/director-inbox"; }, {auth:true, roles:["ADMIN","TO","HEAD_TO"]});
    AsgardRouter.add("/funnel", ()=>{ location.hash = '#/tenders'; }, {auth:true, roles:["ADMIN","TO","HEAD_TO",...DIRECTOR_ROLES]});
    AsgardRouter.add("/tenders", ()=>AsgardTendersPage.render({layout, title:"Сага Тендеров"}), {auth:true, roles:["ADMIN","TO","HEAD_TO",...DIRECTOR_ROLES]});
    AsgardRouter.add("/pm-calculations", ({query})=>AsgardPmDutyPage.render({layout, title:"Просчёты РП", query}), {auth:true, roles:["ADMIN","PM","HEAD_PM","TO","HEAD_TO",...DIRECTOR_ROLES]});
    AsgardRouter.add("/pm-duty", ()=>{ location.hash = "#/pm-calculations"; }, {auth:true, roles:["ADMIN","PM","HEAD_PM","TO","HEAD_TO",...DIRECTOR_ROLES]});
    AsgardRouter.add("/preview-calc-report", ()=>AsgardPreviewCalcReportPage.render({layout, title:"Превью: модалка просчёта"}), {auth:true, roles:["ADMIN"]});
    AsgardRouter.add("/tenderguru-settings", ()=>AsgardTenderGuruSettingsPage.render({layout, title:"TenderGuru — настройки"}), {auth:true, roles:["ADMIN","TO","HEAD_TO"]});
    AsgardRouter.add("/customers", ()=>AsgardCustomersPage.renderList({layout, title:"Карта Контрагентов"}), {auth:true, roles:["ADMIN","TO","HEAD_TO","PM","HEAD_PM","OFFICE_MANAGER",...DIRECTOR_ROLES]});
    AsgardRouter.add("/customer", ({query})=>AsgardCustomersPage.renderCard({layout, title:"Карточка контрагента", query}), {auth:true, roles:["ADMIN","TO","HEAD_TO","PM","HEAD_PM","OFFICE_MANAGER",...DIRECTOR_ROLES]});
    AsgardRouter.add("/pm-calcs", ()=>{ location.hash = "#/pm-calculations"; }, {auth:true, roles:["ADMIN","PM","HEAD_PM",...DIRECTOR_ROLES]});
    AsgardRouter.add("/to-calcs", ()=>{ location.hash = "#/tenders"; }, {auth:true, roles:["ADMIN","TO","HEAD_TO"]});
    AsgardRouter.add("/head-to-approvals", ()=>{ location.hash = "#/tenders"; }, {auth:true, roles:["ADMIN","HEAD_TO"]});
    AsgardRouter.add("/calculator", async ()=>{
      await layout('<div id="calculator-page"></div>', {title:"Калькулятор ᚱ"});
      AsgardCalcV2.renderPage(document.getElementById('calculator-page'));
    }, {auth:true, roles:["ADMIN","PM","TO","HEAD_PM","HEAD_TO",...DIRECTOR_ROLES]});
    AsgardRouter.add("/pm-consents", ()=>AsgardPmConsentsPage.render({layout, title:"Согласия РП"}), {auth:true, roles:["ADMIN","PM",...DIRECTOR_ROLES]});
    AsgardRouter.add("/approvals", ()=>{ location.hash = "#/tenders"; }, {auth:true, roles:["ADMIN","HEAD_PM",...DIRECTOR_ROLES]});
    AsgardRouter.add("/bonus-approval", ()=>AsgardBonusApproval.render({layout, title:"Согласование премий"}), {auth:true, roles:["ADMIN","PM","HEAD_PM",...DIRECTOR_ROLES]});
    AsgardRouter.add("/pm-works", ()=>AsgardPmWorksPage.render({layout, title:"Карта Похода • Работы"}), {auth:true, roles:["ADMIN","PM","HEAD_PM",...DIRECTOR_ROLES]});
    AsgardRouter.add("/all-works", ()=>AsgardAllWorksPage.render({layout, title:"Свод Контрактов"}), {auth:true, roles:["ADMIN","HEAD_PM",...DIRECTOR_ROLES]});
    AsgardRouter.add("/all-estimates", ()=>{ location.hash = "#/pm-calculations?tab=archive"; }, {auth:true, roles:["ADMIN","BUH","HEAD_PM",...DIRECTOR_ROLES]});
    AsgardRouter.add("/estimate-report", ({query})=>AsgardEstimateReportPage.render({layout, title:"Отчёт просчёта", query}), {auth:true, roles:["ADMIN","PM","HEAD_PM","TO","HEAD_TO","BUH",...DIRECTOR_ROLES]});
    AsgardRouter.add("/work-report", ({query})=>AsgardWorkReport.render({layout, title:"Финансовый отчёт", query}), {auth:true, roles:["ADMIN","PM","HEAD_PM","BUH",...DIRECTOR_ROLES]});
    AsgardRouter.add("/finances", ()=>AsgardFinancesPage.render({layout, title:"Деньги • Аналитика"}), {auth:true, roles:["ADMIN","BUH",...DIRECTOR_ROLES]});
    AsgardRouter.add("/buh-registry", () => {
      AsgardBuhRegistryPage.render({layout, title:"Реестр расходов • BUH"});
    }, {auth:true, roles:["ADMIN","BUH",...DIRECTOR_ROLES]});
    AsgardRouter.add("/doc-hub", ({query})=>AsgardDocHubPage.render({layout, title:"Реестр документов", query}), {auth:true, roles:["ADMIN","BUH","PM","HEAD_PM","TO","HEAD_TO","PROC","WAREHOUSE","OFFICE_MANAGER",...DIRECTOR_ROLES]});
    AsgardRouter.add("/office-expenses", ()=>AsgardOfficeExpensesPage.render({layout, title:"Офисные расходы"}), {auth:true, roles:["ADMIN","OFFICE_MANAGER",...DIRECTOR_ROLES]});
    AsgardRouter.add("/correspondence", ({query})=>AsgardCorrespondencePage.render({layout, title:"Корреспонденция", query}), {auth:true, roles:["ADMIN","OFFICE_MANAGER","DIRECTOR_COMM","DIRECTOR_GEN","DIRECTOR_DEV","PM","HEAD_PM","TO","HEAD_TO"]});
    AsgardRouter.add("/telephony", ()=>AsgardTelephonyPage.render({layout, title:"Телефония"}), {auth:true, roles:["ADMIN","TO","HEAD_TO","PM","HEAD_PM",...DIRECTOR_ROLES]});
    AsgardRouter.add("/ai-calls", ()=>window.AsgardAiCallsPage.render({layout, title:"Звонки ИИ"}), {auth:true, roles:AI_CALLS_ROLES});
    AsgardRouter.add("/call-reports", ()=>AsgardCallReportsPage.render({layout, title:"Аналитика звонков"}), {auth:true, roles:["ADMIN",...DIRECTOR_ROLES]});
    AsgardRouter.add("/proxies", ()=>AsgardProxiesPage.render({layout, title:"Доверенности"}), {auth:true, roles:["ADMIN","OFFICE_MANAGER",...DIRECTOR_ROLES]});
    // Общая папка офиса — проводник (FUSE-мост asgard-share → /api/shared-drive).
    AsgardRouter.add("/shared-drive", ({query})=>AsgardSharedDrivePage.render({layout, title:"Общая папка", query}), {auth:true, roles:ALL_ROLES});
    AsgardRouter.add("/print", ()=>AsgardPrintPage.render({layout, title:"Печать"}), {auth:true, roles:ALL_ROLES});
    AsgardRouter.add("/travel", ()=>AsgardTravelPage.render({layout, title:"Логистика дружины"}), {auth:true, roles:["ADMIN","OFFICE_MANAGER","HR","HR_MANAGER","PM",...DIRECTOR_ROLES]});
    AsgardRouter.add("/user-requests", ()=>AsgardUserRequestsPage.render({layout, title:"Заявки на регистрацию"}), {auth:true, roles:["ADMIN"]});
    AsgardRouter.add("/analytics", ()=>{ location.hash = "#/kpi-works"; }, {auth:true, roles:["ADMIN",...DIRECTOR_ROLES]});
    AsgardRouter.add("/kpi-works", () => {
      AsgardKpiWorksPage.render({layout, title:"Аналитика Ярла • Работы"});
    }, {auth:true, roles:["ADMIN",...DIRECTOR_ROLES]});
    AsgardRouter.add("/kpi-money", () => {
      AsgardKpiMoneyPage.render({layout, title:"Аналитика Ярла • Деньги"});
    }, {auth:true, roles:["ADMIN",...DIRECTOR_ROLES]});
    AsgardRouter.add("/field-tariffs", ()=>AsgardFieldTariffsPage.render({layout, title:"Тарифная сетка • Поле"}), {auth:true, roles:["ADMIN"]});
    AsgardRouter.add("/settings", ()=>AsgardSettingsPage.render({layout, title:"Кузница Настроек"}), {auth:true, roles:["ADMIN"]});
    // D-549: счета без согласования директора. Отдельная страница, а не блок в
    // /settings: там доступ только ADMIN, а править должен ещё офис-менеджер.
    AsgardRouter.add("/auto-approve-settings", ()=>AsgardAutoApprovePage.render({layout, title:"Счета без согласования"}),
      {auth:true, roles:["ADMIN","OFFICE_MANAGER","DIRECTOR_GEN","DIRECTOR_COMM","DIRECTOR_DEV","DIRECTOR","BUH","HEAD_PM"]});
    // D-552: реестр оплаченных счетов с датой оплаты — история платежей.
    AsgardRouter.add("/paid-register", ()=>AsgardPaidRegisterPage.render({layout, title:"Оплаченные счета"}),
      {auth:true, roles:["ADMIN","BUH","PROC","HEAD_PM","DIRECTOR_GEN","DIRECTOR_COMM","DIRECTOR_DEV","DIRECTOR"]});
    AsgardRouter.add("/admin/timesheet-settings", ()=>AsgardAdminTimesheetSettingsPage.render({layout, title:"Ставки этапов, ₽"}), {auth:true, roles:["ADMIN","DIRECTOR_GEN","DIRECTOR_COMM","DIRECTOR_DEV","BUH"]});
    AsgardRouter.add("/telegram", ()=>AsgardTelegram.renderSettings({layout, title:"Telegram"}), {auth:true, roles:["ADMIN"]});
    AsgardRouter.add("/sync", ()=>AsgardSync.renderSettings({layout, title:"PostgreSQL Sync"}), {auth:true, roles:["ADMIN"]});
    AsgardRouter.add("/mango", ()=>AsgardMango.renderSettings({layout, title:"Телефония"}), {auth:true, roles:["ADMIN"]});
    AsgardRouter.add("/my-dashboard", () => {
      location.hash = "#/home";
    }, {auth:true, roles:["ADMIN","PM","TO","HR","OFFICE_MANAGER","BUH",...DIRECTOR_ROLES,...HEAD_ROLES]});
    AsgardRouter.add("/big-screen", ()=>AsgardBigScreen.render({layout, title:"Big Screen"}), {auth:true, roles:["ADMIN",...DIRECTOR_ROLES,...HEAD_ROLES]});
    AsgardRouter.add("/backup", ()=>AsgardBackupPage.render({layout, title:"Камень Хроник • Резерв"}), {auth:true, roles:["ADMIN"]});
  AsgardRouter.add("/diag", ()=>AsgardDiagPage.render({layout, title:"Диагностика"}), {auth:true, roles:["ADMIN"]});
  AsgardRouter.add("/system-panel", ()=>AsgardSystemPanel.render({layout, title:"Панель сервера"}), {auth:true, roles:["ADMIN"]});
    AsgardRouter.add("/alerts", ()=>AsgardAlertsPage.render({layout, title:"Уведомления"}), {auth:true, roles:ALL_ROLES});
    AsgardRouter.add("/personnel", () => {
      AsgardPersonnelPage.render({layout, title:"Дружина • Персонал"});
    }, {auth:true, roles:["ADMIN","HR","HR_MANAGER","PM","HEAD_PM","TO","HEAD_TO","OFFICE_MANAGER",...DIRECTOR_ROLES]});
    AsgardRouter.add("/mlsp-passes", () => {
      AsgardMlspPassesPage.render({layout, title:"МЛСП · пропуска и транспорт"});
    }, {auth:true, roles:["ADMIN","HR","HR_MANAGER","OFFICE_MANAGER","PM","HEAD_PM","TO","HEAD_TO",...DIRECTOR_ROLES]});
    AsgardRouter.add("/hr-rating", ()=>AsgardHrRatingPage.render({layout, title:"Рейтинг Дружины"}), {auth:true, roles:["ADMIN","HR","HR_MANAGER",...DIRECTOR_ROLES]});
    AsgardRouter.add("/employee", () => {
      AsgardEmployeePage.render({layout, title:"Личное дело"});
    }, {auth:true, roles:["ADMIN","HR","HR_MANAGER","PM","HEAD_PM","TO","HEAD_TO","OFFICE_MANAGER",...DIRECTOR_ROLES]});
    AsgardRouter.add("/collections", () => { AsgardEmployeeCollections.render({layout, title:"Подборки Дружины"}); }, {auth:true, roles:["ADMIN","HR","HR_MANAGER",...DIRECTOR_ROLES]});
    AsgardRouter.add("/hr-requests", () => {
      AsgardHrRequestsPage.render({layout, title:"Заявки персонала"});
    }, {auth:true, roles:["ADMIN","HR","HR_MANAGER","PM","HEAD_PM",...DIRECTOR_ROLES]});
    // Timesheet v2 — единый модуль, разные mode по URL
    AsgardRouter.add("/timesheet", ()=>AsgardTimesheetV2.renderGlobal({layout, title:"Общий табель — Табель дружины"}), {auth:true, roles:["ADMIN","BUH","HR","HR_MANAGER","PROC",...DIRECTOR_ROLES], perm:"timesheet_global"});
    AsgardRouter.add("/my-timesheet", ()=>AsgardTimesheetV2.renderPm({layout, title:"Табель моей дружины"}), {auth:true, roles:["PM","HEAD_PM"]});
    AsgardRouter.add("/timesheet-warehouse", ()=>AsgardTimesheetV2.renderWarehouse({layout, title:"Табель учёта работы на складе"}), {auth:true, roles:["ADMIN","WAREHOUSE",...DIRECTOR_ROLES]});
    AsgardRouter.add("/timesheet-medical", ()=>AsgardTimesheetV2.renderMedical({layout, title:"Табель учёта МО/обучения/иной транспорт"}), {auth:true, roles:["ADMIN","TO","HEAD_TO",...DIRECTOR_ROLES]});
    AsgardRouter.add("/timesheet-travel", ()=>AsgardTimesheetV2.renderTravel({layout, title:"Табель учёта дороги"}), {auth:true, roles:["ADMIN","OFFICE_MANAGER","HEAD_TO",...DIRECTOR_ROLES]});
    AsgardRouter.add("/site-crew", ()=>AsgardSiteCrewPage.render({layout, title:"Кто на объектах"}), {auth:true, roles:["ADMIN","HEAD_TO",...DIRECTOR_ROLES]});
    // Старые URL — редиректы
    AsgardRouter.add("/global-timesheet", ()=>{ location.hash = '#/timesheet'; }, {auth:true, roles:ALL_ROLES});
    AsgardRouter.add("/payroll-dashboard", ()=>AsgardPayrollDashboard.render({layout, title:"Финансы персонала"}), {auth:true, roles:["ADMIN","BUH",...DIRECTOR_ROLES]});
    AsgardRouter.add("/payouts", ()=>AsgardPayoutsPage.render({layout, title:"Выплаты"}), {auth:true, roles:["ADMIN","BUH",...DIRECTOR_ROLES], perm:"payouts"});
    AsgardRouter.add("/official-employees", ()=>AsgardOfficialEmployeesPage.render({layout, title:"Официально устроенные"}), {auth:true, roles:["ADMIN","BUH",...DIRECTOR_ROLES]});
    AsgardRouter.add("/training-board", ()=>AsgardTrainingBoard.render({layout, title:"Обучение и допуски"}), {auth:true, roles:["ADMIN","TO","HEAD_TO",...DIRECTOR_ROLES]});
    AsgardRouter.add("/pm-balance", ()=>AsgardPmBalancePage.render({layout, title:"Баланс подотчётников"}), {auth:true, roles:["ADMIN","BUH",...DIRECTOR_ROLES]});
    AsgardRouter.add("/pm-balance/:pm_id", ()=>AsgardPmBalancePage.renderDetail({layout, title:"Баланс подотчётников"}), {auth:true, roles:["ADMIN","BUH",...DIRECTOR_ROLES]});
    AsgardRouter.add("/procurement", ()=>AsgardProcurementPage.render({layout, title:"Закупки"}), {auth:true, roles:["ADMIN","PROC","BUH","PM","HEAD_PM","DIRECTOR_GEN","DIRECTOR_COMM","DIRECTOR_DEV"]});
    AsgardRouter.add("/my-procurement", ()=>AsgardProcurementPage.render({layout, title:"Мои заявки", myScope:true}), {auth:true, roles:["PM","HEAD_PM","WAREHOUSE","ADMIN","PROC","TO","HEAD_TO","BUH","OFFICE_MANAGER",...DIRECTOR_ROLES]});
    AsgardRouter.add("/suppliers-catalog", ()=>AsgardSuppliersPage.render({layout, title:"Поставщики и цены"}), {auth:true, roles:["ADMIN","PROC","PM","HEAD_PM","DIRECTOR_GEN","DIRECTOR_COMM","DIRECTOR_DEV","BUH"]});
AsgardRouter.add("/assembly", () => {
      const h = String(location.hash || '');
      const m = h.match(/[?&]id=(\d+)/);
      const id = m ? m[1] : null;
      location.hash = id
        ? ('#/warehouse-v2?tab=sheet&id=' + id)
        : '#/warehouse-v2?tab=assemblies';
    }, {auth:true, roles:["ADMIN","PM","HEAD_PM","WAREHOUSE","DIRECTOR_GEN","DIRECTOR_COMM","DIRECTOR_DEV"]});
    AsgardRouter.add("/training", () => { AsgardTrainingPage.render({layout, title:"Обучение"}); }, {auth:true});
    AsgardRouter.add("/office-academy", () => { AsgardOfficeAcademyPage.render({layout, title:"Академия Асгарда"}); }, {auth:true, roles:ALL_ROLES});
  AsgardRouter.add("/workers-schedule", ()=>AsgardStaffSchedulePage.render({layout, title:"График рабочих"}), {auth:true, roles:["ADMIN","HR","HR_MANAGER",...DIRECTOR_ROLES]});
  AsgardRouter.add("/office-schedule", ()=>AsgardOfficeSchedulePage.render({layout, title:"График Дружины • Офис"}), {auth:true, roles:ALL_ROLES});
  AsgardRouter.add("/vacation-schedule", ()=>AsgardVacationSchedulePage.render({layout, title:"График отпусков • Офис"}), {auth:true, roles:ALL_ROLES});
    AsgardRouter.add("/gantt-calcs", ()=>AsgardGanttFullPage.renderCalcs({layout}), {auth:true, roles:["ADMIN","PM","HEAD_PM",...DIRECTOR_ROLES]});
    AsgardRouter.add("/gantt-works", ()=>AsgardGanttFullPage.renderWorks({layout}), {auth:true, roles:["ADMIN","PM","HEAD_PM",...DIRECTOR_ROLES]});
    AsgardRouter.add("/gantt", ()=>AsgardGanttFullPage.renderCombined({layout}), {auth:true, roles:["ADMIN","PM","HEAD_PM",...DIRECTOR_ROLES]});
    AsgardRouter.add("/gantt-objects", ()=>AsgardGanttFullPage.renderCombined({layout}), {auth:true, roles:["ADMIN","PM","HEAD_PM",...DIRECTOR_ROLES]});
    
    // Счета и акты — единый зал (алиасы /invoices и /acts сохраняют старые ссылки)
    // 26.11.2026: + TO/HEAD_TO — заказчик: «ТО и рук ТО вкладку счета и акты,
    // чтобы они могли создавать, смотреть все счета и редактировать».
    const BILLING_ROLES = ["ADMIN","PM","HEAD_PM","BUH","TO","HEAD_TO",...DIRECTOR_ROLES];
    AsgardRouter.add("/billing", ({query})=>AsgardBillingPage.render({layout, title:"Счета и акты", query, tab:"all"}), {auth:true, roles:BILLING_ROLES});
    AsgardRouter.add("/acts", ({query})=>AsgardBillingPage.render({layout, title:"Счета и акты", query, tab:"acts"}), {auth:true, roles:BILLING_ROLES});
    AsgardRouter.add("/invoices", ({query})=>AsgardBillingPage.render({layout, title:"Счета и акты", query, tab:"invoices"}), {auth:true, roles:BILLING_ROLES});
    AsgardRouter.add("/reminders", ()=>AsgardReminders.render({layout, title:"Напоминания"}), {auth:true, roles:ALL_ROLES});
    AsgardRouter.add("/warehouse", ()=>{ location.hash = '#/warehouse-v2'; }, {auth:true, roles:WH_READ_ROLES});
    AsgardRouter.add("/warehouse-v2", ()=>AsgardWarehouseV2.render({layout, title:"Склад"}), {auth:true, roles:WH_READ_ROLES});
    AsgardRouter.add("/my-equipment", ()=>AsgardMyEquipment.render({layout, title:"Моё оборудование"}), {auth:true, roles:["PM","HEAD_PM","CHIEF_ENGINEER",...DIRECTOR_ROLES,"ADMIN"]});

    // Касса (M2)
    AsgardRouter.add("/cash", async ()=>{
      await layout('<div id="cash-page"></div>', {title:"Касса"});
      AsgardCashPage.render(document.getElementById('cash-page'));
    }, {auth:true, roles:[...ALL_ROLES, "FIELD_WORKER"]});
    AsgardRouter.add("/cash-admin", async ()=>{
      await layout('<div id="cash-admin-page"></div>', {title:"Касса (управление)"});
      AsgardCashAdminPage.render(document.getElementById('cash-admin-page'));
    }, {auth:true, roles:["ADMIN","BUH",...DIRECTOR_ROLES]});

    AsgardRouter.add("/approval-payment", async ()=>{
      await layout('<div id="approval-payment-page" data-page="approval-payment"></div>', {title:"Очередь оплаты"});
      AsgardApprovalPaymentPage.render(document.getElementById('approval-payment-page'));
    }, {auth:true, roles:["ADMIN","BUH",...DIRECTOR_ROLES]});
    AsgardRouter.add("/payment-invoices", async ({query})=>{
      await layout('<div id="payment-invoices-page"></div>', {title:"Счета на оплату"});
      const host = document.getElementById('payment-invoices-page');
      const id = query && (query.id || query.Id);
      const esc = (window.AsgardUI && AsgardUI.esc) ? AsgardUI.esc : (s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])));
      const money = (window.AsgardUI && AsgardUI.moneyRub) ? AsgardUI.moneyRub : (n => (Number(n)||0).toLocaleString('ru-RU') + ' ₽');
      try {
        const t = localStorage.getItem('asgard_token') || localStorage.getItem('auth_token');
        const r = await fetch('/api/payment-invoices', { headers: { Authorization: 'Bearer ' + t } });
        const j = await r.json();
        const items = (j && j.items) || [];
        host.innerHTML = `<div class="pi-queue" style="padding:20px 24px;max-width:960px">
          <div style="display:flex;gap:10px;flex-wrap:wrap;margin-bottom:8px;align-items:flex-end">
            <div style="flex:1;min-width:200px">
              <h2 style="margin:0;font-size:20px;font-weight:700">Счета на оплату</h2>
              <p style="margin:6px 0 0;font-size:13px;color:var(--t2)">Очередь директора: согласовать или отказать. Файл счёта открывается в карточке.</p>
            </div>
            <button class="btn primary" id="pi-new">Новое согласование</button>
            <a class="btn ghost" href="#/approval-payment">Очередь оплаты</a>
          </div>
          <div class="pi-queue__list" style="display:flex;flex-direction:column;gap:10px;margin-top:16px">
            ${items.slice(0,50).map(it => {
              const st = it.status_label || it.status || '—';
              const hasFile = !!(it.file_path || it.file_url);
              const due = it.due_date ? String(it.due_date).slice(0,10) : null;
              const awaiting = it.status === 'awaiting_dir';
              return `<button type="button" class="pi-queue__card" data-pay-open="${it.id}" style="text-align:left;display:flex;justify-content:space-between;align-items:center;gap:14px;padding:14px 16px;border:1px solid var(--brd);border-radius:12px;background:var(--bg1);cursor:pointer;width:100%;color:inherit;font:inherit;${awaiting ? 'border-color:color-mix(in srgb,var(--gold,#c9a84c) 45%,var(--brd));' : ''}">
                <div style="min-width:0;flex:1">
                  <div style="font-weight:650;font-size:14px">Счёт #${it.id} · ${esc(it.supplier_name || '—')}</div>
                  <div style="margin-top:4px;font-size:12px;color:var(--t2);display:flex;flex-wrap:wrap;gap:8px">
                    <span>${esc(st)}</span>
                    ${due ? `<span>срок ${esc(due)}</span>` : ''}
                    <span style="color:${hasFile ? 'var(--ok-t, #22c55e)' : 'var(--err-t, #f87171)'}">${hasFile ? 'есть файл счёта' : 'нет файла'}</span>
                    ${it.basis_text ? `<span title="${esc(it.basis_text)}">${esc(String(it.basis_text).slice(0,48))}</span>` : ''}
                  </div>
                </div>
                <div style="text-align:right;flex-shrink:0">
                  <div style="font-size:18px;font-weight:750;font-variant-numeric:tabular-nums">${money(it.amount)}</div>
                  <div style="font-size:11px;color:var(--t3);margin-top:2px">${awaiting ? 'Открыть →' : 'Карточка'}</div>
                </div>
              </button>`;
            }).join('') || '<div class="proc-pay-modal__preview-empty"><strong>Нет счетов</strong><span>Создайте согласование или дождитесь волны из закупок</span></div>'}
          </div>
        </div>`;
        document.getElementById('pi-new').onclick = () => AsgardProcurementPage.openStandalonePaymentModal();
        host.querySelectorAll('[data-pay-open]').forEach(b => {
          b.onclick = () => AsgardProcurementPage.openPaymentInvoiceModal(+b.dataset.payOpen);
        });
      } catch (e) {
        host.innerHTML = `<div style="padding:24px;color:var(--red)">Не удалось загрузить счета: ${e.message}</div>`;
      }
      if (id && window.AsgardProcurementPage && AsgardProcurementPage.openPaymentInvoiceModal) {
        setTimeout(() => AsgardProcurementPage.openPaymentInvoiceModal(+id), 200);
      }
    }, {auth:true, roles:["ADMIN","PROC","BUH","PM","HEAD_PM","HEAD_TO","TO",...DIRECTOR_ROLES]});

    // /payroll и /payroll-sheet удалены 18.06.2026 — заменены workflow «РП закрыл месяц → бух выгружает Excel в /timesheet»
    AsgardRouter.add("/payroll", ()=>{ location.hash = '#/timesheet'; }, {auth:true, roles:ALL_ROLES});
    AsgardRouter.add("/payroll-sheet", ()=>{ location.hash = '#/timesheet'; }, {auth:true, roles:ALL_ROLES});
    AsgardRouter.add("/payroll-grid", ()=>{ location.hash = '#/my-timesheet'; }, {auth:true, roles:ALL_ROLES});
    AsgardRouter.add("/self-employed", ()=>AsgardPayrollPage.renderSelfEmployed({layout, title:"Самозанятые"}), {auth:true, roles:["ADMIN","BUH",...DIRECTOR_ROLES]});
    AsgardRouter.add("/one-time-pay", ()=>AsgardPayrollPage.renderOneTimePay({layout, title:"Разовые оплаты"}), {auth:true, roles:["ADMIN","PM","HEAD_PM","BUH",...DIRECTOR_ROLES]});
    AsgardRouter.add("/reports/payroll", ()=>AsgardPaymentsReportPage.render({layout, title:"Отчёты по выплатам"}), {auth:true, roles:["ADMIN","BUH",...DIRECTOR_ROLES]});

    // Задачи (M3)
    AsgardRouter.add("/tasks", async ()=>{
      await layout('<div id="tasks-page"></div>', {title:"Мои задачи"});
      AsgardTasksPage.render(document.getElementById('tasks-page'));
    }, {auth:true, roles:ALL_ROLES});
    // 🤝 Помощь коллеги (V212) — любой → любому
    AsgardRouter.add("/help", async ()=>{
      await layout('<div id="help-tasks-page"></div>', {title:"Помощь коллеги"});
      AsgardHelpTasks.render(document.getElementById('help-tasks-page'));
    }, {auth:true, roles:ALL_ROLES});
    AsgardRouter.add("/tasks-admin", async ()=>{
      await layout('<div id="tasks-admin-page"></div>', {title:"Управление задачами"});
      AsgardTasksAdminPage.render(document.getElementById('tasks-admin-page'));
    }, {auth:true, roles:["ADMIN",...DIRECTOR_ROLES]});

    // ── Phase 2: Kanban, Chat Groups, Meetings ──
    AsgardRouter.add("/kanban", async ()=>{
      await AsgardKanban.render({layout});
    }, {auth:true, roles:ALL_ROLES});

    // Unified Messenger → только правый Huginn dock (левый AsgardChatGroups больше не открываем)
    const openHuginnRoute = (tab) => {
      const D = window.HuginnDock;
      if (!D) return false;
      try {
        if (typeof D.mount === 'function') D.mount();
        if (typeof D.open === 'function') D.open(tab || 'huginn');
        return true;
      } catch (_) {
        return false;
      }
    };
    AsgardRouter.add("/messenger", async ({ query })=>{
      openHuginnRoute('huginn');
      // Deep-link из пуша «новое сообщение»: #/messenger?id=248 → открыть чат.
      try {
        const cid = Number((query && (query.id || query.chat)) || 0);
        if (cid > 0 && window.HuginnDock && HuginnDock.openChat) HuginnDock.openChat(cid);
      } catch (_) {}
      const auth = await AsgardAuth.requireUser();
      await layout({
        title: 'Хугинн',
        user: auth && auth.user,
        body: '<div class="card" style="padding:20px;opacity:.75">Мессенджер открыт в правой панели Хугинн.</div>'
      });
    }, {auth:true, roles:ALL_ROLES});
    // Backward compatibility aliases
    AsgardRouter.add("/chat-groups", async ()=>{
      openHuginnRoute('huginn');
      location.replace('#/home');
    }, {auth:true, roles:ALL_ROLES});
    AsgardRouter.add("/chat", async ()=>{
      openHuginnRoute('huginn');
      location.replace('#/home');
    }, {auth:true, roles:ALL_ROLES});

    /* Meet 3.0: /meetings больше не отдельная страница — весь функционал
       совещаний переехал в календарь. Старые ссылки и закладки ведём туда.
       Deep-link #/meetings/:id открывает карточку встречи в календаре. */
    AsgardRouter.add("/meetings", async ()=>{
      const deep = /^#\/meetings\/(\d+)/.exec(location.hash || '');
      if (deep) {
        const id = Number(deep[1]);
        location.hash = '#/calendar';
        setTimeout(() => {
          try { window.AsgardMeetingCard && AsgardMeetingCard.open(id); } catch (_) {}
        }, 400);
        return;
      }
      location.hash = '#/calendar';
    }, {auth:true, roles:ALL_ROLES});

    AsgardRouter.add("/protocols", async ()=>{
      await AsgardProtocolsPage.render({layout, title:"Протоколы"});
    }, {auth:true, roles:ALL_ROLES});

    AsgardRouter.add("/ting", async ()=>{
      await AsgardTing.render({layout});
    }, {auth:true, roles:ALL_ROLES});

    // M15: Аналитика для руководителей отделов
    AsgardRouter.add("/to-analytics", ()=>AsgardTOAnalytics.render({layout, title:"Хроники Тендерного Отдела"}), {auth:true, roles:["ADMIN","HEAD_TO",...DIRECTOR_ROLES]});
    AsgardRouter.add("/pm-analytics", ()=>AsgardPMAnalytics.render({layout, title:"Хроники Руководителей Проектов"}), {auth:true, roles:["ADMIN","HEAD_PM",...DIRECTOR_ROLES]});
    AsgardRouter.add("/command-map", ()=>AsgardOfficeLive.render({layout, title:"Командный экран"}), {auth:true, roles:["ADMIN",...DIRECTOR_ROLES,...HEAD_ROLES]});
    AsgardRouter.add("/command-map-flat", ()=>AsgardCommandMap.render({layout, title:"Гео-карта"}), {auth:true, roles:["ADMIN",...DIRECTOR_ROLES,...HEAD_ROLES]});
    AsgardRouter.add("/readiness", ()=>AsgardReadiness.renderPM({layout, title:"Готовность проектов"}), {auth:true, roles:["ADMIN","PM","HEAD_PM",...DIRECTOR_ROLES]});
    AsgardRouter.add("/readiness-board", ()=>AsgardReadiness.renderDirector({layout, title:"Готовность по РП"}), {auth:true, roles:["ADMIN","HEAD_PM",...DIRECTOR_ROLES]});
    AsgardRouter.add("/engineer-dashboard", ()=>AsgardEngineerDashboard.render({layout, title:"Кузница Инженера"}), {auth:true, roles:["ADMIN","CHIEF_ENGINEER"]});
    AsgardRouter.add("/object-map", ()=>AsgardObjectMap.render({layout, title:"Карта объектов"}), {auth:true, roles:["ADMIN",...DIRECTOR_ROLES,...HEAD_ROLES]});

    // Фаза 8: Почта
    AsgardRouter.add("/mailbox", ()=>AsgardMailboxPage.render({layout, title:"Почтовый ящик"}), {auth:true, roles:["ADMIN","DIRECTOR_GEN","DIRECTOR_COMM","DIRECTOR_DEV","HEAD_TO"]});
    AsgardRouter.add("/my-mail", ()=>AsgardMyMailPage.render({layout, title:"Моя почта"}), {auth:true});
    AsgardRouter.add("/mail-settings", ()=>AsgardMailSettingsPage.render({layout, title:"Настройки почты"}), {auth:true, roles:["ADMIN","DIRECTOR_GEN"]});

    // 27.06.2026: /inbox-applications сведена в единый маркетплейс /director-inbox.
    AsgardRouter.add("/inbox-applications", ()=>{ location.hash = "#/director-inbox"; }, {auth:true, roles:["ADMIN","DIRECTOR_GEN","DIRECTOR_COMM","DIRECTOR_DEV","HEAD_TO"]});

    // Волна 4а: Личный канбан + Корзина заявок директора
    // /personal-kanban (старый substages-канбан) удалён из NAV; маршрут редиректит на v3.
    AsgardRouter.add("/personal-kanban", ()=>{ location.hash = "#/personal-kanban-v3"; }, {auth:true, roles:["PM","HEAD_PM","TO","HEAD_TO","ADMIN","DIRECTOR_GEN","DIRECTOR_COMM","DIRECTOR_DEV"]});
    AsgardRouter.add("/personal-kanban-v3", ()=>AsgardPersonalKanbanV3.render({layout, title:"Мой канбан"}), {auth:true, roles:["PM","HEAD_PM","TO","HEAD_TO","ADMIN","DIRECTOR_GEN","DIRECTOR_COMM","DIRECTOR_DEV"]});
    // Откатил редирект: v3-канбан НЕ имеет UI «Назначить РП»; директорская кнопка
    // распределения заявки по PM живёт в AsgardDirectorInboxPage. Возвращаю страницу.
    AsgardRouter.add("/director-inbox", ()=>AsgardDirectorInboxPage.render({layout, title:"Маркетплейс заявок"}), {auth:true, roles:["ADMIN","DIRECTOR_GEN","DIRECTOR_COMM","DIRECTOR_DEV","HEAD_PM","PM"]});
    AsgardRouter.add("/director-tender-approvals", ()=>AsgardDirectorTenderApprovalsPage.render({layout, title:"Согласование тендеров"}), {auth:true, roles:["ADMIN","DIRECTOR_GEN","DIRECTOR_COMM","DIRECTOR_DEV"]});

    // ── Phase: TKP, Pass Requests, TMC ──
    AsgardRouter.add("/tkp", ()=>AsgardTkpPage.render({layout, title:"ТКП — Коммерческие предложения"}), {auth:true, roles:["ADMIN","PM","HEAD_PM","TO","HEAD_TO",...DIRECTOR_ROLES]});
    AsgardRouter.add("/pass-requests", ()=>AsgardPassRequestsPage.render({layout, title:"Заявки на пропуск"}), {auth:true, roles:["ADMIN","PM","HEAD_PM","TO","HEAD_TO","HR","HR_MANAGER",...DIRECTOR_ROLES]});

    // Фаза 10: Интеграции (Банк/1С, Площадки, ERP)
    AsgardRouter.add("/integrations", ()=>AsgardIntegrationsPage.render({layout, title:"Интеграции"}), {auth:true, roles:["ADMIN","BUH","DIRECTOR_GEN","DIRECTOR_COMM","DIRECTOR_DEV","HEAD_TO","TO"]});
    AsgardRouter.add("/mimir", async ()=>{
      openHuginnRoute('mimir');
      location.replace('#/home');
    }, {auth:true, roles:ALL_ROLES});

    // Mobile "More" screen — new m-* design
    AsgardRouter.add("/more", async () => {
      if (!MOBILE_V2_ENABLED) {
        location.hash = "#/home";
        return;
      }
      const auth = await AsgardAuth.requireUser();
      const moreUser = auth ? auth.user : null;
      const moreRole = moreUser ? moreUser.role : "GUEST";
      const userNav = NAV.filter(n => n.roles.includes(moreRole) || moreRole === "ADMIN");
      const grouped = {};
      for (const group of NAV_GROUPS) {
        const items = userNav.filter(n => n.g === group.id);
        if (items.length > 0) grouped[group.id] = { ...group, items };
      }

      const roleTitle = (window.AsgardAuth && AsgardAuth.roleTitle) ? AsgardAuth.roleTitle(moreRole) : moreRole;

      const moreBody = `
        <!-- PREMIUM_MORE_MENU -->
        <style>
          .m-more-page { padding:0 4px; }
          .m-premium-card {
            background:linear-gradient(135deg, rgba(30,40,70,.95), rgba(20,30,55,.95));
            border-radius:20px; padding:24px 20px; margin-bottom:20px;
            border:1px solid rgba(212,168,67,.15);
            box-shadow:0 8px 32px rgba(0,0,0,.3), inset 0 1px 0 var(--brd-m);
            position:relative; overflow:hidden;
          }
          .m-premium-card::before {
            content:''; position:absolute; top:0; left:0; right:0; height:3px;
            background:linear-gradient(90deg, var(--gold), var(--red), var(--gold));
            opacity:.7;
          }
          .m-premium-card::after {
            content:'ᚦ'; position:absolute; right:20px; top:50%; transform:translateY(-50%);
            font-size:64px; opacity:.04; color:var(--gold); pointer-events:none;
          }
          .m-p-user-row { display:flex; align-items:center; gap:16px; }
          .m-p-avatar {
            width:56px; height:56px; border-radius:50%;
            background:linear-gradient(135deg, var(--gold), var(--red));
            display:flex; align-items:center; justify-content:center;
            font-size:24px; font-weight:900; color:#fff;
            box-shadow:0 4px 16px rgba(212,168,67,.35);
            flex-shrink:0; position:relative;
          }
          .m-p-avatar::after {
            content:''; position:absolute; inset:-3px; border-radius:50%;
            border:2px solid rgba(212,168,67,.25);
          }
          .m-p-info { flex:1; min-width:0; }
          .m-p-name {
            font-size:18px; font-weight:700; color:var(--t1);
            white-space:nowrap; overflow:hidden; text-overflow:ellipsis;
          }
          .m-p-role {
            font-size:12px; color:var(--gold); font-weight:600; margin-top:3px;
            letter-spacing:0.03em;
          }
          .m-p-actions { display:flex; gap:8px; margin-top:16px; }
          .m-p-action {
            flex:1; display:flex; flex-direction:column; align-items:center; gap:4px;
            padding:10px 8px; background:var(--bg3);
            border-radius:12px; border:1px solid var(--brd-m);
            text-decoration:none; color:var(--t2); font-size:11px; font-weight:600;
            transition:all .2s ease;
          }
          .m-p-action:active { background:rgba(212,168,67,.1); transform:scale(0.96); }
          .m-p-action-icon { font-size:20px; }

          .m-sec { margin-bottom:16px; }
          .m-sec-title {
            font-size:10px; text-transform:uppercase; letter-spacing:2px;
            color:var(--gold); font-weight:800; padding:0 4px 10px;
          }
          .m-sec-list {
            background:var(--bg2); border-radius:16px;
            border:1px solid var(--brd); overflow:hidden;
          }
          .m-sec-item {
            display:flex; align-items:center; gap:14px;
            padding:15px 16px; color:var(--t1); text-decoration:none;
            border-bottom:1px solid var(--brd-m);
            transition:all .15s ease; -webkit-tap-highlight-color:transparent;
          }
          .m-sec-item:last-child { border-bottom:none; }
          .m-sec-item:active { background:rgba(212,168,67,.06); }
          .m-sec-icon {
            width:38px; height:38px; border-radius:11px;
            background:var(--bg3); display:flex;
            align-items:center; justify-content:center; font-size:18px;
            flex-shrink:0; transition:all .2s ease;
          }
          .m-sec-item:active .m-sec-icon { background:rgba(212,168,67,.12); }
          .m-sec-label { flex:1; font-size:15px; font-weight:500; }
          .m-sec-arrow { color:var(--t3); font-size:18px; font-weight:300; }

          .m-logout-btn {
            width:100%; min-height:48px; border-radius:14px;
            border:1.5px solid rgba(239,68,68,.3); background:rgba(239,68,68,.06);
            color:var(--err-t); font-size:15px; font-weight:700;
            cursor:pointer; transition:all .2s ease;
            display:flex; align-items:center; justify-content:center; gap:8px;
          }
          .m-logout-btn:active { background:rgba(239,68,68,.15); transform:scale(0.98); }

          @keyframes m-menu-fade {
            from { opacity:0; transform:translateY(6px); }
            to { opacity:1; transform:translateY(0); }
          }
          .m-sec { animation:m-menu-fade .25s ease-out; }
          .m-sec:nth-child(2) { animation-delay:.05s; }
          .m-sec:nth-child(3) { animation-delay:.1s; }
          .m-sec:nth-child(4) { animation-delay:.15s; }
          .m-sec:nth-child(5) { animation-delay:.2s; }
        </style>
        <div class="m-more-page">
          <div class="m-premium-card">
            <div class="m-p-user-row">
              <div class="m-p-avatar">${(moreUser?.name || 'U')[0].toUpperCase()}</div>
              <div class="m-p-info">
                <div class="m-p-name">${esc(moreUser?.name || 'Пользователь')}</div>
                <div class="m-p-role">${esc(roleTitle)}</div>
              </div>
            </div>
            <div class="m-p-actions">
              <a href="#/alerts" class="m-p-action">
                <span class="m-p-action-icon"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg></span>
                <span>Уведомления</span>
              </a>

              <a href="#/settings" class="m-p-action">
                <span class="m-p-action-icon"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg></span>
                <span>Настройки</span>
              </a>
              <a href="#/telegram" class="m-p-action">
                <span class="m-p-action-icon"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 2L11 13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg></span>
                <span>Telegram</span>
              </a>
            </div>
          </div>

          ${Object.values(grouped).map(g => `
            <div class="m-sec">
              <div class="m-sec-title">${g.icon} ${g.label}</div>
              <div class="m-sec-list">
                ${g.items.map(n => `
                  <a href="#${n.r}" class="m-sec-item">
                    <span class="m-sec-icon">${getNavIcon(n.i)}</span>
                    <span class="m-sec-label">${esc(n.l)}</span>
                    <span class="m-sec-arrow">›</span>
                  </a>
                `).join('')}
              </div>
            </div>
          `).join('')}

          <div class="m-sec" style="padding-top:4px">
            <button class="m-logout-btn" id="btnLogoutMob"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg> Выйти из системы</button>
          </div>
        </div>`;

      await layout(moreBody, { title: "Ещё" });

      const btnThemeMob = document.getElementById('btnThemeMob');
      if (btnThemeMob) {
        btnThemeMob.addEventListener('click', () => {
          /* Единый путь: AsgardTheme (ключ asgard_theme + событие asgard:theme).
             Раньше здесь писался чужой ключ asg_theme и не слалось событие —
             из-за этого «часть UI светлая, часть тёмная». */
          if (window.AsgardTheme) { AsgardTheme.toggleSimple(); return; }
          const html = document.documentElement;
          const curTheme = html.getAttribute('data-theme');
          html.setAttribute('data-theme', curTheme === 'light' ? 'dark' : 'light');
        });
      }

      const btnLogoutMob = document.getElementById('btnLogoutMob');
      if (btnLogoutMob) {
        btnLogoutMob.addEventListener('click', () => {
          localStorage.removeItem('asgard_token');
          location.hash = '#/login';
          location.reload();
        });
      }
    }, { auth: true, roles: ALL_ROLES });

    // TKP Follow-up: проверка напоминаний при старте (только если авторизован)
    if(window.AsgardTkpFollowup && localStorage.getItem('asgard_token')){
      try {
        AsgardTkpFollowup.checkAndCreateReminders().catch(e => console.warn('TKP Followup check error:', e));
      } catch(e){ console.warn('TKP Followup init error:', e); }
    }

    // SSE: подключение для real-time обновлений
    initGlobalSSE();
    if (window.AsgardPhoneUI && AsgardPhoneUI.init) {
      try { AsgardPhoneUI.init(); } catch (_) {}
    }

    // Авто-восстановление Мимира: на любой странице после авторизации проверяем
    // есть ли идущие просчёты — если да, открываем модалку без клика юзера.
    try {
      const _t = localStorage.getItem('asgard_token');
      if (_t && window.mimirRecoverIfRunning) {
        fetch('/api/mimir/auto-estimate-active', { headers: { 'Authorization': 'Bearer ' + _t }})
          .then(r => r.ok ? r.json() : null)
          .then(data => {
            if (!data || !Array.isArray(data.active) || data.active.length === 0) return;
            // Берём первый идущий (running/questions). Если только done — пропускаем,
            // т.к. они потребуют клика по тендеру.
            const live = data.active.find(j => j.status === 'running' || j.status === 'questions');
            if (live) {
              window.mimirRecoverIfRunning({ workId: live.work_id, tenderId: live.tender_id })
                .catch(function(){});
            }
          })
          .catch(function(){});
      }
    } catch(_) {}

    if(startRouter){
      // Mobile v3 — НЕ запускаем десктопный роутер на мобилке, чтобы не конфликтовал с mobile Router
      const _mob3 = window.ASGARD_FLAGS?.MOBILE_V3_ENABLED === true;
      const _mobDevice = window.innerWidth <= 768 ||
        (window.innerWidth <= 1024 && window.innerHeight <= 500 &&
         window.matchMedia('(orientation: landscape) and (hover: none)').matches);
      if (_mob3 && _mobDevice && window.App && window.Router && window.DS) {
        console.log('[ASGARD] Mobile v3 active — desktop router not starting');
        setTimeout(hideSplashScreen, 300);
      } else {
        if(!location.hash){
          // Пустой hash после reload: залогиненного вернуть на последний экран, гостя — на welcome.
          var _bootLast = "";
          try {
            if (AsgardAuth.getAuth() && AsgardAuth.getAuth().user) {
              _bootLast = (window.AsgardRouter && AsgardRouter.peekLastRoute)
                ? AsgardRouter.peekLastRoute()
                : (localStorage.getItem("asgard_last_route") || "");
            }
          } catch (_) {}
          location.hash = _bootLast || "#/welcome";
        }
        /* Wave 4: hideSplashScreen on welcome page (not logged in) */
        if (!AsgardAuth.getAuth() || !AsgardAuth.getAuth().user) {
          setTimeout(hideSplashScreen, 500);
        }
        /* ГЕЙТ присутствия для УЖЕ залогиненных (открыл СРМ с сохранённой сессией —
           путь логина с showLoadingScreen не проходится, поэтому вызываем гейт здесь). */
        try {
          var _ga = AsgardAuth.getAuth();
          if (_ga && _ga.user && typeof showPresenceGate === 'function') {
            showPresenceGate().catch(function(e){ console.warn('[PresenceGate] boot:', e); });
          }
          if (_ga && _ga.user && window.AsgardAcademyLagReminder) {
            setTimeout(function () {
              try { AsgardAcademyLagReminder.maybeShow(); } catch (e) {}
            }, 2200);
          }
          if (_ga && _ga.user && window.AsgardBirthdayGreet) {
            setTimeout(function () {
              try { AsgardBirthdayGreet.maybeShow(); } catch (e) {}
            }, 2600);
          }
        } catch(e) {}
        AsgardRouter.start();
        /* Пульс активности для «живого офиса» (#/command-map): шлём текущую страницу каждые ~30с.
           idle-детект и текущая страница вычисляются на бэке (in-memory). Только для залогиненных. */
        try {
          if (!window.__asgPresenceHB) {
            window.__asgPresenceHB = setInterval(function(){
              try {
                var a = AsgardAuth.getAuth();
                if (!a || !a.token || !a.user) return;
                if (document.hidden) return; // вкладка в фоне — не «активен»
                fetch('/api/daily-presence/heartbeat', {
                  method:'POST',
                  headers:{ 'Content-Type':'application/json', 'Authorization':'Bearer '+a.token },
                  body: JSON.stringify({ page: (location.hash||'').replace(/^#\//,'').split('?')[0] || 'home' })
                }).catch(function(){});
              } catch(e){}
            }, 30000);
          }
        } catch(e) {}
        /* Session Guard — инициализация для уже залогиненных */
        try {
          if (window.AsgardSessionGuard) {
            var _a = AsgardAuth.getAuth();
            if (_a && _a.user) AsgardSessionGuard.init();
          }
        } catch(e) {}
        /* Баннер привязки ФИО из СКУД: офис-менеджер и директора видят
           «есть ФИО без сотрудника» и привязывают в один клик.
           Неблокирующий: молча выходит, если данных нет. */
        try {
          if (window.AsgardSkudBanner) {
            var _b = AsgardAuth.getAuth();
            if (_b && _b.user) AsgardSkudBanner.mount({ auth: _b });
          }
        } catch(e) {}
        /* Wave 4: hide splash after session guard init (guard overlay will show on top if locked) */
        setTimeout(hideSplashScreen, 300);
      }
    }
  }

  // ═══════════════════════════════════════════════════════════════
  // SSE — Server-Sent Events для real-time уведомлений
  // ═══════════════════════════════════════════════════════════════
  let _sseSource = null;
  // D-309: второй, независимый цикл переподключения (huginn_sse.js — первый).
  // На протухшем токене EventSource уходит в CLOSED, здесь его поднимали
  // каждые 10 с без ограничения: 20.10.2026 один IP держал поток отказов
  // 401 до 240 в минуту. Теперь 401/403 = окончательный стоп.
  let _sseAuthDead = false;
  let _sseRetry = 0;
  // Флаг входа в остановку: logout() сам зовёт _sseSourceStop(), и без этого
  // получалась взаимная рекурсия stopGlobalSSE ↔ logout (верификатор D-309:
  // 3370 вызовов и RangeError на каждый 401).
  let _sseStopping = false;

  function stopGlobalSSE(reason, opts) {
    if (_sseStopping) return;
    _sseStopping = true;
    _sseAuthDead = true;
    try { if (_sseSource) { _sseSource.close(); _sseSource = null; } } catch (_) {}
    try { if (window._asgardSSE) window._asgardSSE = null; } catch (_) {}
    console.warn('[SSE] поток остановлен: ' + (reason || 'auth'));
    try { localStorage.removeItem('asgard_token'); } catch (_) {}
    // logout вызываем ТОЛЬКО когда остановку инициировал сам SSE.
    // Если пришёл logout из auth.js — он уже делает всё нужное, рекурсия не нужна.
    if (!(opts && opts.fromLogout)) {
      try {
        if (window.AsgardAuth && typeof window.AsgardAuth.logout === 'function') window.AsgardAuth.logout();
      } catch (_) {}
    }
    _sseStopping = false;
  }

  /** Сброс «сессия мертва» — вызывается при новом входе (без перезагрузки страницы). */
  function resetGlobalSSE() {
    _sseAuthDead = false;
    _sseRetry = 0;
    _sseStopping = false;
    // D-309: мало сбросить флаги — поток надо ПОДНЯТЬ. Иначе после протухания
    // токена и повторного входа (без F5) уведомления и всплывашка звонка
    // остаются мёртвыми: initGlobalSSE зовётся только из boot().
    try { initGlobalSSE(); } catch (_) {}
  }
  window._sseSourceReset = resetGlobalSSE;

  function sseRetryDelay() {
    // 10 с → 20 → 40 → 80 → 300 (потолок)
    return Math.min(300000, 10000 * Math.pow(2, Math.max(0, _sseRetry - 1)));
  }

  function initGlobalSSE() {
    try {
      if (_sseAuthDead) return;
      const token = localStorage.getItem('asgard_token');
      if (!token || _sseSource) return;

      _sseSource = new EventSource('/api/sse/stream?token=' + encodeURIComponent(token));
      window._asgardSSE = _sseSource;

      /**
       * ДОБОР ПРОПУЩЕННЫХ ЗВОНКОВ (12.11.2026).
       * Сервер рестартует при каждом деплое (29 раз за день) — SSE рвётся,
       * и `call:incoming`, отправленный в момент разрыва, теряется навсегда:
       * EventSource не отдаёт историю. Оператор не видит ни баннера, ни строки.
       * При каждом (пере)подключении спрашиваем /api/telephony/active и
       * досоздаём баннер по ещё звонящим PBX-звонкам.
       */
      _sseSource.addEventListener('open', () => {
        setTimeout(() => { recoverMissedRings(); }, 900);
      });

      function recoverMissedRings() {
        const P = window.AsgardPhone;
        // Не мешаем живому звонку: если уже звонит/говорим — ничего не трогаем.
        if (P && P.getState && P.getState() !== 'offline' && P.getState() !== 'on_line_mobile'
            && P.getState() !== 'on_line_browser') {
          return;
        }
        if (P && P.isInCallOrRinging && P.isInCallOrRinging()) return;
        const token = localStorage.getItem('asgard_token');
        if (!token) return;
        fetch('/api/telephony/active', { headers: { Authorization: 'Bearer ' + token } })
          .then((r) => (r.ok ? r.json() : null))
          .then((d) => {
            if (!d || !Array.isArray(d.pbx)) return;
            const now = Date.now();
            for (const c of d.pbx) {
              const started = c.started_at ? new Date(c.started_at).getTime() : 0;
              // Только свежие (2.5 мин) и только свои: чужой звонок не показываем.
              if (!started || now - started > 150000) continue;
              const mapped = mapCallSsePayload({
                call_id: c.call_id || ('pbx_' + c.pbx_uid),
                pbx_uid: c.pbx_uid,
                // channel из /active, если есть; иначе перевод идёт по pbx_uid
                // (AMI Uniqueid-фолбэк 24.11.2026). Раньше channel всегда
                // терялся при доборе — при пустом Exten получали 409.
                channel: c.channel || c.agi_channel || null,
                from_number: c.client_number || c.from_number,
                history_id: c.id,
                via: 'mobile',
                is_duty: true,
                recovered: true,
              });
              if (!mapped.pbx_uid) continue;
              notifyIncomingCall(mapped);
              break; // один активный — достаточно
            }
          })
          .catch(() => {});
      }

      // Глобальные уведомления о тендерах
      _sseSource.addEventListener('tender:new_assignment', (e) => {
        try {
          const data = JSON.parse(e.data);
          toast('Тендер назначен', `Вам назначен тендер от ${data.customer_name || 'заказчика'}`);
        } catch(_) {}
      });

      _sseSource.addEventListener('tender:new_estimation', (e) => {
        try {
          const data = JSON.parse(e.data);
          toast('Новый просчёт', `Тендер #${data.tender_id} — ${data.customer_name || ''}`);
        } catch(_) {}
      });

      _sseSource.addEventListener('tender:status_changed', (e) => {
        try {
          const data = JSON.parse(e.data);
          toast('Статус тендера', `${data.customer_name || ''}: ${data.old_status} → ${data.new_status}`);
        } catch(_) {}
      });

      function mapCallSsePayload(raw) {
        if (!raw || typeof raw !== 'object') return raw;
        return {
          call_id: raw.call_id || raw.callId || (raw.pbx_uid ? 'pbx_' + raw.pbx_uid : null) || raw.uniqueid,
          pbx_uid: raw.pbx_uid || (raw.call_id ? String(raw.call_id).replace(/^pbx_/, '') : null),
          channel: raw.channel || null,
          history_id: raw.history_id || null,
          // via='mobile' → звонок на телефон оператора: в браузере только баннер,
          // без рингтона и без WebRTC. Перевод доступен по pbx_uid.
          via: raw.via || null,
          is_duty: !!raw.is_duty,
          caller: raw.caller || raw.from || raw.from_number || raw.caller_number || raw.fromNumber,
          caller_name: raw.caller_name || raw.callerName,
          client_name: raw.client_name || raw.clientName,
          client_company: raw.client_company || raw.clientCompany,
          called: raw.called || raw.to || raw.to_number,
          summary: raw.summary,
          type: raw.type || raw.event_type,
          lookup: {
            name: raw.client_name || raw.clientName,
            company: raw.client_company || raw.clientCompany,
            type: raw.lookup_type,
          },
        };
      }

      function notifyIncomingCall(data) {
        const mapped = mapCallSsePayload(data);
        const P = window.AsgardPhone;
        // Звонок ушёл на мобильный (или это дежурный через фолбэк): телефон
        // уже звонит, браузер молчит. Показываем тихий баннер — по клику
        // карточка с переводом. Признак не зависит от receive_mode оператора:
        // сервер сам ставит via='mobile' или is_duty, когда звонит на телефон.
        if (mapped.via === 'mobile' || mapped.is_duty) {
          if (P && P.applyMobileIncoming) {
            P.applyMobileIncoming({
              number: mapped.caller,
              channel: mapped.channel,
              pbx_uid: mapped.pbx_uid,
              call_id: mapped.call_id,
              history_id: mapped.history_id,
              lookup: mapped.lookup,
              is_duty: mapped.is_duty,
            });
          } else {
            document.dispatchEvent(new CustomEvent('asgard-phone', {
              detail: { type: 'incoming_mobile', number: mapped.caller, callMeta: mapped },
            }));
          }
          // Страховка: если ядро ещё не инициализировано (страница только что
          // открылась, скрипты не доехали) — показываем баннер напрямую.
          // Раньше в этом случае не происходило ничего, и звонок «не видели».
          if (!P || !P.applyMobileIncoming) {
            try {
              if (window.AsgardTelephonyPopup && AsgardTelephonyPopup.showIncoming) {
                AsgardTelephonyPopup.showIncoming(mapped);
              }
            } catch (_) {}
          }
          return;
        }
        if (P && P.getState && P.getState() !== 'offline') {
          if (P.applyIncoming) {
            P.applyIncoming({
              number: mapped.caller,
              channel: mapped.channel,
              pbx_uid: mapped.pbx_uid,
              call_id: mapped.call_id,
              history_id: mapped.history_id,
              lookup: mapped.lookup,
            });
          } else {
            document.dispatchEvent(new CustomEvent('asgard-phone', {
              detail: { type: 'incoming', number: mapped.caller, callMeta: mapped },
            }));
          }
          return;
        }
        if (window.AsgardTelephonyPopup) window.AsgardTelephonyPopup.showIncoming(mapped);
      }

      _sseSource.addEventListener('call:incoming', (e) => {
        try { notifyIncomingCall(JSON.parse(e.data)); } catch (_) {}
      });

      _sseSource.addEventListener('call:connected', (e) => {
        try {
          const data = mapCallSsePayload(JSON.parse(e.data));
          if (window.AsgardPhone && AsgardPhone.getState() !== 'offline') {
            document.dispatchEvent(new CustomEvent('asgard-phone', { detail: { type: 'connected', number: data.caller } }));
          } else if (window.AsgardTelephonyPopup) {
            window.AsgardTelephonyPopup.showConnected(data);
          }
        } catch (_) {}
      });

      _sseSource.addEventListener('call:ended', (e) => {
        try {
          if (window.AsgardTelephonyPopup) window.AsgardTelephonyPopup.hide();
        } catch (_) {}
        // БАННЕР ЗВОНКА НА МОБИЛЬНЫЙ (16.11.2026).
        //
        // Жалоба: «завершил звонок — баннер не ушёл, пришлось нажимать
        // "Я ответил" и "Завершить"». Раньше call:ended закрывал ТОЛЬКО
        // попап телефонии, а тихий баннер (.ph-card--quiet) и панель дока
        // оставались висеть. Здесь закрываем всё, что осталось от звонка.
        try {
          var data = {};
          try { data = JSON.parse(e.data || '{}'); } catch (_) {}
          var P = window.AsgardPhone;
          var meta = P && P.getCallMeta ? P.getCallMeta() : null;
          // Реагируем, если это мобильный звонок (наш баннер) или звонок
          // вообще закончился — состояние должно вернуться в 'idle'.
          var isMobile = data.via === 'mobile'
            || (meta && meta.via === 'mobile')
            || (P && P.isMobileReceive && P.isMobileReceive());
          if (window.AsgardPhoneUI && typeof window.AsgardPhoneUI.applyCallEnded === 'function') {
            window.AsgardPhoneUI.applyCallEnded({ mobile: isMobile, data: data });
          } else {
            document.dispatchEvent(new CustomEvent('asgard-phone', {
              detail: { type: 'ended', mobile: isMobile, data: data },
            }));
          }
        } catch (err) {
          console.warn('[SSE] call:ended handling failed:', err && err.message);
        }
      });

      _sseSource.addEventListener('call:missed', (e) => {
        try {
          if (window.AsgardTelephonyPopup) window.AsgardTelephonyPopup.hide();
        } catch (_) {}
      });

      // ПРАВКА F (16.10.2026): линию забрал другой сотрудник. Раньше это событие
      // по SSE НЕ обрабатывалось — оператор думал, что он «на линии», хотя в БД
      // on_line уже снят (инцидент: «оба на линии», звонок в браузер не приходит).
      // MULTI-LINE (V442): на линии может быть несколько человек. Событие
      // приходит, когда состав линии меняется (кто-то встал/сошёл).
      _sseSource.addEventListener('call:line_join', (e) => {
        try {
          const data = JSON.parse(e.data || '{}');
          document.dispatchEvent(new CustomEvent('asgard-phone', {
            detail: { type: 'on_line_count', data, count: data && data.on_line_count },
          }));
        } catch (_) {}
      });

      _sseSource.addEventListener('call:line_taken', (e) => {
        try {
          const data = JSON.parse(e.data || '{}');
          const P = window.AsgardPhone;
          // ИНЦИДЕНТ 27.10.2026: снятие линии (stale heartbeat / конец смены)
          // НЕ должно рвать активный разговор. applyLineTaken сам решает:
          // идёт разговор → оставляем медиа (keptCall=true).
          let kept = !!data.in_call;
          if (P && P.getState && P.getState() !== 'offline') {
            try {
              const r = P.applyLineTaken ? P.applyLineTaken(data) : (P.goOffline(), null);
              if (r && r.keptCall) kept = true;
            } catch (_) {}
          }
          document.dispatchEvent(new CustomEvent('asgard-phone', {
            detail: { type: 'line_taken', by_user_id: data.by_user_id, reason: data.reason, in_call: kept },
          }));
          if (window.AsgardUI && AsgardUI.toast) {
            AsgardUI.toast(
              'Телефон',
              kept
                ? 'Вы сняты с линии (нет активности). Разговор продолжается'
                : 'Вы сняты с линии',
              'warn'
            );
          }
        } catch (_) {}
      });

      _sseSource.addEventListener('call:agi_event', (e) => {
        try {
          const data = JSON.parse(e.data);
          if (window.AsgardPhone && AsgardPhone.getState() !== 'offline') return;
          if (window.AsgardTelephonyPopup && window.AsgardTelephonyPopup.handleAgiEvent) {
            window.AsgardTelephonyPopup.handleAgiEvent(data);
          }
        } catch (_) {}
      });

      // Real-time notification badge update
      _sseSource.addEventListener('notification', (e) => {
        try {
          const data = JSON.parse(e.data);
          if (data.unread_count !== undefined) {
            updateNotifBadges(data.unread_count);
          }
          if (data.title) {
            toast(data.title, data.message || '', 'ok');
          }
        } catch(_) {}
      });

      _sseSource.addEventListener('error', () => {
        // D-309: отличаем «токен мёртв» от «сеть дёрнулась». EventSource на 401
        // закрывается навсегда; проверяем сессию дешёвым запросом.
        // ВАЖНО: /api/version НЕ подходит — он публичный и отдаёт 200 даже с
        // мусорным токеном (проверено на проде), поэтому проверка на нём была
        // мёртвым кодом. /api/auth/me идёт через fastify.authenticate → 401.
        if (_sseAuthDead) return;
        try { if (_sseSource) { _sseSource.close(); _sseSource = null; } } catch (_) {}
        try { if (window._asgardSSE) window._asgardSSE = null; } catch (_) {}
        _sseRetry += 1;
        const token = localStorage.getItem('asgard_token');
        if (!token) { stopGlobalSSE('нет токена'); return; }
        fetch('/api/auth/me', { headers: { Authorization: 'Bearer ' + token }, cache: 'no-store' })
          .then((r) => {
            // D-309 (регресс входа): стоп — ТОЛЬКО 401. 403 = «сессия жива,
            // но действие запрещено» (нужен PIN / нет прав / смена пароля).
            // Ошибочный стоп на 403 стирал токен до ввода PIN и блокировал вход.
            if (r.status === 401) { stopGlobalSSE('HTTP 401'); return; }
            setTimeout(initGlobalSSE, sseRetryDelay());
          })
          .catch(() => setTimeout(initGlobalSSE, sseRetryDelay()));
      });
    } catch(e) {
      console.warn('[SSE] Global init error:', e);
    }
  }

  // D-309: даём auth.js точку остановки потока при logout.
  // fromLogout: true — иначе logout() снова вызовет нас и получится рекурсия.
  window._sseSourceStop = () => { stopGlobalSSE('logout', { fromLogout: true }); };

  // v8.0.0 — Push notification deep linking
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', function(e) {
      if (e.data && e.data.type === 'NOTIFICATION_CLICK' && e.data.url) {
        var url = e.data.url;
        // If it's a hash route, navigate
        if (url.startsWith('#/') || url.startsWith('/#/')) {
          location.hash = url.replace(/^\/#/, '#');
        } else if (url.startsWith('/')) {
          location.hash = '#' + url;
        }
      }
    });
  }

  // Expose boot for self-test harness
  window.AsgardApp = window.AsgardApp || {};
  window.AsgardApp.boot = boot;

  if(window.ASGARD_SELFTEST) return;

  boot({startRouter:true}).catch(e=>{
    console.error(e);
    toast("Ошибка запуска", e.message||String(e), "err", 7000);
    $("#app").innerHTML = `<div style="padding:18px;color:var(--t1)">Ошибка запуска: ${esc(e.message||e)}</div>`;
  });

  // v8.4.0 — Yandex-style offline/online indicator
  (function() {
    var offDiv = document.createElement('div');
    offDiv.id = 'offlineIndicator';
    offDiv.className = 'm-offline-bar';
    offDiv.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="vertical-align:-3px"><line x1="1" x2="23" y1="1" y2="23"/><path d="M16.72 11.06A10.94 10.94 0 0 1 19 12.55"/><path d="M5 12.55a10.94 10.94 0 0 1 5.17-2.39"/><path d="M10.71 5.05A16 16 0 0 1 22.56 9"/><path d="M1.42 9a15.91 15.91 0 0 1 4.7-2.88"/><path d="M8.53 16.11a6 6 0 0 1 6.95 0"/><line x1="12" x2="12.01" y1="20" y2="20"/></svg> Нет подключения к интернету';
    offDiv.style.display = 'none';
    document.body.appendChild(offDiv);

    function updateOnlineStatus() {
      if (!navigator.onLine) {
        offDiv.style.display = 'flex';
        offDiv.classList.add('show');
      } else {
        offDiv.classList.remove('show');
        setTimeout(function() { offDiv.style.display = 'none'; }, 400);
        // Show brief "back online" toast
        if (window.AsgardMobileUI && AsgardMobileUI.mToast) {
          AsgardMobileUI.mToast('Подключение восстановлено', 'ok');
        }
      }
    }
    window.addEventListener('online', updateOnlineStatus);
    window.addEventListener('offline', updateOnlineStatus);
    // Check on load
    if (!navigator.onLine) updateOnlineStatus();
  })();

})();
