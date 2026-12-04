import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Store} from '../src/store.mjs';
import {readOfficialRankings} from '../src/rankings.mjs';
import {recordOzonStoreRankObservation} from '../src/ozon-store-rankings.mjs';

const shop={id:'store-one',platform:'ozon',name:'Sample'};
const dates={from:'2026-10-01',to:'2026-11-30'};
const observation={shopId:shop.id,clientId:'12345',sellerName:'Seller',category:'Category',from:'2026-10-29',to:'2026-11-25',rank:21,sellersCount:1040,sourceUrl:'https://seller.ozonru.cn/app/analytics/what-to-sell/competitive-position',observedAt:'2026-11-26T07:45:00Z'};
function database(t){
  const dir=mkdtempSync(join(tmpdir(),'ozon-store-rank-')),store=new Store(dir);
  store.set('settings',{platform:'ozon',clientId:observation.clientId});
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  return store;
}
test('official observations upsert by period and category, retain source data, and never fill intervening days',t=>{
  const store=database(t),write=(extra={})=>recordOzonStoreRankObservation(store,shop,{...observation,...extra});
  assert.deepEqual(write(),{status:'recorded'});
  assert.deepEqual(write(),{status:'unchanged'});
  assert.throws(()=>write({rank:20}),/冲突/);
  assert.deepEqual(write({observedAt:'2026-11-26T07:40:00Z',rank:22}),{status:'stale'});
  assert.deepEqual(write({observedAt:'2026-11-26T08:00:00Z',rank:20}),{status:'recorded'});
  write({from:'2026-10-28',to:'2026-11-24',rank:22});
  write({from:'2026-11-19',rank:8});
  write({category:'Second category',rank:99});
  const result=readOfficialRankings(store,shop,dates);
  assert.equal(result.available,true);
  assert.equal(result.updatedAt,'2026-11-26T08:00:00.000Z');
  assert.deepEqual(result.series,[]);
  assert.equal(result.storeSeries.length,3);
  const series=result.storeSeries.find(item=>item.category==='Category'&&item.periodDays===28);
  assert.equal(series.historyKind,'official-period-observations');
  assert.deepEqual(series.points.map(p=>[p.date,p.rank]),[['2026-11-24',22],['2026-11-25',20]]);
  assert.equal(series.points[1].sellersCount,1040);
  assert.deepEqual(series.points[1].sourcePeriod,{from:'2026-10-29',to:'2026-11-25'});
  assert.deepEqual(readOfficialRankings(store,shop,{from:'2026-11-01',to:'2026-11-15'}).storeSeries,[]);
});
test('store, bound vendor identity and provenance are enforced separately from user-editable ledger data',t=>{
  const store=database(t);
  const write=(extra={},target=shop)=>recordOzonStoreRankObservation(store,target,{...observation,...extra});
  write();
  const otherShop={...shop,id:'store-two'};
  for(const bad of [{shopId:otherShop.id},{clientId:'23456'},{rank:1041},{sellersCount:0},{from:'2026-02-30'},{observedAt:'2026-11-20T06:00:00Z'},{sourceUrl:'https://seller.ozon.ru.example.org/app/analytics/what-to-sell/competitive-position'},{sourceUrl:'https://seller.ozon.ru/app/analytics/what-to-sell/ozon-bestsellers'}]){
    assert.throws(()=>write(bad));
  }
  assert.deepEqual(readOfficialRankings(store,otherShop,dates).storeSeries,[]);
  assert.throws(()=>write({},otherShop),/店铺标识/);
  store.set('settings',{platform:'ozon',clientId:'23456'});
  assert.deepEqual(readOfficialRankings(store,shop,dates).storeSeries,[]);
  assert.throws(()=>write(),/Client-Id/);
  write({clientId:'23456',rank:6});
  assert.equal(readOfficialRankings(store,shop,dates).storeSeries[0].points[0].rank,6);
  store.set('settings',{platform:'ozon',clientId:observation.clientId});
  assert.equal(readOfficialRankings(store,shop,dates).storeSeries[0].points[0].rank,21);
  assert.equal(readOfficialRankings(store,{...shop,platform:'wb'},dates).storeSeries.length,0);
});
