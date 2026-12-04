import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
const source=readFileSync(new URL('../public/reconciliation.js',import.meta.url),'utf8').replace('export function ','function ');
const tick=()=>new Promise(resolve=>setImmediate(resolve));
function fixture(){
 const elements=new Map(),requests=[],exports=[],opened=[],context={shopId:'one',shopName:'第一店',from:'2026-11-01',to:'2026-11-26',dateBasis:'order',rubPerCny:10,revision:1};
 const element=selector=>{if(!elements.has(selector))elements.set(selector,{innerHTML:'',value:'',dataset:{},elements:{},events:new Map(),addEventListener(name,callback){this.events.set(name,callback);},querySelector:element,querySelectorAll:()=>[]});return elements.get(selector);};
 const root=element('root'),sandbox=vm.createContext({console,URLSearchParams,AbortController,setTimeout,clearTimeout,root,getContext:()=>context,patchResults:(target,html)=>{target.innerHTML=html;},api:(path,method,body,shopId,options)=>new Promise((resolve,reject)=>requests.push({path,method,body,shopId,options,resolve,reject})),onOrder:value=>opened.push(value),onExport:async(...args)=>exports.push(args)});
 vm.runInContext(source+'\nglobalThis.reconciliation=createReconciliation({api,getContext,onOrder,onExport,patchResults});',sandbox);
 return {root,requests,exports,opened,context,element,run:code=>vm.runInContext(code,sandbox)};
}
const response={from:'2026-11-01',to:'2026-11-26',page:1,pageSize:50,total:2,totalPages:1,rubPerCny:10,totals:{totalCount:2,availableCount:1,estimatedCount:1,unavailableCount:1,revenue:100,revenueCny:10,receivable:80,receivableCny:8,goodsCost:20,goodsCostCny:2,profit:60,profitCny:6},storeFees:{expenses:30,expensesCny:3,income:5,incomeCny:.5,net:25,netCny:2.5},notes:['公共费用不分摊'],rows:[{postingNumber:'one-1',basis:'estimate',available:true,method:'历史样本',sampleCount:3,missingCostSkus:['<sku>'],revenue:100,revenueCny:10,receivable:80,receivableCny:8,profit:60,profitCny:6},{postingNumber:'one-2',basis:'unavailable',available:false,method:'费用缺失',revenue:999,profit:999}]};
test('operating profit for the entire matched cohort appears before complete-amount subtotal',async()=>{
 const f=fixture(),mounted=f.run('reconciliation.mount(root)');
 f.requests[0].resolve({...response,operatingSummary:{orderCount:2,reviewCount:1,basisFilter:'actual',profit:57.31,profitCny:5.73}});
 await mounted;
 const html=f.root.innerHTML;
 assert.ok(html.indexOf('全部未取消订单 · 经营汇总')<html.indexOf('完整核对订单小计'));
 assert.match(html,/待完整核对 1 单/);
 assert.match(html,/57\.31<\/strong>/);assert.match(html,/60\.00<\/strong>/);
 assert.match(html,/类型筛选仅影响下方小计与明细/);
});
test('reconciliation scopes dates and shop, shows estimates, unknowns and unallocated store fees separately',async()=>{
 const f=fixture(),mounted=f.run('reconciliation.mount(root)');assert.equal(f.requests[0].shopId,'one');
 const query=new URL(f.requests[0].path,'http://localhost').searchParams;assert.equal(query.get('from'),'2026-11-01');assert.equal(query.get('dateBasis'),'order');assert.equal(query.get('pageSize'),'50');
 f.requests[0].resolve(response);await mounted;
 assert.match(f.root.innerHTML,/预估/);assert.match(f.root.innerHTML,/待完整核对/);assert.match(f.root.innerHTML,/净收款 · 未扣货物成本/);assert.match(f.root.innerHTML,/利润 · 已扣货物成本/);assert.match(f.root.innerHTML,/店铺公共费用单独核对/);assert.match(f.root.innerHTML,/¥ 8.00/);assert.match(f.root.innerHTML,/&lt;sku&gt;/);assert.doesNotMatch(f.root.innerHTML,/<sku>|999.00/);
 await f.element('#reconcile-export').events.get('click')();assert.equal(f.exports.length,1);assert.equal(f.exports[0][1],'one');assert.match(f.exports[0][0],/format=xlsx/);
});
test('reconciliation filtering passes basis and search; switching shops ignores old data',async()=>{
 const f=fixture(),mounted=f.run('reconciliation.mount(root)');f.requests[0].resolve(response);await mounted;
 const form=f.element('#reconcile-filter');form.elements={search:{value:' one-2 '},status:{value:'unavailable'}};form.events.get('submit')({preventDefault(){},currentTarget:form});
 const query=new URL(f.requests[1].path,'http://localhost').searchParams;assert.equal(query.get('search'),'one-2');assert.equal(query.get('status'),'unavailable');
 f.context.shopId='two';f.context.shopName='第二店';const next=f.run('reconciliation.mount(root)');assert.equal(f.requests[1].options.signal.aborted,true);assert.equal(f.requests[2].shopId,'two');assert.equal(new URL(f.requests[2].path,'http://localhost').searchParams.get('search'),'');
 f.requests[1].resolve({...response,notes:['OLD-SHOP-PRIVATE']});await tick();assert.doesNotMatch(f.root.innerHTML,/OLD-SHOP-PRIVATE/);
 f.requests[2].resolve({...response,notes:['第二店已核对']});await next;assert.match(f.root.innerHTML,/第二店已核对/);
 const refresh=f.element('#reconcile-refresh').events.get('click')();const before=f.root.innerHTML;f.run('reconciliation.reset()');f.requests[3].resolve({...response,notes:['AFTER-LOGOUT']});await tick();assert.equal(f.root.innerHTML,before);assert.doesNotMatch(f.root.innerHTML,/AFTER-LOGOUT/);
});
test('daily Ozon drilldown displays operating sales and known profit ahead of full settlement amounts',async()=>{
 const f=fixture();f.context.platform='ozon';
 const mounted=f.run('reconciliation.mount(root)');
 f.requests[0].resolve({...response,rows:[{...response.rows[1],operatingAmounts:{effectiveSales:130,effectiveSalesCny:13,income:null,incomeCny:null,profit:-9,profitCny:-.9},operatingNote:'部分流水待核'}]});await mounted;
 const html=f.root.innerHTML,header=html.slice(html.indexOf('订单 / 日期'),html.indexOf('</thead>'));
 assert.ok(header.indexOf('有效订单销售额')<header.indexOf('核对依据'));
 assert.ok(header.indexOf('订单利润（含预估）')<header.indexOf('核对依据'));
 assert.match(html,/130\.00<\/strong><span class="cell-secondary">¥ 13\.00/);
 assert.match(html,/-9\.00<\/strong><span class="cell-secondary">¥ -0\.90/);
 assert.match(html,/部分流水待核/);
 assert.doesNotMatch(html,/999\.00/);
});

for(const [platform,currency] of [['wb','CNY'],['yandex','RUB']]){
 test(platform+' order-date reconciliation shows known operating income, expenses and profit while settlement is incomplete',async()=>{
  const f=fixture();f.context.platform=platform;
  const mounting=f.run('reconciliation.mount(root)');
  f.requests[0].resolve({...response,displayCurrency:currency,rows:[{...response.rows[1],
   operatingAmounts:{income:119,incomeCny:11.9,profit:23,profitCny:2.3,profitPartial:true},
   knownExpenseReference:{netExpenses:96,netExpensesCny:9.6},operatingNote:'已计收入和已知支出，平台费用待补'}]});
  await mounting;
  const row=f.root.innerHTML.split('<tr data-reconcile-key="one-2">')[1].split('</tr>')[0];
  assert.match(row,/已知费用小计（含成本）/);
  for(const value of ['119.00','96.00','23.00'])assert.ok(row.includes(value));
  if(currency==='RUB')assert.match(row,/¥ 9.60/);
  assert.doesNotMatch(f.root.innerHTML,/平台补贴|有效订单销售额|999\.00/);
 });
}

test('reconciliation order opens the selected posting without interpreting an estimate as actual',async()=>{
 const f=fixture(),button=f.element('order-button');button.dataset.reconcileOrder='one-1';f.root.querySelectorAll=selector=>selector==='[data-reconcile-order]'?[button]:[];
 const mounted=f.run('reconciliation.mount(root)');f.requests[0].resolve(response);await mounted;button.events.get('click')();assert.deepEqual(f.opened,['one-1']);
});
test('recorded orders describe ledger evidence while estimated orders explain their sample method',async()=>{
 const f=fixture(),mounted=f.run('reconciliation.mount(root)');
 f.requests[0].resolve({...response,rows:[{...response.rows[0],basis:'actual',method:null,profitEstimated:true},{...response.rows[0],postingNumber:'sampled',method:'sku-history'}]});await mounted;
 assert.match(f.root.innerHTML,/本订单已登记流水/);assert.match(f.root.innerHTML,/同 SKU 更早订单的费用样本/);assert.match(f.root.innerHTML,/利润含暂估 \/ 待完善/);assert.doesNotMatch(f.root.innerHTML,/依据待核|>sku-history</);
});
test('background refresh updates only results, preserves unapplied search and retries failed checks',async()=>{
 const f=fixture(),first=f.run('reconciliation.mount(root)');f.requests[0].resolve(response);await first;
 const initial=f.root.innerHTML,form=f.element('#reconcile-filter'),results=f.element('#reconcile-results');
 form.elements={search:{value:'draft'},status:{value:'estimate'}};
 const oldResult=results.innerHTML;
 f.context.revision++;
 const pending=f.run('reconciliation.refresh()');
 assert.equal(f.root.innerHTML,initial);
 f.requests[1].reject(new Error('disconnected'));assert.equal(await pending,false);
 assert.equal(results.innerHTML,oldResult);
 const retry=f.run('reconciliation.refresh()');
 assert.equal(new URL(f.requests[2].path,'http://localhost').searchParams.get('search'),'');
 f.requests[2].resolve({...response,total:12,notes:['updated live']});assert.equal(await retry,true);
 assert.match(results.innerHTML,/updated live/);assert.match(results.innerHTML,/data-reconcile-key="one-1"/);
 assert.equal(form.elements.search.value,'draft');assert.equal(form.elements.status.value,'estimate');
 assert.equal(f.root.innerHTML,initial);
});
