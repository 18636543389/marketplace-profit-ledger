import {gzipSync,gunzipSync} from 'node:zlib';

function isDay(value){
  if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value))return false;
  const time=Date.parse(value);
  return Number.isFinite(time)&&new Date(time).toISOString().slice(0,10)===value;
}

function checkScope(key){
  if(key!=='market' && !(typeof key==='string' && /^[a-f0-9]{64}$/.test(key)))throw new Error('WB 限流记录需要有效的范围标识。');
}

export function createWbTariffStore(store){
  const {db}=store;
  store.transaction(()=>db.exec(`
    CREATE TABLE IF NOT EXISTS wb_cn_tariff_days (
      day TEXT PRIMARY KEY,
      captured_at INTEGER NOT NULL,
      catalog BLOB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS wb_cn_tariff_cooldowns (
      scope TEXT PRIMARY KEY,
      retry_at INTEGER NOT NULL
    );
  `));
  const latest=db.prepare(`SELECT day,captured_at,
    CASE WHEN day=? AND captured_at=? THEN NULL ELSE catalog END AS catalog
    FROM wb_cn_tariff_days WHERE day<=? ORDER BY day DESC LIMIT 1`);
  const saveCatalog=db.prepare(`INSERT INTO wb_cn_tariff_days(day,captured_at,catalog) VALUES(?,?,?)
    ON CONFLICT(day) DO UPDATE SET captured_at=excluded.captured_at,catalog=excluded.catalog
    WHERE excluded.captured_at>wb_cn_tariff_days.captured_at`);
  const getRetry=db.prepare('SELECT retry_at FROM wb_cn_tariff_cooldowns WHERE scope=?');
  const setRetry=db.prepare(`INSERT INTO wb_cn_tariff_cooldowns(scope,retry_at) VALUES(?,?)
    ON CONFLICT(scope) DO UPDATE SET retry_at=MAX(retry_at,excluded.retry_at)`);
  let cached=null;
  return {
    latest(day){
      if(!isDay(day))return null;
      const row=latest.get(cached?.day||'',cached?.capturedAt||0,day);
      if(!row)return null;
      if(row.catalog)cached={day:row.day,capturedAt:row.captured_at,rows:JSON.parse(gunzipSync(row.catalog).toString('utf8'))};
      return cached;
    },
    save(day,capturedAt,rows){
      if(!isDay(day)||!Number.isSafeInteger(capturedAt)||capturedAt<=0||!Array.isArray(rows)||!rows.length)throw new Error('WB 中国费率快照无效。');
      const catalog=rows.map(({item,key,leaf,percent})=>{
        if(!/^wb-cn-[1-9]\d*$/.test(item?.categoryId)||typeof item.name!=='string'||!item.name.trim()||
          typeof key!=='string'||!key||typeof leaf!=='string'||!leaf||!Number.isFinite(percent)||percent<0||percent>100)
          throw new Error('WB 中国类目记录无效。');
        return {item:{id:item.categoryId,categoryId:item.categoryId,name:item.name,categoryName:item.name,categoryZh:item.categoryZh||''},key,leaf,percent};
      });
      const blob=gzipSync(JSON.stringify(catalog));
      const saved=saveCatalog.run(day,capturedAt,blob);
      if(saved.changes)cached={day,capturedAt,rows:catalog};
    },
    retryAt(key){
      checkScope(key);
      return getRetry.get(key)?.retry_at||0;
    },
    setRetryAt(key,untilMs){
      checkScope(key);
      if(!Number.isSafeInteger(untilMs)||untilMs<0)throw new Error('WB 重试时间无效。');
      setRetry.run(key,untilMs);
    }
  };
}
