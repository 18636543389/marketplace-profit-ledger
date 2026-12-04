import {wbSettlementAmounts} from './wb.mjs';
import {wbAccountingEntry} from './wb-shop-charges.mjs';
import {isDeepStrictEqual} from 'node:util';

const day=s=>typeof s==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(s)&&Number.isFinite(Date.parse(s))&&new Date(s).toISOString().slice(0,10)===s;
const check=(condition,message)=>{if(!condition)throw new Error(message);};
function cents(value){
  const m=/^(-?)(\d{1,15})(?:\.(\d{1,2}))?$/.exec(String(value));
  check(m,'金额精度或格式不明确。');
  return (m[1]?-1n:1n)*(BigInt(m[2])*100n+BigInt((m[3]||'').padEnd(2,'0')));
}
// The seller portal translates these labels while the API can return Russian.
// Only normalize documented equivalents when matching the same financial event.
const reportTerms=new Map([
  ['销售','продажа'],['退货','возврат'],['配送','логистика'],['物流','логистика'],
]);
function term(value){
  const normalized=String(value??'').trim().toLowerCase();
  return reportTerms.get(normalized)??normalized;
}
const deliveryReasons=new Map([
  ['销售时给客户','к клиенту при продаже'],['к клиенту при продаже','к клиенту при продаже'],
  ['取消时给客户','к клиенту при отмене'],['к клиенту при отмене','к клиенту при отмене'],
]);
function reason(entry){
  const original=String(entry.platformReason??'');
  return term(entry.platformOperationName)==='логистика'
    ? deliveryReasons.get(original.trim().toLowerCase())??original : original;
}
const nativeAmount=e=>e.originalCurrency?e.originalAmount:e.amount;

function fileRows(report,v){
  check(/^\d{1,20}$/.test(report.reportId)&&/^[a-f\d]{64}$/i.test(report.workbookSha256)&&v.workbookSha256===report.workbookSha256,'工作簿指纹或报告编号不匹配。');
  check(['weekly','daily'].includes(v.period)&&day(v.from)&&day(v.to)&&v.from<=v.to&&
    (v.period!=='daily'||v.from===v.to)&&v.source,'缺少官方报告期间或核验来源。');
  check(['RUB','CNY'].includes(v.currency)&&(!report.currencyVerified||report.currency===v.currency),'缺少独立币种核验或文件币种冲突。');
  if(v.currency==='CNY')check(['default','configured'].includes(v.fxSource)&&Number.isFinite(v.rubPerCny)&&v.rubPerCny>0,'人民币周报缺少已锁定汇率。');
  check(report.summary?.rowCount===report.rows?.length&&report.rows?.length,'归档行数不一致。');
  const totals=new Map(),sequences=new Set(),rows=[];
  let net=0n;
  for(const row of report.rows){
    check(/^[1-9]\d{0,13}$/.test(row.sequence)&&!sequences.has(row.sequence)&&row.id===report.workbookSha256+':'+row.sequence,'归档行号或行指纹不一致。');
    sequences.add(row.sequence);
    const raw={...row.rawAmounts,docTypeName:row.document,sellerOperName:row.operation,bonusTypeName:row.reason,
      currency:v.currency,nmId:Number(row.sku),quantity:row.quantity??null};
    const {components}=wbSettlementAmounts(raw,new Set(),{rubPerCny:v.rubPerCny,fxSource:v.fxSource});
    const archived=new Map(row.components.map(c=>[c.field,cents(c.amountRub)]));
    check(archived.size===row.components.length,'文件中有重复金额字段。');
    let rowNet=0n;
    for(const e of components){
      if(e.sourceField==='fxRounding')continue;
      const amount=cents(nativeAmount(e));
      check(archived.get(e.sourceField)===amount,'源字段重算与归档分项不符。');
      archived.delete(e.sourceField);rowNet+=amount;
      totals.set(e.sourceField,(totals.get(e.sourceField)??0n)+amount);
    }
    check(!archived.size&&rowNet===cents(row.amountRub),'源字段重算与归档行合计不符。');
    net+=rowNet;
    if(!components.length)continue;
    check(day(row.date)&&(!row.orderDate||day(row.orderDate)),'周报行缺少有效业务日期。');
    const sku=/^[1-9]\d*$/.test(row.sku)?String(row.sku):'';
    rows.push(components.map(c=>wbAccountingEntry({...c,id:`wb-report:${report.reportId}:${row.sequence}:${c.sourceField}`,
      postingNumber:row.order||'',originalUnitNumber:row.order||'',sku,offerId:row.offerId||'',name:'',deliverySchema:'WB',currency:'RUB',
      date:row.date,dateSource:'wb.report.saleDate',orderDate:row.orderDate||null,reportId:report.reportId,reportSequence:row.sequence,
      workbookSha256:report.workbookSha256,reportPeriod:v.period})));
  }
  check(net===cents(v.netAmount)&&net===cents(report.summary.netRub),'原币分项与平台应付净额不符。');
  const byField=Object.entries(report.summary.byField??{});
  check(byField.length===totals.size&&byField.every(([k,n])=>totals.get(k)===cents(n)),'归档分项小计不符。');
  return rows;
}

export function wbSettlementSignature(parts){
  // A bookkeeping FX rounding component does not identify a platform operation.
  return JSON.stringify(parts.filter(e=>e.sourceField!=='fxRounding').map(e=>[e.sourceField,
    e.originalCurrency??e.currency,String(cents(nativeAmount(e))),e.postingNumber||e.originalUnitNumber||'',String(e.sku??''),e.quantity??null,
    term(e.documentType),term(e.platformOperationName),reason(e)]).sort((a,b)=>a[0].localeCompare(b[0])));
}

const payoutFields=new Set(['retailAmount','forPay','vw','vwNds','acquiringFee','grossToPayout','fxRounding']);

// WB may put a sale payout and an independent delivery charge on the same line.
// Match the payout as one unit, and match each separately billed fee on its own.
export function addWbSettlementParts(groups,origin,parts){
  const byKind=Map.groupBy(parts,e=>payoutFields.has(e.sourceField)?'payout':e.sourceField);
  for(const [kind,fees] of byKind){
    const e=fees[0],key=JSON.stringify([e.date,e.postingNumber||e.originalUnitNumber||'',e.sku||'',term(e.documentType),
      term(e.platformOperationName),reason(e),e.originalCurrency||e.currency,kind]);
    if(!groups.has(key))groups.set(key,{official:[],daily:[]});
    groups.get(key)[origin].push(fees);
  }
}

export function resolveDailyGroups(groups,review){
  const daily=[];
  for(const {official,daily:candidates} of groups.values()){
    const counts=new Map();
    for(const fees of official){
      const sig=wbSettlementSignature(fees);
      counts.set(sig,(counts.get(sig)||0)+1);
    }
    let available=official.length;
    const unmatched=[];
    for(const fees of candidates){
      const sig=wbSettlementSignature(fees),count=counts.get(sig)||0;
      if(!count){unmatched.push(fees);continue;}
      counts.set(sig,count-1);available--;
    }
    for(const fees of unmatched){
      if(!available)daily.push(...fees);
      else{
        const e=fees[0];
        review.push({date:e.date,orderDate:e.orderDate,postingNumber:e.postingNumber,reportId:e.reportId,field:e.sourceField});
      }
    }
  }
  return daily;
}

// Caller supplies current-shop archives and official control totals. Return only the additional entries.
export function buildWbReportPostings({reports=[],verifications=[],entries=[],reportIdByRrdId={}}={}){
  const extra=[],excluded=[],candidates=[];
  let matchedRows=0;
  const byId=Map.groupBy(verifications,v=>String(v.reportId));
  const reportIds=Map.groupBy(reports,r=>String(r.reportId)),hashes=Map.groupBy(reports,r=>r.workbookSha256);
  for(const report of reports){
    const id=String(report.reportId);
    try{
      const confirmations=byId.get(id);
      check(confirmations?.length===1,'缺少与该文件对应的唯一官方核验记录。');
      check(reportIds.get(id).length===1&&hashes.get(report.workbookSha256).length===1,'同一报告或工作簿被重复提交。');
      candidates.push({id,v:confirmations[0],rows:fileRows(report,confirmations[0])});
    }catch(e){excluded.push({reportId:id,reason:e.message});}
  }
  const financial=entries.filter(e=>/^wb:\d+:/.test(e.id));
  const groups=Map.groupBy(financial,e=>e.id.split(':')[1]);
  const apiRows=[...groups].map(([rrd,all])=>{
    const fields=new Map();let conflict=false;
    for(const e of all){
      if(fields.has(e.id)&&!isDeepStrictEqual(fields.get(e.id),e))conflict=true;
      fields.set(e.id,e);
    }
    const parts=[...fields.values()];
    const mapped=reportIdByRrdId instanceof Map?(reportIdByRrdId.get(rrd)??reportIdByRrdId.get(Number(rrd))):reportIdByRrdId[rrd];
    const ids=new Set([mapped,...parts.map(e=>e.reportId)].filter(id=>id!=null&&id!=='').map(String));
    return {id:ids.size===1&&/^\d{1,20}$/.test([...ids][0])?[...ids][0]:null,parts,conflict};
  });
  const dailyOwners=new Map();
  for(const {id,rows,v} of candidates)if(v.period==='daily'){
    for(const parts of rows){
      if(parts[0].date!==v.from)continue;
      const key=v.from+':'+wbSettlementSignature(parts);
      if(!dailyOwners.has(key))dailyOwners.set(key,new Set());
      dailyOwners.get(key).add(id);
    }
  }
  for(const {id,rows,v} of candidates){
    try{
      const used=new Set(),index=new Map();
      for(const [i,parts] of rows.entries()){
        const key=wbSettlementSignature(parts),bucket=index.get(key)??[];
        bucket.push(i);index.set(key,bucket);
      }
      const dates=rows.map(parts=>parts[0].date);
      const first=dates.reduce((a,b)=>a<b?a:b,v.from),last=dates.reduce((a,b)=>a>b?a:b,v.to);
      for(const api of apiRows){
        const sameReport=api.id===id;
        const date=api.parts[0].date;
        if(api.id!==id){
          check(api.id||!api.parts.some(e=>e.date>=first&&e.date<=last),'同期 API 流水的报告归属不明确。');
          // A known weekly API report can supersede the corresponding daily rows.
          if(v.period!=='daily'||date!==v.from||!api.id)continue;
          if(candidates.some(other=>other.id===api.id&&other.v.period==='daily'))continue;
        }
        check(!api.conflict&&api.parts.every(e=>e.date===date),'同一 API 行存在冲突的日期或金额分项。');
        const key=wbSettlementSignature(api.parts),bucket=index.get(key)??[];
        if(!sameReport){
          const owners=dailyOwners.get(date+':'+key);
          if(!owners?.has(id)){
            // With a different component vector, a shared order could be an
            // amended row. Unrelated orders on the same day remain independent.
            const rid=api.parts[0].postingNumber||api.parts[0].originalUnitNumber;
            check(rid&&rows.every(parts=>parts[0].date!==date||(parts[0].postingNumber||parts[0].originalUnitNumber)!==rid),'同日周报 API 行与日报的订单或店铺费用无法区分。');
            continue;
          }
          check(owners.size===1,'多个日报均可匹配同一周报 API 行。');
        }
        const position=bucket.find(i=>!used.has(i)&&api.parts.every(e=>e.date===rows[i][0].date));
        // Weekly reports can contain more instances of an identical charge than one daily file.
        if(!sameReport&&position===undefined)continue;
        check(position!==undefined,'同报告 API 行无法与完整的文件分项、日期及数量逐笔匹配。');
        used.add(position);
      }
      matchedRows+=used.size;
      for(const [i,parts] of rows.entries())if(!used.has(i))for(const e of parts)extra.push(e);
    }catch(e){excluded.push({reportId:id,reason:e.message});}
  }
  const weekly=extra.filter(e=>e.reportPeriod==='weekly'),daily=extra.filter(e=>e.reportPeriod==='daily');
  if(!weekly.length||!daily.length)return {entries:extra,excluded,matchedRows};
  const reportGroups=new Map(),review=[];
  for(const [origin,entries] of [['official',weekly],['daily',daily]]){
    for(const fees of Map.groupBy(entries,e=>e.reportId+':'+e.reportSequence).values())addWbSettlementParts(reportGroups,origin,fees);
  }
  const additions=resolveDailyGroups(reportGroups,review);
  const acceptedIds=new Set(additions.map(e=>e.reportId));
  for(const id of new Set(daily.map(e=>e.reportId))){
    if(!acceptedIds.has(id))excluded.push({reportId:id,reason:review.some(e=>e.reportId===id)?'本日报与周报的金额差异待核。':'本日报分项已由官方周报逐笔覆盖。'});
  }
  return {entries:[...weekly,...additions],excluded,matchedRows,dailyReview:review};
}
