import test from 'node:test';
import assert from 'node:assert/strict';
import {quoteWbChinaShipping} from '../src/wb-china-shipping.mjs';

const input = {
  lengthCm: '15', widthCm: '14', heightCm: '2', weightKg: '0.1',
  categoryId: '1', category: 'Аккумуляторные элементы питания',
  rateDate: '2026-11-11', fulfillment: 'FBS', rubPerCny: '10',
};
const quote = (overrides = {}) => quoteWbChinaShipping({...input, ...overrides});

test('广州标准线路按 WB 原表以实际重量和每单费用计价', () => {
  const q = quote();
  assert.equal(q.available, true);
  assert.equal(q.date, '2026-11-11');
  assert.equal(q.amountCny, 7.8);
  assert.equal(q.amountRub, 78);
  assert.equal(q.reference, true);
  assert.match(q.route, /325999/);
  assert.match(q.formula, /58 CNY\/kg \+ 2 CNY\/单/);
  assert.match(q.message, /独立电池/);
  assert.match(q.sourceUrl, /wbbasket\.ru\/.*1026\.pdf$/);
  assert.deepEqual(q.dimensions, {lengthCm: 15, widthCm: 14, heightCm: 2, weightKg: 0.1});
  assert.equal(quote({weightKg: 0.27}).amountCny, 19.4);
  assert.equal(quote({weightKg: 0.3}).amountCny, 19.4);
  assert.equal(quote({weightKg: 0.301}).amountCny, 25.2);
  assert.equal(quote({weightKg: 0.4}).amountCny, 25.2);
  assert.equal(quote({weightKg: 0.401}).amountCny, 29.5);
  assert.equal(quote({weightKg: 3.05}).billableWeightKg, 3.1);
  assert.equal(quote({rubPerCny: 9.875}).amountRub, 77.03);
});

test('临界重量和尺寸可报价，超限只提示本线路不可用', () => {
  assert.equal(quote({lengthCm: 120, widthCm: 60, heightCm: 20, weightKg: 25}).amountCny, 1083);
  for (const extra of [{lengthCm: 120.01}, {lengthCm: 100, widthCm: 100}, {weightKg: 25.01}]) {
    const q = quote(extra);
    assert.equal(q.available, false);
    assert.equal(q.amountRub, null);
    assert.match(q.message, /325999/);
  }
});

test('海外仓、自配送、其他市场、缺失或无效输入不会沿用 FBS 价目', () => {
  for (const extra of [
    {fulfillment: 'FBW'}, {fulfillment: 'DBS'}, {platform: 'ozon'}, {sellerMarket: 'ru'},
    {weightKg: 0}, {weightKg: -1}, {lengthCm: ''}, {heightCm: NaN}, {widthCm: Infinity},
    {rateDate: '2026-11-10'}, {rateDate: '2026-02-30'}, {rateDate: '9999-01-01'},
    {rubPerCny: 0},
  ]) {
    assert.equal(quote(extra).available, false);
    assert.equal(quote(extra).amountRub, null);
  }
});
