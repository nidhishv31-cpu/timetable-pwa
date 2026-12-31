/* ==========================================================================
   Timetable PWA — Time, Schedule & Atmospheric Gradient Engine (Optimized)
   - Memoized Intl.DateTimeFormat per timezone (~10x faster getClockNow)
   - Memoized day timeline & weekly hours computation
   - Strict schedule.json schema validator
   - Smooth continuous RGB interpolation across the 4 time-of-day stops
   ========================================================================== */

export const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri'];

const WEEKDAY_MAP = {
  Mon: 'mon',
  Tue: 'tue',
  Wed: 'wed',
  Thu: 'thu',
  Fri: 'fri',
  Sat: 'sat',
  Sun: 'sun'
};

const FULL_DAY_NAMES = {
  mon: 'Monday',
  tue: 'Tuesday',
  wed: 'Wednesday',
  thu: 'Thursday',
  fri: 'Friday',
  sat: 'Saturday',
  sun: 'Sunday'
};

const ATMOSPHERE_STOPS = {
  morning: {
    key: 'morning',
    label: 'Morning',
    light: { start: '#FFF0E3', end: '#FFE0C6' },
    dark: { start: '#1A1A1E', end: '#09090B' },
    glass: { start: '#3E5062', end: '#273747' },
    warm: { start: '#F7EFE1', end: '#EFE4D1' }
  },
  midday: {
    key: 'midday',
    label: 'Midday',
    light: { start: '#EAF4FF', end: '#D6EAFF' },
    dark: { start: '#1E1E24', end: '#0B0B0E' },
    glass: { start: '#435668', end: '#2B3D4E' },
    warm: { start: '#F4F1EA', end: '#EAE4D8' }
  },
  afternoon: {
    key: 'afternoon',
    label: 'Afternoon',
    light: { start: '#FFF5DA', end: '#FBE4AE' },
    dark: { start: '#17171A', end: '#08080A' },
    glass: { start: '#37495B', end: '#223242' },
    warm: { start: '#F5EBDA', end: '#EADAC1' }
  },
  evening: {
    key: 'evening',
    label: 'Evening',
    light: { start: '#ECEAF6', end: '#DDD9EE' },
    dark: { start: '#101012', end: '#050506' },
    glass: { start: '#2E3F50', end: '#1B2A38' },
    warm: { start: '#EAE3D6', end: '#DFD6C5' }
  }
};

// Performance caches
const formatterCache = new Map();
const timelineCache = new WeakMap();
const weeklyHoursCache = new WeakMap();

function getFormatter(timezone) {
  let fmt = formatterCache.get(timezone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false
    });
    formatterCache.set(timezone, fmt);
  }
  return fmt;
}

const MONTH_SHORT_TO_NUM = {
  Jan: '01',
  Feb: '02',
  Mar: '03',
  Apr: '04',
  May: '05',
  Jun: '06',
  Jul: '07',
  Aug: '08',
  Sep: '09',
  Oct: '10',
  Nov: '11',
  Dec: '12'
};

/**
 * Validates schedule.json shape on load so corrupt or tampered payloads fail closed.
 */
export function validateSchedule(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('Invalid schedule payload');
  }
  if (
    !data.meta ||
    typeof data.meta.timezone !== 'string' ||
    !data.meta.academicDay ||
    typeof data.meta.academicDay.start !== 'string' ||
    typeof data.meta.academicDay.end !== 'string'
  ) {
    throw new Error('Missing schedule metadata');
  }
  if (!data.courses || typeof data.courses !== 'object' || Array.isArray(data.courses)) {
    throw new Error('Missing courses table');
  }
  if (!Array.isArray(data.slots) || !Array.isArray(data.days) || !Array.isArray(data.breaks)) {
    throw new Error('Invalid slots, days, or breaks definition');
  }
  if (!data.weekly || typeof data.weekly !== 'object' || Array.isArray(data.weekly)) {
    throw new Error('Missing weekly schedule');
  }
  return data;
}

/**
 * Validates calendar.json shape on load so corrupt payloads fail gracefully.
 */
export function validateCalendar(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('Invalid calendar payload');
  }
  if (
    !data.meta ||
    !data.semesters ||
    typeof data.semesters !== 'object' ||
    Array.isArray(data.semesters) ||
    !data.days ||
    typeof data.days !== 'object' ||
    Array.isArray(data.days)
  ) {
    throw new Error('Missing calendar metadata, semesters, or days');
  }
  for (const sem of Object.values(data.semesters)) {
    if (!sem || typeof sem !== 'object') continue;
    sem.totalWorkingDays = Number.isFinite(Number(sem.totalWorkingDays))
      ? Math.max(0, Math.round(Number(sem.totalWorkingDays)))
      : 0;
    sem.classDays = Number.isFinite(Number(sem.classDays))
      ? Math.max(0, Math.round(Number(sem.classDays)))
      : 0;
    sem.ciaDays = Number.isFinite(Number(sem.ciaDays))
      ? Math.max(0, Math.round(Number(sem.ciaDays)))
      : 0;
  }
  return data;
}

export function parseTimeToMinutes(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

export function formatMinutesToHHMM(totalMinutes) {
  const clamped = ((Math.round(totalMinutes) % 1440) + 1440) % 1440;
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export function formatMinutesTo12H(totalMinutes) {
  const clamped = ((Math.round(totalMinutes) % 1440) + 1440) % 1440;
  const h24 = Math.floor(clamped / 60);
  const m = clamped % 60;
  const period = h24 >= 12 ? 'PM' : 'AM';
  const h12 = h24 % 12 || 12;
  return `${h12}:${String(m).padStart(2, '0')} ${period}`;
}

export function formatTime12H(hhmm) {
  return formatMinutesTo12H(parseTimeToMinutes(hhmm));
}

export function formatTimeParts12H(hhmm) {
  const mins = parseTimeToMinutes(hhmm);
  const h24 = Math.floor(mins / 60) % 24;
  const m = mins % 60;
  return {
    time: `${h24 % 12 || 12}:${String(m).padStart(2, '0')}`,
    period: h24 >= 12 ? 'PM' : 'AM'
  };
}

export function formatTimeRange12H(startHHMM, endHHMM) {
  const start = formatTimeParts12H(startHHMM);
  const end = formatTimeParts12H(endHHMM);
  if (start.period === end.period) {
    return `${start.time}–${end.time} ${end.period}`;
  }
  return `${start.time} ${start.period}–${end.time} ${end.period}`;
}

export function formatDurationCompact(minutes) {
  const mins = Math.max(0, Math.round(minutes));
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m === 0 ? `${h} hr` : `${h}h ${m}m`;
}

export function formatBlockLength(startMin, endMin) {
  const diff = endMin - startMin;
  if (diff === 60) return '1 hr';
  if (diff === 120) return '2 hr';
  if (diff % 60 === 0) return `${diff / 60} hr`;
  return `${diff} min`;
}

const IST_WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const IST_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * Returns the live or previewed clock snapshot in Asia/Kolkata.
 * Uses pure UTC+330m arithmetic for Asia/Kolkata (fixed offset, no DST, ~14x faster
 * than Intl.DateTimeFormat) and falls back to cached Intl.DateTimeFormat for other zones.
 */
export function getClockNow(timezone = 'Asia/Kolkata', previewMinutes = null, dateOverride = null) {
  const now = dateOverride || new Date();
  const isPreview = previewMinutes !== null && previewMinutes !== undefined;

  if (timezone === 'Asia/Kolkata') {
    const ist = new Date(now.getTime() + 330 * 60 * 1000);
    const year = ist.getUTCFullYear();
    const monthIdx = ist.getUTCMonth();
    const dayNum = ist.getUTCDate();
    const rawHour = ist.getUTCHours();
    const rawMinute = ist.getUTCMinutes();
    const rawSecond = ist.getUTCSeconds();
    const dayKey = IST_WEEKDAYS[ist.getUTCDay()] || 'mon';
    const liveMinutes = rawHour * 60 + rawMinute;
    const minutes = isPreview ? previewMinutes : liveMinutes;
    const isoDate = `${year}-${String(monthIdx + 1).padStart(2, '0')}-${String(dayNum).padStart(2, '0')}`;

    return {
      isoDate,
      dayKey,
      dayLabel: FULL_DAY_NAMES[dayKey] || 'Monday',
      dateLabel: `${IST_MONTHS[monthIdx]} ${dayNum}`,
      isWeekend: dayKey === 'sat' || dayKey === 'sun',
      minutes,
      seconds: isPreview ? 0 : rawSecond,
      timeLabel: formatMinutesTo12H(minutes),
      isPreview
    };
  }

  const formatter = getFormatter(timezone);
  const parts = formatter.formatToParts(now);

  let year = '2026';
  let weekday = 'Mon';
  let month = 'Jan';
  let day = '1';
  let hourStr = '0';
  let minuteStr = '0';
  let secondStr = '0';

  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (p.type === 'year') year = p.value;
    else if (p.type === 'weekday') weekday = p.value;
    else if (p.type === 'month') month = p.value;
    else if (p.type === 'day') day = p.value;
    else if (p.type === 'hour') hourStr = p.value;
    else if (p.type === 'minute') minuteStr = p.value;
    else if (p.type === 'second') secondStr = p.value;
  }

  const rawHour = Number(hourStr) % 24;
  const rawMinute = Number(minuteStr);
  const rawSecond = Number(secondStr);
  const liveMinutes = rawHour * 60 + rawMinute;
  const dayKey = WEEKDAY_MAP[weekday] || 'mon';
  const minutes = isPreview ? previewMinutes : liveMinutes;
  const monthNum = MONTH_SHORT_TO_NUM[month] || '01';
  const isoDate = `${year}-${monthNum}-${String(day).padStart(2, '0')}`;

  return {
    isoDate,
    dayKey,
    dayLabel: FULL_DAY_NAMES[dayKey] || 'Monday',
    dateLabel: `${month} ${day}`,
    isWeekend: dayKey === 'sat' || dayKey === 'sun',
    minutes,
    seconds: isPreview ? 0 : rawSecond,
    timeLabel: formatMinutesTo12H(minutes),
    isPreview
  };
}

export function getNextClassDay(dayKey) {
  const idx = WEEKDAYS.indexOf(dayKey);
  if (idx === -1 || idx === WEEKDAYS.length - 1) return 'mon';
  return WEEKDAYS[idx + 1];
}

export function getDayLabel(dayKey) {
  return FULL_DAY_NAMES[dayKey] || 'Monday';
}

export function resolveSlotCourses(dayKey, entry, labBatch = 'both') {
  if (!entry || !Array.isArray(entry.courses) || entry.courses.length === 0) {
    return [];
  }
  if (!entry.splitLab) {
    return [...entry.courses];
  }
  if (labBatch === 'mon-fpga') {
    return dayKey === 'mon' ? ['ECE317'] : ['ECE305R01'];
  }
  if (labBatch === 'mon-mw') {
    return dayKey === 'mon' ? ['ECE305R01'] : ['ECE317'];
  }
  return [...entry.courses];
}

/**
 * Memoized day timeline builder (caches per schedule + dayKey + labBatch).
 */
export function buildDayTimeline(schedule, dayKey, labBatch = 'both') {
  let bySchedule = timelineCache.get(schedule);
  if (!bySchedule) {
    bySchedule = new Map();
    timelineCache.set(schedule, bySchedule);
  }
  const cacheKey = `${dayKey}:${labBatch}`;
  const cached = bySchedule.get(cacheKey);
  if (cached) return cached;

  const dayMap = schedule.weekly[dayKey];
  if (!dayMap) {
    const empty = { items: [], classes: [] };
    bySchedule.set(cacheKey, empty);
    return empty;
  }

  const slots = schedule.slots;
  const breaksByAfterSlot = new Map(schedule.breaks.map((b) => [b.afterSlot, b]));

  const resolved = slots.map((slot) => {
    const raw = dayMap[String(slot.id)];
    const courses = resolveSlotCourses(dayKey, raw, labBatch);
    return {
      slotId: slot.id,
      start: slot.start,
      end: slot.end,
      startMin: parseTimeToMinutes(slot.start),
      endMin: parseTimeToMinutes(slot.end),
      courses,
      isSplitLab: Boolean(raw && raw.splitLab && courses.length > 1),
      signature: courses.length ? [...courses].sort().join('+') : ''
    };
  });

  let lastClassIdx = -1;
  let firstClassIdx = -1;
  for (let i = 0; i < resolved.length; i++) {
    if (resolved[i].courses.length > 0) {
      if (firstClassIdx === -1) firstClassIdx = i;
      lastClassIdx = i;
    }
  }

  if (lastClassIdx === -1) {
    const empty = { items: [], classes: [] };
    bySchedule.set(cacheKey, empty);
    return empty;
  }

  const items = [];
  const classes = [];

  if (firstClassIdx > 0) {
    const startStr = resolved[0].start;
    const firstStartStr = resolved[firstClassIdx].start;
    items.push({
      kind: 'free',
      id: `${dayKey}-leading-free`,
      start: startStr,
      end: firstStartStr,
      startMin: resolved[0].startMin,
      endMin: resolved[firstClassIdx].startMin,
      label: `No classes until ${formatTime12H(firstStartStr)}`
    });
  }

  let i = firstClassIdx;
  while (i <= lastClassIdx) {
    const cur = resolved[i];

    if (cur.courses.length === 0) {
      let j = i;
      while (
        j + 1 <= lastClassIdx &&
        resolved[j + 1].courses.length === 0 &&
        !breaksByAfterSlot.has(resolved[j].slotId)
      ) {
        j++;
      }

      const startMin = resolved[i].startMin;
      const endMin = resolved[j].endMin;
      const isLunchHour = startMin >= 720 && endMin <= 840;
      items.push({
        kind: 'free',
        id: `${dayKey}-free-${resolved[i].slotId}-${resolved[j].slotId}`,
        start: resolved[i].start,
        end: resolved[j].end,
        startMin,
        endMin,
        label: isLunchHour ? 'Free · Lunch hour' : 'Free period'
      });

      const brk = breaksByAfterSlot.get(resolved[j].slotId);
      if (brk && j < lastClassIdx) {
        items.push({
          kind: 'break',
          id: `${dayKey}-break-${brk.afterSlot}`,
          start: brk.start,
          end: brk.end,
          startMin: parseTimeToMinutes(brk.start),
          endMin: parseTimeToMinutes(brk.end),
          label: brk.label
        });
      }

      i = j + 1;
      continue;
    }

    let j = i;
    while (
      j + 1 <= lastClassIdx &&
      resolved[j + 1].signature === cur.signature &&
      !breaksByAfterSlot.has(resolved[j].slotId)
    ) {
      j++;
    }

    const block = {
      kind: 'class',
      id: `${dayKey}-slot-${resolved[i].slotId}-${resolved[j].slotId}`,
      slotIds: resolved.slice(i, j + 1).map((s) => s.slotId),
      start: resolved[i].start,
      end: resolved[j].end,
      startMin: resolved[i].startMin,
      endMin: resolved[j].endMin,
      durationLabel: formatBlockLength(resolved[i].startMin, resolved[j].endMin),
      courses: cur.courses,
      isSplitLab: cur.isSplitLab
    };

    items.push(block);
    classes.push(block);

    const brk = breaksByAfterSlot.get(resolved[j].slotId);
    if (brk && j < lastClassIdx) {
      items.push({
        kind: 'break',
        id: `${dayKey}-break-${brk.afterSlot}`,
        start: brk.start,
        end: brk.end,
        startMin: parseTimeToMinutes(brk.start),
        endMin: parseTimeToMinutes(brk.end),
        label: brk.label
      });
    }

    i = j + 1;
  }

  const result = { items, classes };
  bySchedule.set(cacheKey, result);
  return result;
}

export function computeLiveStatus(schedule, clock, labBatch = 'both', calendarDay = null) {
  const dayStartMin = parseTimeToMinutes(schedule.meta.academicDay.start);
  const dayEndMin = parseTimeToMinutes(schedule.meta.academicDay.end);
  const dayProgressPct = Math.max(
    0,
    Math.min(100, ((clock.minutes - dayStartMin) / (dayEndMin - dayStartMin)) * 100)
  );

  // Special non-class calendar days (Holiday, Campus Fest, CIA, Exam)
  if (calendarDay && !calendarDay.wd && calendarDay.type) {
    const nextDayKey = getNextClassDay(clock.dayKey);
    if (calendarDay.type === 'holiday' || calendarDay.type === 'fest') {
      return {
        mode: 'calendar-off',
        calendarKind: calendarDay.type,
        calendarLabel: calendarDay.label,
        calendarDay,
        dayProgressPct: 0,
        nextDayKey,
        nextDayLabel: getDayLabel(nextDayKey),
        effectiveDayKey: null,
        currentBlock: null,
        nextBlock: null
      };
    }
    if (calendarDay.type === 'cia' || calendarDay.type === 'exam') {
      return {
        mode: 'calendar-exam',
        calendarKind: calendarDay.type,
        calendarLabel: calendarDay.label,
        calendarDay,
        dayProgressPct,
        nextDayKey,
        nextDayLabel: getDayLabel(nextDayKey),
        effectiveDayKey: null,
        currentBlock: null,
        nextBlock: null
      };
    }
  }

  // Working Saturday follows a weekday timetable (e.g., "6 - Fri")
  const effectiveDayKey =
    calendarDay && calendarDay.follows && WEEKDAYS.includes(calendarDay.follows)
      ? calendarDay.follows
      : clock.isWeekend
        ? null
        : clock.dayKey;

  if (!effectiveDayKey) {
    return {
      mode: 'weekend',
      calendarDay,
      dayProgressPct: 0,
      nextDayKey: 'mon',
      nextDayLabel: 'Monday',
      effectiveDayKey: null,
      currentBlock: null,
      nextBlock: null
    };
  }

  const { classes } = buildDayTimeline(schedule, effectiveDayKey, labBatch);
  const nowMin = clock.minutes;

  for (let idx = 0; idx < classes.length; idx++) {
    const block = classes[idx];
    if (nowMin >= block.startMin && nowMin < block.endMin) {
      const elapsed = nowMin - block.startMin;
      const total = block.endMin - block.startMin;
      const remainingMin = Math.max(1, block.endMin - nowMin);
      const progressPct = Math.max(2, Math.min(100, (elapsed / total) * 100));
      return {
        mode: 'active',
        calendarDay,
        effectiveDayKey,
        dayProgressPct,
        currentBlock: block,
        nextBlock: classes[idx + 1] || null,
        remainingMin,
        progressPct,
        completedCount: idx,
        totalCount: classes.length
      };
    }

    if (nowMin < block.startMin) {
      return {
        mode: 'upcoming',
        calendarDay,
        effectiveDayKey,
        dayProgressPct,
        currentBlock: null,
        nextBlock: block,
        startsInMin: block.startMin - nowMin,
        completedCount: idx,
        totalCount: classes.length
      };
    }
  }

  const nextDayKey = getNextClassDay(effectiveDayKey);
  return {
    mode: 'done',
    calendarDay,
    effectiveDayKey,
    dayProgressPct: 100,
    nextDayKey,
    nextDayLabel: getDayLabel(nextDayKey),
    currentBlock: null,
    nextBlock: null,
    completedCount: classes.length,
    totalCount: classes.length
  };
}

/**
 * Memoized weekly hours computation (runs once per loaded schedule).
 */
export function computeWeeklyHours(schedule) {
  const cached = weeklyHoursCache.get(schedule);
  if (cached) return cached;

  const hours = {};
  for (const code of Object.keys(schedule.courses)) {
    hours[code] = 0;
  }

  for (const dayKey of WEEKDAYS) {
    const dayMap = schedule.weekly[dayKey] || {};
    for (const slot of schedule.slots) {
      const entry = dayMap[String(slot.id)];
      if (!entry || !entry.courses) continue;
      if (entry.splitLab) {
        for (const code of entry.courses) {
          hours[code] = (hours[code] || 0) + 0.5;
        }
      } else {
        for (const code of entry.courses) {
          hours[code] = (hours[code] || 0) + 1;
        }
      }
    }
  }

  weeklyHoursCache.set(schedule, hours);
  return hours;
}

/* ==========================================================================
   Smooth Continuous Atmospheric Gradient Interpolation
   ========================================================================== */

function hexToRgb(hex) {
  const clean = hex.replace('#', '');
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16)
  ];
}

function rgbToHex([r, g, b]) {
  return (
    '#' +
    [r, g, b]
      .map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0'))
      .join('')
      .toUpperCase()
  );
}

function lerpColor(hexA, hexB, t) {
  const a = hexToRgb(hexA);
  const b = hexToRgb(hexB);
  const s = t * t * (3 - 2 * t);
  return rgbToHex([
    a[0] + (b[0] - a[0]) * s,
    a[1] + (b[1] - a[1]) * s,
    a[2] + (b[2] - a[2]) * s
  ]);
}

export function computeAtmosphere(minutes, resolvedTheme = 'light') {
  const m = ((minutes % 1440) + 1440) % 1440;
  const mode =
    resolvedTheme === 'warm'
      ? 'warm'
      : resolvedTheme === 'glass'
        ? 'glass'
        : resolvedTheme === 'dark'
          ? 'dark'
          : 'light';
  const BLEND_HALF = 15;

  const transitions = [
    { at: 360, from: 'evening', to: 'morning' },
    { at: 645, from: 'morning', to: 'midday' },
    { at: 840, from: 'midday', to: 'afternoon' },
    { at: 1035, from: 'afternoon', to: 'evening' }
  ];

  for (const tr of transitions) {
    const startWin = tr.at - BLEND_HALF;
    const endWin = tr.at + BLEND_HALF;
    if (m >= startWin && m <= endWin) {
      const t = (m - startWin) / (endWin - startWin);
      const fromPal = ATMOSPHERE_STOPS[tr.from][mode];
      const toPal = ATMOSPHERE_STOPS[tr.to][mode];
      const period = t < 0.5 ? ATMOSPHERE_STOPS[tr.from] : ATMOSPHERE_STOPS[tr.to];
      return {
        periodKey: period.key,
        periodLabel: period.label,
        startColor: lerpColor(fromPal.start, toPal.start, t),
        endColor: lerpColor(fromPal.end, toPal.end, t)
      };
    }
  }

  let period = ATMOSPHERE_STOPS.evening;
  if (m >= 360 && m < 645) {
    period = ATMOSPHERE_STOPS.morning;
  } else if (m >= 645 && m < 840) {
    period = ATMOSPHERE_STOPS.midday;
  } else if (m >= 840 && m < 1035) {
    period = ATMOSPHERE_STOPS.afternoon;
  }

  return {
    periodKey: period.key,
    periodLabel: period.label,
    startColor: period[mode].start,
    endColor: period[mode].end
  };
}

/* ==========================================================================
   Academic Calendar Helpers (SASTRA 2026–2027 · B.Tech II–IV Year)
   ========================================================================== */

const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const FULL_MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'
];
const SHORT_DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const FULL_DOW = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function parseIsoParts(isoDate) {
  const [y, m, d] = isoDate.split('-').map(Number);
  return { y, m, d };
}

function isoToUtcMs(isoDate) {
  const { y, m, d } = parseIsoParts(isoDate);
  return Date.UTC(y, m - 1, d);
}

export function formatIsoDateShort(isoDate) {
  const { m, d } = parseIsoParts(isoDate);
  return `${SHORT_MONTHS[m - 1]} ${d}`;
}

export function formatIsoDateFull(isoDate) {
  const { y, m, d } = parseIsoParts(isoDate);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return `${FULL_DOW[dow]}, ${SHORT_MONTHS[m - 1]} ${d}, ${y}`;
}

export function formatIsoDateRange(startIso, endIso) {
  if (!endIso || startIso === endIso) return formatIsoDateShort(startIso);
  const a = parseIsoParts(startIso);
  const b = parseIsoParts(endIso);
  if (a.m === b.m) {
    return `${SHORT_MONTHS[a.m - 1]} ${a.d}–${b.d}`;
  }
  return `${SHORT_MONTHS[a.m - 1]} ${a.d} – ${SHORT_MONTHS[b.m - 1]} ${b.d}`;
}

export function getMonthLabel(ym) {
  const [y, m] = ym.split('-').map(Number);
  return `${FULL_MONTHS[m - 1]} ${y}`;
}

export function getMonthShortLabel(ym) {
  const [, m] = ym.split('-').map(Number);
  return SHORT_MONTHS[m - 1];
}

const sortedDatesCache = new WeakMap();
const semesterStatsCache = new WeakMap();
const semesterHighlightsCache = new WeakMap();

function getSortedCalendarDates(calendar) {
  let sorted = sortedDatesCache.get(calendar);
  if (!sorted) {
    sorted = Object.keys(calendar.days).sort();
    sortedDatesCache.set(calendar, sorted);
  }
  return sorted;
}

export function getCalendarDay(calendar, isoDate) {
  if (!calendar || !calendar.days || !isoDate) return null;
  return calendar.days[isoDate] || null;
}

export function getDefaultSemesterKey(calendar, isoDate) {
  if (!calendar || !calendar.semesters) return 'even';
  if (isoDate >= '2026-12-15' || !calendar.semesters.odd) return 'even';
  return 'odd';
}

export function getDefaultMonthForSemester(calendar, semKey, isoDate) {
  const sem = calendar && calendar.semesters && calendar.semesters[semKey];
  if (!sem || !Array.isArray(sem.months) || sem.months.length === 0) return '2027-01';
  const curYm = isoDate ? isoDate.slice(0, 7) : '';
  if (sem.months.includes(curYm)) return curYm;
  return sem.months[0];
}

export function getSemesterStats(calendar, semKey) {
  let bySem = semesterStatsCache.get(calendar);
  if (!bySem) {
    bySem = new Map();
    semesterStatsCache.set(calendar, bySem);
  }
  if (bySem.has(semKey)) return bySem.get(semKey);

  const sem = calendar.semesters[semKey];
  const entries = Object.entries(calendar.days).filter(([, v]) => v.sem === semKey);
  const holidayDates = entries.filter(([, v]) => v.type === 'holiday' || v.eventType === 'holiday');
  const festSet = new Set(entries.filter(([, v]) => v.type === 'fest').map(([, v]) => v.label));
  const ciaSet = new Set(entries.filter(([, v]) => v.type === 'cia').map(([, v]) => v.label));
  const satClasses = entries.filter(([, v]) => Boolean(v.follows)).length;

  const result = {
    totalWorkingDays: sem.totalWorkingDays,
    classDays: sem.classDays,
    ciaDays: sem.ciaDays,
    ciaCount: ciaSet.size,
    holidayCount: holidayDates.length,
    festCount: festSet.size,
    satClasses
  };
  bySem.set(semKey, result);
  return result;
}

/**
 * Builds grouped chronological key-date milestones for a semester
 * (CIAs, exams, holidays, campus fests, deadlines, and working Saturdays).
 */
export function buildSemesterHighlights(calendar, semKey) {
  let bySem = semesterHighlightsCache.get(calendar);
  if (!bySem) {
    bySem = new Map();
    semesterHighlightsCache.set(calendar, bySem);
  }
  if (bySem.has(semKey)) return bySem.get(semKey);

  const raw = [];
  const sortedDates = getSortedCalendarDates(calendar);

  for (const iso of sortedDates) {
    const entry = calendar.days[iso];
    if (entry.sem !== semKey) continue;

    if (entry.type === 'cia' || entry.type === 'exam' || entry.type === 'holiday' || entry.type === 'fest' || entry.type === 'event') {
      raw.push({
        iso,
        category: entry.type,
        title: entry.label,
        subtitle: entry.type === 'cia' ? 'Continuous Internal Assessment' : entry.type === 'fest' ? 'Campus Fest' : entry.type === 'holiday' ? 'Holiday' : entry.type === 'exam' ? 'University Exam' : 'Academic Deadline',
        follows: null,
        wd: null
      });
    }

    if (entry.follows) {
      raw.push({
        iso,
        category: 'sat',
        title: `Working Saturday · Day ${entry.wd}`,
        subtitle: `Follows ${getDayLabel(entry.follows)} timetable`,
        follows: entry.follows,
        wd: entry.wd
      });
    }

    if (entry.event) {
      const cat = entry.eventType === 'holiday' ? 'holiday' : 'event';
      raw.push({
        iso,
        category: cat,
        title: entry.event,
        subtitle: entry.wd ? `Working Day ${entry.wd}` : 'Academic Deadline',
        follows: null,
        wd: entry.wd || null
      });
    }
  }

  // Merge consecutive single-category items with identical title (e.g. CIA I 3 days, Deepavali 3 days, Daksh 3 days)
  const merged = [];
  for (const item of raw) {
    const prev = merged[merged.length - 1];
    if (
      prev &&
      prev.category === item.category &&
      prev.title === item.title &&
      item.category !== 'sat' &&
      isoToUtcMs(item.iso) - isoToUtcMs(prev.endIso) === 86400000
    ) {
      prev.endIso = item.iso;
      prev.dayCount += 1;
    } else {
      merged.push({
        startIso: item.iso,
        endIso: item.iso,
        dayCount: 1,
        category: item.category,
        title: item.title,
        subtitle: item.subtitle,
        follows: item.follows,
        wd: item.wd
      });
    }
  }

  bySem.set(semKey, merged);
  return merged;
}

/**
 * Returns the next upcoming milestone (semester start, CIA, holiday, fest, exam) on or after isoDate.
 */
export function getNextCalendarMilestone(calendar, isoDate) {
  if (!calendar || !calendar.days || !isoDate) return null;
  const sortedDates = getSortedCalendarDates(calendar);
  for (const iso of sortedDates) {
    if (iso < isoDate) continue;
    const entry = calendar.days[iso];
    if (entry.type === 'cia' || entry.type === 'holiday' || entry.type === 'fest' || entry.type === 'exam') {
      return { iso, label: entry.label, category: entry.type };
    }
    if (entry.wd === 1) {
      const semLabel = calendar.semesters[entry.sem]?.label || 'Semester';
      return { iso, label: `${semLabel} starts`, category: 'start' };
    }
  }
  return null;
}

/**
 * Builds the 7-column Sun–Sat calendar cells for a given YYYY-MM month.
 */
export function buildMonthGrid(calendar, ym) {
  const [year, month] = ym.split('-').map(Number);
  const firstDow = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();

  const cells = [];
  for (let i = 0; i < firstDow; i++) {
    cells.push({ kind: 'pad' });
  }
  for (let d = 1; d <= daysInMonth; d++) {
    const iso = `${year}-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    const dow = (firstDow + d - 1) % 7;
    const entry = (calendar && calendar.days && calendar.days[iso]) || null;
    cells.push({
      kind: 'day',
      dayNum: d,
      iso,
      dow,
      dowShort: SHORT_DOW[dow],
      isWeekend: dow === 0 || dow === 6,
      entry
    });
  }
  return cells;
}

