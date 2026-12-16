# Следующие волны motion — НЕ «все кнопки и модалки»

## Короткий ответ

**Нет.** Скиллы не требуют переделать каждую кнопку и каждую модалку вручную.

Уже сделано (канон «дорогого» отклика):

| Поверхность | Что покрыто | Эффект |
|---|---|---|
| `.btn` + buttons-system | Press `scale(0.97)` 140ms ease-out | Почти все стандартные кнопки CRM |
| `AsgardUI.showModal` / `cr-m` / `cr-d` | Enter/exit 220/180ms + sync JS | Основной поток модалок/drawer |
| Mobile BottomSheet + dialog + tap | Без bounce, reduced-motion | Office + field шторки |
| layout chrome | Без `transition: all` | Сайдбар / topbar |

Скилл говорит: частое UI **не** анимировать; правим рычаги и остатки с HIGH leverage, волнами.

---

## Что ещё реально осталось (остатки)

### A. Legacy модалки `.modal-overlay` (HIGH, узко)

Появляются через `class="modal-overlay show"` без enter/exit (display/opacity toggle).

Файлы с вхождениями (не полный список вызовов):  
`tenders.js`, `permit_applications.js`, `permits.js`, `proxies.js`, `personal_kanban.js`, `tasks.js`, `tasks_admin.js`, `seals.js`, `qr_codes.js`, `gamification-crud.js`, …  
Стили: `components.css` `.modal-overlay` / `.show`.

**Стратегия (выбрать одну на волну):**

1. **Предпочтительно:** точечно мигрировать hot-path оверлеи на `AsgardUI.showModal` (получают канон бесплатно).
2. **Или:** добавить enter/exit CSS+JS helper для `.modal-overlay` (как `--visible/--leaving`), не трогая разметку.

Не делать «миграцию всех 40 файлов одним PR».

### B. Кнопки не на `.btn` (MEDIUM)

Кастомные `button` / `.pill` / `.wh2-btn` / icon-only без press-канона.  
Не вешать scale на строки таблиц и kanban-карточки.

Волна: только high-traffic контролы (topbar actions, primary CTAs в 2–3 модулях).

### C. `transition: all` в тяжёлых CSS (MEDIUM)

Остатки по count (примерно): `app.css` ~64, `components.css` ~34, `my-mail.css` ~14, `cr-modal` мелочи, procurement/assembly/…

Волны по **1 файлу** за раз (как layout.css).  
Не mass-replace.

### D. Huginn dock (LOW→MEDIUM, отдельно)

После стабильного feel-check фундамента. Только панели/оверлеи; FX не трогать.

### E. Не трогать

- `desktop-v2-src` / `public/v2`
- Keyboard / command palette open-close (по Emil — без анимации)
- Декоративный pulse/skeleton (достаточно reduced-motion где уже есть)

---

## План исполнения (волны)

| Волна | Scope | Критерий готовности | Риск |
|---|---|---|---|
| **W1** | Inventory: список legacy `.modal-overlay` hot-path (топ‑10 по частоте открытия) | Таблица file → экран → migrate vs CSS-helper | Низкий (read-only) |
| **W2** | 3–5 самых частых legacy → `AsgardUI.showModal` **или** общий CSS enter/exit для `.modal-overlay` | Feel-check open/close; timeout sync | Средний |
| **W3** | `my-mail.css`: убрать `transition: all` на high-traffic | Hover/панели без дёрганья width | Средний |
| **W4** | `components.css` / кусок `app.css`: точечно, не весь файл | Diff ≤ согласованный лимит строк | Средний |
| **W5** | Press на non-`.btn` CTAs (whitelist селекторов) | Нет layout jump; reduced-motion ok | Низкий |
| **W6** | Huginn dock panels only | Dock open/close; FX без регресса | Высокий → отдельный PR |

Между волнами — тот же гейт: [`REGRESSION-GATE.md`](REGRESSION-GATE.md) + ручной feel-check.

Инструмент на каждую волну: скилл `review-animations` на diff; при сомнении — `improve-animations plan <описание>`.

---

## Что пользователь увидит «дорого» уже сейчас

Без W1–W6: стандартные `.btn` и почти все `AsgardUI`/`cr-m` модалки + мобильные шторки уже на каноне.  
«Дёшево» останутся в основном **старые** `.modal-overlay show` и модули с `transition: all` (почта и т.п.).

---

## Решение для старта W1

Рекомендуемый default: **W1 inventory → W2 CSS-helper для `.modal-overlay`** (один раз чинит много экранов без миграции десятков JS), затем W3 mail.

Миграция на `showModal` — только где legacy мешает стеку/доступности.
