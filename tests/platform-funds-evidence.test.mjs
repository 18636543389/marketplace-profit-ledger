import test from 'node:test';
import assert from 'node:assert/strict';
import {OzonClient} from '../src/ozon.mjs';
import {WBClient,createWBRateLimiter} from '../src/wb.mjs';
import {yandexBankEvidence,yandexArchivedBankEvidence} from '../src/yandex.mjs';

const from = '2026-11-12', to = '2026-11-13', observedAt = '2026-11-16T00:00:00Z';
const identity = {businessId:'10',campaignId:'20',reportPartnerId:'21'};
const bankRow = {businessId:'10',partnerId:'21',bankOrderId:3,bankOrderDate:to,bankSum:85.03,
  transactionSum:100.03,paymentStatus:'Переведён по графику выплат'};
const withheld = {...bankRow,transactionSum:-15,paymentStatus:'Удержан из платежей покупателей'};
const yandex = rows => yandexBankEvidence(rows,{from,to,identity,observedAt});

test('Ozon queries platform payments by day, ignores accrual and closing balance, and keeps currency', async () => {
  const calls = [];
  const client = new OzonClient({clientId:'23',apiKey:'fake',now:()=>Date.parse(observedAt),minIntervalMs:0,
    fetchImpl:async(url,opts)=>{
      const {date_from,date_to} = JSON.parse(opts.body);
      assert.equal(date_from,date_to);calls.push(date_from);
      assert.equal(new URL(url).pathname,'/v1/finance/balance');
      return Response.json({total:{closing_balance:{value:7000},accrued:{value:900},payments:[{value:date_from===from?-80.13:0,currency_code:'CNY'}]}});
    }});
  const evidence = await client.fetchFundsEvidence({from,to});
  assert.deepEqual(calls,[from,to]);
  assert.equal(evidence.withdrawals.length,1);
  assert.equal(evidence.withdrawals[0].date,from);
  assert.equal(evidence.withdrawals[0].amount,80.13);
  assert.equal(evidence.withdrawals[0].currency,'CNY');
  assert.equal(evidence.scopeId,evidence.withdrawals[0].scopeId);
  assert.equal(evidence.balance,null);
  assert.deepEqual(evidence.coverage.map(r=>r.from),[from,to]);
  client.fetchImpl = async()=>Response.json({total:{closing_balance:{value:7000}}});
  await assert.rejects(client.fetchFundsEvidence({from,to}),/缺少/);
  client.fetchImpl = async()=>Response.json({total:{payments:[{value:80,currency_code:'RUB'}]}});
  await assert.rejects(client.fetchFundsEvidence({from,to}),/反向/);
});

test('WB takes the observed withdrawable balance, including real zero, and honors CN host',async()=>{
  let body={currency:'CNY',current:1100.4,for_withdraw:0};
  const client=new WBClient({apiKey:'fake',sellerMarket:'cn',rateLimiter:createWBRateLimiter(),sleepImpl:async()=>{},now:()=>Date.parse(observedAt),
    fetchImpl:async url=>{assert.equal(String(url),'https://finance-api.wildberries.cn/api/v1/account/balance');return Response.json(body);}});
  const e=await client.fetchFundsEvidence({from,to});
  assert.equal(e.balance.amount,0);assert.equal(e.balance.currency,'CNY');assert.equal(e.balance.asOf,observedAt.replace('00Z','00.000Z'));
  assert.equal(e.scopeId,e.balance.scopeId);assert.equal(e.withdrawals.length,0);assert.equal(e.coverage.length,0);
  body={currency:'CNY',current:100};
  await assert.rejects(client.fetchFundsEvidence(),/可提现/);
});

test('Yandex reconciles one bank document against signed components on bank day',()=>{
  const ev=yandex([bankRow,withheld]);
  assert.equal(ev.withdrawals.length,1);assert.equal(ev.withdrawals[0].amount,85.03);
  assert.equal(ev.withdrawals[0].date,to);assert.equal(ev.coverage.length,0);
  const crossed=yandexBankEvidence([bankRow,withheld],{from,to:from,identity,observedAt});
  assert.deepEqual(crossed.withdrawals,ev.withdrawals);
  assert.equal(ev.scopeId,ev.withdrawals[0].scopeId);
  assert.deepEqual(yandex([withheld,bankRow]).withdrawals,ev.withdrawals);
  for (const rows of [[bankRow],[bankRow,withheld,withheld],[bankRow,{...withheld,bankSum:1}],
    [bankRow,{...withheld,partnerId:'30'}],[bankRow,{...withheld,partnerId:null}],
    [{...bankRow,paymentStatus:'未知状态'},withheld],[{...withheld,transactionSum:85.03}]]) {
    const invalid=yandex(rows);
    assert.equal(invalid.withdrawals.length,0);assert.deepEqual(invalid.coverage,[]);
  }
  const legacy=yandex([{...bankRow,bankSum:undefined}]);
  assert.equal(legacy.withdrawals.length,0);
  const archived={endpoint:'/v2/reports/info/report',from,to,response:{status:'DONE',sheet:'transaction_date',identity,rows:[bankRow,withheld]}};
  const recovered=yandexArchivedBankEvidence(archived,{businessId:10,campaignId:20,observedAt});
  assert.deepEqual(recovered.withdrawals,ev.withdrawals);assert.deepEqual(recovered.coverage,[]);
  assert.equal(yandexArchivedBankEvidence(archived,{businessId:10,campaignId:9,observedAt}),null);
});
