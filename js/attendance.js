/* ==========================================================================
   Timetable PWA — Single-User Attendance Store & SASTRA Policy Engine
   - Official SASTRA Deemed University rules (effective Jan 28, 2026):
       >= 75%       Safe / Exam Eligible (revised from 80%)
       70% – 74.9%  Condonation fee per course
       65% – 69.9%  Condonation fee + caution deposit
       60% – 64.9%  Special make-up classes + condonation fee + caution deposit
       < 60%        Approved MOOC next semester (fee + deposit) or repeat sem
   - Smooth localStorage persistence + navigator.storage.persist() + JSON backup
   - Exact Even Sem 2027 course hour totals derived from calendar.json
   ========================================================================== */

import { WEEKDAYS, resolveSlotCourses } from './time-engine.js';

const ATTENDANCE_STORAGE_KEY = 'timetable.attendance.sectionE.even2027.v1';
export const SEMESTER_START_ISO = '2027-01-04';
const SAFE_KEY_RE = /^\d{4}-\d{2}-\d{2}\|[A-Z0-9]{2,16}\|[0-9-]{1,12}$/;
const SAFE_CODE_RE = /^[A-Z0-9]{2,16}$/;
const VALID_STATUSES = new Set(['present', 'absent', 'od', 'cancelled']);
const VALID_TARGETS = [75, 80];
const CONTROL_AND_BIDI_RE = /[\u0000-\u001F\u007F\u202A-\u202E\u2066-\u2069]/g;

function sanitizeNoteText(value) {
  if (typeof value !== 'string') return '';
  return value.replace(CONTROL_AND_BIDI_RE, '').trim().slice(0, 80);
}

export function isAttendanceDateAllowed(isoDate) {
  return typeof isoDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(isoDate) && isoDate >= SEMESTER_START_ISO;
}

export const SASTRA_POLICY = Object.freeze({
  effectiveDate: 'July 2026',
  minRequiredPct: 75,
  safeBufferPct: 80,
  ciaWeight: 50,
  eseWeight: 50,
  revaluationHours: 72,
  bands: [
    {
      key: 'safe',
      min: 75,
      range: '75% – 100%',
      shortLabel: 'Safe',
      label: 'Exam eligible (no penalty)',
      tone: 'live'
    },
    {
      key: 'condonation',
      min: 70,
      range: '70% – 74.9%',
      shortLabel: 'Condonation',
      label: 'Condonation fee required per course',
      tone: 'warn'
    },
    {
      key: 'deposit',
      min: 65,
      range: '65% – 69.9%',
      shortLabel: 'Fee + Deposit',
      label: 'Condonation fee + caution deposit',
      tone: 'warn'
    },
    {
      key: 'special',
      min: 60,
      range: '60% – 64.9%',
      shortLabel: 'Special Classes',
      label: 'Special make-up classes + fee + deposit',
      tone: 'danger'
    },
    {
      key: 'mooc',
      min: 50,
      range: '50% – 59.9%',
      shortLabel: 'MOOC / Repeat',
      label: 'Approved MOOC next sem (fee + deposit) or repeat course (if cumulative ≥ 50%)',
      tone: 'danger'
    },
    {
      key: 'redo',
      min: 0,
      range: 'Cum. < 50%',
      shortLabel: 'Redo Semester',
      label: 'Not permitted for any ESE — must redo the semester next year',
      tone: 'danger'
    }
  ]
});

export const SASTRA_GRADES = Object.freeze([
  { grade: 'S', points: 10, minTotal: 91, desc: 'Outstanding' },
  { grade: 'A+', points: 9, minTotal: 86, desc: 'Excellent' },
  { grade: 'A', points: 8, minTotal: 75, desc: 'Very Good' },
  { grade: 'B', points: 7, minTotal: 66, desc: 'Good' },
  { grade: 'C', points: 6, minTotal: 55, desc: 'Satisfactory' },
  { grade: 'D', points: 5, minTotal: 50, desc: 'Pass' }
]);

const DEFAULT_DATA = Object.freeze({
  version: 1,
  targetPct: 75,
  records: {},
  baselines: {},
  marks: {},
  notes: {}
});

function clampMark(val, max = 50) {
  if (val === '' || val === null || val === undefined) return null;
  const n = Number(val);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(max, Math.round(n * 10) / 10));
}

function sanitizeMarks(raw) {
  const clean = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return clean;
  let count = 0;
  for (const code of Object.keys(raw)) {
    if (count >= 20) break;
    if (!SAFE_CODE_RE.test(code)) continue;
    const m = raw[code];
    if (!m || typeof m !== 'object') continue;
    const entry = {
      cia1: clampMark(m.cia1, 50),
      cia2: clampMark(m.cia2, 50),
      cia3: clampMark(m.cia3, 50),
      internal: clampMark(m.internal, 50)
    };
    if (entry.cia1 !== null || entry.cia2 !== null || entry.cia3 !== null || entry.internal !== null) {
      if (typeof m.updatedAt === 'number' && Number.isFinite(m.updatedAt) && m.updatedAt > 0) {
        entry.updatedAt = Math.round(m.updatedAt);
      }
      clean[code] = entry;
      count += 1;
    }
  }
  return clean;
}

function sanitizeNotes(raw) {
  const clean = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return clean;
  let count = 0;
  for (const code of Object.keys(raw)) {
    if (count >= 20) break;
    if (!SAFE_CODE_RE.test(code)) continue;
    const list = raw[code];
    if (!Array.isArray(list)) continue;
    const items = [];
    for (const item of list.slice(0, 20)) {
      if (!item || typeof item !== 'object') continue;
      const text = sanitizeNoteText(item.text);
      if (!text) continue;
      const id =
        typeof item.id === 'string' && /^[a-z0-9_-]{3,24}$/i.test(item.id)
          ? item.id
          : `n_${Date.now().toString(36)}_${items.length}`;
      items.push({ id, text, done: Boolean(item.done) });
    }
    if (items.length > 0) {
      clean[code] = items;
      count += 1;
    }
  }
  return clean;
}

function sanitizeRecords(raw) {
  const clean = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return clean;
  let count = 0;
  for (const key of Object.keys(raw)) {
    if (count >= 750) break;
    if (!SAFE_KEY_RE.test(key)) continue;
    const isoDate = key.slice(0, 10);
    if (!isAttendanceDateAllowed(isoDate)) continue;
    const rec = raw[key];
    if (!rec || typeof rec !== 'object' || !VALID_STATUSES.has(rec.status)) continue;
    const hours =
      typeof rec.hours === 'number' && Number.isFinite(rec.hours) && rec.hours >= 1 && rec.hours <= 4
        ? Math.round(rec.hours)
        : 1;
    const entry = { status: rec.status, hours };
    if (typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) && rec.updatedAt > 0) {
      entry.updatedAt = Math.round(rec.updatedAt);
    }
    clean[key] = entry;
    count += 1;
  }
  return clean;
}

function sanitizeBaselines(raw) {
  const clean = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return clean;
  let count = 0;
  for (const code of Object.keys(raw)) {
    if (count >= 20) break;
    if (!SAFE_CODE_RE.test(code)) continue;
    const b = raw[code];
    if (!b || typeof b !== 'object') continue;
    const conducted =
      typeof b.conducted === 'number' && Number.isFinite(b.conducted)
        ? Math.max(0, Math.min(300, Math.round(b.conducted)))
        : 0;
    const attended =
      typeof b.attended === 'number' && Number.isFinite(b.attended)
        ? Math.max(0, Math.min(conducted, Math.round(b.attended)))
        : 0;
    if (conducted > 0 || attended > 0) {
      const entry = { attended, conducted };
      if (typeof b.updatedAt === 'number' && Number.isFinite(b.updatedAt) && b.updatedAt > 0) {
        entry.updatedAt = Math.round(b.updatedAt);
      }
      clean[code] = entry;
      count += 1;
    }
  }
  return clean;
}

function sanitizePayload(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ...DEFAULT_DATA, records: {}, baselines: {}, marks: {}, notes: {} };
  }
  return {
    version: 1,
    targetPct: VALID_TARGETS.includes(Number(parsed.targetPct)) ? Number(parsed.targetPct) : 75,
    records: sanitizeRecords(parsed.records),
    baselines: sanitizeBaselines(parsed.baselines),
    marks: sanitizeMarks(parsed.marks),
    notes: sanitizeNotes(parsed.notes)
  };
}

function readAttendance() {
  try {
    const raw = window.localStorage.getItem(ATTENDANCE_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_DATA, records: {}, baselines: {} };
    const parsed = JSON.parse(raw);
    const clean = sanitizePayload(parsed);
    if (
      parsed &&
      parsed.records &&
      Object.keys(parsed.records).length !== Object.keys(clean.records).length
    ) {
      writeAttendance(clean);
    }
    return clean;
  } catch {
    return { ...DEFAULT_DATA, records: {}, baselines: {} };
  }
}

function writeAttendance(data) {
  try {
    window.localStorage.setItem(ATTENDANCE_STORAGE_KEY, JSON.stringify(data));
    return true;
  } catch {
    return false;
  }
}

export function makeRecordKey(isoDate, courseCode, slotIds) {
  const slotPart = Array.isArray(slotIds) ? slotIds.join('-') : String(slotIds);
  return `${isoDate}|${courseCode}|${slotPart}`;
}

export function parseRecordKey(key) {
  const [isoDate, courseCode, slotPart] = key.split('|');
  return { isoDate, courseCode, slotPart };
}

export function createAttendanceStore() {
  let state = readAttendance();
  let storageFailed = false;
  const listeners = new Set();
  const storageErrorListeners = new Set();

  // Request persistent storage silently so iOS/browser protects attendance logs
  if (typeof navigator !== 'undefined' && navigator.storage && navigator.storage.persist) {
    navigator.storage.persist().catch(() => {});
  }

  function notify() {
    listeners.forEach((fn) => fn(state));
  }

  function commit(nextState) {
    state = nextState;
    const ok = writeAttendance(state);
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

    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },

    getRecord(isoDate, courseCode, slotIds) {
      if (!isAttendanceDateAllowed(isoDate)) return null;
      return state.records[makeRecordKey(isoDate, courseCode, slotIds)] || null;
    },

    /**
     * Marks a class session (only on or after Jan 4, 2027). Tapping the active status clears it.
     * Returns { prev, next, key } for 1-tap Undo support.
     */
    toggleMark(isoDate, courseCode, slotIds, status, hours = 1) {
      if (!isAttendanceDateAllowed(isoDate) || !VALID_STATUSES.has(status)) return null;
      const key = makeRecordKey(isoDate, courseCode, slotIds);
      if (!SAFE_KEY_RE.test(key)) return null;
      const prev = state.records[key] ? { ...state.records[key] } : null;
      const nextRecords = { ...state.records };
      let next = null;
      if (nextRecords[key] && nextRecords[key].status === status) {
        delete nextRecords[key];
      } else {
        next = {
          status,
          hours: Math.max(1, Math.min(4, Math.round(hours))),
          updatedAt: Date.now()
        };
        nextRecords[key] = next;
      }
      commit({ ...state, records: nextRecords });
      return { key, prev, next };
    },

    /**
     * Restores a single record by key (used for 1-tap Undo on single-class marks).
     */
    restoreRecord(key, prevRec) {
      if (typeof key !== 'string' || !SAFE_KEY_RE.test(key)) return;
      const nextRecords = { ...state.records };
      if (!prevRec) {
        delete nextRecords[key];
      } else if (VALID_STATUSES.has(prevRec.status)) {
        nextRecords[key] = {
          status: prevRec.status,
          hours: Math.max(1, Math.min(4, Math.round(prevRec.hours || 1))),
          updatedAt: Date.now()
        };
      }
      commit({ ...state, records: nextRecords });
    },

    /**
     * Marks multiple sessions at once (only on or after Jan 4, 2027).
     */
    markMany(entries) {
      if (!Array.isArray(entries) || entries.length === 0) return;
      const nextRecords = { ...state.records };
      const now = Date.now();
      let changed = false;
      for (const item of entries) {
        if (!isAttendanceDateAllowed(item.isoDate)) continue;
        const key = makeRecordKey(item.isoDate, item.courseCode, item.slotIds);
        if (!SAFE_KEY_RE.test(key) || !VALID_STATUSES.has(item.status)) continue;
        const hrs = Math.max(1, Math.min(4, Math.round(item.hours || 1)));
        if (!nextRecords[key] || nextRecords[key].status !== item.status || nextRecords[key].hours !== hrs) {
          nextRecords[key] = { status: item.status, hours: hrs, updatedAt: now };
          changed = true;
        }
      }
      if (changed) {
        commit({ ...state, records: nextRecords });
      }
    },

    restoreRecordsSnapshot(snapshotRecords) {
      commit({ ...state, records: sanitizeRecords(snapshotRecords) });
    },

    deleteRecordByKey(key) {
      if (!Object.prototype.hasOwnProperty.call(state.records, key)) return;
      const nextRecords = { ...state.records };
      delete nextRecords[key];
      commit({ ...state, records: nextRecords });
    },

    setTargetPct(pct) {
      const num = Number(pct);
      if (!VALID_TARGETS.includes(num) || state.targetPct === num) return;
      commit({ ...state, targetPct: num });
    },

    setBaseline(courseCode, attended, conducted) {
      if (!SAFE_CODE_RE.test(courseCode)) return;
      const safeConducted = Math.max(0, Math.min(300, Math.round(Number(conducted) || 0)));
      const safeAttended = Math.max(0, Math.min(safeConducted, Math.round(Number(attended) || 0)));
      const nextBaselines = { ...state.baselines };
      if (safeConducted === 0 && safeAttended === 0) {
        delete nextBaselines[courseCode];
      } else {
        nextBaselines[courseCode] = { attended: safeAttended, conducted: safeConducted, updatedAt: Date.now() };
      }
      commit({ ...state, baselines: nextBaselines });
    },

    exportJson() {
      return JSON.stringify(
        {
          app: 'timetable-pwa',
          section: 'E',
          semester: 'Even Sem 2027',
          exportedAt: new Date().toISOString(),
          ...state
        },
        null,
        2
      );
    },

    importPayload(rawObj) {
      const clean = sanitizePayload(rawObj);
      if (JSON.stringify(clean) === JSON.stringify(state)) {
        return state;
      }
      commit(clean);
      return clean;
    },

    importJson(rawText) {
      if (typeof rawText !== 'string' || rawText.length > 262144) {
        throw new Error('Import payload exceeds 256 KB limit.');
      }
      const parsed = JSON.parse(rawText);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Invalid attendance backup payload.');
      }
      return this.importPayload(parsed);
    },

    exportSyncCode() {
      const json = JSON.stringify({
        v: 1,
        t: state.targetPct,
        r: state.records,
        b: state.baselines,
        m: state.marks,
        n: state.notes
      });
      const bytes = new TextEncoder().encode(json);
      let bin = '';
      for (let i = 0; i < bytes.length; i += 8192) {
        bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
      }
      return 'TT1-' + btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    },

    async exportSyncCodeCompressed() {
      const json = JSON.stringify({
        v: 1,
        t: state.targetPct,
        r: state.records,
        b: state.baselines,
        m: state.marks,
        n: state.notes
      });
      const rawBytes = new TextEncoder().encode(json);
      if (typeof CompressionStream === 'function') {
        try {
          const stream = new Blob([rawBytes]).stream().pipeThrough(new CompressionStream('deflate-raw'));
          const compressed = new Uint8Array(await new Response(stream).arrayBuffer());
          if (compressed.byteLength < rawBytes.byteLength) {
            let bin = '';
            for (let i = 0; i < compressed.length; i += 8192) {
              bin += String.fromCharCode(...compressed.subarray(i, i + 8192));
            }
            return 'TT2-' + btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
          }
        } catch {
          // Fall back to TT1- uncompressed format
        }
      }
      return this.exportSyncCode();
    },

    importSyncCode(code) {
      const trimmed = String(code || '').trim();
      if (trimmed.length > 360000) {
        throw new Error('Sync code exceeds maximum allowed length.');
      }
      if (trimmed.startsWith('TT2-')) {
        throw new Error('Use async importSyncCodeAuto for compressed TT2- sync codes.');
      }
      const body = trimmed.startsWith('TT1-') ? trimmed.slice(4) : trimmed;
      const base64 = body.replace(/-/g, '+').replace(/_/g, '/');
      const padLen = (4 - (base64.length % 4)) % 4;
      const padded = base64 + '='.repeat(padLen);
      const bin = atob(padded);
      const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
      const json = new TextDecoder().decode(bytes);
      if (json.length > 262144) {
        throw new Error('Decoded sync payload exceeds 256 KB limit.');
      }
      const parsed = JSON.parse(json);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Invalid sync code payload.');
      }
      return this.importPayload({
        targetPct: parsed.t ?? parsed.targetPct,
        records: parsed.r ?? parsed.records,
        baselines: parsed.b ?? parsed.baselines,
        marks: parsed.m ?? parsed.marks,
        notes: parsed.n ?? parsed.notes
      });
    },

    async importSyncCodeAuto(code) {
      const trimmed = String(code || '').trim();
      if (trimmed.length > 360000) {
        throw new Error('Sync code exceeds maximum allowed length.');
      }
      if (!trimmed.startsWith('TT2-')) {
        return this.importSyncCode(trimmed);
      }
      if (typeof DecompressionStream !== 'function') {
        throw new Error('Compressed sync codes are not supported in this browser.');
      }
      const body = trimmed.slice(4);
      const base64 = body.replace(/-/g, '+').replace(/_/g, '/');
      const padLen = (4 - (base64.length % 4)) % 4;
      const bin = atob(base64 + '='.repeat(padLen));
      const compressed = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
      const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
      const reader = stream.getReader();
      const chunks = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > 262144) {
          await reader.cancel().catch(() => {});
          throw new Error('Decoded sync payload exceeds 256 KB limit.');
        }
        chunks.push(value);
      }
      const out = new Uint8Array(total);
      let offset = 0;
      for (const c of chunks) {
        out.set(c, offset);
        offset += c.byteLength;
      }
      const json = new TextDecoder().decode(out);
      const parsed = JSON.parse(json);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Invalid sync code payload.');
      }
      return this.importPayload({
        targetPct: parsed.t ?? parsed.targetPct,
        records: parsed.r ?? parsed.records,
        baselines: parsed.b ?? parsed.baselines,
        marks: parsed.m ?? parsed.marks,
        notes: parsed.n ?? parsed.notes
      });
    },

    setCourseMarks(courseCode, rawMarks) {
      if (!SAFE_CODE_RE.test(courseCode)) return false;
      const cur = (state.marks && state.marks[courseCode]) || null;
      const entry = {
        cia1: clampMark(rawMarks.cia1, 50),
        cia2: clampMark(rawMarks.cia2, 50),
        cia3: clampMark(rawMarks.cia3, 50),
        internal: clampMark(rawMarks.internal, 50)
      };
      const isEmpty =
        entry.cia1 === null && entry.cia2 === null && entry.cia3 === null && entry.internal === null;
      if (isEmpty && !cur) return false;
      if (
        !isEmpty &&
        cur &&
        cur.cia1 === entry.cia1 &&
        cur.cia2 === entry.cia2 &&
        cur.cia3 === entry.cia3 &&
        cur.internal === entry.internal
      ) {
        return false;
      }
      const nextMarks = { ...(state.marks || {}) };
      if (isEmpty) {
        delete nextMarks[courseCode];
      } else {
        nextMarks[courseCode] = { ...entry, updatedAt: Date.now() };
      }
      commit({ ...state, marks: nextMarks });
      return true;
    },

    addCourseNote(courseCode, rawText) {
      if (!SAFE_CODE_RE.test(courseCode)) return;
      const text = sanitizeNoteText(String(rawText || ''));
      if (!text) return;
      const nextNotes = { ...(state.notes || {}) };
      const existing = Array.isArray(nextNotes[courseCode]) ? nextNotes[courseCode] : [];
      if (existing.length >= 20) return;
      const id = `n_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`;
      nextNotes[courseCode] = [{ id, text, done: false }, ...existing];
      commit({ ...state, notes: nextNotes });
    },

    toggleCourseNote(courseCode, noteId) {
      if (!SAFE_CODE_RE.test(courseCode)) return;
      const existing = (state.notes && state.notes[courseCode]) || [];
      const nextList = existing.map((item) =>
        item.id === noteId ? { ...item, done: !item.done } : item
      );
      commit({ ...state, notes: { ...(state.notes || {}), [courseCode]: nextList } });
    },

    deleteCourseNote(courseCode, noteId) {
      if (!SAFE_CODE_RE.test(courseCode)) return;
      const existing = (state.notes && state.notes[courseCode]) || [];
      const nextList = existing.filter((item) => item.id !== noteId);
      const nextNotes = { ...(state.notes || {}) };
      if (nextList.length === 0) delete nextNotes[courseCode];
      else nextNotes[courseCode] = nextList;
      commit({ ...state, notes: nextNotes });
    },

    resetAll() {
      commit({ ...DEFAULT_DATA, targetPct: state.targetPct, records: {}, baselines: {}, marks: {}, notes: {} });
    }
  };
}

/* ==========================================================================
   SASTRA Policy & Semester Bunks Calculation Engine
   ========================================================================== */

export function getSastraBand(pct) {
  if (pct === null || pct === undefined || Number.isNaN(pct)) {
    return SASTRA_POLICY.bands[0];
  }
  for (const band of SASTRA_POLICY.bands) {
    if (pct >= band.min) return band;
  }
  return SASTRA_POLICY.bands[SASTRA_POLICY.bands.length - 1];
}

const semesterTotalsCache = new WeakMap();

/**
 * Computes exact scheduled semester hours per course from calendar.json (Even Sem 2027),
 * accounting for all 75 regular instructional days including Working Saturdays and their day orders.
 * Memoized by (schedule, calendar, labBatch) for fast 120Hz renders.
 */
export function computeSemesterCourseTotals(schedule, calendar, labBatch = 'both') {
  let byCalendar = semesterTotalsCache.get(schedule);
  if (!byCalendar) {
    byCalendar = new WeakMap();
    semesterTotalsCache.set(schedule, byCalendar);
  }
  const calKey = calendar || schedule;
  let byBatch = byCalendar.get(calKey);
  if (!byBatch) {
    byBatch = new Map();
    byCalendar.set(calKey, byBatch);
  }
  const cached = byBatch.get(labBatch);
  if (cached) return cached;

  const totals = {};
  for (const code of Object.keys(schedule.courses)) {
    totals[code] = 0;
  }

  // Count exact occurrences of mon..fri across all working days in Even Sem 2027
  const weekdayCounts = { mon: 0, tue: 0, wed: 0, thu: 0, fri: 0 };
  if (calendar && calendar.days) {
    for (const [iso, entry] of Object.entries(calendar.days)) {
      if (entry.sem !== 'even' || typeof entry.wd !== 'number' || !isAttendanceDateAllowed(iso)) continue;
      let dayKey = entry.follows;
      if (!dayKey) {
        const dow = new Date(`${iso}T00:00:00Z`).getUTCDay();
        if (dow >= 1 && dow <= 5) dayKey = WEEKDAYS[dow - 1];
      }
      if (dayKey && Object.prototype.hasOwnProperty.call(weekdayCounts, dayKey)) {
        weekdayCounts[dayKey] += 1;
      }
    }
  } else {
    // Fallback if calendar unavailable (15 weeks standard)
    weekdayCounts.mon = 15;
    weekdayCounts.tue = 15;
    weekdayCounts.wed = 15;
    weekdayCounts.thu = 15;
    weekdayCounts.fri = 15;
  }

  for (const dayKey of WEEKDAYS) {
    const occurrences = weekdayCounts[dayKey] || 0;
    const dayMap = schedule.weekly[dayKey] || {};
    for (const slot of schedule.slots) {
      const entry = dayMap[String(slot.id)];
      if (!entry || !Array.isArray(entry.courses) || entry.courses.length === 0) continue;
      if (entry.splitLab) {
        const resolved = resolveSlotCourses(dayKey, entry, labBatch);
        if (resolved.length > 1) {
          // 'both' mode: each student only attends one lab per week (half of Mon+Thu combined slots)
          for (const code of resolved) {
            totals[code] = (totals[code] || 0) + occurrences * 0.5;
          }
        } else if (resolved.length === 1) {
          totals[resolved[0]] = (totals[resolved[0]] || 0) + occurrences;
        }
      } else {
        for (const code of entry.courses) {
          totals[code] = (totals[code] || 0) + occurrences;
        }
      }
    }
  }

  // Round half-hours cleanly (e.g., if Mon count != Thu count by 1)
  for (const code of Object.keys(totals)) {
    totals[code] = Math.round(totals[code]);
  }
  byBatch.set(labBatch, totals);
  return totals;
}

const overallAttendanceCache = new WeakMap();
const ciaWindowsCache = new WeakMap();
const evenWorkingDaysCache = new WeakMap();

function computeCourseStatsFromLogs(courseCode, course, scheduledSemHours, baseline, targetPct, courseLogs) {
  let markedPresent = 0;
  let markedOd = 0;
  let markedAbsent = 0;
  let markedCancelled = 0;

  for (const log of courseLogs) {
    if (log.status === 'present') markedPresent += log.hours;
    else if (log.status === 'od') markedOd += log.hours;
    else if (log.status === 'absent') markedAbsent += log.hours;
    else if (log.status === 'cancelled') markedCancelled += log.hours;
  }
  const logs = courseLogs.slice().sort((a, b) => (a.isoDate < b.isoDate ? 1 : a.isoDate > b.isoDate ? -1 : 0));

  const attended = baseline.attended + markedPresent + markedOd;
  const absent = (baseline.conducted - baseline.attended) + markedAbsent;
  const conducted = attended + absent;
  const pct = conducted > 0 ? (attended / conducted) * 100 : null;

  const targetRatio = targetPct / 100;
  const sastraMinRatio = SASTRA_POLICY.minRequiredPct / 100;

  const semesterTotal = Math.max(conducted, scheduledSemHours - markedCancelled);
  const maxAllowedBunksTarget = Math.floor(semesterTotal * (1 - targetRatio));
  const maxAllowedBunks75 = Math.floor(semesterTotal * (1 - sastraMinRatio));

  const semesterBunksLeft = maxAllowedBunksTarget - absent;
  const semesterBunksLeft75 = maxAllowedBunks75 - absent;

  // Immediate safe bunks or recovery classes based on classes conducted so far
  let safeBunksNow = 0;
  let mustAttendNow = 0;
  if (conducted > 0) {
    if (pct >= targetPct) {
      safeBunksNow = Math.max(0, Math.floor(attended / targetRatio - conducted));
    } else {
      mustAttendNow = Math.max(1, Math.ceil((targetRatio * conducted - attended) / (1 - targetRatio)));
    }
  }

  const remainingScheduled = Math.max(0, semesterTotal - conducted);
  const minTotalAttended = Math.ceil(semesterTotal * targetRatio);
  const mustAttendRemaining = Math.max(0, minTotalAttended - attended);
  const maxPossiblePct =
    semesterTotal > 0 ? ((attended + remainingScheduled) / semesterTotal) * 100 : 100;

  const isLab = Boolean(course && course.type === 'lab');
  const unitHours = isLab ? 2 : 1;

  return {
    courseCode,
    isLab,
    unitHours,
    attended,
    od: markedOd,
    absent,
    cancelled: markedCancelled,
    conducted,
    pct,
    band: getSastraBand(pct),
    targetPct,
    semesterTotal,
    remainingScheduled,
    maxAllowedBunksTarget,
    semesterBunksLeft,
    semesterBunksLeft75,
    safeBunksNow,
    mustAttendNow,
    mustAttendRemaining,
    maxPossiblePct,
    baseline,
    logs
  };
}

/**
 * Computes full attendance metrics & SASTRA bunks-left breakdown for a single course.
 * Reuses the single-pass memoized overall attendance calculation when available.
 */
export function computeCourseAttendance(courseCode, schedule, calendar, attendanceState, labBatch = 'both') {
  const overall = computeOverallAttendance(schedule, calendar, attendanceState, labBatch);
  if (overall.perCourse[courseCode]) {
    return overall.perCourse[courseCode];
  }
  const semTotals = computeSemesterCourseTotals(schedule, calendar, labBatch);
  const baseline = (attendanceState.baselines && attendanceState.baselines[courseCode]) || {
    attended: 0,
    conducted: 0
  };
  return computeCourseStatsFromLogs(
    courseCode,
    schedule.courses[courseCode],
    semTotals[courseCode] || 0,
    baseline,
    attendanceState.targetPct || 75,
    []
  );
}

/**
 * Computes overall summary across all courses in a single pass over records,
 * WeakMap-memoized per attendanceState object & labBatch.
 */
export function computeOverallAttendance(schedule, calendar, attendanceState, labBatch = 'both') {
  let byBatch = overallAttendanceCache.get(attendanceState);
  if (byBatch && byBatch.has(labBatch)) {
    const cached = byBatch.get(labBatch);
    if (cached.schedule === schedule && cached.calendar === calendar) {
      return cached.result;
    }
  }

  const codes = Object.keys(schedule.courses).sort();
  const semTotals = computeSemesterCourseTotals(schedule, calendar, labBatch);
  const targetPct = attendanceState.targetPct || 75;
  const records = attendanceState.records || {};
  const baselines = attendanceState.baselines || {};

  // Single O(R) pass grouping valid records by courseCode
  const logsByCourse = new Map();
  let loggedCount = 0;
  for (const [key, rec] of Object.entries(records)) {
    loggedCount += 1;
    const parsed = parseRecordKey(key);
    if (!isAttendanceDateAllowed(parsed.isoDate)) continue;
    let list = logsByCourse.get(parsed.courseCode);
    if (!list) {
      list = [];
      logsByCourse.set(parsed.courseCode, list);
    }
    list.push({ key, ...parsed, ...rec });
  }

  const perCourse = {};
  let totalAttended = 0;
  let totalOd = 0;
  let totalAbsent = 0;
  let totalConducted = 0;
  let totalSemesterHours = 0;
  let totalBunksLeft = 0;
  let coursesAtRisk = 0;

  for (const code of codes) {
    const baseline = baselines[code] || { attended: 0, conducted: 0 };
    const stats = computeCourseStatsFromLogs(
      code,
      schedule.courses[code],
      semTotals[code] || 0,
      baseline,
      targetPct,
      logsByCourse.get(code) || []
    );
    perCourse[code] = stats;
    totalAttended += stats.attended;
    totalOd += stats.od;
    totalAbsent += stats.absent;
    totalConducted += stats.conducted;
    totalSemesterHours += stats.semesterTotal;
    totalBunksLeft += Math.max(0, stats.semesterBunksLeft);
    if (stats.pct !== null && stats.pct < stats.targetPct) {
      coursesAtRisk += 1;
    }
  }

  const overallPct = totalConducted > 0 ? (totalAttended / totalConducted) * 100 : null;

  const result = {
    perCourse,
    totalAttended,
    totalOd,
    totalAbsent,
    totalConducted,
    totalSemesterHours,
    totalBunksLeft,
    overallPct,
    band: getSastraBand(overallPct),
    coursesAtRisk,
    loggedCount,
    targetPct
  };

  if (!byBatch) {
    byBatch = new Map();
    overallAttendanceCache.set(attendanceState, byBatch);
  }
  byBatch.set(labBatch, { schedule, calendar, result });
  return result;
}

/**
 * Utility: shifts an ISO YYYY-MM-DD date string by deltaDays using UTC math.
 */
export function shiftIsoDate(isoDate, deltaDays) {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  const ny = dt.getUTCFullYear();
  const nm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const nd = String(dt.getUTCDate()).padStart(2, '0');
  return `${ny}-${nm}-${nd}`;
}

/**
 * Utility: returns the ISO date for a target weekday ('mon'..'fri') within the same Mon-Sun week as baseIso.
 */
export function getWeekdayIsoInWeek(baseIso, targetDayKey) {
  const targetIdx = WEEKDAYS.indexOf(targetDayKey);
  if (targetIdx === -1) return baseIso;
  const [y, m, d] = baseIso.split('-').map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0=Sun..6=Sat
  const mondayOffset = dow === 0 ? -6 : 1 - dow;
  return shiftIsoDate(baseIso, mondayOffset + targetIdx);
}

function diffIsoDays(fromIso, toIso) {
  const a = Date.parse(`${fromIso}T00:00:00Z`);
  const b = Date.parse(`${toIso}T00:00:00Z`);
  return Math.round((b - a) / 86400000);
}

/**
 * Returns countdown info for the next upcoming or ongoing CIA cycle in Even Sem 2027.
 */
export function getNextCiaCountdown(calendar, todayIso) {
  if (!calendar || !calendar.days) return null;
  let sorted = ciaWindowsCache.get(calendar);
  if (!sorted) {
    const groups = new Map();
    for (const [iso, entry] of Object.entries(calendar.days)) {
      if (entry.sem !== 'even' || entry.type !== 'cia') continue;
      const label = entry.label || 'CIA';
      if (!groups.has(label)) {
        groups.set(label, { label, startIso: iso, endIso: iso });
      } else {
        const g = groups.get(label);
        if (iso < g.startIso) g.startIso = iso;
        if (iso > g.endIso) g.endIso = iso;
      }
    }
    sorted = [...groups.values()].sort((a, b) => a.startIso.localeCompare(b.startIso));
    ciaWindowsCache.set(calendar, sorted);
  }
  for (const g of sorted) {
    if (todayIso >= g.startIso && todayIso <= g.endIso) {
      return { ...g, daysAway: 0, isOngoing: true };
    }
    if (todayIso < g.startIso) {
      return { ...g, daysAway: diffIsoDays(todayIso, g.startIso), isOngoing: false };
    }
  }
  return null;
}

const dayAttendanceMapCache = new WeakMap();
const unmarkedDaysResultCache = new WeakMap();

/**
 * Returns working days between SEMESTER_START_ISO (Jan 4, 2027) and todayIso (inclusive)
 * that have no recorded attendance entries yet. WeakMap-memoized per attendanceState.
 */
export function getUnmarkedWorkingDays(calendar, attendanceState, todayIso) {
  if (!calendar || !calendar.days || !isAttendanceDateAllowed(todayIso)) return [];

  if (attendanceState && typeof attendanceState === 'object') {
    const cachedByCal = unmarkedDaysResultCache.get(attendanceState);
    if (cachedByCal) {
      const byDate = cachedByCal.get(calendar);
      if (byDate && byDate.has(todayIso)) {
        return byDate.get(todayIso);
      }
    }
  }

  let workingDays = evenWorkingDaysCache.get(calendar);
  if (!workingDays) {
    workingDays = [];
    for (const [iso, entry] of Object.entries(calendar.days)) {
      if (entry.sem !== 'even' || typeof entry.wd !== 'number') continue;
      if (isAttendanceDateAllowed(iso)) workingDays.push(iso);
    }
    workingDays.sort();
    evenWorkingDaysCache.set(calendar, workingDays);
  }
  const markedDates = new Set();
  for (const key of Object.keys((attendanceState && attendanceState.records) || {})) {
    const iso = key.slice(0, 10);
    if (isAttendanceDateAllowed(iso)) markedDates.add(iso);
  }
  const unmarked = [];
  for (const iso of workingDays) {
    if (iso > todayIso) break;
    if (!markedDates.has(iso)) unmarked.push(iso);
  }

  if (attendanceState && typeof attendanceState === 'object') {
    let cachedByCal = unmarkedDaysResultCache.get(attendanceState);
    if (!cachedByCal) {
      cachedByCal = new WeakMap();
      unmarkedDaysResultCache.set(attendanceState, cachedByCal);
    }
    let byDate = cachedByCal.get(calendar);
    if (!byDate) {
      byDate = new Map();
      cachedByCal.set(calendar, byDate);
    }
    if (byDate.size >= 16) byDate.clear();
    byDate.set(todayIso, unmarked);
  }

  return unmarked;
}

/**
 * Builds an ISO-date -> status Map in a single pass over attendance records.
 * WeakMap-memoized by attendanceState; counts both 'present' and 'od' as attended.
 */
export function buildDayAttendanceMap(attendanceState) {
  if (attendanceState && typeof attendanceState === 'object') {
    const cached = dayAttendanceMapCache.get(attendanceState);
    if (cached) return cached;
  }

  const counts = new Map();
  const records = (attendanceState && attendanceState.records) || {};
  for (const [key, rec] of Object.entries(records)) {
    const iso = key.slice(0, 10);
    if (!isAttendanceDateAllowed(iso)) continue;
    let c = counts.get(iso);
    if (!c) {
      c = { present: 0, absent: 0, cancelled: 0 };
      counts.set(iso, c);
    }
    if (rec.status === 'present' || rec.status === 'od') c.present += 1;
    else if (rec.status === 'absent') c.absent += 1;
    else if (rec.status === 'cancelled') c.cancelled += 1;
  }
  const map = new Map();
  for (const [iso, c] of counts.entries()) {
    if (c.present > 0 && c.absent > 0) map.set(iso, 'mixed');
    else if (c.present > 0) map.set(iso, 'present');
    else if (c.absent > 0) map.set(iso, 'absent');
    else if (c.cancelled > 0) map.set(iso, 'cancelled');
  }

  if (attendanceState && typeof attendanceState === 'object') {
    dayAttendanceMapCache.set(attendanceState, map);
  }
  return map;
}

/**
 * Summarizes recorded attendance on a single ISO date for Calendar overlay dots.
 */
export function getDayAttendanceStatus(isoDate, attendanceState) {
  if (!isAttendanceDateAllowed(isoDate) || !attendanceState || !attendanceState.records) return null;
  return buildDayAttendanceMap(attendanceState).get(isoDate) || null;
}

/**
 * Pure "What-If" simulator for projecting attendance after skipping or attending extra hours.
 */
export function simulateCourseAttendance(stats, skipHours = 0, attendHours = 0) {
  const skip = Math.max(0, Math.round(skipHours));
  const attend = Math.max(0, Math.round(attendHours));
  const nextAttended = stats.attended + attend;
  const nextConducted = stats.conducted + skip + attend;
  const nextPct = nextConducted > 0 ? (nextAttended / nextConducted) * 100 : null;
  return {
    attended: nextAttended,
    conducted: nextConducted,
    pct: nextPct,
    band: getSastraBand(nextPct),
    meetsTarget: nextPct === null ? true : nextPct >= stats.targetPct
  };
}

/**
 * Returns projected attendance % if the user skips `skipHours` right now.
 */
export function previewSkipPct(stats, skipHours = 1) {
  if (!stats || stats.conducted <= 0) return null;
  const nextConducted = stats.conducted + Math.max(1, Math.round(skipHours));
  return (stats.attended / nextConducted) * 100;
}

/**
 * Computes official SASTRA Deemed University Continuous Internal Assessment (CIA)
 * out of 50 (B.Tech R&R Rule 8.7):
 * - Theory: Best 2 of 3 CIA tests (each /50 -> scaled to /20, max 40) + Internal/Assignment (/10) = /50
 * - Lab:    Pre-Lab (10) + Observation (30) + Viva (10) = Internal (/50)
 */
export function computeCourseInternal(marks = {}, isLab = false) {
  const m = marks && typeof marks === 'object' ? marks : {};
  const hasInternal = typeof m.internal === 'number' && Number.isFinite(m.internal);

  if (isLab) {
    const labTotal = hasInternal ? Math.max(0, Math.min(50, Math.round(m.internal * 10) / 10)) : null;
    return {
      isLab: true,
      hasAny: labTotal !== null,
      ciaScaled: null,
      internalPart: labTotal,
      totalOutOf50: labTotal,
      countedCias: [],
      droppedCia: null,
      enteredCiaCount: 0
    };
  }

  const ciaEntries = [
    { key: 'cia1', idx: 1, val: m.cia1 },
    { key: 'cia2', idx: 2, val: m.cia2 },
    { key: 'cia3', idx: 3, val: m.cia3 }
  ].filter((item) => typeof item.val === 'number' && Number.isFinite(item.val));

  const sorted = [...ciaEntries].sort((a, b) => b.val - a.val);
  const counted = sorted.slice(0, 2);
  const dropped = sorted.length === 3 ? sorted[2].key : null;

  // Each CIA test is out of 50 and carries 20 marks weightage (x 0.4); best 2 = max 40
  const ciaScaledRaw = counted.reduce((sum, item) => sum + Math.max(0, Math.min(50, item.val)) * 0.4, 0);
  const ciaScaled = ciaEntries.length > 0 ? Math.round(ciaScaledRaw * 10) / 10 : null;
  const internalPart = hasInternal ? Math.max(0, Math.min(10, Math.round(m.internal * 10) / 10)) : null;
  const hasAny = ciaScaled !== null || internalPart !== null;
  const totalOutOf50 = hasAny
    ? Math.min(50, Math.round(((ciaScaled || 0) + (internalPart || 0)) * 10) / 10)
    : null;

  return {
    isLab: false,
    hasAny,
    ciaScaled,
    internalPart,
    totalOutOf50,
    countedCias: counted.map((c) => c.key),
    droppedCia: dropped,
    enteredCiaCount: ciaEntries.length
  };
}

/**
 * Computes required End Semester Exam (ESE) marks for each SASTRA grade (S/A+/A/B/C/D)
 * given the student's CIA score out of 50 (official 50% CIA + 50% ESE weightage, pass >= 50).
 */
export function calculateEseTargets(ciaOutOf50) {
  if (ciaOutOf50 === null || ciaOutOf50 === undefined || !Number.isFinite(Number(ciaOutOf50))) {
    return [];
  }
  const cia = Math.max(0, Math.min(50, Number(ciaOutOf50)));
  return SASTRA_GRADES.map((g) => {
    const rawDiff = Math.max(0, g.minTotal - cia);
    const need100Raw = Math.ceil(rawDiff * 2);
    const need50Raw = Math.round((need100Raw / 2) * 10) / 10;
    const status = need100Raw <= 0 ? 'locked' : need100Raw > 100 ? 'unreachable' : 'reachable';
    return {
      ...g,
      need50: Math.min(50, need50Raw),
      need100: Math.min(100, need100Raw),
      rawNeed50: need50Raw,
      rawNeed100: need100Raw,
      status
    };
  });
}

/**
 * CIA 3 "What-If" Predictor (SASTRA Best 2 of 3 CIAs = 40 + Internal /10 = 50):
 * Given CIA 1 (/50), CIA 2 (/50), and Internal (/10), calculates the exact CIA 3 score (/50)
 * needed to hit internal milestones (e.g. 35, 40, 45 out of 50) and max possible internal.
 */
export function predictCia3Targets(cia1, cia2, internal = 0, milestones = [35, 40, 45]) {
  const n1 = typeof cia1 === 'number' && Number.isFinite(cia1) ? Math.max(0, Math.min(50, cia1)) : null;
  const n2 = typeof cia2 === 'number' && Number.isFinite(cia2) ? Math.max(0, Math.min(50, cia2)) : null;
  if (n1 === null || n2 === null) return null;

  const intPart =
    typeof internal === 'number' && Number.isFinite(internal) ? Math.max(0, Math.min(10, internal)) : 0;
  const high = Math.max(n1, n2);
  const low = Math.min(n1, n2);
  const currentTotal = Math.round(((high + low) * 0.4 + intPart) * 10) / 10;
  const maxPossible = Math.min(50, Math.round(((high + 50) * 0.4 + intPart) * 10) / 10);

  const targets = milestones.map((target) => {
    if (currentTotal >= target) {
      return { target, needCia3: 0, status: 'achieved' };
    }
    const needRaw = (target - intPart) / 0.4 - high;
    const needCia3 = Math.ceil(needRaw * 2) / 2;
    if (needCia3 > 50) {
      return { target, needCia3, status: 'unreachable' };
    }
    return { target, needCia3: Math.max(0, needCia3), status: 'reachable' };
  });

  return {
    high,
    low,
    intPart,
    currentTotal,
    maxPossible,
    beatThreshold: low,
    targets
  };
}

const GRADE_POINTS_MAP = Object.freeze({
  S: 10,
  'A+': 9,
  A: 8,
  B: 7,
  C: 6,
  D: 5,
  F: 2
});

/**
 * Official SASTRA SGPA & Cumulative CGPA Calculator (B.Tech R&R Rules 9.5, 9.6 & July 2026 Regs §7.1).
 */
export function calculateSgpaCgpa({ items = [], prevCgpa = null, prevCredits = null } = {}) {
  let semCredits = 0;
  let semWeighted = 0;

  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const credits = Number(item.credits);
    const pts = GRADE_POINTS_MAP[item.grade];
    if (!Number.isFinite(credits) || credits <= 0 || pts === undefined) continue;
    semCredits += credits;
    semWeighted += credits * pts;
  }

  const sgpa = semCredits > 0 ? Math.round((semWeighted / semCredits) * 100) / 100 : null;

  const pCgpa =
    prevCgpa !== null && prevCgpa !== '' && Number.isFinite(Number(prevCgpa))
      ? Math.max(0, Math.min(10, Number(prevCgpa)))
      : null;
  const pCredits =
    prevCredits !== null && prevCredits !== '' && Number.isFinite(Number(prevCredits))
      ? Math.max(0, Math.min(300, Number(prevCredits)))
      : null;

  let cgpa = sgpa;
  let totalCredits = semCredits;
  if (pCgpa !== null && pCredits !== null && pCredits > 0 && semCredits > 0) {
    totalCredits = pCredits + semCredits;
    cgpa = Math.round(((pCgpa * pCredits + semWeighted) / totalCredits) * 100) / 100;
  }

  const refGpa = cgpa !== null ? cgpa : sgpa;
  const classification =
    refGpa === null
      ? ''
      : refGpa >= 7.5
        ? 'First Class with Distinction'
        : refGpa >= 6.0
          ? 'First Class'
          : refGpa >= 5.0
            ? 'Pass'
            : 'Below Pass';

  return {
    sgpa,
    cgpa,
    semCredits,
    totalCredits,
    classification
  };
}

/**
 * Festival / Long-Weekend Bunk Planner:
 * Calculates impact on every course if the student skips all working days in [startIso, endIso].
 */
export function planDateRangeBunks(startIso, endIso, schedule, calendar, attendanceState, labBatch = 'both') {
  if (!calendar || !calendar.days || !startIso || !endIso || startIso > endIso) {
    return { workingDays: 0, courses: [] };
  }
  const extraSkip = {};
  let workingDays = 0;

  for (const [iso, entry] of Object.entries(calendar.days)) {
    if (entry.sem !== 'even' || typeof entry.wd !== 'number') continue;
    if (!isAttendanceDateAllowed(iso) || iso < startIso || iso > endIso) continue;
    workingDays += 1;
    let dayKey = entry.follows;
    if (!dayKey) {
      const dow = new Date(`${iso}T00:00:00Z`).getUTCDay();
      if (dow >= 1 && dow <= 5) dayKey = WEEKDAYS[dow - 1];
    }
    if (!dayKey) continue;
    const dayMap = schedule.weekly[dayKey] || {};
    for (const slot of schedule.slots) {
      const slotEntry = dayMap[String(slot.id)];
      if (!slotEntry || !Array.isArray(slotEntry.courses) || slotEntry.courses.length === 0) continue;
      if (slotEntry.splitLab) {
        const resolved = resolveSlotCourses(dayKey, slotEntry, labBatch);
        const weight = resolved.length > 1 ? 0.5 : 1;
        for (const code of resolved) {
          extraSkip[code] = (extraSkip[code] || 0) + weight;
        }
      } else {
        for (const code of slotEntry.courses) {
          extraSkip[code] = (extraSkip[code] || 0) + 1;
        }
      }
    }
  }

  const overall = computeOverallAttendance(schedule, calendar, attendanceState, labBatch);
  const courses = Object.keys(schedule.courses)
    .sort()
    .map((code) => {
      const stats = overall.perCourse[code];
      const skipHrs = Math.round(extraSkip[code] || 0);
      const projected = simulateCourseAttendance(stats, skipHrs, 0);
      return {
        code,
        title: schedule.courses[code].shortTitle,
        skipHrs,
        currentPct: stats.pct,
        projectedPct: projected.pct,
        band: projected.band,
        meetsTarget: projected.meetsTarget
      };
    });

  return { workingDays, courses };
}

/**
 * Formats a clean WhatsApp / share-sheet-ready attendance summary.
 */
export function buildShareSummaryText(schedule, calendar, attendanceState, labBatch = 'both', todayIso = '') {
  const overall = computeOverallAttendance(schedule, calendar, attendanceState, labBatch);
  const header = `SASTRA Section E Attendance${todayIso ? ` (${todayIso})` : ''}`;
  const overallLine =
    overall.overallPct === null
      ? `Overall: Not started (starts Jan 4, 2027)`
      : `Overall: ${overall.overallPct.toFixed(1)}% (${overall.totalAttended}/${overall.totalConducted} hr) · ${overall.band.shortLabel}`;
  const lines = [header, overallLine, ''];
  for (const code of Object.keys(schedule.courses).sort()) {
    const s = overall.perCourse[code];
    const pct = s.pct === null ? '—' : `${s.pct.toFixed(1)}%`;
    const bunkStr = s.pct !== null && s.pct < s.targetPct
      ? `Need ${s.mustAttendNow}h`
      : `${Math.max(0, s.semesterBunksLeft)}h left`;
    lines.push(`${code} (${schedule.courses[code].shortTitle}): ${pct} · ${bunkStr}`);
  }
  lines.push('', 'Tracked with Timetable PWA · https://nidhishv31-cpu.github.io/timetable-pwa/');
  return lines.join('\n');
}
