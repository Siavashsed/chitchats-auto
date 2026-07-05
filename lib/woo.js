// WooCommerce order normalization + webhook signature verification.
const crypto = require('crypto');

// Test orders come from the Load Test / Bomb tools. They are tagged in
// WooCommerce with a meta marker and use a reserved email domain. These
// orders must NEVER create a ChitChats shipment or buy postage.
const TEST_META_KEYS = ['_chitchats_loadtest', '_chitchats_bomb'];
const TEST_EMAIL_DOMAINS = ['@example-loadtest.com', '@bomb-test.com'];

// True for a normalized order (or any object carrying isTest / an email) that
// originated from the Load Test / Bomb path.
function isTestOrder(order) {
  if (!order) return false;
  if (order.isTest) return true;
  const email = String(order.customerEmail || (order.shipping && order.shipping.email) || '').toLowerCase();
  return TEST_EMAIL_DOMAINS.some(d => email.endsWith(d));
}

// WooCommerce signs webhooks as base64( HMAC-SHA256( rawBody, secret ) )
// in the X-WC-Webhook-Signature header.
function verifySignature(rawBody, signature, secret) {
  if (!secret) return true; // not configured -> skip (dev / simulate)
  if (!signature) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody, 'utf8').digest('base64');
  try {
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
  } catch {
    return false;
  }
}

const PROV = {
  'ALBERTA': 'AB', 'BRITISH COLUMBIA': 'BC', 'MANITOBA': 'MB', 'NEW BRUNSWICK': 'NB',
  'NEWFOUNDLAND AND LABRADOR': 'NL', 'NORTHWEST TERRITORIES': 'NT', 'NOVA SCOTIA': 'NS',
  'NUNAVUT': 'NU', 'ONTARIO': 'ON', 'PRINCE EDWARD ISLAND': 'PE', 'QUEBEC': 'QC',
  'SASKATCHEWAN': 'SK', 'YUKON': 'YT',
};

function provinceCode(state) {
  if (!state) return '';
  const s = String(state).trim();
  if (s.length === 2) return s.toUpperCase();
  return PROV[s.toUpperCase()] || s.toUpperCase();
}

// Accepts a raw WooCommerce order object (webhook or REST) -> internal shape.
function normalizeOrder(o) {
  const ship = o.shipping && o.shipping.address_1 ? o.shipping : o.billing || {};
  const bill = o.billing || {};
  const name = `${ship.first_name || bill.first_name || ''} ${ship.last_name || bill.last_name || ''}`.trim();

  const lineItems = (o.line_items || []).map(li => ({
    name: li.name,
    sku: li.sku || '',
    quantity: Number(li.quantity || 1),
    price: Number(li.price || (Number(li.total || 0) / Math.max(1, Number(li.quantity || 1)))),
    productId: li.product_id,
  }));

  // Detect Load Test / Bomb orders here, while the raw meta_data is still
  // available — it is not carried into the normalized shape below.
  const meta = Array.isArray(o.meta_data) ? o.meta_data : [];
  const billEmail = String(bill.email || '').toLowerCase();
  const isTest = meta.some(m => TEST_META_KEYS.includes(m.key))
    || TEST_EMAIL_DOMAINS.some(d => billEmail.endsWith(d));

  return {
    orderId: o.id || o.number,
    number: o.number || o.id,
    status: o.status,
    isTest,
    createdAt: o.date_created || o.date_created_gmt || null,
    value: Number(o.total || 0) || lineItems.reduce((s, li) => s + li.price * li.quantity, 0),
    currency: (o.currency || 'CAD').toLowerCase(),
    description: lineItems.map(li => li.name).join(', ').slice(0, 200),
    customerEmail: bill.email || '',
    shipping: {
      name: name || 'Customer',
      address_1: ship.address_1 || '',
      address_2: ship.address_2 || '',
      city: ship.city || '',
      province_code: provinceCode(ship.state),
      postal_code: (ship.postcode || '').toUpperCase(),
      country_code: (ship.country || 'CA').toUpperCase(),
      phone: ship.phone || bill.phone || '',
      email: bill.email || '',
    },
    lineItems,
  };
}

// Optional: pull a single order from the WooCommerce REST API (verification / re-fetch).
async function fetchOrder(store, orderId) {
  if (!store || !store.url || !store.consumerKey || !store.consumerSecret) {
    throw new Error('WooCommerce store not configured');
  }
  const base = store.url.replace(/\/+$/, '');
  const auth = Buffer.from(`${store.consumerKey}:${store.consumerSecret}`).toString('base64');
  const res = await fetch(`${base}/wp-json/wc/v3/orders/${orderId}`, {
    headers: { 'Authorization': `Basic ${auth}` },
  });
  if (!res.ok) throw new Error(`WooCommerce order fetch failed: HTTP ${res.status}`);
  return res.json();
}

// Fetch all WooCommerce orders (paginated, no date filter).
async function fetchAllOrders(settings, statuses = ['processing']) {
  const s = settings.woo;
  if (!s || !s.url || !s.consumerKey || !s.consumerSecret) return [];
  const base = s.url.replace(/\/+$/, '');
  const auth = Buffer.from(`${s.consumerKey}:${s.consumerSecret}`).toString('base64');
  const all = [];
  let page = 1;
  while (true) {
    const params = new URLSearchParams({
      status: statuses.join(','), per_page: '100', page: String(page), orderby: 'date', order: 'desc',
    });
    const res = await fetch(`${base}/wp-json/wc/v3/orders?${params}`, {
      headers: { Authorization: `Basic ${auth}` },
    });
    if (!res.ok) throw new Error(`WooCommerce sync failed: HTTP ${res.status}`);
    const batch = await res.json();
    if (!batch.length) break;
    all.push(...batch);
    if (batch.length < 100) break;
    page++;
  }
  return all;
}

// Create a WooCommerce refund and mark the order as refunded.
async function createRefund(settings, wcOrderId, { amount, reason = '' }) {
  const s = settings.woo;
  if (!s || !s.url || !s.consumerKey || !s.consumerSecret) throw new Error('WooCommerce not configured');
  const base = s.url.replace(/\/+$/, '');
  const auth = Buffer.from(`${s.consumerKey}:${s.consumerSecret}`).toString('base64');
  const headers = { Authorization: `Basic ${auth}`, 'Content-Type': 'application/json' };

  const refundRes = await fetch(`${base}/wp-json/wc/v3/orders/${wcOrderId}/refunds`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ amount: String(amount), reason, api_refund: false }),
  });
  if (!refundRes.ok) {
    const t = await refundRes.text();
    throw new Error(`WooCommerce refund failed: HTTP ${refundRes.status}: ${t.slice(0, 200)}`);
  }
  const refundData = await refundRes.json();

  // Mark WC order status as refunded
  await fetch(`${base}/wp-json/wc/v3/orders/${wcOrderId}`, {
    method: 'PUT', headers,
    body: JSON.stringify({ status: 'refunded' }),
  });

  return refundData;
}

// Add a private note to a WooCommerce order. Used to mark an order as
// "label purchased" so the daily auto-buy cron (run-labels.js) skips it and
// never buys a second label for an order already handled in the dashboard.
async function addOrderNote(settings, wcOrderId, note) {
  const s = settings.woo;
  if (!s || !s.url || !s.consumerKey || !s.consumerSecret) throw new Error('WooCommerce not configured');
  const base = s.url.replace(/\/+$/, '');
  const auth = Buffer.from(`${s.consumerKey}:${s.consumerSecret}`).toString('base64');
  const res = await fetch(`${base}/wp-json/wc/v3/orders/${wcOrderId}/notes`, {
    method: 'POST',
    headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ note, customer_note: false }),
  });
  if (!res.ok) throw new Error(`WooCommerce note failed: HTTP ${res.status}`);
  return res.json();
}

// Permanently delete a WooCommerce order (force=true bypasses trash).
async function deleteOrder(settings, wcOrderId) {
  const s = settings.woo;
  if (!s || !s.url || !s.consumerKey || !s.consumerSecret) throw new Error('WooCommerce not configured');
  const base = s.url.replace(/\/+$/, '');
  const auth = Buffer.from(`${s.consumerKey}:${s.consumerSecret}`).toString('base64');
  const res = await fetch(`${base}/wp-json/wc/v3/orders/${wcOrderId}?force=true`, {
    method: 'DELETE', headers: { Authorization: `Basic ${auth}` },
  });
  if (!res.ok) throw new Error(`WooCommerce delete failed: HTTP ${res.status}`);
  return true;
}

module.exports = { verifySignature, normalizeOrder, isTestOrder, fetchOrder, fetchAllOrders, createRefund, addOrderNote, deleteOrder, provinceCode };
