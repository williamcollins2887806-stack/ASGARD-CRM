# 002 — Button press canon scale(0.97)

- **Status**: DONE
- **Commit**: 2f6f8a9b
- **Severity**: HIGH
- **Category**: Physicality & origin
- **Estimated scope**: 2 files

## Problem

`buttons-system.css:179`:

```css
.btn:active { transform: translateY(1px) scale(0.99); }
```

Conflicting overrides in `components.css` at ~38, ~2151, ~4356 (`.btn:active { scale(0.98|0.97) }` and `transition: all`).

## Target

```css
.btn:active { transform: scale(0.97); }
```

Use `--dur-press` / `--ease-out` (or keep `--bsys-dur`/`--bsys-ease` aligned to 140ms + strong ease-out).  
Remove conflicting `.btn:active` / `.btn { transition: all }` blocks in `components.css` that fight buttons-system.

## Boundaries

- Only `.btn` press — not table rows / kanban.
- Keep reduced-motion `transform: none` in buttons-system.

## Verification

- Feel: primary/danger/ghost press compresses subtly, no layout jump.
- Reduced motion: no transform on active.
