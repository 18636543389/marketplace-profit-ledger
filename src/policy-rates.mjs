import {createHash} from 'node:crypto';
import {gzipSync,gunzipSync} from 'node:zlib';
import {fetchYandexPlacement} from './yandex-pricing.mjs';
import {newYandexPlacementPeriod} from '../public/pricing-engine.js';
import {isJanuaryYandexTable,januaryYandexCategory,yandexPlacementIndexes} from './public-market-pricing.mjs';
import {lookupCrossborderRates} from './wb-yandex-crossborder.mjs';

const sources={
  'wb-cn':{platform:'wb',market:'cn',sourceUrl:'https://dev.wildberries.cn/docs/openapi/rates'},
  'yandex-ru':{platform:'yandex',market:'ru',sourceUrl:'https://yandex.ru/support/marketplace/ru/introduction/rates/placement'}
};
const dayAt=time=>new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Moscow'}).format(time);
const hash=text=>createHash('sha256').update(text).digest('hex');
export function createOfficialPricingRefresh({store,wbTariffStore,getWbTariffTokens,fetchImpl=fetch,now=Date.now}){
  const db=store.db;
  db.exec(`CREATE TABLE IF NOT EXISTS official_pricing_versions(
    digest TEXT PRIMARY KEY, catalog BLOB NOT NULL);
    CREATE TABLE IF NOT EXISTS official_pricing_days(
    source TEXT NOT NULL, observed_day TEXT NOT NULL, digest TEXT NOT NULL,
    PRIMARY KEY(source,observed_day));
    CREATE TABLE IF NOT EXISTS official_pricing_changes(
    id TEXT PRIMARY KEY, details TEXT NOT NULL);`);
  const latest=db.prepare('SELECT observed_day,digest FROM official_pricing_days WHERE source=? AND observed_day<=? ORDER BY observed_day DESC LIMIT 1');
  const version=db.prepare('SELECT catalog FROM official_pricing_versions WHERE digest=?');
  const bySource=new Map();
  const yandexIndexes=new Map();
  let yandexView;
  const names=new Map();
  function yandexCategory(categoryId,date=dayAt(now())){
    const today=dayAt(now());
    if(!categoryId || !/^\d{4}-\d{2}-\d{2}$/.test(date))return null;
    const january=newYandexPlacementPeriod(date);
    const published=january?januaryYandexCategory(categoryId):null;
    if(published?.message || (!january && date>today))return published;
    const found=latest.get(january?'yandex-ru-20270116':'yandex-ru',date>today?today:date);
    if(!found)return published;
    if(yandexView?.digest!==found.digest){
      const rows=JSON.parse(gunzipSync(version.get(found.digest).catalog).toString());
      yandexView={digest:found.digest,rows:new Map(rows)};
    }
    const rates=yandexView.rows.get(categoryId);
    return {rates:rates||{},asOf:found.observed_day};
  }
  async function read(id,day){
    if(id==='wb-cn'){
      const result=await lookupCrossborderRates({platform:'wb',date:day,limit:1,getWbTariffTokens,wbTariffStore,wbTariffFetch:fetchImpl});
      const saved=wbTariffStore.latest(day),info=result.wbTariffStatus;
      if(saved?.day!==day||info?.asOf!==day||info?.rateLimited)throw Object.assign(new Error(result.message||'WB 中国佣金目录尚未取得。'),{retryAt:info?.retryAt});
      return saved.rows.map(r=>{
        names.set(r.item.categoryId,r.item.categoryZh||r.item.name);
        return [r.item.categoryId,{FBS:r.percent}];
      });
    }
    const table=await fetchYandexPlacement({fetchImpl});
    const january=newYandexPlacementPeriod(day);
    if(!yandexIndexes.has(january))yandexIndexes.set(january,yandexPlacementIndexes(day));
    const yandexIndex=yandexIndexes.get(january);
    const rows=new Map();
    for(const row of table.rates){
      const key=yandexIndex.get(JSON.stringify([row.groupName,row.categoryName]));
      if(!key)continue;
      names.set(key,row.categoryName);
      if(!rows.has(key))rows.set(key,{});
      rows.get(key)[row.fulfillment]=row.commissionPercent;
    }
    if(rows.size<yandexIndex.size*0.95)throw new Error('Yandex 类目表与正式目录匹配不足，保留上次核实的费率。');
    if(january && !isJanuaryYandexTable(rows))throw new Error('当前公开目录尚未确认采用 2027-01-16 新版，报价继续使用已核实的适用版。');
    return [...rows];
  }
  async function check(id){
    const day=dayAt(now()),base={id,...sources[id],effectiveFrom:null};
    const sourceId=id==='yandex-ru'&&newYandexPlacementPeriod(day)?'yandex-ru-20270116':id;
    const previous=latest.get(sourceId,day);
    if(previous?.observed_day===day)return {...base,status:'unchanged',asOf:day,summary:'今日官方目录已核验。'};
    try{
      const rows=(await read(id,day)).sort(([a],[b])=>a.localeCompare(b)).map(([key,rates])=>[key,Object.fromEntries(Object.entries(rates).sort(([a],[b])=>a.localeCompare(b)))]);
      if(dayAt(now())!==day)throw new Error('已跨越平台日期，将按新日期重试。');
      const serialized=JSON.stringify(rows),digest=hash(id+'|'+serialized);
      const status=!previous?'baseline':previous.digest===digest?'unchanged':'changed';
      const result={...base,status,asOf:day,summary:`${id==='wb-cn'?'WB 中国 FBS':'Yandex 俄罗斯本土'}官方佣金已核验，覆盖 ${rows.length} 个匹配类目。`};
      if(status==='changed'){
        const before=new Map(JSON.parse(gunzipSync(version.get(previous.digest).catalog).toString()));
        const after=new Map(rows),examples=[];let diff=0;
        for(const key of new Set([...before.keys(),...after.keys()])){
          const oldRates=before.get(key),newRates=after.get(key);
          if(JSON.stringify(oldRates)===JSON.stringify(newRates))continue;
          diff++;
          if(examples.length<3 && oldRates && newRates){
            const mode=Object.keys(newRates).find(m=>m in oldRates && oldRates[m]!==newRates[m]);
            if(mode)examples.push(`${names.get(key)||key}（${mode}）${oldRates[mode]}% → ${newRates[mode]}%`);
          }
        }
        result.changeId=`${id}-${day}-${digest.slice(0,16)}`;
        result.summary+=` ${diff} 个类目的费率或覆盖范围有变化，新查询按观察日期匹配。平台未在该目录标注每项正式生效日。`;
        if(examples.length)result.summary+=' '+examples.join('；')+'。';
      }
      store.transaction(()=>{
        if(!previous||previous.digest!==digest)db.prepare('INSERT OR IGNORE INTO official_pricing_versions VALUES (?,?)').run(digest,gzipSync(serialized));
        db.prepare('INSERT OR REPLACE INTO official_pricing_days VALUES (?,?,?)').run(sourceId,day,digest);
        if(result.changeId)db.prepare('INSERT OR IGNORE INTO official_pricing_changes VALUES (?,?)').run(result.changeId,JSON.stringify(result));
      });
      return result;
    }catch(error){return {...base,status:'unavailable',asOf:previous?.observed_day||null,summary:error.message,retryAt:error.retryAt||null};}
  }
  function refreshOfficialRates({only=Object.keys(sources)}={}){
    return Promise.all([...new Set(only)].filter(id=>Object.hasOwn(sources,id)).map(id=>{
      if(!bySource.has(id))bySource.set(id,check(id).finally(()=>bySource.delete(id)));
      return bySource.get(id);
    }));
  }
  function officialRateChanges(){return db.prepare('SELECT details FROM official_pricing_changes ORDER BY rowid').all().map(r=>JSON.parse(r.details));}
  return {refreshOfficialRates,officialRateChanges,yandexCategory};
}
