import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  getDueNotifications,
  getIstParts,
  resolveActiveDayKey
} from '../src/schedule-engine.js';

const schedule = JSON.parse(readFileSync(new URL('../../schedule.json', import.meta.url), 'utf8'));
const friendsData = JSON.parse(readFileSync(new URL('../../friends.json', import.meta.url), 'utf8'));
const calendar = JSON.parse(readFileSync(new URL('../../calendar.json', import.meta.url), 'utf8'));

function istMs(isoLocal) {
  // e.g. '2027-01-04T08:35:00+05:30'
  return new Date(`${isoLocal}+05:30`).getTime();
}

test('skips holidays (Pongal 2027-01-15)', () => {
  const ist = getIstParts(istMs('2027-01-15T08:35:00'));
  assert.equal(resolveActiveDayKey(ist, calendar), null);
  const due = getDueNotifications({
    now: istMs('2027-01-15T08:35:00'),
    schedule,
    friendsData,
    calendar
  });
  assert.equal(due.length, 0);
});

test('skips CIA exam days (2027-02-03), fest days (2027-02-19), university exam days, and post-semester days', () => {
  assert.equal(resolveActiveDayKey(getIstParts(istMs('2027-02-03T08:35:00')), calendar), null);
  assert.equal(resolveActiveDayKey(getIstParts(istMs('2027-02-19T08:35:00')), calendar), null);
  assert.equal(resolveActiveDayKey(getIstParts(istMs('2027-04-29T08:35:00')), calendar), null);
  assert.equal(resolveActiveDayKey(getIstParts(istMs('2027-05-10T08:35:00')), calendar), null);
  assert.equal(resolveActiveDayKey(getIstParts(istMs('2027-05-12T08:35:00')), calendar), null);
  assert.equal(resolveActiveDayKey(getIstParts(istMs('2027-06-15T08:35:00')), calendar), null);
});

test('follows Friday timetable on working Saturday (2027-01-09)', () => {
  const ist = getIstParts(istMs('2027-01-09T08:35:00'));
  assert.equal(resolveActiveDayKey(ist, calendar), 'fri');
});

test('fires next-class heads-up 10 min before Monday Slot 1 (08:35 IST)', () => {
  const due = getDueNotifications({
    now: istMs('2027-01-04T08:35:00'),
    schedule,
    friendsData,
    calendar,
    prefs: { leadMinutes: 10 }
  });
  assert.equal(due.length, 1);
  assert.equal(due[0].type, 'nextClass');
  assert.match(due[0].title, /Antennas in 10 min/);
  assert.match(due[0].body, /8:45 AM – 9:45 AM/);
});

test('respects 5-min lead time and labBatch filtering on Monday 12:55 IST', () => {
  const due = getDueNotifications({
    now: istMs('2027-01-04T12:55:00'),
    schedule,
    friendsData,
    calendar,
    prefs: { leadMinutes: 5, labBatch: 'mon-fpga' }
  });
  const cls = due.find((n) => n.type === 'nextClass');
  assert.ok(cls);
  assert.equal(cls.title, 'FPGA Lab in 5 min');
  assert.match(cls.body, /1:00 PM – 3:00 PM/);
});

test('fires both free-gap and both-free (Sanjana) at Monday 12:00 IST (Slot 4)', () => {
  const due = getDueNotifications({
    now: istMs('2027-01-04T12:00:00'),
    schedule,
    friendsData,
    calendar
  });
  const gap = due.find((n) => n.type === 'freeGap');
  const bothFree = due.find((n) => n.type === 'bothFree');
  assert.ok(gap, 'expected freeGap notification');
  assert.match(gap.title, /60-min free slot now/);
  assert.ok(bothFree, 'expected bothFree notification');
  assert.equal(bothFree.title, 'You & Sanjana are both free');
  assert.match(bothFree.body, /1:00 PM/);
  assert.equal(bothFree.url, './?tab=friends');
});

test('fires end-of-day attendance check-in right after last class on Monday (16:15 IST)', () => {
  const due = getDueNotifications({
    now: istMs('2027-01-04T16:15:00'),
    schedule,
    friendsData,
    calendar,
    prefs: { eodMode: 'after-last' }
  });
  const eod = due.find((n) => n.type === 'eodCheckIn');
  assert.ok(eod);
  assert.equal(eod.title, "Mark today's attendance");
  assert.match(eod.body, /5 classes today/);
});

test('respects individual alert toggles', () => {
  const due = getDueNotifications({
    now: istMs('2027-01-04T12:00:00'),
    schedule,
    friendsData,
    calendar,
    prefs: { freeGap: false, bothFree: true }
  });
  assert.equal(due.length, 1);
  assert.equal(due[0].type, 'bothFree');
});
