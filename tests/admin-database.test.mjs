import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/store.mjs';
import { createAdminDatabase } from '../src/admin-database.mjs';
import { createHub } from '../src/hub.mjs';
import { calculatePricing } from '../src/pricing.mjs';

const adminCookie='ledger_admin_session='+'A'.repeat(43);
const entry={id:'entry-one',date:'2026-11-26',postingNumber:'order-one',sku:'sku-one',category:'sale',amount:100,quantity:1,currency:'RUB',raw:{buyer:'PRIVATE-BUYER',token:'PRIVATE-TOKEN'},buyerPhone:'PRIVATE-PHONE'};
function fixture(t){
  const directory=mkdtempSync(join(tmpdir(),'admin-database-')),store=new Store(directory),other=new Store(join(directory,'second'));
  let timestamp=Date.parse('2026-11-26T00:00:00Z'),running=false;
  store.replaceRange('live','2026-11-26','2026-11-26',[entry]);store.set('encryptedApiKey','PRIVATE-CREDENTIAL');
  store.cost('live',{sku:'sku-one',unitCost:'1.123456',currency:'CNY',effectiveFrom:'2026-01-01'});
  store.saveOrders('live',[{postingNumber:'order-one',orderDate:'2026-11-25',orderAt:null,orderDateSource:'source.date-only',status:'DELIVERED',products:[{sku:'sku-one',quantity:1,buyer:'PRIVATE-BUYER'}]}]);
  const apps={default:{store,runtime:()=>({sync:{running},orderSync:{running:false}})},second:{store:other,runtime:()=>({sync:{running:false},orderSync:{running:false}})}};
  const auth={requireAdmin(req){if(!req.headers.cookie?.startsWith('ledger_admin_session='))throw Object.assign(Error('admin required'),{status:401});return {id:'admin-one'};},adminUsers(){return [{id:'admin-one',role:'parent'}];}};
  const router=createAdminDatabase({auth,rows:()=>[{id:'default',name:'One',platform:'ozon'},{id:'second',name:'Two',platform:'wb'}],getApp:async shop=>apps[shop.id],dataDir:directory,now:()=>timestamp,tokenTtlMs:1000});
  async function call(path,body,options={}){const req=Readable.from(body===undefined?[]:[Buffer.from(JSON.stringify(body))]);req.headers={cookie:options.cookie??adminCookie};req.method=body===undefined?'GET':'POST';let value;
    const res={writeHead(){},end(raw){value=JSON.parse(raw);}};await router.handle(req,res,new URL('http://localhost'+path));return value;}
  const row=async(table='entries',shopId='default')=>(await call('/api/admin/database/rows?'+new URLSearchParams({shopId,table}))).rows[0];
  async function preview(changes,{table='entries',shopId='default',reason='verified correction'}={}){const r=await row(table,shopId);return call('/api/admin/database/preview',{shopId,table,key:r.key,version:r.version,changes,reason});}
  t.after(()=>{store.close();other.close();rmSync(directory,{recursive:true,force:true});});
  return {directory,store,other,call,row,preview,advance(ms){timestamp+=ms;},running(value){running=value;}};
}

test('database editor hides credentials/raw buyer fields, restricts fields and binds previews to shop/session/expiry',async t=>{
  const f=fixture(t);
  await assert.rejects(f.call('/api/admin/database',undefined,{cookie:'ledger_session=ordinary'}),{status:401});
  const catalog=await f.call('/api/admin/database');assert.equal(catalog.tables.length,4);
  const r=await f.row();assert.ok(!JSON.stringify(r).includes('PRIVATE-'));
  await assert.rejects(f.call('/api/admin/database/rows?shopId=default&table=settings'),{status:400});
  await assert.rejects(f.call('/api/admin/database/rows?shopId=missing&table=entries'),{status:404});
  assert.equal((await f.call('/api/admin/database/rows?shopId=default&table=entries&q=PRIVATE-TOKEN')).total,0);
  for(const changes of [{id:'changed'},{amount:'1.234'},{date:'2026-02-30'},{quantity:1.5},{category:'SQL'},{amount:-1}])await assert.rejects(f.preview(changes),{status:400});
  const p=await f.preview({amount:120});
  await assert.rejects(f.call('/api/admin/database/apply',{token:p.token,confirm:true},{cookie:'ledger_admin_session='+'B'.repeat(43)}),{status:409});
  await assert.rejects(f.call('/api/admin/database/apply',{token:p.token,confirm:true,shopId:'second'}),{status:400});
  f.advance(1001);await assert.rejects(f.call('/api/admin/database/apply',{token:p.token,confirm:true}),{status:409});
  f.running(true);await assert.rejects(f.preview({amount:120}),{status:409});
  assert.equal(f.store.entries('live')[0].amount,100);assert.deepEqual(f.other.entries('live'),[]);
});

test('apply backs up first, atomically audits/revises, rejects concurrent changes and safely undoes without losing hidden fields',async t=>{
  const f=fixture(t),p=await f.preview({amount:120,quantity:2});
  const applied=await f.call('/api/admin/database/apply',{token:p.token,confirm:true});assert.equal(applied.row.values.amount,120);assert.equal(applied.revision,1);
  const db=new DatabaseSync(join(f.directory,'management-backups',applied.backupId,'ledger.sqlite'),{readOnly:true});
  try{assert.equal(JSON.parse(db.prepare("SELECT value FROM entries WHERE id='entry-one'").get().value).amount,100);}finally{db.close();}
  let audit=await f.call('/api/admin/database/audit?shopId=default');assert.equal(audit.entries.length,1);assert.equal(audit.entries[0].canUndo,true);assert.ok(!JSON.stringify(audit).includes('PRIVATE-'));
  assert.equal(f.store.entries('live')[0].manualCorrection.actorId,'admin-one');
  const undo=await f.call('/api/admin/database/undo-preview',{shopId:'default',auditId:applied.auditId,reason:'restore verified original'});
  await f.call('/api/admin/database/apply',{token:undo.token,confirm:true});assert.deepEqual(f.store.entries('live'),[entry]);assert.equal(f.store.get('dataRevision'),2);
  audit=await f.call('/api/admin/database/audit?shopId=default');assert.equal(audit.entries.length,2);assert.equal(audit.entries.some(row=>row.action==='undo'),true);
  const restarted=new Store(f.directory);try{assert.deepEqual(restarted.entries('live'),[entry]);assert.equal(restarted.db.prepare('SELECT COUNT(*) n FROM management_audit').get().n,2);}finally{restarted.close();}
  const again=await f.preview({amount:130});
  f.store.db.prepare("UPDATE entries SET value=? WHERE id='entry-one'").run(JSON.stringify({...entry,amount:140}));
  await assert.rejects(f.call('/api/admin/database/apply',{token:again.token,confirm:true}),{status:409});assert.equal(f.store.entries('live')[0].amount,140);
  const reopened=new DatabaseSync(join(f.directory,'ledger.sqlite'),{readOnly:true});try{assert.equal(reopened.prepare('SELECT COUNT(*) n FROM management_audit').get().n,2);}finally{reopened.close();}
  assert.equal(readdirSync(join(f.directory,'management-backups')).length,2);
});

test('failed backup aborts the edit and undo refuses to overwrite a subsequently changed record',async t=>{
  const f=fixture(t),p=await f.preview({amount:120});
  writeFileSync(join(f.directory,'management-backups'),'not a directory');
  await assert.rejects(f.call('/api/admin/database/apply',{token:p.token,confirm:true}));
  assert.equal(f.store.entries('live')[0].amount,100);assert.equal(f.store.db.prepare('SELECT COUNT(*) n FROM management_audit').get().n,0);
  rmSync(join(f.directory,'management-backups'));
  const applied=await f.call('/api/admin/database/apply',{token:p.token,confirm:true});
  f.store.db.prepare("UPDATE entries SET value=? WHERE id='entry-one'").run(JSON.stringify({...entry,amount:200}));
  await assert.rejects(f.call('/api/admin/database/undo-preview',{shopId:'default',auditId:applied.auditId,reason:'cannot overwrite newer data'}),{status:409});
  assert.equal(f.store.entries('live')[0].amount,200);
});

test('undo preserves date-only order metadata, legacy pricing mode and original high-precision cost',async t=>{
  const f=fixture(t);
  const originalOrder=f.store.orders('live')[0],originalCost=f.store.costs('live')[0];
  const legacy=calculatePricing({platform:'ozon',category:'fixture',fulfillment:'FBS',commissionPercent:10,targetMarginPercent:20,productCost:10,costCurrency:'RUB'});
  f.store.savePricingPlan('live',null,legacy,'2026-01-01T00:00:00Z');
  for(const [table,changes]of [['order_meta',{orderAt:'2026-11-26T00:30:00+08:00'}],['costs',{unitCost:'2.34'}],['pricing_plans',{targetProfitAmount:'50'}]]){
    const p=await f.preview(changes,{table}),done=await f.call('/api/admin/database/apply',{token:p.token,confirm:true});
    if(table==='order_meta')assert.equal(done.row.values.orderDate,'2026-11-25');
    const undo=await f.call('/api/admin/database/undo-preview',{shopId:'default',auditId:done.auditId,reason:'return exact original'});
    await f.call('/api/admin/database/apply',{token:undo.token,confirm:true});
  }
  assert.deepEqual(f.store.orders('live'),[originalOrder]);assert.deepEqual(f.store.costs('live'),[originalCost]);
  const plan=f.store.pricingPlans('live')[0];assert.deepEqual(plan.input,legacy.input);assert.deepEqual(plan.result,legacy.result);
});

test('hub database routes require independent admin login and CSRF guard',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'admin-database-http-')),hub=await createHub({dataDir:directory});
  await new Promise(done=>hub.server.listen(0,'127.0.0.1',done));t.after(async()=>{await hub.close();rmSync(directory,{recursive:true,force:true});});
  async function call(path,body,cookie,guard=true){return new Promise((resolve,reject)=>{const req=http.request({hostname:'127.0.0.1',port:hub.server.address().port,path,method:body===undefined?'GET':'POST',headers:{...(guard?{'X-Ozon-Local':'1'}:{}),...(cookie?{Cookie:cookie}:{}),'Content-Type':'application/json'}},res=>{let raw='';res.on('data',chunk=>raw+=chunk);res.on('end',()=>resolve({status:res.statusCode,data:JSON.parse(raw),cookie:res.headers['set-cookie']?.[0]?.split(';')[0]}));});req.on('error',reject);req.end(body===undefined?undefined:JSON.stringify(body));});}
  const password='fixture-database-admin-password';
  const registration=await call('/api/auth/register',{username:'db-admin',password});assert.equal(registration.status,201);
  assert.equal((await call('/api/admin/database',undefined,registration.cookie)).status,401);
  const login=await call('/api/admin/auth/login',{username:'db-admin',password});assert.equal(login.status,200);
  assert.equal((await call('/api/admin/database',undefined,login.cookie)).status,200);
  assert.equal((await call('/api/admin/database/preview',{shopId:'default'},login.cookie,false)).status,403);
  assert.equal((await call('/api/admin/database/rows?shopId=default&table=auth.sqlite',undefined,login.cookie)).status,400);
});
