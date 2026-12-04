import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {bundledContract,createYandexContractRates} from '../src/yandex-contract-rates.mjs';
import {lookupCrossborderRates} from '../src/wb-yandex-crossborder.mjs';
const source = {id:'yandex-cn-fbs',url:bundledContract('FBS').url};
const [categoryName,oldRate]=bundledContract('FBS').rows[0];
function contract(date,percent,english=percent,mode='FBS',cells){
  const row=cells=>'<tr>'+cells.map(cell=>'<td>'+cell+'</td>').join('')+'</tr>';
  return Buffer.from('<main><h1>Interest rates for '+mode+' model</h1>Publication Date: '+date+' Effective Date: '+date+
    '<table>'+row(['Департамент','Категория — полный путь','Ставка','Department','Category — full path','Rate'])+
    row(cells??['Авто',categoryName.replaceAll(' / ',' - '),percent+'%','Auto','Auto - Test',english+'%'])+'</table></main>');
}
test('FBP accepts the shifted English cells in Dyson rows and rejects ambiguous or conflicting rates',t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const rates=createYandexContractRates(db);
  const fbp={id:'yandex-cn-fbp',url:bundledContract('FBP').url};
  const date=Date.parse('2026-12-04T12:00:00Z');
  const category='Бытовая техника - Очистители воздуха (Dyson)';
  const english='Household appliances - Air purifiers (Dyson)';
  const cells=['Бытовая техника',category,'5,00%',english,'5,00%',''];
  const table=(columns,mode='FBP')=>contract('01.12.2026',5,5,mode,columns);
  rates.observe(fbp,table(cells),date);
  const key=category.replaceAll(' - ',' / ');
  assert.deepEqual(rates.catalogs('2026-12-04').FBP.rows,[[key,5]]);
  for(const columns of [
    [...cells.slice(0,4),'7,00%',''],
    [...cells.slice(0,5),'5,00%'],
    [...cells.slice(0,3),'Household appliances','5,00%',''],
  ])assert.throws(()=>rates.observe(fbp,table(columns),date),/保留上次费率/);
  assert.throws(()=>rates.observe(source,table(cells,'FBS'),date),/保留上次费率/);
  assert.deepEqual(rates.catalogs('2026-12-04').FBP.rows,[[key,5]]);
});
test('Yandex China pricing selects the effective contract per model and reuses a verified edition after a failed refresh',async t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const rates=createYandexContractRates(db);
  const now=date=>Date.parse(date+'T12:00:00Z');
  const quote=async(date,fulfillment='FBS',provider=rates)=>
    (await lookupCrossborderRates({platform:'yandex',categoryName,fulfillment,date,contractCatalogs:provider.catalogs})).rates[0];
  // The first new issue is obtained the day before the announced effective date.
  rates.observe(source,contract('20.11.2026',17),now('2026-11-19'));
  assert.equal((await quote('2026-11-19')).commissionPercent,oldRate);
  assert.equal((await quote('2026-11-20')).commissionPercent,17);
  assert.equal((await quote('2026-11-20','FBP')).commissionPercent,bundledContract('FBP').rows[0][1]);
  assert.equal((await quote('2026-11-20','FBS_LAST_MILE')).commissionPercent,bundledContract('FBS_LAST_MILE').rows[0][1]);
  rates.observe(source,contract('20.11.2026',17),now('2026-11-23'));
  assert.equal((await quote('2026-11-23')).reference,false);
  // A correction without a new effective date starts when first observed.
  rates.observe(source,contract('20.11.2026',18),now('2026-11-24'));
  assert.equal((await quote('2026-11-23')).commissionPercent,17);
  assert.equal((await quote('2026-11-24')).commissionPercent,18);
  for(const unusable of [contract('20.11.2026',91,18),contract('20.11.2026',14,14,'FBP'),Buffer.from('<main>blocked page</main>')]){
    assert.throws(()=>rates.observe(source,unusable,now('2026-11-25')),/保留上次费率/);
  }
  const recovered=createYandexContractRates(db);
  assert.equal((await quote('2026-11-25','FBS',recovered)).commissionPercent,18);
  assert.equal((await quote('2026-11-25','FBS',recovered)).reference,true);
  assert.equal(db.prepare('SELECT count(*) n FROM yandex_cn_contract_rates').get().n,2);
});
