import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');

function fixture() {
  const elements = new Map(), requests = [], timers = new Map(); let timerId = 0;
  const element = selector => {
    if (!elements.has(selector)) elements.set(selector, { value: '', innerHTML: '', hidden: false, dataset: {}, attributes: {}, events: new Map(), addEventListener(name, fn) { this.events.set(name, fn); }, querySelector: element, querySelectorAll: () => [], classList: { add() {}, remove() {}, toggle() {} }, contains: () => false, setAttribute(key, value) { this.attributes[key] = value; }, removeAttribute() {}, showModal() {}, close() {} });
    return elements.get(selector);
  };
  const context = vm.createContext({ console, URL, URLSearchParams, Intl, Date, Map, Set, WeakMap, AbortController, DOMException,
    setTimeout: (fn, delay) => { const id = ++timerId; timers.set(id, { fn, delay }); return id; }, clearTimeout: id => timers.delete(id),
    setInterval: (fn, delay) => { const id = ++timerId; timers.set(id, { fn, delay, interval: true }); return id; }, clearInterval: id => timers.delete(id),
    document: { querySelector: element, querySelectorAll: () => [], addEventListener() {}, hidden: false }, window: { addEventListener() {} },
    location: { pathname: '/', hash: '', origin: 'http://localhost' }, localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    fetch(path, options) { return new Promise((resolve, reject) => { const request = { path, options, resolve: data => resolve({ ok: true, status: 200, json: async () => data }), reject }; requests.push(request); options.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true }); }); },
  });
  vm.runInContext(source.slice(0, source.lastIndexOf('init();')), context);
  const run = code => vm.runInContext(code, context);
  run(`authState={user:{id:'synthetic-user'}};state.activeShopId='synthetic-shop';state.data={mode:'live',revision:1,shop:{id:'synthetic-shop',platform:'yandex'}};state.report={marker:'previous'};setReportPeriod({from:'2025-11-26',to:'2026-11-25',days:365});renderView=()=>{globalThis.rendered=(globalThis.rendered||0)+1};paintReportPeriod=()=>{};markPeriodPreset=()=>{};lookupPostingForEmptyResult=()=>{};`);
  run("state.reportFilterKey=[state.activeShopId,state.data.mode,params()].join('|')");
  return { run, requests, timers, element };
}
const result = marker => ({ marker, firstOrderDate: '2026-01-01', orders: [], summary: {} });

test('large report duplicate clicks share one request and preserve existing results while loading', async () => {
  const f = fixture(); const first = f.run('loadReport()'), second = f.run('loadReport()');
  assert.equal(first, second); assert.equal(f.requests.length, 1);
  assert.equal(new URL(f.requests[0].path, 'http://localhost').searchParams.get('detail'), 'summary');
  assert.equal(f.run('state.report.marker'), 'previous');
  assert.match(f.element('#report-load-status').innerHTML, /2025-11-26/);
  assert.equal(f.element('#view-content').attributes['aria-busy'], 'true');
  assert.equal(f.run('liveCanRender()'), false);
  f.requests[0].resolve(result('year')); await first;
  assert.equal(f.run('state.report.marker'), 'year'); assert.equal(f.run('rendered'), 1);
  assert.equal(f.element('#report-load-status').hidden, true); assert.equal(f.timers.size, 0);
});

test('changing dates cancels the old report and only applies the latest response', async () => {
  const f = fixture(); const first = f.run('loadReport()');
  f.run(`setReportPeriod({from:'2026-10-27',to:'2026-11-25',days:30})`);
  const second = f.run('loadReport()');
  assert.equal(f.requests.length, 2); assert.equal(f.requests[0].options.signal.aborted, true);
  await first; assert.equal(f.run('state.report'), null);
  f.requests[1].resolve(result('month')); await second;
  assert.equal(f.run('state.report.marker'), 'month'); assert.equal(f.run('rendered'), 1); assert.equal(f.timers.size, 0);
});

test('a new report scope clears old statistics immediately and a failed load leaves them unavailable', async () => {
  for (const change of [
    "setReportPeriod({from:'2026-11-01',to:'2026-11-30'})",
    "state.dateBasis='accrual'", "state.status='pending'", "state.search='sku-test'",
    "state.activeShopId='different-shop'", "state.data.mode='demo'",
  ]) {
    const f=fixture();
    f.element('#view-content').innerHTML='previous totals';
    f.run(change);
    const pending=f.run('loadReport()');
    assert.equal(f.run('state.report'),null,change);
    assert.doesNotMatch(f.element('#view-content').innerHTML,/previous totals/,change);
    f.requests[0].reject(new Error('connection failed'));await assert.rejects(pending,/connection failed/);
    assert.equal(f.run('state.report'),null);
    assert.match(f.element('#report-load-status').innerHTML,/当前筛选条件的报表尚未取得/);
    const retry=f.run('loadReport()');f.requests[1].resolve(result('current'));await retry;
    assert.equal(f.run('state.report.marker'),'current');
  }
});

test('returning from filtered order details requests the entire shop for the selected month',async()=>{
  const f=fixture();
  f.run("state.view='orders';state.search='fixture-sku';state.status='pending';setReportPeriod({from:'2026-11-01',to:'2026-11-30'});closeMobileNavigation=()=>{};renderShell=()=>{};globalThis.queueMicrotask=()=>{}");
  const details=f.run('loadReport()');
  const detailQuery=new URL(f.requests[0].path,'http://localhost').searchParams;
  assert.equal(detailQuery.get('search'),'fixture-sku');assert.equal(detailQuery.get('status'),'pending');
  f.requests[0].resolve(result('filtered'));await details;
  const overview=f.run("setView('overview')");
  assert.equal(f.run('state.report'),null);
  const overviewQuery=new URL(f.requests[1].path,'http://localhost').searchParams;
  assert.equal(overviewQuery.get('search'),'');assert.equal(overviewQuery.get('status'),'');
  assert.equal(overviewQuery.get('from'),'2026-11-01');assert.equal(overviewQuery.get('to'),'2026-11-30');
  f.requests[1].resolve(result('whole-shop'));await overview;
  assert.equal(f.run('state.report.marker'),'whole-shop');
});

test('portfolio totals are retained only for the same selected shops and period', async () => {
  const f=fixture();
  f.run("state.view='portfolio';portfolioSelectorView=()=>'<form></form>';bindPortfolioSelection=()=>{};portfolioSelection.applied=['one']");
  const first=f.run('loadReport()');f.requests[0].resolve(result('one'));await first;
  const unchanged=f.run('loadReport()');assert.equal(f.run('state.portfolio.marker'),'one');
  f.requests[1].resolve(result('one'));await unchanged;
  f.run("portfolioSelection.applied=['one','two']");
  const pending=f.run('loadReport()');assert.equal(f.run('state.portfolio'),null);
  f.requests[2].reject(new Error('unavailable'));await assert.rejects(pending,/unavailable/);
  assert.match(f.element('#report-load-status').innerHTML,/当前筛选条件的报表尚未取得/);
});

test('background report errors distinguish retained matching totals from a new empty scope',async()=>{
  for(const changed of [false,true]){
    const f=fixture();
    if(changed)f.run("state.search='another-sku'");
    const pending=f.run("refreshLiveReport({epoch:authEpoch,generation:liveOrders.generation,shopId:state.activeShopId,key:liveScopeKey(),revision:'changed'})");
    f.requests[0].resolve({mode:'live'});f.requests[1].reject(new Error('test error'));
    await assert.rejects(pending,/test error/);
    assert.equal(f.run("state.report?.marker??null"),changed?null:'previous');
    assert.match(f.element('#report-load-status').innerHTML,changed?/当前筛选条件的报表尚未取得/:/相同筛选条件下上次读取的结果/);
  }
});

test('timeout keeps the previous report and offers a retry without hanging', async () => {
  const f = fixture(); const pending = f.run('loadReport()');
  [...f.timers.values()].find(timer => timer.delay === 60000).fn();
  await assert.rejects(pending, /超过 60 秒/);
  assert.equal(f.requests[0].options.signal.aborted, true); assert.equal(f.run('state.report.marker'), 'previous');
  assert.match(f.element('#report-load-status').innerHTML, /重新读取/); assert.equal(f.timers.size, 0);
  const retried = f.run('loadReport()'); f.requests[1].resolve(result('retried')); await retried;
  assert.equal(f.run('state.report.marker'), 'retried');
});

test('explicit cancellation and logout cannot render a delayed previous account report', async () => {
  const f = fixture(); const pending = f.run('loadReport()');
  f.run('cancelReportLoad(); authEpoch++; authState={user:null}; state.report=null');
  await pending;
  assert.equal(f.run('state.report'), null); assert.equal(f.run('typeof rendered'), 'undefined');
  assert.equal(f.timers.size, 0); assert.equal(f.element('#report-load-status').hidden, true);
});

test('a foreground report cancels an active background report refresh', async () => {
  const f = fixture(); f.run('liveReportController=new AbortController();globalThis.backgroundSignal=liveReportController.signal');
  const pending = f.run('loadReport()'); assert.equal(f.run('backgroundSignal.aborted'), true);
  f.requests[0].resolve(result('foreground')); await pending;
  assert.equal(f.run('state.report.marker'), 'foreground');
});
