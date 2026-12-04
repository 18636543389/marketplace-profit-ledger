import test from 'node:test';
import assert from 'node:assert/strict';
import { buildReport } from '../src/accounting.mjs';

const sale = (overrides = {}) => ({ id: 's1', date: '2026-11-01', postingNumber: 'P-1', sku: 'A', offerId: 'item-a', name: '商品 A', category: 'sale', amount: 1000, quantity: 2, currency: 'RUB', ...overrides });
const fee = (overrides = {}) => sale({ id: 'fee1', category: 'commission', amount: -100, quantity: null, ...overrides });
const rubCost = [{ sku: 'A', unitCost: 100, currency: 'RUB', effectiveFrom: '2026-01-01' }];

test('full platform products remain available when fee rows mention only one SKU',()=>{
  const orders=[{postingNumber:'P-1',orderDate:'2026-11-01',deliverySchema:'FBS',products:[{sku:'A',quantity:2,orderSales:'200'},{sku:'B',offerId:'item-b',name:'B product',quantity:3,orderSales:'150'}]}];
  const input={entries:[fee({category:'logistics'})],orders,dateBasis:'order',from:'2026-11-01',to:'2026-11-01'},before=structuredClone(input),report=buildReport(input),row=report.orders[0];
  assert.deepEqual(row.items.map(item=>item.sku),['A']);assert.deepEqual(row.platformProducts.map(item=>item.sku),['A','B']);assert.deepEqual(row.platformProducts.map(item=>item.quantity),[2,3]);assert.equal(row.platformProducts[1].orderSales,'150');assert.equal(row.netAccrual,-100);assert.deepEqual(input,before);
});

test('signed accruals, only sales consume cost, and unallocated fees reconcile exactly', () => {
  const entries = [sale(), fee(), fee({ id: 'l1', category: 'logistics', amount: -50, quantity: 2 }), fee({ id: 'u1', postingNumber: '', category: 'other', amount: -20 })];
  const report = buildReport({ entries, costs: rubCost });
  assert.equal(report.summary.netAccrual, 830);
  assert.equal(report.summary.knownCost, 200);
  assert.equal(report.summary.profit, 630);
  assert.equal(report.orders[0].profit, 650);
  assert.equal(report.orders[0].items[0].quantity, 2);
  assert.equal(report.summary.unallocated, -20);
  assert.equal(report.categories.reduce((sum, category) => sum + category.value, 0), 830);
  assert.equal(report.daily[0].netAccrual, 830);
});

test('overlapping sync data is idempotent, but conflicting duplicate IDs fail closed', () => {
  const report = buildReport({ entries: [sale(), sale()], costs: rubCost });
  assert.equal(report.summary.netAccrual, 1000);
  assert.equal(report.summary.knownCost, 200);
  assert.throws(() => buildReport({ entries: [sale(), sale({ amount: 900 })] }), /重复且内容冲突/);
});

test('different sale IDs represent distinct sold quantities in the same posting', () => {
  const report = buildReport({ entries: [sale({ quantity: 1 }), sale({ id: 's2', quantity: 3 })], costs: rubCost });
  assert.equal(report.orders[0].items[0].quantity, 4);
  assert.equal(report.orders[0].cost, 400);
});

test('missing quantity for priced items and missing SKU still block calculable profit', () => {
  for (const entry of [sale({ sku: '' }), sale({ quantity: null }), sale({ quantity: 0 }), sale({ quantity: 'bad' })]) {
    const report = buildReport({ entries: [entry], costs: rubCost });
    assert.equal(report.summary.profit, null);
    assert.equal(report.orders[0].profit, null);
    assert.equal(report.orders[0].cost, null);
    assert.equal(report.summary.pendingCount, 1);
    assert.equal(report.summary.incompleteProfitCount, 1);
  }
});

test('missing SKU costs are omitted from estimated profit with explicit missing cost disclosure', () => {
  const report = buildReport({ entries: [sale(), sale({ id: 's2', postingNumber: 'P-2' }), sale({ id: 's3', postingNumber: 'P-2', sku: 'MISSING' })], costs: rubCost });
  assert.equal(report.summary.knownProfit, 2600);
  assert.equal(report.summary.knownCost, 400);
  assert.equal(report.summary.knownNetAccrual, 3000);
  assert.equal(report.summary.pendingNetAccrual, 0);
  assert.equal(report.summary.profit, 2600);
  assert.equal(report.summary.profitEstimated, true);
  assert.equal(report.summary.estimatedOrderCount, 1);
  assert.equal(report.summary.missingCostSkuCount, 1);
  assert.equal(report.summary.incompleteProfitCount, 0);
  assert.equal(report.summary.pendingCount, 1);
  const estimated = report.orders.find(order => order.postingNumber === 'P-2');
  assert.equal(estimated.cost, 200);
  assert.equal(estimated.profit, 1800);
  assert.equal(estimated.profitEstimated, true);
  assert.equal(estimated.costComplete, false);
  assert.deepEqual(estimated.missingCostSkus, ['MISSING']);
  assert.deepEqual(estimated.estimatedCostSkus, ['MISSING']);
  assert.ok(report.warnings.some(text => text.includes('没有SKU成本')));
});

test('CNY costs use the default rate or a configured rate, rounding extended cost to kopecks', () => {
  const costs = [{ sku: 'A', unitCost: '0.105', currency: 'CNY' }];
  for (const settings of [{}, { rubPerCny: null }]) {
    const defaultFx = buildReport({ entries: [sale({ quantity: 3 })], costs, settings });
    assert.equal(defaultFx.orders[0].cost, 3.15);
    assert.equal(defaultFx.orders[0].profit, 996.85);
    assert.equal(defaultFx.cnySummary.rate, 10);
    assert.equal(defaultFx.cnySummary.rateIsDefault, true);
    assert.equal(defaultFx.cnySummary.profit, 99.69);
  }
  const withFx = buildReport({ entries: [sale({ quantity: 3 })], costs, settings: { rubPerCny: '10.1' } });
  assert.equal(withFx.orders[0].cost, 3.18);
  assert.equal(withFx.orders[0].profit, 996.82);
  assert.equal(withFx.cnySummary.rate, 10.1);
  assert.equal(withFx.cnySummary.profit, 98.7);
});

test('explicit zero cost is valid, including zero CNY cost with no exchange rate', () => {
  const report = buildReport({ entries: [sale()], costs: [{ sku: 'A', unitCost: 0, currency: 'CNY' }] });
  assert.equal(report.summary.profit, 1000);
});

test('cost history selects the effective version separately for each sale date', () => {
  const report = buildReport({
    entries: [sale({ quantity: 1 }), sale({ id: 's2', quantity: 1, date: '2026-11-15' })],
    costs: [...rubCost, { sku: 'A', unitCost: 120, currency: 'RUB', effectiveFrom: '2026-11-10' }, { sku: 'A', unitCost: 150, currency: 'RUB', effectiveFrom: '2026-12-01' }],
  });
  assert.equal(report.orders[0].cost, 220);
  assert.equal(report.orders[0].date, '2026-11-15');
});

test('refund and negative sale preserve purchase cost and flag inventory review', () => {
  for (const category of ['refund', 'sale']) {
    const report = buildReport({ entries: [sale(), sale({ id: 'r1', category, amount: -400, quantity: 1 })], costs: rubCost });
    assert.equal(report.orders[0].cost, 200);
    assert.equal(report.orders[0].refunds, -400);
    assert.equal(report.orders[0].sales, 1000);
    assert.equal(report.orders[0].profit, 400);
    assert.equal(report.orders[0].status, 'refund_review');
  }
});

test('fee-only and refund-only postings cannot pretend to be complete profit', () => {
  const report = buildReport({ entries: [fee(), sale({ id: 'r1', postingNumber: 'P-2', category: 'refund', amount: -400 })], costs: rubCost });
  assert.equal(report.summary.profit, null);
  assert.equal(report.summary.pendingCount, 2);
  assert.ok(report.orders.every(order => order.flags.includes('sale_outside_period')));
});

test('date/search/status filters apply consistently to orders and totals, while unallocated stays visible', () => {
  const entries = [sale(), sale({ id: 's2', postingNumber: 'P-2', sku: 'B', amount: 200 }), sale({ id: 's3', date: '2026-12-01', amount: 50 }), fee({ id: 'u1', postingNumber: '', amount: -10 })];
  const report = buildReport({ entries, costs: rubCost, from: '2026-11-01', to: '2026-11-30', search: 'item-a', status: 'ready' });
  assert.equal(report.orders.length, 1);
  assert.equal(report.summary.netAccrual, 990);
  assert.equal(report.summary.profit, 790);
  assert.equal(report.daily.reduce((sum, item) => sum + item.netAccrual, 0), 990);
});

test('unallocated sales suppress complete profit and are flagged rather than treated as free revenue', () => {
  const report = buildReport({ entries: [sale({ postingNumber: '' })], costs: rubCost });
  assert.equal(report.summary.orderCount, 0);
  assert.equal(report.summary.unallocated, 1000);
  assert.equal(report.summary.unallocatedPending, true);
  assert.equal(report.summary.profit, null);
  assert.equal(report.summary.knownProfit, 0);
});

test('cent arithmetic is exact across thousands of rows and rounds half away from zero', () => {
  const entries = Array.from({ length: 2000 }, (_, index) => fee({ id: `f${index}`, postingNumber: '', amount: index % 2 ? '0.105' : '-0.105' }));
  entries.push(fee({ id: 'last', postingNumber: '', amount: '0.10' }), fee({ id: 'last2', postingNumber: '', amount: '0.20' }));
  const report = buildReport({ entries });
  assert.equal(report.summary.netAccrual, 0.3);
  assert.equal(report.summary.profit, 0.3);
});

test('invalid input fails explicitly rather than contaminating or omitting financial totals', () => {
  assert.throws(() => buildReport({ entries: [sale({ amount: null })] }), /有效数字/);
  assert.throws(() => buildReport({ entries: [sale({ amount: 'NaN' })] }), /有效数字/);
  assert.throws(() => buildReport({ entries: [sale({ currency: 'CNY' })] }), /混合核算/);
  assert.throws(() => buildReport({ entries: [sale({ id: '' })] }), /唯一编号/);
  assert.throws(() => buildReport({ entries: [sale({ date: '2026-02-30' })] }), /有效的/);
  assert.throws(() => buildReport({ from: '2026-11-30', to: '2026-11-01' }), /开始日期不能/);
  assert.throws(() => buildReport({ settings: { rubPerCny: 0 } }), /大于 0/);
  assert.throws(() => buildReport({ costs: [{ sku: 'A', unitCost: -1 }] }), /不能为负数/);
  assert.throws(() => buildReport({ costs: [{ sku: 'A', unitCost: 1 }, { sku: 'A', unitCost: 2 }] }), /冲突的成本/);
});

test('empty data remains an empty reconciled period', () => {
  const report = buildReport();
  assert.equal(report.summary.netAccrual, 0);
  assert.equal(report.summary.profit, 0);
  assert.equal(report.summary.pendingCount, 0);
  assert.deepEqual(report.orders, []);
});

test('unexplained API total differences block profit, but known charges with unknown labels do not', () => {
  const discrepancy = fee({ id: 'balance', category: 'other', amount: -20, rawType: '未分类差额（待核对）' });
  const report = buildReport({ entries: [sale(), discrepancy], costs: rubCost });
  assert.equal(report.summary.netAccrual, 980);
  assert.equal(report.summary.profit, null);
  assert.equal(report.orders[0].profit, null);
  assert.ok(report.orders[0].flags.includes('breakdown_review'));
  const knownCharge = buildReport({ entries: [sale(), { ...discrepancy, rawType: 'UnknownButExplicitService' }], costs: rubCost });
  assert.equal(knownCharge.summary.profit, 780);
  const unallocated = buildReport({ entries: [sale(), { ...discrepancy, postingNumber: '' }], costs: rubCost });
  assert.equal(unallocated.summary.profit, null);
  assert.equal(unallocated.summary.unallocatedPending, true);
});

test('refund review filter includes refunded orders that are also missing costs', () => {
  const entries = [sale(), sale({ id: 'refund-1', category: 'refund', amount: -400 }), sale({ id: 'sale-2', postingNumber: 'P-2' })];
  const pending = buildReport({ entries, status: 'refund_review' });
  assert.equal(pending.orders.length, 1);
  assert.equal(pending.orders[0].postingNumber, 'P-1');
  assert.equal(pending.orders[0].status, 'pending');
  assert.ok(pending.orders[0].flags.includes('cost_missing'));
  assert.ok(pending.orders[0].flags.includes('refund_review'));
  assert.equal(pending.orders[0].profit, 600);
  assert.equal(pending.orders[0].profitEstimated, true);
  assert.equal(pending.summary.netAccrual, 600);
  const complete = buildReport({ entries, costs: rubCost, status: 'refund_review' });
  assert.equal(complete.orders.length, 1);
  assert.equal(complete.orders[0].status, 'refund_review');
  assert.equal(complete.orders[0].profit, 400);
  const costPending = buildReport({ entries, status: 'pending' });
  assert.equal(costPending.orders.length, 2);
});

test('explicit settlement adjustments reconcile in net accrual but do not reduce operating profit', () => {
  const entries = [
    sale(), fee(),
    fee({ id: 'settled-order', category: 'settlement', amount: -250, rawType: '72: SetOff' }),
    fee({ id: 'shared-fee', postingNumber: '', category: 'other', amount: -20 }),
    fee({ id: 'settled-shared', postingNumber: '', category: 'settlement', amount: -50, rawType: '72: SetOff' }),
  ];
  const report = buildReport({ entries, costs: rubCost });
  assert.equal(report.orders[0].settlement, -250);
  assert.equal(report.orders[0].netAccrual, 650);
  assert.equal(report.orders[0].operatingAccrual, 900);
  assert.equal(report.orders[0].profit, 700);
  assert.equal(report.summary.settlement, -300);
  assert.equal(report.summary.netAccrual, 580);
  assert.equal(report.summary.operatingAccrual, 880);
  assert.equal(report.summary.unallocated, -70);
  assert.equal(report.summary.unallocatedOperating, -20);
  assert.equal(report.summary.profit, 680);
  assert.equal(report.summary.knownProfit, 680);
  assert.equal(report.summary.knownNetAccrual, 580);
  assert.equal(report.categories.reduce((sum, part) => sum + part.value, 0), 580);
  assert.equal(report.categories.find(part => part.key === 'settlement').value, -300);
  assert.equal(report.daily[0].netAccrual, 580);
  assert.ok(report.warnings.some(text => /2 条/.test(text) && /-300.00 RUB/.test(text) && /type_id=72/.test(text) && /核对实际合同/.test(text)));
});

test('positive settlement inflows do not inflate operating profit', () => {
  const report = buildReport({ entries: [sale(), fee({ id: 'settlement-positive', category: 'settlement', amount: 250 })], costs: rubCost });
  assert.equal(report.orders[0].netAccrual, 1250);
  assert.equal(report.orders[0].operatingAccrual, 1000);
  assert.equal(report.orders[0].profit, 800);
  assert.equal(report.summary.settlement, 250);
  assert.equal(report.summary.operatingAccrual, 1000);
  assert.equal(report.summary.profit, 800);
});

test('settlement separation still marks missing-cost profit as estimated', () => {
  const report = buildReport({ entries: [
    sale(),
    fee({ id: 'settled-order', category: 'settlement', amount: -250 }),
    fee({ id: 'shared-fee', postingNumber: '', category: 'other', amount: -20 }),
    fee({ id: 'settled-shared', postingNumber: '', category: 'settlement', amount: -50 }),
  ] });
  assert.equal(report.orders[0].profit, 1000);
  assert.equal(report.orders[0].cost, 0);
  assert.equal(report.orders[0].profitEstimated, true);
  assert.equal(report.orders[0].costComplete, false);
  assert.equal(report.summary.profit, 980);
  assert.equal(report.summary.netAccrual, 680);
  assert.equal(report.summary.operatingAccrual, 980);
  assert.equal(report.summary.knownProfit, 980);
  assert.equal(report.summary.knownNetAccrual, 680);
  assert.equal(report.summary.pendingNetAccrual, 0);
  assert.equal(report.summary.pendingCount, 1);
  assert.equal(report.summary.incompleteProfitCount, 0);
  assert.equal(report.summary.profitEstimated, true);
});

const metadata = (overrides = {}) => ({ postingNumber: 'P-1', orderAt: '2026-10-31T21:30:00Z', orderDate: '2026-11-01', orderDateSource: 'created_at', deliverySchema: 'FBS', status: 'delivered', products: [{ sku: 'A', name: '订单商品 A', offerId: 'order-item-a', quantity: 2 }], ...overrides });

test('accrual basis remains the default and attaches explicit order context without changing entry dates', () => {
  const orders = [metadata({ orderDate: '2026-10-31' }), metadata({ postingNumber: 'P-not-accrued', orderDate: '2026-11-01' })];
  const report = buildReport({ entries: [sale(), fee({ date: '2026-11-03' })], costs: rubCost, orders, from: '2026-11-01', to: '2026-11-02' });
  assert.equal(report.dateBasis, 'accrual');
  assert.equal(report.timeZone, 'Europe/Moscow');
  assert.equal(report.orders.length, 1);
  const order = report.orders[0];
  assert.equal(order.orderAt, orders[0].orderAt);
  assert.equal(order.orderDate, '2026-10-31');
  assert.equal(order.orderDateSource, 'created_at');
  assert.equal(order.deliverySchema, 'FBS');
  assert.equal(order.orderStatus, 'delivered');
  assert.equal(order.status, 'ready');
  assert.equal(order.date, '2026-11-01');
  assert.equal(order.accrualFrom, '2026-11-01');
  assert.equal(order.accrualTo, '2026-11-01');
  assert.equal(order.netAccrual, 1000);
  assert.equal(report.summary.orderDateMissingCount, 0);
  const noMetadata = buildReport({ entries: [sale()], costs: rubCost }).orders[0];
  assert.equal(noMetadata.orderDate, null);
  assert.equal(noMetadata.orderAt, null);
});

test('order basis selects Moscow orderDate and includes all synchronized accruals across months', () => {
  const entries = [sale({ date: '2026-11-05' }), fee({ date: '2026-12-01' }), sale({ id: 'other-order', postingNumber: 'P-2', date: '2026-11-01' })];
  const orders = [metadata(), metadata({ postingNumber: 'P-2', orderDate: '2026-10-31' })];
  const report = buildReport({ entries, orders, costs: rubCost, dateBasis: 'order', from: '2026-11-01', to: '2026-11-01' });
  assert.equal(report.dateBasis, 'order');
  assert.equal(report.orders.length, 1);
  assert.equal(report.orders[0].date, '2026-11-01');
  assert.equal(report.orders[0].orderAt, '2026-10-31T21:30:00Z');
  assert.equal(report.orders[0].accrualFrom, '2026-11-05');
  assert.equal(report.orders[0].accrualTo, '2026-12-01');
  assert.equal(report.orders[0].accrualLabel, '2026-11-05 至 2026-12-01');
  assert.equal(report.orders[0].entries.length, 2);
  assert.equal(report.summary.netAccrual, 900);
  assert.equal(report.summary.profit, 700);
  assert.deepEqual(report.daily, [{ date: '2026-11-01', netAccrual: 900 }]);
});

test('report start display uses the earliest order date in each basis and keeps earlier store expenses', () => {
  const entries = [sale({ date: '2026-11-05' }), fee({ id: 'late', date: '2026-11-20' }), fee({ id: 'store', postingNumber: '', date: '2026-10-02' })];
  const scope = { entries, orders: [metadata({ orderDate: '2026-10-31' })], from: '2026-10-01', to: '2026-11-30' };
  const byOrder = buildReport({ ...scope, dateBasis: 'order' });
  assert.equal(byOrder.firstOrderDate, '2026-10-31');
  assert.equal(byOrder.summary.provisionalProfit, 800);
  const byAccrual = buildReport({ ...scope, dateBasis: 'accrual' });
  assert.equal(byAccrual.firstOrderDate, '2026-11-05');
  assert.equal(byAccrual.orders[0].date, '2026-11-20');
  assert.equal(byAccrual.summary.provisionalProfit, 800);
  assert.equal(buildReport({ ...scope, search: 'no match' }).firstOrderDate, '2026-11-05');
  assert.equal(buildReport({ ...scope, to: '2026-10-04' }).firstOrderDate, null);
});

test('both date bases prefer order-date cost history and accrual falls back only without order metadata', () => {
  const entries = [sale({ date: '2026-11-05' })];
  const orders = [metadata({ orderDate: '2026-10-31' })];
  const costs = [...rubCost, { sku: 'A', unitCost: 120, currency: 'RUB', effectiveFrom: '2026-11-01' }];
  const accrued = buildReport({ entries, orders, costs, dateBasis: 'accrual', from: '2026-11-01', to: '2026-11-30' });
  const ordered = buildReport({ entries, orders, costs, dateBasis: 'order', from: '2026-10-01', to: '2026-10-31' });
  assert.equal(accrued.orders[0].cost, 200);
  assert.equal(accrued.orders[0].profit, 800);
  assert.equal(ordered.orders[0].cost, 200);
  assert.equal(ordered.orders[0].profit, 800);
  const fallback = buildReport({ entries, costs, dateBasis: 'accrual', from: '2026-11-01', to: '2026-11-30' });
  assert.equal(fallback.orders[0].cost, 240);
  assert.equal(fallback.orders[0].profit, 760);
  const olderOrder = buildReport({ entries, orders: [metadata({ orderDate: '2025-12-31' })], costs, dateBasis: 'accrual' });
  assert.equal(olderOrder.orders[0].cost, 0);
  assert.equal(olderOrder.orders[0].profitEstimated, true);
  assert.deepEqual(olderOrder.orders[0].missingCostSkus, ['A']);
});

test('portfolio provisional profit deducts fee-only postings instead of showing an inflated calculable-order subset', () => {
  const report = buildReport({ entries: [
    sale({ amount: '5689602.56' }),
    fee({ amount: '-4155153.99' }),
    fee({ id: 'fee-only', postingNumber: 'FEE-ONLY', amount: '-42757.37' }),
  ] });
  assert.equal(report.summary.sales, 5689602.56);
  assert.equal(report.expenseSummary.netExpenses, 4197911.36);
  assert.equal(report.summary.knownProfit, 1534448.57);
  assert.equal(report.summary.provisionalProfit, 1491691.2);
  assert.equal(report.summary.profit, null);
  assert.equal(report.orders.find(order => order.postingNumber === 'FEE-ONLY').profit, null);
  assert.ok(report.warnings.some(text => text.includes('仅费用、仅退款')));
});

test('provisional profit includes refund-only rows, store fees, positive adjustments and known costs while excluding settlement', () => {
  const report = buildReport({ entries: [
    sale(),
    fee({ id: 'refund-only', postingNumber: 'RETURN-ONLY', category: 'refund', amount: -100 }),
    fee({ id: 'refund-reversal', postingNumber: 'RETURN-ONLY', category: 'refund', amount: 15 }),
    fee({ id: 'store-fee', postingNumber: '', category: 'other', amount: -80 }),
    fee({ id: 'store-credit', postingNumber: '', category: 'other', amount: 5 }),
    fee({ id: 'settlement', postingNumber: '', category: 'settlement', amount: -90 }),
  ], costs: rubCost });
  assert.equal(report.summary.netAccrual, 750);
  assert.equal(report.summary.operatingAccrual, 840);
  assert.equal(report.expenseSummary.knownCost, 200);
  assert.equal(report.expenseSummary.netExpenses, 360);
  assert.equal(report.summary.provisionalProfit, 640);
  assert.equal(report.summary.provisionalProfit, report.summary.sales - report.expenseSummary.netExpenses);
  assert.equal(report.summary.profit, null);
  assert.equal(report.summary.incompleteProfitCount, 1);
});

test('provisional profit retains available financial amounts for pending orders but remains null without accrual evidence', () => {
  const pendingOnly = buildReport({ orders: [metadata()], dateBasis: 'order' });
  assert.equal(pendingOnly.summary.provisionalProfit, null);
  assert.equal(pendingOnly.orders[0].profit, null);
  assert.equal(buildReport().summary.provisionalProfit, null);
  const missingDate = buildReport({ entries: [sale()], dateBasis: 'order' });
  assert.equal(missingDate.summary.provisionalProfit, null);
  const mixed = buildReport({ entries: [sale(), fee({ id: 'only-fee', postingNumber: 'P-2', amount: -50 })], orders: [metadata(), metadata({ postingNumber: 'P-2' }), metadata({ postingNumber: 'P-3' })], costs: rubCost, dateBasis: 'order' });
  assert.equal(mixed.summary.provisionalProfit, 750);
  assert.equal(mixed.summary.profit, null);
  assert.equal(mixed.orders.find(order => order.postingNumber === 'P-3').profit, null);
  const storeOnly = buildReport({ entries: [fee({ postingNumber: '', category: 'other', amount: -20 })], orders: [metadata()], dateBasis: 'order' });
  assert.equal(storeOnly.summary.provisionalProfit, -20);
  const blockedQuantity = buildReport({ entries: [sale({ quantity: null })], costs: rubCost });
  assert.equal(blockedQuantity.summary.profit, null);
  assert.equal(blockedQuantity.summary.provisionalProfit, 1000);
  assert.equal(blockedQuantity.expenseSummary.costIncomplete, true);
});

test('metadata-only orders display unknown financial fields and never create zero revenue', () => {
  const report = buildReport({ orders: [metadata()], costs: rubCost, dateBasis: 'order', from: '2026-11-01', to: '2026-11-01' });
  const order = report.orders[0];
  assert.equal(order.date, '2026-11-01');
  assert.equal(order.accrualFrom, null);
  assert.equal(order.accrualTo, null);
  assert.equal(order.accrualLabel, '暂入账');
  assert.deepEqual(order.entries, []);
  assert.deepEqual(order.flags, ['not_accrued']);
  assert.equal(order.status, 'pending');
  assert.equal(order.items[0].name, '订单商品 A');
  assert.equal(order.items[0].quantity, 2);
  for (const field of ['sales', 'refunds', 'commission', 'logistics', 'other', 'settlement', 'netAccrual', 'operatingAccrual', 'cost', 'knownCost', 'profit']) assert.equal(order[field], null, field);
  for (const field of ['sales', 'netAccrual', 'operatingAccrual', 'knownCost', 'knownProfit', 'profit']) assert.equal(report.summary[field], null, field);
  assert.equal(report.summary.orderProfit, null);
  assert.equal(report.summary.pendingCount, 1);
  assert.equal(report.summary.notAccruedCount, 1);
  assert.equal(report.summary.incompleteProfitCount, 0);
  assert.deepEqual(report.daily, []);
  assert.ok(report.categories.every(category => category.value === null));
});

test('not-accrued orders are counted separately and do not block profit on accrued orders', () => {
  const report = buildReport({ entries: [sale()], orders: [metadata(), metadata({ postingNumber: 'P-2' })], costs: rubCost, dateBasis: 'order', from: '2026-11-01', to: '2026-11-01' });
  assert.equal(report.orders.length, 2);
  assert.equal(report.summary.sales, 1000);
  assert.equal(report.summary.netAccrual, 1000);
  assert.equal(report.summary.knownProfit, 800);
  assert.equal(report.summary.orderProfit, 800);
  assert.equal(report.summary.profit, 800);
  assert.equal(report.summary.incompleteProfitCount, 0);
  assert.equal(report.expenseSummary.costIncomplete, false);
  assert.equal(report.summary.accruedOrderCount, 1);
  assert.equal(report.summary.notAccruedCount, 1);
});

test('missing order dates are never inferred from timestamps or accruals and disclose omitted orders', () => {
  const entries = [sale(), sale({ id: 'unknown', postingNumber: 'P-unknown' })];
  const orders = [metadata(), metadata({ postingNumber: 'P-time-only', orderDate: null })];
  const report = buildReport({ entries, orders, costs: rubCost, dateBasis: 'order', from: '2026-11-01', to: '2026-11-01' });
  assert.deepEqual(report.orders.map(order => order.postingNumber), ['P-1']);
  assert.equal(report.summary.orderDateMissingCount, 2);
  assert.equal(report.summary.pendingCount, 2);
  assert.equal(report.summary.incompleteProfitCount, 2);
  assert.equal(report.summary.netAccrual, 1000);
  assert.equal(report.summary.profit, null);
  assert.ok(report.warnings.some(text => /2 个订单缺少可靠下单日期/.test(text)));
  const unknownOnly = buildReport({ entries: [sale()], dateBasis: 'order' });
  assert.deepEqual(unknownOnly.orders, []);
  assert.equal(unknownOnly.summary.netAccrual, null);
  assert.equal(unknownOnly.summary.profit, null);
  const searched = buildReport({ entries, orders, costs: rubCost, dateBasis: 'order', search: 'P-1' });
  assert.equal(searched.summary.orderDateMissingCount, 0);
  assert.equal(searched.summary.profit, 800);
});

test('order totals deduct all period store expenses without allocating them to individual orders', () => {
  const entries = [
    sale({ date: '2026-12-01' }), fee({ date: '2026-12-01' }),
    fee({ id: 'ad', postingNumber: '', category: 'other', amount: -200 }),
    fee({ id: 'warehouse', postingNumber: '', category: 'other', amount: -30 }),
    fee({ id: 'subscription', postingNumber: '', category: 'other', amount: -10 }),
    fee({ id: 'adjustment', postingNumber: '', category: 'other', amount: 40 }),
    fee({ id: 'settlement', postingNumber: '', category: 'settlement', amount: -50 }),
    fee({ id: 'outside-period', postingNumber: '', category: 'other', amount: -999, date: '2026-12-01' }),
  ];
  const report = buildReport({ entries, orders: [metadata()], costs: rubCost, dateBasis: 'order', from: '2026-11-01', to: '2026-11-30' });
  assert.equal(report.orders[0].netAccrual, 900);
  assert.equal(report.orders[0].profit, 700);
  assert.equal(report.summary.orderProfit, 700);
  assert.equal(report.summary.storeExpenses, 240);
  assert.equal(report.summary.storeIncome, 40);
  assert.equal(report.summary.storeOperatingNet, -200);
  assert.equal(report.summary.unallocated, -250);
  assert.equal(report.summary.netAccrual, 650);
  assert.equal(report.summary.operatingAccrual, 700);
  assert.equal(report.summary.profit, 500);
  assert.equal(report.categories.reduce((sum, item) => sum + item.value, 0), 650);
  assert.deepEqual(report.daily, [{ date: '2026-11-01', netAccrual: 650 }]);
  assert.ok(report.warnings.some(text => text.includes('不是标准现金流月报')));
});

test('missing costs allow order-basis estimates after store expenses while priced items need quantities', () => {
  const entries = [sale(), fee({ id: 'ad', postingNumber: '', category: 'other', amount: -200 })];
  const report = buildReport({ entries, orders: [metadata()], dateBasis: 'order' });
  assert.equal(report.orders[0].cost, 0);
  assert.equal(report.orders[0].profit, 1000);
  assert.equal(report.orders[0].status, 'pending');
  assert.equal(report.summary.orderProfit, 1000);
  assert.equal(report.summary.profit, 800);
  assert.equal(report.summary.profitEstimated, true);
  assert.equal(report.summary.pendingCount, 1);
  assert.equal(report.summary.incompleteProfitCount, 0);
  const knownPriceMissingQuantity = buildReport({ entries: [sale({ quantity: null })], orders: [metadata()], costs: rubCost, dateBasis: 'order' });
  assert.equal(knownPriceMissingQuantity.summary.profit, null);
  assert.equal(knownPriceMissingQuantity.summary.incompleteProfitCount, 1);
  const missingPriceAndQuantity = buildReport({ entries: [sale({ quantity: null })], orders: [metadata()], dateBasis: 'order' });
  assert.equal(missingPriceAndQuantity.summary.profit, 1000);
  assert.equal(missingPriceAndQuantity.summary.profitEstimated, true);
  const defaultFx = buildReport({ entries: [sale()], orders: [metadata()], costs: [{ sku: 'A', unitCost: 10, currency: 'CNY' }], dateBasis: 'order' });
  assert.equal(defaultFx.summary.profit, 800);
});

test('metadata search and pending/refund filters work for accrued and not-accrued orders without inventing quantity', () => {
  const orders = [metadata({ products: [{ sku: 'A', name: '可搜索商品', offer_id: 'offer-from-order', quantity: 7 }] }), metadata({ postingNumber: 'P-2', products: [{ sku: 'B', name: '尚未入账商品', offerId: 'unaccrued-offer', quantity: 3 }] })];
  const entries = [sale({ name: 'SKU A', offerId: '', quantity: 2 }), sale({ id: 'refund', category: 'refund', amount: -200 })];
  const report = buildReport({ entries, orders, dateBasis: 'order', search: '可搜索商品', status: 'refund_review' });
  assert.equal(report.orders.length, 1);
  assert.equal(report.orders[0].items[0].name, '可搜索商品');
  assert.equal(report.orders[0].items[0].offerId, 'item-a');
  assert.equal(report.orders[0].items[0].quantity, 2);
  assert.equal(report.orders[0].profit, 800);
  const notAccrued = buildReport({ entries, orders, dateBasis: 'order', search: 'unaccrued-offer', status: 'pending' });
  assert.equal(notAccrued.orders.length, 1);
  assert.equal(notAccrued.orders[0].postingNumber, 'P-2');
  assert.equal(notAccrued.orders[0].profit, null);
});

test('order metadata validation rejects invalid dates and conflicting duplicate dates but deduplicates identical postings', () => {
  assert.throws(() => buildReport({ dateBasis: 'created' }), /无效的日期口径/);
  assert.throws(() => buildReport({ orders: {} }), /必须是数组/);
  assert.throws(() => buildReport({ orders: [metadata({ orderDate: '2026-02-30' })] }), /有效的/);
  assert.throws(() => buildReport({ orders: [metadata(), metadata({ orderDate: '2026-11-02' })] }), /冲突的下单日期/);
  const report = buildReport({ orders: [metadata(), metadata()], dateBasis: 'order' });
  assert.equal(report.orders.length, 1);
  assert.equal(report.summary.notAccruedCount, 1);
  const empty = buildReport({ dateBasis: 'order', from: '2026-11-01', to: '2026-11-30' });
  assert.equal(empty.summary.profit, 0);
  assert.equal(empty.summary.netAccrual, 0);
});

test('settlement-only periods and offsetting adjustments remain visible without phantom operating costs', () => {
  const entries = [fee({ id: 'settlement-1', postingNumber: '', category: 'settlement', amount: -71121.24 })];
  const report = buildReport({ entries });
  assert.equal(report.summary.netAccrual, -71121.24);
  assert.equal(report.summary.operatingAccrual, 0);
  assert.equal(report.summary.unallocated, -71121.24);
  assert.equal(report.summary.unallocatedOperating, 0);
  assert.equal(report.summary.profit, 0);
  assert.equal(report.summary.pendingCount, 0);
  const offset = buildReport({ entries: [...entries, fee({ id: 'settlement-2', postingNumber: '', category: 'settlement', amount: 71121.24 })] });
  assert.equal(offset.summary.netAccrual, 0);
  assert.equal(offset.summary.profit, 0);
  assert.ok(offset.warnings.some(text => /资金结算调整共 2 条，净额 0.00 RUB/.test(text)));
});

test('unknown fee labels and transfer-like names stay in operating profit unless explicitly classified settlement', () => {
  const entries = [sale(), fee({ id: 'unknown', category: 'other', amount: -70, rawType: '72: SetOff' }), fee({ id: 'payment', category: 'transfer', amount: -30, rawType: 'Unknown transfer payment' })];
  const report = buildReport({ entries, costs: rubCost });
  assert.equal(report.summary.netAccrual, 900);
  assert.equal(report.summary.operatingAccrual, 900);
  assert.equal(report.summary.settlement, 0);
  assert.equal(report.summary.profit, 700);
  assert.equal(report.warnings.some(text => text.startsWith('资金结算调整共')), false);
});

test('expense summary includes signed refunds, explicit fee families and compensation while excluding sales and settlement', () => {
  const shared = (id, amount, rawType, category = 'other') => fee({ id, postingNumber: '', sku: '', category, amount, rawType });
  const entries = [sale(), fee(), fee({ id: 'commission-refund', amount: 10 }), fee({ id: 'delivery', category: 'logistics', amount: -50 }),
    fee({ id: 'refund-charge', category: 'refund', amount: -200 }), fee({ id: 'refund-reversal', category: 'refund', amount: 30 }),
    shared('ad', -80, '54: Продвижение товара'), shared('click', -40, '41: Оплата за клик'), shared('ad-credit', 5, '54: Продвижение товара'),
    shared('storage', -20, '79: Временное размещение товара партнерами'), shared('storage-unknown', -6, '79: UnverifiedStorageAlias'),
    shared('premium', -10, '52: Подписка Premium'), shared('analytics', -12, '127: Аналитика Plus'),
    shared('compensation', 25, '10: Компенсация'), shared('unknown-ad', -7, '999: Promotion storage subscription'),
    shared('settlement-out', -300, '72: SetOff', 'settlement'), shared('settlement-in', 10, '72: SetOff', 'settlement')];
  const report = buildReport({ entries, costs: rubCost });
  const expenses = report.expenseSummary;
  const row = key => expenses.rows.find(item => item.key === key);
  assert.equal(expenses.totalOutflow, 525);
  assert.equal(expenses.totalInflow, 70);
  assert.equal(expenses.knownCost, 200);
  assert.equal(expenses.netExpenses, 655);
  assert.equal(expenses.costIncomplete, false);
  assert.equal(expenses.missingCostSkuCount, 0);
  assert.equal(row('advertising').outflow, 120);
  assert.equal(row('advertising').inflow, 5);
  assert.equal(row('advertising').netExpense, 115);
  assert.equal(row('advertising').count, 3);
  assert.equal(row('storage').outflow, 20);
  assert.equal(row('subscription').outflow, 22);
  assert.equal(row('other').outflow, 13);
  assert.equal(row('other').inflow, 25);
  assert.equal(row('refund').netExpense, 170);
  assert.equal(row('commission').netExpense, 90);
  assert.equal(expenses.settlement.outflow, 300);
  assert.equal(expenses.settlement.inflow, 10);
  assert.equal(expenses.settlement.netExpense, 290);
  assert.equal(expenses.settlement.count, 2);
  assert.equal(expenses.rows.some(item => item.key === 'settlement'), false);
  assert.equal(report.summary.sales - expenses.netExpenses, report.summary.profit);
  assert.equal(report.summary.profit, 345);
});

test('expense summary follows selected order cohort and adds period store fees without out-of-range leakage', () => {
  const entries = [sale({ date: '2026-12-01' }), fee({ date: '2026-12-01' }),
    sale({ id: 'outside-sale', postingNumber: 'P-2' }), fee({ id: 'outside-fee', postingNumber: 'P-2', amount: -500 }),
    fee({ id: 'store-ad', postingNumber: '', category: 'other', amount: -80, rawType: '41: Оплата за клик' }),
    fee({ id: 'future-ad', postingNumber: '', category: 'other', amount: -999, rawType: '41: Оплата за клик', date: '2026-12-01' })];
  const report = buildReport({ entries, orders: [metadata(), metadata({ postingNumber: 'P-2', orderDate: '2026-10-31' })], dateBasis: 'order', from: '2026-11-01', to: '2026-11-30' });
  assert.equal(report.expenseSummary.totalOutflow, 180);
  assert.equal(report.expenseSummary.totalInflow, 0);
  assert.equal(report.expenseSummary.knownCost, 0);
  assert.equal(report.expenseSummary.netExpenses, 180);
  assert.equal(report.expenseSummary.costIncomplete, true);
  assert.equal(report.expenseSummary.missingCostSkuCount, 1);
  assert.equal(report.summary.profit, 820);
  assert.equal(report.summary.sales - report.expenseSummary.netExpenses, report.summary.profit);
  const pending = buildReport({ orders: [metadata()], dateBasis: 'order' });
  assert.equal(pending.expenseSummary.netExpenses, null);
  assert.equal(pending.expenseSummary.knownCost, null);
  assert.equal(pending.expenseSummary.costIncomplete, false);
});

test('day trends reconcile all included sales, known costs, refunds, advertising and fee-only entries on both date bases', () => {
  const scope = {
    from: '2026-11-01', to: '2026-11-07', costs: rubCost, settings: { rubPerCny: '8.4' },
    entries: [
      sale(), sale({ id: 's2', date: '2026-11-02', quantity: 1, amount: 400 }),
      fee({ date: '2026-11-03' }),
      fee({ id: 'ad-reversal', date: '2026-11-03', category: 'other', amount: 5.04, rawType: '54: ads' }),
      fee({ id: 'store-ad', date: '2026-11-04', postingNumber: '', category: 'other', amount: -40.05, rawType: '41: ads' }),
      fee({ id: 'settlement', date: '2026-11-04', postingNumber: '', category: 'settlement', amount: -100 }),
      fee({ id: 'refund', postingNumber: 'P-2', date: '2026-11-05', category: 'refund', amount: -200 }),
    ],
    orders: [metadata({ orderDate: '2026-11-02' }), metadata({ postingNumber: 'P-2', orderDate: '2026-11-03' }), metadata({ postingNumber: 'P-3', orderDate: '2026-11-06' })],
  };
  for (const dateBasis of ['accrual', 'order']) {
    const report = buildReport({ ...scope, dateBasis });
    const sum = key => report.trend.reduce((total, row) => total + Math.round(100 * (row[key] ?? 0)), 0) / 100;
    assert.equal(sum('sales'), report.summary.sales);
    assert.equal(sum('netExpenses'), report.expenseSummary.netExpenses);
    assert.equal(sum('advertising'), report.expenseSummary.rows.find(row => row.key === 'advertising').netExpense);
    assert.equal(sum('profit'), report.summary.provisionalProfit);
    assert.equal(sum('netAccrual'), report.summary.netAccrual);
    assert.equal(sum('knownCost'), report.summary.knownCost);
    assert.equal(sum('orderCount'), report.summary.orderCount);
    assert.equal(sum('notAccruedCount'), report.summary.notAccruedCount);
    assert.deepEqual(report.cnySummary, { rate: 8.4, rateIsDefault: false, sales: 166.67, netExpenses: 75.6, advertising: 4.17, profit: 91.07, knownCost: 35.71, netAccrual: 114.88, refunds: -23.81, refundAmount: 23.81, refundReversal: 0, refundNet: 23.81 });
    for (const key of ['refunds','refundAmount','refundReversal','refundNet']) assert.equal(sum(key), report.summary[key]);
    const trendByDate = Object.fromEntries(report.trend.map(row => [row.date, row]));
    assert.equal(trendByDate['2026-11-04'].profit, -40.05);
    assert.equal(trendByDate['2026-11-04'].advertising, 40.05);
    assert.equal(trendByDate['2026-11-04'].advertisingCny, 4.77);
    assert.equal(trendByDate['2026-11-04'].netAccrual, -140.05);
    assert.equal(trendByDate['2026-11-07'], undefined);
    if (dateBasis === 'accrual') {
      assert.deepEqual(report.trend.map(row => row.date), ['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05']);
      assert.equal(trendByDate['2026-11-01'].knownCost, 200);
      assert.equal(trendByDate['2026-11-02'].knownCost, 100);
      assert.equal(trendByDate['2026-11-03'].profit, -94.96);
      assert.equal(trendByDate['2026-11-05'].profit, -200);
    } else {
      assert.deepEqual(report.trend.map(row => row.date), ['2026-11-02', '2026-11-03', '2026-11-04', '2026-11-06']);
      assert.equal(trendByDate['2026-11-02'].knownCost, 300);
      assert.equal(trendByDate['2026-11-02'].profit, 1005.04);
      assert.equal(trendByDate['2026-11-03'].profit, -200);
      assert.equal(trendByDate['2026-11-06'].orderCount, 1);
      assert.equal(trendByDate['2026-11-06'].notAccruedCount, 1);
      for (const field of ['profit', 'profitCny', 'sales', 'advertising', 'netExpenses', 'knownCost']) assert.equal(trendByDate['2026-11-06'][field], null);
    }
  }
});

test('cross-platform advertising labels and negative currency rounding match trend totals', () => {
  const report = buildReport({
    platform: 'yandex', settings: { rubPerCny: 2 },
    entries: [fee({ postingNumber: '', category: 'other', expenseCategory: 'advertising', amount: '-0.01' }), fee({ id: 'not-ozon', postingNumber: '', category: 'other', rawType: '54: different platform', amount: '-0.02' })],
  });
  assert.equal(report.trend[0].advertising, 0.01);
  assert.equal(report.trend[0].advertisingCny, 0.01);
  assert.equal(report.trend[0].profit, -0.03);
  assert.equal(report.trend[0].profitCny, -0.02);
  assert.equal(report.cnySummary.profit, -0.02);
  assert.equal(buildReport({ orders: [metadata()], dateBasis: 'order' }).cnySummary.profit, null);
  assert.deepEqual(buildReport().trend, []);
});

test('order items expose only verified platform quantity sources', () => {
  for (const source of ['finance', 'posting']) {
    const report = buildReport({ entries: [sale({ quantitySource: source })] });
    assert.equal(report.orders[0].items[0].quantitySource, source);
    assert.equal(report.orders[0].items[0].quantity, 2);
  }
  const unknown = buildReport({ entries: [sale({ quantitySource: 'manual' })] });
  assert.equal(unknown.orders[0].items[0].quantitySource, null);
  const mixed = buildReport({ entries: [sale({ quantitySource: 'finance' }), sale({ id: 'second', quantitySource: 'posting' })] });
  assert.equal(mixed.orders[0].items[0].quantity, 4);
  assert.equal(mixed.orders[0].items[0].quantitySource, null);
  const waiting = buildReport({ orders: [metadata()], dateBasis: 'order' });
  assert.equal(waiting.orders[0].items[0].quantitySource, 'posting');
  assert.equal(waiting.orders[0].items[0].quantity, 2);
});

test('unique posting metadata fills display quantities without changing sale evidence or COGS', () => {
  const orders = [metadata({ products: [{ sku: 'A', offerId: 'item-a', name: '订单商品 A', quantity: 7 }] })];
  const fees = buildReport({ entries: [fee()], orders, costs: rubCost });
  assert.equal(fees.orders[0].items[0].quantity, 7);
  assert.equal(fees.orders[0].items[0].quantitySource, 'posting');
  assert.equal(fees.orders[0].cost, null);
  assert.equal(fees.orders[0].knownCost, 0);
  assert.equal(fees.orders[0].profit, null);
  assert.ok(fees.orders[0].flags.includes('sale_outside_period'));
  assert.equal(fees.summary.provisionalProfit, -100);
  const missingSaleQuantity = buildReport({ entries: [sale({ quantity: null })], orders, costs: rubCost });
  assert.equal(missingSaleQuantity.orders[0].items[0].quantity, 7);
  assert.equal(missingSaleQuantity.orders[0].items[0].quantitySource, 'posting');
  assert.equal(missingSaleQuantity.orders[0].cost, null);
  assert.equal(missingSaleQuantity.orders[0].profit, null);
  assert.ok(missingSaleQuantity.orders[0].flags.includes('quantity_missing'));
  const finance = buildReport({ entries: [sale({ quantitySource: 'finance' })], orders, costs: rubCost });
  assert.equal(finance.orders[0].items[0].quantity, 2);
  assert.equal(finance.orders[0].items[0].quantitySource, 'finance');
  assert.equal(finance.orders[0].cost, 200);
  const offerMatch = buildReport({ entries: [fee({ sku: '' })], orders });
  assert.equal(offerMatch.orders[0].items[0].quantity, 7);
  assert.equal(offerMatch.orders[0].items[0].quantitySource, 'posting');
});

test('ambiguous or invalid posting product quantities never fill a missing displayed quantity', () => {
  for (const products of [
    [{ sku: 'A', quantity: 2 }, { sku: 'A', quantity: 3 }],
    [{ sku: 'A', quantity: 2 }, { sku: 'A', quantity: null }],
    [{ sku: 'A', quantity: 0 }],
    [{ sku: 'A', quantity: 1.5 }],
    [{ sku: 'OTHER', quantity: 2 }],
  ]) {
    const report = buildReport({ entries: [fee()], orders: [metadata({ products })] });
    assert.equal(report.orders[0].items[0].quantity, null);
    assert.equal(report.orders[0].items[0].quantitySource, null);
    assert.equal(report.orders[0].profit, null);
  }
});
