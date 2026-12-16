/**
 * Хуки планшета поверх чистого reducer.
 *
 * Логика переходов живёт в ./reducer.js — её проверяет гейт
 * tests/attendance-tablet-flow.test.js без браузера. Здесь только React-обвязка.
 */

import { useCallback, useMemo, useReducer, useRef } from 'react';
import { reducer, initialState, EARLY_REASONS, PAGES, STEPS, DIALOGS } from './reducer';

export { EARLY_REASONS, PAGES, STEPS, DIALOGS };

export function useTabletState() {
  const [state, dispatch] = useReducer(reducer, initialState);
  // Стабильная ссылка: обработчики не пересоздаются на каждое изменение.
  const stateRef = useRef(state);
  stateRef.current = state;

  const get = useCallback(() => stateRef.current, []);

  const api = useMemo(() => ({
    loginOk: (login, master) => dispatch({ type: 'LOGIN_OK', login, master }),
    logout: () => dispatch({ type: 'LOGOUT' }),
    page: (page) => dispatch({ type: 'PAGE', page }),
    step: (step) => dispatch({ type: 'STEP', step }),
    dialog: (dialog) => dispatch({ type: 'DIALOG', dialog }),
    closeDialog: () => dispatch({ type: 'DIALOG_CLOSE' }),
    home: () => dispatch({ type: 'HOME' }),
    shiftStart: (shiftId, startedAt) => dispatch({ type: 'SHIFT_START', shiftId, startedAt }),
    shiftClosed: (unverified, endedAt, reason) => dispatch({ type: 'SHIFT_CLOSED', unverified, endedAt, reason }),
    candidate: (candidate, step) => dispatch({ type: 'CANDIDATE', candidate, step }),
    clearCandidate: () => dispatch({ type: 'CANDIDATE_CLEAR' }),
    result: (result) => dispatch({ type: 'RESULT', result }),
    accept: (employeeId, at) => dispatch({ type: 'ACCEPT', employeeId, at }),
    checked: (employeeId) => dispatch({ type: 'CHECKED', employeeId }),
    alcoRequired: (selection) => dispatch({ type: 'ALCO_REQUIRED', selection }),
    alcoFaceVerified: () => dispatch({ type: 'ALCO_FACE_VERIFIED' }),
    alcoDone: () => dispatch({ type: 'ALCO_DONE' }),
    closingPrepare: (queue, alcoIds) => dispatch({ type: 'CLOSING_PREPARE', queue, alcoIds }),
    closeResult: (employeeId, result) => dispatch({ type: 'CLOSE_RESULT', employeeId, result }),
    earlyStart: (employeeId) => dispatch({ type: 'EARLY_START', employeeId }),
    earlyReason: (reason) => dispatch({ type: 'EARLY_REASON', reason }),
    earlyText: (text) => dispatch({ type: 'EARLY_TEXT', text }),
    earlySaved: () => dispatch({ type: 'EARLY_SAVED' }),
    timesheetSelect: (employeeId) => dispatch({ type: 'TIMESHEET_SELECT', employeeId }),
    timesheetClear: () => dispatch({ type: 'TIMESHEET_CLEAR' }),
    boot: (payload) => dispatch({ type: 'BOOT', ...payload }),
    crew: (crew, version) => dispatch({ type: 'CREW', crew, version }),
    network: (offline, syncing) => dispatch({ type: 'NETWORK', offline, syncing }),
    queue: (count) => dispatch({ type: 'QUEUE', count }),
    synced: (at) => dispatch({ type: 'SYNCED', at }),
    toast: (toast) => dispatch({ type: 'TOAST', toast }),
  }), []);

  return { state, api, get };
}

/** Таймер смены: от сохранённого started_at, а не от запуска приложения. */
export function shiftElapsedMs(state) {
  if (!state.masterShiftOpen || !state.tabletShiftStartedAt) return 0;
  return Math.max(0, Date.now() - Number(state.tabletShiftStartedAt));
}

export function formatDuration(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = String(Math.floor(total / 3600)).padStart(2, '0');
  const m = String(Math.floor((total % 3600) / 60)).padStart(2, '0');
  const s = String(total % 60).padStart(2, '0');
  return `${h}:${m}:${s}`;
}
