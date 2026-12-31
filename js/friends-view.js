/* ==========================================================================
   Timetable PWA — Lazy-Loaded Friends' Timetable View
   Auto-daily schedule + shared free-slot finder & weekly grid
   ========================================================================== */

import {
  WEEKDAYS,
  buildDayTimeline,
  computeLiveStatus,
  formatBlockLength,
  formatDurationCompact,
  formatTimeParts12H,
  formatTimeRange12H,
  getCalendarDay,
  getDayLabel,
  parseTimeToMinutes
} from './time-engine.js';
import { icon } from './icons.js';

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

function getEffectiveTodayDayKey(calendar, clock) {
  const calDay = getCalendarDay(calendar, clock.isoDate);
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

function renderFriendStatusCard({ friend, friendSchedule, mySchedule, calendar, clock, dayKey, escapeHtml }) {
  const calDay = getCalendarDay(calendar, clock.isoDate);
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
      : '<span class="u-text-tertiary">No overlapping free slots</span>';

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

function renderFriendWeekGrid({ friend, friendSchedule, calendar, clock, escapeHtml, getCourseRailVar }) {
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

  const effectiveToday = getEffectiveTodayDayKey(calendar, clock);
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

export function renderFriendsViewHtml({
  schedule,
  calendar,
  friends,
  selectedFriendId,
  friendDay,
  friendViewMode,
  clock,
  escapeHtml,
  getCourseRailVar
}) {
  if (!Array.isArray(friends) || friends.length === 0) {
    return {
      selectedFriendId,
      friendDay,
      html: `
        <div class="class-card">
          <h2 class="class-title">No friends' timetables yet</h2>
          <p class="status-done-desc">Add a friend's schedule to friends.json to view it automatically by day.</p>
        </div>
      `
    };
  }

  const friend = friends.find((f) => f.id === selectedFriendId) || friends[0];
  const effectiveTodayKey = getEffectiveTodayDayKey(calendar, clock);
  const activeDayKey = friendDay && WEEKDAYS.includes(friendDay) ? friendDay : effectiveTodayKey;

  const friendSchedule = getFriendScheduleObj(friend, schedule);
  const isViewingToday = activeDayKey === effectiveTodayKey && !clock.isWeekend;

  const chipsHtml = friends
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
          friendViewMode === 'day'
        }">Day</button>
        <button type="button" class="friend-view-btn" data-action="set-friend-view" data-mode="week" aria-pressed="${
          friendViewMode === 'week'
        }">Week</button>
      </div>
    </div>
  `;

  const statusCardHtml = renderFriendStatusCard({
    friend,
    friendSchedule,
    mySchedule: schedule,
    calendar,
    clock,
    dayKey: activeDayKey,
    escapeHtml
  });

  if (friendViewMode === 'week') {
    return {
      selectedFriendId: friend.id,
      friendDay: activeDayKey,
      html: `${toolbarHtml}${statusCardHtml}${renderFriendWeekGrid({
        friend,
        friendSchedule,
        calendar,
        clock,
        escapeHtml,
        getCourseRailVar
      })}`
    };
  }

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
            <div class="class-footer u-mt-8">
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

  const autoNote = isViewingToday
    ? `Showing ${getDayLabel(activeDayKey)} automatically`
    : `Viewing ${getDayLabel(activeDayKey)} · Today is ${getDayLabel(effectiveTodayKey)}`;

  return {
    selectedFriendId: friend.id,
    friendDay: activeDayKey,
    html: `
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
    `
  };
}
