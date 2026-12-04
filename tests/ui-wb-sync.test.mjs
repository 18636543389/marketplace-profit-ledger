import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';

const source=readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
const body=(start,end)=>source.slice(source.indexOf('function '+start+'('),source.indexOf('function '+end+'('));
const observed=Date.parse('2026-11-27T01:36:27Z');
class Clock extends Date{static now(){return observed;}}
class Option{constructor(text,value){this.textContent=text;this.value=value;}}
function fixture(){
  const elements=new Map();
  const $=key=>{
    if(!elements.has(key))elements.set(key,{dataset:{},options:[],hidden:true,add(option){this.options.push(option);}});
    return elements.get(key);
  };
  const order=$('#order-live-interval'),finance=$('#finance-live-interval');
  order.options=[60,300,900].map(n=>new Option('',String(n)));
  finance.options=[900,1800,3600].map(n=>new Option('',String(n)));
  const state={view:'settings',data:{connected:true,mode:'live',realtime:{enabled:true,intervalSeconds:60},financeRealtime:{enabled:true,intervalSeconds:900}}};
  const shop={platform:'wb'};
  const context=vm.createContext({$,Option,Date:Clock,Intl,state,currentShop:()=>shop,esc:String,num:String,
    document:{},isReadOnly:()=>false,renderShopSyncLabels(){},reportPeriod:()=>({}),recentPeriod:()=>({}),
    liveScopeKey:()=>'',liveOrders:{pending:new Set()},authState:{user:{}},LIVE_VIEWS:['settings'],shopFinanceStatus:()=>({})});
  vm.runInContext(body('timeFormat','params')+body('wbOrderSourceView','stopLiveOrders'),context);
  return {$,shop,state,render:()=>vm.runInContext('renderLiveOrders()',context)};
}

test('WB panel shows token intervals, local quota windows and independently executable order sources',()=>{
  const {state,$,shop,render}=fixture();
  const retryAt='2026-11-27T04:20:15Z';
  Object.assign(state.data.realtime,{status:'backoff',minimumIntervalSeconds:10800,effectiveIntervalSeconds:10800,retryAt,
    wbFbs:{enabled:true,intervalSeconds:60,lastSuccessAt:'2026-11-27T01:36:27Z',lastFinishedAt:'2026-11-27T01:36:27Z',count:0,pages:1},
    wbFeed:{enabled:true,intervalSeconds:10800,lastFinishedAt:'2026-11-27T01:26:33Z',count:0,errorCode:'RATE_LIMIT',lastError:'429 2026-11-27T04:26:33Z（UTC）',retryAt:'2026-11-27T04:26:33Z'}});
  Object.assign(state.data.financeRealtime,{minimumIntervalSeconds:43200,effectiveIntervalSeconds:43200,nextAllowedAt:'2026-11-27T13:20:11Z'});
  render();
  assert.match($('#order-live-description').textContent,/3 小时/);
  assert.equal($('#order-live-interval').options[0].textContent,'基础间隔 1 分钟');
  assert.match($('#finance-live-description').textContent,/12 小时/);
  assert.equal($('#finance-live-interval').value,'43200');
  assert.deepEqual($('#finance-live-interval').options.filter(o=>!o.disabled).map(o=>o.value),['43200']);
  assert.equal($('#order-live-now').disabled,true);
  const [fbs,feed]=$('#wb-order-sources').innerHTML.split('</div>');
  assert.match(fbs,/本次返回 0 单/);assert.doesNotMatch(fbs,/disabled/);
  assert.match(fbs,/data-wb-order-source="wb-fbs" data-days="90"[^>]*>补查近 90 天/);
  assert.doesNotMatch(feed,/data-days="90"/);
  assert.match(feed,/本次尚未取得订单数量/);assert.match(feed,/12:26:33/);assert.match(feed,/disabled/);assert.doesNotMatch(feed,/UTC|T04:26|0 单/);
  assert.match($('#finance-live-time').textContent,/21:20:11/);
  assert.doesNotMatch($('#finance-live-error').textContent,/429/);
  Object.assign(state.data.realtime,{status:'waiting',retryAt:null,nextAllowedAt:retryAt});
  Object.assign(state.data.realtime.wbFeed,{count:2,pages:1});
  render();
  assert.equal($('#order-live-now').disabled,true);
  assert.match($('#wb-order-sources').innerHTML,/本次已读取 2 单/);
  assert.doesNotMatch($('#order-live-error').textContent,/429/);
  state.data.realtime.wbFbs.nextAllowedAt=retryAt;render();
  assert.match($('#wb-order-sources').innerHTML,/data-wb-order-source="wb-fbs" data-days="90" disabled/);
  shop.platform='ozon';
  render();
  assert.equal($('#order-live-now').disabled,false);
  assert.equal($('#order-live-interval').options[0].textContent,'每 1 分钟');
  assert.deepEqual($('#finance-live-interval').options.filter(o=>!o.disabled).map(o=>o.value),['900','1800','3600']);
});

test('WB FBS 90-day backfill uses the current shop and Moscow calendar without querying other sources',async()=>{
  const requests=[],notices=[];
  const state={activeShopId:'current-wb'};
  const crossing=Date.parse('2026-11-26T22:00:00Z');
  class MoscowTestDate extends Date{constructor(...args){super(...(args.length?args:[crossing]));}}
  let click;
  const context=vm.createContext({
    Date:MoscowTestDate,Intl,DAY_MS:86400000,state,currentShop:()=>({platform:'wb'}),isReadOnly:()=>false,
    $:()=>({addEventListener:(_,fn)=>{click=fn;}}),busy:async(_,fn)=>fn(),api:async(...args)=>{requests.push(args);},
    toast:message=>notices.push(message),checkLiveOrders(){}
  });
  vm.runInContext(source.slice(source.indexOf('function recentPeriod('),source.indexOf('function markPeriodPreset('))+
    source.slice(source.indexOf("$('#wb-order-sources').addEventListener"),source.indexOf('async function saveLiveFinance(')),context);
  const run=(wbOrderSource,days,disabled=false)=>click({target:{closest:()=>({disabled,dataset:{wbOrderSource,days:String(days)}})}});
  await run('wb-fbs',90);
  await run('wb-fbs',3);
  await run('wb-feed',3);
  await run('wb-feed',90);
  await run('wb-fbs',90,true);
  assert.deepEqual(JSON.parse(JSON.stringify(requests)),[
    ['/api/orders/wb-fbs','POST',{from:'2026-08-30',to:'2026-11-27'},'current-wb'],
    ['/api/orders/wb-fbs','POST',{from:'2026-11-25',to:'2026-11-27'},'current-wb'],
    ['/api/orders/wb-feed','POST',{from:'2026-11-25',to:'2026-11-27'},'current-wb']
  ]);
  assert.match(notices[0],/90 天的 WB FBS 发货单/);
});

test('WB sales reference uses the selected dates and shop, independently of its finance quota',async()=>{
  const {state,$,render}=fixture();
  state.data.financeRealtime.retryAt='2026-11-27T18:20:00Z';
  render();
  assert.match($('#wb-order-sources').innerHTML,/data-wb-order-source="sales-reference" >查询销售与退货/);
  state.data.realtime.wbSalesReference={count:4,retryAt:'2026-11-27T03:33:01Z'};
  render();
  assert.match($('#wb-order-sources').innerHTML,/最近读取 4 条[^<]*11:33:01[^<]*<\/span><button[^>]*data-wb-order-source="sales-reference" disabled/);
  let click,request,checks=0;
  const scope=vm.createContext({state:{activeShopId:'wb-local'},currentShop:()=>({platform:'wb'}),isReadOnly:()=>false,
    $:()=>({addEventListener:(_,fn)=>{click=fn;}}),busy:(_,fn)=>fn(),toast(){},api:async(...args)=>{request=args;},
    reportPeriod:()=>({from:'2026-10-11',to:'2026-10-30',dateBasis:'order'}),checkLiveOrders:()=>{checks++;}});
  vm.runInContext(source.slice(source.indexOf("$('#wb-order-sources').addEventListener"),source.indexOf('async function saveLiveFinance(')),scope);
  await click({target:{closest:()=>({dataset:{wbOrderSource:'sales-reference'}})}});
  assert.deepEqual(JSON.parse(JSON.stringify(request)),['/api/wb/sales-reference','POST',{from:'2026-10-11',to:'2026-10-30'},'wb-local']);
  assert.equal(checks,1);
});
