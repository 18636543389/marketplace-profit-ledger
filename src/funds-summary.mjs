import { cents, decimal, money, rounded, DEFAULT_RUB_PER_CNY } from './accounting.mjs';

const fields = ['withdrawn', 'withdrawable', 'booked', 'pending'];
const scopeEvidence = new WeakMap();
const empty = (note, asOf = null) => ({ rub: null, cny: null, status: 'unavailable', note, asOf });
const inRange = (date, from, to) => Boolean(date) && date >= from && date <= to;

function fundsAmount(rub, rate, status, note, asOf, originalCny) {
  return { rub: money(rub), cny: money(originalCny ?? rounded(rub * rate.d, rate.n)), status, note, asOf: asOf || null };
}

function officialAmount(row, rate) {
  if (row?.amount == null || !['CNY','RUB'].includes(row.currency)) return null;
  const original = cents(row.amount, '平台资金金额');
  return row.currency === 'RUB' ? { rub: original, cny: rounded(original * rate.d, rate.n) }
    : { rub: rounded(original * rate.n, rate.d), cny: original };
}

function coveredRange(ranges, from, to) {
  let cursor = Date.parse(from);
  for (const range of [...ranges].sort((a,b) => String(a.from).localeCompare(String(b.from)))) {
    const start = Date.parse(range.from), end = Date.parse(range.to);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) continue;
    if (start > cursor) break;
    if (end >= cursor) cursor = end + 86400000;
    if (cursor > Date.parse(to)) return true;
  }
  return false;
}

function withdrawals(evidence, from, to, rate, fallback) {
  let rub = 0n, cny = 0n, missing = 0;
  const rows = new Map(), asOf = evidence.observedAt || null;
  for (const row of evidence.withdrawals || []) {
    if (row.periodFrom || row.periodTo) {
      if (!row.periodFrom || !row.periodTo || row.periodTo < row.periodFrom) { missing++; continue; }
      if (row.periodFrom > to || row.periodTo < from) continue;
      if (row.periodFrom < from || row.periodTo > to) { missing++; continue; }
    } else if (!row.date) { missing++; continue; }
    else if (!inRange(row.date, from, to)) continue;
    if (!row.id) { missing++; continue; }
    const amount = officialAmount(row, rate);
    if (!amount) { missing++; continue; }
    const previous = rows.get(row.id);
    if (previous && (previous.rub !== amount.rub || previous.cny !== amount.cny)) {
      rows.set(row.id, null);
      missing++;
    } else if (!rows.has(row.id)) rows.set(row.id, amount);
  }
  let count = 0;
  for (const row of rows.values()) if (row) { rub += row.rub; cny += row.cny; count++; }
  const ranges = (evidence.coverage || []).filter(range => range.from && range.to && range.to >= range.from &&
    range.from <= to && range.to >= from && (!range.currency || ['CNY','RUB'].includes(range.currency)));
  const complete = coveredRange(ranges, from, to) && !missing && !evidence.lastError;
  const known = count > 0 || ranges.length > 0 && !missing;
  const sources = [...new Set([...ranges, ...(evidence.withdrawals || []).filter(row => rows.has(row.id))].map(row => row.source).filter(Boolean))];
  const note = [known ? '按所选期间的平台打款证据汇总。' : fallback,
    sources.length ? '来源：' + sources.join('、') + '。' : '',
    ranges.length ? '已核对 ' + [...ranges.map(range => range.from < from ? from : range.from)].sort()[0] + ' 至 ' +
      [...ranges.map(range => range.to > to ? to : range.to)].sort().at(-1) + (complete ? '。' : ' 范围内的已同步记录。') : '',
    missing ? '有跨账期、币种或归属待核的记录未计入。' : '',
    !complete && known ? '仅含已取得的打款记录。' : '', evidence.lastError ? '最近刷新失败：' + evidence.lastError : '',
    ...(evidence.warnings || [])].join('');
  return known ? fundsAmount(rub, rate, complete ? 'complete' : 'partial', note, asOf, cny) : empty(note, asOf);
}

function bookedFunds(entries, from, to, rate, covered, asOf) {
  const seen = new Map();
  for (const entry of entries) {
    if (!inRange(entry.date, from, to) || entry.category === 'settlement') continue;
    if (!seen.has(entry.id)) seen.set(entry.id, cents(entry.amount, '经营流水金额'));
  }
  if (!seen.size && !covered) return empty('所选入账期间缺少完整经营流水。', asOf);
  let sum = 0n;
  for (const amount of seen.values()) sum += amount;
  return fundsAmount(sum, rate, covered ? 'complete' : 'partial',
    '按入账日汇总经营流水，已扣平台退款、费用，剔除资金结算调整。' + (covered ? '' : '当前仅覆盖已同步流水。'), asOf);
}

function pendingFunds(report, from, to, rate, complete, asOf) {
  if (report?.dateBasis !== 'order' || !Array.isArray(report.orders)) return empty('缺少按下单日核对的订单。', asOf);
  let sum = 0n, estimated = 0, missing = 0, excluded = 0;
  const seen = new Set();
  for (const order of report.orders) {
    if (!inRange(order.orderDate, from, to) || seen.has(order.postingNumber)) continue;
    seen.add(order.postingNumber);
    const estimate = order.fundsEstimate || order.estimate;
    if (order.entries?.some(entry => entry.category === 'sale' || entry.category === 'refund')) continue;
    if (estimate?.excluded || /cancel|отмен|退货|取消|return|refund|возврат/i.test(order.orderStatus || '')) { excluded++; continue; }
    if (!estimate || estimate.available === false || estimate.missingFee || estimate.missingPrice || !Number.isFinite(estimate.netBeforeCost)) { missing++; continue; }
    estimated++;
    const posted = Number.isFinite(order.operatingAccrual) ? cents(order.operatingAccrual, '订单已入账经营净额') :
      (order.entries || []).reduce((total, entry) => entry.category === 'settlement' ? total : total + cents(entry.amount, '订单经营流水'), 0n);
    sum += cents(estimate.netBeforeCost, '预计净应收') - posted;
  }
  const undated = report.summary?.orderDateMissingCount || 0;
  const note = '按下单日，' + estimated + ' 单预计净应收已扣平台费用，并扣除该单已入账经营净额，未扣采购成本。' +
    (missing ? missing + ' 单缺少价格或费用证据。' : '') + (excluded ? '已排除 ' + excluded + ' 单取消或退货。' : '') +
    (undated ? '另有缺少下单日期的订单。' : '') + (!complete ? '订单或财务同步覆盖不全。' : '');
  const partial = missing || undated || !complete;
  if (!estimated && partial) return empty(note, asOf);
  return fundsAmount(sum, rate, partial ? 'partial' : estimated ? 'estimated' : 'complete', note, asOf);
}

export function buildShopFunds({ report = {}, orderReport = report, entries = [], paymentRegister = [], fundEvidence = {},
  from, to, platform = report.platform, rubPerCny = report.cnySummary?.rate ?? DEFAULT_RUB_PER_CNY,
  financeCoverage = report.financeCoverage, orderCoverage = orderReport?.orderCoverage, asOf = null, orderAsOf = null } = {}) {
  const rate = decimal(rubPerCny, '资金换算汇率');
  if (rate.n <= 0n) throw new Error('资金换算汇率必须大于零。');
  const evidence = fundEvidence || {};
  const covered = financeCoverage?.complete === true && report.financeComplete !== false;
  const balance = evidence.balance, balanceValue = officialAmount(balance, rate);
  const negativeWallet=balanceValue&&(balanceValue.rub<0n||balanceValue.cny<0n);
  const fallback = platform === 'yandex' && paymentRegister.length ? '已有订单付款状态，尚缺平台实际打款凭据。' : '尚缺所选期间的平台打款凭据。';
  const funds = {
    withdrawn: withdrawals(evidence, from, to, rate, fallback),
    withdrawable: balanceValue && balance.asOf ? fundsAmount(negativeWallet?0n:balanceValue.rub, rate, evidence.lastError ? 'partial' : 'complete',
      '平台可提现余额快照，按快照时间显示。' + (balance.source ? '来源：' + balance.source + '。' : '') +
      (negativeWallet?'该店当前可提现 0，平台原始余额 '+balance.amount+' '+balance.currency+'。':'') +
      (evidence.lastError ? '最近刷新失败：' + evidence.lastError : ''), balance.asOf, negativeWallet?0n:balanceValue.cny)
      : empty('尚缺平台可提现余额快照。' + (evidence.lastError || ''), evidence.observedAt),
    booked: bookedFunds(entries, from, to, rate, covered, asOf),
    pending: pendingFunds(orderReport, from, to, rate, covered && orderCoverage?.complete === true, orderAsOf),
  };
  if (evidence.scopeId) scopeEvidence.set(funds, { scope: evidence.scopeId, evidence, from, to, rate, fallback });
  return funds;
}

function onePerAccount(shops, key) {
  if (key === 'booked' || key === 'pending') return shops.map(shop => shop?.[key]);
  const groups = new Map();
  for (const shop of shops) {
    const identity = scopeEvidence.get(shop);
    const scope = identity?.scope ?? Symbol();
    if (!groups.has(scope)) groups.set(scope, []);
    groups.get(scope).push({ row: shop?.[key], identity });
  }
  return [...groups.values()].map(group => {
    if (group.length === 1) return group[0].row;
    if (key === 'withdrawn') {
      // Same payout can appear in overlapping syncs or duplicate shop bindings.
      const copies = group.map(item => item.identity).sort((a,b) => String(b.evidence.observedAt || '').localeCompare(String(a.evidence.observedAt || '')));
      const { evidence, rate, from, to, fallback } = copies[0];
      const combined = { ...evidence, withdrawals: copies.flatMap(copy => copy.evidence.withdrawals || []), coverage: copies.flatMap(copy => copy.evidence.coverage || []) };
      return withdrawals(combined, from, to, rate, fallback);
    }
    const available = group.map(item => item.row).filter(row => Number.isFinite(row?.rub));
    if (!available.length) return group[0].row;
    const best = available.sort((a,b) => String(b.asOf || '').localeCompare(String(a.asOf || '')))[0];
    if (available.some(row => row.asOf === best.asOf && row.rub !== best.rub)) {
      return empty('同一平台账号的同一时点金额存在差异，待核对。', best.asOf);
    }
    return best;
  });
}

export function aggregateShopFunds(shopFunds = []) {
  const aggregates = {};
  for (const key of fields) {
    const rows = onePerAccount(shopFunds, key);
    const known = rows.filter(row => row && Number.isFinite(row.rub) && Number.isFinite(row.cny));
    const asOf = known.map(row => row.asOf).filter(Boolean).sort()[0] || null;
    const partial = known.length < rows.length || known.some(row => row.status === 'partial');
    const status = partial ? 'partial' : known.some(row => row.status === 'estimated') ? 'estimated' : 'complete';
    const note = '已取得 ' + known.length + ' / ' + rows.length + ' 个平台账户金额，按各店汇率折算。' +
      (rows.length < shopFunds.length ? '重复绑定同一平台账户已去重。' : '') +
      (known.some(row => row.status === 'partial') ? '含部分覆盖的店铺。' : '') + (asOf ? '时间取已知证据中的最早时间。' : '');
    aggregates[key] = known.length ? {
      rub: money(known.reduce((total,row) => total + cents(row.rub, '店铺金额'), 0n)),
      cny: money(known.reduce((total,row) => total + cents(row.cny, '店铺人民币金额'), 0n)), status, note, asOf,
    } : empty(note);
  }
  return aggregates;
}
