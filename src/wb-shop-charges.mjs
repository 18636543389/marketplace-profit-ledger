// WB assigns an Srid even to some shop-wide charges. Its settlement guide
// identifies storage and non-itemized deductions as charges on the billing date.
const deductions = new Set(['удержание', 'удержания', '扣款']);

export function wbAccountingEntry(entry) {
  if (!entry.postingNumber || (entry.sku && String(entry.sku) !== '0')) return entry;
  const deduction = ['deduction', 'additionalPayment'].includes(entry.sourceField)
    && deductions.has(String(entry.platformOperationName ?? '').trim().toLowerCase());
  if (entry.sourceField !== 'paidStorage' && !deduction) return entry;
  return {...entry, originalUnitNumber: entry.originalUnitNumber || entry.postingNumber, postingNumber: '', orderDate: null};
}

export function wbAccountingOrders(orders, entries) {
  if (!orders.some(order => order.orderDateSource === 'wb.finance.orderDt' && !order.products?.length)) return orders;
  const chargeIds = new Set(), orderIds = new Set();
  for (const entry of entries) {
    if (entry.postingNumber) orderIds.add(entry.postingNumber);
    else if (entry.originalUnitNumber) chargeIds.add(entry.originalUnitNumber);
  }
  return orders.filter(order => order.orderDateSource !== 'wb.finance.orderDt' || order.products?.length ||
    !chargeIds.has(order.postingNumber) || orderIds.has(order.postingNumber));
}
