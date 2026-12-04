import {join} from 'node:path';
import {Worker, isMainThread, parentPort, workerData} from 'node:worker_threads';
import {Store} from './store.mjs';
import {buildReport} from './accounting.mjs';
import {sellerMarket} from './shop-market.mjs';
import {yuanReportInput} from './report-currency.mjs';

const currency = new Intl.NumberFormat('zh-CN', {minimumFractionDigits:2, maximumFractionDigits:2});
const price = value => Number.isFinite(value) ? '¥' + currency.format(value) : '待核';
const moneySum = values => {
  const known = values.filter(Number.isFinite);
  return known.length ? Number(known.reduce((sum, value) => sum + BigInt(Math.round(value * 100)), 0n)) / 100 : null;
};

function coverage(store, platform, date, zone) {
  const intersects = range => range.from <= date && range.to >= date;
  const first=platform==='ozon'&&zone==='Asia/Shanghai'?new Date(Date.parse(date)-86400000).toISOString().slice(0,10):date;
  const financeSynced = store.get('automaticFinanceCoverage', []).some(intersects) ||
    Boolean(store.db.prepare('SELECT 1 FROM raw_sync WHERE date_from<=? AND date_to>=? LIMIT 1').get(date,date));
  const orderSegments = [...store.get('automaticOrderCoverage', []), ...store.db.prepare(
    'SELECT coverage FROM order_sync WHERE date_from<=? AND date_to>=?').all(date,first).flatMap(row => JSON.parse(row.coverage).segments || [])];
  const schemas = platform === 'ozon' ? ['FBO','FBS'] : [platform === 'wb' ? 'WB' : 'YANDEX'];
  return {
    ordersComplete: schemas.every(schema => [first,date].every(day=>orderSegments.some(segment => segment.complete && segment.deliverySchema === schema && segment.from<=day&&segment.to>=day))),
    financeComplete: financeSynced && store.get('financeSource')?.complete !== false,
  };
}

function readShopDay(dataDir, {id,platform}, date) {
  if (!/^[A-Za-z0-9_-]+$/.test(id) || !['ozon','wb','yandex'].includes(platform)) throw new Error('日报店铺无效。');
  const store = new Store(id === 'default' ? dataDir : join(dataDir,'shops',id), {readOnly:true});
  let evidence, input;
  try {
    store.db.exec('BEGIN');
    const settings=store.get('settings',{}),zone=platform==='ozon'?settings.orderTimeZone??'Europe/Moscow':'Europe/Moscow';
    evidence = coverage(store, platform, date,zone);
    const {entries}=store.accountingEntries('live');
    input = {platform, from:date, to:date, dateBasis:'order', entries, orders:store.accountingOrders('live',entries),
      costs:store.costs('live'), settings,orderTimeZone:zone,
      orderFinanceSnapshots:platform === 'yandex' ? store.orderFinanceSnapshots('live') : []};
    store.db.exec('COMMIT');
  } finally { store.close(); }
  // The order estimate uses prior orders and fees as samples, even for a one-day report.
  const native=sellerMarket(platform,input.settings)==='cn';
  const report=buildReport(native?yuanReportInput(input):input);
  const day = report.trend.find(row => row.date === date);
  const estimate = platform === 'yandex' ? day?.operatingEstimate : day?.estimate;
  const amounts = platform === 'yandex' ? estimate?.available : (estimate?.available ?? day);
  const orderCount = platform === 'yandex' ? report.orderSales.effectiveOrderCount : report.summary.orderCount;
  const verifiedEmpty = !day && evidence.ordersComplete && evidence.financeComplete;
  const missingSkus = new Set(report.orders.flatMap(order => [...(order.missingCostSkus || []), ...(order.estimate?.missingCostSkus || [])]));
  const pendingEstimates = report.orders.filter(order => !order.cancelledOrder && (order.saleAccrualState ? ['no_entries','fees_only','partial_sale'].includes(order.saleAccrualState) : !order.entries?.length) && order.estimate?.available).map(order => order.estimate);
  const orderAmounts=report.profitBridge?.total??estimate?.orderOnly;
  const sharedExpenses=report.profitBridge?.storeNetExpenseCny??estimate?.orderOnly?.storeNetExpenseCny;
  return {
    ...evidence,orderTimeZone:report.orderTimeZone, orderCount, pendingCount:report.summary.notAccruedCount, estimatedCount:estimate?.estimatedOrderCount || 0,
    cancelledBeforeShipmentCount:report.summary.cancelledBeforeShipmentCount || 0,
    excludedCancelledCount:report.summary.excludedCancelledCount || 0,
    restockCreditsCny:moneySum(report.orders.flatMap(order=>(order.restockCredits||[]).map(credit=>native?credit.amountRub:credit.amountRub/(input.settings.rubPerCny??10)))), 
    salesCny:platform==='ozon'||platform==='yandex' ? report.orderSales?.sellerAmountCny ?? (verifiedEmpty?0:null) : orderAmounts?.salesCny ?? amounts?.salesCny ?? (verifiedEmpty ? 0 : null),
    missingSellerCount:report.orderSales?.missingSellerCount??0,
    profitCny:(orderAmounts?orderAmounts.profitCny:amounts?.profitCny) ?? (verifiedEmpty ? 0 : null),
    formulaIncomeCny:orderAmounts?.salesCny ?? (verifiedEmpty?0:null),
    nonProductExpensesCny:orderAmounts?.nonProductExpensesCny ?? (verifiedEmpty?0:null),
    productCostCny:orderAmounts?.knownCostCny ?? (verifiedEmpty?0:null),
    sharedExpensesCny:sharedExpenses??null,
    splitSalesCovered:Boolean(report.profitBridge),
    bookedSalesCny:day?.orderAmounts?.bookedSalesCny??null,estimatedAdditionalSalesCny:day?.orderAmounts?.estimatedAdditionalSalesCny??null,
    unmodeledSalesCny:report.profitBridge?.unmodeledSalesCny??null,
    partialFeeOrderCount:report.profitBridge?.partialFeeOrderCount??estimate?.orderOnly?.partialFeeOrderCount??0,
    pricedUnmodeledOrderCount:report.profitBridge?.pricedUnmodeledOrderCount??0,unpricedUnmodeledOrderCount:report.profitBridge?.unpricedUnmodeledOrderCount??0,
    pendingEstimableCount:pendingEstimates.length,
    pendingSalesCny:moneySum(pendingEstimates.map(order => order.salesCny)),
    pendingProfitCny:moneySum(pendingEstimates.map(order => order.profitCny)),
    missingCostSkuCount:platform === 'yandex' ? (estimate?.missingCostSkuCount || 0) : missingSkus.size,
    unavailableCount:report.profitBridge?.missingOrderCount ?? estimate?.unavailableOrderCount ?? day?.orderProfitBreakdown?.unmatchedOrderCount ??
      (Number.isFinite(amounts?.profitCny) ? 0 : orderCount),
    unknownStoreFees:estimate?.unknownStoreFeeCount || 0,
  };
}

function dailySummary(date, shops) {
  const count = key => shops.reduce((sum, row) => sum + row[key], 0);
  const orderCount = count('orderCount'), pendingCount = count('pendingCount'), unavailable = count('unavailableCount');
  const salesCny = moneySum(shops.map(row => row.salesCny)), profitCny = moneySum(shops.map(row => row.profitCny));
  const orderGaps = shops.filter(row => !row.ordersComplete).length, financeGaps = shops.filter(row => !row.financeComplete).length;
  const missingCosts = count('missingCostSkuCount'), unknownFees = count('unknownStoreFees');
  const partialFees=shops.reduce((sum,row)=>sum+(row.partialFeeOrderCount||0),0);
  const partial = !shops.length || partialFees>0 || unavailable > 0 || unknownFees > 0 || missingCosts > 0 || orderGaps > 0 || financeGaps > 0;
  const priced=count('pricedUnmodeledOrderCount'),unpriced=count('unpricedUnmodeledOrderCount'),missingRevenue=priced+unpriced>0;
  const bookedSalesCny=moneySum(shops.map(row=>row.bookedSalesCny)),estimatedAdditionalSalesCny=moneySum(shops.map(row=>row.estimatedAdditionalSalesCny));
  const formulaIncomeCny=moneySum(shops.map(row=>row.formulaIncomeCny));
  const nonProductExpensesCny=moneySum(shops.map(row=>row.nonProductExpensesCny));
  const productCostCny=moneySum(shops.map(row=>row.productCostCny));
  const unmodeledSalesCny=moneySum(shops.map(row=>row.unmodeledSalesCny));
  const cancelledBeforeShipmentCount=count('cancelledBeforeShipmentCount');
  const lines = [
    '每日营业简报 · ' + date,
    `${shops.some(s=>s.orderTimeZone==='Asia/Shanghai')?(shops.every(s=>s.orderTimeZone==='Asia/Shanghai')?'按北京时间下单日':'按各店下单时区（北京、莫斯科）'):'按莫斯科下单日'} · ${shops.length} 家店铺 · 人民币`,
    `未取消订单数　${orderCount} 单（暂入账 ${pendingCount} 单）`,
    `预计销售额　${price(salesCny)}`,
    missingRevenue?`完整订单利润　待核（已知收支小计 ${price(profitCny)}）`:`订单预计利润　${price(profitCny)}`,
  ];
  const withSplit=shops.filter(row=>row.splitSalesCovered);
  if(formulaIncomeCny!==null&&nonProductExpensesCny!==null&&productCostCny!==null){
    lines.push(`计入利润的订单收入 ${price(formulaIncomeCny)}，订单支出（不含产品成本）${price(nonProductExpensesCny)}，产品成本 ${price(productCostCny)}。`);
  }
  if(withSplit.length&&(bookedSalesCny!==null||estimatedAdditionalSalesCny!==null)){
    lines.push(`已入账销售 ${price(bookedSalesCny)}，已纳入利润的补估销售 ${price(estimatedAdditionalSalesCny)}${withSplit.length<shops.length?'（仅涵盖 Ozon 和 WB 店铺）':''}。`);
  }
  if(priced)lines.push(`${priced} 单费用待核，尚未纳入利润的已知订单价 ${price(unmodeledSalesCny)}。`);
  if(unpriced)lines.push(`${unpriced} 单尚无可核验的剩余销售额，利润待核。`);
  if(partialFees)lines.push(`${partialFees} 单已计订单收入、已知支出和已填产品成本，仍有平台费用待补。`);
  if (count('excludedCancelledCount')) lines.push(`另有已取消订单 ${count('excludedCancelledCount')} 单，其中发货前取消 ${cancelledBeforeShipmentCount} 单。`);
  const restockCny=moneySum(shops.map(row=>row.restockCreditsCny));
  if (restockCny>0) lines.push(`官方仓可售退回已冲回货物成本 ${price(restockCny)}。`);
  if (!shops.length) lines.push('此父账号当前没有可汇总的店铺。');
  else {
    if(count('missingSellerCount'))lines.push(`有效订单中有 ${count('missingSellerCount')} 单的卖家成交额待核，销售额只汇总已知部分。`);
    if (count('pendingEstimableCount')) {
      const pendingSales = moneySum(shops.map(row => row.pendingSalesCny));
      const pendingProfit = moneySum(shops.map(row => row.pendingProfitCny));
      lines.push(`其中暂入账可估 ${count('pendingEstimableCount')} 单：按单折算销售额 ${price(pendingSales)}，利润 ${price(pendingProfit)}。`);
    }
    const sharedExpenses=moneySum(shops.map(row=>row.sharedExpensesCny));
    if(Number.isFinite(sharedExpenses)) lines.push(`店铺公共净费用　${price(sharedExpenses)}（另列）`);
    if (count('estimatedCount')) lines.push(`${count('estimatedCount')} 单采用订单预估，后续入账或退款可能调整金额。`);
    if (unavailable) lines.push(`${unavailable} 单未完整核算（含取消、退货或资料不足），已知费用按账本口径计入。`);
    if (missingCosts) lines.push(`${missingCosts} 个店铺 SKU 缺成本，缺项暂按 0 计算。`);
    if (orderGaps || financeGaps) lines.push(`同步覆盖待补：订单 ${orderGaps} 家，财务 ${financeGaps} 家。汇总仅含已同步记录。`);
    if (unknownFees) lines.push(`${unknownFees} 项店铺费用待核。`);
  }
  return {date, text:lines.join('\n'), shopCount:shops.length, orderCount, pendingCount, salesCny, profitCny,formulaIncomeCny,nonProductExpensesCny,productCostCny,partialFeeOrderCount:partialFees,
    completeOrderProfitCny:partial?null:profitCny,bookedSalesCny,estimatedAdditionalSalesCny,pricedUnmodeledOrderCount:priced,unpricedUnmodeledOrderCount:unpriced,unmodeledSalesCny,partial};
}

// One reporting worker at a time keeps daily rollups from competing with order synchronization.
let queue = Promise.resolve();
const inFlight = new Map();
export async function buildOwnerDailyReport({dataDir, date, shops}) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0,10) !== date) throw new Error('日报日期无效。');
  const scope = [...new Map(shops.map(({id,platform}) => [id,{id,platform}])).values()].sort((a,b) => a.id.localeCompare(b.id));
  if (!scope.length) return dailySummary(date,[]);
  const key = JSON.stringify([dataDir,date,scope]);
  if (inFlight.has(key)) return inFlight.get(key);
  const job = queue.then(() => new Promise((resolve,reject) => {
    const worker = new Worker(new URL(import.meta.url), {workerData:{dailyReport:true,dataDir,date,shops:scope},execArgv:[]});
    let result;
    worker.once('message', message => { result = message; });
    worker.once('error', reject);
    worker.once('exit', code => code === 0 && result ? resolve(result) : reject(new Error('生成营业日报失败。')));
  }));
  inFlight.set(key,job);
  queue = job.catch(() => {});
  try { return await job; } finally { inFlight.delete(key); }
}

if (!isMainThread && workerData?.dailyReport === true) {
  const {dataDir,date,shops} = workerData;
  parentPort.postMessage(dailySummary(date, shops.map(shop => readShopDay(dataDir,shop,date))));
}
