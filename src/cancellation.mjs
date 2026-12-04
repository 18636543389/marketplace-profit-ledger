const ozonShipped = new Set(['delivering','delivered','returned','cancelled_in_delivery']);
const wbHandover = new Set(['sold','canceled_by_client','buyout','return','returnDefective']);
const yandexShipped = new Set(['DELIVERY','PICKUP','DELIVERED','RETURNED','PARTIALLY_RETURNED','CANCELLED_IN_DELIVERY']);

function hasOzonShipment(order) {
  return order?.ozonShipmentObserved === true || order?.ozonCancelledAfterShip === true || ozonShipped.has(order?.status);
}

export function ozonShipmentFields(posting) {
  const evidence = {};
  const flag = posting?.cancellation?.cancelled_after_ship;
  if (posting.status === 'cancelled' && typeof flag === 'boolean') evidence.ozonCancelledAfterShip = flag;
  if (ozonShipped.has(posting.status) || (typeof posting.delivering_date === 'string' && /^[2-9]\d{3}-/.test(posting.delivering_date) && Number.isFinite(Date.parse(posting.delivering_date)))) evidence.ozonShipmentObserved = true;
  return evidence;
}

export function mergeOzonShipment(old, order) {
  if (!old) return order;
  let merged = order;
  if (order.status === 'cancelled' && old.status === 'cancelled' && order.ozonCancelledAfterShip == null && typeof old.ozonCancelledAfterShip === 'boolean') merged = {...order,ozonCancelledAfterShip:old.ozonCancelledAfterShip};
  if (hasOzonShipment(old) && !merged.ozonShipmentObserved) merged = {...merged,ozonShipmentObserved:true};
  return merged;
}

export function mergeYandexShipment(old, order) {
  return old?.yandexShipmentObserved || yandexShipped.has(old?.status) ? {...order,yandexShipmentObserved:true} : order;
}

export function wbShipmentObserved(order) {
  const market=order?.marketplaceStatus;
  return order?.wbShipmentObserved === true || ['delivered','returned','delivering'].includes(order?.status) ||
    wbHandover.has(market?.wbStatus) || wbHandover.has(order?.wbStatus) || ['complete','deliver'].includes(market?.supplierStatus);
}

export function isCancelledBeforeShipment(order) {
  if (!order) return false;
  if (order.deliverySchema === 'YANDEX' || order.orderDateSource?.startsWith('yandex.')) {
    if (order.yandexShipmentObserved || yandexShipped.has(order.status)) return false;
    return ['CANCELLED_BEFORE_PROCESSING','CANCELLED_IN_PROCESSING'].includes(order.status) ||
      (order.status === 'CANCELLED' && ['USER_NOT_PAID','RESERVATION_EXPIRED'].includes(order.yandexSubstatus));
  }
  if (order.status !== 'cancelled') return false;
  if (order.orderDateSource?.startsWith('wb.') || order.marketplaceStatus) {
    if (wbShipmentObserved(order)) return false;
    const market=order.marketplaceStatus;
    return market?.wbStatus === 'declined_by_client' || market?.supplierStatus === 'cancel';
  }
  return order.ozonCancelledAfterShip === false && !hasOzonShipment(order);
}
