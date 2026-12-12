import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';

const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');

test('WB pricing distinguishes the announced Russian offer from the effective offer by date, market and fulfilment', () => {
  const element = {addEventListener(){}, querySelectorAll(){return [];}};
  const context = vm.createContext({
    document: {querySelector: () => element, querySelectorAll: () => [], addEventListener(){}},
    window: {addEventListener(){}},
    localStorage: {getItem: () => null},
    location: {hash:'', pathname:'/'},
    input: {platform:'wb', sellerMarket:'ru', fulfillment:'FBW', shipping:{rateDate:'2026-12-10'}, commissionPercent:34},
  });
  vm.runInContext(source.slice(0, source.lastIndexOf('init();')), context);
  const render = () => vm.runInContext('pricingCatalogView({input})', context);
  const input = context.input;
  input.shipping.rateDate = '2026-12-07';
  assert.doesNotMatch(render(), /1\.70 RUB/);
  input.shipping.rateDate = '2026-12-08';
  assert.match(render(), /部分自提点.*1\.70 RUB\/升.*500 RUB\/托.*ПФЦ.*另有.*5 RUB\/件/);
  assert.doesNotMatch(render(), /第 105 版/);
  input.shipping.rateDate = '2026-12-11';
  assert.match(render(), /第 104 版.*将于 2026 年 12 月 26 日生效/);
  input.shipping.rateDate = '2026-12-25';
  assert.match(render(), /第 104 版/);
  input.shipping.rateDate = '2026-12-26';
  assert.match(render(), /12 月 26 日起.*第 105 版/);
  assert.match(render(), /俄罗斯卖家销往俄境外.*间接税.*佣金基数均排除这笔税差/);
  assert.match(render(), /FBW 入库处理费.*供货单.*实际交接点/);
  assert.doesNotMatch(render(), /轻微瑕疵/);
  for (const mode of ['DBS', 'EDBS', 'C&C']) {
    input.fulfillment = mode;
    assert.match(render(), /全新商品.*轻微瑕疵/);
    assert.doesNotMatch(render(), /FBW 入库处理费/);
  }
  input.fulfillment = 'FBS';
  assert.doesNotMatch(render(), /轻微瑕疵|FBW 入库处理费/);
  input.sellerMarket = 'cn';
  assert.doesNotMatch(render(), /第 105 版|税差/);
  assert.equal(input.commissionPercent, 34);
  assert.deepEqual(input.shipping, {rateDate:'2026-12-26'});
});
