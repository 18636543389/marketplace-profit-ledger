import {cents,money} from './accounting.mjs';
import {isCancelledOrder} from './order-cancellation.mjs';

const asCents=value=>value===null||value===undefined||value===''?null:cents(value,'Ozon 订单金额');
const amount=value=>value===null?null:money(value);
function sumComplete(list){
  return list.length&&list.every(v=>typeof v==='bigint')?list.reduce((a,b)=>a+b,0n):null;
}

// in_process_at is acceptance for processing and can follow order creation.
// It cannot establish which contract applied to an order at the cutover.
export function ozonDiscountOrderTime(order){
  if(!['fbo.created_at','fbs.created_at'].includes(order?.orderDateSource) || !/T.*(?:Z|[+-]\d{2}:\d{2})$/.test(order.orderAt||''))return NaN;
  return Date.parse(order.orderAt);
}
export const ozonDiscountCutover=Date.parse('2026-12-01T00:00:00+03:00');

// Ozon can cancel a finance posting and post the same sale again for the
// same shipment. Keep all cash movements and use the surviving sale for COGS.
export function markOzonRebookedSales(entries, ordersByPosting) {
  const groups = new Map();
  for (const entry of entries) {
    if (!['sale','refund'].includes(entry.category) || !entry.sku || !ordersByPosting.has(entry.postingNumber)) continue;
    const key = JSON.stringify([entry.postingNumber, entry.sku]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  }
  for (const group of groups.values()) {
    if (group.length < 3 || !group.some(e => e.category === 'refund')) continue;
    const {postingNumber, sku} = group[0];
    const metadata = ordersByPosting.get(postingNumber);
    const products = metadata.products.filter(p => p.sku === sku);
    if (!products.length || products.some(p => !Number.isSafeInteger(p.quantity) || p.quantity < 1)) continue;
    if (group.some(e => !Number.isSafeInteger(e.quantity) || e.quantity < 1 || e.quantitySource !== 'finance' ||
      e.manualCorrection || e.originalCurrency === 'CNY' && e.originalAmount == null)) continue;
    const sales = group.filter(e => e.category === 'sale');
    const excess = sales.reduce((sum, e) => sum + e.quantity, 0) - products.reduce((sum, p) => sum + p.quantity, 0);
    if (excess <= 0) continue;
    const reversals = new Map();
    const rawAmount = e => cents(e.originalCurrency === 'CNY' ? e.originalAmount : e.ozonSourceAmountRub ?? e.amount, 'Ozon 销售冲销');
    const sameUnits = (a, b) => a.quantity === b.quantity && (a.originalCurrency || a.currency) === (b.originalCurrency || b.currency);
    for (const refund of group.filter(e => e.category === 'refund')) {
      const debit = rawAmount(refund);
      if (debit >= 0n) continue;
      const match = sale => sameUnits(sale, refund) && rawAmount(sale) === -debit;
      const sale = sales.find(e => e.date === refund.date && !reversals.has(e) && match(e));
      const rebook = sales.find(e => e.date > refund.date && match(e));
      if (!sale || !rebook) continue;
      const returnedToStock = metadata.restockEvents?.some(event => event?.sku === sku &&
        ['ozon.returns.sellable','manual.official-sellable-document'].includes(event.source) &&
        event.quantity > 0 && event.date >= sale.date && event.date <= rebook.date);
      reversals.set(sale, returnedToStock ? 'restocked' : 'rebooked');
    }
    if ([...reversals.keys()].reduce((sum, e) => sum + e.quantity, 0) === excess) {
      for (const [entry, reason] of reversals) entry.ozonSaleCorrection = reason;
    }
  }
}

function skuAmounts(sku,products,entries,excluded,realizedPricing){
  const sales=entries.filter(row=>row.category==='sale'),refunds=entries.filter(row=>row.category==='refund');
  const ordered=sumComplete(products.map(p=>asCents(p.ozonPricing?.sellerAmount??p.orderSales)));
  const financeGross=sumComplete(sales.map(row=>asCents(row.amount)));
  const saleQuantity=sales.reduce((v,row)=>v+(row.ozonSaleCorrection?0:Number(row.quantity||0)),0);
  const orderedQuantity=products.reduce((v,row)=>v+Number(row.quantity||0),0);
  // Finance may cover only some units. Use the complete posting price in that case.
  const financeComplete=sales.length>0&&(!products.length||orderedQuantity>0&&saleQuantity===orderedQuantity);
  const realized=realizedPricing?sumComplete(products.map(p=>p.ozonPricing?.source==='ozon.posting.financial_data'?asCents(p.ozonPricing.buyerAmount):null)):null;
  const gross=financeComplete?financeGross:(realized??ordered);
  const refunded=refunds.reduce((v,row)=>v+asCents(row.amount),0n);
  const seller=excluded?0n:gross===null?null:gross+refunded;
  const finance=(key)=>sumComplete(entries.map(row=>asCents(row.ozonPricing?.[key])));
  const fromProducts=(key)=>sumComplete(products.map(row=>asCents(row.ozonPricing?.[key])));
  let buyer=null,subsidy=null,points=null,co=null;
  if(financeComplete){
    buyer=finance('buyerAmount');subsidy=finance('subsidyAmount');points=finance('discountPoints');co=finance('coInvestment');
  }
  if(buyer===null&&!excluded){
    const orderBuyer=fromProducts('buyerAmount');
    const reversed=refunds.length?sumComplete(refunds.map(row=>asCents(row.ozonPricing?.buyerAmount))):0n;
    if(orderBuyer!==null&&reversed!==null)buyer=orderBuyer+reversed;
  }
  // A cancelled posting can still carry a signed platform discount reversal.
  if(excluded&&!financeComplete&&refunds.length){subsidy=finance('subsidyAmount');points=finance('discountPoints');co=finance('coInvestment');}
  return {sku,sellerAmount:amount(seller!==null&&seller<0n?null:seller),buyerAmount:amount(buyer),subsidyAmount:amount(subsidy),
    discountPoints:amount(points),coInvestment:amount(co),source:financeComplete?'ozon.finance.accrual.by-day':gross!==null?'ozon.posting':'unknown'};
}
export function attachOzonOrderPricing(orders,dateBasis,toCny,sellerMarket){
  let effectiveOrderCount=0,excludedOrderCount=0,missingSellerCount=0,missingSubsidyCount=0;
  const totals={sellerAmount:null,buyerAmount:null,knownSubsidy:null};
  for(const order of orders){
    const status=String(order.orderStatus||'').toLowerCase();
    const excluded=isCancelledOrder(order,'ozon');
    const products=order.platformProducts||[],entries=(order.entries||[]).filter(e=>['sale','refund'].includes(e.category));
    const skus=new Set([...products,...entries].map(row=>row.sku));
    const realizedPricing=sellerMarket==='ru' && ozonDiscountOrderTime(order)>=ozonDiscountCutover;
    const lines=[...skus].map(sku=>skuAmounts(sku,products.filter(p=>p.sku===sku),entries.filter(e=>e.sku===sku),excluded,realizedPricing));
    const sum=key=>amount(sumComplete(lines.map(line=>asCents(line[key]))));
    const refundReview=!excluded && /(?:^|_)(?:returns?|returned|returning|refunded|unredeemed|not_accepted|delivery_failed)(?:$|_)/.test(status) &&
      !entries.some(entry=>entry.category==='refund' && Number(entry.amount)<0);
    const sellerAmount=excluded?0:refundReview?null:sum('sellerAmount');
    const evidenceOfOrders=status||products.length||entries.some(e=>e.category==='sale');
    const pricing={sellerAmount,buyerAmount:sum('buyerAmount'),subsidyAmount:sum('subsidyAmount'),discountPoints:sum('discountPoints'),
      coInvestment:sum('coInvestment'),excluded,refundReview,partial:sellerAmount===null||sum('subsidyAmount')===null,lines,
      source:lines.length&&lines.every(l=>l.source==='ozon.finance.accrual.by-day')?'ozon.finance.accrual.by-day':'ozon.posting'};
    order.ozonPricing=pricing;
    if(!evidenceOfOrders)pricing.noOrderEvidence=true;
    if(!evidenceOfOrders)continue;
    if(excluded){excludedOrderCount++;continue;}
    effectiveOrderCount++;
    if(sellerAmount===null)missingSellerCount++;
    if(pricing.subsidyAmount===null)missingSubsidyCount++;
    for(const [key,value] of Object.entries({sellerAmount,buyerAmount:pricing.buyerAmount,knownSubsidy:pricing.subsidyAmount})){
      if(value!==null)totals[key]=(totals[key]??0n)+asCents(value);
    }
  }
  if(dateBasis!=='order')return null;
  if(!effectiveOrderCount&&excludedOrderCount)totals.sellerAmount=0n;
  const result={effectiveOrderCount,excludedOrderCount,missingSellerCount,missingSubsidyCount};
  for(const [key,v] of Object.entries(totals)){result[key]=amount(v);result[key+'Cny']=v===null?null:toCny(v);}
  return result;
}

const causes={
  refund:'有效销售额已扣退款，订单收入在支出端列退款',
  excluded:'已退货或未取货订单的已登记销售',
  pending:'有效销售额已知，订单收入尚未估全',
  missingPrice:'订单已有收入，有效销售额待核',
  differentPrice:'核算收入与有效订单商品计价差额',
};

export function attachOzonSalesReconciliation(orders, forecast, bridge, orderSales, toCny){
  const bucket=()=>({effective:0n,known:0,effectiveCount:0,excluded:0,missingPrice:0,missingIncome:0,rows:new Map()});
  const period=bucket(),days=new Map();
  const pair=(key,value)=>({[key]:amount(value),[key+'Cny']:toCny(value)});
  for(const order of orders){
    const p=order.ozonPricing,cancelled=order.cancelledOrder===true;
    const sale=p.noOrderEvidence?null:asCents(p.sellerAmount);
    const estimate=forecast.byPosting.get(order.postingNumber),extra=forecast.additionsByPosting.get(order.postingNumber);
    const booked=(order.entries||[]).some(e=>e.category==='sale');
    const contribution=!cancelled&&(order.entries?.length||order.inventoryAdjustmentOnly||order.restockCredits?.length||extra);
    const income=!cancelled&&(booked||extra)?(asCents(order.sales)??0n)+(extra?.income??0n):null;
    const profit=contribution?(asCents(order.operatingAccrual)??0n)-(asCents(order.knownCost)??0n)+(extra?.profit??0n):null;
    const delta=(income??0n)-(sale??0n);
    order.operatingAmounts={...pair('effectiveSales',sale),...pair('income',income),...pair('profit',profit),
      ...pair('incomeMinusEffectiveSales',income!==null&&sale!==null?delta:null),excluded:cancelled,
      profitPartial:!cancelled&&(profit===null||order.profitEstimated===true||Boolean(estimate?.missingCostSkuCount)||
        Boolean(estimate&&!estimate.available)||(!extra&&order.profit===null))};
    let components=[];
    if(delta){
      if(p.noOrderEvidence||sale===null)components=[['missingPrice',delta]];
      else if(income===null)components=[['pending',delta]];
      else{
        const refund=(order.entries||[]).reduce((sum,e)=>e.category==='refund'?sum-asCents(e.amount):sum,0n);
        // Refunds are included in SKU seller amounts unless status already
        // forced the entire sale to zero. Only isolate an observed refund
        // when it was applied by the seller-price calculation.
        const applied=cancelled?0n:refund;
        if(applied)components.push(['refund',applied]);
        if(delta!==applied)components.push([estimate&&!estimate.available?'pending':'differentPrice',delta-applied]);
      }
    }
    if(!days.has(order.date))days.set(order.date,bucket());
    for(const b of [period,days.get(order.date)]){
      if(!p.noOrderEvidence){
        if(p.excluded)b.excluded++;
        else{
          b.effectiveCount++;
          if(sale===null)b.missingPrice++;else{b.known++;b.effective+=sale;}
          if(income===null||estimate&&!estimate.available&&!estimate.knownExpenseReference)b.missingIncome++;
        }
      }
      for(const [key,value] of components){
        const item=b.rows.get(key)||{value:0n,count:0};
        item.value+=value;item.count++;b.rows.set(key,item);
      }
    }
  }
  function publish(b,sales,income){
    const effective=asCents(sales),received=asCents(income);
    const difference=effective===null||received===null?null:received-effective;
    return {...pair('effectiveSales',effective),...pair('income',received),...pair('difference',difference),
      missingEffectiveSalesCount:b.missingPrice,missingIncomeOrderCount:b.missingIncome,
      rows:[...b.rows].map(([key,r])=>({key,label:causes[key],orderCount:r.count,...pair('amount',r.value)}))};
  }
  for(const [date,day] of bridge.byDate){
    const b=days.get(date)??bucket();
    const sales=b.known?money(b.effective):!b.effectiveCount&&b.excluded?0:null;
    day.effectiveOrderCount=b.effectiveCount;
    day.missingEffectiveSalesCount=b.missingPrice;
    day.salesReconciliation=publish(b,sales,day.sales);
    Object.assign(day,pair('effectiveSales',asCents(sales)));
  }
  bridge.summary.salesReconciliation=publish(period,orderSales.sellerAmount,bridge.summary.total.sales);
}
