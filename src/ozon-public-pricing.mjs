import { readFileSync } from 'node:fs';
import { categoryChinese } from './category-chinese.mjs';

const table = JSON.parse(readFileSync(new URL('./ozon-commissions-20261007.json', import.meta.url), 'utf8'));
const source = 'Ozon 俄罗斯国内公开类目佣金表（标准费率上限）';
const url = 'https://cdn.ozone.ru/s3/ozon-disk-api/Seller-edu/files/commissions-tariffs/commissions/Tablica_kategoriy_dlya_rascheta_voznagrazhdeniya_07102026_1791447755.xlsx';
const meta = { platform: 'ozon', source, url, asOf: table.effectiveFrom, market: 'RU' };
const invalid = message => Object.assign(new Error(message), { code: 'INVALID_INPUT', status: 400 });
const normalize = value => String(value ?? '').normalize('NFKC').toLowerCase().replaceAll('ё', 'е').replace(/\s+/g, ' ').trim();
const aliases = new Map(Object.entries({
  '电池': 'батарей', '充电电池': 'аккумуляторная батарейка', '蓄电池': 'аккумулятор', '电池充电器': 'зарядное устройство',
  '充电器': 'зарядное устройство', '数据线': 'кабель', '耳机': 'наушники', '手机': 'смартфон',
  'battery': 'батарей', 'rechargeable battery': 'аккумуляторная батарейка'
}));
const categoryId = index => 'ru-20261007-' + (index + 3);
const categories = table.items.map(([group, typeName], index) => {
  const [groupName, categoryName] = table.categories[group];
  const name = [groupName, categoryName, typeName].join(' / '), id = categoryId(index);
  return { id, categoryId: id, name, categoryZh:categoryChinese(name,'ozon'), groupName, categoryName, typeName };
});
const searchNames = categories.map(item => normalize(item.name+' '+item.categoryZh));
const types = categories.map(item => normalize(item.typeName));
const verifiedCards = new Map(JSON.parse(readFileSync(new URL('./ozon-verified-sku-types.json', import.meta.url),'utf8')).map(row=>[row.sku,row]));

export function searchOzonCategories({ query = '', limit = 50, offset = 0 } = {}) {
  const text = normalize(query);
  if (text.length > 160) throw invalid('请缩短商品类型或类目关键词。');
  if (!Number.isInteger(Number(limit)) || Number(limit) <= 0) throw invalid('查询条数无效。');
  const tokens = (aliases.get(text) || text).split(' ');
  const matches = [], exact = [];
  for (const [i, item] of categories.entries()) {
    if (types[i] === tokens.join(' ')) exact.push(item);
    else if (tokens.every(token => searchNames[i].includes(token))) matches.push(item);
  }
  if(!Number.isSafeInteger(offset)||offset<0)throw invalid('类目分页位置无效。');
  return { ...meta, categories: exact.concat(matches).slice(offset, offset+Math.min(Number(limit), 100)), total: exact.length + matches.length };
}

export function lookupOzonCategory({ categoryId: selected, priceRub } = {}) {
  const index = categories.findIndex(item => item.id === selected);
  if (index < 0) throw invalid('请选择公开费率表中的商品类型。');
  const category = categories[index];
  const numbers = table.rateSets[table.items[index][2]];
  const bounds = numbers[7] === null ? [100, 300, null] : [100, 300, 500000, null];
  const bands = bounds.map((maxInclusive, i) => {
    const rate = (fulfillment, commissionPercent) => ({
      fulfillment, commissionPercent, categoryId: selected, categoryName: category.name, groupName: category.groupName,
      typeName: category.typeName, market: 'RU'
    });
    const band = Math.min(i, 2);
    return { minExclusive: i === 0 ? 0 : bounds[i-1], maxInclusive,
      rates: [rate('FBS', numbers[3+band]), rate('FBO', numbers[band]), rate('RFBS', numbers[i === 3 ? 7 : 6])] };
  });
  const hasPrice = priceRub != null && priceRub !== '';
  if (hasPrice && (!/^\d+(?:\.\d{1,2})?$/.test(String(priceRub)) || !Number.isSafeInteger(Math.round(Number(priceRub)*100)) || Number(priceRub) <= 0)) {
    throw invalid('参考成交价应为正数，最多两位小数（RUB）。');
  }
  const selection = hasPrice ? bands.find(b => b.maxInclusive === null || Number(priceRub) <= b.maxInclusive) : null;
  const rates = selection?.rates ?? bands[0].rates.filter(rate => bands.every(b =>
    b.rates.find(r => r.fulfillment === rate.fulfillment).commissionPercent === rate.commissionPercent));
  const householdCell = category.groupName==='Электроника' && category.categoryName==='Батарейки и аккумуляторы'
    && ['Аккумуляторная батарейка','Батарейка'].includes(category.typeName);
  const realFbsCategory = householdCell ? {
    note:'俄罗斯境内家用电池类目可用 realFBS，电池收寄条件按所选承运线路核对。',
    sourceUrl:'https://seller.ozon.ru/media/beginners/kak-prodavat-batarejki-na-ozon/'
  } : {
    note:'该商品类型有 realFBS 佣金档，类目销售限制和线路收寄条件待核实。',
    sourceUrl:'https://seller-edu.ozon.ru/policies/restrictions/only-fbs'
  };
  return { ...meta, category: category.name, categoryZh:category.categoryZh, categoryId: selected, typeName: category.typeName, bands, rates,
    realFbsCategory,
    message: hasPrice ? '使用该商品类型在参考成交价对应档的俄罗斯国内标准费率。' : '按卖家折后成交价选择费率档（RUB）。' };
}

function identities(product, sku) {
  // Product JSON-LD may contain recommendations. Only inspect the requested card.
  const productUrl = product.url || product['@id'];
  if (product.sku != null && String(product.sku) !== sku) return false;
  if (productUrl) {
    let parsed;
    try { parsed = new URL(productUrl, 'https://www.ozon.ru'); } catch { return false; }
    if (parsed.hostname !== 'www.ozon.ru' && parsed.hostname !== 'ozon.ru') return false;
    return /\/product\/(?:[^/]+-)?(\d+)\/?$/.exec(parsed.pathname)?.[1] === sku;
  }
  return String(product.sku) === sku;
}

function readProduct(document, sku) {
  const found = [];
  let sawProduct = false;
  function visit(node) {
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (!node || typeof node !== 'object') return;
    const isProduct = [node['@type']].flat().includes('Product');
    if (isProduct) sawProduct = true;
    if (isProduct && identities(node, sku)) {
      const property = [node.additionalProperty || []].flat().find(p => ['тип', 'тип товара'].includes(normalize(p?.name)));
      const name = typeof node.name === 'string' ? node.name.trim().slice(0,250) : '';
      const value = property?.value;
      const category = typeof node.category === 'string' ? node.category : node.category?.name;
      const brand=typeof node.brand==='string'?node.brand:node.brand?.name;
      found.push({name, type:typeof value === 'string'?value.trim():'', category:typeof category === 'string'?category.trim():'',
        brand:typeof brand==='string'?brand.trim():''});
    }
    for (const key of ['@graph','mainEntity','hasVariant']) if (node[key]) visit(node[key]);
  }
  for (const match of document.matchAll(/<script\b([^>]*?)>([\s\S]*?)<\/script\s*>/gi)) {
    if (!/\btype\s*=\s*["']application\/ld\+json["']/i.test(match[1])) continue;
    let json;
    try { json = JSON.parse(match[2]); } catch { continue; }
    visit(json);
  }
  if (!found.length) return sawProduct ? {identityMismatch:true} : null;
  const types=new Set(found.map(p=>normalize(p.type)).filter(Boolean));
  const paths=new Set(found.map(p=>normalize(p.category)).filter(Boolean));
  const brands=new Set(found.map(p=>normalize(p.brand)).filter(Boolean));
  if(types.size>1||paths.size>1||brands.size>1)return {ambiguous:true};
  return {name:found.find(p=>p.name)?.name||'',type:found.find(p=>p.type)?.type||'',category:found.find(p=>p.category)?.category||'',
    brand:found.find(p=>p.brand)?.brand||''};
}

async function publicProduct(sku, fetchImpl, timeoutMs) {
  let pageUrl = new URL('https://www.ozon.ru/product/' + sku + '/');
  const signal = AbortSignal.timeout(timeoutMs);
  for (let hop = 0; hop < 3; hop++) {
    const response = await fetchImpl(pageUrl.href, { method: 'GET', redirect: 'manual', signal, headers: { Accept: 'text/html' } });
    if ([301,302,303,307,308].includes(response.status)) {
      await response.body?.cancel();
      const location = response.headers.get('location');
      if (!location) return null;
      const next = new URL(location, pageUrl);
      if (next.origin !== pageUrl.origin || next.username || next.password ||
          !new RegExp('^/product/(?:[^/]+-)?' + sku + '/?$').test(next.pathname) || next.pathname === pageUrl.pathname) return null;
      pageUrl = next;
      continue;
    }
    if (response.status===404 || response.status===410) {
      await response.body?.cancel(); return {missing:true};
    }
    if (!response.ok || !(response.headers.get('content-type') || '').includes('text/html')) {
      await response.body?.cancel(); return null;
    }
    const chunks = [];
    let length = 0;
    for await (const chunk of response.body) {
      length += chunk.length;
      if (length > 3 * 1024 * 1024) return null;
      chunks.push(chunk);
    }
    return readProduct(Buffer.concat(chunks).toString('utf8'), sku);
  }
  return null;
}

export async function lookupOzonProduct({ sku, fetchImpl = fetch } = {}) {
  if (!/^[1-9]\d{0,19}$/.test(String(sku))) throw invalid('请输入 Ozon 数字 SKU。');
  sku = String(sku);
  const productUrl = 'https://www.ozon.ru/product/' + sku + '/';
  const verified = verifiedCards.get(sku);
  let product;
  try { product = await publicProduct(sku, fetchImpl, verified ? 1600 : 6000); } catch { /* The public card may require a browser session. */ }
  const base = { sku, productUrl, productName:product?.name||'', category:product?.category||'' };
  if(product?.missing)return {...base,message:'Ozon 官方商品页返回该 SKU 不存在或已删除。'};
  if(product?.identityMismatch)return {...base,message:'Ozon 返回的商品资料与此 SKU 不匹配。'};
  if(product?.ambiguous)return {...base,message:'Ozon 商品页返回多个不同的商品类型，暂时无法确认当前类目。'};
  let evidence={source:'Ozon 官方商品页',url:productUrl};
  if(!product && verified) {
    product={name:verified.name, category:verified.catalogPath.join(' / '), type:verified.catalogPath.at(-1)};
    evidence={source:verified.source,url:productUrl,observedOn:verified.observedOn,descriptionCategoryId:verified.descriptionCategoryId,typeId:verified.typeId};
  }
  if (!product) return { ...base, message:'暂未能从 Ozon 商品页核实此 SKU 的类目。可打开官方商品页核对，或稍后重试。' };
  return {...base,productName:product.name,category:product.category,product,categoryEvidence:evidence};
}

export async function lookupOzonSku({sku,priceRub,fetchImpl=fetch}={}) {
  const {product,...identity}=await lookupOzonProduct({sku,fetchImpl});
  const base={...meta,...identity,rates:[],bands:[]};
  if(!product)return base;
  const path=String(product.category).split(/\s*[>/›]\s*/).filter(Boolean);
  const type=normalize(product.type || path.at(-1));
  let matches=type?categories.filter((_,i)=>types[i]===type):[];
  const parents=path.map(normalize);
  if(parents.at(-1)===type) parents.pop();
  if(parents.length) matches=matches.filter(item=>parents.every(parent=>[normalize(item.categoryName),normalize(item.groupName)].includes(parent)));
  if(matches.length!==1)return {...base,message:'已识别商品。平台给出的商品类型仍无法唯一对应一行官方费率。'};
  const category=matches[0];
  return {...base,...lookupOzonCategory({categoryId:category.id,priceRub}),productName:product.name,categories:[category]};
}
