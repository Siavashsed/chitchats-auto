// Orchestration: order -> package -> shipment -> (stage | auto-buy) -> label -> deliver.
const fs = require('fs');
const path = require('path');
const Chitchats = require('./chitchats');
const { isTestOrder } = require('./woo');
const { computePackage } = require('./packages');
// computePackage now takes only (order) — packaging rules baked in
const { downloadLabel, deliver, LABELS } = require('./deliver');
const store = require('./store');

function isMock(settings) {
  return settings.environment === 'mock'
    || !settings.chitchats || !settings.chitchats.clientId || !settings.chitchats.accessToken;
}

// A tiny valid 1x1 PNG, scaled label placeholder for offline demos.
function mockLabelPng(order) {
  // Minimal but real PNG (red dot). Good enough to prove the delivery path.
  const b64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  return Buffer.from(b64, 'base64');
}

function cfgFor(settings) {
  return {
    clientId: settings.chitchats.clientId,
    accessToken: settings.chitchats.accessToken,
    environment: settings.environment === 'live' ? 'live' : 'staging',
  };
}

// Step 1: receive an order, compute package, create (stage) a shipment.
// Does NOT buy postage. Returns the order record.
async function intake(order, settings) {
  const pkg = computePackage(order);
  order.pkg = pkg;

  const test = isTestOrder(order);

  // 3+ items: always stage and wait for box size input — never auto-buy
  const status = pkg.needsBoxSize ? 'needs_box_size' : 'received';
  store.upsertOrder({
    orderId: order.orderId,
    number: order.number,
    order,
    pkg,
    status,
    isTest: test,
    mode: settings.mode,
    events: [{ at: new Date().toISOString(), message: `Order received - ${pkg.summary} -> ${pkg.boxName}${pkg.needsBoxSize ? ' (box size needed)' : ` (${pkg.weight}g)`}` }],
  });

  // Test orders (Load Test / Bomb) stay as plain received orders. They never
  // create a ChitChats shipment or buy postage, no matter the mode.
  if (test) {
    store.logEvent(order.orderId, 'Test order (Load Test / Bomb) — not sent to ChitChats.');
    return store.getOrder(order.orderId);
  }

  if (pkg.needsBoxSize) {
    store.logEvent(order.orderId, `${pkg.totalQty} items — enter box dimensions before buying`);
    return store.getOrder(order.orderId);
  }

  if (settings.mode === 'off') {
    store.logEvent(order.orderId, 'Automation OFF - left as received');
    return store.getOrder(order.orderId);
  }

  // Create shipment (staged with cheapest rate requested)
  await stageShipment(order, pkg, settings);

  // Auto mode -> immediately buy
  if (settings.mode === 'auto') {
    return buyAndDeliver(order.orderId, settings);
  }
  return store.getOrder(order.orderId);
}

// Create a ChitChats shipment for an order and mark it 'staged' with the
// cheapest rate. Shared by intake() (automatic) and stageOrder() (per-order
// button). Does NOT buy postage. Assumes the caller has already confirmed the
// order is not a test order and does not need a box size.
async function stageShipment(order, pkg, settings) {
  if (isMock(settings)) {
    const rates = [
      { postage_type: 'chit_chats_canada_tracked', payment_amount: '8.49', payment_currency: 'cad' },
      { postage_type: 'usps_first', payment_amount: '12.10', payment_currency: 'cad' },
    ];
    store.upsertOrder({
      orderId: order.orderId, status: 'staged', shipmentId: 'MOCK-' + order.orderId,
      rates, chosenRate: rates[0],
    });
    store.logEvent(order.orderId, `[MOCK] Shipment staged, cheapest ${rates[0].payment_amount} ${rates[0].payment_currency}`);
  } else {
    const cfg = cfgFor(settings);
    const payload = Chitchats.buildShipmentPayload(order, pkg, settings, { cheapest: true });
    const created = await Chitchats.createShipment(cfg, payload);
    const ship = created.shipment || created;
    store.upsertOrder({
      orderId: order.orderId, status: 'staged',
      shipmentId: ship.id, rates: ship.rates || [], chosenRate: pickCheapest(ship.rates),
    });
    store.logEvent(order.orderId, `Shipment ${ship.id} staged on ${cfg.environment}`);
  }
  return store.getOrder(order.orderId);
}

// Per-order staging: take a stored 'received' order and create its ChitChats
// shipment on demand (the "Stage in ChitChats" button). Refuses test orders
// and orders still missing a box size.
async function stageOrder(orderId, settings) {
  const rec = store.getOrder(orderId);
  if (!rec) throw new Error('Order not found: ' + orderId);
  if (rec.isTest || isTestOrder(rec.order || {})) {
    throw new Error('Test order — will not create a ChitChats shipment.');
  }
  if (rec.status === 'staged' && rec.shipmentId) return rec; // already staged
  const pkg = rec.pkg || computePackage(rec.order);
  if (pkg.needsBoxSize) throw new Error('Enter the box size before staging this order.');
  const order = { ...rec.order, pkg };
  return stageShipment(order, pkg, settings);
}

function pickCheapest(rates) {
  if (!Array.isArray(rates) || !rates.length) return null;
  return [...rates].sort((a, b) =>
    parseFloat(a.payment_amount || a.amount || 0) - parseFloat(b.payment_amount || b.amount || 0))[0];
}

// Step 2: buy postage + fetch label + deliver. SPENDS MONEY (unless mock).
async function buyAndDeliver(orderId, settings, postageType) {
  let rec = store.getOrder(orderId);
  if (!rec) throw new Error('Order not found: ' + orderId);
  if (rec.isTest || isTestOrder(rec.order || {})) {
    throw new Error('Test order — refusing to buy postage in ChitChats.');
  }

  // One-click buy: if the order was never staged (e.g. it came in via Sync or
  // arrived while automation was off), create its ChitChats shipment now so a
  // single tap goes received -> shipment -> bought label.
  if (!rec.shipmentId) {
    const pkg = rec.pkg || computePackage(rec.order);
    if (pkg.needsBoxSize) throw new Error('Enter the box size before buying this order.');
    await stageShipment({ ...rec.order, pkg }, pkg, settings);
    rec = store.getOrder(orderId);
  }

  const order = rec.order;
  order.pkg = rec.pkg;

  store.upsertOrder({ orderId, status: 'buying' });

  let label;
  if (isMock(settings)) {
    const buf = mockLabelPng(order);
    const file = path.join(LABELS, `label_${order.number}.png`);
    fs.writeFileSync(file, buf);
    label = { file, buf, ext: 'png' };
    order.tracking = 'MOCK1234567890';
    order.cost = (rec.chosenRate && rec.chosenRate.payment_amount) ? `$${rec.chosenRate.payment_amount}` : '$8.49';
    store.upsertOrder({ orderId, tracking: order.tracking, cost: order.cost, status: 'label_ready', labelFile: path.basename(file) });
    store.logEvent(orderId, `[MOCK] Postage bought (${order.cost}), label generated`);
  } else {
    const cfg = cfgFor(settings);
    // Idempotency guard: if postage was already bought (e.g. a previous click
    // timed out while Chit Chats was still processing), DO NOT buy again —
    // just fetch the existing label. This prevents double-charging.
    let pre = await Chitchats.getShipment(cfg, rec.shipmentId);
    let ship = pre.shipment || pre;
    if (ship.status !== 'ready') {
      await Chitchats.buyPostage(cfg, rec.shipmentId, postageType || (rec.chosenRate && rec.chosenRate.postage_type));
      store.logEvent(orderId, `Buy requested for shipment ${rec.shipmentId}, polling...`);
      // Chit Chats can take >30s to finish purchasing postage; poll up to ~2.5 min.
      const final = await Chitchats.waitUntilReady(cfg, rec.shipmentId, { tries: 50, delayMs: 3000 });
      ship = final.shipment || final;
    } else {
      store.logEvent(orderId, `Shipment ${rec.shipmentId} already purchased — fetching existing label (no re-charge)`);
    }
    if (ship.status === 'postage_purchase_failed') {
      store.upsertOrder({ orderId, status: 'failed' });
      store.logEvent(orderId, 'Postage purchase FAILED');
      throw new Error('Postage purchase failed');
    }
    // Still not ready after polling: postage may have been bought but the label
    // isn't generated yet. Keep the order recoverable instead of throwing on a
    // null label URL — the next Buy click will hit the idempotent path above.
    if (ship.status !== 'ready') {
      store.upsertOrder({ orderId, status: 'awaiting_label', shipmentId: rec.shipmentId });
      store.logEvent(orderId, `Label still processing at Chit Chats (status: ${ship.status}). Tap Buy again in ~1 min to fetch it — you will NOT be charged twice.`);
      throw new Error('Label still processing at Chit Chats. Tap Buy again in ~1 min to fetch it (you will NOT be charged twice).');
    }
    order.tracking = ship.carrier_tracking_code || ship.tracking_number || '';
    order.cost = ship.payment_amount ? `$${ship.payment_amount}` : '';
    const url = ship.postage_label_png_url || ship.postage_label_pdf_url;
    label = await downloadLabel(url, order.number);
    store.upsertOrder({
      orderId, status: 'label_ready', tracking: order.tracking, cost: order.cost,
      labelFile: path.basename(label.file), trackingUrl: ship.tracking_url || '',
    });
    store.logEvent(orderId, `Label ready (${order.cost}), tracking ${order.tracking}`);

    // Mark the WooCommerce order so the daily auto-buy cron (run-labels.js)
    // sees it as already handled and never buys a second label for it.
    if (!rec.isSimulated && /^\d+$/.test(String(orderId))) {
      try {
        const { addOrderNote } = require('./woo');
        await addOrderNote(settings, orderId, `[ChitChats Auto] Shipping label purchased. Tracking: ${order.tracking}. Cost: ${order.cost}.`);
        store.logEvent(orderId, 'Marked in WooCommerce so the daily cron will not re-buy.');
      } catch (e) {
        store.logEvent(orderId, `Could not mark WooCommerce order (cron dedup): ${e.message}`);
      }
    }
  }

  // Deliver
  order.tracking = order.tracking; order.cost = order.cost;
  const results = await deliver(order, label, settings);
  const okChannels = results.filter(r => r.ok).map(r => r.channel).join(', ');
  store.upsertOrder({ orderId, status: 'delivered', delivery: results });
  store.logEvent(orderId, `Delivered via: ${okChannels}`);
  results.filter(r => !r.ok).forEach(r => store.logEvent(orderId, `Delivery FAILED (${r.channel}): ${r.detail}`));
  return store.getOrder(orderId);
}

module.exports = { intake, stageOrder, stageShipment, buyAndDeliver, isMock, pickCheapest };
