import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../src/store.mjs';
import {clearWbPartialFinanceRange,recoverWbFinancePages} from '../src/wb-partial-finance.mjs';

const now=Date.parse('2026-11-28T10:00:00Z'),tokenHash='fixture-identity',from='2026-11-01',to='2026-11-28';
const raw=(rrdId,date=from)=>({rrdId,reportId:44,rrDate:date,currency:'cny',docTypeName:'销售',sellerOperName:'销售',srid:'order-'+rrdId,
  orderDt:date+'T10:00:00',quantity:1,nmId:123,forPay:'90.00',retailAmount:'100.00',vw:'10.00',vwNds:'0',acquiringFee:'0',deliveryService:'0'});
const window=(pages,cursor)=>({from,to,pages,cursor,period:'weekly',complete:false,createdAt:now-1000});
const rejected=(rows,patch={})=>({version:1,tokenHash,from,to,receivedAt:new Date(now-500).toISOString(),cursor:0,page:1,
  endpoint:'/api/finance/v1/sales-reports/detailed',errorCode:'CURRENCY_ERROR',response:rows,...patch});
function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'wb-partial-finance-')),store=new Store(dir);
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  store.set('wbFinanceTask',{version:1,tokenHash,from,to,startedAt:now-2000});
  store.set('wbFinanceCheckpoints',{version:1,tokenHash,windows:[]});
  return store;
}
const recover=store=>recoverWbFinancePages(store,{tokenHash,now});

test('CNY rejected page and preceding verified pages are atomically recoverable and idempotent',t=>{
  const store=fixture(t),newer='2026-11-15';
  store.set('settings',{rubPerCny:13});
  store.set('wbFinanceCheckpoints',{version:1,tokenHash,windows:[{...window([[raw(10)]],10),financeFx:{rubPerCny:12,fxSource:'configured'}}]});
  const evidence=rejected([raw(20,newer)],{cursor:10,page:2});
  store.set('wbFinanceRejectedPage',evidence);
  store.saveOrders('live',[{postingNumber:'order-10',orderDate:from,orderDateSource:'statistics',status:'completed',products:[]}]);
  const first=recover(store);
  assert.ok(first.ok,first.error);assert.equal(first.partial.tokenHash,tokenHash);
  assert.equal(first.partial.rowCount,2);assert.equal(first.partial.pages,2);assert.equal(first.partial.entryCount,first.entryCount);
  assert.equal(first.orderCount,1);assert.equal(store.orders('live').find(o=>o.postingNumber==='order-10').status,'completed');
  assert.ok(store.entries('live').every(e=>e.originalCurrency==='CNY'&&e.rubPerCny===12));
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM raw_sync').get().n,0);
  assert.equal(store.get('lastSync'),null);assert.deepEqual(store.get('wbFinanceRejectedPage'),evidence);
  const pages=store.db.prepare('SELECT payload FROM wb_partial_finance_pages').all().map(r=>JSON.parse(r.payload));
  assert.deepEqual(pages.map(p=>[p.page,p.rrdId,p.source]),[[1,0,'verified_checkpoint'],[2,10,'currency_revalidated']]);
  store.set('settings',{rubPerCny:14});
  assert.equal(recover(store).changed,false);assert.equal(store.get('dataRevision'),1);
  assert.equal(clearWbPartialFinanceRange(store,{from,to:from}),true);assert.equal(store.get('wbPartialFinance').rowCount,1);
  assert.equal(clearWbPartialFinanceRange(store,{from:newer,to:newer}),true);assert.equal(store.get('wbPartialFinance'),null);
  store.set('wbFinanceTask',null);
  assert.equal(recover(store).partial,null);assert.equal(store.db.prepare('SELECT COUNT(*) n FROM wb_partial_finance_pages').get().n,2);
});

test('wrong identity, unlinked, superseded and expired rejected pages do not create ledger entries',t=>{
  const store=fixture(t),valid=rejected([raw(10)]);
  for(const bad of [{tokenHash:'other'},{page:2},{cursor:10},{from:'2026-11-02'},{receivedAt:new Date(now-15*86400000).toISOString()},
    {response:[{...raw(10),currency:'USD'}]},{errorCode:'MONEY_ERROR'},{endpoint:'/other'}]){
    store.set('wbFinanceRejectedPage',{...valid,...bad});
    assert.equal(recover(store).changed,false);
  }
  store.set('wbFinanceRejectedPage',valid);
  store.set('lastSync',{from,to,at:new Date(now).toISOString()});
  assert.equal(recover(store).changed,false);assert.equal(store.entries('live').length,0);
  store.set('wbFinanceTask',null);store.set('lastSync',null);assert.equal(recover(store).changed,false);
});

test('malformed cursors, incompatible rows and orphan quantity overrides roll back new rows and partial status',t=>{
  const store=fixture(t),pages=[[raw(10),raw(20)]];
  store.set('wbFinanceCheckpoints',{version:1,tokenHash,windows:[window(pages,19)]});
  assert.equal(recover(store).ok,false);assert.equal(store.entries('live').length,0);
  store.set('wbFinanceCheckpoints',{version:1,tokenHash,windows:[window(pages,20)]});
  store.set('quantityOverrides',{'wb:20:retailAmount':2});
  assert.equal(recover(store).ok,false);assert.equal(store.entries('live').length,0);
  assert.equal(store.get('quantityOverrides')['wb:20:retailAmount'],2);
  store.set('quantityOverrides',{});
  store.db.prepare("INSERT INTO entries VALUES ('live',?,?,?)").run('wb:20:retailAmount',from,JSON.stringify({id:'wb:20:retailAmount',amount:'1'}));
  assert.equal(recover(store).ok,false);assert.equal(store.entries('live').length,1);
  assert.equal(store.get('dataRevision'),null);assert.equal(store.get('wbPartialFinance'),null);
});
