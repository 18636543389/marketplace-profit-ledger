import { createHash } from 'node:crypto';
import { OzonClient } from './ozon.mjs';

const OZON_FEES = 'https://global-help.ozon.com/commissions/ozon-fees/commissions/';
const OZON_HELP = 'https://global-help.ozon.com/commissions/ozon-fees/';
const OZON_TREE = 'https://api-seller.ozon.ru/v1/description-category/tree';
const WB_FEES = 'https://seller.wildberries.ru/dynamic-product-categories/commission';
const WB_API = 'https://dev.wildberries.ru/api/swagger/yaml/en/10-rates.yaml';
const WB_COMMISSION = 'https://common-api.wildberries.ru/api/v1/tariffs/commission';
const YM_FEES = 'https://yandex.ru/support/marketplace/ru/introduction/rates/placement';
const YM_TARIFFS = 'https://yandex.ru/dev/market/partner-api/doc/ru/reference/tariffs/calculateTariffs';

const mode = (id, label = id) => ({ id, label });
const fee = (id, label, kind, fulfillment) => ({ id, label, kind, ...(fulfillment ? { fulfillment } : {}) });
const link = (label, url) => ({ label, url });

export function pricingCatalog() {
  return { platforms: [
    {
      id: 'ozon', label: 'Ozon', lookup: 'sku',
      fulfillment: [mode('FBO'), mode('FBS'), mode('RFBS', 'realFBS / RFBS'), mode('FBP')],
      links: [link('Ozon 销售佣金表', OZON_FEES), link('Ozon 服务费说明', OZON_HELP)],
      fees: [
        fee('fulfillment', '平台履约与分拣', 'fixed', ['FBO', 'FBS', 'FBP']),
        fee('delivery', '物流与末端配送', 'fixed'),
        fee('cross-border', '跨境运输与清关', 'fixed', ['RFBS', 'FBP']),
        fee('return', '退货物流与处理摊销', 'fixed'),
        fee('storage', '平台仓储摊销', 'fixed', ['FBO', 'FBP']),
        fee('payment', '单列支付服务费', 'percent'),
      ],
    },
    {
      id: 'wb', label: 'Wildberries', lookup: 'category',
      fulfillment: [mode('FBW'), mode('FBS'), mode('DBS'), mode('DBW'), mode('EDBS'), mode('C&C'), mode('BOOKING', '预约销售'),
        mode('CHINA', '中国卖家专用费率'), mode('TURKEY', '土耳其卖家专用费率'), mode('UAE', '阿联酋卖家专用费率')],
      links: [link('WB 类目佣金表', WB_FEES), link('WB 物流、仓储及验收费率', WB_API)],
      fees: [
        fee('delivery', '正向或反向物流', 'fixed'),
        fee('acceptance', '入库验收费摊销', 'fixed', ['FBW']),
        fee('storage', '平台仓储摊销', 'fixed', ['FBW']),
        fee('payment', '单列支付处理费', 'percent'),
        fee('loyalty', '卖家承担的忠诚计划费用', 'percent'),
        fee('subscription', '订阅与其他服务摊销', 'fixed'),
      ],
    },
    {
      id: 'yandex', label: 'Yandex Market', lookup: 'category',
      fulfillment: [mode('FBY'), mode('FBS'), mode('EXPRESS', 'Express'), mode('DBS')],
      links: [link('Yandex 商品类目费率表', YM_FEES), link('Yandex 服务费试算说明', YM_TARIFFS)],
      fees: [
        fee('fulfillment', '仓库或分拣中心处理费', 'fixed', ['FBY', 'FBS', 'EXPRESS']),
        fee('delivery', '配送与末端服务', 'fixed'),
        fee('storage', '平台仓储摊销', 'fixed', ['FBY']),
        fee('returns', '退货运输及处理摊销', 'fixed'),
        fee('payment', '收款与转款服务费', 'percent'),
      ],
    },
  ] };
}

const error = (message, code) => Object.assign(new Error(message), { code });
const text = value => typeof value === 'string' ? value.trim() : '';
const id = value => (typeof value === 'string' || Number.isSafeInteger(value)) && /^[1-9]\d{0,29}$/.test(String(value)) ? String(value) : '';
const percent = value => (typeof value === 'number' || typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value)) && Number.isFinite(Number(value)) && Number(value) >= 0 && Number(value) <= 100 ? Number(value) : null;
const obj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const ozonTreeCaches = new WeakMap();
const ozonLocales = { zh: 'ZH_HANS', ru: 'RU', en: 'EN' };

const WB_FIELDS = [
  ['paidStorageKgvp', ['FBW'], 'standard'], ['kgvpMarketplace', ['FBS'], 'standard'],
  ['kgvpSupplier', ['DBS', 'DBW'], 'standard'], ['kgvpSupplierExpress', ['EDBS'], 'standard'],
  ['kgvpPickup', ['C&C'], 'standard'], ['kgvpBooking', ['BOOKING'], 'standard'],
  ['kgvpChina', ['CHINA'], 'CN'], ['kgvpTurkey', ['TURKEY'], 'TR'], ['kgvpUAE', ['UAE'], 'AE'],
  ['kgvpMarketplaceUz', ['FBS'], 'UZ'], ['kgvpPaidStorageUz', ['FBW'], 'UZ'], ['kgvpSupplierUz', ['DBS'], 'UZ'],
];

function putRate(rates, key, item) {
  const prior = rates.get(key);
  if (prior && JSON.stringify(prior) !== JSON.stringify(item)) throw error('平台返回的同类目与履约方式费率冲突，请核对官方费率。', 'SCHEMA_ERROR');
  rates.set(key, item);
}

async function fetchWB({ apiKey, locale, fetchImpl }) {
  if (!['ru', 'en', 'zh'].includes(locale)) throw error('WB 费率语言应为 zh、ru 或 en。', 'INVALID_INPUT');
  const url = new URL(WB_COMMISSION);
  url.searchParams.set('locale', locale);
  let response;
  try {
    response = await fetchImpl(url.href, { method: 'GET', headers: { Authorization: apiKey, Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(20_000) });
  } catch { throw error('暂时无法连接 WB 费率服务，请稍后重试。', 'NETWORK_ERROR'); }
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) throw error('WB 无法授权费率查询，请检查店铺 Token。', 'AUTH_ERROR');
    if (response.status === 429) throw error('WB 费率查询过于频繁，请稍后重试。', 'RATE_LIMIT');
    throw error(`WB 费率查询失败（HTTP ${response.status}）。`, 'HTTP_ERROR');
  }
  let data;
  try { data = await response.json(); } catch { throw error('WB 未返回可读取的费率表。', 'SCHEMA_ERROR'); }
  if (!Array.isArray(data?.report) || !data.report.length) throw error('WB 返回的费率表为空或结构无效。', 'SCHEMA_ERROR');
  const rates = new Map(), markets = new Set();
  for (const row of data.report) {
    if (!obj(row)) throw error('WB 返回的某个类目费率不完整。', 'SCHEMA_ERROR');
    const categoryId = id(row.subjectID), groupId = id(row.parentID);
    const categoryName = text(row.subjectName), groupName = text(row.parentName);
    if (!categoryId || !categoryName || !groupId || !groupName) throw error('WB 返回的某个类目费率缺少编号或名称。', 'SCHEMA_ERROR');
    for (const [key, modes, market] of WB_FIELDS) {
      if (row[key] === undefined || row[key] === null) continue;
      const commissionPercent = percent(row[key]);
      if (commissionPercent === null) continue;
      markets.add(market);
      for (const fulfillment of modes) {
        putRate(rates, `${categoryId}:${fulfillment}:${market}`, { categoryId, categoryName, groupId, groupName, fulfillment, commissionPercent, market });
      }
    }
  }
  if (!rates.size || markets.size !== 1) throw error('WB 未返回可验证的单一市场类目费率。', 'SCHEMA_ERROR');
  const market = [...markets][0];
  const marketName = { standard: '', CN: ' · 中国卖家', TR: ' · 土耳其卖家', UZ: ' · 乌兹别克斯坦卖家', AE: ' · 阿联酋卖家' }[market];
  return { source: `WB 官方类目佣金${marketName}`, url: WB_FEES, rates: [...rates.values()] };
}

function indexOzonCategories(roots) {
  const categories = new Map(), types = new Map();
  const add = (map, key, value) => {
    if (!map.has(key)) map.set(key, value);
    else if (map.get(key) !== value) map.set(key, null);
  };
  const walk = (nodes, parents = [], parentId = '') => {
    for (const node of nodes) {
      const categoryId = id(node?.description_category_id), categoryName = text(node?.category_name);
      const typeId = id(node?.type_id), typeName = text(node?.type_name);
      const path = categoryId && categoryName ? [...parents, categoryName] : parents;
      if (categoryId && categoryName) add(categories, categoryId, path.join(' / '));
      if (parentId && typeId && typeName) add(types, `${parentId}:${typeId}`, typeName);
      if (path.length <= 20 && Array.isArray(node?.children)) walk(node.children, path, categoryId || parentId);
    }
  };
  walk(roots);
  return categories.size ? { categories, types } : null;
}

async function ozonCategoryTree({ clientId, apiKey, locale, fetchImpl }) {
  const language = ozonLocales[locale] || ozonLocales.zh;
  let cache = ozonTreeCaches.get(fetchImpl);
  if (!cache) { cache = new Map(); ozonTreeCaches.set(fetchImpl, cache); }
  const key = createHash('sha256').update(JSON.stringify([clientId, apiKey, language])).digest('hex');
  const current = cache.get(key);
  if (current && current.expires > Date.now()) return current.pending;
  if (cache.size >= 16) cache.delete(cache.keys().next().value);
  const entry = { expires: Date.now() + 24 * 60 * 60 * 1000 };
  entry.pending = (async () => {
    try {
      const response = await fetchImpl(OZON_TREE, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8_000),
        headers: { 'Content-Type': 'application/json', 'Client-Id': clientId, 'Api-Key': apiKey }, body: JSON.stringify({ language }) });
      if (response.ok) {
        const data = await response.json();
        const indexed = Array.isArray(data?.result) && indexOzonCategories(data.result);
        if (indexed) return indexed;
      }
    } catch { /* Numeric IDs remain available when supplemental metadata fails. */ }
    entry.expires = Date.now() + 5 * 60 * 1000;
    return null;
  })();
  cache.set(key, entry);
  return entry.pending;
}

async function fetchOzon({ clientId, apiKey, sku, locale, fetchImpl }) {
  const requested = id(sku);
  if (!requested) throw error('请输入该店铺已有商品的数字 SKU。', 'INVALID_INPUT');
  const client = new OzonClient({ clientId, apiKey, fetchImpl });
  const data = await client.request('/v3/product/info/list', { sku: [requested] });
  if (!Array.isArray(data.items)) throw error('Ozon 商品佣金返回结构无效。', 'SCHEMA_ERROR');
  const matches = data.items.filter(item => id(item?.sku) === requested || Array.isArray(item?.sources) && item.sources.some(source => id(source?.sku) === requested));
  if (!matches.length) return { source: 'Ozon 官方商品佣金', url: OZON_FEES, rates: [] };
  if (matches.length > 1) throw error('该 SKU 对应多条 Ozon 商品记录，请在卖家后台核对。', 'SCHEMA_ERROR');
  const item = matches[0];
  const categoryId = id(item.description_category_id), typeId = id(item.type_id), productName = text(item.name);
  if (!categoryId || !Array.isArray(item.commissions)) throw error('Ozon 未提供该 SKU 的有效类目或佣金信息。', 'SCHEMA_ERROR');
  const rates = new Map();
  for (const row of item.commissions) {
    const fulfillment = text(row?.sale_schema).toUpperCase(), commissionPercent = percent(row?.percent);
    if (!['FBO', 'FBS', 'RFBS', 'FBP'].includes(fulfillment) || commissionPercent === null) continue;
    putRate(rates, fulfillment, { categoryId, typeId, fulfillment, commissionPercent, sku: requested });
  }
  if (item.commissions.length && !rates.size) throw error('Ozon 返回的商品佣金口径无法识别。', 'SCHEMA_ERROR');
  const taxonomy = rates.size ? await ozonCategoryTree({ clientId: client.clientId, apiKey: client.apiKey, locale, fetchImpl }) : null;
  const categoryPath = taxonomy?.categories.get(categoryId) || '';
  const typeName = taxonomy?.types.get(`${categoryId}:${typeId}`) || '';
  const categoryName = [categoryPath || `类目 ${categoryId}`, typeName || (typeId ? `商品类型 ${typeId}` : '')].filter(Boolean).join(' / ');
  return { source: 'Ozon 官方同类商品佣金（指定 SKU）', url: OZON_FEES,
    rates: [...rates.values()].map(rate => ({ ...rate, categoryName, typeName, groupName: productName })) };
}

export async function fetchPricingRates({ platform, apiKey, clientId, sku, locale = 'zh', fetchImpl = fetch } = {}) {
  if (!['ozon', 'wb'].includes(platform)) throw error('该平台请使用官方类目费率表。', 'UNSUPPORTED_PLATFORM');
  apiKey = text(apiKey);
  if (!apiKey || /[\r\n]/.test(apiKey)) throw error('请先连接该平台的真实店铺。', 'CREDENTIALS_REQUIRED');
  const result = platform === 'ozon' ? await fetchOzon({ clientId, apiKey, sku, locale, fetchImpl }) : await fetchWB({ apiKey, locale, fetchImpl });
  return { platform, asOf: new Date().toISOString().slice(0, 10), ...result };
}
