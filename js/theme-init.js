/* Anti-FOUC theme bootstrap — externalized so strict CSP can ban inline scripts */
(function () {
  try {
    var raw =
      localStorage.getItem('timetable.sectionE.v1') ||
      localStorage.getItem('timetable.sectionA.v1');
    var prefs = raw ? JSON.parse(raw) : {};
    var pref = prefs && typeof prefs.theme === 'string' ? prefs.theme : 'auto';
    var prefersDark =
      window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    var resolved =
      pref === 'glass'
        ? 'glass'
        : pref === 'dark' || (pref === 'auto' && prefersDark)
          ? 'dark'
          : 'light';
    document.documentElement.setAttribute('data-theme', resolved);
    var tint =
      prefs && (prefs.glassTint === 'indigo' || prefs.glassTint === 'mist')
        ? prefs.glassTint
        : 'slate';
    document.documentElement.setAttribute('data-glass-tint', tint);
    var meta = document.getElementById('meta-theme-color');
    if (meta) {
      var glassColor = tint === 'indigo' ? '#252A4A' : tint === 'mist' ? '#3B424B' : '#324354';
      meta.setAttribute(
        'content',
        resolved === 'glass' ? glassColor : resolved === 'dark' ? '#101012' : '#FFF0E3'
      );
    }
  } catch (e) {
    // Fallback gracefully to light theme if storage is unavailable
  }
})();
