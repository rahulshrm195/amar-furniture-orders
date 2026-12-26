// The order tracker's rules, for the MCP server: order types, stages, sections, what a new order and its
// cut list look like, and the summaries the agent gets back. Mirrors index.html; keep the two in step.
import { tidySize, fmtSize } from './sizes.js';

export const TYPES = {
  woodwork: 'Woodwork', plywood: 'Plywood / Home', modular: 'Modular Kitchen', lathe: 'Lathe Work',
  timber: 'Timber Supply', cnc: 'CNC Work', other: 'Other',
};
export const STAGES = ['Order Taken', 'In Progress', 'Finishing', 'Ready', 'Delivered'];
export const SIZES = { s: 'Small', m: 'Medium', b: 'Big' };
export const hasCutList = t => ['woodwork', 'timber', 'lathe', 'cnc'].includes(t);
// What happens to a piece after cutting when it has no step of its own (index.html defaultStep)
export const defaultStep = t => (t === 'lathe' || t === 'cnc' ? t : '');

export const isDelivered = p => (p.status ?? 0) >= 4;
// Cancelled orders (app v5.6.0) are put away like archived ones; a cancelled item (cancelledAt) is out of every count
export const isCancelled = p => !!p.cancelled;
export const isArchived = p => !!p.archived || isCancelled(p);
export const isReady = p => (p.status ?? 0) === 3 && !p.onHold && !isArchived(p);
export const isOnHold = p => !!p.onHold && !isArchived(p);
export const liveItems = p => (p.items || []).filter(it => !it.cancelledAt);
export const isActive = p => !isDelivered(p) && !isReady(p) && !isOnHold(p) && !isArchived(p);
export const needsDrawing = p => isActive(p) && !p.drawingDone && !p.drawingNA;

/** Today in India as YYYY-MM-DD (the shop's day, wherever the agent runs). */
export const todayIST = (d = new Date()) => d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
export const daysLeft = (deadline, today = todayIST()) => !deadline ? null : Math.round((Date.parse(deadline) - Date.parse(today)) / 864e5);

// The app's list sections
export const SECTIONS = {
  woodwork: p => isActive(p) && p.projectType === 'woodwork',
  plywood: p => isActive(p) && ['plywood', 'modular', 'other'].includes(p.projectType),
  lathe: p => isActive(p) && p.projectType === 'lathe',
  timber: p => isActive(p) && p.projectType === 'timber',
  cnc: p => isActive(p) && p.projectType === 'cnc',
  ready: isReady,
  hold: p => isOnHold(p) && !isDelivered(p),
  running: p => !isDelivered(p) && !isArchived(p),
  delivered: p => isDelivered(p) && !isArchived(p),
  archived: p => !!p.archived,
  cancelled: isCancelled,
};
export const sectionOf = p => isCancelled(p) ? 'cancelled' : isArchived(p) ? 'archived' : isDelivered(p) ? 'delivered' : isOnHold(p) ? 'on hold' : isReady(p) ? 'ready'
  : ({ woodwork: 'woodwork', lathe: 'lathe', timber: 'timber', cnc: 'cnc' })[p.projectType] || 'plywood, modular & others';

const rid = () => Math.random().toString(36).slice(2, 10);
const nos = v => parseFloat(v) || 1;
const r2 = n => Math.round((Number(n) || 0) * 100) / 100;

/** Order items as the app stores them: plain sizes, qty as text, unit Nos unless given. */
export function cleanItems(items = []) {
  return items.filter(it => (it.name || '').trim()).map(it => ({
    id: 'i' + rid(),   // permanent item id (app v5.1.0)
    name: it.name.trim(), l: tidySize(it.l ?? ''), b: tidySize(it.b ?? ''), w: tidySize(it.w ?? ''),
    qty: String(it.qty ?? 1), unit: it.unit || 'Nos', ...(it.note ? { note: String(it.note).trim() } : {}),
  }));
}

/** The order document for a new order (number, rank and timestamps are added by the store). */
export function buildOrder(a, { bot, now = new Date().toISOString() } = {}) {
  const type = a.project_type || 'woodwork';
  return {
    client: a.client.trim(), projectType: type, otherLabel: type === 'other' ? (a.other_label || '').trim() : '',
    item: (a.description || '').trim(), phone: (a.phone || '').trim(),
    orderDate: a.order_date || todayIST(), deadline: a.deadline,
    amount: Number(a.amount) || 0, advance: Number(a.advance) || 0,
    latheValue: hasCutList(type) ? Number(a.lathe_value) || 0 : 0, cncValue: hasCutList(type) ? Number(a.cnc_value) || 0 : 0,
    items: cleanItems(a.items), status: a.status ?? 0, carpenter: '', size: a.job_size || 'm',
    notes: (a.notes || '').trim(), internalNotes: (a.internal_notes || '').trim(), onHold: !!a.on_hold,
    ...(type === 'timber' ? { drawingNA: true } : {}),   // timber supply only needs sizes, no drawing
    ...((a.status ?? 0) === 4 ? { deliveredAt: todayIST() } : {}),
    bot, activityLog: [{ text: `Order created by ${bot} 🤖`, time: now }],
  };
}

/**
 * Cut-list pieces from the order's items, as the app's "Copy sizes from order items": L → L, B → W, W → T, same qty
 * and note. `steps[i]` ('' | 'lathe' | 'cnc') sets item i's next step; only a step that differs from the order
 * type's default is stored, like the app.
 */
export function buildPieces(order, steps = {}, now = new Date().toISOString()) {
  const def = defaultStep(order.projectType);
  return order.items.flatMap((it, i) => {
    if (it.cancelledAt) return [];   // a cancelled item is never cut
    const step = steps[i] ?? def;
    return [{
      id: rid(), name: it.name, from: it.name, ...(it.id ? { item: it.id } : {}), l: it.l, w: it.b, t: it.w, qty: it.qty, wood: '', note: it.note || '',
      ...(step !== def ? { step } : {}), cs: [], hold: false,
      done: false, doneBy: '', doneAt: '', turned: false, turnedBy: '', turnedAt: '', cnc: false, cncBy: '', cncAt: '', createdAt: now,
    }];
  });
}
/**
 * A custom cut list (v1.2.0): the agent's own cutting rows instead of a copy of the items. Each row:
 * { name, l, w, t, qty, wood, note, next_step: 'cut_only'|'lathe'|'cnc', cut_size_ok: ['l','w','t'], from_item: 1-based item no, product }.
 * Rows with the same `product` become a "Made of parts" product (cutlists.groups), placed where its first part is;
 * `products` may give a product's overall sizes { name, l, w, t, qty }. Returns { pieces, groups } like the app's editor saves.
 */
export function buildCustomPieces(order, rows, products = [], now = new Date().toISOString()) {
  const def = defaultStep(order.projectType), STEP = { cut_only: '', lathe: 'lathe', cnc: 'cnc' };
  const pieces = [], groups = [], byName = {};
  let pos = 0;   // place among the list's entries (one-piece rows and products), as cutEntries reads it
  for (const r of rows) {
    const it = r.from_item ? order.items?.[r.from_item - 1] : null;
    if (r.from_item && !it) throw new Error(`Row "${r.name}": the order has no item ${r.from_item}.`);
    let group = '';
    if (r.product) {
      const key = r.product.trim().toLowerCase();
      if (!byName[key]) {
        const pr = products.find(x => x.name.trim().toLowerCase() === key) || {};
        byName[key] = { id: rid(), name: r.product.trim(), l: tidySize(pr.l ?? ''), w: tidySize(pr.w ?? ''), t: tidySize(pr.t ?? ''), qty: String(pr.qty ?? 1), pos: pos++ };
        groups.push(byName[key]);
      }
      group = byName[key].id;
    } else pos++;
    const step = r.next_step ? STEP[r.next_step] : def;
    pieces.push({
      id: rid(), name: r.name.trim(), ...(it ? { from: it.name } : {}), ...(group ? { group } : {}),
      l: tidySize(r.l ?? ''), w: tidySize(r.w ?? ''), t: tidySize(r.t ?? ''), qty: String(r.qty ?? 1), wood: r.wood || '', note: r.note || '',
      ...(step !== def ? { step } : {}), cs: [...new Set((r.cut_size_ok || []).filter(x => ['l', 'w', 't'].includes(x)))], hold: false,
      done: false, doneBy: '', doneAt: '', turned: false, turnedBy: '', turnedAt: '', cnc: false, cncBy: '', cncAt: '', createdAt: now,
    });
  }
  return { pieces, groups };
}
/** index.html cutMeta: what the tablet shows about the order. */
export const cutMeta = p => ({
  rank: p.rank ?? null, dept: p.projectType === 'lathe' || p.projectType === 'cnc' ? p.projectType : 'wood',
  orderNo: p.orderNo || 0, client: p.client || '', title: p.item || '', deadline: p.deadline || '',
  hidden: !!p.archived || !!p.cancelled || (p.status ?? 0) >= 4,
});

// ── What the agent gets back ──
const size = it => [it.l, it.b, it.w].some(Boolean) ? [it.l, it.b, it.w].map(v => fmtSize(v) || '–').join(' × ') + ' in' : '';
export const pieceStep = (pc, p) => pc.step ?? defaultStep(p.projectType);

/** Progress of an order's cut list, in Nos (blank qty = 1), like the order cards. */
export function cutProgress(c, p) {
  if (!c?.pieces?.length) return null;
  const sum = ps => r2(ps.reduce((t, x) => t + nos(x.qty), 0));
  const live = c.pieces.filter(x => !x.hold);
  const out = { pieces: c.pieces.length, nos: sum(live), cut: sum(live.filter(x => x.done)) };
  for (const [k, f] of [['lathe', 'turned'], ['cnc', 'cnc']]) {
    const mine = live.filter(x => pieceStep(x, p) === k);
    if (mine.length) out[k === 'lathe' ? 'turned' : 'cnc_done'] = `${sum(mine.filter(x => x[f]))} of ${sum(mine)}`;
  }
  const held = sum(c.pieces.filter(x => x.hold));
  if (held) out.on_hold = held;
  return out;
}

export function orderRow(p, c, today = todayIST()) {
  const left = daysLeft(p.deadline, today);
  const live = liveItems(p), n = live.length ? r2(live.reduce((t, x) => t + nos(x.qty), 0)) : 0;
  const cp = cutProgress(c, p);
  return {
    order_no: p.orderNo ? '#' + p.orderNo : null, id: p.id, client: p.client, description: p.item || '',
    type: TYPES[p.projectType] || p.projectType, section: sectionOf(p), stage: STAGES[Math.min(p.status ?? 0, 4)],
    due: p.deadline || '', ...(left != null && !isDelivered(p) ? { days_left: left } : {}),
    ...(p.size === 'b' ? { job_size: 'Big' } : p.size === 's' ? { job_size: 'Small' } : {}),
    ...(p.carpenter ? { carpenter: p.carpenter } : {}),
    ...(n ? { items: live.length, nos: n } : {}),
    ...(isCancelled(p) ? { cancelled: `${p.cancelledAt || ''} · ${p.cancelReason || ''}` } : {}),
    ...(cp ? { cut: `${cp.cut} of ${cp.nos}` } : {}),
    ...(p.bot ? { created_by: p.bot + ' 🤖' } : {}),
  };
}

export function orderDetail(p, c, today = todayIST()) {
  const notes = [...(p.activityLog || [])].sort((a, b) => String(b.time || '').localeCompare(String(a.time || '')));
  const amount = Number(p.amount) || 0, advance = Number(p.advance) || 0;
  return {
    ...orderRow(p, c, today), phone: p.phone || '', order_date: p.orderDate || '',
    ...(p.otherLabel ? { other_label: p.otherLabel } : {}),
    on_hold: !!p.onHold, ...(p.deliveredAt ? { delivered_on: p.deliveredAt } : {}),
    drawing: p.drawingNA ? 'not needed' : p.drawingDone ? 'done' : 'pending',
    amount, received: advance, balance: Math.max(0, amount - advance),
    ...(p.latheValue ? { lathe_value: p.latheValue } : {}), ...(p.cncValue ? { cnc_value: p.cncValue } : {}),
    items: (p.items || []).map((it, i) => ({ no: i + 1, name: it.name, size: size(it), qty: `${it.qty} ${it.unit || 'Nos'}`,
      ...(it.note ? { note: it.note } : {}), ...(it.deliveredAt ? { delivered_on: it.deliveredAt } : {}),
      ...(it.cancelledAt ? { cancelled_on: it.cancelledAt, cancel_reason: it.cancelReason || '' } : {}) })),
    specs: p.notes || '', internal_notes: p.internalNotes || '',
    notes: notes.slice(0, 10).map(n => ({ when: n.time, text: n.text })),
    ...(p.driveFolderUrl ? { drive_folder: p.driveFolderUrl } : {}),
    cut_list: cutProgress(c, p) || 'none yet',
  };
}

export function cutListDetail(c, p) {
  const step = { '': 'cut only', lathe: 'then lathe', cnc: 'then CNC' };
  const groups = Object.fromEntries((c.groups || []).map(g => [g.id, g.name]));
  return {
    order_no: p.orderNo ? '#' + p.orderNo : null, client: p.client, progress: cutProgress(c, p),
    ...(c.notes ? { workshop_notes: c.notes } : {}),
    pieces: c.pieces.map((x, i) => {
      const s = pieceStep(x, p);
      return {
        no: i + 1, name: x.name, ...(x.group && groups[x.group] ? { part_of: groups[x.group] } : {}),
        size: [x.l, x.w, x.t].map(v => fmtSize(v) || '–').join(' × ') + ' in', qty: x.qty, next: step[s] ?? s,
        ...(x.wood ? { wood: x.wood } : {}), ...(x.note ? { note: x.note } : {}), ...(x.cs?.length ? { cut_size_ok: x.cs } : {}),
        ...(x.from ? { from_item: x.from } : {}),
        status: x.hold ? 'on hold' : [x.done ? `cut${x.doneBy ? ' by ' + x.doneBy : ''}` : 'not cut',
          ...(s === 'lathe' ? [x.turned ? 'turned' : 'not turned'] : []), ...(s === 'cnc' ? [x.cnc ? 'CNC done' : 'CNC pending'] : [])].join(', '),
      };
    }),
  };
}

/** Find an order by "#1201", "1201" or its document id. */
export function findOrder(projects, ref) {
  const s = String(ref ?? '').trim(), n = s.replace(/^#/, '');
  if (!s) return null;
  // Drive folder link or id (…/folders/<id>), or the folder's exact name
  const fid = (s.match(/folders\/([A-Za-z0-9_-]{10,})/) || s.match(/[?&]id=([A-Za-z0-9_-]{10,})/) || [])[1] || (/^[A-Za-z0-9_-]{25,}$/.test(s) ? s : null);
  return projects.find(p => p.id === s) || (/^\d+$/.test(n) ? projects.find(p => String(p.orderNo) === n) : null)
    || (fid ? projects.find(p => (p.driveFolderUrl || '').includes(fid)) : null)
    || projects.find(p => p.driveFolderName && p.driveFolderName.trim().toLowerCase() === s.toLowerCase()) || null;
}

export function searchOrders(projects, a, today = todayIST()) {
  const q = (a.search || '').trim().toLowerCase(), qn = q.replace(/^#/, '');
  const sec = SECTIONS[a.section || 'running'];
  let xs = projects.filter(p => sec(p));
  if (q) xs = xs.filter(p => (p.client || '').toLowerCase().includes(q) || (p.item || '').toLowerCase().includes(q)
    || (p.phone || '').replace(/\s/g, '').includes(qn) || (/^\d+$/.test(qn) && String(p.orderNo || '').includes(qn)));
  if (a.overdue) xs = xs.filter(p => !isDelivered(p) && p.deadline && daysLeft(p.deadline, today) < 0);
  if (a.due_within_days != null) xs = xs.filter(p => !isDelivered(p) && p.deadline && daysLeft(p.deadline, today) <= a.due_within_days);
  if (a.stage != null) xs = xs.filter(p => (p.status ?? 0) === a.stage);
  return xs.sort((x, y) => (x.deadline || '9').localeCompare(y.deadline || '9'));
}

// ── Workshop workload (index.html workloadPlan, v4.14.0) ──
// Carpenter-days per order (its workDays, else its job size's days) times the share left at its stage; the shop's
// carpenter-days per weekday from HazriPro's summary, else the Settings number (Wednesday half). The shop works
// through the running orders by due date; on-hold orders are counted apart.
export const WL_DEF = { s: 2, m: 6, b: 15, p0: 100, p1: 60, p2: 20, people: 0 };
export function wlSettings(settings = {}) {
  const w = settings.workload || {}, o = {};
  for (const k in WL_DEF) { const v = parseFloat(w[k]); o[k] = Number.isFinite(v) && v >= 0 ? v : WL_DEF[k]; }
  return o;
}
const jobSize = p => (p.size === 's' || p.size === 'b' ? p.size : 'm');
export const workLeft = (p, w) => { const st = p.status ?? 0; return st >= 3 ? 0 : (+p.workDays > 0 ? +p.workDays : w[jobSize(p)]) * w['p' + st] / 100; };
const addDays = (iso, n) => new Date(Date.parse(iso) + n * 864e5).toISOString().slice(0, 10);
const weekday = iso => new Date(iso + 'T00:00:00Z').getUTCDay();
const r1 = n => Math.round(n * 10) / 10;

export function workload(projects, settings, cap, today = todayIST()) {
  const w = wlSettings(settings);
  let byWd, people, source;
  if (cap && cap.people > 0 && Array.isArray(cap.byWeekday) && cap.byWeekday.some(v => v > 0)) {
    byWd = cap.byWeekday.map(v => +v || 0); people = cap.people; source = `HazriPro attendance, as of ${cap.to || '?'}`;
  } else if (w.people > 0) {
    people = w.people; byWd = [0, 1, 2, 3, 4, 5, 6].map(d => (d === 3 ? people / 2 : people)); source = 'carpenters number in Settings';
  } else return { note: 'No carpenter count: switch on Workload sharing in HazriPro, or set the carpenters in the app\'s Settings → Workshop workload.' };
  const all = projects.filter(p => !isArchived(p) && !isDelivered(p));
  const held = all.filter(p => p.onHold && workLeft(p, w) > 0);
  const dl = p => p.deadline || '9999';
  const q = all.filter(p => !p.onHold && workLeft(p, w) > 0)
    .sort((a, b) => (dl(a) < dl(b) ? -1 : dl(a) > dl(b) ? 1 : (a.rank ?? 0) - (b.rank ?? 0)));
  const MAXD = 1500, capCum = [], perCum = [];
  for (let i = 0, c = 0, pc = 0; i < MAXD; i++) { const v = byWd[weekday(addDays(today, i))]; capCum.push(c += v); perCum.push(pc += v / people); }
  const late = [];
  let load = 0, i = 0, need = 0, needUntil = null, short = 0;
  for (const p of q) {
    load += workLeft(p, w);
    while (i < MAXD - 1 && capCum[i] < load - 1e-9) i++;
    const left = daysLeft(p.deadline, today);
    if (left == null || left < 0) continue;
    const ready = addDays(today, i);
    if (ready > p.deadline) late.push({ order_no: p.orderNo ? '#' + p.orderNo : '', client: p.client || '', due: p.deadline, ready_about: ready });
    const at = Math.min(left, MAXD - 1), n = perCum[at] > 0 ? load / perCum[at] : Infinity;
    if (n > need) need = n;
    if (n > people + 1e-9 && (!needUntil || p.deadline > needUntil)) needUntil = p.deadline;
    short = Math.max(short, load - capCum[at]);
  }
  let busy = 0;
  for (let k = 0; k <= i && load > 0; k++) if (byWd[weekday(addDays(today, k))] > 0) busy++;
  return {
    carpenters: people, ...(cap?.present != null && source.startsWith('HazriPro') ? { at_work_per_day: cap.present } : {}), source,
    work_days_left: r1(load), running_orders: q.length, busy_working_days: busy, busy_until: load > 0 ? addDays(today, i) : null,
    on_hold: { orders: held.length, work_days: r1(held.reduce((a, p) => a + workLeft(p, w), 0)) },
    will_miss_date: late,
    ...(needUntil ? { to_meet_every_date: { carpenters_needed: Math.ceil(need - 1e-9), until: needUntil, or_outsource_work_days: Math.ceil(short - 1e-9) } } : {}),
  };
}

export function dailySummary(projects, cutlists, today = todayIST(), work = null) {
  const running = projects.filter(SECTIONS.running);
  const row = p => orderRow(p, cutlists[p.id], today);
  const left = p => daysLeft(p.deadline, today);
  const count = k => projects.filter(SECTIONS[k]).length;
  return {
    today,
    running: { woodwork: count('woodwork'), plywood_modular_others: count('plywood'), lathe: count('lathe'), timber: count('timber'), cnc: count('cnc'),
      ready_to_deliver: count('ready'), on_hold: count('hold') },
    overdue: running.filter(p => p.deadline && left(p) < 0).sort((a, b) => left(a) - left(b)).map(row),
    due_today: running.filter(p => left(p) === 0).map(row),
    due_this_week: running.filter(p => left(p) > 0 && left(p) <= 7).sort((a, b) => left(a) - left(b)).map(row),
    drawing_pending: projects.filter(needsDrawing).map(row),
    ...(work ? { workshop_workload: work } : {}),
  };
}
