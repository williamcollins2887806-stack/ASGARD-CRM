import { create } from 'zustand';

export const useGameStore = create((set, get) => ({
  player: null,
  day: null,
  map: null,
  lastResult: null,
  muted: false,
  phase: 'boot', // boot | entry | weld | result | callsign | map
  setPlayer: (player) => set({ player }),
  setDay: (day) => set({ day }),
  setMap: (map) => set({ map }),
  setResult: (lastResult) => set({ lastResult }),
  setPhase: (phase) => set({ phase }),
  setMuted: (muted) => set({ muted }),
  patchPlayer: (patch) => set({ player: { ...(get().player || {}), ...patch } }),
}));
