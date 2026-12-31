import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  buildDayAttendanceMap,
  calculateEseTargets,
  calculateSgpaCgpa,
  computeCourseAttendance,
  computeCourseInternal,
  computeOverallAttendance,
  createAttendanceStore,
  getDayAttendanceStatus,
  getUnmarkedWorkingDays,
  predictCia3Targets
} from '../js/attendance.js';
import {
  buildDayTimeline,
  getClockNow,
  validateCalendar,
  validateSchedule
} from '../js/time-engine.js';
import { createStore } from '../js/store.js';
import { DEFAULT_PUSH_WORKER_URL, normalizeWorkerUrl } from '../js/push-client.js';
import { renderCalendarViewHtml } from '../js/calendar-view.js';
import { renderFriendsViewHtml } from '../js/friends-view.js';

const schedule = validateSchedule(JSON.parse(fs.readFileSync(new URL('../schedule.json', import.meta.url), 'utf8')));
const calendar = validateCalendar(JSON.parse(fs.readFileSync(new URL('../calendar.json', import.meta.url), 'utf8')));
const friendsData = JSON.parse(fs.readFileSync(new URL('../friends.json', import.meta.url), 'utf8'));

test('schedule.json courses include valid credits and timeline builds cleanly', () => {
  for (const course of Object.values(schedule.courses)) {
    assert.ok(typeof course.credits === 'number' && course.credits >= 1 && course.credits <= 5);
  }
  const mon = buildDayTimeline(schedule, 'mon', 'mon-fpga');
  assert.ok(mon.classes.length > 0);
});

test('OD / Medical counts as attended, tracks od hours, and shows on Calendar day map', () => {
  const attState = {
    version: 1,
    targetPct: 75,
    records: {
      '2027-01-04|CSE313|7': { status: 'present', hours: 1 },
      '2027-01-05|CSE313|1': { status: 'od', hours: 1 },
      '2027-01-06|CSE313|3': { status: 'absent', hours: 1 },
      '2027-01-07|CSE313|1': { status: 'od', hours: 1 },
      '2027-01-07|INT309|7-8': { status: 'absent', hours: 2 }
    },
    baselines: {},
    marks: {},
    notes: {}
  };
  const stats = computeCourseAttendance('CSE313', schedule, calendar, attState, 'both');
  assert.equal(stats.attended, 3);
  assert.equal(stats.od, 2);
  assert.equal(stats.absent, 1);
  assert.equal(stats.conducted, 4);
  assert.ok(Math.abs(stats.pct - 75) < 0.01);

  const overall = computeOverallAttendance(schedule, calendar, attState, 'both');
  assert.equal(overall.totalOd, 2);

  // OD-only day renders as 'present', OD + absent renders as 'mixed', and result is memoized
  const dayMap1 = buildDayAttendanceMap(attState);
  const dayMap2 = buildDayAttendanceMap(attState);
  assert.equal(dayMap1, dayMap2);
  assert.equal(getDayAttendanceStatus('2027-01-05', attState), 'present');
  assert.equal(getDayAttendanceStatus('2027-01-07', attState), 'mixed');
});

test('SASTRA theory CIA Best 2 of 3 + Internal /10 and ESE targets', () => {
  const calc = computeCourseInternal({ cia1: 40, cia2: 45, cia3: 30, internal: 8.5 }, false);
  assert.equal(calc.ciaScaled, 34);
  assert.equal(calc.internalPart, 8.5);
  assert.equal(calc.totalOutOf50, 42.5);
  assert.equal(calc.droppedCia, 'cia3');

  const targets = Object.fromEntries(calculateEseTargets(42.5).map((t) => [t.grade, t]));
  assert.equal(targets.S.need100, 97);
  assert.equal(targets['A+'].need100, 87);
  assert.equal(targets.D.need100, 15);
});

test('SASTRA Lab internal /50 calculation', () => {
  const lab = computeCourseInternal({ internal: 44 }, true);
  assert.equal(lab.totalOutOf50, 44);
  assert.equal(calculateEseTargets(44)[0].need100, 94);
});

test('CIA 3 What-If Predictor computes exact needed CIA 3 scores and max possible', () => {
  // CIA 1 = 30, CIA 2 = 40, Internal = 8 -> current = (40+30)*0.4 + 8 = 36/50
  // Max possible with CIA 3 = 50 -> (40+50)*0.4 + 8 = 44/50
  const pred = predictCia3Targets(30, 40, 8, [35, 40, 45]);
  assert.equal(pred.currentTotal, 36);
  assert.equal(pred.maxPossible, 44);
  assert.equal(pred.beatThreshold, 30);

  const byTarget = Object.fromEntries(pred.targets.map((t) => [t.target, t]));
  assert.equal(byTarget[35].status, 'achieved');
  assert.equal(byTarget[40].status, 'reachable');
  assert.equal(byTarget[40].needCia3, 40); // (40-8)/0.4 - 40 = 80 - 40 = 40
  assert.equal(byTarget[45].status, 'unreachable');
});

test('SGPA & CGPA calculator matches official SASTRA 10-point credit-weighted rules', () => {
  const res = calculateSgpaCgpa({
    items: [
      { credits: 4, grade: 'S' },  // 40
      { credits: 3, grade: 'A+' }, // 27
      { credits: 3, grade: 'A' }   // 24 -> 91 / 10 = 9.10
    ],
    prevCgpa: 8.0,
    prevCredits: 100
  });
  assert.equal(res.sgpa, 9.1);
  assert.equal(res.semCredits, 10);
  assert.equal(res.totalCredits, 110);
  assert.equal(res.cgpa, 8.1); // (800 + 91) / 110 = 8.10
  assert.equal(res.classification, 'First Class with Distinction');
});

test('getUnmarkedWorkingDays finds past unmarked working days cleanly and memoizes results', () => {
  const attState = { version: 1, targetPct: 75, records: {}, baselines: {}, marks: {}, notes: {} };
  const unmarked1 = getUnmarkedWorkingDays(calendar, attState, '2027-01-08');
  const unmarked2 = getUnmarkedWorkingDays(calendar, attState, '2027-01-08');
  assert.equal(unmarked1, unmarked2);
  assert.ok(unmarked1.includes('2027-01-04'));
  assert.ok(unmarked1.includes('2027-01-08'));
});

test('getClockNow Asia/Kolkata fast path matches exact IST date and time across boundaries', () => {
  // 2027-01-04 00:05:30 IST = 2027-01-03T18:35:30Z
  const snap1 = getClockNow('Asia/Kolkata', null, new Date('2027-01-03T18:35:30Z'));
  assert.equal(snap1.isoDate, '2027-01-04');
  assert.equal(snap1.dayKey, 'mon');
  assert.equal(snap1.minutes, 5);
  assert.equal(snap1.seconds, 30);
  assert.equal(snap1.dateLabel, 'Jan 4');

  // 2027-02-28 23:59:00 IST = 2027-02-28T18:29:00Z (Sunday)
  const snap2 = getClockNow('Asia/Kolkata', null, new Date('2027-02-28T18:29:00Z'));
  assert.equal(snap2.isoDate, '2027-02-28');
  assert.equal(snap2.dayKey, 'sun');
  assert.equal(snap2.isWeekend, true);
  assert.equal(snap2.minutes, 23 * 60 + 59);
});

test('store.js triggers onStorageError on all setters when localStorage fails', () => {
  const prevWin = globalThis.window;
  globalThis.window = {
    localStorage: {
      getItem: () => null,
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
      removeItem: () => {}
    }
  };
  try {
    const s = createStore();
    let fired = 0;
    s.onStorageError(() => {
      fired += 1;
    });
    s.setTheme('dark');
    assert.equal(fired, 1);
    assert.equal(s.hasStorageError(), true);
  } finally {
    globalThis.window = prevWin;
  }
});

test('exportSyncCodeCompressed (TT2-) compresses large payloads and round-trips with TT1- compatibility', async () => {
  const prevWin = globalThis.window;
  const mem = new Map();
  globalThis.window = {
    localStorage: {
      getItem: (k) => (mem.has(k) ? mem.get(k) : null),
      setItem: (k, v) => mem.set(k, String(v)),
      removeItem: (k) => mem.delete(k)
    }
  };
  try {
    const storeA = createAttendanceStore();
    const records = {};
    for (let i = 1; i <= 60; i += 1) {
      const day = String(((i - 1) % 28) + 4).padStart(2, '0');
      records[`2027-01-${day}|CSE313|${(i % 7) + 1}`] = { status: 'present', hours: 1, updatedAt: 1799000000 + i };
    }
    storeA.importPayload({ version: 1, targetPct: 80, records, baselines: {}, marks: { CSE313: { cia1: 42, cia2: 45, cia3: null, internal: 9 } }, notes: {} });

    const tt1 = storeA.exportSyncCode();
    const tt2 = await storeA.exportSyncCodeCompressed();
    assert.ok(tt1.startsWith('TT1-'));
    assert.ok(tt2.startsWith('TT2-'));
    assert.ok(tt2.length < tt1.length * 0.6, `Expected TT2 (${tt2.length}) << TT1 (${tt1.length})`);

    const storeB = createAttendanceStore();
    storeB.resetAll();
    const restoredTt2 = await storeB.importSyncCodeAuto(tt2);
    assert.equal(restoredTt2.targetPct, 80);
    assert.equal(Object.keys(restoredTt2.records).length, Object.keys(storeA.getState().records).length);
    assert.equal(restoredTt2.marks.CSE313.cia1, 42);

    storeB.resetAll();
    const restoredTt1 = await storeB.importSyncCodeAuto(tt1);
    assert.equal(restoredTt1.targetPct, 80);
    assert.equal(Object.keys(restoredTt1.records).length, Object.keys(storeA.getState().records).length);
  } finally {
    globalThis.window = prevWin;
  }
});

test('push-client normalizeWorkerUrl pins to trusted worker origin and rejects arbitrary hosts', () => {
  assert.equal(normalizeWorkerUrl(DEFAULT_PUSH_WORKER_URL), DEFAULT_PUSH_WORKER_URL);
  assert.equal(normalizeWorkerUrl('https://evil.example.com/api'), '');
  assert.equal(normalizeWorkerUrl('http://timetable-push.nidhishv31.workers.dev'), '');
});

test('lazy-loaded calendar-view and friends-view modules render cleanly', () => {
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const clock = getClockNow('Asia/Kolkata', 600, new Date('2027-01-04T04:30:00Z'));
  const calOut = renderCalendarViewHtml({
    calendar,
    clock,
    calendarMonth: '2027-01',
    calendarFilter: 'all',
    attState: { records: {} },
    escapeHtml: esc
  });
  assert.equal(calOut.activeMonth, '2027-01');
  assert.match(calOut.html, /January 2027/);

  const frOut = renderFriendsViewHtml({
    schedule,
    calendar,
    friends: friendsData.friends,
    selectedFriendId: 'sanjana',
    friendDay: 'mon',
    friendViewMode: 'day',
    clock,
    escapeHtml: esc,
    getCourseRailVar: (c) => `var(--course-${c})`
  });
  assert.equal(frOut.selectedFriendId, 'sanjana');
  assert.match(frOut.html, /Sanjana/);
});

test('sw.js precache asset list references only existing files including lazy views', () => {
  const swSrc = fs.readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
  const match = swSrc.match(/const PRECACHE_ASSETS = \[([\s\S]*?)\];/);
  assert.ok(match, 'PRECACHE_ASSETS array found');
  const assets = [...match[1].matchAll(/'(\.\/[^']+)'/g)].map((m) => m[1]);
  assert.ok(assets.includes('./js/marks-view.js'));
  assert.ok(assets.includes('./js/calendar-view.js'));
  assert.ok(assets.includes('./js/friends-view.js'));
  for (const rel of assets) {
    const filePath = new URL(`../${rel.slice(2)}`, import.meta.url);
    assert.ok(fs.existsSync(filePath), `Precache asset exists: ${rel}`);
  }
});
