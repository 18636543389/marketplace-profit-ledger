import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import manifest from '../package.json' with {type:'json'};
import {reviewedPolicyUpdates} from '../src/reviewed-policy-updates.mjs';
import {createPolicyService} from '../src/policy-service.mjs';

test('each release includes a system update for parent accounts', () => {
  assert.ok(reviewedPolicyUpdates.some(item => item.platform === 'system' && item.id.startsWith('system-' + manifest.version + '-')
    && item.title && item.summary && item.systemChange));
});

test('Dec 11 notices distinguish marketplace, market, source publication, and effective dates',()=>{
  const required = [
    ['system-3.5.17-market-policy-review','system','all','2026-12-11','2026-12-11'],
    ['ozon-ru-first-reviews-20261211','ozon','ru','2026-11-25','2026-12-11'],
    ['ozon-ru-realfbs-standard-partners-20261210','ozon','ru','2026-12-10',undefined],
    ['wb-ru-reconciliation-statements-20261201','wb','ru','2026-11-30','2026-12-01'],
    ['lotmi-cn-contract-pricing-terms-correction-20261211','ozon','cn','2026-12-02','2026-12-08']
  ];
  for(const [id,platform,market,published,effective] of required){
    const rows=reviewedPolicyUpdates.filter(item=>item.id===id);
    assert.equal(rows.length,1,id+' must be deduplicated');
    const [item]=rows;
    assert.deepEqual([item.platform,item.market,item.sourcePublishedAt,item.effectiveDate],[platform,market,published,effective]);
    assert.ok(item.sourceUrl==null||new URL(item.sourceUrl).protocol==='https:');
    assert.ok(item.summary&&item.systemChange);
  }
});

test('rate checks retry only failing sources, survive restart, and deliver a recovered price change once', async () => {
  const db = new DatabaseSync(':memory:');
  let clock = Date.parse('2026-12-01T09:01:00+08:00');
  const calls = [];
  const change = {id:'yandex-ru',changeId:'yandex-test-revision',platform:'yandex',market:'ru',summary:'两个类目变更。',sourceUrl:'https://yandex.ru/legal/marketplace_services_rate_table/ru/',effectiveFrom:null};
  const pricing = {async refreshOfficialRates({only}) {
    calls.push(only);
    return only.map(id => ({id,status:id === 'wb-cn' && calls.length === 1 ? 'unavailable' : 'baseline'}));
  }, officialRateChanges:() => [change]};
  const mail = {policyRecipients:()=>[],hasPolicyEmail:()=>false};
  const options = {db, mail, pricing, isOwnerActive:()=>true, now:()=>clock, fetchImpl:async()=>new Response(null,{status:503})};
  let service = createPolicyService(options);
  try {
    await Promise.all([service.tick(),service.tick()]);
    assert.deepEqual(calls,[['wb-cn','yandex-ru']]);
    const first = service.inbox('owner');
    assert.equal(first.items.filter(i => i.id === change.changeId).length,1);
    assert.ok(first.sources.every(s=>s.status==='unavailable'));
    assert.equal(first.rates.find(r=>r.id==='wb-cn').nextCheckAt,'2026-12-01T01:16:00.000Z');
    await service.stop();
    service = createPolicyService(options);
    clock += 15*60000;
    await service.tick();
    assert.deepEqual(calls[1],['wb-cn']);
    const again = service.inbox('owner');
    assert.equal(again.total,first.total);
    assert.equal(again.rates.find(r=>r.id==='wb-cn').nextCheckAt,'2026-12-02T01:00:00.000Z');
  } finally { await service.stop(); db.close(); }
});
