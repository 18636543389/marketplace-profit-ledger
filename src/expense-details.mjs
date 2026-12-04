import {createHash} from 'node:crypto';
import {explainExpense,expenseDirection} from './expense-explanations.mjs';

const CATEGORIES=new Set(['sale','refund','commission','logistics','other','settlement']);
const selectedEntries=new WeakMap();
const fail=(message,status=400)=>Object.assign(new Error(message),{status});
function decimal(value){
 const text=String(value),match=/^([+-]?)(\d+)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(text);
 if(!match||text.length>100)throw fail('费用金额或汇率格式无效。');
 const exponent=Number(match[4]||0)-(match[3]?.length||0);if(Math.abs(exponent)>30)throw fail('费用金额或汇率超出精度范围。');
 let n=BigInt(match[2]+(match[3]||''));if(match[1]==='-')n=-n;
 return exponent>=0?{n:n*10n**BigInt(exponent),d:1n}:{n,d:10n**BigInt(-exponent)};
}
function rounded(n,d){const sign=n<0n?-1n:1n,value=n<0n?-n:n;return sign*((value*2n+d)/(d*2n));}
const cents=value=>{const part=decimal(value);return rounded(part.n*100n,part.d);};
function money(value){if(value>BigInt(Number.MAX_SAFE_INTEGER)||value<BigInt(Number.MIN_SAFE_INTEGER))throw fail('费用累计金额超出安全范围。');return Number(value)/100;}
const text=value=>typeof value==='string'?value:'';
const blank=()=>({inflow:0n,outflow:0n,netAmount:0n,entryCount:0,orders:new Set(),unallocatedCount:0,dateFrom:null,dateTo:null});
function add(target,entry,value){
 target.entryCount++;target.netAmount+=value;if(value<0n)target.outflow-=value;else target.inflow+=value;
 if(entry.postingNumber)target.orders.add(String(entry.postingNumber));else target.unallocatedCount++;
 if(!target.dateFrom||entry.date<target.dateFrom)target.dateFrom=entry.date;
 if(!target.dateTo||entry.date>target.dateTo)target.dateTo=entry.date;
}

// Group by original ledger category AND original platform type. Advertising
// remains inside category=other when that is how the actual ledger records it.
// These are signed ledger leaves, never a second fee calculation or estimate.
export function createExpenseDetailBuilder({rubPerCny=10,platform='ozon',currency='RUB',classify=entry=>entry.expenseCategory||entry.category||'other'}={}){
 const rate=decimal(rubPerCny);if(rate.n<=0n)throw fail('费用换算汇率必须大于 0。');
 const descriptors=new Map();
 function describe(entry){
  const category=CATEGORIES.has(entry.category)?entry.category:'other';
  const rawType=text(entry.rawType),expenseCategory=text(classify(entry)),financeSource=text(entry.financeSource),sourceSheet=text(entry.sourceSheet);
  const correctionFields=Array.isArray(entry.manualCorrection?.fields)?entry.manualCorrection.fields.filter(field=>['amount','date','category','quantity'].includes(field)).sort():[];
  const lookup=JSON.stringify([platform,category,rawType,expenseCategory,financeSource,sourceSheet,text(entry.platformOperationCode),text(entry.platformOperationName),text(entry.platformReason),text(entry.sourceField),text(entry.serviceName),text(entry.documentType),platform==='wb'?String(entry.id||'').split(':').at(-1):'',correctionFields]);
  let value=descriptors.get(lookup);if(!value){
   const explanation=explainExpense(entry,platform);
   const identity=JSON.stringify([platform,category,rawType,expenseCategory,financeSource,sourceSheet,explanation.platformOperationCode,explanation.platformOperationName,explanation.platformReason,explanation.sourceField,correctionFields]);
   value={key:'fee-'+createHash('sha256').update(identity).digest('hex').slice(0,32),...explanation,rawType,category,expenseCategory,financeSource,sourceSheet};
   descriptors.set(lookup,value);
  }return value;
 }
 const cny=value=>money(rounded(value*rate.d,rate.n));
 function present(value){
  const result={entryCount:value.entryCount,orderCount:value.orders.size,unallocatedCount:value.unallocatedCount,dateFrom:value.dateFrom,dateTo:value.dateTo};
  for(const [key,amount]of Object.entries({inflow:value.inflow,outflow:value.outflow,netAmount:value.netAmount,netExpense:-value.netAmount})){result[key]=money(amount);result[key+'Cny']=cny(amount);}
  return result;
 }
 function summarize(entries){
  const groups=new Map(),total=blank();
  for(const entry of entries){const descriptor=describe(entry);let bucket=groups.get(descriptor.key);if(!bucket){bucket={...descriptor,...blank()};groups.set(descriptor.key,bucket);}const value=typeof entry._cents==='bigint'?entry._cents:cents(entry.amount);add(bucket,entry,value);add(total,entry,value);}
  return {basis:'actual-ledger',currency,rubPerCny:Number(rubPerCny),totals:present(total),groups:[...groups.values()].sort((a,b)=>a.category.localeCompare(b.category)||a.label.localeCompare(b.label)||a.key.localeCompare(b.key)).map(group=>{const {inflow,outflow,netAmount,entryCount,orders,unallocatedCount,dateFrom,dateTo,...descriptor}=group;return {...descriptor,...present(group),...expenseDirection(group.category,inflow,outflow)};})};
 }
 function entryView(entry){
  const amount=typeof entry._cents==='bigint'?entry._cents:cents(entry.amount);
  const result={id:String(entry.id),date:entry.date,postingNumber:String(entry.postingNumber||''),sku:String(entry.sku||''),offerId:String(entry.offerId||''),name:text(entry.name),quantity:entry.quantity??null,quantitySource:entry.quantitySource??null,currency,amount:money(amount),amountCny:cny(amount),deliverySchema:text(entry.deliverySchema),originalUnitNumber:text(entry.originalUnitNumber),...describe(entry),...expenseDirection(entry.category,amount>0n?amount:0n,amount<0n?-amount:0n)};
  if(platform==='wb'&&entry.originalCurrency==='CNY'){
    const {originalCurrency,originalAmount,sourceAmount,rubPerCny,fxSource}=entry;
    Object.assign(result,{originalCurrency,originalAmount,sourceAmount,rubPerCny,fxSource});
  }
  if(entry.dateSource==='wb.report.saleDate'){
    Object.assign(result,{dateSource:entry.dateSource,reportId:entry.reportId,reportSequence:entry.reportSequence,workbookSha256:entry.workbookSha256});
  }
  if(entry.manualCorrection&&typeof entry.manualCorrection==='object')result.manualCorrection={at:text(entry.manualCorrection.at),actorId:text(entry.manualCorrection.actorId),fields:Array.isArray(entry.manualCorrection.fields)?entry.manualCorrection.fields.filter(field=>typeof field==='string').slice(0,20):[]};
  for(const key of ['serviceGrossAmount','pointsOffset'])if(entry[key]!==null&&entry[key]!==undefined&&entry[key]!==''){const value=cents(entry[key]);result[key]=money(value);result[key+'Cny']=cny(value);}
  return result;
 }
 return {summarize,describe,entryView};
}

// The full selected ledger is retained only in-process for drill-down. It is
// never serialized into a yearly summary or sent along with all order rows.
const isStoreFee=entry=>!entry.postingNumber&&entry.category!=='settlement';
export function attachExpenseEntries(report,entries,builder){
 selectedEntries.set(report,{entries,builder});
 if(report.profitBridge)report.storeFeeDetails=builder.summarize(entries.filter(isStoreFee));
 return report;
}

export function explainOrderEntries(report,order){
 const context=selectedEntries.get(report);if(!context)throw fail('请重新读取当前账期。',409);
 return {...order,entries:(order.entries||[]).map(entry=>({...entry,...context.builder.entryView(entry)}))};
}

export function expenseDetailPage(report,{group='',category='',scope='',page='1',pageSize='50'}={}){
 if(scope&&scope!=='store')throw fail('费用归属范围无效。');
 if(category&&!CATEGORIES.has(category))throw fail('收支分类无效。');
 if(group&&!/^fee-[a-f0-9]{32}$/.test(group))throw fail('费用项目标识无效。');
 const integer=(value,max,label)=>{if(!/^[1-9]\d*$/.test(String(value)))throw fail(label+'无效。');const n=Number(value);if(!Number.isSafeInteger(n)||n>max)throw fail(label+'超出范围。');return n;};
 page=integer(page,1000000000,'页码');pageSize=integer(pageSize,100,'每页条数');
 const context=selectedEntries.get(report);if(!context)throw fail('请重新读取当前账期。',409);
 const {entries,builder}=context;
 const item=group?(scope==='store'?report.storeFeeDetails:report.expenseDetails)?.groups.find(item=>item.key===group):null;
 if(group&&(!item||category&&item.category!==category))throw fail('当前筛选范围没有此费用项目。',404);
 const chosen=entries.filter(entry=>(!scope||isStoreFee(entry))&&(!category||builder.describe(entry).category===category)&&(!group||builder.describe(entry).key===group)).sort((a,b)=>b.date.localeCompare(a.date)||String(a.id).localeCompare(String(b.id)));
 const summary=builder.summarize(chosen).totals,start=(page-1)*pageSize;
 return {basis:'actual-ledger',currency:report.expenseDetails.currency,rubPerCny:report.expenseDetails.rubPerCny,group:item,category:category||null,summary,entries:chosen.slice(start,start+pageSize).map(builder.entryView),page,pageSize,total:chosen.length,totalPages:Math.ceil(chosen.length/pageSize)};
}
