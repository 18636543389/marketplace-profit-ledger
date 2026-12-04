import test from 'node:test';
import assert from 'node:assert/strict';

test('CNY plans solve in yuan cents and only convert official RUB thresholds or explicitly RUB costs',()=>{
  const input={platform:'ozon',sellerMarket:'cn',priceCurrency:'CNY',category:'battery',fulfillment:'RFBS',costCurrency:'CNY',
    productCost:'10.03',targetProfitAmount:'1.29',targetProfitCurrency:'CNY',commissionPercent:'13.8',promotionPercent:50,
    advertisingPercent:4,advertisingCost:2,platformFees:[{label:'合同收费',amount:'0.15'}],
    shipping:{mode:'manual',fulfillment:'RFBS',basis:'fixed',baseCny:'3.12',tariffCurrency:'CNY',lengthCm:5,widthCm:4,heightCm:3,
      weightKg:1,multiplier:1,rateDate:'2026-12-03',source:'承运报价',warehouse:'实测线路'}};
  const first=calculatePricing({...input,rubPerCny:'9.1'}),second=calculatePricing({...input,rubPerCny:'10.375'});
  assert.equal(first.result.profitCny,1.29);
  for(const key of ['profitCny','listPriceCny','salePriceCny','totalCostCny','minimumSalePriceCny'])
    assert.equal(first.result[key],second.result[key]);
  assert.equal(first.result.shipping.amountCny,3.12);
  assert.equal(first.result.breakdown.find(r=>r.label==='广告费用').amountCny,Math.round((2+first.result.salePriceCny*.04)*100)/100);
  assert.deepEqual(calculatePricing(first.input),first);
  const band=calculatePricing({...input,rubPerCny:'9.1',tariffFloorRub:'1500.01'}).result;
  assert.ok(band.salePrice>=1500.01);
  assert.throws(()=>calculatePricing({...input,sellerMarket:'ru'}),/定价币种/);
  assert.throws(()=>calculatePricing({...input,fulfillment:'GRS'}),/GRS/);
});
import { calculatePricing } from '../src/pricing.mjs';

const base = { platform: 'ozon', category: 'Batteries', fulfillment: 'FBS', commissionPercent: 0, targetMarginPercent: 0, costCurrency: 'RUB' };

test('platform defaults are sale to list ratios and do not set commission', () => {
  for (const [platform, fraction, expectedList] of [['ozon', '50', 170], ['wb', '85', 100], ['yandex', '80', 106.25]]) {
    const { input, result } = calculatePricing({ ...base, platform, sku: '0005', productCost: 85 });
    assert.equal(input.promotionPercent, fraction);
    assert.equal(input.commissionSource, 'manual');
    assert.equal(input.sku, '0005');
    assert.equal(input.rubPerCny, '10');
    assert.equal(result.salePrice, 85);
    assert.equal(result.listPrice, expectedList);
    assert.equal(result.profit, 0);
  }
});

test('each fee and CNY cost rounds independently; the resulting price meets the exact margin', () => {
  const { input, result } = calculatePricing({
    ...base, costCurrency: 'CNY', rubPerCny: '9.5500', commissionPercent: '15', targetMarginPercent: 20,
    productCost: '20.125', inboundCost: 3.5, warehouseCost: '2', advertisingCost: '4.125', advertisingPercent: 5,
    platformFees: [{ label: 'Logistics', amount: 35, percent: '2.5' }, { label: 'Payment', percent: 1.3 }],
  });
  assert.equal(input.rubPerCny, '9.55');
  assert.deepEqual(input.platformFees, [{ label: 'Logistics', amount: '35', percent: '2.5' }, { label: 'Payment', amount: '0', percent: '1.3' }]);
  assert.equal(result.minimumSalePrice, 505.08);
  assert.equal(result.salePrice, 505.08);
  assert.equal(result.listPrice, 1010.16);
  assert.equal(result.totalCost, 404.06);
  assert.equal(result.profit, 101.02);
  assert.equal(result.salePriceCny, 52.89);
  assert.equal(result.listPriceCny, 105.78);
  assert.equal(result.profitCny, 10.58);
  assert.equal(result.marginPercent, 20);
  assert.deepEqual(result.breakdown.map(row => row.amount), [192.19, 33.43, 19.1, 75.76, 47.63, 6.57, 29.38]);
});

test('a rounded discounted sale can miss its target even above the mathematical minimum', () => {
  const { result } = calculatePricing({ ...base, platform: 'wb', productCost: '0.07', commissionPercent: 2, targetMarginPercent: 70 });
  // 0.24 RUB meets target, but rounding the list price up turns it into 0.25 RUB.
  // At 0.25, the 2% charge first rounds to 0.01; 0.26 also misses the target.
  assert.equal(result.minimumSalePrice, 0.24);
  assert.equal(result.listPrice, 0.32);
  assert.equal(result.salePrice, 0.27);
  assert.equal(result.totalCost, 0.08);
  assert.equal(result.profit, 0.19);
  assert.equal(result.marginPercent, 70.37);
});

test('canonical numeric strings recalculate identically after saving', () => {
  const calculation = calculatePricing({
    ...base, category: '  Batteries  ', commissionSource: ' Official sheet ', name: 'Example', promotionPercent: 95,
    productCost: '.5', platformFees: [{ label: '', amount: '', percent: null }],
  });
  assert.equal(calculation.input.category, 'Batteries');
  assert.equal(calculation.input.commissionSource, 'Official sheet');
  assert.deepEqual(calculatePricing(JSON.parse(JSON.stringify(calculation.input))), calculation);
});

test('per-item target profit defaults to CNY, rounds the target up and overrides a legacy percentage', () => {
  const calculation = calculatePricing({
    ...base, commissionPercent: 10, targetMarginPercent: 99, targetProfitAmount: '8.001', rubPerCny: 10,
    productCost: 50, advertisingCost: 5, advertisingPercent: 5, platformFees: [{ label: 'Dispatch', amount: 2 }],
  });
  const { input, result } = calculation;
  assert.equal(input.targetProfitAmount, '8.001');
  assert.equal(input.targetProfitCurrency, 'CNY');
  assert.ok(!Object.hasOwn(input, 'targetMarginPercent'));
  assert.equal(result.targetMode, 'amount');
  assert.equal(result.targetProfitRub, 80.01);
  assert.equal(result.salePrice, 161.19);
  assert.equal(result.listPrice, 322.38);
  assert.equal(result.profit, 80.01);
  assert.equal(result.maxFixedAdvertisingRub, 5);
  assert.equal(result.fixedAdvertisingHeadroomRub, 0);
  assert.deepEqual(calculatePricing(input), calculation);
  const zero = calculatePricing({ ...base, targetProfitAmount: 0, targetProfitCurrency: 'RUB', productCost: 25 });
  assert.equal(zero.result.salePrice, 25);
  assert.equal(zero.result.targetProfitRub, 0);
  assert.equal(zero.result.profit, 0);
  assert.throws(() => calculatePricing({ ...base, targetProfitAmount: '', targetMarginPercent: 20 }), /目标利润金额/);
});

test('reference price controls the fixed advertising budget, including an existing deficit, without repricing', () => {
  const input = {
    ...base, targetProfitAmount: 20, targetProfitCurrency: 'RUB', commissionPercent: 10, productCost: 40,
    advertisingCost: '7.005', advertisingPercent: 5, platformFees: [{ label: 'Fulfillment', amount: '9.999' }],
  };
  const automatic = calculatePricing(input).result;
  for (const [benchmark, budget, headroom, shortfall] of [[100, 15, 7.99, 0], [75, 0, -13.26, 6.25], [86, 3.1, -3.91, 0]]) {
    const { input: normalized, result } = calculatePricing({ ...input, advertisingReferenceSalePrice: benchmark });
    assert.equal(normalized.advertisingReferenceSalePrice, String(benchmark));
    assert.equal(result.salePrice, automatic.salePrice);
    assert.equal(result.listPrice, automatic.listPrice);
    assert.equal(result.profit, automatic.profit);
    assert.equal(result.advertisingReferenceSalePriceRub, benchmark);
    assert.equal(result.maxFixedAdvertisingRub, budget);
    assert.equal(result.fixedAdvertisingHeadroomRub, headroom);
    assert.equal(result.advertisingProfitShortfallRub, shortfall);
  }
  const legacy = calculatePricing({ ...base, targetMarginPercent: 20, productCost: 40, advertisingReferenceSalePrice: 100 }).result;
  assert.equal(legacy.targetMode, 'margin');
  assert.equal(legacy.salePrice, 50);
  assert.equal(legacy.targetProfitRub, 10);
  assert.equal(legacy.maxFixedAdvertisingRub, 40);
});

test('requires explicit commission, category and target and rejects invalid amounts and infeasible prices', () => {
  for (const [overrides, message] of [
    [{ commissionPercent: '' }, /佣金/],
    [{ targetMarginPercent: null }, /目标利润率/],
    [{ category: '' }, /类目/],
    [{ fulfillment: null }, /履约/],
    [{ sku: 5 }, /SKU/],
    [{ commissionPercent: 30, targetMarginPercent: 50, advertisingPercent: 20 }, /低于 100/],
    [{ promotionPercent: 101 }, /成交折扣/],
    [{ promotionPercent: 0 }, /成交折扣/],
    [{ warehouseCost: -1 }, /非负数字/],
    [{ targetProfitAmount: -1 }, /目标利润金额/],
    [{ targetProfitAmount: 1, targetProfitCurrency: 'USD' }, /目标利润币种/],
    [{ advertisingReferenceSalePrice: '0.004' }, /参考成交价/],
    [{ platformFees: [{ label: 'Logistics', percent: 'NaN' }] }, /非负数字/],
    [{ rubPerCny: 0 }, /汇率/],
    [{ promotionPercent: '0.000001', productCost: '100000' }, /超出支持范围/],
    [{ platform: 'toString' }, /平台/],
  ]) {
    assert.throws(() => calculatePricing({ ...base, ...overrides }), error => error.status === 400 && message.test(error.message));
  }
});

test('fixed advertising scenarios retain all costs and percentage advertising exactly once at the reference price', () => {
  const input = {
    ...base, targetProfitAmount: 5, targetProfitCurrency: 'CNY', costCurrency: 'CNY', rubPerCny: 10,
    productCost: 20, inboundCost: 3, warehouseCost: 5, commissionPercent: 20,
    advertisingPercent: 10, advertisingCost: 50, advertisingReferenceSalePrice: 1000,
    platformFees: [{ label: 'Payment service', amount: 10, percent: 2 }],
    shipping: { mode: 'manual', lengthCm: 20, widthCm: 10, heightCm: 10, weightKg: 1, basis: 'fixed', baseRub: 40, multiplier: 1, warehouse: 'Fixture warehouse', source: 'Fixture rate', rateDate: '2026-11-26', fulfillment: 'FBS' },
  };
  const { result, input: saved } = calculatePricing(input);
  const budget = result.advertisingBudget;
  assert.equal(budget.referenceSource, 'reference');
  assert.equal(budget.salePriceRub, 1000);
  // 200 product + 30 inbound + 50 warehouse + 40 shipping + 200 commission + 10 + 20 payment.
  assert.equal(budget.otherCostsRub, 550);
  assert.equal(budget.percentageAdvertisingRub, 100);
  assert.equal(budget.profitBeforeFixedAdvertisingRub, 350);
  assert.equal(budget.currentFixedAdvertisingRub, 50);
  assert.equal(budget.currentProfitRub, 300);
  assert.equal(budget.currentProfitCny, 30);
  assert.deepEqual(budget.target, { feasible: true, fixedAdvertisingRub: 300, fixedAdvertisingCny: 30, profitRub: 50, profitCny: 5, shortfallRub: 0, shortfallCny: 0 });
  assert.equal(budget.breakEven.fixedAdvertisingRub, 350);
  assert.equal(budget.breakEven.profitRub, 0);
  assert.equal(budget.lossScenarios.length, 50);
  for (const scenario of budget.lossScenarios) {
    assert.equal(scenario.lossRub, scenario.lossPercent * 10);
    assert.equal(scenario.profitRub, -scenario.lossPercent * 10);
    assert.equal(scenario.fixedAdvertisingRub, 350 + scenario.lossPercent * 10);
    assert.equal(scenario.profitCny, -scenario.lossPercent);
    assert.equal(scenario.fixedAdvertisingCny, 35 + scenario.lossPercent);
  }
  assert.deepEqual(calculatePricing(JSON.parse(JSON.stringify(saved))).result.advertisingBudget, budget);
  const defaultBudget = calculatePricing({ ...input, advertisingReferenceSalePrice: '' }).result;
  assert.equal(defaultBudget.advertisingBudget.referenceSource, 'calculated');
  assert.equal(defaultBudget.advertisingBudget.salePriceRub, defaultBudget.salePrice);
  assert.equal(defaultBudget.advertisingBudget.currentProfitRub, defaultBudget.profit);
});

test('unaffordable target and loss limits have no advertised zero budget, while a real zero budget is feasible', () => {
  const budget = calculatePricing({ ...base, productCost: 120, targetProfitAmount: 10, targetProfitCurrency: 'RUB', advertisingCost: 3, advertisingReferenceSalePrice: 100 }).result.advertisingBudget;
  assert.equal(budget.currentProfitRub, -23);
  assert.equal(budget.currentProfitCny, -2.3);
  assert.equal(budget.target.feasible, false);
  assert.equal(budget.target.fixedAdvertisingRub, null);
  assert.equal(budget.target.fixedAdvertisingCny, null);
  assert.equal(budget.target.shortfallRub, 30);
  assert.equal(budget.breakEven.feasible, false);
  assert.equal(budget.breakEven.fixedAdvertisingRub, null);
  assert.equal(budget.breakEven.shortfallRub, 20);
  const nineteen = budget.lossScenarios[18], twenty = budget.lossScenarios[19], fifty = budget.lossScenarios[49];
  assert.equal(nineteen.feasible, false);
  assert.equal(nineteen.fixedAdvertisingRub, null);
  assert.equal(nineteen.shortfallRub, 1);
  assert.equal(twenty.feasible, true);
  assert.equal(twenty.fixedAdvertisingRub, 0);
  assert.equal(twenty.profitRub, -20);
  assert.equal(fifty.fixedAdvertisingRub, 30);
  assert.equal(fifty.profitRub, -50);
});

test('loss ceilings round down to cents and negative CNY converts symmetrically; legacy margin uses the reference price', () => {
  const budget = calculatePricing({ ...base, targetProfitAmount: 0, productCost: 0, rubPerCny: 2, advertisingReferenceSalePrice: '1.03' }).result.advertisingBudget;
  assert.equal(budget.lossScenarios[2].lossRub, .03);
  assert.equal(budget.lossScenarios[2].profitCny, -.02);
  assert.equal(budget.lossScenarios[49].lossRub, .51);
  assert.equal(budget.lossScenarios[49].profitRub, -.51);
  assert.equal(budget.lossScenarios[49].profitCny, -.26);
  assert.equal(budget.lossScenarios[49].fixedAdvertisingRub, 1.54);
  const legacy = calculatePricing({ ...base, targetMarginPercent: 20, productCost: 40, advertisingReferenceSalePrice: 100 }).result;
  assert.equal(legacy.targetProfitRub, 10);
  assert.equal(legacy.advertisingBudget.target.profitRub, 20);
  assert.equal(legacy.advertisingBudget.target.fixedAdvertisingRub, 40);
});
