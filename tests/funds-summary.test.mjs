import test from 'node:test';
import assert from 'node:assert/strict';
import { buildShopFunds, aggregateShopFunds } from '../src/funds-summary.mjs';
import { buildReport } from '../src/accounting.mjs';

const from = '2026-11-01', to = '2026-11-03', asOf = '2026-11-04T06:00:00Z';
const base = { from, to, asOf, orderAsOf: asOf, financeCoverage: { complete: true }, orderCoverage: { complete: true },
  report: { dateBasis: 'order', platform: 'ozon', orders: [], summary: {}, cnySummary: { rate: 10 } } };
const payout = (id, date, amount, currency='RUB') => ({ id, date, amount, currency, source: 'platform' });
const entry = (id, date, category, amount) => ({ id, date, category, amount, currency:'RUB' });
const order = (postingNumber, estimate, orderStatus='delivered') => ({ postingNumber, orderDate: from, orderStatus, estimate, entries: [] });
const evidence = (fields={}) => ({ coverage:[{from,to}], withdrawals:[], observedAt:asOf, ...fields });

test('booked uses dated unique operating entries across order dates and excludes transfers and cost', () => {
  const sale = entry('sale', from, 'sale', 100);
  const { booked } = buildShopFunds({ ...base, entries:[sale, sale, entry('fee', to, 'other', -15.05),
    entry('refund', from, 'refund', -10), entry('offset', from, 'settlement', 77), entry('old', '2026-10-30','sale',20)] });
  assert.equal(booked.rub,74.95);
  assert.equal(booked.cny,7.5);
  assert.equal(booked.status,'complete');
  assert.equal(booked.asOf,asOf);
  assert.equal(buildShopFunds({...base,report:{...base.report,financeComplete:false},entries:[sale]}).booked.status,'partial');
});

test('pending uses separate order-date report, excludes returns and finalized sales and counts missing evidence', () => {
  const estimate={available:true,netBeforeCost:130.65,knownCost:50,profit:80.65};
  const first=order('p',estimate);
  const orders=[first,first,order('cancel',estimate,'cancelled'),{...order('late',estimate),orderDate:'2026-11-04'},
    {...order('posted',estimate),entries:[entry('s',from,'sale',130)]}];
  const args={...base,report:{...base.report,dateBasis:'accrual'},orderReport:{...base.report,orders}};
  const funds = buildShopFunds(args);
  assert.equal(funds.pending.rub,130.65);assert.equal(funds.pending.cny,13.07);
  assert.equal(funds.pending.status,'estimated');
  orders.push(order('unknown',{available:false}));
  assert.equal(buildShopFunds(args).pending.status,'partial');
  assert.equal(buildShopFunds({...base,orderCoverage:{complete:false}}).pending.rub,null);
  assert.equal(buildShopFunds(base).pending.rub,0);
});

test('withdrawn uses supported currency, payout date or full period, no order payment register as cash', () => {
  const item=payout('p',from,11,'CNY');
  const result=buildShopFunds({...base,platform:'yandex',paymentRegister:[{state:'settled',amount:9999}],fundEvidence:evidence({
    withdrawals:[item,item,payout('old','2026-10-31',500),{...payout('period',null,15),periodFrom:from,periodTo:to}]})});
  assert.equal(result.withdrawn.rub,125);assert.equal(result.withdrawn.cny,12.5);assert.equal(result.withdrawn.status,'complete');
  const partial=buildShopFunds({...base,fundEvidence:evidence({withdrawals:[item,
    {...payout('month',null,999),periodFrom:'2026-10-31',periodTo:to},payout('foreign',to,100,'USD')]})});
  assert.equal(partial.withdrawn.rub,110);assert.equal(partial.withdrawn.status,'partial');
  assert.equal(buildShopFunds({...base,platform:'yandex',paymentRegister:[{}]}).withdrawn.rub,null);
  assert.equal(buildShopFunds({...base,fundEvidence:evidence()}).withdrawn.rub,0);
  const knownDay=buildShopFunds({...base,fundEvidence:evidence({coverage:[{from,to:from,source:'daily payout'}]})}).withdrawn;
  assert.equal(knownDay.rub,0);assert.equal(knownDay.status,'partial');assert.match(knownDay.note,/2026-11-01.*2026-11-01/);
  assert.equal(buildShopFunds({...base,fundEvidence:evidence({coverage:[{from:'2026-10-31',to:'2026-10-31'}]})}).withdrawn.rub,null);
});

test('Yandex fee-first orders expose only the remaining net receivable even if profit costs have not been filled', () => {
  const postingNumber='fee-first', platform='yandex', orderSalesSource='yandex.united-orders.sumBillingPriceOfItems';
  const entries=['commission','logistics'].map((category,i)=>({...entry(category,from,category,-(i+1)),postingNumber,
    financeSource:'united-marketplace-services',serviceGrossAmount:String((i+1)*10)}));
  const orders=[{postingNumber,orderDate:from,status:'DELIVERED',products:[{sku:'a',quantity:1}]}];
  const snapshot={postingNumber,platform,source:'yandex-united-orders-v1',currency:'RUB',sourceFrom:from,sourceTo:to,
    observedAt:asOf,orderSales:'100.00',orderSalesSource,cashRevenue:'0.00',refunds:'0.00',creditedPoints:'0.00',pendingPoints:'0.00',netServiceFees:'3.00'};
  const report=buildReport({from,to,dateBasis:'order',platform,entries,orders,orderFinanceSnapshots:[snapshot]});
  const funds=buildShopFunds({...base,report,entries});
  assert.equal(funds.booked.rub,-3);
  assert.equal(funds.pending.rub,73);
  assert.equal(funds.booked.rub+funds.pending.rub,70);
  assert.equal(funds.pending.status,'estimated');
});

test('balance is a timestamped platform snapshot, and partial multi-shop sums keep each shop currency conversion', () => {
  const shop=(amount,currency,fx,more={})=>buildShopFunds({...base,rubPerCny:fx,fundEvidence:evidence({
    balance:{amount,currency,asOf,source:'platform'},...more})});
  const rub=shop(10,'RUB',4),cny=shop(5,'CNY',8,{lastError:'retry'});
  const debt=shop(-13099,'CNY',10);
  assert.equal(debt.withdrawable.cny,0);
  assert.match(debt.withdrawable.note,/-13099 CNY/);
  assert.equal(aggregateShopFunds([debt,cny]).withdrawable.cny,5);
  const unavailable=buildShopFunds({...base,fundEvidence:evidence({balance:{amount:10,currency:'USD',asOf}})});
  assert.equal(rub.withdrawable.cny,2.5);assert.equal(cny.withdrawable.rub,40);assert.equal(cny.withdrawable.status,'partial');
  const total=aggregateShopFunds([rub,cny,unavailable]);
  assert.equal(total.withdrawable.rub,50);assert.equal(total.withdrawable.cny,7.5);
  assert.equal(total.withdrawable.status,'partial');assert.match(total.withdrawable.note,/2 \/ 3/);
  assert.equal(aggregateShopFunds([unavailable]).withdrawable.rub,null);
});

test('duplicate links to the same platform account combine disjoint coverage and count each payout and balance only once', () => {
  const first=payout('P-1',from,100),second=payout('P-2',to,35);
  const shared={scopeId:'same-account',balance:{amount:20,currency:'RUB',asOf,source:'platform'}};
  const a=buildShopFunds({...base,entries:[entry('a',from,'sale',20)],fundEvidence:evidence({...shared,withdrawals:[first],coverage:[{from,to:'2026-11-02'}]})});
  const b=buildShopFunds({...base,entries:[entry('b',from,'sale',40)],fundEvidence:evidence({...shared,withdrawals:[first,second],coverage:[{from:to,to}]})});
  const total=aggregateShopFunds([a,b]);
  assert.equal(total.withdrawn.rub,135);assert.equal(total.withdrawn.status,'complete');
  assert.equal(total.booked.rub,60);
  assert.equal(total.withdrawable.rub,20);assert.match(total.withdrawable.note,/去重/);
  const conflict=buildShopFunds({...base,fundEvidence:evidence({...shared,withdrawals:[payout('P-1',from,999)]})});
  assert.equal(aggregateShopFunds([a,conflict]).withdrawn.rub,null);
});
