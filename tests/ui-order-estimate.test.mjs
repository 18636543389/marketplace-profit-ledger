import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';

const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
function fixture() {
  const elements = new Map();
  const element = selector => {
    if (!elements.has(selector)) elements.set(selector, {value:'', innerHTML:'', dataset:{}, addEventListener(){}, querySelector:element, querySelectorAll:()=>[], classList:{add(){},remove(){},toggle(){}}, setAttribute(){}, removeAttribute(){}, showModal(){this.open=true;}});
    return elements.get(selector);
  };
  const context = vm.createContext({console, URL, URLSearchParams, Intl, Date, Map, Set, WeakMap, setTimeout, clearTimeout, setInterval, clearInterval, document:{querySelector:element,querySelectorAll:()=>[],addEventListener(){}}, window:{addEventListener(){}}, location:{pathname:'/',hash:'',origin:'http://localhost'}, localStorage:{getItem:()=>null,setItem(){}}});
  vm.runInContext(source.slice(0,source.lastIndexOf('init();')),context);
  const run = code => vm.runInContext(code,context);
  run(`state.data={shop:{platform:'ozon'}};state.dateBasis='order';globalThis.order={postingNumber:'pending-1',orderDate:'2026-11-25',date:'2026-11-25',items:[{sku:'A',quantity:2}],flags:['not_accrued'],entries:[],netAccrual:null,profit:null,estimate:{available:true,method:'sku-history',historicalSampleCount:3,sales:200,commission:20,logistics:6,other:4,advertising:0,knownCost:40,netBeforeCost:170,netBeforeCostCny:17,netExpenses:70,profit:130,profitCny:13,missingCostSkuCount:0}};`);
  return {run, element};
}

test('order list shows noncancelled postings by default and opens cancelled documents separately',()=>{
  const f=fixture();
  f.run("state.report={dateBasis:'order',orders:[order,{...order,postingNumber:'cancel',cancelledOrder:true},{...order,postingNumber:'returned',orderStatus:'returned'}],summary:{orderCount:2,excludedCancelledCount:1}}");
  assert.match(f.run('ordersView()'),/查看已取消 1 单/);
  assert.match(f.run('ordersView()'),/data-order="returned"/);
  assert.doesNotMatch(f.run('ordersView()'),/data-order="cancel"/);
  f.run('state.showCancelledOrders=true');
  assert.match(f.run('ordersView()'),/data-order="cancel"/);
  assert.doesNotMatch(f.run('ordersView()'),/data-order="pending-1"/);
  f.run("state.report.dateBasis='accrual'");
  assert.match(f.run('ordersView()'),/data-order="pending-1"/);
});

test('Ozon order list shows the effective sale, estimated profit and operating income before settlement columns',()=>{
  const f=fixture();f.run(`order.operatingAmounts={effectiveSales:105,income:125,profit:-12.50,profitPartial:true};order.ozonPricing={sellerAmount:105,source:'ozon.finance.accrual.by-day'}`);
  const html=f.run('orderTable([order],true)');
  const headers=html.slice(0,html.indexOf('</thead>'));
  assert.ok(headers.indexOf('有效订单销售额')<headers.indexOf('订单利润（含预估）'));
  assert.ok(headers.indexOf('订单收入（含预估）')<headers.indexOf('核算状态'));
  assert.match(html,/₽ 105\.00.*平台财务流水/);
  assert.match(html,/-12\.50 .*已知小计 · 待核/);
  assert.match(html,/₽ 125\.00/);
  f.run('order.operatingAmounts={effectiveSales:null,income:null,profit:null,profitPartial:true}');
  assert.doesNotMatch(f.run('orderTable([order])'),/105\.00|125\.00|130\.00/);
});

test('WB order list and detail use the assembly order ID while preserving the RID for reconciliation and clicks',()=>{
  const f=fixture();
  f.run("state.data.shop.platform='wb'; order.postingNumber='e5.rdc9.0.0'; order.marketplaceOrderId='90071992547409912';");
  const list=f.run('orderTable([order])');
  assert.match(list,/data-order="e5\.rdc9\.0\.0"[^>]*>WB 发货单 90071992547409912</);
  assert.match(list,/SKU A/);
  f.run('renderOrderDetail(order)');
  assert.match(f.element('#order-detail').innerHTML,/<h2>WB 发货单 90071992547409912<\/h2>/);
  assert.match(f.element('#order-detail').innerHTML,/财务对账 RID e5\.rdc9\.0\.0/);
  f.run('delete order.marketplaceOrderId');
  assert.match(f.run('orderTable([order])'),/>WB 对账 RID e5\.rdc9\.0\.0</);
});

test('WB sales and return reference keeps missing currencies and amounts visible separately from official settlement',()=>{
  const f=fixture();
  const html=f.run(`wbSalesReferenceView([{kind:'return',saleId:'R123',date:'2026-10-27',sku:'321',priceWithDisc:0,forPay:'-51.04',currency:null}])`);
  assert.match(html,/退货/);assert.match(html,/币种未列/);assert.match(html,/参考应付/);assert.match(html,/>0<\/td><td class="num">—<\/td>/);
  assert.match(html,/-51\.04/);assert.doesNotMatch(html,/₽|RUB/);
});
test('Ozon order sales card follows the applied date basis; the order shows separate seller, buyer and subsidy amounts',()=>{
  const f=fixture();f.run("order.ozonPricing={sellerAmount:105,buyerAmount:85,subsidyAmount:null,discountPoints:0,coInvestment:null,lines:[{sku:'<A>',sellerAmount:105,buyerAmount:85}]};globalThis.salesReport={platform:'ozon',orderSales:{sellerAmount:105,sellerAmountCny:10.5,effectiveOrderCount:2,excludedOrderCount:1,missingSellerCount:1},summary:{sales:75}}");
  const card=f.run('effectiveOrderSalesMetrics(salesReport)');assert.match(card,/有效订单销售额/);assert.match(card,/105\.00/);assert.match(card,/同期销售入账.*75\.00/);assert.match(card,/已知小计/);
  assert.match(card,/全部货件 3 个（按货件号计）<br>有效 2 个 · 已取消 1 个/);
  assert.match(card,/账期按莫斯科时间划分/);
  f.run("salesReport.orderTimeZone='Asia/Shanghai'");
  assert.match(f.run('effectiveOrderSalesMetrics(salesReport)'),/账期按北京时间划分/);
  const details=f.run('ozonPriceDetails(order)');assert.match(details,/&lt;A&gt;/);assert.match(details,/买家成交金额/);assert.match(details,/85\.00/);assert.match(details,/待平台回传/);assert.match(details,/0\.00/);
  assert.doesNotMatch(details,/Оплачено покупателем/);
  f.run("state.data.settings={ozonSellerMarket:'ru'}");
  const domestic=f.run('ozonPriceDetails(order)');
  assert.match(domestic,/新版下载报表.*Оплачено покупателем/);
  assert.match(domestic,/сумма для расчёта тарифа/);
  f.run("state.data.settings.ozonSellerMarket='cn'");
  assert.doesNotMatch(f.run('ozonPriceDetails(order)'),/Оплачено покупателем/);
  assert.match(f.run('orderTable([order])'),/卖家销售额/);
  f.run('salesReport.ozonOrderSales={...salesReport.orderSales,shopCount:2,sellerAmount:321}');
  const portfolio=f.run('effectiveOrderSalesMetrics(salesReport,true)');assert.match(portfolio,/所选 Ozon 店铺有效订单销售额/);assert.match(portfolio,/321\.00/);assert.match(portfolio,/2 家/);
  assert.doesNotMatch(portfolio,/全部货件|账期按/);
  f.run("state.dateBasis='accrual'");assert.equal(f.run('effectiveOrderSalesMetrics(salesReport)'),'');
});

test('Yandex order-date sales display unpaid orders and preserve the booked payment reference', () => {
  const f = fixture();
  f.run(`state.data.shop.platform='yandex'; state.report={platform:'yandex',dateBasis:'order',
    summary:{sales:0},orderSales:{effectiveOrderCount:6,excludedOrderCount:2,missingSellerCount:2,
    refundReviewCount:1,unknownStatusCount:3,sellerAmount:180,sellerAmountCny:18}}`);
  const card = f.run('effectiveOrderSalesMetrics(state.report)');
  assert.match(card, /有效订单销售额/);
  assert.match(card, /class="unit">₽<\/span>180\.00/);
  assert.match(card, /有效订单 6 单 · 已取消 2 单/);
  assert.match(card, /3 单状态待核，暂未计入/);
  assert.match(card, /2 单销售额待核，当前为已知小计/);
  assert.match(card, /其中 1 单退货或退款待核/);
  assert.match(card, /买家付款（已登记） ₽ 0\.00/);
  const yuan = f.run('yuanSummaryView({sales:0})');
  assert.match(yuan, /有效订单销售额<\/dt><dd>¥ 18\.00/);
  assert.match(yuan, /买家付款（已登记）<\/dt><dd class="">¥ 0\.00/);
  f.run("state.report.orderSales.sellerAmount=null; state.report.orderSales.sellerAmountCny=null; state.report.orderSales.missingSellerCount=6");
  assert.match(f.run('effectiveOrderSalesMetrics(state.report)'), /class="unit">₽<\/span>—/);
  assert.doesNotMatch(f.run('effectiveOrderSalesMetrics(state.report)'), /当前为已知小计/);
  f.run("state.report.orderSales.sellerAmount=0; state.report.orderSales.sellerAmountCny=0; state.report.orderSales.effectiveOrderCount=0; state.report.orderSales.missingSellerCount=0");
  assert.match(f.run('effectiveOrderSalesMetrics(state.report)'), /class="unit">₽<\/span>0\.00/);
  f.run("state.report.dateBasis='accrual'");
  assert.equal(f.run('effectiveOrderSalesMetrics(state.report)'), '');
  assert.doesNotMatch(f.run('yuanSummaryView({sales:0})'), /有效订单销售额/);
});

test('selected Ozon and Yandex shops have separate effective sales cards and settlement views', () => {
  const f=fixture();
  f.run(`state.portfolio={dateBasis:'order',shops:[{platform:'yandex',summary:{profit:1}}],
    ozonOrderSales:{shopCount:1,effectiveOrderCount:1,excludedOrderCount:0,sellerAmount:44,sellerAmountCny:4.4},
    yandexOrderSales:{shopCount:2,effectiveOrderCount:2,excludedOrderCount:1,sellerAmount:66,sellerAmountCny:8}}`);
  const html = f.run('effectiveOrderSalesMetrics(state.portfolio,true)');
  assert.match(html, /所选 Ozon 店铺有效订单销售额[\s\S]*44\.00/);
  assert.match(html, /所选 Yandex 店铺有效订单销售额[\s\S]*66\.00/);
  assert.match(f.run('yuanSummaryView({sales:3},true)'), /所选 Yandex 店铺有效订单销售额<\/dt><dd>¥ 8\.00/);
  f.run("state.portfolio.dateBasis='accrual'");
  assert.equal(f.run('effectiveOrderSalesMetrics(state.portfolio,true)'), '');
});

test('WB list and detail show the known order amount independently of settlement with a matching sort value',()=>{
  const f=fixture();
  f.run("state.data.shop.platform='wb';order.wbOrderAmount=186.80;order.platformProducts=[{sku:'B',orderSales:'186.80',orderSalesSource:'wb.marketplace.price.cnyRate',wbMarketplacePrice:{original:{amount:'18.68',currencyCode:156}}}];order.estimate={available:false,missingFee:true}");
  assert.match(f.run('orderTable([order],true)'),/订单参考价（RUB）/);
  assert.match(f.run('orderTable([order],true)'),/186\.80.*人民币买家折后参考价按店铺汇率折算/);
  assert.equal(f.run('sortValues.orders.wbOrderAmount(order)'),186.8);
  assert.equal(f.run('sortValues.orders.sales(order)'),null);
  f.run('renderOrderDetail(order)');
  const text=f.element('#order-detail').innerHTML;
  assert.match(text,/买家折后参考价 18\.68 CNY/);
  assert.match(text,/预计净收款与利润待核/);
  assert.match(text,/入账流水 · 0 笔/);
});

test('WB partial settlement evidence stays separate from posted ledger amounts in the order detail',()=>{
  const f=fixture();
  f.run("state.data.shop.platform='wb';order.wbPendingSettlement={entries:[{date:'2026-10-29',label:'WB 物流',rrdId:'10',amount:'-19.25'}],archived:[],conflictCount:0};renderOrderDetail(order)");
  const html=f.element('#order-detail').innerHTML;
  assert.match(html,/WB 财务接口已返回明细 · 待完整入账/);
  assert.match(html,/2026-10-29<\/td><td>WB 物流<\/td><td>10<\/td><td class="num">-19.25/);
  assert.match(html,/入账流水 · 0 笔/);
});

test('cross-border WB order reference and cost use seller CNY and keep the buyer RUB quote in details',()=>{
  const f=fixture();
  f.run(`state.data.shop.platform='wb';state.data.settings={wbSellerMarket:'cn',rubPerCny:10};
    Object.assign(order,{wbOrderAmount:309,registeredSkuCost:{amount:95,hasPrice:true,missingSkus:[]},
      estimate:{available:false,missingFee:true},platformProducts:[{sku:'A',quantity:1,orderSales:'309.00',
      orderSalesSource:'wb.marketplace.convertedPrice.cnyRate',wbSellerPrice:{amount:'30.90',currency:'CNY'},
      wbMarketplacePrice:{original:{amount:'403.00',currencyCode:643},converted:{amount:'30.90',currencyCode:156}}}]})`);
  const list=f.run('orderTable([order])');
  for(const expected of ['订单参考价（CNY）','¥ 30.90','¥ 9.50','扣货物成本后 ¥ 21.40'])assert.ok(list.includes(expected));
  f.run('renderOrderDetail(order)');
  const drawer=f.element('#order-detail').innerHTML;
  assert.match(drawer,/订单原币参考价 30.90 CNY/);
  assert.match(drawer,/403.00 RUB/);
  assert.doesNotMatch(drawer,/¥ 40.30/);
  f.run("state.data.settings.wbSellerMarket='ru'");
  assert.match(f.run('orderTable([order])'),/订单参考价（RUB）/);
});

test('Yandex CNY shop metrics use converted amounts, while portfolio and domestic metrics retain rubles',()=>{
  const f=fixture();f.run("state.data.shop.platform='yandex';state.data.settings={yandexSellerMarket:'',yandexBusinessCurrency:'CNY',rubPerCny:10}");
  assert.match(f.run("shopMetric('收入',309,'','trend')"),/unit">¥<\/span>30\.90/);
  f.run("state.view='portfolio'");assert.match(f.run("metric('合计',309,'','trend')"),/unit">₽<\/span>309\.00/);
  f.run("state.view='orders';state.data.settings.yandexSellerMarket='ru'");assert.equal(f.run('yuanShop()'),false);
  const ledger=f.run(`ledgerRowsView([{id:'a',amount:95,amountCny:11.875,originalCurrency:'CNY',originalAmount:'9.50',rubPerCny:10}],{rate:8})`);
  assert.match(ledger,/原币分项 9\.50 CNY/);
  assert.match(ledger,/财报净额 CNY（原币）/);
  assert.match(ledger,/11\.88<\/td><td class="num">9\.50<\/td>/);
});

test('WB pending rows explain missing settlement and show reference less known cost before platform fees',()=>{
  const f=fixture();
  f.run(`state.data.shop.platform='wb'; Object.assign(order,{
    wbOrderAmount:118.2, registeredSkuCost:{amount:16,hasPrice:true,missingSkus:[]},
    estimate:{available:false,missingFee:true,historicalSampleCount:0,minimumHistoricalPostings:3}
  })`);
  const list=f.run('orderTable([order],true)');
  assert.match(list,/平台费用待估/);
  assert.equal((list.match(/待财务流水/g)||[]).length,2);
  assert.match(list,/扣货物成本后 102\.20 · 未扣平台费用/);
  assert.equal(f.run('sortValues.orders.profit(order)'),null);
  const detail=f.run('orderEstimateView(order)');
  assert.match(detail,/扣费前余额 <strong>₽ 102\.20/);
  assert.match(detail,/历史结算订单有 0 单，至少需要 3 单/);
  f.run('order.registeredSkuCost.missingSkus=["B"]');
  assert.doesNotMatch(f.run('orderTable([order])'),/扣货物成本后/);
  f.run('order.registeredSkuCost.missingSkus=[];order.estimate.excluded=true');
  assert.doesNotMatch(f.run('orderEstimateView(order)'),/扣费前余额/);
});

test('pending detail shows estimated breakdown without inventing actual ledger lines or profit', () => {
  const f=fixture();f.run('renderOrderDetail(order)');const html=f.element('#order-detail').innerHTML;
  assert.match(html,/暂入账预估/);assert.match(html,/预估销售收入/);assert.match(html,/预估平台佣金/);assert.match(html,/₽ -20\.00/);assert.match(html,/₽ -6\.00/);
  assert.match(html,/预估利润/);assert.match(html,/₽ 130\.00/);assert.match(html,/¥ 13\.00/);assert.match(html,/3 个样本/);
  assert.match(html,/入账流水 · 0 笔/);assert.match(html,/平台尚未提供实际入账流水/);
  assert.match(html,/<span>平台净入账<\/span><strong>—<\/strong>/);
  assert.match(html,/<span>订单利润<\/span><strong class="positive">₽ 130\.00 .*?>暂入账预估</);
  assert.equal(f.run('order.entries.length'),0);
  assert.match(f.run('orderTable([order])'),/<td class="num positive">130\.00 .*?>暂入账预估</);
  assert.equal(f.run('sortValues.orders.profit(order)'),130);
});

test('blocked estimates explain missing evidence without displaying invented zero fees', () => {
  const f=fixture();f.run(`order.estimate={available:false,missingPrice:true,missingQuantity:true,missingFee:true,minimumHistoricalPostings:3};`);
  const html=f.run('orderEstimateView(order)');assert.match(html,/预估金额：—/);assert.match(html,/缺少完整的平台商品金额/);assert.match(html,/数量不完整/);assert.match(html,/3 个更早的有效订单样本/);
  assert.doesNotMatch(html,/₽ 0\.00|<tbody>/);assert.match(f.run('orderTable([order])'),/预估待补数据/);
  assert.equal(f.run('sortValues.orders.profit(order)'),null);
  f.run('order.estimate={available:false,excluded:true,refundReview:true}');assert.match(f.run('orderEstimateView(order)'),/退款或退货/);
});
test('unshipped cancellations label the order and zero goods cost without suggesting a historical fee estimate',()=>{
  const f=fixture();
  f.run("order.cancelledBeforeShipment=true;order.orderStatus='cancelled';order.estimate={method:'cancelled-before-shipment',available:true,knownCost:0,profit:0,profitCny:0};order.registeredSkuCost={amount:40};renderOrderDetail(order)");
  const detail=f.element('#order-detail').innerHTML;
  assert.match(f.run('orderTable([order])'),/发货前取消/);
  assert.match(detail,/发货前取消核算/);
  assert.match(detail,/detail-cost-value">₽ 0\.00/);
  assert.match(detail,/实际扣款或返还/);
  assert.doesNotMatch(detail,/逐单计算依据|补充 SKU 成本 →/);
  assert.match(detail,/平台净入账<\/span><strong>—/);
});

test('cost shown on a fee-only posting agrees with the estimate while actual profit is still pending', () => {
  const f = fixture();
  f.run(`Object.assign(order, {
    flags:['sale_outside_period'], netAccrual:-11.80, cost:null, knownCost:0, costComplete:false,
    entries:[{id:'bank-fee',date:order.date,category:'other',amount:-11.80}],
    platformProducts:[{sku:'A',quantity:1}]
  });
  Object.assign(order.estimate,{sales:1827,commission:843.28,logistics:148.32,other:63.72,
    netBeforeCost:771.68,knownCost:204,profit:567.68,missingCostSkus:[]});`);
  const render = () => {
    f.run('renderOrderDetail(order)');
    return f.element('#order-detail').innerHTML;
  };
  function costCell(html) {
    const match = html.match(/class="detail-cost-value">([\s\S]*?)<\/strong>/);
    assert.ok(match, 'the cost summary is present');
    return match[1];
  }
  let html = render();
  assert.match(costCell(html), /204\.00/);
  assert.match(costCell(html), /预估已计/);
  assert.doesNotMatch(html, /data-action="costs"/);
  assert.match(html, /₽ -11\.80/);
  assert.match(html, /₽ 567\.68/);
  assert.equal(f.run('sortValues.orders.profit(order)'),567.68);
  assert.match(html,/<span>订单利润<\/span><strong class="positive">₽ 567\.68 .*?>暂入账预估</);

  f.run('order.estimate.knownCost=0');
  html = render();
  assert.match(costCell(html), /0\.00/);
  assert.doesNotMatch(costCell(html), /未填/);
  assert.doesNotMatch(html, /data-action="costs"/);

  f.run("order.estimate.missingCostSkuCount=1;order.estimate.missingCostSkus=['A']");
  html = render();
  assert.match(costCell(html), /未填/);
  assert.match(html, /data-action="costs"/);

  f.run("order.estimate.knownCost=204;order.platformProducts.push({sku:'B',quantity:1})");
  html = render();
  assert.match(costCell(html), /已填部分/);
  assert.match(costCell(html), /204\.00/);
  assert.match(html, /data-action="costs"/);

  f.run("order.estimate={available:false,missingFee:true}");
  html = render();
  assert.match(costCell(html), /待销售入账|待补数据/);
  assert.doesNotMatch(html, /data-action="costs"/);
});
test('sellable warehouse credits show original cost evidence; only writable live shops can record a receipt',async()=>{
  const f=fixture();
  f.run(`state.data.mode='live';order.restockCredits=[{id:'r1',date:'2026-11-26',sku:'A',quantity:2,unitCostRub:15,amountRub:30}];order.restockEvents=[{id:'r1',source:'manual.official-sellable-document',date:'2026-11-26',sku:'A',quantity:2,documentId:'<rec>',actorName:'仓管'}];renderOrderDetail(order)`);
  const html=f.element('#order-detail').innerHTML;
  assert.match(html,/已退回可售库存/);assert.match(html,/原单位成本 RUB/);assert.match(html,/冲回成本 RUB/);
  assert.match(html,/&lt;rec&gt; · 登记人 仓管/);assert.match(html,/data-restock-form/);
  f.run(`state.data.access={readOnly:true}`);
  assert.doesNotMatch(f.run('restockCreditsView(order)'),/data-restock-form/);
  f.run(`state.data.access={readOnly:false};order.cancelledBeforeShipment=true`);
  assert.doesNotMatch(f.run('restockCreditsView(order)'),/data-restock-form/);
  f.run(`order.cancelledBeforeShipment=false;globalThis.calls=[];api=async(...args)=>{calls.push(args);};refreshState=async()=>{calls.push('report');};showOrder=async()=>{calls.push('detail');};toast=()=>{};$('#order-dialog').open=true;
    globalThis.button={disabled:false};globalThis.inline={};globalThis.form={querySelector:(sel)=>sel.includes('button')?button:inline,isConnected:true,dataset:{posting:order.postingNumber},elements:{sku:{value:'A'},quantity:{value:'2'},date:{value:'2026-11-26'},documentId:{value:'DOC-1'}}};`);
  await f.run('submitRestockForm({currentTarget:form,preventDefault(){}})');
  assert.equal(f.run('calls[0][0]'),'/api/returns/restock');assert.equal(f.run('calls[0][2].quantity'),2);
  assert.equal(f.run('calls[1]+"/"+calls[2]'),'report/detail');
});

test('missing costs and fallback are explicit and external SKU text is escaped', () => {
  const f=fixture();f.run(`order.estimate.method='shop-history';order.estimate.missingCostSkuCount=1;order.estimate.missingCostSkus=['<script>alert(1)</script>'];order.estimate.knownCost=0;`);
  const html=f.run('orderEstimateView(order)');assert.match(html,/同 SKU 样本不足，采用本店/);assert.match(html,/按 0 暂估/);assert.match(html,/当前利润未扣该项成本/);
  assert.match(html,/&lt;script&gt;/);assert.doesNotMatch(html,/<script>/);
});

test('zero profit is visible, fee-first actual lines remain separate and accrual mode hides estimates', () => {
  const f=fixture();f.run(`order.estimate.profit=0;order.estimate.profitCny=0;`);
  assert.match(f.run('orderTable([order])'),/<td class="num positive">0\.00 .*?>暂入账预估</);
  assert.equal(f.run('sortValues.orders.profit(order)'),0);
  f.run(`order.flags=[];order.netAccrual=-8;order.entries=[{id:'actual-commission',date:'2026-11-25',category:'commission',amount:-8}];renderOrderDetail(order);`);
  const html=f.element('#order-detail').innerHTML;assert.match(html,/尚无销售入账 · 订单预估/);assert.match(html,/入账流水 · 1 笔/);assert.match(html,/actual-commission/);
  f.run(`state.dateBasis='accrual'`);assert.equal(f.run('orderEstimateView(order)'), '');assert.doesNotMatch(f.run('orderTable([order])'),/暂入账预估/);
  assert.equal(f.run('sortValues.orders.profit(order)'),null);
  f.run(`state.dateBasis='order';delete order.estimate;`);assert.equal(f.run('orderEstimateView(order)'), '');
});

test('a settled order shows its signed actual profit in the same position previously used for its pending estimate',()=>{
  const f=fixture();
  f.run('order.estimate.profit=-17.5');
  assert.match(f.run('orderTable([order])'),/<td class="num negative">-17\.50 .*?>暂入账预估</);
  assert.equal(f.run('sortValues.orders.profit(order)'),-17.5);
  f.run("Object.assign(order,{flags:[],status:'ready',netAccrual:60,profit:20,entries:[{category:'sale',amount:100}]});delete order.estimate;renderOrderDetail(order)");
  assert.match(f.element('#order-detail').innerHTML,/<span>订单利润<\/span><strong class="positive">₽ 20\.00 .*?>已入账</);
  assert.doesNotMatch(f.run('orderTable([order])'),/暂入账预估|-17\.50/);
  assert.equal(f.run('sortValues.orders.profit(order)'),20);
});

test('Ozon displays whole-order profit when fees or only part of a sale have posted',()=>{
  const f=fixture();
  f.run(`Object.assign(order,{flags:[],profit:-8,netAccrual:-8,entries:[{category:'commission',amount:-8}]})`);
  assert.equal(f.run('sortValues.orders.profit(order)'),130);
  f.run(`order.estimate.partialSale=true;order.profit=20;order.entries.push({category:'sale',amount:100})`);
  assert.match(f.run('orderTable([order])'),/130\.00 .*?>部分入账 · 整单预估</);
  assert.match(f.run('orderEstimateView(order)'),/部分商品已入账/);
  f.run('order.estimate.available=false');
  assert.match(f.run('orderTable([order])'),/20\.00 .*?>部分入账 · 其余待核</);
  f.run("state.dateBasis='accrual'");
  assert.equal(f.run('sortValues.orders.profit(order)'),20);
});

test('RUB profit and the CNY reconciliation use matching gross sales, expenses and profits',()=>{
  const f=fixture();
  f.run(`globalThis.bridge={booked:{sales:100,netExpenses:130,profit:-30,salesCny:10,netExpensesCny:13,profitCny:-3},
  pending:{sales:110,netExpenses:85,profit:25,salesCny:11,netExpensesCny:8.5,profitCny:2.5},
  total:{sales:210,netExpenses:215,knownCost:60,profit:-5,salesCny:21,netExpensesCny:21.5,profitCny:-0.5,refundNetCny:3,advertisingCny:4,knownCostCny:6},
  estimatedOrderCount:1,missingOrderCount:2,missingCostSkuCount:1,storeNetExpense:8,storeNetExpenseCny:0.8,afterStoreProfit:-13,afterStoreProfitCny:-1.3};
  state.report={platform:'ozon',dateBasis:'order',profitBridge:bridge,cnySummary:{sales:10},orderSales:{sellerAmount:195,sellerAmountCny:19.5,effectiveOrderCount:2,excludedOrderCount:1}}`);
  const html=f.run('yuanSummaryView(state.report.cnySummary)');
  assert.match(html,/退款前，含已计平台补贴/);
  assert.match(html,/合计<\/th><td class="num">¥ 21\.00<\/td><td class="num">¥ 15\.50<\/td><td class="num">¥ 6\.00<\/td><td class="num negative">¥ -0\.50/);
  assert.match(html,/订单支出已含净退款 ¥ 3\.00 · 净广告费 ¥ 4\.00/);
  assert.match(html,/扣除公共费用后的店铺利润<\/dt><dd class="negative">¥ -1\.30/);
  assert.match(html,/2 单资料不足，未补估/);
  assert.match(html,/1 个 SKU 缺成本/);
  assert.match(f.run('effectiveOrderSalesMetrics(state.report)'),/扣确认退款/);
  const profit=f.run('forecastProfitPresentation(state.report)');
  assert.equal(profit.value,-5);assert.equal(profit.cny,-0.5);
  assert.match(profit.detail,/订单收入（含预估） ₽ 210\.00 − 订单支出（不含产品成本） ₽ 155\.00 − 产品成本 ₽ 60\.00/);
  assert.match(profit.detail,/店铺公共净费用 ₽ 8\.00 · 扣后店铺利润 ₽ -13\.00/);
  f.run("state.report.platform='wb'");
  assert.match(f.run('yuanSummaryView(state.report.cnySummary)'),/人民币利润核对/);
  f.run("state.portfolio={profitBridge:bridge}");
  assert.match(f.run('yuanSummaryView({},true)'),/各店按本店汇率换算后求和/);
  f.run("state.report.dateBasis='accrual';state.dateBasis='accrual'");
  assert.doesNotMatch(f.run('yuanSummaryView(state.report.cnySummary)'),/人民币利润核对/);
});

test('Yandex estimate uses reference net and gross service language', () => {
  const f=fixture();f.run(`state.data.shop.platform='yandex';state.report={platform:'yandex'};`);
  const html=f.run('orderEstimateView(order)');assert.match(html,/预估收支参考净额/);assert.match(html,/积分抵扣前毛额/);assert.match(html,/广告费用参考/);assert.doesNotMatch(html,/已入账广告费用/);
});

test('one-to-one evidence exposes sample basis and separates observed fees from added estimates', () => {
  const f=fixture();f.run(`order.estimate.audit={deliverySchema:'FBS',products:[{sku:'<SKU>',quantity:2,unitOrderPrice:100,orderSales:200,model:{selection:'same-fulfillment-sku-history',sampleCount:15,deliverySchema:'FBS',dateFrom:'2026-10-01',dateTo:'2026-11-20',sales:2000,quantity:20,commissionRatePercent:10.123456,logisticsPerUnit:3,otherRatePercent:2},predicted:{commission:20,logistics:6,other:4,knownCost:40},cost:{unitCost:20,currency:'RUB',effectiveFrom:'2026-10-01',missing:false}}],observed:{commission:8,commissionCny:0.8},additional:{commission:12,commissionCny:1.2},combined:{commission:20,commissionCny:2},notes:['<source>']};`);
  const html=f.run('orderEstimateView(order)');
  for(const text of ['同履约方式、同 SKU','15 单','2026-10-01 至 2026-11-20','10.123456%','账本已计','补充预估','整单预计','₽ 8.00','₽ 12.00','₽ 20.00','不是银行到账金额'])assert.ok(html.includes(text),text);
  assert.match(html,/&lt;SKU&gt;/);assert.doesNotMatch(html,/<SKU>|<source>/);
  f.run(`order.estimate.audit.products[0].model=null;order.estimate.audit.products[0].predicted=null;delete order.estimate.audit.combined;`);
  const audit=f.run('orderEstimateAuditView(order.estimate)');assert.match(audit,/缺少可靠历史费用样本/);assert.doesNotMatch(audit,/10.123456%|₽ 0.00/);
});
