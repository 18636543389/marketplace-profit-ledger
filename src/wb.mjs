import {createHash} from 'node:crypto';
import {wbAccountingEntry} from './wb-shop-charges.mjs';
import {wbFinanceTaskFresh,wbTaskWindow} from './wb-finance-task.mjs';

const FINANCE = 'https://finance-api.wildberries.ru';
const STATISTICS = 'https://statistics-api.wildberries.ru';
const MARKETPLACE = 'https://marketplace-api.wildberries.ru';
const FBS_ORDERS = '/api/v3/orders';
const FBS_STATUS = '/api/v3/orders/status';
const COMMON = 'https://common-api.wildberries.ru';
const CN_ORIGINS = new Map([
  [FINANCE, 'https://finance-api.wildberries.cn'],
  [STATISTICS, 'https://statistics-api.wildberries.cn'],
  [MARKETPLACE, 'https://marketplace-api.wildberries.cn'],
  [COMMON, 'https://common-api.wildberries.cn'],
  ['https://seller-analytics-api.wildberries.ru', 'https://seller-analytics-api.wildberries.cn'],
]);
const DETAIL = '/api/finance/v1/sales-reports/detailed';
const ORDERS = '/api/v1/supplier/orders';
const SALES = '/api/v1/supplier/sales';
const BALANCE = '/api/v1/account/balance';
const QUOTA_ENDPOINTS = new Map([[ORDERS,'statistics'],[SALES,'sales'],[DETAIL,'finance'],[BALANCE,'balance'],['/api/analytics/v1/order-feed','feed']]);
const DAY = 86_400_000;
const MOSCOW = 10_800_000;
const MAX_PAGES = 1_000;
const FINANCE_SCOPE = 'wb-weekly-sales-report';
const financeNotice = 'WB 金额来自已发布的周销售财报。周报未发布或费用尚未入账时，本期流水可能不全；不包含未入报表的广告、线下费用或银行实际打款。';
const orderNotice = 'WB 订单统计仅覆盖接口收录的近期记录，不包含未确认付款的订单。财报能补充已入账订单的下单时间。';
const obj = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const str = value => typeof value === 'string' ? value.trim() : '';
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const canonical = value => Array.isArray(value) ? `[${value.map(canonical).join(',')}]` : obj(value) ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}` : JSON.stringify(value);

export class WBError extends Error {
  constructor(message, code = 'WB_ERROR', details = {}) { super(message); this.name = 'WBError'; this.code = code; Object.assign(this,details); }
}

export function wbSyncIdentity(apiKey, sellerMarket = 'ru') {
  if (!['ru', 'cn'].includes(sellerMarket)) throw new WBError('请选择有效的 WB 店铺注册地区。', 'CONFIG_ERROR');
  const hash = createHash('sha256');
  if (sellerMarket === 'cn') hash.update('cn\0');
  return hash.update(apiKey.trim()).digest('hex');
}

export function wbSyncIntervals(apiKey,sellerMarket='ru'){
  let acc;
  try { acc=JSON.parse(Buffer.from(String(apiKey).split('.')[1],'base64url').toString('utf8')).acc; } catch {}
  // Both markets publish the same quotas. This client never sends a service secret.
  return acc===1?{statistics:10800,finance:43200}:{statistics:60,finance:60};
}

export function wbEndpointNextAt(store,tokenHash,kind){
  const saved=store?.get('wbEndpointQuotas',null);
  const next=saved?.tokenHash===tokenHash?saved[kind]:0;
  return Number.isSafeInteger(next)&&next>0?next:0;
}

// One in-process quota scope is shared by every production client using the
// same token and endpoint. Neither raw tokens nor request bodies are retained.
export function createWBRateLimiter(){
  const buckets=new Map();
  return {async run(key,work){
    let bucket=buckets.get(key);
    if(!bucket){bucket={nextAt:0,tail:Promise.resolve(),pending:0};buckets.set(key,bucket);}
    const previous=bucket.tail;let release;bucket.tail=new Promise(done=>{release=done;});bucket.pending++;
    await previous;
    try{return await work(bucket);}finally{bucket.pending--;release();}
  }};
}
const sharedRateLimiter=createWBRateLimiter();
const MAX_COOLDOWN=7*DAY;
export const WB_CHECKPOINT_TTL=14*DAY;
const CHECKPOINT_MAX_BYTES=128*1024*1024,CHECKPOINT_MAX_WINDOWS=32;
const REJECTED_PAGE_MAX_BYTES=8*1024*1024;
function quotaError(retryAt,now){
  const retryAfterSeconds=Math.max(1,Math.ceil((retryAt-now)/1000));
  const minutes=Math.ceil(retryAfterSeconds/60),duration=minutes>=60?`${Math.floor(minutes/60)} 小时 ${minutes%60} 分钟`:`${minutes} 分钟`;
  return new WBError(`WB 接口配额已用完，约 ${duration} 后可继续。`,'RATE_LIMIT',{status:429,retryAt:new Date(retryAt).toISOString(),retryAfterSeconds});
}

function day(input, label = '日期') {
  const parsed = typeof input === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input) ? Date.parse(`${input}T00:00:00Z`) : NaN;
  if (!Number.isFinite(parsed) || asDay(parsed) !== input) throw new WBError(`WB ${label}必须为有效的 YYYY-MM-DD。`, 'INVALID_DATE');
  return parsed;
}

const asDay = millis => new Date(millis).toISOString().slice(0, 10);

function dateRange(from, to, minimum, maxDays) {
  const first = day(from, '开始日期'), last = day(to, '结束日期');
  if (from < minimum || last < first || (last - first) / DAY + 1 > maxDays) throw new WBError(`WB 日期范围需为 ${minimum} 起的连续 1–${maxDays} 天。`, 'INVALID_DATE');
  return { first, last };
}

function timestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:0\d|1[0-4]):[0-5]\d)?$/.test(value) || value < '2000-01-01') return null;
  try { day(value.slice(0, 10)); } catch { return null; }
  const zoned = /(?:Z|[+-]\d{2}:\d{2})$/.test(value) ? value : `${value}+03:00`;
  const ms = Date.parse(zoned);
  if (!Number.isFinite(ms)) return null;
  const subMs = (value.match(/\.(\d+)/)?.[1] || '').padEnd(9, '0').slice(3);
  return { orderAt: new Date(ms).toISOString(), orderDate: asDay(ms + MOSCOW), sort: BigInt(ms) * 1_000_000n + BigInt(subMs) };
}

function safeNumber(value, label) {
  if (!Number.isSafeInteger(value) || value < 1) throw new WBError(`WB ${label}缺失或精度不可靠。`, 'SCHEMA_ERROR');
  return value;
}

const skuOf = row => Number.isSafeInteger(row.nmId) && row.nmId > 0 ? String(row.nmId) : '';

function marketplaceId(value, allowZero = false) {
  const text = Number.isSafeInteger(value) ? String(value) : value;
  if (typeof text !== 'string' || !/^(?:0|[1-9]\d{0,18})$/.test(text) || (!allowZero && text === '0') || BigInt(text) > 9223372036854775807n) {
    throw new WBError('WB FBS 返回的单号、商品编号或分页游标无效。','SCHEMA_ERROR');
  }
  return text;
}

function marketplaceMoney(amount,currencyCode) {
  if(!Number.isSafeInteger(amount)||amount<0||!Number.isInteger(currencyCode)||currencyCode<=0||currencyCode>999)return null;
  // WB represents both prices in hundredths, including for non-RUB sales.
  return {currencyCode,amount:decimal(BigInt(amount))};
}

export function wbMarketplaceRubPrice(price,rubPerCny) {
  for(const currency of [643,156]){
    for(const [field,source] of [['original','wb.marketplace.price'],['converted','wb.marketplace.convertedPrice']]){
      const quote=price?.[field];
      if(quote?.currencyCode!==currency||typeof quote.amount!=='string'||!/^\d{1,14}\.\d{2}$/.test(quote.amount))continue;
      if(currency===643)return {orderSales:quote.amount,orderSalesSource:source};
      const rate=Number(rubPerCny);
      if(!Number.isFinite(rate)||rate<=0||rate>100000)return null;
      const converted=convertCnyCents(BigInt(quote.amount.replace('.','')),rate);
      if(converted>BigInt(Number.MAX_SAFE_INTEGER))return null;
      return {orderSales:decimal(converted),orderSalesSource:source+'.cnyRate'};
    }
  }
  return null;
}

// A listing can be sold in BYN or RUB while WB returns a separate quote in
// the Chinese seller's currency. Retain that quote for display and use it
// before converting the buyer's display price as a fallback.
export function wbReportProductPrice(product,rubPerCny,sellerMarket){
  const quotes=product.wbMarketplacePrice;
  const valid=quote=>typeof quote?.amount==='string'&&/^\d{1,14}\.\d{2}$/.test(quote.amount);
  let feed=product.wbFeedPrice;
  if(!feed && product.orderSalesSource==='wb.analytics.sellerPrice'){
    // Versions before CNY feed support only stored RUB for this source.
    feed={currency:'RUB',amount:product.orderSales};
  }
  if(!valid(feed)||!['RUB','CNY'].includes(feed.currency))feed=null;
  let seller=feed&&{...feed,source:'wb.analytics.sellerPrice'};
  if(sellerMarket==='cn' && seller?.currency!=='CNY'){
    for(const [key,source] of [['converted','wb.marketplace.convertedPrice'],['original','wb.marketplace.price']]){
      if(valid(quotes?.[key]) && quotes[key].currencyCode===156){
        seller={amount:quotes[key].amount,currency:'CNY',source};
        break;
      }
    }
  }
  if(!seller){
    const rubPrice=wbMarketplaceRubPrice(quotes,rubPerCny);
    if(!rubPrice)return null;
    const source=rubPrice.orderSalesSource.replace(/\.cnyRate$/,'');
    const raw=source.endsWith('convertedPrice')?quotes.converted:quotes.original;
    seller={amount:raw.amount,currency:raw.currencyCode===643?'RUB':'CNY',source};
  }
  const price=wbMarketplaceRubPrice({original:{amount:seller.amount,currencyCode:seller.currency==='RUB'?643:156}},rubPerCny);
  return {wbSellerPrice:seller,orderSales:price?.orderSales??null,orderSalesSource:seller.source+(seller.currency==='CNY'?'.cnyRate':'')};
}

function convertCnyCents(amount,rate){
  const [digits,power]=rate.toString().split('e');
  const places=(digits.split('.')[1]?.length||0)-Number(power||0);
  const magnitude=amount<0n?-amount:amount;
  const numerator=magnitude*BigInt(digits.replace('.',''))*10n**BigInt(Math.max(0,-places));
  const denominator=10n**BigInt(Math.max(0,places));
  const converted=(2n*numerator+denominator)/(2n*denominator);
  return amount<0n?-converted:converted;
}

function marketplaceOrder(row) {
  const id = marketplaceId(row?.id);
  const postingNumber = str(row.rid), sku = marketplaceId(row.nmId);
  const time = timestamp(row.createdAt);
  if (!postingNumber || !sku || !time || !/(?:Z|[+-]\d{2}:\d{2})$/.test(row.createdAt) || row.deliveryType !== 'fbs') {
    throw new WBError('WB FBS 配货单缺少可靠 RID、SKU、履约方式或创建时间。','SCHEMA_ERROR');
  }
  const product = {sku,offerId:str(row.article),name:'',quantity:1};
  const original=marketplaceMoney(row.price,row.currencyCode);
  const converted=marketplaceMoney(row.convertedPrice,row.convertedCurrencyCode);
  if(original||converted){
    product.wbMarketplacePrice={...(original?{original}:{}),...(converted?{converted}:{})};
    // The current shop rate is applied by the report when no official RUB price exists.
    Object.assign(product,wbMarketplaceRubPrice(product.wbMarketplacePrice));
  }
  return { postingNumber,marketplaceOrderId:String(id), orderAt:time.orderAt,orderDate:time.orderDate,
    orderDateSource:'wb.marketplace.createdAt',deliverySchema:'FBS',status:'',products:[product] };
}

function marketplaceRetentionStart(now) {
  const date = new Date(now + MOSCOW);
  const one = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - 3, 1);
  const first = new Date(one);
  const lastDay = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return one + (Math.min(date.getUTCDate(), lastDay) - 1) * DAY - MOSCOW;
}

function cents(value, field, required = false) {
  if (value === undefined || value === null || value === '') {
    if (!required) return null;
    throw new WBError(`WB 财报 ${field} 金额缺失。`, 'SCHEMA_ERROR');
  }
  // WB commission values can contain extended decimal fractions. Keep the
  // magnitude bounded, then round from the original decimal text in kopecks.
  const match = (typeof value === 'string' || typeof value === 'number') && /^([+-]?)(\d{1,14})(?:\.(\d{1,64}))?$/.exec(String(value));
  if (!match) throw new WBError(`WB 财报 ${field} 金额格式不受支持。`, 'MONEY_ERROR');
  const fraction = (match[3] || '').padEnd(3, '0');
  const magnitude = BigInt(match[2]) * 100n + BigInt(fraction.slice(0, 2)) + (fraction[2] >= '5' ? 1n : 0n);
  return match[1] === '-' ? -magnitude : magnitude;
}

const decimal = amount => {
  const a = amount < 0n ? -amount : amount;
  return `${amount < 0n ? '-' : ''}${a / 100n}.${String(a % 100n).padStart(2, '0')}`;
};

// WB's signed amounts can already include a negative adjustment. Document
// type reverses the reported magnitude; it must not double-reverse a refund.
const documentAmount = (amount, isReturn) => isReturn && amount > 0n ? -amount : amount;

function financeExchangeRate(rubPerCny,fxSource){
  const source=fxSource??(rubPerCny==null?'default':'configured');
  const rate=rubPerCny==null&&source==='default'?10:Number(rubPerCny);
  if (!['default','configured'].includes(source)||!Number.isFinite(rate)||rate<=0||rate>100000||(source==='default'&&rate!==10)){
    throw new WBError('WB 财报折算汇率无效，请检查店铺的人民币兑卢布汇率。','CURRENCY_ERROR');
  }
  return {rubPerCny:rate,fxSource:source};
}

export function createWbFinanceFxLookup(store){
  const select=store.db.prepare(`SELECT DISTINCT json_extract(value,'$.rubPerCny') AS rubPerCny,
    json_extract(value,'$.fxSource') AS fxSource FROM entries
    WHERE mode='live' AND id>=? AND id<? AND json_extract(value,'$.originalCurrency')='CNY'`);
  return rrdId=>{
    const prefix='wb:'+safeNumber(rrdId,'财报行号');
    const rows=select.all(prefix+':',prefix+';');
    if(rows.length>1)throw new WBError('WB 同一原币财报行已有多个折算汇率，请先核对账本。','CURRENCY_ERROR');
    if(!rows.length)return null;
    if(rows[0].rubPerCny==null||!rows[0].fxSource)throw new WBError('WB 已入账原币财报行缺少折算汇率。','CURRENCY_ERROR');
    return financeExchangeRate(rows[0].rubPerCny,rows[0].fxSource);
  };
}

export function wbSettlementAmounts(row,warnings,financeFx,findRowFx){
  const currency=str(row.currency).toUpperCase(),rrdId=row.rrdId;
  const { components, isSale } = wbSettlementComponents(row, warnings);
  if(currency==='CNY'){
    const fx=findRowFx?.(rrdId)??financeFx;
    const {rubPerCny,fxSource}=financeExchangeRate(fx.rubPerCny,fx.fxSource);
    const payoutFields=new Set(['retailAmount','vw','vwNds','acquiringFee','grossToPayout']);
    let originalPayout=0n,convertedPayout=0n;
    for(const component of components){
      const original=cents(component.amount,component.sourceField,true),converted=convertCnyCents(original,rubPerCny);
      if(converted>BigInt(Number.MAX_SAFE_INTEGER)||converted< -BigInt(Number.MAX_SAFE_INTEGER))throw new WBError('WB 财报折算后的金额超出账本范围。','MONEY_ERROR');
      Object.assign(component,{originalCurrency:'CNY',originalAmount:component.amount,sourceAmount:row[component.sourceField]==null?null:String(row[component.sourceField]),rubPerCny,fxSource,amount:decimal(converted)});
      if(payoutFields.has(component.sourceField)){originalPayout+=original;convertedPayout+=converted;}
    }
    // Converting independently rounded components can differ from converting seller proceeds once.
    const rounding=convertCnyCents(originalPayout,rubPerCny)-convertedPayout;
    if(rounding!==0n)components.push({category:'other',sourceField:'fxRounding',originalCurrency:'CNY',originalAmount:'0.00',sourceAmount:null,rubPerCny,fxSource,
      amount:decimal(rounding),quantity:null,rawType:'WB 净货款折算尾差',platformOperationName:str(row.sellerOperName),platformReason:str(row.bonusTypeName),documentType:str(row.docTypeName)});
    warnings.add('WB 人民币原币财报按账本汇率折算为卢布，每个分项保存原币金额及所用汇率。');
  }
  return {components,isSale};
}

export function wbVerifiedReportCurrencies(store,period='weekly'){
  return new Map(store.verifiedWbPortalReports().filter(report=>report.period===period).map(report=>[report.reportId,report]));
}

function normalizeFinanceRow(row, warnings, financeFx, findRowFx, verifiedReports) {
  if (!obj(row)) throw new WBError('WB 财报明细行格式不受支持。', 'SCHEMA_ERROR');
  const rrdId = safeNumber(row.rrdId, '财报行号');
  const reportId=String(row.reportId??''),report=verifiedReports?.get(reportId);
  const declared=row.currency==null?'':String(row.currency).trim().toUpperCase();
  if(report && declared && report.currency!==declared)
    throw new WBError('WB 明细与同一已核验周报的结算币种冲突，请核对官方原件。','CURRENCY_ERROR');
  const currency=declared||report?.currency||'';
  if (!['RUB','CNY'].includes(currency)) {
    throw new WBError(`WB 财报明细的币种为 ${/^[A-Z]{3}$/.test(currency)?currency:'未注明'}，当前仅支持 RUB 和 CNY。请核对卖家后台周报的结算币种。`, 'CURRENCY_ERROR');
  }
  const date = row.rrDate;
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new WBError('WB 财报缺少有效的入账日 rrDate。', 'SCHEMA_ERROR');
  day(date, '入账日期');
  const postingNumber = str(row.srid), sku = skuOf(row), name = str(row.title), offerId = str(row.vendorCode);
  const moneyRow=declared?row:{...row,currency};
  const fx=report?.currency==='CNY'?report:financeFx;
  const {components,isSale}=wbSettlementAmounts(moneyRow,warnings,fx,findRowFx);
  const entries = components.map(component => wbAccountingEntry({ ...component, id: `wb:${rrdId}:${component.sourceField}`, date,
    ...(!declared?{reportId,originalCurrencySource:'verifiedReport'}:{}),
    postingNumber, originalUnitNumber: postingNumber, deliverySchema: 'WB', sku, offerId, name, currency: 'RUB' }));
  const time = timestamp(row.orderDt);
  const order = postingNumber && time && (sku || entries.some(e => e.postingNumber)) ? { postingNumber, orderAt: time.orderAt, orderDate: time.orderDate,
    orderDateSource: 'wb.finance.orderDt', deliverySchema: 'WB', status: '',
    products: sku ? [{ sku, offerId, name, quantity: isSale && Number.isSafeInteger(row.quantity) && row.quantity > 0 ? row.quantity : null }] : [] } : null;
  return { entries, order, date };
}

export function wbPendingSettlement(store,tokenHash,postingNumber,archivedReportIds=[]){
  if(!tokenHash||!postingNumber)return null;
  // Filter inside SQLite so opening one order does not materialize every saved page in Node.
  const results=store.db.prepare(`SELECT line.value AS payload, json_extract(w.value,'$.from') AS date_from,
      json_extract(w.value,'$.to') AS date_to, json_extract(w.value,'$.financeFx') AS finance_fx
    FROM settings AS s, json_each(s.value,'$.windows') AS w,
      json_each(w.value,'$.pages') AS page,json_each(page.value) AS line
    WHERE s.key='wbFinanceCheckpoints' AND json_extract(s.value,'$.version')=1
      AND json_extract(s.value,'$.tokenHash')=? AND json_extract(w.value,'$.period')='weekly'
      AND json_extract(w.value,'$.createdAt') BETWEEN ? AND ?
      AND json_extract(line.value,'$.srid')=?`).all(tokenHash,Date.now()-WB_CHECKPOINT_TTL,Date.now(),postingNumber);
  if(!results.length)return null;
  const alreadyRegistered=store.db.prepare("SELECT 1 FROM entries WHERE mode='live' AND id=?");
  const archived=new Set(archivedReportIds.map(String)),archivedDates=new Map(),entries=new Map(),conflicts=new Set();
  const warnings=new Set();
  const findRowFx=createWbFinanceFxLookup(store),shopFx=financeExchangeRate(store.get('settings',{})?.rubPerCny);
  const verifiedReports=wbVerifiedReportCurrencies(store);
  for(const {payload,date_from,date_to,finance_fx} of results){
    const row=JSON.parse(payload);
    if(row.rrDate<date_from||row.rrDate>date_to)continue;
    const reportId=row.reportId==null?'':String(row.reportId);
    const normalized=normalizeFinanceRow(row,warnings,finance_fx?JSON.parse(finance_fx):shopFx,findRowFx,verifiedReports);
    if(archived.has(reportId)){
      if(!archivedDates.has(reportId))archivedDates.set(reportId,new Set());
      archivedDates.get(reportId).add(normalized.date);
      continue;
    }
    for(const part of normalized.entries){
      if(alreadyRegistered.get(part.id)||conflicts.has(part.id))continue;
      const entry={id:part.id,rrdId:String(row.rrdId),reportId,date:part.date,field:part.sourceField,label:part.rawType,amount:part.amount};
      if(part.originalCurrency==='CNY'){
        const {originalCurrency,originalAmount,sourceAmount,rubPerCny,fxSource}=part;
        Object.assign(entry,{originalCurrency,originalAmount,sourceAmount,rubPerCny,fxSource});
      }
      const existing=entries.get(part.id);
      if(existing&&canonical(existing)!==canonical(entry)){entries.delete(part.id);conflicts.add(part.id);}
      else entries.set(part.id,entry);
    }
  }
  if(!entries.size&&!archivedDates.size&&!conflicts.size)return null;
  return {entries:[...entries.values()],archived:[...archivedDates].map(([reportId,dates])=>({reportId,dates:[...dates].sort()})),conflictCount:conflicts.size};
}

// XLSX reports and API rows have the same settlement fields but different row
// identifiers and dates. Only the accounting component calculation is shared.
export function wbSettlementComponents(row, warnings) {
  if (typeof row.sellerOperName !== 'string' || typeof row.docTypeName !== 'string') throw new WBError('WB 财报缺少业务类型。', 'SCHEMA_ERROR');
  const document = str(row.docTypeName).toLowerCase();
  const operation = str(row.sellerOperName), type = operation.toLowerCase(), reason = str(row.bonusTypeName);
  const isSaleTerm=term=>term==='продажа'||term==='销售';
  const isReturnTerm=term=>term==='возврат'||term==='退货';
  const isSaleDoc = isSaleTerm(document), isReturnDoc = isReturnTerm(document);
  const isSale = isSaleDoc && isSaleTerm(type);
  const isReturn = isReturnDoc && isReturnTerm(type);
  const forPay = cents(row.forPay, 'forPay', true);
  const components = [];
  const add = (field, category, amount, label, quantity = null, expenseCategory) => {
    if (amount === 0n && quantity === null) return;
    components.push({ category, amount: decimal(amount), quantity,
      rawType: [label, operation, reason].filter(Boolean).join(' · '),
      sourceField:field,platformOperationName:operation,platformReason:reason,documentType:str(row.docTypeName),
      ...(quantity !== null ? { quantitySource: 'finance' } : {}), ...(expenseCategory ? { expenseCategory } : {}) });
  };

  if (forPay !== 0n && !isSaleDoc && !isReturnDoc) throw new WBError('WB 净货款存在未知单据方向；已停止核算以保留财报金额。', 'SCHEMA_ERROR');
  const payout = documentAmount(forPay, isReturnDoc);
  if (isSale || isReturn) {
    const quantity = isSale && Number.isSafeInteger(row.quantity) && row.quantity > 0 ? row.quantity : null;
    if (isSale && (quantity === null || !skuOf(row))) warnings.add('WB 部分销售缺少可靠货号或销售数量，成本需人工核对。');
    const gross = cents(row.retailAmount, 'retailAmount');
    if (gross === null || (isSale && gross < 0n)) {
      warnings.add('WB 部分零售金额缺失或异常，相关流水暂按净货款列示，未估算佣金。');
      add('forPay', isReturn ? 'refund' : 'sale', payout, 'WB 净货款（缺少可用零售金额）', quantity);
    } else {
      const revenue = documentAmount(gross, isReturn);
      add('retailAmount', isReturn ? 'refund' : 'sale', revenue, isReturn ? 'WB 退货零售金额' : 'WB 商品零售销售额', quantity);
      // Commission and acquiring are children of the net payout. Any residual
      // is a bridge from buyer gross to seller proceeds, never another payout.
      let bridge = payout - revenue;
      for (const [field, label] of [['vw', 'WB 佣金（未含税）'], ['vwNds', 'WB 佣金税额'], ['acquiringFee', 'WB 支付处理费']]) {
        const raw = cents(row[field], field);
        if (raw === null) warnings.add('WB 部分佣金拆分字段缺失，差额保留在零售至结算调整。');
        const component = raw === null ? 0n : isReturn ? (raw < 0n ? -raw : raw) : -raw;
        bridge -= component;
        add(field, 'commission', component, label);
      }
      add('grossToPayout', 'other', bridge, 'WB 零售至净货款调整（含平台折扣等）');
    }
  } else if (payout !== 0n) {
    add('forPay', 'other', payout, 'WB 货款调整或独立服务净额');
    warnings.add('WB 非标准销售或退货的净货款按调整列示，未计作新增销量。');
  }

  // Separate weekly-settlement columns, in the seller's credit/debit sign.
  // Adjustment and deduction columns are positive for debits; negative reversals survive.
  const fees = [
    ['deliveryService', 'logistics', 'WB 配送', -1n],
    ['paidStorage', 'other', 'WB 仓储', -1n, 'storage'],
    ['paidAcceptance', 'logistics', 'WB 入库验收', -1n],
    ['penalty', 'other', 'WB 罚款', -1n],
    ['deduction', 'other', 'WB 其他扣款', -1n],
    ['additionalPayment', 'other', 'WB 平台费用调整', -1n],
    ['cashbackAmount', 'other', 'WB 忠诚积分扣回', isReturnDoc ? 1n : -1n],
    ['cashbackCommissionChange', 'other', 'WB 忠诚计划费用', isReturnDoc ? 1n : -1n],
  ];
  // WB includes the buyer's redeemed points in forPay. This column is also
  // present on separate informational rows and never adds another payout.
  if((cents(row.cashbackDiscount,'cashbackDiscount')??0n)!==0n)warnings.add('WB 忠诚折扣补偿已计入商品应结货款，补偿列原值保留供核对。');
  if (!fees.some(([field]) => Object.hasOwn(row, field))) throw new WBError('WB 财报缺少独立费用字段，未将缺失报表当作零费用。', 'SCHEMA_ERROR');
  for (const [field, category, label, sign, expense] of fees) {
    const raw = cents(row[field], field);
    if (raw === null) { warnings.add('WB 部分财报费用列缺失，缺失值未记作已核实零费用。'); continue; }
    const kind = expense || (['deduction', 'additionalPayment'].includes(field) && /продвижени[ея]|реклам[аы]/iu.test(reason) ? 'advertising' :
      ['deduction', 'additionalPayment'].includes(field) && /подписк[аиу]|(?:^|\s)джем(?:\s|$)/iu.test(reason) ? 'subscription' : undefined);
    // Some return rows already carry a negative loyalty amount.
    const amount = field.startsWith('cashback') && isReturnDoc ? (raw < 0n ? -raw : raw) * sign : raw * sign;
    add(field, category, amount, label, null, kind);
  }
  if (['rebillLogisticCost', 'paymentSchedule'].some(field => (cents(row[field], field) ?? 0n) !== 0n)) {
    warnings.add('WB 财报含物流转收费或提前提现列；其与周报结算列的重叠口径未店铺验证，原始值保留供核对，暂不重复入账。');
  }
  return { components, isSale };
}

function mergeFinanceOrder(orders, ambiguous, item, warnings) {
  if (!item || ambiguous.has(item.postingNumber)) return;
  const previous = orders.get(item.postingNumber);
  if (!previous) { orders.set(item.postingNumber, item); return; }
  const a = previous.products[0], b = item.products[0];
  if (previous.orderAt !== item.orderAt || (a && b && (a.sku !== b.sku || (a.quantity != null && b.quantity != null && a.quantity !== b.quantity)))) {
    orders.delete(item.postingNumber);
    ambiguous.add(item.postingNumber);
    warnings.add('WB 财报部分同一 SRID 的下单日期或商品信息冲突，已跳过该订单元数据。');
  } else if (b && (!a || (a.quantity === null && b.quantity !== null))) {
    orders.set(item.postingNumber, item);
  }
}

function retryAfter(headers, now) {
  const deadlines=['x-ratelimit-retry','retry-after'].flatMap(name=>{
    const raw=headers?.get?.(name);if(!raw)return [];
    const numeric=Number(raw),date=Date.parse(raw);
    if(Number.isFinite(numeric))return numeric>=0?[numeric*1000]:[];
    return name==='retry-after'&&Number.isFinite(date)?[Math.max(0,date-now)]:[];
  });
  // Reset restores the full burst, while Retry is the earliest safe retry.
  // Use Reset conservatively only when neither retry deadline is supplied.
  const reset=Number(headers?.get?.('x-ratelimit-reset'));
  if(!deadlines.length&&Number.isFinite(reset)&&reset>0)deadlines.push(reset*1000);
  return Math.min(MAX_COOLDOWN,Math.max(0,...deadlines));
}

function createWbFinancePageReader(from,to,financeFx,findRowFx,verifiedReports){
  dateRange(from, to, '2024-01-29', 31);
  const entries=[],rawResponses=[],seen=new Map(),orders=new Map(),ambiguous=new Set(),warnings=new Set([financeNotice]);
  const pages=[];
  let rrdId=0;
  const consume=(rows,page)=>{
    if(!Array.isArray(rows)||!rows.length||rows.length>100_000)throw new WBError('WB 周报没有返回有效明细或 204 结束标记，未写入账本。','SCHEMA_ERROR');
    const cursor=safeNumber(rows.at(-1)?.rrdId,'财报分页游标');
    if(cursor<=rrdId)throw new WBError('WB 周报分页游标未推进，未写入不完整账本。','PAGINATION_ERROR');
    const oldCursor=rrdId;let current=rrdId;
    for(const row of rows){
      const id=safeNumber(row?.rrdId,'财报行号'),signature=canonical(row);
      if(seen.has(id)){if(seen.get(id)!==signature)throw new WBError('WB 同一财报行号出现不同内容，未写入账本。','SCHEMA_ERROR');continue;}
      if(id<=current)throw new WBError('WB 周报的行号次序不符合分页口径，未写入不完整账本。','PAGINATION_ERROR');
      current=id;seen.set(id,signature);
      const normalized=normalizeFinanceRow(row,warnings,financeFx,findRowFx,verifiedReports);
      if(normalized.date<from||normalized.date>to){warnings.add('WB 周报接口返回范围外的入账记录；原文保留，未计入所选期间。');continue;}
      entries.push(...normalized.entries);mergeFinanceOrder(orders,ambiguous,normalized.order,warnings);
    }
    if(current!==cursor)throw new WBError('WB 周报游标与尾行次序不一致，未写入不完整账本。','PAGINATION_ERROR');
    rawResponses.push({endpoint:DETAIL,from,to,page,rrdId:oldCursor,status:200,response:rows});
    pages.push(rows);rrdId=cursor;
  };
  return {entries,rawResponses,warnings,orders,pages,consume,get cursor(){return rrdId;}};
}

export function parseWbFinancePages({from,to,pages,rubPerCny=null,fxSource,findRowFx,verifiedReports}={}){
  if(!Array.isArray(pages)||pages.length>=MAX_PAGES)throw new WBError('WB 缓存分页数量无效。','CHECKPOINT_ERROR');
  const reader=createWbFinancePageReader(from,to,financeExchangeRate(rubPerCny,fxSource),findRowFx,verifiedReports);
  for(const [index,rows] of pages.entries())reader.consume(rows,index+1);
  return {entries:reader.entries,orders:[...reader.orders.values()],warnings:[...reader.warnings],rawResponses:reader.rawResponses,cursor:reader.cursor};
}

export function wbRecoverableCurrencyPage(saved,{from,to,tokenHash,cursor,page,now=Date.now(),verifiedReports}){
  const received=Date.parse(saved?.receivedAt);
  return saved?.version===1&&saved.endpoint===DETAIL&&saved.errorCode==='CURRENCY_ERROR'&&saved.tokenHash===tokenHash&&
    saved.from===from&&saved.to===to&&saved.cursor===cursor&&saved.page===page&&received<=now&&now-received<WB_CHECKPOINT_TTL&&
    Array.isArray(saved.response)&&saved.response.some(row=>str(row?.currency).toUpperCase()==='CNY'||
      (row?.currency==null||row.currency==='')&&verifiedReports?.has(String(row?.reportId)));
}

export class WBClient {
  #apiKey;
  #sellerMarket;
  #fetch;
  #sleep;
  #now;
  #interval;
  #timeout;
  #limiter;
  #tokenHash;
  #limits;
  #checkpoint;
  #financeFx;
  #findRowFx;
  #verifiedReports;

  constructor({ apiKey, sellerMarket = 'ru', fetchImpl = fetch, sleepImpl = delay, now = Date.now, minIntervalMs = 60_100, timeoutMs = 60_000, rateLimiter = sharedRateLimiter,checkpointStore=null,rubPerCny=null,findRowFx,verifiedReports } = {}) {
    this.#apiKey = str(apiKey);
    if (!this.#apiKey || /[\r\n]/.test(this.#apiKey)) throw new WBError('请输入有效的 WB 只读 API Token。', 'CREDENTIALS_REQUIRED');
    if(!rateLimiter||typeof rateLimiter.run!=='function')throw new WBError('WB 请求限流配置无效。','CONFIG_ERROR');
    this.#fetch = fetchImpl; this.#sleep = sleepImpl; this.#now = now; this.#interval = minIntervalMs; this.#timeout = timeoutMs;this.#limiter=rateLimiter;
    this.#sellerMarket = sellerMarket;
    this.#tokenHash = wbSyncIdentity(this.#apiKey, sellerMarket);
    this.#limits=wbSyncIntervals(this.#apiKey,sellerMarket);
    if(checkpointStore&&(typeof checkpointStore.get!=='function'||typeof checkpointStore.set!=='function'))throw new WBError('WB 分页缓存配置无效。','CONFIG_ERROR');
    this.#checkpoint=checkpointStore;
    this.#financeFx=financeExchangeRate(rubPerCny);
    this.#findRowFx=findRowFx;
    this.#verifiedReports=verifiedReports;
  }

  #checkpointState(){
    if(!this.#checkpoint)return null;
    const saved=this.#checkpoint.get('wbFinanceCheckpoints',null),now=this.#now();
    if(!saved||saved.tokenHash!==this.#tokenHash){const fresh={version:1,tokenHash:this.#tokenHash,windows:[]};this.#checkpoint.set('wbFinanceCheckpoints',fresh);return fresh;}
    if(saved.version!==1||!Array.isArray(saved.windows)||saved.windows.length>CHECKPOINT_MAX_WINDOWS)throw new WBError('WB 未完成分页缓存结构异常，原账本已保留。','CHECKPOINT_ERROR');
    const identities=new Set();
    for(const item of saved.windows){
      if(!obj(item)||!Number.isFinite(item.createdAt)||item.createdAt>now||item.period!=='weekly'||typeof item.from!=='string'||typeof item.to!=='string'||typeof item.complete!=='boolean'||!Number.isSafeInteger(item.cursor)||item.cursor<0||!Array.isArray(item.pages))throw new WBError('WB 未完成分页缓存字段异常，原账本已保留。','CHECKPOINT_ERROR');
      try{dateRange(item.from,item.to,'2024-01-29',31);}catch{throw new WBError('WB 未完成分页缓存日期异常，原账本已保留。','CHECKPOINT_ERROR');}
      const identity=item.from+':'+item.to;if(identities.has(identity))throw new WBError('WB 未完成分页缓存范围重复，原账本已保留。','CHECKPOINT_ERROR');identities.add(identity);
    }
    if(Buffer.byteLength(JSON.stringify(saved))>CHECKPOINT_MAX_BYTES)throw new WBError('WB 待完成分页缓存超过上限，原账本已保留。','CHECKPOINT_LIMIT');
    const task=this.#checkpoint.get('wbFinanceTask'),active=wbFinanceTaskFresh(task,this.#tokenHash,now);
    const windows=saved.windows.filter(item=>now-item.createdAt<WB_CHECKPOINT_TTL||
      active&&item.createdAt>=task.startedAt&&wbTaskWindow(task,item.from,item.to));
    if(windows.length!==saved.windows.length)this.#checkpoint.set('wbFinanceCheckpoints',{...saved,windows});
    return {...saved,windows};
  }
  #loadCheckpoint(from,to){return this.#checkpointState()?.windows.find(item=>item.from===from&&item.to===to&&item.period==='weekly')||null;}
  #saveCheckpoint(from,to,pages,cursor,complete,retryAt=null){
    const state=this.#checkpointState();if(!state)return;
    const previous=state.windows.find(item=>item.from===from&&item.to===to&&item.period==='weekly');
    const next={from,to,period:'weekly',createdAt:previous?.createdAt??this.#now(),updatedAt:this.#now(),cursor,complete,retryAt,pages,financeFx:previous?.financeFx??this.#financeFx};
    state.windows=state.windows.filter(item=>!(item.from===from&&item.to===to&&item.period==='weekly'));state.windows.push(next);
    if(state.windows.length>CHECKPOINT_MAX_WINDOWS||Buffer.byteLength(JSON.stringify(state))>CHECKPOINT_MAX_BYTES)throw new WBError('WB 待完成分页缓存达到上限，已暂停并保留原账本。请缩小同步日期范围。','CHECKPOINT_LIMIT');
    const persist=()=>{
      this.#checkpoint.set('wbFinanceCheckpoints',state);
      const task=this.#checkpoint.get('wbFinanceTask'),now=this.#now();
      if(wbFinanceTaskFresh(task,this.#tokenHash,now)&&wbTaskWindow(task,from,to)&&
        (cursor>(previous?.cursor??0)||complete&&!previous?.complete))this.#checkpoint.set('wbFinanceTask',{...task,progressAt:now});
    };
    if(this.#checkpoint.transaction)this.#checkpoint.transaction(persist);else persist();
  }
  #saveRejectedPage(from,to,cursor,page,response,error){
    if(!this.#checkpoint)return;
    const evidence={version:1,tokenHash:this.#tokenHash,from,to,cursor,page,endpoint:DETAIL,receivedAt:new Date(this.#now()).toISOString(),errorCode:error instanceof WBError?error.code:'WB_ERROR',response};
    // The original response remains separate from validated pagination state.
    if(Buffer.byteLength(JSON.stringify(evidence))>REJECTED_PAGE_MAX_BYTES){delete evidence.response;evidence.omitted='Response exceeds the 8 MiB diagnostic limit.';}
    this.#checkpoint.set('wbFinanceRejectedPage',evidence);
  }

  #saveQuota(kind,nextAt){
    if(!kind || !this.#checkpoint || nextAt<=this.#now())return;
    const old=this.#checkpoint.get('wbEndpointQuotas',null);
    const saved=old?.tokenHash===this.#tokenHash?old:{tokenHash:this.#tokenHash};
    if(!(saved[kind]>=nextAt))this.#checkpoint.set('wbEndpointQuotas',{...saved,[kind]:nextAt});
  }

  async #request(host, endpoint, { body, query, permission, interval = this.#interval, onWait = () => {} } = {}) {
    const origin = this.#sellerMarket === 'cn' ? CN_ORIGINS.get(host) : host;
    if (!origin) throw new WBError('该接口尚未配置 WB 中国官方域名。', 'CONFIG_ERROR');
    const url = new URL(endpoint, origin);
    if (query) url.search = new URLSearchParams(query).toString();
    const kind=QUOTA_ENDPOINTS.get(endpoint);
    if(this.#limits.statistics>60 && kind)interval=Math.max(interval,1000*(kind==='finance'?this.#limits.finance:kind==='sales'?7200:this.#limits.statistics));
    return this.#limiter.run(this.#tokenHash+':'+url.origin+(endpoint===FBS_STATUS?FBS_ORDERS:endpoint),async bucket=>{
    if(kind)bucket.nextAt=Math.max(bucket.nextAt,wbEndpointNextAt(this.#checkpoint,this.#tokenHash,kind));
    for (let attempt = 0; attempt < 3; attempt++) {
      const wait = Math.max(0,bucket.nextAt-this.#now());
      if(wait>120_000)throw quotaError(bucket.nextAt,this.#now());
      if (wait > 0) { onWait(wait); await this.#sleep(wait); }
      bucket.nextAt=this.#now()+interval;
      let response;
      try {
        response = await this.#fetch(url, { method: body ? 'POST' : 'GET', redirect: 'error',
          headers: { Authorization: this.#apiKey, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
          ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(this.#timeout) });
      } catch {
        if (attempt < 2) { await this.#sleep(1_000 * (attempt + 1)); continue; }
        throw new WBError('无法连接 WB API，或请求已超时。', 'NETWORK_ERROR');
      }
      // With a one-request burst, restoring that burst is also the earliest
      // next request. Retain the advertised cooldown after a successful page.
      const remaining=response.headers?.get?.('x-ratelimit-remaining'),limit=response.headers?.get?.('x-ratelimit-limit');
      const reset=Number(response.headers?.get?.('x-ratelimit-reset'));
      if(response.ok&&remaining==='0'&&limit==='1'&&Number.isFinite(reset)&&reset>0)bucket.nextAt=Math.max(bucket.nextAt,this.#now()+Math.min(MAX_COOLDOWN,reset*1000));
      if(response.ok)this.#saveQuota(kind,bucket.nextAt);
      if (response.status === 204) return { status: 204, data: null };
      if (response.ok) {
        try {
          if (endpoint === DETAIL) {
            // WB daily report IDs are int64, including IDs above Number.MAX_SAFE_INTEGER.
            const data=JSON.parse(await response.text(),(key,value,context)=>
              key==='reportId' && typeof value==='number' && !Number.isSafeInteger(value) ? context.source : value);
            return {status:response.status,data};
          }
          if ((endpoint===FBS_ORDERS||endpoint===FBS_STATUS) && host===MARKETPLACE) {
            // WB emits int64 cursors as JSON numbers. Node 24 provides the
            // original number token even when the JS number is rounded.
            const data = JSON.parse(await response.text(),(key,value,context)=>
              ['next','id','nmId'].includes(key) && typeof value==='number' ? (context?.source ?? value) : value);
            return {status:response.status,data};
          }
          return { status: response.status, data: await response.json() };
        }
        catch { throw new WBError('WB API 返回无法读取的 JSON。', 'SCHEMA_ERROR'); }
      }
      if(response.status===429){
        // A rejected request may arrive near the end of the quota window. The
        // server's explicit retry is relative to that response, not a new full window.
        const ms=retryAfter(response.headers,this.#now()) || Math.max(interval,1000*(attempt+1));
        bucket.nextAt=this.#now()+ms;
        this.#saveQuota(kind,bucket.nextAt);
        try{await response.body?.cancel();}catch{}
        if(attempt<2&&ms<=120_000)continue;
        throw quotaError(bucket.nextAt,this.#now());
      }
      if (attempt < 2 && response.status >= 500 && response.status <= 599) {
        const ms = retryAfter(response.headers, this.#now());
        try { await response.body?.cancel(); } catch { /* ignore response-body disposal */ }
        if (ms <= 120_000) {
          bucket.nextAt=Math.max(bucket.nextAt,this.#now()+Math.max(ms,1000*(attempt+1)));
          continue;
        }
      }
      const code = response.status;
      const errorDetails = await response.json().catch(() => null);
      const reason = str(errorDetails?.detail || errorDetails?.message || errorDetails?.title)
        .replaceAll(this.#apiKey, '***').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 180);
      const suffix = reason ? ` ${reason}` : '';
      if (code === 401 || code === 403) throw new WBError(`WB Token 无效、过期或缺少 ${permission} 权限（HTTP ${code}）。${suffix}`, code === 401 ? 'AUTH_ERROR' : 'FORBIDDEN');
      if (code === 402) throw new WBError(`WB API 要求付费或开通访问（HTTP 402）。${suffix}`, 'PAYMENT_REQUIRED');
      throw new WBError(`WB API ${permission} 请求失败（HTTP ${code}）。${suffix}`, 'HTTP_ERROR');
    }
    throw new WBError('WB API 请求未完成。', 'HTTP_ERROR');
    });
  }

  async fetchFundsEvidence() {
    const interval = this.#limits.statistics > 60 ? DAY : 60_100;
    const {data} = await this.#request(FINANCE, BALANCE, {permission:'Finance', interval});
    if (!/^[A-Z]{3}$/.test(data?.currency || '') || !/^-?\d+(?:\.\d{1,2})?$/.test(String(data?.for_withdraw)) || !Number.isSafeInteger(Math.round(Number(data.for_withdraw) * 100))) {
      throw new WBError('WB 未返回明确的可提现余额及币种。','SCHEMA_ERROR');
    }
    let sid;
    try { sid = JSON.parse(Buffer.from(this.#apiKey.split('.')[1], 'base64url').toString('utf8')).sid; } catch {}
    const scopeId = 'wb:' + (typeof sid === 'string' && /^[\da-f-]{36}$/i.test(sid)
      ? createHash('sha256').update(this.#sellerMarket+':'+sid.toLowerCase()).digest('hex') : this.#tokenHash);
    const observedAt = new Date(this.#now()).toISOString();
    return {scopeId, withdrawals:[], coverage:[], observedAt, balance:{
      amount:Number(data.for_withdraw), currency:data.currency, asOf:observedAt, scopeId, source:'WB 卖家余额 · for_withdraw',
    }};
  }

  async testConnection() {
    for (const [host, permission] of [[FINANCE, 'Finance'], [STATISTICS, 'Statistics']]) {
      const { data } = await this.#request(host, '/ping', { permission, interval: 10_000 });
      if (data?.Status !== 'OK') throw new WBError(`WB ${permission} 连接测试未返回 OK。`, 'SCHEMA_ERROR');
    }
    const { data } = await this.#request(COMMON, '/api/v1/seller-info', { permission: 'Seller Information' });
    const accountId = str(data?.sid);
    if (!/^[a-z0-9]{8}(?:-[a-z0-9]{4}){3}-[a-z0-9]{12}$/i.test(accountId)) throw new WBError('WB 连接有效，但返回的卖家 ID 不可靠。', 'SCHEMA_ERROR');
    return { ok: true, accountId: accountId.toLowerCase(), accountName: str(data.tradeMark) || str(data.name), message: 'WB 连接正常，Finance 和 Statistics 权限可用。' };
  }

  async syncRange({ from, to, onProgress = () => {} }) {
    const checkpoint=this.#loadCheckpoint(from,to);
    const financeFx=checkpoint?.financeFx??this.#financeFx;
    const reader=createWbFinancePageReader(from,to,financeFx,this.#findRowFx,this.#verifiedReports);
    const {entries,rawResponses,warnings,orders,pages,consume}=reader;
    const finished=()=>{
      const rejected=this.#checkpoint?.get('wbFinanceRejectedPage',null);
      if(rejected?.from===from&&rejected?.to===to&&rejected?.tokenHash===this.#tokenHash)this.#checkpoint.set('wbFinanceRejectedPage',null);
      rawResponses.push({endpoint:DETAIL,from,to,page:pages.length+1,rrdId:reader.cursor,status:204,response:null});
      onProgress({stage:'finance',from,to,page:pages.length+1,current:1,total:1,message:'WB 周报分页已读完，'+entries.length+' 条财务分项。'});
      const reportPending = this.#sellerMarket === 'cn' && !pages.length;
      if (reportPending) warnings.add(`WB 中国在 ${from} 至 ${to} 暂无已发布的周报明细。`);
      return {entries,rawResponses,warnings:[...warnings],orders:[...orders.values()],financeScope:FINANCE_SCOPE,financeComplete:false,...(reportPending ? { reportPending: true } : {})};
    };
    if(checkpoint){
      if(!Array.isArray(checkpoint.pages)||checkpoint.pages.length>=MAX_PAGES||typeof checkpoint.complete!=='boolean')throw new WBError('WB 未完成分页缓存无效，原账本已保留。','CHECKPOINT_ERROR');
      for(const rows of checkpoint.pages)consume(rows,pages.length+1);
      if(reader.cursor!==checkpoint.cursor)throw new WBError('WB 缓存分页游标与已验证页面不符，原账本已保留。','CHECKPOINT_ERROR');
      if(checkpoint.complete)return finished();
    }
    const rejected=this.#checkpoint?.get('wbFinanceRejectedPage',null);
    if (wbRecoverableCurrencyPage(rejected,{from,to,tokenHash:this.#tokenHash,cursor:reader.cursor,page:pages.length+1,now:this.#now(),verifiedReports:this.#verifiedReports})) {
      // An older parser stopped at the first CNY row; later fields or rows may still be invalid.
      let verified=false;
      try{
        parseWbFinancePages({from,to,pages:[...pages,rejected.response],...financeFx,findRowFx:this.#findRowFx,verifiedReports:this.#verifiedReports});
        verified=true;
      }catch(error){if(!(error instanceof WBError))throw error;}
      if(verified){
        consume(rejected.response,rejected.page);
        this.#saveCheckpoint(from,to,pages,reader.cursor,false,checkpoint?.retryAt??null);
      }
    }
    const retry=Date.parse(checkpoint?.retryAt);if(Number.isFinite(retry)&&retry>this.#now())throw quotaError(retry,this.#now());
    if(pages.length)onProgress({stage:'finance',from,to,page:pages.length+1,message:'继续 WB 已保存的 '+pages.length+' 页，从下一页读取。'});
    for(let page=pages.length+1;page<=MAX_PAGES;page++){
      const progress={stage:'finance',from,to,page};
      onProgress({...progress,message:'正在读取 WB 周报第 '+page+' 页…'});
      let res;
      try{
        res=await this.#request(FINANCE,DETAIL,{body:{dateFrom:from,dateTo:to,period:'weekly',limit:100_000,rrdId:reader.cursor},permission:'Finance',onWait:ms=>onProgress({...progress,message:'WB 限速：约 '+Math.ceil(ms/1000)+' 秒后读取周报第 '+page+' 页。'})});
      }catch(error){
        if(error instanceof WBError&&error.code==='RATE_LIMIT'){
          this.#saveCheckpoint(from,to,pages,reader.cursor,false,error.retryAt);
          if(this.#checkpoint)error.message+=' 已保存 '+pages.length+' 页，冷却结束后继续读取；旧账本未改动。';
        }
        throw error;
      }
      if(res.status===204){this.#saveCheckpoint(from,to,pages,reader.cursor,true);return finished();}
      const requestedCursor=reader.cursor;
      try{consume(res.data,page);}catch(error){this.#saveRejectedPage(from,to,requestedCursor,page,res.data,error);throw error;}
      this.#saveCheckpoint(from,to,pages,reader.cursor,false);
    }
    throw new WBError('WB 周报未在分页上限前返回 204，未写入不完整账本。','PAGINATION_ERROR');
  }

  async fetchDailyFinancePage({from,to,cursor=0,findRowFx,verifiedReports}){
    dateRange(from,to,'2024-01-29',31);
    if(!Number.isSafeInteger(cursor)||cursor<0)throw new WBError('WB 日报游标无效。','PAGINATION_ERROR');
    const {status,data}=await this.#request(FINANCE,DETAIL,{permission:'Finance',
      body:{dateFrom:from,dateTo:to,period:'daily',limit:100000,rrdId:cursor}});
    if(status===204)return {rows:[],cursor,complete:true};
    if(!Array.isArray(data)||!data.length||data.length>100000)throw new WBError('WB 日报没有返回有效分页。','SCHEMA_ERROR');
    const warnings=new Set(),rows=[];
    let next=cursor;
    for(const raw of data){
      const rrdId=safeNumber(raw?.rrdId,'日报行号'),reportId=String(raw.reportId??'');
      if(rrdId===cursor&&cursor>0)continue;
      if(rrdId<=next||!/^[1-9]\d{0,18}$/.test(reportId))throw new WBError('WB 日报行号或报告编号无法核对。','PAGINATION_ERROR');
      next=rrdId;
      const parsed=normalizeFinanceRow(raw,warnings,this.#financeFx,findRowFx,verifiedReports);
      if(parsed.date<from||parsed.date>to)continue;
      const entries=parsed.entries.map(e=>({...e,id:'wb-daily:'+reportId+':'+rrdId+':'+e.sourceField,
        rawType:e.rawType+' · 官方日报 '+reportId,reportId,reportPeriod:'daily',dateSource:'wb.daily.rrDate',orderDate:parsed.order?.orderDate||null}));
      rows.push({rrdId,reportId,date:parsed.date,raw,entries});
    }
    if(next===cursor)throw new WBError('WB 日报分页游标未推进。','PAGINATION_ERROR');
    return {rows,cursor:next,complete:false};
  }

  async fetchOrderFeed({from,to,statusSince,onProgress = () => {}}) {
    const {fetchWbOrderFeed} = await import('./wb-order-feed.mjs');
    // JWT metadata selects a documented request interval only. WB verifies
    // access and remains authoritative for permissions and Retry-After.
    const intervalMs=this.#limits.statistics>60?this.#limits.statistics*1000:this.#interval;
    const result = await fetchWbOrderFeed({from,to,statusSince,onProgress,now:this.#now,request:this.#request.bind(this),
      checkpointStore:this.#checkpoint,tokenHash:this.#tokenHash,intervalMs});
    return {...result,intervalSeconds:Math.ceil(intervalMs/1000)};
  }

  async fetchMarketplaceOrders({from,to,since,enrichStatuses=false,onProgress = () => {}}) {
    const span = dateRange(from,to,'2022-01-01',366);
    const now = this.#now(), retention = marketplaceRetentionStart(now);
    let start = Math.max(span.first - MOSCOW,retention);
    if (since != null) {
      const point = timestamp(since);
      if (!point || !/(?:Z|[+-]\d{2}:\d{2})$/.test(since)) throw new WBError('WB FBS 增量开始时间缺少有效时区。','INVALID_DATE');
      start = Math.max(start,Math.floor(Date.parse(point.orderAt)/1000)*1000);
    }
    const end = Math.min(now,span.last + DAY - MOSCOW - 1);
    const orders = new Map(), idToRid = new Map(), ambiguous = new Set(), warnings = new Set(), segments = [];
    const dayAt = ms => asDay(ms+MOSCOW);
    let retryAt = null,retryAfterSeconds = null;
    if (span.first - MOSCOW < retention) segments.push({from,to:asDay(Math.min(span.last,retention+MOSCOW-DAY)),deliverySchema:'FBS',complete:false,sourceComplete:false,errorCode:'RETENTION_LIMIT',skipped:true,pages:0,count:0});
    if (span.last - MOSCOW > now) segments.push({from:from>dayAt(now)?from:dayAt(now+DAY),to,deliverySchema:'FBS',complete:false,sourceComplete:false,errorCode:'FUTURE_DATE',skipped:true,pages:0,count:0});
    for (let first = start; first <= end;) {
      const last = Math.min(end,Date.parse(dayAt(first)+'T00:00:00+03:00') + 30*DAY - 1);
      const queryDateFrom = Math.floor(first/1000), queryDateTo = Math.floor(last/1000);
      const segment = {from:dayAt(first),to:dayAt(last),queryDateFrom,queryDateTo,deliverySchema:'FBS',complete:false,
        sourceComplete:false,errorCode:null,pages:0,count:0,missingDateCount:0};
      segments.push(segment);
      const segmentIds = new Set();
      let cursor = '0', finished = false;
      try {
        for (let page=1; page<=MAX_PAGES; page++) {
          onProgress({stage:'orders',from:segment.from,to:segment.to,deliverySchema:'FBS',page,message:'正在读取 WB Marketplace FBS 订单第 '+page+' 页…'});
          const {data} = await this.#request(MARKETPLACE,FBS_ORDERS,{query:{next:cursor,limit:1000,dateFrom:queryDateFrom,dateTo:queryDateTo},
            permission:'Marketplace',interval:Math.min(this.#interval,250)});
          segment.pages++;
          if (!Array.isArray(data?.orders) || data.orders.length>1000) throw new WBError('WB FBS 返回无效订单分页。','SCHEMA_ERROR');
          const next = marketplaceId(data.next,true);
          if (!data.orders.length) { finished = true;break; }
          for (const row of data.orders) {
            let order;
            try { order=marketplaceOrder(row); }
            catch (err) { if (!(err instanceof WBError)) throw err;segment.missingDateCount++;continue; }
            const created = Math.floor(Date.parse(order.orderAt)/1000);
            if (created<queryDateFrom || created>queryDateTo) { segment.missingDateCount++;continue; }
            const rid = order.postingNumber, id = order.marketplaceOrderId;
            const previous=orders.get(rid), priorRid=idToRid.get(id);
            if (ambiguous.has(rid)) continue;
            if ((previous && canonical(previous)!==canonical(order)) || (priorRid && priorRid!==rid)) {
              ambiguous.add(rid);orders.delete(rid);
              if (priorRid) { ambiguous.add(priorRid);orders.delete(priorRid); }
              segment.missingDateCount++;continue;
            }
            idToRid.set(id,rid);orders.set(rid,order);segmentIds.add(rid);
          }
          if (BigInt(next)<=BigInt(cursor)) throw new WBError('WB FBS 订单游标未推进，已保留已读取订单。','PAGINATION_ERROR');
          cursor=next;
        }
        if (!finished) throw new WBError('WB FBS 订单超过分页上限。','PAGINATION_ERROR');
        segment.sourceComplete=segment.missingDateCount===0;
        if (!segment.sourceComplete) segment.errorCode='SCHEMA_ERROR';
      } catch(err) {
        segment.errorCode=err instanceof WBError?err.code:'WB_ERROR';
        warnings.add(err instanceof WBError?err.message:'WB FBS 订单读取未完成。');
        if (segment.errorCode==='RATE_LIMIT') {
          retryAt=segment.retryAt=err.retryAt;retryAfterSeconds=segment.retryAfterSeconds=err.retryAfterSeconds;
        }
      }
      segment.count=[...segmentIds].filter(rid=>orders.has(rid)).length;
      if (segment.missingDateCount) warnings.add('部分 WB FBS 配货单的日期、商品或 RID 存在冲突，需平台复核。');
      if (!finished) {
        if (last<end) segments.push({from:dayAt(last+1),to:dayAt(end),deliverySchema:'FBS',complete:false,sourceComplete:false,errorCode:'NOT_READ',skipped:true,pages:0,count:0});
        break;
      }
      first=last+1;
    }
    if(enrichStatuses&&!retryAt&&orders.size){
      const list=[...orders.values()];
      for(let i=0;i<list.length;i+=1000){
        const batch=list.slice(i,i+1000),requested=new Map(batch.map(o=>[o.marketplaceOrderId,o]));
        try{
          const {data}=await this.#request(MARKETPLACE,FBS_STATUS,{body:{orders:batch.map(o=>JSON.rawJSON(o.marketplaceOrderId))},
            permission:'Marketplace',interval:Math.min(this.#interval,250)});
          if(!Array.isArray(data?.orders)||data.orders.length>1000)throw new WBError('WB 发货单状态响应格式无效。','SCHEMA_ERROR');
          const statuses=new Map();
          for(const row of data.orders){
            const id=marketplaceId(row?.id);
            if(!requested.has(id))continue;
            statuses.set(id,statuses.has(id)?null:row);
          }
          for(const [id,order] of requested){
            const row=statuses.get(id);
            if(!row||typeof row.wbStatus!=='string'||typeof row.supplierStatus!=='string'){
              warnings.add('部分发货单未取得唯一的 WB 状态记录。');continue;
            }
            const wb=row.wbStatus,supplier=row.supplierStatus;
            const status=wb==='sold'?'delivered':['canceled','canceled_by_client','declined_by_client'].includes(wb)||['cancel','cancel_carrier'].includes(supplier)?'cancelled':
              ['waiting','sorted','ready_for_pickup','postponed_delivery'].includes(wb)?'in_transit':wb==='new'?'ordered':null;
            if(!status){warnings.add('部分发货单的 WB 状态尚未识别。');continue;}
            Object.assign(order,{status,marketplaceStatus:{wbStatus:wb,supplierStatus:supplier,status}});
          }
        }catch(error){
          const code=error instanceof WBError?error.code:'WB_ERROR';
          warnings.add(error.message||'WB 发货单状态查询未完成。');
          segments.push({from:batch[0].orderDate,to,deliverySchema:'FBS',complete:false,sourceComplete:false,errorCode:code,pages:0,count:0});
          if(code==='RATE_LIMIT'){retryAt=error.retryAt;retryAfterSeconds=error.retryAfterSeconds;}
          break;
        }
      }
    }
    return {orders:[...orders.values()],complete:false,warnings:[...warnings],coverage:{from,to,timeZone:'Europe/Moscow',segments:segments.map(s=>({...s,source:'wb.marketplace.orders'}))},
      rawResponses:[],...(retryAt?{retryAt,retryAfterSeconds}:{})};
  }

  async fetchSalesStatistics({from,to,cursor=from,onProgress=()=>{}}){
    dateRange(from,to,'2022-01-01',90);
    const today=asDay(this.#now()+MOSCOW);
    if(to>today||from<asDay(day(today)-89*DAY))throw new WBError('请选择最近 90 天内的 WB 销售统计日期。','INVALID_DATE');
    const start=timestamp(cursor===from?from+'T00:00:00':cursor);
    if(!start||start.orderDate<from)throw new WBError('WB 销售统计游标无效。','INVALID_DATE');
    const {data}=await this.#request(STATISTICS,SALES,{query:{dateFrom:cursor,flag:'0'},permission:'Statistics',
      onWait:ms=>onProgress({message:'等待 WB 销售统计配额，约 '+Math.ceil(ms/1000)+' 秒。'})});
    if(!Array.isArray(data))throw new WBError('WB 销售统计分页响应无效。','SCHEMA_ERROR');
    let latest=start.sort;
    const rows=[];
    for(const item of data){
      const changed=timestamp(item?.lastChangeDate),sale=timestamp(item?.date),saleId=str(item?.saleID),postingNumber=str(item?.srid);
      if(!changed||!sale||!saleId||!postingNumber||changed.sort<start.sort)throw new WBError('WB 销售统计缺少有效销售编号、订单号或更新时间。','SCHEMA_ERROR');
      if(changed.sort>latest)latest=changed.sort;
      if(sale.orderDate<from||sale.orderDate>to)continue;
      const declared=[item.currency,item.currencyName].find(code=>code!=null&&String(code).trim()!=='');
      const currencyText=declared==null?'':String(declared).trim().toUpperCase();
      const implicit=!currencyText && this.#sellerMarket==='cn';
      const currency=/^[A-Z]{3}$/.test(currencyText)?currencyText:implicit?'CNY':null;
      const row={saleId,postingNumber,kind:saleId.startsWith('S')?'sale':saleId.startsWith('R')?'return':'other',
        date:sale.orderDate,changedAt:item.lastChangeDate,changedKey:String(changed.sort),sku:skuOf(item),offerId:str(item.supplierArticle),
        currency,currencySource:implicit?'chinaSellerCurrency':currency?'explicit':null,zeroFields:[]};
      for(const key of ['forPay','priceWithDisc','finishedPrice']){
        const amount=cents(item[key],key);
        if(amount===0n)row.zeroFields.push(key);
        row[key]=amount==null||amount===0n?null:decimal(amount);
      }
      rows.push(row);
    }
    const next=data.at(-1)?.lastChangeDate??null;
    if(next && timestamp(next).sort!==latest)throw new WBError('WB 销售统计分页游标次序异常。','PAGINATION_ERROR');
    const boundaryOnly=!!next && latest===start.sort;
    const allowed=wbEndpointNextAt(this.#checkpoint,this.#tokenHash,'sales');
    return {rows,cursor:next,receivedCount:data.length,complete:!data.length,boundaryOnly,nextAllowedAt:allowed>this.#now()?new Date(allowed).toISOString():null};
  }

  async fetchOrderDates({ from, to, onProgress = () => {} }) {
    dateRange(from, to, '2022-01-01', 366);
    const now=this.#now(),today=asDay(now+MOSCOW);
    const checkpointKey='wbStatisticsPages',prior=this.#checkpoint?.get(checkpointKey,null);
    const fresh=prior?.tokenHash===this.#tokenHash&&Number.isFinite(prior.createdAt)&&prior.createdAt<=now&&now-prior.createdAt<WB_CHECKPOINT_TTL
      &&Array.isArray(prior.pages)&&prior.pages.length>0&&prior.pages.length<MAX_PAGES;
    const originalFirst=fresh?asDay(day(asDay(prior.createdAt+MOSCOW))-89*DAY):null;
    const resume=fresh&&prior.from===(from>originalFirst?from:originalFirst)&&prior.to===to;
    // Cached pages were read while the first day was still retained. Keep their
    // original window when the rolling cutoff moves before the next quota slot.
    const first=resume?originalFirst:asDay(day(today)-89*DAY);
    const visibleFrom = from > first ? from : first, visibleTo = to < today ? to : today;
    const singleDay=from===to&&!resume;
    const createdAt=resume?prior.createdAt:now;
    const warnings = new Set([orderNotice]), rawResponses = [], orders = new Map(), ambiguous = new Set(), segments = [];
    let missingDateCount = 0, pages = 0, sourceComplete = false,retryAt=null,retryAfterSeconds=null;
    let errorCode = 'SOURCE_LIMITED';
    if (from < first) {
      const oldTo = to < first ? to : asDay(day(first) - DAY);
      segments.push({ from, to: oldTo, deliverySchema: 'WB', complete: false, pages: 0, count: 0, errorCode: 'RETENTION_LIMIT', skipped: true });
      warnings.add('WB 订单统计只保证最近 90 天内的数据，较早日期已跳过。');
    }
    if (visibleFrom <= visibleTo) {
      const saved=resume?prior.pages:[];
      const savePages=pages=>{
        const meta=pages?{tokenHash:this.#tokenHash,createdAt,from:visibleFrom,to:visibleTo}:null;
        const checkpoint=meta?{...meta,pages}:null;
        if(checkpoint && Buffer.byteLength(JSON.stringify(checkpoint))>CHECKPOINT_MAX_BYTES)
          throw new WBError('WB 已读订单统计分页超过缓存上限，请缩小日期范围。','CHECKPOINT_LIMIT');
        const write=()=>{this.#checkpoint.set(checkpointKey,checkpoint);this.#checkpoint.set('wbStatisticsPending',meta);};
        if(this.#checkpoint.transaction)this.#checkpoint.transaction(write);else write();
      };
      try {
        let cursor = visibleFrom;
        let lastSort = timestamp(`${visibleFrom}T00:00:00`).sort - 1n;
        for (let page = 1; page <= MAX_PAGES; page++) {
          const progress = { stage: 'orders', from: visibleFrom, to: visibleTo, deliverySchema: 'WB', page };
          onProgress({ ...progress, message: `正在读取 WB 订单第 ${page} 页…` });
          const previous=saved[page-1];
          if(previous && previous.dateFrom!==cursor)throw new WBError('WB 订单统计已保存的分页游标不一致。','CHECKPOINT_ERROR');
          const { data, status } = previous?{data:previous.response,status:previous.status}:
            await this.#request(STATISTICS, ORDERS, { query: { dateFrom: cursor, flag: singleDay?'1':'0' }, permission: 'Statistics',
              onWait: ms => onProgress({ ...progress, message: `WB 限速：约 ${Math.ceil(ms / 1_000)} 秒后读取订单第 ${page} 页。` }) });
          pages++;
          rawResponses.push({ endpoint: ORDERS, from: visibleFrom, to: visibleTo, page, dateFrom: cursor, status, response: data });
          if (!Array.isArray(data)) throw new WBError('WB 订单分页格式不受支持。', 'SCHEMA_ERROR');
          if (!data.length) { sourceComplete = true; if(this.#checkpoint && (page>1 || saved.length))savePages(null); break; }
          const lastChange = data.at(-1)?.lastChangeDate, next = timestamp(lastChange);
          if (!singleDay&&!next) throw new WBError('WB 订单页缺少有效的 lastChangeDate。', 'SCHEMA_ERROR');
          for (const row of data) {
            const time = timestamp(row?.date), updated = timestamp(row?.lastChangeDate), postingNumber = str(row?.srid);
            if (!time || !updated || !postingNumber || !singleDay&&(updated.sort > next.sort || updated.sort < lastSort)) { missingDateCount++; continue; }
            if(singleDay&&time.orderDate!==from){missingDateCount++;continue;}
            if (time.orderDate < visibleFrom || time.orderDate > visibleTo || ambiguous.has(postingNumber)) continue;
            const sku = skuOf(row), status = row.isCancel === true ? 'cancelled' : '';
            const warehouse=row.warehouseType==='Склад WB'?'wb':row.warehouseType==='Склад продавца'?'seller':null;
            const order = { postingNumber, orderAt: time.orderAt, orderDate: time.orderDate, orderDateSource: 'wb.statistics.date',
              wbStatisticsChangedKey:String(updated.sort),
              deliverySchema: warehouse==='wb'?'FBW':warehouse==='seller'?'WB-MP':'WB',
              ...(warehouse?{warehouseType:warehouse}:{}),status, products: sku ? [{ sku, offerId: str(row.supplierArticle), name: '', quantity: 1 }] : [] };
            const prev = orders.get(postingNumber);
            if (prev && (prev.order.orderAt !== order.orderAt || (prev.order.products[0] && order.products[0] && prev.order.products[0].sku !== order.products[0].sku) || (prev.updated === updated.sort && prev.order.status !== status))) {
              ambiguous.add(postingNumber); orders.delete(postingNumber); missingDateCount++;
            } else if (!prev || updated.sort >= prev.updated) orders.set(postingNumber, { order, updated: updated.sort });
          }
          if(singleDay){sourceComplete=true;break;}
          if (next.sort <= lastSort) throw new WBError('WB 订单分页游标未推进，已保留已读订单，未确认完整覆盖。', 'PAGINATION_ERROR');
          cursor = lastChange;
          lastSort = next.sort;
          if(this.#checkpoint && !previous)savePages(rawResponses);
        }
        if (!sourceComplete) throw new WBError('WB 订单在分页上限前未返回空页。', 'PAGINATION_ERROR');
      } catch (err) {
        errorCode = err instanceof WBError ? err.code : 'WB_ERROR';
        if(err instanceof WBError&&err.code==='RATE_LIMIT'){retryAt=err.retryAt||null;retryAfterSeconds=err.retryAfterSeconds||null;}
        warnings.add(err instanceof WBError ? err.message : 'WB 订单同步未完成。');
      }
      if (missingDateCount) warnings.add('WB 部分订单缺少可靠时间或订单编号，或相同订单信息冲突，未推测。');
      segments.push({ from: visibleFrom, to: visibleTo, deliverySchema: 'WB', sellerMarket:this.#sellerMarket,statisticsStartedAt:createdAt,
        complete: false, sourceComplete, errorCode, pages, count: orders.size, missingDateCount,...(retryAt?{retryAt,retryAfterSeconds}:{}) });
    }
    if (to > today) segments.push({ from: from > today ? from : asDay(day(today) + DAY), to, deliverySchema: 'WB', complete: false, pages: 0, count: 0, errorCode: 'FUTURE_DATE', skipped: true });
    return { orders: [...orders.values()].map(x => x.order), complete: false, statisticsStartedAt:createdAt,warnings: [...warnings], coverage: { from, to, timeZone: 'Europe/Moscow', segments }, rawResponses,...(retryAt?{retryAt,retryAfterSeconds}:{}) };
  }
}

export { WBClient as WildberriesClient };
