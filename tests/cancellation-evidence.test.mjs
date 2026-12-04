import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../src/store.mjs';
import {mergeOzonOrderIdentity,ozonAccrualPrices} from '../src/ozon.mjs';
import {isCancelledBeforeShipment,ozonShipmentFields,mergeYandexShipment} from '../src/cancellation.mjs';

const cancelled={status:'cancelled',deliverySchema:'FBS',orderDateSource:'fbs.created_at'};
test('classification requires pre-handover evidence and rejects shipped, returned, and ambiguous orders',()=>{
  const metadata=ozonShipmentFields({status:'cancelled',cancellation:{cancelled_after_ship:false}});
  assert.equal(isCancelledBeforeShipment({...cancelled,...metadata}),true);
  for(const raw of [{cancellation:{}},{cancellation:{cancelled_after_ship:'false'}},{cancellation:{cancelled_after_ship:true}},{cancellation:{cancelled_after_ship:false},delivering_date:'2026-10-05T01:00:00Z'}]){
    assert.equal(isCancelledBeforeShipment({...cancelled,...ozonShipmentFields({status:'cancelled',...raw})}),false);
  }
  assert.equal(isCancelledBeforeShipment(mergeOzonOrderIdentity({status:'delivered'},{...cancelled,...metadata})),false);
  assert.equal(isCancelledBeforeShipment(mergeOzonOrderIdentity({...cancelled,...metadata},{...cancelled})),true);
  const wb=wbStatus=>({...cancelled,orderDateSource:'wb.marketplace.createdAt',marketplaceStatus:{wbStatus,supplierStatus:'new'}});
  assert.equal(isCancelledBeforeShipment(wb('declined_by_client')),true);
  assert.equal(isCancelledBeforeShipment(wb('canceled_by_client')),false);
  const yandex={deliverySchema:'YANDEX',status:'CANCELLED',yandexSubstatus:'USER_NOT_PAID'};
  assert.equal(isCancelledBeforeShipment(yandex),true);
  assert.equal(isCancelledBeforeShipment({...yandex,yandexSubstatus:'USER_CHANGED_MIND'}),false);
  assert.equal(isCancelledBeforeShipment(mergeYandexShipment({status:'DELIVERY'},yandex)),false);
});

async function open(t){
  const dir=await mkdtemp(join(tmpdir(),'ledger-sellable-test-'));
  const store=new Store(dir);
  t.after(async()=>{store.close();await rm(dir,{recursive:true,force:true});});
  return store;
}

test('archived posting flags recover prior cancellation evidence, missing FBO flags stay unknown',async t=>{
  const store=await open(t);
  const postings=['1','2','3'].map(postingNumber=>({...cancelled,postingNumber,orderDate:'2025-01-10'}));
  store.saveOrders('live',postings);
  const pages=[{endpoint:'/v4/posting/fbs/list',response:{postings:[
    {posting_number:'1',status:'cancelled',cancellation:{cancelled_after_ship:false}},
    {posting_number:'2',status:'cancelled',cancellation:{cancelled_after_ship:false}},
    {posting_number:'2',status:'delivering'},
    {posting_number:'3',status:'cancelled',cancellation:{cancel_reason:'buyer cancelled'}},
  ]}}];
  store.db.prepare('INSERT INTO order_sync(created_at,date_from,date_to,complete,coverage,value) VALUES(?,?,?,?,?,?)').run(new Date().toISOString(),'2025-01-10','2025-01-10',1,'{}',JSON.stringify(pages));
  assert.equal(store.backfillOzonCancellationEvidence().updated,2);
  assert.deepEqual(store.orders('live').map(isCancelledBeforeShipment),[true,false,false]);
  assert.equal(store.backfillOzonCancellationEvidence().skipped,true);
});

test('official sellable receipts match original posting and SKU; retries and partial quantities are bounded',async t=>{
  const store=await open(t);
  const order={postingNumber:'O1',status:'returned',orderDate:'2025-01-01',products:[{sku:'a',quantity:2}]};
  store.saveOrders('live',[order]);
  const input={platform:'wb',postingNumber:'O1',sku:'a',quantity:1,date:'2025-01-07',documentId:'DOC-1',actorId:'tester'};
  const first=store.registerRestock('live',input);
  assert.equal(first.created,true);
  assert.equal(store.registerRestock('live',input).created,false);
  assert.throws(()=>store.registerRestock('live',{...input,date:'2025-01-08'}),/已有不同/);
  assert.throws(()=>store.registerRestock('live',{...input,sku:'b'}),/原订单 SKU/);
  assert.throws(()=>store.registerRestock('live',{...input,date:'2024-12-31',documentId:'DOC-2'}),/早于/);
  store.registerRestock('live',{...input,documentId:'DOC-2'});
  assert.throws(()=>store.registerRestock('live',{...input,documentId:'DOC-3'}),/超过/);
  store.saveOrders('live',[{...order,status:'delivered'}]);
  assert.equal(store.orders('live')[0].restockEvents.length,2);
});

test('historical Ozon price evidence uses signed whole-line amounts, strict completeness and original entry identity',async t=>{
  const store=await open(t),cash=amount=>({amount:String(amount),currency:'RUB'});
  const product={sku:15,quantity:4,commission:{sale_amount:cash(1677.72),sale_price:cash(354.28),bonus:cash(1319.88),coinvestment:cash(3.56)}};
  const row={accrual_id:'55',accrued_category:'POSTING',unit_number:'P',posting:{products:[product]}};
  const [[id,prices]]=ozonAccrualPrices(row);
  assert.equal(prices.sellerAmount,1677.72);assert.equal(prices.buyerAmount,354.28);assert.equal(prices.subsidyAmount,1323.44);
  const page={endpoint:'/v1/finance/accrual/by-day',response:{accruals:[row]}};
  store.replaceRange('live','2025-01-01','2025-01-01',[{id,amount:'1677.72',postingNumber:'P',date:'2025-01-01'}],[{source:'automatic',rawResponses:[page]}]);
  assert.equal(store.backfillOzonPrices().updated,1);
  assert.deepEqual(store.entries('live')[0].ozonPricing,prices);
  assert.equal(store.backfillOzonPrices().skipped,true);
  for(const item of Object.values(product.commission))item.amount=String(-Number(item.amount));
  const refund=[...ozonAccrualPrices(row).values()][0];assert.equal(refund.buyerAmount,-354.28);assert.equal(refund.subsidyAmount,-1323.44);
  delete product.commission.coinvestment;assert.equal([...ozonAccrualPrices(row).values()][0].subsidyAmount,null);
});
