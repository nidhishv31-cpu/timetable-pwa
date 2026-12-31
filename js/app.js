/* ==========================================================================
   Timetable PWA — Main Application Controller & Renderer (Hardened & Fast)
   - Zero data-cell JSON payloads (uses direct in-memory lookup)
   - Strict HTML & CSS-token escaping + schedule schema validation
   - Decoupled tab-bar rendering (zero redundant <nav> rebuilds)
   - Minute-aligned live timer & rAF-throttled preview slider
   ========================================================================== */

import { createStore } from './store.js';
import { createCloudSync } from './firebase-sync.js';
import {
  DEFAULT_PUSH_WORKER_URL,
  getExistingSubscription,
  getPushCapabilities,
  normalizeWorkerUrl,
  sendTestPush,
  subscribeDevicePush,
  syncPushPreferences,
  unsubscribeDevicePush
} from './push-client.js';
import {
  SASTRA_GRADES,
  SASTRA_POLICY,
  SEMESTER_START_ISO,
  buildDayAttendanceMap,
  buildShareSummaryText,
  calculateEseTargets,
  computeCourseAttendance,
  computeCourseInternal,
  computeOverallAttendance,
  createAttendanceStore,
  getNextCiaCountdown,
  getUnmarkedWorkingDays,
  getWeekdayIsoInWeek,
  isAttendanceDateAllowed,
  planDateRangeBunks,
  previewSkipPct,
  shiftIsoDate,
  simulateCourseAttendance
} from './attendance.js';
import {
  WEEKDAYS,
  buildDayTimeline,
  buildMonthGrid,
  buildSemesterHighlights,
  computeAtmosphere,
  computeLiveStatus,
  computeWeeklyHours,
  formatBlockLength,
  formatDurationCompact,
  formatIsoDateFull,
  formatIsoDateRange,
  formatIsoDateShort,
  formatMinutesTo12H,
  formatTime12H,
  formatTimeParts12H,
  formatTimeRange12H,
  getCalendarDay,
  getClockNow,
  getDayLabel,
  getDefaultMonthForSemester,
  getMonthLabel,
  getMonthShortLabel,
  getNextCalendarMilestone,
  getSemesterStats,
  parseTimeToMinutes,
  resolveSlotCourses,
  validateCalendar,
  validateSchedule
} from './time-engine.js';
import { icon } from './icons.js';

const store = createStore();
const attendanceStore = createAttendanceStore();
let lastKnownAuthUid = null;
let pendingAuthAction = null; // 'sign-in' | 'sign-out' | null
let lastFocusedBeforeSheet = null;

function getAuthDisplay(status) {
  const s = status || { state: 'signed-out', user: null, message: 'Not signed in · Saved on device' };
  const user = s.user || null;
  const isSignedIn = Boolean(user);
  const isLoading = !isSignedIn && s.state === 'loading';
  const accountLabel = user ? user.email || user.displayName || 'Google Account' : '';

  let pillLabel = 'Not signed in';
  let pillTone = 'signed-out';
  let pillAriaLabel = 'Not signed in. Tap to open settings and sign in';

  if (isSignedIn) {
    pillLabel = 'Signed in';
    pillTone = s.state === 'error' ? 'warn' : 'signed-in';
    pillAriaLabel = `Signed in as ${accountLabel}. Open settings`;
  } else if (isLoading) {
    const isConnecting = typeof s.message === 'string' && s.message.toLowerCase().includes('connecting');
    pillLabel = isConnecting ? 'Connecting…' : 'Signing in…';
    pillTone = 'loading';
    pillAriaLabel = `${pillLabel} Open settings`;
  }

  let badgeLabel = 'Not signed in';
  let badgeColor = 'var(--text-tertiary)';

  if (isSignedIn) {
    if (s.state === 'synced') {
      badgeLabel = 'Signed in · Synced';
      badgeColor = 'var(--status-live)';
    } else if (s.state === 'syncing') {
      badgeLabel = 'Signed in · Syncing…';
      badgeColor = 'var(--accent)';
    } else if (s.state === 'offline') {
      badgeLabel = 'Signed in · Offline';
      badgeColor = 'var(--text-tertiary)';
    } else if (s.state === 'error') {
      badgeLabel = 'Signed in · Sync error';
      badgeColor = 'var(--cal-cia)';
    } else {
      badgeLabel = 'Signed in';
      badgeColor = 'var(--status-live)';
    }
  } else if (isLoading) {
    badgeLabel = pillLabel;
    badgeColor = 'var(--accent)';
  } else if (s.state === 'error') {
    badgeLabel = 'Not signed in · Error';
    badgeColor = 'var(--cal-cia)';
  }

  return {
    isSignedIn,
    isLoading,
    accountLabel,
    pillLabel,
    pillTone,
    pillAriaLabel,
    badgeLabel,
    badgeColor,
    message: s.message || (isSignedIn ? 'Signed in' : 'Not signed in · Saved on device')
  };
}

function updateHeaderAuthPill(status) {
  const pill = document.getElementById('header-auth-pill');
  if (!pill) return;
  const ui = getAuthDisplay(status);
  pill.className = `auth-pill auth-pill--${ui.pillTone}`;
  pill.setAttribute('aria-label', ui.pillAriaLabel);
  const textEl = pill.querySelector('.auth-pill-text');
  if (textEl) textEl.textContent = ui.pillLabel;
}

const cloudSync = createCloudSync({
  attendanceStore,
  prefsStore: store,
  onStatusChange: (status) => {
    const ui = getAuthDisplay(status);
    updateHeaderAuthPill(status);

    const nextUid = status && status.user ? status.user.uid : null;
    if (nextUid && nextUid !== lastKnownAuthUid) {
      if (pendingAuthAction === 'sign-in') {
        showToast(`Signed in as ${ui.accountLabel}`);
      }
      pendingAuthAction = null;
    } else if (!nextUid && lastKnownAuthUid) {
      if (pendingAuthAction === 'sign-out') {
        showToast('Signed out');
      }
      pendingAuthAction = null;
    } else if (!nextUid && status && status.state === 'error' && pendingAuthAction === 'sign-in') {
      showToast(status.message || 'Could not sign in');
      pendingAuthAction = null;
    } else if (!nextUid && status && status.state === 'signed-out' && pendingAuthAction === 'sign-in') {
      pendingAuthAction = null;
    }
    lastKnownAuthUid = nextUid;

    if (!appState.sheet || appState.sheet.type !== 'settings') return;
    const badgeEl = document.getElementById('cloud-sync-badge');
    const msgEl = document.getElementById('cloud-sync-msg');
    const currentHasUser = Boolean(sheetDialogEl.querySelector('[data-action="cloud-sign-out"]'));
    const signInBtn = sheetDialogEl.querySelector('[data-action="cloud-sign-in"]');
    const currentIsLoading = Boolean(signInBtn && signInBtn.disabled);
    // Rebuild the Settings sheet when auth presence or loading button state flips
    if (
      currentHasUser !== ui.isSignedIn ||
      currentIsLoading !== ui.isLoading ||
      !badgeEl ||
      !msgEl
    ) {
      renderSheet();
      return;
    }
    badgeEl.textContent = ui.badgeLabel;
    badgeEl.style.color = ui.badgeColor;
    msgEl.textContent = ui.message;
  }
});
const mediaDark = window.matchMedia('(prefers-color-scheme: dark)');
const SAFE_CODE_RE = /^[A-Z0-9]{2,16}$/;
const SAFE_ISO_RE = /^\d{4}-\d{2}-\d{2}$/;
const VALID_TABS = new Set(['today', 'week', 'calendar', 'courses', 'marks', 'friends']);

const appState = {
  schedule: null,
  calendar: null,
  friends: [],                // Friends' timetables loaded from friends.json
  activeTab: 'today',         // 'today' | 'week' | 'calendar' | 'courses' | 'friends'
  selectedDay: null,          // 'mon'..'fri'
  selectedDate: null,         // 'YYYY-MM-DD' for attendance logging on Today tab
  selectedFriendId: null,     // Active friend ID (e.g. 'sanjana')
  friendDay: null,            // 'mon'..'fri' (auto-synced to today on first open)
  friendViewMode: 'day',      // 'day' | 'week'
  calendarMonth: null,        // 'YYYY-MM'
  calendarFilter: 'all',      // 'all' | 'cia' | 'holiday' | 'event' | 'sat'
  sheet: null,                // null | settings | venue | detail | cal-day | policy | course-att | bunk-planner
  simSkip: 0,                 // What-If simulator skipped hrs
  simAttend: 0,               // What-If simulator extra attended hrs
  lastBulkUndo: null,         // Previous records snapshot for 1-step bulk Undo
  lastSingleUndo: null,       // { key, prev } for 1-tap Undo on single-class marks
  plannerStart: '2027-02-18', // Default planner start (Even Sem)
  plannerEnd: '2027-02-19',   // Default planner end
  waitingSw: null,            // Waiting service worker for 1-tap refresh toast
  toastTimerId: null,
  resetConfirm: false,
  backupMessage: '',
  pushBusy: false,
  pushSubscribed: false,
  pushMessage: '',
  swStatus: 'Checking offline cache…',
  lastRenderedTab: null,
  lastLiveMinuteKey: null,
  lastGradStart: null,
  lastGradEnd: null,
  courseDaysMap: new Map(),   // Precomputed on schedule load
  weekCellLookup: new Map(),  // Keyed by `${dayKey}:${slotId}` (no DOM JSON payloads)
  liveTimerId: null,
  sliderRafId: null,
  pendingSliderMinutes: null
};

let marksViewMod = null;
let marksViewPromise = null;
let storageWarned = false;

function loadMarksViewModule() {
  if (marksViewMod) return Promise.resolve(marksViewMod);
  if (!marksViewPromise) {
    marksViewPromise = import('./marks-view.js').then((mod) => {
      marksViewMod = mod;
      return mod;
    });
  }
  return marksViewPromise;
}

function syncWorkerPrefsIfSubscribed() {
  const latest = store.getState();
  const workerUrl = latest.pushWorkerUrl || DEFAULT_PUSH_WORKER_URL;
  if (!appState.pushSubscribed || !latest.pushPrefs?.enabled || !workerUrl || !cloudSync.getStatus().user) {
    return;
  }
  cloudSync
    .getIdToken()
    .then((idToken) =>
      idToken
        ? syncPushPreferences({
            workerUrl,
            idToken,
            prefs: {
              ...latest.pushPrefs,
              labBatch: latest.labBatch,
              customVenues: latest.customVenues
            }
          })
        : null
    )
    .catch(() => {});
}

function warnStorageFailureOnce() {
  if (storageWarned) return;
  storageWarned = true;
  showToast('Storage blocked · Changes may not persist after closing', { sticky: true });
}

store.onStorageError(warnStorageFailureOnce);
attendanceStore.onStorageError(warnStorageFailureOnce);

// DOM references
const headerEl = document.getElementById('atmo-header');
const viewEl = document.getElementById('view-container');
const tabBarEl = document.getElementById('tab-bar');
const sheetBackdropEl = document.getElementById('sheet-backdrop');
const sheetDialogEl = document.getElementById('sheet-dialog');
const metaThemeEl = document.getElementById('meta-theme-color');

/* ==========================================================================
   Security & Rendering Helpers
   ========================================================================== */

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function withViewTransition(updateFn) {
  const prefersReduced =
    window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (prefersReduced || typeof document.startViewTransition !== 'function') {
    updateFn();
    return;
  }
  try {
    document.startViewTransition(() => updateFn());
  } catch {
    updateFn();
  }
}

function getResolvedTheme() {
  const pref = store.getState().theme;
  if (pref === 'warm') return 'warm';
  if (pref === 'glass') return 'glass';
  if (pref === 'dark') return 'dark';
  if (pref === 'light') return 'light';
  return mediaDark.matches ? 'dark' : 'light';
}

function getCourseRailVar(code) {
  if (typeof code !== 'string' || !SAFE_CODE_RE.test(code)) {
    return 'var(--accent)';
  }
  return `var(--course-${code}, var(--accent))`;
}

function getVenueDisplay(course) {
  const custom = store.getState().customVenues[course.code];
  if (custom) {
    return { text: custom, isCustom: true, isRotation: course.isRotation };
  }
  return { text: course.venue, isCustom: false, isRotation: course.isRotation };
}

function precomputeCourseDays(schedule) {
  const map = new Map();
  for (const code of Object.keys(schedule.courses)) {
    const days = [];
    for (const day of schedule.days) {
      const daySchedule = schedule.weekly[day.key] || {};
      const hasCourse = Object.values(daySchedule).some(
        (entry) => entry && Array.isArray(entry.courses) && entry.courses.includes(code)
      );
      if (hasCourse) days.push(day.short);
    }
    map.set(code, days);
  }
  return map;
}

/* ==========================================================================
   Theme & Atmospheric Gradient Synchronization
   ========================================================================== */

function applyThemeAndAtmosphere(clock) {
  const resolved = getResolvedTheme();
  const glassTint = store.getState().glassTint || 'slate';
  const warmTint = store.getState().warmTint || 'washi';
  if (document.documentElement.getAttribute('data-theme') !== resolved) {
    document.documentElement.setAttribute('data-theme', resolved);
  }
  if (document.documentElement.getAttribute('data-glass-tint') !== glassTint) {
    document.documentElement.setAttribute('data-glass-tint', glassTint);
  }
  if (document.documentElement.getAttribute('data-warm-tint') !== warmTint) {
    document.documentElement.setAttribute('data-warm-tint', warmTint);
  }

  const atmo = computeAtmosphere(clock.minutes, resolved);
  const root = document.documentElement.style;
  if (appState.lastGradStart !== atmo.startColor) {
    root.setProperty('--hero-grad-start', atmo.startColor);
    appState.lastGradStart = atmo.startColor;
  }
  if (appState.lastGradEnd !== atmo.endColor) {
    root.setProperty('--hero-grad-end', atmo.endColor);
    appState.lastGradEnd = atmo.endColor;
  }

  const metaColor =
    resolved === 'warm'
      ? warmTint === 'brass'
        ? '#1E1A15'
        : warmTint === 'botanical'
          ? '#E4ECE0'
          : atmo.startColor
      : resolved === 'glass'
        ? glassTint === 'indigo'
          ? '#30365E'
          : glassTint === 'mist'
            ? '#444B54'
            : '#3E5062'
        : atmo.startColor;
  if (metaThemeEl && metaThemeEl.getAttribute('content') !== metaColor) {
    metaThemeEl.setAttribute('content', metaColor);
  }

  return { resolved, atmo };
}

/* ==========================================================================
   Header & Live Status Renderer
   ========================================================================== */

function renderVenuePillHtml(course) {
  const v = getVenueDisplay(course);
  const cls = [
    'venue-pill',
    v.isCustom ? 'venue-pill--custom' : v.isRotation ? 'venue-pill--editable' : ''
  ]
    .filter(Boolean)
    .join(' ');
  const leadingIcon = v.isCustom || v.isRotation ? icon('edit', 12) : icon('pin', 12);

  return `
    <button
      type="button"
      class="${cls}"
      data-action="edit-venue"
      data-course="${escapeHtml(course.code)}"
      aria-label="Edit venue for ${escapeHtml(course.code)}: ${escapeHtml(v.text)}"
    >
      ${leadingIcon}
      <span class="venue-pill-text">${escapeHtml(v.text)}</span>
    </button>
  `;
}

function renderTodayCalendarStrip(clock, status) {
  if (!appState.calendar) return '';
  const chips = [];
  const calDay = status.calendarDay;

  if (calDay && typeof calDay.wd === 'number') {
    const sem = appState.calendar.semesters[calDay.sem];
    const total = sem ? sem.totalWorkingDays : 84;
    chips.push(
      `<span class="status-cal-chip mono">Working Day ${calDay.wd} / ${total}</span>`
    );
  }

  if (calDay && calDay.follows) {
    chips.push(
      `<span class="status-cal-chip status-cal-chip--sat">Follows ${escapeHtml(
        getDayLabel(calDay.follows)
      )}</span>`
    );
  }

  if (calDay && calDay.event) {
    const cls = calDay.eventType === 'holiday' ? 'status-cal-chip--holiday' : 'status-cal-chip--event';
    chips.push(`<span class="status-cal-chip ${cls}">${escapeHtml(calDay.event)}</span>`);
  }

  if (chips.length === 0) {
    const next = getNextCalendarMilestone(appState.calendar, clock.isoDate);
    if (next) {
      const cls =
        next.category === 'cia'
          ? 'status-cal-chip--cia'
          : next.category === 'holiday'
            ? 'status-cal-chip--holiday'
            : next.category === 'fest'
              ? 'status-cal-chip--fest'
              : next.category === 'exam'
                ? 'status-cal-chip--exam'
                : '';
      chips.push(
        `<span class="status-cal-chip ${cls}">Up next: ${escapeHtml(next.label)} · ${escapeHtml(
          formatIsoDateShort(next.iso)
        )}</span>`
      );
    }
  }

  if (appState.calendar) {
    const cia = getNextCiaCountdown(appState.calendar, clock.isoDate);
    if (cia) {
      const ciaText = cia.isOngoing
        ? `${cia.label} ongoing`
        : `${cia.label} in ${cia.daysAway}d`;
      chips.push(`<span class="status-cal-chip status-cal-chip--cia mono">${escapeHtml(ciaText)}</span>`);
    }
  }

  if (chips.length === 0) return '';
  return `<div class="status-cal-strip">${chips.join('')}</div>`;
}

function renderLiveStatusCard(schedule, clock, atmo) {
  const prefs = store.getState();
  const calDay = getCalendarDay(appState.calendar, clock.isoDate);
  const status = computeLiveStatus(schedule, clock, prefs.labBatch, calDay);

  let bodyHtml = '';

  if (status.mode === 'calendar-off') {
    const isFest = status.calendarKind === 'fest';
    const nextTimeline = buildDayTimeline(schedule, status.nextDayKey, prefs.labBatch);
    const firstNextStart = formatTime12H(nextTimeline.classes[0] ? nextTimeline.classes[0].start : '08:45');
    const desc = isFest
      ? `Campus fest day (${status.calendarLabel}). Regular classes resume ${status.nextDayLabel} at ${firstNextStart}.`
      : `University holiday (${status.calendarLabel}). Next classes start ${status.nextDayLabel} at ${firstNextStart}.`;

    bodyHtml = `
      <div class="status-top">
        <span class="status-state">${isFest ? 'Campus Fest' : 'Holiday'}</span>
        <span class="status-code mono">${escapeHtml(atmo.periodLabel)}</span>
      </div>
      <h2 class="status-course-title">${escapeHtml(status.calendarLabel)}</h2>
      <p class="status-done-desc">${escapeHtml(desc)}</p>
      <button type="button" class="status-jump-btn" data-action="switch-tab" data-tab="calendar">
        <span>Open Academic Calendar</span>
        ${icon('arrowRight', 15)}
      </button>
    `;
  } else if (status.mode === 'calendar-exam') {
    const isCia = status.calendarKind === 'cia';
    const desc = isCia
      ? 'Continuous Internal Assessment scheduled today for B.Tech II–IV Year. Regular lectures are suspended.'
      : 'University examination milestone scheduled today. Check the Academic Calendar for upcoming dates.';

    bodyHtml = `
      <div class="status-top">
        <span class="status-state status-state--upcoming">${isCia ? 'Assessment Day' : 'Examination'}</span>
        <span class="status-code mono">${escapeHtml(atmo.periodLabel)}</span>
      </div>
      <h2 class="status-course-title">${escapeHtml(status.calendarLabel)}</h2>
      <p class="status-done-desc">${escapeHtml(desc)}</p>
      <button type="button" class="status-jump-btn" data-action="switch-tab" data-tab="calendar">
        <span>View Calendar</span>
        ${icon('arrowRight', 15)}
      </button>
    `;
  } else if (status.mode === 'active') {
    const block = status.currentBlock;
    const primaryCode = block.courses[0];
    const primaryCourse = schedule.courses[primaryCode];
    const title = block.isSplitLab ? 'Split Lab Session' : primaryCourse.title;
    const codesLabel = block.courses.join(' / ');
    const facultyText = block.isSplitLab
      ? block.courses.map((c) => schedule.courses[c].shortTitle).join(' & ')
      : primaryCourse.faculty;

    bodyHtml = `
      <div class="status-top">
        <span class="status-state status-state--live mono">Now · Ends in ${escapeHtml(
          formatDurationCompact(status.remainingMin)
        )}</span>
        <span class="status-code mono">${escapeHtml(codesLabel)}</span>
      </div>
      <h2 class="status-course-title">${escapeHtml(title)}</h2>
      <div class="status-meta">
        <span class="status-meta-item mono">${icon('clock', 14)} ${escapeHtml(
      formatTimeRange12H(block.start, block.end)
    )}</span>
        <span class="status-meta-item">${icon('user', 14)} ${escapeHtml(facultyText)}</span>
        ${renderVenuePillHtml(primaryCourse)}
      </div>
      <div class="status-class-bar" role="progressbar" aria-label="Current class progress" aria-valuenow="${Math.round(
        status.progressPct
      )}" aria-valuemin="0" aria-valuemax="100">
        <div class="status-class-fill" style="width:${status.progressPct.toFixed(1)}%"></div>
      </div>
    `;
  } else if (status.mode === 'upcoming') {
    const block = status.nextBlock;
    const primaryCode = block.courses[0];
    const primaryCourse = schedule.courses[primaryCode];
    const title = block.isSplitLab ? 'Split Lab Session' : primaryCourse.title;
    const codesLabel = block.courses.join(' / ');
    const facultyText = block.isSplitLab
      ? block.courses.map((c) => schedule.courses[c].shortTitle).join(' & ')
      : primaryCourse.faculty;

    const shortRoom = getVenueDisplay(primaryCourse).text.split(',')[0];
    bodyHtml = `
      <div class="status-top">
        <span class="status-state status-state--upcoming mono">Next · ${escapeHtml(
          formatDurationCompact(status.startsInMin)
        )} · ${escapeHtml(shortRoom)}</span>
        <span class="status-code mono">${escapeHtml(codesLabel)}</span>
      </div>
      <h2 class="status-course-title">${escapeHtml(title)}</h2>
      <div class="status-meta">
        <span class="status-meta-item mono">${icon('clock', 14)} ${escapeHtml(
      formatTimeRange12H(block.start, block.end)
    )}</span>
        <span class="status-meta-item">${icon('user', 14)} ${escapeHtml(facultyText)}</span>
        ${renderVenuePillHtml(primaryCourse)}
      </div>
    `;
  } else {
    const isWeekend = status.mode === 'weekend';
    const nextTimeline = buildDayTimeline(schedule, status.nextDayKey, prefs.labBatch);
    const firstNextStart = formatTime12H(nextTimeline.classes[0] ? nextTimeline.classes[0].start : '08:45');
    const desc = isWeekend
      ? `No scheduled classes on ${clock.dayLabel}. Next week starts ${status.nextDayLabel} at ${firstNextStart}.`
      : `All ${status.totalCount} classes finished for ${clock.dayLabel}. Next up ${status.nextDayLabel} at ${firstNextStart}.`;

    bodyHtml = `
      <div class="status-top">
        <span class="status-state">${isWeekend ? 'Weekend' : 'Schedule complete'}</span>
        <span class="status-code mono">${escapeHtml(atmo.periodLabel)}</span>
      </div>
      <h2 class="status-course-title">${isWeekend ? 'No classes today' : 'Done for today'}</h2>
      <p class="status-done-desc">${escapeHtml(desc)}</p>
      <button type="button" class="status-jump-btn" data-action="jump-day" data-day="${escapeHtml(
        status.nextDayKey
      )}">
        <span>View ${escapeHtml(status.nextDayLabel)}</span>
        ${icon('arrowRight', 15)}
      </button>
    `;
  }

  return `
    <section class="status-card" aria-label="Current schedule status">
      ${bodyHtml}
      ${renderTodayCalendarStrip(clock, status)}
      <div class="day-track-wrap">
        <div class="day-track-meta">
          <span class="mono">${escapeHtml(formatTime12H(schedule.meta.academicDay.start))}</span>
          <span>${escapeHtml(atmo.periodLabel)} · ${Math.round(status.dayProgressPct)}% of day</span>
          <span class="mono">${escapeHtml(formatTime12H(schedule.meta.academicDay.end))}</span>
        </div>
        <div class="day-track" aria-hidden="true">
          <div class="day-track-fill" style="width:${status.dayProgressPct.toFixed(1)}%"></div>
        </div>
      </div>
    </section>
  `;
}

function renderHeader(schedule, clock, atmo) {
  const titles = {
    today: 'Today',
    week: 'Week',
    calendar: 'Calendar',
    courses: 'Courses',
    marks: 'Marks',
    friends: "Friends' Timetable"
  };

  headerEl.classList.toggle('atmo-header--today', appState.activeTab === 'today');

  const previewBadge = clock.isPreview
    ? `<button type="button" class="preview-pill mono" data-action="open-settings" aria-label="Previewing ${escapeHtml(
        clock.timeLabel
      )}, tap to adjust">
        ${icon('clock', 13)}
        <span>Preview ${escapeHtml(clock.timeLabel)}</span>
      </button>`
    : '';

  const shortDay = clock.dayLabel.slice(0, 3);
  let subtitleText = `${escapeHtml(shortDay)}, ${escapeHtml(clock.dateLabel)} · <span class="mono">${escapeHtml(
    clock.timeLabel
  )} IST</span>`;
  if (appState.activeTab === 'courses' || appState.activeTab === 'marks') {
    subtitleText = '';
  } else if (appState.activeTab === 'calendar' && appState.calendar) {
    const semLabel = appState.calendar.semesters.even?.label || 'Even Sem 2027';
    subtitleText = escapeHtml(semLabel);
  } else if (appState.activeTab === 'friends') {
    const activeFriend = appState.friends.find((f) => f.id === appState.selectedFriendId) || appState.friends[0];
    if (activeFriend) {
      subtitleText = `${escapeHtml(activeFriend.name)} · Section ${escapeHtml(activeFriend.section)} · ${escapeHtml(
        shortDay
      )}, ${escapeHtml(clock.dateLabel)}`;
    }
  }

  const resolvedTheme = getResolvedTheme();
  const warmTint = store.getState().warmTint || 'washi';
  const warmQuickBar =
    resolvedTheme === 'warm'
      ? `<div class="warm-quick-bar" role="group" aria-label="Warm theme variant">
          <button type="button" class="warm-dot-btn warm-dot-btn--washi" data-action="set-warm-tint" data-value="washi" aria-pressed="${
            warmTint === 'washi'
          }" aria-label="Washi variant" title="Washi"></button>
          <button type="button" class="warm-dot-btn warm-dot-btn--botanical" data-action="set-warm-tint" data-value="botanical" aria-pressed="${
            warmTint === 'botanical'
          }" aria-label="Botanical variant" title="Botanical"></button>
          <button type="button" class="warm-dot-btn warm-dot-btn--brass" data-action="set-warm-tint" data-value="brass" aria-pressed="${
            warmTint === 'brass'
          }" aria-label="Brass variant" title="Brass"></button>
        </div>`
      : '';

  const authUi = getAuthDisplay(cloudSync.getStatus());
  const authPill = `
    <button
      type="button"
      id="header-auth-pill"
      class="auth-pill auth-pill--${authUi.pillTone}"
      data-action="open-settings"
      aria-label="${escapeHtml(authUi.pillAriaLabel)}"
    >
      <span class="auth-pill-dot" aria-hidden="true"></span>
      <span class="auth-pill-text">${escapeHtml(authUi.pillLabel)}</span>
    </button>
  `;

  headerEl.innerHTML = `
    <div class="header-bar">
      <div class="header-title-group">
        <h1 class="header-title">${titles[appState.activeTab]}</h1>
        ${subtitleText ? `<div class="header-subtitle">${subtitleText}</div>` : ''}
      </div>
      <div class="header-actions">
        ${previewBadge}
        ${warmQuickBar}
        ${authPill}
        <button type="button" class="icon-btn" data-action="open-settings" aria-label="Open settings">
          ${icon('settings', 20)}
        </button>
      </div>
    </div>
    ${appState.activeTab === 'today' ? renderLiveStatusCard(schedule, clock, atmo) : ''}
  `;
}

/* ==========================================================================
   Today Tab View (with 1-Tap Individual Class Attendance Marking)
   ========================================================================== */

function formatBunkBadgeShort(stats) {
  if (stats.pct !== null && stats.pct < stats.targetPct) {
    return {
      text: `${Math.round(stats.pct)}% · Need ${stats.mustAttendNow}h`,
      cls: stats.pct < 65 ? 'att-inline-meta--danger' : 'att-inline-meta--warn'
    };
  }
  const bunks = Math.max(0, stats.semesterBunksLeft);
  const bunkStr = stats.isLab
    ? `${Math.floor(bunks / 2)} lab${Math.floor(bunks / 2) === 1 ? '' : 's'} left`
    : `${bunks} bunk${bunks === 1 ? '' : 's'} left`;
  if (stats.pct === null) {
    return { text: bunkStr, cls: '' };
  }
  return {
    text: `${Math.round(stats.pct)}% · ${bunkStr}`,
    cls: bunks <= 2 ? 'att-inline-meta--warn' : ''
  };
}

function renderAttendanceMarkRow(isoDate, courseCode, slotIds, courseStats) {
  const statInfo = formatBunkBadgeShort(courseStats);

  if (!isAttendanceDateAllowed(isoDate)) {
    return `
      <div class="att-mark-row">
        <span class="att-locked-note">Counting starts Jan 4</span>
        <span class="att-inline-meta mono ${statInfo.cls}">${escapeHtml(statInfo.text)}</span>
      </div>
    `;
  }

  const slotPart = slotIds.join('-');
  const hours = slotIds.length;
  const rec = attendanceStore.getRecord(isoDate, courseCode, slotIds);
  const status = rec ? rec.status : null;
  const skipNext = courseStats && courseStats.conducted > 0 && status !== 'absent'
    ? previewSkipPct(courseStats, hours)
    : null;
  const skipHintHtml =
    skipNext !== null
      ? `<span class="att-skip-hint mono ${skipNext < courseStats.targetPct ? 'att-inline-meta--warn' : ''}">Skip → ${Math.round(skipNext)}%</span>`
      : '';

  return `
    <div class="att-mark-row">
      <div class="att-mark-group" role="group" aria-label="Attendance for ${escapeHtml(courseCode)}">
        <button
          type="button"
          class="att-mark-btn att-mark-btn--present"
          data-action="mark-att"
          data-iso="${escapeHtml(isoDate)}"
          data-course="${escapeHtml(courseCode)}"
          data-slots="${escapeHtml(slotPart)}"
          data-hours="${hours}"
          data-status="present"
          aria-pressed="${status === 'present'}"
        >
          ${icon('check', 13)}
          <span>Present</span>
        </button>
        <button
          type="button"
          class="att-mark-btn att-mark-btn--absent"
          data-action="mark-att"
          data-iso="${escapeHtml(isoDate)}"
          data-course="${escapeHtml(courseCode)}"
          data-slots="${escapeHtml(slotPart)}"
          data-hours="${hours}"
          data-status="absent"
          aria-pressed="${status === 'absent'}"
        >
          ${icon('close', 13)}
          <span>Absent</span>
        </button>
        <button
          type="button"
          class="att-mark-btn att-mark-btn--od"
          data-action="mark-att"
          data-iso="${escapeHtml(isoDate)}"
          data-course="${escapeHtml(courseCode)}"
          data-slots="${escapeHtml(slotPart)}"
          data-hours="${hours}"
          data-status="od"
          aria-pressed="${status === 'od'}"
          aria-label="On-Duty or Medical leave"
        >
          ${icon('shield', 12)}
          <span>OD</span>
        </button>
        <button
          type="button"
          class="att-mark-btn att-mark-btn--cancelled"
          data-action="mark-att"
          data-iso="${escapeHtml(isoDate)}"
          data-course="${escapeHtml(courseCode)}"
          data-slots="${escapeHtml(slotPart)}"
          data-hours="${hours}"
          data-status="cancelled"
          aria-pressed="${status === 'cancelled'}"
          aria-label="Class cancelled or off"
        >
          ${icon('minus', 13)}
          <span>Off</span>
        </button>
      </div>
      <div class="att-inline-stack">
        <span class="att-inline-meta mono ${statInfo.cls}">${escapeHtml(statInfo.text)}</span>
        ${skipHintHtml}
      </div>
    </div>
  `;
}

function renderClassCardHtml(schedule, block, isViewingToday, clock, activeIsoDate, overallAtt) {
  const isPast = isViewingToday && clock.minutes >= block.endMin;
  const isActive = isViewingToday && clock.minutes >= block.startMin && clock.minutes < block.endMin;
  const primaryCourse = schedule.courses[block.courses[0]];

  const cardClasses = [
    'class-card',
    isActive ? 'class-card--active' : '',
    isPast ? 'class-card--past' : ''
  ]
    .filter(Boolean)
    .join(' ');

  const timePrefix = isPast
    ? `<span class="class-done-icon" aria-label="Completed">${icon('check', 14)}</span>`
    : '';

  let activeFooterHtml = '';
  if (isActive) {
    const remaining = Math.max(1, block.endMin - clock.minutes);
    const pct = Math.max(
      2,
      Math.min(100, ((clock.minutes - block.startMin) / (block.endMin - block.startMin)) * 100)
    );
    activeFooterHtml = `
      <div class="class-active-footer">
        <div class="class-active-label mono">
          <span>In progress</span>
          <span>${escapeHtml(formatDurationCompact(remaining))} left</span>
        </div>
        <div class="status-class-bar" style="margin-top:0">
          <div class="status-class-fill" style="width:${pct.toFixed(1)}%"></div>
        </div>
      </div>
    `;
  }

  const timeRangeStr = formatTimeRange12H(block.start, block.end);

  if (block.isSplitLab) {
    const labRows = block.courses
      .map((code) => {
        const course = schedule.courses[code];
        const railVar = getCourseRailVar(code);
        return `
          <div class="split-lab-item" style="--sub-rail-color:${railVar}">
            <div class="split-lab-head">
              <h3 class="class-title">${escapeHtml(course.title)}</h3>
              <span class="class-code mono" style="color:${railVar}">${escapeHtml(code)}</span>
            </div>
            <div class="class-footer" style="margin-top:4px">
              <span class="class-faculty">${icon('user', 14)} ${escapeHtml(course.faculty)}</span>
              ${renderVenuePillHtml(course)}
            </div>
            ${renderAttendanceMarkRow(activeIsoDate, code, block.slotIds, overallAtt.perCourse[code])}
          </div>
        `;
      })
      .join('');

    return `
      <article class="${cardClasses}" style="--rail-color:${getCourseRailVar(primaryCourse.code)}">
        <div class="class-card-top">
          <span class="class-time-group mono">
            ${timePrefix}
            <span>${escapeHtml(timeRangeStr)}</span>
            <span>·</span>
            <span>${escapeHtml(block.durationLabel)}</span>
          </span>
          <span class="class-code mono">Split Lab</span>
        </div>
        <div class="quick-batch-bar" role="group" aria-label="Quick select lab batch">
          <span class="quick-batch-lbl">Your batch:</span>
          <button type="button" class="quick-batch-btn" data-action="quick-set-lab" data-value="mon-fpga">Mon FPGA · Thu MW</button>
          <button type="button" class="quick-batch-btn" data-action="quick-set-lab" data-value="mon-mw">Mon MW · Thu FPGA</button>
        </div>
        <div class="split-lab-list">${labRows}</div>
        ${activeFooterHtml}
      </article>
    `;
  }

  return `
    <article class="${cardClasses}" style="--rail-color:${getCourseRailVar(primaryCourse.code)}">
      <div class="class-card-top">
        <span class="class-time-group mono">
          ${timePrefix}
          <span>${escapeHtml(timeRangeStr)}</span>
          <span>·</span>
          <span>${escapeHtml(block.durationLabel)}</span>
        </span>
        <span class="class-code mono">${escapeHtml(primaryCourse.code)}</span>
      </div>
      <h3 class="class-title">${escapeHtml(primaryCourse.title)}</h3>
      <div class="class-footer">
        <span class="class-faculty">${icon('user', 14)} ${escapeHtml(primaryCourse.faculty)}</span>
        ${renderVenuePillHtml(primaryCourse)}
      </div>
      ${renderAttendanceMarkRow(
        activeIsoDate,
        primaryCourse.code,
        block.slotIds,
        overallAtt.perCourse[primaryCourse.code]
      )}
      ${activeFooterHtml}
    </article>
  `;
}

function renderTodayView(schedule, clock) {
  const prefs = store.getState();
  const attState = attendanceStore.getState();
  const overallAtt = computeOverallAttendance(schedule, appState.calendar, attState, prefs.labBatch);

  const calDayToday = getCalendarDay(appState.calendar, clock.isoDate);
  const liveTodayKey =
    calDayToday && calDayToday.follows && WEEKDAYS.includes(calDayToday.follows)
      ? calDayToday.follows
      : !clock.isWeekend
        ? clock.dayKey
        : null;

  const activeIsoDate = appState.selectedDate || clock.isoDate;
  const activeCalDay = getCalendarDay(appState.calendar, activeIsoDate);
  const dayKey = appState.selectedDay || liveTodayKey || 'mon';
  const isViewingToday = Boolean(liveTodayKey && activeIsoDate === clock.isoDate && dayKey === liveTodayKey);

  const { items, classes } = buildDayTimeline(schedule, dayKey, prefs.labBatch);
  const unmarkedDays = getUnmarkedWorkingDays(appState.calendar, attState, clock.isoDate);

  const pillsHtml = schedule.days
    .map((d) => {
      const selected = d.key === dayKey;
      const isToday = Boolean(liveTodayKey && d.key === liveTodayKey);
      return `
        <button
          type="button"
          class="day-pill"
          role="tab"
          aria-selected="${selected}"
          data-action="select-day"
          data-day="${escapeHtml(d.key)}"
        >
          <span>${escapeHtml(d.short)}</span>
          ${isToday ? '<span class="day-pill-dot" aria-label="Today"></span>' : ''}
        </button>
      `;
    })
    .join('');

  const timelineHtml = items
    .map((item) => {
      if (item.kind === 'break' || item.kind === 'free') {
        const isPast = isViewingToday && clock.minutes >= item.endMin;
        return `
          <div class="timeline-divider ${isPast ? 'timeline-divider--past' : ''}">
            <span class="timeline-divider-text">
              <span class="mono">${escapeHtml(formatTimeRange12H(item.start, item.end))}</span>
              <span>·</span>
              <span>${escapeHtml(item.label)}</span>
            </span>
          </div>
        `;
      }
      return renderClassCardHtml(schedule, item, isViewingToday, clock, activeIsoDate, overallAtt);
    })
    .join('');

  const totalHours = classes.reduce((sum, b) => sum + (b.endMin - b.startMin) / 60, 0);
  const summaryStr = `${classes.length} ${classes.length === 1 ? 'session' : 'sessions'} · ${totalHours} hr`;

  const dateTag = activeCalDay && typeof activeCalDay.wd === 'number'
    ? `${formatIsoDateShort(activeIsoDate)} · D${activeCalDay.wd}`
    : formatIsoDateShort(activeIsoDate);
  const canMark = isAttendanceDateAllowed(activeIsoDate);
  const canStepBack = activeIsoDate > SEMESTER_START_ISO;
  const showTodayJump = activeIsoDate !== clock.isoDate;

  const workingSatBanner =
    activeCalDay && activeCalDay.follows
      ? `
        <div class="smart-banner smart-banner--sat" role="status">
          <span><strong>Working Saturday</strong> · Follows ${escapeHtml(getDayLabel(activeCalDay.follows))} timetable</span>
        </div>
      `
      : '';

  const unmarkedBanner =
    unmarkedDays.length > 0
      ? `
        <button
          type="button"
          class="smart-banner smart-banner--unmarked"
          data-action="open-unmarked-drawer"
        >
          <span><strong>${unmarkedDays.length}</strong> unmarked working day${
          unmarkedDays.length === 1 ? '' : 's'
        } since Jan 4</span>
          <span class="smart-banner-cta mono">Quick-Fill →</span>
        </button>
      `
      : '';

  const bulkActionsRow = canMark
    ? `
      <div class="att-bulk-row" role="group" aria-label="Mark entire day">
        <button
          type="button"
          class="att-mini-btn att-mini-btn--live"
          data-action="mark-day-bulk"
          data-status="present"
          data-iso="${escapeHtml(activeIsoDate)}"
          data-day="${escapeHtml(dayKey)}"
        >
          ${icon('check', 13)}
          <span>All Present</span>
        </button>
        <button
          type="button"
          class="att-mini-btn"
          data-action="mark-day-bulk"
          data-status="cancelled"
          data-iso="${escapeHtml(activeIsoDate)}"
          data-day="${escapeHtml(dayKey)}"
        >
          ${icon('ban', 12)}
          <span>Day Off</span>
        </button>
        <button
          type="button"
          class="att-mini-btn att-mini-btn--danger"
          data-action="mark-day-bulk"
          data-status="absent"
          data-iso="${escapeHtml(activeIsoDate)}"
          data-day="${escapeHtml(dayKey)}"
        >
          ${icon('close', 12)}
          <span>All Absent</span>
        </button>
      </div>
    `
    : `
      <button
        type="button"
        class="smart-banner smart-banner--unmarked"
        data-action="jump-sem-start"
      >
        <span><strong>Attendance starts Mon, Jan 4</strong> · Even Sem Day 1</span>
        <span class="smart-banner-cta mono">Open Jan 4 →</span>
      </button>
    `;

  const primaryActionBtn = canMark
    ? ''
    : `
        <button
          type="button"
          class="att-mini-btn att-mini-btn--live"
          data-action="jump-sem-start"
          aria-label="Jump to Jan 4, Even Sem Day 1"
        >
          <span>Jan 4 · D1</span>
          ${icon('arrowRight', 13)}
        </button>
      `;

  viewEl.innerHTML = `
    <div class="day-selector" role="tablist" aria-label="Select weekday">
      ${pillsHtml}
    </div>
    <div class="att-day-bar" aria-label="Attendance date selector">
      <div class="att-date-nav">
        <button
          type="button"
          class="att-step-btn"
          data-action="step-date"
          data-delta="-1"
          aria-label="Previous day"
          ${canStepBack ? '' : 'disabled'}
        >
          ${icon('chevronLeft', 16)}
        </button>
        <span class="att-date-label mono">${escapeHtml(dateTag)}</span>
        <button type="button" class="att-step-btn" data-action="step-date" data-delta="1" aria-label="Next day">
          ${icon('chevronRight', 16)}
        </button>
      </div>
      <div class="att-day-actions">
        ${
          showTodayJump
            ? '<button type="button" class="att-mini-btn" data-action="reset-date-today">Today</button>'
            : ''
        }
        ${primaryActionBtn}
      </div>
    </div>
    ${bulkActionsRow}
    ${workingSatBanner}
    ${unmarkedBanner}
    <div class="timeline-head">
      <h2 class="timeline-day-title">${escapeHtml(getDayLabel(dayKey))}</h2>
      <span class="timeline-count mono">${escapeHtml(summaryStr)}</span>
    </div>
    <div class="timeline-list" data-swipe-surface="today">
      ${timelineHtml}
    </div>
    <p class="swipe-hint">Swipe left or right to switch days</p>
  `;
}

/* ==========================================================================
   Week Tab View (Compact Mon–Fri Grid, Direct Lookup Map — Zero JSON in DOM)
   ========================================================================== */

function renderWeekView(schedule, clock) {
  const prefs = store.getState();
  const breaksByAfterSlot = new Map(schedule.breaks.map((b) => [b.afterSlot, b]));

  appState.weekCellLookup.clear();

  const dayCellMaps = {};
  for (const day of schedule.days) {
    const map = {};
    const dayRaw = schedule.weekly[day.key] || {};
    let idx = 0;
    while (idx < schedule.slots.length) {
      const slot = schedule.slots[idx];
      const raw = dayRaw[String(slot.id)];
      const courses = resolveSlotCourses(day.key, raw, prefs.labBatch);
      if (courses.length === 0) {
        map[slot.id] = { kind: 'empty' };
        idx++;
        continue;
      }

      const sig = [...courses].sort().join('+');
      let span = 1;
      while (
        idx + span < schedule.slots.length &&
        !breaksByAfterSlot.has(schedule.slots[idx + span - 1].id)
      ) {
        const nextSlot = schedule.slots[idx + span];
        const nextCourses = resolveSlotCourses(
          day.key,
          dayRaw[String(nextSlot.id)],
          prefs.labBatch
        );
        const nextSig = [...nextCourses].sort().join('+');
        if (nextSig === sig) {
          map[nextSlot.id] = { kind: 'spanned' };
          span++;
        } else {
          break;
        }
      }

      const endSlot = schedule.slots[idx + span - 1];
      const cellData = {
        kind: 'block',
        dayKey: day.key,
        span,
        courses,
        isSplitLab: Boolean(raw && raw.splitLab && courses.length > 1),
        start: slot.start,
        end: endSlot.end,
        startMin: Number(slot.start.slice(0, 2)) * 60 + Number(slot.start.slice(3, 5)),
        endMin: Number(endSlot.end.slice(0, 2)) * 60 + Number(endSlot.end.slice(3, 5)),
        slotIds: schedule.slots.slice(idx, idx + span).map((s) => s.id)
      };

      map[slot.id] = cellData;
      appState.weekCellLookup.set(`${day.key}:${slot.id}`, cellData);

      idx += span;
    }
    dayCellMaps[day.key] = map;
  }

  const calDayToday = getCalendarDay(appState.calendar, clock.isoDate);
  const liveTodayKey =
    calDayToday && calDayToday.follows && WEEKDAYS.includes(calDayToday.follows)
      ? calDayToday.follows
      : !clock.isWeekend
        ? clock.dayKey
        : null;

  let gridHtml = `<div class="week-corner mono" style="grid-row:1;grid-column:1">Time</div>`;
  schedule.days.forEach((d, colIdx) => {
    const isToday = Boolean(liveTodayKey && d.key === liveTodayKey);
    gridHtml += `
      <div
        class="week-day-head ${isToday ? 'week-day-head--today' : ''} ${
      colIdx === 4 ? 'week-col-fri' : ''
    }"
        style="grid-row:1;grid-column:${colIdx + 2}"
      >
        ${escapeHtml(d.short)}
      </div>
    `;
  });

  let currentRow = 2;
  for (const slot of schedule.slots) {
    const row = currentRow;
    const startParts = formatTimeParts12H(slot.start);
    gridHtml += `
      <div class="week-time-cell mono" style="grid-row:${row};grid-column:1">
        <span>${escapeHtml(startParts.time)}</span>
        <span class="week-time-ampm">${escapeHtml(startParts.period)}</span>
      </div>
    `;

    schedule.days.forEach((d, colIdx) => {
      const col = colIdx + 2;
      const cell = dayCellMaps[d.key][slot.id];
      const isToday = Boolean(liveTodayKey && d.key === liveTodayKey);
      const friCls = colIdx === 4 ? 'week-col-fri' : '';

      if (cell.kind === 'spanned') {
        return;
      }

      if (cell.kind === 'empty') {
        gridHtml += `
          <div
            class="week-cell-empty ${isToday ? 'week-cell-empty--today' : ''} ${friCls}"
            style="grid-row:${row};grid-column:${col}"
          ></div>
        `;
        return;
      }

      const isNow = isToday && clock.minutes >= cell.startMin && clock.minutes < cell.endMin;
      const primaryCode = cell.courses[0];
      const primaryCourse = schedule.courses[primaryCode];
      const codeLabel = cell.isSplitLab ? 'LAB ×2' : primaryCode;
      const subLabel = cell.isSplitLab ? 'FPGA/MW' : primaryCourse.shortTitle;

      const btnClasses = [
        'week-cell-btn',
        isToday ? 'week-cell-btn--today' : '',
        isNow ? 'week-cell-btn--now' : '',
        friCls
      ]
        .filter(Boolean)
        .join(' ');

      gridHtml += `
        <button
          type="button"
          class="${btnClasses}"
          style="grid-row:${row} / span ${cell.span};grid-column:${col};--rail-color:${getCourseRailVar(
        primaryCode
      )}"
          data-action="open-cell"
          data-day="${escapeHtml(d.key)}"
          data-slot="${slot.id}"
          aria-label="${escapeHtml(d.label)} ${escapeHtml(
        formatTimeRange12H(cell.start, cell.end)
      )}: ${escapeHtml(cell.isSplitLab ? 'Split Lab' : primaryCourse.title)}"
        >
          <span class="week-cell-code mono">${escapeHtml(codeLabel)}</span>
          <span class="week-cell-sub">${escapeHtml(subLabel)}</span>
        </button>
      `;
    });

    currentRow++;

    const brk = breaksByAfterSlot.get(slot.id);
    if (brk) {
      gridHtml += `
        <div class="week-break-row" style="grid-row:${currentRow};grid-column:1 / -1">
          <span class="mono">${escapeHtml(formatTimeRange12H(brk.start, brk.end))}</span>
          <span>·</span>
          <span>${escapeHtml(brk.label)}</span>
        </div>
      `;
      currentRow++;
    }
  }

  viewEl.innerHTML = `
    <p class="week-note">Tap any class for faculty and venue details. Slots 1–8 (${escapeHtml(
      formatTimeRange12H(schedule.meta.academicDay.start, schedule.meta.academicDay.end)
    )}).</p>
    <div class="week-grid-card">
      <div class="week-grid" role="grid" aria-label="Weekly timetable">
        ${gridHtml}
      </div>
    </div>
  `;
}

/* ==========================================================================
   Academic Calendar Tab View (B.Tech II–IV Year · 2026–2027)
   ========================================================================== */

function getCalendarCategoryMeta(category) {
  switch (category) {
    case 'cia':
      return { rail: 'var(--cal-cia)', label: 'CIA' };
    case 'holiday':
      return { rail: 'var(--cal-holiday)', label: 'Holiday' };
    case 'fest':
      return { rail: 'var(--cal-fest)', label: 'Fest' };
    case 'exam':
      return { rail: 'var(--cal-exam)', label: 'Exam' };
    case 'sat':
      return { rail: 'var(--cal-event)', label: 'Sat Class' };
    default:
      return { rail: 'var(--cal-event)', label: 'Deadline' };
  }
}

function renderCalendarView(calendar, clock) {
  if (!calendar) {
    viewEl.innerHTML = `
      <div class="class-card">
        <h2 class="class-title">Academic calendar unavailable</h2>
        <p class="status-done-desc">Reload the app while online to cache the 2026–27 academic calendar.</p>
      </div>
    `;
    return;
  }

  const semKey = 'even';
  const sem = calendar.semesters.even;

  if (!appState.calendarMonth || !sem.months.includes(appState.calendarMonth)) {
    appState.calendarMonth = getDefaultMonthForSemester(calendar, semKey, clock.isoDate);
  }
  const activeMonth = appState.calendarMonth;
  const stats = getSemesterStats(calendar, semKey);
  const monthCells = buildMonthGrid(calendar, activeMonth);

  const monthPillsHtml = sem.months
    .map((ym) => {
      const active = ym === activeMonth;
      return `
        <button
          type="button"
          class="cal-month-pill"
          data-action="select-cal-month"
          data-month="${escapeHtml(ym)}"
          aria-pressed="${active}"
        >
          ${escapeHtml(getMonthShortLabel(ym))}
        </button>
      `;
    })
    .join('');

  const dowHeaders = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
    .map((d) => `<div class="cal-dow-cell">${d}</div>`)
    .join('');

  const attState = attendanceStore.getState();
  const dayAttMap = buildDayAttendanceMap(attState);

  const dayCellsHtml = monthCells
    .map((cell) => {
      if (cell.kind === 'pad') {
        return '<div class="cal-day-pad" aria-hidden="true"></div>';
      }
      const e = cell.entry;
      const isToday = cell.iso === clock.isoDate;
      const attDotStatus = e && typeof e.wd === 'number' ? dayAttMap.get(cell.iso) || null : null;
      let cls = 'cal-day-btn';
      let tag = '';
      let hasDot = false;

      if (e) {
        if (e.type === 'cia') {
          cls += ' cal-day-btn--cia';
          tag = e.label;
        } else if (e.type === 'holiday') {
          cls += ' cal-day-btn--holiday';
          tag = 'Hol';
        } else if (e.type === 'fest') {
          cls += ' cal-day-btn--fest';
          tag = e.label.slice(0, 5);
        } else if (e.type === 'exam') {
          cls += ' cal-day-btn--exam';
          tag = 'Exam';
        } else if (e.type === 'event') {
          cls += ' cal-day-btn--sat';
          tag = 'Due';
        } else if (e.follows) {
          cls += ' cal-day-btn--sat';
          tag = `${e.wd}·${e.follows.slice(0, 1).toUpperCase()}${e.follows.slice(1, 3)}`;
          if (e.event) hasDot = true;
        } else if (typeof e.wd === 'number') {
          cls += ' cal-day-btn--wd';
          tag = `D${e.wd}`;
          if (e.event) hasDot = true;
        }
      } else if (cell.isWeekend) {
        cls += ' cal-day-btn--muted';
      }

      if (isToday) cls += ' cal-day-btn--today';

      const dotHtml = attDotStatus
        ? `<span class="cal-day-dot cal-day-dot--${attDotStatus}" aria-hidden="true"></span>`
        : hasDot
          ? '<span class="cal-day-dot" aria-hidden="true"></span>'
          : '';

      return `
        <button
          type="button"
          class="${cls}"
          data-action="open-cal-day"
          data-iso="${escapeHtml(cell.iso)}"
          aria-label="${escapeHtml(formatIsoDateFull(cell.iso))}${tag ? `, ${escapeHtml(tag)}` : ''}${
        attDotStatus ? `, attendance ${attDotStatus}` : ''
      }"
        >
          ${dotHtml}
          <span class="cal-day-num mono">${cell.dayNum}</span>
          ${tag ? `<span class="cal-day-tag mono">${escapeHtml(tag)}</span>` : ''}
        </button>
      `;
    })
    .join('');

  const allHighlights = buildSemesterHighlights(calendar, semKey);
  const filter = appState.calendarFilter || 'all';
  const filteredHighlights = allHighlights.filter((item) => {
    if (filter === 'all') return true;
    if (filter === 'cia') return item.category === 'cia' || item.category === 'exam';
    if (filter === 'holiday') return item.category === 'holiday';
    if (filter === 'event') return item.category === 'fest' || item.category === 'event';
    if (filter === 'sat') return item.category === 'sat';
    return true;
  });

  const filters = [
    { id: 'all', label: `All (${allHighlights.length})` },
    { id: 'cia', label: 'CIA & Exams' },
    { id: 'holiday', label: 'Holidays' },
    { id: 'event', label: 'Fests & Events' },
    { id: 'sat', label: `Sat Classes (${stats.satClasses})` }
  ];

  const filterChipsHtml = filters
    .map(
      (f) => `
      <button
        type="button"
        class="cal-filter-chip"
        data-action="select-cal-filter"
        data-filter="${f.id}"
        aria-pressed="${filter === f.id}"
      >
        ${escapeHtml(f.label)}
      </button>
    `
    )
    .join('');

  const eventsHtml = filteredHighlights
    .map((item) => {
      const meta = getCalendarCategoryMeta(item.category);
      const rangeStr = formatIsoDateRange(item.startIso, item.endIso);
      const badgeStr = item.dayCount > 1 ? `${item.dayCount} days` : meta.label;
      return `
        <button
          type="button"
          class="cal-event-card"
          style="--event-rail:${meta.rail}"
          data-action="open-cal-day"
          data-iso="${escapeHtml(item.startIso)}"
        >
          <div class="cal-event-main">
            <span class="cal-event-title">${escapeHtml(item.title)}</span>
            <span class="cal-event-sub">${escapeHtml(item.subtitle)}</span>
          </div>
          <div class="cal-event-date">
            <span class="cal-event-range mono">${escapeHtml(rangeStr)}</span>
            <span class="cal-event-badge">${escapeHtml(badgeStr)}</span>
          </div>
        </button>
      `;
    })
    .join('');

  const holidaysSub = `${stats.holidayCount} holidays · ${stats.festCount} fests`;

  viewEl.innerHTML = `
    <div class="cal-kpi-grid" aria-label="Semester summary">
      <div class="cal-kpi-card">
        <span class="cal-kpi-value mono">${stats.totalWorkingDays}</span>
        <span class="cal-kpi-label">Working Days</span>
        <span class="cal-kpi-sub">${stats.classDays} class + ${stats.ciaDays} CIA</span>
      </div>
      <div class="cal-kpi-card">
        <span class="cal-kpi-value mono">${stats.ciaCount}</span>
        <span class="cal-kpi-label">CIA Cycles</span>
        <span class="cal-kpi-sub">${stats.satClasses} Sat classes</span>
      </div>
      <div class="cal-kpi-card">
        <span class="cal-kpi-value mono">${stats.holidayCount + stats.festCount}</span>
        <span class="cal-kpi-label">Off &amp; Fests</span>
        <span class="cal-kpi-sub">${escapeHtml(holidaysSub)}</span>
      </div>
    </div>

    <div class="cal-month-pills" role="group" aria-label="Select month">
      ${monthPillsHtml}
    </div>

    <section class="cal-grid-card" aria-label="${escapeHtml(getMonthLabel(activeMonth))}">
      <div class="cal-grid-header">
        <h2 class="cal-grid-title">${escapeHtml(getMonthLabel(activeMonth))}</h2>
        <span class="cal-grid-legend">Tap any date</span>
      </div>
      <div class="cal-dow-row">${dowHeaders}</div>
      <div class="cal-days-grid">${dayCellsHtml}</div>
      <div class="cal-legend-row" aria-label="Calendar legend">
        <span class="cal-legend-item"><span class="cal-legend-swatch" style="background:var(--border-strong)"></span>Day #</span>
        <span class="cal-legend-item"><span class="cal-legend-swatch" style="background:var(--cal-cia)"></span>CIA</span>
        <span class="cal-legend-item"><span class="cal-legend-swatch" style="background:var(--cal-holiday)"></span>Holiday</span>
        <span class="cal-legend-item"><span class="cal-legend-swatch" style="background:var(--cal-fest)"></span>Fest</span>
        <span class="cal-legend-item"><span class="cal-legend-swatch" style="background:var(--cal-event)"></span>Sat / Event</span>
        <span class="cal-legend-item"><span class="cal-legend-swatch" style="background:var(--status-live);border-radius:50%"></span>Attended</span>
        <span class="cal-legend-item"><span class="cal-legend-swatch" style="background:var(--cal-cia);border-radius:50%"></span>Missed</span>
      </div>
    </section>

    <div class="timeline-head">
      <h2 class="timeline-day-title">Key Dates</h2>
      <div class="cal-head-actions">
        <span class="timeline-count mono">${filteredHighlights.length} items</span>
        <button type="button" class="att-mini-btn" data-action="export-ics" aria-label="Export Even Sem 2027 calendar as ICS">
          ${icon('download', 12)}
          <span>.ics</span>
        </button>
      </div>
    </div>

    <div class="cal-filter-row" role="group" aria-label="Filter calendar events">
      ${filterChipsHtml}
    </div>

    <div class="cal-events-list">
      ${eventsHtml || '<p class="status-done-desc">No items in this category for this semester.</p>'}
    </div>
  `;
}

/* ==========================================================================
   Courses Tab View (Uses Precomputed Hours & Days)
   ========================================================================== */

function formatCourseBunkPill(stats) {
  if (stats.conducted > 0 && stats.pct < stats.targetPct) {
    const tone = stats.pct < 65 ? 'bunk-chip--danger' : 'bunk-chip--warn';
    if (stats.isLab) {
      const sessionsNeeded = Math.ceil(stats.mustAttendNow / 2);
      return {
        cls: `bunk-chip ${tone}`,
        text: `Attend next ${sessionsNeeded} lab${sessionsNeeded === 1 ? '' : 's'} (${stats.mustAttendNow}h) for ${stats.targetPct}%`
      };
    }
    return {
      cls: `bunk-chip ${tone}`,
      text: `Attend next ${stats.mustAttendNow} hr${stats.mustAttendNow === 1 ? '' : 's'} for ${stats.targetPct}%`
    };
  }

  if (stats.semesterBunksLeft <= 0) {
    return {
      cls: 'bunk-chip bunk-chip--danger',
      text: `0 bunks left (${stats.targetPct}% limit)`
    };
  }

  const tone = stats.semesterBunksLeft <= (stats.isLab ? 2 : 2) ? 'bunk-chip--warn' : '';
  if (stats.isLab) {
    const labSessions = Math.floor(stats.semesterBunksLeft / 2);
    return {
      cls: `bunk-chip ${tone}`,
      text: `${labSessions} lab${labSessions === 1 ? '' : 's'} (${stats.semesterBunksLeft}h) bunkable`
    };
  }
  const nowSuffix =
    stats.conducted > 0 && stats.safeBunksNow > 0 ? ` · ${stats.safeBunksNow} safe now` : '';
  return {
    cls: `bunk-chip ${tone}`,
    text: `${stats.semesterBunksLeft} hr${stats.semesterBunksLeft === 1 ? '' : 's'} bunkable${nowSuffix}`
  };
}

function renderCoursesView(schedule, clock) {
  const prefs = store.getState();
  const attState = attendanceStore.getState();
  const overall = computeOverallAttendance(schedule, appState.calendar, attState, prefs.labBatch);
  const weeklyHours = computeWeeklyHours(schedule);
  const sortedCodes = Object.keys(schedule.courses).sort();

  const overallPctText = overall.overallPct === null ? '—' : `${overall.overallPct.toFixed(1)}%`;
  const overallSub =
    overall.totalConducted > 0
      ? `${overall.totalAttended} / ${overall.totalConducted} hrs attended · ${overall.totalAbsent} missed`
      : clock && !isAttendanceDateAllowed(clock.isoDate)
        ? 'Counting starts Mon, Jan 4, 2027 (Even Sem Day 1)'
        : 'Mark classes on Today to start tracking live %';
  const bandPillCls = `att-band-pill att-band-pill--${overall.band.tone}`;
  const bandText =
    overall.overallPct === null
      ? `Target ≥ ${overall.targetPct}%`
      : overall.band.min > 0
        ? `${overall.band.shortLabel} · ≥${overall.band.min}%`
        : `${overall.band.shortLabel} · <60%`;

  const ciaCountdown = clock && appState.calendar ? getNextCiaCountdown(appState.calendar, clock.isoDate) : null;
  const ciaPillHtml = ciaCountdown
    ? `<span class="status-cal-chip status-cal-chip--cia mono">${escapeHtml(
        ciaCountdown.isOngoing ? `${ciaCountdown.label} ongoing` : `${ciaCountdown.label} in ${ciaCountdown.daysAway}d`
      )}</span>`
    : '';
  const unmarkedDays = clock ? getUnmarkedWorkingDays(appState.calendar, attState, clock.isoDate) : [];
  const unmarkedCoursesBanner =
    unmarkedDays.length > 0
      ? `<button type="button" class="smart-banner smart-banner--unmarked" data-action="open-unmarked-drawer"><span><strong>${unmarkedDays.length}</strong> unmarked working day${
          unmarkedDays.length === 1 ? '' : 's'
        }</span><span class="smart-banner-cta mono">Quick-Fill →</span></button>`
      : '';

  const summaryHtml = `
    <section class="att-summary-card" aria-label="Overall SASTRA attendance summary">
      <div class="att-summary-top">
        <div>
          <div class="att-big-pct mono">${escapeHtml(overallPctText)}</div>
          <div class="att-summary-sub">${escapeHtml(overallSub)}</div>
        </div>
        <div class="att-summary-right">
          <span class="${bandPillCls}">${escapeHtml(bandText)}</span>
          ${ciaPillHtml}
          <button type="button" class="att-policy-btn" data-action="open-policy">
            ${icon('shield', 12)}
            <span>SASTRA Policy</span>
          </button>
        </div>
      </div>

      <div class="att-summary-kpis">
        <div class="att-kpi-mini">
          <span class="att-kpi-mini-val mono">${overall.totalBunksLeft} hr</span>
          <span class="att-kpi-mini-lbl">Sem Bunks Left</span>
        </div>
        <div class="att-kpi-mini">
          <span class="att-kpi-mini-val mono">${overall.coursesAtRisk}</span>
          <span class="att-kpi-mini-lbl">Below ${overall.targetPct}%</span>
        </div>
        <div class="att-kpi-mini">
          <span class="att-kpi-mini-val mono">${overall.totalSemesterHours} hr</span>
          <span class="att-kpi-mini-lbl">Even Sem Total</span>
        </div>
      </div>

      <div class="segmented att-target-row" role="group" aria-label="Attendance target threshold">
        <button type="button" class="segmented-btn" data-action="set-att-target" data-target="75" aria-pressed="${
          overall.targetPct === 75
        }">75% SASTRA Min</button>
        <button type="button" class="segmented-btn" data-action="set-att-target" data-target="80" aria-pressed="${
          overall.targetPct === 80
        }">80% Safe Buffer</button>
      </div>
      <div class="btn-row" style="margin-top:10px">
        <button type="button" class="btn-secondary" style="flex:1;min-height:38px;white-space:nowrap" data-action="open-bunk-planner">
          ${icon('calendar', 14)}
          <span>Plan Trip</span>
        </button>
        <button type="button" class="btn-secondary" style="flex:1;min-height:38px;white-space:nowrap" data-action="share-attendance">
          ${icon('copy', 14)}
          <span>Share</span>
        </button>
      </div>
    </section>
    ${unmarkedCoursesBanner}
  `;

  const cardsHtml = sortedCodes
    .map((code) => {
      const course = schedule.courses[code];
      const stats = overall.perCourse[code];
      const hrs = weeklyHours[code] || 0;
      const hrsLabel = Number.isInteger(hrs) ? `${hrs} hr / wk` : `${hrs.toFixed(1)} hr / wk`;
      const days = appState.courseDaysMap.get(code) || [];
      const railVar = getCourseRailVar(code);
      const pendingTasks = ((attState.notes && attState.notes[code]) || []).filter((n) => !n.done).length;
      const courseMarks = attState.marks && attState.marks[code];
      const hasMarks = Boolean(
        courseMarks &&
          (courseMarks.cia1 !== null ||
            courseMarks.cia2 !== null ||
            courseMarks.cia3 !== null ||
            courseMarks.internal !== null)
      );
      const extraMeta = [
        pendingTasks > 0 ? `${pendingTasks} task${pendingTasks === 1 ? '' : 's'}` : '',
        hasMarks ? 'Marks saved' : ''
      ]
        .filter(Boolean)
        .join(' · ');

      const pctVal = stats.pct === null ? 0 : Math.max(0, Math.min(100, stats.pct));
      const pctLabel = stats.pct === null ? 'Not marked yet' : `${stats.pct.toFixed(1)}%`;
      const countsLabel =
        stats.conducted > 0
          ? `${stats.attended}/${stats.conducted} hr · ${stats.semesterTotal} sem`
          : `0/${stats.semesterTotal} sem hrs`;

      const barTone =
        stats.pct === null
          ? ''
          : stats.pct < 65
            ? 'att-bar-fill--danger'
            : stats.pct < stats.targetPct
              ? 'att-bar-fill--warn'
              : '';
      const bunkPill = formatCourseBunkPill(stats);

      return `
        <article class="course-card" style="--rail-color:${railVar}">
          <div class="course-card-top">
            <span class="class-code mono" style="color:${railVar}">${escapeHtml(code)}</span>
            <span class="course-hours mono">${escapeHtml(hrsLabel)}</span>
          </div>
          <h2 class="class-title">${escapeHtml(course.title)}</h2>
          <div class="course-days-row">${escapeHtml(days.join(' · '))}${
        course.type === 'lab' ? ' · Split batch lab' : ''
      }${extraMeta ? ` · ${escapeHtml(extraMeta)}` : ''}</div>
          <div class="class-footer">
            <span class="class-faculty">${icon('user', 14)} ${escapeHtml(course.faculty)}</span>
            ${renderVenuePillHtml(course)}
          </div>
          <div class="course-att-block">
            <div class="course-att-head">
              <span class="course-att-pct mono">${escapeHtml(pctLabel)}</span>
              <span class="course-att-counts mono">${escapeHtml(countsLabel)}</span>
            </div>
            <div class="att-bar-wrap" role="progressbar" aria-label="${escapeHtml(
              course.title
            )} attendance" aria-valuenow="${Math.round(pctVal)}" aria-valuemin="0" aria-valuemax="100">
              <div class="att-bar-fill ${barTone}" style="width:${pctVal.toFixed(1)}%"></div>
              <span class="att-bar-threshold" style="left:${stats.targetPct}%" aria-hidden="true"></span>
            </div>
            <div class="course-bunks-row">
              <span class="${bunkPill.cls} mono">${escapeHtml(bunkPill.text)}</span>
              <button
                type="button"
                class="course-att-edit-btn"
                data-action="open-course-att"
                data-course="${escapeHtml(code)}"
              >
                <span>Plan &amp; Details</span>
                ${icon('chevronRight', 12)}
              </button>
            </div>
          </div>
        </article>
      `;
    })
    .join('');

  viewEl.innerHTML = `${summaryHtml}<div class="courses-list">${cardsHtml}</div>`;
}

/* ==========================================================================
   Friends' Timetable View (Auto-Daily Schedule + Shared Free-Slot Finder)
   ========================================================================== */

const friendScheduleCache = new WeakMap();

function getFriendScheduleObj(friend, baseSchedule) {
  let cached = friendScheduleCache.get(friend);
  if (cached && cached.base === baseSchedule) return cached.sched;
  const sched = {
    meta: { ...baseSchedule.meta, section: friend.section || '' },
    courses: baseSchedule.courses,
    slots: baseSchedule.slots,
    breaks: baseSchedule.breaks,
    days: baseSchedule.days,
    weekly: friend.weekly
  };
  friendScheduleCache.set(friend, { base: baseSchedule, sched });
  return sched;
}

function getEffectiveTodayDayKey(clock) {
  const calDay = getCalendarDay(appState.calendar, clock.isoDate);
  if (calDay && calDay.follows && WEEKDAYS.includes(calDay.follows)) {
    return calDay.follows;
  }
  return clock.isWeekend ? 'mon' : clock.dayKey;
}

function computeSharedFreeRanges(mySchedule, friendSchedule, dayKey) {
  const myDay = (mySchedule.weekly && mySchedule.weekly[dayKey]) || {};
  const frDay = (friendSchedule.weekly && friendSchedule.weekly[dayKey]) || {};
  const ranges = [];
  for (const slot of mySchedule.slots) {
    const k = String(slot.id);
    const myBusy = Boolean(myDay[k] && Array.isArray(myDay[k].courses) && myDay[k].courses.length > 0);
    const frBusy = Boolean(frDay[k] && Array.isArray(frDay[k].courses) && frDay[k].courses.length > 0);
    if (!myBusy && !frBusy) {
      const prev = ranges[ranges.length - 1];
      if (prev && prev.end === slot.start) {
        prev.end = slot.end;
      } else {
        ranges.push({ start: slot.start, end: slot.end });
      }
    }
  }
  return ranges;
}

function renderFriendStatusCard(friend, friendSchedule, mySchedule, clock, dayKey) {
  const calDay = getCalendarDay(appState.calendar, clock.isoDate);
  const status = computeLiveStatus(friendSchedule, clock, 'both', calDay);
  const sharedFree = computeSharedFreeRanges(mySchedule, friendSchedule, dayKey);

  let stateText = 'Schedule';
  let stateCls = 'status-state';
  let titleText = `${friend.name} · Section ${friend.section}`;
  let metaText = '';
  let codeBadge = `SEC ${friend.section}`;

  if (status.mode === 'active') {
    const block = status.currentBlock;
    const primary = friendSchedule.courses[block.courses[0]];
    stateText = `Now · Ends in ${formatDurationCompact(status.remainingMin)}`;
    stateCls = 'status-state status-state--live mono';
    titleText = block.isSplitLab ? 'Split Lab (FPGA / Microwave)' : primary.title;
    codeBadge = block.courses.map((c) => `${c}-${friend.section}`).join(' / ');
    metaText = formatTimeRange12H(block.start, block.end);
  } else if (status.mode === 'upcoming') {
    const block = status.nextBlock;
    const primary = friendSchedule.courses[block.courses[0]];
    stateText = `Free now · Next in ${formatDurationCompact(status.startsInMin)}`;
    stateCls = 'status-state status-state--upcoming mono';
    titleText = block.isSplitLab ? 'Split Lab (FPGA / Microwave)' : primary.title;
    codeBadge = block.courses.map((c) => `${c}-${friend.section}`).join(' / ');
    metaText = formatTimeRange12H(block.start, block.end);
  } else if (status.mode === 'calendar-off' || status.mode === 'calendar-exam') {
    stateText = status.mode === 'calendar-exam' ? 'Assessment Day' : 'No Classes';
    titleText = status.calendarLabel || 'No regular classes today';
    metaText = `${friend.name} · Section ${friend.section}`;
  } else {
    const isWeekend = status.mode === 'weekend';
    stateText = isWeekend ? 'Weekend' : 'Done for today';
    titleText = isWeekend ? 'No classes today' : `${friend.name} is free for the day`;
    metaText = `Next classes on ${status.nextDayLabel}`;
  }

  const sharedFreeHtml =
    sharedFree.length > 0
      ? sharedFree
          .slice(0, 4)
          .map(
            (r) =>
              `<span class="friend-overlap-pill mono">${escapeHtml(formatTimeRange12H(r.start, r.end))}</span>`
          )
          .join('')
      : '<span style="color:var(--text-tertiary)">No overlapping free slots</span>';

  return `
    <section class="status-card friend-status-card" aria-label="${escapeHtml(friend.name)} live status">
      <div class="status-top">
        <span class="${stateCls}">${escapeHtml(stateText)}</span>
        <span class="status-code mono">${escapeHtml(codeBadge)}</span>
      </div>
      <h2 class="status-course-title">${escapeHtml(titleText)}</h2>
      ${
        metaText
          ? `<div class="status-meta"><span class="status-meta-item mono">${icon('clock', 14)} ${escapeHtml(
              metaText
            )}</span><span class="status-meta-item">${icon('user', 14)} ${escapeHtml(friend.name)} · Sec ${escapeHtml(
              friend.section
            )}</span></div>`
          : ''
      }
      <div class="friend-overlap-row">
        <span>Both free (${escapeHtml(getDayLabel(dayKey).slice(0, 3))}):</span>
        ${sharedFreeHtml}
      </div>
    </section>
  `;
}

function renderFriendWeekGrid(friend, friendSchedule, clock) {
  const breaksByAfterSlot = new Map(friendSchedule.breaks.map((b) => [b.afterSlot, b]));
  const dayCellMaps = {};

  for (const day of friendSchedule.days) {
    const map = {};
    const dayRaw = friendSchedule.weekly[day.key] || {};
    let idx = 0;
    while (idx < friendSchedule.slots.length) {
      const slot = friendSchedule.slots[idx];
      const raw = dayRaw[String(slot.id)];
      const courses = raw && Array.isArray(raw.courses) ? raw.courses : [];
      if (courses.length === 0) {
        map[slot.id] = { kind: 'empty' };
        idx++;
        continue;
      }

      const sig = [...courses].sort().join('+');
      let span = 1;
      while (
        idx + span < friendSchedule.slots.length &&
        !breaksByAfterSlot.has(friendSchedule.slots[idx + span - 1].id)
      ) {
        const nextSlot = friendSchedule.slots[idx + span];
        const nextRaw = dayRaw[String(nextSlot.id)];
        const nextCourses = nextRaw && Array.isArray(nextRaw.courses) ? nextRaw.courses : [];
        const nextSig = [...nextCourses].sort().join('+');
        if (nextSig === sig) {
          map[nextSlot.id] = { kind: 'spanned' };
          span++;
        } else {
          break;
        }
      }

      const endSlot = friendSchedule.slots[idx + span - 1];
      map[slot.id] = {
        kind: 'block',
        span,
        courses,
        isSplitLab: Boolean(raw && raw.splitLab && courses.length > 1),
        startMin: parseTimeToMinutes(slot.start),
        endMin: parseTimeToMinutes(endSlot.end)
      };
      idx += span;
    }
    dayCellMaps[day.key] = map;
  }

  const effectiveToday = getEffectiveTodayDayKey(clock);
  const liveTodayKey = !clock.isWeekend ? effectiveToday : null;

  let gridHtml = `<div class="week-corner mono" style="grid-row:1;grid-column:1">Time</div>`;
  friendSchedule.days.forEach((d, colIdx) => {
    const isToday = Boolean(liveTodayKey && d.key === liveTodayKey);
    gridHtml += `
      <div
        class="week-day-head ${isToday ? 'week-day-head--today' : ''} ${colIdx === 4 ? 'week-col-fri' : ''}"
        style="grid-row:1;grid-column:${colIdx + 2}"
      >
        ${escapeHtml(d.short)}
      </div>
    `;
  });

  let currentRow = 2;
  for (const slot of friendSchedule.slots) {
    const row = currentRow;
    const startParts = formatTimeParts12H(slot.start);
    gridHtml += `
      <div class="week-time-cell mono" style="grid-row:${row};grid-column:1">
        <span>${escapeHtml(startParts.time)}</span>
        <span class="week-time-ampm">${escapeHtml(startParts.period)}</span>
      </div>
    `;

    friendSchedule.days.forEach((d, colIdx) => {
      const col = colIdx + 2;
      const cell = dayCellMaps[d.key][slot.id];
      const isToday = Boolean(liveTodayKey && d.key === liveTodayKey);
      const friCls = colIdx === 4 ? 'week-col-fri' : '';

      if (cell.kind === 'spanned') return;

      if (cell.kind === 'empty') {
        gridHtml += `
          <div
            class="week-cell-empty ${isToday ? 'week-cell-empty--today' : ''} ${friCls}"
            style="grid-row:${row};grid-column:${col}"
          ></div>
        `;
        return;
      }

      const isNow = isToday && clock.minutes >= cell.startMin && clock.minutes < cell.endMin;
      const primaryCode = cell.courses[0];
      const primaryCourse = friendSchedule.courses[primaryCode];
      const codeLabel = cell.isSplitLab ? 'LAB ×2' : primaryCode;
      const subLabel = cell.isSplitLab ? 'FPGA/MW' : primaryCourse?.shortTitle || primaryCode;
      const btnClasses = [
        'week-cell-btn',
        isToday ? 'week-cell-btn--today' : '',
        isNow ? 'week-cell-btn--now' : '',
        friCls
      ]
        .filter(Boolean)
        .join(' ');

      gridHtml += `
        <div
          class="${btnClasses}"
          style="grid-row:${row} / span ${cell.span};grid-column:${col};--rail-color:${getCourseRailVar(primaryCode)}"
        >
          <span class="week-cell-code mono">${escapeHtml(codeLabel)}</span>
          <span class="week-cell-sub">${escapeHtml(subLabel)}</span>
        </div>
      `;
    });

    currentRow++;

    const brk = breaksByAfterSlot.get(slot.id);
    if (brk) {
      gridHtml += `
        <div class="week-break-row" style="grid-row:${currentRow};grid-column:1 / -1">
          <span>${escapeHtml(brk.label)}</span>
          <span class="mono">${escapeHtml(formatTimeRange12H(brk.start, brk.end))}</span>
        </div>
      `;
      currentRow++;
    }
  }

  return `
    <div class="week-grid-card">
      <div class="week-grid" role="grid" aria-label="${escapeHtml(friend.name)} weekly timetable">
        ${gridHtml}
      </div>
    </div>
    <p class="swipe-hint">${escapeHtml(friend.name)} · Section ${escapeHtml(friend.section)} · Mon–Fri Slots 1–8</p>
  `;
}

function renderFriendsView(schedule, clock) {
  if (!Array.isArray(appState.friends) || appState.friends.length === 0) {
    viewEl.innerHTML = `
      <div class="class-card">
        <h2 class="class-title">No friends' timetables yet</h2>
        <p class="status-done-desc">Add a friend's schedule to friends.json to view it automatically by day.</p>
      </div>
    `;
    return;
  }

  const friend = appState.friends.find((f) => f.id === appState.selectedFriendId) || appState.friends[0];
  appState.selectedFriendId = friend.id;

  const effectiveTodayKey = getEffectiveTodayDayKey(clock);
  const activeDayKey =
    appState.friendDay && WEEKDAYS.includes(appState.friendDay) ? appState.friendDay : effectiveTodayKey;
  appState.friendDay = activeDayKey;

  const friendSchedule = getFriendScheduleObj(friend, schedule);
  const isViewingToday = activeDayKey === effectiveTodayKey && !clock.isWeekend;

  // Friend selector chips + Day / Week toggle
  const chipsHtml = appState.friends
    .map((f) => {
      const selected = f.id === friend.id;
      const initial = (f.name || '?').trim().charAt(0).toUpperCase();
      return `
        <button
          type="button"
          class="friend-chip"
          data-action="select-friend"
          data-friend="${escapeHtml(f.id)}"
          aria-pressed="${selected}"
        >
          <span class="friend-chip-avatar" aria-hidden="true">${escapeHtml(initial)}</span>
          <span>${escapeHtml(f.name)}</span>
          <span class="friend-chip-sec mono">Sec ${escapeHtml(f.section)}</span>
        </button>
      `;
    })
    .join('');

  const toolbarHtml = `
    <div class="friends-toolbar">
      <div class="friends-chip-row" role="group" aria-label="Select friend">
        ${chipsHtml}
      </div>
      <div class="friend-view-toggle" role="group" aria-label="Friend view mode">
        <button type="button" class="friend-view-btn" data-action="set-friend-view" data-mode="day" aria-pressed="${
          appState.friendViewMode === 'day'
        }">Day</button>
        <button type="button" class="friend-view-btn" data-action="set-friend-view" data-mode="week" aria-pressed="${
          appState.friendViewMode === 'week'
        }">Week</button>
      </div>
    </div>
  `;

  const statusCardHtml = renderFriendStatusCard(friend, friendSchedule, schedule, clock, activeDayKey);

  if (appState.friendViewMode === 'week') {
    viewEl.innerHTML = `${toolbarHtml}${statusCardHtml}${renderFriendWeekGrid(friend, friendSchedule, clock)}`;
    return;
  }

  // Mon–Fri day selector bar (auto-highlights today)
  const daySelectorHtml = schedule.days
    .map((d) => {
      const selected = d.key === activeDayKey;
      const isTodayDot = d.key === effectiveTodayKey && !clock.isWeekend;
      return `
        <button
          type="button"
          class="day-pill ${isTodayDot ? 'day-pill--today' : ''}"
          role="tab"
          aria-selected="${selected}"
          data-action="select-friend-day"
          data-day="${d.key}"
        >
          <span>${escapeHtml(d.short)}</span>
        </button>
      `;
    })
    .join('');

  const { items, classes } = buildDayTimeline(friendSchedule, activeDayKey, 'both');
  const myDaySlots = (schedule.weekly && schedule.weekly[activeDayKey]) || {};
  const totalHours = classes.reduce((sum, c) => sum + c.slotIds.length, 0);
  const summaryStr = `${classes.length} ${classes.length === 1 ? 'session' : 'sessions'} · ${totalHours} hr`;

  const timelineHtml = items
    .map((item) => {
      if (item.kind === 'break') {
        return `
          <div class="timeline-divider" role="separator">
            <span class="timeline-divider-label">${escapeHtml(item.label)}</span>
            <span class="timeline-divider-time mono">${escapeHtml(
              formatTimeRange12H(item.start, item.end)
            )}</span>
          </div>
        `;
      }

      if (item.kind === 'free') {
        const hrs = Math.max(1, Math.round((item.endMin - item.startMin) / 60));
        return `
          <div class="timeline-divider timeline-divider--free" role="separator">
            <span class="timeline-divider-label">Free · ${hrs} hr</span>
            <span class="timeline-divider-time mono">${escapeHtml(
              formatTimeRange12H(item.start, item.end)
            )}</span>
          </div>
        `;
      }

      const primaryCode = item.courses[0];
      const primaryCourse = friendSchedule.courses[primaryCode];
      const railVar = getCourseRailVar(primaryCode);
      const isCompleted = isViewingToday && clock.minutes >= item.endMin;
      const isActive = isViewingToday && clock.minutes >= item.startMin && clock.minutes < item.endMin;

      const myBusyOverlap = item.slotIds.some(
        (sid) => myDaySlots[String(sid)] && Array.isArray(myDaySlots[String(sid)].courses)
      );
      const matchBadgeHtml = myBusyOverlap
        ? '<span class="friend-match-badge">You also have class</span>'
        : '<span class="friend-match-badge friend-match-badge--free">You\'re free</span>';

      const cardClasses = [
        'class-card',
        isActive ? 'class-card--active' : '',
        isCompleted ? 'class-card--completed' : ''
      ]
        .filter(Boolean)
        .join(' ');

      const timeRange = formatTimeRange12H(item.start, item.end);
      const durLabel = formatBlockLength(item.startMin, item.endMin);

      if (item.isSplitLab) {
        const splitSubHtml = item.courses
          .map((code) => {
            const c = friendSchedule.courses[code];
            return `
              <div class="split-lab-item">
                <div class="split-lab-head">
                  <span class="split-lab-title">${escapeHtml(c.title)}</span>
                  <span class="class-code mono">${escapeHtml(`${code}-${friend.section}`)}</span>
                </div>
              </div>
            `;
          })
          .join('');

        return `
          <article class="${cardClasses}" style="--rail-color:${railVar}">
            <div class="class-top">
              <span class="class-time mono">${
                isCompleted ? `${icon('check', 13)} ` : ''
              }${escapeHtml(timeRange)} · ${escapeHtml(durLabel)}</span>
              ${isActive ? '<span class="live-badge">NOW</span>' : '<span class="class-code mono">SPLIT LAB</span>'}
            </div>
            <h3 class="class-title">Laboratory Session</h3>
            <div class="split-lab-group">${splitSubHtml}</div>
            <div class="class-footer" style="margin-top:8px">
              <span class="class-faculty">${icon('user', 14)} ${escapeHtml(friend.name)} · Sec ${escapeHtml(
                friend.section
              )}</span>
              ${matchBadgeHtml}
            </div>
          </article>
        `;
      }

      return `
        <article class="${cardClasses}" style="--rail-color:${railVar}">
          <div class="class-top">
            <span class="class-time mono">${
              isCompleted ? `${icon('check', 13)} ` : ''
            }${escapeHtml(timeRange)} · ${escapeHtml(durLabel)}</span>
            ${
              isActive
                ? '<span class="live-badge">NOW</span>'
                : `<span class="class-code mono" style="color:${railVar}">${escapeHtml(
                    `${primaryCode}-${friend.section}`
                  )}</span>`
            }
          </div>
          <h3 class="class-title">${escapeHtml(primaryCourse ? primaryCourse.title : primaryCode)}</h3>
          <div class="class-footer">
            <span class="class-faculty">${icon('pin', 14)} ${escapeHtml(friend.building || 'Vidyut Vihar')} · Sec ${escapeHtml(
              friend.section
            )}</span>
            ${matchBadgeHtml}
          </div>
        </article>
      `;
    })
    .join('');

  const autoNote =
    isViewingToday
      ? `Showing ${getDayLabel(activeDayKey)} automatically`
      : `Viewing ${getDayLabel(activeDayKey)} · Today is ${getDayLabel(effectiveTodayKey)}`;

  viewEl.innerHTML = `
    ${toolbarHtml}
    ${statusCardHtml}
    <div class="day-selector" role="tablist" aria-label="Select friend's weekday">
      ${daySelectorHtml}
    </div>
    <div class="timeline-head">
      <h2 class="timeline-day-title">${escapeHtml(friend.name)} · ${escapeHtml(getDayLabel(activeDayKey))}</h2>
      <span class="timeline-count mono">${escapeHtml(summaryStr)}</span>
    </div>
    <div class="timeline-list">
      ${timelineHtml}
    </div>
    <p class="swipe-hint">${escapeHtml(autoNote)}</p>
  `;
}

/* ==========================================================================
   Marks Tab View (Lazy-Loaded via ./marks-view.js)
   ========================================================================== */

function renderEseTargetPanelHtml(calc, marks = null) {
  if (marksViewMod) {
    return marksViewMod.renderEseTargetPanelHtml(calc, marks, escapeHtml);
  }
  if (!calc || !calc.hasAny || calc.totalOutOf50 === null) return '';
  loadMarksViewModule().then(() => {
    if (appState.sheet && appState.sheet.type === 'course-att') renderSheet();
  });
  return '';
}

function renderMarksView(schedule) {
  if (!marksViewMod) {
    viewEl.innerHTML = '<div class="class-card"><p class="sheet-helper" style="margin:0">Loading Marks…</p></div>';
    loadMarksViewModule().then(() => {
      if (appState.activeTab === 'marks' && appState.schedule) {
        renderMarksView(appState.schedule);
      }
    });
    return;
  }
  const attState = attendanceStore.getState();
  const prefs = store.getState();
  viewEl.innerHTML = marksViewMod.renderMarksViewHtml({
    schedule,
    marksMap: attState.marks || {},
    gpaPlanner: prefs.gpaPlanner,
    escapeHtml,
    getCourseRailVar
  });
}

/* ==========================================================================
   Bottom Navigation Bar (Only Re-renders When Active Tab Changes)
   ========================================================================== */

function renderTabBar(force = false) {
  if (!force && appState.lastRenderedTab === appState.activeTab) return;
  appState.lastRenderedTab = appState.activeTab;

  const tabs = [
    { id: 'today', label: 'Today', iconName: 'today' },
    { id: 'week', label: 'Week', iconName: 'week' },
    { id: 'calendar', label: 'Calendar', iconName: 'calendar' },
    { id: 'courses', label: 'Courses', iconName: 'courses' },
    { id: 'marks', label: 'Marks', iconName: 'marks' },
    { id: 'friends', label: 'Friends', iconName: 'friends' }
  ];

  tabBarEl.innerHTML = tabs
    .map((t) => {
      const active = appState.activeTab === t.id;
      return `
        <button
          type="button"
          class="tab-btn"
          data-action="switch-tab"
          data-tab="${t.id}"
          aria-current="${active ? 'page' : 'false'}"
        >
          ${icon(t.iconName, 20)}
          <span>${t.label}</span>
        </button>
      `;
    })
    .join('');
}

/* ==========================================================================
   Bottom Sheets (Settings, Class Details, Venue Editor)
   ========================================================================== */

function openSheet(sheetConfig) {
  if (!appState.sheet && document.activeElement instanceof HTMLElement) {
    lastFocusedBeforeSheet = document.activeElement;
  }
  appState.sheet = sheetConfig;
  if (sheetConfig && sheetConfig.type === 'settings') {
    cloudSync.prewarm();
  }
  renderSheet();
  sheetDialogEl.inert = false;
  requestAnimationFrame(() => {
    sheetBackdropEl.classList.add('is-open');
    sheetBackdropEl.setAttribute('aria-hidden', 'false');
    sheetDialogEl.classList.add('is-open');
    sheetDialogEl.setAttribute('aria-hidden', 'false');

    const firstFocusable =
      sheetDialogEl.querySelector('input[type="text"]') ||
      sheetDialogEl.querySelector('.sheet-close');
    if (firstFocusable) firstFocusable.focus({ preventScroll: true });
  });
}

function closeSheet() {
  if (document.activeElement && sheetDialogEl.contains(document.activeElement)) {
    document.activeElement.blur();
  }
  appState.sheet = null;
  appState.resetConfirm = false;
  appState.backupMessage = '';
  sheetBackdropEl.classList.remove('is-open');
  sheetBackdropEl.setAttribute('aria-hidden', 'true');
  sheetDialogEl.classList.remove('is-open');
  sheetDialogEl.setAttribute('aria-hidden', 'true');
  sheetDialogEl.inert = true;
  if (lastFocusedBeforeSheet && lastFocusedBeforeSheet.isConnected) {
    try {
      lastFocusedBeforeSheet.focus({ preventScroll: true });
    } catch {
      // Ignore focus errors on detached/non-focusable elements
    }
  }
  lastFocusedBeforeSheet = null;
}

function renderSheet() {
  if (!appState.sheet || !appState.schedule) return;
  const prefs = store.getState();
  const attState = attendanceStore.getState();
  const clock = getClockNow(appState.schedule.meta.timezone, prefs.previewMinutes);
  const resolvedTheme = getResolvedTheme();
  const atmo = computeAtmosphere(clock.minutes, resolvedTheme);

  if (appState.sheet.type === 'settings') {
    const presets = [
      { min: 555, time: '9:15 AM', label: 'Morning' },
      { min: 750, time: '12:30 PM', label: 'Midday' },
      { min: 945, time: '3:45 PM', label: 'Afternoon' },
      { min: 1140, time: '7:00 PM', label: 'Evening' }
    ];

    const sliderValue = prefs.previewMinutes !== null ? prefs.previewMinutes : clock.minutes;
    const loggedSessions = Object.keys(attState.records || {}).length;

    sheetDialogEl.innerHTML = `
      <div class="sheet-grab" aria-hidden="true"></div>
      <div class="sheet-header">
        <h2 class="sheet-title" id="sheet-title">Settings</h2>
        <button type="button" class="sheet-close" data-action="close-sheet" aria-label="Close settings">
          ${icon('close', 18)}
        </button>
      </div>

      <div class="sheet-section">
        <div class="sheet-label">
          <span>Appearance</span>
          <span class="mono" style="font-size:var(--text-xs);color:var(--text-tertiary)">${escapeHtml(
            resolvedTheme === 'warm'
              ? `Warm · ${(prefs.warmTint || 'washi') === 'brass' ? 'Brass' : prefs.warmTint === 'botanical' ? 'Botanical' : 'Washi'}`
              : resolvedTheme === 'glass'
                ? 'Glass'
                : resolvedTheme === 'dark'
                  ? 'Dark'
                  : 'Light'
          )}</span>
        </div>
        <div class="segmented" role="group" aria-label="Theme mode">
          <button type="button" class="segmented-btn" data-action="set-theme" data-value="auto" aria-pressed="${
            prefs.theme === 'auto'
          }">Auto</button>
          <button type="button" class="segmented-btn" data-action="set-theme" data-value="light" aria-pressed="${
            prefs.theme === 'light'
          }">Light</button>
          <button type="button" class="segmented-btn" data-action="set-theme" data-value="dark" aria-pressed="${
            prefs.theme === 'dark'
          }">Dark</button>
          <button type="button" class="segmented-btn" data-action="set-theme" data-value="glass" aria-pressed="${
            prefs.theme === 'glass'
          }">Glass</button>
          <button type="button" class="segmented-btn" data-action="set-theme" data-value="warm" aria-pressed="${
            prefs.theme === 'warm'
          }">Warm</button>
        </div>
        ${
          prefs.theme === 'warm'
            ? `
              <div class="glass-tint-row" role="group" aria-label="Warm theme variant">
                <button type="button" class="glass-tint-btn" data-action="set-warm-tint" data-value="washi" aria-pressed="${
                  (prefs.warmTint || 'washi') === 'washi'
                }">
                  <span class="warm-swatch warm-swatch--washi" aria-hidden="true"></span>
                  <span>Washi</span>
                </button>
                <button type="button" class="glass-tint-btn" data-action="set-warm-tint" data-value="botanical" aria-pressed="${
                  prefs.warmTint === 'botanical'
                }">
                  <span class="warm-swatch warm-swatch--botanical" aria-hidden="true"></span>
                  <span>Botanical</span>
                </button>
                <button type="button" class="glass-tint-btn" data-action="set-warm-tint" data-value="brass" aria-pressed="${
                  prefs.warmTint === 'brass'
                }">
                  <span class="warm-swatch warm-swatch--brass" aria-hidden="true"></span>
                  <span>Brass</span>
                </button>
              </div>
            `
            : prefs.theme === 'glass'
              ? `
                <div class="glass-tint-row" role="group" aria-label="Glass tint variant">
                  <button type="button" class="glass-tint-btn" data-action="set-glass-tint" data-value="slate" aria-pressed="${
                    (prefs.glassTint || 'slate') === 'slate'
                  }">
                    <span class="glass-swatch glass-swatch--slate" aria-hidden="true"></span>
                    <span>Slate</span>
                  </button>
                  <button type="button" class="glass-tint-btn" data-action="set-glass-tint" data-value="indigo" aria-pressed="${
                    prefs.glassTint === 'indigo'
                  }">
                    <span class="glass-swatch glass-swatch--indigo" aria-hidden="true"></span>
                    <span>Indigo</span>
                  </button>
                  <button type="button" class="glass-tint-btn" data-action="set-glass-tint" data-value="mist" aria-pressed="${
                    prefs.glassTint === 'mist'
                  }">
                    <span class="glass-swatch glass-swatch--mist" aria-hidden="true"></span>
                    <span>Mist</span>
                  </button>
                </div>
              `
              : ''
        }
      </div>

      <div class="sheet-section">
        <div class="sheet-label">
          <span>Lab Batch</span>
          <span class="mono" style="font-size:var(--text-xs);color:var(--text-tertiary)">Mon &amp; Thu</span>
        </div>
        <div class="segmented segmented--stacked" role="group" aria-label="Lab batch preference">
          <button type="button" class="segmented-btn" data-action="set-lab" data-value="both" aria-pressed="${
            prefs.labBatch === 'both'
          }">Both Labs</button>
          <button type="button" class="segmented-btn" data-action="set-lab" data-value="mon-fpga" aria-pressed="${
            prefs.labBatch === 'mon-fpga'
          }">Mon: FPGA / Thu: Microwave</button>
          <button type="button" class="segmented-btn" data-action="set-lab" data-value="mon-mw" aria-pressed="${
            prefs.labBatch === 'mon-mw'
          }">Mon: Microwave / Thu: FPGA</button>
        </div>
        <p class="sheet-helper">Filters the split lab sessions on Monday and Thursday (1:00–3:00 PM).</p>
      </div>

      <div class="sheet-section">
        ${(() => {
          const authUi = getAuthDisplay(cloudSync.getStatus());
          return `
            <div class="sheet-label">
              <span>Cloud Sync (Firestore)</span>
              <span id="cloud-sync-badge" class="mono" style="font-size:var(--text-xs);color:${authUi.badgeColor}">${escapeHtml(
                authUi.badgeLabel
              )}</span>
            </div>
            ${
              authUi.isSignedIn
                ? `
                  <p class="sheet-helper" style="margin-top:0;margin-bottom:8px" role="status" aria-live="polite">
                    Signed in as <strong>${escapeHtml(authUi.accountLabel)}</strong> · <span id="cloud-sync-msg">${escapeHtml(
                      authUi.message
                    )}</span>
                  </p>
                  <div class="btn-row" style="margin-top:0">
                    <button type="button" class="btn-secondary" style="flex:1" data-action="cloud-sync-now">
                      ${icon('refresh', 15)}
                      <span>Sync Now</span>
                    </button>
                    <button type="button" class="btn-secondary" style="flex:1" data-action="cloud-sign-out">
                      <span>Sign Out</span>
                    </button>
                  </div>
                `
                : `
                  <button
                    type="button"
                    class="btn-primary btn-full"
                    data-action="cloud-sign-in"
                    ${authUi.isLoading ? 'disabled' : ''}
                  >
                    <span>${authUi.isLoading ? 'Signing in…' : 'Sign in with Google to Sync'}</span>
                  </button>
                  <p class="sheet-helper" role="status" aria-live="polite"><span id="cloud-sync-msg">${escapeHtml(
                    authUi.message
                  )}</span> · Syncs attendance, marks, notes &amp; theme in real time (Mumbai region).</p>
                `
            }
          `;
        })()}
      </div>

      <div class="sheet-section">
        ${(() => {
          const caps = getPushCapabilities();
          const pPrefs = prefs.pushPrefs || {
            enabled: false,
            nextClass: true,
            leadMinutes: 10,
            freeGap: true,
            bothFree: true,
            eodCheckIn: true,
            eodMode: 'after-last'
          };
          const workerUrl = prefs.pushWorkerUrl || DEFAULT_PUSH_WORKER_URL;
          const authUi = getAuthDisplay(cloudSync.getStatus());
          const isSignedIn = authUi.isSignedIn;
          const isActive = appState.pushSubscribed && pPrefs.enabled;
          const badgeText = caps.needsHomeScreen
            ? 'Home Screen'
            : isActive
              ? 'Active'
              : 'Off';
          const badgeColor = isActive ? 'var(--status-live)' : 'var(--text-tertiary)';

          return `
            <div class="sheet-label">
              <span>Push Notifications</span>
              <span class="mono" style="font-size:var(--text-xs);color:${badgeColor}">${escapeHtml(badgeText)}</span>
            </div>
            ${
              caps.needsHomeScreen
                ? `<p class="sheet-helper" style="margin-top:0">Open Timetable from your <strong>iPhone Home Screen</strong> icon to enable Lock Screen push notifications.</p>`
                : `
                  <div class="push-worker-row">
                    <input
                      type="url"
                      id="push-worker-url-input"
                      class="venue-input"
                      placeholder="https://timetable-push.your-name.workers.dev"
                      value="${escapeHtml(workerUrl)}"
                      autocomplete="off"
                      spellcheck="false"
                      aria-label="Cloudflare Worker URL"
                    >
                    <button type="button" class="btn-secondary" data-action="save-push-worker-url">Save</button>
                  </div>
                  ${
                    !isSignedIn
                      ? `
                        <button
                          type="button"
                          class="btn-primary btn-full"
                          data-action="cloud-sign-in"
                          style="margin-top:8px"
                          ${authUi.isLoading ? 'disabled' : ''}
                        >
                          <span>${authUi.isLoading ? 'Signing in…' : 'Sign in with Google to Enable Push'}</span>
                        </button>
                      `
                      : `
                        <div class="btn-row" style="margin-top:8px">
                          <button
                            type="button"
                            class="${isActive ? 'btn-secondary' : 'btn-primary'}"
                            style="flex:1"
                            data-action="toggle-push-sub"
                            ${appState.pushBusy ? 'disabled' : ''}
                          >
                            ${icon('clock', 15)}
                            <span>${
                              appState.pushBusy
                                ? 'Working…'
                                : isActive
                                  ? 'Disable Push'
                                  : 'Enable Push Notifications'
                            }</span>
                          </button>
                          <button
                            type="button"
                            class="btn-secondary"
                            data-action="send-test-push"
                            ${!isActive || appState.pushBusy ? 'disabled' : ''}
                          >
                            <span>Send Test</span>
                          </button>
                        </div>
                      `
                  }
                  <div class="push-toggle-grid" role="group" aria-label="Notification alert types">
                    <button type="button" class="push-chip" data-action="toggle-push-pref" data-key="nextClass" aria-pressed="${Boolean(pPrefs.nextClass)}">
                      <span>Next Class</span>
                    </button>
                    <button type="button" class="push-chip" data-action="toggle-push-pref" data-key="freeGap" aria-pressed="${Boolean(pPrefs.freeGap)}">
                      <span>Free Gaps</span>
                    </button>
                    <button type="button" class="push-chip" data-action="toggle-push-pref" data-key="bothFree" aria-pressed="${Boolean(pPrefs.bothFree)}">
                      <span>Both Free · Sanjana</span>
                    </button>
                    <button type="button" class="push-chip" data-action="toggle-push-pref" data-key="eodCheckIn" aria-pressed="${Boolean(pPrefs.eodCheckIn)}">
                      <span>End-of-Day Check-in</span>
                    </button>
                  </div>
                  <div class="push-subrow">
                    <div class="segmented" role="group" aria-label="Class heads-up lead time" style="flex:1">
                      <button type="button" class="segmented-btn" data-action="set-push-lead" data-value="5" aria-pressed="${pPrefs.leadMinutes === 5}">5 min</button>
                      <button type="button" class="segmented-btn" data-action="set-push-lead" data-value="10" aria-pressed="${pPrefs.leadMinutes !== 5}">10 min</button>
                    </div>
                    <div class="segmented" role="group" aria-label="End of day check-in time" style="flex:1">
                      <button type="button" class="segmented-btn" data-action="set-push-eod" data-value="after-last" aria-pressed="${pPrefs.eodMode !== 'fixed'}">After Last</button>
                      <button type="button" class="segmented-btn" data-action="set-push-eod" data-value="fixed" aria-pressed="${pPrefs.eodMode === 'fixed'}">5:15 PM</button>
                    </div>
                  </div>
                  ${
                    appState.pushMessage
                      ? `<p class="att-backup-note">${escapeHtml(appState.pushMessage)}</p>`
                      : '<p class="sheet-helper">Powered by Cloudflare Workers (5-min IST cron). Auto-skips holidays &amp; CIA days.</p>'
                  }
                `
            }
          `;
        })()}
      </div>

      <div class="sheet-section">
        <div class="sheet-label">
          <span>Backup &amp; Device Sync</span>
          <span class="mono" style="font-size:var(--text-xs);color:var(--text-tertiary)">${loggedSessions} logged</span>
        </div>
        <div class="btn-row" style="margin-top:0">
          <button type="button" class="btn-secondary" style="flex:1" data-action="export-att">
            ${icon('download', 15)}
            <span>Export JSON</span>
          </button>
          <button type="button" class="btn-secondary" style="flex:1" data-action="trigger-import-att">
            ${icon('upload', 15)}
            <span>Import</span>
          </button>
          <input type="file" id="att-import-file" class="sr-file-input" accept="application/json,.json">
        </div>
        <div class="btn-row">
          <button type="button" class="btn-secondary" style="flex:1" data-action="copy-sync-code">
            ${icon('copy', 15)}
            <span>Copy Sync Code</span>
          </button>
          <button type="button" class="btn-secondary" style="flex:1" data-action="paste-sync-code">
            ${icon('upload', 15)}
            <span>Paste Code</span>
          </button>
        </div>
        <div class="btn-row">
          <button type="button" class="btn-secondary btn-full" data-action="reset-att">
            ${icon('trash', 15)}
            <span>${appState.resetConfirm ? 'Tap again to confirm reset' : 'Reset Attendance Data'}</span>
          </button>
        </div>
        ${
          appState.backupMessage
            ? `<p class="att-backup-note">${escapeHtml(appState.backupMessage)}</p>`
            : '<p class="sheet-helper">Saved on this device. Use Sync Code to move attendance, marks &amp; notes between phone and laptop.</p>'
        }
      </div>

      <div class="sheet-section">
        <div class="sheet-label">
          <span>Preview Time of Day</span>
          <span class="mono" id="preview-readout" style="color:var(--accent)">${escapeHtml(
            formatMinutesTo12H(sliderValue)
          )} · ${escapeHtml(atmo.periodLabel)}</span>
        </div>
        <div class="time-slider-wrap">
          <input
            type="range"
            id="time-preview-slider"
            class="time-slider"
            min="0"
            max="1435"
            step="5"
            value="${sliderValue}"
            aria-label="Preview time of day"
          >
        </div>
        <div class="time-presets">
          ${presets
            .map(
              (p) => `
              <button
                type="button"
                class="time-preset-btn ${
                  prefs.previewMinutes === p.min ? 'time-preset-btn--active' : ''
                }"
                data-action="set-preview-time"
                data-minutes="${p.min}"
              >
                <span class="mono">${p.time}</span>
                <span class="time-preset-sub">${p.label}</span>
              </button>
            `
            )
            .join('')}
        </div>
        <div class="btn-row">
          <button
            type="button"
            class="btn-secondary btn-full"
            data-action="reset-live-time"
            ${prefs.previewMinutes === null ? 'disabled' : ''}
          >
            ${icon('rotateCcw', 15)}
            <span>Reset to Live Time</span>
          </button>
        </div>
      </div>

      <div class="sheet-section">
        <div class="sheet-label">
          <span>App Updates</span>
          <span class="mono" style="font-size:var(--text-xs);color:${
            appState.waitingSw ? 'var(--accent)' : 'var(--text-tertiary)'
          }">${escapeHtml(appState.waitingSw ? 'Update ready' : appState.swStatus)}</span>
        </div>
        <button
          type="button"
          class="btn-secondary btn-full"
          id="force-refresh-btn"
          data-action="force-refresh-app"
        >
          ${icon('refresh', 15)}
          <span>${appState.waitingSw ? 'Install Update & Refresh' : 'Refresh & Check for Updates'}</span>
        </button>
        <p class="sheet-helper">Fetches the latest deployed version and refreshes cached app files. Your attendance, notes, and theme stay safe.</p>
      </div>

      <div class="sheet-section">
        <div class="sheet-status-foot">
          <span>Section ${escapeHtml(appState.schedule.meta.section)}</span>
          <span>${escapeHtml(appState.swStatus)}</span>
        </div>
      </div>
    `;
    return;
  }

  if (appState.sheet.type === 'policy') {
    const bandsHtml = SASTRA_POLICY.bands
      .map(
        (b) => `
        <div class="policy-band-item">
          <span class="policy-band-range mono" style="color:${
            b.tone === 'live'
              ? 'var(--status-live)'
              : b.tone === 'warn'
                ? 'var(--status-warn)'
                : 'var(--cal-cia)'
          }">${escapeHtml(b.range)}</span>
          <span class="policy-band-desc">${escapeHtml(b.label)}</span>
        </div>
      `
      )
      .join('');

    sheetDialogEl.innerHTML = `
      <div class="sheet-grab" aria-hidden="true"></div>
      <div class="sheet-header">
        <h2 class="sheet-title" id="sheet-title">SASTRA Attendance Policy</h2>
        <button type="button" class="sheet-close" data-action="close-sheet" aria-label="Close policy">
          ${icon('close', 18)}
        </button>
      </div>
      <div class="sheet-section">
        <p class="sheet-helper" style="margin-top:0;margin-bottom:12px">
          Official SASTRA Deemed University Examination Regulations effective ${escapeHtml(
            SASTRA_POLICY.effectiveDate
          )} (source: sastra.edu).
        </p>
        <div class="policy-band-list">${bandsHtml}</div>
        <div class="policy-facts-box">
          <div class="policy-fact"><strong>CIA / ESE Weight:</strong> 50% Continuous Assessment + 50% End Semester (best 2 of 3 CIAs).</div>
          <div class="policy-fact"><strong>Arrear Formula:</strong> M = max(I + E, 2E) in supplementary exams.</div>
          <div class="policy-fact"><strong>Distinction &amp; Honours:</strong> CGPA ≥ 7.5 with all courses passed on first attempt.</div>
          <div class="policy-fact"><strong>Revaluation &amp; Copies:</strong> Apply within 72 hours of result declaration via SWI.</div>
        </div>
        <p class="sheet-helper" style="margin-top:12px">
          Attendance counting starts Monday, Jan 4, 2027 (Even Sem Day 1). Bunks left are calculated against all 75 Even Sem 2027 working days (including working Saturdays), minus classes marked Off.
        </p>
      </div>
    `;
    return;
  }

  if (appState.sheet.type === 'bunk-planner') {
    const plan = planDateRangeBunks(
      appState.plannerStart,
      appState.plannerEnd,
      appState.schedule,
      appState.calendar,
      attState,
      prefs.labBatch
    );
    const rowsHtml = plan.courses
      .filter((c) => c.skipHrs > 0)
      .map((c) => {
        const curStr = c.currentPct === null ? '—' : `${c.currentPct.toFixed(1)}%`;
        const projStr = c.projectedPct === null ? '—' : `${c.projectedPct.toFixed(1)}%`;
        const toneCls = c.meetsTarget
          ? 'att-band-pill--live'
          : c.projectedPct < 65
            ? 'att-band-pill--danger'
            : 'att-band-pill--warn';
        const pctToneCls = c.meetsTarget
          ? ''
          : c.projectedPct < 65
            ? ' planner-pct--danger'
            : ' planner-pct--warn';
        return `
          <div class="planner-row">
            <div class="planner-course">
              <span class="class-code mono">${escapeHtml(c.code)}</span>
              <span class="planner-sub">${escapeHtml(c.title)} · skip ${c.skipHrs}h</span>
            </div>
            <div class="planner-impact">
              <span class="mono planner-pct${pctToneCls}">${escapeHtml(curStr)} → ${escapeHtml(projStr)}</span>
              <span class="att-band-pill ${toneCls}">${escapeHtml(c.band.shortLabel)}</span>
            </div>
          </div>
        `;
      })
      .join('');

    sheetDialogEl.innerHTML = `
      <div class="sheet-grab" aria-hidden="true"></div>
      <div class="sheet-header">
        <h2 class="sheet-title" id="sheet-title">Trip &amp; Fest Bunk Planner</h2>
        <button type="button" class="sheet-close" data-action="close-sheet" aria-label="Close bunk planner">
          ${icon('close', 18)}
        </button>
      </div>
      <div class="sheet-section">
        <div class="planner-presets">
          <button type="button" class="att-mini-btn" data-action="planner-preset" data-start="2027-01-13" data-end="2027-01-18">Pongal Bridge</button>
          <button type="button" class="att-mini-btn" data-action="planner-preset" data-start="2027-02-18" data-end="2027-02-19">2-Day Leave</button>
          <button type="button" class="att-mini-btn" data-action="planner-preset" data-start="2027-03-22" data-end="2027-03-24">3-Day Break</button>
        </div>
        <div class="baseline-grid" style="margin-top:10px">
          <label class="baseline-field">
            <span>From Date</span>
            <input type="date" id="planner-start" class="text-input mono" min="2027-01-04" max="2027-04-23" value="${escapeHtml(
              appState.plannerStart
            )}">
          </label>
          <label class="baseline-field">
            <span>To Date</span>
            <input type="date" id="planner-end" class="text-input mono" min="2027-01-04" max="2027-04-23" value="${escapeHtml(
              appState.plannerEnd
            )}">
          </label>
        </div>
        <p class="sheet-helper">${plan.workingDays} working day${
          plan.workingDays === 1 ? '' : 's'
        } in selected range (Even Sem holidays &amp; Sundays skipped automatically).</p>
      </div>
      <div class="sheet-section">
        <div class="planner-list">
          ${rowsHtml || '<p class="sheet-helper" style="margin-top:0">No regular classes fall in this date range.</p>'}
        </div>
      </div>
    `;
    return;
  }

  if (appState.sheet.type === 'course-att') {
    const code = appState.sheet.code;
    const course = appState.schedule.courses[code];
    if (!course) return;
    const stats = computeCourseAttendance(
      code,
      appState.schedule,
      appState.calendar,
      attState,
      prefs.labBatch
    );
    const pctStr = stats.pct === null ? 'Not marked' : `${stats.pct.toFixed(1)}%`;
    const bunks75Text = stats.isLab
      ? `${Math.max(0, Math.floor(stats.semesterBunksLeft75 / 2))} labs (${Math.max(
          0,
          stats.semesterBunksLeft75
        )} hr)`
      : `${Math.max(0, stats.semesterBunksLeft75)} hr`;
    const bunksTargetText = stats.isLab
      ? `${Math.max(0, Math.floor(stats.semesterBunksLeft / 2))} labs (${Math.max(
          0,
          stats.semesterBunksLeft
        )} hr)`
      : `${Math.max(0, stats.semesterBunksLeft)} hr`;

    const emptyLogMsg = !isAttendanceDateAllowed(clock.isoDate)
      ? 'Attendance counting starts Mon, Jan 4, 2027 (Even Sem Day 1).'
      : 'No sessions marked yet. Use Present / Absent / Off on the Today tab.';

    const logsHtml =
      stats.logs.length > 0
        ? stats.logs
            .map((log) => {
              const statusLbl =
                log.status === 'present' ? 'Present' : log.status === 'absent' ? 'Absent' : 'Off';
              const statusColor =
                log.status === 'present'
                  ? 'var(--status-live)'
                  : log.status === 'absent'
                    ? 'var(--cal-cia)'
                    : 'var(--text-tertiary)';
              return `
                <div class="att-log-item">
                  <span class="mono">${escapeHtml(formatIsoDateShort(log.isoDate))} · ${log.hours}h</span>
                  <span style="font-weight:650;color:${statusColor}">${statusLbl}</span>
                  <button
                    type="button"
                    class="att-log-del"
                    data-action="delete-att-log"
                    data-key="${escapeHtml(log.key)}"
                    aria-label="Remove attendance record for ${escapeHtml(log.isoDate)}"
                  >
                    ${icon('trash', 14)}
                  </button>
                </div>
              `;
            })
            .join('')
        : `<p class="sheet-helper" style="margin-top:0">${escapeHtml(emptyLogMsg)}</p>`;

    const sim = simulateCourseAttendance(stats, appState.simSkip, appState.simAttend);
    const simPctStr = sim.pct === null ? '—' : `${sim.pct.toFixed(1)}%`;
    const simToneCls = sim.meetsTarget
      ? 'att-band-pill att-band-pill--live'
      : sim.pct < 65
        ? 'att-band-pill att-band-pill--danger'
        : 'att-band-pill att-band-pill--warn';
    const marks = (attState.marks && attState.marks[code]) || {
      cia1: '',
      cia2: '',
      cia3: '',
      internal: ''
    };
    const isLabCourse = course.type === 'lab';
    const marksCalc = computeCourseInternal(marks, isLabCourse);
    const totalInternal = marksCalc.totalOutOf50;
    const notesList = (attState.notes && attState.notes[code]) || [];
    const notesHtml =
      notesList.length > 0
        ? notesList
            .map(
              (n) => `
              <div class="note-item ${n.done ? 'note-item--done' : ''}">
                <button
                  type="button"
                  class="note-check-btn"
                  data-action="toggle-note"
                  data-course="${escapeHtml(code)}"
                  data-id="${escapeHtml(n.id)}"
                  aria-pressed="${n.done}"
                  aria-label="Mark ${escapeHtml(n.text)} as ${n.done ? 'incomplete' : 'complete'}"
                >
                  ${n.done ? icon('check', 12) : ''}
                </button>
                <span class="note-text">${escapeHtml(n.text)}</span>
                <button
                  type="button"
                  class="att-log-del"
                  data-action="delete-note"
                  data-course="${escapeHtml(code)}"
                  data-id="${escapeHtml(n.id)}"
                  aria-label="Delete task ${escapeHtml(n.text)}"
                >
                  ${icon('trash', 14)}
                </button>
              </div>
            `
            )
            .join('')
        : '<p class="sheet-helper" style="margin-top:0">No reminders yet (lab records, viva dates, assignments).</p>';

    sheetDialogEl.innerHTML = `
      <div class="sheet-grab" aria-hidden="true"></div>
      <div class="sheet-header">
        <h2 class="sheet-title" id="sheet-title">${escapeHtml(course.shortTitle)} · ${escapeHtml(code)}</h2>
        <button type="button" class="sheet-close" data-action="close-sheet" aria-label="Close course attendance">
          ${icon('close', 18)}
        </button>
      </div>

      <div class="sheet-section">
        <div class="detail-rows">
          <div class="detail-row">
            <span class="detail-key">Current Attendance</span>
            <span class="detail-val mono">${escapeHtml(pctStr)} (${stats.attended}/${stats.conducted} hr)</span>
          </div>
          <div class="detail-row">
            <span class="detail-key">SASTRA Band</span>
            <span class="detail-val">${escapeHtml(stats.band.label)}</span>
          </div>
          <div class="detail-row">
            <span class="detail-key">Even Sem Total</span>
            <span class="detail-val mono">${stats.semesterTotal} hr${
      stats.cancelled > 0 ? ` (${stats.cancelled}h off)` : ''
    }</span>
          </div>
          <div class="detail-row">
            <span class="detail-key">Bunks Left (${stats.targetPct}% Target)</span>
            <span class="detail-val mono">${escapeHtml(bunksTargetText)}</span>
          </div>
          ${
            stats.targetPct !== 75
              ? `<div class="detail-row">
                  <span class="detail-key">Bunks Left (75% Min)</span>
                  <span class="detail-val mono">${escapeHtml(bunks75Text)}</span>
                </div>`
              : ''
          }
          <div class="detail-row">
            <span class="detail-key">Max Possible Final %</span>
            <span class="detail-val mono">${stats.maxPossiblePct.toFixed(1)}%</span>
          </div>
        </div>
      </div>

      <div class="sheet-section">
        <div class="sheet-label">
          <span>What-If Bunk Simulator</span>
          <span class="${simToneCls} mono">${escapeHtml(simPctStr)}</span>
        </div>
        <div class="sim-grid">
          <div class="sim-stepper">
            <span class="sim-lbl">Skip next</span>
            <div class="sim-controls">
              <button type="button" class="att-step-btn" data-action="sim-step" data-field="skip" data-delta="-1" aria-label="Decrease skipped hours">${icon('minus', 14)}</button>
              <span class="sim-val mono">${appState.simSkip}h</span>
              <button type="button" class="att-step-btn" data-action="sim-step" data-field="skip" data-delta="1" aria-label="Increase skipped hours">${icon('plus', 14)}</button>
            </div>
          </div>
          <div class="sim-stepper">
            <span class="sim-lbl">Attend next</span>
            <div class="sim-controls">
              <button type="button" class="att-step-btn" data-action="sim-step" data-field="attend" data-delta="-1" aria-label="Decrease attended hours">${icon('minus', 14)}</button>
              <span class="sim-val mono">${appState.simAttend}h</span>
              <button type="button" class="att-step-btn" data-action="sim-step" data-field="attend" data-delta="1" aria-label="Increase attended hours">${icon('plus', 14)}</button>
            </div>
          </div>
        </div>
        <div class="sim-foot">
          <span class="sheet-helper" style="margin:0">${escapeHtml(
            sim.conducted > 0
              ? `Projected: ${sim.attended}/${sim.conducted} hr · ${sim.band.shortLabel}`
              : 'Tap + to test skipping or attending classes'
          )}</span>
          ${
            appState.simSkip > 0 || appState.simAttend > 0
              ? '<button type="button" class="att-mini-btn" data-action="sim-reset">Reset</button>'
              : ''
          }
        </div>
      </div>

      <form id="marks-form" data-course="${escapeHtml(code)}">
        <div class="sheet-section">
          <div class="sheet-label">
            <span>CIA Marks Tracker</span>
            <span class="mono" style="font-size:var(--text-xs);color:var(--text-tertiary)">${
              totalInternal !== null ? `${totalInternal.toFixed(1)} / 50` : 'Out of 50'
            }</span>
          </div>
          ${
            isLabCourse
              ? `
                <div class="marks-grid marks-grid--lab">
                  <label class="baseline-field">
                    <span>Lab Internal <small>/50</small></span>
                    <input type="number" step="0.5" min="0" max="50" id="mark-internal" class="text-input mono" placeholder="0–50" value="${
                      marks.internal === null || marks.internal === '' ? '' : marks.internal
                    }">
                  </label>
                </div>
              `
              : `
                <div class="marks-grid">
                  <label class="baseline-field">
                    <span>CIA 1 <small>/50</small></span>
                    <input type="number" step="0.5" min="0" max="50" id="mark-cia1" class="text-input mono" placeholder="—" value="${
                      marks.cia1 === null || marks.cia1 === '' ? '' : marks.cia1
                    }">
                  </label>
                  <label class="baseline-field">
                    <span>CIA 2 <small>/50</small></span>
                    <input type="number" step="0.5" min="0" max="50" id="mark-cia2" class="text-input mono" placeholder="—" value="${
                      marks.cia2 === null || marks.cia2 === '' ? '' : marks.cia2
                    }">
                  </label>
                  <label class="baseline-field">
                    <span>CIA 3 <small>/50</small></span>
                    <input type="number" step="0.5" min="0" max="50" id="mark-cia3" class="text-input mono" placeholder="—" value="${
                      marks.cia3 === null || marks.cia3 === '' ? '' : marks.cia3
                    }">
                  </label>
                  <label class="baseline-field">
                    <span>Internal <small>/10</small></span>
                    <input type="number" step="0.5" min="0" max="10" id="mark-internal" class="text-input mono" placeholder="—" value="${
                      marks.internal === null || marks.internal === '' ? '' : marks.internal
                    }">
                  </label>
                </div>
              `
          }
          <div class="btn-row">
            <button type="submit" class="btn-secondary btn-full">Save Marks</button>
          </div>
          ${renderEseTargetPanelHtml(marksCalc)}
        </div>
      </form>

      <div class="sheet-section">
        <div class="sheet-label">
          <span>Quick Checklist</span>
          <span class="mono" style="font-size:var(--text-xs);color:var(--text-tertiary)">${notesList.length}</span>
        </div>
        <form id="note-form" class="note-form" data-course="${escapeHtml(code)}">
          <input type="text" id="note-input" class="text-input" maxlength="80" placeholder="e.g., Lab record due Fri" autocomplete="off">
          <button type="submit" class="btn-secondary" style="flex-shrink:0;padding:0 14px">${icon('plus', 15)}</button>
        </form>
        <div class="note-list">${notesHtml}</div>
      </div>

      <form id="baseline-form" data-course="${escapeHtml(code)}">
        <div class="sheet-section">
          <div class="sheet-label">
            <span>Prior / ERP Adjustment (Optional)</span>
          </div>
          <div class="baseline-grid">
            <label class="baseline-field">
              <span>Prior Attended (hrs)</span>
              <input
                type="number"
                min="0"
                max="300"
                id="baseline-attended"
                class="text-input mono"
                value="${stats.baseline.attended}"
              >
            </label>
            <label class="baseline-field">
              <span>Prior Conducted (hrs)</span>
              <input
                type="number"
                min="0"
                max="300"
                id="baseline-conducted"
                class="text-input mono"
                value="${stats.baseline.conducted}"
              >
            </label>
          </div>
          <p class="sheet-helper">Use this if you started mid-semester to match SASTRA ERP counts.</p>
          <div class="btn-row">
            <button type="submit" class="btn-primary">Save Adjustment</button>
          </div>
        </div>
      </form>

      <div class="sheet-section">
        <div class="sheet-label">
          <span>Marked Sessions</span>
          <span class="mono" style="font-size:var(--text-xs);color:var(--text-tertiary)">${
            stats.logs.length
          }</span>
        </div>
        <div class="att-log-list">${logsHtml}</div>
      </div>
    `;
    return;
  }

  if (appState.sheet.type === 'venue') {
    const course = appState.schedule.courses[appState.sheet.code];
    if (!course) return;
    const customVal = prefs.customVenues[course.code] || '';

    sheetDialogEl.innerHTML = `
      <div class="sheet-grab" aria-hidden="true"></div>
      <div class="sheet-header">
        <h2 class="sheet-title" id="sheet-title">Edit Venue · ${escapeHtml(course.code)}</h2>
        <button type="button" class="sheet-close" data-action="close-sheet" aria-label="Close venue editor">
          ${icon('close', 18)}
        </button>
      </div>

      <form id="venue-form" data-course="${escapeHtml(course.code)}">
        <div class="sheet-section">
          <div class="sheet-label">
            <span>${escapeHtml(course.title)}</span>
          </div>
          <input
            type="text"
            class="text-input"
            id="venue-input"
            maxlength="48"
            value="${escapeHtml(customVal)}"
            placeholder="e.g., VV214 or Lab Room 3"
            autocomplete="off"
          >
          <p class="sheet-helper">Default venue: ${escapeHtml(course.venue)}. Saved locally on this device.</p>
          <div class="btn-row">
            ${
              customVal
                ? `<button type="button" class="btn-secondary" data-action="reset-venue" data-course="${escapeHtml(
                    course.code
                  )}">Reset</button>`
                : ''
            }
            <button type="submit" class="btn-primary">Save Venue</button>
          </div>
        </div>
      </form>
    `;
    return;
  }

  if (appState.sheet.type === 'detail') {
    const { dayKey, courses, isSplitLab, start, end } = appState.sheet.cell;
    const blocksHtml = courses
      .map((code) => {
        const c = appState.schedule.courses[code];
        const railVar = getCourseRailVar(code);
        return `
          <div class="sheet-section">
            <div class="detail-rows">
              <div class="detail-row">
                <span class="detail-key">Course</span>
                <span class="detail-val">${escapeHtml(c.title)}</span>
              </div>
              <div class="detail-row">
                <span class="detail-key">Code</span>
                <span class="detail-val mono" style="color:${railVar}">${escapeHtml(code)}</span>
              </div>
              <div class="detail-row">
                <span class="detail-key">Faculty</span>
                <span class="detail-val">${escapeHtml(c.faculty)}</span>
              </div>
              <div class="detail-row">
                <span class="detail-key">Venue</span>
                <span class="detail-val">${renderVenuePillHtml(c)}</span>
              </div>
            </div>
          </div>
        `;
      })
      .join('');

    sheetDialogEl.innerHTML = `
      <div class="sheet-grab" aria-hidden="true"></div>
      <div class="sheet-header">
        <h2 class="sheet-title" id="sheet-title">${escapeHtml(
          isSplitLab ? 'Split Lab Details' : appState.schedule.courses[courses[0]].shortTitle
        )}</h2>
        <button type="button" class="sheet-close" data-action="close-sheet" aria-label="Close class details">
          ${icon('close', 18)}
        </button>
      </div>
      <div class="sheet-section">
        <div class="detail-rows">
          <div class="detail-row">
            <span class="detail-key">Schedule</span>
            <span class="detail-val mono">${escapeHtml(getDayLabel(dayKey))} · ${escapeHtml(
      formatTimeRange12H(start, end)
    )}</span>
          </div>
        </div>
      </div>
      ${blocksHtml}
    `;
    return;
  }

  if (appState.sheet.type === 'cal-day' && appState.calendar) {
    const iso = appState.sheet.iso;
    const entry = getCalendarDay(appState.calendar, iso);
    const fullDate = formatIsoDateFull(iso);
    const sem = entry && entry.sem ? appState.calendar.semesters[entry.sem] : null;
    const rows = [];

    if (sem) {
      rows.push(`
        <div class="detail-row">
          <span class="detail-key">Semester</span>
          <span class="detail-val">${escapeHtml(sem.label)}</span>
        </div>
      `);
    }

    let statusLabel = 'Non-working / Weekend';
    if (entry) {
      if (typeof entry.wd === 'number') {
        statusLabel = `Working Day ${entry.wd} of ${sem ? sem.totalWorkingDays : 84}`;
      } else if (entry.type === 'cia') {
        statusLabel = `${entry.label} (Assessment)`;
      } else if (entry.type === 'holiday') {
        statusLabel = `Holiday · ${entry.label}`;
      } else if (entry.type === 'fest') {
        statusLabel = `Campus Fest · ${entry.label}`;
      } else if (entry.type === 'exam') {
        statusLabel = `Exam · ${entry.label}`;
      } else if (entry.type === 'event') {
        statusLabel = entry.label;
      }
    }

    rows.push(`
      <div class="detail-row">
        <span class="detail-key">Status</span>
        <span class="detail-val">${escapeHtml(statusLabel)}</span>
      </div>
    `);

    if (entry && entry.follows) {
      rows.push(`
        <div class="detail-row">
          <span class="detail-key">Timetable Order</span>
          <span class="detail-val">Follows ${escapeHtml(getDayLabel(entry.follows))}</span>
        </div>
      `);
    }

    if (entry && entry.event) {
      rows.push(`
        <div class="detail-row">
          <span class="detail-key">Note / Event</span>
          <span class="detail-val">${escapeHtml(entry.event)}</span>
        </div>
      `);
    }

    const dow = new Date(`${iso}T00:00:00Z`).getUTCDay();
    const jumpDayKey =
      entry && entry.follows
        ? entry.follows
        : entry && typeof entry.wd === 'number' && dow >= 1 && dow <= 5
          ? WEEKDAYS[dow - 1]
          : null;

    const jumpBtnHtml = jumpDayKey
      ? `
        <div class="btn-row">
          <button
            type="button"
            class="btn-primary"
            data-action="jump-day-from-sheet"
            data-day="${escapeHtml(jumpDayKey)}"
            data-iso="${escapeHtml(iso)}"
          >
            <span>Open ${escapeHtml(formatIsoDateShort(iso))} (${escapeHtml(getDayLabel(jumpDayKey))})</span>
            ${icon('arrowRight', 15)}
          </button>
        </div>
      `
      : '';

    sheetDialogEl.innerHTML = `
      <div class="sheet-grab" aria-hidden="true"></div>
      <div class="sheet-header">
        <h2 class="sheet-title" id="sheet-title">${escapeHtml(formatIsoDateShort(iso))}</h2>
        <button type="button" class="sheet-close" data-action="close-sheet" aria-label="Close date details">
          ${icon('close', 18)}
        </button>
      </div>
      <div class="sheet-section">
        <div class="detail-rows">
          <div class="detail-row">
            <span class="detail-key">Date</span>
            <span class="detail-val">${escapeHtml(fullDate)}</span>
          </div>
          ${rows.join('')}
        </div>
        ${jumpBtnHtml}
      </div>
    `;
    return;
  }

  if (appState.sheet.type === 'unmarked-days') {
    const unmarkedDays = getUnmarkedWorkingDays(appState.calendar, attState, clock.isoDate);
    const listHtml =
      unmarkedDays.length === 0
        ? `<p class="sheet-helper" style="margin-top:0">All caught up — no unmarked working days!</p>`
        : unmarkedDays
            .slice()
            .reverse()
            .map((iso) => {
              const entry = getCalendarDay(appState.calendar, iso);
              const dayKey = resolveWeekdayForIso(iso);
              const dayLabel = dayKey ? getDayLabel(dayKey).slice(0, 3) : '';
              const followsNote =
                entry && entry.follows ? ` · Follows ${getDayLabel(entry.follows).slice(0, 3)}` : '';
              const wdNote = entry && typeof entry.wd === 'number' ? `Day ${entry.wd}` : '';
              const metaStr = [wdNote, dayLabel + followsNote].filter(Boolean).join(' · ');
              return `
                <div class="unmarked-row">
                  <div class="unmarked-row-info">
                    <strong class="mono">${escapeHtml(formatIsoDateShort(iso))}</strong>
                    <span class="unmarked-row-meta">${escapeHtml(metaStr)}</span>
                  </div>
                  <div class="unmarked-row-actions">
                    ${
                      dayKey
                        ? `
                          <button
                            type="button"
                            class="att-mini-btn att-mini-btn--live"
                            data-action="mark-day-bulk"
                            data-iso="${escapeHtml(iso)}"
                            data-day="${escapeHtml(dayKey)}"
                            data-status="present"
                          >Present</button>
                          <button
                            type="button"
                            class="att-mini-btn att-mini-btn--danger"
                            data-action="mark-day-bulk"
                            data-iso="${escapeHtml(iso)}"
                            data-day="${escapeHtml(dayKey)}"
                            data-status="absent"
                          >Absent</button>
                        `
                        : ''
                    }
                    <button
                      type="button"
                      class="att-mini-btn"
                      data-action="jump-iso"
                      data-iso="${escapeHtml(iso)}"
                    >Open</button>
                  </div>
                </div>
              `;
            })
            .join('');

    sheetDialogEl.innerHTML = `
      <div class="sheet-grab" aria-hidden="true"></div>
      <div class="sheet-header">
        <h2 class="sheet-title" id="sheet-title">Unmarked Days (${unmarkedDays.length})</h2>
        <button type="button" class="sheet-close" data-action="close-sheet" aria-label="Close unmarked days">
          ${icon('close', 18)}
        </button>
      </div>
      <div class="sheet-section">
        <p class="sheet-helper" style="margin-top:0;margin-bottom:10px">Mark missed past working days in 1 tap, or open a day to mark individual classes.</p>
        <div class="unmarked-list">${listHtml}</div>
      </div>
    `;
  }
}

/* ==========================================================================
   Full Render Pipeline & Minute-Aligned Live Tick
   ========================================================================== */

function renderApp() {
  if (!appState.schedule) return;
  const prefs = store.getState();
  const clock = getClockNow(appState.schedule.meta.timezone, prefs.previewMinutes);
  appState.lastLiveMinuteKey = `${clock.dayKey}:${clock.minutes}`;

  if (!appState.selectedDate) {
    appState.selectedDate = clock.isoDate;
  }

  if (!appState.selectedDay) {
    const calDay = getCalendarDay(appState.calendar, clock.isoDate);
    if (calDay && calDay.follows && WEEKDAYS.includes(calDay.follows)) {
      appState.selectedDay = calDay.follows;
    } else {
      appState.selectedDay = clock.isWeekend ? 'mon' : clock.dayKey;
    }
  }

  const { atmo } = applyThemeAndAtmosphere(clock);
  renderHeader(appState.schedule, clock, atmo);
  renderTabBar();

  if (appState.activeTab === 'today') {
    renderTodayView(appState.schedule, clock);
  } else if (appState.activeTab === 'week') {
    renderWeekView(appState.schedule, clock);
  } else if (appState.activeTab === 'calendar') {
    renderCalendarView(appState.calendar, clock);
  } else if (appState.activeTab === 'marks') {
    renderMarksView(appState.schedule);
  } else if (appState.activeTab === 'friends') {
    renderFriendsView(appState.schedule, clock);
  } else {
    renderCoursesView(appState.schedule, clock);
  }

  if (appState.sheet && appState.sheet.type === 'settings') {
    const readout = document.getElementById('preview-readout');
    if (readout) {
      readout.textContent = `${clock.timeLabel} · ${atmo.periodLabel}`;
    }
  }
}

function stopMinuteTick() {
  if (appState.liveTimerId !== null) {
    window.clearTimeout(appState.liveTimerId);
    appState.liveTimerId = null;
  }
}

function scheduleNextMinuteTick() {
  stopMinuteTick();
  if (!appState.schedule || document.visibilityState === 'hidden') return;

  const clock = getClockNow(appState.schedule.meta.timezone, null);
  // Wake up cleanly 250ms after the next minute boundary (zero wasted 15s repaints)
  const msUntilNextMinute = Math.max(1000, (60 - clock.seconds) * 1000 + 250);

  appState.liveTimerId = window.setTimeout(() => {
    if (store.getState().previewMinutes === null && document.visibilityState === 'visible') {
      const nextClock = getClockNow(appState.schedule.meta.timezone, null);
      const nextKey = `${nextClock.dayKey}:${nextClock.minutes}`;
      if (nextKey !== appState.lastLiveMinuteKey) {
        const dayRolledOver =
          !appState.lastLiveMinuteKey || !appState.lastLiveMinuteKey.startsWith(`${nextClock.dayKey}:`);
        appState.lastLiveMinuteKey = nextKey;
        if (appState.activeTab === 'today' || dayRolledOver) {
          renderApp();
        } else {
          const { atmo } = applyThemeAndAtmosphere(nextClock);
          renderHeader(appState.schedule, nextClock, atmo);
        }
      }
    }
    scheduleNextMinuteTick();
  }, msUntilNextMinute);
}

/* ==========================================================================
   Event Delegation
   ========================================================================== */

function resolveWeekdayForIso(isoDate) {
  const calDay = getCalendarDay(appState.calendar, isoDate);
  if (calDay && calDay.follows && WEEKDAYS.includes(calDay.follows)) {
    return calDay.follows;
  }
  const dow = new Date(`${isoDate}T00:00:00Z`).getUTCDay();
  if (dow >= 1 && dow <= 5) return WEEKDAYS[dow - 1];
  return appState.selectedDay || 'mon';
}

document.addEventListener('click', (event) => {
  const target = event.target.closest('[data-action]');
  if (!target) return;

  const action = target.dataset.action;

  if (action === 'switch-tab') {
    const nextTab = target.dataset.tab;
    if (nextTab && VALID_TABS.has(nextTab) && nextTab !== appState.activeTab) {
      withViewTransition(() => {
        appState.activeTab = nextTab;
        if (nextTab === 'friends') {
          appState.friendDay = null; // Auto-sync to today's day whenever opening Friends' Timetable
        }
        renderApp();
        window.scrollTo({ top: 0, behavior: 'instant' });
      });
    }
    return;
  }

  if (action === 'select-friend') {
    const friendId = target.dataset.friend;
    if (friendId && appState.friends.some((f) => f.id === friendId) && friendId !== appState.selectedFriendId) {
      appState.selectedFriendId = friendId;
      renderApp();
    }
    return;
  }

  if (action === 'select-friend-day') {
    const day = target.dataset.day;
    if (WEEKDAYS.includes(day)) {
      appState.friendDay = day;
      renderApp();
    }
    return;
  }

  if (action === 'set-friend-view') {
    const mode = target.dataset.mode;
    if ((mode === 'day' || mode === 'week') && mode !== appState.friendViewMode) {
      appState.friendViewMode = mode;
      renderApp();
    }
    return;
  }

  if (action === 'select-day' || action === 'jump-day') {
    const day = target.dataset.day;
    if (WEEKDAYS.includes(day)) {
      const baseIso = appState.selectedDate || getClockNow(appState.schedule.meta.timezone).isoDate;
      appState.selectedDay = day;
      appState.selectedDate = getWeekdayIsoInWeek(baseIso, day);
      renderApp();
    }
    return;
  }

  if (action === 'step-date') {
    const delta = Number(target.dataset.delta);
    if (delta === -1 || delta === 1) {
      const curIso = appState.selectedDate || getClockNow(appState.schedule.meta.timezone).isoDate;
      if (delta === -1 && curIso <= SEMESTER_START_ISO) return;
      const nextIso = shiftIsoDate(curIso, delta);
      appState.selectedDate = nextIso;
      appState.selectedDay = resolveWeekdayForIso(nextIso);
      renderApp();
    }
    return;
  }

  if (action === 'jump-sem-start') {
    appState.selectedDate = SEMESTER_START_ISO;
    appState.selectedDay = resolveWeekdayForIso(SEMESTER_START_ISO);
    renderApp();
    return;
  }

  if (action === 'jump-iso') {
    const iso = target.dataset.iso;
    if (iso && SAFE_ISO_RE.test(iso)) {
      appState.selectedDate = iso;
      appState.selectedDay = resolveWeekdayForIso(iso);
      appState.activeTab = 'today';
      renderApp();
      window.scrollTo({ top: 0, behavior: 'instant' });
    }
    return;
  }

  if (action === 'reset-date-today') {
    const clock = getClockNow(appState.schedule.meta.timezone, store.getState().previewMinutes);
    appState.selectedDate = clock.isoDate;
    appState.selectedDay = resolveWeekdayForIso(clock.isoDate);
    renderApp();
    return;
  }

  if (action === 'mark-att') {
    const { iso, course, slots, hours, status } = target.dataset;
    if (
      iso &&
      isAttendanceDateAllowed(iso) &&
      course &&
      SAFE_CODE_RE.test(course) &&
      slots &&
      status
    ) {
      const result = attendanceStore.toggleMark(iso, course, slots, status, Number(hours) || 1);
      if (result) {
        appState.lastSingleUndo = { key: result.key, prev: result.prev };
        const labelMap = {
          present: 'Present',
          absent: 'Absent',
          od: 'OD / Medical',
          cancelled: 'Off'
        };
        const msg = result.next
          ? `${course} marked ${labelMap[result.next.status] || result.next.status}`
          : `${course} mark cleared`;
        showToast(msg, { actionLabel: 'Undo', action: 'undo-single-mark' });
      }
    }
    return;
  }

  if (action === 'undo-single-mark') {
    if (appState.lastSingleUndo) {
      attendanceStore.restoreRecord(appState.lastSingleUndo.key, appState.lastSingleUndo.prev);
      appState.lastSingleUndo = null;
      showToast('Undone');
    } else {
      hideToast();
    }
    return;
  }

  if (action === 'open-unmarked-drawer') {
    openSheet({ type: 'unmarked-days' });
    return;
  }

  if (action === 'mark-day-bulk' || action === 'mark-all-present') {
    const { iso, day } = target.dataset;
    const bulkStatus = target.dataset.status || 'present';
    if (iso && isAttendanceDateAllowed(iso) && WEEKDAYS.includes(day)) {
      const { classes } = buildDayTimeline(appState.schedule, day, store.getState().labBatch);
      const entries = [];
      for (const block of classes) {
        const hrs = block.slotIds.length;
        if (block.isSplitLab) {
          // Only skip split labs if user hasn't picked their batch yet
          continue;
        }
        entries.push({
          isoDate: iso,
          courseCode: block.courses[0],
          slotIds: block.slotIds,
          status: bulkStatus,
          hours: hrs
        });
      }
      appState.lastBulkUndo = { ...(attendanceStore.getState().records || {}) };
      attendanceStore.markMany(entries);
      if (appState.sheet && appState.sheet.type === 'unmarked-days') {
        renderSheet();
      }
      const msg =
        bulkStatus === 'present'
          ? 'Marked day as Present'
          : bulkStatus === 'cancelled'
            ? 'Marked day as Off'
            : 'Marked day as Absent';
      showToast(msg, { actionLabel: 'Undo', action: 'undo-bulk' });
    }
    return;
  }

  if (action === 'undo-bulk') {
    if (appState.lastBulkUndo) {
      attendanceStore.restoreRecordsSnapshot(appState.lastBulkUndo);
      appState.lastBulkUndo = null;
      if (appState.sheet && appState.sheet.type === 'unmarked-days') {
        renderSheet();
      }
      showToast('Undone');
    } else {
      hideToast();
    }
    return;
  }

  if (action === 'open-bunk-planner') {
    openSheet({ type: 'bunk-planner' });
    return;
  }

  if (action === 'planner-preset') {
    const start = target.dataset.start;
    const end = target.dataset.end;
    if (start && end && SAFE_ISO_RE.test(start) && SAFE_ISO_RE.test(end)) {
      appState.plannerStart = start;
      appState.plannerEnd = end;
      renderSheet();
    }
    return;
  }

  if (action === 'share-attendance') {
    const attState = attendanceStore.getState();
    const clock = getClockNow(appState.schedule.meta.timezone, store.getState().previewMinutes);
    const text = buildShareSummaryText(
      appState.schedule,
      appState.calendar,
      attState,
      store.getState().labBatch,
      clock.isoDate
    );
    if (navigator.share) {
      navigator
        .share({ title: 'SASTRA Attendance Summary', text })
        .catch(() => {});
    } else if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard
        .writeText(text)
        .then(() => showToast('Summary copied — ready to paste'))
        .catch(() => window.prompt('Copy your attendance summary:', text));
    } else {
      window.prompt('Copy your attendance summary:', text);
    }
    return;
  }

  if (action === 'toggle-reminder') {
    const next = !store.getState().reminderEnabled;
    store.setReminderEnabled(next);
    if (next && typeof Notification !== 'undefined' && Notification.permission === 'default') {
      Notification.requestPermission().catch(() => {});
    }
    showToast(next ? '5:30 PM reminder enabled' : 'Daily reminder disabled');
    renderSheet();
    return;
  }

  if (action === 'save-push-worker-url') {
    const input = document.getElementById('push-worker-url-input');
    const raw = input ? input.value : '';
    const clean = normalizeWorkerUrl(raw);
    if (raw.trim() && !clean) {
      appState.pushMessage = 'Enter a valid https:// Cloudflare Worker URL.';
      renderSheet();
      return;
    }
    store.setPushWorkerUrl(clean);
    appState.pushMessage = clean ? 'Worker URL saved.' : 'Worker URL cleared.';
    renderSheet();
    return;
  }

  if (action === 'toggle-push-sub') {
    if (appState.pushBusy) return;
    const state = store.getState();
    const input = document.getElementById('push-worker-url-input');
    const workerUrl = normalizeWorkerUrl(
      (input && input.value) || state.pushWorkerUrl || DEFAULT_PUSH_WORKER_URL
    );
    if (workerUrl && workerUrl !== state.pushWorkerUrl) {
      store.setPushWorkerUrl(workerUrl);
    }

    const currentlyActive = appState.pushSubscribed && state.pushPrefs && state.pushPrefs.enabled;
    appState.pushBusy = true;
    appState.pushMessage = currentlyActive ? 'Disabling push notifications…' : 'Enabling push notifications…';
    renderSheet();

    (async () => {
      try {
        const idToken = await cloudSync.getIdToken();
        if (currentlyActive) {
          await unsubscribeDevicePush({ workerUrl, idToken });
          appState.pushSubscribed = false;
          store.updatePushPrefs({ enabled: false });
          appState.pushMessage = 'Push notifications disabled on this device.';
          showToast('Push notifications disabled');
        } else {
          const prefsPayload = {
            ...store.getState().pushPrefs,
            enabled: true,
            labBatch: store.getState().labBatch,
            customVenues: store.getState().customVenues
          };
          await subscribeDevicePush({ workerUrl, idToken, prefs: prefsPayload });
          appState.pushSubscribed = true;
          store.updatePushPrefs({ enabled: true });
          appState.pushMessage = 'Push notifications active! Tap "Send Test" to verify.';
          showToast('Push notifications enabled');
        }
      } catch (err) {
        appState.pushMessage = err && err.message ? err.message : 'Could not update push notifications.';
      } finally {
        appState.pushBusy = false;
        renderSheet();
      }
    })();
    return;
  }

  if (action === 'toggle-push-pref' || action === 'set-push-lead' || action === 'set-push-eod') {
    const cur = store.getState().pushPrefs || {};
    let patch = null;
    if (action === 'toggle-push-pref') {
      const key = target.dataset.key;
      if (['nextClass', 'freeGap', 'bothFree', 'eodCheckIn'].includes(key)) {
        patch = { [key]: !cur[key] };
      }
    } else if (action === 'set-push-lead') {
      const val = Number(target.dataset.value);
      if (val === 5 || val === 10) patch = { leadMinutes: val };
    } else if (action === 'set-push-eod') {
      const val = target.dataset.value;
      if (val === 'after-last' || val === 'fixed') patch = { eodMode: val };
    }
    if (!patch) return;

    store.updatePushPrefs(patch);
    renderSheet();

    // Sync updated preferences to Cloudflare Worker if subscribed
    const latest = store.getState();
    const workerUrl = latest.pushWorkerUrl || DEFAULT_PUSH_WORKER_URL;
    if (appState.pushSubscribed && latest.pushPrefs.enabled && workerUrl && cloudSync.getStatus().user) {
      cloudSync
        .getIdToken()
        .then((idToken) =>
          syncPushPreferences({
            workerUrl,
            idToken,
            prefs: {
              ...latest.pushPrefs,
              labBatch: latest.labBatch,
              customVenues: latest.customVenues
            }
          })
        )
        .then(() => {
          appState.pushMessage = 'Preferences synced to push worker.';
          renderSheet();
        })
        .catch(() => {});
    }
    return;
  }

  if (action === 'send-test-push') {
    if (appState.pushBusy) return;
    const state = store.getState();
    const workerUrl = state.pushWorkerUrl || DEFAULT_PUSH_WORKER_URL;
    appState.pushBusy = true;
    appState.pushMessage = 'Sending test push notification…';
    renderSheet();

    (async () => {
      try {
        const idToken = await cloudSync.getIdToken();
        const result = await sendTestPush({ workerUrl, idToken });
        appState.pushMessage = `Test notification sent (${result.delivered} device${result.delivered === 1 ? '' : 's'}). Check your Lock Screen!`;
        showToast('Test notification sent');
      } catch (err) {
        appState.pushMessage = err && err.message ? err.message : 'Test push failed.';
      } finally {
        appState.pushBusy = false;
        renderSheet();
      }
    })();
    return;
  }

  if (action === 'quick-set-lab') {
    const batch = target.dataset.value;
    if (batch === 'mon-fpga' || batch === 'mon-mw') {
      store.setLabBatch(batch);
      showToast(batch === 'mon-fpga' ? 'Lab batch set: Mon FPGA · Thu MW' : 'Lab batch set: Mon MW · Thu FPGA');
    }
    return;
  }

  if (action === 'set-att-target') {
    const targetPct = Number(target.dataset.target);
    if (targetPct === 75 || targetPct === 80) {
      attendanceStore.setTargetPct(targetPct);
    }
    return;
  }

  if (action === 'open-policy') {
    openSheet({ type: 'policy' });
    return;
  }

  if (action === 'open-course-att') {
    const code = target.dataset.course;
    if (code && SAFE_CODE_RE.test(code)) {
      appState.simSkip = 0;
      appState.simAttend = 0;
      openSheet({ type: 'course-att', code });
    }
    return;
  }

  if (action === 'sim-step') {
    const field = target.dataset.field;
    const delta = Number(target.dataset.delta);
    if (field === 'skip') {
      appState.simSkip = Math.max(0, Math.min(40, appState.simSkip + delta));
    } else if (field === 'attend') {
      appState.simAttend = Math.max(0, Math.min(40, appState.simAttend + delta));
    }
    renderSheet();
    return;
  }

  if (action === 'sim-reset') {
    appState.simSkip = 0;
    appState.simAttend = 0;
    renderSheet();
    return;
  }

  if (action === 'toggle-note') {
    const { course, id } = target.dataset;
    if (course && id) {
      attendanceStore.toggleCourseNote(course, id);
      renderSheet();
    }
    return;
  }

  if (action === 'delete-note') {
    const { course, id } = target.dataset;
    if (course && id) {
      attendanceStore.deleteCourseNote(course, id);
      renderSheet();
    }
    return;
  }

  if (action === 'delete-att-log') {
    const key = target.dataset.key;
    if (key) {
      attendanceStore.deleteRecordByKey(key);
      if (appState.sheet && appState.sheet.type === 'course-att') {
        renderSheet();
      }
    }
    return;
  }

  if (action === 'export-ics') {
    if (!appState.calendar) return;
    import('./ics-export.js')
      .then(({ buildSemesterIcs }) => {
        const ics = buildSemesterIcs(appState.calendar, 'even');
        const blob = new Blob([ics], { type: 'text/calendar;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'sastra-even-sem-2027.ics';
        document.body.appendChild(a);
        a.click();
        a.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
        showToast('Exported sastra-even-sem-2027.ics');
      })
      .catch(() => {
        showToast('Could not export calendar');
      });
    return;
  }

  if (action === 'export-att') {
    const json = attendanceStore.exportJson();
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `timetable-attendance-even2027.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    appState.backupMessage = 'Backup downloaded (timetable-attendance-even2027.json).';
    renderSheet();
    return;
  }

  if (action === 'copy-sync-code') {
    const code = attendanceStore.exportSyncCode();
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard
        .writeText(code)
        .then(() => {
          appState.backupMessage = 'Sync code copied! Paste it on your other device.';
          renderSheet();
        })
        .catch(() => {
          window.prompt('Copy this sync code:', code);
        });
    } else {
      window.prompt('Copy this sync code:', code);
    }
    return;
  }

  if (action === 'paste-sync-code') {
    const input = window.prompt('Paste your TT1- sync code:');
    if (!input) return;
    try {
      const imported = attendanceStore.importSyncCode(input);
      const count = Object.keys(imported.records).length;
      appState.backupMessage = `Synced ${count} session${count === 1 ? '' : 's'}, marks & notes.`;
      renderSheet();
    } catch {
      appState.backupMessage = 'Invalid sync code. Please check and try again.';
      renderSheet();
    }
    return;
  }

  if (action === 'trigger-import-att') {
    const fileInput = document.getElementById('att-import-file');
    if (fileInput) fileInput.click();
    return;
  }

  if (action === 'reset-att') {
    if (!appState.resetConfirm) {
      appState.resetConfirm = true;
      renderSheet();
      return;
    }
    attendanceStore.resetAll();
    appState.resetConfirm = false;
    appState.backupMessage = 'All attendance, marks & notes cleared.';
    renderSheet();
    return;
  }

  if (action === 'jump-day-from-sheet') {
    const day = target.dataset.day;
    const iso = target.dataset.iso;
    if (WEEKDAYS.includes(day)) {
      appState.selectedDay = day;
      if (iso && SAFE_ISO_RE.test(iso)) {
        appState.selectedDate = iso;
      }
      appState.activeTab = 'today';
      closeSheet();
      renderApp();
      window.scrollTo({ top: 0, behavior: 'instant' });
    }
    return;
  }

  if (action === 'select-cal-month') {
    const month = target.dataset.month;
    if (month && /^\d{4}-\d{2}$/.test(month) && appState.calendarMonth !== month) {
      appState.calendarMonth = month;
      renderApp();
    }
    return;
  }

  if (action === 'select-cal-filter') {
    const filter = target.dataset.filter;
    if (['all', 'cia', 'holiday', 'event', 'sat'].includes(filter) && appState.calendarFilter !== filter) {
      appState.calendarFilter = filter;
      renderApp();
    }
    return;
  }

  if (action === 'open-cal-day') {
    const iso = target.dataset.iso;
    if (iso && SAFE_ISO_RE.test(iso)) {
      openSheet({ type: 'cal-day', iso });
    }
    return;
  }

  if (action === 'open-settings') {
    openSheet({ type: 'settings' });
    return;
  }

  if (action === 'close-sheet') {
    closeSheet();
    return;
  }

  if (action === 'edit-venue') {
    const code = target.dataset.course;
    if (code && SAFE_CODE_RE.test(code)) {
      openSheet({ type: 'venue', code });
    }
    return;
  }

  if (action === 'reset-venue') {
    const code = target.dataset.course;
    if (code && SAFE_CODE_RE.test(code)) {
      store.resetCustomVenue(code);
      closeSheet();
    }
    return;
  }

  if (action === 'open-cell') {
    const day = target.dataset.day;
    const slot = target.dataset.slot;
    const cell = appState.weekCellLookup.get(`${day}:${slot}`);
    if (cell) {
      openSheet({ type: 'detail', cell });
    }
    return;
  }

  if (action === 'set-theme') {
    withViewTransition(() => {
      store.setTheme(target.dataset.value);
      if (appState.sheet && appState.sheet.type === 'settings') renderSheet();
    });
    return;
  }

  if (action === 'set-glass-tint') {
    withViewTransition(() => {
      store.setGlassTint(target.dataset.value);
      if (appState.sheet && appState.sheet.type === 'settings') renderSheet();
    });
    return;
  }

  if (action === 'set-warm-tint') {
    withViewTransition(() => {
      store.setWarmTint(target.dataset.value);
      if (appState.sheet && appState.sheet.type === 'settings') renderSheet();
    });
    return;
  }

  if (action === 'set-lab') {
    store.setLabBatch(target.dataset.value);
    syncWorkerPrefsIfSubscribed();
    renderSheet();
    return;
  }

  if (action === 'set-preview-time') {
    const mins = Number(target.dataset.minutes);
    if (Number.isFinite(mins)) {
      store.setPreviewMinutes(mins, { persist: true });
      renderSheet();
    }
    return;
  }

  if (action === 'reset-live-time') {
    store.setPreviewMinutes(null, { persist: true });
    renderSheet();
    return;
  }

  if (action === 'apply-sw-update') {
    if (appState.waitingSw) {
      userTriggeredSwUpdate = true;
      appState.waitingSw.postMessage({ type: 'SKIP_WAITING' });
    } else {
      window.location.reload();
    }
    return;
  }

  if (action === 'force-refresh-app') {
    forceRefreshApp(target);
    return;
  }

  if (action === 'cloud-sign-in') {
    pendingAuthAction = 'sign-in';
    cloudSync.signInWithGoogle();
    return;
  }

  if (action === 'cloud-sign-out') {
    pendingAuthAction = 'sign-out';
    cloudSync.signOut();
    return;
  }

  if (action === 'cloud-sync-now') {
    cloudSync.syncNow();
    showToast('Syncing to Firestore…');
    return;
  }

  if (action === 'dismiss-toast') {
    hideToast();
    return;
  }
});

// rAF-throttled fast-path preview during drag (only updates theme, readout & header — no full-page rebuild);
// full view + localStorage persistence commit on slider release ('change').
sheetDialogEl.addEventListener('input', (event) => {
  if (event.target && event.target.id === 'time-preview-slider') {
    const mins = Number(event.target.value);
    appState.pendingSliderMinutes = mins;

    const resetBtn = sheetDialogEl.querySelector('[data-action="reset-live-time"]');
    if (resetBtn) resetBtn.disabled = false;
    sheetDialogEl.querySelectorAll('.time-preset-btn').forEach((btn) => {
      btn.classList.toggle('time-preset-btn--active', Number(btn.dataset.minutes) === mins);
    });

    if (appState.sliderRafId === null) {
      appState.sliderRafId = window.requestAnimationFrame(() => {
        appState.sliderRafId = null;
        if (appState.pendingSliderMinutes !== null && appState.schedule) {
          const previewClock = getClockNow(appState.schedule.meta.timezone, appState.pendingSliderMinutes);
          const { atmo } = applyThemeAndAtmosphere(previewClock);
          renderHeader(appState.schedule, previewClock, atmo);
          const readout = document.getElementById('preview-readout');
          if (readout) {
            readout.textContent = `${previewClock.timeLabel} · ${atmo.periodLabel}`;
          }
        }
      });
    }
  }
});

sheetDialogEl.addEventListener('change', (event) => {
  if (event.target && event.target.id === 'time-preview-slider') {
    const mins = Number(event.target.value);
    store.setPreviewMinutes(mins, { persist: true });
    return;
  }
  if (event.target && event.target.id === 'planner-start') {
    const val = event.target.value;
    if (SAFE_ISO_RE.test(val)) {
      appState.plannerStart = val;
      if (appState.plannerEnd < val) appState.plannerEnd = val;
      renderSheet();
    }
    return;
  }
  if (event.target && event.target.id === 'planner-end') {
    const val = event.target.value;
    if (SAFE_ISO_RE.test(val)) {
      appState.plannerEnd = val;
      if (appState.plannerStart > val) appState.plannerStart = val;
      renderSheet();
    }
    return;
  }
  if (event.target && event.target.id === 'att-import-file') {
    const inputEl = event.target;
    const file = inputEl.files && inputEl.files[0];
    inputEl.value = '';
    if (!file) return;
    if (file.size > 262144) {
      appState.backupMessage = 'Backup file exceeds 256 KB limit.';
      renderSheet();
      return;
    }
    file
      .text()
      .then((txt) => {
        const imported = attendanceStore.importJson(txt);
        const count = Object.keys(imported.records).length;
        appState.backupMessage = `Restored ${count} session${count === 1 ? '' : 's'} successfully.`;
        renderSheet();
      })
      .catch(() => {
        appState.backupMessage = 'Invalid backup file. Choose an exported JSON file.';
        renderSheet();
      });
  }
});

sheetDialogEl.addEventListener('submit', (event) => {
  if (event.target && event.target.id === 'venue-form') {
    event.preventDefault();
    const code = event.target.dataset.course;
    const input = document.getElementById('venue-input');
    if (code && input) {
      store.setCustomVenue(code, input.value);
      closeSheet();
    }
    return;
  }
  if (event.target && event.target.id === 'baseline-form') {
    event.preventDefault();
    const code = event.target.dataset.course;
    const attInput = document.getElementById('baseline-attended');
    const condInput = document.getElementById('baseline-conducted');
    if (code && attInput && condInput) {
      attendanceStore.setBaseline(code, attInput.value, condInput.value);
      renderSheet();
    }
    return;
  }
  if (event.target && event.target.id === 'marks-form') {
    event.preventDefault();
    const code = event.target.dataset.course;
    if (code) {
      attendanceStore.setCourseMarks(code, {
        cia1: document.getElementById('mark-cia1')?.value,
        cia2: document.getElementById('mark-cia2')?.value,
        cia3: document.getElementById('mark-cia3')?.value,
        internal: document.getElementById('mark-internal')?.value
      });
      renderSheet();
      showToast('CIA marks saved');
    }
    return;
  }
  if (event.target && event.target.id === 'note-form') {
    event.preventDefault();
    const code = event.target.dataset.course;
    const input = document.getElementById('note-input');
    if (code && input && input.value.trim()) {
      attendanceStore.addCourseNote(code, input.value);
      renderSheet();
    }
  }
});

function readMarksFormValues(form) {
  const parseField = (name) => {
    const el = form.elements.namedItem(name);
    if (!el || el.value === '' || el.value === null) return null;
    const n = Number(el.value);
    return Number.isFinite(n) ? n : null;
  };
  return {
    cia1: parseField('cia1'),
    cia2: parseField('cia2'),
    cia3: parseField('cia3'),
    internal: parseField('internal')
  };
}

let suppressNextRenderApp = false;

function persistMarksForm(form, silent = false) {
  const code = form.dataset.course;
  if (!code) return false;
  const isLab = form.dataset.lab === '1';
  const vals = readMarksFormValues(form);
  suppressNextRenderApp = silent;
  const changed = attendanceStore.setCourseMarks(code, {
    cia1: isLab ? '' : vals.cia1 === null ? '' : Math.max(0, Math.min(50, vals.cia1)),
    cia2: isLab ? '' : vals.cia2 === null ? '' : Math.max(0, Math.min(50, vals.cia2)),
    cia3: isLab ? '' : vals.cia3 === null ? '' : Math.max(0, Math.min(50, vals.cia3)),
    internal:
      vals.internal === null ? '' : Math.max(0, Math.min(isLab ? 50 : 10, vals.internal))
  });
  suppressNextRenderApp = false;
  if (changed) {
    const chip = viewEl.querySelector(`[data-marks-saved="${code}"]`);
    if (chip) {
      chip.textContent = 'Saved';
      chip.classList.add('is-visible');
      window.setTimeout(() => chip.classList.remove('is-visible'), 1800);
    }
    if (!silent) showToast(`${code} marks saved`);
  }
  return changed;
}

function updateSgpaPreviewInPlace() {
  if (!appState.schedule || !marksViewMod) return;
  const prevCgpaEl = document.getElementById('gpa-prev-cgpa');
  const prevCredEl = document.getElementById('gpa-prev-credits');
  const planner = store.getState().gpaPlanner || { prevCgpa: '', prevCredits: '', grades: {}, credits: {} };
  const nextGrades = { ...(planner.grades || {}) };
  const nextCredits = { ...(planner.credits || {}) };
  viewEl.querySelectorAll('[data-gpa-grade]').forEach((sel) => {
    nextGrades[sel.dataset.gpaGrade] = sel.value;
  });
  viewEl.querySelectorAll('[data-gpa-credit]').forEach((sel) => {
    nextCredits[sel.dataset.gpaCredit] = Number(sel.value) || 4;
  });
  suppressNextRenderApp = true;
  store.updateGpaPlanner({
    prevCgpa: prevCgpaEl ? prevCgpaEl.value : planner.prevCgpa,
    prevCredits: prevCredEl ? prevCredEl.value : planner.prevCredits,
    grades: nextGrades,
    credits: nextCredits
  });
  suppressNextRenderApp = false;

  const courses = Object.values(appState.schedule.courses).sort((a, b) => {
    if (a.type !== b.type) return a.type === 'lab' ? 1 : -1;
    return a.code.localeCompare(b.code);
  });
  const card = document.getElementById('sgpa-cgpa-card');
  if (card) {
    const freshHtml = marksViewMod.renderSgpaCardHtml({
      courses,
      gpaPlanner: store.getState().gpaPlanner,
      escapeHtml
    });
    const temp = document.createElement('div');
    temp.innerHTML = freshHtml;
    const nextCard = temp.firstElementChild;
    if (nextCard) {
      // Patch KPIs & pill in-place so active number inputs never lose focus
      for (const id of ['gpa-sgpa-val', 'gpa-cgpa-val', 'gpa-sem-cr', 'gpa-tot-cr']) {
        const curEl = document.getElementById(id);
        const newEl = nextCard.querySelector(`#${id}`);
        if (curEl && newEl) curEl.textContent = newEl.textContent;
      }
      const curPill = document.getElementById('gpa-class-pill');
      const newPill = nextCard.querySelector('#gpa-class-pill');
      if (curPill && newPill) {
        curPill.textContent = newPill.textContent;
        curPill.className = newPill.className;
      }
    }
  }
}

// Live in-place ESE & CIA 3 predictor preview as the user types in the Marks tab (zero focus loss)
viewEl.addEventListener('input', (event) => {
  if (event.target && (event.target.id === 'gpa-prev-cgpa' || event.target.id === 'gpa-prev-credits')) {
    updateSgpaPreviewInPlace();
    return;
  }
  const form = event.target && event.target.closest ? event.target.closest('.marks-tab-form') : null;
  if (!form) return;
  const code = form.dataset.course;
  const isLab = form.dataset.lab === '1';
  if (!code) return;

  const vals = readMarksFormValues(form);
  const calc = computeCourseInternal(vals, isLab);
  const panel = viewEl.querySelector(`[data-marks-panel="${code}"]`);
  if (panel) {
    panel.innerHTML = renderEseTargetPanelHtml(calc, vals);
  }
  const pill = viewEl.querySelector(`[data-marks-pill="${code}"]`);
  if (pill) {
    pill.textContent = calc.totalOutOf50 !== null ? `${calc.totalOutOf50.toFixed(1)} / 50` : 'Not entered';
    pill.classList.toggle('att-band-pill--live', calc.totalOutOf50 !== null && calc.totalOutOf50 >= 38);
    pill.classList.toggle('att-band-pill--danger', calc.totalOutOf50 !== null && calc.totalOutOf50 < 25);
  }
});

// Auto-save Marks on blur without stealing focus from the next input
viewEl.addEventListener('focusout', (event) => {
  const form = event.target && event.target.closest ? event.target.closest('.marks-tab-form') : null;
  if (!form) return;
  persistMarksForm(form, true);
});

// SGPA/CGPA select dropdown changes
viewEl.addEventListener('change', (event) => {
  if (event.target && (event.target.dataset.gpaGrade || event.target.dataset.gpaCredit)) {
    updateSgpaPreviewInPlace();
  }
});

viewEl.addEventListener('submit', (event) => {
  const form = event.target && event.target.closest ? event.target.closest('.marks-tab-form') : null;
  if (!form) return;
  event.preventDefault();
  persistMarksForm(form, false);
});

// Swipe Left / Right gesture on Today view to step days smoothly
let swipeStartX = 0;
let swipeStartY = 0;
let swipeActive = false;

viewEl.addEventListener(
  'touchstart',
  (event) => {
    if (appState.activeTab !== 'today' || appState.sheet) return;
    if (event.touches.length !== 1) return;
    swipeStartX = event.touches[0].clientX;
    swipeStartY = event.touches[0].clientY;
    swipeActive = true;
  },
  { passive: true }
);

viewEl.addEventListener(
  'touchcancel',
  () => {
    swipeActive = false;
  },
  { passive: true }
);

viewEl.addEventListener(
  'touchend',
  (event) => {
    if (!swipeActive || appState.activeTab !== 'today' || appState.sheet) return;
    swipeActive = false;
    const touch = event.changedTouches[0];
    if (!touch) return;
    const dx = touch.clientX - swipeStartX;
    const dy = touch.clientY - swipeStartY;
    if (Math.abs(dx) < 64 || Math.abs(dx) < Math.abs(dy) * 1.4) return;
    const curIso = appState.selectedDate || getClockNow(appState.schedule.meta.timezone).isoDate;
    const delta = dx < 0 ? 1 : -1;
    if (delta === -1 && curIso <= SEMESTER_START_ISO) return;
    const nextIso = shiftIsoDate(curIso, delta);
    appState.selectedDate = nextIso;
    appState.selectedDay = resolveWeekdayForIso(nextIso);
    renderApp();
  },
  { passive: true }
);

/* ==========================================================================
   Toast Notifications (Feedback & Service Worker Update Prompt)
   ========================================================================== */

function ensureToastEl() {
  let el = document.getElementById('app-toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'app-toast';
    el.className = 'app-toast';
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
    document.body.appendChild(el);
  }
  return el;
}

function hideToast() {
  const el = document.getElementById('app-toast');
  if (el) el.classList.remove('is-open');
  if (appState.toastTimerId) {
    window.clearTimeout(appState.toastTimerId);
    appState.toastTimerId = null;
  }
}

function showToast(message, options = {}) {
  const el = ensureToastEl();
  if (appState.toastTimerId) {
    window.clearTimeout(appState.toastTimerId);
    appState.toastTimerId = null;
  }
  const btnHtml = options.actionLabel
    ? `<button type="button" class="app-toast-btn" data-action="${escapeHtml(
        options.action
      )}">${escapeHtml(options.actionLabel)}</button>`
    : '';
  el.innerHTML = `<span class="app-toast-msg">${escapeHtml(message)}</span>${btnHtml}`;
  requestAnimationFrame(() => el.classList.add('is-open'));
  if (!options.sticky) {
    appState.toastTimerId = window.setTimeout(hideToast, 2600);
  }
}

sheetBackdropEl.addEventListener('click', closeSheet);

// Native iOS swipe-down-to-dismiss on bottom sheets (only when scrolled to top)
let sheetDragStartY = 0;
let sheetDragActive = false;
sheetDialogEl.addEventListener(
  'touchstart',
  (event) => {
    if (!appState.sheet || event.touches.length !== 1) return;
    if (sheetDialogEl.scrollTop > 0) return;
    const tag = event.target && event.target.tagName;
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
    sheetDragStartY = event.touches[0].clientY;
    sheetDragActive = true;
  },
  { passive: true }
);
sheetDialogEl.addEventListener(
  'touchend',
  (event) => {
    if (!sheetDragActive || !appState.sheet) return;
    sheetDragActive = false;
    const touch = event.changedTouches[0];
    if (!touch) return;
    if (touch.clientY - sheetDragStartY > 90 && sheetDialogEl.scrollTop <= 0) {
      closeSheet();
    }
  },
  { passive: true }
);
sheetDialogEl.addEventListener(
  'touchcancel',
  () => {
    sheetDragActive = false;
  },
  { passive: true }
);

document.addEventListener('keydown', (event) => {
  if (!appState.sheet) return;
  if (event.key === 'Escape') {
    closeSheet();
    return;
  }
  if (event.key === 'Tab') {
    const focusables = [...sheetDialogEl.querySelectorAll(
      'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
    )].filter((el) => el.offsetParent !== null);
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }
});

mediaDark.addEventListener('change', () => {
  if (store.getState().theme === 'auto') {
    renderApp();
    if (appState.sheet && appState.sheet.type === 'settings') {
      renderSheet();
    }
  }
});

let lastWorkerSyncSig = JSON.stringify({
  labBatch: store.getState().labBatch,
  customVenues: store.getState().customVenues
});

store.subscribe((nextPrefs) => {
  const nextWorkerSig = JSON.stringify({
    labBatch: nextPrefs.labBatch,
    customVenues: nextPrefs.customVenues
  });
  if (nextWorkerSig !== lastWorkerSyncSig) {
    lastWorkerSyncSig = nextWorkerSig;
    syncWorkerPrefsIfSubscribed();
  }
  if (!suppressNextRenderApp) {
    renderApp();
  }
});

attendanceStore.subscribe(() => {
  if (!suppressNextRenderApp) {
    renderApp();
  }
});

/* ==========================================================================
   Service Worker Registration & 1-Tap Update Available Toast
   ========================================================================== */

let refreshingForSw = false;
let userTriggeredSwUpdate = false;

async function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) {
    appState.swStatus = 'Offline unsupported';
    return;
  }
  try {
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!userTriggeredSwUpdate || refreshingForSw) return;
      refreshingForSw = true;
      window.location.reload();
    });

    const reg = await navigator.serviceWorker.register('./sw.js', {
      scope: './',
      updateViaCache: 'none'
    });

    const promptUpdate = (worker) => {
      appState.waitingSw = worker;
      showToast('Update available', {
        actionLabel: 'Refresh',
        action: 'apply-sw-update',
        sticky: true
      });
    };

    if (reg.waiting && navigator.serviceWorker.controller) {
      promptUpdate(reg.waiting);
    }

    reg.addEventListener('updatefound', () => {
      const installing = reg.installing;
      if (!installing) return;
      installing.addEventListener('statechange', () => {
        if (installing.state === 'installed' && navigator.serviceWorker.controller) {
          promptUpdate(installing);
        }
      });
    });

    appState.swStatus =
      reg.active || reg.installing || reg.waiting ? 'Offline cache ready' : 'Service worker active';
  } catch {
    appState.swStatus = 'Online only';
  }
}

async function forceRefreshApp(triggerBtn = null) {
  if (triggerBtn) triggerBtn.disabled = true;

  // Offline guard: never wipe offline caches when the user has no connection
  if (navigator.onLine === false) {
    if (triggerBtn) triggerBtn.disabled = false;
    showToast('Offline · Reconnect to refresh');
    return;
  }

  showToast('Checking for latest version…', { sticky: true });

  try {
    const probe = await fetch('./sw.js', { cache: 'no-store', credentials: 'same-origin' });
    if (!probe.ok) throw new Error('Network unavailable');
  } catch {
    if (triggerBtn) triggerBtn.disabled = false;
    showToast('Offline · Reconnect to refresh');
    return;
  }

  try {
    // 1. Trigger a fresh Service Worker update check and activate any waiting worker
    if ('serviceWorker' in navigator) {
      const reg = await navigator.serviceWorker.getRegistration('./');
      if (reg) {
        await reg.update().catch(() => {});
        const waiting = reg.waiting || appState.waitingSw;
        if (waiting) {
          userTriggeredSwUpdate = true;
          waiting.postMessage({ type: 'SKIP_WAITING' });
        } else if (reg.installing) {
          await new Promise((resolve) => {
            const worker = reg.installing;
            const timer = window.setTimeout(resolve, 2500);
            worker.addEventListener('statechange', () => {
              if (worker.state === 'installed') {
                window.clearTimeout(timer);
                userTriggeredSwUpdate = true;
                worker.postMessage({ type: 'SKIP_WAITING' });
                resolve();
              } else if (worker.state === 'redundant') {
                window.clearTimeout(timer);
                resolve();
              }
            });
          });
        }
      }
    }

    // 2. Clear cached app shell & JSON entries so every file reloads fresh (localStorage stays intact)
    if ('caches' in window) {
      const keys = await caches.keys();
      await Promise.all(keys.map((key) => caches.delete(key)));
    }
  } catch {
    // Fall through to hard reload even if SW/Cache API throws
  }

  if (!refreshingForSw) {
    refreshingForSw = true;
    window.location.reload();
  }
}

function checkDailyReminder() {
  if (!appState.schedule || !appState.calendar) return;
  if (!store.getState().reminderEnabled) return;
  const clock = getClockNow(appState.schedule.meta.timezone, null);
  if (!isAttendanceDateAllowed(clock.isoDate)) return;
  if (clock.minutes < 1050) return; // 5:30 PM IST (17 * 60 + 30)
  const key = 'timetable_reminder_shown_date';
  try {
    if (window.localStorage.getItem(key) === clock.isoDate) return;
  } catch {
    return;
  }
  const unmarked = getUnmarkedWorkingDays(appState.calendar, attendanceStore.getState(), clock.isoDate);
  if (!unmarked.includes(clock.isoDate)) return;
  try {
    window.localStorage.setItem(key, clock.isoDate);
  } catch {
    // ignore storage errors
  }
  const msg = "Today's attendance isn't marked yet";
  if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
    try {
      new Notification('Timetable · SASTRA', { body: msg });
    } catch {
      showToast(msg, { actionLabel: 'Open', action: 'reset-date-today' });
    }
  } else {
    showToast(msg, { actionLabel: 'Open', action: 'reset-date-today' });
  }
}

async function init() {
  try {
    const [scheduleRes, calendarRes, friendsRes] = await Promise.all([
      fetch('./schedule.json', { credentials: 'same-origin' }),
      fetch('./calendar.json', { credentials: 'same-origin' }).catch(() => null),
      fetch('./friends.json', { credentials: 'same-origin' }).catch(() => null)
    ]);

    if (!scheduleRes.ok) throw new Error('Failed to load schedule.json');
    const rawSchedule = await scheduleRes.json();
    appState.schedule = validateSchedule(rawSchedule);
    appState.courseDaysMap = precomputeCourseDays(appState.schedule);

    if (calendarRes && calendarRes.ok) {
      try {
        const rawCal = await calendarRes.json();
        appState.calendar = validateCalendar(rawCal);
      } catch {
        appState.calendar = null;
      }
    }

    if (friendsRes && friendsRes.ok) {
      try {
        const rawFriends = await friendsRes.json();
        if (rawFriends && Array.isArray(rawFriends.friends)) {
          appState.friends = rawFriends.friends.filter(
            (f) =>
              f &&
              typeof f === 'object' &&
              typeof f.id === 'string' &&
              /^[a-z0-9_-]{1,32}$/i.test(f.id) &&
              typeof f.name === 'string' &&
              f.weekly &&
              typeof f.weekly === 'object'
          );
          if (appState.friends.length > 0) {
            appState.selectedFriendId = appState.friends[0].id;
          }
        }
      } catch {
        appState.friends = [];
      }
    }

    const initialTab = new URLSearchParams(window.location.search).get('tab');
    if (initialTab && VALID_TABS.has(initialTab)) {
      appState.activeTab = initialTab;
    }

    sheetDialogEl.inert = true;
    renderApp();
    registerServiceWorker();
    scheduleNextMinuteTick();
    cloudSync.bootstrapIfSignedIn();
    checkDailyReminder();

    getExistingSubscription().then((sub) => {
      appState.pushSubscribed = Boolean(sub);
      if (appState.sheet && appState.sheet.type === 'settings') {
        renderSheet();
      }
    });

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.addEventListener('message', (event) => {
        const data = event.data;
        if (data && data.type === 'NAVIGATE_TAB' && VALID_TABS.has(data.tab)) {
          appState.activeTab = data.tab;
          closeSheet();
          renderApp();
        }
      });
    }

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        stopMinuteTick();
        return;
      }
      if (document.visibilityState === 'visible') {
        if (store.getState().previewMinutes === null) {
          const nextClock = getClockNow(appState.schedule.meta.timezone, null);
          if (`${nextClock.dayKey}:${nextClock.minutes}` !== appState.lastLiveMinuteKey) {
            renderApp();
          }
        }
        scheduleNextMinuteTick();
        checkDailyReminder();
      }
    });
  } catch (err) {
    viewEl.innerHTML = `
      <div class="class-card">
        <h2 class="class-title">Unable to load timetable</h2>
        <p class="status-done-desc">${escapeHtml(err.message || 'Check your connection and reload.')}</p>
      </div>
    `;
  }
}

init();
