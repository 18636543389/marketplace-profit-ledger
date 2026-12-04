import test from 'node:test';
import assert from 'node:assert/strict';
import { crc32, deflateRawSync } from 'node:zlib';
import { YandexClient, normalizeYandexOperatingReports, readYandexReportSheets, validateYandexFinanceRange, YANDEX_OPERATING_SCOPE } from '../src/yandex.mjs';
import { validateOrderFinanceSnapshots, mergeOrderFinanceSnapshots } from '../src/order-finance-snapshots.mjs';
import {yuanReportInput} from '../src/report-currency.mjs';
import {normalizePaymentRegister,paymentRegisterView,validatePaymentRegister} from '../src/yandex-payment-register.mjs';

const credentials = { apiKey: 'fake-yandex-secret', businessId: '10', campaignId: '20' };
const from = '2026-10-01', to = '2026-10-31';
const link = 'https://storage.yandexcloud.net/test/payments.zip?signature=do-not-store';
const json = data => new Response(JSON.stringify(data));
const row = overrides => ({
  businessId: 10, partnerId: 20, transactionId: 'T1', orderId: 50,
  transactionDate: '03.10.2026', transactionSum: 100.05, transactionType: 'Начисление',
  transactionSource: 'Платеж покупателя', offerOrServiceName: 'Item', shopSku: 'S1', count: 2, bankSum: 1373.29,
  ...overrides,
});
const order = overrides => ({
  orderId: 50, campaignId: 20, status: 'DELIVERED', creationDate: '2026-09-30T22:05:15Z', fake: false,
  items: [{ shopSku: 'S1', offerName: 'Item', count: 2 }], delivery: { address: 'omit-buyer-address' },
  ...overrides,
});

function zipJSON(payload, name = 'transaction_date.json') {
  const filename = Buffer.from(name), plain = Buffer.from(JSON.stringify(payload)), packed = deflateRawSync(plain);
  const local = Buffer.alloc(30), central = Buffer.alloc(46), end = Buffer.alloc(22);
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
  local.writeUInt32LE(crc32(plain), 14); local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(plain.length, 22);
  local.writeUInt16LE(filename.length, 26);
  central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(8, 10);
  central.writeUInt32LE(crc32(plain), 16); central.writeUInt32LE(packed.length, 20); central.writeUInt32LE(plain.length, 24);
  central.writeUInt16LE(filename.length, 28);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + filename.length, 12); end.writeUInt32LE(local.length + filename.length + packed.length, 16);
  return Buffer.concat([local, filename, packed, central, filename, end]);
}

function client({ financeRows = [row()], zip, orders, shop, campaigns, currency = 'RUR', poll, generate, maxPolls = 5 } = {}) {
  const calls = [];
  const subject = new YandexClient({ ...credentials, maxPolls, sleepImpl: async () => {}, fetchImpl: async (request, init) => {
    const url = new URL(request), body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ url, body, ...init });
    if (url.origin === new URL(link).origin) {
      assert.equal(init.headers, undefined);
      assert.equal(init.redirect, 'error');
      return new Response(zip || zipJSON(financeRows));
    }
    assert.equal(url.origin, 'https://api.partner.market.yandex.ru');
    assert.equal(init.headers['Api-Key'], credentials.apiKey);
    switch (url.pathname) {
      case '/v2/campaigns/20':
        assert.equal(init.method, 'GET');
        return json({ campaign: shop || { id: 20, business: { id: 10 } } });
      case '/v2/campaigns':
        assert.equal(init.method, 'GET'); assert.equal(url.searchParams.get('limit'), '100');
        assert.equal(url.searchParams.has('page'), false); assert.equal(url.searchParams.has('pageSize'), false);
        return json(campaigns ? campaigns({ url }) : { campaigns: [shop || { id: 20, business: { id: 10 } }], paging: {} });
      case '/v2/businesses/10/settings':
        assert.equal(init.method, 'POST');
        return json({ status: 'OK', result: { settings: { currency } } });
      case '/v2/reports/united-netting/generate':
        if (generate) return generate();
        assert.deepEqual(body, { businessId: 10, campaignIds: [20], dateFrom: from, dateTo: to });
        assert.equal(url.searchParams.get('format'), 'JSON');
        return json({ status: 'OK', result: { reportId: 'report-1' } });
      case '/v2/reports/info/report-1':
        assert.equal(init.method, 'GET');
        return json({ status: 'OK', result: poll ? poll(calls) : { status: 'DONE', file: link } });
      case '/v1/businesses/10/orders':
        assert.equal(init.method, 'POST');
        assert.deepEqual(body.campaignIds, [20]);
        assert.equal(body.fake, false);
        return json(orders ? orders({ body, url }) : { orders: [order()], paging: {} });
      default:
        assert.fail('Unplanned fixture request: ' + url.pathname);
    }
  } });
  return { subject, calls };
}

test('connection validates selected shop and Russian ruble currency', async () => {
  const { subject, calls } = client();
  assert.equal((await subject.testConnection()).ok, true);
  assert.deepEqual(calls.map(c => c.url.pathname), ['/v2/campaigns/20', '/v2/businesses/10/settings', '/v2/campaigns']);
  await assert.rejects(client({ shop: { id: 20, business: { id: 19 } } }).subject.testConnection(), { code: 'SHOP_MISMATCH' });
  await assert.rejects(client({ currency: 'UZS' }).subject.syncPaymentsRange({ from, to }), { code: 'CURRENCY_ERROR' });
  assert.throws(() => new YandexClient({ ...credentials, campaignId: '1e3' }), { code: 'CREDENTIALS_REQUIRED' });
});

test('Yandex 420 and 429 preserve numeric and HTTP-date Retry-After without retrying report generation',async()=>{
  const now=Date.parse('2026-11-25T01:00:00Z');
  for(const [status,retry,expectedSeconds] of [[429,'3600',3600],[420,new Date(now+7200000).toUTCString(),7200],[429,'bad-header',60]]){
    let calls=0;
    const subject=new YandexClient({...credentials,now:()=>now,fetchImpl:async()=>{calls++;return new Response('sensitive-response-'+credentials.apiKey,{status,headers:{'Retry-After':retry}});}});
    await assert.rejects(subject.request('/v2/reports/united-netting/generate','POST',{}),error=>error.code==='RATE_LIMIT'&&error.status===429&&error.retryAfterSeconds===expectedSeconds&&error.retryAt===new Date(now+expectedSeconds*1000).toISOString()&&!error.message.includes(credentials.apiKey));
    assert.equal(calls,1);
  }
});

test('transient Yandex reads retry the same order cursor or report ID, but never replay report creation',async()=>{
  const paths=[['GET','/v2/reports/info/existing'],['POST','/v1/businesses/10/orders?pageToken=cursor'],['POST','/v2/businesses/10/settings']];
  for(const [method,path] of paths){
    const requests=[],waits=[];
    const subject=new YandexClient({...credentials,sleepImpl:async ms=>waits.push(ms),fetchImpl:async (url,options)=>{
      requests.push([url,options.method,options.body]);
      if(requests.length===1)throw Object.assign(new Error('private'),{code:'ECONNRESET'});
      if(requests.length===2)return new Response(null,{status:503});
      return json({result:{ok:true}});
    }});
    assert.deepEqual(await subject.request(path,method,method==='POST'?{example:true}:undefined),{result:{ok:true}});
    assert.deepEqual(requests,[requests[0],requests[0],requests[0]]);assert.deepEqual(waits,[1000,2000]);
  }
  let calls=0;
  const subject=new YandexClient({...credentials,sleepImpl:async()=>assert.fail('creation cannot be replayed'),fetchImpl:async()=>{
    calls++;throw Object.assign(new Error('private'),{code:'ECONNRESET'});
  }});
  await assert.rejects(subject.request('/v2/reports/united-orders/generate','POST',{}),e=>e.code==='NETWORK_ERROR'&&!e.message.includes('private'));
  assert.equal(calls,1);
});

test('read retries honor expiry, explicit quota and authentication failures immediately',async()=>{
  for(const [status,code] of [[429,'RATE_LIMIT'],[403,'AUTH_ERROR'],[502,'HTTP_ERROR']]){
    let calls=0;
    const subject=new YandexClient({...credentials,now:()=>1000,sleepImpl:async()=>assert.fail('deadline or platform forbids retry'),fetchImpl:async()=>{
      calls++;return new Response(null,{status});
    }});
    await assert.rejects(subject.request('/v2/reports/info/existing','GET',undefined,{deadline:1500}),{code});
    assert.equal(calls,1);
  }
});

test('campaign discovery paginates only safe identities in the configured business and preserves the selected shop', async () => {
  const selected = { id: 20, domain: 'Selected FBS', business: { id: 10, name: 'My business', secret: 'never-business-secret' }, placementType: 'FBS', apiAvailability: 'AVAILABLE', apiKey: 'never-campaign-secret', clientId: 9090 };
  const other = { id: 21, domain: 'Same business FBY', business: { id: 10, name: 'My business' }, placementType: 'FBY', apiAvailability: 'AVAILABLE' };
  const unrelated = { id: 77, domain: 'never-other-business-name', business: { id: 99, name: 'never-other-business' }, placementType: 'DBS' };
  const { subject, calls } = client({ shop: selected, campaigns: ({ url }) => url.searchParams.has('pageToken')
    ? { campaigns: [other], paging: {} }
    : { campaigns: [selected, unrelated], paging: { nextPageToken: 'next-campaign-page' } } });
  const result = await subject.testConnection();
  assert.deepEqual(result.selectedCampaign, { id: '20', domain: 'Selected FBS', business: { id: '10', name: 'My business' }, placementType: 'FBS', apiAvailability: 'AVAILABLE' });
  assert.deepEqual(result.availableCampaigns.map(shop => [shop.id, shop.placementType]), [['20', 'FBS'], ['21', 'FBY']]);
  assert.equal(calls.filter(call => call.url.pathname === '/v2/campaigns').length, 2);
  assert.equal(subject.campaignId, '20'); assert.equal(subject.businessId, '10');
  assert.doesNotMatch(JSON.stringify(result), /never-|fake-yandex-secret|clientId|apiKey/);
  await subject.fetchOrderDates({ from, to: from });
});

test('campaign discovery rejects malformed and looping pages without returning partial identities', async () => {
  await assert.rejects(client({ campaigns: () => ({ campaigns: [{ id: 20 }] }) }).subject.listCampaigns(), { code: 'SCHEMA_ERROR' });
  await assert.rejects(client({ campaigns: () => ({ campaigns: [{ id: 20, business: { id: 10 } }], paging: { nextPageToken: 'same' } }) }).subject.listCampaigns(), { code: 'PAGINATION_ERROR' });
  await assert.rejects(client({ campaigns: () => ({ campaigns: [], paging: { nextPageToken: 'next' } }) }).subject.listCampaigns(), { code: 'PAGINATION_ERROR' });
  const empty = await client({ campaigns: () => ({ campaigns: [{ id: 88, business: { id: 99 }, domain: 'other business' }] }) }).subject.listCampaigns();
  assert.deepEqual(empty, []);
});

test('Yandex order rate limit keeps retrieved data and skips all later date windows',async()=>{
  const now=Date.parse('2026-11-25T01:00:00Z');let orderCalls=0;
  const subject=new YandexClient({...credentials,now:()=>now,fetchImpl:async request=>{
    const url=new URL(request);if(url.pathname==='/v2/campaigns/20')return json({campaign:{id:20,business:{id:10}}});
    orderCalls++;if(orderCalls===1)return json({orders:[order()],paging:{nextPageToken:'page-two'}});
    return new Response(null,{status:429,headers:{'Retry-After':'1800'}});
  }});
  const result=await subject.fetchOrderDates({from:'2026-10-01',to:'2026-11-25'});
  assert.equal(orderCalls,2);assert.equal(result.orders.length,1);assert.equal(result.complete,false);assert.equal(result.retryAt,new Date(now+1800000).toISOString());assert.equal(result.retryAfterSeconds,1800);
  assert.equal(result.coverage.segments.length,2);assert.equal(result.coverage.segments[0].errorCode,'RATE_LIMIT');assert.equal(result.coverage.segments[1].skipped,true);assert.equal(result.coverage.segments[1].retryAt,result.retryAt);
});

test('finance imports signed transactions, safely excluding payout totals and cross-period or shared rows', async () => {
  const payment = row();
  const fee = row({ transactionId: 'T2', transactionType: 'Удержание', transactionSource: 'Услуги', transactionSum: 20.01 });
  const refund = row({ transactionId: 'T3', transactionType: 'Удержание', transactionSource: 'Возврат платежа покупателя', transactionSum: -5.03 });
  const discount = row({ transactionId: 'T4', transactionSource: 'Компенсация за скидку', transactionSum: 7.25 });
  const shipping = row({ transactionId: 'T5', transactionType: 'Удержание', transactionSource: 'Компенсация расходов покупателя при возврате брака', transactionSum: 4.5 });
  const outside = row({ transactionId: 'T6', transactionDate: '30.09.2026' });
  const shared = row({ transactionId: 'T7', partnerId: null });
  const { subject, calls } = client({ financeRows: [payment, fee, payment, refund, discount, shipping, outside, shared],
    poll: list => list.filter(c => c.url.pathname.includes('/info/')).length === 1 ? { status: 'PROCESSING' } : { status: 'DONE', file: link } });
  const progress = [];
  const report = await subject.syncPaymentsRange({ from, to, onProgress: p => progress.push(p) });
  assert.equal(calls.filter(c => c.url.pathname.includes('/info/')).length, 2);
  assert.equal(progress.at(-1).current, 1);
  assert.equal(report.financeComplete, false);
  assert.equal(report.financeScope, 'payment_transactions');
  assert.equal(report.requiresReview, true);
  assert.deepEqual(report.entries.map(e => [e.category, e.amount, e.postingNumber, e.quantity, e.quantitySource]), [
    ['sale', '100.05', '50', 2, 'finance'], ['other', '-20.01', '', null, null],
    ['refund', '-5.03', '50', null, null], ['other', '7.25', '50', null, null], ['logistics', '-4.50', '50', null, null],
  ]);
  assert.equal(report.entries[0].currency, 'RUB');
  assert.equal(report.entries[0].date, '2026-10-03');
  assert.match(report.warnings.join(' '), /未标记店铺/);
  assert.match(report.warnings.join(' '), /未结算服务费/);
  assert.doesNotMatch(JSON.stringify(report), /fake-yandex-secret|do-not-store/);
  assert.equal(report.rawResponses.at(-1).response.rows[0].transactionSum, 100.05);
  assert.ok(report.rawResponses.at(-1).response.rows.every(row => row.partnerId === 20 && !Object.hasOwn(row, 'bankSum')));
  assert.deepEqual((await subject.syncPaymentsRange({ from, to })).entries, report.entries);
});

test('multiple buyer payments for a single SKU cannot multiply the platform count', async () => {
  const report = await client({ financeRows: [row(), row({ transactionId: 'T2' })] }).subject.syncPaymentsRange({ from, to });
  assert.deepEqual(report.entries.map(e => e.quantity), [null, null]);
  assert.match(report.warnings.join(' '), /重复数量/);
});

test('mixed payments record only the exact selected shop and never retain other shops as evidence', async () => {
  const other = row({ partnerId: 21, transactionId: 'other-shop-transaction', transactionSum: 777777.77, offerOrServiceName: 'other-shop-item', bankSum: 999999.99 });
  const result = await client({ financeRows: [other, row({ partnerId: '20', bankSum: 999999.99 })] }).subject.syncPaymentsRange({ from, to });
  assert.deepEqual(result.entries.map(entry => entry.amount), ['100.05']);
  assert.deepEqual(result.rawResponses.at(-1).response.rows.map(row => row.partnerId), ['20']);
  assert.doesNotMatch(JSON.stringify(result), /other-shop-|777777\.77|999999\.99/);
  assert.match(result.warnings.join(' '), /其他店铺/);
  await assert.rejects(client({ financeRows: [other, row({ partnerId: null })] }).subject.syncPaymentsRange({ from, to }), { code: 'SHOP_MISMATCH', message: /未找到与所选店铺匹配/ });
});

test('invalid data and failed reports cannot masquerade as empty data', async () => {
  const variants = [
    [{ financeRows: [row(), row({ businessId: 11, partnerId: 21 })] }, 'SHOP_MISMATCH'],
    [{ financeRows: [row(), row({ partnerId: 'invalid' })] }, 'SHOP_MISMATCH'],
    [{ financeRows: [row({ transactionSum: null })] }, 'MONEY_ERROR'],
    [{ financeRows: [row({ transactionType: 'unknown' })] }, 'SCHEMA_ERROR'],
    [{ financeRows: [row(), row({ transactionSum: 1 })] }, 'INCONSISTENT_DATA'],
    [{ zip: zipJSON([row()], 'other.json') }, 'REPORT_FORMAT_ERROR'],
    [{ zip: zipJSON({ unknown: [] }) }, 'REPORT_FORMAT_ERROR'],
    [{ poll: () => ({ status: 'DONE', file: 'http://127.0.0.1/file' }) }, 'REPORT_DOWNLOAD_ERROR'],
    [{ poll: () => ({ status: 'FAILED', subStatus: 'TOO_LARGE' }) }, 'REPORT_GENERATION_ERROR'],
    [{ poll: () => ({ status: 'PENDING' }), maxPolls: 2 }, 'REPORT_TIMEOUT'],
  ];
  for (const [options, code] of variants) await assert.rejects(client(options).subject.syncPaymentsRange({ from, to }), { code });
  const noData = await client({ poll: () => ({ status: 'FAILED', subStatus: 'NO_DATA' }) }).subject.syncPaymentsRange({ from, to });
  assert.deepEqual(noData.entries, []);
  assert.equal(noData.financeComplete, false);
  const auth = await client({ generate: () => new Response(credentials.apiKey, { status: 403 }) }).subject.syncPaymentsRange({ from, to }).catch(e => e);
  assert.equal(auth.code, 'AUTH_ERROR');
  assert.doesNotMatch(auth.message, /fake-yandex-secret/);
});

test('single-campaign report maps cabinet partner ID only with verified business and fulfillment',async()=>{
  const shop={id:20,business:{id:10},placementType:'FBS'};
  const result=await client({shop,financeRows:[row({partnerId:99,model:'FBS'})]}).subject.syncPaymentsRange({from,to});
  assert.equal(result.entries.length,1);
  assert.deepEqual(result.rawResponses.at(-1).response.identity,{businessId:'10',campaignId:'20',reportPartnerId:'99',mappingMethod:'scoped-single-campaign-report'});
  assert.match(result.warnings.join(' '),/两种编号不同/);
  for(const financeRows of [
    [row({partnerId:99,model:'FBS'}),row({partnerId:98,model:'FBS',transactionId:'other'})],
    [row({partnerId:99,model:'FBY'})],
    [row({partnerId:99,model:'FBS',businessId:11})],
    [row({partnerId:99})],
    [row({partnerId:'bad',model:'FBS'})],
  ])await assert.rejects(client({shop,financeRows}).subject.syncPaymentsRange({from,to}),{code:'SHOP_MISMATCH'});
  await assert.rejects(client({financeRows:[row({partnerId:99,model:'FBS'})]}).subject.syncPaymentsRange({from,to}),{code:'SHOP_MISMATCH'});
});

test('report transaction identifiers accept safe numeric JSON values without losing precision',async()=>{
  const numeric=await client({financeRows:[row({transactionId:1234567890123})]}).subject.syncPaymentsRange({from,to});
  const text=await client({financeRows:[row({transactionId:'1234567890123'})]}).subject.syncPaymentsRange({from,to});
  assert.deepEqual(numeric.entries,text.entries);
  assert.equal(numeric.entries[0].parentId,'1234567890123');
  for(const transactionId of [1.25,Number.MAX_SAFE_INTEGER+1])await assert.rejects(client({financeRows:[row({transactionId})]}).subject.syncPaymentsRange({from,to}),{code:'SCHEMA_ERROR'});
});

test('null transaction IDs preserve duplicate source rows with stable internal identifiers',async()=>{
  const first=row({transactionId:null}),second=row({transactionId:null,orderId:51,transactionSum:20});
  const a=await client({financeRows:[first,first,second]}).subject.syncPaymentsRange({from,to});
  const b=await client({financeRows:[second,first,first]}).subject.syncPaymentsRange({from,to});
  assert.equal(a.entries.length,3);assert.equal(new Set(a.entries.map(e=>e.id)).size,3);
  assert.deepEqual(a.entries.map(e=>e.id).sort(),b.entries.map(e=>e.id).sort());
  assert.equal(a.entries.reduce((total,e)=>total+Math.round(Number(e.amount)*100),0),22010);
  assert.ok(a.entries.every(e=>e.sourceIdMissing&&e.parentId===''));
  assert.match(a.warnings.join(' '),/内部行键/);
});

test('signed return and write-off rows reconcile with service credits without guessing positive debits',async()=>{
  const rows=[row({transactionId:null,transactionType:'Возврат',transactionSource:'Возврат платежа покупателя',transactionSum:-10}),row({transactionId:null,transactionType:'Списание',transactionSource:'Скидка за участие в совместных акциях',transactionSum:-3}),row({transactionId:null,transactionSource:'Оплата услуг Маркета',transactionSum:2})];
  const result=await client({financeRows:rows}).subject.syncPaymentsRange({from,to});
  assert.deepEqual(result.entries.map(e=>[e.category,e.amount]),[['refund','-10.00'],['other','-3.00'],['other','2.00']]);
  await assert.rejects(client({financeRows:[row({transactionType:'Возврат',transactionSum:10})]}).subject.syncPaymentsRange({from,to}),{code:'MONEY_ERROR'});
});

test('orders paginate in exclusive-end windows and keep platform date and count without buyer information', async () => {
  const result = await client({ orders: ({ body, url }) => {
    if (body.dates.creationDateFrom === '2026-10-31') {
      assert.equal(body.dates.creationDateTo, '2026-11-01');
      return { orders: [], paging: {} };
    }
    assert.equal(body.dates.creationDateTo, '2026-10-31');
    return url.searchParams.get('pageToken') === 'second'
      ? { orders: [order({ orderId: 51, creationDate: '2026-10-15T15:00:00+03:00' })] }
      : { orders: [order()], paging: { nextPageToken: 'second' } };
  } }).subject.fetchOrderDates({ from, to });
  assert.equal(result.complete, true);
  assert.deepEqual(result.coverage.segments.map(s => [s.deliverySchema, s.from, s.to, s.count, s.pages]), [
    ['YANDEX', '2026-10-01', '2026-10-30', 2, 2], ['YANDEX', '2026-10-31', '2026-10-31', 0, 1],
  ]);
  assert.deepEqual(result.orders[0], {
    postingNumber: '50', orderAt: '2026-09-30T22:05:15Z', orderDate: '2026-10-01', orderDateSource: 'yandex.creationDate',
    deliverySchema: 'YANDEX', status: 'DELIVERED', yandexItemPricesChecked:true,yandexCurrencyPricesChecked:true, products: [{ sku: 'S1', offerId: 'S1', name: 'Item', quantity: 2 }],
  });
  assert.doesNotMatch(JSON.stringify(result), /omit-buyer-address|fake-yandex-secret/);
});

test('bad dates, looping cursors or another store cannot count as complete order coverage', async () => {
  const bad = await client({ orders: () => ({ orders: [order({ creationDate: null })] }) }).subject.fetchOrderDates({ from, to: from });
  assert.equal(bad.complete, false);
  assert.equal(bad.coverage.segments[0].errorCode, 'ORDER_DATE_MISSING');
  const loop = await client({ orders: () => ({ orders: [order()], paging: { nextPageToken: 'same' } }) }).subject.fetchOrderDates({ from, to: from });
  assert.equal(loop.complete, false);
  assert.equal(loop.coverage.segments[0].errorCode, 'PAGINATION_ERROR');
  assert.equal(loop.orders.length, 1);
  await assert.rejects(client({ orders: () => ({ orders: [order({ campaignId: 21 })] }) }).subject.fetchOrderDates({ from, to: from }), { code: 'SHOP_MISMATCH' });
});

test('official order offerId is preserved as SKU with old shopSku fallback, without changing counts or statuses', async () => {
  const result = await client({ orders: () => ({ orders: [order({ status: 'CANCELLED', items: [
    { offerId: '00001234567890123456789', offerName: 'Official item', count: 3 },
    { offerId: 'CURRENT-SKU', shopSku: 'OLD-SKU', offerName: 'Official takes precedence', count: 2 },
    { shopSku: 'LEGACY-SKU', offerName: 'Legacy item', count: 1 },
    { offerId: 'UNKNOWN-QTY', offerName: 'Quantity is absent', count: null },
  ] })], paging: {} }) }).subject.fetchOrderDates({ from, to: from });
  assert.equal(result.complete, true); assert.equal(result.orders.length, 1); assert.equal(result.orders[0].status, 'CANCELLED');
  assert.deepEqual(result.orders[0].products.map(item => [item.sku, item.offerId, item.quantity]), [
    ['00001234567890123456789', '00001234567890123456789', 3], ['CURRENT-SKU', 'CURRENT-SKU', 2], ['LEGACY-SKU', 'LEGACY-SKU', 1], ['UNKNOWN-QTY', 'UNKNOWN-QTY', null],
  ]);
});

test('business order merchandise price preserves signed currency evidence and uses line totals only once', async () => {
  const rub = value => ({value,currencyId:'RUR'});
  const items = [
    {prices:{payment:rub(80.10),cashback:rub(2.20),subsidy:rub(17.70)}},
    {prices:{payment:rub(0),cashback:null,subsidy:null}},
    {prices:{payment:rub(10),subsidy:{value:1,currencyId:'CNY'}}},
    {prices:{payment:{value:10}}},
    {prices:{payment:rub('0.012')}},
    {prices:{payment:null,subsidy:rub(99)}},
  ].map((item,index)=>({...item,count:2,offerId:String(index)}));
  const r=await client({orders:()=>({orders:[order({items,programType:'EXPRESS',buyerType:'PERSON',sourcePlatform:'MARKET'})]})}).subject.fetchOrderDates({from,to:from});
  assert.equal(r.complete,true);
  assert.deepEqual([r.orders[0].yandexProgramType,r.orders[0].yandexBuyerType,r.orders[0].yandexSourcePlatform],['EXPRESS','PERSON','MARKET']);
  assert.equal(r.orders[0].yandexItemPricesChecked,true);
  assert.deepEqual(r.orders[0].products.map(p=>p.yandexMerchandiseAmount),['100.00','0.00',undefined,undefined,undefined,undefined]);
});

test('cross-border business currency and explicit order item currencies are verified independently',async()=>{
  const price=(value,currencyId)=>({value,currencyId});
  const {subject}=client({currency:'CNY',orders:()=>({orders:[order({items:[
    {offerId:'CN',count:2,prices:{payment:price(3.25,'CNY'),subsidy:price(0.5,'CNY')}},
    {offerId:'RU',count:2,prices:{payment:price(47,'RUR')}},
  ]})]})});
  let currency;subject.onBusinessCurrency=value=>{currency=value};subject.rubPerCny=11.5;
  assert.equal((await subject.testConnection()).businessCurrency,'CNY');assert.equal(currency,'CNY');
  const {orders}=await subject.fetchOrderDates({from,to:from});
  const [cn,ru]=orders[0].products;
  assert.deepEqual([cn.originalAmount,cn.originalCurrency,cn.yandexMerchandiseAmount,cn.rubPerCny],['3.75','CNY','43.13',11.5]);
  assert.deepEqual([ru.originalAmount,ru.originalCurrency,ru.yandexMerchandiseAmount,ru.rubPerCny],['47.00','RUB','47.00',undefined]);
});

test('cross-border payment report uses the explicit buyer column when the seller amount is missing',async()=>{
  const raw=row({transactionSum:undefined,buyerAmount:134.19,buyerCurrency:'₽'});
  const result=await client({currency:'CNY',financeRows:[raw]}).subject.syncPaymentsRange({from,to});
  assert.deepEqual([result.entries[0].amount,result.entries[0].sourceField,result.entries[0].originalCurrency],['134.19','buyerAmount','RUB']);
  const register=normalizePaymentRegister([raw],{businessId:'10',campaignId:'20',from,to,observedAt:'2026-11-01T12:00:00Z',businessCurrency:'CNY',rubPerCny:10});
  assert.deepEqual([register[0].amount,register[0].sourceField],['134.19','buyerAmount']);
});

test('sparse CNY payment register retains rows with absent amounts, and gives precedence to known contract amounts',()=>{
  const options={platform:'yandex',businessId:'10',campaignId:'20',from,to,observedAt:'2026-11-01T12:00:00Z',businessCurrency:'CNY',rubPerCny:10};
  const sparse=row({transactionSum:null,transactionId:'sparse',paymentStatus:'Будет переведен по графику выплат'});
  const rows=normalizePaymentRegister([sparse,row({transactionId:'paid',transactionAmount:7.50,transactionSum:null,buyerAmount:99,buyerCurrency:'₽',paymentStatus:'Переведен по графику выплат',bankOrderDate:'03.10.2026'})],options);
  validatePaymentRegister(rows,options);
  assert.equal(rows[0].amount,null);assert.equal(rows[0].amountMissing,true);
  assert.deepEqual([rows[1].amount,rows[1].originalCurrency,rows[1].originalAmount],['75.00','CNY','7.50']);
  const view=paymentRegisterView({rows,from,to});assert.equal(view.missingAmountRows,1);assert.equal(view.states.find(s=>s.state==='pending').net,null);assert.equal(view.states.find(s=>s.state==='settled').net,75);
});

test('a full 365-day backfill covers every day once with only the selected campaign', async () => {
  const requested = [];
  let nextOrderId = 1000;
  const { subject } = client({ orders: ({ body, url }) => {
    assert.equal(url.searchParams.get('limit'), '50');
    assert.equal(Object.hasOwn(body, 'statuses'), false);
    assert.deepEqual(body.campaignIds, [20]);
    const start = Date.parse(body.dates.creationDateFrom + 'T00:00:00Z');
    const end = Date.parse(body.dates.creationDateTo + 'T00:00:00Z');
    assert.ok(end > start && end - start <= 30 * 86400000);
    requested.push([body.dates.creationDateFrom, body.dates.creationDateTo]);
    const lastDay = new Date(end - 86400000).toISOString().slice(0, 10);
    return { orders: [
      order({ orderId: nextOrderId++, creationDate: body.dates.creationDateFrom + 'T00:00:00+03:00', status: 'CANCELLED' }),
      order({ orderId: nextOrderId++, creationDate: lastDay + 'T23:59:59+03:00', status: 'DELIVERED' }),
    ], paging: {} };
  } });
  const result = await subject.fetchOrderDates({ from: '2025-11-26', to: '2026-11-25' });
  assert.equal(result.complete, true);
  assert.equal(result.coverage.segments.length, 13);
  assert.equal(requested[0][0], '2025-11-26');
  assert.equal(requested.at(-1)[1], '2026-11-26');
  for (let i = 1; i < requested.length; i++) assert.equal(requested[i][0], requested[i - 1][1]);
  const coveredDays = result.coverage.segments.reduce((sum, segment) => sum +
    (Date.parse(segment.to + 'T00:00:00Z') - Date.parse(segment.from + 'T00:00:00Z')) / 86400000 + 1, 0);
  assert.equal(coveredDays, 365);
  assert.equal(result.orders.length, 26);
  assert.equal(result.orders[0].orderDate, '2025-11-26');
  assert.equal(result.orders.at(-1).orderDate, '2026-11-25');
  assert.equal(subject.campaignId, '20');
});

test('order dates retain Moscow accounting days and original timestamps across Beijing midnight', async () => {
  const instant = '2026-10-28T22:43:18.617+03:00';
  const result = await client({ orders: () => ({ orders: [order({ creationDate: instant, status: 'CANCELLED' })] }) })
    .subject.fetchOrderDates({ from: '2026-10-28', to: '2026-10-28' });
  assert.equal(result.complete, true);
  assert.equal(result.orders[0].orderAt, instant);
  assert.equal(result.orders[0].orderDate, '2026-10-28');
  assert.equal(new Date(instant).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' }), '2026-10-29');
});

function zipSheets(sheets) {
  const locals = [], centrals = []; let offset = 0;
  for (const [name, payload] of Object.entries(sheets)) {
    const single = zipJSON(payload, name), end = single.length - 22;
    const centralOffset = single.readUInt32LE(end + 16), central = Buffer.from(single.subarray(centralOffset, end));
    central.writeUInt32LE(offset, 42);
    const local = single.subarray(0, centralOffset); locals.push(local); centrals.push(central); offset += local.length;
  }
  const central = Buffer.concat(centrals), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(centrals.length, 8); end.writeUInt16LE(centrals.length, 10);
  end.writeUInt32LE(central.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, central, end]);
}
const operatingRow = patch => ({ businessId: 10, partnerId: 20, model: 'FBS', orderId: 50, creationDate: '01.09.2026', shopSku: '000-SKU', offerName: 'fixture item', buyerPaymentAmount: 100, buyerPaymentId: 'payment-A', buyerPaymentHandlingTime: '03.10.2026', transferredForDelivery: 2, deliveredOrReturned: 1, offerStatus: 'Доставлен покупателю', nettingAmount: 60, nettingTransactionStatus: 'Пополнен баланс', ...patch });
const marginRow = patch => ({ businessId: 10, partnerId: 20, model: 'FBS', orderId: 50, creationDate: '01.09.2026', orderStatus: 'Доставлен', summaryCommission: 20, saleCommission: 15, boost: 5, ...patch });
const serviceRow = patch => ({ businessId: 10, partnerId: 20, placementModel: 'FBS', orderId: 50, shopSku: '000-SKU', offerName: 'fixture item', serviceName: 'Размещение', serviceDateTime: '2026-10-03 12:34:56', totalAmount: 15, netting: 45, amountWithoutBonuses: 60, ...patch });
function operatingFixture({ transactions = [operatingRow()], margins = [marginRow()], services = { 'placement.json': [serviceRow()] } } = {}) {
  return { orderSheets: { 'orders_and_offers_transactions.json': transactions, 'services_and_orders_margin.json': margins, 'services_with_decoupling.json': [] }, serviceReports: [{ from, to, sheets: services }], from, to, businessId: '10', campaignId: '20', verifiedShop: { id: 20, business: { id: 10 }, placementType: 'FBS' }, observedAt: '2026-11-25T12:00:00Z' };
}

test('cross-border CNY operating rows convert once and preserve original evidence; points have a RUB face value',()=>{
  const options={businessCurrency:'CNY',rubPerCny:9.5,...operatingFixture({
    transactions:[operatingRow({})],margins:[marginRow({sumBillingPriceOfItems:180})],
    services:{'placement.json':[serviceRow({})]},
  })};
  const result=normalizeYandexOperatingReports(options);
  const [sale,fee]=result.entries;
  assert.deepEqual([sale.amount,sale.originalAmount,sale.originalCurrency,fee.amount,fee.pointsOffsetMoney.originalAmount,fee.pointsOffset,fee.serviceGrossAmount],['950.00','100.00','CNY','-142.50','45.00','427.50','570.00']);
  const [snapshot]=validateOrderFinanceSnapshots(result.orderFinanceSnapshots,{platform:'yandex',...options});
  assert.deepEqual([snapshot.orderSales,snapshot.orderSalesMoney.originalAmount,snapshot.netServiceFees,snapshot.netServiceMoney.originalAmount,snapshot.creditedPoints,snapshot.sourcePayments[0].rubPerCny],['1710.00','180.00','190.00','20.00','60.00',9.5]);
});

test('CNY placement deduction reconciles base, discounts and surcharges to the platform fee before restoring gross fees',()=>{
  const placement=serviceRow({totalAmount:4.50,amountWithoutBonuses:40,feeBenefitDiscount:2,qualityIndexAmount:1,
   decouplingPriceChange:3,individualDiscount:1.25,loyaltyDiscount:0.75,netting:35.50});
  const normalize=row=>normalizeYandexOperatingReports({businessCurrency:'CNY',rubPerCny:9.5,...operatingFixture({
   transactions:[],margins:[],services:{'placement.json':[row]}
  })}).entries[0];
  const row=normalize(placement);
  assert.deepEqual([row.amount,row.originalAmount,row.pointsOffsetMoney.originalAmount,row.pointsOffset,row.serviceGrossAmount],['-42.75','-4.50','35.50','337.25','380.00']);
  const mismatch=normalize({...placement,netting:35.49});
  assert.equal(mismatch.pointsOffset,null);assert.equal(mismatch.serviceGrossAmount,null);
  assert.equal(normalize({...placement,qualityIndexAmountCurrency:'RUB'}).serviceGrossAmount,null);
  assert.equal(normalize({...placement,amountWithoutBonuses:'unavailable'}).originalAmount,'-4.50');
});

test('service deductions preserve their explicit CNY amounts separately from a RUB net service charge',()=>{
  const options={businessCurrency:'CNY',rubPerCny:11,...operatingFixture({
    transactions:[],margins:[],services:{'placement.json':[serviceRow({totalAmountCurrency:'RUB',totalAmount:20,netting:1,nettingCurrency:'CNY'})]},
  })};
  const [fee]=normalizeYandexOperatingReports(options).entries;
  assert.equal(fee.amount,'-20.00');
  assert.equal(fee.pointsOffset,'11.00');
  assert.equal(fee.serviceGrossAmount,'31.00');
  assert.deepEqual(fee.pointsOffsetMoney,{originalCurrency:'CNY',originalAmount:'1.00',rubPerCny:11,fxSource:'configured'});
  const [projected]=yuanReportInput({platform:'yandex',settings:{rubPerCny:12},entries:[{...fee,ledgerRubPerCny:10}]}).entries;
  assert.deepEqual([projected.amount,projected.pointsOffset,projected.serviceGrossAmount],[-2,1,3]);
});

test('operating sources keep net fees and cash separate from points and order snapshots', () => {
  const result = normalizeYandexOperatingReports(operatingFixture());
  assert.equal(result.financeScope, YANDEX_OPERATING_SCOPE); assert.equal(result.financeComplete, false);
  assert.deepEqual(result.entries.map(e => [e.category, e.amount]), [['sale', '100.00'], ['commission', '-15.00']]);
  assert.equal(result.entries[1].pointsOffset, '45.00'); assert.equal(result.entries[1].serviceGrossAmount, '60.00');
  assert.equal(result.entries.reduce((sum, e) => sum + Number(e.amount), 0), 85);
  const snapshot = result.orderFinanceSnapshots[0];
  assert.equal(snapshot.cashRevenue, '100.00'); assert.equal(snapshot.creditedPoints, '60.00'); assert.equal(snapshot.netServiceFees, '20.00');
  assert.equal(snapshot.orderDate, '2026-09-01'); assert.equal(snapshot.items[0].quantity, 2);
  assert.equal(snapshot.profit, null); assert.equal(snapshot.coverageComplete, false);
  assert.doesNotMatch(JSON.stringify(result), /amountWithoutBonuses|bankOrder|placementContract|inn/);
});

test('order quotation uses the exact whole-order report value without adding points or multiplying units', () => {
  const input = operatingFixture({
    transactions: [operatingRow({ transferredForDelivery: 12, deliveredOrReturned: 12, buyerPaymentAmount: 3732, nettingAmount: 6504 })],
    margins: [marginRow({ sumBillingPriceOfItems: 10236 })],
  });
  input.orderSheets['orders_and_offers_transactions.json'].push({ ...input.orderSheets['orders_and_offers_transactions.json'][0] });
  input.orderSheets['services_and_orders_margin.json'].push({ ...input.orderSheets['services_and_orders_margin.json'][0] });
  const result = normalizeYandexOperatingReports(input), value = result.orderFinanceSnapshots[0];
  assert.equal(value.orderSales, '10236.00');
  assert.equal(value.orderSalesSource, 'yandex.united-orders.sumBillingPriceOfItems');
  assert.equal(value.items[0].quantity, 12); assert.equal(Object.hasOwn(value.items[0], 'orderSales'), false);
  assert.equal(value.cashRevenue, '3732.00'); assert.equal(value.creditedPoints, '6504.00');
  assert.equal(result.entries.filter(entry => entry.category === 'sale').reduce((sum, entry) => sum + Number(entry.amount), 0), 3732);
  assert.equal(value.profit, null); assert.equal(value.coverageComplete, false);
});

test('missing reported quotation stays unknown and cancelled quotations retain their source and status', () => {
  for (const sumBillingPriceOfItems of [undefined, null, '']) {
    const value = normalizeYandexOperatingReports(operatingFixture({ margins: [marginRow({ sumBillingPriceOfItems })] })).orderFinanceSnapshots[0];
    assert.equal(value.orderSales, null); assert.equal(value.orderSalesSource, null);
    assert.equal(value.cashRevenue, '100.00'); assert.equal(value.creditedPoints, '60.00');
  }
  const withoutMargin = normalizeYandexOperatingReports(operatingFixture({ margins: [] })).orderFinanceSnapshots[0];
  assert.equal(withoutMargin.orderSales, null); assert.equal(withoutMargin.orderSalesSource, null);
  const cancelled = normalizeYandexOperatingReports(operatingFixture({ margins: [marginRow({ sumBillingPriceOfItems: 999, orderStatus: 'Отменен при обработке' })] })).orderFinanceSnapshots[0];
  assert.equal(cancelled.orderSales, '999.00'); assert.equal(cancelled.orderStatus, 'Отменен при обработке'); assert.equal(cancelled.profit, null);
  const zero = normalizeYandexOperatingReports(operatingFixture({ margins: [marginRow({ sumBillingPriceOfItems: 0 })] })).orderFinanceSnapshots[0];
  assert.equal(zero.orderSales, '0.00'); assert.equal(zero.orderSalesSource, 'yandex.united-orders.sumBillingPriceOfItems');
  for (const bad of [-1, '1.001', 'not-a-price', '90071992547409.92']) assert.throws(() => normalizeYandexOperatingReports(operatingFixture({ margins: [marginRow({ sumBillingPriceOfItems: bad })] })), { code: 'MONEY_ERROR' });
});

test('snapshot validation preserves only sourced quotations and accepts old observations as unknown', () => {
  const input = operatingFixture({ margins: [marginRow({ sumBillingPriceOfItems: 160 })] });
  const value = normalizeYandexOperatingReports(input).orderFinanceSnapshots[0];
  const context = { platform: 'yandex', businessId: '10', campaignId: '20', from, to };
  const clean = validateOrderFinanceSnapshots([value], context)[0];
  assert.equal(clean.orderSales, '160.00'); assert.equal(clean.orderSalesSource, 'yandex.united-orders.sumBillingPriceOfItems');
  const old = { ...value }; delete old.orderSales; delete old.orderSalesSource;
  const unknown = validateOrderFinanceSnapshots([old], context)[0];
  assert.equal(unknown.orderSales, null); assert.equal(unknown.orderSalesSource, null);
  for (const patch of [
    { orderSales: '-1.00' }, { orderSales: 160 }, { orderSales: '1.001' },
    { orderSalesSource: null }, { orderSalesSource: 'cashRevenue+creditedPoints' },
    { orderSales: null }, { orderSales: undefined },
  ]) assert.throws(() => validateOrderFinanceSnapshots([{ ...value, ...patch }], context), /订单商品金额或来源无效/);
  assert.throws(() => validateOrderFinanceSnapshots([value, { ...value, orderSales: '170.00' }], context), /冲突快照/);
  const before = mergeOrderFinanceSnapshots([], [unknown], context);
  const updated = mergeOrderFinanceSnapshots(before, [clean], context);
  assert.equal(updated[0].sourceSnapshots.length, 1); assert.equal(updated[0].sourceSnapshots[0].orderSales, '160.00');
  assert.deepEqual(mergeOrderFinanceSnapshots(updated, [clean], context), []);
});

test('undated or cross-period payments remain visible only in independent snapshots', () => {
  const result = normalizeYandexOperatingReports(operatingFixture({ transactions: [operatingRow({ buyerPaymentHandlingTime: null, buyerPaymentId: null, refundBuyerPaymentAmount: -30, refundBuyerPaymentId: 'refund-A', refundBuyerPaymentHandlingTime: '02.09.2026', nettingTransactionStatus: 'Будет пополнен баланс' })] }));
  assert.equal(result.entries.length, 1); assert.equal(result.entries[0].category, 'commission');
  assert.equal(result.orderFinanceSnapshots[0].unknownDateCount, 1);
  assert.equal(result.orderFinanceSnapshots[0].refunds, '-30.00');
  assert.equal(result.orderFinanceSnapshots[0].pendingPoints, '60.00');
  assert.equal(result.orderFinanceSnapshots[0].creditedPoints, '0.00');
  assert.match(result.warnings.join(' '), /1 笔非零付款或退款缺少登记日期/);
});

test('duplicate payment leaves cannot multiply sales, refunds or quantities and conflicting IDs fail', () => {
  const first = operatingRow(), returned = operatingRow({ buyerPaymentAmount: null, buyerPaymentId: null, nettingAmount: null, transferredForDelivery: null, offerStatus: 'Возврат оформлен', refundBuyerPaymentAmount: -50, refundBuyerPaymentId: 'refund-1', refundBuyerPaymentHandlingTime: '04.10.2026' });
  const result = normalizeYandexOperatingReports(operatingFixture({ transactions: [first, { ...first }, returned] }));
  assert.equal(result.orderFinanceSnapshots[0].cashRevenue, '100.00'); assert.equal(result.orderFinanceSnapshots[0].refunds, '-50.00');
  assert.equal(result.orderFinanceSnapshots[0].creditedPoints, '60.00'); assert.equal(result.orderFinanceSnapshots[0].items[0].quantity, 2);
  assert.equal(result.entries.filter(e => e.category === 'sale').length, 1);
  assert.throws(() => normalizeYandexOperatingReports(operatingFixture({ transactions: [first, { ...first, buyerPaymentAmount: 101 }] })), { code: 'INCONSISTENT_DATA' });
  assert.throws(() => normalizeYandexOperatingReports(operatingFixture({ transactions: [first, { ...first, buyerPaymentHandlingTime: '04.10.2026' }] })), { code: 'INCONSISTENT_DATA' });
  const twoPayments = normalizeYandexOperatingReports(operatingFixture({ transactions: [first, { ...first, buyerPaymentId: 'payment-B', buyerPaymentAmount: 20 }] }));
  assert.equal(twoPayments.orderFinanceSnapshots[0].items[0].quantity, null);
  assert.ok(twoPayments.entries.filter(e => e.category === 'sale').every(e => e.quantity === null));
});

test('service credits and repeated legitimate service rows preserve signs and stable ordinal IDs', () => {
  const fee = serviceRow(), reversed = serviceRow({ totalAmount: -5, netting: -10, serviceDateTime: '2026-10-04 12:00:00' });
  const input = operatingFixture({ services: { 'placement.json': [fee, fee, reversed] } });
  const result = normalizeYandexOperatingReports(input);
  const services = result.entries.filter(e => e.financeSource === 'united-marketplace-services');
  assert.deepEqual(services.map(e => e.amount), ['-15.00', '-15.00', '5.00']);
  assert.equal(services[2].pointsOffset, '-10.00'); assert.equal(services[2].serviceGrossAmount, '-15.00');
  assert.equal(new Set(result.entries.map(e => e.id)).size, result.entries.length);
  input.serviceReports[0].sheets['placement.json'].reverse();
  assert.deepEqual(normalizeYandexOperatingReports(input).entries.map(e => e.id).sort(), result.entries.map(e => e.id).sort());
});

test('unattributed business ads are counted in warnings without allocating or leaking rows', () => {
  const input = operatingFixture({ services: { 'placement.json': [serviceRow()], 'cpm-boost.json': [{ businessId: 10, partnerId: null, placementModel: null, serviceDate: '2026-10-03 00:00:00', servicePrice: 900, campaignName: 'do-not-retain-foreign-campaign' }] } });
  const result = normalizeYandexOperatingReports(input);
  assert.equal(result.entries.length, 2); assert.doesNotMatch(JSON.stringify(result), /do-not-retain|900/);
  assert.match(result.warnings.join(' '), /cpm-boost.json 有 1 行/);
});

test('unknown service schemas, mismatched identities and missing business SKU fail closed', () => {
  for (const [patch, code] of [
    [{ transactions: [operatingRow({ shopSku: '' })] }, 'SCHEMA_ERROR'],
    [{ services: { 'placement.json': [serviceRow({ serviceDateTime: null })] } }, 'SCHEMA_ERROR'],
    [{ services: { 'placement.json': [serviceRow({ serviceDateTime: '2026-09-30 23:59:59' })] } }, 'SERVICE_RANGE_MISMATCH'],
    [{ services: { 'new-fee.json': [serviceRow()] } }, 'UNSUPPORTED_SERVICE_SHEET'],
    [{ services: { 'placement.json': [serviceRow({ businessId: 11 })] } }, 'SHOP_MISMATCH'],
    [{ margins: [marginRow({ summaryCommission: 21 })] }, 'INCONSISTENT_DATA'],
  ]) assert.throws(() => normalizeYandexOperatingReports(operatingFixture(patch)), { code });
});

test('syncRange requests three scoped reports and keeps netting references out of actual entries', async () => {
  const input = operatingFixture(), calls = [];
  const orderZip = zipSheets(input.orderSheets), serviceZip = zipSheets(input.serviceReports[0].sheets);
  const subject = new YandexClient({ ...credentials, now: () => Date.parse('2026-11-25T12:00:00Z'), maxPolls: 1, fetchImpl: async (request, options) => {
    const url = new URL(request); calls.push(url.pathname);
    if (url.hostname === 'storage.yandexcloud.net') { assert.equal(options.headers, undefined); return new Response(url.pathname === '/orders.zip' ? orderZip : url.pathname === '/payments.zip' ? zipSheets({'transaction_date.json':[row({paymentStatus:'Будет переведён по графику выплат',bankOrderDate:null,buyerAddress:'MUST_NOT_RETAIN'}),row({partnerId:30,transactionId:'OTHER_SHOP',transactionSum:900,paymentStatus:'Будет переведён по графику выплат'})]}) : serviceZip); }
    if (url.pathname === '/v2/campaigns/20') return json({ campaign: input.verifiedShop });
    if (url.pathname === '/v2/businesses/10/settings') return json({ result: { settings: { currency: 'RUR' } } });
    if (url.pathname.endsWith('/generate')) { assert.deepEqual(JSON.parse(options.body), { businessId: 10, campaignIds: [20], dateFrom: from, dateTo: to }); return json({ result: { reportId: url.pathname.includes('united-orders') ? 'orders' : url.pathname.includes('united-netting') ? 'payments' : 'services' } }); }
    return json({ result: { status: 'DONE', file: 'https://storage.yandexcloud.net/' + url.pathname.split('/').at(-1) + '.zip' } });
  } });
  const result = await subject.syncRange({ from, to });
  assert.equal(result.entries.length, 2); assert.equal(result.orderFinanceSnapshots.length, 1);
  assert.ok(calls.includes('/v2/reports/united-orders/generate')); assert.ok(calls.includes('/v2/reports/united-marketplace-services/generate'));
  assert.ok(calls.includes('/v2/reports/united-netting/generate')); assert.equal(result.paymentRegister.length,1);assert.equal(result.paymentRegister[0].state,'pending');assert.equal(result.paymentRegister[0].amount,'100.05');assert.doesNotMatch(JSON.stringify(result),/MUST_NOT_RETAIN|OTHER_SHOP/);
  assert.deepEqual(readYandexReportSheets(orderZip), input.orderSheets);
  const previous = subject.fetchImpl; subject.fetchImpl = (url, options) => String(url).includes('/united-marketplace-services/generate') ? Promise.resolve(new Response(null, { status: 403 })) : previous(url, options);
  await assert.rejects(subject.syncRange({ from, to }), { code: 'AUTH_ERROR' });
  subject.fetchImpl=(url,options)=>String(url).includes('/united-netting/generate')?Promise.resolve(new Response(null,{status:403})):previous(url,options);
  await assert.rejects(subject.syncRange({from,to}),{code:'AUTH_ERROR'});
});

test('multi-window services respect calendar limits and wait two minutes between generation calls', async () => {
  const requested = [], waits = [], events = []; let clock = Date.parse('2026-05-01T12:00:00Z');
  const subject = new YandexClient({ ...credentials, now: () => clock, sleepImpl: async ms => { waits.push(ms); clock += ms; } });
  subject.verifyShop = async () => ({ id: 20, business: { id: 10 }, placementType: 'FBS' });
  subject.verifyCurrency = async () => {};
  subject.operatingReport = async (endpoint, { from, to }) => {
    requested.push({ endpoint, from, to, at: clock });
    return { reportId: 'fixture', status: 'NO_DATA', sheets: endpoint.includes('united-orders') ? { 'orders_and_offers_transactions.json': [], 'services_and_orders_margin.json': [] } : {} };
  };
  const result = await subject.syncRange({ from: '2026-02-01', to: '2026-05-01', onProgress: event => events.push(event) });
  assert.deepEqual(result.entries, []);
  const services = requested.filter(item => item.endpoint.includes('united-marketplace-services'));
  assert.deepEqual(services.map(({ from, to }) => [from, to]), [['2026-02-01', '2026-04-30'], ['2026-05-01', '2026-05-01']]);
  assert.equal(waits.reduce((total, ms) => total + ms, 0), 240200);
  assert.ok(waits.every(ms => ms <= 10000));
  const waiting = events.filter(event => event.phase === 'quota-wait');
  assert.equal(waiting.length, 26); assert.equal(waiting[0].waitSeconds, 121); assert.equal(waiting.at(-1).waitSeconds, 1);
  assert.deepEqual(requested.filter(item=>item.endpoint.includes('united-netting')).map(({from,to})=>[from,to]),[['2026-02-01','2026-04-30'],['2026-05-01','2026-05-01']]);
  requested.length = 0; waits.length = 0;
  clock = Date.parse('2026-11-25T12:00:00Z');
  await subject.syncRange({ from: '2026-08-28', to: '2026-11-25' });
  assert.equal(requested.filter(item => item.endpoint.includes('united-marketplace-services')).length, 1);
  assert.deepEqual(waits, []);
});

test('annual Yandex sources honor each cabinet tier and platform denials without rejecting payments and fees',async()=>{
  const now=Date.parse('2026-11-25T12:00:00Z'),recent='2026-08-28',first='2025-11-26',last='2026-11-25';
  for(const [subscription,denied] of [['MEDIUM',false],['LIGHT',false],['NONE',false],[undefined,false],['MEDIUM',true]]){
    let clock=now;const calls=[];
    const subject=new YandexClient({...credentials,now:()=>clock,sleepImpl:async ms=>{clock+=ms;}});
    subject.verifyShop=async()=>({id:20,business:{id:10}});subject.verifyCurrency=async()=>subscription;
    subject.operatingReport=async(endpoint,{from,to})=>{
      calls.push({endpoint,from,to});
      if(denied&&from<recent&&!endpoint.includes('netting'))throw Object.assign(new Error(),{code:'HISTORY_PERMISSION_REQUIRED'});
      return {status:'DONE',sheets:endpoint.includes('united-orders')?{'orders_and_offers_transactions.json':[],'services_and_orders_margin.json':[]}:
        endpoint.includes('netting')?{'transaction_date.json':[]}:{}};
    };
    const result=await subject.syncRange({from:first,to:last});
    const orderStart=subscription==='MEDIUM'&&!denied?first:recent;
    assert.deepEqual(result.orderSnapshotRange,{from:orderStart,to:last});
    assert.equal(result.reportCoverage.find(r=>r.source==='orders'&&r.status==='ACCESS_DENIED')?.to,orderStart===first?undefined:'2026-08-27');
    for(const source of ['services','payments']){
      const windows=result.reportCoverage.filter(r=>r.source===source);
      assert.equal(windows[0].from,first);assert.equal(windows.at(-1).to,last);
      assert.ok(windows.every((w,i)=>Date.parse(w.to)-Date.parse(w.from)<92*86400000&&
        (i===0||Date.parse(w.from)-Date.parse(windows[i-1].to)===86400000)&&
        w.status===(denied&&source==='services'&&w.from<recent?'ACCESS_DENIED':'DONE')));
    }
    if(subscription!=='MEDIUM')assert.ok(calls.filter(r=>r.endpoint.includes('united-orders')).every(r=>r.from>=recent));
  }
  assert.throws(()=>validateYandexFinanceRange({from:last,to:'2026-11-26',now}),{code:'INVALID_DATE'});
  assert.equal(validateYandexFinanceRange({from,to,now:Date.parse('2026-11-25T20:59:59Z')}).standardOrdersFrom,recent);
  assert.equal(validateYandexFinanceRange({from,to,now:Date.parse('2026-11-25T21:00:00Z')}).standardOrdersFrom,'2026-08-29');
});

test('operating report polling and download emit explicit progress until ready', async () => {
  let clock = Date.parse('2026-11-25T12:00:00Z'), polls = 0; const events = [];
  const archive = zipSheets(operatingFixture().orderSheets);
  const subject = new YandexClient({ ...credentials, now: () => clock, sleepImpl: async ms => { clock += ms; }, fetchImpl: async request => {
    const url = new URL(request);
    if (url.hostname === 'storage.yandexcloud.net') return new Response(archive);
    if (url.pathname.endsWith('/generate')) return json({ result: { reportId: 'progress-fixture' } });
    return json({ result: ++polls < 3 ? { status: polls === 1 ? 'PENDING' : 'PROCESSING' } : { status: 'DONE', file: link } });
  } });
  await subject.operatingReport('/v2/reports/united-orders/generate', { from, to, label: '订单交易报告', onProgress: event => events.push(event) });
  assert.deepEqual(events.map(event => event.phase), ['generate', 'poll', 'poll', 'poll', 'download']);
  assert.deepEqual(events.filter(event => event.phase === 'poll').map(event => event.elapsedSeconds), [0, 3, 6]);
  assert.doesNotMatch(JSON.stringify(events), /signature|fake-yandex-secret|payments.zip/);
});

test('operating report has a wall-clock deadline as well as a poll limit and never claims completion', async () => {
  let clock = Date.parse('2026-11-25T12:00:00Z'), requests = 0; const events = [];
  const subject = new YandexClient({ ...credentials, now: () => clock, reportTimeoutMs: 5000, maxPolls: 90, sleepImpl: async ms => { clock += ms; } });
  subject.request = async (_path, method) => { requests++; if (method === 'POST') return { result: { reportId: 'slow-fixture' } }; clock += 2000; return { result: { status: 'PROCESSING' } }; };
  await assert.rejects(subject.operatingReport('/v2/reports/united-orders/generate', { from, to, label: '订单交易报告', onProgress: event => events.push(event) }), error => {
    assert.equal(error.code, 'REPORT_TIMEOUT'); assert.match(error.message, /平台报告可能仍在生成/); assert.match(error.message, /原账本保留/); return true;
  });
  assert.equal(requests, 2); assert.equal(events.filter(event => event.phase === 'poll').length, 1);
  assert.equal(events.some(event => event.phase === 'download'), false);
});

test('report download has an independent timeout and transient retries do not generate another report', async () => {
  const waits = [], calls = [], apiSignals = []; let downloads = 0;
  const archive = zipSheets(operatingFixture().orderSheets);
  const subject = new YandexClient({ ...credentials, timeoutMs: 5, downloadTimeoutMs: 1000, maxPolls: 1, sleepImpl: async ms => waits.push(ms), fetchImpl: async (request, options) => {
    const url = new URL(request); calls.push(url.pathname);
    if (url.hostname === 'storage.yandexcloud.net') {
      downloads++;
      assert.equal(options.method, 'GET'); assert.equal(options.redirect, 'error'); assert.equal(options.headers, undefined);
      if (downloads === 1) throw new DOMException('private signed query and token', 'TimeoutError');
      await new Promise(resolve => setTimeout(resolve, 25));
      assert.ok(apiSignals.every(signal => signal.aborted)); assert.equal(options.signal.aborted, false);
      return new Response(archive);
    }
    apiSignals.push(options.signal);
    if (url.pathname.endsWith('/generate')) return json({ result: { reportId: 'existing-report' } });
    return json({ result: { status: 'DONE', file: 'https://storage.yandexcloud.net/private-signed-path.zip?signature=never-expose' } });
  } });
  const result = await subject.operatingReport('/v2/reports/united-orders/generate', { from, to, label: '订单交易报告' });
  assert.equal(result.reportId, 'existing-report'); assert.equal(downloads, 2); assert.deepEqual(waits, [1000]);
  assert.equal(calls.filter(path => path.endsWith('/generate')).length, 1);
  const defaults = new YandexClient(credentials);
  assert.equal(defaults.timeoutMs, 30000); assert.equal(defaults.downloadTimeoutMs, 120000);
});

test('body stream interruption retries only report GET and discards its partial bytes', async () => {
  const archive = zipJSON([]); let attempts = 0; const waits = [];
  const subject = new YandexClient({ ...credentials, sleepImpl: async ms => waits.push(ms), fetchImpl: async () => {
    attempts++;
    if (attempts === 1) {
      let pulled = false;
      return new Response(new ReadableStream({ pull(controller) {
        if (!pulled) { pulled = true; controller.enqueue(new Uint8Array([1, 2, 3])); }
        else controller.error(Object.assign(new Error('private response endpoint'), { code: 'ECONNRESET' }));
      } }));
    }
    return new Response(archive);
  } });
  assert.deepEqual(await subject.downloadReport('https://storage.yandexcloud.net/report.zip'), archive);
  assert.equal(attempts, 2); assert.deepEqual(waits, [1000]);
});

test('HTTP server download failures are retried with a strict three-attempt bound', async () => {
  const waits = [], events = []; let attempts = 0;
  const subject = new YandexClient({ ...credentials, sleepImpl: async ms => waits.push(ms), fetchImpl: async () => { attempts++; return new Response('private server details', { status: 503 }); } });
  await assert.rejects(subject.downloadReport('https://storage.yandexcloud.net/sensitive-path?signature=never-expose', { onProgress: event => events.push(event) }), error => {
    assert.equal(error.code, 'REPORT_DOWNLOAD_ERROR'); assert.equal(error.downloadCode, 'HTTP_503');
    assert.equal(error.downloadStage, 'headers'); assert.equal(error.downloadAttempts, 3);
    assert.equal(error.downloadHost, 'storage.yandexcloud.net'); assert.equal(error.downloadTimeoutMs, 120000);
    assert.doesNotMatch(error.message + JSON.stringify(error) + JSON.stringify(events), /sensitive-path|signature|never-expose|private server|fake-yandex-secret/);
    return true;
  });
  assert.equal(attempts, 3); assert.deepEqual(waits, [1000, 2000]);
});

test('report access denial and native redirect rejection are not retried or followed', async () => {
  for (const kind of ['forbidden', 'native-redirect', 'response-redirect', 'tls']) {
    let attempts = 0;
    const subject = new YandexClient({ ...credentials, sleepImpl: async () => assert.fail('permanent failure must not retry'), fetchImpl: async (_url, options) => {
      attempts++; assert.equal(options.redirect, 'error'); assert.equal(options.headers, undefined);
      if (kind === 'native-redirect') throw Object.assign(new Error('https://private-host/path?secret=private'), { code: 'YANDEX_REDIRECT_BLOCKED' });
      if (kind === 'tls') throw Object.assign(new Error('private certificate info'), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' });
      return new Response(null, { status: kind === 'forbidden' ? 403 : 302, headers: { Location: 'https://attacker.example/private' } });
    } });
    await assert.rejects(subject.downloadReport('https://storage.yandexcloud.net/private?secret=private'), error => {
      assert.equal(error.code, 'REPORT_DOWNLOAD_ERROR'); assert.equal(error.downloadAttempts, 1);
      assert.doesNotMatch(error.message + JSON.stringify(error), /private|attacker|secret=|fake-yandex-secret/);
      return true;
    });
    assert.equal(attempts, 1);
  }
});

test('download exhaustion exposes safe phase and code without native error or credentials', async () => {
  let attempts = 0;
  const subject = new YandexClient({ ...credentials, sleepImpl: async () => {}, fetchImpl: async () => {
    attempts++;
    return new Response(new ReadableStream({ start(controller) { controller.error(Object.assign(new Error('Api-Key: fake-yandex-secret https://host/private?signature=never-expose'), { code: 'ECONNRESET', cause: new Error('also-private') })); } }));
  } });
  await assert.rejects(subject.downloadReport('https://storage.yandexcloud.net/private?signature=never-expose'), error => {
    assert.equal(error.downloadStage, 'body'); assert.equal(error.downloadCode, 'ECONNRESET'); assert.equal(error.downloadAttempts, 3);
    assert.match(error.message, /原账本保留/); assert.equal(Object.hasOwn(error, 'cause'), false);
    assert.doesNotMatch(error.message + JSON.stringify(error), /Api-Key|fake-yandex-secret|signature|never-expose|also-private/);
    return true;
  });
  assert.equal(attempts, 3);
});

test('download quota retains platform retry deadline without immediate retry', async () => {
  const clock = Date.parse('2026-11-25T12:00:00Z'); let attempts = 0;
  const subject = new YandexClient({ ...credentials, now: () => clock, sleepImpl: async () => assert.fail('must honor download quota'), fetchImpl: async () => { attempts++; return new Response(null, { status: 429, headers: { 'Retry-After': '180' } }); } });
  await assert.rejects(subject.downloadReport('https://storage.yandexcloud.net/report.zip'), error => {
    assert.equal(error.code, 'RATE_LIMIT'); assert.equal(error.retryAfterSeconds, 180);
    assert.equal(error.retryAt, '2026-11-25T12:03:00.000Z'); assert.equal(error.downloadCode, 'HTTP_429');
    return true;
  });
  assert.equal(attempts, 1);
});
