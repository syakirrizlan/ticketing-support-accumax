'use strict';
// Loaded in <head> so the saved theme applies before the page paints.
// 'auto' follows the PC's own light/dark setting.
window.Theme = (() => {
  const KEY = 'rsd-theme';
  const ORDER = ['auto', 'light', 'dark'];
  const LABEL = { auto: 'Theme: Auto', light: 'Theme: Light', dark: 'Theme: Dark' };
  const read = () => {
    try { const v = localStorage.getItem(KEY); return ORDER.includes(v) ? v : 'auto'; } catch { return 'auto'; }
  };
  const apply = (v) => {
    if (v === 'auto') delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = v;
  };
  apply(read());
  return {
    get: read,
    label: () => LABEL[read()],
    next() {
      const v = ORDER[(ORDER.indexOf(read()) + 1) % ORDER.length];
      try { localStorage.setItem(KEY, v); } catch { /* private mode: lasts until reload */ }
      apply(v);
      return LABEL[v];
    },
  };
})();
