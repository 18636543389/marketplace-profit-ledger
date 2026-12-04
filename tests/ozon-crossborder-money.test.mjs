import test from 'node:test';
import assert from 'node:assert/strict';
import {OzonClient, normalizeRawResponses} from '../src/ozon.mjs';
import {yuanReportInput} from '../src/report-currency.mjs';

const money = (value,currency='CNY') => ({amount:String(value),currency});
const date = '2026-12-01';
const types = {accrual_types:[{id:5,name:'Delivery'}]};
const posting = {posting_number:'100-1-2',created_at:date+'T00:00:00Z',status:'delivered',
  products:[{sku:15,quantity:2,price:money('33.35')},{sku:16,quantity:1,price:money(14)}],
  financial_data:{products:[{product_id:15,quantity:2,customer_price:money('30.32')},
    {product_id:16,quantity:1,customer_price:money(100,'RUB'),commission:{amount:money('2.30')}}]}};
const accrual = () => ({accrual_id:'345',date,unit_number:posting.posting_number,accrued_category:'POSTING',total_amount:money('9.98'),
  posting:{delivery_schema:'FBS',products:[{sku:16,quantity:1,commission:{sale_amount:money(10),sale_price:money(9),
    bonus:money(0),coinvestment:money(1),sale_commission:money('-0.01')},delivery:{services:[{type_id:5,accrued:money('-0.01')}]}}]}});
const raw = row=>[{endpoint:'/v1/finance/accrual/types',response:types},{endpoint:'/v1/finance/accrual/by-day',response:{accruals:[row],last_id:''}}];
const client = (options,row=accrual())=>new OzonClient({clientId:'123',apiKey:'fixture',minIntervalMs:0,...options,fetchImpl:async url=>{
  const path=new URL(url).pathname;
  const response = {'/v1/finance/accrual/types':types,'/v1/finance/accrual/by-day':{accruals:[row],last_id:''},
    '/v3/posting/fbo/list':{postings:[],cursor:'',has_next:false},'/v4/posting/fbs/list':{postings:[posting],cursor:'',has_next:false},
    '/v3/product/info/list':{items:[{sku:16,name:'test',offer_id:'test'}]}}[path];
  if (!response) throw new Error('Unexpected path '+path);
  return new Response(JSON.stringify(response));
}});
const dates={from:date,to:date};

test('Lotmi finance checks native amounts, preserves original pricing and balances before and after rounding', async()=>{
  const api=client({ozonSellerMarket:'cn',rubPerCny:12,findFinanceFx:id=>{
    assert.equal(id,'345');return {rubPerCny:10.5,fxSource:'configured'};
  }});
  const {entries,rawResponses}=await api.syncRange(dates);
  const sale=entries.find(e=>e.category==='sale');
  assert.deepEqual([sale.amount,sale.originalAmount,sale.originalCurrency,sale.rubPerCny,sale.fxSource],['105.00','10.00','CNY',10.5,'configured']);
  assert.deepEqual([sale.ozonPricing.buyerAmount,sale.originalPricing.buyerAmount,sale.originalPricing.coInvestment],[94.5,9,1]);
  const residual=entries.find(e=>e.sourceField==='fxRounding');
  assert.deepEqual([residual.amount,residual.originalAmount],['0.01','0.00']);
  const sum=(rows,key)=>rows.reduce((s,e)=>s+Math.round(Number(e[key])*100),0);
  assert.equal(sum(entries,'amount'),10479);
  assert.equal(sum(entries,'originalAmount'),998);
  const replay=normalizeRawResponses(JSON.parse(JSON.stringify(rawResponses)),{rubPerCny:20});
  assert.deepEqual(replay.entries.map(e=>[e.id,e.amount,e.originalAmount]),entries.map(e=>[e.id,e.amount,e.originalAmount]));
  const yuan=yuanReportInput({platform:'ozon',entries,settings:{rubPerCny:20}}).entries;
  assert.equal(sum(yuan,'amount'),998);
  assert.equal(yuan.find(e=>e.category==='sale').ozonPricing.buyerAmount,9);
});

test('Lotmi postings multiply price by official quantity and lock the original rate per posting and SKU',async()=>{
  const api=client({ozonSettlementCurrency:'CNY',rubPerCny:18,findOrderFx:(number,sku)=>{
    assert.equal(number,'100-1-2');
    return sku==='15'?{rubPerCny:9,fxSource:'configured'}:null;
  }});
  const {orders,complete}=await api.fetchOrderDates(dates);
  assert.equal(complete,true);
  const [a,b]=orders[0].products;
  assert.deepEqual([a.originalCurrency,a.originalAmount,a.orderSales,a.ozonPricing.buyerAmount,a.originalPricing.buyerAmount],['CNY','66.70','600.30',545.76,60.64]);
  assert.deepEqual([b.originalAmount,b.orderSales,b.ozonPostingCommissionRub,b.ozonPostingCommissionCny,b.ozonPricing.buyerAmount],['14.00','252.00',41.4,2.3,100]);
  const yuan=yuanReportInput({platform:'ozon',orders,settings:{rubPerCny:50}}).orders[0].products;
  assert.deepEqual([yuan[0].orderSales,yuan[0].ozonPricing.buyerAmount,yuan[1].ozonPostingCommissionRub],[66.7,60.64,2.3]);
});

test('domestic original RUB remains supported and CNY needs scope and consistent financial leaf currency',()=>{
  assert.throws(()=>normalizeRawResponses(raw(accrual())),{code:'CURRENCY_ERROR'});
  const row=accrual();
  row.posting.products[0].commission.sale_commission.currency='RUB';
  assert.throws(()=>normalizeRawResponses(raw(row),{ozonSellerMarket:'cn'}),{code:'CURRENCY_ERROR'});
  assert.throws(()=>normalizeRawResponses(raw(accrual()),{ozonSellerMarket:'cn',rubPerCny:0}),{code:'CURRENCY_ERROR'});
  assert.throws(()=>normalizeRawResponses(raw(accrual()),{ozonSellerMarket:'cn',findFinanceFx:()=>({rubPerCny:null})}),{code:'CURRENCY_ERROR'});
  const changeCurrency=c=>JSON.parse(JSON.stringify(accrual()).replaceAll('"CNY"',JSON.stringify(c)));
  assert.throws(()=>normalizeRawResponses(raw(changeCurrency('USD')),{ozonSellerMarket:'cn'}),{code:'CURRENCY_ERROR'});
  const rub=normalizeRawResponses(raw(changeCurrency('RUB')),{ozonSellerMarket:'cn',rubPerCny:9}).entries;
  assert.equal(rub.find(e=>e.category==='sale').amount,'10.00');
  assert.ok(rub.every(e=>!e.originalCurrency));
  const native=normalizeRawResponses(raw(accrual()),{ozonSellerMarket:'cn'}).entries[0];
  assert.deepEqual([native.rubPerCny,native.fxSource],[10,'default']);
});
