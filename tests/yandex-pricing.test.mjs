import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchYandexPlacement, parseYandexPlacement } from '../src/yandex-pricing.mjs';

const row = (...cells) => '<tr>' + cells.map(cell => `<td><p>${cell}</p></td>`).join('') + '</tr>';
const header = row('Родительская категория', 'Категория', 'Тариф FBY', 'Тариф FBS', 'Тариф Экспресс', 'Тариф DBS');
const html = '<table>' + header + row('Техника', 'A &amp; B', '13,5 %', '21%', '—', '15–20%')
  + row('Техника', 'Другая категория', '42%', '101%', '10%', '0%')
  + row('Техника', 'Другая категория', '43%', '50%', '10%', '0%') + '</table>';

test('public Yandex placement table binds each exact category to its own fulfillment column', async () => {
  const result = await fetchYandexPlacement({fetchImpl:async (url, options)=>{
    assert.equal(new URL(url).hostname,'yandex.ru');
    assert.equal(options.redirect,'error');
    assert.equal(options.headers.authorization,undefined);
    return new Response(html,{headers:{'content-type':'text/html; charset=utf-8'}});
  }});
  assert.equal(result.platform,'yandex');
  assert.deepEqual(result.rates.filter(rate=>rate.categoryName==='A & B').map(rate=>[rate.fulfillment,rate.commissionPercent]),[['FBY',13.5],['FBS',21]]);
  assert.deepEqual(result.rates.filter(rate=>rate.categoryName==='Другая категория').map(rate=>[rate.fulfillment,rate.commissionPercent]),[['EXPRESS',10],['DBS',0],['FBS',50]]);
  assert.deepEqual(parseYandexPlacement(html.replace('Тариф FBY','Другое поле')),[]);
});
