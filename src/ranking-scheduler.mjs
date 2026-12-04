import {wbDailyRankingSkus} from './rankings.mjs';
const DAY=86400000,HOUR=3600000,KEY='automaticOfficialRanking';
const dayAt=ms=>new Date(ms).toLocaleDateString('sv-SE',{timeZone:'Europe/Moscow'});
const before=(day,days)=>new Date(Date.parse(day+'T12:00:00Z')-days*DAY).toISOString().slice(0,10);
const timestamp=value=>Date.parse(value)||0;

export function createRankingScheduler({shops,now=Date.now,tickMs=30000,initialDelayMs=120000}={}){
  if(typeof shops!=='function')throw new Error('Ranking scheduler needs a shop provider.');
  const firstCheck=now()+initialDelayMs;
  let timer=null,closed=false,dispatch=null,reportApp=null;

  async function run(){
    const time=now(),today=dayAt(time);
    if(time<firstCheck)return;
    // The report generator continues after startOfficialRankingSync acknowledges the request.
    if(reportApp?.store.get('officialRankingState',{}).running)return;
    reportApp=null;
    for(const {shop,app} of shops()){
      if(!['ozon','wb','yandex'].includes(shop.platform))continue;
      const runtime=app.runtime();
      if(!runtime.connected||runtime.mode!=='live'||!app.realtimeSettings().enabled||runtime.sync?.running||runtime.orderSync?.running)continue;
      if(Object.values(app.wbOrderSources||{}).some(source=>source.state().running))continue;
      const saved=app.store.get(KEY,{}),job=app.store.get('officialRankingState',{});
      if(saved.day===today||saved.retryAfter>time||job.running||timestamp(job.nextAllowedAt)>time)continue;
      const scope=shop.platform==='yandex'?'store':'sku',lastCheck=timestamp(job.completedAt)||timestamp(job.startedAt);
      if(lastCheck&&(job.scope||scope)===scope&&(dayAt(lastCheck)===today||time-lastCheck<6*HOUR))continue;
      const hasOrders=app.store.db.prepare("SELECT 1 FROM order_meta WHERE mode='live' LIMIT 1").get();
      if(!hasOrders&&(shop.platform!=='wb'||!wbDailyRankingSkus(app.store).length))continue;
      const to=before(today,scope==='store'?1:3),from=before(to,scope==='store'?27:6);
      let claimed=false;
      app.store.transaction(()=>{
        const current=app.store.get(KEY,{});
        if(current.day===today||current.retryAfter>time)return;
        app.store.set(KEY,{day:today,scope,from,to,attemptedAt:new Date(time).toISOString()});
        claimed=true;
      });
      if(!claimed)continue;
      try{
        await app.startOfficialRankingSync({scope,from,to});
        reportApp=app;
      }catch(error){
        const busy=error.status===409;
        const retryAfter=Math.max(time+(busy?5*60000:6*HOUR),timestamp(error.retryAt));
        app.store.set(KEY,{day:busy?null:today,scope,from,to,retryAfter,status:busy?'busy':'failed'});
      }
      return;
    }
  }
  function tick(){
    if(closed||dispatch)return dispatch;
    dispatch=run().finally(()=>{dispatch=null;});
    return dispatch;
  }
  function start(){
    if(closed||timer)return;
    timer=setInterval(()=>{void tick()?.catch(()=>{});},tickMs);
    timer.unref?.();
  }
  async function close(){closed=true;clearInterval(timer);timer=null;await dispatch;}
  return {start,tick,close};
}
