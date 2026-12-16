# Animation plans (Emil Kowalski / improve-animations)

Scope: vanilla `public/assets/**` + mobile `public/mobile-app/**`.  
Excluded: `public/desktop-v2-src/**`, `public/v2/**`.

Commit stamp (audit): `2f6f8a9b`

## Findings (vetted)

| # | Severity | Category | Location | Finding | Fix summary |
|---|---|---|---|---|---|
| 1 | HIGH | Cohesion & tokens | `design-tokens.css` | Нет strong ease-out / modal duration tokens | ADDITIVE `--ease-out`, `--dur-*` |
| 2 | HIGH | Physicality | `buttons-system.css` + `components.css` | Press weak / конфликты `.btn:active` | `scale(0.97)` 140ms |
| 3 | HIGH | Easing & duration | `cr-modal.css` + `ui.js` | Enter 400ms; JS/CSS рассинхрон | 220/180ms + timeouts 250/280 |
| 4 | HIGH | Cohesion / a11y | mobile BottomSheet + `index.css` | Spring bounce; нет reduced-motion | ease-out + a11y |
| 5 | MEDIUM | Performance | `layout.css` | `transition: all` на chrome | Explicit props |

## Execution order

| Plan | Title | Severity | Status | Depends |
|---|---|---|---|---|
| 001 | Add additive motion tokens | HIGH | DONE | — |
| 002 | Button press canon | HIGH | DONE | 001 |
| 003 | Modal/drawer duration + JS sync | HIGH | DONE | 001 |
| 004 | Mobile sheet/press + reduced-motion | HIGH | DONE | — |
| 005 | layout.css nav: drop transition all | MEDIUM | DONE | 001 + gate |

## Regression gate (mechanical)

- `--fast: 100ms ease` unchanged; additive tokens present
- `.btn:active { scale(0.97) }`
- `hideModal` 250ms / `hideDrawer` 280ms synced to CSS leave/in
- BottomSheet without `--ease-spring`; reduced-motion block in `index.css`
- `layout.css` `transition: all` remaining: **0**
- No `desktop-v2-src` / `public/v2` in this work
- Mobile build → `public/m` synced (`index-D6Y8s6qv.css`)

**MECH_GATE: PASS** (2026-11-09)

Manual feel-check still recommended on device: modal open/close spam, drawer, office sheet input focus, field PIN press.

## Deferred

- Legacy `.modal-overlay` enter/exit
- Mail/doc-hub `transition: all` waves
- Huginn dock polish
