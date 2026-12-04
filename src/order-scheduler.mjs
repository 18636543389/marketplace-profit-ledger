import {wbFinanceWeek} from './wb-finance-task.mjs';

const DAY=86400000,HOUR=3600000;
const iso=ms=>new Date(ms).toISOString();
const moscowDay=ms=>new Date(ms).toLocaleDateString('sv-SE',{timeZone:'Europe/Moscow'});
const before=(day,days)=>new Date(Date.parse(day+'T12:00:00Z')-days*DAY).toISOString().slice(0,10);
function wbStatisticsGap(store,schedule,today){
  const first=before(today,89),last=before(today,30);
  const read=new Set(schedule.wbStatisticsDays||[]);
  // Manual reads and existing installations can already have confirmed these dates.
  const ranges=store.db.prepare(`SELECT DISTINCT json_extract(s.value,'$.from') AS first,
    min(json_extract(s.value,'$.to'),coalesce(date(json_extract(s.value,'$.statisticsStartedAt')/1000,'unixepoch','+3 hours','-1 day'),
      date(h.created_at,'+3 hours','-1 day'))) AS last
    FROM order_sync h, json_each(h.coverage,'$.segments') s
    WHERE h.date_to>=? AND h.date_from<=? AND json_extract(s.value,'$.deliverySchema')='WB'
    AND json_extract(s.value,'$.sourceComplete')=1 AND json_extract(s.value,'$.errorCode')='SOURCE_LIMITED'
    AND json_extract(s.value,'$.sellerMarket')=?
    AND coalesce(json_extract(s.value,'$.missingDateCount'),0)=0`).all(first,last,store.get('settings',{}).wbSellerMarket==='cn'?'cn':'ru');
  let from=null,to=null;
  for(let date=first;date<=last;date=before(date,-1)){
    if(read.has(date)||ranges.some(range=>range.first<=date&&date<=range.last)){
      if(from)break;
      continue;
    }
    from??=date;to=date;
    if(to===before(from,-29))break;
  }
  return from?{from,to,kind:'wbHistory'}:null;
}
function nextAttempt(time,delay,platform,retryAt){
  const retry=Date.parse(retryAt)||0;
  if(platform==='wb' && retry>time)return retry;
  return Math.max(time+delay*1000,retry);
}

// Calendar coverage is independent of the orders already in SQLite. In
// particular an untouched period has no local order numbers to search for.
function firstYandexGap(ranges,first,last,newestFirst=false,alsoChecked=()=>false){
  let start=null,end=null,count=0;
  const step=newestFirst?1:-1;
  for(let date=newestFirst?last:first;date>=first&&date<=last;date=before(date,step)){
    if(alsoChecked(date)||ranges.some(window=>window.from<=date&&window.to>=date)){
      if(start)break;
      continue;
    }
    start??=date;end=date;
    if(++count===30)break;
  }
  if(!start)return null;
  return newestFirst?{from:end,to:start}:{from:start,to:end};
}

function yandexFinanceGap(store,schedule,time,today,recentReads){
  if(schedule.yandexRecentTo!==today||schedule.yandexHistoryAttempt)return null;
  // Manual and automatic syncs write these statuses in the same transaction
  // as their data. An explicit denial or empty report completes that source's
  // attempt for the refresh period. An absent source still needs to be read.
  const coverage=store.get('financeSource',{})?.reportCoverage||[];
  const sources=['orders','services','payments'];
  const checkedSince=cutoff=>{
    const bySource=sources.map(source=>coverage.filter(row=>row.source===source&&
      ['DONE','NO_DATA','ACCESS_DENIED'].includes(row.status)&&Date.parse(row.observedAt)>cutoff&&Date.parse(row.observedAt)<=time));
    return date=>bySource.every(rows=>rows.some(row=>row.from<=date&&row.to>=date));
  };
  const standard=firstYandexGap(recentReads,before(today,89),before(today,7),true,checkedSince(time-7*DAY));
  if(standard)return standard;
  return firstYandexGap([],before(today,364),before(today,90),true,checkedSince(time-30*DAY));
}

const yandexPricesKey='yandexOrderPriceBackfill';
function yandexPriceRange(store,time){
  const today=moscowDay(time),oldest=before(today,364);
  const settings=store.get('settings',{});
  const checkCurrency=settings.yandexBusinessCurrency==='CNY'||settings.yandexSellerMarket==='cn';
  const saved=store.get(yandexPricesKey,{});
  const state=checkCurrency&&!saved.checkCurrency?{}:saved;
  // Old idle price-only scans could sleep for a day without ever checking
  // empty local periods. Resume their date discovery once after upgrading.
  if(state.nextAttemptAt>time&&(state.checkedCalendar||state.pending))return null;
  if(state.pending?.from>=oldest&&state.pending.to<=today)return state.pending;
  // Some historical orders may have disappeared from the current platform feed.
  // Remember completely read windows so those rows cannot trap the scan.
  const checked=(state.checked||[]).filter(window=>window.to>=oldest);
  const row=store.db.prepare(`SELECT max(order_date) AS latest FROM order_meta
    WHERE mode='live' AND order_date BETWEEN ? AND ? AND (json_extract(value,'$.yandexItemPricesChecked') IS NOT 1
      OR (?=1 AND json_extract(value,'$.yandexCurrencyPricesChecked') IS NOT 1
        AND EXISTS (SELECT 1 FROM json_each(order_meta.value,'$.products') p WHERE json_extract(p.value,'$.yandexMerchandiseAmount') IS NULL)))
    AND NOT EXISTS (SELECT 1 FROM json_each(?) w WHERE order_date BETWEEN json_extract(w.value,'$.from') AND json_extract(w.value,'$.to'))`)
    .get(oldest,today,Number(checkCurrency),JSON.stringify(checked));
  if(!row.latest){
    const first=before(today,89),last=before(today,3);
    let gap=firstYandexGap(checked,first,last);
    if(gap){
      // A report last read partway through a Moscow day cannot close that
      // particular day. Later orders may still have been placed that evening.
      const confirmed=store.db.prepare(`SELECT DISTINCT json_extract(s.value,'$.from') AS "from",
        min(json_extract(s.value,'$.to'),date(h.created_at,'+3 hours','-1 day')) AS "to"
        FROM order_sync h,json_each(h.coverage,'$.segments') s WHERE h.date_from<=? AND h.date_to>=?
        AND json_extract(s.value,'$.deliverySchema')='YANDEX' AND json_extract(s.value,'$.complete')=1`).all(last,first);
      gap=firstYandexGap([...checked,...confirmed],first,last);
      if(gap)return gap;
    }
    store.set(yandexPricesKey,{checked,checkCurrency,checkedCalendar:true,nextAttemptAt:time+DAY});
    return null;
  }
  const first=before(row.latest,29);
  return {from:first<oldest?oldest:first,to:row.latest};
}
function recordYandexPriceRead(store,range,result,time){
  const state=store.get(yandexPricesKey,{}),oldest=before(moscowDay(time),364);
  const settings=store.get('settings',{}),checkCurrency=settings.yandexBusinessCurrency==='CNY'||settings.yandexSellerMarket==='cn';
  const checked=(checkCurrency&&!state.checkCurrency?[]:state.checked||[]).filter(window=>window.to>=oldest);
  if(result.complete){
    const lastComplete=before(moscowDay(time),1),to=range.to<lastComplete?range.to:lastComplete;
    if(range.from<=to)checked.push({...range,to});
    store.set(yandexPricesKey,{checked,checkCurrency,checkedCalendar:true,nextAttemptAt:time+60000});
  }else{
    const failures=Math.min((state.failures||0)+1,8);
    const nextAttemptAt=Math.max(Date.parse(result.retryAt)||0,time+Math.min(6*HOUR,60000*2**failures));
    store.set(yandexPricesKey,{checked,checkCurrency,pending:range,failures,nextAttemptAt});
  }
}

// Allow independent shops to check orders while another shop fetches a long
// financial report. Keep separate limits and retain createApp's per-shop lock.
export function createOrderScheduler({shops,now=Date.now,tickMs=5000,initialDelayMs=10000}={}){
  if(typeof shops!=='function')throw new Error('Order scheduler needs a shop provider.');
  const slots=new Map(),activeWb=new Map(),firstWbCheck=now()+initialDelayMs;
  const active={order:new Map(),finance:new Map()},limits={order:2,finance:1};
  let timer=null,closed=false,activeFunds=null,historyRunning=false;
  function update(app,patch,current=app.realtimeSettings()){
    if(Object.entries(patch).some(([key,value])=>current[key]!==value))app.setRealtimeState(patch);
  }
  function rangeFor(shop,app,time){
    const today=moscowDay(time),recent={from:before(today,2),to:today,kind:'recent'};
    if(shop.platform==='ozon'&&app.ozonHistoryRange)return recent;
    const schedule=app.store.get('realtimeOrderSchedule',{});
    if(shop.platform==='wb'){
      // Base tokens only allow one statistics request per three hours. A daily
      // snapshot needs one slot. Give the next slot back to outstanding pages.
      if(app.realtimeSettings().minimumIntervalSeconds>=10800 &&
        (!schedule.wbDayAttemptAt || time-schedule.wbDayAttemptAt>=6*HOUR))
        return {from:today,to:today,kind:'wbDay'};
      const resume=app.pendingWbStatisticsRange?.(time);
      if(resume)return {...resume,kind:'resume'};
      if(!schedule.wbRecentReadAt)return recent;
      if(time-(schedule.wbHistoryAttemptAt||0)>=6*HOUR&&schedule.wbRecentReadAt>=(schedule.wbHistoryAttemptAt||0)){
        const gap=wbStatisticsGap(app.store,schedule,today);
        if(gap)return gap;
      }
    }
    if(schedule.lastWideAt&&time-schedule.lastWideAt>=HOUR)return {from:before(today,29),to:today,kind:'wide'};
    if(schedule.lastWideAt&&time-(schedule.lastOlderAt||schedule.lastWideAt)>=6*HOUR){
      const earliest=before(today,shop.platform==='wb'?89:365),cutoff=before(today,29);
      const candidates=app.store.db.prepare("SELECT DISTINCT order_date date FROM order_meta WHERE mode='live' AND order_date>=? AND order_date<? AND lower(COALESCE(json_extract(value,'$.status'),'')) NOT IN ('delivered','cancelled','canceled','returned','rejected') ORDER BY order_date").all(earliest,cutoff).map(row=>row.date);
      const day=candidates.find(value=>value>(schedule.olderCursor||''))||candidates[0];
      if(day)return {from:day,to:day,kind:'older'};
    }
    return recent;
  }
  async function execute(shop,app,slot,time){
    const interval=slot.interval,range=rangeFor(shop,app,time);
    try{
      update(app,{status:'running',nextRunAt:null});
      const {job}=await app.startOrderSync({from:range.from,to:range.to,source:'automatic'});
      if(range.kind==='wbDay'){
        app.store.set('realtimeOrderSchedule',{...app.store.get('realtimeOrderSchedule',{}),wbDayAttemptAt:time});
      }
      if(range.kind==='wbHistory'){
        const schedule=app.store.get('realtimeOrderSchedule',{});
        app.store.set('realtimeOrderSchedule',{...schedule,wbHistoryAttemptAt:time});
      }
      const result=await job,finished=now(),settings=app.realtimeSettings();
      const fetched=result.fetchSucceeded??result.complete;
      const failures=fetched?0:Math.min(10,(settings.failures||0)+1);
      const delay=fetched?interval:Math.min(15*60,interval*2**Math.min(failures,5));
      slot.due=nextAttempt(finished,delay,shop.platform,result.retryAt);
      slot.recentSucceeded=fetched&&range.kind==='recent';
      if(fetched&&!(shop.platform==='ozon'&&app.ozonHistoryRange)){
        const schedule=app.store.get('realtimeOrderSchedule',{});
        if(shop.platform==='wb'){
          const today=moscowDay(time),first=before(today,89);
          const days=new Set((schedule.wbStatisticsDays||[]).filter(date=>date>=first&&date<today));
          // The current Moscow day may still gain orders after this source snapshot.
          const snapshotDay=result.statisticsStartedAt?moscowDay(result.statisticsStartedAt):today;
          for(let date=range.from<first?first:range.from;date<=range.to&&date<snapshotDay;date=before(date,-1))days.add(date);
          schedule.wbStatisticsDays=[...days].sort();
          if(range.to>=before(today,1))schedule.wbRecentReadAt=finished;
        }
        if(!schedule.lastWideAt)schedule.lastWideAt=finished-(HOUR-10*60000);
        if(!schedule.lastOlderAt)schedule.lastOlderAt=finished;
        if(range.kind==='wide'||range.kind==='resume'&&Date.parse(range.to)-Date.parse(range.from)>=29*DAY&&range.to>=before(moscowDay(time),1))schedule.lastWideAt=finished;
        if(range.kind==='older'){schedule.lastOlderAt=finished;schedule.olderCursor=range.from;}
        app.store.set('realtimeOrderSchedule',schedule);
      }
      update(app,{failures,lastError:fetched?null:result.error||'订单来源暂未完整返回，稍后重试。',status:settings.enabled?(fetched?'waiting':'backoff'):'disabled',nextRunAt:settings.enabled?iso(slot.due):null});
    }catch(error){
      slot.recentSucceeded=false;
      const busy=error.status===409;
      const current=app.realtimeSettings(),failures=busy?(current.failures||0):Math.min(10,(current.failures||0)+1);
      slot.due=nextAttempt(now(),busy?15:Math.min(900,interval*2**Math.min(failures,5)),shop.platform,error.retryAt);
      update(app,{failures,status:busy?'waiting':'backoff',nextRunAt:iso(slot.due),...(busy?{}:{lastError:'自动订单更新暂不可用，请检查店铺连接。'})});
    }
  }
  async function executeFinance(shop,app,slot){
    const settings=()=>app.financeRealtimeSettings();
    const set=patch=>app.setFinanceRealtimeState(patch);
    const wb=shop.platform==='wb';
    const scheduleKey=wb?'realtimeFinanceSchedule:'+ (app.store.get('settings',{}).wbSellerMarket==='cn'?'cn':'ru'):'realtimeFinanceSchedule';
    const time=now(),today=moscowDay(time),schedule=app.store.get(scheduleKey,{});
    const yandex=shop.platform==='yandex';
    if(yandex&&!schedule.yandexReads){
      // lastSync is written only when the shop's finance transaction commits.
      // Older installations did not persist our list of refreshed dates.
      const lastSync=app.store.get('lastSync',{}),at=Date.parse(lastSync?.at);
      schedule.yandexReads=[];
      if(at>time-7*DAY&&at<=time&&lastSync.from<=lastSync.to&&lastSync.to<=today){
        schedule.yandexReads.push({from:lastSync.from,to:lastSync.to,at});
        if(lastSync.to===today&&lastSync.from<=before(today,6))schedule.yandexRecentTo=today;
      }
      if(schedule.lastRecentTo===today)schedule.yandexRecentTo=today;
    }
    const freshYandexRanges=yandex?(schedule.yandexReads||[]).filter(range=>range.at>time-7*DAY&&range.to>=before(today,89)):[];
    // Keep a current read between historical attempts, even when an old
    // report fails repeatedly. Never use an order date as proof of settlement.
    const yandexGap=yandex&&yandexFinanceGap(app.store,schedule,time,today,freshYandexRanges);
    const wide=schedule.lastWideAt&&now()-schedule.lastWideAt>=24*HOUR;
    const oldest=before(today,364);
    // A weekly report can refer to any date of the previous completed Moscow week.
    const week=wb?wbFinanceWeek(today):null;
    const history=wb&&schedule.lastRecentTo>=week.monday&&!schedule.lastWasHistory&&schedule.historyTo>=oldest&&schedule.historyTo<today;
    const to=yandexGap?yandexGap.to:history?schedule.historyTo:today;
    const start=before(to,history||wide?29:wb?week.windowDays-1:6);
    const from=yandexGap?yandexGap.from:start<oldest?oldest:start;
    try{
      set({status:'running',nextRunAt:null});
      const {job}=await app.startFinanceSync({from,to,source:'automatic',...(wb?{purpose:history?'history':'recent'}:{})});
      if(yandex){
        schedule.yandexHistoryAttempt=Boolean(yandexGap);
        app.store.set(scheduleKey,schedule);
      }
      const result=await job;
      const success=result.fetchSucceeded??result.complete,finished=now();
      const failures=success?0:Math.min(10,(settings().failures||0)+1);
      slot.due=nextAttempt(finished,success?slot.interval:Math.min(4*3600,slot.interval*2**Math.min(failures,5)),shop.platform,result.retryAt);
      const sameRange=!result.from||(result.from===from&&result.to===to);
      if(success&&!result.daily&&(sameRange||(wb&&result.taskSource==='automatic'))){
        // A quota can postpone the terminal page until after midnight. Advance
        // from the dates actually read, not from today's proposed window.
        const readFrom=result.from||from,readTo=result.to||to;
        const readHistory=sameRange?history:readTo===schedule.historyTo;
        if(!readHistory&&!yandexGap&&(!schedule.lastWideAt||readFrom<=before(readTo,29)))schedule.lastWideAt=finished;
        if(yandex){
          if(!yandexGap)schedule.yandexRecentTo=readTo;
          const range={from:readFrom,to:readTo,at:finished};
          schedule.yandexReads=[...freshYandexRanges.filter(old=>old.from<readFrom||old.to>readTo),range];
        }
        if(wb){
          if(readHistory)schedule.historyTo=before(readFrom,1);
          else {
            schedule.lastRecentTo=readTo;
            if(!schedule.historyTo && finished-(schedule.historyFinishedAt||0)>=30*DAY)schedule.historyTo=before(readFrom,1);
          }
          if(schedule.historyTo&&schedule.historyTo<oldest){
            delete schedule.historyTo;
            schedule.historyFinishedAt=finished;
          }
          schedule.lastWasHistory=Boolean(readHistory);
        }
        app.store.set(scheduleKey,schedule);
      }
      set({failures,lastError:success?null:result.error||'财务暂时无法更新，原账本已保留。',status:settings().enabled?(success?'waiting':'backoff'):'disabled',nextRunAt:settings().enabled?iso(slot.due):null});
    }catch(error){
      const busy=error.status===409,failures=busy?(settings().failures||0):Math.min(10,(settings().failures||0)+1);
      slot.due=nextAttempt(now(),busy?15:Math.min(4*3600,slot.interval*2**Math.min(failures,5)),shop.platform,error.retryAt);
      set({failures,status:busy?'waiting':'backoff',nextRunAt:iso(slot.due),...(busy?{}:{lastError:'自动财务更新暂不可用，请检查店铺连接。'})});
    }
  }
  function pollWbSource(key,stores){
    if(activeWb.has(key))return;
    const time=now(),due=[];
    for(const {app,shop,runtime} of stores){
      if(!app.wbOrderSources?.[key])continue;
      const source=runtime.realtime[key];
      if(!source.enabled||source.running||!runtime.connected||runtime.mode==='demo')continue;
      const next=Math.max(firstWbCheck,Date.parse(source.nextRunAt)||0);
      if(next<=time)due.push({app,shop,next});
    }
    due.sort((a,b)=>a.next-b.next||a.shop.id.localeCompare(b.shop.id));
    if(due.length)activeWb.set(key,due[0].app.wbOrderSources[key].start({source:'automatic'}).then(({job})=>job).catch(()=>{}).finally(()=>activeWb.delete(key)));
  }
  function pollHistory(candidates,time){
    if(historyRunning||active.order.size>=limits.order)return;
    candidates.sort((a,b)=>(a.slot.lastHistoryAttempt||0)-(b.slot.lastHistoryAttempt||0)||a.shop.id.localeCompare(b.shop.id));
    for(const {shop,app,slot} of candidates){
      if(active.order.has(shop.id)||active.finance.has(shop.id))continue;
      const yandex=shop.platform==='yandex';
      const range=yandex?yandexPriceRange(app.store,time):app.ozonHistoryRange(time);
      if(!range)continue;
      slot.lastHistoryAttempt=time;
      historyRunning=true;
      const job=app.startOrderSync({...range,source:'automatic',purpose:yandex?'price-history':'history'})
        .then(({job})=>job)
        .then(result=>{if(yandex)recordYandexPriceRead(app.store,range,result,now());})
        .catch(error=>{if(yandex&&error.status!==409)recordYandexPriceRead(app.store,range,{complete:false,retryAt:error.retryAt},now());})
        .finally(()=>{historyRunning=false;active.order.delete(shop.id);});
      active.order.set(shop.id,job);
      return job;
    }
  }
  async function tick(){
    if(closed)return;
    const stores=shops().map(({shop,app})=>({shop,app,runtime:app.runtime()}));
    pollWbSource('wbFbs',stores);
    pollWbSource('wbFeed',stores);
    pollWbSource('wbSalesReference',stores);
    if(!activeFunds&&now()>=firstWbCheck){
      const today=moscowDay(now());
      const due=stores.filter(({shop,app,runtime})=>shop.platform!=='yandex'&&app.refreshFunds&&runtime.connected&&runtime.mode!=='demo'&&(runtime.financeRealtime??app.financeRealtimeSettings()).enabled)
        .map(({app})=>({app,at:Date.parse(app.store.get('fundSyncState',{}).nextRunAt)||0})).filter(item=>item.at<=now()).sort((a,b)=>a.at-b.at);
      for(const {app} of due){
        const job=app.refreshFunds({from:before(today,364),to:today,source:'automatic'});
        if(job){activeFunds=job.finally(()=>{activeFunds=null;});break;}
      }
    }
    const time=now(),eligible=[],history=[];
    for(const {shop,app,runtime} of stores){
      if(active.order.has(shop.id)||active.finance.has(shop.id))continue;
      const settings=runtime.realtime??app.realtimeSettings();
      let financeDue=Infinity;
      if(typeof app.financeRealtimeSettings==='function'){
        const finance=runtime.financeRealtime??app.financeRealtimeSettings(),key=shop.id+':finance';
        const interval=Math.max(shop.platform==='wb'?3600:900,finance.effectiveIntervalSeconds||finance.intervalSeconds||900);
        const signature=JSON.stringify([finance.enabled,interval,runtime.connected,runtime.mode]);
        let slot=slots.get(key);
        if(!slot){const saved=Date.parse(finance.nextRunAt);slot={due:Number.isFinite(saved)?Math.max(time+initialDelayMs,Math.min(saved,time+Math.max(4*HOUR,interval*1000))):time+Math.max(initialDelayMs,60000),signature,interval};slots.set(key,slot);}
        else if(slot.signature!==signature){slot.signature=signature;slot.interval=interval;slot.due=time+initialDelayMs;}
        slot.due=Math.max(slot.due,Date.parse(finance.retryAt)||0,Date.parse(finance.nextAllowedAt)||0);
        if(finance.enabled)financeDue=slot.due;
        const patch=!finance.enabled||!runtime.connected||runtime.mode==='demo'?{nextRunAt:null,status:!finance.enabled?'disabled':runtime.mode==='demo'?'demo':'unconfigured'}:{nextRunAt:iso(slot.due)};
        if(Object.entries(patch).some(([name,value])=>finance[name]!==value))app.setFinanceRealtimeState(patch);
        if(finance.enabled&&runtime.connected&&runtime.mode!=='demo'&&!runtime.sync.running&&!runtime.orderSync.running&&time>=slot.due)eligible.push({shop,app,slot,kind:'finance'});
      }
      const interval=Math.max(shop.platform==='wb'?300:60,settings.effectiveIntervalSeconds||settings.intervalSeconds||60);
      const signature=JSON.stringify([settings.enabled,interval,runtime.connected,runtime.mode]);
      let slot=slots.get(shop.id);
      if(!slot){const saved=Date.parse(settings.nextRunAt);slot={due:Number.isFinite(saved)?Math.max(time+initialDelayMs,Math.min(saved,time+Math.max(15*60000,interval*1000))):time+initialDelayMs,signature,interval};slots.set(shop.id,slot);}
      else if(slot.signature!==signature){slot.signature=signature;slot.interval=interval;slot.due=time+initialDelayMs;}
      const cooldown=Math.max(Date.parse(settings.retryAt)||0,Date.parse(settings.nextAllowedAt)||0);
      slot.due=Math.max(slot.due,cooldown);
      if(!settings.enabled||!runtime.connected||runtime.mode==='demo'){update(app,{nextRunAt:null,status:!settings.enabled?'disabled':runtime.mode==='demo'?'demo':'unconfigured'},settings);continue;}
      if(runtime.sync.running||runtime.orderSync.running)continue;
      update(app,{nextRunAt:iso(slot.due)},settings);
      if(time>=slot.due)eligible.push({shop,app,slot,kind:'order'});
      else if(((shop.platform==='ozon'&&app.ozonHistoryRange&&slot.recentSucceeded)||
          (shop.platform==='yandex'&&time>=firstWbCheck))&&cooldown<=time&&
          Math.min(financeDue,slot.due)-time>=30000&&time-(slot.lastHistoryAttempt??-Infinity)>=60000){
        history.push({shop,app,slot});
      }
    }
    eligible.sort((a,b)=>a.slot.due-b.slot.due||a.shop.id.localeCompare(b.shop.id));
    const started=[];
    for(const {shop,app,slot,kind} of eligible){
      if(active[kind].size>=limits[kind]||active.order.has(shop.id)||active.finance.has(shop.id))continue;
      const task=kind==='finance'?executeFinance(shop,app,slot):execute(shop,app,slot,time);
      const job=task.finally(()=>active[kind].delete(shop.id));
      active[kind].set(shop.id,job);
      started.push(job);
    }
    const historyJob=pollHistory(history,time);
    if(historyJob)started.push(historyJob);
    await Promise.all(started);
  }
  function start(){if(timer||closed)return;timer=setInterval(()=>{void tick().catch(()=>{});},tickMs);timer.unref?.();void tick().catch(()=>{});}
  async function close(){closed=true;clearInterval(timer);timer=null;await Promise.allSettled([...active.order.values(),...active.finance.values(),activeFunds,...activeWb.values()].filter(Boolean));}
  return {start,tick,close};
}
