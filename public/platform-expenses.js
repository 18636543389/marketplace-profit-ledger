const ozonSources = {
  acquiring: 'https://seller.ozon.ru/media/beginners/za-chto-platyat-prodavcy-na-ozon/',
  lastMile: 'https://seller.ozon.ru/media/money/kak-poschitat-rashody-na-hranenie-i-dostavku-tovarov/',
  handover: 'https://seller.ozon.ru/media/news/fbo-i-fbs-obnovim-tarify-na-logistiku-i-drugie-uslugi/',
  pickup: 'https://seller.ozon.ru/media/money/kak-pomogaem-postradavshim-ot-atak-na-obuekty-ozon/',
  dispatch: 'https://seller.ozon.ru/media/news/fbs-otmenim-rek-slot-s-2611/',
  dispatchExamples: 'https://seller.ozon.ru/media/news/fbs-vremja-na-otgruzku-nachnjot-uchityvat-vse-dni-nedeli/',
  rfbs: 'https://seller.ozon.ru/media/news/realfbs-o-dostavke-v-pvz-ozon/',
  rfbsShipment: 'https://seller.ozon.ru/media/news/snizhennye-tarify-ozon-logistiki-i-drugie-izmeneniya-v-dogovore/'
};
export const YANDEX_JANUARY_TARIFF_DATE='2027-01-16';
const yandexJanuaryNotice='https://partner.market.yandex.ru/news?directPostFeedId=a49da2a7b0e143e9b2b4abec14e5182d';
const foreignClusters = new Set(['Алматы','Армения','Астана','Беларусь','Кыргызстан','Узбекистан','Азербайджан','Грузия','Туркменистан']);
const ozonGeneratedPrefixes = ['Ozon 银行收单（','Ozon 俄罗斯境内末段配送（','Ozon 分拣中心交接（','Ozon FBS 网点交接（','Ozon FBS 发货时长（','Ozon Partners 提货点末段（','Ozon realFBS 服务费（','Ozon realFBS 代理费（'];

export const isOzonPublicFee = fee => ozonGeneratedPrefixes.some(prefix=>fee?.label?.startsWith(prefix));

function ozonExpenses(fulfillment, shipping, day, base, existingFees) {
  const quote = {...base, source:ozonSources.acquiring, asOf:'2026-11-26', notes:[], generatedPrefixes:ozonGeneratedPrefixes};
  const today = new Intl.DateTimeFormat('en-CA', {timeZone:'Europe/Moscow'}).format(new Date());
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day > today ||
      !Number.isFinite(Date.parse(day)) || new Date(day).toISOString().slice(0,10) !== day) {
    quote.missing.push('所选日期缺少已核实的 Ozon 附加费用规则');
    return quote;
  }
  const foreign = foreignClusters.has(shipping.fromCluster) || foreignClusters.has(shipping.toCluster);
  const rfbsMethod = {
    merchant:'服务费',
    'ozon-partner-own-pickup':'代理费',
    'ozon-partner-pickup':'代理费'
  }[shipping.ozonRfbsDelivery];
  if (fulfillment === 'RFBS' && !foreign && day >= '2026-01-01' && typeof rfbsMethod === 'string') {
    const manuallyPriced = existingFees.some(f => /^(?:ozon\s*)?r(?:eal)?fbs\s*(?:每票|发运|平台)?(?:服务费|代理费)$/i.test(f?.label?.trim()) && Number(f.amount) > 0);
    if (!manuallyPriced) quote.fees.push({label:'Ozon realFBS '+rfbsMethod+'（按发运件，每票一件）',amount:20,percent:0,basis:'published',sourceUrl:ozonSources.rfbsShipment});
  }
  if (day < '2026-09-29') {
    quote.missing.push('所选日期缺少已核实的 Ozon 附加费用规则');
    return quote;
  }
  quote.notes.push('俄罗斯本土标准销售，一票一件、在线支付、正常签收。仓储超期、退货和可选服务另计。');
  const hasManualFee = label => existingFees.some(f=>f?.label===label && [f.amount,f.percent].some(n=>n!=null && String(n).trim()!==''));
  if (!hasManualFee('单列支付服务费')) quote.fees.push({label:'Ozon 银行收单（按官方示例预算，实际随付款银行）', percent:1.5, amount:0, basis:'estimate', sourceUrl:ozonSources.acquiring});
  if (foreign) {
    quote.missing.push('跨境线路的末段配送及交接费用');
    return quote;
  }
  if (fulfillment === 'FBS' && day >= '2026-11-26') {
    const window = shipping.ozonDispatchWindow;
    const percent = window === 'standard' ? 0 : window === 'seven' ? 0.25 : 3;
    const exact = ['standard','seven','long'].includes(window);
    const label = {standard:'不超过 6 小时',seven:'7 小时',long:'超过 17.5 小时'}[window] || '按最高档预算';
    quote.fees.push({label:'Ozon FBS 发货时长（'+label+'）',percent,amount:0,basis:exact?'published':'cap',sourceUrl:window==='seven'||window==='long'?ozonSources.dispatchExamples:ozonSources.dispatch});
  } else if (fulfillment === 'FBS' && day >= '2026-11-19') {
    quote.missing.push('FBS 发货时长规则试行期间的卖家适用状态');
  }
  const components = shipping.mode === 'ozon' && shipping.fulfillment === fulfillment ? shipping.quote?.components || [] : [];
  const manual = shipping.mode === 'manual' && shipping.fulfillment === fulfillment;
  const bundledTransport = manual && ['through-delivery','all-in'].includes(shipping.ozonManualCoverage) || hasManualFee('物流与末端配送');
  const includesLastMile = bundledTransport || components.some(c=>c.type==='deliv_to_customer'||['29','98'].includes(c.code));
  const includesHandover = manual && shipping.ozonManualCoverage === 'all-in' || components.some(c=>c.type==='first_mile') || hasManualFee('平台履约与分拣');
  if (manual && !shipping.ozonManualCoverage) {
    quote.missing.push('承运运费包含的配送及交接环节');
    return quote;
  }
  if (fulfillment === 'RFBS') {
    if (includesLastMile && typeof rfbsMethod === 'string') return quote;
    switch (shipping.ozonRfbsDelivery) {
      case 'merchant':
        quote.notes.push('卖家自送或自签承运商，配送按自有成本或合同报价。');
        break;
      case 'ozon-partner-own-pickup':
        quote.fees.push({label:'Ozon Partners 提货点末段（Ozon 承运，已含在运费内）', percent:0, amount:0, basis:'included', sourceUrl:ozonSources.rfbs});
        break;
      case 'ozon-partner-pickup':
        quote.fees.push({label:'Ozon Partners 提货点末段（合作方承运，按上限预算）', percent:0, amount:25, basis:'cap', sourceUrl:ozonSources.rfbs});
        break;
      default:
        quote.missing.push('rFBS 承运方式及适用的末段配送费');
    }
    return quote;
  }
  if (!includesLastMile) quote.fees.push({label:'Ozon 俄罗斯境内末段配送（按上限预算）', percent:0, amount:25, basis:'cap', sourceUrl:ozonSources.lastMile});
  if (fulfillment === 'FBS' && !includesHandover) {
    const handover = shipping.ozonHandover;
    if (handover === 'sort-piece' || handover === 'sort-self' || handover === 'sort-presorted') {
      const label = {'sort-piece':'逐件或委托验收','sort-self':'自助验收','sort-presorted':'符合条件的预分拣交接'}[handover];
      quote.fees.push({label:'Ozon 分拣中心交接（'+label+'）', percent:0, amount:handover === 'sort-piece' ? 10 : 0, basis:'published', sourceUrl:ozonSources.handover});
    } else if (handover === 'pickup') {
      quote.fees.push({label:'Ozon FBS 网点交接（自提点或收货点）',percent:0,amount:10,basis:'published',sourceUrl:ozonSources.pickup});
    } else {
      quote.missing.push('FBS 交接方式及网点处理费');
    }
  }
  return quote;
}

// Public Russian domestic tariffs. Store-specific services require further inputs.
export function platformExpenseQuote({platform,sellerMarket='ru',fulfillment,shipping={},priceRub,date,platformFees=[],crossborderFeesConfirmed=false}){
  const day=date||shipping?.rateDate||new Date().toLocaleDateString('sv-SE',{timeZone:'Europe/Moscow'});
  const base={fees:[],missing:[],shippingRub:null,combinedPercent:null,source:''};
    if(sellerMarket==='cn')return {...base,missing:crossborderFeesConfirmed===true?[]:['跨境合同适用的附加服务费']};
  if(platform==='ozon' && ['FBO','FBS','RFBS'].includes(fulfillment))return ozonExpenses(fulfillment,shipping||{},day,base,platformFees);
  if(platform!=='yandex'||!['FBY','FBS','DBS'].includes(fulfillment))return base;
  const source='https://yandex.ru/support/marketplace/ru/introduction/rates/models/'+fulfillment.toLowerCase();
  const quote={...base,source,notes:[],generatedPrefixes:['Yandex 代收','Yandex 打款','Yandex 末端配送','Yandex FBY 仓储','Yandex 平台配送','Yandex 拣配与分拨','Yandex 法人买家配送']};
  const validDay=/^\d{4}-\d{2}-\d{2}$/.test(day)&&Number.isFinite(Date.parse(day))&&new Date(day).toISOString().slice(0,10)===day;
  const january=validDay && day>=YANDEX_JANUARY_TARIFF_DATE && ['FBY','FBS'].includes(fulfillment);
  if(!validDay || !january && (day<'2026-11-26'||day>'2026-12-31')){quote.missing.push('所选日期缺少已核实的 Yandex 运费规则');return quote;}
  const orderType=shipping.yandexOrderType || 'retail';
  if(!january && fulfillment!=='DBS' && orderType!=='retail'){
    quote.missing.push('该日期适用的法人或 LAAS 订单费率');
    return quote;
  }
  if(january){
    quote.source=yandexJanuaryNotice;
    quote.missing.push('该日期适用的代收与打款费');
    if(orderType==='b2b'){
      const price=Number(priceRub);
      if(Number.isFinite(price)&&price>0){
        quote.fees.push(price<=20000?{label:'Yandex 法人买家配送（5%，最高 1000 RUB）',percent:5,amount:0,sourceUrl:yandexJanuaryNotice}:
          {label:'Yandex 法人买家配送（已达 1000 RUB 上限）',percent:0,amount:1000,sourceUrl:yandexJanuaryNotice});
      }else quote.missing.push('法人买家配送参考成交价');
      quote.missing.push('法人订单的其他履约费用');
      return quote;
    }
    if(orderType!=='retail'){
      quote.missing.push(orderType==='laas'?'LAAS 合同配送及服务费':'适用的订单类型');
      return quote;
    }
    quote.notes.push('按订单创建日适用俄罗斯本土普通零售订单费率。');
  }
  const acquiring='https://yandex.ru/support/marketplace/ru/introduction/rates/acquiring';
  const viaMarket=fulfillment!=='DBS' || shipping.yandexDbsPayment==='market';
  if(viaMarket && !january){
    quote.fees.push({label:'Yandex 代收（每单每个不同 SKU）',amount:0.12,percent:0,sourceUrl:acquiring});
    const percent={daily:3.3,week1:2.8,week2:2.3,week4:1.6}[shipping.yandexPayout];
    if(typeof percent==='number')quote.fees.push({label:'Yandex 打款服务费',percent,amount:0,sourceUrl:acquiring});
    else quote.missing.push('Yandex 打款周期');
    quote.notes.push('按每单一件计代收；同一单同一 SKU 多件合计收取 0.12 ₽。');
  }
  if(fulfillment==='DBS'){
    if(shipping.yandexDbsPayment==='direct'){
      quote.fees.push({label:'Yandex 代收及打款（买家直接付给卖家）',amount:0,percent:0,sourceUrl:acquiring});
    }else if(!viaMarket)quote.missing.push('DBS 收款方式');
    if(!(shipping.mode==='manual' && shipping.fulfillment==='DBS'))quote.missing.push('DBS 卖家配送合同运费');
    return quote;
  }
  const sides=['lengthCm','widthCm','heightCm'].map(k=>Number(shipping?.[k]));
  if(!sides.every(s=>Number.isFinite(s)&&s>0&&s<=10000)){quote.missing.push('单件包装长宽高');return quote;}
  const liters=Math.ceil(Number((sides.reduce((a,b)=>a*b)/1000).toFixed(9)));
  const sale=Number(priceRub);
  if(!Number.isFinite(sale)||sale<=0){quote.missing.push('参考成交价及适用运费档');return quote;}
  if(sale<=(january?500:300) && liters<=5){
    quote.combinedPercent=42;
    quote.shippingRub=0;
  }else if(january){
    quote.shippingRub=Math.min(5500,92+13*Math.min(199,Math.max(0,liters-1))+9*Math.max(0,liters-200));
    const weight=Number(shipping.weightKg);
    if(Number.isFinite(weight)&&weight>0&&weight<=10000){
      const band=[[1,10],[2,20],[3,40],[5,60],[10,120],[20,160],[Infinity,220]].find(([upper])=>weight<upper);
      quote.fees.push({label:'Yandex 拣配与分拨（每件按包装重量）',amount:band[1],percent:0,sourceUrl:yandexJanuaryNotice});
    }else quote.missing.push('单件包装重量与拣配分拨费');
  }else{
    const mid=Math.min(5500,92+8*Math.min(199,Math.max(0,liters-1))+5*Math.max(0,liters-200));
    // Keep the price-dependent final mile identifiable for the sale-price recheck.
    quote.shippingRub=mid;
    quote.fees.push(sale<=20000?{label:'Yandex 末端配送（5%，最高 1000 RUB）',percent:5,amount:0}:
      {label:'Yandex 末端配送（已达 1000 RUB 上限）',percent:0,amount:1000});
  }
  if(fulfillment==='FBY' && !january)quote.fees.push({label:'Yandex FBY 仓储（本期免收）',amount:0,percent:0});
  if(fulfillment==='FBY' && january)quote.missing.push('该日期适用的 FBY 仓储费');
  quote.missing.push(fulfillment==='FBY'?'入仓及可选服务按适用条件核对':'交接方式及揽收费');
  return quote;
}
