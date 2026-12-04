import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
const source=readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
function fixture(){
 const element=()=>({value:'',dataset:{},addEventListener(){},querySelector:element,querySelectorAll:()=>[],classList:{add(){},remove(){},toggle(){}},setAttribute(){},removeAttribute(){}});
 const ctx=vm.createContext({console,URL,URLSearchParams,Intl,Date,Map,Set,WeakMap,setTimeout,clearTimeout,setInterval,clearInterval,document:{querySelector:element,querySelectorAll:()=>[],addEventListener(){}},window:{addEventListener(){}},location:{pathname:'/',hash:'',origin:'http://localhost'},localStorage:{getItem:()=>null,setItem(){}}});
 vm.runInContext(source.slice(0,source.lastIndexOf('init();')),ctx);
 const run=code=>vm.runInContext(code,ctx);
 run(`state.data={shop:{id:'shop',platform:'yandex'}};state.view='overview';state.dateBasis='order';setReportPeriod({from:'2026-10-01',to:'2026-11-25'});globalThis.report={platform:'yandex',dateBasis:'order',operatingForecast:{basis:'order-operating-estimate',missingCostSkuCount:1},trend:[{date:'2026-10-10',orderCount:2,notAccruedCount:1,sales:0,profit:-600,profitCny:-60,operatingEstimate:{basis:'order-operating-estimate',sales:1000,profit:null,availableOrderCount:1,unavailableOrderCount:1,estimatedOrderCount:1,refundReviewCount:1,missingCostSkuCount:1,available:{sales:1000,salesCny:100,profit:300,profitCny:30,netExpenses:700,netExpensesCny:70,advertising:50,advertisingCny:5,knownCost:200,knownCostCny:20}}}]};`);
 return {run};
}
test('Ozon daily table and overview reconcile effective sales and order income using the selected scope',()=>{
 const {run}=fixture();
 run(`state.data.shop.platform='ozon'; report.platform='ozon'; delete report.operatingForecast;report.forecast={};
 const rec={effectiveSales:120,effectiveSalesCny:12,income:150,incomeCny:15,difference:30,differenceCny:3,missingEffectiveSalesCount:1,
 rows:[{key:'confirmedRefund',label:'已确认退款',amount:30,amountCny:3,orderCount:1}]};
 report.profitBridge={total:{sales:150,netExpenses:100,knownCost:40,profit:50,profitCny:5},salesReconciliation:rec};
 report.trend=[{date:'2026-10-10',orderCount:2,orderAmounts:{sales:150,profit:50,profitCny:5,effectiveSales:120,effectiveSalesCny:12,missingEffectiveSalesCount:1}}];`);
 const html=run('ordersTrendView(report)');
 assert.match(html,/<th scope="col" class="num">有效订单销售额 RUB<\/th><th scope="col" class="num">订单利润（含预估） RUB<\/th>/);
 const foot=html.match(/<tfoot>.*?<\/tfoot>/)[0];
 assert.match(foot,/120\.00<small class="cell-secondary">1 单销售额待核<\/small><\/td><td class="num">50\.00<\/td>/);
 assert.match(foot,/12\.00<small class="cell-secondary">1 单销售额待核<\/small><\/td><td class="num">5\.00<\/td>/);
 const overview=run('overviewProfitView(report,{value:50,cny:5,label:"订单利润",detail:""})');
 assert.match(overview,/订单收入与有效销售额差额 ₽ 30\.00/);
 assert.match(overview,/有效订单销售额 ₽ 120\.00，纳入利润的订单收入 ₽ 150\.00/);
 assert.match(overview,/已确认退款 · 1 单 · ₽ 30\.00/);
});

test('order trend shows matched estimated revenue and CNY net with coverage, not unpaid cash loss',()=>{
 const {run}=fixture(),html=run('ordersTrendView(report)');
 assert.match(html,/预估收入 CNY/);assert.match(html,/预估收支参考净额 CNY/);assert.match(html,/1,000\.00/);assert.match(html,/300\.00/);assert.doesNotMatch(html,/-600\.00|-60\.00/);
 assert.match(html,/可估 1 \/ 2 单/);assert.match(html,/1 单待核，未计金额/);assert.match(html,/可估部分汇总/);assert.match(html,/成本.*0/);
 assert.match(html,/预估收入 RUB/);assert.match(html,/可估订单/);
});
test('missing estimate never falls back to cash and accrual mode retains actual receipts',()=>{
 const {run}=fixture();run('delete report.trend[0].operatingEstimate');const missing=run('ordersTrendView(report)');assert.doesNotMatch(missing,/-600\.00/);assert.match(missing,/可估 0 \/ 2 单/);
 run(`state.dateBasis='accrual'`);const actual=run('ordersTrendView(report)');assert.match(actual,/已登记收入 RUB/);assert.match(actual,/-600\.00/);assert.doesNotMatch(actual,/预估收入 CNY/);
});
test('narrowed date ranges recompute estimate totals and mixed portfolios enable the same view',()=>{
 const {run}=fixture();run(`report.shops=[{platform:'ozon'},{platform:'yandex'}];delete report.platform;state.view='portfolio';report.trend.push({...report.trend[0],date:'2026-10-11'});const p=trendPeriod(report);trendSelection.portfolio={...p.page,key:p.key,from:'2026-10-10',to:'2026-10-10'};`);
 const html=run('ordersTrendView(report)');assert.match(html,/当前范围可估 1 单，待核 1 单/);assert.doesNotMatch(html,/2,000\.00/);assert.match(html,/预估收支参考净额 CNY/);
});
test('daily trend shows each selected day and only plots and totals observed days',()=>{
 const {run}=fixture();
 run("setReportPeriod({from:'2026-11-21',to:'2026-11-27'}); report.trend=[22,24,25].map(day=>({...report.trend[0],date:'2026-11-'+day}));");
 const html=run('ordersTrendView(report)');
 const body=html.match(/<tbody>([\s\S]*?)<\/tbody>/)[1];
 const dates=[...body.matchAll(/<tr data-report-row="2026-11-(\d\d)"><td>2026\.11\.\1/g)].map(match=>Number(match[1]));
 assert.deepEqual(dates,[21,22,23,24,25,26,27]);
 for(const day of [21,23,26,27]){
   const row=body.match(new RegExp('<tr data-report-row="2026-11-'+day+'">.*?</tr>'))[0];
   assert.match(row,/暂无已同步记录/);
   assert.doesNotMatch(row,/class="num"|data-reconciliation-date/);
 }
 assert.match(body,/data-reconciliation-date="2026-11-25"/);
 assert.match(html,/<tfoot>.*?<td class="num">6<\/td><td class="num">3<\/td>/);
 const orderLine=html.match(/<path class="order-volume" d="([^"]*)"/)[1];
 assert.equal((orderLine.match(/M/g)||[]).length,2);
 assert.equal((orderLine.match(/L/g)||[]).length,1);
 const payload=JSON.parse(html.match(/data-chart="([^"]+)"/)[1].replaceAll('&quot;','"'));
 assert.deepEqual(payload.rows.map(([date])=>date),['2026-11-22','2026-11-24','2026-11-25']);
 assert.equal(payload.geometry.windowDates.to,'2026-11-27');
 run("state.view='portfolio'; const p=trendPeriod(report);trendSelection.portfolio={...p.page,key:p.key,from:'2026-11-26',to:'2026-11-27'};");
 const empty=run('ordersTrendView(report)');
 assert.equal((empty.match(/暂无已同步记录/g)||[]).length,2);
 assert.doesNotMatch(empty,/data-chart=|data-reconciliation-date=|<td class="num">0/);
 assert.match(empty,/<tfoot>.*?<td class="num">—<\/td>/);
});

test('a single Ozon day labels matched orders, order adjustments and public charges alongside the resulting net',()=>{
 const {run}=fixture();
 run("report.platform='ozon';delete report.operatingForecast;report.trend[0].orderProfitBreakdown={matchedOrderCount:2,unmatchedOrderCount:3,excludedOrderCount:1,feeOnlyOrderCount:2,orderProfit:130,otherOrderNet:-8,storeNetExpense:25,storeAdvertising:20,netAfterStore:97};");
 const html=run('ordersTrendView(report)');
 const detail=html.match(/<details class="day-profit-details">.*?<\/details>/)[0];
 assert.match(detail,/可逐单核算 2 单 · 取消或退货未估 1 单 · 其余待核 2 单/);
 assert.match(detail,/仅费用入账、尚无销售入账 2 单/);
 for(const [label,amount] of [['订单预计利润（扣店铺及未分配收支前）','130.00'],['其余订单已登记净收支','-8.00'],['店铺及未分配净费用（含广告）','25.00'],['其中公共净广告费','20.00'],['扣后预计净额','97.00']]){
   assert.ok(detail.includes('<dt>'+label+'</dt>'));
   assert.ok(detail.includes('₽ '+amount+'</dd>'));
 }
 run('delete report.trend[0].orderProfitBreakdown');
 assert.doesNotMatch(run('ordersTrendView(report)'),/day-profit-details/);
});

test('order-basis daily rows and period totals separate order profit from store charges',()=>{
 const {run}=fixture();
 run(`report.platform='ozon';delete report.operatingForecast;const line={sales:230,salesCny:23,netExpenses:150,netExpensesCny:15,profit:80,profitCny:8,storeNetExpense:55,storeNetExpenseCny:5.5,afterStoreProfit:25,afterStoreProfitCny:2.5};
 report.trend=[{date:'2026-10-10',orderCount:1,profit:555,orderAmounts:line},{date:'2026-10-11',orderCount:1,profit:555,orderAmounts:line}];report.profitBridge={total:{sales:460,netExpenses:300,profit:160,salesCny:46,netExpensesCny:30,profitCny:16},storeNetExpense:110,afterStoreProfit:50,storeNetExpenseCny:11,afterStoreProfitCny:5};`);
 const full=run('ordersTrendView(report)');
 assert.match(full,/订单利润 RUB/);assert.match(full,/公共净费用 RUB/);assert.match(full,/扣后店铺利润 CNY/);
 assert.doesNotMatch(full,/555\.00/);
 assert.match(full.match(/<tfoot>.*?<\/tfoot>/)[0],/>160\.00</);
 run(`const p=trendPeriod(report);trendSelection.overview={...p.page,key:p.key,from:'2026-10-10',to:'2026-10-10'};`);
 const narrowed=run('ordersTrendView(report)').match(/<tfoot>.*?<\/tfoot>/)[0];
 assert.match(narrowed,/>80\.00</);assert.match(narrowed,/>55\.00</);assert.match(narrowed,/>25\.00</);assert.doesNotMatch(narrowed,/>160\.00</);
});

test('Yandex order reference, public expenses and dated cash remain separately visible',()=>{
 const {run}=fixture();
 run(`const yAmounts={sales:1000,profit:400,netExpenses:600,salesCny:100,profitCny:40,netExpensesCny:60,storeNetExpense:40,storeNetExpenseCny:4,afterStoreProfit:null,afterStoreProfitCny:null,availableOrderCount:1,unavailableOrderCount:1,unknownStoreFeeCount:1};
 report.operatingForecast.orderOnly=yAmounts;report.trend[0].operatingEstimate.orderOnly=yAmounts;state.report=report;`);
 const card=run('forecastProfitPresentation(report)');
 assert.equal(card.value,400);assert.equal(card.cny,40);assert.match(card.label,/订单利润.*经营参考/);
 const yuan=run('yuanSummaryView({sales:2,profit:-60})');
 assert.match(yuan,/订单利润（经营参考）<\/dt><dd class="">¥ 40\.00/);
 assert.match(yuan,/扣后店铺经营净额<\/dt><dd class="">—/);
 assert.match(yuan,/已登记现金收支净额<\/dt><dd class="negative">¥ -60\.00/);
 const trend=run('ordersTrendView(report)');assert.match(trend,/订单利润（经营参考） RUB/);assert.match(trend,/400\.00/);
});

test('Yandex overview RUB and CNY cards use the same order costs and supplemental refunds',()=>{
 const {run}=fixture();
 run(`state.report=report; report.summary={knownCost:0,refundAmount:0,refundReversal:0,refundNet:0,orderCount:137};
 report.cnySummary={knownCost:0,refundAmount:0,sales:0};
 report.orders=[]; report.daily=[];
 report.orderRefunds={refundAmount:485,refundAmountCny:48.5,refundReversal:0,refundReversalCny:0,refundNet:485,refundNetCny:48.5,
   bookedRefundAmount:0,bookedRefundAmountCny:0,snapshotAdditionalRefundAmount:485,snapshotAdditionalRefundAmountCny:48.5,refundOrderCount:1,missingEvidenceOrderCount:4};
 report.operatingForecast.orderOnly={availableOrderCount:133,unavailableOrderCount:4,knownCost:34124,knownCostCny:3412.4,
   excludedCancelledCount:25,cancelledOrderNet:-9594.36,cancelledOrderNetCny:-959.44};`);
 const html=run('overviewView()');
 const cards=html.match(/<section class="metrics" aria-label="经营指标">([\s\S]*?)<\/section>/)[1];
 assert.match(cards,/订单退款及退回扣款[\s\S]*?class="unit">₽<\/span>485\.00/);
 assert.match(cards,/流水已登记 ₽ 0\.00 · 订单报告补充 ₽ 485\.00/);
 assert.match(cards,/4 单退款资料待补/);
 assert.match(cards,/可估订单产品成本[\s\S]*?class="unit">₽<\/span>34,124\.00/);
 assert.match(cards,/可估 133 单/);
 assert.match(cards,/4 单待核，成本未计入此项/);
 assert.match(html,/订单退款及退回扣款<\/dt><dd class="">¥ 48\.50/);
 assert.match(html,/可估订单产品成本<\/dt><dd class="">¥ 3,412\.40/);
 assert.match(html,/取消 25 单的实际净损益<\/dt><dd class="negative">¥ -959\.44/);
 assert.match(html,/流水退款 RUB/);
 run(`state.portfolio={...report,platform:undefined,shops:[{id:'shop',platform:'yandex',name:'测试店',summary:report.summary}],totals:{refundAmount:0,knownCost:0}};
 state.shops=state.portfolio.shops; state.view='portfolio';`);
 const portfolio=run('portfolioView()');
 assert.match(portfolio,/订单退款及退回扣款[\s\S]*?class="unit">₽<\/span>485\.00/);
 assert.match(portfolio,/可估订单产品成本[\s\S]*?class="unit">₽<\/span>34,124\.00/);
 assert.match(portfolio,/订单退款及退回扣款<\/dt><dd class="">¥ 48\.50/);
 run("state.view='overview'");
 run("report.orderRefunds.refundAmount=null; report.orderRefunds.refundAmountCny=null; report.operatingForecast.orderOnly.knownCost=null; report.operatingForecast.orderOnly.knownCostCny=null");
 const missing=run('overviewView()').match(/<section class="metrics" aria-label="经营指标">([\s\S]*?)<\/section>/)[1];
 for(const label of ['订单退款及退回扣款','可估订单产品成本']) assert.match(missing,new RegExp(label+'[\\s\\S]*?class="unit">₽</span>—'));
 run("report.dateBasis='accrual'; state.dateBasis='accrual'");
 const accrual=run('overviewView()');
 assert.doesNotMatch(accrual,/订单退款及退回扣款|可估订单产品成本/);
 assert.match(accrual,/退款金额[\s\S]*?class="unit">₽<\/span>0\.00/);
});

test('Ozon daily rows explain sales accrual states, actual fee days and the cross-date profit calculation',()=>{
 const {run}=fixture();
 run(`report.platform='ozon';delete report.operatingForecast;
 report.trend=[{date:'2026-10-10',orderCount:4,notAccruedCount:3,noEntryOrderCount:1,feeOnlyPendingCount:1,partialSalePendingCount:1,
 storeFeeEntryCount:2,estimate:{estimatedOrderCount:2},orderAmounts:{profit:75,storeNetExpense:0,afterStoreProfit:75}}];`);
 const html=run('ordersTrendView(report)');
 assert.match(html,/销售款待入账 3 单（无流水 1 单 · 仅费用已入账 1 单 · 销售部分入账 1 单）/);
 assert.match(html,/利润已估 2 单/);
 assert.match(html,/订单利润按下单日归集/);assert.match(html,/公共净费用按平台扣费或返还的入账日归集/);
 assert.match(html,/data-fee-scope="store" data-fee-date="2026-10-10"/);
 run(`state.view='portfolio';`);assert.doesNotMatch(run('ordersTrendView(report)'),/data-fee-date=/);
 run(`state.view='overview';state.data.shop.platform='ozon';`);
 const fee=run(`orderStatusTags({status:'pending',entryCount:1,netAccrual:-8,saleAccrualState:'fees_only'})`);
 assert.match(fee,/暂入账 · 仅费用已入账/);
 assert.equal(run(`notAccrued({entryCount:1,netAccrual:-8,saleAccrualState:'fees_only'})`),false);
});

test('order-date view exposes the booked and additional sales in the table and in the Ozon daily profit breakdown',()=>{
 const {run}=fixture();
 run(`report.platform='ozon';delete report.operatingForecast;setReportPeriod({from:'2026-11-26',to:'2026-11-27'});
 const parts={bookedSales:0,bookedSalesCny:0,estimatedAdditionalSales:157208,estimatedAdditionalSalesCny:15720.8,
 sales:157208,salesCny:15720.8,netExpenses:115399.57,knownCost:21072,profit:41808.43,storeNetExpense:0,afterStoreProfit:41808.43};
 report.trend=[{date:'2026-11-26',orderCount:1,orderAmounts:{...parts,bookedSales:100,estimatedAdditionalSales:25,sales:125}},
 {date:'2026-11-27',orderCount:90,notAccruedCount:90,noEntryOrderCount:44,feeOnlyPendingCount:46,partialSalePendingCount:0,
 estimate:{estimatedOrderCount:90},orderAmounts:parts,orderProfitBreakdown:{matchedOrderCount:90,feeOnlyOrderCount:46}}];`);
 const html=run('ordersTrendView(report)');
 assert.match(html,/<th scope="col" class="num">已入账销售额 RUB<\/th><th scope="col" class="num">预计销售入账（补估） RUB<\/th>/);
 assert.match(html.match(/<tr data-report-row="2026-11-27">.*?<\/tr>/)[0],/已入账销售额<\/dt><dd class="">₽ 0\.00<\/dd>.*预计销售入账（补估）<\/dt><dd class="">₽ 157,208\.00<\/dd>.*订单支出（不含产品成本）<\/dt><dd class="">₽ 94,327\.57<\/dd>.*产品成本<\/dt><dd class="">₽ 21,072\.00<\/dd>.*订单利润<\/dt><dd class="">₽ 41,808\.43<\/dd>/);
 assert.match(html,/>无流水 44 单 · 仅费用已入账 46 单 · 销售部分入账 0 单</);
 assert.match(html.match(/<tfoot>.*?<\/tfoot>/)[0],/>100\.00<\/td><td class="num">157,233\.00</);
 run(`const p=trendPeriod(report);trendSelection.overview={...p.page,key:p.key,from:'2026-11-27',to:'2026-11-27'};`);
 assert.match(run('ordersTrendView(report)').match(/<tfoot>.*?<\/tfoot>/)[0],/>0\.00<\/td><td class="num">157,208\.00</);
 run(`Object.assign(report.trend[1].orderAmounts,{pricedUnmodeledOrderCount:2,unpricedUnmodeledOrderCount:1,unmodeledSales:4000,unmodeledSalesCny:400});`);
 const incomplete=run('ordersTrendView(report)');
 assert.match(incomplete,/整日利润待核 · 3 单利润待核 · 2 单未纳入利润核算的已知订单价 ₽ 4,000.00 · 1 单缺订单价/);
 assert.match(incomplete,/整期利润待核，含已入账费用/);assert.doesNotMatch(incomplete,/161,208.00/);
});

test('November 29 receipts minus order expenses and goods cost agree in the daily, CNY and profit views',()=>{
 const {run}=fixture();
 run("setReportPeriod({from:'2026-11-29',to:'2026-11-29'}); report.platform='ozon'; state.data.shop.platform='ozon'; delete report.operatingForecast;");
 run("globalThis.totals={sales:92224,netExpenses:61452.18,nonProductExpenses:52198.18,knownCost:9254,profit:30771.82,salesCny:9222.4,netExpensesCny:6145.22,nonProductExpensesCny:5219.82,knownCostCny:925.4,profitCny:3077.18}; report.profitBridge={booked:{},pending:totals,total:totals}; report.trend=[{date:'2026-11-29',orderCount:1,orderAmounts:totals}]; state.report=report;");
 const row=run("ordersTrendView(report)").match(/<tr data-report-row="2026-11-29">.*?<\/tr>/)[0];
 assert.match(row,/订单收入（含预估）<\/dt><dd class="">₽ 92,224\.00.*订单支出（不含产品成本）<\/dt><dd class="">₽ 52,198\.18.*产品成本<\/dt><dd class="">₽ 9,254\.00.*订单利润<\/dt><dd class="">₽ 30,771\.82/);
 assert.match(run('forecastProfitPresentation(report).detail'),/订单收入（含预估） ₽ 92,224\.00 − 订单支出（不含产品成本） ₽ 52,198\.18 − 产品成本 ₽ 9,254\.00/);
 assert.match(run('yuanSummaryView({})'),/合计<\/th><td class="num">¥ 9,222\.40<\/td><td class="num">¥ 5,219\.82<\/td><td class="num">¥ 925\.40<\/td><td class="num">¥ 3,077\.18/);
 const overview=run('overviewProfitView(report,forecastProfitPresentation(report))');
 assert.match(overview,/<strong>₽ 30,771\.82<\/strong>/);
 assert.match(overview,/折合人民币 ¥ 3,077\.18/);
 assert.match(overview,/订单支出（不含产品成本）<\/dt>\s*<dd>₽ 52,198\.18/);
 assert.match(overview,/产品成本<\/dt>\s*<dd>₽ 9,254\.00/);
 run("report.dateBasis='accrual'");
 assert.doesNotMatch(run("overviewProfitView(report,{label:'利润（待核算）',value:null,detail:'等待入账'})"),/profit-equation|₽ 30,771|折合人民币/);
 assert.equal(run('nonProductExpense({...totals,nonProductExpenses:null})'),null);
 assert.equal(run('nonProductExpense({netExpenses:230})'),null);
 assert.equal(run('nonProductExpense({netExpenses:230,knownCost:0})'),230);
});
