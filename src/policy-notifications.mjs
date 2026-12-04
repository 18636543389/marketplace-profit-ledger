import { randomUUID } from 'node:crypto';

const MINUTE = 60000;
const PLATFORMS = new Map([['ozon', 'Ozon'], ['wb', 'Wildberries'], ['yandex', 'Yandex Market'], ['system', '账本系统']]);
const marketNames = {ru:'俄罗斯本土',cn:'中国跨境',all:'本土与跨境',review:'适用市场待核实'};
const fail = (message, status) => Object.assign(new Error(message), { status });

function checkedText(value, limit, required = false) {
  if (value == null && !required) return '';
  if (typeof value !== 'string' || value.length > limit || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value) || (required && !value.trim())) {
    throw fail('政策通知字段无效。', 400);
  }
  return value.trim();
}

function normalizeNotice(input = {}) {
  const { platform } = input;
  if (!PLATFORMS.has(platform)) throw fail('政策通知平台无效。', 400);
  const market=input.market ?? (platform==='system'?'all':'review');
  if(!Object.hasOwn(marketNames,market))throw fail('政策适用市场无效。',400);
  const id = checkedText(input.id, 256, true);
  const title = checkedText(input.title, 500, true);
  const summary = checkedText(input.summary, 16000, true);
  const systemChange = checkedText(input.systemChange, 8000);
  const effectiveDate = checkedText(input.effectiveDate, 10);
  const date = effectiveDate && new Date(effectiveDate + 'T00:00:00Z');
  if (date && (!Number.isFinite(+date) || date.toISOString().slice(0, 10) !== effectiveDate)) throw fail('政策生效日期无效。', 400);
  const sourceUrl = checkedText(input.sourceUrl, 2048);
  if (sourceUrl) {
    const url = URL.canParse(sourceUrl) && new URL(sourceUrl);
    if (!url || url.protocol !== 'https:' || url.username || url.password) throw fail('政策来源网址无效。', 400);
  }
  const sourcePublishedAt = checkedText(input.sourcePublishedAt ?? input.publishedAt, 40);
  if (sourcePublishedAt) {
    const pattern = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/;
    const sourceDay = sourcePublishedAt.slice(0,10);
    const midnight = new Date(sourceDay + 'T00:00:00Z');
    if (!pattern.test(sourcePublishedAt) || !Number.isFinite(Date.parse(sourcePublishedAt)) ||
        !Number.isFinite(+midnight) || midnight.toISOString().slice(0,10) !== sourceDay) throw fail('官方发布日期无效。', 400);
  }
  return { id, platform, market, title, summary, systemChange, effectiveDate, sourceUrl, sourcePublishedAt };
}

function emailMessage(row) {
  const content = [row.title,'适用范围　'+marketNames[row.market], row.summary, row.source_published_at && '官方发布日期　' + row.source_published_at,
    row.effective_date && '生效日期　' + row.effective_date,
    row.system_change && '账本变更　' + row.system_change, row.source_url && '官方来源　' + row.source_url].filter(Boolean).join('\n\n');
  const platform=row.platform==='ozon'&&row.market==='cn'?'Lotmi':PLATFORMS.get(row.platform);
  return { subject: '政策与系统更新 · ' + platform+' · '+marketNames[row.market], content };
}

export function createPolicyNotifications({ db, isOwnerActive, hasPolicyShop, mail, now = Date.now }) {
  db.exec(`CREATE TABLE IF NOT EXISTS policy_notices (
    id TEXT PRIMARY KEY, platform TEXT NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL, system_change TEXT NOT NULL,
    effective_date TEXT NOT NULL, source_url TEXT NOT NULL, published_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS policy_notices_recent ON policy_notices(published_at DESC);
    CREATE TABLE IF NOT EXISTS policy_reads (
    owner_id TEXT NOT NULL, notice_id TEXT NOT NULL, read_at INTEGER NOT NULL, PRIMARY KEY(owner_id,notice_id));
    CREATE TABLE IF NOT EXISTS policy_email_deliveries (
    owner_id TEXT NOT NULL, notice_id TEXT NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
    next_at INTEGER NOT NULL DEFAULT 0, claimed_at INTEGER, claim_token TEXT, sent_at INTEGER,
    PRIMARY KEY(owner_id,notice_id));
    CREATE INDEX IF NOT EXISTS policy_delivery_due ON policy_email_deliveries(status,next_at);`);
  const enqueue = db.prepare("INSERT OR IGNORE INTO policy_email_deliveries(owner_id,notice_id,status) VALUES (?,?,'queued')");
  if (!db.prepare('PRAGMA table_info(policy_notices)').all().some(col=>col.name==='source_published_at')) {
    db.exec("ALTER TABLE policy_notices ADD COLUMN source_published_at TEXT NOT NULL DEFAULT ''");
  }
  if(!db.prepare('PRAGMA table_info(policy_notices)').all().some(col=>col.name==='market')){
    db.exec("ALTER TABLE policy_notices ADD COLUMN market TEXT NOT NULL DEFAULT 'review'");
    db.exec("UPDATE policy_notices SET market='all' WHERE platform='system'");
  }
  let running, closed = false;

  function requireOwner(ownerId) {
    if (!ownerId || !isOwnerActive(ownerId)) throw fail('仅有效的父账号可以查看政策通知。', 403);
  }

  function publish(input) {
    const {id,platform,market,title,summary,systemChange,effectiveDate,sourceUrl,sourcePublishedAt} = normalizeNotice(input);
    db.exec('SAVEPOINT new_policy_notice');
    try {
      const {changes} = db.prepare(`INSERT OR IGNORE INTO policy_notices
        (id,platform,title,summary,system_change,effective_date,source_url,published_at,source_published_at,market) VALUES (?,?,?,?,?,?,?,?,?,?)`)
        .run(id,platform,title,summary,systemChange,effectiveDate,sourceUrl,Number(now()),sourcePublishedAt,market);
      if (!changes && sourcePublishedAt) db.prepare("UPDATE policy_notices SET source_published_at=? WHERE id=? AND source_published_at=''").run(sourcePublishedAt,id);
      if (!changes && market!=='review') db.prepare("UPDATE policy_notices SET market=? WHERE id=? AND market='review'").run(market,id);
      if (changes) for (const ownerId of mail.policyRecipients()) enqueue.run(ownerId,id);
      db.exec('RELEASE new_policy_notice');
      return Boolean(changes);
    } catch (error) {
      db.exec('ROLLBACK TO new_policy_notice; RELEASE new_policy_notice');
      throw error;
    }
  }

  function inbox(ownerId, { offset = 0, limit = 100 } = {}) {
    requireOwner(ownerId);
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw fail('通知分页无效。', 400);
    const records = db.prepare(`SELECT n.*,r.read_at,d.status,d.sent_at FROM policy_notices n
      LEFT JOIN policy_reads r ON r.notice_id=n.id AND r.owner_id=?
      LEFT JOIN policy_email_deliveries d ON d.notice_id=n.id AND d.owner_id=?
      ORDER BY n.published_at DESC,n.rowid DESC LIMIT ? OFFSET ?`).all(ownerId,ownerId,limit,offset);
    const totals = db.prepare(`SELECT COUNT(*) AS total,COUNT(*)-COUNT(r.notice_id) AS unreadCount FROM policy_notices n
      LEFT JOIN policy_reads r ON r.notice_id=n.id AND r.owner_id=?`).get(ownerId);
    const items = records.map(row => ({
      id:row.id, platform:row.platform, market:row.market, marketLabel:marketNames[row.market], title:row.title, summary:row.summary, effectiveDate:row.effective_date || null,
      sourceUrl:row.source_url || null, systemChange:row.system_change, publishedAt:new Date(row.published_at).toISOString(),
      sourcePublishedAt:row.source_published_at || null, emailSentAt:row.sent_at == null ? null : new Date(row.sent_at).toISOString(),
      readAt:row.read_at == null ? null : new Date(row.read_at).toISOString(), emailStatus:row.status || 'inbox_only'
    }));
    return {items,...totals,emailConfigured:mail.hasPolicyEmail(ownerId)};
  }

  function markRead(ownerId, id) {
    requireOwner(ownerId);
    if (typeof id !== 'string' || !db.prepare('SELECT 1 FROM policy_notices WHERE id=?').get(id)) throw fail('通知不存在。', 404);
    db.prepare('INSERT OR IGNORE INTO policy_reads VALUES (?,?,?)').run(ownerId,id,Number(now()));
    return {ok:true};
  }

  async function run() {
    const stamp = Number(now());
    // After entering SMTP DATA a lost acknowledgement must not create a second copy.
    db.prepare("UPDATE policy_email_deliveries SET status='unknown' WHERE status='sending' AND claimed_at<?").run(stamp-10*MINUTE);
    db.prepare("UPDATE policy_email_deliveries SET status='queued',next_at=? WHERE status='preparing' AND claimed_at<?").run(stamp,stamp-10*MINUTE);
    const pending = db.prepare(`SELECT n.*,d.owner_id,d.attempts FROM policy_email_deliveries d
      JOIN policy_notices n ON n.id=d.notice_id WHERE d.status IN ('queued','retry') AND d.next_at<=?
      ORDER BY d.next_at,n.published_at,d.rowid LIMIT 40`).all(stamp);
    for (const item of pending) {
      if (closed) break;
      if (!isOwnerActive(item.owner_id) || !mail.hasPolicyEmail(item.owner_id)) {
        db.prepare("UPDATE policy_email_deliveries SET next_at=? WHERE owner_id=? AND notice_id=? AND status IN ('queued','retry')")
          .run(stamp+15*MINUTE,item.owner_id,item.id);
        continue;
      }
      const token = randomUUID();
      const keys = [item.owner_id,item.id,token];
      const claim = db.prepare(`UPDATE policy_email_deliveries SET status='preparing',attempts=attempts+1,claim_token=?,claimed_at=?
        WHERE owner_id=? AND notice_id=? AND status IN ('queued','retry') AND next_at<=?`)
        .run(token,Number(now()),item.owner_id,item.id,stamp);
      if (!claim.changes) continue;
      let dispatched = false;
      const beforeSend = async () => {
        if(item.platform!=='system' && !(await hasPolicyShop?.(item.owner_id,item.platform,item.market))){
          db.prepare("UPDATE policy_email_deliveries SET status='inbox_only' WHERE owner_id=? AND notice_id=? AND claim_token=? AND status='preparing'").run(...keys);
          return false;
        }
        dispatched = Boolean(db.prepare("UPDATE policy_email_deliveries SET status='sending',claimed_at=? WHERE owner_id=? AND notice_id=? AND claim_token=? AND status='preparing'")
          .run(Number(now()),...keys).changes);
        return dispatched;
      };
      try {
        if (await mail.sendPolicyEmail(item.owner_id,emailMessage(item),beforeSend)) {
          db.prepare("UPDATE policy_email_deliveries SET status='sent',sent_at=? WHERE owner_id=? AND notice_id=? AND claim_token=?")
            .run(Number(now()),...keys);
        }
      } catch (error) {
        const unknown = error?.deliveryError ? error.unknown : dispatched;
        const nextAt = Number(now()) + Math.min(360,5*2**Math.min(item.attempts,7))*MINUTE;
        db.prepare("UPDATE policy_email_deliveries SET status=?,next_at=? WHERE owner_id=? AND notice_id=? AND claim_token=?")
          .run(unknown ? 'unknown' : 'retry',nextAt,...keys);
      }
    }
  }

  function tick() {
    if (closed) return Promise.resolve();
    if (!running) running = run().finally(() => { running = null; });
    return running;
  }
  async function stop() { closed = true; await running; }
  return {publish,inbox,markRead,tick,stop};
}
