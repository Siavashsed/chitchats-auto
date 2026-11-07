// ChitChats Auto - WooCommerce order -> buy/print/email shipping label.
// Zero dependency. Node 18+.  Powered By Nexus V22 / Kavalsia Inc.
const http = require('http');
const fs = require('fs');
const path = require('path');
const url = require('url');
const crypto = require('crypto');

// Polyfill fetch() with native https.request on hosts where WebAssembly is blocked (e.g. SiteGround)
globalThis.fetch = require('./lib/native-fetch');

// Load .env file if present (key=value, one per line, # comments ignored)
const envFile = path.join(__dirname, '.env');
if (fs.existsSync(envFile)) {
  fs.readFileSync(envFile, 'utf8').split('\n').forEach(line => {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  });
}

const store = require('./lib/store');
const woo = require('./lib/woo');
const pipeline = require('./lib/pipeline');
const { LABELS } = require('./lib/deliver');
const vapid = require('./lib/vapid');
const poller = require('./lib/poller');
const loadtest = require('./lib/loadtest');
const bomb     = require('./lib/bomb');
const visitors = require('./lib/visitors');

const PORT = process.env.PORT || 4605;
const PUBLIC = path.join(__dirname, 'public');

// ---- Auth (cookie session, replaces the old HTTP Basic Auth popup) ----
// Credentials come from env; defaults match the previous Basic Auth pair.
const AUTH_USER = process.env.AUTH_USER || 'dalmend';
const AUTH_PASS = process.env.AUTH_PASS || 'Limoges';
// Secret for signing the session cookie. Derived from the password if not set,
// so sessions survive restarts but change if the password changes.
const AUTH_SECRET = process.env.AUTH_SECRET || crypto.createHash('sha256').update('dalmend-ship:' + AUTH_PASS).digest('hex');
const SESSION_DAYS = 30;

function safeEqual(a, b) {
  const ba = Buffer.from(String(a)), bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}
function makeToken(remember) {
  const exp = Date.now() + (remember ? SESSION_DAYS : 1) * 86400000;
  const payload = `${AUTH_USER}.${exp}`;
  const sig = crypto.createHmac('sha256', AUTH_SECRET).update(payload).digest('hex');
  return Buffer.from(`${payload}.${sig}`).toString('base64');
}
function verifyToken(token) {
  try {
    const [user, exp, sig] = Buffer.from(token, 'base64').toString('utf8').split('.');
    if (!user || !exp || !sig) return false;
    if (Date.now() > Number(exp)) return false;
    const good = crypto.createHmac('sha256', AUTH_SECRET).update(`${user}.${exp}`).digest('hex');
    return safeEqual(sig, good);
  } catch { return false; }
}
function readCookie(req, name) {
  const raw = req.headers.cookie || '';
  const m = raw.match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)'));
  return m ? decodeURIComponent(m[1]) : null;
}
function isAuthed(req) {
  const t = readCookie(req, 'ship_session');
  return t && verifyToken(t);
}
// Paths reachable without a session: login screen, auth endpoints, PWA shell assets,
// and the WooCommerce webhook (which is separately HMAC-verified).
function isPublicPath(method, pathname) {
  if (pathname === '/login' || pathname === '/login.html') return true;
  if (pathname === '/auth/login' || pathname === '/auth/logout') return true;
  if (pathname === '/webhook/woo') return true;
  if (['/manifest.json', '/sw.js', '/icon.svg', '/icon-192.png', '/icon-512.png', '/apple-touch-icon.png'].includes(pathname)) return true;
  return false;
}

function send(res, code, body, type = 'application/json') {
  const data = type === 'application/json' ? JSON.stringify(body) : body;
  res.writeHead(code, {
    'Content-Type': type,
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
  });
  res.end(data);
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

function serveStatic(res, filePath) {
  if (!fs.existsSync(filePath)) { send(res, 404, { error: 'not found' }); return; }
  const ext = path.extname(filePath).toLowerCase();
  const types = { '.html': 'text/html', '.js': 'application/javascript', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.pdf': 'application/pdf' };
  res.writeHead(200, { 'Content-Type': types[ext] || 'application/octet-stream' });
  res.end(fs.readFileSync(filePath));
}

// Redact secrets before sending to browser.
function publicSettings(s) {
  const c = JSON.parse(JSON.stringify(s));
  const mask = v => v ? '••••' + String(v).slice(-4) : '';
  if (c.chitchats) c.chitchats.accessToken = mask(c.chitchats.accessToken);
  if (c.woo) { c.woo.consumerSecret = mask(c.woo.consumerSecret); c.woo.webhookSecret = mask(c.woo.webhookSecret); }
  if (c.delivery) {
    if (c.delivery.brevo) c.delivery.brevo.apiKey = mask(c.delivery.brevo.apiKey);
    if (c.delivery.gmail) c.delivery.gmail.appPassword = mask(c.delivery.gmail.appPassword);
  }
  return c;
}

function stripMasked(obj) {
  if (Array.isArray(obj)) return obj.map(stripMasked);
  if (obj && typeof obj === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v === 'string' && v.startsWith('••••')) continue;
      out[k] = stripMasked(v);
    }
    return out;
  }
  return obj;
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') { send(res, 204, ''); return; }
  const { pathname } = url.parse(req.url, true);

  try {
    // ---- Auth gate ----
    if (!isPublicPath(req.method, pathname) && !isAuthed(req)) {
      // Browser navigations get the login page; API/XHR callers get a clean 401.
      const wantsHtml = (req.headers.accept || '').includes('text/html');
      if (req.method === 'GET' && wantsHtml) {
        res.writeHead(302, { Location: '/login' });
        return res.end();
      }
      return send(res, 401, { error: 'unauthorized' });
    }

    // ---- Auth: login page ----
    if (req.method === 'GET' && (pathname === '/login' || pathname === '/login.html')) {
      if (isAuthed(req)) { res.writeHead(302, { Location: '/' }); return res.end(); }
      return serveStatic(res, path.join(PUBLIC, 'login.html'));
    }
    // ---- Auth: sign in ----
    if (req.method === 'POST' && pathname === '/auth/login') {
      const raw = (await readBody(req)).toString('utf8');
      let cred = {};
      try { cred = JSON.parse(raw || '{}'); } catch {}
      const ok = safeEqual(cred.username || '', AUTH_USER) && safeEqual(cred.password || '', AUTH_PASS);
      if (!ok) return send(res, 401, { error: 'invalid credentials' });
      const maxAge = (cred.remember ? SESSION_DAYS : 1) * 86400;
      const cookie = `ship_session=${encodeURIComponent(makeToken(cred.remember))}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAge}` +
        (process.env.NODE_ENV === 'production' ? '; Secure' : '');
      res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': cookie });
      return res.end(JSON.stringify({ ok: true }));
    }
    // ---- Auth: sign out ----
    if (req.method === 'POST' && pathname === '/auth/logout') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': 'ship_session=; HttpOnly; Path=/; Max-Age=0' });
      return res.end(JSON.stringify({ ok: true }));
    }

    // ---- Static files ----
    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      return serveStatic(res, path.join(PUBLIC, 'index.html'));
    }
    if (req.method === 'GET' && ['/manifest.json', '/sw.js', '/icon.svg', '/icon-192.png', '/icon-512.png', '/apple-touch-icon.png'].includes(pathname)) {
      return serveStatic(res, path.join(PUBLIC, pathname));
    }

    const body = req.method !== 'GET' ? (await readBody(req)).toString('utf8') : '';

    // ---- WooCommerce webhook ----
    if (req.method === 'POST' && pathname === '/webhook/woo') {
      const rawBuf = await readBody(req);
      const raw = rawBuf.toString('utf8');
      const settings = store.getSettings();
      const sig = req.headers['x-wc-webhook-signature'];
      if (raw && raw.length < 5) return send(res, 200, { ok: true, ping: true });
      if (!woo.verifySignature(raw, sig, settings.woo.webhookSecret)) {
        return send(res, 401, { error: 'bad signature' });
      }
      let payload;
      try { payload = JSON.parse(raw); } catch { return send(res, 400, { error: 'bad json' }); }
      const order = woo.normalizeOrder(payload);
      if (!order.shipping.address_1) return send(res, 200, { ok: true, skipped: 'no shipping address' });
      send(res, 200, { ok: true, received: order.orderId });
      pipeline.intake(order, settings).then(() => {
        // Push notify on webhook too
        const keys = vapid.loadKeys();
        const subj = `mailto:${settings.delivery?.brevo?.from || 'sia@kavalsia.com'}`;
        vapid.notifyAll(keys, subj).catch(() => {});
      }).catch(e => store.logEvent(order.orderId, 'ERROR: ' + e.message));
      return;
    }

    // ---- API: state ----
    if (req.method === 'GET' && pathname === '/api/state') {
      return send(res, 200, {
        settings: publicSettings(store.getSettings()),
        orders: store.getOrders(),
        poll: { running: poller.isRunning(), last: poller.getLastResult() },
        subscriptions: vapid.loadSubscriptions().length,
      });
    }

    // ---- API: VAPID public key (browser needs this to subscribe) ----
    if (req.method === 'GET' && pathname === '/api/vapid-key') {
      const keys = vapid.loadKeys();
      return send(res, 200, { publicKey: keys.publicKeyBase64url });
    }

    // ---- API: save push subscription ----
    if (req.method === 'POST' && pathname === '/api/subscribe') {
      const sub = JSON.parse(body || '{}');
      if (!sub.endpoint) return send(res, 400, { error: 'missing endpoint' });
      vapid.addSubscription(sub);
      return send(res, 200, { ok: true });
    }

    // ---- API: remove push subscription ----
    if (req.method === 'POST' && pathname === '/api/unsubscribe') {
      const { endpoint } = JSON.parse(body || '{}');
      vapid.removeSubscription(endpoint);
      return send(res, 200, { ok: true });
    }

    // ---- API: pending notifications (service worker fetches this on push wake) ----
    if (req.method === 'GET' && pathname === '/api/pending-notifications') {
      const orders = store.getOrders();
      const pending = orders.filter(o => o.status === 'staged' || o.status === 'received');
      const ready = orders.filter(o => o.status === 'label_ready' || o.status === 'delivered');
      const recent = orders.slice(0, 10);
      const count = pending.length + ready.filter(o => {
        const d = new Date(o.updatedAt); return (Date.now() - d) < 3 * 3600000;
      }).length;
      let summary = '';
      if (pending.length) summary += `${pending.length} awaiting approval. `;
      const recentReady = ready.filter(o => (Date.now() - new Date(o.updatedAt)) < 3 * 3600000);
      if (recentReady.length) summary += `${recentReady.length} labels ready to print.`;
      if (!summary) summary = 'Check your shipping dashboard.';
      return send(res, 200, { count, summary: summary.trim() });
    }

    // ---- API: manual poll now ----
    if (req.method === 'POST' && pathname === '/api/poll') {
      const result = await poller.runPoll(true);
      return send(res, 200, { ok: true, result });
    }

    // ---- API: save settings ----
    if (req.method === 'POST' && pathname === '/api/settings') {
      const patch = stripMasked(JSON.parse(body || '{}'));
      const saved = store.saveSettings(patch);
      // Reschedule poller if hour changed
      poller.stop();
      poller.schedule(saved);
      return send(res, 200, { ok: true, settings: publicSettings(saved) });
    }

    // ---- API: set mode ----
    if (req.method === 'POST' && pathname === '/api/mode') {
      const { mode } = JSON.parse(body || '{}');
      if (!['off', 'stage', 'auto'].includes(mode)) return send(res, 400, { error: 'bad mode' });
      store.saveSettings({ mode });
      return send(res, 200, { ok: true, mode });
    }

    // ---- API: stage a received order (create ChitChats shipment, find cheapest rate) ----
    // Does NOT spend money. Refuses test (Load Test / Bomb) orders.
    if (req.method === 'POST' && pathname.match(/^\/api\/order\/[^/]+\/stage$/)) {
      const id = pathname.split('/')[3];
      const rec = await pipeline.stageOrder(id, store.getSettings());
      return send(res, 200, { ok: true, order: rec });
    }

    // ---- API: buy a staged order ----
    if (req.method === 'POST' && pathname.match(/^\/api\/order\/[^/]+\/buy$/)) {
      const id = pathname.split('/')[3];
      const { postageType } = JSON.parse(body || '{}');
      const rec = await pipeline.buyAndDeliver(id, store.getSettings(), postageType);
      return send(res, 200, { ok: true, order: rec });
    }

    // ---- API: set box dimensions for 3+ item orders ----
    if (req.method === 'POST' && pathname.match(/^\/api\/order\/[^/]+\/set-box$/)) {
      const id = pathname.split('/')[3];
      const { size_x, size_y, size_z } = JSON.parse(body || '{}');
      if (!size_x || !size_y || !size_z) return send(res, 400, { error: 'size_x, size_y, size_z required' });
      const rec = store.getOrder(id);
      if (!rec) return send(res, 404, { error: 'order not found' });
      if (rec.isTest || woo.isTestOrder(rec.order || {})) {
        return send(res, 400, { error: 'Test order — will not create a ChitChats shipment.' });
      }
      const updatedPkg = { ...rec.pkg, size_x, size_y, size_z, needsBoxSize: false, boxName: `${size_x}x${size_y}x${size_z}cm (manual)` };
      store.upsertOrder({ orderId: id, pkg: updatedPkg, status: 'received' });
      store.logEvent(id, `Box set to ${size_x}x${size_y}x${size_z}cm`);
      // Now create a ChitChats shipment so the order is staged for buying
      const settings = store.getSettings();
      const updatedOrder = { ...rec.order, pkg: updatedPkg };
      updatedOrder.pkg = updatedPkg;
      const { intake } = require('./lib/pipeline');
      // Re-run intake with fixed pkg — patch order's lineItems so computePackage won't re-flag it
      // Instead, directly create shipment and stage it
      const { isMock } = require('./lib/pipeline');
      if (isMock(settings)) {
        store.upsertOrder({ orderId: id, status: 'staged', shipmentId: 'MOCK-' + id });
        store.logEvent(id, '[MOCK] Shipment staged with manual box dimensions');
      } else {
        const Chitchats = require('./lib/chitchats');
        const cfg = { clientId: settings.chitchats.clientId, accessToken: settings.chitchats.accessToken, environment: settings.environment === 'live' ? 'live' : 'staging' };
        const payload = Chitchats.buildShipmentPayload(rec.order, updatedPkg, settings, { cheapest: true });
        const created = await Chitchats.createShipment(cfg, payload);
        const ship = created.shipment || created;
        store.upsertOrder({ orderId: id, status: 'staged', shipmentId: ship.id });
        store.logEvent(id, `Shipment ${ship.id} created with manual box ${size_x}x${size_y}x${size_z}cm`);
      }
      return send(res, 200, { ok: true, order: store.getOrder(id) });
    }

    // ---- Loadtest API ----
    if (req.method === 'POST' && pathname === '/api/loadtest/start') {
      const { count, mode, ordersPerMin, durationSecs } = JSON.parse(body || '{}');
      loadtest.start(store.getSettings(), { count: count||50, mode: mode||'rate', ordersPerMin: ordersPerMin||4, durationSecs: durationSecs||70 });
      return send(res, 200, { ok: true, status: loadtest.getStatus() });
    }
    if (req.method === 'POST' && pathname === '/api/loadtest/stop') {
      loadtest.stop();
      return send(res, 200, { ok: true, status: loadtest.getStatus() });
    }
    if (req.method === 'GET' && pathname === '/api/loadtest/status') {
      return send(res, 200, loadtest.getStatus());
    }
    if (req.method === 'POST' && pathname === '/api/loadtest/clear') {
      loadtest.clearSimulated();
      const result = await loadtest.clearAll(store.getSettings());
      return send(res, 200, { ok: true, ...result });
    }

    // ---- Bomb API ----
    if (req.method === 'POST' && pathname === '/api/bomb/arm') {
      const { count = 10 } = JSON.parse(body || '{}');
      bomb.arm(store.getSettings(), count).catch(e => console.error('Bomb arm error:', e.message));
      return send(res, 200, { ok: true, status: bomb.getStatus() });
    }
    if (req.method === 'POST' && pathname === '/api/bomb/fire') {
      bomb.fire(store.getSettings()).catch(e => console.error('Bomb fire error:', e.message));
      return send(res, 200, { ok: true, status: bomb.getStatus() });
    }
    if (req.method === 'GET' && pathname === '/api/bomb/status') {
      return send(res, 200, bomb.getStatus());
    }
    if (req.method === 'POST' && pathname === '/api/bomb/clear') {
      const result = await bomb.clear(store.getSettings());
      return send(res, 200, { ok: true, ...result });
    }

    // ---- Visitors API: send N plain HTTP visits to a URL ----
    if (req.method === 'POST' && pathname === '/api/visitors/send') {
      const { url, count, concurrency, mode } = JSON.parse(body || '{}');
      try {
        const status = visitors.start(url, count, { concurrency, mode });
        return send(res, 200, { ok: true, status });
      } catch (e) {
        return send(res, 400, { error: e.message });
      }
    }
    if (req.method === 'GET' && pathname === '/api/visitors/status') {
      return send(res, 200, visitors.getStatus());
    }
    if (req.method === 'POST' && pathname === '/api/visitors/stop') {
      visitors.stop();
      return send(res, 200, { ok: true, status: visitors.getStatus() });
    }

    // ---- API: sync all WooCommerce processing orders into store ----
    if (req.method === 'POST' && pathname === '/api/sync-all') {
      const result = await poller.syncAll();
      return send(res, 200, { ok: true, ...result });
    }

    // ---- API: clear isNew flags (user has seen the dashboard) ----
    if (req.method === 'POST' && pathname === '/api/orders/mark-seen') {
      store.clearNewFlags();
      return send(res, 200, { ok: true });
    }

    // ---- API: manually change an order's ship status ----
    if (req.method === 'POST' && pathname.match(/^\/api\/order\/[^/]+\/set-status$/)) {
      const id = pathname.split('/')[3];
      const { status } = JSON.parse(body || '{}');
      const allowed = ['received', 'needs_box_size', 'staged', 'awaiting_label', 'label_ready', 'delivered', 'failed', 'refunded'];
      if (!allowed.includes(status)) return send(res, 400, { error: 'bad status' });
      const rec = store.getOrder(id);
      if (!rec) return send(res, 404, { error: 'order not found' });
      store.upsertOrder({ orderId: id, status });
      store.logEvent(id, `Status manually set to ${status}`);
      return send(res, 200, { ok: true, order: store.getOrder(id) });
    }

    // ---- API: remove all orders whose WooCommerce status is not "processing" ----
    // App-only: clears the local ship queue, never touches WooCommerce.
    if (req.method === 'POST' && pathname === '/api/orders/purge-nonprocessing') {
      const all = store.getOrders();
      const keep = all.filter(o => ((o.order && o.order.status) || 'processing') === 'processing');
      const removed = all.length - keep.length;
      store.saveOrders(keep);
      return send(res, 200, { ok: true, removed });
    }

    // ---- API: refund an order ----
    if (req.method === 'POST' && pathname.match(/^\/api\/order\/[^/]+\/refund$/)) {
      const id = pathname.split('/')[3];
      const { amount, reason } = JSON.parse(body || '{}');
      if (!amount) return send(res, 400, { error: 'amount required' });
      const rec = store.getOrder(id);
      if (!rec) return send(res, 404, { error: 'order not found' });
      const settings = store.getSettings();
      const wcId = rec.order.orderId;
      const refundData = await woo.createRefund(settings, wcId, { amount, reason });
      store.upsertOrder({ orderId: id, status: 'refunded' });
      store.logEvent(id, `Refund $${amount} processed${reason ? ' — ' + reason : ''}. WC ref: ${refundData.id}`);
      return send(res, 200, { ok: true, refund: refundData });
    }

    // ---- API: re-deliver existing label ----
    if (req.method === 'POST' && pathname.match(/^\/api\/order\/[^/]+\/redeliver$/)) {
      const id = pathname.split('/')[3];
      const rec = store.getOrder(id);
      if (!rec || !rec.labelFile) return send(res, 400, { error: 'no label' });
      const file = path.join(LABELS, rec.labelFile);
      const buf = fs.readFileSync(file);
      const ext = path.extname(file).slice(1);
      const { deliver } = require('./lib/deliver');
      const order = rec.order; order.pkg = rec.pkg; order.tracking = rec.tracking; order.cost = rec.cost;
      const results = await deliver(order, { file, buf, ext }, store.getSettings());
      store.logEvent(id, 'Re-delivered: ' + results.filter(r => r.ok).map(r => r.channel).join(', '));
      return send(res, 200, { ok: true, results });
    }

    // ---- API: simulate order ----
    if (req.method === 'POST' && pathname === '/api/simulate') {
      const opts = JSON.parse(body || '{}');
      const n = Date.now().toString().slice(-6);
      const fake = woo.normalizeOrder({
        id: 'SIM' + n, number: 'SIM' + n, status: 'processing', total: '79.00', currency: 'CAD',
        billing: { first_name: 'Test', last_name: 'Buyer', email: 'sia@kavalsia.com', phone: '6475107272' },
        shipping: {
          first_name: 'Test', last_name: 'Buyer',
          address_1: opts.address || '123 Queen St W', address_2: 'Unit 4',
          city: opts.city || 'Toronto', state: opts.state || 'ON',
          postcode: opts.postcode || 'M5H 2M9', country: opts.country || 'CA',
        },
        line_items: opts.lineItems || [
          { name: 'Vish Body Candle', sku: 'VISH', quantity: opts.qty || 2, price: '39.50' },
        ],
      });
      const rec = await pipeline.intake(fake, store.getSettings());
      store.upsertOrder({ orderId: fake.orderId, isSimulated: true });
      return send(res, 200, { ok: true, order: store.getOrder(fake.orderId) });
    }

    // ---- API: delete an order from the app (optionally also from WooCommerce) ----
    if (req.method === 'DELETE' && pathname.match(/^\/api\/order\/[^/]+$/)) {
      const id = pathname.split('/')[3];
      const rec = store.getOrder(id);
      if (!rec) return send(res, 404, { error: 'not found' });
      const { query } = url.parse(req.url, true);
      let wcDeleted = false;
      // Only touch WooCommerce when explicitly asked AND it's a real WC order.
      if (query.wc === '1' && !rec.isSimulated && /^\d+$/.test(String(id))) {
        try { wcDeleted = await woo.deleteOrder(store.getSettings(), id); }
        catch (e) { store.logEvent(id, 'WC delete failed: ' + e.message); }
      }
      const list = store.getOrders().filter(o => String(o.orderId) !== String(id));
      store.saveOrders(list);
      return send(res, 200, { ok: true, wcDeleted });
    }

    // ---- Serve label files ----
    if (req.method === 'GET' && pathname.startsWith('/label/')) {
      const file = path.join(LABELS, path.basename(pathname));
      if (!fs.existsSync(file)) return send(res, 404, { error: 'not found' });
      return serveStatic(res, file);
    }

    send(res, 404, { error: 'not found' });
  } catch (e) {
    console.error(e);
    send(res, 500, { error: e.message });
  }
});

// Bootstrap settings from environment variables (reads .env too).
// Only fills in values that are still blank so manual dashboard edits are never overwritten.
function bootstrapSettings() {
  const s = store.getSettings();
  const patch = {};
  const e = process.env;

  if (e.CC_CLIENT_ID && !s.chitchats.clientId)
    patch.chitchats = { ...s.chitchats, clientId: e.CC_CLIENT_ID };
  if (e.CC_ACCESS_TOKEN && !s.chitchats.accessToken)
    patch.chitchats = { ...(patch.chitchats || s.chitchats), accessToken: e.CC_ACCESS_TOKEN };
  if (e.CC_ENV && s.environment !== e.CC_ENV)
    patch.environment = e.CC_ENV;

  if (e.WOO_KEY && !s.woo.consumerKey)
    patch.woo = { ...s.woo, consumerKey: e.WOO_KEY };
  if (e.WOO_SECRET && !s.woo.consumerSecret)
    patch.woo = { ...(patch.woo || s.woo), consumerSecret: e.WOO_SECRET };
  if (e.WOO_URL && s.woo.url !== e.WOO_URL)
    patch.woo = { ...(patch.woo || s.woo), url: e.WOO_URL };

  if (e.BREVO_KEY && !s.delivery.brevo.apiKey)
    patch.delivery = { ...s.delivery, brevo: { ...s.delivery.brevo, apiKey: e.BREVO_KEY, enabled: true } };
  if (e.BREVO_TO) patch.delivery = { ...(patch.delivery || s.delivery), brevo: { ...((patch.delivery || s.delivery).brevo), to: e.BREVO_TO } };

  if (e.RETURN_ADDRESS) {
    try {
      const ra = JSON.parse(e.RETURN_ADDRESS);
      if (!s.returnAddress.address_1) patch.returnAddress = { ...s.returnAddress, ...ra };
    } catch {}
  }

  if (Object.keys(patch).length) {
    store.saveSettings(patch);
    console.log('  Settings bootstrapped from environment variables.');
  }
}

server.listen(PORT, () => {
  bootstrapSettings();
  const s = store.getSettings();
  const keys = vapid.loadKeys(); // ensure keys exist on startup
  console.log(`\n  ChitChats Auto  ->  http://localhost:${PORT}`);
  console.log(`  Mode: ${s.mode}   Environment: ${s.environment}${pipeline.isMock(s) ? ' (MOCK)' : ''}`);
  console.log(`  VAPID public key: ${keys.publicKeyBase64url.slice(0, 20)}...`);
  console.log(`  Webhook: POST http://localhost:${PORT}/webhook/woo\n`);
  // Start the daily poller
  if (s.mode !== 'off') poller.schedule(s);
  // Pull all existing WC processing orders on startup
  poller.syncAll().catch(e => console.warn('Startup sync failed:', e.message));
});
