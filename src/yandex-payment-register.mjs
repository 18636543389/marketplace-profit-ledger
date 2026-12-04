import { createHash } from 'node:crypto';
import {yandexTransactionAmount,yandexRubCents} from './yandex-money.mjs';

export const PAYMENT_REGISTER_SOURCE = 'yandex-netting-status-v1';
const states = ['settled', 'pending', 'cancelled', 'unknown'];
const clean = value => String(value ?? '').trim();
const key = value => clean(value).toLocaleLowerCase('ru').replaceAll('ё', 'е');
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const validDay = value => /^\d{4}-\d{2}-\d{2}$/.test(value || '') && new Date(value + 'T00:00:00Z').toISOString().slice(0,10) === value;
const amountCents = value => {
  if (!/^[+-]?\d+(?:\.\d{1,2})?$/.test(String(value))) throw new Error('Yandex 付款状态金额无效，原账本保留。');
  const negative = String(value).startsWith('-'), [whole, fraction=''] = String(value).replace(/^[+-]/,'').split('.');
  const n = BigInt(whole) * 100n + BigInt(fraction.padEnd(2,'0'));
  if (n > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Yandex 付款状态金额超出精度。');
  return negative ? -n : n;
};
const money = value => Number(value) / 100;
const moneyText = value => { const abs=value<0n?-value:value;return `${value<0n?'-':''}${abs/100n}.${String(abs%100n).padStart(2,'0')}`; };
function optionalDay(value) {
  const s = clean(value); if (!s) return null;
  let day;
  if (/^\d{4}-\d{2}-\d{2}(?:$|[ T])/.test(s)) {
    if (/T.*(?:Z|[+-]\d\d:\d\d)$/.test(s)) {
      if (!Number.isFinite(Date.parse(s))) throw new Error('Yandex 付款状态日期无效。');
      day = new Date(s).toLocaleDateString('sv-SE', { timeZone:'Europe/Moscow' });
    } else day = s.slice(0,10);
  } else {
    const m = /^(\d{2})\.(\d{2})\.(\d{4})(?:$|[ T])/.exec(s);
    if (m) day = `${m[3]}-${m[2]}-${m[1]}`;
  }
  if (!validDay(day)) throw new Error('Yandex 付款状态日期无效，未推测交易或打款日期。');
  return day;
}

// Explicit status meanings only. A bank date alone is not proof that a cancelled
// or unknown transfer took place, and a transaction date is never a bank date.
const statusNames = {
  settled: ['根据回报时间表转移','已按付款计划转账','переведен по графику выплат','переведен по графику платежей','удержан из платежей покупателей','удержан из платежа покупателя','已从买家付款中扣除'],
  pending: ['将根据回报时间表转移','将从买家付款中扣除','будет переведен по графику выплат','будет переведен по графику платежей','будет удержан из платежей покупателей','будет удержан из платежа покупателя'],
  cancelled: ['由于订单已取消，因此不会转移','由于订单取消，将不扣除','не будет переведен из-за отмены заказа','не будет удержан из-за отмены заказа'],
};
export function paymentState(paymentStatus, bankOrderDate) {
  const normalized = key(paymentStatus);
  const state = Object.keys(statusNames).find(state => statusNames[state].includes(normalized)) || 'unknown';
  if (state === 'settled' && !bankOrderDate) return { state:'unknown', reason:'settled_status_without_transfer_date' };
  if (['pending','cancelled'].includes(state) && bankOrderDate) return { state:'unknown', reason:'status_transfer_date_conflict' };
  return { state, reason:state === 'unknown' ? 'unrecognized_platform_status' : null };
}

const balanceNotices=new Set(['信息提示：已充值余额','信息提示：已从账户余额中扣除','信息提示：余额将不会被充值','信息提示：将为余额充值']);
const balanceSources=new Set(['Yandex Market折扣积分','Yandex Market折扣积分退还','Yandex Plus折扣积分','Yandex Plus折扣积分退还','参与联合促销的折扣','参与联合促销的折扣退还']);
export function paymentDisplayState(row){
  if(row.state==='unknown' && row.kind==='other' && balanceNotices.has(clean(row.paymentStatus)) && balanceSources.has(clean(row.transactionSource)))return 'balanceNotice';
  return row.state;
}

export function normalizePaymentRegister(rows, { businessId, campaignId, from, to, observedAt,businessCurrency='RUB',rubPerCny=null }) {
  if (!Array.isArray(rows) || rows.length > 300000 || !validDay(from) || !validDay(to) || from > to || !Number.isFinite(Date.parse(observedAt))) throw new Error('Yandex 付款状态报告结构或范围无效。');
  const seen = new Map(), occurrences = new Map();
  for (const raw of rows) {
    const transactionDate = optionalDay(raw.transactionDate);
    if (transactionDate && (transactionDate < from || transactionDate > to)) continue;
    const bankOrderDate = optionalDay(raw.bankOrderDate), orderDate = optionalDay(raw.orderCreationDate);
    const transaction=yandexTransactionAmount(raw,businessCurrency);
    const amount = transaction.field===null?null:amountCents(transaction.value), rawType = clean(raw.transactionType), source = clean(raw.transactionSource), paymentStatus = clean(raw.paymentStatus);
    if (!rawType || !source) throw new Error('Yandex 付款状态报告缺少来源或方向。');
    const normalizedSource = key(source);
    const kind = ['платеж покупателя','买家付款'].includes(normalizedSource) && amount >= 0n ? 'buyerPayment' : ['возврат платежа покупателя','退回买家付款'].includes(normalizedSource) && amount <= 0n ? 'buyerRefund' : 'other';
    for(const field of ['transactionId','orderId','bankOrderId'])if(typeof raw[field]==='number'&&!Number.isSafeInteger(raw[field]))throw new Error('Yandex 付款状态编号精度不可靠。');
    const transactionId = clean(raw.transactionId), postingNumber = clean(raw.orderId), sku = clean(raw.shopSku);
    // Status/bank date deliberately do not participate in identity: later status
    // observations replace the pending transaction rather than adding a second one.
    const identity = transactionId ? [String(businessId),String(campaignId),transactionId,postingNumber,sku,rawType,source] : [String(businessId),String(campaignId),null,transactionDate,clean(raw.transactionDate),postingNumber,sku,rawType,source,String(amount)];
    const fingerprint = hash(identity), occurrence = transactionId ? 1 : (occurrences.get(fingerprint) || 0) + 1;
    occurrences.set(fingerprint, occurrence);
    const id = 'ypr:' + hash([fingerprint, occurrence]);
    const row = { id, source:PAYMENT_REGISTER_SOURCE, businessId:String(businessId), campaignId:String(campaignId), transactionId, postingNumber, sku, transactionDate, transactionAt:clean(raw.transactionDate), orderDate, bankOrderDate, bankOrderId:clean(raw.bankOrderId), rawType, transactionSource:source, paymentStatus, ...paymentState(paymentStatus,bankOrderDate), kind, amount:amount===null?null:moneyText(amount), ...(amount===null?{amountMissing:true}:{}),currency:'RUB', sourceFrom:from, sourceTo:to, observedAt, sourceIdMissing:!transactionId };
    const currency=transaction.currency;
    if(transaction.field==='buyerAmount')Object.assign(row,{sourceField:'buyerAmount',originalCurrency:currency,originalAmount:row.amount});
    if(currency==='CNY')Object.assign(row,{originalCurrency:currency,originalAmount:row.amount,rubPerCny:rubPerCny??10,fxSource:rubPerCny==null?'default':'configured',amount:moneyText(yandexRubCents(amount,currency,rubPerCny))});
    if (seen.has(id) && JSON.stringify(seen.get(id)) !== JSON.stringify(row)) throw new Error('Yandex 同一付款交易出现冲突状态，原账本保留。');
    seen.set(id,row);
  }
  return [...seen.values()];
}

export function validatePaymentRegister(rows, { platform, businessId, campaignId, from, to } = {}) {
  if (rows === undefined) return [];
  if (platform !== 'yandex' || !Array.isArray(rows) || rows.length > 300000) throw new Error('付款状态报告的平台或结构无效。');
  const ids = new Set();
  for (const row of rows) {
    if (!row || row.source !== PAYMENT_REGISTER_SOURCE || row.businessId !== String(businessId) || row.campaignId !== String(campaignId) || !/^ypr:[a-f0-9]{64}$/.test(row.id) || ids.has(row.id) || row.currency !== 'RUB' || !states.includes(row.state) || !['buyerPayment','buyerRefund','other'].includes(row.kind) || row.sourceFrom !== from || row.sourceTo !== to || !Number.isFinite(Date.parse(row.observedAt)) || (row.transactionDate !== null && (!validDay(row.transactionDate) || row.transactionDate < from || row.transactionDate > to)) || (row.bankOrderDate !== null && !validDay(row.bankOrderDate)) || (row.orderDate !== null && !validDay(row.orderDate))) throw new Error('Yandex 付款状态报告归属、日期或编号校验失败，原账本保留。');
    const amount = row.amount===null && row.amountMissing===true?null:amountCents(row.amount);
    if (row.kind === 'buyerPayment' && amount < 0n || row.kind === 'buyerRefund' && amount > 0n || row.state !== paymentState(row.paymentStatus,row.bankOrderDate).state) throw new Error('Yandex 付款状态或方向冲突，原账本保留。');
    ids.add(row.id);
  }
  return rows;
}

export function mergePaymentRegister(existing, incoming, replaceRanges) {
  const previousById=new Map(existing.map(row=>[row.id,row]));
  const next = new Map(existing.filter(row => !replaceRanges.some(range => row.transactionDate ? row.transactionDate >= range.from && row.transactionDate <= range.to : row.sourceFrom === range.from && row.sourceTo === range.to)).map(row => [row.id,row]));
  for (const row of incoming) {
    const prior=previousById.get(row.id);
    if (prior && prior.observedAt > row.observedAt) {next.set(row.id,prior);continue;}
    if(row.transactionId&&prior?.amount!=null&&!prior.amountMissing&&
      (row.amountMissing||row.sourceField==='buyerAmount'&&prior.sourceField!=='buyerAmount')){
      const known={...row,amount:prior.amount,amountObservedAt:prior.amountObservedAt||prior.observedAt};
      delete known.amountMissing;
      for(const field of ['sourceField','originalCurrency','originalAmount','rubPerCny','fxSource']){
        if(prior[field]===undefined)delete known[field];else known[field]=prior[field];
      }
      known.kind=prior.kind;
      next.set(row.id,known);
    }else next.set(row.id,row);
  }
  return [...next.values()].sort((a,b) => a.id.localeCompare(b.id));
}

export function paymentRegisterView({ rows=[], orders=[], selectedOrders=[], dateBasis='accrual', from, to, search='', status='', rubPerCny=10 } = {}) {
  const rate = Number(rubPerCny);
  if (!Number.isFinite(rate) || rate <= 0) throw new Error('付款状态汇率无效。');
  const rateMatch=/^(\d+)(?:\.(\d+))?$/.exec(String(rubPerCny));
  if(!rateMatch || (rateMatch[2]||'').length>12)throw new Error('付款状态汇率精度无效。');
  const rateD=10n**BigInt((rateMatch[2]||'').length),rateN=BigInt(rateMatch[1])*rateD+BigInt(rateMatch[2]||'0');
  const toCny=value=>{const abs=value<0n?-value:value,n=abs*rateD,rounded=(n*2n+rateN)/(2n*rateN);return money(value<0n?-rounded:rounded);};
  const metadata = new Map(orders.map(order=>[order.postingNumber,order]));
  const selected = new Set(selectedOrders.map(order=>order.postingNumber));
  const query = String(search).trim().toLocaleLowerCase();
  const groups = new Map(), totals = new Map([...states,'balanceNotice'].map(state=>[state,{state,rowCount:0,buyerPayments:0n,refunds:0n,other:0n,net:0n}]));
  const excluded = { missingOrderDate:0, missingTransactionDate:0 };
  let rowCount=0, buyerCurrencyOnlyRows=0, missingAmountRows=0,latestObservedAt=null;
  const add = (group,row) => {
    group.rowCount++;
    if(row.amount===null&&row.amountMissing){group.missingAmountRows=(group.missingAmountRows||0)+1;return;}
    const amount=amountCents(row.amount);group.net+=amount;
    if(row.kind==='buyerPayment')group.buyerPayments+=amount; else if(row.kind==='buyerRefund')group.refunds-=amount; else group.other+=amount;
  };
  for (const row of rows) {
    const order = metadata.get(row.postingNumber);
    if (query && ![row.postingNumber,row.sku,...(order?.products||[]).flatMap(item=>[item.sku,item.offerId,item.name])].join(' ').toLocaleLowerCase().includes(query)) continue;
    const date = dateBasis === 'order' ? order?.orderDate : row.transactionDate;
    if (!date) { excluded[dateBasis === 'order'?'missingOrderDate':'missingTransactionDate']++; continue; }
    if (from && date < from || to && date > to) continue;
    if ((dateBasis === 'order' || status && status !== 'all') && !selected.has(row.postingNumber)) continue;
    const state=paymentDisplayState(row),k=JSON.stringify([state,row.transactionSource,row.paymentStatus]);
    if(!groups.has(k))groups.set(k,{state,transactionSource:row.transactionSource,paymentStatus:row.paymentStatus,rowCount:0,buyerPayments:0n,refunds:0n,other:0n,net:0n});
    add(groups.get(k),row);add(totals.get(state),row);rowCount++;
    if(row.sourceField==='buyerAmount')buyerCurrencyOnlyRows++;
    if(row.amountMissing)missingAmountRows++;
    if(!latestObservedAt || row.observedAt > latestObservedAt)latestObservedAt=row.observedAt;
  }
  const publish = group => {group={...group,buyerNet:group.buyerPayments-group.refunds};const result={...group};const unknown=group.missingAmountRows===group.rowCount&&group.rowCount>0;for(const field of ['buyerPayments','refunds','buyerNet','other','net']){result[field]=unknown?null:money(group[field]);result[field+'Cny']=unknown?null:toCny(group[field]);}return result;};
  return { basis:'yandex-transaction-status-reference', currency:'RUB',rubPerCny:rate,dateBasis,from:from||null,to:to||null,rowCount,buyerCurrencyOnlyRows,missingAmountRows,storedRowCount:rows.length,latestObservedAt,excluded,states:[...totals.values()].filter(group=>group.state!=='balanceNotice'||group.rowCount>0).map(publish),groups:[...groups.values()].map(publish),notAddedToLedger:true };
}
