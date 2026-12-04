import {createHash} from 'node:crypto';
import {readOzonStoreRankings} from './ozon-store-rankings.mjs';
import {readWbStoreRankings} from './wb-store-rankings.mjs';
import {wbDailyState} from './wb-daily-finance.mjs';

const DAY=86400000;
const fail=message=>Object.assign(new Error(message),{status:400});
const text=value=>typeof value==='string'?value.trim():value==null?'':String(value);
const round=value=>Math.round((value+Number.EPSILON)*100)/100;
const idFor=(shopId,sku)=>createHash('sha256').update(JSON.stringify([shopId,sku])).digest('hex').slice(0,24);
const canceled=status=>/cancel|取消|отмен/i.test(text(status));
const metrics={sales:'已登记销售额（不含预估）',orderCount:'平台订单数',quantity:'平台商品数量',refundAmount:'实际退款支出（退款返还另列）'};
const validDay=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(value+'T00:00:00Z'))&&new Date(value+'T00:00:00Z').toISOString().slice(0,10)===value;
export function rankingOptions(url){
  const from=url.searchParams.get('from'),to=url.searchParams.get('to'),dateBasis=url.searchParams.get('dateBasis')||'order',metric=url.searchParams.get('metric')||'sales';
  const topN=Number(url.searchParams.get('topN')||10);
  const productQuery=(url.searchParams.get('productQuery')||'').trim(),productPage=Number(url.searchParams.get('productPage')||1),productLimit=Number(url.searchParams.get('productLimit')||50);
  if(!validDay(from)||!validDay(to)||to<from||(Date.parse(to)-Date.parse(from))/DAY>=366)throw fail('排名请选择有效的日期范围，最多 366 天。');
  if(!['order','accrual'].includes(dateBasis)||!Object.hasOwn(metrics,metric))throw fail('排名日期口径或指标无效。');
  if(!Number.isSafeInteger(topN)||topN<1||topN>10)throw fail('走势图最多显示前 10 项。');
  if(productQuery.length>120||!Number.isSafeInteger(productPage)||productPage<1||productPage>100000||!Number.isSafeInteger(productLimit)||productLimit<1||productLimit>100)throw fail('商品查询或分页参数无效。');
  return {from,to,dateBasis,metric,topN,productQuery,productPage,productLimit};
}
function blank(){return {sales:0,refundAmount:0,refundReversal:0,orderCount:0,quantity:0,missingQuantityCount:0,manualCorrectionCount:0};}
function node(meta){return {...meta,...blank(),_orders:new Set(),_days:new Map()};}
function dayNode(row,date){if(!row._days.has(date))row._days.set(date,{...blank(),_orders:new Set()});return row._days.get(date);}
function addOrder(row,date,id,quantity,missing=0){
  for(const target of [row,dayNode(row,date)]){target._orders.add(id);target.orderCount=target._orders.size;target.quantity+=quantity;target.missingQuantityCount+=missing;}
}
function addMoney(row,date,category,amount,manual){
  const field=category==='sale'?'sales':amount<0?'refundAmount':'refundReversal',value=category==='sale'?amount:Math.abs(amount);
  for(const target of [row,dayNode(row,date)]){target[field]=round(target[field]+value);if(manual)target.manualCorrectionCount++;}
}
function metricValue(row,metric){return metric==='quantity'&&row.missingQuantityCount?null:row[metric];}
function rankRows(rows,metric){
  const sorted=rows.map(row=>({...row,value:metricValue(row,metric)})).sort((a,b)=>(b.value??-Infinity)-(a.value??-Infinity)||text(a.id).localeCompare(text(b.id)));
  let prior=null,rank=null;
  return sorted.map((row,index)=>{if(row.value==null||row.value<=0)rank=null;else if(row.value!==prior)rank=index+1;prior=row.value;return {...row,rank};});
}
function publicRow(row){const {_orders,_days,...result}=row;return result;}
function seriesFor(all,ranked,dates,metric,topN){
  const selected=ranked.filter(row=>row.rank!==null).slice(0,topN),values=new Map(selected.map(row=>[row.id,{id:row.id,shopId:row.shopId,sku:row.sku,name:row.name,points:[]} ]));
  const activeDays=new Map();
  for(const row of all)for(const [date,value] of row._days){if(!activeDays.has(date))activeDays.set(date,[]);activeDays.get(date).push({id:row.id,...value});}
  // Rank against every observed item, not only the displayed top N.
  for(const date of dates){
    const daily=new Map(rankRows(activeDays.get(date)||[],metric).map(row=>[row.id,row]));
    for(const item of values.values()){const value=daily.get(item.id);item.points.push({date,rank:value?.rank??null,value:value?value.value:0});}
  }
  return [...values.values()];
}

function rankingRows(store,shop,{from,to,dateBasis}){
  if(shop.platform==='wb'&&store.hasWbReportAmounts('live')){
    const merged=store.entries('live');
    const accountingOrders=dateBasis==='order'?store.accountingOrders('live',merged):[];
    const orders=accountingOrders.filter(o=>o.orderDate>=from&&o.orderDate<=to);
    const postings=new Set(orders.map(o=>o.postingNumber));
    const entries=merged.filter(e=>['sale','refund'].includes(e.category)&&(dateBasis==='order'?postings.has(e.postingNumber):e.date>=from&&e.date<=to));
    const sales=Map.groupBy(entries.filter(e=>e.category==='sale'&&Number(e.amount)>0&&e.sku),e=>e.postingNumber);
    for(const order of orders){
      if(order.orderDateSource!=='wb.report.orderDate'||order.products?.length)continue;
      order.products=(sales.get(order.postingNumber)??[]).map(e=>({sku:e.sku,offerId:e.offerId,name:e.name,
        quantity:e.quantitySource==='finance'?e.quantity:null}));
    }
    return {orders,entries};
  }
  const orders=dateBasis==='order'?store.db.prepare('SELECT value FROM order_meta WHERE mode=? AND order_date>=? AND order_date<=?').all('live',from,to).map(row=>JSON.parse(row.value)):[];
  const records=dateBasis==='accrual'
    ?store.db.prepare("SELECT value FROM entries WHERE mode=? AND date>=? AND date<=? AND json_extract(value,'$.category') IN ('sale','refund')").all('live',from,to)
    :store.db.prepare("SELECT e.value FROM entries e JOIN order_meta o ON o.mode=e.mode AND o.posting_number=json_extract(e.value,'$.postingNumber') WHERE e.mode=? AND o.order_date>=? AND o.order_date<=? AND json_extract(e.value,'$.category') IN ('sale','refund')").all('live',from,to);
  return {orders,entries:records.map(row=>JSON.parse(row.value))};
}
export function loadRankingDataset(store,shop,{from,to,dateBasis}){
  const {orders,entries}=rankingRows(store,shop,{from,to,dateBasis});
  const financeRanges=[...store.get('automaticFinanceCoverage',[]).map(row=>({from:row.from,to:row.to})),...store.db.prepare('SELECT date_from AS "from",date_to AS "to" FROM raw_sync WHERE date_to>=? AND date_from<=?').all(from,to)];
  const orderRanges=[...store.get('automaticOrderCoverage',[]),...store.db.prepare('SELECT coverage FROM order_sync WHERE date_to>=? AND date_from<=?').all(from,to).flatMap(row=>JSON.parse(row.coverage).segments||[])];
  const schemas=shop.platform==='ozon'?['FBS','FBO']:[shop.platform==='wb'?'WB':'YANDEX'];
  const coverageFor=covered=>{let missingDays=0,firstMissing=null;for(let time=Date.parse(from);time<=Date.parse(to);time+=DAY){const date=new Date(time).toISOString().slice(0,10);if(!covered(date)){missingDays++;firstMissing??=date;}}return {complete:missingDays===0,missingDays,firstMissing};};
  const financeCoverage=coverageFor(date=>financeRanges.some(row=>row.from<=date&&row.to>=date)),orderCoverage=coverageFor(date=>schemas.every(schema=>orderRanges.some(row=>row.complete&&row.deliverySchema===schema&&row.from<=date&&row.to>=date)));
  const lastSync=store.get('lastSync'),lastOrderSync=store.get('lastOrderSync');
  const reportUpdates=shop.platform==='wb'?[wbDailyState(store).lastReadAt,...store.verifiedWbPortalReports().map(r=>r.verifiedAt)]:[];
  const dataUpdatedAt=[...reportUpdates,lastSync?.at,lastOrderSync?.at,store.db.prepare('SELECT MAX(created_at) at FROM management_audit').get()?.at].filter(Boolean).sort().at(-1)||null;
  return {shop,orders,entries,lastSync,lastOrderSync,dataUpdatedAt,coverage:{complete:financeCoverage.complete&&(dateBasis!=='order'||orderCoverage.complete),finance:financeCoverage,orders:orderCoverage}};
}
export function buildInternalRankings(datasets,options){
  const {from,to,dateBasis,metric,topN,productQuery='',productPage=1,productLimit=50}=options,inRange=date=>validDay(date)&&date>=from&&date<=to;
  const dates=[];for(let time=Date.parse(from);time<=Date.parse(to);time+=DAY)dates.push(new Date(time).toISOString().slice(0,10));
  const stores=[],skuShops=[],warnings=[];
  for(const {shop,entries=[],orders=[],lastSync,lastOrderSync,dataUpdatedAt=null,coverage=null} of datasets){
    const store=node({id:shop.id,shopId:shop.id,name:shop.name,platform:shop.platform,lastSync:lastSync?.at||lastSync?.syncedAt||null,lastOrderSync:lastOrderSync?.at||lastOrderSync?.syncedAt||null,dataUpdatedAt,coverage}),skuRows=new Map(),metadata=new Map(orders.map(order=>[text(order.postingNumber),order]));
    let missingOrderDateCount=0,missingSkuEntryCount=0,cancelledOrderCount=0,unsupportedCurrencyCount=0,netPayoutFallbackCount=0;
    const skuRow=(sku,extra={})=>{if(!sku)return null;if(!skuRows.has(sku))skuRows.set(sku,node({id:idFor(shop.id,sku),shopId:shop.id,sku,offerId:text(extra.offerId),name:text(extra.name)||sku,platform:shop.platform}));return skuRows.get(sku);};
    if(dateBasis==='order')for(const order of metadata.values()){
      if(!inRange(order.orderDate))continue;
      if(canceled(order.status||order.orderStatus)){cancelledOrderCount++;continue;}
      let quantity=0,missing=0;
      const products=new Map();
      for(const product of order.products||[]){
        const sku=text(product.sku)||text(product.offerId),known=Number.isSafeInteger(product.quantity)&&product.quantity>0;
        quantity+=known?product.quantity:0;missing+=known?0:1;
        if(!sku)continue;
        if(!products.has(sku))products.set(sku,{...product,quantity:0,missing:0});
        products.get(sku).quantity+=known?product.quantity:0;products.get(sku).missing+=known?0:1;
      }
      if(!order.products?.length)missing++;
      addOrder(store,order.orderDate,text(order.postingNumber),quantity,missing);
      for(const [sku,product] of products)addOrder(skuRow(sku,product),order.orderDate,text(order.postingNumber),product.quantity,product.missing);
    }
    const seen=new Map();
    for(const entry of entries){
      if(!['sale','refund'].includes(entry.category))continue;
      const entryId=text(entry.id);if(!entryId)throw fail('真实流水缺少编号，无法安全计算排名。');
      const encoded=JSON.stringify([entry.date,entry.postingNumber,entry.sku,entry.offerId,entry.category,entry.amount,entry.quantity,entry.currency]);
      if(seen.has(entryId)){if(seen.get(entryId)!==encoded)throw fail('真实流水编号冲突，排名暂不可计算。');continue;}seen.set(entryId,encoded);
      if(text(entry.currency||'RUB').toUpperCase()!=='RUB'){unsupportedCurrencyCount++;continue;}
      const order=metadata.get(text(entry.postingNumber)),date=dateBasis==='order'?order?.orderDate:text(entry.date).slice(0,10);
      if(dateBasis==='order'&&!validDay(date)){missingOrderDateCount++;continue;}if(!inRange(date))continue;
      if(entry.amount==null||entry.amount===''||!Number.isFinite(Number(entry.amount)))throw fail('真实流水金额无效，排名暂不可计算。');
      const amount=round(Number(entry.amount)),category=entry.category==='sale'&&amount<0?'refund':entry.category;
      if(shop.platform==='wb'&&text(entry.rawType).includes('缺少可用零售金额'))netPayoutFallbackCount++;
      if(!Number.isSafeInteger(Math.round(amount*100)))throw fail('真实流水金额超出安全精度。');
      addMoney(store,date,category,amount,Boolean(entry.manualCorrection));
      const matches=order?.products?.filter(product=>(entry.sku&&text(product.sku)===text(entry.sku))||(!entry.sku&&entry.offerId&&text(product.offerId)===text(entry.offerId)))||[];
      const product=matches.length===1?matches[0]:null;
      const sku=text(entry.sku)||text(product?.sku)||text(entry.offerId),item=skuRow(sku,{...entry,name:entry.name||product?.name,offerId:entry.offerId||product?.offerId});
      if(item)addMoney(item,date,category,amount,Boolean(entry.manualCorrection));else missingSkuEntryCount++;
      if(dateBasis==='accrual'&&category==='sale'&&amount>0){
        const known=Number.isSafeInteger(entry.quantity)&&entry.quantity>0&&['finance','posting'].includes(entry.quantitySource),posting=text(entry.postingNumber);
        // In accrual mode, counts refer to positive sale postings and their
        // platform sale-line quantities. Fees/refunds never manufacture orders.
        if(posting){addOrder(store,date,posting,known?entry.quantity:0,known?0:1);if(item)addOrder(item,date,posting,known?entry.quantity:0,known?0:1);}
        else store.missingQuantityCount++;
      }
    }
    store.cancelledOrderCount=cancelledOrderCount;store.missingSkuEntryCount=missingSkuEntryCount;store.missingOrderDateCount=missingOrderDateCount;
    if(missingOrderDateCount)warnings.push(`${shop.name}：${missingOrderDateCount} 条销售/退款流水缺少真实下单日期，未参与按下单日排名。`);
    if(missingSkuEntryCount)warnings.push(`${shop.name}：${missingSkuEntryCount} 条销售/退款流水无 SKU，计入店铺金额但不分摊给商品。`);
    if(unsupportedCurrencyCount)warnings.push(`${shop.name}：${unsupportedCurrencyCount} 条非 RUB 流水未混入排名。`);
    if(netPayoutFallbackCount)warnings.push(`${shop.name}：${netPayoutFallbackCount} 条 WB 流水缺少零售金额，原账本按实际净货款记录；不能把此金额当完整商品零售额。`);
    if(store.missingQuantityCount)warnings.push(`${shop.name}：平台数量缺失，商品数量排名留空；未按 1 件补算。`);
    if(!coverage?.complete)warnings.push(`${shop.name}：所选日期尚未确认完整覆盖，排名仅反映已同步的数据，不能代表该店全部经营情况。`);
    if(shop.platform==='yandex')warnings.push(`${shop.name}：Yandex 销售金额为已登记的实际付款流水，不是订单 GMV；待结算付款和官方类目 GMV 不混入销售排名。`);
    const all=[...skuRows.values()],ranked=rankRows(all,metric),query=productQuery.toLocaleLowerCase(),matched=query?ranked.filter(row=>[row.sku,row.offerId,row.name].some(value=>text(value).toLocaleLowerCase().includes(query))):ranked;
    const pages=Math.max(1,Math.ceil(matched.length/productLimit)),page=Math.min(productPage,pages);
    skuShops.push({shopId:shop.id,name:shop.name,platform:shop.platform,dataUpdatedAt,coverage,total:all.length,matched:matched.length,page,pageSize:productLimit,pages,rows:matched.slice((page-1)*productLimit,page*productLimit).map(publicRow),series:seriesFor(all,matched,dates,metric,topN),truncated:matched.length>productLimit});stores.push(store);
  }
  const ranked=rankRows(stores,metric);
  return {scope:'selected-authorized-shops',dataUpdatedAt:stores.map(row=>row.dataUpdatedAt).filter(Boolean).sort().at(-1)||null,metricLabel:metric==='orderCount'&&dateBasis==='accrual'?'有销售入账的订单数':metrics[metric],notes:[
    '这是所选已绑定店铺之间、或单店商品之间的内部排序，不是平台全站或类目官方名次。',
    '销售额与退款使用真实已登记 RUB 流水，不包含暂估金额；销售额未减退款，退款支出和退款返还分列。',
    dateBasis==='order'?'按真实下单日期归属。订单数和商品数量剔除已取消订单，保留未入账的真实订单；金额只采用该批订单已有的真实流水。无法关联真实下单日期的流水不纳入，不用入账日替代。':'按流水入账日期归属。订单数是有正向销售入账的唯一订单数，数量采用销售流水提供的可靠数量。',
    '每日名次按当天指标在完整统计集合中排序，走势图仅显示本期前 N 项；并列用竞赛名次，零值和缺失值不编造名次。',
    '未关联 SKU 的金额不分摊；广告、平台费用和利润未强行分摊到商品。人工更正流水在计数中单独标记。'
  ],warnings,storeRows:ranked.map(publicRow),storeSeries:seriesFor(stores,ranked,dates,metric,topN),skuShops};
}

export const OFFICIAL_SOURCES={
  ozon:{source:'Ozon 商品搜索分析',url:'https://seller.ozon.ru/',documentationUrl:'https://dev.ozon.ru/news/512-Novye-metody-dlia-raboty-s-analitikoi-po-zaprosam-tovarov-v-Seller-API/',scope:'商品在搜索查询中的位置，不等同于全平台销量排名',notes:'搜索分析受平台权限与 Premium 订阅影响；这里只展示成功取得的官方搜索资料，不以内部销量排序代替。'},
  wb:{source:'Wildberries 商品搜索查询报告',url:'https://seller.wildberries.ru/',documentationUrl:'https://dev.wildberries.cn/docs/openapi/analytics',scope:'商品在搜索查询中的平均位置，不等同于全平台销量排名',notes:'搜索报告要求 Analytics 权限及 Джем（Jam）订阅；这里只展示成功取得的官方搜索资料，不以内部销量排序代替。'},
  yandex:{source:'Yandex 官方类目竞争位置报告',url:'https://partner.market.yandex.ru/',documentationUrl:'https://yandex.ru/dev/market/partner-api/doc/ru/reference/reports/generateCompetitorsPositionReport',scope:'商家 business 账户在指定类目中的竞争名次，非单 campaign 店铺名次，也非单 SKU 销量名次',notes:'需指定平台类目 ID。普通权限最多最近 90 天、每 10 分钟生成一次；-1 代表当天无该类目订单，显示无名次。'}
};
export function officialProductAccountKey(store,platform){
  const settings=store.get('settings',{}),id=platform==='ozon'?text(settings.clientId):text(settings.accountId);
  return createHash('sha256').update(JSON.stringify([platform,id||store.get('encryptedApiKey',null)])).digest('hex');
}
export function recentRankingSkus(store,platform){
  const rows=store.db.prepare(`SELECT json_extract(p.value,'$.sku') AS sku,count(*) AS n
    FROM (SELECT value FROM order_meta WHERE mode='live' ORDER BY order_date DESC LIMIT 600) recent,
    json_each(recent.value,'$.products') p WHERE p.type='object'
    GROUP BY sku ORDER BY n DESC,sku LIMIT 100`).all();
  const skus=rows.map(row=>text(row.sku)).filter(sku=>platform==='yandex'?sku.length>0&&sku.length<=250:/^[1-9]\d{0,15}$/.test(sku));
  return skus.length||platform!=='wb'?skus:wbDailyRankingSkus(store);
}
export function wbDailyRankingSkus(store){
  if(!wbDailyState(store).lastReadAt)return [];
  const cfg=store.get('settings',{}),market=cfg.wbSellerMarket==='cn'?'cn':'ru';
  const rows=store.db.prepare(`SELECT json_extract(parts,'$[0].sku') sku,count(*) n FROM (
    SELECT parts FROM wb_daily_finance WHERE market=? AND seller=? ORDER BY date DESC LIMIT 600)
    GROUP BY sku ORDER BY n DESC,sku LIMIT 100`).all(market,String(cfg.accountId??''));
  return rows.map(row=>text(row.sku)).filter(sku=>/^[1-9]\d{0,15}$/.test(sku));
}
export function normalizeOfficialProductRankings(result,{platform,platformSku,keyword,from,to,observedAt=new Date().toISOString()}){
  if(!['ozon','wb'].includes(platform)||!Array.isArray(result?.series)||result.series.length>20)throw fail('平台搜索排名响应结构未确认，原历史保留。');
  const rows=[];
  for(const input of result.series){
    if(!Array.isArray(input.points)||input.points.length>366)throw fail('平台搜索排名历史超出支持范围，未保存。');
    if(text(input.platformSku)!==text(platformSku)||text(input.keyword)!==text(keyword))throw fail('平台搜索排名商品或关键词与请求不一致，未保存。');
    const kind=text(input.kind)||'product_search_position',id=idFor(platform,JSON.stringify([text(platformSku),text(keyword),kind]));
    const seen=new Map();
    for(const point of input.points){
      if(!validDay(point.date)||point.date<from||point.date>to||(point.rank!==null&&(!Number.isFinite(point.rank)||point.rank<1)))throw fail('平台搜索排名日期或位置未确认，未保存。');
      if(point.orders!==undefined&&point.orders!==null&&(!Number.isSafeInteger(point.orders)||point.orders<0))throw fail('平台搜索排名订单数量未确认，未保存。');
      const row={id,platform,platformSku:text(platformSku),keyword:text(keyword),kind,name:text(input.name||input.label)||text(platformSku)+' · '+text(keyword),rankLabel:text(input.rankLabel)||'平均搜索位置',valueLabel:text(input.valueLabel||input.rankLabel)||'平均搜索位置',date:point.date,rank:point.rank,orders:point.orders??null,observedAt,sourcePeriod:platform==='ozon'?{from:point.date,to:point.date}:{from,to},source:text(result.source)||OFFICIAL_SOURCES[platform].source,sourceUrl:text(result.sourceUrl)||OFFICIAL_SOURCES[platform].documentationUrl,scope:text(result.scope)||OFFICIAL_SOURCES[platform].scope,notes:Array.isArray(result.notes)?result.notes.map(text).join('；'):text(result.notes),historyKind:text(result.historyKind)||'official-reported-history'};
      if(seen.has(row.date)&&JSON.stringify(seen.get(row.date))!==JSON.stringify(row))throw fail('平台搜索排名同一天存在冲突，未保存。');seen.set(row.date,row);
    }
    rows.push(...seen.values());
  }
  return rows;
}
export function saveOfficialProductRankings(store,rows,{platform,platformSku,keyword,from,to,accountKey}){
  store.transaction(()=>{
    store.db.exec('CREATE TABLE IF NOT EXISTS official_product_rank_snapshots(account_id TEXT NOT NULL,series_id TEXT NOT NULL,date TEXT NOT NULL,platform_sku TEXT NOT NULL,keyword TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(account_id,series_id,date))');
    // Ozon may show only a subset of search terms depending on the account tier.
    // Refresh confirmed days individually, so a missing term cannot erase prior observations.
    if(platform!=='ozon')store.db.prepare('DELETE FROM official_product_rank_snapshots WHERE account_id=? AND platform_sku=? AND keyword=? AND date>=? AND date<=?').run(accountKey,text(platformSku),text(keyword),from,to);
    const insert=store.db.prepare('INSERT OR REPLACE INTO official_product_rank_snapshots VALUES(?,?,?,?,?,?)');
    for(const row of rows){if(row.platform!==platform)throw fail('平台搜索排名来源不一致。');insert.run(accountKey,row.id,row.date,text(platformSku),text(keyword),JSON.stringify(row));}
  });
}
export function readOfficialRankings(store,shop,{from,to}){
  const source=OFFICIAL_SOURCES[shop.platform],settings=store.get('settings',{});
  const exists=shop.platform==='yandex'&&store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='official_rank_snapshots'").get();
  const rows=exists?store.db.prepare('SELECT value FROM official_rank_snapshots WHERE account_id=? AND date>=? AND date<=? ORDER BY date,category_id').all(text(settings.businessId),from,to).map(row=>JSON.parse(row.value)):[];
  const groups=new Map();let updatedAt=null;
  for(const row of rows){const key=row.categoryId;if(!groups.has(key))groups.set(key,{id:'yandex-category-'+key,name:'类目 '+key,categoryId:key,valueLabel:'官方类目名次',scope:source.scope,points:[]});groups.get(key).points.push({date:row.date,rank:row.rank,value:row.rank,sellersCount:row.sellersCount,gmv:row.gmv,observedAt:row.observedAt,sourcePeriod:row.sourcePeriod});if(!updatedAt||row.observedAt>updatedAt)updatedAt=row.observedAt;}
  if(['ozon','wb'].includes(shop.platform)&&store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='official_product_rank_snapshots'").get()){
    const saved=store.db.prepare('SELECT value FROM official_product_rank_snapshots WHERE account_id=? AND date>=? AND date<=? ORDER BY date,series_id').all(officialProductAccountKey(store,shop.platform),from,to).map(row=>JSON.parse(row.value));
    for(const row of saved){
      if(!groups.has(row.id))groups.set(row.id,{id:row.id,name:row.name,kind:row.kind,platformSku:row.platformSku,keyword:row.keyword,rankLabel:row.rankLabel,valueLabel:row.valueLabel,scope:row.scope,source:row.source,sourceUrl:row.sourceUrl,notes:row.notes,historyKind:row.historyKind,points:[]});
      groups.get(row.id).points.push({date:row.date,rank:row.rank,value:row.rank,orders:row.orders,observedAt:row.observedAt,sourcePeriod:row.sourcePeriod});if(!updatedAt||row.observedAt>updatedAt)updatedAt=row.observedAt;
    }
  }
  const series=[...groups.values()].sort((a,b)=>a.id.localeCompare(b.id)).slice(0,50);
  const readStoreSeries={ozon:readOzonStoreRankings,wb:readWbStoreRankings}[shop.platform];
  const storeSeries=readStoreSeries?readStoreSeries(store,shop,{from,to}):[];
  for(const item of storeSeries)for(const point of item.points)if(!updatedAt||point.observedAt>updatedAt)updatedAt=point.observedAt;
  const available=series.some(item=>item.points.some(point=>point.rank>=1))||storeSeries.length>0;
  const job=store.get('officialRankingState',null),defaultScope=shop.platform==='yandex'?'store':'sku';
  const jobs=job?{[job.scope||defaultScope]:job}:{};
  const portal=shop.platform==='ozon'&&store.get('officialStorePortal:'+text(settings.clientId),null);
  if(portal?.message)jobs.store={scope:'store',status:'portal',message:portal.message,completedAt:portal.observedAt};
  return {shopId:shop.id,name:shop.name,platform:shop.platform,...source,status:available?'available':'not_fetched',available,updatedAt,series,storeSeries,latest:series.map(row=>({categoryId:row.categoryId,platformSku:row.platformSku,keyword:row.keyword,...row.points.at(-1)})),canSync:true,historyKind:shop.platform==='yandex'?'official-daily-report':'official-reported-history',job,jobs,suggestedSku:shop.platform==='yandex'?'':recentRankingSkus(store,shop.platform)[0]||'',suggestedCategoryId:shop.platform==='yandex'?(job?.categoryId||series[0]?.categoryId||''):''};
}
export function normalizeYandexOfficialRankings({sheets,categoryId,businessId,from,to,reportId,observedAt=new Date().toISOString()}){
  if(!/^[1-9]\d*$/.test(text(categoryId))||!Number.isSafeInteger(Number(categoryId))||!/^[1-9]\d*$/.test(text(businessId)))throw fail('官方排名类目或账户标识无效。');
  const input=sheets?.['competitors_position.json'];if(!Array.isArray(input)||input.length>400)throw fail('Yandex 官方排名报告结构未确认，原排名保留。');
  const rows=new Map();
  for(const raw of input){
    const date=raw.day,position=raw.position,sellersCount=raw.sellersCount,gmv=raw.gmv;
    if(!validDay(date)||date<from||date>to||!Number.isSafeInteger(position)||(position!==-1&&position<1)||!Number.isSafeInteger(sellersCount)||sellersCount<0||(position>0&&position>sellersCount)||!Number.isFinite(gmv)||gmv<0)throw fail('Yandex 官方排名包含未确认的日期或指标，未保存该批排名。');
    const row={date,rank:position===-1?null:position,sellersCount,gmv,categoryId:text(categoryId),businessId:text(businessId),reportId:text(reportId),observedAt,sourcePeriod:{from,to},source:'yandex-competitors-position',historyKind:'official-daily-report'};
    if(rows.has(date)&&JSON.stringify(rows.get(date))!==JSON.stringify(row))throw fail('Yandex 官方排名同一天存在冲突，未保存该批排名。');rows.set(date,row);
  }
  return [...rows.values()].sort((a,b)=>a.date.localeCompare(b.date));
}
export function saveOfficialRankings(store,rows,{businessId,categoryId,from,to}){
  // The table is created only after a real, validated platform response. Failed
  // requests never create invented observations or erase historical rankings.
  store.transaction(()=>{
    store.db.exec('CREATE TABLE IF NOT EXISTS official_rank_snapshots(account_id TEXT NOT NULL,category_id TEXT NOT NULL,date TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(account_id,category_id,date))');
    store.db.prepare('DELETE FROM official_rank_snapshots WHERE account_id=? AND category_id=? AND date>=? AND date<=?').run(text(businessId),text(categoryId),from,to);
    const insert=store.db.prepare('INSERT INTO official_rank_snapshots VALUES(?,?,?,?)');
    for(const row of rows)insert.run(text(businessId),text(categoryId),row.date,JSON.stringify(row));
  });
}
