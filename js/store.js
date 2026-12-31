/* ==========================================================================
   Timetable PWA — Persistent State Store (Hardened)
   Manages theme preference, lab batch selection, sanitized custom venues,
   and preview time override in localStorage with strict schema validation.
   ========================================================================== */

const STORAGE_KEY = 'timetable.sectionE.v1';
const LEGACY_STORAGE_KEY = 'timetable.sectionA.v1';
const VALID_THEMES = ['auto', 'light', 'dark', 'glass', 'warm'];
const VALID_GLASS_TINTS = ['slate', 'indigo', 'mist'];
const VALID_WARM_TINTS = ['washi', 'botanical', 'brass'];
const VALID_LAB_BATCHES = ['both', 'mon-fpga', 'mon-mw'];
const MAX_VENUE_LENGTH = 48;
const SAFE_COURSE_CODE_RE = /^[A-Z0-9]{2,16}$/;
const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/g;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const DEFAULT_PUSH_PREFS = Object.freeze({
  enabled: false,
  nextClass: true,
  leadMinutes: 10,        // 5 | 10
  freeGap: true,
  bothFree: true,
  eodCheckIn: true,
  eodMode: 'after-last'   // 'after-last' | 'fixed'
});

const VALID_GPA_GRADES = new Set(['S', 'A+', 'A', 'B', 'C', 'D', 'F']);
const DEFAULT_GPA_PLANNER = Object.freeze({
  prevCgpa: '',
  prevCredits: '',
  grades: {},
  credits: {}
});

const DEFAULT_PREFS = Object.freeze({
  theme: 'auto',          // 'auto' | 'light' | 'dark' | 'glass' | 'warm'
  glassTint: 'slate',     // 'slate' | 'indigo' | 'mist'
  warmTint: 'washi',      // 'washi' | 'botanical' | 'brass'
  labBatch: 'both',       // 'both' | 'mon-fpga' | 'mon-mw'
  reminderEnabled: false, // optional 5:30 PM daily unmarked reminder
  pushWorkerUrl: '',      // Cloudflare Worker origin (e.g. https://timetable-push.xxx.workers.dev)
  pushPrefs: DEFAULT_PUSH_PREFS,
  gpaPlanner: DEFAULT_GPA_PLANNER,
  customVenues: {},       // { [courseCode]: string }
  previewMinutes: null    // null (live) | 0..1439
});

function sanitizeGpaPlanner(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { prevCgpa: '', prevCredits: '', grades: {}, credits: {} };
  }
  const prevCgpa =
    raw.prevCgpa !== '' && raw.prevCgpa !== null && raw.prevCgpa !== undefined && Number.isFinite(Number(raw.prevCgpa))
      ? String(Math.max(0, Math.min(10, Math.round(Number(raw.prevCgpa) * 100) / 100)))
      : '';
  const prevCredits =
    raw.prevCredits !== '' && raw.prevCredits !== null && raw.prevCredits !== undefined && Number.isFinite(Number(raw.prevCredits))
      ? String(Math.max(0, Math.min(300, Math.round(Number(raw.prevCredits)))))
      : '';
  const grades = {};
  if (raw.grades && typeof raw.grades === 'object' && !Array.isArray(raw.grades)) {
    let count = 0;
    for (const key of Object.keys(raw.grades)) {
      if (count >= 20) break;
      if (FORBIDDEN_KEYS.has(key) || !SAFE_COURSE_CODE_RE.test(key)) continue;
      if (VALID_GPA_GRADES.has(raw.grades[key])) {
        grades[key] = raw.grades[key];
        count += 1;
      }
    }
  }
  const credits = {};
  if (raw.credits && typeof raw.credits === 'object' && !Array.isArray(raw.credits)) {
    let count = 0;
    for (const key of Object.keys(raw.credits)) {
      if (count >= 20) break;
      if (FORBIDDEN_KEYS.has(key) || !SAFE_COURSE_CODE_RE.test(key)) continue;
      const c = Number(raw.credits[key]);
      if (Number.isFinite(c) && c >= 1 && c <= 12) {
        credits[key] = Math.round(c);
        count += 1;
      }
    }
  }
  return { prevCgpa, prevCredits, grades, credits };
}

function sanitizeWorkerUrl(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.replace(CONTROL_CHARS_RE, '').trim().replace(/\/+$/, '');
  if (!trimmed || trimmed.length > 200) return '';
  try {
    const parsed = new URL(trimmed);
    const isLocal = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
    if (parsed.protocol !== 'https:' && !(isLocal && parsed.protocol === 'http:')) return '';
    return parsed.origin;
  } catch {
    return '';
  }
}

function sanitizePushPrefs(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_PUSH_PREFS };
  }
  return {
    enabled: Boolean(raw.enabled),
    nextClass: raw.nextClass !== false,
    leadMinutes: raw.leadMinutes === 5 ? 5 : 10,
    freeGap: raw.freeGap !== false,
    bothFree: raw.bothFree !== false,
    eodCheckIn: raw.eodCheckIn !== false,
    eodMode: raw.eodMode === 'fixed' ? 'fixed' : 'after-last'
  };
}

function sanitizeVenueText(value) {
  if (typeof value !== 'string') return '';
  return value.replace(CONTROL_CHARS_RE, '').trim().slice(0, MAX_VENUE_LENGTH);
}

function sanitizeCustomVenues(rawVenues) {
  const clean = {};
  if (!rawVenues || typeof rawVenues !== 'object' || Array.isArray(rawVenues)) {
    return clean;
  }
  let count = 0;
  for (const key of Object.keys(rawVenues)) {
    if (count >= 20) break;
    if (FORBIDDEN_KEYS.has(key) || !SAFE_COURSE_CODE_RE.test(key)) continue;
    const sanitized = sanitizeVenueText(rawVenues[key]);
    if (sanitized) {
      clean[key] = sanitized;
      count += 1;
    }
  }
  return clean;
}

function safeRead() {
  const fallback = () => ({
    ...DEFAULT_PREFS,
    pushPrefs: { ...DEFAULT_PUSH_PREFS },
    gpaPlanner: sanitizeGpaPlanner(null),
    customVenues: {}
  });
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      const legacyRaw = window.localStorage.getItem(LEGACY_STORAGE_KEY);
      if (legacyRaw) {
        const legacyParsed = JSON.parse(legacyRaw);
        const migratedTheme =
          legacyParsed && VALID_THEMES.includes(legacyParsed.theme)
            ? legacyParsed.theme
            : 'auto';
        return { ...fallback(), theme: migratedTheme };
      }
      return fallback();
    }
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return fallback();
    }
    return {
      theme: VALID_THEMES.includes(parsed.theme) ? parsed.theme : 'auto',
      glassTint: VALID_GLASS_TINTS.includes(parsed.glassTint) ? parsed.glassTint : 'slate',
      warmTint: VALID_WARM_TINTS.includes(parsed.warmTint) ? parsed.warmTint : 'washi',
      labBatch: VALID_LAB_BATCHES.includes(parsed.labBatch) ? parsed.labBatch : 'both',
      reminderEnabled: Boolean(parsed.reminderEnabled),
      pushWorkerUrl: sanitizeWorkerUrl(parsed.pushWorkerUrl),
      pushPrefs: sanitizePushPrefs(parsed.pushPrefs),
      gpaPlanner: sanitizeGpaPlanner(parsed.gpaPlanner),
      customVenues: sanitizeCustomVenues(parsed.customVenues),
      previewMinutes:
        typeof parsed.previewMinutes === 'number' &&
        Number.isFinite(parsed.previewMinutes) &&
        parsed.previewMinutes >= 0 &&
        parsed.previewMinutes < 1440
          ? Math.round(parsed.previewMinutes)
          : null
    };
  } catch {
    return fallback();
  }
}

function safeWrite(prefs) {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
    return true;
  } catch {
    return false;
  }
}

function shallowEqualObj(a, b) {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, k) || a[k] !== b[k]) return false;
  }
  return true;
}

export function createStore() {
  let state = safeRead();
  let storageFailed = false;
  const listeners = new Set();
  const storageErrorListeners = new Set();

  function notify() {
    listeners.forEach((fn) => fn(state));
  }

  function persist(nextState) {
    state = nextState;
    const ok = safeWrite(state);
    if (!ok && !storageFailed) {
      storageFailed = true;
      storageErrorListeners.forEach((fn) => fn());
    }
    notify();
  }

  return {
    getState() {
      return state;
    },

    hasStorageError() {
      return storageFailed;
    },

    onStorageError(fn) {
      storageErrorListeners.add(fn);
      return () => storageErrorListeners.delete(fn);
    },

    updateGpaPlanner(patch) {
      if (!patch || typeof patch !== 'object') return;
      const cur = state.gpaPlanner || sanitizeGpaPlanner(null);
      const next = sanitizeGpaPlanner({
        ...cur,
        ...patch,
        grades: patch.grades ? { ...cur.grades, ...patch.grades } : cur.grades,
        credits: patch.credits ? { ...cur.credits, ...patch.credits } : cur.credits
      });
      if (JSON.stringify(cur) === JSON.stringify(next)) return;
      persist({ ...state, gpaPlanner: next });
    },

    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },

    setTheme(theme) {
      if (!VALID_THEMES.includes(theme)) return;
      if (state.theme === theme) return;
      state = { ...state, theme };
      safeWrite(state);
      notify();
    },

    setGlassTint(tint) {
      if (!VALID_GLASS_TINTS.includes(tint)) return;
      if (state.glassTint === tint) return;
      state = { ...state, glassTint: tint };
      safeWrite(state);
      notify();
    },

    setWarmTint(tint) {
      if (!VALID_WARM_TINTS.includes(tint)) return;
      if (state.warmTint === tint) return;
      state = { ...state, warmTint: tint };
      safeWrite(state);
      notify();
    },

    setLabBatch(labBatch) {
      if (!VALID_LAB_BATCHES.includes(labBatch)) return;
      if (state.labBatch === labBatch) return;
      state = { ...state, labBatch };
      safeWrite(state);
      notify();
    },

    setReminderEnabled(enabled) {
      const next = Boolean(enabled);
      if (state.reminderEnabled === next) return;
      state = { ...state, reminderEnabled: next };
      safeWrite(state);
      notify();
    },

    setPushWorkerUrl(url) {
      const next = sanitizeWorkerUrl(url);
      if (state.pushWorkerUrl === next) return;
      state = { ...state, pushWorkerUrl: next };
      safeWrite(state);
      notify();
    },

    updatePushPrefs(patch) {
      if (!patch || typeof patch !== 'object') return;
      const merged = sanitizePushPrefs({ ...state.pushPrefs, ...patch });
      if (shallowEqualObj(state.pushPrefs, merged)) return;
      state = { ...state, pushPrefs: merged };
      safeWrite(state);
      notify();
    },

    replaceCustomVenues(rawVenues) {
      const nextVenues = sanitizeCustomVenues(rawVenues);
      if (shallowEqualObj(state.customVenues, nextVenues)) return;
      state = { ...state, customVenues: nextVenues };
      safeWrite(state);
      notify();
    },

    batchUpdate(patch) {
      if (!patch || typeof patch !== 'object') return;
      let changed = false;
      const next = { ...state };
      if (patch.theme !== undefined && VALID_THEMES.includes(patch.theme) && next.theme !== patch.theme) {
        next.theme = patch.theme;
        changed = true;
      }
      if (
        patch.glassTint !== undefined &&
        VALID_GLASS_TINTS.includes(patch.glassTint) &&
        next.glassTint !== patch.glassTint
      ) {
        next.glassTint = patch.glassTint;
        changed = true;
      }
      if (
        patch.warmTint !== undefined &&
        VALID_WARM_TINTS.includes(patch.warmTint) &&
        next.warmTint !== patch.warmTint
      ) {
        next.warmTint = patch.warmTint;
        changed = true;
      }
      if (
        patch.labBatch !== undefined &&
        VALID_LAB_BATCHES.includes(patch.labBatch) &&
        next.labBatch !== patch.labBatch
      ) {
        next.labBatch = patch.labBatch;
        changed = true;
      }
      if (typeof patch.reminderEnabled === 'boolean' && next.reminderEnabled !== patch.reminderEnabled) {
        next.reminderEnabled = patch.reminderEnabled;
        changed = true;
      }
      if (patch.customVenues !== undefined) {
        const cleanVenues = sanitizeCustomVenues(patch.customVenues);
        if (!shallowEqualObj(next.customVenues, cleanVenues)) {
          next.customVenues = cleanVenues;
          changed = true;
        }
      }
      if (!changed) return;
      state = next;
      safeWrite(state);
      notify();
    },

    setCustomVenue(courseCode, value) {
      if (
        typeof courseCode !== 'string' ||
        FORBIDDEN_KEYS.has(courseCode) ||
        !SAFE_COURSE_CODE_RE.test(courseCode)
      ) {
        return;
      }
      const sanitized = sanitizeVenueText(value);
      const nextVenues = { ...state.customVenues };
      if (!sanitized) {
        delete nextVenues[courseCode];
      } else {
        nextVenues[courseCode] = sanitized;
      }
      state = { ...state, customVenues: nextVenues };
      safeWrite(state);
      notify();
    },

    resetCustomVenue(courseCode) {
      if (
        typeof courseCode !== 'string' ||
        FORBIDDEN_KEYS.has(courseCode) ||
        !SAFE_COURSE_CODE_RE.test(courseCode)
      ) {
        return;
      }
      if (!Object.prototype.hasOwnProperty.call(state.customVenues, courseCode)) return;
      const nextVenues = { ...state.customVenues };
      delete nextVenues[courseCode];
      state = { ...state, customVenues: nextVenues };
      safeWrite(state);
      notify();
    },

    setPreviewMinutes(minutes, options = { persist: true }) {
      const next =
        minutes === null || minutes === undefined
          ? null
          : Math.max(0, Math.min(1439, Math.round(minutes)));
      const changed = state.previewMinutes !== next;
      state = { ...state, previewMinutes: next };
      if (options.persist !== false) {
        safeWrite(state);
      }
      if (changed) {
        notify();
      }
    }
  };
}
