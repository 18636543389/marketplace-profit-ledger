import {storeRankObservationAdapter} from './store-rank-observations.mjs';

const adapter=storeRankObservationAdapter({
  platform:'wb',table:'wb_store_category_observations',identityField:'accountId',
  identityPattern:/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i,identityLabel:'卖家 ID',
  origins:['https://seller.wildberries.ru'],path:'',
  kind:'store_category_ordered_units_position',source:'WB 销售漏斗（卖家后台核对）',
  scope:'本店在 WB 指定类目、所示统计期间中的订购件数名次',rankLabel:'类目订购件数名次'
});
export const recordWbStoreRankObservation=adapter.write;
export const readWbStoreRankings=adapter.read;
