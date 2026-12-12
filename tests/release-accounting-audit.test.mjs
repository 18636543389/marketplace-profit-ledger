import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { verifyReleaseAccounting, parseReleaseAuditArgs } from '../scripts/verify-release-accounting.mjs';

const modulePath = resolve('src/accounting.mjs');
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'release-accounting-audit-'));
  const registry = new DatabaseSync(join(root, 'shops.sqlite'));
  registry.exec('CREATE TABLE shops(id TEXT PRIMARY KEY, platform TEXT, owner_id TEXT, name TEXT)');
  const ids = ['default', '11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];
  const files = [join(root, 'shops.sqlite')];
  for (const [i, platform] of ['ozon', 'wb', 'yandex'].entries()) {
    registry.prepare('INSERT INTO shops VALUES(?,?,?,?)').run(ids[i], platform, 'PRIVATE-OWNER', 'PRIVATE-SHOP');
    const directory = ids[i] === 'default' ? root : join(root, 'shops', ids[i]);
    mkdirSync(directory, { recursive: true });
    const file = join(directory, 'ledger.sqlite'); files.push(file);
    const db = new DatabaseSync(file);
    db.exec(`CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT);
      CREATE TABLE entries(mode TEXT,id TEXT,date TEXT,value TEXT);
      CREATE TABLE order_meta(mode TEXT,posting_number TEXT,order_date TEXT,value TEXT);
      CREATE TABLE costs(mode TEXT,sku TEXT,effective_from TEXT,value TEXT);`);
    db.prepare('INSERT INTO settings VALUES(?,?)').run('settings', JSON.stringify({ rubPerCny: 10, apiKey: 'PRIVATE-API-KEY' }));
    const order = { postingNumber: 'PRIVATE-ORDER', orderDate: '2026-11-02', status: 'delivered', products: [{ sku: 'PRIVATE-SKU', quantity: 2, price: 500, name: 'PRIVATE-BUYER-NAME' }] };
    db.prepare('INSERT INTO order_meta VALUES(?,?,?,?)').run('live', order.postingNumber, order.orderDate, JSON.stringify(order));
    const pending = { ...order, postingNumber: 'PRIVATE-PENDING', orderDate: '2026-11-04', status: 'processing' };
    db.prepare('INSERT INTO order_meta VALUES(?,?,?,?)').run('live', pending.postingNumber, pending.orderDate, JSON.stringify(pending));
    const put = db.prepare('INSERT INTO entries VALUES(?,?,?,?)');
    for (const [index, [category, amount, postingNumber]] of [['sale', 1000, order.postingNumber], ['commission', -100, order.postingNumber], ['logistics', -50, order.postingNumber], ['other', -20, ''], ['refund', -50, order.postingNumber]].entries()) {
      const entry = { id: String(index), date: '2026-11-03', postingNumber, sku: 'PRIVATE-SKU', name: 'PRIVATE-BUYER-NAME', category, amount, quantity: category === 'sale' ? 2 : null, currency: 'RUB' };
      put.run('live', entry.id, entry.date, JSON.stringify(entry));
    }
    const cost = { sku: 'PRIVATE-SKU', unitCost: 100, currency: 'RUB', effectiveFrom: '2026-01-01' };
    db.prepare('INSERT INTO costs VALUES(?,?,?,?)').run('live', cost.sku, cost.effectiveFrom, JSON.stringify(cost));
    db.close();
  }
  registry.close();
  return { root, files, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('same module passes both bases for all platforms without database writes or leaking private values', async () => {
  const f = fixture();
  try {
    const before = f.files.map(file => readFileSync(file));
    const result = await verifyReleaseAccounting({ dataDir: f.root, oldModule: modulePath, newModule: modulePath });
    assert.equal(result.status, 'pass');
    assert.equal(result.shopCount, 3);
    assert.equal(result.inclusiveDays, 366);
    for (const shop of result.shops) {
      assert.equal(shop.counts.orders, 2);
      assert.equal(shop.counts.entries, 5);
      assert.equal(shop.counts.costs, 1);
      assert.equal(shop.counts.paymentRegisterRows, 0);
      assert.equal(shop.periods.length, 2);
      assert.ok(shop.periods.every(period => period.status === 'pass' && !period.differences.length));
      assert.equal(shop.periods[0].actual.sales, 1000);
      assert.equal(shop.periods[0].actual.knownCost, 200);
    }
    assert.ok(!JSON.stringify(result).includes('PRIVATE-'));
    f.files.forEach((file, i) => assert.deepEqual(readFileSync(file), before[i]));
    const db = new DatabaseSync(f.files[1], { readOnly: true });
    try { assert.equal(db.prepare("SELECT count(*) n FROM sqlite_master WHERE name='payment_register'").get().n, 0); }
    finally { db.close(); }
  } finally { f.cleanup(); }
});

test('changed actual sales fails and emits only aggregate differences', async () => {
  const f = fixture();
  try {
    const changed = join(f.root, 'changed.mjs');
    writeFileSync(changed, `import {buildReport as original} from ${JSON.stringify(pathToFileURL(modulePath).href)}; export function buildReport(input){ const r=original(input);r.summary.sales+=1;return r; }`);
    const result = await verifyReleaseAccounting({ dataDir: f.root, oldModule: modulePath, newModule: changed, basis: 'accrual' });
    assert.equal(result.status, 'fail');
    assert.ok(result.shops.every(shop => shop.periods[0].differences.some(diff => diff.field === 'summary.sales' && diff.before === 1000 && diff.after === 1001)));
    assert.ok(!JSON.stringify(result).includes('PRIVATE-'));
  } finally { f.cleanup(); }
});

test('missing database never creates a file and invalid ranges/arguments fail closed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'release-accounting-empty-'));
  try {
    await assert.rejects(verifyReleaseAccounting({ dataDir: root, oldModule: modulePath, newModule: modulePath }), /EXPECTED_EXISTING_ABSOLUTE_FILE/);
    assert.equal(existsSync(join(root, 'shops.sqlite')), false);
    await assert.rejects(verifyReleaseAccounting({ dataDir: root, oldModule: modulePath, newModule: modulePath, from: '2026-02-30' }), /INVALID_DATE_RANGE/);
    assert.throws(() => parseReleaseAuditArgs(['--data', root, '--data', root]), /INVALID_CLI_ARGUMENTS/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
