// This view combines management estimates only. It never replaces cash totals
// or recomputes CNY from a shared rate across independently configured shops.
import {isCancelledOrder} from './order-cancellation.mjs';
const BASIS='order-operating-estimate';
const MONEY=['sales','netExpenses','profit','advertising','knownCost'].flatMap(key=>[key,key+'Cny']);
const COUNTS=['orderCount','estimatedOrderCount','missingOrderCount','missingPriceCount','missingFeeCount','missingQuantityCount','missingCostSkuCount','excludedOrderCount','excludedCancelledCount','refundReviewCount','fallbackOrderCount','knownFeeOrderCount','unknownStoreFeeCount','availableOrderCount','unavailableOrderCount'];
const count=value=>Number.isSafeInteger(value)&&value>=0?value:0;
const blankMoney=()=>Object.fromEntries(MONEY.map(key=>[key,{total:0n,seen:false,missing:false}]));
const blank=()=>({money:blankMoney(),available:blankMoney(),counts:Object.fromEntries(COUNTS.map(key=>[key,0])),availableMissingCostSkuCount:0,warnings:new Set(),partial:false});
function sum(target,source,{strict=true}={}){
 for(const key of MONEY){const value=source?.[key];if(Number.isFinite(value)){target[key].total+=BigInt(Math.round(value*100));target[key].seen=true;}else if(strict)target[key].missing=true;}
}
function publish(fields){return Object.fromEntries(MONEY.map(key=>{const field=fields[key];return [key,field.missing||!field.seen?null:Number(field.total)/100];}));}
const hasCohort=source=>MONEY.every(key=>Number.isFinite(source?.[key]));
function collect(target,source,available,counts,warnings=[]){
 sum(target.money,source);
 // A partial cohort must retain matched revenue, expenses and net amount.
 // Never combine revenue from one incomplete cohort with another's expenses.
 if(hasCohort(available)){sum(target.available,available);target.availableMissingCostSkuCount+=count(available.missingCostSkuCount);}
 for(const key of COUNTS)target.counts[key]+=count(counts?.[key]);
 target.partial||=Boolean(source?.partial||counts?.unavailableOrderCount||counts?.missingOrderCount);
 for(const warning of warnings)if(typeof warning==='string'&&warning)target.warnings.add(warning);
}
function present(target){return {basis:BASIS,...publish(target.money),...target.counts,available:{basis:'calculable-order-subset-plus-known-store-fees',partial:true,orderCount:target.counts.availableOrderCount,missingCostSkuCount:target.availableMissingCostSkuCount,unknownStoreFeeCount:target.counts.unknownStoreFeeCount,...publish(target.available)},orderOnly:mergeOrderOnly(target.orderOnly||[]),partial:target.partial,warnings:[...target.warnings]};}

const orderFields=['sales','netExpenses','profit','advertising','knownCost','nonProductExpenses'];
const minor=value=>BigInt(Math.round(value*100));
const convertedCny=(value,rate)=>Number.isFinite(value)?Math.sign(value)*Math.round((Math.abs(value)/rate+Number.EPSILON)*100)/100:null;
export function matchedOrderAmounts(order){
 const estimate=order.estimate?.available?order.estimate:order.estimate?.knownExpenseReference;
 const actual=!order.estimate&&Number.isFinite(order.profit)&&Number.isFinite(order.sales)&&Number.isFinite(order.knownCost);
 if(!estimate&&!actual)return null;
 const sales=estimate?.sales??order.sales,profit=estimate?.profit??order.profit,knownCost=estimate?.knownCost??order.knownCost;
 const advertising=estimate?.advertising??(order.expenseDetails?.groups||[]).filter(group=>group.expenseCategory==='advertising').reduce((sum,group)=>sum+group.netExpense,0);
 const netExpenses=estimate?.netExpenses??sales-profit;
 const result={sales,profit,knownCost,advertising,netExpenses,nonProductExpenses:netExpenses-knownCost};
 return orderFields.every(key=>Number.isFinite(result[key]))?result:null;
}
function mergeOrderOnly(sources){
 if(!sources.length)return null;
 const result={partial:true};
 for(const key of ['pricedUnmodeledOrderCount','unpricedUnmodeledOrderCount','partialFeeOrderCount'])result[key]=sources.reduce((n,v)=>n+count(v[key]),0);
 for(const key of ['unmodeledSales','partialFeeSales','partialFeeKnownCost'].flatMap(key=>[key,key+'Cny'])){
  const known=sources.map(s=>s[key]).filter(Number.isFinite);
  result[key]=known.length?Number(known.reduce((n,v)=>n+BigInt(Math.round(v*100)),0n))/100:null;
 }
 for(const key of ['availableOrderCount','unavailableOrderCount','unknownStoreFeeCount','excludedCancelledCount'])result[key]=sources.reduce((sum,source)=>sum+count(source[key]),0);
 for(const key of [...orderFields,'storeNetExpense','cancelledOrderNet','afterStoreProfit'])for(const suffix of ['','Cny']){
  const values=sources.map(source=>{
   if(key==='nonProductExpenses'&&source[key+suffix]===undefined){
    const total=source['netExpenses'+suffix],cost=source['knownCost'+suffix];
    return Number.isFinite(total)&&Number.isFinite(cost)?(Math.round(total*100)-Math.round(cost*100))/100:null;
   }
   return source[key+suffix];
  }).filter(Number.isFinite);
  result[key+suffix]=values.length&&(!result.unknownStoreFeeCount||orderFields.includes(key)||key==='cancelledOrderNet')?Number(values.reduce((sum,v)=>sum+BigInt(Math.round(v*100)),0n))/100:null;
 }
 return result;
}
// In a mixed portfolio exclude both sides of an order whose profit cannot
// yet be established. Order fields already include any recorded or estimated fees.
function matchedOrderDays(report){
 const days=new Map(),rate=report.cnySummary?.rate;
 if(!Array.isArray(report.orders)||!Number.isFinite(rate)||rate<=0)return days;
 const native=report.nativePortfolioOrderAmounts;
 for(const row of report.trend||[])days.set(row.date,{availableOrderCount:0,unavailableOrderCount:0,excludedCancelledCount:0,unknownStoreFeeCount:0,
  partialFeeOrderCount:row.orderAmounts?.partialFeeOrderCount??0,partialFeeSales:row.orderAmounts?.partialFeeSales??null,partialFeeSalesCny:row.orderAmounts?.partialFeeSalesCny??null,
  partialFeeKnownCost:row.orderAmounts?.partialFeeKnownCost??null,partialFeeKnownCostCny:row.orderAmounts?.partialFeeKnownCostCny??null,
  pricedUnmodeledOrderCount:row.orderAmounts?.pricedUnmodeledOrderCount??0,unpricedUnmodeledOrderCount:row.orderAmounts?.unpricedUnmodeledOrderCount??0,
  unmodeledSales:row.orderAmounts?.unmodeledSales??null,unmodeledSalesCny:row.orderAmounts?.unmodeledSalesCny??null,
  storeNetExpense:row.orderAmounts?.storeNetExpense??null,cancelledOrderNet:row.orderAmounts?.cancelledOrderNet??0,
  storeNetExpenseCny:row.orderAmounts?.storeNetExpenseCny??null,cancelledOrderNetCny:row.orderAmounts?.cancelledOrderNetCny??0});
 for(const order of report.orders){
  const day=days.get(order.date);
  if(!day)continue;
  if(isCancelledOrder(order,report.platform)){day.excludedCancelledCount++;continue;}
  const values=matchedOrderAmounts(order),yuan=native?.get(order.postingNumber);
  if(!values||(native&&!yuan)){day.unavailableOrderCount++;continue;}
  if(order.estimate?.knownExpenseReference&&!order.estimate.available)day.unavailableOrderCount++;
  else day.availableOrderCount++;
  for(const key of orderFields){
   day[key]=(day[key]??0n)+minor(values[key]);
   if(yuan)day[key+'Cny']=(day[key+'Cny']??0n)+minor(yuan[key]);
  }
 }
 for(const day of days.values()){
  const onlyCancelled=day.excludedCancelledCount>0&&!day.availableOrderCount&&!day.unavailableOrderCount;
  for(const key of orderFields)day[key]=typeof day[key]==='bigint'?Number(day[key])/100:onlyCancelled?0:null;
  day.afterStoreProfit=Number.isFinite(day.storeNetExpense)?((day.profit??0)+day.cancelledOrderNet-day.storeNetExpense):null;
  if(native){
   for(const key of orderFields){const n=day[key+'Cny'];day[key+'Cny']=typeof n==='bigint'?Number(n)/100:onlyCancelled?0:null;}
   day.afterStoreProfitCny=Number.isFinite(day.storeNetExpenseCny)?Number(minor(day.profitCny??0)+minor(day.cancelledOrderNetCny)-minor(day.storeNetExpenseCny))/100:null;
  }else for(const key of [...orderFields,'storeNetExpense','cancelledOrderNet','afterStoreProfit'])day[key+'Cny']=convertedCny(day[key],rate);
 }
 return days;
}

export function mergeOperatingTrends(reports,{dateBasis='order'}={}){
 if(dateBasis!=='order'||!reports.some(({report})=>report.operatingForecast?.basis===BASIS))return null;
 const days=new Map(),total=blank();let missingCostSkuCount=0,availableMissingCostSkuCount=0;
 for(const {shop,report} of reports){
  const yandex=shop?.platform==='yandex'||report.platform==='yandex';
  const summary=yandex?report.operatingForecast:report.forecast;
  const otherDays=yandex?null:matchedOrderDays(report);
  missingCostSkuCount+=count(yandex?summary?.missingCostSkuCount:report.summary?.missingCostSkuCount??summary?.missingCostSkuCount);
  availableMissingCostSkuCount+=count(yandex?summary?.available?.missingCostSkuCount:report.summary?.missingCostSkuCount??summary?.missingCostSkuCount);
  const warnings=(summary?.warnings||[]).filter(item=>typeof item==='string').map(item=>`${shop?.name||shop?.platform||'店铺'}：${item}`);
  for(const row of report.trend||[]){
   if(!days.has(row.date))days.set(row.date,blank());
   let source,available,counts;
   if(yandex){
    source=row.operatingEstimate;
    counts={...source,orderCount:row.orderCount??source?.orderCount};
    if(!source){counts.missingOrderCount=count(row.orderCount);counts.unavailableOrderCount=count(row.orderCount);}
    available=source?.available??(hasCohort(source)?source:null);
   }else{
    const existing=row.estimate??row;
    const missing=count(existing.missingOrderCount);
    counts={...existing,orderCount:row.orderCount,excludedCancelledCount:row.orderAmounts?.excludedCancelledCount??0,availableOrderCount:existing.availableOrderCount??(hasCohort(existing)?Math.max(0,count(row.orderCount)-missing):0),unavailableOrderCount:existing.unavailableOrderCount??(hasCohort(existing)?missing:count(row.orderCount))};
    available=existing.available??(hasCohort(existing)?existing:null);
    // Legacy forecasts expose known subtotals even with missing orders. Keep
    // those in the available view while withholding an incomplete full total.
    source=missing?{...existing,...Object.fromEntries(MONEY.map(key=>[key,null]))}:existing;
   }
   collect(days.get(row.date),source,available,counts,warnings);
   collect(total,source,available,counts,warnings);
   const scope=yandex?row.operatingEstimate?.orderOnly:otherDays.get(row.date);
   if(scope)(days.get(row.date).orderOnly??=[]).push(scope);
  }
  const shopScope=yandex?summary?.orderOnly:mergeOrderOnly([...otherDays.values()]);
  if(shopScope){
   if(!yandex&&!report.nativePortfolioOrderAmounts){
    const rate=report.cnySummary.rate;
    for(const key of [...orderFields,'storeNetExpense','cancelledOrderNet','afterStoreProfit'])if(Number.isFinite(shopScope[key]))shopScope[key+'Cny']=convertedCny(shopScope[key],rate);
   }
   (total.orderOnly??=[]).push(shopScope);
  }
 }
 total.counts.missingCostSkuCount=missingCostSkuCount;
 total.availableMissingCostSkuCount=availableMissingCostSkuCount;
 total.partial=true;
 total.warnings.add('经营预估按各店下单日汇总。人民币合计使用跨境账本的人民币金额及本土店折算金额。缺价、缺费用或退货待核的订单不计入可估部分。');
 return {days:new Map([...days].sort(([a],[b])=>a.localeCompare(b)).map(([date,value])=>[date,{date,...present(value)}])),summary:present(total)};
}
