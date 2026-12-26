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
import {
  EditError, ConflictError, PRESETS, applyItemOps, applyCutOps, buildRows, fullOrder, fullCut, withItemIds, linkedPieces, processed, revision, cutCounts, NOTE_PLACES,
} from './lib/edit.js';

const VERSION = '2.0.0';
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
// v2.0.0: the same row with explicit sizes or finished size + allowance, route, hold, and links by item id
const ROUTE = z.enum(['default', 'cut_only', 'lathe', 'cnc']).describe('Next step after cutting. "default" (or leave out) follows the order type; cut_only / lathe / cnc is stored as an explicit choice');
const SIDES = z.object({ l: size, w: size, t: size });
const ITEMREF = z.union([z.string(), z.number().int().min(1)]).describe('Order item: its id (from get_order detail full) or, for older rows without one, its 1-based number together with expect');
const rowFields = {
  name: z.string().min(1).describe('Piece name as the carpenters say it'),
  l: size.describe('Stock (cutting) length in inches'), w: size.describe('Stock width in inches'), t: size.describe('Stock thickness in inches'),
  finished: SIDES.optional().describe('Finished size (inches). With preset or allowance the stock size is worked out from it. Leave out with from_item to use the item\'s size (B → W, W → T)'),
  allowance: SIDES.optional().describe('Inches to add on each side, e.g. { l: 1 }. Not together with l / w / t'),
  preset: z.enum(Object.keys(PRESETS)).optional().describe(Object.entries(PRESETS).map(([k, v]) => `${k}: ${v.label}`).join('; ') + '. Always from the finished size, so saving again never adds it twice'),
  qty: z.number().positive().optional().describe('How many to cut'),
  qty_mode: z.enum(['total', 'per_product']).optional().describe('For parts of a product with qty > 1: total = pieces to cut in all; per_product = multiplied by the product qty. Required then'),
  wood: z.string().optional().describe('Wood, e.g. "Teak". "" keeps it blank on purpose'),
  note: z.string().optional().describe('Note for the workshop under this piece'),
  hold: z.boolean().optional().describe('Hold: the workshop must not cut it yet'),
  route: ROUTE.optional(), next_step: z.enum(['cut_only', 'lathe', 'cnc']).optional().describe('Older name for route'),
  cut_size_ok: z.array(z.enum(['l', 'w', 't'])).optional().describe('Double-underlined sides (cut size OK, about ¼″ less is fine). [] = none. Leave out to keep / use the preset\'s'),
  from_item: ITEMREF.optional(),
};
const rowSchema = z.object({ ...rowFields, product: z.string().optional().describe('For a product made of parts: the product name; rows with the same product are listed under it') });
const rowPatch = z.object({ ...Object.fromEntries(Object.entries(rowFields).map(([k, v]) => [k, v.optional()])) }).describe('Only the fields you send change');
const EXPECT = z.object({ name: z.string(), l: size, b: size, w: size, qty: z.union([z.string(), z.number()]) }).partial().describe('What the item should be now (needed when it is picked by number)');
const itemFields = z.object({ name: z.string().min(1), l: size, b: size, w: size, qty: z.number().positive().optional(), unit: z.enum(['Nos', 'Sets', 'Pairs', 'Sqft', 'Rft', 'Kg', 'Ltr', 'Sft', 'Pcs', 'Set', 'Pair', 'LS']).optional(), note: z.string().optional() });
const itemOp = z.discriminatedUnion('op', [
  z.object({ op: z.literal('add'), item: itemFields, after: z.union([ITEMREF, z.literal('start'), z.literal('end')]).optional(), expect: EXPECT.optional() }),
  z.object({ op: z.literal('patch'), ref: ITEMREF, expect: EXPECT.optional(), set: itemFields.partial().describe('Only the fields you send change; note "" clears the note') }),
  z.object({ op: z.literal('move'), ref: ITEMREF, expect: EXPECT.optional(), to: z.number().int().min(1).describe('New 1-based position') }),
  z.object({ op: z.literal('remove'), ref: ITEMREF, expect: EXPECT.optional(), confirm: z.boolean().describe('true once the owner approved removing it'), keep_linked_pieces: z.boolean().optional() }),
]);
const cutOp = z.discriminatedUnion('op', [
  z.object({ op: z.literal('add'), rows: z.array(rowSchema.omit({ product: true })).min(1), group: z.string().optional().describe('Add as parts of this product id'), after: z.string().optional().describe('Row id to add after ("start" for the top); default the end') }),
  z.object({ op: z.literal('patch'), id: z.string(), set: rowPatch }),
  z.object({ op: z.literal('move'), id: z.string(), to: z.number().int().min(1).describe('1-based position in the list (or among the product\'s parts for a part)') }),
  z.object({ op: z.literal('remove'), id: z.string().describe('Row or product id; processed rows can\'t be removed') }),
  z.object({ op: z.literal('make_product'), id: z.string().describe('An unprocessed one-piece row; it becomes the product heading (One piece → Made of parts)'), name: z.string().optional(), l: size, w: size, t: size, qty: z.number().positive().optional(), parts: z.array(rowSchema.omit({ product: true })).optional() }),
  z.object({ op: z.literal('patch_product'), id: z.string(), set: z.object({ name: z.string(), l: size, w: size, t: size, qty: z.number().positive() }).partial() }),
  z.object({ op: z.literal('make_one_piece'), id: z.string().describe('Product id'), drop_parts: z.boolean().optional() }),
]);
const SAFETY = {
  expected_revision: z.string().optional().describe('The revision from your last read; the change is refused if the record changed since'),
  dry_run: z.boolean().optional().describe('Only show what would change'),
  idempotency_key: z.string().optional().describe('A unique key for this request (6–120 chars). A retry with the same key returns the first result and writes nothing again'),
};
const productSchema = z.object({ name: z.string().min(1), l: size, w: size, t: size, qty: z.number().positive().default(1) })
  .describe('Overall size of a product made of parts (optional, for the heading)');
const PIECES_HELP = 'pieces: your own cutting rows instead of a copy of the items. Use it when the cutting sizes differ from the order sizes ' +
  '(add the cutting allowances yourself), when one item is cut from several parts, or when some items are not cut by us ' +
  '(customer-supplied or job-work items: leave them out). Show the owner the rows and wait for a yes first.';

const ok = (obj, lead) => ({ content: [{ type: 'text', text: (lead ? lead + '\n' : '') + JSON.stringify(obj, null, 2) }] });
const fail = (e) => ({ isError: true, content: [{ type: 'text', text: (e instanceof store.AccessError ? 'Access problem: ' : 'Error: ') + (e.message || String(e)) }] });
const wrap = (fn) => async (args) => { try { return await fn(args); } catch (e) { return fail(e); } };
const stepsOf = items => Object.fromEntries((items || []).map((it, i) => [i, it.next_step]).filter(([, s]) => s).map(([i, s]) => [i, STEP[s]]));

const logOf = p => [...(p.activityLog || [])].sort((a, b) => String(b.time || '').localeCompare(String(a.time || '')));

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
    'To change what exists (v2.0.0): read get_order with detail "full" (ids and revisions), then preview_order_change, show the owner, and apply_order_change ' +
    '(or update_order_items / update_cut_list) with the revisions and an idempotency_key. Use append_note for notes. Sizes are inches; ' +
    'cut lists hold stock sizes: use finished + preset / allowance instead of adding allowances yourself. ' +
    'Amounts are INR. You cannot delete or archive orders, record payments, or tick or untick pieces.',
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
  description: 'Everything about one order: client, phone, dates, stage, amounts (total / received / balance), items, specs, notes (newest first) and cut list progress. ' +
    'detail "full" adds ids, raw and display sizes, revisions, the whole cut list (every row with wood, note, hold, cut-size marks, products, explicit and effective route, ' +
    'progress with who / when, finished size and allowance), where each kind of note lives and what the bot may change. ' +
    'order also takes a Drive folder link, folder id or folder name.',
  inputSchema: { order: z.string().describe('#1201, 1201, the order id, or its Drive folder link / id / name'), detail: z.enum(['summary', 'full']).optional() },
}, wrap(async ({ order, detail }) => {
  const { p, c } = await getOrder(order);
  if (detail === 'full') return ok(fullOrder(p, c, logOf(p)));
  return ok(orderDetail(p, c));
}));

server.registerTool('cut_list', {
  title: 'Cut list of an order',
  description: 'The workshop cut list: each piece with size, qty, next step (cut only / then lathe / then CNC) and whether it is cut, turned or on hold. ' +
    'detail "full" gives every field with ids and the revision to send to update_cut_list.',
  inputSchema: { order: z.string().describe('#1201, 1201 or the order id'), detail: z.enum(['summary', 'full']).optional() },
}, wrap(async ({ order, detail }) => {
  const { p, c } = await getOrder(order);
  if (!c?.pieces?.length && !c?.groups?.length) return ok({ order_no: '#' + p.orderNo, cut_list: 'none yet' }, hasCutList(p.projectType) ? 'No cut list yet (create_cut_list can make one from the items).' : 'This order type has no cut list.');
  if (detail === 'full') return ok({ order_no: '#' + p.orderNo, order_revision: revision(p), ...fullCut(c, p) });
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
    pieces: z.array(rowSchema).optional().describe(PIECES_HELP + ' Rows may give finished + preset / allowance instead of stock sizes. With pieces, nothing is copied from the items.'),
    products: z.array(productSchema).optional(),
    workshop_note: z.string().optional().describe('Note for the whole cut list (grain, joints, order of work)'),
    idempotency_key: SAFETY.idempotency_key,
    create_drive_folder: z.boolean().default(false).describe('Also ask for the order\'s Google Drive folder, as the app\'s Create Drive Folder switch'),
    allow_duplicate: z.boolean().default(false).describe('Set true only if the owner confirms a second order for the same client and description today'),
  },
}, wrap(async (a) => {
  const me = await store.whoAmI();
  const { projects } = await store.loadAll();
  const replay = a.idempotency_key ? await store.readOp(a.idempotency_key) : null;
  if (replay) { const { p, c } = await getOrder(replay.order); return ok(orderDetail(p, c), `Already saved as #${p.orderNo} (same idempotency_key); nothing was written again.`); }
  // Same client and description saved today and still running: probably a repeat (e.g. a retried message)
  const same = projects.find(p => !isArchived(p) && (p.status ?? 0) < 4 && (p.client || '').trim().toLowerCase() === a.client.trim().toLowerCase()
    && (p.item || '').trim().toLowerCase() === (a.description || '').trim().toLowerCase() && p.orderDate === (a.order_date || todayIST()));
  if (same && !a.allow_duplicate) throw new Error(`#${same.orderNo} for ${same.client} ("${same.item || 'no description'}") was already saved today. Nothing was saved. If a second order is really wanted, call again with allow_duplicate: true.`);
  const order = buildOrder(a, { bot: me.name });
  if (a.pieces?.length && !hasCutList(a.project_type)) throw new Error(`${TYPES[a.project_type]} orders have no cut list; leave out pieces. Nothing was saved.`);
  const custom = a.pieces?.length ? buildRows(order, order.items, a.pieces, a.products) : null;   // checked before anything is saved
  const res = await store.createOrder(order, { projects, cutList: (a.cut_list || !!custom) && hasCutList(a.project_type), steps: stepsOf(a.items), custom,
    driveFolder: a.create_drive_folder, key: a.idempotency_key || null, workshopNote: (a.workshop_note || '').trim() });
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
    notes: z.string().optional().describe('REPLACES the whole Notes / specs; needs notes_mode "replace". To add a line use append_note'),
    internal_notes: z.string().optional().describe('REPLACES the whole admin-only notes; needs notes_mode "replace". To add a line use append_note'),
    notes_mode: z.literal('replace').optional().describe('Required with notes / internal_notes, to confirm the whole text is replaced'),
    amount: z.number().nonnegative().optional().describe('Total amount ₹'),
    lathe_value: z.number().nonnegative().optional(), cnc_value: z.number().nonnegative().optional(),
    add_items: z.array(itemSchema.omit({ next_step: true })).optional().describe('Items to add at the end'),
  },
}, wrap(async (a) => {
  const me = await store.whoAmI();
  const { p } = await getOrder(a.order);
  if (isArchived(p)) throw new Error(`#${p.orderNo} is ${p.cancelled ? 'cancelled' : 'archived'}; restore it in the app first.`);
  if ((a.notes !== undefined || a.internal_notes !== undefined) && a.notes_mode !== 'replace')
    throw new Error('notes / internal_notes replace the whole text. Use append_note to add to them, or send notes_mode "replace" if the owner wants the whole text replaced. Nothing was saved.');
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
    pieces: z.array(rowSchema).optional().describe(PIECES_HELP + ' With pieces, nothing is copied from the items and the *_items lists are ignored (give route per row).'),
    products: z.array(productSchema).optional(),
    workshop_note: z.string().optional().describe('Note for the whole cut list'),
    idempotency_key: SAFETY.idempotency_key,
  },
}, wrap(async (a) => {
  await store.whoAmI();
  const { p, c } = await getOrder(a.order);
  if (!hasCutList(p.projectType)) throw new Error(`#${p.orderNo} is ${TYPES[p.projectType]}; only Woodwork, Timber, Lathe and CNC orders have cut lists.`);
  if (c?.pieces?.length) throw new Error(`#${p.orderNo} already has a cut list (use cut_list to see it; change it in the app).`);
  const items = withItemIds(p.items), idsAdded = items.some((it, k) => it.id !== p.items?.[k]?.id);
  const custom = a.pieces?.length ? buildRows(p, items, a.pieces, a.products) : null;
  if (!custom && !p.items?.length) throw new Error(`#${p.orderNo} has no items to copy; send pieces instead.`);
  const steps = {};
  for (const [k, list] of [['', a.cut_only_items], ['lathe', a.lathe_items], ['cnc', a.cnc_items]]) (list || []).forEach(n => { steps[n - 1] = k; });
  const res = await store.createCutList({ ...p, items }, steps, custom, { key: a.idempotency_key || null, workshopNote: (a.workshop_note || '').trim(), items: idsAdded ? items : null });
  const { p: q, c: c2 } = await getOrder(p.id);
  return ok(cutListDetail(c2, q), res.replayed ? 'Already made (same idempotency_key); nothing was written again.' : `Cut list made for #${p.orderNo}: ${res.pieces} piece(s).`);
}));

// ── v2.0.0: editing in place (P0 of the development brief) ──
const ORDER_SET = z.object({
  stage: z.number().int().min(0).max(4).optional(), carpenter: z.string().optional(), client: z.string().min(1).optional(), phone: z.string().optional(),
  description: z.string().optional(), order_date: DATE.optional(), deadline: DATE.optional(), job_size: z.enum(['s', 'm', 'b']).optional(), on_hold: z.boolean().optional(),
  amount: z.number().nonnegative().optional().describe('A confirmed new total (price correction). Receipts stay; the balance is recomputed. Never inferred from a workshop edit'),
  lathe_value: z.number().nonnegative().optional(), cnc_value: z.number().nonnegative().optional().describe('Machine allocations are parts of the total, not additions'),
}).describe('Order fields to change (only those sent). Advance / payments, archive and workDays are never touched');
const ORDER_FIELDS = { stage: 'status', carpenter: 'carpenter', client: 'client', phone: 'phone', description: 'item', order_date: 'orderDate', deadline: 'deadline',
  job_size: 'size', on_hold: 'onHold', amount: 'amount', lathe_value: 'latheValue', cnc_value: 'cncValue' };
const NOTE_MODE = z.object({ mode: z.enum(['append', 'replace']), text: z.string() });

/** One change to an order and / or its cut list, planned on the stored documents inside the transaction. */
function planChange(me, a) {
  return (p, c) => {
    const order = {}, changes = [], history = [];
    for (const [k, f] of Object.entries(ORDER_FIELDS)) {
      const v = a.order_set?.[k]; if (v === undefined) continue;
      const val = typeof v === 'string' ? v.trim() : v, before = f === 'status' ? (p.status ?? 0) : p[f];
      if (val === before) continue;
      order[f] = val; changes.push({ target: 'order', field: k, before: before ?? null, after: val }); history.push({ path: f, before: before ?? null, after: val });
      if (f === 'status') { if (val === 4 && (p.status ?? 0) !== 4) order.deliveredAt = todayIST(); else if (val !== 4 && (p.status ?? 0) === 4) order.deliveredAt = ''; }
    }
    let items = p.items || [], renames = [];
    if (a.item_ops?.length) {
      const r = applyItemOps(p, c, a.item_ops);
      items = r.items; renames = r.pieceRenames; order.items = items;
      changes.push(...r.diff.map(d => ({ target: 'item', ...d }))); history.push({ path: 'items', before: p.items || [], after: items });
    } else if (a.cut_ops?.some(o => JSON.stringify(o).includes('from_item')) && items.some(it => !it.id)) {
      items = withItemIds(items); order.items = items; history.push({ path: 'items (permanent ids added)', before: p.items, after: items });
    }
    let cut = null;
    if (a.cut_ops?.length || renames.length || a.workshop_note) {
      if (!c) throw new EditError(`#${p.orderNo} has no cut list yet; use create_cut_list`);
      let pieces = c.pieces || [], groups = c.groups || [];
      if (a.cut_ops?.length) {
        const r = applyCutOps({ ...p, items }, c, items, a.cut_ops);
        pieces = r.pieces; groups = r.groups; changes.push(...r.diff.map(d => ({ target: 'cut', ...d })));
      }
      for (const { item, name } of renames) {   // a renamed item keeps its cut pieces linked
        const ids = new Set(linkedPieces({ pieces, groups }, p.items || [], item).map(x => x.id));
        pieces = pieces.map(pc => ids.has(pc.id) ? { ...pc, from: name, ...(item.id ? { item: item.id } : {}) } : pc);
        if (ids.size) changes.push({ target: 'cut', op: 'relink', item: item.id, pieces: [...ids], from: name });
      }
      let notes = c.notes || '';
      if (a.workshop_note) {
        const t = a.workshop_note.text.trim();
        notes = a.workshop_note.mode === 'replace' ? t : notes && notes.includes(t) ? notes : (notes ? notes + '\n' : '') + t;
        if (notes !== (c.notes || '')) changes.push({ target: 'cut', op: 'workshop_note', before: c.notes || '', after: notes });
      }
      cut = { pieces, groups, notes };
      history.push(...['pieces', 'groups', 'notes'].filter(k => JSON.stringify(c[k] ?? null) !== JSON.stringify(cut[k])).map(k => ({ path: 'cutlist.' + k, before: c[k] ?? null, after: cut[k] })));
    }
    const said = changes.map(x => x.target === 'order' ? x.field : x.target + ' ' + x.op);
    if (changes.length && (a.order_set || a.item_ops?.length || a.card_note)) {
      order.activityLog = [...(p.activityLog || []), { text: `Updated by ${me.name} 🤖: ${a.card_note || [...new Set(said)].join(', ')}`, time: new Date().toISOString() }];
    }
    const amount = order.amount ?? p.amount, adv = +p.advance || 0;
    const counts = c ? { before: cutCounts(c, p), after: cut ? cutCounts({ ...c, ...cut }, p) : cutCounts(c, p) } : null;
    return { order: Object.keys(order).length ? order : null, cut, changes, history,
      summary: { money: { amount: +amount || 0, received: adv, balance: Math.max(0, (+amount || 0) - adv) }, cut_counts: counts } };
  };
}
async function runChange(a, tool, { dry } = {}) {
  const me = await store.whoAmI();
  const { p } = await getOrder(a.order);
  const res = await store.mutate(p.id, { tool, key: dry ? null : a.idempotency_key, dryRun: dry || !!a.dry_run,
    expect: { order: a.expected_order_revision, cut: a.expected_cut_revision } }, planChange(me, a));
  if (res.replayed) return ok(res, 'Already done (same idempotency_key); nothing was written again.');
  if (res.dry_run || res.nothing_to_do) return ok(res, res.nothing_to_do ? 'Nothing to change.' : 'Preview only; nothing was saved. Send the same request to apply_order_change with the revisions shown.');
  const { p: q, c } = await getOrder(p.id);   // a fresh read, so what is returned is what is stored
  return ok({ ...res, now: fullOrder(q, c, logOf(q)) }, `Saved #${p.orderNo}: ${res.changes.length} change(s).`);
}
const CHANGE_INPUT = {
  order: z.string().describe('#1201, 1201 or the order id'),
  order_set: ORDER_SET.optional(),
  item_ops: z.array(itemOp).optional().describe('Order item changes, in order: add / patch / move / remove (by item id)'),
  cut_ops: z.array(cutOp).optional().describe('Cut list changes, in order. Processed pieces stay locked (note only; more Nos become an Extra line)'),
  workshop_note: NOTE_MODE.optional().describe('The whole cut list\'s workshop note'),
  card_note: z.string().optional().describe('Text for the card note that records the change (default: a list of what changed)'),
  expected_order_revision: z.string().optional().describe('From your last read; refused if the order changed since'),
  expected_cut_revision: z.string().optional().describe('From your last read; refused if the cut list changed since (e.g. new workshop ticks)'),
  idempotency_key: SAFETY.idempotency_key,
};

server.registerTool('preview_order_change', {
  title: 'Preview a change to an order and / or its cut list',
  description: 'Shows exactly what apply_order_change would change (before / after, linked cut rows, money and cut counts, new revisions) without saving anything. Use it, show the owner, then apply.',
  inputSchema: (({ idempotency_key, ...x }) => x)(CHANGE_INPUT),
}, wrap(a => runChange(a, 'preview_order_change', { dry: true })));

server.registerTool('apply_order_change', {
  title: 'Change an order and / or its cut list together',
  description: 'One atomic change: order fields (stage, dates, a confirmed price correction, machine allocations…), order items and cut list rows, all or nothing. ' +
    'Only what you send changes. Refused when a revision is stale. Writes a history record, and a card note for order changes. Returns a fresh read. Confirm with the owner first.',
  inputSchema: { ...CHANGE_INPUT, dry_run: SAFETY.dry_run },
}, wrap(a => runChange(a, 'apply_order_change')));

server.registerTool('update_order_items', {
  title: 'Edit an order\'s items',
  description: 'Add, patch (name, L, B, W, qty, unit, note), move or remove order items by their id; every other field and item stays as it is. ' +
    'Delivered items only take note changes; items with processed cut pieces can\'t be removed. A renamed item keeps its cut pieces linked. Older items without an id are picked by number with expect, and get ids.',
  inputSchema: { order: CHANGE_INPUT.order, ops: z.array(itemOp).min(1), card_note: CHANGE_INPUT.card_note,
    expected_revision: SAFETY.expected_revision, dry_run: SAFETY.dry_run, idempotency_key: SAFETY.idempotency_key },
}, wrap(a => runChange({ order: a.order, item_ops: a.ops, card_note: a.card_note, expected_order_revision: a.expected_revision, dry_run: a.dry_run, idempotency_key: a.idempotency_key }, 'update_order_items')));

server.registerTool('update_cut_list', {
  title: 'Edit an existing cut list in place',
  description: 'Add rows (one or many, or as parts of a product), patch any field of an unprocessed row (sizes, finished + allowance / preset, qty, wood, route, hold, cut-size marks, note), ' +
    'move, remove, turn a row into a product made of parts or back. Order items, amounts and dates are not touched. Processed pieces stay locked: only their note changes, ' +
    'more Nos become an "Extra" line, nothing is ever unticked. Ticks that arrive meanwhile are kept.',
  inputSchema: { order: CHANGE_INPUT.order, ops: z.array(cutOp).optional(), workshop_note: CHANGE_INPUT.workshop_note,
    expected_revision: SAFETY.expected_revision, dry_run: SAFETY.dry_run, idempotency_key: SAFETY.idempotency_key },
}, wrap(a => runChange({ order: a.order, cut_ops: a.ops, workshop_note: a.workshop_note, expected_cut_revision: a.expected_revision, dry_run: a.dry_run, idempotency_key: a.idempotency_key }, 'update_cut_list')));

server.registerTool('append_note', {
  title: 'Append a note',
  description: 'Adds text to one note, never replacing it: card (the order\'s notes list), specs (Notes / Specs), internal (admin-only), item (an item\'s note), workshop (the cut list\'s note), piece (a cut piece\'s note). ' +
    'With destination item and also_linked_pieces the same text goes to the item\'s cut pieces too. designer_internal does not exist in the app and is refused. ' +
    'Text is kept exactly (Hindi, quotes, fractions). A dedupe_key, or the same text already there, means it is not added twice. Returns the note as stored.',
  inputSchema: {
    order: CHANGE_INPUT.order, destination: z.enum(['card', 'specs', 'internal', 'item', 'workshop', 'piece', 'designer_internal']), text: z.string().min(1),
    item_id: z.string().optional(), piece_id: z.string().optional(), also_linked_pieces: z.boolean().optional(),
    dedupe_key: SAFETY.idempotency_key,
  },
}, wrap(async (a) => {
  if (a.destination === 'designer_internal') throw new EditError('There is no designer-visible internal note in the app (internal notes are admins only; the designer sees card notes and Notes / Specs). Nothing was written. Proposal: an app change adding a "For the designer" note.');
  const me = await store.whoAmI();
  const { p } = await getOrder(a.order);
  const text = a.text, add = (old, sep) => !old ? text : old.includes(text) ? old : old + sep + text;
  const res = await store.mutate(p.id, { tool: 'append_note', key: a.dedupe_key }, (p, c) => {
    const changes = [], history = [];
    let order = null, cut = null;
    if (a.destination === 'card') {
      if ((p.activityLog || []).some(x => x.text === text || x.text === `${text} — ${me.name} 🤖`)) return { changes, summary: { already: true } };
      order = { activityLog: [...(p.activityLog || []), { text: `${text} — ${me.name} 🤖`, time: new Date().toISOString() }] };
    } else if (a.destination === 'specs' || a.destination === 'internal') {
      const f = a.destination === 'specs' ? 'notes' : 'internalNotes', v = add(p[f] || '', '\n');
      if (v !== (p[f] || '')) order = { [f]: v };
      history.push({ path: f, before: p[f] || '', after: v });
    } else if (a.destination === 'item') {
      const items = withItemIds(p.items), i = items.findIndex(it => it.id === a.item_id);
      if (i < 0) throw new EditError(`No item ${a.item_id}; read get_order detail full for item ids`);
      const v = add(items[i].note || '', ' · ');
      if (v !== (items[i].note || '')) { items[i] = { ...items[i], note: v }; order = { items }; history.push({ path: `items.${a.item_id}.note`, before: p.items[i]?.note || '', after: v }); }
      if (a.also_linked_pieces) {
        if (!c) throw new EditError('This order has no cut list');
        const ids = new Set(linkedPieces(c, p.items || [], items[i]).map(x => x.id));
        if (!ids.size) throw new EditError(`"${items[i].name}" has no linked cut pieces; nothing was written`);
        cut = { pieces: c.pieces.map(pc => ids.has(pc.id) ? { ...pc, note: add(pc.note || '', ' · ') } : pc) };
        history.push({ path: 'cutlist.pieces (notes)', before: c.pieces.filter(x => ids.has(x.id)).map(x => x.note || ''), after: cut.pieces.filter(x => ids.has(x.id)).map(x => x.note) });
      }
    } else if (a.destination === 'workshop' || a.destination === 'piece') {
      if (!c) throw new EditError('This order has no cut list');
      if (a.destination === 'workshop') { const v = add(c.notes || '', '\n'); if (v !== (c.notes || '')) cut = { notes: v }; history.push({ path: 'cutlist.notes', before: c.notes || '', after: v }); }
      else {
        const pc = (c.pieces || []).find(x => x.id === a.piece_id); if (!pc) throw new EditError(`No piece ${a.piece_id}`);
        const v = add(pc.note || '', ' · ');
        if (v !== (pc.note || '')) cut = { pieces: c.pieces.map(x => x.id === pc.id ? { ...x, note: v } : x) };
        history.push({ path: `cutlist.pieces.${pc.id}.note`, before: pc.note || '', after: v });
      }
    }
    if (order || cut) changes.push({ target: a.destination, op: 'append', text });
    return { order, cut, changes, history, summary: {} };
  });
  const { p: q, c } = await getOrder(p.id);
  const f = fullOrder(q, c, logOf(q)), it = f.items.find(x => x.id === a.item_id), pcs = (f.cut_list?.rows || []).flatMap(r => r.parts || [r]);
  const readBack = { card: f.notes.card.slice(0, 3), specs: f.notes.specs, internal: f.notes.internal, item: it?.note, workshop: f.cut_list?.workshop_note,
    piece: pcs.find(x => x.id === a.piece_id)?.note }[a.destination];
  return ok({ destination: a.destination, where: NOTE_PLACES[a.destination], stored: readBack,
    ...(a.also_linked_pieces && it ? { linked_pieces: pcs.filter(x => it.cut_pieces.includes(x.id)).map(x => ({ id: x.id, note: x.note })) } : {}),
    revisions: res.revisions }, res.replayed ? 'Already added (same dedupe_key).' : res.nothing_to_do ? 'Already there; nothing added.' : 'Note added.');
}));

server.registerTool('get_order_history', {
  title: 'Change history of an order',
  description: 'Recorded changes to an order and its cut list (newest first): when, who, which tool or screen, each field before → after, and revisions. ' +
    'Recording started with app v5.1.0 / MCP v2.0.0; earlier changes are not known (only the card notes).',
  inputSchema: { order: CHANGE_INPUT.order, limit: z.number().int().min(1).max(100).optional() },
}, wrap(async ({ order, limit }) => {
  const { p } = await getOrder(order);
  const h = await store.loadHistory(p.id, limit || 30);
  return ok({ order_no: '#' + p.orderNo, entries: h }, h.length ? '' : 'No recorded changes yet (history starts with app v5.1.0).');
}));

server.registerTool('ensure_drive_folder', {
  title: 'Make sure an existing order has its Drive folder',
  description: 'Returns the folder if the order has one; otherwise asks the Drive script once (refused while one is being made). Safe to call again.',
  inputSchema: { order: CHANGE_INPUT.order },
}, wrap(async ({ order }) => {
  await store.whoAmI();
  const { p } = await getOrder(order);
  const r = await store.ensureDriveFolder(p);
  return ok({ order_no: '#' + p.orderNo, ...r }, r.ok ? (r.already ? 'The order already has its folder.' : 'Folder made.') : r.reason);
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
