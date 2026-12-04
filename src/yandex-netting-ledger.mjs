import {PAYMENT_REGISTER_SOURCE,paymentState} from './yandex-payment-register.mjs';
import {yandexRubCents} from './yandex-money.mjs';
import {createHash} from 'node:crypto';

export const YANDEX_NETTING_FINANCE_SOURCE='united-netting-settled-buyer';
const directions={buyerPayment:new Set(['начисление','应计金额']),buyerRefund:new Set(['возврат','удержание','списание','退款','扣除'])};
const normalized=v=>String(v??'').trim().toLowerCase().replaceAll('ё','е');
const validDate=v=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(v)&&Number.isFinite(Date.parse(v))&&new Date(Date.parse(v)).toISOString().slice(0,10)===v;
function cents(v){
  if(!/^-?\d{1,14}(?:\.\d{1,2})?$/.test(String(v)))return null;
  const result=BigInt(String(v).replace('-','').split('.')[0])*100n+BigInt((String(v).split('.')[1]||'').padEnd(2,'0'));
  return String(v).startsWith('-')?-result:result;
}

// A payment and a refund can each have multiple instalments. The order report
// sometimes omits their bank IDs or dates, so it is authoritative for the
// entire order/SKU/direction where the two sources cannot be distinguished.
export function buildYandexNettingLedger({paymentRegister=[],reportCoverage=[],entries=[],businessId,campaignId,from='0001-01-01',to='9999-12-31'}={}){
  const orderDays=new Map(),blocked=new Set(),seen=new Set();
  const output=[],byTransaction=new Map(),byBank=new Map(),knownBankRows=new Set();
  for(const r of paymentRegister){
    if(!r.transactionId||String(r.businessId)!==String(businessId)||String(r.campaignId)!==String(campaignId))continue;
    const key=JSON.stringify([r.transactionId,r.postingNumber,r.sku||'',r.kind]);
    if(!byTransaction.has(key))byTransaction.set(key,new Set());
    byTransaction.get(key).add(r.id);
  }
  let unmatchedCount=0;
  const scope=(order,sku,kind)=>JSON.stringify([String(order),String(sku||''),kind]);
  for(const e of entries){
    if(e.financeSource===YANDEX_NETTING_FINANCE_SOURCE||!e.postingNumber)continue;
    const legacy=!e.financeSource&&e.deliverySchema==='YANDEX';
    if(e.financeSource!=='united-orders-payment'&&!legacy)continue;
    const kind=e.sourceField==='buyerPaymentAmount'||legacy&&e.category==='sale'?'buyerPayment':
      e.sourceField==='refundBuyerPaymentAmount'||legacy&&e.category==='refund'?'buyerRefund':null;
    if(!kind)continue;
    blocked.add(scope(e.postingNumber,e.sku,kind));
    blocked.add(scope(e.postingNumber,'*',kind));
  }
  for(const r of reportCoverage){
    if(r.source!=='orders'||!validDate(r.from)||!validDate(r.to))continue;
    const end=Math.min(Date.parse(r.to),Date.parse(to)),start=Math.max(Date.parse(r.from),Date.parse(from));
    // These are already merged report-coverage records. Conflicting coverage
    // cannot authorize a fallback if any accessible order report is present.
    for(let ms=start;ms<=end;ms+=86400000){
      const d=new Date(ms).toISOString().slice(0,10);
      if(orderDays.get(d)!==false)orderDays.set(d,r.status==='ACCESS_DENIED');
    }
  }
  for(const r of paymentRegister){
    const date=r.transactionDate;
    if(r.source!==PAYMENT_REGISTER_SOURCE || String(r.businessId)!==String(businessId)||String(r.campaignId)!==String(campaignId)||
      !orderDays.get(date)||!['buyerPayment','buyerRefund'].includes(r.kind)||r.state!=='settled'||r.sourceField==='buyerAmount')continue;
    const amount=cents(r.amount);
    const source=normalized(r.transactionSource),expected=r.kind==='buyerPayment'?['платеж покупателя','买家付款']:['возврат платежа покупателя','退回买家付款'];
    const hasBankIdentity=/^[1-9]\d*$/.test(r.bankOrderId||'')&&!!r.sku?.trim()&&validDate(r.bankOrderDate);
    if((!r.transactionId&&!hasBankIdentity)||r.amountMissing||!/^ypr:[a-f0-9]{64}$/.test(r.id)||!/^\d+$/.test(r.postingNumber)||!validDate(r.bankOrderDate)||
      !expected.includes(source)||!directions[r.kind].has(normalized(r.rawType))||paymentState(r.paymentStatus,r.bankOrderDate).state!=='settled'||
      r.currency!=='RUB'||amount===null||(r.kind==='buyerPayment'?amount<=0n:amount>=0n)){unmatchedCount++;continue;}
    const sku=r.sku||'';
    if(blocked.has(scope(r.postingNumber,sku||'*',r.kind))||blocked.has(scope(r.postingNumber,'',r.kind))){unmatchedCount++;continue;}
    const native={};
    if(r.originalCurrency==='CNY'){
      const original=cents(r.originalAmount),rate=Number(r.rubPerCny);
      if(original===null||!(rate>0&&rate<=100000)||!['default','configured'].includes(r.fxSource)||
        yandexRubCents(original,'CNY',rate)!==amount){unmatchedCount++;continue;}
      Object.assign(native,{originalCurrency:'CNY',originalAmount:r.originalAmount,rubPerCny:rate,fxSource:r.fxSource});
    }else if(r.originalCurrency&&r.originalCurrency!=='RUB'){unmatchedCount++;continue;}
    if(byTransaction.get(JSON.stringify([r.transactionId,r.postingNumber,r.sku||'',r.kind]))?.size>1){unmatchedCount++;continue;}
    if(seen.has(r.id))continue;
    seen.add(r.id);
    const buyer=r.kind==='buyerPayment',label=buyer?'已结算买家付款':'已结算买家退款';
    const entry={id:'yandex-netting:'+r.id.slice(4),date,dateSource:'yandex-netting.transactionDate',postingNumber:r.postingNumber,sku,
      offerId:sku,name:'',deliverySchema:'YANDEX',category:buyer?'sale':'refund',amount:r.amount,currency:'RUB',...native,
      quantity:null,quantitySource:null,financeSource:YANDEX_NETTING_FINANCE_SOURCE,sourceField:'transactionSum',
      rawType:'YANDEX: '+label+'（付款报告）',platformOperationName:label,parentId:r.transactionId,
      orderDate:validDate(r.orderDate)?r.orderDate:null,paymentRegisterId:r.id,bankOrderId:r.bankOrderId||null,bankOrderDate:r.bankOrderDate};
    const bankKey=hasBankIdentity?JSON.stringify([businessId,campaignId,r.bankOrderId,r.bankOrderDate,date,r.postingNumber,sku,
      r.kind,r.originalCurrency||'RUB',String(cents(r.originalAmount??r.amount))]):null;
    if(r.transactionId){
      output.push(entry);
      if(bankKey)knownBankRows.add(bankKey);
    }else{
      // The printed payment order can pay many products. Retain its verified
      // item amount and direction, never the repeated bank-document total.
      if(!byBank.has(bankKey))byBank.set(bankKey,[]);
      byBank.get(bankKey).push(entry);
    }
  }
  for(const [key,rows] of byBank){
    if(knownBankRows.has(key)){unmatchedCount+=rows.length;continue;}
    // Identical instalments lacking individual IDs cannot be distinguished
    // from a repeated report line. Count the supported amount once.
    rows.sort((a,b)=>a.paymentRegisterId.localeCompare(b.paymentRegisterId));
    const entry=rows[0];
    entry.id='yandex-netting-bank:'+createHash('sha256').update(key).digest('hex');
    entry.parentId=null;
    entry.sourceIdMissing=true;
    entry.idSource='payment-order-and-settlement-line';
    entry.rawType+=' · 按银行付款单及订单明细核对';
    if(rows.length>1)entry.extraRowsPendingReview=rows.length-1;
    output.push(entry);
    unmatchedCount+=rows.length-1;
  }
  return {entries:output,unmatchedCount};
}
