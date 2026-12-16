# 001 — Add additive motion tokens

- **Status**: DONE
- **Commit**: 2f6f8a9b
- **Severity**: HIGH
- **Category**: Cohesion & tokens
- **Estimated scope**: 1 file

## Problem

`public/assets/css/design-tokens.css:139-141` only defines weak bundled tokens:

```css
--fast: 100ms ease;
--base: 200ms ease;
--slow: 400ms ease;
```

No strong ease-out / drawer / modal duration tokens. Mutating `--fast/--base` would ripple through dozens of `transition: all` call sites.

## Target

Add (do not change existing three):

```css
--ease-out: cubic-bezier(0.23, 1, 0.32, 1);
--ease-in-out-ui: cubic-bezier(0.77, 0, 0.175, 1);
--ease-drawer: cubic-bezier(0.32, 0.72, 0, 1);
--dur-press: 140ms;
--dur-menu: 180ms;
--dur-modal-in: 220ms;
--dur-modal-out: 180ms;
```

## Repo conventions to follow

- Tokens live in `public/assets/css/design-tokens.css` under TRANSITIONS section.
- Wire explicitly in buttons / cr-modal only in v1.

## Steps

1. Insert the additive tokens immediately after `--slow` in `:root` TRANSITIONS block.

## Boundaries

- Do NOT change values of `--fast`, `--base`, `--slow`.
- Do NOT touch `desktop-v2-src`.

## Verification

- **Mechanical**: grep shows new tokens; `--fast: 100ms ease` unchanged.
- **Feel check**: N/A alone — consumed by 002/003.
- **Done when**: tokens present, old tokens unchanged.
