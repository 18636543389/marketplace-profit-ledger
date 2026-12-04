import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {buildReport} from '../src/accounting.mjs';
import {buildOrderReconciliation} from '../src/order-reconciliation.mjs';

const source=readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
function ui(estimate){
 const elements=new Map(),element=key=>{if(!elements.has(key))elements.set(key,{value:'',innerHTML:'',dataset:{},addEventListener(){},querySelector:element,querySelectorAll:()=>[],classList:{add(){},remove(){},toggle(){}},setAttribute(){},removeAttribute(){}});return elements.get(key);};
 const context=vm.createContext({console,URL,URLSearchParams,Intl,Date,Map,Set,WeakMap,setTimeout,clearTimeout,setInterval,clearInterval,document:{querySelector:element,querySelectorAll:()=>[],addEventListener(){}},window:{addEventListener(){}},location:{pathname:'/',hash:'',origin:'http://localhost'},localStorage:{getItem:()=>null,setItem(){}},estimate});
 vm.runInContext(source.slice(0,source.lastIndexOf('init();')),context);
 return vm.runInContext('orderEstimateAuditView(estimate)',context);
}
function fixture({missingFee=false,missingQuantity=false}={}){
 const orders=[],entries=[];
 const add=(posting,date,category,amount,extra={})=>entries.push({id:posting+'-'+entries.length,postingNumber:posting,date,category,amount,currency:'RUB',deliverySchema:'FBS',...extra});
 if(!missingFee)for(const date of ['2026-10-01','2026-10-02','2026-10-03']){
  const id='history-'+date;orders.push({postingNumber:id,orderDate:date,status:'delivered',deliverySchema:'FBS',products:[{sku:'A',quantity:3,orderSales:'100'}]});
  add(id,date,'sale',100,{sku:'A',quantity:3,quantitySource:'finance'});add(id,date,'commission',10*-1);add(id,date,'logistics',-3);add(id,date,'other',-2);
 }
 const day='2026-10-10';orders.push({postingNumber:'pending',orderDate:day,status:'awaiting_deliver',deliverySchema:'FBS',products:[{sku:'A',offerId:'<offer>',name:'<name>',quantity:missingQuantity?null:6,orderSales:'200'}]});
 add('pending',day,'commission',-25);add('pending',day,'logistics',-2);add('pending',day,'other',2);add('pending',day,'other',-3,{expenseCategory:'advertising'});
 return buildReport({from:day,to:day,dateBasis:'order',platform:'ozon',rubPerCny:10,entries,orders,costs:[{sku:'A',unitCost:1,currency:'CNY',effectiveFrom:'2026-01-01'}],forecastDetailPostingNumber:'pending'});
}
test('real detailed audit renders original CNY costs and exact observed, additional and combined fees',()=>{
 const report=fixture(),estimate=report.orders.find(order=>order.postingNumber==='pending').estimate,audit=estimate.audit,html=ui(estimate);
 assert.equal(estimate.available,true);assert.equal(audit.products[0].cost.currency,'CNY');assert.equal(audit.products[0].cost.unitCost,1);
 assert.equal(audit.observed.commission,25);assert.equal(audit.additional.commission,0);assert.equal(audit.combined.commission,25);
 assert.equal(audit.observed.logistics,2);assert.equal(audit.additional.logistics,4);assert.equal(audit.combined.logistics,6);
 assert.equal(audit.observed.other,-2);assert.equal(audit.additional.other,6);assert.equal(audit.combined.other,4);
 assert.equal(audit.additional.advertising,0);assert.equal(audit.combined.advertising,3);assert.equal(audit.combined.knownCost,60);assert.equal(audit.combined.netExpenses,98);assert.equal(audit.combined.profit,102);
 for(const field of ['commission','logistics','other','advertising','knownCost','netExpenses'])assert.equal(audit.observed[field]+audit.additional[field],audit.combined[field],field);
 for(const value of ['¥ 1.00 / 件','₽ -2.00','₽ 6.00','₽ 60.00','₽ 98.00','¥ 9.80','2026-01-01','同履约方式、同 SKU','3 单'])assert.ok(html.includes(value),value);
 assert.match(html,/&lt;offer&gt;|&lt;name&gt;/);assert.doesNotMatch(html,/<offer>|<name>/);
 const data=buildOrderReconciliation(report),row=data.rows.find(row=>row.postingNumber==='pending');assert.equal(row.basis,'estimate');assert.equal(row.receivable,estimate.netBeforeCost);assert.equal(row.totalExpense,audit.combined.netExpenses);assert.equal(row.profit,audit.combined.profit);assert.equal(row.goodsCost,audit.combined.knownCost);
});
test('unknown complete totals stay blank while real observed fees remain visible',()=>{
 for(const input of [{missingQuantity:true},{missingFee:true,missingQuantity:true}]){
  const report=fixture(input),estimate=report.orders.find(order=>order.postingNumber==='pending').estimate,audit=estimate.audit,html=ui(estimate);
  assert.equal(estimate.available,false);assert.equal(audit.additional,undefined);assert.equal(audit.combined,undefined);
  assert.match(html,/缺少可靠历史费用样本/);assert.match(html,/₽ 25.00/);assert.match(html,/₽ -2.00/);
  const rows=[...html.matchAll(/<tr><td>(佣金|物流|其他费用|本单广告|货物成本|总花费（含成本）)<\/td>(.*?)<\/tr>/gs)];assert.equal(rows.length,6);
  for(const [,label,cells] of rows){const amounts=[...cells.matchAll(/<td class="num">(.*?)<\/td>/gs)].map(match=>match[1]);assert.equal(amounts.length,3);for(const empty of amounts.slice(1)){assert.doesNotMatch(empty,/₽ 0.00|¥ 0.00/,label);assert.match(empty,/—/,label);}}
  const data=buildOrderReconciliation(report),row=data.rows.find(row=>row.postingNumber==='pending');assert.equal(row.available,false);assert.equal(row.profit,null);assert.equal(data.totals.profit,null);
 }
});

test('order-specific posted commission and logistics support a provisional estimate without older orders',()=>{
 const report=fixture({missingFee:true});
 const order=report.orders.find(row=>row.postingNumber==='pending');
 assert.equal(order.estimate.method,'order-posted-fees');
 const html=ui(order.estimate);assert.match(html,/本单已取得的佣金与物流费用/);
 assert.deepEqual([order.estimate.sales,order.estimate.netExpenses,order.estimate.profit],[200,88,112]);
 assert.equal(buildOrderReconciliation(report).rows[0].profit,112);
});
