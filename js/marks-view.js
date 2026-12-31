/* ==========================================================================
   Timetable PWA — Lazy-Loaded Marks, CIA 3 Predictor & SGPA/CGPA View Module
   - Official SASTRA B.Tech rules (50% CIA + 50% ESE, Best 2 of 3 CIAs + /10)
   - CIA 3 "What-If" Predictor when CIA 1 & CIA 2 are entered
   - Projected SGPA & Cumulative CGPA Calculator (10-point SASTRA scale)
   ========================================================================== */

import {
  SASTRA_GRADES,
  calculateEseTargets,
  calculateSgpaCgpa,
  computeCourseInternal,
  predictCia3Targets
} from './attendance.js';

const GPA_GRADES = ['S', 'A+', 'A', 'B', 'C', 'D', 'F'];

function renderCia3PredictorHtml(marks, escapeHtml) {
  if (!marks || typeof marks !== 'object') return '';
  const hasCia3 = typeof marks.cia3 === 'number' && Number.isFinite(marks.cia3);
  if (hasCia3) return '';

  const pred = predictCia3Targets(marks.cia1, marks.cia2, marks.internal || 0, [35, 40, 45]);
  if (!pred) return '';

  const chips = pred.targets
    .map((t) => {
      const label =
        t.status === 'achieved'
          ? 'Done'
          : t.status === 'unreachable'
            ? '>50'
            : `${t.needCia3}/50`;
      const cls =
        t.status === 'achieved'
          ? 'cia3-chip cia3-chip--done'
          : t.status === 'unreachable'
            ? 'cia3-chip cia3-chip--muted'
            : 'cia3-chip';
      return `<div class="${cls}">
        <span class="mono">${t.target}/50</span>
        <strong class="mono">${escapeHtml(label)}</strong>
      </div>`;
    })
    .join('');

  return `
    <div class="cia3-box">
      <div class="ese-head">
        <span>CIA 3 What-If Predictor</span>
        <span class="mono">Max ${pred.maxPossible.toFixed(1)}/50</span>
      </div>
      <p class="marks-breakdown mono">Beat ${pred.beatThreshold}/50 in CIA 3 to improve your Best 2 score</p>
      <div class="cia3-grid">${chips}</div>
    </div>
  `;
}

export function renderEseTargetPanelHtml(calc, marks = null, escapeHtml = (s) => String(s)) {
  if (!calc || !calc.hasAny || calc.totalOutOf50 === null) {
    return '';
  }

  const ciaScore = calc.totalOutOf50;
  const targets = calculateEseTargets(ciaScore);
  const passTarget = targets.find((t) => t.grade === 'D');
  const maxTotal = Math.round((ciaScore + 50) * 10) / 10;
  const bestAchievable = SASTRA_GRADES.find((g) => maxTotal >= g.minTotal);

  const breakdownText = calc.isLab
    ? `Lab Internal: ${ciaScore.toFixed(1)}/50`
    : `Best 2 of 3 CIAs: ${(calc.ciaScaled || 0).toFixed(1)}/40 + Internal: ${(calc.internalPart || 0).toFixed(1)}/10 = ${ciaScore.toFixed(1)}/50`;

  const rowsHtml = targets
    .map((t) => {
      const badge =
        t.status === 'locked'
          ? 'Secured'
          : t.status === 'unreachable'
            ? '>100'
            : `${t.need100}/100`;
      const sub =
        t.status === 'reachable' ? ` <small class="ese-sub">(${t.need50}/50)</small>` : '';
      return `
        <div class="ese-row ${
          t.status === 'unreachable'
            ? 'ese-row--muted'
            : t.grade === 'D'
              ? 'ese-row--pass'
              : ''
        }">
          <span class="ese-grade mono">${escapeHtml(t.grade)} <small>${t.minTotal}%+</small></span>
          <span class="ese-need mono">${escapeHtml(badge)}${sub}</span>
        </div>
      `;
    })
    .join('');

  const passNote =
    passTarget && passTarget.status === 'locked'
      ? `Pass (D) secured · Max grade with 100/100 ESE: ${bestAchievable ? bestAchievable.grade : 'D'}`
      : passTarget && passTarget.status === 'reachable'
        ? `Need ${passTarget.need100}/100 (${passTarget.need50}/50) in ESE to pass · Max possible: ${
            bestAchievable ? bestAchievable.grade : 'D'
          }`
        : 'Pass requires supplementary exam formula M = max(I + E, 2E).';

  const lowCiaNote =
    ciaScore < 25
      ? `<p class="sheet-helper" style="margin-top:4px;color:var(--cal-cia)">Low CIA (&lt;25/50): Supplementary exams apply M = max(I + E, 2E).</p>`
      : '';

  const cia3Html = !calc.isLab ? renderCia3PredictorHtml(marks, escapeHtml) : '';

  return `
    ${cia3Html}
    <div class="ese-box">
      <div class="ese-head">
        <span>ESE Marks Needed (/100)</span>
        <span class="mono">${ciaScore.toFixed(1)}/50 CIA</span>
      </div>
      <p class="marks-breakdown mono">${escapeHtml(breakdownText)}</p>
      <div class="ese-grid">${rowsHtml}</div>
      <p class="sheet-helper" style="margin-top:6px">${escapeHtml(passNote)}</p>
      ${lowCiaNote}
    </div>
  `;
}

export function renderSgpaCardHtml({ courses, gpaPlanner, escapeHtml }) {
  const planner = gpaPlanner || { prevCgpa: '', prevCredits: '', grades: {}, credits: {} };
  const items = courses.map((course) => {
    const credits =
      planner.credits && planner.credits[course.code]
        ? planner.credits[course.code]
        : Number(course.credits) || (course.type === 'lab' ? 1 : 4);
    const grade = (planner.grades && planner.grades[course.code]) || 'A';
    return { course, code: course.code, credits, grade };
  });

  const result = calculateSgpaCgpa({
    items,
    prevCgpa: planner.prevCgpa,
    prevCredits: planner.prevCredits
  });

  const sgpaText = result.sgpa !== null ? result.sgpa.toFixed(2) : '—';
  const cgpaText = result.cgpa !== null ? result.cgpa.toFixed(2) : '—';
  const classTone =
    result.cgpa !== null && result.cgpa >= 7.5
      ? 'att-band-pill--live'
      : result.cgpa !== null && result.cgpa < 5
        ? 'att-band-pill--danger'
        : '';

  const rowsHtml = items
    .map(
      ({ course, code, credits, grade }) => `
      <div class="gpa-course-row">
        <div class="gpa-course-meta">
          <span class="course-code mono">${escapeHtml(code)}</span>
          <span class="gpa-course-name">${escapeHtml(course.shortTitle || course.title)}</span>
        </div>
        <div class="gpa-course-controls">
          <label class="sr-only" for="gpa-cr-${escapeHtml(code)}">Credits for ${escapeHtml(code)}</label>
          <select
            id="gpa-cr-${escapeHtml(code)}"
            class="gpa-select gpa-select--cr mono"
            data-gpa-credit="${escapeHtml(code)}"
          >
            ${[1, 2, 3, 4, 5]
              .map(
                (c) => `<option value="${c}" ${credits === c ? 'selected' : ''}>${c} cr</option>`
              )
              .join('')}
          </select>
          <label class="sr-only" for="gpa-gr-${escapeHtml(code)}">Expected grade for ${escapeHtml(code)}</label>
          <select
            id="gpa-gr-${escapeHtml(code)}"
            class="gpa-select mono"
            data-gpa-grade="${escapeHtml(code)}"
          >
            ${GPA_GRADES.map(
              (g) => `<option value="${g}" ${grade === g ? 'selected' : ''}>${g}</option>`
            ).join('')}
          </select>
        </div>
      </div>
    `
    )
    .join('');

  return `
    <section class="course-card gpa-card" id="sgpa-cgpa-card" aria-label="SGPA and CGPA calculator">
      <div class="course-card-top">
        <span class="course-code mono">SGPA &amp; CGPA CALCULATOR</span>
        ${
          result.classification
            ? `<span class="att-band-pill ${classTone} mono" id="gpa-class-pill">${escapeHtml(
                result.classification
              )}</span>`
            : ''
        }
      </div>
      <div class="gpa-kpis">
        <div class="gpa-kpi">
          <span class="gpa-kpi-lbl">Projected SGPA</span>
          <span class="gpa-kpi-val mono" id="gpa-sgpa-val">${escapeHtml(sgpaText)}</span>
          <span class="gpa-kpi-sub mono" id="gpa-sem-cr">${result.semCredits} sem credits</span>
        </div>
        <div class="gpa-kpi">
          <span class="gpa-kpi-lbl">Projected CGPA</span>
          <span class="gpa-kpi-val mono" id="gpa-cgpa-val">${escapeHtml(cgpaText)}</span>
          <span class="gpa-kpi-sub mono" id="gpa-tot-cr">${result.totalCredits} total credits</span>
        </div>
      </div>
      <div class="gpa-prev-row">
        <label class="baseline-field">
          <span>Prev CGPA <small>/10</small></span>
          <input
            type="number"
            step="0.01"
            min="0"
            max="10"
            id="gpa-prev-cgpa"
            class="text-input mono"
            placeholder="e.g. 8.20"
            value="${escapeHtml(planner.prevCgpa || '')}"
          >
        </label>
        <label class="baseline-field">
          <span>Completed Credits</span>
          <input
            type="number"
            step="1"
            min="0"
            max="300"
            id="gpa-prev-credits"
            class="text-input mono"
            placeholder="e.g. 110"
            value="${escapeHtml(planner.prevCredits || '')}"
          >
        </label>
      </div>
      <div class="gpa-rows">${rowsHtml}</div>
    </section>
  `;
}

export function renderMarksViewHtml({ schedule, marksMap, gpaPlanner, escapeHtml, getCourseRailVar }) {
  const courses = Object.values(schedule.courses).sort((a, b) => {
    if (a.type !== b.type) return a.type === 'lab' ? 1 : -1;
    return a.code.localeCompare(b.code);
  });

  const cardsHtml = courses
    .map((course) => {
      const marks = (marksMap && marksMap[course.code]) || { cia1: '', cia2: '', cia3: '', internal: '' };
      const isLab = course.type === 'lab';
      const calc = computeCourseInternal(marks, isLab);
      const accent = getCourseRailVar(course.code);
      const pillText =
        calc.totalOutOf50 !== null ? `${calc.totalOutOf50.toFixed(1)} / 50` : 'Not entered';
      const pillCls =
        calc.totalOutOf50 === null
          ? ''
          : calc.totalOutOf50 >= 38
            ? 'att-band-pill--live'
            : calc.totalOutOf50 >= 25
              ? ''
              : 'att-band-pill--danger';

      const ciaTag = (key) => {
        if (calc.droppedCia === key) return ' <em class="cia-tag cia-tag--drop">Dropped</em>';
        if (calc.enteredCiaCount === 3 && calc.countedCias.includes(key)) {
          return ' <em class="cia-tag cia-tag--best">Best 2</em>';
        }
        return '';
      };

      const inputsHtml = isLab
        ? `
          <div class="marks-grid marks-grid--lab">
            <label class="baseline-field">
              <span>Lab Internal (/50)</span>
              <input
                type="number"
                step="0.5"
                min="0"
                max="50"
                name="internal"
                class="text-input mono"
                placeholder="0–50"
                value="${marks.internal === null || marks.internal === '' ? '' : marks.internal}"
              >
            </label>
          </div>
        `
        : `
          <div class="marks-grid">
            <label class="baseline-field ${calc.droppedCia === 'cia1' ? 'baseline-field--muted' : ''}">
              <span>CIA 1 <small>/50</small>${ciaTag('cia1')}</span>
              <input
                type="number"
                step="0.5"
                min="0"
                max="50"
                name="cia1"
                class="text-input mono"
                placeholder="—"
                value="${marks.cia1 === null || marks.cia1 === '' ? '' : marks.cia1}"
              >
            </label>
            <label class="baseline-field ${calc.droppedCia === 'cia2' ? 'baseline-field--muted' : ''}">
              <span>CIA 2 <small>/50</small>${ciaTag('cia2')}</span>
              <input
                type="number"
                step="0.5"
                min="0"
                max="50"
                name="cia2"
                class="text-input mono"
                placeholder="—"
                value="${marks.cia2 === null || marks.cia2 === '' ? '' : marks.cia2}"
              >
            </label>
            <label class="baseline-field ${calc.droppedCia === 'cia3' ? 'baseline-field--muted' : ''}">
              <span>CIA 3 <small>/50</small>${ciaTag('cia3')}</span>
              <input
                type="number"
                step="0.5"
                min="0"
                max="50"
                name="cia3"
                class="text-input mono"
                placeholder="—"
                value="${marks.cia3 === null || marks.cia3 === '' ? '' : marks.cia3}"
              >
            </label>
            <label class="baseline-field">
              <span>Internal <small>/10</small></span>
              <input
                type="number"
                step="0.5"
                min="0"
                max="10"
                name="internal"
                class="text-input mono"
                placeholder="—"
                value="${marks.internal === null || marks.internal === '' ? '' : marks.internal}"
              >
            </label>
          </div>
        `;

      return `
        <article class="course-card marks-course-card" style="--rail-color:${accent}">
          <div class="course-card-top">
            <div>
              <span class="course-code mono">${escapeHtml(course.code)}</span>
              <span class="marks-type-chip">${isLab ? 'Practical' : 'Theory'}</span>
              <span class="marks-saved-chip mono" data-marks-saved="${escapeHtml(course.code)}" aria-live="polite"></span>
            </div>
            <span class="att-band-pill ${pillCls} mono marks-total-pill" data-marks-pill="${escapeHtml(
              course.code
            )}">${escapeHtml(pillText)}</span>
          </div>
          <h3 class="class-title" style="margin-bottom:8px">${escapeHtml(course.title)}</h3>
          <form class="marks-tab-form" data-course="${escapeHtml(course.code)}" data-lab="${
            isLab ? '1' : '0'
          }">
            ${inputsHtml}
          </form>
          <div class="marks-live-panel" data-marks-panel="${escapeHtml(course.code)}">
            ${renderEseTargetPanelHtml(calc, marks, escapeHtml)}
          </div>
        </article>
      `;
    })
    .join('');

  return `
    <div class="courses-list">
      ${cardsHtml}
    </div>
    ${renderSgpaCardHtml({ courses, gpaPlanner, escapeHtml })}
  `;
}
