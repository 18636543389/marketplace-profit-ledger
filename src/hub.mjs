import http from 'node:http';
import {DatabaseSync} from 'node:sqlite';
import {mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {createApp,validateRange} from './server.mjs';
import {createAuth} from './auth.mjs';
import {createAccountPricing} from './account-pricing.mjs';
import {createRequestGuard,validatePublicUrl} from './network.mjs';
import {createOrderScheduler} from './order-scheduler.mjs';
import {createRankingScheduler} from './ranking-scheduler.mjs';
import {createWecomDaily,previousBusinessDate} from './wecom-daily.mjs';
import {createMailSecretBoxes} from './mail-secret-box.mjs';
import {buildOwnerDailyReport} from './owner-daily-report.mjs';
import {createAdmin} from './admin.mjs';
import {createPolicyService} from './policy-service.mjs';
import {mergeOperatingTrends} from './operating-trend.mjs';
import {decimal, rounded, money, cents} from './accounting.mjs';
import {aggregateShopFunds} from './funds-summary.mjs';
import {rankingOptions,buildInternalRankings,readOfficialRankings,loadRankingDataset} from './rankings.mjs';

import {sellerMarket,shopPresentation} from './shop-market.mjs';
const PLATFORMS={ozon:'Ozon',wb:'Wildberries',yandex:'Yandex Market'};
const fail=(message,status=400)=>Object.assign(new Error(message),{status});
async function input(req){let text='';for await(const c of req){text+=c;if(Buffer.byteLength(text)>16384)throw fail('请求过大。',413);}try{return JSON.parse(text||'{}');}catch{throw fail('请求不是有效 JSON。');}}
const send=(res,data,status=200)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(JSON.stringify(data));};
const moneyFields=fields=>Object.fromEntries(fields.map(field=>[field,null]));
function sumMoney(target,source){for(const key of Object.keys(target))if(Number.isFinite(source?.[key]))target[key]=(target[key]??0n)+BigInt(Math.round(source[key]*100));}
const publicMoney=fields=>Object.fromEntries(Object.entries(fields).map(([key,value])=>[key,value===null?null:Number(value)/100]));
const refundAmounts=['refunds','refundAmount','refundReversal','refundNet'];
const trendRefundAmounts=[...refundAmounts,...refundAmounts.map(key=>key+'Cny')];
const estimateMoney=['sales','netExpenses','advertising','profit','knownCost','profitCny','advertisingCny','netExpensesCny','salesCny','knownCostCny'];
const trendAmounts=[...estimateMoney,...trendRefundAmounts];
const forecastCounts=['estimatedOrderCount','missingOrderCount','missingCostSkuCount','fallbackOrderCount'];
const emptyForecastCounts=()=>Object.fromEntries(forecastCounts.map(key=>[key,0]));
function addForecastCounts(target,source){for(const key of forecastCounts)target[key]+=source?.[key]??0;}

const orderAmountKeys=['sales','nonProductExpenses','netExpenses','profit','refundNet','commission','logistics','advertising','other','knownCost'].flatMap(key=>[key,key+'Cny']);
const publicExpenseKeys=['storeNetExpense','storeNetExpenseCny','afterStoreProfit','afterStoreProfitCny','cancelledOrderNet','cancelledOrderNetCny'];
const salesCoverageMoney=['unmodeledSales','partialFeeSales','partialFeeKnownCost'].flatMap(key=>[key,key+'Cny']);
const salesCoverageCounts=['pricedUnmodeledOrderCount','unpricedUnmodeledOrderCount','partialFeeOrderCount'];
const saleStateCounts=['noEntryOrderCount','feeOnlyPendingCount','partialSalePendingCount'];
const daySplitSales=['bookedSales','bookedSalesCny','estimatedAdditionalSales','estimatedAdditionalSalesCny'];
function bookedOrderRefunds(report) {
  const orders=report.orders??[];
  const fields=moneyFields(['refundAmount','refundReversal','refundNet']);
  let refundOrderCount=0,missingEvidenceOrderCount=0;
  for(const order of orders){
    sumMoney(fields,order);
    if(order.refundAmount>0)refundOrderCount++;
    if(!Number.isFinite(order.refundAmount))missingEvidenceOrderCount++;
  }
  const rate=report.cnySummary?.rate==null?null:decimal(report.cnySummary.rate,'店铺汇率');
  const result={refundOrderCount,missingEvidenceOrderCount};
  for(const [key,value] of Object.entries(fields)){
    result[key]=value===null?null:money(value);
    const native=orders.filter(row=>Number.isFinite(row[key+'Cny']));
    result[key+'Cny']=native.length?money(native.reduce((sum,row)=>sum+cents(row[key+'Cny'],key),0n)):
      value===null||!rate||rate.n<=0n?null:money(rounded(value*rate.d,rate.n));
  }
  return {...result,bookedRefundAmount:result.refundAmount,bookedRefundAmountCny:result.refundAmountCny,
    snapshotAdditionalRefundAmount:0,snapshotAdditionalRefundAmountCny:0};
}

function portfolioOrderRefunds(shops) {
  if(!shops.some(({report})=>report.orderRefunds))return null;
  const amounts=moneyFields(['refundAmount','refundReversal','refundNet','bookedRefundAmount','snapshotAdditionalRefundAmount'].flatMap(key=>[key,key+'Cny']));
  let refundOrderCount=0,missingEvidenceOrderCount=0,overlapReviewOrderCount=0,yandexShopCount=0;
  for(const {shop,report} of shops){
    const refunds=shop.platform==='yandex'?report.orderRefunds:bookedOrderRefunds(report);
    if(!refunds)continue;
    if(shop.platform==='yandex')yandexShopCount++;
    sumMoney(amounts,refunds);
    refundOrderCount+=refunds.refundOrderCount;
    missingEvidenceOrderCount+=refunds.missingEvidenceOrderCount;
    overlapReviewOrderCount+=refunds.overlapReviewOrderCount??0;
  }
  return {yandexShopCount,refundOrderCount,missingEvidenceOrderCount,overlapReviewOrderCount,...publicMoney(amounts)};
}

function portfolioProfitBridge(bridges) {
  if (!bridges.length || bridges.some(bridge=>!bridge)) return null;
  const result = {};
  for (const group of ['booked','pending','total']) {
    const values = moneyFields(orderAmountKeys);
    for (const bridge of bridges) sumMoney(values,bridge[group]);
    result[group] = publicMoney(values);
  }
  for (const key of ['estimatedOrderCount','missingOrderCount','excludedOrderCount','excludedCancelledCount','orderCount','bookedOrderCount','missingCostSkuCount',...salesCoverageCounts]) {
    result[key] = bridges.reduce((sum,bridge)=>sum+(bridge[key]??0),0);
  }
  const storeAmounts=moneyFields([...publicExpenseKeys,...salesCoverageMoney]);
  for(const bridge of bridges) sumMoney(storeAmounts,bridge);
  return {...result,...publicMoney(storeAmounts)};
}

// Each shop owns a separate Store and credential scope. The legacy Ozon file
// remains in place; additional shops live in paths derived only from UUIDs.
export async function createHub({dataDir,clientFactory,protect,unprotect,initialKey='',publicUrl='',allowPublicHttp=false,allowLan=false,allowRegistration=true,autoSync=false,schedulerFactory=createOrderScheduler,wecomFetch,sendMail,systemMail,policyServiceFactory=createPolicyService}={}){
  publicUrl=validatePublicUrl(publicUrl,{allowPublicHttp});
  mkdirSync(dataDir,{recursive:true});
  const registry=new DatabaseSync(join(dataDir,'shops.sqlite'));
  registry.exec('PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS shops(id TEXT PRIMARY KEY,name TEXT NOT NULL,platform TEXT NOT NULL,created_at TEXT NOT NULL); CREATE TABLE IF NOT EXISTS preferences(key TEXT PRIMARY KEY,value TEXT NOT NULL)');
  if(!registry.prepare('PRAGMA table_info(shops)').all().some(column=>column.name==='owner_id'))registry.exec('ALTER TABLE shops ADD COLUMN owner_id TEXT');
  registry.exec('CREATE INDEX IF NOT EXISTS shops_owner ON shops(owner_id)');
  const existing=registry.prepare('SELECT * FROM shops ORDER BY created_at,id').all();
  if(!existing.length){registry.prepare('INSERT INTO shops(id,name,platform,created_at) VALUES (?,?,?,?)').run('default','我的 Ozon 店铺','ozon',new Date().toISOString());registry.prepare('INSERT OR REPLACE INTO preferences VALUES (?,?)').run('activeShopId','default');}
  const auth=createAuth({dataDir,publicUrl,allowRegistration,protect,unprotect,onFirstUser:user=>{
    registry.exec('BEGIN IMMEDIATE');
    try{
      registry.prepare('UPDATE shops SET owner_id=? WHERE owner_id IS NULL').run(user.id);
      const legacy=registry.prepare('SELECT value FROM preferences WHERE key=?').get('activeShopId')?.value||'default';
      registry.prepare('INSERT OR REPLACE INTO preferences VALUES (?,?)').run('activeShopId:'+user.id,legacy);
      registry.exec('COMMIT');
    }catch(error){registry.exec('ROLLBACK');throw error;}
  }});
  const apps=new Map(),opening=new Map(),rankingCache=new Map();
  let server,scheduler,rankingScheduler;
  async function getApp(shop){
    if(apps.has(shop.id))return apps.get(shop.id);
    if(opening.has(shop.id))return opening.get(shop.id);
    const promise=createApp({dataDir:shop.id==='default'?dataDir:join(dataDir,'shops',shop.id),platform:shop.platform,shopId:shop.id,getPort:()=>server?.address()?.port,requestGuard:guard,shopContext:async(id,req)=>({shops:await list(req.ledgerUser),activeShopId:id,access:req.ledgerAccess}),validateShopIdentity,initialKey:shop.id==='default'?initialKey:'',...(clientFactory?{clientFactory}:{}),...(protect?{protect}:{}),...(unprotect?{unprotect}:{})}).then(app=>{
      const settings=app.store.get('settings');
      if(!settings)app.store.set('settings',{shopName:shop.name,platform:shop.platform,clientId:'',rubPerCny:null});
      else if(shop.id==='default'&&settings.shopName&&settings.shopName!==shop.name)registry.prepare('UPDATE shops SET name=? WHERE id=?').run(settings.shopName,shop.id);
      apps.set(shop.id,app);opening.delete(shop.id);return app;
    }).catch(error=>{opening.delete(shop.id);throw error;});
    opening.set(shop.id,promise);return promise;
  }
  const rows=()=>registry.prepare('SELECT * FROM shops ORDER BY created_at,id').all();
  function validateShopIdentity(id,platform,account){
    const field={ozon:'clientId',wb:'accountId',yandex:'campaignId'}[platform];
    const owner=registry.prepare('SELECT owner_id FROM shops WHERE id=?').get(id)?.owner_id;
    if(account&&rows().some(shop=>shop.id!==id&&shop.owner_id===owner&&shop.platform===platform&&apps.get(shop.id)?.store.get('settings',{})[field]===account))throw fail('此平台账号已经绑定你的另一家店铺，请切换到已绑定的店铺。');
  }
  const people=user=>new Map([user,...auth.listChildren(user)].filter(Boolean).map(person=>[person.id,person]));
  const visibleRows=user=>{const allowed=people(user);return rows().filter(shop=>allowed.has(shop.owner_id));};
  const selected=(id,user)=>{const shop=registry.prepare('SELECT * FROM shops WHERE id=?').get(id);if(!shop||!people(user).has(shop.owner_id))throw fail('店铺不存在或无权访问。',404);return shop;};
  const activeKey=user=>'activeShopId:'+user.id;
  const saveActive=(user,id)=>registry.prepare('INSERT OR REPLACE INTO preferences VALUES (?,?)').run(activeKey(user),id);
  function ensureOwnShop(user){
    if(registry.prepare('SELECT id FROM shops WHERE owner_id=? LIMIT 1').get(user.id))return;
    const id=randomUUID();registry.prepare('INSERT INTO shops(id,name,platform,created_at,owner_id) VALUES (?,?,?,?,?)').run(id,user.displayName+' 的店铺','ozon',new Date().toISOString(),user.id);saveActive(user,id);
  }
  function activeFor(user){
    const all=visibleRows(user),saved=registry.prepare('SELECT value FROM preferences WHERE key=?').get(activeKey(user))?.value;
    return all.find(shop=>shop.id===saved)?.id||all.find(shop=>shop.owner_id===user.id)?.id;
  }
  function portfolioRows(user,url){
    const visible=visibleRows(user),requested=url.searchParams.getAll('shopId');
    if(!requested.length)return visible;
    if(requested.length>500||requested.some(id=>!id||id.length>200||/[\x00-\x1f]/.test(id)))throw fail('请选择有效的汇总店铺。');
    const ids=new Set(requested),allowed=new Set(visible.map(shop=>shop.id));
    if([...ids].some(id=>!allowed.has(id)))throw fail('所选店铺不存在或无权查看。',404);
    return visible.filter(shop=>ids.has(shop.id));
  }
  const portfolioRevision=shops=>shops.map(shop=>{const runtime=apps.get(shop.id)?.runtime();return `${shop.id}:${runtime?.revision||0}:${runtime?.mode||'empty'}`;}).sort().join('|');
  async function list(user){const owners=people(user),result=[];for(const shop of visibleRows(user)){const app=await getApp(shop),runtime=app.runtime();result.push({id:shop.id,...shopPresentation(shop.platform,app.store.get('settings',{}),shop.name),platform:shop.platform,ownerId:shop.owner_id,ownerName:owners.get(shop.owner_id)?.displayName||'',readOnly:shop.owner_id!==user.id,connected:runtime.connected,...app.store.ledgerCounts('live'),sync:runtime.sync,orderSync:runtime.orderSync,realtime:runtime.realtime,financeRealtime:runtime.financeRealtime,lastSync:app.store.get('lastSync'),lastOrderSync:app.store.get('lastOrderSync'),requiresConfiguration:!runtime.connected});}return result;}
  const guard=createRequestGuard({getPort:()=>server?.address()?.port,allowLan,publicUrl,allowPublicHttp});
  async function* getWbTariffTokens(){
    const shops=registry.prepare("SELECT * FROM shops WHERE platform='wb' AND owner_id IS NOT NULL ORDER BY created_at,id").all();
    const seen=new Set();
    for(const shop of shops){
      if(!auth.accountEnabled(shop.owner_id))continue;
      const candidate=(await getApp(shop)).wbChinaTariffToken();
      if(candidate&&!seen.has(candidate)){seen.add(candidate);yield candidate;}
    }
    const fallback=await auth.getWbTariffToken();
    if(fallback&&!seen.has(fallback))yield fallback;
  }
  const accountPricing=createAccountPricing({dataDir,readBody:input,send,getWbTariffTokens,ownedStores:userId=>
    rows().filter(shop=>shop.owner_id===userId&&apps.has(shop.id)).map(shop=>apps.get(shop.id).store)});
  const reportsInProgress=new Map();
  async function dailyReport(ownerId,date){
    const owner=auth.activeParent(ownerId);
    if(!owner)throw fail('此日报仅供有效的父账号使用。',403);
    const shops=visibleRows(owner).map(({id,name,platform})=>({id,platform,...shopPresentation(platform,apps.get(id)?.store.get('settings',{}),name)}));
    const key=JSON.stringify([owner.id,date,shops.map(shop=>shop.id)]);
    if(!reportsInProgress.has(key)){
      if(reportsInProgress.size>=3)throw fail('营业日报正在生成，请稍后再试。',503);
      const work=buildOwnerDailyReport({date,shops,dataDir}).finally(()=>reportsInProgress.delete(key));
      reportsInProgress.set(key,work);
    }
    return reportsInProgress.get(key);
  }
  const wecom=createWecomDaily({db:registry,isOwnerActive:id=>Boolean(auth.activeParent(id)),buildMessage:async(id,date)=>(await dailyReport(id,date)).text,protect,unprotect,fetchImpl:wecomFetch,sendMail,systemMail});
  async function hasPolicyShop(ownerId,platform,market){
    const owner=auth.activeParent(ownerId);
    if(!owner||market==='review')return false;
    for(const shop of visibleRows(owner)){
      if(shop.platform!==platform)continue;
      const app=await getApp(shop);
      const settings=app.store.get('settings',{});
      // 旧 WB 店铺仅凭账号编号会默认展示俄区，邮件需要已确认的合同市场。
      const confirmed=platform==='wb'?settings.wbSellerMarket:sellerMarket(platform,settings);
      if(['ru','cn'].includes(confirmed)&&(market==='all'||market===confirmed))return true;
    }
    return false;
  }
  const policy=policyServiceFactory({db:registry,isOwnerActive:id=>Boolean(auth.activeParent(id)),hasPolicyShop,mail:wecom,pricing:accountPricing});
  const dailySettings=settings=>({...settings,time:settings.sendTime,lastDelivery:settings.history?.[0]??null});
  const mailSecretBoxes=createMailSecretBoxes();
  function permitsPlainMailSecret(req){
    if(req.socket.encrypted||publicUrl==='https://'+req.headers.host.toLowerCase())return true;
    const hostname=new URL('http://'+req.headers.host).hostname;
    return ['127.0.0.1','localhost','[::1]'].includes(hostname)&&['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
  }
  const admin=createAdmin({auth,rows,getApp,dataDir,automaticSync:autoSync,version:'3.5.15'});
  server=http.createServer(async(req,res)=>{try{
    res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    guard(req);const url=new URL(req.url,'http://127.0.0.1'),path=url.pathname;
    if(path==='/api/health'&&req.method==='GET')return send(res,{app:'ozon-local-ledger',version:'3.5.15',authentication:true,lanEnabled:allowLan,automaticSync:autoSync});
    if(!path.startsWith('/api/')){
      const files={'/':'index.html','/index.html':'index.html','/platform-expenses.js':'platform-expenses.js','/admin':'admin.html','/admin/':'admin.html','/admin/index.html':'admin.html','/admin/app.js':'admin.js','/admin/database.js':'admin-database.js','/admin/styles.css':'admin.css','/app.js':'app.js','/styles.css':'styles.css','/workspace.css':'workspace.css','/overview.css':'overview.css','/orders-ui.css':'orders-ui.css','/rankings.js':'rankings.js','/rankings.css':'rankings.css','/reconciliation.js':'reconciliation.js','/reconciliation.css':'reconciliation.css','/pricing-engine.js':'pricing-engine.js','/shipping-calculation.js':'shipping-calculation.js','/pricing-comparison.js':'pricing-comparison.js','/pricing-comparison-ui.js':'pricing-comparison-ui.js'};
      files['/wecom-daily.js']='wecom-daily.js';
      files['/policy-inbox.js']='policy-inbox.js';
      files['/mail-secret-client.js']='mail-secret-client.js';
      files['/vendor/tweetnacl.js']='vendor/tweetnacl.js';
      if(!Object.hasOwn(files,path)||!['GET','HEAD'].includes(req.method))throw fail('页面不存在。',404);
      const content=await readFile(fileURLToPath(new URL('../public/'+files[path],import.meta.url)));
      res.writeHead(200,{'Content-Type':path.endsWith('.js')?'text/javascript; charset=utf-8':path.endsWith('.css')?'text/css; charset=utf-8':'text/html; charset=utf-8'});return res.end(req.method==='HEAD'?undefined:content);
    }
    const dailyPath='/api/account/wecom-daily';
    const policyPath='/api/account/policy-updates';
    if(path===policyPath||path.startsWith(policyPath+'/')){
      const owner=auth.user(req);
      if(!owner)throw fail('请先登录。',401);
      if(owner.role!=='parent')throw fail('政策与系统更新仅供父账号查看。',403);
      if(path===policyPath&&req.method==='GET')return send(res,policy.inbox(owner.id,{
        offset:Number(url.searchParams.get('offset')??0),limit:Number(url.searchParams.get('limit')??20)
      }));
      if(path===policyPath+'/read'&&req.method==='POST')return send(res,policy.markRead(owner.id,(await input(req))?.id));
      throw fail('通知接口不存在。',404);
    }
    if(path===dailyPath||path.startsWith(dailyPath+'/')){
      const owner=auth.user(req);
      if(!owner)throw fail('请先登录。',401);
      if(owner.role!=='parent')throw fail('只有父账号可以管理营业日报。',403);
      if(path===dailyPath&&req.method==='GET')return send(res,dailySettings(wecom.get(owner.id)));
      if(path===dailyPath+'/mail-key'&&req.method==='GET')return send(res,await mailSecretBoxes.issue(owner.id));
      if(path===dailyPath&&req.method==='POST'){
        const body=await input(req);
        if(!body||typeof body!=='object'||Array.isArray(body))throw fail('日报设置必须是 JSON 对象。');
        if(Object.hasOwn(body,'mailSecretBox')){
          if(Object.hasOwn(body,'mailSecret')||body.channel!=='email')throw fail('加密授权码只能单独用于邮箱设置。');
          body.mailSecret=await mailSecretBoxes.open(owner.id,body.mailSecretBox);
          delete body.mailSecretBox;
        }else if(body.mailSecret&&!permitsPlainMailSecret(req)){
          throw fail('公网 HTTP 不能直接提交明文 SMTP 授权码，请刷新账本后重新保存。',403);
        }
        return send(res,dailySettings(await wecom.save(owner.id,{...body,sendTime:body.time??body.sendTime})));
      }
      if(path===dailyPath+'/preview'&&req.method==='GET'){
        const date=previousBusinessDate();
        const {text}=await dailyReport(owner.id,date);
        if(auth.user(req)?.id!==owner.id)throw fail('账号状态已变化，请重新登录。',401);
        return send(res,{date,text});
      }
      if(path===dailyPath+'/test'&&req.method==='POST'){
        const result=await wecom.test(owner.id);
        return send(res,{message:result.lastDelivery?.channel==='email'?'邮箱服务器已接受测试日报，请查看收件箱。':'企业微信已接受测试日报，请在自建应用会话中查看。'});
      }
      throw fail('未找到该日报接口。',404);
    }
    if(await auth.handle(req,res,url))return;
    if(await admin.handle(req,res,url))return;
    const user=auth.user(req);if(!user)throw fail('请先登录。',401);
    req.ledgerUser=user;
    if(path.startsWith('/api/pricing/'))return await accountPricing.handle(req,res,url,user.id);
    ensureOwnShop(user);const activeShopId=activeFor(user);
    if(path==='/api/orders/live'&&req.method==='GET'&&url.searchParams.get('scope')==='portfolio'){
      const shops=[],selectedShops=portfolioRows(user,url);
      for(const shop of selectedShops){const app=await getApp(shop),runtime=app.runtime();shops.push({id:shop.id,revision:runtime.revision||0,mode:runtime.mode,realtime:runtime.realtime,financeRealtime:runtime.financeRealtime,orderSync:runtime.orderSync,financeSync:runtime.sync,connected:runtime.connected});}
      return send(res,{shops,selectedShopIds:selectedShops.map(shop=>shop.id),revision:portfolioRevision(selectedShops)});
    }
    if(path==='/api/shops'&&req.method==='GET')return send(res,{shops:await list(user),activeShopId});
    if(path==='/api/rankings/official'&&req.method==='GET'){
      const shop=selected(url.searchParams.get('shopId')||activeShopId,user),options=rankingOptions(url),app=await getApp(shop);
      return send(res,{shop:{...readOfficialRankings(app.store,shop,options),connected:app.runtime().connected,canSync:shop.owner_id===user.id}});
    }
    if(path==='/api/rankings'&&req.method==='GET'){
      const options=rankingOptions(url),selectedShops=portfolioRows(user,url);
      if(selectedShops.length>50)throw fail('排名一次最多查看 50 家店铺，请缩小所选店铺范围。');
      const datasets=[],official=[];
      for(const shop of selectedShops){const app=await getApp(shop),namedShop={...shop,...shopPresentation(shop.platform,app.store.get('settings',{}),shop.name)};datasets.push({shop:namedShop,app});official.push({...readOfficialRankings(app.store,namedShop,options),canSync:shop.owner_id===user.id});}
      const key=JSON.stringify([user.id,options,datasets.map(({shop,app})=>[shop.id,shop.name,app.runtime().revision])]);
      let internal=rankingCache.get(key);
      if(!internal){internal=buildInternalRankings(datasets.map(({shop,app})=>loadRankingDataset(app.store,shop,options)),options);rankingCache.set(key,internal);while(rankingCache.size>8)rankingCache.delete(rankingCache.keys().next().value);}
      if(auth.user(req)?.id!==user.id)throw fail('账号状态已变化，请重新登录。',401);
      return send(res,{...options,currency:'RUB',selectedShopIds:selectedShops.map(shop=>shop.id),internal,official:{shops:official}});
    }
    if(path==='/api/rankings/official/sync'&&['GET','POST'].includes(req.method)){
      const body=req.method==='POST'?await input(req):{},id=String(body.shopId||url.searchParams.get('shopId')||activeShopId),shop=selected(id,user),app=await getApp(shop);
      if(req.method==='GET')return send(res,{shopId:id,job:app.store.get('officialRankingState',null)});
      if(shop.owner_id!==user.id)throw fail('父账号可查看子账号数据；同步请由店铺所属子账号操作。',403);
      const result=await app.startOfficialRankingSync(body);return send(res,result,202);
    }
    if(path==='/api/shops'&&req.method==='POST'){
      const body=await input(req),name=String(body.name??'').trim(),platform=body.platform;
      if(!name||name.length>80)throw fail('请填写店铺名称（1–80 字）。');
      if(!Object.hasOwn(PLATFORMS,platform))throw fail('请选择 Ozon、Wildberries 或 Yandex Market。');
      if(body.sellerMarket!==undefined&&!['','ru','cn'].includes(body.sellerMarket))throw fail('请选择店铺所属市场。');
      const id=randomUUID(),record={id,name,platform,created_at:new Date().toISOString(),owner_id:user.id};
      registry.prepare('INSERT INTO shops(id,name,platform,created_at,owner_id) VALUES (?,?,?,?,?)').run(id,name,platform,record.created_at,user.id);
      const app=await getApp(record),cfg=app.store.get('settings',{});
      if(body.sellerMarket)app.store.set('settings',{...cfg,[platform+'SellerMarket']:body.sellerMarket});
      saveActive(user,id);
      return send(res,{shop:{id,platform,...shopPresentation(platform,app.store.get('settings',{}),name)},activeShopId:id},201);
    }
    if(path==='/api/shops/select'&&req.method==='POST'){const body=await input(req),shop=selected(String(body.id??''),user);const app=await getApp(shop);saveActive(user,shop.id);return send(res,{ok:true,activeShopId:shop.id,shop:{id:shop.id,...shopPresentation(shop.platform,app.store.get('settings',{}),shop.name),platform:shop.platform}});}
    if(path==='/api/portfolio'&&req.method==='GET'){
      const from=url.searchParams.get('from'),to=url.searchParams.get('to');if(!from||!to)throw fail('请选择汇总起止日期。');validateRange(from,to,3660);
      const dateBasis=url.searchParams.get('dateBasis')||'order';if(!['order','accrual'].includes(dateBasis))throw fail('日期模式无效。');
      const selectedShops=portfolioRows(user,url),selectedShopIds=selectedShops.map(shop=>shop.id),selectedIds=new Set(selectedShopIds);
      const reportUrl=new URL('http://127.0.0.1/api/report');for(const [key,value] of Object.entries({from,to,dateBasis}))reportUrl.searchParams.set(key,value);
      const shops=[],warnings=[],sums=moneyFields(['sales','netExpenses','provisionalProfit','knownCost',...refundAmounts]);
      const cny=moneyFields(['sales','netExpenses','profit','knownCost','netAccrual','advertising',...refundAmounts]),daily=new Map();
      const forecast=dateBasis==='order'?{...emptyForecastCounts(),excludedOrderCount:0,partial:false}:null;
      const pendingProfit=forecast&&moneyFields(['pendingProfit','pendingProfitCny']);
      const combinedCny=forecast&&moneyFields(['combinedProfitCny']);
      const operatingReports=[];
      const ozonMoney=moneyFields(['sellerAmount','sellerAmountCny','buyerAmount','buyerAmountCny','knownSubsidy','knownSubsidyCny']);
      const ozonCounts={shopCount:0,effectiveOrderCount:0,excludedOrderCount:0,missingSellerCount:0,missingSubsidyCount:0};
      const yandexMoney=moneyFields(['sellerAmount','sellerAmountCny']);
      const yandexCounts={shopCount:0,effectiveOrderCount:0,excludedOrderCount:0,missingSellerCount:0,refundReviewCount:0,unknownStatusCount:0};
      let included=0,orders=0,missing=0,notAccruedCount=0,excludedCancelledCount=0,cancelledBeforeShipmentCount=0,firstOrderDate=null;
      const saleStates={};
      for(const shop of (await list(user)).filter(shop=>selectedIds.has(shop.id))){
        const app=await getApp(shop),report=app.reportLive(reportUrl),hasData=Number.isFinite(report.summary.provisionalProfit);
        operatingReports.push({shop,report});
        if(shop.platform==='ozon'&&report.orderSales){
          ozonCounts.shopCount++;
          for(const key of ['effectiveOrderCount','excludedOrderCount','missingSellerCount','missingSubsidyCount'])ozonCounts[key]+=report.orderSales[key]||0;
          sumMoney(ozonMoney,report.orderSales);
        }
        if(shop.platform==='yandex'&&report.orderSales){
          yandexCounts.shopCount++;
          for(const key of ['effectiveOrderCount','excludedOrderCount','missingSellerCount','refundReviewCount','unknownStatusCount'])yandexCounts[key]+=report.orderSales[key]??0;
          sumMoney(yandexMoney,report.orderSales);
        }
        if(report.firstOrderDate&&(!firstOrderDate||report.firstOrderDate<firstOrderDate))firstOrderDate=report.firstOrderDate;
        const row={...shop,hasData,funds:report.funds,summary:report.summary,expenseSummary:report.expenseSummary,cnySummary:report.cnySummary,storeFeeDetails:report.storeFeeDetails,profitBridge:report.profitBridge,orderAmounts:report.profitBridge?.total??report.operatingForecast?.orderOnly,orderRefunds:report.orderRefunds??null,coverage:report.coverage,financeScope:report.financeScope,financeComplete:report.financeComplete,warnings:report.warnings};shops.push(row);
        orders+=report.summary.orderCount;missing+=report.summary.missingCostSkuCount;notAccruedCount+=report.summary.notAccruedCount;
        for(const key of saleStateCounts)if(key in report.summary)saleStates[key]=(saleStates[key]??0)+report.summary[key];
        cancelledBeforeShipmentCount+=report.summary.cancelledBeforeShipmentCount||0;
        excludedCancelledCount+=report.summary.excludedCancelledCount||0;
        if(forecast&&report.forecast){
          addForecastCounts(forecast,report.forecast);
          forecast.excludedOrderCount+=report.forecast.excludedOrderCount??0;
          forecast.partial||=Boolean(report.forecast.partial);
          sumMoney(pendingProfit,report.forecast);
          sumMoney(combinedCny,{combinedProfitCny:report.forecast.combinedProfitCny??report.cnySummary.profit});
        }
        for(const day of report.trend||[]){
          if(!daily.has(day.date))daily.set(day.date,{date:day.date,orderCount:0,notAccruedCount:0,amounts:moneyFields(trendAmounts),estimateAmounts:forecast&&moneyFields([...trendAmounts,'forecastSales']),availableAmounts:forecast&&moneyFields(estimateMoney),availableOrderCount:0,unavailableOrderCount:0,availableMissingCostSkuCount:0,estimateCounts:forecast&&emptyForecastCounts(),hasEstimate:false,partial:false});
          const current=daily.get(day.date);
          if(day.orderAmounts){
            sumMoney(current.orderAmounts??=moneyFields([...orderAmountKeys,...publicExpenseKeys,...daySplitSales,...salesCoverageMoney]),day.orderAmounts);
            current.salesCoverageCounts??={};
            for(const key of salesCoverageCounts)current.salesCoverageCounts[key]=(current.salesCoverageCounts[key]??0)+(day.orderAmounts[key]??0);
          }
          for(const key of [...saleStateCounts,'storeFeeEntryCount'])if(key in day)current[key]=(current[key]??0)+day[key];
          current.orderCount+=day.orderCount;current.notAccruedCount+=day.notAccruedCount;sumMoney(current.amounts,day);
          current.cancelledBeforeShipmentCount=(current.cancelledBeforeShipmentCount||0)+(day.cancelledBeforeShipmentCount||0);
          if(forecast){
            // Actual refunds stay in the ledger scope even when sales and fees
            // use a pending-order estimate. Missing estimate fields are not zero.
            sumMoney(current.estimateAmounts,{...(day.estimate??day),...Object.fromEntries(trendRefundAmounts.map(key=>[key,day[key]]))});
            const estimated=day.estimate??day,available=estimated.available??estimated;
            // Add all economic amounts from the same calculable orders. Never
            // include an unpriced order's fees against another order's revenue.
            const calculable=estimateMoney.every(key=>Number.isFinite(available[key]));
            if(calculable){sumMoney(current.availableAmounts,available);current.availableMissingCostSkuCount+=available.missingCostSkuCount??0;}
            current.availableOrderCount+=calculable?(estimated.availableOrderCount??Math.max(0,day.orderCount-(estimated.missingOrderCount??0))):0;
            current.unavailableOrderCount+=calculable?(estimated.unavailableOrderCount??estimated.missingOrderCount??0):day.orderCount;
            if(day.estimate){
              current.hasEstimate=true;current.partial||=Boolean(day.estimate.partial);
              addForecastCounts(current.estimateCounts,day.estimate);
            }
          }
        }
        if(!hasData){warnings.push(`${shop.name}（${shop.platformName}）在所选账期没有可以汇总的已同步财务金额。`);continue;}
        included++;sumMoney(sums,{...report.summary,netExpenses:report.expenseSummary.netExpenses});sumMoney(cny,report.cnySummary);
        if(!report.coverage?.complete)warnings.push(`${shop.name}：所选日期未完整覆盖，汇总仅含已同步数据。`);
        if(report.financeComplete===false)warnings.push(`${shop.name}：平台财务来源未覆盖全部花费，结果需复核。`);
      }
      const totals={...publicMoney(sums),...saleStates,missingCostSkuCount:missing,orderCount:orders,notAccruedCount,excludedCancelledCount,cancelledBeforeShipmentCount,includedShopCount:included,shopCount:shops.length};
      if(forecast)Object.assign(forecast,publicMoney({
        ...pendingProfit,
        combinedProfit:pendingProfit.pendingProfit===null?null:(sums.provisionalProfit??0n)+pendingProfit.pendingProfit,
        combinedProfitCny:pendingProfit.pendingProfitCny===null?null:combinedCny.combinedProfitCny,
      }));
      const profitBridge=portfolioProfitBridge(operatingReports.map(({report})=>report.profitBridge));
const trend=[...daily.values()].sort((a,b)=>a.date.localeCompare(b.date)).map(({amounts,estimateAmounts,availableAmounts,availableOrderCount,unavailableOrderCount,availableMissingCostSkuCount,estimateCounts,hasEstimate,partial,orderAmounts,salesCoverageCounts,...day})=>({...day,orderAmounts:profitBridge&&orderAmounts?{...publicMoney(orderAmounts),...salesCoverageCounts}:null,...publicMoney(amounts),estimate:hasEstimate?{...publicMoney(estimateAmounts),...estimateCounts,partial,availableOrderCount,unavailableOrderCount,available:{basis:'calculable-order-subset-plus-known-store-fees',partial,orderCount:availableOrderCount,missingCostSkuCount:availableMissingCostSkuCount,...publicMoney(availableAmounts)}}:null}));
      const operating=mergeOperatingTrends(operatingReports,{dateBasis});
      if(operating)for(const day of trend)day.operatingEstimate=operating.days.get(day.date)??null;
      if(missing)warnings.push('各店未填 SKU 成本未扣除，汇总利润为暂估；同名 SKU 的成本按店铺独立维护。');
      const funds=aggregateShopFunds(shops.map(shop=>shop.funds));
      const yandexOrderSales=yandexCounts.shopCount?{...yandexCounts,...publicMoney(yandexMoney)}:null;
      return send(res,{shops,selectedShopIds,availableShopCount:visibleRows(user).length,totals,funds,cnySummary:{rate:null,...publicMoney(cny)},trend,forecast,profitBridge,ozonOrderSales:ozonCounts.shopCount?{...ozonCounts,...publicMoney(ozonMoney)}:null,yandexOrderSales,orderRefunds:dateBasis==='order'?portfolioOrderRefunds(operatingReports):null,operatingForecast:operating?.summary??null,currency:'RUB',dateBasis,from,to,firstOrderDate,warnings,revision:portfolioRevision(selectedShops)});
    }
    const shopId=String(req.headers['x-ledger-shop']||url.searchParams.get('shopId')||activeShopId),shop=selected(shopId,user),app=await getApp(shop);
    if(auth.user(req)?.id!==user.id)throw fail('账号状态已变化，请重新登录。',401);
    req.ledgerAccess={readOnly:shop.owner_id!==user.id,ownerId:shop.owner_id,ownerName:people(user).get(shop.owner_id)?.displayName||''};
    if(path==='/api/backup')req.accountPricingPlans=shop.owner_id===user.id?accountPricing.plans(user.id):[];
    const readOnlyPost=req.method==='POST'&&['/api/pricing/calculate','/api/wb/finance-file/preview'].includes(path);
    if(req.ledgerAccess.readOnly&&!['GET','HEAD'].includes(req.method)&&!readOnlyPost)throw fail('父账号可查看子账号数据；修改、绑定和同步请由该子账号操作。',403);
    await app.handle(req,res);
  }catch(error){if(!res.headersSent)send(res,{error:error.status?String(error.message).slice(0,1000):'服务暂时无法完成操作，请稍后重试。'},error.status||500);else res.end();}});
  for(const shop of rows())await getApp(shop);
  if(autoSync){
    const shops=()=>rows().filter(shop=>shop.owner_id&&auth.accountEnabled(shop.owner_id)&&apps.has(shop.id)).map(shop=>({shop,app:apps.get(shop.id)}));
    scheduler=schedulerFactory({shops});
    rankingScheduler=createRankingScheduler({shops});
    server.once('listening',()=>{scheduler.start();rankingScheduler.start();wecom.start();policy.start();});
  }
  return {server,store:apps.get('default')?.store,registry,getApp,close:async()=>{await policy.stop();await wecom.stop();if(rankingScheduler)await rankingScheduler.close();if(scheduler)await scheduler.close();if(server.listening)await new Promise(done=>server.close(done));for(const app of apps.values())await app.close();accountPricing.close();auth.close();registry.close();}};
}
