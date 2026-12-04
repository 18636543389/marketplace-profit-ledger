const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const numeric=value=>typeof value==='number'&&Number.isFinite(value);
const metrics={sales:['已登记销售额','RUB'],orderCount:['平台订单量','单'],quantity:['平台商品件数','件'],refundAmount:['实际退款金额','RUB']};
const number=value=>numeric(value)?value.toLocaleString('zh-CN',{maximumFractionDigits:2}):'—';
const colors=['#315cf5','#008c7b','#b77829','#9354ad','#e05a59','#4299c0','#638c2f','#a85b78','#7062c9','#69869c'];
const ozonStorePortal='https://seller.ozonru.cn/app/analytics/what-to-sell/competitive-position';
const ozonProductPortal='https://seller.ozon.ru/app/analytics/what-to-sell/ozon-bestsellers';
const ozonProductHelp='https://seller.ozon.ru/media/news/dobavili-razdel-tovary-na-ozon-v-mobilnoe-prilozhenie-ru/';
const internalProductLink='<button type="button" class="btn small" id="ranking-show-shop-products">查看本店商品经营走势</button>';
const platform=value=>({ozon:'Ozon',wb:'Wildberries',yandex:'Yandex Market'})[value]||value;
const today=()=>new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Moscow',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
const safeUrl=value=>{try{const url=new URL(value);return ['https:','http:'].includes(url.protocol)&&!url.username&&!url.password?url.href:null;}catch{return null;}};
function notes(values){return (Array.isArray(values)?values:values?[values]:[]).map(value=>`<li>${esc(value)}</li>`).join('');}

export function rankingChart(series,{metric='sales',official=false,officialKind='category',from,to}={}){
 const visible=series.slice(0,10),points=visible.flatMap(item=>(item.points||[]).filter(point=>numeric(point.rank)&&point.rank>=1));
 if(!points.length)return '<div class="ranking-chart-empty">所选范围暂无有效名次历史。没有名次的日期不补值、不连接为真实排名。</div>';
 const dates=[...new Set(points.map(point=>point.date))].sort(),first=Date.parse(from||dates[0]),last=Date.parse(to||dates.at(-1)),span=Math.max(86400000,last-first);
 const width=920,left=60,right=24,top=22,bottom=220,height=255,maxRank=Math.max(2,...points.map(point=>point.rank));
 const x=date=>left+(Date.parse(date)-first)/span*(width-left-right),y=rank=>top+(rank-1)/(maxRank-1)*(bottom-top);
 const isSearch=official&&officialKind==='search';
 const paths=visible.map((item,index)=>{const valid=(item.points||[]).filter(point=>numeric(point.rank)&&point.rank>=1).sort((a,b)=>a.date.localeCompare(b.date));let previous;const path=valid.map(point=>{const connected=previous&&(officialKind==='store'?Date.parse(point.sourcePeriod?.from)-Date.parse(previous.sourcePeriod?.to)===86400000:Date.parse(point.date)-Date.parse(previous.date)===86400000);previous=point;return `${connected?'L':'M'}${x(point.date)},${y(point.rank)}`;}).join(' ');return `<path d="${path}" stroke="${colors[index]}" class="ranking-line"/>${valid.map(point=>{const metricText=official?(isSearch?`${item.rankLabel||item.valueLabel||'平均搜索位置'} ${number(point.rank)} 位${item.platformSku?' · 平台商品 '+item.platformSku:''}${item.keyword?' · 关键词 '+item.keyword:''}`:officialKind==='store'?`第 ${number(point.rank)} 名 · 参与卖家 ${number(point.sellersCount)} 家`:`第 ${number(point.rank)} 名 · 官方类目销售额 ${number(point.gmv)} RUB · 竞争商家 ${number(point.sellersCount)} 家`):`第 ${number(point.rank)} 名 · ${metrics[metric][0]} ${number(point.value)} ${metrics[metric][1]}`;const text=`${point.date} · ${item.name||item.label||item.sku||item.id} · ${metricText}${point.observedAt?' · 获取于 '+point.observedAt:''}${point.sourcePeriod?' · 来源期间 '+point.sourcePeriod.from+' 至 '+point.sourcePeriod.to:''}`;return `<circle cx="${x(point.date)}" cy="${y(point.rank)}" r="3" fill="${colors[index]}" tabindex="0" data-ranking-tip="${esc(text)}"><title>${esc(text)}</title></circle>`;}).join('')}`;}).join('');
 const ticks=[...new Set([1,Math.max(1,Math.round(maxRank/2)),maxRank])];
 return `<div class="ranking-chart" role="group" aria-label="${official?'平台官方':'经营数据'}每日${isSearch?'搜索位置':'名次'}走势，第 1 ${isSearch?'位':'名'}在上方"><div class="ranking-chart-legend">${visible.map((item,index)=>`<span><i style="background:${colors[index]}"></i>${esc(item.name||item.label||item.sku||item.id)}</span>`).join('')}</div><svg viewBox="0 0 ${width} ${height}" class="ranking-svg">${ticks.map(rank=>`<line x1="${left}" x2="${width-right}" y1="${y(rank)}" y2="${y(rank)}" class="ranking-grid"/><text x="${left-10}" y="${y(rank)+4}" text-anchor="end">${isSearch?number(rank)+' 位':'第 '+number(rank)+' 名'}</text>`).join('')}${paths}<text x="${left}" y="${height-8}">${esc(from||dates[0])}</text><text x="${width-right}" y="${height-8}" text-anchor="end">${esc(to||dates.at(-1))}</text></svg><div class="ranking-tooltip" role="status" hidden></div></div>`;
}
export function createRankings({api,getContext,shopPlatformName=shop=>shop.platformName||platform(shop.platform)}){
 let root=null,result=null,filters=null,loading=false,error='',activeTab='internal',dimension='stores',skuShop='',chosen=[],officialShop='',officialSeries='',sequence=0,epoch=0,controller=null,productQuery='',productPage=1;
 const officialDrafts=new Map(),jobMessages=new Map(),pendingJobs=new Set(),submittedQueries=new Map();
 let officialRange,officialRecord=null,officialError='',officialRequest=0,officialController=null,pollTimer=null;
 const $=selector=>root?.querySelector(selector);
 function stopOfficialRead(){officialRequest++;officialController?.abort();clearTimeout(pollTimer);pollTimer=null;}
 function reset(){epoch++;sequence++;controller?.abort();stopOfficialRead();root=null;result=null;filters=null;chosen=[];error='';loading=false;activeTab='internal';dimension='stores';productQuery='';productPage=1;officialShop='';officialSeries='';officialRecord=null;officialError='';officialDrafts.clear();jobMessages.clear();pendingJobs.clear();submittedQueries.clear();}
 async function mount(target){root=target;const context=getContext();if(!filters){filters={from:context.from,to:context.to,dateBasis:context.dateBasis||'order',metric:'sales',topN:5,shopIds:context.selectedShopIds?.length?[...context.selectedShopIds]:context.shops.map(shop=>shop.id)};officialRange={from:filters.from,to:filters.to};officialShop=context.shops.find(s=>filters.shopIds.includes(s.id))?.id||context.shops[0]?.id||'';paint();await load();}else paint();}
 async function load(){
  if(!filters.shopIds.length){error='请至少选择一家可查看的店铺。';paint();return;}
  const id=++sequence,generation=epoch;controller?.abort();controller=new AbortController();loading=true;error='';result=null;paint();
  const query=new URLSearchParams({from:filters.from,to:filters.to,dateBasis:filters.dateBasis,metric:filters.metric,topN:String(filters.topN),productQuery,productPage:String(productPage),productLimit:'50'});for(const shop of filters.shopIds)query.append('shopId',shop);
  try{const data=await api('/api/rankings?'+query,'GET',undefined,{signal:controller.signal});if(id!==sequence||generation!==epoch)return;result=data;chosen=[];if(!data.internal?.skuShops?.some(shop=>shop.shopId===skuShop))skuShop=data.internal?.skuShops?.[0]?.shopId||'';}
  catch(problem){if(id!==sequence||generation!==epoch)return;error=problem.message;}
  finally{if(id===sequence&&generation===epoch){loading=false;paint();}}
 }
 function filterView(){const shops=getContext().shops;return `<form id="ranking-filters" class="panel ranking-filters"><div class="ranking-filter-row"><label>开始日期<input name="from" type="date" required value="${esc(filters.from)}"></label><label>结束日期<input name="to" type="date" required value="${esc(filters.to)}"></label><label>日期口径<select name="dateBasis"><option value="order" ${filters.dateBasis==='order'?'selected':''}>按下单时间</option><option value="accrual" ${filters.dateBasis==='accrual'?'selected':''}>按入账时间</option></select></label><label>内部排名指标<select name="metric">${Object.entries(metrics).map(([value,[name]])=>`<option value="${value}" ${filters.metric===value?'selected':''}>${name}</option>`).join('')}</select></label><label>展示数量<select name="topN">${[5,10].map(value=>`<option ${filters.topN===value?'selected':''}>${value}</option>`).join('')}</select></label><button class="btn primary" ${loading?'disabled':''}>应用筛选</button></div><div class="ranking-presets">最近 ${[30,90,180,365].map(days=>`<button type="button" class="btn small" data-ranking-days="${days}">${days} 天</button>`).join('')}<span>莫斯科日期 · 含今天</span></div><details class="ranking-shop-select"><summary>参与比较的店铺（${filters.shopIds.length} / ${shops.length}）</summary><div class="ranking-shop-actions"><button class="text-button" type="button" data-ranking-select="all">全选</button><button class="text-button" type="button" data-ranking-select="clear">清空</button></div><div>${shops.map(shop=>`<label><input type="checkbox" name="shopId" value="${esc(shop.id)}" ${filters.shopIds.includes(shop.id)?'checked':''}>${esc(shopPlatformName(shop))} · ${esc(shop.name)}${shop.readOnly?'（子账号只读）':''}</label>`).join('')}</div></details></form>`;}
 function seriesSelection(series){const selected=chosen.length?series.filter(item=>chosen.includes(String(item.id))):series.slice(0,filters.topN);return {selected,control:`<details class="ranking-series-select"><summary>选择走势图中的店铺 / SKU（最多 10 条）</summary>${series.slice(0,10).map(item=>`<label><input type="checkbox" data-ranking-series="${esc(item.id)}" ${selected.some(current=>current.id===item.id)?'checked':''}>${esc(item.name||item.label||item.sku||item.id)}</label>`).join('')}</details>`};}
 function coverageView(item){
  const coverage=item?.coverage;
  return `<div class="ranking-coverage"><span>数据更新时间：${esc(item?.dataUpdatedAt||'尚无同步记录')}</span><span>${coverage?coverage.complete?'所选日期数据覆盖完整':`所选日期覆盖不完整：财务缺 ${number(coverage.finance?.missingDays)} 天，订单缺 ${number(coverage.orders?.missingDays)} 天`:'当前未提供覆盖证明，不能视为全量数据'}</span></div>`;
 }
 function internalView(){
  const data=result.internal||{},shop=data.skuShops?.find(item=>item.shopId===skuShop),isStores=dimension==='stores',rows=isStores?data.storeRows||[]:shop?.rows||[],series=isStores?data.storeSeries||[]:shop?.series||[],{selected,control}=seriesSelection(series),metricLabel=data.metricLabel||metrics[filters.metric][0];
  const marks=row=>`${row.manualCorrectionCount?`<span class="ranking-mark">人工更正 ${number(row.manualCorrectionCount)} 条流水</span>`:''}${row.missingQuantityCount?`<span class="ranking-mark">${number(row.missingQuantityCount)} 条商品记录缺数量</span>`:''}`;
  return `<section class="panel ranking-result"><div class="panel-head"><div><h2>经营数据排名</h2><p>只在所选店铺或店内 SKU 之间比较，不能称为平台官方名次。</p></div><span class="tag">平台记录 · 含已标注人工更正</span></div><div class="ranking-scope"><label>比较范围<select id="ranking-dimension"><option value="stores" ${isStores?'selected':''}>所选店铺之间</option><option value="skus" ${!isStores?'selected':''}>单店 SKU 之间</option></select></label>${!isStores?`<label>店铺<select id="ranking-sku-shop">${(data.skuShops||[]).map(item=>`<option value="${esc(item.shopId)}" ${item.shopId===skuShop?'selected':''}>${esc(item.name)}</option>`).join('')}</select></label>`:''}<span>${esc(metricLabel)} · ${esc(filters.from)} 至 ${esc(filters.to)}</span></div>${isStores?`<div class="ranking-coverage">数据更新时间：${esc(data.dataUpdatedAt||'尚无同步记录')}</div>`:coverageView(shop)}<ul class="ranking-notes">${notes(data.notes)}${notes(data.warnings)}<li>未使用暂入账预估利润。缺少可靠 SKU 费用分摊时不提供利润排名；金额、订单量和件数以接口说明的实际口径为准。</li><li>走势图名次按当天指标计算；表格按所选整段期间排名。退款金额高不代表经营更好。指标为 0 或缺数的日期不生成名次。</li></ul>${!isStores?`<form id="ranking-product-search" class="ranking-product-search"><label>搜索任意商品<input name="productQuery" maxlength="120" value="${esc(productQuery)}" placeholder="SKU、商家编码或商品名"></label><button class="btn" type="submit">查询商品</button><button class="btn" type="button" id="ranking-product-clear">清除查询</button><span>搜索和翻页不会改变全店排名。走势图显示匹配商品前 ${filters.topN} 项。</span></form>`:''}${control}${rankingChart(selected,{metric:filters.metric,from:filters.from,to:filters.to})}<div class="table-scroll"><table><thead><tr><th>区间名次</th><th>${isStores?'店铺':'SKU / 商品'}</th><th class="num">${esc(metricLabel)} ${esc(metrics[filters.metric][1])}</th><th class="num">已登记销售 RUB</th><th class="num">订单数</th><th class="num">平台件数</th><th class="num">退款 RUB</th><th class="num">退款冲回 RUB</th><th>${isStores?'同步覆盖':'走势'}</th></tr></thead><tbody>${rows.map(row=>`<tr><td>${numeric(row.rank)?`第 ${number(row.rank)} 名`:'—'}</td><td><strong>${esc(row.name||row.sku||row.id)}</strong><span class="cell-secondary">${esc(isStores?shopPlatformName(row):[row.sku,row.offerId].filter(Boolean).join(' / '))}</span>${marks(row)}</td><td class="num">${number(row.value)}</td><td class="num">${number(row.sales)}</td><td class="num">${number(row.orderCount)}</td><td class="num">${row.missingQuantityCount?`<span class="ranking-mark">不完整</span><span class="cell-secondary">已知 ${number(row.quantity)} 件</span>`:number(row.quantity)}</td><td class="num">${number(row.refundAmount)}</td><td class="num">${number(row.refundReversal)}</td><td>${isStores?coverageView(row):`<button class="text-button" data-ranking-product="${esc(row.sku||row.offerId||row.name)}">查看走势</button>`}</td></tr>`).join('')||'<tr><td colspan="9" class="empty-inline">当前范围没有匹配的真实记录</td></tr>'}</tbody></table></div>${!isStores?`<div class="ranking-pagination"><span>全店 ${number(shop?.total||0)} 个商品，匹配 ${number(shop?.matched??shop?.total??0)} 个 · 第 ${number(shop?.page||1)} / ${number(shop?.pages||1)} 页</span><button class="btn small" data-ranking-page="${(shop?.page||1)-1}" ${(shop?.page||1)<=1?'disabled':''}>上一页</button><button class="btn small" data-ranking-page="${(shop?.page||1)+1}" ${(shop?.page||1)>=(shop?.pages||1)?'disabled':''}>下一页</button></div>`:''}</section>`;
 }
 const officialKey=(shopId,scope)=>shopId+'|'+scope;
 function scopedJob(shop,scope){return shop.jobs?.[scope]||((shop.job?.scope||(shop.platform==='yandex'?'store':'sku'))===scope?shop.job:null);}
 async function readOfficial(clear=false){
  stopOfficialRead();
  if(clear){officialRecord=null;officialSeries='';}
  officialError='';
  if(activeTab==='internal'||!getContext().shops.some(s=>s.id===officialShop)){paint();return;}
  const request=officialRequest,scope=activeTab,shopId=officialShop;
  officialController=new AbortController();
  if(clear)paint();
  try{
   const query=new URLSearchParams({shopId,...officialRange});
   const response=await api('/api/rankings/official?'+query,'GET',undefined,{signal:officialController.signal});
   if(request!==officialRequest)return;
   if(response.shop?.shopId!==shopId)throw new Error('官方排名数据的店铺归属不符。');
   officialRecord=response.shop;
   const job=scopedJob(officialRecord,scope);
   if(job?.running)pollTimer=setTimeout(()=>void readOfficial(),3000);
   else if(job?.status==='completed'||job?.status==='failed'){
    const key=officialKey(shopId,scope),query=submittedQueries.get(key);
    if(query&&job.status==='completed'){
     const match=officialRecord.series?.find(series=>scope==='sku'?String(series.platformSku)===query.platformSku&&(series.keyword||'')===(query.keyword||''):String(series.categoryId)===String(query.categoryId||job.categoryId));
     if(match)officialSeries=match.id;
    }
    submittedQueries.delete(key);jobMessages.delete(key);
   }
  }catch(problem){
   if(request!==officialRequest)return;
   officialRecord=null;officialError=problem.message;
  }
  if(request===officialRequest)paint();
 }
 function officialDraft(shop,selected){
  const key=officialKey(shop.shopId,activeTab);
  if(!officialDrafts.has(key)){
   const end=new Date(Date.parse(today())-(shop.platform==='yandex'?0:3)*86400000).toISOString().slice(0,10),to=officialRange.to<end?officialRange.to:end;
   officialDrafts.set(key,{from:new Date(Date.parse(to)-6*86400000).toISOString().slice(0,10),to,categoryId:selected?.categoryId||shop.suggestedCategoryId||'',platformSku:selected?.platformSku||shop.suggestedSku||'',keyword:selected?.keyword||''});
  }
  return officialDrafts.get(key);
 }
 function officialView(){
  const shops=getContext().shops,shop=officialRecord;
  if(!shops.length)return '<section class="panel ranking-result"><div class="ranking-chart-empty">当前账号尚无可查看的店铺。</div></section>';
  const rankScope=activeTab==='store'?'store':'sku',isSearch=rankScope==='sku';
  const shopSelect=`<label>平台 / 店铺<select id="ranking-official-shop">${shops.map(item=>`<option value="${esc(item.id)}" ${item.id===officialShop?'selected':''}>${esc(shopPlatformName(item))} · ${esc(item.name)}${item.readOnly?'（只读）':''}</option>`).join('')}</select></label>`;
  if(!shop)return `<section class="panel ranking-result"><div class="ranking-scope">${shopSelect}</div>${officialError?`<p class="notice error" role="alert">${esc(officialError)}</p><button class="btn small" id="ranking-reload">重新读取</button>`:'<p class="notice info" role="status">正在读取该店铺的官方排名…</p>'}</section>`;
  const url=safeUrl(shop.url||shop.sourceUrl),access=shops.find(item=>item.id===shop.shopId);
  const sourceLink=isSearch&&shop.platform==='ozon'?`<a class="text-button" href="${ozonProductPortal}" target="_blank" rel="noopener noreferrer">打开 Ozon 商品类目榜 ↗</a><a class="text-button" href="${ozonProductHelp}" target="_blank" rel="noopener noreferrer">官方榜单说明（近 7 / 28 天，按订单金额或件数）↗</a>`:url?`<a class="text-button" href="${esc(url)}" target="_blank" rel="noopener noreferrer">打开平台官方后台 ↗</a>`:'';
  const heading=isSearch?'单个 SKU 官方排名':'整店官方排名';
  if(!isSearch && ['ozon','wb'].includes(shop.platform)){
   const wb=shop.platform==='wb';
   const choices=(shop.storeSeries||[]).filter(item=>Array.isArray(item.points)&&item.points.some(point=>numeric(point.rank)&&point.rank>=1));
   const selected=choices.find(item=>String(item.id)===String(officialSeries))||choices[0];
   const label=item=>item.category||item.categoryName||item.name||item.categoryId||'类目';
   const select=choices.length?`<label>官方类目<select id="ranking-official-series">${choices.map(item=>`<option value="${esc(item.id)}" ${item.id===selected.id?'selected':''}>${esc(label(item))}</option>`).join('')}</select></label>`:'';
   const controls=`<div class="ranking-scope">${shopSelect}${select}<a class="text-button" href="${esc(wb?(safeUrl(selected?.sourceUrl)||'https://seller.wildberries.ru/'):ozonStorePortal)}" target="_blank" rel="noopener noreferrer">${wb?'打开 WB 销售漏斗':'打开 Ozon 店铺竞争位置'} ↗</a>${wb?'<a class="text-button" href="https://seller.wildberries.ru/instructions/ru/ru/material/sales-funnel-part2" target="_blank" rel="noopener noreferrer">查看官方排名说明 ↗</a>':''}<button class="btn small" id="ranking-reload">刷新已保存结果</button></div>`;
   if(!selected)return `<section class="panel ranking-result"><div class="panel-head"><h2>${heading}</h2></div>${controls}<p class="notice info">${esc(shop.jobs?.store?.message||(wb?'当前店铺在所选日期暂无已核实的 WB 整店排名。销售漏斗按店铺在各类目的订购件数排名。':'当前店铺在所选日期尚无已核实的 Ozon 类目竞争名次。可在官方后台查看所选店铺及类目的统计期间。'))}</p>${internalProductLink}</section>`;
   const points=selected.points.filter(p=>numeric(p.rank)&&p.rank>=1).slice().sort((a,b)=>String(b.date).localeCompare(String(a.date)));
   const chart=rankingChart([{...selected,name:shop.name+' · '+label(selected)}],{official:true,officialKind:'store',...officialRange});
   const table=`<div class="table-scroll"><table><thead><tr><th>店铺</th><th>类目</th><th>统计期间</th><th>名次</th><th>参与卖家</th><th>核对时间</th></tr></thead><tbody>${points.map(p=>`<tr><td>${esc(shop.name)}</td><td>${esc(label(selected))}</td><td>${esc(p.sourcePeriod?p.sourcePeriod.from+' 至 '+p.sourcePeriod.to:p.date)}</td><td>第 ${number(p.rank)} 名</td><td>${number(p.sellersCount)}</td><td>${esc(p.observedAt||'—')}</td></tr>`).join('')}</tbody></table></div>`;
   return `<section class="panel ranking-result"><div class="panel-head"><div><h2>${heading}</h2><p>${esc(selected.source||shopPlatformName(shop))} · ${esc(selected.rankLabel||(wb?'类目订购件数名次':'类目成交额名次'))}</p></div></div>${controls}${chart}${table}</section>`;
  }
  if(isSearch && shop.platform==='yandex'){
   const reason='在 Yandex 卖家后台「分析 → 搜索中的商品」选择关键词和买家地区，即可查看当前商品搜索位置。此报告需要订阅。账本尚未接入这个报告。';
   const help='https://yandex.ru/support/marketplace/ru/analytics/search';
   const portal='https://partner.market.yandex.ru/';
   return `<section class="panel ranking-result"><div class="panel-head"><h2>${heading}</h2></div><div class="ranking-scope">${shopSelect}<a class="text-button" href="${portal}" target="_blank" rel="noopener noreferrer">打开卖家后台 ↗</a><a class="text-button" href="${help}" target="_blank" rel="noopener noreferrer">查看官方排名说明 ↗</a></div><p class="notice info">${esc(reason)}</p>${internalProductLink}</section>`;
  }
  const series=(shop.series||[]).filter(item=>isSearch?Boolean(item.platformSku):Boolean(item.categoryId)),selected=series.find(item=>String(item.id)===String(officialSeries))||series[0],canSync=shop.canSync===true&&!access?.readOnly,draft=officialDraft(shop,selected);
  const key=officialKey(shop.shopId,rankScope),jobMessage=jobMessages.get(key),job=scopedJob(shop,rankScope),busy=pendingJobs.has(key)||job?.running;
  const rows=selected?.points||[],rankLabel=selected?.rankLabel||selected?.valueLabel||(isSearch?'搜索平均位置':'官方类目名次');
  const hasRecords=series.some(item=>item.points?.length);
  const emptyReason=job?.error||job?.message||(access?.readOnly?'当前账期暂无官方记录。请由店铺所属账号查询。':'暂无官方名次历史。当前范围尚无已保存的官方记录。');
  return `<section class="panel ranking-result"><div class="panel-head"><div><h2>${heading}</h2></div><span class="tag ${hasRecords?'':'neutral'}">${hasRecords?'已取得官方数据':'暂未获取官方名次'}</span></div><div class="ranking-scope">${shopSelect}${series.length?`<label>官方范围<select id="ranking-official-series">${series.map(item=>`<option value="${esc(item.id)}" ${item.id===selected?.id?'selected':''}>${esc(item.name||item.label||item.categoryId||item.id)}</option>`).join('')}</select></label>`:''}${sourceLink}<button class="btn small" id="ranking-reload">刷新已保存结果</button></div><dl class="ranking-source"><div><dt>数据来源</dt><dd>${esc(selected?.source||shop.source||'尚未取得可验证的官方名次')}</dd></div><div><dt>排名范围</dt><dd>${esc(typeof (selected?.scope||shop.scope)==='object'?JSON.stringify(selected?.scope||shop.scope):selected?.scope||shop.scope||'平台尚未提供')}</dd></div><div><dt>更新时间</dt><dd>${esc(rows.map(point=>point.observedAt||'').sort().at(-1)||'尚未获取')}</dd></div></dl><div class="notice info ranking-official-notice">${isSearch?'这是指定商品在平台搜索中的位置，可能按关键词或平台返回的搜索范围统计；不能解释为全平台销量名次，也不能与其他平台直接比较。':'Yandex 竞争排名按业务账号和类目统计，可能覆盖该业务下多家店铺；不能解释为单店或单个 SKU 的全平台名次。'}</div><ul class="ranking-notes">${notes(selected?.notes||shop.notes)}<li>只绘制平台实际返回的历史；没有历史记录时从首次取得的真实记录开始显示，不反推或补造过去名次。</li></ul>${canSync?`<form id="ranking-official-sync" class="ranking-official-form">${isSearch?`<label>平台商品 ${shop.platform==='wb'?'nmId':'SKU'}<input name="platformSku" required maxlength="30" inputmode="numeric" pattern="[0-9]+" value="${esc(draft.platformSku)}"></label><label>搜索关键词（可选）<input name="keyword"  maxlength="120" value="${esc(draft.keyword)}"></label>`:`<label>平台类目 ID<input name="categoryId" maxlength="30" inputmode="numeric" pattern="[0-9]+" placeholder="自动选择本店类目" value="${esc(draft.categoryId)}"></label>`}<label>获取开始日期<input name="from" type="date" required value="${esc(draft.from)}"></label><label>获取结束日期<input name="to" type="date" required value="${esc(draft.to)}"></label><button class="btn" type="submit" ${busy?'disabled':''}>${busy?'正在获取…':'获取官方排名'}</button><span>${isSearch?'搜索位置单次最多查询 7 天，默认截至 3 天前以等待平台数据生成。':'按类目获取官方竞争位置。'}请求只在点击后发送；平台权限和频率以返回提示为准。上方主日期筛选控制已保存历史的显示范围。</span></form>`:access?.readOnly?'<p class="ranking-notes">当前为子账号店铺只读查看，请由店铺所属账号获取新的官方排名。</p>':'<p class="ranking-notes">当前店铺暂不支持主动获取官方名次，可打开平台后台核对。</p>'}${jobMessage?`<p class="notice info" role="status">${esc(jobMessage)}</p>`:''}${job?`<p class="ranking-notes">最近官方查询：${esc(job.message||job.error||job.lastError||job.status||'已记录')} ${esc(job.updatedAt||job.finishedAt||job.completedAt||'')}${job.nextAllowedAt?' · 最早下次获取 '+esc(job.nextAllowedAt):''}</p>`:''}${selected?rankingChart([selected],{official:true,officialKind:isSearch?'search':'category',...officialRange}):`<div class="ranking-chart-empty">${esc(emptyReason)}</div>${internalProductLink}`}<div class="table-scroll"><table><thead><tr><th>真实记录日期</th><th>${esc(rankLabel)}${isSearch?'（位）':''}</th>${isSearch?'<th>平台商品</th><th>搜索关键词 / 范围</th>':'<th>类目销售额 RUB</th><th>参与商家</th>'}<th>获取时间 / 来源期间</th></tr></thead><tbody>${rows.slice().sort((a,b)=>String(b.date).localeCompare(String(a.date))).slice(0,366).map(point=>`<tr><td>${esc(point.date)}</td><td>${numeric(point.rank)&&point.rank>=1?(isSearch?number(point.rank):'第 '+number(point.rank)+' 名'):'无有效位置'}</td>${isSearch?`<td>${esc(selected?.platformSku||point.platformSku||'—')}</td><td>${esc(selected?.keyword||point.keyword||'平台返回的整体搜索范围')}</td>`:`<td>${number(point.gmv)}</td><td>${number(point.sellersCount)}</td>`}<td>${esc(point.observedAt||'—')}<span class="cell-secondary">${point.sourcePeriod?esc(point.sourcePeriod.from+' 至 '+point.sourcePeriod.to):''}</span></td></tr>`).join('')||'<tr><td colspan="5" class="empty-inline">暂无真实官方排名记录</td></tr>'}</tbody></table></div></section>`;
 }
 function paint(){
  if(!root||!filters)return;
  const internal=activeTab==='internal';
  const period=`<form id="ranking-official-period" class="panel ranking-filters"><div class="ranking-filter-row"><label>开始日期<input name="from" type="date" required value="${esc(officialRange.from)}"></label><label>结束日期<input name="to" type="date" required value="${esc(officialRange.to)}"></label><button class="btn primary">应用日期</button></div><div class="ranking-presets">最近 ${[30,90,180,365].map(days=>`<button type="button" class="btn small" data-ranking-days="${days}">${days} 天</button>`).join('')}</div></form>`;
  const main=internal?(error?`<div class="notice error" role="alert">${esc(error)}</div>`:loading?'<div class="notice info" role="status">正在统计已保存的真实数据…</div>':result?internalView():'<div class="loading-card">请应用日期和店铺范围，读取排名数据。</div>'):officialView();
  root.innerHTML=`${internal?filterView():period}<nav class="ranking-tabs" aria-label="排名来源"><button class="btn ${internal?'primary':''}" data-ranking-tab="internal">经营数据排名</button><button class="btn ${activeTab==='sku'?'primary':''}" data-ranking-tab="sku">单个 SKU 官方排名</button><button class="btn ${activeTab==='store'?'primary':''}" data-ranking-tab="store">整店官方排名</button></nav>${main}`;bind();
 }
 function bind(){
  $('#ranking-filters')?.addEventListener('submit',event=>{event.preventDefault();const form=event.currentTarget,ids=[...form.querySelectorAll('[name=shopId]:checked')].map(item=>item.value),from=form.elements.from.value,to=form.elements.to.value;if(!ids.length){error='请至少选择一家店铺。';paint();return;}if(from>to||Date.parse(to)-Date.parse(from)>365*86400000){error='请选择有效的起止日期，最多 366 天。';paint();return;}filters={from,to,dateBasis:form.elements.dateBasis.value,metric:form.elements.metric.value,topN:Number(form.elements.topN.value),shopIds:ids};productPage=1;void load();});
  $('#ranking-official-period')?.addEventListener('submit',event=>{event.preventDefault();const {from,to}=event.currentTarget.elements;if(!from.value||!to.value||from.value>to.value||Date.parse(to.value)-Date.parse(from.value)>365*86400000){officialError='请选择有效的起止日期，最多 366 天。';officialRecord=null;paint();return;}officialRange={from:from.value,to:to.value};officialDrafts.clear();void readOfficial(true);});
  for(const button of root.querySelectorAll('[data-ranking-days]'))button.addEventListener('click',()=>{const form=$(activeTab==='internal'?'#ranking-filters':'#ranking-official-period');form.elements.to.value=today();form.elements.from.value=new Date(Date.parse(today())-(Number(button.dataset.rankingDays)-1)*86400000).toISOString().slice(0,10);});
  for(const button of root.querySelectorAll('[data-ranking-select]'))button.addEventListener('click',()=>{for(const check of root.querySelectorAll('[name=shopId]'))check.checked=button.dataset.rankingSelect==='all';});
  for(const button of root.querySelectorAll('[data-ranking-tab]'))button.addEventListener('click',()=>{activeTab=button.dataset.rankingTab;void readOfficial(true);});
  $('#ranking-dimension')?.addEventListener('change',event=>{dimension=event.target.value;chosen=[];paint();});
  $('#ranking-sku-shop')?.addEventListener('change',event=>{skuShop=event.target.value;chosen=[];productPage=1;void load();});
  $('#ranking-product-search')?.addEventListener('submit',event=>{event.preventDefault();productQuery=event.currentTarget.elements.productQuery.value.trim();productPage=1;void load();});
  $('#ranking-product-clear')?.addEventListener('click',()=>{productQuery='';productPage=1;void load();});
  for(const button of root.querySelectorAll('[data-ranking-product]'))button.addEventListener('click',()=>{productQuery=button.dataset.rankingProduct;productPage=1;void load();});
  for(const button of root.querySelectorAll('[data-ranking-page]'))button.addEventListener('click',()=>{productPage=Number(button.dataset.rankingPage);void load();});
  for(const checkbox of root.querySelectorAll('[data-ranking-series]'))checkbox.addEventListener('change',()=>{chosen=[...root.querySelectorAll('[data-ranking-series]:checked')].map(item=>item.dataset.rankingSeries).slice(0,10);if(!chosen.length)chosen=['__none__'];paint();});
  $('#ranking-official-shop')?.addEventListener('change',event=>{officialShop=event.target.value;void readOfficial(true);});
  $('#ranking-official-series')?.addEventListener('change',event=>{officialSeries=event.target.value;paint();});
  $('#ranking-reload')?.addEventListener('click',()=>void readOfficial());
  $('#ranking-show-shop-products')?.addEventListener('click',()=>{
   if(!getContext().shops.some(s=>s.id===officialShop))return;
   stopOfficialRead();activeTab='internal';dimension='skus';skuShop=officialShop;chosen=[];productPage=1;productQuery='';
   filters={...filters,...officialRange,shopIds:[...new Set([...filters.shopIds,officialShop])]};
   void load();
  });
  $('#ranking-official-sync')?.addEventListener('submit',async event=>{
   event.preventDefault();const form=event.currentTarget,shopId=officialShop,shop=officialRecord,generation=epoch,scope=activeTab,key=officialKey(shopId,scope);
   if(!shop?.canSync||pendingJobs.has(key)||scopedJob(shop,scope)?.running)return;
   const values=Object.fromEntries(['categoryId','platformSku','keyword','from','to'].filter(name=>form.elements[name]).map(name=>[name,form.elements[name].value.trim()]));officialDrafts.set(key,values);
   if(!values.from||!values.to||values.from>values.to||(shop.platform!=='yandex'&&Date.parse(values.to)-Date.parse(values.from)>6*86400000)){jobMessages.set(key,'请选择有效的起止日期；搜索位置单次最多 7 天。');paint();return;}
   pendingJobs.add(key);jobMessages.delete(key);paint();
   try{const response=await api('/api/rankings/official/sync','POST',{shopId,scope,...values});if(generation!==epoch)return;submittedQueries.set(key,values);jobMessages.set(key,response.message||response.job?.message||'已提交官方排名查询。');if(shopId===officialShop&&scope===activeTab)void readOfficial();}
   catch(problem){if(generation!==epoch)return;jobMessages.set(key,problem.message);}
   finally{if(generation===epoch){pendingJobs.delete(key);if(shopId===officialShop&&scope===activeTab)paint();}}
  });
  for(const chart of root.querySelectorAll('.ranking-chart')){
   const tip=chart.querySelector('.ranking-tooltip'),svg=chart.querySelector('.ranking-svg');
   const points=[...chart.querySelectorAll('circle[data-ranking-tip]')].map(el=>({el,x:el.cx.baseVal.value,y:el.cy.baseVal.value}));
   const show=el=>{const value=el.dataset.rankingTip;if(tip.textContent!==value)tip.textContent=value;tip.hidden=false;};
   for(const {el} of points){
    el.addEventListener('focus',()=>show(el));
    el.addEventListener('blur',()=>{tip.hidden=true;});
   }
   svg.addEventListener('pointermove',event=>{
    const matrix=svg.getScreenCTM();
    if(!matrix||!points.length)return;
    const pointer=new DOMPoint(event.clientX,event.clientY).matrixTransform(matrix.inverse());
    let nearest,dx=Infinity,dy=Infinity;
    for(const point of points){
     const x=Math.abs(point.x-pointer.x),y=Math.abs(point.y-pointer.y);
     if(x<dx||x===dx&&y<dy){nearest=point;dx=x;dy=y;}
    }
    show(nearest.el);
   });
   svg.addEventListener('pointerleave',()=>{tip.hidden=true;});
  }
 }
 return {mount,reset};
}
