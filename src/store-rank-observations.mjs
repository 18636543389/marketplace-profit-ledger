import {createHash} from 'node:crypto';

const fail=message=>Object.assign(new Error(message),{status:400});
const label=value=>typeof value==='string'?value.trim().replace(/\s+/gu,' '):'';
const dateMs=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)?Date.parse(value+'T00:00:00Z'):NaN;
function day(value){
  const stamp=dateMs(value);
  return Number.isFinite(stamp)&&new Date(stamp).toISOString().slice(0,10)===value;
}
function pageUrl(input,origins,path){
  let url;
  try{url=new URL(input);}catch{throw fail('缺少平台官方报告页面地址。');}
  if(!origins.includes(url.origin)||url.username||url.password||url.pathname.replace(/\/$/,'')!==path)throw fail('来源必须为平台官方排名报告页面。');
  return url.origin+(path||'/');
}

// Maintenance-only entry point for observations verified in the signed-in seller cabinet.
// It is deliberately separate from ledger spreadsheets and user-editable database tables.
export function storeRankObservationAdapter({platform,identityField,identityPattern,identityLabel,origins,path,table,kind,source,scope,rankLabel}){
 function write(store,shop,observation){
  const o=observation||{};
  if(shop?.platform!==platform||!shop.id||o.shopId!==shop.id)throw fail('观察记录的店铺标识与目标平台账本不一致。');
  const clientId=String(o[identityField]??'').trim();
  if(!identityPattern.test(clientId))throw fail('请提供已在平台后台核对的店铺 '+identityLabel+'。');
  const category=label(o.category),sellerName=label(o.sellerName),sourceUrl=pageUrl(o.sourceUrl,origins,path);
  if(!category||category.length>300||!sellerName||sellerName.length>180)throw fail('请填写后台显示的店铺名称与完整类目。');
  if(!day(o.from)||!day(o.to)||o.from>o.to)throw fail('后台排名的统计期间无效。');
  if(!Number.isSafeInteger(o.rank)||!Number.isSafeInteger(o.sellersCount)||o.rank<1||o.rank>o.sellersCount)throw fail('后台名次和竞争商家数无效。');
  const stamp=typeof o.observedAt==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(o.observedAt)&&day(o.observedAt.slice(0,10))?Date.parse(o.observedAt):NaN;
  if(!Number.isFinite(stamp)||new Date(stamp+3*3600000).toISOString().slice(0,10)<o.to)throw fail('缺少有效的后台核对时间，或核对时间早于统计期末。');
  const observedAt=new Date(stamp).toISOString(),categoryKey=category.normalize('NFKC').toLowerCase();
  const key=[shop.id,clientId,categoryKey,o.from,o.to];
  let status='recorded';
  store.transaction(()=>{
    const settings=store.get('settings',{});
    if((settings.platform&&settings.platform!==platform)||clientId!==String(settings[identityField]??'').trim())throw fail('平台后台 '+identityLabel+' 与该账本已绑定店铺不一致。');
    store.db.exec(`CREATE TABLE IF NOT EXISTS ${table} (
      shop_id TEXT NOT NULL, client_id TEXT NOT NULL, category_key TEXT NOT NULL,
      period_from TEXT NOT NULL, period_to TEXT NOT NULL, category TEXT NOT NULL, seller_name TEXT NOT NULL,
      rank INTEGER NOT NULL, sellers_count INTEGER NOT NULL, observed_at TEXT NOT NULL, source_url TEXT NOT NULL,
      PRIMARY KEY(shop_id,client_id,category_key,period_from,period_to))`);
    const existing=store.db.prepare(`SELECT rank,sellers_count,observed_at FROM ${table} WHERE shop_id=? AND client_id=? AND category_key=? AND period_from=? AND period_to=?`).get(...key);
    if(existing&&observedAt<=existing.observed_at){
      if(observedAt===existing.observed_at&&(o.rank!==existing.rank||o.sellersCount!==existing.sellers_count))throw fail('相同后台核对时间的名次存在冲突，原记录保留。');
      status=observedAt===existing.observed_at?'unchanged':'stale';
      return;
    }
    store.db.prepare(`INSERT INTO ${table}
      (shop_id,client_id,category_key,period_from,period_to,category,seller_name,rank,sellers_count,observed_at,source_url)
      VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(shop_id,client_id,category_key,period_from,period_to)
      DO UPDATE SET category=excluded.category,seller_name=excluded.seller_name,rank=excluded.rank,
      sellers_count=excluded.sellers_count,observed_at=excluded.observed_at,source_url=excluded.source_url`).run(...key,category,sellerName,o.rank,o.sellersCount,observedAt,sourceUrl);
  });
  return {status};
}

function read(store,shop,{from,to}){
  const settings=store.get('settings',{}),clientId=String(settings[identityField]??'').trim();
  if(shop.platform!==platform||(settings.platform&&settings.platform!==platform)||!clientId||!store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table))return [];
  const rows=store.db.prepare(`SELECT * FROM ${table} WHERE shop_id=? AND client_id=?
    AND period_to>=? AND period_to<=? ORDER BY category_key,period_to,period_from`).all(shop.id,clientId,from,to);
  const groups=new Map();
  for(const row of rows){
    const periodDays=(dateMs(row.period_to)-dateMs(row.period_from))/86400000+1;
    const id=platform+'-store-'+createHash('sha256').update(JSON.stringify([shop.id,clientId,row.category_key,periodDays])).digest('hex').slice(0,24);
    if(!groups.has(id))groups.set(id,{id,kind,name:row.category+' · '+periodDays+' 天',category:row.category,periodDays,source,sourceUrl:row.source_url,scope,rankLabel,historyKind:'official-period-observations',points:[]});
    groups.get(id).points.push({date:row.period_to,rank:row.rank,value:row.rank,sellersCount:row.sellers_count,sellerName:row.seller_name,sourcePeriod:{from:row.period_from,to:row.period_to},observedAt:row.observed_at});
  }
  return [...groups.values()];
}
 return {read,write};
}
