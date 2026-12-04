import test from 'node:test';
import assert from 'node:assert/strict';
import {buildOrderReconciliation,reconciliationPage} from '../src/order-reconciliation.mjs';

const report={from:'2026-11-01',to:'2026-11-26',dateBasis:'order',platform:'ozon',cnySummary:{rate:10},summary:{storeExpenses:70,storeIncome:5,storeOperatingNet:-65,unallocatedCount:2},orders:[
 {postingNumber:'actual-1',orderDate:'2026-11-25',sales:300,refunds:-20,commission:-30,logistics:-10,other:-10,operatingAccrual:230,knownCost:30,profit:200,items:[],expenseDetails:{groups:[{expenseCategory:'advertising',netExpense:4}]}},
 {postingNumber:'pending-1',orderDate:'2026-11-25',items:[],estimate:{available:true,sales:200,netExpenses:100,knownCost:60,netBeforeCost:160,profit:100,commission:20,logistics:15,other:5,advertising:0,missingCostSkus:[],method:'sku-history',historicalSampleCount:4}},
 {postingNumber:'missing-1',orderDate:'2026-11-25',items:[],sales:null,profit:null,estimate:{available:false,missingPrice:true,sales:null,netExpenses:null,profit:null}},
]};
test('one-to-one rows reconcile receipt and expense without distributing or repeating shared advertisements',()=>{
 const before=JSON.stringify(report),data=buildOrderReconciliation(report),[actual,pending,missing]=data.rows;
 assert.equal(JSON.stringify(report),before);
 assert.equal(actual.platformFees,50);assert.equal(actual.other,6);assert.equal(actual.advertising,4);assert.equal(actual.refunds,20);assert.equal(actual.totalExpense,100);assert.equal(actual.receivable,230);
 assert.equal(pending.platformFees,40);assert.equal(pending.receivable,160);assert.equal(pending.profit,100);assert.equal(pending.basis,'estimate');
 assert.equal(missing.available,false);assert.equal(missing.totalExpense,null);assert.equal(missing.revenueCny,null);
 assert.equal(data.totals.revenue,500);assert.equal(data.totals.totalExpense,200);assert.equal(data.totals.profit,300);assert.equal(data.totals.receivable,390);assert.equal(data.totals.goodsCost,90);
 assert.equal(data.totals.availableCount,2);assert.equal(data.totals.unavailableCount,1);assert.equal(data.storeFees.net,-65);assert.equal(data.totals.profitCny,30);
 for(const row of [actual,pending]){assert.equal(row.revenue-row.refunds-row.platformFees,row.receivable);assert.equal(row.receivable-row.goodsCost,row.profit);assert.equal(row.revenue-row.totalExpense,row.profit);}
});
test('status and page select rows without replacing a matched total with one visible page',()=>{
 const data=buildOrderReconciliation(report),page=reconciliationPage(data,{page:2,pageSize:1});
 assert.equal(page.rows[0].postingNumber,'pending-1');assert.equal(page.total,3);assert.equal(page.totals.revenue,500);assert.equal(page.totalPages,3);
 const unavailable=buildOrderReconciliation(report,{basis:'unavailable'});assert.equal(unavailable.rows.length,1);assert.equal(unavailable.totals.profit,null);
 const estimates=buildOrderReconciliation(report,{basis:'estimate'});assert.equal(estimates.totals.revenue,200);assert.equal(estimates.storeFees.expenses,70);
 assert.throws(()=>buildOrderReconciliation(report,{basis:'bad'}));assert.throws(()=>reconciliationPage(data,{page:0}));assert.throws(()=>reconciliationPage(data,{pageSize:1000}));
});
test('partial inputs and missing costs stay explicit; accrual mode never substitutes an order forecast',()=>{
 const data=buildOrderReconciliation({...report,dateBasis:'accrual',orders:[report.orders[1],{...report.orders[0],missingCostSkus:['missing-sku'],profitEstimated:true}]});
 assert.equal(data.rows[0].basis,'unavailable');assert.equal(data.rows[1].basis,'actual');assert.equal(data.rows[1].profitEstimated,true);
 assert.match(data.rows[1].notes.join(' '),/没有 SKU 成本/);assert.equal(data.totals.revenue,300);
});
test('confirmed pre-shipment cancellations preserve signed posted amounts and explain a zero forecast without historical samples',()=>{
 const rows=buildOrderReconciliation({...report,orders:[
   {...report.orders[1],cancelledBeforeShipment:true,estimate:{method:'cancelled-before-shipment',available:true,sales:0,netExpenses:0,knownCost:0,netBeforeCost:0,profit:0,commission:0,logistics:0,other:0,advertising:0}},
   {...report.orders[0],cancelledBeforeShipment:true,sales:0,refunds:0,commission:0,logistics:-15,other:2,operatingAccrual:-13,knownCost:0,profit:-13,expenseDetails:{groups:[]}}
 ]}).rows;
 assert.equal(rows[0].basis,'estimate');assert.equal(rows[0].profit,0);assert.equal(rows[0].cancelledBeforeShipment,true);
 assert.match(rows[0].notes.join(' '),/发货前取消/);assert.doesNotMatch(rows[0].notes.join(' '),/历史样本/);
 assert.equal(rows[1].basis,'actual');assert.equal(rows[1].profit,-13);assert.equal(rows[1].goodsCost,0);assert.equal(rows[1].other,-2);
});
test('a credit-only accrual day reconciles with negative net goods cost and no cash movement',()=>{
 const credit={sku:'B',date:'2026-11-20',quantity:2,amountRub:30,unitCostRub:15};
 const data=buildOrderReconciliation({...report,dateBasis:'accrual',orders:[{postingNumber:'r1',date:credit.date,inventoryAdjustmentOnly:true,knownCost:-30,profit:30,restockCredits:[credit]}]});
 const [row]=data.rows;assert.equal(row.method,'inventory-restock');
 assert.equal(row.basis,'actual');assert.equal(row.revenue,0);assert.equal(row.receivable,0);assert.equal(row.goodsCost,-30);
 assert.equal(data.totals.profitCny,3);assert.match(row.notes.join(' '),/原单位成本 15 RUB/);
});
