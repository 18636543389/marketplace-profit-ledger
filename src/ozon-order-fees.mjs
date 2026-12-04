// A two-part acquiring reference identifies a buyer order, which may be split
// into several postings. Keep the source line intact when the owner is unclear.
export function attributeOzonAcquiringFees(entries, orders) {
  const buyers = new Map();
  for (const order of orders) {
    const posting = String(order.postingNumber || '');
    const buyer = order.ozonOrderNumber;
    const prefix = /^(\d+-\d+)-\d+$/.exec(posting)?.[1];
    // Legacy postings without an official buyer number can block a false unique
    // match. The shape of a posting number alone never authorizes assignment.
    for (const key of new Set([buyer, prefix].filter(Boolean))) {
      if (!buyers.has(key)) buyers.set(key, []);
      buyers.get(key).push(order);
    }
  }
  return entries.map(entry => {
    if (entry.postingNumber || entry.category !== 'other' || !/^1\s*:/.test(entry.rawType || '') ||
        !/^\d+-\d+$/.test(entry.originalUnitNumber || '') || !entry.sku) return entry;
    const candidates = buyers.get(entry.originalUnitNumber);
    if (!candidates?.length || candidates.some(order =>
      order.ozonOrderNumberConflict || order.ozonOrderNumber !== entry.originalUnitNumber ||
      !order.postingNumber || !Array.isArray(order.products) || !order.products.length ||
      order.products.some(product => !String(product?.sku ?? '').trim()))) return entry;
    const matches=candidates.filter(order=>order.products.some(product=>String(product.sku)===String(entry.sku)));
    if (matches.length !== 1) return entry;
    const [order] = matches;
    return { ...entry, postingNumber: order.postingNumber, attributionSource: 'ozon.order_number+sku' };
  });
}
