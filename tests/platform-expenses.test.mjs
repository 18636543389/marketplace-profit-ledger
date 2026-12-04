import test from 'node:test';
import assert from 'node:assert/strict';
import { isOzonPublicFee, platformExpenseQuote } from '../public/platform-expenses.js';

const shipping = {lengthCm:50,widthCm:10,heightCm:10};
const quote = (changes = {}) => platformExpenseQuote({
  platform:'yandex',fulfillment:'FBS',date:'2026-11-26',shipping,priceRub:300,...changes
});

test('Yandex combined tariff includes the 300 RUB and 5 L upper limits and leaves optional services unverified', () => {
  for (const fulfillment of ['FBY','FBS']) {
    const bundle=quote({fulfillment});
    assert.equal(bundle.combinedPercent,42);
    assert.equal(bundle.shippingRub,0);
    assert.ok(bundle.missing.length);
    assert.equal(bundle.fees.find(f=>f.label.startsWith('Yandex 代收')).amount,.12);
    assert.ok(bundle.fees.every(fee=>!fee.percent));
    assert.ok(bundle.source.endsWith(fulfillment.toLowerCase()));
  }
  const highPrice=quote({priceRub:300.01});
  assert.equal(highPrice.combinedPercent,null);
  assert.equal(highPrice.shippingRub,124);
  const oversized=quote({shipping:{...shipping,lengthCm:50.01}});
  assert.equal(oversized.combinedPercent,null);
  assert.equal(oversized.shippingRub,132);
});

test('Yandex delivery uses whole litres, the over-200 litre increment, and the absolute cap', () => {
  const forLitres=litres=>quote({priceRub:500,shipping:{lengthCm:litres,widthCm:100,heightCm:10}});
  for (const [litres,charge] of [[0.9,92],[1,92],[1.001,100],[200,1684],[200.01,1689],[1000,5500]]) {
    assert.equal(forLitres(litres).shippingRub,charge,litres+' L');
  }
  for (const [priceRub,percent,amount] of [[20000,5,0],[20000.01,0,1000]]) {
    const shipment=quote({priceRub,fulfillment:'FBY'});
    const delivery=shipment.fees.find(f=>f.label.includes('末端配送'));
    assert.deepEqual([delivery.percent,delivery.amount],[percent,amount]);
    assert.equal(shipment.fees.find(f=>f.label.includes('仓储')).amount,0);
  }
});

test('Yandex official RUB calculator line amounts on 26 November 2026 match domestic online settlement for all three models',()=>{
  const s={lengthCm:5,widthCm:15,heightCm:10,weightKg:.07,yandexPayout:'daily',yandexDbsPayment:'market'};
  for(const mode of ['FBY','FBS','DBS']){
    for(const price of [299,1299]){
      const q=quote({fulfillment:mode,priceRub:price,shipping:s});
      const sum=(q.shippingRub??0)+q.fees.reduce((n,f)=>n+Math.round((price*f.percent+100*f.amount))/100,0);
      // Round each invoice line to kopecks as the official calculator does.
      const total=Math.round((sum+Math.round(price*(q.combinedPercent??45.5))/100)*100)/100;
      assert.equal(total,mode==='DBS'?(price===1299?634.04:146.04):(price===1299?790.99:135.57));
      assert.equal(q.fees.find(f=>f.label==='Yandex 打款服务费').percent,3.3);
    }
  }
  const direct=quote({fulfillment:'DBS',shipping:{yandexDbsPayment:'direct',yandexPayout:'daily'}});
  assert.equal(direct.shippingRub,null);assert.ok(direct.missing.some(x=>x.includes('配送合同')));
  assert.ok(direct.fees.every(f=>f.amount===0&&f.percent===0));
  const contract=quote({fulfillment:'DBS',shipping:{yandexDbsPayment:'direct',mode:'manual',fulfillment:'DBS'}});
  assert.equal(contract.missing.length,0);
});

test('unverified dates, package data and reference prices never produce a zero shipping quote', () => {
  assert.equal(quote({date:'2026-12-31'}).combinedPercent,42);
  for (const changes of [{date:'2026-11-25'},{date:'2027-01-01'},{priceRub:0},{priceRub:'invalid'},{shipping:{}},{shipping:{...shipping,widthCm:-1}}]) {
    const result=quote(changes);
    assert.equal(result.shippingRub,null);
    assert.equal(result.combinedPercent,null);
    assert.ok(result.missing.length);
  }
  for (const changes of [{platform:'ozon',fulfillment:'FBP'},{platform:'wb'},{fulfillment:'DBS'}]) {
    const result=quote(changes);
    assert.equal(result.shippingRub,null);
    assert.equal(result.combinedPercent,null);
    assert.deepEqual(result.fees,[]);
  }
});

test('Yandex domestic January 2027 uses order date, per-item weight and rounded-up middle-mile volume',()=>{
  const january=(kg,liters,changes={})=>quote({date:'2027-01-16',priceRub:700,
    shipping:{lengthCm:liters,widthCm:100,heightCm:10,weightKg:kg},...changes});
  for(const fulfillment of ['FBY','FBS']){
    for(const [kg,fee] of [[.999,10],[1,20],[2,40],[3,60],[5,120],[10,160],[20,220]]){
      const q=january(kg,1,{fulfillment});
      assert.equal(q.shippingRub,92);
      assert.equal(q.fees.find(f=>f.label.includes('分拨')).amount,fee);
      assert.ok(!q.fees.some(f=>f.label.includes('末端配送')||f.label.includes('免收')));
    }
    for(const [v,charge] of [[1.001,105],[200,2679],[200.001,2688],[1000,5500]])
      assert.equal(january(1,v,{fulfillment}).shippingRub,charge);
    for(const [v,p,combined] of [[5,500,42],[5.01,500,null],[5,500.01,null]])
      assert.equal(january(1,v,{fulfillment,priceRub:p}).combinedPercent,combined);
    assert.deepEqual(january(1,5,{fulfillment,priceRub:500}).fees,[]);
  }
  assert.ok(january(undefined,2).missing.some(x=>x.includes('重量')));
  assert.equal(january(1,1,{date:'2027-01-15',priceRub:500}).combinedPercent,null);
  assert.equal(january(1,1,{date:'2027-02-31'}).shippingRub,null);
  assert.equal(january(1,1,{sellerMarket:'cn'}).shippingRub,null);
  assert.equal(january(1,1,{fulfillment:'DBS'}).shippingRub,null);
  assert.equal(january(1,1,{fulfillment:'EXPRESS'}).shippingRub,null);
  for(const [priceRub,pct,fixed] of [[300,5,0],[20001,0,1000]]){
    const b2b=january(1,1,{priceRub,shipping:{...shipping,yandexOrderType:'b2b'}});
    assert.deepEqual([b2b.shippingRub,b2b.combinedPercent,b2b.fees[0].percent,b2b.fees[0].amount],[null,null,pct,fixed]);
    assert.ok(b2b.missing.some(x=>x.includes('法人')));
  }
  const laas=january(1,1,{shipping:{...shipping,yandexOrderType:'laas'}});
  assert.equal(laas.shippingRub,null);assert.deepEqual(laas.fees,[]);
  assert.ok(laas.missing.some(x=>x.includes('LAAS')));
});

const ozon = (fulfillment, shipping={}, extra={}) => platformExpenseQuote({platform:'ozon',date:'2026-11-26',fulfillment,shipping,...extra});
test('Ozon domestic pricing identifies the acquiring example, final-mile cap and conditional FBS handover', () => {
  const fbo=ozon('FBO');
  assert.deepEqual(fbo.fees.map(f=>[f.basis,f.percent,f.amount]),[['estimate',1.5,0],['cap',0,25]]);
  assert.ok(fbo.fees.every(f=>f.sourceUrl.startsWith('https://seller.ozon.ru/')));
  assert.equal(fbo.shippingRub,null);
  assert.ok(ozon('FBS').missing.some(x=>x.includes('交接')));
  for(const [ozonHandover,amount] of [['sort-piece',10],['sort-self',0],['sort-presorted',0]]) {
    const result=ozon('FBS',{ozonHandover});
    assert.equal(result.missing.length,0);
    assert.equal(result.fees.find(f=>f.label.includes('分拣中心交接')).amount,amount);
  }
  assert.equal(ozon('FBS',{}, {date:'2026-08-01'}).fees.length,0);
  const otherCountry=ozon('FBO',{toCluster:'Беларусь'});
  assert.equal(otherCountry.fees.length,1);
  assert.ok(otherCountry.missing.some(s=>s.includes('跨境')));
  for(const [ozonDispatchWindow,percent,basis] of [['standard',0,'published'],['seven',0.25,'published'],['long',3,'published'],['other',3,'cap']]) {
    const fee=ozon('FBS',{ozonDispatchWindow}).fees.find(f=>f.label.includes('发货时长'));
    assert.deepEqual([fee.percent,fee.basis],[percent,basis]);
  }
});

test('realFBS distinguishes bundled final delivery, partner final delivery and own carriers', () => {
  assert.ok(ozon('RFBS').missing.length);
  for(const [ozonRfbsDelivery,basis,amount] of [['ozon-partner-own-pickup','included',0],['ozon-partner-pickup','cap',25]]) {
    const result=ozon('RFBS',{ozonRfbsDelivery});
    const lastMile=result.fees.find(f=>f.label.includes('提货点末段'));
    assert.equal(lastMile.basis,basis);
    assert.equal(lastMile.amount,amount);
    assert.equal(result.shippingRub,null);
  }
  const ownDelivery=ozon('RFBS',{ozonRfbsDelivery:'merchant'});
  assert.equal(ownDelivery.fees.some(f=>f.label.includes('提货点末段')),false);
  assert.equal(ownDelivery.shippingRub,null);
});

test('Russian realFBS shipment service and agency fees follow the delivery method and effective date',()=>{
  const shipmentFees=result=>result.fees.filter(f=>f.label.startsWith('Ozon realFBS'));
  for(const [method,name] of [['merchant','服务费'],['ozon-partner-own-pickup','代理费'],['ozon-partner-pickup','代理费']]){
    const shipping={ozonRfbsDelivery:method};
    for(const date of ['2026-01-01','2026-11-26']){
      const fees=shipmentFees(ozon('RFBS',shipping,{date}));
      assert.equal(fees.length,1);
      assert.deepEqual([fees[0].amount,fees[0].percent,fees[0].basis],[20,0,'published']);
      assert.ok(fees[0].label.includes(name));
      assert.ok(isOzonPublicFee(fees[0]));
      assert.match(fees[0].sourceUrl,/izmeneniya-v-dogovore/);
    }
  }
  const merchant={ozonRfbsDelivery:'merchant'};
  for(const result of [ozon('FBS',merchant),ozon('FBO',merchant),ozon('RFBS'),ozon('RFBS',{...merchant,toCluster:'Алматы'}),
    ozon('RFBS',merchant,{date:'2025-12-31'}),ozon('RFBS',merchant,{date:'2026-02-31'})]) assert.deepEqual(shipmentFees(result),[]);
  // The manual freight coverage options specify transport legs, never the platform service.
  const fullRoute={...merchant,mode:'manual',fulfillment:'RFBS',ozonManualCoverage:'all-in'};
  assert.equal(shipmentFees(ozon('RFBS',fullRoute)).length,1);
  assert.equal(shipmentFees(ozon('RFBS',fullRoute,{platformFees:[{label:'realFBS 服务费',amount:20}]})).length,0);
  assert.equal(shipmentFees(ozon('RFBS',fullRoute,{platformFees:[{label:'物流与末端配送',amount:500}]})).length,1);
  const saved=shipmentFees(ozon('RFBS',fullRoute));
  assert.deepEqual(shipmentFees(ozon('RFBS',fullRoute,{platformFees:saved})),saved);
  assert.ok(ozon('RFBS',{...fullRoute,ozonRfbsDelivery:''}).missing.some(m=>m.includes('承运方式')));
});

test('Ozon preserves known full-shipping and acquiring amounts when reopening an existing quote', () => {
  const quote={components:[{type:'deliv_to_customer'},{type:'first_mile'}]};
  const result=ozon('FBS',{mode:'ozon',fulfillment:'FBS',quote},{platformFees:[{label:'单列支付服务费',percent:1.2}]});
  assert.deepEqual(result.fees.map(f=>f.label.includes('发货时长')),[true]);
  assert.deepEqual(result.missing,[]);
  const historical=ozon('FBO',{mode:'ozon',fulfillment:'FBO',quote:{components:[{code:'98'}]}});
  assert.equal(historical.fees.length,1);
  const allIn=ozon('FBS',{mode:'manual',fulfillment:'FBS',ozonManualCoverage:'all-in'});
  assert.equal(allIn.fees.length,2);
  assert.equal(allIn.missing.length,0);
});
