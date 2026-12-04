import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {createWbFinanceFxLookup,parseWbFinancePages,wbVerifiedReportCurrencies,WB_CHECKPOINT_TTL} from './wb.mjs';
import {wbFinanceTaskFresh,wbTaskWindow} from './wb-finance-task.mjs';

const DAY=86400000, DETAIL='/api/finance/v1/sales-reports/detailed';
const fresh=(time,now)=>Number.isFinite(time)&&time<=now&&time>now-WB_CHECKPOINT_TTL;
const isoDay=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&
  Number.isFinite(Date.parse(value))&&new Date(Date.parse(value)).toISOString().slice(0,10)===value;
function requireEvidence(condition){if(!condition)throw new Error('WB 缓存页与同步任务、游标或已有流水不一致。');}
function readPages(store,tokenHash,now,verifiedReports){
  const task=store.get('wbFinanceTask');
  if(!wbFinanceTaskFresh(task,tokenHash,now))return [];
  requireEvidence(isoDay(task.from)&&isoDay(task.to)&&task.from<=task.to&&Date.parse(task.to)-Date.parse(task.from)<365*DAY);
  const saved=store.get('wbFinanceCheckpoints');
  if(saved?.tokenHash!==tokenHash)return [];
  requireEvidence(saved.version===1&&Array.isArray(saved.windows)&&saved.windows.length<=32&&
    Buffer.byteLength(JSON.stringify(saved))<=128*1024*1024);
  const byStart=new Map();
  for(const w of saved.windows){
    if(!Number.isFinite(w?.createdAt)||w.createdAt>now||w.createdAt<task.startedAt||!wbTaskWindow(task,w.from,w.to))continue;
    const key=w.from+':'+w.to;
    requireEvidence(!byStart.has(key)&&w.period==='weekly'&&typeof w.complete==='boolean'&&Array.isArray(w.pages)&&
      Number.isSafeInteger(w.cursor)&&w.cursor>=0&&w.cursor===(w.pages.at(-1)?.at(-1)?.rrdId??0));
    byStart.set(key,{...w,pages:[...w.pages]});
  }
  const reject=store.get('wbFinanceRejectedPage');
  const received=Date.parse(reject?.receivedAt);
  if(reject?.version===1&&reject.tokenHash===tokenHash&&reject.endpoint===DETAIL&&reject.errorCode==='CURRENCY_ERROR'&&
    fresh(received,now)&&received>=task.startedAt&&wbTaskWindow(task,reject.from,reject.to)&&Array.isArray(reject.response)&&
    reject.response.length&&Buffer.byteLength(JSON.stringify(reject.response))<=8*1024*1024&&
    reject.response.every(row=>String(row?.currency).trim().toUpperCase()==='CNY'||
      (row?.currency==null||row.currency==='')&&verifiedReports.has(String(row?.reportId)))){
    const key=reject.from+':'+reject.to;
    const w=byStart.get(key)??{from:reject.from,to:reject.to,pages:[],cursor:0,complete:false,createdAt:received};
    // A newer verified page supersedes a diagnostic response for that page.
    if(!w.complete&&received>=(w.updatedAt??w.createdAt)&&reject.page===w.pages.length+1&&reject.cursor===w.cursor){
      w.pages.push(reject.response);
      w.rejectedIndex=w.pages.length-1;
      w.receivedAt=received;
      byStart.set(key,w);
    }
  }
  return [...byStart.values()].filter(w=>w.pages.length);
}

function refreshStatus(store,tokenHash,key='wbPartialFinance'){
  const windows=store.db.prepare(`SELECT p.date_from AS "from",p.date_to AS "to",COUNT(DISTINCT p.hash) AS pages,
    COUNT(*) AS rowCount,SUM(r.entry_count) AS entryCount FROM wb_partial_finance_rows r
    JOIN wb_partial_finance_pages p ON p.hash=r.page_hash WHERE p.token_hash=? GROUP BY p.date_from,p.date_to ORDER BY p.date_from,p.date_to`).all(tokenHash);
  const sum=field=>windows.reduce((n,w)=>n+w[field],0);
  const partial=windows.length?{tokenHash,from:windows[0].from,to:windows.reduce((to,w)=>w.to>to?w.to:to,''),complete:false,
    pages:sum('pages'),rowCount:sum('rowCount'),entryCount:sum('entryCount'),windows}:null;
  store.set(key,partial);
  return partial;
}

export function correctWbLoyaltyEntries(store){
  const duplicates=store.db.prepare(`SELECT id FROM entries WHERE mode='live' AND id GLOB 'wb:[0-9]*:cashbackDiscount'
    AND json_extract(value,'$.sourceField')='cashbackDiscount' AND json_extract(value,'$.rawType')='WB 忠诚折扣补偿'`).all();
  if(!duplicates.length)return 0;
  const overrides=store.get('quantityOverrides',{}),remove=store.db.prepare("DELETE FROM entries WHERE mode='live' AND id=?");
  const partial=store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='wb_partial_finance_rows'").get();
  const decrease=partial&&store.db.prepare('UPDATE wb_partial_finance_rows SET entry_count=entry_count-1 WHERE rrd_id=?');
  for(const {id} of duplicates){
    remove.run(id);delete overrides[id];
    if(decrease)decrease.run(Number(id.split(':')[1]));
  }
  store.set('quantityOverrides',overrides);
  if(partial){
    store.db.exec('DELETE FROM wb_partial_finance_rows WHERE entry_count=0');
    for(const key of ['wbPartialFinance','wb-market:ru:wbPartialFinance','wb-market:cn:wbPartialFinance']){
      const prior=store.get(key);
      if(prior?.tokenHash)refreshStatus(store,prior.tokenHash,key);
    }
  }
  return duplicates.length;
}

// Call in the transaction installing the complete result, including an unchanged result.
export function clearWbPartialFinanceRange(store,{from,to}){
  const partial=store.get('wbPartialFinance');
  if(!partial)return false;
  if(!store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='wb_partial_finance_rows'").get()){
    store.set('wbPartialFinance',null);return true;
  }
  const removed=store.db.prepare('DELETE FROM wb_partial_finance_rows WHERE date BETWEEN ? AND ? AND page_hash IN (SELECT hash FROM wb_partial_finance_pages WHERE token_hash=?)').run(from,to,partial.tokenHash).changes;
  if(removed){refreshStatus(store,partial.tokenHash);return true;}
  return false;
}

export function recoverWbFinancePages(store,{tokenHash,now=Date.now()}={}){
  const result={ok:true,changed:false,entryCount:0,orderCount:0,partial:null};
  try{
    const previous=store.get('wbPartialFinance');
    result.partial=previous?.tokenHash===tokenHash?previous:null;
    if(!tokenHash)return result;
    return store.transaction(()=>{
      const verifiedReports=wbVerifiedReportCurrencies(store);
      const windows=readPages(store,tokenHash,now,verifiedReports);
      if(!windows.length)return result;
      const rubPerCny=store.get('settings',{}).rubPerCny??null,findRowFx=createWbFinanceFxLookup(store);
      const overrides=store.get('quantityOverrides',{});
      const latest=store.get('lastSync');
      const data=windows.map(w=>({...w,parsed:parseWbFinancePages({...w,rubPerCny,...w.financeFx,findRowFx,verifiedReports})}));
      store.db.exec(`CREATE TABLE IF NOT EXISTS wb_partial_finance_pages(hash TEXT PRIMARY KEY,token_hash TEXT NOT NULL,date_from TEXT NOT NULL,date_to TEXT NOT NULL,payload TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS wb_partial_finance_rows(rrd_id INTEGER PRIMARY KEY,date TEXT NOT NULL,entry_count INTEGER NOT NULL,page_hash TEXT NOT NULL)`);
      const selectRow=store.db.prepare("SELECT id,value FROM entries WHERE mode='live' AND id>=? AND id<?");
      const insert=store.db.prepare("INSERT INTO entries(mode,id,date,value) VALUES ('live',?,?,?)");
      const addPage=store.db.prepare('INSERT OR IGNORE INTO wb_partial_finance_pages VALUES (?,?,?,?,?)');
      const addRow=store.db.prepare('INSERT INTO wb_partial_finance_rows VALUES (?,?,?,?)');
      const existingOrder=store.db.prepare("SELECT 1 FROM order_meta WHERE mode='live' AND posting_number=?");
      const laterSync=store.db.prepare('SELECT 1 FROM raw_sync WHERE created_at>=? AND date_from<=? AND date_to>=? LIMIT 1');
      const pendingOrders=new Map(),ambiguous=new Set();
      let entryCount=0;
      for(const w of data){
        const parsed=w.parsed,components=Map.groupBy(parsed.entries,e=>Number(e.id.split(':')[1]));
        const linked=new Set();
        for(const page of parsed.rawResponses){
          const source=w.rejectedIndex===page.page-1?'currency_revalidated':'verified_checkpoint';
          const observedAt=source==='currency_revalidated'?w.receivedAt:w.createdAt;
          const stamp=new Date(observedAt).toISOString();
          let digest;
          for(const row of page.response){
            const parts=components.get(row.rrdId);
            if(!parts)continue;
            components.delete(row.rrdId);
            // A more recent full sync can have corrected or removed the old row.
            if((latest?.at>=stamp&&latest.from<=row.rrDate&&latest.to>=row.rrDate)||laterSync.get(stamp,row.rrDate,row.rrDate))continue;
            const prefix='wb:'+row.rrdId;
            const existing=selectRow.all(prefix+':',prefix+';');
            if(existing.length){
              const candidates=new Map(parts.map(e=>[e.id,e]));
              requireEvidence(existing.length===parts.length&&existing.every(e=>isDeepStrictEqual(JSON.parse(e.value),candidates.get(e.id))));
              continue;
            }
            requireEvidence(parts.every(e=>!Object.hasOwn(overrides,e.id)));
            if(!digest){
              const time=source==='currency_revalidated'?{receivedAt:stamp}:{windowCreatedAt:stamp};
              const payload=JSON.stringify({...page,tokenHash,source,...time});
              digest=createHash('sha256').update(payload).digest('hex');
              addPage.run(digest,tokenHash,w.from,w.to,payload);
            }
            for(const e of parts)insert.run(e.id,e.date,JSON.stringify(e));
            addRow.run(row.rrdId,row.rrDate,parts.length,digest);
            entryCount+=parts.length;
            if(parts[0].postingNumber)linked.add(parts[0].postingNumber);
          }
        }
        for(const order of parsed.orders){
          const key=order.postingNumber;
          if(!linked.has(key)||!order.products?.some(product=>product.sku)||existingOrder.get(key))continue;
          if(pendingOrders.has(key)&&!isDeepStrictEqual(pendingOrders.get(key),order))ambiguous.add(key);
          else pendingOrders.set(key,order);
        }
      }
      for(const key of ambiguous)pendingOrders.delete(key);
      const orders=[...pendingOrders.values()];
      if(orders.length)store.saveOrders('live',orders);
      if(!entryCount)return result;
      const partial=refreshStatus(store,tokenHash);
      store.set('dataRevision',store.get('dataRevision',0)+1);
      return {...result,partial,changed:true,entryCount,orderCount:orders.length};
    });
  }catch(error){
    return {...result,ok:false,error:error instanceof Error?error.message:'WB 缓存页恢复失败。'};
  }
}
