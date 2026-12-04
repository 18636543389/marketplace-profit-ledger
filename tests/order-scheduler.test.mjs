import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createOrderScheduler} from '../src/order-scheduler.mjs';

const MINUTE=60000,HOUR=60*MINUTE;
const START=Date.parse('2026-11-25T08:00:00Z');
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};
test('platform cooldown deadlines override backoff and survive restart for both queues',async t=>{
  const retryAt=new Date(START+10*HOUR).toISOString();
  const order=shopFixture('orders','wb',{behavior:()=>({job:Promise.resolve({fetchSucceeded:false,complete:false,retryAt,error:'quota'})})});
  const finance=shopFixture('finance','wb',{settings:{enabled:false},finance:{settings:{nextRunAt:new Date(START).toISOString()},behavior:()=>({job:Promise.resolve({fetchSucceeded:false,complete:false,retryAt,error:'quota'})})}});
  const f=schedulerFixture(t,[order,finance]);await f.tick();await f.tick();
  assert.equal(order.settings.nextRunAt,retryAt);assert.equal(finance.financeSettings.nextRunAt,retryAt);
  order.settings.retryAt=retryAt;finance.financeSettings.retryAt=retryAt;
  const restarted=schedulerFixture(t,[order,finance]);await restarted.tick();restarted.advance(9*HOUR);await restarted.tick();
  assert.equal(order.calls.length,1);assert.equal(finance.financeCalls.length,1);
});
function shopFixture(id='one',platform='ozon',options={}){
  const settings={enabled:true,intervalSeconds:60,failures:0,lastError:null,nextRunAt:null,status:'waiting',...options.settings};
  const state={connected:true,mode:'live',sync:{running:false},orderSync:{running:false},...options.runtime};
  const saved=new Map(Object.entries(options.saved||{})),calls=[],writes=[],queries=[];
  const fixture={shop:{id,platform},settings,state,saved,calls,writes,queries,behavior:options.behavior};
  fixture.app={
    runtime:()=>state,realtimeSettings:()=>({...settings}),
    setRealtimeState:patch=>{writes.push({...patch});Object.assign(settings,patch);return {...settings};},
    startOrderSync:async input=>{calls.push({...input});if(fixture.behavior)return fixture.behavior(input,calls.length);return {job:Promise.resolve({complete:true,fetchSucceeded:true,count:1,changedCount:0})};},
    store:{get:(key,fallback)=>saved.has(key)?structuredClone(saved.get(key)):fallback,set:(key,value)=>saved.set(key,structuredClone(value)),db:{prepare:sql=>({all:(from,to)=>{queries.push({sql,from,to});return (options.olderDates||[]).filter(date=>date>=from&&date<to).map(date=>({date}));}})}},
  };
  if(options.finance){
    fixture.financeSettings={enabled:true,intervalSeconds:900,failures:0,lastError:null,nextRunAt:null,status:'waiting',...options.finance.settings};
    fixture.financeCalls=[];fixture.financeWrites=[];fixture.financeBehavior=options.finance.behavior;
    fixture.app.financeRealtimeSettings=()=>({...fixture.financeSettings});
    fixture.app.setFinanceRealtimeState=patch=>{fixture.financeWrites.push({...patch});Object.assign(fixture.financeSettings,patch);return {...fixture.financeSettings};};
    fixture.app.startFinanceSync=async input=>{fixture.financeCalls.push({...input});if(fixture.financeBehavior)return fixture.financeBehavior(input,fixture.financeCalls.length);return {job:Promise.resolve({complete:true,fetchSucceeded:true})};};
  }
  return fixture;
}
function schedulerFixture(t,fixtures,options={}){
  let time=options.time??START;
  const scheduler=createOrderScheduler({shops:()=>fixtures.map(({shop,app})=>({shop,app})),now:()=>time,initialDelayMs:0,...options});
  t.after(()=>scheduler.close());
  return {scheduler,tick:()=>scheduler.tick(),set:next=>{time=next;},advance:delta=>{time+=delta;},now:()=>time};
}

test('default one-minute polling and WB five-minute floor are completion-based',async t=>{
  const ozon=shopFixture('a'),wb=shopFixture('b','wb'),f=schedulerFixture(t,[ozon,wb]);
  await f.tick();await f.tick();
  assert.equal(ozon.calls.length,1);assert.equal(wb.calls.length,1);
  assert.equal(Date.parse(ozon.settings.nextRunAt),START+MINUTE);
  assert.equal(Date.parse(wb.settings.nextRunAt),START+5*MINUTE);
  f.advance(MINUTE-1);await f.tick();assert.equal(ozon.calls.length,1);
  f.advance(1);await f.tick();assert.equal(ozon.calls.length,2);assert.equal(wb.calls.length,1);
  f.advance(4*MINUTE);await f.tick();await f.tick();assert.equal(wb.calls.length,2);
});

test('disabled, demonstration, disconnected and manually busy shops make no requests',async t=>{
  const disabled=shopFixture('a','ozon',{settings:{enabled:false}}),demo=shopFixture('b','ozon',{runtime:{mode:'demo'}}),disconnected=shopFixture('c','ozon',{runtime:{connected:false}}),busy=shopFixture('d','ozon',{runtime:{orderSync:{running:true}}});
  const f=schedulerFixture(t,[disabled,demo,disconnected,busy]);await f.tick();
  for(const item of [disabled,demo,disconnected,busy])assert.equal(item.calls.length,0);
  assert.equal(disabled.settings.status,'disabled');assert.equal(demo.settings.status,'demo');assert.equal(disconnected.settings.status,'unconfigured');
  assert.equal(disabled.settings.nextRunAt,null);assert.equal(demo.settings.nextRunAt,null);assert.equal(disconnected.settings.nextRunAt,null);
  busy.state.orderSync.running=false;await f.tick();assert.equal(busy.calls.length,1);
  disabled.settings.enabled=true;await f.tick();assert.equal(disabled.calls.length,1);
});

test('slow order and finance checks leave independent capacity for other shops, without duplicate work',async t=>{
  const slowOrder=deferred(),nextOrder=deferred(),slowFinance=deferred();
  const a=shopFixture('a','ozon',{behavior:()=>({job:slowOrder.promise})});
  const b=shopFixture('b','ozon',{behavior:()=>({job:nextOrder.promise})});
  const c=shopFixture('c');
  const d=shopFixture('d','yandex',{finance:{settings:{nextRunAt:new Date(START).toISOString()},behavior:()=>({job:slowFinance.promise})}});
  const f=schedulerFixture(t,[a,b,c,d]);
  const first=f.tick();
  try{
    await f.tick();
    assert.deepEqual([a.calls.length,b.calls.length,c.calls.length,d.financeCalls.length,d.calls.length],[1,1,0,1,0]);
    f.advance(2*MINUTE);
    nextOrder.resolve({complete:true});
    await new Promise(resolve=>setImmediate(resolve));
    await f.tick();
    assert.deepEqual([a.calls.length,b.calls.length,c.calls.length,d.financeCalls.length,d.calls.length],[1,1,1,1,0]);
    assert.equal(Date.parse(c.settings.nextRunAt),START+3*MINUTE);
  }finally{
    for(const pending of [slowOrder,nextOrder,slowFinance])pending.resolve({complete:true});
    await first;
  }
  await f.tick();assert.equal(d.calls.length,1);
});

test('a shared-lock conflict retries shortly without counting failure or clearing prior error',async t=>{
  const item=shopFixture('one','ozon',{settings:{failures:2,lastError:'prior'},behavior:()=>{throw Object.assign(new Error('busy'),{status:409});}}),f=schedulerFixture(t,[item]);
  await f.tick();assert.equal(item.settings.failures,2);assert.equal(item.settings.lastError,'prior');assert.equal(item.settings.status,'waiting');
  assert.equal(Date.parse(item.settings.nextRunAt),START+15000);
  item.behavior=null;f.advance(14999);await f.tick();assert.equal(item.calls.length,1);
  f.advance(1);await f.tick();assert.equal(item.calls.length,2);assert.equal(item.settings.failures,0);
});

test('failures back off exponentially to fifteen minutes and recover at normal cadence',async t=>{
  const item=shopFixture('one','ozon',{behavior:()=>({job:Promise.resolve({complete:false,error:'limited'})})}),f=schedulerFixture(t,[item]);
  for(const delay of [120,240,480,900,900,900]){const current=f.now();await f.tick();assert.equal(item.settings.status,'backoff');assert.equal(item.settings.lastError,'limited');assert.equal(Date.parse(item.settings.nextRunAt),current+delay*1000);f.set(Date.parse(item.settings.nextRunAt));}
  item.behavior=null;await f.tick();assert.equal(item.settings.failures,0);assert.equal(item.settings.lastError,null);assert.equal(item.settings.status,'waiting');assert.equal(Date.parse(item.settings.nextRunAt),f.now()+MINUTE);
});

test('successful partial-source WB reads do not enter error backoff',async t=>{
  const item=shopFixture('one','wb',{settings:{failures:3,lastError:'old error'},behavior:()=>({job:Promise.resolve({complete:false,fetchSucceeded:true,error:null})})}),f=schedulerFixture(t,[item]);
  await f.tick();assert.equal(item.settings.failures,0);assert.equal(item.settings.lastError,null);assert.equal(item.settings.status,'waiting');assert.equal(Date.parse(item.settings.nextRunAt),START+5*MINUTE);
});

test('restart honors persisted future due time and clamps unreasonable delays',async t=>{
  const item=shopFixture('one','ozon',{settings:{nextRunAt:new Date(START+5*MINUTE).toISOString()}}),f=schedulerFixture(t,[item]);
  await f.tick();assert.equal(item.calls.length,0);f.advance(5*MINUTE-1);await f.tick();assert.equal(item.calls.length,0);f.advance(1);await f.tick();assert.equal(item.calls.length,1);
  const future=shopFixture('future','ozon',{settings:{nextRunAt:new Date(START+24*HOUR).toISOString()}}),g=schedulerFixture(t,[future]);await g.tick();assert.equal(Date.parse(future.settings.nextRunAt),START+15*MINUTE);
});

test('WB retries a short platform deadline at the stated time and resumes the original statistics period after midnight',async t=>{
  const time=Date.parse('2026-11-25T20:59:57Z'),retry=new Date(time+5000).toISOString();
  const range={from:'2026-11-23',to:'2026-11-25'};
  const order=shopFixture('order','wb',{settings:{effectiveIntervalSeconds:10800},behavior:(_input,n)=>({job:Promise.resolve(
    n===1?{fetchSucceeded:false,retryAt:retry,error:'quota'}:{fetchSucceeded:true})})});
  order.app.pendingWbStatisticsRange=()=>order.calls.length?range:null;
  const finance=shopFixture('finance','wb',{settings:{enabled:false},finance:{settings:{effectiveIntervalSeconds:43200,nextRunAt:new Date(time).toISOString()},
    behavior:(_input,n)=>({job:Promise.resolve(n===1?{fetchSucceeded:false,retryAt:retry,error:'quota'}:{fetchSucceeded:true})})}});
  const f=schedulerFixture(t,[order,finance],{time});
  await f.tick();await f.tick();
  assert.equal(order.settings.nextRunAt,retry);assert.equal(finance.financeSettings.nextRunAt,retry);
  f.advance(4999);await f.tick();assert.equal(order.calls.length,1);assert.equal(finance.financeCalls.length,1);
  f.advance(1);await f.tick();await f.tick();
  assert.deepEqual(order.calls[1],{...range,source:'automatic'});
  assert.equal(finance.financeCalls.length,2);
  assert.equal(Date.parse(order.settings.nextRunAt),f.now()+3*HOUR);
  assert.equal(Date.parse(finance.financeSettings.nextRunAt),f.now()+12*HOUR);
});

test('a consumed WB quota survives a service restart and does not block the other endpoint',async t=>{
  const orderDue=new Date(START+3*HOUR).toISOString(),financeDue=new Date(START+12*HOUR).toISOString();
  const wb=shopFixture('wb','wb',{settings:{nextAllowedAt:orderDue,effectiveIntervalSeconds:10800},
    finance:{settings:{nextAllowedAt:financeDue,effectiveIntervalSeconds:43200}}});
  const f=schedulerFixture(t,[wb]);await f.tick();
  assert.equal(wb.settings.nextRunAt,orderDue);assert.equal(wb.financeSettings.nextRunAt,financeDue);
  const restarted=schedulerFixture(t,[wb]);restarted.advance(3*HOUR);await restarted.tick();
  assert.equal(wb.calls.length,1);assert.equal(wb.financeCalls.length,0);
  assert.equal(wb.financeSettings.nextRunAt,financeDue);
});

test('recent window follows Moscow date across UTC midnight boundary',async t=>{
  const item=shopFixture(),f=schedulerFixture(t,[item],{time:Date.parse('2026-11-24T21:01:00Z')});await f.tick();
  assert.deepEqual(item.calls[0],{from:'2026-11-23',to:'2026-11-25',source:'automatic'});
});

function yandexHistoryFixture(t,options={}){
  const item=shopFixture('y','yandex',options),db=new DatabaseSync(':memory:');
  t.after(()=>db.close());item.app.store.db=db;
  db.exec('CREATE TABLE order_meta(mode TEXT,order_date TEXT,value TEXT); CREATE TABLE order_sync(created_at TEXT,date_from TEXT,date_to TEXT,coverage TEXT)');
  db.prepare('INSERT INTO order_sync VALUES (?,?,?,?)').run('2026-11-25T10:00:00Z','2026-08-01','2026-11-25',JSON.stringify({segments:[
    {from:'2026-08-01',to:'2026-11-25',deliverySchema:'YANDEX',complete:true}]}));
  const insert=db.prepare("INSERT INTO order_meta VALUES ('live',?,?)");
  for(const [date,checked] of [['2026-11-23',true],['2026-11-22',false],['2026-10-03',false],['2025-11-21',false]]){
    insert.run(date,JSON.stringify(checked?{yandexItemPricesChecked:true}:{}));
  }
  return item;
}

test('Yandex fills historical order prices in bounded windows, once across restarts, alongside recent updates',async t=>{
  const item=yandexHistoryFixture(t),f=schedulerFixture(t,[item]);
  await f.tick();await f.tick();
  const recent={from:'2026-11-23',to:'2026-11-25',source:'automatic'};
  const historical=(from,to)=>({from,to,source:'automatic',purpose:'price-history'});
  assert.deepEqual(item.calls,[recent,historical('2026-10-24','2026-11-22')]);
  const next=schedulerFixture(t,[item],{time:START+MINUTE});
  await next.tick();await next.tick();
  assert.deepEqual(item.calls.slice(2),[recent,historical('2026-09-04','2026-10-03')]);
  next.advance(MINUTE);await next.tick();await next.tick();
  assert.deepEqual(item.calls.slice(4),[recent]);
  assert.equal(item.saved.get('yandexOrderPriceBackfill').checked.length,2);
});

test('Yandex CNY discovery reopens old checked windows with missing currency-aware order prices',async t=>{
  const item=yandexHistoryFixture(t);
  item.saved.set('settings',{yandexBusinessCurrency:'CNY'});
  item.saved.set('yandexOrderPriceBackfill',{checked:[{from:'2026-10-01',to:'2026-11-25'}],nextAttemptAt:START+24*HOUR});
  item.app.store.db.prepare("UPDATE order_meta SET value=? WHERE order_date='2026-11-23'").run(JSON.stringify({yandexItemPricesChecked:true,products:[{sku:'S1'}]}));
  const f=schedulerFixture(t,[item]);await f.tick();await f.tick();
  assert.deepEqual(item.calls.at(-1),{from:'2026-10-25',to:'2026-11-23',source:'automatic',purpose:'price-history'});
  assert.equal(item.saved.get('yandexOrderPriceBackfill').checkCurrency,true);
});

test('Yandex price backfill retries an incomplete range after restart and honors quota and shop switches',async t=>{
  const deadline=START+5*MINUTE;
  const item=yandexHistoryFixture(t,{settings:{nextRunAt:new Date(START+HOUR).toISOString(),intervalSeconds:3600},
    behavior:()=>({job:Promise.resolve({complete:false,fetchSucceeded:false,retryAt:new Date(deadline).toISOString()})})});
  const f=schedulerFixture(t,[item]);await f.tick();
  const backfill={from:'2026-10-24',to:'2026-11-22',source:'automatic',purpose:'price-history'};
  assert.deepEqual(item.calls,[backfill]);
  const progress=item.saved.get('yandexOrderPriceBackfill');assert.deepEqual(progress.checked,[]);
  assert.equal(progress.nextAttemptAt,deadline);
  const next=schedulerFixture(t,[item],{time:deadline-30000});await next.tick();
  assert.equal(item.calls.length,1);
  next.advance(30000);item.settings.enabled=false;await next.tick();
  item.state.mode='demo';item.settings.enabled=true;await next.tick();
  item.state.mode='live';item.state.connected=false;await next.tick();assert.equal(item.calls.length,1);
  item.state.connected=true;item.behavior=null;await next.tick();await next.tick();
  assert.deepEqual(item.calls.at(-1),backfill);
  assert.equal(item.saved.get('yandexOrderPriceBackfill').pending,undefined);
});

test('Yandex fills unqueried order dates even when the store has no local rows, and respects confirmed empty periods',async t=>{
  const item=yandexHistoryFixture(t),db=item.app.store.db;
  db.exec('DELETE FROM order_meta; DELETE FROM order_sync');
  item.saved.set('yandexOrderPriceBackfill',{checked:[],nextAttemptAt:START+24*HOUR});
  db.prepare('INSERT INTO order_sync VALUES (?,?,?,?)').run('2026-10-01T14:00:00Z','2026-08-28','2026-10-01',
    JSON.stringify({segments:[{from:'2026-08-28',to:'2026-10-01',deliverySchema:'YANDEX',complete:true}]}));
  db.prepare('INSERT INTO order_sync VALUES (?,?,?,?)').run('2026-11-25T10:00:00Z','2026-10-04','2026-10-31',
    JSON.stringify({segments:[{from:'2026-10-04',to:'2026-10-31',deliverySchema:'YANDEX',complete:true}]}));
  const f=schedulerFixture(t,[item]);await f.tick();await f.tick();
  assert.deepEqual(item.calls.at(-1),{from:'2026-10-01',to:'2026-10-03',source:'automatic',purpose:'price-history'});
  const restarted=schedulerFixture(t,[item],{time:START+MINUTE});await restarted.tick();await restarted.tick();
  assert.deepEqual(item.calls.at(-1),{from:'2026-11-01',to:'2026-11-22',source:'automatic',purpose:'price-history'});
});

test('Yandex finance revisits all 90 Moscow dates, rotating recent reads across restarts and resuming after quota',async t=>{
  const item=shopFixture('y','yandex',{settings:{enabled:false},finance:{settings:{nextRunAt:new Date(START).toISOString()}}});
  const f=schedulerFixture(t,[item]);
  await f.tick();
  assert.deepEqual(item.financeCalls[0],{from:'2026-11-19',to:'2026-11-25',source:'automatic'});
  const pause=Date.parse('2026-11-25T10:00:00Z');
  item.financeBehavior=()=>({job:Promise.resolve({fetchSucceeded:false,complete:false,retryAt:new Date(pause).toISOString(),error:'quota'})});
  f.advance(15*MINUTE);await f.tick();
  assert.deepEqual(item.financeCalls[1],{from:'2026-10-20',to:'2026-11-18',source:'automatic'});
  const restarted=schedulerFixture(t,[item],{time:f.now()});
  await restarted.tick();assert.equal(item.financeCalls.length,2);
  item.financeBehavior=()=>({job:Promise.resolve({fetchSucceeded:true,complete:false,count:0})});
  restarted.set(pause);
  for(let i=0;i<7;i++){await restarted.tick();restarted.advance(15*MINUTE);}
  assert.deepEqual(item.financeCalls[2],item.financeCalls[0]);
  const ranges=item.saved.get('realtimeFinanceSchedule').yandexReads;
  for(let d=Date.parse('2026-08-28');d<=Date.parse('2026-11-25');d+=24*HOUR){
    const day=new Date(d).toISOString().slice(0,10);
    assert.ok(ranges.some(w=>w.from<=day&&w.to>=day),day);
  }
  const oldDate='2026-09-05',last=item.financeCalls.length;
  restarted.advance(7*24*HOUR);
  for(let i=0;i<7;i++){await restarted.tick();restarted.advance(15*MINUTE);}
  assert.ok(item.financeCalls.slice(last).some(w=>w.from<=oldDate&&w.to>=oldDate));
  assert.ok(item.financeCalls.every(w=>Date.parse(w.to)-Date.parse(w.from)<=29*24*HOUR));
});

test('Yandex upgrade resumes the nearest uncovered finance dates from an actual recent read, honoring disabled and quota states',async t=>{
  const time=Date.parse('2026-12-03T06:00:00Z'),at=new Date(time-HOUR).toISOString(),retry=new Date(time+HOUR).toISOString();
  for(const [saved,expected] of [
    [{lastSync:{from:'2026-11-27',to:'2026-12-03',at,count:48}},['2026-10-28','2026-11-26']],
    [{lastSync:{from:'2026-11-16',to:'2026-12-03',at,count:0}},['2026-10-17','2026-11-15']],
    [{realtimeFinanceSchedule:{lastRecentTo:'2026-12-03'}},['2026-10-28','2026-11-26']],
    [{lastSync:{from:'2026-12-01',to:'2026-12-03',at,count:2}},['2026-11-27','2026-12-03']],
    [{lastSync:{from:'2026-11-27',to:'2026-12-02',at,count:2}},['2026-11-27','2026-12-03']],
  ]){
    const item=shopFixture('y','yandex',{settings:{enabled:false},saved,
      finance:{settings:{enabled:false,nextRunAt:new Date(time).toISOString(),retryAt:retry}}});
    const f=schedulerFixture(t,[item],{time});await f.tick();
    item.financeSettings.enabled=true;await f.tick();f.advance(HOUR-1);await f.tick();
    assert.equal(item.financeCalls.length,0);
    f.advance(1);await f.tick();
    assert.deepEqual(item.financeCalls[0],{from:expected[0],to:expected[1],source:'automatic'});
  }
});

test('Yandex automatically backfills a year for each enabled shop and resumes from committed source coverage',async t=>{
  const dayMs=24*HOUR,day=offset=>new Date(START-offset*dayMs).toISOString().slice(0,10);
  const instant=new Date(START-HOUR).toISOString();
  const coverage=(from,to,at)=>['orders','services','payments'].map((source,i)=>({
    from,to,source,observedAt:at,status:['ACCESS_DENIED','NO_DATA','DONE'][i]
  }));
  const saved={realtimeFinanceSchedule:{yandexRecentTo:day(0),yandexReads:[{from:day(89),to:day(0),at:START-HOUR}]},
    financeSource:{reportCoverage:[
      ...coverage(day(119),day(90),instant),
      ...coverage(day(149),day(120),instant).filter(row=>row.source!=='payments'),
      ...coverage(day(179),day(150),new Date(START-31*dayMs).toISOString())
    ]}};
  const options={settings:{enabled:false},saved,finance:{settings:{nextRunAt:new Date(START).toISOString()}}};
  const item=shopFixture('child','yandex',options),disabled=shopFixture('child-off','yandex',options);
  disabled.financeSettings.enabled=false;
  item.financeBehavior=({from,to})=>{
    const state=item.saved.get('financeSource');
    state.reportCoverage.push(...coverage(from,to,new Date(clock.now()).toISOString()));
    return {job:Promise.resolve({fetchSucceeded:true,complete:false,count:0})};
  };
  let clock=schedulerFixture(t,[item,disabled]);await clock.tick();
  assert.deepEqual(item.financeCalls[0],{from:day(149),to:day(120),source:'automatic'});
  clock=schedulerFixture(t,[item,disabled],{time:START+15*MINUTE});
  // A restart preserves both the completed deep range and the turn for recent data.
  await clock.tick();
  assert.deepEqual(item.financeCalls[1],{from:day(6),to:day(0),source:'automatic'});
  for(let i=0;i<20;i++){clock.advance(15*MINUTE);await clock.tick();}
  const old=item.financeCalls.filter(w=>w.to<=day(90));
  assert.equal(old[1].to,day(150));assert.equal(old.at(-1).from,day(364));
  assert.ok(old.every(w=>Date.parse(w.to)-Date.parse(w.from)<=29*dayMs));
  assert.equal(new Set(old.map(w=>w.from+'|'+w.to)).size,old.length);
  assert.equal(disabled.financeCalls.length,0);
  const paused=shopFixture('blocked','yandex',{...options,finance:{settings:{retryAt:new Date(START+2*HOUR).toISOString(),nextRunAt:instant}}});
  const quota=schedulerFixture(t,[paused]);await quota.tick();quota.advance(HOUR);await quota.tick();
  assert.equal(paused.financeCalls.length,0);
  quota.advance(HOUR);await quota.tick();assert.equal(paused.financeCalls.length,1);
});

test('Ozon recent orders keep the three-day window while backfill rotates between idle shops',async t=>{
  const historyJob=deferred(),historyRange={from:'2026-10-18',to:'2026-10-18'};
  const create=id=>{
    const item=shopFixture(id,'ozon',{saved:{realtimeOrderSchedule:{lastWideAt:START-HOUR}},behavior:input=>({
      job:input.purpose==='history'?historyJob.promise:Promise.resolve({complete:true})
    })});
    item.app.ozonHistoryRange=()=>historyRange;
    return item;
  };
  const a=create('a'),b=create('b'),f=schedulerFixture(t,[a,b]);
  await f.tick();
  const recent={from:'2026-11-23',to:'2026-11-25',source:'automatic'};
  for(const item of [a,b])assert.deepEqual(item.calls,[recent]);
  const firstHistory=f.tick();
  try{
    await f.tick();
    assert.deepEqual(a.calls[1],{...historyRange,source:'automatic',purpose:'history'});
    assert.deepEqual(b.calls,[recent]);
    f.advance(MINUTE);await f.tick();
    assert.deepEqual(b.calls,[recent,recent]);
  }finally{historyJob.resolve({complete:true});await firstHistory;}
  assert.equal(Date.parse(a.settings.nextRunAt),START+MINUTE);
  await f.tick();
  assert.deepEqual(a.calls[2],recent);
  assert.deepEqual(b.calls[2],{...historyRange,source:'automatic',purpose:'history'});
});

test('Ozon backfill waits for healthy recent checks, expired quota and a free interval before finance',async t=>{
  const item=shopFixture('ozon','ozon',{finance:{settings:{nextRunAt:new Date(START+20000).toISOString()}}});
  item.app.ozonHistoryRange=()=>({from:'2026-10-18',to:'2026-10-18'});
  const f=schedulerFixture(t,[item]);
  await f.tick();await f.tick();assert.equal(item.calls.length,1);
  f.advance(20000);await f.tick();assert.equal(item.financeCalls.length,1);
  item.settings.retryAt=new Date(START+2*MINUTE).toISOString();await f.tick();
  assert.equal(item.calls.length,1);
  f.advance(100000);item.behavior=()=>({job:Promise.resolve({fetchSucceeded:false,error:'unavailable'})});
  await f.tick();await f.tick();assert.equal(item.calls.length,2);
  f.advance(2*MINUTE);item.behavior=null;
  await f.tick();await f.tick();
  assert.equal(item.calls[3].purpose,'history');
  assert.equal(Date.parse(item.settings.nextRunAt),f.now()+MINUTE);
});

test('wide history checks retain all thirty creation dates without altering short polling windows',async t=>{
  const item=shopFixture('one','ozon',{saved:{realtimeOrderSchedule:{lastWideAt:START-HOUR}}}),f=schedulerFixture(t,[item]);await f.tick();
  assert.deepEqual(item.calls[0],{from:'2026-10-27',to:'2026-11-25',source:'automatic'});
  f.advance(MINUTE);await f.tick();assert.equal(item.calls[1].from,'2026-11-23');assert.equal(item.saved.get('realtimeOrderSchedule').lastWideAt,START);
});

test('hourly wide scans cannot starve six-hour checks for older unresolved orders',async t=>{
  const item=shopFixture('one','ozon',{olderDates:['2026-09-09','2026-10-01']}),f=schedulerFixture(t,[item]);await f.tick();
  for(let hour=1;hour<=6;hour++){f.set(START+hour*HOUR);await f.tick();}
  f.advance(MINUTE);await f.tick();
  assert.ok(item.calls.some(call=>call.from==='2026-09-09'&&call.to==='2026-09-09'),'An older unresolved creation date must be refreshed after six hours even while hourly wide refreshes succeed.');
  f.advance(6*HOUR);await f.tick();f.advance(MINUTE);await f.tick();
  assert.ok(item.calls.some(call=>call.from==='2026-10-01'&&call.to==='2026-10-01'),'Older day cursor must rotate instead of repeatedly selecting only the first day.');
});

test('WB base token alternates a one-request current-day snapshot with an unfinished historical range',async t=>{
  const wb=shopFixture('wb','wb',{settings:{minimumIntervalSeconds:10800,effectiveIntervalSeconds:10800}});
  wb.app.pendingWbStatisticsRange=()=>({from:'2026-10-01',to:'2026-10-30'});
  const f=schedulerFixture(t,[wb]);
  await f.tick();assert.deepEqual([wb.calls[0].from,wb.calls[0].to],['2026-11-25','2026-11-25']);
  f.advance(3*HOUR);await f.tick();assert.deepEqual([wb.calls[1].from,wb.calls[1].to],['2026-10-01','2026-10-30']);
  f.advance(3*HOUR);await f.tick();assert.deepEqual([wb.calls[2].from,wb.calls[2].to],['2026-11-25','2026-11-25']);
});

test('WB discovers previously unseen dates inside retention and keeps recent polls ahead of another history window',async t=>{
  const baseline={lastWideAt:START,lastOlderAt:START-6*HOUR,olderCursor:''};
  const wb=shopFixture('wb','wb',{olderDates:['2026-06-01','2026-10-01'],saved:{realtimeOrderSchedule:baseline}}),ozon=shopFixture('ozon','ozon',{olderDates:['2026-06-01','2026-10-01'],saved:{realtimeOrderSchedule:baseline}}),f=schedulerFixture(t,[wb,ozon]);
  await f.tick();assert.equal(wb.calls[0].from,'2026-11-23');assert.equal(ozon.calls[0].from,'2026-06-01');
  f.advance(3*HOUR);await f.tick();assert.deepEqual(wb.calls[1],{from:'2026-08-28',to:'2026-09-26',source:'automatic'});
  f.advance(6*HOUR);await f.tick();assert.equal(wb.calls[2].to,'2026-11-25');
  const restarted=schedulerFixture(t,[wb],{time:f.now()+3*HOUR});await restarted.tick();
  assert.deepEqual(wb.calls[3],{from:'2026-09-27',to:'2026-10-26',source:'automatic'});
});

test('WB history skips verified manual ranges, retries failed gaps and ignores partial audit evidence',async t=>{
  const wb=shopFixture('wb','wb',{settings:{effectiveIntervalSeconds:10800}});
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());wb.app.store.db=db;
  db.exec('CREATE TABLE order_sync(date_from TEXT,date_to TEXT,created_at TEXT,coverage TEXT); CREATE TABLE order_meta(mode TEXT,order_date TEXT,value TEXT)');
  const add=(from,to,sourceComplete,missingDateCount)=>db.prepare('INSERT INTO order_sync VALUES(?,?,?,?)').run(from,to,new Date(START).toISOString(),
    JSON.stringify({segments:[{from,to,deliverySchema:'WB',sellerMarket:'ru',sourceComplete,errorCode:'SOURCE_LIMITED',missingDateCount}]}));
  add('2026-08-28','2026-09-10',true,0);
  add('2026-09-11','2026-09-12',false,0);
  add('2026-09-13','2026-09-14',true,1);
  add('2026-09-15','2026-09-20',true,0);
  const f=schedulerFixture(t,[wb]);
  await f.tick();
  wb.behavior=()=>({job:Promise.resolve({fetchSucceeded:false,complete:false})});
  f.advance(3*HOUR);await f.tick();
  const gap={from:'2026-09-11',to:'2026-09-14',source:'automatic'};
  assert.deepEqual(wb.calls[1],gap);assert.ok(!wb.saved.get('realtimeOrderSchedule').wbStatisticsDays.includes(gap.from));
  wb.behavior=null;f.advance(6*HOUR);await f.tick();assert.equal(wb.calls[2].to,'2026-11-25');
  f.advance(3*HOUR);await f.tick();assert.deepEqual(wb.calls[3],gap);
});

test('close waits for the accepted job and prevents all subsequent scheduled work',async t=>{
  const pending=deferred(),item=shopFixture('one','ozon',{behavior:()=>({job:pending.promise})}),f=schedulerFixture(t,[item]);
  const tick=f.tick();let closed=false;const closing=f.scheduler.close().then(()=>{closed=true;});await Promise.resolve();assert.equal(closed,false);
  pending.resolve({complete:true});await tick;await closing;assert.equal(closed,true);
  f.advance(HOUR);await f.tick();f.scheduler.start();await f.tick();assert.equal(item.calls.length,1);
});

test('automatic finance waits one minute at startup then uses fifteen-minute or WB hourly floor',async t=>{
  const ozon=shopFixture('a','ozon',{settings:{enabled:false},finance:{settings:{intervalSeconds:60}}}),wb=shopFixture('b','wb',{settings:{enabled:false},finance:{settings:{intervalSeconds:60}}}),f=schedulerFixture(t,[ozon,wb]);
  await f.tick();assert.equal(ozon.financeCalls.length,0);assert.equal(wb.financeCalls.length,0);
  f.advance(MINUTE-1);await f.tick();assert.equal(ozon.financeCalls.length,0);
  f.advance(1);await f.tick();await f.tick();
  assert.equal(ozon.financeCalls.length,1);assert.equal(wb.financeCalls.length,1);
  assert.equal(Date.parse(ozon.financeSettings.nextRunAt),f.now()+15*MINUTE);
  assert.equal(Date.parse(wb.financeSettings.nextRunAt),f.now()+HOUR);
});

test('disabled automatic finance leaves order updates enabled and skips blocked data modes',async t=>{
  const own=shopFixture('a','ozon',{finance:{settings:{enabled:false}}}),demo=shopFixture('b','ozon',{runtime:{mode:'demo'},finance:{}}),empty=shopFixture('c','ozon',{runtime:{connected:false},finance:{}}),f=schedulerFixture(t,[own,demo,empty]);
  await f.tick();f.advance(HOUR);await f.tick();
  assert.equal(own.calls.length,2);assert.equal(own.financeCalls.length,0);assert.equal(own.financeSettings.status,'disabled');
  assert.equal(demo.financeCalls.length,0);assert.equal(demo.financeSettings.status,'demo');assert.equal(demo.financeSettings.nextRunAt,null);
  assert.equal(empty.financeCalls.length,0);assert.equal(empty.financeSettings.status,'unconfigured');
});

test('finance and orders share the per-shop lock without starvation',async t=>{
  const pending=deferred(),item=shopFixture('one','ozon',{finance:{settings:{nextRunAt:new Date(START).toISOString()},behavior:()=>({job:pending.promise})}}),f=schedulerFixture(t,[item]);
  const first=f.tick();await f.tick();assert.equal(item.financeCalls.length,1);assert.equal(item.calls.length,0);
  pending.resolve({complete:true});await first;await f.tick();assert.equal(item.calls.length,1);
  item.state.sync.running=true;f.advance(HOUR);await f.tick();assert.equal(item.financeCalls.length,1);assert.equal(item.calls.length,1);
  item.state.sync.running=false;await f.tick();assert.equal(item.calls.length,2);
  await f.tick();assert.equal(item.financeCalls.length,2);
});

test('finance recent window spans seven Moscow dates and daily catch-up covers thirty days',async t=>{
  const item=shopFixture('one','ozon',{settings:{enabled:false},finance:{settings:{nextRunAt:new Date(START).toISOString()}}}),f=schedulerFixture(t,[item]);
  await f.tick();assert.deepEqual(item.financeCalls[0],{from:'2026-11-19',to:'2026-11-25',source:'automatic'});
  f.advance(24*HOUR);await f.tick();assert.deepEqual(item.financeCalls[1],{from:'2026-10-28',to:'2026-11-26',source:'automatic'});
  f.advance(15*MINUTE);await f.tick();assert.deepEqual(item.financeCalls[2],{from:'2026-11-20',to:'2026-11-26',source:'automatic'});
});

test('WB empty weekly reports trigger bounded historical windows alternating with current rechecks',async t=>{
  const item=shopFixture('cn','wb',{settings:{enabled:false},saved:{settings:{wbSellerMarket:'cn'}},
    finance:{settings:{nextRunAt:new Date(START).toISOString()},behavior:()=>({job:Promise.resolve({fetchSucceeded:true,reportPending:true,complete:false})})}});
  const f=schedulerFixture(t,[item]);
  await f.tick();
  f.advance(HOUR);await f.tick();
  assert.deepEqual(item.financeCalls.map(({from,to})=>[from,to]),[['2026-11-16','2026-11-25'],['2026-10-17','2026-11-15']]);
  const restarted=schedulerFixture(t,[item],{time:f.now()+HOUR});
  await restarted.tick();
  assert.deepEqual(item.financeCalls[2],item.financeCalls[0]);
  const retry=new Date(restarted.now()+13*HOUR).toISOString();
  item.financeBehavior=()=>({job:Promise.resolve({fetchSucceeded:false,error:'quota',retryAt:retry})});
  restarted.advance(HOUR);await restarted.tick();
  assert.equal(item.financeCalls[3].to,'2026-10-16');
  restarted.advance(10*HOUR);await restarted.tick();assert.equal(item.financeCalls.length,4);
  item.financeBehavior=()=>({job:Promise.resolve({fetchSucceeded:true,count:3,complete:false})});
  restarted.set(Date.parse(retry));await restarted.tick();
  assert.deepEqual(item.financeCalls[4],item.financeCalls[3]);
  for(let n=0;n<30;n++){restarted.advance(HOUR);await restarted.tick();}
  const schedule=item.saved.get('realtimeFinanceSchedule:cn');
  assert.equal(schedule.historyTo,undefined);
  assert.ok(schedule.historyFinishedAt);
  const oldest=Date.parse('2025-11-26'),today=Date.parse('2026-11-25');
  for(const {from,to} of item.financeCalls){
    assert.ok(Date.parse(from)>=oldest);
    assert.ok(Date.parse(to)-Date.parse(from)<=29*24*HOUR);
  }
  assert.ok(item.financeCalls.some(({to,from})=>Date.parse(to)<today-300*24*HOUR&&Date.parse(from)<today-350*24*HOUR));
});

test('WB weekly finance starts history after a populated recent window, including a resume across midnight',async t=>{
  const item=shopFixture('wb','wb',{settings:{enabled:false},finance:{settings:{nextRunAt:new Date(START).toISOString()}}});
  item.financeBehavior=()=>({job:Promise.resolve({from:'2026-11-16',to:'2026-11-24',taskSource:'automatic',fetchSucceeded:true,count:12})});
  const f=schedulerFixture(t,[item]);
  await f.tick();
  assert.equal(item.saved.get('realtimeFinanceSchedule:ru').lastRecentTo,'2026-11-24');
  f.advance(HOUR);
  item.financeBehavior=undefined;
  await f.tick();
  assert.deepEqual(item.financeCalls[1],{from:'2026-10-17',to:'2026-11-15',purpose:'history',source:'automatic'});
  f.set(Date.parse('2026-11-30T08:00:00Z'));
  await f.tick();
  assert.equal(item.financeCalls[2].purpose,'recent');
  assert.ok(item.financeCalls[2].from<='2026-11-23'&&item.financeCalls[2].to==='2026-11-30');
});

test('a resumed manual WB range cannot seed the automated history cursor',async t=>{
  const item=shopFixture('wb','wb',{settings:{enabled:false},finance:{settings:{nextRunAt:new Date(START).toISOString()},
    behavior:()=>({job:Promise.resolve({from:'2026-09-01',to:'2026-09-30',taskSource:'manual',fetchSucceeded:true,count:50})})}});
  const f=schedulerFixture(t,[item]);
  await f.tick();
  assert.equal(item.saved.get('realtimeFinanceSchedule:ru'),undefined);
  f.advance(HOUR);
  await f.tick();
  assert.equal(item.financeCalls[1].purpose,'recent');
});

test('finance failures back off up to four hours and successful partial sources recover',async t=>{
  const item=shopFixture('one','ozon',{settings:{enabled:false},finance:{settings:{nextRunAt:new Date(START).toISOString()},behavior:()=>({job:Promise.resolve({complete:false,fetchSucceeded:false,error:'finance unavailable'})})}}),f=schedulerFixture(t,[item]);
  for(const delay of [30*MINUTE,HOUR,2*HOUR,4*HOUR,4*HOUR]){const current=f.now();await f.tick();assert.equal(item.financeSettings.status,'backoff');assert.equal(item.financeSettings.lastError,'finance unavailable');assert.equal(Date.parse(item.financeSettings.nextRunAt),current+delay);f.set(Date.parse(item.financeSettings.nextRunAt));}
  item.financeBehavior=()=>({job:Promise.resolve({complete:false,fetchSucceeded:true})});await f.tick();
  assert.equal(item.financeSettings.failures,0);assert.equal(item.financeSettings.lastError,null);assert.equal(item.financeSettings.status,'waiting');assert.equal(Date.parse(item.financeSettings.nextRunAt),f.now()+15*MINUTE);
});

test('finance manual lock race retries without counting failures or altering stored errors',async t=>{
  const item=shopFixture('one','ozon',{settings:{enabled:false},finance:{settings:{nextRunAt:new Date(START).toISOString(),failures:2,lastError:'prior finance error'},behavior:()=>{throw Object.assign(new Error('busy'),{status:409});}}}),f=schedulerFixture(t,[item]);
  await f.tick();assert.equal(item.financeSettings.failures,2);assert.equal(item.financeSettings.lastError,'prior finance error');assert.equal(item.financeSettings.status,'waiting');assert.equal(Date.parse(item.financeSettings.nextRunAt),START+15000);
});

test('finance restart preserves its persisted due date without an immediate request burst',async t=>{
  const item=shopFixture('one','ozon',{settings:{enabled:false},finance:{settings:{nextRunAt:new Date(START+2*HOUR).toISOString()}}}),f=schedulerFixture(t,[item]);
  await f.tick();assert.equal(item.financeCalls.length,0);f.advance(2*HOUR-1);await f.tick();assert.equal(item.financeCalls.length,0);f.advance(1);await f.tick();assert.equal(item.financeCalls.length,1);
});

test('graceful scheduler close waits for finance and cannot start another order job',async t=>{
  const pending=deferred(),item=shopFixture('one','ozon',{finance:{settings:{nextRunAt:new Date(START).toISOString()},behavior:()=>({job:pending.promise})}}),f=schedulerFixture(t,[item]);
  const first=f.tick();let closed=false;const closing=f.scheduler.close().then(()=>{closed=true;});await Promise.resolve();assert.equal(closed,false);
  pending.resolve({complete:true});await first;await closing;assert.equal(closed,true);f.advance(24*HOUR);await f.tick();
  assert.equal(item.financeCalls.length,1);assert.equal(item.calls.length,0);
});
