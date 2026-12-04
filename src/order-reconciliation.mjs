// A matched order cohort: forecasts never become finance entries, and shared
// shop charges are never attributed to a particular posting without evidence.
const finite=value=>typeof value==='number'&&Number.isFinite(value);
const cents=value=>BigInt(Math.round(value*100));
const money=value=>Number(value)/100;
const round=value=>money(cents(value));
const fields=['revenue','platformFees','goodsCost','totalExpense','receivable','profit','commission','logistics','other','advertising','refunds'];
const fx=(amount,rate)=>{if(!finite(amount))return null;const sign=amount<0?-1:1;return sign*Math.round((Math.abs(amount)/rate+Number.EPSILON)*100)/100;};
export const ozonOperatingColumns=[
  ['effectiveSales','有效订单销售额'],['income','订单收入（含预估）'],['profit','订单利润（含预估）'],
  ['incomeMinusEffectiveSales','订单收入与有效销售额差额'],
];
export function ozonOperatingNote(order) {
  const amount=order.operatingAmounts;
  if(!amount)return '';
  if(amount.excluded)return '取消订单，已从有效订单销售额及订单利润排除';
  const sku=[...new Set([...(order.missingCostSkus||[]),...(order.estimate?.missingCostSkus||[])])];
  const notes=[];
  if(order.estimate?.knownExpenseReference)notes.push('按订单价和已发生费用计算，待补平台费用');
  else if(!finite(amount.profit))notes.push('订单利润待核');
  else if(order.estimate?.available&&!order.estimate.excluded)notes.push('含暂入账预估');
  else notes.push('已同步流水');
  if(amount.profitPartial)notes.push('部分金额待核，利润仅含已知部分');
  if(sku.length)notes.push('没有 SKU 成本，暂按 0 计入：'+sku.join('、'));
  return notes.join('；');
}
function publicRow(order,report,rate){
  const estimate=report.dateBasis==='order'?order.estimate:null;
  const row={postingNumber:order.postingNumber,orderDate:order.orderDate||null,date:order.date,status:order.orderStatus||order.status,
    ...(order.ozonPricing?{ozonPricing:order.ozonPricing}:{}),
    ...(order.operatingAmounts?{operatingAmounts:order.operatingAmounts,operatingNote:ozonOperatingNote(order)}:{}),
    cancelledBeforeShipment:order.cancelledBeforeShipment===true,
    ...(order.restockCredits?.length?{restockCredits:order.restockCredits}:{}),
    ...(order.restockEvents?.length?{restockEvents:order.restockEvents}:{}),
    ...(order.marketplaceOrderId?{marketplaceOrderId:order.marketplaceOrderId}:{}),
    basis:'unavailable',available:false,missingCostSkus:estimate?.missingCostSkus||order.missingCostSkus||[],method:estimate?.method||null,sampleCount:estimate?.historicalSampleCount??null,
    products:(order.platformProducts?.length?order.platformProducts:order.items||[]).map(item=>({sku:item.sku||'',offerId:item.offerId||'',name:item.name||'',quantity:item.quantity??null})),
    ...Object.fromEntries(fields.map(field=>[field,null]))};
  if(estimate?.available&&finite(estimate.sales)&&finite(estimate.netExpenses)&&finite(estimate.profit)){
    Object.assign(row,{basis:'estimate',available:true,revenue:estimate.sales,platformFees:round(estimate.netExpenses-estimate.knownCost-(estimate.refunds??0)),goodsCost:estimate.knownCost,
      totalExpense:estimate.netExpenses,receivable:estimate.netBeforeCost,profit:estimate.profit,
      commission:estimate.commission,logistics:estimate.logistics,other:estimate.other,advertising:estimate.advertising,refunds:estimate.refunds??0});
  }else if(!estimate&&finite(order.sales)&&finite(order.operatingAccrual)&&finite(order.profit)&&finite(order.knownCost)){
    const advertising=(order.expenseDetails?.groups||[]).filter(group=>group.expenseCategory==='advertising').reduce((sum,group)=>sum+cents(group.netExpense||0),0n);
    Object.assign(row,{basis:'actual',available:true,revenue:order.sales,platformFees:round(order.sales+order.refunds-order.operatingAccrual),goodsCost:order.knownCost,
      totalExpense:round(order.sales-order.profit),receivable:order.operatingAccrual,profit:order.profit,
      commission:round(-order.commission),logistics:round(-order.logistics),other:round(-order.other-money(advertising)),advertising:money(advertising),refunds:round(-order.refunds)});
  }else if(order.inventoryAdjustmentOnly && order.restockCredits?.length && finite(order.knownCost) && finite(order.profit)){
    Object.assign(row,Object.fromEntries(fields.map(field=>[field,0])),{basis:'actual',method:'inventory-restock',available:true,
      goodsCost:order.knownCost,totalExpense:order.knownCost,profit:order.profit});
  }
  row.profitEstimated=row.basis==='estimate'||row.missingCostSkus.length>0||Boolean(order.profitEstimated);
  row.notes=[...(row.cancelledBeforeShipment?['平台确认发货前取消。货物成本为 0，佣金、物流等费用按本单实际流水计入。']:[]),...(row.basis==='estimate'&&!row.cancelledBeforeShipment?['收款与花费含历史样本估算，以最终入账为准。']:[]),...(row.basis==='actual'?['金额采用本订单已同步入账；后续平台调整仍可能变化。']:[]),...(!row.available?[estimate?.excluded?'取消或退货订单未按正常成交预估，已发生流水在订单详情核对。':'缺少可靠价格、费用或成本数量，未混入可核对金额合计。']:[]),...(row.missingCostSkus.length?['没有 SKU 成本，当前利润未扣该项成本。']:[])];
  for(const field of fields)row[field+'Cny']=fx(row[field],rate);
  if(estimate?.knownExpenseReference){
    row.knownExpenseReference=estimate.knownExpenseReference;
    const names={commission:'佣金',logistics:'物流'};
    const missing=estimate.knownExpenseReference.missingFeeTypes.map(key=>names[key]||key);
    row.notes.push('订单价、已发生费用和已填成本已计入经营参考。待补平台费用'+(missing.length?'（'+missing.join('、')+'）':'')+'。');
    row.profitEstimated=true;
  }
  if(report.dateBasis==='order'&&!row.operatingAmounts){
    const partial=row.knownExpenseReference;
    row.operatingAmounts={income:partial?.sales??row.revenue,profit:partial?.profit??row.profit,
      incomeCny:partial?.salesCny??row.revenueCny,profitCny:partial?.profitCny??row.profitCny,
      profitPartial:!row.available||row.missingCostSkus.length>0};
    row.operatingNote=partial?'已计收入和已知支出，平台费用待补':row.available?(row.basis==='actual'?'已登记流水':'按下单日计入经营预估'):'金额待核';
  }
  if(row.method==='inventory-restock')row.notes=['本期只有库存成本冲回，平台现金收支为 0。'];
  for(const credit of order.restockCredits||[])row.notes.push(`可售退回入库 ${credit.date}，SKU ${credit.sku}，${credit.quantity} 件，原单位成本 ${credit.unitCostRub} ${report.displayCurrency||'RUB'}，成本冲回 ${credit.amountRub} ${report.displayCurrency||'RUB'}。`);
  return row;
}
export function buildOrderReconciliation(report,{basis='',includeDays=false}={}){
  if(!['','actual','estimate','unavailable'].includes(basis))throw Object.assign(new Error('逐单核对状态无效。'),{status:400});
  const rate=finite(report.cnySummary?.rate)&&report.cnySummary.rate>0?report.cnySummary.rate:10;
  const allOrders=report.orders||[];
  const included=report.dateBasis==='order' ? allOrders.filter(order=>!order.cancelledOrder) : allOrders;
  const allRows=included.map(order=>publicRow(order,report,rate));
  const rows=basis?allRows.filter(row=>row.basis===basis):allRows;
  const operating=report.dateBasis==='order'&&(report.profitBridge?.total??report.operatingForecast?.orderOnly);
  const operatingSummary=operating?{
    orderCount:allRows.length,reviewCount:allRows.filter(row=>!row.available).length,basisFilter:basis,
    ...Object.fromEntries(['sales','nonProductExpenses','knownCost','profit'].flatMap(key=>
      [key,key+'Cny'].map(field=>[field,finite(operating[field])?operating[field]:null])))
  }:null;
  const usable=rows.filter(row=>row.available),totals={totalCount:rows.length,availableCount:usable.length,estimatedCount:rows.filter(row=>row.basis==='estimate').length,unavailableCount:rows.filter(row=>!row.available).length};
  for(const field of fields){totals[field]=usable.length&&usable.every(row=>finite(row[field]))?money(usable.reduce((sum,row)=>sum+cents(row[field]),0n)):null;totals[field+'Cny']=fx(totals[field],rate);}
  const storeFees={expenses:report.summary?.storeExpenses??null,income:report.summary?.storeIncome??null,net:report.summary?.storeOperatingNet??null,count:report.summary?.unallocatedCount??0};
  for(const field of ['expenses','income','net'])storeFees[field+'Cny']=fx(storeFees[field],rate);
  return {platform:report.platform,from:report.from,to:report.to,dateBasis:report.dateBasis,displayCurrency:report.displayCurrency||'RUB',rubPerCny:report.shopRubPerCny??rate,rows,totals,storeFees,operatingSummary,
    excludedCancelledCount:allOrders.length-included.length,
    ...(!basis && report.profitBridge ? {profitBridge:report.profitBridge} : {}),notes:[
    '按订单号一对一展示；实际与预计分别标注，预计金额不会写入真实流水。',
    '平台净收款 = 销售额 − 退款净额 − 平台费用；利润 = 平台净收款 − 货物成本。平台净收款不是银行已到账金额。',
    '总花费 = 退款净额 + 佣金 + 物流 + 其他费用 + 本单已入账广告 + 货物成本；货物成本包含在总花费内。',
    '店铺公共广告、仓储等未关联订单的费用在下方单列，未分摊到单笔订单；逐单利润合计未扣这些公共费用。',
    '完整核对小计汇总可同时核对收入和支出的订单。按下单日的经营汇总另含暂估及待核订单已有金额。',
    ...(report.platform==='yandex'?[report.dateBasis==='order'
      ?'按下单日归属订单经营利润。已登记的付款和后续服务费在原单核对，商品收入中的平台补贴只计一次。'
      :'按流水日期展示 Yandex 已登记现金收支，积分及待结算付款另见订单快照。']:[]),
    ...(report.warnings||[]).filter(value=>typeof value==='string'),
    ...(report.forecast?.warnings||[]).filter(value=>typeof value==='string')
  ],...(includeDays&&!basis&&report.platform==='ozon'&&report.dateBasis==='order'?{
    operatingDays:(report.trend||[]).filter(day=>day.orderAmounts).map(day=>({date:day.date,...day.orderAmounts}))
  }:{})};
}
export function reconciliationPage(data,{page=1,pageSize=50}={}){
  page=Number(page);pageSize=Number(pageSize);
  if(!Number.isSafeInteger(page)||page<1||!Number.isSafeInteger(pageSize)||pageSize<1||pageSize>100)throw Object.assign(new Error('逐单核对分页参数无效。'),{status:400});
  return {...data,total:data.rows.length,page,pageSize,totalPages:Math.max(1,Math.ceil(data.rows.length/pageSize)),rows:data.rows.slice((page-1)*pageSize,page*pageSize)};
}
