// Shipping tariffs are scoped to the fulfillment model, market and route.
const fail = message => Object.assign(new Error(message), { status: 400 });
const blank = value => value === undefined || value === null || value === '';
const clean = (value, name, max = 300) => {
  if (blank(value)) return '';
  if (typeof value !== 'string' || value.length > max || /[\x00-\x1f\x7f]/.test(value)) throw fail(`${name}格式无效。`);
  return value.trim();
};
function decimal(value, name, { positive = false, optional = false, max = 1e9 } = {}) {
  if (blank(value) && optional) return undefined;
  if (!['string', 'number'].includes(typeof value) || !/^(?:\d+(?:\.\d{0,6})?|\.\d{1,6})$/.test(String(value))) throw fail(`请填写有效的${name}，最多六位小数。`);
  const number = Number(value);
  if (!Number.isFinite(number) || number > max || number < 0 || positive && number === 0) throw fail(`${name}必须${positive ? '大于 0' : '不小于 0'}，且不超过 ${max}。`);
  return number;
}
function day(value) {
  const s = clean(value, '费率日期', 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || !Number.isFinite(Date.parse(s)) || new Date(s).toISOString().slice(0, 10) !== s) throw fail('请填写有效的费率日期。');
  return s;
}
const rounded = value => Math.round((value + Number.EPSILON) * 100) / 100;
const units = value => Math.round(value * 1e9) / 1e9;
export const SHIPPING_DOCS = {
  ozon: 'https://global-help.ozon.com/commissions/ozon-fees/',
  wb: 'https://dev.wildberries.ru/api/swagger/yaml/en/10-rates.yaml',
  yandex: 'https://yandex.ru/dev/market/partner-api/doc/ru/reference/tariffs/calculateTariffs',
};
const dimensions = [ ['lengthCm', '包装长 cm'], ['widthCm', '包装宽 cm'], ['heightCm', '包装高 cm'], ['weightKg', '包装重量 kg'] ];

export const YANDEX_DELIVERY_TYPES = { DELIVERY_TO_CUSTOMER: '配送至买家', CROSSREGIONAL_DELIVERY: '跨地区配送', EXPRESS_DELIVERY: 'Express 配送', MIDDLE_MILE: '干线运输' };

function officialOzonQuote(quote, input) {
  if (!['FBO','FBS'].includes(input.fulfillment) || day(quote.date)!==input.rateDate || !Number.isFinite(Date.parse(quote.asOf))) throw fail('Ozon 物流报价日期或履约方式无效。');
  const expected = ['direct_flow_trans','deliv_to_customer'];
  if(input.fulfillment==='FBS')expected.push('first_mile');
  if(!Array.isArray(quote.components)||quote.components.length!==expected.length)throw fail('Ozon 配送费分项不完整。');
  const components = expected.map(type=>{
    const component=quote.components.find(c=>c?.type===type);
    if(!component)throw fail('缺少 Ozon 配送费分项。');
    const minRub=decimal(component.minRub,'配送分项下限'),maxRub=decimal(component.maxRub,'配送分项上限',{positive:true});
    if(minRub>maxRub)throw fail('Ozon 配送费区间无效。');
    return {type,label:clean(component.label,'配送分项'),minRub,maxRub};
  });
  const minRub=rounded(components.reduce((sum,c)=>sum+c.minRub,0));
  const amountRub=rounded(components.reduce((sum,c)=>sum+c.maxRub,0));
  if(minRub!==quote.minRub || amountRub!==quote.amountRub || amountRub!==Number(input.baseRub))throw fail('Ozon 配送费与官方分项不一致，请重新查询。');
  return {kind:'current-upper',sku:input.sku,fulfillment:input.fulfillment,date:quote.date,asOf:new Date(quote.asOf).toISOString(),minRub,amountRub,components};
}

export function calculateShipping(raw, { platform, sellerMarket, fulfillment, sku, categoryId, rubPerCny } = {}) {
  if (raw === undefined) return null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw fail('运费参数格式无效。');
  const mode = raw.mode || 'off';
  if (!['off', 'manual', 'wb', 'wb-cn', 'yandex', 'ozon','ozon-route'].includes(mode)) throw fail('请选择有效运费计算方式。');
  const input = { mode };
  if(platform==='yandex'){
    for(const [key,options] of Object.entries({yandexPayout:['daily','week1','week2','week4'],yandexDbsPayment:['market','direct'],yandexOrderType:['retail','b2b','laas']})){
      if(blank(raw[key]))continue;
      if(!options.includes(raw[key]))throw fail('请核对 Yandex 收款方式、打款周期和订单类型。');
      input[key]=raw[key];
    }
    if(mode==='off'&&!blank(raw.rateDate))input.rateDate=day(raw.rateDate);
  }
  if (platform === 'ozon') {
    const options = {
      ozonHandover:['sort-piece','sort-self','sort-presorted','pickup','other'],
      ozonDispatchWindow:['standard','seven','long','other'],
      ozonRfbsDelivery:['merchant','ozon-partner-own-pickup','ozon-partner-pickup'],
      ozonManualCoverage:['outbound','through-delivery','all-in']
    };
    for (const [key, values] of Object.entries(options)) {
      if (blank(raw[key]) || key === 'ozonManualCoverage' && mode !== 'manual') continue;
      if (!values.includes(raw[key])) throw fail('请选择有效的 Ozon 交接或配送条件。');
      input[key] = raw[key];
    }
    if (mode !== 'ozon-route') {
      for (const key of ['fromCluster','toCluster']) if (!blank(raw[key])) input[key]=clean(raw[key],'Ozon 线路集群',100);
      if (mode === 'off' && !blank(raw.rateDate)) input.rateDate=day(raw.rateDate);
    }
  }
  for (const [key, label] of dimensions) {
    const n = decimal(raw[key], label, { positive: true, optional: mode === 'off' || mode === 'ozon' || (mode==='ozon-route' && key==='weightKg'), max: 10000 });
    if (n !== undefined) input[key] = String(n);
  }
  const length = Number(input.lengthCm), width = Number(input.widthCm), height = Number(input.heightCm), weight = Number(input.weightKg);
  const volumeLiters = [length, width, height].every(Number.isFinite) ? units(length * width * height / 1000) : null;
  if (mode === 'off') return { input, result: { enabled: false, volumeLiters, amountRub: null } };
  if (mode === 'wb-cn') {
    const quote = raw.quote;
    if (platform !== 'wb' || sellerMarket !== 'cn' || fulfillment !== 'FBS') throw fail('此运费仅适用于 WB 中国跨境 FBS。');
    if (quote?.available !== true) throw fail(quote?.message || '请先获取 WB 中国跨境官方运费。');
    const rateDate = day(raw.rateDate);
    if (quote.platform !== platform || quote.sellerMarket !== sellerMarket || quote.fulfillment !== fulfillment ||
        quote.date !== rateDate || String(quote.categoryId || '') !== String(categoryId || '') ||
        Number(quote.rubPerCny) !== Number(rubPerCny) ||
        dimensions.some(([key]) => Number(quote.dimensions?.[key]) !== Number(input[key]))) {
      throw fail('商品、包装、汇率或费率日期已变化，请重新获取 WB 中国跨境运费。');
    }
    const amountRub = decimal(quote.amountRub, 'WB 跨境配送费 RUB', { positive: true });
    const amountCny = decimal(quote.amountCny, 'WB 跨境配送费 CNY', { positive: true });
    const source = clean(quote.source, '费率来源');
    const warehouse = clean(quote.route, '适用线路');
    const formula = clean(quote.formula, '运费公式', 1000);
    if (!source || !warehouse || !formula || Math.abs(amountCny * Number(rubPerCny) - amountRub) > 0.00500001) {
      throw fail('WB 运费来源或换算金额不一致，请重新获取报价。');
    }
    Object.assign(input, { rateDate, fulfillment, source, warehouse, quote });
    return { input, result: { enabled: true, estimated: true, amountRub, amountCny, volumeLiters, source, warehouse, rateDate, formula, sourceUrl: quote.sourceUrl } };
  }
  if (mode==='ozon-route') {
    const q=raw.quote;
    if (platform!=='ozon'||!['FBO','FBS'].includes(fulfillment)||q?.fulfillment!==fulfillment||q.date!==day(raw.rateDate)||!['low','high'].includes(q.priceBand)||q.priceBand!==raw.priceBand||q.fromCluster!==raw.fromCluster||q.toCluster!==raw.toCluster||Math.abs(volumeLiters-q.volumeLiters)>1e-8||!Number.isFinite(q.volumeLiters)||!Number.isSafeInteger(q.routeCount)||q.routeCount<1) throw fail('包装、线路或费率日期已变化，请重新查询 Ozon 运价。');
    const min=decimal(q.minRub,'运费下限',{positive:true}),max=decimal(q.maxRub,'运费上限',{positive:true});
    if(min>max)throw fail('Ozon 线路运价区间无效。');
    Object.assign(input,{priceBand:q.priceBand,fromCluster:q.fromCluster,toCluster:q.toCluster,source:clean(raw.source,'运价来源'),warehouse:clean(raw.warehouse,'线路'),rateDate:q.date,fulfillment,quote:{...q,minRub:min,maxRub:max}});
    return {input,result:{enabled:true,estimated:true,amountRub:max,volumeLiters,source:input.source,warehouse:input.warehouse,rateDate:q.date,formula:`官方正向运输 ${min}–${max} RUB，按 ${max} RUB 计入，末端及交接另计`}};
  }
  if (mode !== 'manual' && mode !== platform) throw fail('运费报价的平台与当前定价平台不同，请重新查询。');
  input.source = clean(raw.source, '费率来源');
  if (!input.source) throw fail('请填写运费费率来源，例如店铺后台费率表及配送渠道。');
  input.rateDate = day(raw.rateDate);
  if (mode === 'wb' || mode === 'yandex' || mode === 'ozon') {
    input.tariffDate = day(raw.tariffDate);
    if (input.rateDate !== input.tariffDate) throw fail('费率日期已改变，请重新查询平台运费。');
  }
  input.warehouse = clean(raw.warehouse, '仓库或配送渠道', 200);
  if (!input.warehouse) throw fail('请填写运费适用的仓库或配送渠道。');
  input.fulfillment = clean(raw.fulfillment || fulfillment, '运费履约方式', 30);
  if (input.fulfillment !== fulfillment) throw fail('运费费率的履约方式已变化，请重新选择或填写运费参数。');
  input.basis = raw.basis || 'volume';
  if (!['volume', 'weight', 'chargeableWeight', 'fixed'].includes(input.basis)) throw fail('运费计费依据无效。');
  let billableUnits = input.basis === 'volume' ? volumeLiters : weight;
  let dimensionalWeightKg = null;
  if (input.basis === 'chargeableWeight') {
    input.volumeWeightDivisor = String(decimal(raw.volumeWeightDivisor, '体积重除数 cm³/kg', { positive: true }));
    dimensionalWeightKg = units(length * width * height / Number(input.volumeWeightDivisor));
    billableUnits = Math.max(weight, dimensionalWeightKg);
  }
  for (const [key, label, actual] of [['maxWeightKg', '该费率最大重量 kg', weight], ['maxLongestCm', '该费率最长边 cm', Math.max(length, width, height)], ['maxSumCm', '该费率三边和 cm', length + width + height]]) {
    const limit = decimal(raw[key], label, { positive: true, optional: true });
    if (limit !== undefined) {
      input[key] = String(limit);
      if (actual > limit) throw fail(`包装超出${label} ${limit}，请改用适用的配送方案。`);
    }
  }
  const nativeTariff=raw.tariffCurrency==='CNY';
  if(nativeTariff&&(mode!=='manual'||sellerMarket!=='cn')) throw fail('人民币承运费率仅适用于跨境合同报价。');
  const baseCharge=decimal(nativeTariff?raw.baseCny:raw.baseRub,nativeTariff?'首段运费 CNY':'首段运费 RUB');
  const fx=nativeTariff?decimal(rubPerCny,'人民币兑卢布汇率',{positive:true,max:100000}):1;
  if(nativeTariff)Object.assign(input,{tariffCurrency:'CNY',baseCny:String(baseCharge)});
  input.baseRub = String(nativeTariff?units(baseCharge*fx):baseCharge);
  input.multiplier = String(decimal(raw.multiplier ?? '1', '运费系数', { positive: true, max: 10000 }));
  let extraUnits = 0, steps = 0;
  if (input.basis !== 'fixed') {
    input.baseUnits = String(decimal(raw.baseUnits, '首段包含的 L / kg', { positive: true }));
    input.stepUnits = String(decimal(raw.stepUnits, '续段 L / kg', { positive: true }));
    const stepCharge=decimal(nativeTariff?raw.stepCny:raw.stepRub,nativeTariff?'每续段运费 CNY':'每续段运费 RUB');
    if(nativeTariff)input.stepCny=String(stepCharge);
    input.stepRub = String(nativeTariff?units(stepCharge*fx):stepCharge);
    input.rounding = raw.rounding || 'exact';
    if (!['exact', 'ceil'].includes(input.rounding)) throw fail('请选择按实际数量或向上取整计费。');
    extraUnits = Math.max(0, units(billableUnits - Number(input.baseUnits)));
    const count = units(extraUnits / Number(input.stepUnits));
    steps = input.rounding === 'ceil' ? Math.ceil(count) : count;
  }
  if (mode === 'wb') {
    if (!['FBW', 'FBS'].includes(fulfillment) || input.basis !== 'volume' || input.baseUnits !== '1' || input.stepUnits !== '1' || input.rounding !== 'exact' || input.multiplier !== '1') throw fail('WB 官方仓库报价仅支持 FBW / FBS 按实际升数，API 价格已含仓库系数。');
    // The box API does not return the sub-liter price tiers. Do not substitute
    // its first-liter price for those tiers or use it for oversized cargo.
    if (volumeLiters <= 1) throw fail('WB 1 升及以下使用分档价格；当前 API 未返回分档，请按后台该档费率手填。');
    if (weight > 25 || Math.max(length, width, height) > 120 || length + width + height > 200) throw fail('当前 WB 普通包裹试算范围为 25 kg、最长边 120 cm、三边和 200 cm 以内；超限请核对大件专用费率后手填。');
    input.warehouseCoefficientPercent = String(decimal(raw.warehouseCoefficientPercent, 'WB 仓库系数 %', { positive: true }));
  }
  if (mode === 'ozon') {
    const quote = raw.quote;
    if (quote?.kind !== 'current-upper') throw fail('旧方案的历史运费仅供回看，请重新选择平台或承运商报价。');
    if (input.basis !== 'fixed' || input.multiplier !== '1' || quote.fulfillment !== fulfillment || !/^[1-9]\d{0,29}$/.test(raw.sku || '') || quote.sku !== raw.sku || (sku !== undefined && sku !== raw.sku)) throw fail('SKU 或履约方式与 Ozon 配送报价不符，请重新查询。');
    input.sku=raw.sku;
    input.quote=officialOzonQuote(quote,input);
  }
  if (mode === 'yandex') {
    if (!['FBY', 'FBS', 'EXPRESS', 'DBS'].includes(fulfillment) || input.basis !== 'fixed' || input.multiplier !== '1') throw fail('Yandex 报价必须使用原始单件配送金额。');
    const quote = raw.quote;
    if (!quote || typeof quote !== 'object' || Array.isArray(quote)) throw fail('Yandex 运费报价缺少包装与参考价格，请重新查询。');
    input.quote = { referenceSalePrice: String(decimal(quote.referenceSalePrice, '运费参考成交价 RUB', { positive: true })), categoryId: clean(String(quote.categoryId || ''), '类目编号', 30), components: [] };
    if (!/^[1-9]\d*$/.test(input.quote.categoryId)) throw fail('Yandex 运费报价缺少类目编号。');
    if ((!blank(raw.categoryId) && String(raw.categoryId) !== input.quote.categoryId) || (!blank(raw.referenceSalePrice) && Number(raw.referenceSalePrice) !== Number(input.quote.referenceSalePrice))) throw fail('Yandex 类目或参考成交价已改变，请重新查询运费。');
    for (const [key] of dimensions) {
      if (Number(quote[key]) !== Number(input[key])) throw fail('产品包装尺寸或重量已改变，请重新查询 Yandex 运费。');
      input.quote[key] = input[key];
    }
    if (!Array.isArray(quote.components) || !quote.components.length || quote.components.length > 15) throw fail('请至少选择一项 Yandex 配送服务。');
    const types = new Set();
    for (const component of quote.components) {
      if (!YANDEX_DELIVERY_TYPES[component?.type] || types.has(component.type)) throw fail('同类 Yandex 配送报价只能选择一种适用条件。');
      types.add(component.type);
      input.quote.components.push({ type: component.type, amount: decimal(component.amount, 'Yandex 配送费'), condition: clean(component.condition, '配送报价条件', 500) });
    }
    const sum = rounded(input.quote.components.reduce((a, b) => a + b.amount, 0));
    if (sum !== Number(input.baseRub)) throw fail('Yandex 配送分项与合计不一致，请重新选择报价。');
  }
  const first=nativeTariff?input.baseCny:input.baseRub,step=nativeTariff?input.stepCny:input.stepRub;
  const amount=rounded((Number(first) + steps * Number(step || 0)) * Number(input.multiplier));
  const amountRub = nativeTariff?rounded(amount*fx):amount;
  if (!Number.isFinite(amountRub) || amountRub > 1e10) throw fail('计算的运费超出支持范围，请检查费率。');
  return { input, result: { enabled: true, amountRub, ...(nativeTariff?{amountCny:amount}:{}), volumeLiters, dimensionalWeightKg, billableUnits: input.basis === 'fixed' ? null : billableUnits, unit: input.basis === 'volume' ? 'L' : 'kg', extraUnits, steps, formula: input.basis === 'fixed' ? `${first} × ${input.multiplier}` : `(${first} + ${steps} × ${step}) × ${input.multiplier}`, source: input.source, rateDate: input.rateDate, warehouse: input.warehouse, estimated: true, ...(mode==='yandex' ? { referenceSalePrice: Number(input.quote.referenceSalePrice), components: input.quote.components } : {}), ...(mode==='ozon'?{official:input.quote}:{}) } };
}

export { clean, day, decimal, dimensions, fail };
