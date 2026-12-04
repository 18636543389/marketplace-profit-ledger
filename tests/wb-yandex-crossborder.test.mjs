import test from 'node:test';
import assert from 'node:assert/strict';
import {lookupCrossborderRates} from '../src/wb-yandex-crossborder.mjs';
import {getOtherPublicPricingRates} from '../src/public-market-pricing.mjs';
import {calculateAccountPlan,crossborderRates} from '../src/account-pricing.mjs';

const compressor = 'Авто / Автомобильные инструменты / Автомобильные компрессоры';
const search = changes => lookupCrossborderRates({platform:'yandex',date:'2026-11-26',...changes});
const product = (sku, category) => new Response('<script type="application/ld+json">'+
  JSON.stringify({'@type':'Product',name:'Test product',sku,category})+'</script>',{headers:{'content-type':'text/html'}});

test('WB pricing shares an authorized category rate for lookup and saving, including fallback after revoked credentials',async t=>{
  const day=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Moscow'}).format(new Date());
  async function* getWbTariffTokens(){yield 'revoked-test';yield 'valid-test';}
  const requests=[];
  const subject={subjectID:456,parentName:'Посуда и инвентарь',subjectName:'Кружки',kgvpChina:12.3};
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.equal(new URL(url).host,'common-api.wildberries.cn');
    requests.push(options.headers.Authorization);
    if(options.headers.Authorization==='revoked-test')return new Response(null,{status:401});
    assert.equal(options.headers.Authorization,'valid-test');
    return Response.json({report:[subject]});
  });
  const domestic=getOtherPublicPricingRates({platform:'wb',query:'马克杯'}).categories;
  assert.equal(domestic.length,1);
  const params={platform:'wb',query:'马克杯',date:day,wbTariffToken:'ignored-client-input'};
  const {categories}=await crossborderRates(params,getWbTariffTokens);
  assert.equal(categories[0].name,domestic[0].name);
  const tariff=await crossborderRates({...params,categoryId:categories[0].categoryId},getWbTariffTokens);
  const input={platform:'wb',sellerMarket:'cn',category:tariff.category,officialCategoryId:tariff.categoryId,fulfillment:'FBS',
    commissionPercent:tariff.rates[0].commissionPercent,targetProfitAmount:10,productCost:20,crossborderFeesConfirmed:true,
    shipping:{mode:'manual',basis:'fixed',fulfillment:'FBS',lengthCm:10,widthCm:10,heightCm:10,weightKg:0.5,
      rateDate:day,baseRub:10,multiplier:1,warehouse:'测试线路',source:'测试合同'}};
  const calculated=await calculateAccountPlan(input,{save:true,getWbTariffTokens});
  assert.ok(calculated.result.salePrice>0);
  await assert.rejects(calculateAccountPlan({...input,commissionPercent:35},{save:true,getWbTariffTokens}),/佣金不匹配/);
  assert.deepEqual(requests,['revoked-test','valid-test']);
});

test('Yandex foreign-supply FBS public table paginates and selects the exact dated category',async()=>{
  const first = await search({limit:1});
  assert.equal(first.total,11197);
  const second = await search({limit:1,offset:1});
  assert.notEqual(first.categories[0].categoryId,second.categories[0].categoryId);
  const list = await search({query:'Автомобильные компрессоры'});
  assert.equal(list.total,1);
  const id = list.categories[0].categoryId;
  const result = await search({categoryId:id});
  assert.equal(result.category,compressor);
  assert.deepEqual(result.rates.map(r=>[r.fulfillment,r.commissionPercent]),[['FBS',24],['FBP',18],['FBS_LAST_MILE',28]]);
  assert.equal(new Set(result.rates.map(r=>r.sourceUrl)).size,3);
  assert.match(result.rates[0].sourceUrl,/crossborder_services_rate_table/);
  assert.equal((await search({categoryName:compressor,date:'2026-10-01'})).rates[0].commissionPercent,24);
  for(const date of ['2026-09-30','2026-11-31','2027-01-01']) assert.deepEqual((await search({categoryId:id,date})).rates,[]);
  for(const fulfillment of ['FBY','DBS','EXPRESS']) assert.deepEqual((await search({categoryId:id,fulfillment})).rates,[]);
  const domesticId=getOtherPublicPricingRates({platform:'yandex',query:'Автомобильные компрессоры'}).categories[0].categoryId;
  assert.deepEqual((await search({categoryId:domesticId})).rates,[]);
  assert.deepEqual((await search({categoryName:'Недействительно / Автомобильные компрессоры'})).rates,[]);
});

test('FBP brand-specific exceptions use their own effective date and cannot set another model rate',async()=>{
  const dyson=await search({query:'Dyson'});
  assert.equal(dyson.total,19);
  const categoryId=dyson.categories[0].categoryId;
  const row=await search({categoryId,date:'2026-10-26'});
  assert.deepEqual(row.rates.map(r=>[r.fulfillment,r.commissionPercent,r.effectiveFrom]),[['FBP',5,'2026-10-26']]);
  assert.match(row.sourceUrl,/_fbp/);
  assert.deepEqual((await search({categoryId,date:'2026-10-25'})).rates,[]);
});

test('An elapsed date beyond last verification uses labelled reference rates; future dates stay unavailable',async t=>{
  t.mock.timers.enable({apis:['Date'],now:new Date('2026-11-29T12:00:00Z')});
  const reference=await search({categoryName:compressor,date:'2026-11-28'});
  assert.equal(reference.rates.length,3);
  assert.ok(reference.rates.every(r=>r.reference));
  assert.match(reference.message,/2026-11-26.*待复核/);
  assert.deepEqual((await search({categoryName:compressor,date:'2026-11-30'})).rates,[]);
});

test('Only a verified matching product and unambiguous exact category can attach crossborder commission to a SKU',async()=>{
  const sku='123456';
  const result=await search({sku,fetchImpl:()=>product(sku,'Автомобильные компрессоры')});
  assert.equal(result.productName,'Test product');
  assert.equal(result.rates[0].sku,sku);
  assert.equal(result.rates[0].commissionPercent,24);
  const unmatched=await search({sku,categoryName:compressor,fetchImpl:()=>product('123457',compressor)});
  assert.deepEqual(unmatched.rates,[]);
  const ambiguous=await search({sku,fetchImpl:()=>product(sku,'Аксессуары')});
  assert.deepEqual(ambiguous.rates,[]);
  assert.ok(ambiguous.productUrl);
});

test('WB China lists identifiable categories without applying domestic or example API percentages',async()=>{
  const list=await search({platform:'wb',query:'Алкотестеры'});
  assert.equal(list.total,1);
  const selected=await search({platform:'wb',categoryId:list.categories[0].categoryId});
  assert.deepEqual(selected.rates,[]);
  assert.match(selected.modelNotes.FBS,/kgvpChina/);
  assert.match(selected.modelNotes.FBS,/Алкотестеры/);
  assert.match(selected.modelNotes.FBW,/尚未开放/);
  assert.match(selected.modelNotes.DBS,/未列出/);
  const sku='99999';
  const bySku=await search({platform:'wb',sku,fetchImpl:()=>product(sku,'Алкотестеры')});
  assert.deepEqual(bySku.rates,[]);
  assert.equal(bySku.categoryId,selected.categoryId);
  assert.match(bySku.sourceUrl,/wildberries.cn/);
});

test('China-specific WB provider caches the dated official subject, with zero distinct from a missing kgvpChina',async t=>{
  const day=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Moscow'}).format(new Date());
  const subject={subjectID:23456,parentName:'Электроника',subjectName:'Тестовая категория',kgvpChina:0,kgvpMarketplace:90};
  let requests=0;
  const opts={platform:'wb',date:day,wbTariffToken:'local-test-provider-one',wbTariffFetch:async(url,request)=>{
    requests++;
    assert.equal(url,'https://common-api.wildberries.cn/api/v1/tariffs/commission?locale=ru');
    assert.equal(request.redirect,'error');
    assert.equal(request.headers.Authorization,'local-test-provider-one');
    return Response.json({report:[subject,{...subject,subjectID:56789,subjectName:'Нет тарифа',kgvpChina:null}]});
  }};
  const [a,b]=await Promise.all([search(opts),search(opts)]);
  assert.equal(requests,1);
  assert.equal(a.total,1);
  assert.deepEqual(a.categories,b.categories);
  const categoryId=a.categories[0].categoryId;
  const selected=await search({...opts,categoryId});
  assert.deepEqual(selected.rates.map(r=>[r.fulfillment,r.commissionPercent]),[['FBS',0]]);
  assert.equal(selected.asOf,day);
  assert.deepEqual((await search({...opts,categoryId,date:'2020-01-01'})).rates,[]);
  assert.deepEqual((await search({...opts,categoryId,fulfillment:'FBW'})).rates,[]);
  const expired=Date.now()+31*60_000;
  t.mock.method(Date,'now',()=>expired);
  const useSnapshot=await search({...opts,categoryId,wbTariffFetch:()=>new Response(null,{status:429})});
  assert.equal(useSnapshot.rates[0].commissionPercent,0);
  assert.match(useSnapshot.message,/上一次/);
  const limited=await search({...opts,wbTariffToken:'local-test-provider-two',wbTariffFetch:()=>new Response(null,{status:429}),
    categoryName:'Тестовая категория'});
  assert.deepEqual(limited.rates,[]);
  assert.match(limited.message,/429/);
  assert.doesNotMatch(JSON.stringify(limited),/local-test-provider/);
});
