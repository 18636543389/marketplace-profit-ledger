const validDay=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString().slice(0,10)===value;
const validTime=value=>typeof value==='string'&&Number.isFinite(Date.parse(value));
const label=value=>typeof value==='string'&&value.length>0&&value.length<=400&&!/[\u0000-\u001f]/.test(value);
const monetary=row=>['number','string'].includes(typeof row?.amount)&&/^-?\d+(?:\.\d{1,2})?$/.test(String(row.amount))&&/^[A-Z]{3}$/.test(row.currency)&&label(row.source);
const dayMs=86400000;
const isoDate=ms=>new Date(ms).toISOString().slice(0,10);

export function missingFundWindow(coverage,from,to,limit=7){
  let end=null,start=null,count=0;
  for(let time=Date.parse(to);time>=Date.parse(from);time-=dayMs){
    const date=isoDate(time);
    if(coverage.some(range=>range.from<=date&&range.to>=date)){
      if(end)break;
      continue;
    }
    end??=date;start=date;
    if(++count===limit)break;
  }
  return end?{from:start,to:end}:null;
}

export function mergeFundEvidence(previous={},incoming){
  if(!incoming||!validTime(incoming.observedAt)||!Array.isArray(incoming.withdrawals)||!Array.isArray(incoming.coverage))throw Error('平台资金凭证结构无效。');
  if(incoming.scopeId!=null&&!label(incoming.scopeId)||previous.scopeId&&incoming.scopeId&&previous.scopeId!==incoming.scopeId)throw Error('资金报告账户归属发生变化，请检查店铺连接。');
  const coverage=[...incoming.coverage];
  if(coverage.some(row=>!validDay(row.from)||!validDay(row.to)||row.from>row.to||!label(row.source)))throw Error('提现凭证的覆盖日期无效。');
  const rows=new Map();
  for(const row of previous.withdrawals||[]){
    const replaced=coverage.some(c=>c.source===row.source&&c.from<=(row.periodFrom||row.date)&&c.to>=(row.periodTo||row.date));
    if(!replaced)rows.set(JSON.stringify([row.source,row.id]),row);
  }
  for(const row of incoming.withdrawals){
    if(!monetary(row)||!label(row.id)||!validDay(row.date)||((row.periodFrom||row.periodTo)&&(!validDay(row.periodFrom)||!validDay(row.periodTo)||row.periodFrom>row.periodTo)))throw Error('平台付款金额、日期或凭证编号无效。');
    rows.set(JSON.stringify([row.source,row.id]),row);
  }
  let balance=previous.balance||null;
  if(incoming.balance!=null){
    if(!monetary(incoming.balance)||!validTime(incoming.balance.asOf))throw Error('平台可提现余额或快照时间无效。');
    if(!balance||Date.parse(incoming.balance.asOf)>=Date.parse(balance.asOf))balance=incoming.balance;
  }
  const combined=[];
  for(const c of [...(previous.coverage||[]),...coverage].sort((a,b)=>a.source.localeCompare(b.source)||a.from.localeCompare(b.from))){
    const last=combined.at(-1);
    if(last&&last.source===c.source&&Date.parse(c.from)<=Date.parse(last.to)+86400000){
      if(c.to>last.to)last.to=c.to;
    }else combined.push({...c});
  }
  return {scopeId:incoming.scopeId||previous.scopeId||null,withdrawals:[...rows.values()],balance,coverage:combined,observedAt:incoming.observedAt,warnings:(incoming.warnings||[]).filter(label)};
}
