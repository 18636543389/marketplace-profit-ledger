import {test} from 'node:test';
import assert from 'node:assert/strict';
import {buildReport} from '../src/accounting.mjs';

const date='2026-10-01',returnDate='2026-10-08',sku='A',posting='A-1';
const products=[{sku,quantity:2,orderSales:300}];
const cancelled={postingNumber:posting,orderDate:date,deliverySchema:'FBS',orderDateSource:'fbs.created_at',status:'cancelled',ozonCancelledAfterShip:false,products};
const cost={sku,unitCost:12.34,currency:'RUB',effectiveFrom:date};
const row=(id,category,amount,extra={})=>({id,category,amount,date,sku,postingNumber:posting,...extra});
const report=(orders,entries,options={})=>buildReport({orders,entries,costs:[cost],platform:'ozon',dateBasis:'order',from:date,to:date,...options});

test('pre-shipment cancellation has known zero projected economics without creating an accrual',()=>{
  const r=report([cancelled],[],{costs:[]}),o=r.orders[0],d=r.trend[0];
  assert.equal(o.cancelledBeforeShipment,true);assert.equal(o.accrualFrom,null);assert.equal(o.netAccrual,null);
  assert.equal(o.estimate.method,'cancelled-before-shipment');assert.equal(o.estimate.profit,0);assert.equal(o.estimate.logistics,0);
  assert.equal(d.estimate.available.profit,0);assert.equal(d.estimate.availableOrderCount,0);
  assert.equal(r.forecast.combinedProfit,0);assert.equal(r.summary.cancelledBeforeShipmentCount,1);
  assert.equal(r.forecast.missingCostSkuCount,0);assert.equal(r.summary.orderCount,0);
  assert.equal(r.summary.notAccruedCount,0);assert.equal(r.profitBridge.excludedCancelledCount,1);
  assert.equal(report([cancelled],[],{dateBasis:'accrual'}).orders.length,0);
});

test('pre-shipment keeps the exact signed charges, sale and refund, and never deducts stock',()=>{
  const entries=[row('sale','sale',300,{quantity:2}),row('refund','refund',-300),row('fee','logistics',-15),row('reversal','logistics',3)];
  for (const dateBasis of ['accrual','order']){
    const r=report([cancelled],entries,{dateBasis});
    const o=r.orders[0];assert.equal(o.knownCost,0);assert.equal(o.profit,-12);assert.equal(o.sales,300);assert.equal(o.refunds,-300);
    assert.equal(o.entries.length,4);assert.ok(!o.estimate);assert.equal(r.summary.provisionalProfit,-12);
    assert.deepEqual(o.missingCostSkus,[]);
  }
  const feeOnly=report([cancelled],[row('fee','other',-6)]).orders[0];assert.equal(feeOnly.profit,-6);assert.ok(!feeOnly.estimate);
  const shipped=report([{...cancelled,ozonCancelledAfterShip:true}],entries);
  assert.equal(shipped.orders[0].knownCost,24.68);assert.equal(shipped.orders[0].profit,-36.68);
});

test('date cohort excludes cancellation at every shipment stage, retaining returns and actual cancelled economics separately',()=>{
  const orders=[cancelled,{...cancelled,postingNumber:'return',status:'returned',ozonCancelledAfterShip:undefined},
    {...cancelled,postingNumber:'late',status:'cancelled_in_delivery',ozonCancelledAfterShip:true}];
  const entries=[row('a','other',-3),row('b','logistics',-7,{postingNumber:'late'}),row('c','settlement',-6,{postingNumber:'late'}),
    row('d','refund',-50,{postingNumber:'return'}),row('e','other',-2,{postingNumber:''})];
  for (const platform of ['ozon','wb']) {
    const r=report(orders,entries,{platform}), b=r.profitBridge, d=r.trend[0].orderAmounts;
    assert.equal(r.orders.length,3);assert.equal(r.summary.orderCount,1);assert.equal(r.summary.accruedOrderCount,1);
    assert.equal(r.orders.filter(order=>order.cancelledOrder).length,2);
    for(const view of [b,d]) {
      assert.equal(view.excludedCancelledCount,2);assert.equal(view.cancelledOrderNet,-10);assert.equal(view.cancelledOrderNetCny,-1);
      assert.equal(view.afterStoreProfit,213.32);assert.equal(view.storeNetExpense,2);
      assert.equal(view.partialFeeOrderCount,1);
    }
    assert.deepEqual([b.total.sales,b.total.refundNet,b.total.knownCost],[300,50,24.68]);
    assert.equal(b.total.netExpenses,74.68);assert.equal(b.total.profit,225.32);assert.equal(d.profit,225.32);
    const cash=report(orders,entries,{platform,dateBasis:'accrual'});
    assert.equal(cash.summary.orderCount,3);assert.equal(cash.summary.provisionalProfit,-62);
  }
});

test('Yandex pre-shipment cancellation keeps net genuine payments while avoiding SKU or transport estimates',()=>{
  const yandex={postingNumber:posting,orderDate:date,deliverySchema:'YANDEX',status:'CANCELLED_IN_PROCESSING',products};
  const r=report([yandex],[row('p','sale',300),row('r','refund',-300),row('fee','other',-3)],{platform:'yandex',costs:[]});
  assert.equal(r.orders[0].cancelledBeforeShipment,true);assert.equal(r.summary.provisionalProfit,-3);
  assert.equal(r.operatingForecast.orderOnly.profit,0);assert.equal(r.operatingForecast.orderOnly.cancelledOrderNet,-3);
  assert.equal(r.operatingForecast.orderOnly.afterStoreProfit,-3);assert.equal(r.operatingForecast.missingCostSkuCount,0);
  const empty=report([yandex],[],{platform:'yandex',costs:[]});assert.equal(empty.orders[0].estimate.profit,0);
});

const restock=(id,quantity,date=returnDate)=>({id,source:'ozon.returns.sellable',sku,quantity,date});
const returned={postingNumber:posting,orderDate:date,status:'returned',deliverySchema:'FBO',products};
test('sellable official-stock returns credit original sold units only and keep dated sale and financial cash unchanged',()=>{
  const first=restock('one',1),second=restock('two',8,'2026-10-09');
  const orders=[{...returned,restockEvents:[first,first,second]}];
  const entries=[row('sale','sale',300,{quantity:2}),row('refund','refund',-300,{date:returnDate}),row('fee','logistics',-15,{date:returnDate})];
  const r=report(orders,entries);const order=r.orders[0];
  assert.equal(order.knownCost,0);assert.equal(order.profit,-15);assert.equal(order.netAccrual,-15);assert.equal(order.refundAmount,300);
  assert.deepEqual(order.restockCredits.map(c=>[c.sku,c.quantity,c.date,c.amountRub]),[[sku,1,returnDate,12.34],[sku,1,second.date,12.34]]);
  const before=report(orders,entries,{dateBasis:'accrual'});assert.equal(before.summary.knownCost,24.68);
  const after=report(orders,entries,{dateBasis:'accrual',from:second.date,to:second.date});
  assert.equal(after.summary.netAccrual,0);assert.equal(after.summary.knownCost,-12.34);assert.equal(after.summary.provisionalProfit,12.34);
  assert.equal(after.orders[0].inventoryAdjustmentOnly,true);assert.equal(after.orders[0].netAccrual,null);
  assert.equal(after.trend[0].profit,12.34);assert.equal(after.cnySummary.profit,1.23);
});
test('restock without original consumption, conflicting quantities or a trusted event cannot generate gains',()=>{
  const events=[restock('ambiguous',1),restock('ambiguous',2),{...restock('unknown',2),source:'warehouse-received'},restock('predates',1,'2026-09-28')];
  const entries=[row('sale','sale',300,{quantity:2})];
  assert.equal(report([{...returned,restockEvents:events}],entries).orders[0].knownCost,24.68);
  assert.ok(!report([{...returned,restockEvents:[restock('ok',1)]}],[],{dateBasis:'accrual',from:returnDate,to:returnDate}).orders.length);
});
test('verified manual official warehouse receipts reverse only the matched cost for each marketplace',()=>{
  const document={...restock('doc',1),source:'manual.official-sellable-document',documentId:'R1'};
  for(const platform of ['ozon','wb','yandex']){
    const shipped={...returned,restockEvents:[document]};
    const r=report([shipped],[row('s','sale',300,{quantity:2})],{platform});
    assert.equal(r.orders[0].knownCost,12.34);
    assert.equal(r.orders[0].restockCredits[0].amountRub,12.34);
    assert.equal(r.orders[0].restockEvents[0].documentId,'R1');
    const later=report([shipped],[row('s','sale',300,{quantity:2})],{platform,from:returnDate,to:returnDate,dateBasis:'accrual'});
    assert.equal(later.orders[0].knownCost,-12.34);
    assert.equal(later.orders[0].netAccrual,null);
  }
});
