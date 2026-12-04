// An order-date management estimate, separate from the dated cash ledger.
// Seller prices already include platform-funded benefits. Deduct gross services
// and never add credited/pending points to either this revenue or the cash ledger.
import {isCancelledOrder} from './order-cancellation.mjs';
import {YANDEX_JANUARY_TARIFF_DATE} from '../public/platform-expenses.js';
const PRICE_SOURCE='yandex.united-orders.sumBillingPriceOfItems';
const COMPENSATION_FIELDS=new Set(['marketplaceDiscountPaymentAmount','spasiboPaymentAmount','yandexPlusPaymentAmount']);
const FEE_KEYS=['commission','logistics','other','advertising'];
const MIN_SAMPLES=3;
// Country is not returned on the order. Reuse this shop's observed charges
// within a comparable group; they are not an assumed Russian contract rate.
function comparableFeeGroup(order, date) {
 const program = order?.yandexProgramType;
 if (!program) return null;
 const buyer = order.yandexBuyerType || '', source = order.yandexSourcePlatform || '';
 const changed = ['FBS','FBY'].includes(program) && buyer !== 'BUSINESS' && (!source || source === 'MARKET');
 return JSON.stringify([program,buyer,source,changed && date >= YANDEX_JANUARY_TARIFF_DATE]);
}
const blankFees=()=>Object.fromEntries(FEE_KEYS.map(key=>[key,0n]));
function decimal(value){
 if(value===null||value===undefined||value==='')return null;
 const match=/^([+-]?)(\d+)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(String(value));
 if(!match||String(value).length>100)return null;
 const exponent=Number(match[4]||0)-(match[3]?.length||0);if(Math.abs(exponent)>30)return null;
 let n=BigInt(match[2]+(match[3]||''));if(match[1]==='-')n=-n;
 return exponent>=0?{n:n*10n**BigInt(exponent),d:1n}:{n,d:10n**BigInt(-exponent)};
}
const rounded=(n,d)=>{const sign=n<0n?-1n:1n,v=n<0n?-n:n;return sign*((v*2n+d)/(d*2n));};
const cents=value=>{const n=decimal(value);return n?rounded(n.n*100n,n.d):null;};
function money(value){if(value===null)return null;if(value>BigInt(Number.MAX_SAFE_INTEGER)||value<BigInt(Number.MIN_SAFE_INTEGER))throw new Error('订单预估金额超出安全范围');return Number(value)/100;}
const day=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString().slice(0,10)===value;
const returned=status=>/return|refund|unredeemed|невыкуп|возврат/i.test(status||'');
const delivered=status=>/^(DELIVERED|Доставлен|Доставлен покупателю)$/i.test(status||'');
// getBusinessOrders OrderStatusType. New or unknown states stay visible for review.
const activeOrderStatuses = new Set(['PLACING','RESERVED','UNPAID','PROCESSING','DELIVERY','PICKUP','DELIVERED','PENDING','PARTIALLY_RETURNED','RETURNED']);
function choose(wrapper,from,to){
 let result=null,cover=false,time=-Infinity;
 for(const value of wrapper?.sourceSnapshots||[wrapper]){
  if(value?.platform!=='yandex'||value.source!=='yandex-united-orders-v1'||value.currency!=='RUB'||!day(value.sourceFrom)||!day(value.sourceTo)||value.sourceFrom>value.sourceTo||value.sourceTo<from||value.sourceFrom>to)continue;
  const observed=Date.parse(value.observedAt);if(!Number.isFinite(observed))continue;
  const covered=value.sourceFrom<=from&&value.sourceTo>=to;
  if(!result||covered&&!cover||covered===cover&&(observed>time||observed===time&&value.sourceTo>result.sourceTo)){result=value;cover=covered;time=observed;}
 }
 return result;
}
function feeCategory(entry){
 if(entry.expenseCategory==='advertising'||['boost','cpm-boost','product-banners','shelf','banners','pushes','popups','mailing','web','tv','yandex-market','pads'].includes(entry.sourceSheet))return 'advertising';
 return ['commission','logistics'].includes(entry.category)?entry.category:'other';
}
function grossFee(entry){
 const explicit=cents(entry.serviceGrossAmount);if(explicit!==null)return explicit;
 const amount=cents(entry.amount),points=cents(entry.pointsOffset);
 if(amount===null)return null;
 if(points!==null)return -amount+points;
 // Unallocated ordinary expenses have no order-price/points overlap. A legacy
 // order netting payment, however, is not proof of a gross service charge.
 return !entry.postingNumber&&entry.financeSource!=='united-marketplace-services'?-amount:null;
}
function costIndex(costs){
 const result=new Map();for(const cost of costs){if(!day(cost.effectiveFrom))continue;const sku=String(cost.sku),versions=result.get(sku)||[];versions.push(cost);result.set(sku,versions);}
 for(const versions of result.values())versions.sort((a,b)=>b.effectiveFrom.localeCompare(a.effectiveFrom));return result;
}
function effectiveCost(versions,date){let low=0,high=versions?.length||0;while(low<high){const at=(low+high)>>>1;if(versions[at].effectiveFrom<=date)high=at;else low=at+1;}return versions?.[low];}
function products(order,snapshot){return order?.products?.length?order.products:snapshot?.items||[];}
function totalProductAmounts(items,field) {
 if(!items?.length)return null;
 let total=0n;
 for(const item of items){
  const amount=cents(item[field]);
  if(amount===null || amount<0n)return null;
  total+=amount;
 }
 return total;
}
function orderPrice(order,snapshot){
 const total=totalProductAmounts(order?.products,'orderSales');
 if(total!==null)return {value:total,source:'platform-order-products'};
 const value=cents(snapshot?.orderSales);
 if(value!==null&&value>=0n&&snapshot?.orderSalesSource===PRICE_SOURCE)return {value,source:PRICE_SOURCE};
 // Older orders and orders awaiting a financial report may already have a
 // complete seller quotation from getBusinessOrders, including its subsidy.
 const merchandise=totalProductAmounts(order?.products,'yandexMerchandiseAmount');
 return {value:merchandise,source:merchandise===null?null:'yandex.business-orders.item-prices'};
}
function reportedOrderPrice(wrapper,creationDay) {
 let latestTime=-Infinity, latestPrice=null;
 for(const row of wrapper?.sourceSnapshots || [wrapper]) {
  if(row?.platform!=='yandex' || row.source!=='yandex-united-orders-v1' || row.currency!=='RUB' ||
     row.orderDate!==creationDay || row.orderSalesSource!==PRICE_SOURCE)continue;
  const value=cents(row.orderSales), observed=Date.parse(row.observedAt);
  if(value!==null && value>=0n && Number.isFinite(observed) && observed>latestTime){
   latestTime=observed;latestPrice=value;
  }
 }
 return latestPrice;
}
function newBucket(date){return {date,orderCount:0,estimatedOrderCount:0,missingOrderCount:0,missingStatusCount:0,missingPriceCount:0,missingFeeCount:0,missingQuantityCount:0,excludedOrderCount:0,excludedCancelledCount:0,cancelledOrderNet:0n,refundReviewCount:0,fallbackOrderCount:0,knownFeeOrderCount:0,missingSkus:new Set(),sales:0n,netExpenses:0n,advertising:0n,knownCost:0n,excludedKnownFees:0n,observedRefunds:0n,storeExpenses:0n,storeAdvertising:0n,unknownStoreFeeCount:0,present:false,availableSales:0n,availableNetExpenses:0n,availableAdvertising:0n,availableKnownCost:0n,availableOrderCount:0,availableMissingSkus:new Set(),availablePresent:false,partialFeeOrderCount:0,partialFeeSales:0n,partialFeeKnownCost:0n,partialPlatformFees:0n,partialAdvertising:0n};}

export function yandexOrderEstimate({orders=[],selectedOrders=[],entries=[],snapshots=[],costs=[],rubPerCny=10,from,to}={}){
 if(!day(from)||!day(to)||from>to)throw new Error('订单预估日期范围无效');
 const rate=decimal(rubPerCny);if(!rate||rate.n<=0n)throw new Error('订单预估汇率无效');
 const cny=value=>value===null?null:money(rounded(value*rate.d,rate.n));
 const metadata=new Map(orders.map(order=>[String(order.postingNumber),order]));
 const wrappers=new Map(snapshots.map(snapshot=>[String(snapshot.postingNumber),snapshot]));
 const indexedCosts=costIndex(costs),byPosting=new Map(),days=new Map(),financial=new Map();
 const bucket=date=>{if(!days.has(date))days.set(date,newBucket(date));return days.get(date);};
 const uniqueEntries=new Set();
 for(const entry of entries){
  if(entry.id!==undefined){if(uniqueEntries.has(String(entry.id)))continue;uniqueEntries.add(String(entry.id));}
  const posting=String(entry.postingNumber||'');
  if(posting){
   if(!financial.has(posting))financial.set(posting,{fees:blankFees(),bookedFees:blankFees(),knownFees:blankFees(),seen:new Set(),unknown:false,refunds:0n,merchandiseRefunds:0n,sales:0n,hasSale:false,hasRefund:false,latest:'',saleQuantities:new Map()});
   const record=financial.get(posting);if(day(entry.date)&&entry.date>record.latest)record.latest=entry.date;
   const orderPayment=entry.financeSource==='united-orders-payment';
   if(entry.category==='refund'||orderPayment&&entry.sourceField==='defectRefundPaymentAmount'){
    const value=cents(entry.amount);record.refunds+=value??0n;record.hasRefund||=value===null||value!==0n;
    if(entry.category==='refund'&&entry.sourceField!=='defectRefundPaymentAmount')record.merchandiseRefunds+=value??0n;
    continue;
   }
   if(orderPayment&&COMPENSATION_FIELDS.has(entry.sourceField)){
    // These receipts settle benefits already included in the seller price.
    record.sales+=cents(entry.amount)??0n;record.hasSale=true;continue;
   }
   if(entry.category==='sale'){
    record.sales+=cents(entry.amount)??0n;record.hasSale=true;
    if(entry.sku&&Number.isSafeInteger(entry.quantity)&&entry.quantity>=0){const sku=String(entry.sku);record.saleQuantities.set(sku,(record.saleQuantities.get(sku)||0)+entry.quantity);}continue;
   }
   if(entry.category==='settlement')continue;
   record.hasServices=true;
   const amount=grossFee(entry),key=feeCategory(entry),booked=cents(entry.amount);
   record.bookedFees[key]-=booked??0n;
   record.knownFees[key]+=amount??(booked===null?0n:-booked);
   if(amount===null)record.unknown=true;else{record.fees[key]+=amount;record.seen.add(key);}
  }else if(day(entry.date)&&entry.date>=from&&entry.date<=to&&!['sale','refund','settlement'].includes(entry.category)){
   const value=grossFee(entry),target=bucket(entry.date);target.present=true;
   if(value===null){target.unknownStoreFeeCount++;continue;}
   target.storeExpenses+=value;target.netExpenses+=value;
   target.availableNetExpenses+=value;target.availablePresent=true;
   if(feeCategory(entry)==='advertising'){target.storeAdvertising+=value;target.advertising+=value;target.availableAdvertising+=value;}
  }
 }
 const context=new Map(),samples=[];
 for(const [posting,order] of metadata){
  const snapshot=choose(wrappers.get(posting),from,to),items=products(order,snapshot),price=orderPrice(order,snapshot),fin=financial.get(posting);
  const status=order.status||order.orderStatus||snapshot?.orderStatus||'',date=order.orderDate;
  if(price.value===null){
   const laterPrice=reportedOrderPrice(wrappers.get(posting),date);
   if(laterPrice!==null){price.value=laterPrice;price.source=PRICE_SOURCE;}
  }
  const quantities=items.length>0&&items.every(item=>item.sku&&Number.isSafeInteger(item.quantity)&&item.quantity>0);
  const quantity=quantities?items.reduce((sum,item)=>sum+BigInt(item.quantity),0n):null;
  const skuSet=new Set(items.map(item=>String(item.sku||''))),sku=skuSet.size===1?[...skuSet][0]:null;
  const isRefund=returned(status)||fin?.hasRefund||cents(snapshot?.refunds)<0n;
  const item={order,snapshot,items,price,fin,status,date,quantity,sku,isRefund};context.set(posting,item);
  if(day(date)&&delivered(status)&&!isCancelledOrder(order,'yandex')&&!isRefund&&price.value>0n&&quantity>0n&&fin&&!fin.unknown&&fin.seen.has('commission')&&fin.seen.has('logistics')&&FEE_KEYS.every(key=>fin.fees[key]>=0n))samples.push({date:fin.latest>date?fin.latest:date,feeGroup:comparableFeeGroup(order,date),sku,sales:price.value,quantity,fees:fin.fees});
 }
 samples.sort((a,b)=>a.date.localeCompare(b.date));
 const pool=()=>({samples:0,sales:0n,quantity:0n,fees:blankFees()});
 const pools=()=>({shop:pool(),bySku:new Map()}),legacy=pools(),byGroup=new Map();let sampleIndex=0;
 function include(target,sample){target.samples++;target.sales+=sample.sales;target.quantity+=sample.quantity;for(const key of FEE_KEYS)target.fees[key]+=sample.fees[key];}
 function addSample(models,sample){
  include(models.shop,sample);
  if(sample.sku){if(!models.bySku.has(sample.sku))models.bySku.set(sample.sku,pool());include(models.bySku.get(sample.sku),sample);}
 }
 const publicOrders=[...selectedOrders].sort((a,b)=>(a.orderDate||a.date||'').localeCompare(b.orderDate||b.date||''));
 const orderSales = {effectiveOrderCount:0, excludedOrderCount:0, unknownStatusCount:0, missingSellerCount:0, refundReviewCount:0};
 let knownSales = 0n;
 for(const selectedOrder of publicOrders){
  const posting=String(selectedOrder.postingNumber);if(byPosting.has(posting))continue;
  const info=context.get(posting)||{order:metadata.get(posting),snapshot:null,items:[],price:{value:null,source:null},fin:financial.get(posting),status:selectedOrder.orderStatus||'',date:selectedOrder.orderDate||selectedOrder.date,quantity:null,sku:null,isRefund:returned(selectedOrder.orderStatus)||financial.get(posting)?.hasRefund};
  const {date,fin,items,status}=info;if(!day(date)||date<from||date>to)continue;
  while(sampleIndex<samples.length&&samples[sampleIndex].date<date){
   const sample=samples[sampleIndex++];addSample(legacy,sample);
   if(sample.feeGroup){if(!byGroup.has(sample.feeGroup))byGroup.set(sample.feeGroup,pools());addSample(byGroup.get(sample.feeGroup),sample);}
  }
  const target=bucket(date);target.present=true;
  if(isCancelledOrder({...selectedOrder,orderStatus:selectedOrder.orderStatus||status},'yandex')){
   orderSales.excludedOrderCount++;
   target.excludedCancelledCount++;
   // Signed payments and net charges form a separate cancellation adjustment.
   // Dated ledger values and cumulative snapshot values describe overlapping evidence.
   const snapshot=info.snapshot;
   const receipts=fin?.hasSale?fin.sales:cents(snapshot?.cashRevenue)??0n;
   const refunds=fin?.hasRefund?fin.refunds:cents(snapshot?.refunds)??0n;
   const charges=fin?.hasServices?Object.values(fin.bookedFees).reduce((a,b)=>a+b,0n):cents(snapshot?.netServiceFees)??0n;
   const cost=cents(selectedOrder.knownCost)??0n;
   const net=receipts+refunds-charges-cost;
   target.cancelledOrderNet+=net;
   byPosting.set(posting,{basis:'cancelled-actuals',method:selectedOrder.cancelledBeforeShipment?'cancelled-before-shipment':'cancelled-known-charges',
    excluded:true,cancelledOrder:true,sales:money(receipts),salesCny:cny(receipts),observedRefunds:money(refunds),observedRefundsCny:cny(refunds),
    knownCost:money(cost),knownCostCny:cny(cost),profit:money(net),profitCny:cny(net),missingCostSkus:[],missingCostSkuCount:0});
   continue;
  }
  const apiStatus = String(selectedOrder.orderStatus || info.order?.status || '').trim().toUpperCase();
  if (activeOrderStatuses.has(apiStatus)) {
   orderSales.effectiveOrderCount++;
   // A full return has no retained merchandise. For a partial return a buyer's
   // cash refund alone cannot establish how much of the seller's subsidy reversed.
   if (apiStatus !== 'RETURNED') {
    if (info.isRefund) {
     orderSales.refundReviewCount++;
     orderSales.missingSellerCount++;
    } else {
     // A later activity report can give the merchandise price for an older
     // order. Selecting by creation day must not discard that evidence.
     const value = totalProductAmounts(info.order?.products, 'yandexMerchandiseAmount') ??
       info.price.value ?? reportedOrderPrice(wrappers.get(posting), date);
     if (value === null) orderSales.missingSellerCount++;
     else knownSales += value;
    }
   }
  } else {
   orderSales.unknownStatusCount++;
   target.missingStatusCount++;
   target.orderCount++;
   target.missingOrderCount++;
   byPosting.set(posting,{basis:'order-operating-estimate',method:'status-review',partial:true,missingStatus:true,profit:null,profitCny:null});
   continue;
  }
  target.orderCount++;
  const absent=new Set();let knownCost=0n,missingQuantity=items.length===0&&info.price.value>0n;
  // A terminal return with a matching seller-price reversal has zero retained
  // merchandise revenue. Costs still follow the original units and any
  // confirmed return to saleable inventory. A partial cash reversal cannot
  // establish what portion of a platform discount the seller retained.
  const hasOwnFees=fin&&!fin.unknown&&fin.seen.has('commission')&&fin.seen.has('logistics');
  const completeReturn=apiStatus==='RETURNED' && info.price.value>0n && hasOwnFees &&
    fin.hasRefund && fin.refunds===fin.merchandiseRefunds && fin.merchandiseRefunds===-info.price.value &&
    fin.hasSale && fin.sales===info.price.value;
  const excluded=info.isRefund&&!completeReturn;
  for(const item of items){
   const sku=String(item.sku||'');if(!sku){missingQuantity=true;continue;}
   if(!Number.isSafeInteger(item.quantity)||item.quantity<=0)missingQuantity=true;
   const cost=effectiveCost(indexedCosts.get(sku),date);if(!cost){absent.add(sku);target.missingSkus.add(sku);continue;}
   const quantity=item.quantity;
   if(!Number.isSafeInteger(quantity)||quantity<0){missingQuantity=true;continue;}
   const unit=decimal(cost.unitCost);if(!unit||unit.n<0n||!['RUB','CNY'].includes(cost.currency))throw new Error('SKU成本格式无效');
   const fx=cost.currency==='CNY'?rate:{n:1n,d:1n};knownCost+=rounded(unit.n*fx.n*BigInt(quantity)*100n,unit.d*fx.d);
  }
  if(selectedOrder.restockCredits?.length){
   const recovered=selectedOrder.restockCredits.reduce((sum,credit)=>sum+(cents(credit.amountRub)??0n),0n);
   knownCost-=recovered<knownCost?recovered:knownCost;
  }
  const snapshotRefunds=cents(info.snapshot?.refunds),datedRefunds=fin?.refunds||0n;
  // These are overlapping sources, not additive. Preserve the stronger known
  // refund evidence when a snapshot predates an actual refund transaction.
  const observedRefunds=snapshotRefunds===null?datedRefunds:snapshotRefunds<datedRefunds?snapshotRefunds:datedRefunds;
  target.observedRefunds+=observedRefunds;
  let fees=null,sales=completeReturn?0n:info.price.value,method=null,missingFee=false,historicalSampleCount=0;
  if(excluded){
   target.excludedOrderCount++;const knownFees=fin?FEE_KEYS.reduce((sum,key)=>sum+fin.fees[key],0n):0n;target.excludedKnownFees+=knownFees;
   fees=fin?.fees||blankFees();sales=null;method='refund-review';
   target.refundReviewCount++;
   if(fin?.unknown){target.missingFeeCount++;missingFee=true;}
  }else{
   if(sales===null)target.missingPriceCount++;
   const ownKnown=(delivered(status)||completeReturn)&&hasOwnFees;
   if(ownKnown){fees=fin.fees;method='observed-gross-services';target.knownFeeOrderCount++;}
   else{
    const models=date<YANDEX_JANUARY_TARIFF_DATE?legacy:byGroup.get(comparableFeeGroup(info.order,date));
    const skuPool=models?.bySku.get(info.sku),model=skuPool?.samples>=MIN_SAMPLES?skuPool:models?.shop;
    historicalSampleCount=model?.samples??0;
    if(sales!==null&&info.quantity>0n&&historicalSampleCount>=MIN_SAMPLES&&!fin?.unknown){
     fees=Object.fromEntries(FEE_KEYS.map(key=>{const expected=key==='logistics'?rounded(info.quantity*model.fees[key],model.quantity):rounded(sales*model.fees[key],model.sales);return [key,fin&&fin.fees[key]>expected?fin.fees[key]:expected];}));method=model===models.shop?'shop-history':'sku-history';if(model===models.shop)target.fallbackOrderCount++;
    }else if(hasOwnFees){
     fees=fin.fees;method='observed-fees-provisional';target.knownFeeOrderCount++;
    }else{missingFee=true;target.missingFeeCount++;}
   }
   if(sales===null||missingFee||missingQuantity)target.missingOrderCount++;else target.estimatedOrderCount++;
  }
  if(missingQuantity){target.missingQuantityCount++;}
  if(sales!==null)target.sales+=sales;
  target.knownCost+=knownCost;
  const gross=fees?FEE_KEYS.reduce((sum,key)=>sum+fees[key],0n):null;
  if(gross!==null){target.netExpenses+=gross+knownCost;target.advertising+=fees.advertising;}
  else target.advertising+=fin?.fees.advertising||0n;
  const net=sales===null||gross===null||missingQuantity||missingFee?null:sales-gross-knownCost;
  if(net!==null){
   target.availablePresent=true;target.availableOrderCount++;target.availableSales+=sales;target.availableNetExpenses+=gross+knownCost;target.availableAdvertising+=fees.advertising;target.availableKnownCost+=knownCost;
   for(const sku of absent)target.availableMissingSkus.add(sku);
  }
  const view={basis:'order-operating-estimate',partial:true,method,historicalSampleCount,minimumHistoricalPostings:MIN_SAMPLES,priceSource:info.price.source,excluded,refundReview:excluded,missingPrice:sales===null&&!excluded,missingFee,missingQuantity,missingCostSkuCount:absent.size,missingCostSkus:[...absent].sort(),sales:money(sales),netExpenses:money(gross===null?null:gross+knownCost),profit:money(net),netBeforeCost:money(sales===null||gross===null?null:sales-gross),commission:money(fees?.commission??null),logistics:money(fees?.logistics??null),other:money(fees?.other??null),advertising:money(fees?.advertising??null),knownCost:money(knownCost),observedRefunds:money(observedRefunds),excludedKnownFees:excluded?money(gross):0};
  view.nonProductExpenses=money(gross);
  if(missingFee && !info.isRefund && info.quantity>0n && !missingQuantity && sales!==null){
   const knownFees=fin?.knownFees||blankFees(),platformFees=FEE_KEYS.reduce((sum,key)=>sum+knownFees[key],0n);
   const expense=platformFees+knownCost,reference={missingFeeTypes:['commission','logistics'].filter(key=>!fin?.seen.has(key)),refunds:0,
    platformFees:fin?.hasServices?money(platformFees):null};
   if(fin?.unknown)reference.missingFeeTypes.push('gross-service-fees');
   for(const [key,value] of Object.entries({sales,knownCost,netExpenses:expense,netBeforeCost:sales-platformFees,
    profit:sales-expense,nonProductExpenses:fin?.hasServices?platformFees:null})){
    reference[key]=money(value);reference[key+'Cny']=cny(value);
   }
   view.knownExpenseReference=reference;target.partialFeeOrderCount++;target.partialFeeSales+=sales;
   target.partialFeeKnownCost+=knownCost;target.partialPlatformFees+=platformFees;target.partialAdvertising+=knownFees.advertising;
  }
  for(const key of ['sales','nonProductExpenses','netExpenses','profit','netBeforeCost','commission','logistics','other','advertising','knownCost','observedRefunds','excludedKnownFees'])view[key+'Cny']=view[key]===null?null:cny(cents(view[key]));byPosting.set(posting,view);
 }
 function present(target){
  const blocked=target.missingStatusCount||target.missingPriceCount||target.missingFeeCount||target.missingQuantityCount||target.refundReviewCount||target.unknownStoreFeeCount;
  const values={sales:target.missingPriceCount?null:target.sales,netExpenses:target.missingFeeCount||target.missingQuantityCount||target.unknownStoreFeeCount?null:target.netExpenses,profit:blocked?null:target.sales-target.netExpenses,advertising:target.advertising,knownCost:target.knownCost,excludedKnownFees:target.excludedKnownFees,observedRefunds:target.observedRefunds,storeExpenses:target.storeExpenses,storeAdvertising:target.storeAdvertising,cancelledOrderNet:target.cancelledOrderNet};
  const result={basis:'order-operating-estimate',partial:true,...Object.fromEntries(['orderCount','estimatedOrderCount','missingOrderCount','missingPriceCount','missingFeeCount','missingQuantityCount','excludedOrderCount','refundReviewCount','fallbackOrderCount','knownFeeOrderCount','unknownStoreFeeCount'].map(key=>[key,target[key]])),missingCostSkuCount:target.missingSkus.size};
  for(const [key,value] of Object.entries(values)){result[key]=money(value);result[key+'Cny']=cny(value);}
  result.excludedCancelledCount=target.excludedCancelledCount;
  result.missingStatusCount=target.missingStatusCount;
  result.availableOrderCount=target.availableOrderCount;result.unavailableOrderCount=target.orderCount-target.availableOrderCount;
  const onlyCancelled=target.orderCount===0&&target.excludedCancelledCount>0;
  result.available={basis:'calculable-order-subset-plus-known-store-fees',partial:true,orderCount:target.availableOrderCount,missingCostSkuCount:target.availableMissingSkus.size,unknownStoreFeeCount:target.unknownStoreFeeCount};
  for(const [key,value] of Object.entries({sales:target.availableSales,netExpenses:target.availableNetExpenses,profit:target.availableSales-target.availableNetExpenses,advertising:target.availableAdvertising,knownCost:target.availableKnownCost})){
   result.available[key]=target.availablePresent||onlyCancelled?money(value):null;result.available[key+'Cny']=target.availablePresent||onlyCancelled?cny(value):null;
  }
  // The available cohort includes posted shared expenses. Isolate its matched
  // orders without treating cash payments or redeemed points as extra sales.
  const included=target.availableOrderCount+target.partialFeeOrderCount,hasOrders=included>0||onlyCancelled;
  const orderSales=target.availableSales+target.partialFeeSales,orderCosts=target.availableKnownCost+target.partialFeeKnownCost;
  const orderExpenses=target.availableNetExpenses-target.storeExpenses+target.partialFeeKnownCost+target.partialPlatformFees;
  const orderProfit=orderSales-orderExpenses;
  result.orderOnly={availableOrderCount:included,unavailableOrderCount:target.orderCount-included,unknownStoreFeeCount:target.unknownStoreFeeCount,partial:true,partialFeeOrderCount:target.partialFeeOrderCount,
   partialFeeSales:money(target.partialFeeSales),partialFeeSalesCny:cny(target.partialFeeSales),partialFeeKnownCost:money(target.partialFeeKnownCost),partialFeeKnownCostCny:cny(target.partialFeeKnownCost)};
  Object.assign(result.orderOnly,{excludedCancelledCount:target.excludedCancelledCount,cancelledOrderNet:money(target.cancelledOrderNet),cancelledOrderNetCny:cny(target.cancelledOrderNet)});
  for(const [key,value] of Object.entries({sales:orderSales,nonProductExpenses:orderExpenses-orderCosts,netExpenses:orderExpenses,profit:orderProfit,
   advertising:target.availableAdvertising-target.storeAdvertising+target.partialAdvertising,knownCost:orderCosts})){
   result.orderOnly[key]=hasOrders?money(value):null;result.orderOnly[key+'Cny']=hasOrders?cny(value):null;
  }
  for(const [key,value] of Object.entries({storeNetExpense:target.storeExpenses,afterStoreProfit:orderProfit+target.cancelledOrderNet-target.storeExpenses})){
   const known=(target.availablePresent||hasOrders)&&!target.unknownStoreFeeCount &&
     (key==='storeNetExpense'||target.orderCount===0||hasOrders);
   result.orderOnly[key]=known?money(value):null;result.orderOnly[key+'Cny']=known?cny(value):null;
  }
  return result;
 }
 const total=newBucket(null);for(const target of days.values()){
  for(const key of Object.keys(total))if(typeof total[key]==='bigint'||typeof total[key]==='number')total[key]+=target[key];for(const sku of target.missingSkus)total.missingSkus.add(sku);for(const sku of target.availableMissingSkus)total.availableMissingSkus.add(sku);total.availablePresent||=target.availablePresent;
 }
 const summary={...present(total),minimumHistoricalPostings:MIN_SAMPLES,warnings:[
  '按下单日独立估算整单经营收入与毛费用，不再叠加已登记付款；未作为实际入账或完整利润。',
  '商品金额已含平台补贴权益，积分不再加到收入；服务费用使用抵扣积分前毛额。',
  '已送达订单以已取得的毛服务费用参考；其他订单使用较早已送达订单样本，后续费用仍可能变化。',
  '已取消订单从订单数与订单利润中排除，已登记的收款、退款、费用及货物成本计入取消单实际净额。退款和退货生命周期未核齐时，订单净额待核。',
  '期间未分配店铺费用按服务发生日单列扣除，不分摊到单笔订单。',
  '可估部分仅汇总同一批可计算订单及已知期间店铺费用，未覆盖订单的收入、成本和费用均不混入该净额。',
 ]};
 if(summary.missingPriceCount)summary.warnings.push(`${summary.missingPriceCount} 单缺少可靠整单商品金额，未用已收现金替代。`);
 if(summary.missingStatusCount)summary.warnings.push(`${summary.missingStatusCount} 单平台状态待核，已保留订单，利润待核。`);
 if(summary.missingFeeCount)summary.warnings.push(`${summary.missingFeeCount} 单费用证据不足，对应日期净额暂缺。`);
 if(summary.missingCostSkuCount)summary.warnings.push(`${summary.missingCostSkuCount} 个 SKU 没有成本，按 0 暂估并待补。`);
 if(summary.refundReviewCount)summary.warnings.push(`${summary.refundReviewCount} 单退款/退货待核对全生命周期，对应日期净额暂缺。`);
 const resultDays=new Map([...days].sort(([a],[b])=>a.localeCompare(b)).map(([date,target])=>[date,{date,...present(target),warnings:summary.warnings}]));
 const hasSalesEvidence = orderSales.effectiveOrderCount > orderSales.missingSellerCount ||
   (orderSales.excludedOrderCount > 0 && orderSales.effectiveOrderCount === 0 && orderSales.unknownStatusCount === 0);
 orderSales.sellerAmount = hasSalesEvidence ? money(knownSales) : null;
 orderSales.sellerAmountCny = hasSalesEvidence ? cny(knownSales) : null;
 return {days:resultDays,summary,byPosting,orderSales};
}
