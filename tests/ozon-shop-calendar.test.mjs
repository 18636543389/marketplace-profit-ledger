import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { createApp } from '../src/server.mjs';
import { parseCSV } from '../src/csv.mjs';
import { xlsxRecords, zipFiles } from '../src/cost-import.mjs';

const previous = '2026-11-26', day = '2026-11-27', next = '2026-11-28';
const shanghai = 'Asia/Shanghai', moscow = 'Europe/Moscow';
const query = `from=${day}&to=${day}&dateBasis=order`;

async function fixture(t, platform = 'ozon') {
  const directory = await mkdtemp(join(tmpdir(), 'ledger-calendar-'));
  const app = await createApp({ dataDir: directory, platform, unprotect: async () => '' });
  t.after(async () => {
    await app.close();
    assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep + 'ledger-calendar-'));
    await rm(directory, { recursive: true, force: true });
  });
  app.store.set('mode', 'live');
  app.store.set('settings', { shopName: 'calendar fixture', rubPerCny: 17 });
  await new Promise(done => app.server.listen(0, '127.0.0.1', done));
  const origin = 'http://127.0.0.1:' + app.server.address().port;
  const get = path => fetch(origin + path);
  const getJson = async path => {
    const response = await get(path);
    assert.equal(response.status, 200);
    return response.json();
  };
  const settings = async (patch, expected = 200) => {
    const response = await fetch(origin + '/api/settings', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Ozon-Local': '1' },
      body: JSON.stringify(patch),
    });
    assert.equal(response.status, expected, await response.text());
  };
  return { store: app.store, get, getJson, settings };
}

function order(postingNumber, orderAt, orderDate) {
  return { postingNumber, orderAt, orderDate, orderDateSource: 'in_process_at', deliverySchema: 'FBS',
    status: 'awaiting_deliver', products: [{ sku: 'fixture-sku', quantity: 1 }] };
}

test('Ozon contract market requires explicit per-shop selection, allows clearing and isolates demo changes', async t => {
  const ozon=await fixture(t),wb=await fixture(t,'wb');
  const read=async()=>(await ozon.getJson('/api/state')).settings;
  assert.equal((await read()).ozonSellerMarket,'');
  await ozon.settings({ozonSellerMarket:'ru'});
  assert.equal((await read()).ozonSellerMarket,'ru');
  await ozon.settings({ozonSellerMarket:'CN',rubPerCny:3},400);
  await ozon.settings({ozonSellerMarket:null},400);
  assert.equal((await read()).rubPerCny,17);
  assert.equal((await read()).ozonSellerMarket,'ru');
  ozon.store.set('mode','demo');
  assert.equal((await read()).ozonSellerMarket,'');
  await ozon.settings({ozonSellerMarket:'cn'});
  assert.equal((await read()).ozonSellerMarket,'cn');
  ozon.store.set('mode','live');
  assert.equal((await read()).ozonSellerMarket,'ru');
  await ozon.settings({ozonSellerMarket:'cn'});
  assert.equal(ozon.store.get('settings').ozonSellerMarket,'cn');
  await ozon.settings({ozonSellerMarket:''});
  assert.equal((await read()).ozonSellerMarket,'');
  await wb.settings({ozonSellerMarket:'ru'},400);
  assert.equal((await wb.getJson('/api/state')).settings.ozonSellerMarket,undefined);
});

test('calendar settings update independently of currency and reject an invalid zone atomically', async t => {
  const ozon = await fixture(t);
  const wb = await fixture(t, 'wb');
  const read = async fixture => (await fixture.getJson('/api/state')).settings;
  assert.equal((await read(ozon)).orderTimeZone, moscow);
  await ozon.settings({ orderTimeZone: shanghai });
  assert.equal((await read(ozon)).rubPerCny, 17);
  await ozon.settings({ rubPerCny: 12 });
  await ozon.settings({ orderTimeZone: 'UTC', rubPerCny: 1 }, 400);
  const saved = await read(ozon);
  assert.equal(saved.orderTimeZone, shanghai);
  assert.equal(saved.rubPerCny, 12);
  await wb.settings({ orderTimeZone: shanghai, rubPerCny: 1 }, 400);
  assert.equal((await read(wb)).rubPerCny, 17);
  assert.equal(Object.hasOwn(wb.store.get('settings'), 'orderTimeZone'), false);
});

test('single-shop report and lookup project both midnights while preserving raw order timestamps and accrual dates', async t => {
  const { store, getJson, settings } = await fixture(t);
  const orders = [
    order('before', previous + 'T15:59:59Z', previous),
    order('first', previous + 'T16:00:00Z', previous),
    order('last', day + 'T15:59:59Z', day),
    order('after', day + 'T16:00:00Z', day),
  ];
  store.saveOrders('live', orders);
  store.replaceRange('live', next, next, [{ id: 'sale', postingNumber: 'first', date: next,
    sku: 'fixture-sku', amount: 75, category: 'sale', currency: 'RUB', quantity: 1, quantitySource: 'finance' }]);
  const report = () => getJson('/api/report?' + query);
  const ids = report => report.orders.map(o => o.postingNumber).sort();
  assert.deepEqual(ids(await report()), ['after', 'last']);
  await settings({ orderTimeZone: shanghai });
  const beijing = await report();
  assert.deepEqual(ids(beijing), ['first', 'last']);
  assert.ok(beijing.orders.every(o => o.orderDate === day));
  assert.equal(beijing.summary.sales, 75);
  const lookup = await getJson('/api/posting-lookup?postingNumber=first');
  assert.equal(lookup.orderDate, day);
  assert.equal(lookup.orderAt, orders[1].orderAt);
  assert.equal(lookup.accrualFrom, next);
  const accrued = await getJson(`/api/report?from=${next}&to=${next}&dateBasis=accrual`);
  assert.equal(accrued.summary.sales, 75);
  assert.equal(store.orders('live').find(o => o.postingNumber === 'first').orderDate, previous);
  await settings({ orderTimeZone: moscow });
  assert.deepEqual(ids(await report()), ['after', 'last']);
  assert.equal((await getJson('/api/posting-lookup?postingNumber=first')).orderDate, previous);
});

test('Beijing coverage requires both Moscow dates for each schema, combining archived and automatic coverage', async t => {
  const { store, getJson, settings } = await fixture(t);
  const coverage = async () => (await getJson('/api/report?' + query)).orderCoverage;
  const segment = (deliverySchema, date) => ({ deliverySchema, from: date, to: date, complete: true });
  const archive = store.db.prepare('INSERT INTO order_sync(created_at,date_from,date_to,complete,coverage,value) VALUES (?,?,?,?,?,?)');
  const current = ['FBS', 'FBO'].map(schema => segment(schema, day));
  store.set('automaticOrderCoverage', current);
  assert.equal((await coverage()).complete, true);
  await settings({ orderTimeZone: shanghai });
  const missing = { complete: false, missingDays: 1, firstMissing: day };
  assert.deepEqual(await coverage(), missing);
  for (const schema of ['FBS', 'FBO']) {
    archive.run(previous + 'T12:00:00Z', previous, previous, 1, JSON.stringify({ segments: [segment(schema, previous)] }), '[]');
    if (schema === 'FBS') assert.deepEqual(await coverage(), missing);
  }
  assert.equal((await coverage()).complete, true);
  store.set('automaticOrderCoverage', [segment('FBO', day)]);
  assert.deepEqual(await coverage(), missing);
});

test('CSV and reconciliation XLSX export the same Beijing midnight order with its displayed date', async t => {
  const { store, get, settings } = await fixture(t);
  store.saveOrders('live', [order('boundary-export', previous + 'T16:10:32Z', previous)]);
  await settings({ orderTimeZone: shanghai });
  const csv = await get('/api/export.csv?' + query);
  assert.equal(csv.status, 200);
  const [headers, row] = parseCSV(await csv.text());
  assert.equal(row[headers.indexOf('发货单号')], 'boundary-export');
  assert.equal(row[headers.findIndex(h => h.includes('下单时间') && h.includes('北京'))], day + ' 00:10:32');
  const xlsx = await get('/api/reconciliation/orders?format=xlsx&' + query);
  assert.equal(xlsx.status, 200);
  const { records } = xlsxRecords(Buffer.from(await xlsx.arrayBuffer()));
  const [columns, data] = records.map(record => record.cells.map(cell => cell?.value));
  const excelDay = Date.parse(day + 'T00:00:00Z') / 86400000 + 25569;
  assert.equal(data[columns.indexOf('订单或货件编号')], 'boundary-export');
  assert.equal(Number(data[columns.findIndex(h => h?.startsWith('下单日期'))]), excelDay);
});

test('backup XLSX keeps the original timestamp and date alongside the Beijing order date and time', async t => {
  const { store, get, settings } = await fixture(t);
  const instant = previous + 'T16:10:32Z';
  store.saveOrders('live', [order('backup-boundary', instant, previous)]);
  await settings({ orderTimeZone: shanghai });
  const response = await get('/api/backup?format=xlsx');
  assert.equal(response.status, 200);
  const { files } = zipFiles(Buffer.from(await response.arrayBuffer()));
  const sheets = [...files].filter(([path]) => path.startsWith('xl/worksheets/')).map(([, xml]) => xml.toString('utf8'));
  const sheet = sheets.find(xml => xml.includes('原始下单时刻（平台记录）'));
  assert.ok(sheet);
  const [header, row] = [...sheet.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)].map(match => match[1]);
  const headers = new Map([...header.matchAll(/<c r="([A-Z]+)1"[^>]*><is><t[^>]*>([^<]*)<\/t>/g)].map(m => [m[2], m[1]]));
  const values = new Map([...row.matchAll(/<c r="([A-Z]+)2"[^>]*>(?:<v>([^<]+)<\/v>|<is><t[^>]*>([^<]*)<\/t>)/g)].map(m => [m[1], m[2] ?? m[3]]));
  const getCell = title => values.get(headers.get(title));
  const excelDay = Date.parse(day + 'T00:00:00Z') / 86400000 + 25569;
  assert.equal(getCell('订单或货件编号'), 'backup-boundary');
  assert.equal(Number(getCell('下单日期（北京时间）')), excelDay);
  assert.ok(Math.abs(Number(getCell('下单时间（北京时间）')) - (excelDay + 632 / 86400)) < 1e-8);
  assert.equal(Number(getCell('原始订单日期')), excelDay - 1);
  assert.equal(getCell('原始下单时刻（平台记录）'), instant);
});
