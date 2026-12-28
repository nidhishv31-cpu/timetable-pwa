/* ==========================================================================
   Timetable PWA — RFC 5545 .ics Academic Calendar Exporter
   Exports Even Sem 2027 CIA windows, holidays, fests, exams, and working
   Saturdays with day orders for one-tap Apple / Google Calendar import.
   ========================================================================== */

import { buildSemesterHighlights } from './time-engine.js';

function toIcsDate(iso) {
  return iso.replace(/-/g, '');
}

function nextIcsDate(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + 1));
  const ny = dt.getUTCFullYear();
  const nm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const nd = String(dt.getUTCDate()).padStart(2, '0');
  return `${ny}${nm}${nd}`;
}

function escapeIcsText(str) {
  return String(str || '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r?\n/g, '\\n');
}

function formatUtcStamp() {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

/**
 * Generates an RFC 5545 iCalendar string for Even Sem 2027.
 */
export function buildSemesterIcs(calendar, semKey = 'even') {
  const highlights = buildSemesterHighlights(calendar, semKey);
  const dtStamp = formatUtcStamp();
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//SASTRA Section E Timetable PWA//Even Sem 2027//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'X-WR-CALNAME:SASTRA Even Sem 2027 (B.Tech II–IV)',
    'X-WR-TIMEZONE:Asia/Kolkata'
  ];

  highlights.forEach((item, idx) => {
    const startDate = toIcsDate(item.startIso);
    const endDate = nextIcsDate(item.endIso || item.startIso);
    const uid = `sastra-even2027-${idx}-${startDate}@timetable-pwa`;
    const summary = escapeIcsText(item.title);
    const desc = escapeIcsText(
      [item.subtitle, 'SASTRA Deemed University · B.Tech II–IV Year'].filter(Boolean).join(' — ')
    );

    lines.push('BEGIN:VEVENT');
    lines.push(`UID:${uid}`);
    lines.push(`DTSTAMP:${dtStamp}`);
    lines.push(`DTSTART;VALUE=DATE:${startDate}`);
    lines.push(`DTEND;VALUE=DATE:${endDate}`);
    lines.push(`SUMMARY:${summary}`);
    lines.push(`DESCRIPTION:${desc}`);
    lines.push(`CATEGORIES:${escapeIcsText(item.category.toUpperCase())}`);
    lines.push('TRANSP:TRANSPARENT');
    lines.push('END:VEVENT');
  });

  lines.push('END:VCALENDAR');
  return lines.join('\r\n') + '\r\n';
}
