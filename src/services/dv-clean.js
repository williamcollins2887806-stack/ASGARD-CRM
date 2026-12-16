'use strict';
/**
 * Санитарная чистка ДВ: убрать строки, по которым нельзя ни посчитать,
 * ни заказать.
 *
 * ── Зачем (дефект 16.11.2026) ─────────────────────────────────────────────
 * На 2159 из 206 позиций 12 пришли как «Позиция без наименования (июнь 2027,
 * ООО Механик)». Это не работы, а служебные строки реестра (пустая колонка
 * наименования + заполненные исполнитель/срок). Они занимают место,
 * мешают читать ДВ и попадают в ТКП пустыми.
 *
 * ── Правило (универсальное, без привязки к тендеру) ───────────────────────
 * Строка бесполезна, если ВСЁ верно:
 *   • имя пустое или является заглушкой («Позиция без наименования», «—»);
 *   • нет объёма;
 *   • нет часов.
 * Если есть объём или часы — строка нужна, имя восстановим из другого поля.
 *
 * Дубли: одинаковые имя + объём + единица + период → оставляем одну.
 */
const PLACEHOLDER_RE = /^(позиция без наименования|без наименования|позиция|—|-|–|n\/a|null)$/i;
const JUNK_ORG_RE = /^(ооо|ао|пао|зао|ип)([^а-яёa-z]|$)/i;

/**
 * Единица по смыслу работы, когда в таблице она потерялась или уехала.
 *
 * ── Дефект 16.11.2026, тендер 2168 (АЭМ, демонтаж шахтной печи) ──────────
 * Ведомость демонтажных работ задана двумя таблицами:
 *
 *     № | Наименование                | Ед.изм. | Кол-во | Масса, т
 *     1.1 | Демонтаж ж/б конструкций  | м³      | 125,72 |
 *     1.2 | Демонтаж металлоконстр.   | т       |        | 103
 *
 * У второй строки колонка «Кол-во» пуста, а 103 стоит в колонке «Масса, т».
 * При разборе текст сплющился в одну линию, и «103» попало в объём, а единицей
 * стала соседняя «м» (от «м³» предыдущей строки). В итоге: «Демонтаж
 * металлоконструкций — 103 м». Норма демонтажа металла берёт тонны, получила
 * метры и отказалась считать — позиция выпала из 8 673 чел·ч.
 *
 * Признак ошибки: у позиции единица длины, а сама работа по смыслу меряется
 * массой (демонтаж конструкций, резка металла, монтаж металлоконструкций).
 * Восстанавливаем тонны только в этом случае — это не догадка о числе, число
 * уже стоит в ДВ, мы исправляем единицу.
 */
const BY_MASS_RE = /демонтаж|монтаж|резк|металлоконструкц|металлолом|скрап/i;

function fixMassUnit(p) {
  if (!p || typeof p !== 'object') return p;
  const vol = Number(p.volume);
  if (!(vol > 0)) return p;
  const unit = String(p.unit || '').trim().toLowerCase();
  // Только длина: именно её подставлял парсер из соседней «м³»/«п.м».
  if (!/^(м|м\.|п\.?м|пог\.?м|метр|метров)$/.test(unit)) return p;
  const name = String(p.name || '');
  if (!BY_MASS_RE.test(name)) return p;
  p.unit = 'т';
  p.unit_fixed = 'm';
  return p;
}

module.exports = { cleanPositions, isPlaceholderName, fixMassUnit };

function isPlaceholderName(name) {
  const n = String(name || '').trim();
  if (!n) return true;
  if (PLACEHOLDER_RE.test(n)) return true;
  // «Позиция без наименования (июнь 2027, ООО Механик)» — заглушка с хвостом.
  if (/^позиция без наименования/i.test(n)) return true;
  return false;
}

/**
 * Почистить список позиций ДВ.
 * @param {Array} positions
 * @returns {{positions:Array, removed:Array, deduped:number}}
 */
function cleanPositions(positions) {
  const list = Array.isArray(positions) ? positions : [];
  const removed = [];
  const kept = [];
  const seen = new Set();

  for (const p of list) {
    if (!p || typeof p !== 'object') continue;
    const name = String(p.name || '').trim();
    const vol = Number(p.volume);
    const mh = Number(p.mh);
    const hasMeasure = (vol > 0) || (mh > 0);

    // Заглушка без меры — выбрасываем.
    if (isPlaceholderName(name) && !hasMeasure) {
      removed.push({ name: name || '(пусто)', reason: 'заглушка без объёма и часов' });
      continue;
    }
    // Имя — название организации: это не работа. Оставляем только если
    // есть объём (тогда имя восстановится по номеру позиции).
    if (JUNK_ORG_RE.test(name) && !hasMeasure) {
      removed.push({ name, reason: 'наименование — организация, без объёма' });
      continue;
    }

    // Дубль: то же имя + объём + единица + период.
    const key = [
      name.toLowerCase().replace(/\s+/g, ' '),
      p.volume == null ? '—' : String(p.volume),
      String(p.unit || '').toLowerCase(),
      String(p.period || p.period_start || '').toLowerCase()
    ].join('|');
    if (seen.has(key)) {
      removed.push({ name, reason: 'дубль' });
      continue;
    }
    seen.add(key);
    kept.push(fixMassUnit(p));
  }

  return { positions: kept, removed, deduped: removed.filter((r) => r.reason === 'дубль').length };
}

module.exports = { cleanPositions, isPlaceholderName };
