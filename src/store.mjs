import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { ozonBuyerNumber,ozonAccrualPrices } from './ozon.mjs';
import {isCancelledBeforeShipment, ozonShipmentFields} from './cancellation.mjs';
import {pinPortalReports,verifiedPortalReports,verifiedReportPostings,addReportOrderDates} from './wb-verified-portal.mjs';
import {wbDailyEntries,wbDailyState} from './wb-daily-finance.mjs';
import {wbAccountingEntry,wbAccountingOrders} from './wb-shop-charges.mjs';
import {sellerMarket} from './shop-market.mjs';
import {buildYandexNettingLedger} from './yandex-netting-ledger.mjs';

export const LEDGER_SCHEMA_VERSION = 2;

export class Store {
  constructor(directory, {readOnly = false} = {}) {
    if (!readOnly) mkdirSync(directory, { recursive: true });
    this.db = new DatabaseSync(join(directory, 'ledger.sqlite'), {readOnly});
    try {
      const version = this.db.prepare('PRAGMA user_version').get().user_version;
      if (version > LEDGER_SCHEMA_VERSION) throw new Error('账本数据库来自较新软件版本，请使用对应版本打开，不能降级写入。');
      if (readOnly) {
        this.db.exec('PRAGMA busy_timeout=5000');
        return;
      }
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;');
      if (version < 1) this.transaction(() => {
        this.db.exec(`
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS entries (mode TEXT NOT NULL, id TEXT NOT NULL, date TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(mode,id));
      CREATE TABLE IF NOT EXISTS costs (mode TEXT NOT NULL, sku TEXT NOT NULL, effective_from TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(mode,sku,effective_from));
      CREATE TABLE IF NOT EXISTS raw_sync (id INTEGER PRIMARY KEY, created_at TEXT NOT NULL, date_from TEXT, date_to TEXT, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS order_meta (mode TEXT NOT NULL, posting_number TEXT NOT NULL, order_date TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(mode,posting_number));
      CREATE TABLE IF NOT EXISTS order_finance (mode TEXT NOT NULL, posting_number TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(mode,posting_number));
      CREATE TABLE IF NOT EXISTS payment_register (mode TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(mode,id));
      CREATE TABLE IF NOT EXISTS order_sync (id INTEGER PRIMARY KEY, created_at TEXT NOT NULL, date_from TEXT NOT NULL, date_to TEXT NOT NULL, complete INTEGER NOT NULL, coverage TEXT NOT NULL, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS pricing_plans (mode TEXT NOT NULL, id TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(mode,id));
      CREATE INDEX IF NOT EXISTS entries_date ON entries(mode,date);
      PRAGMA user_version=1;`);
      });
      if (version < 2) this.transaction(() => {
        this.db.exec(`CREATE TABLE IF NOT EXISTS management_audit (
          id TEXT PRIMARY KEY, created_at TEXT NOT NULL, actor_id TEXT NOT NULL,
          table_name TEXT NOT NULL, row_key TEXT NOT NULL, before_hash TEXT NOT NULL, after_hash TEXT NOT NULL,
          before_fields TEXT NOT NULL, after_fields TEXT NOT NULL, reason TEXT NOT NULL,
          action TEXT NOT NULL, undo_of TEXT, backup_id TEXT NOT NULL);
          CREATE INDEX IF NOT EXISTS management_audit_time ON management_audit(created_at,id);
          PRAGMA user_version=2;`);
      });
      this.db.exec(`CREATE TABLE IF NOT EXISTS sellable_restock(
        mode TEXT NOT NULL, posting_number TEXT NOT NULL, sku TEXT NOT NULL, id TEXT NOT NULL,
        value TEXT NOT NULL, PRIMARY KEY(mode,posting_number,sku,id)) WITHOUT ROWID`);
    } catch (error) { this.db.close(); throw error; }
  }
  get(key, fallback = null) {
    const row = this.db.prepare('SELECT value FROM settings WHERE key=?').get(key);
    return row ? JSON.parse(row.value) : fallback;
  }
  set(key,value) {
    if(key==='settings' && value && typeof value==='object'){
      const old=this.get('settings',{});
      const market=sellerMarket(value.platform??old.platform,{...old,...value});
      if(market==='cn' && Object.keys(old).length && (old.legacyRubPerCny || (old.rubPerCny??10)!==(value.rubPerCny??10))){
        value={...value,legacyRubPerCny:old.legacyRubPerCny??old.rubPerCny??10};
      }
    }
    this.db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES (?,?)').run(key,JSON.stringify(value));
  }
  rawEntries(mode) { return this.db.prepare('SELECT value FROM entries WHERE mode=? ORDER BY date,id').all(mode).map(r => JSON.parse(r.value)); }
  pinWbPortalReports(reports,scope) { return pinPortalReports(this,reports,scope); }
  verifiedWbPortalReports() { return verifiedPortalReports(this); }
  accountingEntries(mode) {
    const stored=this.rawEntries(mode);
    const raw=this.get('settings',{}).platform==='wb'?stored.map(wbAccountingEntry):stored;
    const archive=mode==='live'?verifiedReportPostings(this,raw):{entries:[],excluded:[],verifications:[]};
    const dailyReview=[...(archive.dailyReview??[])];
    const daily=mode==='live'?wbDailyEntries(this,raw,archive,dailyReview):[];
    const history=this.yandexNettingCoverage(mode);
    const netting=history?buildYandexNettingLedger({...this.get('settings',{}),paymentRegister:this.paymentRegister(mode),reportCoverage:history,entries:raw}):{entries:[],unmatchedCount:0};
    const entries=archive.entries.length||daily.length||netting.entries.length?[...raw,...archive.entries,...daily,...netting.entries].sort((a,b)=>a.date.localeCompare(b.date)||String(a.id).localeCompare(String(b.id))):raw;
    return {entries,archive,dailyReview,netting};
  }
  entries(mode) { return this.accountingEntries(mode).entries; }
  hasWbReportAmounts(mode) {
    return mode==='live' && Boolean(wbDailyState(this).lastReadAt || this.verifiedWbPortalReports().length);
  }
  yandexNettingCoverage(mode){
    if(mode!=='live'||this.get('settings',{}).platform!=='yandex')return null;
    const ranges=this.get('financeSource',{})?.reportCoverage;
    return ranges?.some(r=>r.source==='orders'&&r.status==='ACCESS_DENIED')?ranges:null;
  }
  ledgerCounts(mode) {
    if(this.get('settings',{}).platform!=='wb'&&!this.hasWbReportAmounts(mode)&&!this.yandexNettingCoverage(mode)){
      return this.db.prepare('SELECT (SELECT count(*) FROM entries WHERE mode=?) entryCount, (SELECT count(*) FROM order_meta WHERE mode=?) orderCount').get(mode,mode);
    }
    const stamp=this.db.prepare('SELECT total_changes() writes, (SELECT data_version FROM pragma_data_version) version').get();
    if(!this.db.isTransaction && this.lastLedgerCounts?.writes===stamp.writes && this.lastLedgerCounts.version===stamp.version)return this.lastLedgerCounts.result;
    const entries=this.entries(mode);
    const result={entryCount:entries.length,orderCount:this.accountingOrders(mode,entries).length};
    if(!this.db.isTransaction)this.lastLedgerCounts={...stamp,result};
    return result;
  }
  entryCount(mode) { return this.ledgerCounts(mode).entryCount; }
  accountingOrders(mode,entries) {
    const orders=this.orders(mode);
    return addReportOrderDates(this.get('settings',{}).platform==='wb'?wbAccountingOrders(orders,entries):orders,entries);
  }
  orders(mode) {
    const orders=this.db.prepare('SELECT value FROM order_meta WHERE mode=? ORDER BY order_date,posting_number').all(mode).map(r=>JSON.parse(r.value));
    if(!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sellable_restock'").get())return orders;
    const events=new Map();
    for(const row of this.db.prepare('SELECT posting_number,value FROM sellable_restock WHERE mode=?').iterate(mode)){
      if(!events.has(row.posting_number))events.set(row.posting_number,[]);
      events.get(row.posting_number).push(JSON.parse(row.value));
    }
    for(const order of orders)if(events.has(order.postingNumber))order.restockEvents=events.get(order.postingNumber);
    return orders;
  }
  registerRestock(mode,{postingNumber,sku,quantity,date,documentId,actorId,actorName,platform}) {
    const fail=(text,status=400)=>Object.assign(new Error(text),{status});
    if(!['ozon','wb','yandex'].includes(platform)||mode!=='live')throw fail('请在已连接的真实店铺登记官方可售凭证。');
    const identifier=value=>typeof value==='string'&&value.trim()===value&&value.length>0&&value.length<=160&&!/[\x00-\x1F\x7F]/.test(value);
    if(![documentId,sku,postingNumber,actorId].every(identifier))throw fail('请填写有效的货件号、SKU 和官方可售入库凭证编号。');
    if(!Number.isSafeInteger(quantity)||quantity<1||quantity>1000000)throw fail('可售入库数量必须为正整数。');
    if(typeof date!=='string'||!/^\d{4}-\d\d-\d\d$/.test(date)||!Number.isFinite(Date.parse(date))||new Date(date).toISOString().slice(0,10)!==date||
      date>new Date().toLocaleDateString('sv-SE',{timeZone:'Europe/Moscow'}))throw fail('请填写有效的可售入库日期。');
    return this.transaction(()=>{
      const id='document:'+createHash('sha256').update(JSON.stringify([platform,documentId,postingNumber,sku])).digest('hex');
      const existing=this.db.prepare('SELECT value FROM sellable_restock WHERE mode=? AND posting_number=? AND sku=? AND id=?').get(mode,postingNumber,sku,id);
      if(existing){
        const event=JSON.parse(existing.value);
        if(event.quantity!==quantity||event.date!==date)throw fail('该凭证已有不同的数量或日期，请先核对原记录。',409);
        return {event,created:false};
      }
      const row=this.db.prepare('SELECT value FROM order_meta WHERE mode=? AND posting_number=?').get(mode,postingNumber);
      if(!row)throw fail('本店账本没有该订单。',404);
      const order=JSON.parse(row.value);
      if(isCancelledBeforeShipment(order))throw fail('此单已确认发货前取消，没有可登记的退回数量。');
      if(date<order.orderDate)throw fail('可售入库日期不能早于下单日期。');
      const items=(order.products||[]).filter(product=>String(product.sku)===sku);
      if(!items.length||items.some(item=>!Number.isSafeInteger(item.quantity)||item.quantity<=0))throw fail('请先核对原订单 SKU 与平台数量。');
      const purchased=items.reduce((sum,item)=>sum+item.quantity,0);
      const saved=this.db.prepare('SELECT COALESCE(SUM(json_extract(value,\'$.quantity\')),0) AS qty FROM sellable_restock WHERE mode=? AND posting_number=? AND sku=?').get(mode,postingNumber,sku).qty;
      if(saved+quantity>purchased)throw fail('累计可售入库数量超过原订单中该 SKU 的平台数量。',409);
      const event={id,sku,quantity,date,source:'manual.official-sellable-document',documentId,actorId,actorName:String(actorName??'').slice(0,100),recordedAt:new Date().toISOString()};
      this.db.prepare('INSERT INTO sellable_restock VALUES (?,?,?,?,?)').run(mode,postingNumber,sku,id,JSON.stringify(event));
      return {event,created:true};
    });
  }
  backfillOzonCancellationEvidence() {
    const marker='ozonCancellationEvidenceV1';
    if(this.get(marker))return {skipped:true};
    return this.transaction(()=>{
      const candidates=new Map();
      for(const row of this.db.prepare("SELECT posting_number,value FROM order_meta WHERE mode='live' AND json_extract(value,'$.status')='cancelled'").iterate()){
        candidates.set(row.posting_number,{order:JSON.parse(row.value),wasShipped:false,flag:null});
      }
      if(candidates.size){
        const pages=this.db.prepare(`SELECT json_extract(page.value,'$.response.postings') AS postings
          FROM order_sync AS archive,json_each(archive.value) AS page WHERE page.type='object'
          AND json_extract(page.value,'$.endpoint') IN ('/v4/posting/fbs/list','/v3/posting/fbo/list')
          AND json_type(page.value,'$.response.postings')='array'`);
        for(const page of pages.iterate())for(const posting of JSON.parse(page.postings)){
          const candidate=candidates.get(posting?.posting_number);
          if(!candidate)continue;
          const fields=ozonShipmentFields(posting);
          if(fields.ozonShipmentObserved||fields.ozonCancelledAfterShip===true)candidate.wasShipped=true;
          if(typeof fields.ozonCancelledAfterShip==='boolean')candidate.flag=fields.ozonCancelledAfterShip;
        }
      }
      const update=this.db.prepare("UPDATE order_meta SET value=? WHERE mode='live' AND posting_number=?");
      let updated=0;
      for(const [id,{order,wasShipped,flag}] of candidates){
        if(!wasShipped&&flag===null)continue;
        if(flag!==null && order.ozonCancelledAfterShip!==true)order.ozonCancelledAfterShip=flag;
        if(wasShipped)order.ozonShipmentObserved=true;
        update.run(JSON.stringify(order),id);updated++;
      }
      const result={updated};this.set(marker,result);return result;
    });
  }
  backfillOzonPrices(){
    const marker='ozonAccrualPriceEvidenceV1';
    if(this.get(marker))return {skipped:true};
    return this.transaction(()=>{
      const update=this.db.prepare(`UPDATE entries SET value=json_set(value,'$.ozonPricing',json(?))
        WHERE mode='live' AND id=? AND json_extract(value,'$.postingNumber')=? AND CAST(json_extract(value,'$.amount') AS REAL)=?
        AND json_extract(value,'$.ozonPricing') IS NULL`);
      let updated=0;
      for(const {value} of this.db.prepare('SELECT value FROM raw_sync ORDER BY id DESC').iterate()){
        for(const raw of JSON.parse(value))for(const page of raw.rawResponses||[raw]){
          if(page.endpoint!=='/v1/finance/accrual/by-day')continue;
          for(const row of page.response?.accruals||[])for(const [entryId,pricing] of ozonAccrualPrices(row)){
            updated+=update.run(JSON.stringify(pricing),entryId,String(row.unit_number),pricing.sellerAmount).changes;
          }
        }
      }
      const result={updated};this.set(marker,result);return result;
    });
  }
  backfillOzonOrderNumbers() {
    const marker = 'ozonRawOrderNumbersV1';
    if (this.get(marker)) return {skipped:true};
    return this.transaction(() => {
      if (this.get(marker)) return {skipped:true};
      this.db.exec('CREATE TEMP TABLE ozon_order_evidence(posting TEXT PRIMARY KEY,buyer TEXT NOT NULL,conflict INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID');
      const record = this.db.prepare(`INSERT INTO ozon_order_evidence(posting,buyer) VALUES (?,?)
        ON CONFLICT(posting) DO UPDATE SET conflict=1 WHERE buyer!=excluded.buyer`);
      // Read one original list page at a time; automatic sync summaries lack this evidence.
      const pages = this.db.prepare(`SELECT json_extract(page.value,'$.response.postings') AS postings
        FROM order_sync AS archive, json_each(archive.value) AS page
        WHERE page.type='object' AND json_extract(page.value,'$.endpoint') IN ('/v4/posting/fbs/list','/v3/posting/fbo/list')
          AND json_type(page.value,'$.response.postings')='array'`);
      let pageCount=0;
      for (const page of pages.iterate()) {
        pageCount++;
        for (const item of JSON.parse(page.postings)) {
          const buyer=ozonBuyerNumber(item?.order_number);
          if (buyer && typeof item.posting_number==='string' && item.posting_number.length>0 && item.posting_number.length<=128) record.run(item.posting_number,buyer);
        }
      }
      const conflicts = this.db.prepare(`UPDATE order_meta AS m SET value=json_set(json_remove(m.value,'$.ozonOrderNumber'),'$.ozonOrderNumberConflict',json('true'))
        FROM ozon_order_evidence AS e WHERE m.mode='live' AND m.posting_number=e.posting
          AND (e.conflict OR json_extract(m.value,'$.ozonOrderNumber')!=e.buyer)
          AND NOT coalesce(json_extract(m.value,'$.ozonOrderNumberConflict'),0)`).run().changes;
      const updated = this.db.prepare(`UPDATE order_meta AS m SET value=json_set(m.value,'$.ozonOrderNumber',e.buyer)
        FROM ozon_order_evidence AS e WHERE m.mode='live' AND m.posting_number=e.posting
          AND NOT e.conflict AND json_extract(m.value,'$.ozonOrderNumber') IS NULL
          AND NOT coalesce(json_extract(m.value,'$.ozonOrderNumberConflict'),0)`).run().changes;
      this.db.exec('DROP TABLE temp.ozon_order_evidence');
      const result={pages:pageCount,updated,conflicts};
      this.set(marker,result);
      return result;
    });
  }
  orderFinanceSnapshots(mode) { return this.db.prepare('SELECT value FROM order_finance WHERE mode=? ORDER BY posting_number').all(mode).map(row=>JSON.parse(row.value)); }
  paymentRegister(mode) { return this.db.prepare('SELECT value FROM payment_register WHERE mode=? ORDER BY id').all(mode).map(row=>JSON.parse(row.value)); }
  replacePaymentRegister(mode,rows) {
    this.db.prepare('DELETE FROM payment_register WHERE mode=?').run(mode);
    const insert=this.db.prepare('INSERT INTO payment_register(mode,id,value) VALUES (?,?,?)');
    for(const row of rows)insert.run(mode,row.id,JSON.stringify(row));
  }
  saveOrderFinanceSnapshots(mode,snapshots) {
    const insert=this.db.prepare('INSERT OR REPLACE INTO order_finance(mode,posting_number,value) VALUES (?,?,?)');
    const remove=this.db.prepare('DELETE FROM order_finance WHERE mode=? AND posting_number=?');
    for(const snapshot of snapshots){
      if(Array.isArray(snapshot.sourceSnapshots)&&!snapshot.sourceSnapshots.length)remove.run(mode,snapshot.postingNumber);
      else insert.run(mode,snapshot.postingNumber,JSON.stringify(snapshot));
    }
  }
  saveOrders(mode,orders) {
    const insert=this.db.prepare('INSERT OR REPLACE INTO order_meta(mode,posting_number,order_date,value) VALUES (?,?,?,?)');
    const settings=this.get('settings',{}),cross=mode==='live'&&sellerMarket(settings.platform,settings)==='cn';
    const previous=cross?this.db.prepare("SELECT json_extract(value,'$.ledgerRubPerCny') rate FROM order_meta WHERE mode=? AND posting_number=?"):null;
    for(const order of orders){
      const prior=previous?.get(mode,order.postingNumber);
      const record=cross?{...order,ledgerRubPerCny:prior?.rate??order.ledgerRubPerCny??(prior?settings.legacyRubPerCny:null)??settings.rubPerCny??10}:order;
      insert.run(mode,order.postingNumber,order.orderDate,JSON.stringify(record));
    }
  }
  costs(mode) { return this.db.prepare('SELECT value FROM costs WHERE mode=? ORDER BY sku,effective_from DESC').all(mode).map(r => JSON.parse(r.value)); }
  cost(mode,value) {
    const settings=this.get('settings',{});
    if(mode==='live'&&value.currency==='RUB'&&sellerMarket(settings.platform,settings)==='cn'){
      const old=this.db.prepare("SELECT json_extract(value,'$.ledgerRubPerCny') rate FROM costs WHERE mode=? AND sku=? AND effective_from=?").get(mode,value.sku,value.effectiveFrom);
      value={...value,ledgerRubPerCny:old?.rate??(old?settings.legacyRubPerCny:null)??settings.rubPerCny??10};
    }
    this.db.prepare('INSERT OR REPLACE INTO costs(mode,sku,effective_from,value) VALUES (?,?,?,?)').run(mode,value.sku,value.effectiveFrom,JSON.stringify(value));
  }
  deleteCost(mode, sku, effectiveFrom) { this.db.prepare('DELETE FROM costs WHERE mode=? AND sku=? AND effective_from=?').run(mode,sku,effectiveFrom); }
  pricingPlans(mode) {
    return this.db.prepare('SELECT id,created_at,updated_at,value FROM pricing_plans WHERE mode=? ORDER BY updated_at DESC,id').all(mode).map(({id,created_at,updated_at,value})=>({id,createdAt:created_at,updatedAt:updated_at,...JSON.parse(value)}));
  }
  savePricingPlan(mode,id,value,now,creationId=null) {
    if (creationId) {
      const prior=this.db.prepare('SELECT created_at,updated_at,value FROM pricing_plans WHERE mode=? AND id=?').get(mode,creationId);
      if (prior) {
        const saved=JSON.parse(prior.value);
        if (JSON.stringify(saved.input)!==JSON.stringify(value.input)) {
          throw Object.assign(new Error('同一方案的较早版本已保存，请从已保存方案中打开后更新。'),{status:409});
        }
        return {id:creationId,createdAt:prior.created_at,updatedAt:prior.updated_at,...saved};
      }
    }
    const existing=id?this.db.prepare('SELECT created_at FROM pricing_plans WHERE mode=? AND id=?').get(mode,id):null;
    if(id&&!existing)return null;
    if(!id&&this.db.prepare('SELECT COUNT(*) count FROM pricing_plans WHERE mode=?').get(mode).count>=500)throw new Error('当前店铺已保存 500 个定价方案，请编辑或删除已有方案。');
    const createdAt=existing?.created_at??now;
    const planId=id||creationId||randomUUID();
    this.db.prepare('INSERT INTO pricing_plans VALUES (?,?,?,?,?) ON CONFLICT(mode,id) DO UPDATE SET updated_at=excluded.updated_at,value=excluded.value').run(mode,planId,createdAt,now,JSON.stringify(value));
    return {id:planId,createdAt,updatedAt:now,...value};
  }
  deletePricingPlan(mode,id) { return this.db.prepare('DELETE FROM pricing_plans WHERE mode=? AND id=?').run(mode,id).changes>0; }
  wbFinanceReports() { return this.get('wbFinanceReportIndex', []); }
  wbSettlementDocuments(){return this.get('wbSettlementDocuments',[]);}
  wbFinanceReport(id) { return /^\d{1,20}$/.test(id) ? this.get('wbFinanceReport:' + id) : null; }
  wbOrderReportRows(order) {
    const reports=this.wbFinanceReports();
    if(!reports.length || !order)return {archiveCount:reports.length,reports:[]};
    const lookup=this.db.prepare(`SELECT line.value FROM settings AS archive,json_each(archive.value,'$.rows') AS line
      WHERE archive.key=? AND json_extract(line.value,'$.order')=?`);
    const evidence=[];
    for(const report of reports){
      const key='wbFinanceReport:'+report.reportId;
      const matches=lookup.all(key,order);
      if(!matches.length)continue;
      const source=this.db.prepare("SELECT json_extract(value,'$.currencyVerified') currencyVerified,json_extract(value,'$.currency') currency FROM settings WHERE key=?").get(key);
      let income=0n,expense=0n;
      const rows=matches.map(({value})=>{
        const {sequence,date,operation,reason,sku,components=[]}=JSON.parse(value);
        for(const part of components){
          const amount=BigInt(part.amountRub.replace('.',''));
          if(amount>0n)income+=amount;else expense-=amount;
        }
        return {sequence,saleDate:date,operation,reason,sku,components};
      });
      const amount=cents=>`${cents<0n?'-':''}${(cents<0n?-cents:cents)/100n}.${String((cents<0n?-cents:cents)%100n).padStart(2,'0')}`;
      evidence.push({reportId:report.reportId,currency:source.currencyVerified?source.currency:null,currencyVerified:Boolean(source.currencyVerified),rows,
        income:amount(income),expense:amount(expense),net:amount(income-expense)});
    }
    return {archiveCount:reports.length,reports:evidence};
  }
  saveWbFinanceReport(report, actorId) {
    if (!/^\d{1,20}$/.test(report.reportId)) throw new Error('请使用文件名含 WB 原始报表编号的明细归档。');
    const fingerprint = report.workbookSha256;
    return this.transaction(() => {
      const index = this.wbFinanceReports();
      const prior = index.find(item => item.reportId === report.reportId || item.fingerprint === fingerprint);
      if (prior) {
        if (prior.reportId !== report.reportId || prior.fingerprint !== fingerprint) throw Object.assign(new Error('报表编号或明细与已有归档冲突，请核对原文件。'), { status: 409 });
        const archived=this.wbFinanceReport(report.reportId);
        if(archived?.workbookSha256===fingerprint&&archived.rows?.length===report.rows?.length){
          const original=new Map(report.rows.map(row=>[row.id,row]));
          let changed=false;
          for(const row of archived.rows){
            const source=row.id&&original.get(row.id);
            if(!Object.hasOwn(row,'quantity')&&source?.sequence===row.sequence&&Number.isSafeInteger(source?.quantity)){
              row.quantity=source.quantity;changed=true;
            }
          }
          if(changed){this.set('wbFinanceReport:'+report.reportId,archived);this.set('dataRevision',this.get('dataRevision',0)+1);}
        }
        return { existing: true, record: prior };
      }
      const record = { reportId: report.reportId, filename: report.filename, fingerprint, actorId, savedAt: new Date().toISOString(),
        rowCount: report.summary.rowCount, netRub: report.summary.netRub, currency:report.currencyVerified?report.currency:null,saleDateFrom: report.saleDateFrom, saleDateTo: report.saleDateTo };
      this.set('wbFinanceReport:' + report.reportId, report);
      this.set('wbFinanceReportIndex', [record, ...index]);
      return { existing: false, record };
    });
  }
  wbFinanceBackup() { return this.wbFinanceReports().map(item => ({ ...this.wbFinanceReport(item.reportId), savedAt: item.savedAt })); }
  transaction(action) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result=action(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  replaceRange(mode, from, to, entries, rawResponses = []) {
    this.transaction(() => {
      const settings=this.get('settings',{});
      const fixed=new Map();
      const crossborder=mode==='live'&&sellerMarket(settings.platform,settings)==='cn';
      if(crossborder){
        for(const row of this.db.prepare('SELECT id,json_extract(value,\'$.ledgerRubPerCny\') rate FROM entries WHERE mode=? AND date BETWEEN ? AND ?').all(mode,from,to))
          fixed.set(row.id,row.rate??settings.legacyRubPerCny??settings.rubPerCny??10);
      }
      this.db.prepare('DELETE FROM entries WHERE mode=? AND date>=? AND date<=?').run(mode,from,to);
      const insert = this.db.prepare('INSERT OR REPLACE INTO entries(mode,id,date,value) VALUES (?,?,?,?)');
      for (const entry of entries){
        const row=crossborder&&!entry.rubPerCny?{...entry,ledgerRubPerCny:fixed.get(String(entry.id))??entry.ledgerRubPerCny??settings.rubPerCny??10}:entry;
        insert.run(mode,String(entry.id),entry.date.slice(0,10),JSON.stringify(row));
      }
      if(mode==='live') this.db.prepare('INSERT INTO raw_sync(created_at,date_from,date_to,value) VALUES (?,?,?,?)').run(new Date().toISOString(),from,to,JSON.stringify(rawResponses));
    });
  }
  backup() {
    return { format:'ozon-local-ledger', version:1, exportedAt:new Date().toISOString(),
      settings:this.get('settings',{}), entries:this.rawEntries('live'), costs:this.costs('live'),
      quantityOverrides:this.get('quantityOverrides',{}),lastSync:this.get('lastSync'),
      pricingPlans:this.pricingPlans('live'),
      orders:this.orders('live'),lastOrderSync:this.get('lastOrderSync'),
      orderFinanceSnapshots:this.orderFinanceSnapshots('live'),
      paymentRegister:this.paymentRegister('live'),
      fundEvidence:this.get('fundEvidence',null),
      wbFinanceReports:this.wbFinanceBackup(),wbVerifiedPortalReports:this.verifiedWbPortalReports(),
      orderSync:this.db.prepare('SELECT created_at,date_from,date_to,complete,coverage,value FROM order_sync ORDER BY id').all().map(r=>({...r,coverage:JSON.parse(r.coverage),value:JSON.parse(r.value)})),
      rawSync:this.db.prepare('SELECT created_at,date_from,date_to,value FROM raw_sync ORDER BY id').all().map(r=>({...r,value:JSON.parse(r.value)})) };
  }
  businessBackup() {
    // Business spreadsheets deliberately exclude raw API bodies and credential settings.
    const entries=this.entries('live');
    return {
      exportedAt: new Date().toISOString(), settings: this.get('settings', {}),
      entries, orders: this.accountingOrders('live',entries), costs: this.costs('live'),
      orderFinanceSnapshots: this.orderFinanceSnapshots('live'),
      paymentRegister: this.paymentRegister('live'),
      fundEvidence: this.get('fundEvidence',null),
      wbFinanceReports: this.wbFinanceBackup(),wbVerifiedPortalReports:this.verifiedWbPortalReports(),
      pricingPlans: this.pricingPlans('live'), financeSource: this.get('financeSource'),
      lastSync: this.get('lastSync'), lastOrderSync: this.get('lastOrderSync'),
      syncWarnings: this.get('syncWarnings', []), orderWarnings: this.get('orderWarnings', []),
      realtimeOrders: this.get('realtimeOrders', {}), realtimeFinance: this.get('realtimeFinance', {}),
      automaticOrderCoverage: this.get('automaticOrderCoverage', []),
      automaticFinanceCoverage: this.get('automaticFinanceCoverage', []),
      financialSync: this.db.prepare('SELECT id,created_at,date_from,date_to,length(value) AS evidence_bytes FROM raw_sync ORDER BY id').all(),
      orderSync: this.db.prepare('SELECT id,created_at,date_from,date_to,complete,coverage,length(value) AS evidence_bytes FROM order_sync ORDER BY id').all().map(row => ({ ...row, coverage: JSON.parse(row.coverage) })),
    };
  }
  close() { this.db.close(); }
}
