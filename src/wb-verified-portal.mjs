import {createHash} from 'node:crypto';
import {buildWbReportPostings} from './wb-report-posting.mjs';

const setting='wbVerifiedPortalReports';
const endpoint='/api/finance/v1/sales-reports/detailed';
const day=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(value))&&new Date(Date.parse(value)).toISOString().slice(0,10)===value;
function checked(ok,reason){if(!ok)throw Object.assign(new Error(reason),{status:409});}
function identity(store){
  const cfg=store.get('settings',{});
  if(cfg.platform!=='wb'||!String(cfg.accountId??'').trim()||!['ru','cn'].includes(cfg.wbSellerMarket??'ru'))return null;
  return {sellerIdSha256:createHash('sha256').update(String(cfg.accountId).trim().toLowerCase()).digest('hex'),market:cfg.wbSellerMarket??'ru'};
}
export function verifiedPortalReports(store){
  const all=store.get(setting,[]);if(!all.length)return [];
  const scope=identity(store);
  return scope?all.filter(r=>r.sellerIdSha256===scope.sellerIdSha256&&r.market===scope.market):[];
}

// Called by the authenticated seller-evidence import, with independent portal observations.
export function pinPortalReports(store,reports,{sellerIdSha256,market,actorId}={}){
  checked(typeof actorId==='string'&&actorId.trim().length>0&&actorId.length<=200&&Array.isArray(reports)&&reports.length>0,'请提供核验人和待核验的 WB 报表。');
  return store.transaction(()=>{
    const actual=identity(store);
    checked(actual&&actual.sellerIdSha256===sellerIdSha256&&actual.market===market,'WB 卖家身份或注册地区与核验来源不一致。');
    const all=store.get(setting,[]),data=[...all],seen=new Set(),cfg=store.get('settings',{});
    const verifiedAt=new Date().toISOString();
    for(const input of reports){
      const {reportId,workbookSha256,from,to,period,currency,netAmount,source,sourceReference}=input;
      checked(/^\d{1,20}$/.test(reportId)&&typeof reportId==='string'&&!seen.has(reportId),'WB 周报编号缺失或重复。');seen.add(reportId);
      const elapsed=(Date.parse(to)-Date.parse(from))/86400000;
      checked(day(from)&&day(to)&&((period==='weekly'&&elapsed>=0&&elapsed<=6)||(period==='daily'&&elapsed===0)),'WB 官方账期或周期类型无效。');
      checked(['wb-seller-portal','wb-signed-settlement'].includes(source)&&typeof sourceReference==='string'&&sourceReference.trim().length>0&&sourceReference.length<=500,'缺少卖家后台或签章结算凭证来源。');
      const archived=store.wbFinanceReport(reportId),index=store.wbFinanceReports().find(r=>r.reportId===reportId);
      checked(/^[a-f0-9]{64}$/.test(workbookSha256)&&index?.fingerprint===workbookSha256&&archived?.workbookSha256===workbookSha256,'已归档原件与核验工作簿指纹不同。');
      checked(['RUB','CNY'].includes(currency)&&(!archived.currencyVerified||archived.currency===currency),'官方和原件币种不一致。');
      checked(typeof netAmount==='string'&&/^-?\d{1,14}\.\d{2}$/.test(netAmount)&&netAmount===archived.summary?.netRub,'官方应付金额与周报明细净额不一致。');
      const verified={reportId,workbookSha256,from,to,period,currency,netAmount,source,sourceReference,sellerIdSha256,market};
      const prior=data.find(r=>r.reportId===reportId&&r.sellerIdSha256===sellerIdSha256&&r.market===market);
      if(prior){
        checked(Object.entries(verified).every(([key,value])=>prior[key]===value),'同一周报已有不同的核验证据。');
        continue;
      }
      const rate=Number(cfg.rubPerCny??10);
      checked(rate>0&&Number.isFinite(rate)&&rate<=100000,'WB 入账折算汇率无效。');
      data.push({...verified,rubPerCny:rate,fxSource:cfg.rubPerCny==null?'default':'configured',actorId,verifiedAt});
    }
    if(data.length>all.length){store.set(setting,data);store.set('dataRevision',store.get('dataRevision',0)+1);}
    return {added:data.length-all.length,verified:reports.length};
  });
}
function reportIds(store,entries){
  const ids=new Set(entries.filter(e=>/^wb:\d+:/.test(e.id)&&!e.reportId).map(e=>e.id.split(':')[1]));
  const found=new Map();
  function collect(rows){
    for(const row of rows??[]){
      const key=String(row?.rrdId),report=String(row?.reportId??'');
      if(!ids.has(key)||!/^\d{1,20}$/.test(report))continue;
      found.set(key,found.has(key)&&found.get(key)!==report?null:report);
    }
  }
  if(!ids.size)return found;
  if(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='wb_partial_finance_pages'").get()){
    for(const r of store.db.prepare('SELECT payload FROM wb_partial_finance_pages').iterate())collect(JSON.parse(r.payload).response);
  }
  for(const {value} of store.db.prepare('SELECT value FROM raw_sync ORDER BY id DESC').iterate()){
    const responses=JSON.parse(value);if(!Array.isArray(responses))continue;
    for(const envelope of responses){
      const pages=Array.isArray(envelope?.rawResponses)?envelope.rawResponses:[envelope];
      for(const p of pages)if(p?.endpoint===endpoint&&p.status===200&&Array.isArray(p.response))collect(p.response);
    }
  }
  return found;
}
export function verifiedReportPostings(store,entries){
  const verifications=verifiedPortalReports(store);
  if(!verifications.length)return {entries:[],excluded:[],verifications:[]};
  const stamp=store.db.isTransaction?null:store.db.prepare('SELECT total_changes() AS writes,(SELECT data_version FROM pragma_data_version) AS version').get();
  const cached=postingCache.get(store);
  if(stamp&&cached&&cached.writes===stamp.writes&&cached.version===stamp.version)return cached.result;
  const reports=verifications.map(v=>store.wbFinanceReport(v.reportId)).filter(Boolean);
  const result=buildWbReportPostings({reports,entries,verifications,reportIdByRrdId:reportIds(store,entries)});
  result.verifications=verifications;
  if(stamp)postingCache.set(store,{...stamp,result});
  return result;
}
const postingCache=new WeakMap();
export function addReportOrderDates(orders,entries){
  const dates=new Map(),conflicts=new Set(),yandexOrders=new Set();
  for(const e of entries)if(['wb.report.saleDate','wb.daily.rrDate','yandex-netting.transactionDate'].includes(e.dateSource)&&e.postingNumber&&day(e.orderDate)){
    const previous=dates.get(e.postingNumber);
    if(previous&&previous!==e.orderDate)conflicts.add(e.postingNumber);
    else dates.set(e.postingNumber,e.orderDate);
    if(e.dateSource==='yandex-netting.transactionDate')yandexOrders.add(e.postingNumber);
  }
  if(!dates.size)return orders;
  const byId=new Map(orders.map(o=>[o.postingNumber,o]));
  for(const [postingNumber,orderDate] of dates){
    const current=byId.get(postingNumber);
    if(!conflicts.has(postingNumber)&&!current?.orderDate){
      const yandex=yandexOrders.has(postingNumber);
      byId.set(postingNumber,{postingNumber,deliverySchema:yandex?'YANDEX':'WB',products:[],...current,orderDate,
        orderDateSource:yandex?'yandex.netting.orderCreationDate':'wb.report.orderDate'});
    }
  }
  return [...byId.values()];
}
