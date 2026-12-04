import test from 'node:test';
import assert from 'node:assert/strict';
import {explainExpense,expenseDirection} from '../src/expense-explanations.mjs';
import {createExpenseDetailBuilder,explainOrderEntries} from '../src/expense-details.mjs';
import {buildReport} from '../src/accounting.mjs';
import {backupSheets} from '../src/xlsx-backup.mjs';

const entry=(rawType,amount=-10,extra={})=>({id:rawType,date:'2026-11-01',category:'other',currency:'RUB',postingNumber:'order',quantity:null,rawType,amount,...extra});
test('verified Ozon platform names translate concrete services without changing fee arithmetic or inventing rates',()=>{
 for(const [rawType,label]of [['1: Эквайринг','支付收单手续费'],['96: Ускоренный сбор отзывов','加速收集评价费'],['127: Аналитика Plus','Plus 数据分析费'],['79: Временное размещение товара партнерами','合作方临时存放费'],['57: Корректировка стоимости услуг','平台服务费调整'],['94: Отгрузка в нерекомендованный слот','非推荐时段交货费']]){
  const detail=explainExpense(entry(rawType),'ozon');assert.equal(detail.label,label);assert.equal(detail.knownMeaning,true);assert.equal(detail.platformOperationCode,rawType.split(':')[0]);assert.ok(detail.platformOperationName);assert.doesNotMatch(detail.explanation,/250|20%/);
 }
 const wrongName=explainExpense(entry('1: 未识别的新服务'),'ozon');assert.equal(wrongName.knownMeaning,false);assert.match(wrongName.explanation,/平台未说明具体原因，原始类型：1: 未识别的新服务/);
 assert.equal(explainExpense(entry('41: Оплата за клик'),'wb').knownMeaning,false);
});
test('WB exact original reason identifies minimum-payment debit instead of labeling it advertising or seller income',()=>{
 const item=entry('WB 平台费用调整 · Удержание · Остаток по минимальному платежу',-4900.59,{id:'wb:3:additionalPayment'}),description=explainExpense(item,'wb');
 assert.equal(description.label,'最低付款余额扣款');assert.equal(description.sourceField,'additionalPayment');assert.equal(description.platformReason,'Остаток по минимальному платежу');assert.match(description.explanation,/不是商品销售/);assert.match(description.explanation,/不是自动新增广告费/);
 const builder=createExpenseDetailBuilder({platform:'wb'}),group=builder.summarize([item]).groups[0];assert.equal(group.netAmount,-4900.59);assert.equal(group.direction,'outflow');assert.equal(group.directionLabel,'费用扣款或负向调整');
 const unknown=explainExpense(entry('WB 罚款 · Штраф',-171.67,{id:'wb:7:penalty'}),'wb');assert.equal(unknown.label,'平台罚款');assert.match(unknown.explanation,/未提供更具体/);assert.doesNotMatch(unknown.explanation,/丢失|伪造/);
});
test('different explicit platform reasons split groups even when legacy rawType is identical and signed credits remain adjustments',()=>{
 const builder=createExpenseDetailBuilder({platform:'wb'}),items=[entry('WB 平台费用调整',-5,{platformReason:'Остаток по минимальному платежу',sourceField:'additionalPayment'}),entry('WB 平台费用调整',2,{id:'credit',platformReason:'未知原因',sourceField:'additionalPayment'}),entry('WB 平台费用调整',-4,{id:'debit',platformReason:'未知原因',sourceField:'additionalPayment'})];
 const result=builder.summarize(items);assert.equal(result.groups.length,2);assert.equal(result.totals.netAmount,-7);assert.equal(new Set(result.groups.map(g=>g.key)).size,2);assert.equal(result.groups.find(g=>g.platformReason==='未知原因').direction,'mixed');
 const credit=builder.entryView(items[1]);assert.equal(credit.directionLabel,'费用返还或正向调整');assert.match(credit.directionExplanation,/不能据此认定新增销售或退货/);
 assert.equal(expenseDirection('refund',10n,0n).directionLabel,'退款冲回');assert.equal(expenseDirection('sale',10n,0n).directionLabel,'销售入账');
});
test('Yandex returned-goods storage explains what is stored and keeps original service/points separate',()=>{
 const item=entry('YANDEX: 未购与退货仓储 · Хранение невыкупов и возвратов',-40,{sourceSheet:'storage_of_returns.json',financeSource:'united-marketplace-services',pointsOffset:60,serviceGrossAmount:100,sourceField:'servicePrice',platformReason:'Хранение невыкупов и возвратов'});
 const builder=createExpenseDetailBuilder({platform:'yandex'}),line=builder.entryView(item);
 assert.equal(line.label,'未取货与退货仓储费');assert.match(line.explanation,/未被买家领取/);assert.match(line.explanation,/不重复加入花费/);assert.equal(line.amount,-40);assert.equal(line.pointsOffset,60);assert.equal(line.serviceGrossAmount,100);assert.equal(line.sourceField,'servicePrice');assert.equal(line.sourceSheet,'storage_of_returns.json');
 assert.equal(explainExpense(entry('YANDEX: 不明服务',-10,{sourceSheet:'unknown.json'}),'yandex').knownMeaning,false);
});
test('lazy order explanation retains raw types and exact ledger values while summary values are unchanged',()=>{
 const entries=[entry('54: Продвижение товара',-30),entry('57: Корректировка стоимости услуг',5,{id:'credit'})];
 const report=buildReport({platform:'ozon',entries,from:'2026-11-01',to:'2026-11-01'}),detail=explainOrderEntries(report,report.orders[0]);
 assert.equal(report.summary.other,-25);assert.equal(detail.entries.reduce((sum,row)=>sum+row.amount,0),-25);assert.equal(detail.entries.find(row=>row.amount>0).label,'平台服务费调整');assert.equal(detail.entries.find(row=>row.amount>0).directionLabel,'费用返还或正向调整');assert.equal(report.orders[0].entries[0].label,undefined);
 assert.equal(detail.expenseDetails.groups.reduce((sum,g)=>sum+g.netAmount,0),-25);assert.ok(detail.entries.every(row=>row.rawType&&row.sourceFields.length));
});
test('Excel preserves exact raw ledger amounts while exporting concrete Chinese explanations and original reasons',()=>{
 const rows=[entry('WB 平台费用调整 · Удержание · Остаток по минимальному платежу',-4900.59,{id:'wb:3:additionalPayment'})];
 const sheets=backupSheets({platform:'wb',snapshot:{entries:rows,orders:[],costs:[],settings:{rubPerCny:10}}});
 const ledger=sheets.find(sheet=>sheet.name==='财务流水'),groups=sheets.find(sheet=>sheet.name==='具体收支项目汇总');
 assert.equal(ledger.rows[0][10],-4900.59);assert.equal(ledger.rows[0][18],'最低付款余额扣款');assert.equal(ledger.rows[0][24],'Остаток по минимальному платежу');assert.equal(ledger.rows[0][25],'additionalPayment');
 assert.equal(groups.rows[0][0],'最低付款余额扣款');assert.equal(groups.rows[0][8],-4900.59);assert.match(groups.rows[0].at(-1),/不能再次累加/);
});
test('manual fee corrections retain old platform references with explicit warning and separate grouped explanation',()=>{
 const original=entry('YANDEX: 销售推广',-40,{financeSource:'united-marketplace-services',sourceSheet:'boost',serviceGrossAmount:100,pointsOffset:60});
 const amended={...original,id:'manual',amount:-50,manualCorrection:{at:'2026-11-26T10:00:00Z',actorId:'admin',fields:['amount']}};
 const builder=createExpenseDetailBuilder({platform:'yandex'}),view=builder.entryView(amended);assert.equal(view.amount,-50);assert.equal(view.serviceGrossAmount,100);assert.equal(view.pointsOffset,60);assert.equal(view.manuallyCorrected,true);assert.match(view.explanation,/管理员已人工更正：amount/);assert.deepEqual(view.manualCorrection.fields,['amount']);assert.equal(builder.summarize([original,amended]).groups.length,2);
});
