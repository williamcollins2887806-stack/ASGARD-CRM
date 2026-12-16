# 005 — layout.css nav: replace transition:all on chrome

- **Status**: DONE
- **Commit**: 2f6f8a9b
- **Severity**: MEDIUM
- **Category**: Performance
- **Estimated scope**: 1 file

## Problem

`layout.css` high-traffic chrome uses `transition: all var(--fast)` (brand, nav items, sidefoot, etc.). Animates unintended layout/paint properties.

## Target

Replace with explicit lists, e.g.:

```css
transition: background var(--dur-menu) var(--ease-out),
            border-color var(--dur-menu) var(--ease-out),
            color var(--dur-menu) var(--ease-out),
            box-shadow var(--dur-menu) var(--ease-out),
            opacity var(--dur-menu) var(--ease-out),
            transform var(--dur-menu) var(--ease-out);
```

Only for properties each rule actually changes. Flyout already uses opacity/transform — leave or align to `--dur-menu` + `--ease-out`.

## Boundaries

- Only `layout.css`.
- Do NOT mass-replace other CSS files in this plan.
- After foundation regression gate PASS.

## Verification

- Sidebar hover/flyout still smooth.
- No unexpected width animation on brand/nav.
- Diff limited to layout.css.
