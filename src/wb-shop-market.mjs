// Called inside the shop settings transaction. Returning to a market restores
// its own retry deadlines and partial finance pages.
export function switchWbSyncMarket(store,previous,next){
  const from=previous==='cn'?'cn':'ru', to=next==='cn'?'cn':'ru';
  if(from===to)return;
  const db=store.db;
  const copy=db.prepare('INSERT OR REPLACE INTO settings(key,value) SELECT ?,value FROM settings WHERE key=?');
  const drop=db.prepare('DELETE FROM settings WHERE key=?');
  for(const name of ['wbFinanceTask','wbFinanceCheckpoints','wbFinanceRejectedPage','wbPartialFinance','wbMarketplaceOrderState','wbFeedOrderState',
    'wbEndpointQuotas','wbStatisticsPages','wbStatisticsPending',
    'realtimeOrderState','realtimeOrderSchedule','realtimeFinanceState','officialRankingState']){
    const previousKey='wb-market:'+from+':'+name, nextKey='wb-market:'+to+':'+name;
    drop.run(previousKey);
    copy.run(previousKey,name);
    drop.run(name);
    copy.run(name,nextKey);
    drop.run(nextKey);
  }
}
