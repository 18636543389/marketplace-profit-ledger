const tariff = {
  effectiveFrom: '2026-11-11',
  asOf: '2026-11-27',
  source: 'WB 中国跨境官方物流费率表（2026-11-11 生效）',
  sourceUrl: 'https://static-basket-02.wbbasket.ru/vol20/China/warehouse_and_tarrifs/1026.pdf',
  restrictionsUrl: 'https://static-basket-02.wb.ru/vol20/portal/education/instruction/Zapreshennye_tovary_0826.pdf',
  route: '广州标准 · 325999 · 15–30 天',
};

function positiveNumber(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function isoDay(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const day = new Date(value + 'T00:00:00Z');
  return Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === value;
}

export function quoteWbChinaShipping(params = {}) {
  const today = new Date().toLocaleDateString('sv-SE', {timeZone: 'Asia/Shanghai'});
  const date = params.rateDate ?? params.date ?? today;
  const fulfillment = String(params.fulfillment ?? '').trim().toUpperCase();
  const categoryId = String(params.categoryId ?? '');
  const dimensions = {
    lengthCm: positiveNumber(params.lengthCm),
    widthCm: positiveNumber(params.widthCm),
    heightCm: positiveNumber(params.heightCm),
    weightKg: positiveNumber(params.weightKg),
  };
  const rubPerCny = positiveNumber(params.rubPerCny);
  const base = {
    ...tariff, platform: 'wb', sellerMarket: 'cn', reference: true, fulfillment, categoryId,
    date, dimensions, rubPerCny, available: false, amountRub: null, amountCny: null, formula: '',
  };
  if ((params.platform && params.platform !== 'wb') || (params.sellerMarket && params.sellerMarket !== 'cn') || fulfillment !== 'FBS') {
    return {...base, message: '本表适用于 WB 中国跨境 FBS 发货，当前履约方式尚无已核实的对应运价。'};
  }
  if (!isoDay(date) || date < tariff.effectiveFrom || date > today) {
    return {...base, message: '费率日期超出已核实的适用范围。本版 WB 运价自 2026-11-11 起生效。'};
  }
  const {lengthCm, widthCm, heightCm, weightKg} = dimensions;
  if (Object.values(dimensions).includes(null)) {
    return {...base, message: '请填写大于零的包装长、宽、高（cm）和包装重量（kg）。'};
  }
  if (weightKg > 25 || Math.max(lengthCm, widthCm, heightCm) > 120 || lengthCm + widthCm + heightCm > 200) {
    return {...base, message: '包裹超出广州标准 325999 线路限制。单边上限 120 cm，三边合计上限 200 cm，每件上限 25 kg；其他线路须另核。'};
  }
  if (rubPerCny === null || rubPerCny > 100000) {
    return {...base, message: '请检查人民币兑卢布汇率。'};
  }

  const tenths = Math.ceil(weightKg * 10);
  const billableWeightKg = tenths / 10;
  const cnyPerKg = tenths <= 3 ? 58 : 43;
  const cnyPerOrder = tenths <= 3 ? 2 : 8;
  const cnyCents = tenths * cnyPerKg * 10 + cnyPerOrder * 100;
  const rubKopecks = cnyCents * rubPerCny;
  const amountRub = Math.round(rubKopecks + Number.EPSILON * rubKopecks) / 100;
  const amountCny = cnyCents / 100;
  const formula = `实重 ${weightKg} kg 向上进位至 ${billableWeightKg.toFixed(1)} kg × ${cnyPerKg} CNY/kg + ${cnyPerOrder} CNY/单 = ${amountCny.toFixed(2)} CNY × ${rubPerCny} = ${amountRub.toFixed(2)} RUB`;
  return {
    ...base, available: true, amountCny, amountRub, billableWeightKg, cnyPerKg, cnyPerOrder, formula,
    message: '按广州标准线路、每单一件测算。带电商品限 100 Wh，独立电池须向承运商核实包装和收运条件。',
  };
}
