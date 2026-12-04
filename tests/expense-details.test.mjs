import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {buildReport} from '../src/accounting.mjs';
import {expenseDetailPage} from '../src/expense-details.mjs';
import {summarizeReport} from '../src/report-response.mjs';
import {createApp} from '../src/server.mjs';

const day='2026-10-01';
const entry=(id,amount,patch={})=>({id,amount,date:day,postingNumber:'p1',category:'other',rawType:'54: Продвижение',currency:'RUB',quantity:null,...patch});
const metadata=(id,orderDate=day)=>({postingNumber:id,orderDate,status:'delivered',products:[{sku:'sku',quantity:1}]});
const entries=[
 entry('sale','100.00',{category:'sale',rawType:'sale_amount',quantity:1,sku:'sku'}),
 entry('ad','-30.00'),entry('credit','5.00'),
 entry('storage','-20.00',{rawType:'79: Временное размещение товара партнерами'}),
 entry('unknown','-2.00',{rawType:'987: 未知平台项目'}),
 entry('settlement','-8.00',{category:'settlement',rawType:'72: Взаимозачет'}),
 entry('store','-10.00',{postingNumber:'',rawType:'52: 订阅服务'}),
];
const report=patch=>buildReport({entries,orders:[metadata('p1')],from:day,to:day,dateBasis:'order',platform:'ozon',settings:{rubPerCny:'8'},...patch});

test('public fee breakdown and detail link exclude order charges with the same type and cash offsets',()=>{
 const r=report({entries:[entry('order-ad',-50),entry('public-ad',-30,{postingNumber:''}),entry('public-return',5,{postingNumber:''}),entry('offset',-100,{postingNumber:'',category:'settlement'})]});
 const details=r.storeFeeDetails;
 assert.equal(details.groups.length,1);
 assert.equal(details.totals.netExpense,r.profitBridge.storeNetExpense);
 const p=expenseDetailPage(r,{scope:'store',group:details.groups[0].key,pageSize:1,page:2});
 assert.equal(p.total,2);assert.equal(p.summary.netExpense,25);assert.equal(p.entries[0].postingNumber,'');
});

test('other ledger details retain exact platform types and reconcile credits, debits and store charges',()=>{
 const r=report(),details=r.expenseDetails;
 assert.equal(details.basis,'actual-ledger');assert.equal(details.totals.netAmount,r.summary.netAccrual);assert.equal(details.totals.netAmount,35);assert.equal(details.totals.outflow,70);assert.equal(details.totals.inflow,105);assert.equal(details.totals.netAmountCny,4.38);
 const other=details.groups.filter(g=>g.category==='other');assert.equal(other.reduce((s,g)=>s+g.netAmount,0),r.summary.other);assert.equal(other.reduce((s,g)=>s+g.netAmount,0),-57);
 const ad=other.find(g=>g.expenseCategory==='advertising');assert.equal(ad.label,'商品推广费');assert.equal(ad.rawType,'54: Продвижение');assert.equal(ad.entryCount,2);assert.equal(ad.outflow,30);assert.equal(ad.inflow,5);assert.equal(ad.netAmount,-25);assert.equal(ad.netExpense,25);assert.equal(ad.netAmountCny,-3.13);
 assert.equal(other.find(g=>g.rawType.startsWith('79')).expenseCategory,'storage');assert.equal(other.find(g=>g.rawType.startsWith('987')).expenseCategory,'other');assert.equal(details.totals.unallocatedCount,1);assert.equal(details.totals.orderCount,1);
 assert.equal(r.orders[0].expenseDetails.totals.netAmount,r.orders[0].netAccrual);assert.equal(r.orders[0].expenseDetails.totals.unallocatedCount,0);assert.equal(r.orders[0].expenseDetails.totals.netAmount,45);
 const small=summarizeReport(r);assert.equal(small.orders[0].expenseDetails,undefined);assert.equal(small.orders[0].expenseGroupCount,5);assert.deepEqual(small.expenseDetails,details);
});

test('drill-down preserves exact order or accrual date filters and unallocated store scope',()=>{
 const extra=entry('later','-7.00',{date:'2026-10-12'}),otherOrder=entry('other-order','-11.00',{postingNumber:'p2'});
 const opts={entries:[...entries,extra,otherOrder],orders:[metadata('p1'),metadata('p2','2026-09-20')]};
 const byOrder=report(opts),page=expenseDetailPage(byOrder,{category:'other'});assert.equal(page.total,6);assert.equal(page.summary.netAmount,-64);assert.ok(page.entries.some(x=>x.id==='later'));assert.ok(!page.entries.some(x=>x.id==='other-order'));
 const accrual=report({...opts,dateBasis:'accrual'});assert.equal(expenseDetailPage(accrual,{category:'other'}).summary.netAmount,-68);
 const searched=report({...opts,search:'not-found'});assert.equal(searched.summary.orderCount,0);const onlyStore=expenseDetailPage(searched,{category:'other'});assert.equal(onlyStore.total,1);assert.equal(onlyStore.entries[0].postingNumber,'');assert.equal(onlyStore.summary.netAmount,-10);
 const status=report({...opts,status:'ready'});assert.equal(status.orders.length,0);assert.equal(expenseDetailPage(status,{category:'other'}).total,1);
});

test('group drill-down is paginated, stable, validated and uses matching filtered aggregates',()=>{
 const input=Array.from({length:121},(_,i)=>entry(String(i).padStart(3,'0'),i%2?'0.01':'-0.03'));
 const r=report({entries:input}),group=r.expenseDetails.groups[0];
 const first=expenseDetailPage(r,{group:group.key,page:'1',pageSize:'100'}),second=expenseDetailPage(r,{group:group.key,page:'2',pageSize:'100'});
 assert.equal(first.total,121);assert.equal(first.entries.length,100);assert.equal(second.entries.length,21);assert.equal(first.totalPages,2);assert.equal(new Set([...first.entries,...second.entries].map(x=>x.id)).size,121);assert.equal(first.summary.netAmount,-1.23);assert.equal(first.group.key,second.group.key);assert.equal(first.entries[0].amountCny,0);
 assert.throws(()=>expenseDetailPage(r,{pageSize:101}),e=>e.status===400);assert.throws(()=>expenseDetailPage(r,{page:0}),e=>e.status===400);assert.throws(()=>expenseDetailPage(r,{group:'anything'}),e=>e.status===400);assert.throws(()=>expenseDetailPage(r,{category:'anything'}),e=>e.status===400);assert.throws(()=>expenseDetailPage(r,{group:'fee-'+ '0'.repeat(32)}),e=>e.status===404);
 assert.throws(()=>expenseDetailPage(r,{group:group.key,category:'sale'}),e=>e.status===404);assert.deepEqual(expenseDetailPage(r,{page:4}).entries,[]);
});

test('WB CNY expense detail preserves statement figures and the booked rate alongside current report FX',()=>{
 const e=entry('wb:12:deliveryService','-35.00',{sourceField:'deliveryService',category:'logistics',originalCurrency:'CNY',originalAmount:'-3.50',sourceAmount:'3.50',fxSource:'default',rubPerCny:10});
 const r=report({platform:'wb',entries:[e],settings:{rubPerCny:12.5}}),details=expenseDetailPage(r,{});
 assert.equal(details.total,1);assert.equal(details.summary.netAmount,-35);
 assert.equal(details.entries[0].amountCny,-2.8);
 for(const field of ['originalCurrency','originalAmount','sourceAmount','fxSource','rubPerCny'])assert.equal(details.entries[0][field],e[field]);
});

test('Yandex detail exposes gross service and points offsets separately without changing actual net amounts',()=>{
 const row=entry('ym','-40.00',{rawType:'YANDEX: 推广费用',financeSource:'united-marketplace-services',sourceSheet:'boost',expenseCategory:'advertising',pointsOffset:'60.00',serviceGrossAmount:'100.00'});
 const r=report({platform:'yandex',entries:[row]});const detail=expenseDetailPage(r,{category:'other'});
 assert.equal(detail.summary.netAmount,-40);assert.equal(detail.entries[0].serviceGrossAmount,100);assert.equal(detail.entries[0].pointsOffset,60);assert.equal(detail.entries[0].serviceGrossAmountCny,12.5);assert.equal(detail.entries[0].financeSource,'united-marketplace-services');assert.equal(detail.entries[0].sourceSheet,'boost');
 assert.equal(r.summary.other,-40);assert.equal(r.expenseDetails.groups[0].netAmount,-40);
});

test('empty details never manufacture actual ledger lines or mix pending estimates into actual groups',()=>{
 const r=report({entries:[]});assert.equal(r.expenseDetails.groups.length,0);assert.equal(r.expenseDetails.totals.entryCount,0);assert.equal(r.summary.sales,null);assert.equal(r.orders[0].expenseDetails.groups.length,0);assert.equal(expenseDetailPage(r).total,0);
 assert.ok(!JSON.stringify(r).includes('_cents'));assert.ok(!JSON.stringify(summarizeReport(r)).includes('selectedEntries'));
});

test('refund debits and positive reversals reconcile across order, summary, currency and trend without a second profit deduction',()=>{
 const input=[entry('sale',100,{category:'sale',sku:'sku',quantity:1}),entry('refund',-30,{category:'refund',rawType:'refund'}),entry('reversal',5,{category:'refund',rawType:'refund correction'}),entry('negative-sale',-10,{category:'sale',rawType:'sale reversal'}),entry('store-refund',-8,{category:'refund',postingNumber:'',rawType:'unallocated refund'})];
 const r=report({entries:input,settings:{rubPerCny:10}}),s=r.summary,o=r.orders[0],d=r.trend[0];
 assert.equal(s.refunds,-43);assert.equal(s.refundAmount,48);assert.equal(s.refundReversal,5);assert.equal(s.refundNet,43);assert.equal(s.refundEntryCount,4);assert.equal(s.refundReversalEntryCount,1);assert.equal(s.provisionalProfit,57);
 assert.equal(r.cnySummary.refunds,-4.3);assert.equal(r.cnySummary.refundAmount,4.8);assert.equal(r.cnySummary.refundReversal,0.5);assert.equal(r.cnySummary.refundNet,4.3);assert.equal(r.cnySummary.profit,5.7);
 assert.equal(o.refunds,-35);assert.equal(o.refundAmount,40);assert.equal(o.refundReversal,5);assert.equal(o.refundNet,35);assert.equal(o.refundAmountCny,4);assert.equal(o.refundsCny,-3.5);assert.equal(o.profit,65);
 assert.equal(d.refunds,-43);assert.equal(d.refundAmount,48);assert.equal(d.refundReversal,5);assert.equal(d.refundNet,43);assert.equal(d.refundsCny,-4.3);assert.equal(d.refundAmountCny,4.8);assert.equal(d.profit,57);
 const detail=expenseDetailPage(r,{category:'refund'});assert.equal(detail.summary.outflow,s.refundAmount);assert.equal(detail.summary.inflow,s.refundReversal);assert.equal(detail.summary.netAmount,s.refunds);assert.equal(detail.total,4);
 const onlyCredit=report({entries:[entry('credit',9,{category:'refund'})]});assert.equal(onlyCredit.summary.refundAmount,0);assert.equal(onlyCredit.summary.refundReversal,9);assert.equal(onlyCredit.summary.refundNet,-9);assert.equal(onlyCredit.summary.refunds,9);assert.equal(onlyCredit.trend[0].refundAmount,0);
 const pending=report({entries:[]});assert.equal(pending.summary.refundAmount,null);assert.equal(pending.cnySummary.refundAmount,null);assert.equal(pending.orders[0].refundAmount,null);assert.equal(pending.trend[0].refundAmount,null);assert.equal(pending.summary.refundEntryCount,0);
});

test('refund date and search filters match selected financial evidence including period store refunds',()=>{
 const input=[entry('sale',100,{category:'sale',sku:'sku',quantity:1}),entry('later-refund',-30,{category:'refund',date:'2026-10-12'}),entry('store-refund',-8,{category:'refund',postingNumber:''})];
 const ordered=report({entries:input}),accrued=report({entries:input,dateBasis:'accrual'}),searched=report({entries:input,search:'not-found'});
 assert.equal(ordered.summary.refundAmount,38);assert.equal(accrued.summary.refundAmount,8);assert.equal(searched.summary.refundAmount,8);
 assert.equal(ordered.trend[0].refundAmount,38);assert.equal(accrued.trend[0].refundAmount,8);assert.equal(searched.trend[0].refundAmount,8);
 assert.equal(expenseDetailPage(ordered,{category:'refund'}).summary.outflow,38);assert.equal(expenseDetailPage(accrued,{category:'refund'}).summary.outflow,8);
});

test('HTTP fee drill-down matches report totals and rejects invalid groups without extra source access',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'ledger-expense-details-')),app=await createApp({dataDir:dir});
 t.after(async()=>{await app.close();await rm(dir,{recursive:true,force:true});});
 app.store.set('mode','live');app.store.replaceRange('live',day,day,entries);app.store.saveOrders('live',[metadata('p1')]);
 await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
 const get=async path=>{const r=await fetch('http://127.0.0.1:'+app.server.address().port+path);return {status:r.status,data:await r.json()};};
 const query='from='+day+'&to='+day+'&dateBasis=order';
 const r=await get('/api/report?'+query+'&detail=summary'),other=await get('/api/expense-detail?'+query+'&category=other&pageSize=2');
 assert.equal(other.status,200);assert.equal(other.data.summary.netAmount,r.data.summary.other);assert.equal(other.data.entries.length,2);assert.equal(other.data.total,5);assert.equal(r.data.orders[0].expenseDetails,undefined);
 const group=r.data.expenseDetails.groups.find(g=>g.category==='other').key;
 assert.equal((await get('/api/expense-detail?'+query+'&group='+group)).status,200);
 assert.equal((await get('/api/expense-detail?from=2026-10-02&to=2026-10-02&dateBasis=order&group='+group)).status,404);
 assert.equal((await get('/api/expense-detail?'+query+'&pageSize=101')).status,400);
 const detail=await get('/api/order-detail?'+query+'&postingNumber=p1');assert.equal(detail.data.order.expenseDetails.totals.netAmount,detail.data.order.netAccrual);assert.equal(detail.data.order.entries.find(row=>row.id==='ad').label,'商品推广费');assert.equal(detail.data.order.entries.find(row=>row.id==='credit').directionLabel,'费用返还或正向调整');assert.equal(detail.data.order.entries.find(row=>row.id==='unknown').knownMeaning,false);
});
