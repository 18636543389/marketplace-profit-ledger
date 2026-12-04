import { calculateShipping } from './shipping-calculation.js';
const PROMOTION = { ozon: '50', wb: '85', yandex: '80' };
const LIMIT = 100_000_000_000_000n; // RUB/CNY cents; leave room for lossless number output.
const SCALE = 1_000_000n;
const RATE_BASE = 100n * SCALE;
const blank = value => value === undefined || value === null || (typeof value === 'string' && !value.trim());
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const invalid = message => Object.assign(new Error(message), { status: 400 });

function label(value, name, required = false, limit = 120) {
  if (blank(value) && !required) return '';
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > limit || /[\u0000-\u001f\u007f]/.test(text)) {
    throw invalid(name + '必须是有效文本，最多 ' + limit + ' 个字符。');
  }
  return text;
}

function decimal(value, name, defaultValue) {
  if (blank(value)) {
    if (defaultValue === undefined) throw invalid('请填写' + name + '。');
    value = defaultValue;
  }
  if (typeof value !== 'string' && typeof value !== 'number') throw invalid(name + '必须是非负数字。');
  const s = String(value).trim();
  if (!/^(?:\d{1,15}(?:\.\d{0,6})?|\.\d{1,6})$/.test(s)) throw invalid(name + '必须是非负数字，最多六位小数。');
  const [wholeRaw, fractionRaw = ''] = s.split('.');
  const whole = (wholeRaw || '0').replace(/^0+(?=\d)/, '');
  const fraction = fractionRaw.replace(/0+$/, '');
  return { value: BigInt(whole) * SCALE + BigInt(fraction.padEnd(6, '0') || '0'), text: whole + (fraction ? '.' + fraction : '') };
}

function percent(value, name, defaultValue, { positive = false } = {}) {
  const p = decimal(value, name, defaultValue);
  if (p.value > RATE_BASE || (positive && !p.value)) throw invalid(name + (positive ? '必须大于 0% 且不超过 100%。' : '必须在 0% 至 100% 之间。'));
  return p;
}

const ceil = (n, d) => (n + d - 1n) / d;
const rounded = (n, d) => (2n * n + d) / (2n * d);
const atLeastOne = n => n < 1n ? 1n : n;
function within(n) {
  if (n > LIMIT || n < -LIMIT) throw invalid('所需价格或成本超出支持范围，请检查金额、汇率和各项费率。');
  return n;
}
const centsValue = n => Number(within(n)) / 100;
export const yandexPlacementChangeDay = '2027-01-16';
export const yandexPlacementWorkbook = 'https://disk.yandex.ru/i/03Jm5mlRWFJChw';
export const yandexPlacementPending = '请按 2027-01-16 起适用的俄罗斯本土费率表选择并核实具体类目和履约方式。';
export function newYandexPlacementPeriod(day) {
  return (day || new Date().toLocaleDateString('sv-SE',{timeZone:'Europe/Moscow'})) >= yandexPlacementChangeDay;
}

export function calculatePricing(raw) {
  if (!plain(raw)) throw invalid('定价表单格式无效。');
  const { platform } = raw;
  if (typeof platform !== 'string' || !Object.hasOwn(PROMOTION, platform)) throw invalid('请选择 Ozon、WB 或 Yandex 平台。');
  const sellerMarket = raw.sellerMarket ?? 'ru';
  if (!['ru','cn'].includes(sellerMarket)) throw invalid('请选择俄罗斯本土或中国跨境卖家。');
  if (platform==='wb' && sellerMarket==='cn' && raw.shipping?.mode!=='wb-cn') {
    throw invalid('请填写包装长、宽、高和重量，获取 WB 中国跨境官方运费后计算。');
  }
  if (sellerMarket==='cn' && raw.shipping?.mode && !['off','manual','wb-cn'].includes(raw.shipping.mode)) {
    throw invalid('中国跨境方案需要适用于该履约方式的跨境配送报价。');
  }
  const category = label(raw.category, '类目', true, 500);
  const fulfillment = label(raw.fulfillment, '履约方式', true);
  if(platform==='ozon'&&sellerMarket==='cn'&&fulfillment==='GRS')throw invalid('Lotmi GRS 当地分销的适用费率待核。');
  const sku = label(raw.sku, 'SKU', false, 128);
  const name = label(raw.name, '商品名称');
  const officialCategoryId=label(raw.officialCategoryId,'平台类目编号',false,128);
  const referenceSku=label(raw.referenceSku,'参考商品编号',false,128);
  const tariffFloor=blank(raw.tariffFloorRub)?null:decimal(raw.tariffFloorRub,'适用费率档最低成交价');
  const commissionSource = label(raw.commissionSource, '佣金来源') || 'manual';
  if(platform==='yandex' && sellerMarket==='ru' && newYandexPlacementPeriod(raw.shipping?.rateDate) &&
      commissionSource!=='Yandex 低价商品综合费率（含配送）' &&
      !(typeof raw.verifiedYandexPlacementDate==='string' && raw.verifiedYandexPlacementDate>=yandexPlacementChangeDay &&
        raw.verifiedYandexPlacementDate<=(raw.shipping?.rateDate || new Date().toLocaleDateString('sv-SE',{timeZone:'Europe/Moscow'}))))throw invalid(yandexPlacementPending);
  const costCurrency = blank(raw.costCurrency) ? 'CNY' : raw.costCurrency;
  if (!['CNY', 'RUB'].includes(costCurrency)) throw invalid('成本币种只支持 CNY 或 RUB。');
  const rubPerCny = decimal(raw.rubPerCny, '人民币兑卢布汇率', '10');
  if (!rubPerCny.value || rubPerCny.value > 100_000n * SCALE) throw invalid('人民币兑卢布汇率必须大于 0 且不超过 100000。');
  // Existing saved plans store their fixed fee inputs in RUB. New China plans
  // solve in CNY cents; RUB remains available to evaluate official RUB bands.
  const priceCurrency=raw.priceCurrency??'RUB';
  if(!['RUB','CNY'].includes(priceCurrency)||priceCurrency==='CNY'&&sellerMarket!=='cn')throw invalid('定价币种与所选市场不匹配。');
  const yuan=priceCurrency==='CNY', fx=rubPerCny.value;
  const convert=(c,n,d)=>c<0n?-rounded(-c*n,d):rounded(c*n,d);
  const money=c=>centsValue(yuan?convert(c,fx,SCALE):c);
  const cny=c=>centsValue(yuan?c:convert(c,SCALE,fx));
  const floorCents=tariffFloor?within(ceil(tariffFloor.value*100n,yuan?fx:SCALE)):0n;
  const commission = percent(raw.commissionPercent, '佣金费率');
  const promotion = percent(raw.promotionPercent, '成交折扣比例', PROMOTION[platform], { positive: true });
  const amountMode = Object.hasOwn(raw, 'targetProfitAmount') || !Object.hasOwn(raw, 'targetMarginPercent');
  const targetAmount = amountMode ? decimal(raw.targetProfitAmount, '每件目标利润金额') : null;
  const targetCurrency = blank(raw.targetProfitCurrency) ? 'CNY' : raw.targetProfitCurrency;
  if (targetAmount && !['CNY', 'RUB'].includes(targetCurrency)) throw invalid('目标利润币种只支持 CNY 或 RUB。');
  const targetMargin = amountMode ? null : percent(raw.targetMarginPercent, '目标利润率');
  const targetMarginRate = targetMargin?.value ?? 0n;
  const unitRatio=currency=>currency===priceCurrency?[1n,1n]:currency==='CNY'?[fx,SCALE]:[SCALE,fx];
  const [targetMul,targetDiv]=unitRatio(targetCurrency);
  const fixedTarget = targetAmount ? within(ceil(targetAmount.value * targetMul * 100n, SCALE * targetDiv)) : 0n;
  const advertisingPercent = percent(raw.advertisingPercent, '广告费率', '0');
  const advertisingCost = decimal(raw.advertisingCost, '每件固定广告费', '0');
  const advertisingReference = blank(raw.advertisingReferenceSalePrice) ? null : decimal(raw.advertisingReferenceSalePrice, '广告预算参考成交价');
  const purchase = [
    ['productCost', '进货成本'], ['inboundCost', '头程运输'], ['warehouseCost', '海外仓成本'],
  ].map(([key, name]) => ({ key, name, ...decimal(raw[key], name, '0') }));
  const inboundMode = raw.inboundMode ?? 'piece';
  if (!['piece','kg'].includes(inboundMode)) throw invalid('头程计价方式无效。');
  const inboundRate = purchase[1];
  const weight = inboundMode === 'kg' && !blank(raw.shipping?.weightKg) ? decimal(raw.shipping.weightKg, '单件包装重量') : null;
  if (inboundMode === 'kg' && inboundRate.value > 0n && !weight?.value) throw invalid('按公斤计头程运费时，请填写单件包装重量 kg。');
  const suppliedFees = raw.platformFees === undefined ? [] : raw.platformFees;
  if (!Array.isArray(suppliedFees) || suppliedFees.length > 30) throw invalid('平台费用必须为列表，最多 30 项。');
  const fees = suppliedFees.map((fee, i) => {
    if (!plain(fee)) throw invalid('第 ' + (i + 1) + ' 项平台费用格式无效。');
    const amount = decimal(fee.amount, '单件平台费用', '0');
    const rate = percent(fee.percent, '平台费用费率', '0');
    const text = label(fee.label, '平台费用名称') || '平台费用 ' + (i + 1);
    return { label: text, amount, rate };
  });
  const fixedRub = amount => within(rounded(amount * 100n, SCALE));
  const fixedAdvertising = fixedRub(advertisingCost.value);
  const referenceCents = advertisingReference ? fixedRub(advertisingReference.value) : null;
  if (referenceCents === 0n) throw invalid('广告预算参考成交价必须至少为 0.01 '+priceCurrency+'。');
  const [costMul,costDiv]=unitRatio(costCurrency);
  const fixedParts = purchase.map(part => ({ label: part.name, cents: part.key === 'inboundCost' && inboundMode === 'kg'
    ? within(rounded(part.value * (weight?.value || 0n) * costMul * 100n, SCALE*SCALE*costDiv))
    : within(rounded(part.value * costMul * 100n, SCALE*costDiv)) }));
  const shipping = calculateShipping(raw.shipping, { platform, sellerMarket, fulfillment, sku, categoryId: officialCategoryId, rubPerCny: rubPerCny.text });
  if (shipping?.result.enabled) {
    const duplicate = fees.find(fee => ['物流与末端配送', '正向或反向物流', '配送与末端服务', '平台配送运费（尺寸/重量）'].includes(fee.label) && (fee.amount.value || fee.rate.value));
    if (duplicate) throw invalid(`已启用尺寸运费，请移除平台费用中的「${duplicate.label}」以免重复扣费；如需退货摊销，请单独命名。`);
    const amount=shipping.result.amountCny;
    const cents=yuan&&Number.isFinite(amount)?fixedRub(decimal(amount,'平台运费').value):
      within(rounded(decimal(shipping.result.amountRub,'平台运费').value*100n,yuan?fx:SCALE));
    fixedParts.push({ label: '平台配送运费（尺寸/重量）', cents });
  }
  const deductions = [
    { label: '平台佣金', rate: commission.value, cents: 0n },
    ...fees.map(fee => ({ label: fee.label, rate: fee.rate.value, cents: fixedRub(fee.amount.value) })),
    { label: '广告费用', rate: advertisingPercent.value, cents: fixedAdvertising },
  ];
  const rates = deductions.reduce((sum, part) => sum + part.rate, 0n);
  const headroom = RATE_BASE - rates - targetMarginRate;
  if (headroom <= 0n) throw invalid(amountMode ? '佣金和按比例花费的合计必须低于 100%。' : '佣金、按比例花费和目标利润率的合计必须低于 100%。');
  const variableCount = BigInt(deductions.filter(part => part.rate).length);
  const fixed = fixedParts.concat(deductions).reduce((sum, part) => sum + part.cents, 0n);
  const costAt = sale => fixed + deductions.reduce((sum, part) => sum + rounded(sale * part.rate, RATE_BASE), 0n);
  const retained = RATE_BASE - targetMarginRate;
  const requiredAt = sale => costAt(sale) + fixedTarget;
  const meets = sale => sale > 0n && sale * retained >= requiredAt(sale) * RATE_BASE;
  // At most half a cent rounding error per percentage item. Start at a lower
  // bound and jump over prices that cannot pay even the current deductions.
  const denominator = 2n * headroom;
  const minimumFixed = fixed + fixedTarget;
  const lower = within(atLeastOne(ceil((minimumFixed * 2n > variableCount ? minimumFixed * 2n - variableCount : 0n) * RATE_BASE, denominator)));
  const safeUpper = () => {
    const bound=within(atLeastOne(ceil((minimumFixed * 2n + variableCount) * RATE_BASE, denominator)));
    return bound>floorCents?bound:floorCents;
  };
  let minimum = lower>floorCents?lower:floorCents;
  for (let i = 0; !meets(minimum) && i < 1024; i++) minimum = within(ceil(requiredAt(minimum) * RATE_BASE, retained));
  const exactMinimum = meets(minimum);
  if (!exactMinimum) minimum = safeUpper();
  const saleAt = list => rounded(list * promotion.value, RATE_BASE);
  // Round the list price up from the required sale. If the discounted amount
  // moves to a cent where several fees round up, recheck and advance again.
  let listPrice = within(ceil(minimum * RATE_BASE, promotion.value));
  let salePrice = saleAt(listPrice);
  for (let i = 0; !meets(salePrice) && i < 1024; i++) {
    const needed = ceil(requiredAt(salePrice) * RATE_BASE, retained);
    listPrice = within(ceil(needed * RATE_BASE, promotion.value));
    salePrice = saleAt(listPrice);
  }
  if (!meets(salePrice)) {
    listPrice = within(ceil(safeUpper() * RATE_BASE, promotion.value));
    salePrice = saleAt(listPrice);
  }
  if (shipping?.input.mode === 'ozon-route') {
    const lowPrice = salePrice <= 30_000n;
    if (lowPrice !== (shipping.input.priceBand === 'low')) {
      throw invalid(`活动成交价 ${money(salePrice).toFixed(2)} RUB 与运价档不符。请选择「${lowPrice ? '不超过 300 RUB' : '超过 300 RUB'}」并重新查询运费。`);
    }
  }
  const totalCost = costAt(salePrice);
  const profit = salePrice - totalCost;
  const targetAt = sale => amountMode ? fixedTarget : ceil(sale * targetMarginRate, RATE_BASE);
  const targetProfit = targetAt(salePrice);
  const advertisingSale = referenceCents ?? salePrice;
  const advertisingCapacity = advertisingSale - costAt(advertisingSale) + fixedAdvertising - targetAt(advertisingSale);
  const fixedAdvertisingHeadroom = advertisingCapacity - fixedAdvertising;
  // Keep percentage advertising in costAt; remove only the fixed advertising
  // input to find how much can be spent at this unchanged transaction price.
  const beforeFixedAdvertising = advertisingSale - costAt(advertisingSale) + fixedAdvertising;
  const advertisingPercentageCost = rounded(advertisingSale * advertisingPercent.value, RATE_BASE);
  const advertisingScenario = target => {
    const budget = beforeFixedAdvertising - target;
    const feasible = budget >= 0n;
    return {
      feasible,
      fixedAdvertisingRub: feasible ? money(budget) : null,
      fixedAdvertisingCny: feasible ? cny(budget) : null,
      profitRub: money(target), profitCny: cny(target),
      shortfallRub: money(feasible ? 0n : -budget), shortfallCny: cny(feasible ? 0n : -budget),
    };
  };
  const advertisingBudget = {
    referenceSource: advertisingReference ? 'reference' : 'calculated',
    salePriceRub: money(advertisingSale), salePriceCny: cny(advertisingSale),
    percentageAdvertisingRub: money(advertisingPercentageCost), percentageAdvertisingCny: cny(advertisingPercentageCost),
    otherCostsRub: money(costAt(advertisingSale) - fixedAdvertising - advertisingPercentageCost),
    otherCostsCny: cny(costAt(advertisingSale) - fixedAdvertising - advertisingPercentageCost),
    profitBeforeFixedAdvertisingRub: money(beforeFixedAdvertising), profitBeforeFixedAdvertisingCny: cny(beforeFixedAdvertising),
    currentFixedAdvertisingRub: money(fixedAdvertising), currentFixedAdvertisingCny: cny(fixedAdvertising),
    currentProfitRub: money(beforeFixedAdvertising - fixedAdvertising), currentProfitCny: cny(beforeFixedAdvertising - fixedAdvertising),
    target: advertisingScenario(targetAt(advertisingSale)),
    breakEven: advertisingScenario(0n),
    lossScenarios: Array.from({ length: 50 }, (_, index) => {
      const lossPercent = index + 1;
      // An advertised loss ceiling must never be exceeded by cent rounding.
      const loss = advertisingSale * BigInt(lossPercent) / 100n;
      return { lossPercent, lossRub: money(loss), lossCny: cny(loss), ...advertisingScenario(-loss) };
    }),
  };
  const breakdown = [
    ...fixedParts.concat(deductions.map(part=>({...part,cents:part.cents+rounded(salePrice*part.rate,RATE_BASE)})))
      .map(part=>({label:part.label,amount:money(part.cents),amountCny:cny(part.cents)})),
  ];
  return {
    input: {
      platform, sellerMarket, ...(raw.priceCurrency?{priceCurrency}:{}), ...(sellerMarket==='cn'?{crossborderFeesConfirmed:raw.crossborderFeesConfirmed===true}:{}),
      category, fulfillment, sku, name, commissionSource, costCurrency, rubPerCny: rubPerCny.text,
      ...(platform==='yandex' && sellerMarket==='ru' && raw.verifiedYandexPlacementDate ? {verifiedYandexPlacementDate:raw.verifiedYandexPlacementDate}:{}),
      ...(officialCategoryId?{officialCategoryId}:{}),...(referenceSku?{referenceSku}:{}),
      ...(tariffFloor?{tariffFloorRub:tariffFloor.text}:{}),
      commissionPercent: commission.text, promotionPercent: promotion.text,
      ...(targetAmount ? { targetProfitAmount: targetAmount.text, targetProfitCurrency: targetCurrency } : { targetMarginPercent: targetMargin.text }),
      advertisingCost: advertisingCost.text, advertisingPercent: advertisingPercent.text,
      ...(advertisingReference ? { advertisingReferenceSalePrice: advertisingReference.text } : {}),
      ...Object.fromEntries(purchase.map(part => [part.key, part.text])),
      ...(raw.inboundMode != null ? {inboundMode} : {}),
      platformFees: fees.map(fee => ({ label: fee.label, amount: fee.amount.text, percent: fee.rate.text })),
      ...(shipping ? { shipping: shipping.input } : {}),
    },
    result: {
      priceCurrency, rubPerCny:rubPerCny.text, salePrice: money(salePrice), listPrice: money(listPrice), minimumSalePrice: exactMinimum ? money(minimum) : null, minimumSalePriceCny:exactMinimum?cny(minimum):null,
      salePriceCny: cny(salePrice), listPriceCny: cny(listPrice), profit: money(profit), profitCny: cny(profit),
      targetMode: amountMode ? 'amount' : 'margin', targetProfitRub: money(targetProfit), targetProfitCny: cny(targetProfit),
      advertisingReferenceSalePriceRub: money(advertisingSale),
      maxFixedAdvertisingRub: money(advertisingCapacity > 0n ? advertisingCapacity : 0n),
      advertisingProfitShortfallRub: money(advertisingCapacity < 0n ? -advertisingCapacity : 0n),
      fixedAdvertisingHeadroomRub: money(fixedAdvertisingHeadroom),
      advertisingBudget,
      marginPercent: Number(rounded(profit * 10_000n, salePrice)) / 100,
      totalCost: money(totalCost), totalCostCny:cny(totalCost), breakdown,
      ...(inboundMode === 'kg' ? {inbound:{unit:'kg',rate:inboundRate.text,weightKg:weight?.text ?? null,currency:costCurrency,amountRub:money(fixedParts[1].cents)}} : {}),
      ...(shipping ? { shipping: shipping.result } : {}),
    },
  };
}
