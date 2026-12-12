import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store, LEDGER_SCHEMA_VERSION } from '../src/store.mjs';
import { getYandexPlacement, YANDEX_PLACEMENT_CACHE_KEY } from '../src/yandex-pricing.mjs';

function temporary(t) {
  const directory = mkdtempSync(join(tmpdir(), 'ledger-database-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}
const placement = () => ({ platform: 'yandex', source: 'Yandex 官方类目上架费率', url: 'https://yandex.ru/support/marketplace/ru/introduction/rates/placement', asOf: new Date().toISOString(), rates: [{ groupName: 'Техника', categoryName: 'Батарейки', fulfillment: 'FBS', commissionPercent: 20 }] });

test('legacy ledger upgrades transactionally, preserves rows and reopens business data with shop/mode isolation', t => {
  const directory = temporary(t), file = join(directory, 'ledger.sqlite');
  let legacy = new DatabaseSync(file);
  legacy.exec('CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT NOT NULL); CREATE TABLE entries(mode TEXT NOT NULL,id TEXT NOT NULL,date TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(mode,id));');
  const entry = { id: 'one', date: '2026-11-26', category: 'sale', amount: 100 };
  legacy.prepare('INSERT INTO entries VALUES(?,?,?,?)').run('live', entry.id, entry.date, JSON.stringify(entry));
  legacy.prepare('INSERT INTO settings VALUES(?,?)').run('encryptedApiKey', JSON.stringify('encrypted-test-value'));
  legacy.close();
  let store = new Store(directory);
  assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, LEDGER_SCHEMA_VERSION);
  assert.deepEqual(store.entries('live'), [entry]);
  assert.equal(store.get('encryptedApiKey'), 'encrypted-test-value');
  const order = { postingNumber: 'order-1', orderDate: '2026-11-26', products: [{ sku: 'sku-1', quantity: 2 }] };
  const cost = { sku: 'sku-1', effectiveFrom: '2026-01-01', unitCost: 20, currency: 'RUB' };
  const snapshot = { postingNumber: 'order-1', sourceSnapshots: [{ sourceFrom: '2026-11-01', sourceTo: '2026-11-26' }] };
  const payment = { id: 'payment-1', postingNumber: 'order-1', amount: '100.00', executionStatus: 'pending' };
  const settings = { rubPerCny: '10', shopName: 'saved shop' };
  store.transaction(() => {
    store.saveOrders('live', [order]); store.cost('live', cost);
    store.cost('demo', { ...cost, unitCost: 999 });
    store.saveOrderFinanceSnapshots('live', [snapshot]); store.replacePaymentRegister('live', [payment]);
    store.set('settings', settings); store.set('realtimeOrders', { enabled: true, intervalSeconds: 300 });
    store.set('wbFinanceCheckpoints', { version: 1, windows: [{ from: '2026-11-01', to: '2026-11-26', complete: true }] });
  });
  const plan = store.savePricingPlan('live', null, { input: { name: 'persisted', shipping: { mode: 'off', weightKg: '1' } }, result: { salePrice: 100 } }, '2026-11-26T00:00:00Z');
  store.close();
  store = new Store(directory);
  try {
    assert.deepEqual(store.entries('live'), [entry]); assert.deepEqual(store.orders('live'), [order]);
    assert.deepEqual(store.costs('live'), [cost]); assert.equal(store.costs('demo')[0].unitCost, 999);
    assert.deepEqual(store.orderFinanceSnapshots('live'), [snapshot]); assert.deepEqual(store.paymentRegister('live'), [payment]);
    assert.deepEqual(store.get('settings'), settings); assert.equal(store.get('realtimeOrders').enabled, true);
    assert.equal(store.get('wbFinanceCheckpoints').windows.length, 1);
    assert.equal(store.pricingPlans('live')[0].id, plan.id);
    assert.deepEqual(store.pricingPlans('live')[0].input.shipping, { mode: 'off', weightKg: '1' });
    const second = new Store(join(directory, 'other-shop'));
    try { assert.deepEqual(second.entries('live'), []); assert.deepEqual(second.costs('live'), []); assert.deepEqual(second.pricingPlans('live'), []); assert.equal(second.get('encryptedApiKey'), null); }
    finally { second.close(); }
  } finally { store.close(); }
});

test('schema upgrade rolls back on failure and refuses a newer schema without modifying it', t => {
  const badDirectory = temporary(t), badFile = join(badDirectory, 'ledger.sqlite');
  const bad = new DatabaseSync(badFile);
  bad.exec('CREATE TABLE entries(mode TEXT,id TEXT,value TEXT); INSERT INTO entries VALUES(\'live\',\'kept\',\'{}\');'); bad.close();
  assert.throws(() => new Store(badDirectory));
  const reopened = new DatabaseSync(badFile, { readOnly: true });
  try {
    assert.equal(reopened.prepare('PRAGMA user_version').get().user_version, 0);
    assert.equal(reopened.prepare("SELECT count(*) n FROM sqlite_master WHERE name='pricing_plans'").get().n, 0);
    assert.equal(reopened.prepare('SELECT count(*) n FROM entries').get().n, 1);
  } finally { reopened.close(); }
  const futureDirectory = temporary(t), futureFile = join(futureDirectory, 'ledger.sqlite');
  const future = new DatabaseSync(futureFile); future.exec(`PRAGMA user_version=${LEDGER_SCHEMA_VERSION + 1}; CREATE TABLE saved(value TEXT); INSERT INTO saved VALUES('kept');`); future.close();
  const before = readFileSync(futureFile);
  assert.throws(() => new Store(futureDirectory), /较新软件版本/);
  assert.deepEqual(readFileSync(futureFile), before);
});

test('Yandex reference tariffs persist in SQLite, survive restart and do not create a JSON cache', async t => {
  const directory = temporary(t);
  let store = new Store(directory), requests = 0;
  const html = '<table><tr><td>Родительская категория</td><td>Категория</td><td>Тариф FBY</td><td>Тариф FBS</td><td>Тариф Экспресс</td><td>Тариф DBS</td></tr><tr><td>Техника</td><td>Батарейки</td><td>15%</td><td>20%</td><td>25%</td><td>30%</td></tr></table>';
  const options = { fetchImpl: async () => { requests++; return new Response(html, { headers: { 'content-type': 'text/html' } }); } };
  const [a, b] = await Promise.all([getYandexPlacement(store, options), getYandexPlacement(store, options)]);
  assert.equal(requests, 1); assert.deepEqual(a, b); assert.deepEqual(store.get(YANDEX_PLACEMENT_CACHE_KEY), a);
  store.close(); store = new Store(directory);
  try { assert.deepEqual(await getYandexPlacement(store, { fetchImpl: async () => { throw new Error('must not fetch'); } }), a); }
  finally { store.close(); }
  assert.equal(existsSync(join(directory, 'yandex-public-placement.json')), false);
});

test('fresh legacy tariff file is imported once, retained unchanged, and expired cache cannot be served as current', async t => {
  const directory = temporary(t), file = join(directory, 'yandex-public-placement.json'), saved = placement();
  writeFileSync(file, JSON.stringify(saved)); const original = readFileSync(file);
  const store = new Store(directory);
  try {
    const result = await getYandexPlacement(store, { legacyDirectory: directory, fetchImpl: async () => { throw new Error('must not fetch'); } });
    assert.deepEqual(result, saved); assert.deepEqual(store.get(YANDEX_PLACEMENT_CACHE_KEY), saved); assert.deepEqual(readFileSync(file), original);
    store.set(YANDEX_PLACEMENT_CACHE_KEY, { ...saved, asOf: '2020-01-01T00:00:00Z' });
    await assert.rejects(getYandexPlacement(store, { legacyDirectory: directory, fetchImpl: async () => { throw new Error('offline'); } }), /未能读取/);
    assert.equal(store.get(YANDEX_PLACEMENT_CACHE_KEY).asOf, '2020-01-01T00:00:00Z');
  } finally { store.close(); }
});
