/* ==========================================================================
   Timetable PWA — Time, Schedule & Atmospheric Gradient Engine (Role 2)
   - Strict Asia/Kolkata clock with optional preview time override
   - Lab batch resolution & automatic consecutive slot merging
   - Live status & countdown computation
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

/**
 * Canonical time-of-day atmospheric stops matching tokens.css verbatim.
 * Boundaries:
 *   06:00 (360)  -> Morning  (06:00–10:45)
 *   10:45 (645)  -> Midday   (10:45–14:00)
 *   14:00 (840)  -> Afternoon(14:00–17:15)
 *   17:15 (1035) -> Evening  (17:15–06:00)
 */
const ATMOSPHERE_STOPS = {
  morning: {
    key: 'morning',
    label: 'Morning',
    light: { start: '#FDFBF7', end: '#EEF4FA' },
    dark: { start: '#0F141C', end: '#162030' }
  },
  midday: {
    key: 'midday',
    label: 'Midday',
    light: { start: '#FAFCFF', end: '#EDF3F8' },
    dark: { start: '#0E1117', end: '#141B29' }
  },
  afternoon: {
    key: 'afternoon',
    label: 'Afternoon',
    light: { start: '#FFFDF9', end: '#F8EFE4' },
    dark: { start: '#131110', end: '#211B16' }
  },
  evening: {
    key: 'evening',
    label: 'Evening',
    light: { start: '#F5F4F8', end: '#ECEEF2' },
    dark: { start: '#0B0C10', end: '#12141C' }
  }
};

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

/**
 * Returns the live or previewed clock snapshot in Asia/Kolkata.
 */
export function getClockNow(timezone = 'Asia/Kolkata', previewMinutes = null, dateOverride = null) {
  const now = dateOverride || new Date();
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  });

  const parts = {};
  for (const p of formatter.formatToParts(now)) {
    parts[p.type] = p.value;
  }

  const rawHour = Number(parts.hour) % 24;
  const rawMinute = Number(parts.minute);
  const rawSecond = Number(parts.second);
  const liveMinutes = rawHour * 60 + rawMinute;
  const dayKey = WEEKDAY_MAP[parts.weekday] || 'mon';
  const isPreview = previewMinutes !== null && previewMinutes !== undefined;
  const minutes = isPreview ? previewMinutes : liveMinutes;

  return {
    dayKey,
    dayLabel: FULL_DAY_NAMES[dayKey] || 'Monday',
    dateLabel: `${parts.month} ${parts.day}`,
    isWeekend: dayKey === 'sat' || dayKey === 'sun',
    minutes,
    seconds: isPreview ? 0 : rawSecond,
    timeLabel: formatMinutesToHHMM(minutes),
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

/**
 * Resolves split lab entries for Monday and Friday according to labBatch setting.
 */
export function resolveSlotCourses(dayKey, entry, labBatch = 'both') {
  if (!entry || !Array.isArray(entry.courses) || entry.courses.length === 0) {
    return [];
  }
  if (!entry.splitLab) {
    return [...entry.courses];
  }
  if (labBatch === 'mon-comm') {
    return dayKey === 'mon' ? ['ECE302R01'] : ['ECE205'];
  }
  if (labBatch === 'mon-dsp') {
    return dayKey === 'mon' ? ['ECE205'] : ['ECE302R01'];
  }
  // Default 'both': preserve canonical ordering (Comm Lab, DSP Lab)
  return ['ECE302R01', 'ECE205'];
}

/**
 * Builds the merged day timeline:
 * - Combines consecutive identical course blocks (e.g. Fri 08:45–10:45 INT301,
 *   Mon/Fri 2-hour labs) into a single block.
 * - Inserts slim break & free-hour dividers only inside the active day span
 *   (plus a clean single leading free-morning marker when classes start at 11:00).
 * - Omits trailing empty evening slots after the final class.
 */
export function buildDayTimeline(schedule, dayKey, labBatch = 'both') {
  const dayMap = schedule.weekly[dayKey];
  if (!dayMap) return { items: [], classes: [] };

  const slots = schedule.slots;
  const breaksByAfterSlot = new Map(schedule.breaks.map((b) => [b.afterSlot, b]));

  // Step 1: Resolve each slot to its normalized course list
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

  // Find last active class slot index so we drop empty trailing slots
  let lastClassIdx = -1;
  let firstClassIdx = -1;
  for (let i = 0; i < resolved.length; i++) {
    if (resolved[i].courses.length > 0) {
      if (firstClassIdx === -1) firstClassIdx = i;
      lastClassIdx = i;
    }
  }

  if (lastClassIdx === -1) {
    return { items: [], classes: [] };
  }

  const items = [];
  const classes = [];

  // Handle leading free morning (e.g., Wed/Thu when first class is Slot 3 at 11:00)
  if (firstClassIdx > 0) {
    const startStr = resolved[0].start;
    const firstStartStr = resolved[firstClassIdx].start;
    const startMin = resolved[0].startMin;
    const endMin = resolved[firstClassIdx].startMin;
    items.push({
      kind: 'free',
      id: `${dayKey}-leading-free`,
      start: startStr,
      end: firstStartStr,
      startMin,
      endMin,
      label: `No classes until ${firstStartStr}`
    });
  }

  // Step 2: Walk from firstClassIdx through lastClassIdx, merging adjacent identical slots
  let i = firstClassIdx;
  while (i <= lastClassIdx) {
    const cur = resolved[i];

    if (cur.courses.length === 0) {
      // Merge consecutive free slots (stopping before a scheduled break)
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

    // Class slot: merge consecutive identical slots unless separated by a break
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

  return { items, classes };
}

/**
 * Computes live status for today's hero header:
 * - 'active': currently in a class (includes progressPct & remainingMin)
 * - 'upcoming': before the next class today (includes startsInMin)
 * - 'done': all classes finished today (or weekend)
 */
export function computeLiveStatus(schedule, clock, labBatch = 'both') {
  const dayStartMin = parseTimeToMinutes(schedule.meta.academicDay.start);
  const dayEndMin = parseTimeToMinutes(schedule.meta.academicDay.end);
  const dayProgressPct = Math.max(
    0,
    Math.min(100, ((clock.minutes - dayStartMin) / (dayEndMin - dayStartMin)) * 100)
  );

  if (clock.isWeekend) {
    return {
      mode: 'weekend',
      dayProgressPct: 0,
      nextDayKey: 'mon',
      nextDayLabel: 'Monday',
      currentBlock: null,
      nextBlock: null
    };
  }

  const { classes } = buildDayTimeline(schedule, clock.dayKey, labBatch);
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
        dayProgressPct,
        currentBlock: null,
        nextBlock: block,
        startsInMin: block.startMin - nowMin,
        completedCount: idx,
        totalCount: classes.length
      };
    }
  }

  const nextDayKey = getNextClassDay(clock.dayKey);
  return {
    mode: 'done',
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
 * Computes weekly hours per course code from schedule.json.
 * Split lab blocks count as 2 hrs/week per lab course (each student attends
 * 1 split lab block per course across the two 2-hour lab sessions).
 */
export function computeWeeklyHours(schedule) {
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
        // Each lab runs 2 hrs/week per batch across the Mon & Fri split sessions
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
  // Smoothstep easing for gentle atmospheric transitions
  const s = t * t * (3 - 2 * t);
  return rgbToHex([
    a[0] + (b[0] - a[0]) * s,
    a[1] + (b[1] - a[1]) * s,
    a[2] + (b[2] - a[2]) * s
  ]);
}

/**
 * Computes the atmospheric gradient for any minute of the day (0..1439)
 * and resolved theme ('light' | 'dark').
 * Anchored exactly to the 4 canonical hex stops during core periods
 * (09:15, 12:30, 15:45, 19:00) with smooth 30-min blends across boundaries.
 */
export function computeAtmosphere(minutes, resolvedTheme = 'light') {
  const m = ((minutes % 1440) + 1440) % 1440;
  const mode = resolvedTheme === 'dark' ? 'dark' : 'light';

  // Period boundaries in minutes:
  // 360 (06:00), 645 (10:45), 840 (14:00), 1035 (17:15)
  const BLEND_HALF = 15; // 30-minute smooth transition centered on boundary

  const transitions = [
    { at: 360, from: 'evening', to: 'morning' },
    { at: 645, from: 'morning', to: 'midday' },
    { at: 840, from: 'midday', to: 'afternoon' },
    { at: 1035, from: 'afternoon', to: 'evening' }
  ];

  // Check if inside a boundary blend window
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
