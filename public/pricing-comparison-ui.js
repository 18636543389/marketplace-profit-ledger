import { comparePricingModes, pricingModes } from './pricing-comparison.js';
import { platformExpenseQuote } from './platform-expenses.js';

const states = new WeakMap();
const escape = value => String(value ?? '').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
const rub = value => Number.isFinite(value) ? '₽ '+value.toLocaleString('zh-CN',{minimumFractionDigits:2,maximumFractionDigits:2}) : '—';
const dimensions = ['lengthCm','widthCm','heightCm','weightKg'];
const fields = [['commissionPercent','佣金 %','commission'],['shippingRub','运费 RUB','shipping'],['fixedFeesRub','其他固定费用 RUB','fees'],['percentFees','其他费率 %','fees']];
function commissionBreakdown(row,lookup) {
  if(!row.commissionBands?.length)return '';
  const source=/^https:\/\//.test(lookup?.url||'')?' <a href="'+escape(lookup.url)+'" target="_blank" rel="noopener noreferrer">官方佣金表</a>':'';
  const edition=[lookup?.source,lookup?.asOf].filter(Boolean).join(' · ');
  return '<details><summary>佣金档位</summary><ul>'+row.commissionBands.map(b=>'<li>'+escape(b.label)+' · '+escape(b.rate)+'%</li>').join('')+'</ul><small>'+escape(edition)+source+'</small></details>';
}
function expenseBreakdown(row,feeMoney=rub) {
  if(!row.expenseDetails.length&&!row.expenseNotes.length)return '';
  const items=row.expenseDetails.map(f=>{
    const amount=[Number(f.percent)?escape(f.percent)+'%':'',Number(f.amount)||!Number(f.percent)?feeMoney(Number(f.amount||0)):''].filter(Boolean).join(' + ');
    const source=/^https:\/\//.test(f.sourceUrl||'')?' <a href="'+escape(f.sourceUrl)+'" target="_blank" rel="noopener noreferrer">费率原文</a>':'';
    return '<li>'+escape(f.label)+' '+amount+source+'</li>';
  });
  return '<details><summary>费用明细</summary>'+(items.length?'<ul>'+items.join('')+'</ul>':'')+row.expenseNotes.map(note=>'<small>'+escape(note)+'</small>').join('')+'</details>';
}
const requests=(input,ctx)=>{
  const s=input.shipping||{}, jobs=[];
  if(input.sellerMarket!=='cn' && input.platform==='ozon' && dimensions.slice(0,3).every(k=>Number(s[k])>0)){
    const bands=ctx.draft.rates?.bands?.length?['low','high']:[s.priceBand||'high'];
    for(const fulfillment of ['FBO','FBS']){
      for(const priceBand of bands){
        const query=new URLSearchParams({platform:'ozon',fulfillment,priceBand,date:s.rateDate||new Date().toISOString().slice(0,10)});
        for(const k of [...dimensions,'fromCluster','toCluster'])if(s[k])query.set(k,s[k]);
        jobs.push({key:fulfillment+':'+priceBand,url:'/api/pricing/ozon-route?'+query});
      }
    }
  }
  return jobs;
};

export function mountPricingComparison(root,ctx) {
  const {draft}=ctx, input=draft.input;
  const s=input.shipping||{};
  const market=input.sellerMarket||'ru', crossborder=market==='cn';
  const lookup=(draft.rates?.sellerMarket||'ru')===market&&(!draft.rates?.platform||draft.rates.platform===input.platform)?draft.rates:null;
  const cny=value=>Number.isFinite(value)?'¥ '+value.toLocaleString('zh-CN',{minimumFractionDigits:2,maximumFractionDigits:2}):'—';
  const native=crossborder&&input.priceCurrency==='CNY';
  const displayRub=value=>crossborder?cny(Number.isFinite(value)?value/Number(input.rubPerCny??10):null):rub(value);
  const feeMoney=value=>native?cny(value):displayRub(value);
  const outsideCommissionEdition=input.platform==='ozon'&&lookup?.bands?.length&&/^\d{4}-\d{2}-\d{2}$/.test(lookup.asOf)&&s.rateDate&&s.rateDate<lookup.asOf;
  const identity=JSON.stringify([draft.id,input.platform,market,input.sku,input.category,draft.selectedCategory||input.officialCategoryId,input.referenceSku]);
  let state=states.get(draft);
  if (!state || state.identity!==identity) {
    state={identity,cache:new Map(),overrides:{},selection:{},selectionUrl:{},saved:{},saveKeys:{},saving:{},saveErrors:{}};
    states.set(draft,state);
  }
  const jobs=requests(input,ctx);
  clearTimeout(state.timer);
  const active=()=>root.isConnected && states.get(draft)===state && state.render===render && ctx.active();
  function data(key){return state.cache.get(jobs.find(job=>job.key===key)?.url);}
  function rows() {
    const modes=pricingModes(input);
    const shippingBands=Object.fromEntries(modes.map(mode=>[mode,{low:data(mode+':low')?.value,high:data(mode+':high')?.value}]));
    const shippingByMode=Object.fromEntries(modes.map(mode=>[mode,shippingBands[mode][s.priceBand||'high']]));
    const domesticWb=input.platform==='wb'&&!crossborder;
    const wbShippingRate=domesticWb && ['wb','manual'].includes(s.mode) && s.fulfillment===input.fulfillment;
    const knownValue=value=>value!==null && value!==undefined && String(value).trim()!=='' && Number.isFinite(Number(value));
    const feeInputs=input.platformFees||[];
    const wbDeliveryFee=feeInputs.find(f=>f.label==='正向或反向物流' && knownValue(f.amount));
    if(wbShippingRate)shippingByMode[input.fulfillment]={platform:'wb',fulfillment:input.fulfillment,shipping:s};
    else if(domesticWb && wbDeliveryFee)shippingByMode[input.fulfillment]={platform:'wb',fulfillment:input.fulfillment,amountRub:wbDeliveryFee.amount,source:'本方案填写的正向或反向物流'};
    if(crossborder && input.platform==='wb' && s.mode==='wb-cn' && s.fulfillment===input.fulfillment && s.quote?.available){
      shippingByMode[input.fulfillment]={platform:'wb',fulfillment:input.fulfillment,shipping:s};
    }
    const rates=outsideCommissionEdition?[]:lookup?.options||[];
    const quotes=Object.fromEntries(modes.map(mode=>{
      // The comparison uses the public route charge even when the main form has a bundled quote.
      const shipping=!crossborder && input.platform==='ozon' && mode!=='RFBS'?{...s,mode:'ozon-route',fulfillment:mode,quote:undefined}:s;
      const quote=platformExpenseQuote({platform:input.platform,sellerMarket:market,fulfillment:mode,shipping,priceRub:draft.priceRub,
        crossborderFeesConfirmed:mode===input.fulfillment&&input.crossborderFeesConfirmed===true});
      if(domesticWb && mode===input.fulfillment){
        for(const f of feeInputs){
          if(f.label && !knownValue(f.amount)&&!knownValue(f.percent) && !(wbShippingRate&&f.label==='正向或反向物流'))quote.missing.push(f.label);
        }
        if(wbShippingRate && Number(wbDeliveryFee?.amount)>0)quote.missing.push('已填两处运费，请核对并去除重复项');
      }
      return [mode,quote];
    }));
    return comparePricingModes({input,plans:[],rates,shippingByMode,shippingBands,bands:outsideCommissionEdition?[]:lookup?.bands,official:true,quotes,priceRub:draft.priceRub,feeBand:outsideCommissionEdition?null:draft.commissionBand,feesFor:(mode,quote)=>{
      if(crossborder)return mode===input.fulfillment&&input.crossborderFeesConfirmed===true?(input.platformFees||[]):null;
      if(domesticWb && mode===input.fulfillment && feeInputs.length)return feeInputs.filter(f=>knownValue(f.amount)||knownValue(f.percent));
      const rows=lookup?.platformFeesByMode?.[mode] ?? rates.find(r=>r.fulfillment===mode)?.platformFees ?? lookup?.platformFees;
      return Array.isArray(rows)?rows.filter(f=>!f.fulfillment||f.fulfillment===mode||Array.isArray(f.fulfillment)&&f.fulfillment.includes(mode)).concat(quote.fees):quote.fees.length?quote.fees:null;
    }});
  }
  function render() {
    if (!active()) return;
    const lines=rows();
    ctx.onRows?.(lines);
    const table=lines.map(row=>{
      const mode=row.fulfillment;
      const routeStates=['low','high'].map(b=>data(mode+':'+b));
      const routeProblem=routeStates.find(entry=>entry?.error)?.error;
      const pending=jobs.some(j=>j.key.startsWith(mode+':')&&(!state.cache.has(j.url)||state.cache.get(j.url).loading));
      const reasons={
        commission:outsideCommissionEdition?'所选日期早于佣金表生效日 '+draft.rates.asOf:draft.ratesLoading?'正在查询类目佣金':draft.ratesError||(!draft.selectedCategory&&!draft.rates?.categoryId?'请从上方官方类目表选择商品类型':'该履约方式未匹配到类目佣金'),
        shipping:input.platform==='ozon'&&mode==='RFBS'?'卖家配送，按承运商合同结算':routeProblem||(pending?'正在读取官方线路运价':!dimensions.slice(0,3).every(k=>Number(s[k])>0)?'需填写包装长、宽、高':'需确认配送渠道及适用费率'),
        fees:'按平台适用的结算、交接及服务项目核对'
      };
      const inputs=fields.map(([key,label,source])=>{
        let caption=row.sources[source]||reasons[source];
        if(key==='commissionPercent'&&crossborder)caption=lookup?.modelNotes?.[mode]||lookup?.message||'等待匹配中国跨境类目佣金';
        if(key==='commissionPercent'&&crossborder&&row.commissionPercent!=null)caption=lookup?.source||'中国跨境官方费率';
        if(key==='commissionPercent'&&!crossborder&&input.platform==='wb'&&row.commissionPercent!=null){
          caption='俄区类目基础佣金'+(draft.rates?.asOf?' · '+draft.rates.asOf:'')+'。含店铺选项的交易费率见周报「Размер кВВ, %」。';
        }
        if(!crossborder&&input.platform==='wb'&&mode===input.fulfillment&&source==='fees'&&row[key]!=null)caption='本方案填写的费用';
        if(key==='fixedFeesRub'&&row.expenseDetails.some(f=>f.basis==='cap'&&Number(f.amount)>0))caption+=' · 含上限预算';
        if(key==='percentFees'&&row.expenseDetails.some(f=>f.basis==='cap'&&Number(f.percent)>0))caption+=' · 含上限预算';
        if(key==='percentFees'&&row.expenseDetails.some(f=>f.basis==='estimate'&&Number(f.percent)>0))caption+=' · 含示例预算';
        if(key==='shippingRub'&&crossborder&&row.shippingRub==null)caption='待核对该履约方式的跨境配送报价';
        if(key==='shippingRub'&&crossborder&&input.platform==='wb'){
          if(mode!==input.fulfillment)caption='尚无该履约方式的 WB 中国跨境运费报价';
          else if(row.shippingRub!=null)caption=[s.quote?.source,s.quote?.asOf,s.quote?.route].filter(Boolean).join(' · ');
          else caption=draft.shippingError||draft.shippingRates?.message||(draft.shippingLoading?'正在读取 WB 跨境运费':'等待平台类目和包裹报价');
        }
        if(key==='shippingRub'&&!crossborder&&row.shippingRub!=null&&input.platform==='ozon'&&mode!=='RFBS'&&(!s.fromCluster||!s.toCluster))caption+=' · 按匹配线路上限，境内末段费用适用于俄罗斯境内收发';
        const details=key==='fixedFeesRub'?expenseBreakdown(row,feeMoney):key==='commissionPercent'?commissionBreakdown(row,lookup):'';
        const empty=key==='commissionPercent'&&row.commissionBands?.length?'按价分档':'待核';
        return '<td><strong>'+(row[key]==null?empty:key.includes('Percent')||key==='percentFees'?escape(row[key])+'%':key==='fixedFeesRub'&&native?cny(row.fixedFeesCny):displayRub(Number(row[key])))+'</strong><small>'+escape(caption)+'</small>'+details+'</td>';
      }).join('');
      const errors=[row.error,state.saveErrors[mode]].filter(Boolean);
      const status=errors.join(' · ') || (row.missing.length?(row.result?'参考价，未计':'待核 ')+row.missing.join('、'):row.priceNote||'');
      const target=row.result?(crossborder?cny(row.result.targetProfitCny):rub(row.result.targetProfitRub)):input.targetProfitAmount!==undefined?escape(input.targetProfitAmount)+' '+escape(input.targetProfitCurrency||'CNY'):'—';
      const saved=state.saved[mode]?.signature===JSON.stringify(row.input);
      const partial=row.result&&row.missing.length?'<small>参考价</small>':'';
      let categoryNote='';
      if(input.platform==='ozon' && mode==='RFBS'){
        const rule=lookup?.realFbsCategory;
        const link=/^https:\/\//.test(rule?.sourceUrl||'')?' <a href="'+escape(rule.sourceUrl)+'" target="_blank" rel="noopener noreferrer">类目规则</a>':'';
        const text=rule?.note || '类目适用性待核实。请先匹配平台商品类型。';
        categoryNote='<small>'+escape(text)+link+'</small>';
      }
      const label=mode==='RFBS'?(crossborder?'FBS · 跨境卖家仓':'realFBS'):mode==='FBS_LAST_MILE'?'FBS Last Mile':mode;
      return '<tr data-mode="'+mode+'"><th scope="row">'+label+'</th>'+inputs+'<td>'+(crossborder?cny(row.result?.salePriceCny):rub(row.result?.salePrice))+partial+'</td><td>'+(crossborder?cny(row.result?.listPriceCny):rub(row.result?.listPrice))+partial+'</td><td>'+target+'</td><td><button type="button" class="btn small" data-save '+(!row.input||ctx.readOnly||saved||state.saving[mode]?'disabled':'')+'>'+(state.saving[mode]?'保存中':saved?'已保存':'保存方案')+'</button><small role="status">'+escape(status)+'</small>'+categoryNote+'</td></tr>';
    }).join('');
    const busy=draft.ratesLoading||jobs.some(j=>!state.cache.get(j.url)||state.cache.get(j.url).loading);
    root.innerHTML='<div class="panel-head"><div class="panel-title"><h2>履约定价对比</h2><p>'+ (crossborder?(input.platform==='ozon'?'Lotmi（Ozon 跨境） · CNY':'中国跨境卖家 · CNY'):'俄罗斯本土卖家 · RUB') +'</p></div><button type="button" class="btn small" data-refresh '+(busy||(!ctx.refreshRates&&!jobs.length)?'disabled':'')+'>'+(busy?'读取费率中':'刷新费率')+'</button></div><div class="table-scroll"><table><thead><tr><th>履约方式</th>'+fields.map(([,label])=>'<th>'+(crossborder?label.replace('RUB','CNY'):label)+'</th>').join('')+'<th>活动成交价</th><th>建议上架价</th><th>每件目标利润</th><th>方案</th></tr></thead><tbody>'+table+'</tbody></table></div>';
  }
  state.render=render;
  const refresh=()=>{if (!active())return;render();state.timer=setTimeout(load,500);};
  async function load() {
    if(!active())return;
    for (const job of jobs) {
      if(state.cache.has(job.url))continue;
      const entry={loading:true};state.cache.set(job.url,entry);
      try {
        const response=await ctx.lookup(job.url);
        entry.value=response.shipping?.mode==='ozon-route'
          ? {...response,platform:'ozon',fulfillment:response.shipping.fulfillment}
          : response;
      }
      catch(error){entry.error=error instanceof TypeError?'暂时无法连接费率服务。':error.message;}
      finally{entry.loading=false;}
      if(!active()){if(ctx.active())state.render?.();return;}
      if(!root.contains(root.ownerDocument.activeElement)||root.ownerDocument.activeElement?.tagName!=='INPUT')render();
    }
  }
  root.onclick=async event=>{
    if(event.target.closest('[data-refresh]')){jobs.forEach(job=>state.cache.delete(job.url));refresh();await ctx.refreshRates?.();return;}
    if(!event.target.closest('[data-save]'))return;
    const mode=event.target.closest('[data-mode]')?.dataset.mode,row=rows().find(r=>r.fulfillment===mode);
    if(!row?.input||ctx.readOnly||state.saving[mode])return;
    state.saving[mode]=true;delete state.saveErrors[mode];render();
    const signature=JSON.stringify(row.input);
    try{
      const saved=state.saved[mode];
      const plan=await ctx.save({...row.input,name:(input.name||input.sku||input.category||'商品')+' · '+mode},saved?.id,state.saveKeys[mode]??=ctx.makeId());
      state.saved[mode]={id:plan.id,signature};
    }catch(error){state.saveErrors[mode]=error instanceof TypeError?'保存状态待确认，恢复连接后可重试。':error.message;}
    finally{state.saving[mode]=false;render();}
  };
  refresh();
}
