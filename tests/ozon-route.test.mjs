import test from 'node:test';
import assert from 'node:assert/strict';
import { ozonRoute } from '../src/ozon-route.mjs';
import { calculatePricing } from '../public/pricing-engine.js';

const origin='Воронеж',destination='Дальний Восток';
const base={lengthCm:10,widthCm:10,heightCm:2,fulfillment:'FBS',date:'2026-10-30',fromCluster:origin,toCluster:destination,priceBand:'low'};
const params=extra=>({...base,...extra});

test('every selectable cluster has a Chinese label and the exact Russian route key is preserved',()=>{
  const {origins,destinations,labels}=ozonRoute({options:'1'});
  for(const name of new Set([...origins,...destinations]))assert.match(labels[name],/\p{Script=Han}/u);
  const {shipping}=ozonRoute(params({}));
  assert.equal(shipping.quote.fromCluster,origin);
  assert.equal(shipping.quote.toCluster,destination);
  assert.equal(shipping.warehouse,'Воронеж（沃罗涅日） → Дальний Восток（俄罗斯远东地区）');
});

test('the published table uses inclusive volume boundaries and directional RUB rates',()=>{
  assert.deepEqual(ozonRoute(params({})).range,{minRub:23,maxRub:23});
  assert.deepEqual(ozonRoute(params({priceBand:'high'})).range,{minRub:91,maxRub:91});
  const next=params({heightCm:2.000001,priceBand:'high'});
  assert.deepEqual(ozonRoute(next).range,{minRub:125,maxRub:125});
  assert.deepEqual(ozonRoute({...next,fromCluster:destination,toCluster:origin}).range,{minRub:186,maxRub:186});
  const allDestinations=ozonRoute({...next,toCluster:''});
  assert.ok(allDestinations.shipping.quote.routeCount>1);
  assert.ok(allDestinations.range.minRub<=125 && allDestinations.range.maxRub>=125);
  assert.deepEqual(ozonRoute(params({lengthCm:1000,widthCm:100,heightCm:100,fromCluster:origin,toCluster:origin,priceBand:'high'})).range,{minRub:1707,maxRub:1707});
});

test('missing routes and unsupported dates, dimensions, or fulfillment produce no tariff',()=>{
  for(const parameters of [
    {fromCluster:'Калининград',toCluster:'Азербайджан'},
    {fromCluster:'unknown'},
    {date:'2026-10-29'}, {date:'2026-13-01'}, {date:'2099-01-01'}, {date:undefined},
    {heightCm:''},{lengthCm:null},{widthCm:'NaN'},{priceBand:''},{fulfillment:'RFBS'}
  ])assert.throws(()=>ozonRoute(params(parameters)),error=>error.status===400);
});

test('pricing checks the final discounted selling price against the selected Ozon tariff band',()=>{
  const compare=(priceBand,cost)=>calculatePricing({platform:'ozon',fulfillment:'FBO',category:'测试类目',commissionPercent:0,targetProfitAmount:0,targetProfitCurrency:'RUB',promotionPercent:50,productCost:cost,costCurrency:'RUB',
    shipping:ozonRoute(params({priceBand,fromCluster:origin,toCluster:origin,fulfillment:'FBO',weightKg:1})).shipping});
  // This route and package cost 18 RUB in the low band and 60 RUB in the high band.
  const low=compare('low',282);
  assert.equal(low.result.salePrice,300);assert.equal(low.result.listPrice,600);
  assert.throws(()=>compare('low',282.01),/300\.01 RUB.*超过 300 RUB/);
  assert.throws(()=>compare('high',240),/300\.00 RUB.*不超过 300 RUB/);
  assert.equal(compare('high',240.01).result.salePrice,300.01);
});
