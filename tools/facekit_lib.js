'use strict';
/**
 * Общие хелперы импорта FaceKit → склад CRM.
 */

const PATHS = {
  positions: [
    'C:/Users/Nikita-ASGARD/Downloads/2026-11-10_Позиции.xlsx',
    'C:/Users/Nikita-ASGARD/Downloads/2026-11-10_Позиции (1).xlsx',
    'C:/Users/Nikita-ASGARD/Downloads/2026-11-10_Позиции (2).xlsx',
  ],
  history: 'C:/Users/Nikita-ASGARD/Downloads/2026-11-10_История.xlsx',
};

const SITE_MAP = [
  { re: /королев|korolev/i, site: 'korolev', label: 'Королёв', note: 'Местонахождение: склад Королёв' },
  { re: /астрахан|агпз|agpz/i, site: 'astrakhan', label: 'Астрахань', note: 'Местонахождение: склад Астрахань' },
];
// В mapSite строка дополнительно fold ё→е перед матчем.

/** Разговорные → канон (ключ = lower без пробелов/дефисов в упрощённом виде). */
const NAME_DICT = {
  пду3: 'Самоспасатель ПДУ-3',
  пду: 'Самоспасатель ПДУ-3',
  самоспасательпду3: 'Самоспасатель ПДУ-3',
  пш10: 'Противогаз шланговый ПШ-10',
  пш: 'Противогаз шланговый ПШ-10',
  привязьвысота: 'Привязь страховочная высотная',
  эрис41: 'Газоанализатор ЭРИС-41',
  пгэрис4142: 'Газоанализатор портативный ПГ ЭРИС-414-2',
  пгэрис414: 'Газоанализатор портативный ПГ ЭРИС-414',
  газоанализаторпортативныйпгэрис4142: 'Газоанализатор портативный ПГ ЭРИС-414-2',
  портативныйгазоанализаторпгэрис4142: 'Газоанализатор портативный ПГ ЭРИС-414-2',
  рвд750бар: 'Рукав высокого давления 750 бар',
  кувалда2кг: 'Кувалда 2 кг',
  насосдренажный: 'Насос дренажный',
  насоспогружнойдренажный: 'Насос дренажный погружной',
  насоссадовый: 'Насос садовый',
  удлинитель50метровнакатушке3х25: 'Удлинитель силовой на катушке 50 м 3×2.5',
  удлинитель30метров: 'Удлинитель силовой 30 м',
  ящиккрасныйавто4: 'Ящик инструментальный автомобильный №4',
  тальцепная3тонны: 'Таль цепная 3 т',
  заимдлятали: 'Зажим для тали',
  зажимдлятали: 'Зажим для тали',
  тележкадлятали: 'Тележка для тали',
  ножницыгидравлические: 'Ножницы гидравлические',
  светильникголовнойвзрывозащищённыйнгр: 'Светильник головной взрывозащищённый НГР',
  светильникголовнойвзрывозащищенныйнгр: 'Светильник головной взрывозащищённый НГР',
  баллонметалокампазитный: 'Баллон металлокомпозитный',
  баллонметалокомпозитныйоблегчённыйтипаrbmkt6: 'Баллон металлокомпозитный облегчённый RBMKT',
  эндоскопмегеон: 'Эндоскоп МЕГЕОН',
  счётчикводы: 'Счётчик воды',
  счетчикводы: 'Счётчик воды',
  сварочныйаппаратдляполиэтиленовыхтруб: 'Аппарат для сварки полиэтиленовых труб',
};

const BRAND_CANON = {
  makita: 'MAKITA',
  vento: 'VENTO',
  petzl: 'PETZL',
  fubag: 'FUBAG',
  patriot: 'PATRIOT',
  dewalt: 'DEWALT',
  wilo: 'WILO',
  drager: 'DRAGER',
  jonnesway: 'JONNESWAY',
  'king tony': 'KING TONY',
  armotech: 'ARMOTECH',
  gigant: 'GIGANT',
  resanta: 'РЕСАНТА',
  ресанта: 'РЕСАНТА',
};

const CATEGORY_TO_EQ = [
  { re: /экипировк|безопасн|сиз/i, cat: 'Спецодежда и СИЗ' },
  { re: /электроинструмент|пневматик/i, cat: 'Инструмент' },
  { re: /ручной инструмент/i, cat: 'Инструмент' },
  { re: /измерител|сигнализатор|анализатор/i, cat: 'Измерительные приборы' },
  { re: /хим/i, cat: 'Химия и реагенты' },
  { re: /насос|мойк|мотопомп|кран|лебед|таль|строп|станк|вентилятор|теплогенерат|кондиционер|оргатехн|хранен|труб|шланг|теплообмен/i, cat: 'Оборудование' },
  { re: /осветит/i, cat: 'Оборудование' },
];

function s(v) {
  if (v == null) return '';
  return String(v).replace(/\u00a0/g, ' ').trim();
}

function normKey(name) {
  return s(name)
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^a-zа-я0-9]+/gi, '');
}

function mapSite(whName) {
  const t = s(whName);
  if (!t) return { site: 'unknown', label: '', note: '' };
  const fold = t.replace(/ё/gi, 'е');
  for (const m of SITE_MAP) {
    if (m.re.test(fold) || m.re.test(t)) return { site: m.site, label: m.label, note: m.note };
  }
  return { site: 'unknown', label: t, note: `Местонахождение: ${t}` };
}

function isGarbageName(name) {
  const t = s(name);
  if (!t) return true;
  if (/^#ref/i.test(t)) return true;
  if (/^(тест|test|xxx|null|undefined|n\/a|-)$/i.test(t)) return true;
  if (t.length <= 1) return true;
  // \W в JS ASCII-only: кириллица ошибочно считалась мусором
  if (!/[a-zа-яё]/i.test(t)) return true;
  return false;
}

function titleCaseRu(str) {
  const t = s(str);
  if (!t) return t;
  // только первая буква — не Title Case каждого слова
  return t.charAt(0).toUpperCase() + t.slice(1);
}

function canonBrand(brand) {
  const t = s(brand);
  if (!t) return '';
  const k = t.toLowerCase();
  if (BRAND_CANON[k]) return BRAND_CANON[k];
  return t;
}

function normalizeName(raw, brand) {
  const rawName = s(raw);
  if (isGarbageName(rawName)) {
    return { ok: false, reason: 'garbage', raw: rawName, canonical: '', review: false };
  }
  const key = normKey(rawName);
  if (NAME_DICT[key]) {
    return { ok: true, reason: 'dict', raw: rawName, canonical: NAME_DICT[key], review: false };
  }
  // уже похоже на нормальное длинное имя
  let canonical = rawName.replace(/\s+/g, ' ').replace(/[,\s]+$/g, '');
  canonical = titleCaseRu(canonical);
  // бренды в имени оставляем; отдельно brand
  const b = canonBrand(brand);
  const looksSlang = rawName.length <= 12 && !/\s/.test(rawName) && /[а-яa-z]/i.test(rawName);
  const review = looksSlang || /^[а-я]{1,6}\d+$/i.test(rawName);
  return { ok: true, reason: looksSlang ? 'slang_guess' : 'cleanup', raw: rawName, canonical, brand: b, review };
}

function mapFacekitStatus(row) {
  const st = s(row.status);
  const wh = s(row.warehouse);
  const holder = s(row.responsible);
  if (/списан/i.test(st)) return { status: 'written_off', reason: 'Списан (FaceKit)' };
  if (/утерян/i.test(st)) return { status: 'written_off', reason: 'Утерян (FaceKit)' };
  if (/сломан/i.test(st)) return { status: 'broken', reason: 'Сломан (FaceKit)' };
  if (/активн/i.test(st) || !st) {
    if (wh) return { status: 'on_warehouse', reason: null };
    if (holder) return { status: 'issued', reason: null };
    return { status: 'on_warehouse', reason: null };
  }
  return { status: 'on_warehouse', reason: st || null };
}

function parsePrice(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return Math.round(v * 100) / 100;
  const n = Number(String(v).replace(/\s/g, '').replace(',', '.'));
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n * 100) / 100;
}

function parseFacekitDate(v) {
  const t = s(v);
  if (!t || t === 'null') return null;
  // 12.08.2026 10:11:44
  const m = t.match(/^(\d{2})\.(\d{2})\.(\d{4})(?:\s+(\d{2}):(\d{2}):(\d{2}))?/);
  if (m) {
    const iso = `${m[3]}-${m[2]}-${m[1]}T${m[4] || '00'}:${m[5] || '00'}:${m[6] || '00'}`;
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  const d = new Date(t);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function extractPersonName(raw) {
  let t = s(raw);
  if (!t) return '';
  // "ФИО (Должность) ООО ..."
  t = t.replace(/\s*\(.*?\)\s*/g, ' ');
  t = t.replace(/\s*ООО\s*["«].*$/i, '');
  t = t.replace(/\s+/g, ' ').trim();
  return t;
}

function personMatchKey(raw) {
  const t = extractPersonName(raw).toLowerCase().replace(/ё/g, 'е');
  const parts = t.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return `${parts[0]} ${parts[1]}`;
  return t;
}

function mapCategoryName(facekitCat) {
  const t = s(facekitCat);
  for (const m of CATEGORY_TO_EQ) {
    if (m.re.test(t)) return m.cat;
  }
  return 'Оборудование';
}

function classifyHistoryMove(row) {
  const typ = s(row.type);
  const fr = s(row.from_wh);
  const to = s(row.to_wh);
  const fromSt = s(row.from_status);
  const toSt = s(row.to_status);
  const frm = s(row.from_person);
  const too = s(row.to_person);
  if (typ === 'MATERIALS') return 'materials';
  if (fromSt || toSt) {
    if (/сломан/i.test(toSt)) return 'to_broken';
    if (/списан|утерян/i.test(toSt)) return 'to_written_off';
    return 'status_change';
  }
  if (fr && to && fr !== to) return 'transfer_wh';
  if (fr && !to && too) return 'issue';
  if (to && !fr && frm) return 'return';
  if (to && !fr && !frm && !too) return 'intake';
  if (!fr && !to && too && !frm) return 'assign';
  if (!fr && !to && frm && too) return 'reassign';
  if (!fr && !to && frm && !too) return 'return_like';
  return 'other';
}

module.exports = {
  PATHS,
  SITE_MAP,
  NAME_DICT,
  s,
  normKey,
  mapSite,
  isGarbageName,
  normalizeName,
  mapFacekitStatus,
  parsePrice,
  parseFacekitDate,
  extractPersonName,
  personMatchKey,
  mapCategoryName,
  classifyHistoryMove,
  canonBrand,
};
