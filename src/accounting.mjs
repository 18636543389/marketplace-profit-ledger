/**
 * Accounting of Ozon accruals in a selected accounting period, in RUB.
 *
 * An entry is one financial leaf, never both a subtotal and its children.
 * A sale entry's quantity is the quantity sold by THAT entry. Service rows
 * must not repeat sales quantities as additional sale entries.
 * Amounts keep their API signs. Monetary arithmetic uses integer kopecks.
 * Purchase cost always prefers the explicitly supplied order date and falls
 * back to the sale accrual date only when order metadata lacks that date.
 * Order dates are never inferred here.
 * Refunds do not automatically restore inventory or reverse purchase cost.
 * Explicit settlement adjustments retain their signs in net accruals but are
 * excluded from operating accruals and profit. Unknown types stay included.
 * Missing SKU purchase costs are omitted from estimated profit at the user's
 * request, with explicit flags and SKU lists. They are never recorded as zero
 * cost inputs. Missing quantities for priced items still block.
 * This is period accrual profit, not a posting's complete lifetime profit.
 */

import {orderFinanceView} from './order-finance-report.mjs';
import {isCancelledBeforeShipment} from './cancellation.mjs';
import {isCancelledOrder} from './order-cancellation.mjs';
import {attachOzonOrderPricing,attachOzonSalesReconciliation,markOzonRebookedSales,ozonDiscountCutover,ozonDiscountOrderTime} from './ozon-order-pricing.mjs';
import {projectOrderDate,validateOrderTimeZone} from './order-calendar.mjs';
import {paymentRegisterView} from './yandex-payment-register.mjs';
import {yandexOrderEstimate} from './yandex-order-estimate.mjs';
import {createExpenseDetailBuilder,attachExpenseEntries} from './expense-details.mjs';
import {wbReportProductPrice} from './wb.mjs';
import {attributeOzonAcquiringFees} from './ozon-order-fees.mjs';
import {sellerMarket} from './shop-market.mjs';
const FIELDS = ['sales', 'refunds', 'commission', 'logistics', 'other', 'settlement'];
const CATEGORY_FIELD = { sale: 'sales', refund: 'refunds', commission: 'commission', logistics: 'logistics', other: 'other', settlement: 'settlement' };
const CATEGORY_NAMES = { sales: '销售入账', refunds: '退款调整', commission: '平台佣金', logistics: '物流费用', other: '其他入账', settlement: '资金结算调整' };
const ZERO = () => Object.fromEntries(FIELDS.map(key => [key, 0n]));
export const DEFAULT_RUB_PER_CNY = 10;

function decimal(value, label) {
  if (typeof value !== 'number' && typeof value !== 'string') throw new Error(`${label}必须是有效数字`);
  if (typeof value === 'number' && !Number.isFinite(value)) throw new Error(`${label}必须是有限数字`);
  const input = String(value).trim();
  const match = /^([+-]?)(\d+)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(input);
  if (!match || input.length > 100) throw new Error(`${label}不是有效数字`);
  const exponent = Number(match[4] || 0) - (match[3]?.length || 0);
  if (Math.abs(exponent) > 30) throw new Error(`${label}超出支持精度`);
  let numerator = BigInt((match[2] + (match[3] || '')).replace(/^0+(?=\d)/, ''));
  if (match[1] === '-') numerator = -numerator;
  return exponent >= 0
    ? { n: numerator * (10n ** BigInt(exponent)), d: 1n }
    : { n: numerator, d: 10n ** BigInt(-exponent) };
}

function rounded(numerator, denominator) {
  const sign = numerator < 0n ? -1n : 1n;
  const absolute = numerator < 0n ? -numerator : numerator;
  return sign * ((absolute * 2n + denominator) / (2n * denominator));
}

function cents(value, label) {
  const { n, d } = decimal(value, label);
  return rounded(n * 100n, d);
}

function money(value) {
  if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)) throw new Error('累计金额超出安全计算范围');
  return Number(value) / 100;
}

export { cents, decimal, money, rounded };

const VALID_DAYS=new Set();
function day(value, label) {
  if(VALID_DAYS.has(value))return value;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(`${value}T00:00:00Z`)) || new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) !== value) {
    throw new Error(`${label}必须是有效的 YYYY-MM-DD 日期`);
  }
  if(VALID_DAYS.size>=4096)VALID_DAYS.clear();
  VALID_DAYS.add(value);
  return value;
}

function fieldsAsMoney(fields) {
  return Object.fromEntries(FIELDS.map(key => [key, money(fields[key])]));
}

// Keep gross refunds and their positive reversals visible; neither is another
// deduction from profit, which already includes the signed refund ledger.
const REFUND_AMOUNTS = ['refundAmount', 'refundReversal', 'refundNet'];
function refundTotals(entries) {
  let refundAmount = 0n, refundReversal = 0n, refundEntryCount = 0, refundReversalEntryCount = 0;
  for (const entry of entries) if (entry.category === 'refund') {
    refundEntryCount++;
    if (entry._cents < 0n) refundAmount -= entry._cents;
    else if (entry._cents > 0n) { refundReversal += entry._cents; refundReversalEntryCount++; }
  }
  return { refundAmount, refundReversal, refundNet: refundAmount - refundReversal, refundEntryCount, refundReversalEntryCount };
}
function publicRefunds(totals, present = true) {
  return { ...Object.fromEntries(REFUND_AMOUNTS.map(key => [key, present ? money(totals[key]) : null])), refundEntryCount: totals.refundEntryCount, refundReversalEntryCount: totals.refundReversalEntryCount };
}

// United-orders reports describe overlapping order activity. Legacy observations
// store SKU and order totals, but not individual refund IDs. Within a SKU we
// can establish the larger observed gross amount, never a sum of two reports.
function yandexOrderRefunds(orders, snapshots, toCny) {
  const byPosting = new Map(snapshots.map(row => [String(row.postingNumber), row]));
  let bookedRefundAmount = 0n, snapshotAdditionalRefundAmount = 0n, refundReversal = 0n;
  let refundOrderCount = 0, missingEvidenceOrderCount = 0, overlapReviewOrderCount = 0, observedOrders = 0;
  for (const order of orders) {
    const bySku = new Map();
    let booked = 0n, reversal = 0n, strongest = 0n, observed = false, uncertainOverlap = false;
    for (const row of order.entries) {
      if (row.category !== 'refund' && row.sourceField !== 'defectRefundPaymentAmount') continue;
      const value = cents(row.amount, '已登记退款');
      if (value < 0n) {
        booked -= value;
        if (row.sku) bySku.set(row.sku, (bySku.get(row.sku) ?? 0n) - value);
      } else reversal += value;
      observed = true;
    }
    const wrapper = byPosting.get(order.postingNumber);
    const observations = (wrapper?.sourceSnapshots ?? (wrapper ? [wrapper] : [])).filter(row =>
      row.platform === 'yandex' && row.source === 'yandex-united-orders-v1' && row.currency === 'RUB' &&
      row.orderDate === order.orderDate && String(row.postingNumber) === order.postingNumber &&
      row.refunds != null && Number.isFinite(Date.parse(row.observedAt))
    ).sort((a,b) => Date.parse(b.observedAt) - Date.parse(a.observedAt));
    const retained = [], reportedSkus = new Set();
    for (const row of observations) {
      // A newer report covering the entire older window can revise its amount
      // downward. A narrower observation cannot retract a different window.
      if (retained.some(newer => newer.sourceFrom <= row.sourceFrom && newer.sourceTo >= row.sourceTo &&
          newer.observedAt > row.observedAt)) continue;
      const amount = -cents(row.refunds, '订单报告退款');
      if (amount < 0n) continue;
      if (amount > 0n && !row.items?.length && retained.some(candidate => Number(candidate.refunds) < 0)) uncertainOverlap = true;
      retained.push(row);
      if (amount > 0n || row.items?.length) observed = true;
      if (amount > strongest) strongest = amount;
      for (const item of row.items ?? []) {
        if (!item.sku || item.refunds == null) continue;
        const itemRefund = -cents(item.refunds, '订单商品退款');
        const known = bySku.get(item.sku) ?? 0n;
        if (itemRefund > 0n) {
          if (reportedSkus.has(item.sku) || (known > 0n && known !== itemRefund)) uncertainOverlap = true;
          reportedSkus.add(item.sku);
        }
        if (itemRefund > known) bySku.set(item.sku, itemRefund);
      }
    }
    const itemTotal = [...bySku.values()].reduce((sum, value) => sum + value, 0n);
    let gross = booked > strongest ? booked : strongest;
    if (itemTotal > gross) gross = itemTotal;
    const missingReturn = !gross && /return|refund|unredeemed|невыкуп|возврат/i.test(order.orderStatus ?? '');
    if (!observed || missingReturn) missingEvidenceOrderCount++;
    if (uncertainOverlap) overlapReviewOrderCount++;
    if (observed && (!missingReturn || reversal)) observedOrders++;
    if (gross > 0n) refundOrderCount++;
    bookedRefundAmount += booked;
    snapshotAdditionalRefundAmount += gross - booked;
    refundReversal += reversal;
  }
  const refundAmount = bookedRefundAmount + snapshotAdditionalRefundAmount;
  const result = {refundOrderCount, missingEvidenceOrderCount, overlapReviewOrderCount};
  for (const [key, value] of Object.entries({refundAmount, refundReversal, refundNet:refundAmount - refundReversal,
      bookedRefundAmount, snapshotAdditionalRefundAmount})) {
    result[key] = observedOrders ? money(value) : null;
    result[key + 'Cny'] = observedOrders ? toCny(value) : null;
  }
  return result;
}

function normalizeEntries(entries) {
  const unique = new Map();
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') throw new Error('财务流水格式无效');
    const id = String(entry.id ?? '').trim();
    if (!id) throw new Error('财务流水缺少唯一编号，无法安全去重');
    const amount = cents(entry.amount, `流水 ${id} 的金额`);
    const currency = String(entry.currency || 'RUB').toUpperCase();
    if (currency !== 'RUB') throw new Error(`流水 ${id} 的币种为 ${currency}，不能与 RUB 混合核算`);
    const category = entry.category === 'sale' && amount < 0n ? 'refund' : (CATEGORY_FIELD[entry.category] ? entry.category : 'other');
    const normalized = {
      ...entry,
      id,
      date: day(entry.date, `流水 ${id} 的日期`),
      postingNumber: String(entry.postingNumber ?? '').trim(),
      sku: String(entry.sku ?? '').trim(),
      offerId: String(entry.offerId ?? '').trim(),
      name: String(entry.name ?? ''),
      category,
      currency,
      amount: money(amount),
      quantity: entry.quantity === null || entry.quantity === undefined || entry.quantity === '' ? null : Number(entry.quantity),
      _cents: amount,
    };
    const existing = unique.get(id);
    if (existing) {
      const significant = ['date', 'postingNumber', 'sku', 'offerId', 'category', 'amount', 'quantity', 'currency'];
      if (significant.some(key => !Object.is(existing[key], normalized[key]))) throw new Error(`流水 ${id} 重复且内容冲突，请重新同步后核算`);
      continue;
    }
    unique.set(id, normalized);
  }
  return [...unique.values()];
}

function indexCosts(costs) {
  const indexed = new Map();
  for (const cost of costs) {
    const sku = String(cost?.sku ?? '').trim();
    if (!sku) throw new Error('成本记录缺少 SKU');
    const price = decimal(cost.unitCost, `SKU ${sku} 的成本`);
    if (price.n < 0n) throw new Error(`SKU ${sku} 的成本不能为负数`);
    const currency = String(cost.currency || 'RUB').toUpperCase();
    if (currency !== 'CNY' && currency !== 'RUB') throw new Error(`SKU ${sku} 的成本币种只支持 CNY 或 RUB`);
    const effectiveFrom = day(cost.effectiveFrom || '0001-01-01', `SKU ${sku} 的成本生效日期`);
    const list = indexed.get(sku) || [];
    const duplicate = list.find(item => item.effectiveFrom === effectiveFrom);
    if (duplicate && (duplicate.currency !== currency || duplicate.price.n * price.d !== price.n * duplicate.price.d)) throw new Error(`SKU ${sku} 在 ${effectiveFrom} 有冲突的成本记录`);
    if (!duplicate) list.push({ price, currency, effectiveFrom });
    indexed.set(sku, list);
  }
  for (const list of indexed.values()) list.sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom));
  return indexed;
}

function indexOrders(orders, wbRubPerCny, platform, wbSellerMarket) {
  const indexed = new Map();
  for (const order of orders) {
    if (!order || typeof order !== 'object' || Array.isArray(order)) throw new Error('订单元数据格式无效');
    const postingNumber = String(order.postingNumber ?? '').trim();
    if (!postingNumber) throw new Error('订单元数据缺少发货单号');
    const orderDate = order.orderDate === null || order.orderDate === undefined || order.orderDate === ''
      ? null : day(order.orderDate, `订单 ${postingNumber} 的下单日期`);
    const optionalText = value => typeof value === 'string' && value.trim() ? value.trim() : null;
    const normalized = {
      postingNumber, orderDate, orderAt: optionalText(order.orderAt),
      marketplaceOrderId: optionalText(order.marketplaceOrderId) || (Number.isSafeInteger(order.marketplaceOrderId) && order.marketplaceOrderId > 0 ? String(order.marketplaceOrderId) : null),
      orderDateSource: optionalText(order.orderDateSource),
      deliverySchema: optionalText(order.deliverySchema), orderStatus: optionalText(order.status),
      cancelledBeforeShipment: isCancelledBeforeShipment(order),
      cancelledOrder:isCancelledOrder(order,platform),
      restockEvents: Array.isArray(order.restockEvents) ? order.restockEvents : [],
      products: Array.isArray(order.products) ? order.products.filter(product => product && typeof product === 'object').map(product => ({
        sku: String(product.sku ?? '').trim(), offerId: String(product.offerId ?? product.offer_id ?? '').trim(), name: String(product.name ?? ''),
        quantity: Number.isSafeInteger(product.quantity) && product.quantity > 0 ? product.quantity : null,
        quantitySource: Number.isSafeInteger(product.quantity) && product.quantity > 0 ? 'posting' : null,
        ...(product.orderSales != null ? { orderSales: product.orderSales } : {}),
        ...(product.ozonPricing ? {ozonPricing:product.ozonPricing} : {}),
        ...(platform==='ozon' && Number.isFinite(product.ozonPostingCommissionRub)&&product.ozonPostingCommissionRub>0?{ozonPostingCommissionRub:product.ozonPostingCommissionRub}:{}),
        ...(product.orderSalesSource ? { orderSalesSource:product.orderSalesSource } : {}),
        ...(wbRubPerCny!=null && product.wbMarketplacePrice ? {wbMarketplacePrice:product.wbMarketplacePrice} : {}),
        ...(wbRubPerCny!=null ? wbReportProductPrice(product,wbRubPerCny,wbSellerMarket) : null),
      })) : [],
    };
    const existing = indexed.get(postingNumber);
    if (existing) {
      if (existing.orderDate && orderDate && existing.orderDate !== orderDate) throw new Error(`订单 ${postingNumber} 有冲突的下单日期`);
      for (const field of ['orderDate', 'orderAt', 'orderDateSource', 'deliverySchema', 'orderStatus', 'marketplaceOrderId']) {
        if (!existing[field] && normalized[field]) existing[field] = normalized[field];
      }
      if (!existing.products.length && normalized.products.length) existing.products = normalized.products;
      existing.cancelledBeforeShipment &&= normalized.cancelledBeforeShipment;
      existing.cancelledOrder ||= normalized.cancelledOrder;
      if(normalized.restockEvents.length)existing.restockEvents=[...existing.restockEvents,...normalized.restockEvents];
    } else indexed.set(postingNumber, normalized);
  }
  return indexed;
}

export function findMissingCosts({ entries = [], orders = [], costs = [] } = {}) {
  const ordersByPosting = indexOrders(orders);
  const costsBySku = indexCosts(costs);
  const bySku = new Map();
  function add({ sku, offerId, name }, postingNumber, orderDate, evidenceId) {
    if (!sku) return;
    if (!bySku.has(sku)) bySku.set(sku, { sku, offerId: '', name: '', occurrences: new Map() });
    const item = bySku.get(sku);
    if (!item.offerId && offerId) item.offerId = offerId;
    if ((!item.name || item.name === 'SKU ' + sku) && name) item.name = name;
    const key = postingNumber ? 'posting:' + postingNumber : 'entry:' + evidenceId;
    const previous = item.occurrences.get(key);
    if (!previous) item.occurrences.set(key, { orderDate, hasPosting: Boolean(postingNumber) });
    else if (orderDate && (!previous.orderDate || orderDate < previous.orderDate)) previous.orderDate = orderDate;
  }
  for (const order of ordersByPosting.values()) for (const product of order.products) {
    add(product, order.postingNumber, order.orderDate);
  }
  for (const entry of normalizeEntries(entries.filter(entry => entry?.category === 'sale'))) {
    if (entry.category === 'sale') add(entry, entry.postingNumber, ordersByPosting.get(entry.postingNumber)?.orderDate || entry.date, entry.id);
  }

  const items = [];
  for (const { sku, offerId, name, occurrences } of bySku.values()) {
    const versions = costsBySku.get(sku) || [];
    const earliestCost = versions.at(-1)?.effectiveFrom;
    let orderCount = 0, missingOrderCount = 0, unknownDateOrderCount = 0;
    let firstOrderDate = null, lastOrderDate = null, firstMissingOrderDate = null;
    let missing = false;
    for (const { orderDate, hasPosting } of occurrences.values()) {
      if (hasPosting) orderCount++;
      if (orderDate) {
        if (!firstOrderDate || orderDate < firstOrderDate) firstOrderDate = orderDate;
        if (!lastOrderDate || orderDate > lastOrderDate) lastOrderDate = orderDate;
      } else if (hasPosting) unknownDateOrderCount++;
      if (!earliestCost || !orderDate || orderDate < earliestCost) {
        missing = true;
        if (hasPosting) missingOrderCount++;
        if (orderDate && (!firstMissingOrderDate || orderDate < firstMissingOrderDate)) firstMissingOrderDate = orderDate;
      }
    }
    if (missing) items.push({ sku, offerId, name, orderCount, firstOrderDate, lastOrderDate, hasCost: Boolean(earliestCost), firstMissingOrderDate, missingOrderCount, unknownDateOrderCount });
  }
  items.sort((a, b) => a.sku.localeCompare(b.sku) || (a.sku < b.sku ? -1 : 1));
  return { items, total: items.length };
}

function orderContext(metadata, entries, dateBasis) {
  const dates = entries.map(entry => entry.date).sort();
  const accrualFrom = dates[0] || null;
  const accrualTo = dates.at(-1) || null;
  const orderDate = metadata?.reportOrderDate ?? metadata?.orderDate ?? null;
  return {
    orderAt: metadata?.orderAt ?? null, orderDate, orderDateSource: metadata?.orderDateSource ?? null,
    ...(metadata?.reportOrderDate?{originalOrderDate:metadata.orderDate,orderTimeZoneFallback:metadata.orderTimeZoneFallback}:{}),
    deliverySchema: metadata?.deliverySchema || entries.find(entry => entry.deliverySchema)?.deliverySchema || null,
    orderStatus: metadata?.orderStatus ?? null,
    cancelledOrder: metadata?.cancelledOrder === true,
    ...(metadata?.cancelledBeforeShipment ? {cancelledBeforeShipment:true} : {}),
    ...(metadata?.restockEvents?.length ? {restockEvents:metadata.restockEvents} : {}),
    ...(metadata?.marketplaceOrderId ? {marketplaceOrderId:metadata.marketplaceOrderId} : {}),
    platformProducts: metadata?.products || [],
    date: dateBasis === 'order' ? orderDate : accrualTo,
    accrualFrom, accrualTo,
    accrualLabel: accrualFrom ? (accrualFrom === accrualTo ? accrualFrom : `${accrualFrom} 至 ${accrualTo}`) : '暂入账',
  };
}

function extendedCost(cost, rate, quantity) {
  const fx = cost.currency === 'CNY' ? rate : { n: 1n, d: 1n };
  return rounded(cost.price.n * fx.n * quantity * 100n, cost.price.d * fx.d);
}

function inventoryRecoveries(metadata, allEntries, costsBySku, rate, platform) {
  const events=new Map(), lots=new Map(), result=new Map();
  for(const [posting,order] of metadata) for(const event of order.restockEvents){
    const official=event?.source==='manual.official-sellable-document'||platform==='ozon'&&event?.source==='ozon.returns.sellable';
    if(!official||!event.id||!event.sku||
       !Number.isSafeInteger(event.quantity)||event.quantity<=0||typeof event.date!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(event.date))continue;
    const time=Date.parse(event.date);
    if(!Number.isFinite(time)||new Date(time).toISOString().slice(0,10)!==event.date||event.date<order.orderDate)continue;
    const existing=events.get(event.id);
    if(existing&&(existing.posting!==posting||existing.sku!==event.sku||existing.quantity!==event.quantity||existing.date!==event.date)){existing.conflict=true;continue;}
    if(!existing)events.set(event.id,{id:event.id,source:event.source,sku:event.sku,date:event.date,quantity:event.quantity,posting});
  }
  if(!events.size)return result;
  const itemKey=(posting,sku)=>JSON.stringify([posting,sku]);
  for(const event of events.values()) if(!event.conflict)lots.set(itemKey(event.posting,event.sku),[]);
  for(const entry of allEntries){
    if(entry.category!=='sale'||entry.ozonSaleCorrection==='rebooked'||!Number.isSafeInteger(entry.quantity)||entry.quantity<=0)continue;
    const batches=lots.get(itemKey(entry.postingNumber,entry.sku));if(!batches)continue;
    const order=metadata.get(entry.postingNumber);if(order.cancelledBeforeShipment)continue;
    const cost=costsBySku.get(entry.sku)?.find(item=>item.effectiveFrom<=(order.orderDate||entry.date));
    if(cost)batches.push({id:entry.id,date:entry.date,quantity:entry.quantity,used:0,cost});
  }
  for(const batches of lots.values())batches.sort((a,b)=>a.date.localeCompare(b.date)||a.id.localeCompare(b.id));
  for(const event of [...events.values()].filter(event=>!event.conflict).sort((a,b)=>a.date.localeCompare(b.date)||String(a.id).localeCompare(String(b.id)))){
    let remaining=event.quantity;
    for(const lot of lots.get(itemKey(event.posting,event.sku))){
      if(lot.date>event.date||!remaining)break;
      const units=Math.min(remaining,lot.quantity-lot.used);if(!units)continue;
      // Return exact fractions of the original rounded extended cost, including the final kopeck.
      const credit=extendedCost(lot.cost,rate,BigInt(lot.used+units))-extendedCost(lot.cost,rate,BigInt(lot.used));
      lot.used+=units;remaining-=units;
      if(!result.has(event.posting))result.set(event.posting,[]);
      const fx=lot.cost.currency==='CNY'?Number(rate.n)/Number(rate.d):1;
      result.get(event.posting).push({id:event.id,source:event.source,sku:event.sku,date:event.date,quantity:units,unitCostRub:Number(lot.cost.price.n)/Number(lot.cost.price.d)*fx,amountRub:money(credit),_credit:credit});
    }
  }
  return result;
}

// Show the effective catalog cost even while the platform has only posted fees.
// This amount is display evidence and never changes accrued COGS or profit.
function registeredOrderCost(metadata, costsBySku, rate) {
  if (!metadata?.orderDate || !metadata.products.length) return null;
  const missingSkus = new Set();
  let total = 0n, quantityKnown = true, priced = false;
  for (const item of metadata.products) {
    if (!item.sku) { quantityKnown = false; continue; }
    const cost = costsBySku.get(item.sku)?.find(value => value.effectiveFrom <= metadata.orderDate);
    if (!cost) { missingSkus.add(item.sku); continue; }
    priced = true;
    if (item.quantity === null) quantityKnown = false;
    else total += extendedCost(cost, rate, BigInt(item.quantity));
  }
  return { amount: priced && quantityKnown ? money(total) : null, hasPrice: priced, missingSkus: [...missingSkus] };
}

function buildOrder(postingNumber, entries, costsBySku, rate, metadata, dateBasis) {
  const unshipped = metadata?.cancelledBeforeShipment === true;
  if (!entries.length) return {
    postingNumber, ...orderContext(metadata, entries, dateBasis), items: metadata?.products || [],
    ...Object.fromEntries(FIELDS.map(field => [field, null])),
    ...publicRefunds(refundTotals(entries), false),
    netAccrual: null, operatingAccrual: null, cost: unshipped ? 0 : null, knownCost: unshipped ? 0 : null, profit: null,
    profitEstimated: false, costComplete: unshipped, missingCostSkus: [], estimatedCostSkus: [],
    flags: ['not_accrued'], status: 'pending', entries: [],
    _fields: ZERO(), _net: 0n, _knownCost: 0n, _costByDay: new Map(),
  };
  const fields = ZERO();
  let net = 0n;
  let knownCost = 0n;
  let hasSale = false;
  let calculationBlocked = false;
  let costBlocked = false;
  const missingCostSkus = new Set();
  const flags = new Set();
  const items = new Map();
  const quantitySources = new Map();
  const costByDay = new Map();
  for (const entry of entries) {
    fields[CATEGORY_FIELD[entry.category]] += entry._cents;
    net += entry._cents;
    if (entry.rawType === '未分类差额（待核对）') { flags.add('breakdown_review'); calculationBlocked = true; }
    const key = entry.sku || entry.offerId || entry.name;
    if (key) {
      if (!items.has(key)) items.set(key, { sku: entry.sku, offerId: entry.offerId, name: entry.name, quantity: null, quantitySource: null });
      const item = items.get(key);
      if (!item.name && entry.name) item.name = entry.name;
      if (!item.offerId && entry.offerId) item.offerId = entry.offerId;
      if (entry.category === 'sale' && !entry.ozonSaleCorrection && Number.isSafeInteger(entry.quantity) && entry.quantity > 0) {
        item.quantity = (item.quantity || 0) + entry.quantity;
        const sources = quantitySources.get(key) || new Set();
        sources.add(['finance', 'posting'].includes(entry.quantitySource) ? entry.quantitySource : 'unknown');
        quantitySources.set(key, sources);
        item.quantitySource = sources.size === 1 && !sources.has('unknown') ? [...sources][0] : null;
      }
    }
    if (entry.category === 'refund' && !unshipped) flags.add('refund_review');
    if (entry.category !== 'sale') continue;
    hasSale = true;
    if (unshipped || entry.ozonSaleCorrection === 'rebooked') continue;
    const validQuantity = Number.isSafeInteger(entry.quantity) && entry.quantity > 0;
    if (!validQuantity) flags.add('quantity_missing');
    if (!entry.sku) {
      flags.add('sku_missing');
      costBlocked = true;
      continue;
    }
    const costDate = metadata?.orderDate || entry.date;
    const cost = costsBySku.get(entry.sku)?.find(item => item.effectiveFrom <= costDate);
    if (!cost) {
      flags.add('cost_missing');
      missingCostSkus.add(entry.sku);
      continue;
    }
    if (!validQuantity) { costBlocked = true; continue; }
    const amount = extendedCost(cost, rate, BigInt(entry.quantity));
    knownCost += amount;
    costByDay.set(entry.date, (costByDay.get(entry.date) || 0n) + amount);
  }
  // A fee-only or refund-only posting can belong to an earlier sale. Its COGS
  // cannot be inferred from this period, so do not call its net accrual profit.
  if (!hasSale && !unshipped) { flags.add('sale_outside_period'); calculationBlocked = true; }
  calculationBlocked ||= costBlocked;
  const pending = [...flags].some(flag => flag !== 'refund_review');
  for (const item of items.values()) {
    const matches = metadata?.products.filter(product => item.sku ? product.sku === item.sku : item.offerId && product.offerId === item.offerId) || [];
    const product = matches[0];
    if (product) {
      if ((!item.name || item.name === `SKU ${item.sku}`) && product.name) item.name = product.name;
      if (!item.offerId && product.offerId) item.offerId = product.offerId;
      // Display platform posting quantity only when its product match is unique.
      // COGS above continues to use sale-entry quantities and its original flags.
      if (item.quantity === null && matches.length === 1 && Number.isSafeInteger(product.quantity) && product.quantity > 0) {
        item.quantity = product.quantity;
        item.quantitySource = 'posting';
      }
    }
  }
  const publicEntries = entries.map(({ _cents, ...entry }) => entry);
  return {
    postingNumber,
    ...orderContext(metadata, entries, dateBasis),
    items: [...items.values()],
    ...fieldsAsMoney(fields),
    ...publicRefunds(refundTotals(entries)),
    netAccrual: money(net),
    operatingAccrual: money(net - fields.settlement),
    cost: costBlocked || (!hasSale && !unshipped) ? null : money(knownCost),
    knownCost: money(knownCost),
    profit: calculationBlocked ? null : money(net - fields.settlement - knownCost),
    profitEstimated: !calculationBlocked && missingCostSkus.size > 0,
    costComplete: (hasSale || unshipped) && !costBlocked && missingCostSkus.size === 0,
    missingCostSkus: [...missingCostSkus].sort(),
    estimatedCostSkus: [...missingCostSkus].sort(),
    flags: [...flags],
    status: pending ? 'pending' : flags.has('refund_review') ? 'refund_review' : 'ready',
    entries: publicEntries,
    _fields: fields,
    _net: net,
    _knownCost: knownCost,
    _costByDay: costByDay,
  };
}

function expenseKey(entry, platform) {
  if (['sale', 'refund', 'commission', 'logistics', 'settlement'].includes(entry.category)) return entry.category;
  if (['advertising', 'storage', 'subscription'].includes(entry.expenseCategory)) return entry.expenseCategory;
  if (platform === 'ozon') {
    const type = /^([0-9]+):/.exec(String(entry.rawType || ''));
    const id = type?.[1];
    if (id === '54' || id === '41') return 'advertising';
    if (id === '127' || id === '52') return 'subscription';
    if (id === '79') {
      const label = String(entry.rawType).slice(type[0].length).trim();
      if (['Временное размещение товара партнерами', 'TemporaryPlacementsAgent'].includes(label)) return 'storage';
    }
  }
  return 'other';
}

const MIN_FORECAST_POSTINGS = 3;
const ORDER_ESTIMATE_AMOUNTS = ['sales', 'commission', 'logistics', 'other', 'advertising', 'knownCost', 'nonProductExpenses', 'netExpenses', 'profit', 'netBeforeCost'];
const emptyRates = () => ({ sales: 0n, quantity: 0n, commission: 0n, logistics: 0n, other: 0n, samples: 0, dateFrom: null, dateTo: null });
const FEE_KEYS = ['commission', 'logistics', 'other'];
const bookedAcquiringFee = (entry, platform) => platform === 'ozon' && entry.category === 'other' && /^1\s*:/.test(entry.rawType || '');
const forecastExcluded = status => /(?:^|[_\s-])(?:cancel(?:led|ed)?|returns?|returned|returning|refunded|refund|unredeemed|not[_\s-]accepted|delivery[_\s-]failed)(?:$|[_\s-])/i.test(status || '');
function forecastSchema(metadata, rows, platform) {
  const clean = value => typeof value === 'string' ? value.trim().toUpperCase() : '';
  const declared = clean(metadata?.deliverySchema), observed = new Set(rows.map(row => clean(row.deliverySchema)).filter(Boolean));
  if (declared) observed.add(declared);
  // WB weekly reports identify the platform only. Use the fulfilment from
  // the matching order when present; keep generic-only rows in the unknown pool.
  if (platform === 'wb') observed.delete('WB');
  // Conflicting platform provenance cannot form a comparable fee sample.
  return observed.size > 1 ? null : [...observed][0] || 'UNKNOWN';
}

function buildHistoricalFeeSamples(entries, metadata, platform, cutoff) {
  const postings = new Map();
  for (const entry of entries) {
    if (!entry.postingNumber || bookedAcquiringFee(entry, platform)) continue;
    if (!postings.has(entry.postingNumber)) postings.set(entry.postingNumber, []);
    postings.get(entry.postingNumber).push(entry);
  }
  const samples = [];
  for (const [posting, rows] of postings) {
    const order = metadata.get(posting);
    if (order?.cancelledOrder || order?.cancelledBeforeShipment || forecastExcluded(order?.orderStatus)) continue;
    const deliverySchema = forecastSchema(order, rows, platform);
    if (deliverySchema === null) continue;
    const totals = emptyRates(), skus = new Set();
    let date = order?.orderDate || '', complete = true, commissionEvidence = false, logisticsEvidence = false;
    for (const row of rows) {
      if (row.date > date) date = row.date;
      const key = expenseKey(row, platform);
      if (date >= cutoff || key === 'refund' || row.rawType === '未分类差额（待核对）') { complete = false; break; }
      if (key === 'sale') {
        if (row._cents <= 0n || !row.sku || !Number.isSafeInteger(row.quantity) || row.quantity < 1) { complete = false; break; }
        skus.add(row.sku);
        totals.sales += row._cents;
        totals.quantity += BigInt(row.quantity);
      } else if (key !== 'settlement' && key !== 'advertising') {
        if (key === 'commission') commissionEvidence = true;
        if (key === 'logistics') logisticsEvidence = true;
        totals[FEE_KEYS.includes(key) ? key : 'other'] -= row._cents;
      }
    }
    if (complete && totals.sales > 0n && commissionEvidence && logisticsEvidence && totals.commission >= 0n && totals.logistics >= 0n) {
      totals.samples = 1;
      const entryDates=rows.map(row=>row.date).sort();
      samples.push({ date, orderTime:ozonDiscountOrderTime(order), dateFrom:entryDates[0], dateTo:entryDates.at(-1), deliverySchema, sku: skus.size === 1 ? [...skus][0] : null, totals });
    }
  }
  return samples.sort((a, b) => a.date.localeCompare(b.date));
}

function ozonPartialSale(order, products) {
  const sales = order.entries.filter(row => row.category === 'sale');
  if (!sales.length || !products?.length || order.cancelledBeforeShipment || forecastExcluded(order.orderStatus)) return null;
  const bySku = new Map();
  let reliable = true,quantityVerified=true;
  for (const item of products) {
    if (!item.sku || !Number.isSafeInteger(item.quantity) || item.quantity < 1) return null;
    const line = bySku.get(item.sku) || {ordered:0, booked:0, price:0n, sales:0n};
    line.ordered += item.quantity;
    try { line.price += cents(item.orderSales, '平台订单商品额'); } catch { reliable=false; }
    bySku.set(item.sku,line);
  }
  for (const row of sales) {
    const line = bySku.get(row.sku);
    if (!line || !Number.isSafeInteger(row.quantity) || row.quantity < 1) { reliable=false;quantityVerified=false;continue; }
    line.booked += row.quantity;
    line.sales += cents(row.amount,'销售入账');
  }
  // A completed refund of already booked units does not settle the remaining
  // units. Require a matching SKU, quantity and booked unit price before
  // estimating those other units; retain each refund at its signed ledger value.
  const refundedUnits=new Map();
  for(const row of order.entries.filter(row=>row.category==='refund')){
    const line=bySku.get(row.sku),quantity=row.quantity;
    const debit=-cents(row.amount,'退款');
    if(!line?.booked || !Number.isSafeInteger(quantity) || quantity<1 || debit<=0n ||
       debit*BigInt(line.booked)!==line.sales*BigInt(quantity)){reliable=false;continue;}
    const refunded=(refundedUnits.get(row.sku)??0)+quantity;
    refundedUnits.set(row.sku,refunded);
    if(refunded>line.booked)reliable=false;
  }
  if (![...bySku.values()].some(line => line.booked < line.ordered)) return null;
  for (const line of bySku.values()) {
    if(line.booked>line.ordered)quantityVerified=false;
    if (line.booked > line.ordered || line.price <= 0n || line.sales * BigInt(line.ordered) !== line.price * BigInt(line.booked)) reliable=false;
  }
  return {reliable,quantityVerified, bookedSales:sales.reduce((sum,row)=>sum+cents(row.amount,'销售入账'),0n)};
}

const pendingSaleCounts={no_entries:'noEntryOrderCount',fees_only:'feeOnlyPendingCount',partial_sale:'partialSalePendingCount'};
function ozonSaleAccrualState(order){
  if(order.cancelledOrder||order.cancelledBeforeShipment)return 'cancelled';
  if(order.entries.some(e=>e.category==='refund'))return 'refund_recorded';
  if(!order.entries.length)return 'no_entries';
  const sales=order.entries.filter(e=>e.category==='sale');
  if(!sales.length)return order.entries.some(e=>e.rawType==='未分类差额（待核对）')||order.entries.every(e=>e.category==='settlement')?'sale_evidence_uncertain':'fees_only';
  if(!sales.some(e=>Number(e.amount)>0)||sales.some(e=>!e.sku||!Number.isSafeInteger(e.quantity)||e.quantity<1)||order.entries.some(e=>e.rawType==='未分类差额（待核对）'))return 'sale_evidence_uncertain';
  const partial=ozonPartialSale(order,order.platformProducts);
  if(partial)return partial.quantityVerified?'partial_sale':'sale_evidence_uncertain';
  return 'sale_recorded';
}

function forecastOrders(orders, metadata, allEntries, costsBySku, rate, platform, detailPostingNumber,ozonSellerMarket,displayCurrency) {
  // Yandex has its own whole-order/gross-service estimator and keeps its legacy
  // forecast isolated from these Ozon/WB incremental adjustments.
  const partialSales = new Map();
  const additionsByPosting=new Map();
  const pending = orders.filter(order => {
    if(platform!=='yandex' && !order.cancelledOrder && forecastExcluded(order.orderStatus) &&
       !order.entries.some(entry=>entry.category==='refund' && Number(entry.amount)<0))return true;
    if (platform==='ozon') {
      const partial = ozonPartialSale(order,metadata.get(order.postingNumber)?.products);
      if (partial) { partialSales.set(order.postingNumber,partial); return true; }
    }
    return !order.entries.length || !order.cancelledBeforeShipment && platform !== 'yandex' && !order.entries.some(entry => entry.category === 'sale');
  }).sort((a, b) => (a.originalOrderDate??a.date).localeCompare(b.originalOrderDate??b.date));
  const days = new Map();
  function bucketFor(date){
    if (!days.has(date)) days.set(date,{sales:0n, commission:0n, logistics:0n, other:0n, knownCost:0n, omittedNetExpenses:0n, omittedAdvertising:0n, omittedKnownCost:0n, omittedEntryCount:0, estimatedOrderCount:0, missingOrderCount:0, fallbackOrderCount:0, missingCostSkus:new Set(), unshippedWithoutEntries:0});
    return days.get(date);
  }
  const byPosting = new Map();
  const estimateAmounts = values => Object.fromEntries(ORDER_ESTIMATE_AMOUNTS.flatMap(key => {
    const value = key==='nonProductExpenses' && values?.netExpenses!=null && values.knownCost!=null
      ? values.netExpenses-values.knownCost : values?.[key] ?? null;
    return [[key, value === null ? null : money(value)], [key + 'Cny', value === null ? null : money(rounded(value * rate.d, rate.n))]];
  }));
  for (const order of pending) byPosting.set(order.postingNumber, {
    basis: 'order-operating-estimate', available: false, excluded: order.cancelledOrder || (platform==='yandex' && forecastExcluded(order.orderStatus)),
    missingPrice: false, missingQuantity: false, missingFee: false, breakdownReview: false,
    method: null, historicalSampleCount: 0, minimumHistoricalPostings: MIN_FORECAST_POSTINGS,
    missingCostSkus: [], missingCostSkuCount: 0, ...estimateAmounts(),
  });
  const summary = {
    estimatedOrderCount: 0, missingOrderCount: 0, fallbackOrderCount: 0, excludedOrderCount: 0,
    missingCostSkuCount: 0, minimumHistoricalPostings: MIN_FORECAST_POSTINGS, partial: false, warnings: [],
  };
  let pendingProfit = 0n;
  let unshippedWithoutEntries=0;
  for (const order of pending) if(order.cancelledBeforeShipment){
    const zero=Object.fromEntries(ORDER_ESTIMATE_AMOUNTS.map(key=>[key,0n]));
    Object.assign(byPosting.get(order.postingNumber),estimateAmounts(zero),{available:true,excluded:false,method:'cancelled-before-shipment',cancelledBeforeShipment:true});
    bucketFor(order.date).unshippedWithoutEntries++; unshippedWithoutEntries++;
  }
  const eligible = pending.filter(order => !order.cancelledBeforeShipment && !byPosting.get(order.postingNumber).excluded);
  summary.excludedOrderCount = pending.length - eligible.length - unshippedWithoutEntries;
  const samples = eligible.length ? buildHistoricalFeeSamples(allEntries, metadata, platform, eligible.at(-1).originalOrderDate??eligible.at(-1).date) : [];
  const oldRegime={shop:new Map(),sku:new Map()},newRegime={shop:new Map(),sku:new Map()},missingCostSkus = new Set();
  const isOzonRu=platform==='ozon' && ozonSellerMarket==='ru';
  let sampleIndex = 0;
  const include = (totals, sample) => {
    for (const key of ['sales', 'quantity', ...FEE_KEYS]) totals[key] += sample.totals[key];
    totals.samples++;
    if(!totals.dateFrom||sample.dateFrom<totals.dateFrom)totals.dateFrom=sample.dateFrom;
    if(!totals.dateTo||sample.dateTo>totals.dateTo)totals.dateTo=sample.dateTo;
  };
  for (const order of eligible) {
    const sourceDay=order.originalOrderDate??order.date;
    while (sampleIndex < samples.length && samples[sampleIndex].date < sourceDay) {
      const sample = samples[sampleIndex++], { sku, deliverySchema } = sample;
      const timestamp=sample.orderTime;
      if(isOzonRu && !Number.isFinite(timestamp) && sample.date>='2026-12-01')continue;
      const {shop:shopRates,sku:skuRates}=isOzonRu && timestamp>=ozonDiscountCutover?newRegime:oldRegime;
      if(!shopRates.has(deliverySchema))shopRates.set(deliverySchema,emptyRates());
      include(shopRates.get(deliverySchema), sample);
      if (sku) {
        const key=JSON.stringify([deliverySchema,sku]);
        if (!skuRates.has(key)) skuRates.set(key, emptyRates());
        include(skuRates.get(key), sample);
      }
    }
    const deliverySchema=forecastSchema(metadata.get(order.postingNumber),order.entries,platform);
    const bucket = bucketFor(order.date);
    let sales = 0n, commission = 0n, logistics = 0n, other = 0n, knownCost = 0n, fallback = false;
    // Fee rows often reference only one SKU (or none). Price and quantity must
    // come from the complete platform posting, never from fee-row display items.
    const products = metadata.get(order.postingNumber)?.products || order.items;
    const contractTransition=isOzonRu && ozonDiscountOrderTime(metadata.get(order.postingNumber))>=ozonDiscountCutover;
    // Since the RU transition the buyer's realisation price and the final
    // service fee form one pair. Mixing nominal seller price with a reduced
    // fee would count the buyer discount as seller income a second time.
    const estimate = byPosting.get(order.postingNumber);
    const partial = partialSales.get(order.postingNumber);
    const refundEntries=order.entries.filter(entry=>entry.category==='refund');
    const refundNet=refundEntries.reduce((sum,entry)=>sum-cents(entry.amount,'实际退款'),0n);
    const refundReview=forecastExcluded(order.orderStatus) && !refundEntries.some(entry=>Number(entry.amount)<0);
    if(refundReview)estimate.refundReview=true;
    const confirmedPair=contractTransition && !partial && products.length>0 && products.every(p=>
      p.quantity===1 && p.ozonPostingCommissionRub>0 && p.ozonPricing?.source==='ozon.posting.financial_data' && Number(p.ozonPricing?.buyerAmount)>0);
    const observedModel=contractTransition && !partial && newRegime.shop.get(deliverySchema)?.samples>=MIN_FORECAST_POSTINGS &&
      products.every(p=>p.ozonPricing?.source==='ozon.posting.financial_data'&&Number(p.ozonPricing.buyerAmount)>0);
    const useRealized=confirmedPair||observedModel;
    const {shop:shopRates,sku:skuRates}=observedModel?newRegime:oldRegime;
    const shop=shopRates.get(deliverySchema)||emptyRates();
    const policySale=item=>useRealized?item.ozonPricing.buyerAmount:item.orderSales;
    if (partial) estimate.partialSale=true;
    if(contractTransition){
      estimate.policySource='https://seller.ozon.ru/media/news/s-1-dekabrja-schitaem-uslugi-po-novomu/';
      estimate.policyBasis=confirmedPair?'buyer-sale-and-posting-commission':observedModel?'realized-history':'historical-reference';
    }
    estimate.deliverySchema=deliverySchema;
    estimate.fulfillmentUnknown=deliverySchema==='UNKNOWN';
    estimate.fulfillmentConflict=deliverySchema===null;
    const wantDetail=detailPostingNumber===order.postingNumber;
    if(wantDetail)estimate.audit={version:1,currency:displayCurrency,rubPerCny:Number(rate.n)/Number(rate.d),orderDate:order.date,deliverySchema,products:[],notes:[
      useRealized?'本单以 Ozon 财务货件的买家实付金额作为预计销售额。':'平台订单商品金额作为预计销售额，最终以财务流水核实。',
      '历史样本要求更早的真实销售、佣金与物流流水，剔除退款、取消、未分类差额及履约冲突订单。费率是历史推算，并非平台当前报价。',
      '同 SKU 样本不足 3 单时，只回退到本店相同履约方式的历史样本；未知履约数据只与未知履约数据比较。',
      '已入账费用保留原值，仅补超过已入账费用的预估差额；广告只用实际流水，不按样本再估一次。店铺公共费用在汇总扣除，未强行分摊到每单。',
      '没有费用流水时已入账栏显示 0，仅代表目前未记账，不代表平台免费。显示费率可能舍入，预计费用按样本原始金额比例计算。'
    ]};
    estimate.missingQuantity = !products.length || products.some(item => !item.sku || !Number.isSafeInteger(item.quantity) || item.quantity < 1);
    estimate.missingPrice = !products.length || products.some(item => {
      try { return cents(item.orderSales, '平台订单商品额') <= 0n; } catch { return true; }
    });
    const ownFees=platform!=='yandex' && !partial && shop.samples<MIN_FORECAST_POSTINGS &&
      (confirmedPair || order.entries.some(entry=>entry.category==='commission' && Number(entry.amount)<0)) &&
      order.entries.some(entry=>entry.category==='logistics' && Number(entry.amount)<0);
    estimate.missingFee = (!ownFees && shop.samples < MIN_FORECAST_POSTINGS) || deliverySchema === null;
    if(contractTransition){
      if(wantDetail)estimate.audit.notes.push(confirmedPair?'已按俄罗斯本土新规则配对使用买家成交金额与货件注明的销售佣金，物流及其他费用暂估。':observedModel?'采用买家实际成交收入及新政策生效后订单的历史费用比例估算。':'俄罗斯本土新规则的逐单成交金额与最终佣金尚未配齐，目前沿用旧口径中成对的订单收入和历史费用作参考，最终按财务流水核对。');
    }
    estimate.breakdownReview = order.entries.some(entry => entry.rawType === '未分类差额（待核对）');
    estimate.historicalSampleCount = shop.samples;
    let complete = products.length > 0 && !refundReview && order.saleAccrualState!=='sale_evidence_uncertain' && partial?.reliable !== false && !estimate.missingFee && !estimate.breakdownReview && !(contractTransition && partial);
    const orderMissingCosts = new Set();
    let historicalSampleCount = Infinity;
    if (complete) for (const item of products) {
      if (!item.sku || !Number.isSafeInteger(item.quantity) || item.quantity < 1) { complete = false; break; }
      let lineSales;
      try { lineSales = cents(policySale(item), '平台订单商品额'); } catch { complete = false; break; }
      if (lineSales <= 0n) { complete = false; break; }
      const skuSample = skuRates.get(JSON.stringify([deliverySchema,item.sku]));
      const model = skuSample?.samples >= MIN_FORECAST_POSTINGS ? skuSample : shop;
      historicalSampleCount = Math.min(historicalSampleCount, model.samples);
      fallback ||= !ownFees && model === shop;
      const qty = BigInt(item.quantity);
      const price = costsBySku.get(item.sku)?.find(cost => cost.effectiveFrom <= sourceDay);
      if (!price) orderMissingCosts.add(item.sku);
      const lineCommission=confirmedPair?cents(item.ozonPostingCommissionRub,'平台货件佣金'):ownFees?0n:rounded(lineSales*model.commission,model.sales);
      const lineLogistics=ownFees?0n:rounded(qty*model.logistics,model.quantity);
      const lineOther=ownFees?0n:rounded((observedModel?lineSales:cents(item.orderSales,'平台订单商品额'))*model.other,model.sales);
      const lineCost=price?extendedCost(price,rate,qty):0n;
      sales += lineSales;commission += lineCommission;logistics += lineLogistics;other += lineOther;knownCost += lineCost;
      if(wantDetail)estimate.audit.products.push({sku:item.sku,offerId:item.offerId,name:item.name,quantity:item.quantity,orderSales:money(lineSales),unitOrderPrice:money(rounded(lineSales,qty)),salesSource:useRealized?'Ozon 货件买家实际成交金额':platform==='ozon'?'Ozon 订单 products.price.amount × quantity（卖家订单商品金额）':'平台订单商品总额',
        model:ownFees?null:{selection:model===shop?'same-fulfillment-shop-history':'same-fulfillment-sku-history',sampleCount:model.samples,dateFrom:model.dateFrom,dateTo:model.dateTo,deliverySchema,sales:money(model.sales),quantity:Number(model.quantity),commission:money(model.commission),logistics:money(model.logistics),other:money(model.other),commissionRatePercent:Number(rounded(model.commission*100000000n,model.sales))/1000000,logisticsPerUnit:money(rounded(model.logistics,model.quantity)),otherRatePercent:Number(rounded(model.other*100000000n,model.sales))/1000000},
        predicted:ownFees?{knownCost:money(lineCost)}:{commission:money(lineCommission),logistics:money(lineLogistics),other:money(lineOther),knownCost:money(lineCost)},
        cost:{unitCost:price?Number(price.price.n)/Number(price.price.d):null,currency:price?.currency??null,effectiveFrom:price?.effectiveFrom??null,missing:!price}
      });
    }
    if (!complete) {
      if(wantDetail){
        estimate.audit.products=products.map(item=>{
          const price=costsBySku.get(item.sku)?.find(cost=>cost.effectiveFrom<=sourceDay);let orderSales=null;
          try{const value=cents(item.orderSales,'平台订单商品额');if(value>0n)orderSales=value;}catch{}
          const quantity=Number.isSafeInteger(item.quantity)&&item.quantity>0?BigInt(item.quantity):null;
          const predicted=platform==='wb'&&price&&quantity!==null?{knownCost:money(extendedCost(price,rate,quantity))}:null;
          return {sku:item.sku,offerId:item.offerId,name:item.name,quantity:item.quantity,orderSales:orderSales===null?null:money(orderSales),unitOrderPrice:orderSales!==null&&quantity!==null?money(rounded(orderSales,quantity)):null,salesSource:platform==='ozon'?'Ozon 订单 products.price.amount × quantity（卖家订单商品金额）':'平台订单商品总额',model:null,predicted,cost:{unitCost:price?Number(price.price.n)/Number(price.price.d):null,currency:price?.currency??null,effectiveFrom:price?.effectiveFrom??null,missing:!price}};
        });
        const known={commission:0n,logistics:0n,other:0n,advertising:0n,knownCost:order._knownCost??0n};
        for(const entry of order.entries){const key=expenseKey(entry,platform);if(!['sale','refund','settlement'].includes(key))known[key==='advertising'?'advertising':FEE_KEYS.includes(key)?key:'other']-=cents(entry.amount,'已知订单费用');}
        estimate.audit.observed=estimateAmounts({...known,netExpenses:known.commission+known.logistics+known.other+known.advertising+known.knownCost});
        if(platform==='wb' && order.registeredSkuCost?.amount!=null){
          const cost=cents(order.registeredSkuCost.amount,'订单已填商品成本');
          const additional=cost>known.knownCost?cost-known.knownCost:0n;
          estimate.audit.additional=estimateAmounts({knownCost:additional});
          estimate.audit.combined=estimateAmounts({knownCost:known.knownCost+additional});
        }
        estimate.audit.notes.push('该订单有关键证据不足，未给出完整预计费用和预计收款；已知订单商品信息与实际费用仍展示供核对。');
      }
      bucket.missingOrderCount++; summary.missingOrderCount++;
      if(platform==='ozon' || platform==='wb'){
        const priced=!refundReview&&!estimate.missingQuantity&&!estimate.missingPrice&&!estimate.breakdownReview&&partial?.reliable!==false&&(!contractTransition || !partial)&&
          (platform==='wb' || ['fees_only','no_entries','partial_sale','refund_recorded'].includes(order.saleAccrualState));
        if(priced){
          const unmodeled=products.reduce((sum,item)=>sum+cents(policySale(item),'平台订单商品额'),0n)-(partial?.bookedSales??0n);
          const postedServices=order.entries.filter(entry=>!['sale','refund','settlement'].includes(entry.category));
          if(estimate.missingFee && !estimate.fulfillmentConflict && (!contractTransition || useRealized)){
            const seen=new Set(postedServices.map(entry=>expenseKey(entry,platform)));
            const missingFeeTypes=['commission','logistics'].filter(key=>!seen.has(key));
            let productCost=0n;
            for(const item of products){
              const price=costsBySku.get(item.sku)?.find(cost=>cost.effectiveFrom<=sourceDay);
              if(price)productCost+=extendedCost(price,rate,BigInt(item.quantity));
              else orderMissingCosts.add(item.sku);
            }
            const credits=(order.restockCredits||[]).reduce((sum,c)=>sum+cents(c.amountRub,'退回可售成本'),0n);
            const additionalCost=productCost-credits>order._knownCost?productCost-credits-order._knownCost:0n;
            const fees=postedServices.reduce((sum,entry)=>sum-cents(entry.amount,'已发生订单费用'),0n);
            const totalCost=order._knownCost+additionalCost, grossSales=unmodeled+(partial?.bookedSales??0n);
            const knownExpense=fees+refundNet+totalCost;
            estimate.knownExpenseReference={...estimateAmounts({sales:grossSales,knownCost:totalCost,netExpenses:knownExpense,
              profit:grossSales-knownExpense,netBeforeCost:grossSales-fees-refundNet}),missingFeeTypes,
              refunds:money(refundNet),platformFees:postedServices.length?money(fees):null};
            if(!postedServices.length && !refundEntries.length){
              estimate.knownExpenseReference.nonProductExpenses=null;
              estimate.knownExpenseReference.nonProductExpensesCny=null;
            }
            estimate.missingCostSkus=[...orderMissingCosts].sort();
            estimate.missingCostSkuCount=orderMissingCosts.size;
            for(const sku of orderMissingCosts){bucket.missingCostSkus.add(sku);missingCostSkus.add(sku);}
            bucket.partialFeeOrderCount=(bucket.partialFeeOrderCount??0)+1;
            bucket.partialFeeSales=(bucket.partialFeeSales??0n)+unmodeled;
            bucket.partialFeeKnownCost=(bucket.partialFeeKnownCost??0n)+additionalCost;
            additionsByPosting.set(order.postingNumber,{income:unmodeled,profit:unmodeled-additionalCost});
          }else{
            estimate.unmodeledSales=money(unmodeled);
            estimate.unmodeledSalesCny=money(rounded(unmodeled*rate.d,rate.n));
            bucket.unmodeledSales=(bucket.unmodeledSales??0n)+unmodeled;
            bucket.pricedUnmodeledOrderCount=(bucket.pricedUnmodeledOrderCount??0)+1;
          }
        }else{
          bucket.unpricedUnmodeledOrderCount=(bucket.unpricedUnmodeledOrderCount??0)+1;
        }
      }
      // A partly settled order retains its booked revenue and costs even when
      // the remaining units cannot be estimated reliably.
      if(partial || refundReview && order.entries.some(entry=>entry.category==='sale')) continue;
      // The legacy estimate retains every actual debit. Its calculable subset
      // must remove costs belonging to orders whose revenue cannot be estimated.
      bucket.omittedNetExpenses += -(order._net - order._fields.settlement) + order._knownCost;
      bucket.omittedKnownCost += order._knownCost;
      bucket.omittedEntryCount += order.entries.length;
      for (const entry of order.entries) if (expenseKey(entry, platform) === 'advertising') bucket.omittedAdvertising -= cents(entry.amount, '待核订单广告费用');
      continue;
    }
    // The report already contains observed fees and costs. Forecast only the
    // remaining amount in each category, retaining any higher actual charge.
    // Ads stay entirely in the actual ledger and never enter this fee model.
    const observed = { commission: 0n, logistics: 0n, other: 0n };
    let bookedAcquiring = 0n;
    for (const entry of order.entries) {
      const key = expenseKey(entry, platform);
      if (key === 'sale' || key === 'refund' || key === 'advertising' || key === 'settlement') continue;
      observed[FEE_KEYS.includes(key) ? key : 'other'] -= cents(entry.amount, '已知订单费用');
      if (bookedAcquiringFee(entry, platform)) bookedAcquiring -= cents(entry.amount, '已入账收单手续费');
    }
    const modeled={sales,commission,logistics,other,knownCost};
    const remaining = (estimated, actual) => estimated > actual ? estimated - actual : 0n;
    commission = ownFees && !confirmedPair ? 0n : remaining(commission, observed.commission);
    logistics = ownFees ? 0n : remaining(logistics, observed.logistics);
    // Acquiring is posted per buyer order. Its signed debit or reversal is
    // already in the ledger and cannot replace an unrelated modeled service.
    other = ownFees ? 0n : remaining(other, observed.other - bookedAcquiring);
    const costRecovered=(order.restockCredits||[]).reduce((sum,c)=>sum+cents(c.amountRub,'退回可售成本'),0n);
    knownCost = remaining(knownCost, (order._knownCost ?? 0n)+costRecovered);
    // Detail estimates show the whole order, while day/summary forecasts below
    // keep only the incremental amounts missing from the actual ledger.
    const totalFees = Object.fromEntries(FEE_KEYS.map((key, index) => [key, observed[key] + [commission, logistics, other][index]]));
    const advertising = order.entries.reduce((sum, entry) => expenseKey(entry, platform) === 'advertising' ? sum - cents(entry.amount, '已知订单广告费用') : sum, 0n);
    const totalKnownCost = knownCost + (order._knownCost ?? 0n);
    const platformCosts = refundNet + totalFees.commission + totalFees.logistics + totalFees.other + advertising;
    const bookedSales=partial?.bookedSales ?? 0n;
    const additionalSales=sales-bookedSales;
    Object.assign(estimate, {
      available: true, method: ownFees ? 'order-posted-fees' : fallback ? 'shop-history' : 'sku-history', historicalSampleCount,
      missingCostSkus: [...orderMissingCosts].sort(), missingCostSkuCount: orderMissingCosts.size,
      refunds:money(refundNet), refundsCny:money(rounded(refundNet*rate.d,rate.n)),
      ...estimateAmounts({ sales, ...totalFees, advertising, knownCost: totalKnownCost,
        netBeforeCost: sales - platformCosts, netExpenses: platformCosts + totalKnownCost,
        profit: sales - platformCosts - totalKnownCost }),
    });
    if(wantDetail && ownFees)estimate.audit.notes.push('费用采用本单已取得的佣金及物流费用，后续平台费用会随流水回填。');
    if(wantDetail)Object.assign(estimate.audit,{
      modeled:estimateAmounts(modeled),
      observed:estimateAmounts({sales:bookedSales,...observed,advertising,knownCost:order._knownCost??0n,netExpenses:refundNet+observed.commission+observed.logistics+observed.other+advertising+(order._knownCost??0n)}),
      observedEntryCount:order.entries.length,
      additional:estimateAmounts({sales:additionalSales,commission,logistics,other,advertising:0n,knownCost,netExpenses:commission+logistics+other+knownCost,profit:additionalSales-commission-logistics-other-knownCost}),
      combined:estimateAmounts({sales,...totalFees,advertising,knownCost:totalKnownCost,netBeforeCost:sales-platformCosts,netExpenses:platformCosts+totalKnownCost,profit:sales-platformCosts-totalKnownCost})
    });
    bucket.sales += additionalSales;
    bucket.commission += commission;
    bucket.logistics += logistics;
    bucket.other += other;
    bucket.knownCost += knownCost;
    pendingProfit += additionalSales - commission - logistics - other - knownCost;
    if(platform==='ozon')additionsByPosting.set(order.postingNumber,{income:additionalSales,profit:additionalSales-commission-logistics-other-knownCost});
    bucket.estimatedOrderCount++; summary.estimatedOrderCount++;
    if (fallback) { bucket.fallbackOrderCount++; summary.fallbackOrderCount++; }
    for (const sku of orderMissingCosts) { bucket.missingCostSkus.add(sku); missingCostSkus.add(sku); }
  }
  summary.missingCostSkuCount = missingCostSkus.size;
  summary.partial = Boolean(summary.missingOrderCount || summary.missingCostSkuCount);
  if (pending.length) summary.warnings.push('预计利润按下单日统计。尚无销售入账的订单使用平台商品金额估算；Ozon 部分销售入账、数量和单价可核对的订单，仅补剩余销售额。预计费用和货物成本仅补与已入账金额的差额。广告、退款及店铺公共费用按实际流水计入。');
  if (summary.fallbackOrderCount) summary.warnings.push('同 SKU 可确认样本不足 3 单时采用本店相同履约方式的历史费率，费用可能与最终入账不同。');
  if(eligible.some(order=>byPosting.get(order.postingNumber)?.fulfillmentUnknown))summary.warnings.push('部分订单履约方式缺失，仅与同样未知履约的历史样本比较；需补全平台履约资料后复核。');
  if (summary.missingOrderCount) summary.warnings.push('订单价格、数量或本店历史费用证据不足的订单未估算。');
  if (summary.missingCostSkuCount) summary.warnings.push('预测未扣除尚未填写的 SKU 成本。');
  if (summary.excludedOrderCount) summary.warnings.push('平台已排除的订单未估算，已发生的费用仍保留在实际流水中。');
  return { days, summary, byPosting, additionsByPosting,pendingProfit: summary.estimatedOrderCount || unshippedWithoutEntries ? pendingProfit : null };
}

function orderProfitBridge(days, orderDays, forecast, missingCostSkus, toCny) {
  const salesEvidence=(amount,priced,unpriced)=>({unmodeledSales:priced?money(amount):null,unmodeledSalesCny:priced?toCny(amount):null,
    pricedUnmodeledOrderCount:priced,unpricedUnmodeledOrderCount:unpriced});
  let unmodeledSales=0n,pricedCount=0,unpricedCount=0;
  const partialFees={count:0,sales:0n,cost:0n};
  const feeReference=(count,sales,cost)=>({partialFeeOrderCount:count,partialFeeSales:money(sales),partialFeeSalesCny:toCny(sales),
    partialFeeKnownCost:money(cost),partialFeeKnownCostCny:toCny(cost)});
  const zero=()=>({sales:0n,refundNet:0n,commission:0n,logistics:0n,advertising:0n,other:0n,knownCost:0n});
  const booked=zero(), additional=zero(), byDate=new Map();
  let bookedPresent=false, pendingPresent=false, publicActivity=false, storeNetExpense=0n;
  let orderCount=0, bookedOrderCount=0, excludedCancelledCount=0, cancelledOrderNet=0n;
  const missing = new Set(missingCostSkus);
  function expenses(c) {return c.refundNet+c.commission+c.logistics+c.advertising+c.other+c.knownCost;}
  function cashAfterStore(orderProfit, publicExpense, cancelledNet, cancelledCount, present) {
    return {storeNetExpense:present?money(publicExpense):null, storeNetExpenseCny:present?toCny(publicExpense):null,
      excludedCancelledCount:cancelledCount,cancelledOrderNet:present?money(cancelledNet):null,cancelledOrderNetCny:present?toCny(cancelledNet):null,
      afterStoreProfit:present?money(orderProfit-publicExpense+cancelledNet):null,afterStoreProfitCny:present?toCny(orderProfit-publicExpense+cancelledNet):null};
  }
  function amounts(components, present) {
    const netExpenses = expenses(components);
    const profit = components.sales - netExpenses;
    const result = {};
    const nonProductExpenses = netExpenses - components.knownCost;
    for (const [key, value] of Object.entries({ ...components, nonProductExpenses, netExpenses, profit })) {
      result[key] = present ? money(value) : null;
      result[key + 'Cny'] = present ? toCny(value) : null;
    }
    return result;
  }
  for(const day of days) {
    const actual=orderDays.get(day.date), estimate=forecast.days.get(day.date);
    const unmodeled=estimate?.unmodeledSales??0n,priced=estimate?.pricedUnmodeledOrderCount??0,unpriced=estimate?.unpricedUnmodeledOrderCount??0;
    unmodeledSales+=unmodeled;pricedCount+=priced;unpricedCount+=unpriced;
    const partialCount=estimate?.partialFeeOrderCount??0,partialSales=estimate?.partialFeeSales??0n,partialCost=estimate?.partialFeeKnownCost??0n;
    partialFees.count+=partialCount;partialFees.sales+=partialSales;partialFees.cost+=partialCost;
    const complete=zero(), dayBooked=Boolean(actual?.entryCount||actual?.restockCredit), dayPending=Boolean(estimate?.estimatedOrderCount||partialCount);
    for(const key of Object.keys(complete)){
      const raw=actual?.[key==='refundNet'?'refunds':key]??0n;
      const extra=(estimate?.[key]??0n)+(key==='sales'?partialSales:key==='knownCost'?partialCost:0n);
      complete[key]=raw+extra; booked[key]+=raw; additional[key]+=extra;
    }
    for(const sku of estimate?.missingCostSkus||[])missing.add(sku);
    const cancelledCount=day.excludedCancelledCount??0, cancelledNet=day.cancelledOrderNet??0n;
    const emptyCohort=day.orderCount===0&&cancelledCount>0;
    excludedCancelledCount+=cancelledCount;cancelledOrderNet+=cancelledNet;
    const result=amounts(complete,dayBooked||dayPending||emptyCohort), operating=day.storeNetExpense??0n;
    const actualSales=actual?.sales??0n,extraSales=(estimate?.sales??0n)+partialSales;
    const bookedSales=result.sales===null?null:money(actualSales);
    const bookedSalesCny=result.sales===null?null:toCny(actualSales);
    const splitSales={bookedSales,bookedSalesCny,estimatedAdditionalSales:result.sales===null?null:money(extraSales),
      estimatedAdditionalSalesCny:result.sales===null?null:money(cents(result.salesCny,'订单销售额折算')-cents(bookedSalesCny,'已入账销售额折算'))};
    const rawProfit=complete.sales-expenses(complete);
    const present=dayBooked||dayPending||cancelledCount>0||day.storeNetExpense!==undefined;
    const actualCount=actual?.bookedPostingCount??0;
    orderCount+=day.orderCount;bookedOrderCount+=actualCount;
    byDate.set(day.date,{...result,...splitSales,...salesEvidence(unmodeled,priced,unpriced),...feeReference(partialCount,partialSales,partialCost),...cashAfterStore(rawProfit,operating,cancelledNet,cancelledCount,present),
      orderCount:day.orderCount,bookedOrderCount:actualCount,estimatedOrderCount:estimate?.estimatedOrderCount??0,missingOrderCount:estimate?.missingOrderCount??0});
    bookedPresent ||=dayBooked; pendingPresent ||=dayPending; publicActivity ||=day.storeNetExpense!==undefined; storeNetExpense+=operating;
  }
  const total = Object.fromEntries(Object.keys(booked).map(key => [key, booked[key] + additional[key]]));
  const { estimatedOrderCount, missingOrderCount, excludedOrderCount } = forecast.summary;
  const profit=total.sales-expenses(total);
  return {byDate,summary:{
    ...salesEvidence(unmodeledSales,pricedCount,unpricedCount),
    ...feeReference(partialFees.count,partialFees.sales,partialFees.cost),
    booked: amounts(booked, bookedPresent), pending: amounts(additional, pendingPresent), total: amounts(total, bookedPresent || pendingPresent || orderCount===0&&excludedCancelledCount>0),
    orderCount, bookedOrderCount, estimatedOrderCount, missingOrderCount, excludedOrderCount, missingCostSkuCount: missing.size,
    ...cashAfterStore(profit,storeNetExpense,cancelledOrderNet,excludedCancelledCount,bookedPresent||pendingPresent||publicActivity||excludedCancelledCount>0),
  }};
}

function summarizeExpenses(entries, knownCost, missingCostSkuCount, costIncomplete, noAccruedEvidence, platform) {
  const definitions = [['refund', '退款与退款调整'], ['commission', '平台佣金'], ['logistics', '物流费用'], ['advertising', '广告推广'], ['storage', '仓储费用'], ['subscription', '订阅服务'], ['other', '其他具体费用与调整（见明细）']];
  const rows = new Map(definitions.map(([key, name]) => [key, { key, name, outflow: 0n, inflow: 0n, count: 0 }]));
  const settlement = { key: 'settlement', name: '合同资金抵销（不计花费）', outflow: 0n, inflow: 0n, count: 0 };
  for (const entry of entries) {
    const key = expenseKey(entry, platform);
    if (key === 'sale') continue;
    const row = key === 'settlement' ? settlement : rows.get(key);
    const amount = typeof entry._cents === 'bigint' ? entry._cents : cents(entry.amount, '费用入账金额');
    if (amount < 0n) row.outflow -= amount;
    else row.inflow += amount;
    row.count++;
  }
  const platformRows = [...rows.values()];
  const totalOutflow = platformRows.reduce((sum, row) => sum + row.outflow, 0n);
  const totalInflow = platformRows.reduce((sum, row) => sum + row.inflow, 0n);
  const visible = value => noAccruedEvidence ? null : money(value);
  const publicRow = row => ({ key: row.key, name: row.name, outflow: visible(row.outflow), inflow: visible(row.inflow), netExpense: visible(row.outflow - row.inflow), count: row.count });
  return {
    rows: platformRows.map(publicRow), totalOutflow: visible(totalOutflow), totalInflow: visible(totalInflow),
    knownCost: visible(knownCost), netExpenses: visible(totalOutflow - totalInflow + knownCost),
    missingCostSkuCount, costIncomplete, settlement: publicRow(settlement),
  };
}

/**
 * Summary, daily series and categories use the SAME selected posting set.
 * Accrual basis filters entries by posting date. Order basis filters supplied
 * order dates and includes every synchronized entry of selected orders.
 * Unallocated store accruals within the requested dates are included in total
 * profit on both bases, with a separate disclosure. They are not allocated to
 * individual orders. Order-basis totals are a management cohort measure.
 * knownProfit covers calculable postings, including explicitly marked missing-
 * cost estimates, plus unallocated operating accruals in the selected period.
 * incompleteProfitCount, rather than pendingCount, indicates blocking gaps.
 * provisionalProfit is the full selected operating accrual less known costs,
 * including fee-only/refund-only and otherwise blocked postings. It is not
 * the calculable-order subset. No selected financial evidence means null.
 */
export function buildReport({ entries = [], costs = [], settings = {}, orders: orderMetadata = [], orderFinanceSnapshots = [], paymentRegister = [], dateBasis = 'accrual', from, to, search = '', status = 'all', platform = 'ozon', forecastDetailPostingNumber = null, orderTimeZone, displayCurrency = 'RUB' } = {}) {
  if(orderTimeZone!==undefined)validateOrderTimeZone(orderTimeZone);
  if (!Array.isArray(entries) || !Array.isArray(costs) || !Array.isArray(orderMetadata)) throw new Error('流水、成本和订单元数据必须是数组');
  if (!['accrual', 'order'].includes(dateBasis)) throw new Error('无效的日期口径');
  if (from) day(from, '开始日期');
  if (to) day(to, '结束日期');
  if (from && to && from > to) throw new Error('开始日期不能晚于结束日期');
  if (!['all', '', 'ready', 'pending', 'refund_review','not_accrued'].includes(status)) throw new Error('无效的订单状态筛选');
  const costsBySku = indexCosts(costs);
  const rateIsDefault = settings.rubPerCny == null || settings.rubPerCny === '';
  const rateValue = rateIsDefault ? DEFAULT_RUB_PER_CNY : settings.rubPerCny;
  const ordersByPosting = indexOrders(orderMetadata,platform==='wb'?rateValue:null,platform,settings.wbSellerMarket);
  const projectOrders=platform==='ozon'&&dateBasis==='order'&&orderTimeZone!==undefined;
  if(projectOrders)for(const meta of ordersByPosting.values()){
    const projected=projectOrderDate(meta.orderAt,meta.orderDate,orderTimeZone);
    meta.reportOrderDate=projected.date;
    meta.orderTimeZoneFallback=projected.fallback;
    if(!meta.orderDate&&projected.date)meta.orderDate=projectOrderDate(meta.orderAt,null,'Europe/Moscow').date;
  }
  const rate = decimal(rateValue, '人民币兑卢布汇率');
  if (rate.n <= 0n) throw new Error('人民币兑卢布汇率必须大于 0');
  const toCny = value => value === null ? null : money(rounded(value * rate.d, rate.n));
  const inRange = date => Boolean(date) && (!from || date >= from) && (!to || date <= to);
  const allEntries = normalizeEntries(platform === 'ozon' ? attributeOzonAcquiringFees(entries, orderMetadata) : entries);
  if (platform === 'ozon') markOzonRebookedSales(allEntries,ordersByPosting);
  // An explicit carrier handover or delivered operation in another period still
  // contradicts an early cancellation. Merchandise cash and fee amounts alone do not.
  for (const entry of allEntries) {
    const meta=ordersByPosting.get(entry.postingNumber);
    if (!meta?.cancelledBeforeShipment) continue;
    if (platform==='yandex' && entry.financeSource==='united-orders-payment' && entry.sourceField==='buyerPaymentAmount' && entry.quantity>0 ||
        [entry.rawType,entry.platformOperationName].some(label=>['OperationAgentDeliveredToCustomer','Доставлен покупателю'].includes(label))) meta.cancelledBeforeShipment=false;
  }
  if(platform==='yandex') for(const wrapper of orderFinanceSnapshots){
    const meta=ordersByPosting.get(String(wrapper.postingNumber));
    if(meta?.cancelledBeforeShipment && (wrapper.sourceSnapshots||[wrapper]).some(snapshot=>
      snapshot.source==='yandex-united-orders-v1' && (snapshot.items||[]).some(item=>item.quantitySource==='finance' && item.quantity>0)))meta.cancelledBeforeShipment=false;
  }
  const groups = new Map();
  const recoveries=inventoryRecoveries(ordersByPosting,allEntries,costsBySku,rate,platform);
  const unallocatedEntries = [];
  for (const entry of allEntries) {
    if (!entry.postingNumber) {
      if (inRange(entry.date)) unallocatedEntries.push(entry);
    }
    else {
      if (dateBasis === 'accrual' && !inRange(entry.date)) continue;
      if (!groups.has(entry.postingNumber)) groups.set(entry.postingNumber, []);
      groups.get(entry.postingNumber).push(entry);
    }
  }
  if (dateBasis === 'order') for (const posting of ordersByPosting.keys()) if (!groups.has(posting)) groups.set(posting, []);
  if (dateBasis === 'accrual') for (const [posting,credits] of recoveries) if(!groups.has(posting)&&credits.some(credit=>inRange(credit.date)))groups.set(posting,[]);
  const query = String(search).trim().toLocaleLowerCase();
  let orderDateMissingCount = 0;
  let firstOrderDate = null;
  const selectedOrders = [];
  for (const [posting, list] of groups) {
    const metadata = ordersByPosting.get(posting);
    const credits=(recoveries.get(posting)||[]).filter(credit=>dateBasis==='order'||inRange(credit.date));
    const firstDate = dateBasis === 'order' ? (metadata?.reportOrderDate??metadata?.orderDate) : (credits.length?[...list,...credits]:list).reduce((first, entry) => !first || entry.date < first ? entry.date : first, null);
    if (inRange(firstDate) && (!firstOrderDate || firstDate < firstOrderDate)) firstOrderDate = firstDate;
    const haystack = [posting, metadata?.marketplaceOrderId, ...list.flatMap(entry => [entry.sku, entry.offerId, entry.name]), ...(metadata?.products || []).flatMap(product => [product.sku, product.offerId, product.name])].join(' ').toLocaleLowerCase();
    if (query && !haystack.includes(query)) continue;
    if (dateBasis === 'order') {
      if (!firstDate) { orderDateMissingCount++; continue; }
      if (!inRange(firstDate)) continue;
    }
    const order = buildOrder(posting, list, costsBySku, rate, metadata, dateBasis);
    if(credits.length){
      order.restockCredits=credits.map(({_credit,...credit})=>credit);
      for(const credit of credits){
        order._knownCost-=credit._credit;
        order._costByDay.set(credit.date,(order._costByDay.get(credit.date)||0n)-credit._credit);
      }
      order.knownCost=money(order._knownCost);
      if(order.costComplete||!list.some(entry=>entry.category==='sale')){
        order.cost=order.knownCost;order.costComplete=true;
        order.flags=order.flags.filter(flag=>!['not_accrued','sale_outside_period'].includes(flag));
        if(!order.flags.includes('breakdown_review')){
          order.profit=money(order._net-order._fields.settlement-order._knownCost);
          order.status=order.flags.includes('refund_review')?'refund_review':'ready';
        }
      }else if(order.cost!==null){
        order.cost=order.knownCost;
        if(order.profit!==null)order.profit=money(order._net-order._fields.settlement-order._knownCost);
      }
      if(!list.length && dateBasis==='accrual'){
        order.date=credits.at(-1).date;
        order.accrualLabel='库存成本冲回';
        order.inventoryAdjustmentOnly=true;
      }
    }
    if (order.cost === null && metadata?.products.length) {
      order.registeredSkuCost = registeredOrderCost(metadata, costsBySku, rate);
    }
    if(platform==='wb'){
      const products=order.platformProducts;
      const amounts=products.map(product=>{
        if(product.orderSales==null || product.orderSales==='')return null;
        try{return cents(product.orderSales,'WB 订单参考价');}catch{return null;}
      });
      order.wbOrderAmount=amounts.length && amounts.every(amount=>amount!==null&&amount>=0n)
        ? money(amounts.reduce((sum,amount)=>sum+amount,0n)) : null;
    }
    if(platform==='ozon'&&dateBasis==='order')order.saleAccrualState=ozonSaleAccrualState(order);
    const matchesStatus=status==='not_accrued'?
      !order.cancelledOrder&&(order.saleAccrualState?Object.hasOwn(pendingSaleCounts,order.saleAccrualState):order.flags.includes('not_accrued')):
      status==='refund_review'?order.flags.includes('refund_review'):order.status===status;
    if (!status || status === 'all' || matchesStatus) selectedOrders.push(order);
  }
  selectedOrders.sort((a, b) => b.date.localeCompare(a.date) || a.postingNumber.localeCompare(b.postingNumber));
  const fields = ZERO();
  let net = 0n;
  let knownCost = 0n;
  let knownProfit = 0n;
  let knownNetAccrual = 0n;
  let pendingNetAccrual = 0n;
  let pendingCount = orderDateMissingCount;
  let incompleteProfitCount = orderDateMissingCount;
  let estimatedOrderCount = 0;
  const missingCostSkus = new Set();
  let notAccruedCount = 0;
  const saleCounts={noEntryOrderCount:0,feeOnlyPendingCount:0,partialSalePendingCount:0};
  let accruedOrderCount = 0;
  let unallocated = 0n;
  let unallocatedSettlement = 0n;
  let settlementCount = 0;
  let unallocatedSettlementCount = 0;
  let storeExpenses = 0n;
  let storeIncome = 0n;
  const unallocatedPending = unallocatedEntries.some(entry => entry.category === 'sale' || entry.category === 'refund' || entry.rawType === '未分类差额（待核对）');
  const dayTotals = new Map();
  function totalsForDay(date) {
    if (!dayTotals.has(date)) dayTotals.set(date, { date, orderCount: 0, notAccruedCount: 0, entryCount: 0, sales: 0n, netAccrual: 0n, settlement: 0n, advertising: 0n, knownCost: 0n, refunds: 0n, refundAmount: 0n, refundReversal: 0n, refundEntryCount: 0, refundReversalEntryCount: 0, commission: 0n, logistics: 0n, other: 0n });
    return dayTotals.get(date);
  }
  function addEntry(entry, date) {
    const totals = totalsForDay(date);
    const amount = entry._cents;
    totals.entryCount++;
    totals.netAccrual += amount;
    const key = expenseKey(entry, platform);
    if (key === 'sale') totals.sales += amount;
    else if (key === 'settlement') totals.settlement += amount;
    else if (key === 'advertising') totals.advertising -= amount;
    else if (key === 'refund') {
      totals.refunds -= amount;
      totals.refundEntryCount++;
      if (amount < 0n) totals.refundAmount -= amount;
      else if (amount > 0n) { totals.refundReversal += amount; totals.refundReversalEntryCount++; }
    }
    else totals[FEE_KEYS.includes(key) ? key : 'other'] -= amount;
  }
  const activeOrders=dateBasis==='order'?selectedOrders.filter(order=>!order.cancelledOrder):selectedOrders;
  const cancelledOrders=dateBasis==='order'?selectedOrders.filter(order=>order.cancelledOrder):[];
  function recordOrder(order, cancelled=false) {
    // Count a posting once on its displayed date, even when its entries span multiple days.
    const totals = totalsForDay(order.date);
    if (cancelled) {
      totals.excludedCancelledCount=(totals.excludedCancelledCount??0)+1;
      totals.cancelledOrderNet=(totals.cancelledOrderNet??0n)+order._net-order._fields.settlement-order._knownCost;
    } else totals.orderCount++;
    if (order.cancelledBeforeShipment) totals.cancelledBeforeShipmentCount=(totals.cancelledBeforeShipmentCount || 0)+1;
    const saleCount=!cancelled&&pendingSaleCounts[order.saleAccrualState];
    if(saleCount){
      totals[saleCount]=(totals[saleCount]??0)+1;saleCounts[saleCount]++;
      totals.notAccruedCount++;notAccruedCount++;
    }
    if (!order.entries.length && !order.inventoryAdjustmentOnly) {
      if(!cancelled){ if(!order.saleAccrualState){totals.notAccruedCount++;notAccruedCount++;}pendingCount++; }
      return;
    }
    if(!cancelled)totals.bookedPostingCount=(totals.bookedPostingCount??0)+1;
    if(order.entries.length)accruedOrderCount++;
    if (!cancelled && (order.status === 'pending'||saleCount)) pendingCount++;
    for (const sku of order.missingCostSkus) missingCostSkus.add(sku);
    for (const field of FIELDS) fields[field] += order._fields[field];
    net += order._net;
    knownCost += order._knownCost;
    if (order.profit === null) {
      incompleteProfitCount++;
      pendingNetAccrual += order._net;
    } else {
      if (order.profitEstimated) estimatedOrderCount++;
      knownProfit += order._net - order._fields.settlement - order._knownCost;
      knownNetAccrual += order._net;
    }
    if (dateBasis === 'order') totals.knownCost += order._knownCost;
    else for (const [date, cost] of order._costByDay) totalsForDay(date).knownCost += cost;
    for(const credit of order.restockCredits||[]){
      const day=totalsForDay(dateBasis==='order'?order.orderDate:credit.date);
      day.restockCredit=(day.restockCredit||0n)+cents(credit.amountRub,'可售退回成本');
    }
    for (const entry of groups.get(order.postingNumber)) {
      addEntry(entry, dateBasis === 'order' ? order.orderDate : entry.date);
      if (entry.category === 'settlement') settlementCount++;
    }
  }
  for (const order of activeOrders) recordOrder(order);
  const knownOrderProfit = knownProfit, eligibleAccruedOrderCount=accruedOrderCount;
  const incompleteOrderProfitCount = incompleteProfitCount;
  const showOrderBridge=dateBasis==='order'&&['ozon','wb'].includes(platform);
  const orderDays=showOrderBridge?new Map([...dayTotals].map(([date,totals])=>[date,{...totals}])):null;
  const orderMissingCostSkus=new Set(missingCostSkus);
  for (const order of cancelledOrders) recordOrder(order,true);
  for (const entry of unallocatedEntries) {
    if (showOrderBridge && entry.category !== 'settlement') {
      const day = totalsForDay(entry.date);
      day.storeFeeEntryCount=(day.storeFeeEntryCount??0)+1;
      day.storeNetExpense = (day.storeNetExpense ?? 0n) - entry._cents;
      if (expenseKey(entry, platform) === 'advertising') day.storeAdvertising = (day.storeAdvertising ?? 0n) - entry._cents;
    }
    unallocated += entry._cents;
    if (entry.category === 'settlement') {
      unallocatedSettlement += entry._cents;
      unallocatedSettlementCount++;
    } else if (entry._cents < 0n) storeExpenses -= entry._cents;
    else storeIncome += entry._cents;
    fields[CATEGORY_FIELD[entry.category]] += entry._cents;
    net += entry._cents;
    if (entry.category === 'settlement') settlementCount++;
    addEntry(entry, entry.date);
  }
  if (unallocatedPending) {
    pendingCount++;
    incompleteProfitCount++;
    pendingNetAccrual += unallocated;
  } else {
    knownProfit += unallocated - unallocatedSettlement;
    knownNetAccrual += unallocated;
  }
  const reportZone=projectOrders?orderTimeZone:'Europe/Moscow';
  const orderTimeZoneFallbackCount=selectedOrders.filter(order=>order.orderTimeZoneFallback).length;
  const warnings = [dateBasis === 'order'
    ? `按下单日期（${reportZone}）筛选订单并纳入其所有已同步流水；成本按原平台下单日的生效版本匹配。未分配广告、仓储、订阅等店铺费用按平台入账日期归集，不是标准现金流月报；后续费用和退款可能改变利润。`
    : '按所选期间的财务入账日筛选流水；成本优先按已知下单日生效记录匹配，缺少下单日期时才按销售入账日匹配。金额不是银行实际到账，也不是订单全生命周期利润。', '退款不自动冲回进货成本；官方仓确认可售的退回件按原单已扣成本冲回。'];
  if(projectOrders&&orderTimeZoneFallbackCount)warnings.push(`${orderTimeZoneFallbackCount} 单缺少带时区的有效下单时刻，沿用原平台订单日期。`);
  if (incompleteProfitCount) warnings.push(dateBasis === 'order'
    ? '存在无法计算的项目，完整利润暂不提供；可计算部分包含已入账订单的暂估利润与可确认的期间店铺经营收支。'
    : '存在无法计算的项目，完整利润暂不提供；可计算部分包含已入账订单的暂估利润及可确认的未分配入账。');
  if (missingCostSkus.size) warnings.push(`${missingCostSkus.size} 个 SKU 没有SKU成本，当前可计算利润未扣该项成本；${estimatedOrderCount} 个订单按已知成本暂估利润。请补充：${[...missingCostSkus].sort().join('、')}。`);
  if (incompleteProfitCount) warnings.push('暂估总利润按全部当前选入销售额减全部已入账净花费及已知进货成本计算，包含仅费用、仅退款和未分配店铺费用；缺失成本仍未扣除，不能用可计算订单的利润子集替代总额。未入账订单不生成虚构金额。');
  if (dateBasis === 'order') warnings.push(`期间未分配店铺收支 ${money(unallocated).toFixed(2)} ${displayCurrency}（经营费用 ${money(storeExpenses).toFixed(2)} ${displayCurrency}、经营收入/正向调整 ${money(storeIncome).toFixed(2)} ${displayCurrency}）计入总净入账与总经营利润，但不任意分摊到单笔订单。`);
  else if (unallocatedEntries.length) warnings.push('未关联订单的入账单独计入汇总，不按订单搜索或状态筛选；未自动分摊到订单。');
  if (unallocatedPending) warnings.push('未分配入账包含销售、退款或未解释差额，作为一个待核算项目。');
  if (notAccruedCount) warnings.push(platform==='ozon'&&dateBasis==='order'?
    `待销售入账 ${notAccruedCount} 单，其中无流水 ${saleCounts.noEntryOrderCount} 单、仅有费用 ${saleCounts.feeOnlyPendingCount} 单、部分商品已入账 ${saleCounts.partialSalePendingCount} 单。已发生的费用和销售保留在实际账本。`:
    `暂入账 ${notAccruedCount} 单，尚无已同步财务流水，不计入实际销售、成本或利润；符合条件的订单预估另行列示。`);
  if (orderDateMissingCount) warnings.push(`账本中 ${orderDateMissingCount} 个订单缺少可靠下单日期，无法判断是否属于所选期间，已排除并计入待核算；请补齐订单元数据，未用入账日期代替。`);
  if (settlementCount) warnings.push(`资金结算调整共 ${settlementCount} 条，净额 ${money(fields.settlement).toFixed(2)} ${displayCurrency}，保留在平台净入账中，但不计入经营利润。当前分类依据 Ozon type_id=72 SetOff（Взаимозачет требований между Договорами，合同间债权抵销）；请核对实际合同及对应费用是否已单独入账。未明确分类的类型仍保留在经营核算中。`);
  if (dateBasis === 'order' && unallocatedSettlementCount) warnings.push(`未分配店铺收支另含 ${unallocatedSettlementCount} 条合同资金抵销，净额 ${money(unallocatedSettlement).toFixed(2)} ${displayCurrency}，保留在总净入账中但不计经营费用；type_id=72 SetOff 分类仍需核对实际合同及对应费用。`);
  const expenseBuilder=createExpenseDetailBuilder({rubPerCny:rateValue,platform,currency:displayCurrency,classify:entry=>expenseKey(entry,platform)});
  const selectedEntries=[...selectedOrders.flatMap(order=>groups.get(order.postingNumber)),...unallocatedEntries];
  const selectedRefunds = refundTotals(selectedEntries);
  const orders = selectedOrders.map(({ _fields, _net, _knownCost, _costByDay, ...order }) => ({...order,expenseDetails:expenseBuilder.summarize(groups.get(order.postingNumber))}));
  for (const order of orders) for (const key of ['refunds', ...REFUND_AMOUNTS]) order[key + 'Cny'] = toCny(order[key] === null ? null : cents(order[key], key));
  const orderFinance = platform === 'yandex' && dateBasis === 'order' ? orderFinanceView({snapshots:orderFinanceSnapshots,orders,costs,rubPerCny:rateValue,from,to}) : null;
  const operating = platform === 'yandex' && dateBasis === 'order' ? yandexOrderEstimate({orders:orderMetadata,selectedOrders:orders,entries,snapshots:orderFinanceSnapshots,costs,rubPerCny:rateValue,from,to}) : null;
  if(orderFinance)for(const order of orders)if(orderFinance.byPosting.has(order.postingNumber))order.financeSnapshot=orderFinance.byPosting.get(order.postingNumber);
  if(platform==='yandex' && paymentRegister.length){
    const byOrder=new Map();
    for(const row of paymentRegister){if(!byOrder.has(row.postingNumber))byOrder.set(row.postingNumber,[]);byOrder.get(row.postingNumber).push(row);}
    for(const order of orders)if(byOrder.has(order.postingNumber))order.paymentRegister=paymentRegisterView({rows:byOrder.get(order.postingNumber),orders:[ordersByPosting.get(order.postingNumber)].filter(Boolean),selectedOrders:[order],dateBasis,from,to,rubPerCny:rateValue});
  }
  const noAccruedEvidence = dateBasis === 'order' && accruedOrderCount === 0 && unallocatedEntries.length === 0 && (notAccruedCount > 0 || orderDateMissingCount > 0);
  const totals = noAccruedEvidence ? Object.fromEntries(FIELDS.map(field => [field, null])) : fieldsAsMoney(fields);
  const aggregateMoney = value => noAccruedEvidence ? null : money(value);
  const expenseSummary = summarizeExpenses(selectedEntries, knownCost, missingCostSkus.size, orderDateMissingCount > 0 || selectedOrders.some(order => order.entries.length > 0 && !order.costComplete) || unallocatedPending, noAccruedEvidence, platform);
  const hasEconomicEvidence = selectedOrders.some(order=>order.inventoryAdjustmentOnly) || accruedOrderCount > 0 || unallocatedEntries.length > 0;
  const hasAccrualEvidence = accruedOrderCount > 0 || unallocatedEntries.length > 0;
  const provisional = net - fields.settlement - knownCost;
  const sortedDays = [...dayTotals.values()].sort((a, b) => a.date.localeCompare(b.date));
  const ozonMarket = platform==='ozon' ? sellerMarket('ozon',settings) : null;
  const forecast = dateBasis === 'order' ? forecastOrders(selectedOrders, ordersByPosting, allEntries, costsBySku, rate, platform, forecastDetailPostingNumber,ozonMarket,displayCurrency) : null;
  const orderBridge=showOrderBridge?orderProfitBridge(sortedDays,orderDays,forecast,orderMissingCostSkus,toCny):null;
  const orderSales=platform==='ozon'?attachOzonOrderPricing(orders,dateBasis,toCny,ozonMarket):operating?.orderSales??null;
  if(platform==='ozon'&&orderBridge)attachOzonSalesReconciliation(orders,forecast,orderBridge,orderSales,toCny);
  if (dateBasis === 'order' && platform === 'ozon') for (const order of activeOrders) {
    const day = dayTotals.get(order.date);
    const estimate = forecast.byPosting.get(order.postingNumber);
    const actualNet = order._net - order._fields.settlement - order._knownCost;
    if (order.entries.length && order.entries.every(entry => ['commission','logistics','other'].includes(entry.category))) {
      day.feeOnlyOrderCount = (day.feeOnlyOrderCount ?? 0) + 1;
    }
    if (estimate?.available || (!estimate && order.profit !== null)) {
      day.matchedOrderCount = (day.matchedOrderCount ?? 0) + 1;
      day.matchedOrderProfit = (day.matchedOrderProfit ?? 0n) + (estimate ? cents(estimate.profit, '预计订单利润') : actualNet);
    } else {
      if (estimate?.excluded) day.excludedOrderCount = (day.excludedOrderCount ?? 0) + 1;
      // The published subset retains actual refunds/cancellation fees and omits
      // debits from pending orders whose revenue could not be estimated.
      if (!estimate || estimate.excluded) day.otherOrderNet = (day.otherOrderNet ?? 0n) + actualNet;
    }
  }
  // The funds view also needs the Yandex net receivable for fee-only orders.
  // Keep the internal lookup out of JSON and leave the public profit estimate intact.
  if (operating) for (const order of orders) {
    const estimate = operating.byPosting.get(order.postingNumber);
    if (estimate) Object.defineProperty(order, 'fundsEstimate', { value: estimate });
  }
  for (const order of orders) {
    if (platform !== 'yandex') {
      const estimate = forecast?.byPosting.get(order.postingNumber);
      if (estimate) order.estimate = estimate;
    } else if ((!order.cancelledOrder || !order.entries.length) && operating?.byPosting.has(order.postingNumber)) {
      const source = operating.byPosting.get(order.postingNumber);
      const available = (order.cancelledBeforeShipment || !source.excluded) && Number.isFinite(source.profit);
      const estimate = { ...source, available, minimumHistoricalPostings: MIN_FORECAST_POSTINGS };
      // Unavailable detail estimates are one absent monetary group. Partial
      // evidence remains in the existing financial and operating report views.
      if (!available) for (const key of ORDER_ESTIMATE_AMOUNTS) estimate[key] = estimate[key + 'Cny'] = null;
      order.estimate = estimate;
    }
  }
  if (forecast) {
    const { pendingProfit } = forecast;
    const combinedProfit = pendingProfit === null ? null : pendingProfit + (hasAccrualEvidence ? provisional : 0n);
    Object.assign(forecast.summary, {
      pendingProfit: pendingProfit === null ? null : money(pendingProfit), pendingProfitCny: toCny(pendingProfit),
      combinedProfit: combinedProfit === null ? null : money(combinedProfit), combinedProfitCny: toCny(combinedProfit),
    });
  }
  let advertising = 0n;
  const trend = sortedDays.map(({ date, orderCount, notAccruedCount, entryCount, sales, netAccrual, settlement, advertising: ads, knownCost, refunds, refundAmount, refundReversal, refundEntryCount, refundReversalEntryCount, commission, logistics, other }) => {
    advertising += ads;
    const profit = netAccrual - settlement - knownCost;
    const values = { sales, netExpenses: sales - profit, advertising: ads, profit, knownCost, netAccrual, refunds: -refunds, refundAmount, refundReversal, refundNet: refunds };
    const row = { date, orderCount, notAccruedCount, refundEntryCount, refundReversalEntryCount, excludedCancelledCount:dayTotals.get(date).excludedCancelledCount||0, cancelledBeforeShipmentCount:dayTotals.get(date).cancelledBeforeShipmentCount||0 };
    row.storeFeeEntryCount=dayTotals.get(date).storeFeeEntryCount??0;
    if(platform==='ozon'&&dateBasis==='order')for(const key of Object.keys(saleCounts))row[key]=dayTotals.get(date)[key]??0;
    if(orderBridge)row.orderAmounts=orderBridge.byDate.get(date);
    for (const [key, value] of Object.entries(values)) {
      const present=entryCount||dayTotals.get(date).restockCredit && ['knownCost','profit','netExpenses'].includes(key);
      row[key] = present ? money(value) : null;
      row[key + 'Cny'] = toCny(present ? value : null);
    }
    row.estimate = null;
    if (operating) row.operatingEstimate = operating.days.get(date) ?? null;
    const dayForecast = forecast?.days.get(date);
    if (dayForecast) {
      const { estimatedOrderCount, missingOrderCount, fallbackOrderCount, missingCostSkus } = dayForecast;
      const estimatedSales = sales + dayForecast.sales;
      const estimatedExpenses = values.netExpenses + dayForecast.commission + dayForecast.logistics + dayForecast.other + dayForecast.knownCost;
      const estimate = {
        estimatedOrderCount, missingOrderCount, fallbackOrderCount, missingCostSkuCount: missingCostSkus.size,
        partial: Boolean(missingOrderCount || missingCostSkus.size),
      };
      for (const [key, value] of Object.entries({
        sales: estimatedSales, netExpenses: estimatedExpenses, advertising: ads, profit: estimatedSales - estimatedExpenses,
        refunds, commission: commission + dayForecast.commission, logistics: logistics + dayForecast.logistics,
        other: other + dayForecast.other, knownCost: knownCost + dayForecast.knownCost, forecastSales: dayForecast.sales,
      })) {
        const present = entryCount || estimatedOrderCount || dayForecast.unshippedWithoutEntries;
        estimate[key] = present ? money(value) : null;
        estimate[key + 'Cny'] = toCny(present ? value : null);
      }
      const availableExpenses = estimatedExpenses - dayForecast.omittedNetExpenses;
      const availablePresent = estimatedOrderCount > 0 || dayForecast.unshippedWithoutEntries > 0 || entryCount > dayForecast.omittedEntryCount;
      estimate.availableOrderCount = platform === 'ozon' ? dayTotals.get(date).matchedOrderCount ?? 0 : orderCount - missingOrderCount;
      estimate.unavailableOrderCount = orderCount - estimate.availableOrderCount;
      estimate.available = { basis: 'calculable-order-subset-plus-known-store-fees', partial: Boolean(missingOrderCount || missingCostSkus.size), orderCount: estimate.availableOrderCount, missingCostSkuCount: missingCostSkus.size };
      for (const [key,value] of Object.entries({sales:estimatedSales,netExpenses:availableExpenses,profit:estimatedSales-availableExpenses,advertising:ads-dayForecast.omittedAdvertising,knownCost:knownCost+dayForecast.knownCost-dayForecast.omittedKnownCost})) {
        estimate.available[key] = availablePresent ? money(value) : null;
        estimate.available[key+'Cny'] = toCny(availablePresent ? value : null);
      }
      row.estimate = estimate;
    }
    if (dateBasis === 'order' && platform === 'ozon') {
      const day = dayTotals.get(date);
      const matchedOrderCount = day.matchedOrderCount ?? 0;
      const knownNet = row.estimate ? row.estimate.available.profit : row.profit;
      row.orderProfitBreakdown = {
        matchedOrderCount, excludedOrderCount: day.excludedOrderCount ?? 0, unmatchedOrderCount: orderCount - matchedOrderCount, feeOnlyOrderCount: day.feeOnlyOrderCount ?? 0,
        orderProfit: matchedOrderCount ? money(day.matchedOrderProfit) : null,
        storeNetExpense: day.storeNetExpense !== undefined ? money(day.storeNetExpense) : null,
        storeAdvertising: day.storeAdvertising !== undefined ? money(day.storeAdvertising) : null,
        otherOrderNet: day.otherOrderNet ? money(day.otherOrderNet) : null,
        netAfterStore: knownNet,
      };
    }
    return row;
  });
  const cnySummary = { rate: Number(rateValue), rateIsDefault };
  for (const [key, value] of Object.entries({ sales: fields.sales, netExpenses: fields.sales - provisional, advertising, profit: provisional, knownCost, netAccrual: net, refunds: fields.refunds, ...Object.fromEntries(REFUND_AMOUNTS.map(key => [key, selectedRefunds[key]])) })) {
    cnySummary[key] = toCny(hasAccrualEvidence || hasEconomicEvidence&&['knownCost','profit','netExpenses'].includes(key) ? value : null);
  }
  return attachExpenseEntries({
    platform, displayCurrency, dateBasis, timeZone:reportZone,orderTimeZone:platform==='ozon'?(orderTimeZone??'Europe/Moscow'):'Europe/Moscow', firstOrderDate,
    expenseDetails:expenseBuilder.summarize(selectedEntries),
    expenseSummary, cnySummary, trend, forecast: forecast?.summary ?? null,
    profitBridge: orderBridge?.summary??null,
    orderFinanceSummary: orderFinance?.summary ?? null,
    paymentRegister: platform === 'yandex' ? paymentRegisterView({rows:paymentRegister,orders:orderMetadata,selectedOrders:orders,dateBasis,from,to,search,status,rubPerCny:rateValue}) : null,
    operatingForecast: operating?.summary ?? null,
    orderRefunds: operating ? yandexOrderRefunds(orders,orderFinanceSnapshots,toCny) : null,
    orderSales,
    summary: {
      ...totals,
      ...publicRefunds(selectedRefunds, !noAccruedEvidence),
      netAccrual: aggregateMoney(net),
      operatingAccrual: aggregateMoney(net - fields.settlement),
      knownCost: aggregateMoney(knownCost),
      profit: incompleteProfitCount ? null : aggregateMoney(knownProfit),
      provisionalProfit: hasEconomicEvidence ? money(provisional) : null,
      orderProfit: incompleteOrderProfitCount || (!accruedOrderCount && notAccruedCount) ? null : aggregateMoney(knownOrderProfit),
      knownOrderProfit: aggregateMoney(knownOrderProfit),
      profitEstimated: estimatedOrderCount > 0,
      estimatedOrderCount, missingCostSkuCount: missingCostSkus.size, incompleteProfitCount,
      knownProfit: aggregateMoney(knownProfit),
      knownNetAccrual: aggregateMoney(knownNetAccrual),
      pendingNetAccrual: aggregateMoney(pendingNetAccrual),
      pendingCount,
      notAccruedCount, accruedOrderCount:eligibleAccruedOrderCount, orderDateMissingCount,orderTimeZoneFallbackCount,
      ...(platform==='ozon'&&dateBasis==='order'?saleCounts:{}),
      orderCount: activeOrders.length, excludedCancelledCount:cancelledOrders.length,
      cancelledBeforeShipmentCount: orders.filter(order=>order.cancelledBeforeShipment).length,
      unallocated: money(unallocated),
      unallocatedOperating: money(unallocated - unallocatedSettlement),
      storeExpenses: money(storeExpenses), storeIncome: money(storeIncome), storeOperatingNet: money(unallocated - unallocatedSettlement),
      unallocatedCount: unallocatedEntries.length,
      unallocatedPending,
      currency: displayCurrency,
    },
    orders,
    daily: sortedDays.filter(day => day.entryCount).map(({ date, netAccrual }) => ({ date, netAccrual: money(netAccrual) })),
    categories: FIELDS.map(field => ({ name: CATEGORY_NAMES[field], key: field, value: totals[field] })),
    warnings,
  },selectedEntries,expenseBuilder);
}
