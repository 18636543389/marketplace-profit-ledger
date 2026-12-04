import test from 'node:test';
import assert from 'node:assert/strict';
import {buildReport} from '../src/accounting.mjs';
import {orderFinanceView} from '../src/order-finance-report.mjs';
const order={postingNumber:'123',orderDate:'2026-10-10',orderAt:'2026-10-10T12:00:00+03:00',status:'DELIVERED',products:[{sku:'a',quantity:2}],deliverySchema:'YANDEX'};
const snapshot=(patch={})=>({schemaVersion:1,platform:'yandex',source:'yandex-united-orders-v1',scope:'activity-filtered-order-snapshot',postingNumber:'123',orderDate:'2026-10-10',currency:'RUB',sourceFrom:'2026-10-01',sourceTo:'2026-11-25',observedAt:'2026-11-25T00:00:00Z',cashRevenue:'100.00',refunds:'-10.00',creditedPoints:'300.00',pendingPoints:'20.00',netServiceFees:'30.00',unknownDateCount:1,unknownPointsCount:0,items:[{sku:'a',quantity:2}],serviceComponents:[],...patch});
const opts={platform:'yandex',dateBasis:'order',from:'2026-10-01',to:'2026-11-25',orders:[order]};
test('order trend estimates gross revenue before payment while the actual ledger remains unchanged',()=>{
 const entries=[{id:'commission',postingNumber:'123',date:'2026-10-11',category:'commission',amount:'-50.00',serviceGrossAmount:'300.00'},{id:'logistics',postingNumber:'123',date:'2026-10-11',category:'logistics',amount:'-50.00',serviceGrossAmount:'100.00'}];
 const r=buildReport({...opts,entries,orderFinanceSnapshots:[snapshot({refunds:'0.00',orderSales:'1000.00',orderSalesSource:'yandex.united-orders.sumBillingPriceOfItems'})],costs:[{sku:'a',unitCost:10,currency:'CNY',effectiveFrom:'2026-10-01'}]});
 assert.equal(r.summary.sales,0);assert.equal(r.summary.provisionalProfit,-100);assert.equal(r.trend[0].profit,-100);
 assert.equal(r.operatingForecast.available.sales,1000);assert.equal(r.trend[0].operatingEstimate.available.profit,400);assert.equal(r.trend[0].operatingEstimate.available.profitCny,40);
 assert.equal(r.orders[0].entries.length,2);assert.equal(r.orderFinanceSummary.creditedPoints,300);
 const accrual=buildReport({...opts,entries,dateBasis:'accrual'});assert.equal(accrual.operatingForecast,null);
});
test('Yandex snapshots do not become actual entries, accrued orders, or duplicate points profit',()=>{
 const r=buildReport({...opts,orderFinanceSnapshots:[{postingNumber:'123',sourceSnapshots:[snapshot()]}]});
 assert.equal(r.summary.sales,null);assert.equal(r.summary.notAccruedCount,1);assert.equal(r.summary.accruedOrderCount,0);assert.equal(r.orders[0].entries.length,0);
 assert.equal(r.orderFinanceSummary.cashRevenue,100);assert.equal(r.orderFinanceSummary.creditedPoints,300);assert.equal(r.orderFinanceSummary.cashNetAfterFees,60);assert.equal(r.orderFinanceSummary.profitEstimate,null);assert.equal(r.orderFinanceSummary.cashNetAfterFeesCny,6);
});
test('Snapshot uses one covering source before a newer short source, never adding both',()=>{
 const r=buildReport({...opts,orderFinanceSnapshots:[{postingNumber:'123',sourceSnapshots:[snapshot(),snapshot({sourceFrom:'2026-11-19',observedAt:'2026-11-25T01:00:00Z',cashRevenue:'999.00'})]}]});
 assert.equal(r.orderFinanceSummary.cashRevenue,100);assert.equal(r.orderFinanceSummary.coverageRangeComplete,true);
});
test('Wider filters show available snapshots with coverage and missing-order warnings',()=>{
 const r=buildReport({...opts,from:'2025-11-26',orders:[order,{...order,postingNumber:'124'}],orderFinanceSnapshots:[{postingNumber:'123',sourceSnapshots:[snapshot()]}]});
 assert.equal(r.orderFinanceSummary.orderCount,1);assert.equal(r.orderFinanceSummary.missingOrderCount,1);assert.equal(r.orderFinanceSummary.coverageRangeComplete,false);assert.equal(r.summary.orderCount,2);
});
test('Accrual basis, other platforms, and nonoverlapping snapshots do not leak order totals',()=>{
 for(const overrides of [{dateBasis:'accrual'},{platform:'ozon'},{from:'2026-09-01',to:'2026-09-30'}]){const r=buildReport({...opts,orderFinanceSnapshots:[snapshot()],...overrides});assert.equal(r.orderFinanceSummary,null);}
});
test('SKU costs use effective order date, platform quantity, and user FX while missing costs remain disclosed',()=>{
 const base={snapshots:[snapshot()],orders:[order],costs:[{sku:'a',unitCost:5,currency:'CNY',effectiveFrom:'2026-10-01'},{sku:'a',unitCost:8,currency:'CNY',effectiveFrom:'2026-11-01'}],rubPerCny:8,from:'2026-10-01',to:'2026-11-25'};
 const r=orderFinanceView(base);assert.equal(r.summary.knownCost,80);assert.equal(r.summary.knownCostCny,10);assert.equal(r.summary.cashNetAfterFees,-20);
 const missing=orderFinanceView({...base,costs:[]});assert.equal(missing.summary.knownCost,0);assert.equal(missing.summary.missingCostSkuCount,1);
 const noQty=orderFinanceView({...base,snapshots:[snapshot({items:[{sku:'a',quantity:null}]})]});assert.equal(noQty.summary.incompleteQuantityCount,1);assert.equal(noQty.summary.knownCost,0);assert.equal(noQty.summary.cashNetAfterFees,null);
 const noItems=orderFinanceView({...base,snapshots:[snapshot({items:[]})]});assert.equal(noItems.summary.incompleteQuantityCount,1);assert.equal(noItems.summary.cashNetAfterFees,null);
});
test('A missing service total never fabricates a complete cash remainder',()=>{
 const r=orderFinanceView({snapshots:[snapshot({netServiceFees:null})],orders:[order],from:'2026-10-01',to:'2026-11-25'});assert.equal(r.summary.cashNetAfterFees,null);assert.equal(r.summary.missingFeeCount,1);
});
test('Search and status select the exact snapshot order set already selected by report',()=>{
 const r=buildReport({...opts,search:'unmatched',orderFinanceSnapshots:[snapshot()]});assert.equal(r.orderFinanceSummary,null);assert.equal(r.summary.orderCount,0);
});
