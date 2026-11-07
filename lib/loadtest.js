// Load-test helper: creates fake WooCommerce orders at a configurable rate.
// Tracks created IDs in data/loadtest-orders.json so they can all be wiped.
const fs = require('fs');
const path = require('path');
const store = require('./store');
const nativeFetch = require('./native-fetch');

const IDS_FILE = path.join(__dirname, '..', 'data', 'loadtest-orders.json');

function loadIds() { try { return JSON.parse(fs.readFileSync(IDS_FILE, 'utf8')); } catch { return []; } }
function saveIds(ids) { fs.writeFileSync(IDS_FILE, JSON.stringify(ids)); }

// ---- Random fake data ----
const FIRST  = ['Emma','Liam','Olivia','Noah','Ava','William','Sophia','James','Isabella','Oliver','Mia','Lucas','Charlotte','Ethan','Amelia'];
const LAST   = ['Smith','Johnson','Williams','Brown','Jones','Garcia','Miller','Davis','Wilson','Taylor','Anderson','Thomas','Jackson','White','Harris'];
const STREETS = ['100 Queen St W','45 King St E','200 Bloor St W','1 Yonge St','88 Dundas St','350 College St','740 Spadina Ave','55 Bay St'];
const LOCS = [
  { city:'Toronto',     province:'ON', postal:'M5H 2M9' },
  { city:'Vancouver',   province:'BC', postal:'V6B 1A1' },
  { city:'Montreal',    province:'QC', postal:'H2Y 1C6' },
  { city:'Calgary',     province:'AB', postal:'T2P 0N2' },
  { city:'Ottawa',      province:'ON', postal:'K1P 1J1' },
  { city:'Edmonton',    province:'AB', postal:'T5J 0N3' },
  { city:'Mississauga', province:'ON', postal:'L5B 3C3' },
  { city:'Winnipeg',    province:'MB', postal:'R3C 0N2' },
];
// Static fallback, used only when the live catalogue cannot be fetched.
const PRODUCTS = [
  { product_id: 35177, name:'Grand Vish Candle',  price: 90.00 },
  { product_id: 33910, name:'Grand Vish Candle',  price: 90.00 },
  { product_id: 35179, name:'Vash Candle',        price: 50.00 },
  { product_id: 35180, name:'Canney Candle',      price: 50.00 },
];
function pick(arr) { return arr[Math.floor(Math.random() * arr.length)]; }

// ---- Live catalogue (published, purchasable, in-stock) ----
const CATALOGUE_TTL_MS   = 10 * 60 * 1000;
const FALLBACK_TTL_MS    = 60 * 1000;      // retry a failed fetch sooner than a good one
const FETCH_TIMEOUT_MS   = 10 * 1000;
const PER_PAGE           = 100;
const MAX_PAGES          = 20;             // hard cap: 2000 items per listing
let _catalogue = null;                     // { key, items, expires, source }
let _catalogueInflight = null;             // { key, promise }

function catalogueKey(settings) {
  const s = (settings && settings.woo) || {};
  return `${String(s.url || '').replace(/\/+$/,'')}|${s.consumerKey || ''}`;
}

async function wooGetJson(base, auth, pathAndQuery) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timeout after ${FETCH_TIMEOUT_MS}ms: ${pathAndQuery}`)), FETCH_TIMEOUT_MS);
  });
  try {
    const res = await Promise.race([
      nativeFetch(`${base}${pathAndQuery}`, { headers:{ Authorization:`Basic ${auth}` } }),
      timeout,
    ]);
    if (!res.ok) { const t = await res.text(); throw new Error(`HTTP ${res.status} ${pathAndQuery}: ${t.slice(0,200)}`); }
    const data = await res.json();
    if (!Array.isArray(data)) throw new Error(`non-array response for ${pathAndQuery}`);
    return data;
  } finally {
    clearTimeout(timer);
  }
}

// Paginates until a page returns fewer than PER_PAGE rows (or MAX_PAGES is hit).
async function wooGetAll(base, auth, pathname, extraQuery = '') {
  const out = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const rows = await wooGetJson(base, auth, `${pathname}?per_page=${PER_PAGE}&page=${page}${extraQuery}`);
    out.push(...rows);
    if (rows.length < PER_PAGE) break;
  }
  return out;
}

function validPrice(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}
function sellable(x) {
  return x && x.status === 'publish' && x.purchasable === true && x.stock_status === 'instock';
}

async function fetchCatalogue(settings) {
  const { base, auth } = wooAuth(settings);
  const products = await wooGetAll(base, auth, '/wp-json/wc/v3/products', '&status=publish');
  const items = [];
  for (const p of products) {
    if (!sellable(p)) continue;
    if (p.type === 'variable') {
      const vars = await wooGetAll(base, auth, `/wp-json/wc/v3/products/${p.id}/variations`);
      for (const v of vars) {
        if (!sellable(v)) continue;
        const price = validPrice(v.price);
        if (price == null) continue;
        const attrs = (v.attributes || []).map(a => a.option).filter(Boolean).join(', ');
        items.push({ product_id:p.id, variation_id:v.id, name: attrs ? `${p.name} - ${attrs}` : p.name, price });
      }
    } else if (p.type === 'simple') {
      const price = validPrice(p.price);
      if (price == null) continue;
      items.push({ product_id:p.id, name:p.name, price });
    }
  }
  return items;
}

// Cached per store+key. Concurrent first calls share one in-flight promise.
// Never rejects: on failure or an empty result it returns the static list and warns.
function getCatalogue(settings) {
  const key = catalogueKey(settings);
  if (_catalogue && _catalogue.key === key && _catalogue.expires > Date.now()) return Promise.resolve(_catalogue.items);
  if (_catalogueInflight && _catalogueInflight.key === key) return _catalogueInflight.promise;

  const promise = (async () => {
    let items, source, reason;
    try {
      items = await fetchCatalogue(settings);
      if (items.length) source = 'live';
      else reason = 'live catalogue returned no purchasable in-stock items';
    } catch (e) {
      reason = e.message;
    }
    if (source !== 'live') {
      console.warn(`Loadtest catalogue: using static fallback (${PRODUCTS.length} items). Reason: ${reason}`);
      items = PRODUCTS; source = 'fallback';
    }
    _catalogue = { key, items, source, expires: Date.now() + (source === 'live' ? CATALOGUE_TTL_MS : FALLBACK_TTL_MS) };
    return items;
  })();
  _catalogueInflight = { key, promise };
  promise.finally(() => { if (_catalogueInflight && _catalogueInflight.promise === promise) _catalogueInflight = null; });
  return promise;
}

function fakePayload(catalogue = PRODUCTS) {
  const first = pick(FIRST), last = pick(LAST), loc = pick(LOCS), street = pick(STREETS);
  const prod = pick(catalogue);
  const qty  = 1 + Math.floor(Math.random() * 2);
  const total = (prod.price * qty).toFixed(2);
  const addr = { first_name:first, last_name:last, address_1:street, city:loc.city,
    state:loc.province, postcode:loc.postal, country:'CA',
    email:`${first.toLowerCase()}.${last.toLowerCase()}@example-loadtest.com` };
  const item = { product_id:prod.product_id };
  if (prod.variation_id) item.variation_id = prod.variation_id;
  Object.assign(item, { name:prod.name, quantity:qty, subtotal:total, total });
  return {
    status: 'processing',
    billing: addr, shipping: addr,
    line_items: [item],
    meta_data: [{ key:'_chitchats_loadtest', value:'true' }],
  };
}

// ---- WooCommerce helpers ----
function wooAuth(settings) {
  const s = settings.woo;
  return { base: s.url.replace(/\/+$/,''), auth: Buffer.from(`${s.consumerKey}:${s.consumerSecret}`).toString('base64') };
}
async function wooCreate(settings) {
  const { base, auth } = wooAuth(settings);
  const catalogue = await getCatalogue(settings);
  const body = JSON.stringify(fakePayload(catalogue));
  const res = await nativeFetch(`${base}/wp-json/wc/v3/orders`, {
    method:'POST', headers:{ Authorization:`Basic ${auth}`, 'Content-Type':'application/json' },
    body,
  });
  if (!res.ok) { const t = await res.text(); throw new Error(`WC create HTTP ${res.status}: ${t.slice(0,200)}`); }
  return res.json();
}
async function wooDelete(settings, wcId) {
  const { base, auth } = wooAuth(settings);
  const res = await nativeFetch(`${base}/wp-json/wc/v3/orders/${wcId}?force=true`, {
    method:'DELETE', headers:{ Authorization:`Basic ${auth}` },
  });
  return res.ok;
}

// ---- State ----
let _timers = [];
let _running = false;
let _progress = { total:0, created:0, failed:0, running:false, mode:'' };

function getStatus() { return { ..._progress, pendingIds: loadIds().length }; }

function stop() {
  _timers.forEach(t => clearTimeout(t));
  _timers = [];
  _running = false;
  _progress.running = false;
}

function start(settings, { count=50, mode='rate', ordersPerMin=4, durationSecs=70 } = {}) {
  if (_running) stop();
  _running = true;
  _progress = { total:count, created:0, failed:0, running:true, mode };

  // Build delay schedule
  const delays = [];
  if (mode === 'burst') {
    const interval = (durationSecs * 1000) / count;
    for (let i = 0; i < count; i++) delays.push(Math.round(i * interval));
  } else if (mode === 'persec') {
    for (let i = 0; i < count; i++) delays.push(i * 1000);
  } else if (mode === 'random2h') {
    const max = 2 * 3600 * 1000;
    for (let i = 0; i < count; i++) delays.push(Math.random() * max);
    delays.sort((a,b) => a-b);
  } else {
    const interval = (60 * 1000) / Math.max(0.01, ordersPerMin);
    for (let i = 0; i < count; i++) delays.push(i * interval);
  }

  for (const delay of delays) {
    const t = setTimeout(async () => {
      if (!_running) return;
      try {
        const order = await wooCreate(settings);
        const ids = loadIds(); ids.push(order.id); saveIds(ids);
        _progress.created++;
      } catch(e) {
        _progress.failed++;
        console.error('Loadtest order create failed:', e.message);
      }
      if (_progress.created + _progress.failed >= _progress.total) {
        _progress.running = false;
        _running = false;
        console.log(`Loadtest done: ${_progress.created} created, ${_progress.failed} failed`);
      }
    }, delay);
    _timers.push(t);
  }
  console.log(`Loadtest started: ${count} orders, mode=${mode}, ${ordersPerMin}/min`);
}

async function clearAll(settings) {
  stop();
  const wcIds = loadIds();
  let deleted = 0, failed = 0;

  for (const wcId of wcIds) {
    try { await wooDelete(settings, wcId); deleted++; }
    catch(e) { failed++; console.error('Delete failed:', wcId, e.message); }
  }
  saveIds([]);

  // Also wipe local simulated + loadtest orders from store
  const list = store.getOrders().filter(o => {
    if (o.isSimulated) return false;
    if (String(o.number || '').startsWith('SIM')) return false;
    if (String(o.number || '').startsWith('POLL')) return false;
    return true;
  });
  // Actually only remove ones whose WC IDs were in the loadtest list
  const wcSet = new Set(wcIds.map(String));
  const pruned = store.getOrders().filter(o =>
    !o.isSimulated && !wcSet.has(String(o.orderId))
  );
  store.saveOrders(pruned);

  console.log(`Loadtest clear: ${deleted} WC orders deleted, ${failed} failed`);
  return { deleted, failed };
}

// Also expose a clearSimulated so the "delete all fake" button covers simulated orders too
function clearSimulated() {
  const list = store.getOrders().filter(o => !o.isSimulated);
  store.saveOrders(list);
  return { cleared: store.getOrders().length };
}

module.exports = { start, stop, clearAll, clearSimulated, getStatus,
  _test: { getCatalogue, fakePayload, PRODUCTS, resetCatalogueCache: () => { _catalogue = null; _catalogueInflight = null; } } };
