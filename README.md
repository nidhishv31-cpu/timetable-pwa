# Timetable · Section E

Lightweight, offline-first Progressive Web App (PWA) for the Section E college timetable (Vidyut Vihar), engineered to install cleanly via Safari **Add to Home Screen** on iPhone.

## Features

- **Offline-first PWA:** Cache-first Service Worker (`sw.js`) precaching the app shell, icons, and `schedule.json` for instant airplane-mode launch.
- **Time-of-day atmospheric header:** Smoothly shifts across Morning, Midday, Afternoon, and Evening palettes in both Light and Dark themes (with dynamic `<meta name="theme-color">` sync and a `08:45–17:15` day-progression bar).
- **Live schedule engine (`Asia/Kolkata`):** Active class progress bar, next class countdown, dimmed completed classes, and automatic merging of consecutive slots (2-hour labs and Thursday afternoon `INT309`).
- **Lab batch switcher & editable venues:** Local `localStorage` persistence for split lab batches (`Both Labs`, `Mon: FPGA / Thu: Microwave`, `Mon: Microwave / Thu: FPGA`) and custom rotation rooms (`CSE313`, `INT309`, or any course).
- **Compact Week grid & Courses directory:** Mon–Fri Slots 1–8 overview with tap-to-inspect bottom sheets, plus a 7-course directory with weekly hours.

## Updating the Schedule

Edit `schedule.json` for future semesters and bump `CACHE_VERSION` in `sw.js` so installed PWAs refresh their offline cache automatically.

## Deploy & Install on iPhone

1. Enable **GitHub Pages** in repository settings (**Settings → Pages → Deploy from branch → `main` / root `/`**).
2. Open the deployed HTTPS URL in **Safari** on iPhone and tap **Share → Add to Home Screen**.
