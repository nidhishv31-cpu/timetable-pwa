# Timetable · Section E

Lightweight, offline-first Progressive Web App (PWA) for the Section E college timetable (Vidyut Vihar), engineered to install cleanly via Safari **Add to Home Screen** on iPhone.

## Features

- **Offline-first PWA:** Cache-first Service Worker (`sw.js`) precaching the app shell, icons, `schedule.json`, and `calendar.json` for instant airplane-mode launch.
- **Time-of-day atmospheric header:** Smoothly shifts across Morning, Midday, Afternoon, and Evening palettes in both Light and Dark themes (with dynamic `<meta name="theme-color">` sync and an `8:45 AM–5:15 PM` 12-hour day-progression bar).
- **Live 12-hour schedule engine (`Asia/Kolkata`):** Active class progress bar, next class countdown, dimmed completed classes, working-Saturday day-order support, and automatic merging of consecutive slots (2-hour labs and Thursday afternoon `INT309`).
- **Academic Calendar (2026–27 · B.Tech II–IV Year):** Interactive monthly calendar and filterable key-dates view tracking working day numbers, working-Saturday day orders, CIA I–III exams, holidays, campus fests (`Colosseum`, `Daksh`, `Kuruksastra`), and exam deadlines.
- **Lab batch switcher & editable venues:** Local `localStorage` persistence for split lab batches (`Both Labs`, `Mon: FPGA / Thu: Microwave`, `Mon: Microwave / Thu: FPGA`) and custom rotation rooms (`CSE313`, `INT309`, or any course).
- **Compact Week grid & Courses directory:** Mon–Fri Slots 1–8 overview with tap-to-inspect bottom sheets, plus a 7-course directory with weekly hours.

## Updating the Schedule

Edit `schedule.json` or `calendar.json` for future semesters and bump `CACHE_VERSION` in `sw.js` so installed PWAs refresh their offline cache automatically.

## Deploy & Install on iPhone

1. Enable **GitHub Pages** in repository settings (**Settings → Pages → Deploy from branch → `main` / root `/`**).
2. Open the deployed HTTPS URL in **Safari** on iPhone and tap **Share → Add to Home Screen**.
