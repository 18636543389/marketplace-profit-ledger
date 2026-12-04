import {wbShipmentObserved} from './cancellation.mjs';
const DAY=86400000, HOUR=3600000;
const iso=ms=>new Date(ms).toISOString();
const moscowDate=ms=>new Date(ms).toLocaleDateString('sv-SE',{timeZone:'Europe/Moscow'});
const isMarketplace=order=>order?.orderDateSource==='wb.marketplace.createdAt';
const isFeed=order=>order?.orderDateSource==='wb.analytics.createdAt';
const failure=(message,status)=>Object.assign(new Error(message),{status});

// The Marketplace rid and Statistics srid identify the same order. Marketplace
// supplies its creation time and item price; Statistics can confirm cancellation.
export function mergeWbOrder(previous,incoming){
  if(!previous)return incoming;
  if(![previous,incoming].some(order=>isMarketplace(order)||isFeed(order))){
    if(previous.orderDateSource==='wb.statistics.date' && incoming.orderDateSource==='wb.statistics.date'){
      const previousKey=previous.wbStatisticsChangedKey,nextKey=incoming.wbStatisticsChangedKey;
      if(previousKey && nextKey && BigInt(previousKey)>BigInt(nextKey))return previous;
      if(previous.status==='cancelled' && !incoming.status && (!nextKey||!previousKey||previousKey===nextKey))return {...incoming,status:'cancelled'};
    }
    return incoming;
  }
  const marketplace=isMarketplace(incoming)?incoming:isMarketplace(previous)?previous:null;
  const latestStatus=[previous,incoming].filter(o=>o.statusUpdatedAt).sort((a,b)=>Date.parse(b.statusUpdatedAt)-Date.parse(a.statusUpdatedAt))[0];
  const pricedFeed=[previous,incoming].filter(isFeed).sort((a,b)=>Date.parse(b.statusUpdatedAt)-Date.parse(a.statusUpdatedAt))[0];
  const preferred=marketplace||pricedFeed||incoming;
  const other=preferred===incoming?previous:incoming;
  const products=preferred.products?.length?preferred.products.map(item=>{
    const details=other.products?.find(product=>product.sku===item.sku);
    if(!details)return item;
    const prices=[latestStatus,preferred,other].map(o=>o?.products?.find(p=>p.sku===item.sku&&p.orderSales!=null)).filter(Boolean);
    const sellerPrice=prices.find(p=>p.orderSalesSource==='wb.analytics.sellerPrice');
    const price=sellerPrice||(item.wbMarketplacePrice?item:prices[0]);
    const merged={...details,...item,name:item.name||details.name||'',offerId:item.offerId||details.offerId||''};
    const feedQuotes=[latestStatus,preferred,other].map(o=>o?.products?.find(p=>p.sku===item.sku))
      .find(p=>p?.wbFeedPrice || p?.orderSalesSource==='wb.analytics.sellerPrice');
    if(feedQuotes?.wbFeedPrice)merged.wbFeedPrice=feedQuotes.wbFeedPrice;
    else if(feedQuotes)delete merged.wbFeedPrice;
    if(merged.wbFeedPrice){
      delete merged.orderSales;delete merged.orderSalesSource;delete merged.currency;
    }else if(price?.orderSales!=null){
      merged.orderSales=price.orderSales;merged.orderSalesSource=price.orderSalesSource;
    }else if(item.wbMarketplacePrice){
      delete merged.orderSales;delete merged.orderSalesSource;
    }
    return merged;
  }):other.products||[];
  let status=latestStatus?.status||incoming.status||previous.status||'';
  // Marketplace's status response is a snapshot, not a timed state-change
  // event. A later refresh of a creation page must not undo a known return.
  if([previous,incoming].some(order=>order.status==='returned'))status='returned';
  else if([previous,incoming].some(order=>order.marketplaceStatus?.status==='cancelled'||order.status==='cancelled'&&!order.statusUpdatedAt))status='cancelled';
  else if(marketplace?.marketplaceStatus?.status==='delivered'&&!['cancelled','returned'].includes(status))status='delivered';
  return {...other,...preferred,products,status,...(wbShipmentObserved(previous)?{wbShipmentObserved:true}:{}),...(latestStatus?{statusUpdatedAt:latestStatus.statusUpdatedAt,wbStatus:latestStatus.wbStatus}:{}),
    ...(latestStatus?.warehouseType?{warehouseType:latestStatus.warehouseType}:{})};
}

export function createWbLiveOrders({feed=false,store,client,configured,mode,settings,closing,bumpRevision,safeError,canonical,retryMetadata,validateRange,now=Date.now}){
  const key=feed?'wbFeedOrderState':'wbMarketplaceOrderState',name=feed?'WB 订单状态流':'WB FBS 发货单';
  let active=null;
  const read=()=>store.get(key,{});
  function state(){
    const saved=read(),config=settings(),enabled=config.enabled!==false,intervalSeconds=Math.max(60,saved.minimumIntervalSeconds||0,config.intervalSeconds||60),retry=retryMetadata(saved);
    const rateDeadline=saved.errorCode==='RATE_LIMIT' && Date.parse(saved.retryAt);
    const due=rateDeadline || Math.max(Date.parse(saved.retryAt)||0,Date.parse(saved.backoffUntil)||0,(Date.parse(saved.lastFinishedAt)||0)+intervalSeconds*1000);
    const {pending,...visible}=saved;
    return {...visible,enabled,intervalSeconds,running:Boolean(active),...retry,nextRunAt:enabled&&due>intervalSeconds*1000?iso(due):null};
  }
  function resetPermission(){
    const saved=read();
    if(['AUTH_ERROR','FORBIDDEN'].includes(saved.errorCode))store.set(key,{...saved,errorCode:null,lastError:null,backoffUntil:null,lastFinishedAt:null,failures:0});
  }
  async function start({source='manual',from,to}={}){
    if(closing())throw failure('服务正在关闭，请稍后重试。',503);
    if(active)throw failure(name+'正在读取。',409);
    if(!configured()||mode()==='demo')throw failure('请先连接真实 WB 店铺。',409);
    const previous=read(),automatic=source==='automatic',started=now(),current=state();
    if(automatic&&!current.enabled)throw failure('订单自动更新已关闭。',409);
    if(current.retryAt)throw Object.assign(failure(name+'正在限流，到期后可以重试。',429),{code:'RATE_LIMIT',...retryMetadata(current)});
    const today=moscowDate(started),recent=moscowDate(started-2*DAY),custom=from!=null||to!=null;
    if(custom){validateRange(from,to,366);if(to>today)throw failure('不能读取未来日期的订单。',400);}
    else {from=recent;to=today;}
    const history=automatic&&!feed&&previous.lastSuccessAt&&(!previous.last90DayHistoryAt||started-Date.parse(previous.last90DayHistoryAt)>=DAY);
    const wide=history||!automatic||!previous.lastWideAt||started-Date.parse(previous.lastWideAt)>=HOUR;
    const since=!custom&&!wide&&previous.lastThroughAt?iso(Date.parse(previous.lastThroughAt)-10*60000):undefined;
    if(history)from=moscowDate(started-89*DAY);
    if(automatic&&feed)from=moscowDate(started-364*DAY);
    const statusSince=automatic&&feed&&previous.lastThroughAt?iso(Date.parse(previous.lastThroughAt)-10*60000):undefined;
    let query={from,to,...(since?{since}:{}),...(statusSince?{statusSince}:{})};
    const resume=automatic&&previous.pending&&started-(previous.pending.started||0)<7*DAY;
    const task=resume?previous.pending:{query,started,custom,wide,history:Boolean(history)};
    query=task.query;
    store.set(key,{...previous,pending:task,lastAttemptAt:iso(started),source});
    const job=(async()=>{
      try{
        const api=await client();
        const result=feed?await api.fetchOrderFeed(query):await api.fetchMarketplaceOrders({...query,enrichStatuses:true});
        const segments=result?.coverage?.segments;
        if(!Array.isArray(result?.orders)||!Array.isArray(segments)||!segments.length)throw failure(name+'返回的数据缺少订单或分页范围。',400);
        const find=store.db.prepare("SELECT value FROM order_meta WHERE mode='live' AND posting_number=?");
        let changed=0;
        const finished=now(),bad=segments.find(s=>s.errorCode==='RATE_LIMIT')||segments.find(s=>!s.sourceComplete||s.missingDateCount);
        const pages=segments.reduce((sum,segment)=>sum+(Number.isSafeInteger(segment.pages)?segment.pages:0),0);
        const counted=!bad || pages>0 || result.orders.length>0;
        const count=counted?result.orders.length:null;
        const lastError=bad?safeError({message:bad.errorCode==='RATE_LIMIT'?
          (pages?'WB 已返回 '+pages+' 页，等待继续读取。':'WB 尚未返回本次查询的第一页。'):
          (result.warnings||[]).join('；')||name+'分页尚未完成。'}):null;
        const retry=retryMetadata(result),failures=bad?(previous.failures||0)+1:0;
        const errorCode=bad?.errorCode||null;
        store.transaction(()=>{
          const seen=new Set();
          for(const order of result.orders){
            const correctSource=feed?isFeed(order):isMarketplace(order)&&order.deliverySchema==='FBS';
            if(!correctSource||!order.postingNumber||!Number.isFinite(Date.parse(order.orderAt))||order.orderDate!==moscowDate(Date.parse(order.orderAt))||order.orderDate<query.from||order.orderDate>query.to||seen.has(order.postingNumber))throw failure(name+'的订单标识或下单时间无效，已保留原数据。',400);
            seen.add(order.postingNumber);
            const record=find.get(order.postingNumber),old=record?JSON.parse(record.value):null;
            const merged=mergeWbOrder(old,order);
            if(canonical(old)!==canonical(merged)){store.saveOrders('live',[merged]);changed++;}
          }
          if(changed)bumpRevision();
          if(mode()==='empty'&&(changed||!bad))store.set('mode','live');
          const wait=['AUTH_ERROR','FORBIDDEN'].includes(errorCode)?6*HOUR:Math.min(HOUR,60000*2**Math.min(6,failures));
          store.set(key,{...read(),lastFinishedAt:iso(finished),pages,count,changed:counted?changed:null,from:query.from,to:query.to,lastError,errorCode,
            minimumIntervalSeconds:Number(result.intervalSeconds)||0,pending:errorCode==='RATE_LIMIT'?task:null,
            failures,backoffUntil:bad&&!retry.retryAt?iso(finished+wait):null,retryAt:retry.retryAt||null,retryAfterSeconds:retry.retryAfterSeconds||null,
            ...(bad?{}:{lastSuccessCount:count,lastSuccessAt:iso(finished),...(!feed&&query.from<=moscowDate(task.started-89*DAY)&&query.to===moscowDate(task.started)?{last90DayHistoryAt:iso(task.started)}:{}),...(!task.custom?{lastThroughAt:feed?result.statusThrough:iso(task.started),...(task.wide?{lastWideAt:iso(task.started)}:{})}:{})})});
        });
        return {fetchSucceeded:!bad,complete:false,pages,count,changedCount:counted?changed:null,error:lastError,...retry};
      }catch(error){
        const retry=retryMetadata(error),finished=now(),failures=(previous.failures||0)+1,lastError=safeError(error);
        const delay=['AUTH_ERROR','FORBIDDEN'].includes(error.code)?6*HOUR:Math.min(HOUR,60000*2**Math.min(6,failures));
        store.set(key,{...read(),pages:0,count:null,changed:null,failures,lastError,errorCode:error.code||null,pending:error.code==='RATE_LIMIT'?task:null,lastFinishedAt:iso(finished),backoffUntil:retry.retryAt?null:iso(finished+delay),...retry});
        return {fetchSucceeded:false,complete:false,pages:0,count:null,changedCount:null,error:lastError,...retry};
      }
    })();
    active=job;
    void job.finally(()=>{if(active===job)active=null;}).catch(()=>{});
    return {accepted:true,job};
  }
  return {state,start,resetPermission,whenIdle:()=>active};
}
