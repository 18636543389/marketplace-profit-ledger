import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {gunzipSync} from 'node:zlib';
import {categoryChinese} from './category-chinese.mjs';
import {newYandexPlacementPeriod,yandexPlacementChangeDay,yandexPlacementWorkbook} from '../public/pricing-engine.js';

const sources = {
  yandex: {
    file: 'yandex-public-rates-20261001.json.gz',
    source: 'Yandex Market 俄罗斯合同类目上架费率',
    url: 'https://yandex.ru/legal/marketplace_services_rate_table/ru/',
    asOf: '2026-10-01', modes: ['FBY','FBS','DBS','EXPRESS'],
    qualification: '类目标准费率。符合低价小件规则的 FBY 和 FBS 商品适用单独的组合费率。'
  },
  wb: {
    file: 'wb-public-rates-ru.json.gz', source: 'WB 俄罗斯卖家官方类目基础佣金',
    url: 'https://static-basket-02.wbbasket.ru/vol20/education/instruction/Comission_RU.pdf',
    modes: ['FBW','FBS','DBS','EDBS','C&C','BOOKING'],
    qualification: '俄罗斯卖家类目基础佣金。店铺开通的费率选项会影响交易费率，逐单核对请查看 WB 周报「Размер кВВ, %」。其他注册市场适用当地费率。'
  }
};
const catalogs = new Map();
const januaryYandex = {...sources.yandex,file:'yandex-public-rates-20270116.json.gz',
  source:'Yandex 俄罗斯本土标准类目佣金（2027-01-16 生效）',url:yandexPlacementWorkbook,asOf:yandexPlacementChangeDay,verifiedOn:'2026-12-04',
  qualification:'俄罗斯本土标准类目费率。适用的店铺订阅及合同优惠按订单核对，符合条件的低价小件另按综合费率计费。'};
const collisionNote='官方附件同一类目列有不同费率，请核对卖家合同后再报价。';
const normalized = value => value.normalize('NFC').toLowerCase().replace(/ё/g,'е').replace(/\s+/g,' ').trim();

function loadCatalog(platform,date) {
  if (!Object.hasOwn(sources,platform)) throw new Error('请选择 WB 或 Yandex Market。');
  if(platform==='yandex' && date && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0,10)!==date))throw new Error('请选择有效的费率日期。');
  const spec=platform==='yandex' && newYandexPlacementPeriod(date)?januaryYandex:sources[platform];
  if (catalogs.has(spec.file)) return catalogs.get(spec.file);
  const payload = JSON.parse(gunzipSync(readFileSync(new URL(spec.file,import.meta.url))).toString('utf8'));
  const asOf = spec.asOf || payload.effectiveFrom;
  const rows = (payload.rows || payload).map(([path,percentages]) => {
    const categoryName = path.join(' / ');
    const categoryId = platform+'-'+createHash('sha256').update(JSON.stringify(path)).digest('hex').slice(0,24);
    return { categoryId, categoryName, categoryZh:categoryChinese(categoryName), groupName: path[0], leaf: path.at(-1), search: normalized(categoryName), percentages };
  });
  const parents=new Set();
  if(spec===januaryYandex)for(const row of rows){
    const parts=row.categoryName.split(' / ');
    while(parts.length>1){parts.pop();parents.add(normalized(parts.join(' / ')));}
  }
  const catalog = { rows, parents, byId:new Map(rows.map(row=>[row.categoryId,row])), asOf, spec };
  catalogs.set(spec.file,catalog);
  return catalog;
}
function expand(platform,row,sku,spec) {
  const {categoryId,categoryName,groupName} = row;
  const rates = sources[platform].modes.map((fulfillment,index) => ({
    fulfillment, categoryId, categoryName, groupName, commissionPercent: row.percentages[index], ...(sku?{sku}:{}),
    sourceUrl: spec===januaryYandex?spec.url:platform==='yandex' && fulfillment==='FBY'?'https://yandex.ru/legal/fby_marketplace_services_rate_table/ru/':
      platform==='yandex' && fulfillment==='DBS'?'https://yandex.ru/legal/cpa_services_rate_table/ru/':sources[platform].url
  })).filter(rate=>Number.isFinite(rate.commissionPercent));
  const dbs = rates.find(rate=>rate.fulfillment==='DBS');
  if (platform==='wb' && dbs) rates.push({...dbs,fulfillment:'DBW'});
  return rates;
}
function metadata(platform,catalog) {
  const {source,url,qualification,verifiedOn} = catalog.spec;
  return {platform,source,url,asOf:catalog.asOf,message:qualification,...(verifiedOn?{effectiveFrom:catalog.asOf,verifiedOn}:{})};
}
function selectedCategory(row) {
  const {categoryId,categoryName,categoryZh}=row;
  return {categoryId,category:categoryName,categoryZh,categories:[{id:categoryId,categoryId,categoryName,name:categoryName,categoryZh}]};
}
export function getOtherPublicPricingRates({platform,query='',categoryId='',offset=0,date}) {
  const catalog=loadCatalog(platform,date),{rows,spec}=catalog;
  const base = metadata(platform,catalog);
  if (categoryId) {
    const row = catalog.byId.get(categoryId);
    if (!row) return {...base,rates:[],message:'该类目不在本版官方费率表中。'};
    const rates=expand(platform,row,null,spec);
    const note=spec===januaryYandex && (row.search==='все товары' || catalog.parents.has(row.search))?
      '当前选择的是上级类目，具体商品请核对完整计费类目。'+base.message:base.message;
    return {...base,...selectedCategory(row),rates,message:!rates.length && spec===januaryYandex?collisionNote:note};
  }
  const words = normalized(query).split(' ').filter(Boolean);
  if(!Number.isSafeInteger(offset)||offset<0)throw new Error('类目分页位置无效。');
  const matches = rows.filter(row=>words.every(word=>row.search.includes(word)||row.categoryZh.includes(word)));
  const categories = matches.slice(offset,offset+200).map(({categoryId,categoryName,categoryZh})=>({categoryId,categoryName,categoryZh,name:categoryName}));
  return {...base,categories,total:matches.length,rates:[]};
}

// The official help table encodes category paths with a hyphen. Literal hyphens
// can occur in category names, so only trust a unique, complete path match.
export function yandexPlacementIndexes(date){
  const ids=new Map();
  for(const row of loadCatalog('yandex',date).rows){
    const path=row.categoryName.split(' / '),key=JSON.stringify([path[0],path.slice(1).join('-')]);
    ids.set(key,ids.has(key)?null:row.categoryId);
  }
  return ids;
}
export function januaryYandexCategory(categoryId){
  const catalog=loadCatalog('yandex',yandexPlacementChangeDay);
  const row=catalog.byId.get(categoryId);
  const rates=Object.fromEntries((row?expand('yandex',row,null,catalog.spec):[]).map(r=>[r.fulfillment,r.commissionPercent]));
  return {rates,asOf:catalog.asOf,effectiveFrom:catalog.asOf,verifiedOn:catalog.spec.verifiedOn,
    sourceUrl:catalog.spec.url,source:catalog.spec.source,
    ...(!row?{message:'该类目不在 2027-01-16 起适用的俄罗斯本土官方表中。'}:!Object.keys(rates).length?{message:collisionNote}:{})};
}
// The help page is undated and omits top-level paths. Identify the new schedule
// using overlapping categories on which the two official editions disagree.
export function isJanuaryYandexTable(rates){
  const old=loadCatalog('yandex','2026-10-01').byId;
  const january=loadCatalog('yandex',yandexPlacementChangeDay);
  let comparable=0,matches=0;
  for(const row of january.rows){
    const previous=old.get(row.categoryId);
    if(!previous)continue;
    const observed=rates.get(row.categoryId);
    for(const [i,mode] of january.spec.modes.entries()){
      const percent=row.percentages[i];
      if(!Number.isFinite(percent)||percent===previous.percentages[i])continue;
      comparable++;
      if(observed?.[mode]===percent)matches++;
    }
  }
  return matches>=comparable*0.95 && comparable>0;
}
function safePage(href,platform) {
  try {
    const u = new URL(href);
    const hosts = platform==='wb'?['www.wildberries.ru','wildberries.ru']:['market.yandex.ru'];
    return u.protocol==='https:' && !u.username && !u.password && !u.port && hosts.includes(u.hostname) ? u : null;
  } catch { return null; }
}
async function publicPage(url,platform,fetchImpl,signal) {
  for(let step=0;step<4;step++){
    const safe=safePage(url,platform);
    if(!safe || /(?:captcha|challenge)/i.test(safe.pathname))throw new Error('平台要求在浏览器中打开商品页验证。');
    const response=await fetchImpl(safe.href,{redirect:'manual',credentials:'omit',signal,headers:{accept:'text/html','accept-language':'ru'}});
    if(response.status>=300 && response.status<400){
      await response.body?.cancel();
      const target=response.headers.get('location');
      if(!target)break;
      url=new URL(target,safe).href;
      continue;
    }
    if(!response.ok){
      await response.body?.cancel();
      if(response.status===404)throw new Error('平台未找到这个商品编号。');
      throw new Error('平台未向匿名请求提供商品页（HTTP '+response.status+'）。');
    }
    if(!/^text\/html(?:\s*;|$)/i.test(response.headers.get('content-type')||'')){
      await response.body?.cancel();break;
    }
    const chunks=[];let size=0;
    for await(const chunk of response.body){
      size+=chunk.byteLength;
      if(size>5*1024*1024)throw new Error('商品页面过大，未能核实商品信息。');
      chunks.push(chunk);
    }
    const html=Buffer.concat(chunks).toString('utf8');
    if(/<title[^>]*>[^<]*(?:captcha|вы не робот|проверка браузера|доступ ограничен)/i.test(html)) throw new Error('平台要求在浏览器中打开商品页验证。');
    return {html,url:safe.href};
  }
  throw new Error('平台没有返回可读取的公开商品页。');
}
function readProduct(html,sku) {
  const items=[];
  function collect(node){
    if(Array.isArray(node))node.forEach(collect);
    else if(node && typeof node==='object'){
      if([node['@type']].flat().includes('Product') && [node.sku,node.productID].some(id=>String(id)===sku))items.push(node);
      if(node['@graph'])collect(node['@graph']);
      if(node.mainEntity)collect(node.mainEntity);
      if(node.hasVariant)collect(node.hasVariant);
    }
  }
  for(const match of html.matchAll(/<script\b(?=[^>]*\btype\s*=\s*["']application\/ld\+json["'])[^>]*>([\s\S]*?)<\/script\s*>/ig)){
    try{collect(JSON.parse(match[1]));}catch{/* Other structured-data blocks may use a different schema. */}
  }
  const products=items.map(row=>{
    const category=typeof row.category==='string'?row.category:row.category?.name;
    return {productName:typeof row.name==='string'?row.name.trim().slice(0,500):'',category:typeof category==='string'?category.trim().slice(0,600):''};
  });
  if(!products.length || products.some(row=>row.productName!==products[0].productName||row.category!==products[0].category))return null;
  return products[0];
}
export async function lookupMarketSku({platform,sku,date,fetchImpl=fetch}) {
  if(!Object.hasOwn(sources,platform) || typeof sku!=='string' || !/^[1-9]\d{0,29}$/.test(sku))throw new Error('请输入所选平台的数字商品编号。');
  const productUrl=platform==='wb'?'https://www.wildberries.ru/catalog/'+sku+'/detail.aspx':'https://market.yandex.ru/search?text='+sku;
  const catalog=loadCatalog(platform,date);
  const base={...metadata(platform,catalog),sku,productUrl,productName:'',category:'',rates:[]};
  const signal=AbortSignal.timeout(8000);
  try{
    let page=await publicPage(productUrl,platform,fetchImpl,signal);
    let product=readProduct(page.html,sku);
    if(!product && platform==='yandex' && new URL(page.url).pathname==='/search'){
      const links=new Set();
      for(const [,href] of page.html.matchAll(/<a\b[^>]*\bhref\s*=\s*["']([^"'<>\s]+)["']/ig)){
        let url;
        try{url=safePage(new URL(href.replaceAll('&amp;','&'),page.url).href,platform);}catch{continue;}
        if(!url)continue;
        const path=url.pathname.split('/').filter(Boolean);
        if(path[0]==='card' && path.length===3 && path[2]===sku)links.add(url.origin+url.pathname);
        if((path[0]==='product'||path[0]?.startsWith('product--')) && url.searchParams.get('sku')===sku)links.add(url.origin+url.pathname+'?sku='+sku);
      }
      if(links.size===1){
        page=await publicPage([...links][0],platform,fetchImpl,signal);
        product=readProduct(page.html,sku);
      }
    }
    if(!product)return {...base,message:'公开页面没有提供与此 SKU 完全一致的商品资料，可在平台打开核对。'};
    const result={...base,...product,productCategoryPath:product.category,productUrl:page.url};
    if(!product.category)return {...result,message:'已找到商品，公开资料未列出计费类目。'};
    const path=product.category.split(/\s*[>/›]\s*/).map(normalized).filter(Boolean);
    const category=path.join(' / ');
    const {rows,spec}=catalog;
    const full=rows.filter(row=>row.search===category);
    if(spec===januaryYandex && (category==='все товары' || catalog.parents.has(category)))return {...result,message:'公开商品页仅列出上级类目，请核对该商品的完整计费类目。'};
    const matches=(full.length||spec===januaryYandex)?full:rows.filter(row=>normalized(row.leaf)===path.at(-1) && (path.length===1||row.search.endsWith(' / '+category)));
    if(matches.length===1){
      const rates=expand(platform,matches[0],sku,spec);
      return {...result,...selectedCategory(matches[0]),rates,...(!rates.length && spec===januaryYandex?{message:collisionNote}:{}),categoryEvidence:{source:platform==='wb'?'Wildberries 官方商品页':'Yandex Market 官方商品页',url:page.url}};
    }
    return {...result,message:'已找到商品，公开类目与官方费率表无法唯一匹配。'};
  }catch(error){
    const message=error.name==='TimeoutError'?'平台商品页查询超时。':(error instanceof TypeError?'暂时无法连接平台商品页。':error.message);
    return {...base,message};
  }
}
