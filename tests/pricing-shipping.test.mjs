import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateShipping, fetchShippingRates } from '../src/pricing-shipping.mjs';
import { calculatePricing } from '../src/pricing.mjs';
import { comparePricingModes } from '../public/pricing-comparison.js';

const context = { platform: 'ozon', fulfillment: 'FBS' };
const shipping = { mode: 'manual', lengthCm: '30', widthCm: '20', heightCm: '10', weightKg: '1.2', basis: 'volume', baseUnits: '1', baseRub: '46', stepUnits: '1', stepRub: '14', multiplier: '1.7', rounding: 'exact', warehouse: '示例渠道', source: '测试费率，非默认平台费率', rateDate: '2026-11-26', fulfillment: 'FBS' };
const pricing = { ...context, category: '电池', commissionPercent: '10', targetProfitAmount: '20', targetProfitCurrency: 'RUB', productCost: '50', costCurrency: 'RUB', shipping };
const response = body => ({ ok: true, json: async () => body });

test('WB China uses the same package quote for calculation, saved input and mode comparison', () => {
  const dimensions = { lengthCm: 15, widthCm: 14, heightCm: 2, weightKg: 0.1 };
  const quote = { available: true, platform: 'wb', sellerMarket: 'cn', fulfillment: 'FBS', categoryId: 'test-1',
    date: '2026-11-27', dimensions, rubPerCny: 10, amountCny: 12, amountRub: 120,
    source: 'WB 测试费率表', sourceUrl: 'https://example.test/fixture.pdf', route: '测试线路', formula: '12 CNY × 10' };
  const draft = { ...pricing, platform: 'wb', sellerMarket: 'cn', officialCategoryId: quote.categoryId,
    shipping: { ...dimensions, mode: 'wb-cn', rateDate: quote.date, quote, baseRub: 333, source: '手填旧报价' } };
  const calc = calculatePricing(draft);
  assert.equal(calc.result.shipping.amountRub, 120);
  assert.equal(calc.result.shipping.source, quote.source);
  assert.equal(calc.input.shipping.baseRub, undefined);
  assert.deepEqual(calculatePricing(calc.input), calc);
  for (const changes of [{ weightKg: 0.11 }, { lengthCm: 16 }, { rateDate: '2026-11-28' }, { mode: 'off' }, { mode: 'manual' }, { quote: null }]) {
    assert.throws(() => calculatePricing({ ...draft, shipping: { ...draft.shipping, ...changes } }), { status: 400 });
  }
  for (const changes of [{ rubPerCny: 9 }, { officialCategoryId: 'other' }, { fulfillment: 'FBW' }, { sellerMarket: 'ru' }]) {
    assert.throws(() => calculatePricing({ ...draft, ...changes }), { status: 400 });
  }
  const comparison = { official: true, rates: [{ fulfillment: 'FBS', commissionPercent: 10 }], feesFor: () => [],
    quotes: { FBS: { shippingRub: 0 } }, overrides: { FBS: { shippingRub: 0 } } };
  const compare = input => comparePricingModes({ ...comparison, input }).find(row => row.fulfillment === 'FBS');
  assert.equal(compare(draft).result.salePrice, calc.result.salePrice);
  assert.equal(compare({ ...draft, shipping: { ...draft.shipping, mode: 'manual' } }).result, null);
  assert.equal(compare({ ...draft, shipping: { ...draft.shipping, heightCm: 3 } }).result, null);
  const lookup = { platform: 'wb', fulfillment: 'FBS', shipping: calc.input.shipping };
  const compareOther = extra => comparePricingModes({ ...comparison,
    input: { ...draft, fulfillment: 'FBW', shipping: { ...dimensions, rateDate: quote.date, ...extra } },
    shippingByMode: { FBS: lookup } }).find(row => row.fulfillment === 'FBS');
  assert.equal(compareOther({}).result.salePrice, calc.result.salePrice);
  assert.equal(compareOther({ widthCm: 15 }).result, null);
});

test('dimensions compute liters, exact fractional steps and one separate shipping cost', () => {
  const calc = calculatePricing(pricing);
  assert.equal(calc.result.shipping.volumeLiters, 6);
  assert.equal(calc.result.shipping.amountRub, 197.2);
  assert.equal(calc.result.breakdown.filter(row => row.label.includes('平台配送运费')).length, 1);
  assert.equal(calc.result.profit, 20);
  assert.deepEqual(calculatePricing(JSON.parse(JSON.stringify(calc.input))), calc);
  const fractional = calculateShipping({ ...shipping, lengthCm: 18, widthCm: 10, heightCm: 10 }, context);
  assert.equal(fractional.result.amountRub, 97.24);
  assert.equal(fractional.result.steps, .8);
});

test('carrier divisor and weight are explicit; continuation rounding only rounds excess', () => {
  const result = calculateShipping({ ...shipping, basis: 'chargeableWeight', volumeWeightDivisor: 5000, baseUnits: 1, stepUnits: '.5', baseRub: 10, stepRub: 2, multiplier: 1, rounding: 'ceil' }, context).result;
  assert.equal(result.dimensionalWeightKg, 1.2);
  assert.equal(result.billableUnits, 1.2);
  assert.equal(result.steps, 1);
  assert.equal(result.amountRub, 12);
  assert.equal(calculateShipping({ ...shipping, basis: 'weight', weightKg: '.5', multiplier: 1 }, context).result.amountRub, 46);
});

test('missing dimensions, source, rates, negative values and size limits cannot fabricate a quote', () => {
  for (const bad of [{ lengthCm: '' }, { weightKg: 0 }, { widthCm: -1 }, { source: '' }, { warehouse: '' }, { baseRub: '' }, { stepUnits: 0 }, { multiplier: 0 }, { rateDate: '2026-02-30' }, { maxWeightKg: 1 }, { maxLongestCm: 25 }, { maxSumCm: 50 }, { basis: 'chargeableWeight', volumeWeightDivisor: '' }]) {
    assert.throws(() => calculateShipping({ ...shipping, ...bad }, context), { status: 400 });
  }
  assert.throws(() => calculatePricing({ ...pricing, platformFees: [{ label: '物流与末端配送', amount: 50 }] }), /重复扣费/);
  assert.doesNotThrow(() => calculatePricing({ ...pricing, platformFees: [{ label: '退货物流摊销', amount: 5 }] }));
});

test('legacy pricing and disabled dimensions do not add an unrequested shipping charge', () => {
  const { shipping: _unused, ...legacy } = pricing;
  assert.equal(calculatePricing(legacy).input.shipping, undefined);
  const disabled = calculatePricing({ ...legacy, shipping: { mode: 'off', lengthCm: 30, widthCm: 20, heightCm: 10, weightKg: 1.2 } });
  assert.equal(disabled.result.shipping.amountRub, null);
  assert.equal(disabled.result.shipping.volumeLiters, 6);
  assert.deepEqual(disabled.result.breakdown, calculatePricing(legacy).result.breakdown);
});

test('WB API chooses FBS fields and already-included coefficient is never multiplied twice', async () => {
  let request;
  const data = await fetchShippingRates({ platform: 'wb', fulfillment: 'FBS', apiKey: 'fixture', date: '2026-11-26', fetchImpl: async (url, options) => {
    request = { url, options };
    return response({ response: { data: { warehouseList: [
      { warehouseName: '仓库A', boxDeliveryBase: '99', boxDeliveryLiter: '55', boxDeliveryCoefExpr: '200', boxDeliveryMarketplaceBase: '78,2', boxDeliveryMarketplaceLiter: '23,8', boxDeliveryMarketplaceCoefExpr: '170' },
      { warehouseName: '无费率仓', boxDeliveryMarketplaceBase: '-', boxDeliveryMarketplaceLiter: '', boxDeliveryMarketplaceCoefExpr: '170' },
    ] } } });
  } });
  assert.equal(request.options.headers.Authorization, 'fixture');
  assert.match(request.url, /date=2026-11-26/);
  assert.equal(data.rates.length, 1);
  const wb = { ...shipping, ...data.rates[0], mode: 'wb', lengthCm: 18, widthCm: 10, heightCm: 10, source: data.source, multiplier: '1', tariffDate: '2026-11-26' };
  assert.equal(calculateShipping(wb, { platform: 'wb', fulfillment: 'FBS' }).result.amountRub, 97.24);
  for (const bad of [{ multiplier: 1.7 }, { heightCm: 5 }, { weightKg: 26 }, { lengthCm: 121 }, { lengthCm: 100, widthCm: 80, heightCm: 30 }, { rateDate: '2026-11-27' }]) {
    assert.throws(() => calculateShipping({ ...wb, ...bad }, { platform: 'wb', fulfillment: 'FBS' }), { status: 400 });
  }
});

test('WB missing FBS fields and rate-limit responses produce actionable errors without exposing credentials', async () => {
  await assert.rejects(fetchShippingRates({ platform: 'wb', fulfillment: 'FBS', apiKey: 'secret', date: '2026-11-26', fetchImpl: async () => response({ response: { data: { warehouseList: [{ warehouseName: 'FBW only', boxDeliveryBase: '20' }] } } }) }), /未返回该履约方式/);
  await assert.rejects(fetchShippingRates({ platform: 'wb', fulfillment: 'FBS', apiKey: 'secret', date: '2026-11-26', fetchImpl: async () => ({ ok: false, status: 429 }) }), { status: 429 });
  await assert.rejects(fetchShippingRates({ platform: 'wb', fulfillment: 'FBS', apiKey: 'secret', date: '2026-11-26', fetchImpl: async () => { throw Error('secret'); } }), error => !error.message.includes('secret'));
});

test('Yandex sends dimensions, category and reference price and preserves alternative delivery quotes', async () => {
  let body;
  const data = await fetchShippingRates({ platform: 'yandex', fulfillment: 'FBS', apiKey: 'fixture', shipping: { ...shipping, categoryId: 1234, referenceSalePrice: 1000 }, fetchImpl: async (_url, options) => {
    assert.equal(options.headers['Api-Key'], 'fixture'); body = JSON.parse(options.body);
    return response({ status: 'OK', result: { offers: [{ tariffs: [
      { type: 'FEE', amount: 100, currency: 'RUR' },
      { type: 'MIDDLE_MILE', amount: 30, currency: 'RUR', parameters: [{ name: 'orderCargoType', value: 'SMALL' }] },
      { type: 'MIDDLE_MILE', amount: 40, currency: 'RUR', parameters: [{ name: 'orderCargoType', value: 'LARGE' }] },
      { type: 'DELIVERY_TO_CUSTOMER', amount: 20, currency: 'RUR' },
    ] }] } });
  } });
  assert.deepEqual(body.parameters, { sellingProgram: 'FBS', currency: 'RUR' });
  assert.deepEqual(body.offers, [{ quantity: 1, length: 30, width: 20, height: 10, weight: 1.2, price: 1000, categoryId: 1234 }]);
  assert.equal(data.rates.length, 3);
  const yandex = { ...shipping, mode: 'yandex', basis: 'fixed', multiplier: 1, baseRub: 50, source: data.source, rateDate: data.date, tariffDate: data.date, quote: { ...data.dimensions, referenceSalePrice: '1000', categoryId: '1234', components: [data.rates[0], data.rates[2]] } };
  const calc = calculatePricing({ ...pricing, platform: 'yandex', shipping: yandex });
  assert.equal(calc.result.shipping.amountRub, 50);
  assert.equal(calc.result.shipping.referenceSalePrice, 1000);
  assert.deepEqual(calculatePricing(calc.input), calc);
  assert.throws(() => calculateShipping({ ...yandex, lengthCm: 31 }, { platform: 'yandex', fulfillment: 'FBS' }), /尺寸或重量已改变/);
  assert.throws(() => calculateShipping({ ...yandex, referenceSalePrice: 1500 }, { platform: 'yandex', fulfillment: 'FBS' }), /参考成交价已改变/);
  assert.throws(() => calculateShipping({ ...yandex, baseRub: 70, quote: { ...yandex.quote, components: data.rates.slice(0, 2) } }, { platform: 'yandex', fulfillment: 'FBS' }), /只能选择一种/);
});

test('Yandex absent or non-RUB delivery quotes are not treated as free shipping', async () => {
  for (const tariffs of [[], [{ type: 'FEE', amount: 3, currency: 'RUR' }], [{ type: 'DELIVERY_TO_CUSTOMER', amount: 3, currency: 'USD' }]]) {
    await assert.rejects(fetchShippingRates({ platform: 'yandex', fulfillment: 'FBS', apiKey: 'fixture', shipping: { ...shipping, categoryId: 123, referenceSalePrice: 10 }, fetchImpl: async () => response({ status: 'OK', result: { offers: [{ tariffs }] } }) }), { status: 400 });
  }
});
