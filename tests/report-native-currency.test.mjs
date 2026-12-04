import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createApp} from '../src/server.mjs';
import {asYuan,yuanReportInput} from '../src/report-currency.mjs';
import {backupSheets} from '../src/xlsx-backup.mjs';

const date='2026-11-01',postingNumber='p1';
test('native cross-border ledger, orders, CNY portfolio, funds and backup agree after changing the shop rate',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'ledger-native-currency-'));
  const app=await createApp({dataDir:dir,platform:'ozon'});
  t.after(async()=>{await app.close();await rm(dir,{recursive:true,force:true});});
  const settings={platform:'ozon',ozonOfficialMarket:'cn',rubPerCny:8};
  const native={originalAmount:12.5,originalCurrency:'CNY',rubPerCny:8,fxSource:'configured'};
  const sale={id:'s',date,postingNumber,sku:'sku1',category:'sale',amount:100,currency:'RUB',quantity:1,...native};
  const fee={id:'f',date,postingNumber,sku:'sku1',category:'commission',amount:-16,currency:'RUB'};
  const order={postingNumber,orderDate:date,status:'delivered',deliverySchema:'FBS',products:[{sku:'sku1',quantity:1,orderSales:100,...native}]};
  app.store.set('mode','live');app.store.set('settings',settings);
  app.store.replaceRange('live',date,date,[sale,fee]);app.store.saveOrders('live',[order]);
  app.store.cost('live',{sku:'sku1',effectiveFrom:date,currency:'CNY',unitCost:3});
  app.store.set('settings',{...settings,rubPerCny:20});
  app.store.replaceRange('live',date,date,[sale,fee]);app.store.saveOrders('live',[order]);
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  const url=new URL('/api/report?dateBasis=order&from='+date+'&to='+date+'&currency=shop','http://127.0.0.1:'+app.server.address().port);
  const res=await fetch(url);assert.equal(res.status,200);
  const data=await res.json(),r=data.orders[0];
  assert.equal(data.expenseDetails.currency,'CNY');
  assert.match(data.warnings.join(' '),/期间未分配店铺收支 0.00 CNY/);
  const detail=await fetch(new URL('/api/expense-detail'+url.search,url));
  assert.equal(detail.status,200);
  const fees=await detail.json();
  assert.equal(fees.currency,'CNY');
  assert.ok(fees.entries.every(row=>row.currency==='CNY'));
  assert.equal(data.shopRubPerCny,20);assert.equal(data.displayCurrency,'CNY');
  assert.equal(r.sales,12.5);assert.equal(r.commission,-2);assert.equal(r.knownCost,3);assert.equal(r.profit,7.5);
  assert.equal(data.funds.booked.cny,10.5);
  const portfolio=app.reportLive(url);assert.equal(portfolio.displayCurrency,'RUB');
  assert.equal(portfolio.summary.sales,100);assert.equal(portfolio.cnySummary.sales,12.5);
  assert.equal(portfolio.profitBridge.total.profitCny,7.5);assert.equal(portfolio.funds.booked.cny,10.5);
  const book=backupSheets({snapshot:app.store.backup(),platform:'ozon'});
  assert.equal(book.find(s=>s.name==='人民币流水').rows.find(r=>r[0]==='f')[4],-2);
  assert.equal(book.find(s=>s.name==='人民币账单').rows[0].at(-1),7.5);
});

test('native Yandex snapshot handles mixed original currencies and an administrator amount correction',()=>{
  const source={originalCurrency:'CNY',originalAmount:'10.52',rubPerCny:9.1};
  const snapshot={cashRevenue:105.73,refunds:-20,netServiceFees:9.1,netServiceMoney:{...source,originalAmount:1},
    sourcePayments:[{field:'buyerPaymentAmount',amount:95.73,sku:'A',...source}],items:[{sku:'A',cashRevenue:105.73,refunds:-20}]};
  const native=yuanReportInput({platform:'yandex',settings:{rubPerCny:10},orderFinanceSnapshots:[{...snapshot,ledgerRubPerCny:10}]});
  assert.equal(native.orderFinanceSnapshots[0].cashRevenue,11.52);assert.equal(native.orderFinanceSnapshots[0].refunds,-2);
  assert.equal(native.orderFinanceSnapshots[0].items[0].cashRevenue,11.52);assert.equal(native.orderFinanceSnapshots[0].netServiceFees,1);
  assert.equal(asYuan(91,{...source,manualCorrection:{fields:['amount']}},20),10);
});
