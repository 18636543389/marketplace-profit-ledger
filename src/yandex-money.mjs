export function yandexCurrency(code) {
  const normalized = String(code ?? '').trim().toUpperCase();
  if (['RUR','RUB','₽'].includes(normalized)) return 'RUB';
  if (['CNY','RMB','元','CN¥'].includes(normalized)) return 'CNY';
  return null;
}

// Foreign-contract reports can expose only the buyer-side column. Its unit
// is explicit and applies to buyerAmount alone, never to a bank document.
export function yandexTransactionAmount(row, businessCurrency) {
  const field=row.transactionSum==null||row.transactionSum===''?'transactionAmount':'transactionSum';
  const hasContractAmount=row[field]!==undefined && row[field]!==null && row[field]!=='';
  if (!hasContractAmount && row.buyerCurrency && row.buyerAmount!==undefined && row.buyerAmount!==null && row.buyerAmount!=='') {
    const currency=yandexCurrency(row.buyerCurrency);
    if (!currency) throw Object.assign(new Error('Yandex 买家交易币种未受支持。'),{code:'CURRENCY_ERROR'});
    return {value:row.buyerAmount,currency,field:'buyerAmount'};
  }
  if(!hasContractAmount && businessCurrency==='CNY')return {value:null,currency:null,field:null};
  return {value:row[field],currency:yandexReportCurrency(row,field,businessCurrency),field};
}

export function yandexRubCents(amount, currency, rate) {
  if (currency === 'RUB') return amount;
  if (currency !== 'CNY') throw Object.assign(new Error('Yandex 金额未标明支持的币种。'), {code:'CURRENCY_ERROR'});
  const fx = Number(rate ?? 10);
  if (!Number.isFinite(fx) || fx <= 0 || fx > 100000) throw new Error('Yandex 店铺人民币核算汇率无效。');
  const [digits, power] = String(fx).split('e');
  const places = (digits.split('.')[1]?.length || 0) - Number(power || 0);
  const denominator = 10n ** BigInt(Math.max(0, places));
  const magnitude = (amount < 0n ? -amount : amount) * BigInt(digits.replace('.', '')) * 10n ** BigInt(Math.max(0,-places));
  const rounded = (2n * magnitude + denominator) / (2n * denominator);
  if (rounded > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Yandex 折算金额超出核算范围。');
  return amount < 0n ? -rounded : rounded;
}

export function yandexReportCurrency(row, field, businessCurrency) {
  const explicit = row[field + 'CurrencyId'] ?? row[field + 'Currency'] ?? row.currencyId ?? row.currency;
  if (explicit != null && explicit !== '') {
    const currency = yandexCurrency(explicit);
    if (currency) return currency;
    throw Object.assign(new Error('Yandex 报告字段 ' + field + ' 使用未支持的币种。'), {code:'CURRENCY_ERROR'});
  }
  // The official XLSX for the matching united-orders, marketplace-services
  // and netting reports labels their merchant amounts in the cabinet currency.
  // buyerAmount has its own buyerCurrency in the same report.
  return businessCurrency==='CNY'?'CNY':'RUB';
}
