import test from 'node:test';
import assert from 'node:assert/strict';
import {buildReport} from '../src/accounting.mjs';
import {normalizeRawResponses} from '../src/ozon.mjs';
import {explainExpense} from '../src/expense-explanations.mjs';
import {yuanReportInput} from '../src/report-currency.mjs';
const date='2026-11-26',sku='x';
const meta=(id,quantity,price,status='delivered')=>({postingNumber:id,orderDate:date,status,products:[{sku,quantity,...(price===null?{}:{orderSales:price})}]});
const leg=(id,category,amount,quantity,pricing)=>({id,postingNumber:'settled',date,sku,quantity,currency:'RUB',category,amount,ozonPricing:pricing});
test('Ozon order cohort uses pending seller price, subtracts signed refunds, and never adds subsidy to profit',()=>{
  const orders=[meta('settled',4,'1677.72'),meta('pending',1,'100','awaiting_packaging'),meta('cancelled',1,'99','cancelled'),meta('unknown',1,null,'awaiting_packaging')];
  const entries=[leg('sale','sale',1677.72,4,{sellerAmount:1677.72,buyerAmount:354.28,discountPoints:1319.88,coInvestment:3.56,subsidyAmount:1323.44}),
    leg('refund','refund',-419.43,1,{sellerAmount:-419.43,buyerAmount:-88.57,discountPoints:-329.97,coInvestment:-0.89,subsidyAmount:-330.86})];
  const opt={orders,entries,dateBasis:'order',from:date,to:date,settings:{rubPerCny:10}};
  const r=buildReport(opt),a=r.orderSales,p=r.orders.find(x=>x.postingNumber==='settled').ozonPricing;
  assert.equal(p.sellerAmount,1258.29);assert.equal(p.buyerAmount,265.71);assert.equal(p.subsidyAmount,992.58);
  assert.equal(a.sellerAmount,1358.29);assert.equal(a.effectiveOrderCount,3);assert.equal(a.excludedOrderCount,1);assert.equal(a.missingSellerCount,1);assert.equal(a.missingSubsidyCount,2);
  assert.equal(r.summary.sales,1677.72);assert.equal(r.summary.netAccrual,1258.29);assert.equal(r.summary.provisionalProfit,1258.29);
  const {salesReconciliation:reconciliation}=r.profitBridge,day=r.trend[0].orderAmounts;
  assert.deepEqual([day.effectiveSales,day.income,day.sales,day.profit],[1358.29,undefined,1777.72,1358.29]);
  assert.deepEqual([reconciliation.missingEffectiveSalesCount,reconciliation.missingIncomeOrderCount,reconciliation.difference],[1,1,419.43]);
  assert.deepEqual(Object.fromEntries(reconciliation.rows.map(row=>[row.key,row.amount])),{refund:419.43});
  assert.equal(r.orders.reduce((sum,o)=>sum+Math.round((o.operatingAmounts.profit??0)*100),0),Math.round(r.profitBridge.total.profit*100));
  assert.equal(r.orders.find(o=>o.postingNumber==='pending').operatingAmounts.profit,100);
  assert.equal(r.orders.find(o=>o.postingNumber==='unknown').operatingAmounts.effectiveSales,null);
  assert.equal(r.orders.find(o=>o.postingNumber==='cancelled').operatingAmounts.excluded,true);
  assert.equal(buildReport({...opt,dateBasis:'accrual'}).orderSales,null);
});
test('full return balances to zero, unpublished subsidy remains unknown, and multi-SKU prices are added once',()=>{
  const order={...meta('settled',1,100),products:[{sku,quantity:1,orderSales:100},{sku:'B',quantity:2,orderSales:400}]};
  const report=buildReport({orders:[order],from:date,to:date,dateBasis:'order',entries:[leg('s','sale',100,1),leg('r','refund',-100,1)]});
  assert.equal(report.orderSales.sellerAmount,400);assert.equal(report.orderSales.knownSubsidy,null);
  const refund=buildReport({orders:[meta('settled',1,100)],from:date,to:date,dateBasis:'order',entries:[leg('s','sale',100,1),leg('r','refund',-100,1)]});
  assert.equal(refund.orderSales.effectiveOrderCount,1);assert.equal(refund.orderSales.sellerAmount,0);
});

test('rebooking a same-day reversed sale on one shipment counts the surviving sale and its cost once',()=>{
  const day1='2026-09-14', day2='2026-09-15', day3='2026-09-16';
  const order={...meta('settled',1,'632'),orderDate:day1};
  const costs=[{sku,unitCost:260,currency:'RUB'}];
  const entries=[
    {...leg('old','sale',632,1),date:day1,quantitySource:'finance'},
    {...leg('undo','refund',-632,1),date:day1,quantitySource:'finance'},
    {...leg('new','sale',632,1),date:day2,quantitySource:'finance'}
  ];
  const opt={platform:'ozon',orders:[order],costs,entries,from:day1,to:day2,dateBasis:'order'};
  const report=buildReport(opt),row=report.orders[0];
  assert.equal(row.knownCost,260);
  assert.equal(row.items[0].quantity,1);
  assert.deepEqual([report.orderSales.effectiveOrderCount,report.orderSales.sellerAmount],[1,632]);
  assert.equal(row.operatingAmounts.profit,372);
  assert.equal(report.profitBridge.total.profit,372);
  assert.equal(report.orders[0].entries.length,3);
  assert.equal(buildReport({...opt,dateBasis:'accrual',to:day1}).summary.knownCost,0);
  assert.equal(buildReport({...opt,dateBasis:'accrual',from:day2}).summary.knownCost,260);
  const stock={id:'official',source:'ozon.returns.sellable',sku,date:day3,quantity:1};
  const restocked=buildReport({...opt,to:day3,orders:[{...order,restockEvents:[stock]}]});
  assert.equal(restocked.orders[0].knownCost,0);
  const physicalReturn=buildReport({...opt,orders:[{...order,restockEvents:[{...stock,date:day1}]}]});
  assert.equal(physicalReturn.orders[0].knownCost,260);
  assert.equal(physicalReturn.orderSales.sellerAmount,632);
  assert.equal(physicalReturn.orders[0].entries.find(e=>e.id==='old').ozonSaleCorrection,'restocked');
  const genuineTwo=buildReport({...opt,orders:[{...order,products:[{sku,quantity:2,orderSales:1264}]}]});
  assert.deepEqual([genuineTwo.orders[0].knownCost,genuineTwo.orderSales.sellerAmount],[520,632]);
  const partialRefund=buildReport({...opt,entries:[entries[0],{...entries[1],amount:-316},entries[2]]});
  assert.ok(partialRefund.orders[0].entries.every(e=>!e.ozonSaleCorrection));
  const native=buildReport(yuanReportInput({...opt,costs:[{sku,unitCost:26,currency:'CNY'}],
    entries:entries.map(e=>({...e,ledgerRubPerCny:e.id==='new'?12:10})),settings:{ozonOfficialMarket:'cn',rubPerCny:15}}));
  assert.deepEqual([native.orderSales.sellerAmount,native.orders[0].knownCost,native.orders[0].items[0].quantity],[52.67,26,1]);
});

test('Ozon December accrual includes the credited bonus once in order income, costs, and the daily total',()=>{
  const rub=amount=>({amount:String(amount),currency:'RUB'});
  const orderDate='2026-11-19',accrualDate='2026-12-01',postingNumber='001-001-1';
  const row={accrual_id:'sample',date:accrualDate,accrued_category:'POSTING',unit_number:postingNumber,total_amount:rub(181.41),
    posting:{delivery_schema:'FBS',products:[{sku,quantity:1,commission:{
      sale_commission:null,commission:rub(-3.69),sale_amount:rub(203.92),sale_price:rub(201.90),bonus:rub(216.35),coinvestment:rub(2.02)
    },delivery:{services:[{type_id:'1',accrued:rub(-235.17)}]}}]}};
  const {entries}=normalizeRawResponses([
    {endpoint:'/v1/finance/accrual/types',response:{accrual_types:[{id:'1',name:'Delivery'}]}},
    {endpoint:'/v1/finance/accrual/by-day',response:{accruals:[row],last_id:''}}
  ]);
  const orders=[{postingNumber,orderDate,status:'delivered',products:[{sku,quantity:1,orderSales:786}]}];
  const report=buildReport({platform:'ozon',from:orderDate,to:orderDate,dateBasis:'order',entries,orders,
    costs:[{sku,unitCost:60,currency:'RUB'}],settings:{rubPerCny:10}});
  const order=report.orders[0],pricing=order.ozonPricing;
  assert.deepEqual([pricing.sellerAmount,pricing.buyerAmount,pricing.discountPoints,pricing.coInvestment,pricing.subsidyAmount],
    [420.27,201.90,216.35,2.02,218.37]);
  assert.equal(order.netAccrual,181.41);
  assert.equal(order.profit,121.41);
  assert.equal(report.orderSales.sellerAmount,420.27);
  assert.equal(report.summary.provisionalProfit,121.41);
  assert.equal(report.profitBridge.total.profit,121.41);
  assert.equal(order.operatingAmounts.income,420.27);
  assert.equal(order.operatingAmounts.profit,121.41);
  assert.equal(report.profitBridge.salesReconciliation.difference,0);
  assert.equal(report.trend[0].orderAmounts.profitCny,12.14);
  for(const [category,field] of [['sale','sale_amount + bonus'],['commission','commission']]){
    const explanation=explainExpense(entries.find(entry=>entry.category===category),'ozon');
    assert.equal(explanation.knownMeaning,true);
    assert.equal(explanation.sourceField,field);
  }
});
