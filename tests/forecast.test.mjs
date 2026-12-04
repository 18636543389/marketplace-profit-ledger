import test from 'node:test';
import assert from 'node:assert/strict';
import { buildReport } from '../src/accounting.mjs';
import { buildOrderReconciliation } from '../src/order-reconciliation.mjs';

const today = '2026-11-12';
const historyDate = '2026-11-09';
test('WB order reference amounts follow the current shop rate without requiring expense samples or settlement',()=>{
  const orders=[
    {postingNumber:'RUB',orderDate:today,products:[{sku:'a',quantity:1,orderSales:'144.00'}]},
    {postingNumber:'CNY',orderDate:today,products:[{sku:'b',quantity:1,wbMarketplacePrice:{original:{currencyCode:156,amount:'18.68'}}}]},
    {postingNumber:'partial',orderDate:today,products:[{sku:'c',quantity:1,orderSales:'0.00'},{sku:'d',quantity:1}]},
    {postingNumber:'zero',orderDate:today,products:[{sku:'e',quantity:1,orderSales:'0.00'}]},
    {postingNumber:'feed',orderDate:today,products:[{sku:'f',quantity:1,orderSales:'99.99',orderSalesSource:'wb.analytics.sellerPrice',wbMarketplacePrice:{original:{currencyCode:156,amount:'18.68'}}}]},
  ];
  const report=rubPerCny=>buildReport({orders,platform:'wb',dateBasis:'order',settings:{rubPerCny}});
  const data=report(10);
  const get=(key,table=data)=>table.orders.find(o=>o.postingNumber===key);
  assert.equal(get('RUB').wbOrderAmount,144);
  assert.equal(get('CNY').wbOrderAmount,186.8);
  assert.equal(get('CNY',report(5)).wbOrderAmount,93.4);
  assert.equal(get('CNY').estimate.available,false);
  assert.equal(get('CNY').netAccrual,null);
  assert.equal(get('CNY').sales,null);
  assert.equal(get('partial').wbOrderAmount,null);
  assert.equal(get('zero').wbOrderAmount,0);
  assert.equal(get('feed').wbOrderAmount,99.99);
});
const leaf = (id, postingNumber, category, amount, extra = {}) => ({ id, postingNumber, category, amount, currency: 'RUB', date: historyDate, ...extra });
const product = (sku = 'A', quantity = 2, orderSales = '200') => ({ sku, quantity, orderSales });
const pending = (postingNumber, products = [product()], extra = {}) => ({ postingNumber, products, status: 'processing', orderDate: today, ...extra });
function sampled(posting, { sku = 'A', qty = 1, sales = 100, commission = 10, logistics = 3, other = 2, date = historyDate } = {}) {
  return [
    leaf(posting + ' sale', posting, 'sale', sales, { sku, quantity: qty, date }),
    leaf(posting + ' commission', posting, 'commission', -commission, { date }),
    leaf(posting + ' logistics', posting, 'logistics', -logistics, { date }),
    leaf(posting + ' other', posting, 'other', -other, { date }),
    leaf(posting + ' advertising', posting, 'other', -200, { date, rawType: '54: ads' }),
  ];
}
const history = [...sampled('h1'), ...sampled('h2', { qty: 2, sales: 200, commission: 20, logistics: 6, other: 4 }), ...sampled('h3', { qty: 3, sales: 300, commission: 30, logistics: 9, other: 6 })];
const range = { from: today, to: today, dateBasis: 'order' };

test('the original order month retains the gross estimate, posted fees and refunds until settlement replaces the estimate',()=>{
  const order=pending('month-end',[product('A',1,'200')],{orderDate:'2026-11-30',deliverySchema:'FBS'});
  const movements=[
    leaf('commission','month-end','commission',-30,{date:'2026-12-01'}),
    leaf('logistics','month-end','logistics',-12,{date:'2026-12-01'}),
    leaf('refund','month-end','refund',-50,{date:'2026-12-02',sku:'A'}),
    leaf('reversal','month-end','refund',5,{date:'2026-12-03',sku:'A'}),
  ];
  for(const platform of ['ozon','wb']){
    const options={platform,from:'2026-11-01',to:'2026-11-30',dateBasis:'order',orders:[order],costs:[{sku:'A',unitCost:20,currency:'RUB'}],forecastDetailPostingNumber:'month-end'};
    const report=buildReport({...options,entries:movements});
    const row=buildOrderReconciliation(report).rows[0];
    assert.equal(row.method,'order-posted-fees');
    assert.deepEqual([row.revenue,row.refunds,row.platformFees,row.goodsCost,row.profit],[200,45,42,20,93]);
    assert.equal(report.profitBridge.total.profit,93);
    assert.equal(report.orders[0].estimate.audit.additional.sales,200);
    const withSettlement=[...movements,leaf('sale','month-end','sale',190,{date:'2026-12-04',quantity:1,sku:'A'})];
    const settled=buildReport({...options,entries:withSettlement});
    assert.equal(settled.orders[0].estimate,undefined);
    assert.equal(settled.profitBridge.total.profit,83);
    assert.equal(buildReport({...options,from:'2026-12-01',to:'2026-12-31',entries:withSettlement}).summary.orderCount,0);
    assert.equal(buildReport({...options,dateBasis:'accrual',entries:withSettlement}).orders.length,0);
  }
});

test('WB weekly rows join the fulfilment of their own posting for both samples and pending fees',()=>{
  const entries=history.filter(r=>!r.id.endsWith(' advertising')).map(r=>({...r,deliverySchema:'WB'}));
  entries.push(leaf('fee','future','logistics',-12,{date:today,deliverySchema:'WB'}));
  const past=['h1','h2','h3'].map(id=>pending(id,undefined,{orderDate:historyDate,deliverySchema:'FBS'}));
  const order=pending('future',[product('A',1,'403')],{deliverySchema:'FBS'});
  const report=(orders,rows=entries)=>buildReport({...range,platform:'wb',entries:rows,orders:[...orders,order],costs:[{sku:'A',unitCost:95}]});
  const matched=report(past), forecast=matched.orders[0].estimate;
  assert.equal(forecast.historicalSampleCount,3);
  assert.deepEqual([forecast.sales,forecast.commission,forecast.logistics,forecast.other,forecast.knownCost,forecast.profit],[403,40.3,12,8.06,95,247.64]);
  assert.equal(matched.profitBridge.total.profit,forecast.profit);
  assert.equal(matched.orders[0].netAccrual,-12);
  for(const mode of ['FBW','WB','WB-MP']){
    const missing=report(past.map(x=>({...x,deliverySchema:mode}))).orders[0].estimate;
    assert.deepEqual([missing.available,missing.historicalSampleCount,missing.profit],[false,0,null]);
  }
  const conflicting=report(past,[...entries,leaf('conflict','h1','other',-1,{deliverySchema:'FBW'})]);
  assert.deepEqual([conflicting.orders[0].estimate.historicalSampleCount,conflicting.orders[0].estimate.available],[2,false]);
});

test('WB pending references and registered costs remain available independently when fee evidence is missing',()=>{
  const order=pending('open',[{sku:'A',quantity:1,wbMarketplacePrice:{original:{currencyCode:156,amount:'11.82'}}}],{deliverySchema:'FBS'});
  const orders=[order,pending('unpriced',[{sku:'A',quantity:1}],{deliverySchema:'FBS'}),{...order,postingNumber:'cancelled',status:'cancelled'}];
  const options={...range,platform:'wb',orders,costs:[{sku:'A',unitCost:'1.6',currency:'CNY'}],settings:{rubPerCny:10},forecastDetailPostingNumber:'open'};
  const data=buildReport(options);
  const item=data.orders.find(o=>o.postingNumber==='open');
  assert.deepEqual([item.estimate.knownExpenseReference.sales,item.estimate.knownExpenseReference.knownCost,item.estimate.knownExpenseReference.platformFees],[118.2,16,null]);
  assert.equal(item.estimate.available,false);
  assert.equal(item.netAccrual,null);
  assert.equal(item.estimate.profit,null);
  for(const part of [data.profitBridge,data.trend[0].orderAmounts]){
    assert.deepEqual([part.partialFeeSales,part.partialFeeSalesCny,part.partialFeeOrderCount,part.unpricedUnmodeledOrderCount],[118.2,11.82,1,1]);
  }
  assert.equal(data.profitBridge.total.profit,102.2);
  const audit=item.estimate.audit;
  assert.deepEqual([audit.products[0].predicted.knownCost,audit.observed.knownCost,audit.additional.knownCost,audit.combined.knownCost,audit.combined.profit],[16,0,16,16,null]);
  const missingCost=buildReport({...options,costs:[]}).orders.find(o=>o.postingNumber==='open').estimate.audit;
  assert.equal(missingCost.combined,undefined);
  assert.equal(missingCost.products[0].predicted,null);
});

test('Ozon RU applies the discount change to orders created after midnight Moscow, pairing actual buyer revenue with the posting fee',()=>{
  const item={...product('A',1,4000),ozonPricing:{source:'ozon.posting.financial_data',buyerAmount:2000},ozonPostingCommissionRub:80};
  const run=(sellerMarket,orderAt,itemData=item,extra={},officialMarket)=>buildReport({
    platform:'ozon',dateBasis:'order',from:'2026-11-30',to:'2026-12-01',settings:{ozonSellerMarket:sellerMarket,ozonOfficialMarket:officialMarket},
    entries:history,orders:[pending('p',[itemData],{orderAt,orderDate:orderAt.includes('20:59')?'2026-11-30':'2026-12-01',orderDateSource:'fbs.created_at',...extra})],
    forecastDetailPostingNumber:'p'
  });
  const old='2026-11-30T20:59:59Z',start='2026-11-30T21:00:00Z';
  const after=run('ru',start),estimate=after.orders[0].estimate;
  assert.equal(estimate.available,true);
  assert.deepEqual([estimate.sales,estimate.commission,estimate.policyBasis],[2000,80,'buyer-sale-and-posting-commission']);
  assert.equal(after.orderSales.sellerAmount,2000);
  for(const [manual,official,expected] of [[undefined,'ru',2000],['cn','ru',2000],['ru','cn',4000]]){
    const byContract=run(manual,start,item,{},official);
    assert.equal(byContract.orders[0].estimate.sales,expected);
    assert.equal(byContract.orderSales.sellerAmount,expected);
  }
  assert.equal(after.orders[0].netAccrual,null);
  for(const [market,time,override] of [['ru',old],['cn',start],['',start],['ru',start,{orderDateSource:'fbs.in_process_at'}]]){
    const previous=run(market,time,item,override).orders[0].estimate;
    assert.deepEqual([previous.sales,previous.commission,previous.policyBasis],[4000,400,undefined]);
  }
  const incomplete=run('ru',start,{...item,ozonPostingCommissionRub:null}).orders[0].estimate;
  assert.deepEqual([incomplete.sales,incomplete.commission,incomplete.policyBasis],[4000,400,'historical-reference']);
});

test('Ozon sale-pending filter and daily counts include fee-only and verified partial sales without hiding posted money',()=>{
  const orders=['empty','fee','partial','complete','refund','cancelled','unknown'].map(p=>pending(p,[product('A',2,'200')],p==='cancelled'?{status:'cancelled'}:{}));
  const entries=[
    leaf('fee','fee','commission',-9),leaf('partial','partial','sale',100,{sku:'A',quantity:1}),
    leaf('complete','complete','sale',200,{sku:'A',quantity:2}),leaf('refund','refund','refund',-20),
    leaf('cancelled','cancelled','other',-2),leaf('unknown','unknown','sale',100,{sku:'A',quantity:null}),
    leaf('public-a','','other',-10,{date:today}),leaf('public-b','','other',10,{date:today})
  ];
  const params={...range,platform:'ozon',orders,entries},r=buildReport(params),d=r.trend[0];
  for(const x of [r.summary,d])assert.deepEqual([x.notAccruedCount,x.noEntryOrderCount,x.feeOnlyPendingCount,x.partialSalePendingCount],[3,1,1,1]);
  assert.deepEqual(Object.fromEntries(r.orders.map(o=>[o.postingNumber,o.saleAccrualState])),
    {empty:'no_entries',fee:'fees_only',partial:'partial_sale',complete:'sale_recorded',refund:'refund_recorded',cancelled:'cancelled',unknown:'sale_evidence_uncertain'});
  const filtered=buildReport({...params,status:'not_accrued'});
  assert.deepEqual(filtered.orders.map(o=>o.postingNumber).sort(),['empty','fee','partial']);
  assert.equal(filtered.orders.find(o=>o.postingNumber==='fee').netAccrual,-9);
  assert.equal(filtered.profitBridge.bookedOrderCount,2);
  assert.equal(d.orderAmounts.bookedSales+700,d.orderAmounts.sales);
  assert.equal(d.orderAmounts.estimatedAdditionalSales,700);
  assert.equal(d.orderAmounts.bookedSalesCny+d.orderAmounts.estimatedAdditionalSalesCny,d.orderAmounts.salesCny);
  assert.equal(d.storeFeeEntryCount,2);
  const onlyFee=buildReport({...params,orders:[orders[1]],entries:[entries[0]]});
  assert.equal(onlyFee.profitBridge.bookedOrderCount,1);assert.equal(onlyFee.summary.netAccrual,-9);
  const bookedByDay=buildReport({...params,dateBasis:'accrual'});assert.equal(bookedByDay.summary.notAccruedCount,0);
});

test('valid orders with partially posted fees include gross income with a pending final profit; unknown prices stay unestimated',()=>{
  const orders=[pending('price',[product('A',2,'220')]),pending('no-price',[{sku:'B',quantity:1}]),
    pending('ambiguous',[product('A',1,'100')]),pending('invalid-sale',[])];
  const entries=[leaf('actual charge','price','commission',-6,{date:today}),
    leaf('unclassified','ambiguous','other',-6,{date:today,rawType:'未分类差额（待核对）'}),
    leaf('invalid-sale row','invalid-sale','sale',10,{date:today,sku:'',quantity:null})];
  const report=buildReport({...range,platform:'ozon',orders,entries});
  const priced=report.orders.find(o=>o.postingNumber==='price'),unknown=report.orders.find(o=>o.postingNumber==='no-price');
  assert.equal(priced.estimate.knownExpenseReference.sales,220);assert.equal(priced.estimate.knownExpenseReference.profit,214);assert.deepEqual(priced.estimate.knownExpenseReference.missingFeeTypes,["logistics"]);assert.equal(priced.estimate.profit,null);assert.equal(priced.netAccrual,-6);
  assert.equal(unknown.estimate.unmodeledSales,undefined);
  assert.equal(report.orders.find(o=>o.postingNumber==='invalid-sale').saleAccrualState,'sale_evidence_uncertain');
  assert.equal(report.orders.find(o=>o.postingNumber==='ambiguous').saleAccrualState,'sale_evidence_uncertain');
  for(const scope of [report.profitBridge,report.trend[0].orderAmounts]){
    assert.equal(scope.partialFeeSales,220);assert.equal(scope.partialFeeOrderCount,1);assert.equal(scope.unmodeledSales,null);assert.equal(scope.pricedUnmodeledOrderCount,0);
    assert.equal(scope.partialFeeSalesCny,22);assert.equal(scope.unpricedUnmodeledOrderCount,2);
  }
});

test('registered costs use order-day prices and platform quantities even while sale and fee estimates are pending', () => {
  const orders = [
    pending('fee-first', [product('A', 2)]),
    pending('zero-and-missing', [product('B', 1), product('C', 1)]),
    pending('no-quantity', [product('A', null)]),
  ];
  const fees = [leaf('acquiring', 'fee-first', 'other', -11.80, { date:today, rawType:'1: Эквайринг' })];
  const costs = [
    { sku:'A', unitCost:10.2, currency:'CNY', effectiveFrom:historyDate },
    { sku:'A', unitCost:999, currency:'RUB', effectiveFrom:'2026-11-13' },
    { sku:'B', unitCost:0, currency:'RUB', effectiveFrom:historyDate },
  ];
  const report = buildReport({ ...range, orders, entries:fees, costs, settings:{rubPerCny:10} });
  const byId = id => report.orders.find(order => order.postingNumber === id);
  assert.deepEqual(byId('fee-first').registeredSkuCost, {amount:204, hasPrice:true, missingSkus:[]});
  assert.deepEqual(byId('zero-and-missing').registeredSkuCost, {amount:0, hasPrice:true, missingSkus:['C']});
  assert.deepEqual(byId('no-quantity').registeredSkuCost, {amount:null, hasPrice:true, missingSkus:[]});
  assert.equal(byId('fee-first').netAccrual, -11.80);
  assert.equal(report.trend[0].knownCost, 0);
  for (const order of report.orders) {
    assert.equal(order.cost, null);
    assert.equal(order.profit, null);
    assert.equal(order.estimate.available, false);
  }
});

test('Ozon binds verified acquiring debits and reversals only once, to the correct buyer order and period', () => {
  const buyer = '01234-0123';
  const posting = buyer + '-1';
  const order = pending(posting, [product()], { ozonOrderNumber: buyer });
  const fee = leaf('bank-debit', '', 'other', -8, { originalUnitNumber: buyer, sku: 'A', rawType: '1: Эквайринг', date: '2026-11-13' });
  const refund = { ...fee, id: 'bank-credit', amount: 3 };
  const base = buildReport({ ...range, orders: [order], entries: history });
  const report = buildReport({ ...range, orders: [order], entries: [...history, fee, refund] });
  assert.equal(report.orders[0].estimate.other, base.orders[0].estimate.other + 5);
  assert.equal(report.orders[0].estimate.profit, base.orders[0].estimate.profit - 5);
  assert.equal(report.trend[0].estimate.profit, report.orders[0].estimate.profit);
  assert.equal(report.orders[0].entries[0].originalUnitNumber, buyer);
  assert.equal(fee.postingNumber, '');
  const accrual = buildReport({ platform: 'ozon', dateBasis: 'accrual', from: fee.date, to:fee.date, orders: [order], entries: [fee, refund] });
  assert.equal(accrual.summary.netAccrual, -5);
  assert.equal(accrual.summary.unallocatedCount, 0);
  const sibling=pending(buyer+'-2',[product('B')],{ozonOrderNumber:buyer});
  const split=buildReport({from:fee.date,to:fee.date,orders:[order,sibling],entries:[fee,refund]});
  assert.equal(split.summary.unallocatedCount,0);assert.equal(split.orders.find(o=>o.postingNumber===posting).netAccrual,-5);
  for(const blocked of [{...sibling,products:[product('A')]},{...sibling,products:[]},
    {...sibling,products:[product('B'),{sku:null}]},{...sibling,ozonOrderNumberConflict:true},
    {...sibling,ozonOrderNumber:'099-233'}]){
    const ambiguous=buildReport({from:fee.date,to:fee.date,orders:[order,blocked],entries:[fee,refund]});
    assert.equal(ambiguous.summary.unallocatedCount,2);assert.equal(ambiguous.summary.netAccrual,-5);
  }
  for (const orders of [[{...order, ozonOrderNumber:null}], [order,pending(buyer + '-2')], [{...order,products:[product('unknown')]}]]) {
    const data=buildReport({from:fee.date,to:fee.date,orders,entries:[fee, refund]});
    assert.equal(data.summary.unallocatedCount, 2);
    assert.equal(data.summary.netAccrual, -5);
  }
});

test('a forecast adds pending order economics to actual day without replacing actual metrics or repeating ads and refunds', () => {
  const entries = [
    ...history,
    leaf('actual advert', '', 'other', -7, { date: today, rawType: '54: ads' }),
    leaf('actual return', 'returned', 'refund', -5, { date: today }),
  ];
  const costs = [{ sku: 'A', unitCost: 2, currency: 'CNY', effectiveFrom: today }];
  const orders = [pending('future'), pending('returned', [], { status: 'PARTIALLY_RETURNED' }), pending('cancelled', [product()], { status: 'CANCELLED_IN_DELIVERY' })];
  const report = buildReport({ ...range, entries, costs, orders });
  const [day] = report.trend;
  assert.equal(day.date, today);
  assert.equal(day.sales, 0);
  assert.equal(day.netExpenses, 12);
  assert.equal(day.advertising, 7);
  assert.equal(day.profit, -12);
  assert.equal(report.summary.provisionalProfit, -12);
  assert.equal(report.expenseSummary.knownCost, 0);
  assert.equal(report.forecast.estimatedOrderCount, 1);
  assert.equal(report.forecast.excludedOrderCount, 1);
  assert.equal(report.forecast.fallbackOrderCount, 0);
  assert.equal(report.forecast.pendingProfit, 130);
  assert.equal(report.forecast.pendingProfitCny, 13);
  assert.equal(report.forecast.combinedProfit, 118);
  assert.equal(report.forecast.combinedProfitCny, 11.8);
  assert.deepEqual(day.estimate, {
    estimatedOrderCount: 1, missingOrderCount: 1, fallbackOrderCount: 0, missingCostSkuCount: 0, partial: true,
    sales: 200, salesCny: 20, netExpenses: 82, netExpensesCny: 8.2, advertising: 7, advertisingCny: 0.7,
    profit: 118, profitCny: 11.8, refunds: 5, refundsCny: 0.5, commission: 20, commissionCny: 2,
    logistics: 6, logisticsCny: 0.6, other: 4, otherCny: 0.4, knownCost: 40, knownCostCny: 4,
    forecastSales: 200, forecastSalesCny: 20,
    availableOrderCount: 1, unavailableOrderCount: 1,
    available: {basis:'calculable-order-subset-plus-known-store-fees',partial:true,orderCount:1,missingCostSkuCount:0,sales:200,salesCny:20,netExpenses:77,netExpensesCny:7.7,profit:123,profitCny:12.3,advertising:7,advertisingCny:0.7,knownCost:40,knownCostCny:4},
  });
  assert.deepEqual(day.orderProfitBreakdown,{matchedOrderCount:1,excludedOrderCount:0,unmatchedOrderCount:1,feeOnlyOrderCount:0,orderProfit:130,storeNetExpense:7,storeAdvertising:7,otherOrderNet:null,netAfterStore:123});
  const actual = buildReport({ ...range, dateBasis: 'accrual', entries, costs, orders });
  assert.equal(actual.forecast, null);
  assert.equal(actual.trend[0].estimate, null);
  assert.equal(actual.trend[0].orderProfitBreakdown, undefined);
});

test('Ozon profit bridge reconciles booked fees, signed refunds and forecast increments in RUB and CNY', () => {
  const entries = [
    ...history,
    leaf('accrued-sale', 'sold', 'sale', 300, { date: today, sku: 'A', quantity: 1 }),
    leaf('accrued-commission', 'sold', 'commission', -25, { date: today }),
    leaf('refund', 'sold', 'refund', -19, { date: today }),
    leaf('refund-reversal', 'sold', 'refund', 4, { date: today }),
    leaf('fee-first', 'new', 'logistics', -4, { date: today }),
    leaf('store-advertising', '', 'other', -6, { date: today, rawType: '54: ads' }),
    leaf('store-credit', '', 'other', 3, { date: today }),
    leaf('cash-offset', '', 'settlement', -120, { date: today }),
  ];
  const orders = [pending('new'), pending('sold', [product('A', 1, '300')])];
  const costs = [{ sku: 'A', unitCost: 20, currency: 'RUB', effectiveFrom: today }];
  const report = buildReport({ ...range, entries, costs, orders, settings: { rubPerCny: 10 } });
  const { booked, pending: extra, total } = report.profitBridge;
  assert.deepEqual([booked.sales, booked.netExpenses, booked.profit], [300, 64, 236]);
  assert.deepEqual([extra.sales, extra.netExpenses, extra.profit], [200, 66, 134]);
  assert.deepEqual([total.sales, total.netExpenses, total.profit], [500, 130, 370]);
  for(const [amounts,spending] of [[booked,44],[extra,26],[total,70],[report.trend[0].orderAmounts,70]]){
    assert.equal(amounts.nonProductExpenses,spending);
    assert.equal(amounts.profit,amounts.sales-amounts.nonProductExpenses-amounts.knownCost);
    assert.equal(amounts.nonProductExpensesCny,spending/10);
  }
  assert.equal(report.orders.find(order=>order.postingNumber==='new').estimate.nonProductExpenses,30);
  assert.deepEqual([total.refundNet, total.knownCost, total.advertising], [15, 60, 0]);
  assert.deepEqual([total.salesCny, total.netExpensesCny, total.profitCny], [50, 13, 37]);
  assert.equal(report.profitBridge.storeNetExpense,3);
  assert.equal(report.profitBridge.afterStoreProfit, report.forecast.combinedProfit);
  assert.equal(report.trend[0].orderAmounts.profit, total.profit);
  assert.equal(extra.profit, report.forecast.pendingProfit);
  assert.equal(booked.profit-3, report.summary.provisionalProfit);
  assert.equal(report.profitBridge.estimatedOrderCount, 1);
  assert.equal(buildReport({ ...range, entries, orders, dateBasis: 'accrual' }).profitBridge, null);
  const wb=buildReport({ ...range, entries, costs, orders, platform: 'wb' });
  assert.equal(wb.profitBridge.total.profit,wb.forecast.combinedProfit+3);
});

test('Ozon profit bridge separates missing estimates, actual-only and pending-only evidence', () => {
  const orders = [pending('new')];
  const options = { ...range, orders };
  const unknown = buildReport(options).profitBridge;
  assert.equal(unknown.total.sales, 200);
  assert.equal(unknown.total.netExpensesCny, 0);
  assert.equal(unknown.total.nonProductExpensesCny, 0);
  assert.equal(unknown.total.profit, 200);assert.equal(unknown.partialFeeOrderCount,1);
  assert.equal(unknown.missingOrderCount, 1);
  const onlyBooked = buildReport({ ...options, entries: [leaf('fee', 'new', 'other', -4, { date: today })] }).profitBridge;
  assert.equal(onlyBooked.total.sales, 200);
  assert.equal(onlyBooked.total.profit, 196);
  assert.equal(onlyBooked.pending.profit, 200);
  assert.equal(onlyBooked.missingOrderCount, 1);
  const onlyPending = buildReport({ ...options, entries: history }).profitBridge;
  assert.equal(onlyPending.booked.profit, null);
  assert.equal(onlyPending.total.sales, 200);
  assert.equal(onlyPending.total.profit, onlyPending.pending.profit);
  assert.equal(onlyPending.missingCostSkuCount, 1);
  const publicOnly=buildReport({...range,orders:[],entries:[leaf('charge','','other',-12,{date:today})]});
  assert.equal(publicOnly.profitBridge.total.profit,null);
  assert.equal(publicOnly.trend[0].orderAmounts.storeNetExpense,12);
  assert.equal(publicOnly.profitBridge.afterStoreProfit,-12);
});

test('cancelled fees, known orders and store credits reconcile separately and exactly once',()=>{
  const entries=[...history,leaf('cancel logistics','cancelled','logistics',-8,{date:today}),leaf('public ad','','other',-25,{date:today,rawType:'41: ads'}),leaf('public credit','','other',5,{date:today}),leaf('offset','','settlement',-100,{date:today})];
  const orders=[pending('known'),pending('cancelled',[product()],{status:'CANCELLED'}),pending('no-price',[{sku:'A',quantity:1}])];
  entries.push(leaf('unestimable charge','no-price','other',-12,{date:today}));
  const [day]=buildReport({...range,orders,entries}).trend;
  assert.deepEqual(day.orderProfitBreakdown,{matchedOrderCount:1,excludedOrderCount:0,unmatchedOrderCount:1,feeOnlyOrderCount:1,orderProfit:170,storeNetExpense:20,storeAdvertising:25,otherOrderNet:null,netAfterStore:142});
  assert.equal(day.orderAmounts.cancelledOrderNet,-8);
  assert.equal(day.estimate.availableOrderCount,1);
  assert.equal(day.estimate.unavailableOrderCount,1);
  assert.equal(day.estimate.available.profit,142);
  const cancelledOnly=buildReport({...range,orders:orders.slice(1,2),entries}).trend[0];
  assert.equal(cancelledOnly.estimate,null);
  assert.deepEqual(cancelledOnly.orderProfitBreakdown,{matchedOrderCount:0,excludedOrderCount:0,unmatchedOrderCount:0,feeOnlyOrderCount:0,orderProfit:null,storeNetExpense:20,storeAdvertising:25,otherOrderNet:null,netAfterStore:-28});
  const noActivity=buildReport({...range,orders:[pending('no-price',[{sku:'A',quantity:1}])]}).trend[0].orderProfitBreakdown;
  assert.equal(noActivity.orderProfit,null);assert.equal(noActivity.netAfterStore,null);assert.equal(noActivity.storeNetExpense,null);
  assert.equal(buildReport({...range,orders,entries,platform:'wb'}).trend[0].orderProfitBreakdown,undefined);
});

test('shop fallback and missing prices are counted; incomplete orders do not contribute any partial line amounts', () => {
  const orders = [
    pending('fallback', [product('B', 1, '90')]),
    pending('not-priced', [product(), { sku: 'B', quantity: 1 }]),
    pending('no-quantity', [product('B', null, '30')]),
    pending('refunded', [product()], { status: 'PARTIALLY_RETURNED' }),
  ];
  const report = buildReport({ ...range, entries: history, orders });
  const [day] = report.trend;
  assert.equal(day.sales, null);
  assert.equal(day.profit, null);
  assert.equal(day.notAccruedCount, 4);
  assert.equal(day.estimate.sales, 90);
  assert.equal(day.estimate.forecastSales, 90);
  assert.equal(day.estimate.netExpenses, 13.8);
  assert.equal(day.estimate.profit, 76.2);
  assert.equal(day.estimate.estimatedOrderCount, 1);
  assert.equal(day.estimate.missingOrderCount, 3);
  assert.equal(day.estimate.fallbackOrderCount, 1);
  assert.equal(day.estimate.missingCostSkuCount, 1);
  assert.equal(day.estimate.partial, true);
  assert.equal(report.forecast.excludedOrderCount, 0);
  assert.equal(report.orders.find(order=>order.postingNumber==="refunded").estimate.refundReview,true);
  assert.equal(report.forecast.pendingProfit, 76.2);
  assert.equal(report.forecast.combinedProfit, 76.2);
});

test('duplicate, refunded or later samples and samples lacking actual fees do not create a model', () => {
  const incomplete = sampled('no-logistics').filter(row => row.category !== 'logistics');
  const later = sampled('later', { date: today });
  const refunded = [...sampled('refunded'), leaf('refunded refund', 'refunded', 'sale', -10)];
  const store = [leaf('shop fee', '', 'logistics', -12)];
  const h1 = sampled('h1'), h2 = sampled('h2');
  const report = buildReport({ ...range, entries: [...h1, ...h1, ...h2, ...incomplete, ...later, ...refunded, ...store], orders: [pending('forecastable-price')] });
  assert.equal(report.forecast.estimatedOrderCount, 0);
  assert.equal(report.forecast.missingOrderCount, 1);
  assert.equal(report.forecast.pendingProfit, null);
  assert.equal(report.forecast.pendingProfitCny, null);
  assert.equal(report.forecast.combinedProfit, null);
  assert.equal(report.forecast.combinedProfitCny, null);
  assert.equal(report.trend[0].estimate.sales, null);
  assert.equal(report.trend[0].estimate.profit, null);
});

test('a zero pending forecast is a number and combined currency rounds after adding the actual cents', () => {
  const entries = [...history, leaf('actual', '', 'other', -0.05, { date: today })];
  const orders = [pending('zero-profit')];
  const zeroCosts = [{ sku: 'A', unitCost: 85, currency: 'RUB' }];
  const zero = buildReport({ ...range, entries, orders, costs: zeroCosts });
  assert.equal(zero.forecast.pendingProfit, 0);
  assert.equal(zero.forecast.pendingProfitCny, 0);
  assert.equal(zero.forecast.combinedProfit, -0.05);
  assert.equal(zero.forecast.combinedProfitCny, -0.01);
  const exact = buildReport({ ...range, entries, orders, costs: [{ ...zeroCosts[0], unitCost: 84.975 }] });
  assert.equal(exact.summary.provisionalProfit, -0.05);
  assert.equal(exact.forecast.pendingProfit, 0.05);
  assert.equal(exact.forecast.pendingProfitCny, 0.01);
  assert.equal(exact.forecast.combinedProfit, 0);
  assert.equal(exact.forecast.combinedProfitCny, 0);
});

test('sales-weighted SKU rates take precedence over the shop rates of other SKUs', () => {
  const atypical = sampled('h4', { sku: 'C', logistics: 61, commission: 52, other: 17 });
  const report = buildReport({ ...range, entries: [...history, ...atypical], orders: [pending('a'), pending('b', [product('B')])] });
  const [day] = report.trend;
  assert.equal(report.forecast.estimatedOrderCount, 2);
  assert.equal(report.forecast.fallbackOrderCount, 1);
  assert.equal(day.estimate.commission, 52);
  assert.equal(day.estimate.logistics, 28.57);
  assert.equal(day.estimate.other, 12.29);
  assert.equal(day.estimate.profit, 307.14);
});

test('Ozon and WB fee-only orders estimate full platform revenue and only remaining fees, with actual ads once',()=>{
 for(const platform of ['ozon','wb']){
  const entries=[...history.map(entry=>entry.rawType==='54: ads'?{...entry,expenseCategory:'advertising'}:entry),
   leaf('current commission','fee-first','commission',-8,{date:today}),
   leaf('current logistics','fee-first','logistics',-2,{date:today}),
   leaf('current other','fee-first','other',-1,{date:today}),
   leaf('current advertising','fee-first','other',-7,{date:today,expenseCategory:'advertising'}),
  ];
  const orders=[pending('fee-first')],costs=[{sku:'A',unitCost:2,currency:'CNY',effectiveFrom:today}];
  const input={...range,platform,orders,entries,costs},before=structuredClone(input),report=buildReport(input),day=report.trend[0];
  assert.equal(report.summary.sales,0);assert.equal(report.summary.provisionalProfit,-18);assert.equal(day.profit,-18);
  assert.equal(report.forecast.estimatedOrderCount,1);assert.equal(report.forecast.pendingProfit,141);assert.equal(report.forecast.combinedProfit,123);
  assert.equal(day.estimate.sales,200);assert.equal(day.estimate.profit,123);assert.equal(day.estimate.profitCny,12.3);
  assert.equal(day.estimate.netExpenses,77);assert.equal(day.estimate.knownCost,40);assert.equal(day.estimate.advertising,7);
  assert.deepEqual(input,before);
 }
});

test('larger observed fees are kept and pricing uses all platform products despite fee rows naming one SKU',()=>{
 const entries=[...history,
  leaf('high commission','fee-first','commission',-40,{date:today,sku:'A'}),
  leaf('high logistics','fee-first','logistics',-15,{date:today,sku:'A'}),
  leaf('high other','fee-first','other',-9,{date:today,sku:'A'}),
  leaf('advertising','fee-first','other',-7,{date:today,expenseCategory:'advertising'}),
 ];
 const report=buildReport({...range,entries,orders:[pending('fee-first',[product(),product('B',1,'100')])]});
 assert.equal(report.orders[0].items.length,1);
 assert.equal(report.trend[0].estimate.sales,300);assert.equal(report.trend[0].estimate.netExpenses,71);assert.equal(report.trend[0].estimate.profit,229);
 assert.equal(report.forecast.pendingProfit,300);assert.equal(report.forecast.missingCostSkuCount,2);
});

test('fee-first orders lacking full price, quantity or sample evidence remain explicitly unestimated',()=>{
 for(const changes of [
  {products:[product(),{sku:'B',quantity:1}]},
  {products:[product('A',null,'200')]},
  {history:history.filter(entry=>entry.postingNumber!=='h3')},
  {fee:leaf('unknown','fee-first','other',-4,{date:today,rawType:'未分类差额（待核对）'})},
 ]){
  const report=buildReport({...range,entries:[...(changes.history||history),changes.fee||leaf('fee','fee-first','other',-4,{date:today})],orders:[pending('fee-first',changes.products)]});
  assert.equal(report.forecast.estimatedOrderCount,0);assert.equal(report.forecast.missingOrderCount,1);assert.equal(report.forecast.pendingProfit,null);
  assert.equal(report.trend[0].estimate.missingOrderCount,1);assert.equal(report.summary.provisionalProfit,-4);
 }
});

test('refund without a sale can receive a gross estimate once, cancelled and unquantified returns stay separate',()=>{
 const entries=[...history,
  leaf('partial sale','sold','sale',50,{date:today,sku:'A',quantity:1}),
  leaf('refund','refunded','refund',-5,{date:today}),
  leaf('cancel fee','cancelled','logistics',-3,{date:today}),
  leaf('return fee','returned','logistics',-4,{date:today}),
 ];
 const report=buildReport({...range,entries,orders:[pending('sold'),pending('refunded'),pending('cancelled',undefined,{status:'CANCELLED'}),pending('returned',undefined,{status:'RETURNED'})]});
 assert.equal(report.forecast.estimatedOrderCount,1);assert.equal(report.forecast.pendingProfit,170);assert.equal(report.forecast.excludedOrderCount,1);
 assert.equal(report.summary.sales,50);assert.equal(report.summary.provisionalProfit,38);
 assert.equal(report.orders.find(o=>o.postingNumber==='sold').estimate.available,false);
 assert.equal(report.orders.find(o=>o.postingNumber==="refunded").estimate.profit,165);
 assert.equal(report.orders.find(o=>o.postingNumber==="returned").estimate.refundReview,true);
 assert.equal(report.trend[0].orderAmounts.profit,211);
});

test('Ozon only adds unsold units of partially settled orders until the final sale arrives',()=>{
 const posting='partial',products=[product('A',2,'200')];
 const entries=[...history,leaf('sale1',posting,'sale',100,{date:today,sku:'A',quantity:1}),leaf('comm1',posting,'commission',-10,{date:today}),leaf('ship1',posting,'logistics',-3,{date:today}),leaf('other1',posting,'other',-2,{date:today})];
 const input={...range,platform:'ozon',orders:[pending(posting,products)],entries,costs:[{sku:'A',unitCost:20,currency:'RUB',effectiveFrom:today}],forecastDetailPostingNumber:posting};
 const r=buildReport(input), est=r.orders[0].estimate;
 assert.equal(est.partialSale,true);assert.equal(r.summary.provisionalProfit,65);assert.equal(est.audit.observed.sales,100);
 assert.deepEqual([est.sales,est.profit,est.audit.additional.sales,est.audit.additional.knownCost],[200,130,100,20]);
 assert.deepEqual([r.forecast.pendingProfit,r.forecast.combinedProfit,r.trend[0].estimate.sales],[65,130,200]);
 const settled=buildReport({...input,entries:[...entries,leaf('sale2',posting,'sale',100,{date:today,sku:'A',quantity:1}),leaf('comm2',posting,'commission',-10,{date:today}),leaf('ship2',posting,'logistics',-3,{date:today}),leaf('other2',posting,'other',-3,{date:today})]});
 assert.equal(settled.orders[0].estimate,undefined);assert.equal(settled.forecast.estimatedOrderCount,0);assert.equal(settled.summary.provisionalProfit,129);
 const refund=buildReport({...input,entries:[...entries,leaf('refund',posting,'refund',-50,{date:today,sku:'A'})]});
 assert.equal(refund.orders[0].estimate.available,false);assert.equal(refund.trend[0].estimate.profit,refund.summary.provisionalProfit);
 const refundedBookedUnit=buildReport({...input,entries:[...entries,leaf('full-refund',posting,'refund',-100,{date:today,sku:'A',quantity:1})]});
 const priced=refundedBookedUnit.orders[0].estimate;
 assert.deepEqual([priced.available,priced.audit.additional.sales,priced.refunds,priced.profit],[true,100,100,30]);
 assert.equal(refundedBookedUnit.profitBridge.total.profit,30);
 const mismatched=buildReport({...input,orders:[pending(posting,[product('A',2,'90')])]});
 assert.equal(mismatched.orders[0].estimate.available,false);
});

test('available cohort removes every fee and ad belonging to an unpriced order while retaining known shop expenses',()=>{
 const entries=[...history,
  leaf('good fee','known','commission',-8,{date:today}),
  leaf('unknown fee','unknown','logistics',-90,{date:today}),
  leaf('unknown ads','unknown','other',-12,{date:today,expenseCategory:'advertising'}),
  leaf('shop ads','','other',-7,{date:today,expenseCategory:'advertising'}),
 ];
 const orders=[pending('known'),pending('unknown',[{sku:'A',quantity:2}])],costs=[{sku:'A',unitCost:2,currency:'CNY',effectiveFrom:today}];
 const report=buildReport({...range,entries,orders,costs}),estimate=report.trend[0].estimate;
 const onlyKnown=buildReport({...range,entries:entries.filter(entry=>entry.postingNumber!=='unknown'),orders:[orders[0]],costs}).trend[0].estimate;
 assert.equal(report.summary.provisionalProfit,-117);assert.equal(estimate.profit,21);assert.equal(estimate.missingOrderCount,1);
 for(const key of ['sales','netExpenses','profit','advertising','knownCost','salesCny','netExpensesCny','profitCny','advertisingCny','knownCostCny'])assert.equal(estimate.available[key],onlyKnown[key],key);
 assert.equal(estimate.available.profit,123);assert.equal(estimate.available.advertising,7);assert.equal(estimate.available.knownCost,40);
 assert.equal(estimate.availableOrderCount,1);assert.equal(estimate.unavailableOrderCount,1);
});

test('a date containing only unestimable fee-first orders has no calculable amount; independent store expenses remain known',()=>{
 const orders=[pending('unknown',[{sku:'A',quantity:2}])],entries=[...history,leaf('unknown fee','unknown','logistics',-90,{date:today})];
 const result=buildReport({...range,orders,entries}).trend[0].estimate;
 assert.equal(result.profit,-90);assert.equal(result.available.profit,null);assert.equal(result.available.sales,null);assert.equal(result.availableOrderCount,0);assert.equal(result.unavailableOrderCount,1);
 const withStore=buildReport({...range,orders,entries:[...entries,leaf('shop','','other',-7,{date:today})]}).trend[0].estimate;
 assert.equal(withStore.available.sales,0);assert.equal(withStore.available.netExpenses,7);assert.equal(withStore.available.profit,-7);
});

test('pending order detail exposes a whole-order estimate without changing actual amounts or financial lines',()=>{
 const costs=[{sku:'A',unitCost:2,currency:'CNY',effectiveFrom:today}];
 const input={...range,entries:history,orders:[pending('future')],costs},before=structuredClone(input);
 const report=buildReport(input),order=report.orders[0],estimate=order.estimate;
 assert.equal(estimate.available,true);assert.equal(estimate.excluded,false);assert.equal(estimate.method,'sku-history');assert.equal(estimate.historicalSampleCount,3);assert.equal(estimate.minimumHistoricalPostings,3);
 assert.equal(estimate.sales,200);assert.equal(estimate.commission,20);assert.equal(estimate.logistics,6);assert.equal(estimate.other,4);assert.equal(estimate.advertising,0);
 assert.equal(estimate.knownCost,40);assert.equal(estimate.netExpenses,70);assert.equal(estimate.netBeforeCost,170);assert.equal(estimate.profit,130);assert.equal(estimate.profitCny,13);
 assert.equal(estimate.profit,report.forecast.pendingProfit);assert.deepEqual(estimate.missingCostSkus,[]);
 assert.equal(order.sales,null);assert.equal(order.profit,null);assert.equal(order.netAccrual,null);assert.deepEqual(order.entries,[]);assert.deepEqual(order.flags,['not_accrued']);
 assert.equal(report.summary.provisionalProfit,null);assert.deepEqual(input,before);
 const accrued=buildReport({...input,entries:[...history,...sampled('future',{date:today,qty:2,sales:200})]});assert.equal(accrued.orders[0].estimate,undefined);
 const accrual=buildReport({...input,dateBasis:'accrual',entries:[...history,leaf('fee','future','logistics',-2,{date:today})]});assert.equal(accrual.orders[0].estimate,undefined);
});

test('detail estimates identify missing evidence, excluded orders, shop samples and missing cost',()=>{
 const report=buildReport({...range,entries:history,orders:[pending('no-price',[{sku:'A',quantity:1}]),pending('no-quantity',[product('A',null)]),pending('cancelled',undefined,{status:'CANCELLED'}),pending('fallback',[product('B')])]});
 const find=id=>report.orders.find(order=>order.postingNumber===id).estimate;
 assert.equal(find('no-price').missingPrice,true);assert.equal(find('no-quantity').missingQuantity,true);assert.equal(find('cancelled').excluded,true);
 for(const id of ['no-price','no-quantity','cancelled']){
  const estimate=find(id);assert.equal(estimate.available,false);
  for(const key of ['sales','commission','logistics','other','advertising','knownCost','netExpenses','profit','netBeforeCost']){assert.equal(estimate[key],null);assert.equal(estimate[key+'Cny'],null);}
 }
 const fallback=find('fallback');assert.equal(fallback.method,'shop-history');assert.equal(fallback.available,true);assert.equal(fallback.knownCost,0);assert.equal(fallback.missingCostSkuCount,1);assert.deepEqual(fallback.missingCostSkus,['B']);
 const noSamples=buildReport({...range,entries:history.filter(entry=>entry.postingNumber!=='h3'),orders:[pending('missing-history')]}).orders[0].estimate;
 assert.equal(noSamples.available,false);assert.equal(noSamples.missingFee,true);assert.equal(noSamples.historicalSampleCount,2);assert.equal(noSamples.profit,null);
 const unknown=buildReport({...range,entries:[...history,leaf('unknown','unknown-fee','other',-4,{date:today,rawType:'未分类差额（待核对）'})],orders:[pending('unknown-fee')]}).orders[0].estimate;
 assert.equal(unknown.available,false);assert.equal(unknown.breakdownReview,true);assert.equal(unknown.profit,null);
});

test('whole-order estimates retain larger actual fees and include observed advertising exactly once for Ozon and WB',()=>{
 for(const platform of ['ozon','wb']){
  const entries=[...history.map(entry=>entry.rawType==='54: ads'?{...entry,expenseCategory:'advertising'}:entry),
   leaf('commission','fee-first','commission',-40,{date:today}),leaf('logistics','fee-first','logistics',-15,{date:today}),leaf('other','fee-first','other',-9,{date:today}),
   leaf('ads','fee-first','other',-7,{date:today,expenseCategory:'advertising'}),leaf('settlement','fee-first','settlement',-20,{date:today}),
  ];
  const report=buildReport({...range,platform,entries,orders:[pending('fee-first')],costs:[{sku:'A',unitCost:20,currency:'RUB'}]}),order=report.orders[0],estimate=order.estimate;
  assert.equal(estimate.sales,200);assert.equal(estimate.commission,40);assert.equal(estimate.logistics,15);assert.equal(estimate.other,9);assert.equal(estimate.advertising,7);assert.equal(estimate.knownCost,40);
  assert.equal(estimate.netExpenses,111);assert.equal(estimate.netBeforeCost,129);assert.equal(estimate.profit,89);assert.equal(estimate.profit,report.forecast.combinedProfit);
  assert.equal(order.profit,null);assert.equal(order.netAccrual,-91);assert.equal(order.entries.length,5);assert.equal(report.summary.provisionalProfit,-71);
 }
});

test('pending Yandex details use gross service estimates from the existing operating model',()=>{
 const past=['y1','y2','y3'].map(posting=>pending(posting,[product('A',2,'200')],{orderDate:historyDate,status:'DELIVERED'}));
 const entries=past.flatMap(order=>[
  leaf(order.postingNumber+' commission',order.postingNumber,'commission',-1,{serviceGrossAmount:'20'}),
  leaf(order.postingNumber+' logistics',order.postingNumber,'logistics',-1,{serviceGrossAmount:'6'}),
  leaf(order.postingNumber+' advertising',order.postingNumber,'other',-1,{serviceGrossAmount:'4',expenseCategory:'advertising'}),
 ]);
 const report=buildReport({...range,platform:'yandex',orders:[...past,pending('future'),pending('cancelled',undefined,{status:'CANCELLED'})],entries,costs:[{sku:'A',unitCost:2,currency:'CNY',effectiveFrom:historyDate}]}),order=report.orders.find(order=>order.postingNumber==='future'),estimate=order.estimate;
 assert.equal(estimate.available,true);assert.equal(estimate.method,'sku-history');assert.equal(estimate.historicalSampleCount,3);
 assert.equal(estimate.sales,200);assert.equal(estimate.commission,20);assert.equal(estimate.logistics,6);assert.equal(estimate.advertising,4);assert.equal(estimate.knownCost,40);assert.equal(estimate.netExpenses,70);assert.equal(estimate.netBeforeCost,170);assert.equal(estimate.profit,130);assert.equal(estimate.profitCny,13);
 assert.equal(order.profit,null);assert.deepEqual(order.entries,[]);
 const excluded=report.orders.find(order=>order.postingNumber==='cancelled').estimate;assert.equal(excluded.excluded,true);assert.equal(excluded.available,false);assert.equal(excluded.sales,null);assert.equal(excluded.knownCost,null);
 const feeFirst=buildReport({...range,platform:'yandex',orders:[...past,pending('future')],entries:[...entries,leaf('known','future','commission',-1,{date:today,serviceGrossAmount:'20'})]});
 assert.equal(feeFirst.orders[0].estimate.sales,200);
 assert.equal(feeFirst.orders[0].estimate.profit,feeFirst.operatingForecast.orderOnly.profit);
 assert.equal(feeFirst.orders[0].netAccrual,-1);
});

test('fee models isolate fulfillment schemas and reject conflicting provenance without changing actual entries',()=>{
  const fbs=[1,2,3].flatMap(i=>sampled('fbs'+i,{commission:10}).map(row=>({...row,deliverySchema:'FBS'})));
  const fbo=[1,2,3].flatMap(i=>sampled('fbo'+i,{commission:60}).map(row=>({...row,deliverySchema:'FBO'})));
  const input={...range,entries:[...fbs,...fbo,...history],orders:[pending('future-fbs',undefined,{deliverySchema:'FBS'}),pending('future-fbo',undefined,{deliverySchema:'FBO'}),pending('future-unknown')]};
  const report=buildReport(input),find=id=>report.orders.find(order=>order.postingNumber===id).estimate;
  assert.equal(find('future-fbs').commission,20);assert.equal(find('future-fbo').commission,120);assert.equal(find('future-unknown').commission,20);
  assert.equal(find('future-fbs').historicalSampleCount,3);assert.equal(find('future-unknown').fulfillmentUnknown,true);
  const noUnknown=buildReport({...range,entries:fbs,orders:[pending('unknown')]});assert.equal(noUnknown.orders[0].estimate.available,false);
  const noKnown=buildReport({...range,entries:history,orders:[pending('known',undefined,{deliverySchema:'FBS'})]});assert.equal(noKnown.orders[0].estimate.available,false);
  const conflicted=buildReport({...range,entries:fbs,orders:[...['fbs1','fbs2','fbs3'].map(id=>pending(id,undefined,{orderDate:historyDate,deliverySchema:'FBO'})),pending('future',undefined,{deliverySchema:'FBS'})]});assert.equal(conflicted.orders[0].estimate.available,false);
  assert.equal(report.summary.netAccrual,null);assert.deepEqual(report.orders.find(order=>order.postingNumber==='future-fbs').entries,[]);
});

test('lazy forecast audit reconciles platform SKU amounts, sourced rates, observed fees and incremental top-ups exactly',()=>{
  const entries=[...history,leaf('fee','future','commission',-25,{date:today}),leaf('ad','future','other',-7,{date:today,expenseCategory:'advertising'})],orders=[pending('future')],costs=[{sku:'A',unitCost:20,currency:'RUB'}];
  const input={...range,entries,orders,costs},compact=buildReport(input),detail=buildReport({...input,forecastDetailPostingNumber:'future'}),estimate=detail.orders[0].estimate,audit=estimate.audit;
  assert.equal(compact.orders[0].estimate.audit,undefined);assert.equal(audit.products[0].quantity,2);assert.equal(audit.products[0].orderSales,200);assert.equal(audit.products[0].unitOrderPrice,100);
  const model=audit.products[0].model;assert.equal(model.sampleCount,3);assert.equal(model.sales,600);assert.equal(model.quantity,6);assert.equal(model.commissionRatePercent,10);assert.equal(model.logisticsPerUnit,3);assert.equal(model.otherRatePercent,2);assert.equal(model.dateFrom,historyDate);assert.equal(model.dateTo,historyDate);
  assert.equal(audit.modeled.commission,20);assert.equal(audit.observed.commission,25);assert.equal(audit.additional.commission,0);assert.equal(audit.combined.commission,25);
  assert.equal(audit.observed.advertising,7);assert.equal(audit.additional.advertising,0);assert.equal(audit.combined.advertising,7);assert.equal(audit.combined.netBeforeCost,158);assert.equal(audit.combined.knownCost,40);assert.equal(audit.combined.profit,118);
  for(const key of ['commission','logistics','other','advertising','knownCost','netExpenses'])assert.equal(audit.observed[key]+audit.additional[key],audit.combined[key],key);
  const {audit:omit,...detailEstimate}=estimate;assert.deepEqual(detailEstimate,compact.orders[0].estimate);assert.deepEqual(detail.summary,compact.summary);assert.deepEqual(detail.trend,compact.trend);
});
