# Regression gate — motion foundation

Date: 2026-11-09  
Result: **MECH_GATE PASS** (code invariants). Manual browser feel-check = operator.

## Vanilla desktop

| Check | Result | Evidence |
|---|---|---|
| `.btn` press scale(0.97) | PASS | `buttons-system.css`; conflicting `components.css` overrides removed |
| Modal CSS leave ≤ JS remove | PASS | `--dur-modal-out: 180ms`; `hideModal` timeout **250** (≥180+50) |
| Drawer CSS ≤ JS clear | PASS | `--dur-modal-in: 220ms` drawer; `hideDrawer` timeout **280** |
| `--fast/--base/--slow` not mutated | PASS | still `100ms/200ms/400ms ease` |
| layout `transition: all` | PASS | 0 remaining in `layout.css` |
| No v2 touch | PASS | git paths exclude desktop-v2-src / v2 |

## Mobile `/m/`

| Check | Result | Evidence |
|---|---|---|
| Sheet no bounce | PASS | BottomSheet uses `--ease-smooth-out` |
| Press 0.97 | PASS | `.haptic-press` / `.spring-tap` |
| reduced-motion | PASS | `@media` block after `sheetSlideUp` |
| Build fresh | PASS | `npm run build` + sync to `public/m` (`index-D6Y8s6qv.css`) |
| D-267 logic untouched | PASS | portal/focus/swipe/zStack/kbHeight unchanged |

## Manual (operator)

- [ ] Primary/danger/ghost press feel
- [ ] showModal close completes before remove
- [ ] open→close→open spam
- [ ] Drawer normal/wide
- [ ] ≤768 sheet swipe
- [ ] Office sheet + input focus
- [ ] Field PIN / keys
