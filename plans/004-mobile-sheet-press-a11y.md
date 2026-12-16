# 004 — Mobile sheet easing, press, reduced-motion

- **Status**: DONE
- **Commit**: 2f6f8a9b
- **Severity**: HIGH
- **Category**: Cohesion / Accessibility / Physicality
- **Estimated scope**: 2–3 files

## Problem

`BottomSheet.jsx` uses `sheetSlideUp ... var(--ease-spring)` (bounce) on every working sheet.  
`.spring-tap:active { scale(0.92) }` too aggressive; `.haptic-press` uses weak `--ease-smooth`.  
No `prefers-reduced-motion` for sheet/page/tap in `index.css` motion section.

Dialog already uses `zoom-in-95` + `duration-100` — acceptable; bump to ~150–200ms if needed for feel, keep ≥95% scale.

## Target

- Sheet animation: `var(--motion-normal) var(--ease-smooth-out)` (or enter ease-out), no bounce on work sheets.
- Align `--ease-enter` toward strong ease-out if used on entrances: prefer `--ease-smooth-out: cubic-bezier(0.22, 1, 0.36, 1)` or add `--ease-out: cubic-bezier(0.23, 1, 0.32, 1)`.
- `.haptic-press` / `.spring-tap`: `scale(0.97)`, 100–160ms ease-out.
- `@media (prefers-reduced-motion: reduce)` for sheet animations, page-enter, haptic/spring tap (drop movement, keep opacity).

## Boundaries

- Do NOT touch portal / focus / swipe / zStack / keyboard lift (D-267).
- Rebuild `public/m` after edits.

## Verification

- Sheet open/close crisp, no bounce.
- Input focus retained while typing.
- Swipe content vs grabber behavior unchanged.
- Reduced motion: no translateY sheet travel.
