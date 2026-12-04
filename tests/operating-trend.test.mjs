import test from 'node:test';
import assert from 'node:assert/strict';
import {mergeOperatingTrends} from '../src/operating-trend.mjs';
import {applyPortfolioYuan,yuanReportInput} from '../src/report-currency.mjs';
import {buildReport} from '../src/accounting.mjs';
import {createHub} from '../src/hub.mjs';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve,sep} from 'node:path';
const basis='order-operating-estimate';
const date='2026-11-20';
function amounts(sales,expenses,rate=10){return {sales,netExpenses:expenses,profit:sales-expenses,advertising:expenses/2,knownCost:0,salesCny:sales/rate,netExpensesCny:expenses/rate,profitCny:(sales-expenses)/rate,advertisingCny:expenses/2/rate,knownCostCny:0};}
function yandex({view=amounts(1000,600),available=view,count=1,...rest}={}){return {shop:{id:'y',name:'Yandex',platform:'yandex'},report:{platform:'yandex',operatingForecast:{basis,missingCostSkuCount:1},trend:[{date,orderCount:count,notAccruedCount:count,...amounts(0,50),operatingEstimate:{basis,partial:true,orderCount:count,estimatedOrderCount:1,availableOrderCount:1,unavailableOrderCount:count-1,...view,available,...rest}}]}};}
function ozon(){return {shop:{id:'o',name:'Ozon',platform:'ozon'},report:{platform:'ozon',summary:{missingCostSkuCount:1},forecast:{estimatedOrderCount:1},trend:[{date,orderCount:2,notAccruedCount:1,...amounts(2000,1500,20),estimate:{...amounts(3000,2100,20),estimatedOrderCount:1,missingCostSkuCount:1,missingOrderCount:0,partial:true}}]}};}

test('mixed platform estimates use each shops CNY and leave cash and legacy forecasts untouched',()=>{
 const reports=[yandex(),ozon()],before=structuredClone(reports);
 const merged=mergeOperatingTrends(reports),day=merged.days.get(date);
 assert.equal(day.sales,4000);assert.equal(day.netExpenses,2700);assert.equal(day.profit,1300);
 assert.equal(day.profitCny,85);assert.equal(day.salesCny,250);assert.equal(day.netExpensesCny,165);
 assert.equal(day.available.profit,1300);assert.equal(day.availableOrderCount,3);assert.equal(day.orderCount,3);
 assert.equal(merged.summary.missingCostSkuCount,2);assert.deepEqual(reports,before);
 assert.equal(reports[0].report.trend[0].profit,-50);assert.equal(reports[1].report.trend[0].estimate.profit,900);
});

test('mixed order reference includes both sides of each matched order and reports shared expenses separately',()=>{
 const ym=yandex(),oz=ozon(),ys={...amounts(1000,600),availableOrderCount:1,unavailableOrderCount:1,unknownStoreFeeCount:0,storeNetExpense:75,afterStoreProfit:325,storeNetExpenseCny:7.5,afterStoreProfitCny:32.5};
 ym.report.operatingForecast.orderOnly=ys;ym.report.trend[0].operatingEstimate.orderOnly=ys;
 oz.report.cnySummary={rate:20};oz.report.trend[0].orderAmounts={storeNetExpense:20};
 oz.report.orders=[
  {date,sales:200,profit:120,knownCost:30},
  {date,profit:-15,sales:0,knownCost:0,estimate:{available:false}},
  {date,estimate:{available:true,sales:300,netExpenses:195,profit:105,advertising:5,knownCost:40}},
 ];
 const mixed=mergeOperatingTrends([ym,oz]);
 const expected=[1500,875,625,95,530,51.25,42.75,3,2];
 for(const result of [mixed.summary.orderOnly,mixed.days.get(date).orderOnly]){
  assert.deepEqual([result.sales,result.netExpenses,result.profit,result.storeNetExpense,result.afterStoreProfit,result.profitCny,result.afterStoreProfitCny,result.availableOrderCount,result.unavailableOrderCount],expected);
  assert.equal(result.nonProductExpenses,805);
  assert.equal(result.nonProductExpensesCny,70.25);
  assert.equal(result.sales-result.nonProductExpenses-result.knownCost,result.profit);
 }
 ys.unknownStoreFeeCount=1;
 assert.equal(mergeOperatingTrends([ym,oz]).summary.orderOnly.afterStoreProfit,null);
});

test('missing amounts propagate while matched available cohorts remain usable',()=>{
 const reports=[yandex({count:3,view:{...amounts(1000,600),sales:null,salesCny:null,profit:null,profitCny:null},available:amounts(500,350),missingPriceCount:1,missingOrderCount:2,refundReviewCount:1}),ozon()];
 const result=mergeOperatingTrends(reports),day=result.days.get(date);
 assert.equal(day.sales,null);assert.equal(day.profit,null);assert.equal(day.profitCny,null);
 assert.equal(day.available.sales,3500);assert.equal(day.available.netExpenses,2450);assert.equal(day.available.profit,1050);assert.equal(day.available.profitCny,60);
 assert.equal(day.unavailableOrderCount,2);assert.equal(day.missingPriceCount,1);assert.equal(day.refundReviewCount,1);assert.equal(day.orderCount,5);
 assert.equal(result.summary.profit,null);assert.equal(result.summary.available.profit,1050);
});

test('mixed local Yandex and cross-border portfolios keep native order, cancellation and store amounts when FX changes from 8 to 20',()=>{
 const local=yandex(),localScope={...amounts(1000,600),availableOrderCount:1,unavailableOrderCount:0,excludedCancelledCount:0,
  storeNetExpense:0,storeNetExpenseCny:0,cancelledOrderNet:0,cancelledOrderNetCny:0,afterStoreProfit:400,afterStoreProfitCny:40};
 local.report.operatingForecast.orderOnly=localScope;
 local.report.trend[0].operatingEstimate.orderOnly=localScope;
 const fee=(id,postingNumber,category,amount)=>({id,postingNumber,category,amount,date,currency:'RUB',ledgerRubPerCny:8});
 const input={platform:'ozon',dateBasis:'order',from:date,to:date,settings:{rubPerCny:20,ozonSellerMarket:'cn'},
  entries:[{...fee('sale','active','sale',100),sku:'battery',quantity:1,originalAmount:'12.50',originalCurrency:'CNY',rubPerCny:8},
   fee('commission','active','commission',-16),fee('public','','other',-8),fee('cancel-fee','cancel','logistics',-4)],
  orders:[{postingNumber:'active',status:'delivered',orderDate:date,products:[{sku:'battery',quantity:1}]},
   {postingNumber:'cancel',status:'cancelled',orderDate:date,products:[]}],
  costs:[{sku:'battery',effectiveFrom:date,unitCost:3,currency:'CNY'}]};
 const report=buildReport(input),yuan=buildReport(yuanReportInput(input));
 applyPortfolioYuan(report,yuan);
 const merged=mergeOperatingTrends([local,{shop:{platform:'ozon'},report}]);
 for(const result of [merged.days.get(date).orderOnly,merged.summary.orderOnly]){
  assert.equal(result.salesCny,112.5);assert.equal(result.profitCny,47.5);
  assert.equal(result.storeNetExpenseCny,1);assert.equal(result.cancelledOrderNetCny,-.5);
  assert.equal(result.afterStoreProfitCny,46);assert.equal(result.availableOrderCount,2);
 }
});

test('mixed order scope excludes cancelled Ozon postings and carries their genuine signed economics in each shop currency',()=>{
 const ym=yandex(),oz=ozon(),ys={...amounts(1000,600),availableOrderCount:1,unavailableOrderCount:0,excludedCancelledCount:1,cancelledOrderNet:7,cancelledOrderNetCny:0.7,unknownStoreFeeCount:0,storeNetExpense:5,afterStoreProfit:402,storeNetExpenseCny:.5,afterStoreProfitCny:40.2};
 ym.report.operatingForecast.orderOnly=ys;ym.report.trend[0].operatingEstimate.orderOnly=ys;
 oz.report.cnySummary={rate:20};oz.report.trend[0].orderAmounts={storeNetExpense:5,cancelledOrderNet:-30,excludedCancelledCount:1};
 oz.report.orders=[{date,orderStatus:'cancelled',sales:100,profit:-30,knownCost:20}];
 const mix=mergeOperatingTrends([ym,oz]);
 for(const data of [mix.summary.orderOnly,mix.days.get(date).orderOnly]){
  assert.deepEqual([data.profit,data.availableOrderCount,data.unavailableOrderCount,data.excludedCancelledCount,data.cancelledOrderNet,data.cancelledOrderNetCny,data.afterStoreProfit],[400,1,0,2,-23,-.8,367]);
 }
});

test('missing Yandex estimate never falls back to cash even when another shop has data',()=>{
 const empty=yandex();delete empty.report.trend[0].operatingEstimate;
 const result=mergeOperatingTrends([empty,ozon()]);
 assert.equal(result.summary.profit,null);assert.equal(result.summary.sales,null);
 assert.equal(result.summary.available.profit,900);assert.equal(result.summary.unavailableOrderCount,1);
 assert.equal(result.summary.available.sales,3000);
});

test('incomplete legacy forecasts retain only their known subtotal and empty days do not create estimates',()=>{
 const other=ozon();other.report.trend[0].estimate.missingOrderCount=1;
 const merged=mergeOperatingTrends([yandex(),other]);
 assert.equal(merged.summary.sales,null);assert.equal(merged.summary.profit,null);assert.equal(merged.summary.available.sales,4000);
 assert.equal(merged.summary.availableOrderCount,2);assert.equal(merged.summary.unavailableOrderCount,1);
 assert.equal(mergeOperatingTrends([ozon()]),null);
 assert.equal(mergeOperatingTrends([yandex(),ozon()],{dateBasis:'accrual'}),null);
 const empty=yandex();empty.report.trend=[];
 assert.equal(mergeOperatingTrends([empty]).days.size,0);assert.equal(mergeOperatingTrends([empty]).summary.profit,null);
});

test('counts of missing costs are taken once per shop and missing days cannot be added as zero',()=>{
 const item=yandex();item.report.trend.push({...structuredClone(item.report.trend[0]),date:'2026-11-21'});
 item.report.trend[1].operatingEstimate.profit=null;item.report.trend[1].operatingEstimate.profitCny=null;
 const result=mergeOperatingTrends([item]);
 assert.equal(result.summary.missingCostSkuCount,1);assert.equal(result.summary.orderCount,2);
 assert.equal(result.summary.profit,null);assert.equal(result.summary.available.profit,800);
 assert.equal(result.days.get('2026-11-21').profit,null);
});

test('legacy platform available cohort takes precedence over a subtotal containing unpriced order expenses',()=>{
 const other=ozon();
 Object.assign(other.report.trend[0].estimate,{missingOrderCount:1,availableOrderCount:1,unavailableOrderCount:1,available:amounts(3000,1800,20)});
 const result=mergeOperatingTrends([yandex(),other]);
 assert.equal(result.summary.profit,null);assert.equal(result.summary.available.profit,1600);assert.equal(result.summary.available.netExpenses,2400);assert.equal(result.summary.available.profitCny,100);
 assert.equal(result.summary.availableOrderCount,2);assert.equal(result.summary.unavailableOrderCount,1);
});

test('authenticated portfolio endpoint exposes operating estimates separately from actual cash totals',async t=>{
 const parent=resolve(tmpdir()),dir=await mkdtemp(join(parent,'operating-portfolio-test-'));
 const hub=await createHub({dataDir:dir,protect:async()=>null,unprotect:async()=>''});
 await new Promise(done=>hub.server.listen(0,'127.0.0.1',done));
 t.after(async()=>{await hub.close();assert.ok(dir.startsWith(parent+sep+'operating-portfolio-test-'));await rm(dir,{recursive:true,force:true});});
 let cookie='';
 async function call(path,body){const response=await fetch(`http://127.0.0.1:${hub.server.address().port}${path}`,{method:body?'POST':'GET',headers:{'X-Ozon-Local':'1',Cookie:cookie,...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});if(response.headers.get('set-cookie'))cookie=response.headers.get('set-cookie').split(';')[0];assert.ok(response.ok,await (!response.ok?response.text():''));return response.json();}
 await call('/api/auth/register',{username:'portfolio-fixture',password:'Synthetic-fixture-portfolio-password'});
 const ym=await call('/api/shops',{platform:'yandex',name:'Yandex fixture'});
 for(const [id,source] of [['default',ozon()],[ym.shop.id,yandex()]]){
  const app=await hub.getApp(hub.registry.prepare('SELECT * FROM shops WHERE id=?').get(id)),report=source.report,actual=report.trend[0];
  if(id==='default')report.orders=[{refundAmount:40,refundReversal:15,refundNet:25},{refundAmount:0,refundReversal:5,refundNet:-5}];
  else report.orderRefunds={refundAmount:60,refundAmountCny:6,refundReversal:10,refundReversalCny:1,refundNet:50,refundNetCny:5,bookedRefundAmount:25,bookedRefundAmountCny:2.5,snapshotAdditionalRefundAmount:35,snapshotAdditionalRefundAmountCny:3.5,refundOrderCount:2,missingEvidenceOrderCount:3};
  app.reportLive=()=>({...report,summary:{sales:actual.sales,provisionalProfit:actual.profit,knownCost:actual.knownCost,missingCostSkuCount:1,orderCount:actual.orderCount,notAccruedCount:actual.notAccruedCount},cnySummary:{rate:id==='default'?20:10,sales:actual.salesCny,profit:actual.profitCny,knownCost:actual.knownCostCny,netExpenses:actual.netExpensesCny},expenseSummary:{netExpenses:actual.netExpenses},coverage:{complete:true},warnings:[]});
 }
 const result=await call(`/api/portfolio?from=${date}&to=${date}&dateBasis=order`);
 assert.equal(result.totals.sales,2000);assert.equal(result.totals.provisionalProfit,450);assert.equal(result.trend[0].profit,450);
 assert.equal(result.operatingForecast.basis,basis);assert.equal(result.operatingForecast.profit,1300);
 assert.equal(result.trend[0].operatingEstimate.sales,4000);assert.equal(result.trend[0].operatingEstimate.profitCny,85);
 assert.deepEqual(result.orderRefunds,{yandexShopCount:1,refundOrderCount:3,missingEvidenceOrderCount:3,overlapReviewOrderCount:0,refundAmount:100,refundAmountCny:8,refundReversal:30,refundReversalCny:2,refundNet:70,refundNetCny:6,bookedRefundAmount:65,bookedRefundAmountCny:4.5,snapshotAdditionalRefundAmount:35,snapshotAdditionalRefundAmountCny:3.5});
 const selected=await call(`/api/portfolio?from=${date}&to=${date}&dateBasis=order&shopId=${ym.shop.id}`);
 assert.equal(selected.orderRefunds.refundAmount,60);assert.equal(selected.shops[0].orderRefunds.refundAmount,60);
 const cash=await call(`/api/portfolio?from=${date}&to=${date}&dateBasis=accrual`);
 assert.equal(cash.orderRefunds,null);
 assert.equal(cash.operatingForecast,null);assert.equal(cash.trend[0].operatingEstimate,undefined);assert.equal(cash.totals.provisionalProfit,450);
});
