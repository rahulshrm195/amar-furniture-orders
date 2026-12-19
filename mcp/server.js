#!/usr/bin/env node
// Amar Furniture orders MCP server — lets an AI agent (e.g. Hermes) look up, create and update orders and cut
// lists in the order tracker (orders.amarfurniture.in), the same way the app does. Runs over stdio.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import * as store from './lib/store.js';
import {
  TYPES, STAGES, hasCutList, buildOrder, cleanItems, findOrder, searchOrders, orderRow, orderDetail, cutListDetail,
  dailySummary, workload, buildCustomPieces, isArchived, todayIST,
} from './lib/orders.js';

const VERSION = '1.2.0';
const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const STEP = { cut_only: '', lathe: 'lathe', cnc: 'cnc' };

const size = z.union([z.string(), z.number()]).optional();
const itemSchema = z.object({
  name: z.string().min(1).describe('Item name, e.g. "Sofa leg", "Pillar"'),
  l: size.describe('Length in inches, e.g. 40.5, "40 1/2"'),
  b: size.describe('Breadth in inches'),
  w: size.describe('Width / thickness in inches'),
  qty: z.number().positive().default(1).describe('Quantity'),
  unit: z.enum(['Nos', 'Sets', 'Pairs', 'Sqft', 'Rft', 'Kg', 'Ltr']).default('Nos'),
  note: z.string().optional().describe('Note for this item (shown to the workshop on the cut list)'),
  next_step: z.enum(['cut_only', 'lathe', 'cnc']).optional()
    .describe('After cutting. Leave out to follow the order type (Lathe Work → lathe, CNC Work → cnc, others → cut only). Use cut_only for timber-only items in a lathe order.'),
});

// A custom cutting row (create_cut_list / create_order `pieces`, v1.2.0)
const pieceSchema = z.object({
  name: z.string().min(1).describe('Piece name as the carpenters say it, e.g. "Pillar", "Door stile", "Sofa back rail"'),
  l: size.describe('Cutting length in inches, allowances already added'),
  w: size.describe('Cutting width in inches'),
  t: size.describe('Cutting thickness in inches'),
  qty: z.number().positive().default(1).describe('How many to cut (in total)'),
  wood: z.string().optional().describe('Wood, e.g. "Teak", "Sal", "Babool"'),
  note: z.string().optional().describe('Note for the workshop, shown under the piece name'),
  next_step: z.enum(['cut_only', 'lathe', 'cnc']).optional().describe('After cutting. Leave out to follow the order type (Lathe Work → lathe, CNC Work → cnc, others → cut only).'),
  cut_size_ok: z.array(z.enum(['l', 'w', 't'])).optional().describe('Sides where the standard cut size (about ¼" less) is fine: shown double-underlined on the tablet and slip (the app\'s "=" marks)'),
  from_item: z.number().int().min(1).optional().describe('The order item (1 = first) this piece is for, so delivering that item ticks it'),
  product: z.string().optional().describe('For a product made of parts (sofa, zula, mandir steps): the product\'s name; rows with the same product are listed under it'),
});
const productSchema = z.object({ name: z.string().min(1), l: size, w: size, t: size, qty: z.number().positive().default(1) })
  .describe('Overall size of a product made of parts (optional, for the heading)');
const PIECES_HELP = 'pieces: your own cutting rows instead of a copy of the items. Use it when the cutting sizes differ from the order sizes ' +
  '(add the cutting allowances yourself), when one item is cut from several parts, or when some items are not cut by us ' +
  '(customer-supplied or job-work items: leave them out). Show the owner the rows and wait for a yes first.';

const ok = (obj, lead) => ({ content: [{ type: 'text', text: (lead ? lead + '\n' : '') + JSON.stringify(obj, null, 2) }] });
const fail = (e) => ({ isError: true, content: [{ type: 'text', text: (e instanceof store.AccessError ? 'Access problem: ' : 'Error: ') + (e.message || String(e)) }] });
const wrap = (fn) => async (args) => { try { return await fn(args); } catch (e) { return fail(e); } };
const stepsOf = items => Object.fromEntries((items || []).map((it, i) => [i, it.next_step]).filter(([, s]) => s).map(([i, s]) => [i, STEP[s]]));

async function getOrder(ref) {
  const all = await store.loadAll();
  const p = findOrder(all.projects, ref);
  if (!p) throw new Error(`No order "${ref}". Use list_orders to find it (by #number, client or phone).`);
  return { p, c: all.cutlists[p.id], all };
}

const server = new McpServer({ name: 'amar-orders', version: VERSION }, {
  instructions:
    'Amar Furniture order tracker (orders.amarfurniture.in, Nashik). Orders are numbered #1001 and up and have a type ' +
    `(${Object.values(TYPES).join(', ')}), a stage (${STAGES.join(' → ')}), a due date and items with sizes in inches (L × B × W). ` +
    'Woodwork, Timber, Lathe and CNC orders have a cut list for the workshop tablet: each piece is cut, and lathe / CNC pieces are then ' +
    'turned / done on CNC. In a Lathe Work order every piece goes to the lathe unless its item is cut_only (e.g. timber-only items). ' +
    'Use daily_summary or list_orders to look, get_order for one order, create_order to add one (it appears in the app with the next # and a 🤖), ' +
    'update_order and add_note to change one. Show the owner what you will save and wait for a yes before create_order or update_order. ' +
    'Amounts are INR. You cannot delete or archive orders, record payments, or tick pieces as cut.',
});

server.registerTool('daily_summary', {
  title: 'Daily summary',
  description: 'Running orders per section, plus overdue orders, those due today and this week, drawings still pending, and the workshop ' +
    'workload: how many working days the carpenters are busy, which orders will miss their date, and how many carpenters (or ' +
    'outsourced carpenter-days) it takes to meet every date.',
  inputSchema: {},
}, wrap(async () => {
  const [{ projects, cutlists }, settings, cap] = await Promise.all([store.loadAll(), store.loadSettings(), store.loadCapacity()]);
  const today = todayIST();
  return ok(dailySummary(projects, cutlists, today, workload(projects, settings, cap, today)));
}));

server.registerTool('list_orders', {
  title: 'List / search orders',
  description: 'Find orders by #number, client, description or phone, or list a section. Sorted by due date.',
  inputSchema: {
    search: z.string().optional().describe('#1201, a client name, words from the description, or a phone number'),
    section: z.enum(['running', 'woodwork', 'plywood', 'lathe', 'timber', 'cnc', 'ready', 'hold', 'delivered', 'archived']).default('running')
      .describe('running = everything not delivered or archived; plywood includes Modular Kitchen and Other'),
    overdue: z.boolean().optional().describe('Only orders past their due date'),
    due_within_days: z.number().int().min(0).optional().describe('Only orders due within this many days (overdue included)'),
    stage: z.number().int().min(0).max(4).optional().describe(`0–4: ${STAGES.join(', ')}`),
    limit: z.number().int().min(1).max(100).default(25),
  },
}, wrap(async (a) => {
  const { projects, cutlists } = await store.loadAll();
  const xs = searchOrders(projects, a);
  return ok(xs.slice(0, a.limit).map(p => orderRow(p, cutlists[p.id])), `${xs.length} order(s)${xs.length > a.limit ? `, first ${a.limit}` : ''}:`);
}));

server.registerTool('get_order', {
  title: 'Get one order',
  description: 'Everything about one order: client, phone, dates, stage, amounts (total / received / balance), items, specs, notes (newest first) and cut list progress.',
  inputSchema: { order: z.string().describe('#1201, 1201 or the order id') },
}, wrap(async ({ order }) => {
  const { p, c } = await getOrder(order);
  return ok(orderDetail(p, c));
}));

server.registerTool('cut_list', {
  title: 'Cut list of an order',
  description: 'The workshop cut list: each piece with size, qty, next step (cut only / then lathe / then CNC) and whether it is cut, turned or on hold.',
  inputSchema: { order: z.string().describe('#1201, 1201 or the order id') },
}, wrap(async ({ order }) => {
  const { p, c } = await getOrder(order);
  if (!c?.pieces?.length) return ok({ order_no: '#' + p.orderNo, cut_list: 'none yet' }, hasCutList(p.projectType) ? 'No cut list yet (create_cut_list can make one from the items).' : 'This order type has no cut list.');
  return ok(cutListDetail(c, p));
}));

server.registerTool('create_order', {
  title: 'Create and save an order',
  description: 'Save a new order in the order tracker. It gets the next #number, goes to the end of its section and shows a 🤖. ' +
    'For Woodwork, Timber, Lathe and CNC it also makes the workshop cut list from the items (L → L, B → W, W → T) unless cut_list is false, ' +
    'or from your own cutting rows (pieces). ' +
    'Confirm the details with the owner first.',
  inputSchema: {
    client: z.string().min(1).describe('Client / project name'),
    project_type: z.enum(Object.keys(TYPES)).describe(Object.entries(TYPES).map(([k, v]) => `${k} = ${v}`).join(', ')),
    other_label: z.string().optional().describe('What it is, for project_type other'),
    phone: z.string().optional(),
    description: z.string().optional().describe('Short project description shown on the card'),
    order_date: DATE.optional().describe('YYYY-MM-DD, default today (India)'),
    deadline: DATE.describe('Due date, YYYY-MM-DD'),
    amount: z.number().nonnegative().optional().describe('Total amount ₹'),
    advance: z.number().nonnegative().optional().describe('Advance received ₹'),
    lathe_value: z.number().nonnegative().optional().describe('Part of the total that is lathe work ₹ (for the machines report; not added to the total). On a Lathe Work order, leave out to mean the whole amount.'),
    cnc_value: z.number().nonnegative().optional().describe('Part of the total that is CNC work ₹'),
    job_size: z.enum(['s', 'm', 'b']).default('m').describe('s = small, m = medium, b = big'),
    on_hold: z.boolean().default(false),
    notes: z.string().optional().describe('Notes / specs (material, design details), shown on the order'),
    internal_notes: z.string().optional().describe('Admin-only notes (rates, supplier, reminders)'),
    items: z.array(itemSchema).default([]),
    cut_list: z.boolean().default(true).describe('Make the cut list from the items (only for Woodwork, Timber, Lathe, CNC)'),
    pieces: z.array(pieceSchema).optional().describe(PIECES_HELP),
    products: z.array(productSchema).optional(),
    create_drive_folder: z.boolean().default(false).describe('Also ask for the order\'s Google Drive folder, as the app\'s Create Drive Folder switch'),
    allow_duplicate: z.boolean().default(false).describe('Set true only if the owner confirms a second order for the same client and description today'),
  },
}, wrap(async (a) => {
  const me = await store.whoAmI();
  const { projects } = await store.loadAll();
  // Same client and description saved today and still running: probably a repeat (e.g. a retried message)
  const same = projects.find(p => !isArchived(p) && (p.status ?? 0) < 4 && (p.client || '').trim().toLowerCase() === a.client.trim().toLowerCase()
    && (p.item || '').trim().toLowerCase() === (a.description || '').trim().toLowerCase() && p.orderDate === (a.order_date || todayIST()));
  if (same && !a.allow_duplicate) throw new Error(`#${same.orderNo} for ${same.client} ("${same.item || 'no description'}") was already saved today. Nothing was saved. If a second order is really wanted, call again with allow_duplicate: true.`);
  const order = buildOrder(a, { bot: me.name });
  if (a.pieces?.length && !hasCutList(a.project_type)) throw new Error(`${TYPES[a.project_type]} orders have no cut list; leave out pieces. Nothing was saved.`);
  const custom = a.pieces?.length ? buildCustomPieces(order, a.pieces, a.products) : null;   // checked before anything is saved
  const res = await store.createOrder(order, { projects, cutList: (a.cut_list || !!custom) && hasCutList(a.project_type), steps: stepsOf(a.items), custom, driveFolder: a.create_drive_folder });
  const { p, c } = await getOrder(res.id);
  return ok({ ...orderDetail(p, c), ...(res.driveFolder ? { drive_folder_result: res.driveFolder } : {}) },
    `Saved #${res.orderNo}${res.pieces ? ` with a cut list of ${res.pieces} piece(s)` : ''}.`);
}));

server.registerTool('update_order', {
  title: 'Update an order',
  description: 'Change an order: stage, carpenter, dates, description, client details, job size, hold, specs, internal notes, amounts, or add items. ' +
    'Only the fields you send change. A note records what was changed. Confirm with the owner first. ' +
    'Items are only added, never removed; an existing cut list is not changed (the office copies new items into it in the app).',
  inputSchema: {
    order: z.string().describe('#1201, 1201 or the order id'),
    stage: z.number().int().min(0).max(4).optional().describe(`0–4: ${STAGES.join(', ')}`),
    carpenter: z.string().optional().describe('Carpenter working on it (usually with stage 1, In Progress); "" clears it'),
    client: z.string().min(1).optional(), phone: z.string().optional(), description: z.string().optional(),
    order_date: DATE.optional(), deadline: DATE.optional(),
    job_size: z.enum(['s', 'm', 'b']).optional(), on_hold: z.boolean().optional(),
    notes: z.string().optional().describe('Replaces Notes / specs'), internal_notes: z.string().optional().describe('Replaces the admin-only notes'),
    amount: z.number().nonnegative().optional().describe('Total amount ₹'),
    lathe_value: z.number().nonnegative().optional(), cnc_value: z.number().nonnegative().optional(),
    add_items: z.array(itemSchema.omit({ next_step: true })).optional().describe('Items to add at the end'),
  },
}, wrap(async (a) => {
  const me = await store.whoAmI();
  const { p } = await getOrder(a.order);
  if (isArchived(p)) throw new Error(`#${p.orderNo} is archived; restore it in the app first.`);
  const patch = {}, said = [];
  const set = (k, v, label) => { if (v !== undefined && v !== p[k]) { patch[k] = v; said.push(label); } };
  if (a.stage !== undefined && a.stage !== (p.status ?? 0)) {
    patch.status = a.stage; said.push(`stage → ${STAGES[a.stage]}`);
    if (a.stage === 4 && (p.status ?? 0) !== 4) patch.deliveredAt = todayIST();
    else if (a.stage !== 4 && (p.status ?? 0) === 4) patch.deliveredAt = '';
  }
  set('carpenter', a.carpenter, `carpenter → ${a.carpenter || 'none'}`);
  set('client', a.client?.trim(), 'client'); set('phone', a.phone?.trim(), 'phone'); set('item', a.description?.trim(), 'description');
  set('orderDate', a.order_date, 'order date'); set('deadline', a.deadline, `due → ${a.deadline}`);
  set('size', a.job_size, 'job size'); set('onHold', a.on_hold, a.on_hold ? 'put on hold' : 'off hold');
  set('notes', a.notes?.trim(), 'specs'); set('internalNotes', a.internal_notes?.trim(), 'internal notes');
  set('amount', a.amount, 'amount'); set('latheValue', a.lathe_value, 'lathe ₹'); set('cncValue', a.cnc_value, 'CNC ₹');
  const add = cleanItems(a.add_items || []);
  if (add.length) { patch.items = [...(p.items || []), ...add]; said.push(`added ${add.map(x => x.name).join(', ')}`); }
  if (!said.length) return ok(orderDetail(p), 'Nothing to change.');
  await store.updateOrder(p.id, patch);
  await store.addNote(p.id, { text: `Updated by ${me.name} 🤖: ${said.join(', ')}`, time: new Date().toISOString() });
  const { p: q, c } = await getOrder(p.id);
  return ok(orderDetail(q, c), `Updated #${p.orderNo}: ${said.join(', ')}.`);
}));

server.registerTool('add_note', {
  title: 'Add a note to an order',
  description: 'Add a note to the order\'s notes (shown newest first on the card), marked with the bot\'s name.',
  inputSchema: { order: z.string().describe('#1201, 1201 or the order id'), text: z.string().min(1) },
}, wrap(async ({ order, text }) => {
  const me = await store.whoAmI();
  const { p } = await getOrder(order);
  await store.addNote(p.id, { text: `${text.trim()} — ${me.name} 🤖`, time: new Date().toISOString() });
  return ok({ order_no: '#' + p.orderNo, note: text.trim() }, 'Note added.');
}));

server.registerTool('create_cut_list', {
  title: 'Make a cut list',
  description: 'For a Woodwork, Timber, Lathe or CNC order that has no cut list yet: make it from the order\'s items (L → L, B → W, W → T, same qty and note), ' +
    'or from your own cutting rows (pieces). An existing cut list is never changed: the office changes it in the app.',
  inputSchema: {
    order: z.string().describe('#1201, 1201 or the order id'),
    cut_only_items: z.array(z.number().int().min(1)).optional().describe('Item numbers (1 = first) that are only cut, e.g. timber-only items in a lathe order'),
    lathe_items: z.array(z.number().int().min(1)).optional().describe('Item numbers that go to the lathe after cutting'),
    cnc_items: z.array(z.number().int().min(1)).optional().describe('Item numbers that go to CNC after cutting'),
    pieces: z.array(pieceSchema).optional().describe(PIECES_HELP + ' With pieces, the *_items lists are ignored (give next_step per row).'),
    products: z.array(productSchema).optional(),
  },
}, wrap(async (a) => {
  await store.whoAmI();
  const { p, c } = await getOrder(a.order);
  if (!hasCutList(p.projectType)) throw new Error(`#${p.orderNo} is ${TYPES[p.projectType]}; only Woodwork, Timber, Lathe and CNC orders have cut lists.`);
  if (c?.pieces?.length) throw new Error(`#${p.orderNo} already has a cut list (use cut_list to see it; change it in the app).`);
  const custom = a.pieces?.length ? buildCustomPieces(p, a.pieces, a.products) : null;
  if (!custom && !p.items?.length) throw new Error(`#${p.orderNo} has no items to copy; send pieces instead.`);
  const steps = {};
  for (const [k, list] of [['', a.cut_only_items], ['lathe', a.lathe_items], ['cnc', a.cnc_items]]) (list || []).forEach(n => { steps[n - 1] = k; });
  const n = await store.createCutList(p, steps, custom);
  const { p: q, c: c2 } = await getOrder(p.id);
  return ok(cutListDetail(c2, q), `Cut list made for #${p.orderNo}: ${n} piece(s).`);
}));

// `node server.js --check`: sign in, check the bot login is active and read the orders, then exit (used by setup.sh)
if (process.argv.includes('--check')) {
  try {
    const me = await store.whoAmI();
    const { projects } = await store.loadAll();
    console.log(`OK: signed in as ${me.email} (bot "${me.name}"); ${projects.filter(p => !isArchived(p) && (p.status ?? 0) < 4).length} running orders.`);
    process.exit(0);
  } catch (e) {
    console.log('FAILED: ' + (e.message || e));
    process.exit(1);
  }
}

const transport = new StdioServerTransport();
await server.connect(transport);
console.error(`Amar orders MCP ${VERSION} ready (stdio)`);
