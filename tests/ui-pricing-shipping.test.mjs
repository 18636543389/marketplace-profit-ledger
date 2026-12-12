import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {platformExpenseQuote} from '../public/platform-expenses.js';
import {calculatePricing} from '../public/pricing-engine.js';

const source=readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
function fixture() {
  const pending=[],timers=new Map(),nodes=new Map();
  let sequence=0;
  let now=Date.now();
  class Clock extends Date {static now(){return now;}}
  function node(selector) {
    if(!nodes.has(selector)) nodes.set(selector,{dataset:{},addEventListener(){},querySelector:node,querySelectorAll:()=>[],setAttribute(){},classList:{toggle(){},add(){},remove(){}}});
    return nodes.get(selector);
  }
  const context=vm.createContext({
    console,URL,URLSearchParams,Intl,Date:Clock,Map,Set,WeakMap,platformExpenseQuote,calculatePricing,
    setTimeout:(f,delay)=>{const id=++sequence;timers.set(id,{f,delay});return id;},clearTimeout:id=>timers.delete(id),
    setInterval:()=>1,clearInterval(){},
    document:{querySelector:node,querySelectorAll:()=>[],addEventListener(){}},window:{addEventListener(){}},
    location:{origin:'http://localhost',hash:'',pathname:'/'},localStorage:{getItem:()=>null,setItem(){}},
    request:(path,method,body,shop)=>new Promise(resolve=>pending.push({path,shop,resolve})),
  });
  const run=code=>vm.runInContext(code,context);
  run(source.slice(0,source.lastIndexOf('init();')));
  run(`authState.user={id:'account'};state.activeShopId='ozon-store';state.view='pricing';state.data={connected:true,mode:'live',shop:{id:'ozon-store',platform:'ozon'}};globalThis.d=pricingDraft();Object.assign(d.input,{sku:'101',fulfillment:'FBS'});d.shippingPreference='auto';api=request;updatePricingResult=()=>{};`);
  const flush=()=>{const entry=[...timers.values()].find(t=>t.delay===450);assert.ok(entry);return entry.f();};
  function fire(id){const timer=timers.get(id);assert.ok(timer);timers.delete(id);now+=timer.delay;timer.f();}
  return {run,pending,flush,fire,timers};
}
test('Ozon new item queries public matrix without credentials only after price band and dimensions are supplied',async()=>{
  const f=fixture();
  f.run("state.data.connected=false;d.input.sku='';d.input.shipping={mode:'off',lengthCm:'20',widthCm:'10',heightCm:'5'};queueShippingLookup(d)");
  assert.match(f.run('pricingShippingIssue(d)'),/成交价档/);assert.equal(f.pending.length,0);
  f.run("d.input.shipping.priceBand='low';queueShippingLookup(d)");f.flush();
  const u=new URL(f.pending[0].path,'http://localhost');assert.equal(u.pathname,'/api/pricing/ozon-route');assert.equal(u.searchParams.get('priceBand'),'low');assert.equal(u.searchParams.get('lengthCm'),'20');assert.equal(u.searchParams.has('sku'),false);assert.equal(f.pending[0].shop,null);
  f.pending[0].resolve({shipping:{mode:'ozon-route',fulfillment:'FBS',baseRub:'85',source:'平台运价表'},range:{minRub:50,maxRub:85},source:'Ozon'});await new Promise(r=>setImmediate(r));
  assert.equal(f.run('d.input.shipping.baseRub'),'85');assert.equal(f.run('pricingShippingIssue(d)'),'');assert.match(f.run('pricingShippingRatesView(d)'),/末端及交接费用另计/);
});

test('Yandex domestic SKU and category lookups use the same selected rate date as the saved quote',()=>{
  const f=fixture();
  f.run("Object.assign(d.input,{platform:'yandex',sellerMarket:'ru',shipping:{rateDate:'2026-12-01'}});void queryPricingRates(d,'sku')");
  f.run("d.input.shipping.rateDate='2026-11-30';void queryPricingRates(d,'category','example-category')");
  assert.deepEqual(f.pending.map(r=>new URL(r.path,'http://localhost').searchParams.get('date')),['2026-12-01','2026-11-30']);
  assert.deepEqual(f.pending.map(r=>new URL(r.path,'http://localhost').pathname),['/api/pricing/platform-sku','/api/pricing/rates']);
});

test('Ozon policy notices follow the rate date, fulfilment and market without replacing the quote',()=>{
  const f=fixture();
  f.run(`const form=$('#pricing-form');const handlers={};form.addEventListener=(type,listener)=>handlers[type]=listener;
    form.elements=Object.fromEntries(pricingNumberFields.map(key=>[key,{value:''}]));
    Object.assign(form.elements,{commissionPercent:{value:'47'},shipping_rateDate:{value:'2026-12-04'}});
    Object.assign(d.input,{sellerMarket:'ru',fulfillment:'FBO',shipping:{rateDate:'2026-12-03'}});
    loadPricingEngine=async()=>({});bindPricingEvents();`);
  const notice=()=>f.run("$('#pricing-policy-notes').innerHTML");
  const render=()=>f.run('pricingCatalogView(d)');
  const date=(value)=>f.run(`form.elements.shipping_rateDate.value='${value}';handlers.input({target:{name:'shipping_rateDate'}})`);

  assert.doesNotMatch(render(),/27%|合作网点入库验收费/);
  date('2026-12-04');
  assert.match(notice(),/27%/);
  assert.doesNotMatch(notice(),/合作网点入库验收费/);
  date('2026-12-05');
  assert.match(notice(),/ПВЗ \/ ППЗ.*验收日.*4\.50 RUB.*0\.50 RUB/);
  assert.equal(f.run('d.input.commissionPercent'),'47');
  assert.equal(f.run('d.input.platformFees.length'),0);
  assert.doesNotMatch(f.run('JSON.stringify(d.input.shipping)'),/4\.50|0\.50/);

  for(const fulfillment of ['FBS','RFBS']){
    f.run(`const previous${fulfillment}={...d.input};d.input.fulfillment='${fulfillment}';setPricingContext(d,previous${fulfillment})`);
    assert.match(render(),/27%/);
    assert.doesNotMatch(render(),/合作网点入库验收费/);
  }
  date('2028-02-01');
  assert.doesNotMatch(render(),/27%/);
  date('2026-12-05');
  f.run("const priorMarket={...d.input};d.input.sellerMarket='cn';setPricingContext(d,priorMarket);d.input.shipping.rateDate='2026-12-05'");
  const lotmiTerms=/dogovor\?region=CHN/;
  date('2026-12-07');
  assert.doesNotMatch(render(),lotmiTerms);
  date('2026-12-08');
  assert.match(notice(),lotmiTerms);
  assert.match(notice(),/最高价.*买家成交价.*报表.*补差金额和币种/);
  assert.match(notice(),/第 2.2 条.*最高价.*12 月 8 日起.*第 2.3 条.*买家成交价.*第 3.1 条.*平台报酬/);
  assert.doesNotMatch(render(),/27%|合作网点入库验收费/);
  date('2026-12-07');
  assert.doesNotMatch(notice(),lotmiTerms);
  date('2026-12-08');
  f.run("const priorChina={...d.input};d.input.sellerMarket='ru';setPricingContext(d,priorChina);d.input.shipping.rateDate='2026-12-08'");
  assert.doesNotMatch(render(),lotmiTerms);
  for(const platform of ['wb','yandex']){
    f.run(`Object.assign(d.input,{platform:'${platform}',sellerMarket:'ru',fulfillment:'FBO'})`);
    assert.doesNotMatch(render(),/27%|合作网点入库验收费/);
    f.run("Object.assign(d.input,{sellerMarket:'cn',fulfillment:'FBS'})");
    assert.doesNotMatch(render(),lotmiTerms);
  }
});

test('December review and realFBS partner notices respect dated eligibility and preserve the entered quote',()=>{
  const f=fixture();
  f.run(`const form=$('#pricing-form');const handlers={};form.addEventListener=(type,listener)=>handlers[type]=listener;
    form.elements=Object.fromEntries(pricingNumberFields.map(key=>[key,{value:''}]));
    Object.assign(form.elements,{commissionPercent:{value:'27'},shipping_rateDate:{value:'2026-12-09'},
      shipping_ozonRfbsDelivery:{value:'ozon-partner-pickup'},shipping_baseRub:{value:'187'}});
    Object.assign(d.input,{sellerMarket:'ru',fulfillment:'RFBS',shipping:{rateDate:'2026-12-09',baseRub:'187'}});
    loadPricingEngine=async()=>({});bindPricingEvents();`);
  const notice=()=>f.run("$('#pricing-policy-notes').innerHTML");
  function change(name,value){
    f.run(`form.elements[${JSON.stringify(name)}].value=${JSON.stringify(value)};handlers.input({target:{name:${JSON.stringify(name)}}})`);
  }

  assert.doesNotMatch(f.run('pricingCatalogView(d)'),/Dalli|5Post|首批评价/);
  change('shipping_rateDate','2026-12-10');
  assert.match(notice(),/realFBS Standard.*Dalli.*整单.*总体积.*总重量.*路线/);
  assert.doesNotMatch(notice(),/5Post|首批评价/);
  change('shipping_rateDate','2026-12-11');
  assert.match(notice(),/开通.*首批评价.*300 RUB.*50%.*5,000 积分.*16 天/);
  assert.match(notice(),/按评价作者下单日.*12 月 11 日前下单.*100%.*发布后即发.*12 月 11 日起下单.*作者奖励.*50%.*满 16 天后扣费/);
  change('shipping_rateDate','2026-12-15');
  assert.doesNotMatch(notice(),/5Post/);
  change('shipping_rateDate','2026-12-16');
  assert.match(notice(),/12 月 16 日起.*5Post.*Ozon 自提点/);
  change('shipping_ozonRfbsDelivery','merchant');
  assert.doesNotMatch(notice(),/Dalli|5Post/);
  assert.match(notice(),/首批评价/);
  change('shipping_ozonRfbsDelivery','ozon-partner-own-pickup');
  assert.match(notice(),/Dalli.*5Post/);
  assert.equal(f.run('d.input.shipping.baseRub'),'187');
  assert.equal(f.run('d.input.commissionPercent'),'27');
  assert.equal(f.run('d.input.platformFees.length'),0);

  for(const fulfillment of ['FBO','FBS']){
    f.run(`d.input.fulfillment=${JSON.stringify(fulfillment)}`);
    const html=f.run('pricingCatalogView(d)');
    assert.doesNotMatch(html,/Dalli|5Post/);
    assert.match(html,/首批评价/);
  }
  for(const [platform,market] of [['ozon','cn'],['wb','ru'],['yandex','ru']]){
    f.run(`Object.assign(d.input,{platform:${JSON.stringify(platform)},sellerMarket:${JSON.stringify(market)},fulfillment:'RFBS'})`);
    assert.doesNotMatch(f.run('pricingCatalogView(d)'),/Dalli|5Post|首批评价/);
  }
});

test('Ozon compensation, FBO acceptance and barcode penalties follow their separate dates and fulfilment triggers',()=>{
  const f=fixture();
  function notice(date,fulfillment,sellerMarket='ru',platform='ozon'){
    f.run(`Object.assign(d.input,${JSON.stringify({platform,sellerMarket,fulfillment,shipping:{rateDate:date}})})`);
    const before=f.run('JSON.stringify(d.input)');
    const html=f.run('pricingCatalogView(d)');
    assert.equal(f.run('JSON.stringify(d.input)'),before);
    return html;
  }
  for(const mode of ['FBO','FBS']){
    assert.doesNotMatch(notice('2026-12-27',mode),/核算赔偿/);
    const dec28=notice('2026-12-28',mode);
    assert.match(dec28,/遗失或损坏.*平均或最近一次售价.*已交 Ozon 物流.*途中取消、未提货.*实际赔付/);
    assert.doesNotMatch(dec28,/逐件验收|重复条码/);
    assert.doesNotMatch(notice('2027-01-31',mode),/重复条码/);
    const feb1=notice('2027-02-01',mode);
    assert.match(feb1,/每件商品罚 5 RUB.*最先.*指定追溯码或 ISBN.*折价品.*FBO ПВЗ.*转店.*7 天内可举证/);
    assert.match(feb1,mode==='FBO'?/仓库验收.*实物贴有重复条码/:/交运.*商品卡内仍有任一重复条码/);
    assert.doesNotMatch(feb1,mode==='FBO'?/商品卡内仍有任一重复条码/:/实物贴有重复条码/);
  }
  assert.doesNotMatch(notice('2027-01-25','FBO'),/逐件验收/);
  assert.match(notice('2027-01-26','FBO'),/逐件验收.*供货前.*УПД.*供货后.*验收单/);
  assert.doesNotMatch(notice('2027-01-26','FBS'),/逐件验收/);
  for(const [mode,market,platform] of [['RFBS','ru','ozon'],['FBS','cn','ozon'],['FBS','ru','wb'],['FBS','ru','yandex']]){
    assert.doesNotMatch(notice('2027-02-01',mode,market,platform),/核算赔偿|逐件验收|重复条码/);
  }
});

test('switching seller market drops domestic tariffs and late requests, keeps the SKU and isolates saved plans',async()=>{
  const f=fixture();
  f.run(`Object.assign(d,{id:'domestic',reference:'101',selectedCategory:'ru-cat',priceRub:'555',templateLabels:['国内服务'],routeOptions:{origins:['ru']}});
    Object.assign(d.input,{officialCategoryId:'ru-cat',commissionPercent:47,platformFees:[{label:'国内服务',amount:99}],shipping:{mode:'off',lengthCm:'20',fromCluster:'Москва'}});
    d.plans=[{id:'old',input:{name:'旧本土方案',platform:'ozon'},result:{}},{id:'cn',input:{name:'跨境方案',platform:'ozon',sellerMarket:'cn'},result:{}}]`);
  const old=f.run('loadPricingDirectory(d)');
  f.run("const previous={...d.input};d.input.sellerMarket='cn';setPricingContext(d,previous)");
  assert.equal(f.run('d.reference'),'101');assert.equal(f.run('d.input.shipping.lengthCm'),'20');
  for(const field of ['d.input.commissionPercent','d.input.officialCategoryId','d.input.shipping.fromCluster','d.id','d.routeOptions','d.selectedCategory'])assert.ok(f.run(field)==null);
  assert.equal(f.run("d.input.shipping.mode"),'manual');assert.equal(f.run('useOzonRoute(d)'),false);
  assert.match(f.run('pricingCatalogView(d)'),/value="cn" selected/);assert.match(f.run('pricingCatalogView(d)'),/FBP/);
  assert.match(f.run('pricingPlansView(d)'),/跨境方案/);assert.doesNotMatch(f.run('pricingPlansView(d)'),/旧本土方案/);
  f.pending[0].resolve({sellerMarket:'ru',categories:[{categoryId:'domestic'}]});await old;
  assert.equal(f.run('d.directory'),null);
  const pending=f.run('loadPricingDirectory(d)');
  assert.equal(new URL(f.pending[1].path,'http://localhost').searchParams.get('sellerMarket'),'cn');
  f.pending[1].resolve({categories:[{categoryId:'wrong'}],sellerMarket:'ru'});await pending;
  assert.match(f.run('d.directory.error'),/市场/);assert.equal(f.run('d.directory.items.length'),0);
  const request=f.run('queryPricingRates(d)');
  assert.equal(new URL(f.pending[2].path,'http://localhost').searchParams.get('sellerMarket'),'cn');
  f.pending[2].resolve({platform:'ozon',sku:'101',categoryId:'wrong',sellerMarket:'ru'});await request;
  assert.match(f.run('d.ratesError'),/市场/);assert.equal(f.run('d.rates'),null);
});
test('cross-border pricing requires a matched market commission and carrier quote for the selected fulfilment',()=>{
  const f=fixture();
  f.run(`Object.assign(d.input,{sellerMarket:'cn',officialCategoryId:'cat',category:'电池',commissionPercent:17});
    d.rates={sellerMarket:'ru',options:[{fulfillment:'FBS',commissionPercent:17}]}`);
  assert.throws(()=>f.run('preparePricingInput(d)'),/跨境官方佣金/);
  f.run("d.rates.sellerMarket='cn';d.input.shipping={mode:'ozon-route',fulfillment:'FBS'}");
  assert.throws(()=>f.run('preparePricingInput(d)'),/承运报价/);
  f.run("d.input.shipping={mode:'manual',fulfillment:'FBO'}");
  assert.throws(()=>f.run('preparePricingInput(d)'),/承运报价/);
  f.run("d.input.shipping.fulfillment='FBS'");
  assert.equal(f.run('preparePricingInput(d).sellerMarket'),'cn');
});
test('WB offers a category fallback and keeps the domestic warehouse charge pending until priced',()=>{
  const f=fixture();
  f.run("Object.assign(d.input,{platform:'wb',sellerMarket:'ru',fulfillment:'FBS',shipping:{mode:'off'},platformFees:[{label:'正向或反向物流',amount:'',percent:''}]});d.rates={platform:'wb',sku:'111',message:'公开请求返回 HTTP 498'}");
  assert.match(f.run('pricingRatesView(d)'),/改为按 WB 类目查询/);
  assert.doesNotMatch(f.run('pricingShippingView(d)'),/重新查询运费|自动查询平台运费/);
  f.run('preparePricingInput(d,platformExpenseQuote)');
  assert.deepEqual([...f.run('d.unverified')],['WB 配送运费']);
  f.run("Object.assign(d.input.shipping,{mode:'manual',fulfillment:'FBS'});preparePricingInput(d,platformExpenseQuote)");
  assert.deepEqual([...f.run('d.unverified')],[]);
  f.run("d.input.sellerMarket='cn';d.catalog={platforms:[{id:'wb',fulfillment:[{id:'FBW'},{id:'CHINA'},{id:'TURKEY'}]}]}");
  assert.doesNotMatch(f.run('pricingCatalogView(d)'),/value="FBW"|value="CHINA"|value="TURKEY"/);
});
test('WB China packaging can quote before category selection and rejects late or unavailable freight',async()=>{
  const f=fixture();
  f.run(`Object.assign(d.input,{platform:'wb',sellerMarket:'cn',rubPerCny:10,
    shipping:{mode:'manual',baseRub:8,source:'旧手填价',lengthCm:15,widthCm:14,heightCm:2,weightKg:.1}});d.rates={sellerMarket:'cn',options:[{fulfillment:'FBS',commissionPercent:17}]};`);
  const html=f.run('pricingShippingView(d)');
  assert.deepEqual([...html.matchAll(/name="shipping_(\w+)"/g)].map(m=>m[1]),['lengthCm','widthCm','heightCm','weightKg']);
  assert.doesNotMatch(html,/旧手填价|首段|费率乘数/);
  assert.throws(()=>f.run('preparePricingInput(d)'),/跨境官方佣金/);
  f.run('queueShippingLookup(d)');f.flush();
  assert.equal(f.run('d.input.shipping.baseRub'),undefined);
  const request=new URL(f.pending[0].path,'http://localhost');
  assert.equal(f.pending[0].shop,null);assert.equal(request.pathname,'/api/pricing/shipping');
  assert.equal(request.searchParams.get('sellerMarket'),'cn');assert.equal(request.searchParams.has('categoryId'),false);
  assert.equal(request.searchParams.get('weightKg'),'0.1');assert.equal(request.searchParams.get('rubPerCny'),'10');
  f.run("d.input.officialCategoryId='wb-cat';d.input.shipping.weightKg=.2;queueShippingLookup(d)");f.flush();
  assert.match(f.pending[1].path,/categoryId=wb-cat/);
  f.pending[0].resolve({available:true,amountRub:999});
  f.pending[1].resolve({available:false,message:'该类目不在此线路承运范围',sourceUrl:'https://seller.wildberries.ru/'});
  await new Promise(r=>setImmediate(r));
  assert.equal(f.run('d.input.shipping.mode'),'off');
  assert.throws(()=>f.run('preparePricingInput(d)'),/承运范围/);
  assert.match(f.run('pricingShippingRatesView(d)'),/承运范围/);assert.doesNotMatch(f.run('pricingShippingRatesView(d)'),/999/);
  f.run("d.input.officialCategoryId='eligible';queueShippingLookup(d)");f.flush();
  f.pending[2].resolve({available:true,amountRub:120,amountCny:12,source:'官方测试来源',sourceUrl:'https://seller.wildberries.ru/',route:'测试线路',asOf:'2026-10-01',formula:'测试公式'});
  await new Promise(r=>setImmediate(r));
  assert.equal(f.run('preparePricingInput(d).shipping.mode'),'wb-cn');assert.equal(f.run('d.input.shipping.quote.amountRub'),120);
  assert.match(f.run('pricingShippingRatesView(d)'),/¥ 12\.00/);assert.doesNotMatch(f.run('pricingShippingRatesView(d)'),/₽/);
  assert.match(f.run('pricingShippingRatesView(d)'),/测试线路.*测试公式.*官方测试来源.*2026-10-01/s);
  f.run("d.input.rubPerCny=12;queueShippingLookup(d)");f.flush();
  assert.equal(f.run('d.input.shipping.quote'),undefined);assert.match(f.pending[3].path,/rubPerCny=12/);
  f.run("const previousMarket={...d.input};d.input.sellerMarket='ru';setPricingContext(d,previousMarket)");
  f.pending[3].resolve({available:true,amountRub:144});await new Promise(r=>setImmediate(r));
  assert.equal(f.run('d.input.shipping.quote'),undefined);assert.equal(f.run('d.input.shipping.weightKg'),.2);
});
test('WB China prices with the dated shared snapshot during a cooldown and refreshes the selected category at expiry',async()=>{
  const f=fixture(), category={categoryId:'wb-cat',name:'电池'};
  const retryAt=new Date(Date.now()+3600000).toISOString();
  const snapshot={source:'snapshot',rateLimited:true,asOf:'2026-11-25',retryAt};
  const live={source:'live',rateLimited:false,asOf:'2026-11-26',retryAt:null};
  f.run("Object.assign(d.input,{platform:'wb',sellerMarket:'cn',sku:''});renderView=()=>{}");
  const directory=f.run('loadPricingDirectory(d)');
  f.pending[0].resolve({platform:'wb',sellerMarket:'cn',categories:[category],wbTariffStatus:snapshot});
  await directory;
  assert.match(f.run('d.directory.message'),/限流期间使用 2026-11-25.*北京时间/);
  assert.equal(f.run("$('[data-pricing-action=category-rates]').disabled"),true);
  assert.match(f.run('directoryOptions(d)'),/电池/);
  const timer=f.run('d.wbTariffTimer');
  const quote=(percent,status)=>({platform:'wb',sellerMarket:'cn',...category,options:[{fulfillment:'FBS',commissionPercent:percent}],wbTariffStatus:status});
  const rate=f.run("queryPricingRates(d,'category','wb-cat')");
  f.pending[1].resolve(quote(17,snapshot));
  await rate;
  assert.equal(f.run('d.input.commissionPercent'),17);
  assert.equal(f.run('d.wbTariffTimer'),timer);
  assert.match(f.run('pricingRatesView(d)'),/2026-11-25/);
  f.fire(timer);
  assert.equal(f.pending.length,4);
  assert.match(f.pending[2].path,/offset=0/);
  assert.match(f.pending[3].path,/categoryId=wb-cat/);
  assert.equal(f.run('d.rates.options[0].commissionPercent'),17);
  f.pending[2].resolve({platform:'wb',sellerMarket:'cn',categories:[category],wbTariffStatus:live});
  f.pending[3].resolve(quote(19,live));
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.run('d.input.commissionPercent'),19);
  assert.equal(f.run("$('[data-pricing-action=category-rates]').disabled"),false);
});
test('WB China first use without a snapshot shows the retry time and leaves no timer in another market',async()=>{
  const f=fixture();
  const empty={source:'unavailable',rateLimited:true,retryAt:new Date(Date.now()+86400000).toISOString(),asOf:null};
  f.run("Object.assign(d.input,{platform:'wb',sellerMarket:'cn'});renderView=()=>{}");
  const request=f.run('loadPricingDirectory(d)');
  f.pending[0].resolve({platform:'wb',sellerMarket:'cn',categories:[],wbTariffStatus:empty});
  await request;
  assert.match(f.run('d.directory.message'),/尚无可用的官方费率.*下次刷新.*北京时间/);
  assert.equal(f.run('d.directory.items.length'),0);
  const timer=f.run('d.wbTariffTimer');
  f.run("const old={...d.input};d.input.sellerMarket='ru';setPricingContext(d,old)");
  assert.equal(f.timers.has(timer),false);assert.equal(f.run('wbPricingCooling(d)'),false);
  assert.equal(f.run('d.directory'),null);
});
test('WB China retry keeps the SKU query and ignores an expired retry header',async()=>{
  const f=fixture(),rate={platform:'wb',sellerMarket:'cn',sku:'101',categoryId:'cat',category:'电池',
    options:[{fulfillment:'FBS',commissionPercent:17}]};
  f.run("Object.assign(d.input,{platform:'wb',sellerMarket:'cn'});renderView=()=>{}");
  const result=f.run('queryPricingRates(d)');
  f.pending[0].resolve({...rate,wbTariffStatus:{source:'snapshot',asOf:'2026-11-25',rateLimited:true,retryAt:new Date(Date.now()+3600000).toISOString()}});
  await result;
  f.fire(f.run('d.wbTariffTimer'));
  assert.match(f.pending[2].path,/platform-sku\?.*sku=101/);
  const stale={source:'snapshot',asOf:'2026-11-25',rateLimited:true,retryAt:'2000-01-01T00:00:00Z'};
  f.pending[1].resolve({...rate,categories:[],wbTariffStatus:stale});
  f.pending[2].resolve({...rate,wbTariffStatus:stale});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.run('d.input.referenceSku'),'101');
  assert.equal(f.run('wbPricingCooling(d)'),false);
  assert.equal(f.timers.has(f.run('d.wbTariffTimer')),false);
});
test('the Yandex China form lists the three cross-border models with their own tariff links',()=>{
  const f=fixture();
  f.run("Object.assign(d.input,{sellerMarket:'cn',platform:'yandex',fulfillment:'FBS_LAST_MILE'});d.rates={sourceUrl:'https://example.org/fbs',options:[{fulfillment:'FBS_LAST_MILE',sourceUrl:'https://example.org/fbs-last-mile'}]}");
  const html=f.run('pricingCatalogView(d)');
  assert.match(html,/value="FBS"/);assert.match(html,/value="FBP"/);assert.match(html,/value="FBS_LAST_MILE" selected/);
  assert.doesNotMatch(html,/value="FBY"|value="DBS"/);
  assert.match(html,/href="https:\/\/example.org\/fbs-last-mile"/);
});
test('an ambiguous cross-border SKU lists each matching official brand row before selecting a commission',async()=>{
  const f=fixture();
  f.run("d.input.sellerMarket='cn';d.reference='101';renderView=()=>{}");
  const query=f.run('queryPricingRates(d)');
  f.pending[0].resolve({platform:'ozon',sellerMarket:'cn',sku:'101',message:'请选择品牌',categories:[
    {categoryId:'brand-1',name:'Аккумуляторы · 品牌一',brand:'品牌一'},
    {categoryId:'brand-2',name:'Аккумуляторы · 常规品牌',brand:'All'}
  ]});
  await query;
  assert.equal(f.run('d.directory.sku'),'101');assert.equal(f.run('d.input.commissionPercent'),undefined);
  const choices=f.run('directoryOptions(d)');
  assert.match(choices,/brand-1[^<]*>[^<]*品牌一/);assert.match(choices,/brand-2[^<]*>[^<]*常规品牌/);assert.doesNotMatch(choices,/All/);
});
test('cross-border contract fee confirmation follows the form checkbox and clears when a charge changes',()=>{
  const f=fixture();
  f.run(`const form=$('#pricing-form');const handlers={};form.addEventListener=(type,listener)=>handlers[type]=listener;
    form.elements=Object.fromEntries(pricingNumberFields.map(key=>[key,{value:''}]));
    Object.assign(form.elements,{sellerMarket:{value:'cn'},crossborderFeesConfirmed:{checked:false},shipping_mode:{value:'manual'}});
    Object.assign(d.input,{sellerMarket:'cn',officialCategoryId:'cat',platformFees:[]});
    d.rates={sellerMarket:'cn',options:[{fulfillment:'FBS',commissionPercent:17}]};
    loadPricingEngine=async()=>({});bindPricingEvents();`);
  assert.match(f.run('pricingFeesView(d)'),/已按跨境合同核对附加费/);
  f.run("handlers.input({target:{name:'crossborderFeesConfirmed'}});preparePricingInput(d,platformExpenseQuote)");
  assert.equal(f.run('d.unverified.includes("跨境合同适用的附加服务费")'),true);
  f.run("form.elements.crossborderFeesConfirmed.checked=true;handlers.input({target:{name:'crossborderFeesConfirmed'}});preparePricingInput(d,platformExpenseQuote)");
  assert.equal(f.run('d.input.crossborderFeesConfirmed'),true);assert.equal(f.run('d.unverified.length'),0);
  assert.match(f.run('pricingFeesView(d)'),/name="crossborderFeesConfirmed" checked/);
  f.run("handlers.input({target:{name:'feeAmount'}});preparePricingInput(d,platformExpenseQuote)");
  assert.equal(f.run('form.elements.crossborderFeesConfirmed.checked'),false);
  assert.equal(f.run('d.unverified.includes("跨境合同适用的附加服务费")'),true);
  f.run("d.input.sellerMarket='ru'");
  assert.doesNotMatch(f.run('pricingFeesView(d)'),/跨境合同核对/);
});
test('unknown carrier tariff does not call a shop endpoint',async()=>{
  const f=fixture();f.run("d.input.platform='wb'");
  await f.run('queryPricingShipping(d)');
  assert.equal(f.pending.length,0);assert.match(f.run('shippingQueryHint(d)'),/承运/);
});

test('Yandex settlement conditions persist and old generated fees are replaced when a stored plan is recalculated',()=>{
  const f=fixture();
  f.run(`Object.assign(d.input,{platform:'yandex',fulfillment:'FBS',category:'电池',commissionPercent:'45.5',
    targetProfitAmount:10,productCost:35,platformFees:[{label:'收款与转款服务费',amount:0,percent:3.3}],
    shipping:{mode:'off',lengthCm:5,widthCm:15,heightCm:10,weightKg:0.07,rateDate:'2026-11-26',yandexPayout:'daily',yandexDbsPayment:'market'}});d.priceRub='1299'`);
  assert.match(f.run('pricingShippingView(d)'),/shipping_yandexPayout/);
  assert.match(f.run('pricingShippingView(d)'),/shipping_yandexDbsPayment/);
  f.run('globalThis.plan=calculatePricing(preparePricingInput(d,platformExpenseQuote));d.input=plan.input');
  assert.equal(f.run('plan.input.shipping.yandexPayout'),'daily');
  assert.equal(f.run('plan.input.shipping.yandexDbsPayment'),'market');
  assert.equal(f.run("plan.input.platformFees.filter(f=>f.label.includes('打款')).length"),1);
  assert.equal(f.run("plan.input.platformFees.some(f=>f.label==='收款与转款服务费')"),false);
  assert.equal(f.run('calculatePricing(preparePricingInput(d,platformExpenseQuote)).result.salePrice'),f.run('plan.result.salePrice'));
  f.run("d.input.shipping.yandexPayout='week4';globalThis.changed=preparePricingInput(d,platformExpenseQuote)");
  assert.equal(f.run("changed.platformFees.find(f=>f.label.includes('打款')).percent"),1.6);
  assert.equal(f.run("changed.platformFees.filter(f=>f.label.startsWith('Yandex 平台配送')).length"),1);
});

test('Ozon conditions survive save, reopen, recalculation and a change of handover',()=>{
  const f=fixture();
  f.run(`Object.assign(d.input,{category:'电池',commissionPercent:'20',targetProfitAmount:'10',productCost:'50',
    shipping:{mode:'manual',fulfillment:'FBS',lengthCm:'15',widthCm:'14',heightCm:'2',weightKg:'0.1',
    basis:'fixed',baseRub:'76',source:'按承运商合同',warehouse:'测试承运商',rateDate:'2026-11-26',
    ozonHandover:'pickup',ozonRfbsDelivery:'merchant',ozonDispatchWindow:'standard',ozonManualCoverage:'outbound'}});d.shippingPreference='manual';`);
  assert.match(f.run('pricingShippingView(d)'),/shipping_ozonHandover/);
  f.run('globalThis.saved=calculatePricing(preparePricingInput(d,platformExpenseQuote));d.input=saved.input;');
  assert.equal(f.run('saved.input.shipping.ozonHandover'),'pickup');
  assert.equal(f.run('saved.input.shipping.ozonDispatchWindow'),'standard');
  assert.equal(f.run('saved.input.shipping.ozonRfbsDelivery'),'merchant');
  assert.equal(f.run('saved.input.shipping.ozonManualCoverage'),'outbound');
  assert.equal(f.run('saved.input.platformFees.length'),4);
  assert.equal(f.run('d.unverified.length'),0);
  assert.equal(f.run('calculatePricing(preparePricingInput(d,platformExpenseQuote)).result.salePrice'),f.run('saved.result.salePrice'));
  f.run(`d.input.shipping.ozonHandover='sort-self';globalThis.updated=preparePricingInput(d,platformExpenseQuote)`);
  assert.equal(f.run('updated.platformFees.length'),4);
  assert.equal(f.run("updated.platformFees.filter(f=>f.label.includes('网点交接')).length"),0);
  assert.equal(f.run("updated.platformFees.find(f=>f.label.includes('自助验收')).amount"),0);
});
