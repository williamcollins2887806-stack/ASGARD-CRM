# Feel-gate «дорогой продукт» (W0–W6)

Date: 2026-11-09  
Status: **MECH PASS** — ручной feel-check оператору.

## W0 — Отчёт РП

| Check | Evidence |
|---|---|
| stretch → center | `premium-tender-gold.css` + `cr-modal.css` `justify-content: center` |
| analysis fullscreen | `rp_review_modal.js` showModal + replaceModal `fullscreen: true` |
| readable column | `.cr-m--fullscreen .rp-review-modal { max-width: 1100px; margin: 0 auto }` |
| calc scroll preserved | `align-items: flex-start` kept |

## W1–W2 — Legacy overlays

| Check | Evidence |
|---|---|
| Inventory | `plans/LEGACY-MODAL-INVENTORY.md` |
| Enter keyframes | `components.css` `asg-legacy-*-in` on `.modal-overlay.show` |
| Close helper | `AsgardUI.closeLegacyOverlay` timeout 250 |
| Wired | permits, seals, qr_codes, bonus_approval, permit_applications, tenders duplicate, receipt_scanner |

## W3–W4 — transition:all

| File | Remaining `transition: all` |
|---|---|
| my-mail.css | 0 |
| components.css | 0 (batch) |
| app.css | 0 (batch) |
| cr-modal.css | 0 |

## W5 — non-.btn press

Whitelist in `buttons-system.css`: topbar/theme/bell/nav/tl-tab/mimir/mail CTAs + pk3-btn; reduced-motion off.

## W6 — Huginn

| Check | Evidence |
|---|---|
| Chrome open/close | `--ease-drawer` / `--ease-out`, no ease-in leave |
| Send bounce | no overshoot; scale 0.97→1 ease-out |
| Press | rail + common :active → 0.97 |
| FX | particle/gameplay not stripped |

## Manual checklist

- [ ] Открыть «Отчёт РП» ≥1440px — нет дыры справа
- [ ] Длинный просчёт — скролл overlay до футера
- [ ] Permit / seal modal — enter + close с анимацией
- [ ] My Mail hover — без дёрганья width
- [ ] `.btn` + topbar CTA press
- [ ] Huginn dock open/close
- [ ] Diff без `desktop-v2-src` / `public/v2`

## Out of scope (by plan)

- desktop React v2
- deploy / shell bump (await command)

---

# Remainder R1–R8 (2026-11-10)

Status: **MECH PASS / REVIEW** — feel-check оператору; коммит/деплой только по команде.

| Wave | Verdict | Evidence |
|---|---|---|
| R1 tasks overlay | PASS | `tasks.css` is-open/is-leaving; `tasks.js` leave 250 |
| R2 mc overlay | PASS | `openMcOverlay`/`closeMcOverlay`; CSS enter/exit |
| R3 transition:all | PASS | 0 in brigade/light/mimir/procurement/assembly/call-reports/responsive/rp-review |
| R4 toggles | PASS | `--dur-press`/`--ease-out` + scale(0.97) on chk/approve |
| R8 toasts ASGARD | PASS | quiet luxury CSS; sanitize RU; `plans/TOAST-RU-AUDIT.md`; EN toast OK/Dry-run = 0 |
| R5 Huginn swipe | PASS | no bounce 1.25; JS 220ms |
| R6 pk3 overlays | PASS | is-leaving + 250 leave on mountModal/_closeTopModal/create/doc |
| R7 mobile field | PASS | transition:all cleared; build → `public/m` mirrored |

### Manual checklist (operator)

- [ ] Tasks create/complete modal enter/exit
- [ ] Mimir conductor answer/recompute/edit
- [ ] Kanban Quick + Esc stack
- [ ] Huginn swipe archive
- [ ] Toggle + checkbox + RP approve
- [ ] Toasts ok/err/info — airy, RU only
- [ ] RP report / calc not regressed
- [ ] `/m/` FieldShop modal

### Verifier notes

- R1 leave CSS 180ms + JS 250 = canon closeLegacyOverlay (out+buffer)
- Final audit: one R4 wrapper transition fixed after FAIL; re-check mech PASS
