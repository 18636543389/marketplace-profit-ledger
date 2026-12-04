import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import http from 'node:http';
import {gunzipSync} from 'node:zlib';
import {createApp} from '../src/server.mjs';
import {summarizeReport} from '../src/report-response.mjs';

test('summary preserves every calculated field without copying financial lines or fee components',()=>{
 const input={summary:{profit:123},trend:[{date:'2026-10-01',sales:100}],orders:[{postingNumber:'1001',netAccrual:90,items:[{sku:'sku',quantity:2}],entries:[{amount:100},{amount:-10}],financeSnapshot:{cashRevenue:100,netServiceFees:10,serviceComponents:[{amount:10}]}}]};
 const before=structuredClone(input),small=summarizeReport(input);
 assert.deepEqual(input,before);assert.deepEqual(small.summary,input.summary);assert.deepEqual(small.trend,input.trend);
 assert.equal(small.orders[0].entryCount,2);assert.equal(small.orders[0].entries,undefined);assert.equal(small.orders[0].financeSnapshot.serviceComponents,undefined);assert.equal(small.orders[0].financeSnapshot.serviceComponentCount,1);
 assert.equal(small.orders[0].netAccrual,90);assert.equal(small.orders[0].financeSnapshot.cashRevenue,100);assert.deepEqual(small.orders[0].items,input.orders[0].items);
});

test('annual Yandex finance requests immediately return a job and preserve original accounting records on a network failure',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'ledger-year-guard-'));let release;const pending=new Promise(resolve=>{release=resolve;});
 const app=await createApp({dataDir:dir,platform:'yandex',initialKey:'test-only',clientFactory:()=>({syncRange:async({reportCheckpoint})=>{
   reportCheckpoint.save('fixture-report','only-report-id');await pending;throw new Error('offline');
 }})});
 t.after(async()=>{await app.close();await rm(dir,{recursive:true,force:true});});
 app.store.set('settings',{businessId:'10',campaignId:'20'});app.store.set('mode','live');
 app.store.replaceRange('live','2026-10-01','2026-10-01',[{id:'unchanged',date:'2026-10-01',amount:'10.00',currency:'RUB',category:'sale',sku:'sku',postingNumber:'1',quantity:1}]);
 const before=app.store.entries('live'),to=new Date().toLocaleDateString('sv-SE',{timeZone:'Europe/Moscow'}),from=new Date(Date.parse(to)-364*86400000).toISOString().slice(0,10);
 const result=await app.startFinanceSync({from,to});assert.equal(result.accepted,true);assert.equal(app.runtime().sync.running,true);
 release();assert.equal((await result.job).fetchSucceeded,false);
 assert.equal(app.store.get('yandexFinanceReportIds').reports['fixture-report'],'only-report-id');
 assert.equal(app.runtime().sync.running,false);assert.deepEqual(app.store.entries('live'),before);assert.equal(app.store.get('lastSync'),null);
});

test('annual summary is small and compressed while order detail keeps exact lines and filter boundaries',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'ledger-compact-report-')),app=await createApp({dataDir:dir,platform:'yandex'});
 t.after(async()=>{await app.close();await rm(dir,{recursive:true,force:true});});
 const entries=Array.from({length:1000},(_,i)=>({id:'line-'+i,date:'2026-10-01',postingNumber:String(1000+Math.floor(i/10)),sku:'sku',category:i%10?'commission':'sale',amount:i%10?'-1.00':'100.00',quantity:i%10?null:1,currency:'RUB',rawType:'test '+('data '.repeat(100))}));
 const orders=Array.from({length:100},(_,i)=>({postingNumber:String(1000+i),orderDate:'2026-10-01',orderAt:'2026-10-01T09:00:00Z',orderDateSource:'yandex.creationDate',deliverySchema:'YANDEX',status:'DELIVERED',products:[{sku:'sku',quantity:1}]}));
 app.store.replaceRange('live','2026-10-01','2026-10-01',entries);app.store.saveOrders('live',orders);app.store.set('mode','live');
 await new Promise(r=>app.server.listen(0,'127.0.0.1',r));
 const call=path=>new Promise((resolve,reject)=>{http.get({host:'127.0.0.1',port:app.server.address().port,path,headers:{'Accept-Encoding':'gzip'}},res=>{const chunks=[];res.on('data',b=>chunks.push(b));res.on('end',()=>{const raw=Buffer.concat(chunks),body=JSON.parse((res.headers['content-encoding']==='gzip'?gunzipSync(raw):raw).toString());resolve({status:res.statusCode,headers:res.headers,raw,body});});}).on('error',reject);});
 const query='from=2025-11-26&to=2026-11-25&dateBasis=order';
 const full=await call('/api/report?'+query),small=await call('/api/report?'+query+'&detail=summary');
 assert.equal(small.status,200);assert.equal(small.headers['content-encoding'],'gzip');assert.equal(small.headers.vary,'Accept-Encoding');assert.deepEqual(small.body.summary,full.body.summary);assert.deepEqual(small.body.trend,full.body.trend);
 assert.equal(small.body.orders.length,100);assert.equal(small.body.orders[0].entries,undefined);assert.equal(small.body.orders[0].entryCount,10);
 assert.ok(JSON.stringify(small.body).length<JSON.stringify(full.body).length/3);assert.ok(small.raw.length<JSON.stringify(small.body).length/4);
 const detail=await call('/api/order-detail?'+query+'&postingNumber=1000');assert.equal(detail.status,200);const original=full.body.orders.find(x=>x.postingNumber==='1000');assert.deepEqual({...detail.body.order,entries:original.entries},original);for(const [index,entry]of original.entries.entries())assert.deepEqual(Object.fromEntries(Object.keys(entry).map(key=>[key,detail.body.order.entries[index][key]])),entry);assert.ok(detail.body.order.entries.every(entry=>entry.explanation&&entry.directionLabel));
 assert.equal((await call('/api/order-detail?from=2026-11-01&to=2026-11-25&dateBasis=order&postingNumber=1000')).status,404);
 assert.equal((await call('/api/order-detail?'+query+'&postingNumber=missing')).status,404);
 assert.equal((await call('/api/report?'+query+'&detail=invalid')).status,400);
});

test('pending order estimates survive summary and detail JSON without becoming actual ledger entries',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'ledger-order-estimate-')),app=await createApp({dataDir:dir,platform:'ozon'});
 t.after(async()=>{await app.close();await rm(dir,{recursive:true,force:true});});
 const history=['h1','h2','h3'].flatMap(postingNumber=>[
  {id:postingNumber+' sale',date:'2026-11-09',postingNumber,sku:'A',quantity:1,category:'sale',amount:'100.00',currency:'RUB'},
  {id:postingNumber+' commission',date:'2026-11-09',postingNumber,category:'commission',amount:'-10.00',currency:'RUB'},
  {id:postingNumber+' logistics',date:'2026-11-09',postingNumber,category:'logistics',amount:'-3.00',currency:'RUB'},
 ]);
 app.store.replaceRange('live','2026-11-09','2026-11-09',history.map(row=>({...row,deliverySchema:'FBS'})));
 app.store.saveOrders('live',[{postingNumber:'future',orderDate:'2026-11-12',orderAt:'2026-11-12T08:00:00Z',orderDateSource:'ozon.created_at',deliverySchema:'FBS',status:'processing',products:[{sku:'A',quantity:2,orderSales:'200.00'}]}]);
 app.store.set('mode','live');await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
 const get=async path=>{const response=await fetch('http://127.0.0.1:'+app.server.address().port+path);assert.equal(response.status,200);return response.json();};
 const query='from=2026-11-12&to=2026-11-12&dateBasis=order';
 const full=await get('/api/report?'+query),summary=await get('/api/report?'+query+'&detail=summary'),detail=await get('/api/order-detail?'+query+'&postingNumber=future');
 assert.deepEqual(summary.orders[0].estimate,full.orders[0].estimate);const {audit,...detailEstimate}=detail.order.estimate;assert.deepEqual(detailEstimate,full.orders[0].estimate);assert.equal(audit.products[0].model.deliverySchema,'FBS');assert.equal(audit.combined.profit,detail.order.estimate.profit);assert.equal(full.orders[0].estimate.audit,undefined);
 assert.equal(detail.order.estimate.available,true);assert.equal(detail.order.estimate.profit,174);assert.equal(detail.order.estimate.missingCostSkuCount,1);
 assert.equal(detail.order.profit,null);assert.equal(detail.order.netAccrual,null);assert.deepEqual(detail.order.entries,[]);assert.equal(summary.orders[0].entryCount,0);assert.equal(summary.orders[0].entries,undefined);
 assert.equal(full.summary.provisionalProfit,null);assert.equal(app.store.entries('live').length,history.length);
});
