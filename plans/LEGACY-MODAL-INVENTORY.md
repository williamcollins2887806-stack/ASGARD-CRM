# Legacy modal inventory (W1)

Commit stamp: after W0 RP fullscreen fix. Scope: `public/assets/js` (no v2).

## Summary

| Class | Modules | W2 action |
|---|---|---|
| `.modal-overlay` | permits, permit_applications, seals, qr_codes, tenders, bonus_approval, receipt_scanner, tasks_admin | **helper** CSS enter + closeLegacyOverlay |
| `.pk3-modal-overlay` | personal_kanban (own CSS stack) | **skip** W2 (separate system; later) |
| `.mc-modal-overlay` | mimir-conductor-ui | **skip** W2 (custom) |
| `.tasks-modal-overlay` | tasks.js | **skip** W2 (own overlay) |
| querySelector only | proxies, field-tab, gamification-crud, employee, user_requests | close via click/remove — wire helper where they remove |

## Hot-path (HIGH) — wire in W2

| # | File | UI / id | Mechanism | Freq | W2 |
|---|---|---|---|---|---|
| 1 | permits.js | permitModal, checklistModal, renewModal, bulkRenewModal, selectEmployeeModal, manageTypesModal | inject `modal-overlay show` | high | helper |
| 2 | permit_applications.js | empSelectModal, permitSelectModal, sendConfirmModal, viewAppModal | inject show | high | helper |
| 3 | seals.js | sealModal, transferModal, historyModal | inject show | med-high | helper |
| 4 | qr_codes.js | qrModal, qrScannerModal | inject show | med | helper |
| 5 | tenders.js | duplicateModal | inject show | med | helper |
| 6 | bonus_approval.js | bonusModal | inject show | med | helper |
| 7 | receipt_scanner.js | scannerModal | inject show | med | helper |
| 8 | tasks_admin.js | taskModal, viewTaskModal | display none→block style | med | helper |
| 9 | proxies.js | closes `.modal-overlay` via querySelector | remove/click | high | closeLegacyOverlay |
| 10 | personal_kanban.js | pk3-modal-overlay show | own CSS | high | skip (own) |

## Other

| File | Note | W2 |
|---|---|---|
| mimir-conductor-ui.js | mc-modal-overlay ×3 | skip |
| tasks.js | tasks-modal-overlay | skip |
| field-tab / gamification-crud / employee / user_requests | only dismiss selectors | optional close helper |

## Top-10 for W2 implementation

1–8 from HIGH table (classic `.modal-overlay`) + proxies close path + CSS global enter for all `.modal-overlay.show`.
