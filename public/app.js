const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
let reconciliationView=null,reconciliationImport=null,reconciliationMount=0,ordersTab='ledger';
function ordersTabsView(){return `<nav class="reconcile-tabs" aria-label="订单查看方式"><button class="btn ${ordersTab==='ledger'?'primary':''}" data-orders-tab="ledger">订单账本</button><button class="btn ${ordersTab==='reconciliation'?'primary':''}" data-orders-tab="reconciliation">逐单收支核对</button></nav>`;}
async function mountReconciliation(root){
  const mount=++reconciliationMount,epoch=authEpoch;
  if(!reconciliationImport)reconciliationImport=import('/reconciliation.js').catch(error=>{reconciliationImport=null;throw error;});
  try{const module=await reconciliationImport;if(epoch!==authEpoch||mount!==reconciliationMount||state.view!=='orders'||ordersTab!=='reconciliation')return;
    if(!reconciliationView)reconciliationView=module.createReconciliation({api,patchResults:patchReport,getContext:()=>({...reportPeriod(),dateBasis:state.dateBasis,shopId:state.activeShopId,shopName:shopName(),platform:currentShop().platform,rubPerCny:state.data?.settings?.rubPerCny,revision:state.data?.revision}),onOrder:showReconciliationOrder,onExport:downloadReconciliation});
    await reconciliationView.mount(root);
  }catch(error){if(epoch===authEpoch&&mount===reconciliationMount&&state.view==='orders')root.innerHTML=`<div class="notice error">${esc(error.message)}</div>`;}
}
async function showReconciliationOrder(postingNumber){
  const key=JSON.stringify([authEpoch,state.activeShopId,reportPeriod(),state.dateBasis]);
  if(reportLoad.request)try{await reportLoad.request.promise;}catch{}
  if(state.view!=='orders'||ordersTab!=='reconciliation'||key!==JSON.stringify([authEpoch,state.activeShopId,reportPeriod(),state.dateBasis]))return;
  return showOrder(postingNumber,{allowLookup:true});
}
async function downloadReconciliation(path,shopId,period){
  const epoch=authEpoch;
  const response=await fetch(path,{credentials:'same-origin',cache:'no-store',headers:{'X-Ozon-Local':'1','X-Ledger-Shop':shopId}});
  if(epoch!==authEpoch||shopId!==state.activeShopId)throw new Error('账号或店铺已切换，请重新导出。');
  if(response.status===401){endSession('登录已过期，请重新登录。');throw new Error('登录已过期。');}
  if(!response.ok){const body=await response.json().catch(()=>({}));throw new Error(body.error||'订单核对导出失败。');}
  if(!(response.headers.get('content-type')||'').includes('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'))throw new Error('服务器未返回 Excel 核对表。');
  const blob=await response.blob();const signature=new Uint8Array(await blob.slice(0,4).arrayBuffer());
  if(signature[0]!==80||signature[1]!==75||signature[2]!==3||signature[3]!==4)throw new Error('Excel 核对表内容不完整。');
  if(epoch!==authEpoch||shopId!==state.activeShopId)throw new Error('账号或店铺已切换，请重新导出。');
  const url=URL.createObjectURL(blob),link=document.createElement('a');link.href=url;link.download=`逐单收支核对_${period.from}_${period.to}.xlsx`;document.body.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),30000);toast('全部匹配订单已导出 Excel，预估与实际分列标注。');
}
let rankingView = null, rankingImport = null, rankingMount = 0;
async function mountRankings(root) {
  const mount = ++rankingMount, epoch = authEpoch;
  if (!rankingImport) rankingImport = import('/rankings.js').catch(error => { rankingImport = null; throw error; });
  try {
    const module = await rankingImport;
    if (epoch !== authEpoch || mount !== rankingMount || state.view !== 'rankings' || !authState.user) return;
    if (!rankingView) rankingView = module.createRankings({ shopPlatformName, api: (path, method, body, options) => api(path, method, body, '', options), getContext: () => ({ ...reportPeriod(), dateBasis: state.dateBasis, shops: state.shops, selectedShopIds: portfolioSelection.applied }) });
    await rankingView.mount(root);
  } catch (error) { if (epoch === authEpoch && state.view === 'rankings') root.innerHTML = `<div class="notice error">${esc(error.message)}</div>`; }
}
const state = { view: 'overview', data: null, report: null, portfolio: null, shops: [], activeShopId: '', switchingShop: false, stateSequence: 0, search: '', status: '', poll: null, orderPoll: null, toastTimer: null, deleteCost: null, costsSearch: '', reportSequence: 0, orderPage: 1, reportFilterKey: '', postingLookup: null, dateBasis: 'order' };
let authState = { user: null };
let authEpoch = 0;
let authMode = 'login';
let invitationToken = '';
let invitationInfo = null;
let invitationError = '';
let accountData = null;
let accountError = '';
let accountSequence = 0;
let wecomPanel = null;
let policyPanel = null;
let latestInvitation = null;
const connectionTests = new Map();
const preferenceKey = key => `${key}:${authState.user?.id || 'guest'}`;
const isReadOnly = () => !!(state.data?.access?.readOnly || state.shops.find(shop => shop.id === state.activeShopId)?.readOnly);
const ORDER_PAGE_SIZE = 50;
let missingCosts = null;
const sortState = { orders: null, portfolio: null };
const portfolioSelection = { applied: null, draft: null };
function portfolioParams(values = {}) {
  const query = new URLSearchParams(values);
  if (portfolioSelection.applied !== null) {
    if (!portfolioSelection.applied.length) throw new Error('请至少选择一家汇总店铺。');
    for (const id of portfolioSelection.applied) query.append('shopId', id);
  }
  return query;
}
function portfolioSelectionKey() { return portfolioSelection.applied === null ? '*' : [...portfolioSelection.applied].sort().join(','); }
const trendReportPeriods = new WeakMap();
const trendSelection = { overview: null, portfolio: null };
const liveOrders = { timer: null, request: null, generation: 0, revisions: new Map(), pending: new Set(), dirtyForms: new Set(), portfolio: null, error: '', saving: false };
const reportLoad = { request: null };
const orderDetailLoad = { request: null };
let liveReportController = null;
const REPORT_TIMEOUT_MS = 60000;
const LIVE_VIEWS = ['overview', 'orders', 'costs', 'settings', 'portfolio'];
const icons = {
  dashboard: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
  list: '<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 8h8M8 12h8M8 16h5"/>',
  box: '<path d="m12 3 9 5v9l-9 5-9-5V8zM3 8l9 5 9-5M12 13v9M7.5 5.5l9 5"/>',
  tag: '<path d="M20 13.5 13.5 20a2 2 0 0 1-2.8 0L3 12.3V4h8.3l8.7 6.7a2 2 0 0 1 0 2.8Z"/><circle cx="7.5" cy="8" r="1"/>',
  link: '<path d="m9 15 6-6M7.5 17.5l-1 1a4.24 4.24 0 0 1-6-6l5-5a4.24 4.24 0 0 1 6 0M16.5 6.5l1-1a4.24 4.24 0 0 1 6 6l-5 5a4.24 4.24 0 0 1-6 0" transform="translate(0 -1) scale(.95)"/>',
  shield: '<path d="m12 3 8 3v6c0 5-8 9-8 9s-8-4-8-9V6zM8 12l3 3 5-6"/>',
  download: '<path d="M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5"/>',
  refresh: '<path d="M20 8a8 8 0 0 0-13-4L3 8m0-5v5h5M4 16a8 8 0 0 0 13 4l4-4m0 5v-5h-5"/>',
  calendar: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M7 3v4m10-4v4M3 11h18m-13 4h3m3 0h3"/>',
  close: '<path d="m6 6 12 12M6 18 18 6"/>',
  trend: '<path d="m3 17 6-6 4 4 8-10m-6 0h6v6"/>',
  wallet: '<path d="M4 7V5a2 2 0 0 1 2-2h13v4M4 7h16v14H5a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2"/><path d="M20 12h-5v5h5m-3-2.5h.1"/>',
  coin: '<circle cx="12" cy="12" r="9"/><path d="M15 8h-5v8m0-4h4m-6 4h6"/>',
  arrow: '<path d="M4 12h16m-6-6 6 6-6 6"/>',
  search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/>',
  plus: '<path d="M12 4v16M4 12h16"/>',
  upload: '<path d="M12 16V3m-5 5 5-5 5 5M4 16v5h16v-5"/>',
  database: '<ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/>',
  check: '<path d="m5 12 4 4L19 6"/>',
  alert: '<path d="m12 3 10 18H2zM12 9v5m0 3v.1"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  key: '<circle cx="8" cy="8" r="5"/><path d="m12 12 9 9m-5-5 3-3m-6 0 3-3"/>',
  edit: '<path d="m14 4 6 6M4 20l5-1L21 7l-5-5L4 14z"/>',
  sort: '<path d="m8 9 4-4 4 4m-8 6 4 4 4-4"/>',
  sortUp: '<path d="M12 19V5m-5 5 5-5 5 5"/>',
  sortDown: '<path d="M12 5v14m-5-5 5 5 5-5"/>',
};
const icon = name => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icons[name] || icons.list}</svg>`;
function paintIcons(root = document) { $$('[data-icon]', root).forEach(el => { el.innerHTML = icon(el.dataset.icon); }); }
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const numeric = value => typeof value === 'number' && Number.isFinite(value);
const moneyFormatter = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const nativeLedger = () => ['orders','overview'].includes(state.view) && state.report?.displayCurrency === 'CNY';
const ledgerUnit = () => nativeLedger() ? 'CNY' : 'RUB';
const money = (value, symbol = false) => numeric(value) ? `${symbol ? nativeLedger()?'¥ ':'₽ ' : ''}${moneyFormatter.format(value)}` : '—';
const currencyMoney = (value, currency = ledgerUnit()) => numeric(value) ? `${currency === 'CNY' ? '¥' : '₽'} ${money(value)}` : '—';
const num = value => Number(value || 0).toLocaleString('zh-CN');
const platformNames = { ozon: 'Ozon', wb: 'Wildberries', yandex: 'Yandex Market' };
const currentShop = () => state.data?.shop || { id: state.activeShopId, name: state.data?.settings?.shopName || '我的 Ozon 店铺', platform: 'ozon', connected: state.data?.connected, entryCount: state.data?.entryCount };
function yuanShop() {
  if (state.view === 'portfolio') return false;
  const platform = currentShop().platform;
  if(currentShop().displayCurrency==='CNY'||state.data?.settings?.displayCurrency==='CNY')return true;
  if (!['ozon','wb','yandex'].includes(platform)) return false;
  const settings=state.data?.settings || {};
  const market=settings[platform+'SellerMarket'];
  return market === 'cn' || (!market && platform === 'yandex' && settings.yandexBusinessCurrency === 'CNY');
}
function reportYuan(rub) {
  if(nativeLedger())return rub;
  const rate = Number(state.report?.cnySummary?.rate ?? state.data?.settings?.rubPerCny ?? 10);
  return numeric(rub) && rate > 0 && Number.isFinite(rate) ? rub / rate : null;
}
function shopMoney(rub, symbol = true, yuan = null) {
  if (!yuanShop()) return money(rub, symbol);
  const value = numeric(yuan) ? yuan : reportYuan(rub);
  return symbol ? currencyMoney(value, 'CNY') : money(value);
}
const platformName = platform => platformNames[platform] || platform || '电商平台';
function shopPlatformName(shop) {
  const known = shop.platformName || shop.sellerMarket ? shop : state.shops.find(item => item.id === shop.id) || shop;
  return known.platformName || (known.platform === 'ozon' && known.sellerMarket === 'cn' ? 'Lotmi' : platformName(known.platform));
}
const shopName = () => currentShop().name || state.data?.settings?.shopName || '当前店铺';
function scopedUrl(path) { const url = new URL(path, location.origin); if (state.activeShopId) url.searchParams.set('shopId', state.activeShopId); return `${url.pathname}${url.search}`; }
const dateFormat = value => value ? String(value).slice(0, 10).replaceAll('-', '.') : '—';
const hasFlag = (order, code) => order.flags?.some(flag => (typeof flag === 'object' && flag ? flag.code : flag) === code);
const notAccrued = order => hasFlag(order, 'not_accrued') || order.status === 'not_accrued' || !numeric(order.netAccrual) && !(numeric(order.entryCount) ? order.entryCount : order.entries?.length || 0);
function orderZone(report=state.report) {
  if(currentShop().platform!=='ozon')return 'Europe/Moscow';
  const saved=state.data?.settings?.orderTimeZone ?? state.data?.orderTimeZone;
  const zone=report?.dateBasis==='accrual' ? saved ?? report.orderTimeZone : report?.orderTimeZone ?? report?.timeZone ?? saved;
  return zone==='Asia/Shanghai'?'Asia/Shanghai':'Europe/Moscow';
}
const zoneName=zone=>zone==='Asia/Shanghai'?'北京时间':'莫斯科时间';
const periodZone=()=>state.view!=='portfolio'&&state.dateBasis==='order'?orderZone(null):'Europe/Moscow';
function orderTime(order) {
  const value = order.orderAt;
  if (value && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(String(value))) {
    const date = new Date(value);
    if (Number.isFinite(+date)) {
      const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: orderZone(), year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(date).map(part => [part.type, part.value]));
      return `${parts.year}.${parts.month}.${parts.day} ${parts.hour}:${parts.minute}`;
    }
  }
  return order.orderDate ? dateFormat(order.orderDate) : value && /^\d{4}-\d{2}-\d{2}$/.test(String(value)) ? dateFormat(value) : '待更新订单时间';
}
function displayedOrderDate(order) {
  const time = orderTime(order);
  return /^\d{4}\.\d{2}\.\d{2}/.test(time) ? time.slice(0, 10).replaceAll('.', '-') : '';
}
function orderTimeSource(order) { return order.orderDateSource || order.orderAtSource || order.orderSource || order.timeSource || order.source || ''; }
function orderTimeLabel(order) { return String(orderTimeSource(order)).toLowerCase() === 'fbs.in_process_at' ? '平台接收时间（FBS）' : '下单时间'; }
function accrualDates(order) {
  if (order.accrualFrom) return { from: order.accrualFrom, to: order.accrualTo || order.accrualFrom };
  const dates = (order.entries || []).map(entry => String(entry.date || '').slice(0, 10)).filter(Boolean).sort();
  return { from: order.accrualFrom || dates[0] || '', to: order.accrualTo || dates.at(-1) || order.accrualFrom || '' };
}
function accrualTime(order) {
  const { from, to } = accrualDates(order);
  return from ? `${dateFormat(from)}${to && to !== from ? ` 至 ${dateFormat(to)}` : ''}` : '暂入账';
}
function validDateTime(value) { const time = Date.parse(value || ''); return Number.isFinite(time) ? time : null; }
const sortValues = {
  orders: {
    orderAt: order => {
      const stamp=order.orderAt||order.orderDate;
      return validDateTime(/^\d{4}-\d{2}-\d{2}$/.test(stamp||'') ? stamp+'T00:00:00'+(orderZone()==='Asia/Shanghai'?'+08:00':'+03:00') : stamp);
    },
    accrual: order => validDateTime(accrualDates(order).from),
    sales: order => notAccrued(order) ? null : order.sales,
    effectiveSales: order => order.operatingAmounts ? order.operatingAmounts.effectiveSales : order.ozonPricing?.sellerAmount,
    operatingIncome: order => order.operatingAmounts?.income,
    wbOrderAmount: order => order.wbOrderAmount ?? null,
    sellerAmount: order => order.ozonPricing?.sellerAmount ?? null,
    buyerAmount: order => order.ozonPricing?.buyerAmount ?? null,
    subsidyAmount: order => order.ozonPricing?.subsidyAmount ?? null,
    profit: order => orderProfitPresentation(order).value,
  },
  portfolio: {
    sales: shop => portfolioRowData(shop).amountAvailable ? shop.summary?.sales : null,
    expenses: shop => portfolioRowData(shop).amountAvailable ? shop.expenseSummary?.netExpenses : null,
    profit: shop => { const row = portfolioRowData(shop); return row.amountAvailable ? row.profit : null; },
  },
};
function sortedRows(rows, table) {
  const sort = sortState[table];
  if (!sort) return rows;
  const getValue = sortValues[table][sort.key];
  return rows.map(row => ({ row, value: getValue(row) })).sort((a, b) => {
    if (!numeric(a.value)) return numeric(b.value) ? 1 : 0;
    if (!numeric(b.value)) return -1;
    return sort.direction === 'ascending' ? a.value - b.value : b.value - a.value;
  }).map(item => item.row);
}
function sortHeader(table, key, label, { number = false, subtitle = '' } = {}) {
  const sort = sortState[table];
  const direction = sort?.key === key ? sort.direction : '';
  const next = direction === 'descending' ? '升序' : '降序';
  return `<th scope="col"${number ? ' class="num"' : ''}${direction ? ` aria-sort="${direction}"` : ''}><button type="button" class="sort-header${direction ? ' active' : ''}" data-sort-table="${table}" data-sort-key="${key}" title="按${label}${next}排序" aria-label="按${label}${next}排序">${label}${icon(direction === 'ascending' ? 'sortUp' : direction === 'descending' ? 'sortDown' : 'sort')}</button>${subtitle ? `<span class="cell-secondary">${subtitle}</span>` : ''}</th>`;
}
const unaccruedCount = report => report.summary?.notAccruedCount ?? (report.orders || []).filter(notAccrued).length;
const unaccruedNote = count => `暂入账 ${num(count)} 单，销售款待入账`;
function pendingSalesParts(data) {
  const parts = [['无流水',data?.noEntryOrderCount],['仅费用已入账',data?.feeOnlyPendingCount],['销售部分入账',data?.partialSalePendingCount]];
  return parts.every(([,value])=>Number.isInteger(value)) ? parts.map(([label,n])=>`${label} ${num(n)} 单`).join(' · ') : '';
}
function dateBasisDescription() { const zone=zoneName(orderZone());return state.dateBasis === 'order' ? `按下单日期（${zone}）选订单，汇总全部已同步入账；店铺费用按所选日期入账扣除，不分摊到单笔。` : `按平台财务入账日期筛选流水；订单时间为${zone}，入账仅提供日期。`; }
function localDate(date = new Date()) { return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-'); }
const DAY_MS = 86400000;
const RECENT_DAYS = [30, 90, 180, 365];
const PERIOD_PREFERENCE = 'ozon-ledger-report-period';
let appliedPeriod;
let periodEdited = false;
function recentPeriod(days, now = new Date(), timeZone='Europe/Moscow') {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en',{timeZone,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(now).map(({ type, value }) => [type, value]));
  const to = `${parts.year}-${parts.month}-${parts.day}`;
  return { from: new Date(Date.parse(`${to}T00:00:00Z`) - (days - 1) * DAY_MS).toISOString().slice(0, 10), to };
}
function yesterdayPeriod(now = new Date(), timeZone = periodZone()) {
  const date = recentPeriod(2, now, timeZone).from;
  return { from: date, to: date, yesterday: true };
}
function markPeriodPreset(root, from, to, timeZone=periodZone()) {
  root.setAttribute('aria-label',`最近账期（${zoneName(timeZone)}，含今日）`);
  root.title=`按${zoneName(timeZone)}计算，含今天`;
  $$('[data-days]', root).forEach(button => {
    const recent = recentPeriod(Number(button.dataset.days),new Date(),timeZone);
    button.setAttribute('aria-pressed', String(recent.from === from && recent.to === to));
  });
  $$('[data-yesterday]', root).forEach(button => {
    button.setAttribute('aria-pressed', String(from === to && to === yesterdayPeriod(new Date(),timeZone).to));
  });
}
function reportPeriod() { return appliedPeriod; }
function paintReportPeriod(firstOrderDate) {
  const { from, to, days } = reportPeriod();
  const note = $('#report-period-note');
  if (periodEdited) {
    const draftFrom = $('#from-date').value;
    note.textContent = `${draftFrom ? `待应用的起点：${draftFrom}。` : '日期待应用。'} 当前统计：${from} 至 ${to}。`;
    note.hidden = $('#period-toolbar').hidden;
    return;
  }
  const first = days && /^\d{4}-\d{2}-\d{2}$/.test(firstOrderDate || '') && firstOrderDate > from && firstOrderDate <= to ? firstOrderDate : from;
  $('#from-date').value = first;
  $('#to-date').value = to;
  note.textContent = first === from ? '' : `日期框显示首笔订单；实际统计从 ${from} 开始。`;
  note.hidden = first === from || $('#period-toolbar').hidden;
}
function setReportPeriod({ from, to, days, monthToDate, yesterday }) {
  appliedPeriod = { from, to, days, ...(monthToDate ? { monthToDate: true } : {}), ...(yesterday ? {yesterday:true} : {}) };
  periodEdited = false;
  paintReportPeriod();
}
function currentMonthPeriod(to = recentPeriod(1,new Date(),periodZone()).to) {
  return { from: `${to.slice(0, 7)}-01`, to, monthToDate: true };
}
function advanceRollingPeriod(now = new Date()) {
  const period = reportPeriod();
  if (periodEdited || !period || (!period.yesterday && !period.monthToDate && !RECENT_DAYS.includes(period.days))) return false;
  const recent = period.yesterday ? yesterdayPeriod(now) : recentPeriod(period.days || 1, now,periodZone());
  if (period.to === recent.to) return false;
  setReportPeriod(period.monthToDate ? currentMonthPeriod(recent.to) : { ...recent, days: period.days });
  markPeriodPreset($('#report-presets'), appliedPeriod.from, appliedPeriod.to);
  return true;
}
function savedReportPeriod() {
  try {
    const period = JSON.parse(localStorage.getItem(preferenceKey(PERIOD_PREFERENCE)));
    if (period?.yesterday === true) return yesterdayPeriod();
    if (RECENT_DAYS.includes(period?.days)) return { ...recentPeriod(period.days,new Date(),periodZone()), days: period.days };
    if (/^\d{4}-\d{2}-\d{2}$/.test(period?.from || '') && /^\d{4}-\d{2}-\d{2}$/.test(period?.to || '') && period.from <= period.to) return period;
  } catch {}
  return null;
}
function rememberReportPeriod(period) { try { localStorage.setItem(preferenceKey(PERIOD_PREFERENCE), JSON.stringify(period)); } catch {} }
function timeFormat(value) { if (!value) return '尚未同步'; const d = new Date(value); return Number.isNaN(+d) ? String(value) : d.toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' }); }
function intervalText(seconds){
  return seconds>=3600 && seconds%3600===0?seconds/3600+' 小时':Math.max(1,Math.ceil(seconds/60))+' 分钟';
}
function wbQuotaUntil(source){
  const until=Math.max(Date.parse(source?.retryAt)||0,Date.parse(source?.nextAllowedAt)||0);
  return until>Date.now()?new Date(until).toISOString():null;
}
function platformRetryNotice(settings = {}, message = '', platform = currentShop().platform, now = Date.now()) {
  const retry = Date.parse(settings.retryAt || '');
  if (platform !== 'wb' || !Number.isFinite(retry) || !(settings.errorCode === 'RATE_LIMIT' || settings.status === 'backoff' || /429|限流|请求过于频繁/.test(message))) return '';
  const deadline = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).format(new Date(retry));
  const minutes = Math.max(0, Math.ceil((retry - now) / 60000));
  const hours=Math.floor(minutes/60),rest=minutes%60;
  const remaining=minutes?'约 '+[hours?hours+' 小时':'',rest?rest+' 分钟':''].filter(Boolean).join(' ')+'后':'已到重试时间';
  const reason=/HTTP\s*429|\b429\b/i.test(message)?'WB 接口限流（HTTP 429）':'等待 WB 接口配额';
  return `${reason}。最早可重试：北京时间 ${deadline}（${remaining}）。`;
}
function params() { const { from, to } = reportPeriod(); return new URLSearchParams({ from, to, search: state.search, status: state.status, dateBasis: state.dateBasis, currency:'shop' }); }
function toast(message, error = false) { const el = $('#toast'); clearTimeout(state.toastTimer); el.textContent = message; el.className = `toast${error ? ' error' : ''}`; el.hidden = false; state.toastTimer = setTimeout(() => { el.hidden = true; }, error ? 7500 : 4000); }
function showError(message) { $('#global-error').textContent = message; $('#global-error').hidden = !message; }
async function api(path, method = 'GET', body, shopId = state.activeShopId, { signal } = {}) {
  const authRequest = path.startsWith('/api/auth/');
  const pricingRequest = path.startsWith('/api/pricing/');
  const epoch = authEpoch;
  if (!authRequest && !authState.user) throw new Error('请先登录账号。');
  if (!['GET', 'HEAD'].includes(method) && !pricingRequest && isReadOnly() && !/^\/api\/(?:auth\/|account(?:\/|$)|shops(?:\/|$))/.test(path)) throw new Error('当前正在只读查看子账号店铺，请切换到自己的店铺后修改。');
  const response = await fetch(path, { method, signal, credentials: 'same-origin', cache: 'no-store', headers: { 'X-Ozon-Local': '1', ...(!pricingRequest && !authRequest && shopId ? { 'X-Ledger-Shop': shopId } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const data = await response.json().catch(error => { if (signal?.aborted) throw error; return {}; });
  if (!authRequest && epoch !== authEpoch) throw new Error('登录账号已经切换，请重新打开页面。');
  if (response.status === 401 && !authRequest) { endSession('登录已过期，请重新登录。'); }
  if (!response.ok) throw new Error(data.error || `请求失败（HTTP ${response.status}）`);
  return data;
}
async function busy(button, task) { if (!button || button.disabled) return; button.disabled = true; try { return await task(); } catch (error) { toast(error.message, true); } finally { button.disabled = false; } }
const flagNames = {
  missing_cost: '缺少 SKU 进货成本，请在「SKU 成本」中补充。',
  cost_missing: '没有SKU成本，当前利润未扣该项成本。请在「SKU 成本」中补充。',
  missing_quantity: '平台未提供可确认的销售数量，暂不计算进货成本。',
  quantity_missing: '平台未提供可确认的销售数量，暂不计算进货成本。',
  missing_rate: '缺少人民币兑卢布核算汇率，请在「SKU 成本」中设置。',
  missing_exchange_rate: '缺少人民币兑卢布核算汇率，请在「SKU 成本」中设置。',
  exchange_rate_missing: '缺少人民币兑卢布核算汇率，请在「SKU 成本」中设置。',
  sku_missing: '销售流水缺少 SKU，无法匹配商品成本。',
  sale_outside_period: '本账期仅有费用或退款，缺少对应销售；不能视为订单完整利润。',
  breakdown_review: '平台总额与费用明细存在未解释差额，请核对原始账单后确认。',
  refund_review: '订单存在退款。进货成本不会自动冲回，请核实退货是否已入库。',
  missing_sale: '本账期仅有费用或调整，缺少对应销售；不能视为订单完整利润。',
  no_sale: '本账期仅有费用或调整，缺少对应销售；不能视为订单完整利润。',
  cross_period: '订单可能跨账期，当前仅反映所选期间的入账。',
  unallocated: '这笔流水未关联订单，计入店铺未分配收支。',
  unsupported_currency: '存在不支持的币种，暂不计入卢布利润。',
  not_accrued: '暂入账，平台尚无财务流水',
};
function flagText(flag) { if (typeof flag === 'object') return flag.message || flag.code || JSON.stringify(flag); const key = String(flag).split(':')[0]; return flagNames[key] || `需核实：${flag}`; }
const categoryNames = { sale: '销售入账', refund: '退款', commission: '平台佣金', logistics: '物流费用', other: '其他收支', settlement: '合同资金抵销' };
const statusNames = { ready: '已核算', pending: '待补数据', refund_review: '退款待核实', not_accrued: '暂入账' };
const statusTag = status => `<span class="tag ${esc(status || 'pending')}">${statusNames[status] || '待核实'}</span>`;
const needsRefundReview = order => !order.cancelledBeforeShipment && (order.status === 'refund_review' || order.flags?.some(flag => (typeof flag === 'object' && flag ? flag.code : flag) === 'refund_review'));
function yandexCashBasis(report = state.report) {
  return !!report && (report.platform === 'yandex' || report.orderFinanceSummary?.basis === 'activity-filtered-order-snapshot' || report === state.report && currentShop().platform === 'yandex');
}
function includesYandexCash(report) {
  return yandexCashBasis(report) || Boolean(report?.orderRefunds) || (report?.shops || []).some(shop => shop.platform === 'yandex' && (numeric(shop.summary?.provisionalProfit) || numeric(shop.summary?.profit)));
}
const orderCashBasis = order => !!order.financeSnapshot || yandexCashBasis();
const orderStatusTags = order => {
  const cancelled=order.cancelledBeforeShipment?'<span class="tag neutral">发货前取消</span> ':(order.cancelledOrder||order.orderStatus==='cancelled')?'<span class="tag pending">已取消</span> ':'';
  const restocked=order.restockCredits?.length?'<span class="tag neutral">已退回可售库存</span> ':'';
  const pendingSale = {no_entries:'暂入账 · 无流水',fees_only:'暂入账 · 仅费用已入账',partial_sale:'暂入账 · 销售部分入账'}[order.saleAccrualState];
  const status = pendingSale ? `<span class="tag not_accrued">${pendingSale}</span>` : orderCashBasis(order) && !notAccrued(order) && order.status === 'ready' ? '<span class="tag pending">已登记·待核</span>' : statusTag(notAccrued(order) ? 'not_accrued' : order.status);
  return `${cancelled}${restocked}${status}${needsRefundReview(order) && order.status !== 'refund_review' ? ` ${statusTag('refund_review')}` : ''}`;
};
function profitPresentation(report) {
  const summary = report.summary || {};
  if (yandexCashBasis(report)) {
    const value = numeric(summary.provisionalProfit) ? summary.provisionalProfit : null;
    const notes = ['仅含有日期的已登记付款、退款及平台净服务费，再减已填 SKU 成本；不是完整利润或银行结算金额。', '缺入账日的付款与 Market 非现金积分在订单快照单独核对，不重复加到此处。'];
    if (summary.missingCostSkuCount) notes.push(`${num(summary.missingCostSkuCount)} 个 SKU 未填成本，未扣该项。`);
    if (report.coverage?.complete === false) notes.push('所选日期覆盖不全，仅包含已同步记录。');
    return { value, estimated: true, formalComplete: false, label: '现金收支净额（非完整利润）', text: `现金收支净额 ${money(value, true)} · 完整利润待核`, detail: `<b>暂入账 ${num(unaccruedCount(report))} 单，尚无实际流水</b><br>${notes.map(esc).join('<br>')}` };
  }
  const incompleteCoverage = report.coverage?.complete === false;
  const formalAvailable = numeric(summary.profit);
  const missingCosts = Number(summary.missingCostSkuCount) || 0;
  const costIncomplete = !!report.expenseSummary?.costIncomplete;
  const formalComplete = formalAvailable && !incompleteCoverage && !summary.profitEstimated && !missingCosts && !costIncomplete;
  const useProvisional = !formalAvailable || incompleteCoverage;
  const value = useProvisional && numeric(summary.provisionalProfit) ? summary.provisionalProfit : formalAvailable ? summary.profit : null;
  const estimated = numeric(value) && !formalComplete;
  const notes = [];
  if (estimated) notes.push('暂估：包含全部已同步入账及已知花费，不排除仅有费用的订单');
  if (missingCosts) notes.push(`${num(missingCosts)} 个 SKU 没有成本，当前利润未扣该项成本`);
  if (costIncomplete && !missingCosts) notes.push('成本数据不完整，尚未扣齐无法确认的成本');
  if (incompleteCoverage) notes.push('所选日期覆盖不全，仅包含已同步数据');
  if (!formalComplete) notes.push(`正式利润尚未完整${summary.incompleteProfitCount ? ` · ${num(summary.incompleteProfitCount)} 项待核算` : ''}`);
  if (!numeric(value)) notes.unshift('暂无可计算利润的已同步入账');
  const profitRule = '销售额 − 退款 − 佣金 − 物流 − 其他费用 − 已填 SKU 成本；含所选日期店铺费用，合同资金抵销另列';
  return {
    value, estimated, formalComplete,
    label: estimated ? missingCosts ? '利润（暂估·缺SKU成本）' : '利润（暂估）' : numeric(value) && formalComplete ? '利润（已核算）' : '利润（待核算）',
    text: numeric(value) ? `${estimated ? '暂估利润' : '已核算利润'} ${money(value, true)}${estimated ? ' · 正式利润尚未完整' : ''}` : '利润：待核算',
    detail: `<b>${unaccruedNote(unaccruedCount(report))}</b><br>${notes.length ? `<span class="warning-text">${notes.map(esc).join('<br>')}</span><br>` : ''}${profitRule}`,
  };
}
function nonProductExpense(group,suffix='') {
  const split=group?.['nonProductExpenses'+suffix];
  if(split!==undefined)return numeric(split)?split:null;
  const total=group?.['netExpenses'+suffix],cost=group?.['knownCost'+suffix];
  return numeric(total)&&numeric(cost)?(Math.round(total*100)-Math.round(cost*100))/100:null;
}
function orderProfitFormula(group) {
  return `订单收入（含预估） ${money(group.sales,true)} − 订单支出（不含产品成本） ${money(nonProductExpense(group),true)} − 产品成本 ${money(group.knownCost,true)}`;
}
function forecastProfitPresentation(report, portfolio = false) {
  const dateBasis=trendReportPeriods.get(report)?.dateBasis ?? report.dateBasis ?? state.dateBasis;
  if (dateBasis !== 'order') return null;
  if (includesYandexCash(report)) {
    const totals=report.operatingForecast?.orderOnly;
    if(!totals)return null;
    return {label:totals.partialFeeOrderCount?'订单利润（费用待补）':'订单利润（经营参考）',value:totals.profit,cny:totals.profitCny,estimated:true,
      detail:`${orderProfitFormula(totals)}<br>可估 ${num(totals.availableOrderCount)} 单 · 待核 ${num(totals.unavailableOrderCount)} 单<br>${totals.excludedCancelledCount?`已排除取消 ${num(totals.excludedCancelledCount)} 单 · 实际净损益 ${money(totals.cancelledOrderNet,true)}<br>`:''}公共净费用 ${money(totals.storeNetExpense,true)} · 扣后店铺经营净额 ${money(totals.afterStoreProfit,true)}`};
  }
  const bridge=report.profitBridge;
  if (bridge) {
    const {total,booked,pending} = bridge;
    const notes=[orderProfitNotes(bridge),report.coverage?.complete===false?'所选日期覆盖不全':''].filter(Boolean).join('；');
    return {
      label: unmodeledSalesNote(bridge) ? '订单利润（可核算部分，整店待核）' : numeric(pending.profit) ? '订单利润（含暂入账预估）' : '已知订单利润',
      value: total.profit, cny: total.profitCny,
      estimated: numeric(pending.profit) || !!notes,
      detail: `${numeric(total.profit)?`${orderProfitFormula(total)}<br>已入账利润 ${money(booked.profit,true)} · 暂入账补估 ${money(pending.profit,true)}`:'暂无可核算的订单利润'}<br>${bridge.excludedCancelledCount?`已排除取消 ${num(bridge.excludedCancelledCount)} 单 · 实际净损益 ${money(bridge.cancelledOrderNet,true)}<br>`:''}店铺公共净费用 ${money(bridge.storeNetExpense,true)} · 扣后店铺利润 ${money(bridge.afterStoreProfit,true)}${notes?`<br><span class="warning-text">${esc(notes)}</span>`:''}`,
    };
  }
  const forecast = report.forecast;
  if (!numeric(forecast?.combinedProfit) || !numeric(forecast.pendingProfit)) return null;
  const actual = portfolio ? report.totals?.provisionalProfit : report.summary?.provisionalProfit;
  const actualMissingCosts = (portfolio ? report.totals : report.summary)?.missingCostSkuCount;
  const notes = [];
  if (forecast.missingOrderCount) notes.push(`${num(forecast.missingOrderCount)} 单缺数据，未估算`);
  if (forecast.excludedOrderCount) notes.push(`${num(forecast.excludedOrderCount)} 单取消或退货，未估算`);
  if (actualMissingCosts || forecast.missingCostSkuCount) notes.push('缺失 SKU 成本尚未扣除');
  if (report.coverage?.complete === false) notes.push('日期覆盖不全');
  return {
    label: '利润（含暂入账预估）', value: forecast.combinedProfit, estimated: true, cny: forecast.combinedProfitCny,
    detail: `<b>已同步利润 ${money(actual, true)}</b><br><b>暂入账预估 ${money(forecast.pendingProfit, true)} · ${num(forecast.estimatedOrderCount)} 单</b><br><span class="warning-text">${notes.length ? `${notes.map(esc).join('；')}。` : ''}预估以最终入账为准。</span>`,
  };
}
function missingOrderCost(order) {
  if (order.cancelledBeforeShipment) return false;
  return Boolean(order.missingCostSkus?.length || hasFlag(order, 'cost_missing') || orderEstimate(order)?.missingCostSkuCount || order.registeredSkuCost?.missingSkus?.length);
}
function orderCostDisplay(order, symbol = false) {
  if (order.cancelledBeforeShipment) return shopMoney(0, symbol);
  const estimate = orderEstimate(order);
  const missing = missingOrderCost(order);
  let amount = order.cost;
  let note = '';
  if (!numeric(amount) && estimate?.available && numeric(estimate.knownCost)) {
    amount = estimate.knownCost;
    note = '预估已计';
  } else if (!numeric(amount) && order.registeredSkuCost) {
    amount = order.registeredSkuCost.amount;
    note = '按订单数量';
  }
  if (missing) {
    const missingSkus = new Set([...(order.missingCostSkus || []), ...(estimate?.missingCostSkus || []), ...(order.registeredSkuCost?.missingSkus || [])]);
    const products = order.platformProducts?.length ? order.platformProducts : order.items || [];
    const hasKnown = numeric(amount) && (amount > 0 || products.some(product => product.sku && !missingSkus.has(product.sku)) && missingSkus.size > 0);
    if (!hasKnown) return order.registeredSkuCost?.hasPrice ? '已填部分 · 待补数量' : '未填';
    return `已填部分 ${shopMoney(amount, symbol)}${note ? `<span class="cell-secondary">${note}</span>` : ''}`;
  }
  if (numeric(amount)) return `${shopMoney(amount, symbol)}${note ? `<span class="cell-secondary">${note}</span>` : ''}`;
  if (order.registeredSkuCost?.hasPrice) return '已填 · 待补数量';
  return hasFlag(order, 'sale_outside_period') || notAccrued(order) ? '待销售入账' : '待补数据';
}
function orderProfitPresentation(order) {
  const operating=order.operatingAmounts;
  if(operating && !operating.excluded && (state.report?.dateBasis??state.dateBasis)==='order'){
    const estimated=orderEstimate(order)?.available || order.profitEstimated;
    const partial=operating.profitPartial;
    const available=numeric(operating.profit);
    return {value:operating.profit,label:partial?(available?'已知小计 · 待核':'利润待核'):available?(estimated?'含预估':'已入账'):'利润待核',
      style:partial||!available?'pending':estimated?'estimated':'neutral'};
  }
  const booked = numeric(order.profit) && (!notAccrued(order) || order.restockCredits?.length);
  const cashBasis = orderCashBasis(order);
  const estimate = orderEstimate(order);
  if(estimate?.knownExpenseReference && !estimate.available)return {value:estimate.knownExpenseReference.profit,label:'已知收支小计 · 费用待补',title:'按下单日计入，已扣已知费用和货物成本',style:'pending'};
  if (estimate?.available && !estimate.excluded && numeric(estimate.profit) && (!booked || (!order.cancelledBeforeShipment && !order.restockCredits?.length))) {
    return {value: estimate.profit, label: cashBasis ? '预估收支参考净额' : estimate.partialSale ? '部分入账 · 整单预估' : order.saleAccrualState==='fees_only' ? '仅费用入账 · 整单预估' : '暂入账预估',
      title: cashBasis ? '按订单商品金额及预计平台支出核算' : '已计入预计利润，销售入账后按实际流水核算', style: 'estimated'};
  }
  if (estimate?.partialSale) return {value:booked ? order.profit : null,label:'部分入账 · 其余待核',style:'pending'};
  if (cashBasis) {
    return {value: booked ? order.profit : null, label: booked ? '现金差额' : '待核',
      title: '已登记收支减已填成本，完整利润待核', style: 'pending'};
  }
  if (booked && order.profitEstimated) return {value: order.profit, label: '暂估', title: '当前利润仅扣除了已填 SKU 成本', style: 'estimated'};
  if (booked) return {value: order.profit, label: '已入账', style: 'neutral'};
  if (currentShop().platform === 'wb' && estimate && !estimate.excluded) {
    const reasons = [];
    if (estimate.missingPrice) reasons.push('订单价待核');
    if (estimate.missingQuantity) reasons.push('SKU 或数量待核');
    if (estimate.fulfillmentConflict) reasons.push('履约方式待核');
    else if (estimate.missingFee) reasons.push('平台费用待估');
    if (estimate.breakdownReview) reasons.push('费用项目待核');
    if (reasons.length) return {value:null, label:reasons.join(' · '), style:'pending'};
  }
  return {value: null, label: estimate ? (estimate.excluded ? '不作预估' : '预估待补数据') : '', style: 'pending'};
}
function orderProfitDisplay(profit, symbol = false) {
  const badge = profit.label ? ` <span class="tag ${profit.style}"${profit.title ? ` title="${profit.title}"` : ''}>${profit.label}</span>` : '';
  return shopMoney(profit.value, symbol) + badge;
}
function orderFinanceSnapshotView(snapshot, detail = false) {
  if (!snapshot) return '';
  const fields = [['买家付款', 'cashRevenue'], ['买家退款（原始负数）', 'refunds'], ['已记 Market 积分（非现金）', 'creditedPoints'], ['待记 Market 积分（非现金）', 'pendingPoints'], ['平台净服务费（已扣优惠 / 积分）', 'netServiceFees'], ['已填货物成本', 'knownCost']];
  const notes = [];
  if (snapshot.unknownDateCount) notes.push(`${num(snapshot.unknownDateCount)} 条付款 / 退款缺入账日期，仅保留在快照，未写入日期流水。`);
  if (snapshot.unknownPointsCount) notes.push(`${num(snapshot.unknownPointsCount)} 条积分状态未确认，需继续核对。`);
  if (snapshot.missingOrderCount) notes.push(`${num(snapshot.missingOrderCount)} 个订单尚无可用财务快照。`);
  if (snapshot.missingCostSkuCount) notes.push(`${num(snapshot.missingCostSkuCount)} 个 SKU 未填成本，未扣该项。`);
  if (snapshot.missingFeeCount) notes.push(`${num(snapshot.missingFeeCount)} 个订单缺净服务费，未计算合计现金核对差额。`);
  if (snapshot.incompleteQuantity || snapshot.incompleteQuantityCount) notes.push('部分商品缺可靠数量，未扣该部分成本。');
  if (snapshot.coverageRangeComplete === false) notes.push('快照活动范围未完整覆盖所选日期。');
  const ranges = snapshot.sourceRanges?.length ? snapshot.sourceRanges : [{ from: snapshot.sourceFrom, to: snapshot.sourceTo }];
  const rangesText = ranges.filter(range => range.from && range.to).map(range => `${range.from} 至 ${range.to}`).join('；');
  const firstObserved = snapshot.minObservedAt || snapshot.observedAt;
  const lastObserved = snapshot.maxObservedAt || snapshot.observedAt;
  const observedLabel = firstObserved && lastObserved && firstObserved !== lastObserved ? `${timeFormat(firstObserved)} 至 ${timeFormat(lastObserved)}` : firstObserved || lastObserved ? timeFormat(firstObserved || lastObserved) : '来源未提供';
  const warnings = [...new Set([...(snapshot.warnings || []).map(item => typeof item === 'string' ? item : item.message || ''), ...notes].filter(Boolean))];
  const components = (snapshot.serviceComponents || []).filter(item => item.amount !== null && item.amount !== '' && Number.isFinite(Number(item.amount)));
  return `<section class="panel finance-snapshot${detail ? ' detail-finance-snapshot' : ''}"><div class="panel-head"><div class="panel-title"><h2>Yandex 订单经营核对快照</h2><p>${detail ? '当前订单' : `${num(snapshot.orderCount)} 个已取得快照的订单`} · ${esc(rangesText || '来源活动范围未提供')}</p><p>快照取得时间（北京时间）：${esc(observedLabel)}</p></div><span class="tag pending">完整利润待核</span></div><div class="notice info snapshot-notice"><span>这是按报告活动范围取得的订单累计快照，不等同于所选期间的现金结算。积分为非现金权益；净服务费已可能抵扣积分，不能把积分再次加回利润。快照与实际流水分别展示，不相加。优先采用覆盖所选范围的报告快照，因此可能早于最近一次自动同步；以显示的取得时间为准。</span></div><dl class="snapshot-values">${fields.map(([label, key]) => `<div><dt>${label}</dt><dd>${money(snapshot[key], true)}</dd><small>${currencyMoney(snapshot[`${key}Cny`], 'CNY')}</small></div>`).join('')}</dl><div class="snapshot-arithmetic"><span>现金核对差额 <small>付款 + 退款 − 净服务费 − 已填成本；仅作算术核对</small></span><strong>${money(snapshot.cashNetAfterFees, true)}<small>${currencyMoney(snapshot.cashNetAfterFeesCny, 'CNY')}</small></strong></div>${components.length ? `<details class="report-notes snapshot-notes"><summary>订单平台净费用明细（${num(components.length)} 项）</summary><ul>${components.map(item => `<li>${esc(item.label || item.key)}：${money(Number(item.amount), true)}</li>`).join('')}</ul></details>` : ''}${warnings.length ? `<details class="report-notes snapshot-notes" open><summary>快照范围与待核事项</summary><ul>${warnings.map(note => `<li>${esc(note)}</li>`).join('')}</ul></details>` : ''}<p class="snapshot-footer">订单经营利润：待核。待补齐积分冲抵、日期及其他缺失数据后，才能确认完整利润。</p></section>`;
}

function paymentRegisterView(register) {
  if (!register) return '';
  const names={settled:'已结算参考',pending:'待结算参考',cancelled:'取消不执行（排除）',unknown:'状态待核（排除）',balanceNotice:'积分与促销余额提示'};
  const pending=(register.states||[]).find(item=>item.state==='pending');
  const excluded=register.excluded||{};
  const amountEvidence = [
    register.missingAmountRows ? `有 ${num(register.missingAmountRows)} 条交易缺少金额，合计仅含已有金额的记录。` : '',
    register.buyerCurrencyOnlyRows ? `有 ${num(register.buyerCurrencyOnlyRows)} 条仅提供买家币种金额，卖家结算原币金额待核。` : '',
  ].join('');
  return `<section class="panel finance-snapshot"><div class="panel-head"><div class="panel-title"><h2>Yandex 付款与退款状态</h2><p>${register.dateBasis==='order'?'按已同步订单的下单日期':'按平台交易日期（不是银行打款日）'} · ${num(register.rowCount)} 条 · ${nativeLedger()?'CNY':'RUB / CNY'}</p></div><span class="tag pending">独立核对</span></div><div class="notice info snapshot-notice"><span>待结算销售 ${money(pending?.buyerPayments,true)}，待扣退款 ${money(pending?.refunds,true)}，货款待结算净额 ${money(pending?.buyerNet,true)}（${currencyMoney(pending?.buyerNetCny,'CNY')}）。此货款净额仅为待收买家付款减待扣买家退款，未扣平台费用与货物成本，不代表利润，未再次加到上方已登记收支或趋势。取消不执行及未知状态不计为有效收入、退款。${amountEvidence}${excluded.missingOrderDate||excluded.missingTransactionDate?` 缺下单日期 ${num(excluded.missingOrderDate)} 条，缺交易日期 ${num(excluded.missingTransactionDate)} 条；未强行分配到本日期范围。`:''}${!register.storedRowCount?' 尚无已保存的付款状态记录，请同步相应日期的财务报告。':''}</span></div><div class="table-scroll"><table><thead><tr><th>状态</th><th>条数</th><th>买家付款 ${ledgerUnit()}</th><th>退款 ${ledgerUnit()}</th><th>其他原符号 ${ledgerUnit()}</th><th>参考净额 ${ledgerUnit()}</th><th>参考净额 CNY</th></tr></thead><tbody>${(register.states||[]).map(item=>`<tr><td>${esc(names[item.state]||item.state)}</td><td>${num(item.rowCount)}</td><td>${money(item.buyerPayments,true)}</td><td>${money(item.refunds,true)}</td><td>${money(item.other,true)}</td><td>${money(item.net,true)}</td><td>${currencyMoney(item.netCny,'CNY')}</td></tr>`).join('')}</tbody></table></div>${register.groups?.length?`<details class="report-notes snapshot-notes"><summary>展开平台原始状态与金额（${num(register.groups.length)} 组）</summary><div class="table-scroll"><table><thead><tr><th>参考分类</th><th>平台来源</th><th>平台状态原文</th><th>条数</th><th>金额 ${ledgerUnit()}（原符号）</th><th>CNY</th></tr></thead><tbody>${register.groups.map(item=>`<tr><td>${esc(names[item.state]||item.state)}</td><td>${esc(item.transactionSource)}</td><td>${esc(item.paymentStatus||'未提供')}</td><td>${num(item.rowCount)}</td><td>${money(item.net,true)}</td><td>${currencyMoney(item.netCny,'CNY')}</td></tr>`).join('')}</tbody></table></div></details>`:''}<p class="snapshot-footer">状态以最近取得的官方付款报告为准；已结算状态还要求平台提供打款日期。${register.latestObservedAt?`读取时间：${esc(new Date(register.latestObservedAt).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'}))}（北京时间）。`:''}逐条交易、打款日期和原始状态可在导出的「Yandex付款退款状态」表核对。</p></section>`;
}
function platformQuantity(order, item) {
  const source = Object.hasOwn(item, 'quantitySource') ? item.quantitySource : notAccrued(order) ? 'posting' : (order.entries || []).find(entry => entry.category === 'sale' && (item.sku ? entry.sku === item.sku : item.offerId && entry.offerId === item.offerId) && entry.quantitySource)?.quantitySource;
  if (!Number.isSafeInteger(item.quantity) || item.quantity <= 0 || source === 'manual') return '待平台补全';
  const label = source === 'finance' ? '财务 API' : source === 'posting' || String(source || '').startsWith('posting') ? '订单 API' : '平台 API';
  return `${num(item.quantity)} 件 · ${label}`;
}

async function refreshState({ render = true } = {}) {
  const sequence = ++state.stateSequence;
  const data = await api('/api/state');
  if (sequence !== state.stateSequence) return state.data;
  state.data = data;
  state.activeShopId = data.shop?.id || data.activeShopId || state.activeShopId;
  if (Array.isArray(data.shops)) state.shops = data.shops;
  advanceRollingPeriod();
  renderShell();
  if (render) await loadReport();
  return state.data;
}
async function loadShops() {
  const result = await api('/api/shops');
  state.shops = result.shops || [];
  if (!state.activeShopId) state.activeShopId = result.activeShopId || '';
  renderShell();
}
async function selectShop(id, nextView) {
  if (!id || state.switchingShop) return;
  if (id === state.activeShopId) { if (nextView) setView(nextView); return; }
  cancelReportLoad();
  cancelFeeRequest();costImportSequence++;costImport=null;
  for(const id of ['#expense-dialog','#cost-import-dialog'])if($(id).open)$(id).close();
  state.switchingShop = true;
  cancelLiveCheck(); liveOrders.error = '';
  $('#shop-switcher').disabled = true;
  $('#view-content').inert = true;
  $('.heading-actions').inert = true;
  state.stateSequence++; state.reportSequence++;
  $('#view-content').innerHTML = '<div class="loading-card">正在切换店铺账本…</div>';
  $('#nav-order-count').textContent = '';
  clearInterval(state.poll); clearInterval(state.orderPoll); state.poll = null; state.orderPoll = null;
  try {
    await api('/api/shops/select', 'POST', { id });
    state.activeShopId = id;
    state.data = null;
    state.stateSequence++; state.reportSequence++;
    state.report = null; state.portfolio = null; state.search = ''; state.status = ''; state.costsSearch = ''; state.orderPage = 1; state.postingLookup = null; state.reportFilterKey = '';
    missingCosts = null;
    paintReportPeriod();
    showError('');
    await refreshState({ render: false });
    if (!state.shops.length) await loadShops();
    for (const dialog of $$('dialog[open]')) dialog.close();
    if (nextView || state.view === 'portfolio') setView(nextView || 'overview');
    else if (['overview', 'orders'].includes(state.view)) await loadReport();
    else { renderView(); if (state.view === 'costs') void loadMissingCosts(); if (state.view === 'pricing') void loadPricingPlans(); }
    toast(`已切换到 ${shopName()}。`);
  } catch (error) {
    if (state.activeShopId !== id) { renderShell(); renderView(); }
    throw error;
  } finally {
    state.switchingShop = false; $('#shop-switcher').disabled = false;
    $('#view-content').inert = false; $('.heading-actions').inert = false;
    renderShell(); void checkLiveOrders();
  }
}
function discardMismatchedReport(view, filterKey) {
  if (!['overview','orders','portfolio'].includes(view)) return;
  const portfolio = view === 'portfolio';
  const sameScope = portfolio ? state.portfolio && trendReportPeriods.get(state.portfolio)?.filterKey === filterKey
    : state.report && state.reportFilterKey === filterKey;
  if (sameScope) return;
  if (portfolio) state.portfolio = null;
  else {
    state.report = null; state.reportFilterKey = ''; state.postingLookup = null;
    $('#nav-order-count').textContent = '';
  }
  $('#view-content').innerHTML = portfolio ? portfolioSelectorView() : '';
  if (portfolio) bindPortfolioSelection();
  return true;
}
function reportLoadNotice(request, error = '') {
  const panel = $('#report-load-status');
  if (!panel) return;
  panel.hidden = !request && !error;
  panel.classList.toggle('error', !!error);
  $('#view-content').setAttribute('aria-busy', String(!!request));
  if (panel.hidden) { panel.innerHTML = ''; return; }
  const seconds = request ? Math.floor((Date.now() - request.startedAt) / 1000) : 0;
  const retained = state.view === 'portfolio' ? state.portfolio : state.report;
  const resultNote = retained ? '当前显示相同筛选条件下上次读取的结果。' : '';
  panel.innerHTML = error ? `<span>${esc(error)} ${resultNote || '当前筛选条件的报表尚未取得。'}</span><button class="btn small" data-action="retry-report">重新读取</button>` : `<span>正在读取 ${esc(request.from)} 至 ${esc(request.to)} 的已保存账本${seconds ? ` · 已等待 ${seconds} 秒` : ''}。${resultNote}</span><button class="btn small" data-action="cancel-report">取消等待</button>`;
}
function cancelReportLoad() {
  cancelOrderDetailLoad();
  const request = reportLoad.request;
  reportLoad.request = null;
  if (request) { request.controller.abort(); clearTimeout(request.timeout); clearInterval(request.tick); }
  liveReportController?.abort(); liveReportController = null;
  reportLoadNotice(null);
}
function loadReport() {
  const { from, to } = reportPeriod(), view = state.view, dateBasis = state.dateBasis, shopId = state.activeShopId, mode = state.data?.mode;
  const query = view === 'portfolio' ? portfolioParams({ from, to, dateBasis }).toString() : params().toString();
  const key = `${authEpoch}|${shopId}|${mode || ''}|${view}|${query}`;
  if (reportLoad.request?.key === key) return reportLoad.request.promise;
  cancelReportLoad();
  const filterKey = `${shopId}|${mode || ''}|${query}`;
  discardMismatchedReport(view, filterKey);
  const sequence = ++state.reportSequence, controller = new AbortController();
  const request = { key, from, to, controller, startedAt: Date.now(), timedOut: false };
  reportLoad.request = request;
  markPeriodPreset($('#report-presets'), from, to);
  reportLoadNotice(request);
  request.tick = setInterval(() => { if (reportLoad.request === request) reportLoadNotice(request); }, 1000);
  request.timeout = setTimeout(() => { request.timedOut = true; controller.abort(); }, REPORT_TIMEOUT_MS);
  request.promise = (async () => {
    try {
      const report = await api(`/api/${view === 'portfolio' ? 'portfolio' : 'report'}?${query}${view === 'portfolio' ? '' : '&detail=summary'}`, 'GET', undefined, shopId, { signal: controller.signal });
      if (controller.signal.aborted || sequence !== state.reportSequence || reportLoad.request !== request || view !== state.view || shopId !== state.activeShopId) return;
      trendReportPeriods.set(report, { from, to, dateBasis, shopId, mode, filterKey });
      if (view === 'portfolio') {
        state.portfolio = report;
        if (report.revision !== undefined) liveOrders.revisions.set(liveScopeKey(), String(report.revision));
      } else {
        if (state.reportFilterKey !== filterKey) state.orderPage = 1;
        state.reportFilterKey = filterKey; state.report = report;
        liveOrders.revisions.set(liveScopeKey(), String(state.data?.revision ?? ''));
        liveOrders.pending.delete(liveScopeKey());
      }
      paintReportPeriod(report.firstOrderDate); renderView();
      if (view !== 'portfolio') void lookupPostingForEmptyResult();
    } catch (error) {
      if (reportLoad.request !== request || controller.signal.aborted && !request.timedOut) return;
      const message = request.timedOut ? '读取报表超过 60 秒，已停止等待。可重试或先选择较短日期。' : error.message;
      request.error = message;
      throw new Error(message);
    } finally {
      clearTimeout(request.timeout); clearInterval(request.tick);
      if (reportLoad.request === request) { reportLoad.request = null; reportLoadNotice(null, request.error); }
    }
  })();
  return request.promise;
}
function postingLookupKey() { return `${state.reportFilterKey}|${state.data?.entryCount || 0}|${state.data?.orderCount || 0}|${state.data?.lastSync?.at || ''}|${state.data?.lastOrderSync?.at || state.data?.orderLastSync?.at || ''}`; }
function needsPostingLookup() {
  const term=String(state.search||'').trim();
  const identifier=currentShop().platform==='wb'?/^[a-z0-9][a-z0-9._-]{0,127}$/i:/^\d+-\d+(?:-\d+)?$/;
  return state.view==='orders' && state.report && !(state.report.orders||[]).length && identifier.test(term);
}
async function lookupPostingForEmptyResult({background = false} = {}) {
  if (!needsPostingLookup()) return;
  const key = postingLookupKey();
  if (state.postingLookup?.key === key) return;
  const lookup = { key, loading: true, result: null, error: '' };
  state.postingLookup = lookup;
  renderView({background});
  try { lookup.result = await api(`/api/posting-lookup?${new URLSearchParams({ postingNumber: state.search })}`); }
  catch (error) { lookup.error = error.message; }
  lookup.loading = false;
  if (state.postingLookup === lookup && postingLookupKey() === key && needsPostingLookup()) renderView({background});
}
function emptyPostingLookup() {
  if (!needsPostingLookup()) return '';
  const lookup = state.postingLookup?.key === postingLookupKey() ? state.postingLookup : null;
  if (!lookup || lookup.loading) return '<div class="notice info posting-lookup" role="status">正在检查该货件的已同步订单及财务记录…</div>';
  const scope = state.dateBasis === 'order' ? '仅搜索已同步订单及财务记录；缺少下单日期时，请点击「更新订单时间」。' : '仅搜索已同步财务记录；尚无财务流水的订单在入账模式中不显示，可切换按下单时间查看。';
  if (lookup.error) return `<div class="notice warning posting-lookup">${esc(lookup.error)}<br>${scope}</div>`;
  const result = lookup.result;
  if (!result?.found) return `<div class="notice info posting-lookup">未找到该货件的已同步记录。${scope}</div>`;
  const from = state.dateBasis === 'order' ? displayedOrderDate(result) : result.accrualFrom || result.from;
  const to = state.dateBasis === 'order' ? from : result.accrualTo || result.to || from;
  const accrual = accrualTime({ accrualFrom: result.accrualFrom || result.from, accrualTo: result.accrualTo || result.to });
  const period = reportPeriod();
  const covered = from && from >= period.from && to <= period.to;
  const explanation = !from ? state.dateBasis === 'order' ? '缺少下单日期，请更新订单时间后按下单模式查看。' : '暂入账，平台尚无财务流水；请切换按下单时间查看。' : covered ? '当前日期已覆盖，请清除状态筛选后查看。' : `当前日期未覆盖该货件的${state.dateBasis === 'order' ? '下单' : '入账'}时间。`;
  return `<div class="notice info posting-lookup"><span><strong>已找到货件 ${esc(orderNumberLabel(result))}</strong><br>${esc(orderTimeLabel(result))}：${esc(orderTime(result))} · 入账时间：${esc(accrual)}${result.deliverySchema ? `<br>履约方式 ${esc(result.deliverySchema)}` : ''}<br>${explanation}</span>${from ? `<button class="btn small" data-action="posting-period">切到该${state.dateBasis === 'order' ? '下单' : '入账'}期</button>` : state.dateBasis === 'order' ? '<button class="btn small" data-action="update-orders">更新订单时间</button>' : '<button class="btn small" data-action="switch-order-basis">按下单时间查看</button>'}</div>`;
}
function renderFreshness() {
  const data = state.data;
  const label = $('#freshness');
  if (state.view === 'portfolio') { label.textContent = ''; return; }
  if (data.mode === 'demo') { label.textContent = data.lastSync?.at ? `演示数据 · ${timeFormat(data.lastSync.at)}` : '演示数据 · 非真实经营记录'; return; }
  label.textContent = `最近订单同步 ${timeFormat(data.lastOrderSync?.at)} · 最近财务同步 ${timeFormat(data.lastSync?.at)}`;
}
function renderShell() {
  const data = state.data;
  if (!authState.user) return;
  if (state.view === 'pricing') {
    $('#account-identity').textContent = authState.user.displayName || authState.user.username;
    $('#source-badge').textContent = '账号定价';
    $('#shop-label').textContent = '我的定价方案';
    $('#shop-switcher').hidden = true;
    $('.heading-actions').hidden = true;
    $('#data-notice').innerHTML = '';
    $('#freshness').textContent = '';
    for (const id of ['#sync-status','#order-sync-status','#order-live-panel']) { const el=$(id); if(el)el.hidden=true; }
    return;
  }
  $('#shop-switcher').hidden = false;
  if (!data) return;
  $('#account-identity').textContent = `${authState.user.displayName || authState.user.username} · ${authState.user.role === 'parent' ? '父账号' : '子账号'}`;
  const mode = data.mode || 'empty';
  $('#source-badge').className = `source-badge ${state.view === 'portfolio' ? 'portfolio' : mode}`;
  $('#source-badge').textContent = state.view === 'portfolio' ? '跨店汇总' : mode === 'demo' ? '演示数据' : mode === 'live' ? '真实账本' : data.connected ? 'API 已配置' : '尚未连接';
  $('#shop-label').textContent = shopName();
  const shops = state.shops.length ? state.shops : [currentShop()];
  $('#shop-switcher').innerHTML = shops.map(shop => `<option value="${esc(shop.id || '')}" ${shop.id === state.activeShopId ? 'selected' : ''}>${esc(shopPlatformName(shop))} · ${esc(shop.name)}${shop.ownerName ? ` · ${esc(shop.ownerName)}` : ''}${shop.readOnly ? '（只读）' : ''}</option>`).join('');
  $('#shop-switcher').title = `当前账本：${shopName()}`;
  $('#shop-switcher').disabled = state.switchingShop;
  $('#sync-dialog-title').textContent = `同步 ${shopPlatformName(currentShop())} 财务数据`;
  $('.heading-actions').hidden = ['portfolio', 'pricing', 'account', 'rankings'].includes(state.view) || isReadOnly();
  $('#backup-btn').title = `导出 ${shopName()} 的数据备份`;
  $('#export-btn').title = state.view === 'portfolio' ? '导出所选店铺汇总 CSV' : `导出 ${shopName()} 的订单报表`;
  renderFreshness();
  $('#data-notice').innerHTML = mode === 'demo' && !['portfolio','rankings'].includes(state.view) ? `<div class="notice warning">${icon('alert')}<span><strong>你正在查看演示账本。</strong> 所有订单和金额均为模拟数据，不能用于实际经营决策。</span><button class="text-button" data-action="exit-demo">退出演示 →</button></div>` : '';
  if (data.credentialError) $('#data-notice').insertAdjacentHTML('beforeend', `<div class="notice error">${icon('key')}<span>无法读取已保存的 API 密钥：${esc(data.credentialError)}</span><button class="text-button" data-action="connect">重新设置 →</button></div>`);
  if (isReadOnly() && !['account', 'portfolio'].includes(state.view)) $('#data-notice').insertAdjacentHTML('afterbegin', `<div class="notice info">${icon('shield')}<span>正在查看 ${esc(data.access?.ownerName || shops.find(shop => shop.id === state.activeShopId)?.ownerName || '子账号')} 的店铺。只读查看；连接、同步和成本由该子账号维护。</span></div>`);
  renderSyncProgress();
  $('#date-basis').value = state.dateBasis;
  const currencyLabel=$('.currency-label');
  if(currencyLabel)currencyLabel.textContent=yuanShop()?'经营概览及订单 · 人民币 CNY ¥':state.view==='portfolio'?'汇总 · RUB / CNY':'账本币种 · RUB ₽';
  $('#date-basis-note').textContent = state.view==='portfolio'?'多店金额以 RUB 汇总，人民币按各店汇率分别折算。'
    : `${shopName()} · ${dateBasisDescription()} · ${yuanShop()?'经营指标以人民币显示。人民币流水按原额计入，卢布记录按留存汇率折算，无历史汇率的旧记录按店铺汇率估算。':'经营指标以卢布显示。'}`;
  paintIcons();
  renderLiveOrders();
}
function renderSyncProgress() {
  const data = state.data;
  const sync = data.sync || {};
  const syncStatus = $('#sync-status');
  if (sync.running) {
    const progress = typeof sync.progress === 'object' ? Number(sync.progress.current) / Number(sync.progress.total) * 100 : Number(sync.progress);
    syncStatus.innerHTML = `${Number.isFinite(progress) ? `<progress max="100" value="${Math.max(0, Math.min(100, progress))}"></progress>` : ''}<span>${esc(shopName())} · ${esc(sync.message || '正在从平台同步财务流水…')}</span>`;
    syncStatus.hidden = false;
    $('#sync-open-btn').disabled = true;
    if (sync.source !== 'automatic') startPolling();
  } else {
    syncStatus.hidden = !sync.error;
    if (sync.error) syncStatus.innerHTML = `<span class="negative">同步未完成：${esc(sync.error)}</span>`;
    $('#sync-open-btn').disabled = false;
  }
  const orderSync = data.orderSync || {};
  const orderSyncStatus = $('#order-sync-status');
  if (orderSync.running) {
    const progress = typeof orderSync.progress === 'object' ? Number(orderSync.progress.current) / Number(orderSync.progress.total) * 100 : Number(orderSync.progress);
    orderSyncStatus.innerHTML = `${Number.isFinite(progress) ? `<progress max="100" value="${Math.max(0, Math.min(100, progress))}"></progress>` : ''}<span>${esc(shopName())} · ${esc(orderSync.message || '正在读取订单及下单时间…')}</span>`;
    orderSyncStatus.hidden = false;
    if (orderSync.source !== 'automatic') startOrderPolling();
  } else {
    orderSyncStatus.hidden = !orderSync.error;
    if (orderSync.error) orderSyncStatus.innerHTML = `<span class="negative">订单时间更新未完成：${esc(orderSync.error)}</span>`;
  }
  $('#order-sync-btn').disabled = !!(isReadOnly() || currentShop().platform!=='wb'&&(sync.running || orderSync.running));
  $('#sync-open-btn').disabled = !!(sync.running || orderSync.running || isReadOnly());
}
const viewMeta = {
  portfolio: ['店铺汇总', '选择店铺，按同一账期汇总经营数据。'],
  overview: ['经营概览', '按账期查看订单利润与店铺公共费用。'],
  orders: ['订单明细', '逐单核对收款、退款、费用和商品成本。'],
  costs: ['SKU 成本', '维护每件商品的进货成本、生效日期和核算汇率。'],
  pricing: ['上架定价', '用每件目标利润倒推最低成交价和建议上架价。'],
  settings: ['店铺管理与连接', 'Ozon、Wildberries 与 Yandex Market'],
  account: ['账号与子账号', '管理账号、邀请子账号并设置日报。'],
  rankings: ['经营排名', '查看平台官方名次与经营数据排名的每日变化。'],
};
function setView(view) {
  if (!viewMeta[view] || !authState.user) return;
  if (view === 'overview' && (state.search || state.status)) {
    state.search = ''; state.status = ''; state.orderPage = 1;
    state.report = null; state.reportFilterKey = ''; state.postingLookup = null;
  }
  closeMobileNavigation();
  if (state.view === 'account' && view !== 'account') clearWecomPanel();
  if (state.view === 'rankings' && view !== 'rankings') { rankingMount++; rankingView?.reset(); }
  if (state.view === 'orders' && view !== 'orders') { reconciliationMount++; reconciliationView?.reset(); }
  if (state.view !== view && (state.view === 'portfolio' || view === 'portfolio')) paintReportPeriod();
  state.view = view;
  advanceRollingPeriod();
  cancelLiveCheck();
  cancelReportLoad();
  state.reportSequence++;
  location.hash = view;
  const [label, description] = viewMeta[view];
  $('#breadcrumb-view').textContent = label;
  $('#page-title').textContent = label;
  $('#page-description').textContent = description;
  $('#period-toolbar').hidden = !['overview', 'orders', 'portfolio'].includes(view);
  $('#report-period-note').hidden = $('#period-toolbar').hidden || !$('#report-period-note').textContent;
  $$('.nav-item').forEach(el => { el.classList.toggle('active', el.dataset.view === view); el.setAttribute('aria-current', el.dataset.view === view ? 'page' : 'false'); });
  renderShell(); renderView();
  queueMicrotask(() => void checkLiveOrders());
  if (['overview', 'orders', 'portfolio'].includes(view)) return loadReport().catch(error => showError(error.message));
  if (view === 'costs') return loadMissingCosts();
  if (view === 'pricing') return loadPricingPlans();
  if (view === 'account') return loadAccount();
}
// Keep the actual scroll containers and controls mounted while updating report data.
function reportNodeKey(node) {
  if (node.nodeType !== 1) return '#' + node.nodeType;
  const structuralClass = node.matches('section.panel') ? node.className : node.classList[0];
  const group = node.id || node.getAttribute('data-order') || node.getAttribute('data-report-row') || node.getAttribute('data-reconcile-key') ||
    node.getAttribute('data-action') || node.getAttribute('name') || structuralClass || '';
  return node.localName + ':' + group;
}
function patchReportChildren(parent, next) {
  const previous = new Map();
  for (const child of parent.childNodes) {
    const key = reportNodeKey(child);
    if (!previous.has(key)) previous.set(key, []);
    previous.get(key).push(child);
  }
  let cursor = parent.firstChild;
  for (const fresh of [...next.childNodes]) {
    const key = reportNodeKey(fresh);
    const existing = previous.get(key)?.shift();
    if (!existing) { parent.insertBefore(fresh, cursor); continue; }
    if (existing !== cursor) {
      if (typeof parent.moveBefore === 'function') parent.moveBefore(existing, cursor);
      else parent.insertBefore(existing, cursor);
    }
    cursor = existing.nextSibling;
    if (existing.isEqualNode(fresh)) continue;
    if (existing.nodeType !== 1) { existing.nodeValue = fresh.nodeValue; continue; }
    if (existing.matches('[data-chart]') && existing.dataset.chart === fresh.dataset.chart) continue;
    if (existing.matches('#portfolio-shop-form') && liveOrders.dirtyForms.has(existing)) continue;
    if (existing.matches('[data-icon]')) continue;
    const preserveInput = existing.matches('input,textarea,select') && (document.activeElement === existing ||
      (existing.matches('select') ? [...existing.options].some(option => option.selected !== option.defaultSelected && (option.defaultSelected || existing.selectedIndex > 0)) :
      existing.value !== existing.defaultValue || existing.matches('[type=checkbox],[type=radio]') && existing.checked !== existing.defaultChecked));
    if (preserveInput) continue;
    for (const attr of [...existing.attributes]) {
      if (existing.localName === 'details' && attr.name === 'open') continue;
      if (!fresh.hasAttribute(attr.name)) existing.removeAttribute(attr.name);
    }
    for (const attr of fresh.attributes) {
      if (existing.getAttribute(attr.name) !== attr.value) existing.setAttribute(attr.name, attr.value);
    }
    patchReportChildren(existing, fresh);
  }
  for (const nodes of previous.values()) for (const node of nodes) node.remove();
}
function patchReport(root, html) {
  const template = document.createElement('template');
  template.innerHTML = html;
  const focused = document.activeElement;
  patchReportChildren(root, template.content);
  if (focused?.isConnected && focused !== document.activeElement && root.contains(focused)) focused.focus({preventScroll:true});
}
function renderView({background = false} = {}) {
  if ((!state.data && state.view !== 'pricing') || !authState.user) return;
  $('#nav-order-count').textContent = state.report?.summary?.orderCount ? num(state.report.summary.orderCount) : '';
  const root = $('#view-content');
  if (state.view === 'rankings') { void mountRankings(root); return; }
  if(state.view==='orders'&&ordersTab==='reconciliation'){
    if (background) return reconciliationView?.refresh() ?? false;
    root.innerHTML=ordersTabsView()+'<div id="reconciliation-content"></div>';void mountReconciliation($('#reconciliation-content'));return;
  }
  let content;
  if (state.view === 'portfolio') content = portfolioView();
  else if (state.view === 'account') content = accountView();
  else if (state.view === 'settings') content = settingsView();
  else if (state.view === 'costs') content = costsView();
  else if (state.view === 'pricing') {
    root.innerHTML = pricingView();
    root.querySelector('.pricing-plan-panel')?.insertAdjacentHTML('beforebegin','<section class="panel table-panel pricing-compare" id="pricing-comparison"></section>');
  }
  else if (!state.data.entryCount && !state.data.orderCount && !state.report?.orderFinanceSummary && !state.report?.paymentRegister?.storedRowCount && state.data.mode !== 'demo') {
    content = (state.view==='overview' && state.report ? fundsView(state.report.funds) : '') + emptyView();
  }
  else if (!state.report) content = '<div class="loading-card">正在计算账本…</div>';
  else content = state.view === 'overview' ? overviewView() : ordersView();
  if (content !== undefined) {
    if (['overview', 'orders'].includes(state.view)) content = orderCoverageNotice(state.report) + yandexFinanceCoverageView(state.report) + content;
    if (background) { patchReport(root, content); bindReportControls(); applyReadOnlyControls(); return; }
    root.innerHTML = content;
  }
  paintIcons(root);
  bindViewEvents();
  applyReadOnlyControls();
  renderShopSyncLabels();
}
function orderCoverageNotice(report) {
  const coverage = report?.orderCoverage;
  if (state.dateBasis !== 'order' || coverage?.complete !== false || state.data?.mode === 'demo') return '';
  const { from, to } = reportPeriod();
  const total = Math.floor((Date.parse(to) - Date.parse(from)) / DAY_MS) + 1;
  const missing = Math.max(0, Number(coverage.missingDays) || 0);
  const covered = Number.isFinite(total) ? Math.max(0, total - missing) : null;
  const readonly = isReadOnly();
  const running = state.data?.orderSync?.running || state.data?.sync?.running;
  const disabled = readonly || running;
  const summary = missing ? `所选范围还有 ${num(missing)} 天的订单未完整同步` : '所选范围的订单尚未完整同步';
  const detail = [ `${from} 至 ${to}`, covered === null ? '' : `完整覆盖 ${num(covered)} / ${num(total)} 天`, coverage.firstMissing ? `最早缺失 ${coverage.firstMissing}` : '' ].filter(Boolean).join(' · ');
  return `<div class="notice warning order-coverage-notice" role="status">${icon('alert')}<span><strong>仅显示已同步订单：${summary}。</strong><br>${esc(detail)}<br>30 / 90 / 180 / 365 天按钮只筛选已保存记录，不会自动补齐历史订单。<br>下单日期按${zoneName(orderZone())}归集，订单跨日时以此时区为准。${readonly ? '<br>当前为子账号店铺只读视图，请由该子账号补齐订单。' : ''}</span><button class="btn small" data-action="update-orders" ${disabled ? 'disabled' : ''}>${running ? '正在同步所选订单…' : '补齐所选日期订单'}</button></div>`;
}
function yandexFinanceCoverageView(report) {
  if (report?.platform !== 'yandex' || state.data?.mode === 'demo' || !Array.isArray(report.financeReportCoverage)) return '';
  const {from,to} = reportPeriod();
  const first = Date.parse(from), last = Date.parse(to);
  if (!Number.isFinite(first) || !Number.isFinite(last) || last < first) return '';
  const sources = {orders:'订单经营报告', services:'服务费报告', payments:'付款与退款报告'};
  const labels = {DONE:'已读取', NO_DATA:'平台返回无记录', ACCESS_DENIED:'平台限制访问', pending:'尚无读取记录'};
  const formatDay = time => new Date(time).toISOString().slice(0,10);
  const ranges = [];
  let unresolved = 0;
  for (const [source,name] of Object.entries(sources)) {
    const days = new Map();
    for (const period of report.financeReportCoverage) {
      if (period.source !== source || !Object.hasOwn(labels,period.status)) continue;
      const start = Math.max(first,Date.parse(period.from)), end = Math.min(last,Date.parse(period.to));
      for (let day=start; day<=end; day+=DAY_MS) days.set(day,period.status);
    }
    let segment;
    let incomplete = false;
    for (let day=first; day<=last; day+=DAY_MS) {
      const status = days.get(day) || 'pending';
      if (status === 'ACCESS_DENIED' || status === 'pending') incomplete = true;
      if (segment?.status === status) segment.to = day;
      else { segment = {name,status,from:day,to:day}; ranges.push(segment); }
    }
    if (incomplete) unresolved++;
  }
  const rows = ranges.map(r=>`<tr><td>${r.name}</td><td>${formatDay(r.from)}${r.from===r.to?'':' 至 '+formatDay(r.to)}</td><td>${labels[r.status]}</td></tr>`).join('');
  return `<details class="report-notes"><summary>Yandex 财务报告覆盖 · ${unresolved ? unresolved+' 项报告有待核日期' : '三项报告均已查询'}</summary><div class="table-scroll"><table><thead><tr><th>报告</th><th>所选账期</th><th>平台读取结果</th></tr></thead><tbody>${rows}</tbody></table></div></details>`;
}
function shopFinanceStatus(shop = {}) {
  const id = shop.id || state.activeShopId;
  const record = state.shops.find(item => item.id === id) || {};
  const current = id === state.activeShopId ? state.data || {} : {};
  const snapshot = state.view === 'portfolio' ? liveOrders.portfolio?.shops?.find(item => item.id === id) || {} : {};
  const data = { ...record, ...shop, ...current, ...snapshot };
  const finance = data.financeRealtime || {};
  const sync = data.financeSync || data.sync || {};
  const succeededAt = finance.lastSuccessAt || data.lastSync?.at;
  const count = Number(data.entryCount || 0);
  const period = data.lastSync?.from && data.lastSync?.to ? `最近同步范围 ${data.lastSync.from} 至 ${data.lastSync.to}` : '';
  const detail = [period, succeededAt ? `最近成功 ${timeFormat(succeededAt)}` : '连接信息已保存不代表财务数据同步成功。'].filter(Boolean).join(' · ');
  if (data.mode === 'demo') return { label: '演示数据', tone: 'neutral', detail: '当前展示演示账本。' };
  if (!data.connected) return { label: count ? '未连接 · 留存财务流水' : '待配置连接', tone: 'neutral', detail: '请保存当前店铺的连接信息。' };
  if (sync.running || finance.status === 'running') return { label: '财务同步中', tone: 'pending', detail };
  if (finance.status === 'backoff') {
    const limited = platformRetryNotice(finance, finance.lastError || sync.error || '', data.platform || currentShop().platform);
    if (limited) return { label: '财务等待重试', tone: 'pending', detail: limited };
    const retryAt = finance.retryAt || finance.nextRunAt;
    const retry = retryAt ? `预计 ${timeFormat(retryAt)} 重试` : '按平台限制等待后自动重试';
    return { label: '财务等待重试', tone: 'pending', detail: [String(finance.lastError || sync.error || '').slice(0, 240), retry].filter(Boolean).join(' · ') };
  }
  if (sync.error || finance.lastError) return { label: '财务同步未完成', tone: 'pending', detail: String(sync.error || finance.lastError).slice(0, 240) };
  if (!count && !succeededAt) return { label: '已保存连接 · 财务尚未同步', tone: 'neutral', detail };
  if (!count) return { label: '所选已同步范围暂无流水', tone: 'neutral', detail };
  return { label: succeededAt ? '财务已同步' : '已有财务流水', tone: '', detail };
}
function renderShopSyncLabels() {
  const coverage = $('.order-coverage-notice');
  if (coverage && ['overview', 'orders'].includes(state.view)) coverage.outerHTML = orderCoverageNotice(state.report);
  document.querySelectorAll('[data-shop-finance-status]').forEach(element => {
    const status = shopFinanceStatus({ id: element.dataset.shopFinanceStatus });
    element.textContent = status.label;
    element.title = status.detail;
    if (element.classList.contains('tag')) element.className = `tag ${status.tone}`;
  });
  document.querySelectorAll('[data-portfolio-shop-status]').forEach(element => {
    const shop = state.portfolio?.shops?.find(item => item.id === element.dataset.portfolioShopStatus);
    if (!shop) return;
    const row = portfolioRowData(shop);
    element.textContent = row.status;
    element.title = shopFinanceStatus(shop).detail;
    element.className = `tag ${row.status === '已同步' ? '' : row.amountAvailable ? 'pending' : 'neutral'}`;
  });
  if (state.data && state.view !== 'portfolio') {
    const status = shopFinanceStatus();
    $('#source-badge').textContent = status.label;
    $('#source-badge').title = status.detail;
  }
}
function emptyView() {
  return `<section class="empty-state"><div class="empty-visual">${icon('list')}</div><span class="platform-chip ${esc(currentShop().platform)}">${esc(shopPlatformName(currentShop()))}</span><h2>${esc(shopName())}的利润账本</h2><p data-empty-ledger-message>${state.data.connected ? esc(shopFinanceStatus().label + '。' + shopFinanceStatus().detail + '。尚未取得财务流水不代表没有订单；订单数量请以订单同步结果为准。同步后可查看平台已返回的销售、花费与暂估利润。') : '此店铺尚未连接平台。请填写该店铺的 API 凭据并同步实际数据；未同步前不显示经营金额。'}</p><div class="empty-actions"><button class="btn primary" data-action="${state.data.connected ? 'sync' : 'connect'}">${icon(state.data.connected ? 'refresh' : 'link')}${state.data.connected ? '同步第一个账期' : '配置店铺连接'}</button>${currentShop().platform === 'ozon' ? `<button class="btn" data-action="demo">先看看演示账本 ${icon('arrow')}</button>` : ''}</div><div class="empty-steps"><div><b>01 / 连接当前店铺</b><small>凭据由服务器保管<br>各店铺分别配置</small></div><div><b>02 / 同步与补充</b><small>读取平台实际入账<br>各店分别维护 SKU 成本</small></div><div><b>03 / 单店与总览</b><small>逐单追溯收支来源<br>跨店汇总已知经营金额</small></div></div></section>`;
}
function portfolioRowData(shop) {
  const record = state.shops.find(item => item.id === shop.id) || {};
  const summary = shop.summary || {};
  const expenses = shop.expenseSummary || {};
  const cohort = state.dateBasis==='order' ? shop.orderAmounts : null;
  const profit = cohort ? cohort.profit : summary.provisionalProfit ?? summary.profit;
  const amountAvailable = numeric(profit);
  const connected = shop.connected ?? record.connected;
  const syncStatus = shopFinanceStatus(shop);
  const hasSyncedAmounts = ['财务已同步', '已有财务流水', '演示数据'].includes(syncStatus.label);
  const status = !connected ? (amountAvailable ? '未连接 · 留存数据' : '未连接') : !hasSyncedAmounts || !amountAvailable ? syncStatus.label : shop.coverage?.complete === false ? '覆盖不全 · 已同步部分' : shop.financeComplete === false ? '财务来源不全 · 暂估' : summary.missingCostSkuCount ? `${num(summary.missingCostSkuCount)} 个 SKU 缺成本` : summary.profitEstimated || summary.incompleteProfitCount || expenses.costIncomplete ? '暂估 · 待补数据' : '已同步';
  return { summary:cohort?{...summary,sales:cohort.sales}:summary, expenses:cohort?{...expenses,netExpenses:cohort.netExpenses}:expenses, amountAvailable, profit, connected, status };
}
function portfolioSelectorView() {
  const shops=state.shops||[],picked=new Set(portfolioSelection.draft??portfolioSelection.applied??shops.map(shop=>shop.id));
  const applied=state.portfolio?.shops||[];
  return `<section class="panel portfolio-selection"><div class="panel-head"><div class="panel-title"><h2>选择一起查看的店铺</h2><p>勾选店铺后点击应用；金额、走势图和导出报表使用相同店铺范围。</p></div><span class="tag neutral">${num(shops.length)} 家可查看</span></div><form id="portfolio-shop-form"><div class="portfolio-shop-options">${shops.map(shop=>`<label class="portfolio-shop-option"><input type="checkbox" name="shopId" value="${esc(shop.id)}"${picked.has(shop.id)?' checked':''}><span><strong>${esc(shop.name)}</strong><small>${esc(shopPlatformName(shop))} · ${esc(shop.ownerName||'我的账号')}${shop.readOnly?' · 只读':''}</small></span></label>`).join('')||'<p class="muted">暂无可查看店铺，请先新增店铺。</p>'}</div><div class="portfolio-shop-actions"><button class="btn small" type="button" data-portfolio-all>全选</button><button class="btn small" type="button" data-portfolio-clear>清空</button><button class="btn small primary" type="submit"${shops.length?'':' disabled'}>应用所选店铺</button><span class="muted" data-portfolio-draft-count>已勾选 ${num(shops.filter(shop=>picked.has(shop.id)).length)} 家</span></div><p class="portfolio-selection-error" role="alert" hidden></p></form>${applied.length?`<p class="portfolio-applied-note">当前数据：${applied.map(shop=>esc(shop.name)).join('、')}（${num(applied.length)} 家）</p>`:''}</section>`;
}
const boundReportControls = new WeakSet();
function bindPortfolioSelection() {
  const form=$('#portfolio-shop-form');if(!form || boundReportControls.has(form))return;
  boundReportControls.add(form);
  const error=$('.portfolio-selection-error',form),fields=()=>$$('input[name="shopId"]',form);
  const update=()=>{
    portfolioSelection.draft=fields().filter(input=>input.checked).map(input=>input.value);
    $('[data-portfolio-draft-count]',form).textContent=`已勾选 ${num(portfolioSelection.draft.length)} 家`;
    error.hidden=true;liveOrders.dirtyForms.add(form);
  };
  form.addEventListener('change',update);
  $('[data-portfolio-all]',form).addEventListener('click',()=>{for(const field of fields())field.checked=true;update();});
  $('[data-portfolio-clear]',form).addEventListener('click',()=>{for(const field of fields())field.checked=false;update();});
  form.addEventListener('submit',async event=>{
    event.preventDefault();const ids=fields().filter(input=>input.checked).map(input=>input.value);
    if(!ids.length){error.textContent='请至少选择一家店铺，再应用汇总。';error.hidden=false;return;}
    cancelReportLoad();state.reportSequence++;cancelLiveCheck();
    portfolioSelection.applied=ids;portfolioSelection.draft=[...ids];state.portfolio=null;liveOrders.portfolio=null;
    trendSelection.portfolio=null;liveOrders.dirtyForms.delete(form);renderView();
    try{await loadReport();renderShell();void checkLiveOrders();}catch(problem){showError(problem.message);}
  });
}
function portfolioView() {
  if (!state.portfolio) return `${portfolioSelectorView()}<div class="loading-card">正在汇总所选店铺已同步账本…</div>`;
  const portfolio = state.portfolio;
  const cashBasis = includesYandexCash(portfolio);
  const shops = portfolio.shops || [];
  const totals = portfolio.totals || {};
  const unaccrued = totals.notAccruedCount ?? shops.reduce((sum, shop) => sum + unaccruedCount(shop), 0);
  const hasAmounts = shops.some(shop => portfolioRowData(shop).amountAvailable);
  const forecastProfit = forecastProfitPresentation(portfolio, true);
  const warnings = (portfolio.warnings || []).map(warning => typeof warning === 'string' ? warning : warning.message || '').filter(Boolean);
  const orderBasis=(trendReportPeriods.get(portfolio)?.dateBasis ?? portfolio.dateBasis ?? state.dateBasis) === 'order';
  const yandexOrders=cashBasis && orderBasis;
  const refundCard=yandexOrders
    ? metric('订单退款及退回扣款',portfolio.orderRefunds?.refundAmount,orderRefundNote(portfolio.orderRefunds),'refresh')
    : metric('退款金额', hasAmounts ? totals.refundAmount : null, `已退给买家的金额 · RUB<br>退款冲回 ${money(totals.refundReversal)} · 净退款 ${money(totals.refundNet)}`, 'refresh');
  const costCard=yandexOrders
    ? metric('可估订单产品成本',portfolio.operatingForecast?.orderOnly?.knownCost,orderCostNote(portfolio),'box')
    : metric('已填进货成本', hasAmounts ? totals.knownCost : null, '各店 SKU 独立匹配，未填不视作 0', 'box');
  return `${portfolioSelectorView()}<section class="metrics">${effectiveOrderSalesMetrics(portfolio,true)}${metric(cashBasis ? '所选店铺已登记收入（混合口径）' : '所选店铺销售入账', hasAmounts ? totals.sales : null, `${num(totals.includedShopCount ?? shops.filter(shop => portfolioRowData(shop).amountAvailable).length)} / ${num(shops.length)} 家计入金额 · RUB`, 'trend')}${refundCard}${metric('总已知净花费', hasAmounts ? totals.netExpenses : null, '平台花费及各店已填进货成本', 'wallet')}${costCard}${forecastProfit ? metric(forecastProfit.label, forecastProfit.value, forecastProfit.detail, 'coin', true, true) : metric(cashBasis ? '收支参考净额（非完整利润）' : '所选店铺暂估利润', hasAmounts ? totals.provisionalProfit : null, cashBasis ? '含 Yandex 已登记现金口径，未合并非现金积分与缺日期付款；缺失成本未扣，不能视为跨店完整利润。' : `<b>${unaccruedNote(unaccrued)}</b><br>销售 − 全部已知花费；缺失成本尚未扣除`, 'coin', true, hasAmounts)}</section>${fundsView(portfolio.funds, shops)}${yuanSummaryView(portfolio.cnySummary, true, forecastProfit)}${ordersTrendView(portfolio)}${cashBasis ? '<div class="notice warning">Yandex 按已登记现金收支显示，其他平台仍按各自已知经营数据核算。已登记收支与订单经营参考分别展示，Yandex 积分及缺日期付款可进入店铺核对。</div>' : ''}<div class="notice info">${icon('database')}<span>只汇总各店铺已同步的卢布经营数据。未连接、未同步和暂未入账金额保留为「—」，不混作零值；合同资金抵销不重复计为经营费用。</span></div>${totals.missingCostSkuCount ? `<div class="notice warning">${icon('alert')}<span><strong>${num(totals.missingCostSkuCount)} 项店铺 SKU 成本待补。</strong> 当前${cashBasis ? '收支净额' : '利润'}未扣缺失成本。相同 SKU 在不同店铺分别维护。</span></div>` : ''}<section class="panel table-panel portfolio-table"><div class="panel-head"><div class="panel-title"><h2>店铺经营汇总</h2><p>${state.dateBasis === 'order' ? '按下单时间选订单，含已同步跨期入账' : '按平台入账时间汇总'} · 同期店铺费用计入${cashBasis ? '各店收支' : '各店整体利润'}</p></div><button class="btn primary small" data-action="add-shop">${icon('plus')}新增店铺</button></div><div class="table-scroll"><table><thead><tr><th>平台 / 店铺</th>${sortHeader('portfolio', 'sales', cashBasis ? '已登记收入' : '销售入账', { number: true })}${sortHeader('portfolio', 'expenses', '总已知净花费', { number: true })}${sortHeader('portfolio', 'profit', cashBasis ? '收支参考净额' : '暂估利润', { number: true })}<th>数据状态</th><th class="num">操作</th></tr></thead><tbody>${sortedRows(shops, 'portfolio').map(shop => { const row = portfolioRowData(shop); return `<tr data-report-row="${esc(shop.id)}"><td><span class="platform-chip ${esc(shop.platform)}">${esc(shopPlatformName(shop))}</span><strong class="portfolio-shop-name">${esc(shop.name)}</strong><span class="cell-secondary">${num(row.summary.orderCount)} 个所选订单 · 暂入账 ${num(row.summary.notAccruedCount)} 单</span></td><td class="num">${money(row.amountAvailable ? row.summary.sales : null)}</td><td class="num">${money(row.amountAvailable ? row.expenses.netExpenses : null)}</td><td class="num ${numeric(row.profit) && row.profit < 0 ? 'negative' : ''}">${money(row.amountAvailable ? row.profit : null)}${row.amountAvailable ? `<span class="cell-secondary warning-text">${shop.platform === 'yandex' ? '现金差额·完整利润待核' : '暂估利润'}</span>` : ''}</td><td><span data-portfolio-shop-status="${esc(shop.id)}" title="${esc(shopFinanceStatus(shop).detail)}" class="tag ${!row.amountAvailable ? 'neutral' : row.status === '已同步' ? '' : 'pending'}">${esc(row.status)}</span>${shop.warnings?.length ? `<span class="cell-secondary">${num(shop.warnings.length)} 项数据说明 · 进入店铺查看</span>` : ''}</td><td class="num"><button class="text-button" data-select-shop="${esc(shop.id)}" data-shop-view="${row.connected ? 'overview' : 'settings'}">${row.connected ? '进入账本' : '配置连接'} →</button></td></tr>`; }).join('')}</tbody></table></div>${!shops.length ? '<div class="empty-inline">暂无店铺，请先新增店铺并配置连接。</div>' : ''}<div class="table-bottom"><span>店铺数量 ${num(shops.length)} · 所选订单 ${num(totals.orderCount)}</span><span>各店独立连接、同步、汇率与成本</span></div></section>${warnings.length ? `<details class="report-notes portfolio-notes"><summary>跨店汇总说明（${num(warnings.length)}项）</summary><ul>${warnings.map(message => `<li>${esc(message)}</li>`).join('')}</ul></details>` : ''}`;
}
function shopMetric(label, value, detail, iconName) {
  return metric(label,value,detail,iconName,false,false,yuanShop());
}
function metric(label, value, detail, iconName, featured = false, estimated = false, inYuan = false) {
  return `<article class="metric-card${featured ? ' featured' : ''}${estimated ? ' estimated' : ''}"><div class="metric-heading"><span>${label}</span>${icon(iconName)}</div><div class="metric-value"><span class="unit">${inYuan?'¥':'₽'}</span>${money(inYuan?reportYuan(value):value)}</div><div class="metric-foot">${detail}</div></article>`;
}
function orderRefundNote(refunds, currency = ledgerUnit()) {
  if (!refunds || !numeric(refunds.refundAmount)) return refunds?.missingEvidenceOrderCount ? `${num(refunds.missingEvidenceOrderCount)} 单退款资料待补` : '所选订单的退款金额待核';
  const amount = key => currencyMoney(refunds[currency === 'CNY' ? key+'Cny' : key], currency);
  const notes = [`有扣款记录 ${num(refunds.refundOrderCount)} 单（含补偿退回）`,
    `流水已登记 ${amount('bookedRefundAmount')} · 订单报告补充 ${amount('snapshotAdditionalRefundAmount')}`,
    `冲回 ${amount('refundReversal')} · 净扣款 ${amount('refundNet')}`];
  if (refunds.missingEvidenceOrderCount) notes.push(`${num(refunds.missingEvidenceOrderCount)} 单退款资料待补，当前为已知小计`);
  if (refunds.overlapReviewOrderCount) notes.push(`${num(refunds.overlapReviewOrderCount)} 单存在重叠退款记录，仅计已能核实的金额`);
  return notes.join('<br>');
}
function orderCostNote(report) {
  const operating = report?.operatingForecast;
  const orders = operating?.orderOnly;
  if (!orders || !numeric(orders.knownCost)) return '所选订单的产品成本待核';
  const notes = [`可估 ${num(orders.availableOrderCount)} 单 · 平台数量 × 下单日生效成本`];
  if (orders.unavailableOrderCount) notes.push(`${num(orders.unavailableOrderCount)} 单待核，成本未计入此项`);
  if (operating.available?.missingCostSkuCount) notes.push(`${num(operating.available.missingCostSkuCount)} 个 SKU 缺成本，暂按 0 计算`);
  return notes.join('<br>');
}
const fundColumns = [
  ['withdrawn','已提现','所选账期内，按平台付款日汇总'],
  ['withdrawable','待提现','平台可提现余额快照'],
  ['booked','已入账','按平台入账日汇总经营流水'],
  ['pending','待入账','按下单日预计尚待入账的净额'],
];
const fundStatuses={complete:'已核实',partial:'部分覆盖',unavailable:'暂无数据',estimated:'预估'};
function fundDisplay(item,key) {
  const known=item?.status!=='unavailable' && (numeric(item?.rub)||numeric(item?.cny));
  const status=known&&Object.hasOwn(fundStatuses,item.status)?item.status:'unavailable';
  const details=[];
  if(Number.isInteger(item?.storeCount)&&Number.isInteger(item?.knownShops))details.push(`覆盖 ${num(item.knownShops)} / ${num(item.storeCount)} 家店铺`);
  if(item?.asOf){
    const label=key==='withdrawable'?(known?'余额快照 ':'查询于 '):'截至 ';
    const date=/^\d{4}-\d{2}-\d{2}$/.test(item.asOf)?dateFormat(item.asOf):timeFormat(item.asOf)+'（北京时间）';
    details.push(label+date);
  }
  if(item?.note)details.push(item.note);
  return {rub:currencyMoney(known?item.rub:null,'RUB'),cny:currencyMoney(known?item.cny:null,'CNY'),status,details};
}
function fundsView(funds, shops) {
  const figures=fundColumns.map(([key,label,basis])=>{
    const value=fundDisplay(funds?.[key],key);
    return `<div><dt>${label} <span class="fund-status fund-${value.status}">${fundStatuses[value.status]}</span></dt><dd>${nativeLedger()?value.cny:value.rub}</dd>${nativeLedger()?'':'<dd class="fund-yuan">'+value.cny+'</dd>'}<dd class="fund-basis">${basis}</dd>${value.details.map(detail=>'<dd class="fund-note">'+esc(detail)+'</dd>').join('')}</div>`;
  }).join('');
  let table='';
  if(shops?.length){
    const rows=shops.map(shop=>{
      const cells=fundColumns.map(([key])=>{
        const value=fundDisplay(shop.funds?.[key],key);
        return `<td class="num">${value.rub}<span class="cell-secondary">${value.cny} · ${fundStatuses[value.status]}</span>${value.details.map(detail=>'<span class="cell-secondary fund-table-note">'+esc(detail)+'</span>').join('')}</td>`;
      }).join('');
      return `<tr><th scope="row"><span class="platform-chip ${esc(shop.platform)}">${esc(shopPlatformName(shop))}</span><span class="portfolio-shop-name">${esc(shop.name)}</span></th>${cells}</tr>`;
    }).join('');
    table=`<div class="table-scroll"><table aria-label="所选店铺的资金明细"><thead><tr><th scope="col">平台 / 店铺</th>${fundColumns.map(([,name])=>'<th scope="col" class="num">'+name+'</th>').join('')}</tr></thead><tbody>${rows}</tbody></table></div>`;
  }
  return `<section class="panel funds-panel"><div class="panel-head"><div class="panel-title"><h2>资金概览</h2><p>${shops?'人民币按各店汇率换算后汇总':nativeLedger()?'人民币 CNY':'每项同时显示卢布和人民币'}</p></div></div><dl class="fund-values">${figures}</dl>${table}</section>`;
}
function unmodeledSalesNote(data) {
  const priced=data?.pricedUnmodeledOrderCount||0,unpriced=data?.unpricedUnmodeledOrderCount||0;
  const partial=data?.partialFeeOrderCount||0;
  if(!priced&&!unpriced&&!partial)return '';
  const notes=[`${num(priced+unpriced+partial)} 单利润待核`];
  if(partial)notes.push(`${num(partial)} 单已计订单收入 ${money(data.partialFeeSales,true)} 和已知货物成本 ${money(data.partialFeeKnownCost,true)}，平台费用尚待补齐`);
  if(priced)notes.push(`${num(priced)} 单未纳入利润核算的已知订单价 ${money(data.unmodeledSales,true)}`);
  if(unpriced)notes.push(`${num(unpriced)} 单缺订单价`);
  return notes.join(' · ');
}
function orderProfitNotes(bridge) {
  return [
    unmodeledSalesNote(bridge) || (bridge.missingOrderCount ? `${num(bridge.missingOrderCount)} 单资料不足，未补估` : ''),
    bridge.excludedOrderCount ? `${num(bridge.excludedOrderCount)} 单取消或退货，未补估` : '',
    bridge.missingCostSkuCount ? `${num(bridge.missingCostSkuCount)} 个 SKU 缺成本，利润尚未扣该项` : '',
  ].filter(Boolean).join('；');
}
function orderProfitBridgeView(bridge) {
  const rows = [['已入账',bridge.booked], [`暂入账补估（${num(bridge.estimatedOrderCount)} 单）`,bridge.pending]];
  function row(label,group) {
    const values=[group.salesCny,nonProductExpense(group,'Cny'),group.knownCostCny,group.profitCny];
    return `<tr><th scope="row">${esc(label)}</th>${values.map((value,i)=>`<td class="num${i===3&&value<0?' negative':''}">${currencyMoney(value,'CNY')}</td>`).join('')}</tr>`;
  }
  const details = [['净退款','refundNetCny'],['净广告费','advertisingCny']];
  const notes = orderProfitNotes(bridge);
  const amounts=['salesCny','nonProductExpensesCny','knownCostCny','profitCny'];
  const rounded = [bridge.booked,bridge.pending,bridge.total].some(group => [group.salesCny,nonProductExpense(group,'Cny'),group.knownCostCny,group.profitCny].every(numeric) && Math.round(group.salesCny*100)-Math.round(nonProductExpense(group,'Cny')*100)-Math.round(group.knownCostCny*100)!==Math.round(group.profitCny*100))
    || amounts.some(key=>[bridge.booked,bridge.pending,bridge.total].every(group=>numeric(group[key]))&&Math.round(bridge.total[key]*100)!==Math.round(bridge.booked[key]*100)+Math.round(bridge.pending[key]*100));
  return `<div class="table-scroll" role="region" aria-label="人民币利润核对"><table><thead><tr><th scope="col">金额依据</th><th scope="col" class="num">订单收入（退款前，含已计平台补贴）</th><th scope="col" class="num">减：订单支出（不含产品成本）</th><th scope="col" class="num">减：产品成本</th><th scope="col" class="num">等于：订单利润</th></tr></thead><tbody>${rows.map(([label,group])=>row(label,group)).join('')}</tbody><tfoot>${row('合计',bridge.total)}</tfoot></table></div><div class="table-bottom">订单支出已含${details.map(([label,key])=>`${label} ${currencyMoney(bridge.total[key],'CNY')}`).join(' · ')}，以及订单佣金、物流等。${rounded?'各项按卢布原值折算，显示值可能有舍入差额。':''}</div><dl class="yuan-values">${bridge.excludedCancelledCount?`<div><dt>取消 ${num(bridge.excludedCancelledCount)} 单的实际净损益</dt><dd>${currencyMoney(bridge.cancelledOrderNetCny,'CNY')}</dd></div>`:''}<div><dt>店铺公共净费用（含未分配费用）</dt><dd>${currencyMoney(bridge.storeNetExpenseCny,'CNY')}</dd></div><div><dt>${bridge.excludedCancelledCount?'店铺经营利润（含取消单实际损益）':'扣除公共费用后的店铺利润'}</dt><dd class="${bridge.afterStoreProfitCny<0?'negative':''}">${currencyMoney(bridge.afterStoreProfitCny,'CNY')}</dd></div></dl>${notes?`<div class="table-bottom warning-text">${esc(notes)}</div>`:''}`;
}
function portfolioStoreFees(portfolio) {
  const shops=(portfolio?.shops||[]).filter(shop=>shop.storeFeeDetails?.groups?.length);
  return shops.length?`<details class="fee-category"><summary>各店公共费用明细</summary>${shops.map(shop=>`<section><h3>${esc(shop.name)}</h3>${storeFeeDetailView(shop.storeFeeDetails,shop.id)}</section>`).join('')}</details>`:'';
}
function storeFeeDetailView(details,shopId) {
  if(!details?.groups?.length)return '';
  const rows=[...details.groups].sort((a,b)=>b.netExpense-a.netExpense);
  return `<details class="fee-category"><summary>店铺公共费用明细 · ${num(details.totals.entryCount)} 笔</summary><div class="table-scroll"><table><thead><tr><th>平台项目</th><th class="num">笔数</th><th class="num">扣费 CNY</th><th class="num">返还 CNY</th><th class="num">净费用 CNY</th><th></th></tr></thead><tbody>${rows.map(g=>`<tr><td>${esc(g.label)}<span class="cell-secondary">${esc(g.rawType)}</span></td><td class="num">${num(g.entryCount)}</td><td class="num">${money(g.outflowCny)}</td><td class="num">${money(g.inflowCny)}</td><td class="num">${money(g.netExpenseCny)}</td><td>${shopId?`<button class="text-button" data-select-shop="${esc(shopId)}" data-shop-view="overview">进入店铺</button>`:`<button class="text-button" data-fee-scope="store" data-fee-group="${esc(g.key)}">查看流水</button>`}</td></tr>`).join('')}</tbody></table></div><p class="detail-note">按入账日汇总尚未对应到具体订单的流水。负数表示净返还。</p></details>`;
}
function yuanSummaryView(summary, portfolio = false, forecastProfit = null) {
  const report = portfolio ? state.portfolio : state.report;
  const cashBasis = includesYandexCash(report);
  const orderBasis = (trendReportPeriods.get(report)?.dateBasis ?? report?.dateBasis ?? state.dateBasis) === 'order';
  const bridge = orderBasis && !cashBasis ? report?.profitBridge : null;
  const hasForecast = !cashBasis && !bridge && numeric(forecastProfit?.cny);
  const rate = summary?.rate ?? state.data?.settings?.rubPerCny ?? 10;
  const defaultRate = state.data?.settings?.fxIsDefault ?? state.data?.fxIsDefault ?? !numeric(state.data?.settings?.rubPerCny);
  if (bridge) return `<section class="panel yuan-summary"><div class="panel-head"><div class="panel-title"><h2>人民币汇总</h2><p>${portfolio?'各店按本店汇率换算后求和':`1 CNY = ${rate.toLocaleString('zh-CN',{maximumFractionDigits:6})} RUB · ${defaultRate ? '默认汇率' : '手动汇率'}`} · 按下单时间核算</p></div><button class="text-button" data-view="${portfolio?'settings':'costs'}">${portfolio?'店铺汇率':'设置汇率'} →</button></div>${orderProfitBridgeView(bridge)}${portfolio?portfolioStoreFees(state.portfolio):storeFeeDetailView(state.report.storeFeeDetails)}</section>`;
  const sales = portfolio ? report?.yandexOrderSales : report?.platform === 'yandex' ? report.orderSales : null;
  const effectiveSales = orderBasis && sales ? `<div><dt>${portfolio ? '所选 Yandex 店铺有效订单销售额' : '有效订单销售额'}</dt><dd>${currencyMoney(sales.sellerAmountCny, 'CNY')}</dd><dd class="cell-secondary">有效订单 ${num(sales.effectiveOrderCount)} 单${sales.missingSellerCount ? ` · ${num(sales.missingSellerCount)} 单销售额待核` : ''}</dd></div>` : '';
  if(cashBasis && orderBasis){
    const operating=report?.operatingForecast?.orderOnly || {};
    const refunds=report?.orderRefunds;
    const fields=[
      ['订单预计收款',operating.salesCny], ['订单支出（不含产品成本）',nonProductExpense(operating,'Cny')],
      ['可估订单产品成本',operating.knownCostCny,orderCostNote(report)], ['订单利润（经营参考）',operating.profitCny],
      ['订单退款及退回扣款',refunds?.refundAmountCny,orderRefundNote(refunds,'CNY')],
      ...(operating.excludedCancelledCount?[[`取消 ${num(operating.excludedCancelledCount)} 单的实际净损益`,operating.cancelledOrderNetCny,'取消单收款、退款、费用与成本合计，用于计算扣后店铺经营净额']]:[]),
      ['店铺公共净费用',operating.storeNetExpenseCny], ['扣后店铺经营净额',operating.afterStoreProfitCny],
      [portfolio?'已登记收入（混合口径）':'买家付款（已登记）',summary?.sales], [portfolio?'已登记收支参考净额':'已登记现金收支净额',summary?.profit]
    ];
    const coverage=numeric(operating.availableOrderCount)?`可估 ${num(operating.availableOrderCount)} 单 · 待核 ${num(operating.unavailableOrderCount)} 单`:'订单利润覆盖范围待核';
    return `<section class="panel yuan-summary"><div class="panel-head"><div class="panel-title"><h2>人民币汇总</h2><p>${portfolio?'各店按本店汇率换算后求和':`1 CNY = ${esc(rate)} RUB`} · ${coverage}</p></div><button class="text-button" data-view="${portfolio?'settings':'costs'}">店铺汇率 →</button></div><dl class="yuan-values">${effectiveSales}${fields.map(([label,value,note])=>`<div><dt>${label}</dt><dd class="${numeric(value)&&value<0?'negative':''}">${currencyMoney(value,'CNY')}</dd>${note?`<dd class="cell-secondary">${note}</dd>`:''}</div>`).join('')}</dl></section>`;
  }
  const fields = [[cashBasis ? portfolio ? '已登记收入（混合口径）' : '买家付款（已登记）' : '销售入账', 'sales'], ['已登记退款金额', 'refundAmount'], ['已知净花费（已入账及已填成本）', 'netExpenses'], ['已登记净广告费（已含）', 'advertising'], ['已填进货成本', 'knownCost'], [cashBasis ? portfolio ? '收支参考净额（非完整利润）' : '现金收支净额（非完整利润）' : hasForecast ? '利润（含暂入账预估）' : '已入账利润（按已填成本）', 'profit']];
  return `<section class="panel yuan-summary"><div class="panel-head"><div class="panel-title"><h2>人民币汇总</h2><p>${portfolio ? '各店按本店汇率换算后求和' : `1 CNY = ${rate.toLocaleString('zh-CN', { maximumFractionDigits: 6 })} RUB · ${defaultRate ? '默认汇率' : '手动汇率'}`} · 核算换算</p></div><button class="text-button" data-view="${portfolio ? 'settings' : 'costs'}">${portfolio ? '店铺汇率' : '设置汇率'} →</button></div><dl class="yuan-values">${effectiveSales}${fields.map(([label, key]) => { const value = key === 'profit' && hasForecast ? forecastProfit.cny : summary?.[key]; return `<div><dt>${label}</dt><dd class="${key === 'profit' && numeric(value) ? value < 0 ? 'negative' : 'positive' : ''}">${currencyMoney(value, 'CNY')}</dd>${key === 'refundAmount' ? `<dd class="cell-secondary">冲回 ${currencyMoney(summary?.refundReversal, 'CNY')} · 净退款 ${currencyMoney(summary?.refundNet, 'CNY')}</dd>` : ''}</div>`; }).join('')}</dl></section>`;
}
function chartTimeline(rows, left, right, windowDates) {
  const dates = rows.map(row => Date.parse(`${row.date}T00:00:00Z`));
  const first = windowDates ? Date.parse(`${windowDates.from}T00:00:00Z`) : dates[0];
  const last = windowDates ? Date.parse(`${windowDates.to}T00:00:00Z`) : dates.at(-1);
  const at = day => left + (first === last ? .5 : (day - first) / (last - first)) * (right - left);
  return { dates, first, last, at };
}
function interactiveChart(svg, rows, series, geometry, label) {
  const data = esc(JSON.stringify({ rows: rows.map(row => [row.date, ...series.map(([key]) => row[key] ?? null)]), columns: series.map(([, name, style, unit]) => [name, style, unit]), geometry }));
  return `<div class="chart-interactive" tabindex="0" role="group" aria-label="${esc(label)}；用方向键查看日期数据" data-chart="${data}">${svg}<div class="chart-guide" hidden></div><div class="chart-tooltip" role="status" hidden></div></div>`;
}
const chartBindings = new WeakMap();
function bindChartInteractions(root) {
  for (const chart of $$('[data-chart]', root)) {
    const prior = chartBindings.get(chart);
    if (prior?.data === chart.dataset.chart) continue;
    prior?.controller.abort();
    const controller = new AbortController(), options = { signal: controller.signal };
    chartBindings.set(chart, {data:chart.dataset.chart,controller});
    const { rows, columns, geometry: { left, right, top, bottom, windowDates } } = JSON.parse(chart.dataset.chart);
    const svg = $('svg', chart), guide = $('.chart-guide', chart), tooltip = $('.chart-tooltip', chart);
    const { first, last, at } = chartTimeline(rows.map(([date]) => ({ date })), left, right, windowDates);
    const byDate = new Map(rows.map(([date, ...values]) => [date, values]));
    let activeDay = null;
    const hide = () => { activeDay = null; guide.hidden = true; tooltip.hidden = true; };
    const show = day => {
      if (day === activeDay) return;
      const transform = svg.getScreenCTM();
      if (!transform) return;
      const bounds = chart.getBoundingClientRect();
      const topPoint = new DOMPoint(at(day), top).matrixTransform(transform);
      const bottomPoint = new DOMPoint(at(day), bottom).matrixTransform(transform);
      const x = topPoint.x - bounds.left;
      activeDay = day;
      const date = new Date(day).toISOString().slice(0, 10), values = byDate.get(date);
      tooltip.innerHTML = `<strong>${esc(dateFormat(date))}</strong>${values ? columns.map(([name, style, unit], i) => `<div><span><i class="${esc(style)}"></i>${esc(name)}</span><b>${unit === 'orders' ? (numeric(values[i]) ? `${num(values[i])} 单` : '—') : unit === 'CNY' ? '¥ ' + money(values[i]) : money(values[i], true)}</b></div>`).join('') : '暂无已同步记录'}`;
      guide.style.left = `${x}px`; guide.style.top = `${topPoint.y - bounds.top}px`; guide.style.height = `${bottomPoint.y - topPoint.y}px`; guide.hidden = false;
      tooltip.hidden = false;
      const width = tooltip.offsetWidth;
      tooltip.style.left = `${Math.max(3, Math.min(bounds.width - width - 3, x + (x + width + 10 > bounds.width ? -width - 9 : 9)))}px`;
      tooltip.style.top = `${Math.max(3, topPoint.y - bounds.top + 5)}px`;
    };
    function pointAt(event) {
      const transform = svg.getScreenCTM();
      if (!transform) return;
      const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(transform.inverse());
      if (point.x < left || point.x > right || point.y < top || point.y > bottom) { hide(); return; }
      show(first + Math.round((point.x - left) * ((last - first) / DAY_MS) / (right - left)) * DAY_MS);
    }
    chart.addEventListener('pointermove', event => { if (event.pointerType !== 'touch') pointAt(event); }, options);
    chart.addEventListener('pointerleave', event => { if (event.pointerType !== 'touch') hide(); }, options);
    chart.addEventListener('pointerdown', event => { if (event.pointerType === 'touch') { chart.focus({ preventScroll: true }); pointAt(event); } }, options);
    chart.addEventListener('blur', hide, options);
    chart.addEventListener('keydown', event => {
      let day = activeDay;
      switch (event.key) {
        case 'ArrowLeft': day = day === null ? last : day - DAY_MS; break;
        case 'ArrowRight': day = day === null ? first : day + DAY_MS; break;
        case 'Home': day = first; break;
        case 'End': day = last; break;
        case 'Escape': hide(); return;
        case 'Enter': case ' ': if (day !== null) { event.preventDefault(); hide(); return; } day = first; break;
        default: return;
      }
      event.preventDefault(); show(Math.max(first, Math.min(last, day)));
    }, options);
  }
  for (const bar of $$('[data-cost-chart-bar]', root)) {
    if (boundReportControls.has(bar)) continue;
    boundReportControls.add(bar);
    bar.addEventListener('pointerdown', event => {
      if (event.pointerType !== 'touch') return;
      bar.focus({ preventScroll: true }); bar.toggleAttribute('data-touch-active');
    });
    bar.addEventListener('blur', () => bar.removeAttribute('data-touch-active'));
  }
}
function spendingChart(rows, xLabel, windowDates, operatingEstimate = false) {
  const series = [['netExpenses', operatingEstimate ? `预估总花费 ${ledgerUnit()}` : '总净花费', 'total-spend'], ['advertising', operatingEstimate ? `广告费用参考 ${ledgerUnit()}` : '净广告费', 'ad-spend'], ['knownCost', `货物成本 ${ledgerUnit()}`, 'goods-cost']];
  const values = rows.flatMap(row => series.map(([key]) => row[key])).filter(numeric);
  const orders = rows.map(row => row.orderCount).filter(numeric);
  if (!values.length && !orders.length) return '<div class="chart-empty">所选期间暂无可绘制的订单或花费流水</div>';
  const w = 760, left = 65, top = 17, right = 20, moneyBottom = 150;
  const orderTop = values.length ? moneyBottom + 30 : top, orderBottom = orderTop + 49;
  const bottom = orders.length ? orderBottom : moneyBottom, h = bottom + 25;
  const low = Math.min(...values, 0), high = Math.max(...values, 0);
  const min = low === high ? low - 1 : low, max = low === high ? high + 1 : high;
  const { dates, first, last, at } = chartTimeline(rows, left, w - right, windowDates);
  const dateSpan = last - first;
  const x = i => at(dates[i]);
  const moneyY = amount => top + (max - amount) / (max - min) * (moneyBottom - top);
  const orderMax = Math.max(1, ...orders);
  const orderY = count => orderBottom - count / orderMax * (orderBottom - orderTop);
  const labels = [...new Set([first, first + Math.round(dateSpan / DAY_MS / 2) * DAY_MS, last])];
  const textFormat = new Intl.NumberFormat('zh-CN', { notation: 'compact', maximumFractionDigits: 1 });
  const label = `${xLabel}的订单数、总净花费、净广告费与货物成本走势`;
  const grid = (y, label, style = '') => `<line class="grid" x1="${left}" x2="${w - right}" y1="${y}" y2="${y}"/><text class="${style}" text-anchor="end" x="${left - 7}" y="${y + 3}">${label}</text>`;
  const plot = ([key, , style], y) => {
    const points = rows.map((row, i) => numeric(row[key]) ? [x(i), y(row[key])] : null);
    const joinsPrevious = i => points[i - 1] && dates[i] - dates[i - 1] === DAY_MS;
    const path = points.map((p, i) => !p ? '' : `${joinsPrevious(i) ? 'L' : 'M'}${p.join(',')}`).join(' ');
    return `<path class="${style}" d="${path}"/>${points.map((p, i) => p && !joinsPrevious(i) && !(points[i + 1] && joinsPrevious(i + 1)) ? `<circle class="${style}" cx="${p[0]}" cy="${p[1]}" r="2.7"/>` : '').join('')}`;
  };
  const orderSeries = ['orderCount', '订单数', 'order-volume', 'orders'];
  const expenses = values.length ? [max, (max + min) / 2, min].map(tick => grid(moneyY(tick), textFormat.format(tick))).join('') + (min < 0 && max > 0 ? `<line class="zero-line" x1="${left}" x2="${w - right}" y1="${moneyY(0)}" y2="${moneyY(0)}"/>` : '') + series.map(item => plot(item, moneyY)).join('') : '';
  const orderChart = orders.length ? grid(orderTop, `${num(orderMax)} 单`, 'order-axis') + grid(orderBottom, '0 单', 'order-axis') + plot(orderSeries, orderY) : '';
  const svg = `<svg class="chart-svg spending-chart" viewBox="0 0 ${w} ${h}" aria-hidden="true">${expenses}${orderChart}${labels.map(day => `<text x="${at(day)}" y="${h - 6}" text-anchor="${dateSpan && day === first ? 'start' : dateSpan && day === last ? 'end' : 'middle'}">${dateFormat(new Date(day).toISOString())}</text>`).join('')}</svg>`;
  const extra = operatingEstimate ? [['availableOrderCount','可估订单','order-volume','orders'],['unavailableOrderCount','待核订单','order-volume','orders'],...(nativeLedger()?[]:[['sales','预估收入 RUB','total-spend']]),['salesCny','预估收入 CNY','total-spend','CNY'],['profitCny','预估收支参考净额 CNY','ad-spend','CNY']] : [];
  return interactiveChart(svg, rows, [orderSeries, ...series, ...extra], { left, right: w - right, top, bottom, windowDates }, label);
}
function trendPeriod(report) {
  const page = trendReportPeriods.get(report) || { ...reportPeriod(), dateBasis: state.dateBasis };
  const key = JSON.stringify([page.from, page.to, page.dateBasis, page.shopId, page.mode]);
  const saved = trendSelection[state.view];
  const selected = saved?.key === key ? saved : page;
  return { page, selected, key, narrowed: selected.from !== page.from || selected.to !== page.to };
}
function trendSum(rows, key, amount = false) {
  const values = rows.map(row => row[key]).filter(numeric);
  if (!values.length) return null;
  if (!amount) return values.reduce((sum, value) => sum + value, 0);
  const cents = values.reduce((sum, value) => sum + BigInt(Math.round(value * 100)), 0n);
  return Number(cents) / 100;
}
function dayProfitDetails(parts,orderAmounts) {
  if (!parts && !orderAmounts) return '';
  const items = orderAmounts ? [
    ...('bookedSales' in orderAmounts ? [['已入账销售额',orderAmounts.bookedSales],['预计销售入账（补估）',orderAmounts.estimatedAdditionalSales]] : []),
    ['订单收入（含预估）',orderAmounts.sales],['订单支出（不含产品成本）',nonProductExpense(orderAmounts)],['产品成本',orderAmounts.knownCost],['订单利润',orderAmounts.profit],
    ['店铺公共净费用（含未分配费用）',orderAmounts.storeNetExpense],
    ...(numeric(parts?.storeAdvertising)?[['其中公共净广告费',parts.storeAdvertising]]:[]),
    ...(orderAmounts.excludedCancelledCount?[['取消订单实际净损益',orderAmounts.cancelledOrderNet]]:[]),
    ['店铺经营利润',orderAmounts.afterStoreProfit],
  ] : [
    ['订单预计利润（扣店铺及未分配收支前）', parts.orderProfit],
    ...(numeric(parts.otherOrderNet) ? [['其余订单已登记净收支', parts.otherOrderNet]] : []),
    ['店铺及未分配净费用（含广告）', parts.storeNetExpense],
    ...(numeric(parts.storeAdvertising) ? [['其中公共净广告费', parts.storeAdvertising]] : []),
    ['扣后预计净额', parts.netAfterStore],
  ];
  return `<details class="day-profit-details"><summary>利润构成</summary>${parts?`<div>可逐单核算 ${num(parts.matchedOrderCount)} 单${parts.excludedOrderCount ? ` · 取消或退货未估 ${num(parts.excludedOrderCount)} 单` : ''}${parts.unmatchedOrderCount > parts.excludedOrderCount ? ` · 其余待核 ${num(parts.unmatchedOrderCount - parts.excludedOrderCount)} 单` : ''}</div>`:''}${numeric(parts?.feeOnlyOrderCount)?`<div>仅费用入账、尚无销售入账 ${num(parts.feeOnlyOrderCount)} 单</div>`:''}<dl>${items.map(([label,value]) => `<div><dt>${label}</dt><dd class="${numeric(value)&&value<0?'negative':''}">${currencyMoney(value)}</dd></div>`).join('')}</dl></details>`;
}
function ordersTrendView(report) {
  const { page, selected, narrowed } = trendPeriod(report);
  const byOrder = page.dateBasis === 'order';
  const cashBasis = includesYandexCash(report);
  const operatingEstimate = byOrder && report.operatingForecast?.basis === 'order-operating-estimate';
  const rows = (report.trend || []).filter(row => row.date >= selected.from && row.date <= selected.to).sort((a, b) => a.date.localeCompare(b.date));
  const forecast = operatingEstimate ? report.operatingForecast : byOrder && !cashBasis ? report.forecast : null;
  const operatingOrders = operatingEstimate && report.operatingForecast?.orderOnly;
  const actualRefunds = row => Object.fromEntries(['refunds','refundAmount','refundReversal','refundNet'].flatMap(key => [key,key+'Cny']).map(key => [key,row[key]??null]));
  const showOrderAmounts = byOrder && !cashBasis && !operatingEstimate && (report.profitBridge || rows.some(row=>row.orderAmounts));
  const chartRows = operatingEstimate ? rows.map(row => {
    const estimate=row.operatingEstimate;
    const values=operatingOrders?estimate?.orderOnly:estimate?.available??estimate;
    const amounts=Object.fromEntries(['sales','profit','netExpenses','advertising','knownCost','storeNetExpense','cancelledOrderNet','afterStoreProfit'].flatMap(key=>[key,key+'Cny']).map(key=>[key,values?.[key]??null]));
    return {...row,...estimate,...amounts,nonProductExpenses:nonProductExpense(values),nonProductExpensesCny:nonProductExpense(values,'Cny'),...actualRefunds(row),orderCount:row.orderCount,notAccruedCount:row.notAccruedCount,availableOrderCount:estimate?.availableOrderCount??0,unavailableOrderCount:estimate?.unavailableOrderCount??row.orderCount};
  }) : byOrder && !cashBasis ? rows.map(row => {
    const values=showOrderAmounts?row.orderAmounts:row.estimate?.available;
    const amounts=showOrderAmounts||values ? Object.fromEntries(['sales','bookedSales','estimatedAdditionalSales','profit','netExpenses','advertising','knownCost','storeNetExpense','cancelledOrderNet','afterStoreProfit'].flatMap(key=>[key,key+'Cny']).map(key=>[key,values?.[key]??null])) : {};
    return {...row,...row.estimate,...amounts,nonProductExpenses:nonProductExpense(values),nonProductExpensesCny:nonProductExpense(values,'Cny'),...actualRefunds(row)};
  }) : rows;
  const estimates = byOrder ? trendSum(chartRows, 'estimatedOrderCount') : null;
  const missingOrders = byOrder ? trendSum(chartRows, 'missingOrderCount') : null;
  const hasEstimates = estimates > 0;
  const xLabel = byOrder ? '下单日' : '入账日';
  const amount = (value, note='') => `<td class="num${numeric(value) && value < 0 ? ' negative' : ''}">${money(value)}${note ? `<small class="cell-secondary">${esc(note)}</small>` : ''}</td>`;
  const salesCellNote = (key,count) => key.startsWith('effectiveSales') && count>0 ? `${num(count)} 单销售额待核` : '';
  const count = value => numeric(value) ? num(value) : '—';
  const captions = [];
  const splitPending = byOrder && rows.some(row=>pendingSalesParts(row));
  const splitSales = showOrderAmounts && rows.some(row=>row.orderAmounts && 'bookedSales' in row.orderAmounts);
  const hasEffectiveSales = byOrder && (report.profitBridge?.salesReconciliation || rows.some(row=>row.orderAmounts && 'effectiveSales' in row.orderAmounts));
  if (splitPending) {
    const countParts = Object.fromEntries(['noEntryOrderCount','feeOnlyPendingCount','partialSalePendingCount'].map(key=>[key,trendSum(rows,key)||0]));
    captions.push(`销售款待入账 ${num(trendSum(rows,'notAccruedCount')||0)} 单（${pendingSalesParts(countParts)}）`);
  }
  if(showOrderAmounts||operatingOrders)captions.push('订单利润按下单日归集，包含后来同步的订单收支；公共净费用按平台扣费或返还的入账日归集。扣后店铺利润合并这两种日期口径，含已取消订单的实际净损益');
  const unshipped=trendSum(rows,'cancelledBeforeShipmentCount');
  if (unshipped>0) captions.push(`当前范围 ${num(unshipped)} 单发货前取消，货物成本为 0，平台费用按实际流水计入`);
  if (operatingEstimate) captions.push('按下单日预计成交收入核算，尚未收款也纳入；费用采用同口径的已知费用及历史样本预估，积分不重复增加收入');
  if (operatingEstimate) captions.push(`当前范围可估 ${num(trendSum(chartRows,'availableOrderCount')||0)} 单，待核 ${num(trendSum(chartRows,'unavailableOrderCount')||0)} 单；${operatingOrders?'订单利润只汇总可估订单，店铺公共净费用单列':'表内金额均为同一批可估订单及已知店铺费用，不含待核订单金额'}`);
  else if (cashBasis) captions.push('本表收支净额只反映已登记流水与已填成本；Yandex 积分和缺日期付款另列快照，完整利润待核');
  if (hasEstimates) captions.push(`利润采用订单估算的有 ${num(estimates)} 单，${operatingEstimate ? '使用平台订单商品总额及已知／预估平台费用' : '使用订单额及已知费用或同店历史样本'}`);
  if (missingOrders) captions.push(`当前范围 ${num(missingOrders)} 单缺价格、数量或历史费用数据，未估算`);
  if (forecast?.missingCostSkuCount) captions.push(`${narrowed ? '整页账期：' : ''}${num(forecast.missingCostSkuCount)} 个 SKU 缺成本，暂按 0 计算并待补`);
  if (forecast?.excludedOrderCount) captions.push(`${narrowed ? '整页账期：' : ''}${num(forecast.excludedOrderCount)} 单取消或退货，${operatingEstimate ? '不按正常成交价计收入；取消费用保留，退货待核' : '未估算'}`);
  if(operatingEstimate)captions.push('未分配店铺费用按发生日扣除；缺订单价、费用或退货结果时标为待核，预估值不代表最终到账或确定利润');
  const notice = captions.length ? `<div class="notice info trend-forecast-notice">${icon('alert')}<span>${captions.map(esc).join('；')}。估算仅供走势参考。</span></div>` : '';
  const amountColumns = [['refundAmount','实际退款 RUB'],['refundReversal','退款冲回 RUB'],['refundAmountCny','实际退款 CNY'],['refundReversalCny','退款冲回 CNY'],['sales', operatingEstimate || hasEstimates ? '预计销售 RUB（含已入账）' : cashBasis ? '已登记收入 RUB' : '销售 RUB'], ['netExpenses', operatingEstimate || hasEstimates ? '预计总花费 RUB（含成本）' : '总净花费 RUB（含成本）'], ['advertising', operatingEstimate ? '广告费用参考 RUB' : '净广告费 RUB'], ['knownCost', '货物成本 RUB'], ['profit', operatingEstimate ? '预估收支参考净额 RUB' : hasEstimates ? '预计利润 RUB' : cashBasis ? '收支参考净额 RUB' : '利润 RUB'], ['salesCny', operatingEstimate || hasEstimates ? '预计销售 CNY（含已入账）' : cashBasis ? '已登记收入 CNY' : '销售 CNY'], ['netExpensesCny', operatingEstimate || hasEstimates ? '预计总花费 CNY（含成本）' : '总净花费 CNY（含成本）'], ['advertisingCny', operatingEstimate ? '广告费用参考 CNY' : '净广告费 CNY'], ['knownCostCny', '货物成本 CNY'], ['profitCny', operatingEstimate ? '预估收支参考净额 CNY' : hasEstimates ? '预计利润 CNY' : cashBasis ? '收支参考净额 CNY' : '利润 CNY']];
  if(showOrderAmounts||operatingOrders){
    const titles={sales:'订单收入（含预估）',netExpenses:'订单支出（不含产品成本）',knownCost:'产品成本',profit:'订单利润',advertising:'订单净广告费（已含）'};
    for(const column of amountColumns){
      const cny=column[0].endsWith('Cny'), base=cny?column[0].slice(0,-3):column[0];
      if(base==='netExpenses')column[0]='nonProductExpenses'+(cny?'Cny':'');
      if(titles[base])column[1]=(operatingOrders&&base==='profit'?'订单利润（经营参考）':titles[base])+(cny?' CNY':' RUB');
    }
    for(const [suffix,unit] of [['',' RUB'],['Cny',' CNY']])amountColumns.push(['storeNetExpense'+suffix,'公共净费用'+unit],...(chartRows.some(row=>numeric(row.cancelledOrderNet)&&row.cancelledOrderNet!==0)?[['cancelledOrderNet'+suffix,'取消单实际净损益'+unit]]:[]),['afterStoreProfit'+suffix,'扣后店铺利润'+unit]);
  }
  if(splitSales)amountColumns.unshift(['bookedSales','已入账销售额 RUB'],['estimatedAdditionalSales','预计销售入账（补估） RUB'],['bookedSalesCny','已入账销售额 CNY'],['estimatedAdditionalSalesCny','预计销售入账（补估） CNY']);
  if(hasEffectiveSales){
    for(const row of chartRows){
      row.effectiveSales=row.orderAmounts?.effectiveSales;
      row.effectiveSalesCny=row.orderAmounts?.effectiveSalesCny;
      row.missingEffectiveSalesCount=row.orderAmounts?.missingEffectiveSalesCount;
    }
    const primary=yuanShop()?[['Cny','CNY'],['','RUB']]:[['','RUB'],['Cny','CNY']];
    for(const [suffix,unit] of primary.reverse()){
      const key='profit'+suffix;
      const index=amountColumns.findIndex(([column])=>column===key);
      if(index>=0)amountColumns.splice(index,1);
      amountColumns.unshift(['effectiveSales'+suffix,'有效订单销售额 '+unit],[key,'订单利润（含预估） '+unit]);
    }
  }
  if(report.displayCurrency==='CNY'){
    for(let i=amountColumns.length-1;i>=0;i--)if(!amountColumns[i][0].endsWith('Cny'))amountColumns.splice(i,1);
  }
  if (byOrder && cashBasis) {
    for (const column of amountColumns) {
      if (column[0].startsWith('refund')) column[1]=column[1].replace('实际退款','流水退款').replace('退款冲回','流水退款冲回');
    }
  }
  const columns = [xLabel+(showOrderAmounts||operatingOrders?' / 扣费日':''), '订单数', splitPending?'销售款待入账（单）':'暂入账', ...amountColumns.map(([key,label])=>{
    if(key.startsWith('storeNetExpense'))return label+'（按扣费日）';
    if(key.startsWith('afterStoreProfit'))return label+'（公共费用按扣费日）';
    return label;
  })];
  const rangeForm = `<form id="trend-period-form" class="trend-period-form"><div class="trend-date-fields"><label>开始日期<input type="date" name="from" required min="${esc(page.from)}" max="${esc(page.to)}" value="${esc(selected.from)}"></label><label>结束日期<input type="date" name="to" required min="${esc(page.from)}" max="${esc(page.to)}" value="${esc(selected.to)}"></label></div><div class="trend-period-actions"><button class="btn small primary" type="submit">应用</button><button class="btn small" type="button" data-trend-reset>恢复整页</button></div><p class="trend-date-note">${narrowed ? `走势范围 ${esc(selected.from)} 至 ${esc(selected.to)} · ` : ''}整页账期 ${esc(page.from)} 至 ${esc(page.to)}</p><p class="trend-date-error" role="alert" hidden></p></form>`;
  const unmodeled=rows.some(row=>unmodeledSalesNote(row.orderAmounts));
  const incompleteEstimate=operatingEstimate&&chartRows.some(row=>row.unavailableOrderCount>0||row.unknownStoreFeeCount>0)||unmodeled;
  function rangeAmount(key){
    const bridge=showOrderAmounts&&!narrowed&&report.profitBridge;
    if(bridge?.salesReconciliation && ['effectiveSales','effectiveSalesCny'].includes(key))return bridge.salesReconciliation[key];
    if(key.startsWith('nonProductExpenses')){
      const suffix=key.endsWith('Cny')?'Cny':'';
      if(!narrowed&&(operatingOrders||bridge))return nonProductExpense(operatingOrders||bridge.total,suffix);
      return chartRows.some(row=>numeric(row['netExpenses'+suffix])&&!numeric(row[key]))?null:trendSum(chartRows,key,true);
    }
    if(operatingOrders&&!narrowed&&key in operatingOrders)return operatingOrders[key];
    if(bridge&&['bookedSales','estimatedAdditionalSales','bookedSalesCny','estimatedAdditionalSalesCny'].includes(key)){
      const cny=key.endsWith('Cny')?'salesCny':'sales';
      const group=key.startsWith('booked')?bridge.booked:bridge.pending;
      if(group && cny in group)return group[cny]??(numeric(bridge.total?.[cny])?0:null);
    }
    if(bridge && key in bridge.total)return bridge.total[key];
    if(bridge && key in bridge)return bridge[key];
    return trendSum(chartRows,key,true);
  }
  const sums = `<tr><th scope="row">${incompleteEstimate ? '可估部分汇总' : '区间汇总'}${hasEstimates||operatingEstimate ? '<small>含暂估</small>' : ''}${unmodeled?'<small>整期利润待核，含已入账费用</small>':incompleteEstimate?'<small>不含待核订单金额</small>':''}</th><td class="num">${count(trendSum(chartRows, 'orderCount'))}</td><td class="num">${count(trendSum(chartRows, 'notAccruedCount'))}</td>${amountColumns.map(([key]) => amount(rangeAmount(key),salesCellNote(key,trendSum(chartRows,'missingEffectiveSalesCount')))).join('')}</tr>`;
  const rowsByDate = new Map(chartRows.map(row => [row.date, row]));
  const firstDay = Date.parse(selected.from), lastDay = Date.parse(selected.to);
  const dayRows = [];
  for (let day = firstDay; day <= lastDay; day += DAY_MS) {
    const date = new Date(day).toISOString().slice(0, 10);
    const row = rowsByDate.get(date);
    if (!row) {
      dayRows.push(`<tr data-report-row="${esc(date)}"><td>${esc(dateFormat(date))}</td><td colspan="${columns.length - 1}" class="trend-no-rows">暂无已同步记录</td></tr>`);
      continue;
    }
    const tag = operatingEstimate ? `<span class="tag pending">可估 ${num(row.availableOrderCount)} / ${num(row.orderCount)} 单</span>${row.unavailableOrderCount?`<span class="cell-secondary">${num(row.unavailableOrderCount)} 单待核，未计金额</span>`:''}` : byOrder && row.estimatedOrderCount ? `<span class="tag pending">利润已估 ${num(row.estimatedOrderCount)} 单</span>` : '';
    const missing = byOrder ? [row.missingOrderCount ? `${num(row.missingOrderCount)} 单待补数据` : '', operatingEstimate&&row.missingPriceCount ? `${num(row.missingPriceCount)} 单缺成交价` : '',operatingEstimate&&row.missingFeeCount ? `${num(row.missingFeeCount)} 单费用未齐` : '',operatingEstimate&&row.missingCostSkuCount ? `${num(row.missingCostSkuCount)} 个 SKU 成本暂按0` : '',operatingEstimate&&row.excludedOrderCount ? `${num(row.excludedOrderCount)} 单取消／退货` : ''].filter(Boolean).map(text=>`<span class="cell-secondary">${esc(text)}</span>`).join('') : '';
    const publicFees = state.view!=='portfolio' && (row.storeFeeEntryCount>0 || numeric(row.storeNetExpense)&&row.storeNetExpense!==0);
    const publicLink = publicFees ? `<button class="text-button cell-secondary" data-fee-scope="store" data-fee-date="${esc(row.date)}">查看当日公共流水</button>` : '';
    const pendingDetail = splitPending && row.notAccruedCount>0 ? pendingSalesParts(row) : '';
    const incompleteSales=unmodeledSalesNote(row.orderAmounts);
    dayRows.push(`<tr data-report-row="${esc(date)}"><td>${esc(dateFormat(row.date))}${state.view==='portfolio'||!byOrder?'':`<button class="text-button cell-secondary" data-reconciliation-date="${esc(row.date)}">查看当日订单</button>`}${publicLink}<div class="forecast-row-meta">${tag}${missing}${incompleteSales?`<span class="cell-secondary warning-text">整日利润待核 · ${esc(incompleteSales)}</span>`:''}</div>${dayProfitDetails(row.orderProfitBreakdown,operatingOrders?row.operatingEstimate?.orderOnly:showOrderAmounts && row.orderAmounts)}</td><td class="num">${count(row.orderCount)}</td><td class="num">${count(row.notAccruedCount)}${pendingDetail?`<span class="cell-secondary">${pendingDetail}</span>`:''}</td>${amountColumns.map(([key]) => amount(row[key],salesCellNote(key,row.missingEffectiveSalesCount))).join('')}</tr>`);
  }
  const table = `<div class="table-scroll trend-table" tabindex="0" role="region" aria-label="每日订单与花费明细"><table><thead><tr>${columns.map((label, i) => `<th scope="col"${i ? ' class="num"' : ''}>${label}</th>`).join('')}</tr></thead><tbody>${dayRows.join('')}</tbody><tfoot>${sums}</tfoot></table></div>`;
  return `<section class="panel table-panel trend-panel"><div class="panel-head"><div class="panel-title"><h2>订单与花费走势</h2><p>按${xLabel} · ${operatingEstimate ? '预估收入与预估收支' : hasEstimates ? '已入账及暂估' : '已入账'} · 总花费已含广告费与已填货物成本</p></div>${hasEstimates||operatingEstimate ? '<span class="tag pending">含暂估</span>' : ''}</div>${rangeForm}${notice}${rows.length ? `<div class="spending-legend"><span class="legend total-spend">${operatingEstimate?'预估总花费':'总净花费'}</span><span class="legend ad-spend">${operatingEstimate?'广告费用参考':'净广告费'}</span><span class="legend goods-cost">货物成本</span><span class="muted">${ledgerUnit()}</span><span class="legend order-volume">订单数（单）</span></div><div class="spending-chart-wrap${chartRows.some(row => numeric(row.netExpenses) || numeric(row.advertising) || numeric(row.knownCost)) ? ' has-spending' : ''}">${spendingChart(chartRows, xLabel, selected, operatingEstimate)}</div>` : ''}${table}</section>`;
}
function effectiveOrderSalesMetrics(report, portfolio = false) {
  const basis = trendReportPeriods.get(report)?.dateBasis ?? report.dateBasis ?? state.dateBasis;
  if (basis !== 'order') return '';
  const sources = portfolio
    ? [['ozon', report.ozonOrderSales], ['yandex', report.yandexOrderSales]].filter(([, sales]) => sales?.shopCount)
    : [[report.platform || currentShop().platform, report.orderSales]];
  return sources.map(([platform, sales]) => {
    if (platform !== 'ozon' && platform !== 'yandex') return '';
    const yandex = platform === 'yandex';
    const name = yandex ? 'Yandex' : 'Ozon';
    const notes = [];
    if (sales) {
      if (portfolio) notes.push(`所选 ${name} 店铺 ${num(sales.shopCount)} 家`);
      if (platform === 'ozon' && !portfolio) {
        const valid = sales.effectiveOrderCount;
        const cancelled = sales.excludedOrderCount;
        if (Number.isSafeInteger(valid) && Number.isSafeInteger(cancelled)) {
          notes.push(`全部货件 ${num(valid + cancelled)} 个（按货件号计）`);
          notes.push(`有效 ${num(valid)} 个 · 已取消 ${num(cancelled)} 个`);
        } else notes.push('货件数量待核');
        notes.push(`账期按${zoneName(orderZone(report))}划分`);
      } else notes.push(`有效订单 ${num(sales.effectiveOrderCount)} 单 · ${yandex ? '已取消' : '已排除'} ${num(sales.excludedOrderCount)} 单`);
      if (sales.unknownStatusCount) notes.push(`${num(sales.unknownStatusCount)} 单状态待核，暂未计入`);
      if (numeric(sales.sellerAmountCny)) notes.push(currencyMoney(sales.sellerAmountCny, 'CNY'));
      if (sales.missingSellerCount) {
        const subtotal = numeric(sales.sellerAmount) ? '，当前为已知小计' : '';
        notes.push(`${num(sales.missingSellerCount)} 单销售额待核${subtotal}`);
        if (sales.refundReviewCount) notes.push(`其中 ${num(sales.refundReviewCount)} 单退货或退款待核`);
      }
    } else notes.push('等待平台订单数据');
    if (yandex) {
      notes.push('含暂入账订单，按平台商品成交金额统计');
      if (!portfolio) notes.push(`买家付款（已登记） ${money(report.summary?.sales, true)}`);
    } else {
      notes.push('按下单日统计，已扣确认退款；利润核算中的销售额为退款前金额');
      if (!portfolio && numeric(report.summary?.sales)) notes.push(`同期销售入账 ${money(report.summary.sales, true)}`);
    }
    const label = portfolio ? `所选 ${name} 店铺有效订单销售额` : '有效订单销售额';
    return metric(label, sales?.sellerAmount ?? null, notes.map(esc).join('<br>'), 'trend',false,false,!portfolio && yuanShop());
  }).join('');
}
function overviewProfitView(report, profit) {
  const dateBasis = trendReportPeriods.get(report)?.dateBasis ?? report.dateBasis ?? state.dateBasis;
  const cashBasis = includesYandexCash(report);
  const book = dateBasis === 'order' && (cashBasis ? report.operatingForecast?.orderOnly : report.profitBridge);
  const orderAmounts = cashBasis ? book : book?.total;
  const signal = !numeric(profit.value) ? 'unknown' : profit.value < 0 ? 'loss' : 'gain';
  const elements = orderAmounts ? [
    ['订单收入（含预估）', orderAmounts.sales],
    ['订单支出（不含产品成本）', nonProductExpense(orderAmounts)],
    ['产品成本', orderAmounts.knownCost],
  ] : [];
  const breakdown = elements.map(([label, value], index) => `
    <div><dt>${index ? '<span class="profit-minus" aria-hidden="true">−</span>' : ''}${label}</dt>
    <dd>${shopMoney(value)}</dd></div>`).join('');
  const hasYuan = numeric(profit.cny);
  const reconciliation = book?.salesReconciliation;
  const salesDetails = reconciliation ? `<details class="profit-calculation"><summary>订单收入与有效销售额差额 ${shopMoney(reconciliation.difference,true,reconciliation.differenceCny)}</summary>
    <div>有效订单销售额 ${shopMoney(reconciliation.effectiveSales,true,reconciliation.effectiveSalesCny)}，纳入利润的订单收入 ${shopMoney(reconciliation.income,true,reconciliation.incomeCny)}。</div>
    ${(reconciliation.rows||[]).map(row=>`<div>${esc(row.label)} · ${num(row.orderCount)} 单 · ${shopMoney(row.amount,true,row.amountCny)}</div>`).join('')}
    ${reconciliation.missingEffectiveSalesCount||reconciliation.missingIncomeOrderCount?`<div>销售额待核 ${num(reconciliation.missingEffectiveSalesCount)} 单，收入待核 ${num(reconciliation.missingIncomeOrderCount)} 单。以上为已知金额小计。</div>`:''}</details>` : '';
  const storeNet = book ? `<div class="profit-store-line"><span>${cashBasis ? '扣后店铺经营净额' : '扣后店铺利润'}</span>
    <strong class="${book.afterStoreProfit < 0 ? 'negative' : ''}">${shopMoney(book.afterStoreProfit,true,book.afterStoreProfitCny)}</strong></div>` : '';
  return `<section class="overview-profit" aria-labelledby="overview-profit-title">
    <div class="profit-result" data-result="${signal}">
      <h2 id="overview-profit-title">${esc(profit.label)}</h2>
      <strong>${shopMoney(profit.value,true,profit.cny)}</strong>
      ${yuanShop() && numeric(profit.value) ? `<span class="profit-yuan">人民币原币核算</span>` : hasYuan ? `<span class="profit-yuan">折合人民币 ${currencyMoney(profit.cny, 'CNY')}</span>` : ''}
    </div>
    <div class="profit-composition">${breakdown
      ? `<dl class="profit-equation">${breakdown}</dl>${storeNet}${salesDetails}<details class="profit-calculation"><summary>查看入账与费用明细</summary><div>${profit.detail}</div></details>`
      : `<div class="profit-basis">${profit.detail}</div>`}
    </div></section>`;
}
function overviewView() {
  const cashBasis = yandexCashBasis();
  const orderBasis = (trendReportPeriods.get(state.report)?.dateBasis ?? state.report.dateBasis ?? state.dateBasis) === 'order';
  const yandexOrders = cashBasis && orderBasis;
  const summary = state.report.summary || {};
  const pending = Math.max(0, (summary.pendingCount || 0) - unaccruedCount(state.report));
  const forecastProfit = forecastProfitPresentation(state.report);
  const profit = forecastProfit || profitPresentation(state.report);
  const includedOrders=orderCohortRows(state.report);
  const refundReviewCount = includedOrders.filter(needsRefundReview).length;
  const selected = [state.search && `搜索“${state.search}”`, statusNames[state.status] || state.status].filter(Boolean).join(' · ');
  const onlyNotAccrued = state.report.orders?.length > 0 && state.report.orders.every(notAccrued) && !numeric(summary.netAccrual);
  const noEnteredCost = summary.missingCostSkuCount > 0 && summary.knownCost === 0;
  return `<div class="ledger-overview">${selected ? `<div class="notice info">当前指标已应用订单筛选：${esc(selected)}<button class="text-button" data-action="clear-filters">清除筛选</button></div>` : ''}
    ${overviewProfitView(state.report, profit)}
    <section class="metrics" aria-label="经营指标">
      ${effectiveOrderSalesMetrics(state.report)||shopMetric(cashBasis ? '买家付款（已登记）' : '销售入账', onlyNotAccrued ? null : summary.sales, onlyNotAccrued ? '暂入账，平台尚无财务流水' : `所选期间 <b>${num(summary.orderCount)}</b> 个订单`, 'trend')}
      ${shopMetric(cashBasis ? '已登记平台收支净额' : '平台净入账', summary.netAccrual, cashBasis ? '有日期的付款、退款与净服务费；不等同银行结算' : state.dateBasis === 'order' ? '订单已同步入账及所选日期店铺收支合计' : '含全部平台入账及合同资金抵销', 'wallet')}
      ${yandexOrders ? shopMetric('订单退款及退回扣款',state.report.orderRefunds?.refundAmount,orderRefundNote(state.report.orderRefunds),'wallet') : shopMetric('退款金额', summary.refundAmount, `平台实际退款支出；退款冲回 ${money(summary.refundReversal,true)} · 净退款 ${money(summary.refundNet,true)}`, 'wallet')}
      ${yandexOrders ? shopMetric('可估订单产品成本',state.report.operatingForecast?.orderOnly?.knownCost,orderCostNote(state.report),'box') : shopMetric('已填 SKU 成本', onlyNotAccrued || noEnteredCost ? null : summary.knownCost, onlyNotAccrued ? '等待平台财务流水确认' : noEnteredCost ? `<span class="warning-text">尚未填写 SKU 成本，${cashBasis ? '现金差额未扣该项' : '利润为暂估'}</span>` : summary.profitEstimated ? '<span class="warning-text">部分 SKU 成本未填，未扣该部分成本</span>' : '按实际销售数量 × 生效成本', 'box')}
    </section>
    ${nativeLedger()?'':yuanSummaryView(state.report.cnySummary, false, forecastProfit)}
    ${fundsView(state.report.funds)}
    ${cashBasis && state.dateBasis === 'order' ? '<div class="notice info">已登记现金收支按付款流水统计；订单经营参考值含尚未收款的可估订单，待核订单和未填成本列入核对说明。</div>' : ''}
    ${orderFinanceSnapshotView(state.report.orderFinanceSummary)}
    ${paymentRegisterView(state.report.paymentRegister)}
    ${ordersTrendView(state.report)}
    <div class="two-column"><section class="panel"><div class="panel-head"><div class="panel-title"><h2>${cashBasis ? '已登记平台收支趋势' : '平台净入账趋势'}</h2><p>${state.dateBasis === 'order' ? '订单按下单日、店铺费用按入账日汇总' : '按入账日汇总财务流水'} · ${ledgerUnit()}</p></div><span class="legend">净入账</span></div><div class="chart-wrap">${chart(state.report.daily || [])}</div></section><section class="panel"><div class="panel-head"><div class="panel-title"><h2>费用与成本构成</h2><p>所选期间 · 按实际入账分类</p></div></div>${costBars(summary, state.report.expenseDetails)}</section></div>
    ${expenseSummaryView(state.report.expenseSummary)}
    ${feeGroupsView(state.report.expenseDetails)}
    ${pending ? `<div class="notice warning">${icon('alert')}<span><strong>${num(pending)} 项数据需要核实。</strong> 请核对缺失的成本及财务数据。</span><button class="text-button" data-action="pending">查看待办 →</button></div>` : ''}
    ${refundReviewCount ? `<div class="notice warning">${icon('box')}<span><strong>${num(refundReviewCount)} 单需要核实退货库存。</strong> 包含尚待补齐成本的退款订单；退款不会自动冲回进货成本。</span><button class="text-button" data-action="refund-review">查看退款 →</button></div>` : ''}
    ${reportWarnings()}
    <section class="panel table-panel"><div class="panel-head"><div class="panel-title"><h2>${cashBasis ? '订单收支明细' : '订单利润明细'} <span class="muted" style="font-size:10px;margin-left:8px">${num(summary.orderCount)} 单</span></h2><p>点击订单查看原始流水与核算依据</p></div><button class="text-button" data-action="orders">全部订单 →</button></div>${orderTable(includedOrders.slice(0, 6))}<div class="table-bottom"><span>当前显示前 ${Math.min(6, includedOrders.length)} 笔订单</span><span>${state.dateBasis === 'order' ? '按下单日期选订单 · 含全部已同步入账' : '按入账日期筛选流水 · 非订单全生命周期利润'}</span></div></section></div>`;
}
function expenseSummaryRowsView(rows, details) {
  const other=(details?.groups||[]).filter(group=>group.expenseCategory==='other');
  const cells=(outflow,inflow,net,count)=>`<td class="num">${money(outflow)}</td><td class="num positive">${money(inflow)}</td><td class="num ${numeric(net)&&net<0?'positive':''}">${money(net)}</td><td class="num">${numeric(count)?num(count):'—'}</td>`;
  return rows.map(row=>{
    if(row.key!=='other')return `<tr><td>${esc(row.name||row.key)}</td>${cells(row.outflow,row.inflow,row.netExpense,row.count)}</tr>`;
    const heading=`<tr class="expense-subtotal"><td>其他具体项目小计<span class="cell-secondary">下面列明实际项目，分项已包含在小计中</span></td>${cells(row.outflow,row.inflow,row.netExpense,row.count)}</tr>`;
    if(!other.length)return heading;
    return heading+other.map(group=>`<tr class="expense-subitem"><td>${feeMeaningView(group,{compact:true})}<button class="text-button" data-fee-group="${esc(group.key)}">查看 ${num(group.entryCount)} 笔明细 →</button></td>${cells(group.outflow,group.inflow,group.netExpense,group.entryCount)}</tr>`).join('');
  }).join('');
}
function expenseSummaryView(expenses) {
  if (!expenses) return '<section class="panel expense-panel"><div class="panel-head"><div class="panel-title"><h2>花费汇总</h2><p>RUB · 从平台财务流水统计</p></div></div><div class="empty-inline">尚无花费汇总数据，请同步财务入账后查看。</div></section>';
  const missing = Number(expenses.missingCostSkuCount) || 0;
  const incomplete = !!expenses.costIncomplete || missing > 0;
  const rows = expenses.rows || [];
  const hasKnownCostRow = rows.some(row => ['cost', 'cogs', 'sku_cost', 'purchase_cost', 'knownCost'].includes(row.key));
  const cost = missing > 0 && expenses.knownCost === 0 ? '未填' : money(expenses.knownCost);
  const totalKnownOutflow = numeric(expenses.totalOutflow) && numeric(expenses.knownCost) ? expenses.totalOutflow + expenses.knownCost : null;
  return `<section class="panel table-panel expense-panel"><div class="panel-head"><div class="panel-title"><h2>花费汇总</h2><p>${ledgerUnit()} · 支出、返还与净花费分列 · 不含合同资金抵销</p></div>${missing ? `<span class="tag estimated">${num(missing)} 个 SKU 成本未填</span>` : ''}</div>${incomplete ? `<div class="notice warning expense-warning">${missing ? yandexCashBasis() ? '费用不完整：缺失 SKU 成本尚未扣除，现金收支净额不代表完整利润。' : '费用不完整，利润为暂估：没有SKU成本，当前利润未扣该项成本。' : '费用尚未完整：仅计入已知平台花费及可确认的已填成本；未入账订单尚未纳入金额，完整利润待核实。'}</div>` : ''}<div class="table-scroll"><table><thead><tr><th>费用项目</th><th class="num">支出</th><th class="num">返还 / 抵扣</th><th class="num">净花费</th><th class="num">流水笔数</th></tr></thead><tbody>${expenseSummaryRowsView(rows,state.report?.expenseDetails)}${hasKnownCostRow ? '' : `<tr><td>进货成本（已填）${missing ? '<span class="cell-secondary">缺失成本未计入</span>' : ''}</td><td class="num">${cost}</td><td class="num">—</td><td class="num">${cost}</td><td class="num">—</td></tr>`}</tbody><tfoot><tr><th>总已知净花费</th><th class="num">${money(totalKnownOutflow)}</th><th class="num positive">${money(expenses.totalInflow)}</th><th class="num">${money(expenses.netExpenses)}</th><th></th></tr></tfoot></table></div><div class="table-bottom"><span>支出合计含已填进货成本；返还单列，负净花费表示净返还</span><span>${yandexCashBasis() ? '店铺费用计入已登记收支，单笔订单不分摊' : '店铺费用计入整体利润，单笔订单不分摊'}</span></div></section>`;
}
function reportWarnings() {
  const cashBasis = yandexCashBasis();
  const summary = state.report?.summary || {};
  const warnings = state.report?.warnings || [];
  const unallocated = typeof summary.unallocated === 'number' ? summary.unallocated : summary.unallocated?.amount;
  const settlement = Number(summary.settlement) || 0;
  const allocatedSettlement = (state.report?.orders || []).reduce((total, order) => total + (numeric(order.settlement) ? order.settlement : (order.entries || []).filter(entry => entry.category === 'settlement').reduce((amount, entry) => amount + (Number(entry.amount) || 0), 0)), 0);
  const unallocatedSettlement = numeric(summary.unallocatedSettlement) ? summary.unallocatedSettlement : numeric(unallocated) && numeric(summary.unallocatedOperating) ? Math.round((unallocated - summary.unallocatedOperating) * 100) / 100 : Math.round((settlement - allocatedSettlement) * 100) / 100;
  const storeBreakdown = numeric(summary.storeExpenses) ? `店铺未分配费用 ${money(summary.storeExpenses, true)}${numeric(summary.storeIncome) ? `，店铺收入 ${money(summary.storeIncome, true)}` : ''}${numeric(summary.storeOperatingNet) ? `，经营净额 ${money(summary.storeOperatingNet, true)}` : ''}。按所选日期内的费用入账统计，已计入${cashBasis ? '已登记收支' : '整体利润'}，单笔订单不分摊。` : '';
  const text = [storeBreakdown, numeric(unallocated) && (unallocated !== 0 || unallocatedSettlement !== 0) ? `未关联订单的店铺收支合计 ${money(unallocated, true)}，其中合同资金抵销 ${money(unallocatedSettlement, true)}；合同资金抵销暂不重复计为经营费用。` : '', settlement !== 0 ? `所选范围合同资金抵销合计 ${money(settlement, true)}：影响平台净入账，暂不作为经营费用；请核对对应合同。` : '', ...warnings.map(w => typeof w === 'string' ? w : w.message || '')].filter(Boolean);
  const critical = [];
  if (state.report?.coverage?.complete === false) critical.push(`<strong>日期覆盖不全：</strong>仅计入已同步数据${state.report.coverage.missingDays ? `，${num(state.report.coverage.missingDays)} 天待同步` : ''}。`);
  if (summary.missingCostSkuCount) critical.push(`<strong>${cashBasis ? '现金差额待核' : '暂估利润'}：</strong>${num(summary.missingCostSkuCount)} 个 SKU 成本未填，尚未扣除该项成本。`);
  else if (summary.profitEstimated || !numeric(summary.profit) && numeric(summary.provisionalProfit)) critical.push(cashBasis ? '<strong>完整利润待核：</strong>当前现金收支净额未合并非现金积分与缺日期付款，不能据此认定盈利或亏损。' : '<strong>暂估利润：</strong>包含全部已知花费，正式利润尚未完整。');
  if (summary.orderDateMissingCount) critical.push(`${num(summary.orderDateMissingCount)} 个订单缺少下单日期，请更新订单时间。`);
  if (summary.notAccruedCount) critical.push(pendingSalesParts(summary) ? `${unaccruedNote(summary.notAccruedCount)}（${pendingSalesParts(summary)}）。` : `${num(summary.notAccruedCount)} 个暂入账订单尚无实际入账金额。`);
  if (summary.incompleteProfitCount) critical.push(`${num(summary.incompleteProfitCount)} 项仍待核算。`);
  return `${critical.length ? `<div class="notice warning report-critical" role="status">${icon('alert')}<div>${critical.map(message => `<span>${message}</span>`).join('')}</div></div>` : ''}${text.length ? `<details class="report-notes"><summary>核算说明与数据提示（${num(text.length)}项）</summary><ul>${text.map(message => `<li>${esc(message)}</li>`).join('')}</ul></details>` : ''}`;
}
function chart(daily) {
  if (!daily.length) return '<div class="chart-empty">这个账期还没有入账记录</div>';
  const data = [...daily].sort((a, b) => a.date.localeCompare(b.date));
  const w = 620, h = 205, left = 52, right = 16, top = 20, bottom = 31;
  const values = data.map(d => d.netAccrual);
  const known = values.filter(numeric);
  if (!known.length) return '<div class="chart-empty">这个账期还没有入账记录</div>';
  let max = Math.max(0, ...known), min = Math.min(0, ...known);
  if (max === min) { max += 10; min -= 10; }
  const range = max - min;
  const { dates, first, last, at } = chartTimeline(data, left, w - right);
  const x = i => at(dates[i]);
  const y = value => top + (max - value) / range * (h - top - bottom);
  const segments = [];
  values.forEach((value, i) => {
    if (!numeric(value)) return;
    if (i === 0 || !numeric(values[i - 1]) || dates[i] - dates[i - 1] !== DAY_MS) segments.push([]);
    segments.at(-1).push([x(i), y(value)]);
  });
  const ticks = Array.from({ length: 4 }, (_, i) => min + (range * i / 3));
  const labelDays = [...new Set(Array.from({ length: 4 }, (_, i) => first + Math.round((last - first) / DAY_MS * i / 3) * DAY_MS))];
  const compact = value => Math.abs(value) >= 10000 ? `${(value / 10000).toFixed(1)}万` : Math.round(value).toLocaleString('zh-CN');
  const svg = `<svg class="chart-svg" viewBox="0 0 ${w} ${h}" aria-hidden="true"><defs><linearGradient id="chart-fill" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#4d7eed" stop-opacity=".13"/><stop offset="100%" stop-color="#4d7eed" stop-opacity=".01"/></linearGradient></defs>${ticks.map(t => `<line class="grid" x1="${left}" x2="${w-right}" y1="${y(t)}" y2="${y(t)}"/><text x="${left-12}" y="${y(t)+3}" text-anchor="end">${compact(t)}</text>`).join('')}${segments.map(segment => {
    const [x1, y1] = segment[0];
    if (segment.length === 1) return `<circle cx="${x1}" cy="${y1}" r="3" fill="#527eeb"/>`;
    const points = segment.map(point => point.join(','));
    return `<path d="M${x1},${y(0)} L${points.join(' L')} L${segment.at(-1)[0]},${y(0)} Z" fill="url(#chart-fill)"/><polyline class="line" points="${points.join(' ')}"/>`;
  }).join('')}${labelDays.map(day => `<text x="${at(day)}" y="${h-8}" text-anchor="middle">${new Date(day).toISOString().slice(5,10).replace('-', '/')}</text>`).join('')}</svg>`;
  return interactiveChart(svg, data, [['netAccrual', '平台净入账', 'total-spend']], { left, right: w - right, top, bottom: h - bottom }, '每日平台净入账趋势，金额单位卢布');
}
function otherFeesInline(details) {
  const groups=(details?.groups||[]).filter(group=>group.category==='other').sort((a,b)=>Math.abs(b.netAmount)-Math.abs(a.netAmount));
  if(!groups.length)return '';
  return `<div class="other-fees-inline"><p>这项合计由以下实际收支组成：</p><ul>${groups.slice(0,5).map(group=>`<li><button class="text-button" data-fee-group="${esc(group.key)}">${esc(group.label)}</button><span class="${group.netAmount<0?'negative':'positive'}">${money(group.netAmount,true)}</span></li>`).join('')}</ul>${groups.length>5?`<button class="text-button" data-fee-category="other">查看全部 ${num(groups.length)} 项和逐笔原因 →</button>`:''}<p>以上为合计中的分项，不重复计算。</p></div>`;
}
function costBars(summary, details) {
  const rows = [['平台佣金', summary.commission, ''], ['物流费用', summary.logistics, 'logistics'], ['其他平台项目合计', summary.other, 'other'], ['已填 SKU 成本', summary.missingCostSkuCount > 0 && summary.knownCost === 0 ? null : numeric(summary.knownCost) ? -summary.knownCost : null, 'cogs']];
  const settlement = summary.settlement;
  const max = Math.max(1, ...rows.map(r => Math.abs(r[1] || 0)));
  return `<div class="cost-bars">${rows.map(([label, value, cls]) => `<div class="cost-bar-row" tabindex="0" data-cost-chart-bar aria-label="${label} ${money(value, true)}"><div class="cost-bar-label"><span>${label}${cls==='other'?' <button class="text-button" data-fee-category="other">查看明细 →</button>':''}</span><strong>${money(value, true)}</strong></div><div class="cost-bar-track"><div class="cost-bar-fill ${cls}" style="width:${Math.min(100, Math.abs(value || 0) / max * 100)}%"></div></div><div class="chart-tooltip cost-bar-tooltip" aria-hidden="true"><div><span><i></i>${label}</span><b>${money(value, true)}</b></div></div>${cls==='other'?otherFeesInline(details):''}</div>`).join('')}<div class="settlement-note"><div class="cost-bar-label"><span>合同资金抵销</span><strong>${money(settlement, true)}</strong></div><p>影响平台净入账，暂不作为经营费用；请核对对应合同。</p></div><div class="panel-note">负数表示扣费，正数表示返还。退款净入账 ${money(summary.refunds, true)}；各类收支均保留平台原始正负号。</div></div>`;
}
function orderNumberLabel(order) {
  if(currentShop().platform==='wb')return order.marketplaceOrderId?'WB 发货单 '+order.marketplaceOrderId:'WB 对账 RID '+order.postingNumber;
  return order.postingNumber || '未关联订单';
}
function wbPriceSourceLabel(product) {
  const names={'wb.marketplace.price':'WB 买家折后参考价','wb.marketplace.convertedPrice':'WB 买家折后参考价（卖家币种）','wb.marketplace.price.cnyRate':'人民币买家折后参考价按店铺汇率折算','wb.marketplace.convertedPrice.cnyRate':'WB 买家折后参考价（人民币）按店铺汇率折算','wb.analytics.sellerPrice':'WB 订单动态卖家价','wb.analytics.sellerPrice.cnyRate':'WB 订单动态人民币卖家价'};
  return names[product.orderSalesSource] || 'WB 订单数据';
}
function wbBeforeFees(order, estimate) {
  if (!notAccrued(order) || !estimate || estimate.available || estimate.excluded || order.cancelledOrder || order.cancelledBeforeShipment ||
      estimate.missingQuantity || estimate.missingPrice || !numeric(order.wbOrderAmount) || missingOrderCost(order)) return null;
  const cost = order.registeredSkuCost?.amount;
  if (!numeric(cost)) return null;
  return (Math.round(order.wbOrderAmount * 100) - Math.round(cost * 100)) / 100;
}
function wbNativeYuan(order) {
  const products=order.platformProducts || [];
  if (!products.length || !products.every(p=>p.wbSellerPrice?.currency==='CNY' && /^\d+(\.\d{1,2})?$/.test(String(p.wbSellerPrice.amount)))) return null;
  return products.reduce((sum,p)=>sum+Math.round(Number(p.wbSellerPrice.amount)*100),0)/100;
}
function wbReferenceCell(order) {
  const products = order.platformProducts || [];
  const source = numeric(order.wbOrderAmount) && products.length === 1 ? wbPriceSourceLabel(products[0]) : '';
  const subtotal = wbBeforeFees(order, orderEstimate(order));
  const native=wbNativeYuan(order);
  const label=yuanShop()?(numeric(native)?'WB 订单参考价 · 原币 CNY':numeric(order.wbOrderAmount)?'按店铺汇率折合人民币':''):source;
  return `<td class="num">${shopMoney(order.wbOrderAmount,yuanShop(),native)}${label ? `<span class="cell-secondary">${esc(label)}</span>` : ''}${numeric(subtotal) ? `<span class="cell-secondary">扣货物成本后 ${shopMoney(subtotal,yuanShop())} · 未扣平台费用</span>` : ''}</td>`;
}
function wbOrderPriceView(order){
  if(currentShop().platform!=='wb'||!order.platformProducts?.length)return '';
  const lines=order.platformProducts.filter(product=>product.orderSales!=null||product.wbMarketplacePrice).map(product=>{
    const price=product.wbMarketplacePrice?.original;
    const code={156:'CNY',643:'RUB',840:'USD',933:'BYN'}[price?.currencyCode]||('ISO '+price?.currencyCode);
    const original=price&&(price.currencyCode!==643||yuanShop())?` · 买家折后参考价 ${esc(price.amount)} ${esc(code)}`:'';
    const value=product.orderSales==null?null:Number(product.orderSales);
    const seller=product.wbSellerPrice;
    const quote=seller?` · ${seller.source==='wb.analytics.sellerPrice'?'卖家折后价':'订单原币参考价'} ${esc(seller.amount)} ${esc(seller.currency)}`:'';
    return `<li>SKU ${esc(product.sku)} · 账本金额 ${money(value,true)} · ${esc(wbPriceSourceLabel(product))}${original}${quote}</li>`;
  });
  if(!lines.length)return '';
  return `<section class="detail-items"><h3>WB 订单参考价 · ${shopMoney(order.wbOrderAmount,true,wbNativeYuan(order))}</h3><ul>${lines.join('')}</ul></section>`;
}
const ozonPriceFields=[['sellerAmount','卖家销售额'],['buyerAmount','买家成交金额'],['subsidyAmount','平台补贴']];
const ozonPriceDisplay=amount=>numeric(amount)?money(amount):'<span class="cell-secondary">待平台回传</span>';
function ozonPriceDetails(order) {
  if(currentShop().platform!=='ozon')return '';
  const pricing=order.ozonPricing||{};
  const cells=(row,fields)=>fields.map(([key])=>`<td class="num">${ozonPriceDisplay(row[key])}</td>`).join('');
  const fields=[...ozonPriceFields,['discountPoints','折扣积分'],['coInvestment','平台共同出资']];
  const rows=(pricing.lines||[]).map(line=>`<tr><td>${esc(line.sku||'待回传')}</td>${cells(line,fields)}</tr>`).join('');
  const market=currentShop().sellerMarket || state.data?.settings?.ozonSellerMarket;
  const note=market==='ru'
    ? '核对买家成交金额时，可查看俄罗斯卖家后台自 2026 年 12 月 3 日起提供的订单列表和新版下载报表。「Оплачено покупателем」（买家实付）已计入地区系数和额外折扣。核对佣金上限及部分服务费、罚款时，请看订单详情中的「сумма для расчёта тарифа」（计费基数）。实际入账以财务流水为准。'
    : '卖家销售额按有效成交口径统计。卖家成交额已含 Ozon 平台补贴，扣除费用和货物成本后计入店铺利润。';
  return `<section class="detail-items"><h3>订单成交明细（${ledgerUnit()}）</h3><div class="table-scroll"><table><thead><tr><th>SKU</th>${fields.map(([,title])=>`<th class="num">${title}</th>`).join('')}</tr></thead><tbody>${rows}</tbody><tfoot><tr><th>订单合计</th>${cells(pricing,fields)}</tr></tfoot></table></div>${pricing.excluded?'<p>本单已排除出有效订单销售额。</p>':''}${pricing.partial?'<p>部分商品金额待核对。</p>':''}<p class="detail-note">${note}</p></section>`;
}
function orderTable(orders, sortable = false) {
  if (!orders.length) return '<div class="empty-inline">当前筛选下没有订单。可调整日期、搜索关键词或核算状态。</div>';
  const cashBasis = yandexCashBasis();
  const profitLabel = cashBasis ? (state.dateBasis === 'order' ? '收支参考净额' : '现金差额（待核）') : state.dateBasis === 'order' ? '订单利润' : '期间利润';
  const salesLabel = cashBasis ? '买家付款（已登记）' : '销售入账';
  const wbColumns=currentShop().platform==='wb';
  const ozonColumns=currentShop().platform==='ozon';
  const ozonByOrder=ozonColumns&&(state.report?.dateBasis??state.dateBasis)==='order';
  const priceFields=ozonByOrder?ozonPriceFields.slice(1):ozonPriceFields;
  const priceHeads=ozonColumns?priceFields.map(([key,label])=>sortable?sortHeader('orders',key,label,{number:true}):`<th class="num">${label}</th>`).join(''):'';
  const header = (key, label, options) => sortable ? sortHeader('orders', key, label, options) : `<th${options.number ? ' class="num"' : ''}>${label}${options.subtitle ? `<span class="cell-secondary">${options.subtitle}</span>` : ''}</th>`;
  return `<div class="table-scroll order-ledger-scroll" role="region" aria-label="订单账本明细" tabindex="0"><table class="order-ledger-table"><thead><tr>
    <th>订单 / 商品</th>
    ${ozonByOrder?header('effectiveSales','有效订单销售额',{number:true,subtitle:'卖家销售额 · 已扣确认退款'}):''}
    ${header('profit', ozonByOrder?'订单利润（含预估）':profitLabel, {number:true})}
    ${ozonByOrder?header('operatingIncome','订单收入（含预估）',{number:true}):''}
    ${wbColumns ? header('wbOrderAmount',yuanShop()?'订单参考价（CNY）':'订单参考价（RUB）',{number:true}) : ''}
    <th>核算状态</th><th class="num">平台净入账</th><th class="num">进货成本</th>
    ${header('sales', salesLabel, {number:true})}
    ${header('orderAt', '下单时间', {subtitle:zoneName(orderZone())})}
    ${header('accrual', '入账时间', {subtitle:'平台仅提供日期'})}
    ${priceHeads}</tr></thead><tbody>${orders.map(order => {
    const item = order.items?.[0];
    const itemLabel=currentShop().platform==='wb'&&item?.sku?[item.name,'SKU '+item.sku].filter(Boolean).join(' · '):(item?.name||item?.sku||'平台收支');
    const waiting = notAccrued(order);
    const awaitingFinance = wbColumns && waiting ? '<span class="cell-secondary">待财务流水</span>' : '';
    const profit = orderProfitPresentation(order);
    const effective=sortValues.orders.effectiveSales(order);
    const pricing=order.ozonPricing;
    const salesSource=order.operatingAmounts?.excluded||pricing?.excluded?'已排除':!numeric(effective)?'待平台回传':
      pricing?.source==='ozon.finance.accrual.by-day'?'平台财务流水':'平台订单成交价';
    return `<tr class="order-row" data-order="${esc(order.postingNumber)}"><td><button class="order-id" data-order="${esc(order.postingNumber)}">${esc(orderNumberLabel(order))}</button><span class="cell-secondary">${esc(itemLabel)}${order.items?.length > 1 ? ` 等 ${order.items.length} 个 SKU` : ''}</span><span class="cell-secondary">平台数量：${item ? esc(platformQuantity(order, item)) : '待平台补全'}</span></td>
      ${ozonByOrder?`<td class="num">${shopMoney(effective,true,order.operatingAmounts?.effectiveSalesCny)}<span class="cell-secondary">${salesSource}</span></td>`:''}
      <td class="num ${numeric(profit.value) ? profit.value < 0 ? 'negative' : 'positive' : ''}">${orderProfitDisplay(profit,yuanShop())}</td>
      ${ozonByOrder?`<td class="num">${shopMoney(order.operatingAmounts?.income,true,order.operatingAmounts?.incomeCny)}</td>`:''}
      ${wbColumns ? wbReferenceCell(order) : ''}
      <td>${orderStatusTags(order)}</td>
      <td class="num">${awaitingFinance || shopMoney(waiting ? null : order.netAccrual,yuanShop())}</td>
      <td class="num">${orderCostDisplay(order,yuanShop())}</td>
      <td class="num">${awaitingFinance || shopMoney(waiting ? null : order.sales,yuanShop())}</td>
      <td>${esc(orderTime(order))}${orderTimeLabel(order) !== '下单时间' ? `<span class="cell-secondary">${esc(orderTimeLabel(order))}</span>` : ''}</td><td>${esc(accrualTime(order))}</td>${ozonColumns?priceFields.map(([key])=>`<td class="num">${ozonPriceDisplay(order.ozonPricing?.[key])}</td>`).join(''):''}</tr>`;
  }).join('')}</tbody></table></div>`;
}
function orderCohortRows(report, cancelled=false) {
  const orders=report?.orders||[];
  return (report?.dateBasis??state.dateBasis)==='order' ? orders.filter(order=>Boolean(order.cancelledOrder)===cancelled) : orders;
}
function ordersView() {
  const summary = state.report.summary || {};
  const orderBasis=(state.report.dateBasis??state.dateBasis)==='order';
  const orders = sortedRows(orderCohortRows(state.report,Boolean(state.showCancelledOrders)), 'orders');
  const waiting = unaccruedCount(state.report);
  const pending = Math.max(0, (summary.pendingCount || 0) - waiting);
  const pageCount = Math.max(1, Math.ceil(orders.length / ORDER_PAGE_SIZE));
  state.orderPage = Math.min(pageCount, Math.max(1, state.orderPage));
  const offset = (state.orderPage - 1) * ORDER_PAGE_SIZE;
  const pageOrders = orders.slice(offset, offset + ORDER_PAGE_SIZE);
  const refundCount = orders.filter(needsRefundReview).length;
  const profit = profitPresentation(state.report);
  return `${ordersTabsView()}${reportWarnings()}${orderFinanceSnapshotView(state.report.orderFinanceSummary)}<section class="panel table-panel order-ledger-panel"><div class="panel-head"><div class="panel-title"><h2>订单账本</h2><p>${num(summary.orderCount)} ${orderBasis?'个未取消订单':'个订单'} · ${profit.text}</p></div><div class="order-status-counts"><span class="tag neutral">${num(pending)} 项缺数据</span><span class="tag ${waiting ? 'pending' : 'neutral'}">${pendingSalesParts(summary)?`${unaccruedNote(waiting)}（${pendingSalesParts(summary)}）`:yandexCashBasis() ? `暂入账 ${num(waiting)} 单，尚无实际流水` : unaccruedNote(waiting)}</span>${refundCount ? `<span class="tag refund_review">退款待核实 ${num(refundCount)} 单</span>` : ''}</div></div><div class="filter-row">${orderBasis && (state.showCancelledOrders || summary.excludedCancelledCount) ? `<button type="button" class="btn small" data-action="toggle-cancelled-orders" aria-pressed="${Boolean(state.showCancelledOrders)}">${state.showCancelledOrders?'返回未取消订单':`查看已取消 ${num(summary.excludedCancelledCount)} 单`}</button>`:''}<label class="search-field">${icon('search')}<span class="sr-only">搜索订单</span><input id="order-search" placeholder="${currentShop().platform==='wb'?'搜索发货单号、对账 RID、SKU 或商品名称':'搜索订单号、SKU 或商品名称'}" value="${esc(state.search)}"></label><label class="sr-only" for="order-status">核算状态</label><select id="order-status"><option value="">全部状态</option>${orderBasis?`<option value="not_accrued"${state.status==='not_accrued'?' selected':''}>${pendingSalesParts(summary)?'暂入账（销售款未全入账）':'暂入账'}</option>`:''}<option value="ready"${state.status === 'ready' ? ' selected' : ''}>${yandexCashBasis() ? '已登记（利润待核）' : '已核算'}</option><option value="pending"${state.status === 'pending' ? ' selected' : ''}>待补数据</option><option value="refund_review"${state.status === 'refund_review' ? ' selected' : ''}>退款待核实</option></select><button class="btn small quiet" id="order-search-btn">筛选</button>${state.search || state.status ? '<button class="text-button" data-action="clear-filters">清除筛选</button>' : ''}</div>${emptyPostingLookup()}${orderBasis&&state.showCancelledOrders?'<p class="detail-note">已取消订单，实际收支另列。</p>':''}${orderTable(pageOrders, true)}<div class="table-bottom order-pagination"><span>${orders.length ? `第 ${num(offset + 1)}–${num(offset + pageOrders.length)} 条，共 ${num(orders.length)} 条` : '共 0 条'} · 每页 ${ORDER_PAGE_SIZE} 条</span><nav class="pagination-controls" aria-label="订单分页"><button class="btn small" data-action="orders-prev-page" ${state.orderPage === 1 ? 'disabled' : ''} aria-label="上一页订单">上一页</button><span aria-live="polite">第 ${num(state.orderPage)} 页 / 共 ${num(pageCount)} 页</span><button class="btn small" data-action="orders-next-page" ${state.orderPage === pageCount ? 'disabled' : ''} aria-label="下一页订单">下一页</button></nav></div></section>`;
}
function missingCostsKey() { return JSON.stringify([state.activeShopId, state.data?.mode]); }
async function loadMissingCosts() {
  if (state.view !== 'costs' || !state.data) return;
  const shopId = state.activeShopId, key = missingCostsKey();
  const request = { key, status: 'loading' };
  missingCosts = request;
  renderMissingCosts();
  try {
    const result = await api('/api/costs/missing', 'GET', undefined, shopId);
    Object.assign(request, { status: 'ready', items: result.items || [], total: result.total });
    if (missingCosts === request && missingCostsKey() === key) { liveOrders.revisions.set(liveScopeKey(), String(state.data?.revision ?? '')); liveOrders.pending.delete(liveScopeKey()); }
  } catch (error) {
    Object.assign(request, { status: 'error', error: error.message });
  }
  if (missingCosts === request && missingCostsKey() === key && state.view === 'costs') renderMissingCosts();
}
function renderMissingCosts() {
  const node = $('#missing-costs');
  if (node) node.innerHTML = missingCostsView();
}
function missingCostsView() {
  const request = missingCosts?.key === missingCostsKey() ? missingCosts : null;
  const items = request?.items ?? [];
  let content = '<div class="empty-inline" role="status">正在读取待补 SKU…</div>';
  if (request?.status === 'error') content = `<div class="notice error" role="alert">${esc(request.error)}<button class="btn small" type="button" data-action="retry-missing-costs">重试</button></div>`;
  if (request?.status === 'ready') content = items.length ? `<div class="table-scroll missing-costs-scroll" tabindex="0" role="region" aria-label="待补货物成本的 SKU"><table><thead><tr><th scope="col">平台 SKU / 货号</th><th scope="col">商品名称</th><th scope="col">成本状态</th><th scope="col" class="num">受影响订单</th><th scope="col">最早缺成本日期</th><th scope="col" class="num">操作</th></tr></thead><tbody>${items.map(item => `<tr><td><span class="order-id">${esc(item.sku)}</span>${item.offerId ? `<span class="cell-secondary">${esc(item.offerId)}</span>` : ''}</td><td class="missing-cost-product">${esc(item.name || '—')}</td><td><span class="tag ${item.hasCost ? 'neutral' : 'pending'}">${item.hasCost ? '成本日期未覆盖' : '未填成本'}</span></td><td class="num">${numeric(item.missingOrderCount ?? item.orderCount) ? num(item.missingOrderCount ?? item.orderCount) : '—'}${item.unknownDateOrderCount ? `<span class="cell-secondary">${num(item.unknownDateOrderCount)} 单日期未知</span>` : ''}</td><td>${dateFormat(item.firstMissingOrderDate ?? (item.firstMissingOrderDate === undefined ? item.firstOrderDate : null))}</td><td class="num"><button class="text-button" type="button" data-fill-missing-cost="${esc(item.sku)}">补录成本 →</button></td></tr>`).join('')}</tbody></table></div>` : '<div class="empty-inline" role="status">当前店铺已同步的订单没有待补成本的 SKU。</div>';
  return `<section class="panel table-panel missing-costs-panel"><div class="panel-head"><div class="panel-title"><h2>待补货物成本</h2><p>${esc(shopName())} · 全部已同步订单，不受报表日期限制</p></div>${request?.status === 'ready' ? `<span class="tag ${items.length ? 'pending' : 'neutral'}">${num(request.total ?? items.length)} 个 SKU</span>` : ''}</div>${content}</section>`;
}
async function refreshAfterCostChange(shopId) {
  if (state.activeShopId !== shopId || !state.data) return;
  missingCosts = null;
  await Promise.all([refreshState(), loadMissingCosts()]);
}
function costsView() {
  const costs = state.data.costs || [];
  const filtered = costs.filter(c => !state.costsSearch || String(c.sku).toLowerCase().includes(state.costsSearch.toLowerCase()));
  const rate = state.data.settings?.rubPerCny ?? 10;
  const fxIsDefault = state.data.settings?.fxIsDefault ?? state.data.fxIsDefault ?? !numeric(state.data.settings?.rubPerCny);
  return `<section class="panel rate-panel"><div><h3>成本与报表汇率</h3><p>${fxIsDefault ? '当前使用默认汇率 1 CNY = 10 RUB。' : `当前手动汇率 1 CNY = ${rate} RUB。`} 留空保存可恢复默认。</p></div><form id="rate-form" class="rate-form"><span>1 CNY =</span><label class="sr-only" for="exchange-rate">每人民币兑换卢布</label><input id="exchange-rate" name="rubPerCny" type="number" min="0.000001" step="0.000001" placeholder="默认 10" value="${fxIsDefault ? '' : rate}" max="100000"><span>RUB</span><button class="btn small" type="submit">确认保存</button></form></section>
  <div id="missing-costs">${missingCostsView()}</div>
  <section class="notice info cost-download-notice"><div><strong>批量补录 SKU 成本</strong><p>下载待补成本清单，填写单价、币种和生效日期后，通过「导入 Excel / CSV」导回。未填写的单价保留为缺失，不视作 0。</p></div><a class="btn small" href="${esc(scopedUrl('/api/missing-costs.csv'))}" download>${icon('download')}下载待补成本清单</a></section><section class="panel table-panel"><div class="panel-head"><div class="panel-title"><h2>SKU 成本库</h2><p>${num(costs.length)} 条成本版本 · 优先按下单日匹配生效成本；缺少下单日期时按销售入账日</p></div><div class="cost-toolbar"><button class="btn small" data-action="import-cost">${icon('upload')}导入 Excel / CSV</button><button class="btn primary small" data-action="add-cost">${icon('plus')}添加成本</button></div></div><div class="filter-row"><label class="search-field">${icon('search')}<span class="sr-only">搜索成本 SKU</span><input id="cost-search" placeholder="按 平台 SKU 搜索" value="${esc(state.costsSearch)}"></label><a class="text-button" href="${esc(scopedUrl('/api/cost-template.xlsx'))}" download>下载 Excel 模板</a><button class="text-button" data-action="cost-template">CSV 模板</button><input id="cost-file" type="file" accept=".xlsx,.csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/csv" hidden></div>${filtered.length ? `<div class="table-scroll"><table><thead><tr><th>平台 SKU</th><th>单件进货成本</th><th>折合卢布</th><th>生效日期</th><th class="num">操作</th></tr></thead><tbody>${filtered.map(c => `<tr><td><span class="order-id">${esc(c.sku)}</span></td><td>${currencyMoney(c.unitCost, c.currency)} <span class="cell-secondary">${esc(c.currency)}</span></td><td>${c.currency === 'RUB' ? money(c.unitCost, true) : numeric(rate) ? money(c.unitCost * rate, true) : '<span class="tag pending">待设置汇率</span>'}</td><td>${dateFormat(c.effectiveFrom)}</td><td><div class="cost-actions"><button class="text-button" data-edit-cost="${esc(c.sku)}" data-effective="${esc(c.effectiveFrom)}">编辑</button><button class="text-button negative" data-delete-cost="${esc(c.sku)}" data-effective="${esc(c.effectiveFrom)}">删除</button></div></td></tr>`).join('')}</tbody></table></div>` : '<div class="empty-inline">还没有匹配的成本记录。缺 SKU 成本的利润标为暂估；可添加成本，或使用 CSV 模板批量导入。</div>'}<div class="table-bottom"><span>同一 SKU 可设置不同生效日期的成本</span><span>退款不自动冲回成本，需核实商品是否退回</span></div></section>`;
}
const pricingDrafts = new Map();
const promotionExamples = { ozon: 50, wb: 85, yandex: 80 };
const pricingMarketNames = { ru:'俄罗斯本土', cn:'中国跨境至俄罗斯' };
function pricingMarket(input) { return input?.sellerMarket || 'ru'; }
function pricingCurrency(input){return pricingMarket(input)==='cn'?'CNY':'RUB';}
function pricingPlatformName(input){return input.platform==='ozon'&&pricingMarket(input)==='cn'?'Lotmi（Ozon 跨境）':platformName(input.platform);}
function pricingFxValue(value,factor){
  if(value==null||value===''||!Number.isFinite(Number(value))||!Number.isFinite(factor)||factor<=0)return '';
  return String(Number((Number(value)*factor).toFixed(6)));
}
function pricingPlanInput(saved){
  const input=structuredClone(saved);
  if(pricingMarket(input)!=='cn'||input.priceCurrency==='CNY')return input;
  const fx=Number(input.rubPerCny??10);
  for(const key of ['advertisingCost','advertisingReferenceSalePrice']){
    if(input[key]!=null)input[key]=pricingFxValue(input[key],1/fx);
  }
  for(const fee of input.platformFees||[])fee.amount=pricingFxValue(fee.amount,1/fx);
  if(input.shipping?.mode==='manual'){
    input.shipping.tariffCurrency='CNY';
    input.shipping.baseCny=pricingFxValue(input.shipping.baseRub,1/fx);
    input.shipping.stepCny=pricingFxValue(input.shipping.stepRub,1/fx);
  }
  input.priceCurrency='CNY';
  return input;
}
function pricingDraft() {
  const id = authState.user?.id || authState.user?.username;
  if (!pricingDrafts.has(id)) {
    pricingDrafts.set(id, { input: { platform: 'ozon', sellerMarket:'ru', fulfillment:'FBS', inboundMode:'kg', costCurrency: 'CNY', rubPerCny: 10, promotionPercent: promotionExamples.ozon, platformFees: [], commissionSource: '待匹配平台类目' }, result: null, reference: '', rates: null });
  }
  return pricingDrafts.get(id);
}
function pricingPlatform(draft) { return draft.catalog?.platforms?.find(p => p.id === draft.input.platform) || {}; }
function activePricing(draft) { return state.view === 'pricing' && !!authState.user && pricingDraft() === draft; }
const safeSourceUrl = value => { try { const url = new URL(value); return url.protocol === 'https:' ? url.href : ''; } catch { return ''; } };
async function loadPricingPlans() {
  const draft = pricingDraft(), shopId = null;
  if (draft.loading) return;
  draft.loading = true;
  updatePricingPlans(draft);
  const responses = await Promise.allSettled(['/api/pricing/catalog', '/api/pricing/plans'].map(path => api(path, 'GET', undefined, shopId)));
  draft.loading = false;
  const [catalog, plans] = responses;
  draft.catalog = catalog.status === 'fulfilled' ? catalog.value : draft.catalog;
  draft.catalogError = catalog.status === 'rejected' ? catalog.reason.message : '';
  draft.plansError = plans.status === 'rejected' ? plans.reason.message : '';
  if (plans.status === 'fulfilled') draft.plans = plans.value.plans || [];
  if (activePricing(draft)) {
    const catalogArea = $('#pricing-catalog');
    if (catalogArea) { catalogArea.innerHTML = pricingCatalogView(draft); paintIcons(catalogArea); }
    paintDirectory(draft);
    const options = $('#pricing-fee-options');
    if (options) options.innerHTML = pricingFeeOptions(draft).map(fee => `<option value="${esc(fee.label)}"></option>`).join('');
    updatePricingPlans(draft);
    void showPricingComparison(draft);
  }
}
function pricingNumber(name, label, value, { min = 0, max, step = '0.01', required = false, readOnly = false, placeholder = '0' } = {}) {
  return `<label>${label}<input type="number" name="${name}" value="${esc(value ?? '')}" min="${min}"${max == null ? '' : ` max="${max}"`} step="${step}" placeholder="${esc(placeholder)}"${required ? ' required' : ''}${readOnly ? ' readonly' : ''}></label>`;
}
function pricingInboundNote(input) {
  const currency=input.costCurrency||'CNY';
  if(input.inboundMode!=='kg')return '直接按每件填写。';
  const weight=Number(input.shipping?.weightKg),rate=Number(input.inboundCost);
  if(!(weight>0))return '重量取自上方「包装重量 kg」。';
  if(!(rate>=0)||input.inboundCost==null||input.inboundCost==='')return '单件包装重量 '+weight+' kg。';
  return weight+' kg × '+rate+' '+currency+'/kg = '+Number((weight*rate).toFixed(6))+' '+currency+'/件';
}
function pricingInboundFields(input) {
  const byWeight=input.inboundMode==='kg',currency=esc(input.costCurrency||'CNY');
  return `<label>头程计价方式<select name="inboundMode"><option value="kg"${byWeight?' selected':''}>按公斤</option><option value="piece"${byWeight?'':' selected'}>按件</option></select></label>${pricingNumber('inboundCost','头程单价 '+currency+(byWeight?'/kg':'/件'),input.inboundCost,{step:'0.000001'})}<small id="pricing-inbound-note">${esc(pricingInboundNote(input))}</small>`;
}
function categoryOptionLabel(row) {
  const name=row.name || row.categoryName || '',brand=row.brand;
  return [row.categoryZh,name,typeof brand==='string' && brand!=='All' && !name.includes(brand) ? brand : ''].filter(Boolean).join(' ｜ ');
}
function directoryOptions(draft) {
  const directory=draft.directory||{}, selected=draft.selectedCategory || draft.input.officialCategoryId;
  const options=new Map((directory.items||[]).map(row=>[row.categoryId,row]));
  if(selected && !options.has(selected)) options.set(selected,{categoryId:selected,name:draft.input.category,categoryZh:draft.categoryZh});
  return '<option value="">请选择平台类目</option>'+[...options.values()].map(row=>`<option value="${esc(row.categoryId)}"${row.categoryId===selected?' selected':''}>${esc(categoryOptionLabel(row))}</option>`).join('');
}
function wbTariffNotice(status) {
  if(!status)return '';
  const parts=[];
  if(status.source==='snapshot' && status.asOf)parts.push((status.rateLimited?'限流期间使用 ':'使用 ')+status.asOf+' 核实的 WB 中国费率。');
  if(status.rateLimited){
    if(status.source==='unavailable')parts.push('WB 中国费率接口限流，账本尚无可用的官方费率。');
    if(Number.isFinite(Date.parse(status.retryAt)))parts.push('下次刷新 '+timeFormat(status.retryAt)+'（北京时间）。');
  }
  return parts.join(' ');
}
function wbPricingCooling(draft){
  return draft.input.platform==='wb' && pricingMarket(draft.input)==='cn' && Date.parse(draft.wbTariffRetryAt)>Date.now();
}
function clearWbTariffRetry(draft){
  clearTimeout(draft.wbTariffTimer);draft.wbTariffRetryAt=null;draft.wbTariffRefreshDue=false;
}
function scheduleWbTariffRetry(draft,status){
  if(!status || draft.input.platform!=='wb' || pricingMarket(draft.input)!=='cn')return;
  const next=status.rateLimited?status.retryAt:null;
  if(draft.wbTariffRetryAt===next)return;
  clearTimeout(draft.wbTariffTimer);
  draft.wbTariffRetryAt=next;
  const delay=Date.parse(next)-Date.now();
  if(!(delay>0))return;
  function retry(){
    if(draft.wbTariffRetryAt!==next)return;
    const delay=Date.parse(next)-Date.now();
    if(delay>0){
      draft.wbTariffTimer=setTimeout(retry,Math.min(2147483647,delay+100));
      return;
    }
    clearWbTariffRetry(draft);
    draft.directory=null;
    draft.wbTariffRefreshDue=true;
    if(activePricing(draft))resumeWbPricing(draft);
  }
  draft.wbTariffTimer=setTimeout(retry,Math.min(2147483647,delay+100));
}
function resumeWbPricing(draft){
  void loadPricingDirectory(draft);
  if(!draft.wbTariffRefreshDue)return;
  draft.wbTariffRefreshDue=false;
  const category=draft.selectedCategory||draft.input.officialCategoryId;
  if(draft.rates?.sku && String(draft.rates.sku)===(draft.reference||draft.input.sku))void queryPricingRates(draft);
  else if(category)void queryPricingRates(draft,'category',category);
}
function paintDirectory(draft) {
  if(!activePricing(draft))return;
  const select=$('#pricing-category-choice'),status=$('#pricing-directory-status'),more=$('[data-pricing-action=more-categories]');
  const dir=draft.directory||{};
  if(select)select.innerHTML=directoryOptions(draft);
  if(status)status.textContent=dir.error || (dir.loading?'正在读取平台目录…':dir.message || ((dir.items?.length || dir.total===0)?`已显示 ${dir.items.length} / ${dir.total} 个类目`:''));
  if(more)more.hidden=!!dir.loading || !(dir.items?.length<dir.total);
  const refresh=$('[data-pricing-action=category-rates]');
  if(refresh)refresh.disabled=!!dir.loading || wbPricingCooling(draft);
}
async function loadPricingDirectory(draft,append=false) {
  const platform=draft.input.platform,sellerMarket=pricingMarket(draft.input),query=(draft.categoryQuery||'').trim();
  const date=platform==='yandex' && sellerMarket==='ru'?draft.input.shipping?.rateDate:'';
  const key=JSON.stringify([platform,sellerMarket,query,...(date?[date]:[])]),prev=draft.directory;
  if(!append && prev?.key===key && !prev.error)return;
  const items=append && prev?.key===key ? prev.items : [];
  const dir={key,items,total:append?prev?.total:0,loading:true};
  draft.directory=dir;paintDirectory(draft);
  try {
    const params=new URLSearchParams({platform,sellerMarket,q:query,offset:String(items.length)});
    if(date)params.set('date',date);
    const data=await api('/api/pricing/rates?'+params,'GET',undefined,null);
    if(draft.directory!==dir || draft.input.platform!==platform || pricingMarket(draft.input)!==sellerMarket || (draft.categoryQuery||'').trim()!==query)return;
    if(pricingMarket(data)!==sellerMarket)throw new Error('返回的类目目录与所选卖家市场不一致，请重新查询。');
    dir.items=items.concat(data.categories||[]);dir.total=data.total??dir.items.length;
    dir.message=wbTariffNotice(data.wbTariffStatus)||data.message;
    scheduleWbTariffRetry(draft,data.wbTariffStatus);
  } catch(error){dir.error=error.message;}
  finally {dir.loading=false;if(draft.directory===dir)paintDirectory(draft);}
}
function ozonPricingPolicyNotes(input) {
  if (input.platform !== 'ozon') return '';
  const market = pricingMarket(input);
  const date = input.shipping?.rateDate || recentPeriod(1).to;
  if (market === 'cn' && date >= '2026-12-08') {
    return '<p class="pricing-template-note">Lotmi 中国跨境合同第 2.2 条规定卖家以账户币种设定商品最高价。2026 年 12 月 8 日起，第 2.3 条规定平台计算买家成交价，可高于或低于卖家最高价。第 3.1 条规定平台报酬的计算方式。请按店铺适用费率表及结算报表核对平台报酬、补差金额和币种。<a href="https://help.lotmi-market.com/zh/contracts-for-sellers/dogovor?region=CHN" target="_blank" rel="noopener noreferrer">查看 Lotmi 中国跨境合同 ↗</a></p>';
  }
  if (market !== 'ru') return '';
  const model = input.fulfillment;
  const notes = [];
  if (date >= '2026-12-04' && date <= '2028-01-31' && ['FBO', 'FBS', 'RFBS'].includes(model)) {
    notes.push('<p class="pricing-template-note"><a href="https://seller.ozon.ru/media/news/superuslovija-dlja-odezhdy-obuvi-i-aksessuarov----tolko-do-20-dekabrja/" target="_blank" rel="noopener noreferrer">服装、鞋履及配饰活动费率 27% ↗</a>。适用于符合条件的 FBO、FBS、realFBS 卖家。新卖家须在 2026 年 12 月 20 日前注册，已取得活动资格的卖家可延续至 2028 年 1 月 31 日。请在卖家后台确认适用资格及类目，测算继续使用当前选定费率。</p>');
  }
  if (date >= '2026-12-05' && model === 'FBO') {
    notes.push('<p class="pricing-template-note"><a href="https://seller.ozon.ru/media/news/fbo-obnovim-tarify-pri-priyomke-partnyorami-v-pvz/" target="_blank" rel="noopener noreferrer">FBO 合作网点入库验收费 ↗</a>。2026 年 12 月 5 日起，符合条件并通过合作自提点或收货点（ПВЗ / ППЗ）交货时，按网点实际验收日收费。每件体积不超过 5 L 收 4.50 RUB，超出部分每升加收 0.50 RUB。请按实际入库路径核对并计入费用。</p>');
  }
  if (date >= '2026-12-10' && model === 'RFBS' && input.shipping?.ozonRfbsDelivery !== 'merchant') {
    const pickup = date >= '2026-12-16' ? '12 月 16 日起，还可选 5Post 配送至 Ozon 自提点，按所选路线查询运费。' : '';
    notes.push('<p class="pricing-template-note">realFBS Standard 选择 Ozon 合作配送时，Dalli 可送货上门。请按整单商品的总体积、总重量和配送路线在卖家后台查询报价。' + pickup + '<a href="https://seller.ozon.ru/media/news/novoe-na-realfbs-kak-otpravljat-fashion-tovary-i-dostavljat-v-pvz-ozon/" target="_blank" rel="noopener noreferrer">12 月 10 日配送公告 ↗</a></p>');
  }
  if (date >= '2026-12-11') {
    notes.push('<p class="pricing-template-note">已开通「首批评价」的商品，按评价作者下单日确定规则。2026 年 12 月 11 日前下单，按商品价格的 100% 奖励积分，评价发布后即发。12 月 11 日起下单，合格评价的服务费含固定 300 RUB，浮动部分按买家使用积分前价格的 50% 加适用增值税计算。作者奖励为该价格的 50%，最多 5,000 积分。评价发布满 16 天后扣费并发积分，实际扣款请核对店铺服务报表。<a href="https://seller.ozon.ru/media/news/privlekajte-otzyvy-na-5-zvjozd-v-2-raza-deshevle/" target="_blank" rel="noopener noreferrer">首批评价过渡规则 ↗</a> · <a href="https://seller-edu.ozon.ru/libra/commissions-tariffs/legal-information/full-actual-commissions#2-28-сбор-первых-отзывов" target="_blank" rel="noopener noreferrer">服务费率第 2.28 条 ↗</a></p>');
  }
  if (date >= '2026-12-28' && ['FBO', 'FBS'].includes(model)) {
    const terms = ['2026 年 12 月 28 日起，Ozon 对遗失或损坏商品核算赔偿时，用于确定平均或最近一次售价的订单包括所有已交 Ozon 物流的订单，含途中取消、未提货订单。请按平台实际赔付金额对账。'];
    if (model === 'FBO' && date >= '2027-01-26') {
      terms.push('2027 年 1 月 26 日起，FBO 仓库可因工作量延长逐件验收时间。对账时，供货前提交的 УПД 是原始记账凭证。供货后提交 УПД 的，以验收单确认收货。');
    }
    if (date >= '2027-02-01') {
      const trigger = model === 'FBO' ? '仓库验收发现商品实物贴有重复条码' : '交运时商品卡内仍有任一重复条码';
      terms.push('2027 年 2 月 1 日起，如' + trigger + '，每件商品罚 5 RUB。卖家最先在 Ozon 添加该条码、商品有指定追溯码或 ISBN、折价品、realFBS、FBO ПВЗ，以及转店后两个账户保留同一商品条码的情形均豁免。收到通知后 7 天内可举证申诉。<a href="https://seller-edu.ozon.ru/libra/commissions-tariffs/legal-information/full-actual-commissions#2-35-штраф-за-неуникальныи-штрихкод" target="_blank" rel="noopener noreferrer">罚款条件及例外 ↗</a> ');
    }
    notes.push('<p class="pricing-template-note">' + terms.join('') + '<a href="https://seller.ozon.ru/media/news/utochnenija-v-dogovore-vozmeshhenija-shtrikhkody-i-prijomka-po-fbo/" target="_blank" rel="noopener noreferrer">Ozon 赔偿、条码与验收条款 ↗</a></p>');
  }
  return notes.join('');
}
function pricingCatalogView(draft) {
  const platform=pricingPlatform(draft), input=draft.input, market=pricingMarket(input);
  const crossborderModes={
    ozon:[{id:'RFBS',label:'FBS · 跨境卖家仓（历史 rFBS）'},{id:'FBP',label:'FBP · 跨境合作仓'},{id:'GRS',label:'GRS · 当地分销'}],
    wb:[{id:'FBS',label:'FBS · 中国跨境'}],
    yandex:[{id:'FBS',label:'FBS'},{id:'FBP',label:'FBP · 跨境合作仓'},{id:'FBS_LAST_MILE',label:'FBS Last Mile · 末段配送'}]
  };
  const modes=market==='cn'&&crossborderModes[input.platform]?crossborderModes[input.platform]:(platform.fulfillment||[]).filter(mode=>input.platform!=='wb'||!['CHINA','TURKEY','UAE'].includes(mode.id));
  if(!modes.length && input.fulfillment)modes.push({id:input.fulfillment,label:input.fulfillment});
  const links=market==='cn'?[]:(platform.links||[]);
  const anyMode=!(market==='cn'&&crossborderModes[input.platform]) && input.fulfillment && !modes.some(mode=>mode.id===input.fulfillment);
  const verified=!!(draft.rates?.sku && draft.selectedCategory);
  const selectedLabel=[draft.categoryZh,input.category].filter(Boolean).join(' ｜ ');
  const directory=`<label>搜索平台类目<input name="categorySearch" value="${esc(draft.categoryQuery||'')}" placeholder="中文或俄文关键词" autocomplete="off"></label><label>平台商品类目<select id="pricing-category-choice">${directoryOptions(draft)}</select></label>
    <div class="pricing-source"><small id="pricing-directory-status" role="status"></small><button class="text-button" type="button" data-pricing-action="more-categories" hidden>显示更多类目</button><button class="text-button" type="button" data-pricing-action="category-rates">刷新目录</button></div>`;
  return `<div class="pricing-fields"><label>卖家市场<select name="sellerMarket">${Object.entries(pricingMarketNames).map(([id,label])=>`<option value="${id}"${market===id?' selected':''}>${label}</option>`).join('')}</select></label><label>履约方式<select name="fulfillment" required><option value="" disabled${input.fulfillment?'':' selected'}>选择履约方式</option>${modes.map(mode=>`<option value="${esc(mode.id)}"${input.fulfillment===mode.id?' selected':''}>${esc(mode.label)}</option>`).join('')}${anyMode?`<option selected>${esc(input.fulfillment)}</option>`:''}</select></label>
    ${pricingNumber('commissionPriceRub','参考成交价 '+pricingCurrency(input),market==='cn'?draft.priceCny:draft.priceRub,{min:.01,placeholder:'可选，按成交价匹配费率档'})}</div>
    <div class="pricing-lookup"><label>${esc(pricingPlatformName(input))} 参考商品 SKU<input name="rateReference" value="${esc(draft.reference||'')}" maxlength="100" placeholder="有 SKU 时自动匹配类目" autocomplete="off"></label><button type="button" class="btn small" data-pricing-action="rates">${icon('search')}查询 SKU</button></div>
    <input type="hidden" name="category" value="${esc(input.category||'')}">
    ${verified?`<div class="pricing-rate-results"><strong>SKU 匹配的平台类目</strong><p>${esc(selectedLabel)}</p></div>`:`<div class="pricing-category-directory">${directory}${input.category?`<small>${esc(selectedLabel)}</small>`:''}</div>`}
    <div id="pricing-rates" aria-live="polite">${pricingRatesView(draft)}</div><div class="pricing-source">${links.map(link=>{const url=safeSourceUrl(link.url);return url?`<a class="text-button" href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(link.label)} ↗</a>`:'';}).join('')}${draft.catalogError?`<span class="negative">${esc(draft.catalogError)}</span><button type="button" class="text-button" data-pricing-action="refresh">重试</button>`:''}</div><div id="pricing-policy-notes" aria-live="polite">${pricingPolicyNotes(input)}</div>`;
}
function pricingRatesView(draft) {
  if(draft.ratesError)return `<p class="inline-error" role="alert">${esc(draft.ratesError)}</p>`;
  const data=draft.rates;if(!data)return '';
  const rate=(data.options||data.rates||[]).find(row=>row.fulfillment===draft.input.fulfillment);
  const source=safeSourceUrl(rate?.sourceUrl || data.sourceUrl || data.url),product=safeSourceUrl(data.productUrl);
  const modelNote=data.modelNotes?.[draft.input.fulfillment], modelSource=safeSourceUrl(data.modelSourceUrl);
  const bands=(data.bands||[]).filter(b=>b.rates?.some(r=>r.fulfillment===draft.input.fulfillment));
  const bandText=bands.map(b=>bandLabel(b)+' ₽：'+b.rates.find(r=>r.fulfillment===draft.input.fulfillment).commissionPercent+'%').join(' · ');
  const notice=wbTariffNotice(data.wbTariffStatus);
  const message=rate && notice?notice:[data.message,notice].filter(Boolean).join(' ');
  return `<div class="pricing-rate-results">${product?`<a href="${esc(product)}" target="_blank" rel="noopener noreferrer">${esc(data.productName||'平台商品')} · SKU ${esc(data.sku)} ↗</a>`:''}${message?`<p>${esc(message)}</p>`:''}${data.platform==='wb'&&data.sku&&!data.categoryId?'<button type="button" class="text-button" data-pricing-action="find-wb-category">改为按 WB 类目查询</button>':''}${modelNote&&modelNote!==data.message?`<p>${esc(modelNote)}</p>`:''}${modelNote&&modelSource?`<a href="${esc(modelSource)}" target="_blank" rel="noopener noreferrer">跨境履约规则 ↗</a>`:''}${bandText?`<p>${esc(draft.input.fulfillment)} 成交价档 · ${esc(bandText)}</p>`:''}${source?`<a href="${esc(source)}" target="_blank" rel="noopener noreferrer">${esc(pricingMarketNames[pricingMarket(draft.input)])} · ${esc(data.source||'官方费率表')} ↗</a>`:''}${data.asOf?' · '+esc(dateFormat(data.asOf)):''}</div>`;
}
function bandLabel(b) {
  return b.label || (b.minExclusive!=null?'> '+b.minExclusive+' ':'') + (b.maxInclusive!=null?'≤ '+b.maxInclusive:'以上');
}
function pricingFeeOptions(draft) {
  if(pricingMarket(draft.input)==='cn')return [];
  const platform = pricingPlatform(draft), fulfillment = draft.input.fulfillment;
  return (platform.fees || []).filter(fee => !fee.fulfillment || fee.fulfillment === fulfillment || Array.isArray(fee.fulfillment) && fee.fulfillment.includes(fulfillment));
}
let isOzonPublicFee = () => false;
function pricingFeesView(draft) {
  const hints = pricingFeeOptions(draft);
  const cn=pricingMarket(draft.input)==='cn';
  const confirmation=cn?`<label class="check"><input type="checkbox" name="crossborderFeesConfirmed"${draft.input.crossborderFeesConfirmed===true?' checked':''}>已按跨境合同核对附加费</label><small>无附加费时，勾选后按 0 计入。</small>`:'';
  const feeFields = (fee, index) => {
    const automatic = !cn && (draft.input.platform==='ozon' && isOzonPublicFee(fee) || draft.input.platform==='yandex' && /^Yandex (代收|打款|末端配送|FBY 仓储|平台配送)/.test(fee.label));
    if (automatic) {
      const inputs=[['feeLabel',fee.label],['feeAmount',fee.amount],['feePercent',fee.percent]]
        .map(([key,value])=>`<input type="hidden" name="${key}" value="${esc(value??'')}">`).join('');
      return `<div class="pricing-fee-row" data-pricing-fee>${inputs}<span>${esc(fee.label)}</span><span>${Number(fee.percent)?num(fee.percent)+'%':money(Number(fee.amount),true)}</span><small>平台规则</small></div>`;
    }
    return `<div class="pricing-fee-row" data-pricing-fee><label>费用项<input name="feeLabel" list="pricing-fee-options" maxlength="80" value="${esc(fee.label ?? '')}" placeholder="例如配送费"></label>${pricingNumber('feeAmount', '固定 '+pricingCurrency(draft.input)+' / 件', fee.amount,{placeholder:'待填'})}${pricingNumber('feePercent', '占成交额 %', fee.percent, { max: 100,placeholder:'待填' })}<button type="button" class="icon-button" data-pricing-action="remove-fee" data-index="${index}" aria-label="移除此费用" title="移除此费用">${icon('close')}</button></div>`;
  };
  return `${hints.length ? `<p class="pricing-template-note">${hints.map(fee => esc(fee.label)).join('、')}。按平台类目核对，填入实际费率。</p>` : ''}<datalist id="pricing-fee-options">${hints.map(fee => `<option value="${esc(fee.label)}"></option>`).join('')}</datalist>${(draft.input.platformFees || []).map(feeFields).join('')}<div class="pricing-source"><button type="button" class="text-button" data-pricing-action="add-fee">${icon('plus')}添加费用项</button>${hints.length ? '<button type="button" class="text-button" data-pricing-action="add-template">添加平台费用模板</button>' : ''}</div>${confirmation}`;
}
const pricingShippingFields = ['lengthCm', 'widthCm', 'heightCm', 'weightKg', 'basis', 'baseUnits', 'baseRub', 'stepUnits', 'stepRub', 'rounding', 'multiplier', 'baseCny','stepCny','volumeWeightDivisor', 'warehouse', 'source', 'rateDate', 'maxWeightKg', 'maxLongestCm', 'maxSumCm', 'categoryId', 'referenceSalePrice', 'yandexPayout','yandexDbsPayment','yandexOrderType','ozonHandover', 'ozonDispatchWindow', 'ozonRfbsDelivery', 'ozonManualCoverage'];
const appliedShippingModes = ['ozon','ozon-route','wb','wb-cn','yandex'];
const packageMeasurements = ['lengthCm','widthCm','heightCm','weightKg'];
function wbChinaShipping(input) {
  return input.platform==='wb' && pricingMarket(input)==='cn';
}
function pricingPolicyNotes(input) {
  if (input.platform !== 'wb') return ozonPricingPolicyNotes(input);
  if (pricingMarket(input) !== 'ru') return '';
  const date = input.shipping?.rateDate || recentPeriod(1).to;
  const handling = input.fulfillment === 'FBW' && date >= '2026-12-08'
    ? '<p class="pricing-template-note">12 月 8 日起，部分自提点（ПВЗ）、收货点（ППТ）及分拣中心（СЦ）对 FBW 入库收取处理费。箱、保险箱及逐件托盘按 1.70 RUB/升，整托按 500 RUB/托，均须乘以交接点处理系数。合作履约中心（ПФЦ）免收该项。另有交至 ПВЗ 或 ППТ 的装箱准备费，按实际验收数量收取 5 RUB/件。<a href="https://seller.wildberries.ru/instructions/ru/ru/material/receipt-of-goods" target="_blank" rel="noopener noreferrer">查看 WB 入库计费规则 ↗</a></p>'
    : '';
  if (date < '2026-12-11') return handling;
  const status = date < '2026-12-26'
    ? '所选日期适用第 104 版合同。以下第 105 版条款将于 2026 年 12 月 26 日生效。'
    : '2026 年 12 月 26 日起，俄区适用第 105 版合同。';
  const notes = ['俄罗斯卖家销往俄境外、当地法律指定 WB 或其合作方代缴增值税或其他间接税时，WB 可在卖家零售价上加收税款。卖家货款和平台佣金基数均排除这笔税差。请用卖家折后价核对；仅有买家折后价时，卖家计费基数待核（第 5.15、12.12 条）。'];
  if (input.fulfillment === 'FBW') {
    notes.push('FBW 入库处理费按创建供货单时所选交接点的处理系数核算。改在其他交接点交货时，按实际交接点的适用系数核对（第 13.2.2 条）。');
  }
  if (['DBS', 'EDBS', 'C&C'].includes(input.fulfillment)) {
    notes.push('本履约方式允许符合条件的全新商品因轻微瑕疵或包装破损降价销售。请核对允许折售的类目，在商品卡注明瑕疵并附实拍图，按折后售价测算（第 4.2.2 条）。');
  }
  return handling + `<div class="pricing-template-note"><strong>${status}</strong>${notes.map(note => `<p>${note}</p>`).join('')}<a href="https://static-basket-02.wbbasket.ru/vol20/offers/prd/product/105/d0a940a1-b943-490d-9196-5880ea6b637b.pdf" target="_blank" rel="noopener noreferrer">查看 WB 俄罗斯第 105 版合同 ↗</a></div>`;
}
function yandexPaymentFields(draft){
  if(draft.input.platform!=='yandex' || pricingMarket(draft.input)==='cn')return '';
  const values=draft.input.shipping||{};
  const select=(name,label,rows)=>`<label>${label}<select name="shipping_${name}"><option value="">请选择</option>${rows.map(([key,text])=>`<option value="${key}"${values[name]===key?' selected':''}>${text}</option>`).join('')}</select></label>`;
  const payout=select('yandexPayout','平台打款周期',[['daily','每日'],['week1','每周 · 延后 1 周'],['week2','每周 · 延后 2 周'],['week4','每周 · 延后 4 周']]);
  const dbs=select('yandexDbsPayment','DBS 收款方式',[['market','通过 Yandex 收款'],['direct','买家直接付给卖家']]);
  const orderType=['FBY','FBS'].includes(draft.input.fulfillment)
    ? `<label>订单类型<select name="shipping_yandexOrderType">${[['retail','普通零售'],['b2b','法人买家'],['laas','LAAS 物流服务']].map(([key,text])=>`<option value="${key}"${(values.yandexOrderType||'retail')===key?' selected':''}>${text}</option>`).join('')}</select></label>` : '';
  return `<div class="pricing-fields">${payout}${dbs}${orderType}</div>`;
}
function useOzonRoute(draft) {
  return pricingMarket(draft.input)==='ru' && draft.input.platform==='ozon' && ['FBS','FBO'].includes(draft.input.fulfillment);
}
function automaticShipping(draft) {
  if(wbChinaShipping(draft.input))return true;
  if(pricingMarket(draft.input)==='cn')return false;
  const mode = draft.input.shipping?.mode;
  if(draft.input.platform==='wb')return mode==='wb';
  return draft.shippingPreference === 'auto' || (!mode && !draft.id) || appliedShippingModes.includes(mode);
}
function shippingQueryHint(draft) {
  const input=draft.input, s=input.shipping||{};
  if(wbChinaShipping(input)){
    if(!packageMeasurements.every(key=>Number.isFinite(Number(s[key])) && Number(s[key])>0))return '请填写包装长、宽、高和重量。';
    if(!(Number(input.rubPerCny)>0))return '请填写有效的人民币兑卢布汇率。';
    return '';
  }
  if(pricingMarket(input)==='cn')return '跨境运费需使用当前线路适用的承运报价。';
  if(input.platform==='yandex' && ['FBY','FBS'].includes(input.fulfillment)){
    if(!['lengthCm','widthCm','heightCm'].every(k=>Number(s[k])>0))return '请填写包装长宽高。';
    return Number(draft.priceRub)>0?'':'请填写参考成交价 RUB。';
  }
  if (!useOzonRoute(draft)) return '此履约方式的运费取决于仓库或承运合同，请填写适用运费。';
  if (!['lengthCm','widthCm','heightCm'].every(k=>Number(s[k])>0)) return '请填写外包装长、宽、高。';
  if (!['low','high'].includes(s.priceBand)) return '请选择商品实际成交价档。';
  return '';
}
function pricingShippingIssue(draft) {
  if(wbChinaShipping(draft.input)){
    if(draft.input.shipping?.mode==='wb-cn' && draft.input.shipping.quote?.available)return '';
    return draft.shippingError || draft.shippingRates?.message || shippingQueryHint(draft) || (draft.shippingLoading?'正在读取 WB 跨境运费。':'等待 WB 中国跨境运费报价。');
  }
  if (draft.input.shipping?.mode==='ozon' && draft.input.shipping.quote?.kind!=='current-upper') return '旧方案使用了历史运费，重新测算前请选择平台或承运商报价。';
  if (!automaticShipping(draft) || appliedShippingModes.includes(draft.input.shipping?.mode)) return '';
  if (!draft.shippingChosen && !['lengthCm','widthCm','heightCm','weightKg'].some(k=>draft.input.shipping?.[k])) return '';
  return draft.shippingError || shippingQueryHint(draft) || (draft.shippingLoading ? '正在读取平台运费。' : '运费待确认，请选择适用报价或手填费率。');
}
function ozonRouteFields(draft) {
  if (draft.input.platform !== 'ozon' || pricingMarket(draft.input)==='cn') return '';
  const s=draft.input.shipping||{},options=draft.routeOptions;
  const choice=(key,label,options)=>`<label>${label}<select name="shipping_${key}"><option value="">请选择</option>${options.map(([id,text])=>`<option value="${id}"${s[key]===id?' selected':''}>${text}</option>`).join('')}</select></label>`;
  const handover=choice('ozonHandover','FBS 交接方式',[['sort-piece','分拣中心 · 逐件或委托验收'],['sort-self','分拣中心 · 自助验收'],['sort-presorted','分拣中心 · 符合条件的预分拣货件'],['pickup','自提点或收货点（ПВЗ / ППЗ）'],['other','上门揽收或其他服务']]);
  const delivery=choice('ozonRfbsDelivery','realFBS 配送方式',[['merchant','卖家自送或自签承运商'],['ozon-partner-own-pickup','Ozon Partners · Ozon 负责末段'],['ozon-partner-pickup','Ozon Partners · 合作方负责末段']]);
  const coverage=s.mode==='manual'?choice('ozonManualCoverage','承运报价包含的环节',[['outbound','仅正向运输'],['through-delivery','运输及末段配送'],['all-in','运输、末段配送及交接']]):'';
  const dispatch=choice('ozonDispatchWindow','FBS 发货时长',[['standard','不超过 6 小时'],['seven','7 小时'],['long','超过 17.5 小时'],['other','其他时长（按上限预算）']]);
  const conditions=`<div class="pricing-fields">${handover}${dispatch}${delivery}${coverage}</div>`;
  const select=(field,label,values)=>`<label>${label}<select name="shipping_${field}"><option value="">所有集群（按最高运价）</option>${[...new Set([...(values||[]),s[field]])].filter(Boolean).map(v=>`<option value="${esc(v)}"${s[field]===v?' selected':''}>${esc(options?.labels?.[v]?v+'（'+options.labels[v]+'）':v)}</option>`).join('')}</select></label>`;
  if (!useOzonRoute(draft) || !automaticShipping(draft)) return conditions;
  return `${conditions}<label>商品实际成交价档<select name="shipping_priceBand"><option value="">请选择成交价档</option><option value="low"${s.priceBand==='low'?' selected':''}>不超过 300 RUB</option><option value="high"${s.priceBand==='high'?' selected':''}>超过 300 RUB</option></select></label><div class="pricing-fields" id="ozon-route-clusters">${select('fromCluster','发货集群',options?.origins)}${select('toCluster','目的集群',options?.destinations)}</div><p class="field-help">官方运价表 · 正向运输，末端及交接费用需另计。</p>`;
}
async function loadOzonRouteOptions(draft) {
  if (!activePricing(draft) || !automaticShipping(draft) || !useOzonRoute(draft) || draft.routeOptions || draft.routeOptionsLoading) return;
  const request={};draft.routeOptionsLoading=request;
  try {
    const options=await api('/api/pricing/ozon-route?options=1&sellerMarket=ru','GET',undefined,null);
    if(draft.routeOptionsLoading!==request)return;
    if (!Array.isArray(options.origins)||!Array.isArray(options.destinations)) return;
    draft.routeOptions=options;
    const box=$('#pricing-ozon-route');
    if (activePricing(draft)&&useOzonRoute(draft)&&box) box.innerHTML=ozonRouteFields(draft);
  } catch {
    if (draft.routeOptionsLoading===request&&activePricing(draft)&&useOzonRoute(draft)) {
      draft.shippingError='集群清单加载失败，请重新查询运费。';
      updateShippingPanel(draft);
    }
  } finally {if(draft.routeOptionsLoading===request)draft.routeOptionsLoading=false;}
}
function pricingShippingView(draft) {
  const s = draft.input.shipping || {}, mode = s.mode || 'off', platform = draft.input.platform;
  const crossBorder=pricingMarket(draft.input)==='cn';
  const automatic = automaticShipping(draft), manual = mode === 'manual';
  const docs = { ozon:'https://seller.ozon.ru/media/money/kak-poschitat-rashody-na-hranenie-i-dostavku-tovarov/', wb:'https://dev.wildberries.ru/api/swagger/yaml/en/10-rates.yaml', yandex:'https://yandex.ru/dev/market/partner-api/doc/ru/reference/tariffs/calculateTariffs' };
  const field = (key,title,options={}) => pricingNumber('shipping_'+key,title,s[key] ?? (mode==='yandex'?s.quote?.[key]:undefined) ?? '',{step:'0.000001',placeholder:'待填写',...options});
  const dims = [['lengthCm','包装长 cm'],['widthCm','包装宽 cm'],['heightCm','包装高 cm'],['weightKg','包装重量 kg']];
  if(wbChinaShipping(draft.input)){
    const measurements=dims.map(([key,title])=>field(key,title,{min:'.000001',required:true})).join('');
    return `<h3>包装尺寸与平台运费</h3><div class="pricing-fields pricing-dimensions">${measurements}</div><div id="pricing-shipping-rates" role="status">${pricingShippingRatesView(draft)}</div>`;
  }
  const date = s.rateDate || recentPeriod(1).to;
  const manualRules = !manual ? '' : `<div class="pricing-shipping-tariff"><div class="pricing-fields"><label>仓库 / 配送渠道<input name="shipping_warehouse" value="${esc(s.warehouse||'')}" required maxlength="200"></label><label>费率来源<input name="shipping_source" value="${esc(s.source||'')}" required maxlength="300"></label></div><div class="pricing-fields"><label>计费依据<select name="shipping_basis">${[['volume','体积 L'],['weight','实际重量 kg'],['chargeableWeight','实重与体积重取较大值'],['fixed','该包装规格的固定运费']].map(([id,label])=>`<option value="${id}"${(s.basis||'volume')===id?' selected':''}>${label}</option>`).join('')}</select></label>${field(crossBorder?'baseCny':'baseRub','首段 / 固定运费 '+pricingCurrency(draft.input),{required:true})}${field('multiplier','费率乘数',{required:true,min:'.000001',placeholder:'1'})}</div>${s.basis!=='fixed'?`<div class="pricing-fields">${field('baseUnits','首段包含 L / kg',{required:true,min:'.000001'})}${field('stepUnits','每续段 L / kg',{required:true,min:'.000001'})}${field(crossBorder?'stepCny':'stepRub','每续段运费 '+pricingCurrency(draft.input),{required:true})}<label>续段计费<select name="shipping_rounding"><option value="exact">按实际数量</option><option value="ceil"${s.rounding==='ceil'?' selected':''}>每续段向上取整</option></select></label></div>`:''}${s.basis==='chargeableWeight'?field('volumeWeightDivisor','体积重除数 cm³/kg',{required:true,min:'.000001'}):''}<details><summary>包裹上限（可选）</summary><div class="pricing-fields">${field('maxWeightKg','最大重量 kg')}${field('maxLongestCm','最长边 cm')}${field('maxSumCm','三边和 cm')}</div></details></div>`;
  return `<h3>包装尺寸与平台运费</h3><div class="pricing-fields pricing-dimensions">${dims.map(([key,title])=>field(key,title,{min:'.000001',required:manual})).join('')}</div><div class="pricing-fields"><label>运费计算<select name="shipping_mode">${platform==='wb'?(mode==='wb'?'<option value="auto" selected>已保存的 WB 仓库费率</option>':''):crossBorder?'':`<option value="auto"${automatic?' selected':''}>自动查询平台运费</option>`}<option value="manual"${manual?' selected':''}>按后台 / 承运商费率计算</option><option value="off"${!automatic&&!manual?' selected':''}>只保存包装参数</option></select></label><label>费率日期<input type="date" name="shipping_rateDate" value="${esc(date)}"${manual?' required':''}></label></div>${!crossBorder&&platform==='yandex'&&automatic?`<div class="pricing-fields">${field('categoryId','Yandex 叶子类目编号',{step:'1',min:'1'})}${field('referenceSalePrice','运费参考成交价 RUB',{min:'.01',step:'.01'})}</div>`:''}${yandexPaymentFields(draft)}<div id="pricing-ozon-route">${ozonRouteFields(draft)}</div><div class="pricing-source">${crossBorder?'':`<a class="text-button" href="${esc(docs[platform])}" target="_blank" rel="noopener noreferrer">查看平台运费规则 ↗</a>`}${automatic&&platform!=='wb'?`<button type="button" class="btn small" data-pricing-action="shipping-rates"${draft.shippingLoading?' disabled':''}>${draft.shippingLoading?'查询中…':'重新查询运费'}</button>`:''}</div><div id="pricing-shipping-rates" role="status">${automatic?pricingShippingRatesView(draft):platform==='wb'&&!crossBorder&&!manual?'请按所选履约方式填写仓库或承运商报价，运费待填时先显示参考价。':''}</div>${manualRules}`;
}
function pricingShippingRatesView(draft) {
  if (draft.shippingError) return `<p class="inline-error" role="alert">${esc(draft.shippingError)}</p>${wbChinaShipping(draft.input)&&!shippingQueryHint(draft)?'<button type="button" class="text-button" data-pricing-action="shipping-rates">重试查询运费</button>':''}`;
  const data = draft.shippingRates;
  if (draft.shippingLoading) return '<p class="field-help">正在查询运费…</p>';
  if(wbChinaShipping(draft.input)){
    const quote=data||draft.input.shipping?.quote;
    if(!quote)return `<p class="field-help">${esc(shippingQueryHint(draft)||'等待 WB 跨境运费报价。')}</p>`;
    const url=safeSourceUrl(quote.sourceUrl);
    const edition=[quote.source,quote.asOf].filter(Boolean).join(' · ');
    const source=url?`<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(edition||'WB 中国官方运费规则')} ↗</a>`:esc(edition);
    const route=[quote.route,quote.formula].filter(Boolean).join(' · ');
    const amount=quote.available?`<strong>预估跨境运费 ${currencyMoney(quote.amountCny,'CNY')} / 件</strong>`:'<strong>跨境运费待核</strong>';
    return `<p>${amount}</p>${route?'<p class="field-help">'+esc(route)+'</p>':''}${quote.message?'<p class="field-help">'+esc(quote.message)+'</p>':''}${source?'<p class="field-help">'+source+'</p>':''}`;
  }
  if (!data) {
    const s = draft.input.shipping;
    if (s?.mode==='ozon' && s.quote?.kind!=='current-upper') return '<p class="field-help">旧方案运费仅供回看，请重新选择平台或承运商报价。</p>';
    if (appliedShippingModes.includes(s?.mode)) return `<p class="field-help">已保存费率 · ${esc(s.source)} · ${esc(s.warehouse)} · ${esc(s.rateDate)}</p>`;
    return `<p class="field-help">${esc(shippingQueryHint(draft) || '等待查询运费。')}</p>`;
  }
  if (data.shipping?.mode==='ozon-route') return `<p><strong>预估正向运输费 ${money(data.range.maxRub,true)} / 件</strong> · 区间 ${money(data.range.minRub,true)} 至 ${money(data.range.maxRub,true)}</p><p class="field-help">${esc(data.source)} · ${esc(data.shipping.fulfillment)} · ${esc(data.shipping.rateDate)} · 末端及交接费用另计。</p>`;
  if (data.platform==='ozon') {
    const official=data.official?.kind==='current-upper'?data.official:null, selected=draft.input.shipping?.quote?.kind==='current-upper';
    const items=(data.rates||[]).map(r=>`<li>${esc(r.label)} · ${money(r.minRub,true)} 至 ${money(r.maxRub,true)}</li>`).join('');
    return `<div class="pricing-rate-results">${official?`<p>平台配送区间 ${money(official.minRub,true)} 至 ${money(official.amountRub,true)} / 件</p><button type="button" class="btn small" data-pricing-action="apply-shipping" aria-pressed="${selected}">${selected?'已选 · ':''}按官方上限定价</button>`:'<p>缺少适用的官方配送报价，请选择线路或填写承运商费率。</p>'}<p class="field-help">${esc(data.source)} · SKU ${esc(data.sku)} · ${esc(data.fulfillment)} · ${esc(data.date)}</p>${items?`<details><summary>平台当前单项报价</summary><ul>${items}</ul></details>`:''}${(data.warnings||[]).map(w=>`<p class="field-help">${esc(w)}</p>`).join('')}</div>`;
  }
  if (data.platform==='wb') return `<div class="pricing-rate-results"><p class="field-help">${esc(data.source)} · ${esc(data.date)}</p><label>适用仓库（${esc(data.fulfillment)}）<select id="pricing-shipping-warehouse"><option value="">请选择仓库</option>${data.rates.map((r,i)=>`<option value="${i}"${draft.input.shipping?.warehouse===r.warehouse?' selected':''}>${esc(r.warehouse)} · 首升 ${r.baseRub} / 续升 ${r.stepRub} RUB（已含系数 ${r.warehouseCoefficientPercent}%）</option>`).join('')}</select></label></div>`;
  const types=[...new Set(data.rates.map(r=>r.type))];
  return `<div class="pricing-rate-results"><p class="field-help">参考成交价 ${money(data.referenceSalePrice,true)}。每类服务选择适用的一项，未选的服务不计入；平台佣金、分拣、支付等费用在其他费用项填写。</p>${types.map(type=>`<label>${esc(data.rates.find(r=>r.type===type).label)}<select data-shipping-service="${esc(type)}"><option value="">选择适用条件 / 不计此项</option>${data.rates.map((r,i)=>r.type===type?`<option value="${i}">${money(r.amount,true)} · ${esc(r.condition||'平台未提供额外条件')}</option>`:'').join('')}</select></label>`).join('')}<button type="button" class="btn small" data-pricing-action="apply-shipping">使用已选配送费用</button></div>`;
}
function pricingShippingResult(result,crossBorder=false) {
  const s=result.shipping;
  if (!s) return '';
  if (!s.enabled) return s.volumeLiters===null?'':`<div class="pricing-shipping-summary"><p>包装体积 ${num(s.volumeLiters)} L；尺寸运费未启用。</p></div>`;
  if(crossBorder||Number.isFinite(s.amountCny)){
    const url=safeSourceUrl(s.sourceUrl);
    const source=url?`<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(s.source)} ↗</a>`:esc(s.source);
    return `<div class="pricing-shipping-summary"><strong>预估跨境运费 ${currencyMoney(s.amountCny??(s.amountRub/Number(result.rubPerCny)),'CNY')} / 件</strong><p>${esc(s.formula)}</p><p>${esc(s.warehouse)} · ${source} · ${dateFormat(s.rateDate)}</p></div>`;
  }
  const formula=s.billableUnits===null?'按件计费':`计费 ${num(s.billableUnits)} ${s.unit}，续段 ${num(s.steps)} 次${s.dimensionalWeightKg===null?'':`；体积重 ${num(s.dimensionalWeightKg)} kg`}`;
  return `<div class="pricing-shipping-summary"><strong>预估平台运费 ${money(s.amountRub,true)} / 件</strong><p>${numeric(s.volumeLiters)?`包装体积 ${num(s.volumeLiters)} L · `:''}${formula}</p><p>费用公式：${esc(s.formula)} = ${money(s.amountRub,true)}</p><p>${esc(s.warehouse)} · ${esc(s.source)} · ${dateFormat(s.rateDate)}</p>${s.history?'<p>保存时采用历史运费；重新测算需选择平台或承运商报价。</p>':''}${s.referenceSalePrice?`<p>报价参考成交价 ${money(s.referenceSalePrice,true)}${Math.abs(s.referenceSalePrice-result.salePrice)>.005?'；与测算成交价不同，请按新成交价重查运费。':'。'}</p>`:''}${s.components?.length?`<ul>${s.components.map(row=>`<li>${esc(row.type)}：${money(row.amount,true)}${row.condition?` · ${esc(row.condition)}`:''}</li>`).join('')}</ul>`:''}</div>`;
}
function pricingCostTable(result,native=false) {
  if (!result.breakdown?.length) return '';
  const share = value => numeric(value) && numeric(result.salePrice) && result.salePrice > 0
    ? (value * 100 / result.salePrice).toFixed(2) + '%' : '—';
  const cells = item => `<th scope="row">${esc(item.label)}${item.label==='头程运输'&&result.inbound?.weightKg?`<small> · ${esc(result.inbound.weightKg)} kg × ${esc(result.inbound.rate)} ${esc(result.inbound.currency)}/kg</small>`:''}</th><td>${native?currencyMoney(item.amountCny??item.amount/Number(result.rubPerCny),'CNY'):money(item.amount,true)}</td><td>${share(item.amount)}</td>`;
  return `<table class="pricing-cost-table"><thead><tr><th>费用项</th><th>每件金额</th><th>占活动成交价</th></tr></thead><tbody>${result.breakdown.map(item => `<tr>${cells(item)}</tr>`).join('')}</tbody><tfoot><tr>${cells({ label: '每件费用及成本', amount: result.totalCost,amountCny:result.totalCostCny })}</tr></tfoot></table>`;
}
function pricingExpenseNotes(draft) {
  const quote=draft.currentExpense;
  if(draft.input.platform!=='ozon' || !quote?.notes?.length)return '';
  const sources = quote.fees.map(fee=>`<li>${esc(fee.label)} · ${fee.percent?num(fee.percent)+'%':money(fee.amount,true)} <a href="${esc(fee.sourceUrl)}" target="_blank" rel="noopener noreferrer">官方说明 ↗</a></li>`).join('');
  return `<details class="pricing-shipping-summary"><summary>平台费用依据 · ${esc(quote.asOf)}</summary><p>${esc(quote.notes.join(' '))}</p>${sources?`<ul>${sources}</ul>`:''}</details>`;
}
function pricingResultView(draft) {
  const result = draft.result;
  if (!result) return `<div class="pricing-result-empty"><span class="muted" role="status">${draft.changed ? '参数已修改，等待重新计算。' : '尚未计算'}</span></div>`;
  const rate = Number(draft.input.rubPerCny);
  const rows = [['最低成交价', result.minimumSalePrice, result.minimumSalePriceCny??(numeric(result.minimumSalePrice)&&rate>0?result.minimumSalePrice/rate:null)], ['活动成交价', result.salePrice, result.salePriceCny], ['建议上架价', result.listPrice, result.listPriceCny], ['每件利润', result.profit, result.profitCny]];
  const native=pricingMarket(draft.input)==='cn';
  const priceDay=draft.input.shipping?.rateDate||new Date().toLocaleDateString('sv-SE',{timeZone:'Europe/Moscow'});
  const discountNote=draft.input.platform==='ozon' && (draft.input.sellerMarket||'ru')==='ru' && priceDay>='2026-12-01'
    ? '<p class="field-help">俄罗斯本土自 12 月 1 日起按订单实际折扣抵减销售佣金。定价采用类目佣金上限，最终佣金随订单核实。</p>' : '';
  return `${pricingExpenseNotes(draft)}${discountNote}${draft.unverified?.length?'<p class="notice warning">参考价 · 未计 '+esc(draft.unverified.join('、'))+'</p>':''}<div class="pricing-price-grid">${rows.map(([label, rub, cny]) => `<div class="pricing-price"><span>${label}</span>${native?'<strong>'+currencyMoney(cny,'CNY')+'</strong>':'<strong>'+money(rub,true)+'</strong><small>'+currencyMoney(cny,'CNY')+'</small>'}</div>`).join('')}</div><div class="pricing-margin"><span>倒算利润率</span><strong>${numeric(result.marginPercent) ? `${num(result.marginPercent)}%` : '—'}</strong></div>${pricingAdvertisingView(result,native,rate)}${pricingShippingResult({...result,rubPerCny:rate},native)}${pricingCostTable({...result,rubPerCny:rate},native)}`;
}
function pricingAdvertisingView(result,native=false,rate=10) {
  const show=(rub,cny)=>native?currencyMoney(cny??rub/rate,'CNY'):money(rub,true);
  const pair=(rub,cny)=>native?show(rub,cny):money(rub,true)+' / '+currencyMoney(cny,'CNY');
  const { maxFixedAdvertisingRub: max, fixedAdvertisingHeadroomRub: remaining, advertisingReferenceSalePriceRub: reference, advertisingProfitShortfallRub: shortfall } = result;
  const budget = result.advertisingBudget;
  if (budget) {
    const amount = (rub,cny) => `<strong>${show(rub,cny)}</strong>${native?'':'<small>'+currencyMoney(cny,'CNY')+'</small>'}`;
    const row = (label, value) => `<tr><th scope="row">${label}</th><td>${value.feasible ? amount(value.fixedAdvertisingRub, value.fixedAdvertisingCny) : `<strong class="negative">当前价格不可达</strong><small>固定广告为 0 仍差 ${pair(value.shortfallRub,value.shortfallCny)}</small>`}</td><td class="${value.profitRub < 0 ? 'negative' : ''}">${value.feasible ? '' : '<small>期望净利润</small>'}${amount(value.profitRub, value.profitCny)}</td></tr>`;
    const headers = '<thead><tr><th>每件情景</th><th>固定广告上限</th><th>净利润 / 亏损</th></tr></thead>';
    const extra = budget.target.feasible && numeric(remaining) ? `<p${remaining < 0 ? ' class="negative"' : ''}>相对目标利润：${remaining < 0 ? '已填固定广告超出上限' : '已填固定广告后还可追加'} ${show(Math.abs(remaining))}。</p>` : '';
    const shippingNote = result.shipping?.referenceSalePrice && Math.abs(result.shipping.referenceSalePrice - budget.salePriceRub) > .005 ? '<p class="negative">当前参考成交价与平台运费报价使用的价格不同，请按此价格重新查询运费；以上暂沿用方案中的运费。</p>' : '';
    return `<div class="pricing-ad-budget"><div class="pricing-ad-budget-value"><span>固定广告预算参考 · 每件</span></div><p>按${budget.referenceSource === 'reference' ? '手填参考成交价' : '测算活动成交价'} ${pair(budget.salePriceRub,budget.salePriceCny)} 计算。</p><p>已扣其他成本费用 ${show(budget.otherCostsRub,budget.otherCostsCny)}，以及百分比广告费 ${show(budget.percentageAdvertisingRub,budget.percentageAdvertisingCny)}（仅扣一次）。</p>${shippingNote}<p>当前固定广告 ${pair(budget.currentFixedAdvertisingRub,budget.currentFixedAdvertisingCny)}，对应<span class="${budget.currentProfitRub < 0 ? 'negative' : ''}">净利润 ${pair(budget.currentProfitRub,budget.currentProfitCny)}</span>。</p><div class="pricing-ad-table-scroll"><table class="pricing-ad-table">${headers}<tbody>${row('保留目标利润', budget.target)}${row('保本', budget.breakEven)}</tbody></table></div>${extra}<details class="pricing-ad-loss"><summary>查看允许亏损 1%～50% 的固定广告上限</summary><p>亏损比例 = 每件亏损 ÷ 上述成交价；金额向下取到分，避免超过所选亏损比例。</p><div class="pricing-ad-table-scroll pricing-ad-loss-scroll" tabindex="0" aria-label="亏损比例对应的固定广告上限"><table class="pricing-ad-table">${headers}<tbody>${budget.lossScenarios.map(value => row(`亏损上限 ${value.lossPercent}%`, value)).join('')}</tbody></table></div></details><p>广告上限是每件固定广告的总预算，不是追加金额。以上为按所填费用测算的财务承受上限，不代表广告效果。</p></div>`;
  }
  const amounts = numeric(max) ? `<div class="pricing-ad-budget-value"><span>每件固定广告费上限</span><strong>${shortfall > 0 ? '当前价格不可达' : show(max)}</strong></div><p>参考成交价 ${show(reference)} · 保留目标利润，已扣按成交额计费的广告费</p><p>重新计算后可查看保本和亏损 1%～50% 的广告预算。</p>` : '<div class="pricing-ad-budget-value"><span>每件固定广告费上限</span><strong>—</strong></div><p>重新计算后可查看广告费上限。</p>';
  const note = shortfall > 0 ? `<p class="negative">即使固定广告费为 0，仍差 ${show(shortfall)} 才达到每件目标利润。</p>` : numeric(remaining) ? `<p${remaining < 0 ? ' class="negative"' : ''}>${remaining < 0 ? '已填固定广告费超出上限' : '扣除已填固定广告费后，可追加'} ${show(Math.abs(remaining))}</p>` : '';
  return `<div class="pricing-ad-budget">${amounts}${note}</div>`;
}
function pricingLegacyTarget(input) {
  return Object.hasOwn(input, 'targetMarginPercent') && !Object.hasOwn(input, 'targetProfitAmount') ? `旧方案沿用目标利润率 ${input.targetMarginPercent}%。填入目标金额并保存后，方案按每件目标利润计算。` : '';
}
function pricingPlansView(draft) {
  const plans = (draft.plans || []).filter(plan=>pricingMarket(plan.input)===pricingMarket(draft.input));
  if (draft.loading && !draft.plans) return '<div class="empty-inline" role="status">正在读取定价方案…</div>';
  return `${draft.plansError ? `<div class="notice error">${esc(draft.plansError)}<button class="btn small" type="button" data-pricing-action="refresh">重试</button></div>` : ''}${plans.length ? `<div class="table-scroll"><table><thead><tr><th>方案 / 平台 SKU</th><th>平台 / 类目</th><th class="num">成交价</th><th class="num">上架价</th><th class="num">利润 / 利润率</th><th>更新时间</th><th class="num">操作</th></tr></thead><tbody>${plans.map(plan => { const input = plan.input || {}, result = plan.result || {}; return `<tr><td><strong>${esc(input.name || '未命名方案')}</strong><span class="cell-secondary">${input.sku ? `SKU ${esc(input.sku)}` : '待填平台 SKU'}</span></td><td>${esc(pricingPlatformName(input))} · ${esc(pricingMarketNames[pricingMarket(input)])}<span class="cell-secondary">${esc(input.category || '—')}</span></td><td class="num">${pricingCurrency(input)==='CNY'?currencyMoney(result.salePriceCny,'CNY'):money(result.salePrice,true)}</td><td class="num">${pricingCurrency(input)==='CNY'?currencyMoney(result.listPriceCny,'CNY'):money(result.listPrice,true)}</td><td class="num">${pricingCurrency(input)==='CNY'?currencyMoney(result.profitCny,'CNY'):money(result.profit,true)}${numeric(result.marginPercent) ? ` / ${num(result.marginPercent)}%` : ''}</td><td>${dateFormat(plan.updatedAt)}</td><td class="num"><button class="text-button" type="button" data-pricing-action="open" data-id="${esc(plan.id)}">打开方案 →</button> <button type="button" class="text-button danger-text" data-pricing-action="delete" data-id="${esc(plan.id)}">删除</button></td></tr>`; }).join('')}</tbody></table></div>` : draft.plansError ? '' : '<div class="empty-inline">还没有定价方案。</div>'}`;
}
function updatePricingPlans(draft) { const node = $('#pricing-plans'); if (activePricing(draft) && node) node.innerHTML = pricingPlansView(draft); }
function pricingView() {
  const draft = pricingDraft(), input = draft.input;
  const platforms = draft.catalog?.platforms || Object.entries(platformNames).map(([id, label]) => ({ id, label }));
  const { costCurrency = 'CNY', targetProfitCurrency = 'CNY', platform, name, sku } = input;
  return `<div class="pricing-layout"><form id="pricing-form" class="panel pricing-form"><div class="panel-head"><div class="panel-title"><h2>${draft.id ? '编辑定价方案' : '定价方案'}</h2><p>按件计价</p></div>${draft.id ? `<button type="button" class="text-button" data-pricing-action="new">${icon('plus')}新建方案</button>` : ''}</div><div class="pricing-section"><div class="pricing-fields"><label>方案名称<input name="name" value="${esc(name || '')}" maxlength="100" placeholder="例如：新品第一版" autocomplete="off"></label><label>平台 SKU <small>可稍后补填</small><input name="sku" value="${esc(sku || '')}" maxlength="100" placeholder="SKU 编码" autocomplete="off"></label><label>平台<select name="platform">${platforms.map(p => `<option value="${esc(p.id)}"${platform === p.id ? ' selected' : ''}>${esc(p.id==='ozon'&&pricingMarket(input)==='cn'?'Lotmi（Ozon 跨境）':p.label)}</option>`).join('')}</select></label></div><div id="pricing-catalog">${pricingCatalogView(draft)}</div><div class="pricing-fields">${pricingNumber('commissionPercent', '销售佣金 %', input.commissionPercent, { max: 100, readOnly:true, placeholder: '按官方类目及价档匹配' })}${pricingNumber('promotionPercent', '活动成交系数 %', input.promotionPercent, { min: '.01', max: 100, required: true })}</div><p class="field-help" id="pricing-commission-source">佣金来源：${esc(input.commissionSource || '手填')}。活动系数 = 成交价 ÷ 上架价，${promotionExamples[platform]}% 为测算示例。</p><div class="pricing-fields">${pricingNumber('targetProfitAmount', '每件 SKU 目标利润', input.targetProfitAmount, { required: !Object.hasOwn(input, 'targetMarginPercent'), placeholder: '输入利润金额' })}<label>目标利润币种<select name="targetProfitCurrency"><option value="CNY"${targetProfitCurrency === 'CNY' ? ' selected' : ''}>CNY · 人民币</option><option value="RUB"${targetProfitCurrency === 'RUB' ? ' selected' : ''}>RUB · 卢布</option></select></label></div><p class="field-help" id="pricing-legacy-target"${pricingLegacyTarget(input) ? '' : ' hidden'}>${esc(pricingLegacyTarget(input))}</p></div><div class="pricing-section" id="pricing-shipping">${pricingShippingView(draft)}</div><div class="pricing-section"><h3>平台费用</h3><div id="pricing-fees">${pricingFeesView(draft)}</div><div class="pricing-fields">${pricingNumber('advertisingCost', '广告固定 '+pricingCurrency(input)+' / 件', input.advertisingCost)}${pricingNumber('advertisingPercent', '广告占成交额 %', input.advertisingPercent, { max: 100 })}${pricingNumber('advertisingReferenceSalePrice', '参考成交价 '+pricingCurrency(input)+' / 件', input.advertisingReferenceSalePrice, { min: '.01', placeholder: '默认活动成交价' })}</div></div><div class="pricing-section"><h3>每件成本</h3><div class="pricing-fields"><label>成本币种<select name="costCurrency"><option value="CNY"${costCurrency === 'CNY' ? ' selected' : ''}>CNY · 人民币</option><option value="RUB"${costCurrency === 'RUB' ? ' selected' : ''}>RUB · 卢布</option></select></label>${pricingNumber('rubPerCny', '1 人民币兑换 RUB', input.rubPerCny, { min: '0.000001', step: '0.000001', required: true })}</div><div class="pricing-fields">${pricingNumber('productCost', '产品成本', input.productCost, { required: true })}<div id="pricing-inbound">${pricingInboundFields(input)}</div>${pricingNumber('warehouseCost', '仓库操作费', input.warehouseCost)}</div></div><div class="pricing-actions"><button type="submit" class="btn primary">${icon('coin')}计算价格</button><button type="submit" class="btn" name="save" value="1">${icon('check')}${draft.id ? '更新方案' : '保存方案'}</button><div id="pricing-error" class="inline-error" role="status">${esc(draft.error || '')}</div></div></form><section class="panel pricing-result"><div class="panel-head"><div class="panel-title"><h2>测算结果</h2><p>每件 · ${pricingCurrency(input)==='CNY'?'人民币 CNY':'卢布 RUB'}</p></div></div><div id="pricing-result">${pricingResultView(draft)}</div></section></div><section class="panel table-panel pricing-plan-panel"><div class="panel-head"><div class="panel-title"><h2>已保存方案</h2><p>当前账号</p></div></div><div id="pricing-plans">${pricingPlansView(draft)}</div></section>`;
}
const pricingNumberFields = ['commissionPercent', 'targetProfitAmount', 'promotionPercent', 'advertisingCost', 'advertisingPercent', 'advertisingReferenceSalePrice', 'productCost', 'inboundCost', 'warehouseCost', 'rubPerCny'];
function pullPricingInput(form, draft) {
  const fields = form.elements;
  for (const key of ['name', 'sku', 'platform', 'sellerMarket', 'fulfillment', 'category', 'costCurrency', 'targetProfitCurrency', 'inboundMode']) if (fields[key]) draft.input[key] = fields[key].value.trim();
  if(pricingMarket(draft.input)==='cn' && fields.crossborderFeesConfirmed)draft.input.crossborderFeesConfirmed=fields.crossborderFeesConfirmed.checked===true;
  for (const key of pricingNumberFields) {
    if (fields[key].value === '') delete draft.input[key];
    else draft.input[key] = fields[key].value;
  }
  draft.reference = fields.rateReference?.value.trim() || '';
  const price=fields.commissionPriceRub?.value||'';
  draft.priceCny=pricingMarket(draft.input)==='cn'?price:'';
  draft.priceRub=pricingMarket(draft.input)==='cn'?(price&&Number(draft.input.rubPerCny)>0?(Number(price)*Number(draft.input.rubPerCny)).toFixed(2):''):price;
  draft.input.platformFees = $$('[data-pricing-fee]', form).map(row => ({ label: $('[name=feeLabel]', row).value.trim(), amount: $('[name=feeAmount]', row).value, percent: $('[name=feePercent]', row).value }));
  const prior = draft.input.shipping || {}, preference = wbChinaShipping(draft.input)?'auto':fields.shipping_mode?.value || 'off';
  const shipping = { ...prior, mode: preference === 'auto' ? (appliedShippingModes.includes(prior.mode) ? prior.mode : 'off') : preference };
  draft.shippingPreference = preference;
  if (fields.shipping_ozonBasis) draft.routeByPackage=fields.shipping_ozonBasis.value==='package';
  for(const key of ['priceBand','fromCluster','toCluster']) if(fields['shipping_'+key]) shipping[key]=fields['shipping_'+key].value;
  for (const key of pricingShippingFields) if (fields[`shipping_${key}`]) {
    const value = fields[`shipping_${key}`].value.trim();
    if (value) shipping[key] = value; else delete shipping[key];
  }
  if (shipping.mode==='manual'&&draft.input.priceCurrency==='CNY')shipping.tariffCurrency='CNY';
  if (shipping.mode === 'manual') { shipping.fulfillment = draft.input.fulfillment; delete shipping.quote; }
  draft.input.shipping = shipping;
}
function updatePricingResult(draft) {
  if (!activePricing(draft)) return;
  void showPricingComparison(draft);
  $('#pricing-result').innerHTML = pricingResultView(draft);
  $('#pricing-error').textContent = draft.error || '';
  const legacyNote = $('#pricing-legacy-target');
  legacyNote.textContent = pricingLegacyTarget(draft.input);
  legacyNote.hidden = !legacyNote.textContent;
  $('#pricing-form').elements.targetProfitAmount.required = !Object.hasOwn(draft.input, 'targetMarginPercent');
  $('#pricing-commission-source').textContent = `佣金来源：${draft.input.commissionSource || '手填'}。活动系数 = 成交价 ÷ 上架价，${promotionExamples[draft.input.platform]}% 为测算示例。`;
}
function invalidatePricing(draft) {
  draft.revision = (draft.revision || 0) + 1;
  draft.changed = !!(draft.result || draft.changed); draft.result = null; draft.error = '';
  clearTimeout(draft.previewTimer);
  if (activePricing(draft)) draft.previewTimer = setTimeout(() => refreshPricingPreview(draft), 180);
}
let pricingEnginePromise;
function newPricingPlanId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes,byte=>byte.toString(16).padStart(2,'0')).join('');
  return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join('-');
}
function loadPricingEngine() {
  if (!pricingEnginePromise) {
    pricingEnginePromise = Promise.all([import('./pricing-engine.js'),import('./platform-expenses.js'),import('./pricing-comparison.js')]).then(([engine,expenses,comparison])=>{
      isOzonPublicFee=expenses.isOzonPublicFee;
      return {...engine,...expenses,resolvePricingBand:comparison.resolvePricingBand};
    }).catch(() => {
      pricingEnginePromise = null;
      throw new Error('定价计算模块尚未加载，请恢复连接后重新计算。');
    });
  }
  return pricingEnginePromise;
}
function checkPriceBand(result,draft,expenseQuote){
  const band=draft.commissionBand,price=result.salePrice;
  if(band && (band.minExclusive!=null && price<=band.minExclusive || band.maxInclusive!=null && price>band.maxInclusive))throw new Error('测算成交价 '+money(price,true)+' 超出所选佣金价档，请按成交价重新选择。');
  if(expenseQuote && draft.input.platform==='yandex' && draft.currentExpense?.source && (draft.currentExpense.shippingRub!=null || draft.input.shipping?.yandexOrderType==='b2b')){
    const actual=expenseQuote({...draft.input,priceRub:price}),applied=draft.currentExpense;
    if(actual.combinedPercent!==applied.combinedPercent || JSON.stringify(actual.fees)!==JSON.stringify(applied.fees))throw new Error('测算成交价跨越 Yandex 配送费率价档，请调整参考成交价。');
  }
  return result;
}
function preparePricingInput(draft,expenseQuote) {
  const market=pricingMarket(draft.input);
  if(market==='cn'){
    const rates=draft.rates, mode=draft.input.fulfillment;
    if(draft.input.platform==='ozon'&&mode==='GRS')throw new Error('Lotmi GRS 当地分销的适用费率待核。');
    const commissionMatches=r=>r.fulfillment===mode && r.commissionPercent!=null && r.commissionPercent!=='' && Number.isFinite(Number(r.commissionPercent));
    if(rates?.sellerMarket!=='cn' || !draft.input.officialCategoryId || !(rates.options?.some(commissionMatches) || rates.bands?.some(b=>b.rates?.some(commissionMatches))))throw new Error('当前类目和履约方式尚未匹配到中国跨境官方佣金，请先查询。');
    if(wbChinaShipping(draft.input)){
      const issue=pricingShippingIssue(draft);
      if(issue)throw new Error(issue);
    }else if(draft.input.shipping?.mode!=='manual' || draft.input.shipping.fulfillment!==mode)throw new Error('请填写本履约方式适用的跨境承运报价。');
  }
  const shippingIssue = pricingShippingIssue(draft);
  if(shippingIssue && useOzonRoute(draft) && draft.shippingChosen)throw new Error(shippingIssue);
  const q=expenseQuote?.({...draft.input,priceRub:draft.priceRub});draft.currentExpense=q;
  const supplied = draft.input.platformFees || [];
  const filledFee = fee=>String(fee.amount??'').trim()!=='' || String(fee.percent??'').trim()!=='';
  const platformFees = supplied.filter(filledFee);
  const ozonPublic = draft.input.platform==='ozon' && !!q?.source;
  const domesticWb=draft.input.platform==='wb'&&market==='ru';
  const wbQuoted=domesticWb&&['manual','wb'].includes(draft.input.shipping?.mode);
  const wbLedgerDelivery=domesticWb&&platformFees.some(f=>f.label==='正向或反向物流'&&String(f.amount??'').trim()!=='');
  const hasShipping = draft.input.shipping?.mode && draft.input.shipping.mode!=='off' || platformFees.some(f=>f.label==='物流与末端配送');
  const omittedShipping = ozonPublic && !hasShipping ? [draft.input.fulfillment==='RFBS'?'rFBS 自送或承运商运费':shippingIssue || '正向线路运费'] : [];
  const publicTemplates = ozonPublic || draft.input.platform==='yandex' && !!q?.source;
  if(domesticWb&&!wbQuoted&&!wbLedgerDelivery)omittedShipping.push('WB 配送运费');
  const blankFees = supplied.filter(f=>f.label && !filledFee(f) && !(domesticWb && f.label==='正向或反向物流') && !(publicTemplates && pricingFeeOptions(draft).some(template=>template.label===f.label)));
  draft.unverified=[...(q?.missing||[]),...omittedShipping,...(shippingIssue && automaticShipping(draft) && !q?.source?[shippingIssue]:[]),...blankFees.map(f=>f.label)];
  if (platformFees.some(fee => !fee.label)) throw new Error('请填写每个费用项的名称。');
  const input = { ...draft.input, platformFees };
  if(ozonPublic) {
    const autoFee = f=>(q.generatedPrefixes||[]).some(prefix=>f.label?.startsWith(prefix));
    input.platformFees=[...platformFees.filter(f=>!autoFee(f)),...q.fees];
  }else if(q?.source && draft.input.platform==='yandex'){
    if(q.combinedPercent!=null){input.commissionPercent=q.combinedPercent;input.commissionSource='Yandex 低价商品综合费率（含配送）';}
    const prefixes=q.generatedPrefixes||[];
    const manualPayment=platformFees.find(f=>f.label==='收款与转款服务费');
    const hasOfficialPayment=q.fees.some(f=>f.label.startsWith('Yandex 打款')||f.label.includes('买家直接付给卖家'));
    const fees=q.fees.filter(f=>!manualPayment||hasOfficialPayment||!f.label.startsWith('Yandex 代收'));
    input.platformFees=[...platformFees.filter(f=>!prefixes.some(k=>f.label.startsWith(k)) && !(f===manualPayment && hasOfficialPayment) && !(f.label==='单件配送运费（比价）' && q.shippingRub!=null)),...fees];
    if(q.shippingRub>0)input.platformFees.push({label:'Yandex 平台配送',amount:q.shippingRub,percent:0});
    if(q.shippingRub!=null)input.shipping={...input.shipping,mode:'off'};
  }
  if (Object.hasOwn(input, 'targetProfitAmount')) delete input.targetMarginPercent;
  else delete input.targetProfitCurrency;
  return input;
}
async function refreshPricingPreview(draft) {
  if (!activePricing(draft) || draft.submitting) return;
  const revision = draft.revision;
  try {
    const module=await loadPricingEngine();
    if (!activePricing(draft) || draft.submitting || draft.revision !== revision) return;
    draft.result = checkPriceBand(module.calculatePricing(pricingCalculationInput(draft,module)).result,draft,module.platformExpenseQuote);
    draft.changed = false;
    updatePricingResult(draft);
  } catch {
    // Incomplete fields are expected while typing. Submit displays the validation error.
  }
}
function pricingCalculationInput(draft,module) {
  const input=preparePricingInput(draft,module.platformExpenseQuote);
  if(!draft.priceRub && draft.rates?.bands?.length) {
    const quote=module.resolvePricingBand(input,draft.rates.bands);
    input.commissionPercent=quote.rate;
    if(quote.tariffFloorRub!=null)input.tariffFloorRub=quote.tariffFloorRub;
    else delete input.tariffFloorRub;
    input.commissionSource=[draft.rates.source,bandLabel(quote.band)+' RUB'].filter(Boolean).join(' · ').slice(0,120);
    Object.assign(draft.input,{commissionPercent:quote.rate,commissionSource:input.commissionSource});
    const field=$('#pricing-form')?.elements.commissionPercent;if(field)field.value=quote.rate;
  }
  return input;
}
function pricingProfile(draft) {
  const { platform, fulfillment, category } = draft.input;
  return (draft.catalog?.profiles || []).find(p => p.platform === platform && pricingMarket(p)===pricingMarket(draft.input) && p.fulfillment === fulfillment && p.category === category);
}
function refreshPricingContext(draft) {
  if (!activePricing(draft)) return;
  const form = $('#pricing-form');
  form.elements.commissionPercent.value = draft.input.commissionPercent ?? '';
  $('#pricing-fees').innerHTML = pricingFeesView(draft);
  updatePricingResult(draft);
}
function resetCrossborderFeeCheck(draft) {
  delete draft.input.crossborderFeesConfirmed;
  const field=$('#pricing-form')?.elements?.crossborderFeesConfirmed;
  if(field)field.checked=false;
}
function applyPricingProfile(draft, profile) {
  resetCrossborderFeeCheck(draft);
  Object.assign(draft.input, { commissionPercent: profile.commissionPercent, commissionSource: '已存类目', platformFees: (profile.platformFees || []).map(fee => ({ ...fee,amount: draft.input.priceCurrency==='CNY'&&profile.priceCurrency!=='CNY'?pricingFxValue(fee.amount,1/Number(profile.rubPerCny??draft.input.rubPerCny)):fee.amount })) });
  invalidatePricing(draft);
}
function setPricingContext(draft, previous) {
  const input = draft.input;
  resetCrossborderFeeCheck(draft);
  const platformChanged=input.platform!==previous.platform,marketChanged=pricingMarket(input)!==pricingMarket(previous),tariffChanged=platformChanged||marketChanged;
  if (tariffChanged) {
    clearWbTariffRetry(draft);
    if(marketChanged){
      draft.id=null;draft.creationId=undefined;
      const factor=pricingMarket(input)==='cn'?1/Number(input.rubPerCny):Number(input.rubPerCny);
      for(const key of ['advertisingCost','advertisingReferenceSalePrice'])if(input[key]!=null)input[key]=pricingFxValue(input[key],factor);
      input.priceCurrency=pricingCurrency(input);
      delete input.verifiedYandexPlacementDate;
    }
    if(platformChanged){input.promotionPercent=promotionExamples[input.platform];input.sku='';draft.reference='';}
    input.fulfillment = pricingMarket(input)==='cn'&&input.platform==='ozon'?'RFBS':'FBS'; input.category = '';delete input.officialCategoryId;delete input.referenceSku;
    clearTimeout(draft.skuTimer);clearTimeout(draft.directoryTimer);delete input.tariffFloorRub;
    draft.categoryQuery='';draft.categoryZh='';draft.directory=null;
    draft.priceCny='';draft.priceRub='';draft.selectedCategory=null;draft.templateLabels=[];draft.currentExpense=null;draft.unverified=[];
    draft.routeOptions=null;draft.routeOptionsLoading=false;draft.shippingChosen=false;draft.routeByPackage=false;
  }
  draft.categoryChanged = false;
  draft.rates = null; draft.ratesError = ''; draft.rateRequest = null; draft.ratesLoading = false;
  draft.appliedRate=false;draft.commissionBand=null;
  if (input.shipping) {
    const keep=['lengthCm','widthCm','heightCm','weightKg'];
    if(!tariffChanged&&input.platform==='ozon')keep.push('ozonHandover','ozonDispatchWindow','ozonRfbsDelivery','fromCluster','toCluster','priceBand','rateDate');
    if(!tariffChanged&&input.platform==='yandex')keep.push('yandexPayout','yandexDbsPayment','yandexOrderType','rateDate');
    input.shipping = { mode:'off', ...Object.fromEntries(keep.filter(key=>input.shipping[key]).map(key=>[key,input.shipping[key]])) };
  }
  resetShippingLookup(draft);
  if(wbChinaShipping(input)){
    draft.shippingPreference='auto';
  }else if (pricingMarket(input)==='cn') {
    draft.shippingPreference='manual';
    input.shipping={...input.shipping,mode:'manual',fulfillment:input.fulfillment,multiplier:'1',baseUnits:'1',stepUnits:'1'};
  }else if (draft.shippingPreference !== 'off' || tariffChanged) draft.shippingPreference = 'auto';
  delete input.commissionPercent; input.commissionSource = '待匹配官方费率'; input.platformFees = [];
  const profile = pricingProfile(draft);
  if (profile && !tariffChanged) applyPricingProfile(draft, profile);
}
function checkCategoryFees(draft, data, rate) {
  const fees=rate?.platformFees || data.platformFees || [], prior=draft.input.platformFees || [];
  if(pricingMarket(draft.input)==='cn')return;
  const custom=prior.filter(row=>!draft.templateLabels?.includes(row.label));
  const template=[...new Map([...pricingFeeOptions(draft),...fees].map(f=>[f.label,f])).values()];
  draft.templateLabels=template.map(f=>f.label);
  draft.input.platformFees=[...custom,...template.filter(f=>!custom.some(x=>x.label===f.label)).map(f=>({label:f.label,amount:f.amount??'',percent:f.percent??''}))];
}
function usePlatformRate(draft,rate) {
  const input=draft.input,previous=input.fulfillment;
  if(!rate || rate.commissionPercent==null || !Number.isFinite(Number(rate.commissionPercent)))return;
  if(input.platform==='yandex' && pricingMarket(input)==='ru')input.verifiedYandexPlacementDate=draft.rates.asOf;
  if(pricingMarket(input)==='cn' && (rate.fulfillment && rate.fulfillment!==previous || input.commissionPercent!=null && Number(input.commissionPercent)!==Number(rate.commissionPercent)))resetCrossborderFeeCheck(draft);
  Object.assign(input,{category:draft.rates.category||rate.categoryName||input.category,fulfillment:rate.fulfillment||input.fulfillment,
    commissionPercent:rate.commissionPercent,commissionSource:[draft.rates.source||'官方类目费率',draft.rates.sku?'SKU '+draft.rates.sku:'',rate.priceBandLabel].filter(Boolean).join(' · ').slice(0,120)});
  draft.appliedRate=true;checkCategoryFees(draft,draft.rates,rate);
  if(previous!==input.fulfillment)queueShippingLookup(draft);
  invalidatePricing(draft);if(activePricing(draft))renderView();
}
function useMatchingRate(draft) {
  const rates=draft.rates?.options||[], matching=rates.filter(r=>r.fulfillment===draft.input.fulfillment);
  if(matching.length===1)usePlatformRate(draft,matching[0]);
  else if(!draft.input.fulfillment&&rates.length===1)usePlatformRate(draft,rates[0]);
}
async function queryPricingRates(draft,kind='sku',categoryId) {
  const platform=draft.input.platform,sku=(draft.reference||draft.input.sku||'').trim();
  if(kind==='sku'&&!sku){draft.ratesError='请输入平台商品 SKU。';updatePricingRatePanel(draft);return;}
  const sellerMarket=pricingMarket(draft.input),params=new URLSearchParams({platform,sellerMarket});
  if((sellerMarket==='cn'||platform==='yandex') && draft.input.shipping?.rateDate)params.set('date',draft.input.shipping.rateDate);
  if(kind==='sku')params.set('sku',sku);
  else if(categoryId!=null) params.set('categoryId',categoryId);
  else params.set('q',(draft.input.category||'').trim());
  if(draft.priceRub)params.set('priceRub',draft.priceRub);
  const key=kind+'?'+params;
  if(draft.ratesLoading && draft.rateRequest?.key===key)return;
  const sameWbQuote=platform==='wb' && sellerMarket==='cn' && draft.rateRequest?.key===key && draft.rates?.options?.length;
  if(!sameWbQuote)draft.rates=null;
  const request={key};draft.rateRequest=request;draft.ratesLoading=true;draft.ratesError='';draft.appliedRate=false;
  updatePricingRatePanel(draft);
  try {
    const data=await api('/api/pricing/'+(kind==='sku'?'platform-sku':'rates')+'?'+params,'GET',undefined,null);
    if(draft.rateRequest!==request)return;
    if(data.platform&&data.platform!==platform||pricingMarket(data)!==sellerMarket||kind==='sku'&&String(data.sku)!==sku)throw new Error('返回的商品或卖家市场与查询不一致，请重新查询。');
    if(!activePricing(draft))return;
    draft.rates={...data,options:data.options||data.rates||[]};
    if(platform==='yandex' && sellerMarket==='ru' && (data.categoryId || kind==='sku' || categoryId) && !draft.rates.options.length){
      delete draft.input.verifiedYandexPlacementDate;
      delete draft.input.commissionPercent;
      draft.input.commissionSource=data.message||'待核实 Yandex 类目费率';
    }
    scheduleWbTariffRetry(draft,data.wbTariffStatus);
    paintDirectory(draft);
    const matched=data.categoryId||data.options?.[0]?.categoryId;
    if(kind==='sku' && platform==='ozon' && sellerMarket==='cn' && !matched && data.categories?.length){
      if(draft.input.referenceSku===sku && data.categories.some(c=>c.categoryId===draft.input.officialCategoryId)){
        return await queryPricingRates(draft,'category',draft.input.officialCategoryId);
      }
      resetCrossborderFeeCheck(draft);delete draft.input.officialCategoryId;delete draft.input.referenceSku;delete draft.input.commissionPercent;
      draft.selectedCategory=null;draft.input.category='';draft.categoryZh='';draft.commissionBand=null;
      draft.categoryQuery='';draft.directory={key:JSON.stringify([platform,sellerMarket,'']),items:data.categories,total:data.categories.length,sku};
      invalidatePricing(draft);renderView();return;
    }
    if(matched) {
      const categoryChanged=draft.input.officialCategoryId!==matched;
      if(pricingMarket(draft.input)==='cn' && categoryChanged)resetCrossborderFeeCheck(draft);
      draft.selectedCategory=matched;draft.input.officialCategoryId=matched;
      if(wbChinaShipping(draft.input) && categoryChanged)queueShippingLookup(draft);
      draft.input.category=data.category||data.options?.[0]?.categoryName||draft.input.category;
      draft.categoryZh=data.categoryZh||'';
      if(kind==='sku')draft.input.referenceSku=sku;
      if(!draft.input.fulfillment)draft.input.fulfillment=platform==='ozon'&&sellerMarket==='cn'?'RFBS':'FBS';
    }
    draft.commissionBand=(data.bands||[]).find(b=>draft.priceRub && (b.minExclusive==null||Number(draft.priceRub)>b.minExclusive) && (b.maxInclusive==null||Number(draft.priceRub)<=b.maxInclusive))||null;
    if(draft.rates.options.length)useMatchingRate(draft);
    if(platform==='wb' && sellerMarket==='cn' && !draft.appliedRate){
      delete draft.input.commissionPercent;draft.input.commissionSource='待匹配 WB 中国官方费率';
      if(!matched){invalidatePricing(draft);renderView();}
    }
    if(!draft.appliedRate && matched){checkCategoryFees(draft,data);invalidatePricing(draft);renderView();}
    if(kind==='sku' && !matched && !$('#pricing-category-choice'))renderView();
    void showPricingComparison(draft);
  } catch(error){
    if(draft.rateRequest===request)draft.ratesError=error instanceof TypeError?'暂时无法连接平台费率服务，请重试。':error.message;
  } finally{
    if(draft.rateRequest===request){draft.ratesLoading=false;updatePricingRatePanel(draft);}
  }
}
function updatePricingRatePanel(draft) {
  if (!activePricing(draft)) return;
  const results = $('#pricing-rates'); if (results) results.innerHTML = pricingRatesView(draft);
  const button = $('[data-pricing-action=rates]');
  if (button) { button.disabled = !!draft.ratesLoading; button.innerHTML = `${icon('search')}${draft.ratesLoading ? '查询中' : '按 SKU 查佣金'}`; }
}
function resetShippingLookup(draft) {
  clearTimeout(draft.shippingTimer);
  draft.shippingTimer = null;
  draft.shippingRequest = null;
  draft.shippingRates = null;
  draft.shippingError = '';
  draft.shippingLoading = false;
}
function clearAppliedShipping(draft) {
  const prior = draft.input.shipping || {};
  const kept = {mode:'off'};
  const keys=wbChinaShipping(draft.input)?packageMeasurements:[...packageMeasurements,'categoryId','referenceSalePrice','rateDate','priceBand','fromCluster','toCluster','yandexPayout','yandexDbsPayment','yandexOrderType','ozonHandover','ozonDispatchWindow','ozonRfbsDelivery'];
  for (const key of keys) {
    const value=prior[key] ?? (prior.mode==='yandex'?prior.quote?.[key]:undefined);
    if (value) kept[key]=value;
  }
  draft.input.shipping=kept;
}
function updateShippingPanel(draft) {
  if (!activePricing(draft)) return;
  const panel=$('#pricing-shipping-rates'), button=$('[data-pricing-action=shipping-rates]');
  if (panel) panel.innerHTML=automaticShipping(draft)?pricingShippingRatesView(draft):'';
  if (button && !wbChinaShipping(draft.input)) {
    button.disabled=!!draft.shippingLoading;
    button.textContent=draft.shippingLoading?'查询中…':'重新查询运费';
  }
}
function queueShippingLookup(draft) {
  resetShippingLookup(draft);
  if (!automaticShipping(draft)) return;
  clearAppliedShipping(draft);
  updateShippingPanel(draft);
  if (shippingQueryHint(draft) || (!useOzonRoute(draft)&&!wbChinaShipping(draft.input))) return;
  draft.shippingTimer=setTimeout(()=>{
    draft.shippingTimer=null;
    if (activePricing(draft)) void queryPricingShipping(draft);
  },450);
}
async function queryPricingShipping(draft) {
  clearTimeout(draft.shippingTimer);
  draft.shippingTimer=null;
  if (!automaticShipping(draft) || draft.shippingLoading) return;
  const hint=shippingQueryHint(draft);
  if (hint) {draft.shippingError=hint;updateShippingPanel(draft);return;}
  const wbChina=wbChinaShipping(draft.input);
  if(!useOzonRoute(draft)&&!wbChina){invalidatePricing(draft);updatePricingResult(draft);return;}
  const input=draft.input, shipping=input.shipping||{};
  clearAppliedShipping(draft);
  invalidatePricing(draft);
  updatePricingResult(draft);
  const params=new URLSearchParams({platform:input.platform,sellerMarket:pricingMarket(input),fulfillment:input.fulfillment,date:shipping.rateDate||recentPeriod(1).to});
  for (const key of ['lengthCm','widthCm','heightCm','weightKg','priceBand','fromCluster','toCluster']) if(shipping[key])params.set(key,shipping[key]);
  if(wbChina){
    params.set('rubPerCny',input.rubPerCny);
    if(input.officialCategoryId)params.set('categoryId',input.officialCategoryId);
  }
  const request={}; draft.shippingRequest=request;draft.shippingLoading=true;draft.shippingRates=null;draft.shippingError='';
  updateShippingPanel(draft);
  try {
    const data=await api((wbChina?'/api/pricing/shipping?':'/api/pricing/ozon-route?')+params,'GET',undefined,null);
    if (draft.shippingRequest!==request || !activePricing(draft)) return;
    if(wbChina){
      if(data.available!==false && (data.available!==true || !Number.isFinite(data.amountRub)))throw new Error('未取得完整的 WB 跨境运费报价。');
      if(data.available)draft.input.shipping={...draft.input.shipping,mode:'wb-cn',fulfillment:input.fulfillment,rateDate:params.get('date'),quote:data};
    }else{
      if(data.shipping?.mode!=='ozon-route' || data.shipping.fulfillment!==input.fulfillment || !Number.isFinite(data.range?.maxRub)) throw new Error('未取得适用的 Ozon 线路运价，请核对尺寸与成交价档。');
      draft.input.shipping={...draft.input.shipping,...data.shipping};
    }
    draft.shippingRates=data;
    invalidatePricing(draft);
  } catch(error) {
    if (draft.shippingRequest===request) draft.shippingError=error instanceof TypeError?'暂时无法连接运费服务，请重试。':error.message;
  } finally {
    if (draft.shippingRequest===request) {
      draft.shippingLoading=false;
      updateShippingPanel(draft);
      if (activePricing(draft)) updatePricingResult(draft);
    }
  }
}
function applyPricingShipping(draft, warehouseIndex, selectedServices) {
  const data=draft.shippingRates, prior=draft.input.shipping||{};
  if (!data || data.platform!==draft.input.platform || data.fulfillment!==draft.input.fulfillment) return;
  const s={...prior,mode:data.platform,fulfillment:data.fulfillment,source:data.source,rateDate:data.date,tariffDate:data.date,multiplier:'1'};
  if (data.platform==='ozon') {
    const quote=data.official;
    if (quote?.kind!=='current-upper' || String(quote.sku)!==draft.input.sku || quote.fulfillment!==data.fulfillment || !Number.isFinite(quote.amountRub)) return;
    Object.assign(s,{basis:'fixed',warehouse:'Ozon '+data.fulfillment,sku:String(quote.sku),baseRub:String(quote.amountRub),quote,source:'Ozon 当前配送费上限（SKU）'});
  } else if (data.platform==='wb') {
    const key=warehouseIndex??$('#pricing-shipping-warehouse')?.value;
    if (key===undefined || key==='') {draft.shippingError='请选择适用仓库。';return;}
    const rate=data.rates[Number(key)];if(!rate)return;
    Object.assign(s,rate,{basis:'volume',baseUnits:'1',stepUnits:'1',rounding:'exact'});
  } else {
    const components=selectedServices||$$('[data-shipping-service]').map(select=>select.value===''?null:data.rates[Number(select.value)]).filter(Boolean);
    if(!components.length){toast('请选择至少一项适用的 Yandex 配送服务。',true);return;}
    Object.assign(s,{basis:'fixed',warehouse:'Yandex '+data.fulfillment,baseRub:String(Math.round(components.reduce((sum,row)=>sum+row.amount,0)*100)/100),quote:{...data.dimensions,referenceSalePrice:String(data.referenceSalePrice),categoryId:data.categoryId,components}});
  }
  draft.input.shipping=s;draft.shippingError='';invalidatePricing(draft);
}
let comparisonModule;
async function showPricingComparison(draft) {
  const root=$('#pricing-comparison');
  if (!root?.isConnected || !activePricing(draft)) return;
  const shopId=state.activeShopId;
  try {
    comparisonModule ??= import('./pricing-comparison-ui.js').catch(error=>{comparisonModule=null;throw error;});
    const {mountPricingComparison}=await comparisonModule;
    if (!root.isConnected || !activePricing(draft)) return;
    mountPricingComparison(root,{draft,readOnly:false,packageRoute:useOzonRoute(draft),
      active:()=>activePricing(draft),makeId:newPricingPlanId,
      refreshRates:wbPricingCooling(draft)?undefined:()=>draft.reference||draft.input.sku?queryPricingRates(draft):draft.selectedCategory?queryPricingRates(draft,'category',draft.selectedCategory):loadPricingDirectory(draft),
      lookup:url=>api(url,'GET',undefined,null),
      save:async(input,id,creationId)=>{
        const data=await api('/api/pricing/plans','POST',{input,id,creationId:id?undefined:creationId},null);
        if(!data.plan?.id)throw new Error('没有收到方案保存确认。');
        draft.plans=[data.plan,...(draft.plans||[]).filter(row=>row.id!==data.plan.id)];
        updatePricingPlans(draft);
        return data.plan;
      }
    });
  } catch { if(root.isConnected)root.textContent='履约比价暂时无法加载，请恢复连接后重试。'; }
}
function bindPricingEvents() {
  const form = $('#pricing-form'); if (!form) return;
  const draft = pricingDraft();
  if(wbChinaShipping(draft.input) && !shippingQueryHint(draft) && !draft.shippingTimer && !draft.shippingLoading && !draft.shippingRates && !draft.shippingError && draft.input.shipping?.mode!=='wb-cn')queueShippingLookup(draft);
  resumeWbPricing(draft);paintDirectory(draft);
  void loadOzonRouteOptions(draft);
  void loadPricingEngine().catch(() => {});
  void showPricingComparison(draft);
  form.addEventListener('input', event => {
    if(event.target.name==='categorySearch'){
      draft.categoryQuery=event.target.value;clearTimeout(draft.directoryTimer);
      draft.directoryTimer=setTimeout(()=>loadPricingDirectory(draft),220);return;
    }
    if(event.target.id==='pricing-category-choice')return;
    const previous = { ...draft.input };
    pullPricingInput(form, draft);
    if(event.target.name==='rubPerCny' && wbChinaShipping(draft.input))queueShippingLookup(draft);
    const priceBandFxChanged=event.target.name==='rubPerCny'&&draft.priceCny&&pricingMarket(draft.input)==='cn';
    if(pricingMarket(draft.input)==='cn' && (event.target.name?.startsWith('shipping_') || ['feeLabel','feeAmount','feePercent','rateReference','sku','commissionPriceRub','category'].includes(event.target.name)))resetCrossborderFeeCheck(draft);
    if(event.target.name==='inboundMode'||event.target.name==='costCurrency'){
      if(event.target.name==='inboundMode'&&event.target.value!==(previous.inboundMode||'piece'))delete draft.input.inboundCost;
      const fields=$('#pricing-inbound');
      if(fields)fields.innerHTML=pricingInboundFields(draft.input);
    }else if(event.target.name==='inboundCost'||event.target.name==='shipping_weightKg'){
      const note=$('#pricing-inbound-note');
      if(note)note.textContent=pricingInboundNote(draft.input);
    }
    if (event.target.name?.startsWith('shipping_')) {
      if (event.target.name === 'shipping_rateDate' || event.target.name === 'shipping_ozonRfbsDelivery') {
        const policyNotes = $('#pricing-policy-notes');
        if (policyNotes) policyNotes.innerHTML = pricingPolicyNotes(draft.input);
      }
      if(event.target.name==='shipping_rateDate' && (pricingMarket(draft.input)==='cn'||draft.input.platform==='yandex')){
        clearTimeout(draft.skuTimer);draft.rateRequest=null;draft.rates=null;draft.ratesLoading=false;draft.commissionBand=null;draft.appliedRate=false;
        delete draft.input.commissionPercent;delete draft.input.tariffFloorRub;draft.input.commissionSource='待匹配官方费率';form.elements.commissionPercent.value='';
        delete draft.input.verifiedYandexPlacementDate;
        if(draft.input.platform==='yandex' && pricingMarket(draft.input)==='ru')void loadPricingDirectory(draft);
        if(draft.reference||draft.input.sku)void queryPricingRates(draft);
        else if(draft.selectedCategory)void queryPricingRates(draft,'category',draft.selectedCategory);
      }
      if (event.target.name==='shipping_mode') {
        draft.shippingChosen=event.target.value==='auto';
        clearAppliedShipping(draft);
        if (draft.shippingPreference==='manual') Object.assign(draft.input.shipping,{mode:'manual',multiplier:'1',baseUnits:'1',stepUnits:'1'});
      }
      if (['shipping_mode','shipping_lengthCm','shipping_widthCm','shipping_heightCm','shipping_weightKg','shipping_categoryId','shipping_referenceSalePrice','shipping_rateDate','shipping_ozonBasis','shipping_fromCluster','shipping_toCluster','shipping_priceBand'].includes(event.target.name)) queueShippingLookup(draft);
      invalidatePricing(draft); updatePricingResult(draft);
      if (['shipping_mode','shipping_basis','shipping_ozonBasis'].includes(event.target.name)) {
        $('#pricing-shipping').innerHTML=pricingShippingView(draft);
        void loadOzonRouteOptions(draft);
      }
      return;
    }
    if (priceBandFxChanged || ['commissionPriceRub','rateReference','sku'].includes(event.target.name)) {
      clearTimeout(draft.skuTimer);
      const skuChange=!priceBandFxChanged&&event.target.name!=='commissionPriceRub';
      if(skuChange && (event.target.name==='rateReference'||!draft.reference)){
        draft.input.category='';draft.categoryZh='';draft.selectedCategory=null;delete draft.input.officialCategoryId;delete draft.input.referenceSku;
        if(wbChinaShipping(draft.input))queueShippingLookup(draft);
        draft.input.platformFees=(draft.input.platformFees||[]).filter(row=>!draft.templateLabels?.includes(row.label));
        form.elements.category.value='';
      }
      draft.rateRequest=null;draft.ratesLoading=false;draft.rates=null;draft.ratesError='';draft.commissionBand=null;
      delete draft.input.commissionPercent;delete draft.input.tariffFloorRub;draft.input.commissionSource='待匹配官方费率';form.elements.commissionPercent.value='';
      draft.appliedRate=false;updatePricingRatePanel(draft);
      if(!skuChange){
        const lookupBySku=!!(draft.reference||draft.input.sku),category=draft.selectedCategory;
        if(lookupBySku||category)draft.skuTimer=setTimeout(()=>lookupBySku?queryPricingRates(draft):queryPricingRates(draft,'category',category),480);
      }
      if(skuChange){
        const sku=draft.reference||draft.input.sku;
        if(sku)draft.skuTimer=setTimeout(()=>queryPricingRates(draft),480);
        else { const catalog=$('#pricing-catalog');catalog.innerHTML=pricingCatalogView(draft);paintDirectory(draft); }
        invalidatePricing(draft);updatePricingResult(draft);
        if(event.target.name==='rateReference')return;
      }
    }
    if (['platform', 'sellerMarket', 'fulfillment'].includes(event.target.name)) {
      const selected=event.target.name==='fulfillment'&&draft.selectedCategory;
      setPricingContext(draft, previous); queueShippingLookup(draft); invalidatePricing(draft); renderView();
      if(draft.reference||draft.input.sku)void queryPricingRates(draft);
      else if(selected)void queryPricingRates(draft,'category',selected);
      return;
    }
    if (event.target.name === 'sku' && draft.input.platform==='ozon' && automaticShipping(draft)) {
      queueShippingLookup(draft);
      const controls=$('#pricing-ozon-route');
      if(controls)controls.innerHTML=ozonRouteFields(draft);
      void loadOzonRouteOptions(draft);
      invalidatePricing(draft);updatePricingResult(draft);return;
    }
    if (event.target.name === 'category' && previous.category !== draft.input.category) {
      if (draft.input.platform === 'yandex' && automaticShipping(draft)) {
        if (draft.input.shipping) delete draft.input.shipping.categoryId;
        if (form.elements.shipping_categoryId) form.elements.shipping_categoryId.value='';
        queueShippingLookup(draft);
      }
      if (!draft.categoryChanged && previous.category) {
        delete draft.input.commissionPercent; draft.input.commissionSource = '手填'; form.elements.commissionPercent.value = '';
        draft.input.platformFees = [];
        $('#pricing-fees').innerHTML = pricingFeesView(draft);
      }
      draft.categoryChanged = true;
    }
    if (event.target.name === 'commissionPercent') draft.input.commissionSource = '手填';
    if (!['name','sku'].includes(event.target.name)) { invalidatePricing(draft); updatePricingResult(draft); }
  });
  form.addEventListener('change', event => {
    if (['pricing-category-choice','pricing-rate-choice','pricing-band-choice'].includes(event.target.id)) {
      if(event.target.value==='')return;
      const i=Number(event.target.value);
      if(event.target.id==='pricing-category-choice'){
        const c=draft.directory?.items?.find(row=>row.categoryId===event.target.value);if(!c)return;
        resetCrossborderFeeCheck(draft);
        draft.rateRequest=null;clearTimeout(draft.skuTimer);
        draft.selectedCategory=c.categoryId;draft.input.officialCategoryId=c.categoryId;draft.input.category=c.name||c.categoryName;draft.categoryZh=c.categoryZh||'';
        if(wbChinaShipping(draft.input))queueShippingLookup(draft);
        if(draft.directory?.sku && draft.directory.sku===(draft.reference||draft.input.sku)){
          draft.input.referenceSku=draft.directory.sku;
        }else{
          draft.reference='';delete draft.input.referenceSku;if(form.elements.rateReference)form.elements.rateReference.value='';
        }
        form.elements.category.value=draft.input.category;
        delete draft.input.commissionPercent;delete draft.input.tariffFloorRub;draft.input.commissionSource='待匹配官方费率';form.elements.commissionPercent.value='';
        invalidatePricing(draft);updatePricingResult(draft);
        void queryPricingRates(draft,'category',draft.selectedCategory);
      }else if(event.target.id==='pricing-band-choice'){
        const band=draft.rates?.bands?.[i];if(!band)return;
        draft.commissionBand=band;draft.rates.options=(band.rates||[]).map(rate=>({...rate,priceBandLabel:bandLabel(band)}));
        useMatchingRate(draft);updatePricingRatePanel(draft);
      }else usePlatformRate(draft,draft.rates?.options?.[i]);
      return;
    }
    if (event.target.id==='pricing-shipping-warehouse') {
      if (event.target.value!=='') applyPricingShipping(draft,event.target.value);
      else { clearAppliedShipping(draft);invalidatePricing(draft); }
      updatePricingResult(draft);
      return;
    }
    if(event.target.name==='commissionPriceRub'){clearTimeout(draft.skuTimer);if(draft.reference||draft.input.sku)void queryPricingRates(draft);else if(draft.selectedCategory)void queryPricingRates(draft,'category',draft.selectedCategory);return;}
    if (event.target.name !== 'category' || !draft.categoryChanged) return;
    draft.categoryChanged = false;
    const profile = pricingProfile(draft);
    if (profile) { applyPricingProfile(draft, profile); refreshPricingContext(draft); }
    if(draft.input.category)void queryPricingRates(draft,'category');
  });
  form.addEventListener('keydown', event => {
    if (event.key === 'Enter' && ['sku','rateReference'].includes(event.target.name)) { event.preventDefault(); clearTimeout(draft.skuTimer);void queryPricingRates(draft); }
    if(event.key==='Enter' && event.target.name==='categorySearch'){event.preventDefault();clearTimeout(draft.directoryTimer);void loadPricingDirectory(draft);return;}
    if (event.key==='Enter' && event.target.name==='category') {event.preventDefault();void queryPricingRates(draft,'category');}
  });
  form.addEventListener('submit', async event => {
    event.preventDefault(); if (draft.submitting) return;
    pullPricingInput(form, draft);
    const save = event.submitter?.name === 'save';
    clearTimeout(draft.previewTimer);
    if (save && !draft.input.name) { draft.error = '请填写方案名称。'; updatePricingResult(draft); form.elements.name.focus(); return; }
    const revision = draft.revision, shopId = null, planId = draft.id;
    draft.submitting = true; draft.error = ''; updatePricingResult(draft);
    const submits = $$('[type=submit]', form); submits.forEach(button => { button.disabled = true; });
    try {
      const module=await loadPricingEngine();
      const input = pricingCalculationInput(draft,module);
      if (!activePricing(draft) || draft.revision !== revision) return;
      const calculated = module.calculatePricing(input);
      checkPriceBand(calculated.result,draft,module.platformExpenseQuote);
      draft.result = calculated.result;
      draft.changed = false;
      updatePricingResult(draft);
      if (save) {
        if(draft.unverified?.length)throw new Error('参考价尚有待核费用：'+draft.unverified.join('、'));
        const creationId = planId ? undefined : (draft.creationId ??= newPricingPlanId());
        const { plan } = await api('/api/pricing/plans', 'POST', { id: planId, creationId, input }, shopId);
        if (!plan?.id || !plan.input || !plan.result) throw new Error('服务器没有返回保存确认。请检查已保存方案。');
        const samePlan = draft.id === planId && (planId || draft.creationId === creationId);
        if (samePlan) {
          draft.id = plan.id;
          if (draft.revision === revision && draft.input.name === input.name && draft.input.sku === input.sku) {
            Object.assign(draft, { input: plan.input, result: plan.result, changed: false });
          }
        }
        if (activePricing(draft)) { toast('定价方案已保存。'); renderView(); await loadPricingPlans(); }
      }
    } catch (error) {
      if (draft.revision === revision && activePricing(draft)) {
        draft.error = save && error instanceof TypeError
          ? '与服务器的连接中断，保存状态待确认。输入和测算结果已保留在本页。恢复连接后，请先刷新已保存方案。'
          : error.message;
        updatePricingResult(draft);
      }
    }
    finally { draft.submitting = false; submits.forEach(button => { button.disabled = false; }); }
  });
}
async function pricingAction(button) {
  const draft = pricingDraft(), form = $('#pricing-form');
  if (form) pullPricingInput(form, draft);
  switch (button.dataset.pricingAction) {
    case 'find-wb-category': form?.elements.categorySearch?.focus(); return;
    case 'refresh': await loadPricingPlans(); return;
    case 'delete': {
      const plan=draft.plans?.find(item=>item.id===button.dataset.id);
      if(!plan||!window.confirm('删除定价方案「'+(plan.input.name||'未命名方案')+'」？'))return;
      await api('/api/pricing/plans','DELETE',{id:plan.id},null);
      if(draft.id===plan.id){draft.id=null;draft.creationId=null;}
      await loadPricingPlans();renderView();return;
    }
    case 'category-rates': if(wbPricingCooling(draft)||draft.directory?.loading)return;draft.directory=null;await loadPricingDirectory(draft);return;
    case 'more-categories': await loadPricingDirectory(draft,true);return;
    case 'rates': clearTimeout(draft.skuTimer);await queryPricingRates(draft); return;
    case 'shipping-rates': void loadOzonRouteOptions(draft);await queryPricingShipping(draft);return;
    case 'apply-shipping': applyPricingShipping(draft); break;
    case 'profile': {
      const p = pricingProfile(draft);
      if (!p) { draft.error = '当前平台、类目与履约方式没有已保存的费用档案。'; updatePricingResult(draft); return; }
      applyPricingProfile(draft, p); break;
    }
    case 'add-fee': resetCrossborderFeeCheck(draft);draft.input.platformFees.push({ label: '' });invalidatePricing(draft);break;
    case 'remove-fee': resetCrossborderFeeCheck(draft);draft.input.platformFees.splice(Number(button.dataset.index), 1); invalidatePricing(draft); break;
    case 'add-template':
      for (const fee of pricingFeeOptions(draft)) {
        if (!draft.input.platformFees.some(row => row.label === fee.label)) draft.input.platformFees.push({ label: fee.label });
      }
      break;
    case 'new': {
      clearWbTariffRetry(draft);
      clearTimeout(draft.previewTimer);clearTimeout(draft.directoryTimer);
      draft.routeOptions=null;draft.routeOptionsLoading=false;draft.currentExpense=null;draft.unverified=[];
      clearTimeout(draft.skuTimer);draft.categoryQuery='';draft.categoryZh='';draft.directory=null;
      draft.priceCny='';draft.priceRub='';draft.selectedCategory=null;draft.commissionBand=null;draft.templateLabels=[];draft.appliedRate=false;
      const current = draft.input.platform, market=pricingMarket(draft.input),savedFx=draft.input.rubPerCny??10;
      draft.creationId = undefined;
      resetShippingLookup(draft);draft.shippingPreference=current==='ozon'?'auto':'manual';draft.shippingChosen=false;draft.routeByPackage=false;
      Object.assign(draft, { input: { platform: current, sellerMarket:market, priceCurrency:market==='cn'?'CNY':'RUB', fulfillment:market==='cn'&&current==='ozon'?'RFBS':'FBS', inboundMode:'kg', costCurrency: 'CNY', rubPerCny:savedFx, promotionPercent: promotionExamples[current], platformFees: [], commissionSource: '手填' }, id: null, result: null, changed: false, error: '', reference: '', rates: null, ratesError: '', rateRequest: null, ratesLoading: false, categoryChanged: false });
      draft.shippingRates=null; draft.shippingError=''; draft.shippingRequest=null; draft.shippingLoading=false;
      draft.revision = (draft.revision || 0) + 1; break;
    }
    case 'open': {
      clearWbTariffRetry(draft);
      clearTimeout(draft.previewTimer);clearTimeout(draft.directoryTimer);
      draft.routeOptions=null;draft.routeOptionsLoading=false;draft.currentExpense=null;draft.unverified=[];
      clearTimeout(draft.skuTimer);draft.categoryQuery='';draft.categoryZh='';draft.directory=null;
      draft.priceCny='';draft.priceRub='';draft.selectedCategory=null;draft.commissionBand=null;draft.templateLabels=[];draft.appliedRate=false;
      const plan = draft.plans?.find(item => String(item.id) === button.dataset.id);
      if (!plan) return;
      draft.creationId = undefined;
      resetShippingLookup(draft);draft.shippingPreference=undefined;draft.shippingChosen=false;draft.routeByPackage=plan.input.shipping?.mode==='ozon-route';
      Object.assign(draft, { id: plan.id, input: pricingPlanInput(plan.input), result: plan.result, error: '', changed: false, reference: '', rates: null, ratesError: '', rateRequest: null, ratesLoading: false, categoryChanged: false });
      draft.shippingRates=null; draft.shippingError=''; draft.shippingRequest=null; draft.shippingLoading=false;
      draft.selectedCategory=plan.input.officialCategoryId;draft.reference=plan.input.referenceSku||'';
      if(wbChinaShipping(draft.input)){
        draft.result=null;
        draft.shippingPreference='auto';
        queueShippingLookup(draft);
      }
      const legacyFreight=plan.input.shipping?.mode==='ozon' && plan.input.shipping.quote?.kind!=='current-upper';
      if(!legacyFreight && (draft.reference || draft.selectedCategory))queueMicrotask(()=>draft.reference?queryPricingRates(draft):queryPricingRates(draft,'category',draft.selectedCategory));
      draft.revision = (draft.revision || 0) + 1; break;
    }
    default: return;
  }
  renderView();
  if (button.dataset.pricingAction === 'open') $('#pricing-form').scrollIntoView({ block: 'start' });
}
function settingsView() {
  const settings=shopSettingsView();
  if(currentShop().platform==='ozon'){
    const zone=orderZone(null),locked=isReadOnly()?' disabled':'';
    const market=state.data.settings?.ozonSellerMarket || '';
    const verifiedMarket=state.data.mode!=='demo'&&state.data.settings?.ozonOfficialMarket;
    const marketLock=verifiedMarket?' disabled':locked;
    const marketForm=`<section class="panel form-panel"><h2>店铺合同市场</h2><form id="ozon-market-form"><label>卖家合同所属市场<select name="ozonSellerMarket"${marketLock}><option value=""${market===''?' selected':''}>尚未确认</option><option value="ru"${market==='ru'?' selected':''}>俄罗斯本土</option><option value="cn"${market==='cn'?' selected':''}>中国跨境</option></select></label><p class="field-help">${verifiedMarket?'已按官方账号资料确认注册地和合同市场。':'按本店签订的卖家合同选择。账本据此匹配相应市场的结算规则。'}</p><button type="submit" class="btn small primary"${marketLock}>保存合同市场</button></form></section>`;
    return settings+marketForm+`<section class="panel form-panel"><h2>订单日期口径</h2><form id="order-zone-form"><label>Ozon 下单时区<select name="orderTimeZone"${locked}><option value="Asia/Shanghai"${zone==='Asia/Shanghai'?' selected':''}>北京时间（UTC+8）</option><option value="Europe/Moscow"${zone==='Europe/Moscow'?' selected':''}>莫斯科时间（UTC+3）</option></select></label><button type="submit" class="btn small primary"${locked}>保存时区</button></form></section>`;
  }
  if(currentShop().platform!=='wb')return settings;
  return `${settings}<section class="panel form-panel" id="wb-finance-file"><h2>WB 财务周报及日报</h2><p class="field-help">上传本店 WB 官方日明细或周明细，在订单详情按 Srid 核对销售、退款和费用。</p><label>上传 WB 官方财务明细（XLSX 或 ZIP）<input type="file" accept=".xlsx,.zip" id="wb-finance-upload"></label><div id="wb-finance-archive"></div><div id="wb-finance-preview" role="status"></div><div id="wb-finance-confirm"></div></section>`;
}
function showWbFinanceRows(preview, report, page) {
  const batch=50,rows=report.rows||[],count=rows.length,start=page*batch;
  const amount=v=>esc(v??'—');
  const labels=new Map(rows.flatMap(r=>(r.components||[]).map(c=>[c.field,c.label])));
  const metrics=Object.entries(report.summary?.byField||{}).map(([k,v])=>`<li>${esc(labels.get(k)||k)} · ${amount(v)}</li>`).join('');
  const table=rows.slice(start,start+batch).map(r=>`<tr><td>${esc(r.sequence||r.row)}</td><td>${esc(r.date||'—')}</td><td>${esc(r.order||'—')}<span class="cell-secondary">SKU ${esc(r.sku||'—')}</span></td><td>${esc(r.operation||'—')}<span class="cell-secondary">${esc(r.reason||'')}</span></td><td class="num">${amount(r.amountRub)}</td><td><details><summary>查看分项</summary>${(r.components||[]).map(c=>`<p>${esc(c.label||c.field)} · ${amount(c.amountRub)}</p>`).join('')||'未列分项'}</details></td></tr>`).join('');
  preview.innerHTML=`<h3>${esc(report.filename||'WB 财务报表')}</h3><p>报表编号 ${esc(report.reportId||'待核')} · 销售日 ${esc(report.saleDateFrom||'—')} 至 ${esc(report.saleDateTo||'—')} · 共 ${num(count)} 条</p><p><strong>报表收支净额 ${amount(report.summary?.netRub)}</strong> · 销售 ${num(report.summary?.saleQuantity)} 件</p><p class="field-help">${report.currencyVerified?'文件币种 '+esc(report.currency):'文件未列币种，按原表金额展示'}。明细日期为销售日，财务入账日未列。</p>${(report.warnings||[]).map(w=>`<p class="field-help">${esc(w)}</p>`).join('')}<details><summary>收支分项合计</summary><ul>${metrics}</ul></details><div class="table-scroll"><table><thead><tr><th>明细行</th><th>销售日</th><th>订单 / 商品</th><th>业务项目</th><th class="num">原表净额</th><th>费用组成</th></tr></thead><tbody>${table}</tbody></table></div><div class="table-bottom"><span>第 ${Math.min(count,start+1)}–${Math.min(count,start+batch)} 条</span><div><button type="button" class="btn small" data-wb-prev ${page===0?'disabled':''}>上一页</button> <button type="button" class="btn small" data-wb-next ${start+batch>=count?'disabled':''}>下一页</button></div></div>`;
  $('[data-wb-prev]',preview).onclick=()=>showWbFinanceRows(preview,report,page-1);
  $('[data-wb-next]',preview).onclick=()=>showWbFinanceRows(preview,report,page+1);
}
function wbSettlementDocumentsView(documents){
  if(!documents.length)return '';
  return '<h3 class="detail-section-title">WB 店铺结算凭证</h3><div class="table-scroll"><table><thead><tr><th>报告号</th><th>结算期间</th><th>销售及服务</th><th>抵扣</th><th>应付卖家</th><th>原件</th></tr></thead><tbody>'+
    documents.map(doc=>'<tr><td>'+esc(doc.reportId)+'</td><td>'+esc(doc.from===doc.to?doc.from:doc.from+' 至 '+doc.to)+'</td>'+
      [doc.sales,doc.deductions,doc.payable].map(value=>'<td class="num">'+(value==null?'待核':esc(value)+' '+esc(doc.currency||'币种待核'))+'</td>').join('')+
      '<td><button type="button" class="btn small" data-wb-document="'+esc(doc.reportId)+'">下载 ZIP</button></td></tr>').join('')+
    '</tbody></table></div><p class="field-help">这些凭证为店铺结算汇总，未按订单分摊。</p>';
}
function bindWbFinanceUpload() {
  const input=$('#wb-finance-upload');
  if(!input || currentShop().platform!=='wb')return;
  const preview=$('#wb-finance-preview'),archive=$('#wb-finance-archive'),confirm=$('#wb-finance-confirm');
  const shopId=state.activeShopId,epoch=authEpoch;
  const attached=()=>shopId===state.activeShopId&&epoch===authEpoch&&preview.isConnected;
  let sequence=0,listSequence=0;
  async function refreshArchive(){
    const listTicket=++listSequence;
    try {
      const {reports,settlementDocuments=[]}=await api('/api/wb/finance-file/archive','GET',undefined,shopId);
      if(!attached()||listTicket!==listSequence)return;
      archive.innerHTML=reports.length?`<label>本店已归档周报<select id="wb-finance-saved"><option value="">选择报表</option>${reports.map(r=>`<option value="${esc(r.reportId)}">№ ${esc(r.reportId)} · ${num(r.rowCount)} 条 · ${esc(r.netRub)} ${esc(r.verifiedCurrency||r.currency||'')}${r.verifiedPeriod?' · 已核验':''}</option>`).join('')}</select></label>`:'<p class="field-help">本店暂无已归档周报。</p>';
      const picker=$('#wb-finance-saved',archive);
      if(settlementDocuments.length){
        archive.insertAdjacentHTML('beforeend',wbSettlementDocumentsView(settlementDocuments));
        archive.querySelectorAll('[data-wb-document]').forEach(button=>{
          button.onclick=async()=>{
            const id=button.dataset.wbDocument;
            button.disabled=true;
            try{
              const response=await fetch('/api/wb/finance-file/document?reportId='+encodeURIComponent(id),{credentials:'same-origin',cache:'no-store',headers:{'X-Ozon-Local':'1','X-Ledger-Shop':shopId}});
              if(!response.ok)throw new Error((await response.json().catch(()=>({}))).error||'下载未完成。');
              if(!response.headers.get('Content-Type')?.startsWith('application/zip'))throw new Error('结算文件格式无效。');
              const blob=await response.blob();if(!attached())return;
              const url=URL.createObjectURL(blob),link=document.createElement('a');
              link.href=url;link.download='weekly-implementation-report-'+id+'.zip';link.click();setTimeout(()=>URL.revokeObjectURL(url),30000);
            }catch(error){if(attached())toast(error.message);}finally{button.disabled=false;}
          };
        });
      }
      if(picker)picker.onchange=async()=>{
        const ticket=++sequence,id=picker.value;
        preview.replaceChildren();confirm.replaceChildren();
        if(!id)return;
        preview.textContent='正在打开周报…';
        try{
          const report=await api('/api/wb/finance-file/archive?reportId='+encodeURIComponent(id),'GET',undefined,shopId);
          if(attached()&&ticket===sequence)showWbFinanceRows(preview,report,0);
        }catch(error){if(attached()&&ticket===sequence)preview.textContent=error.message;}
      };
    }catch(error){if(attached()&&listTicket===listSequence)archive.textContent=error.message;}
  }
  refreshArchive();
  input.addEventListener('change',async()=>{
    const file=input.files?.[0],ticket=++sequence,picker=$('#wb-finance-saved',archive);
    input.value='';if(picker)picker.value='';preview.replaceChildren();confirm.replaceChildren();
    if(!file)return;
    if(!/\.(xlsx|zip)$/i.test(file.name)||file.size>3*1024*1024){preview.textContent='请选择 3 MB 以内的官方 XLSX 明细表或原始 ZIP 压缩包。';return;}
    const current=()=>ticket===sequence&&attached();
    preview.textContent='正在读取财务明细…';
    try{
      const bytes=new Uint8Array(await file.arrayBuffer());
      if(!current())return;
      let binary='';
      for(let i=0;i<bytes.length;i+=16384)binary+=String.fromCharCode(...bytes.subarray(i,i+16384));
      const upload={filename:file.name,data:btoa(binary)};
      const report=await api('/api/wb/finance-file/preview','POST',upload,shopId);
      if(!current())return;
      showWbFinanceRows(preview,report,0);
      if(isReadOnly()||state.data?.mode==='demo')return;
      if(!report.reportId){confirm.textContent='归档需要 WB 原始文件名中的报表编号。';return;}
      confirm.innerHTML=`<div class="form-actions"><label><input type="checkbox" data-wb-owner> 我已核对该周报属于「${esc(shopName())}」</label><button type="button" class="btn primary" data-wb-save disabled>归档到本店</button></div><p data-wb-result role="status"></p>`;
      const owner=$('[data-wb-owner]',confirm),save=$('[data-wb-save]',confirm),result=$('[data-wb-result]',confirm);
      owner.onchange=()=>{save.disabled=!owner.checked;};
      save.onclick=async()=>{
        if(!current()||!owner.checked||save.disabled)return;
        save.disabled=true;owner.disabled=true;
        try {
          const saved=await api('/api/wb/finance-file/archive','POST',{...upload,previewSha256:report.sha256,confirmedShopId:shopId},shopId);
          if(current()){confirm.textContent=saved.existing?'本店已归档同一份周报。':'周报已归档到本店。';refreshArchive();}
        }catch(error){if(current()){result.textContent=error.message;owner.disabled=false;save.disabled=!owner.checked;}}
      };
    }catch(error){if(current())preview.textContent=error.message;}
  });
}
function shopSettingsView() {
  if (isReadOnly()) return readOnlySettingsView();
  const settings = state.data.settings || {};
  const connected = state.data.connected;
  const connection = state.data.connection || {};
  const platform = currentShop().platform || 'ozon';
  const label = shopPlatformName(currentShop());
  const shops = state.shops.length ? state.shops : [currentShop()];
  const instructions = platform === 'wb' ? 'WB 店铺令牌按权限读取数据：Marketplace 读取 FBS 发货单，Analytics 读取订单状态流，Statistics 读取订单统计，Finance 读取财务流水。' : platform === 'yandex' ? '填写此店铺的 API Key、Business ID 与 Campaign ID。使用财务会计及订单只读权限；Campaign ID 对应当前店铺。' : '在 Ozon Seller 后台创建具有财务读取权限的 API Key，再填写下方信息。';
  const marketField = `<label>${platform==='wb'?'WB':'Yandex'} 店铺所属市场<select name="${platform}SellerMarket"><option value="">尚未指定</option><option value="cn"${settings[platform+'SellerMarket']==='cn'?' selected':''}>中国跨境</option><option value="ru"${settings[platform+'SellerMarket']==='ru'?' selected':''}>俄罗斯本土</option></select></label>`;
  const ids = platform === 'ozon' ? `<label>Client ID<input name="clientId" value="${esc(settings.clientId || '')}" placeholder="Ozon 后台中的 Client ID" inputmode="numeric" maxlength="100" autocomplete="off" required></label>` : platform === 'yandex' ? `<div class="form-grid"><label>Business ID<input name="businessId" type="number" min="1" step="1" value="${esc(settings.businessId || '')}" placeholder="正整数业务 ID" required></label><label>Campaign ID<input name="campaignId" type="number" min="1" step="1" value="${esc(settings.campaignId || '')}" placeholder="当前店铺 ID" required></label></div>${marketField}` : platform==='wb'?marketField:'';
  const portal = platform === 'wb' ? (settings.wbSellerMarket==='cn'?'https://seller.wildberries.cn/':'https://seller.wildberries.ru/') : platform === 'yandex' ? 'https://partner.market.yandex.ru/' : (settings.sellerMarket==='cn'?'https://seller.lotmi.cn/':'https://seller.ozon.ru/');
  return `<section class="panel store-management"><div class="panel-head"><div class="panel-title"><h2>我的店铺</h2><p>各店铺独立保存；子账号店铺标为只读</p></div><button class="btn primary small" data-action="add-shop">${icon('plus')}新增店铺</button></div><div class="shop-cards">${shops.map(shop => `<button class="shop-card ${shop.id === state.activeShopId ? 'selected' : ''}" data-select-shop="${esc(shop.id || '')}" data-shop-view="settings"><span class="platform-chip ${esc(shop.platform)}">${esc(shopPlatformName(shop))}</span><strong>${esc(shop.name)}</strong><span class="shop-card-status">${shop.id === state.activeShopId ? '当前店铺 · ' : ''}<span data-shop-finance-status="${esc(shop.id || '')}" title="${esc(shopFinanceStatus(shop).detail)}">${esc(shopFinanceStatus(shop).label)}</span> · ${num(shop.entryCount)} 笔财务流水</span></button>`).join('')}</div></section><div class="settings-grid"><section class="panel form-panel"><div class="connection-heading"><span class="platform-chip ${esc(platform)}">${esc(label)}</span><h2>${esc(shopName())}</h2><span class="tag ${connected ? '' : 'neutral'}">${connected ? '连接已保存' : '未配置'}</span></div><p>${instructions}</p><form id="connection-form" autocomplete="off"><label>店铺名称<input name="shopName" value="${esc(settings.shopName || currentShop().baseName || currentShop().name || '')}" placeholder="例如：俄罗斯一店" maxlength="80" required></label>${ids}<label>${platform === 'wb' ? 'API Token' : 'API Key'}<input name="apiKey" type="password" placeholder="${connected ? '已保存，留空保留当前店铺密钥' : '在此处粘贴当前店铺密钥'}" autocomplete="new-password" ${connected ? '' : 'required'}></label><p class="field-help">保存连接仅保存凭据，财务同步状态请查看上方店铺卡片。${platform==='wb'?'选择中国跨境后，所有登录账号可查 WB 中国类目佣金。店铺订单和财务仍按账号权限查看。':'凭据保存在服务器。'}</p><div class="form-actions"><button type="submit" class="btn primary">${icon('check')}保存当前店铺连接</button><button type="button" class="btn" id="test-connection" ${connected ? '' : 'disabled'}>${icon('link')}测试连接</button></div><div id="connection-result" class="inline-error" role="status">${connection.lastChecked ? `上次测试：${esc(timeFormat(connection.lastChecked))} · ${esc(connection.status || '未知')}` : ''}</div></form>${yandexCampaignDetails(connectionTests.get(state.activeShopId))}</section><div><section class="panel"><div class="panel-head"><div class="panel-title"><h2>当前店铺的独立账本</h2><p>${esc(label)} · ${esc(shopName())}</p></div></div><div class="security-list"><div class="security-item">${icon('refresh')}<div><h3>分别同步平台数据</h3><p>顶部按钮仅同步当前店铺的实际订单和财务数据。新店铺需要配置连接并同步后才会产生经营金额。</p></div></div><div class="security-item">${icon('box')}<div><h3>独立成本与手动汇率</h3><p>各店铺单独填写 SKU 进货成本及 CNY / RUB 核算汇率；相同 SKU 不跨店共享成本。</p><button class="text-button" data-action="shop-costs">维护本店成本与汇率 →</button></div></div><div class="security-item">${icon('database')}<div><h3>全部店铺统一查看</h3><p>跨店总览只汇总已同步的 RUB 经营金额，缺失成本继续标记为暂估，原始流水保留在各店账本。</p><button class="text-button" data-view="portfolio">打开全部店铺总览 →</button></div></div></div><a class="help-link" href="${portal}" target="_blank" rel="noopener noreferrer">打开 ${esc(label)} 商家后台 ↗</a></section><div class="notice info" style="margin-top:20px">当前店铺：${esc(shopName())}。连接、汇率、成本及导出备份均按当前店铺处理。</div></div></div>`;
}
function yandexCampaignDetails(result) {
  if (!result?.selectedCampaign || currentShop().platform !== 'yandex') return '';
  const selected = result.selectedCampaign;
  const other = (Array.isArray(result.availableCampaigns) ? result.availableCampaigns : []).filter(campaign => String(campaign.id) !== String(selected.id));
  const availability = { AVAILABLE: 'API 可用', DISABLED_BY_INACTIVITY: 'API 因长期未上架商品停用', DISABLED_BY_NO_ACTIVE_CONTRACT: 'API 因无有效合同停用', MANUALLY_DISABLED: 'API 已手动停用', DISABLED_BY_NO_PLACEMENT_TYPE: 'API 因未设置履约类型停用' };
  const describe = campaign => `${campaign.domain || '未返回店名'} · Campaign ID ${campaign.id || '—'} · 履约 ${campaign.placementType || '未返回'} · ${availability[campaign.apiAvailability] || campaign.apiAvailability || '未返回 API 状态'}`;
  return `<div class="notice info"><div><strong>当前配置的 Yandex 店铺</strong><p>${esc(describe(selected))}</p><p>所属业务：${esc(selected.business?.name || '—')} · Business ID ${esc(selected.business?.id || '—')}</p><p>订单按此 Campaign ID 同步。请核对它是否与平台中查看的店铺和履约方式一致。</p>${other.length ? `<details><summary>同一业务下还有 ${num(other.length)} 家店铺</summary><ul>${other.map(campaign => `<li>${esc(describe(campaign))}</li>`).join('')}</ul><p>如需统计这些店铺，请在「店铺管理与连接」中分别新增绑定各自的 Campaign ID。系统不会自动切换或合并店铺。</p></details>` : '<p>本次连接测试未返回其他同业务店铺。</p>'}</div></div>`;
}
function cancelOrderDetailLoad() {
  const request = orderDetailLoad.request; orderDetailLoad.request = null;
  if (request) { clearTimeout(request.timeout); request.controller.abort(); }
}
function orderEstimate(order) {
  return state.dateBasis === 'order' ? order.estimate : null;
}
function orderEstimateAuditView(estimate) {
  const audit=estimate?.audit;
  if(!audit)return '';
  const percentage=value=>numeric(value)?`${value.toLocaleString('zh-CN',{maximumFractionDigits:6})}%`:'—';
  const productRows=(audit.products||[]).map(product=>{
    const model=product.model,predicted=product.predicted,cost=product.cost;
    const scope=model?.selection==='same-fulfillment-sku-history'?'同履约方式、同 SKU':'同履约方式、本店商品';
    const basis=model?`${scope} · ${num(model.sampleCount)} 单 · ${model.deliverySchema||'履约未知'} · ${model.dateFrom||'—'} 至 ${model.dateTo||'—'}`:estimate.method==='order-posted-fees'?'本单已取得的佣金与物流费用':'缺少可靠历史费用样本';
    return `<tr><td><strong>${esc(product.sku||'SKU 未提供')}</strong><span class="cell-secondary">${esc(product.offerId||'')} ${esc(product.name||'')}</span></td><td class="num">${money(product.unitOrderPrice,true)} × ${numeric(product.quantity)?num(product.quantity):'—'}<span class="cell-secondary">商品金额 ${money(product.orderSales,true)}</span><span class="cell-secondary">${esc(product.salesSource||'平台订单')}</span></td><td>${esc(basis)}${model?`<span class="cell-secondary">样本销售额 ${money(model.sales,true)} · 数量 ${num(model.quantity)}</span><span class="cell-secondary">${estimate.policyBasis==='buyer-sale-and-posting-commission'?'货件列明佣金':'佣金 '+percentage(model.commissionRatePercent)} → ${money(predicted?.commission,true)}<br>物流 ${money(model.logisticsPerUnit,true)} / 件 → ${money(predicted?.logistics,true)}<br>其他 ${percentage(model.otherRatePercent)} → ${money(predicted?.other,true)}</span>`:''}</td><td class="num">${cost?.missing?'未填，按 0 暂估':cost?`${currencyMoney(cost.unitCost,cost.currency)} / 件`:'—'}<span class="cell-secondary">${cost?.effectiveFrom?`生效日 ${esc(cost.effectiveFrom)}`:''}</span><span class="cell-secondary">本商品成本 ${money(predicted?.knownCost,true)}</span></td></tr>`;
  }).join('');
  const fields=[['佣金','commission'],['物流','logistics'],['其他费用','other'],['本单广告','advertising'],['货物成本','knownCost'],['总花费（含成本）','netExpenses']];
  const amount=(source,key)=>`${money(source?.[key],true)}<span class="cell-secondary">${currencyMoney(source?.[key+'Cny'],'CNY')}</span>`;
  return `<details class="order-estimate-audit" open><summary>逐单计算依据 · ${esc(audit.deliverySchema||'履约方式待核')}</summary><p class="detail-note">商品金额和数量来自平台订单，折算单价显示有舍入，以商品总额为准；费率来自更早订单的实际费用样本，不是平台当前报价。未发布的费用不会作为免费处理。</p><div class="table-scroll"><table><thead><tr><th>商品</th><th class="num">订单折算单价 × 数量</th><th>历史费用依据与商品预估</th><th class="num">进货成本</th></tr></thead><tbody>${productRows}</tbody></table></div><h4>已入账与补充预估对照</h4><div class="table-scroll"><table><thead><tr><th>费用项目</th><th class="num">账本已计</th><th class="num">补充预估</th><th class="num">整单预计</th></tr></thead><tbody>${fields.map(([label,key])=>`<tr><td>${label}</td><td class="num">${amount(audit.observed,key)}</td><td class="num">${amount(audit.additional,key)}</td><td class="num">${amount(audit.combined,key)}</td></tr>`).join('')}</tbody></table></div><p class="detail-note">费用取已知费用与模型估算的较高值，只补不足部分；广告仅列本单已入账金额。预计平台净收款未扣货物成本，也不是银行到账金额。汇率 1 CNY = ${numeric(audit.rubPerCny)?num(audit.rubPerCny):'—'} RUB；人民币分项独立换算，舍入可能相差 0.01 元。</p>${audit.notes?.length?`<ul class="order-estimate-notes">${audit.notes.map(note=>`<li>${esc(note)}</li>`).join('')}</ul>`:''}</details>`;
}
function orderEstimateView(order) {
  if (order.cancelledBeforeShipment) {
    const estimate=orderEstimate(order);
    return `<section class="order-estimate-panel" aria-label="发货前取消核算"><h3>发货前取消</h3><p>货物成本为 0，不预估销售收入、佣金或物流费。实际扣款或返还按平台流水计入。</p>${numeric(estimate?.profit)?`<p>预估利润 <strong>${money(estimate.profit,true)}</strong> · ${currencyMoney(estimate.profitCny,'CNY')}</p>`:''}</section>`;
  }
  const estimate = orderEstimate(order);
  if (!estimate) return '';
  const available = estimate.available && numeric(estimate.profit);
  const cashBasis = orderCashBasis(order);
  const notes = [];
  if(estimate.policyBasis==='historical-reference')notes.push('Ozon 俄罗斯本土已调整折扣结算，本订单暂按原卖家货价和历史费用成对估算，待实际成交与费用核实。');
  if (estimate.refundReview) notes.push('订单有退款或退货，退款金额待核。');
  else if (estimate.excluded) notes.push('订单已取消或终止，不预估成交收入。');
  if (estimate.missingPrice) notes.push('缺少完整的平台商品金额，请同步订单数据。');
  if (estimate.missingQuantity) notes.push('商品 SKU 或数量不完整，请同步订单数据。');
  if (estimate.missingFee) {
    if (currentShop().platform === 'wb' && estimate.fulfillmentConflict) notes.push('发货单与财务记录的履约方式冲突，平台费用待核。');
    else if (currentShop().platform === 'wb' && numeric(estimate.historicalSampleCount)) {
      notes.push(`本店相同履约方式可用于预估佣金和物流的历史结算订单有 ${num(estimate.historicalSampleCount)} 单，至少需要 ${num(estimate.minimumHistoricalPostings || 3)} 单。`);
    } else notes.push(`缺少可靠费用依据；使用历史预估至少需要 ${num(estimate.minimumHistoricalPostings || 3)} 个更早的有效订单样本。`);
  }
  if (estimate.breakdownReview) notes.push('实际费用有未分类差额，请先核对流水。');
  if (estimate.missingCostSkuCount) notes.push(`有 ${num(estimate.missingCostSkuCount)} 个 SKU 未填成本，按 0 暂估，当前利润未扣该项成本${estimate.missingCostSkus?.length ? `：${estimate.missingCostSkus.join('、')}` : ''}。`);
  if (!available && !notes.length) notes.push('价格、数量或费用依据不足，暂不能计算。');
  const method = { 'order-posted-fees': '本单已取得的佣金与物流费用', 'sku-history': '同 SKU 较早订单的费用样本', 'shop-history': '同 SKU 样本不足，采用本店较早订单的费用样本', 'observed-gross-services': '本订单已取得的平台毛服务费用', 'observed-fees-provisional':'按本单已发生的佣金和物流等费用暂估，后续费用可能补记' }[estimate.method] || '平台订单金额与已知费用';
  const sample = numeric(estimate.historicalSampleCount) ? ` · ${num(estimate.historicalSampleCount)} 个样本` : '';
  const rows = [
    ...(numeric(estimate.refunds) && estimate.refunds!==0 ? [['实际净退款','refunds',-1,'平台退款支出减退款冲回']] : []),
    ['预估销售收入', 'sales', 1, ['buyer-sale-and-posting-commission','realized-history'].includes(estimate.policyBasis)?'Ozon 货件买家实际成交金额':'平台订单商品金额'],
    ['预估平台佣金', 'commission', -1, estimate.policyBasis==='buyer-sale-and-posting-commission'?'Ozon 货件列明佣金':method],
    ['预估物流费用', 'logistics', -1, method],
    ['预估其他费用', 'other', -1, method],
    [cashBasis ? '广告费用参考' : '已入账广告费用', 'advertising', -1, cashBasis ? '同口径的毛服务费用' : '仅计当前订单实际广告流水'],
    ['已填 SKU 成本', 'knownCost', -1, estimate.missingCostSkuCount ? '按下单日生效成本；缺失部分按 0 暂估' : '按下单日生效的 SKU 成本 × 平台数量'],
  ];
  const title = estimate.partialSale ? '部分商品已入账 · 整单利润核算' : notAccrued(order) ? '暂入账预估' : '尚无销售入账 · 订单预估';
  const profitLabel = cashBasis ? '预估收支参考净额' : '预估利润';
  const beforeFees = wbBeforeFees(order, estimate);
  const pendingPrice = numeric(order.wbOrderAmount) && !estimate.excluded
    ? `<p class="order-estimate-unavailable">WB 订单参考价 <strong>${shopMoney(order.wbOrderAmount,true,wbNativeYuan(order))}</strong>${numeric(beforeFees) ? `，减货物成本 ${shopMoney(order.registeredSkuCost.amount,true)}，扣费前余额 <strong>${shopMoney(beforeFees,true)}</strong>` : ''} · 预计净收款与利润待核</p>`
    : '<p class="order-estimate-unavailable">预估金额：—</p>';
  return `<section class="order-estimate-panel" aria-label="${title}"><div class="order-estimate-heading"><h3>${title}</h3><span class="tag estimated">${available ? '预估' : estimate.excluded ? '不作预估' : '待补数据'}</span></div><p class="order-estimate-caption">${available ? `${esc(method)}${sample}。` : ''}预估以最终入账为准。</p>${available ? `<div class="order-estimate-summary"><div><span>预估平台净额（未扣货物成本）</span><strong>${shopMoney(estimate.netBeforeCost, true, estimate.netBeforeCostCny)}</strong><small>${yuanShop()?money(estimate.netBeforeCost,true):currencyMoney(estimate.netBeforeCostCny, 'CNY')}</small></div><div><span>${profitLabel}</span><strong class="${estimate.profit < 0 ? 'negative' : 'positive'}">${shopMoney(estimate.profit, true, estimate.profitCny)}</strong><small>${yuanShop()?money(estimate.profit,true):currencyMoney(estimate.profitCny, 'CNY')}</small></div></div><div class="table-scroll"><table><thead><tr><th>预估项目 / 依据</th><th class="num">金额（${yuanShop()?'CNY':'RUB'}）</th></tr></thead><tbody>${rows.map(([label, key, sign, source]) => { const value = numeric(estimate[key]) ? sign * estimate[key] || 0 : null; return `<tr><td>${label}<span class="cell-secondary">${esc(source)}</span></td><td class="num ${numeric(value) ? value < 0 ? 'negative' : value > 0 ? 'positive' : '' : ''}">${shopMoney(value, true)}</td></tr>`; }).join('')}</tbody><tfoot><tr><th>${profitLabel}</th><td class="num ${estimate.profit < 0 ? 'negative' : 'positive'}">${shopMoney(estimate.profit, true, estimate.profitCny)}</td></tr></tfoot></table></div>` : pendingPrice}${orderEstimateAuditView(estimate)}${notes.length ? `<ul class="order-estimate-notes">${notes.map(note => `<li>${esc(note)}</li>`).join('')}</ul>` : ''}<p class="order-estimate-caption">${cashBasis ? '商品金额与积分不重复相加，费用使用积分抵扣前毛额；仅作经营参考。' : '已入账费用计入一次，按较高的已知或预估费用扣除。广告仅计实际流水。'} 店铺公共费用未分摊。实际入账流水单独列示。</p></section>`;
}
function restockCreditsView(order) {
  const credits=order.restockCredits||[], events=order.restockEvents||[];
  const skus=[...new Set([...(order.platformProducts||[]),...(order.items||[])].map(item=>item.sku).filter(Boolean))];
  const editable=!order.cancelledBeforeShipment && state.data?.mode==='live' && !isReadOnly() && skus.length;
  if (!credits.length&&!events.length&&!editable) return '';
  const rows=credits.map(credit=>`<tr><td>${esc(credit.date)}</td><td>${esc(credit.sku)}</td><td class="num">${num(credit.quantity)}</td><td class="num">${money(credit.unitCostRub)}</td><td class="num">${money(credit.amountRub)}</td></tr>`).join('');
  const receipts=events.map(entry=>`<li>${esc(entry.date)} · SKU ${esc(entry.sku)} · ${num(entry.quantity)} 件 · ${entry.source==='manual.official-sellable-document'?`官方凭证 ${esc(entry.documentId)} · 登记人 ${esc(entry.actorName||entry.recordedByName||entry.actorId||'未记录')}`:`平台记录 ${esc(entry.documentId||entry.id)}`}</li>`).join('');
  const form=editable?`<details><summary>登记官方仓可售入库</summary><form class="form-panel" data-restock-form data-posting="${esc(order.postingNumber)}"><p class="detail-note">以官方仓已恢复可售的凭证为准，在途、签收待检的退件请等待验收。</p><div class="form-grid"><label>原单 SKU<select name="sku" required>${skus.map(sku=>`<option value="${esc(sku)}">${esc(sku)}</option>`).join('')}</select></label><label>可售入库件数<input name="quantity" type="number" min="1" step="1" required></label><label>可售入库日期<input name="date" type="date" required></label><label>官方凭证号<input name="documentId" required maxlength="120" autocomplete="off"></label></div><button type="submit" class="btn small primary">保存入库凭证</button><div role="status" data-restock-status></div></form></details>`:'';
  return `<section class="order-estimate-panel"><h3>退回官方仓可售库存</h3>${receipts?`<ul class="order-estimate-notes">${receipts}</ul>`:''}${rows?`<div class="table-scroll"><table><thead><tr><th>入库日期</th><th>SKU</th><th class="num">冲回件数</th><th class="num">原单位成本 ${ledgerUnit()}</th><th class="num">冲回成本 ${ledgerUnit()}</th></tr></thead><tbody>${rows}</tbody></table></div><p>冲回金额已计入货物成本和利润。</p>`:events.length?'<p>凭证已登记，当前账期尚无可冲回的原单成本。</p>':''}${form}</section>`;
}
async function submitRestockForm(event) {
  const form=event.currentTarget;event.preventDefault();
  const button=form.querySelector('button[type="submit"]'),status=form.querySelector('[data-restock-status]');
  if(button.disabled||isReadOnly())return;
  const shopId=state.activeShopId,epoch=authEpoch,postingNumber=form.dataset.posting;
  const active=()=>shopId===state.activeShopId&&epoch===authEpoch;
  const visible=()=>active()&&form.isConnected&&$('#order-dialog').open;
  const {sku,quantity,date,documentId}=form.elements;
  button.disabled=true;status.textContent='正在登记…';
  let saved=false;
  try{
    await api('/api/returns/restock','POST',{postingNumber,sku:sku.value,quantity:Number(quantity.value),date:date.value,documentId:documentId.value.trim()},shopId);
    saved=true;
    if(!active())return;
    if(visible())status.textContent='已登记，正在重新核算…';
    await refreshState();
    if(visible())await showOrder(postingNumber,{allowLookup:true});
    if(active())toast('官方仓可售入库凭证已登记。');
  }catch(error){if(visible())status.textContent=(saved?'已登记，请重新打开订单查看。':'')+error.message;}
  finally{if(form.isConnected)button.disabled=saved;}
}
function showOrder(postingNumber, {allowLookup=false}={}) {
  const order = state.report?.orders?.find(o => o.postingNumber === postingNumber);
  if (!order&&!allowLookup) return Promise.resolve();
  if (order&&Array.isArray(order.entries) && state.report?.detail !== 'summary' && state.data?.platform !== 'wb') { cancelOrderDetailLoad(); renderOrderDetail(order); return Promise.resolve(); }
  if (orderDetailLoad.request?.postingNumber === postingNumber) return orderDetailLoad.request.promise;
  cancelOrderDetailLoad();
  const controller = new AbortController(), report = state.report, epoch = authEpoch, shopId = state.activeShopId;
  const period = trendReportPeriods.get(report) || reportPeriod();
  const filters = state.reportFilterKey.split('|').slice(2).join('|');
  const query = allowLookup ? new URLSearchParams({...reportPeriod(),dateBasis:state.dateBasis}) : filters ? new URLSearchParams(filters) : new URLSearchParams({ from: period.from, to: period.to, dateBasis: period.dateBasis || state.dateBasis, search: state.search, status: state.status });
  query.set('postingNumber', postingNumber);
  query.set('currency','shop'); query.delete('detail');
  const request = { postingNumber, controller, timedOut: false }; orderDetailLoad.request = request;
  const heading = `<div class="detail-heading"><h2>${esc(orderNumberLabel(order||{postingNumber}))}</h2><button class="icon-button" data-close="order-dialog" aria-label="关闭订单明细">${icon('close')}</button></div>`;
  $('#order-detail').innerHTML = `${heading}<div class="loading-card" role="status">正在读取此订单的流水与费用明细…</div>`;
  if (!$('#order-dialog').open) $('#order-dialog').showModal();
  request.timeout = setTimeout(() => { request.timedOut = true; controller.abort(); }, REPORT_TIMEOUT_MS);
  request.promise = (async () => {
    try {
      const data = await api(`/api/order-detail?${query}`, 'GET', undefined, shopId, { signal: controller.signal });
      if (controller.signal.aborted || orderDetailLoad.request !== request || epoch !== authEpoch || shopId !== state.activeShopId || report !== state.report || !$('#order-dialog').open) return;
      if (!data.order || data.order.postingNumber !== postingNumber || !Array.isArray(data.order.entries)) throw new Error('订单详情格式无效，请重新读取。');
      renderOrderDetail(data.order);
    } catch (error) {
      if (orderDetailLoad.request !== request || epoch !== authEpoch || shopId !== state.activeShopId || !$('#order-dialog').open || controller.signal.aborted && !request.timedOut) return;
      const message = request.timedOut ? '读取订单详情超过 60 秒，请重试。' : error.message;
      $('#order-detail').innerHTML = `${heading}<div class="notice error"><span>${esc(message)}</span><button class="btn small" data-order="${esc(postingNumber)}">重新读取</button></div>`;
    } finally { clearTimeout(request.timeout); if (orderDetailLoad.request === request) orderDetailLoad.request = null; }
  })();
  return request.promise;
}
const feeCategoryNames = {sale:'销售入账',refund:'退款与冲回',commission:'平台佣金',logistics:'物流费用',other:'其他收支',settlement:'合同资金抵销'};

function feeMeaningView(item, {compact=false}={}) {
  const original = [item.platformOperationCode, item.platformOperationName].filter(Boolean).join(' · ') || item.rawType;
  const source = [item.financeSource,item.sourceSheet,item.sourceField].filter(Boolean).join(' · ');
  return `<div class="fee-meaning"><strong>${esc(item.label||item.rawType||'平台未说明的收支项目')}</strong>${item.manuallyCorrected||item.manualCorrection?'<span class="tag pending">管理员人工更正</span>':''}${item.explanation?`<p>${esc(item.explanation)}</p>`:''}${item.platformReason?`<p class="fee-reason"><b>平台记录原因：</b>${esc(item.platformReason)}</p>`:''}${!compact&&item.trigger?`<p><b>发生环节：</b>${esc(item.trigger)}</p>`:''}${item.knownMeaning===false?'<span class="tag pending">具体含义待平台核实</span>':''}${original?`<div class="fee-original"><b>平台原文 / 代码：</b>${esc(original)}</div>`:''}${source?`<div class="fee-original"><b>来源：</b>${esc(source)}</div>`:''}</div>`;
}
function feeSourceFieldsView(item) {
  const fields=Array.isArray(item.sourceFields)?[...item.sourceFields]:[];
  if(item.dateSource==='wb.report.saleDate'){
    fields.push({field:'reportId',label:'已核验 WB 财报及行号',value:'№ '+item.reportId+' · '+item.reportSequence},
      {field:'dateSource',label:'流水日期',value:'原表销售日'},{field:'workbookSha256',label:'工作簿 SHA-256',value:item.workbookSha256});
  }
  const original=item.originalCurrency==='CNY'&&item.originalAmount!=null;
  if(original&&item.sourceAmount!=null)fields.push({field:item.sourceField||item.field,label:'平台金额原值（CNY）',value:item.sourceAmount});
  const locked=original&&item.rubPerCny!=null?`<p class="fee-original">原币分项 ${esc(item.originalAmount)} CNY · 入账折算汇率 1 CNY = ${esc(item.rubPerCny)} RUB（${item.fxSource==='default'?'账本默认':'店铺设置'}）</p>`:'';
  return locked+(fields.length?`<details class="fee-source-fields"><summary>平台原始字段（${num(fields.length)} 项）</summary><dl>${fields.map(field=>`<div><dt>${esc(field.label||field.field)}${field.label&&field.field?` <small>${esc(field.field)}</small>`:''}</dt><dd>${esc(field.value??'未提供')}</dd></div>`).join('')}</dl></details>`:'');
}
function feeGroupsView(details, {order = false} = {}) {
  if (!details?.groups?.length) return '';
  const render = groups => `<div class="table-scroll"><table><thead><tr><th>具体项目 / 收费原因</th><th class="num">支出 ${ledgerUnit()}</th><th class="num">收入 / 返还 ${ledgerUnit()}</th><th class="num">收支净额 ${ledgerUnit()}</th>${nativeLedger()?'':'<th class="num">收支净额 CNY</th>'}<th class="num">流水 / 订单</th>${order?'':'<th>明细</th>'}</tr></thead><tbody>${groups.map(group=>`<tr><td class="fee-meaning-cell">${feeMeaningView(group)}<div class="fee-original">${esc(group.dateFrom)} 至 ${esc(group.dateTo)}${group.unallocatedCount?` · ${num(group.unallocatedCount)} 笔店铺费用，未指定订单`:''}</div></td><td class="num">${money(group.outflow)}</td><td class="num">${money(group.inflow)}</td><td class="num ${group.netAmount<0?'negative':'positive'}">${money(group.netAmount)}<span class="cell-secondary">${esc(group.directionLabel||'')}</span></td>${nativeLedger()?'':`<td class="num">${money(group.netAmountCny)}</td>`}<td class="num">${num(group.entryCount)} / ${num(group.orderCount)}</td>${order?'':`<td><button class="text-button" data-fee-group="${esc(group.key)}">查看每笔原因</button></td>`}</tr>`).join('')}</tbody></table></div>`;
  const categories = Object.keys(feeCategoryNames).filter(category=>details.groups.some(group=>group.category===category));
  return `<section class="${order?'order-fee-groups':'panel table-panel fee-groups'}"><div class="panel-head"><div class="panel-title"><h2>${order?'本订单实际收支分项':'平台实际收支明细'}</h2><p>逐项说明收的是什么、扣的是什么，并保留平台原文和原因。实际金额与预估分别列示。</p></div></div>${categories.map(category=>{const groups=details.groups.filter(group=>group.category===category);const net=groups.reduce((sum,g)=>sum+Math.round(g.netAmount*100),0)/100;return `<details class="fee-category"${order||category==='other'?' open':''}><summary>${category==='other'?'其他平台项目（以下逐项列明）':feeCategoryNames[category]} · ${groups.length} 个项目 <strong>${currencyMoney(net)}</strong></summary>${render(groups)}</details>`;}).join('')}<p class="detail-note">${nativeLedger()?'人民币流水使用平台原额，卢布流水按记录汇率折算。':'人民币按本店汇率换算。'}合同资金抵销单列；已填 SKU 成本在成本栏列示，均不在此重复计算。平台没有说明的具体原因会明确标记，不推测为广告、罚款或赔偿。</p></section>`;
}
function ledgerRowsView(entries, {rate=10,showOrder=false}={}) {
  const originalYuan=entry=>entry.originalCurrency==='CNY'&&entry.originalAmount!=null&&String(entry.originalAmount).trim()!==''&&Number.isFinite(Number(entry.originalAmount));
  const hasOriginalYuan=!nativeLedger()&&entries.some(originalYuan);
  const heads=['日期 / 流水编号',...(showOrder?['订单']:[]),'具体项目 / 收支原因','商品 / 数量',`收入 ${ledgerUnit()}`,`支出 ${ledgerUnit()}`,`净额 ${ledgerUnit()}`,...(nativeLedger()?[]:['净额 CNY（当前汇率）']),...(hasOriginalYuan?['财报净额 CNY（原币）']:[])];
  return `<div class="table-scroll detail-ledger"><table><thead><tr>${heads.map(h=>`<th>${h}</th>`).join('')}</tr></thead><tbody>${entries.map(entry=>`<tr><td>${esc(entry.date)}<span class="cell-secondary ledger-id">${esc(entry.id)}</span></td>${showOrder?`<td>${esc(entry.postingNumber||'店铺费用 · 平台未指定订单')}</td>`:''}<td class="fee-meaning-cell">${feeMeaningView(entry)}${entry.directionExplanation?`<p class="fee-direction">${esc(entry.directionExplanation)}</p>`:''}${Number.isFinite(entry.serviceGrossAmount)?`<p class="fee-original">${entry.manualCorrection?'平台原始毛服务费':'毛服务费'} ${money(entry.serviceGrossAmount)} · 积分抵扣 ${money(entry.pointsOffset)} ${ledgerUnit()}（${entry.manualCorrection?'人工更正前的来源参考':'不重复计收支'}）</p>`:''}${feeSourceFieldsView(entry)}</td><td>${esc(entry.sku||entry.offerId||'—')}<span class="cell-secondary">${esc(entry.name||'')} · 数量 ${esc(entry.quantity??'未提供')}</span></td><td class="num">${money(Math.max(0,entry.amount))}</td><td class="num">${money(Math.max(0,-entry.amount))}</td><td class="num ${entry.amount<0?'negative':'positive'}">${money(entry.amount)}</td>${nativeLedger()?'':`<td class="num">${money(entry.amountCny??(Number.isFinite(entry.amount)&&rate>0?entry.amount/rate:null))}</td>`}${hasOriginalYuan?`<td class="num">${originalYuan(entry)?money(Number(entry.originalAmount)):'—'}</td>`:''}</tr>`).join('')||`<tr><td colspan="${heads.length}" class="muted">平台尚未提供实际入账流水。</td></tr>`}</tbody></table></div>`;
}

function wbPendingSettlementView(evidence){
  if(!evidence)return '';
  const rows=evidence.entries.map(e=>`<tr><td>${esc(e.date)}</td><td>${esc(e.label)}${feeSourceFieldsView(e)}</td><td>${esc(e.rrdId)}</td><td class="num">${esc(e.amount)}</td></tr>`).join('');
  const table=rows?`<div class="table-scroll"><table><thead><tr><th>平台入账日</th><th>财务项目</th><th>财报行号</th><th>金额 RUB</th></tr></thead><tbody>${rows}</tbody></table></div>`:'';
  return '<h3 class="detail-section-title">WB 财务接口已返回明细 · 待完整入账</h3>'+table+
    evidence.archived.map(row=>`<p class="detail-note">周报 №${esc(row.reportId)} 已归档，平台入账日 ${row.dates.map(esc).join('、')}。金额见本单周报。</p>`).join('')+
    (evidence.conflictCount?'<p class="detail-note">部分相同财报行号的分项存在冲突，金额待核。</p>':'')+
    '<p class="detail-note">本次财务同步尚未完成。这些明细未计入经营汇总。</p>';
}

function wbSalesReferenceView(rows) {
  if(!Array.isArray(rows)||!rows.length)return '';
  const items=rows.map(row=>{
    const kind=row.kind==='sale'?'销售':row.kind==='return'?'退货':'其他';
    const unit=esc(row.currency||'币种未列');
    const figure=value=>value==null||value===''?'—':esc(value);
    return `<tr><td>${kind}<span class="cell-secondary">${esc(row.saleId)}</span></td><td>${esc(row.date||'—')}</td><td>${esc(row.sku||'—')}<span class="cell-secondary">${esc(row.offerId||'')}</span></td><td>${unit}</td><td class="num">${figure(row.priceWithDisc)}</td><td class="num">${figure(row.finishedPrice)}</td><td class="num">${figure(row.forPay)}</td></tr>`;
  }).join('');
  return `<h3 class="detail-section-title">WB 销售与退货统计</h3><p class="detail-note">参考应付金额取自 WB 销售统计，最终结算以财务报告为准。</p><div class="table-scroll"><table><thead><tr><th>业务 / 记录编号</th><th>销售或退货时间</th><th>SKU / 货号</th><th>平台币种</th><th class="num">卖家折后价</th><th class="num">买家实付价</th><th class="num">参考应付</th></tr></thead><tbody>${items}</tbody></table></div>`;
}
function wbArchivedSettlementView(evidence) {
  if(!evidence)return '';
  const heading='<h3 class="detail-section-title">WB 财务周报核对</h3>';
  if(!evidence.reports.length)return heading+'<p class="detail-note">'+(evidence.archiveCount?'本店已归档的周报中没有与此订单 Srid 对应的明细。':'本店尚未归档财务周报。可在「店铺连接 → WB 财务周报」上传本店的官方明细。')+'</p>';
  return heading+evidence.reports.map(report=>{
    const unit=report.currencyVerified?esc(report.currency):'原表未列币种';
    const totals=[['收入及返还',report.income],['扣款及退款',report.expense],['周报净额',report.net]];
    const amounts=totals.map(([label,amount])=>`<div><span>${label}</span><strong>${esc(amount)}</strong></div>`).join('');
    const rows=report.rows.map(row=>`<tr><td>${esc(row.sequence)}</td><td>${esc(row.saleDate||'未列')}</td><td>${esc(row.operation||row.document||'未列')}${row.reason?'<span class="cell-secondary">'+esc(row.reason)+'</span>':''}</td><td>${row.components.map(part=>esc(part.label)+' '+esc(part.amountRub)).join('<br>')||'无金额分项'}</td></tr>`).join('');
    return `<p>周报 №${esc(report.reportId)} · ${unit}</p><div class="detail-summary">${amounts}</div><details><summary>查看 ${num(report.rows.length)} 条匹配明细</summary><div class="table-scroll"><table><thead><tr><th>周报行号</th><th>销售日</th><th>业务项目</th><th>金额分项</th></tr></thead><tbody>${rows}</tbody></table></div></details>`;
  }).join('')+'<p class="detail-note">已按本单 Srid 匹配。经营汇总优先采用 API 财务流水，经店铺核验的报表补充未覆盖分项。</p>';
}

function renderOrderDetail(order) {
  const products=order.platformProducts?.length?order.platformProducts:order.items||[];
  const cashBasis = orderCashBasis(order);
  const deliverySchema = order.deliverySchema || (order.entries || []).find(entry => entry.deliverySchema)?.deliverySchema || '未提供';
  const profit = orderProfitPresentation(order);
$('#order-detail').innerHTML = `<div class="detail-heading"><div><div class="eyebrow">订单核对</div><h2>${esc(orderNumberLabel(order))}</h2>${currentShop().platform==='wb'&&order.marketplaceOrderId?`<p class="cell-secondary">财务对账 RID ${esc(order.postingNumber)}</p>`:''}${orderStatusTags(order)} <span class="order-detail-date">${dateFormat(order.date)}</span></div><button class="icon-button" data-close="order-dialog" aria-label="关闭订单明细">${icon('close')}</button></div><div class="detail-summary"><div><span>平台净入账</span><strong>${shopMoney(notAccrued(order) ? null : order.netAccrual, true)}</strong></div><div><span>已填 SKU 成本</span><strong class="detail-cost-value">${orderCostDisplay(order, true)}</strong></div><div><span>${cashBasis ? (state.dateBasis === 'order' ? '收支参考净额' : '现金差额（待核）') : state.dateBasis === 'order' ? '订单利润' : '期间利润'}</span><strong class="${numeric(profit.value) ? profit.value < 0 ? 'negative' : 'positive' : ''}">${orderProfitDisplay(profit, true)}</strong></div></div>${order.flags?.length ? `<div class="notice warning"><ul class="flag-list">${order.flags.map(flag => `<li>${esc(flagText(flag))}</li>`).join('')}</ul></div>` : ''}${missingOrderCost(order) ? '<button class="text-button" data-action="costs">补充 SKU 成本 →</button>' : ''}<div class="notice info detail-date-basis"><span><strong>履约方式：${esc(deliverySchema)}</strong><br>${esc(orderTimeLabel(order))}：${esc(orderTime(order))}${order.orderAt && String(order.orderAt).includes('T') ? `（${zoneName(orderZone())}）` : ''}<br>入账时间：${esc(accrualTime(order))}<br>口径：${dateBasisDescription()}${!displayedOrderDate(order) ? '<br>缺少下单日期，请点击「更新订单时间」。' : ''}</span></div>${ozonPriceDetails(order)}${wbOrderPriceView(order)}${orderFinanceSnapshotView(order.financeSnapshot, true)}${paymentRegisterView(order.paymentRegister)}${wbPendingSettlementView(order.wbPendingSettlement)}${order.wbSalesStatistics?.length?wbSalesReferenceView(order.wbSalesStatistics):''}${order.wbWeeklyReports?wbArchivedSettlementView(order.wbWeeklyReports):''}<h3 class="detail-section-title">关联商品</h3><div class="detail-items">${products.length ? products.map(item => `<div><strong>${esc(item.name || '未提供商品名称')}</strong><br>SKU ${esc(item.sku || '未提供')} ${item.offerId ? `· 商家货号 ${esc(item.offerId)}` : ''} · 平台数量 ${esc(platformQuantity(order, item))}${currentShop().platform==='yandex'&&item.originalAmount!=null&&['CNY','RUB'].includes(item.originalCurrency)?`<br>平台商品原币金额 ${esc(item.originalAmount)} ${esc(item.originalCurrency)}` : ''}</div>`).join('<hr style="border:0;border-top:1px solid #edf1f5;margin:10px 0">') : '平台未提供关联商品信息'}</div>${restockCreditsView(order)}${orderEstimateView(order)}${feeGroupsView(order.expenseDetails,{order:true})}<h3 class="detail-section-title">入账流水 · ${num(order.entries?.length)} 笔</h3>${ledgerRowsView(order.entries||[],{rate:state.data?.settings?.rubPerCny||10})}<p class="detail-note">${cashBasis ? '现金差额依据：有日期的买家付款 + 退款 − 平台净服务费 − 已填 SKU 成本。Market 积分与缺日期付款单独核对；不是完整利润或银行结算。' : '核算依据：销售额 − 退款 − 佣金 − 物流 − 其他费用 − 已填 SKU 成本。缺 SKU 成本时利润标为暂估，未扣该项成本。合同资金抵销单列，暂不重复计为经营费用；所选日期店铺费用计入整体利润，单笔不分摊。后续未同步入账及退款仍可能改变利润。'}</p>`;
  $('#order-detail').querySelector('[data-restock-form]')?.addEventListener('submit',submitRestockForm);
  if (!$('#order-dialog').open) $('#order-dialog').showModal();
}

let feeRequest = null;
function cancelFeeRequest(){ if(feeRequest){feeRequest.controller.abort();clearTimeout(feeRequest.timeout);}feeRequest=null; }
async function showFeeDetail({group='',category='',scope='',day='',page=1}={}){
  cancelFeeRequest();
  const shopId=state.activeShopId,epoch=authEpoch,report=state.report;
  if(!report)return;
  const query=new URLSearchParams(state.reportFilterKey.split('|').slice(2).join('|'));
  if(!query.has('from'))for(const [key,value]of Object.entries({...reportPeriod(),dateBasis:state.dateBasis,search:state.search,status:state.status}))query.set(key,value);
  if (day) {
    if(scope!=='store'||!/^\d{4}-\d{2}-\d{2}$/.test(day))return;
    query.set('from',day);query.set('to',day);query.set('dateBasis','accrual');query.delete('search');query.delete('status');
  }
  query.delete('detail');query.set('currency','shop');query.set('group',group);query.set('category',category);if(scope)query.set('scope',scope);query.set('page',page);query.set('pageSize','50');
  const request={controller:new AbortController(),group,category,page};feeRequest=request;
  request.timeout=setTimeout(()=>request.controller.abort(),REPORT_TIMEOUT_MS);
  const panel=$('#expense-detail'),dialog=$('#expense-dialog');
  const heading='<div class="detail-heading"><h2>实际收支流水明细</h2><button class="icon-button" data-close="expense-dialog" aria-label="关闭费用明细">'+icon('close')+'</button></div>';
  panel.innerHTML=heading+'<div class="loading-card">正在读取所选范围的流水…</div>';if(!dialog.open)dialog.showModal();
  try{
    const data=await api('/api/expense-detail?'+query,'GET',undefined,shopId,{signal:request.controller.signal});
    if(request.controller.signal.aborted||feeRequest!==request||epoch!==authEpoch||shopId!==state.activeShopId||report!==state.report||!dialog.open)return;
    const sum=data.summary;
    panel.innerHTML=heading+`<p>${esc(data.group?.label||feeCategoryNames[category]||(scope==='store'?'店铺公共流水':'全部实际收支'))} · ${num(data.total)} 笔 · 当前店铺 ${esc(shopName())}</p><div class="detail-summary"><div><span>支出 ${ledgerUnit()}</span><strong>${money(sum.outflow,true)}</strong></div><div><span>收入 / 返还 ${ledgerUnit()}</span><strong>${money(sum.inflow,true)}</strong></div><div><span>收支净额 ${ledgerUnit()}</span><strong>${money(sum.netAmount,true)}</strong>${nativeLedger()?'':'<small>'+currencyMoney(sum.netAmountCny,'CNY')+'</small>'}</div></div><p class="muted">${day?`扣费或返还入账日 ${esc(day)}。`:'与页面当前账期、时间口径和订单筛选一致。'}正数为收入或返还，负数为支出。${num(sum.unallocatedCount)} 笔未分配订单。</p>${data.group?`<div class="fee-detail-intro">${feeMeaningView(data.group)}</div>`:''}${ledgerRowsView(data.entries,{rate:data.rubPerCny,showOrder:true})}<div class="table-bottom"><button class="btn small" data-fee-scope="${esc(scope)}" data-fee-date="${esc(day)}" data-fee-page="${page-1}" data-fee-group="${esc(group)}" data-fee-category="${esc(category)}"${page<=1?' disabled':''}>上一页</button><span>${page} / ${Math.max(1,data.totalPages)} 页</span><button class="btn small" data-fee-scope="${esc(scope)}" data-fee-date="${esc(day)}" data-fee-page="${page+1}" data-fee-group="${esc(group)}" data-fee-category="${esc(category)}"${page>=data.totalPages?' disabled':''}>下一页</button></div>`;
  }catch(error){if(feeRequest===request&&epoch===authEpoch&&shopId===state.activeShopId&&report===state.report&&dialog.open)panel.innerHTML=heading+`<div class="notice error">${esc(error.name==='AbortError'?'读取超时，请关闭后重试。':error.message)}</div>`;}
  finally{clearTimeout(request.timeout);if(feeRequest===request)feeRequest=null;}
}


let costImport=null,costImportSequence=0;
function renderCostImportPreview(){
  if(!costImport)return;const p=costImport;
  $('#cost-import-preview').innerHTML=`<div class="modal-heading"><div><h2>确认导入 SKU 成本</h2><p>${esc(p.name)} · ${esc(p.filename)}${p.sheetName?` · 只读取首个工作表：${esc(p.sheetName)}`:``}</p></div><button class="icon-button" data-close="cost-import-dialog" aria-label="关闭导入预览">${icon('close')}</button></div><div class="notice ${p.canImport?'info':'warning'}">共 ${num(p.totalRows)} 行；可导入 ${num(p.validCount)} 行；错误 ${num(p.errorCount)} 行；重复 ${num(p.duplicateCount)} 行；已有 ${num(p.existingCount)} 行。已有相同成本会跳过，不覆盖已有不同成本。请修正错误后重新上传。</div><div class="cost-import-table table-scroll"><table><thead><tr><th>行</th><th>SKU</th><th>单价</th><th>币种</th><th>生效日期</th><th>检查结果</th></tr></thead><tbody>${p.rows.map(row=>`<tr><td>${row.row}</td><td>${esc(row.sku)}</td><td>${esc(row.unitCost===''||row.unitCost==null?'未填':row.unitCost)}</td><td>${esc(row.currency)}</td><td>${esc(row.effectiveFrom)}</td><td class="${['error','duplicate'].includes(row.status)?'negative':''}">${esc(row.message||({valid:'可导入',existing:'已存在，跳过',error:'请修正',duplicate:'重复行'}[row.status]||row.status))}</td></tr>`).join('')}</tbody></table></div><p class="muted">仅保存到 ${esc(p.name)}。预览 15 分钟内有效；空单价不当作 0。</p><div id="cost-import-error" class="inline-error" role="alert"></div><div class="modal-footer"><button class="btn" data-close="cost-import-dialog">取消</button><button class="btn primary" data-confirm-cost-import${p.canImport?'':' disabled'}>确认保存 ${num(p.validCount)} 条</button></div>`;
}
async function confirmCostImport(button){
  const p=costImport;if(button.disabled||!p||p.epoch!==authEpoch||p.shopId!==state.activeShopId||p.mode!==state.data?.mode||!p.canImport)return;
  button.disabled=true;
  try{
    const result=await api('/api/costs/import/confirm','POST',{token:p.token},p.shopId);
    if(p.epoch!==authEpoch||p.shopId!==state.activeShopId||p.mode!==state.data?.mode||costImport!==p)return;
    costImport=null;$('#cost-import-dialog').close();await refreshAfterCostChange(p.shopId);toast(`${p.name}：已导入 ${num(result.count)} 条，跳过 ${num(result.skipped||0)} 条。`);
  }catch(error){if(p.epoch===authEpoch&&p.shopId===state.activeShopId&&p.mode===state.data?.mode&&costImport===p){$('#cost-import-error').textContent=error.message;button.disabled=false;}}
}

function showCost(cost, missing) {
  if (isReadOnly()) { toast('这是子账号店铺的成本，只能查看。', true); return; }
  const form = $('#cost-form'); form.reset();
  $('#cost-dialog-title').textContent = cost ? '编辑 SKU 成本' : missing ? '补录 SKU 成本' : '添加 SKU 成本';
  form.dataset.missingCost = String(!!missing);
  form.elements.sku.value = cost?.sku || missing?.sku || '';
  form.elements.unitCost.value = cost?.unitCost ?? '';
  form.elements.unitCost.min = missing ? '0.01' : '0';
  form.elements.currency.value = missing ? '' : cost?.currency || 'CNY';
  form.elements.effectiveFrom.value = missing ? (missing.firstMissingOrderDate ?? (missing.firstMissingOrderDate === undefined ? missing.firstOrderDate : null)) || localDate() : cost?.effectiveFrom || reportPeriod().from || localDate();
  form.elements.sku.readOnly = !!(cost || missing);
  form.elements.effectiveFrom.readOnly = !!cost;
  $('#cost-form-error').textContent = '';
  $('#cost-dialog').showModal();
}
function showSync() {
  if (isReadOnly()) { toast('请由店铺所属子账号同步数据。', true); return; }
  if (!state.data?.connected) { setView('settings'); toast('先填写并保存当前店铺的 API 连接信息。'); return; }
  const form = $('#sync-form');
  const { from, to } = reportPeriod();
  const latest = recentPeriod(1).to;
  form.elements.from.max = latest;
  form.elements.to.max = latest;
  form.elements.from.value = from;
  form.elements.to.value = from <= latest && to > latest ? latest : to;
  markPeriodPreset($('#sync-presets'), form.elements.from.value, form.elements.to.value, 'Europe/Moscow');
  $('#sync-form-error').textContent = from > latest ? `平台财务入账日期当前只到 ${latest}（莫斯科时间）。` : '';
  $('#sync-dialog').showModal();
}
async function syncOrderTimes(button = $('#order-sync-btn')) {
  if (isReadOnly()) { toast('请由店铺所属子账号同步数据。', true); return; }
  if (!state.data?.connected) { setView('settings'); toast('先填写并保存当前店铺的 API 连接信息。'); return; }
  const { from, to } = reportPeriod();
  const shopId = state.activeShopId;
  if (!from || !to || from > to) { toast('请选择有效的订单起止日期。', true); return; }
  await busy(button, async () => {
    let notice='正在更新所选日期范围的订单及下单时间。';
    if(currentShop().platform==='wb'){
      const statistics=state.data.realtime||{};
      const sources=[['FBS 发货单','wb-fbs',statistics.wbFbs],['订单状态流','wb-feed',statistics.wbFeed],['订单统计','sync',statistics]];
      const jobs=await Promise.allSettled(sources.map(async ([,path,source])=>{
        const until=wbQuotaUntil(source);
        if(until)return '待 '+timeFormat(until)+'（北京时间）重试';
        if(source?.running||source?.status==='running')return '读取中';
        await api('/api/orders/'+path,'POST',{from,to},shopId);
        return '已开始';
      }));
      notice=jobs.map((job,i)=>sources[i][0]+'：'+(job.status==='fulfilled'?job.value:job.reason.message)).join('；');
    }else await api('/api/orders/sync', 'POST', { from, to },shopId);
    if (state.activeShopId !== shopId) return;
    await refreshState({ render: false }); startOrderPolling();
    toast(notice);
  });
  renderShell();
}
function liveScopeKey() { return state.view === 'portfolio' ? `portfolio:${portfolioSelectionKey()}` : `shop:${state.activeShopId}:${state.data?.mode || ''}`; }
function liveCanRender() {
  for (const form of liveOrders.dirtyForms) if (!form.isConnected) liveOrders.dirtyForms.delete(form);
  if (!authState.user || reportLoad.request || document.hidden || state.switchingShop || liveOrders.saving) return false;
  if (['overview', 'orders', 'portfolio'].includes(state.view)) return true;
  const focused = document.activeElement;
  const searchDraft = $('#order-search');
  const hasFilterDraft = searchDraft && searchDraft.value.trim() !== state.search;
  return !!authState.user && !reportLoad.request && !document.hidden && !state.switchingShop && !periodEdited && !hasFilterDraft && !liveOrders.dirtyForms.size && !liveOrders.saving && !$('dialog[open]') && !(focused?.matches('input,textarea,select,[contenteditable=true]')) && !$('#view-content button[type=submit]:disabled');
}
function wbOrderSourceView(item,label,path){
  const until=wbQuotaUntil(item),limited=Boolean(until&&item.errorCode==='RATE_LIMIT');
  const failed=Boolean(item.lastError || limited);
  const status=item.running?'正在读取':limited?'等待配额':failed?'未完整读取':item.lastSuccessAt?'已读取':'尚未读取';
  const details=[status];
  if(item.enabled!==false && item.intervalSeconds)details.push('常规间隔 '+intervalText(item.intervalSeconds));
  if(item.lastFinishedAt){
    const known=Number.isInteger(item.count) && (!failed || item.count>0 || item.pages>0);
    details.push(known?(failed?'本次已读取 ':'本次返回 ')+num(item.count)+' 单':'本次尚未取得订单数量');
  }
  if(item.lastSuccessAt)details.push('最近成功 '+timeFormat(item.lastSuccessAt)+(Number.isInteger(item.lastSuccessCount)?'（'+num(item.lastSuccessCount)+' 单）':''));
  if(!limited && item.nextRunAt && item.enabled!==false)details.push('下次 '+timeFormat(Math.max(Date.parse(item.nextRunAt),Date.parse(until)||0))+'（北京时间）');
  else if(!limited && until)details.push('下次可请求 '+timeFormat(until)+'（北京时间）');
  const message=limited?platformRetryNotice({...item,retryAt:until},item.lastError||'','wb'):
    item.errorCode==='RATE_LIMIT'?'上次读取等待 WB 接口配额。':item.lastError;
  const disabled=isReadOnly()||state.switchingShop||!state.data.connected||state.data.mode==='demo'||item.running||until;
  const buttons=(path==='wb-fbs'?[3,90]:[3]).map(days=>{
    const label=days===90?'补查近 90 天':until?'等待下次可请求':'检查近 3 天';
    return '<button type="button" class="btn small" data-wb-order-source="'+path+'" data-days="'+days+'" '+(disabled?'disabled':'')+'>'+label+'</button>';
  }).join('');
  return '<div class="wb-order-source"><span><strong>'+esc(label)+'</strong> · '+esc(details.join(' · '))+
    (message?'<br><span class="negative">'+esc(message)+'</span>':'')+'</span>'+buttons+'</div>';
}
function wbSalesSourceView(item={}) {
  const until=wbQuotaUntil(item);
  const details=['当前账期 · 最近 90 天内'];
  if(item.running)details.push('正在查询');
  const count=item.receivedCount??item.count;
  if(Number.isInteger(count))details.push('最近读取 '+num(count)+' 条');
  if(item.complete===false && count>0)details.push('已保存已读记录，分页待续');
  if(item.lastSuccessAt)details.push('最近成功 '+timeFormat(item.lastSuccessAt)+'（北京时间）');
  if(until)details.push('下次可请求 '+timeFormat(until)+'（北京时间）');
  const disabled=isReadOnly()||state.switchingShop||!state.data.connected||state.data.mode==='demo'||item.running||until;
  return '<div class="wb-order-source"><span><strong>销售与退货统计</strong> · '+esc(details.join(' · '))+(item.lastError?'<br><span class="negative">'+esc(item.lastError)+'</span>':'')+'</span><button type="button" class="btn small" data-wb-order-source="sales-reference" '+(disabled?'disabled':'')+'>查询销售与退货</button></div>';
}
function renderLiveOrders() {
  renderShopSyncLabels();
  const panel = $('#order-live-panel');
  panel.hidden = !authState.user || !state.data || !LIVE_VIEWS.includes(state.view);
  if (panel.hidden) return;
  const realtime = state.data.realtime || {}, portfolio = state.view === 'portfolio';
  const wbSources=$('#wb-order-sources'),isWb=!portfolio&&currentShop().platform==='wb';
  wbSources.hidden=!isWb;
  if(isWb){
    const rows=[['wbFbs','FBS 发货单','wb-fbs'],['wbFeed','订单状态流（卖家仓及 WB 仓）','wb-feed']];
    wbSources.innerHTML=rows.map(([key,label,path])=>wbOrderSourceView(realtime[key]||{},label,path)).join('')+wbSalesSourceView(realtime.wbSalesReference||state.data.wbSalesReference);
  }
  const effective = Number(realtime.effectiveIntervalSeconds || realtime.intervalSeconds || 60);
  const pending = liveOrders.pending.has(liveScopeKey()) && !liveCanRender();
  const status = pending ? 'pending' : !state.data.connected ? 'unconfigured' : state.data.mode === 'demo' ? 'demo' : realtime.status || (realtime.enabled === false ? 'disabled' : 'waiting');
  const labels = { pending: '有新数据 · 等待刷新', running: '正在更新订单', backoff: '更新延后 · 将自动重试', disabled: '自动更新已关闭', unconfigured: '订单自动更新 · 待连接', demo: '演示模式 · 自动更新暂停', waiting: '订单自动更新' };
  $('#order-live-title').textContent = portfolio ? pending ? '各店有新数据 · 等待刷新' : '各店订单自动更新' : labels[status] || '订单自动更新';
  $('#order-live-badge').dataset.status = status;
  if(isWb)$('#order-live-title').textContent='WB 订单统计 · '+(labels[status]||'自动更新');
  $('#order-live-description').textContent = portfolio ? '按各店设置运行 · 页面每 10 秒检查变化' : `${realtime.enabled === false ? '已暂停平台检查' : `常规每 ${intervalText(effective)}检查`} · 以平台可见数据为准${isReadOnly() ? ' · 子账号店铺只读' : ''}`;
  const statWindow=isWb && wbQuotaUntil(realtime);
  const time = [];
  if (portfolio) { const shops = liveOrders.portfolio?.shops || []; if (shops.length) time.push(`${num(shops.filter(shop => shop.realtime?.enabled && shop.connected && shop.mode !== 'demo').length)} 家店已开启自动更新`); }
  else {
    time.push(`最近成功：${timeFormat(realtime.lastSuccessAt)}`);
    if (realtime.enabled !== false && !platformRetryNotice(realtime,realtime.lastError || state.data.orderSync?.error || '')){
      const due=Math.max(Date.parse(statWindow)||0,Date.parse(realtime.nextRunAt)||0);
      if(due)time.push('下次检查：'+timeFormat(due)+'（北京时间）');
    }
  }
  if (pending) time.push('正在后台更新账本');
  if (['overview', 'orders', 'portfolio'].includes(state.view) && reportPeriod()?.to < recentPeriod(1,new Date(),periodZone()).to) time.push('当前报表日期不含今天，新订单会保存，查看时请调整结束日期');
  $('#order-live-time').textContent = time.join(' · ');
  const orderRetry = !portfolio && platformRetryNotice(realtime, realtime.lastError || state.data.orderSync?.error || '');
  const error = liveOrders.error || orderRetry || (!portfolio && (realtime.lastError || realtime.coverageWarning)) || '';
  $('#order-live-error').textContent = error ? `自动更新提示：${error}` : ''; $('#order-live-error').hidden = !error;
  $('#order-live-controls').hidden = portfolio;
  const disabled = isReadOnly() || liveOrders.saving || state.switchingShop;
  $('#order-live-enabled').disabled = disabled;
  $('#order-live-interval').disabled = disabled;
  if (document.activeElement !== $('#order-live-enabled')) $('#order-live-enabled').checked = realtime.enabled !== false;
  const orderInterval=$('#order-live-interval');
  for(const option of orderInterval.options)option.textContent=(isWb?'基础间隔 ':'每 ')+Number(option.value)/60+' 分钟';
  orderInterval.title=isWb?'各订单来源的基础间隔，实际检查还受各接口配额限制':'订单自动更新频率';
  if (document.activeElement !== orderInterval) orderInterval.value = String(realtime.intervalSeconds || 60);
  const statsLimited=Boolean(statWindow);
  $('#order-live-now').disabled = disabled || !state.data.connected || state.data.mode === 'demo' || statsLimited || !!(state.data.orderSync?.running || state.data.sync?.running);
  $('#order-live-now').textContent=statsLimited?'等待下次可请求':'立即检查近 3 天';
  const finance = state.data.financeRealtime || {};
  const financeStatus = !state.data.connected ? 'unconfigured' : state.data.mode === 'demo' ? 'demo' : finance.status || (finance.enabled === false ? 'disabled' : 'waiting');
  const financeLabels = { running: '正在同步财务', backoff: '财务同步延后 · 将重试', disabled: '财务自动同步已关闭', unconfigured: '财务自动同步 · 待连接', demo: '演示模式 · 财务同步暂停', waiting: '财务自动同步' };
  $('#finance-live-title').textContent = portfolio ? '各店财务自动同步' : financeLabels[financeStatus] || '财务自动同步';
  $('#finance-live-badge').dataset.status = financeStatus;
  const financeEffective=Number(finance.effectiveIntervalSeconds || finance.intervalSeconds || 900);
  $('#finance-live-description').textContent = portfolio ? '按各店设置运行 · 与订单分开同步' : `${finance.enabled === false ? '已暂停财务检查' : `常规每 ${intervalText(financeEffective)}检查`} · 以平台已发布流水为准`;
  const financeTime = [];
  if(isWb&&finance.dailyFinance?.lastReadAt){
    const daily=finance.dailyFinance;
    financeTime.push('WB 官方日报最近读取 '+timeFormat(daily.lastReadAt)+' · '+daily.from+' 至 '+daily.to+(daily.cursor?' · 其余分页待读':' · 已读完'));
  }
  if (!portfolio && finance.partialFinance?.rowCount) {
    for (const partial of finance.partialFinance.windows) {
      financeTime.push(`WB 财报已计入 ${num(partial.rowCount)} 行（${partial.from} 至 ${partial.to}），其余分页待同步`);
    }
  }
  if (portfolio) { const shops = liveOrders.portfolio?.shops || []; if (shops.length) financeTime.push(`${num(shops.filter(shop => shop.financeRealtime?.enabled && shop.connected && shop.mode !== 'demo').length)} 家店已开启财务自动同步`); }
  else {
    financeTime.push(`最近成功：${timeFormat(finance.lastSuccessAt)}`);
    if(finance.enabled!==false && !platformRetryNotice(finance,finance.lastError || state.data.sync?.error || '')){
      const due=Math.max(isWb?Date.parse(wbQuotaUntil(finance))||0:0,Date.parse(finance.nextRunAt)||0);
      if(due)financeTime.push('下次检查：'+timeFormat(due)+'（北京时间）');
    }
  }
  $('#finance-live-time').textContent = financeTime.join(' · ');
  const financeRetry = !portfolio && platformRetryNotice(finance, finance.lastError || state.data.sync?.error || '');
  const financeError = financeRetry || !portfolio && (finance.lastError || finance.coverageWarning) || '';
  $('#finance-live-error').textContent = financeError ? `财务同步提示：${financeError}` : ''; $('#finance-live-error').hidden = !financeError;
  const syncOverview = $('#sync-overview');
  const orderSummary = $('#order-live-title').textContent;
  const financeSummary = $('#finance-live-title').textContent;
  syncOverview.textContent = error || financeError
    ? [error && '订单同步有提示', financeError && '财务同步有提示'].filter(Boolean).join(' · ')
    : orderSummary === financeSummary ? orderSummary : [orderSummary, financeSummary].join(' · ');
  syncOverview.dataset.attention = String(Boolean(error || financeError));
  $('#finance-live-controls').hidden = portfolio;
  const financeInterval=$('#finance-live-interval');
  $('#finance-live-enabled').disabled = disabled;
  const wbFinanceFloor=Math.max(3600,Number(finance.minimumIntervalSeconds)||0);
  if(isWb && ![...financeInterval.options].some(option=>option.value==='43200'))financeInterval.add(new Option('每 12 小时','43200'));
  for(const option of financeInterval.options)option.hidden=option.disabled=isWb?Number(option.value)<wbFinanceFloor:option.value==='43200';
  financeInterval.disabled=disabled||isWb && [...financeInterval.options].filter(option=>!option.disabled).length<2;
  if (document.activeElement !== $('#finance-live-enabled')) $('#finance-live-enabled').checked = finance.enabled !== false;
  if (isWb || document.activeElement !== financeInterval) financeInterval.value = String(isWb?Math.max(wbFinanceFloor,Number(finance.intervalSeconds)||900):(finance.intervalSeconds||900));
  if (!portfolio) {
    if (state.data.sync?.error && !state.data.sync.running && !$('#sync-status').hidden) $('#sync-status').textContent = `同步未完成：${financeRetry || state.data.sync.error}`;
    if (state.data.orderSync?.error && !state.data.orderSync.running && !$('#order-sync-status').hidden) $('#order-sync-status').textContent = `订单同步未完成：${orderRetry || state.data.orderSync.error}`;
    const emptyMessage = $('[data-empty-ledger-message]');
    if (emptyMessage && state.data.connected) emptyMessage.textContent = `${shopFinanceStatus().label}。${shopFinanceStatus().detail}。尚未取得财务流水不代表没有订单；订单数量请以订单同步结果为准。`;
  }
}
function cancelLiveCheck() {
  liveOrders.generation++;
  liveOrders.request?.abort();
  liveOrders.request = null;
}
function stopLiveOrders() {
  cancelReportLoad();
  clearInterval(liveOrders.timer); liveOrders.timer = null; cancelLiveCheck();
  liveOrders.revisions.clear(); liveOrders.pending.clear(); liveOrders.dirtyForms.clear(); liveOrders.portfolio = null; liveOrders.error = ''; liveOrders.saving = false;
  $('#order-live-panel').hidden = true;
}
function startLiveOrders() {
  if (!liveOrders.timer) liveOrders.timer = setInterval(() => void checkLiveOrders(), 10000);
  void checkLiveOrders();
}
async function refreshLiveReport(snapshot) {
  if (!liveCanRender()) return false;
  const { epoch, generation, shopId, key, revision } = snapshot, view = state.view, sequence = state.reportSequence, stateSequence = state.stateSequence;
  const { from, to } = reportPeriod(), query = params().toString(), period = { from, to, dateBasis: state.dateBasis };
  const reportQuery = view === 'portfolio' ? portfolioParams(period).toString() : query;
  const filterKey = `${shopId}|${state.data?.mode || ''}|${reportQuery}`;
  const changedScope = discardMismatchedReport(view, filterKey);
  if (changedScope) reportLoadNotice({from,to,startedAt:Date.now()});
  const endpoint = view === 'portfolio' ? `/api/portfolio?${reportQuery}` : view === 'costs' ? '/api/costs/missing' : ['overview', 'orders'].includes(view) ? `/api/report?${query}&detail=summary` : null;
  const controller = new AbortController(); liveReportController?.abort(); liveReportController = controller;
  const timer = setTimeout(() => controller.abort(), REPORT_TIMEOUT_MS);
  let nextState, nextReport;
  try { [nextState, nextReport] = await Promise.all([api('/api/state', 'GET', undefined, shopId, { signal: controller.signal }), endpoint ? api(endpoint, 'GET', undefined, shopId, { signal: controller.signal }) : Promise.resolve(null)]); }
  catch (error) {
    if (liveReportController === controller && view === state.view && generation === liveOrders.generation && ['overview','orders','portfolio'].includes(view)) {
      reportLoadNotice(null, controller.signal.aborted ? '报表自动刷新超时。' : `报表自动刷新失败：${error.message}`);
    }
    if (controller.signal.aborted) return false;
    throw error;
  }
  finally { clearTimeout(timer); if (liveReportController === controller) liveReportController = null; }
  if (controller.signal.aborted) return false;
  if (epoch !== authEpoch || generation !== liveOrders.generation || shopId !== state.activeShopId || key !== liveScopeKey() || view !== state.view || sequence !== state.reportSequence || stateSequence !== state.stateSequence || !liveCanRender()) return false;
  state.data = nextState; if (Array.isArray(nextState.shops)) state.shops = nextState.shops;
  if (view === 'portfolio') { state.portfolio = nextReport; trendReportPeriods.set(nextReport, {...period, filterKey}); }
  else if (view === 'costs') missingCosts = { key: missingCostsKey(), status: 'ready', items: nextReport.items || [], total: nextReport.total };
  else if (nextReport) { state.report = nextReport; state.reportFilterKey = `${shopId}|${nextState.mode || ''}|${query}`; state.postingLookup = null; trendReportPeriods.set(nextReport, { ...period, shopId, mode: nextState.mode }); }
  renderFreshness();
  renderSyncProgress();
  if (['overview', 'orders', 'portfolio'].includes(view)) {
    if (await renderView({background:!changedScope}) === false) return false;
    if (epoch !== authEpoch || generation !== liveOrders.generation || sequence !== state.reportSequence || key !== liveScopeKey()) return false;
    reportLoadNotice(null);
    paintReportPeriod(nextReport.firstOrderDate);
    if (view === 'orders' && ordersTab === 'ledger') void lookupPostingForEmptyResult({background:true});
  } else if (view === 'costs') renderView();
  liveOrders.revisions.set(key, String(view === 'portfolio' ? nextReport?.revision ?? revision : revision));
  liveOrders.pending.delete(key); liveOrders.error = '';
  renderLiveOrders();
  return true;
}
async function checkLiveOrders() {
  if (liveOrders.request || liveOrders.saving || !authState.user || !state.data || state.switchingShop || document.hidden || !LIVE_VIEWS.includes(state.view)) return;
  const controller = new AbortController();
  liveOrders.request = controller;
  const timeout = setTimeout(() => controller.abort(), 20000);
  const epoch = authEpoch, generation = liveOrders.generation, shopId = state.activeShopId, key = liveScopeKey(), portfolio = state.view === 'portfolio';
  try {
    const result = await api(portfolio ? `/api/orders/live?${portfolioParams({scope:'portfolio'})}` : '/api/orders/live', 'GET', undefined, shopId, { signal: controller.signal });
    clearTimeout(timeout);
    if (epoch !== authEpoch || generation !== liveOrders.generation || shopId !== state.activeShopId || key !== liveScopeKey() || !authState.user) return;
    if (portfolio) liveOrders.portfolio = result;
    else { state.data.realtime = result.realtime; state.data.wbSalesReference = result.wbSalesReference ?? result.realtime?.wbSalesReference; state.data.financeRealtime = result.financeRealtime; state.data.orderSync = result.orderSync; state.data.lastOrderSync = result.lastOrderSync; if (result.lastSync) state.data.lastSync = result.lastSync; if (result.financeSync) state.data.sync = result.financeSync; state.data.connected = result.connected; }
    renderFreshness();
    liveOrders.error = '';
    const revision = String(result.revision ?? '');
    if (!liveOrders.revisions.has(key)) liveOrders.revisions.set(key, portfolio ? String(state.portfolio?.revision ?? '') : String(state.data.revision ?? ''));
    if (liveOrders.revisions.get(key) !== revision) liveOrders.pending.add(key);
    if (['overview', 'orders', 'portfolio'].includes(state.view) && liveCanRender() && advanceRollingPeriod()) liveOrders.pending.add(key);
    renderLiveOrders();
    if (liveOrders.pending.has(key) && liveCanRender()) await refreshLiveReport({ epoch, generation, shopId, key, revision });
  } catch (error) {
    if (epoch === authEpoch && generation === liveOrders.generation && authState.user) { liveOrders.error = controller.signal.aborted ? '检查新订单超时，将自动重试。' : `暂时无法检查新订单：${error.message}`; renderLiveOrders(); }
  } finally {
    clearTimeout(timeout);
    if (liveOrders.request === controller) liveOrders.request = null;
  }
}
async function saveLiveOrders() {
  if (!authState.user || isReadOnly() || liveOrders.saving) return;
  const shopId = state.activeShopId, epoch = authEpoch; liveOrders.saving = true;
  const enabled = $('#order-live-enabled').checked, intervalSeconds = Number($('#order-live-interval').value); renderLiveOrders();
  try {
    const result = await api('/api/orders/live', 'POST', { enabled, intervalSeconds }, shopId);
    if (epoch !== authEpoch || shopId !== state.activeShopId || !state.data) return;
    state.data.realtime = result.realtime || result; liveOrders.error = ''; toast(enabled ? '订单自动更新已保存，服务器将按频率检查。' : '订单自动更新已关闭。');
  } catch (error) { if (epoch === authEpoch && shopId === state.activeShopId) liveOrders.error = error.message; }
  finally { if (epoch === authEpoch) { liveOrders.saving = false; if (shopId === state.activeShopId) { $('#order-live-enabled').checked = state.data?.realtime?.enabled !== false; $('#order-live-interval').value = String(state.data?.realtime?.intervalSeconds || 60); } renderLiveOrders(); void checkLiveOrders(); } }
}
$('#order-live-enabled').addEventListener('change', () => void saveLiveOrders());
$('#order-live-interval').addEventListener('change', () => void saveLiveOrders());
$('#wb-order-sources').addEventListener('click',async event=>{
  const button=event.target.closest('button[data-wb-order-source]');
  if(!button||button.disabled||isReadOnly()||state.switchingShop||currentShop().platform!=='wb')return;
  const shopId=state.activeShopId,path=button.dataset.wbOrderSource,days=Number(button.dataset.days);
  if(path==='sales-reference'){
    const {from,to}=reportPeriod();
    return busy(button,async()=>{
      try {
        await api('/api/wb/sales-reference','POST',{from,to},shopId);
        if(shopId===state.activeShopId)toast('已提交当前账期的 WB 销售与退货查询。');
      } finally { if(shopId===state.activeShopId)void checkLiveOrders(); }
    });
  }
  if(!['wb-fbs','wb-feed'].includes(path)||(days!==3 && !(days===90 && path==='wb-fbs')))return;
  await busy(button,async()=>{
    await api('/api/orders/'+path,'POST',recentPeriod(days),shopId);
    if(shopId===state.activeShopId){toast('已开始读取近 '+days+' 天的 '+(path==='wb-fbs'?'WB FBS 发货单':'WB 订单状态流')+'。');void checkLiveOrders();}
  });
});
async function saveLiveFinance() {
  if (!authState.user || isReadOnly() || liveOrders.saving) return;
  const shopId = state.activeShopId, epoch = authEpoch; liveOrders.saving = true;
  const enabled = $('#finance-live-enabled').checked, intervalSeconds = Number($('#finance-live-interval').value); renderLiveOrders();
  try { const result = await api('/api/finance/live', 'POST', { enabled, intervalSeconds }, shopId); if (epoch !== authEpoch || shopId !== state.activeShopId || !state.data) return; state.data.financeRealtime = result.financeRealtime || result; liveOrders.error = ''; toast(enabled ? '财务自动同步已保存。' : '财务自动同步已关闭。'); }
  catch (error) { if (epoch === authEpoch && shopId === state.activeShopId) liveOrders.error = error.message; }
  finally { if (epoch === authEpoch) { liveOrders.saving = false; if (shopId === state.activeShopId) { $('#finance-live-enabled').checked = state.data?.financeRealtime?.enabled !== false; $('#finance-live-interval').value = String(state.data?.financeRealtime?.intervalSeconds || 900); } renderLiveOrders(); void checkLiveOrders(); } }
}
$('#finance-live-enabled').addEventListener('change', () => void saveLiveFinance());
$('#finance-live-interval').addEventListener('change', () => void saveLiveFinance());
$('#order-live-now').addEventListener('click', async event => {
  const shopId = state.activeShopId;
  await busy(event.currentTarget, async () => {
    await api('/api/orders/sync', 'POST', recentPeriod(3, new Date(), orderZone(null)), shopId);
    if (shopId !== state.activeShopId) return;
    await refreshState({ render: false }); startOrderPolling(); renderLiveOrders(); toast('正在检查最近 3 天的订单，当前报表日期保持不变。');
  });
});
document.addEventListener('input', event => {
  const form = event.target.closest('form');
  if (form && $('#view-content').contains(form)) liveOrders.dirtyForms.add(form);
});
document.addEventListener('visibilitychange', () => { if (!document.hidden) void checkLiveOrders(); });
document.addEventListener('focusout', () => { if (liveOrders.pending.has(liveScopeKey())) setTimeout(() => void checkLiveOrders(), 150); });
for (const dialog of $$('dialog')) dialog.addEventListener('close', () => { if (dialog.id === 'order-dialog') cancelOrderDetailLoad(); if(dialog.id==='expense-dialog')cancelFeeRequest(); if(dialog.id==='cost-import-dialog'){costImportSequence++;costImport=null;$('#cost-import-preview').replaceChildren();} if (liveOrders.pending.has(liveScopeKey())) void checkLiveOrders(); });
function startOrderPolling() { watchManualSync('orderPoll', 'orderSync', '订单'); }
async function changeDateBasis(value) {
  state.dateBasis = value === 'accrual' ? 'accrual' : 'order';
  advanceRollingPeriod();
  state.orderPage = 1; state.postingLookup = null;
  paintReportPeriod();
  try { localStorage.setItem(preferenceKey('ozon-ledger-date-basis'), state.dateBasis); } catch {}
  renderShell(); showError(''); await loadReport();
}
function startPolling() { watchManualSync('poll', 'financeSync', '财务'); }
function watchManualSync(timerKey, jobKey, label) {
  if (state[timerKey]) return;
  const shopId = state.activeShopId, epoch = authEpoch;
  let checking = false;
  const poll = setInterval(async () => {
    if (checking || document.hidden || !authState.user) return;
    checking = true;
    const controller = new AbortController(), timeout = setTimeout(() => controller.abort(), 20000);
    try {
      const status = await api('/api/orders/live', 'GET', undefined, shopId, {signal:controller.signal});
      if (state[timerKey] !== poll || state.activeShopId !== shopId || authEpoch !== epoch || !state.data) return;
      const job = status[jobKey];
      if (!job) return;
      state.data[jobKey === 'financeSync' ? 'sync' : 'orderSync'] = job;
      renderSyncProgress();
      if (job.running) return;
      clearInterval(poll); state[timerKey] = null;
      if (LIVE_VIEWS.includes(state.view)) { liveOrders.pending.add(liveScopeKey()); void checkLiveOrders(); }
      const coverageWarning = jobKey === 'financeSync' ? status.financeRealtime?.coverageWarning : status.realtime?.coverageWarning;
      const outcome = job.error ? `${label}同步失败：${job.error}` : coverageWarning || job.message || `${label}同步完成。`;
      toast(outcome,Boolean(job.error));
    } catch (error) {
      if (state[timerKey] === poll && epoch === authEpoch) { liveOrders.error = `${label}同步状态暂未取得，将自动重试。`; renderLiveOrders(); }
    } finally { clearTimeout(timeout); checking = false; }
  }, 1500);
  state[timerKey] = poll;
}
function downloadText(text, filename, type = 'text/csv;charset=utf-8') {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = document.createElement('a'); link.href = url; link.download = filename; document.body.append(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
}
async function downloadExcelBackup() {
  if (!authState.user || !state.activeShopId) throw new Error('请先选择自己的店铺账本。');
  const epoch = authEpoch, shopId = state.activeShopId;
  const name = shopName().split('').map(char => '<>:|?*/'.includes(char) || char.charCodeAt(0) === 92 || char.charCodeAt(0) === 34 ? '_' : char).join('');
  const response = await fetch('/api/backup', { credentials: 'same-origin', cache: 'no-store', headers: { 'X-Ozon-Local': '1', 'X-Ledger-Shop': shopId } });
  if (epoch !== authEpoch || shopId !== state.activeShopId) throw new Error('账号或店铺已切换，请重新导出。');
  if (response.status === 401) { endSession('登录已过期，请重新登录。'); throw new Error('登录已过期。'); }
  if (!response.ok) { const data = await response.json().catch(() => ({})); throw new Error(data.error || `备份失败（HTTP ${response.status}）`); }
  const type = response.headers.get('content-type') || '';
  if (!type.includes('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')) throw new Error('服务器未返回 Excel 备份，请更新服务后重试。');
  const blob = await response.blob();
  if (epoch !== authEpoch || shopId !== state.activeShopId) throw new Error('账号或店铺已切换，请重新导出。');
  const signature = new Uint8Array(await blob.slice(0, 4).arrayBuffer());
  if (signature[0] !== 80 || signature[1] !== 75 || signature[2] !== 3 || signature[3] !== 4) throw new Error('Excel 备份内容不完整，请重试。');
  if (epoch !== authEpoch || shopId !== state.activeShopId) throw new Error('账号或店铺已切换，请重新导出。');
  let filename = `电商账本_${name}_${localDate()}.xlsx`;
  const disposition = response.headers.get('content-disposition') || '';
  const parts = disposition.split(';').map(part => part.trim());
  const encodedName = parts.find(part => part.toLowerCase().startsWith("filename*=utf-8''"));
  const plainName = parts.find(part => part.toLowerCase().startsWith('filename='));
  try {
    const provided = encodedName ? decodeURIComponent(encodedName.slice(17)) : plainName ? plainName.slice(9).replaceAll(String.fromCharCode(34), '') : '';
    const cleaned = provided.split('').filter(char => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127).map(char => '<>:|?*/'.includes(char) || char.charCodeAt(0) === 92 || char.charCodeAt(0) === 34 ? '_' : char).join('').slice(0, 180);
    if (cleaned.toLowerCase().endsWith('.xlsx')) filename = cleaned;
  } catch {}
  const url = URL.createObjectURL(blob), link = document.createElement('a');
  link.href = url; link.download = filename; document.body.append(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
  toast('当前店铺 Excel 备份已导出，不含 API 密钥和账号密码。');
}
function bindTrendPeriod(panel) {
  if (!panel) return;
  const form = $('#trend-period-form', panel);
  if (!form || boundReportControls.has(form)) return;
  boundReportControls.add(form);
  const error = $('.trend-date-error', form);
  const change = (reset = false) => {
    const report = state.view === 'portfolio' ? state.portfolio : state.report;
    const { page, key } = trendPeriod(report);
    const { from, to } = Object.fromEntries(new FormData(form));
    if (!reset && (!from || !to || from > to || from < page.from || to > page.to)) {
      error.textContent = `请选择 ${page.from} 至 ${page.to} 内的有效起止日期。`;
      error.hidden = false;
      return;
    }
    trendSelection[state.view] = reset ? null : { key, from, to };
    panel.outerHTML = ordersTrendView(report);
    const next = $('.trend-panel');
    bindChartInteractions(next);
    bindTrendPeriod(next);
    $(reset ? '[data-trend-reset]' : '[type="submit"]', next)?.focus({ preventScroll: true });
  };
  form.addEventListener('submit', event => { event.preventDefault(); change(); });
  form.addEventListener('input', () => { error.hidden = true; });
  $('[data-trend-reset]', form).addEventListener('click', () => change(true));
}
function bindReportControls() {
  bindPortfolioSelection();
  bindChartInteractions($('#view-content'));
  bindTrendPeriod($('.trend-panel'));
  const search = $('#order-search');
  if (!search || boundReportControls.has(search)) return;
  boundReportControls.add(search);
  const filterOrders = async () => {
    state.search = search.value.trim(); state.status = $('#order-status').value;
    state.orderPage = 1;
    try { await loadReport(); } catch (error) { showError(error.message); }
  };
  $('#order-search-btn')?.addEventListener('click', filterOrders);
  search.addEventListener('keydown', event => { if (event.key === 'Enter') filterOrders(); });
  $('#order-status')?.addEventListener('change', filterOrders);
}
function bindViewEvents() {
  bindWbFinanceUpload();
  bindAccountEvents();
  bindReportControls();
  bindPricingEvents();
  $('#connection-form')?.addEventListener('submit', async event => {
    event.preventDefault(); const form = event.currentTarget; const button = $('button[type="submit"]', form); const values = Object.fromEntries(new FormData(form));
    await busy(button, async () => { try { await api('/api/connection', 'POST', values); connectionTests.delete(state.activeShopId); form.elements.apiKey.value = ''; await refreshState({ render: false }); await loadShops(); await loadReport(); toast('当前店铺连接已保存；财务同步结果请查看店铺状态。'); } catch (error) { const result = $('#connection-result'); if (result) result.textContent = error.message; throw error; } });
  });
  $('#test-connection')?.addEventListener('click', async event => {
    await busy(event.currentTarget, async () => {
      const epoch = authEpoch, shopId = state.activeShopId;
      $('#connection-result').textContent = '正在验证 API 连接…';
      try {
        const result = await api('/api/connection/test', 'POST', {}, shopId);
        if (epoch !== authEpoch || shopId !== state.activeShopId) return;
        connectionTests.set(shopId, result);
        await refreshState();
        if (epoch !== authEpoch || shopId !== state.activeShopId) return;
        const output = $('#connection-result');
        if (output) output.textContent = result.message || '连接测试完成。';
        toast(result.message || '连接成功，可以同步财务流水。');
      } catch (error) {
        if (epoch === authEpoch && shopId === state.activeShopId) { const output = $('#connection-result'); if (output) output.textContent = error.message; }
        throw error;
      }
    });
  });
  $('#ozon-market-form')?.addEventListener('submit', async event => {
    event.preventDefault();
    if(isReadOnly()||currentShop().platform!=='ozon')return;
    const form=event.currentTarget,shopId=state.activeShopId,epoch=authEpoch;
    const market=form.elements.ozonSellerMarket.value;
    if(!['','cn','ru'].includes(market))return;
    await busy($('button',form),async()=>{
      await api('/api/settings','POST',{ozonSellerMarket:market},shopId);
      if(epoch!==authEpoch||state.activeShopId!==shopId)return;
      cancelReportLoad();state.report=null;state.portfolio=null;state.reportFilterKey='';state.postingLookup=null;
      await refreshState({render:false});
      if(epoch!==authEpoch||state.activeShopId!==shopId)return;
      if(['overview','orders','portfolio'].includes(state.view))await loadReport();else renderView();
      toast('本店合同市场已保存。');
    });
  });
  $('#order-zone-form')?.addEventListener('submit', async event => {
    event.preventDefault();
    if(isReadOnly()||currentShop().platform!=='ozon')return;
    const form=event.currentTarget,shopId=state.activeShopId;
    const zone=form.elements.orderTimeZone.value;
    if(!['Asia/Shanghai','Europe/Moscow'].includes(zone))return;
    await busy($('button',form),async()=>{
      await api('/api/settings','POST',{orderTimeZone:zone},shopId);
      if(state.activeShopId!==shopId)return;
      cancelReportLoad();state.report=null;state.reportFilterKey='';state.postingLookup=null;
      await refreshState({render:false});renderView();toast(`Ozon 下单时间已按${zoneName(zone)}显示。`);
    });
  });
  $('#rate-form')?.addEventListener('submit', async event => {
    event.preventDefault(); const form = event.currentTarget;
    const rate = form.elements.rubPerCny.value.trim();
    await busy($('button', form), async () => { await api('/api/settings', 'POST', { rubPerCny: rate ? Number(rate) : null }); await refreshState(); toast(rate ? '汇率已保存，账本已重新计算。' : '已恢复默认汇率：1 CNY = 10 RUB。'); });
  });
  $('#cost-search')?.addEventListener('input', event => {
    const value = event.currentTarget.value, position = event.currentTarget.selectionStart;
    state.costsSearch = value; renderView(); $('#cost-search')?.focus(); $('#cost-search')?.setSelectionRange(position, position);
  });
  $('#cost-file')?.addEventListener('change', async event => {
    const input=event.currentTarget,file=input.files?.[0];input.value='';if(!file)return;
    if(file.size>3*1024*1024){toast('成本表格需小于 3 MB。',true);return;}
    const epoch=authEpoch,shopId=state.activeShopId,name=shopName(),mode=state.data?.mode,sequence=++costImportSequence;
    costImport=null;if($('#cost-import-dialog').open)$('#cost-import-preview').innerHTML='<div class="loading-card">正在检查新的成本表格…</div>';
    try{
      const bytes=new Uint8Array(await file.arrayBuffer());let binary='';
      if(sequence!==costImportSequence||epoch!==authEpoch||shopId!==state.activeShopId||mode!==state.data?.mode)return;
      for(let i=0;i<bytes.length;i+=16384)binary+=String.fromCharCode(...bytes.subarray(i,i+16384));
      const preview=await api('/api/costs/import/preview','POST',{filename:file.name,data:btoa(binary)},shopId);
      if(sequence!==costImportSequence||epoch!==authEpoch||shopId!==state.activeShopId||mode!==state.data?.mode)return;
      costImport={...preview,shopId,epoch,name,mode};renderCostImportPreview();$('#cost-import-dialog').showModal();
    }catch(error){if(sequence===costImportSequence&&epoch===authEpoch&&shopId===state.activeShopId&&mode===state.data?.mode)toast(error.message,true);}
  });
}

document.addEventListener('click', async event => {
  const costConfirm=event.target.closest('[data-confirm-cost-import]');if(costConfirm){await confirmCostImport(costConfirm);return;}

  const fee=event.target.closest('[data-fee-group],[data-fee-category],[data-fee-date]');if(fee){await showFeeDetail({group:fee.dataset.feeGroup||'',category:fee.dataset.feeCategory||'',scope:fee.dataset.feeScope||'',day:fee.dataset.feeDate||'',page:Number(fee.dataset.feePage)||1});return;}

  const pricing = event.target.closest('[data-pricing-action]');
  if (pricing) { await pricingAction(pricing); return; }
  const sortButton = event.target.closest('[data-sort-table][data-sort-key]');
  if (sortButton) {
    const { sortTable: table, sortKey: key } = sortButton.dataset;
    const previous = sortState[table];
    sortState[table] = { key, direction: previous?.key === key && previous.direction === 'descending' ? 'ascending' : 'descending' };
    if (table === 'orders') state.orderPage = 1;
    renderView();
    $(`[data-sort-table="${table}"][data-sort-key="${key}"]`)?.focus({ preventScroll: true });
    return;
  }
  const shop = event.target.closest('[data-select-shop]');
  if (shop) { await busy(shop, () => selectShop(shop.dataset.selectShop, shop.dataset.shopView)); return; }
  const nav = event.target.closest('[data-view]'); if (nav) { setView(nav.dataset.view); return; }
  const close = event.target.closest('[data-close]'); if (close) { if (close.dataset.close === 'order-dialog') cancelOrderDetailLoad(); document.getElementById(close.dataset.close)?.close(); return; }
  const orderTab=event.target.closest('[data-orders-tab]');
  if(orderTab){reconciliationMount++;reconciliationView?.reset();ordersTab=orderTab.dataset.ordersTab==='reconciliation'?'reconciliation':'ledger';renderView();return;}
  const reconciliationDay=event.target.closest('[data-reconciliation-date]');
  if(reconciliationDay){const day=reconciliationDay.dataset.reconciliationDate;if(/^\d{4}-\d{2}-\d{2}$/.test(day)){reconciliationMount++;reconciliationView?.reset();ordersTab='reconciliation';state.search='';state.status='';setReportPeriod({from:day,to:day});await setView('orders');}return;}
  const order = event.target.closest('[data-order]'); if (order) { showOrder(order.dataset.order); return; }
  const edit = event.target.closest('[data-edit-cost]');
  if (edit) { showCost(state.data.costs.find(c => String(c.sku) === edit.dataset.editCost && c.effectiveFrom === edit.dataset.effective)); return; }
  const fill = event.target.closest('[data-fill-missing-cost]');
  if (fill) {
    const item = missingCosts?.key === missingCostsKey() && missingCosts.items?.find(row => String(row.sku) === fill.dataset.fillMissingCost);
    if (item) showCost(null, item);
    return;
  }
  const del = event.target.closest('[data-delete-cost]');
  if (del) { state.deleteCost = { sku: del.dataset.deleteCost, effectiveFrom: del.dataset.effective }; $('#delete-description').textContent = `SKU ${del.dataset.deleteCost}，生效日期 ${dateFormat(del.dataset.effective)}。删除后，相关订单利润可能变为未扣该项成本的暂估值。`; $('#delete-dialog').showModal(); return; }
  const action = event.target.closest('[data-action]'); if (!action) return;
  switch (action.dataset.action) {
    case 'retry-report': await busy(action, async () => { showError(''); await loadReport(); }); break;
    case 'cancel-report': cancelReportLoad(); reportLoadNotice(null, '已取消读取。'); break;
    case 'add-shop': $('#shop-form').reset(); $('#shop-form-error').textContent = ''; $('#shop-dialog').showModal(); break;
    case 'shop-costs': setView('costs'); break;
    case 'connect': setView('settings'); break;
    case 'sync': showSync(); break;
    case 'update-orders': await syncOrderTimes(action); break;
    case 'switch-order-basis': await busy(action, () => changeDateBasis('order')); break;
    case 'demo': await busy(action, async () => { await api('/api/demo', 'POST', {}); await refreshState({ render: false }); if (state.data.lastSync?.from && state.data.lastSync?.to) setReportPeriod(state.data.lastSync); await loadReport(); toast('演示账本已载入，所有金额均为模拟数据。'); }); break;
    case 'exit-demo': await busy(action, async () => { await api('/api/mode', 'POST', { mode: 'live' }); await refreshState({ render: false }); setReportPeriod(savedReportPeriod() || currentMonthPeriod()); await loadReport(); toast('已退出演示，回到你的真实账本。'); }); break;
    case 'orders': setView('orders'); break;
    case 'pending': state.search = ''; state.status = 'pending'; setView('orders'); break;
    case 'refund-review': state.search = ''; state.status = 'refund_review'; setView('orders'); break;
    case 'costs': $('#order-dialog').close(); setView('costs'); break;
    case 'clear-filters': state.search = ''; state.status = ''; state.orderPage = 1; await loadReport().catch(error => toast(error.message, true)); break;
    case 'posting-period': {
      const result = state.postingLookup?.key === postingLookupKey() ? state.postingLookup.result : null;
      if (!result?.found) break;
      const from = state.dateBasis === 'order' ? displayedOrderDate(result) : result.accrualFrom || result.from;
      const to = state.dateBasis === 'order' ? from : result.accrualTo || result.to || from;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) break;
      await busy(action, async () => {
        setReportPeriod({ from, to });
        state.search = result.postingNumber || state.search; state.status = ''; state.orderPage = 1;
        showError(''); await loadReport();
      });
      break;
    }
    case 'toggle-cancelled-orders': state.showCancelledOrders=!state.showCancelledOrders;state.orderPage=1;renderView();break;
    case 'orders-prev-page': if (state.orderPage > 1) { state.orderPage--; renderView(); } break;
    case 'orders-next-page': if (state.orderPage < Math.ceil((state.report?.orders?.length || 0) / ORDER_PAGE_SIZE)) { state.orderPage++; renderView(); } break;
    case 'add-cost': showCost(); break;
    case 'retry-missing-costs': await loadMissingCosts(); break;
    case 'import-cost': $('#cost-file').click(); break;
    case 'cost-template': downloadText('\uFEFFsku,unitCost,currency,effectiveFrom\r\n123456789,18.50,CNY,2026-01-01\r\n987654321,120.00,RUB,2026-01-01\r\n', 'SKU成本导入模板.csv'); break;
  }
});
function closeMobileNavigation() {
  const toggle = $('#nav-toggle');
  const sidebar = $('.sidebar');
  if (!toggle || toggle.getAttribute('aria-expanded') !== 'true') return;
  const insideMenu = sidebar.contains(document.activeElement);
  sidebar.classList.remove('menu-open');
  toggle.setAttribute('aria-expanded', 'false');
  if (insideMenu && toggle.offsetWidth) toggle.focus({preventScroll:true});
}
$('#nav-toggle').addEventListener('click', event => {
  const open = $('.sidebar').classList.toggle('menu-open');
  event.currentTarget.setAttribute('aria-expanded', String(open));
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !document.querySelector('dialog[open]')) closeMobileNavigation();
});
window.matchMedia?.('(max-width: 700px)')?.addEventListener?.('change', closeMobileNavigation);
$('#sync-open-btn').addEventListener('click', showSync);
$('#shop-switcher').addEventListener('change', async event => { try { await selectShop(event.currentTarget.value); } catch (error) { showError(error.message); renderShell(); } });
$('#shop-form').addEventListener('submit', async event => {
  event.preventDefault(); const form = event.currentTarget; const button = $('button[type="submit"]', form);
  const values = Object.fromEntries(new FormData(form)); values.name = values.name.trim();
  if (!values.name) { $('#shop-form-error').textContent = '请填写店铺名称。'; return; }
  button.disabled = true; $('#shop-form-error').textContent = '';
  try { const result = await api('/api/shops', 'POST', values); const id = result.shop?.id || result.activeShopId; if (!id) throw new Error('店铺已提交，但服务未返回店铺编号，请刷新列表确认。'); await selectShop(id, 'settings'); $('#shop-dialog').close(); toast('店铺已创建，请配置此店铺的 API 连接。'); }
  catch (error) { $('#shop-form-error').textContent = error.message; }
  finally { button.disabled = false; }
});
$('#order-sync-btn').addEventListener('click', event => syncOrderTimes(event.currentTarget));
$('#date-basis').addEventListener('change', async event => { try { await changeDateBasis(event.currentTarget.value); } catch (error) { showError(error.message); } });
$('#report-presets').addEventListener('click', async event => {
  const yesterday = Boolean(event.target.closest('[data-yesterday]'));
  const days = Number(event.target.closest('[data-days]')?.dataset.days);
  if (!yesterday && !RECENT_DAYS.includes(days)) return;
  setReportPeriod(yesterday ? yesterdayPeriod() : { ...recentPeriod(days,new Date(),periodZone()), days });
  rememberReportPeriod(yesterday ? {yesterday:true} : { days });
  state.orderPage = 1; state.postingLookup = null;
  showError('');
  try { await loadReport(); } catch (error) { showError(error.message); }
});
for (const input of [$('#from-date'), $('#to-date')]) input.addEventListener('input', () => {
  periodEdited = true;
  paintReportPeriod();
});
$('#apply-period').addEventListener('click', async event => {
  if (periodEdited) {
    const from = $('#from-date').value, to = $('#to-date').value;
    if (!from || !to || from > to) { toast('请选择有效的开始和结束日期。', true); return; }
    setReportPeriod({ from, to });
    rememberReportPeriod({ from, to });
  }
  state.orderPage = 1;
  await busy(event.currentTarget, async () => { showError(''); await loadReport(); });
});
$('#export-btn').addEventListener('click', () => {
  if (state.view === 'portfolio') {
    const shops = state.portfolio?.shops || [];
    if (!shops.length) { toast('当前没有可导出的店铺汇总。'); return; }
    const cell = value => `"${(typeof value === 'string' && /^\s*[=+@\-]/.test(value) ? `'${value}` : String(value ?? '')).replaceAll('"', '""')}"`;
    const { from, to, dateBasis } = state.portfolio;
    const cashBasis = includesYandexCash(state.portfolio);
    const rows = [['平台', '店铺', cashBasis ? '已登记收入 RUB（混合口径）' : '销售入账 RUB', '总已知净花费 RUB', cashBasis ? '收支参考净额 RUB（非完整利润）' : '暂估利润 RUB', '订单数', '数据状态', '日期口径', '开始日期', '结束日期'], ...shops.map(shop => { const row = portfolioRowData(shop); return [shopPlatformName(shop), shop.name, row.amountAvailable ? row.summary.sales : '', row.amountAvailable ? row.expenses.netExpenses : '', row.amountAvailable ? row.profit : '', row.summary.orderCount ?? '', row.status + (shop.platform === 'yandex' ? '；现金差额，完整利润待核' : ''), dateBasis === 'accrual' ? '入账时间' : '下单时间', from, to]; })];
    if(dateBasis==='order'){
      rows[0].push('订单收入（含预估） CNY','订单支出（不含产品成本） CNY','产品成本 CNY','按下单日订单利润 CNY','其中平台费用待补单数');
      shops.forEach((shop,i)=>{
        const order=shop.orderAmounts;
        rows[i+1].push(order?.salesCny,nonProductExpense(order,'Cny'),order?.knownCostCny,order?.profitCny,shop.profitBridge?.partialFeeOrderCount??order?.partialFeeOrderCount??0);
      });
    }
    downloadText(String.fromCharCode(65279) + rows.map(row => row.map(cell).join(',')).join(String.fromCharCode(13, 10)), `电商账本_所选${shops.length}家店铺_${localDate()}.csv`); return;
  }
  if (!state.data?.entryCount && !state.data?.orderCount) { toast('当前没有可导出的账本数据。'); return; }
  const link = document.createElement('a'); link.href = scopedUrl(`/api/export.csv?${params()}`); link.download = ''; document.body.append(link); link.click(); link.remove();
});
$('#backup-btn').addEventListener('click', async event => {
  await busy(event.currentTarget, downloadExcelBackup);
});
$('#cost-form').addEventListener('submit', async event => {
  event.preventDefault(); const form = event.currentTarget; const button = $('button[type="submit"]', form);
  const cost = Object.fromEntries(new FormData(form)); const shopId = state.activeShopId;
  if (!cost.unitCost || (form.dataset.missingCost === 'true' && !(Number(cost.unitCost) > 0))) { $('#cost-form-error').textContent = '请录入实际单件成本。'; return; }
  cost.unitCost = Number(cost.unitCost); $('#cost-form-error').textContent = '';
  button.disabled = true;
  try { await api('/api/costs', 'POST', cost, shopId); $('#cost-dialog').close(); await refreshAfterCostChange(shopId); toast('SKU 成本已保存。'); } catch (error) { $('#cost-form-error').textContent = error.message; } finally { button.disabled = false; }
});
$('#delete-form').addEventListener('submit', async event => {
  event.preventDefault(); const shopId = state.activeShopId; await busy($('button[type="submit"]', event.currentTarget), async () => { await api('/api/costs', 'DELETE', state.deleteCost, shopId); $('#delete-dialog').close(); state.deleteCost = null; await refreshAfterCostChange(shopId); toast('成本记录已删除。'); });
});
$('#sync-presets').addEventListener('click', event => {
  const days = Number(event.target.closest('[data-days]')?.dataset.days);
  if (!RECENT_DAYS.includes(days)) return;
  const { from, to } = recentPeriod(days); const form = $('#sync-form');
  form.elements.from.value = from; form.elements.to.value = to;
  markPeriodPreset(event.currentTarget, from, to, 'Europe/Moscow');
  $('#sync-form-error').textContent = '';
});
$('#sync-form').addEventListener('input', event => {
  const form = event.currentTarget;
  markPeriodPreset($('#sync-presets'), form.elements.from.value, form.elements.to.value, 'Europe/Moscow');
  $('#sync-form-error').textContent = '';
});
$('#sync-form').addEventListener('submit', async event => {
  event.preventDefault(); const form = event.currentTarget; const button = $('button[type="submit"]', form); const { from, to } = Object.fromEntries(new FormData(form)); const shopId = state.activeShopId;
  const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS + 1;
  if (!from || !to || !Number.isInteger(days) || days < 1 || days > 365) { $('#sync-form-error').textContent = '请选择 1 至 365 天的同步范围。'; return; }
  button.disabled = true; $('#sync-form-error').textContent = '';
  try { await api('/api/sync', 'POST', { from, to }); if (state.activeShopId !== shopId) return; $('#sync-dialog').close(); await refreshState({ render: false }); startPolling(); }
  catch (error) { $('#sync-form-error').textContent = error.message; }
  finally { button.disabled = false; }
});
window.addEventListener('hashchange', () => { const view = location.hash.slice(1); if (authState.user && view !== state.view && viewMeta[view]) setView(view); });
for (const dialog of $$('dialog')) dialog.addEventListener('click', event => { if (event.target !== dialog) return; const r = dialog.getBoundingClientRect(); if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) dialog.close(); });

function applyReadOnlyControls() {
  for (const button of $$('[data-select-shop]')) {
    const shop = state.shops.find(item => item.id === button.dataset.selectShop);
    const area = button.classList.contains('shop-card') ? button : button.closest('tr')?.querySelector('td');
    if (area && shop?.ownerName && !$('.account-owner', area)) { const label = document.createElement('span'); label.className = 'cell-secondary account-owner'; label.textContent = `${shop.ownerName} · ${shop.readOnly ? '只读' : '我的店铺'}`; area.append(label); }
  }
  if (!isReadOnly()) return;
  const selectors = ['[data-action=add-cost]', '[data-action=import-cost]', '[data-action=demo]', '[data-action=exit-demo]', '[data-action=sync]', '[data-action=update-orders]', '[data-edit-cost]', '[data-delete-cost]', '[data-fill-missing-cost]'];
  for (const el of $$(selectors.join(','))) { el.disabled = true; el.title = '子账号店铺：只读查看'; }
  for (const el of $$('#rate-form input,#rate-form button,#cost-file')) el.disabled = true;
}
function readOnlySettingsView() {
  const shop = currentShop(), owner = state.data?.access?.ownerName || state.shops.find(item => item.id === shop.id)?.ownerName || '子账号';
  return `<section class="panel form-panel"><span class="platform-chip ${esc(shop.platform)}">${esc(shopPlatformName(shop))}</span><h2>${esc(shopName())}</h2><p>所属账号：${esc(owner)}</p><div class="notice info">当前为只读查看。平台连接凭据由所属子账号独立管理，父账号可查看订单、利润和成本。</div><div class="form-actions"><button class="btn primary" data-view="overview">查看经营概览</button><button class="btn" data-view="costs">查看 SKU 成本</button><button class="btn" data-view="account">返回账号管理</button></div></section>`;
}
function clearAccountState() {
  clearWecomPanel();
  reconciliationMount++;reconciliationView?.reset();ordersTab='ledger';
  rankingMount++; rankingView?.reset();
  costImportSequence++;costImport=null;$('#cost-import-preview').replaceChildren();
  cancelFeeRequest();$('#expense-detail').replaceChildren();
  portfolioSelection.applied=null;portfolioSelection.draft=null;
  authEpoch++; accountSequence++; state.stateSequence++; state.reportSequence++;
  connectionTests.clear();
  clearInterval(state.poll); clearInterval(state.orderPoll); clearTimeout(state.toastTimer);
  stopLiveOrders();
  state.poll = null; state.orderPoll = null; state.data = null; state.report = null; state.portfolio = null; state.shops = []; state.activeShopId = ''; state.switchingShop = false;
  state.search = ''; state.status = ''; state.costsSearch = ''; state.orderPage = 1; state.postingLookup = null; state.reportFilterKey = ''; state.deleteCost = null;
  missingCosts = null; accountData = null; accountError = ''; latestInvitation = null; pricingDrafts.clear();
  sortState.orders = null; sortState.portfolio = null; trendSelection.overview = null; trendSelection.portfolio = null;
  for (const dialog of $$('dialog')) { if (dialog.open) dialog.close(); for (const form of $$('form', dialog)) form.reset(); }
  $('#order-detail').replaceChildren(); $('#view-content').replaceChildren(); $('#data-notice').replaceChildren();
  $('#shop-switcher').replaceChildren(); $('#shop-label').textContent = ''; $('#nav-order-count').textContent = ''; $('#account-identity').textContent = '';
  $('#sync-status').replaceChildren(); $('#order-sync-status').replaceChildren(); $('#toast').hidden = true; showError('');
  $('.app-shell').hidden = true; $('#auth-screen').hidden = false; $('#view-content').inert = false; $('.heading-actions').inert = false;
}
function endSession(message = '') {
  closeMobileNavigation();
  clearAccountState(); authState.user = null; authMode = invitationToken ? 'register' : 'login'; renderAuth(message);
}
function readInvitationToken() {
  const url = new URL(location.href), fragment = new URLSearchParams(url.hash.slice(1));
  invitationToken = fragment.get('invite') || url.searchParams.get('invite') || invitationToken;
  if (invitationToken) { url.searchParams.delete('invite'); url.hash = new URLSearchParams({ invite: invitationToken }).toString(); history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`); }
}
function renderAuth(message = '') {
  const bootstrap = !!authState.bootstrapRequired, register = bootstrap || authMode === 'register' || !!invitationToken;
  const remoteSetup = bootstrap && !authState.localSetupAllowed;
  const invalidInvite = !!invitationToken && !invitationInfo;
  const blocked = remoteSetup || invalidInvite || register && !bootstrap && !invitationToken && !authState.registrationEnabled;
  const existingSession = !!authState.user && !!invitationToken;
  $('.app-shell').hidden = true; $('#auth-screen').hidden = false;
  const title = bootstrap ? '创建你的父账号' : invitationToken ? '接受邀请，创建子账号' : register ? '注册独立账号' : '登录你的账本';
  $('#auth-screen').innerHTML = `<div class="auth-layout"><aside class="auth-intro"><a class="auth-brand" href="/">电商 <b>账本</b></a><div class="auth-intro-main"><span class="eyebrow">YOUR BUSINESS, IN VIEW</span><h1>每个账号，<br>一本独立的账。</h1><p>Ozon · Wildberries · Yandex Market</p><ul><li>各自绑定店铺、成本与汇率</li><li>父账号查看受邀子账号账本</li><li>打开网址，即可登录工作区</li></ul></div><span class="auth-intro-footer">平台只读连接 · 账号权限隔离</span></aside><div class="auth-card"><span class="eyebrow">${bootstrap ? 'FIRST-TIME SETUP' : invitationToken ? 'INVITED ACCOUNT' : 'WELCOME TO YOUR LEDGER'}</span><h2>${title}</h2><p class="auth-description">${bootstrap ? '首次设置仅允许在服务器本机完成。此父账号将接管已有店铺和账本。' : invitationToken && invitationInfo ? `受 ${esc(invitationInfo.parentName || invitationInfo.parentDisplayName)} 邀请。你只会看到自己绑定的店铺，邀请人可查看你的账本。` : register ? '注册后拥有独立工作区，也可以邀请自己的子账号。' : '使用账号和密码进入你的店铺工作区。'}</p>${invitationInfo ? `<div class="auth-invite-note">邀请有效期至 ${esc(timeFormat(invitationInfo.expiresAt))} · 一次性使用</div>` : ''}${remoteSetup ? '<div class="notice warning">请先在服务器电脑上打开本机网址，创建首个父账号；完成后可使用此网址登录。</div>' : ''}${invalidInvite ? `<div class="notice error">${esc(invitationError || '正在检查邀请链接…')}</div>` : ''}${existingSession ? '<div class="notice info">此浏览器已有登录账号。请先退出当前账号，再使用邀请注册新的子账号。</div><button class="btn primary" id="auth-switch-account" type="button">退出当前账号并继续</button><button class="text-button" id="auth-return-workspace" type="button">返回当前工作区</button>' : `<form id="auth-form"><label>登录账号<input name="username" autocomplete="username" minlength="3" maxlength="64" required placeholder="账号 / 邮箱" ${blocked ? 'disabled' : ''}></label>${register ? `<label>显示名称<input name="displayName" autocomplete="name" maxlength="60" required placeholder="例如：运营一组" ${blocked ? 'disabled' : ''}></label>` : ''}<label>密码<input name="password" type="password" autocomplete="${register ? 'new-password' : 'current-password'}" minlength="${register ? 10 : 1}" maxlength="128" required ${blocked ? 'disabled' : ''}></label>${register ? `<label>确认密码<input name="confirmPassword" type="password" autocomplete="new-password" minlength="10" maxlength="128" required ${blocked ? 'disabled' : ''}></label><p class="field-help">密码至少 10 个字符。请使用独立密码，勿填写平台 API 密钥。</p>` : ''}<div id="auth-error" class="inline-error" role="alert">${esc(message)}</div><button type="submit" class="btn primary auth-submit" ${blocked ? 'disabled' : ''}>${register ? bootstrap ? '创建父账号并进入' : invitationToken ? '注册子账号并进入' : '注册并进入' : '登录'}</button></form>`}${!bootstrap && !invitationToken && authState.registrationEnabled ? `<button type="button" id="auth-toggle" class="text-button auth-toggle">${register ? '已有账号？返回登录' : '还没有账号？注册独立父账号'}</button>` : ''}${invitationToken && !existingSession ? '<button type="button" id="auth-cancel-invite" class="text-button auth-toggle">返回普通登录</button>' : ''}<p class="auth-footnote">账号数据保存到提供此网址的服务器。子账号之间互相不可见。</p></div></div>`;
  $('#auth-toggle')?.addEventListener('click', () => { authMode = register ? 'login' : 'register'; renderAuth(); });
  $('#auth-cancel-invite')?.addEventListener('click', () => { invitationToken = ''; invitationInfo = null; invitationError = ''; history.replaceState(null, '', location.pathname); authMode = 'login'; renderAuth(); });
  $('#auth-return-workspace')?.addEventListener('click', async () => { invitationToken = ''; invitationInfo = null; await enterWorkspace(authState.user); });
  $('#auth-switch-account')?.addEventListener('click', async event => { await busy(event.currentTarget, async () => { await api('/api/auth/logout', 'POST', {}); endSession(); }); });
  $('#auth-form')?.addEventListener('submit', async event => {
    event.preventDefault(); const form = event.currentTarget, button = $('button[type=submit]', form), values = Object.fromEntries(new FormData(form));
    const error = $('#auth-error'); error.textContent = '';
    if (register && values.password !== values.confirmPassword) { error.textContent = '两次输入的密码不一致。'; return; }
    delete values.confirmPassword; if (invitationToken) values.invitationToken = invitationToken;
    button.disabled = true;
    try { const result = await api(`/api/auth/${register ? 'register' : 'login'}`, 'POST', values); form.reset(); invitationToken = ''; invitationInfo = null; authState.bootstrapRequired = false; await enterWorkspace(result.user); }
    catch (problem) { error.textContent = problem.message; } finally { button.disabled = false; }
  });
}
async function enterWorkspace(user) {
  clearAccountState(); authState.user = user; state.dateBasis = 'order'; state.view = 'overview';
  try { if (localStorage.getItem(preferenceKey('ozon-ledger-date-basis')) === 'accrual') state.dateBasis = 'accrual'; } catch {}
  $('#auth-screen').replaceChildren(); $('#auth-screen').hidden = true; $('.app-shell').hidden = false;
  await loadWorkspace();
  startLiveOrders();
}
async function loadAccount() {
  const sequence = ++accountSequence; accountError = '';
  try { const result = await api('/api/account'); if (sequence !== accountSequence || !authState.user) return; accountData = result; }
  catch (error) { if (sequence !== accountSequence) return; accountError = error.message; }
  if (state.view === 'account') renderView();
}
function accountView() {
  const user = authState.user, parent = user.role === 'parent', children = accountData?.children || [], invitations = accountData?.invitations || [];
  const childRows = children.map(child => { const shops = state.shops.filter(shop => shop.ownerId === child.id); return `<tr><td><strong>${esc(child.displayName || child.username)}</strong><span class="cell-secondary">${esc(child.username)}</span></td><td>${dateFormat(child.createdAt)}</td><td>${num(shops.length)} 家${shops.length ? `<span class="cell-secondary">${shops.map(shop => esc(`${shopPlatformName(shop)} · ${shop.name}`)).join('<br>')}</span>` : '<span class="cell-secondary">尚未绑定店铺</span>'}</td><td>${shops.length ? `<button class="text-button" data-select-shop="${esc(shops[0].id)}" data-shop-view="overview">查看账本 →</button>` : '—'}</td></tr>`; }).join('');
  const statuses = { pending: '待注册', used: '已注册', revoked: '已撤销', expired: '已过期' };
  return `<div class="account-summary panel"><div><span class="tag ${parent ? '' : 'neutral'}">${parent ? '父账号' : '子账号'}</span><h2>${esc(user.displayName || user.username)}</h2><p>${esc(user.username)}</p></div><div class="account-scope">${icon('shield')}<p>${parent ? '你可查看自己及受邀子账号的店铺。子账号账本只读，每个子账号独立维护自己的连接、成本与数据。' : `你只能访问自己绑定的店铺。${accountData?.parent?.displayName ? `父账号：${esc(accountData.parent.displayName)}。` : '邀请你的父账号可查看你的店铺账本。'}其他子账号无法查看你的数据。`}</p></div></div>${accountError ? `<div class="notice error">${esc(accountError)}<button class="text-button" data-account-action="refresh">重新读取</button></div>` : ''}${parent ? `<div class="account-grid"><section class="panel form-panel"><h2>邀请子账号</h2><p>生成一次性邀请链接，让成员自行设置账号和密码。邀请有效期为 7 天。</p><form id="invite-form"><label>邀请备注<input name="label" maxlength="80" autocomplete="off" placeholder="例如：运营二组"></label><button type="submit" class="btn primary">${icon('plus')}生成邀请链接</button><div id="invite-error" class="inline-error" role="alert"></div></form>${latestInvitation ? `<div class="invite-share"><label>邀请链接<input id="invite-link" value="${esc(latestInvitation.inviteUrl)}" readonly></label><button class="btn small" type="button" data-account-action="copy-invite">复制链接</button><p>有效期至 ${esc(timeFormat(latestInvitation.invitation?.expiresAt))}。此链接仅在生成时显示，请复制保存。</p>${/^(localhost|127\.0\.0\.1|\[::1\])$/.test(new URL(latestInvitation.inviteUrl, location.origin).hostname) ? '<p class="warning-text">当前是本机网址，其他电脑无法访问。配置网站地址后，重新生成邀请链接。</p>' : ''}</div>` : ''}</section><section class="panel account-explainer"><h2>独立账号，明确权限</h2><div>${icon('database')}<p>子账号自行绑定 Ozon、WB、Yandex 店铺；财务、订单、SKU 成本和汇率按店铺保存。</p></div><div>${icon('list')}<p>注册完成后会出现在下方。也可以通过顶部店铺选择器切换到子账号店铺。</p></div><div>${icon('key')}<p>邀请链接只可使用一次。撤销待注册邀请后，旧链接立即失效。</p></div></section></div><section class="panel table-panel account-panel"><div class="panel-head"><div class="panel-title"><h2>我的子账号 <span class="muted">${num(children.length)}</span></h2><p>只显示通过你的邀请注册的成员</p></div><button class="btn small" data-account-action="refresh">刷新</button></div><div class="table-scroll"><table><thead><tr><th>成员账号</th><th>注册日期</th><th>所属店铺</th><th>操作</th></tr></thead><tbody>${childRows || '<tr><td colspan="4" class="empty-inline">还没有子账号。生成链接并邀请成员注册。</td></tr>'}</tbody></table></div></section><section class="panel table-panel account-panel"><div class="panel-head"><div class="panel-title"><h2>邀请记录</h2><p>已生成的链接不会再次展示</p></div></div><div class="table-scroll"><table><thead><tr><th>邀请备注</th><th>有效期至</th><th>状态</th><th>操作</th></tr></thead><tbody>${invitations.map(invite => `<tr><td>${esc(invite.label || '子账号邀请')}</td><td>${esc(timeFormat(invite.expiresAt))}</td><td>${esc(statuses[invite.status] || invite.status)}</td><td>${invite.status === 'pending' ? `<button class="text-button danger-text" data-account-action="revoke-invite" data-id="${esc(invite.id)}">撤销邀请</button>` : '—'}</td></tr>`).join('') || '<tr><td colspan="4" class="empty-inline">暂无邀请记录。</td></tr>'}</tbody></table></div></section>` : ''}<section class="panel form-panel account-password"><h2>修改登录密码</h2><p>修改后其他已登录设备会退出，请妥善保存新密码。</p><form id="password-form"><label>当前密码<input type="password" name="currentPassword" autocomplete="current-password" maxlength="128" required></label><div class="form-grid"><label>新密码<input type="password" name="newPassword" autocomplete="new-password" minlength="10" maxlength="128" required></label><label>确认新密码<input type="password" name="confirmPassword" autocomplete="new-password" minlength="10" maxlength="128" required></label></div><button type="submit" class="btn">更新密码</button><div id="password-error" class="inline-error" role="alert"></div></form></section>`;
}
function clearWecomPanel() {
  policyPanel?.remove();
  policyPanel = null;
  wecomPanel?.remove();
  wecomPanel = null;
}
function attachWecomPanel() {
  const anchor = $('#view-content .account-password');
  if (!anchor || state.view !== 'account' || authState.user?.role !== 'parent') return;
  if (wecomPanel) { anchor.before(wecomPanel); return; }
  const panel = document.createElement('section');
  wecomPanel = panel;
  panel.className = 'panel form-panel account-panel wecom-panel';
  panel.setAttribute('aria-label', '营业日报');
  anchor.before(panel);
  const current = () => wecomPanel === panel && state.view === 'account' && authState.user?.role === 'parent';
  import('/wecom-daily.js').then(module => {
    if (current()) return module.mountWecomDaily(panel, (path, method, body) => api(path, method, body, ''), current);
  }).catch(() => {
    if (current()) {
      panel.textContent = '营业日报设置暂时无法加载。';
      const retry = document.createElement('button');
      retry.className = 'btn small';
      retry.textContent = '重试';
      retry.onclick = () => { clearWecomPanel(); attachWecomPanel(); };
      panel.append(retry);
    }
  });
}
function attachPolicyPanel() {
  const anchor = $('#view-content .account-summary');
  if (!anchor || state.view !== 'account' || authState.user?.role !== 'parent') return;
  if (policyPanel) { anchor.after(policyPanel); return; }
  const panel = document.createElement('section');
  policyPanel = panel;
  panel.className = 'panel form-panel account-panel policy-inbox';
  panel.setAttribute('aria-label','政策与系统更新');
  panel.textContent = '正在读取政策与系统更新…';
  anchor.after(panel);
  const current = () => policyPanel === panel && state.view === 'account' && authState.user?.role === 'parent';
  import('/policy-inbox.js').then(module => {
    if (current()) return module.mountPolicyInbox(panel, (path,method,body) => api(path,method,body,''), current);
  }).catch(() => {
    if (!current()) return;
    panel.textContent = '政策通知读取失败。';
    const retry = document.createElement('button');
    retry.className = 'btn small'; retry.textContent = '重试';
    retry.onclick = () => { panel.remove(); policyPanel = null; attachPolicyPanel(); };
    panel.append(retry);
  });
}
function bindAccountEvents() {
  attachWecomPanel();
  attachPolicyPanel();
  $('#invite-form')?.addEventListener('submit', async event => { event.preventDefault(); const form = event.currentTarget, button = $('button[type=submit]', form), error = $('#invite-error'); button.disabled = true; error.textContent = ''; try { latestInvitation = await api('/api/account/invitations', 'POST', Object.fromEntries(new FormData(form))); await loadAccount(); toast('邀请链接已生成。'); } catch (problem) { error.textContent = problem.message; } finally { button.disabled = false; } });
  $('#password-form')?.addEventListener('submit', async event => { event.preventDefault(); const form = event.currentTarget, values = Object.fromEntries(new FormData(form)), error = $('#password-error'), button = $('button[type=submit]', form); error.textContent = ''; if (values.newPassword !== values.confirmPassword) { error.textContent = '两次输入的新密码不一致。'; return; } delete values.confirmPassword; button.disabled = true; try { await api('/api/auth/password', 'POST', values); form.reset(); toast('密码已更新，其他设备需重新登录。'); } catch (problem) { error.textContent = problem.message; } finally { button.disabled = false; } });
  for (const button of $$('[data-account-action]')) button.addEventListener('click', async () => { await busy(button, async () => { const action = button.dataset.accountAction; if (action === 'refresh') { await loadShops(); await loadAccount(); } else if (action === 'revoke-invite') { await api(`/api/account/invitations/${encodeURIComponent(button.dataset.id)}`, 'DELETE'); if (latestInvitation?.invitation?.id === button.dataset.id) latestInvitation = null; await loadAccount(); toast('邀请已撤销。'); } else if (action === 'copy-invite' && latestInvitation) { try { await navigator.clipboard.writeText(latestInvitation.inviteUrl); toast('邀请链接已复制。'); } catch { $('#invite-link').focus(); $('#invite-link').select(); toast('请复制已选中的邀请链接。'); } } }); });
}
$('#logout-btn').addEventListener('click', async event => { await busy(event.currentTarget, async () => { await api('/api/auth/logout', 'POST', {}); endSession('已退出登录。'); }); });
window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
async function init() {
  paintIcons(); readInvitationToken();
  try {
    authState = await api('/api/auth/state');
    if (invitationToken) { try { invitationInfo = await api(`/api/auth/invitation?${new URLSearchParams({ token: invitationToken })}`); } catch (error) { invitationError = error.message; } renderAuth(); return; }
    if (authState.user) await enterWorkspace(authState.user); else renderAuth();
  } catch (error) { $('#auth-screen').innerHTML = `<div class="auth-unavailable"><h1>暂时无法连接账本</h1><p>${esc(error.message)}</p><p>请确认网站服务正在运行。</p><button class="btn primary" id="retry-auth">重新连接</button></div>`; $('#retry-auth').addEventListener('click', () => location.reload()); }
}
async function loadWorkspace() {
  paintIcons();
  const preferred = savedReportPeriod();
  setReportPeriod(preferred || currentMonthPeriod());
  try {
    await refreshState({ render: false });
    if (!Array.isArray(state.data.shops)) await loadShops().catch(() => {});
    if (!preferred && state.data.mode === 'demo' && state.data.lastSync?.from && state.data.lastSync?.to) setReportPeriod(state.data.lastSync);
    const view = location.hash.slice(1);
    if (viewMeta[view]) state.view = view;
    await setView(state.view);
  } catch (error) {
    if(authState.user && (state.view==='pricing'||location.hash==='#pricing')){await setView('pricing');return;}
    showError(`无法连接账本服务：${error.message}`);
    $('#view-content').innerHTML = `<section class="empty-state"><div class="empty-visual">${icon('alert')}</div><h2>网站服务暂时不可用</h2><p>请确认网站账本服务仍在运行，然后刷新此页面。</p><button class="btn primary" id="retry-load">重新连接</button></section>`;
    $('#retry-load').addEventListener('click', () => location.reload());
  }
}
init();
