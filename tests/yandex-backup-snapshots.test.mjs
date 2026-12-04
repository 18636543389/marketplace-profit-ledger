import test from 'node:test';
import assert from 'node:assert/strict';
import {backupSheets} from '../src/xlsx-backup.mjs';
import {normalizePaymentRegister} from '../src/yandex-payment-register.mjs';

test('payment workbook retains bank and transaction IDs, native contract amounts and separately labelled buyer-only references',()=>{
 const scope={businessId:'1',campaignId:'2',from:'2026-10-01',to:'2026-10-31',observedAt:'2026-11-01T00:00:00Z',businessCurrency:'CNY',rubPerCny:9.5};
 const raw={transactionDate:'2026-10-20',orderId:'00011',transactionId:'00021',bankOrderId:'00031',bankOrderDate:'2026-10-28',
  transactionSum:'105.15',transactionType:'应计金额',transactionSource:'买家付款',paymentStatus:'已按付款计划转账'};
 const paymentRegister=normalizePaymentRegister([raw,{...raw,transactionId:'00022',transactionSum:undefined,buyerCurrency:'RUB',buyerAmount:'765.43'},
  {...raw,transactionId:'00023',transactionSum:undefined}],scope);
 const sheets=backupSheets({platform:'yandex',snapshot:{paymentRegister,settings:{businessCurrency:'CNY',rubPerCny:12}}});
 const sheet=sheets.find(s=>s.name==='Yandex付款退款状态'),fields=sheet.columns.map(c=>c.title);
 const rows=sheet.rows.map(row=>Object.fromEntries(fields.map((key,i)=>[key,row[i]])));
 assert.deepEqual(rows.map(r=>[r['平台交易编号'],r['平台付款单号'],r['来源币种'],r['来源金额（原符号）'],r['金额口径'],r['金额RUB原符号']]),
  [['00021','00031','CNY',105.15,'商家交易金额',998.93],['00022','00031','RUB',765.43,'买家侧参考金额',765.43],['00023','00031','',null,'金额待核',null]]);
 assert.equal(rows[0]['折算汇率 RUB/CNY'],9.5);
});
test('Yandex backup exports snapshots separately without adding points into dated ledger totals',()=>{
 const fragment={postingNumber:'123',orderDate:'2026-10-01',sourceFrom:'2026-10-01',sourceTo:'2026-11-25',observedAt:'2026-11-25T00:00:00Z',cashRevenue:'100.00',refunds:'-5.00',creditedPoints:'500.00',pendingPoints:'20.00',netServiceFees:'30.00',unknownDateCount:1,unknownPointsCount:0,inn:'PRIVATE_TAX_ID',apiKey:'PRIVATE_KEY',serviceComponents:[{key:'boost',label:'推广',category:'advertising',amount:'30.00'}],items:[{sku:'0001',name:'battery',quantity:2,quantitySource:'finance',cashRevenue:'100.00',refunds:'-5.00',creditedPoints:'500.00',pendingPoints:'20.00',unknownDateCount:1}]};
 const sheets=backupSheets({platform:'yandex',readOnly:true,snapshot:{settings:{rubPerCny:10},entries:[{id:'f',date:'2026-10-02',postingNumber:'123',category:'commission',amount:'-30.00',currency:'RUB',pointsOffset:'10.00',serviceGrossAmount:'40.00'}],orders:[],costs:[],orderFinanceSnapshots:[{postingNumber:'123',sourceSnapshots:[fragment]}]}});
 assert.equal(new Set(sheets.map(sheet=>sheet.name)).size,sheets.length,'workbook sheet names remain unique');
 assert.deepEqual(sheets.find(sheet=>sheet.name==='Yandex付款退款状态').rows,[],'missing status references do not fabricate payment rows');
 const all=JSON.stringify(sheets);assert.doesNotMatch(all,/PRIVATE_KEY|PRIVATE_TAX_ID/);
 assert.equal(sheets.find(s=>s.name==='财务流水').rows.length,1);
 assert.equal(sheets.find(s=>s.name==='Yandex订单财务快照').rows[0][7],500);
 assert.equal(sheets.find(s=>s.name==='Yandex服务抵扣核对').rows[0][5],10);
 assert.equal(sheets.find(s=>s.name==='金额汇总').rows[0][1],0);
 assert.equal(sheets.find(s=>s.name==='金额汇总').rows[4][0],'现金收支参考净额');
});
