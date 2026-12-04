import test from 'node:test';
import assert from 'node:assert/strict';
import { inflateRawSync } from 'node:zlib';
import { createReconciliationWorkbook } from '../src/xlsx-backup.mjs';
import { buildOrderReconciliation } from '../src/order-reconciliation.mjs';
import { buildReport } from '../src/accounting.mjs';

function filesIn(buffer) {
  const files = new Map();
  for (let at = 0; buffer.readUInt32LE(at) === 0x04034b50;) {
    const nameLength = buffer.readUInt16LE(at + 26), extraLength = buffer.readUInt16LE(at + 28), size = buffer.readUInt32LE(at + 18);
    const name = buffer.subarray(at + 30, at + 30 + nameLength).toString();
    const start = at + 30 + nameLength + extraLength;
    files.set(name, inflateRawSync(buffer.subarray(start, start + size)).toString());
    at = start + size;
  }
  return files;
}
const unxml = value => value.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&apos;', "'").replaceAll('&amp;', '&');
function rowsOf(xml) {
  const rows = [...xml.matchAll(/<row r="(\d+)"[^>]*>([\s\S]*?)<\/row>/g)].map(([, , content]) => Object.fromEntries([...content.matchAll(/<c r="([A-Z]+)\d+"([^>]*)>([\s\S]*?)<\/c>/g)].map(([, column, attributes, body]) => [column, attributes.includes('inlineStr') ? unxml(body.match(/<t[^>]*>([\s\S]*?)<\/t>/)?.[1] || '') : Number(body.match(/<v>([^<]+)<\/v>/)?.[1])])));
  const headings = rows.shift();
  return rows.map(row => Object.fromEntries(Object.entries(headings).map(([column, title]) => [title, row[column]])));
}
const fields = ['revenue', 'refunds', 'commission', 'logistics', 'other', 'advertising', 'platformFees', 'goodsCost', 'totalExpense', 'receivable', 'profit'];
const withCny = row => ({ ...row, ...Object.fromEntries(fields.map(field => [field + 'Cny', row[field] == null ? null : row[field] / 10])) });
test('Ozon Excel preserves the date-view sales and profit for a partial order and daily totals',async()=>{
  const date='2026-11-26';
  const report={platform:'ozon',dateBasis:'order',from:date,to:date,cnySummary:{rate:10},orders:[{
    postingNumber:'pending',orderDate:date,orderStatus:'processing',missingCostSkus:['AA'],
    estimate:{available:false},operatingAmounts:{effectiveSales:120,effectiveSalesCny:12,income:null,incomeCny:null,profit:-6,profitCny:-0.6,profitPartial:true}
  }],trend:[{date,orderAmounts:{effectiveSales:120,effectiveSalesCny:12,sales:null,profit:-6,profitCny:-0.6,knownCost:0,
    knownCostCny:0,effectiveOrderCount:1,missingEffectiveSalesCount:0,estimatedOrderCount:0,missingOrderCount:1}}]};
  const files=filesIn(await createReconciliationWorkbook(buildOrderReconciliation(report,{includeDays:true})));
  const [row]=rowsOf(files.get('xl/worksheets/sheet1.xml'));
  assert.equal(row['有效订单销售额 RUB'],120);assert.equal(row['订单收入（含预估） RUB'],undefined);
  assert.equal(row['订单利润（含预估） RUB'],-6);assert.match(row['订单利润依据'],/部分金额待核/);assert.match(row['订单利润依据'],/AA/);
  const [, id]=files.get('xl/workbook.xml').match(/name="每日销售与利润" sheetId="(\d+)"/);
  const [rub,cny]=rowsOf(files.get('xl/worksheets/sheet'+id+'.xml'));
  assert.equal(rub['订单利润（含预估）'],-6);assert.equal(rub['订单收入（含预估）'],undefined);assert.equal(rub['已计产品成本'],0);
  assert.equal(cny['有效订单销售额'],12);assert.equal(cny['订单利润（含预估）'],-0.6);
  assert.equal(buildOrderReconciliation(report,{basis:'actual',includeDays:true}).operatingDays,undefined);
});
function fixture() {
  const actual = withCny({ postingNumber: '0001234567890123456789', orderDate: '2026-11-20', status: 'delivered', basis: 'actual', available: true, profitEstimated: true, method: null, sampleCount: null, missingCostSkus: ['=HYPERLINK("bad")', '000099'], products: [{ sku: '000000123456789012345', offerId: '=1+1', name: '<AA> & battery', quantity: 2 }], notes: ['实际已入账但没有完整 SKU 成本。'], revenue: 200, refunds: 20, commission: 15, logistics: 10, other: -2, advertising: 5, platformFees: 28, goodsCost: 40, totalExpense: 88, receivable: 152, profit: 112, apiKey: 'NEVER_EXPORT_ROW_SECRET' });
  const estimated = withCny({ postingNumber: 'pending', orderDate: '2026-11-21', status: 'awaiting', basis: 'estimate', available: true, profitEstimated: true, method: 'sku-history', sampleCount: 3, missingCostSkus: [], products: [{ sku: '00-A', offerId: '', name: 'Fixture', quantity: null }], revenue: 300, refunds: 0, commission: 30, logistics: 20, other: 5, advertising: 10, platformFees: 65, goodsCost: 80, totalExpense: 145, receivable: 235, profit: 155 });
  const unknown = withCny({ postingNumber: 'cancelled', status: 'cancelled', basis: 'unavailable', available: false, profitEstimated: false, products: [], missingCostSkus: [], ...Object.fromEntries(fields.map(field => [field, null])) });
  return { rows: [actual, estimated, unknown], totals: { ...withCny({ revenue: 500, refunds: 20, commission: 45, logistics: 30, other: 3, advertising: 15, platformFees: 93, goodsCost: 120, totalExpense: 233, receivable: 387, profit: 267 }), totalCount: 3, availableCount: 2, estimatedCount: 1, unavailableCount: 1 }, storeFees: { expenses: 50, income: 2, net: -48, expensesCny: 5, incomeCny: .2, netCny: -4.8 }, rubPerCny: 10, from: '2026-11-20', to: '2026-11-22', dateBasis: 'order', notes: ['核对范围模型说明。'], credentials: { apiKey: 'NEVER_EXPORT_TOP_SECRET' } };
}

test('shop profit worksheet uses the same order and shared expense groups as the dashboard and honors the scope',async()=>{
  const date='2026-11-21', historical='2026-11-18';
  const lines=(postingNumber,day)=>[['sale',100],['logistics',-2],['commission',-8]].map(([category,amount])=>({
    id:postingNumber+category,category,amount,sku:'A',quantity:1,postingNumber,date:day,
  }));
  const history=['h1','h2','h3'].flatMap(id=>lines(id,historical));
  const posting=(id)=>({postingNumber:id,orderDate:date,status:'processing',products:[{sku:'A',quantity:1,orderSales:'100'}]});
  const report=buildReport({
    platform:'ozon',dateBasis:'order',from:date,to:date,orders:[posting('paid'),posting('estimated')],
    entries:[...history,...lines('paid',date),{id:'ad',category:'other',amount:-15,date,rawType:'54: ads'}],
    costs:[{sku:'A',unitCost:10,currency:'RUB',effectiveFrom:historical}],
  });
  const data=buildOrderReconciliation(report);
  const files=filesIn(await createReconciliationWorkbook(data));
  const [, sheetId]=files.get('xl/workbook.xml').match(/name="店铺利润核对" sheetId="(\d+)"/);
  const rows=rowsOf(files.get('xl/worksheets/sheet'+sheetId+'.xml'));
  assert.equal(rows.length,6);
  const total=rows.find(row=>row['口径']==='已入账及暂估合计'&&row['币种']==='RUB');
  assert.deepEqual([total['订单销售额'],total['订单净花费'],total['订单利润'],total['店铺公共净支出'],total['扣店铺公共收支后利润']],[200,40,160,15,145]);
  assert.equal(rows.find(row=>row['口径']==='已入账及暂估合计'&&row['币种']==='CNY')['扣店铺公共收支后利润'],14.5);
  assert.equal(rows.find(row=>row['口径']==='暂入账预估增量'&&row['币种']==='RUB')['扣店铺公共收支后利润'],undefined);
  const filtered=filesIn(await createReconciliationWorkbook(buildOrderReconciliation(report,{basis:'actual'})));
  assert.doesNotMatch(filtered.get('xl/workbook.xml'),/店铺利润核对/);
});

for(const platform of ['ozon','wb','yandex'])test(platform+' operating total includes posted costs of partially reconciled orders and stays separate from filtered subtotals',async()=>{
  const amounts={sales:31,nonProductExpenses:9.5,knownCost:2,profit:19.5,salesCny:31,nonProductExpensesCny:9.5,knownCostCny:2,profitCny:19.5};
  const report={platform,displayCurrency:'CNY',dateBasis:'order',cnySummary:{rate:1},orders:[
    {postingNumber:'whole',sales:31,operatingAccrual:25,knownCost:2,profit:23,refunds:0,commission:-6,logistics:0,other:0},
    {postingNumber:'partial',estimate:{available:false},operatingAmounts:{profit:-3.5,profitCny:-3.5,profitPartial:true}},
    {postingNumber:'cancel',cancelledOrder:true}],
    ...(platform==='yandex'?{operatingForecast:{orderOnly:amounts}}:{profitBridge:{total:amounts}})};
  const model=buildOrderReconciliation(report,{basis:'actual'});
  assert.equal(model.rows.length,1);
  assert.equal(model.totals.profit,23);
  assert.deepEqual(model.operatingSummary,{...amounts,reviewCount:1,orderCount:2,basisFilter:'actual'});
  const files=filesIn(await createReconciliationWorkbook(model));
  const summary=rowsOf(files.get('xl/worksheets/sheet2.xml'));
  assert.equal(summary[0]['项目'],'经营汇总 · 订单经营利润（含预估）');
  assert.equal(summary[0].CNY,19.5);assert.ok(!('RUB' in summary[0]));
  assert.equal(summary.find(row=>row['项目']==='完整核对小计 · 订单利润参考（未扣公共费用）').CNY,23);
  assert.equal(summary.find(row=>row['项目']==='经营汇总 · 待完整核对订单数')['数量'],1);
  assert.match(summary.find(row=>row['项目']==='明细核对类型')['说明'],/实际/);
  assert.equal(buildOrderReconciliation({...report,dateBasis:'accrual'}).operatingSummary,null);
});

test('reconciliation workbook identifies confirmed cancellations and keeps the actual fee',async()=>{
  const data=fixture();
  data.rows=[withCny({...data.rows[0],cancelledBeforeShipment:true,status:'CANCELLED',revenue:0,goodsCost:0,logistics:8.25,profit:-8.25})];
  const files=filesIn(await createReconciliationWorkbook(data));
  const [row]=rowsOf(files.get('xl/worksheets/sheet1.xml'));
  assert.equal(row['平台订单状态'],'发货前取消 · CANCELLED');
  assert.equal(row['金额依据'],'实际（已同步流水）');
  assert.equal(row['物流 RUB'],8.25);assert.equal(row['已填货物成本 RUB'],0);assert.equal(row['订单利润参考（未扣公共费用） RUB'],-8.25);
});
test('Ozon pricing sheet distinguishes order totals from item evidence and leaves missing subsidies empty',async()=>{
  const data=fixture();
  data.rows=[{...data.rows[0],ozonPricing:{sellerAmount:123,buyerAmount:100,subsidyAmount:null,discountPoints:0,lines:[{sku:'00009',sellerAmount:123,buyerAmount:100}]}}];
  const files=filesIn(await createReconciliationWorkbook(data));
  const [total,line]=rowsOf(files.get('xl/worksheets/sheet3.xml'));
  assert.equal(total['范围'],'订单合计');assert.equal(total['卖家销售额 RUB'],123);assert.equal(total['买家成交金额 RUB'],100);
  assert.equal(total['平台补贴 RUB'],undefined);assert.equal(total['折扣积分 RUB'],0);assert.equal(line.SKU,'00009');
});
test('Excel separates a documented sellable receipt and credited original cost from cash receipts',async()=>{
  const data=fixture();
  const receipt={documentId:'00012',source:'manual.official-sellable-document',actorName:'仓管',date:'2026-11-21',sku:'0009',quantity:2};
  data.rows=[withCny({...data.rows[0],method:'inventory-restock',restockEvents:[receipt],restockCredits:[{...receipt,unitCostRub:15,amountRub:30}],revenue:0,goodsCost:-30,profit:30})];
  const files=filesIn(await createReconciliationWorkbook(data));
  const [credit]=rowsOf(files.get('xl/worksheets/sheet3.xml')),[doc]=rowsOf(files.get('xl/worksheets/sheet4.xml'));
  assert.deepEqual([credit.SKU,credit['冲回件数'],credit['冲回货物成本 RUB'],credit['原单位成本 RUB']],['0009',2,30,15]);
  assert.deepEqual([doc['登记人'],doc['凭证编号']],['仓管','00012']);
});
test('reconciliation workbook preserves model amounts, unknown blanks, actual versus estimated basis and independent public fees', async () => {
  const files = filesIn(await createReconciliationWorkbook(fixture()));
  const workbook = files.get('xl/workbook.xml');
  assert.match(workbook, /name="逐单预计与实际核对"/);
  assert.match(workbook, /name="汇总与口径"/);
  const [actual, estimated, unknown] = rowsOf(files.get('xl/worksheets/sheet1.xml'));
  assert.equal(actual['订单或货件编号'], '0001234567890123456789');
  assert.equal(actual['金额依据'], '实际（已同步流水）');
  assert.equal(actual['含预计或缺成本待核'], '是');
  assert.equal(actual['退款 RUB'], 20);
  assert.equal(actual['其他费用或调整 RUB'], -2);
  assert.equal(actual['订单平台净收款参考（未扣货物成本及公共费用） RUB'], 152);
  assert.equal(actual['订单利润参考（未扣公共费用） RUB'], 112);
  assert.equal(actual['订单利润参考（未扣公共费用） CNY'], 11.2);
  assert.match(actual['核对备注'], /实际已入账但没有完整 SKU 成本/);
  assert.equal(estimated['金额依据'], '预计（未作为实际入账）');
  assert.equal(estimated['退款 RUB'], 0);
  assert.equal(estimated['历史样本数'], 3);
  assert.match(estimated['商品信息（SKU及平台数量）'], /平台数量：未知/);
  assert.equal(unknown['金额依据'], '暂不可计算');
  assert.equal(unknown['可计算'], '否');
  assert.equal(unknown['销售收入 RUB'], undefined);
  assert.equal(unknown['订单利润参考（未扣公共费用） CNY'], undefined);
  const summary = new Map(rowsOf(files.get('xl/worksheets/sheet2.xml')).map(row => [row['项目'], row]));
  assert.equal(summary.get('完整核对小计 · 订单利润参考（未扣公共费用）').RUB, 267);
  assert.equal(summary.get('完整核对小计 · 订单利润参考（未扣公共费用）').CNY, 26.7);
  assert.equal(summary.get('店铺公共收支净额（单列）').RUB, -48);
  assert.equal(summary.get('店铺公共收支净额（单列）').CNY, -4.8);
  assert.equal(summary.get('订单总数')['数量'], 3);
  assert.equal(summary.get('可计算订单数')['数量'], 2);
  assert.equal(summary.get('其中预计订单数')['数量'], 1);
  assert.match(summary.get('完整核对小计 · 订单平台净收款参考（未扣货物成本及公共费用）')['说明'], /不等于平台已打款或银行实际到账/);
});

test('reconciliation Excel emits safe text SKUs and omits unlisted secret fields while empty exports keep headers and unknown totals blank', async () => {
  const source = fixture();
  const files = filesIn(await createReconciliationWorkbook(source));
  const xml = [...files.values()].join('');
  assert.doesNotMatch(xml, /NEVER_EXPORT_|<f[ >]|externalLink|vbaProject/);
  assert.match(xml, /=HYPERLINK\(&quot;bad&quot;\)/);
  assert.match(xml, /SKU：000000123456789012345/);
  assert.match(xml, /商家货号：=1\+1/);
  assert.match(xml, /&lt;AA&gt; &amp; battery/);
  assert.match(files.get('xl/worksheets/sheet1.xml'), /state="frozen"/);
  const empty = filesIn(await createReconciliationWorkbook({ rows: [], totals: { totalCount: 0, availableCount: 0, estimatedCount: 0, unavailableCount: 0 }, notes: [] }));
  assert.match(empty.get('xl/worksheets/sheet1.xml'), /dimension ref="A1:[A-Z]+1"/);
  const rows = rowsOf(empty.get('xl/worksheets/sheet2.xml'));
  assert.equal(rows.find(row => row['项目'] === '订单总数')['数量'], 0);
  assert.equal(rows.find(row => row['项目'] === '完整核对小计 · 销售收入').RUB, undefined);
  assert.equal(rows.find(row => row['项目'] === '店铺公共支出（单列）').RUB, undefined);
});
