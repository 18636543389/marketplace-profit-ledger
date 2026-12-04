import { readFileSync } from 'node:fs';
import { lookupOzonProduct } from './ozon-public-pricing.mjs';

const table = JSON.parse(readFileSync(new URL('./ozon-crossborder-cn-20251201.json', import.meta.url), 'utf8'));
const meta = {
  platform: 'ozon', market: 'CN-RU', sellerMarket:'cn', priceCurrency: table.priceCurrency, asOf: table.effectiveFrom,
  checkedOn: table.checkedOn, url: table.sourceUrl, sourceUrl: table.sourceUrl, helpUrl: table.helpUrl,
  source: 'Ozon Global 中国跨境类目佣金表（rFBS、FBP）', verifiedThrough:table.checkedOn,
  modelSourceUrl:'https://seller.lotmi.cn/',
  modelNotes:{
    GRS:'Lotmi 当地分销。适用的独立结算与配送费率待核。',
    FBO:'中国发往俄罗斯的合作仓模式为 FBP；俄罗斯本土 FBO 费率不适用。',
    FBS:'中国发往俄罗斯的自发货模式为 realFBS；俄罗斯本土 FBS 费率不适用。',
    RFBS:'中国自有仓发货，具体商品能否收寄按所选线路核实。',
    FBP:'中国合作仓履约，具体商品能否入仓和配送按所选合作仓及线路核实。'
  }
};
const invalid = message => Object.assign(new Error(message), { status: 400, code: 'INVALID_INPUT' });
const normalized = value => String(value ?? '').normalize('NFKC').trim().toLowerCase().replaceAll('ё', 'е').replace(/\s+/g, ' ');
const keyOf = (parent, leaf) => normalized(parent) + ' / ' + normalized(leaf);
const rows = table.items.map(([typeName, typeZh, parentIndex, groupIndex, brand, rateIndex], index) => {
  const [parent, parentZh] = table.parents[parentIndex], [group, groupZh] = table.groups[groupIndex];
  const id = 'cn-20251201-' + (index + 3);
  const qualifier = brand === 'All' ? '' : ' · ' + brand;
  const name = [group, parent, typeName].join(' / ') + qualifier;
  const categoryZh = [groupZh, parentZh, typeZh].join(' / ') + qualifier;
  return { category: { id, categoryId: id, name, categoryZh, typeName, typeZh, groupName: group, categoryName: parent, brand },
    rateIndex, searchText: normalized(name + ' ' + categoryZh), pair: keyOf(parent,typeName) };
});
const byId = new Map(rows.map(row => [row.category.id, row]));
const byType = new Map();
for (const row of rows) {
  const leaf = normalized(row.category.typeName);
  if (!byType.has(leaf)) byType.set(leaf, []);
  byType.get(leaf).push(row);
}
const hasBrandException = new Set(rows.filter(row => row.category.brand !== 'All').map(row => row.pair));

function choice({category, pair}) {
  if (category.brand !== 'All' || !hasBrandException.has(pair)) return category;
  return {...category, name: category.name + ' · 常规品牌', categoryZh: category.categoryZh + ' · 常规品牌'};
}

function quote(row, price, date, fulfillment) {
  const category = choice(row), values = table.rateSets[row.rateIndex];
  const rate = (fulfillment, commissionPercent) => ({
    fulfillment, commissionPercent, categoryId: category.id, categoryName: category.name, typeName: category.typeName,
    market: meta.market, priceCurrency: meta.priceCurrency
  });
  const categoryDetails = {...meta, category: category.name, categoryZh: category.categoryZh, categoryId: category.id, typeName: category.typeName,
    brand: category.brand, categories: [category], limitsDate:date, rates:[], bands:[],
    realFbsCategory:{note: meta.modelNotes.RFBS, sourceUrl:meta.modelSourceUrl}};
  const parsedDate = new Date(date);
  const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Moscow'}).format(new Date());
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(parsedDate.valueOf()) || parsedDate.toISOString().slice(0,10) !== date
      || date < table.effectiveFrom || date > today) {
    return {...categoryDetails,message:'所选日期无效、早于本版费率表或尚未到达，适用费率待核。'};
  }
  if (fulfillment && !['RFBS','FBP'].includes(fulfillment)) {
    return {...categoryDetails,message:meta.modelNotes[fulfillment] || '该模式的中国跨境费率待核。'};
  }
  const bands = [1500, 5000, null].map((maxInclusive, index) => ({
    minExclusive: [0, 1500, 5000][index], maxInclusive,
    rates: [rate('RFBS', values[index]), rate('FBP', values[index+3])]
  }));
  const rates = price ? bands.find(b => b.maxInclusive === null || price <= b.maxInclusive).rates :
    bands[0].rates.filter((rate, index) => bands.every(b => b.rates[index].commissionPercent === rate.commissionPercent));
  const latestNote=date>table.checkedOn?' 本版最近核于 '+table.checkedOn+'，当前版本待复核。':'';
  return {...categoryDetails,bands,rates,
    message:(price ? '已按参考成交价（RUB）匹配跨境费率档。' : '跨境费率按成交价（RUB）分档。')+latestNote};
}

function search(query, offset, limit) {
  const text = normalized(query);
  if (text.length > 160 || !Number.isInteger(limit) || limit <= 0 || !Number.isSafeInteger(offset) || offset < 0) {
    throw invalid('请输入有效的类目关键词和分页范围。');
  }
  const aliases = new Map([['充电电池','蓄电池'],['rechargeable battery','蓄电池']]);
  const needle = aliases.get(text) || text, tokens = needle.split(' ');
  const exact = [], matches = [];
  for (const row of rows) {
    if (needle && [row.category.typeName,row.category.typeZh].some(v => normalized(v) === needle)) exact.push(row);
    else if (tokens.every(token => row.searchText.includes(token))) matches.push(row);
  }
  const result = exact.concat(matches);
  return {...meta, categories: result.slice(offset,offset + Math.min(limit,100)).map(choice), total: result.length};
}

export async function lookupCrossborderOzon({categoryId, sku, query = '', priceRub, limit = 100, offset = 0,
  date = new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Moscow'}).format(new Date()), fulfillment = ''} = {}, {fetchImpl=fetch} = {}) {
  const hasPrice = priceRub !== undefined && priceRub !== null && priceRub !== '';
  if (hasPrice && (!/^\d+(?:\.\d{1,2})?$/.test(String(priceRub)) || !Number.isSafeInteger(Math.round(Number(priceRub)*100)) || Number(priceRub) <= 0)) {
    throw invalid('参考成交价应为正数，最多两位小数（RUB）。');
  }
  const price = hasPrice ? Number(priceRub) : null;
  if (sku) {
    const {product,...identity} = await lookupOzonProduct({sku,fetchImpl});
    const base = {...meta, ...identity, category:'', productCategory:identity.category, categories:[], rates:[], bands:[]};
    if (!product) return base;
    const path = String(product.category || '').split(/\s*[>/›]\s*/).filter(Boolean).map(normalized);
    const type = normalized(product.type || path.at(-1));
    if (path.at(-1) === type) path.pop();
    const parent = path.at(-1);
    let matches = byType.get(type) || [];
    if (parent) matches = matches.filter(row => normalized(row.category.categoryName) === parent);
    const brand = normalized(product.brand);
    if (brand) {
      const possible = matches.filter(row => normalized(row.category.brand) === brand);
      matches = possible.length ? possible : matches.filter(row => row.category.brand === 'All');
    }
    const first = matches[0];
    // A few brand-specific lines repeat in the official workbook.
    const sameTariff = first && matches.every(row => row.pair === first.pair && row.category.groupName === first.category.groupName
      && row.category.brand === first.category.brand && row.rateIndex === first.rateIndex);
    if (sameTariff && (brand || !hasBrandException.has(first.pair))) {
      return {...base, ...quote(matches[0],price,date,fulfillment)};
    }
    return {...base, categories: matches.map(choice), message: matches.length
      ? '该商品有多个跨境类目或品牌费率。请确认对应的跨境费率行。'
      : '已识别 Ozon 商品，跨境费率表未能精确匹配其商品类型。请选择对应的跨境类目。'};
  }
  if (categoryId) {
    const row = byId.get(categoryId);
    if (!row) throw invalid('请选择 Ozon 中国跨境费率表中的类目。');
    return quote(row,price,date,fulfillment);
  }
  return search(query, Number(offset), Number(limit));
}
