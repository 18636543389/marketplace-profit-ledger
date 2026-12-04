import { createHash } from 'node:crypto';
import {bundledContract,contractModes} from './yandex-contract-rates.mjs';
import { categoryChinese } from './category-chinese.mjs';
import { getOtherPublicPricingRates, lookupMarketSku } from './public-market-pricing.mjs';

const wbApi = 'https://dev.wildberries.cn/docs/openapi/rates';
const wbSetupNote = '尚无可用的 WB 中国费率授权。请检查已有 WB 跨境店的连接或管理后台的备用授权。';
const wbTerms = 'https://seller.wildberries.ru/instructions/ch/ch/material/how-to-use-offer-china';
const wbEndpoint = 'https://common-api.wildberries.cn/api/v1/tariffs/commission?locale=ru';
const yandexModes = 'https://yandex.com/support/global-marketplace/zh/introduction/models';
const dateChecked = '2026-11-26';
const normalized = value => String(value || '').normalize('NFC').toLowerCase().replace(/\s+/g, ' ').trim();
const pathText = value => String(value || '').split(/\s*[>/›]\s*/).filter(Boolean).join(' / ');
let yandexCatalog;
const wbSnapshots=new Map();
const persistentCaches=new WeakMap();
const marketDay = () => new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Moscow'}).format(new Date());

function wbRetryDeadline(headers,now){
  const deadlines=[];
  for(const name of ['retry-after','x-ratelimit-retry']){
    const text=headers.get(name)?.trim();
    if(!text)continue;
    if(/^\d+(\.\d+)?$/.test(text)){
      const seconds=Number(text);
      const until=now+seconds*1000;
      if(until>now && Number.isFinite(new Date(until).getTime()))deadlines.push(until);
    }else if(name==='retry-after' && Date.parse(text)>now)deadlines.push(Date.parse(text));
  }
  if(deadlines.length)return Math.ceil(Math.max(...deadlines));
  const reset=Number(headers.get('x-ratelimit-reset'));
  const fallback=reset>0 && Number.isSafeInteger(reset) && reset<1e9?reset:12*60;
  return now+fallback*1000;
}

function wbRateResult(saved,message='',retryAt=null,live=false){
  return {...saved,message,wbTariffStatus:{source:saved?.rows?(live?'live':'snapshot'):'unavailable',
    asOf:saved?.day||null,retryAt:retryAt?new Date(retryAt).toISOString():null,rateLimited:Boolean(retryAt)}};
}
function wbCooldown(saved,until){
  const copy=saved?(saved.day===marketDay()?'使用今天上一次核实的类目费率。':'使用 '+saved.day+' 的官方费率供参考。'):'尚未保存可用的中国费率。';
  return wbRateResult(saved,'WB 中国费率接口返回 HTTP 429，'+copy,until);
}
function validWbDay(date,today){
  return /^\d{4}-\d{2}-\d{2}$/.test(date) && date<=today && Number.isFinite(Date.parse(date)) && new Date(date).toISOString().slice(0,10)===date;
}
async function wbCatalog(token,fetchImpl,store,date) {
  const key = createHash('sha256').update(token).digest('hex');
  const day = marketDay();
  let cache=wbSnapshots;
  if(store){
    if(!persistentCaches.has(store))persistentCaches.set(store,new Map());
    cache=persistentCaches.get(store);
  }
  const previous=cache.get(key);
  if(!validWbDay(date,day))
    return wbRateResult(null,'所选日期暂无可用的 WB 中国费率。');
  if(date<day){
    const saved=store?.latest(date) || (previous?.saved?.day<=date?previous.saved:null);
    return wbRateResult(saved,saved?'使用 '+saved.day+' 的官方费率记录。':'所选日期及之前没有已保存的中国费率。');
  }
  if (previous?.day===day && previous.until>Date.now()) return previous.request;
  const saved=store?.latest(day)||previous?.saved;
  const pauseUntil=store?.retryAt('market')||0;
  if(pauseUntil>Date.now())return wbCooldown(saved,pauseUntil);
  if(saved?.day===day && saved.capturedAt+30*60_000>Date.now())return wbRateResult(saved);
  const entry = {day,until:Date.now()+30*60_000,saved};
  entry.request = (async()=>{
    try {
      const res = await fetchImpl(wbEndpoint,{headers:{Authorization:token,Accept:'application/json'},
        redirect:'error',credentials:'omit',signal:AbortSignal.timeout(8000)});
      if (!res.ok) {
        await res.body?.cancel();
        if (res.status===429) {
          entry.until=wbRetryDeadline(res.headers,Date.now());
          store?.setRetryAt('market',entry.until);
          return wbCooldown(saved,entry.until);
        }
        if(res.status>=500 && saved)return wbRateResult(saved,'WB 服务暂时不可用，使用 '+saved.day+' 的官方费率记录。');
        const reason=[401,403].includes(res.status)?'授权无效或无权读取。'+wbSetupNote:'本次未取得中国市场类目费率。';
        return {rejectedCredential:[401,403].includes(res.status),message:'WB 中国费率接口返回 HTTP '+res.status+'，'+reason};
      }
      const payload=await res.json();
      if (!Array.isArray(payload.report)) return wbRateResult(saved,'WB 中国接口没有返回佣金表。');
      const rows=payload.report.flatMap(row=>{
        if (!Number.isSafeInteger(row?.subjectID) || row.subjectID<=0 ||
            typeof row.parentName!=='string' || !row.parentName.trim() || typeof row.subjectName!=='string' || !row.subjectName.trim() ||
            !Number.isFinite(row.kgvpChina) || row.kgvpChina<0 || row.kgvpChina>100) return [];
        const name=row.parentName.trim()+' / '+row.subjectName.trim();
        const categoryId='wb-cn-'+row.subjectID;
        return [{item:{name,categoryName:name,id:categoryId,categoryId,categoryZh:categoryChinese(name,'wb')},
          key:normalized(name),leaf:normalized(row.subjectName),percent:row.kgvpChina}];
      });
      if (!rows.length) return wbRateResult(saved,'WB 返回的数据缺少中国市场 kgvpChina 费率。');
      entry.saved={rows,day,capturedAt:Date.now()};
      store?.save(day,entry.saved.capturedAt,rows);
      return wbRateResult(entry.saved,'',null,true);
    } catch {
      entry.until=Date.now()+60_000;
      return wbRateResult(saved,saved?'暂时无法更新，使用 '+saved.day+' 的官方费率记录。':'暂时无法读取 WB 中国官方费率接口。');
    }
  })();
  cache.set(key,entry);
  if(cache.size>128)cache.delete(cache.keys().next().value);
  return entry.request;
}

function catalog(editions={}) {
  const key=Object.keys(contractModes).map(mode=>editions[mode]?.key||'bundled').join('|');
  if (yandexCatalog?.key===key) return yandexCatalog;
  const combined = new Map(), sources = {};
  for (const fulfillment of Object.keys(contractModes)) {
    const payload = editions[fulfillment]||bundledContract(fulfillment);
    sources[fulfillment]=payload.url;
    for (const [name,percent] of payload.rows) {
      let row=combined.get(name);
      if (!row) {
        const categoryId='yandex-cn-'+createHash('sha256').update(name).digest('hex').slice(0,24);
        const categoryZh=categoryChinese(name,'yandex');
        row={item:{categoryId,id:categoryId,name,categoryName:name,categoryZh},key:normalized(name),
          leaf:normalized(name.split(' / ').at(-1)),rates:[]};
        combined.set(name,row);
      }
      row.rates.push({fulfillment,commissionPercent:percent,sourceUrl:payload.url,
        effectiveFrom:[payload.effectiveFromByCategory?.[name],payload.effectiveFrom].filter(Boolean).sort().at(-1),verifiedThrough:payload.verifiedThrough});
    }
  }
  yandexCatalog = {key,rows:[...combined.values()],sources,url:sources.FBS};
  return yandexCatalog;
}

function yandexSelection({categoryId,categoryName,query,offset,limit,fulfillment,date,contractCatalogs}, base) {
  const { rows,sources } = catalog(contractCatalogs?.(date));
  if (!categoryId && !categoryName) {
    const words = normalized(query).split(' ').filter(Boolean);
    const matches = rows.filter(row => words.every(word => row.key.includes(word) || row.item.categoryZh.includes(word)));
    return {...base,total:matches.length,categories:matches.slice(offset,offset+limit).map(row=>row.item)};
  }
  const exact = normalized(pathText(categoryName));
  const found = rows.filter(row => categoryId ? row.item.categoryId === categoryId : row.key === exact || row.leaf === exact);
  if (found.length !== 1) return {...base,message:'跨境合同费率表没有唯一对应的完整类目路径，请从跨境类目目录选择。'};
  const { item,rates }=found[0];
  const result={...base,categoryId:item.categoryId,category:item.name,categoryZh:item.categoryZh,categories:[item],modelNotes:{...base.modelNotes}};
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0,10)!==date)
    return {...result,message:'费率日期无效。'};
  if (fulfillment && !Object.hasOwn(sources,fulfillment)) return {...result,message:base.modelNotes[fulfillment] || '该履约方式须核对自己的跨境费率表。'};
  const modes=fulfillment ? [fulfillment] : Object.keys(sources);
  const today=marketDay();
  for (const mode of modes) {
    const rate=rates.find(r=>r.fulfillment===mode);
    if (!rate) result.modelNotes[mode]='该完整类目未列入此履约方式的跨境费率表。';
    else if (date>today) result.modelNotes[mode]='所选日期尚未到达，没有已核实的适用费率。';
    else if (date<rate.effectiveFrom) result.modelNotes[mode]='所选日期早于此条费率的生效日 '+rate.effectiveFrom+'。';
    else {
      const reference=date>rate.verifiedThrough;
      if (reference) result.message=result.modelNotes[mode]='该费率最近核于 '+rate.verifiedThrough+'，当前版本待复核。';
      result.rates.push({...rate,categoryId:item.categoryId,categoryName:item.name,reference});
    }
  }
  if (!result.rates.length) result.message=modes.map(mode=>result.modelNotes[mode]).filter(Boolean)[0];
  if (result.rates.length===1) {
    result.asOf=result.rates[0].effectiveFrom;
    result.verifiedThrough=result.rates[0].verifiedThrough;
    result.url=result.sourceUrl=result.rates[0].sourceUrl;
  }
  return result;
}

async function wbSelection({categoryId,categoryName,query,offset,limit,fulfillment,date,wbTariffToken,wbTariffFetch,getWbTariffTokens,wbTariffStore}, base) {
  // Only expose taxonomy from the local catalog. Russian commission columns have a different contract.
  const localId=categoryId && !categoryId.startsWith('wb-cn-');
  const selected = localId ? getOtherPublicPricingRates({platform:'wb',categoryId}) : null;
  if (localId && !selected.category) return {...base,message:'未找到所选 WB 类目标识。'};
  let official;
  const candidates=getWbTariffTokens?getWbTariffTokens():[wbTariffToken];
  for await(const token of candidates){
    if(!token)continue;
    official=await wbCatalog(token,wbTariffFetch,wbTariffStore,date);
    if(!official.rejectedCredential)break;
  }
  if((!official || official.rejectedCredential) && wbTariffStore && validWbDay(date,marketDay())){
    const saved=wbTariffStore.latest(date);
    if(saved){
      const until=wbTariffStore.retryAt('market');
      official=until>Date.now() && date===marketDay()?wbCooldown(saved,until):
        wbRateResult(saved,'当前无法更新，使用 '+saved.day+' 已保存的 WB 中国官方费率。');
    }
  }
  base={...base,wbTariffStatus:official?.wbTariffStatus||wbRateResult(null).wbTariffStatus};
  if (official?.rows) {
    const info={...base,asOf:official.day,verifiedThrough:official.day,source:'WB 中国官方 API 类目佣金',message:official.message};
    if (!categoryId && !categoryName) {
      const words=normalized(query).split(' ').filter(Boolean);
      const matches=official.rows.filter(row=>words.every(word=>row.key.includes(word)||row.item.categoryZh.includes(word)));
      return {...info,total:matches.length,categories:matches.slice(offset,offset+limit).map(row=>row.item)};
    }
    const exact=normalized(selected?.category || pathText(categoryName));
    const found=official.rows.filter(row=>categoryId && !localId ? row.item.categoryId===categoryId : row.key===exact || row.leaf===exact);
    if(found.length!==1) return {...info,message:'WB 中国佣金表中没有唯一匹配的商品类目，请从中国类目目录选择。'};
    const {item,percent}=found[0];
    const result={...info,category:item.name,categoryId:item.categoryId,categoryZh:item.categoryZh,categories:[item]};
    if(fulfillment && fulfillment!=='FBS') return {...result,message:base.modelNotes[fulfillment] || '中国卖家合同未列明此履约方式。'};
    return {...result,rates:[{fulfillment:'FBS',categoryId:item.categoryId,categoryName:item.name,commissionPercent:percent,sourceUrl:wbApi,asOf:official.day,reference:date!==official.day}]};
  }
  const issue=official?.message || wbSetupNote;
  if (categoryId && !localId) return {...base,message:issue};
  if (!selected && !categoryName) {
    const list = getOtherPublicPricingRates({platform:'wb',query,offset});
    return {...base,total:list.total,categories:list.categories.slice(0,limit),message:issue};
  }
  const category = selected?.category || categoryName;
  const detail = '「'+ category +'」的中国跨境 FBS 佣金需按中国卖家后台「平台收费标准」或官方接口的 kgvpChina 字段核对。'+issue;
  return {...base,category,categoryId:selected?.categoryId||'',categoryZh:categoryChinese(category,'wb'),
    categories:selected?.categories||[],modelNotes:{...base.modelNotes,FBS:detail},message:base.modelNotes[fulfillment] || detail};
}

export async function lookupCrossborderRates({platform,sku='',categoryId='',categoryName='',query='',limit=100,offset=0,
  date=marketDay(),fulfillment='',fetchImpl=fetch,wbTariffToken=process.env.WB_CN_TARIFF_TOKEN,wbTariffFetch=fetch,getWbTariffTokens,wbTariffStore,contractCatalogs}={}) {
  if (!['wb','yandex'].includes(platform)) throw new Error('请选择 WB 或 Yandex 跨境市场。');
  limit = Number(limit);
  offset = Number(offset);
  if (!Number.isSafeInteger(offset) || offset<0 || !Number.isSafeInteger(limit) || limit<1 || limit>200) throw new Error('跨境类目分页参数无效。');
  const wb = platform === 'wb';
  const sourceUrl = wb ? wbApi : bundledContract('FBS').url;
  const base = {platform,market:'CN',sellerMarket:'cn',sku,sourceUrl,url:sourceUrl,
    source:wb?'WB 中国跨境卖家佣金':'Yandex 中国跨境合同类目上架费率',
    modelSourceUrl:wb?wbTerms:yandexModes,asOf:wb?'':bundledContract('FBS').effectiveFrom,verifiedThrough:dateChecked,rates:[],categories:[],
    modelNotes:wb?{FBW:'WB 中国卖家要约说明当前尚未开放 FBW 仓储履约。',DBS:'WB 中国卖家要约说明采用 FBS，未列出中国主体的 DBS 费率。'}:
      {FBY:'Yandex 跨境仓配使用 FBP，需按 FBP 合同核价。',DBS:'Yandex 跨境工作模式列有 FBS、FBS Last Mile、FBP，未列出 DBS。',
       EXPRESS:'中国发货的 Express 是承运时效，请按所选跨境履约模式和线路核价。'}};
  const select = wb ? wbSelection : yandexSelection;
  const options = {categoryId,categoryName,query,limit,offset,date,fulfillment,wbTariffToken,wbTariffFetch,getWbTariffTokens,wbTariffStore,contractCatalogs};
  if (!sku) return select(options,base);
  const product = await lookupMarketSku({platform,sku,fetchImpl});
  const identity = {...base,productName:product.productName,productUrl:product.productUrl};
  if (!product.productCategoryPath) return {...identity,message:product.message || '商品页未提供可核实的类目。'};
  identity.categoryEvidence = {source:wb?'Wildberries 官方商品页':'Yandex Market 官方商品页',url:product.productUrl};
  const result = await select({...options,categoryId:wb && !wbTariffToken ? product.categoryId || '' : '',categoryName:pathText(product.productCategoryPath)},identity);
  return {...result,rates:result.rates.map(rate=>({...rate,sku}))};
}
