// The order logic the MCP server shares with the app: sizes, new orders, cut lists, search and summaries.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tidySize, fmtSize } from '../lib/sizes.js';
import { buildOrder, buildPieces, cutMeta, findOrder, searchOrders, dailySummary, orderDetail, cutListDetail, workload, buildCustomPieces } from '../lib/orders.js';

test('sizes are tidied like the app', () => {
  for (const [a, b] of [[40.5, '40 1/2'], ['16.25', '16 1/4'], ['69/2', '34 1/2'], ['34-1/2', '34 1/2'], ['34 ½', '34 1/2'], ['3', '3'], ['34.3', '34.3'], ['', '']]) assert.equal(tidySize(a), b);
  assert.equal(fmtSize('2 1/2'), '2 ½');
  assert.equal(fmtSize('3/16'), '³⁄₁₆');
});

const lp076 = {
  client: 'Vignesh Gaware', project_type: 'lathe', deadline: '2026-12-20', order_date: '2026-12-12', amount: 27670.49,
  description: 'Lathe work as per LathePro estimate LP-076', notes: 'Wood (Teak) supplied by Amar Furniture.',
  items: [
    { name: 'Pillar', l: 40.5, b: 3, w: 3, qty: 4 },
    { name: 'Leg', l: '16.25', b: 2.5, w: 2.5, qty: 8, note: 'Round' },
    { name: 'Rail', l: 72, b: 3, w: 2, qty: 2, next_step: 'cut_only' },
    { name: '', l: 1 },
  ],
};

test('a new order looks like one saved by the app', () => {
  const o = buildOrder(lp076, { bot: 'hermes', now: '2026-12-12T10:00:00.000Z' });
  assert.equal(o.projectType, 'lathe');
  assert.equal(o.status, 0);
  assert.equal(o.size, 'm');
  assert.equal(o.items.length, 3, 'empty item rows are dropped');
  const { id: itemId, ...it0 } = o.items[0]; assert.match(itemId, /^i[a-z0-9]+$/, 'items get a permanent id');
  assert.deepEqual(it0, { name: 'Pillar', l: '40 1/2', b: '3', w: '3', qty: '4', unit: 'Nos' });
  assert.equal(o.items[1].note, 'Round');
  assert.equal(o.bot, 'hermes');
  assert.match(o.activityLog[0].text, /hermes 🤖/);
  assert.equal(buildOrder({ ...lp076, project_type: 'timber' }, { bot: 'h' }).drawingNA, true);
  assert.equal(buildOrder({ ...lp076, project_type: 'plywood', lathe_value: 500 }, { bot: 'h' }).latheValue, 0, 'no machine share for types without a cut list');
});

test('cut list pieces: L → L, B → W, W → T, and timber-only items are cut only', () => {
  const o = buildOrder(lp076, { bot: 'hermes' });
  const ps = buildPieces(o, { 2: '' });
  assert.equal(ps.length, 3);
  assert.deepEqual([ps[0].l, ps[0].w, ps[0].t, ps[0].qty, ps[0].from], ['40 1/2', '3', '3', '4', 'Pillar']);
  assert.equal(ps[0].step, undefined, 'follows the lathe order (default) → not stored');
  assert.equal(ps[2].step, '', 'cut only differs from the lathe default → stored');
  assert.equal(ps[1].note, 'Round');
  assert.equal(ps.every(p => p.done === false && p.turned === false && p.hold === false), true);
  const w = buildPieces({ ...o, projectType: 'woodwork' }, { 0: 'lathe' });
  assert.equal(w[0].step, 'lathe'); assert.equal(w[1].step, undefined);
  assert.deepEqual(cutMeta({ ...o, orderNo: 1201, rank: 7 }), { rank: 7, dept: 'lathe', orderNo: 1201, client: 'Vignesh Gaware', title: lp076.description, deadline: '2026-12-20', hidden: false });
});

const today = '2026-12-12';
const projects = [
  { id: 'a', orderNo: 1201, client: 'Vignesh Gaware', item: 'Pillars', phone: '98765 43210', projectType: 'lathe', status: 1, deadline: '2026-12-10', amount: 1000, advance: 400, activityLog: [{ text: 'old', time: '2026-12-01' }, { text: 'new', time: '2026-12-11' }], items: [{ name: 'Pillar', l: '40 1/2', b: '3', w: '3', qty: '4', unit: 'Nos' }] },
  { id: 'b', orderNo: 1202, client: 'Asha', projectType: 'woodwork', status: 0, deadline: '2026-12-12' },
  { id: 'c', orderNo: 1203, client: 'Ready One', projectType: 'plywood', status: 3, deadline: '2026-12-15' },
  { id: 'd', orderNo: 1204, client: 'Done', projectType: 'cnc', status: 4, deadline: '2026-12-01' },
  { id: 'e', orderNo: 1205, client: 'Old', projectType: 'woodwork', status: 0, archived: true, deadline: '2026-11-01' },
  { id: 'f', orderNo: 1206, client: 'Held', projectType: 'timber', status: 1, onHold: true, deadline: '2026-12-19', drawingNA: true },
];
const cutlists = { a: { pieces: [ { id: 1, name: 'Pillar', l: '40 1/2', w: '3', t: '3', qty: '4', done: true, doneBy: 'Ravi', turned: false }, { id: 2, name: 'Rail', l: '72', w: '3', t: '2', qty: '2', step: '', hold: true } ] } };

test('finding and searching orders', () => {
  assert.equal(findOrder(projects, '#1203').id, 'c');
  assert.equal(findOrder(projects, '1201').id, 'a');
  assert.equal(findOrder(projects, 'f').id, 'f');
  assert.equal(findOrder(projects, '#9999'), null);
  assert.deepEqual(searchOrders(projects, { search: 'vignesh' }, today).map(p => p.id), ['a']);
  assert.deepEqual(searchOrders(projects, { search: '9876543210' }, today).map(p => p.id), ['a']);
  assert.deepEqual(searchOrders(projects, {}, today).map(p => p.id), ['a', 'b', 'c', 'f'], 'running: not delivered or archived, by due date');
  assert.deepEqual(searchOrders(projects, { overdue: true }, today).map(p => p.id), ['a']);
  assert.deepEqual(searchOrders(projects, { section: 'ready' }, today).map(p => p.id), ['c']);
  assert.deepEqual(searchOrders(projects, { section: 'hold' }, today).map(p => p.id), ['f']);
  assert.deepEqual(searchOrders(projects, { section: 'lathe' }, today).map(p => p.id), ['a']);
});

test('summary, detail and cut list', () => {
  const s = dailySummary(projects, cutlists, today);
  assert.deepEqual(s.overdue.map(x => x.order_no), ['#1201']);
  assert.deepEqual(s.due_today.map(x => x.order_no), ['#1202']);
  assert.deepEqual(s.due_this_week.map(x => x.order_no), ['#1203', '#1206']);
  assert.equal(s.running.on_hold, 1);
  assert.deepEqual(s.drawing_pending.map(x => x.order_no), ['#1201', '#1202']);
  const d = orderDetail(projects[0], cutlists.a, today);
  assert.equal(d.balance, 600);
  assert.equal(d.days_left, -2);
  assert.deepEqual(d.notes.map(n => n.text), ['new', 'old'], 'newest first');
  assert.equal(d.items[0].size, '40 ½ × 3 × 3 in');
  assert.deepEqual(d.cut_list, { pieces: 2, nos: 4, cut: 4, turned: '0 of 4', on_hold: 2 });
  const c = cutListDetail(cutlists.a, projects[0]);
  assert.equal(c.pieces[0].status, 'cut by Ravi, not turned');
  assert.equal(c.pieces[1].next, 'cut only');
  assert.equal(c.pieces[1].status, 'on hold');
});

test('workshop workload (same case as the app)', () => {
  const mk = (n, x) => ({ id: 'w' + n, client: 'C' + n, orderNo: 1200 + n, status: 0, deadline: '2026-12-30', rank: n, ...x });
  const ps = [mk(1, { size: 'b', deadline: '2026-12-20' }), mk(2, { status: 1, deadline: '2027-01-10' }), mk(3, { size: 's', status: 2, deadline: '2026-12-18' }),
    mk(4, { onHold: true }), mk(5, { status: 3 }), mk(6, { workDays: 4, deadline: '2026-12-10' }), mk(7, { status: 4 }), mk(8, { archived: true })];
  const cap = { people: 5, present: 4.6, byWeekday: [null, 5, 5, 2.5, 5, 5, 5], to: '2026-12-15' };
  const w = workload(ps, {}, cap, '2026-12-16');
  assert.equal(w.work_days_left, 23);
  assert.equal(w.busy_working_days, 6);
  assert.equal(w.busy_until, '2026-12-22');
  assert.deepEqual(w.on_hold, { orders: 1, work_days: 6 });
  assert.deepEqual(w.will_miss_date.map(x => [x.order_no, x.ready_about]), [['#1201', '2026-12-21']]);
  assert.deepEqual(w.to_meet_every_date, { carpenters_needed: 6, until: '2026-12-20', or_outsource_work_days: 2 });
  const f = workload(ps, { workload: { people: 4 } }, null, '2026-12-16');
  assert.equal(f.source, 'carpenters number in Settings');
  assert.equal(f.busy_until, '2026-12-22');
  assert.ok(workload(ps, {}, null, '2026-12-16').note);
});

test('custom cut list rows (v1.2.0)', () => {
  const order = { projectType: 'woodwork', items: [{ name: 'Main door', l: '84', b: '36', w: '2', qty: '1' }, { name: 'Sofa 3 Seater', l: '78', b: '32', w: '30', qty: '1' }] };
  const { pieces, groups } = buildCustomPieces(order, [
    { name: 'Door stile', l: '85.5', w: '4', t: '2 1/4', qty: 2, wood: 'Teak', next_step: 'cnc', cut_size_ok: ['w', 't', 'w'], from_item: 1 },
    { name: 'Back rail', l: 78, w: 3, t: 2, qty: 2, product: 'Sofa 3 Seater', from_item: 2 },
    { name: 'Leg', l: 8, w: 3, t: 3, qty: 4, product: 'sofa 3 seater', next_step: 'lathe' },
    { name: 'Spare plank', l: 48, w: 6, t: 1 },
  ], [{ name: 'Sofa 3 Seater', l: 78, w: 32, t: 30, qty: 1 }]);
  assert.equal(pieces.length, 4);
  assert.deepEqual([pieces[0].l, pieces[0].t, pieces[0].step, pieces[0].cs, pieces[0].from, pieces[0].qty], ['85 1/2', '2 1/4', 'cnc', ['w', 't'], 'Main door', '2']);
  assert.equal(groups.length, 1, 'one product for both sofa rows (name case ignored)');
  assert.deepEqual([groups[0].name, groups[0].l, groups[0].pos], ['Sofa 3 Seater', '78', 1]);
  assert.equal(pieces[1].group, groups[0].id); assert.equal(pieces[2].group, groups[0].id);
  assert.equal(pieces[2].step, 'lathe'); assert.equal(pieces[3].group, undefined); assert.equal(pieces[3].qty, '1');
  assert.throws(() => buildCustomPieces(order, [{ name: 'x', from_item: 5 }]), /no item 5/);
});
