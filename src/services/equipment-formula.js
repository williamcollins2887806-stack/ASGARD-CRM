'use strict';
/**
 * Вычислитель формул количества техники из справочника `work_norm_equipment`.
 *
 * ── Зачем отдельный модуль ────────────────────────────────────────────────
 * В БД лежат готовые нормативы количества: `ceil(posts)`, `posts`,
 * `observers`, `exec_per_shift * 2`, `ceil(sections/4)`, `1`, `2`.
 * До 14.11.2026 они не исполнялись ВООБЩЕ: `work-norms.js` читал поле
 * `qty_formula` из каталога, а дальше его никто не использовал — единственное
 * упоминание было в админском CRUD. То есть норматив есть, а расчёт идёт
 * по regex-догадкам в `EQUIPMENT_HINTS`.
 *
 * ── Почему не eval ────────────────────────────────────────────────────────
 * Формулы приходят из БД, то есть их может отредактировать человек через
 * админку. `eval` в серверном процессе на пользовательской строке — это
 * исполнение произвольного кода. Здесь узкий разборщик: только числа,
 * идентификаторы переменных, `+ - * /`, скобки и функции ceil/floor/round/
 * min/max. Всё остальное — ошибка, а не «выполнилось как-нибудь».
 *
 * ── Как считается ─────────────────────────────────────────────────────────
 * Формула возвращает количество единиц техники. Если переменная в формуле
 * не передана в контексте — это НЕ ошибка: возвращаем null, и вызывающий
 * код берёт фолбэк. Так формула `observers` не ломает смету, где
 * наблюдающих нет, а просто говорит «посчитать нечем».
 */

/** Разрешённые функции с числом аргументов. */
const FUNCS = {
  ceil: { min: 1, max: 1, fn: (x) => Math.ceil(x) },
  floor: { min: 1, max: 1, fn: (x) => Math.floor(x) },
  round: { min: 1, max: 2, fn: (x, d) => Math.round(x * 10 ** (d || 0)) / 10 ** (d || 0) },
  abs: { min: 1, max: 1, fn: (x) => Math.abs(x) },
  min: { min: 1, max: 8, fn: (...a) => Math.min(...a) },
  max: { min: 1, max: 8, fn: (...a) => Math.max(...a) }
};

/**
 * Токенизация: числа, идентификаторы, операторы, скобки, запятые.
 * @param {string} src
 * @returns {Array<{t:string,v:any}>}
 */
function tokenize(src) {
  const out = [];
  const s = String(src || '');
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (/\s/.test(ch)) { i += 1; continue; }
    // Число: 4, 4.5, .5
    if (/[0-9.]/.test(ch)) {
      let j = i;
      while (j < s.length && /[0-9.]/.test(s[j])) j += 1;
      const raw = s.slice(i, j);
      const num = Number(raw);
      if (!Number.isFinite(num)) throw new Error('некорректное число: ' + raw);
      out.push({ t: 'num', v: num });
      i = j;
      continue;
    }
    // Идентификатор: латиница/кириллица + цифры + подчёркивание.
    if (/[A-Za-zА-Яа-яЁё_]/.test(ch)) {
      let j = i;
      while (j < s.length && /[A-Za-zА-Яа-яЁё0-9_]/.test(s[j])) j += 1;
      out.push({ t: 'id', v: s.slice(i, j) });
      i = j;
      continue;
    }
    if ('+-*/(),'.includes(ch)) {
      out.push({ t: ch });
      i += 1;
      continue;
    }
    throw new Error('недопустимый символ в формуле: ' + JSON.stringify(ch));
  }
  return out;
}

/**
 * Разбор и вычисление выражения. Рекурсивный спуск с приоритетами:
 *   expr  := term (('+'|'-') term)*
 *   term  := unary (('*'|'/') unary)*
 *   unary := ('-'|'+')? atom
 *   atom  := num | id | id '(' args ')' | '(' expr ')'
 *
 * @param {Array} tokens
 * @param {object} ctx — значения переменных
 */
function evaluate(tokens, ctx) {
  let p = 0;
  const peek = () => tokens[p];
  const eat = (t) => {
    if (!peek() || peek().t !== t) {
      throw new Error('ожидалось ' + JSON.stringify(t) + ', получено ' + JSON.stringify(peek() ? peek().t : 'конец'));
    }
    p += 1;
  };

  const expr = () => {
    let v = term();
    while (peek() && (peek().t === '+' || peek().t === '-')) {
      const op = peek().t;
      p += 1;
      const r = term();
      v = op === '+' ? v + r : v - r;
    }
    return v;
  };

  const term = () => {
    let v = unary();
    while (peek() && (peek().t === '*' || peek().t === '/')) {
      const op = peek().t;
      p += 1;
      const r = unary();
      if (op === '/' && r === 0) throw new Error('деление на ноль');
      v = op === '*' ? v * r : v / r;
    }
    return v;
  };

  const unary = () => {
    if (peek() && (peek().t === '-' || peek().t === '+')) {
      const op = peek().t;
      p += 1;
      const v = unary();
      return op === '-' ? -v : v;
    }
    return atom();
  };

  const atom = () => {
    const tk = peek();
    if (!tk) throw new Error('неожиданный конец формулы');
    if (tk.t === 'num') { p += 1; return tk.v; }
    if (tk.t === '(') {
      p += 1;
      const v = expr();
      eat(')');
      return v;
    }
    if (tk.t === 'id') {
      const name = tk.v;
      p += 1;
      // Функция?
      if (peek() && peek().t === '(') {
        const def = FUNCS[name];
        if (!def) throw new Error('неизвестная функция: ' + name);
        p += 1;
        const args = [];
        if (peek() && peek().t !== ')') {
          args.push(expr());
          while (peek() && peek().t === ',') { p += 1; args.push(expr()); }
        }
        eat(')');
        if (args.length < def.min || args.length > def.max) {
          throw new Error('у ' + name + ' неверное число аргументов: ' + args.length);
        }
        return def.fn(...args);
      }
      // Переменная.
      if (!Object.prototype.hasOwnProperty.call(ctx, name)) {
        // Отсутствие переменной — не ошибка формулы: считаем «нечем».
        const e = new Error('нет значения для ' + name);
        e.missingVar = name;
        throw e;
      }
      const v = Number(ctx[name]);
      if (!Number.isFinite(v)) {
        const e = new Error('нечисловое значение для ' + name);
        e.missingVar = name;
        throw e;
      }
      return v;
    }
    throw new Error('неожиданный токен: ' + JSON.stringify(tk.t));
  };

  const v = expr();
  if (p !== tokens.length) throw new Error('лишние символы в формуле');
  return v;
}

/**
 * Вычислить формулу количества.
 *
 * @param {string|number} formula — «ceil(posts)», «1», «exec_per_shift * 2»
 * @param {object} ctx — { posts, observers, sections, exec_per_shift, ... }
 * @returns {{ok:boolean, qty:number|null, error:string|null, missing:string|null}}
 */
function evalQtyFormula(formula, ctx) {
  const raw = formula == null ? '' : String(formula).trim();
  if (!raw) return { ok: false, qty: null, error: 'формула не задана', missing: null };
  // Простое число — самый частый случай («1», «2»).
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    return { ok: true, qty: Number(raw), error: null, missing: null };
  }
  try {
    const tokens = tokenize(raw);
    const v = evaluate(tokens, ctx || {});
    if (!Number.isFinite(v)) {
      return { ok: false, qty: null, error: 'результат не число', missing: null };
    }
    // Количество не бывает отрицательным; меньше 1 — считаем 1 (нужен хотя бы
    // один экземпляр, если норматив требует технику).
    const qty = Math.max(1, Math.ceil(v));
    return { ok: true, qty, error: null, missing: null };
  } catch (e) {
    return {
      ok: false,
      qty: null,
      error: String(e.message || 'ошибка формулы'),
      missing: e.missingVar || null
    };
  }
}

module.exports = { evalQtyFormula, tokenize, FUNCS };
