import test from 'node:test';
import assert from 'node:assert/strict';
import {fetchOzonShipping} from '../src/pricing-shipping-ozon.mjs';
import {calculateShipping} from '../public/shipping-calculation.js';

const date='2026-11-26',now=new Date(date+'T08:00:00Z'),sku='222',fulfillment='FBS';
const prices={product_id:555,price:{currency_code:'RUB'},commissions:{
  fbs_direct_flow_trans_min_amount:43,fbs_direct_flow_trans_max_amount:305,fbs_deliv_to_customer_amount:25,
  fbs_first_mile_min_amount:0,fbs_first_mile_max_amount:10,fbs_return_flow_amount:305
}};
const clientFor=item=>({async request(path,body){
  if(path==='/v3/product/info/list'){
    assert.deepEqual(body,{sku:[sku]});
    return {items:[{id:555,sku}]};
  }
  assert.equal(path,'/v5/product/info/prices');
  assert.deepEqual(body.filter,{product_id:['555'],visibility:'ALL'});
  return {items:[item]};
}});
function apply(quote,baseRub=quote.amountRub){
  const input={mode:'ozon',sku,source:'Ozon',warehouse:'FBS',fulfillment,basis:'fixed',multiplier:'1',baseRub,rateDate:date,tariffDate:date,quote};
  return calculateShipping(input,{platform:'ozon',fulfillment,sku});
}
test('matching Ozon SKU and scheme yield only the validated official v5 outbound range',async ()=>{
  const result=await fetchOzonShipping({client:clientFor(prices),sku,fulfillment,date,now});
  assert.equal('history' in result,false);
  assert.equal(result.official.amountRub,340);assert.equal(result.official.minRub,68);
  const applied=apply(result.official);
  assert.equal(applied.result.amountRub,340);
  assert.deepEqual(calculateShipping(applied.input,{platform:'ozon',fulfillment,sku}),applied);
  assert.throws(()=>calculateShipping(applied.input,{platform:'ozon',fulfillment,sku:'333'}),/SKU/);
  assert.throws(()=>apply(result.official,400),{status:400});
  const legacy={sku,fulfillment,dateFrom:date,dateTo:date,orderCount:1,quantity:2,netRub:95,amountRub:47.5,components:[{code:'32',label:'历史运费',netRub:95}]};
  assert.throws(()=>apply(legacy),/旧方案/);
});
test('partial Ozon prices, foreign currency, unknown products or historical dates never give a current shipping total',async ()=>{
  for(const item of [{...prices,product_id:556},{...prices,price:{currency_code:'USD'}},{...prices,commissions:{fbs_deliv_to_customer_amount:25}}]){
    const result=await fetchOzonShipping({client:clientFor(item),sku,fulfillment,date,now});
    assert.equal(result.official,null);assert.equal('history' in result,false);
  }
  const old=await fetchOzonShipping({client:clientFor(prices),sku,fulfillment,date:'2026-11-25',now});
  assert.equal(old.official,null);
});
