import {createPolicyWatch,POLICY_SOURCES} from './policy-watch.mjs';
import {createPolicyNotifications} from './policy-notifications.mjs';
import {reviewedPolicyUpdates} from './reviewed-policy-updates.mjs';

const MINUTE = 60000;
const rateSources = ['wb-cn', 'yandex-ru'];
const officialLink = value => value ? new URL(value).origin + new URL(value).pathname.replace(/\/$/, '') : '';
const reviewedLinks = new Set(reviewedPolicyUpdates.filter(item => item.sourceUrl).map(item => officialLink(item.sourceUrl)));

function nextDaily(stamp) {
  const date = new Date(stamp + 8 * 3600000).toISOString().slice(0, 10);
  const nine = Date.parse(date + 'T09:00:00+08:00');
  return stamp < nine ? nine : nine + 86400000;
}

export function createPolicyService({db, isOwnerActive, hasPolicyShop, mail, pricing, fetchImpl, now = Date.now}) {
  const notices = createPolicyNotifications({db, isOwnerActive, hasPolicyShop, mail, now});
  const backfillMarket = db.prepare("UPDATE policy_notices SET market=? WHERE platform=? AND id GLOB ? AND market='review'");
  for(const source of POLICY_SOURCES){
    if(source.market!=='review')backfillMarket.run(source.market,source.platform,source.id+':*');
  }
  const watch = createPolicyWatch({db, fetchImpl, now,onContract:pricing?.saveYandexCrossborderRates,publish(item) {
    if (item.revision === 1 && reviewedLinks.has(officialLink(item.sourceUrl))) return;
    notices.publish({...item, systemChange:item.systemChange || '待核实对算账和定价的影响。已发布的系统调整会单独通知。'});
  }});
  db.exec(`CREATE TABLE IF NOT EXISTS policy_rate_checks (
    id TEXT PRIMARY KEY, checked_at INTEGER NOT NULL, next_at INTEGER NOT NULL, failures INTEGER NOT NULL, result TEXT NOT NULL
  )`);
  const read = db.prepare('SELECT * FROM policy_rate_checks WHERE id=?');
  const write = db.prepare('INSERT OR REPLACE INTO policy_rate_checks VALUES (?,?,?,?,?)');
  for (const update of reviewedPolicyUpdates) notices.publish(update);
  let timer, running, stopped = false;

  async function refreshRates() {
    const time = Number(now());
    const due = rateSources.filter(id => !read.get(id) || read.get(id).next_at <= time);
    if (!due.length) return;
    // Replay unannounced rate changes from the pricing database, including across a process restart.
    const results = await pricing.refreshOfficialRates({only:due});
    for (const change of pricing.officialRateChanges()) {
      notices.publish({id:change.changeId, platform:change.platform, market:change.market, title:change.platform === 'wb' ? 'WB 中国跨境类目佣金表更新' : 'Yandex 俄罗斯类目费率表更新',
        summary:change.summary, sourceUrl:change.sourceUrl, effectiveDate:change.effectiveFrom,
        systemChange:'新定价查询使用已读取的对应市场费率。历史方案保留其保存时的报价。'});
    }
    for (const result of results) {
      if (!due.includes(result.id)) continue;
      const failures = result.status === 'unavailable' ? (read.get(result.id)?.failures || 0) + 1 : 0;
      const retry = Math.max(Date.parse(result.retryAt) || 0, time + Math.min(360, 15 * 2 ** Math.min(failures - 1, 5)) * MINUTE);
      write.run(result.id, time, failures ? retry : nextDaily(time), failures, JSON.stringify(result));
    }
  }
  async function cycle() {
    const work = await Promise.allSettled([watch.tick(), refreshRates()]);
    for (const job of work) if (job.status === 'rejected') console.warn('平台政策检查未完成，将在下一轮重试。');
    if (!stopped) await notices.tick();
  }
  function tick() {
    if (stopped) return Promise.resolve();
    if (!running) running = cycle().finally(() => { running = null; });
    return running;
  }
  function start() {
    if (timer || stopped) return;
    const check = () => { void tick().catch(() => console.warn('父账号更新通知待重试。')); };
    timer = setInterval(check, MINUTE);
    timer.unref();
    check();
  }
  return {
    start, tick, markRead:notices.markRead,
    inbox(ownerId, page) {
      return {...notices.inbox(ownerId, page), sources:watch.status(), rates:rateSources.map(id => {
        const row = read.get(id);
        return row ? {...JSON.parse(row.result), checkedAt:new Date(row.checked_at).toISOString(), nextCheckAt:new Date(row.next_at).toISOString()} : {id,status:'pending'};
      })};
    },
    async stop() { stopped = true; clearInterval(timer); await running; await notices.stop(); }
  };
}
