/**
 * Feature flags for progressive rollout
 * Check: features.FIELD_REACT_MIGRATION or URL ?beta=1
 */

const params = new URLSearchParams(window.location.search);
const isBeta = params.get('beta') === '1';

export const features = {
  /** Field PWA migrated to React — enables /field/* routes */
  FIELD_REACT_MIGRATION: true, // V1 fix: vanilla removed, React is the only field frontend
  /**
   * Аркада «Вахта» — плитка в играх Field.
   * ВЫКЛЮЧЕНО 27.11.2026: на проде нет бэкенда /api/field/game (404), игра не работает.
   * Включать только вместе с выкаткой routes/game.js + арта.
   */
  VIKING_GAME: false,
};

