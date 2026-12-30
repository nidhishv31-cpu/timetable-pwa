/* ==========================================================================
   Timetable PWA — Crisp 1.5px Stroke Inline SVG Icons (Role 3)
   Zero emojis anywhere in the UI. All icons inherit currentColor.
   ========================================================================== */

const SVG_ATTRS =
  'xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';

export function icon(name, size = 20, className = '') {
  const cls = className ? ` class="${className}"` : '';
  const dims = `width="${size}" height="${size}"`;

  const paths = {
    today: `
      <rect x="3.5" y="4.5" width="17" height="16" rx="2.5"/>
      <line x1="3.5" y1="9.5" x2="20.5" y2="9.5"/>
      <line x1="8" y1="2.75" x2="8" y2="6"/>
      <line x1="16" y1="2.75" x2="16" y2="6"/>
      <rect x="7.5" y="13" width="4" height="3.5" rx="0.75" fill="currentColor" stroke="none"/>
    `,
    week: `
      <rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/>
      <line x1="3.5" y1="9.5" x2="20.5" y2="9.5"/>
      <line x1="9.2" y1="9.5" x2="9.2" y2="19.5"/>
      <line x1="14.8" y1="9.5" x2="14.8" y2="19.5"/>
    `,
    courses: `
      <path d="M4.5 5.5A2 2 0 0 1 6.5 3.5H19.5V18.5H6.5A2 2 0 0 0 4.5 20.5V5.5Z"/>
      <path d="M4.5 18.5A2 2 0 0 1 6.5 16.5H19.5"/>
      <line x1="9" y1="8" x2="15.5" y2="8"/>
      <line x1="9" y1="11.5" x2="13.5" y2="11.5"/>
    `,
    settings: `
      <line x1="4" y1="7" x2="20" y2="7"/>
      <circle cx="9" cy="7" r="2.25" fill="var(--bg-surface)"/>
      <line x1="4" y1="12" x2="20" y2="12"/>
      <circle cx="15.5" cy="12" r="2.25" fill="var(--bg-surface)"/>
      <line x1="4" y1="17" x2="20" y2="17"/>
      <circle cx="10.5" cy="17" r="2.25" fill="var(--bg-surface)"/>
    `,
    pin: `
      <path d="M12 20.25s6-5.1 6-10a6 6 0 1 0-12 0c0 4.9 6 10 6 10Z"/>
      <circle cx="12" cy="10.25" r="2"/>
    `,
    edit: `
      <path d="M15.2 4.8a2.1 2.1 0 0 1 3 3L8.5 17.5l-4 1 1-4 9.7-9.7Z"/>
    `,
    clock: `
      <circle cx="12" cy="12" r="8.5"/>
      <polyline points="12 7.5 12 12 15.2 13.8"/>
    `,
    user: `
      <circle cx="12" cy="8.5" r="3.25"/>
      <path d="M5.5 19.25a6.5 6.5 0 0 1 13 0"/>
    `,
    friends: `
      <circle cx="9.25" cy="8.5" r="3"/>
      <path d="M3.75 19.25a5.5 5.5 0 0 1 11 0"/>
      <circle cx="16.25" cy="9.25" r="2.25"/>
      <path d="M16 14.2a4.5 4.5 0 0 1 4.25 4.8"/>
    `,
    check: `
      <polyline points="5.5 12.5 10 17 18.5 7.5"/>
    `,
    arrowRight: `
      <line x1="5" y1="12" x2="19" y2="12"/>
      <polyline points="13 6 19 12 13 18"/>
    `,
    close: `
      <line x1="6" y1="6" x2="18" y2="18"/>
      <line x1="18" y1="6" x2="6" y2="18"/>
    `,
    rotateCcw: `
      <polyline points="4.5 8 4.5 3.5 9 3.5"/>
      <path d="M5.2 14.5A7.5 7.5 0 1 0 6.5 6.5L4.5 8"/>
    `,
    flask: `
      <path d="M9.5 3.5h5"/>
      <path d="M10.5 3.5v5.2L5.6 17.5a2 2 0 0 0 1.75 3h9.3a2 2 0 0 0 1.75-3l-4.9-8.8V3.5"/>
      <line x1="8" y1="15" x2="16" y2="15"/>
    `,
    calendar: `
      <rect x="3.5" y="4.5" width="17" height="16" rx="2.5"/>
      <line x1="3.5" y1="9.5" x2="20.5" y2="9.5"/>
      <line x1="8" y1="2.75" x2="8" y2="6"/>
      <line x1="16" y1="2.75" x2="16" y2="6"/>
      <circle cx="8" cy="13.2" r="0.9" fill="currentColor" stroke="none"/>
      <circle cx="12" cy="13.2" r="0.9" fill="currentColor" stroke="none"/>
      <circle cx="16" cy="13.2" r="0.9" fill="currentColor" stroke="none"/>
      <circle cx="8" cy="16.8" r="0.9" fill="currentColor" stroke="none"/>
      <circle cx="12" cy="16.8" r="0.9" fill="currentColor" stroke="none"/>
    `,
    chevronLeft: `
      <polyline points="15 6 9 12 15 18"/>
    `,
    chevronRight: `
      <polyline points="9 6 15 12 9 18"/>
    `,
    minus: `
      <line x1="6" y1="12" x2="18" y2="12"/>
    `,
    shield: `
      <path d="M12 3.5L5.5 6.2v5.4c0 4.4 2.8 7.8 6.5 9 3.7-1.2 6.5-4.6 6.5-9V6.2L12 3.5Z"/>
    `,
    download: `
      <path d="M12 4.5v10"/>
      <polyline points="8.5 11.5 12 15 15.5 11.5"/>
      <path d="M5 18.5h14"/>
    `,
    upload: `
      <path d="M12 15.5v-10"/>
      <polyline points="8.5 8.5 12 5 15.5 8.5"/>
      <path d="M5 18.5h14"/>
    `,
    trash: `
      <polyline points="4.5 7 19.5 7"/>
      <path d="M9.5 7V4.5h5V7"/>
      <path d="M6.5 7l1 12.5h9l1-12.5"/>
    `,
    plus: `
      <line x1="12" y1="5" x2="12" y2="19"/>
      <line x1="5" y1="12" x2="19" y2="12"/>
    `,
    copy: `
      <rect x="9" y="9" width="11" height="11" rx="2"/>
      <path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"/>
    `,
    refresh: `
      <polyline points="20 4 20 9 15 9"/>
      <path d="M18.5 14A7 7 0 1 1 16.4 6.6L20 9"/>
    `,
    ban: `
      <circle cx="12" cy="12" r="8.5"/>
      <line x1="6.3" y1="17.7" x2="17.7" y2="6.3"/>
    `,
    marks: `
      <rect x="4" y="3.5" width="16" height="17" rx="2.5"/>
      <line x1="8" y1="8.5" x2="16" y2="8.5"/>
      <line x1="8" y1="12.5" x2="13" y2="12.5"/>
      <polyline points="8 16.5 10.2 14.5 12.2 16 16 12.5"/>
    `
  };

  return `<svg ${SVG_ATTRS} ${dims}${cls}>${paths[name] || ''}</svg>`;
}
