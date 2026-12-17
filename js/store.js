/* ==========================================================================
   Timetable PWA — Persistent State Store (Role 2)
   Manages theme preference, lab batch selection, custom rotation venues,
   and optional preview time override in localStorage.
   ========================================================================== */

const STORAGE_KEY = 'timetable.sectionA.v1';

const DEFAULT_PREFS = Object.freeze({
  theme: 'auto',          // 'auto' | 'light' | 'dark'
  labBatch: 'both',       // 'both' | 'mon-comm' | 'mon-dsp'
  customVenues: {},       // { [courseCode]: string }
  previewMinutes: null    // null (live) | 0..1439
});

function safeRead() {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_PREFS, customVenues: {} };
    const parsed = JSON.parse(raw);
    return {
      theme: ['auto', 'light', 'dark'].includes(parsed.theme) ? parsed.theme : 'auto',
      labBatch: ['both', 'mon-comm', 'mon-dsp'].includes(parsed.labBatch) ? parsed.labBatch : 'both',
      customVenues:
        parsed.customVenues && typeof parsed.customVenues === 'object'
          ? { ...parsed.customVenues }
          : {},
      previewMinutes:
        typeof parsed.previewMinutes === 'number' &&
        Number.isFinite(parsed.previewMinutes) &&
        parsed.previewMinutes >= 0 &&
        parsed.previewMinutes < 1440
          ? Math.round(parsed.previewMinutes)
          : null
    };
  } catch {
    return { ...DEFAULT_PREFS, customVenues: {} };
  }
}

function safeWrite(prefs) {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota or private-browsing errors gracefully
  }
}

export function createStore() {
  let state = safeRead();
  const listeners = new Set();

  function notify() {
    listeners.forEach((fn) => fn(state));
  }

  return {
    getState() {
      return state;
    },

    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },

    setTheme(theme) {
      if (!['auto', 'light', 'dark'].includes(theme)) return;
      state = { ...state, theme };
      safeWrite(state);
      notify();
    },

    setLabBatch(labBatch) {
      if (!['both', 'mon-comm', 'mon-dsp'].includes(labBatch)) return;
      state = { ...state, labBatch };
      safeWrite(state);
      notify();
    },

    setCustomVenue(courseCode, value) {
      const trimmed = String(value || '').trim();
      const nextVenues = { ...state.customVenues };
      if (!trimmed) {
        delete nextVenues[courseCode];
      } else {
        nextVenues[courseCode] = trimmed;
      }
      state = { ...state, customVenues: nextVenues };
      safeWrite(state);
      notify();
    },

    resetCustomVenue(courseCode) {
      const nextVenues = { ...state.customVenues };
      delete nextVenues[courseCode];
      state = { ...state, customVenues: nextVenues };
      safeWrite(state);
      notify();
    },

    setPreviewMinutes(minutes) {
      const next =
        minutes === null || minutes === undefined
          ? null
          : Math.max(0, Math.min(1439, Math.round(minutes)));
      state = { ...state, previewMinutes: next };
      safeWrite(state);
      notify();
    }
  };
}
