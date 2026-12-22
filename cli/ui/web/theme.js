// Runs before the first paint (a plain script in <head>): applies the theme the toggle picked, so a
// dark page never flashes light. No entry = follow the system.
try {
  const t = localStorage.getItem('crew.theme');
  if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t;
} catch {}
