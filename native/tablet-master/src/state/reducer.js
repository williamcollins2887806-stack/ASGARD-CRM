/**
 * Чистый reducer планшета — без React.
 *
 * Вынесен отдельно, чтобы гейт соответствия матрице (tests/attendance-tablet-flow.test.js)
 * проверял ЛОГИКУ ПЕРЕХОДОВ напрямую, а не через React-рендер. Переходы — это
 * то, что нельзя проверить «на глаз», поэтому они обязаны быть тестируемыми
 * без браузера.
 *
 * Имена полей совпадают с рендером дословно (docs/attendance-3.0/TABLET-FLOW.md).
 */

export const PAGES = ['login', 'menu', 'qr-scan', 'roster', 'timesheet',
  'early-list', 'early-reason', 'closing', 'completed', 'scan'];

export const STEPS = ['idle', 'scan', 'confirm', 'alco', 'result', 'crew', 'no_template', 'unrecognized'];

export const DIALOGS = ['logout', 'end-start', 'end-final', 'end-final-incomplete', 'drunk', 'close-drunk'];

export const EARLY_REASONS = [
  { code: 'sick', label: 'Заболел' },
  { code: 'left_site', label: 'Уехал с объекта' },
  { code: 'master_allowed', label: 'Разрешение мастера' },
  { code: 'personal', label: 'Личные обстоятельства' },
  { code: 'other', label: 'Другое', requiresText: true },
];

export const initialState = {
  // ── авторизация и смена ──────────────────────────────────────────────────
  masterAuthenticated: false,
  masterLogin: null,
  masterShiftOpen: false,
  shiftId: null,
  tabletShiftStartedAt: null,
  tabletShiftEndedAt: null,

  // ── навигация ────────────────────────────────────────────────────────────
  tabletPage: 'login',
  tabletStep: 'idle',
  tabletDialog: null,
  tabletClosingMode: false,

  // ── скан и кандидат ──────────────────────────────────────────────────────
  tabletCandidate: null,
  tabletResult: null,
  tabletAlcoRequired: false,
  tabletAlcoFaceVerified: false,
  tabletAlcoSelection: null,
  tabletLinkedTicketId: null,
  tabletCloseCandidateId: null,

  // ── счётчики смены (растут ТОЛЬКО после всех проверок) ───────────────────
  tabletShiftAcceptedIds: [],
  tabletShiftCheckedIds: [],
  tabletShiftWorkerStarts: {},

  // ── закрытие смены ───────────────────────────────────────────────────────
  tabletClosingQueue: [],
  tabletClosingAlcoIds: [],
  tabletShiftCloseResults: {},
  tabletShiftCloseUnverifiedIds: [],

  // ── уход ─────────────────────────────────────────────────────────────────
  tabletEarlyLeaveEmployeeId: null,
  tabletEarlyLeaveReason: '',
  tabletEarlyLeaveOtherText: '',

  // ── табель ───────────────────────────────────────────────────────────────
  tabletTimesheetSelectedWorkerId: null,

  // ── сеть и очередь ───────────────────────────────────────────────────────
  offline: false,
  syncing: false,
  queueCount: 0,
  lastSyncAt: null,
  lastToast: null,

  // ── данные с сервера ─────────────────────────────────────────────────────
  work: null,
  master: null,
  crew: [],
  brigadeVersion: null,
  geofence: null,
  timings: {},
};

export function reducer(state, action) {
  switch (action.type) {
    // ── авторизация ────────────────────────────────────────────────────────
    case 'LOGIN_OK':
      return {
        ...state,
        masterAuthenticated: true,
        masterLogin: action.login,
        master: action.master || state.master,
        tabletPage: 'menu',
        tabletStep: 'idle',
        tabletDialog: null,
      };

    /**
     * Выход НЕ закрывает смену и не сбрасывает таймер (ADR-4).
     * Сбрасываем только экран и кандидата: смена живёт в state и на сервере,
     * после повторного входа мастер видит ту же смену.
     */
    case 'LOGOUT':
      return {
        ...state,
        masterAuthenticated: false,
        masterLogin: null,
        tabletPage: 'login',
        tabletStep: 'idle',
        tabletDialog: null,
        tabletCandidate: null,
        tabletResult: null,
        tabletClosingMode: false,
        tabletCloseCandidateId: null,
      };

    // ── навигация ──────────────────────────────────────────────────────────
    case 'PAGE':
      return { ...state, tabletPage: action.page, tabletDialog: null };

    case 'STEP':
      return { ...state, tabletStep: action.step };

    case 'DIALOG':
      return { ...state, tabletDialog: action.dialog };

    case 'DIALOG_CLOSE':
      return { ...state, tabletDialog: null };

    /**
     * «Домой» — только иконка. Не закрывает смену, не удаляет отметки.
     * Обязательство алкотеста НЕ сбрасывается (раздел 3.3 архитектуры):
     * tabletAlcoSelection остаётся и вернётся на экран.
     */
    case 'HOME':
      return {
        ...state,
        tabletPage: 'menu',
        tabletDialog: null,
        tabletClosingMode: false,
        tabletCloseCandidateId: null,
        tabletCandidate: null,
      };

    // ── смена ──────────────────────────────────────────────────────────────
    case 'SHIFT_START':
      return {
        ...state,
        masterShiftOpen: true,
        shiftId: action.shiftId || null,
        tabletShiftStartedAt: action.startedAt || Date.now(),
        tabletShiftEndedAt: null,
        tabletShiftAcceptedIds: [],
        tabletShiftCheckedIds: [],
        tabletShiftWorkerStarts: {},
        tabletClosingQueue: [],
        tabletClosingAlcoIds: [],
        tabletShiftCloseResults: {},
        tabletShiftCloseUnverifiedIds: [],
        tabletClosingMode: false,
        tabletCloseCandidateId: null,
        tabletPage: 'scan',
        tabletStep: 'scan',
        tabletCandidate: null,
        tabletResult: null,
        tabletDialog: null,
      };

    case 'SHIFT_CLOSED': {
      const unverified = action.unverified || [];
      const results = { ...state.tabletShiftCloseResults };
      for (const id of unverified) {
        // НЕ подставляем фиктивное время ухода: out = null. Это прямое
        // требование раздела 16 архитектуры.
        results[id] = { status: 'not_rechecked', out: null, endMs: null, reason: action.reason || null };
      }
      return {
        ...state,
        masterShiftOpen: false,
        tabletShiftEndedAt: action.endedAt || Date.now(),
        tabletShiftCloseUnverifiedIds: unverified,
        tabletShiftCloseResults: results,
        tabletClosingMode: false,
        tabletPage: 'completed',
        tabletDialog: null,
      };
    }

    // ── кандидат и результат ───────────────────────────────────────────────
    case 'CANDIDATE':
      return {
        ...state,
        tabletCandidate: action.candidate,
        tabletStep: action.step || 'confirm',
        tabletResult: null,
      };

    case 'CANDIDATE_CLEAR':
      return { ...state, tabletCandidate: null, tabletStep: 'scan', tabletResult: null };

    case 'RESULT':
      return { ...state, tabletResult: action.result, tabletStep: 'result' };

    /** Счётчик растёт ТОЛЬКО здесь — после всех проверок. */
    case 'ACCEPT': {
      const ids = state.tabletShiftAcceptedIds.includes(action.employeeId)
        ? state.tabletShiftAcceptedIds
        : [...state.tabletShiftAcceptedIds, action.employeeId];
      return {
        ...state,
        tabletShiftAcceptedIds: ids,
        tabletShiftWorkerStarts: {
          ...state.tabletShiftWorkerStarts,
          [action.employeeId]: action.at || Date.now(),
        },
      };
    }

    case 'CHECKED': {
      const ids = state.tabletShiftCheckedIds.includes(action.employeeId)
        ? state.tabletShiftCheckedIds
        : [...state.tabletShiftCheckedIds, action.employeeId];
      return { ...state, tabletShiftCheckedIds: ids };
    }

    // ── алкотест ───────────────────────────────────────────────────────────
    case 'ALCO_REQUIRED':
      return {
        ...state,
        tabletAlcoRequired: true,
        tabletAlcoSelection: action.selection || null,
        tabletAlcoFaceVerified: false,
        tabletStep: 'alco',
      };

    case 'ALCO_FACE_VERIFIED':
      return { ...state, tabletAlcoFaceVerified: true };

    case 'ALCO_DONE':
      return {
        ...state,
        tabletAlcoRequired: false,
        tabletAlcoSelection: null,
        tabletAlcoFaceVerified: false,
      };

    // ── закрытие смены ─────────────────────────────────────────────────────
    case 'CLOSING_PREPARE': {
      const queue = action.queue && action.queue.length
        ? action.queue
        : state.tabletShiftAcceptedIds;
      return {
        ...state,
        tabletClosingMode: true,
        tabletClosingQueue: queue,
        tabletClosingAlcoIds: action.alcoIds || [],
        tabletShiftCloseResults: {},
        tabletShiftCheckedIds: [],
        tabletPage: 'closing',
        tabletStep: 'scan',
        tabletCandidate: null,
        tabletResult: null,
        tabletDialog: null,
      };
    }

    case 'CLOSE_RESULT':
      return {
        ...state,
        tabletShiftCloseResults: {
          ...state.tabletShiftCloseResults,
          [action.employeeId]: action.result,
        },
      };

    // ── уход ───────────────────────────────────────────────────────────────
    case 'EARLY_START':
      return {
        ...state,
        tabletEarlyLeaveEmployeeId: action.employeeId,
        tabletEarlyLeaveReason: '',
        tabletEarlyLeaveOtherText: '',
        tabletPage: 'early-reason',
      };

    case 'EARLY_REASON':
      return { ...state, tabletEarlyLeaveReason: action.reason, tabletEarlyLeaveOtherText: '' };

    case 'EARLY_TEXT':
      return { ...state, tabletEarlyLeaveOtherText: action.text };

    case 'EARLY_SAVED':
      return {
        ...state,
        tabletPage: 'early-list',
        tabletEarlyLeaveEmployeeId: null,
        tabletEarlyLeaveReason: '',
        tabletEarlyLeaveOtherText: '',
      };

    // ── табель ─────────────────────────────────────────────────────────────
    case 'TIMESHEET_SELECT':
      // Повторный клик по тому же ФИО возвращает полный табель.
      return {
        ...state,
        tabletTimesheetSelectedWorkerId:
          state.tabletTimesheetSelectedWorkerId === action.employeeId ? null : action.employeeId,
      };

    case 'TIMESHEET_CLEAR':
      return { ...state, tabletTimesheetSelectedWorkerId: null };

    // ── данные ─────────────────────────────────────────────────────────────
    case 'BOOT':
      return {
        ...state,
        work: action.work || state.work,
        crew: action.crew || state.crew,
        brigadeVersion: action.brigadeVersion || state.brigadeVersion,
        geofence: action.geofence || state.geofence,
        master: action.master || state.master,
      };

    case 'CREW':
      return { ...state, crew: action.crew, brigadeVersion: action.version };

    case 'NETWORK':
      return { ...state, offline: !!action.offline, syncing: !!action.syncing };

    case 'QUEUE':
      return { ...state, queueCount: action.count };

    case 'SYNCED':
      return { ...state, lastSyncAt: action.at || Date.now(), syncing: false };

    case 'TOAST':
      return { ...state, lastToast: action.toast };

    default:
      return state;
  }
}
