'use strict';
/**
 * Тесты МТР. Проверяют главное: агрегацию (603 позиции ≠ 603 строки),
 * разметку склад/закупка и то, что неподтверждённая цена помечается, а не
 * уходит в итог молча.
 */

const path = require('path');
const mtr = require(path.join(__dirname, '..', 'src', 'services', 'mtr-pipeline'));

let pass = 0;
let fail = 0;
function check(name, fn) {
  try { fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; console.log('FAIL ' + name + ' — ' + e.message); }
}
async function checkAsync(name, fn) {
  try { await fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; console.log('FAIL ' + name + ' — ' + e.message); }
}
function eq(a, b, msg) {
  if (a !== b) throw new Error((msg || '') + ` expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
}

/** Фейковая БД: отвечает по ключевому слову. */
function fakeDb(rules) {
  return {
    query: async (sql, params) => {
      const words = (params || []).slice(1).map((p) => String(p).replace(/%/g, '').toLowerCase());
      for (const [kw, rows] of Object.entries(rules || {})) {
        if (words.some((w) => kw.includes(w) || w.includes(kw))) return { rows };
      }
      return { rows: [] };
    }
  };
}

(async () => {
  // ── Агрегация ────────────────────────────────────────────────────────────
  check('219 одинаковых позиций дают ОДНУ строку шланга', () => {
    const positions = Array.from({ length: 219 }, () => ({
      name: 'Гидрочистка трубок теплообменника', objects: 1
    }));
    const needs = mtr.deriveNeeds({ positions });
    const hoses = needs.filter((n) => /шланг/i.test(n.name));
    eq(hoses.length, 1, 'шланг должен быть одной строкой');
    if (hoses[0].qty < 2) throw new Error('количество не накопилось: ' + hoses[0].qty);
  });

  check('603 позиции не дают 603 строки МТР', () => {
    const positions = Array.from({ length: 603 }, (_, i) => ({
      name: i % 2 ? 'Гидрочистка трубок' : 'Химическая промывка',
      objects: 1
    }));
    const needs = mtr.deriveNeeds({ positions });
    if (needs.length > 30) throw new Error('строк ' + needs.length + ' — не агрегировано');
    if (needs.length < 3) throw new Error('слишком мало: ' + needs.length);
  });

  check('одинаковые ресурсы суммируются, а не дублируются', () => {
    const needs = mtr.deriveNeeds({
      positions: [
        { name: 'Гидрочистка', objects: 10 },
        { name: 'Гидроочистка', objects: 10 }
      ]
    });
    const names = needs.map((n) => n.name);
    const dupes = names.filter((n, i) => names.indexOf(n) !== i);
    eq(dupes.length, 0, 'дубли: ' + dupes.join(', '));
  });

  // ── Виды работ ───────────────────────────────────────────────────────────
  check('гидро даёт шланг, форсунку, сальник', () => {
    const needs = mtr.deriveNeeds({ positions: [{ name: 'Гидроструйная чистка', objects: 50 }] });
    const hay = needs.map((n) => n.name).join(' ');
    if (!/шланг/i.test(hay)) throw new Error('нет шланга');
    if (!/форсунк/i.test(hay)) throw new Error('нет форсунки');
  });

  check('химия даёт ингибитор, кислоту, нейтрализатор', () => {
    const needs = mtr.deriveNeeds({ positions: [{ name: 'Кислотная промывка котла' }] });
    const hay = needs.map((n) => n.name).join(' ');
    if (!/ингибитор/i.test(hay)) throw new Error('нет ингибитора');
    if (!/нейтрализатор/i.test(hay)) throw new Error('нет нейтрализатора');
  });

  check('сварка даёт электроды, а не шланги', () => {
    const needs = mtr.deriveNeeds({ positions: [{ name: 'Сварочные работы на трубопроводе' }] });
    const hay = needs.map((n) => n.name).join(' ');
    if (!/электрод/i.test(hay)) throw new Error('нет электродов');
    if (/шланг/i.test(hay)) throw new Error('лишний шланг на сварке');
  });

  check('изоляция даёт минвату', () => {
    const needs = mtr.deriveNeeds({ positions: [{ name: 'Теплоизоляция трубопровода' }] });
    if (!needs.some((n) => /изоляц|минват/i.test(n.name))) throw new Error('нет изоляции');
  });

  check('неизвестный вид работ помечается, а не выдумывает точный ресурс', () => {
    const needs = mtr.deriveNeeds({ positions: [{ name: 'Прочие работы по объекту' }] });
    const unk = needs.find((n) => /уточнить/i.test(n.name));
    if (!unk) throw new Error('нет пометки о нераспознанном виде');
  });

  // ── Количество ───────────────────────────────────────────────────────────
  check('количество округляется вверх — целые единицы', () => {
    const needs = mtr.deriveNeeds({ positions: [{ name: 'Гидрочистка', objects: 3 }] });
    const bad = needs.filter((n) => !Number.isInteger(n.qty));
    eq(bad.length, 0, 'дробные: ' + bad.map((b) => b.name + '=' + b.qty).join(', '));
  });

  check('люди дают СИЗ', () => {
    const needs = mtr.deriveNeeds({ positions: [], people: 10, trips: 2 });
    const gloves = needs.find((n) => /перчатк/i.test(n.name));
    if (!gloves) throw new Error('нет перчаток');
    if (gloves.qty < 20) throw new Error('количество ' + gloves.qty);
  });

  check('пустой ДВ без людей не выдумывает потребность', () => {
    eq(mtr.deriveNeeds({ positions: [] }).length, 0);
  });

  // ── Склад и закупка ──────────────────────────────────────────────────────
  await checkAsync('позиция на складе → source=warehouse, цена 0', async () => {
    const db = fakeDb({ 'шланг': [{ name: 'Шланг РВД 20м', quantity: 10, unit: 'шт' }] });
    const rows = await mtr.resolveMtr({
      db,
      needs: [{ name: 'шланг высокого давления', unit: 'шт', qty: 5, basis: 'гидро' }],
      allowWeb: false
    });
    eq(rows[0].source, 'warehouse');
    eq(rows[0].price, 0);
    eq(rows[0].price_confirmed, true);
    eq(rows[0].stock_enough, true);
  });

  await checkAsync('склада мало → считается дефицит', async () => {
    const db = fakeDb({ 'шланг': [{ name: 'Шланг РВД', quantity: 2, unit: 'шт' }] });
    const rows = await mtr.resolveMtr({
      db,
      needs: [{ name: 'шланг', unit: 'шт', qty: 5 }],
      allowWeb: false
    });
    eq(rows[0].shortfall, 3);
    eq(rows[0].stock_enough, false);
  });

  await checkAsync('нет на складе → purchase и пробел по цене', async () => {
    const db = fakeDb({});
    const rows = await mtr.resolveMtr({
      db,
      needs: [{ name: 'ингибитор коррозии', unit: 'кг', qty: 20 }],
      allowWeb: false
    });
    eq(rows[0].source, 'purchase');
    eq(rows[0].price_confirmed, false);
    if (!rows[0].gap) throw new Error('пробел не помечен');
  });

  // ── Разложение по разделам ───────────────────────────────────────────────
  // ── Изменено 18.11.2026 (D-422) ─────────────────────────────────────────
  // РП: «МТР это оборудование, а вода и ветошь это не МТР». `splitForSmeta`
  // делит теперь ДВАЖДЫ: по источнику (склад/закупка/аренда) И по типу
  // ресурса (`kind`: equipment / consumable / ppe).
  //
  // Материалы больше НЕ попадают в раздел закупки ОБОРУДОВАНИЯ (G): они
  // идут в `materials_purchase`. Это не регресс, а требование — иначе
  // установка, кислота и перчатки считались одной строкой «закупка».
  check('склад → B, закупка оборудования → G, материалы → отдельно', () => {
    const split = mtr.splitForSmeta([
      { source: 'warehouse', name: 'Шланг', qty: 2, price: 0 },
      { source: 'purchase', name: 'Кислота', qty: 10, price: 150 },
      { source: 'purchase', name: 'Ингибитор', qty: 2, price: 500, gap: 'цена не подтверждена' }
    ]);
    // Шланг, кислота и ингибитор — МАТЕРИАЛЫ (kind по имени), не оборудование.
    eq(split.section_b.length, 0);
    eq(split.section_g.length, 0);
    eq(split.materials_purchase.length, 2);
    // Пробел по цене виден: кислота и ингибитор без подтверждённой цены.
    if (!split.gaps.length) throw new Error('пробелы не помечены');
    // Деньги материалов считаются отдельной суммой и входят в cost_sum.
    eq(split.totals.materials_sum, 2500);
    eq(split.totals.cost_sum, 2500);
  });

  check('оборудование уходит в G, аренда в H', () => {
    const split = mtr.splitForSmeta([
      { source: 'purchase', kind: 'equipment', name: 'Установка АВД', qty: 1, price: 350000 },
      { source: 'rent', kind: 'equipment', name: 'Кран', qty: 1, price: 25000 }
    ]);
    eq(split.section_g.length, 1);
    eq(split.section_h.length, 1);
    eq(split.totals.purchase_sum, 350000);
    eq(split.totals.rent_sum, 25000);
  });

  check('склад не попадает в стоимость закупки', () => {
    const split = mtr.splitForSmeta([
      { source: 'warehouse', name: 'Шланг', qty: 2, price: 0 }
    ]);
    eq(split.totals.purchase_sum, 0);
  });

  // ── Полный проход ────────────────────────────────────────────────────────
  await checkAsync('полный проход возвращает разделы и итоги', async () => {
    const db = fakeDb({ 'шланг': [{ name: 'Шланг РВД', quantity: 10, unit: 'шт' }] });
    const res = await mtr.buildMtr({
      db,
      positions: [{ name: 'Гидрочистка', objects: 20 }],
      people: 5,
      trips: 1,
      allowWeb: false
    });
    if (!res.rows.length) throw new Error('нет строк МТР');
    if (!res.totals) throw new Error('нет итогов');
    // ── Изменено 18.11.2026 (D-422) ───────────────────────────────────────
    // Раньше проверялось `warehouse_items + purchase_items == rows.length`,
    // то есть ВСЁ должно было лежать в складе или в закупке оборудования.
    // Теперь есть третья и четвёртая корзины: материалы и СИЗ. Гидрочистка
    // даёт расходники (РВД, форсунки) — это `consumable_items`, а не
    // `purchase_items`. Считаем полную сумму корзин.
    const buckets = ['warehouse_items', 'purchase_items', 'rent_items',
      'consumable_items', 'ppe_items'];
    const sum = buckets.reduce((s, k) => s + (Number(res.totals[k]) || 0), 0);
    eq(sum, res.rows.length);
  });

  await checkAsync('МТР не ноль при живых позициях — главный критерий', async () => {
    // Именно этот дефект чиним: раньше mtr = 0 при 603 позициях объёмов.
    const db = fakeDb({});
    const res = await mtr.buildMtr({
      db,
      positions: [
        { name: 'Гидрочистка трубок', objects: 219 },
        { name: 'Химическая промывка', objects: 5 }
      ],
      people: 5, allowWeb: false
    });
    if (res.rows.length === 0) throw new Error('МТР всё ещё ноль');
  });

  await checkAsync('пустой вход даёт явную причину, а не пустой массив без слов', async () => {
    const res = await mtr.buildMtr({ db: fakeDb({}), positions: [] });
    eq(res.rows.length, 0);
    if (!res.note) throw new Error('нет причины');
  });

  // Регресс 13.11.2026 (тендер 2164): при нуле позиций СИЗ по числу людей
  // давали ОДНУ строку «перчатки защитные» на весь тендер. В карточке это
  // читается как «МТР не работает» — ровно та жалоба, с которой начали.
  await checkAsync('без позиций и без ТЗ МТР пуст, причина внятная', async () => {
    const res = await mtr.buildMtr({ db: fakeDb({}), positions: [], people: 20, trips: 2 });
    eq(res.rows.length, 0, 'строк МТР без позиций и ТЗ');
    eq(res.needs.length, 0, 'потребностей');
    if (!/ТЗ|описани/i.test(String(res.note || ''))) {
      throw new Error('причина не указывает на отсутствие ТЗ: ' + res.note);
    }
  });

  // Обратный случай (жалоба 14.11.2026): объёмов нет, но работы описаны в ТЗ.
  // Отсутствие объёма НЕ означает отсутствие работ — техника по методу.
  await checkAsync('без объёмов, но с текстом работ МТР не пуст', async () => {
    const res = await mtr.buildMtr({
      db: fakeDb({}),
      positions: [],
      works_text: 'Гидроструйная очистка трубных пучков теплообменников, разделка и монтаж крышек',
      people: 8, trips: 2, allowWeb: false
    });
    if (!res.rows.length) throw new Error('МТР пуст, хотя работы описаны в ТЗ');
    const equip = res.rows.filter((r) => r.is_equipment);
    if (!equip.length) throw new Error('техника по методу не определена');
    // Без объёмов количество расчётное — это должно быть видно.
    if (!equip.some((r) => r.provisional || r.qty_basis === 'assumed')) {
      throw new Error('количество выдано за точное, хотя объёмов не было');
    }
  });

  // После ввода объёмов количество пересчитывается по фронтам.
  await checkAsync('с объёмом и аппаратами количество по фронтам, без пометки provisional', async () => {
    const res = await mtr.buildMtr({
      db: fakeDb({}),
      positions: [{
        name: 'Гидроструйная очистка трубного пучка',
        objects: [{ qty: 4 }],
        volume: 4000, unit: 'трубок'
      }],
      people: 8, allowWeb: false
    });
    const equip = res.rows.filter((r) => r.is_equipment);
    if (!equip.length) throw new Error('нет техники');
    // Название установки унифицировано каноном ресурсов: «АВД / Hammelmann»
    // (раньше «установка гидроструйной очистки высокого давления»). Обе
    // формулировки — одна установка, поэтому проверяем по обоим признакам.
    const avd = equip.find((r) => /установк|высокого давлен|авд|hammelmann/i.test(r.name));
    if (!avd) throw new Error('нет установки высокого давления');
    eq(avd.qty, 4, 'количество установок');
    eq(avd.qty_basis, 'fronts', 'базис количества');
    eq(avd.provisional, false, 'пометка provisional');
  });

  // И обратное: одна позиция — МТР уже не пустой и в нём есть техника.
  await checkAsync('одна позиция даёт и технику, и расходники', async () => {
    const res = await mtr.buildMtr({
      db: fakeDb({}),
      positions: [{ name: 'Гидроструйная очистка', objects: [{ qty: 2 }], volume: 400, unit: 'м2' }],
      people: 6, allowWeb: false
    });
    if (!res.rows.length) throw new Error('МТР пуст на живой позиции');
    const equip = res.rows.filter((r) => r.is_equipment);
    if (!equip.length) throw new Error('нет техники на гидроструе');
    if (!equip.some((r) => Number(r.qty) > 1)) throw new Error('количество техники не по числу фронтов');
  });

  console.log('\nитог: ' + pass + ' PASS, ' + fail + ' FAIL');
  process.exit(fail ? 1 : 0);
})();
