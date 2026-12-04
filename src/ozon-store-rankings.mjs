import {storeRankObservationAdapter} from './store-rank-observations.mjs';

const adapter=storeRankObservationAdapter({
  platform:'ozon',table:'ozon_store_category_observations',identityField:'clientId',identityPattern:/^[1-9]\d*$/,identityLabel:'Client-Id',
  origins:['https://seller.ozon.ru','https://seller.ozonru.cn'],path:'/app/analytics/what-to-sell/competitive-position',
  kind:'store_category_turnover_position',source:'Ozon Seller · 类目竞争位置（后台核对）',
  scope:'本店在 Ozon 指定类目、所示统计期间中的成交额名次',rankLabel:'类目成交额名次'
});
export const recordOzonStoreRankObservation=adapter.write;
export const readOzonStoreRankings=adapter.read;
