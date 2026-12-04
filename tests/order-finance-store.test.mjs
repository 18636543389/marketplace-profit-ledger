import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { Store } from '../src/store.mjs';

test('order finance snapshots persist independently by mode and posting, survive range replacement and appear in safe exports', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ledger-order-finance-'));
  let store = new Store(directory);
  t.after(async () => { store.close(); assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep + 'ledger-order-finance-')); await rm(directory, { recursive: true, force: true }); });
  const live = { postingNumber: 'ORDER1', schemaVersion: 1, items: [{ sku: 'SKU1', sales: '100.00' }] }, demo = { ...live, items: [] };
  store.transaction(() => { store.saveOrderFinanceSnapshots('live', [live]); store.saveOrderFinanceSnapshots('demo', [demo]); });
  store.replaceRange('live', '2026-10-01', '2026-11-25', []);
  assert.deepEqual(store.orderFinanceSnapshots('live'), [live]); assert.deepEqual(store.orderFinanceSnapshots('demo'), [demo]); assert.equal(store.entries('live').length, 0);
  store.close(); store = new Store(directory);
  assert.deepEqual(store.backup().orderFinanceSnapshots, [live]); assert.deepEqual(store.businessBackup().orderFinanceSnapshots, [live]);
  assert.throws(() => store.transaction(() => { store.saveOrderFinanceSnapshots('live', [{ ...live, items: [] }]); throw new Error('rollback fixture'); }));
  assert.deepEqual(store.orderFinanceSnapshots('live'), [live]);
  store.saveOrderFinanceSnapshots('live', [{ ...live, items: [{ sku: 'SKU1', sales: '120.00' }] }]);
  assert.equal(store.orderFinanceSnapshots('live').length, 1); assert.equal(store.orderFinanceSnapshots('live')[0].items[0].sales, '120.00');
});
