import test from 'node:test';
import assert from 'node:assert/strict';
import {ozonCompanyMarket,sellerMarket,shopPresentation} from '../src/shop-market.mjs';

test('official shop identity selects the market and display currency independently of its name',()=>{
  assert.equal(ozonCompanyMarket({country:'RUS',currency:'RUB'}),'ru');
  assert.equal(ozonCompanyMarket({country:'CHN',currency:'CNY'}),'cn');
  assert.equal(ozonCompanyMarket({country:'KAZ',currency:'RUB'}),'');
  const cn=shopPresentation('ozon',{shopName:'测试（跨境）',ozonOfficialMarket:'cn',ozonSellerMarket:'ru'});
  assert.deepEqual([cn.name,cn.platformName,cn.displayCurrency],['测试 · 跨境','Lotmi','CNY']);
  assert.equal(shopPresentation('ozon',{shopName:cn.name,ozonSellerMarket:'cn'}).name,cn.name);
  assert.equal(shopPresentation('wb',{shopName:'跨境店',wbSellerMarket:'ru'}).name,'跨境店 · 本土');
  assert.equal(sellerMarket('yandex',{yandexBusinessCurrency:'CNY',yandexSellerMarket:'ru'}),'cn');
  assert.equal(shopPresentation('ozon',{},'新店').name,'新店');
});
