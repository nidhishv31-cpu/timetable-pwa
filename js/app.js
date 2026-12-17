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
  computeAtmosphere,
  computeLiveStatus,
  computeWeeklyHours,
  formatDurationCompact,
  formatMinutesToHHMM,
  getClockNow,
  getDayLabel,
  resolveSlotCourses,
  validateSchedule
} from './time-engine.js';
import { icon } from './icons.js';

const store = createStore();
const mediaDark = window.matchMedia('(prefers-color-scheme: dark)');
const SAFE_CODE_RE = /^[A-Z0-9]{2,16}$/;

const appState = {
  schedule: null,
  activeTab: 'today',         // 'today' | 'week' | 'courses'
  selectedDay: null,          // 'mon'..'fri'
  sheet: null,                // null | { type: 'settings' } | { type: 'venue', code } | { type: 'detail', cell }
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

function renderLiveStatusCard(schedule, clock, atmo) {
  const prefs = store.getState();
  const status = computeLiveStatus(schedule, clock, prefs.labBatch);

  let bodyHtml = '';

  if (status.mode === 'active') {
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
        <span class="status-meta-item mono">${icon('clock', 14)} ${escapeHtml(block.start)}–${escapeHtml(
      block.end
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
        <span class="status-meta-item mono">${icon('clock', 14)} ${escapeHtml(block.start)}–${escapeHtml(
      block.end
    )}</span>
        <span class="status-meta-item">${icon('user', 14)} ${escapeHtml(facultyText)}</span>
        ${renderVenuePillHtml(primaryCourse)}
      </div>
    `;
  } else {
    const isWeekend = status.mode === 'weekend';
    const nextTimeline = buildDayTimeline(schedule, status.nextDayKey, prefs.labBatch);
    const firstNextStart = nextTimeline.classes[0] ? nextTimeline.classes[0].start : '08:45';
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
      <div class="day-track-wrap">
        <div class="day-track-meta">
          <span class="mono">${escapeHtml(schedule.meta.academicDay.start)}</span>
          <span>${escapeHtml(atmo.periodLabel)} · ${Math.round(status.dayProgressPct)}% of day</span>
          <span class="mono">${escapeHtml(schedule.meta.academicDay.end)}</span>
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
  const subtitleText =
    appState.activeTab === 'courses'
      ? `Section ${escapeHtml(schedule.meta.section)} · ${Object.keys(schedule.courses).length} courses`
      : `${escapeHtml(shortDay)}, ${escapeHtml(clock.dateLabel)} · <span class="mono">${escapeHtml(
          clock.timeLabel
        )} IST</span>`;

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
            <span>${escapeHtml(block.start)}–${escapeHtml(block.end)}</span>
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
          <span>${escapeHtml(block.start)}–${escapeHtml(block.end)}</span>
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
  const dayKey = appState.selectedDay || (clock.isWeekend ? 'mon' : clock.dayKey);
  const isViewingToday = !clock.isWeekend && dayKey === clock.dayKey;

  const { items, classes } = buildDayTimeline(schedule, dayKey, prefs.labBatch);

  const pillsHtml = schedule.days
    .map((d) => {
      const selected = d.key === dayKey;
      const isToday = !clock.isWeekend && d.key === clock.dayKey;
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
              <span class="mono">${escapeHtml(item.start)}–${escapeHtml(item.end)}</span>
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

  let gridHtml = `<div class="week-corner mono" style="grid-row:1;grid-column:1">Time</div>`;
  schedule.days.forEach((d, colIdx) => {
    const isToday = !clock.isWeekend && d.key === clock.dayKey;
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
    gridHtml += `
      <div class="week-time-cell mono" style="grid-row:${row};grid-column:1">
        <span>${escapeHtml(slot.start)}</span>
      </div>
    `;

    schedule.days.forEach((d, colIdx) => {
      const col = colIdx + 2;
      const cell = dayCellMaps[d.key][slot.id];
      const isToday = !clock.isWeekend && d.key === clock.dayKey;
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
      const subLabel = cell.isSplitLab ? 'Comm / DSP' : primaryCourse.shortTitle;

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
          aria-label="${escapeHtml(d.label)} ${escapeHtml(cell.start)} to ${escapeHtml(
        cell.end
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
          <span class="mono">${escapeHtml(brk.start)}–${escapeHtml(brk.end)}</span>
          <span>·</span>
          <span>${escapeHtml(brk.label)}</span>
        </div>
      `;
      currentRow++;
    }
  }

  viewEl.innerHTML = `
    <p class="week-note">Tap any class for faculty and venue details. Slots 1–8 (${escapeHtml(
      schedule.meta.academicDay.start
    )}–${escapeHtml(schedule.meta.academicDay.end)}).</p>
    <div class="week-grid-card">
      <div class="week-grid" role="grid" aria-label="Weekly timetable">
        ${gridHtml}
      </div>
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
      { min: 555, hhmm: '09:15', label: 'Morning' },
      { min: 750, hhmm: '12:30', label: 'Midday' },
      { min: 945, hhmm: '15:45', label: 'Afternoon' },
      { min: 1140, hhmm: '19:00', label: 'Evening' }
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
          <span class="mono" style="font-size:var(--text-xs);color:var(--text-tertiary)">Mon &amp; Fri</span>
        </div>
        <div class="segmented segmented--stacked" role="group" aria-label="Lab batch preference">
          <button type="button" class="segmented-btn" data-action="set-lab" data-value="both" aria-pressed="${
            prefs.labBatch === 'both'
          }">Both Labs</button>
          <button type="button" class="segmented-btn" data-action="set-lab" data-value="mon-comm" aria-pressed="${
            prefs.labBatch === 'mon-comm'
          }">Mon: Comm / Fri: DSP</button>
          <button type="button" class="segmented-btn" data-action="set-lab" data-value="mon-dsp" aria-pressed="${
            prefs.labBatch === 'mon-dsp'
          }">Mon: DSP / Fri: Comm</button>
        </div>
        <p class="sheet-helper">Filters the split lab sessions on Monday (08:45–10:45) and Friday (15:15–17:15).</p>
      </div>

      <div class="sheet-section">
        <div class="sheet-label">
          <span>Preview Time of Day</span>
          <span class="mono" id="preview-readout" style="color:var(--accent)">${escapeHtml(
            formatMinutesToHHMM(sliderValue)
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
                <span class="mono">${p.hhmm}</span>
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
          <span>Section ${escapeHtml(appState.schedule.meta.section)} · Asia/Kolkata</span>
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
      start
    )}–${escapeHtml(end)}</span>
          </div>
        </div>
      </div>
      ${blocksHtml}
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
    appState.selectedDay = clock.isWeekend ? 'mon' : clock.dayKey;
  }

  const { atmo } = applyThemeAndAtmosphere(clock);
  renderHeader(appState.schedule, clock, atmo);
  renderTabBar();

  if (appState.activeTab === 'today') {
    renderTodayView(appState.schedule, clock);
  } else if (appState.activeTab === 'week') {
    renderWeekView(appState.schedule, clock);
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
    const response = await fetch('./schedule.json', { credentials: 'same-origin' });
    if (!response.ok) throw new Error('Failed to load schedule.json');
    const raw = await response.json();
    appState.schedule = validateSchedule(raw);
    appState.courseDaysMap = precomputeCourseDays(appState.schedule);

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
