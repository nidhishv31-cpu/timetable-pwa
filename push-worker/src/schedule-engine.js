/* ==========================================================================
   Timetable Push Schedule Engine
   Pure, timezone-safe IST evaluator for:
   1. Next-class heads-up (5 or 10 min before each class/lab)
   2. Free gap / break alert (start of free slot or break before a later class)
   3. "Both free" alert (start of overlapping free window with Sanjana)
   4. End-of-day attendance check-in (right after last class or at 5:15 PM)
   Automatically respects calendar.json holidays, CIA/fest days, & working Sats.
   ========================================================================== */

const WEEKDAY_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

export function parseTimeToMinutes(hhmm) {
  const [h, m] = String(hhmm).split(':').map(Number);
  return h * 60 + m;
}

export function formatMinutes12H(totalMinutes) {
  const normalized = ((totalMinutes % 1440) + 1440) % 1440;
  const h24 = Math.floor(normalized / 60);
  const m = normalized % 60;
  const period = h24 >= 12 ? 'PM' : 'AM';
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}:${String(m).padStart(2, '0')} ${period}`;
}

export function formatRange12H(startMin, endMin) {
  return `${formatMinutes12H(startMin)} – ${formatMinutes12H(endMin)}`;
}

/**
 * Extracts IST (UTC+05:30) date components from any Date / epoch ms.
 */
export function getIstParts(dateInput = Date.now()) {
  const ms = typeof dateInput === 'number' ? dateInput : dateInput.getTime();
  // IST has no DST and is fixed at UTC+5:30
  const ist = new Date(ms + 330 * 60 * 1000);
  const year = ist.getUTCFullYear();
  const month = ist.getUTCMonth() + 1;
  const day = ist.getUTCDate();
  const hours = ist.getUTCHours();
  const minutes = ist.getUTCMinutes();
  const weekdayIndex = ist.getUTCDay(); // 0=Sun..6=Sat
  const dateKey = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;

  return {
    dateKey,
    weekdayIndex,
    weekdayKey: WEEKDAY_KEYS[weekdayIndex],
    hours,
    minutes,
    totalMinutes: hours * 60 + minutes
  };
}

/**
 * Resolves the effective timetable day key ('mon'..'fri') for a given IST date,
 * or returns null on Sundays, non-working Saturdays, holidays, CIA, fest, exam,
 * or non-instructional / post-semester days.
 */
export function resolveActiveDayKey(istParts, calendar) {
  const calEntry = calendar?.days?.[istParts.dateKey] || null;

  if (calEntry) {
    if (calEntry.follows && ['mon', 'tue', 'wed', 'thu', 'fri'].includes(calEntry.follows)) {
      return calEntry.follows;
    }
    if (typeof calEntry.wd === 'number' && ['mon', 'tue', 'wed', 'thu', 'fri'].includes(istParts.weekdayKey)) {
      return istParts.weekdayKey;
    }
    // Non-class calendar entry (holiday, cia, fest, exam, non-working event)
    return null;
  }

  // When calendar.json defines explicit semesters & days, any unlisted date
  // (e.g. exam gap days, post-semester vacation, pre-semester break, non-working Sat/Sun)
  // has no regular classes.
  if (calendar?.days && Object.keys(calendar.days).length > 0 && calendar?.semesters) {
    const semesters = Object.values(calendar.semesters).filter(
      (s) => s && typeof s.start === 'string' && typeof s.end === 'string'
    );
    if (semesters.length > 0) {
      return null;
    }
  }

  // Fallback only when no calendar data is provided: Mon–Fri are class days
  if (['mon', 'tue', 'wed', 'thu', 'fri'].includes(istParts.weekdayKey)) {
    return istParts.weekdayKey;
  }
  return null;
}

function resolveCoursesForEntry(entry, dayKey, labBatch) {
  if (!entry || !Array.isArray(entry.courses) || entry.courses.length === 0) {
    return [];
  }
  if (!entry.splitLab || labBatch === 'both') {
    return entry.courses;
  }
  if (dayKey === 'mon') {
    return labBatch === 'mon-fpga' ? ['ECE317'] : ['ECE305R01'];
  }
  if (dayKey === 'thu') {
    return labBatch === 'mon-fpga' ? ['ECE305R01'] : ['ECE317'];
  }
  return entry.courses;
}

/**
 * Builds merged contiguous class blocks for a day (e.g. 2-hour labs merge into 1 block).
 */
export function buildDayBlocks(schedule, dayKey, labBatch = 'both', customVenues = {}) {
  const dayMap = schedule.weekly?.[dayKey] || {};
  const blocks = [];

  for (const slot of schedule.slots) {
    const entry = dayMap[String(slot.id)] || null;
    const courseCodes = resolveCoursesForEntry(entry, dayKey, labBatch);
    if (courseCodes.length === 0) continue;

    const startMin = parseTimeToMinutes(slot.start);
    const endMin = parseTimeToMinutes(slot.end);
    const signature = courseCodes.join('+');
    const prev = blocks[blocks.length - 1];

    if (prev && prev.signature === signature && prev.endMin === startMin) {
      prev.endMin = endMin;
      prev.slotIds.push(slot.id);
    } else {
      const courseObjs = courseCodes.map((c) => schedule.courses[c]).filter(Boolean);
      const title =
        courseObjs.length === 1
          ? courseObjs[0].shortTitle || courseObjs[0].title
          : courseObjs.map((c) => c.shortTitle || c.code).join(' / ');
      const primaryCode = courseCodes[0];
      const customVenue = customVenues && customVenues[primaryCode];
      const venue =
        customVenue ||
        (courseObjs[0] ? courseObjs[0].venue.replace(/,\s*VIDYUT VIHAR$/i, '') : 'Vidyut Vihar');

      blocks.push({
        signature,
        courseCodes,
        title,
        venue,
        isLab: Boolean(entry.splitLab || courseObjs.some((c) => c.type === 'lab')),
        startMin,
        endMin,
        slotIds: [slot.id]
      });
    }
  }

  return blocks;
}

/**
 * Builds free gaps (free slots & breaks) that occur strictly between classes on that day.
 */
export function buildFreeGaps(blocks) {
  const gaps = [];
  for (let i = 0; i < blocks.length - 1; i += 1) {
    const current = blocks[i];
    const next = blocks[i + 1];
    const durationMin = next.startMin - current.endMin;
    if (durationMin >= 15) {
      gaps.push({
        startMin: current.endMin,
        endMin: next.startMin,
        durationMin,
        nextBlock: next
      });
    }
  }
  return gaps;
}

/**
 * Builds merged overlapping free windows between the user and a friend (e.g. Sanjana)
 * across the 8 timetable slots.
 */
export function buildSharedFreeWindows(schedule, friend, dayKey) {
  if (!friend?.weekly?.[dayKey]) return [];
  const myDay = schedule.weekly?.[dayKey] || {};
  const friendDay = friend.weekly[dayKey] || {};
  const windows = [];

  for (const slot of schedule.slots) {
    const id = String(slot.id);
    const myFree = !myDay[id];
    const friendFree = !friendDay[id];
    if (!myFree || !friendFree) continue;

    const startMin = parseTimeToMinutes(slot.start);
    const endMin = parseTimeToMinutes(slot.end);
    const prev = windows[windows.length - 1];

    if (prev && prev.endMin === startMin) {
      prev.endMin = endMin;
      prev.slotIds.push(slot.id);
    } else {
      windows.push({
        friendId: friend.id,
        friendName: friend.name,
        startMin,
        endMin,
        slotIds: [slot.id]
      });
    }
  }

  // Only include shared windows before the end of the last class of either person
  const lastActiveSlotEnd = Math.max(
    ...schedule.slots
      .filter((s) => myDay[String(s.id)] || friendDay[String(s.id)])
      .map((s) => parseTimeToMinutes(s.end)),
    0
  );

  return windows.filter((w) => w.startMin < lastActiveSlotEnd);
}

/**
 * Returns true if `targetMin` falls within the current cron tick window:
 * `[nowMin - windowMin + 1, nowMin]` (default 5-min window, inclusive of nowMin).
 * Example: for a 5-min cron firing at 08:35, window covers 08:31..08:35.
 */
function isInTickWindow(targetMin, nowMin, windowMin = 5) {
  return targetMin > nowMin - windowMin && targetMin <= nowMin;
}

/**
 * Computes all push notifications due right now for a single user's preferences.
 */
export function getDueNotifications({
  now = Date.now(),
  schedule,
  friendsData,
  calendar,
  prefs = {},
  windowMin = 5
}) {
  if (prefs.enabled === false) return [];

  const ist = getIstParts(now);
  const dayKey = resolveActiveDayKey(ist, calendar);
  if (!dayKey) return [];

  const leadMinutes = prefs.leadMinutes === 5 ? 5 : 10;
  const labBatch = prefs.labBatch || 'both';
  const customVenues = prefs.customVenues || {};
  const blocks = buildDayBlocks(schedule, dayKey, labBatch, customVenues);

  if (blocks.length === 0) return [];

  const due = [];

  // 1. Next-class heads-up (5 or 10 min before each class/lab)
  if (prefs.nextClass !== false) {
    for (const block of blocks) {
      const triggerMin = block.startMin - leadMinutes;
      if (isInTickWindow(triggerMin, ist.totalMinutes, windowMin)) {
        due.push({
          eventKey: `class:${dayKey}:${block.slotIds[0]}:${leadMinutes}`,
          type: 'nextClass',
          title: `${block.title} in ${leadMinutes} min`,
          body: `${block.venue} · ${formatRange12H(block.startMin, block.endMin)}`,
          url: './?tab=today',
          tag: `class-${ist.dateKey}-${block.slotIds[0]}`
        });
      }
    }
  }

  // 2. Free gap / break alert
  if (prefs.freeGap !== false) {
    const gaps = buildFreeGaps(blocks);
    for (const gap of gaps) {
      if (isInTickWindow(gap.startMin, ist.totalMinutes, windowMin)) {
        const label = gap.durationMin >= 60
          ? `${gap.durationMin}-min free slot now`
          : `${gap.durationMin}-min break now`;
        due.push({
          eventKey: `gap:${dayKey}:${gap.startMin}`,
          type: 'freeGap',
          title: label,
          body: `Next: ${gap.nextBlock.title} at ${formatMinutes12H(gap.nextBlock.startMin)}`,
          url: './?tab=today',
          tag: `gap-${ist.dateKey}-${gap.startMin}`
        });
      }
    }
  }

  // 3. "Both free" alert with friends (Sanjana)
  if (prefs.bothFree !== false && Array.isArray(friendsData?.friends)) {
    for (const friend of friendsData.friends) {
      const shared = buildSharedFreeWindows(schedule, friend, dayKey);
      for (const win of shared) {
        if (isInTickWindow(win.startMin, ist.totalMinutes, windowMin)) {
          due.push({
            eventKey: `bothfree:${friend.id}:${dayKey}:${win.startMin}`,
            type: 'bothFree',
            title: `You & ${win.friendName} are both free`,
            body: `Free together until ${formatMinutes12H(win.endMin)}`,
            url: './?tab=friends',
            tag: `bothfree-${friend.id}-${ist.dateKey}-${win.startMin}`
          });
        }
      }
    }
  }

  // 4. End-of-day attendance check-in (right after last class or fixed 5:15 PM)
  if (prefs.eodCheckIn !== false) {
    const lastBlock = blocks[blocks.length - 1];
    const eodMode = prefs.eodMode === 'fixed' ? 'fixed' : 'after-last';
    const triggerMin = eodMode === 'fixed' ? 17 * 60 + 15 : lastBlock.endMin;

    if (isInTickWindow(triggerMin, ist.totalMinutes, windowMin)) {
      const count = blocks.length;
      due.push({
        eventKey: `eod:${dayKey}:${eodMode}`,
        type: 'eodCheckIn',
        title: "Mark today's attendance",
        body: `${count} ${count === 1 ? 'class' : 'classes'} today · Tap to log attendance`,
        url: './?tab=today',
        tag: `eod-${ist.dateKey}`
      });
    }
  }

  return due;
}
