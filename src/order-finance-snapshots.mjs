const failure = message => new Error('订单经营快照校验失败：' + message + '。原账本已保留。');
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const identifier = value => typeof value === 'string' && /^[1-9][0-9]*$/.test(value) && Number.isSafeInteger(Number(value));
const date = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value + 'T00:00:00Z').toISOString().slice(0, 10) === value;
const text = (value, max) => typeof value === 'string' && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);
const count = value => Number.isSafeInteger(value) && value >= 0;
const amount = (value, signed = false) => typeof value === 'string' && (signed ? /^-?\d{1,18}\.\d{2}$/ : /^\d{1,18}\.\d{2}$/).test(value) && BigInt(value.replace('-', '').replace('.', '')) <= BigInt(Number.MAX_SAFE_INTEGER);
const canonical = value => JSON.stringify(value, (_key, item) => plain(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
const moneyFields = ['cashRevenue', 'refunds', 'creditedPoints', 'pendingPoints'];

function monetaryFields(value) {
  for (const field of moneyFields) if (!amount(value[field], field === 'refunds') || field === 'refunds' && Number(value[field]) > 0) throw failure('金额或退款符号无效');
  if (!count(value.unknownDateCount) || !count(value.unknownPointsCount)) throw failure('未知日期或积分数量无效');
  return Object.fromEntries([...moneyFields, 'unknownDateCount', 'unknownPointsCount'].map(field => [field, value[field]]));
}

function quotedOrderSales(value) {
  // Older observations did not retain the quotation. Missing must remain
  // unknown, rather than silently reconstructed from cash or point balances.
  const orderSales = value.orderSales ?? null, orderSalesSource = value.orderSalesSource ?? null;
  if (orderSales === null ? orderSalesSource !== null : !amount(orderSales) || orderSalesSource !== 'yandex.united-orders.sumBillingPriceOfItems') throw failure('订单商品金额或来源无效');
  return { orderSales, orderSalesSource };
}

function sourceMoney(value){
  if(!plain(value)||value.originalCurrency!=='CNY'||!amount(value.originalAmount,true)||
      !Number.isFinite(value.rubPerCny)||value.rubPerCny<=0||value.rubPerCny>100000||!['default','configured'].includes(value.fxSource))throw failure('原币金额或折算汇率无效');
  return {originalCurrency:'CNY',originalAmount:value.originalAmount,rubPerCny:value.rubPerCny,fxSource:value.fxSource};
}

export function validateOrderFinanceSnapshots(snapshots, { platform, businessId, campaignId, from, to } = {}) {
  if (snapshots === undefined) return [];
  if (!Array.isArray(snapshots) || snapshots.length > 100000 || snapshots.length && platform !== 'yandex') throw failure('平台或快照列表无效');
  const result = new Map();
  for (const value of snapshots) {
    if (!plain(value) || value.schemaVersion !== 1 || value.platform !== 'yandex' || value.source !== 'yandex-united-orders-v1' || value.scope !== 'activity-filtered-order-snapshot' || value.currency !== 'RUB' || value.coverageComplete !== false || value.profit !== null) throw failure('版本、来源或币种无效');
    if (!identifier(value.businessId) || !identifier(value.campaignId) || value.businessId !== String(businessId) || value.campaignId !== String(campaignId) || !identifier(value.postingNumber)) throw failure('店铺或订单归属不匹配');
    if (value.sourceFrom !== from || value.sourceTo !== to || !date(from) || !date(to) || from > to || !date(value.orderDate) || !text(value.orderStatus, 100)) throw failure('来源期间或下单日期无效');
    if (typeof value.observedAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value.observedAt) || !Number.isFinite(Date.parse(value.observedAt))) throw failure('观察时间无效');
    if (value.netServiceFees !== null && !amount(value.netServiceFees, true)) throw failure('累计净服务费无效');
    if (!Array.isArray(value.items) || value.items.length > 10000 || !Array.isArray(value.serviceComponents) || value.serviceComponents.length > 2000) throw failure('商品或服务分项无效');
    const itemIds = new Set();
    const items = value.items.map(item => {
      if (!plain(item) || !text(item.sku, 200) || !item.sku || !text(item.offerId, 200) || !text(item.name, 2000)) throw failure('商品标识或名称无效');
      if (itemIds.has(item.sku)) throw failure('同一来源商品重复，必须在来源解析时去重');
      itemIds.add(item.sku);
      if (item.quantity === null ? item.quantitySource !== null : !count(item.quantity) || item.quantitySource !== 'finance') throw failure('商品数量或数量来源无效');
      return { sku: item.sku, offerId: item.offerId, name: item.name, quantity: item.quantity, quantitySource: item.quantitySource, ...monetaryFields(item) };
    });
    const componentIds = new Set();
    const serviceComponents = value.serviceComponents.map(item => {
      if (!plain(item) || !text(item.key, 200) || !item.key || !text(item.label, 500) || !['commission', 'logistics', 'advertising', 'other'].includes(item.category) || !amount(item.amount, true) || componentIds.has(item.key)) throw failure('服务分项标识、金额或分类无效');
      componentIds.add(item.key); return { key: item.key, label: item.label, category: item.category, amount: item.amount,...(item.originalCurrency?sourceMoney(item):{}) };
    });
    const snapshot = { schemaVersion: 1, platform: 'yandex', source: value.source, scope: value.scope, businessId: value.businessId, campaignId: value.campaignId, postingNumber: value.postingNumber, orderDate: value.orderDate, orderStatus: value.orderStatus, sourceFrom: from, sourceTo: to, observedAt: new Date(value.observedAt).toISOString(), currency: 'RUB', ...monetaryFields(value), ...quotedOrderSales(value), netServiceFees: value.netServiceFees, serviceComponents, items, coverageComplete: false, profit: null };
    for(const field of ['orderSalesMoney','netServiceMoney'])if(value[field])snapshot[field]=sourceMoney(value[field]);
    if(value.sourcePayments!==undefined){
      if(!Array.isArray(value.sourcePayments)||value.sourcePayments.length>100000)throw failure('原币付款明细无效');
      snapshot.sourcePayments=value.sourcePayments.map(p=>{
        if(!plain(p)||!text(p.field,100)||!text(p.sku,200)||p.date!==null&&!date(p.date)||!amount(p.amount,true))throw failure('原币付款字段、日期或金额无效');
        return {field:p.field,sku:p.sku,date:p.date,amount:p.amount,...sourceMoney(p)};
      });
    }
    if (result.has(snapshot.postingNumber) && canonical(result.get(snapshot.postingNumber)) !== canonical(snapshot)) throw failure('同一订单出现冲突快照');
    result.set(snapshot.postingNumber, snapshot);
  }
  return [...result.values()];
}

// Each source report is an activity-filtered observation, not an increment.
// Preserve exact windows. Consumers must select a covering fragment, never sum
// overlapping fragments or mix snapshot totals into dated accounting entries.
export function mergeOrderFinanceSnapshots(existing, incoming, { businessId, campaignId, replaceRanges = [] } = {}) {
  const old = new Map(existing.map(value => [value.postingNumber, value])), changed = new Map(), working = new Map(old);
  for(const previous of existing){
    if(previous.businessId!==String(businessId)||previous.campaignId!==String(campaignId)||!Array.isArray(previous.sourceSnapshots))continue;
    const retained=previous.sourceSnapshots.filter(item=>!replaceRanges.some(range=>range.from===item.sourceFrom&&range.to===item.sourceTo));
    if(retained.length!==previous.sourceSnapshots.length){const next={...previous,sourceSnapshots:retained};working.set(previous.postingNumber,next);changed.set(previous.postingNumber,next);}
  }
  for (const snapshot of incoming) {
    const previous = working.get(snapshot.postingNumber);
    if (previous && (previous.schemaVersion !== 1 || previous.platform !== 'yandex' || previous.businessId !== String(businessId) || previous.campaignId !== String(campaignId) || !Array.isArray(previous.sourceSnapshots))) throw failure('已存快照归属或结构无效');
    const fragments = (previous?.sourceSnapshots || []).filter(item => !(item.sourceFrom === snapshot.sourceFrom && item.sourceTo === snapshot.sourceTo));
    fragments.push(snapshot);
    fragments.sort((a, b) => a.sourceFrom.localeCompare(b.sourceFrom) || a.sourceTo.localeCompare(b.sourceTo));
    const next = { schemaVersion: 1, platform: 'yandex', businessId: snapshot.businessId, campaignId: snapshot.campaignId, postingNumber: snapshot.postingNumber, sourceSnapshots: fragments };
    working.set(snapshot.postingNumber,next);
    if (canonical(old.get(snapshot.postingNumber)) !== canonical(next)) changed.set(snapshot.postingNumber, next);else changed.delete(snapshot.postingNumber);
  }
  return [...changed.values()];
}
