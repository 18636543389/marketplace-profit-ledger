import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {Store} from './store.mjs';
import {pricingCatalog} from './pricing-catalog.mjs';
import {calculatePricing} from './pricing.mjs';
import {ozonRoute} from './ozon-route.mjs';
import {categoryChinese} from './category-chinese.mjs';
import {createWbTariffStore} from './wb-tariff-store.mjs';
import {quoteWbChinaShipping} from './wb-china-shipping.mjs';
import {createOfficialPricingRefresh} from './policy-rates.mjs';
import {createYandexContractRates} from './yandex-contract-rates.mjs';
import {platformExpenseQuote} from '../public/platform-expenses.js';
import {newYandexPlacementPeriod} from '../public/pricing-engine.js';
import {januaryYandexCategory} from './public-market-pricing.mjs';

const fail=(message,status=400)=>Object.assign(new Error(message),{status});
const validId=id=>typeof id==='string'&&/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id);

export async function crossborderRates({platform,categoryId,sku,query,priceRub,date,fulfillment,limit,offset},getWbTariffTokens,wbTariffStore,contractCatalogs){
  const params={platform,categoryId,sku,query,priceRub,date,fulfillment,limit,offset,contractCatalogs};
  if(platform==='wb')Object.assign(params,{getWbTariffTokens,wbTariffStore});
  return params.platform==='ozon' ? (await import('./ozon-crossborder-pricing.mjs')).lookupCrossborderOzon(params)
    : (await import('./wb-yandex-crossborder.mjs')).lookupCrossborderRates(params);
}

export function wbChinaShippingForPricing(p){
  const date=p.date||new Date().toLocaleDateString('sv-SE',{timeZone:'Europe/Moscow'});
  const rubPerCny=p.rubPerCny==null||p.rubPerCny===''?10:p.rubPerCny;
  return quoteWbChinaShipping({lengthCm:p.lengthCm,widthCm:p.widthCm,heightCm:p.heightCm,weightKg:p.weightKg,
    fulfillment:p.fulfillment,rateDate:date,rubPerCny,categoryId:p.categoryId});
}

export async function calculateAccountPlan(raw,{save=false,getWbTariffTokens,wbTariffStore,yandexCategory,contractCatalogs}={}){
  if(raw && Object.hasOwn(raw,'verifiedYandexPlacementDate'))raw={...raw,verifiedYandexPlacementDate:undefined};
  const combined=raw?.platform==='yandex' && (raw.sellerMarket??'ru')==='ru' && raw.commissionSource==='Yandex 低价商品综合费率（含配送）';
  if(raw?.platform==='yandex' && (raw.sellerMarket??'ru')==='ru' && raw.officialCategoryId && !combined){
    const date=raw.shipping?.rateDate||undefined;
    const sheet=yandexCategory?.(raw.officialCategoryId,date)??(newYandexPlacementPeriod(date)?januaryYandexCategory(raw.officialCategoryId):null);
    if(sheet){
      const percent=sheet.rates[raw.fulfillment];
      if(sheet.message && percent==null)throw fail(sheet.message);
      if(percent==null)throw fail('当日官方目录没有此履约方式的佣金，请重新选择费率。');
      raw={...raw,commissionPercent:percent,verifiedYandexPlacementDate:sheet.asOf,commissionSource:sheet.source||'Yandex 本土官方类目佣金（'+sheet.asOf+' 核验）'};
    }
  }
  let wbTariff;
  if(raw?.platform==='wb'&&raw.sellerMarket==='cn'){
    const {lengthCm,widthCm,heightCm,weightKg,rateDate}=raw.shipping||{};
    const dims={lengthCm,widthCm,heightCm,weightKg};
    const shippingQuote=wbChinaShippingForPricing({...dims,categoryId:raw.officialCategoryId,fulfillment:raw.fulfillment,
      date:rateDate,rubPerCny:raw.rubPerCny});
    if(!shippingQuote.available)throw fail(shippingQuote.message||'当前包裹没有可用的 WB 中国跨境运费报价。');
    if(!raw.officialCategoryId)throw fail('请先选择 WB 中国跨境平台类目以匹配佣金。');
    wbTariff=await crossborderRates({platform:'wb',categoryId:raw.officialCategoryId,fulfillment:raw.fulfillment,date:shippingQuote.date},getWbTariffTokens,wbTariffStore);
    if(!wbTariff.category||!wbTariff.rates?.length)throw fail(wbTariff.message||'尚未匹配 WB 中国平台类目佣金。');
    raw={...raw,officialCategoryId:wbTariff.categoryId,category:wbTariff.category,
      shipping:{mode:'wb-cn',...dims,rateDate:shippingQuote.date,quote:{...shippingQuote,categoryId:wbTariff.categoryId}}};
  }
  const calculated=calculatePricing(raw);
  const {input,result}=calculated;
  if(combined){
    const quote=platformExpenseQuote({...raw,priceRub:result.salePrice});
    if(quote.combinedPercent==null || Number(input.commissionPercent)!==quote.combinedPercent)throw fail('当前商品尺寸、成交价或测算日期与 Yandex 低价综合费率条件不符，请重新计算。');
  }
  if(input.sellerMarket!=='cn')return calculated;
  if(!input.officialCategoryId)throw fail('请先选择中国跨境类目并核实佣金。');
  const quote=wbTariff??await crossborderRates({platform:input.platform,categoryId:input.officialCategoryId,
    priceRub:String(result.salePrice),fulfillment:input.fulfillment,date:input.shipping?.rateDate||raw.shipping?.rateDate},getWbTariffTokens,wbTariffStore,contractCatalogs);
  const rate=quote.rates?.find(r=>r.fulfillment===input.fulfillment);
  if(!rate && input.platform==='wb')throw fail(quote.modelNotes?.[input.fulfillment]||quote.message||'暂未取得 WB 中国跨境官方佣金。');
  if(rate?.commissionPercent==null || Number(rate.commissionPercent)!==Number(input.commissionPercent)){
    throw fail('当前成交价与该跨境类目的官方佣金不匹配，请刷新费率。');
  }
  if(save && ((input.platform==='wb'?input.shipping?.mode!=='wb-cn':input.shipping?.mode!=='manual') || !input.crossborderFeesConfirmed))throw fail('保存前请核对跨境运费和附加服务费。');
  return calculated;
}

export function pricingProfiles(plans) {
  const profiles=new Map();
  for(const {input,updatedAt} of plans){
    const {platform,sellerMarket='ru',category,fulfillment,commissionPercent,commissionSource,platformFees}=input;
    const key=JSON.stringify([platform,sellerMarket,category.toLocaleLowerCase(),fulfillment.toLocaleLowerCase()]);
    if(!profiles.has(key))profiles.set(key,{platform,sellerMarket,category,fulfillment,commissionPercent,commissionSource,platformFees,priceCurrency:input.priceCurrency||'RUB',rubPerCny:input.rubPerCny??10,updatedAt});
  }
  return [...profiles.values()];
}

export function createAccountPricing({dataDir,ownedStores,readBody,send,getWbTariffTokens}){
  const store=new Store(join(dataDir,'account-pricing'));
  const wbTariffStore=createWbTariffStore(store);
  const policyRates=createOfficialPricingRefresh({store,wbTariffStore,getWbTariffTokens});
  const yandexContracts=createYandexContractRates(store.db);
  const pricingOptions={getWbTariffTokens,wbTariffStore,yandexCategory:policyRates.yandexCategory,contractCatalogs:yandexContracts.catalogs};
  const ready=new Set(),skuCache=new Map();
  function prepare(userId){
    if(ready.has(userId))return;
    if(!store.get('migrated:'+userId)){
      store.transaction(()=>{
        const insert=store.db.prepare('INSERT INTO pricing_plans(mode,id,created_at,updated_at,value) VALUES (?,?,?,?,?)');
        const used=new Set();
        for(const legacy of ownedStores(userId)){
          for(const row of legacy.db.prepare("SELECT id,created_at,updated_at,value FROM pricing_plans WHERE mode IN ('live','demo') ORDER BY mode DESC,id").all()){
            const id=used.has(row.id)?randomUUID():row.id;
            insert.run(userId,id,row.created_at,row.updated_at,row.value);
            used.add(id);
          }
        }
        store.set('migrated:'+userId,true);
      });
    }
    ready.add(userId);
  }
  function plans(userId){prepare(userId);return store.pricingPlans(userId);}
  async function platformSku(platform,sku,priceRub,date){
    if(!/^[1-9]\d{0,29}$/.test(sku))throw fail('请输入商品页上的平台数字 SKU。');
    const key=JSON.stringify([platform,sku,priceRub??'',date??'']),prev=skuCache.get(key);
    if(prev&&prev.until>Date.now())return prev.promise;
    const promise=(async()=>{
      if(platform==='ozon')return (await import('./ozon-public-pricing.mjs')).lookupOzonSku({sku,priceRub});
      return (await import('./public-market-pricing.mjs')).lookupMarketSku({platform,sku,date});
    })();
    skuCache.set(key,{promise,until:Date.now()+60000});
    if(skuCache.size>128)skuCache.delete(skuCache.keys().next().value);
    try{return await promise;}catch(error){skuCache.delete(key);throw error;}
  }
  async function handle(req,res,url,userId){
    const path=url.pathname.slice('/api/pricing/'.length),p=Object.fromEntries(url.searchParams);
    if(Object.values(p).some(v=>v.length>250))throw fail('查询参数过长。');
    const sellerMarket=p.sellerMarket??'ru';
    if(!['ru','cn'].includes(sellerMarket))throw fail('请选择俄罗斯本土或中国跨境卖家。');
    if(path==='catalog'&&req.method==='GET')return send(res,{...pricingCatalog(),profiles:pricingProfiles(plans(userId))});
    if(path==='ozon-route'&&req.method==='GET'){
      if(sellerMarket==='cn')throw fail('此线路表适用于俄罗斯本土，中国跨境配送需使用对应的渠道报价。');
      return send(res,ozonRoute(p));
    }
    if(path==='calculate'&&req.method==='POST')return send(res,await calculateAccountPlan((await readBody(req)).input,pricingOptions));
    if(path==='plans'){
      prepare(userId);
      if(req.method==='GET')return send(res,{plans:plans(userId)});
      if(['POST','DELETE'].includes(req.method)){
        const payload=await readBody(req),id=payload?.id??null,creationId=payload?.creationId??null;
        if(id!==null&&!validId(id)||creationId!==null&&(id!==null||!validId(creationId)))throw fail('定价方案编号无效。');
        if(req.method==='DELETE'){
          if(!id||!store.deletePricingPlan(userId,id))throw fail('未找到该定价方案。',404);
          return send(res,{ok:true});
        }
        const plan=store.savePricingPlan(userId,id,await calculateAccountPlan(payload?.input,{...pricingOptions,save:true}),new Date().toISOString(),creationId);
        if(!plan)throw fail('未找到该定价方案。',404);
        return send(res,{plan},id?200:201);
      }
    }
    if(req.method!=='GET'||!['platform-sku','rates','shipping'].includes(path))throw fail('定价接口不存在。',404);
    const platform=p.platform,sku=(p.sku||'').trim(),categoryId=p.categoryId||'',query=(p.q||'').trim();
    if(!['ozon','wb','yandex'].includes(platform))throw fail('请选择平台。');
    if(path==='shipping'){
      if(platform==='wb'&&sellerMarket==='cn')return send(res,wbChinaShippingForPricing(p));
      throw fail('该报价需要合同、仓库或承运商参数，请在方案中填写适用运费。');
    }
    try{
      let result;
      if(sellerMarket==='cn'){
        if((path==='platform-sku'||sku) && !/^[1-9]\d{0,29}$/.test(sku))throw fail('请输入商品页上的平台数字 SKU。');
        const params={platform,sku,categoryId,query,limit:100,offset:Number(p.offset||0),priceRub:p.priceRub,date:p.date};
        result=await crossborderRates(params,getWbTariffTokens,wbTariffStore,yandexContracts.catalogs);
      }
      else if(path==='platform-sku'||sku)result=await platformSku(platform,sku,p.priceRub,p.date);
      else if(platform==='ozon'){
        const {lookupOzonCategory,searchOzonCategories}=await import('./ozon-public-pricing.mjs');
        result=categoryId?await lookupOzonCategory({categoryId,priceRub:p.priceRub}):await searchOzonCategories({query,limit:100,offset:Number(p.offset||0)});
        if(Array.isArray(result))result={categories:result};
      }else{
        const {getOtherPublicPricingRates}=await import('./public-market-pricing.mjs');
        result=await getOtherPublicPricingRates({platform,query,categoryId,date:p.date,priceRub:p.priceRub,offset:Number(p.offset||0)});
      }
      if(platform==='yandex' && sellerMarket==='ru' && result.categoryId){
        const sheet=policyRates.yandexCategory(result.categoryId,p.date||undefined);
        if(sheet){
          const sourceUrl=sheet.sourceUrl||'https://yandex.ru/support/marketplace/ru/introduction/rates/placement';
          result={...result,asOf:sheet.asOf,verifiedOn:sheet.verifiedOn||sheet.asOf,source:sheet.source||'Yandex 本土官方类目佣金（'+sheet.asOf+' 核验）',url:sourceUrl,sourceUrl,
            ...(!Object.keys(sheet.rates).length?{message:'该类目在 '+sheet.asOf+' 官方表中没有匹配到费率，暂无法核价。'}:{}),
            ...(sheet.message?{message:sheet.message}:{}),
            rates:Object.entries(sheet.rates).map(([fulfillment,commissionPercent])=>({fulfillment,commissionPercent,categoryId:result.categoryId,categoryName:result.category,sourceUrl}))};
        }
      }
      const rates=result.rates||[],categories=result.categories||[...new Map(rates.map(r=>[r.categoryId,{categoryId:r.categoryId,name:r.categoryName,categoryName:r.categoryName}])).values()];
      const category=result.category || rates[0]?.categoryName || '';
      return send(res,{...result,platform,sellerMarket,sku,category,categoryZh:result.categoryZh||categoryChinese(category,platform),rates,options:rates,
        categories:categories.map(c=>({...c,categoryZh:c.categoryZh||categoryChinese(c.name||c.categoryName,platform)})),
        sourceUrl:result.sourceUrl||result.url});
    }catch(error){throw fail(error.message||'平台资料暂时无法读取。',error.status||400);}
  }
  return {handle,plans,saveYandexCrossborderRates:yandexContracts.observe,refreshOfficialRates:policyRates.refreshOfficialRates,officialRateChanges:policyRates.officialRateChanges,close:()=>store.close()};
}
