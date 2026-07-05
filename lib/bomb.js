// Bomb: drop N fake processing orders into WooCommerce. Orders only - no shipments, no labels.
const fs   = require('fs');
const path = require('path');
const nativeFetch  = require('./native-fetch');
const { normalizeOrder } = require('./woo');
const pipeline = require('./pipeline');
const store    = require('./store');

const STATE_FILE = path.join(__dirname, '..', 'data', 'bomb-state.json');

// ---- Fake order data (same pool as loadtest) ----
const FIRST   = ['Emma','Liam','Olivia','Noah','Ava','William','Sophia','James','Isabella','Oliver'];
const LAST    = ['Smith','Johnson','Williams','Brown','Jones','Garcia','Miller','Davis','Wilson','Taylor'];
const STREETS = ['100 Queen St W','45 King St E','200 Bloor St W','1 Yonge St','88 Dundas St','350 College St'];
const LOCS    = [
  { city:'Toronto',     province:'ON', postal:'M5H 2M9' },
  { city:'Vancouver',   province:'BC', postal:'V6B 1A1' },
  { city:'Calgary',     province:'AB', postal:'T2P 0N2' },
  { city:'Ottawa',      province:'ON', postal:'K1P 1J1' },
];
const PRODUCTS = [
  { product_id: 35177, name:'Grand Vish Candle', price: 90.00, qty: [1] },
  { product_id: 35179, name:'Vash Candle',       price: 50.00, qty: [1] },
  { product_id: 35180, name:'Canney Candle',     price: 50.00, qty: [1] },
];
function pick(arr) { return arr[Math.floor(Math.random() * arr.length)]; }

function fakeWCPayload() {
  const first = pick(FIRST), last = pick(LAST), loc = pick(LOCS), street = pick(STREETS);
  const prod  = pick(PRODUCTS);
  const total = prod.price.toFixed(2);
  const addr  = { first_name:first, last_name:last, address_1:street, city:loc.city,
    state:loc.province, postcode:loc.postal, country:'CA',
    email:`${first.toLowerCase()}.${last.toLowerCase()}@bomb-test.com` };
  return {
    status: 'processing', billing: addr, shipping: addr,
    line_items: [{ product_id:prod.product_id, name:prod.name, quantity:1, subtotal:total, total }],
    meta_data: [{ key:'_chitchats_bomb', value:'true' }],
  };
}

// ---- State ----
function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); }
  catch { return { phase:'idle', orders:[], count:0, placed:0, failed:0 }; }
}
function saveState(s) { fs.writeFileSync(STATE_FILE, JSON.stringify(s)); }

let _state = loadState();
function getStatus() { return { ..._state }; }

// ---- WC helpers ----
function wooAuth(settings) {
  const s = settings.woo;
  return { base: s.url.replace(/\/+$/,''), auth: Buffer.from(`${s.consumerKey}:${s.consumerSecret}`).toString('base64') };
}
async function wcCreate(settings) {
  const { base, auth } = wooAuth(settings);
  const res = await nativeFetch(`${base}/wp-json/wc/v3/orders`, {
    method:'POST', headers:{ Authorization:`Basic ${auth}`, 'Content-Type':'application/json' },
    body: JSON.stringify(fakeWCPayload()),
  });
  if (!res.ok) { const t = await res.text(); throw new Error(`WC create ${res.status}: ${t.slice(0,200)}`); }
  return res.json();
}
async function wcFetch(settings, wcId) {
  const { base, auth } = wooAuth(settings);
  const res = await nativeFetch(`${base}/wp-json/wc/v3/orders/${wcId}`, {
    headers:{ Authorization:`Basic ${auth}` },
  });
  if (!res.ok) throw new Error(`WC fetch ${res.status}`);
  return res.json();
}
async function wcDelete(settings, wcId) {
  const { base, auth } = wooAuth(settings);
  const res = await nativeFetch(`${base}/wp-json/wc/v3/orders/${wcId}?force=true`, {
    method:'DELETE', headers:{ Authorization:`Basic ${auth}` },
  });
  return res.ok;
}
async function wcList(settings, status, page) {
  const { base, auth } = wooAuth(settings);
  const res = await nativeFetch(`${base}/wp-json/wc/v3/orders?per_page=100&page=${page}&status=${status}`, {
    headers:{ Authorization:`Basic ${auth}` },
  });
  if (!res.ok) throw new Error(`WC list ${res.status}`);
  return res.json();
}

// A WooCommerce order is "fake" if it carries one of our test markers. Real
// customer orders never match, so this is safe to bulk-delete.
function isFakeOrder(o) {
  const meta = Array.isArray(o.meta_data) ? o.meta_data : [];
  if (meta.some(m => m.key === '_chitchats_bomb' || m.key === '_chitchats_loadtest')) return true;
  const email = ((o.billing && o.billing.email) || '').toLowerCase();
  return email.endsWith('@bomb-test.com') || email.endsWith('@example-loadtest.com');
}

// IDs we recorded locally (loadtest file + current bomb state), in case a
// marker is ever missing from the WC payload.
function trackedFakeIds() {
  const ids = new Set();
  try {
    const lt = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'loadtest-orders.json'), 'utf8'));
    (Array.isArray(lt) ? lt : []).forEach(id => ids.add(String(id)));
  } catch {}
  (_state.orders || []).forEach(o => o.wcId && ids.add(String(o.wcId)));
  return ids;
}

// ---- Drop: create N fake WC orders in parallel. Orders only - never stages or buys a label. ----
async function arm(settings, count) {
  _state = { phase:'placing', orders:[], count, placed:0, failed:0 };
  saveState(_state);

  // Force mode 'off' so intake computes the package and stores the order as
  // 'received' WITHOUT creating a ChitChats shipment or buying postage.
  const ordersOnly = { ...settings, mode:'off' };

  const results = await Promise.allSettled(
    Array.from({ length: count }, async () => {
      // 1. create fake WC order
      const wc = await wcCreate(settings);
      const wcId = wc.id;

      // 2. fetch full details + normalize
      const raw = await wcFetch(settings, wcId);
      const order = normalizeOrder(raw);

      // 3. intake as a plain received order (no shipment, no label)
      try {
        await pipeline.intake(order, ordersOnly);
        _state.placed++;
        saveState(_state);
        return { wcId, orderId: order.orderId, status:'placed' };
      } catch(e) {
        _state.failed++;
        saveState(_state);
        return { wcId, orderId: order.orderId, status:'place_failed', error: e.message };
      }
    })
  );

  _state.orders = results.map(r => r.status === 'fulfilled' ? r.value : { status:'place_failed', error: r.reason?.message });
  _state.phase  = 'done';
  saveState(_state);
  return _state;
}

// Kept for route compatibility. Bomb no longer buys labels - it only places orders.
async function fire() {
  throw new Error('Bomb only places fake orders now. Buy labels per-order from the Orders tab.');
}

// ---- Clear: delete EVERY fake order (bomb + loadtest + simulated), not just this batch ----
async function clear(settings) {
  const targetIds = new Set();

  // 1. Scan WooCommerce for fake orders. Fake orders are created as
  //    'processing', so scan the small unfulfilled statuses (not the full
  //    history of real completed orders).
  for (const status of ['processing', 'on-hold', 'pending']) {
    for (let page = 1; page <= 50; page++) {
      let list;
      try { list = await wcList(settings, status, page); }
      catch { break; }
      if (!Array.isArray(list) || list.length === 0) break;
      for (const o of list) if (isFakeOrder(o)) targetIds.add(String(o.id));
      if (list.length < 100) break;
    }
  }

  // 2. Add locally tracked ids (covers anything a scan might miss).
  trackedFakeIds().forEach(id => targetIds.add(id));

  // 3. Delete each from WooCommerce.
  let deleted = 0, failed = 0;
  for (const id of targetIds) {
    try { (await wcDelete(settings, id)) ? deleted++ : failed++; }
    catch { failed++; }
  }

  // 4. Prune the local store by the SAME fake markers. This is what actually
  //    clears the dashboard - many fake orders live only in the store (their
  //    WC order was already deleted), so pruning by deleted-id alone misses them.
  const before = store.getOrders().length;
  const pruned = store.getOrders().filter(o => {
    if (o.isSimulated) return false;
    if (String(o.number || '').startsWith('SIM')) return false;
    if (targetIds.has(String(o.orderId))) return false;
    const ord = o.order || {};
    const email = ((ord.billing && ord.billing.email) || (ord.shipping && ord.shipping.email) || '').toLowerCase();
    if (email.endsWith('@bomb-test.com') || email.endsWith('@example-loadtest.com')) return false;
    return true;
  });
  store.saveOrders(pruned);
  const removedLocal = before - pruned.length;

  // 5. Reset bomb + loadtest tracking files.
  _state = { phase:'idle', orders:[], count:0, placed:0, failed:0 };
  saveState(_state);
  try { fs.writeFileSync(path.join(__dirname, '..', 'data', 'loadtest-orders.json'), '[]'); } catch {}

  return { deleted, failed, found: targetIds.size, removedLocal };
}

module.exports = { arm, fire, clear, getStatus };
