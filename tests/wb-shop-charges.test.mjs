import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {parseWbFinancePages} from '../src/wb.mjs';
import {Store} from '../src/store.mjs';
import {buildReport} from '../src/accounting.mjs';
import {yuanReportInput} from '../src/report-currency.mjs';
import {buildOrderReconciliation} from '../src/order-reconciliation.mjs';
import {createReconciliationWorkbook} from '../src/xlsx-backup.mjs';
import {xlsxRecords} from '../src/cost-import.mjs';

for (const [market,currency] of [['ru','RUB'],['cn','CNY']]) {
  test('WB '+market+' books shop charges on their billing day and sales on their order date, including old ledgers', async t => {
    const dir=mkdtempSync(join(tmpdir(),'wb-shop-costs-'));
    const store=new Store(dir);
    t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
    const settings={platform:'wb',wbSellerMarket:market,rubPerCny:10};
    store.set('settings',settings);
    const rrDate='2026-05-02',orderDate='2026-04-29';
    const base={currency,rrDate,orderDt:orderDate+'T12:00:00',forPay:'0',sellerOperName:'',docTypeName:'',nmId:0};
    const rows=[
      {...base,rrdId:1,srid:'storage-row',sellerOperName:'Хранение',paidStorage:'1.50'},
      {...base,rrdId:2,srid:'deduction-row',sellerOperName:'Удержание',bonusTypeName:'Остаток по минимальному платежу',additionalPayment:'10.25'},
      {...base,rrdId:3,srid:'customer-order',nmId:100,docTypeName:'Продажа',sellerOperName:'Продажа',
        quantity:1,retailAmount:'120.05',forPay:'113.75',deliveryService:'7.25'},
    ];
    const parsed=parseWbFinancePages({pages:[rows],from:rrDate,to:rrDate});
    assert.deepEqual(parsed.orders.map(o=>o.postingNumber),['customer-order']);
    const entries=parsed.entries.map(e=>e.postingNumber?e:{...e,postingNumber:e.originalUnitNumber});
    store.replaceRange('live',rrDate,rrDate,entries,[]);
    const oldOrders=rows.slice(0,2).map(row=>({postingNumber:row.srid,products:[],orderDate,orderDateSource:'wb.finance.orderDt'}));
    store.saveOrders('live',[...oldOrders,...parsed.orders]);
    const ledger=store.entries('live'),orders=store.accountingOrders('live',ledger);
    assert.equal(store.rawEntries('live').filter(e=>e.postingNumber!=='customer-order').length,2);
    assert.deepEqual(orders.map(o=>o.postingNumber),['customer-order']);
    assert.equal(store.ledgerCounts('live').orderCount,1);
    const report=(date,basis)=>{
      const input={entries:ledger,orders,costs:[],from:date,to:date,dateBasis:basis,settings,platform:'wb'};
      return buildReport(market==='cn'?yuanReportInput(input):input);
    };
    const orderDay=report(orderDate,'order');
    assert.equal(orderDay.orders.length,1);
    assert.equal(orderDay.summary.netAccrual,106.5);
    assert.equal(orderDay.summary.storeOperatingNet,0);
    const feeDay=report(rrDate,'order');
    assert.equal(feeDay.orders.length,0);
    assert.equal(feeDay.summary.storeOperatingNet,-11.75);
    const settlement=report(rrDate,'accrual');
    assert.equal(settlement.summary.netAccrual,94.75);
    assert.equal(settlement.summary.storeOperatingNet,-11.75);
    const model=buildOrderReconciliation(orderDay);
    const book=await createReconciliationWorkbook(model);
    const [header,order]=xlsxRecords(book,{sheetName:'逐单预计与实际核对',maxColumns:128}).records;
    const column=header.cells.findIndex(cell=>cell.value.startsWith('订单平台净收款参考')&&cell.value.endsWith(currency));
    assert.ok(column>=0);
    assert.equal(Number(order.cells[column].value),106.5);
  });
}
