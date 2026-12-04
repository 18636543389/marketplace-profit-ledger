const HOST = 'https://seller-analytics-api.wildberries.ru';
const ENDPOINT = '/api/analytics/v1/order-feed';
const SOURCE = 'wb.analytics.order-feed';
const DAY = 86_400_000;
const SOURCE_STATES = new Map([['created', 'ordered'], ['buyout', 'delivered'], ['cancel', 'cancelled'], ['return', 'returned'], ['returnDefective', 'returned']]);
const dayOf = ms => new Date(ms + 10_800_000).toISOString().slice(0, 10);
const fail = (message, code = 'SCHEMA_ERROR') => Object.assign(new Error(message), { code });
const validDay = value => typeof value === 'string' && /^\d{4}-\d\d-\d\d$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString().startsWith(value);
function instant(value) {
  if (typeof value !== 'string' || !validDay(value.slice(0, 10)) ||
      !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:0\d|1[0-4]):[0-5]\d)$/.test(value)) return NaN;
  return Date.parse(value);
}
function feedOrder(row, currency, warnings) {
  const created = instant(row?.createdAt), updated = instant(row?.updatedAt), postingNumber = row?.srid;
  if (!Number.isFinite(created) || !Number.isFinite(updated) || updated < created || typeof postingNumber !== 'string' ||
      !postingNumber.trim() || !SOURCE_STATES.has(row.status) || typeof row.isMp !== 'boolean' || !Number.isSafeInteger(row.nmId) || row.nmId <= 0) {
    throw fail('WB 订单流中有订单编号、时间、SKU、仓型或状态无法确认，该行未同步。');
  }
  const product = { sku: String(row.nmId), offerId: '', name: '', quantity: 1 };
  if (['RUB','CNY'].includes(currency) && typeof row.sellerPrice === 'number' && row.sellerPrice >= 0 && /^\d{1,12}(?:\.\d{1,2})?$/.test(String(row.sellerPrice))) {
    if(currency==='CNY'){
      product.wbFeedPrice={currency,amount:row.sellerPrice.toFixed(2)};
    }else{
      product.orderSales = row.sellerPrice.toFixed(2);
      product.orderSalesSource = 'wb.analytics.sellerPrice';
      product.currency = currency;
    }
  } else warnings.add('部分 WB 订单流缺少可核算的人民币或卢布卖家折后价，仅保存订单资料。');
  return { postingNumber: postingNumber.trim(), orderAt: new Date(created).toISOString(), orderDate: dayOf(created),
    orderDateSource: 'wb.analytics.createdAt', statusUpdatedAt: new Date(updated).toISOString(),
    wbStatus: row.status, status: SOURCE_STATES.get(row.status), warehouseType: row.isMp ? 'seller' : 'wb',
    deliverySchema: row.isMp ? 'WB-MP' : 'FBW', products: [product] };
}

export async function fetchWbOrderFeed({ from, to, statusSince = '', now = Date.now, request, onProgress = () => {},
  limit = 10000, checkpointStore = null, tokenHash = '', intervalMs = 60000 }) {
  if (!validDay(from) || !validDay(to) || from > to || !Number.isInteger(limit) || limit < 1 || limit > 10000) throw fail('WB 订单流查询日期或分页数量无效。', 'INVALID_RANGE');
  const current = now(), today = dayOf(current), earliest = dayOf(current - 30 * DAY);
  const visibleTo = to > today ? today : to;
  const statusStart = statusSince ? (validDay(statusSince) ? Date.parse(statusSince + 'T00:00:00+03:00') : instant(statusSince)) : Date.parse(from + 'T00:00:00+03:00');
  if (!Number.isFinite(statusStart) || (statusSince && statusStart > current)) throw fail('WB 状态起始时间必须为有效日期或带时区的时间。', 'INVALID_RANGE');
  const startMs = Math.max(Date.parse(earliest + 'T00:00:00+03:00'), statusStart);
  const warnings = new Set(['WB 订单流按状态变更时间查询，订单按莫斯科下单日期展示。卖家折后价用于订单估算。']);
  const segments = [], rawResponses = [];
  const result = (orders, extra = {}) => ({ orders: [...orders.values()], complete: false, warnings: [...warnings],
    coverage: { from, to, timeZone: 'Europe/Moscow', segments }, rawResponses, ...extra });
  const skipped = (start, end, errorCode) => segments.push({ from: start, to: end, source: SOURCE, deliverySchema: 'WB', skipped: true, complete: false, sourceComplete: false, errorCode, pages: 0, count: 0 });
  if (from < earliest) {
    warnings.add('WB 订单流只提供最近 31 天的状态变更；早期订单仅在近期更新时可见。');
  }
  if (to > today) skipped(from > today ? from : new Date(Date.parse(today) + DAY).toISOString().slice(0, 10), to, 'FUTURE_DATE');
  if (from > visibleTo) return result(new Map());

  const key = 'wbOrderFeedCheckpoint';
  const saved = tokenHash ? checkpointStore?.get(key, null) : null;
  const resumable = saved?.tokenHash === tokenHash && saved.from === from && saved.to === to &&
    saved.statusSince === statusSince && instant(saved.period?.start) >= Date.parse(earliest + 'T00:00:00+03:00') &&
    saved.limit === limit && saved.version === 1 &&
    Number.isSafeInteger(saved.offset) && saved.offset > 0 && Number.isFinite(instant(saved.snapshotTime)) &&
    Array.isArray(saved.orders) && Array.isArray(saved.seen) && Array.isArray(saved.warnings);
  const stage = resumable ? { ...saved } : { version: 1, tokenHash, from, to, statusSince, limit,
    period: { start: new Date(startMs).toISOString(), end: new Date(current).toISOString() },
    snapshotTime: '', offset: 0, pages: 0, rejected: 0, seen: [], orders: [], warnings: [], retryAt: null };
  const orders = new Map(stage.orders.map(order => [order.postingNumber, order]));
  const seen = new Set(stage.seen);
  for (const message of stage.warnings) warnings.add(message);
  const persist = value => { if (tokenHash && checkpointStore) checkpointStore.set(key, value); };
  const saveProgress = retryAt => {
    if(tokenHash && checkpointStore)persist({ ...stage, seen: [...seen], orders: [...orders.values()], warnings: [...warnings], retryAt });
  };
  let complete = false, errorCode = '', retry = {};
  try {
    if (resumable && Date.parse(stage.retryAt) > current) throw Object.assign(fail('WB 订单流分页仍在平台冷却期间。', 'RATE_LIMIT'), { retryAt: stage.retryAt });
    while (stage.pages < 1000) {
      const page = stage.pages + 1;
      const pagination = { limit, offset: stage.offset };
      if (stage.offset) pagination.snapshotTime = stage.snapshotTime;
      const progress = { from, to: visibleTo, stage: 'orders', deliverySchema: 'WB', page };
      onProgress({ ...progress, message: '正在读取 WB 实时订单流第 ' + page + ' 页…' });
      const response = await request(HOST, ENDPOINT, { body: { selectedPeriod: stage.period, pagination },
        interval: intervalMs, permission: 'Analytics', onWait: ms => onProgress({ ...progress, message: 'WB 订单流将在 ' + Math.ceil(ms / 1000) + ' 秒后读取下一页。' }) });
      const data = response?.data?.data;
      if (!Array.isArray(data?.orders) || data.orders.length > limit || !Number.isFinite(instant(data.snapshotTime)) || !data.currency) throw fail('WB 订单流响应缺少订单、快照时间或币种。');
      if (stage.snapshotTime && stage.snapshotTime !== data.snapshotTime) throw fail('WB 订单流分页快照已变化，已保留上一个快照确认的订单。', 'PAGINATION_ERROR');
      stage.snapshotTime = data.snapshotTime;
      const duplicates = new Set(), nextIds = new Set();
      for (const row of data.orders) {
        const id = typeof row?.srid === 'string' ? row.srid.trim() : '';
        if (id && (seen.has(id) || nextIds.has(id))) duplicates.add(id);
        if (id) nextIds.add(id);
      }
      if (duplicates.size) throw fail('WB 订单流快照出现重复的订单编号，已保留此前确认的分页。', 'PAGINATION_ERROR');
      for (const id of nextIds) seen.add(id);
      for (const row of data.orders) {
        try {
          const order = feedOrder(row, data.currency, warnings);
          if (order.statusUpdatedAt < stage.period.start || order.statusUpdatedAt > stage.period.end) throw fail('WB 订单流中有状态时间超出请求范围的记录，已跳过该行。');
          if (order.orderDate >= from && order.orderDate <= visibleTo) orders.set(order.postingNumber, order);
        } catch (error) { stage.rejected++; warnings.add(error.message); }
      }
      rawResponses.push({ endpoint: ENDPOINT, page, snapshotTime: stage.snapshotTime, offset: stage.offset, rowCount: data.orders.length, status: response.status });
      stage.pages++;
      stage.offset += data.orders.length;
      if (data.orders.length < limit) { complete = true; persist(null); break; }
      saveProgress(null);
    }
    if (!complete) throw fail('WB 订单流已到分页上限，已保存读取的订单。', 'PAGINATION_ERROR');
  } catch (error) {
    errorCode = error.code || 'WB_ERROR';
    if (errorCode === 'RATE_LIMIT' && Number.isFinite(Date.parse(error.retryAt))) {
      retry = { retryAt: error.retryAt, retryAfterSeconds: Math.max(1, Math.ceil((Date.parse(error.retryAt) - now()) / 1000)) };
    }
    if (stage.offset && errorCode === 'RATE_LIMIT') {
      if (!resumable || stage.retryAt !== (retry.retryAt || null) || stage.offset !== saved.offset) {
        saveProgress(retry.retryAt || null);
      }
    } else if (stage.offset || resumable) persist(null);
    const progress = stage.pages?'WB 订单流已读取 '+stage.pages+' 页。':'WB 订单流尚未返回第一页。';
    warnings.add(progress + (retry.retryAt?'等待平台配额恢复。':error.message));
  }
  if (stage.rejected && !errorCode) errorCode = 'SCHEMA_ERROR';
  segments.push({ from, to: visibleTo, statusFrom: stage.period.start, statusTo: stage.period.end, deliverySchema: 'WB', source: SOURCE, complete: false,
    sourceComplete: complete && !stage.rejected, pages: stage.pages, count: orders.size, missingDateCount: stage.rejected,
    ...(errorCode ? { errorCode } : {}), ...retry });
  const statusThrough = complete && !stage.rejected ? new Date(Math.min(instant(stage.snapshotTime), Date.parse(stage.period.end))).toISOString() : null;
  return result(orders, { ...retry, statusThrough });
}
