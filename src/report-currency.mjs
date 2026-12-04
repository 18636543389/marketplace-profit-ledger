import {decimal,rounded,money,cents} from './accounting.mjs';
import {wbReportProductPrice} from './wb.mjs';
import {matchedOrderAmounts} from './operating-trend.mjs';

// Project inputs, before totals, forecasts and costs are calculated. In this
// transient input all amounts use one unit. The stored ledger keeps the
// original currency, conversion evidence and identifiers for audit.
const present=value=>value!==null && value!==undefined && value!=='';
export function asYuan(amount, evidence={}, fallback=10) {
  if(!present(amount))return amount;
  evidence??={};
  if(evidence.originalCurrency==='CNY' && present(evidence.originalAmount) && !evidence.manualCorrection?.fields?.includes('amount'))
    return money(cents(evidence.originalAmount,'平台人民币原值'));
  const rate=decimal(evidence.ledgerRubPerCny??evidence.rubPerCny??fallback,'人民币汇率');
  if(rate.n<=0n)throw new Error('人民币汇率必须大于零');
  const value=decimal(amount,'平台金额');
  return money(rounded(value.n*rate.d*100n,value.d*rate.n));
}
const fieldwise=(record,fields,convert)=>Object.fromEntries(fields.filter(key=>present(record[key])).map(key=>[key,convert(record[key],key)]));
const pricingFields=['sellerAmount','buyerAmount','discountPoints','coInvestment','subsidyAmount'];
function pricing(row,rate){
  if(!row.ozonPricing)return {};
  const original=row.originalPricing??row.ozonPricing.originalPricing;
  return {ozonPricing:{...row.ozonPricing,...fieldwise(row.ozonPricing,pricingFields,(v,k)=>present(original?.[k])?original[k]:asYuan(v,{},rate))}};
}
function entryInYuan(row,rate,platform){
  const fx=row.ledgerRubPerCny??row.rubPerCny??rate;
  const saleSource=platform==='ozon'&&!row.originalCurrency&&['sale','refund'].includes(row.category)?{ozonSourceAmountRub:row.amount}:{};
  const converted={...row,...saleSource,...pricing(row,fx),amount:asYuan(row.amount,row,rate),...fieldwise(row,['pointsOffset','serviceGrossAmount'],v=>asYuan(v,{},fx))};
  if(platform==='yandex' && row.financeSource==='united-marketplace-services' && present(row.pointsOffset)){
    converted.pointsOffset=asYuan(row.pointsOffset,row.pointsOffsetMoney,fx);
    if(present(row.serviceGrossAmount)){
      converted.serviceGrossAmount=money(cents(converted.pointsOffset,'服务抵扣金额')-cents(converted.amount,'已登记服务净额'));
    }
  }
  return converted;
}
function orderInYuan(order,rate,platform){
  const base=order.ledgerRubPerCny??rate;
  return {...order,products:order.products?.map(p=>{
    const fx=p.rubPerCny??base, converted={...p,...pricing(p,fx),
      ...fieldwise(p,['orderSales','yandexMerchandiseAmount'],v=>asYuan(v,p,fx)),
      ...fieldwise(p,['ozonPostingCommissionRub'],v=>p.ozonPostingCommissionCny??asYuan(v,{},fx))};
    if(platform==='wb'){
      const price=wbReportProductPrice(p,fx,'cn')?.wbSellerPrice;
      if(price){const cny=price.currency==='CNY'?Number(price.amount):asYuan(price.amount,{},fx);
        // Local copy used only by the single-unit calculation. Original quotes
        // remain on the product for its official price breakdown.
        converted.wbFeedPrice={currency:'CNY',amount:cny.toFixed(2)};
      }
    }
    return converted;
  })};
}
function snapshotInYuan(s,rate){
  const fx=s.ledgerRubPerCny??s.orderSalesMoney?.rubPerCny??s.netServiceMoney?.rubPerCny??rate;
  const parts=s.sourcePayments||[];
  function paymentAmount(row,key,filtered){
    if(!present(row[key]))return row[key];
    let rub=cents(row[key],'订单快照金额'),yuan=0n;
    for(const part of filtered){
      const isRefund=/^(refund|defectRefund)/.test(part.field);
      if(isRefund!==(key==='refunds'))continue;
      rub-=cents(part.amount,'平台折算金额');
      yuan+=cents(asYuan(part.amount,part,fx),'平台人民币金额');
    }
    return money(yuan+cents(asYuan(money(rub),{},fx),'快照金额'));
  }
  const amounts=(row,rows)=>({...fieldwise(row,['creditedPoints','pendingPoints'],v=>asYuan(v,{},fx)),
    cashRevenue:paymentAmount(row,'cashRevenue',rows),refunds:paymentAmount(row,'refunds',rows)});
  return {...s,...amounts(s,parts),orderSales:asYuan(s.orderSales,s.orderSalesMoney,fx),
    netServiceFees:asYuan(s.netServiceFees,s.netServiceMoney,fx),items:s.items?.map(item=>({...item,...amounts(item,parts.filter(p=>p.sku===item.sku))})),
    serviceComponents:s.serviceComponents?.map(p=>({...p,amount:asYuan(p.amount,p,fx)})),
    ...(s.sourceSnapshots?{sourceSnapshots:s.sourceSnapshots.map(v=>snapshotInYuan(v,rate))}:{})};
}
function unitYuan(cost,rate){
  const price=decimal(cost.unitCost,'SKU 单价'),fx=decimal(cost.ledgerRubPerCny??rate,'成本汇率');
  if(fx.n<=0n)throw new Error('成本汇率必须大于零');
  // Round the extended cost only after applying the platform quantity.
  return Number(rounded(price.n*fx.d*1000000000000n,price.d*fx.n))/1e12;
}
export function yuanReportInput(input){
  const rate=input.settings?.legacyRubPerCny??input.settings?.rubPerCny??10;
  return {...input,displayCurrency:'CNY',settings:{...input.settings,rubPerCny:1},entries:(input.entries||[]).map(e=>entryInYuan(e,rate,input.platform)),
    orders:(input.orders||[]).map(o=>orderInYuan(o,rate,input.platform)),orderFinanceSnapshots:(input.orderFinanceSnapshots||[]).map(s=>snapshotInYuan(s,rate)),
    costs:(input.costs||[]).map(c=>c.currency==='CNY'?c:{...c,unitCost:unitYuan(c,rate),currency:'CNY'}),
    paymentRegister:(input.paymentRegister||[]).map(r=>({...r,amount:asYuan(r.amount,r,rate)}))};
}
export function applyPortfolioYuan(report,yuan){
  // Portfolio RUB totals retain the canonical ledger. CNY totals follow the
  // same native calculation as the individual shop, including its forecasts.
  const copy=(target,source)=>{
    if(!target||!source)return;
    for(const key of Object.keys(target)){
      if(key.endsWith('Cny') && Object.hasOwn(source,key))target[key]=source[key];
      else if(target[key] && source[key] && typeof target[key]==='object' && !Array.isArray(target[key]))copy(target[key],source[key]);
    }
  };
  const {rate,rateIsDefault}=report.cnySummary;
  report.cnySummary={...yuan.cnySummary,rate,rateIsDefault};
  for(const section of ['profitBridge','forecast','operatingForecast','orderSales','orderRefunds'])copy(report[section],yuan[section]);
  const yuanDays=new Map(yuan.trend.map(row=>[row.date,row]));
  for(const row of report.trend)copy(row,yuanDays.get(row.date));
  const yuanOrders=new Map(yuan.orders.map(row=>[row.postingNumber,row]));
  // Keep the already-priced native cohort for mixed-platform operating totals.
  // This index belongs to the in-process portfolio assembly only.
  const nativeAmounts=report.dateBasis==='order'&&report.platform!=='yandex'?new Map():null;
  if(nativeAmounts)Object.defineProperty(report,'nativePortfolioOrderAmounts',{value:nativeAmounts,configurable:true});
  for(const order of report.orders){
    const native=yuanOrders.get(order.postingNumber);
    if(!native)continue;
    if(nativeAmounts)nativeAmounts.set(order.postingNumber,matchedOrderAmounts(native));
    for(const key of ['refundAmount','refundReversal','refundNet'])order[key+'Cny']=native[key]??null;
  }
}
export function yuanFundEvidence(evidence,rate){
  if(!evidence)return {};
  const project=row=>row.currency==='CNY'?row:{...row,amount:asYuan(row.amount,row,rate),currency:'CNY'};
  return {...evidence,withdrawals:(evidence.withdrawals||[]).map(project),...(evidence.balance?{balance:project(evidence.balance)}:{})};
}
