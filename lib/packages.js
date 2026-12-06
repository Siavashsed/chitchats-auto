// Dalmend box rules:
//   1-4 items -> 24 x 21 x (11 x items) cm, stacked
//   5+ items  -> needsBoxSize: true  (always ask before buying)
//
// Weight: ChitChats has item weights configured; we pass a per-item default
// so the API is happy. Adjust DEFAULT_ITEM_GRAMS if needed.

const DEFAULT_ITEM_GRAMS = 500; // grams per item (rough default for postage calc)
const TARE_GRAMS = 150;         // box + padding + card
const MAX_STACK = 4;            // above this, ask for a box size

function computePackage(order) {
  const items = order.lineItems || [];
  let totalQty = 0;
  const names = [];
  for (const it of items) {
    const qty = Number(it.quantity || 1);
    totalQty += qty;
    names.push(`${qty}x ${it.name}`);
  }
  if (totalQty === 0) totalQty = 1;

  const summary = names.join(', ');
  const weight = Math.max(1, totalQty * DEFAULT_ITEM_GRAMS + TARE_GRAMS);

  // Stacking rule: same 24x21 footprint, 11 cm of height per candle.
  // 1 = 24x21x11, 2 = 24x21x22, 3 = 24x21x33 (order 37822), 4 = 24x21x44.
  if (totalQty <= MAX_STACK) {
    return {
      boxName: `${totalQty} item${totalQty > 1 ? 's stacked' : ''} (24x21x${11 * totalQty})`,
      package_type: 'parcel',
      weight, weight_unit: 'g',
      size_unit: 'cm',
      size_x: 24, size_y: 21, size_z: 11 * totalQty,
      description: totalQty > 1 ? 'Scented wax melts (home fragrance, no wick)' : 'Scented wax melt (home fragrance, no wick)',
      totalQty, summary,
      needsBoxSize: false,
    };
  }

  // More than MAX_STACK: flag for manual box size input before buying
  return {
    boxName: `${totalQty} items — box size needed`,
    package_type: 'parcel',
    weight, weight_unit: 'g',
    size_unit: 'cm',
    size_x: 0, size_y: 0, size_z: 0,
    description: 'Scented wax melts (home fragrance, no wick)',
    totalQty, summary,
    needsBoxSize: true,
  };
}

// Legacy compat: some callers pass (order, rules) — rules ignored now
function computePackageCompat(order, _rules) {
  return computePackage(order);
}

const DEFAULT_RULES = {}; // kept for import compat

module.exports = { computePackage, computePackageCompat, DEFAULT_RULES };
