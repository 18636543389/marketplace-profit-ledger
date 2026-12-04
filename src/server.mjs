import http from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve, extname } from 'node:path';
import { Store } from './store.mjs';
import { protectKey, unprotectKey, credentialStorage } from './credentials.mjs';
import {lanAddresses,validatePublicUrl} from './network.mjs';
import { parseCSV, toCSV } from './csv.mjs';
import { demoData } from './demo.mjs';
import { buildReport, findMissingCosts } from './accounting.mjs';
import {yuanReportInput,yuanFundEvidence,applyPortfolioYuan} from './report-currency.mjs';
import {sellerMarket as ledgerMarket} from './shop-market.mjs';
import {projectOrderDate} from './order-calendar.mjs';
import { buildShopFunds } from './funds-summary.mjs';
import { mergeFundEvidence, missingFundWindow } from './fund-evidence-store.mjs';
import { buildOrderReconciliation, reconciliationPage, ozonOperatingColumns, ozonOperatingNote } from './order-reconciliation.mjs';
import { OzonClient, mergeOzonOrderIdentity } from './ozon.mjs';
import {mergeYandexShipment} from './cancellation.mjs';
import { ozonHistoryRange, recordOzonHistory } from './ozon-history-sync.mjs';
import { attributeOzonAcquiringFees } from './ozon-order-fees.mjs';
import { calculateAccountPlan, crossborderRates, pricingProfiles, wbChinaShippingForPricing } from './account-pricing.mjs';
import { createWbTariffStore } from './wb-tariff-store.mjs';
import { createBackupWorkbook, withBackupExport, XLSX_MIME } from './xlsx-backup.mjs';
import { validateOrderFinanceSnapshots, mergeOrderFinanceSnapshots } from './order-finance-snapshots.mjs';
import { validateYandexFinanceRange,validateYandexRankingRange,mergeYandexReportCoverage } from './yandex.mjs';
import { validatePaymentRegister, mergePaymentRegister } from './yandex-payment-register.mjs';
import { gzip } from 'node:zlib';
import { promisify } from 'node:util';
import { summarizeReport } from './report-response.mjs';
import { expenseDetailPage, explainOrderEntries } from './expense-details.mjs';
import { previewCostUpload, costTemplateWorkbook } from './cost-import.mjs';
import { normalizeYandexOfficialRankings, saveOfficialRankings, normalizeOfficialProductRankings, saveOfficialProductRankings, officialProductAccountKey,recentRankingSkus } from './rankings.mjs';
import { fetchOfficialProductRankings } from './official-product-rankings.mjs';
import { createWbLiveOrders, mergeWbOrder } from './wb-live-orders.mjs';
import { switchWbSyncMarket } from './wb-shop-market.mjs';
import { recoverWbFinancePages, clearWbPartialFinanceRange, correctWbLoyaltyEntries } from './wb-partial-finance.mjs';
import { correctWbLoyaltyArchives } from './wb-finance-file.mjs';
import { createWbSalesReference } from './wb-sales-reference.mjs';
import { wbSyncIdentity, wbSyncIntervals, wbEndpointNextAt, WB_CHECKPOINT_TTL, wbPendingSettlement, createWbFinanceFxLookup, wbVerifiedReportCurrencies } from './wb.mjs';
import {startWbFinanceTask,finishWbFinanceTask,wbFinanceWeek} from './wb-finance-task.mjs';
import {shopPresentation,sellerMarket,ozonCompanyMarket,ozonStoredRates} from './shop-market.mjs';
import {readWbDailyFinance,recordWbWeeklyDays,wbDailyDue,wbDailyState} from './wb-daily-finance.mjs';
const gzipAsync=promisify(gzip);

const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const failure=(message,status=400)=>Object.assign(new Error(message),{status});
function yandexConnectionMetadata(result,settings){
  const identifier=value=>{const text=String(value??'');return /^[1-9][0-9]*$/.test(text)&&Number.isSafeInteger(Number(text))?text:null;};
  const businessId=identifier(settings.businessId),campaignId=identifier(settings.campaignId);
  const safe=value=>{
    if(!value||typeof value!=='object'||!businessId||identifier(value.business?.id)!==businessId)return null;
    const id=identifier(value.id);if(!id)return null;
    const text=value=>typeof value==='string'?value.replace(/[\u0000-\u001f\u007f]/g,' ').slice(0,200):'';
    return {id,domain:text(value.domain),business:{id:businessId,name:text(value.business?.name)},placementType:['FBS','FBY','DBS','LAAS'].includes(value.placementType)?value.placementType:'',apiAvailability:['AVAILABLE','DISABLED_BY_INACTIVITY','DISABLED_BY_NO_ACTIVE_CONTRACT','MANUALLY_DISABLED','DISABLED_BY_NO_PLACEMENT_TYPE'].includes(value.apiAvailability)?value.apiAvailability:''};
  };
  const selected=safe(result?.selectedCampaign),available=Array.isArray(result?.availableCampaigns)?result.availableCampaigns.map(safe).filter(Boolean):[];
  return {selectedCampaign:selected?.id===campaignId?selected:null,availableCampaigns:[...new Map(available.map(value=>[value.id,value])).values()].slice(0,1000)};
}
const pricingId=value=>typeof value==='string'&&/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
const canonical=value=>JSON.stringify(value,(_key,item)=>item&&typeof item==='object'&&!Array.isArray(item)?Object.fromEntries(Object.keys(item).sort().map(key=>[key,item[key]])):item);
const AUTO_AUDIT='automatic-order-refresh-v1';
const AUTO_FINANCE_AUDIT='automatic-finance-refresh-v1';
function retryMetadata(value){
  const parsed=Date.parse(value?.retryAt||''),seconds=Number(value?.retryAfterSeconds);
  const millis=Number.isFinite(parsed)?parsed:Number.isFinite(seconds)&&seconds>0?Date.now()+seconds*1000:NaN;
  if(!Number.isFinite(millis)||millis<=Date.now())return {retryAt:null,retryAfterSeconds:null};
  const bounded=Math.min(millis,Date.now()+7*86400000);
  return {retryAt:new Date(bounded).toISOString(),retryAfterSeconds:Math.max(1,Math.ceil((bounded-Date.now())/1000))};
}
function mergedCoverage(segments){
  const result=[];
  for(const segment of segments.filter(item=>item?.complete&&validDate(item.from)&&validDate(item.to)&&item.from<=item.to).sort((a,b)=>String(a.deliverySchema).localeCompare(String(b.deliverySchema))||a.from.localeCompare(b.from))){
    const last=result.at(-1);
    if(last&&last.deliverySchema===segment.deliverySchema&&Date.parse(segment.from)<=Date.parse(last.to)+86400000){if(segment.to>last.to)last.to=segment.to;}
    else result.push({deliverySchema:segment.deliverySchema,from:segment.from,to:segment.to,complete:true});
  }
  return result;
}
export function validDate(value) {
  return typeof value==='string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value+'T00:00:00Z').toISOString().slice(0,10)===value;
}
export function validateRange(from,to,maxDays=3660) {
  if(!validDate(from)||!validDate(to)||from>to)throw failure('请选择有效的起止日期。');
  const days=(Date.parse(to)-Date.parse(from))/86400000+1;
  if(days>maxDays)throw failure(`单次日期范围不能超过 ${maxDays} 天。`);
}
function financeWindows(from,to){
  const windows=[],end=Date.parse(to),day=86400000;
  for(let start=Date.parse(from);start<=end;start+=31*day)windows.push({from:new Date(start).toISOString().slice(0,10),to:new Date(Math.min(end,start+30*day)).toISOString().slice(0,10)});
  return windows;
}
// A Beijing calendar day covers the end of the previous Moscow day and the start of the named day.
function firstSourceDay(date,zone){
  return zone==='Asia/Shanghai'?new Date(Date.parse(date)-86400000).toISOString().slice(0,10):date;
}
function validateCost(input) {
  const sku=String(input.sku??'').trim(), effectiveFrom=String(input.effectiveFrom??'');
  if(!sku || sku.length>128)throw failure('请输入有效的 SKU。');
  if(input.unitCost===null||input.unitCost===undefined||String(input.unitCost).trim()===''||!Number.isFinite(Number(input.unitCost))||Number(input.unitCost)<0||Number(input.unitCost)>1e10)throw failure('单位成本必须是非负数字。');
  if(!['RUB','CNY'].includes(input.currency))throw failure('成本币种仅支持 RUB 或 CNY。');
  if(!validDate(effectiveFrom))throw failure('请输入有效的成本生效日期。');
  return {sku,unitCost:Math.round(Number(input.unitCost)*100)/100,currency:input.currency,effectiveFrom};
}
async function body(req) {
  const chunks=[];let size=0;
  for await(const chunk of req){size+=chunk.length;if(size>5*1024*1024)throw failure('内容超过 5 MB，请分批导入。',413);chunks.push(chunk);}
  try{return JSON.parse(Buffer.concat(chunks).toString('utf8')||'{}');}catch{throw failure('请求内容不是有效 JSON。');}
}

export async function createApp({dataDir=join(root,'data'),platform='ozon',shopId='default',getPort=null,shopContext=null,requestGuard=null,validateShopIdentity=null,clientFactory=null,initialKey='',protect=protectKey,unprotect=unprotectKey}={}) {
  const platformName={ozon:'Ozon',wb:'Wildberries',yandex:'Yandex Market'}[platform];
  if(!platformName)throw new Error('不支持的平台。');
  const schemas=platform==='ozon'?['FBO','FBS']:[platform==='wb'?'WB':'YANDEX'];
  const orderSchemas=platform==='wb'?['WB','WB-MP','FBW','FBS']:schemas;
  const store=new Store(dataDir);
  if(platform==='wb')store.transaction(()=>{
    const archives=correctWbLoyaltyArchives(store),entries=correctWbLoyaltyEntries(store);
    if(archives||entries)store.set('dataRevision',store.get('dataRevision',0)+1);
  });
  if(platform==='ozon') {
    try { store.backfillOzonOrderNumbers(); store.backfillOzonCancellationEvidence(); store.backfillOzonPrices(); }
    catch (error) { store.db.close(); throw error; }
  }
  let apiKey=initialKey,credentialError='';
  if(!apiKey)try{apiKey=await unprotect(store.get('encryptedApiKey'));}catch(e){credentialError=e.message;}
  let sync={running:false,progress:0,message:'尚未同步',error:null};
  let orderSync={running:false,progress:0,message:'尚未更新订单时间',error:null};
  let activeOrderJob=null,activeFinanceJob=null,activeRankingJob=null,closing=false,closePromise=null;
  const interruptedRanking=store.get('officialRankingState',null);
  if(interruptedRanking?.running)store.set('officialRankingState',{...interruptedRanking,running:false,status:'interrupted',message:'服务曾重启；本次官方排名任务已中断，已保存的历史不受影响。'});
  const pricingRateCache=new Map();
  let localWbTariffStore;
  function localPricingOptions(input){
    if(input?.platform!=='wb'||input.sellerMarket!=='cn')return {};
    localWbTariffStore??=createWbTariffStore(store);
    return {getWbTariffTokens:()=>[wbChinaTariffToken(),process.env.WB_CN_TARIFF_TOKEN],wbTariffStore:localWbTariffStore};
  }
  const costImportPreviews=new Map();
  const connection={lastChecked:null,status:apiKey?'saved':'unconfigured'};
  const mode=()=>store.get('mode','empty');
  const dataMode=()=>mode()==='demo'?'demo':'live';
  const baseSettings=()=>store.get('settings',{shopName:'我的 Ozon 店铺',clientId:'',rubPerCny:null});
  const orderZone=(demo=false)=>platform==='ozon'?(demo?store.get('demoOrderTimeZone'):baseSettings().orderTimeZone)||'Europe/Moscow':'Europe/Moscow';
  const settings=()=>{
    const base=baseSettings(),rate=mode()==='demo'?store.get('demoRubPerCny',null):base.rubPerCny;
    const effective=mode()==='demo'&&platform==='ozon'?{...base,ozonOfficialMarket:'',ozonSellerMarket:store.get('demoOzonSellerMarket','')}:base;
    const view=shopPresentation(platform,effective);
    return {...base,sellerMarket:view.sellerMarket,displayCurrency:view.displayCurrency,rubPerCny:rate??10,fxIsDefault:rate==null,...(platform==='ozon'?{
      orderTimeZone:orderZone(mode()==='demo'),ozonSellerMarket:mode()==='demo'?store.get('demoOzonSellerMarket',''):view.sellerMarket
    }:{})};
  };
  const connected=()=>!!apiKey&&(platform==='wb'||platform==='ozon'&&!!baseSettings().clientId||platform==='yandex'&&!!baseSettings().businessId&&!!baseSettings().campaignId);
  let profileRequest=null;
  const makeClient=async(key,wbMarket)=>{
    const saved=baseSettings();
    const options={...saved,apiKey:key,platform,shopId,...(platform==='wb'?{sellerMarket:(wbMarket??saved.wbSellerMarket)==='cn'?'cn':'ru',findRowFx:createWbFinanceFxLookup(store),verifiedReports:wbVerifiedReportCurrencies(store),checkpointStore:{get:(name,fallback)=>store.get(name,fallback),set:(name,value)=>store.set(name,value),transaction:fn=>store.transaction(fn)}}:{})};
    if(platform==='yandex')options.onBusinessCurrency=currency=>{
      const current=baseSettings();
      if(!['CNY','RUB'].includes(currency)||saved.businessId!==current.businessId||saved.campaignId!==current.campaignId||key!==apiKey)return;
      if(current.yandexBusinessCurrency!==currency){
        store.set('settings',{...current,yandexBusinessCurrency:currency});
        bumpRevision();
      }
    };
    if(clientFactory)return clientFactory(options);
    if(platform==='wb'){const {WBClient}=await import('./wb.mjs');return new WBClient(options);}
    if(platform==='yandex'){const {YandexClient}=await import('./yandex.mjs');return new YandexClient(options);}
    const api=new OzonClient({...options,...ozonStoredRates(store),ozonSettlementCurrency:saved.ozonOfficialCurrency,ozonSellerMarket:sellerMarket(platform,saved)});
    const profile=store.get('ozonCompanyCheck',{});
    if(key===apiKey&&saved.clientId&&(!profileRequest)&&(profile.clientId!==saved.clientId||!(Date.parse(profile.nextCheck)>Date.now()))){
      profileRequest=(async()=>{
        let nextDays=1;
        try {
          const result=await api.request('/v1/seller/info',{});
          const market=ozonCompanyMarket(result?.company),currency=result?.company?.currency;
          const current=baseSettings();
          if(saved.clientId!==current.clientId||key!==apiKey)return;
          if(market){
            nextDays=7;
            if(current.ozonOfficialMarket!==market||current.ozonOfficialCurrency!==currency){
              store.set('settings',{...current,ozonOfficialMarket:market,ozonOfficialCurrency:/^[A-Z]{3}$/.test(currency)?currency:null});bumpRevision();
            }
            api.ozonSellerMarket=market;
          }
        } catch { /* Some read-only keys cannot read the seller profile. */ }
        finally {
          if(saved.clientId===baseSettings().clientId&&key===apiKey)store.set('ozonCompanyCheck',{clientId:saved.clientId,nextCheck:new Date(Date.now()+nextDays*86400000).toISOString()});
          profileRequest=null;
        }
      })();
    }
    if(profileRequest)await profileRequest;
    api.ozonSellerMarket=sellerMarket(platform,baseSettings());
    api.ozonSettlementCurrency=baseSettings().ozonOfficialCurrency;
    return api;
  };
  const client=()=>{if(!connected())throw failure(platform==='ozon'?'请先在连接设置中保存 Client ID 和 API Key。':'请先在店铺连接中填写当前平台所需凭据。');return makeClient(apiKey);};
  async function startOfficialRankingSync({scope=platform==='yandex'?'store':'sku',from,to,categoryId,platformSku,keyword}){
    if(closing)throw failure('服务正在关闭，请稍后重试。',503);
    if(mode()==='demo')throw failure('演示模式不能采集真实官方排名。');
    if(activeRankingJob)throw failure('官方排名报告正在生成，请稍后刷新已存结果。',409);
    if(scope!==(platform==='yandex'?'store':'sku'))throw failure('当前平台的这个排名范围需要在官方商家后台查看。');
    if(platform==='yandex'){
      validateYandexRankingRange({from,to});
      categoryId=String(categoryId??'').trim();if(categoryId&&(!/^[1-9]\d*$/.test(categoryId)||!Number.isSafeInteger(Number(categoryId))))throw failure('请填写平台实际类目 ID。');
    }else{
      validateRange(from,to,7);platformSku=String(platformSku??'').trim();keyword=String(keyword??'').trim();
      if(!platformSku)platformSku=recentRankingSkus(store,platform)[0]||'';
      if(!/^[1-9]\d*$/.test(platformSku)||!Number.isSafeInteger(Number(platformSku)))throw failure('本店还没有可用的平台商品编号，请先同步订单或输入商品 ID。');
      if(keyword.length>200||/[\x00-\x1f]/.test(keyword))throw failure('请填写有效的搜索关键词（最多 200 字）。');
    }
    const saved=store.get('officialRankingState',{}),now=Date.now();
    if(Date.parse(saved.nextAllowedAt)>now)throw failure('官方排名报告有平台频率限制，请在 '+saved.nextAllowedAt+' 后刷新。',429);
    const api=await client();if(platform==='yandex'&&typeof api.officialCategoryRankings!=='function')throw failure('当前连接没有可验证的官方排名能力。');
    const identity=()=>JSON.stringify([baseSettings().businessId,baseSettings().campaignId,baseSettings().clientId,baseSettings().accountId,apiKey]);
    const expected=identity(),accountKey=officialProductAccountKey(store,platform);
    let job={running:true,status:'running',scope,message:platform==='yandex'?'正在请求 Yandex 官方类目竞争排名。':'正在请求平台官方商品搜索位置。',from,to,...(platform==='yandex'?{categoryId}:{platformSku,keyword}),startedAt:new Date(now).toISOString(),nextAllowedAt:new Date(now+(platform==='yandex'?600000:platform==='wb'?20000:1000)).toISOString(),error:null};
    const saveJob=patch=>{job={...job,...patch};store.set('officialRankingState',job);};saveJob({});
    activeRankingJob=(async()=>{
      try{
        let rows;
        if(platform==='yandex'){
          if(!categoryId){
            if(typeof api.suggestRankingCategory!=='function')throw failure('请填写本店在售商品的平台类目 ID。');
            categoryId=await api.suggestRankingCategory({offerIds:recentRankingSkus(store,'yandex')});
            saveJob({categoryId});
          }
          const result=await api.officialCategoryRankings({from,to,categoryId,onProgress:progress=>saveJob({message:String(progress.message||'等待官方报告生成。').slice(0,500)})});
          if(expected!==identity())throw failure('店铺连接已变化，该批官方排名未保存。');
          const businessId=String(baseSettings().businessId);
          if(String(result.businessId)!==businessId||String(result.campaignId)!==String(baseSettings().campaignId))throw failure('官方排名账户归属不符，该批结果未保存。');
          rows=normalizeYandexOfficialRankings({...result,sheets:result.status==='NO_DATA'?{'competitors_position.json':[]}:result.sheets,categoryId,businessId,from,to});
          saveOfficialRankings(store,rows,{businessId,categoryId,from,to});
        }else{
          const params={platform,credentials:{...baseSettings(),apiKey},platformSku,keyword,from,to};
          const result=await (typeof api.officialProductRankings==='function'?api.officialProductRankings(params):fetchOfficialProductRankings(params));
          if(expected!==identity()||accountKey!==officialProductAccountKey(store,platform))throw failure('店铺连接已变化，该批官方排名未保存。');
          rows=normalizeOfficialProductRankings(result,{platform,platformSku,keyword,from,to});
          saveOfficialProductRankings(store,rows,{platform,platformSku,keyword,from,to,accountKey});
          if(result.nextAllowedAt&&Number.isFinite(Date.parse(result.nextAllowedAt)))saveJob({nextAllowedAt:result.nextAllowedAt});
        }
        bumpRevision();
        saveJob({running:false,status:'completed',completedAt:new Date().toISOString(),rowCount:rows.length,message:rows.length?'已保存 '+rows.length+' 条官方记录。'+(platform==='yandex'?'类目名次属于整个 business 账户。':keyword?'指标为该关键词下的商品搜索位置。':'指标为该商品在全部搜索词中的平均位置。'):'官方接口在所选范围没有返回可保存的排名记录。'});
      }catch(error){saveJob({running:false,status:'failed',error:safeError(error),code:error.code||null,...(error.retryAt?{nextAllowedAt:error.retryAt}:{}),message:'官方排名获取失败，原有历史保留。'+safeError(error),completedAt:new Date().toISOString()});}
      finally{activeRankingJob=null;}
    })();
    return {accepted:true,job:{...job},message:job.message};
  }
  const validateOrders=orders=>{if(!Array.isArray(orders))throw failure('订单时间响应无效，原记录已保留。');for(const order of orders)if(!order.postingNumber||!validDate(order.orderDate)||!Number.isFinite(Date.parse(order.orderAt))||!orderSchemas.includes(order.deliverySchema))throw failure('订单时间校验失败，未保存该批数据。');};
  const revision=()=>store.get('dataRevision',0);
  const bumpRevision=()=>store.set('dataRevision',revision()+1);
  function wbFinanceIdentity(){
    return platform==='wb'&&apiKey?wbSyncIdentity(apiKey,baseSettings().wbSellerMarket==='cn'?'cn':'ru'):null;
  }
  function visibleWbPartial(){
    const tokenHash=wbFinanceIdentity();
    if(!tokenHash||mode()==='demo')return null;
    const partial=store.get('wbPartialFinance');
    if(partial?.tokenHash!==tokenHash||!Array.isArray(partial.windows)||!partial.windows.length)return null;
    const summary=({from,to,pages,rowCount})=>({from,to,pages,rowCount});
    return {...summary(partial),windows:partial.windows.map(summary)};
  }
  function recoverQueuedFinance(){
    const tokenHash=wbFinanceIdentity();
    if(!tokenHash)return null;
    return recoverWbFinancePages(store,{tokenHash});
  }
  const recoveredOnOpen=recoverQueuedFinance();
  if(platform==='yandex'&&connected()&&mode()!=='demo'&&store.get('realtimeFinance',{}).enabled!==false){
    const state=store.get('realtimeFinanceState',{});
    if(state.lastError==='Yandex 业务币种未确认是卢布，无法入账。'&&!retryMetadata(state).retryAt){
      store.set('realtimeFinanceState',{...state,status:'waiting',lastError:null,failures:0,nextRunAt:null});
    }
  }
  if(recoveredOnOpen?.ok&&recoveredOnOpen.partial){
    const state=store.get('realtimeFinanceState',{}),legacyError=/^WB 财报明细的币种为 (未注明|CNY)，当前账本按 RUB 核算。/;
    if(legacyError.test(state.lastError)){
      const rejected=store.get('wbFinanceRejectedPage');
      const accepted=rejected?.errorCode==='CURRENCY_ERROR'&&rejected.tokenHash===wbFinanceIdentity()&&
        Date.parse(rejected.receivedAt)>=Date.parse(state.lastAttemptAt)&&
        store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='wb_partial_finance_pages'").get()&&
        store.db.prepare("SELECT 1 FROM wb_partial_finance_pages WHERE token_hash=? AND date_from=? AND date_to=? AND json_extract(payload,'$.receivedAt')=? AND json_extract(payload,'$.source')='currency_revalidated' LIMIT 1")
          .get(rejected.tokenHash,rejected.from,rejected.to,rejected.receivedAt);
      if(accepted)store.set('realtimeFinanceState',{...state,lastError:null});
    }
  }
  let activeFundJob=null;
  const fundIdentity=()=>JSON.stringify([apiKey,baseSettings().clientId,baseSettings().accountId,baseSettings().businessId,baseSettings().campaignId,baseSettings().wbSellerMarket]);
  function refreshFunds({from,to,source='automatic'}){
    if(closing||!connected()||mode()==='demo'||platform==='yandex')return null;
    if(source==='manual'&&platform==='ozon')store.set('fundRequestedRange',{from,to});
    if(activeFundJob)return activeFundJob;
    const state=store.get('fundSyncState',{}),now=Date.now();
    if(Date.parse(state.retryAt)>now||source==='automatic'&&Date.parse(state.nextRunAt)>now)return null;
    if(source==='manual'&&from===state.from&&to===state.to&&now-Date.parse(state.lastAttemptAt)<60000)return null;
    const expected=fundIdentity(),lastAttemptAt=new Date(now).toISOString();
    activeFundJob=(async()=>{
      const api=await client();
      if(typeof api.fetchFundsEvidence!=='function')return;
      const saved=store.get('fundEvidence',{}),requested=store.get('fundRequestedRange');
      const desired=platform==='ozon'&&requested?requested:{from,to};
      const gap=platform==='ozon'?missingFundWindow(saved.coverage||[],desired.from,desired.to):null;
      const recentDay=new Date().toLocaleDateString('sv-SE',{timeZone:'Europe/Moscow'});
      const period=gap||{from:source==='manual'?desired.from:recentDay,to:source==='manual'?desired.to:recentDay};
      if(platform==='ozon'&&!gap&&source==='manual')period.from=new Date(Math.max(Date.parse(period.from),Date.parse(period.to)-6*86400000)).toISOString().slice(0,10);
      // Revisit today's statement after posting cutoffs while backfilling historical days independently.
      const refreshToday=platform==='ozon'&&source==='automatic'&&gap&&(Date.parse(state.todayCheckedAt)||0)+3600000<now&&to===recentDay;
      const target=refreshToday?{from:recentDay,to:recentDay}:period;
      const evidence=await api.fetchFundsEvidence(target);
      if(expected!==fundIdentity())return;
      const next=mergeFundEvidence(store.get('fundEvidence',{}),evidence);
      store.transaction(()=>{
        store.set('fundEvidence',next);
        const remaining=platform==='ozon'&&missingFundWindow(next.coverage,desired.from,desired.to);
        if(requested&&!remaining&&canonical(requested)===canonical(store.get('fundRequestedRange')))store.set('fundRequestedRange',null);
        const progress=remaining&&canonical(saved.coverage||[])!==canonical(next.coverage);
        store.set('fundSyncState',{from,to,lastAttemptAt,todayCheckedAt:target.to===recentDay?lastAttemptAt:state.todayCheckedAt,
          nextRunAt:new Date(Date.now()+(progress?60000:3600000)).toISOString()});
        bumpRevision();
      });
    })().catch(error=>{
      if(expected!==fundIdentity())return;
      const lastError=safeError(error),retryAt=retryMetadata(error).retryAt;
      store.transaction(()=>{
        store.set('fundSyncState',{from,to,lastAttemptAt,lastError,retryAt:retryAt||null,nextRunAt:new Date(Math.max(Date.now()+3600000,Date.parse(retryAt)||0)).toISOString()});
        if(state.lastError!==lastError)bumpRevision();
      });
    }).finally(()=>{activeFundJob=null;});
    return activeFundJob;
  }
  const wbOptions={store,client,configured:connected,mode,settings:()=>store.get('realtimeOrders',{}),closing:()=>closing,bumpRevision,safeError,canonical,retryMetadata,validateRange};
  const wbOrderSources=platform==='wb'?{wbFbs:createWbLiveOrders(wbOptions),wbFeed:createWbLiveOrders({...wbOptions,feed:true})}:{};
  const wbMarket=()=>baseSettings().wbSellerMarket==='cn'?'cn':'ru';
  const salesReference=platform==='wb'?createWbSalesReference({store,sellerMarket:wbMarket}):null;
  let salesJob=null;
  const salesTaskKey=()=>'wbSalesReferenceTask:'+wbMarket();
  const salesPollMs=30*60000; // WB updates its sales statistics every 30 minutes.
  function salesState(){
    const saved=salesReference.state(),task=store.get(salesTaskKey());
    const enabled=store.get('realtimeOrders',{}).enabled!==false && !task?.blocked;
    const nextPoll=!task&&saved.complete ? Date.parse(saved.lastSuccessAt)+salesPollMs : 0;
    const due=Math.max(Date.parse(saved.retryAt)||0,Date.parse(saved.nextAllowedAt)||0,task?.due||0,nextPoll||0);
    return {...saved,running:!!salesJob,enabled,nextRunAt:enabled&&due?new Date(due).toISOString():null};
  }
  async function startSalesReference({from,to,source='manual'}={}){
    if(!salesReference||closing||mode()==='demo'||!connected())throw failure('请先连接真实 WB 店铺。',409);
    if(salesJob)throw failure('WB 销售统计正在查询。',409);
    const key=salesTaskKey(),prior=store.get(key);
    const today=new Date().toLocaleDateString('sv-SE',{timeZone:'Europe/Moscow'});
    const first=new Date(Date.parse(today)-89*86400000).toISOString().slice(0,10);
    if(source==='automatic'){
      const state=salesState();
      if(!state.enabled)throw failure('WB 销售统计自动查询已暂停。',409);
      if(Date.parse(state.nextRunAt)>Date.now())throw failure('WB 销售统计尚未到下次查询时间。',409);
      from=prior?.to>=first?prior.from:first;
      to=prior?.to>=first?prior.to:today;
    }
    validateRange(from,to);
    if(from<first)from=first;
    if(to>today)to=today;
    if(from>to){if(source==='automatic')store.set(key,null);throw failure('WB 销售统计可查最近 90 天，请重新选择账期。');}
    const saved=salesReference.state();
    const due=Math.max(Date.parse(saved.retryAt)||0,Date.parse(saved.nextAllowedAt)||0);
    if(due>Date.now())throw Object.assign(failure('WB 销售统计正在等待配额。',429),{retryAt:new Date(due).toISOString()});
    const task={from,to,failures:source==='automatic'?(prior?.failures||0):0};
    store.set(key,task);
    salesJob=(async()=>{
      try{
        const result=await salesReference.sync(await client(),{from,to});
        const delay=result.boundaryOnly?salesPollMs:60000;
        store.set(key,result.complete?null:{...task,due:Math.max(Date.parse(result.nextAllowedAt)||0,Date.now()+delay)});
        if(result.changedCount)bumpRevision();
        return result;
      }catch(error){
        const retry=Date.parse(error.retryAt),failures=task.failures+1;
        const blocked=['AUTH_ERROR','FORBIDDEN','PAYMENT_REQUIRED'].includes(error.code);
        const due=Number.isFinite(retry)?retry:Date.now()+Math.min(6*3600000,300000*2**Math.min(7,failures-1));
        store.set(key,{...task,failures,blocked,due});
        return {error:safeError(error)};
      }finally{salesJob=null;}
    })();
    return {accepted:true,job:salesJob};
  }
  if(salesReference)wbOrderSources.wbSalesReference={state:salesState,start:startSalesReference,whenIdle:()=>salesJob,
    resetPermission(){if(store.get(salesTaskKey())?.blocked)store.set(salesTaskKey(),null);}};
  const wbOrderJobs=()=>Object.values(wbOrderSources).map(value=>value.whenIdle()).filter(Boolean);
  const financeIntervals=platform==='wb'?[900,1800,3600,43200]:[900,1800,3600];
  function wbQuota(kind,state){
    if(platform!=='wb')return {};
    const market=baseSettings().wbSellerMarket==='cn'?'cn':'ru';
    const minimumIntervalSeconds=wbSyncIntervals(apiKey,market)[kind];
    const savedUntil=apiKey?wbEndpointNextAt(store,wbSyncIdentity(apiKey,market),kind):0;
    const until=Math.max(savedUntil,Date.parse(state.retryAt)||0);
    return {minimumIntervalSeconds,nextAllowedAt:until>Date.now()?new Date(until).toISOString():null};
  }
  function pendingWbStatisticsRange(now){
    const saved=store.get('wbStatisticsPending');
    if(!saved||!apiKey||saved.tokenHash!==wbSyncIdentity(apiKey,baseSettings().wbSellerMarket==='cn'?'cn':'ru'))return null;
    if(!Number.isFinite(saved.createdAt)||saved.createdAt>now||now-saved.createdAt>=WB_CHECKPOINT_TTL)return null;
    const startedDay=new Date(saved.createdAt).toLocaleDateString('sv-SE',{timeZone:'Europe/Moscow'});
    if(!validDate(saved.from)||!validDate(saved.to)||saved.to>startedDay||saved.from>saved.to||Date.parse(startedDay)-Date.parse(saved.from)>89*86400000)return null;
    return {from:saved.from,to:saved.to};
  }
  function realtimeSettings(){
    const configured=store.get('realtimeOrders',{}),state=store.get('realtimeOrderState',{});
    const enabled=configured.enabled!==false,intervalSeconds=[60,300,900].includes(configured.intervalSeconds)?configured.intervalSeconds:60;
    const status=!enabled?'disabled':!connected()?'unconfigured':mode()==='demo'?'demo':orderSync.running?'running':state.status==='backoff'?'backoff':'waiting';
    const quota=wbQuota('statistics',state);
    return {enabled,intervalSeconds,effectiveIntervalSeconds:platform==='wb'?Math.max(300,intervalSeconds,quota.minimumIntervalSeconds):intervalSeconds,...quota,windowDays:3,nextRunAt:state.nextRunAt||null,lastAttemptAt:state.lastAttemptAt||null,lastSuccessAt:state.lastSuccessAt||null,lastError:state.lastError||null,coverageWarning:state.coverageWarning||null,...retryMetadata(state),failures:Number.isInteger(state.failures)&&state.failures>0?state.failures:0,status,source:orderSync.running?orderSync.source:state.source||null,...Object.fromEntries(Object.entries(wbOrderSources).map(([key,value])=>[key,value.state()]))};
  }
  function setRealtimeState(patch){
    const current=store.get('realtimeOrderState',{});
    for(const key of ['nextRunAt','lastAttemptAt','lastSuccessAt','lastError','coverageWarning','retryAt','retryAfterSeconds','failures','status','source'])if(Object.hasOwn(patch,key))current[key]=patch[key];
    store.set('realtimeOrderState',current);return realtimeSettings();
  }
  function financeRealtimeSettings(){
    const configured=store.get('realtimeFinance',{}),state=store.get('realtimeFinanceState',{});
    const enabled=configured.enabled!==false,intervalSeconds=financeIntervals.includes(configured.intervalSeconds)?configured.intervalSeconds:900;
    const status=!enabled?'disabled':!connected()?'unconfigured':mode()==='demo'?'demo':sync.running?'running':state.status==='backoff'?'backoff':'waiting';
    const quota=wbQuota('finance',state);
    const windowDays=platform==='wb'?wbFinanceWeek(new Date().toLocaleDateString('sv-SE',{timeZone:'Europe/Moscow'})).windowDays:7;
    return {enabled,intervalSeconds,effectiveIntervalSeconds:platform==='wb'?Math.max(3600,intervalSeconds,quota.minimumIntervalSeconds):intervalSeconds,...quota,...(platform==='wb'?{partialFinance:visibleWbPartial(),dailyFinance:wbDailyState(store)}:{}),windowDays,nextRunAt:state.nextRunAt||null,lastAttemptAt:state.lastAttemptAt||null,lastSuccessAt:state.lastSuccessAt||null,lastError:state.lastError||null,coverageWarning:state.coverageWarning||null,...retryMetadata(state),failures:Number.isInteger(state.failures)&&state.failures>0?state.failures:0,status,source:sync.running?sync.source:state.source||null};
  }
  function setFinanceRealtimeState(patch){
    const current=store.get('realtimeFinanceState',{});
    for(const key of ['nextRunAt','lastAttemptAt','lastSuccessAt','lastError','coverageWarning','retryAt','retryAfterSeconds','failures','status','source'])if(Object.hasOwn(patch,key))current[key]=patch[key];
    store.set('realtimeFinanceState',current);return financeRealtimeSettings();
  }
  async function startFinanceSync({from,to,source='manual',purpose}){
    if(closing)throw failure('服务正在关闭，请稍后重试。',503);
    if(sync.running||orderSync.running)throw failure('同步已在进行中。',409);
    validateRange(from,to,365);
    if(platform==='yandex')validateYandexFinanceRange({from,to});
    if(!['manual','automatic'].includes(source))throw failure('财务同步来源无效。');
    if(to>new Date().toLocaleDateString('sv-SE',{timeZone:'Europe/Moscow'}))throw failure('不能同步未来日期（按莫斯科日期）。');
    if(source==='automatic'&&(!financeRealtimeSettings().enabled||mode()==='demo'))throw failure('当前未启用真实财务自动更新。',409);
    if(source==='manual')refreshFunds({from,to,source});
    const financeRetry=retryMetadata(store.get('realtimeFinanceState',{}));
    if(financeRetry.retryAt)throw Object.assign(failure('财务接口正在平台冷却期，请等待后自动重试。',429),{code:'RATE_LIMIT'},financeRetry);
    if(!connected())throw failure(platform==='ozon'?'请先在连接设置中保存 Client ID 和 API Key。':'请先在店铺连接中填写当前平台所需凭据。');
    const daily=platform==='wb'&&source==='automatic'&&purpose==='recent'&&
      to===new Date().toLocaleDateString('sv-SE',{timeZone:'Europe/Moscow'})&&!store.get('wbFinanceTask')?.recent&&wbDailyDue(store);
    let wbWork;
    if(platform==='wb'&&!daily){
      const tokenHash=wbSyncIdentity(apiKey,baseSettings().wbSellerMarket==='cn'?'cn':'ru');
      wbWork=store.transaction(()=>startWbFinanceTask(store,{tokenHash,from,to,source,purpose,now:Date.now()}));
      ({from,to}=wbWork);
    }
    sync={running:true,progress:0,message:'正在连接 '+platformName+'…',error:null,source};
    setFinanceRealtimeState({lastAttemptAt:new Date().toISOString(),status:'running',source});
    const job=(async()=>{try{
      if(daily){
        const result=await readWbDailyFinance(store,await client(),{today:to,onRevision:bumpRevision});
        const message='WB 官方日报本页返回 '+result.count+' 行。'+(result.complete?'本次分页已完成。':'已保存游标，下次可继续。');
        sync={running:false,progress:100,message,error:null,source};
        setFinanceRealtimeState({lastSuccessAt:new Date().toISOString(),lastError:null,coverageWarning:message,retryAt:null,retryAfterSeconds:null,
          failures:0,status:'waiting',source:'daily'});
        return {...result,daily:true,fetchSucceeded:true,error:null};
      }
      const c=await client(),windows=platform==='yandex'?[{from,to}]:financeWindows(from,to),ids=new Set(),warnings=new Set();
      const longYandex=platform==='yandex'&&Date.parse(to)-Date.parse(from)>=90*86400000;
      const checkpointKey='yandexFinanceReportIds',oldCheckpoint=longYandex?store.get(checkpointKey,{}):{};
      const checkpoint=oldCheckpoint?.from===from&&oldCheckpoint.to===to&&Date.now()-(oldCheckpoint.at||0)<86400000?
        oldCheckpoint:{from,to,at:Date.now(),reports:{}};
      const reportCheckpoint=longYandex?{get:key=>checkpoint.reports[key],
        save:(key,id)=>{if(id)checkpoint.reports[key]=id;else delete checkpoint.reports[key];store.set(checkpointKey,checkpoint);}}:null;
      const reportCoverage=[];
      if(platform==='wb'&&windows.length>2)windows.reverse();
      const result={entries:[],rawResponses:[],orders:[],orderFinanceSnapshots:[],snapshotRanges:[],paymentRegister:[],paymentRanges:[],fundReports:[],financeComplete:true,financeScope:null};
      const existingRangeCount=store.db.prepare('SELECT COUNT(*) count FROM entries WHERE mode=? AND date>=? AND date<=?');
      let windowsWithoutWbReport = 0;
      for(const [index,window] of windows.entries()){
        const part=await c.syncRange({...window,...(reportCheckpoint?{reportCheckpoint}:{}),onProgress:p=>{const detail=typeof p==='object'?p:{message:String(p)};const progress=p?.total?Math.min(1,p.current/p.total):Number.isFinite(p?.progress)?p.progress/100:0;sync={...sync,...detail,message:windows.length>1?`第 ${index+1}/${windows.length} 段 · ${detail.message||'同步财务中'}`:detail.message,progress:Math.min(99,Math.round((index+progress)/windows.length*100)),running:true,error:null,source};}});
        if(platform==='yandex'&&part.reportCoverage)reportCoverage.push(...part.reportCoverage);
        if(!Array.isArray(part.entries))throw new Error('接口未返回有效流水，已保留原账本。');
        if(platform==='yandex'&&part.unpublishedEntryRanges?.length){
          const saved=store.db.prepare('SELECT value FROM entries WHERE mode=? AND date BETWEEN ? AND ?');
          const observed=new Set(part.entries.map(entry=>entry.id));
          let kept=0;
          for(const range of part.unpublishedEntryRanges){
            if(!['united-marketplace-services','united-orders-payment'].includes(range.financeSource)||!validDate(range.from)||!validDate(range.to)||range.from<window.from||range.to>window.to||range.from>range.to)throw new Error('Yandex 报告的未发布账期无法核对。');
            for(const row of saved.all('live',range.from,range.to)){
              const entry=JSON.parse(row.value);
              if(entry.financeSource===range.financeSource&&!observed.has(entry.id)){
                observed.add(entry.id);part.entries.push(entry);kept++;
              }
            }
          }
          if(kept)warnings.add('部分 Yandex 报告暂未发布，保留此前已取得的 '+kept+' 笔对应来源流水。');
        }
        const priorityEmpty=Boolean(wbWork?.week&&part.financeComplete===false&&!part.entries.length);
        if(part.reportPending||priorityEmpty)windowsWithoutWbReport++;
        if(part.orders!==undefined)validateOrders(part.orders);
        const snapshotRange=platform==='yandex'&&part.orderSnapshotRange?part.orderSnapshotRange:window;
        if(!validDate(snapshotRange.from)||!validDate(snapshotRange.to)||snapshotRange.from<window.from||snapshotRange.to>window.to||snapshotRange.from>snapshotRange.to)throw new Error('订单报告覆盖日期超出同步账期。');
        const snapshots=validateOrderFinanceSnapshots(part.orderFinanceSnapshots,{platform,businessId:baseSettings().businessId,campaignId:baseSettings().campaignId,...snapshotRange});
        const paymentRows=validatePaymentRegister(part.paymentRegister,{platform,businessId:baseSettings().businessId,campaignId:baseSettings().campaignId,...window});
        if(part.fundEvidence)result.fundReports.push(part.fundEvidence);
        if(platform==='wb'&&part.financeComplete===false&&!part.entries.length&&existingRangeCount.get('live',window.from,window.to).count){
          // A terminal response can still be incomplete for our existing ledger.
          // Do not replay that rejected snapshot forever. Keep other completed
          // windows, the original task, and every platform retry deadline intact.
          const checkpoints=store.get('wbFinanceCheckpoints');
          if(checkpoints?.version===1&&Array.isArray(checkpoints.windows))store.set('wbFinanceCheckpoints',{...checkpoints,windows:checkpoints.windows.filter(item=>!(item.from===window.from&&item.to===window.to&&item.period==='weekly'&&item.complete===true))});
        }
        if(!priorityEmpty&&part.financeComplete===false&&!part.entries.length&&existingRangeCount.get('live',window.from,window.to).count)throw new Error(`${platformName} ${window.from} 至 ${window.to} 的报告暂未返回任何流水，已保留旧账本。`);
        for(const entry of part.entries){if(!entry.id||!validDate(entry.date)||entry.date<window.from||entry.date>window.to||entry.amount===null||entry.amount===''||!Number.isFinite(Number(entry.amount))||entry.currency!=='RUB'||ids.has(entry.id))throw new Error('流水数据校验失败（日期、金额、币种或重复编号），已保留原账本。');ids.add(entry.id);result.entries.push(entry);}
        result.rawResponses.push(...(part.rawResponses||[]));
        result.orders.push(...(part.orders||[]));
        result.orderFinanceSnapshots.push(...snapshots);
        if(part.orderFinanceSnapshots!==undefined)result.snapshotRanges.push(snapshotRange);
        result.paymentRegister.push(...paymentRows);
        if(part.paymentRegister!==undefined){
          const available=part.paymentRegisterRanges??[window];
          for(const range of available){
            if(!validDate(range.from)||!validDate(range.to)||range.from<window.from||range.to>window.to||range.from>range.to)throw new Error('付款状态报告的覆盖账期无法核对。');
            result.paymentRanges.push(range);
          }
        }
        for(const warning of part.warnings||[])warnings.add(warning);
        if(part.financeComplete===false)result.financeComplete=false;
        result.financeScope=part.financeScope||result.financeScope;
      }
      if(windowsWithoutWbReport===windows.length){
        store.transaction(()=>finishWbFinanceTask(store,wbWork,{receivedRows:false}));
        const message=`WB 中国在 ${from} 至 ${to} 暂无周报明细。平台请求已完成，返回 0 条。未入账订单会在后续财务检查时再匹配。`;
        if(source==='manual')throw new Error(message);
        sync={running:false,progress:100,message,error:null,source};
        setFinanceRealtimeState({lastError:null,coverageWarning:message,retryAt:null,retryAfterSeconds:null,failures:0,status:'waiting',source});
        return {fetchSucceeded:true,complete:false,reportPending:true,from,to,taskSource:wbWork.taskSource,count:0,changedCount:0,error:null};
      }
      result.warnings=[...warnings];
      buildReport({entries:result.entries,costs:store.costs('live'),settings:baseSettings(),from,to,platform});
      const overrides=store.get('quantityOverrides',{}),newEntries=new Map(result.entries.map(entry=>[entry.id,entry]));
      let cleared=0;
      const oldFinance=store.db.prepare('SELECT value FROM entries WHERE mode=? AND date>=? AND date<=? ORDER BY id').all('live',from,to).map(row=>JSON.parse(row.value));
      for(const oldEntry of oldFinance){
        if(!Object.hasOwn(overrides,oldEntry.id))continue;
        const next=newEntries.get(oldEntry.id);
        if(!next||['date','postingNumber','sku','amount','quantity'].some(key=>String(next[key])!==String(oldEntry[key]))){delete overrides[oldEntry.id];cleared++;}
      }
      if(cleared)result.warnings.push(`${cleared} 条流水已发生变化，旧人工数量确认已清除，请重新核对。`);
      const oldById=new Map(oldFinance.map(entry=>[entry.id,entry]));
      const changedIds=new Set([...oldById.keys(),...newEntries.keys()].filter(id=>canonical(oldById.get(id))!==canonical(newEntries.get(id))));
      const orderByNumber=new Map(store.orders('live').map(order=>[order.postingNumber,order]));
      const financeOrders=result.orders.filter(order=>{const old=orderByNumber.get(order.postingNumber);return !old||old.orderDateSource===order.orderDateSource;})
        .map(order=>platform==='ozon'?mergeOzonOrderIdentity(orderByNumber.get(order.postingNumber),order):platform==='yandex'?mergeYandexShipment(orderByNumber.get(order.postingNumber),order):order);
      const changedOrders=financeOrders.filter(order=>canonical(orderByNumber.get(order.postingNumber))!==canonical(order));
      const changedSnapshots=mergeOrderFinanceSnapshots(store.orderFinanceSnapshots('live'),result.orderFinanceSnapshots,{businessId:baseSettings().businessId,campaignId:baseSettings().campaignId,replaceRanges:result.snapshotRanges});
      const oldPayments=store.paymentRegister('live'),nextPayments=mergePaymentRegister(oldPayments,result.paymentRegister,result.paymentRanges);
      const paymentsChanged=canonical(oldPayments)!==canonical(nextPayments);
      const accumulated=store.get('automaticFinanceCoverage',[]),segment={from,to,deliverySchema:'finance',complete:true};
      const oldRanges=store.db.prepare('SELECT date_from,date_to FROM raw_sync WHERE date_to>=? AND date_from<=?').all(from,to).map(row=>({from:row.date_from,to:row.date_to,deliverySchema:'finance',complete:true}));
      const known=mergedCoverage([...accumulated,...oldRanges]),combined=mergedCoverage([...known,segment]);
      const newlyCovered=canonical(known)!==canonical(combined),changedCount=changedIds.size+changedOrders.length+changedSnapshots.length+Number(paymentsChanged),at=new Date().toISOString();
      store.transaction(()=>{
        if(source==='manual'||changedIds.size){
          store.db.prepare('DELETE FROM entries WHERE mode=? AND date>=? AND date<=?').run('live',from,to);
          const insert=store.db.prepare('INSERT OR REPLACE INTO entries(mode,id,date,value) VALUES (?,?,?,?)');
          for(const entry of result.entries)insert.run('live',String(entry.id),entry.date.slice(0,10),JSON.stringify(entry));
        }
        if(financeOrders.length)store.saveOrders('live',source==='automatic'?changedOrders:financeOrders);
        if(changedSnapshots.length)store.saveOrderFinanceSnapshots('live',changedSnapshots);
        if(paymentsChanged)store.replacePaymentRegister('live',nextPayments);
        if(result.fundReports.length){
          const updated=result.fundReports.reduce(mergeFundEvidence,store.get('fundEvidence',{}));
          store.set('fundEvidence',updated);
          if(!changedCount)bumpRevision();
        }
        const partialCleared=platform==='wb'&&store.get('wbPartialFinance')?.tokenHash===wbFinanceIdentity()&&clearWbPartialFinanceRange(store,{from,to});
        if(changedCount||partialCleared)bumpRevision();
        if(source==='manual'||changedCount||newlyCovered||partialCleared){
          const evidence=source==='automatic'?[{source:AUTO_FINANCE_AUDIT,rawResponses:result.rawResponses,coveredAt:at}]:result.rawResponses;
          store.db.prepare('INSERT INTO raw_sync(created_at,date_from,date_to,value) VALUES (?,?,?,?)').run(at,from,to,JSON.stringify(evidence));
          if(source==='automatic'){
            store.set('automaticFinanceCoverage',mergedCoverage([...accumulated,segment]));
            store.db.prepare("DELETE FROM raw_sync WHERE json_extract(value,'$[0].source')=? AND id NOT IN (SELECT id FROM raw_sync WHERE json_extract(value,'$[0].source')=? ORDER BY id DESC LIMIT 100)").run(AUTO_FINANCE_AUDIT,AUTO_FINANCE_AUDIT);
          }
        }
        const sourceCoverage=platform==='yandex'?{reportCoverage:mergeYandexReportCoverage(store.get('financeSource',{})?.reportCoverage,reportCoverage)}:{};
        if(longYandex)store.set(checkpointKey,null);
        store.set('quantityOverrides',overrides);store.set('mode','live');store.set('syncWarnings',result.warnings);store.set('financeSource',{complete:result.financeComplete!==false,scope:result.financeScope||null,...sourceCoverage});store.set('lastSync',{at,from,to,count:result.entries.length,source,changedCount});
        if(platform==='wb'){
          if(recordWbWeeklyDays(store,result.rawResponses)&&!changedCount)bumpRevision();
          finishWbFinanceTask(store,wbWork,{receivedRows:true});
        }
      });
      sync={running:false,progress:100,message:`${result.financeComplete?'同步完成':'已读取可用财务报告'}，共 ${result.entries.length} 条流水。`,error:null,source};connection.status='ok';
      setFinanceRealtimeState({lastSuccessAt:at,lastError:null,retryAt:null,retryAfterSeconds:null,coverageWarning:result.financeComplete?null:result.warnings.join('；')||'平台财务来源未覆盖全部花费。',failures:0,status:'waiting',source});
      return {fetchSucceeded:true,complete:result.financeComplete,count:result.entries.length,changedCount,snapshotCount:result.orderFinanceSnapshots.length,changedSnapshotCount:changedSnapshots.length,error:null,...(platform==='wb'?{from,to,taskSource:wbWork.taskSource}:{})};
    }catch(error){
      const recovered=recoverQueuedFinance(),changedCount=recovered?.entryCount||0;
      const message=safeError(error),retry=retryMetadata(error);sync={running:false,progress:0,message:changedCount?`已保存 ${changedCount} 个官方财务分项，完整同步待续。`:'同步失败，原账本已保留。',error:message,source,...retry};
      setFinanceRealtimeState({lastError:message,status:'backoff',source,...retry,...(retry.retryAt?{nextRunAt:retry.retryAt}:{})});return {fetchSucceeded:false,complete:false,count:changedCount,changedCount,error:message,...retry};
    }})();
    activeFinanceJob=job;void job.then(()=>{if(activeFinanceJob===job)activeFinanceJob=null;});
    return {accepted:true,job};
  }
  async function startOrderSync({from,to,source='manual',purpose='recent'}){
    if(closing)throw failure('服务正在关闭，请稍后重试。',503);
    if(sync.running||orderSync.running)throw failure('同步已在进行中。',409);
    const ozonHistory=purpose==='history',yandexPrices=purpose==='price-history';
    const history=ozonHistory||yandexPrices;
    if(ozonHistory&&(platform!=='ozon'||source!=='automatic'||from!==to))throw failure('历史状态复查仅支持 Ozon 单日自动同步。');
    validateRange(from,to,366);
    if(yandexPrices&&(platform!=='yandex'||source!=='automatic'||Date.parse(to)-Date.parse(from)>29*86400000))throw failure('历史订单金额复查仅支持 Yandex 自动同步，每次最多 30 天。');
    if(!['manual','automatic'].includes(source))throw failure('订单同步来源无效。');
    if(to>new Date().toLocaleDateString('sv-SE',{timeZone:'Europe/Moscow'}))throw failure('不能读取未来日期的订单。');
    if(source==='automatic'&&(!realtimeSettings().enabled||mode()==='demo'))throw failure('当前未启用真实订单自动更新。',409);
    const orderRetry=retryMetadata(store.get('realtimeOrderState',{}));
    if(orderRetry.retryAt)throw Object.assign(failure('订单接口正在平台冷却期，请等待后自动重试。',429),{code:'RATE_LIMIT'},orderRetry);
    if(!connected())throw failure(platform==='ozon'?'请先在连接设置中保存 Client ID 和 API Key。':'请先在店铺连接中填写当前平台所需凭据。');
    const priorSync=orderSync;
    orderSync={running:true,progress:0,message:yandexPrices?'正在补查历史订单金额…':ozonHistory?'正在复查历史订单状态…':'正在读取订单及状态…',error:null,source,purpose};
    if(!history)setRealtimeState({lastAttemptAt:new Date().toISOString(),status:'running',source});
    // Reserve the shared lock before asynchronous client construction. The job
    // owns it until validation and its single transaction have fully finished.
    const job=(async()=>{try{
      const c=await client();
      const result=await c.fetchOrderDates({from,to,onProgress:p=>{orderSync={...orderSync,...p,progress:p?.total?Math.min(99,Math.round(p.current/p.total*100)):orderSync.progress,running:true,error:null,source};}});
      if(!result.coverage||!Array.isArray(result.coverage.segments))throw failure('订单时间响应无效，原记录已保留。');
      validateOrders(result.orders);
      const unique=new Map();
      for(const order of result.orders){
        const previous=unique.get(order.postingNumber);
        if(previous&&canonical(previous)!==canonical(order))throw failure('同一货件返回冲突记录，已保留原订单。');
        unique.set(order.postingNumber,order);
      }
      const find=store.db.prepare('SELECT value FROM order_meta WHERE mode=? AND posting_number=?');
      const changed=[];
      for(const [id,order] of unique){
        const record=find.get('live',id),old=record?JSON.parse(record.value):null;
        const merged=platform==='wb'?mergeWbOrder(old,order):platform==='ozon'?mergeOzonOrderIdentity(old,order):mergeYandexShipment(old,order);
        if(old?.ledgerRubPerCny!=null)merged.ledgerRubPerCny=old.ledgerRubPerCny;
        if(canonical(old)!==canonical(merged))changed.push(merged);
        unique.set(id,merged);
      }
      const accumulated=store.get('automaticOrderCoverage',[]);
      const oldCoverage=store.db.prepare('SELECT coverage FROM order_sync WHERE date_to>=? AND date_from<=?').all(from,to).flatMap(row=>JSON.parse(row.coverage).segments||[]);
      const known=mergedCoverage([...accumulated,...oldCoverage]);
      const combined=mergedCoverage([...known,...result.coverage.segments]);
      const newlyCovered=canonical(known)!==canonical(combined),at=new Date().toISOString();
      store.transaction(()=>{
        store.saveOrders('live',source==='automatic'?changed:[...unique.values()]);
        if(source==='manual'||changed.length||newlyCovered){
          const evidence=source==='automatic'?[{source:AUTO_AUDIT,changedOrders:changed,coveredAt:at}]:result.rawResponses||[];
          store.db.prepare('INSERT INTO order_sync(created_at,date_from,date_to,complete,coverage,value) VALUES (?,?,?,?,?,?)').run(at,from,to,result.complete?1:0,JSON.stringify(result.coverage),JSON.stringify(evidence));
          if(source==='automatic'){
            store.set('automaticOrderCoverage',mergedCoverage([...accumulated,...result.coverage.segments]));
            store.db.prepare("DELETE FROM order_sync WHERE json_extract(value,'$[0].source')=? AND id NOT IN (SELECT id FROM order_sync WHERE json_extract(value,'$[0].source')=? ORDER BY id DESC LIMIT 100)").run(AUTO_AUDIT,AUTO_AUDIT);
          }
        }
        if(changed.length)bumpRevision();
        if(!history){
          store.set('lastOrderSync',{at,from,to,count:result.orders.length,complete:result.complete,source,changedCount:changed.length});
          store.set('orderWarnings',result.warnings||[]);
        }
        if(mode()!=='demo')store.set('mode','live');
      });
      const fetchSucceeded=result.coverage.segments.length>0&&(result.complete===true&&result.coverage.segments.every(segment=>segment.complete)||platform==='wb'&&result.coverage.segments.every(segment=>segment.complete||segment.sourceComplete===true&&segment.errorCode==='SOURCE_LIMITED'&&!segment.missingDateCount));
      const warning=result.complete?null:(result.warnings?.length?result.warnings:['来源覆盖范围有限，请按已同步记录核算。']).join('；');
      const retry=fetchSucceeded?{retryAt:null,retryAfterSeconds:null}:retryMetadata(result);
      const error=fetchSucceeded?null:safeError({message:(result.warnings?.length?result.warnings:['有时间段未完成']).join('；'),...retry});
      if(history){
        orderSync=priorSync;
        if(ozonHistory)recordOzonHistory(store,{from,at,success:fetchSucceeded,changedCount:changed.length,error,...retry});
        if(retry.retryAt)setRealtimeState({status:'backoff',lastError:error,...retry,nextRunAt:retry.retryAt});
        return {complete:Boolean(result.complete),fetchSucceeded,count:result.orders.length,changedCount:changed.length,error,...retry};
      }
      orderSync={running:false,progress:100,message:`${result.complete?'订单更新完成':'订单部分完成'}，共 ${result.orders.length} 个货件，变化 ${changed.length} 个。`,error,source,...retry};
      setRealtimeState({lastError:error,coverageWarning:warning,status:error?'backoff':'waiting',...(fetchSucceeded?{lastSuccessAt:at,failures:0}:{}),source,...retry,...(retry.retryAt?{nextRunAt:retry.retryAt}:{})});
      return {complete:Boolean(result.complete),fetchSucceeded,count:result.orders.length,changedCount:changed.length,error,...retry,
        ...(platform==='wb'&&result.statisticsStartedAt?{statisticsStartedAt:result.statisticsStartedAt}:{})};
    }catch(error){
      const message=safeError(error),retry=retryMetadata(error);
      if(history){
        orderSync=priorSync;
        if(ozonHistory)recordOzonHistory(store,{from,at:new Date().toISOString(),success:false,error:message,...retry});
        if(retry.retryAt)setRealtimeState({status:'backoff',lastError:message,...retry,nextRunAt:retry.retryAt});
        return {complete:false,fetchSucceeded:false,count:0,changedCount:0,error:message,...retry};
      }
      orderSync={running:false,progress:0,message:'订单时间更新失败，已保留原记录。',error:message,source,...retry};
      setRealtimeState({lastError:message,status:'backoff',source,...retry,...(retry.retryAt?{nextRunAt:retry.retryAt}:{})});
      return {complete:false,fetchSucceeded:false,count:0,changedCount:0,error:message,...retry};
    }})();
    activeOrderJob=job;
    void job.then(()=>{if(activeOrderJob===job)activeOrderJob=null;});
    return {accepted:true,job};
  }
  const fundsCache=new Map();
  const report=(url,liveOnly=false)=>{
    const isDemo=!liveOnly&&mode()==='demo',reportMode=isDemo?'demo':'live';
    const from=url.searchParams.get('from')||'2000-01-01', to=url.searchParams.get('to')||'2100-01-01';
    validateRange(from,to,40000);
    const {entries,archive,dailyReview,netting}=store.accountingEntries(reportMode);
    const dateBasis=url.searchParams.get('dateBasis')||'order';
    if(!['order','accrual'].includes(dateBasis))throw failure('日期模式无效。');
    let reportInput={entries,orders:store.accountingOrders(reportMode,entries),orderFinanceSnapshots:store.orderFinanceSnapshots(reportMode),paymentRegister:store.paymentRegister(reportMode),dateBasis,costs:store.costs(reportMode),settings:isDemo?settings():baseSettings(),from,to,search:url.searchParams.get('search')||'',status:url.searchParams.get('status')||'',platform,forecastDetailPostingNumber:url.pathname==='/api/order-detail'?url.searchParams.get('postingNumber'):null};
    reportInput.orderTimeZone=orderZone(isDemo);
    const storeFx=reportInput.settings.rubPerCny??10;
    const domestic=ledgerMarket(platform,reportInput.settings)!=='cn';
    const inYuan=!liveOnly&&!domestic&&url.searchParams.get('currency')==='shop';
    if(inYuan)reportInput=yuanReportInput(reportInput);
    const result=buildReport(reportInput);
    const portfolioInput=liveOnly&&!domestic?yuanReportInput(reportInput):null;
    const portfolioYuan=portfolioInput?buildReport(portfolioInput):null;
    if(portfolioYuan)applyPortfolioYuan(result,portfolioYuan);
    result.displayCurrency=inYuan?'CNY':'RUB';
    result.shopRubPerCny=storeFx;
    if(inYuan)result.summary.currency='CNY';
    result.platform=platform;result.shopId=shopId;
    const financeSource=isDemo?null:store.get('financeSource');
    if(financeSource){result.financeComplete=financeSource.complete;result.financeScope=financeSource.scope;if(!financeSource.complete)result.summary.profit=null;}
    if(financeSource?.reportCoverage)result.financeReportCoverage=financeSource.reportCoverage
      .filter(row=>row.from<=to&&row.to>=from).map(row=>({...row,from:row.from<from?from:row.from,to:row.to>to?to:row.to}));
    result.warnings??=[];
    if(netting?.entries.some(e=>(dateBasis==='order'?e.orderDate:e.date)>=from&&(dateBasis==='order'?e.orderDate:e.date)<=to))
      result.warnings.push('含 Yandex 历史付款报告中已结算的买家付款和退款，已按订单与商品核对重复流水。');
    if(archive.entries.length)result.warnings.push('已核验的 WB 官方报表补充 API 未覆盖的流水。归档明细以原表销售日列示，API 财务流水使用平台入账日。');
    if(entries.some(e=>e.dateSource==='wb.daily.rrDate'&&e.date>=from&&e.date<=to))result.warnings.push('含 WB 官方日报已公布的收支。正式周报发布后替换对应日报明细。');
    const overlaps=dailyReview.filter(e=>{
      const date=dateBasis==='order'&&e.orderDate?e.orderDate:e.date;
      return date>=from&&date<=to;
    });
    if(overlaps.length)result.warnings.push('有 '+overlaps.length+' 项 WB 日报与同期财务记录的项目相同、金额不同，暂按已登记的财务记录核算，日报差异待核。');
    for(const excluded of archive.excluded)result.warnings.push(`WB 报表 №${excluded.reportId} 暂未纳入经营汇总：${excluded.reason}`);
    const partial=isDemo?null:visibleWbPartial();
    if(partial?.windows.some(window=>window.from<=to&&window.to>=from)){
      result.financeComplete=false;result.financeScope='wb-weekly-sales-report';result.summary.profit=null;
      result.warnings.push('所选期间包含已核实的 WB 周报明细，完整分页仍待确认。');
    }
    result.warnings.push(...store.get(isDemo?'demoWarnings':'syncWarnings',[]));
    if(!isDemo)result.warnings.push(...store.get('orderWarnings',[]));
    if(!isDemo&&url.searchParams.has('from')&&url.searchParams.has('to')){
      const ranges=[...store.get('automaticFinanceCoverage',[]).map(item=>({date_from:item.from,date_to:item.to})),...store.db.prepare('SELECT date_from,date_to FROM raw_sync WHERE date_to>=? AND date_from<=?').all(from,to)];
      let missing=0,firstMissing='';
      for(let timestamp=Date.parse(from);timestamp<=Date.parse(to);timestamp+=86400000){
        const date=new Date(timestamp).toISOString().slice(0,10);
        const partialSource=result.financeReportCoverage?.some(row=>row.status==='ACCESS_DENIED'&&row.from<=date&&row.to>=date);
        if(partialSource||!ranges.some(range=>range.date_from<=date&&range.date_to>=date)){missing++;if(!firstMissing)firstMissing=date;}
      }
      result.coverage={complete:missing===0,missingDays:missing,firstMissing};
      result.financeCoverage={...result.coverage};
      if(missing){result.warnings.unshift(`所选期间有 ${missing} 天尚未同步（最早 ${firstMissing}），当前金额只反映已同步数据，请补齐账期后核对。`);result.summary.profit=null;}
      if(dateBasis==='order'||url.pathname==='/api/report'){
        const records=[...store.get('automaticOrderCoverage',[]),...store.db.prepare('SELECT coverage FROM order_sync WHERE date_to>=? AND date_from<=?').all(firstSourceDay(from,reportInput.orderTimeZone),to).flatMap(r=>JSON.parse(r.coverage).segments||[])];
        let orderMissing=0,firstOrderMissing='';
        for(let timestamp=Date.parse(from);timestamp<=Date.parse(to);timestamp+=86400000){
          const date=new Date(timestamp).toISOString().slice(0,10);
          const boundaries=new Set([firstSourceDay(date,reportInput.orderTimeZone),date]);
          if(!schemas.every(schema=>[...boundaries].every(sourceDay=>records.some(r=>r.complete&&r.deliverySchema===schema&&r.from<=sourceDay&&r.to>=sourceDay)))){orderMissing++;if(!firstOrderMissing)firstOrderMissing=date;}
        }
        result.orderCoverage={complete:orderMissing===0,missingDays:orderMissing,firstMissing:firstOrderMissing};
        if(dateBasis==='order'){
          result.coverage={complete:missing===0&&orderMissing===0,missingDays:Math.max(missing,orderMissing),firstMissing:firstMissing||firstOrderMissing};
          if(orderMissing){result.warnings.unshift(`有 ${orderMissing} 天的下单记录尚未完整读取，请点击“更新订单时间”。缺少下单日期时不会用入账日代替。`);result.summary.profit=null;}
          result.warnings.push('下单模式纳入这些订单截至最近同步的全部财务记录；平台后续入账、退款及扣费会在再次同步后更新。');
        }
      }
    }
    if(url.pathname==='/api/report'){
      const asOf=store.get(isDemo?'demoLastSync':'lastSync')?.at??null;
      const orderAsOf=store.get(isDemo?'demoLastOrderSync':'lastOrderSync')?.at??null;
      const fx=reportInput.settings.rubPerCny??10;
      const key=JSON.stringify([reportMode,dateBasis,reportInput.orderTimeZone,from,to,fx,inYuan,Boolean(portfolioYuan),storeFx,revision(),asOf,orderAsOf,result.financeCoverage,result.orderCoverage,
        result.financeComplete??null,store.db.prepare('PRAGMA data_version').get().data_version]);
      if(!fundsCache.has(key)){
        const orderReport=dateBasis==='order'&&!reportInput.search&&['all',''].includes(reportInput.status)?result:
          buildReport({...reportInput,dateBasis:'order',search:'',status:'all'});
        const rawEvidence=isDemo?{}:store.get('fundEvidence',{});
        const evidence=inYuan?yuanFundEvidence(rawEvidence,storeFx):rawEvidence;
        const fundEvidence={...evidence,lastError:isDemo?null:store.get('fundSyncState')?.lastError};
        // Earlier Yandex transaction reports incorrectly certified entire
        // bank date ranges. Their individually reconciled payouts remain valid.
        if(platform==='yandex')fundEvidence.coverage=(fundEvidence.coverage||[]).filter(row=>row.source!=='Yandex 付款报告 · 已转账银行付款单');
        const funds=buildShopFunds({report:result,orderReport,entries:reportInput.entries,paymentRegister:reportInput.paymentRegister,fundEvidence,
          platform,from,to,dateBasis,rubPerCny:fx,orderCoverage:result.orderCoverage,financeCoverage:result.financeCoverage,asOf,orderAsOf});
        if(portfolioYuan){
          const nativeOrder=dateBasis==='order'&&!reportInput.search&&['all',''].includes(reportInput.status)?portfolioYuan:buildReport({...portfolioInput,dateBasis:'order',search:'',status:'all'});
          const nativeFunds=buildShopFunds({report:portfolioYuan,orderReport:nativeOrder,entries:portfolioInput.entries,
            paymentRegister:portfolioInput.paymentRegister,fundEvidence:yuanFundEvidence(fundEvidence,storeFx),platform,from,to,dateBasis,rubPerCny:1,
            orderCoverage:result.orderCoverage,financeCoverage:result.financeCoverage,asOf,orderAsOf});
          for(const kind of Object.keys(funds))funds[kind].cny=nativeFunds[kind].cny;
        }
        fundsCache.set(key,funds);
        if(fundsCache.size>8)fundsCache.delete(fundsCache.keys().next().value);
      }
      result.funds=fundsCache.get(key);
    }
    return result;
  };
  const json=(res,value,status=200)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(value));};
  const handle=async(req,res)=>{
    res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    try{
      const port=getPort?.()??server.address()?.port;
      if(requestGuard)requestGuard(req);
      else {
      if(![`127.0.0.1:${port}`,`localhost:${port}`].includes(req.headers.host))throw failure('拒绝非本机访问。',403);
      const origin=req.headers.origin;
      if(origin && ![`http://127.0.0.1:${port}`,`http://localhost:${port}`].includes(origin))throw failure('拒绝跨站请求。',403);
      if(!['GET','HEAD'].includes(req.method) && req.headers['x-ozon-local']!=='1')throw failure('请求校验失败，请刷新软件页面。',403);
      }
      const url=new URL(req.url,`http://127.0.0.1:${port}`),path=url.pathname;
      if(path==='/api/health'&&req.method==='GET')return json(res,{app:'ozon-local-ledger',version:'2.0.0'});
      if(path==='/api/orders/live'&&req.method==='GET')return json(res,{realtime:realtimeSettings(),financeRealtime:financeRealtimeSettings(),orderSync,lastOrderSync:store.get('lastOrderSync'),lastSync:store.get('lastSync'),revision:revision(),mode:mode(),connected:connected(),financeSync:sync});
      if(path==='/api/finance/live'&&req.method==='GET')return json(res,{financeRealtime:financeRealtimeSettings(),financeSync:sync,lastSync:store.get('lastSync'),revision:revision(),mode:mode(),connected:connected()});
      if(path==='/api/finance/live'&&req.method==='POST'){
        const input=await body(req);
        if(typeof input?.enabled!=='boolean'||!financeIntervals.includes(input.intervalSeconds))throw failure('请选择列表中的财务自动更新间隔。');
        store.set('realtimeFinance',{enabled:input.enabled,intervalSeconds:input.intervalSeconds});
        setFinanceRealtimeState({nextRunAt:null,failures:0,lastError:null,status:input.enabled?'waiting':'disabled'});
        return json(res,{ok:true,financeRealtime:financeRealtimeSettings()});
      }
      if(path==='/api/orders/live'&&req.method==='POST'){
        const input=await body(req);
        if(typeof input?.enabled!=='boolean'||![60,300,900].includes(input.intervalSeconds))throw failure('请选择自动更新开关及 1、5 或 15 分钟间隔。');
        store.set('realtimeOrders',{enabled:input.enabled,intervalSeconds:input.intervalSeconds});
        setRealtimeState({nextRunAt:null,failures:0,lastError:null,status:input.enabled?'waiting':'disabled'});
        return json(res,{ok:true,realtime:realtimeSettings()});
      }
      if(path==='/api/state'&&req.method==='GET'){
        const visibleSettings=settings();
        if(req.ledgerAccess?.readOnly)for(const key of ['clientId','businessId','campaignId','accountId'])delete visibleSettings[key];
        return json(res,{settings:visibleSettings,connected:connected(),platform,shop:{id:shopId,...shopPresentation(platform,visibleSettings,platformName),platform},mode:mode(),lastSync:store.get(mode()==='demo'?'demoLastSync':'lastSync'),lastOrderSync:store.get(mode()==='demo'?'demoLastOrderSync':'lastOrderSync'),costs:store.costs(dataMode()),sync,orderSync,realtime:realtimeSettings(),financeRealtime:financeRealtimeSettings(),revision:revision(),connection,...store.ledgerCounts(dataMode()),credentialError,quantityOverrides:store.get(mode()==='demo'?'demoQuantityOverrides':'quantityOverrides',{}),keyStorage:credentialStorage(),...(await shopContext?.(shopId,req))});
      }
      if(path==='/api/report'&&req.method==='GET'){
        const detail=url.searchParams.get('detail')||'full';
        if(!['full','summary'].includes(detail))throw failure('报表明细模式无效。');
        const data=report(url),value=detail==='summary'?summarizeReport(data):data;
        const content=Buffer.from(JSON.stringify(value));
        const acceptsGzip=String(req.headers['accept-encoding']||'').split(',').some(item=>{const [name,...parts]=item.trim().toLowerCase().split(';');return name==='gzip'&&!parts.some(part=>/^q\s*=\s*0(?:\.0*)?$/.test(part.trim()));});
        const compressed=content.length>16384&&acceptsGzip;
        const body=compressed?await gzipAsync(content):content;
        if(res.destroyed)return;
        res.writeHead(200,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','Vary':'Accept-Encoding','Content-Length':body.length,...(compressed?{'Content-Encoding':'gzip'}:{})});return res.end(body);
      }
      if(path==='/api/order-detail'&&req.method==='GET'){
        const postingNumber=url.searchParams.get('postingNumber');
        if(!postingNumber||postingNumber.length>200||/[\x00-\x1f]/.test(postingNumber))throw failure('请选择有效订单。');
        const data=report(url),order=data.orders.find(item=>item.postingNumber===postingNumber);
        if(!order)throw failure('当前筛选范围没有此订单。',404);
        const detail=explainOrderEntries(data,order);
        if(platform==='wb' && mode()!=='demo'){
          detail.wbWeeklyReports=store.wbOrderReportRows(order.postingNumber);
          detail.wbSalesStatistics=salesReference.forOrder(order.postingNumber);
          if(apiKey){
            const tokenHash=wbSyncIdentity(apiKey,baseSettings().wbSellerMarket==='cn'?'cn':'ru');
            detail.wbPendingSettlement=wbPendingSettlement(store,tokenHash,order.postingNumber,detail.wbWeeklyReports.reports.map(report=>report.reportId));
          }
        }
        return json(res,{order:detail});
      }
      if(path==='/api/reconciliation/orders'&&req.method==='GET'){
        const from=url.searchParams.get('from'),to=url.searchParams.get('to');validateRange(from,to,366);
        const basis=url.searchParams.get('status')||'',format=url.searchParams.get('format')||'json';
        if(!['','actual','estimate','unavailable'].includes(basis)||!['json','xlsx'].includes(format))throw failure('逐单核对状态或导出格式无效。');
        if((url.searchParams.get('search')||'').length>200)throw failure('订单搜索内容过长。');
        const query=new URL(url);query.searchParams.delete('status');
        const generate=()=>buildOrderReconciliation({...report(query),from,to},{basis,includeDays:format==='xlsx'});
        if(format==='xlsx'){
          const workbook=await withBackupExport(async()=>{const {createReconciliationWorkbook}=await import('./xlsx-backup.mjs');return createReconciliationWorkbook(generate());});
          res.writeHead(200,{'Content-Type':XLSX_MIME,'Content-Disposition':`attachment; filename="order-reconciliation-${from}-${to}.xlsx"`,'Content-Length':workbook.length});return res.end(workbook);
        }
        return json(res,reconciliationPage(generate(),{page:url.searchParams.get('page')||1,pageSize:url.searchParams.get('pageSize')||50}));
      }
      if(path==='/api/expense-detail'&&req.method==='GET'){
        const data=report(url);
        return json(res,expenseDetailPage(data,{group:url.searchParams.get('group')||'',category:url.searchParams.get('category')||'',scope:url.searchParams.get('scope')||'',page:url.searchParams.get('page')||'1',pageSize:url.searchParams.get('pageSize')||'50'}));
      }
      if(path==='/api/pricing/catalog'&&req.method==='GET'){
        const {pricingCatalog}=await import('./pricing-catalog.mjs');
        return json(res,{...pricingCatalog(),profiles:pricingProfiles(store.pricingPlans(dataMode()))});
      }
      if(path.startsWith('/api/pricing/') && url.searchParams.has('sellerMarket') && !['ru','cn'].includes(url.searchParams.get('sellerMarket')))throw failure('请选择有效的卖家市场。');
      if(url.searchParams.get('sellerMarket')==='cn' && req.method==='GET' && ['/api/pricing/rates','/api/pricing/platform-sku'].includes(path)){
        const p=Object.fromEntries(url.searchParams);
        const {getWbTariffTokens,wbTariffStore}=localPricingOptions(p);
        const rates=await crossborderRates({...p,query:p.q||'',limit:100,offset:Number(p.offset||0)},getWbTariffTokens,wbTariffStore);
        return json(res,{...rates,sellerMarket:'cn',options:rates.rates||[]});
      }
      if(url.searchParams.get('sellerMarket')==='cn' && ['/api/pricing/shipping','/api/pricing/ozon-route'].includes(path)){
        if(path==='/api/pricing/shipping'&&req.method==='GET'&&url.searchParams.get('platform')==='wb'){
          return json(res,wbChinaShippingForPricing(Object.fromEntries(url.searchParams)));
        }
        throw failure('请使用相应的跨境承运报价。');
      }
      if(req.method==='GET' && url.searchParams.get('platform')==='yandex' && ['/api/pricing/rates','/api/pricing/platform-sku'].includes(path)){
        const {getOtherPublicPricingRates,lookupMarketSku}=await import('./public-market-pricing.mjs');
        const {newYandexPlacementPeriod}=await import('../public/pricing-engine.js');
        const p=Object.fromEntries(url.searchParams),date=p.date||undefined;
        if(path.endsWith('/platform-sku') || p.sku || p.categoryId || newYandexPlacementPeriod(date) || p.date || p.offset!=null){
          const result=(path.endsWith('/platform-sku') || p.sku)?await lookupMarketSku({platform:'yandex',sku:p.sku,date}):
            getOtherPublicPricingRates({platform:'yandex',query:p.q||'',categoryId:p.categoryId||'',offset:Number(p.offset||0),date});
          return json(res,{...result,sellerMarket:'ru',options:result.rates,sourceUrl:result.url});
        }
      }
      if(path==='/api/pricing/rates'&&req.method==='GET'){
        const requested=url.searchParams.get('platform');
        if(!['ozon','wb','yandex'].includes(requested))throw failure('请选择有效的平台。');
        const sku=(url.searchParams.get('sku')||'').trim(),query=(url.searchParams.get('q')||'').trim().toLocaleLowerCase();
        if(sku.length>128||query.length>120)throw failure('请缩短 SKU 或类目搜索词。');
        if(requested==='ozon'&&!sku)throw failure('请输入要参考的已有 Ozon SKU。');
        if(requested!=='yandex'&&(requested!==platform||!connected()||mode()==='demo'))throw failure('请切换到已连接该平台的真实店铺读取佣金；也可查看官方费率表后手填。');
        const filterRates=result=>{
          const matching=query?result.rates.filter(rate=>[rate.categoryId,rate.categoryName,rate.groupName].some(value=>String(value??'').toLocaleLowerCase().includes(query))):result.rates;
          return json(res,{...result,rates:matching.slice(0,250),total:matching.length});
        };
        if(requested==='yandex'){
          const {getYandexPlacement}=await import('./yandex-pricing.mjs');
          return filterRates(await getYandexPlacement(store, { legacyDirectory: dataDir }));
        }
        const key=JSON.stringify([requested,sku]);
        let cached=pricingRateCache.get(key);
        if(!cached||cached.expires<Date.now()){
          const accessToken=apiKey, clientId=baseSettings().clientId;
          const readRates=import('./pricing-catalog.mjs').then(({fetchPricingRates})=>fetchPricingRates({platform:requested,apiKey:accessToken,clientId,sku}));
          const promise=readRates.catch(error=>{
            if(pricingRateCache.get(key)?.promise===promise)pricingRateCache.delete(key);
            const message=String(error.message||'未读取到平台佣金。');
            throw failure(accessToken?message.replaceAll(accessToken,'[已隐藏密钥]'):message);
          });
          cached={expires:Date.now()+15*60*1000,promise};
          if(pricingRateCache.size>=64)pricingRateCache.delete(pricingRateCache.keys().next().value);
          pricingRateCache.set(key,cached);
        }
        return filterRates(await cached.promise);
      }
      if(path==='/api/pricing/ozon-route'&&req.method==='GET'){
        if(platform!=='ozon')throw failure('请切换到 Ozon 店铺。');
        const {ozonRoute}=await import('./ozon-route.mjs');
        return json(res,ozonRoute(Object.fromEntries(url.searchParams)));
      }
      if(path==='/api/pricing/shipping'&&req.method==='GET'){
        const requested=url.searchParams.get('platform');
        if(!['ozon','wb','yandex'].includes(requested)||requested!==platform||!connected()||mode()==='demo')throw failure('请切换到对应平台已连接的真实店铺查询运费。');
        const params=Object.fromEntries(url.searchParams);
        if(Object.values(params).some(value=>value.length>100))throw failure('运费查询参数过长。');
        const key='shipping:'+canonical(params);
        let cached=pricingRateCache.get(key);
        if(!cached||cached.expires<Date.now()){
          const {fetchShippingRates}=await import('./pricing-shipping.mjs');
          let fetchImpl;
          if(requested==='yandex'){
            const {YandexClient}=await import('./yandex.mjs');
            fetchImpl=new YandexClient({...baseSettings(),apiKey}).fetchImpl;
          }
          const promise=fetchShippingRates({platform:requested,fulfillment:params.fulfillment,apiKey,date:params.date,shipping:params,fetchImpl,
            ...(requested==='ozon'?{ozonClient:await client()}:{})}).catch(error=>{pricingRateCache.delete(key);throw error;});
          cached={expires:Date.now()+15*60*1000,promise};
          if(pricingRateCache.size>=64)pricingRateCache.delete(pricingRateCache.keys().next().value);
          pricingRateCache.set(key,cached);
        }
        return json(res,await cached.promise);
      }
      if(path==='/api/pricing/calculate'&&req.method==='POST'){
        const input=(await body(req))?.input;
        return json(res,await calculateAccountPlan(input,localPricingOptions(input)));
      }
      if(path==='/api/pricing/plans'&&req.method==='GET')return json(res,{plans:store.pricingPlans(dataMode())});
      if(path==='/api/pricing/plans'&&req.method==='POST'){
        const payload=await body(req),id=payload?.id??null;
        if(id!==null&&!pricingId(id))throw failure('定价方案编号无效。');
        const creationId=payload?.creationId??null;
        if(creationId!==null&&(id!==null||!pricingId(creationId)))throw failure('新定价方案编号无效。');
        const plan=store.savePricingPlan(dataMode(),id,await calculateAccountPlan(payload?.input,{...localPricingOptions(payload?.input),save:true}),new Date().toISOString(),creationId);
        if(!plan)throw failure('当前店铺没有该定价方案。',404);
        return json(res,{plan},id?200:201);
      }
      if(path==='/api/pricing/plans'&&req.method==='DELETE'){
        const id=(await body(req))?.id;
        if(!pricingId(id))throw failure('定价方案编号无效。');
        if(!store.deletePricingPlan(dataMode(),id))throw failure('当前店铺没有该定价方案。',404);
        return json(res,{ok:true});
      }
      if(path==='/api/posting-lookup'&&req.method==='GET'){
        const term=(url.searchParams.get('postingNumber')||'').trim();
        if(!term||term.length>128)throw failure('请输入有效的货件编号。');
        const orders=store.orders(dataMode());
        const order=orders.find(o=>o.postingNumber===term)||(platform==='wb'&&orders.find(o=>o.marketplaceOrderId!=null&&String(o.marketplaceOrderId)===term));
        const postingNumber=order?.postingNumber||term;
        const entries=store.entries(dataMode());
        const matches=(platform==='ozon'?attributeOzonAcquiringFees(entries,orders):entries).filter(entry=>entry.postingNumber===postingNumber);
        if(!matches.length&&!order)return json(res,{found:false,postingNumber});
        const dates=matches.map(entry=>entry.date).sort(),named=matches.find(e=>e.name&&!e.name.startsWith('SKU '))||matches[0];
        const displayedDate=order&&platform==='ozon'?projectOrderDate(order.orderAt,order.orderDate,orderZone(mode()==='demo')).date:order?.orderDate;
        return json(res,{found:true,postingNumber,...(platform==='wb'&&order?.marketplaceOrderId?{marketplaceOrderId:String(order.marketplaceOrderId)}:{}),from:dates[0]||null,to:dates.at(-1)||null,accrualFrom:dates[0]||null,accrualTo:dates.at(-1)||null,accrualLabel:dates.length?dates.join('、'):'暂入账',orderAt:order?.orderAt||null,orderDate:displayedDate||null,orderDateSource:order?.orderDateSource||null,deliverySchema:order?.deliverySchema||matches.find(e=>e.deliverySchema)?.deliverySchema||'',name:named?.name||order?.products?.[0]?.name||''});
      }
      if(path==='/api/connection'&&req.method==='POST'){
        if(sync.running||orderSync.running||wbOrderJobs().length)throw failure('同步进行中，请完成后再更改店铺连接。',409);
        const input=await body(req),old=baseSettings();
        if(input.wbSellerMarket!==undefined && (platform!=='wb'||!['','cn','ru'].includes(input.wbSellerMarket)))throw failure('请选择正确的 WB 店铺所属市场。');
        if(input.yandexSellerMarket!==undefined && (platform!=='yandex'||!['','cn','ru'].includes(input.yandexSellerMarket)))throw failure('请选择正确的 Yandex 店铺所属市场。');
        const clientId=String(input.clientId??'').trim(),shopName=String(input.shopName??'').trim();
        const businessId=String(input.businessId??'').trim(),campaignId=String(input.campaignId??'').trim();
        if(platform==='ozon'&&!/^\d{1,30}$/.test(clientId))throw failure('Client ID 应为数字，请从 Ozon Seller 后台复制。');
        if(platform==='yandex'&&(!/^[1-9]\d{0,14}$/.test(businessId)||!/^[1-9]\d{0,14}$/.test(campaignId)))throw failure('Yandex Business ID 与 Campaign ID 均须为正整数。');
        if(!shopName||shopName.length>80)throw failure('请填写店铺名称（不超过 80 字）。');
        const savedFunds=store.get('fundEvidence');
        const hasData=store.entries('live').length||store.orders('live').length||store.orderFinanceSnapshots('live').length||store.paymentRegister('live').length||store.wbFinanceReports().length||salesReference?.hasRecords()||savedFunds?.balance||savedFunds?.withdrawals?.length;
        const sameIdentity=platform==='ozon'?old.clientId===clientId:platform==='yandex'?old.businessId===businessId&&old.campaignId===campaignId:true;
        if(hasData&&!sameIdentity)throw failure('该店已有数据，不能更换所属账号；请在店铺管理中新建店铺，避免混账。');
        const nextKey=String(input.apiKey??'').trim()||(sameIdentity?apiKey:'');
        if(!nextKey||nextKey.length>(platform==='wb'?8192:1000)||/[\r\n]/.test(nextKey))throw failure('请填写有效的 API Key。');
        let accountId=old.accountId||'';
        if(platform==='wb'&&nextKey!==apiKey){
          try{accountId=String((await (await makeClient(nextKey,input.wbSellerMarket)).testConnection())?.accountId||'');}catch(error){throw failure(String(error.message||'WB 令牌验证失败。').replaceAll(nextKey,'[已隐藏密钥]'));}
          if(!accountId||hasData&&accountId!==old.accountId)throw failure('无法确认新令牌属于原 WB 店铺。请使用原店铺令牌或另建店铺。');
        }
        const encrypted=await protect(nextKey);
        if(platform==='wb'&&accountId!==old.accountId&&salesReference.hasRecords())throw failure('店铺已有销售统计，请为不同的 WB 卖家新建店铺。',409);
        if(sync.running||orderSync.running||wbOrderJobs().length||baseSettings().clientId!==old.clientId||baseSettings().accountId!==old.accountId||baseSettings().campaignId!==old.campaignId||baseSettings().wbSellerMarket!==old.wbSellerMarket||(platform==='wb' && activeRankingJob))throw failure('店铺设置已变化或正在同步，请重试。',409);
        validateShopIdentity?.(shopId,platform,platform==='ozon'?clientId:platform==='wb'?accountId:campaignId);
        const marketUpdate=platform==='wb' && input.wbSellerMarket!==undefined ? {wbSellerMarket:input.wbSellerMarket} : {};
        if(platform==='yandex'){
          if(!sameIdentity)marketUpdate.yandexBusinessCurrency=null;
          if(input.yandexSellerMarket!==undefined)marketUpdate.yandexSellerMarket=input.yandexSellerMarket;
        }
        if(platform==='ozon'&&old.clientId&&!sameIdentity)Object.assign(marketUpdate,{ozonSellerMarket:'',ozonOfficialMarket:'',ozonOfficialCurrency:null});
        store.transaction(()=>{
          if(Object.hasOwn(marketUpdate,'wbSellerMarket'))switchWbSyncMarket(store,old.wbSellerMarket,input.wbSellerMarket);
          if(!sameIdentity||platform==='wb'&&(old.accountId!==accountId||Object.hasOwn(marketUpdate,'wbSellerMarket')&&(old.wbSellerMarket||'ru')!==input.wbSellerMarket)){
            store.set('fundEvidence',{});store.set('fundSyncState',{});store.set('fundRequestedRange',null);bumpRevision();
          }else if(nextKey!==apiKey)store.set('fundSyncState',{});
          store.set('settings',{...baseSettings(),...marketUpdate,shopName,clientId:platform==='ozon'?clientId:'',businessId:platform==='yandex'?businessId:'',campaignId:platform==='yandex'?campaignId:'',accountId,platform});
          store.set('encryptedApiKey',encrypted);
          if(platform==='wb'&&nextKey!==apiKey){store.set('wbFinanceTask',null);store.set('wbFinanceCheckpoints',null);}
        });
        if(nextKey!==apiKey)for(const source of Object.values(wbOrderSources))source.resetPermission();
        apiKey=nextKey;pricingRateCache.clear();credentialError='';connection.status='saved';connection.lastChecked=null;
        return json(res,{ok:true,message:encrypted?'连接已保存，API Key 已加密保存在账本服务端。':'连接已保存，API Key 仅保留到软件关闭。'});
      }
      if(path==='/api/connection/test'&&req.method==='POST'){
        if(sync.running||orderSync.running)throw failure('同步中，请稍后测试连接。',409);
        const c=await client();
        if(sync.running||orderSync.running)throw failure('同步中，请稍后测试连接。',409);
        try{const result=await c.testConnection();connection.status='ok';connection.lastChecked=new Date().toISOString();connection.retryAt=null;connection.retryAfterSeconds=null;return json(res,{ok:true,message:result?.message||platformName+' API 连接验证通过。',...(platform==='yandex'?yandexConnectionMetadata(result,baseSettings()):{})});}
        catch(error){connection.status='error';connection.lastChecked=new Date().toISOString();Object.assign(connection,retryMetadata(error));throw error;}
      }
      if(path==='/api/settings'&&req.method==='POST'){
        const input=await body(req),patch={};
        if(Object.hasOwn(input,'ozonSellerMarket')){
          if(platform!=='ozon'||!['','ru','cn'].includes(input.ozonSellerMarket))throw failure('请选择有效的 Ozon 店铺合同市场。');
          if(mode()!=='demo'&&baseSettings().ozonOfficialMarket&&baseSettings().ozonOfficialMarket!==input.ozonSellerMarket)throw failure('卖家官方资料已确认合同市场，请核对当前店铺。');
          patch.ozonSellerMarket=input.ozonSellerMarket;
        }
        if(Object.hasOwn(input,'orderTimeZone')){
          if(platform!=='ozon'||!['Europe/Moscow','Asia/Shanghai'].includes(input.orderTimeZone))throw failure('请选择 Ozon 店铺的下单时区。');
          patch.orderTimeZone=input.orderTimeZone;
        }
        if(Object.hasOwn(input,'rubPerCny')){
          const v=input.rubPerCny;
          if(v!==null&&v!==''&&(!Number.isFinite(Number(v))||Number(v)<=0||Number(v)>100000))throw failure('汇率须大于 0，单位为 1 人民币兑换的卢布数。');
          patch.rubPerCny=v===null||v===''?null:Number(v);
        }
        if(!Object.keys(patch).length)throw failure('请选择要修改的账本设置。');
        store.transaction(()=>{
          if(mode()==='demo'){
            if('rubPerCny' in patch)store.set('demoRubPerCny',patch.rubPerCny);
            if('orderTimeZone' in patch)store.set('demoOrderTimeZone',patch.orderTimeZone);
            if('ozonSellerMarket' in patch)store.set('demoOzonSellerMarket',patch.ozonSellerMarket);
          }else store.set('settings',{...baseSettings(),...patch});
          bumpRevision();
        });
        return json(res,{ok:true});
      }
      if(path==='/api/sync'&&req.method==='POST'){
        const {from,to}=await body(req);await startFinanceSync({from,to,source:'manual'});
        return json(res,{ok:true},202);
      }
      if(path==='/api/orders/sync'&&req.method==='POST'){
        const {from,to}=await body(req);validateRange(from,to);
        const zone=orderZone(),today=new Date().toLocaleDateString('sv-SE',{timeZone:zone});
        if(to>today)throw failure('不能读取未来日期的订单。');
        const platformToday=new Date().toLocaleDateString('sv-SE',{timeZone:'Europe/Moscow'});
        await startOrderSync({from:firstSourceDay(from,zone),to:to>platformToday?platformToday:to,source:'manual'});
        return json(res,{ok:true},202);
      }
      if(path==='/api/wb/sales-reference'&&req.method==='POST'&&platform==='wb'){
        const {from,to}=await body(req);await startSalesReference({from,to});return json(res,{ok:true},202);
      }
      if(['/api/orders/wb-fbs','/api/orders/wb-feed'].includes(path)&&req.method==='POST'&&platform==='wb'){
        const {from,to}=await body(req);
        await wbOrderSources[path.endsWith('wb-feed')?'wbFeed':'wbFbs'].start({from,to});
        return json(res,{ok:true},202);
      }
      if(path==='/api/demo'&&req.method==='POST'){
        if(sync.running||orderSync.running||wbOrderJobs().length)throw failure('同步中，暂时不能切换数据。',409);
        const data=demoData();store.replaceRange('demo','2000-01-01','2100-01-01',data.entries);
        const demoOrders=new Map();for(const entry of data.entries)if(entry.postingNumber&&!demoOrders.has(entry.postingNumber)){const date=new Date(Date.parse(entry.date)-3*86400000).toISOString().slice(0,10);demoOrders.set(entry.postingNumber,{postingNumber:entry.postingNumber,orderAt:date+'T08:30:00Z',orderDate:date,orderDateSource:'demo.created_at',deliverySchema:'FBS',status:'delivered',products:[{sku:entry.sku,name:entry.name,offerId:entry.offerId,quantity:entry.quantity||1}]});}
        store.transaction(()=>{store.db.prepare('DELETE FROM order_meta WHERE mode=?').run('demo');store.saveOrders('demo',[...demoOrders.values()]);});
        // Seed once so testing/editing demo costs persists across visits.
        if(!store.get('demoSeeded')){store.transaction(()=>{for(const cost of data.costs)store.cost('demo',cost);store.set('demoSeeded',true);});}
        store.set('mode','demo');store.set('demoLastSync',{at:new Date().toISOString(),from:data.from,to:data.to,count:data.entries.length});
        return json(res,{ok:true,from:data.from,to:data.to});
      }
      if(path==='/api/mode'&&req.method==='POST'){
        if(sync.running||orderSync.running||wbOrderJobs().length)throw failure('同步中，暂时不能切换数据。',409);
        const input=await body(req);if(input.mode!=='live')throw failure('无效数据模式。');
        store.set('mode',store.entries('live').length||store.orders('live').length?'live':'empty');return json(res,{ok:true});
      }
      if(path==='/api/returns/restock'&&req.method==='POST'){
        if(!req.ledgerUser?.id||req.ledgerAccess?.readOnly)throw failure('请使用该店铺所属账本账号登记可售入库凭证。',403);
        const {postingNumber,sku,quantity,date,documentId}=await body(req);
        const mode=dataMode();
        const result=store.registerRestock(mode,{postingNumber,sku,quantity,date,documentId,actorId:req.ledgerUser.id,actorName:req.ledgerUser.displayName,platform});
        if(result.created)bumpRevision();
        return json(res,result,result.created?201:200);
      }
      if(path==='/api/costs/missing'&&req.method==='GET'){
        const dataset=dataMode();
        return json(res,findMissingCosts({entries:store.entries(dataset),orders:store.orders(dataset),costs:store.costs(dataset)}));
      }
      if(path==='/api/wb/finance-file/archive'&&req.method==='GET'){
        if(platform!=='wb')throw failure('请切换到 WB 店铺。',400);
        const id=url.searchParams.get('reportId');
        const pins=new Map(store.verifiedWbPortalReports().map(pin=>[pin.reportId,pin]));
        if(id===null)return json(res,{reports:store.wbFinanceReports().map(({actorId,fingerprint,...item})=>{
          const pin=pins.get(item.reportId);
          return pin?{...item,verifiedCurrency:pin.currency,verifiedPeriod:pin.period}:item;
        }),
          settlementDocuments:store.wbSettlementDocuments().map(({reportId,from,to,sales,deductions,payable,currency})=>({reportId,from,to,sales,deductions,payable,currency}))});
        const report=store.wbFinanceReport(id);
        if(!report)throw failure('本店未归档该报表。',404);
        return json(res,report);
      }
      if(path==='/api/wb/finance-file/document'&&req.method==='GET'){
        const id=url.searchParams.get('reportId')||'';
        if(platform!=='wb'||!/^\d{1,20}$/.test(id))throw failure('本店没有这份结算文件。',404);
        const record=store.wbSettlementDocuments().find(doc=>doc.reportId===id);
        if(!record)throw failure('本店没有这份结算文件。',404);
        const name='weekly-implementation-report-'+id+'.zip';
        const bytes=await readFile(join(dataDir,'wb-documents',name)).catch(()=>null);
        if(!bytes||createHash('sha256').update(bytes).digest('hex')!==record.sha256)throw failure('结算原件缺失或校验失败。',409);
        res.writeHead(200,{'Content-Type':'application/zip','Content-Disposition':'attachment; filename="'+name+'"','Cache-Control':'private, no-store','Content-Length':bytes.length});
        return res.end(bytes);
      }
      if(['/api/wb/finance-file/preview','/api/wb/finance-file/archive'].includes(path)&&req.method==='POST'){
        if(platform!=='wb')throw failure('请在 WB 店铺中核对财务明细表。',400);
        const upload=await body(req);
        const save=path.endsWith('/archive');
        if(save&&(mode()==='demo'||upload?.confirmedShopId!==shopId))throw failure('请在实际店铺中确认周报归属后存档。',400);
        if(typeof upload?.filename!=='string'||upload.filename.length>250||!/\.(xlsx|zip)$/i.test(upload.filename))throw failure('请选择 WB 财务明细 XLSX 文件或原始 ZIP 压缩包。',400);
        const encoded=upload.data;
        if(typeof encoded!=='string'||!encoded.length||encoded.length>4*1024*1024||encoded.length%4!==0||!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded))throw failure('文件内容无效或超过 3 MB，请按账期分别核对。',400);
        const {parseWbFinanceFile}=await import('./wb-finance-file.mjs');
        const report=parseWbFinanceFile(Buffer.from(encoded,'base64'),{filename:upload.filename});
        if(!save)return json(res,report);
        if(upload.previewSha256!==report.sha256)throw failure('文件与预览时不一致，请重新核对。',409);
        const {existing}=store.saveWbFinanceReport(report,req.ledgerUser?.id||null);
        return json(res,{reportId:report.reportId,existing},existing?200:201);
      }
      if(path==='/api/cost-template.xlsx'&&req.method==='GET'){
        const workbook=costTemplateWorkbook();res.writeHead(200,{'Content-Type':XLSX_MIME,'Content-Disposition':'attachment; filename="sku-cost-template.xlsx"','Content-Length':workbook.length});return res.end(workbook);
      }
      if(path==='/api/costs/import/preview'&&req.method==='POST'){
        const input=await body(req),dataset=dataMode(),existing=store.costs(dataset),preview=previewCostUpload(input,{existing,validateCost}),{costs,...display}=preview;
        const now=Date.now();for(const [token,value]of costImportPreviews)if(value.expires<=now)costImportPreviews.delete(token);
        while(costImportPreviews.size>=10)costImportPreviews.delete(costImportPreviews.keys().next().value);
        const token=preview.canImport?randomUUID():null,expires=now+15*60*1000;
        if(token)costImportPreviews.set(token,{costs,skipped:preview.existingCount,dataset,user:req.ledgerUser?.id||null,expires,fingerprint:createHash('sha256').update(JSON.stringify(existing)).digest('hex')});
        return json(res,{...display,token,expiresAt:token?new Date(expires).toISOString():null});
      }
      if(path==='/api/costs/import/confirm'&&req.method==='POST'){
        const input=await body(req),preview=costImportPreviews.get(input.token);
        if(!preview||preview.expires<=Date.now()||preview.user!==(req.ledgerUser?.id||null)||preview.dataset!==dataMode())throw failure('导入预览已失效或不属于当前账号、店铺和数据模式，请重新上传。',409);
        store.transaction(()=>{
          if(createHash('sha256').update(JSON.stringify(store.costs(preview.dataset))).digest('hex')!==preview.fingerprint)throw failure('预览后成本库已变化，请重新上传核对；本次没有保存。',409);
          for(const cost of preview.costs)store.cost(preview.dataset,cost);
          bumpRevision();
        });
        costImportPreviews.delete(input.token);return json(res,{ok:true,count:preview.costs.length,skipped:preview.skipped});
      }
      if(path==='/api/costs'&&req.method==='POST'){
        const cost=validateCost(await body(req));store.cost(mode()==='demo'?'demo':'live',cost);return json(res,{ok:true});
      }
      if(path==='/api/costs'&&req.method==='DELETE'){
        const {sku,effectiveFrom}=await body(req);store.deleteCost(mode()==='demo'?'demo':'live',String(sku),String(effectiveFrom));return json(res,{ok:true});
      }
      if(path==='/api/costs/import'&&req.method==='POST'){
        const input=await body(req),rows=parseCSV(input.csv);
        const aliases={sku:['sku','SKU','商品SKU'],unitCost:['unitCost','单位成本','采购单价'],currency:['currency','币种'],effectiveFrom:['effectiveFrom','生效日期']};
        if(rows.length<2)throw failure('CSV 至少需要表头和一行成本记录。');
        const header=rows[0].map(s=>s.trim()),indices=Object.fromEntries(Object.entries(aliases).map(([k,v])=>[k,header.findIndex(h=>v.includes(h))]));
        if(Object.values(indices).some(i=>i<0))throw failure('CSV 必须包含：sku,unitCost,currency,effectiveFrom。可先下载模板。');
        const costs=rows.slice(1).map((row,i)=>{try{return validateCost(Object.fromEntries(Object.entries(indices).map(([k,v])=>[k,row[v]?.trim()])));}catch(e){throw failure(`第 ${i+2} 行：${e.message}`);}});
        const keys=new Set();for(const cost of costs){const key=JSON.stringify([cost.sku,cost.effectiveFrom]);if(keys.has(key))throw failure(`CSV 中 SKU ${cost.sku} 的相同生效日期重复，请先核对。`);keys.add(key);}
        const existing=new Map(store.costs(dataMode()).map(cost=>[JSON.stringify([cost.sku,cost.effectiveFrom]),cost]));
        for(const cost of costs){const old=existing.get(JSON.stringify([cost.sku,cost.effectiveFrom]));if(old&&(old.currency!==cost.currency||Number(old.unitCost)!==cost.unitCost))throw failure(`SKU ${cost.sku} 的相同生效日期已有不同成本，请在成本库编辑或填写新的生效日期。`);}
        store.transaction(()=>{for(const cost of costs)store.cost(dataMode(),cost);bumpRevision();});return json(res,{ok:true,count:costs.length});
      }
      if(path==='/api/quantity'&&req.method==='POST'){
        throw failure('商品数量直接使用平台返回值，不支持手动修改。',405);
      }
      if(path==='/api/export.csv'&&req.method==='GET'){
        const data=report(url),zone=orderZone(mode()==='demo'),rows=[['数据模式','发货单号','入账日期','SKU','销售额RUB','退款RUB','佣金RUB','物流RUB','其他RUB','平台净入账RUB','进货成本RUB','期间利润RUB','待核对项','合同资金抵销RUB','经营净入账RUB',zone==='Asia/Shanghai'?'下单时间（北京）':'下单时间（莫斯科）','首次入账日期','末次入账日期','日期模式','利润备注','平台数量']];
        for(const order of data.orders)rows.push([mode()==='demo'?'演示':'真实',order.postingNumber,order.accrualLabel||order.accrualTo||'暂入账',order.items.map(i=>i.sku).join(';'),order.sales,order.refunds,order.commission,order.logistics,order.other,order.netAccrual,order.cost,order.profit,order.flags.join(';'),order.settlement,order.operatingAccrual,order.orderAt?new Date(order.orderAt).toLocaleString('sv-SE',{timeZone:zone}):'未取得',order.accrualFrom,order.accrualTo,data.dateBasis==='order'?'下单时间':'入账时间',order.profitEstimated?'没有SKU成本，当前利润未扣该项成本':'',order.items.map(i=>i.quantity??'').join(';')]);
        rows.push([mode()==='demo'?'演示':'真实','未分配店铺收支','','','','','','','',data.summary.unallocated,'','','不归属订单',data.summary.unallocated-data.summary.unallocatedOperating,data.summary.unallocatedOperating]);
        if(platform==='ozon'&&data.dateBasis==='order'){
          const head=rows[0];
          head[4]='已入账销售额RUB';head[11]='已入账利润RUB';
          for(const currency of data.displayCurrency==='CNY'?['CNY']:['RUB','CNY'])head.push(...ozonOperatingColumns.map(([,label])=>label+' '+currency));
          head.push('订单利润依据');
          for(const [i,order] of data.orders.entries()){
            const row=rows[i+1],products=order.platformProducts?.length?order.platformProducts:order.items;
            row[3]=products.map(p=>p.sku).join(';');row[20]=products.map(p=>p.quantity??'').join(';');
            for(const suffix of data.displayCurrency==='CNY'?['Cny']:['','Cny'])row.push(...ozonOperatingColumns.map(([key])=>order.operatingAmounts?.[key+suffix]));
            row.push(ozonOperatingNote(order));
          }
          // The shared row has no per-order price, income, or profit.
          rows.at(-1).length=head.length;
        }
        if(platform==='yandex'){
          rows[0][4]='已登记买家付款RUB';rows[0][11]='现金差额RUB（非完整利润）';rows[0][19]='现金差额说明';rows[0].push('核对状态');
          for(let index=0;index<data.orders.length;index++){
            const order=data.orders[index],row=rows[index+1];
            row[19]=['仅已登记现金付款、退款、净服务费用及已知成本的差额，不代表完整利润或银行结算。',order.profitEstimated?'没有SKU成本，当前现金差额未扣该项成本。':'',data.financeComplete===false?'平台财务来源不完整；积分与缺日期交易另列订单快照。':''].filter(Boolean).join(' ');
            row.push(order.status==='ready'?'已登记待核':order.status==='pending'?'待核算':order.status==='refund_review'?'退款待核对':order.status);
          }
          rows.at(-1).push('');
        }
        if(data.dateBasis==='order' && ['wb','yandex'].includes(platform)){
          const unit=data.displayCurrency||'RUB';
          const matched=new Map(buildOrderReconciliation(data).rows.map(row=>[row.postingNumber,row]));
          rows[0].push('利润归属月（下单月）','订单收入（含预估） '+unit,'订单支出（不含产品成本） '+unit,'产品成本 '+unit,'订单利润（含预估） '+unit,'经营利润依据');
          for(const [i,order] of data.orders.entries()){
            const item=matched.get(order.postingNumber);
            const reference=item?.knownExpenseReference;
            const expenses=item?.available?Number((item.totalExpense-item.goodsCost).toFixed(2)):reference?.nonProductExpenses;
            rows[i+1].push(order.orderDate?.slice(0,7),item?.operatingAmounts?.income,expenses,item?.goodsCost??reference?.knownCost,item?.operatingAmounts?.profit,
              order.cancelledOrder?'已取消，排除':reference?'已计已知收支，平台费用待补':item?.available?item.notes.join(' '):'未取消，金额待核');
          }
          rows.at(-1).length=rows[0].length;
        }
        if(data.displayCurrency==='CNY')rows[0]=rows[0].map(label=>label.replace(/RUB/g,'CNY'));
        res.writeHead(200,{'Content-Type':'text/csv; charset=utf-8','Content-Disposition':`attachment; filename="ozon-${mode()}-${new Date().toISOString().slice(0,10)}.csv"`});return res.end(toCSV(rows));
      }
      if(path==='/api/backup'&&req.method==='GET'){
        const format=url.searchParams.get('format')||'xlsx';
        if(!['xlsx','json'].includes(format))throw failure('备份格式只支持 xlsx 或 json。');
        if(format==='xlsx'){
          const {workbook,exportedAt}=await withBackupExport(async()=>{
            const snapshot=store.businessBackup();
            if(req.accountPricingPlans)snapshot.pricingPlans=req.accountPricingPlans;
            return {workbook:await createBackupWorkbook({snapshot,platform,shopId,currentMode:mode(),readOnly:Boolean(req.ledgerAccess?.readOnly)}),exportedAt:snapshot.exportedAt};
          });
          const filename='ledger-'+platform+'-live-backup-'+exportedAt.slice(0,10)+'.xlsx';
          res.writeHead(200,{'Content-Type':XLSX_MIME,'Content-Disposition':'attachment; filename="'+filename+'"','Content-Length':workbook.length});return res.end(workbook);
        }
        const backup=store.backup();
        if(req.accountPricingPlans)backup.pricingPlans=req.accountPricingPlans;
        backup.automaticOrderCoverage=store.get('automaticOrderCoverage',[]);
        backup.automaticFinanceCoverage=store.get('automaticFinanceCoverage',[]);
        if(req.ledgerAccess?.readOnly&&backup.settings)for(const key of ['clientId','businessId','campaignId','accountId'])delete backup.settings[key];
        res.writeHead(200,{'Content-Type':'application/json; charset=utf-8','Content-Disposition':'attachment; filename="ozon-ledger-backup.json"'});return res.end(JSON.stringify(backup,null,2));
      }
      if(path==='/api/cost-template.csv'&&req.method==='GET'){
        res.writeHead(200,{'Content-Type':'text/csv; charset=utf-8','Content-Disposition':'attachment; filename="ozon-cost-template.csv"'});return res.end(toCSV([['sku','unitCost','currency','effectiveFrom'],['YOUR_SKU','','CNY','2026-01-01']]));
      }
      if(path==='/api/missing-costs.csv'&&req.method==='GET'){
        const costs=store.costs(dataMode()),missing=new Map(),orderDates=new Map(store.orders(dataMode()).map(o=>[o.postingNumber,o.orderDate]));
        for(const entry of store.entries(dataMode())){
          const costDate=orderDates.get(entry.postingNumber)||entry.date;
          if(entry.category!=='sale'||!entry.sku||costs.some(c=>c.sku===entry.sku&&c.effectiveFrom<=costDate))continue;
          const existing=missing.get(entry.sku);
          if(!existing||costDate<existing.date)missing.set(entry.sku,{...entry,date:costDate});
        }
        const rows=[['sku','unitCost','currency','effectiveFrom','商品名称','商家货号']];
        for(const entry of [...missing.values()].sort((a,b)=>a.sku.localeCompare(b.sku)))rows.push([entry.sku,'','CNY',entry.date,entry.name,entry.offerId]);
        res.writeHead(200,{'Content-Type':'text/csv; charset=utf-8','Content-Disposition':'attachment; filename="ozon-missing-costs.csv"'});return res.end(toCSV(rows));
      }
      if(path.startsWith('/api/'))throw failure('未找到该接口。',404);
      if(req.method!=='GET'&&req.method!=='HEAD')throw failure('不支持的请求方法。',405);
      const files={'/':'index.html','/index.html':'index.html','/app.js':'app.js','/styles.css':'styles.css','/workspace.css':'workspace.css','/overview.css':'overview.css','/orders-ui.css':'orders-ui.css','/pricing-engine.js':'pricing-engine.js','/shipping-calculation.js':'shipping-calculation.js','/pricing-comparison.js':'pricing-comparison.js','/pricing-comparison-ui.js':'pricing-comparison-ui.js','/platform-expenses.js':'platform-expenses.js'};
      if(!files[path])throw failure('文件不存在。',404);
      const content=await readFile(join(root,'public',files[path]));
      const mime={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8'};
      res.writeHead(200,{'Content-Type':mime[extname(files[path])]});res.end(req.method==='HEAD'?undefined:content);
    }catch(error){const retry=retryMetadata(error);if(retry.retryAfterSeconds)res.setHeader('Retry-After',String(retry.retryAfterSeconds));json(res,{error:safeError(error),...(retry.retryAt?{code:error.code||'RATE_LIMIT',...retry}:{})},error.status||(error.code==='RATE_LIMIT'?429:400));}
  };
  const server=http.createServer(handle);
  function safeError(error) { let message=String(error.message||'操作失败，请重试。');if(apiKey)message=message.replaceAll(apiKey,'[已隐藏密钥]');const retry=retryMetadata(error);if(retry.retryAt)message+=` 最早重试时间：${new Date(retry.retryAt).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false})}（北京时间）。`;return message.slice(0,1500); }
  function wbChinaTariffToken(){return platform==='wb' && baseSettings().wbSellerMarket==='cn'?apiKey:'';}
  const historySchedule = platform==='ozon' ? {ozonHistoryRange:time=>ozonHistoryRange(store,time)} : {};
return {...historySchedule,server,store,handle,wbChinaTariffToken,wbOrderSources,pendingWbStatisticsRange,startOrderSync,realtimeSettings,setRealtimeState,startFinanceSync,refreshFunds,financeRealtimeSettings,setFinanceRealtimeState,startOfficialRankingSync,reportLive:url=>report(url,true),runtime:()=>({connected:connected(),sync,orderSync,realtime:realtimeSettings(),financeRealtime:financeRealtimeSettings(),revision:revision(),mode:mode(),credentialError,connection}),close:()=>{
    if(closePromise)return closePromise;closing=true;
    closePromise=(async()=>{if(server.listening)await new Promise(done=>server.close(done));await Promise.allSettled([activeOrderJob,activeFinanceJob,activeRankingJob,activeFundJob,...wbOrderJobs()].filter(Boolean));store.close();})();return closePromise;
  }};
}

async function start(){
  const port=Number(process.env.OZON_PORT||47831);
  if(!Number.isInteger(port)||port<1||port>65535)throw new Error('服务端口无效。');
  const host=process.env.OZON_HOST||'127.0.0.1';
  if(!['127.0.0.1','0.0.0.0','::1'].includes(host))throw new Error('OZON_HOST 只能为 127.0.0.1、0.0.0.0 或 ::1。');
  const allowLan=host==='0.0.0.0',addresses=allowLan?lanAddresses():[];
  const allowPublicHttp=process.env.OZON_ACCESS_MODE==='direct';
  if(allowPublicHttp&&!process.env.OZON_PUBLIC_URL)throw new Error('直连模式必须设置 OZON_PUBLIC_URL。');
  const publicUrl=validatePublicUrl(process.env.OZON_PUBLIC_URL||(addresses[0]?`http://${addresses[0]}:${port}`:''),{allowPublicHttp});
  const {createHub}=await import('./hub.mjs');
  const systemMail={mailbox:process.env.OZON_DAILY_SMTP_MAILBOX,secret:process.env.OZON_DAILY_SMTP_SECRET};
  const app=await createHub({dataDir:process.env.OZON_DATA_DIR||join(root,'data'),publicUrl,allowPublicHttp,allowLan,systemMail,allowRegistration:process.env.OZON_ALLOW_REGISTRATION!=='false',autoSync:process.env.OZON_AUTO_SYNC!=='false'});
  app.server.on('error',async error=>{console.error(error.code==='EADDRINUSE'?`端口 ${port} 已占用。软件可能已启动，请打开 http://127.0.0.1:${port}`:'无法启动本地服务。');await app.close();process.exitCode=1;});
  app.server.listen(port,host,()=>{console.log(`电商账本已启动：http://127.0.0.1:${port}（需要登录）`);for(const address of addresses)console.log(`同一网络访问：http://${address}:${port}`);});
  for(const signal of ['SIGINT','SIGTERM'])process.on(signal,async()=>{await app.close();process.exit(0);});
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  void start().catch(error=>{console.error('无法启动本地服务：'+error.message);process.exitCode=1;});
}
