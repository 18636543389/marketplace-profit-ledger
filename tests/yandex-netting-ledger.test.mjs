import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../src/store.mjs';
import {normalizePaymentRegister} from '../src/yandex-payment-register.mjs';
import {buildYandexNettingLedger} from '../src/yandex-netting-ledger.mjs';

const scope={businessId:'10',campaignId:'20',from:'2026-09-01',to:'2026-09-30'};
const observedAt='2026-10-01T17:30:00Z',date='2026-09-14';
const coverage=[{source:'orders',status:'ACCESS_DENIED',from:scope.from,to:scope.to,observedAt}];
const raw=(id,patch={})=>({transactionId:id,businessId:'10',partnerId:'20',transactionDate:date,orderCreationDate:'2026-09-10',
  orderId:'5003',shopSku:'battery',transactionType:'Начисление',transactionSource:'Платеж покупателя',transactionSum:'11.45',
  paymentStatus:'Переведен по графику выплат',bankOrderDate:'2026-09-17',bankOrderId:'3',...patch});
const normalize=rows=>normalizePaymentRegister(rows,{...scope,observedAt,businessCurrency:'CNY',rubPerCny:10});

test('historical verified seller-currency buyer payment and refund reach normal ledger, counts and spreadsheet; late authoritative order supersedes only its direction',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'yandex-netting-test-')),s=new Store(dir);
  t.after(async()=>{s.close();await rm(dir,{recursive:true});});
  s.set('settings',{platform:'yandex',businessId:scope.businessId,campaignId:scope.campaignId});
  s.set('financeSource',{reportCoverage:coverage});
  const records=normalize([raw('12345'),raw('12346',{transactionType:'Возврат',transactionSource:'Возврат платежа покупателя',transactionSum:'-2.50'})]);
  s.replacePaymentRegister('live',records);
  assert.equal(s.entries('live').length,2);
  assert.equal(s.ledgerCounts('live').entryCount,2);
  assert.equal(s.ledgerCounts('live').orderCount,1);
  assert.equal(s.accountingOrders('live',s.entries('live'))[0].orderDate,'2026-09-10');
  assert.equal(s.businessBackup().entries.length,2);
  const add=s.entries('live').find(e=>e.category==='sale');
  assert.deepEqual([add.date,add.bankOrderDate,add.originalAmount,add.amount,add.quantity],[date,'2026-09-17','11.45','114.50',null]);
  assert.equal(s.rawEntries('live').length,0);
  const historic='2026-08-31';
  s.replaceRange('live',historic,historic,[{id:'yandex-order-payment:original',postingNumber:'5003',sku:'battery',date:historic,
    financeSource:'united-orders-payment',sourceField:'buyerPaymentAmount',currency:'RUB',category:'sale',amount:'114.50'}]);
  assert.deepEqual(s.entries('live').map(e=>e.category).sort(),['refund','sale']);
  assert.equal(s.entries('live').find(e=>e.category==='sale').date,historic);
  s.set('financeSource',{reportCoverage:[{...coverage[0],status:'DONE'}]});
  assert.equal(s.entries('live').length,1);
});

test('future transfers, unconfirmed dates or amounts, service fees, buyer-only figures and conflicting repeated IDs never enter the ledger',()=>{
  const sample=normalize([raw('100'),raw('200',{paymentStatus:'Будет переведен по графику выплат',bankOrderDate:null}),
    raw('300',{transactionSum:undefined,buyerAmount:50,buyerCurrency:'RUB'}),raw('400',{transactionSource:'Услуги Маркета'}),
    raw('500',{transactionType:'unknown'}),raw('600',{transactionSum:undefined})]);
  const candidates=[...sample,{...sample[0],id:'ypr:'+'a'.repeat(64),rawType:'应计金额'},
    {...sample[0],id:'ypr:'+'b'.repeat(64),transactionId:'900',rubPerCny:12}];
  const result=buildYandexNettingLedger({...scope,paymentRegister:candidates,reportCoverage:coverage});
  assert.deepEqual(result.entries,[]);
  assert.deepEqual(buildYandexNettingLedger({...scope,paymentRegister:sample,reportCoverage:[]}).entries,[]);
  assert.equal(buildYandexNettingLedger({...scope,paymentRegister:sample,reportCoverage:coverage}).entries.length,1);
});

test('actual RUB bank lines without individual transaction IDs can be projected separately by document, order, SKU, seller amount and direction',()=>{
  const item=patch=>raw('',{transactionSource:'Платёж покупателя',...patch});
  const rows=[
    item({transactionSum:'145.36'}),item({transactionSum:'128.33'}),item({transactionSum:'145.36',orderId:'7004'}),
    item({transactionSum:'145.36',shopSku:'AAA'}),item({transactionSum:'145.36',bankOrderId:'24'}),
    item({transactionSum:'-5.22',transactionType:'Удержание',transactionSource:'Возврат платежа покупателя'}),
    item({bankOrderId:''}),item({shopSku:''}),item({transactionSum:undefined,buyerAmount:200,buyerCurrency:'RUB'}),
  ];
  const run=data=>buildYandexNettingLedger({...scope,paymentRegister:normalizePaymentRegister(data,{...scope,observedAt,businessCurrency:'RUB'}),reportCoverage:coverage});
  const result=run(rows);
  assert.equal(result.entries.length,6);
  assert.equal(new Set(result.entries.map(e=>e.id)).size,6);
  assert.equal(result.entries.every(e=>e.sourceIdMissing&&e.parentId===null&&e.quantity===null&&e.bankOrderId),true);
  assert.equal(result.entries.some(e=>e.originalCurrency==='CNY'),false);
  assert.deepEqual(run(rows.toReversed()).entries.map(e=>e.id).sort(),result.entries.map(e=>e.id).sort());
  const identical=run([rows[0],rows[0]]);
  assert.equal(identical.entries.length,1);assert.equal(identical.unmatchedCount,1);
  const identified=run([rows[0],{...rows[0],transactionId:'actual-id'}]);
  assert.deepEqual(identified.entries.map(e=>e.parentId),['actual-id']);
});
