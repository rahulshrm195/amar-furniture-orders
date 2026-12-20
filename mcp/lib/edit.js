// Editing orders and cut lists in place (MCP v2.0.0, P0 of the development brief). Pure functions: they take the
// stored documents and a list of operations and return the new documents plus a readable diff, or throw a
// clear error. The store runs them inside one Firestore transaction. They copy the app's rules (index.html):
// a piece the workshop has ticked is locked (only its note can change; more Nos become an "Extra" line; it is
// never unticked, removed or re-routed), a product with a processed part can't be removed or turned back into
// one piece, and only a next step that differs from the order type's default is stored.
import { createHash } from 'node:crypto';
import { defaultStep, pieceStep } from './orders.js';
import { fmtSize } from './sizes.js';

export class EditError extends Error {}
export class ConflictError extends Error {}

const rid = () => Math.random().toString(36).slice(2, 10);
const nos = v => parseFloat(v) || 1;
const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
export const processed = pc => !!(pc.done || pc.turned || pc.cnc);

// ── Revisions: a short hash of the stored document (without updatedAt), so a stale edit can be refused ──
const stable = v => v == null ? null : typeof v?.toMillis === 'function' ? 'ts:' + v.toMillis()
  : Array.isArray(v) ? v.map(stable) : typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, stable(v[k])])) : v;
export function revision(data) {
  if (!data) return null;
  const { updatedAt, id, ...rest } = data;
  return createHash('sha1').update(JSON.stringify(stable(rest))).digest('hex').slice(0, 12);
}

// ── Inches, exactly: 52 3/4, 52-3/4, 52¾, 52.75 and 3/16 all parse; feet, mm and cm are refused ──
const UNI = { '½': [1, 2], '⅓': [1, 3], '⅔': [2, 3], '¼': [1, 4], '¾': [3, 4], '⅛': [1, 8], '⅜': [3, 8], '⅝': [5, 8], '⅞': [7, 8], '⅙': [1, 6], '⅚': [5, 6], '⅕': [1, 5], '⅖': [2, 5], '⅗': [3, 5], '⅘': [4, 5] };
const SUP = '⁰¹²³⁴⁵⁶⁷⁸⁹', SUB = '₀₁₂₃₄₅₆₇₈₉';
const gcd = (a, b) => b ? gcd(b, a % b) : Math.abs(a);
const rat = (n, d) => { const g = gcd(n, d) || 1; return [n / g, d / g]; };
/** [numerator, denominator] in inches, or null for blank. Throws on units other than inches. */
export function parseInch(v) {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v === 'number') { if (!isFinite(v) || v < 0) throw new EditError(`Bad size ${v}`); return decRat(String(v)); }
  let s = String(v).trim().replace(/\u00a0/g, ' ');
  if (!s) return null;
  if (/(mm|cm|ft|feet|foot|'|′|\bm\b)/i.test(s)) throw new EditError(`"${v}": give sizes in inches (feet, mm and cm are not converted automatically)`);
  s = s.replace(/("|″|in(ch(es)?)?\.?)$/i, '').trim();
  s = s.replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹]+⁄[₀₁₂₃₄₅₆₇₈₉]+/g, f => ' ' + [...f].map(c => c === '⁄' ? '/' : SUP.includes(c) ? SUP.indexOf(c) : SUB.indexOf(c)).join(''));
  s = s.replace(/[½⅓⅔¼¾⅛⅜⅝⅞⅙⅚⅕⅖⅗⅘]/g, c => ' ' + UNI[c][0] + '/' + UNI[c][1]).replace(/\s+/g, ' ').trim();
  let m = s.match(/^(\d+)(?:[\s-]+(\d+)\/(\d+))?$/);
  if (m) return m[2] ? rat(+m[1] * +m[3] + +m[2], +m[3]) : [+m[1], 1];
  if ((m = s.match(/^(\d+)\/(\d+)$/)) && +m[2]) return rat(+m[1], +m[2]);
  if (/^\d*\.\d+$/.test(s)) return decRat(s);
  throw new EditError(`"${v}" is not a size in inches (e.g. 52 3/4, 52¾ or 52.75)`);
}
function decRat(s) { const [i, f = ''] = s.split('.'); const d = 10 ** f.length; return rat((+i || 0) * d + (+f || 0), d); }
const addRat = (a, b) => rat(a[0] * b[1] + b[0] * a[1], a[1] * b[1]);
/** The app's plain form: "53 3/4", "6", "0.3" (a decimal only when it isn't a fraction of a power of two). */
export function plainInch(r) {
  if (!r) return '';
  const [n, d] = r;
  if (d === 1) return String(n);
  if ((d & (d - 1)) === 0 && d <= 64) { const w = Math.floor(n / d), x = n - w * d; return (w ? w + ' ' : '') + x + '/' + d; }
  return String(Math.round(n / d * 10000) / 10000);
}
export const tidyInch = v => plainInch(parseInch(v));

// Allowance presets from the brief (always overridable; never applied unless asked)
export const PRESETS = {
  lathe_blank: { allow: { l: 1 }, cs: ['w', 't'], label: 'lathe blank: +1″ length, W/T marked' },
  cnc_mehrab: { allow: { l: 1 }, cs: ['t'], label: 'CNC mehrab: +1″ length, thickness marked' },
  exact: { allow: {}, cs: null, label: 'exact size' },
};
const CS = ['l', 'w', 't'];
const routeOf = r => ({ default: undefined, cut_only: '', lathe: 'lathe', cnc: 'cnc' })[r];

// ── Order items ──
/** Resolve an item by its id, or by 1-based index (legacy rows) with an identity check. */
function findItem(items, ref, expect) {
  let i = -1;
  if (typeof ref === 'string' && ref) i = items.findIndex(it => it.id === ref);
  else if (Number.isInteger(ref)) i = ref - 1;
  const it = items[i];
  if (!it) throw new EditError(`No item ${JSON.stringify(ref)} on this order`);
  if (typeof ref !== 'string' || !it.id) {
    if (!expect) throw new EditError(`Item ${ref} has no permanent id yet: send expect {name, l, b, w, qty} with it so the right row is changed`);
    for (const [k, v] of Object.entries(expect)) if (String(it[k] ?? '').trim() !== String(k === 'name' || k === 'note' || k === 'unit' || k === 'qty' ? v : tidyInch(v)).trim())
      throw new ConflictError(`Item ${ref} is "${it.name}" (${it.l || '–'} × ${it.b || '–'} × ${it.w || '–'}, qty ${it.qty}); it doesn't match what you expected (${k}). Read the order again.`);
  }
  return i;
}
export const withItemIds = items => (items || []).map(it => it.id ? it : { ...it, id: 'i' + rid() });
const cleanItem = (x, base = {}) => {
  const it = { ...base };
  if (x.name !== undefined) { if (!String(x.name).trim()) throw new EditError('An item needs a name'); it.name = String(x.name).trim(); }
  for (const k of ['l', 'b', 'w']) if (x[k] !== undefined) it[k] = tidyInch(x[k]);
  if (x.qty !== undefined) { if (!(+x.qty > 0)) throw new EditError('qty must be more than 0'); it.qty = String(x.qty); }
  if (x.unit !== undefined) it.unit = x.unit;
  if (x.note !== undefined) { if (x.note === '') delete it.note; else it.note = String(x.note); }
  return it;
};
/** Pieces of the cut list made for an item: linked by id, or (older lists) by name like the app's piecesOfItem. */
export function linkedPieces(c, items, it) {
  if (!c?.pieces) return [];
  const key = s => String(s || '').trim().toLowerCase(), n = key(it.name);
  const gids = (c.groups || []).filter(g => key(g.name) === n).map(g => g.id);
  return c.pieces.filter(pc => (it.id && pc.item === it.id) || (!pc.item && (gids.includes(pc.group) || key(pc.from || pc.name) === n)));
}
export function applyItemOps(p, c, ops = []) {
  let items = (p.items || []).map(it => ({ ...it }));
  const diff = [], pieceRenames = [];
  for (const op of ops) {
    if (op.op === 'add') {
      const it = { id: 'i' + rid(), unit: 'Nos', qty: '1', ...cleanItem(op.item) };
      if (!it.name) throw new EditError('An item needs a name');
      let at = items.length;
      if (op.after !== undefined && op.after !== 'end') at = op.after === 'start' ? 0 : findItem(items, op.after, op.expect) + 1;
      items.splice(at, 0, it); diff.push({ op: 'add', item: it, position: at + 1 });
    } else if (op.op === 'patch') {
      const i = findItem(items, op.ref, op.expect), old = items[i];
      if (old.deliveredAt && Object.keys(op.set || {}).some(k => k !== 'note')) throw new EditError(`"${old.name}" is delivered (${old.deliveredAt}); only its note can change`);
      const nw = cleanItem(op.set || {}, old);
      if (nw.name !== old.name) pieceRenames.push({ item: { ...old, id: old.id }, name: nw.name });
      items[i] = nw; diff.push({ op: 'patch', id: old.id || null, position: i + 1, before: old, after: nw });
    } else if (op.op === 'move') {
      const i = findItem(items, op.ref, op.expect), [it] = items.splice(i, 1);
      const to = Math.max(1, Math.min(items.length + 1, op.to)) - 1;
      items.splice(to, 0, it); diff.push({ op: 'move', id: it.id || null, from: i + 1, to: to + 1 });
    } else if (op.op === 'remove') {
      if (!op.confirm) throw new EditError('Removing an item needs confirm: true (after the owner approves)');
      const i = findItem(items, op.ref, op.expect), it = items[i];
      if (it.deliveredAt) throw new EditError(`"${it.name}" is delivered; it can't be removed`);
      const lp = linkedPieces(c, p.items || [], it);
      if (lp.some(processed)) throw new EditError(`"${it.name}" has cut list pieces the workshop has already processed (${lp.filter(processed).map(x => x.name).join(', ')}); it can't be removed`);
      if (lp.length && !op.keep_linked_pieces) throw new EditError(`"${it.name}" has ${lp.length} cut list piece(s) (${lp.map(x => x.id).join(', ')}). Remove them with cut_ops in the same change, or send keep_linked_pieces: true`);
      items.splice(i, 1); diff.push({ op: 'remove', id: it.id || null, position: i + 1, before: it });
    } else throw new EditError(`Unknown item op ${op.op}`);
  }
  return { items: withItemIds(items), diff, pieceRenames };
}

// ── Cut list rows ──
/** The list as the editor shows it: one-piece rows and products (with their parts), in order. */
export function toEntries(c) {
  const pieces = c?.pieces || [], groups = c?.groups || [], ids = new Set(groups.map(g => g.id));
  const entries = pieces.filter(pc => !ids.has(pc.group)).map(pc => ({ pc }));
  [...groups].sort((a, b) => (a.pos ?? 1e9) - (b.pos ?? 1e9))
    .forEach(g => entries.splice(Math.min(g.pos ?? entries.length, entries.length), 0, { g, parts: pieces.filter(pc => pc.group === g.id) }));
  return entries;
}
export function fromEntries(entries) {
  const pieces = [], groups = [];
  entries.forEach((e, i) => {
    if (e.pc) pieces.push(e.pc);
    else { groups.push({ ...e.g, pos: i }); e.parts.forEach(pc => pieces.push({ ...pc, group: e.g.id })); }
  });
  return { pieces, groups };
}
function locate(entries, id) {
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e.pc?.id === id) return { e, i };
    if (e.g?.id === id) return { e, i, group: true };
    const j = e.parts?.findIndex(pc => pc.id === id) ?? -1;
    if (j >= 0) return { e, i, part: j };
  }
  throw new EditError(`No cut list row or product with id ${id}`);
}
const resolveItem = (items, ref) => {
  if (ref === undefined || ref === null) return null;
  const it = typeof ref === 'string' ? items.find(x => x.id === ref) : items[ref - 1];
  if (!it) throw new EditError(`from_item ${JSON.stringify(ref)}: the order has no item ${ref}`);
  return it;
};
/** Sizes from a row spec: stock sizes as given, or finished size + allowance (a preset or per side). */
function sizesOf(spec, it, base = {}) {
  const stockGiven = CS.some(k => spec[k] !== undefined);
  const allowGiven = spec.preset !== undefined || spec.allowance !== undefined;
  if (stockGiven && allowGiven) throw new EditError(`"${spec.name || base.name}": give either stock sizes (l, w, t) or finished + allowance / preset, not both`);
  if (stockGiven) { const out = {}; for (const k of CS) out[k] = spec[k] !== undefined ? tidyInch(spec[k]) : base[k] ?? ''; return { ...out, fin: null }; }
  if (!allowGiven && !spec.finished) return null;
  const pre = spec.preset ? PRESETS[spec.preset] : null;
  if (spec.preset && !pre) throw new EditError(`Unknown preset ${spec.preset} (${Object.keys(PRESETS).join(', ')})`);
  // Always from the finished size, never from the current blank, so saving again never adds the allowance twice
  const fin = spec.finished || base.fin || (it ? { l: it.l, w: it.b, t: it.w } : null);
  if (!fin) throw new EditError(`"${spec.name || base.name}": an allowance needs the finished size (finished {l, w, t}) or from_item`);
  const allow = spec.allowance || pre?.allow || base.allow || {};
  const out = { fin: {}, allow: {} };
  for (const k of CS) {
    const f = parseInch(fin[k]), a = allow[k] ? parseInch(allow[k]) : null;
    out.fin[k] = plainInch(f); if (a) out.allow[k] = plainInch(a);
    out[k] = f ? plainInch(a ? addRat(f, a) : f) : '';
  }
  return { ...out, presetCs: pre?.cs ?? null };
}
/** A new piece, as the app stores it. ctx: { order, items, group (target product, if any) } */
export function makePiece(spec, ctx) {
  const { order, items, group } = ctx;
  if (!String(spec.name || '').trim()) throw new EditError('A cut list row needs a name');
  const it = resolveItem(items, spec.from_item);
  const sz = sizesOf(spec, it) || { l: '', w: '', t: '', fin: null };
  let qty = spec.qty ?? 1;
  if (!(+qty > 0)) throw new EditError(`"${spec.name}": qty must be more than 0`);
  if (group && +group.qty > 1) {
    if (!spec.qty_mode) throw new EditError(`"${spec.name}" goes under "${group.name}" × ${group.qty}: say qty_mode "total" (pieces to cut in all) or "per_product"`);
    if (spec.qty_mode === 'per_product') qty = +qty * +group.qty;
  }
  const def = defaultStep(order.projectType), step = spec.route === undefined || spec.route === 'default' ? def : routeOf(spec.route);
  const cs = spec.cut_size_ok ?? sz.presetCs ?? [];
  return {
    id: rid(), name: String(spec.name).trim(), ...(group ? { group: group.id } : {}),
    ...(it ? { from: it.name, ...(it.id ? { item: it.id } : {}) } : {}),
    l: sz.l, w: sz.w, t: sz.t, qty: String(r2(qty)), wood: spec.wood ?? '', note: spec.note ?? '',
    ...(step !== def ? { step } : {}), cs: [...new Set(cs.filter(k => CS.includes(k)))], hold: !!spec.hold,
    ...(sz.fin ? { fin: sz.fin, allow: sz.allow } : {}),
    done: false, doneBy: '', doneAt: '', turned: false, turnedBy: '', turnedAt: '', cnc: false, cncBy: '', cncAt: '', createdAt: new Date().toISOString(),
  };
}
function patchPiece(pc, set, ctx) {
  const keys = Object.keys(set);
  if (processed(pc)) {
    const bad = keys.filter(k => !['note', 'qty'].includes(k));
    if (bad.length) throw new EditError(`"${pc.name}" (${pc.id}) is already processed by the workshop; only its note can change, and more Nos become an Extra line (refused: ${bad.join(', ')})`);
  }
  const nw = { ...pc };
  if (set.name !== undefined) { if (!String(set.name).trim()) throw new EditError('A row needs a name'); nw.name = String(set.name).trim(); }
  const it = resolveItem(ctx.items, set.from_item ?? (pc.item ? pc.item : undefined));
  const sz = sizesOf({ ...set, name: nw.name }, set.from_item !== undefined ? it : (pc.fin ? null : it), pc);
  if (sz) { for (const k of CS) nw[k] = sz[k]; if (sz.fin) { nw.fin = sz.fin; nw.allow = sz.allow; } else { delete nw.fin; delete nw.allow; } if (set.cut_size_ok === undefined && sz.presetCs) nw.cs = sz.presetCs; }
  if (set.from_item !== undefined) { if (it) { nw.from = it.name; if (it.id) nw.item = it.id; } }
  if (set.wood !== undefined) nw.wood = set.wood;
  if (set.note !== undefined) nw.note = set.note;
  if (set.hold !== undefined) nw.hold = !!set.hold;
  if (set.cut_size_ok !== undefined) nw.cs = [...new Set(set.cut_size_ok.filter(k => CS.includes(k)))];
  if (set.route !== undefined) { const def = defaultStep(ctx.order.projectType), step = set.route === 'default' ? def : routeOf(set.route); if (step !== def) nw.step = step; else delete nw.step; }
  let extra = null;
  if (set.qty !== undefined) {
    if (!(+set.qty > 0)) throw new EditError('qty must be more than 0');
    if (processed(pc)) {
      const more = r2(+set.qty - nos(pc.qty));
      if (more < 0) throw new EditError(`"${pc.name}" is processed; its qty can't go down (${pc.qty})`);
      if (more > 0) extra = { ...nw, id: rid(), qty: String(more), note: (nw.note ? nw.note + ' · ' : '') + 'Extra', done: false, doneBy: '', doneAt: '', turned: false, turnedBy: '', turnedAt: '', cnc: false, cncBy: '', cncAt: '', createdAt: new Date().toISOString() };
      delete extra?.byDlv;
    } else nw.qty = String(r2(+set.qty));
  }
  return { nw, extra };
}
export function applyCutOps(p, c, items, ops = []) {
  const entries = toEntries(c).map(e => e.pc ? { pc: { ...e.pc } } : { g: { ...e.g }, parts: e.parts.map(x => ({ ...x })) });
  const ctx = { order: p, items };
  const diff = [];
  const groupOf = id => entries.find(e => e.g?.id === id);
  for (const op of ops) {
    if (op.op === 'add') {
      const rows = op.rows || (op.row ? [op.row] : []);
      if (!rows.length) throw new EditError('add needs row or rows');
      const ge = op.group ? groupOf(op.group) : null;
      if (op.group && !ge) throw new EditError(`No product ${op.group}`);
      const made = rows.map(r => makePiece(r, { ...ctx, group: ge?.g }));
      if (ge) {
        let at = ge.parts.length;
        if (op.after) { const j = ge.parts.findIndex(x => x.id === op.after); if (j < 0) throw new EditError(`${op.after} is not a part of ${ge.g.name}`); at = j + 1; }
        ge.parts.splice(at, 0, ...made);
      } else {
        let at = entries.length;
        if (op.after === 'start') at = 0; else if (op.after) at = locate(entries, op.after).i + 1;
        entries.splice(at, 0, ...made.map(pc => ({ pc })));
      }
      made.forEach(pc => diff.push({ op: 'add', piece: pc, ...(ge ? { product: ge.g.name } : {}) }));
    } else if (op.op === 'patch') {
      const L = locate(entries, op.id);
      if (L.group) throw new EditError(`${op.id} is a product; use patch_product`);
      const pc = L.part !== undefined ? L.e.parts[L.part] : L.e.pc;
      const { nw, extra } = patchPiece(pc, op.set || {}, ctx);
      if (L.part !== undefined) { L.e.parts[L.part] = nw; if (extra) L.e.parts.splice(L.part + 1, 0, extra); }
      else { L.e.pc = nw; if (extra) entries.splice(L.i + 1, 0, { pc: extra }); }
      diff.push({ op: 'patch', id: pc.id, before: pc, after: nw }); if (extra) diff.push({ op: 'add', piece: extra, reason: 'more Nos on a processed piece (Extra line)' });
    } else if (op.op === 'move') {
      const L = locate(entries, op.id);
      if (L.part !== undefined) {
        const [x] = L.e.parts.splice(L.part, 1); const to = Math.max(1, Math.min(L.e.parts.length + 1, op.to)) - 1;
        L.e.parts.splice(to, 0, x); diff.push({ op: 'move', id: op.id, within: L.e.g.name, to: to + 1 });
      } else {
        const [x] = entries.splice(L.i, 1); const to = Math.max(1, Math.min(entries.length + 1, op.to)) - 1;
        entries.splice(to, 0, x); diff.push({ op: 'move', id: op.id, from: L.i + 1, to: to + 1 });
      }
    } else if (op.op === 'remove') {
      const L = locate(entries, op.id);
      if (L.group) {
        if (L.e.parts.some(processed)) throw new EditError(`"${L.e.g.name}" has processed parts; it can't be removed`);
        entries.splice(L.i, 1); diff.push({ op: 'remove', id: op.id, product: L.e.g, parts: L.e.parts });
      } else {
        const pc = L.part !== undefined ? L.e.parts[L.part] : L.e.pc;
        if (processed(pc)) throw new EditError(`"${pc.name}" (${pc.id}) is processed by the workshop; it can't be removed (only the tablet can untick it)`);
        if (L.part !== undefined) L.e.parts.splice(L.part, 1); else entries.splice(L.i, 1);
        diff.push({ op: 'remove', id: pc.id, before: pc });
      }
    } else if (op.op === 'make_product') {
      // One piece → Made of parts, like the editor: the row becomes the product heading (its parts are added next)
      const L = locate(entries, op.id);
      if (!L.e.pc || L.part !== undefined) throw new EditError(`${op.id} is not a one-piece row`);
      if (processed(L.e.pc)) throw new EditError(`"${L.e.pc.name}" is processed; it can't become a product`);
      const pc = L.e.pc, g = { id: rid(), name: op.name ?? pc.name, l: op.l !== undefined ? tidyInch(op.l) : pc.l, w: op.w !== undefined ? tidyInch(op.w) : pc.w, t: op.t !== undefined ? tidyInch(op.t) : pc.t, qty: String(op.qty ?? pc.qty ?? 1) };
      entries[L.i] = { g, parts: [] };
      const made = (op.parts || []).map(r => makePiece(r, { ...ctx, group: g }));
      entries[L.i].parts.push(...made);
      diff.push({ op: 'make_product', from: pc, product: g, parts: made });
    } else if (op.op === 'patch_product') {
      const ge = groupOf(op.id); if (!ge) throw new EditError(`No product ${op.id}`);
      const before = { ...ge.g }, s = op.set || {};
      if (s.name !== undefined) ge.g.name = String(s.name).trim();
      for (const k of CS) if (s[k] !== undefined) ge.g[k] = tidyInch(s[k]);
      if (s.qty !== undefined) ge.g.qty = String(s.qty);
      diff.push({ op: 'patch_product', id: op.id, before, after: ge.g });
    } else if (op.op === 'make_one_piece') {
      const L = locate(entries, op.id); if (!L.group) throw new EditError(`${op.id} is not a product`);
      if (L.e.parts.some(processed)) throw new EditError(`"${L.e.g.name}" has processed parts; it stays a product`);
      if (L.e.parts.length && !op.drop_parts) throw new EditError(`"${L.e.g.name}" has ${L.e.parts.length} parts; send drop_parts: true to remove them`);
      const g = L.e.g, pc = makePiece({ name: g.name, l: g.l, w: g.w, t: g.t, qty: +g.qty || 1 }, ctx);
      entries[L.i] = { pc }; diff.push({ op: 'make_one_piece', product: g, piece: pc, dropped: L.e.parts });
    } else throw new EditError(`Unknown cut op ${op.op}`);
  }
  return { ...fromEntries(entries), diff };
}

// ── Reading: everything the brief asks for, nothing invented ──
export function cutCounts(c, p) {
  const pcs = c?.pieces || [], sum = ps => r2(ps.reduce((s, x) => s + nos(x.qty), 0));
  const route = k => { const ps = pcs.filter(x => pieceStep(x, p) === k); return ps.length ? { rows: ps.length, nos: sum(ps), done_nos: sum(ps.filter(x => x[k === 'lathe' ? 'turned' : 'cnc'])) } : null; };
  return { rows: pcs.length, nos: sum(pcs), cut_done_nos: sum(pcs.filter(x => x.done)), on_hold_nos: sum(pcs.filter(x => x.hold && !x.done)),
    products: (c?.groups || []).length, lathe: route('lathe'), cnc: route('cnc') };
}
const disp = v => v ? fmtSize(v) : '';
export function fullPiece(pc, p, index) {
  const eff = pieceStep(pc, p), prog = (f, by, at) => ({ done: !!pc[f], by: pc[by] || null, at: pc[at] || null });
  return {
    index, id: pc.id, name: pc.name, product_id: pc.group || null,
    size: { l: pc.l || '', w: pc.w || '', t: pc.t || '', display: [pc.l, pc.w, pc.t].map(v => disp(v) || '–').join(' × ') + ' in' },
    finished: pc.fin || null, allowance: pc.allow || null,
    qty: pc.qty || '1', wood: pc.wood ?? '', note: pc.note ?? '', hold: !!pc.hold, cut_size_ok: pc.cs || [],
    route: { explicit: pc.step === undefined ? null : pc.step === '' ? 'cut_only' : pc.step, effective: eff || 'cut_only', inherited: pc.step === undefined },
    source: pc.item || pc.from ? { item_id: pc.item || null, item_name: pc.from || null } : null,
    progress: { cut: prog('done', 'doneBy', 'doneAt'), ...(eff === 'lathe' ? { turned: prog('turned', 'turnedBy', 'turnedAt') } : {}), ...(eff === 'cnc' ? { cnc: prog('cnc', 'cncBy', 'cncAt') } : {}) },
    ...(pc.byDlv ? { marked_by_delivery: pc.byDlv } : {}), locked: processed(pc),
  };
}
export function fullCut(c, p) {
  if (!c) return null;
  let n = 0;
  const rows = toEntries(c).map(e => e.pc ? { type: 'piece', ...fullPiece(e.pc, p, ++n) }
    : { type: 'product', id: e.g.id, name: e.g.name, size: { l: e.g.l || '', w: e.g.w || '', t: e.g.t || '' }, qty: e.g.qty || '1', qty_note: 'part qty is the total to cut, not per product',
        parts: e.parts.map(pc => fullPiece(pc, p, ++n)) });
  return { revision: revision(c), dept: c.dept || 'wood', workshop_note: c.notes || '', hidden: !!c.hidden,
    pinned: { cutting: !!c.active, turning: !!c.activeLathe, cnc: !!c.activeCnc }, rows, counts: cutCounts(c, p) };
}
// Where each kind of note lives, and who can read it (the app's screens)
export const NOTE_PLACES = {
  card: 'Card notes (activityLog): every app user (admins, manager, designer) on the card and order view; append only',
  specs: 'Notes / Specs (notes): every app user in the order view and form',
  internal: 'Internal notes (internalNotes): admins only on screen (bots can read it)',
  item: 'Item note (items[].note): every app user; copied to the cut list when a list is made from the items',
  workshop: 'Workshop note (cut list notes): the workshop tablet and the printed slip',
  piece: 'Piece note (cut list piece note): the tablet under the piece name, and the slip',
  designer_internal: 'Not in the app: there is no designer-visible internal note',
};
export const BOT_CAN = {
  read: ['orders (all fields incl. internal notes and amounts)', 'cut lists', 'settings', 'carpenters', 'change history'],
  write: ['create orders and cut lists', 'order fields: stage, carpenter, client, phone, description, dates, size, hold, amount, lathe / CNC value, items, notes, Drive folder',
    'cut list rows, products and workshop note (never unticking or changing processed pieces)', 'append notes', 'history records'],
  never: ['delete or archive', 'advance, payments, order numbers', 'tick or untick workshop work', 'Settings, bot logins, workDays (left as is)'],
};

/** A new cut list from explicit rows (create_cut_list / create_order): products by name, in the given order. */
export function buildRows(order, items, rows, products = []) {
  const entries = [], byName = {};
  for (const r of rows) {
    const spec = { ...r, route: r.route ?? r.next_step };
    if (r.product) {
      const key = r.product.trim().toLowerCase();
      let e = byName[key];
      if (!e) {
        const pr = products.find(x => x.name.trim().toLowerCase() === key) || {};
        e = byName[key] = { g: { id: rid(), name: r.product.trim(), l: pr.l !== undefined ? tidyInch(pr.l) : '', w: pr.w !== undefined ? tidyInch(pr.w) : '', t: pr.t !== undefined ? tidyInch(pr.t) : '', qty: String(pr.qty ?? 1) }, parts: [] };
        entries.push(e);
      }
      e.parts.push(makePiece(spec, { order, items, group: e.g }));
    } else entries.push({ pc: makePiece(spec, { order, items }) });
  }
  return fromEntries(entries);
}

/** The whole order as stored, with ids, raw and display sizes, links, revisions and what the bot may do. */
export function fullOrder(p, c, log = []) {
  const items = p.items || [];
  return {
    id: p.id, order_no: p.orderNo ? '#' + p.orderNo : null, revision: revision(p),
    client: p.client, phone: p.phone || '', type: p.projectType, stage: p.status ?? 0, on_hold: !!p.onHold, archived: !!p.archived,
    order_date: p.orderDate || '', deadline: p.deadline || '', delivered_at: p.deliveredAt || '', description: p.item || '',
    job_size: p.size || 'm', carpenter: p.carpenter || '', work_days: +p.workDays || 0, drawing: p.drawingNA ? 'not needed' : p.drawingDone ? 'done' : 'pending',
    money: { amount: +p.amount || 0, received: +p.advance || 0, balance: Math.max(0, (+p.amount || 0) - (+p.advance || 0)), lathe_value: +p.latheValue || 0, cnc_value: +p.cncValue || 0,
      note: 'lathe / CNC values are parts of the total, never added to it' },
    drive: { url: p.driveFolderUrl || null, name: p.driveFolderName || null, status: p.driveFolderStatus || (p.driveFolderUrl ? 'done' : null) },
    created_by: p.createdBy || null, bot: p.bot || null,
    items: items.map((it, i) => ({ index: i + 1, id: it.id || null, name: it.name, size: { l: it.l || '', b: it.b || '', w: it.w || '', display: [it.l, it.b, it.w].map(v => disp(v) || '–').join(' × ') + ' in' },
      qty: it.qty || '1', unit: it.unit || 'Nos', note: it.note ?? '', delivered_at: it.deliveredAt || null,
      cut_pieces: linkedPieces(c, items, it).map(pc => pc.id) })),
    notes: { specs: p.notes || '', internal: p.internalNotes || '', card: log },
    cut_list: fullCut(c, p),
    note_places: NOTE_PLACES, bot_permissions: BOT_CAN,
    deep_link: null, deep_link_note: 'The app has no link to a single order; open orders.amarfurniture.in and search the #number',
  };
}
