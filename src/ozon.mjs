import { createHash } from 'node:crypto';
import {mergeOzonShipment,ozonShipmentFields} from './cancellation.mjs';
import {decimal as fraction, rounded} from './accounting.mjs';

const BASE_URL = 'https://api-seller.ozon.ru';
const PATHS = new Set(['/v1/seller/info', '/v1/finance/accrual/types', '/v1/finance/accrual/by-day', '/v1/finance/balance', '/v3/posting/fbs/get', '/v2/posting/fbo/get', '/v3/product/info/list', '/v5/product/info/prices', '/v4/posting/fbs/list', '/v3/posting/fbo/list']);
const DAY_MS = 86_400_000;
const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const own = (object, key) => Object.hasOwn(object ?? {}, key);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const digest = value => createHash('sha256').update(value).digest('hex');
const canonical = value => Array.isArray(value) ? `[${value.map(canonical).join(',')}]` : object(value) ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}` : JSON.stringify(value);

export class OzonError extends Error {
  constructor(message, code = 'OZON_ERROR', details = {}) {
    super(message); this.name = 'OzonError'; this.code = code;
    if (details.apiCode) this.apiCode = details.apiCode;
    if (details.apiMessage) this.apiMessage = details.apiMessage;
  }
}

function identifier(value, label) {
  if ((typeof value !== 'string' && typeof value !== 'number') || !String(value).trim() || (typeof value === 'number' && !Number.isSafeInteger(value))) {
    throw new OzonError(`${label} 缺失或精度不可靠，已停止同步。`, 'SCHEMA_ERROR');
  }
  return String(value);
}

function parseDate(value, label) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new OzonError(`${label} 必须使用 YYYY-MM-DD 格式。`, 'INVALID_DATE');
  const time = Date.parse(`${value}T00:00:00Z`);
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== value) throw new OzonError(`${label} 不是有效日期。`, 'INVALID_DATE');
  return time;
}

function datesInRange(from, to) {
  const start = parseDate(from, '开始日期');
  const end = parseDate(to, '结束日期');
  const days = (end - start) / DAY_MS + 1;
  if (start < Date.parse('2022-01-01T00:00:00Z') || days < 1 || days > 31) throw new OzonError('同步范围需为 2022-01-01 之后连续 1–31 天。', 'INVALID_DATE');
  return Array.from({ length: days }, (_, i) => new Date(start + i * DAY_MS).toISOString().slice(0, 10));
}

const moscowDateFormatter = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit' });
function orderDateWindows(from, to) {
  const start = parseDate(from, '开始日期'), end = parseDate(to, '结束日期');
  const days = (end - start) / DAY_MS + 1;
  if (start < Date.parse('2022-01-01T00:00:00Z') || days < 1 || days > 366) throw new OzonError('订单日期同步范围需为 2022-01-01 之后连续 1–366 天。', 'INVALID_DATE');
  const windows = [];
  for (let first = start; first <= end; first += 31 * DAY_MS) {
    const last = Math.min(end, first + 30 * DAY_MS);
    // Europe/Moscow is UTC+03:00 throughout the supported 2022+ range.
    windows.push({ from: new Date(first).toISOString().slice(0, 10), to: new Date(last).toISOString().slice(0, 10), since: new Date(first - 3 * 3_600_000).toISOString(), until: new Date(last + DAY_MS - 3 * 3_600_000 - 1).toISOString() });
  }
  return windows;
}

export function ozonBuyerNumber(value) {
  return typeof value === 'string' && value.length <= 128 && /^\d+-\d+$/.test(value) ? value : null;
}

export function mergeOzonOrderIdentity(old, order) {
  order = mergeOzonShipment(old,order);
  const previous = old?.ozonOrderNumber, incoming = order.ozonOrderNumber;
  if (old?.ozonOrderNumberConflict || order.ozonOrderNumberConflict || (previous && incoming && previous !== incoming)) {
    const { ozonOrderNumber, ...rest } = order;
    return { ...rest, ozonOrderNumberConflict: true };
  }
  return previous && !incoming ? { ...order, ozonOrderNumber: previous } : order;
}

const cnyEnabled = options => options.ozonSellerMarket === 'cn' || options.ozonSettlementCurrency === 'CNY';

function exchangeFor(options, saved) {
  if (saved && (saved.rubPerCny == null || !saved.fxSource)) throw new OzonError('已保存的人民币折算依据不完整。', 'CURRENCY_ERROR');
  const {rubPerCny,fxSource} = saved ?? options;
  const rate = Number(rubPerCny ?? 10), source = fxSource ?? (rubPerCny == null ? 'default' : 'configured');
  if (!(rate > 0 && rate <= 100000) || !['default','configured'].includes(source) || source === 'default' && rate !== 10)
    throw new OzonError('人民币兑卢布核算汇率无效。', 'CURRENCY_ERROR');
  const {n,d} = fraction(rate, '核算汇率');
  return {rubPerCny:rate,fxSource:source,convert(cents) {
    const result = rounded(cents*n,d);
    if(result > BigInt(Number.MAX_SAFE_INTEGER) || result < -BigInt(Number.MAX_SAFE_INTEGER)) throw new OzonError('折算后的金额超出账本范围。','MONEY_ERROR');
    return result;
  }};
}

function nativeEvidence(cents, fx) {
  return {originalCurrency:'CNY',originalAmount:decimal(cents),rubPerCny:fx.rubPerCny,fxSource:fx.fxSource};
}

function normalizeOrderDate(posting, deliverySchema, options) {
  if (!object(posting)) throw new OzonError('订单分页含无效货件对象。', 'SCHEMA_ERROR');
  const postingNumber = identifier(posting.posting_number, '货件编号');
  const field = deliverySchema === 'FBO' || (typeof posting.created_at === 'string' && posting.created_at.trim()) ? 'created_at' : 'in_process_at';
  const orderAt = posting[field];
  if (typeof orderAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(orderAt) || !Number.isFinite(Date.parse(orderAt))) {
    throw new OzonError(`货件 ${postingNumber} 缺少有效的 ${field}，未推测下单时间。`, 'ORDER_DATE_MISSING');
  }
  parseDate(orderAt.slice(0, 10), '订单时间日期');
  const parts = Object.fromEntries(moscowDateFormatter.formatToParts(new Date(orderAt)).map(part => [part.type, part.value]));
  const products = Array.isArray(posting.products) ? posting.products.filter(object).map(product => {
    const quantity = Number.isSafeInteger(product.quantity) && product.quantity > 0 ? product.quantity : null;
    const currency = product.price?.currency;
    const allowsCny = cnyEnabled(options);
    const salesCents = productSalesCents(product, allowsCny && currency === 'CNY' ? 'CNY' : 'RUB');
    const sameSku=(posting.financial_data?.products||[]).filter(row=>String(row?.product_id)===String(product.sku));
    const finance=sameSku.length===1&&posting.products.filter(row=>String(row?.sku)===String(product.sku)).length===1?sameSku[0]:null;
    const buyerPrice = finance?.customer_price;
    const commission = object(finance?.commission?.amount) ? finance.commission.amount : finance?.commission;
    const hasCny = allowsCny && [currency,buyerPrice?.currency,commission?.currency].includes('CNY');
    const fx = hasCny ? exchangeFor(options,options.findOrderFx?.(postingNumber,String(product.sku))) : null;
    const toRub = (cents,unit) => unit === 'CNY' ? fx.convert(cents) : cents;
    const orderSales = salesCents === null ? null : decimal(toRub(salesCents,currency));
    const customerUnit=optionalMoneyCents(buyerPrice, allowsCny && buyerPrice?.currency==='CNY'?'CNY':'RUB');
    const customerTotal=customerUnit!==null&&customerUnit>=0n&&quantity!==null&&(!finance.quantity||finance.quantity===quantity)?customerUnit*BigInt(quantity):null;
    // A positive posting commission for a single unit is unambiguous. Some
    // pending postings return placeholder zeros, and multi-unit amounts lack
    // an explicit unit basis. Neither is sufficient evidence for a charge.
    const quoted=optionalMoneyCents(commission,allowsCny && commission?.currency==='CNY'?'CNY':'RUB');
    const officialFee=quantity===1&&(finance?.quantity==null||finance.quantity===1)&&quoted!==null&&quoted>0n?toRub(quoted,commission.currency):null;
    return {
      sku: typeof product.sku === 'string' || Number.isSafeInteger(product.sku) ? String(product.sku) : '',
      offerId: typeof product.offer_id === 'string' ? product.offer_id : '',
      name: typeof product.name === 'string' ? product.name : '',
      quantity,
      ...(orderSales !== null ? { orderSales } : {}),
      ...(fx ? {rubPerCny:fx.rubPerCny,fxSource:fx.fxSource} : {}),
      ...(currency==='CNY' && salesCents!==null ? nativeEvidence(salesCents,fx) : {}),
      ...(officialFee!==null?{ozonPostingCommissionRub:Number(officialFee)/100,...(commission.currency==='CNY'?{ozonPostingCommissionCny:Number(quoted)/100}:{})}:{}),
      ...(customerTotal!==null?{ozonPricing:{source:'ozon.posting.financial_data',sellerAmount:orderSales===null?null:Number(orderSales),buyerAmount:Number(toRub(customerTotal,buyerPrice.currency))/100,discountPoints:null,coInvestment:null,subsidyAmount:null},
        ...(fx?{originalPricing:{...(currency==='CNY'&&salesCents!==null?{sellerAmount:Number(salesCents)/100}:{}),...(buyerPrice.currency==='CNY'?{buyerAmount:Number(customerTotal)/100}:{})}}:{})}:{}),
    };
  }) : [];
  const ozonOrderNumber = ozonBuyerNumber(posting.order_number);
  return { postingNumber, ...(ozonOrderNumber ? {ozonOrderNumber} : {}), orderAt, orderDate: `${parts.year}-${parts.month}-${parts.day}`, orderDateSource: `${deliverySchema.toLowerCase()}.${field}`, deliverySchema, status: typeof posting.status === 'string' ? posting.status : '', ...ozonShipmentFields(posting), products };
}

function moneyCents(value, label, currency = 'RUB') {
  if (!object(value) || value.currency !== currency) {
    throw new OzonError(`${label} 币种缺失或与本笔核算币种 ${currency} 不一致。`, 'CURRENCY_ERROR');
  }
  const amount = String(value.amount ?? '').trim();
  const match = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(amount);
  if (!match || (match[3] ?? '').slice(2).replace(/0/g, '')) throw new OzonError(`${label} 金额格式或小数精度不受支持。`, 'MONEY_ERROR');
  const cents = BigInt(match[2]) * 100n + BigInt((match[3] ?? '').padEnd(2, '0').slice(0, 2) || '0');
  return match[1] === '-' ? -cents : cents;
}

function decimal(cents) {
  const negative = cents < 0n;
  const abs = negative ? -cents : cents;
  return `${negative ? '-' : ''}${abs / 100n}.${String(abs % 100n).padStart(2, '0')}`;
}

function optionalMoneyCents(value, currency = 'RUB') {
  if (!value || value.currency !== currency) return null;
  try { const cents=moneyCents(value,'Ozon',currency);return (cents < -BigInt(Number.MAX_SAFE_INTEGER)||cents>BigInt(Number.MAX_SAFE_INTEGER))?null:cents; } catch {return null;}
}

const usesAlternateCommission = record => record?.sale_commission == null && record?.commission != null;

// These accrual fields are signed line totals, including for multi-unit postings.
function accrualPriceEvidence(row, creditedBonuses, currency='RUB') {
  const result=new Map();
  if(row?.accrued_category!=='POSTING'||!Array.isArray(row.posting?.products)||!row.accrual_id)return result;
  for(const product of row.posting.products){
    const record=product?.commission;
    let seller=optionalMoneyCents(record?.sale_amount,currency);
    if (seller !== null) seller += creditedBonuses?.get(product) ?? 0n;
    if(seller===null||seller===0n||product.sku==null)continue;
    const category=seller<0n?'refund':'sale',sku=String(product.sku);
    const id='ozon:'+row.accrual_id+':'+digest(JSON.stringify([category,sku,'seller_price'])).slice(0,24);
    const fields={sellerAmount:seller,buyerAmount:optionalMoneyCents(record.sale_price,currency),discountPoints:optionalMoneyCents(record.bonus,currency),coInvestment:optionalMoneyCents(record.coinvestment,currency)};
    if (usesAlternateCommission(record) && fields.discountPoints !== null &&
        (fields.buyerAmount === null || fields.coInvestment === null ||
        fields.buyerAmount + fields.discountPoints + fields.coInvestment !== seller)) {
      fields.discountPoints = null;
    }
    const prior=result.get(id);
    result.set(id,Object.fromEntries(Object.entries(fields).map(([k,v])=>[k,v===null||prior?.[k]===null?null:(prior?.[k]??0n)+v])));
  }
  for(const [id,fields] of result){
    const subsidy=fields.discountPoints!==null&&fields.coInvestment!==null?fields.discountPoints+fields.coInvestment:null;
    result.set(id,{source:'ozon.finance.accrual.by-day',...Object.fromEntries(Object.entries({...fields,subsidyAmount:subsidy}).map(([k,v])=>[k,v===null?null:Number(v)/100]))});
  }
  return result;
}

export function ozonAccrualPrices(row) {
  if (!Array.isArray(row?.posting?.products) || !row.posting.products.some(p => usesAlternateCommission(p?.commission))) {
    return accrualPriceEvidence(row);
  }
  // Historical backfill must verify the complete posting just as a fresh sync does.
  try {
    return new Map(normalizeAccrual(row, new Map(), new Set()).filter(entry => entry.ozonPricing).map(entry => [entry.id, entry.ozonPricing]));
  } catch (error) {
    if (error instanceof OzonError) return new Map();
    throw error;
  }
}

function productSalesCents(product, currency) {
  // Current posting lists expose the seller's order unit price as Money.
  // Buyer discounts and actual finance accruals are separate amounts.
  const { price, quantity } = product ?? {};
  if (!Number.isSafeInteger(quantity) || quantity <= 0 || !object(price) || price.currency !== currency || !['RUB','CNY'].includes(currency) || typeof price.amount !== 'string' || price.amount.length > 32) return null;
  try {
    const total = moneyCents(price, '订单商品单价', currency) * BigInt(quantity);
    return total >= 0n && total <= BigInt(Number.MAX_SAFE_INTEGER) ? total : null;
  } catch {
    return null;
  }
}

export function orderProductSales(product) {
  const cents = productSalesCents(product,'RUB');
  return cents === null ? null : decimal(cents);
}

function typeLabel(typeId, types) {
  const key = identifier(typeId, '费用类型');
  const type = types.get(key);
  return { key, label: type?.description || type?.name || `未知费用类型 ${key}`, meaning: `${type?.name || ''} ${type?.description || ''}`, known: Boolean(type) };
}

// The category comes from its documented location, rather than a guessed fee percentage.
function normalizeAccrual(row, types, warnings, options = {}) {
  if (!object(row)) throw new OzonError('财务流水不是对象。', 'SCHEMA_ERROR');
  const id = identifier(row.accrual_id, '流水编号');
  const rowDate = typeof row.date === 'string' ? row.date.slice(0, 10) : '';
  parseDate(rowDate, '流水日期');
  const currency = row.total_amount?.currency === 'CNY' && cnyEnabled(options) ? 'CNY' : 'RUB';
  const native = (value,label) => moneyCents(value,label,currency);
  const total = native(row.total_amount, `流水 ${id}`);
  const fx = currency === 'CNY' ? exchangeFor(options, options.findFinanceFx?.(id)) : null;
  const category = row.accrued_category;
  if (!['POSTING', 'ITEM', 'NON_ITEM', 'CONTAINER_FEES'].includes(category)) throw new OzonError(`流水 ${id} 出现未支持的应计结构，已停止同步。`, 'SCHEMA_ERROR');
  const unit = typeof row.unit_number === 'string' ? row.unit_number : '';
  const deliverySchema = typeof row.posting?.delivery_schema === 'string' ? row.posting.delivery_schema.toUpperCase() : '';
  const postingNumber = /^\d+-\d+-\d+$/.test(unit) ? unit : category === 'POSTING' ? unit : '';
  if (category === 'POSTING' && !postingNumber) throw new OzonError(`流水 ${id} 缺少货件编号。`, 'SCHEMA_ERROR');
  if (category === 'ITEM' && /^\d+-\d+$/.test(unit)) warnings.add('部分商品费用提供两段订单编号。核算时，收单费按官方母订单号和商品 SKU 匹配唯一货件，其他费用或归属待核的流水保留原编号。');
  const components = new Map();
  const postingSales = [];
  const creditedBonuses = new Map();
  let recognized = 0;
  const add = (cents, kind, sku, rawType, stableType = rawType, quantity = null) => {
    recognized++;
    const key = JSON.stringify([kind, sku, stableType]);
    const existing = components.get(key);
    if (existing) {
      existing.cents += cents;
      const combined = existing.quantity !== null && quantity !== null ? existing.quantity + quantity : null;
      existing.quantity = Number.isSafeInteger(combined) && combined > 0 ? combined : null;
    } else components.set(key, { cents, category: kind, sku, rawType, quantity });
  };
  const fee = (value, sku, kind = 'other') => {
    if (!object(value)) throw new OzonError(`流水 ${id} 费用结构不受支持。`, 'SCHEMA_ERROR');
    const type = typeLabel(value.type_id, types);
    if (!type.known) warnings.add(`出现未知费用类型 ${type.key}；金额保留，分类需核对。`);
    const auditedKind = type.key === '72' && /Взаимозач[её]т/i.test(type.meaning) ? 'settlement' : kind;
    add(native(value.accrued, `流水 ${id} / ${type.key}`), auditedKind, sku, `${type.key}: ${type.label}`, `type_id:${type.key}`);
  };
  if (category === 'POSTING') {
    if (!object(row.posting) || !Array.isArray(row.posting.products) || !row.posting.products.length) throw new OzonError(`流水 ${id} 缺少商品明细，已停止同步。`, 'SCHEMA_ERROR');
    for (const product of row.posting.products) {
      if (!object(product)) throw new OzonError(`流水 ${id} 商品结构异常。`, 'SCHEMA_ERROR');
      const sku = identifier(product.sku, '商品 SKU');
      const quantity = Number.isSafeInteger(product.quantity) && product.quantity > 0 ? product.quantity : null;
      if (object(product.commission)) {
        if (own(product.commission, 'sale_amount') || own(product.commission, 'seller_price')) {
          // Verified against actual multi-unit accruals: sale_amount is the line total; seller_price is per unit.
          const hasSaleAmount = own(product.commission, 'sale_amount');
          if (!hasSaleAmount && quantity === null) throw new OzonError(`流水 ${id} 缺少销售总额和可靠数量，无法将单价换算为销售金额。`, 'SCHEMA_ERROR');
          const sales = hasSaleAmount
            ? native(product.commission.sale_amount, `流水 ${id} 销售金额`)
            : native(product.commission.seller_price, `流水 ${id} 销售单价`) * BigInt(quantity);
          const record = product.commission;
          let separateBonus = 0n;
          if (hasSaleAmount && usesAlternateCommission(record) && record.bonus != null) {
            const bonus = native(record.bonus, `流水 ${id} 商品补贴`);
            const buyer = optionalMoneyCents(record.sale_price,currency), coInvestment = optionalMoneyCents(record.coinvestment,currency);
            if (buyer !== null && coInvestment !== null && sales === buyer + coInvestment) separateBonus = bonus;
          }
          postingSales.push({product, sku, quantity, sales, separateBonus, source: hasSaleAmount ? 'sale_amount' : 'seller_price × quantity'});
          if (!hasSaleAmount) warnings.add(`流水 ${id} 缺少 sale_amount，已按返回的 seller_price × quantity 换算，并核对父级总额。`);
          if (sales < 0n) warnings.add('负销售金额列入退款/冲销；不能仅凭金额判断实际退货入库，不自动冲回进货成本。');
        }
        const record = product.commission;
        if (own(record, 'sale_commission') || record.commission != null) {
          const field = usesAlternateCommission(record) ? 'commission' : 'sale_commission';
          const amount = native(record[field], `流水 ${id} 佣金`);
          add(amount, 'commission', sku, field, 'sale_commission');
        }
      }
      if (own(product, 'delivery') && product.delivery !== null) {
        if (!object(product.delivery) || !Array.isArray(product.delivery.services)) throw new OzonError(`流水 ${id} 物流明细结构不受支持。`, 'SCHEMA_ERROR');
        for (const item of product.delivery.services) fee(item, sku, 'logistics');
      }
    }
  } else if (category === 'ITEM') {
    if (!object(row.item_fees) || !Array.isArray(row.item_fees.fees) || !row.item_fees.fees.length) throw new OzonError(`流水 ${id} 缺少商品费用明细。`, 'SCHEMA_ERROR');
    for (const group of row.item_fees.fees) {
      if (!object(group) || !Array.isArray(group.fees) || !group.fees.length) throw new OzonError(`流水 ${id} 商品费用结构不受支持。`, 'SCHEMA_ERROR');
      const sku = identifier(group.sku, '费用商品 SKU');
      for (const item of group.fees) fee(item, sku);
    }
  } else if (category === 'NON_ITEM') {
    fee(row.non_item_fee, '');
  } else {
    if (!object(row.container_fees) || !Array.isArray(row.container_fees.fees) || !row.container_fees.fees.length) throw new OzonError(`流水 ${id} 集装箱费用结构不受支持。`, 'SCHEMA_ERROR');
    for (const item of row.container_fees.fees) fee(item, '');
  }
  if (postingSales.length) {
    const charges = [...components.values()].reduce((sum, part) => sum + part.cents, 0n);
    const sales = postingSales.reduce((sum, line) => sum + line.sales, 0n);
    const bonuses = postingSales.reduce((sum, line) => sum + line.separateBonus, 0n);
    const bonusesReconciled = bonuses !== 0n && charges + sales + bonuses === total;
    for (const line of postingSales) {
      const credit = bonusesReconciled ? line.separateBonus : 0n;
      if (credit) creditedBonuses.set(line.product, credit);
      const proceeds = line.sales + credit;
      add(proceeds, proceeds < 0n ? 'refund' : 'sale', line.sku, credit ? 'sale_amount + bonus' : line.source, 'seller_price', line.quantity);
    }
  }
  if (!recognized) throw new OzonError(`流水 ${id} 没有可识别的金额明细。`, 'SCHEMA_ERROR');
  const classified = [...components.values()].reduce((sum, part) => sum + part.cents, 0n);
  if (classified !== total) {
    const delta = total - classified;
    add(delta, 'other', '', '未分类差额（待核对）');
    warnings.add(`流水 ${id} 有 ${decimal(delta)} ${currency} 未分类差额；已单列，需与平台核对。`);
  }
  const prices=accrualPriceEvidence(row, creditedBonuses, currency);
  const entries = [...components.entries()].filter(([, value]) => value.cents !== 0n).map(([key, part]) => {
    const entryId=`ozon:${id}:${digest(key).slice(0,24)}`, pricing=prices.get(entryId);
    let priceFields = {};
    if(pricing && pricing.sellerAmount===Number(part.cents)/100) {
      if(fx) {
        const {source,...originalPricing} = pricing;
        const normalized = Object.fromEntries(Object.entries(originalPricing).map(([key,value]) =>
          [key,value===null?null:Number(fx.convert(native({amount:value,currency},key)))/100]));
        priceFields = {originalPricing,ozonPricing:{source,...normalized}};
      } else priceFields = {ozonPricing:pricing};
    }
    return {id: entryId, date: rowDate, postingNumber, originalUnitNumber: unit, deliverySchema, sku: part.sku,
    offerId: '', name: part.sku ? `SKU ${part.sku}` : part.rawType,
    category: part.category, amount: decimal(fx ? fx.convert(part.cents) : part.cents), quantity: part.quantity,
    ...(fx ? nativeEvidence(part.cents,fx) : {}), ...priceFields,
    ...(part.quantity !== null ? { quantitySource: 'finance' } : {}), currency: 'RUB', rawType: part.rawType,
  };});
  if(fx) {
    const sum = entries.reduce((balance,entry) => balance + moneyCents(entry,'折算分项'),0n);
    const residual = fx.convert(total) - sum;
    if(residual) entries.push({id:`ozon:${id}:fx-rounding`, date:rowDate, postingNumber, originalUnitNumber:unit, deliverySchema,
      sku:'',offerId:'',name:'人民币折算尾差',category:'other',amount:decimal(residual),currency:'RUB',quantity:null,
      ...nativeEvidence(0n,fx),rawType:'人民币折算尾差',sourceField:'fxRounding'});
  }
  return entries;
}

function propagateDeliverySchemas(entries) {
  const schemas = new Map();
  for (const entry of entries) if (entry.postingNumber && entry.deliverySchema) schemas.set(entry.postingNumber, entry.deliverySchema);
  for (const entry of entries) if (entry.postingNumber && !entry.deliverySchema) entry.deliverySchema = schemas.get(entry.postingNumber) || '';
  return schemas;
}

// Replay saved, already-fetched API pages; this function does not read credentials, call the network, or write storage.
export function normalizeRawResponses(rawResponses, options = {}) {
  if (!Array.isArray(rawResponses)) throw new OzonError('原始同步记录必须是响应数组。', 'SCHEMA_ERROR');
  const types = new Map();
  for (const raw of rawResponses) if (raw?.endpoint === '/v1/finance/accrual/types') {
    const list = raw.response?.accrual_types;
    if (!Array.isArray(list) || !list.length || list.some(type => !object(type) || typeof type.name !== 'string')) throw new OzonError('原始费用字典结构不受支持。', 'SCHEMA_ERROR');
    for (const type of list) types.set(identifier(type.id, '费用类型编号'), type);
  }
  if (!types.size) throw new OzonError('本地重放缺少原始费用字典。', 'SCHEMA_ERROR');
  const warnings = new Set(), entries = [], seen = new Map();
  let sourceAccrualCount = 0, pageCount = 0;
  for (const raw of rawResponses) if (raw?.endpoint === '/v1/finance/accrual/by-day') {
    const data = raw.response;
    if (!object(data) || !Array.isArray(data.accruals) || typeof data.last_id !== 'string') throw new OzonError('原始财务分页结构不受支持。', 'SCHEMA_ERROR');
    pageCount++;
    for (const row of data.accruals) {
      sourceAccrualCount++;
      const id = identifier(row?.accrual_id, '流水编号'), fingerprint = canonical(row);
      if (seen.has(id)) {
        if (seen.get(id) !== fingerprint) throw new OzonError(`流水 ${id} 存在不同原始版本，请只选择同一次完整同步记录重放。`, 'INCONSISTENT_DATA');
        continue;
      }
      seen.set(id, fingerprint);
      const saved = raw.cnyExchangeRates && Object.hasOwn(raw.cnyExchangeRates,id) ? raw.cnyExchangeRates[id] : null;
      const context = saved ? {...options,ozonSettlementCurrency:'CNY',findFinanceFx:()=>saved} : options;
      entries.push(...normalizeAccrual(row, types, warnings, context));
    }
  }
  if (!pageCount) throw new OzonError('本地重放缺少财务分页。', 'SCHEMA_ERROR');
  propagateDeliverySchemas(entries);
  const unknownQuantity = entries.filter(entry => entry.category === 'sale' && entry.quantity === null).length;
  if (unknownQuantity) warnings.add(`${unknownQuantity} 条销售明细尚缺数量，需要补录后才计算进货成本和利润。`);
  return { entries, warnings: [...warnings], sourceAccrualCount, uniqueAccrualCount: seen.size, pageCount };
}

function parseJson(text) {
  // Ozon identifiers are int64. Preserve their textual representation before JSON number parsing.
  const safe = text.replace(/("(?:accrual_id|sku|product_id|order_id)"\s*:\s*)(-?\d{16,})(?=\s*[,}])/g, '$1"$2"');
  try { return JSON.parse(safe); } catch { throw new OzonError('Ozon 返回了无法解析的响应；未将该次同步视为成功。', 'SCHEMA_ERROR'); }
}

export class OzonClient {
  constructor({ clientId, apiKey, fetchImpl = fetch, sleepImpl = defaultSleep, minIntervalMs = 400, timeoutMs = 30_000, now = Date.now,
      ozonSellerMarket, ozonSettlementCurrency, rubPerCny, fxSource, findOrderFx, findFinanceFx }) {
    if (typeof clientId !== 'string' || !/^\d+$/.test(clientId.trim()) || typeof apiKey !== 'string' || !apiKey.trim() || /[\r\n]/.test(apiKey)) throw new OzonError('请填写有效的 Client ID 和 API Key。', 'CREDENTIALS_REQUIRED');
    this.clientId = clientId.trim(); this.apiKey = apiKey.trim(); this.fetchImpl = fetchImpl;
    this.sleep = sleepImpl; this.minIntervalMs = minIntervalMs; this.timeoutMs = timeoutMs; this.now = now;
    this.queue = Promise.resolve(); this.lastRequestAt = 0;
    Object.assign(this,{ozonSellerMarket,ozonSettlementCurrency,rubPerCny,fxSource,findOrderFx,findFinanceFx});
  }

  request(path, body) {
    const pending = this.queue.then(() => this.performRequest(path, body));
    this.queue = pending.catch(() => {});
    return pending;
  }

  safeApiDetails(data) {
    if (!object(data)) return {};
    const clean = value => {
      let result = String(value ?? '');
      for (const secret of [this.apiKey, this.clientId, encodeURIComponent(this.apiKey), encodeURIComponent(this.clientId)]) {
        if (secret) result = result.split(secret).join('[已隐藏]');
      }
      result = result.replace(/((?:api[-_ ]?key|client[-_ ]?id|authorization|token|secret)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1[已隐藏]');
      return result.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 300).trim();
    };
    const apiCode = ['string', 'number'].includes(typeof data.code) ? clean(data.code) : '';
    const apiMessage = typeof data.message === 'string' ? clean(data.message) : '';
    return { apiCode, apiMessage };
  }

  apiError(prefix, code, details = {}) {
    const suffix = [details.apiCode ? `code=${details.apiCode}` : '', details.apiMessage].filter(Boolean).join('，');
    return new OzonError(`${prefix}${suffix ? ` 平台返回：${suffix}` : ''}`, code, details);
  }

  async responseErrorDetails(response) {
    try {
      const text = await response.text();
      if (text.length > 32_768) return {};
      return this.safeApiDetails(JSON.parse(text));
    } catch { return {}; }
  }

  async performRequest(path, body) {
    if (!PATHS.has(path)) throw new OzonError('不允许调用该 Ozon 接口。', 'PATH_NOT_ALLOWED');
    for (let attempt = 0; attempt < 3; attempt++) {
      const delay = this.minIntervalMs - (this.now() - this.lastRequestAt);
      if (delay > 0) await this.sleep(delay);
      this.lastRequestAt = this.now();
      let response;
      try {
        response = await this.fetchImpl(`${BASE_URL}${path}`, {
          method: 'POST', headers: { 'Content-Type': 'application/json', 'Client-Id': this.clientId, 'Api-Key': this.apiKey },
          body: JSON.stringify(body), signal: AbortSignal.timeout(this.timeoutMs), redirect: 'error',
        });
      } catch {
        if (attempt < 2) { await this.sleep(1000 * 2 ** attempt); continue; }
        throw new OzonError('连接 Ozon 超时或网络不可用，请检查网络后重试。', 'NETWORK_ERROR');
      }
      const errorDetails = response.ok ? null : await this.responseErrorDetails(response);
      if (response.status === 401 || response.status === 403) throw this.apiError('Ozon 拒绝访问，请检查 Client ID、API Key 及财务和订单读取权限。', 'AUTH_ERROR', errorDetails);
      if (response.status === 429 || response.status >= 500) {
        const header = response.headers?.get?.('retry-after')?.trim();
        const time = this.now();
        const deadline = !header ? NaN : /^\d+$/.test(header) ? time + Number(header) * 1000 : Date.parse(header);
        if (response.status === 429 && (Number.isFinite(deadline) && deadline > time || attempt === 2)) {
          const retryAt = new Date(Math.min(Math.max(deadline > time ? deadline : time + 60_000, time + 1000), 8640000000000000)).toISOString();
          throw Object.assign(this.apiError('Ozon 请求频率受限，请在冷却结束后重试。', 'RATE_LIMIT', errorDetails), {retryAt});
        }
        if (attempt < 2) {
          const seconds = header && /^\d+$/.test(header) ? Number(header) : 2 ** (attempt + 1);
          await this.sleep(Math.min(60_000, Math.max(1000, seconds * 1000)));
          continue;
        }
        throw this.apiError(response.status === 429 ? 'Ozon 请求频率受限，已停止同步，请稍后重试。' : 'Ozon 服务暂时不可用，已停止同步。', response.status === 429 ? 'RATE_LIMIT' : 'SERVER_ERROR', errorDetails);
      }
      if (!response.ok) throw this.apiError(`Ozon 请求失败（HTTP ${response.status}）；请核对权限和同步日期。`, 'HTTP_ERROR', errorDetails);
      let data;
      try { data = parseJson(await response.text()); } catch (error) {
        if (error instanceof OzonError) throw error;
        throw new OzonError('读取 Ozon 响应失败，未保存不完整数据。', 'NETWORK_ERROR');
      }
      if (!object(data) || (own(data, 'code') && data.code !== 0 && data.code !== '0')) throw this.apiError('Ozon 返回了业务错误，未将该次同步视为成功。', 'API_ERROR', this.safeApiDetails(data));
      return data;
    }
  }

  async getTypes() {
    const data = await this.request('/v1/finance/accrual/types', {});
    if (!Array.isArray(data.accrual_types) || !data.accrual_types.length || data.accrual_types.some(item => !object(item) || !own(item, 'id') || typeof item.name !== 'string')) throw new OzonError('Ozon 费用字典结构不受支持，已停止同步。', 'SCHEMA_ERROR');
    const types = new Map(data.accrual_types.map(item => [identifier(item.id, '费用类型编号'), item]));
    return { types, data };
  }

  async fetchFundsEvidence({from, to, onProgress = () => {}}) {
    const start = parseDate(from, '开始日期'), end = parseDate(to, '结束日期');
    const today = new Date(this.now()).toLocaleDateString('sv-SE', {timeZone:'Europe/Moscow'});
    const days = (end - start) / DAY_MS + 1;
    if (days < 1 || days > 365 || to > today) throw new OzonError('Ozon 资金查询支持截至今日的 1–365 天。', 'INVALID_DATE');
    const source = 'Ozon 余额报告 · total.payments', scopeId = 'ozon:' + digest(this.clientId);
    const withdrawals = [], coverage = [];
    for (let index = 0; index < days; index++) {
      const date = new Date(start + index * DAY_MS).toISOString().slice(0, 10);
      await onProgress({stage:'finance', current:index+1, total:days, message:'读取 Ozon 平台支付 ' + date});
      // The report supplies period totals. Query one day so every transfer total
      // has an exact platform accounting day, even in overlapping manual syncs.
      const data = await this.request('/v1/finance/balance', {date_from:date, date_to:date});
      const payments = data.total?.payments, currencies = new Set();
      if (!Array.isArray(payments) || !payments.length) throw new OzonError('Ozon 余额报告缺少明确的支付金额。', 'SCHEMA_ERROR');
      for (const item of payments) {
        const currency = item?.currency_code;
        if (!/^[A-Z]{3}$/.test(currency || '') || currencies.has(currency) || !/^-?\d+(?:\.\d{1,2})?$/.test(String(item?.value))) throw new OzonError('Ozon 支付金额或结算币种无法核实。','SCHEMA_ERROR');
        currencies.add(currency);
        const amount = -Number(item.value);
        if (!Number.isSafeInteger(Math.round(amount * 100)) || amount < 0) throw new OzonError('Ozon 支付项含反向金额，需核实转回记录。', 'MONEY_ERROR');
        if (amount > 0) withdrawals.push({id:scopeId+':'+date+':'+currency, date, amount, currency, source, scopeId});
      }
      coverage.push({from:date, to:date, source, scopeId});
    }
    return {scopeId, withdrawals, coverage, balance:null, observedAt:new Date(this.now()).toISOString()};
  }

  async testConnection() {
    const { types } = await this.getTypes();
    return { ok: true, typeCount: types.size, message: '财务读取连接成功。订单详情权限将在同步时检查。' };
  }

  async fetchOrderDates({ from, to, onProgress = () => {} }) {
    const windows = orderDateWindows(from, to);
    const orders = new Map(), warnings = new Set(), rawResponses = [], segments = [];
    const endpoints = [{ deliverySchema: 'FBO', path: '/v3/posting/fbo/list' }, { deliverySchema: 'FBS', path: '/v4/posting/fbs/list' }];
    const blockedSchemas = new Map();
    const totalSegments = windows.length * endpoints.length;
    let completedSegments = 0, usingReceiptTime = false, retryAt = null;
    for (const window of windows) for (const { deliverySchema, path } of endpoints) {
      const segment = { from: window.from, to: window.to, deliverySchema, complete: false, pages: 0, count: 0 };
      segments.push(segment);
      if (retryAt || blockedSchemas.has(deliverySchema)) {
        segment.errorCode = retryAt ? 'RATE_LIMIT' : blockedSchemas.get(deliverySchema);
        segment.skipped = true; completedSegments++; continue;
      }
      let cursor = '';
      const cursors = new Set(), pageFingerprints = new Set();
      const segmentPostings = new Set();
      let invalidDates = 0;
      try {
        for (let page = 1; page <= 1000; page++) {
          await onProgress({ stage: 'orderDates', deliverySchema, from: window.from, to: window.to, page, current: completedSegments, total: totalSegments, orderCount: orders.size, message: `读取 ${deliverySchema} 下单时间 ${window.from} 至 ${window.to}，第 ${page} 页` });
          const data = await this.request(path, { cursor, filter: { since: window.since, to: window.until }, limit: 100, sort_dir: 'asc', with: { analytics_data: false, financial_data: true } });
          segment.pages++;
          rawResponses.push({ endpoint: path, from: window.from, to: window.to, page, response: data });
          if (!Array.isArray(data.postings) || typeof data.has_next !== 'boolean' || typeof data.cursor !== 'string') throw new OzonError('订单分页结构不受支持，未将本时间段视为完整。', 'SCHEMA_ERROR');
          const pageFingerprint = data.postings.length ? digest(canonical(data.postings.map(posting => posting?.posting_number).sort())) : '';
          if (pageFingerprint && pageFingerprints.has(pageFingerprint)) throw new OzonError('订单接口重复返回同一页面，已停止本时间段以防漏单。', 'PAGINATION_ERROR');
          if (pageFingerprint) pageFingerprints.add(pageFingerprint);
          for (const posting of data.postings) {
            let normalized;
            try { normalized = normalizeOrderDate(posting, deliverySchema, this); } catch (error) {
              if (error instanceof OzonError && ['ORDER_DATE_MISSING', 'INVALID_DATE'].includes(error.code)) { invalidDates++; continue; }
              throw error;
            }
            usingReceiptTime ||= normalized.orderDateSource === 'fbs.in_process_at';
            const existing = orders.get(normalized.postingNumber);
            if (existing && (existing.orderAt !== normalized.orderAt || existing.orderDateSource !== normalized.orderDateSource || existing.deliverySchema !== normalized.deliverySchema)) throw new OzonError(`货件 ${normalized.postingNumber} 的下单时间在同步中发生冲突，请重新读取。`, 'INCONSISTENT_DATA');
            orders.set(normalized.postingNumber, mergeOzonOrderIdentity(existing, normalized));
            segmentPostings.add(normalized.postingNumber);
            segment.count = segmentPostings.size;
          }
          if (!data.has_next) {
            segment.complete = invalidDates === 0;
            if (invalidDates) {
              segment.errorCode = 'ORDER_DATE_MISSING'; segment.missingDateCount = invalidDates;
              warnings.add(`${deliverySchema} ${window.from} 至 ${window.to} 有 ${invalidDates} 条货件缺少有效下单时间，覆盖尚不完整。`);
            }
            break;
          }
          if (!data.cursor || cursors.has(data.cursor) || page === 1000) throw new OzonError('订单分页未正常结束，已保留读取结果并将该段标记为未完成。', 'PAGINATION_ERROR');
          cursors.add(data.cursor); cursor = data.cursor;
        }
      } catch (error) {
        segment.errorCode = error instanceof OzonError ? error.code : 'READ_ERROR';
        if (segment.errorCode === 'RATE_LIMIT') retryAt = error.retryAt || null;
        warnings.add(`${deliverySchema} ${window.from} 至 ${window.to} 下单时间读取未完成（${segment.errorCode}），已读取数据仅为部分结果。`);
        if (['AUTH_ERROR', 'RATE_LIMIT', 'NETWORK_ERROR', 'SERVER_ERROR'].includes(segment.errorCode)) blockedSchemas.set(deliverySchema, segment.errorCode);
      }
      completedSegments++;
    }
    if (usingReceiptTime) warnings.add('FBS 的 in_process_at 是平台接收/进入处理时间，并非独立的买家创建时间；已按来源标注。');
    const complete = segments.every(segment => segment.complete);
    await onProgress({ stage: complete ? 'orderDatesComplete' : 'orderDatesPartial', current: totalSegments, total: totalSegments, orderCount: orders.size, message: complete ? '所选范围下单时间读取完成' : '下单时间仅部分读取完成，请查看覆盖提示' });
    return { orders: [...orders.values()], complete, warnings: [...warnings], coverage: { from, to, timeZone: 'Europe/Moscow', segments }, rawResponses, ...(retryAt ? {retryAt} : {}) };
  }

  async syncRange({ from, to, onProgress = () => {} }) {
    const days = datesInRange(from, to);
    const { types, data: typeData } = await this.getTypes();
    const warnings = new Set();
    const entries = [];
    const rawResponses = [{ endpoint: '/v1/finance/accrual/types', response: typeData }];
    const seen = new Map();
    const schemas = new Map();
    for (const [dayIndex, date] of days.entries()) {
      let lastId = '', cursorAt = 0;
      const cursors = new Set();
      for (let page = 1; page <= 200; page++) {
        if (lastId && this.now() - cursorAt >= 15 * 60_000) throw new OzonError('Ozon 分页游标已过期；请重新同步该日期。', 'CURSOR_EXPIRED');
        await onProgress({ stage: 'finance', date, page, completedDays: dayIndex, totalDays: days.length, current: dayIndex, total: days.length, message: `读取 ${date}，第 ${page} 页` });
        const data = await this.request('/v1/finance/accrual/by-day', { date, last_id: lastId });
        if (!Array.isArray(data.accruals) || typeof data.last_id !== 'string') throw new OzonError('Ozon 财务分页结构不受支持，已停止同步；没有将缺失明细当作空账。', 'SCHEMA_ERROR');
        const snapshot = {endpoint:'/v1/finance/accrual/by-day',date,page,response:data};
        rawResponses.push(snapshot);
        for (const row of data.accruals) {
          const id = identifier(row?.accrual_id, '流水编号');
          const fingerprint = canonical(row);
          if (seen.has(id)) {
            if (seen.get(id) !== fingerprint) throw new OzonError(`流水 ${id} 在本次同步中出现不同版本，请重新同步。`, 'INCONSISTENT_DATA');
            continue;
          }
          seen.set(id, fingerprint);
          const parts = normalizeAccrual(row, types, warnings, this);
          entries.push(...parts);
          if(row.total_amount?.currency==='CNY'){
            const fx = parts[0] ?? exchangeFor(this,this.findFinanceFx?.(id));
            (snapshot.cnyExchangeRates ??= Object.create(null))[id] = {rubPerCny:fx.rubPerCny,fxSource:fx.fxSource};
          }
          if (row.accrued_category === 'POSTING' && row.unit_number && row.posting?.delivery_schema) schemas.set(String(row.unit_number), String(row.posting.delivery_schema).toUpperCase());
        }
        if (!data.last_id) break;
        if (cursors.has(data.last_id) || page === 200) throw new OzonError('Ozon 分页未正常结束，已停止同步以防漏账。', 'PAGINATION_ERROR');
        cursors.add(data.last_id); lastId = data.last_id; cursorAt = this.now();
      }
    }
    propagateDeliverySchemas(entries);
    await this.enrichPostings(entries, schemas, rawResponses, warnings, onProgress);
    await this.enrichProducts(entries, rawResponses, warnings, onProgress);
    const unknownQuantity = entries.filter(entry => entry.category === 'sale' && entry.quantity === null).length;
    if (unknownQuantity) warnings.add(`${unknownQuantity} 条销售明细尚缺数量，需要补录后才计算进货成本和利润。`);
    await onProgress({ stage: 'complete', completedDays: days.length, totalDays: days.length, current: days.length, total: days.length, message: '财务流水读取完成' });
    return { entries, rawResponses, warnings: [...warnings] };
  }

  async enrichProducts(entries, rawResponses = [], warnings = new Set(), onProgress = () => {}) {
    const warn = message => Array.isArray(warnings) ? warnings.push(message) : warnings.add(message);
    const skus = [...new Set(entries.map(entry => entry.sku).filter(value => typeof value === 'string' && /^\d+$/.test(value)))];
    const products = new Map();
    const conflicts = new Set();
    const batchSize = 500; // Conservative local request cap; the current live response was verified with 60 unique SKUs.
    for (let offset = 0; offset < skus.length; offset += batchSize) {
      const batch = skus.slice(offset, offset + batchSize);
      const requested = new Set(batch);
      await onProgress({ stage: 'products', current: offset, total: skus.length, message: `补全商品名称与货号 ${offset}/${skus.length}` });
      try {
        const data = await this.request('/v3/product/info/list', { sku: batch });
        rawResponses.push({ endpoint: '/v3/product/info/list', skuCount: batch.length, response: data });
        if (!Array.isArray(data.items) || data.items.some(item => !object(item))) throw new OzonError('商品信息结构不受支持。', 'SCHEMA_ERROR');
        const batchProducts = new Map();
        for (const item of data.items) {
          const skuValues = [item.sku, ...(Array.isArray(item.sources) ? item.sources.map(source => source?.sku) : [])];
          const aliases = [...new Set(skuValues.filter(value => (typeof value === 'string' && /^\d+$/.test(value)) || (typeof value === 'number' && Number.isSafeInteger(value) && value > 0)).map(String))];
          const metadata = { name: typeof item.name === 'string' ? item.name.trim() : '', offerId: typeof item.offer_id === 'string' ? item.offer_id.trim() : '' };
          if (!metadata.name && !metadata.offerId) continue;
          for (const sku of aliases) {
            if (!requested.has(sku)) continue;
            const previous = batchProducts.get(sku);
            if (previous && (previous.name !== metadata.name || previous.offerId !== metadata.offerId)) {
              conflicts.add(sku);
              continue;
            }
            batchProducts.set(sku, metadata);
          }
        }
        for (const [sku, metadata] of batchProducts) if (!conflicts.has(sku)) products.set(sku, metadata);
      } catch (error) {
        warn(`商品名称与货号批量读取未完成（${error instanceof OzonError ? error.code : 'READ_ERROR'}），已保留财务金额、数量和原有商品信息。`);
        if (error instanceof OzonError && ['AUTH_ERROR', 'RATE_LIMIT', 'NETWORK_ERROR', 'SERVER_ERROR'].includes(error.code)) break;
      }
    }
    let updatedEntries = 0;
    for (const entry of entries) {
      const metadata = products.get(entry.sku);
      if (!metadata || conflicts.has(entry.sku)) continue;
      if (metadata.name) entry.name = metadata.name;
      if (metadata.offerId) entry.offerId = metadata.offerId;
      updatedEntries++;
    }
    if (conflicts.size) warn(`${conflicts.size} 个 SKU 返回相互冲突的商品信息，已保留原值，请核对商品映射。`);
    const missing = skus.filter(sku => !products.get(sku)?.name || !products.get(sku)?.offerId || conflicts.has(sku)).length;
    if (missing) warn(`${missing} 个 SKU 未取得完整名称或商家货号，财务金额和数量不受影响，可稍后重新补全。`);
    return { requested: skus.length, matched: products.size, updatedEntries, missing };
  }

  async enrichPostings(entries, schemas, rawResponses, warnings, onProgress) {
    const sales = new Map();
    for (const entry of entries) if (entry.category === 'sale' && entry.postingNumber) {
      const group = sales.get(entry.postingNumber) ?? []; group.push(entry); sales.set(entry.postingNumber, group);
    }
    for (const [postingNumber, group] of sales) if (group.every(entry => entry.quantity !== null)) sales.delete(postingNumber);
    for (const [index, [postingNumber, group]] of [...sales].entries()) {
      const schema = schemas.get(postingNumber);
      const path = schema === 'FBO' ? '/v2/posting/fbo/get' : ['FBS', 'RFBS', 'REALFBS'].includes(schema) ? '/v3/posting/fbs/get' : null;
      if (!path) { warnings.add(`货件 ${postingNumber} 履约模式未识别，数量需补录。`); continue; }
      await onProgress({ stage: 'postings', current: index, total: sales.size, message: `补全订单商品 ${index + 1}/${sales.size}` });
      try {
        const data = await this.request(path, { posting_number: postingNumber, with: { analytics_data: false, financial_data: false } });
        rawResponses.push({ endpoint: path, postingNumber, response: data });
        if (!object(data.result) || data.result.posting_number !== postingNumber || !Array.isArray(data.result.products)) throw new OzonError('订单详情结构不受支持。', 'SCHEMA_ERROR');
        for (const sale of group) {
          const matches = data.result.products.filter(product => String(product.sku) === sale.sku);
          const sameSkuSales = group.filter(entry => entry.sku === sale.sku);
          if (matches.length !== 1) continue;
          const product = matches[0];
          for (const entry of entries) if (entry.postingNumber === postingNumber && entry.sku === sale.sku) {
            if (typeof product.name === 'string') entry.name = product.name;
            if (typeof product.offer_id === 'string') entry.offerId = product.offer_id;
          }
          if (sale.quantity === null && sameSkuSales.length === 1 && Number.isSafeInteger(product.quantity) && product.quantity > 0) {
            sale.quantity = product.quantity;
            sale.quantitySource = 'posting';
          }
        }
      } catch (error) {
        warnings.add(`货件 ${postingNumber} 的商品详情未读取成功，保留财务金额，数量需补录（${error instanceof OzonError ? error.code : 'READ_ERROR'}）。`);
        if (error instanceof OzonError && ['AUTH_ERROR', 'RATE_LIMIT'].includes(error.code)) {
          warnings.add('订单详情读取因权限或限流停止，其余订单数量需补录或重新同步。');
          break;
        }
      }
    }
  }
}
