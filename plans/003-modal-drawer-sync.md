# 003 — Modal/drawer duration + JS timeout sync

- **Status**: DONE
- **Commit**: 2f6f8a9b
- **Severity**: HIGH
- **Category**: Easing & duration / Interruptibility
- **Estimated scope**: 2 files (`cr-modal.css`, `ui.js`)

## Problem

`cr-modal.css`: modal enter `0.4s`, leave `0.25s`; overlay opacity `0.3s`.  
`ui.js` `hideModal` removes DOM after **300ms**; `hideDrawer` clears after **350ms** with drawer `0.35s`.

Risk: changing CSS without JS → cut-off or sticky overlay.

## Target

```css
/* modal panel */
transition: transform var(--dur-modal-in) var(--ease-out),
            opacity var(--dur-modal-in) var(--ease-out);
/* leaving */
transition-duration: var(--dur-modal-out); /* 180ms */
/* overlay */
transition: opacity var(--dur-modal-out) var(--ease-out);
/* drawer */
transition: transform var(--dur-modal-in) var(--ease-drawer);
```

JS:
- `hideModal` timeout = 250 (≥ 180+50)
- `hideDrawer` timeout = 250 (≥ modal-in drawer leave; use same 250 with CSS 220ms)

Keep mobile ≤768 translateY sheet behavior; only duration/easing tokens.

## Boundaries

- Do NOT change swipe-dismiss logic.
- Do NOT migrate legacy `.modal-overlay` in this plan.
- CSS + JS in one diff.

## Verification

- Open/close modal: animation completes before remove.
- Rapid open→close→open: no double overlay / scroll lock.
- Drawer close: body cleared after animation.
- ≤768: sheet dismiss still works.
