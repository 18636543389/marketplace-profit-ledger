import {createHash} from 'node:crypto';
import ozonChinaTable from './ozon-crossborder-cn-20251201.json' with {type:'json'};

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const LIMIT = 8 * 1024 * 1024;
const sha = data => createHash('sha256').update(data).digest('hex');
const partsHash = parts => sha(JSON.stringify(Object.entries(parts).sort(([a],[b])=>a<b?-1:a>b?1:0)));
const iso = time => time == null ? null : new Date(time).toISOString();
const clean = text => text.replace(/<!--[\s\S]*?-->/g, ' ').replace(/<[^>]*>/g, ' ')
  .replace(/&nbsp;|&#160;/gi, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/[\u0000-\u001f\s]+/g, ' ').trim();
const officialDate = (y, m, d) => {
  const value = [y,m,d].join('-');
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().startsWith(value) ? value : null;
};
function atNine(time) {
  const day = new Date(time + 8 * 60 * MINUTE).toISOString().slice(0,10);
  const nine = Date.parse(day + 'T09:00:00+08:00');
  return time < nine ? nine : nine + DAY;
}
const topics = [
  ['佣金和费率', /комисси|тариф|вознагражден|коэффициент|ставк[аиу]/i],
  ['销售与结算', /оплат|плат[ёе]ж|финанс|выплат|компенсац|возврат|возмещен|начислен/i],
  ['物流与仓储', /логистик|доставк|хранени|отгрузк|кросс-док/i],
  ['定价与推广', /стоимост|ценообраз|цен[аыу]|скидк|продвижени|реклам/i],
  ['合同与履约', /договор|оферт|регламент|штраф|санкци/i],
  ['平台与服务名称', /переименова|новое название|сменит название|меняет название|更名|改名|renam/i]
];
function article(title, url, date, evidence = title) {
  const subjects = topics.filter(([,re]) => re.test(evidence)).map(([s]) => s);
  return {key:url, title:title.slice(0,350), url, date, hash:sha(evidence), relevant:subjects.length > 0,
    summary:'官方公告涉及' + subjects.join('、') + '。具体适用卖家、履约方式和生效时间需按原文核对。'};
}
function ozonNews(bytes, source) {
  const items = new Map();
  for (const match of bytes.toString().matchAll(/<a\b[^>]*\bhref=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    let url;
    try { url = new URL(match[1], source.url); } catch { continue; }
    if (url.origin !== new URL(source.url).origin || !/^\/media\/news\/[\w%-]+\/?$/.test(url.pathname)) continue;
    const label = clean(match[2]);
    const parsed = label.match(/Продавцам\s*(\d{2})\.(\d{2})\.(\d{2}(?:\d{2})?)\s*(.+)/i);
    if (!parsed) continue;
    const [,d,m,y,caption] = parsed;
    const date = officialDate(y.length === 2 ? '20' + y : y, m, d);
    if (!date) continue;
    const link = url.origin + url.pathname;
    const title = caption.split('#')[0].trim();
    if (title) items.set(link, article(title, link, date, caption));
  }
  return [...items.values()];
}
function yandexJournal(bytes, source) {
  const items = [];
  for (const [card] of bytes.toString().matchAll(/<li\b[^>]*>[\s\S]*?<\/li>/gi)) {
    const title = card.match(/<h3\b[^>]*>([\s\S]*?)<\/h3>/i)?.[1];
    const date = card.match(/<time\b[^>]*datetime=["'](\d{4}-\d{2}-\d{2})/i)?.[1];
    const path = card.match(/href=["'](\/chtojournal\/[\w%-]+\/)["']/i)?.[1];
    if (title && date && officialDate(...date.split('-')) && path) items.push(article(clean(title),new URL(path,source.url).href,date));
  }
  return items;
}
function yandexRates(bytes, source) {
  const text = bytes.toString().replace(/\r/g,'');
  const start = text.search(/^# Размещение товаров на\sвитрине\s*$/m);
  if (start < 0) return [];
  const body = text.slice(start).split('<!-- source: ru/_includes/footer.md -->')[0];
  if (!/^\|\|[^\n]+\d+(?:[.,]\d+)?%[^\n]*\|\|/m.test(body)) return [];
  const sections = body.split(/(?=^## )/m);
  const parts = {};
  for (const section of sections) {
    const header = section.match(/^## (.+?)\s+\{#[\w-]+\}/m)?.[1] ?? '计费说明';
    parts[header] = sha(section.replace(/<!--[^]*?-->/g,'').replace(/\s+/g,' ').trim());
  }
  return [{key:'rates', url:source.url.replace(/\.md$/,''), title:source.name, hash:partsHash(parts), relevant:true, parts,
    summary:'官方类目费率表或计费说明有修订。'}];
}
function wbOffer(bytes, source) {
  if (bytes.subarray(0,5).toString() !== '%PDF-' || !bytes.subarray(-1024).toString('latin1').includes('%%EOF')) return [];
  return [{key:'offer-'+source.market, url:source.url, title:source.name, hash:sha(bytes), relevant:true,
    summary:source.name+'的官方 PDF 文件已更换。系统已记录文件版本，具体条款、适用卖家及生效日期待比对原文。'}];
}
function wbMeasures(bytes, source) {
  const items = new Map();
  for (const [,path,card] of bytes.toString().matchAll(/<a\b[^>]*href=["'](\/measures\/\d+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const heading = card.match(/<p\b[^>]*class=["'][^"']*heading[^"']*["'][^>]*>([\s\S]*?)<\/p>/i);
    if (!heading) continue;
    const url = new URL(path,source.url).href;
    // The Russian index generally prints only a day/month. Do not invent a year.
    items.set(path,article(clean(heading[1]),url,null));
  }
  return [...items.values()];
}
function wbApi(bytes, source) {
  const text=bytes.toString().replace(/\r/g,'');
  const start=text.indexOf('\npaths:\n');
  if (start<0 || !/^openapi: 3\./m.test(text)) return [];
  const payload=text.slice(start+8);
  const components=payload.indexOf('\ncomponents:\n');
  if (components<0) return [];
  const parts={};
  const blocks=payload.slice(0,components).split(/(?=^  \/)/m);
  for (const block of blocks) {
    const key=block.match(/^  (\/[^\s]+):\s*$/m)?.[1];
    if (key) parts[key]=sha(block.trimEnd());
  }
  if (!Object.keys(parts).length) return [];
  parts['公共数据结构']=sha(payload.slice(components).trimEnd());
  return [{key:'schema',url:source.url,title:source.name,hash:partsHash(parts),parts,relevant:true,
    summary:'官方接口说明发生变化。'}];
}
function yandexApi(bytes, source) {
  const text=bytes.toString().replace(/\r/g,'');
  const blocks=text.split(/(?=^### .+\{#\d{1,2}-\d{1,2}-\d{2,4}\})/m);
  const rows=[];
  for (const block of blocks) {
    const heading=block.match(/^### [^\n]+\{#((\d{1,2})-(\d{1,2})-(\d{2}(?:\d{2})?))\}/);
    if (!heading) continue;
    const [,anchor,day,month,year]=heading;
    const date=officialDate(year.length===2?'20'+year:year, month.padStart(2,'0'),day.padStart(2,'0'));
    if (!date) continue;
    const content=block.replace(/<!--[^]*?-->/g,'').replace(/\s+/g,' ').trim();
    const methods=[...new Set([...content.matchAll(/\[((?:GET|POST|PUT|DELETE|PATCH)\s+[^\]]+)\]/g)].map(m=>m[1]))];
    const scopes=[];
    if (/orders|заказ/i.test(content)) scopes.push('订单');
    if (/tariffs|prices|тариф|комисси|цен[ау]/i.test(content)) scopes.push('定价及佣金');
    if (/report|payment|finance|выплат|отч[её]т/i.test(content)) scopes.push('财务与报表');
    if (/return|refund|возврат/i.test(content)) scopes.push('退款');
    const url=source.url.replace(/\.md$/,'')+'#'+anchor;
    rows.push({key:date,url,date,title:'Yandex 卖家 API 更新 · '+date,relevant:scopes.length>0,hash:sha(content),
      summary:'相关范围：'+scopes.join('、')+'。'+(methods.length?'公告所列接口包括 '+methods.slice(0,4).join('、')+'。':'')});
  }
  return rows;
}
function ozonChinaWorkbook(bytes,source) {
  if (bytes.length<4 || bytes.readUInt32BE(0)!==0x504b0304 || !bytes.includes(Buffer.from('xl/workbook.xml')) || bytes.lastIndexOf(Buffer.from([0x50,0x4b,0x05,0x06])) < 0) return [];
  return [{key:'cn-workbook', url:source.url,title:source.name,hash:sha(bytes),relevant:true,
    summary:'账本当前引用的 Ozon 中国跨境官方工作簿文件已更换，需复核新版范围和生效日期。'}];
}
function yandexCrossborderTerms(bytes,source) {
  const body = bytes.toString().match(/<main\b[^>]*>([\s\S]*?)<\/main>/i)?.[1];
  if (!body || !/<h1\b[^>]*>[\s\S]*?(?:ставки|Interest Rates)/i.test(body) || !/<tr\b/i.test(body)) return [];
  const text = clean(body);
  if (!/\d(?:[.,]\d+)?\s*%/.test(text)) return [];
  const readDate=label=>{
    const match=text.slice(0,4000).match(new RegExp(label+'\\s*[:：]\\s*(\\d{2})\\.(\\d{2})\\.(\\d{4})','i'));
    return match?officialDate(match[3],match[2],match[1]):null;
  };
  return [{key:'rates',url:source.url,title:source.name,hash:sha(text),relevant:true,
    date:readDate('Publication Date'),effectiveDate:readDate('Effective Date'),
    summary:'中国跨境卖家合同费率表已修订。所示生效日为表头日期，另列日期的类目按条款生效。'}];
}
function lotmiSellerTerms(bytes,source) {
  const html=bytes.toString().replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi,'');
  const reading=clean(html);
  const sections=[
    ['结算',/回款便捷(.{6,420}?)多种经营工具/],
    ['履约',/选择适合您的运营方式(.{30,2800}?)您已准备好开始销售/]
  ];
  const parts=Object.fromEntries(sections.flatMap(([label,expression])=>{
    const body=reading.match(expression)?.[1];
    return body?[[label,sha(body.trim())]]:[];
  }));
  if(!reading.includes('Lotmi')||Object.keys(parts).length!==sections.length)return [];
  return [{key:'seller-terms',url:source.url,title:source.name,hash:partsHash(parts),parts,relevant:true,
    summary:'Lotmi 中国卖家中心已更新公开说明，请核对所列结算或履约条件。'}];
}
function lotmiServicesAgreement(bytes,source) {
  const html=bytes.toString().replace(/<(script|style|nav|aside|button)\b[^>]*>[\s\S]*?<\/\1>/gi,'');
  const title=[...html.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi)]
    .find(match=>clean(match[1]).toLowerCase()==='services agreement');
  if(!title)return [];
  const afterTitle=html.slice(title.index+title[0].length);
  const boundary=/<\/(?:article|main)>|<footer\b/i.exec(afterTitle);
  const visible=clean(boundary?afterTitle.slice(0,boundary.index):afterTitle);
  const navigation=visible.search(/\b(?:hide|collapse) navigation\b|Скрыть навигацию|©/i);
  if(!boundary && navigation<0)return [];
  const document=navigation<0?visible:visible.slice(0,navigation).trim();
  const revision=/\bRevision dated (\d{1,2}) ([A-Za-z]+) (\d{4})\b/i.exec(document);
  if(!revision)return [];
  const months='january february march april may june july august september october november december'.split(' ');
  const month=months.indexOf(revision[2].toLowerCase())+1;
  const revisionDate=officialDate(revision[3],String(month).padStart(2,'0'),revision[1].padStart(2,'0'));
  const agreement=document.slice(revision.index);
  if(!revisionDate || !/general provisions/i.test(agreement) || !/cost of services and settlements/i.test(agreement) ||
     !/contract for sellers of goods on the platform/i.test(agreement))return [];
  // The document labels its revision date, but does not give a general publication or effective date.
  return [{key:'services-agreement',url:source.url,title:source.name,hash:sha(agreement),relevant:true,
    summary:'Lotmi 服务协议正文已更新，官方修订日期为 '+revisionDate+'。具体服务费用及结算条件请按相应附件和实际服务报告核对。'}];
}
export const POLICY_SOURCES = [
  {id:'ozon-seller-news',platform:'ozon',market:'review',name:'Ozon 俄罗斯卖家公告',url:'https://seller.ozon.ru/media/news/',parse:ozonNews},
  {id:'lotmi-cn-seller-terms',platform:'ozon',market:'cn',name:'Lotmi 中国卖家中心履约及结算说明',url:'https://seller.lotmi.cn/',parse:lotmiSellerTerms},
  {id:'lotmi-cn-services-agreement',platform:'ozon',market:'cn',name:'Lotmi 中国站服务协议',url:'https://docs.lotmi.cn/legal/en/terms-of-use/ot-services-contract/',parse:lotmiServicesAgreement},
  {id:'ozon-cn-workbook',platform:'ozon',market:'cn',name:'Ozon Global 历史跨境佣金附件',url:ozonChinaTable.sourceUrl,parse:ozonChinaWorkbook},
  {id:'wb-ru-offer',platform:'wb',market:'ru',name:'WB 俄罗斯卖家合同',url:'https://static-basket-02.wb.ru/vol20/offers/prd/product/latest.pdf',parse:wbOffer},
  {id:'wb-cn-offer',platform:'wb',market:'cn',name:'WB 中国跨境卖家合同',url:'https://static-basket-02.wbbasket.ru/vol20/offers/prd/product_cn/latest.pdf',parse:wbOffer},
  {id:'wb-support',platform:'wb',market:'review',name:'WB 卖家支持措施公告',url:'https://esg.rwb.ru/measures',parse:wbMeasures},
  ...[['rates','佣金与运费','10-rates'],['finance','财务','13-finances'],['reports','订单统计与报表','12-reports']].flatMap(([slug,name,file])=>
    ['ru','cn'].map(market=>({id:market==='ru'?'wb-'+slug+'-api':'wb-cn-'+slug+'-api',
      platform:'wb',market,name:'WB '+name+'接口规范',url:'https://dev.wildberries.'+market+'/api/swagger/yaml/en/'+file+'.yaml',parse:wbApi}))),
  {id:'yandex-seller-news',platform:'yandex',market:'review',name:'Yandex 卖家官方资讯',url:'https://partner.market.yandex.ru/chtojournal/tag/market-news/',parse:yandexJournal},
  {id:'yandex-api-news',platform:'yandex',market:'review',name:'Yandex 卖家 API 变更日志',url:'https://yandex.ru/dev/market/partner-api/doc/ru/changelog/all.md',parse:yandexApi},
  {id:'yandex-placement',platform:'yandex',market:'ru',name:'Yandex 类目费率与计费说明',url:'https://yandex.ru/support/marketplace/ru/introduction/rates/placement.md',parse:yandexRates},
  ...[['fbs','FBS',''],['fbp','FBP','_fbp'],['fbslm','FBS Last Mile','_fbslm']].map(([id,model,suffix])=>({
    id:'yandex-cn-'+id,platform:'yandex',market:'cn',name:'Yandex 跨境 '+model+' 合同费率表',
    url:'https://yandex.ru/legal/marketplace_crossborder_services_rate_table'+suffix+'/ru/',parse:yandexCrossborderTerms,maxBytes:32*1024*1024}))
];

async function readSource(fetchImpl, source) {
  const origin = new URL(source.url).origin;
  let url = source.url;
  const cookies = new Map();
  const signal = AbortSignal.timeout(30000);
  for (let step=0; step<5; step++) {
    const headers = {Accept:'*/*'};
    // Carry only anonymous, same-origin redirect cookies within this single fetch.
    if (cookies.size) headers.Cookie = [...cookies].map(([k,v])=>k+'='+v).join('; ');
    const res = await fetchImpl(url, {headers, redirect:'manual', signal});
    if ([301,302,303,307,308].includes(res.status)) {
      const loc = res.headers.get('location');
      await res.body?.cancel();
      if (!loc) throw Error('官方来源的重定向缺少地址');
      const next = new URL(loc,url);
      if (next.origin !== origin || next.username || next.password) throw Error('来源重定向到未登记的域名');
      for (const item of res.headers.getSetCookie?.() || []) {
        const pair = item.split(';')[0];
        const sep = pair.indexOf('=');
        if (sep > 0 && pair.length < 4096) cookies.set(pair.slice(0,sep),pair.slice(sep+1));
      }
      url = next.href;
      continue;
    }
    if (!res.ok) {
      const err = Error('官方来源返回 HTTP ' + res.status);
      err.retryAfter = res.headers.get('retry-after');
      await res.body?.cancel();
      throw err;
    }
    const reader = res.body?.getReader();
    if (!reader) throw Error('官方来源返回空内容');
    const chunks = [];
    let size = 0;
    while (true) {
      const {done,value} = await reader.read();
      if (done) break;
      size += value.length;
      if (size > (source.maxBytes || LIMIT)) { await reader.cancel(); throw Error('官方资料超过读取上限'); }
      chunks.push(value);
    }
    const bytes=Buffer.concat(chunks,size);
    const records = source.parse(bytes,source);
    if (!records.length) throw Error('未识别到官方条目，保留上次成功记录');
    return {records,bytes};
  }
  throw Error('官方来源重定向次数超限');
}
function delayUntil(error, time, failures) {
  const delay = Math.min(360,15 * 2 ** Math.min(5,failures-1)) * MINUTE;
  const header = error.retryAfter;
  const retry = /^\d+$/.test(header || '') ? time + Number(header)*1000 : Date.parse(header || '');
  return Math.max(time + delay,Number.isFinite(retry) && retry <= 8.64e15 ? retry : 0);
}
export function createPolicyWatch({db, now=Date.now, fetchImpl=fetch, publish,onContract}) {
  db.exec(`CREATE TABLE IF NOT EXISTS policy_watch_sources(
    id TEXT PRIMARY KEY, attempted INTEGER, succeeded INTEGER, due INTEGER NOT NULL DEFAULT 0,
    failures INTEGER NOT NULL DEFAULT 0, error TEXT NOT NULL DEFAULT '', items INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS policy_watch_items(
    source TEXT NOT NULL, item TEXT NOT NULL, hash TEXT NOT NULL, parts TEXT NOT NULL,
    rev INTEGER NOT NULL, PRIMARY KEY(source,item));
    CREATE TABLE IF NOT EXISTS policy_watch_outbox(id TEXT PRIMARY KEY, payload TEXT NOT NULL);`);
  const read = db.prepare('SELECT * FROM policy_watch_sources WHERE id=?');
  const claim = db.prepare('UPDATE policy_watch_sources SET attempted=?,due=? WHERE id=? AND due<=?');
  const readItem = db.prepare('SELECT * FROM policy_watch_items WHERE source=? AND item=?');
  const writeItem = db.prepare('INSERT OR REPLACE INTO policy_watch_items VALUES(?,?,?,?,?)');
  const repairLegacyHash = db.prepare('UPDATE policy_watch_items SET hash=? WHERE source=? AND item=? AND hash=?');
  const enqueue = db.prepare('INSERT OR IGNORE INTO policy_watch_outbox VALUES(?,?)');
  for (const source of POLICY_SOURCES) db.prepare('INSERT OR IGNORE INTO policy_watch_sources(id) VALUES(?)').run(source.id);

  async function check(source) {
    const time = Number(now()), prior = read.get(source.id);
    if (prior.due > time || !claim.run(time,time+2*MINUTE,source.id,time).changes) return;
    try {
      const {records,bytes} = await readSource(fetchImpl,source);
      if(onContract && source.id.startsWith('yandex-cn-')){
        const record=records[0], legacyHash=sha('review:'+record.hash);
        const old=readItem.get(source.id,record.key);
        // 旧版会把解析错误存成合同修订。核验成功后才修复旧摘要。
        // 费率有变化时先留下旧费率摘要，即使写入定价库后中断，重试也会发出通知。
        const repair=old?.hash===legacyHash?(previousRates,currentRates)=>{
          const baseline=previousRates===currentRates?record.hash:previousRates;
          repairLegacyHash.run(baseline,source.id,record.key,legacyHash);
        }:undefined;
        record.systemChange=onContract(source,bytes,time,repair);
      }
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const record of records) {
          const old = readItem.get(source.id,record.key);
          if (old?.hash === record.hash) continue;
          const revision = (old?.rev || 0)+1;
          const parts = record.parts || {};
          writeItem.run(source.id,record.key,record.hash,JSON.stringify(parts),revision);
          const date = Date.parse(record.date || '');
          const fresh = date >= time - 7*DAY && date <= time + DAY;
          if (!record.relevant || (!old && !prior.succeeded && !fresh)) continue;
          // A newly surfaced, old article in a reordered feed is not a policy update.
          if (!old && prior.succeeded && Number.isFinite(date) && date < prior.succeeded - 7*DAY) continue;
          let summary = record.summary;
          if (old && record.parts) {
            const before = JSON.parse(old.parts);
            const affected = [...new Set([...Object.keys(before), ...Object.keys(parts)])].filter(k=>before[k]!==parts[k]);
            summary += ' 变动部分：' + affected.join('、') + '。';
          }
          const id = source.id + ':' + sha(record.key).slice(0,20) + ':' + revision;
          const notice = {id,platform:source.platform,market:source.market,title:(old ? '官方资料修订 · ' : '')+record.title,
            summary,sourceUrl:record.url,publishedAt:record.date || null,effectiveDate:record.effectiveDate||null,systemChange:record.systemChange,status:record.systemChange?'applied':'review',revision};
          enqueue.run(id,JSON.stringify(notice));
        }
        db.prepare("UPDATE policy_watch_sources SET succeeded=?,due=?,failures=0,error='',items=? WHERE id=?")
          .run(time,atNine(time),records.length,source.id);
        db.exec('COMMIT');
      } catch (err) { db.exec('ROLLBACK'); throw err; }
    } catch (err) {
      const failures = prior.failures+1;
      const message = /^(官方|未识别|来源)/.test(err.message) ? err.message : '官方来源暂未读取成功';
      db.prepare('UPDATE policy_watch_sources SET due=?,failures=?,error=? WHERE id=?')
        .run(delayUntil(err,time,failures),failures,message,source.id);
    }
  }
  async function cycle() {
    await Promise.all(POLICY_SOURCES.map(check));
    for (const {id,payload} of db.prepare('SELECT id,payload FROM policy_watch_outbox ORDER BY rowid').all()) {
      await publish(JSON.parse(payload));
      db.prepare('DELETE FROM policy_watch_outbox WHERE id=?').run(id);
    }
  }
  let active;
  return {
    tick() {
      if (!active) active=cycle().finally(()=>{active=null;});
      return active;
    },
    status() {
      return POLICY_SOURCES.map(({id,name,platform,market,url})=>{
        const row=read.get(id);
        return {id,name,platform,market,url,status:row.error?'unavailable':row.succeeded!=null?'ok':'pending',
          lastAttemptAt:iso(row.attempted),lastSuccessAt:iso(row.succeeded),nextCheckAt:row.due?iso(row.due):null,
          itemCount:row.items,error:row.error};
      });
    }
  };
}
