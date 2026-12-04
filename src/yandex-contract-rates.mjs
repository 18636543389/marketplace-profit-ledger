import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {gzipSync,gunzipSync} from 'node:zlib';

export const contractModes={FBS:'fbs',FBP:'fbp',FBS_LAST_MILE:'fbslm'};
const bundled=new Map();
export function bundledContract(mode){
  if(!bundled.has(mode)){
    const file=new URL('./yandex-crossborder-'+contractModes[mode]+'-20261001.json.gz',import.meta.url);
    bundled.set(mode,JSON.parse(gunzipSync(readFileSync(file))));
  }
  return bundled.get(mode);
}
const digest=data=>createHash('sha256').update(data).digest('hex');
const contents=html=>html.replace(/<[^>]+>/g,' ').replace(/&nbsp;|&#160;/gi,' ').replace(/&amp;/g,'&').replace(/\s+/g,' ').trim();
const problem=message=>Error('官方跨境合同'+message+'，保留上次费率。');
function readDay(value){
  const parts=/^(\d{2})\.(\d{2})\.(\d{4})$/.exec(value||'');
  const day=parts&&[parts[3],parts[2],parts[1]].join('-');
  if(!day||!Number.isFinite(Date.parse(day))||new Date(day).toISOString().slice(0,10)!==day)throw problem('缺少有效日期');
  return day;
}
function parseContract(bytes,mode){
  const html=bytes.toString().match(/<main\b[^>]*>([\s\S]*?)<\/main>/i)?.[1];
  const heading=contents(html?.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1]||'');
  const titleMode=heading.match(/\b(FBP|FBS(?: Last Mile)?) model\b/i)?.[1].toUpperCase().replaceAll(' ','_');
  if(titleMode!==mode||!/<\/table>/i.test(html))throw problem('未识别到对应履约方式的完整表格');
  const intro=contents(html.slice(0,html.indexOf('<table')));
  const effectiveFrom=readDay(intro.match(/Effective Date\s*:\s*([\d.]+)/i)?.[1]);
  const published=readDay(intro.match(/Publication Date\s*:\s*([\d.]+)/i)?.[1]);
  const seed=bundledContract(mode), rows=new Map(), delayed={};
  const outsideDates=new Set(contents(html.replace(/<table\b[^>]*>[\s\S]*?<\/table>/gi,' ')).match(/\b\d{2}\.\d{2}\.\d{4}\b/g)?.map(readDay));
  const knownExceptions=seed.effectiveFrom===effectiveFrom?seed.effectiveFromByCategory||{}:{};
  const allowedDates=new Set([effectiveFrom,published,...Object.values(knownExceptions)]);
  if([...outsideDates].some(day=>!allowedDates.has(day)))throw problem('含待核实的分期生效条款');
  let headers=0;
  for(const match of html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)){
    const cells=Array.from(match[1].matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi),cell=>contents(cell[1]));
    if(cells.length!==6)throw problem('费率列数发生变化');
    if(cells[0]==='Департамент'&&cells[3]==='Department'&&/category/i.test(cells[4])){headers++;continue;}
    const name=cells[1].replace(/\s+-\s+/g,' / ');
    // Some FBP Dyson rows omit the English department and leave the last cell empty.
    const shifted=mode==='FBP' && cells[5]==='' && name.endsWith('(Dyson)') &&
      cells[3].includes(' - ') && cells[3].endsWith('(Dyson)');
    const englishCategory=shifted?cells[3]:cells[4];
    const en=(shifted?cells[4]:cells[5]).replace(',','.');
    const ru=cells[2].replace(',','.');
    const percentCell=/^\d+(?:[.,]\d+)?\s*%$/;
    if(!name||!englishCategory||percentCell.test(englishCategory)||!percentCell.test(ru)||!percentCell.test(en))throw problem('费率含未识别的数字或附注');
    const percent=parseFloat(ru);
    if(percent>100||percent!==parseFloat(en)||(rows.has(name)&&rows.get(name)!==percent))throw problem('同一类目的费率不一致');
    if(knownExceptions[name])delayed[name]=knownExceptions[name];
    rows.set(name,percent);
  }
  if(!rows.size||!headers||headers!==(html.match(/<table\b/gi)||[]).length ||
    (html.match(/<table\b/gi)||[]).length!==(html.match(/<\/table>/gi)||[]).length)throw problem('未读完官方类目表');
  return {effectiveFrom,rows:[...rows],effectiveFromByCategory:delayed,url:seed.url};
}
const sortRows=(a,b)=>a[0]<b[0]?-1:a[0]>b[0]?1:0;
const rateHash=sheet=>digest(JSON.stringify([sheet.rows.slice().sort(sortRows),Object.entries(sheet.effectiveFromByCategory||{}).sort(sortRows)]));
const seedHashes=new Map();
export function createYandexContractRates(db){
  db.exec('CREATE TABLE IF NOT EXISTS yandex_cn_contract_rates(mode TEXT NOT NULL, starts TEXT NOT NULL, contract_date TEXT NOT NULL, hash TEXT NOT NULL, verified TEXT NOT NULL, sheet BLOB NOT NULL, PRIMARY KEY(mode,starts))');
  const select=db.prepare('SELECT starts,contract_date,hash,verified FROM yandex_cn_contract_rates WHERE mode=? AND starts<=? ORDER BY starts DESC LIMIT 1');
  const lastEdition=db.prepare('SELECT starts,hash FROM yandex_cn_contract_rates WHERE mode=? AND contract_date=? ORDER BY starts DESC LIMIT 1');
  const load=db.prepare('SELECT sheet FROM yandex_cn_contract_rates WHERE mode=? AND starts=?');
  const insert=db.prepare('INSERT INTO yandex_cn_contract_rates VALUES(?,?,?,?,?,?) ON CONFLICT(mode,starts) DO UPDATE SET contract_date=excluded.contract_date,hash=excluded.hash,verified=excluded.verified,sheet=excluded.sheet');
  const cache=new Map();
  function observe(source,bytes,time,onValidatedRates){
    const mode=Object.keys(contractModes).find(key=>source.id==='yandex-cn-'+contractModes[key]);
    if(!mode || source.url!==bundledContract(mode).url)throw problem('来源与履约方式不符');
    const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Moscow'}).format(new Date(time));
    const sheet=parseContract(bytes,mode),hash=rateHash(sheet),seed=bundledContract(mode);
    if(!seedHashes.has(mode))seedHashes.set(mode,rateHash(seed));
    db.exec('BEGIN IMMEDIATE');
    try {
      const previous=lastEdition.get(mode,sheet.effectiveFrom);
      const current=select.get(mode,today);
      if(current?.contract_date>sheet.effectiveFrom)throw problem('来源返回了已被替代的旧版合同');
      const previousHash=previous?.hash||(sheet.effectiveFrom===seed.effectiveFrom?seedHashes.get(mode):null);
      onValidatedRates?.(previousHash??current?.hash??seedHashes.get(mode),hash);
      // If the platform silently edits an existing edition, use the first observed day for its correction.
      const starts=previousHash===hash?(previous?.starts||sheet.effectiveFrom):
        previousHash && today>sheet.effectiveFrom?today:sheet.effectiveFrom;
      if(previous?.hash===hash)db.prepare('UPDATE yandex_cn_contract_rates SET verified=max(verified,?) WHERE mode=? AND starts=?').run(today,mode,starts);
      else insert.run(mode,starts,sheet.effectiveFrom,hash,today,gzipSync(JSON.stringify(sheet)));
      db.exec('COMMIT');
      return '已核实 Yandex 跨境 '+mode.replaceAll('_',' ')+' 的 '+sheet.rows.length.toLocaleString('zh-CN')+' 个类目。定价按 '+starts+' 起适用的版本查询。';
    }catch(error){db.exec('ROLLBACK');throw error;}
  }
  function catalogs(date){
    const editions={};
    for(const mode of Object.keys(contractModes)){
      const row=select.get(mode,date);
      if(!row)continue;
      const key=[mode,row.starts,row.hash,row.verified].join(':');
      if(!cache.has(key)){
        const sheet=JSON.parse(gunzipSync(load.get(mode,row.starts).sheet));
        cache.set(key,{...sheet,effectiveFrom:row.starts,verifiedThrough:row.verified,key});
        if(cache.size>12)cache.delete(cache.keys().next().value);
      }
      editions[mode]=cache.get(key);
    }
    return editions;
  }
  return {observe,catalogs};
}
