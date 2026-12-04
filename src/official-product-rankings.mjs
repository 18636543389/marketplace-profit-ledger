import { createHash } from 'node:crypto';

const DAY = 86_400_000;
const WB_ENDPOINT = 'https://seller-analytics-api.wildberries.ru/api/v2/search-report/product/orders';
const WB_DOCS = 'https://dev.wildberries.cn/docs/openapi/analytics#tag/searchQueriesForYourItems/operation/postV2SearchReportProductOrders';
const WB_REPORT_ENDPOINT = 'https://seller-analytics-api.wildberries.ru/api/v2/search-report/report';
const WB_REPORT_DOCS = 'https://dev.wildberries.cn/docs/openapi/analytics#tag/searchQueriesForYourItems/operation/postV2SearchReportReport';
const OZON_ENDPOINT = 'https://api-seller.ozon.ru/v1/analytics/product-queries';
const OZON_DOCS = 'https://docs.ozon.ru/api/seller/#operation/AnalyticsAPI_AnalyticsProductQueries';
const buckets = new Map();
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' ? value.trim() : '';
const error = (message, code = 'INVALID_REQUEST', status = 400, extra = {}) => Object.assign(new Error(message), { code, status, ...extra });
const dayText = time => new Date(time).toISOString().slice(0, 10);
function date(value) {
  const parsed = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? Date.parse(value + 'T00:00:00Z') : NaN;
  if (!Number.isFinite(parsed) || dayText(parsed) !== value) throw error('官方搜索位置请选择有效的 YYYY-MM-DD 日期。');
  return parsed;
}
function queryOf({ platformSku, keyword, from, to }, { now, platform }) {
  const sku = typeof platformSku === 'number' && Number.isSafeInteger(platformSku) ? String(platformSku) : text(platformSku);
  if (!/^[1-9]\d{0,15}$/.test(sku) || !Number.isSafeInteger(Number(sku))) throw error('请填写准确的平台数字商品 ID：Ozon SKU 或 WB nmId。');
  const term = text(keyword);
  if (term.length > 200 || /[\u0000-\u001f\u007f]/.test(term)) throw error('请填写有效的查询关键词，最多 200 个字符。');
  const first = date(from), last = date(to), today = date(dayText(now + 3 * 3600_000));
  if (last < first || (last - first) / DAY >= 7) throw error('官方商品搜索位置每次请选择连续 1～7 天；较长历史可分期查询并保存。');
  if (last > today || first < today - 365 * DAY) throw error('官方商品搜索位置需选择最近 365 天内已发生的日期。');
  return { platform, platformSku: sku, keyword: term, from, to };
}
function credential(value, name) {
  const clean = text(value);
  if (!clean || /[\r\n]/.test(clean)) throw error(`当前店铺缺少有效的 ${name}。`, 'CREDENTIALS_REQUIRED');
  return clean;
}
function delayFrom(headers, now, minimum) {
  const seconds = name => {
    const raw = headers?.get?.(name);
    return raw && /^\d+(?:\.\d+)?$/.test(raw) ? Math.min(Number(raw) * 1000, 7 * DAY) : 0;
  };
  const retry = headers?.get?.('retry-after');
  const retryDate = retry && !/^\d+(?:\.\d+)?$/.test(retry) ? Date.parse(retry) : NaN;
  return Math.max(minimum, seconds('retry-after'), seconds('x-ratelimit-retry'),
    Number.isFinite(retryDate) ? Math.min(Math.max(0, retryDate - now), 7 * DAY) : 0,
    headers?.get?.('x-ratelimit-remaining') === '0' ? seconds('x-ratelimit-reset') : 0);
}
function quota(nextAt, now) {
  const retryAfterSeconds = Math.max(1, Math.ceil((nextAt - now) / 1000));
  return error(`官方搜索位置接口需要等待 ${retryAfterSeconds} 秒后再查询。`, 'RATE_LIMIT', 429,
    { retryAfterSeconds, retryAt: new Date(nextAt).toISOString(), nextAllowedAt: new Date(nextAt).toISOString() });
}
async function request({ platform, endpoint, headers, body, fetchImpl, now, rateState }) {
  const fingerprint = createHash('sha256').update(JSON.stringify([platform, headers])).digest('hex');
  let bucket = rateState.get(fingerprint);
  if (!bucket) { bucket = { nextAt: 0, busy: false }; rateState.set(fingerprint, bucket); }
  const current = now();
  if (bucket.busy || bucket.nextAt > current) throw quota(Math.max(bucket.nextAt, current + 1000), current);
  const minimum = platform === 'wb' ? 20_000 : 1000;
  bucket.busy = true; bucket.nextAt = current + minimum;
  try {
    let response;
    try { response = await fetchImpl(endpoint, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(30_000) }); }
    catch { throw error('无法连接官方搜索分析接口，或请求超时；尚未更新已保存数据。', 'NETWORK_ERROR', 502); }
    const finished = now();
    bucket.nextAt = Math.max(bucket.nextAt, finished + delayFrom(response.headers, finished, minimum));
    if (!response.ok) {
      try { await response.body?.cancel(); } catch {}
      if (response.status === 429) throw quota(bucket.nextAt, finished);
      if (response.status === 401) throw error('平台拒绝了当前店铺的 API 凭据，请检查已绑定的连接。', 'AUTHENTICATION_FAILED', 422, { upstreamStatus: 401 });
      if (response.status === 402) throw error('平台要求对应的搜索分析订阅；软件未开通或购买任何付费服务。', 'SUBSCRIPTION_REQUIRED', 422, { upstreamStatus: 402 });
      if (response.status === 403) throw error(platform === 'wb' ? 'WB 拒绝访问，请核实当前店铺 Token 的 Analytics 权限与 Jam 订阅。' : 'Ozon 拒绝访问，请核实当前店铺的 Report 权限与搜索分析订阅。', 'PERMISSION_DENIED', 422, { upstreamStatus: 403 });
      throw error(`平台搜索分析接口返回 HTTP ${response.status}，本次未更新保存数据。`, 'PLATFORM_ERROR', 502);
    }
    let data;
    try { data = await response.json(); } catch { throw error('平台搜索分析响应不是有效 JSON。', 'SCHEMA_ERROR', 502); }
    return { data, nextAllowedAt: new Date(bucket.nextAt).toISOString(), cooldownMs: Math.max(0, bucket.nextAt - now()) };
  } finally { bucket.busy = false; }
}
function position(value) {
  if (value === null || value === undefined || value === 0) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) throw error('平台返回的搜索位置格式异常，未转换为零名次。', 'SCHEMA_ERROR', 502);
  return value;
}
function count(value) {
  if (value === null || value === undefined) return null;
  if (!Number.isSafeInteger(value) || value < 0) throw error('平台返回的搜索订单数量格式异常。', 'SCHEMA_ERROR', 502);
  return value;
}
const sameTerm = (left, right) => text(left).normalize('NFC').toLowerCase() === text(right).normalize('NFC').toLowerCase();
function wbSeries(data, query) {
  let rows;
  if (query.keyword) {
    if (!Array.isArray(data?.data?.items)) throw error('WB 搜索分析响应缺少关键词明细。', 'SCHEMA_ERROR', 502);
    const matches = data.data.items.filter(row => object(row) && sameTerm(row.text, query.keyword));
    if (matches.length > 1) throw error('WB 返回重复关键词明细，未合并不同来源的搜索位置。', 'SCHEMA_ERROR', 502);
    rows = matches.length ? matches[0].dateItems : [];
  } else {
    rows = data?.data?.positionInfo?.chartItems;
    const groups = data?.data?.groups;
    if (Array.isArray(groups) && groups.some(group => Array.isArray(group?.items) && group.items.some(item => String(item?.nmId) !== query.platformSku))) {
      throw error('WB 搜索分析返回了其他商品的数据，未保存该份报告。', 'SCHEMA_ERROR', 502);
    }
  }
  if (!Array.isArray(rows)) throw error('WB 搜索分析响应缺少日明细。', 'SCHEMA_ERROR', 502);
  const byDay = new Map();
  for (const row of rows) {
    if (!object(row)) throw error('WB 搜索分析日明细格式异常。', 'SCHEMA_ERROR', 502);
    try { date(row.dt); } catch { throw error('WB 搜索分析返回了无效日期。', 'SCHEMA_ERROR', 502); }
    if (row.dt < query.from || row.dt > query.to) continue;
    if (byDay.has(row.dt)) throw error('WB 搜索分析返回重复日期，未覆盖或叠加名次。', 'SCHEMA_ERROR', 502);
    const metric = query.keyword ? 'avgPosition' : 'average';
    if (!Object.hasOwn(row,metric)) throw error('WB 搜索分析日明细缺少平均位置。', 'SCHEMA_ERROR', 502);
    byDay.set(row.dt, { date: row.dt, rank: position(row[metric]), orders: query.keyword ? count(row.orders) : null });
  }
  const points = [...byDay.values()].sort((left, right) => left.date.localeCompare(right.date));
  const name = `WB ${query.platformSku} · ${query.keyword || '全部搜索词'}`;
  return [{ id: createHash('sha256').update(JSON.stringify(['wb', query.platformSku, query.keyword])).digest('hex').slice(0, 24),
    kind: query.keyword ? 'product_search_position' : 'product_all_queries_position', name, label:name,
    rankLabel: query.keyword ? '关键词搜索平均位置' : 'SKU 全部搜索词平均位置', platformSku: query.platformSku, keyword: query.keyword, points }];
}

function utcTimestamp(value) {
  if (typeof value !== 'string') return NaN;
  const iso = value.replace(/^(\d{4}-\d{2}-\d{2}) (\d\d:\d\d:\d\d) \+0000 UTC$/, '$1T$2Z');
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|\+00:00)$/.test(iso) ? Date.parse(iso) : NaN;
}
async function ozonSeries(query, credentials, options, sleep) {
  const headers = {'Client-Id':credential(credentials.clientId,'Ozon Client ID'),'Api-Key':credential(credentials.apiKey,'Ozon API Key')};
  const details=Boolean(query.keyword),endpoint=OZON_ENDPOINT+(details?'/details':'');
  const name='Ozon '+query.platformSku+(details?' · '+query.keyword:' · 全部搜索词');
  const points=[];
  let response;
  for(let day=date(query.from);day<=date(query.to);day+=DAY){
    const dayId=dayText(day),from=dayId+'T00:00:00Z',to=dayId+'T23:59:59Z';
    const body={skus:[query.platformSku],date_from:from,date_to:to,page:0,page_size:100,...(details?{limit_by_sku:10}:{})};
    // A single-SKU result and its top ten terms both fit in one page.
    if(response){
      const gap=Date.parse(response.nextAllowedAt)-options.now();
      if(gap>5000)throw quota(Date.parse(response.nextAllowedAt),options.now());
      if(gap>0)await sleep(gap);
    }
    for(let attempt=0;;attempt++){
      try{response=await request({...options,platform:'ozon',endpoint,headers,body});break;}
      catch(err){
        if(err.code!=='RATE_LIMIT'||attempt>=2||err.retryAfterSeconds>5)throw err;
        await sleep(err.retryAfterSeconds*1000);
      }
    }
    const data=response.data,rows=details?data?.queries:data?.items;
    if(!Array.isArray(rows)||!Number.isInteger(data.page_count)||data.page_count<0||data.page_count>1||
       !Number.isSafeInteger(data.total)||data.total<0||data.total!==rows.length||rows.length>(details?10:1))
      throw error('Ozon 搜索分析分页或商品明细不完整，已保留原有记录。','SCHEMA_ERROR',502);
    if(utcTimestamp(data.analytics_period?.date_from)!==day||utcTimestamp(data.analytics_period?.date_to)!==day+DAY-1000)
      throw error('Ozon 返回时段未覆盖所请求的单个 UTC 自然日，无法作为日排名保存。','SCHEMA_ERROR',502);
    if(rows.some(row=>!object(row)||String(row.sku)!==query.platformSku||details&&!text(row.query)))
      throw error('Ozon 返回的 SKU 或搜索词与查询不一致，已保留原有记录。','SCHEMA_ERROR',502);
    const matches=details?rows.filter(row=>sameTerm(row.query,query.keyword)):rows;
    if(matches.length>1)throw error('Ozon 搜索分析有重复匹配记录。','SCHEMA_ERROR',502);
    if(matches.length){
      const row=matches[0],rawOrders=row.order_count,orders=typeof rawOrders==='string'&&/^\d+$/.test(rawOrders)?Number(rawOrders):rawOrders;
      if(!Object.hasOwn(row,'position'))throw error('Ozon 搜索分析缺少位置字段。','SCHEMA_ERROR',502);
      points.push({date:dayId,rank:position(row.position),orders:count(orders)});
    }
  }
  const kind=details?'product_search_position':'product_all_queries_position';
  const rankLabel=details?'关键词平均搜索位置':'SKU 全部搜索词平均位置';
  return {platform:'ozon',query,series:[{id:createHash('sha256').update(JSON.stringify(['ozon',query.platformSku,query.keyword])).digest('hex').slice(0,24),
    name,label:name,kind,platformSku:query.platformSku,keyword:query.keyword,rankLabel,points}],
    source:'Ozon Seller API',sourceUrl:OZON_DOCS+(details?'Details':''),scope:rankLabel+'，按 UTC 自然日逐日查询。',
    notes:[details?'每个 SKU 每天查询平台返回的前 10 个搜索词；没有匹配记录的日期留空。':'未返回该 SKU 记录的日期留空。','搜索可见范围受当前店铺分析权限与报告发布日期影响。'],
    observedAt:new Date(options.now()).toISOString(),nextAllowedAt:response.nextAllowedAt,cooldownMs:response.cooldownMs};
}

export async function fetchOfficialProductRankings({ platform, credentials = {}, platformSku, keyword, from, to, fetchImpl = fetch, now = Date.now, rateState = buckets, sleep = ms=>new Promise(done=>setTimeout(done,ms)) } = {}) {
  if (!['wb', 'ozon'].includes(platform)) throw error('此官方搜索位置接口只支持 Ozon 与 WB。');
  const query = queryOf({ platformSku, keyword, from, to }, { now: now(), platform });
  if (platform === 'ozon') return ozonSeries(query,credentials,{fetchImpl,now,rateState},sleep);
  const apiKey = credential(credentials.apiKey, 'WB API Token');
  const period = {start:from, end:to}, nmId = Number(query.platformSku);
  const body = query.keyword ? {period, nmId, searchTexts:[query.keyword]} : {
    currentPeriod:period, nmIds:[nmId], positionCluster:'all', orderBy:{field:'avgPosition',mode:'asc'},
    includeSubstitutedSKUs:true, includeSearchTexts:true, limit:1, offset:0
  };
  const response = await request({platform, endpoint:query.keyword ? WB_ENDPOINT : WB_REPORT_ENDPOINT, headers:{Authorization:apiKey}, body, fetchImpl, now, rateState});
  const scope = query.keyword ? '指定商品在指定关键词搜索结果中的每日平均位置；不是商品销量排行或店铺全站排名。' : 'WB 搜索报告按单个 nmId 筛选，显示全部搜索词的每日平均位置。';
  return { platform, query, series: wbSeries(response.data, query), source: 'WB Seller Analytics API', sourceUrl: query.keyword ? WB_DOCS : WB_REPORT_DOCS, scope, notes: ['需要当前店铺的 Analytics API 权限；报告可用范围以平台订阅和接口响应为准，数据约每 2 小时更新。', '仅保存平台实际返回的日期；已返回但无有效位置的日期显示空值，不补造缺失日期或沿用前日位置。'], observedAt: new Date(now()).toISOString(), nextAllowedAt: response.nextAllowedAt, cooldownMs: response.cooldownMs };
}
