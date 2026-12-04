import { calculatePricing } from './pricing-engine.js';
import { calculateShipping } from './shipping-calculation.js';
import { platformExpenseQuote } from './platform-expenses.js';

export const comparisonModes = {
  ozon: ['FBO','FBS','RFBS'],
  wb: ['FBW','FBS','DBS'],
  yandex: ['FBY','FBS','DBS'],
};
export function pricingModes(input){
  if(input.sellerMarket==='cn'){
    if(input.platform==='ozon')return ['RFBS','FBP','GRS'];
    if(input.platform==='yandex')return ['FBS','FBP','FBS_LAST_MILE'];
  }
  return comparisonModes[input.platform]||[];
}
const deliveryLabels = new Set(['物流与末端配送','正向或反向物流','配送与末端服务','平台配送运费（尺寸/重量）','单件配送运费（比价）']);
const filled = value => (typeof value==='string' && value.trim()!=='') || typeof value==='number' && Number.isFinite(value);
const round6 = value => Math.round(value*1e6)/1e6;

function matchingPlan(input,plans,fulfillment){
  if (!input.sku?.trim())return null;
  return plans.filter(p => p.input?.sku===input.sku && p.input.platform===input.platform && (p.input.sellerMarket||'ru')===(input.sellerMarket||'ru') &&
    p.input.category===input.category && p.input.fulfillment===fulfillment)
    .sort((a,b)=>String(b.updatedAt||'').localeCompare(String(a.updatedAt||'')))[0]?.input || null;
}

function commission(input,templates,fulfillment,rates,overrides){
  if(Object.hasOwn(overrides,'commissionPercent'))return {value:overrides.commissionPercent,source:'手动填写'};
  for (const [template,source] of templates) {
    if(filled(template?.commissionPercent))return {value:template.commissionPercent,source:template.commissionSource && template.commissionSource!=='manual'?template.commissionSource:source};
  }
  const applicable=rates.filter(r=>r.fulfillment===fulfillment && (input.platform==='ozon'?
    r.sku===input.sku && Boolean(input.sku):r.categoryName===input.category || String(r.categoryId)===input.category));
  const amounts=new Set(applicable.map(r=>r.commissionPercent).filter(filled));
  return amounts.size===1?{value:[...amounts][0],source:'平台类目佣金'}:{value:null,source:''};
}

function otherFees(templates,overrides){
  const template=templates.find(([t])=>Array.isArray(t?.platformFees));
  const original=template?.[0].platformFees || [];
  const rows=original.flatMap(fee=>{
    if(!deliveryLabels.has(fee.label))return [{...fee}];
    return Number(fee.percent)>0?[{...fee,label:'按成交额计的配送服务费',amount:0}]:[];
  });
  const alteredFixed=Object.hasOwn(overrides,'fixedFeesRub');
  const alteredPercent=Object.hasOwn(overrides,'percentFees');
  const sum=key=>round6(rows.reduce((total,f)=>total+Number(f[key]||0),0));
  const fixedFeesRub=alteredFixed?overrides.fixedFeesRub:template?sum('amount'):null;
  const percentFees=alteredPercent?overrides.percentFees:template?sum('percent'):null;
  if(alteredFixed || alteredPercent){
    for(const row of rows){
      if(alteredFixed)row.amount=0;
      if(alteredPercent)row.percent=0;
    }
    rows.push({label:'其他平台费用（比价调整）',amount:alteredFixed?fixedFeesRub:0,percent:alteredPercent?percentFees:0});
  }
  return {fixedFeesRub,percentFees,rows,source:alteredFixed||alteredPercent?'手动填写':template?.[1]||''};
}

function shipping(input,templates,fulfillment,lookup,overrides){
  if(Object.hasOwn(overrides,'shippingRub'))return {value:overrides.shippingRub,source:'手动填写'};
  for(const [template,source] of templates){
    const saved=template?.shipping;
    if(saved && saved.mode!=='off'){
      // All three calculations use the product dimensions currently being priced.
      const proposed={...saved};
      for(const field of ['lengthCm','widthCm','heightCm','weightKg']){
        if(filled(input.shipping?.[field]))proposed[field]=input.shipping[field];
      }
      try{
        const calc=calculateShipping(proposed,{platform:input.platform,sellerMarket:input.sellerMarket,fulfillment,sku:input.sku,rubPerCny:input.rubPerCny});
        if(calc?.result.enabled)return {value:calc.result.amountRub,source:calc.result.source,shipping:calc.input};
      }catch{/* A saved quote may no longer match the package. */}
    }else{
      const fee=template?.platformFees?.filter(f=>deliveryLabels.has(f.label) &&
        (Number(f.amount)>0 || (f.label==='单件配送运费（比价）' && filled(f.amount))));
      if(fee?.length)return {value:round6(fee.reduce((total,f)=>total+Number(f.amount),0)),source};
    }
  }
  if(lookup?.platform!==input.platform || lookup.fulfillment!==fulfillment)return {value:null,source:''};
  if(lookup.shipping){
    try{
      const calc=calculateShipping(lookup.shipping,{platform:input.platform,sellerMarket:input.sellerMarket,fulfillment,sku:input.sku,rubPerCny:input.rubPerCny});
      if(calc?.result.enabled)return {value:calc.result.amountRub,source:calc.result.source,shipping:calc.input};
    }catch{/* Only complete compatible tariffs are eligible for the comparison. */}
  }
  if(input.platform==='ozon' && lookup.sku===input.sku && lookup.official?.kind==='current-upper'){
    const quote=lookup.official;
    const dimensions=Object.fromEntries(['lengthCm','widthCm','heightCm','weightKg'].filter(k=>filled(input.shipping?.[k])).map(k=>[k,input.shipping[k]]));
    try{
      const calc=calculateShipping({...dimensions,mode:'ozon',sku:input.sku,fulfillment,source:'Ozon 当前配送费上限',basis:'fixed',multiplier:1,
        warehouse:'Ozon '+fulfillment,rateDate:lookup.date,tariffDate:lookup.date,baseRub:quote.amountRub,quote},{platform:input.platform,fulfillment,sku:input.sku});
      return {value:calc.result.amountRub,source:calc.result.source,shipping:calc.input};
    }catch{/* An incomplete platform quote cannot price this package. */}
  }
  if(lookup.shipping || lookup.history || lookup.official)return {value:null,source:''};
  return filled(lookup.amountRub)&&lookup.source?{value:lookup.amountRub,source:lookup.source}:{value:null,source:''};
}

function wbChinaDelivery(input, fulfillment, lookup) {
  const current = input.shipping || {};
  const saved = lookup?.platform === 'wb' && lookup.fulfillment === fulfillment ? lookup.shipping : null;
  const quoted = saved?.mode === 'wb-cn' ? saved : current.mode === 'wb-cn' && input.fulfillment === fulfillment ? current : null;
  if (!quoted) return { value: null, source: '' };
  try {
    const shipping = calculateShipping({ ...current, mode: 'wb-cn', quote: quoted.quote }, {
      platform: input.platform, sellerMarket: input.sellerMarket, fulfillment,
      categoryId: input.officialCategoryId, rubPerCny: input.rubPerCny ?? 10,
    });
    return { value: shipping.result.amountRub, source: shipping.result.source, shipping: shipping.input };
  } catch (error) {
    return { value: null, source: '', error: error.message };
  }
}

function bandSource(band){
  const bounds=[];
  if(band.minExclusive>0)bounds.push('高于 '+band.minExclusive+' ₽');
  if(band.maxInclusive!=null)bounds.push('不超过 '+band.maxInclusive+' ₽');
  return ['平台类目佣金',bounds.join('，')].filter(Boolean).join(' · ');
}

function commissionInBand(band,fulfillment){
  const rates=new Set(band.rates.filter(r=>r.fulfillment===fulfillment&&filled(r.commissionPercent)).map(r=>Number(r.commissionPercent)));
  return rates.size===1?[...rates][0]:null;
}

function priceInBand(input,band){
  const rate=commissionInBand(band,input.fulfillment);
  if(rate===null)throw new Error('该履约方式缺少已核实的类目佣金。');
  const tariffFloorRub=band.minExclusive>0?((Math.round(Number(band.minExclusive)*100)+1)/100).toFixed(2):undefined;
  const source=bandSource(band);
  const output=calculatePricing({...input,commissionPercent:rate,commissionSource:source,tariffFloorRub});
  const sale=output.result.salePrice;
  if(sale<=band.minExclusive || (band.maxInclusive!=null && sale>band.maxInclusive))throw new Error('成交价超出该佣金档。');
  return {rate,band,tariffFloorRub,...output};
}

function selectBand(candidates){
  const solved=candidates.filter(row=>row.result);
  if(solved.length)return solved.reduce((best,row)=>{
    const gap=(row.missing?.length||0)-(best.missing?.length||0);
    return gap<0 || (gap===0&&row.result.salePrice<best.result.salePrice)?row:best;
  });
  return candidates.find(row=>row.error&&!row.error.includes('佣金档')&&!row.error.includes('运价档'))||candidates.at(-1);
}

export function resolvePricingBand(input,bands){
  const chosen=selectBand((bands||[]).map(band=>{
    try{return priceInBand(input,band);}
    catch(error){return {error:error.message};}
  }));
  if(!chosen?.result)throw new Error(chosen?.error||'缺少适用的官方类目佣金档。');
  return chosen;
}

function compareAtRate({input,plans=[],rates=[],shippingByMode={},overrides={},official=false,feesFor=()=>null,quotes={},feeBand=null},fulfillment){
    const templates=[];
    if(fulfillment===input.fulfillment)templates.push([input,'当前方案']);
    const saved=matchingPlan(input,plans,fulfillment);
    if(saved)templates.push([saved,'同 SKU 保存方案']);
    const applicable = official ? rates.filter(r=>r.fulfillment===fulfillment) : [];
    const quote=quotes[fulfillment];
    const officialFees = official ? feesFor(fulfillment,quote) : null;
    const verifiedFees = Array.isArray(officialFees) && officialFees.every(f=>filled(f.amount)||filled(f.percent));
    const feeTemplates = official ? (verifiedFees ? [[{platformFees:officialFees},'平台费率表']] : []) : templates;
    const edit=overrides[fulfillment]||{},fee=otherFees(feeTemplates,edit);
    const percentages=new Set(applicable.map(r=>r.commissionPercent).filter(filled));
    const rate=quote?.combinedPercent!=null ? {value:quote.combinedPercent,source:'Yandex 低价商品综合费率（含配送）'} : official ? (percentages.size===1?{value:[...percentages][0],source:feeBand?bandSource(feeBand):'平台类目佣金'}:{value:null,source:''}) : commission(input,templates,fulfillment,rates,edit);
    const sellerDelivery=fulfillment===({ozon:'RFBS',wb:'DBS',yandex:'DBS'})[input.platform];
    const currentContract=(sellerDelivery || input.sellerMarket==='cn') && input.fulfillment===fulfillment && input.shipping?.mode==='manual' && input.shipping.fulfillment===fulfillment;
    const shippingTemplates=official?(currentContract?[[input,'当前方案']]:[]):templates;
    const wbChina=input.platform==='wb' && input.sellerMarket==='cn';
    const delivery=wbChina?wbChinaDelivery(input,fulfillment,shippingByMode[fulfillment])
      :quote?.shippingRub!=null?{value:quote.shippingRub,source:quote.combinedPercent!=null?'含入综合费率':'平台公开运费'}:shipping(input,shippingTemplates,fulfillment,shippingByMode[fulfillment],edit);
    const platformFees=fee.rows.filter(f=>Number(f.amount)!==0||Number(f.percent)!==0);
    if(filled(delivery.value)&&!delivery.shipping)platformFees.push({label:'单件配送运费（比价）',amount:input.priceCurrency==='CNY'?round6(Number(delivery.value)/Number(input.rubPerCny??10)):delivery.value,percent:0});
    const row={fulfillment,commissionPercent:rate.value,shippingRub:delivery.value,fixedFeesRub:fee.fixedFeesRub!=null&&input.priceCurrency==='CNY'?round6(fee.fixedFeesRub*Number(input.rubPerCny??10)):fee.fixedFeesRub,fixedFeesCny:input.priceCurrency==='CNY'?fee.fixedFeesRub:null,percentFees:fee.percentFees,platformFees,feeBand,
      sources:{commission:rate.source,shipping:delivery.source,fees:fee.source},expenseDetails:fee.rows,expenseNotes:quote?.notes||[],missing:[],input:null,result:null,error:delivery.error||''};
    for(const [key,label] of [['commissionPercent','佣金率'],['shippingRub','配送运费'],['fixedFeesRub','其他固定平台费用'],['percentFees','其他百分比平台费用']]){
      if(!filled(row[key]))row.missing.push(label);
    }
    if(official && quote?.missing?.length)row.missing.push(...quote.missing);
    if(row.missing.length && (!official || !filled(row.commissionPercent) || wbChina && !filled(delivery.value)))return row;
    const conditions=['lengthCm','widthCm','heightCm','weightKg','rateDate','fromCluster','toCluster','yandexPayout','yandexDbsPayment','yandexOrderType','ozonHandover','ozonDispatchWindow','ozonRfbsDelivery','ozonManualCoverage'];
    const shippingInput=Object.fromEntries(conditions.filter(k=>filled(input.shipping?.[k])).map(k=>[k,input.shipping[k]]));
    try{
      const prepared={...input,fulfillment,commissionPercent:rate.value,commissionSource:rate.source,platformFees,
        shipping:{...shippingInput,...(delivery.shipping||{mode:'off'})}};
      const calc=official && feeBand?priceInBand(prepared,feeBand):calculatePricing(prepared);
      if(official && quote?.source && input.platform==='yandex' && input.sellerMarket!=='cn'){
        const actual=platformExpenseQuote({platform:input.platform,fulfillment,shipping:input.shipping,priceRub:calc.result.salePrice});
        if(quote.combinedPercent!==actual.combinedPercent || JSON.stringify(quote.fees)!==JSON.stringify(actual.fees))throw new Error('测算成交价跨越 Yandex 费率档，请调整参考成交价。');
      }
      if(!row.missing.length)row.input=calc.input;
      row.pricedInput=calc.input;
      row.result=calc.result;
    }catch(error){row.error=error.message;}
    return row;
}

export function comparePricingModes(params){
  const {input,bands,official,shippingBands={},shippingByMode={},quotes={}}=params;
  return pricingModes(input).map(mode=>{
    if(!official||input.platform!=='ozon'||!bands?.length)return compareAtRate(params,mode);
    const candidates=bands.map(band=>{
      const priceBand=band.maxInclusive!=null && band.maxInclusive<=300?'low':'high';
      const route=shippingBands[mode]?shippingBands[mode][priceBand]:shippingByMode[mode];
      return compareAtRate({...params,rates:band.rates,feeBand:band,
        shippingByMode:{[mode]:route},quotes},mode);
    });
    const chosen=selectBand(candidates);
    chosen.commissionBands=bands.map(band=>({label:bandSource(band).split(' · ').at(-1),rate:commissionInBand(band,mode)})).filter(b=>b.rate!=null);
    if(!chosen.result && new Set(chosen.commissionBands.map(b=>b.rate)).size>1){
      chosen.commissionPercent=null;
      chosen.sources.commission='按成交价分档';
    }
    if(chosen.result && candidates.some(other=>other.result && other.missing.length>chosen.missing.length && other.result.salePrice<chosen.result.salePrice)){
      chosen.priceNote='较低价格档的费用尚待核实';
    }
    return chosen;
  });
}
