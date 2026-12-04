import {createAdminDatabase} from './admin-database.mjs';
const fail=(message,status=400)=>Object.assign(new Error(message),{status});
const send=(res,data)=>{res.writeHead(200,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(JSON.stringify(data));return true;};
async function input(req){
  let size=0;const chunks=[];
  for await(const chunk of req){size+=Buffer.byteLength(chunk);if(size>16384)throw fail('请求过大。',413);chunks.push(Buffer.from(chunk));}
  try{const value=JSON.parse(Buffer.concat(chunks).toString('utf8')||'{}');if(!value||typeof value!=='object'||Array.isArray(value))throw new Error();return value;}catch{throw fail('请求不是有效 JSON。');}
}
const timestamp=value=>typeof value==='string'&&Number.isFinite(Date.parse(value))?new Date(value).toISOString():null;
const syncSummary=(settings={},runtime={})=>({
  enabled:settings.enabled===true,status:['disabled','unconfigured','demo','running','backoff','waiting'].includes(settings.status)?settings.status:'unconfigured',running:runtime.running===true,
  effectiveIntervalSeconds:Number.isFinite(settings.effectiveIntervalSeconds)?settings.effectiveIntervalSeconds:null,
  nextRunAt:timestamp(settings.nextRunAt),lastSuccessAt:timestamp(settings.lastSuccessAt),retryAt:timestamp(settings.retryAt),hasError:Boolean(settings.lastError||runtime.error),
});

// Administrative metadata never grants cross-family access to ledger content.
// This router must be called only after the hub's existing Host/Origin guard.
import {shopPresentation} from './shop-market.mjs';
export function createAdmin({auth,rows,getApp,dataDir,automaticSync=false,version='3.5.15',now=Date.now}){
  const started=now();
  const database=createAdminDatabase({auth,rows,getApp,dataDir,now});
  async function shopSummary(shop,users){
    const app=await getApp(shop),runtime=app.runtime(),owner=users.find(person=>person.id===shop.owner_id);
    return {id:shop.id,...shopPresentation(shop.platform,app.store.get('settings',{}),shop.name),platform:shop.platform,ownerId:shop.owner_id||null,ownerName:owner?.displayName||'',ownerDisabled:owner?.disabled===true,
      connected:runtime.connected===true,mode:['live','demo','empty'].includes(runtime.mode)?runtime.mode:'empty',
      ...app.store.ledgerCounts('live'),
      orders:syncSummary(app.realtimeSettings(),runtime.orderSync),finance:syncSummary(app.financeRealtimeSettings(),runtime.sync)};
  }
  return {async handle(req,res,url){
    const path=url.pathname;if(path!=='/api/admin'&&!path.startsWith('/api/admin/'))return false;
    auth.requireAdmin(req);
    if(await database.handle(req,res,url))return true;
    if(path==='/api/admin'&&req.method==='GET'){
      const users=auth.adminUsers(req),all=rows(),shops=[];
      for(const shop of all)shops.push(await shopSummary(shop,users));
      auth.requireAdmin(req);
      const counters={users:users.length,parents:users.filter(user=>user.role==='parent').length,children:users.filter(user=>user.role==='child').length,disabledUsers:users.filter(user=>user.disabled).length,admins:users.filter(user=>user.isAdmin).length,shops:shops.length,connectedShops:shops.filter(shop=>shop.connected).length,runningSyncs:shops.reduce((total,shop)=>total+Number(shop.orders.running)+Number(shop.finance.running),0),orderCount:shops.reduce((total,shop)=>total+shop.orderCount,0),entryCount:shops.reduce((total,shop)=>total+shop.entryCount,0)};
      return send(res,{version,startedAt:new Date(started).toISOString(),uptimeSeconds:Math.max(0,Math.floor((now()-started)/1000)),automaticSync:Boolean(automaticSync),wbTariff:auth.wbTariffStatus(req),counters,users:users.map(user=>({...user,shopCount:all.filter(shop=>shop.owner_id===user.id).length})),shops});
    }
    if(path==='/api/admin/wb-cn-tariff'&&req.method==='POST'){
      const body=await input(req);
      if(body.clear===true && Object.keys(body).length===1)return send(res,await auth.setWbTariffToken(req,null));
      if(typeof body.token!=='string'||Object.keys(body).length!==1)throw fail('请填写费率令牌，或单独选择清除。');
      return send(res,await auth.setWbTariffToken(req,body.token.trim()));
    }
    if(path==='/api/admin/audit'&&req.method==='GET')return send(res,{entries:auth.adminAudit(req)});
    if(path==='/api/admin/users/credentials'&&req.method==='POST'){
      const body=await input(req);
      return send(res,await auth.changeUserCredentials(req,body));
    }
    const userMatch=new RegExp('^/api/admin/users/([A-Za-z0-9_-]{1,100})/status$').exec(path);
    if(userMatch&&req.method==='POST'){
      const body=await input(req);
      if(Object.keys(body).length!==1||typeof body.disabled!=='boolean')throw fail('请明确选择账号启用或停用。');
      return send(res,{ok:true,user:auth.setUserDisabled(req,userMatch[1],body.disabled)});
    }
    const shopMatch=new RegExp('^/api/admin/shops/([A-Za-z0-9_-]{1,100})/sync-settings$').exec(path);
    if(shopMatch&&req.method==='POST'){
      const body=await input(req);
      if(Object.keys(body).length!==2||typeof body.ordersEnabled!=='boolean'||typeof body.financeEnabled!=='boolean')throw fail('订单和财务自动更新开关必须均为布尔值。');
      const shop=rows().find(item=>item.id===shopMatch[1]);if(!shop)throw fail('店铺不存在。',404);
      const app=await getApp(shop);auth.requireAdmin(req);
      const previousOrders=app.store.get('realtimeOrders',{}),previousFinance=app.store.get('realtimeFinance',{});
      if(app.realtimeSettings().enabled!==body.ordersEnabled||app.financeRealtimeSettings().enabled!==body.financeEnabled){
        app.store.transaction(()=>{
          app.store.set('realtimeOrders',{...previousOrders,enabled:body.ordersEnabled});
          app.store.set('realtimeFinance',{...previousFinance,enabled:body.financeEnabled});
          // Never clear source cooldowns, failure counters, or persisted due times.
          auth.recordAdminAudit(req,{action:'shop_sync_settings',targetType:'shop',targetId:shop.id,detail:{ordersEnabled:body.ordersEnabled,financeEnabled:body.financeEnabled}});
        });
      }
      return send(res,{ok:true,shop:await shopSummary(shop,auth.adminUsers(req))});
    }
    throw fail('未找到该管理接口。',404);
  }};
}
