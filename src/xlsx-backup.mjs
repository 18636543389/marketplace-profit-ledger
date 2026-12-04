import { crc32, createDeflateRaw, deflateRawSync } from 'node:zlib';
import { Readable } from 'node:stream';
import { buildReport, findMissingCosts } from './accounting.mjs';
import {yuanReportInput} from './report-currency.mjs';
import {sellerMarket} from './shop-market.mjs';
import {paymentDisplayState} from './yandex-payment-register.mjs';
import { isCancelledBeforeShipment } from './cancellation.mjs';
import { createExpenseDetailBuilder } from './expense-details.mjs';
import { projectOrderDate } from './order-calendar.mjs';
import {ozonOperatingColumns} from './order-reconciliation.mjs';

export const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
let exportRunning = false;
// Shared by every shop in the Node process; reserve before loading any snapshot.
export async function withBackupExport(action) {
  if (exportRunning) throw Object.assign(new Error('已有 Excel 备份正在生成，请稍后重试。'), { status: 429, code: 'BACKUP_BUSY', retryAfterSeconds: 10, retryAt: new Date(Date.now() + 10000).toISOString() });
  exportRunning = true;
  try { return await action(); } finally { exportRunning = false; }
}
const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const MAX_ROWS = 1_048_576, MAX_TEXT = 32_767;
const clean = value => String(value ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '').replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '\ufffd').slice(0, MAX_TEXT);
const xml = value => clean(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
const text = value => value === null || value === undefined ? '' : String(value);
const numeric = value => value === null || value === undefined || value === '' || !Number.isFinite(Number(value)) || Math.abs(Number(value)) > Number.MAX_SAFE_INTEGER ? null : Number(value);
const yes = value => value === true ? '是' : value === false ? '否' : '';
const columns = definitions => definitions.map(([title, type = 'text', width = type === 'text' ? 22 : 18]) => ({ title, type, width }));
const sheet = (name, definitions, rows) => ({ name, columns: columns(definitions), rows });
function ozonPricingSheets(orders,orderZone) {
  const fields=['sellerAmount','buyerAmount','subsidyAmount','discountPoints','coInvestment'];
  const columns=[['订单或货件编号','text',28],[orderZone?'下单日期（'+(orderZone==='Asia/Shanghai'?'北京时间':'莫斯科时间')+'）':'下单日期','date'],['范围','text',18],['SKU','text',24],['卖家销售额 RUB','number',19],['买家成交金额 RUB','number',19],['平台补贴 RUB','number',19],['折扣积分 RUB','number',20],['平台共同出资 RUB','number',24],['说明','text',50]];
  const rows=[];
  for(const order of orders){
    const pricing=order.ozonPricing;
    if(!pricing)continue;
    const values=row=>fields.map(field=>Number.isFinite(row[field])?row[field]:null);
    const date=orderZone?projectOrderDate(order.orderAt,order.orderDate,orderZone).date:order.orderDate;
    rows.push([text(order.postingNumber),date,'订单合计',null,...values(pricing),pricing.excluded?'已排除出有效订单销售额':pricing.partial?'部分价格待核':'空白金额待平台回传']);
    for(const line of pricing.lines||[])rows.push([text(order.postingNumber),date,'商品明细',text(line.sku),...values(line),'商品明细已包含于本订单合计']);
  }
  return rows.length?[sheet('Ozon订单成交明细',columns,rows)]:[];
}
function restockSheets(orders,receiptsFrom=orders) {
  const rows=orders.flatMap(order=>(order.restockCredits||[]).map(credit=>[text(order.postingNumber),credit.date,text(credit.sku),credit.quantity,credit.unitCostRub,credit.amountRub]));
  const receipts=receiptsFrom.flatMap(order=>(order.restockEvents||[]).map(event=>[text(order.postingNumber),event.date,text(event.sku),event.quantity,text(event.documentId||event.id),event.source==='manual.official-sellable-document'?'按官方凭证登记':'平台记录',text(event.actorName||event.recordedByName||event.actorId),time(event.recordedAt)]));
  const output=[];
  if(rows.length)output.push(sheet('退回可售库存', [['订单或货件编号','text',28],['入库日期','date'],['SKU','text',26],['冲回件数','integer'],['原单位成本 RUB','number',24],['冲回货物成本 RUB','number',24]], rows));
  if(receipts.length)output.push(sheet('可售入库凭证', [['订单或货件编号','text',28],['入库日期','date'],['SKU','text',26],['入库件数','integer'],['凭证编号','text',35],['来源','text',25],['登记人','text',26],['登记时间','text',26]],receipts));
  return output;
}
const categoryNames = { sale: '销售', refund: '退款调整', commission: '佣金', logistics: '物流', other: '其他费用或收入', settlement: '资金结算调整' };
const flags = { not_accrued: '暂入账', cost_missing: '没有SKU成本，利润未扣该项', quantity_missing: '平台数量缺失', quantity_source_unknown: '数量来源待核对', sku_missing: 'SKU缺失', refund_review: '退款/退货待核对', no_sale: '无销售入账', breakdown_review: '费用拆分待核对' };
const labels = items => (Array.isArray(items) ? items : []).map(item => flags[item] || text(item)).join('；');
const time = (value, timeZone='Europe/Moscow') => {
  if (!value || !Number.isFinite(Date.parse(value))) return '';
  return new Date(value).toLocaleString('sv-SE', { timeZone, hour12: false });
};

function columnName(index) {
  let name = '';
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + (n - 1) % 26) + name;
  return name;
}
function dateNumber(value, type) {
  if (typeof value !== 'string' || !value) return null;
  const candidate = type === 'date' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value + 'T00:00:00Z'
    : type === 'datetime' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value) ? value.replace(' ', 'T') + 'Z' : null;
  const timestamp = candidate ? Date.parse(candidate) : NaN;
  // Excel's 1900-date system includes its legacy leap-day offset.
  return Number.isFinite(timestamp) && timestamp >= Date.parse('1900-03-01T00:00:00Z') ? timestamp / 86400000 + 25569 : null;
}
function cell(value, type, reference, heading = false) {
  if (heading) return '<c r="' + reference + '" s="1" t="inlineStr"><is><t xml:space="preserve">' + xml(value) + '</t></is></c>';
  if (value === null || value === undefined || value === '') return '';
  const style = { number: 2, integer: 3, date: 4, datetime: 5, text: 6 }[type] || 6;
  const number = ['number', 'integer'].includes(type) ? numeric(value) : ['date', 'datetime'].includes(type) ? dateNumber(value, type) : null;
  if (number !== null) return '<c r="' + reference + '" s="' + style + '"><v>' + number + '</v></c>';
  // Inline string cells cannot execute formulas, even when text begins = + - @.
  return '<c r="' + reference + '" s="6" t="inlineStr"><is><t xml:space="preserve">' + xml(value) + '</t></is></c>';
}
function* worksheetChunks(definition) {
  const last = columnName(definition.columns.length - 1) + (definition.rows.length + 1);
  const pieces = [XML, '<worksheet xmlns="' + NS + '"><dimension ref="A1:' + last + '"/><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A2" sqref="A2"/></sheetView></sheetViews><sheetFormatPr defaultRowHeight="16"/><cols>'];
  definition.columns.forEach((column, index) => pieces.push('<col min="' + (index + 1) + '" max="' + (index + 1) + '" width="' + Math.max(10, Math.min(90, column.width)) + '" customWidth="1"/>'));
  pieces.push('</cols><sheetData><row r="1" ht="26" customHeight="1">');
  definition.columns.forEach((column, index) => pieces.push(cell(column.title, 'text', columnName(index) + '1', true)));
  pieces.push('</row>');
  yield pieces.join('');
  let chunk = '';
  for (const [index, row] of definition.rows.entries()) {
    const r = index + 2;
    let line = '<row r="' + r + '">';
    definition.columns.forEach((column, c) => { line += cell(row[c], column.type, columnName(c) + r); });
    chunk += line + '</row>';
    if (chunk.length >= 65536) { yield chunk; chunk = ''; }
  }
  if (chunk) yield chunk;
  yield '</sheetData><autoFilter ref="A1:' + last + '"/><pageMargins left="0.3" right="0.3" top="0.5" bottom="0.5" header="0.2" footer="0.2"/></worksheet>';
}
const STYLES = XML + '<styleSheet xmlns="' + NS + '"><numFmts count="3"><numFmt numFmtId="164" formatCode="#,##0.00;[Red](#,##0.00);0.00"/><numFmt numFmtId="165" formatCode="yyyy-mm-dd"/><numFmt numFmtId="166" formatCode="yyyy-mm-dd hh:mm:ss"/></numFmts><fonts count="2"><font><sz val="11"/><color rgb="FF222222"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF222B45"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border><border><left/><right/><top/><bottom style="thin"><color rgb="FFD9E1F2"/></bottom><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="7"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf><xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="3" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="166" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>';

// Standard ZIP/deflate with UTF-8 filenames, CRC32 and central-directory offsets.
// No macros, external links, embedded objects, or formulas are emitted.
function zip(files) {
  const contents = [], directory = []; let offset = 0;
  for (const [name, value] of files) {
    const generated = typeof value === 'function' ? [...value()].join('') : value;
    const filename = Buffer.from(name), data = Buffer.isBuffer(generated) ? generated : Buffer.from(generated), compressed = deflateRawSync(data, { level: 6 });
    const checksum = crc32(data), header = Buffer.alloc(30), central = Buffer.alloc(46);
    if (data.length > 0xffffffff || compressed.length > 0xffffffff || offset > 0xffffffff) throw new Error('备份超过单个 Excel 文件支持的大小，请按店铺分批导出。');
    header.writeUInt32LE(0x04034b50); header.writeUInt16LE(20, 4); header.writeUInt16LE(0x800, 6); header.writeUInt16LE(8, 8); header.writeUInt16LE(33, 12);
    header.writeUInt32LE(checksum, 14); header.writeUInt32LE(compressed.length, 18); header.writeUInt32LE(data.length, 22); header.writeUInt16LE(filename.length, 26);
    central.writeUInt32LE(0x02014b50); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(0x800, 8); central.writeUInt16LE(8, 10); central.writeUInt16LE(33, 14);
    central.writeUInt32LE(checksum, 16); central.writeUInt32LE(compressed.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(filename.length, 28); central.writeUInt32LE(offset, 42);
    contents.push(header, filename, compressed); directory.push(central, filename); offset += header.length + filename.length + compressed.length;
  }
  const central = Buffer.concat(directory), end = Buffer.alloc(22);
  if (files.length > 65535 || central.length > 0xffffffff || offset + central.length > 0xffffffff) throw new Error('备份超过 Excel 文件大小限制。');
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(central.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...contents, central, end]);
}

async function zipStreaming(files) {
  const contents = [], directory = []; let offset = 0;
  for (const [name, value] of files) {
    let size = 0, checksum = 0;
    function* input() {
      for (const part of typeof value === 'function' ? value() : [value]) {
        const buffer = Buffer.isBuffer(part) ? part : Buffer.from(part);
        size += buffer.length; checksum = crc32(buffer, checksum); yield buffer;
      }
    }
    const compressedParts = [], source = Readable.from(input(), { objectMode: false });
    const compression = createDeflateRaw({ level: 6 });
    source.on('error', error => compression.destroy(error)); source.pipe(compression);
    try { for await (const chunk of compression) compressedParts.push(chunk); }
    finally { source.destroy(); compression.destroy(); }
    const compressed = Buffer.concat(compressedParts), filename = Buffer.from(name), header = Buffer.alloc(30), central = Buffer.alloc(46);
    if (size > 0xffffffff || compressed.length > 0xffffffff || offset > 0xffffffff) throw new Error('备份超过单个 Excel 文件支持的大小，请按店铺分批导出。');
    header.writeUInt32LE(0x04034b50); header.writeUInt16LE(20, 4); header.writeUInt16LE(0x800, 6); header.writeUInt16LE(8, 8); header.writeUInt16LE(33, 12);
    header.writeUInt32LE(checksum, 14); header.writeUInt32LE(compressed.length, 18); header.writeUInt32LE(size, 22); header.writeUInt16LE(filename.length, 26);
    central.writeUInt32LE(0x02014b50); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(0x800, 8); central.writeUInt16LE(8, 10); central.writeUInt16LE(33, 14);
    central.writeUInt32LE(checksum, 16); central.writeUInt32LE(compressed.length, 20); central.writeUInt32LE(size, 24); central.writeUInt16LE(filename.length, 28); central.writeUInt32LE(offset, 42);
    contents.push(header, filename, compressed); directory.push(central, filename); offset += header.length + filename.length + compressed.length;
  }
  const central = Buffer.concat(directory), end = Buffer.alloc(22);
  if (files.length > 65535 || central.length > 0xffffffff || offset + central.length > 0xffffffff) throw new Error('备份超过 Excel 文件大小限制。');
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(central.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...contents, central, end]);
}

function workbookParts(definitions) {
  if (!Array.isArray(definitions) || !definitions.length) throw new Error('Excel 至少需要一个工作表。');
  const sheets = [], names = new Set();
  for (const definition of definitions) {
    if (!definition.columns?.length || definition.columns.length > 16384 || !Array.isArray(definition.rows)) throw new Error('Excel 表格结构无效。');
    const base = clean(definition.name).replace(/[\\/?*\[\]:]/g, '_').replace(/^'+|'+$/g, '').slice(0, 25) || '数据';
    const pages = Math.max(1, Math.ceil(definition.rows.length / (MAX_ROWS - 1)));
    for (let page = 0; page < pages; page++) {
      let name = base + (pages > 1 ? '-' + (page + 1) : ''), suffix = 2;
      while (names.has(name.toLowerCase())) name = base + '-' + suffix++;
      names.add(name.toLowerCase());
      sheets.push({ ...definition, name, rows: pages === 1 ? definition.rows : definition.rows.slice(page * (MAX_ROWS - 1), (page + 1) * (MAX_ROWS - 1)) });
    }
  }
  const files = [];
  files.push(['[Content_Types].xml', XML + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' + sheets.map((_s, i) => '<Override PartName="/xl/worksheets/sheet' + (i + 1) + '.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>').join('') + '</Types>']);
  files.push(['_rels/.rels', XML + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="' + REL + '/officeDocument" Target="xl/workbook.xml"/></Relationships>']);
  files.push(['xl/workbook.xml', XML + '<workbook xmlns="' + NS + '" xmlns:r="' + REL + '"><bookViews><workbookView/></bookViews><sheets>' + sheets.map((s, i) => '<sheet name="' + xml(s.name) + '" sheetId="' + (i + 1) + '" r:id="rId' + (i + 1) + '"/>').join('') + '</sheets></workbook>']);
  files.push(['xl/_rels/workbook.xml.rels', XML + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' + sheets.map((_s, i) => '<Relationship Id="rId' + (i + 1) + '" Type="' + REL + '/worksheet" Target="worksheets/sheet' + (i + 1) + '.xml"/>').join('') + '<Relationship Id="rIdStyles" Type="' + REL + '/styles" Target="styles.xml"/></Relationships>']);
  files.push(['xl/styles.xml', STYLES]);
  // Generate and compress one worksheet at a time instead of retaining every XML string.
  sheets.forEach((s, i) => files.push(['xl/worksheets/sheet' + (i + 1) + '.xml', () => worksheetChunks(s)]));
  return files;
}

export function writeXlsx(definitions) { return zip(workbookParts(definitions)); }

export function backupSheets({ snapshot, platform = 'ozon', shopId = 'default', readOnly = false, currentMode = 'live' }) {
  const entries = snapshot.entries || [], metadata = snapshot.orders || [], costs = snapshot.costs || [], plans = snapshot.pricingPlans || [];
  const settings = snapshot.settings || {}, sheets = [];
  if(sellerMarket(platform,settings)==='cn'){
    const input=yuanReportInput({entries,orders:metadata,costs,settings,platform,dateBasis:'accrual',orderFinanceSnapshots:snapshot.orderFinanceSnapshots,paymentRegister:snapshot.paymentRegister});
    const native=buildReport(input);
    sheets.push(sheet('人民币账单',[['发货单号'],['入账销售额 CNY','number'],['退款调整 CNY','number'],['佣金 CNY','number'],['物流 CNY','number'],['其他收支 CNY','number'],['平台净入账 CNY','number'],['货物成本 CNY','number'],['已入账利润 CNY','number']],
      native.orders.map(o=>[o.postingNumber,o.sales,o.refunds,o.commission,o.logistics,o.other,o.netAccrual,o.knownCost,o.profit])));
    sheets.push(sheet('人民币流水',[['流水编号'],['入账日期','date'],['订单号'],['项目'],['金额 CNY','number'],['来源币种'],['来源金额','number'],['折算汇率 RUB/CNY','number']],
      entries.map((e,i)=>[e.id,e.date,e.postingNumber,e.rawType,input.entries[i].amount,e.originalCurrency||e.currency||'RUB',numeric(e.originalAmount??e.amount),e.originalCurrency==='CNY'?null:(e.ledgerRubPerCny??e.rubPerCny??settings.rubPerCny??10)])));
  }
  const ozon = platform==='ozon';
  const orderZone = ozon && settings.orderTimeZone==='Asia/Shanghai'?'Asia/Shanghai':'Europe/Moscow';
  const zoneLabel = orderZone==='Asia/Shanghai'?'北京时间':'莫斯科时间';
  const dateHeading = ozon?'下单日期（'+zoneLabel+'）':'下单日期';
  let report, modelError = false;
  try { report = buildReport({ entries, orders: metadata, costs, settings, dateBasis: 'accrual', platform }); }
  catch { modelError = true; report = { orders: [], warnings: [], expenseSummary: { rows: [] }, summary: {}, cnySummary: {} }; }
  // This report is private to the export. Its copied per-order financial rows
  // and chart data are unnecessary once the existing model computed totals.
  for (const order of report.orders) delete order.entries;
  delete report.trend; delete report.daily;
  const metaById = new Map(metadata.map(order => [text(order.postingNumber), order]));
  const derived = new Map(report.orders.map(order => [order.postingNumber, order]));
  const financialByOrder = new Map();
  for (const entry of entries) {
    const number = text(entry.postingNumber); if (!number) continue;
    const list = financialByOrder.get(number) || []; list.push(entry); financialByOrder.set(number, list);
  }
  const ids = [...new Set([...metaById.keys(), ...derived.keys(), ...financialByOrder.keys()])].sort();
  const orderRows = [], productRows = [];
  for (const number of ids) {
    const meta = metaById.get(number) || {}, calc = derived.get(number), finance = financialByOrder.get(number) || [];
    const dates = finance.map(entry => entry.date).filter(Boolean).sort();
    const status = finance.length ? '已入账（以已同步数据为准）' : '暂入账';
    const unshipped = calc ? calc.cancelledBeforeShipment : !finance.length && isCancelledBeforeShipment(meta);
    const platformStatus = meta.status || calc?.orderStatus || '';
    const notes = [!finance.length ? '暂无已同步财务流水；未将预估当作实际入账。' : '', calc?.profitEstimated ? '没有SKU成本，当前利润未扣该项。' : '', labels(calc?.flags), modelError ? '现有核算模型未完成，金额汇总留空，请检查源业务数据。' : '', snapshot.financeSource?.complete === false ? '平台财务来源不完整，利润仅供核对。' : ''].filter(Boolean).join('；');
    const originalDate=meta.orderDate||calc?.orderDate,stamp=meta.orderAt||calc?.orderAt;
    const projected=ozon?projectOrderDate(stamp,originalDate,orderZone):null;
    const orderDay=ozon?projected.date:originalDate;
    const orderClock=ozon?(projected.date&&!projected.fallback?time(stamp,orderZone):''):time(stamp);
    orderRows.push([number, orderDay, orderClock, dates[0], dates.at(-1), status, unshipped?'发货前取消'+(platformStatus?' · '+platformStatus:''):platformStatus, meta.deliverySchema || calc?.deliverySchema,
      calc?.sales, calc?.refunds, calc?.commission, calc?.logistics, calc?.other, calc?.settlement, calc?.netAccrual, calc?.operatingAccrual, unshipped?0:calc?.knownCost, calc?.profit,
      yes(calc?.profitEstimated), finance.length, (meta.products || calc?.items || []).length, labels(calc?.missingCostSkus), meta.orderDateSource || calc?.orderDateSource, notes,...(ozon?[meta.orderDate,meta.orderAt]:[])]);
    // Keep platform order lines and finance quantity evidence as separate rows.
    const products = Array.isArray(meta.products) && meta.products.length ? meta.products : calc?.items || [];
    for (const product of products) {
      const saved = product.orderSales;
      const sales = typeof saved === 'object' && saved !== null ? saved.amount : saved;
      productRows.push([number, orderDay, text(product.sku), text(product.offerId || product.offer_id), product.name, numeric(product.quantity), meta.products?.length ? '平台订单商品' : '财务销售数量汇总', numeric(sales), saved == null ? '' : typeof saved === 'object' ? saved.currency || 'RUB' : 'RUB', saved == null ? '' : typeof saved === 'object' ? saved.source || '平台订单' : '平台订单', status]);
    }
  }
  const info = [
    ['文件用途', '当前店铺的 Excel 业务数据备份；不是系统账号全量备份，也不能直接作为自动还原文件。'],
    ['平台', ({ ozon: 'Ozon', wb: 'Wildberries', yandex: 'Yandex Market' })[platform] || platform], ['店铺名称', settings.shopName || ''], ['店铺标识', shopId],
    ['导出时间（UTC）', snapshot.exportedAt || new Date().toISOString()], ['数据范围', '当前店铺所有已保存真实（live）数据，不受页面日期、搜索或状态筛选影响。'],
    ['当前页面模式', currentMode === 'demo' ? '演示模式；本文件仍只导出已保存真实数据，不含演示数据。' : '真实数据'],
    ['访问权限', readOnly ? '父账号只读查看子账号；不包含子账号的平台连接标识。' : '当前店铺所属账号'],
    ['订单时间', ozon?`订单汇总、订单商品明细和 Ozon 订单成交明细按${zoneLabel}显示下单日期。缺带时区的下单时刻时沿用原日期，时间留空。订单汇总另列已保存的原始日期及时间。待补 SKU 成本清单沿用库存成本核对所用的原始订单日期。财务入账日期保留平台日期。`:'订单下单时间显示为莫斯科时间；入账日期保留平台财务日期。没有财务流水的订单标为暂入账。'],
    ['金额口径', '订单汇总沿用现有核算模型，包含该订单全部已保存财务流水；财务流水保留平台原符号。未关联订单的店铺费用单独保留。'],
    ['利润说明', '暂入账订单在本业务备份中不虚构实际利润；缺失SKU成本按现有模型暂不扣除并备注，完整性不足的数值不代表最终利润。'],
    ['退款与结算', '退款不自动冲回进货成本；合同资金抵销保留平台净入账但不计经营利润。'],
    ['费用不重复', '费用汇总和订单汇总是财务流水的核对视图，不能再次与原流水相加。'],
    ['数量口径', '数量来自平台记录；商品明细优先列平台订单数量，财务流水保留各条数量及来源，空白表示未取得。'],
    ['安全范围', '不包含API密钥、密码、登录会话、用户账号库或原始API响应大JSON。'],
    ['同步记录', '保留同步日期、范围、覆盖状态及原始证据字节数；原始响应留在服务器系统备份内。'],
    ['表格限制', '超过单表行数上限自动分表；单个文本超过32767字符截断到Excel单元格上限。'],
    ['已保存订单元数据条数', metadata.length], ['订单汇总条数', ids.length], ['财务流水条数', entries.length], ['SKU成本版本条数', costs.length], ['定价方案条数', plans.length],
    ['财务来源完整', snapshot.financeSource ? yes(snapshot.financeSource.complete) : '未记录，不能据此确认完整'], ['财务来源范围', snapshot.financeSource?.scope || ''],
  ];
  if (modelError) info.push(['核算提示', '业务原始表已导出；现有模型无法计算汇总，相关汇总数值留空。']);
  for (const warning of [...report.warnings, ...(snapshot.syncWarnings || []), ...(snapshot.orderWarnings || [])]) info.push(['数据提示', text(warning)]);
  sheets.push(sheet('备份说明', [['项目', 'text', 30], ['内容', 'text', 105]], info));
  sheets.push(sheet('订单汇总', [['订单或货件编号'], [dateHeading, 'date'], [ozon?'下单时间（'+zoneLabel+'）':'下单时间（莫斯科）', 'datetime', 24], ['首次入账日期', 'date'], ['末次入账日期', 'date'], ['入账状态', 'text', 30], ['平台订单状态'], ['履约模式'], ['销售额RUB', 'number'], ['退款调整RUB（原符号）', 'number', 25], ['佣金RUB（原符号）', 'number', 25], ['物流RUB（原符号）', 'number', 25], ['其他RUB（原符号）', 'number', 25], ['资金结算调整RUB', 'number', 24], ['平台净入账RUB', 'number'], ['经营净入账RUB', 'number'], ['已填SKU货物成本RUB', 'number', 26], ['已入账订单利润RUB', 'number', 26], ['含缺成本暂估'], ['流水条数', 'integer'], ['商品行数', 'integer'], ['缺成本SKU', 'text', 30], ['下单时间来源'], ['核算备注', 'text', 80],...(ozon?[['原始订单日期','date'],['原始下单时刻（平台记录）','text',33]]:[])], orderRows));
  sheets.push(sheet('订单商品明细', [['订单或货件编号'], [dateHeading, 'date'], ['SKU', 'text', 25], ['商家货号', 'text', 25], ['商品名称', 'text', 45], ['平台数量', 'integer'], ['数量来源'], ['平台商品订单金额', 'number', 25], ['金额币种'], ['金额来源', 'text', 35], ['入账状态', 'text', 30]], productRows));
  sheets.push(sheet('财务流水', [['流水编号', 'text', 40], ['入账日期', 'date'], ['订单或货件编号'], ['原始单元编号'], ['履约模式'], ['SKU', 'text', 25], ['商家货号'], ['商品或服务名称', 'text', 42], ['收支分类'], ['费用子类'], ['金额（平台原符号）', 'number', 25], ['币种'], ['平台数量', 'integer'], ['数量来源'], ['平台费用明细', 'text', 65], ['父交易编号', 'text', 28], ['来源编号缺失'], ['流水编号来源', 'text', 35]], entries.map(entry => [text(entry.id), entry.date, text(entry.postingNumber), text(entry.originalUnitNumber), entry.deliverySchema, text(entry.sku), text(entry.offerId), entry.name, categoryNames[entry.category] || entry.category, entry.expenseCategory, numeric(entry.amount), entry.currency, numeric(entry.quantity), entry.quantitySource, entry.rawType, text(entry.parentId), yes(entry.sourceIdMissing), entry.idSource])));
  // This builder is only used for text descriptors. An invalid saved FX value
  // must not prevent exporting the original business rows for recovery.
  const explanationBuilder=createExpenseDetailBuilder({platform});
  const ledgerSheet=sheets.find(item=>item.name==='财务流水');
  const extraColumns=sheet('解释列',[['具体中文项目','text',30],['费用含义','text',85],['业务环节','text',35],['金额方向','text',30],['平台费用编码'],['平台业务原文','text',50],['平台具体原因','text',65],['金额原字段'],['来源报告页'],['来源接口'],['含义已识别']]).columns;
  ledgerSheet.columns.push(...extraColumns);
  entries.forEach((entry,index)=>{const d=explanationBuilder.describe(entry),amount=Number(entry.amount),direction=amount<0?'扣款或负向调整':amount>0?'入账返还或正向调整':'零金额';ledgerSheet.rows[index].push(d.label,d.explanation,d.trigger,direction,d.platformOperationCode,d.platformOperationName,d.platformReason,d.sourceField,d.sourceSheet,d.financeSource,yes(d.knownMeaning));});
  const expenseGroups=report.expenseDetails?.groups||[];
  sheets.push(sheet('具体收支项目汇总',[['中文项目','text',30],['平台原始类型','text',65],['费用含义','text',90],['业务环节','text',35],['原收支分类'],['费用子类'],['扣款RUB','number'],['入账或返还RUB','number'],['净额RUB原符号','number'],['条数','integer'],['金额方向','text',30],['平台费用编码'],['平台业务原文','text',50],['平台具体原因','text',65],['金额原字段'],['来源报告页'],['来源接口'],['说明','text',75]],expenseGroups.map(group=>[group.label,group.rawType,group.explanation,group.trigger,group.category,group.expenseCategory,group.outflow,group.inflow,group.netAmount,group.entryCount,group.directionLabel,group.platformOperationCode,group.platformOperationName,group.platformReason,group.sourceField,group.sourceSheet,group.financeSource,'原始流水的分组核对视图，已包含在财务流水和花费汇总内，不能再次累加。'])));
  sheets.push(sheet('SKU成本', [['SKU', 'text', 26], ['单件进货成本', 'number'], ['币种'], ['生效日期', 'date']], costs.map(cost => [text(cost.sku), numeric(cost.unitCost), cost.currency, cost.effectiveFrom])));
  if(snapshot.fundEvidence){
    const {withdrawals=[],balance,coverage=[]}=snapshot.fundEvidence;
    const rows=withdrawals.map(r=>['平台付款',r.date,text(r.id),numeric(r.amount),r.currency,r.source,r.periodFrom,r.periodTo]);
    if(balance)rows.push(['可提现余额快照',balance.asOf,'',numeric(balance.amount),balance.currency,balance.source]);
    for(const c of coverage)rows.push(['付款记录覆盖期间','','',null,'',c.source,c.from,c.to]);
    sheets.push(sheet('提现与余额凭证',[['项目'],['日期或快照时间','text',28],['凭证编号','text',40],['原币金额','number'],['币种'],['数据来源','text',55],['期间起始','date'],['期间截止','date']],rows));
  }
  if(platform==='yandex') {
    const paymentStates={settled:'已结算',pending:'待结算',cancelled:'取消不执行',unknown:'待核',balanceNotice:'积分与促销余额提示'};
    sheets.push(sheet('Yandex付款退款状态', [
      ['参考交易编号','text',40],['订单编号'],['SKU'],['交易日期','date'],['报告下单日期','date'],['打款日期','date'],
      ['平台原始类型'],['平台原始来源','text',35],['平台原始状态','text',55],['参考状态'],['金额RUB原符号','number'],
      ['报告开始','date'],['报告结束','date'],['读取时间UTC','text',26],['备注','text',70],
      ['平台交易编号','text',28],['平台付款单号','text',26],['来源币种'],['来源金额（原符号）','number'],
      ['金额口径'],['折算汇率 RUB/CNY','number']
    ], (snapshot.paymentRegister||[]).map(row=>{
      const original=numeric(row.originalAmount??row.amount);
      return [row.id,text(row.postingNumber),text(row.sku),row.transactionDate,row.orderDate,row.bankOrderDate,
        row.rawType,row.transactionSource,row.paymentStatus,paymentStates[paymentDisplayState(row)],numeric(row.amount),
        row.sourceFrom,row.sourceTo,row.observedAt,'付款状态独立备查，取消不执行的交易不计入收入或退款。',
        text(row.transactionId),text(row.bankOrderId),original===null?'':row.originalCurrency||row.currency,original,
        original===null?'金额待核':row.sourceField==='buyerAmount'?'买家侧参考金额':'商家交易金额',numeric(row.rubPerCny)];
    })));
    info.push(['Yandex口径','财务流水为有真实日期的买家付款、退款与净服务费用；不是包含全部积分权益的完整经营利润。订单财务快照独立备查，不能与流水叠加。']);
    const fragments=(snapshot.orderFinanceSnapshots||[]).flatMap(wrapper=>wrapper.sourceSnapshots||[wrapper]);
    sheets.push(sheet('Yandex订单财务快照', [['订单编号'],['下单日期','date'],['报告起始日','date'],['报告截止日','date'],['读取时间UTC','text',26],['买家付款RUB','number'],['退款RUB原符号','number'],['已记积分非现金RUB','number'],['待记积分RUB','number'],['累计净服务费RUB','number'],['缺入账日期条数','integer'],['积分状态未知条数','integer'],['说明','text',90]], fragments.map(s=>[text(s.postingNumber),s.orderDate,s.sourceFrom,s.sourceTo,s.observedAt,numeric(s.cashRevenue),numeric(s.refunds),numeric(s.creditedPoints),numeric(s.pendingPoints),numeric(s.netServiceFees),numeric(s.unknownDateCount),numeric(s.unknownPointsCount),'累计快照；不同报告不叠加；服务费已可能抵扣积分，不能直接把积分再次加回利润。'])));
    sheets.push(sheet('Yandex快照费用明细', [['订单编号'],['报告起始日','date'],['报告截止日','date'],['费用编码'],['平台费用名称','text',45],['分类'],['净费用RUB','number']], fragments.flatMap(s=>(s.serviceComponents||[]).map(f=>[text(s.postingNumber),s.sourceFrom,s.sourceTo,f.key,f.label,f.category,numeric(f.amount)]))));
    sheets.push(sheet('Yandex快照商品明细', [['订单编号'],['报告起始日','date'],['报告截止日','date'],['SKU'],['商品名称','text',45],['平台数量','integer'],['数量来源'],['买家付款RUB','number'],['退款RUB原符号','number'],['已记积分RUB','number'],['待记积分RUB','number'],['缺日期条数','integer']], fragments.flatMap(s=>(s.items||[]).map(i=>[text(s.postingNumber),s.sourceFrom,s.sourceTo,text(i.sku),i.name,numeric(i.quantity),i.quantitySource,numeric(i.cashRevenue),numeric(i.refunds),numeric(i.creditedPoints),numeric(i.pendingPoints),numeric(i.unknownDateCount)]))));
    sheets.push(sheet('Yandex服务抵扣核对', [['流水编号','text',40],['服务日期','date'],['订单编号'],['费用明细','text',60],['净费用原符号RUB','number'],['积分抵扣RUB','number'],['恢复积分抵扣前费用RUB','number'],['说明','text',80]], entries.filter(e=>e.pointsOffset!==undefined).map(e=>[text(e.id),e.date,text(e.postingNumber),e.rawType,numeric(e.amount),numeric(e.pointsOffset),numeric(e.serviceGrossAmount),'抵扣和恢复前费用仅作核对；账本只计净费用，不能重复累加。'])));
  }
  let missing = [];
  try { missing = findMissingCosts({ entries, orders: metadata, costs }).items; } catch {}
  sheets.push(sheet('待补SKU成本', [['SKU', 'text', 26], ['商家货号'], ['商品名称', 'text', 45], ['订单数', 'integer'], ['缺成本订单数', 'integer'], ['未知日期订单数', 'integer'], ['已填其他日期成本'], ['首次下单日期', 'date'], ['末次下单日期', 'date'], ['最早缺成本日期', 'date']], missing.map(item => [text(item.sku), text(item.offerId), item.name, item.orderCount, item.missingOrderCount, item.unknownDateOrderCount, yes(item.hasCost), item.firstOrderDate, item.lastOrderDate, item.firstMissingOrderDate])));
  const summary = report.summary || {}, expense = report.expenseSummary || {}, cny = report.cnySummary || {};
  const expenseRows = (expense.rows || []).map(row => [row.name, row.outflow, row.inflow, row.netExpense, row.count, '已保存流水；花费为正、返还或收入为抵减。']);
  expenseRows.push(['已填货物成本', null, null, expense.knownCost, null, '缺失SKU成本未扣除。'], ['全部已入账净花费（含已填成本）', expense.totalOutflow, expense.totalInflow, expense.netExpenses, entries.length, '包含退款及未分配店铺费用；不含合同资金抵销。']);
  if (expense.settlement) expenseRows.push([expense.settlement.name, expense.settlement.outflow, expense.settlement.inflow, expense.settlement.netExpense, expense.settlement.count, '独立列示，不计经营花费。']);
  sheets.push(sheet('花费汇总', [['类别', 'text', 42], ['支出RUB', 'number'], ['返还或收入RUB', 'number', 24], ['净花费RUB', 'number'], ['流水条数', 'integer'], ['备注', 'text', 75]], expenseRows));
  sheets.push(sheet('金额汇总', [['项目', 'text', 40], ['RUB', 'number'], ['CNY', 'number'], ['说明', 'text', 90]], [
    ['已同步销售额', summary.sales, cny.sales, '全部已保存真实财务流水'], ['已入账净花费含已填成本', expense.netExpenses, cny.netExpenses, '未填SKU成本不扣除'], ['已填货物成本', summary.knownCost, cny.knownCost, '按现有模型的日期与数量匹配成本'], ['已同步平台净入账', summary.netAccrual, cny.netAccrual, '含资金结算调整'], ['暂估经营利润', summary.provisionalProfit, cny.profit, '不含未入账订单预测，后续费用与退款可能改变结果'], ['未分配店铺收支', summary.unallocated, null, '已含在全店汇总，不任意分摊订单'], ['汇率（1 CNY 对应 RUB）', cny.rate, null, cny.rateIsDefault ? '默认汇率' : '店铺填写汇率'],
  ]));
  if(platform==='yandex') {
    const overview=sheets.find(s=>s.name==='金额汇总');
    overview.rows[0][0]='已登记买家付款';overview.rows[4][0]='现金收支参考净额';overview.rows[4][3]='仅有日期的付款和净服务费；不代表完整利润或银行结算。积分与缺日期交易另列快照。';
    const detail=sheets.find(s=>s.name==='订单汇总');detail.columns[8].title='已登记买家付款RUB';detail.columns[17].title='现金收支参考净额RUB';
  }
  const configRows = [['店铺名称', settings.shopName], ['平台', platform], ['汇率RUB/CNY', settings.rubPerCny ?? 10], ['汇率来源', settings.rubPerCny == null ? '默认' : '用户输入'], ['订单自动同步启用', yes(snapshot.realtimeOrders?.enabled !== false)], ['订单同步间隔（秒）', snapshot.realtimeOrders?.intervalSeconds ?? 60], ['财务自动同步启用', yes(snapshot.realtimeFinance?.enabled !== false)], ['财务同步间隔（秒）', snapshot.realtimeFinance?.intervalSeconds ?? 900]];
  if (!readOnly) for (const [key, label] of [['clientId', 'Ozon Client ID'], ['businessId', 'Yandex业务ID'], ['campaignId', 'Yandex店铺ID'], ['accountId', 'WB账号ID']]) if (settings[key]) configRows.push([label, text(settings[key])]);
  sheets.push(sheet('店铺配置', [['配置项目', 'text', 35], ['值', 'text', 60]], configRows));
  const syncRows = [], coverageRows = [];
  for (const row of snapshot.financialSync || []) syncRows.push(['财务', text(row.id), time(row.created_at), row.date_from, row.date_to, '成功保存；不代表来源完整', numeric(row.evidence_bytes), '原始响应未写入Excel']);
  for (const row of snapshot.orderSync || []) {
    syncRows.push(['订单', text(row.id), time(row.created_at), row.date_from, row.date_to, row.complete ? '完整' : '部分', numeric(row.evidence_bytes), '原始响应未写入Excel']);
    for (const segment of row.coverage?.segments || []) coverageRows.push(['订单记录', text(row.id), segment.from, segment.to, segment.deliverySchema, yes(segment.complete), yes(segment.sourceComplete), numeric(segment.pages), numeric(segment.count), numeric(segment.missingDateCount), segment.errorCode, yes(segment.skipped)]);
  }
  for (const [name, list] of [['订单累计覆盖', snapshot.automaticOrderCoverage], ['财务累计覆盖', snapshot.automaticFinanceCoverage]]) for (const segment of list || []) coverageRows.push([name, '', segment.from, segment.to, segment.deliverySchema, yes(segment.complete), yes(segment.sourceComplete), numeric(segment.pages), numeric(segment.count), numeric(segment.missingDateCount), segment.errorCode, yes(segment.skipped)]);
  for (const [name, record] of [['最近财务同步', snapshot.lastSync], ['最近订单同步', snapshot.lastOrderSync]]) if (record) syncRows.push([name, '', time(record.at), record.from, record.to, record.complete === false ? '部分' : '已保存', null, '记录数：' + text(record.count) + '；来源：' + (record.source === 'automatic' ? '自动' : '手动')]);
  sheets.push(sheet('同步记录', [['同步类别'], ['记录编号'], ['同步时间（莫斯科）', 'datetime', 26], ['范围起始日', 'date'], ['范围截止日', 'date'], ['状态', 'text', 36], ['原始证据字节数', 'integer', 25], ['说明', 'text', 55]], syncRows));
  sheets.push(sheet('同步覆盖明细', [['记录类别'], ['记录编号'], ['起始日', 'date'], ['截止日', 'date'], ['履约模式'], ['完整覆盖'], ['平台来源读取成功'], ['页数', 'integer'], ['记录数', 'integer'], ['缺日期条数', 'integer'], ['错误码'], ['跳过']], coverageRows));
  const planRows = [], feeRows = [], resultRows = [];
  for (const plan of plans) {
    const input = plan.input || {}, result = plan.result || {};
    planRows.push([text(plan.id), time(plan.createdAt), time(plan.updatedAt), input.platform, input.category, input.fulfillment, text(input.sku), input.name, input.costCurrency, numeric(input.productCost), numeric(input.inboundCost), numeric(input.warehouseCost), numeric(input.rubPerCny), numeric(input.commissionPercent), input.commissionSource, numeric(input.promotionPercent), numeric(input.targetProfitAmount), input.targetProfitCurrency, numeric(input.targetMarginPercent), numeric(input.advertisingCost), numeric(input.advertisingPercent), numeric(input.advertisingReferenceSalePrice), result.minimumSalePrice, result.salePrice, result.listPrice, result.profit, result.profitCny, result.totalCost, result.marginPercent, result.maxFixedAdvertisingRub, result.advertisingProfitShortfallRub, result.fixedAdvertisingHeadroomRub, input.inboundMode==='kg'?'按公斤':'按件', numeric(input.shipping?.weightKg), result.inbound?.amountRub ?? result.breakdown?.find(part=>part.label==='头程运输')?.amount]);
    for (const fee of input.platformFees || []) feeRows.push([text(plan.id), text(input.sku), input.platform, input.category, input.fulfillment, fee.label, numeric(fee.amount), numeric(fee.percent)]);
    for (const item of result.breakdown || []) resultRows.push([text(plan.id), text(input.sku), item.label, numeric(item.amount)]);
  }
  sheets.push(sheet('定价方案', [['方案编号', 'text', 38], ['创建时间（莫斯科）', 'datetime', 25], ['更新时间（莫斯科）', 'datetime', 25], ['平台'], ['平台类目', 'text', 40], ['履约方式'], ['上架SKU', 'text', 25], ['商品名称', 'text', 40], ['成本币种'], ['产品成本', 'number'], ['头程单价（成本币种）', 'number'], ['仓库操作成本', 'number'], ['汇率RUB/CNY', 'number'], ['佣金百分比', 'number'], ['佣金来源', 'text', 35], ['成交折扣百分比', 'number'], ['每件目标利润', 'number'], ['目标利润币种'], ['旧版目标利润率%', 'number'], ['固定广告RUB/件', 'number'], ['广告百分比', 'number'], ['广告参考成交价RUB', 'number'], ['最低成交价RUB', 'number'], ['活动成交价RUB', 'number'], ['建议上架价RUB', 'number'], ['每件利润RUB', 'number'], ['每件利润CNY', 'number'], ['每件费用成本RUB', 'number'], ['倒算利润率%', 'number'], ['最高固定广告RUB/件', 'number'], ['广告利润缺口RUB', 'number'], ['固定广告余量RUB', 'number'], ['头程计价方式'], ['单件包装重量kg', 'number'], ['每件头程RUB', 'number']], planRows));
  sheets.push(sheet('平台费用档案', [['方案编号', 'text', 38], ['SKU'], ['平台'], ['平台类目', 'text', 40], ['履约方式'], ['费用明细名称', 'text', 45], ['固定RUB/件', 'number'], ['费用百分比', 'number']], feeRows));
  sheets.push(sheet('定价费用结果', [['方案编号', 'text', 38], ['SKU'], ['成本或费用项目', 'text', 40], ['RUB/件', 'number']], resultRows));
  if (platform === 'wb' && snapshot.wbFinanceReports?.length) {
    const reports = snapshot.wbFinanceReports;
    sheets.push(sheet('WB独立周报', [['周报编号'], ['文件名','text',55], ['归档时间（莫斯科）','datetime'], ['销售日开始','date'], ['销售日结束','date'], ['行数','integer'], ['原表收支净额','number'], ['币种依据'], ['用途']],
      reports.map(r => [r.reportId, r.filename, time(r.savedAt), r.saleDateFrom, r.saleDateTo, r.summary.rowCount, r.summary.netRub, r.currencyVerified ? r.currency : '文件未列币种', (snapshot.wbVerifiedPortalReports||[]).some(v=>v.reportId===r.reportId&&v.workbookSha256===r.workbookSha256)?'已核验；经营流水按报告分项去重':'独立周报，仅供核对'])));
    sheets.push(sheet('WB周报明细', [['周报编号'], ['报表行'], ['销售日','date'], ['下单日','date'], ['订单Srid'], ['SKU'], ['货号'], ['业务项目','text',38], ['具体原因','text',50], ['币种'], ['原表净额','number']],
      reports.flatMap(r => r.rows.map(row => [r.reportId, row.sequence || row.row, row.date, row.orderDate, text(row.order), text(row.sku), row.offerId, row.operation, row.reason, r.currencyVerified?r.currency:'未列', row.amountRub]))));
    sheets.push(sheet('WB周报费用分项', [['周报编号'], ['报表行'], ['金额来源'], ['平台费用项目','text',50], ['币种'], ['原表金额','number']],
      reports.flatMap(r => r.rows.flatMap(row => row.components.map(c => [r.reportId, row.sequence || row.row, c.field, c.label, r.currencyVerified?r.currency:'未列', c.amountRub])))));
  }
  return [...sheets,...restockSheets(report.orders,metadata),...ozonPricingSheets(report.orders,ozon?orderZone:undefined)];
}

export async function createBackupWorkbook(options) { return zipStreaming(workbookParts(backupSheets(options))); }

// A report-only workbook: values already carry the reconciliation model's
// actual/estimate boundary. Never rebuild calculations or load raw credentials.
export async function createReconciliationWorkbook(data) {
  if (!data || !Array.isArray(data.rows)) throw Object.assign(new Error('逐单核对导出数据格式无效。'), { status: 400 });
  const moneyValue = value => typeof value === 'number' || typeof value === 'string' ? numeric(value) : null;
  const basisNames = { estimate: '预计（未作为实际入账）', actual: '实际（已同步流水）', unavailable: '暂不可计算' };
  const cross=data.displayCurrency==='CNY';
  const currencies=cross?['CNY']:['RUB','CNY'];
  const suffixes=currencies.map(unit=>unit==='CNY'?'Cny':'');
  const amounts = [
    ['revenue', '销售收入'], ['refunds', '退款'], ['commission', '佣金'], ['logistics', '物流'],
    ['other', '其他费用或调整'], ['advertising', '广告费'], ['platformFees', '平台花费合计'],
    ['goodsCost', '已填货物成本'], ['totalExpense', '总花费（含已填成本）'],
    ['receivable', '订单平台净收款参考（未扣货物成本及公共费用）'], ['profit', '订单利润参考（未扣公共费用）'],
  ];
  const descriptions = {
    revenue: '保持逐单核对模型的销售收入口径；预计值未记入实际流水。',
    refunds: '模型列示的退款金额；按所给符号保留，未额外重复扣除。',
    commission: '平台花费明细之一，不再与平台花费合计重复相加。',
    logistics: '平台花费明细之一，不再与平台花费合计重复相加。',
    other: '平台花费明细之一，按模型保留费用返还或调整方向。',
    advertising: '平台花费中已包含的订单广告费，不再重复加到总花费。',
    platformFees: '订单平台花费合计；细项为其拆分，不应再次相加。',
    goodsCost: '按订单匹配的已填 SKU 成本；未填写部分未扣除，见缺成本 SKU。',
    totalExpense: '逐单核对模型的总花费，包含已填货物成本；不再次加总已展示的费用拆分。',
    receivable: '未扣货物成本和未关联订单的店铺公共费用；不等于平台已打款或银行实际到账。',
    profit: '包含可计算订单的实际或预计结果，尚未扣除另列的店铺公共收支；不代表最终利润。',
  };
  const operating=data.dateBasis==='order';
  const metrics=data.platform==='ozon'?ozonOperatingColumns:ozonOperatingColumns.filter(([key])=>key==='income'||key==='profit');
  const operatingColumns=operating?currencies.flatMap(currency=>metrics.map(([,label])=>[label+' '+currency,'number',24])):[];
  if(operating)operatingColumns.push(['订单利润依据','text',50]);
  const rowDefinitions = [['订单或货件编号', 'text', 30], ['下单日期', 'date'], ...operatingColumns, ['平台订单状态', 'text', 26], ['金额依据', 'text', 32], ['可计算'], ['含预计或缺成本待核'], ['估算方法', 'text', 28], ['历史样本数', 'integer'], ['商品信息（SKU及平台数量）', 'text', 85], ['缺成本 SKU', 'text', 45],
    ...currencies.flatMap(currency => amounts.map(([, title]) => [title + ' ' + currency, 'number', title.length > 15 ? 38 : 23])), ['核对备注', 'text', 95]];
  const rowValues = data.rows.map(row => {
    const missing = Array.isArray(row.missingCostSkus) ? row.missingCostSkus.filter(value => typeof value === 'string' || typeof value === 'number').map(text).join('；') : '';
    const products = (Array.isArray(row.products) ? row.products : []).map(product => `SKU：${text(product.sku)}；商家货号：${text(product.offerId)}；商品：${text(product.name)}；平台数量：${product.quantity === null || product.quantity === undefined ? '未知' : text(product.quantity)}`).join('\n');
    const remark = [row.basis === 'estimate' ? '预计金额，仅作参考，未记入实际财务流水。' : row.basis === 'actual' ? '实际金额仅代表已同步流水，后续退款和费用可能变化。' : '当前资料不足，缺少的金额留空。',
      missing ? '没有 SKU 成本，当前结果未扣该项：' + missing : '', row.profitEstimated ? '利润含预计或缺成本待核，不代表完整利润。' : '',
      ...(Array.isArray(row.notes) ? row.notes.filter(note => typeof note === 'string') : []), '平台净收款参考未扣货物成本及店铺公共费用，不是银行到账金额。'].filter(Boolean).join('；');
    const platformStatus=row.cancelledBeforeShipment?'发货前取消'+(row.status?' · '+text(row.status):''):text(row.status);
    const basisText=row.method==='inventory-restock'?'实际（可售库存成本冲回）':basisNames[row.basis]||'口径待核对';
    const methodText={'cancelled-before-shipment':'发货前取消','inventory-restock':'可售库存成本冲回'}[row.method]||text(row.method);
    const operatingValues=operating?suffixes.flatMap(suffix=>metrics.map(([key])=>moneyValue(row.operatingAmounts?.[key+suffix]))):[];
    if(operating)operatingValues.push(row.operatingNote);
    return [text(row.postingNumber), row.orderDate, ...operatingValues, platformStatus, basisText, yes(row.available), yes(row.profitEstimated), methodText, moneyValue(row.sampleCount), products, missing,
      ...suffixes.flatMap(suffix => amounts.map(([field]) => moneyValue(row[field + suffix]))), remark];
  });
  const totals = data.totals || {}, storeFees = data.storeFees || {};
  const operatingSummary=data.operatingSummary;
  const operatingRows=operatingSummary?[
    ...[['profit','订单经营利润（含预估）'],['sales','订单收入（含预估）'],['nonProductExpenses','订单支出（不含产品成本）'],['knownCost','产品成本']].map(([key,label])=>
      ['经营汇总 · '+label,moneyValue(operatingSummary[key]),moneyValue(operatingSummary[key+'Cny']),null,'按当前日期及搜索条件汇总全部未取消订单，含待核订单已有金额。店铺公共收支另列。']),
    ['经营汇总 · 未取消订单数',null,null,operatingSummary.orderCount,'含全部核对类型。'],
    ['经营汇总 · 待完整核对订单数',null,null,operatingSummary.reviewCount,'其中收款、支出或产品资料尚待补齐的订单数。'],
    ...(operatingSummary.basisFilter?[['明细核对类型',null,null,null,basisNames[operatingSummary.basisFilter]+'；仅影响明细及完整核对小计。']]:[])
  ]:[];
  const summaryRows = [
    ...operatingRows,
    ['报告用途', null, null, null, '逐单预计与实际核对视图；不是平台结算单、银行到账证明或系统还原备份。'],
    ...(data.dateBasis==='order'?[['已排除取消订单',null,null,moneyValue(data.excludedCancelledCount),'取消单实际收支另列，订单利润仅包含未取消订单。']]:[]),
    ['筛选日期', null, null, null, text(data.from) + ' 至 ' + text(data.to)],
    ['日期口径', null, null, null, data.dateBasis === 'order' ? '按下单时间' : data.dateBasis === 'accrual' ? '按入账时间' : '未提供'],
    ['汇率（1 CNY 对应 RUB）', moneyValue(data.rubPerCny), null, null, '采用本次核对模型的手填或默认汇率；导出不另取汇率。'],
    ...[['totalCount', '订单总数'], ['availableCount', '可计算订单数'], ['estimatedCount', '其中预计订单数'], ['unavailableCount', '暂不可计算订单数']].map(([field, title]) => [title, null, null, moneyValue(totals[field]), '保留核对模型的计数；预计口径不能据此认定已实际完成入账。']),
    ...amounts.map(([field, title]) => ['完整核对小计 · ' + title, moneyValue(totals[field]), moneyValue(totals[field + 'Cny']), null, descriptions[field]]),
    ['店铺公共支出（单列）', moneyValue(storeFees.expenses), moneyValue(storeFees.expensesCny), null, '未关联订单的店铺支出，不任意分摊到每个订单。'],
    ['店铺公共收入（单列）', moneyValue(storeFees.income), moneyValue(storeFees.incomeCny), null, '未关联订单的店铺收入或返还，保持模型口径。'],
    ['店铺公共收支净额（单列）', moneyValue(storeFees.net), moneyValue(storeFees.netCny), null, '保留模型原符号；公共收支与订单核对结果分别列示。'],
    ['未知金额', null, null, null, '空白表示未取得或不可计算；明确的 0 才显示为零，不以零替代未知。'],
    ['金额与收益', null, null, null, '实际与预计逐单标明。销售收入、平台费用、货物成本和利润按现有核对模型输出，所有拆分项不可再重复累计。'],
  ];
  for (const note of Array.isArray(data.notes) ? data.notes : []) if (typeof note === 'string') summaryRows.push(['核对模型说明', null, null, null, note]);
  const profitSheets = [];
  if(data.operatingDays){
    const fields=[['effectiveSales','有效订单销售额'],['sales','订单收入（含预估）'],['nonProductExpenses','订单支出（不含产品成本）'],
      ['knownCost','已计产品成本'],['profit','订单利润（含预估）'],['storeNetExpense','店铺公共净支出'],['afterStoreProfit','店铺经营净额']];
    const dates=data.operatingDays.flatMap(day=>currencies.map(currency=>{
      const suffix=currency==='CNY'?'Cny':'';
      return [day.date,currency,day.effectiveOrderCount,day.missingEffectiveSalesCount,day.estimatedOrderCount,day.missingOrderCount,
        ...fields.map(([key])=>moneyValue(day[key+suffix]))];
    }));
    profitSheets.push(sheet('每日销售与利润',[['下单日期','date'],['币种'],['有效订单数','integer'],['有效销售额待核单数','integer'],
      ['可估订单数','integer'],['待估订单数','integer'],...fields.map(([,label])=>[label,'number',24])],dates));
    const differences=data.operatingDays.flatMap(day=>(day.salesReconciliation?.rows||[]).map(part=>
      [day.date,part.label,part.orderCount,moneyValue(part.amount),moneyValue(part.amountCny)]));
    if(differences.length)profitSheets.push(sheet('每日销售额差额明细',[['下单日期','date'],['差额原因','text',55],['涉及订单数','integer'],
      ...(cross?[]:[['收入与有效销售额差额 RUB','number',27]]),['收入与有效销售额差额 CNY','number',27]],cross?differences.map(([date,label,count,,cny])=>[date,label,count,cny]):differences));
  }
  if(data.profitBridge){
    const groups = [['booked','已入账'],['pending','暂入账预估增量'],['total','已入账及暂估合计']];
    const columns = [['口径','text',22],['币种','text',10],['订单销售额','number'],['订单净花费','number'],['订单利润','number'],
      ['其中净退款','number'],['其中佣金','number'],['其中物流','number'],['其中广告','number'],['其中其他收支净支出','number'],['其中已填货物成本','number'],
      ['店铺公共净支出','number',24],['扣店铺公共收支后利润','number',26],['取消订单实际净损益','number',26]];
    const keys=['sales','netExpenses','profit','refundNet','commission','logistics','advertising','other','knownCost'];
    const values=groups.flatMap(([key,label])=>currencies.map(currency=>{
      const suffix=currency==='CNY'?'Cny':'';
      return [label,currency,...keys.map(field=>moneyValue(data.profitBridge[key][field+suffix])),
        ...['storeNetExpense','afterStoreProfit','cancelledOrderNet'].map(field=>key==='total'?moneyValue(data.profitBridge[field+suffix]):null)];
    }));
    profitSheets.push(sheet('店铺利润核对',columns,values));
    summaryRows.push(['店铺利润核对口径',null,null,null,'订单销售额减订单净花费得到订单利润。合计行另列期间店铺公共净支出及扣除后的利润。人民币金额按卢布原值分别换算，可能存在分位舍入。']);
    for(const [key,label] of [['estimatedOrderCount','可估订单数'],['missingOrderCount','缺资料未估订单数'],['excludedOrderCount','取消或退货排除预估单数'],['missingCostSkuCount','待补成本 SKU 数']]){
      summaryRows.push(['店铺利润核对 · '+label,null,null,moneyValue(data.profitBridge[key]),null]);
    }
  }
  return zipStreaming(workbookParts([
    sheet('逐单预计与实际核对', rowDefinitions, rowValues),
    sheet('汇总与口径', [['项目', 'text', 58], ...(cross?[]:[['RUB','number']]), ['CNY', 'number'], ['数量', 'integer'], ['说明', 'text', 110]], cross?summaryRows.map(([label,rub,cny,count,note])=>[label,label==='汇率（1 CNY 对应 RUB）'?rub:cny,count,note]):summaryRows),
    ...restockSheets(data.rows).map(s=>cross?{...s,columns:s.columns.map(c=>({...c,title:c.title.replaceAll('RUB','CNY')}))}:s),
    ...ozonPricingSheets(data.rows).map(s=>cross?{...s,columns:s.columns.map(c=>({...c,title:c.title.replaceAll('RUB','CNY')}))}:s),
    ...profitSheets,
  ]));
}
