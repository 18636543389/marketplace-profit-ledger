// Platform cancellation is an order lifecycle fact. A refund or a return alone
// does not establish it, and a cancellation request can still be withdrawn.
const cancelledStatuses = new Set([
  'cancel','canceled','cancelled','canceled_by_client','cancelled_by_client',
  'declined_by_client','cancel_carrier','cancelled_before_processing','cancelled_in_processing',
  'cancelled_in_delivery','canceled_in_delivery',
]);
export function isCancelledOrder(order,platform) {
  if (!order) return false;
  if (order.cancelledOrder === true || order.cancelledBeforeShipment === true) return true;
  const state=String(order.orderStatus || order.status || '').trim().toLowerCase();
  if (cancelledStatuses.has(state)) return true;
  if (platform==='wb' || order.marketplaceStatus) {
    if (state==='delivered' || state==='sold') return false;
    const statuses=order.marketplaceStatus || order;
    return order.isCancel===true || [statuses.wbStatus,statuses.supplierStatus].some(status=>cancelledStatuses.has(String(status||'').toLowerCase()));
  }
  return false;
}
