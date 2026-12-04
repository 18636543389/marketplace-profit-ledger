import test from 'node:test';
import assert from 'node:assert/strict';
import {buildReport} from '../src/accounting.mjs';
import {projectOrderDate} from '../src/order-calendar.mjs';

const date='2026-11-26',next='2026-11-27',product={sku:'A',quantity:1,orderSales:'100'};
const order=(id,orderAt,day=date)=>({postingNumber:id,orderDate:day,orderAt,products:[product]});
const e=(id,postingNumber,category,amount,when)=>({id,postingNumber,category,amount,date:when,currency:'RUB',sku:'A',quantity:category==='sale'?1:null});
const orders=[order('before','2026-11-26T15:59:59Z'),order('after','2026-11-26T16:00:00Z'),order('date-only',null,next)];
const entries=[e('sale','after','sale',100,next),e('day fee','','other',-12,date)];
test('Ozon view calendar moves orders across midnight while source date controls inventory cost and store fees retain booking dates',()=>{
  const input={platform:'ozon',dateBasis:'order',orders,entries,costs:[
    {sku:'A',effectiveFrom:date,unitCost:10,currency:'RUB'},{sku:'A',effectiveFrom:next,unitCost:99,currency:'RUB'}]};
  const sh=buildReport({...input,from:next,to:next,orderTimeZone:'Asia/Shanghai'});
  assert.equal(sh.summary.orderCount,2);assert.equal(sh.summary.orderTimeZoneFallbackCount,1);assert.equal(sh.orderTimeZone,'Asia/Shanghai');
  const shifted=sh.orders.find(o=>o.postingNumber==='after');assert.equal(shifted.orderDate,next);assert.equal(shifted.originalOrderDate,date);assert.equal(shifted.cost,10);
  assert.equal(sh.profitBridge.storeNetExpense,0);
  const both=buildReport({...input,from:date,to:next,orderTimeZone:'Asia/Shanghai'});
  assert.deepEqual(both.trend.map(d=>[d.date,d.orderCount,d.storeFeeEntryCount]),[[date,1,1],[next,2,0]]);
  for(const tz of [undefined,'Europe/Moscow']){
    const old=buildReport({...input,from:date,to:date,orderTimeZone:tz});
    assert.equal(old.summary.orderCount,2);assert.equal(old.profitBridge.storeNetExpense,12);
  }
  const booked=buildReport({...input,dateBasis:'accrual',from:next,to:next,orderTimeZone:'Asia/Shanghai'});
  assert.equal(booked.orders[0].orderDate,date);assert.equal(booked.orders[0].cost,10);assert.equal(orders[1].orderDate,date);
});
test('only timestamp evidence with an explicit timezone can move a business date',()=>{
  for(const at of [null,'2026-11-26','2026-11-26T18:00:00','2026-02-30T16:00:00Z','x'])assert.deepEqual(projectOrderDate(at,date,'Asia/Shanghai'),{date,fallback:true});
  assert.deepEqual(projectOrderDate('2026-11-26T19:00:00+03:00',date,'Asia/Shanghai'),{date:next,fallback:false});
  assert.throws(()=>buildReport({orderTimeZone:'America/New_York'}),/时区/);
});
