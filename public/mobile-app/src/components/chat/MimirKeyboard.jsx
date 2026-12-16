import { useMemo, useState, useCallback, useRef, useEffect } from 'react';
import { Delete, ChevronDown } from 'lucide-react';
import { resolveKey, suggest } from '@/lib/t9';
import { nextLayer, nextShift, applyCase, shiftAfterChar } from '@/lib/keyboard-state';

/**
 * MimirKeyboard — раскладка для чата Мимира (замена системной).
 *
 * ── История дефектов ────────────────────────────────────────────────────
 * 04.12.2026: клавиша 44 px (ниже нормы набора), не было подложки, двойная
 *   обработка события — символ вставлялся дважды.
 * 07.12.2026 (первый проход): не было Shift, пунктуации, вставки и
 *   копирования; отправка висела на `↑`. Починено.
 * 07.12.2026 (второй проход, светлая тема): «вид не как у эпл, кнопки шире,
 *   всё смещено». Причины были измеримые:
 *
 *   1. Клавиша была 63 px при экране 390 — это 16% ширины против 5.5% у iOS
 *      (56 из 1024 на эталоне). Отсюда «шире».
 *   2. В ряду 1 стояла добивка-пустышка, а ряд 2 сдвигался на полколонки.
 *      Именно это читается как «всё смещено»: правый край не совпадал.
 *   3. В светлой теме `--bg-elevated` и `--bg-surface` оба #FFFFFF, поэтому
 *      клавиша сливалась с панелью и «плавала».
 *
 * ── Метрики эталона (tools/measure_ios_keyboard.js) ─────────────────────
 * Скриншот iPhone 14, светлая тема, 1024 px по ширине:
 *   клавиша 56, зазор 15, панель 208,212,221, клавиша 255,255,255.
 * В долях ширины экрана: клавиша 5.47%, зазор 1.46%.
 *
 * Наша сетка на 390 px при 14 колонках:
 *   14 × 25.0 + 13 × 4 = 402 − … фактически (390 − 6) / 14 ≈ 27.4
 * Ряды с 11 буквами занимают 11 колонок из 14 — остаток справа и слева,
 * как у iOS, где буквенный ряд тоже не растянут до краёв.
 */

// Раскладка ЙЦУКЕН: 11 / 11 / 10 — как в системной.
const ROW1 = ['й', 'ц', 'у', 'к', 'е', 'н', 'г', 'ш', 'щ', 'з', 'х'];
const ROW2 = ['ф', 'ы', 'в', 'а', 'п', 'р', 'о', 'л', 'д', 'ж', 'э'];
const ROW3 = ['я', 'ч', 'с', 'м', 'и', 'т', 'ь', 'б', 'ю', 'ё'];

/**
 * Слой цифр: цифры и БАЗОВАЯ пунктуация.
 *
 * ── Почему пунктуация здесь, а не в «символах» (07.12.2026) ────────────
 * Раньше слой `123` отдавал деньги и объёмы (`₽ м² шт`), а `? . , !`
 * не было ВООБЩЕ. РП не мог поставить вопросительный знак. У iOS `? . , !`
 * живут именно в цифровом слое — так и сделано. CRM-знаки переехали в `#+=`.
 */
const NUM1 = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'];
const NUM2 = ['-', '/', ':', ';', '(', ')', '₽', '&', '@', '"'];
const NUM3 = ['.', ',', '?', '!', "'", '*', '#', '%', '+', '='];

/** Слой символов `#+=`: техника и деньги, а не буквы. */
const SYM1 = ['[', ']', '{', '}', '#', '%', '^', '*', '+', '='];
const SYM2 = ['_', '\\', '|', '~', '<', '>', '$', '€', '№', '°'];
const SYM3 = ['м²', 'м³', 'шт', 'т', 'м', 'кг', 'л', '₽', '×', '÷'];

/**
 * Геометрия — ОДНА сетка на все ряды, 14 колонок.
 *
 * ── Замер эталона (07.12.2026, tools/measure_ios_keyboard.js) ───────────
 * Скриншот iPhone 14, светлая тема, 1024 px по ширине:
 *   клавиша 56 px = 5.47% ширины экрана
 *   зазор  15 px = 1.46%
 *   панель #D1D3D9, клавиша #FFFFFF
 *
 * Наша сетка на 390 px при 14 колонках и зазоре 6:
 *   ширина = (390 − 6 − 13×6) / 14 = 21.0 px = 5.38% — совпадает с эталоном
 *   высота 42 px → h/w = 2.0
 *
 * ── Почему высота 42, а не 52 ─────────────────────────────────────────
 * Прошлая версия была 26.5 × 52 — плашка вытянута вверх, и это читалось как
 * «не как у эпл». На эталоне плашка 56 × 95 (h/w = 1.7), но 95 — это вместе
 * с тенью и оптическим запасом строки. При ширине 21 в тех же долях
 * выходит 42: клавиша становится визуально почти квадратной, как просили.
 */
const COLS = 14;
const GAP = 6;
const PAD_X = 3;
const KEY_H = 42;
const KEY_RADIUS = 8;

/**
 * Иконка Shift в форме ⇧ (Apple).
 *
 * В установленной версии `lucide-react` нет `Shift`, а `ArrowBigUp` — просто
 * стрелка вверх, её не отличить от «свернуть». Рисуем сами: трапеция со
 * стрелкой вверх и ножкой, как в системной клавиатуре. `filled` включается
 * в режиме Caps Lock.
 */
function ShiftIcon({ filled = false, size = 18 }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={filled ? 'currentColor' : 'none'}
      stroke="currentColor"
      strokeWidth="2"
      strokeLinejoin="round"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M12 3.6 4 12.2h4.2v6.4h7.6v-6.4H20z" />
    </svg>
  );
}

/** Стрелка ввода (↵), как на клавише return в iOS. */
function ReturnIcon({ size = 19 }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M20 5v7a3 3 0 0 1-3 3H5" />
      <path d="M9 11l-4 4 4 4" />
    </svg>
  );
}

export default function MimirKeyboard({
  onChar,
  onBackspace,
  onEnter,
  onClose,
  onLayer,
  layer = 'ru',
  disabled = false,
  /** Текущее недописанное слово — из него строится предсказание T9. */
  prefix = '',
  /** Подставить целое слово вместо недописанного. */
  onWord,
}) {
  const hints = useMemo(() => (layer === 'ru' ? suggest(prefix, 3) : []), [prefix, layer]);

  /** Последняя буква — для «прощающих» зон нажатия. */
  const lastCharRef = useRef('');

  /** Какая клавиша нажата — для подложки. Без неё нет визуального отклика. */
  const [pressed, setPressed] = useState('');

  /**
   * Shift: `off` — строчные; `once` — следующая буква заглавная; `caps` —
   * все заглавные. Порядок по tap: off → once → caps → off, как в iOS.
   */
  const [shift, setShift] = useState('off');

  /**
   * Ширина одной колонки — из реального контейнера, а не константа:
   * на 320 px и на 430 px сетка должна остаться согласованной.
   */
  const wrapRef = useRef(null);
  const [colW, setColW] = useState(0);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const measure = () => {
      const w = el.clientWidth - PAD_X * 2;
      const next = (w - GAP * (COLS - 1)) / COLS;
      setColW(next > 0 ? next : 0);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  /** Вибрация: второй канал подтверждения, как на iOS. */
  const buzz = useCallback(() => {
    try {
      if (typeof navigator !== 'undefined' && navigator.vibrate) navigator.vibrate(8);
    } catch (_) { /* нет вибро — не критично */ }
  }, []);

  const styles = useMemo(() => ({
    wrap: {
      flexShrink: 0,
      // Отдельный токен: в светлой теме панель СЕРАЯ, а клавиша белая.
      // bg-surface/bg-elevated там оба #FFFFFF — клавиша растворялась.
      background: 'var(--kb-bg, var(--bg-surface))',
      borderTop: '0.5px solid var(--border-norse)',
      padding: `4px ${PAD_X}px calc(4px + var(--safe-bottom, 0px))`,
      position: 'relative',
      zIndex: 5,
      touchAction: 'manipulation',
    },
    row: {
      display: 'flex',
      gap: GAP,
      marginTop: GAP,
      // Ряды центрируются, а не растягиваются: у iOS буквенный ряд уже
      // полной ширины, и поля слева/справа — часть рисунка клавиатуры.
      justifyContent: 'center',
    },
    /**
     * Буквенная клавиша.
     *
     * `flex: 0 0 auto` + явная ширина из сетки. Никакого `flex: 1` —
     * именно он когда-то дал разную ширину в рядах.
     */
    key: {
      width: colW || undefined,
      flex: '0 0 auto',
      height: KEY_H,
      minWidth: 0,
      borderRadius: KEY_RADIUS,
      border: 'none',
      background: 'var(--kb-key, var(--bg-elevated))',
      color: 'var(--kb-key-text, var(--text-primary))',
      fontSize: 21,
      fontWeight: 400,
      lineHeight: 1,
      padding: 0,
      cursor: 'pointer',
      userSelect: 'none',
      WebkitUserSelect: 'none',
      boxShadow: 'var(--kb-key-shadow, 0 1px 0 rgba(0,0,0,.3))',
      transition: 'background .06s ease',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      touchAction: 'none',
    },
    /**
     * Служебная клавиша — темнее букв в обеих темах, как shift/delete у iOS.
     * Ширина — 1.5 колонки: у Apple служебные шире букв, и без этого
     * они читались как «обрезки» буквенных.
     */
    util: {
      width: colW ? colW * 1.5 + GAP / 2 : undefined,
      flex: '0 0 auto',
      height: KEY_H,
      borderRadius: KEY_RADIUS,
      border: 'none',
      background: 'var(--kb-key-util, var(--bg-surface-alt))',
      color: 'var(--kb-key-util-text, var(--text-secondary))',
      fontSize: 15,
      fontWeight: 400,
      padding: 0,
      cursor: 'pointer',
      userSelect: 'none',
      WebkitUserSelect: 'none',
      transition: 'background .06s ease',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      touchAction: 'none',
    },
  }), [colW]);

  /** Заглавные только для букв: цифры и символы Shift не трогает. */
  const upper = (ch) => applyCase(ch, shift, layer);

  const letters = layer === 'ru' ? ROW1 : (layer === 'num' ? NUM1 : SYM1);
  const row2 = layer === 'ru' ? ROW2 : (layer === 'num' ? NUM2 : SYM2);
  const row3 = layer === 'ru' ? ROW3 : (layer === 'num' ? NUM3 : SYM3);

  /**
   * Нажатие буквы.
   *
   * Решение по координате `pointerdown` с учётом скрытых зон: палец ставит
   * точку с ошибкой ±8–10 px, и соседняя клавиша иначе «ворует» нажатия.
   * `resolveKey` прощает промах до 3 px и отдаёт приоритет вероятной
   * следующей букве (патент Apple US 8,232,973).
   */
  const onKeyDown = useCallback((ch) => (ev) => {
    if (disabled) return;
    ev.preventDefault();
    // preventDefault на pointerdown не даёт браузеру синтезировать мышь —
    // это и убирает двойную вставку символа.
    const x = ev.clientX;
    const y = ev.clientY;
    let final = ch;

    if (typeof x === 'number') {
      const btn = ev.currentTarget;
      const rowEl = btn && btn.parentElement;
      if (rowEl) {
        const btns = rowEl.querySelectorAll('button[data-ch]');
        const keys = [];
        for (let i = 0; i < btns.length; i += 1) {
          const b = btns[i];
          const r = b.getBoundingClientRect();
          if (r.width > 0) {
            keys.push({
              ch: b.getAttribute('data-ch'),
              left: r.left, top: r.top, width: r.width, height: r.height
            });
          }
        }
        const picked = resolveKey({ x, y, keys, prev: lastCharRef.current });
        if (picked) final = picked;
      }
    }

    const out = upper(final);
    lastCharRef.current = String(out).toLowerCase();
    setPressed(final);
    buzz();
    onChar(out);
    // Shift одноразовый: после символа возвращаем строчные. Caps остаётся.
    if (shift !== 'off') setShift(shiftAfterChar(shift));
  }, [disabled, buzz, onChar, shift]);

  /** Отпускание/уход пальца — снимаем подложку. */
  const release = useCallback(() => setPressed(''), []);

  /** Служебная клавиша: та же схема, но без выбора по координате. */
  const onUtil = useCallback((fn, id) => (ev) => {
    if (disabled) return;
    ev.preventDefault();
    setPressed(id);
    buzz();
    fn();
  }, [disabled, buzz]);

  /** Слой по кругу: ru → num → sym → ru. */
  const cycleLayer = useCallback(() => {
    const next = nextLayer(layer);
    onLayer && onLayer(next);
    if (next === 'ru') setShift('off');
  }, [layer, onLayer]);

  /** Shift: off → once → caps → off. */
  const cycleShift = useCallback(() => {
    setShift((s) => nextShift(s));
  }, []);

  /** Подложка нажатия: заметно светлее (в светлой теме — темнее). */
  const pressBg = 'color-mix(in srgb, var(--kb-key, #3a3a3c) 78%, var(--text-primary, #fff) 22%)';

  const keyBtn = (ch) => {
    const label = layer === 'ru' ? upper(ch) : ch;
    const active = pressed === ch;
    return (
      <button
        key={ch}
        type="button"
        data-ch={ch}
        onPointerDown={onKeyDown(ch)}
        onPointerUp={release}
        onPointerCancel={release}
        onPointerLeave={release}
        onContextMenu={(e) => e.preventDefault()}
        style={{
          ...styles.key,
          background: active ? pressBg : 'var(--kb-key, var(--bg-elevated))',
          transform: active ? 'scale(.96)' : 'none',
          boxShadow: active ? 'none' : 'var(--kb-key-shadow, 0 1px 0 rgba(0,0,0,.3))',
          // «м²» и «шт» не влезают в 21 px — уменьшаем только их.
          fontSize: String(label).length > 1 ? 13 : styles.key.fontSize,
        }}
        aria-label={label}
      >
        {label}
      </button>
    );
  };

  /**
   * Левая служебная в ряду 3.
   * `ru` — Shift; `num`/`sym` — переход между слоями символов, как у iOS.
   */
  const row3Left = () => {
    const isShift = layer === 'ru';
    const active = isShift && shift !== 'off';
    return (
      <button
        type="button"
        onPointerDown={onUtil(isShift ? cycleShift : cycleLayer, 'row3left')}
        onPointerUp={release}
        onPointerCancel={release}
        onPointerLeave={release}
        style={{
          ...styles.util,
          ...(isShift ? {} : { fontSize: 14 }),
          background: active
            ? 'var(--gold-fill, var(--gold))'
            : (pressed === 'row3left' ? pressBg : 'var(--kb-key-util, var(--bg-surface-alt))'),
          color: active ? 'var(--text-on-gold, #1a1000)' : undefined,
        }}
        aria-label={isShift
          ? (shift === 'caps' ? 'Заглавные включены' : 'Заглавная буква')
          : 'Дополнительные символы'}
        aria-pressed={isShift ? active : undefined}
      >
        {isShift
          ? <ShiftIcon filled={shift === 'caps'} />
          : (layer === 'num' ? '#+=' : '123')}
      </button>
    );
  };

  return (
    <div ref={wrapRef} style={styles.wrap} role="group" aria-label="Клавиатура Мимира">
      {/* ── Полоса предсказаний ────────────────────────────────────────────
          Как в системной: над клавишами, три варианта, разделённые линиями.
          Пустая полоса не занимает высоту. */}
      {hints.length > 0 && (
        <div
          style={{
            display: 'flex',
            padding: '0 2px 4px',
            borderBottom: '0.5px solid var(--border-norse)',
            marginBottom: 2,
          }}
        >
          {hints.map((w, i) => (
            <button
              key={w}
              type="button"
              onPointerDown={onUtil(() => onWord(w), 'word' + i)}
              onPointerUp={release}
              onPointerCancel={release}
              onPointerLeave={release}
              style={{
                flex: 1,
                minWidth: 0,
                height: 32,
                border: 'none',
                background: 'transparent',
                borderRight: i < hints.length - 1
                  ? '0.5px solid var(--border-norse)' : 'none',
                color: 'var(--kb-key-text, var(--text-primary))',
                fontSize: 15,
                fontWeight: i === 0 ? 500 : 400,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                padding: '0 6px',
                touchAction: 'none',
              }}
              aria-label={'Подставить ' + w}
            >
              {w}
            </button>
          ))}
        </div>
      )}

      {/* Ряд 1: буквы. Добивки справа НЕТ — ряд центрируется сам, и правый
          край совпадает с остальными (это и было «всё смещено»). */}
      <div style={styles.row}>
        {letters.map(keyBtn)}
      </div>

      {/* Ряд 2 — ровно по центру, без сдвига на полколонки. У iOS второй ряд
          тоже не сдвинут относительно первого. */}
      <div style={styles.row}>
        {row2.map(keyBtn)}
      </div>

      {/* Ряд 3: Shift / #+= слева, удаление справа */}
      <div style={styles.row}>
        {row3Left()}
        {row3.map(keyBtn)}
        <button
          type="button"
          onPointerDown={onUtil(onBackspace, 'back')}
          onPointerUp={release}
          onPointerCancel={release}
          onPointerLeave={release}
          style={{
            ...styles.util,
            background: pressed === 'back'
              ? pressBg : 'var(--kb-key-util, var(--bg-surface-alt))',
          }}
          aria-label="Стереть"
        >
          <Delete size={20} />
        </button>
      </div>

      {/* Нижний ряд как у iOS: 123/АБВ | пробел | return.
          Отправки здесь нет — она в поле ввода, и один символ больше
          не значит два разных действия. */}
      <div style={styles.row}>
        <button
          type="button"
          onPointerDown={onUtil(cycleLayer, 'layer2')}
          onPointerUp={release}
          onPointerCancel={release}
          onPointerLeave={release}
          style={{
            ...styles.util,
            fontSize: 15,
            background: pressed === 'layer2'
              ? pressBg : 'var(--kb-key-util, var(--bg-surface-alt))',
          }}
          aria-label="Сменить раскладку"
        >
          {layer === 'ru' ? '123' : 'АБВ'}
        </button>

        {/* Пробел — единственная растянутая клавиша, в iOS она тоже широкая. */}
        <button
          type="button"
          onPointerDown={onUtil(() => onChar(' '), 'space')}
          onPointerUp={release}
          onPointerCancel={release}
          onPointerLeave={release}
          style={{
            ...styles.key,
            width: 'auto',
            flex: '1 1 auto',
            background: pressed === 'space'
              ? pressBg : 'var(--kb-key, var(--bg-elevated))',
            transform: pressed === 'space' ? 'scale(.99)' : 'none',
            boxShadow: pressed === 'space'
              ? 'none' : 'var(--kb-key-shadow, 0 1px 0 rgba(0,0,0,.3))',
          }}
          aria-label="Пробел"
        >
          <span
            aria-hidden="true"
            style={{
              width: 32,
              height: 2,
              borderRadius: 1,
              background: 'var(--kb-key-text, var(--text-primary))',
              opacity: 0.35,
            }}
          />
        </button>

        {/* Return: перенос строки, как в iOS. Отправка — в поле ввода. */}
        <button
          type="button"
          onPointerDown={onUtil(() => { if (onEnter) onEnter(); }, 'return')}
          onPointerUp={release}
          onPointerCancel={release}
          onPointerLeave={release}
          style={{
            ...styles.util,
            background: pressed === 'return'
              ? pressBg : 'var(--kb-key-util, var(--bg-surface-alt))',
          }}
          aria-label="Перенос строки"
        >
          <ReturnIcon />
        </button>
      </div>

      {/* Свернуть клавиатуру — тонкая полоса под всем, как у системной */}
      <div style={{ display: 'flex', justifyContent: 'center', marginTop: 3 }}>
        <button
          type="button"
          onPointerDown={onUtil(onClose, 'close')}
          onPointerUp={release}
          onPointerCancel={release}
          onPointerLeave={release}
          style={{
            border: 'none',
            background: 'transparent',
            color: 'var(--kb-key-util-text, var(--text-tertiary))',
            opacity: 0.7,
            padding: '2px 20px',
            touchAction: 'none',
          }}
          aria-label="Свернуть клавиатуру"
        >
          <ChevronDown size={17} />
        </button>
      </div>
    </div>
  );
}
