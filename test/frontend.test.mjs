import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  calculateEseTargets,
  calculateSgpaCgpa,
  computeCourseAttendance,
  computeCourseInternal,
  computeOverallAttendance,
  getUnmarkedWorkingDays,
  predictCia3Targets
} from '../js/attendance.js';
import {
  buildDayTimeline,
  validateCalendar,
  validateSchedule
} from '../js/time-engine.js';

const schedule = validateSchedule(JSON.parse(fs.readFileSync(new URL('../schedule.json', import.meta.url), 'utf8')));
const calendar = validateCalendar(JSON.parse(fs.readFileSync(new URL('../calendar.json', import.meta.url), 'utf8')));

test('schedule.json courses include valid credits and timeline builds cleanly', () => {
  for (const course of Object.values(schedule.courses)) {
    assert.ok(typeof course.credits === 'number' && course.credits >= 1 && course.credits <= 5);
  }
  const mon = buildDayTimeline(schedule, 'mon', 'mon-fpga');
  assert.ok(mon.classes.length > 0);
});

test('OD / Medical counts as attended and is tracked separately as od hours', () => {
  const attState = {
    version: 1,
    targetPct: 75,
    records: {
      '2027-01-04|CSE313|7': { status: 'present', hours: 1 },
      '2027-01-05|CSE313|1': { status: 'od', hours: 1 },
      '2027-01-06|CSE313|3': { status: 'absent', hours: 1 }
    },
    baselines: {},
    marks: {},
    notes: {}
  };
  const stats = computeCourseAttendance('CSE313', schedule, calendar, attState, 'both');
  assert.equal(stats.attended, 2);
  assert.equal(stats.od, 1);
  assert.equal(stats.absent, 1);
  assert.equal(stats.conducted, 3);
  assert.ok(Math.abs(stats.pct - (2 / 3) * 100) < 0.01);

  const overall = computeOverallAttendance(schedule, calendar, attState, 'both');
  assert.equal(overall.totalOd, 1);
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

test('getUnmarkedWorkingDays finds past unmarked working days cleanly', () => {
  const attState = { version: 1, targetPct: 75, records: {}, baselines: {}, marks: {}, notes: {} };
  const unmarked = getUnmarkedWorkingDays(calendar, attState, '2027-01-08');
  assert.ok(unmarked.includes('2027-01-04'));
  assert.ok(unmarked.includes('2027-01-08'));
});

test('sw.js precache asset list references only existing files', () => {
  const swSrc = fs.readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
  const match = swSrc.match(/const PRECACHE_ASSETS = \[([\s\S]*?)\];/);
  assert.ok(match, 'PRECACHE_ASSETS array found');
  const assets = [...match[1].matchAll(/'(\.\/[^']+)'/g)].map((m) => m[1]);
  assert.ok(assets.includes('./js/marks-view.js'));
  for (const rel of assets) {
    const filePath = new URL(`../${rel.slice(2)}`, import.meta.url);
    assert.ok(fs.existsSync(filePath), `Precache asset exists: ${rel}`);
  }
});
