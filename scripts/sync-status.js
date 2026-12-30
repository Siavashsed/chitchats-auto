#!/usr/bin/env node
// Copies each parcel's real ChitChats status onto its WooCommerce order as a PRIVATE note.
// The Track Your Order page on dalmend.com reads the newest one (dalmend-site fixes/track-1229/tpl/tracking.php).
//   [ChitChats Auto] Parcel <id>: label|sent|delivered|problem. Tracking: <number>.
// "First check." at the end = we did not see the change happen, so the page shows no date.
// A note, not an order edit: an edit would fire the order.updated webhooks. Writes only when something changed.
// Never buys anything, never changes an order status, never emails. DRY=1 prints and writes nothing.
const Chitchats = require('../lib/chitchats');

const CC = { clientId: process.env.CC_CLIENT_ID || '', accessToken: process.env.CC_ACCESS_TOKEN || '', environment: process.env.CC_ENV || 'live' };
const WOO = (process.env.WOO_URL || 'https://dalmend.com').replace(/\/+$/, '') + '/wp-json/wc/v3';
const AUTH = 'Basic ' + Buffer.from(`${process.env.WOO_KEY}:${process.env.WOO_SECRET}`).toString('base64');
const DRY = process.env.DRY === '1';
const DAYS = 90;

const STAGE = {
  ready: 'label',
  received: 'sent', inducted: 'sent', released: 'sent', in_transit: 'sent',
  delivered: 'delivered',
  exception: 'problem', delivery_exception: 'problem',
};
// No parcel to follow. Anything in neither list is reported, never guessed.
const IGNORE = new Set(['pending', 'postage_requested', 'postage_purchase_failed', 'postage_expired', 'canceled', 'cancelled', 'voided',
  'refund_requested', 'refund_approved', 'refunded']);
const NOTE = /^\[ChitChats Auto\] Parcel ([A-Z0-9]+): (\w+)\. Tracking: ([A-Z0-9]*)\./;

// Newest usable parcel per order.
function pickParcels(list, now = Date.now()) {
  const best = new Map();
  for (const s of list) {
    if (!/^\d+$/.test(String(s.order_id || ''))) continue;
    if (now - Date.parse(s.created_at) > DAYS * 86400000) continue;
    if (!STAGE[s.status]) {
      if (!IGNORE.has(s.status)) console.log(`::warning::Order ${s.order_id}: unknown ChitChats status "${s.status}", not shown on the track page`);
      continue;
    }
    const old = best.get(String(s.order_id));
    if (!old || Date.parse(s.created_at) > Date.parse(old.created_at)) best.set(String(s.order_id), s);
  }
  return best;
}

// The note to add, or null when the newest parcel note already says it. notes = newest first.
function nextNote(ship, notes) {
  const stage = STAGE[ship.status];
  const num = String(ship.carrier_tracking_code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const last = notes.map(n => NOTE.exec(n.note || '')).find(Boolean);
  if (last && last[1] === ship.id && last[2] === stage && last[3] === num) return null;
  const seen = last && last[1] === ship.id && last[2] !== stage; // we watched it change
  return `[ChitChats Auto] Parcel ${ship.id}: ${stage}. Tracking: ${num}.${seen ? '' : ' First check.'}`;
}

async function woo(path, body) {
  const res = await fetch(WOO + path, { method: body ? 'POST' : 'GET', headers: { Authorization: AUTH, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  if (!res.ok) throw new Error(`WooCommerce ${path} -> HTTP ${res.status}`);
  return res.json();
}

async function main() {
  if (!CC.clientId || !CC.accessToken || !process.env.WOO_KEY) throw new Error('Missing ChitChats or WooCommerce keys');
  const res = await fetch(`${Chitchats.baseUrl(CC)}/shipments?limit=500`, { headers: { Authorization: CC.accessToken } });
  if (!res.ok) throw new Error(`ChitChats shipment list -> HTTP ${res.status}`);
  const parcels = pickParcels((await res.json()).map(x => x.shipment || x));
  console.log(`${parcels.size} parcels from the last ${DAYS} days${DRY ? ' (dry run)' : ''}`);
  let failed = 0;
  for (const [order, ship] of parcels) {
    try {
      const notes = (await woo(`/orders/${order}/notes`)).sort((a, b) => b.id - a.id);
      const note = nextNote(ship, notes);
      if (note && !DRY) await woo(`/orders/${order}/notes`, { note, customer_note: false });
      console.log(`  Order ${order}: ${STAGE[ship.status]}${note ? (DRY ? ', would write' : ', written') : ', no change'}`);
    } catch (e) { failed++; console.log(`::warning::Order ${order}: ${e.message}`); }
  }
  if (failed) process.exitCode = 1;
}

module.exports = { pickParcels, nextNote };
if (require.main === module) main().catch(e => { console.error('Fatal:', e.message); process.exit(1); });
