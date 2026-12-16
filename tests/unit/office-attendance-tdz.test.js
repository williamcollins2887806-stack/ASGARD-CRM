'use strict';

/**
 * Ловит TDZ-ошибку «Cannot access 'X' before initialization».
 *
 * 17.11.2026 выкатка «Моих часов» уронила /api/office-attendance/month в 500:
 * в people.map() вызывался summarizeDays(…, { currentIso: todayIso }),
 * а `const todayIso` объявлялся на 60 строк НИЖЕ. node --check такое не видит —
 * синтаксис валиден, падает только в рантайме.
 *
 * Метод: разбираем файл через @babel/parser и для каждой функции проверяем,
 * что ни одна const/let не используется раньше своего объявления в ТОЙ ЖЕ
 * функции. Это точная проверка области видимости, без ложных срабатываний
 * на SQL-строках и объектных литералах.
 *
 * Запуск: npx jest --selectProjects unit --testPathPattern office-attendance-tdz
 */

const path = require('path');
const fs = require('fs');

const ROUTE = path.join(__dirname, '..', '..', 'src', 'routes', 'office-attendance.js');
/** Фронт: здесь 17.11.2026 повторно упало «Cannot access 'PUSH_QUOTES'». */
const FRONT = path.join(__dirname, '..', '..', 'public', 'assets', 'js', 'office_schedule.js');
/** График отпусков — переписан 17.11.2026 (один месяц на всю ширину). */
const FRONT_VACATION = path.join(__dirname, '..', '..', 'public', 'assets', 'js', 'vacation_schedule.js');

/** Обход AST: собрать все Function-узлы с их диапазонами. */
function walkFunctions(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const n of node) walkFunctions(n, out);
    return out;
  }
  if (['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(node.type)) {
    out.push(node);
  }
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'leadingComments' || key === 'trailingComments') continue;
    walkFunctions(node[key], out);
  }
  return out;
}

/**
 * Сбор «чтений» идентификаторов в поддереве.
 *
 * Важно: заходим и во ВЛОЖЕННЫЕ функции — именно там живёт наш баг
 * (`items.map(x => later(x))`). Но параметры вложенных функций и их
 * собственные объявления затеняют внешние имена, поэтому ведём shadowing.
 */
function collectRefs(node, shadowed, refs = []) {
  if (!node || typeof node !== 'object') return refs;
  if (Array.isArray(node)) {
    for (const n of node) collectRefs(n, shadowed, refs);
    return refs;
  }

  // Вход в функцию: её параметры затеняют внешние имена в этом поддереве.
  if (['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(node.type)) {
    const inner = new Set(shadowed);
    for (const p of node.params || []) {
      if (p.type === 'Identifier') inner.add(p.name);
      if (p.type === 'AssignmentPattern' && p.left && p.left.type === 'Identifier') inner.add(p.left.name);
    }
    collectRefs(node.params, inner, refs);
    collectRefs(node.body, inner, refs);
    return refs;
  }

  // Позиция объявления переменной — это не «чтение».
  if (node.type === 'VariableDeclarator') {
    if (node.id && node.id.type === 'Identifier') shadowed = new Set([...shadowed, node.id.name]);
    collectRefs(node.id, shadowed, refs);
    if (node.init) collectRefs(node.init, shadowed, refs);
    return refs;
  }

  // Имя члена/ключа объекта — не ссылка на переменную.
  if (node.type === 'MemberExpression') {
    collectRefs(node.object, shadowed, refs);
    if (node.computed) collectRefs(node.property, shadowed, refs);
    return refs;
  }
  if (node.type === 'ObjectProperty' || node.type === 'Property') {
    if (node.computed) collectRefs(node.key, shadowed, refs);
    collectRefs(node.value, shadowed, refs);
    return refs;
  }

  if (node.type === 'Identifier') {
    if (!shadowed.has(node.name)) refs.push({ name: node.name, start: node.start });
    return refs;
  }

  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'start' || key === 'end') continue;
    collectRefs(node[key], shadowed, refs);
  }
  return refs;
}

describe('office-attendance: нет TDZ внутри функций', () => {
  let parser;
  let ast;
  let src;

  beforeAll(() => {
    src = fs.readFileSync(ROUTE, 'utf8');
    // @babel/parser уже в зависимостях проекта (jest/eslint цепочка).
    try {
      parser = require('@babel/parser');
    } catch (e) {
      parser = null;
    }
    if (parser) {
      ast = parser.parse(src, { sourceType: 'script', plugins: ['optionalChaining'] });
    }
  });

  test('все const/let используются после объявления в той же функции', () => {
    if (!parser) {
      console.warn('@babel/parser недоступен — проверка пропущена');
      return;
    }
    const problems = [];
    const fns = walkFunctions(ast);

    for (const fn of fns) {
      // Тело функции: BlockStatement (у стрелок может быть выражение).
      const body = fn.body;
      if (!body || body.type !== 'BlockStatement') continue;

      // Собираем объявления ТОЛЬКО на верхнем уровне тела этой функции —
      // именно там возникает TDZ (вложенные блоки имеют свою область).
      const decls = new Map();
      for (const stmt of body.body) {
        if (stmt.type === 'VariableDeclaration' && (stmt.kind === 'const' || stmt.kind === 'let')) {
          for (const d of stmt.declarations) {
            if (d.id.type === 'Identifier' && d.init) {
              decls.set(d.id.name, d.id.start);
            }
          }
        }
      }
      if (!decls.size) continue;

      // Ищем использования этих имён во всём теле функции (включая вложенные
      // стрелки) ДО объявления.
      const refs = collectRefs(body, new Set());
      for (const ref of refs) {
        if (!decls.has(ref.name)) continue;
        const declStart = decls.get(ref.name);
        if (ref.start < declStart) {
          const line = src.slice(0, ref.start).split('\n').length;
          const declLine = src.slice(0, declStart).split('\n').length;
          problems.push(
            `строка ${line}: «${ref.name}» использован раньше объявления (строка ${declLine})`
          );
        }
      }
    }

    if (problems.length) {
      throw new Error('TDZ-риск найден:\n' + [...new Set(problems)].join('\n'));
    }
  });

  test('todayIso в /month объявлен до первого использования', () => {
    const monthStart = src.indexOf("fastify.get('/month'");
    expect(monthStart).toBeGreaterThan(-1);
    const nextRoute = src.indexOf('fastify.get(', monthStart + 20);
    const body = src.slice(monthStart, nextRoute > 0 ? nextRoute : src.length);
    const lines = body.split('\n');
    const isComment = (l) => /^\s*(\/\/|\*|\/\*)/.test(l);

    let declLine = -1;
    let firstUseLine = -1;
    lines.forEach((line, i) => {
      if (isComment(line)) return;
      if (declLine < 0 && /const todayIso\s*=/.test(line)) declLine = i;
      if (declLine < 0 && /currentIso:\s*todayIso\b/.test(line)) firstUseLine = i;
    });

    expect(declLine).toBeGreaterThan(-1);
    // Первого использования ДО объявления быть не должно.
    expect(firstUseLine).toBe(-1);
    const count = lines.filter((l) => !isComment(l) && /const todayIso\s*=/.test(l)).length;
    expect(count).toBe(1);
  });

  test('регрессия: специально сломанный образец детектится', () => {
    if (!parser) return;
    // Негативный контроль: этот код — ровно наш баг. Парсер должен показать use<decl.
    const broken = `(async () => {
      const out = items.map((x) => later(x));
      const later = (x) => x;
      return out;
    });`;
    const brokenAst = parser.parse(broken, { sourceType: 'script' });
    const fns = walkFunctions(brokenAst);
    let detected = false;
    for (const fn of fns) {
      if (!fn.body || fn.body.type !== 'BlockStatement') continue;
      const decls = new Map();
      for (const stmt of fn.body.body) {
        if (stmt.type === 'VariableDeclaration') {
          for (const d of stmt.declarations) if (d.id.type === 'Identifier') decls.set(d.id.name, d.id.start);
        }
      }
      for (const ref of collectRefs(fn.body, new Set())) {
        if (decls.has(ref.name) && ref.start < decls.get(ref.name)) detected = true;
      }
    }
    expect(detected).toBe(true);
  });
});

describe('office_schedule.js: фронт не должен падать в TDZ', () => {
  /**
   * 17.11.2026 повторный инцидент: renderGrid() на строке 533 вызывал
   * buildBannersHtml(), а PRAISE_QUOTES/PUSH_QUOTES объявлялись на 1210/1226.
   * const в TDZ → ReferenceError прямо в роутере, график не рисовался вовсе.
   *
   * Здесь идём от корня IIFE и проверяем верхний уровень модуля: ни одно
   * объявление не должно «всплывать» в коде, исполняемом раньше него.
   */
  let parser;
  let ast;
  let src;

  beforeAll(() => {
    src = fs.readFileSync(FRONT, 'utf8');
    try {
      parser = require('@babel/parser');
    } catch (e) {
      parser = null;
    }
    if (parser) ast = parser.parse(src, { sourceType: 'script' });
  });

  /** Позиция первого обращения к имени в исходнике (вне комментариев). */
  function firstUseLine(name) {
    const re = new RegExp('\\b' + name + '\\b');
    const lines = src.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue;
      const stripped = line.replace(/'[^']*'/g, "''").replace(/"[^"]*"/g, '""');
      if (!re.test(stripped)) continue;
      // Пропускаем само объявление.
      if (new RegExp('^\\s*(const|let|var|function)\\s+' + name + '\\b').test(line)) continue;
      return i;
    }
    return -1;
  }

  test('PRAISE_QUOTES и PUSH_QUOTES объявлены до buildBannersHtml и до renderGrid', () => {
    const lines = src.split('\n');
    const declLine = (name) => lines.findIndex((l) => new RegExp('^\\s*const\\s+' + name + '\\s*=').test(l));
    const fnLine = (name) => lines.findIndex((l) => new RegExp('function\\s+' + name + '\\b').test(l));

    for (const name of ['PRAISE_QUOTES', 'PUSH_QUOTES']) {
      const d = declLine(name);
      expect(d).toBeGreaterThan(-1);

      // Объявление должно стоять ВЫШЕ функции, которая их читает.
      const bannersFn = fnLine('buildBannersHtml');
      const gridFn = fnLine('renderGrid') > -1 ? fnLine('renderGrid') : lines.findIndex((l) => /async function renderGrid/.test(l));
      expect(bannersFn).toBeGreaterThan(-1);
      expect(d).toBeLessThan(bannersFn);

      // И выше первого вызова renderGrid (const initialGrid = await renderGrid()).
      const firstCall = lines.findIndex((l) => /await renderGrid\(\)/.test(l));
      if (firstCall > -1) expect(d).toBeLessThan(firstCall);

      // Ровно одно объявление — иначе одно из них снова окажется ниже.
      const count = lines.filter((l) => new RegExp('^\\s*const\\s+' + name + '\\s*=').test(l)).length;
      expect(count).toBe(1);
    }
  });

  test('нет const, читаемых раньше объявления на верхнем уровне модуля', () => {
    if (!parser) return;
    const problems = [];

    // Все функции файла с диапазонами — чтобы понимать, в какой области
    // находится каждое чтение, и не путать локальные `html`/`planMap`
    // с одноимёнными переменными модуля (это было ложное срабатывание).
    const fns = walkFunctions(ast)
      .filter((f) => f.start != null && f.end != null)
      .sort((a, b) => (a.end - a.start) - (b.end - b.start)); // от узких к широким

    /** Все объявления const/let внутри функции (на любом уровне вложенности). */
    function declsIn(fn) {
      const names = new Set();
      (function walk(n) {
        if (!n || typeof n !== 'object') return;
        if (Array.isArray(n)) { n.forEach(walk); return; }
        if (n.type === 'VariableDeclaration') {
          for (const d of n.declarations) {
            if (d.id && d.id.type === 'Identifier') names.add(d.id.name);
          }
        }
        if (n.type === 'FunctionDeclaration' && n.id) names.add(n.id.name);
        for (const k of Object.keys(n)) {
          if (k === 'loc') continue;
          walk(n[k]);
        }
      })(fn.body);
      // Параметры функции тоже затеняют внешние имена.
      for (const p of fn.params || []) {
        if (p.type === 'Identifier') names.add(p.name);
      }
      return names;
    }

    /** Ближайшая (самая узкая) функция, содержащая позицию. */
    function enclosingFn(pos) {
      let best = null;
      for (const f of fns) {
        if (f.start <= pos && pos <= f.end) {
          if (!best || (f.end - f.start) < (best.end - best.start)) best = f;
        }
      }
      return best;
    }

    /** Есть ли выше по цепочке (до модуля) функция, объявляющая это имя. */
    function shadowedByName(pos, name, moduleFn) {
      let cur = enclosingFn(pos);
      while (cur && cur !== moduleFn) {
        if (declsIn(cur).has(name)) return true;
        // Родитель: следующая более широкая функция, содержащая cur
        let parent = null;
        for (const f of fns) {
          if (f === cur) continue;
          if (f.start <= cur.start && cur.end <= f.end) {
            if (!parent || (f.end - f.start) < (parent.end - parent.start)) parent = f;
          }
        }
        cur = parent;
      }
      return false;
    }

    // Модуль — самый широкий IIFE (body with many statements).
    const moduleFn = fns
      .filter((f) => f.body && f.body.type === 'BlockStatement' && f.body.body.length >= 50)
      .sort((a, b) => (b.end - b.start) - (a.end - a.start))[0];
    if (!moduleFn) return;

    const moduleDecls = new Map();
    for (const stmt of moduleFn.body.body) {
      if (stmt.type === 'VariableDeclaration' && (stmt.kind === 'const' || stmt.kind === 'let')) {
        for (const d of stmt.declarations) {
          if (d.id.type === 'Identifier' && d.init) moduleDecls.set(d.id.name, d.id.start);
        }
      }
    }

    const refs = collectRefs(moduleFn.body, new Set());
    for (const ref of refs) {
      if (!moduleDecls.has(ref.name)) continue;
      if (ref.start >= moduleDecls.get(ref.name)) continue;
      // Если имя затенено локальной объявлением — это не TDZ модуля.
      if (shadowedByName(ref.start, ref.name, moduleFn)) continue;
      const line = src.slice(0, ref.start).split('\n').length;
      const dl = src.slice(0, moduleDecls.get(ref.name)).split('\n').length;
      problems.push(`«${ref.name}»: чтение на строке ${line}, объявление на ${dl}`);
    }

    if (problems.length) {
      throw new Error('TDZ на фронте:\n' + [...new Set(problems)].join('\n'));
    }
  });
});

describe('vacation_schedule.js: фронт не должен падать в TDZ', () => {
  /**
   * Тот же класс дефекта, что 17.11.2026 уронил office_schedule.js.
   * График отпусков переписан в тот же день (один месяц на всю ширину,
   * навигация S.viewMonth), поэтому проверяем его тем же методом.
   */
  let parser;
  let ast;
  let src;
  let fns;

  beforeAll(() => {
    src = fs.readFileSync(FRONT_VACATION, 'utf8');
    try {
      parser = require('@babel/parser');
    } catch (_) {
      parser = null;
    }
    if (parser) {
      ast = parser.parse(src, { sourceType: 'script' });
      fns = walkFunctions(ast).filter((f) => f.start != null && f.end != null);
    }
  });

  test('нет const/let, читаемых раньше объявления на верхнем уровне модуля', () => {
    if (!parser) return;

    const problems = [];
    const moduleFn = fns
      .filter((f) => f.body && f.body.type === 'BlockStatement' && f.body.body.length >= 50)
      .sort((a, b) => (b.end - b.start) - (a.end - a.start))[0];
    if (!moduleFn) return;

    const moduleDecls = new Map();
    for (const stmt of moduleFn.body.body) {
      if (stmt.type === 'VariableDeclaration' && (stmt.kind === 'const' || stmt.kind === 'let')) {
        for (const d of stmt.declarations) {
          if (d.id.type === 'Identifier' && d.init) moduleDecls.set(d.id.name, d.id.start);
        }
      }
    }

    const refs = collectRefs(moduleFn.body, new Set());
    for (const ref of refs) {
      if (!moduleDecls.has(ref.name)) continue;
      if (ref.start >= moduleDecls.get(ref.name)) continue;
      const line = src.slice(0, ref.start).split('\n').length;
      const dl = src.slice(0, moduleDecls.get(ref.name)).split('\n').length;
      problems.push(`«${ref.name}»: чтение на строке ${line}, объявление на ${dl}`);
    }
    if (problems.length) throw new Error('TDZ на фронте:\n' + [...new Set(problems)].join('\n'));
  });

  test('viewMonth и currentMonth объявлены до первого использования', () => {
    const lines = src.split('\n');
    const stateLine = lines.findIndex((l) => /^\s*viewMonth:/.test(l));
    const fnLine = lines.findIndex((l) => /function\s+currentMonth\s*\(/.test(l));
    const firstUse = lines.findIndex((l, i) => i > fnLine && /\bcurrentMonth\(\)/.test(l));
    expect(stateLine).toBeGreaterThan(-1);
    expect(fnLine).toBeGreaterThan(-1);
    expect(fnLine).toBeLessThan(firstUse);
  });
});
