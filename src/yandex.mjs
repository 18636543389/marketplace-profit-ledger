import { createHash } from 'node:crypto';
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';
import { crc32, inflateRawSync } from 'node:zlib';
import { normalizePaymentRegister } from './yandex-payment-register.mjs';
import {yandexCurrency,yandexRubCents,yandexReportCurrency,yandexTransactionAmount} from './yandex-money.mjs';
import {readYandexCnyPaymentSheet} from './yandex-payment-sheet.mjs';

const API = 'https://api.partner.market.yandex.ru';
const GENERATE = '/v2/reports/united-netting/generate';
const GENERATE_ORDERS = '/v2/reports/united-orders/generate';
const GENERATE_SERVICES = '/v2/reports/united-marketplace-services/generate';
export const YANDEX_OPERATING_SCOPE = 'yandex-order-payments-and-marketplace-services-v1';
const DAY = 86_400_000;
const MAX_ZIP = 40 * 1024 * 1024;
const MAX_SHEET = 100 * 1024 * 1024;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const record = o => o !== null && typeof o === 'object' && !Array.isArray(o);
const txt = value => typeof value === 'string' ? value.trim() : '';
const sha = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const keyText = value => txt(value).toLocaleLowerCase('ru').replaceAll('ё', 'е');
const fail = (msg, code = 'SCHEMA_ERROR') => new YandexError(msg, code);
const isoDay = time => new Date(time).toISOString().slice(0, 10);
const moscow = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit' });

export class YandexError extends Error {
  constructor(message, code) { super(message); this.name = 'YandexError'; this.code = code; }
}
function rateLimitError(headers,now){
  const raw=headers?.get?.('retry-after'),seconds=raw?Number(raw):NaN;
  const delay=Number.isFinite(seconds)?seconds*1000:raw?Date.parse(raw)-now:NaN;
  const millis=Math.min(7*DAY,Number.isFinite(delay)&&delay>0?delay:60_000);
  return Object.assign(fail('Yandex 请求达到平台限额，已暂停并等待冷却后重试。','RATE_LIMIT'),{status:429,retryAt:new Date(now+millis).toISOString(),retryAfterSeconds:Math.ceil(millis/1000)});
}

function positiveId(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  const s = String(value).trim();
  return /^[1-9]\d*$/.test(s) && Number.isSafeInteger(Number(s)) ? s : '';
}

function day(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw fail('Yandex 日期须为 YYYY-MM-DD。', 'INVALID_DATE');
  const t = Date.parse(value + 'T00:00:00Z');
  if (!Number.isFinite(t) || isoDay(t) !== value) throw fail('Yandex 日期无效。', 'INVALID_DATE');
  return t;
}

function range(from, to, max) {
  const start = day(from), end = day(to), days = (end - start) / DAY + 1;
  if (start < Date.UTC(2022, 0, 1) || days < 1 || days > max) throw fail('Yandex 同步日期超出支持范围。', 'INVALID_DATE');
  return { start, end, days };
}

export function validateYandexFinanceRange({ from, to, now = Date.now() }) {
  const requested = range(from, to, 365);
  if (!Number.isFinite(now)) throw fail('Yandex 当前日期无效。', 'INVALID_DATE');
  const parts = Object.fromEntries(moscow.formatToParts(new Date(now)).map(part => [part.type, part.value]));
  const availableTo = [parts.year, parts.month, parts.day].join('-');
  const availableFrom = isoDay(day(availableTo) - 89 * DAY);
  if (to > availableTo) throw Object.assign(fail('Yandex 财务结束日期不能晚于莫斯科今天 ' + availableTo + '。', 'INVALID_DATE'), {status:400,availableTo});
  return { ...requested, standardOrdersFrom:availableFrom, mediumOrdersFrom:isoDay(day(availableTo)-399*DAY), availableTo };
}

// Keep the most recent observation for each source and date, including
// explicit omissions. A later, narrower read must preserve adjacent history.
export function mergeYandexReportCoverage(previous=[],incoming=[]){
  const days=new Map();
  for(const row of [...previous,...incoming]){
    if(!['orders','services','payments'].includes(row.source)||!['DONE','NO_DATA','ACCESS_DENIED'].includes(row.status)||
      !Number.isFinite(Date.parse(row.observedAt)))throw fail('Yandex 报告覆盖记录无效。');
    const {start,end}=range(row.from,row.to,366);
    for(let cursor=start;cursor<=end;cursor+=DAY){
      const date=isoDay(cursor),key=row.source+date,old=days.get(key);
      if(!old||old.observedAt<=row.observedAt)days.set(key,{...row,from:date,to:date});
    }
  }
  const output=[];
  for(const [,row] of [...days].sort(([a],[b])=>a.localeCompare(b))){
    const last=output.at(-1);
    if(last?.source===row.source&&last.status===row.status&&last.observedAt===row.observedAt&&day(last.to)+DAY===day(row.from))last.to=row.to;
    else output.push(row);
  }
  return output;
}

export function validateYandexRankingRange({ from, to, now = Date.now(), historyDays = 400 }) {
  const requested = range(from, to, 400);
  if (!Number.isFinite(now) || ![90, 400].includes(historyDays)) throw fail('Yandex 排名账期参数无效。', 'INVALID_DATE');
  const availableTo = new Intl.DateTimeFormat('sv-SE', {timeZone:'Europe/Moscow'}).format(new Date(now));
  const availableFrom = isoDay(day(availableTo) - (historyDays - 1) * DAY);
  if (to > availableTo || from < availableFrom) {
    throw Object.assign(fail('Yandex 竞争排名可查日期为 ' + availableFrom + ' 至 ' + availableTo + '（最近 ' + historyDays + ' 天）。', 'INVALID_DATE'), {status:400, availableFrom, availableTo, historyDays});
  }
  return requested;
}

function timestamp(value) {
  const s = txt(value);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(s) || !Number.isFinite(Date.parse(s))) return null;
  day(s.slice(0, 10));
  return s;
}

function orderTime(value) {
  const s = txt(value);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    day(s);
    return { orderAt: null, orderDate: s };
  }
  const orderAt = timestamp(s);
  if (!orderAt) throw fail('Yandex 订单没有提供有效的创建日期。', 'ORDER_DATE_MISSING');
  const parts = Object.fromEntries(moscow.formatToParts(new Date(orderAt)).map(part => [part.type, part.value]));
  return { orderAt, orderDate: [parts.year, parts.month, parts.day].join('-') };
}

function transactionDay(value) {
  const s = txt(value);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) { day(s); return s; }
  if (timestamp(s)) return orderTime(s).orderDate;
  if (/^\d{4}-\d{2}-\d{2}[ T](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?$/.test(s)) { day(s.slice(0, 10)); return s.slice(0, 10); }
  const ru = /^(\d{2})\.(\d{2})\.(\d{4})(?:[ T](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?)?$/.exec(s);
  if (!ru) throw fail('Yandex 支付流水的交易日期格式不受支持。');
  const result = [ru[3], ru[2], ru[1]].join('-');
  day(result);
  return result;
}

function cents(value) {
  if (typeof value !== 'number' && typeof value !== 'string') throw fail('Yandex 支付流水缺少交易金额。', 'MONEY_ERROR');
  const m = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(String(value));
  if (!m || (m[3] || '').slice(2).replaceAll('0', '')) throw fail('Yandex 交易金额格式或精度不受支持。', 'MONEY_ERROR');
  const n = BigInt(m[2]) * 100n + BigInt((m[3] || '').padEnd(2, '0').slice(0, 2));
  if (n > BigInt(Number.MAX_SAFE_INTEGER)) throw fail('Yandex 交易金额精度不可靠。', 'MONEY_ERROR');
  return m[1] === '-' ? -n : n;
}

function money(n) {
  const abs = n < 0n ? -n : n;
  return (n < 0n ? '-' : '') + abs / 100n + '.' + String(abs % 100n).padStart(2, '0');
}

const count = n => Number.isSafeInteger(n) && n > 0 ? n : null;

function reportMoney(row,field,original,{businessCurrency,rubPerCny}) {
  const currency=yandexReportCurrency(row,field,businessCurrency);
  return {rub:yandexRubCents(original,currency,rubPerCny),evidence:currency==='CNY'
    ? {originalCurrency:currency,originalAmount:money(original),rubPerCny:rubPerCny??10,fxSource:rubPerCny==null?'default':'configured'}
    : {}};
}

// getBusinessOrders returns these as line totals, even for several units.
// Keep a missing or foreign-currency price from becoming a zero-ruble sale.
function orderLineSales(prices, rubPerCny) {
  if (!record(prices?.payment)) return null;
  let total = 0n;
  const currency=yandexCurrency(prices.payment.currencyId);
  if(!currency)return null;
  for (const part of [prices.payment, prices.cashback, prices.subsidy]) {
    if (part == null) continue;
    if (!record(part) || yandexCurrency(part.currencyId)!==currency) return null;
    try {
      const amount = cents(part.value);
      if (amount < 0n) return null;
      total += amount;
    } catch (error) {
      if (error.code === 'MONEY_ERROR') return null;
      throw error;
    }
  }
  if(total>BigInt(Number.MAX_SAFE_INTEGER))return null;
  return {yandexMerchandiseAmount:money(yandexRubCents(total,currency,rubPerCny)),originalCurrency:currency,originalAmount:money(total),
    ...(currency==='CNY'?{rubPerCny:rubPerCny??10,fxSource:rubPerCny==null?'default':'configured'}:{})};
}

function orderProduct(row,rubPerCny) {
  if (!record(row)) throw fail('Yandex 订单商品结构不受支持。');
  // BusinessOrderItemDTO uses offerId; older saved fixtures use shopSku.
  // Finance report rows still use shopSku and are normalized separately.
  const sku = txt(row.offerId) || txt(row.shopSku);
  const amount = orderLineSales(row.prices,rubPerCny);
  return { sku, offerId: sku, name: txt(row.offerName), quantity: count(row.count),
    ...amount };
}

function publicCampaign(shop) {
  return { id: positiveId(shop.id), domain: txt(shop.domain),
    business: { id: positiveId(shop.business?.id), name: txt(shop.business?.name) },
    placementType: txt(shop.placementType), apiAvailability: txt(shop.apiAvailability) };
}

function normalizedOrder(row, campaignId,rubPerCny) {
  if (!record(row) || positiveId(row.campaignId) !== campaignId) throw fail('Yandex 订单店铺与选定店铺不符。', 'SHOP_MISMATCH');
  const postingNumber = positiveId(row.orderId);
  if (!postingNumber || !Array.isArray(row.items)) throw fail('Yandex 订单缺少有效编号或商品数组。');
  return { postingNumber, ...orderTime(row.creationDate), orderDateSource: 'yandex.creationDate', deliverySchema: 'YANDEX', status: txt(row.status),
    ...(['FBY','FBS','DBS','EXPRESS','LAAS'].includes(row.programType)?{yandexProgramType:row.programType}:{}),
    ...(['PERSON','BUSINESS'].includes(row.buyerType)?{yandexBuyerType:row.buyerType}:{}),
    ...(['MARKET','OZON','WILDBERRIES','OTHER'].includes(row.sourcePlatform)?{yandexSourcePlatform:row.sourcePlatform}:{}),
    ...(row.substatus?{yandexSubstatus:txt(row.substatus)}:{}), yandexItemPricesChecked:true,yandexCurrencyPricesChecked:true, products: row.items.map(item=>orderProduct(item,rubPerCny)) };
}

const TRANSACTION_FIELDS = ['businessId', 'partnerId', 'model', 'transactionDate', 'transactionId', 'orderId', 'orderType', 'orderCreationDate', 'shopSku', 'offerOrServiceName', 'count', 'transactionSum', 'transactionType', 'transactionSource', 'paymentStatus', 'bankOrderDate', 'bankOrderId'];
const selectFields = (row, fields) => Object.fromEntries(fields.filter(field => Object.hasOwn(row, field)).map(field => [field, row[field]]));

function selectPaymentRows(rows, businessId, campaignId, warnings,verifiedShop) {
  // campaignId is the API technical ID; transaction_date.partnerId is the
  // seller cabinet store ID. The documented singleton campaignIds filter on
  // our own generated report is the binding evidence, never a name match.
  let reportPartnerId=campaignId,mapped=false;
  const explicit=rows.filter(row=>record(row)&&![null,undefined,''].includes(row.partnerId));
  const partners=new Set(explicit.map(row=>positiveId(row.partnerId)));
  if(partners.size&&!partners.has(campaignId)){
    const placement=txt(verifiedShop?.placementType).toUpperCase();
    const scoped=positiveId(verifiedShop?.id)===campaignId&&positiveId(verifiedShop?.business?.id)===businessId;
    if(!scoped||partners.size!==1||partners.has('')||!placement||!rows.every(row=>record(row)&&positiveId(row.businessId)===businessId)||!explicit.every(row=>txt(row.model).toUpperCase()===placement))throw fail('Yandex 支付报告未找到与所选店铺匹配且可唯一核对的归属，已保留原账本；请检查店铺和履约模式。','SHOP_MISMATCH');
    reportPartnerId=[...partners][0];mapped=true;
  }
  const selected = [];
  let shared = 0, other = 0;
  for (const row of rows) {
    if (!record(row) || positiveId(row.businessId) !== businessId) throw fail('Yandex 支付报告的业务 ID 与选定业务不符。', 'SHOP_MISMATCH');
    const partnerId = positiveId(row.partnerId);
    if (!partnerId && [null, undefined, ''].includes(row.partnerId)) { shared++; continue; }
    if (!partnerId) throw fail('Yandex 支付报告的店铺 ID 无效。', 'SHOP_MISMATCH');
    if (partnerId !== reportPartnerId) { other++; continue; }
    selected.push(row);
  }
  if (other && !selected.length) throw fail('Yandex 支付报告未找到与所选店铺匹配的交易；请核对店铺 ID 和报表中的店铺归属。', 'SHOP_MISMATCH');
  if (other) warnings.add('支付报告包含同一业务下其他店铺的交易，本店账本未保留这些交易。');
  if (shared) warnings.add('支付报告中有未标记店铺的交易，未分摊到本店；请在业务后台核对。');
  if(mapped)warnings.add('已按指定 API 店铺生成的单店报告核对报表店铺编号；两种编号不同，不影响本店交易归属。');
  return {rows:selected,identity:{businessId,campaignId,reportPartnerId,mappingMethod:mapped?'scoped-single-campaign-report':'matching-identifier'}};
}

// bankSum is repeated on a payment order's rows. Its description also permits
// withheld service amounts, so a bank number or settled status alone is insufficient.
export function yandexBankEvidence(rows, {identity, observedAt, noData = false,businessCurrency='RUB',rubPerCny=null}) {
  const source = 'Yandex 付款报告 · 已转账银行付款单';
  const scopeId = 'yandex:' + sha([identity.businessId, identity.campaignId]);
  const payments = new Map(), withdrawals = [];
  const result = {scopeId, withdrawals, coverage:[], balance:null, observedAt};
  // The period report contains both accrued and paid activity. A transaction
  // can appear in two periods; only its reconciled bank document proves a payout.
  if (noData || !Array.isArray(rows) || !rows.some(row => Object.hasOwn(row ?? {}, 'bankSum'))) return result;
  const executed = new Set(['переведен по графику выплат','переведен по графику платежей','根据回报时间表转移','已按付款计划转账']);
  const deductions = new Set(['удержан из платежей покупателей','удержан из платежа покупателя','已从买家付款中扣除']);
  for (const row of rows) {
    if (!record(row) || positiveId(row.businessId) !== identity.businessId) return result;
    const state = keyText(row.paymentStatus);
    if (!row.bankOrderDate) continue;
    let date;
    try { date = transactionDay(row.bankOrderDate); } catch { continue; }
    const bankId = positiveId(row.bankOrderId), owner = positiveId(row.partnerId);
    if (!bankId) continue;
    const groupKey = date + ':' + bankId;
    if (!payments.has(groupKey)) payments.set(groupKey, {date, bankId, owners:new Set(), sums:new Set(), total:0n, executed:false, valid:true});
    const group = payments.get(groupKey);
    group.owners.add(owner);
    try {
      const transaction=yandexTransactionAmount(row,businessCurrency),amount=cents(transaction.value),currency=transaction.currency;
      const bankAmount=cents(row.bankSum);
      const bankCurrency=yandexReportCurrency(row,'bankSum',businessCurrency);
      if(currency!==bankCurrency || group.currency && group.currency!==currency)group.valid=false;
      group.currency=currency;
      group.sums.add(bankAmount);
      if (executed.has(state) && amount >= 0n) group.executed = true;
      else if (!deductions.has(state) || amount > 0n) group.valid = false;
      group.total += amount;
    } catch { group.valid = false; }
  }
  for (const group of payments.values()) {
    if (!group.owners.has(identity.reportPartnerId)) continue;
    if (group.owners.size !== 1 || !group.valid || !group.executed || group.total <= 0n || group.sums.size !== 1 || !group.sums.has(group.total)) {
      continue;
    }
    // Preserve the business-wide bank document identity across duplicate local
    // bindings, independently of the API's campaign-to-cabinet shop mapping.
    const id = 'yandex-bank:'+sha([identity.businessId, group.date, group.bankId]);
    withdrawals.push({id, scopeId, date:group.date, amount:Number(yandexRubCents(group.total,group.currency,rubPerCny))/100, currency:'RUB', source,
      ...(group.currency==='CNY'?{originalCurrency:'CNY',originalAmount:money(group.total),rubPerCny:rubPerCny??10,fxSource:rubPerCny==null?'default':'configured'}:{})});
  }
  return result;
}

export function yandexArchivedBankEvidence(part, {businessId,campaignId,observedAt}) {
  const response = part?.response, identity = response?.identity;
  if (response?.status !== 'DONE' || response.sheet !== 'transaction_date' || !/^\/v2\/reports\/info\/[A-Za-z0-9_-]+$/.test(part.endpoint || '') ||
      identity?.businessId !== String(businessId) || identity?.campaignId !== String(campaignId) || !positiveId(identity?.reportPartnerId) ||
      !Array.isArray(response.rows) || !response.rows.some(row=>Object.hasOwn(row ?? {},'bankSum'))) return null;
  const evidence = yandexBankEvidence(response.rows,{from:part.from,to:part.to,identity,observedAt});
  // Old single-shop archives filter out unassigned rows before writing. Only
  // fully reconciled individual documents survive; they cannot certify gaps.
  return {...evidence,coverage:[]};
}

function paymentEntries(rows, { from, to, campaignId,...fx }, warnings) {
  const seen = new Map();
  const groups = new Map();
  const occurrences=new Map();let missingTransactionIds=0;
  let outside = 0, unknown = 0, ambiguous = 0;
  let missingAmount=0;
  for (const row of rows) {
    const date = transactionDay(row.transactionDate);
    if (date < from || date > to) { outside++; continue; }
    const rawTransactionId=row.transactionId;
    const transactionId = typeof rawTransactionId==='number'&&Number.isSafeInteger(rawTransactionId)&&rawTransactionId>=0?String(rawTransactionId):txt(rawTransactionId);
    const absentId=rawTransactionId===null||rawTransactionId===undefined||rawTransactionId==='';
    if(!transactionId&&!absentId)throw fail('Yandex 支付流水的交易编号格式或精度不可靠。');
    const type = keyText(row.transactionType), source = keyText(row.transactionSource);
    if (!type || !source) throw fail('Yandex 支付流水缺少方向或来源。');
    const transaction=yandexTransactionAmount(row,fx.businessCurrency);
    if(transaction.field===null){missingAmount++;continue;}
    let amount = cents(transaction.value), direction;
    if (type === 'начисление') {
      if (amount < 0n) throw fail('Yandex 交易金额方向与 начисление 冲突。', 'MONEY_ERROR');
      direction = 1;
    } else if (type === 'удержание') {
      direction = -1;
      if (amount > 0n) amount = -amount;
    } else if (['возврат','списание'].includes(type)) {
      if(amount>0n)throw fail('Yandex 退款或扣款金额方向不明确，已停止同步。','MONEY_ERROR');
      direction=-1;
    } else {
      throw fail('Yandex 支付流水出现未知交易方向，已停止同步。');
    }
    const sku = txt(row.shopSku);
    let postingNumber = positiveId(row.orderId);
    if (row.orderId !== null && row.orderId !== undefined && row.orderId !== '' && !postingNumber) throw fail('Yandex 支付流水订单编号精度不可靠。');
    // Buyer payments and their refunds have explicit order semantics. For other
    // sources orderId may be a shipment number, so avoid a speculative join.
    let category = 'other';
    if (source === 'платеж покупателя' && direction > 0 && postingNumber && sku) category = 'sale';
    else if (['возврат платежа покупателя', 'возврат компенсации за скидку', 'возврат компенсации за бонусы яндекс плюса'].includes(source) && direction < 0) category = 'refund';
    else if (source === 'компенсация расходов покупателя при возврате брака' && direction < 0) category = 'logistics';
    else if (source === 'компенсация за скидку' || source === 'компенсация за бонусы яндекс плюса') {
      // This belongs to the order, but may repeat the buyer line's unit count.
      // Keep it as compensation and never charge a second SKU cost.
      if (!sku) postingNumber = '';
    }
    else {
      if (postingNumber) { postingNumber = ''; ambiguous++; }
      unknown++;
    }
    const name = sku && ['sale', 'refund'].includes(category) ? txt(row.offerOrServiceName) : '';
    const quantity = category === 'sale' ? count(row.count) : null;
    const rawType = 'YANDEX: ' + txt(row.transactionSource);
    let id;
    if(absentId){
      const identityFields=transaction.field==='transactionSum'?TRANSACTION_FIELDS:[...TRANSACTION_FIELDS,transaction.field,...(transaction.field==='buyerAmount'?['buyerCurrency']:[])];
      const fingerprint=sha(identityFields.map(field=>[field,row[field]??null]));
      const occurrence=(occurrences.get(fingerprint)||0)+1;occurrences.set(fingerprint,occurrence);
      id='yandex-row:'+sha([campaignId,date,fingerprint,occurrence]);missingTransactionIds++;
    }else id = 'yandex:' + sha([campaignId, transactionId, date, postingNumber, sku, rawType]);
    const converted=reportMoney({currency:transaction.currency},transaction.field,amount,fx);
    const publicEntry = { id, date, postingNumber, sku, offerId: sku, name, category, amount: money(converted.rub), currency: 'RUB',...converted.evidence, quantity, quantitySource: quantity === null ? null : 'finance', rawType, deliverySchema: 'YANDEX', parentId: transactionId };
    if(absentId){publicEntry.sourceIdMissing=true;publicEntry.idSource='report-row-content-and-occurrence';}
    if(transaction.field==='buyerAmount')Object.assign(publicEntry,{sourceField:'buyerAmount',originalCurrency:transaction.currency,originalAmount:money(amount)});
    const old = seen.get(id);
    if (old) {
      if (sha(old) !== sha(publicEntry)) throw fail('Yandex 支付报告重复交易的金额、商品或数量冲突。', 'INCONSISTENT_DATA');
      continue;
    }
    seen.set(id, publicEntry);
    if (category === 'sale') {
      const k = JSON.stringify([postingNumber, sku]);
      const group = groups.get(k) || [];
      group.push(publicEntry); groups.set(k, group);
    }
  }
  // Multiple payments for the same order SKU can repeat its purchased quantity.
  // Avoid multiplying the COGS by number of payment lines.
  for (const group of groups.values()) if (group.length > 1) {
    for (const entry of group) { entry.quantity = null; entry.quantitySource = null; }
    warnings.add('有订单 SKU 对应多笔买家支付；已保留金额，未把重复数量计入成本。');
  }
  if (outside) warnings.add('支付报告可能按付款和到账时间跨期重复；只计入选定期间的交易日。');
  if(missingAmount)warnings.add('付款报告有 '+missingAmount+' 行未提供金额，仅保留原始记录待核。');
  if (unknown) warnings.add('未明确是商品销售或买家退款的交易计入其他费用或返还；补贴与折扣补偿未并入销售额。');
  if (ambiguous) warnings.add('部分支付记录的编号可能是发货单号，未自动分配到订单。');
  if(missingTransactionIds)warnings.add(`${missingTransactionIds} 条交易未提供平台交易编号；使用报表行内容与同值出现次序生成内部行键，保留同值交易，按完整日期范围替换防止重复入账。`);
  return [...seen.values()];
}

// Read one exact sheet in memory. Do not extract filenames to the filesystem.
export function readYandexReportSheets(zip) {
  const invalid = () => fail('Yandex 下载不是可读的 JSON 报告 ZIP。', 'REPORT_FORMAT_ERROR');
  if (!Buffer.isBuffer(zip) || zip.length < 22 || zip.length > MAX_ZIP) throw invalid();
  let eocd = zip.length - 22;
  const stop = Math.max(0, zip.length - 22 - 65535);
  for (; eocd >= stop; eocd--) if (zip.readUInt32LE(eocd) === 0x06054b50 && eocd + 22 + zip.readUInt16LE(eocd + 20) === zip.length) break;
  if (eocd < stop || zip.readUInt16LE(eocd + 4) !== 0 || zip.readUInt16LE(eocd + 6) !== 0) throw invalid();
  const size = zip.readUInt32LE(eocd + 12), central = zip.readUInt32LE(eocd + 16), files = zip.readUInt16LE(eocd + 10);
  if (central + size !== eocd || files < 1 || files > 100 || zip.readUInt16LE(eocd + 8) !== files) throw invalid();
  const found = {}; let pos = central, totalBytes = 0;
  try {
    for (let i = 0; i < files; i++) {
      if (pos + 46 > eocd || zip.readUInt32LE(pos) !== 0x02014b50) throw invalid();
      const flags = zip.readUInt16LE(pos + 8), method = zip.readUInt16LE(pos + 10);
      const expectedCRC = zip.readUInt32LE(pos + 16), compressed = zip.readUInt32LE(pos + 20), uncompressed = zip.readUInt32LE(pos + 24);
      const nameLength = zip.readUInt16LE(pos + 28), extras = zip.readUInt16LE(pos + 30), comment = zip.readUInt16LE(pos + 32);
      const local = zip.readUInt32LE(pos + 42), startName = pos + 46;
      pos = startName + nameLength + extras + comment;
      if (pos > eocd) throw invalid();
      const name = zip.toString('utf8', startName, startName + nameLength);
      if (!/^[a-zA-Z0-9_-]+\.json$/.test(name) || Object.hasOwn(found, name) || flags & 1 || ![0, 8].includes(method) || uncompressed > MAX_SHEET || (totalBytes += uncompressed) > 300 * 1024 * 1024 || local + 30 > central || zip.readUInt32LE(local) !== 0x04034b50) throw invalid();
      const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
      if (start + compressed > central) throw invalid();
      const source = zip.subarray(start, start + compressed);
      const plain = method === 8 ? inflateRawSync(source, { maxOutputLength: MAX_SHEET }) : source;
      if (plain.length !== uncompressed || crc32(plain) !== expectedCRC) throw invalid();
      const decoded = new TextDecoder('utf-8', { fatal: true }).decode(plain);
      const payload = JSON.parse(decoded);
      const rows = Array.isArray(payload) ? payload : record(payload) && Array.isArray(payload.rows) ? payload.rows : null;
      if (!rows || !rows.every(record)) throw invalid();
      found[name] = rows;
    }
  } catch { throw invalid(); }
  if (!Object.keys(found).length || pos !== eocd) throw invalid();
  return found;
}
function readPaymentSheet(zip) {
  const rows = readYandexReportSheets(zip)['transaction_date.json'];
  if (!rows) throw fail('Yandex 支付报告缺少 transaction_date.json。', 'REPORT_FORMAT_ERROR');
  return rows;
}

function downloadURL(value) {
  let url;
  try { url = new URL(value); } catch { throw fail('Yandex 未返回有效报告下载链接。', 'REPORT_DOWNLOAD_ERROR'); }
  const trusted = ['yandex.ru', 'yandex.net', 'yandexcloud.net', 'yandexcloud.ru', 'yandex.com'].some(domain => url.hostname === domain || url.hostname.endsWith('.' + domain));
  if (url.protocol !== 'https:' || !trusted || url.username || url.password || url.port) throw fail('Yandex 报告下载链接不在受信任的域名范围。', 'REPORT_DOWNLOAD_ERROR');
  return url;
}

// Native fetch can time out on this host's IPv6 route. Limit this transport
// to the Yandex client; never retry a report-generation POST after transmission.
function fetchYandexIPv4(url, { method, headers, body, signal }) {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(url, {
      method, family: 4, autoSelectFamily: false, rejectUnauthorized: true, signal,
      headers: body === undefined ? headers : { ...headers, 'Content-Length': Buffer.byteLength(body) },
    }, incoming => {
      const status = incoming.statusCode;
      if ([301, 302, 303, 307, 308].includes(status)) {
        incoming.destroy();
        reject(Object.assign(new Error('Yandex redirects are not followed'), { code: 'YANDEX_REDIRECT_BLOCKED', status }));
        return;
      }
      const responseHeaders = new Headers();
      for (let i = 0; i < incoming.rawHeaders.length; i += 2) responseHeaders.append(incoming.rawHeaders[i], incoming.rawHeaders[i + 1]);
      const noBody = [204, 205, 304].includes(status);
      const stream = noBody ? null : Readable.toWeb(incoming, { strategy: { highWaterMark: 64 * 1024, size: chunk => chunk.byteLength } });
      if (noBody) incoming.resume();
      resolve(new Response(stream, { status, headers: responseHeaders }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

const DOWNLOAD_RETRY_CODES = new Set(['TIMEOUT', 'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN', 'ENOTFOUND', 'EPIPE', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET', 'NETWORK_ERROR']);
const DOWNLOAD_SAFE_CODES = new Set([...DOWNLOAD_RETRY_CODES, 'YANDEX_REDIRECT_BLOCKED', 'CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'ERR_TLS_CERT_ALTNAME_INVALID']);
function downloadFailureCode(error, signal) {
  if (signal.aborted || ['TimeoutError', 'AbortError'].includes(error?.name) || error?.code === 'ABORT_ERR') return 'TIMEOUT';
  const code = error?.code || error?.cause?.code;
  return DOWNLOAD_SAFE_CODES.has(code) ? code : 'NETWORK_ERROR';
}

async function boundedBody(response, max) {
  const claimed = Number(response.headers.get('content-length'));
  if (Number.isFinite(claimed) && claimed > max) { await response.body?.cancel(); throw fail('Yandex 返回文件超过安全大小限制。', 'REPORT_TOO_LARGE'); }
  if (!response.body) throw fail('Yandex 返回空响应体。', 'SCHEMA_ERROR');
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > max) { await reader.cancel(); throw fail('Yandex 返回文件超过安全大小限制。', 'REPORT_TOO_LARGE'); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks, bytes);
}

const PAYMENT_LIMITATION = 'Yandex 当前只汇总支付报告中真实发生的交易，不代表完整销售额或全部应计费用。未结算服务费、独立营销账户、返款差异需在平台另核对。';
const paymentResult = (entries, rawResponses, warnings) => ({
  entries, rawResponses, warnings: [...warnings], financeComplete: false,
  financeScope: 'payment_transactions', requiresReview: true,
});

const PAYMENT_COMPONENTS = [
  ['buyerPayment', 'sale', '买家付款'], ['marketplaceDiscountPayment', 'other', '平台折扣补偿付款'],
  ['spasiboPayment', 'other', 'SberСпасибо 补偿付款'], ['yandexPlusPayment', 'other', 'Plus 积分补偿付款'],
  ['refundBuyerPayment', 'refund', '退回买家付款'], ['refundMarketplaceDiscountPayment', 'refund', '退回平台折扣补偿'],
  ['refundSpasiboPayment', 'refund', '退回 SberСпасибо 补偿'], ['refundYandexPlusPayment', 'refund', '退回 Plus 补偿'],
  ['defectRefundPayment', 'logistics', '瑕疵品退货补偿扣款'],
];
const MARGIN_COMPONENTS = [
  ['saleCommission', 'commission', '平台商品投放'], ['warehouseProcessing', 'logistics', '仓库处理'],
  ['loyaltyProgram', 'other', '忠诚计划与评价'], ['boost', 'advertising', '销售推广'],
  ['installment', 'commission', '分期付款'], ['buyerDelivery', 'logistics', '买家配送'],
  ['crossregionalDelivery', 'logistics', '中程运输'], ['buyerExpressDelivery', 'logistics', '极速配送'],
  ['crossborderDelivery', 'logistics', '跨境配送'], ['buyerPaymentAccept', 'commission', '收款手续费'],
  ['buyerPaymentTransfer', 'commission', '转款手续费'], ['orderIntake', 'logistics', '订单揽收'],
  ['orderProcessing', 'logistics', '分拣中心处理'], ['resupplyHandling', 'other', '未购与退货仓储'],
  ['returnResupply', 'logistics', '仓库退货处理'], ['expropriationResale', 'commission', '转售服务'],
];
// Only documented final costs are used. Tariffs, prepayments, components and
// netting offsets are not added again to the net service amount.
const SERVICE_SHEETS = {
  placement: ['totalAmount', 'serviceDateTime', 'commission', '商品投放'],
  sale_commission: ['totalAmount', 'serviceDateTime', 'commission', '销售委托'],
  item_booking: ['totalAmount', 'serviceDateTime', 'commission', '商品预订'],
  warehouse_processing: ['servicePrice', 'serviceDateTime', 'logistics', '仓库处理'],
  goods_acceptance: ['servicePrice', 'serviceDateTime', 'logistics', '货品入库'],
  loyalty_and_reviews: ['servicePrice', 'serviceDateTime', 'other', '忠诚计划与评价'],
  boost: ['servicePrice', 'serviceDate', 'other', '销售推广', 'advertising'],
  installment_plan: ['servicePrice', 'serviceDateTime', 'commission', '分期付款'],
  delivery: ['servicePrice', 'serviceDateTime', 'logistics', '买家配送'],
  crossregional_delivery: ['servicePrice', 'serviceDateTime', 'logistics', '中程运输'],
  express_delivery: ['servicePrice', 'serviceDateTime', 'logistics', '极速配送'],
  delivery_from_abroad: ['servicePrice', 'serviceDateTime', 'logistics', '跨境配送'],
  agency_commission_3pl: ['servicePrice', 'serviceDateTime', 'logistics', '第三方运输'],
  payment_accepting: ['servicePrice', 'serviceDateTime', 'commission', '收款手续费'],
  payment_transfer: ['servicePrice', 'serviceDateTime', 'commission', '转款手续费'],
  money_withdraw: ['servicePrice', 'serviceDateTime', 'commission', '转款委托'],
  intake_logistics: ['servicePrice', 'serviceDateTime', 'logistics', '订单揽收'],
  order_processing: ['servicePrice', 'serviceDate', 'logistics', '分拣中心处理'],
  order_processing_on_warehouse: ['servicePrice', 'serviceDate', 'logistics', '仓库订单处理'],
  storage_of_returns: ['servicePrice', 'serviceDate', 'other', '未购与退货仓储', 'storage'],
  reception_of_surplus: ['servicePrice', 'serviceDateTime', 'logistics', '超量入库'],
  product_marking: ['servicePrice', 'serviceDateTime', 'logistics', '商品贴标'],
  export_from_warehouse: ['servicePrice', 'serviceDateTime', 'logistics', '仓库提货'],
  utilization: ['servicePrice', 'serviceDateTime', 'other', '商品处置'],
  expropriation: ['fullPrice', 'dateTime', 'commission', '转售服务'],
  extended_service_access: ['servicePrice', 'serviceDate', 'other', '扩展服务'],
  business_subscription: ['servicePrice', 'serviceDate', 'other', '订阅', 'subscription'],
  personal_manager: ['servicePrice', 'serviceDate', 'other', '客户经理'],
  'paid_storage_before_31-05-22': ['paidStorage', 'serviceDate', 'other', '仓储', 'storage'],
  'paid_storage_after_01-06-22': ['paidStorage', 'serviceDate', 'other', '仓储', 'storage'],
  'paid_storage_after_01-09-26': ['paidStorage', 'serviceDate', 'other', '仓储', 'storage'],
  ...Object.fromEntries(['shelf', 'cpm-boost', 'product-banners', 'banners', 'pushes', 'popups', 'mailing', 'web', 'tv', 'yandex-market', 'pads'].map(name => [name, ['servicePrice', 'serviceDate', 'other', name, 'advertising']])),
};
const optionalMoney = value => value === null || value === undefined || value === '' ? 0n : cents(value);
// The CNY placement worksheet prints the final service fee as base less
// discounts, plus surcharges, less the joint-promotion deduction. Reconcile
// the source currency before accepting an otherwise unlabelled deduction.
function reconcilesCnyPlacement(row,netFee,offset) {
  if(row.amountWithoutBonuses==null || row.amountWithoutBonuses==='')return false;
  const fields=['amountWithoutBonuses','feeBenefitDiscount','qualityIndexAmount','decouplingPriceChange','individualDiscount','loyaltyDiscount'];
  try {
    if(['totalAmount',...fields].some(key=>row[key]!=null && yandexReportCurrency(row,key,'CNY')!=='CNY'))return false;
    const [base,discount,quality,smart,individual,loyalty]=fields.map(key=>optionalMoney(row[key]));
    return base-discount+quality+smart-individual-loyalty-offset===netFee;
  } catch(error) {
    if(['MONEY_ERROR','CURRENCY_ERROR'].includes(error.code))return false;
    throw error;
  }
}
const canonicalRecord = row => Object.fromEntries(Object.keys(row).sort().map(key => [key, row[key]]));
const MONEY_KEYS = ['cashRevenue', 'refunds', 'creditedPoints', 'pendingPoints'];
const emptyMoney = () => Object.fromEntries(MONEY_KEYS.map(key => [key, 0n]));
function reportIdentifier(value, label) {
  if (value === null || value === undefined || value === '') return '';
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
  if (typeof value === 'string' && value.trim()) return value.trim();
  throw fail('Yandex ' + label + '标识精度或格式不可靠。');
}

export function normalizeYandexOperatingReports({ orderSheets, serviceReports = [], from, to, orderFrom=from,businessId, campaignId, verifiedShop, observedAt = new Date().toISOString(),businessCurrency='RUB',rubPerCny=null }) {
  range(from, to, 366);
  const warnings = new Set(['Yandex 当前入账口径为有明确登记日期的订单付款/退款与实际服务日净费用，不是全部经营收入或银行到账。未标日期的付款、退款与积分仅在独立经营快照展示。', '旧支付报告的共促折扣、月末积分及独立调整尚未逐笔核平；原支付同步凭据保留，不与新服务净费用重复叠加。']);
  const transactionRows = orderSheets?.['orders_and_offers_transactions.json'];
  const marginRows = orderSheets?.['services_and_orders_margin.json'];
  if (!Array.isArray(transactionRows) || !Array.isArray(marginRows)) throw fail('Yandex 订单报告缺少交易或订单费用工作表。', 'REPORT_FORMAT_ERROR');
  const entries = new Map(), snapshots = new Map(); let partnerIdentity = null, missingDates = 0, outsidePayments = 0, serviceOrdinalCount = 0;
  const fx={businessCurrency,rubPerCny};
  const select = (rows, label) => {
    const adapted = rows.map(row => ({ ...row, model: row.model ?? row.placementModel }));
    const result = selectPaymentRows(adapted, businessId, campaignId, warnings, verifiedShop);
    if (result.rows.length) {
      if (partnerIdentity && partnerIdentity.reportPartnerId !== result.identity.reportPartnerId) throw fail('Yandex 经营报告之间的店铺归属不一致。', 'SHOP_MISMATCH');
      partnerIdentity ||= result.identity;
    }
    const skipped = rows.length - result.rows.length;
    if (skipped) warnings.add(label + ' 有 ' + skipped + ' 行未能归属当前店铺，未分摊到本店。');
    return result.rows;
  };
  function snapshot(row) {
    const postingNumber = positiveId(row.orderId);
    if (!postingNumber) throw fail('Yandex 经营报告订单编号缺失或不可靠。');
    const orderDate = transactionDay(row.creationDate);
    if (!snapshots.has(postingNumber)) snapshots.set(postingNumber, { schemaVersion: 1, platform: 'yandex', source: 'yandex-united-orders-v1', scope: 'activity-filtered-order-snapshot', businessId, campaignId, postingNumber, orderDate, orderStatus: '', sourceFrom: from, sourceTo: to, observedAt, currency: 'RUB', ...emptyMoney(), orderSales: null, orderSalesSource: null, netServiceFees: null, unknownDateCount: 0, unknownPointsCount: 0, serviceComponents: [], items: new Map(), coverageComplete: false, profit: null, paymentLeaves: new Map(), pointLeaves: new Map() });
    const value = snapshots.get(postingNumber);
    if (value.orderDate !== orderDate) throw fail('Yandex 同一订单创建日期冲突。', 'INCONSISTENT_DATA');
    return value;
  }
  const rawDuplicates = new Set();
  for (const row of select(transactionRows, '订单交易表')) {
    const fingerprint = sha(canonicalRecord(row));
    if (rawDuplicates.has(fingerprint)) continue; rawDuplicates.add(fingerprint);
    const target = snapshot(row), sku = txt(row.shopSku);
    const monetary = PAYMENT_COMPONENTS.some(([prefix]) => optionalMoney(row[prefix + 'Amount']) !== 0n) || optionalMoney(row.nettingAmount) !== 0n;
    if (!sku && monetary) throw fail('Yandex 有经营金额的商品记录缺少 SKU，已保留原账本。');
    let item;
    if (sku) {
      if (!target.items.has(sku)) target.items.set(sku, { sku, offerId: sku, name: txt(row.offerName), quantity: null, quantitySource: null, ...emptyMoney(), unknownDateCount: 0, unknownPointsCount: 0, quantityRows: [] });
      item = target.items.get(sku);
    }
    for (const [prefix, category, label] of PAYMENT_COMPONENTS) {
      let amount = optionalMoney(row[prefix + 'Amount']); if (amount === 0n) continue;
      const refund = prefix.startsWith('refund') || prefix === 'defectRefundPayment';
      if (refund && amount > 0n) amount = -amount;
      if (!refund && amount < 0n) throw fail('Yandex 付款金额出现负值，方向未确认。', 'MONEY_ERROR');
      const converted = reportMoney(row,prefix+'Amount',amount,fx);
      amount=converted.rub;
      const id = reportIdentifier(row[prefix + 'Id'], '订单付款');
      const rawDate = row[prefix + 'HandlingTime'];
      const date = rawDate === null || rawDate === undefined || rawDate === '' ? null : transactionDay(rawDate);
      const key = sha([prefix, target.postingNumber, sku, id || fingerprint]);
      const old = target.paymentLeaves.get(key);
      if (old !== undefined) { if (old.amount !== amount || old.date !== date) throw fail('Yandex 重复付款编号的金额或登记日期不一致。', 'INCONSISTENT_DATA'); continue; }
      target.paymentLeaves.set(key, { amount, date,...converted.evidence,field:prefix+'Amount',sku });
      const totalKey = refund ? 'refunds' : 'cashRevenue'; target[totalKey] += amount; if (item) item[totalKey] += amount;
      if (!date) { target.unknownDateCount++; if (item) item.unknownDateCount++; missingDates++; }
      if (prefix === 'buyerPayment' && item) item.quantityRows.push({ key, value: count(row.transferredForDelivery) ?? count(row.deliveredOrReturned) });
      if (!date || date < orderFrom || date > to) { if (date) outsidePayments++; continue; }
      const entryId = 'yandex-order-payment:' + sha([campaignId, key]);
      const quantity = prefix === 'buyerPayment' ? count(row.transferredForDelivery) ?? count(row.deliveredOrReturned) : null;
      entries.set(entryId, { id: entryId, date, postingNumber: target.postingNumber, sku, offerId: sku, name: txt(row.offerName), category, amount: money(amount), currency: 'RUB', ...converted.evidence,quantity, quantitySource: quantity === null ? null : 'finance', rawType: 'YANDEX: ' + label, deliverySchema: 'YANDEX', financeSource: 'united-orders-payment',sourceField:prefix+'Amount',platformOperationName:label });
    }
    const points = optionalMoney(row.nettingAmount);
    if (points < 0n) throw fail('Yandex 积分余额记录出现未知负向格式。', 'MONEY_ERROR');
    if (points) {
      const status = keyText(row.nettingTransactionStatus);
      const field = status === 'пополнен баланс' ? 'creditedPoints' : status === 'будет пополнен баланс' ? 'pendingPoints' : null;
      const key = sha([target.postingNumber, sku, row.offerStatus, row.nettingTransactionStatus, row.deliveredOrReturned, row.transferredForDelivery]);
      if (target.pointLeaves.has(key)) { if (target.pointLeaves.get(key) !== points) throw fail('Yandex 同一商品积分快照金额冲突。', 'INCONSISTENT_DATA'); }
      else { target.pointLeaves.set(key, points); if (field) { target[field] += points; if (item) item[field] += points; } else { target.unknownPointsCount++; if (item) item.unknownPointsCount++; } }
    }
  }
  const marginsSeen = new Map();
  for (const row of select(marginRows, '订单费用快照表')) {
    const target = snapshot(row), signature = sha(canonicalRecord(row));
    if (marginsSeen.has(target.postingNumber)) { if (marginsSeen.get(target.postingNumber) !== signature) throw fail('Yandex 同一订单的费用快照重复且冲突。', 'INCONSISTENT_DATA'); continue; }
    marginsSeen.set(target.postingNumber, signature);
    target.orderStatus = txt(row.orderStatus);
    if (row.sumBillingPriceOfItems !== null && row.sumBillingPriceOfItems !== undefined && row.sumBillingPriceOfItems !== '') {
      const sales = cents(row.sumBillingPriceOfItems);
      if (sales < 0n) throw fail('Yandex 订单商品金额出现负值，已保留原账本。', 'MONEY_ERROR');
      // The report already totals every item and unit in this order. It can
      // retain a quotation after cancellation; consumers must apply statuses.
      // Never multiply it by quantity or add cash/points a second time.
      const converted=reportMoney(row,'sumBillingPriceOfItems',sales,fx);
      target.orderSales = money(converted.rub);
      if(converted.evidence.originalCurrency)target.orderSalesMoney=converted.evidence;
      target.orderSalesSource = 'yandex.united-orders.sumBillingPriceOfItems';
    }
    const sourceTotal=cents(row.summaryCommission);
    const total=reportMoney(row,'summaryCommission',sourceTotal,fx);
    if(total.evidence.originalCurrency)target.netServiceMoney=total.evidence;
    let parts=0n,rubTotal=0n;
    for (const [key, category, label] of MARGIN_COMPONENTS) {
      const amount=optionalMoney(row[key]),converted=reportMoney(row,key,amount,fx);
      if(amount && converted.evidence.originalCurrency!==total.evidence.originalCurrency)throw fail('Yandex 订单费用分项和汇总的币种不一致。','CURRENCY_ERROR');
      parts+=amount;rubTotal+=converted.rub;
      target.serviceComponents.push({key,category,label,amount:money(converted.rub),...converted.evidence});
    }
    if (parts !== sourceTotal) throw fail('Yandex 订单费用分项与汇总不一致，未生成未经核对的利润。', 'INCONSISTENT_DATA');
    target.netServiceFees=rubTotal;
  }
  const decoupling = orderSheets['services_with_decoupling.json'];
  if (decoupling && select(decoupling, '智能定价快照表').length) warnings.add('智能定价快照仅作来源核对，未将其销售额或费用再次叠加到订单交易与服务费。');
  const occurrences = new Map();
  for (const report of serviceReports) {
    for (const [filename, rawRows] of Object.entries(report.sheets)) {
      if (!Array.isArray(rawRows)) throw fail('Yandex 服务报告结构无效。', 'REPORT_FORMAT_ERROR');
      const rows = select(rawRows, filename);
      const sheet = filename.replace(/\.json$/, ''), spec = SERVICE_SHEETS[sheet];
      if (rows.length && !spec) throw fail('Yandex 服务报告出现尚未核对的费用表：' + sheet + '，已保留原账本。', 'UNSUPPORTED_SERVICE_SHEET');
      for (const row of rows) {
        const [amountField, dateField, category, label, expenseCategory] = spec;
        const date = transactionDay(row[dateField]);
        if (date < report.from || date > report.to || date < from || date > to) throw fail('Yandex 服务发生日不在请求区间，未将报表当成完整期间。', 'SERVICE_RANGE_MISMATCH');
        const netFee = cents(row[amountField]), points = optionalMoney(row.netting);
        const type = keyText(row.recordType ?? row.type ?? row.transactionType);
        if (type && !['начисление', 'возврат', 'корректировка', 'сторно', 'отмена начисления'].includes(type)) throw fail('Yandex 服务费用方向未知，已保留原账本。');
        if (type && type !== 'начисление' && netFee > 0n) throw fail('Yandex 服务冲销为正值，方向未确认。', 'MONEY_ERROR');
        if (!netFee && !points) continue;
        const postingNumber = row.orderId === null || row.orderId === undefined || row.orderId === '' ? '' : positiveId(row.orderId);
        if (row.orderId !== null && row.orderId !== undefined && row.orderId !== '' && !postingNumber) throw fail('Yandex 服务订单标识精度不可靠。');
        const sku = txt(row.shopSku), serviceName = txt(row.serviceName ?? row.service);
        const safe = { date, postingNumber, sku, serviceName, amount: money(-netFee), pointsOffset: money(points), recordType: type, returnId: reportIdentifier(row.returnId, '退货'), reviewId: reportIdentifier(row.reviewId, '评价'), serviceDate: txt(row[dateField]) };
        const fingerprint = sha(canonicalRecord(safe)), ordinalKey = sheet + ':' + fingerprint;
        const ordinal = (occurrences.get(ordinalKey) || 0) + 1; occurrences.set(ordinalKey, ordinal); serviceOrdinalCount++;
        const id = 'yandex-service:' + sha([campaignId, sheet, fingerprint, ordinal]);
        const fee=reportMoney(row,amountField,-netFee,fx);
        const unknownOffset=businessCurrency==='CNY' && points!==0n && !row.nettingCurrency && !row.nettingCurrencyId &&
          !(sheet==='placement' && reconcilesCnyPlacement(row,netFee,points));
        const offsetMoney=unknownOffset?null:reportMoney(row,'netting',points,fx);
        const offset=offsetMoney?.rub??null;
        if(unknownOffset)warnings.add('部分服务报告的积分抵扣未标明币种；已登记实际净费，毛费用待核。');
        entries.set(id, { id, date, postingNumber, sku, offerId: sku, name: txt(row.offerName ?? row.productName), category, amount: money(fee.rub), currency: 'RUB',...fee.evidence, quantity: null, quantitySource: null, rawType: 'YANDEX: ' + label + (serviceName ? ' · ' + serviceName : ''), deliverySchema: 'YANDEX', financeSource: 'united-marketplace-services', sourceSheet: sheet,sourceField:amountField,platformOperationName:serviceName||label,platformReason:serviceName, pointsOffset: offset===null?null:money(offset), serviceGrossAmount: offset===null?null:money(-fee.rub + offset),...(unknownOffset?{sourcePointsOffset:money(points),pointsOffsetUnitUnconfirmed:true}:{}), sourceIdMissing: true, idSource: 'service-leaf-and-occurrence', ...(expenseCategory ? { expenseCategory } : {}) });
        if(points!==0n && offsetMoney?.evidence.originalCurrency)entries.get(id).pointsOffsetMoney=offsetMoney.evidence;
      }
    }
  }
  const saleGroups = new Map();
  for (const entry of entries.values()) if (entry.category === 'sale') { const key = entry.postingNumber + ':' + entry.sku; const values = saleGroups.get(key) || []; values.push(entry); saleGroups.set(key, values); }
  for (const group of saleGroups.values()) if (group.length > 1) for (const entry of group) { entry.quantity = null; entry.quantitySource = null; }
  const orderFinanceSnapshots = [...snapshots.values()].map(value => {
    const { items, paymentLeaves, pointLeaves, ...snapshot } = value;
    snapshot.sourceFrom=orderFrom;
    const sourcePayments=[...paymentLeaves.values()].filter(p=>p.originalCurrency).map(({amount,...part})=>({...part,amount:money(amount)}));
    if(sourcePayments.length)snapshot.sourcePayments=sourcePayments;
    for (const key of MONEY_KEYS) snapshot[key] = money(snapshot[key]);
    snapshot.netServiceFees = value.netServiceFees === null ? null : money(value.netServiceFees);
    snapshot.items = [...items.values()].map(({ quantityRows, ...item }) => {
      item.quantity = quantityRows.length === 1 ? quantityRows[0].value : null; item.quantitySource = item.quantity === null ? null : 'finance';
      for (const key of MONEY_KEYS) item[key] = money(item[key]); return item;
    });
    return snapshot;
  });
  if (missingDates) warnings.add(missingDates + ' 笔非零付款或退款缺少登记日期，仅保留在经营快照，未伪造入账日。');
  if (outsidePayments) warnings.add(outsidePayments + ' 笔订单付款或退款登记日在选定期间外，仅保留在订单经营快照。');
  if (serviceOrdinalCount) warnings.add('服务报告没有通用唯一流水编号，按已核对费用叶子与同值序号生成稳定键，保留同值费用，不累计重复同步。');
  warnings.add('经营快照为按活动筛选的累计订单值；跨报告窗口不可相加。积分收入与生命周期抵扣未全部配对，经营快照不提供完整利润。');
  return { entries: [...entries.values()], orderFinanceSnapshots, warnings: [...warnings], financeComplete: false, financeScope: YANDEX_OPERATING_SCOPE, requiresReview: true, identity: partnerIdentity };
}

export class YandexClient {
  constructor({ apiKey, businessId, campaignId, rubPerCny=null,onBusinessCurrency,fetchImpl = fetchYandexIPv4, sleepImpl = sleep, timeoutMs = 30_000, downloadTimeoutMs = 120_000, reportTimeoutMs = 300_000, maxPolls = 90, pollIntervalMs = 3_000, now = Date.now } = {}) {
    businessId = positiveId(businessId); campaignId = positiveId(campaignId);
    if (!businessId || !campaignId || !txt(apiKey) || /[\r\n]/.test(apiKey)) throw fail('请填写有效的 Yandex 业务 ID、店铺 ID 和 API Key。', 'CREDENTIALS_REQUIRED');
    this.businessId = businessId; this.campaignId = campaignId;
    this.rubPerCny=rubPerCny;
    this.onBusinessCurrency=onBusinessCurrency;
    this.apiKey = txt(apiKey); this.fetchImpl = fetchImpl; this.sleep = sleepImpl;
    this.timeoutMs = timeoutMs; this.maxPolls = maxPolls; this.pollIntervalMs = pollIntervalMs;this.now=now;
    if (!Number.isSafeInteger(downloadTimeoutMs) || downloadTimeoutMs <= 0 || downloadTimeoutMs > 600_000) throw fail('Yandex 报告下载超时设置无效。', 'CONFIG_ERROR');
    this.downloadTimeoutMs = downloadTimeoutMs;
    if (!Number.isSafeInteger(reportTimeoutMs) || reportTimeoutMs <= 0 || reportTimeoutMs > 600_000) throw fail('Yandex 报告生成超时设置无效。', 'CONFIG_ERROR');
    this.reportTimeoutMs = reportTimeoutMs;
  }

  async downloadReport(file, { onProgress = () => {} } = {}) {
    const url = downloadURL(file);
    for (let attempt = 1; attempt <= 3; attempt++) {
      const started = Date.now(), signal = AbortSignal.timeout(this.downloadTimeoutMs);
      let stage = 'headers', status = null, headers = null;
      try {
        await onProgress({ stage: 'finance', phase: 'download', attempt, maxAttempts: 3, timeoutSeconds: Math.ceil(this.downloadTimeoutMs / 1000), message: '下载 Yandex 财务报告，第 ' + attempt + '/3 次，每次最多等待 ' + Math.ceil(this.downloadTimeoutMs / 1000) + ' 秒。' });
        // Download URLs can be signed. Never attach API credentials or include
        // their path, query, response text or native error in diagnostics.
        const response = await this.fetchImpl(url.href, { method: 'GET', redirect: 'error', signal });
        status = response.status; headers = response.headers;
        if (!response.ok) {
          try { await response.body?.cancel(); } catch {}
          throw Object.assign(new Error('Report download HTTP failure'), { code: [301, 302, 303, 307, 308].includes(status) ? 'YANDEX_REDIRECT_BLOCKED' : 'HTTP_ERROR' });
        }
        stage = 'body';
        return await boundedBody(response, MAX_ZIP);
      } catch (error) {
        if (error instanceof YandexError) throw error;
        const code = status !== null && status >= 400 ? 'HTTP_' + status : downloadFailureCode(error, signal);
        const retryable = status !== null && status >= 400 ? status >= 500 && status <= 599 : DOWNLOAD_RETRY_CODES.has(code);
        if (retryable && attempt < 3) {
          await onProgress({ stage: 'finance', message: 'Yandex 报告下载暂时中断（' + code + '），正在重试下载 ' + (attempt + 1) + '/3。' });
          await this.sleep(attempt * 1000);
          continue;
        }
        const elapsedMs = Math.max(0, Date.now() - started);
        const failed = fail('Yandex 报告下载失败，原账本保留（阶段 ' + stage + '；主机 ' + url.hostname + '；' + code + '；第 ' + attempt + '/3 次；耗时 ' + elapsedMs + ' ms；下载超时 ' + this.downloadTimeoutMs + ' ms）。', 'REPORT_DOWNLOAD_ERROR');
        Object.assign(failed, { downloadStage: stage, downloadHost: url.hostname, downloadCode: code, downloadAttempts: attempt, downloadElapsedMs: elapsedMs, downloadTimeoutMs: this.downloadTimeoutMs });
        if ([420, 429].includes(status)) {
          const quota = rateLimitError(headers, this.now());
          Object.assign(failed, { code: quota.code, status: quota.status, retryAt: quota.retryAt, retryAfterSeconds: quota.retryAfterSeconds });
        }
        throw failed;
      }
    }
  }

  async request(path, method, body, { timeoutMs = this.timeoutMs, deadline = Infinity } = {}) {
    const endpoint=path.split('?')[0];
    const repeatable=method==='GET'||method==='POST'&&[
      '/v1/businesses/'+this.businessId+'/orders','/v2/businesses/'+this.businessId+'/settings'
    ].includes(endpoint);
    const maxAttempts=repeatable?3:1;
    for(let attempt=1;attempt<=maxAttempts;attempt++){
      const remaining=Math.min(timeoutMs,deadline-this.now());
      if(remaining<=0)throw fail('Yandex API 读取已超过报告等待时间。','NETWORK_ERROR');
      const signal=AbortSignal.timeout(Math.max(1,Math.ceil(remaining)));
      try {
        const response = await this.fetchImpl(API + path, {
          method, redirect: 'error', signal,
          headers: { 'Api-Key': this.apiKey, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
        if (!response.ok) {
          if(response.status===400&&endpoint.endsWith('/generate')){
            let errors=[];
            try{errors=JSON.parse((await boundedBody(response,32768)).toString('utf8')).errors||[];}catch{}
            if(Array.isArray(errors)&&errors.some(e=>/Without subscription|Subscribe to access the data for a longer period|subscription.*90 days|без подписки.{0,80}90/i.test(String(e?.message))))
              throw fail('Yandex 拒绝了当前订阅的历史报告账期。','HISTORY_PERMISSION_REQUIRED');
          }else try {await response.body?.cancel();} catch {}
          if ([401, 403].includes(response.status)) throw Object.assign(fail('Yandex API Key 无效或缺权限。', 'AUTH_ERROR'),{status:response.status});
          if ([420, 429].includes(response.status)) throw rateLimitError(response.headers,this.now());
          throw Object.assign(fail('Yandex API 返回 HTTP ' + response.status + '。', 'HTTP_ERROR'),{status:response.status});
        }
        const data = JSON.parse((await boundedBody(response, 16 * 1024 * 1024)).toString('utf8'));
        if (!record(data) || data.status === 'ERROR') throw fail('Yandex API 返回错误或不支持的响应结构。');
        return data;
      } catch (error) {
        if (error instanceof SyntaxError) throw fail('Yandex API 返回非 JSON 响应。');
        const code=downloadFailureCode(error,signal);
        const transient=error instanceof YandexError?[502,503,504].includes(error.status):DOWNLOAD_RETRY_CODES.has(code);
        const pause=attempt*1000;
        if(!transient||attempt===maxAttempts||this.now()+pause>=deadline){
          if(error instanceof YandexError)throw error;
          throw fail('Yandex API 连接中断（'+code+'，已尝试 '+attempt+' 次）。','NETWORK_ERROR');
        }
        await this.sleep(pause);
      }
    }
  }

  async verifyShop() {
    const data = await this.request('/v2/campaigns/' + this.campaignId, 'GET');
    const shop = data.campaign || data.result?.campaign || data.result;
    if (!record(shop) || positiveId(shop.id) !== this.campaignId || positiveId(shop.business?.id) !== this.businessId) throw fail('Yandex 店铺 ID 与业务 ID 不匹配，未读取其他店铺数据。', 'SHOP_MISMATCH');
    return shop;
  }

  async verifyCurrency() {
    const data = await this.request('/v2/businesses/' + this.businessId + '/settings', 'POST', {});
    const currency = yandexCurrency(data.result?.settings?.currency);
    if (!currency) throw fail('Yandex 业务设置未提供受支持的 CNY 或 RUB 币种。', 'CURRENCY_ERROR');
    if (data.result?.info?.id !== undefined && positiveId(data.result.info.id) !== this.businessId) throw fail('Yandex 返回了其他业务账号的设置。', 'SHOP_MISMATCH');
    this.businessCurrency=currency;
    this.onBusinessCurrency?.(currency);
    return data.result?.subscriptionLevel;
  }

  async testConnection() {
    const selected = await this.verifyShop();
    await this.verifyCurrency();
    const availableCampaigns = await this.listCampaigns();
    return { ok: true, message: 'Yandex 店铺归属已确认，后台币种为 '+this.businessCurrency+'。支付报告权限将在同步时检查。',businessCurrency:this.businessCurrency, selectedCampaign: publicCampaign(selected), availableCampaigns };
  }

  async listCampaigns() {
    const campaigns = [], ids = new Set(), tokens = new Set();
    let token = '';
    for (let page = 1; page <= 1000; page++) {
      const query = new URLSearchParams({ limit: '100' });
      if (token) query.set('pageToken', token);
      const data = await this.request('/v2/campaigns?' + query, 'GET');
      if (!Array.isArray(data.campaigns) || (data.paging !== undefined && !record(data.paging))) throw fail('Yandex 店铺列表响应格式无效。');
      const next = data.paging?.nextPageToken;
      if (next !== undefined && next !== null && (typeof next !== 'string' || next.length > 16384)) throw fail('Yandex 店铺列表分页游标无效。');
      for (const shop of data.campaigns) {
        if (!record(shop) || !positiveId(shop.id) || !positiveId(shop.business?.id)) throw fail('Yandex 店铺列表缺少有效归属信息。');
        // A token can access other businesses. Never expose their identities.
        if (positiveId(shop.business.id) !== this.businessId) continue;
        const safe = publicCampaign(shop);
        if (ids.has(safe.id)) throw fail('Yandex 店铺列表分页重复，未确认列表完整。', 'PAGINATION_ERROR');
        ids.add(safe.id); campaigns.push(safe);
      }
      if (!next) return campaigns;
      if (tokens.has(next) || !data.campaigns.length || page === 1000) throw fail('Yandex 店铺列表分页未正常结束。', 'PAGINATION_ERROR');
      tokens.add(next); token = next;
    }
    throw fail('Yandex 店铺列表超出分页上限。', 'PAGINATION_ERROR');
  }

  async fetchOrderDates({ from, to, onProgress = () => {} }) {
    const { start, end, days } = range(from, to, 366);
    const path = '/v1/businesses/' + this.businessId + '/orders';
    const orders = new Map(), rawResponses = [], warnings = new Set(), segments = [];
    let quota=null;
    const total = Math.ceil(days / 30);
    await this.verifyShop();
    for (let t = start, index = 0; t <= end; t += 30 * DAY, index++) {
      const last = Math.min(end, t + 29 * DAY);
      const segment = { from: isoDay(t), to: isoDay(last), deliverySchema: 'YANDEX', pages: 0, complete: false, count: 0 };
      segments.push(segment);
      if(quota){Object.assign(segment,{errorCode:'RATE_LIMIT',skipped:true,retryAt:quota.retryAt,retryAfterSeconds:quota.retryAfterSeconds});continue;}
      let token = '';
      const tokens = new Set(), seen = new Set();
      try {
        for (let page = 1; page <= 1000; page++) {
          const query = new URLSearchParams({ limit: '50' });
          if (token) query.set('pageToken', token);
          await onProgress({ stage: 'orderDates', deliverySchema: 'YANDEX', from: segment.from, to: segment.to, page, current: index, total, orderCount: orders.size, message: '读取 Yandex 下单时间 ' + segment.from + ' 至 ' + segment.to + '，第 ' + page + ' 页' });
          const data = await this.request(path + '?' + query, 'POST', { campaignIds: [Number(this.campaignId)], fake: false, dates: { creationDateFrom: segment.from, creationDateTo: isoDay(last + DAY) } });
          const rows = data.orders;
          if (!Array.isArray(rows) || (data.paging !== undefined && !record(data.paging))) throw fail('Yandex 订单分页响应缺少订单数组。');
          const next = data.paging?.nextPageToken;
          if (next !== undefined && next !== null && typeof next !== 'string') throw fail('Yandex 订单分页游标格式无效。');
          segment.pages++;
          const evidence = [];
          for (const row of rows) {
            const order = normalizedOrder(row, this.campaignId,this.rubPerCny);
            if (order.orderDate < segment.from || order.orderDate > segment.to || row.fake === true) throw fail('Yandex 返回超出所选范围或测试订单，未确认覆盖完整。', 'ORDER_RANGE_MISMATCH');
            const id = order.postingNumber;
            if (seen.has(id)) throw fail('Yandex 订单分页重复同一订单，未确认覆盖完整。', 'PAGINATION_ERROR');
            seen.add(id); orders.set(id, order); evidence.push(order);
          }
          rawResponses.push({ endpoint: path, from: segment.from, to: segment.to, page, response: { orders: evidence, hasNext: Boolean(next) } });
          if (!next) { segment.complete = true; break; }
          if (tokens.has(next) || page === 1000 || !rows.length) throw fail('Yandex 订单分页未正常结束。', 'PAGINATION_ERROR');
          tokens.add(next); token = next;
        }
      } catch (error) {
        segment.errorCode = error instanceof YandexError ? error.code : 'READ_ERROR';
        if (segment.errorCode === 'SHOP_MISMATCH') throw error;
        if(segment.errorCode==='RATE_LIMIT'){quota={retryAt:error.retryAt,retryAfterSeconds:error.retryAfterSeconds};Object.assign(segment,quota);}
        warnings.add('Yandex ' + segment.from + ' 至 ' + segment.to + ' 订单范围未确认完整（' + segment.errorCode + '）。');
      }
      segment.count = seen.size;
    }
    const complete = segments.every(item => item.complete);
    return { orders: [...orders.values()], rawResponses, warnings: [...warnings], coverage: { from, to, segments, complete }, complete,...(quota||{}) };
  }

  async operatingReport(endpoint, { from, to, onProgress = () => {}, label, requestBody, language = true,resumeReportId,onReportId }) {
    const started = this.now(), deadline = started + this.reportTimeoutMs;
    const timedOut = () => fail('Yandex ' + label + '仍未生成完成，已结束本次等待（最多 ' + Math.ceil(this.reportTimeoutMs / 1000) + ' 秒）。平台报告可能仍在生成，请稍后再试；原账本保留。', 'REPORT_TIMEOUT');
    await onProgress({ stage: 'finance', phase: 'generate', current: 0, total: 1, message: '生成 Yandex ' + label + '（' + from + ' 至 ' + to + '）' });
    const usePaymentSheet=endpoint===GENERATE&&this.businessCurrency==='CNY';
    let reportId=resumeReportId;
    if(!reportId){
      const generated = await this.request(endpoint + '?format='+(usePaymentSheet?'FILE':'JSON') + (language ? '&language=RU' : ''), 'POST', requestBody || { businessId: Number(this.businessId), campaignIds: [Number(this.campaignId)], dateFrom: from, dateTo: to });
      reportId=txt(generated.result?.reportId);
    }
    if (!/^[a-zA-Z0-9_-]{1,180}$/.test(reportId)) throw fail('Yandex 未返回有效报告编号。');
    if(!resumeReportId)onReportId?.(reportId);
    const path = '/v2/reports/info/' + reportId;
    for (let page = 0; page < this.maxPolls; page++) {
      const remaining = deadline - this.now();
      if (remaining <= 0) throw timedOut();
      const elapsedSeconds = Math.max(0, Math.floor((this.now() - started) / 1000));
      await onProgress({ stage: 'finance', phase: 'poll', page: page + 1, maxPolls: this.maxPolls, elapsedSeconds, from, to, message: '等待 Yandex ' + label + '生成，第 ' + (page + 1) + '/' + this.maxPolls + ' 次检查，已等待 ' + elapsedSeconds + ' 秒。' });
      let data;
      try { data = await this.request(path, 'GET', undefined, { deadline }); }
      catch (error) { if (this.now() >= deadline && error.code === 'NETWORK_ERROR') throw timedOut(); throw error; }
      const { status, subStatus, file } = data.result || {};
      if (status === 'FAILED' && subStatus === 'NO_DATA') return { sheets: endpoint === GENERATE_ORDERS ? { 'orders_and_offers_transactions.json': [], 'services_and_orders_margin.json': [] } : {}, reportId, status: 'NO_DATA' };
      if (status === 'DONE') {
        const zip = await this.downloadReport(file, { onProgress });
        return { sheets:usePaymentSheet?{'transaction_date.json':readYandexCnyPaymentSheet(zip)}:readYandexReportSheets(zip), reportId, status,...(usePaymentSheet?{format:'xlsx'}:{}) };
      }
      if (!['PENDING', 'PROCESSING'].includes(status)) throw fail('Yandex 经营报告生成失败，原账本保留。', 'REPORT_GENERATION_ERROR');
      if (page + 1 < this.maxPolls) {
        const wait = Math.min(this.pollIntervalMs, Math.max(0, deadline - this.now()));
        if (wait) await this.sleep(wait);
      }
    }
    throw timedOut();
  }

  async suggestRankingCategory({offerIds = []} = {}) {
    await this.verifyShop();
    const path = '/v2/businesses/' + this.businessId + '/offer-mappings';
    const ids = [...new Set(offerIds.map(txt).filter(id => id && id.length <= 255 && !/[\x00-\x08\x0a-\x1f\x7f]/.test(id)))].slice(0,100);
    const page = async (url, body) => {
      let data;
      try { data = await this.request(url, 'POST', body); }
      catch (error) {
        if (error.code === 'AUTH_ERROR') throw fail('Yandex 未授权读取商品目录。可填写卖家后台显示的类目 ID，或为 API Key 开通商品卡只读权限。', 'AUTH_ERROR');
        throw error;
      }
      const records = data.result?.offerMappings;
      if (!Array.isArray(records)) throw fail('Yandex 商品目录响应缺少商品映射记录。');
      return {records, next: data.result?.paging?.nextPageToken};
    };
    // offer.marketCategoryId is submitted by the merchant; the mapping is assigned by Market.
    const categoryOf = row => row?.offer?.archived === true ? '' : positiveId(row?.mapping?.marketCategoryId);
    if (ids.length) {
      const {records} = await page(path, {offerIds:ids});
      const found = new Map(records.map(row => [txt(row?.offer?.offerId), categoryOf(row)]));
      for (const id of ids) if (found.get(id)) return found.get(id);
    }
    const seen = new Set();
    let token = '', fallback = '';
    for (let index = 0; index < 20; index++) {
      const query = new URLSearchParams({limit:'100'});
      if (token) query.set('pageToken', token);
      const {records,next} = await page(path + '?' + query, {archived:false});
      for (const row of records) {
        const category = categoryOf(row);
        if (!category || !txt(row?.offer?.offerId)) continue;
        if (row.offer.campaigns?.some(c => c.status === 'PUBLISHED')) return category;
        if (!fallback) fallback = category;
      }
      if (fallback) return fallback;
      if (!next) throw fail('Yandex 业务账号的商品目录暂无平台已确认的商品类目，请在官方后台核对。', 'NO_MARKET_CATEGORY');
      if (typeof next !== 'string' || next.length > 16384 || seen.has(next) || !records.length) throw fail('Yandex 商品目录分页异常，无法确认类目。', 'PAGINATION_ERROR');
      token = next;
      seen.add(token);
    }
    throw fail('已查询 2,000 件目录商品，仍未发现 Yandex 确认的类目。请填写卖家后台显示的类目 ID。', 'NO_MARKET_CATEGORY');
  }

  async officialCategoryRankings({ from, to, categoryId, onProgress = () => {} }) {
    // The category report is business-wide. Never attach campaignIds or relabel
    // its business position as this shop's independent position.
    const now = this.now();
    validateYandexRankingRange({from,to,now});
    if(!positiveId(categoryId))throw fail('请填写 Yandex 平台类目 ID。','INVALID_CATEGORY');
    await this.verifyShop();
    const subscription = await this.verifyCurrency();
    validateYandexRankingRange({from,to,now,historyDays:subscription === 'MEDIUM' ? 400 : 90});
    const result=await this.operatingReport('/v2/reports/competitors-position/generate',{
      from,to,onProgress,label:'官方类目竞争排名',language:false,
      requestBody:{businessId:Number(this.businessId),categoryId:Number(categoryId),dateFrom:from,dateTo:to}
    });
    return {...result,businessId:this.businessId,campaignId:this.campaignId};
  }

  async syncRange({ from, to, onProgress = () => {},reportCheckpoint }) {
    const {start,end,standardOrdersFrom,mediumOrdersFrom}=validateYandexFinanceRange({from,to,now:this.now()});
    const verifiedShop=await this.verifyShop(),subscription=await this.verifyCurrency();
    const earliestOrder=subscription==='MEDIUM'?mediumOrdersFrom:standardOrdersFrom;
    let orderFrom=from<earliestOrder?earliestOrder:from;
    const emptyOrders={'orders_and_offers_transactions.json':[],'services_and_orders_margin.json':[]};
    const generationTimes=new Map(),spacing=subscription==='MEDIUM'?60_100:120_100;
    const read=async(endpoint,first,last,label)=>{
      let wait=generationTimes.has(endpoint)?Math.max(0,spacing-(this.now()-generationTimes.get(endpoint))):0;
      while(wait>0){
        await onProgress({stage:'finance',phase:'quota-wait',waitSeconds:Math.ceil(wait/1000),from:first,to:last,message:'遵守 Yandex 生成频率，'+Math.ceil(wait/1000)+' 秒后读取'+label+' '+first+' 至 '+last+'。'});
        const chunk=Math.min(wait,10000);await this.sleep(chunk);wait-=chunk;
      }
      generationTimes.set(endpoint,this.now());
      const key=[this.businessId,this.campaignId,this.businessCurrency,endpoint,first,last].join(':');
      const resumeReportId=reportCheckpoint?.get(key);
      const options={from:first,to:last,onProgress,label,resumeReportId,onReportId:id=>reportCheckpoint?.save(key,id)};
      try{
        try{return await this.operatingReport(endpoint,options);}
        catch(error){
          if(!resumeReportId||!(error.status===404||error.status===410||error.code==='REPORT_GENERATION_ERROR'))throw error;
          reportCheckpoint.save(key,null);
          return await this.operatingReport(endpoint,{...options,resumeReportId:null});
        }
      }
      catch(error){
        if(from<standardOrdersFrom&&(error.code==='HISTORY_PERMISSION_REQUIRED'||error.code==='AUTH_ERROR'&&error.status===403))
          return {status:'ACCESS_DENIED',sheets:endpoint===GENERATE_ORDERS?emptyOrders:{},reportId:null};
        throw error;
      }
    };
    let order=orderFrom<=to?await read(GENERATE_ORDERS,orderFrom,to,'订单交易报告'):{status:'ACCESS_DENIED',sheets:emptyOrders,reportId:null};
    if(order.status==='ACCESS_DENIED'&&orderFrom<standardOrdersFrom&&to>=standardOrdersFrom){
      orderFrom=standardOrdersFrom;
      order=await read(GENERATE_ORDERS,orderFrom,to,'近期订单交易报告');
    }
    const serviceReports = [];
    // Three-calendar-month windows and serial generation respect the report
    // API's one active job and one generation per endpoint per two minutes.
    for (let cursor = start; cursor <= end;) {
      const date = new Date(cursor), targetMonth = date.getUTCMonth() + 3;
      const lastDay = new Date(Date.UTC(date.getUTCFullYear(), targetMonth + 1, 0)).getUTCDate();
      const exclusiveEnd = Date.UTC(date.getUTCFullYear(), targetMonth, Math.min(date.getUTCDate(), lastDay));
      // Keep a denied historic window independent of newer, accessible dates.
      const cutoff=day(standardOrdersFrom);
      const last = Math.min(end, exclusiveEnd - DAY,cursor<cutoff?cutoff-DAY:end);
      const partFrom = isoDay(cursor), partTo = isoDay(last);
      const report=await read(GENERATE_SERVICES,partFrom,partTo,'服务费用报告');
      serviceReports.push({ ...report, from: partFrom, to: partTo });
      cursor = last + DAY;
    }
    const paymentWarnings = new Set(), paymentReports = [], paymentById = new Map(), bankById = new Map(), bankCoverage = [];
    // Netting has the same three-calendar-month maximum and its own generation quota.
    for (const window of serviceReports) {
      const payments=await read(GENERATE,window.from,window.to,'付款与退款状态报告');
      const paymentRows=payments.status==='DONE'?payments.sheets['transaction_date.json']:[];
      if(!Array.isArray(paymentRows))throw fail('Yandex 付款状态报告缺少 transaction_date.json，原账本保留。','REPORT_FORMAT_ERROR');
      const selection=selectPaymentRows(paymentRows,this.businessId,this.campaignId,paymentWarnings,verifiedShop);
      const normalized=normalizePaymentRegister(selection.rows,{from,to,businessId:this.businessId,campaignId:this.campaignId,observedAt:new Date(this.now()).toISOString(),businessCurrency:this.businessCurrency,rubPerCny:this.rubPerCny});
      const missingAmounts=normalized.filter(row=>row.amountMissing).length;
      if(missingAmounts)paymentWarnings.add(window.from+' 至 '+window.to+' 的付款报告中有 '+missingAmounts+' 行只有交易状态，平台未提供金额。');
      const fundEvidence=yandexBankEvidence(paymentRows,{...window,identity:selection.identity,observedAt:new Date(this.now()).toISOString(),noData:payments.status==='NO_DATA',businessCurrency:this.businessCurrency,rubPerCny:this.rubPerCny});
      for (const row of fundEvidence.withdrawals) bankById.set(row.id,row);
      bankCoverage.push(...fundEvidence.coverage);
      for(const row of normalized)paymentById.set(row.id,{...row,sourceFrom:from,sourceTo:to});
      paymentReports.push({endpoint:GENERATE,from:window.from,to:window.to,response:{reportId:payments.reportId,status:payments.status,identity:selection.identity,paymentRegister:normalized,fundEvidence}});
    }
    const observedAt = new Date(this.now()).toISOString();
    const result = normalizeYandexOperatingReports({ orderSheets: order.sheets, serviceReports, from, to,orderFrom, businessId: this.businessId, campaignId: this.campaignId, verifiedShop, observedAt,businessCurrency:this.businessCurrency,rubPerCny:this.rubPerCny });
    result.paymentRegister = [...paymentById.values()];
    result.paymentRegisterRanges=paymentReports.filter(report=>report.response.status==='DONE').map(({from,to})=>({from,to}));
    result.unpublishedEntryRanges=serviceReports.filter(report=>report.status!=='DONE')
      .map(({from,to})=>({from,to,financeSource:'united-marketplace-services'}));
    if(result.paymentRegisterRanges.length<paymentReports.length)paymentWarnings.add('部分日期平台暂未生成付款报告，保留此前已取得的付款状态。');
    const coverage=(source,first,last,status)=>({source,from:first,to:last,status,observedAt});
    result.reportCoverage=[
      ...serviceReports.map(r=>coverage('services',r.from,r.to,r.status)),
      ...paymentReports.map(r=>coverage('payments',r.from,r.to,r.response.status)),
    ];
    if(orderFrom>from){
      const omittedTo=isoDay(Math.min(end,day(orderFrom)-DAY));
      result.reportCoverage.push(coverage('orders',from,omittedTo,'ACCESS_DENIED'));
      result.unpublishedEntryRanges.push({from,to:omittedTo,financeSource:'united-orders-payment'});
    }
    if(orderFrom<=to)result.reportCoverage.push(coverage('orders',orderFrom,to,order.status));
    if(order.status!=='DONE'){
      delete result.orderFinanceSnapshots;
      if(orderFrom<=to)result.unpublishedEntryRanges.push({from:orderFrom,to,financeSource:'united-orders-payment'});
    }else result.orderSnapshotRange={from:orderFrom,to};
    for(const row of result.reportCoverage.filter(r=>r.status==='ACCESS_DENIED')){
      const name={orders:'订单交易',services:'服务费',payments:'付款'}[row.source];
      paymentWarnings.add(row.from+' 至 '+row.to+' 的'+name+'报告超出本店可读取权限，已保留旧记录。');
    }
    result.fundEvidence = {scopeId:'yandex:'+sha([this.businessId,this.campaignId]),withdrawals:[...bankById.values()],coverage:bankCoverage,balance:null,observedAt};
    result.warnings = [...new Set([...result.warnings,...paymentWarnings,'付款报告按状态展示。历史订单交易报告受限时，账本按交易编号核对已结算的买家付款和退款，扣除与订单流水重复的记录。'])];
    result.rawResponses = [
      ...(orderFrom<=to?[{ endpoint: GENERATE_ORDERS, from:orderFrom, to, response: { reportId: order.reportId, status: order.status, identity: result.identity, sheets: Object.entries(order.sheets).map(([name, rows]) => ({ name, sourceRows: rows.length })), snapshots: result.orderFinanceSnapshots } }]:[]),
      ...serviceReports.map(report => ({ endpoint: GENERATE_SERVICES, from: report.from, to: report.to, response: { reportId: report.reportId, status: report.status, identity: result.identity, sheets: Object.entries(report.sheets).map(([name, rows]) => ({ name, sourceRows: rows.length })), entries: result.entries.filter(entry => entry.financeSource === 'united-marketplace-services' && entry.date >= report.from && entry.date <= report.to) } })),
      ...(orderFrom<=to?[{ endpoint: GENERATE_ORDERS, from:orderFrom, to, response: { entries: result.entries.filter(entry => entry.financeSource === 'united-orders-payment') } }]:[]),
      ...paymentReports,
    ];
    delete result.identity;
    await onProgress({ stage: 'finance', current: 1, total: 1, message: 'Yandex 已读取有日期付款与净服务费；订单经营快照单独保留' });
    return result;
  }

  async fetchFundsEvidence({from,to,onProgress=()=>{}}) {
    validateYandexFinanceRange({from,to,now:this.now()});
    const shop = await this.verifyShop();
    await this.verifyCurrency();
    const payments = await this.operatingReport(GENERATE,{from,to,onProgress,label:'核验银行付款单'});
    const noData = payments.status === 'NO_DATA';
    const rows = noData ? [] : payments.sheets['transaction_date.json'];
    if (!Array.isArray(rows)) throw fail('Yandex 支付报告缺少 transaction_date.json。');
    const {identity} = selectPaymentRows(rows,this.businessId,this.campaignId,new Set(),shop);
    return yandexBankEvidence(rows,{from,to,identity,observedAt:new Date(this.now()).toISOString(),noData,businessCurrency:this.businessCurrency,rubPerCny:this.rubPerCny});
  }

  async syncPaymentsRange({ from, to, onProgress = () => {} }) {
    range(from, to, 31);
    const verifiedShop=await this.verifyShop();
    await this.verifyCurrency();
    const warnings = new Set([PAYMENT_LIMITATION]);
    const rawResponses = [];
    await onProgress({ stage: 'finance', current: 0, total: 1, message: '生成 Yandex 支付报告' });
    const generated = await this.request(GENERATE + '?format=JSON&language=RU', 'POST', { businessId: Number(this.businessId), campaignIds: [Number(this.campaignId)], dateFrom: from, dateTo: to });
    const reportId = txt(generated.result?.reportId);
    if (!/^[a-zA-Z0-9_-]{1,180}$/.test(reportId)) throw fail('Yandex 未返回有效报告编号。');
    rawResponses.push({ endpoint: GENERATE, from, to, response: { reportId } });
    const pollPath = '/v2/reports/info/' + reportId;
    for (let k = 0; k < this.maxPolls; k++) {
      await onProgress({ stage: 'finance', current: 0, total: 1, page: k + 1, message: '等待 Yandex 支付报告生成' });
      const data = await this.request(pollPath, 'GET');
      const { status, subStatus, file } = data.result || {};
      if (status === 'FAILED' && subStatus === 'NO_DATA') {
        rawResponses.push({ endpoint: pollPath, from, to, response: { status, subStatus } });
        return paymentResult([], rawResponses, warnings);
      }
      if (status === 'DONE') {
        const zip = await this.downloadReport(file, { onProgress });
        const {rows,identity} = selectPaymentRows(readPaymentSheet(zip), this.businessId, this.campaignId, warnings,verifiedShop);
        const entries = paymentEntries(rows, { from, to, campaignId: this.campaignId,businessCurrency:this.businessCurrency,rubPerCny:this.rubPerCny }, warnings);
        rawResponses.push({ endpoint: pollPath, from, to, response: { status, reportId, sheet: 'transaction_date', identity, rows: rows.map(row => selectFields(row, [...TRANSACTION_FIELDS,'buyerAmount','buyerCurrency','currency','currencyId','transactionSumCurrency','transactionSumCurrencyId','transactionAmount','transactionAmountCurrency','transactionAmountCurrencyId'])) } });
        await onProgress({ stage: 'finance', current: 1, total: 1, message: 'Yandex 支付交易已读取' });
        return paymentResult(entries, rawResponses, warnings);
      }
      if (!['PENDING', 'PROCESSING'].includes(status)) throw fail('Yandex 支付报告生成失败；本次未更新账本。', 'REPORT_GENERATION_ERROR');
      if (k + 1 < this.maxPolls) await this.sleep(this.pollIntervalMs);
    }
    throw fail('Yandex 支付报告生成超时，请稍后重试。', 'REPORT_TIMEOUT');
  }
}
