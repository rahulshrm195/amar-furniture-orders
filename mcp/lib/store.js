// Firestore access for the orders MCP server. Signs in as a dedicated bot login (created in the order tracker →
// Settings → AI Assistant Access), never as the owner. The Firestore rules decide what a bot may do.
import { initializeApp } from 'firebase/app';
import { getAuth, signInWithEmailAndPassword, connectAuthEmulator } from 'firebase/auth';
import {
  getFirestore, connectFirestoreEmulator, collection, doc, getDoc, getDocs, setDoc, updateDoc,
  query, orderBy, limit, runTransaction, serverTimestamp, arrayUnion,
} from 'firebase/firestore';
import { buildPieces, cutMeta } from './orders.js';   // custom lists come in built (buildCustomPieces)
import { revision, ConflictError, EditError } from './edit.js';

// Public web config of the amar-furniture-orders project (same as the app; not a secret).
const DEFAULT_CONFIG = {
  apiKey: 'AIzaSyAKr07M-nZWl04JGkvmppt1pmUFBLrWiMg',
  authDomain: 'amar-furniture-orders.firebaseapp.com',
  projectId: 'amar-furniture-orders',
  storageBucket: 'amar-furniture-orders.firebasestorage.app',
  messagingSenderId: '460562943530',
  appId: '1:460562943530:web:d89b913ec8e6ecd85e7d53',
};
// The app's Drive folder script (index.html DRIVE_FOLDER_WEBHOOK)
const DRIVE_WEBHOOK = process.env.ORDERS_DRIVE_WEBHOOK || 'https://script.google.com/macros/s/AKfycbwZxNY2brguOuIYZbfkj2D-ILPiRJ5I8cwcwJb6HMYSIEx25CuErrSdFZFT22toCFv0VQ/exec';
const ORDER_NO_START = 1000;

export class AccessError extends Error {}

let _db = null, _auth = null, _ready = null;

/** Sign in once (lazily, on the first tool call). */
export function connect() {
  if (_ready) return _ready;
  _ready = (async () => {
    const email = process.env.ORDERS_EMAIL, password = process.env.ORDERS_PASSWORD;
    if (!email || !password) throw new AccessError('ORDERS_EMAIL and ORDERS_PASSWORD must be set (the bot login from the order tracker → Settings → AI Assistant Access).');
    const cfg = { ...DEFAULT_CONFIG, ...(process.env.ORDERS_PROJECT_ID ? { projectId: process.env.ORDERS_PROJECT_ID } : {}) };
    const app = initializeApp(cfg, 'orders-mcp');
    _auth = getAuth(app);
    _db = getFirestore(app);
    // Local testing only
    if (process.env.FIREBASE_AUTH_EMULATOR_HOST) connectAuthEmulator(_auth, 'http://' + process.env.FIREBASE_AUTH_EMULATOR_HOST, { disableWarnings: true });
    if (process.env.FIRESTORE_EMULATOR_HOST) {
      const [h, p] = process.env.FIRESTORE_EMULATOR_HOST.split(':');
      connectFirestoreEmulator(_db, h, parseInt(p, 10));
    }
    try {
      await signInWithEmailAndPassword(_auth, email, password);
    } catch (e) {
      throw new AccessError(`Sign-in failed for ${email} (${e.code || e.message}). Check ORDERS_EMAIL / ORDERS_PASSWORD.`);
    }
  })();
  _ready.catch(() => { _ready = null; }); // allow a retry after fixing the env
  return _ready;
}

/** Turn Firestore permission errors into a message the agent can relay. */
async function guard(fn) {
  await connect();
  try {
    return await fn();
  } catch (e) {
    if (e && e.code === 'permission-denied') {
      throw new AccessError(`Firestore refused access for ${_auth.currentUser && _auth.currentUser.email}. In the order tracker → Settings → AI Assistant Access, make sure this login exists and is active, and that the latest firestore.rules are published.`);
    }
    throw e;
  }
}

/** The bot's own record (Settings → AI Assistant Access). */
export function whoAmI() {
  return guard(async () => {
    const snap = await getDoc(doc(_db, 'bots', _auth.currentUser.uid));
    if (!snap.exists()) throw new AccessError(`${_auth.currentUser.email} is not an AI Assistant login. Create one in the order tracker → Settings → AI Assistant Access.`);
    const b = snap.data();
    if (!b.active) throw new AccessError(`${_auth.currentUser.email} is switched off in Settings → AI Assistant Access.`);
    return { email: _auth.currentUser.email, name: b.name };
  });
}

/** Every order and cut list (a few hundred small documents). */
export function loadAll() {
  return guard(async () => {
    const [ps, cs] = await Promise.all([
      getDocs(query(collection(_db, 'projects'), orderBy('createdAt', 'desc'))),
      getDocs(collection(_db, 'cutlists')),
    ]);
    return {
      projects: ps.docs.map(d => ({ id: d.id, ...d.data() })),
      cutlists: Object.fromEntries(cs.docs.map(d => [d.id, { id: d.id, ...d.data() }])),
    };
  });
}

/** settings/app (workload settings among them); {} when missing. */
export const loadSettings = () => guard(async () => { const d = await getDoc(doc(_db, 'settings', 'app')); return d.exists() ? d.data() : {}; });

// HazriPro's attendance summary for the workload: a public, counts-only document, read without signing in (like the app).
const CAP_URL = 'https://firestore.googleapis.com/v1/projects/attendpro-amar/databases/(default)/documents/orgs/amar/public/capacity';
const fsVal = v => !v ? null : 'integerValue' in v ? +v.integerValue : 'doubleValue' in v ? +v.doubleValue : 'stringValue' in v ? v.stringValue
  : 'timestampValue' in v ? v.timestampValue : 'arrayValue' in v ? (v.arrayValue.values || []).map(fsVal) : null;
/** The summary as { people, present, byWeekday, to, … }, or null (sharing off, or no internet). */
export async function loadCapacity() {
  try {
    const r = await fetch(CAP_URL, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) return null;
    const f = (await r.json()).fields || {}, c = {};
    for (const k in f) c[k] = fsVal(f[k]);
    return c;
  } catch { return null; }
}

/** Next order number, inside a transaction like the app's _nextOrderNo, so two devices never get the same one. */
function nextOrderNo(highest) {
  return runTransaction(_db, async tx => {
    const ref = doc(_db, 'settings', 'app');
    const snap = await tx.get(ref);
    const last = (snap.exists() && +snap.data().lastOrderNo) || 0;
    const n = Math.max(last, highest, ORDER_NO_START) + 1;
    tx.set(ref, { lastOrderNo: n }, { merge: true });
    return n;
  });
}

// ── Idempotency and history (v2.0.0) ──
// A write may carry an idempotency key: the first result is kept in botOps/{key}, and a retry with the same key
// returns it instead of writing again (inside the same transaction, so a lost reply can't double an order).
const KEY = /^[A-Za-z0-9_.:-]{6,120}$/;
const opRef = key => { if (!KEY.test(key)) throw new EditError('idempotency_key: 6–120 letters, digits, . _ : -'); return doc(_db, 'botOps', key); };
const toJson = v => JSON.stringify(v ?? null, (k, x) => x && typeof x.toMillis === 'function' ? x.toDate().toISOString() : x);
const histEntry = (tool, kind, changes, revs) => ({ at: serverTimestamp(), by: _auth.currentUser.email, source: 'mcp', tool, kind,
  changes: changes.map(c => ({ path: c.path, before: toJson(c.before), after: toJson(c.after) })), ...revs });

/**
 * Save a new order (from buildOrder), with the next number and at the end of its section, and its cut list
 * when asked (`steps`: item index → next step). One transaction: number, order, cut list and the idempotency
 * record all land together or not at all. Returns { id, orderNo, pieces, driveFolder, replayed? }.
 */
export function createOrder(order, { projects, cutList = false, steps = {}, custom = null, driveFolder = false, key = null, workshopNote = '' } = {}) {
  return guard(async () => {
    const email = _auth.currentUser.email;
    const ref = doc(collection(_db, 'projects'));
    const rank = Math.max(0, ...projects.map(p => +p.rank || 0)) + 1, highest = Math.max(0, ...projects.map(p => +p.orderNo || 0));
    const res = await runTransaction(_db, async tx => {
      if (key) { const k = await tx.get(opRef(key)); if (k.exists()) return { ...k.data().result, replayed: true }; }
      const sRef = doc(_db, 'settings', 'app'), snap = await tx.get(sRef);
      const orderNo = Math.max((snap.exists() && +snap.data().lastOrderNo) || 0, highest, ORDER_NO_START) + 1;
      const data = { ...order, orderNo, rank, createdBy: email, createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
        ...(driveFolder ? { driveFolderStatus: 'pending' } : {}) };
      tx.set(sRef, { lastOrderNo: orderNo }, { merge: true });
      tx.set(ref, data);
      let pieces = 0;
      if (cutList && (custom?.pieces.length || order.items.length)) {
        const ps = custom ? custom.pieces : buildPieces(order, steps);
        tx.set(doc(_db, 'cutlists', ref.id), { ...cutMeta({ id: ref.id, ...data }), notes: workshopNote, pieces: ps, groups: custom ? custom.groups : [], active: false,
          createdBy: email, createdAt: serverTimestamp(), updatedAt: serverTimestamp() });
        pieces = ps.length;
      }
      tx.set(doc(collection(_db, 'projects', ref.id, 'history')), histEntry('create_order', 'order', [{ path: '(new order)', before: null, after: { orderNo, client: order.client, items: order.items.length, pieces } }], {}));
      const result = { id: ref.id, orderNo, pieces };
      if (key) tx.set(opRef(key), { by: email, tool: 'create_order', at: serverTimestamp(), order: ref.id, result });
      return result;
    });
    if (res.replayed || !driveFolder) return res;
    return { ...res, driveFolder: await makeDriveFolder({ id: res.id, ...order, orderNo: res.orderNo }) };
  });
}

/**
 * Change an order and / or its cut list in one transaction. plan(p, c) gets the stored order and cut list
 * ({ id, ...data }, c may be null) and returns { order: patch | null, cut: patch | null, changes: [...], summary, note }.
 * Refuses stale revisions (expect.order / expect.cut), replays an idempotency key, writes a history record, and
 * with dryRun returns what would change without writing.
 */
export function mutate(orderId, { tool, key = null, dryRun = false, expect = {} }, plan) {
  return guard(() => runTransaction(_db, async tx => {
    if (key && !dryRun) { const k = await tx.get(opRef(key)); if (k.exists()) return { ...k.data().result, replayed: true }; }
    const pRef = doc(_db, 'projects', orderId), cRef = doc(_db, 'cutlists', orderId);
    const [ps, cs] = [await tx.get(pRef), await tx.get(cRef)];
    if (!ps.exists()) throw new EditError(`Order ${orderId} not found`);
    const p = { id: orderId, ...ps.data() }, c = cs.exists() ? { id: orderId, ...cs.data() } : null;
    const revs = { order: revision(ps.data()), cut: c ? revision(cs.data()) : null };
    if (expect.order && expect.order !== revs.order) throw new ConflictError(`The order changed since you read it (revision ${expect.order} → ${revs.order}). Read it again and re-check the change.`);
    if (expect.cut && expect.cut !== revs.cut) throw new ConflictError(`The cut list changed since you read it (revision ${expect.cut} → ${revs.cut}). Read it again; workshop ticks may have come in.`);
    if (p.archived) throw new EditError(`#${p.orderNo} is archived; restore it in the app first`);
    const out = plan(p, c);
    const after = { order: out.order ? revision({ ...ps.data(), ...out.order }) : revs.order, cut: out.cut ? revision({ ...cs.data(), ...out.cut }) : revs.cut };
    const result = { order_id: orderId, order_no: p.orderNo || null, summary: out.summary, changes: out.changes, revisions: { before: revs, after } };
    if (dryRun || !out.changes.length) return { ...result, dry_run: dryRun, nothing_to_do: !out.changes.length };
    if (out.order) tx.update(pRef, { ...out.order, updatedAt: serverTimestamp() });
    if (out.cut) { if (!c) throw new EditError('This order has no cut list; use create_cut_list'); tx.update(cRef, { ...out.cut, updatedAt: serverTimestamp() }); }
    tx.set(doc(collection(_db, 'projects', orderId, 'history')), histEntry(tool, out.cut && out.order ? 'order+cutlist' : out.cut ? 'cutlist' : 'order', out.history || [], { revBefore: revs, revAfter: after }));
    const short = { ...result, changes: out.changes.length };
    if (key) tx.set(opRef(key), { by: _auth.currentUser.email, tool, at: serverTimestamp(), order: orderId, result: JSON.parse(JSON.stringify(short)) });
    return result;
  }));
}

/** A stored idempotency record (or null). */
export const readOp = key => guard(async () => { const s = await getDoc(opRef(key)); return s.exists() ? s.data() : null; });

/** The change history of an order (newest first). */
export const loadHistory = (orderId, n = 30) => guard(async () => {
  const snap = await getDocs(query(collection(_db, 'projects', orderId, 'history'), orderBy('at', 'desc'), limit(n)));
  return snap.docs.map(d => { const h = d.data(); return { id: d.id, at: h.at?.toDate?.().toISOString() || null, by: h.by, source: h.source, tool: h.tool, kind: h.kind,
    changes: (h.changes || []).map(c => ({ path: c.path, before: JSON.parse(c.before), after: JSON.parse(c.after) })), revisions: h.revBefore ? { before: h.revBefore, after: h.revAfter } : undefined }; });
});

/** Ask the app's Drive script for the order's folder (the same request as the app's Create button). */
async function makeDriveFolder(p) {
  const settings = await getDoc(doc(_db, 'settings', 'app'));
  const ref = doc(_db, 'projects', p.id);
  if (settings.exists() && settings.data().driveFolderAutomation === false) {
    await updateDoc(ref, { driveFolderStatus: '' });
    return { ok: false, reason: 'Drive folder automation is switched off in Settings' };
  }
  try {
    const res = await fetch(DRIVE_WEBHOOK, { method: 'POST', body: JSON.stringify({ client: p.client, projectType: p.projectType, orderNo: p.orderNo || '', otherLabel: p.otherLabel || '', docId: p.id }) });
    const data = await res.json();
    if (data.ok && data.url) {
      await updateDoc(ref, { driveFolderUrl: data.url, driveFolderName: data.name || '', driveFolderStatus: 'done' });
      return { ok: true, url: data.url };
    }
  } catch (e) { /* reported below */ }
  await updateDoc(ref, { driveFolderStatus: 'failed' });
  return { ok: false, reason: 'The Drive script did not make the folder; use the folder button on the order card' };
}

export const updateOrder = (id, patch) => guard(() => updateDoc(doc(_db, 'projects', id), { ...patch, updatedAt: serverTimestamp() }));
/** Notes are added, never replaced, so a note written in the app at the same moment is kept. */
export const addNote = (id, entry) => guard(() => updateDoc(doc(_db, 'projects', id), { activityLog: arrayUnion(entry), updatedAt: serverTimestamp() }));
/** A cut list for an order that has none yet (refused if one appeared meanwhile; idempotent with a key). */
export const createCutList = (p, steps, custom = null, { key = null, workshopNote = '', items = null } = {}) => guard(() => runTransaction(_db, async tx => {
  if (key) { const k = await tx.get(opRef(key)); if (k.exists()) return { ...k.data().result, replayed: true }; }
  const cRef = doc(_db, 'cutlists', p.id);
  if ((await tx.get(cRef)).exists()) throw new EditError(`#${p.orderNo} already has a cut list; change it with update_cut_list`);
  const ps = custom ? custom.pieces : buildPieces(p, steps);
  tx.set(cRef, { ...cutMeta(p), notes: workshopNote, pieces: ps, groups: custom ? custom.groups : [], active: false,
    createdBy: _auth.currentUser.email, createdAt: serverTimestamp(), updatedAt: serverTimestamp() });
  if (items) tx.update(doc(_db, 'projects', p.id), { items, updatedAt: serverTimestamp() });   // order items got their permanent ids
  tx.set(doc(collection(_db, 'projects', p.id, 'history')), histEntry('create_cut_list', 'cutlist', [{ path: 'pieces', before: null, after: ps }], {}));
  const result = { pieces: ps.length };
  if (key) tx.set(opRef(key), { by: _auth.currentUser.email, tool: 'create_cut_list', at: serverTimestamp(), order: p.id, result });
  return result;
}));

/** Ask for the Drive folder of an existing order, once: refused while one is being made or already exists. */
export const ensureDriveFolder = (p) => guard(async () => {
  const ref = doc(_db, 'projects', p.id);
  const go = await runTransaction(_db, async tx => {
    const s = await tx.get(ref), d = s.data();
    if (d.driveFolderUrl) return { ok: true, url: d.driveFolderUrl, already: true };
    if (d.driveFolderStatus === 'pending') return { ok: false, pending: true, reason: 'A folder is already being made for this order' };
    tx.update(ref, { driveFolderStatus: 'pending', updatedAt: serverTimestamp() });
    return null;
  });
  return go || makeDriveFolder(p);
});
