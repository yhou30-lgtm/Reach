/* Theme colour. Loaded in the head so the saved colour applies before the page paints.
   A chosen colour is darkened if white text on it would be hard to read (contrast under 4.5 to 1). */
(() => {
  const KEY = 'reach.v1.theme';
  const PRESETS = [['Midnight Blue', '#263B59'], ['Forest', '#1F5F46'], ['Plum', '#5B2A6E'], ['Slate', '#3F4A5A'], ['Crimson', '#9B1C2E'], ['Teal', '#0F6B73']];
  const valid = x => typeof x === 'string' && /^#[0-9a-f]{6}$/i.test(x);
  const rgb = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
  const lin = c => { c /= 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
  const lum = hex => { const [r, g, b] = rgb(hex).map(lin); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const contrastOnWhite = hex => 1.05 / (lum(hex) + 0.05);
  const toHex = a => '#' + a.map(v => Math.round(v).toString(16).padStart(2, '0')).join('');
  const darken = (hex, f) => toHex(rgb(hex).map(v => v * (1 - f)));
  const fix = hex => { let c = hex; for (let i = 0; i < 40 && contrastOnWhite(c) < 4.5; i++) c = darken(c, 0.06); return c; };
  const read = () => { try { const v = localStorage.getItem(KEY); return valid(v) ? v : PRESETS[0][1]; } catch (e) { return PRESETS[0][1]; } };
  function apply(hex) {
    const c = fix(valid(hex) ? hex : PRESETS[0][1]);
    const s = document.documentElement.style;
    s.setProperty('--primary', c);
    s.setProperty('--primary-hover', darken(c, 0.15));
  }
  window.ReachTheme = {
    presets: PRESETS, fix, get: read,
    set(hex) { if (!valid(hex)) return; try { localStorage.setItem(KEY, hex); } catch (e) { /* ignore */ } apply(hex); }
  };
  apply(read());
})();
