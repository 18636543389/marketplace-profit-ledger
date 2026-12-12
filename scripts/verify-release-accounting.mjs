#!/usr/bin/env node
// Release audit only: never import Store, migrate, sync, or contact platform APIs.
// Both versions receive independent copies of one read-only snapshot per shop.
import { DatabaseSync } from 'node:sqlite';
import { existsSync, statSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';

const REQUIRED = ['sales', 'refunds', 'commission', 'logistics', 'other', 'settlement', 'netAccrual', 'operatingAccrual', 'knownCost', 'orderCount'];
const SUMMARY = [...REQUIRED, 'profit', 'provisionalProfit', 'orderProfit', 'knownOrderProfit', 'profitEstimated', 'estimatedOrderCount', 'missingCostSkuCount', 'incompleteProfitCount', 'knownProfit', 'knownNetAccrual', 'pendingNetAccrual', 'pendingCount', 'notAccruedCount', 'accruedOrderCount', 'orderDateMissingCount', 'unallocated', 'unallocatedOperating', 'storeExpenses', 'storeIncome', 'storeOperatingNet', 'unallocatedCount', 'unallocatedPending'];
const CNY = ['rate', 'rateIsDefault', 'sales', 'netExpenses', 'advertising', 'profit', 'knownCost', 'netAccrual', 'refunds'];
const DAILY = ['orderCount', 'notAccruedCount', 'entryCount', 'sales', 'netExpenses', 'advertising', 'profit', 'knownCost', 'netAccrual', 'refunds'];
const ORDER = ['sales', 'refunds', 'commission', 'logistics', 'other', 'settlement', 'netAccrual', 'operatingAccrual', 'cost', 'knownCost', 'profit'];
const day = value => /^\d{4}-\d{2}-\d{2}$/.test(value || '') && Number.isFinite(Date.parse(value)) && new Date(value + 'T00:00:00Z').toISOString().slice(0, 10) === value;
const own = (value, key) => Object.prototype.hasOwnProperty.call(value || {}, key);
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail = code => Object.assign(new Error(code), { auditCode: code });
const scalar = value => value === null || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value);
function pick(value, fields) {
  const result = {};
  for (const key of fields) if (own(value, key)) {
    if (!scalar(value[key])) throw fail('INVALID_AGGREGATE_VALUE');
    result[key] = value[key];
  }
  return result;
}
function existingFile(path) {
  if (!isAbsolute(path || '') || !existsSync(path) || !statSync(path).isFile()) throw fail('EXPECTED_EXISTING_ABSOLUTE_FILE');
  return realpathSync(path);
}
function openReadOnly(path) {
  const db = new DatabaseSync(existingFile(path), { readOnly: true });
  db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=5000; BEGIN');
  return db;
}
function closeReadOnly(db) { try { db.exec('ROLLBACK'); } finally { db.close(); } }
function readShop(root, shop) {
  const file = existingFile(join(root, ...(shop.id === 'default' ? [] : ['shops', shop.id]), 'ledger.sqlite'));
  const rel = relative(root, file);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw fail('LEDGER_OUTSIDE_SNAPSHOT_ROOT');
  const db = openReadOnly(file);
  try {
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
    for (const table of ['settings', 'entries', 'order_meta', 'costs']) if (!tables.has(table)) throw fail('MISSING_REQUIRED_LEDGER_TABLE');
    const rows = (table, order) => tables.has(table) ? db.prepare(`SELECT value FROM ${table} WHERE mode='live' ORDER BY ${order}`).all().map(row => JSON.parse(row.value)) : [];
    const settings = db.prepare("SELECT json_extract(value,'$.rubPerCny') rubPerCny, json_extract(value,'$.wbSellerMarket') wbSellerMarket FROM settings WHERE key='settings'").get()??{};
    const data = {
      platform: shop.platform,
      entries: rows('entries', 'date,id'),
      orders: rows('order_meta', 'order_date,posting_number'),
      costs: rows('costs', 'sku,effective_from DESC'),
      orderFinanceSnapshots: rows('order_finance', 'posting_number'),
      paymentRegister: rows('payment_register', 'id'),
      settings,
    };
    return { data, counts: { entries: data.entries.length, orders: data.orders.length, costs: data.costs.length, financialSnapshots: data.orderFinanceSnapshots.length, paymentRegisterRows: data.paymentRegister.length } };
  } finally { closeReadOnly(db); }
}
function project(report) {
  if (!report || !Array.isArray(report.orders) || !Array.isArray(report.trend) || !report.summary) throw fail('INVALID_REPORT_SHAPE');
  for (const key of REQUIRED) if (!own(report.summary, key)) throw fail('MISSING_REQUIRED_ACTUAL_FIELD');
  const orderRows = report.orders.map(row => {
    if (typeof row.postingNumber !== 'string' || !Array.isArray(row.entries)) throw fail('INVALID_ORDER_SHAPE');
    return { key: row.postingNumber, entryCount: row.entries.length, values: pick(row, ORDER) };
  }).sort((a, b) => a.key.localeCompare(b.key));
  const days = report.trend.map(row => {
    if (!day(row.date)) throw fail('INVALID_TREND_DATE');
    return { key: row.date, values: pick(row, DAILY) };
  }).sort((a, b) => a.key.localeCompare(b.key));
  return {
    summary: pick(report.summary, SUMMARY), cny: pick(report.cnySummary, CNY),
    counts: { selectedOrders: orderRows.length, selectedOrderEntries: orderRows.reduce((sum, row) => sum + row.entryCount, 0), unallocatedEntries: report.summary.unallocatedCount, trendDays: days.length },
    // Keys remain private in memory. Only aggregate mismatch labels are emitted.
    orderRows, days,
  };
}
function compare(before, after) {
  const differences = [];
  const compareScalars = (section, a, b, fields, required = []) => {
    for (const key of fields) {
      if (!own(a, key) && !own(b, key)) continue;
      if (!own(a, key) || !own(b, key)) {
        if (own(a, key) || required.includes(key)) differences.push({ field: `${section}.${key}`, reason: 'removed-or-missing' });
        continue; // Additive fields are allowed.
      }
      if (!Object.is(a[key], b[key]) && !(a[key] === 0 && b[key] === 0)) differences.push({ field: `${section}.${key}`, before: a[key], after: b[key] });
    }
  };
  compareScalars('summary', before.summary, after.summary, SUMMARY, REQUIRED);
  compareScalars('cnySummary', before.cny, after.cny, CNY);
  compareScalars('counts', before.counts, after.counts, Object.keys(before.counts), Object.keys(before.counts));
  for (const [name, fields] of [['orderRows', ORDER], ['days', DAILY]]) {
    const oldRows = before[name], newRows = after[name];
    if (hash(oldRows.map(row => row.key)) !== hash(newRows.map(row => row.key))) differences.push({ field: `${name}.membership`, reason: 'changed' });
    const oldKeys = new Set(oldRows.flatMap(row => Object.keys(row.values))), newKeys = new Set(newRows.flatMap(row => Object.keys(row.values)));
    for (const key of fields) {
      if (!oldKeys.has(key)) continue; // New refund or reference fields may be added.
      if (!newKeys.has(key) || hash(oldRows.map(row => [row.key, row.values[key]])) !== hash(newRows.map(row => [row.key, row.values[key]]))) differences.push({ field: `${name}.${key}`, reason: 'changed' });
    }
    if (name === 'orderRows' && hash(oldRows.map(row => [row.key, row.entryCount])) !== hash(newRows.map(row => [row.key, row.entryCount]))) differences.push({ field: 'orderRows.entryCount', reason: 'changed' });
  }
  return differences;
}
async function calculation(buildReport, data, range) {
  const input = structuredClone({ ...data, ...range });
  const began = performance.now();
  try { return { value: project(await buildReport(input)), durationMs: Math.round(performance.now() - began) }; }
  catch (error) { return { error: error.auditCode || 'REPORT_CALCULATION_FAILED', durationMs: Math.round(performance.now() - began) }; }
}

export async function verifyReleaseAccounting({ dataDir, oldModule, newModule, from = '2025-11-26', to = '2026-11-26', basis = 'both' } = {}) {
  const began = performance.now();
  if (!isAbsolute(dataDir || '') || !existsSync(dataDir) || !statSync(dataDir).isDirectory()) throw fail('EXPECTED_EXISTING_ABSOLUTE_DATA_DIRECTORY');
  if (!day(from) || !day(to) || from > to) throw fail('INVALID_DATE_RANGE');
  if (!['both', 'order', 'accrual'].includes(basis)) throw fail('INVALID_DATE_BASIS');
  const root = realpathSync(dataDir);
  const oldVersion = await import(pathToFileURL(existingFile(oldModule)).href);
  const newVersion = await import(pathToFileURL(existingFile(newModule)).href);
  if (typeof oldVersion.buildReport !== 'function' || typeof newVersion.buildReport !== 'function') throw fail('MISSING_BUILD_REPORT_EXPORT');
  const registry = openReadOnly(join(root, 'shops.sqlite'));
  let shops;
  try { shops = registry.prepare('SELECT id,platform FROM shops ORDER BY id').all(); }
  finally { closeReadOnly(registry); }
  if (!shops.length) throw fail('EMPTY_SHOP_REGISTRY');
  const output = { audit: 'release-accounting-readonly-v1', generatedAt: new Date().toISOString(), readOnly: true, externalRequests: 0, mode: 'live', from, to, inclusiveDays: Math.round((Date.parse(to) - Date.parse(from)) / 86400000) + 1, basis, status: 'pass', shops: [] };
  for (const shop of shops) {
    if (!(shop.id === 'default' || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(shop.id)) || !['ozon', 'wb', 'yandex'].includes(shop.platform)) throw fail('INVALID_SHOP_REGISTRY');
    const result = { id: shop.id, platform: shop.platform, status: 'pass', counts: null, periods: [] };
    const shopBegan = performance.now();
    try {
      const { data, counts } = readShop(root, shop); result.counts = counts;
      for (const dateBasis of basis === 'both' ? ['order', 'accrual'] : [basis]) {
        const range = { from, to, dateBasis };
        const oldRun = await calculation(oldVersion.buildReport, data, range);
        const newRun = await calculation(newVersion.buildReport, data, range);
        const differences = oldRun.error || newRun.error ? [{ field: 'calculation', before: oldRun.error || 'ok', after: newRun.error || 'ok' }] : compare(oldRun.value, newRun.value);
        const period = { dateBasis, status: differences.length ? 'fail' : 'pass', oldDurationMs: oldRun.durationMs, newDurationMs: newRun.durationMs, actual: oldRun.value?.summary ?? null, counts: oldRun.value?.counts ?? null, differences };
        result.periods.push(period);
        if (differences.length) result.status = 'fail';
      }
    } catch (error) { result.status = 'fail'; result.error = error.auditCode || 'SNAPSHOT_READ_FAILED'; }
    result.durationMs = Math.round(performance.now() - shopBegan);
    if (result.status === 'fail') output.status = 'fail';
    output.shops.push(result);
  }
  output.shopCount = shops.length;
  output.durationMs = Math.round(performance.now() - began);
  output.rssMb = Math.round(process.memoryUsage().rss / 1048576);
  return output;
}

export function parseReleaseAuditArgs(args) {
  const names = { '--data': 'dataDir', '--old': 'oldModule', '--new': 'newModule', '--from': 'from', '--to': 'to', '--basis': 'basis' }, result = {};
  for (let i = 0; i < args.length; i++) {
    const name = names[args[i]];
    if (!name || own(result, name) || !args[i + 1] || args[i + 1].startsWith('--')) throw fail('INVALID_CLI_ARGUMENTS');
    result[name] = args[++i];
  }
  return result;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = await verifyReleaseAccounting(parseReleaseAuditArgs(process.argv.slice(2)));
    console.log(JSON.stringify(result, null, 2));
    if (result.status !== 'pass') process.exitCode = 1;
  } catch (error) {
    // Intentionally exclude exception messages/stacks that may contain raw input.
    console.error(JSON.stringify({ audit: 'release-accounting-readonly-v1', status: 'fail', error: error.auditCode || 'AUDIT_FAILED' }));
    process.exitCode = 1;
  }
}
