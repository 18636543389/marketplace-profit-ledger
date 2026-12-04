import test from 'node:test';
import assert from 'node:assert/strict';
import {yandexOrderEstimate} from '../src/yandex-order-estimate.mjs';
import {buildReport} from '../src/accounting.mjs';
import {yuanReportInput} from '../src/report-currency.mjs';

const SOURCE='yandex.united-orders.sumBillingPriceOfItems';
const order=(id,date='2026-10-10',status='DELIVERED',products=[{sku:'a',quantity:2}])=>({postingNumber:id,orderDate:date,status,products});
const snapshot=(id,patch={})=>({postingNumber:id,platform:'yandex',source:'yandex-united-orders-v1',currency:'RUB',sourceFrom:'2026-10-01',sourceTo:'2026-11-25',observedAt:'2026-11-25T00:00:00Z',orderSales:'1000.00',orderSalesSource:SOURCE,cashRevenue:'200.00',refunds:'0.00',creditedPoints:'800.00',pendingPoints:'20.00',netServiceFees:'100.00',...patch});
const fee=(id,category,amount,date='2026-10-11',patch={})=>({id:id+'-'+category,postingNumber:id,date,category,amount:'-1.00',serviceGrossAmount:amount,financeSource:'united-marketplace-services',...patch});
const fees=id=>[fee(id,'commission','300.00'),fee(id,'logistics','100.00'),fee(id,'other','50.00'),fee(id,'advertising','50.00',undefined,{category:'other',expenseCategory:'advertising'})];
const cost={sku:'a',unitCost:'10',currency:'CNY',effectiveFrom:'2026-10-01'};
function run({orders=[order('1')],selectedOrders=orders,snapshots=[snapshot('1')],entries=fees('1'),costs=[cost],...rest}={}){return yandexOrderEstimate({orders,selectedOrders,snapshots,entries,costs,from:'2026-10-01',to:'2026-11-25',rubPerCny:10,...rest});}

test('order-date refunds combine documented amounts by order and SKU including cancellations, keeping reversals and the cash ledger separate',()=>{
 const from='2026-10-10',to=from;
 const item=(sku,refunds)=>({sku,refunds});
 const fragment=(id,refunds,items,patch={})=>snapshot(id,{orderDate:from,refunds,items,...patch});
 const docs=[
  {postingNumber:'100',sourceSnapshots:[
   fragment('100','-135.00',[item('a','-135.00')],{sourceFrom:'2026-11-01',sourceTo:'2026-11-04'}),
   fragment('100','-165.00',[item('a','-135.00'),item('b','-30.00')],{sourceFrom:'2026-11-02',sourceTo:'2026-11-06'})]},
  fragment('101','-4.85',[item('a','-4.85')]),fragment('102','0.00',[item('a','0.00')]),
  fragment('104','-999.00',[item('a','-999.00')],{orderDate:'2026-10-11'})];
 const orders=[order('100',from,'CANCELLED'),order('101'),order('102'),order('103'),order('104','2026-10-11')];
 const entry=(id,amount,sku)=>({id,postingNumber:'100',category:'refund',amount,sku,date:'2026-11-02',currency:'RUB'});
 const entries=[entry('a-refund','-100.00','a'),entry('a-refund','-100.00','a'),entry('a-reversal','15.00','a'),
  {...entry('defect','-20.00','b'),category:'logistics',sourceField:'defectRefundPaymentAmount'},
  {...entry('outside','-999.00','a'),postingNumber:'104'},
  {...entry('unallocated','-33.00','a'),postingNumber:'',date:from}];
 const params={platform:'yandex',dateBasis:'order',from,to,orders,entries,orderFinanceSnapshots:docs,settings:{rubPerCny:7}};
 const report=buildReport(params);
 assert.deepEqual(report.orderRefunds,{refundAmount:169.85,refundAmountCny:24.26,refundReversal:15,refundReversalCny:2.14,refundNet:154.85,refundNetCny:22.12,
  bookedRefundAmount:120,bookedRefundAmountCny:17.14,snapshotAdditionalRefundAmount:49.85,snapshotAdditionalRefundAmountCny:7.12,refundOrderCount:2,missingEvidenceOrderCount:1,overlapReviewOrderCount:1});
 assert.equal(report.summary.refundAmount,133); // Includes the unallocated cash refund, excludes the defect deduction and snapshot.
 assert.equal(report.summary.refundReversal,15);
 assert.equal(buildReport({...params,dateBasis:'accrual'}).orderRefunds,null);
 assert.equal(buildReport({...params,search:'103'}).orderRefunds.refundAmount,null);
 assert.equal(buildReport({...params,search:'102'}).orderRefunds.refundAmount,0);
});

test('later covering reports can correct older refund amounts; new activity windows cannot cancel earlier evidence',()=>{
 const from='2026-10-10', fragment=(refunds,range)=>snapshot('100',{orderDate:from,items:[{sku:'a',refunds}],refunds,...range});
 const old=fragment('-120',{sourceFrom:'2026-11-02',sourceTo:'2026-11-07',observedAt:'2026-11-08T00:00:00Z'});
 const newer=fragment('-50',{sourceFrom:'2026-11-01',sourceTo:'2026-11-15',observedAt:'2026-11-16T00:00:00Z'});
 const later=fragment('0',{sourceFrom:'2026-11-16',sourceTo:'2026-11-20',observedAt:'2026-11-21T00:00:00Z'});
 const params={platform:'yandex',dateBasis:'order',orders:[order('100',from,'DELIVERED')],from,to:from,orderFinanceSnapshots:[{postingNumber:'100',sourceSnapshots:[later,old,newer]}]};
 assert.equal(buildReport(params).orderRefunds.refundAmount,50);
 const reversed=buildReport({...params,orderFinanceSnapshots:[],entries:[{id:'reverse',postingNumber:'100',sku:'a',category:'refund',amount:'8.00',date:from}]});
 assert.equal(reversed.orderRefunds.refundNet,-8);
 assert.equal(reversed.orderRefunds.refundOrderCount,0);
 const unresolved=buildReport({...params,orders:[order('100',from,'RETURNED')],orderFinanceSnapshots:[later]});
 assert.equal(unresolved.orderRefunds.refundAmount,null);assert.equal(unresolved.orderRefunds.missingEvidenceOrderCount,1);
});

test('order-date effective Yandex sales count unpaid sales before fee evidence and separate cancellations, unknown status and returns',()=>{
 const product=[{sku:'a',quantity:2,yandexMerchandiseAmount:'210.35'}];
 const orders=['DELIVERED','UNPAID','CANCELLED','RETURNED','PARTIALLY_RETURNED','UNKNOWN','PROCESSING']
  .map((status,i)=>order(String(i+1),undefined,status,i===0||i===6?undefined:product));
 orders.push(order('outside','2026-10-11','DELIVERY',product));
 const params={platform:'yandex',dateBasis:'order',from:'2026-10-10',to:'2026-10-10',orders,orderFinanceSnapshots:[snapshot('1')],settings:{rubPerCny:10}};
 const report=buildReport(params);
 assert.deepEqual(report.orderSales,{effectiveOrderCount:5,excludedOrderCount:1,unknownStatusCount:1,missingSellerCount:2,refundReviewCount:1,sellerAmount:1210.35,sellerAmountCny:121.04});
 assert.equal(report.summary.sales,null);
 assert.equal(buildReport({...params,dateBasis:'accrual'}).orderSales,null);
 assert.equal(buildReport({...params,search:'7'}).orderSales.sellerAmount,null);
 assert.equal(buildReport({...params,search:'3'}).orderSales.sellerAmount,0);
});

test('both the order-date card and pending estimate can use a later report for an old order',()=>{
 const day='2026-10-10',vendorItems=[{sku:'a',quantity:2,yandexMerchandiseAmount:'1200.00'}];
 const orders=[order('1',day,'DELIVERED',vendorItems),order('2',day,'PROCESSING')];
 const snapshots=[snapshot('1',{orderDate:day}),snapshot('2',{orderDate:day,sourceFrom:'2026-11-01',sourceTo:'2026-11-15',orderSales:'245.00'})];
 const result=run({orders,snapshots,from:day,to:day});
 assert.equal(result.orderSales.sellerAmount,1445);
 assert.equal(result.byPosting.get('1').sales,1000);
 assert.equal(result.byPosting.get('2').sales,245);
});

test('order month retains pending sales together with later official fees and replaces the estimate without a second sale',()=>{
 const date='2026-10-31',next='2026-11-03',id='pending',pending=order(id,date,'PROCESSING',[{sku:'a',quantity:1,yandexMerchandiseAmount:'130.00'}]);
 const input={orders:[pending],snapshots:[],entries:[fee(id,'commission','21.00',next),fee(id,'logistics','12.00',next)],costs:[],from:date,to:date};
 const first=run(input);
 assert.deepEqual([first.summary.orderOnly.sales,first.summary.orderOnly.profit,first.byPosting.get(id).method],[130,97,'observed-fees-provisional']);
 const entries=[...input.entries,{id:'paid',postingNumber:id,date:next,category:'sale',amount:'130.00'}];
 const final=run({...input,entries,orders:[{...pending,status:'DELIVERED'}]});
 assert.deepEqual([final.summary.orderOnly.sales,final.summary.orderOnly.profit,final.byPosting.get(id).method],[130,97,'observed-gross-services']);
 assert.equal(run({...input,entries,from:next,to:next}).summary.orderCount,0);
});

test('noncancelled full return with matched sale and refund keeps the original fees and credits only confirmed restocking',()=>{
 const id='1',date='2026-10-10',returned=order(id,date,'RETURNED');
 const entries=[...fees(id),{id:'receipt',postingNumber:id,date,category:'sale',amount:'1000.00'},
  {id:'refund',postingNumber:id,date:'2026-11-02',category:'refund',amount:'-1000.00'}];
 const input={orders:[returned],entries,from:date,to:date};
 const retained=run(input);assert.equal(retained.summary.orderCount,1);
 assert.deepEqual([retained.summary.orderOnly.sales,retained.summary.orderOnly.nonProductExpenses,retained.summary.orderOnly.knownCost,retained.summary.orderOnly.profit],[0,500,200,-700]);
 const restocked=run({...input,selectedOrders:[{...returned,restockCredits:[{amountRub:200}]}]});
 assert.equal(restocked.summary.orderOnly.profit,-500);
});

test('full seller amount uses gross services without adding cash receipts or points again',()=>{
 const input={orders:[order('1')],snapshots:[snapshot('1')],entries:[...fees('1'),{id:'cash',postingNumber:'1',date:'2026-10-15',category:'sale',amount:'200.00',sku:'a',quantity:2}],costs:[cost]};
 const before=structuredClone(input),result=run(input),day=result.days.get('2026-10-10');
 assert.equal(day.sales,1000);assert.equal(day.netExpenses,700);assert.equal(day.profit,300);assert.equal(day.profitCny,30);assert.equal(day.advertising,50);assert.equal(day.knownCost,200);
 assert.equal(day.basis,'order-operating-estimate');assert.equal(result.byPosting.get('1').method,'observed-gross-services');assert.deepEqual(input,before);
 assert.equal(result.days.has('2026-10-15'),false);
});

test('seller compensation payments do not become unknown service fees or increase order revenue twice',()=>{
 const compensation=(id,amount)=>({id,postingNumber:'1',date:'2026-10-11',category:'other',amount,
  financeSource:'united-orders-payment',sourceField:id});
 const entries=[...fees('1'),compensation('marketplaceDiscountPaymentAmount','120.00'),
  compensation('spasiboPaymentAmount','3.00'),compensation('yandexPlusPaymentAmount','40.00')];
 const result=run({entries});
 assert.equal(result.byPosting.get('1').sales,1000);
 assert.equal(result.byPosting.get('1').profit,300);
 assert.equal(result.summary.missingFeeCount,0);
});

test('API merchandise totals fill missing financial quotations once in each shop currency',()=>{
 const date='2026-10-10';
 for(const market of ['ru','cn']){
  const original=amount=>market==='cn'?{originalCurrency:'CNY',originalAmount:amount/10,rubPerCny:10}:{};
  const line={sku:'a',quantity:2,yandexMerchandiseAmount:1200,...original(1200)};
  const raw={platform:'yandex',dateBasis:'order',from:date,to:date,settings:{rubPerCny:9},
   orders:[order('1',date,'DELIVERED',[line])],
   entries:[fee('1','commission',120,date,{amount:-120,...original(-120)}),fee('1','logistics',30,date,{amount:-30,...original(-30)})]};
  const result=buildReport(market==='cn'?yuanReportInput(raw):raw);
  const factor=market==='cn'?1:10;
  assert.equal(result.operatingForecast.orderOnly.sales,120*factor);
  assert.equal(result.operatingForecast.orderOnly.profit,105*factor);
  assert.equal(result.operatingForecast.orderOnly.sales,result.orderSales.sellerAmount);
 }
 const invalid=run({orders:[order('1',undefined,'DELIVERED',[{sku:'a',quantity:2,yandexMerchandiseAmount:120},{sku:'b',quantity:1}])],snapshots:[]});
 assert.equal(invalid.byPosting.get('1').profit,null);
});

test('a cancelled order and its snapshot record defect refunds and seller compensation only once',()=>{
 const cancelled=order('1',undefined,'CANCELLED');
 const entries=[{id:'bonus',postingNumber:'1',category:'other',amount:'20.00',date:'2026-10-11',financeSource:'united-orders-payment',sourceField:'marketplaceDiscountPaymentAmount'},
  {id:'defect',postingNumber:'1',category:'logistics',amount:'-5.00',date:'2026-10-11',financeSource:'united-orders-payment',sourceField:'defectRefundPaymentAmount'}];
 const result=run({entries,orders:[cancelled],snapshots:[snapshot('1',{cashRevenue:'20.00',refunds:'-5.00',netServiceFees:'2.00'})]});
 assert.equal(result.byPosting.get('1').sales,20);
 assert.equal(result.byPosting.get('1').observedRefunds,-5);
 assert.equal(result.summary.orderOnly.cancelledOrderNet,13);
});

test('missing prices or fee evidence remain missing instead of zero-valued revenue or costs',()=>{
 const noPrice=run({snapshots:[snapshot('1',{orderSales:null,orderSalesSource:null})]});assert.equal(noPrice.summary.sales,null);assert.equal(noPrice.summary.profit,null);assert.equal(noPrice.summary.missingPriceCount,1);
 const badSource=run({snapshots:[snapshot('1',{orderSalesSource:'unverified'})]});assert.equal(badSource.summary.sales,null);
 const noFees=run({entries:[]});assert.equal(noFees.summary.sales,1000);assert.equal(noFees.summary.profit,null);assert.equal(noFees.summary.netExpenses,null);assert.equal(noFees.summary.missingFeeCount,1);
 const netOnly=run({entries:[fee('1','commission',null),fee('1','logistics',null)]});assert.equal(netOnly.summary.profit,null);assert.equal(netOnly.summary.missingFeeCount,1);
});

test('missing SKU cost still calculates with a zero estimate and an explicit warning',()=>{
 const result=run({costs:[]});assert.equal(result.summary.profit,500);assert.equal(result.summary.knownCost,0);assert.equal(result.summary.missingCostSkuCount,1);assert.match(result.summary.warnings.join(' '),/没有成本/);
 const late=run({costs:[{...cost,effectiveFrom:'2026-10-11'}]});assert.equal(late.summary.knownCost,0);
 const invalidQty=run({orders:[order('1',undefined,undefined,[{sku:'a',quantity:null}])]});assert.equal(invalidQty.summary.profit,null);assert.equal(invalidQty.summary.missingQuantityCount,1);
});

test('metadata product prices are line totals and costs preserve decimal precision and FX',()=>{
 const result=run({orders:[order('1',undefined,undefined,[{sku:'a',quantity:3,orderSales:'1200.00'}])],costs:[{...cost,unitCost:'0.005',currency:'RUB'}],rubPerCny:8});
 assert.equal(result.summary.sales,1200);assert.equal(result.summary.knownCost,0.02);assert.equal(result.summary.profit,699.98);assert.equal(result.summary.salesCny,150);
});

test('one covering snapshot is selected without adding another source window',()=>{
 const result=run({snapshots:[{postingNumber:'1',sourceSnapshots:[snapshot('1'),snapshot('1',{sourceFrom:'2026-11-20',observedAt:'2026-11-25T01:00:00Z',orderSales:'9999.00'})]}]});assert.equal(result.summary.sales,1000);
});

test('January fee samples use creation day, fulfillment and buyer type; observed charges remain usable',()=>{
 const priced=(id,date,program='FBS',buyer='PERSON',status='DELIVERED')=>({
  ...order(id,date,status,[{sku:'a',quantity:1,orderSales:'1000'}]),
  yandexProgramType:program,yandexBuyerType:buyer,yandexSourcePlatform:'MARKET'
 });
 const history=(prefix,date,program,buyer)=>[1,2,3].map(n=>priced(prefix+n,date,program,buyer));
 const old=history('old','2027-01-13','FBS','PERSON');
 const other=[...history('fby','2027-01-16','FBY','PERSON'),...history('business','2027-01-16','FBS','BUSINESS')];
 const current=history('new','2027-01-18','FBS','PERSON');
 const lagged=history('lagged','2027-01-15','FBS','PERSON');
 const selected=[priced('pre','2027-01-15','FBS','PERSON','PROCESSING'),priced('boundary','2027-01-16','FBS','PERSON','PROCESSING'),
  priced('missing','2027-01-18','FBS','PERSON','PROCESSING'),priced('enough','2027-01-20','FBS','PERSON','PROCESSING'),
  priced('actual','2027-01-16'),priced('unknown','2027-01-20','','PERSON','PROCESSING')];
 const settled=[...old,...other,...current,...lagged,selected[4]];
 const entries=settled.flatMap(o=>fees(o.postingNumber).map(e=>({...e,date:o.postingNumber.startsWith('lagged')?'2027-01-17':o.orderDate})));
 const result=run({orders:[...old,...other,...current,...lagged,...selected],entries,snapshots:[],selectedOrders:selected,from:'2027-01-15',to:'2027-01-20'});
 const at=id=>result.byPosting.get(id);
 assert.equal(at('pre').historicalSampleCount,3);
 assert.equal(at('boundary').missingFee,true);
 assert.equal(at('missing').historicalSampleCount,1);
 assert.equal(at('missing').profit,null);
 assert.equal(at('enough').historicalSampleCount,4);
 assert.equal(at('enough').method,'sku-history');
 assert.equal(at('unknown').missingFee,true);
 assert.equal(at('actual').method,'observed-gross-services');
});

function historical(){
 const orders=[1,2,3].map(n=>order(String(n),'2026-10-0'+n));
 const entries=orders.flatMap(o=>fees(o.postingNumber).map(e=>({...e,date:o.orderDate})));
 return {orders,entries,snapshots:orders.map(o=>snapshot(o.postingNumber))};
}
test('earlier delivered samples estimate the entire pending or partly paid order once',()=>{
 const sample=historical(),pending=order('4','2026-10-10','PROCESSING');
 const result=run({...sample,orders:[...sample.orders,pending],selectedOrders:[pending],snapshots:[...sample.snapshots,snapshot('4')],entries:[...sample.entries,{id:'part-payment',date:'2026-10-10',postingNumber:'4',category:'sale',amount:'100.00',sku:'a',quantity:2},fee('4','commission','350.00','2026-10-10')]});
 assert.equal(result.summary.sales,1000);assert.equal(result.summary.netExpenses,750);assert.equal(result.summary.profit,250);assert.equal(result.summary.estimatedOrderCount,1);assert.equal(result.byPosting.get('4').method,'sku-history');
});

test('history requires at least three earlier, non-refunded delivered gross-fee samples',()=>{
 const sample=historical(),pending=order('4','2026-10-10','PROCESSING');
 for(const invalid of [
  {...sample,orders:sample.orders.slice(0,2)},
  {...sample,entries:sample.entries.map(e=>({...e,date:'2026-10-10'}))},
  {...sample,orders:sample.orders.map(o=>({...o,status:'PROCESSING'}))},
  {...sample,entries:[...sample.entries,{id:'refund',postingNumber:'1',date:'2026-10-05',category:'refund',amount:'-1.00'}]},
  {...sample,entries:sample.entries.filter(e=>e.category!=='logistics')},
 ]){
  const result=run({...invalid,orders:[...invalid.orders,pending],selectedOrders:[pending],snapshots:[...sample.snapshots,snapshot('4')]});assert.equal(result.summary.profit,null);assert.equal(result.summary.missingFeeCount,1);
 }
});

test('shop history fallback is explicit and cancelled/returned prices never become gains',()=>{
 const sample=historical(),pending=order('4','2026-10-10','PROCESSING',[{sku:'b',quantity:2}]);
 const fallback=run({...sample,orders:[...sample.orders,pending],selectedOrders:[pending],snapshots:[...sample.snapshots,snapshot('4')],costs:[]});assert.equal(fallback.summary.fallbackOrderCount,1);assert.equal(fallback.byPosting.get('4').method,'shop-history');
 const cancelled=run({orders:[order('1',undefined,'CANCELLED')]});assert.equal(cancelled.summary.sales,0);assert.equal(cancelled.summary.profit,0);assert.equal(cancelled.summary.excludedKnownFees,0);assert.equal(cancelled.summary.knownCost,0);assert.equal(cancelled.summary.excludedCancelledCount,1);
 const refund=run({orders:[order('1',undefined,'RETURNED')],snapshots:[snapshot('1',{refunds:'-100.00'})]});assert.equal(refund.summary.profit,null);assert.equal(refund.summary.refundReviewCount,1);assert.equal(refund.summary.observedRefunds,-100);assert.equal(refund.summary.excludedKnownFees,500);
});

test('a refund transaction blocks a delivered order even when its snapshot has not updated',()=>{
 const result=run({entries:[...fees('1'),{id:'refund',postingNumber:'1',date:'2026-10-12',category:'refund',amount:'-100.00'}]});assert.equal(result.summary.profit,null);assert.equal(result.summary.refundReviewCount,1);assert.equal(result.summary.observedRefunds,-100);
});

test('unrecognized API order status cannot generate a profitable historical estimate',()=>{
 const sample=historical(),pending=order('4','2026-10-10','UNKNOWN');
 const publicFee={id:'shared',postingNumber:'',date:pending.orderDate,category:'other',amount:'-10.00'};
 const result=run({...sample,orders:[...sample.orders,pending],selectedOrders:[pending],entries:[...sample.entries,publicFee],snapshots:[...sample.snapshots,snapshot('4')]});
 assert.equal(result.orderSales.unknownStatusCount,1);
 assert.equal(result.byPosting.get('4').profit,null);
 assert.equal(result.summary.estimatedOrderCount,0);
 assert.equal(result.summary.profit,null);
 assert.equal(result.summary.orderOnly.storeNetExpense,10);
 assert.equal(result.summary.orderOnly.afterStoreProfit,null);
});

test('only noncancelled postings contribute to Yandex counts and estimates, while dated cancellation economics remain signed',()=>{
 const pendingCancel=order('c','2026-10-12','CANCELLED'), delivered=order('d'), returned=order('r',undefined,'RETURNED');
 const result=run({orders:[pendingCancel,delivered,returned],selectedOrders:[{...pendingCancel,knownCost:20},delivered,returned],snapshots:[snapshot('c'),snapshot('d'),snapshot('r')],
  entries:[...fees('d'),{id:'paid',date:'2026-10-12',category:'sale',postingNumber:'c',amount:'300.00'},
   {id:'refund',date:'2026-10-13',category:'refund',postingNumber:'c',amount:'-300.00'},
   {id:'real-charge',date:'2026-10-13',category:'logistics',postingNumber:'c',amount:'-10.00'},
   {id:'shop',date:'2026-10-12',category:'other',postingNumber:'',amount:'-5.00'}]});
 const day=result.days.get('2026-10-12');
 assert.deepEqual([day.orderCount,day.availableOrderCount,day.orderOnly.profit,day.orderOnly.netExpenses,day.orderOnly.excludedCancelledCount,day.orderOnly.cancelledOrderNet,day.orderOnly.afterStoreProfit],[0,0,0,0,1,-30,-35]);
 assert.deepEqual([result.summary.orderCount,result.summary.refundReviewCount,result.summary.orderOnly.profit,result.summary.orderOnly.cancelledOrderNet,result.summary.orderOnly.afterStoreProfit],[2,1,300,-30,265]);
});

test('unallocated store gross expenses and signed adjustments have their own dates',()=>{
 const extra=[
  fee('', 'other','250.00','2026-10-20',{id:'shop-ad',postingNumber:'',expenseCategory:'advertising',amount:'-100.00',pointsOffset:'150.00'}),
  {id:'shop-other',postingNumber:'',date:'2026-10-20',category:'other',amount:'-30.00'},
  {id:'shop-reversal',postingNumber:'',date:'2026-10-20',category:'other',amount:'10.00'},
  {id:'outside',postingNumber:'',date:'2026-09-30',category:'other',amount:'-999.00'},
 ];
 const result=run({entries:[...fees('1'),...extra]});
 assert.equal(result.days.get('2026-10-20').sales,0);assert.equal(result.days.get('2026-10-20').profit,-270);assert.equal(result.days.get('2026-10-20').storeExpenses,270);assert.equal(result.days.get('2026-10-20').storeAdvertising,250);
 assert.equal(result.summary.profit,30);assert.equal(result.summary.advertising,300);assert.equal(result.summary.netExpenses,970);assert.equal(result.byPosting.get('1').profit,300);
 const subset=result.summary.orderOnly;
 assert.equal(subset.nonProductExpenses,subset.netExpenses-subset.knownCost);
 assert.equal(subset.sales-subset.nonProductExpenses-subset.knownCost,subset.profit);
 assert.deepEqual([subset.sales,subset.netExpenses,subset.profit,subset.advertising,subset.storeNetExpense,subset.afterStoreProfit,subset.afterStoreProfitCny],[1000,700,300,50,270,30,3]);
 assert.equal(result.days.get('2026-10-20').orderOnly.profit,null);
 assert.equal(result.days.get('2026-10-20').orderOnly.afterStoreProfit,-270);
});

test('unknown public service cost leaves order estimate intact and after-store profit unknown',()=>{
 const result=run({entries:[...fees('1'),fee('','other',null,'2026-10-10',{id:'unknown-shared',amount:'-10'})]});
 assert.equal(result.summary.orderOnly.profit,300);
 assert.equal(result.summary.orderOnly.unknownStoreFeeCount,1);
 assert.equal(result.summary.orderOnly.afterStoreProfit,null);
 assert.equal(result.summary.orderOnly.storeNetExpenseCny,null);
});

test('selected order IDs and period filter prevent another order from entering the estimate',()=>{
 const other=order('2');const result=run({orders:[order('1'),other],selectedOrders:[order('1')],snapshots:[snapshot('1'),snapshot('2')],entries:[...fees('1'),...fees('2')]});assert.equal(result.summary.orderCount,1);assert.equal(result.summary.sales,1000);assert.equal(result.byPosting.has('2'),false);
 const outside=run({from:'2026-11-01'});assert.equal(outside.summary.orderCount,0);assert.equal(outside.days.size,0);
});

test('unknown quantities with known unit costs block net reference and duplicate fee IDs count once',()=>{
 const result=run({entries:[...fees('1'),...fees('1')]});assert.equal(result.summary.profit,300);
 const offset=run({entries:fees('1').map(e=>({...e,serviceGrossAmount:undefined,amount:'-10.00',pointsOffset:'15.00'}))});assert.equal(offset.summary.netExpenses,300);assert.equal(offset.summary.profit,700);
 const noItems=run({orders:[order('1',undefined,undefined,[])]});assert.equal(noItems.summary.profit,null);assert.equal(noItems.summary.missingQuantityCount,1);
 const noQtyNoCost=run({orders:[order('1',undefined,undefined,[{sku:'a',quantity:null}])],costs:[]});assert.equal(noQtyNoCost.summary.profit,null);assert.equal(noQtyNoCost.summary.missingQuantityCount,1);assert.equal(noQtyNoCost.summary.availableOrderCount,0);
 const zeroQty=run({orders:[order('1',undefined,undefined,[{sku:'a',quantity:0,orderSales:'1000.00'}])]});assert.equal(zeroQty.summary.profit,null);assert.equal(zeroQty.summary.missingQuantityCount,1);assert.equal(zeroQty.summary.availableOrderCount,0);assert.equal(zeroQty.summary.available.profit,null);assert.equal(zeroQty.byPosting.get('1').profit,null);
 const cancelledZero=run({orders:[order('1',undefined,'CANCELLED',[{sku:'a',quantity:0}])]});assert.equal(cancelledZero.summary.profit,0);assert.equal(cancelledZero.summary.missingQuantityCount,0);
});

test('missing fees keep reliable order revenue, sourced expenses and costs in the order month as a partial reference only',()=>{
 const date='2026-10-31',next='2026-11-10';
 const items=[{sku:'a',quantity:1,yandexMerchandiseAmount:'130.00'}];
 const orders=['priced','unbilled','returned','cancelled'].map((id,i)=>order(id,date,['PROCESSING','DELIVERY','PARTIALLY_RETURNED','CANCELLED'][i],items));
 const entries=[fee('priced','commission','14.00',next,{amount:'-7.00'}),fee('priced','other',null,next,{amount:'-2.00',pointsOffset:null})];
 const res=run({orders,entries,snapshots:[],from:date,to:date});
 assert.equal(res.byPosting.get('unbilled').profit,null);
 const note=res.byPosting.get('unbilled').knownExpenseReference;
 assert.deepEqual([note.sales,note.knownCost,note.platformFees,note.nonProductExpenses,note.profit],[130,100,null,null,30]);
 assert.deepEqual(note.missingFeeTypes,['commission','logistics']);
 assert.equal(res.byPosting.get('priced').knownExpenseReference.platformFees,16);
 assert.equal(res.byPosting.get('returned').knownExpenseReference,undefined);
 assert.equal(res.byPosting.get('cancelled').knownExpenseReference,undefined);
 assert.deepEqual([res.summary.orderOnly.partialFeeOrderCount,res.summary.orderOnly.partialFeeSales,res.summary.orderOnly.partialFeeKnownCost,
  res.summary.orderOnly.profit,res.summary.orderOnly.profitCny,res.summary.orderOnly.availableOrderCount],[2,260,200,44,4.4,2]);
 assert.equal(res.summary.profit,null);
 assert.equal(res.days.get(date).orderOnly.partialFeeKnownCostCny,20);
 const reloaded=buildReport({platform:'yandex',dateBasis:'order',from:date,to:date,orders,entries,costs:[cost]});
 assert.equal(reloaded.orders.find(o=>o.postingNumber==='unbilled').estimate.knownExpenseReference.profit,30);
});

test('available net reference covers exactly the calculable order subset plus known store fees',()=>{
 const known=order('1'),returned=order('2',undefined,'RETURNED'),missing=order('3'),shopFee={id:'shop',postingNumber:'',date:'2026-10-10',category:'other',amount:'-20.00'};
 const result=run({orders:[known,returned,missing],snapshots:[snapshot('1'),snapshot('2',{refunds:'-100.00'}),snapshot('3',{orderSales:null})],entries:[...fees('1'),...fees('2'),...fees('3'),shopFee]});
 assert.equal(result.summary.profit,null);assert.equal(result.summary.availableOrderCount,1);assert.equal(result.summary.unavailableOrderCount,2);
 assert.equal(result.summary.available.sales,1000);assert.equal(result.summary.available.netExpenses,720);assert.equal(result.summary.available.profit,280);assert.equal(result.summary.available.profitCny,28);assert.equal(result.summary.available.knownCost,200);
 assert.deepEqual(result.days.get('2026-10-10').available,result.summary.available);
 // A missing-price order's known fees are not subtracted from another order's
 // estimated revenue, and neither are the unresolved returned order's fees.
 const absent=run({orders:[missing],snapshots:[snapshot('3',{orderSales:null})],entries:fees('3')});assert.equal(absent.summary.available.profit,null);assert.equal(absent.summary.available.sales,null);
});
