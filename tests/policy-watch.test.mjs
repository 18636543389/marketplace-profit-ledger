import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {createPolicyWatch,POLICY_SOURCES} from '../src/policy-watch.mjs';
import {createYandexContractRates} from '../src/yandex-contract-rates.mjs';

const start=Date.parse('2026-12-01T09:30:00+08:00');
const day=86400_000;
const datedLink=(date,title,slug)=>'<a href="/media/news/'+slug+'/"><span>Продавцам</span> '+date+' <strong>'+title+'</strong></a>';
const rates=(rate)=>'# Размещение товаров на витрине\n## Электроника {#electronics}\n|| Товар | '+rate+'% ||';
const wbMeasure='<a class="card" href="/measures/123"><time>2 апреля</time><p class="card_heading">Поддержка и выплаты</p></a>';
const spec='openapi: 3.0.0\npaths:\n  /api/v1/test:\n    get: {}\ncomponents:\n  schemas: {}';
const crossborderTerms='<main><h1>Interest Rates FBS</h1><table><tr><td>30%</td></tr></table></main>';
const lotmiAgreement='<main><nav>Menu</nav><article><h1>Services Agreement</h1><p>Table of Contents</p>'+
  '<blockquote>Revision dated 02 December 2026.</blockquote><h2>General Provisions</h2>'+
  '<h2>4. Cost of services and settlements</h2><p>4.1. The applicable appendix sets the price.</p>'+
  '<p>Contract for Sellers of Goods on the Platform</p></article><footer>Navigation</footer></main>';
const fixtures=()=>({
  'ozon-seller-news':datedLink('30.11.26','Новый тариф FBO','fee')+datedLink('10.02.25','Тарифы FBS','old')+datedLink('01.12.26','Праздничные дни','event'),
  'ozon-cn-workbook':Buffer.from('PK\x03\x04xl/workbook.xml PK\x05\x06'),
  'lotmi-cn-services-agreement':lotmiAgreement,
  'yandex-seller-news':'<li><h3>Оплата за услуги</h3><time dateTime="2026-01-02T00:00:00Z">2 января</time><a href="/chtojournal/oplata/"></a></li>',
  'wb-ru-offer':'%PDF-1.7\ncontract v1\n%%EOF',
  'wb-cn-offer':'%PDF-1.7\nChinese seller contract v1\n%%EOF',
  'wb-support':wbMeasure,
  'wb-rates-api':spec, 'wb-finance-api':spec,'wb-reports-api':spec,
  'wb-cn-rates-api':spec,'wb-cn-finance-api':spec,'wb-cn-reports-api':spec,
  'yandex-cn-fbs':crossborderTerms,'yandex-cn-fbp':crossborderTerms,'yandex-cn-fbslm':crossborderTerms,
  'lotmi-cn-seller-terms':'<main><h1>Lotmi</h1>回款便捷 每月两次结算，按时到账。多种经营工具 选择适合您的运营方式 跨境配送，卖家可以选择 GRS、FBP 以及 FBS。设置配送方式并填写商品库存。您已准备好开始销售</main>',
  'yandex-api-news':'### 20 ноября {#20-11-26}\n[GET v2/campaigns/orders](url)\n',
  'yandex-placement':rates(21)
});
function fixture(){
  const db=new DatabaseSync(':memory:');
  const state={time:start,body:fixtures(),advisories:[],calls:[]};
  const sourceFor=url=>POLICY_SOURCES.find(s=>s.url===url);
  const http=async(url,init)=>{
    const id=sourceFor(url)?.id;
    state.calls.push([id,init]);
    const x=state.body[id];
    if (typeof x==='function') return await x(url,init);
    return new Response(x);
  };
  const options={db,now:()=>state.time,fetchImpl:http,publish:notice=>state.advisories.push(notice)};
  return {state,db,options,watch:createPolicyWatch(options)};
}

test('first observation publishes only recent relevant articles; persisted daily schedule and file diffs survive a restart',async()=>{
  const {state,db,watch,options}=fixture();
  await Promise.all([watch.tick(),watch.tick()]);
  assert.equal(state.calls.length,POLICY_SOURCES.length);
  assert.equal(state.advisories.length,1);
  assert.equal(state.advisories[0].publishedAt,'2026-11-30');
  assert.equal(state.advisories[0].effectiveDate,null);
  assert.equal(state.advisories[0].market,'review');
  assert.equal(state.advisories[0].title,'Новый тариф FBO');
  assert.ok(watch.status().every(s=>s.status==='ok'&&s.nextCheckAt==='2026-12-02T01:00:00.000Z'));
  const restarted=createPolicyWatch(options);
  state.time=Date.parse('2026-12-02T00:59:59Z');
  await restarted.tick();
  assert.equal(state.calls.length,POLICY_SOURCES.length);
  state.time+=1000;
  state.body['wb-ru-offer']='%PDF-1.7 new version %%EOF';
  state.body['yandex-placement']=rates(22);
  state.body['wb-support']+=wbMeasure.replace('123','124').replace('Поддержка и выплаты','Комиссия для продавцов');
  state.body['ozon-seller-news']+=datedLink('01.12.26','Изменение стоимости доставки','second');
  await restarted.tick();
  assert.equal(state.advisories.length,5);
  assert.match(state.advisories.find(s=>s.sourceUrl.includes('placement')).summary,/Электроника/);
  assert.ok(state.advisories.some(n=>n.sourceUrl.endsWith('124')&&!n.publishedAt));
  state.time+=day;
  await restarted.tick();
  assert.equal(state.advisories.length,5);
  db.close();
});

test('source failures keep last success, obey rate limit, reject external redirect and retry independently',async()=>{
  const {state,db,watch}=fixture();
  await watch.tick();state.time+=day;
  state.body['yandex-placement']='<!doctype html>maintenance';
  state.body['wb-ru-offer']=()=>new Response('',{status:429,headers:{'Retry-After':'7200'}});
  state.body['ozon-seller-news']=()=>new Response('',{status:302,headers:{location:'https://example.com/' }});
  await watch.tick();
  const status=id=>watch.status().find(x=>x.id===id);
  assert.equal(status('wb-ru-offer').nextCheckAt,new Date(state.time+7200_000).toISOString());
  assert.match(status('yandex-placement').error,/未识别/);
  assert.match(status('ozon-seller-news').error,/重定向/);
  assert.ok(watch.status().every(s=>s.lastSuccessAt));
  state.body['yandex-placement']=rates(19); state.time+=15*60_000;
  await watch.tick();
  assert.equal(status('yandex-placement').status,'ok');assert.equal(status('wb-ru-offer').status,'unavailable');
  assert.equal(state.advisories.filter(s=>s.platform==='yandex').length,1);
  db.close();
});

test('outbox replays idempotency key after interrupted delivery, and meaningful reversions have fresh revisions',async()=>{
  const {state,db,options}=fixture();
  let attempted;
  const watcher=createPolicyWatch({...options,publish(n){attempted=n.id;throw Error('offline')}});
  await assert.rejects(watcher.tick(),/offline/);
  const restored=createPolicyWatch(options);await restored.tick();
  assert.equal(state.advisories[0].id,attempted);
  state.body['wb-ru-offer']='%PDF-1.7 contract v2 %%EOF';state.time+=day;await restored.tick();
  state.body['wb-ru-offer']=fixtures()['wb-ru-offer'];state.time+=day;await restored.tick();
  const ids=state.advisories.filter(s=>s.platform==='wb').map(s=>s.id);
  assert.equal(new Set(ids).size,2);db.close();
});

test('notifies once per specification revision and reports the affected API and official changelog date',async()=>{
  const {db,watch,state}=fixture();await watch.tick();
  state.time+=day;
  state.body['wb-rates-api']=spec.replace('get: {}','get: {deprecated: true}');
  state.body['yandex-api-news']='### 1 декабря {#1-12-26}\n[GET v2/orders](uri)\n退款\n'+state.body['yandex-api-news'];
  await watch.tick();
  assert.ok(state.advisories.some(n=>n.platform==='wb'&&n.summary.includes('/api/v1/test')));
  const update=state.advisories.find(n=>n.sourceUrl.endsWith('#1-12-26'));
  assert.equal(update.publishedAt,'2026-12-01');assert.match(update.summary,/GET v2\/orders/);
  db.close();
});

test('catalog revisions for one seller market and fulfillment stay separated',async()=>{
  const {db,watch,state}=fixture();await watch.tick();state.time+=day;
  state.body['wb-cn-finance-api']=spec.replace('get: {}','get: {deprecated: true}');
  state.body['yandex-cn-fbp']=crossborderTerms.replace('30%','22%');
  await watch.tick();
  const cn=state.advisories.filter(i=>i.market==='cn');
  assert.deepEqual(cn.map(i=>i.id.split(':')[0]).sort(),['wb-cn-finance-api','yandex-cn-fbp']);
  assert.ok(watch.status().some(s=>s.id==='wb-finance-api'&&s.market==='ru'));
  db.close();
});

function yandexWatchFixture(t){
  const {state,db,options}=fixture();
  const pricing=new DatabaseSync(':memory:');
  t.after(()=>{db.close();pricing.close();});
  const id='yandex-cn-fbs';
  const source=POLICY_SOURCES.find(item=>item.id===id);
  const sheet=percent=>'<main><h1>Interest Rates FBS model</h1>Publication Date: 01.11.2026 Effective Date: 01.11.2026'+
    '<table><tr><th>Департамент</th><th>Категория</th><th>Ставка</th><th>Department</th><th>Category</th><th>Rate</th></tr>'+
    '<tr><td>Авто</td><td>Тест</td><td>'+percent+'%</td><td>Auto</td><td>Test</td><td>'+percent+'%</td></tr></table></main>';
  const restart=()=>{
    const rates=createYandexContractRates(pricing);
    return createPolicyWatch({...options,onContract:(item,...args)=>item.id===id?rates.observe(item,...args):undefined});
  };
  const notices=()=>state.advisories.filter(item=>item.id.startsWith(id+':'));
  const saved=()=>db.prepare("SELECT hash,rev FROM policy_watch_items WHERE source=? AND item='rates'").get(id);
  state.body[id]=sheet(20);
  return {state,db,id,source,sheet,restart,notices,saved,pricing};
}

test('failed Yandex contract validation retains the valid watch digest, edition and revision until a genuine change', async t=>{
  const {state,id,sheet,restart,notices,saved,pricing}=yandexWatchFixture(t);
  const watcher=restart();
  await watcher.tick();
  const baseline=saved(), edition=()=>pricing.prepare('SELECT hash,verified FROM yandex_cn_contract_rates').all();
  const initialEdition=edition();
  const status=()=>watcher.status().find(source=>source.id===id);
  const succeeded=status().lastSuccessAt;
  state.time+=day;
  state.body[id]=sheet(20).replace('Test</td><td>20%','Test</td><td>21%');
  await watcher.tick();
  assert.equal(status().status,'unavailable');
  assert.match(status().error,/费率不一致/);
  assert.equal(status().lastSuccessAt,succeeded);
  assert.deepEqual(saved(),baseline);
  assert.deepEqual(edition(),initialEdition);
  state.body[id]=sheet(20);
  state.time=Date.parse(status().nextCheckAt);
  await restart().tick();
  assert.equal(status().status,'ok');
  assert.deepEqual(saved(),baseline);
  assert.equal(notices().length,0);
  state.time+=day;
  state.body[id]=sheet(21);
  await watcher.tick();
  assert.deepEqual(notices().map(item=>[item.revision,item.status]),[[2,'applied']]);
});

test('a legacy review hash is recovered quietly for verified rates and preserves a real change on restart',async t=>{
  const {state,db,id,source,sheet,restart,notices,saved}=yandexWatchFixture(t);
  await restart().tick();
  const installLegacy=(percent)=>{
    state.body[id]=sheet(percent);
    const rawHash=source.parse(Buffer.from(state.body[id]),source)[0].hash;
    const reviewHash=createHash('sha256').update('review:'+rawHash).digest('hex');
    db.prepare("UPDATE policy_watch_items SET hash=?,rev=rev+1 WHERE source=?").run(reviewHash,id);
    db.prepare("UPDATE policy_watch_sources SET failures=1,error='官方跨境合同未识别',due=0 WHERE id=?").run(id);
    return rawHash;
  };
  const restored=installLegacy(20);
  state.time+=day;
  await restart().tick();
  assert.equal(saved().hash,restored);
  assert.equal(saved().rev,2);
  assert.equal(notices().length,0);
  installLegacy(21);
  state.time+=day;
  await restart().tick();
  state.time+=day;
  await restart().tick();
  assert.deepEqual(notices().map(item=>[item.revision,item.status]),[[4,'applied']]);
});

test('WB China contract gets an independent baseline and only notifies on a PDF revision',async()=>{
  const {db,watch,state}=fixture();
  await watch.tick();
  const contracts=db.prepare("SELECT source, item FROM policy_watch_items WHERE source IN ('wb-ru-offer','wb-cn-offer') ORDER BY source").all();
  assert.deepEqual(contracts.map(row=>[row.source,row.item]),[['wb-cn-offer','offer-cn'],['wb-ru-offer','offer-ru']]);
  const notices=()=>state.advisories.filter(row=>row.platform==='wb');
  assert.equal(notices().length,0);
  state.time+=day;
  state.body['wb-cn-offer']='%PDF-1.7\nChinese seller contract v2\n%%EOF';
  await watch.tick();
  const [notice]=notices();
  assert.equal(notice.market,'cn');
  assert.equal(notice.status,'review');
  assert.match(notice.summary,/中国跨境卖家合同/);
  assert.match(notice.sourceUrl,/\/product_cn\/latest\.pdf$/);
  state.time+=day;
  await watch.tick();
  assert.equal(notices().length,1);
  db.close();
});

test('Lotmi service agreement tracks contract terms independently of navigation and historical Ozon rates',async()=>{
  const {db,watch,state}=fixture();
  const sourceId='lotmi-cn-services-agreement';
  const notices=()=>state.advisories.filter(n=>n.id.startsWith(sourceId+':'));
  await watch.tick();
  assert.equal(notices().length,0);
  state.time+=day;
  state.body[sourceId]=lotmiAgreement.replace('Menu','New menu').replace('Navigation','More links');
  await watch.tick();
  assert.equal(notices().length,0);
  state.time+=day;
  state.body[sourceId]=lotmiAgreement.replace('sets the price','sets the fee');
  await watch.tick();
  assert.equal(notices().length,1);
  const [notice]=notices();
  assert.equal(notice.market,'cn');
  assert.equal(notice.status,'review');
  assert.equal(notice.publishedAt,null);
  assert.equal(notice.effectiveDate,null);
  assert.match(notice.summary,/修订日期为 2026-12-02/);
  state.time+=day;
  state.body[sourceId]=lotmiAgreement.replace('02 December','31 February');
  await watch.tick();
  assert.equal(watch.status().find(s=>s.id===sourceId).status,'unavailable');
  assert.equal(notices().length,1);
  db.close();
});
