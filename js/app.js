/* ==========================================================================
   Timetable PWA — Main Application Controller & Renderer (Hardened & Fast)
   - Zero data-cell JSON payloads (uses direct in-memory lookup)
   - Strict HTML & CSS-token escaping + schedule schema validation
   - Decoupled tab-bar rendering (zero redundant <nav> rebuilds)
   - Minute-aligned live timer & rAF-throttled preview slider
   ========================================================================== */

import { createStore } from './store.js';
import {
  WEEKDAYS,
  buildDayTimeline,
  buildMonthGrid,
  buildSemesterHighlights,
  computeAtmosphere,
  computeLiveStatus,
  computeWeeklyHours,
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
  getDefaultSemesterKey,
  getMonthLabel,
  getMonthShortLabel,
  getNextCalendarMilestone,
  getSemesterStats,
  resolveSlotCourses,
  validateCalendar,
  validateSchedule
} from './time-engine.js';
import { icon } from './icons.js';

const store = createStore();
const mediaDark = window.matchMedia('(prefers-color-scheme: dark)');
const SAFE_CODE_RE = /^[A-Z0-9]{2,16}$/;
const SAFE_ISO_RE = /^\d{4}-\d{2}-\d{2}$/;

const appState = {
  schedule: null,
  calendar: null,
  activeTab: 'today',         // 'today' | 'week' | 'calendar' | 'courses'
  selectedDay: null,          // 'mon'..'fri'
  calendarSem: null,          // 'odd' | 'even'
  calendarMonth: null,        // 'YYYY-MM'
  calendarFilter: 'all',      // 'all' | 'cia' | 'holiday' | 'event' | 'sat'
  sheet: null,                // null | { type: 'settings' } | { type: 'venue', code } | { type: 'detail', cell } | { type: 'cal-day', iso }
  swStatus: 'Checking offline cache…',
  lastRenderedTab: null,
  lastLiveMinuteKey: null,
  courseDaysMap: new Map(),   // Precomputed on schedule load
  weekCellLookup: new Map(),  // Keyed by `${dayKey}:${slotId}` (no DOM JSON payloads)
  liveTimerId: null,
  sliderRafId: null,
  pendingSliderMinutes: null
};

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

function getResolvedTheme() {
  const pref = store.getState().theme;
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
  if (document.documentElement.getAttribute('data-theme') !== resolved) {
    document.documentElement.setAttribute('data-theme', resolved);
  }

  const atmo = computeAtmosphere(clock.minutes, resolved);
  const root = document.documentElement.style;
  root.setProperty('--hero-grad-start', atmo.startColor);
  root.setProperty('--hero-grad-end', atmo.endColor);

  if (metaThemeEl && metaThemeEl.getAttribute('content') !== atmo.startColor) {
    metaThemeEl.setAttribute('content', atmo.startColor);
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

    bodyHtml = `
      <div class="status-top">
        <span class="status-state status-state--upcoming mono">Next · Starts in ${escapeHtml(
          formatDurationCompact(status.startsInMin)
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
    courses: 'Courses'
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
  if (appState.activeTab === 'courses') {
    subtitleText = `Section ${escapeHtml(schedule.meta.section)} · ${Object.keys(schedule.courses).length} courses`;
  } else if (appState.activeTab === 'calendar' && appState.calendar) {
    subtitleText = `${escapeHtml(appState.calendar.meta.programme)} · ${escapeHtml(
      appState.calendar.meta.academicYear
    )}`;
  }

  headerEl.innerHTML = `
    <div class="header-bar">
      <div class="header-title-group">
        <h1 class="header-title">${titles[appState.activeTab]}</h1>
        <div class="header-subtitle">${subtitleText}</div>
      </div>
      <div class="header-actions">
        ${previewBadge}
        <button type="button" class="icon-btn" data-action="open-settings" aria-label="Open settings">
          ${icon('settings', 20)}
        </button>
      </div>
    </div>
    ${appState.activeTab === 'today' ? renderLiveStatusCard(schedule, clock, atmo) : ''}
  `;
}

/* ==========================================================================
   Today Tab View
   ========================================================================== */

function renderClassCardHtml(schedule, block, isViewingToday, clock) {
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
      ${activeFooterHtml}
    </article>
  `;
}

function renderTodayView(schedule, clock) {
  const prefs = store.getState();
  const calDay = getCalendarDay(appState.calendar, clock.isoDate);
  const liveTodayKey =
    calDay && calDay.follows && WEEKDAYS.includes(calDay.follows)
      ? calDay.follows
      : !clock.isWeekend
        ? clock.dayKey
        : null;
  const dayKey = appState.selectedDay || liveTodayKey || 'mon';
  const isViewingToday = Boolean(liveTodayKey && dayKey === liveTodayKey);

  const { items, classes } = buildDayTimeline(schedule, dayKey, prefs.labBatch);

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
      return renderClassCardHtml(schedule, item, isViewingToday, clock);
    })
    .join('');

  const totalHours = classes.reduce((sum, b) => sum + (b.endMin - b.startMin) / 60, 0);
  const summaryStr = `${classes.length} ${classes.length === 1 ? 'session' : 'sessions'} · ${totalHours} hr`;

  viewEl.innerHTML = `
    <div class="day-selector" role="tablist" aria-label="Select weekday">
      ${pillsHtml}
    </div>
    <div class="timeline-head">
      <h2 class="timeline-day-title">${escapeHtml(getDayLabel(dayKey))}</h2>
      <span class="timeline-count mono">${escapeHtml(summaryStr)}</span>
    </div>
    <div class="timeline-list">
      ${timelineHtml}
    </div>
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

  const semKey = appState.calendarSem || getDefaultSemesterKey(calendar, clock.isoDate);
  appState.calendarSem = semKey;
  const sem = calendar.semesters[semKey] || calendar.semesters.even;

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

  const dayCellsHtml = monthCells
    .map((cell) => {
      if (cell.kind === 'pad') {
        return '<div class="cal-day-pad" aria-hidden="true"></div>';
      }
      const e = cell.entry;
      const isToday = cell.iso === clock.isoDate;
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

      return `
        <button
          type="button"
          class="${cls}"
          data-action="open-cal-day"
          data-iso="${escapeHtml(cell.iso)}"
          aria-label="${escapeHtml(formatIsoDateFull(cell.iso))}${tag ? `, ${escapeHtml(tag)}` : ''}"
        >
          ${hasDot ? '<span class="cal-day-dot" aria-hidden="true"></span>' : ''}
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

  const holidaysSub =
    stats.festCount > 0
      ? `${stats.holidayCount} holidays · ${stats.festCount} fests`
      : `${stats.holidayCount} holidays · ${stats.satClasses} Sat`;

  viewEl.innerHTML = `
    <div class="segmented cal-sem-switch" role="group" aria-label="Select semester">
      <button type="button" class="segmented-btn" data-action="select-cal-sem" data-sem="odd" aria-pressed="${
        semKey === 'odd'
      }">Odd Sem 2026</button>
      <button type="button" class="segmented-btn" data-action="select-cal-sem" data-sem="even" aria-pressed="${
        semKey === 'even'
      }">Even Sem 2027</button>
    </div>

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
        <span class="cal-legend-item"><span class="cal-legend-swatch" style="background:var(--cal-exam)"></span>Exam</span>
      </div>
    </section>

    <div class="timeline-head">
      <h2 class="timeline-day-title">Key Dates</h2>
      <span class="timeline-count mono">${filteredHighlights.length} items</span>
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

function renderCoursesView(schedule) {
  const weeklyHours = computeWeeklyHours(schedule);
  const sortedCodes = Object.keys(schedule.courses).sort();

  const cardsHtml = sortedCodes
    .map((code) => {
      const course = schedule.courses[code];
      const hrs = weeklyHours[code] || 0;
      const hrsLabel = Number.isInteger(hrs) ? `${hrs} hr / wk` : `${hrs.toFixed(1)} hr / wk`;
      const days = appState.courseDaysMap.get(code) || [];
      const railVar = getCourseRailVar(code);

      return `
        <article class="course-card" style="--rail-color:${railVar}">
          <div class="course-card-top">
            <span class="class-code mono" style="color:${railVar}">${escapeHtml(code)}</span>
            <span class="course-hours mono">${escapeHtml(hrsLabel)}</span>
          </div>
          <h2 class="class-title">${escapeHtml(course.title)}</h2>
          <div class="course-days-row">${escapeHtml(days.join(' · '))}${
        course.type === 'lab' ? ' · Split batch lab' : ''
      }</div>
          <div class="class-footer">
            <span class="class-faculty">${icon('user', 14)} ${escapeHtml(course.faculty)}</span>
            ${renderVenuePillHtml(course)}
          </div>
        </article>
      `;
    })
    .join('');

  viewEl.innerHTML = `<div class="courses-list">${cardsHtml}</div>`;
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
    { id: 'courses', label: 'Courses', iconName: 'courses' }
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
          ${icon(t.iconName, 21)}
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
  appState.sheet = sheetConfig;
  renderSheet();
  requestAnimationFrame(() => {
    sheetBackdropEl.classList.add('is-open');
    sheetBackdropEl.setAttribute('aria-hidden', 'false');
    sheetDialogEl.classList.add('is-open');
    sheetDialogEl.setAttribute('aria-hidden', 'false');

    const firstInput = sheetDialogEl.querySelector('input[type="text"]');
    if (firstInput) firstInput.focus();
  });
}

function closeSheet() {
  appState.sheet = null;
  sheetBackdropEl.classList.remove('is-open');
  sheetBackdropEl.setAttribute('aria-hidden', 'true');
  sheetDialogEl.classList.remove('is-open');
  sheetDialogEl.setAttribute('aria-hidden', 'true');
}

function renderSheet() {
  if (!appState.sheet || !appState.schedule) return;
  const prefs = store.getState();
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
            resolvedTheme === 'dark' ? 'Dark' : 'Light'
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
        </div>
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
        <div class="sheet-status-foot">
          <span>Section ${escapeHtml(appState.schedule.meta.section)} · 12h IST</span>
          <span>${escapeHtml(appState.swStatus)}</span>
        </div>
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
          <button type="button" class="btn-primary" data-action="jump-day-from-sheet" data-day="${escapeHtml(
            jumpDayKey
          )}">
            <span>View ${escapeHtml(getDayLabel(jumpDayKey))} Classes</span>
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
  } else {
    renderCoursesView(appState.schedule);
  }

  if (appState.sheet && appState.sheet.type === 'settings') {
    const readout = document.getElementById('preview-readout');
    if (readout) {
      readout.textContent = `${clock.timeLabel} · ${atmo.periodLabel}`;
    }
  }
}

function scheduleNextMinuteTick() {
  if (appState.liveTimerId !== null) {
    window.clearTimeout(appState.liveTimerId);
    appState.liveTimerId = null;
  }
  if (!appState.schedule) return;

  const clock = getClockNow(appState.schedule.meta.timezone, null);
  // Wake up cleanly 250ms after the next minute boundary (zero wasted 15s repaints)
  const msUntilNextMinute = Math.max(1000, (60 - clock.seconds) * 1000 + 250);

  appState.liveTimerId = window.setTimeout(() => {
    if (store.getState().previewMinutes === null && document.visibilityState === 'visible') {
      const nextClock = getClockNow(appState.schedule.meta.timezone, null);
      const nextKey = `${nextClock.dayKey}:${nextClock.minutes}`;
      if (nextKey !== appState.lastLiveMinuteKey) {
        renderApp();
      }
    }
    scheduleNextMinuteTick();
  }, msUntilNextMinute);
}

/* ==========================================================================
   Event Delegation
   ========================================================================== */

document.addEventListener('click', (event) => {
  const target = event.target.closest('[data-action]');
  if (!target) return;

  const action = target.dataset.action;

  if (action === 'switch-tab') {
    const nextTab = target.dataset.tab;
    if (nextTab && nextTab !== appState.activeTab) {
      appState.activeTab = nextTab;
      renderApp();
      window.scrollTo({ top: 0, behavior: 'instant' });
    }
    return;
  }

  if (action === 'select-day' || action === 'jump-day') {
    const day = target.dataset.day;
    if (WEEKDAYS.includes(day)) {
      appState.selectedDay = day;
      renderApp();
    }
    return;
  }

  if (action === 'jump-day-from-sheet') {
    const day = target.dataset.day;
    if (WEEKDAYS.includes(day)) {
      appState.selectedDay = day;
      appState.activeTab = 'today';
      closeSheet();
      renderApp();
      window.scrollTo({ top: 0, behavior: 'instant' });
    }
    return;
  }

  if (action === 'select-cal-sem') {
    const sem = target.dataset.sem;
    if ((sem === 'odd' || sem === 'even') && appState.calendarSem !== sem) {
      appState.calendarSem = sem;
      const clock = getClockNow(appState.schedule.meta.timezone, store.getState().previewMinutes);
      appState.calendarMonth = getDefaultMonthForSemester(appState.calendar, sem, clock.isoDate);
      renderApp();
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
    store.setTheme(target.dataset.value);
    renderSheet();
    return;
  }

  if (action === 'set-lab') {
    store.setLabBatch(target.dataset.value);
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
});

// rAF-throttled live preview during drag; persists to localStorage on release ('change')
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
        if (appState.pendingSliderMinutes !== null) {
          store.setPreviewMinutes(appState.pendingSliderMinutes, { persist: false });
        }
      });
    }
  }
});

sheetDialogEl.addEventListener('change', (event) => {
  if (event.target && event.target.id === 'time-preview-slider') {
    const mins = Number(event.target.value);
    store.setPreviewMinutes(mins, { persist: true });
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
  }
});

sheetBackdropEl.addEventListener('click', closeSheet);

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && appState.sheet) {
    closeSheet();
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

store.subscribe(() => {
  renderApp();
});

/* ==========================================================================
   Service Worker Registration & Bootstrap
   ========================================================================== */

async function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) {
    appState.swStatus = 'Offline unsupported';
    return;
  }
  try {
    const reg = await navigator.serviceWorker.register('./sw.js', {
      scope: './',
      updateViaCache: 'none'
    });
    appState.swStatus =
      reg.active || reg.installing || reg.waiting ? 'Offline cache ready' : 'Service worker active';
  } catch {
    appState.swStatus = 'Online only';
  }
}

async function init() {
  try {
    const [scheduleRes, calendarRes] = await Promise.all([
      fetch('./schedule.json', { credentials: 'same-origin' }),
      fetch('./calendar.json', { credentials: 'same-origin' }).catch(() => null)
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

    renderApp();
    registerServiceWorker();
    scheduleNextMinuteTick();

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        if (store.getState().previewMinutes === null) {
          const nextClock = getClockNow(appState.schedule.meta.timezone, null);
          if (`${nextClock.dayKey}:${nextClock.minutes}` !== appState.lastLiveMinuteKey) {
            renderApp();
          }
        }
        scheduleNextMinuteTick();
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
