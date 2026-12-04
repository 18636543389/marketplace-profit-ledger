import { clean, day, decimal, dimensions, fail, SHIPPING_DOCS, YANDEX_DELIVERY_TYPES } from '../public/shipping-calculation.js';
export { calculateShipping, SHIPPING_DOCS } from '../public/shipping-calculation.js';

async function requestJson(url, options, fetchImpl) {
  let response;
  try { response = await fetchImpl(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(20_000) }); }
  catch { throw fail('暂时无法连接平台运费服务，请稍后重试。'); }
  if (!response.ok) {
    if ([401, 403].includes(response.status)) throw fail('店铺凭据没有运费查询权限，请检查平台 Token 权限。');
    if ([420, 429].includes(response.status)) throw Object.assign(fail('平台运费查询达到限额，请稍后再试。'), { status: 429 });
    throw fail(`平台运费查询失败（HTTP ${response.status}）。`);
  }
  try { return await response.json(); } catch { throw fail('平台未返回有效的运费数据。'); }
}
const rateNumber = value => {
  const s = String(value ?? '').trim().replace(',', '.');
  return /^\d+(?:\.\d+)?$/.test(s) && Number.isFinite(Number(s)) && Number(s) <= 1e9 ? Number(s) : null;
};

export async function fetchShippingRates({ platform, fulfillment, apiKey, date, shipping = {}, fetchImpl = fetch, ozonClient } = {}) {
  if (!apiKey) throw fail('请先连接当前平台店铺。');
  if (platform==='ozon' && ozonClient) {
    const {fetchOzonShipping}=await import('./pricing-shipping-ozon.mjs');
    return fetchOzonShipping({client:ozonClient,sku:shipping.sku,fulfillment,date:day(date)});
  }
  const asOf = new Date().toISOString();
  if (platform === 'wb') {
    if (!['FBW', 'FBS'].includes(fulfillment)) throw fail('WB 仓库运费 API 只用于 FBW 或 FBS，其他履约方式请手填承运商费率。');
    const rateDate = day(date);
    const data = await requestJson(`https://common-api.wildberries.ru/api/v1/tariffs/box?date=${rateDate}`, { headers: { Authorization: apiKey, Accept: 'application/json' } }, fetchImpl);
    const rows = data?.response?.data?.warehouseList;
    if (!Array.isArray(rows)) throw fail('WB 未返回仓库运费表。');
    const prefix = fulfillment === 'FBS' ? 'boxDeliveryMarketplace' : 'boxDelivery';
    const rates = [];
    for (const row of rows) {
      const baseRub = rateNumber(row?.[`${prefix}Base`]), stepRub = rateNumber(row?.[`${prefix}Liter`]), coefficient = rateNumber(row?.[`${prefix}CoefExpr`]);
      if (baseRub === null || stepRub === null || coefficient === null || coefficient <= 0 || typeof row?.warehouseName !== 'string' || !row.warehouseName.trim()) continue;
      rates.push({ warehouse: clean(row.warehouseName, '仓库名称', 200), baseRub, stepRub, warehouseCoefficientPercent: coefficient });
    }
    if (!rates.length) throw fail('WB 未返回该履约方式可用的仓库费率，不能把缺失费率当作 0。');
    return { platform, fulfillment, source: 'WB 官方仓库运费 API（已含仓库系数）', url: SHIPPING_DOCS.wb, date: rateDate, asOf, rates };
  }
  if (platform === 'yandex') {
    if (!['FBY', 'FBS', 'EXPRESS', 'DBS'].includes(fulfillment)) throw fail('请选择 Yandex 履约方式。');
    const offer = { quantity: 1 };
    for (const [key, label] of dimensions) offer[{ lengthCm: 'length', widthCm: 'width', heightCm: 'height', weightKg: 'weight' }[key]] = decimal(shipping[key], label, { positive: true, max: 10000 });
    offer.price = decimal(shipping.referenceSalePrice, '运费参考成交价 RUB', { positive: true });
    offer.categoryId = decimal(shipping.categoryId, 'Yandex 叶子类目编号', { positive: true, max: Number.MAX_SAFE_INTEGER });
    if (!Number.isSafeInteger(offer.categoryId)) throw fail('Yandex 类目编号必须是正整数。');
    const data = await requestJson('https://api.partner.market.yandex.ru/v2/tariffs/calculate', { method: 'POST', headers: { 'Api-Key': apiKey, 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ parameters: { sellingProgram: fulfillment, currency: 'RUR' }, offers: [offer] }) }, fetchImpl);
    const tariffs = data?.result?.offers?.[0]?.tariffs;
    if (data?.status !== 'OK' || !Array.isArray(tariffs)) throw fail('Yandex 未返回可验证的运费试算结果。');
    const rates = [];
    for (const tariff of tariffs) {
      if (!YANDEX_DELIVERY_TYPES[tariff?.type]) continue;
      const amount = rateNumber(tariff.amount);
      if (amount === null || !['RUR', 'RUB'].includes(tariff.currency)) throw fail('Yandex 配送报价缺少有效的卢布金额。');
      const condition = (Array.isArray(tariff.parameters) ? tariff.parameters : []).map(p => `${clean(String(p.name ?? ''), '条件名', 80)}: ${clean(String(p.value ?? ''), '条件值', 120)}`).join('；');
      rates.push({ type: tariff.type, label: YANDEX_DELIVERY_TYPES[tariff.type], amount, condition: condition.slice(0, 500) });
    }
    if (!rates.length) throw fail('Yandex 未返回适用的配送报价，请核对类目、履约和尺寸；不能据此认定运费为 0。');
    return { platform, fulfillment, source: 'Yandex 官方服务费试算 API', url: SHIPPING_DOCS.yandex, date: asOf.slice(0, 10), asOf, referenceSalePrice: offer.price, categoryId: String(offer.categoryId), dimensions: Object.fromEntries(dimensions.map(([key]) => [key, String(shipping[key])])), rates };
  }
  throw fail('Ozon 运费随渠道、仓库及区域变化；请按所选履约方式的后台费率填写计算参数。');
}
