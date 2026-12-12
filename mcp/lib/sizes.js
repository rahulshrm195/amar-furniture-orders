// Inch sizes, the same way the order tracker handles them (copies of index.html's tidySize / fmtSize):
// stored plain ("34 1/2"), shown pretty ("34 ½"). If the app's versions change, change these too.
const FRAC_CH = { '1/2': '½', '1/3': '⅓', '2/3': '⅔', '1/4': '¼', '3/4': '¾', '1/5': '⅕', '2/5': '⅖', '3/5': '⅗', '4/5': '⅘', '1/6': '⅙', '5/6': '⅚', '1/8': '⅛', '3/8': '⅜', '5/8': '⅝', '7/8': '⅞' };
const SUP = '⁰¹²³⁴⁵⁶⁷⁸⁹', SUB = '₀₁₂₃₄₅₆₇₈₉';
const UNFRAC = Object.fromEntries(Object.entries(FRAC_CH).map(([k, v]) => [v, k]));

function fracStr(n, d) {
  const g = (a, b) => b ? g(b, a % b) : a, k = g(n, d); n /= k; d /= k;
  const whole = Math.floor(n / d); n -= whole * d;
  const f = !n ? '' : FRAC_CH[n + '/' + d] || [...String(n)].map(c => SUP[c]).join('') + '⁄' + [...String(d)].map(c => SUB[c]).join('');
  return whole && f ? whole + ' ' + f : (whole || !f ? String(whole) : '') + f;
}
export function fmtSize(v) {
  const s = String(v ?? '').trim();
  let m = s.match(/^(?:(\d+)\s+)?(\d+)\/(\d+)$/) || s.match(/^(\d+)[\s-]+(\d+)\/(\d+)$/);
  if (m && +m[3]) return fracStr((+m[1] || 0) * +m[3] + +m[2], +m[3]);
  m = s.match(/^(\d*)\.(\d+)$/);
  if (m) { const x = parseFloat(s), sixteenths = Math.round(x * 16); if (Math.abs(x * 16 - sixteenths) < 1e-6) return fracStr(sixteenths, 16); }
  return s;
}
const plainSize = v => String(v ?? '').replace(/ /g, ' ')
  .replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹]+⁄[₀₁₂₃₄₅₆₇₈₉]+/g, f => ' ' + [...f].map(c => c === '⁄' ? '/' : SUP.includes(c) ? SUP.indexOf(c) : SUB.indexOf(c)).join(''))
  .replace(/[½⅓⅔¼¾⅕⅖⅗⅘⅙⅚⅛⅜⅝⅞]/g, c => ' ' + UNFRAC[c]).replace(/\s+/g, ' ').trim();
/** 34.5, 69/2, 34-1/2 and 34 ½ all become "34 1/2" (exact sixteenths only; anything else is left as typed). */
export function tidySize(v) {
  if (typeof v === 'number') v = String(v);
  const s = plainSize(v);
  let n, d = 16;
  let m = s.match(/^(?:(\d+)\s+)?(\d+)\/(\d+)$/) || s.match(/^(\d+)[\s-]+(\d+)\/(\d+)$/);
  if (m && +m[3]) { d = +m[3]; n = (+m[1] || 0) * d + +m[2]; }
  else if ((m = s.match(/^(\d*)\.(\d+)$/))) { const x = parseFloat(s); n = Math.round(x * 16); if (Math.abs(x * 16 - n) > 1e-6) return s; }
  else return s;
  const g = (a, b) => b ? g(b, a % b) : a, k = g(n, d); n /= k; d /= k;
  const whole = Math.floor(n / d), r = n - whole * d;
  return r ? (whole ? whole + ' ' : '') + r + '/' + d : String(whole);
}
