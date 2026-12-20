// Editing rules (MCP v2.0.0): exact inches, locks on processed pieces, Extra lines, presets that never double,
// products made of parts, items by id, revisions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseInch, tidyInch, applyItemOps, applyCutOps, buildRows, revision, cutCounts, toEntries, EditError, ConflictError } from '../lib/edit.js';

test('inches parse exactly; other units are refused', () => {
  for (const v of ['52¾', '52 3/4', '52-3/4', '52.75', '52 ¾"', 52.75]) assert.equal(tidyInch(v), '52 3/4', String(v));
  assert.equal(tidyInch('3/16'), '3/16'); assert.equal(tidyInch('6 7/8'), '6 7/8'); assert.equal(tidyInch('26⅞'), '26 7/8');
  assert.equal(tidyInch('1 ⁵⁄₁₆'), '1 5/16'); assert.equal(tidyInch(''), '');
  for (const v of ['10mm', "2'", '3 ft', '25 cm']) assert.throws(() => parseInch(v), EditError, v);
});

const lathe = (extra = {}) => ({ id: 'o1', orderNo: 1218, projectType: 'lathe', items: [{ id: 'iA', name: 'Post', l: '36', b: '3', w: '3', qty: '8' }], ...extra });
const pc = (id, x = {}) => ({ id, name: 'Post', l: '37', w: '3', t: '3', qty: '4', wood: 'Teak', note: '', cs: ['w', 't'], hold: false, done: false, turned: false, cnc: false, ...x });

test('processed pieces are locked: note only; more Nos become an Extra line; never unticked or removed', () => {
  const c = { pieces: [pc('a', { done: true, doneBy: 'Ravi', doneAt: '2026-12-01' }), pc('b')], groups: [] };
  assert.throws(() => applyCutOps(lathe(), c, lathe().items, [{ op: 'patch', id: 'a', set: { l: 38 } }]), /processed/);
  assert.throws(() => applyCutOps(lathe(), c, lathe().items, [{ op: 'remove', id: 'a' }]), /processed/);
  assert.throws(() => applyCutOps(lathe(), c, lathe().items, [{ op: 'patch', id: 'a', set: { qty: 2 } }]), /can't go down/);
  const r = applyCutOps(lathe(), c, lathe().items, [{ op: 'patch', id: 'a', set: { qty: 6, note: 'चौकोर' } }]);
  assert.equal(r.pieces.length, 3);
  assert.deepEqual([r.pieces[0].qty, r.pieces[0].done, r.pieces[0].doneBy, r.pieces[0].note], ['4', true, 'Ravi', 'चौकोर']);
  assert.deepEqual([r.pieces[1].qty, r.pieces[1].done, r.pieces[1].note, r.pieces[1].wood, r.pieces[1].cs], ['2', false, 'चौकोर · Extra', 'Teak', ['w', 't']]);
  assert.equal(r.pieces[2].id, 'b', 'the other rows stay in place');
});

test('flag-only patch keeps sizes; explicit route is told apart from the inherited one', () => {
  const c = { pieces: [pc('b')], groups: [] };
  const r = applyCutOps(lathe(), c, lathe().items, [{ op: 'patch', id: 'b', set: { cut_size_ok: ['t'] } }]);
  assert.deepEqual([r.pieces[0].l, r.pieces[0].w, r.pieces[0].t, r.pieces[0].cs], ['37', '3', '3', ['t']]);
  const r2 = applyCutOps(lathe(), c, lathe().items, [{ op: 'patch', id: 'b', set: { route: 'cut_only' } }]);
  assert.equal(r2.pieces[0].step, '', 'cut only on a lathe order is stored');
  const r3 = applyCutOps(lathe(), { pieces: r2.pieces, groups: [] }, lathe().items, [{ op: 'patch', id: 'b', set: { route: 'default' } }]);
  assert.equal('step' in r3.pieces[0], false, 'back to the order type');
});

test('presets work from the finished size, so applying again never adds the allowance twice', () => {
  const o = { id: 'o', projectType: 'lathe', items: [{ id: 'iP', name: 'Pillar', l: '52 3/4', b: '4', w: '4', qty: '2' }] };
  const { pieces } = buildRows(o, o.items, [{ name: 'Pillar', from_item: 'iP', preset: 'lathe_blank', qty: 2, wood: 'Teak' }]);
  assert.deepEqual([pieces[0].l, pieces[0].w, pieces[0].t, pieces[0].cs, pieces[0].fin.l, pieces[0].allow.l, pieces[0].item], ['53 3/4', '4', '4', ['w', 't'], '52 3/4', '1', 'iP']);
  const again = applyCutOps(o, { pieces, groups: [] }, o.items, [{ op: 'patch', id: pieces[0].id, set: { preset: 'lathe_blank' } }]);
  assert.equal(again.pieces[0].l, '53 3/4');
  assert.throws(() => buildRows(o, o.items, [{ name: 'x', l: 10, preset: 'exact' }]), /not both/);
});

test('products: parts listed under the heading; qty semantics must be explicit; no duplicate parent', () => {
  const o = { id: 'o', projectType: 'woodwork', items: [] };
  assert.throws(() => buildRows(o, [], [{ name: 'Leg', l: 18, w: 2, t: 2, qty: 4, product: 'Table' }], [{ name: 'Table', l: 30, w: 20, t: 20, qty: 2 }]), /qty_mode/);
  const r = buildRows(o, [], [{ name: 'Leg', l: 18, w: 2, t: 2, qty: 4, product: 'Table', qty_mode: 'per_product' }, { name: 'Puffy', l: 16, w: 16, t: 16, qty: 2 }], [{ name: 'Table', l: 30, w: 20, t: 20, qty: 2 }]);
  assert.deepEqual([r.groups.length, r.pieces.length, r.pieces[0].qty, r.pieces[0].group === r.groups[0].id], [1, 2, '8', true]);
  const e = toEntries(r); assert.deepEqual(e.map(x => x.g ? 'product' : 'piece'), ['product', 'piece']);
});

test('items by id; older rows by number need an identity check; delivered items keep their sizes', () => {
  const p = { id: 'o', projectType: 'woodwork', items: [{ name: 'Door', l: '84', b: '36', w: '1 1/2', qty: '1' }, { id: 'iT', name: 'Threshold', l: '37 1/2', b: '6 7/8', w: '1 1/2', qty: '1', deliveredAt: '2026-12-01' }] };
  assert.throws(() => applyItemOps(p, null, [{ op: 'patch', ref: 1, set: { b: 34 } }]), /expect/);
  assert.throws(() => applyItemOps(p, null, [{ op: 'patch', ref: 1, expect: { name: 'Window' }, set: { b: 34 } }]), ConflictError);
  const r = applyItemOps(p, null, [{ op: 'patch', ref: 1, expect: { name: 'Door', b: 36 }, set: { b: '35 1/2' } }]);
  assert.equal(r.items[0].b, '35 1/2'); assert.ok(r.items[0].id, 'got a permanent id'); assert.equal(r.items[0].l, '84');
  assert.throws(() => applyItemOps(p, null, [{ op: 'patch', ref: 'iT', set: { b: 6 } }]), /delivered/);
  assert.throws(() => applyItemOps(p, null, [{ op: 'remove', ref: 'iT', confirm: true }]), /delivered/);
});

test('revision ignores updatedAt and changes with content', () => {
  assert.equal(revision({ a: 1, updatedAt: 5 }), revision({ a: 1, updatedAt: 9 }));
  assert.notEqual(revision({ a: 1 }), revision({ a: 2 }));
});
