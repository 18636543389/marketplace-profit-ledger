import test from 'node:test';
import assert from 'node:assert/strict';
import {mergeFundEvidence,missingFundWindow} from '../src/fund-evidence-store.mjs';

const source='payments',asOf='2026-11-27T01:00:00Z';
const row=(date,amount)=>({id:date,date,amount,currency:'RUB',source});
const pack=(from,to,withdrawals)=>({scopeId:'shop1',coverage:[{from,to,source}],withdrawals,observedAt:asOf});
test('refreshing overlapping dates replaces corrected payouts, merges coverage, and preserves the last balance',()=>{
  const original=pack('2026-11-01','2026-11-02',[row('2026-11-01',10),row('2026-11-02',20)]);
  original.balance={asOf,source:'wallet',amount:0,currency:'RUB'};
  const next=mergeFundEvidence(mergeFundEvidence({},original),pack('2026-11-02','2026-11-03',[row('2026-11-03',30)]));
  assert.deepEqual(next.withdrawals,[row('2026-11-01',10),row('2026-11-03',30)]);
  assert.deepEqual(next.balance,original.balance);
  assert.deepEqual(next.coverage,[{from:'2026-11-01',to:'2026-11-03',source}]);
  const gap=missingFundWindow(next.coverage,'2026-10-01','2026-11-03');
  assert.deepEqual(gap,{from:'2026-10-25',to:'2026-10-31'});
  assert.equal(missingFundWindow(next.coverage,'2026-11-01','2026-11-03'),null);
  assert.throws(()=>mergeFundEvidence(next,{...original,scopeId:'shop2'}),/账户归属/);
});
