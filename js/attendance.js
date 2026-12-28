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
const VALID_STATUSES = new Set(['present', 'absent', 'cancelled']);
const VALID_TARGETS = [75, 80];

export function isAttendanceDateAllowed(isoDate) {
  return typeof isoDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(isoDate) && isoDate >= SEMESTER_START_ISO;
}

export const SASTRA_POLICY = Object.freeze({
  effectiveDate: 'Jan 28, 2026',
  minRequiredPct: 75,
  safeBufferPct: 80,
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
      min: 0,
      range: 'Below 60%',
      shortLabel: 'MOOC / Repeat',
      label: 'Approved MOOC next sem (fee + deposit) or repeat semester',
      tone: 'danger'
    }
  ]
});

const DEFAULT_DATA = Object.freeze({
  version: 1,
  targetPct: 75,
  records: {},
  baselines: {}
});

function sanitizeRecords(raw) {
  const clean = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return clean;
  for (const key of Object.keys(raw)) {
    if (!SAFE_KEY_RE.test(key)) continue;
    const isoDate = key.slice(0, 10);
    if (!isAttendanceDateAllowed(isoDate)) continue;
    const rec = raw[key];
    if (!rec || typeof rec !== 'object' || !VALID_STATUSES.has(rec.status)) continue;
    const hours =
      typeof rec.hours === 'number' && Number.isFinite(rec.hours) && rec.hours >= 1 && rec.hours <= 4
        ? Math.round(rec.hours)
        : 1;
    clean[key] = { status: rec.status, hours };
  }
  return clean;
}

function sanitizeBaselines(raw) {
  const clean = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return clean;
  for (const code of Object.keys(raw)) {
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
      clean[code] = { attended, conducted };
    }
  }
  return clean;
}

function sanitizePayload(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ...DEFAULT_DATA, records: {}, baselines: {} };
  }
  return {
    version: 1,
    targetPct: VALID_TARGETS.includes(Number(parsed.targetPct)) ? Number(parsed.targetPct) : 75,
    records: sanitizeRecords(parsed.records),
    baselines: sanitizeBaselines(parsed.baselines)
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
  } catch {
    // Gracefully ignore quota/private-mode errors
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
  const listeners = new Set();

  // Request persistent storage silently so iOS/browser protects attendance logs
  if (typeof navigator !== 'undefined' && navigator.storage && navigator.storage.persist) {
    navigator.storage.persist().catch(() => {});
  }

  function notify() {
    listeners.forEach((fn) => fn(state));
  }

  function commit(nextState) {
    state = nextState;
    writeAttendance(state);
    notify();
  }

  return {
    getState() {
      return state;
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
     */
    toggleMark(isoDate, courseCode, slotIds, status, hours = 1) {
      if (!isAttendanceDateAllowed(isoDate) || !VALID_STATUSES.has(status)) return;
      const key = makeRecordKey(isoDate, courseCode, slotIds);
      if (!SAFE_KEY_RE.test(key)) return;
      const nextRecords = { ...state.records };
      if (nextRecords[key] && nextRecords[key].status === status) {
        delete nextRecords[key];
      } else {
        nextRecords[key] = { status, hours: Math.max(1, Math.min(4, Math.round(hours))) };
      }
      commit({ ...state, records: nextRecords });
    },

    /**
     * Marks multiple sessions at once (only on or after Jan 4, 2027).
     */
    markMany(entries) {
      if (!Array.isArray(entries) || entries.length === 0) return;
      const nextRecords = { ...state.records };
      let changed = false;
      for (const item of entries) {
        if (!isAttendanceDateAllowed(item.isoDate)) continue;
        const key = makeRecordKey(item.isoDate, item.courseCode, item.slotIds);
        if (!SAFE_KEY_RE.test(key) || !VALID_STATUSES.has(item.status)) continue;
        const hrs = Math.max(1, Math.min(4, Math.round(item.hours || 1)));
        if (!nextRecords[key] || nextRecords[key].status !== item.status || nextRecords[key].hours !== hrs) {
          nextRecords[key] = { status: item.status, hours: hrs };
          changed = true;
        }
      }
      if (changed) {
        commit({ ...state, records: nextRecords });
      }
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
        nextBaselines[courseCode] = { attended: safeAttended, conducted: safeConducted };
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

    importJson(rawText) {
      const parsed = JSON.parse(rawText);
      const clean = sanitizePayload(parsed);
      commit(clean);
      return clean;
    },

    resetAll() {
      commit({ ...DEFAULT_DATA, targetPct: state.targetPct, records: {}, baselines: {} });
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

/**
 * Computes exact scheduled semester hours per course from calendar.json (Even Sem 2027),
 * accounting for all 75 regular instructional days including Working Saturdays and their day orders.
 */
export function computeSemesterCourseTotals(schedule, calendar, labBatch = 'both') {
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
  return totals;
}

/**
 * Computes full attendance metrics & SASTRA bunks-left breakdown for a single course.
 */
export function computeCourseAttendance(courseCode, schedule, calendar, attendanceState, labBatch = 'both') {
  const course = schedule.courses[courseCode];
  const semTotals = computeSemesterCourseTotals(schedule, calendar, labBatch);
  const scheduledSemHours = semTotals[courseCode] || 0;
  const baseline = (attendanceState.baselines && attendanceState.baselines[courseCode]) || {
    attended: 0,
    conducted: 0
  };

  let markedPresent = 0;
  let markedAbsent = 0;
  let markedCancelled = 0;
  const logs = [];

  for (const [key, rec] of Object.entries(attendanceState.records || {})) {
    const parsed = parseRecordKey(key);
    if (!isAttendanceDateAllowed(parsed.isoDate)) continue;
    if (parsed.courseCode !== courseCode) continue;
    logs.push({ key, ...parsed, ...rec });
    if (rec.status === 'present') markedPresent += rec.hours;
    else if (rec.status === 'absent') markedAbsent += rec.hours;
    else if (rec.status === 'cancelled') markedCancelled += rec.hours;
  }
  logs.sort((a, b) => (a.isoDate < b.isoDate ? 1 : a.isoDate > b.isoDate ? -1 : 0));

  const attended = baseline.attended + markedPresent;
  const absent = (baseline.conducted - baseline.attended) + markedAbsent;
  const conducted = attended + absent;
  const pct = conducted > 0 ? (attended / conducted) * 100 : null;

  const targetPct = attendanceState.targetPct || 75;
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
 * Computes overall summary across all courses.
 */
export function computeOverallAttendance(schedule, calendar, attendanceState, labBatch = 'both') {
  const codes = Object.keys(schedule.courses).sort();
  const perCourse = {};
  let totalAttended = 0;
  let totalAbsent = 0;
  let totalConducted = 0;
  let totalSemesterHours = 0;
  let totalBunksLeft = 0;
  let coursesAtRisk = 0;

  for (const code of codes) {
    const stats = computeCourseAttendance(code, schedule, calendar, attendanceState, labBatch);
    perCourse[code] = stats;
    totalAttended += stats.attended;
    totalAbsent += stats.absent;
    totalConducted += stats.conducted;
    totalSemesterHours += stats.semesterTotal;
    totalBunksLeft += Math.max(0, stats.semesterBunksLeft);
    if (stats.pct !== null && stats.pct < stats.targetPct) {
      coursesAtRisk += 1;
    }
  }

  const overallPct = totalConducted > 0 ? (totalAttended / totalConducted) * 100 : null;
  const loggedCount = Object.keys(attendanceState.records || {}).length;

  return {
    perCourse,
    totalAttended,
    totalAbsent,
    totalConducted,
    totalSemesterHours,
    totalBunksLeft,
    overallPct,
    band: getSastraBand(overallPct),
    coursesAtRisk,
    loggedCount,
    targetPct: attendanceState.targetPct || 75
  };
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
