// Each shop has a dedicated database. Keep preliminary sales outside entries
// and scope them by WB market when the connection is switched.
export function createWbSalesReference({store,sellerMarket='ru',now=Date.now}){
  const market=typeof sellerMarket==='function'?sellerMarket:()=>sellerMarket;
  const db=store.db;
  db.exec(`CREATE TABLE IF NOT EXISTS wb_sales_reference(
    market TEXT NOT NULL, sale_id TEXT NOT NULL, posting_number TEXT NOT NULL,
    changed_key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(market,sale_id));
    CREATE INDEX IF NOT EXISTS wb_sales_ref_posting ON wb_sales_reference(market,posting_number)`);
  const find=db.prepare('SELECT changed_key,value FROM wb_sales_reference WHERE market=? AND sale_id=?');
  const write=db.prepare(`INSERT INTO wb_sales_reference(market,sale_id,posting_number,changed_key,value) VALUES(?,?,?,?,?)
    ON CONFLICT(market,sale_id) DO UPDATE SET posting_number=excluded.posting_number,changed_key=excluded.changed_key,value=excluded.value`);
  const byOrder=db.prepare('SELECT value FROM wb_sales_reference WHERE market=? AND posting_number=? ORDER BY sale_id');
  const anySale=db.prepare('SELECT 1 FROM wb_sales_reference LIMIT 1');
  const stateKey=region=>'wbSalesReferenceState:'+region;
  let active=false;
  const state=()=>store.get(stateKey(market()),{});
  async function sync(client,{from,to,onProgress}){
    if(active)throw Object.assign(new Error('WB 销售统计正在读取。'),{status:409});
    const region=market(),key=stateKey(region),last=state(),at=now();
    if(!['ru','cn'].includes(region))throw new Error('WB 店铺注册地区无效。');
    const until=Math.max(Date.parse(last.retryAt)||0,Date.parse(last.nextAllowedAt)||0);
    if(until>at)throw Object.assign(new Error('等待 WB 销售统计配额。'),{status:429,code:'RATE_LIMIT',retryAt:new Date(until).toISOString()});
    // Finish the prior range even after Moscow midnight. WB limits retrieval
    // to a moving 90-day window; a cursor remains usable within that window.
    const first=new Date(at+3*3600000-89*86400000).toISOString().slice(0,10);
    if(last.cursor && last.to>=first){
      from=last.from<first?first:last.from;
      to=last.to;
    }
    const resume=last.cursor && last.to===to && last.cursor.slice(0,10)>=from;
    const completedDay=last.lastSuccessAt?new Date(Date.parse(last.lastSuccessAt)+3*3600000).toISOString().slice(0,10):null;
    // A fixed historical range may have skipped later sales returned on the
    // same changed-date feed. Only extend it if its watermark is in-range.
    const safeExtension=last.to===completedDay && last.watermark?.slice(0,10)<=last.to;
    const incremental=!resume&&last.complete&&last.from<=from&&(last.to>=to||safeExtension)&&last.watermark?.slice(0,10)>=from;
    const cursor=resume?last.cursor:incremental?last.watermark:from;
    active=true;
    try{
      const page=await client.fetchSalesStatistics({from,to,cursor,onProgress});
      if(region!==market())throw Object.assign(new Error('WB 注册地区已更改，请重新读取。'),{status:409});
      let changedCount=0;
      const finished=new Date(now()).toISOString();
      return store.transaction(()=>{
        for(const row of page.rows){
          const prev=find.get(region,row.saleId),value=JSON.stringify(row);
          if(prev){
            if(BigInt(prev.changed_key)>BigInt(row.changedKey)||prev.value===value)continue;
            if(prev.changed_key===row.changedKey){
              // Before the currency-source field existed, an unlabelled sale
              // and a malformed code both stored null. Upgrade only if a
              // freshly fetched row confirms all other fields for this sale.
              const old=JSON.parse(prev.value),{currencySource,...withoutSource}=row;
              if(Object.hasOwn(old,'currencySource') ||
                !(old.currency===row.currency || old.currency==null&&currencySource==='chinaSellerCurrency') ||
                JSON.stringify({...withoutSource,currency:old.currency})!==JSON.stringify(old))
                throw new Error('WB 同一销售编号和更新时间对应了不同明细，已保留原记录。');
            }
          }
          write.run(region,row.saleId,row.postingNumber,row.changedKey,value);
          changedCount++;
        }
        const watermark=page.cursor||cursor;
        const result={from,to,cursor:page.cursor,watermark,complete:page.complete,boundaryOnly:!!page.boundaryOnly,receivedCount:page.receivedCount,changedCount,
          nextAllowedAt:page.nextAllowedAt,retryAt:null,lastAttemptAt:finished,lastSuccessAt:finished,lastError:null};
        store.set(key,result);
        return result;
      });
    }catch(error){
      const retryAt=error.code==='RATE_LIMIT'?error.retryAt:null;
      store.set(key,{...last,from,to,cursor:resume||incremental?cursor:null,lastAttemptAt:new Date(now()).toISOString(),
        complete:false,lastError:error.message,retryAt,nextAllowedAt:retryAt||last.nextAllowedAt||null});
      throw error;
    }finally{active=false;}
  }
  return {state,sync,hasRecords:()=>Boolean(anySale.get()),forOrder:posting=>byOrder.all(market(),posting).map(v=>JSON.parse(v.value))};
}
