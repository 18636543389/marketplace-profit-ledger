import {xlsxRecords} from './cost-import.mjs';

const fields=new Map(Object.entries({
  'ID бизнес-аккаунта':'businessId','Модели работы':'model','ID магазинов':'partnerId',
  'Дата транзакции':'transactionDate','ID транзакции':'transactionId','Номер заказа или отгрузки':'orderId',
  'Дата создания заказа':'orderCreationDate','Тип заказа':'orderType','Ваш SKU':'shopSku',
  'Название товара (к начислению) или услуги (к удержанию)':'offerOrServiceName','Количество':'count',
  'Сумма транзакции, ¥':'transactionSum','Сумма транзакции в валюте покупателя':'buyerAmount','Валюта покупателя':'buyerCurrency',
  'Тип транзакции':'transactionType','Источник транзакции':'transactionSource','Статус':'paymentStatus',
  'Дата платежного поручения':'bankOrderDate','Номер платежного поручения':'bankOrderId',
  'Сумма платежного поручения или удерживаемая за услуги сумма, ¥':'bankSum',
  '企业帐户 ID':'businessId','运营模式':'model','商店 ID':'partnerId','交易日期':'transactionDate',
  '交易 ID':'transactionId','订单或装运编号':'orderId','订单创建日期':'orderCreationDate',
  '订单类型':'orderType','你的SKU':'shopSku','产品（收费）或服务（持有）名称':'offerOrServiceName','数量':'count',
  '交易金额, ¥':'transactionSum','以买家货币计价的交易金额':'buyerAmount','买家货币':'buyerCurrency',
  '交易类型':'transactionType','交易来源':'transactionSource','状态':'paymentStatus','付款订单日期':'bankOrderDate',
  '付款订单号':'bankOrderId','付款订单金额或预扣服务费金额, ¥':'bankSum',
}));
const clean=value=>String(value??'').replace(/\s+/gu,' ').trim();
const error=message=>Object.assign(new Error('Yandex 跨境付款工作表'+message),{code:'REPORT_FORMAT_ERROR'});
const identifiers=new Set(['businessId','partnerId','orderId','bankOrderId','transactionId']);
const amounts=new Set(['transactionSum','buyerAmount','bankSum']);

function numericCell(value,field) {
  const match=/^([+-]?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(value);
  if(!match||value.length>100||Math.abs(Number(match[4]||0))>30)throw error('的 '+field+' 数值精度无效。');
  const places=(match[3]?.length||0)-Number(match[4]||0),digits=BigInt(match[2]+(match[3]||''));
  const denominator=10n**BigInt(Math.max(0,places)),scale=amounts.has(field)?100n:1n;
  const numerator=scale*digits*10n**BigInt(Math.max(0,-places));
  if(numerator%denominator!==0n || numerator/denominator>BigInt(Number.MAX_SAFE_INTEGER) || scale===1n && match[1]==='-')throw error('的 '+field+' 不是可核对的精确数值。');
  const units=numerator/denominator;
  if(scale===1n)return String(units);
  return (match[1]==='-'?'-':'')+String(units/100n)+'.'+String(units%100n).padStart(2,'0');
}

export function readYandexCnyPaymentSheet(file) {
  const options={maxFile:40*1024*1024,maxXml:100*1024*1024,maxRows:300000};
  let records;
  try{({records}=xlsxRecords(file,{...options,sheetName:'Отчёт о платежах'}));}
  catch(e){
    if(e.message!=='Excel 中缺少指定工作表。')throw e;
    ({records}=xlsxRecords(file,{...options,sheetName:'付款报告'}));
  }
  const headerIndex=records.findIndex(({cells})=>cells.some(cell=>fields.get(clean(cell?.value))==='businessId'));
  if(headerIndex<0)throw error('缺少商家、店铺和交易表头。');
  const columns=new Map();
  records[headerIndex].cells.forEach((cell,index)=>{
    const field=fields.get(clean(cell?.value));
    if(!field)return;
    if(columns.has(field))throw error('出现重复字段 '+field+'。');
    columns.set(field,index);
  });
  for(const field of ['businessId','model','partnerId','transactionDate','transactionId','orderId','transactionSum','transactionType','transactionSource','paymentStatus','bankOrderDate','bankOrderId','bankSum']){
    if(!columns.has(field))throw error('缺少已核实的字段 '+field+'。');
  }
  return records.slice(headerIndex+1).map(({cells,row:rowNumber})=>{
    const result={transactionSumCurrency:'CNY',bankSumCurrency:'CNY'};
    for(const [field,index] of columns){
      const cell=cells[index];
      if(cell?.issue)throw error('第 '+rowNumber+' 行 '+field+' 不是可直接读取的值。');
      const value=clean(cell?.value);
      if(!value)continue;
      if(cell.type==='n' && (identifiers.has(field)||amounts.has(field)))result[field]=numericCell(value,field);
      else result[field]=field==='count'?Number(value):value;
    }
    if(!result.businessId||!result.transactionDate)throw error('第 '+rowNumber+' 行缺少业务归属或交易日期。');
    return result;
  });
}
