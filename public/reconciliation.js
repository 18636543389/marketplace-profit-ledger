const esc=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const number=value=>typeof value==='number'&&Number.isFinite(value)?value.toLocaleString('zh-CN',{minimumFractionDigits:2,maximumFractionDigits:2}):'—';
const count=value=>typeof value==='number'&&Number.isFinite(value)?value.toLocaleString('zh-CN'):'—';
const basisLabels={estimate:'预估',actual:'已登记实际',unavailable:'待完整核对'};
const statusLabels={estimate:'预估订单',actual:'已登记实际订单',unavailable:'待核订单'};
const methodLabel=row=>row.cancelledBeforeShipment?'发货前取消':({'inventory-restock':'退回官方仓可售库存','sku-history':'同 SKU 更早订单的费用样本','shop-history':'本店同履约方式的历史费用样本','order-posted-fees':'本单已取得的佣金与物流费用','observed-gross-services':'本订单已取得的平台毛服务费用'}[row.method]||row.method||(row.basis==='actual'?'本订单已登记流水':'缺少完整核对依据'));

export function createReconciliation({api,getContext,onOrder,onExport,patchResults}){
 let root=null,data=null,context=null,key='',page=1,search='',status='',error='',loading=false,exporting=false,sequence=0,epoch=0,controller=null;
 const $=selector=>root?.querySelector(selector);
 const mixedUnits=()=>data?.displayCurrency==='CNY'?'CNY':'RUB / CNY';
 const moneyCell=(r,k)=>data?.displayCurrency==='CNY'?'¥ '+number(r[k]):'<strong>'+number(r[k])+'</strong><span class="cell-secondary">¥ '+number(r[k+'Cny'])+'</span>';
 const boundButtons=new WeakSet();
 const scope=ctx=>JSON.stringify([ctx.shopId,ctx.from,ctx.to,ctx.dateBasis]);
 function reset(){epoch++;sequence++;controller?.abort();root=null;data=null;context=null;key='';page=1;search='';status='';error='';loading=false;exporting=false;}
 async function mount(target){
  const next={...getContext()},nextKey=scope(next),priorRoot=root;root=target;
  if(key!==nextKey){const shopChanged=context?.shopId!==next.shopId;key=nextKey;context=next;page=1;if(shopChanged){search='';status='';}await load();}
  else if(context.revision!==next.revision&&data){if(priorRoot!==target)paint();await refresh();}
  else {context=next;paint();}
 }
 function query(){return new URLSearchParams({from:context.from,to:context.to,dateBasis:context.dateBasis,search,status,page:String(page),pageSize:'50',currency:'shop'});}
 async function refresh(){
  if(!root||root.isConnected===false||!data||loading||exporting)return false;
  const next={...getContext()};
  if(next.shopId!==context.shopId)return false;
  context=next;
  return load(true);
 }
 async function load(quiet=false){
  const id=++sequence,generation=epoch,shopId=context.shopId,expected=scope(context);controller?.abort();controller=new AbortController();loading=true;error='';
  if(!quiet){data=null;paint();}
  const current=()=>id===sequence&&generation===epoch&&root?.isConnected!==false&&scope(getContext())===expected;
  let applied=false;
  const request=controller;
  const timeout=setTimeout(()=>request.abort(),30000);
  try{
   const fetchPage=()=>api('/api/reconciliation/orders?'+query(),'GET',undefined,shopId,{signal:request.signal});
   let result=await fetchPage();
   if(!current())return false;
   const last=Math.max(1,result.totalPages??page);
   if(page>last){page=last;result=await fetchPage();if(!current())return false;}
   data=result;page=result.page||1;key=expected;applied=true;
  }
  catch(problem){if(id===sequence&&generation===epoch)error=problem.message;}
  finally{
   clearTimeout(timeout);
   if(id===sequence&&generation===epoch){
    loading=false;
    if(current()&&(!quiet||applied)){if(quiet)updateResults();else paint();}
   }
  }
  return applied;
 }
 function cards(){
  const totals=data.totals||{},store=data.storeFees||{};
  const overview=data.operatingSummary;
  const operating=overview?`<div class="panel-head"><div class="panel-title"><h3>全部未取消订单 · 经营汇总</h3><p>当前账期及搜索范围内共 ${count(overview.orderCount)} 单，待完整核对 ${count(overview.reviewCount)} 单。已计入预估及待核订单的已知金额，店铺公共收支另列。${overview.basisFilter?'当前核对类型筛选仅影响下方小计与明细。':''}</p></div></div><div class="reconcile-cards">${[['profit','订单经营利润（含预估）'],['sales','订单收入（含预估）'],['nonProductExpenses','订单支出（不含产品成本）'],['knownCost','产品成本']].map(([field,label])=>`<div><span>${label} ${data.displayCurrency||'RUB'}</span>${moneyCell(overview,field)}</div>`).join('')}</div>`:'';
  return `${operating}<div class="panel-head"><div class="panel-title"><h3>完整核对订单小计</h3></div></div><div class="reconcile-cards">${[['revenue','收入'],['platformFees','订单平台花费'],['receivable','订单净收款 · 未扣货物成本'],['goodsCost','货物成本'],['totalExpense','订单总花费 · 含货物成本'],['profit','订单利润 · 已扣货物成本']].map(([field,label])=>`<div><span>${label} ${data.displayCurrency||'RUB'}</span>${moneyCell(totals,field)}</div>`).join('')}</div><div class="notice info"><span>本次筛选共 ${count(totals.totalCount??data.total)} 单；可核对 ${count(totals.availableCount)} 单，其中预估 ${count(totals.estimatedCount)} 单；待核 ${count(totals.unavailableCount)} 单，上方合计仅含可完整核对的订单。预估净收款不等同于已到账。</span></div><div class="reconcile-public-fees"><div><strong>店铺公共费用单独核对</strong><p>未关联订单的广告和其他收支在此列示，不平均摊给每单，也不混入上方逐单金额。</p></div><div><span>公共支出 ${mixedUnits()}</span>${moneyCell(store,'expenses')}</div><div><span>公共收入 / 返还 ${mixedUnits()}</span>${moneyCell(store,'income')}</div><div><span>公共收支净额（收入 − 支出）${mixedUnits()}</span>${moneyCell(store,'net')}</div></div>`;
 }
 function table(){
  const rows=data.rows||[],pages=Math.max(1,data.totalPages||Math.ceil((data.total||0)/(data.pageSize||50)));
  const showPricing=context.platform==='ozon';
  const operating=context.dateBasis==='order';
  const priceFields=[...(!operating?[['sellerAmount','卖家销售额']]:[]),['buyerAmount','买家成交金额'],['subsidyAmount','平台补贴']];
  const operatingHeads=operating?`${showPricing?`<th class="num">有效订单销售额 ${mixedUnits()}</th>`: ''}<th class="num">订单利润（含预估） ${mixedUnits()}</th><th class="num">订单收入（含预估） ${mixedUnits()}</th>`:'';
  const operatingCells=row=>{
   if(!operating)return '';
   const values=row.operatingAmounts||{};
   const partial=row.knownExpenseReference;
   const knownExpenses=partial?`<span class="cell-secondary">已知费用小计（含成本） ${moneyCell(partial,'netExpenses')} · 待补平台费用</span>`:'';
   return `${showPricing?`<td class="num">${moneyCell(values,'effectiveSales')}</td>`:''}<td class="num">${moneyCell(values,'profit')}${knownExpenses}${row.operatingNote?`<span class="cell-secondary">${esc(row.operatingNote)}</span>`:''}</td><td class="num">${moneyCell(values,'income')}</td>`;
  };
  const pricingHeads=showPricing?priceFields.map(([,label])=>`<th class="num">${label} ${data.displayCurrency||'RUB'}</th>`).join(''):'';
  const pricingCells=row=>showPricing?priceFields.map(([key])=>`<td class="num">${Number.isFinite(row.ozonPricing?.[key])?number(row.ozonPricing[key]):'待平台回传'}</td>`).join(''):'';
  return `<div class="table-scroll"><table><thead><tr><th>订单 / 日期</th>${operatingHeads}<th>核对依据</th><th class="num">${operating?'完整核对收入':'收入'} ${mixedUnits()}</th><th class="num">平台花费 ${mixedUnits()}</th>${pricingHeads}<th class="num">货物成本 ${mixedUnits()}</th><th class="num">总花费 ${mixedUnits()}</th><th class="num">净收款 ${mixedUnits()}<br><small>未扣货物成本</small></th><th class="num">${operating?'完整核对利润':'利润'} ${mixedUnits()}<br><small>已扣货物成本</small></th><th>详细核对</th></tr></thead><tbody>${rows.map(row=>{const available=row.available===true&&row.basis!=='unavailable',value=field=>available?moneyCell(row,field):'—';return `<tr data-reconcile-key="${esc(row.postingNumber)}"><td><strong>${esc(context.platform==='wb'?(row.marketplaceOrderId?'WB 发货单 '+row.marketplaceOrderId:'WB 对账 RID '+row.postingNumber):row.postingNumber)}</strong><span class="cell-secondary">下单日期 ${esc(row.orderDate||'待补')}</span><span class="cell-secondary">${esc(row.status||'')}</span></td>${operatingCells(row)}<td><span class="tag ${row.basis==='actual'?'':'pending'}">${esc(basisLabels[row.basis]||'待核')}</span>${row.profitEstimated?'<span class="tag pending">利润含暂估 / 待完善</span>':''}<span class="cell-secondary">${esc(methodLabel(row))}</span>${row.sampleCount?`<span class="cell-secondary">历史样本 ${count(row.sampleCount)} 单</span>`:''}${(row.notes||[]).map(note=>`<span class="cell-secondary">${esc(note)}</span>`).join('')}${row.missingCostSkus?.length?`<span class="reconcile-warning">缺 SKU 成本：${row.missingCostSkus.map(esc).join('、')}；该项暂按 0</span>`:''}</td><td class="num">${value('revenue')}</td><td class="num">${value('platformFees')}</td>${pricingCells(row)}<td class="num">${value('goodsCost')}</td><td class="num">${value('totalExpense')}</td><td class="num">${value('receivable')}</td><td class="num ${available&&row.profit<0?'negative':''}">${value('profit')}</td><td><button class="text-button" data-reconcile-order="${esc(row.postingNumber)}">核对这笔订单 →</button><details class="reconcile-breakdown"><summary>费用拆分</summary><dl>${[['refunds','退款 / 冲回'],['commission','佣金'],['logistics','物流'],['other','其他费用'],['advertising','订单广告费']].map(([field,label])=>`<div><dt>${label} ${data.displayCurrency||'RUB'}</dt><dd>${value(field)}</dd></div>`).join('')}</dl></details></td></tr>`;}).join('')||`<tr><td colspan="${10+(showPricing?priceFields.length:0)+(operating?(showPricing?3:2):0)}" class="empty-inline">当前范围没有匹配的订单。</td></tr>`}</tbody></table></div><div class="table-bottom"><span>共 ${count(data.total)} 单 · 第 ${page} / ${pages} 页 · 每页 ${data.pageSize||50} 单</span><nav class="pagination-controls"><button class="btn small" data-reconcile-page="${page-1}" ${page<=1?'disabled':''}>上一页</button><button class="btn small" data-reconcile-page="${page+1}" ${page>=pages?'disabled':''}>下一页</button></nav></div>`;
 }
 function periodText(){return `${esc(context.shopName||'当前店铺')} · ${esc(context.from)} 至 ${esc(context.to)} · ${context.dateBasis==='accrual'?'按入账日':'按下单日'} · 1 CNY = ${number(data?.rubPerCny??context.rubPerCny)} RUB`;}
 function resultHtml(){return `${error?`<div class="notice error" role="alert">${esc(error)}</div>`:''}${loading?'<div class="loading-card" role="status">正在逐笔核对订单金额…</div>':data?`${cards()}${data.notes?.length?`<ul class="reconcile-notes">${data.notes.map(note=>`<li>${esc(note)}</li>`).join('')}</ul>`:''}${table()}`:'<div class="empty-inline">尚无可显示的核对结果，可点击刷新重试。</div>'}`;}
 function updateResults(){
  const results=$('#reconcile-results');
  if(!results||!patchResults){paint();return;}
  patchResults(results,resultHtml());
  const period=$('#reconcile-period');
  if(period)period.innerHTML=periodText();
  bindResults();
 }
 function bindResults(){
  for(const button of root.querySelectorAll('[data-reconcile-page]')){
   if(boundButtons.has(button))continue;
   boundButtons.add(button);
   button.addEventListener('click',()=>{page=Number(button.dataset.reconcilePage);void load();});
  }
  for(const button of root.querySelectorAll('[data-reconcile-order]')){
   if(boundButtons.has(button))continue;
   boundButtons.add(button);
   button.addEventListener('click',()=>onOrder(button.dataset.reconcileOrder));
  }
 }
 function paint(){
  if(!root||!context)return;
  root.innerHTML=`<section class="panel table-panel reconcile-panel"><div class="panel-head"><div class="panel-title"><h2>逐单收支核对</h2><p id="reconcile-period">${periodText()}</p></div><button class="btn small" id="reconcile-export" ${loading||exporting||!data?'disabled':''}>${exporting?'正在导出…':'导出全部匹配订单 Excel'}</button></div><div class="notice info"><span>逐笔比较销售收入、平台花费、净收款和利润。预估与实际分开标注；缺少可靠成交价或费用依据的订单保留待核，不将空值当作 0。平台退款与费用冲回可能使净费用为负。</span></div><form id="reconcile-filter" class="filter-row"><label class="search-field"><span class="sr-only">搜索核对订单</span><input name="search" maxlength="120" placeholder="订单号、SKU 或商品名称" value="${esc(search)}"></label><label><span class="sr-only">核对类型</span><select name="status"><option value="">全部核对类型</option>${Object.entries(statusLabels).map(([value,label])=>`<option value="${value}" ${status===value?'selected':''}>${label}</option>`).join('')}</select></label><button class="btn small primary" ${loading?'disabled':''}>筛选</button><button class="btn small" type="button" id="reconcile-refresh">刷新</button></form><div id="reconcile-results">${resultHtml()}</div></section>`;
  $('#reconcile-filter')?.addEventListener('submit',event=>{event.preventDefault();search=event.currentTarget.elements.search.value.trim();status=event.currentTarget.elements.status.value;page=1;void load();});
  $('#reconcile-refresh')?.addEventListener('click',()=>void (data?refresh():load()));
  bindResults();
  $('#reconcile-export')?.addEventListener('click',async()=>{const generation=epoch,id=sequence;exporting=true;error='';paint();try{const params=query();params.set('format','xlsx');await onExport('/api/reconciliation/orders?'+params,context.shopId,context);}catch(problem){if(generation===epoch&&id===sequence)error=problem.message;}finally{if(generation===epoch){exporting=false;paint();}}});
 }
 return {mount,reset,refresh};
}
