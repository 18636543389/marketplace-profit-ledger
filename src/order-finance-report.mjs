// Order snapshots are reconciliation evidence, never dated ledger entries.
const MONEY_FIELDS=['cashRevenue','refunds','creditedPoints','pendingPoints','netServiceFees'];
function cents(value){
 if(value===null||value===undefined||value==='')return null;
 const m=/^([+-]?)(\d+)(?:\.(\d{1,2}))?$/.exec(String(value));
 if(!m)throw new Error('订单财务快照金额格式无效');
 const n=BigInt(m[2])*100n+BigInt((m[3]||'').padEnd(2,'0'));
 if(n>BigInt(Number.MAX_SAFE_INTEGER))throw new Error('订单财务快照金额超出范围');
 return m[1]==='-'?-n:n;
}
const money=n=>n===null?null:Number(n)/100;
const date=x=>typeof x==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(x);
function choose(wrapper,from,to){
 const fragments=wrapper?.sourceSnapshots||[wrapper];
 let selected=null,selectedCovers=false,selectedTime=0;
 for(const candidate of fragments){
  if(candidate?.platform!=='yandex'||candidate.source!=='yandex-united-orders-v1'||candidate.currency!=='RUB'||!date(candidate.sourceFrom)||!date(candidate.sourceTo)||candidate.sourceFrom>candidate.sourceTo||from&&candidate.sourceTo<from||to&&candidate.sourceFrom>to)continue;
  const time=Date.parse(candidate.observedAt);if(!Number.isFinite(time))continue;
  const covers=(!from||candidate.sourceFrom<=from)&&(!to||candidate.sourceTo>=to);
  if(!selected||covers&&!selectedCovers||covers===selectedCovers&&(time>selectedTime||time===selectedTime&&candidate.sourceTo.localeCompare(selected.sourceTo)>0)){
   selected=candidate;selectedCovers=covers;selectedTime=time;
  }
 }
 return selected;
}
function costIndex(costs){
 const indexed=new Map();
 for(const cost of costs){
  if(!date(cost.effectiveFrom))continue;
  const sku=String(cost.sku),versions=indexed.get(sku)||[];versions.push(cost);indexed.set(sku,versions);
 }
 for(const versions of indexed.values())versions.sort((a,b)=>b.effectiveFrom.localeCompare(a.effectiveFrom));
 return indexed;
}
function effectiveCost(versions,orderDate){
 if(!versions||!orderDate)return undefined;
 let start=0,end=versions.length;
 while(start<end){const middle=(start+end)>>>1;if(versions[middle].effectiveFrom<=orderDate)end=middle;else start=middle+1;}
 return versions[start];
}
export function orderFinanceView({snapshots=[],orders=[],costs=[],rubPerCny=10,from,to}={}){
 const indexed=new Map(snapshots.map(s=>[String(s.postingNumber),s]));
 const indexedCosts=costIndex(costs);
 const rate=Number(rubPerCny);if(!Number.isFinite(rate)||rate<=0)throw new Error('订单财务汇率无效');
 const totals=Object.fromEntries(MONEY_FIELDS.map(k=>[k,0n]));
 const byPosting=new Map(),missingSkus=new Set(),sourceRanges=new Map(),observedTimes=[];
 let unknownDateCount=0,unknownPointsCount=0,knownCost=0n,missingFeeCount=0,incompleteQuantityCount=0,coverageRangeComplete=true;
 const cny=n=>n===null?null:Math.round(Number(n)/rate)/100;
 for(const order of orders){
  const snapshot=choose(indexed.get(String(order.postingNumber)),from,to);
  if(!snapshot||String(snapshot.postingNumber)!==String(order.postingNumber))continue;
  const fields=Object.fromEntries(MONEY_FIELDS.map(k=>[k,cents(snapshot[k])]));
  if(fields.netServiceFees===null)missingFeeCount++;
  let cost=0n;const absent=new Set();let incompleteQuantity=!order.cancelledBeforeShipment&&!(snapshot.items||[]).length&&Object.values(fields).some(value=>value!==null&&value!==0n);
  // The report gives delivered/transferred quantities; never sum payment-row quantities.
  for(const item of order.cancelledBeforeShipment?[]:snapshot.items||[]){
   if(!item.sku) {incompleteQuantity=true;continue;}
   const price=effectiveCost(indexedCosts.get(String(item.sku)),snapshot.orderDate||order.orderDate);
   if(!price){absent.add(String(item.sku));missingSkus.add(String(item.sku));continue;}
   if(!Number.isSafeInteger(item.quantity)||item.quantity<0){incompleteQuantity=true;continue;}
   const amount=Number(price.unitCost)*item.quantity*(price.currency==='CNY'?rate:1);
   if(!Number.isFinite(amount)||amount<0)throw new Error('SKU成本格式无效');
   cost+=BigInt(Math.round(amount*100));
  }
  if(order.restockCredits?.length){
   const recovered=order.restockCredits.reduce((sum,credit)=>sum+(cents(credit.amountRub)??0n),0n);
   cost-=recovered<cost?recovered:cost;
  }
  if(incompleteQuantity)incompleteQuantityCount++;
  knownCost+=cost;
  const undated=Number.isSafeInteger(snapshot.unknownDateCount)&&snapshot.unknownDateCount>0?snapshot.unknownDateCount:0;
  const unknown=Number.isSafeInteger(snapshot.unknownPointsCount)&&snapshot.unknownPointsCount>0?snapshot.unknownPointsCount:0;
  unknownDateCount+=undated;unknownPointsCount+=unknown;
  for(const k of MONEY_FIELDS)totals[k]+=fields[k]??0n;
  const covered=(!from||snapshot.sourceFrom<=from)&&(!to||snapshot.sourceTo>=to);coverageRangeComplete&&=covered;
  sourceRanges.set(snapshot.sourceFrom+'|'+snapshot.sourceTo,{from:snapshot.sourceFrom,to:snapshot.sourceTo});observedTimes.push(snapshot.observedAt);
  const cashNet=incompleteQuantity||fields.cashRevenue===null||fields.refunds===null||fields.netServiceFees===null?null:fields.cashRevenue+fields.refunds-fields.netServiceFees-cost;
  const view={basis:'activity-filtered-order-snapshot',partial:true,sourceFrom:snapshot.sourceFrom,sourceTo:snapshot.sourceTo,observedAt:snapshot.observedAt,coverageRangeComplete:covered,unknownDateCount:undated,unknownPointsCount:unknown,knownCost:money(cost),knownCostCny:cny(cost),missingCostSkuCount:absent.size,missingCostSkus:[...absent].sort(),incompleteQuantity,cashNetAfterFees:money(cashNet),cashNetAfterFeesCny:cny(cashNet),profitEstimate:null,serviceComponents:snapshot.serviceComponents||[]};
  for(const k of MONEY_FIELDS){view[k]=money(fields[k]);view[k+'Cny']=cny(fields[k]);}
  byPosting.set(String(order.postingNumber),view);
 }
 if(!byPosting.size)return {summary:null,byPosting};
 const ranges=[...sourceRanges.values()].sort((a,b)=>a.from.localeCompare(b.from)||a.to.localeCompare(b.to));
 const missingOrderCount=orders.length-byPosting.size;
 const summary={basis:'activity-filtered-order-snapshot',partial:true,orderCount:byPosting.size,missingOrderCount,coverageRangeComplete:coverageRangeComplete&&!missingOrderCount,sourceFrom:ranges[0].from,sourceTo:ranges.map(r=>r.to).sort().at(-1),sourceRanges:ranges,unknownDateCount,unknownPointsCount,missingFeeCount,incompleteQuantityCount,missingCostSkuCount:missingSkus.size,knownCost:money(knownCost),knownCostCny:cny(knownCost),profitEstimate:null,warnings:['订单快照按报告活动范围取得，包含累计付款、退款和净服务费用；不同日期报表不相加。','Market积分为非现金权益，服务费已可能抵扣积分，不能将积分直接再次加回利润。','缺入账日期的付款和退款保留在快照，未伪造日期记入财务流水。','现金付款加退款减净服务费与已填成本仅作算术核对，不代表完整利润或银行结算。']};
 if(missingOrderCount)summary.warnings.push(`${missingOrderCount} 单尚无可用订单财务快照。`);
 if(!summary.coverageRangeComplete)summary.warnings.push('快照活动范围未完整覆盖所选日期，仅汇总已取得记录。');
 if(missingSkus.size)summary.warnings.push(`${missingSkus.size} 个 SKU 未填成本，未扣该项。`);
 if(incompleteQuantityCount)summary.warnings.push('部分已填成本商品缺少可靠平台数量，未计算该部分成本。');
 observedTimes.sort();summary.minObservedAt=observedTimes[0];summary.maxObservedAt=observedTimes.at(-1);
 for(const k of MONEY_FIELDS){const value=k==='netServiceFees'&&missingFeeCount?null:totals[k];summary[k]=money(value);summary[k+'Cny']=cny(value);}
 const net=missingFeeCount||incompleteQuantityCount?null:totals.cashRevenue+totals.refunds-totals.netServiceFees-knownCost;
 summary.cashNetAfterFees=money(net);summary.cashNetAfterFeesCny=cny(net);
 return {summary,byPosting};
}
