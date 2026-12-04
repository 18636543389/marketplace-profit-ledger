import assert from 'node:assert/strict';
import test from 'node:test';
import { calculatePricing } from '../public/pricing-engine.js';
import { comparePricingModes } from '../public/pricing-comparison.js';

const raw={platform:'ozon',category:'测试',fulfillment:'FBS',commissionPercent:0,productCost:1,
  inboundMode:'kg',inboundCost:2,shipping:{mode:'off',weightKg:'0.1'},costCurrency:'CNY',rubPerCny:10,
  promotionPercent:100,targetProfitAmount:0,platformFees:[]};
const inbound=result=>result.breakdown.find(item=>item.label==='头程运输').amount;

test('per-kg inbound uses entered package weight and original currency, including when shipping is disabled',()=>{
  const calc=calculatePricing(raw);
  assert.equal(inbound(calc.result),2);
  assert.equal(calc.result.salePrice,12);
  assert.deepEqual(calculatePricing(calc.input),calc);
  assert.equal(inbound(calculatePricing({...raw,costCurrency:'RUB'}).result),0.2);
  assert.throws(()=>calculatePricing({...raw,shipping:{mode:'off'}}),/包装重量/);
  assert.equal(inbound(calculatePricing({...raw,inboundCost:0,shipping:{mode:'off'}}).result),0);
});

test('legacy per-piece inbound remains per piece even when the old plan has dimensions',()=>{
  const {inboundMode,...legacy}=raw;
  assert.equal(inbound(calculatePricing(legacy).result),20);
  assert.equal(inbound(calculatePricing({...raw,inboundMode:'piece'}).result),20);
});

test('FBO, FBS and realFBS use the same package weight for first-leg transport',()=>{
  const overrides=Object.fromEntries(['FBO','FBS','RFBS'].map(mode=>[mode,{commissionPercent:0,fixedFeesRub:0,percentFees:0,shippingRub:5}]));
  const rows=comparePricingModes({input:raw,overrides});
  assert.deepEqual(rows.map(r=>[r.input.inboundMode,inbound(r.result),r.input.shipping.weightKg]),Array(3).fill(['kg',2,'0.1']));
});
