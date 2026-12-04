import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { xlsxRecords, zipFiles } from './cost-import.mjs';
import { wbSettlementComponents } from './wb.mjs';

const fieldTitles = {
  sequence: '№',
  nmId: 'Код номенклатуры',
  vendorCode: 'Артикул поставщика',
  document: 'Тип документа',
  operation: 'Обоснование для оплаты',
  orderDate: 'Дата заказа покупателем',
  saleDate: 'Дата продажи',
  quantity: 'Кол-во',
  reason: 'Виды доставок, штрафов и корректировок ВВ',
  srid: 'Srid',
  retailAmount: 'Вайлдберриз реализовал Товар (Пр)',
  forPay: 'К перечислению Продавцу за реализованный Товар',
  vw: 'Вознаграждение Вайлдберриз (ВВ), без НДС',
  vwNds: 'НДС с Вознаграждения Вайлдберриз',
  acquiringFee: 'Компенсация платёжных услуг/Комиссия за интеграцию платёжных сервисов',
  deliveryService: 'Услуги по доставке товара покупателю',
  paidStorage: 'Хранение',
  paidAcceptance: 'Услуга по обработке Товара',
  penalty: 'Общая сумма штрафов',
  additionalPayment: 'Корректировка Вознаграждения Вайлдберриз (ВВ)',
  deduction: 'Удержания',
  cashbackAmount: 'Сумма баллов, удержанных по программе лояльности',
  cashbackCommissionChange: 'Стоимость участия в программе лояльности',
  cashbackDiscount: 'Компенсация скидки по программе лояльности',
  rebillLogisticCost: 'Возмещение издержек по перемещению и операционной обработке товара',
  paymentSchedule: 'Разовое изменение срока перечисления денежных средств',
};
const amountFields = Object.keys(fieldTitles).slice(Object.keys(fieldTitles).indexOf('retailAmount'));
const chineseTitles = {
  sequence:'编号',nmId:'WB商品编号',vendorCode:'卖家商品编号',document:'文档类型',operation:'付款依据',orderDate:'买家下单日期',
  saleDate:'销售日期',quantity:'数量',reason:'物流、罚款及WB佣金调整类型',srid:'Srid',retailAmount:'WB销售商品',
  forPay:'支付给卖家的已售商品金额',vw:'WB佣金（不含增值税）',vwNds:'WB佣金增值税',acquiringFee:'支付服务补偿/支付服务集成佣金',
  deliveryService:'向买家交付货物的服务',paidStorage:'仓储',paidAcceptance:'入库验收操作',penalty:'罚款总额',
  additionalPayment:'WB佣金调整',deduction:'扣款',cashbackAmount:'已扣除的忠诚度积分金额',cashbackCommissionChange:'忠诚度计划参与费用',
  cashbackDiscount:'忠诚度计划折扣补偿',rebillLogisticCost:'运输/仓储费用补偿',paymentSchedule:'一次性结算周期变更',
};
const chineseWeeklyAliases = {
  reason:'配送类型、罚款及Wildberries佣金调整类型',
  paidAcceptance:'商品处理服务',
  cashbackAmount:'忠诚度计划中扣除的积分总额',
};
const accountingTerm=value=>value==='销售'?'Продажа':value==='退货'?'Возврат':value;
const rub = n => `${n < 0n ? '-' : ''}${(n < 0n ? -n : n) / 100n}.${String((n < 0n ? -n : n) % 100n).padStart(2, '0')}`;
const reportNumber = name => /№\s*(\d{1,20})/u.exec(name)?.[1] || null;
const titleKey = s => (s || '').trim().replace(/\s+/gu, ' ').toLowerCase();
const fail = message => Object.assign(new Error(message), {status: 400});

// Older archives stored the buyer's redeemed points as an extra settlement.
// Remove just that derived component; retain source values, hashes and timestamps.
export function correctWbLoyaltyArchives(store){
  const records=store.wbFinanceReports();
  if(!records.length)return 0;
  const affected=store.db.prepare("SELECT 1 FROM settings WHERE key=? AND json_type(value,'$.summary.byField.cashbackDiscount') IS NOT NULL");
  const cents=s=>BigInt(s.replace('.',''));
  let changed=0;
  for(const record of records){
    const key='wbFinanceReport:'+record.reportId;
    if(!affected.get(key))continue;
    const report=store.get(key);
    let removed=0n;
    for(const row of report.rows){
      const credit=row.components.filter(part=>part.field==='cashbackDiscount');
      if(!credit.length)continue;
      const difference=credit.reduce((sum,part)=>sum+cents(part.amountRub),0n);
      row.components=row.components.filter(part=>part.field!=='cashbackDiscount');
      row.amountRub=rub(cents(row.amountRub)-difference);
      removed+=difference;
    }
    if(removed!==cents(report.summary.byField.cashbackDiscount))throw new Error('WB 归档的忠诚折扣补偿分项与汇总不一致。');
    delete report.summary.byField.cashbackDiscount;
    report.summary.netRub=rub(cents(report.summary.netRub)-removed);
    record.netRub=report.summary.netRub;
    store.set(key,report);changed++;
  }
  if(changed)store.set('wbFinanceReportIndex',records);
  return changed;
}

function reportDate(cell, date1904) {
  const value = cell?.value?.trim();
  if (!value) return null;
  if (cell.type === 'n' && /^\d{1,7}(?:\.0+)?$/.test(value)) {
    const serial = Number(value);
    if (serial > 2957000 || (!date1904 && serial === 60)) throw fail('Excel 日期无效。');
    const epoch = date1904 ? Date.UTC(1904,0,1) : Date.UTC(1899,11,31);
    return new Date(epoch + (serial - (!date1904 && serial > 60 ? 1 : 0)) * 86400000).toISOString().slice(0,10);
  }
  const iso = value.replace(/^(\d{2})\.(\d{2})\.(\d{4})$/, '$3-$2-$1');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso) || !Number.isFinite(Date.parse(iso)) || new Date(iso).toISOString().slice(0,10) !== iso) throw fail('Excel 日期无效。');
  return iso;
}

export function parseWbFinanceFile(bytes, { filename = '' } = {}) {
  if (!/\.(xlsx|zip)$/i.test(filename) || !Buffer.isBuffer(bytes) && !(bytes instanceof Uint8Array)) throw fail('请上传 WB 的 .xlsx 周报明细或含一份明细的 .zip。');
  const source = Buffer.from(bytes);
  let workbook = source, workbookName = basename(filename);
  if (/\.zip$/i.test(filename)) {
    const {files} = zipFiles(source);
    const candidates = [...files].filter(([name]) => !name.endsWith('/'));
    if (candidates.length !== 1 || !/\.xlsx$/i.test(candidates[0][0])) throw fail('WB 压缩包中必须仅有一份 XLSX 周报明细。');
    [workbookName, workbook] = candidates[0];
  }
  const { records, date1904 } = xlsxRecords(workbook,{maxColumns:256,singleSheet:true});
  if (records.length < 2) throw fail('WB 周报需包含表头和明细。');
  const header = records[0].cells.map(c => titleKey(c.value));
  const indices = {};
  const chinese=header.includes('编号');
  for (const [key, label] of Object.entries(chinese?chineseTitles:fieldTitles)) {
    const names=[titleKey(label)];
    if(chinese&&chineseWeeklyAliases[key])names.push(titleKey(chineseWeeklyAliases[key]));
    const matches=header.flatMap((title,index)=>names.includes(title)?[index]:[]);
    if (matches.length!==1) throw fail('WB 周报表头缺失或重复，请检查列 '+label+'。');
    indices[key] = matches[0];
  }
  const currencyColumn = header.findIndex(label=>['валюта','币种','货币'].includes(label));
  let currency=null;
  const sha256 = createHash('sha256').update(source).digest('hex');
  const workbookSha256 = createHash('sha256').update(workbook).digest('hex');
  const warnings = new Set(), rows = [], totals = new Map(), sequences = new Set();
  let net = 0n, saleDateFrom = null, saleDateTo = null, saleQuantity = 0;
  for (const record of records.slice(1)) {
    try {
      const get = key => record.cells[indices[key]]?.value?.trim() || '';
      for (const index of [...Object.values(indices),currencyColumn]) {
        if (record.cells[index]?.issue) throw fail(record.cells[index].issue);
      }
      if (currencyColumn >= 0) {
        const code=record.cells[currencyColumn]?.value?.trim().toUpperCase();
        if(!['CNY','RUB'].includes(code) || currency && currency!==code)throw fail('文件含空白、混合或不支持的币种。');
        currency=code;
      }
      const sequence = get('sequence');
      if (!/^[1-9]\d{0,13}$/.test(sequence) || sequences.has(sequence)) throw fail('周报编号列（№）无效或存在重复行号。');
      sequences.add(sequence);
      const amounts = Object.fromEntries(amountFields.map(key => [key,get(key)]));
      for (const [key, value] of Object.entries(amounts)) {
        if (!/^[+-]?\d{1,14}(?:\.\d{1,64})?$/.test(value)) throw fail('金额缺失或格式异常：'+fieldTitles[key]);
      }
      const sku = get('nmId'), order = get('srid'), operation = get('operation'), reason = get('reason');
      const quantity = get('quantity');
      if (quantity && (!/^\d+$/.test(quantity) || !Number.isSafeInteger(Number(quantity)))) throw fail('数量格式无效。');
      const {components: parts,isSale} = wbSettlementComponents({ ...amounts, docTypeName:accountingTerm(get('document')),
        sellerOperName:accountingTerm(operation), bonusTypeName:reason, nmId:Number(sku), quantity:Number(quantity) },warnings);
      let amount = 0n;
      const components = parts.map(part => {
        const cents = BigInt(part.amount.replace('.', ''));
        amount += cents;
        totals.set(part.sourceField,(totals.get(part.sourceField) || 0n) + cents);
        return {field:part.sourceField,label:part.rawType,amountRub:part.amount};
      });
      const date = reportDate(record.cells[indices.saleDate],date1904);
      if (date && (!saleDateFrom || date < saleDateFrom)) saleDateFrom = date;
      if (date && (!saleDateTo || date > saleDateTo)) saleDateTo = date;
      if (isSale && Number.isSafeInteger(Number(quantity))) saleQuantity += Number(quantity);
      net += amount;
      rows.push({id:`${workbookSha256}:${sequence}`,row:record.row,sequence,date,orderDate:reportDate(record.cells[indices.orderDate],date1904),
        sku,offerId:get('vendorCode'),order,operation,reason,document:get('document'),quantity:quantity===''?null:Number(quantity),amountRub:rub(amount),components,rawAmounts:amounts});
    } catch (err) {
      throw fail(`WB 周报第 ${record.row} 行：${err.message}`);
    }
  }
  return { filename:basename(filename),workbookName:basename(workbookName),reportId:reportNumber(workbookName) || reportNumber(filename),
    sha256,workbookSha256,dateFrom:null,dateTo:null,saleDateFrom,saleDateTo,currency,currencyVerified:currency!==null,
    rows,summary:{rowCount:rows.length,netRub:rub(net),saleQuantity,
      byField:Object.fromEntries([...totals].map(([field,value]) => [field,rub(value)]))},warnings:[...warnings] };
}
