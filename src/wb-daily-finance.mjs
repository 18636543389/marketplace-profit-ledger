import {randomUUID} from 'node:crypto';
import {wbVerifiedReportCurrencies} from './wb.mjs';
import {wbAccountingEntry} from './wb-shop-charges.mjs';
import {addWbSettlementParts,resolveDailyGroups} from './wb-report-posting.mjs';

const DAY=86400000;
const dayBefore=(day,n)=>new Date(Date.parse(day)-n*DAY).toISOString().slice(0,10);
const key=market=>'wbDailyFinance:'+market;
function scope(store){
  const cfg=store.get('settings',{});
  return {market:cfg.wbSellerMarket==='cn'?'cn':'ru',seller:String(cfg.accountId??'')};
}
function stateFor(store,{market,seller}){
  const state=store.get(key(market),{});
  return state.seller===seller?state:{};
}
export function wbDailyState(store){
  const {from,to,cursor,lastReadAt,lastCompleteAt,lastCount}=stateFor(store,scope(store));
  return {from,to,cursor,lastReadAt,lastCompleteAt,lastCount};
}
// Both periods use the same endpoint and token bucket. Give weekly work at
// least one turn between daily pages; manual weekly reads always keep priority.
export function wbDailyDue(store,now=Date.now()){
  const s=stateFor(store,scope(store)),weekly=store.get('realtimeFinanceState',{});
  const weeklyAttempt=Date.parse(weekly.lastAttemptAt);
  return Number.isFinite(weeklyAttempt) && weekly.source!=='daily' &&
    (!s.lastAttemptAt || weeklyAttempt>Date.parse(s.lastAttemptAt)) &&
    (!s.lastCompleteAt || now-Date.parse(s.lastCompleteAt)>=12*3600000);
}
export async function readWbDailyFinance(store,client,{today,now=Date.now(),onRevision=()=>{}}){
  const identity=scope(store),{seller,market}=identity;
  const state=stateFor(store,identity),startedAt=new Date(now).toISOString();
  const pending=state.cursor>0 && state.to>=dayBefore(today,30);
  const from=pending?state.from:dayBefore(today,7),to=pending?state.to:today;
  const cursor=pending?state.cursor:0,generation=pending?state.generation:randomUUID();
  const db=store.db;
  db.exec(`CREATE TABLE IF NOT EXISTS wb_daily_finance (
    market TEXT NOT NULL, seller TEXT NOT NULL, rrd INTEGER NOT NULL, report TEXT NOT NULL,
    date TEXT NOT NULL, posting TEXT NOT NULL, raw TEXT NOT NULL, parts TEXT NOT NULL, generation TEXT NOT NULL,
    PRIMARY KEY(market,seller,rrd)) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS wb_daily_finance_date ON wb_daily_finance(market,seller,date);
    CREATE INDEX IF NOT EXISTS wb_daily_finance_order ON wb_daily_finance(market,seller,posting)`);
  const find=db.prepare('SELECT parts FROM wb_daily_finance WHERE market=? AND seller=? AND rrd=?');
  const findRowFx=rrd=>{
    const old=find.get(market,seller,rrd);
    if(!old)return null;
    const e=JSON.parse(old.parts).find(part=>part.originalCurrency==='CNY');
    return e?{rubPerCny:e.rubPerCny,fxSource:e.fxSource}:null;
  };
  store.set(key(market),{...state,seller,lastAttemptAt:startedAt});
  const page=await client.fetchDailyFinancePage({from,to,cursor,findRowFx,verifiedReports:wbVerifiedReportCurrencies(store,'daily')});
  const after=scope(store);
  if(after.market!==market||after.seller!==seller)throw new Error('WB 店铺身份已变更，请重新同步日报。');
  return store.transaction(()=>{
    const write=db.prepare(`INSERT INTO wb_daily_finance VALUES(?,?,?,?,?,?,?,?,?)
      ON CONFLICT(market,seller,rrd) DO UPDATE SET report=excluded.report,date=excluded.date,
        posting=excluded.posting,raw=excluded.raw,parts=excluded.parts,generation=excluded.generation`);
    let changed=0;
    const cfg=store.get('settings',{});
    for(const row of page.rows){
      const previous=find.get(market,seller,row.rrdId)?.parts;
      const saved=market==='cn'&&previous?JSON.parse(previous):[];
      const entries=market==='cn'?row.entries.map(part=>part.rubPerCny?part:{...part,
        ledgerRubPerCny:saved.find(v=>v.id===part.id)?.ledgerRubPerCny??(previous?cfg.legacyRubPerCny:null)??cfg.rubPerCny??10}):row.entries;
      const parts=JSON.stringify(entries);
      if(previous!==parts)changed++;
      write.run(market,seller,row.rrdId,row.reportId,row.date,row.raw.srid||'',JSON.stringify(row.raw),parts,generation);
    }
    // A terminal but empty query does not withdraw an already published report.
    // Remove stale rows only for report IDs actually observed on this full pass.
    if(page.complete)changed+=db.prepare(`DELETE FROM wb_daily_finance WHERE market=? AND seller=? AND date BETWEEN ? AND ?
      AND generation<>? AND report IN (SELECT report FROM wb_daily_finance WHERE market=? AND seller=? AND generation=?)`)
      .run(market,seller,from,to,generation,market,seller,generation).changes;
    const saved={...state,seller,from,to,generation,cursor:page.complete?0:page.cursor,lastAttemptAt:startedAt,
      lastReadAt:startedAt,lastCompleteAt:page.complete?startedAt:state.lastCompleteAt??null,lastCount:page.rows.length};
    store.set(key(market),saved);
    if(changed)onRevision();
    return {from,to,count:page.rows.length,changedCount:changed,complete:page.complete};
  });
}

function acceptedReports(archive){
  const excluded=new Set(archive.excluded.map(r=>r.reportId));
  return archive.verifications.filter(r=>!excluded.has(r.reportId));
}

export function wbDailyEntries(store,weekly,archive,review=[]){
  if(!store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='wb_daily_finance'").get())return [];
  const {market,seller}=scope(store);
  const pinned=acceptedReports(archive);
  const completed=stateFor(store,{market,seller}).weeklyDays??{};
  const rows=store.db.prepare("SELECT rrd,report,date,parts,json_extract(raw,'$.reportType') AS type FROM wb_daily_finance WHERE market=? AND seller=? ORDER BY date,rrd").all(market,seller);
  if(!rows.length)return [];
  const weeklyRows=Map.groupBy(weekly.filter(e=>/^wb:\d+:/.test(e.id)),e=>e.id.split(':')[1]);
  const existingIds=new Set(weeklyRows.keys()),apiReports=new Set(rows.map(r=>r.report)),groups=new Map();
  for(const row of rows){
    const types=completed[row.date]??[];
    // Consume authoritative identities first, before any signature-based pairing.
    if(existingIds.has(String(row.rrd))){weeklyRows.delete(String(row.rrd));continue;}
    if(([1,2].includes(row.type)&&types.includes(String(row.type)))||pinned.some(r=>r.reportId===row.report))continue;
    addWbSettlementParts(groups,'daily',JSON.parse(row.parts).map(wbAccountingEntry));
  }
  if(!groups.size)return [];
  const dates=new Set(rows.map(row=>row.date));
  for(const fees of weeklyRows.values())if(dates.has(fees[0].date))addWbSettlementParts(groups,'official',fees);
  // A different daily ID can represent the same operation in the seller portal.
  // Rows of matching report IDs above already consumed their own archive.
  const portal=archive.entries.filter(e=>dates.has(e.date)&&!apiReports.has(e.reportId));
  for(const fees of Map.groupBy(portal,e=>e.reportId+':'+e.reportSequence).values())addWbSettlementParts(groups,'official',fees);
  return resolveDailyGroups(groups,review);
}

// Only published weekly report periods whose detail pagination reached a
// terminal 204 supersede the daily ledger. An empty weekly response proves no
// report was returned, and must leave previously observed daily amounts intact.
export function recordWbWeeklyDays(store,responses){
  const id=scope(store),state=stateFor(store,id),weeklyDays={...state.weeklyDays};
  const closed=new Set(responses.filter(p=>p.status===204).map(p=>p.from+'|'+p.to));
  const periods=new Set();
  let changed=false;
  for(const p of responses){
    if(p.status!==200||!Array.isArray(p.response)||!closed.has(p.from+'|'+p.to))continue;
    for(const row of p.response){
      if(!row.reportId||!/^\d{4}-\d{2}-\d{2}$/.test(row.dateFrom)||!/^\d{4}-\d{2}-\d{2}$/.test(row.dateTo))continue;
      const type=String(row.reportType??'');
      if(!['1','2'].includes(type))continue;
      const range=[p.from,p.to,row.dateFrom,row.dateTo,type].join('|');
      if(periods.has(range))continue;
      periods.add(range);
      const days=(Date.parse(row.dateTo)-Date.parse(row.dateFrom))/DAY;
      if(!Number.isInteger(days)||days<0||days>6)continue;
      let date=row.dateFrom>p.from?row.dateFrom:p.from;
      const end=row.dateTo<p.to?row.dateTo:p.to;
      for(;date<=end;date=dayBefore(date,-1)){
        if((weeklyDays[date]??[]).includes(type))continue;
        weeklyDays[date]=[...(weeklyDays[date]??[]),type];
        changed=true;
      }
    }
  }
  if(changed)store.set(key(id.market),{...state,seller:id.seller,weeklyDays});
  return changed;
}
