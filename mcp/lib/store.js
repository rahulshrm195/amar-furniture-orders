// Firestore access for the orders MCP server. Signs in as a dedicated bot login (created in the order tracker →
// Settings → AI Assistant Access), never as the owner. The Firestore rules decide what a bot may do.
import { initializeApp } from 'firebase/app';
import { getAuth, signInWithEmailAndPassword, connectAuthEmulator } from 'firebase/auth';
import {
  getFirestore, connectFirestoreEmulator, collection, doc, getDoc, getDocs, setDoc, updateDoc,
  query, orderBy, runTransaction, serverTimestamp, arrayUnion,
} from 'firebase/firestore';
import { buildPieces, cutMeta } from './orders.js';   // custom lists come in built (buildCustomPieces)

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

/**
 * Save a new order (from buildOrder), with the next number and at the end of its section, and its cut list
 * when asked (`steps`: item index → next step). Returns { id, orderNo, cutList, driveFolder }.
 */
export function createOrder(order, { projects, cutList = false, steps = {}, custom = null, driveFolder = false } = {}) {
  return guard(async () => {
    const orderNo = await nextOrderNo(Math.max(0, ...projects.map(p => +p.orderNo || 0)));
    const rank = Math.max(0, ...projects.map(p => +p.rank || 0)) + 1;
    const ref = doc(collection(_db, 'projects'));
    const email = _auth.currentUser.email;
    const data = { ...order, orderNo, rank, createdBy: email, createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
      ...(driveFolder ? { driveFolderStatus: 'pending' } : {}) };
    await setDoc(ref, data);
    const saved = { id: ref.id, ...data };
    let pieces = 0;
    if (cutList && (custom?.pieces.length || order.items.length)) {
      const ps = custom ? custom.pieces : buildPieces(order, steps);
      await setDoc(doc(_db, 'cutlists', ref.id), { ...cutMeta(saved), notes: '', pieces: ps, groups: custom ? custom.groups : [], active: false,
        createdBy: email, createdAt: serverTimestamp(), updatedAt: serverTimestamp() });
      pieces = ps.length;
    }
    const folder = driveFolder ? await makeDriveFolder(saved) : null;
    return { id: ref.id, orderNo, pieces, driveFolder: folder };
  });
}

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
/** A cut list for an order that has none yet. */
export const createCutList = (p, steps, custom = null) => guard(async () => {
  const ps = custom ? custom.pieces : buildPieces(p, steps);
  await setDoc(doc(_db, 'cutlists', p.id), { ...cutMeta(p), notes: '', pieces: ps, groups: custom ? custom.groups : [], active: false,
    createdBy: _auth.currentUser.email, createdAt: serverTimestamp(), updatedAt: serverTimestamp() });
  return ps.length;
});
