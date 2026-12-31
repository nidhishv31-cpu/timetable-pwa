/* ==========================================================================
   Timetable PWA — Lazy-Loaded Academic Calendar Tab View
   ========================================================================== */

import { buildDayAttendanceMap } from './attendance.js';
import {
  buildMonthGrid,
  buildSemesterHighlights,
  formatIsoDateFull,
  formatIsoDateRange,
  getDefaultMonthForSemester,
  getMonthLabel,
  getMonthShortLabel,
  getSemesterStats
} from './time-engine.js';
import { icon } from './icons.js';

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

export function renderCalendarViewHtml({
  calendar,
  clock,
  calendarMonth,
  calendarFilter,
  attState,
  escapeHtml
}) {
  if (!calendar) {
    return {
      activeMonth: calendarMonth,
      html: `
        <div class="class-card">
          <h2 class="class-title">Academic calendar unavailable</h2>
          <p class="status-done-desc">Reload the app while online to cache the 2026–27 academic calendar.</p>
        </div>
      `
    };
  }

  const semKey = 'even';
  const sem = calendar.semesters.even;
  const activeMonth =
    calendarMonth && sem.months.includes(calendarMonth)
      ? calendarMonth
      : getDefaultMonthForSemester(calendar, semKey, clock.isoDate);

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
  const filter = calendarFilter || 'all';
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

  return {
    activeMonth,
    html: `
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
          <span class="cal-legend-item"><span class="cal-legend-swatch cal-legend-swatch--wd"></span>Day #</span>
          <span class="cal-legend-item"><span class="cal-legend-swatch cal-legend-swatch--cia"></span>CIA</span>
          <span class="cal-legend-item"><span class="cal-legend-swatch cal-legend-swatch--holiday"></span>Holiday</span>
          <span class="cal-legend-item"><span class="cal-legend-swatch cal-legend-swatch--fest"></span>Fest</span>
          <span class="cal-legend-item"><span class="cal-legend-swatch cal-legend-swatch--event"></span>Sat / Event</span>
          <span class="cal-legend-item"><span class="cal-legend-swatch cal-legend-swatch--attended"></span>Attended</span>
          <span class="cal-legend-item"><span class="cal-legend-swatch cal-legend-swatch--missed"></span>Missed</span>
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
    `
  };
}
