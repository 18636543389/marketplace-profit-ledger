import test from 'node:test';
import assert from 'node:assert/strict';
import {buildWbReportPostings} from '../src/wb-report-posting.mjs';

function fixture({reportId='10',period='weekly',count=2,currency='RUB'}={}){
  const hash=String(reportId).padStart(64,'a'),date='2026-11-08';
  const rows=Array.from({length:count},(_,i)=>({id:hash+':'+(i+1),sequence:String(i+1),document:'',operation:'配送',reason:'',date,
    orderDate:'2026-10-30',order:'',sku:'',quantity:0,rawAmounts:{forPay:'0',deliveryService:'3.45'},
    components:[{field:'deliveryService',amountRub:'-3.45'}],amountRub:'-3.45'}));
  const net=(-3.45*count).toFixed(2);
  const report={reportId,workbookSha256:hash,rows,summary:{netRub:net,rowCount:count,byField:{deliveryService:net}}};
  const verification={reportId,workbookSha256:hash,source:'official-control',from:date,to:date,currency,period,netAmount:net,rubPerCny:12.3,fxSource:'configured'};
  return {report,verification};
}
const build=(f,input={})=>buildWbReportPostings({reports:[f.report],verifications:[f.verification],...input});

test('verified CNY rows keep native amount, frozen FX and workbook provenance without invented RRD ids',()=>{
  const f=fixture({currency:'CNY'}),p=build(f);
  assert.deepEqual(p.excluded,[]);assert.equal(p.entries.length,2);
  assert.deepEqual(p.entries.map(e=>[e.id,e.originalAmount,e.amount,e.rubPerCny,e.dateSource]),
    [1,2].map(i=>['wb-report:10:'+i+':deliveryService','-3.45','-42.44',12.3,'wb.report.saleDate']));
  assert.deepEqual(build(f,{verifications:[]}).entries,[]);
  assert.equal(build(f,{verifications:[{...f.verification,netAmount:'-6.89'}]}).entries.length,0);
  const tampered=structuredClone(f);tampered.report.rows[0].rawAmounts.deliveryService='13.45';
  assert.equal(build(tampered).excluded.length,1);
});

test('later API rows take precedence exactly once per report and overlapping unidentified or contradictory rows exclude the workbook',()=>{
  const f=fixture(),full=build(f),api={...full.entries[0],id:'wb:100:deliveryService',reportId:undefined};
  const half=build(f,{entries:[api],reportIdByRrdId:new Map([[100,'10']])});
  assert.equal(half.entries.length,1);assert.equal(half.matchedRows,1);
  const complete=build(f,{entries:[api,{...api,id:'wb:101:deliveryService'}],reportIdByRrdId:{100:'10',101:'10'}});
  assert.deepEqual(complete.entries,[]);assert.equal(complete.matchedRows,2);assert.deepEqual(complete.excluded,[]);
  assert.equal(build(f,{entries:[api]}).excluded.length,1);
  assert.equal(build(f,{entries:[{...api,reportId:'10',amount:'-2.01'}]}).excluded.length,1);
  assert.equal(build(f,{entries:[{...api,reportId:'10',date:'2026-11-07'}]}).excluded.length,1);
  assert.equal(build(f,{entries:[{...api,reportId:'20'}]}).entries.length,2);
});

test('overlapping week and day reports do not double count; separate verified weekly IDs for the same dates are accepted',()=>{
  const f=fixture(),daily=fixture({reportId:'11',period:'daily'}),second=fixture({reportId:'12'});
  const result=buildWbReportPostings({reports:[daily.report,second.report,f.report],verifications:[daily.verification,second.verification,f.verification]});
  assert.equal(result.entries.length,4);assert.deepEqual(result.excluded.map(x=>x.reportId),['11']);
});

for(const currency of ['RUB','CNY'])test('localized logistics is booked once per occurrence in '+currency,()=>{
  const week=fixture({currency,reportId:'10'}),day=fixture({currency,reportId:'11',period:'daily',count:3});
  for(const row of week.report.rows){
    Object.assign(row,{order:'rid-1',operation:'Логистика',reason:'К клиенту при продаже'});
  }
  for(const [i,row] of day.report.rows.entries()){
    Object.assign(row,{order:'rid-1',operation:i===0?'物流':'配送',reason:i===2?'取消时给客户':'销售时给客户'});
  }
  const result=buildWbReportPostings({reports:[week.report,day.report],verifications:[week.verification,day.verification]});
  assert.deepEqual(result.excluded,[]);
  assert.deepEqual(result.entries.map(e=>e.platformReason),['К клиенту при продаже','К клиенту при продаже','取消时给客户']);
  assert.equal(result.entries.reduce((sum,e)=>sum+Number(e.originalAmount??e.amount)*100,0),-1035);
  const api={...result.entries[0],id:'wb:100:deliveryService',reportId:'23'};
  const withApi=build(day,{entries:[api]});
  assert.deepEqual(withApi.excluded,[]);assert.equal(withApi.matchedRows,1);
  assert.deepEqual(withApi.entries.map(e=>e.platformReason),['销售时给客户','取消时给客户']);
});

test('a verified weekly workbook and daily workbook for different orders in the same period both contribute',()=>{
  const week=fixture(),daily=fixture({reportId:'23',period:'daily'});
  for(const row of week.report.rows)row.order='sale-A';
  for(const row of daily.report.rows)row.order='buyout-B';
  const both=buildWbReportPostings({reports:[week.report,daily.report],verifications:[week.verification,daily.verification]});
  assert.equal(both.entries.length,4);assert.deepEqual(both.excluded,[]);
});

test('a later weekly API page takes over only the matched daily rows, including identical rows and repeated observations',()=>{
  const f=fixture({period:'daily'}),parts=build(f).entries;
  const one={...parts[0],id:'wb:100:deliveryService',reportId:'987'};
  const two={...one,id:'wb:101:deliveryService'},outside={...one,id:'wb:102:deliveryService',date:'2026-11-09'};
  const partial=build(f,{entries:[one,{...one},outside]});
  assert.equal(partial.entries.length,1);assert.equal(partial.matchedRows,1);assert.deepEqual(partial.excluded,[]);
  const complete=build(f,{entries:[one,outside,{...one},two]});
  assert.equal(complete.entries.length,0);assert.equal(complete.matchedRows,2);assert.deepEqual(complete.excluded,[]);
  const other=fixture({reportId:'99',period:'daily'});
  const ambiguous=buildWbReportPostings({entries:[one],reports:[f.report,other.report],verifications:[f.verification,other.verification]});
  assert.equal(ambiguous.excluded.length,2);assert.equal(ambiguous.entries.length,0);
});
