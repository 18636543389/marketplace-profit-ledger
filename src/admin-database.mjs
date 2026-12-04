import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync, statSync, realpathSync } from 'node:fs';
import { join, relative, isAbsolute } from 'node:path';
import { calculatePricing } from './pricing.mjs';
import { quoteWbChinaShipping } from './wb-china-shipping.mjs';
import { LEDGER_SCHEMA_VERSION } from './store.mjs';

const fail=(message,status=400)=>Object.assign(new Error(message),{status});
const plain=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const digest=value=>createHash('sha256').update(value).digest('hex');
const canonical=value=>JSON.stringify(value,(_key,item)=>plain(item)?Object.fromEntries(Object.keys(item).sort().map(key=>[key,item[key]])):item);
const day=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(value))&&new Date(value+'T00:00:00Z').toISOString().slice(0,10)===value;
const moscow=value=>new Date(value).toLocaleDateString('sv-SE',{timeZone:'Europe/Moscow'});
const field=(name,label,type,extra={})=>({name,label,type,...extra});
const categoryOptions=['sale','refund','commission','logistics','other','settlement'];
const currencyOptions=['RUB','CNY'];
const definitions={
  entries:{label:'财务流水',keys:['id'],order:'date DESC,id',fields:[field('date','入账日期','date'),field('amount','金额 RUB','decimal',{signed:true,decimals:2}),field('category','核算分类','enum',{options:categoryOptions}),field('quantity','数量','integer',{nullable:true})],search:['id','postingNumber','sku','offerId','name','rawType','expenseCategory','serviceName']},
  order_meta:{label:'订单',keys:['posting_number'],order:'order_date DESC,posting_number',fields:[field('orderAt','下单时间（含时区）','datetime'),field('status','平台订单状态','text')],search:['postingNumber','status','orderDate']},
  costs:{label:'SKU 成本',keys:['sku','effective_from'],order:'sku,effective_from DESC',fields:[field('unitCost','单位成本','decimal',{decimals:2,min:0}),field('currency','币种','enum',{options:currencyOptions})],search:['sku','currency']},
  pricing_plans:{label:'定价方案',keys:['id'],order:'updated_at DESC,id',fields:[field('name','方案名称','text'),field('targetProfitAmount','每件目标利润','decimal',{decimals:6,min:0}),field('targetProfitCurrency','目标利润币种','enum',{options:currencyOptions}),field('commissionPercent','佣金 %','decimal',{decimals:6,min:0,max:100}),field('promotionPercent','成交系数 %','decimal',{decimals:6,min:0,positive:true,max:100}),field('productCost','产品成本','decimal',{decimals:6,min:0}),field('inboundCost','头程运费','decimal',{decimals:6,min:0}),field('warehouseCost','仓库操作费','decimal',{decimals:6,min:0}),field('advertisingCost','固定广告费 RUB','decimal',{decimals:6,min:0}),field('advertisingPercent','广告费 %','decimal',{decimals:6,min:0,max:100}),field('costCurrency','成本币种','enum',{options:currencyOptions}),field('rubPerCny','1 CNY 兑换 RUB','decimal',{decimals:6,min:0,positive:true,max:100000})],search:['input.name','input.sku','input.category']},
};
const safeText=(value,max=500)=>typeof value==='string'?value.slice(0,max):typeof value==='number'&&Number.isFinite(value)?String(value):'';
const numberOrNull=value=>value==null?null:Number.isFinite(Number(value))?Number(value):null;
const amountKeys=['sales','refunds','commission','logistics','other','netAccrual','knownCost','profit','salePrice','listPrice','totalCost'];
const correction=value=>plain(value.manualCorrection)?{at:safeText(value.manualCorrection.at),actorId:safeText(value.manualCorrection.actorId),fields:Array.isArray(value.manualCorrection.fields)?value.manualCorrection.fields.filter(item=>typeof item==='string').slice(0,20):[],note:'管理员人工更正；平台原始细项仅作来源参考。'}:null;
function sanitizedValue(table,value,row){
  if(table==='entries')return {id:safeText(value.id),date:safeText(value.date),postingNumber:safeText(value.postingNumber),sku:safeText(value.sku),offerId:safeText(value.offerId),name:safeText(value.name,2000),category:safeText(value.category),amount:numberOrNull(value.amount),currency:safeText(value.currency||'RUB'),quantity:numberOrNull(value.quantity),rawType:safeText(value.rawType),expenseCategory:safeText(value.expenseCategory),serviceName:safeText(value.serviceName),financeSource:safeText(value.financeSource),sourceSheet:safeText(value.sourceSheet),manualCorrection:correction(value)};
  if(table==='order_meta')return {postingNumber:safeText(value.postingNumber),orderDate:safeText(value.orderDate),orderAt:safeText(value.orderAt),orderDateSource:safeText(value.orderDateSource),status:safeText(value.status),deliverySchema:safeText(value.deliverySchema),manualCorrection:correction(value),products:(Array.isArray(value.products)?value.products:[]).slice(0,1000).map(product=>({sku:safeText(product.sku),offerId:safeText(product.offerId),name:safeText(product.name,2000),quantity:numberOrNull(product.quantity)}))};
  if(table==='costs')return {sku:safeText(value.sku),effectiveFrom:safeText(value.effectiveFrom),unitCost:numberOrNull(value.unitCost),currency:safeText(value.currency),manualCorrection:correction(value)};
  const input=value.input||{},result=value.result||{};
  return {id:row.id,createdAt:row.created_at,updatedAt:row.updated_at,platform:safeText(input.platform),sku:safeText(input.sku),category:safeText(input.category),fulfillment:safeText(input.fulfillment),...Object.fromEntries(definitions.pricing_plans.fields.map(item=>[item.name,item.type==='decimal'?input[item.name]??null:safeText(input[item.name])])),result:Object.fromEntries(amountKeys.filter(key=>result[key]!==undefined).map(key=>[key,numberOrNull(result[key])]))};
}
function selector(table,key){
  const spec=definitions[table];if(!spec)throw fail('不支持查看或修改此数据表。');
  let values;try{values=JSON.parse(Buffer.from(String(key),'base64url').toString());}catch{throw fail('记录标识无效。');}
  if(!Array.isArray(values)||values.length!==spec.keys.length||values.some(v=>typeof v!=='string'||!v||v.length>300||/[\x00-\x1f\x7f]/.test(v))||Buffer.from(JSON.stringify(values)).toString('base64url')!==key)throw fail('记录标识无效。');
  return {sql:spec.keys.map(key=>`${key}=?`).join(' AND '),values};
}
function rawRow(app,table,key){const where=selector(table,key);return app.store.db.prepare(`SELECT * FROM ${table} WHERE mode='live' AND ${where.sql}`).get(...where.values);}
const rowVersion=row=>digest(canonical(Object.fromEntries(Object.entries(row).filter(([key])=>key!=='mode'))));
function visibleRow(table,row){const value=JSON.parse(row.value);return {key:Buffer.from(JSON.stringify(definitions[table].keys.map(key=>row[key]))).toString('base64url'),version:rowVersion(row),values:sanitizedValue(table,value,row),editable:true};}
const editableValues=(table,value)=>table==='pricing_plans'?value.input:value;
function parseField(spec,value){
  if(value===null&&spec.nullable)return null;
  if(spec.type==='text'){if(typeof value!=='string'||value.length>(spec.name==='name'?120:100)||/[\x00-\x1f\x7f]/.test(value)||spec.name==='status'&&!value.trim())throw fail(`${spec.label}格式无效。`);return value.trim();}
  if(spec.type==='date'){if(!day(value))throw fail(`${spec.label}格式无效。`);return value;}
  if(spec.type==='datetime'){if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)||!day(value.slice(0,10))||!Number.isFinite(Date.parse(value)))throw fail('下单时间须为带时区的 ISO 时间，例如 2026-11-26T10:00:00+03:00。');return value;}
  if(spec.type==='enum'){if(!spec.options.includes(value))throw fail(`${spec.label}选项无效。`);return value;}
  if(spec.type==='integer'){if(!['number','string'].includes(typeof value)||!/^\d+$/.test(String(value))||!Number.isSafeInteger(Number(value))||Number(value)<1||Number(value)>1000000)throw fail('数量须为 1 至 1000000 的整数或空值。');return Number(value);}
  const pattern=new RegExp(`^${spec.signed?'-?':''}\\d{1,11}(?:\\.\\d{1,${spec.decimals}})?$`);
  if(!['string','number'].includes(typeof value)||!pattern.test(String(value))||!Number.isFinite(Number(value))||Math.abs(Number(value))>1e10||spec.min!=null&&Number(value)<spec.min||spec.positive&&Number(value)<=0||spec.max!=null&&Number(value)>spec.max)throw fail(`${spec.label}须为有效金额或比例，最多 ${spec.decimals} 位小数。`);
  return spec.decimals===2?Number(value):String(value);
}
function changedRecord(table,row,changes){
  if(!plain(changes)||!Object.keys(changes).length)throw fail('请先修改至少一个可编辑字段。');
  const value=JSON.parse(row.value),source=editableValues(table,value),spec=definitions[table];
  for(const key of Object.keys(changes)){const field=spec.fields.find(field=>field.name===key);if(!field)throw fail('请求含不可修改的字段。');source[key]=parseField(field,changes[key]);}
  if(table==='entries'&&value.category==='sale'&&value.amount<0)throw fail('销售金额不能为负数，请核对退款分类。');
  if(table==='order_meta'&&Object.hasOwn(changes,'orderAt')){value.orderDate=moscow(value.orderAt);value.orderDateSource='admin.manual';}
  let next=value;
  if(table==='pricing_plans'&&Object.keys(changes).some(key=>key!=='name')){
    const plan=value.input;
    if(plan.platform==='wb'&&plan.sellerMarket==='cn'){
      const {lengthCm,widthCm,heightCm,weightKg,rateDate}=plan.shipping||{};
      const quote=quoteWbChinaShipping({lengthCm,widthCm,heightCm,weightKg,rateDate,
        fulfillment:plan.fulfillment,categoryId:plan.officialCategoryId,category:plan.category,rubPerCny:plan.rubPerCny});
      if(!quote.available)throw fail(quote.message||'请在定价页重新获取包裹运费。');
      plan.shipping={mode:'wb-cn',lengthCm,widthCm,heightCm,weightKg,rateDate:quote.date,quote};
    }
    next=calculatePricing(plan);
  }
  const old=sanitizedValue(table,JSON.parse(row.value),row),current=sanitizedValue(table,next,row);
  const fields=[...Object.keys(changes),...(table==='order_meta'&&Object.hasOwn(changes,'orderAt')?['orderDate','orderDateSource']:[])];
  const diff=fields.filter(field=>canonical(old[field]??null)!==canonical(current[field]??null)).map(field=>({field,before:old[field]??null,after:current[field]??null}));
  if(!diff.length)throw fail('没有需要保存的变化。');
  return {value:next,diff,before:old,after:current};
}
const send=(res,data)=>{res.writeHead(200,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(JSON.stringify(data));return true;};
async function input(req){let bytes=0;const chunks=[];for await(const chunk of req){bytes+=Buffer.byteLength(chunk);if(bytes>32768)throw fail('请求过大。',413);chunks.push(Buffer.from(chunk));}try{const value=JSON.parse(Buffer.concat(chunks).toString()||'{}');if(!plain(value))throw Error();return value;}catch{throw fail('请求不是有效 JSON。');}}
function adminSession(req,actor){const matches=String(req.headers.cookie||'').split(';').map(v=>v.trim()).filter(v=>v.startsWith('ledger_admin_session='));if(matches.length!==1||!/^ledger_admin_session=[A-Za-z0-9_-]{43}$/.test(matches[0]))throw fail('请重新登录管理后台。',401);return digest(actor.id+'|'+matches[0]);}
const paging=url=>{const offset=Number(url.searchParams.get('offset')||0),limit=Number(url.searchParams.get('limit')||25);if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(limit)||limit<1||limit>100)throw fail('分页参数无效。');return {offset,limit};};

export function createAdminDatabase({auth,rows,getApp,dataDir,now=Date.now,tokenTtlMs=5*60000}){
  const previews=new Map();
  const shops=()=>rows().map(shop=>({id:shop.id,name:shop.name,platform:shop.platform}));
  const requireActor=req=>{const actor=auth.requireAdmin(req);return {actor,binding:adminSession(req,actor)};};
  async function context(req,shopId){const identity=requireActor(req),shop=rows().find(row=>row.id===shopId);if(!shop)throw fail('店铺不存在。',404);const app=await getApp(shop);const current=requireActor(req);if(current.binding!==identity.binding)throw fail('管理会话已变化，请重新操作。',401);return {...current,shop,app};}
  function idle(app){const runtime=app.runtime();if(runtime.sync?.running||runtime.orderSync?.running)throw fail('当前店铺正在同步，请完成后再修改数据库。',409);}
  function preview(ctx,table,key,row,changed,reason,action='edit',undoOf=null){
    for(const [token,item]of previews)if(item.expires<=now())previews.delete(token);
    while(previews.size>=100)previews.delete(previews.keys().next().value);
    const token=randomBytes(32).toString('base64url'),expires=now()+tokenTtlMs;
    previews.set(token,{binding:ctx.binding,actorId:ctx.actor.id,shopId:ctx.shop.id,table,key,version:rowVersion(row),value:changed.value,diff:changed.diff,reason,action,undoOf,expires});
    return {token,expiresAt:new Date(expires).toISOString(),before:changed.before,after:changed.after,changes:changed.diff,warnings:['保存前将创建该店铺完整数据库备份，并记录修改前后字段。','平台后续重新同步可能以官方记录覆盖人工修改，请同时核对来源。',...(table==='order_meta'?['下单日期按所填时间转换为莫斯科日期。']:[])]};
  }
  function reason(value){if(typeof value!=='string'||value.trim().length<3||value.length>500||/[\x00-\x1f\x7f]/.test(value))throw fail('请填写 3 至 500 字的修改原因，不要填写密钥或密码。');return value.trim();}
  function backup(app){
    const root=join(dataDir,'management-backups');mkdirSync(root,{recursive:true,mode:0o700});chmodSync(root,0o700);
    const id=randomUUID(),directory=join(root,id);mkdirSync(directory,{mode:0o700});
    const resolvedData=realpathSync(dataDir),resolvedRoot=realpathSync(root),resolvedDirectory=realpathSync(directory),rootRel=relative(resolvedData,resolvedRoot),rel=relative(resolvedRoot,resolvedDirectory);
    if(!rootRel||rootRel.startsWith('..')||isAbsolute(rootRel)||!rel||rel.startsWith('..')||isAbsolute(rel))throw fail('备份目录无效，未修改数据。',500);
    const file=join(directory,'ledger.sqlite');app.store.db.prepare('VACUUM INTO ?').run(file);chmodSync(file,0o600);
    if(!statSync(file).size)throw fail('备份未完成，未修改数据。',500);
    const check=new DatabaseSync(file,{readOnly:true});try{if(Object.values(check.prepare('PRAGMA quick_check').get())[0]!=='ok')throw fail('备份完整性检查失败，未修改数据。',500);}finally{check.close();}
    return id;
  }
  function commit(app,pending,backupId){
    let updated,auditId=randomUUID(),revision;
    app.store.transaction(()=>{
      const previous=rawRow(app,pending.table,pending.key);if(!previous||rowVersion(previous)!==pending.version)throw fail('记录在预览后已变化，请重新打开并预览。',409);
      if(pending.action==='edit'&&pending.table!=='pricing_plans')pending.value.manualCorrection={at:new Date(now()).toISOString(),actorId:pending.actorId,fields:pending.diff.map(item=>item.field)};
      const where=selector(pending.table,pending.key),json=JSON.stringify(pending.value),sets=['value=?'],params=[json];
      if(pending.table==='entries'){sets.push('date=?');params.push(pending.value.date);}
      if(pending.table==='order_meta'){sets.push('order_date=?');params.push(pending.value.orderDate);}
      if(pending.table==='pricing_plans'){sets.push('updated_at=?');params.push(new Date(now()).toISOString());}
      const changed=app.store.db.prepare(`UPDATE ${pending.table} SET ${sets.join(',')} WHERE mode='live' AND ${where.sql} AND value=?`).run(...params,...where.values,previous.value);
      if(changed.changes!==1)throw fail('记录已变化，未保存，请重新预览。',409);
      updated=rawRow(app,pending.table,pending.key);
      app.store.db.prepare('INSERT INTO management_audit(id,created_at,actor_id,table_name,row_key,before_hash,after_hash,before_fields,after_fields,reason,action,undo_of,backup_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(auditId,new Date(now()).toISOString(),pending.actorId,pending.table,pending.key,pending.version,rowVersion(updated),JSON.stringify(Object.fromEntries(pending.diff.map(d=>[d.field,d.before]))),JSON.stringify(Object.fromEntries(pending.diff.map(d=>[d.field,d.after]))),pending.reason,pending.action,pending.undoOf,backupId);
      const prior=Number(app.store.get('dataRevision',0));revision=Number.isSafeInteger(prior)?prior+1:1;app.store.set('dataRevision',revision);
    });
    return {ok:true,auditId,backupId,row:visibleRow(pending.table,updated),revision};
  }
  return {async handle(req,res,url){
    const path=url.pathname;if(path!=='/api/admin/database'&&!path.startsWith('/api/admin/database/'))return false;
    requireActor(req);
    if(path==='/api/admin/database'&&req.method==='GET')return send(res,{shops:shops(),tables:Object.entries(definitions).map(([name,spec])=>({name,label:spec.label,editable:true,fields:spec.fields})),schemaVersion:LEDGER_SCHEMA_VERSION,backupPolicy:'保存前备份整店数据库；仅允许撤销本次修改且原记录未再次变化。'});
    if(path==='/api/admin/database/metadata'&&req.method==='GET')return send(res,{users:auth.adminUsers(req),shops:shops()});
    if(path==='/api/admin/database/rows'&&req.method==='GET'){
      const table=url.searchParams.get('table'),spec=definitions[table];if(!spec)throw fail('不支持的数据表。');
      const ctx=await context(req,url.searchParams.get('shopId')),{offset,limit}=paging(url),q=(url.searchParams.get('q')||'').trim();if(q.length>200)throw fail('搜索内容过长。');
      const matches=spec.search.map(key=>`instr(lower(CAST(json_extract(value,'$.${key}') AS TEXT)),lower(?))>0`),filter=q?' AND ('+matches.join(' OR ')+')':'',args=q?spec.search.map(()=>q):[];
      const total=ctx.app.store.db.prepare(`SELECT COUNT(*) n FROM ${table} WHERE mode='live'${filter}`).get(...args).n;
      const found=ctx.app.store.db.prepare(`SELECT * FROM ${table} WHERE mode='live'${filter} ORDER BY ${spec.order} LIMIT ? OFFSET ?`).all(...args,limit,offset);
      return send(res,{shopId:ctx.shop.id,table,total,offset,limit,rows:found.map(row=>visibleRow(table,row))});
    }
    if(path==='/api/admin/database/row'&&req.method==='GET'){
      const ctx=await context(req,url.searchParams.get('shopId')),table=url.searchParams.get('table'),row=rawRow(ctx.app,table,url.searchParams.get('key'));if(!row)throw fail('记录不存在。',404);return send(res,visibleRow(table,row));
    }
    if(path==='/api/admin/database/preview'&&req.method==='POST'){
      const body=await input(req),ctx=await context(req,body.shopId);idle(ctx.app);
      const row=rawRow(ctx.app,body.table,body.key);if(!row)throw fail('记录不存在。',404);if(body.version!==rowVersion(row))throw fail('记录已变化，请重新打开。',409);
      const changed=changedRecord(body.table,row,body.changes);return send(res,preview(ctx,body.table,body.key,row,changed,reason(body.reason)));
    }
    if(path==='/api/admin/database/apply'&&req.method==='POST'){
      const body=await input(req);if(body.confirm!==true||typeof body.token!=='string'||Object.keys(body).some(key=>!['confirm','token'].includes(key)))throw fail('请明确确认预览中的修改。');
      const pending=previews.get(body.token),identity=requireActor(req);if(!pending||pending.expires<=now()||pending.binding!==identity.binding)throw fail('修改预览已过期或不属于当前会话，请重新预览。',409);
      const ctx=await context(req,pending.shopId);idle(ctx.app);const current=rawRow(ctx.app,pending.table,pending.key);if(!current||rowVersion(current)!==pending.version)throw fail('记录在预览后已变化，请重新预览。',409);
      const backupId=backup(ctx.app);requireActor(req);const result=commit(ctx.app,pending,backupId);previews.delete(body.token);return send(res,result);
    }
    if(path==='/api/admin/database/audit'&&req.method==='GET'){
      const ctx=await context(req,url.searchParams.get('shopId')),{offset,limit}=paging(url),db=ctx.app.store.db,total=db.prepare('SELECT COUNT(*) n FROM management_audit').get().n;
      const entries=db.prepare('SELECT * FROM management_audit ORDER BY created_at DESC,id DESC LIMIT ? OFFSET ?').all(limit,offset).map(row=>{const before=JSON.parse(row.before_fields),after=JSON.parse(row.after_fields),current=rawRow(ctx.app,row.table_name,row.row_key);return {id:row.id,at:row.created_at,actorId:row.actor_id,table:row.table_name,key:row.row_key,reason:row.reason,action:row.action,undoOf:row.undo_of,backupId:row.backup_id,changes:Object.keys(before).map(field=>({field,before:before[field],after:after[field]})),canUndo:row.action==='edit'&&!!current&&rowVersion(current)===row.after_hash};});
      return send(res,{shopId:ctx.shop.id,total,offset,limit,entries});
    }
    if(path==='/api/admin/database/undo-preview'&&req.method==='POST'){
      const body=await input(req),ctx=await context(req,body.shopId);idle(ctx.app);const audit=ctx.app.store.db.prepare('SELECT * FROM management_audit WHERE id=?').get(String(body.auditId||''));if(!audit||audit.action!=='edit')throw fail('此记录不能撤销。',409);
      const row=rawRow(ctx.app,audit.table_name,audit.row_key);if(!row||rowVersion(row)!==audit.after_hash)throw fail('数据已在修改后再次变化，不能撤销覆盖。',409);
      if(!/^[0-9a-f-]{36}$/.test(audit.backup_id))throw fail('修改前备份标识无效，不能撤销。',409);
      const root=realpathSync(join(dataDir,'management-backups')),file=realpathSync(join(root,audit.backup_id,'ledger.sqlite')),rel=relative(root,file);
      if(!rel||rel.startsWith('..')||isAbsolute(rel))throw fail('备份位置无效，不能撤销。',409);
      const backupDb=new DatabaseSync(file,{readOnly:true});let original;
      try{const where=selector(audit.table_name,audit.row_key);original=backupDb.prepare(`SELECT * FROM ${audit.table_name} WHERE mode='live' AND ${where.sql}`).get(...where.values);}
      finally{backupDb.close();}
      if(!original||rowVersion(original)!==audit.before_hash)throw fail('修改前备份与日志不符，不能撤销。',409);
      const before=sanitizedValue(audit.table_name,JSON.parse(row.value),row),after=sanitizedValue(audit.table_name,JSON.parse(original.value),original),fields=Object.keys(JSON.parse(audit.before_fields));
      const changed={value:JSON.parse(original.value),before,after,diff:fields.map(field=>({field,before:before[field]??null,after:after[field]??null}))};
      return send(res,preview(ctx,audit.table_name,audit.row_key,row,changed,reason(body.reason),'undo',audit.id));
    }
    throw fail('未找到数据库管理接口。',404);
  }};
}
