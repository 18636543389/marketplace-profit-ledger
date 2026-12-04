import {randomUUID} from 'node:crypto';
import {protectKey,unprotectKey} from './credentials.mjs';
import {validateDailyMailbox,validateDailyRecipient,sendDailyEmail} from './daily-mail.mjs';

const MINUTE=60000, DAY=86400000, DEFAULT_TIME='09:00';
const validMailSecret=value=>typeof value==='string'&&/^[\x21-\x7e]{1,256}$/.test(value);
const dateAt=(ms)=>new Date(ms).toISOString().slice(0,10);
const moveDay=(date,offset)=>dateAt(Date.parse(date+'T00:00:00Z')+offset*DAY);
export const previousBusinessDate=(now=Date.now())=>dateAt(Number(now)+3*3600000-DAY);
const beijingDay=ms=>dateAt(ms+8*3600000);
const scheduledAt=(day,time)=>Date.parse(day+'T'+time+':00+08:00');
const fail=(message,status=400)=>Object.assign(new Error(message),{status});

function sendError(message,{unknown=false,retry=false}={}){
  return Object.assign(fail(message,502),{deliveryError:true,unknown,retry});
}
function providerFailure(code){
  const detail={
    40013:'企业 ID 无效',40014:'应用凭证已失效',40001:'应用凭证无效',40058:'消息参数无效',
    40003:'接收成员 UserID 无效',40056:'应用 AgentId 无效',40096:'应用 Secret 无效',
    40164:'请在企业微信后台配置服务器可信 IP',60020:'服务器 IP 不在企业微信应用可信 IP 范围',
    81013:'接收成员不可达，请核对成员 UserID 和应用可见范围',48002:'应用无此接口权限',
    42001:'应用凭证已过期',45009:'企业微信接口调用频率受限','-1':'企业微信服务繁忙'
  }[code];
  return sendError(`企业微信返回 ${code}${detail?'，'+detail:''}。`,{retry:[-1,40014,42001,45009].includes(code)});
}
async function wecomRequest(fetchImpl,url,options,dispatch=false){
  let response,payload;
  try{
    response=await fetchImpl(url,{...options,redirect:'error',signal:AbortSignal.timeout(12000)});
    if(response.ok)payload=await response.json();
  }catch{}
  if(!payload||!Number.isInteger(payload.errcode)){
    if(dispatch)throw sendError('未收到企业微信的明确回执，请在接收成员的企业微信中确认。',{unknown:true});
    throw sendError('暂时无法取得企业微信应用凭证，请检查网络后重试。',{retry:true});
  }
  if(payload.errcode!==0)throw providerFailure(payload.errcode);
  if(payload.invaliduser||payload.unlicenseduser)throw providerFailure(81013);
  return payload;
}

export function createWecomDaily({db,buildMessage,isOwnerActive,protect=protectKey,unprotect=unprotectKey,fetchImpl=fetch,sendMail=sendDailyEmail,systemMail,now=Date.now}){
  let systemSender;
  if(validMailSecret(systemMail?.secret)){
    try{systemSender={mailbox:validateDailyMailbox(systemMail.mailbox),secret:systemMail.secret};}catch{/* Incomplete startup settings leave private SMTP available. */}
  }
  db.exec(`CREATE TABLE IF NOT EXISTS wecom_daily_settings(
    owner_id TEXT PRIMARY KEY,enabled INTEGER NOT NULL,send_time TEXT NOT NULL,corp_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,recipient TEXT NOT NULL,secret TEXT NOT NULL,version INTEGER NOT NULL,next_date TEXT);
    CREATE TABLE IF NOT EXISTS wecom_daily_deliveries(
    id TEXT PRIMARY KEY,owner_id TEXT NOT NULL,business_date TEXT NOT NULL,kind TEXT NOT NULL,status TEXT NOT NULL,
    attempted_at INTEGER NOT NULL,sent_at INTEGER,error TEXT NOT NULL DEFAULT '',retry_at INTEGER,attempts INTEGER NOT NULL DEFAULT 1);
    CREATE UNIQUE INDEX IF NOT EXISTS wecom_daily_once ON wecom_daily_deliveries(owner_id,business_date) WHERE kind='daily';
    CREATE INDEX IF NOT EXISTS wecom_daily_owner_history ON wecom_daily_deliveries(owner_id,attempted_at DESC)`);
  db.exec('BEGIN IMMEDIATE');
  try {
    for(const [table,fields] of [
      ['wecom_daily_settings',{channel:"'wecom'",mailbox:"''",mail_secret:"''",recipient_email:"''"}],
      ['wecom_daily_deliveries',{channel:"'wecom'"}]
    ]){
      const existing=new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(row=>row.name));
      for(const [name,defaultValue] of Object.entries(fields)){
        if(existing.has(name))continue;
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} TEXT NOT NULL DEFAULT ${defaultValue}`);
        if(name==='recipient_email')db.exec("UPDATE wecom_daily_settings SET recipient_email=mailbox WHERE mailbox<>''");
      }
    }
    db.exec('COMMIT');
  }catch(error){db.exec('ROLLBACK');throw error;}
  const settings=id=>db.prepare('SELECT * FROM wecom_daily_settings WHERE owner_id=?').get(id);
  const history=db.prepare('SELECT business_date,kind,status,attempted_at,sent_at,error,channel FROM wecom_daily_deliveries WHERE owner_id=? ORDER BY attempted_at DESC,rowid DESC LIMIT 10');
  const tokens=new Map(),work=new Set();
  let timer,ticking,closed=false;
  function requireOwner(ownerId){
    if(closed)throw fail('服务正在关闭，请稍后重试。',503);
    if(!ownerId||!isOwnerActive(ownerId))throw fail('仅有效的父账号可以管理营业日报。',403);
  }
  function get(ownerId){
    requireOwner(ownerId);
    const row=settings(ownerId),items=history.all(ownerId).map(item=>({
      businessDate:item.business_date,kind:item.kind,status:item.status==='preparing'?'sending':item.status,channel:item.channel,
      attemptedAt:new Date(item.attempted_at).toISOString(),sentAt:item.sent_at?new Date(item.sent_at).toISOString():null,error:item.error
    }));
    return {enabled:Boolean(row?.enabled),sendTime:row?.send_time||DEFAULT_TIME,channel:row?.channel||'email',mailbox:row?.mailbox||'',hasMailSecret:Boolean(row?.mail_secret),
      recipientEmail:row?.recipient_email||'',systemMailReady:Boolean(systemSender),corpId:row?.corp_id||'',agentId:row?.agent_id||'',
      recipientUserId:row?.recipient||'',hasSecret:Boolean(row?.secret),history:items,lastDelivery:items[0]??null};
  }
  async function save(ownerId,input){
    requireOwner(ownerId);
    if(!input||typeof input!=='object'||Array.isArray(input))throw fail('请填写有效的日报设置。');
    const start=settings(ownerId);
    // Old clients submitted only enterprise application fields.
    const channel=input.channel??start?.channel??(['corpId','agentId','recipientUserId','secret'].some(key=>Object.hasOwn(input,key))?'wecom':'email');
    if(!['email','wecom'].includes(channel))throw fail('请选择有效的日报接收方式。');
    const textField=(key,previous,max,pattern,label)=>{
      const value=input[key]??previous??'';
      if(typeof value!=='string'||value.length>max||value&&!pattern.test(value))throw fail(label+'格式不正确。');
      return value;
    };
    const sendTime=textField('sendTime',start?.send_time||DEFAULT_TIME,5,/^(?:[01]\d|2[0-3]):[0-5]\d$/,'发送时间');
    if(!sendTime)throw fail('请选择北京时间。');
    const corpId=textField('corpId',start?.corp_id,128,/^[A-Za-z0-9_-]+$/,'企业 ID');
    const agentId=textField('agentId',start?.agent_id,12,/^[1-9]\d*$/,'应用 AgentId');
    const recipient=textField('recipientUserId',start?.recipient,64,/^[A-Za-z0-9_.-][A-Za-z0-9_.@-]*$/,'单个接收成员 UserID');
    const enabled=input.enabled??Boolean(start?.enabled);
    if(typeof enabled!=='boolean')throw fail('请选择是否启用营业日报。');
    const secret=input.secret??'';
    if(typeof secret!=='string'||secret.length>512||/[\s\x00-\x1f\x7f]/.test(secret))throw fail('应用 Secret 格式不正确。');
    if(start?.secret&&!secret&&(corpId!==start.corp_id||agentId!==start.agent_id))throw fail('更换企业或应用时请重新填写应用 Secret。');
    let encrypted=start?.secret||'';
    if(secret){encrypted=await protect(secret);if(!encrypted)throw fail('服务器尚未配置凭证加密，请联系管理员。',503);}
    let mailbox=start?.mailbox||'', mailEncrypted=start?.mail_secret||'',recipientEmail=start?.recipient_email||'';
    if(channel==='email'){
      const supplied=input.mailbox??mailbox;
      mailbox=supplied===''?'':validateDailyMailbox(supplied);
      if(Object.hasOwn(input,'recipientEmail')){
        recipientEmail=input.recipientEmail===''?'':validateDailyRecipient(input.recipientEmail);
      }else if(!recipientEmail&&!start?.mailbox&&input.mailbox){
        // Previous clients saved only a mailbox and expected it to receive the report.
        recipientEmail=mailbox;
      }
      const mailSecret=input.mailSecret??'';
      if(mailSecret!==''&&!validMailSecret(mailSecret))throw fail('邮箱 SMTP 授权码格式不正确。');
      if(mailbox!==start?.mailbox&&mailEncrypted&&!mailSecret&&mailbox)throw fail('更换邮箱时请重新填写邮箱授权码。');
      if(mailSecret&&!mailbox)throw fail('请先填写自己的邮箱。');
      if(!mailbox)mailEncrypted='';
      if(mailSecret){
        mailEncrypted=await protect(mailSecret);
        if(!mailEncrypted)throw fail('服务器尚未配置凭证加密，请联系管理员。',503);
      }
    }
    if(enabled&&channel==='email'){
      if(!recipientEmail)throw fail('启用前请填写自己的收件邮箱。');
      if(!(mailbox&&mailEncrypted)&&!systemSender)throw fail('尚未配置系统发件邮箱，请设置发件邮箱和 SMTP 授权码后启用。');
    }
    if(enabled&&channel==='wecom'&&!(corpId&&agentId&&recipient&&encrypted))throw fail('启用前请填写企业 ID、应用 AgentId、Secret 和接收成员 UserID。');
    requireOwner(ownerId);
    if((settings(ownerId)?.version??0)!==(start?.version??0))throw fail('设置刚刚发生变化，请刷新后再保存。',409);
    const current=Number(now());
    const nextDate=enabled?(start?.enabled?start.next_date:previousBusinessDate(scheduledAt(beijingDay(current),sendTime))):null;
    db.prepare(`INSERT INTO wecom_daily_settings(owner_id,enabled,send_time,corp_id,agent_id,recipient,secret,version,next_date,channel,mailbox,mail_secret,recipient_email)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(owner_id) DO UPDATE SET enabled=excluded.enabled,send_time=excluded.send_time,
      corp_id=excluded.corp_id,agent_id=excluded.agent_id,recipient=excluded.recipient,secret=excluded.secret,version=excluded.version,next_date=excluded.next_date,
      channel=excluded.channel,mailbox=excluded.mailbox,mail_secret=excluded.mail_secret,recipient_email=excluded.recipient_email`)
      .run(ownerId,Number(enabled),sendTime,corpId,agentId,recipient,encrypted,(start?.version??0)+1,nextDate,channel,mailbox,mailEncrypted,recipientEmail);
    if(enabled&&start?.enabled)db.prepare("UPDATE wecom_daily_deliveries SET retry_at=? WHERE owner_id=? AND kind='daily' AND status='failed' AND retry_at IS NULL AND business_date>=?").run(current,ownerId,moveDay(beijingDay(current),-2));
    tokens.delete(ownerId);
    return get(ownerId);
  }
  async function accessToken(row){
    const cached=tokens.get(row.owner_id);
    if(cached?.version===row.version&&cached.expires>Number(now()))return cached.token;
    let secret;
    try{secret=await unprotect(row.secret);}catch{throw sendError('应用密钥读取失败，请重新保存应用 Secret。');}
    const url=new URL('https://qyapi.weixin.qq.com/cgi-bin/gettoken');
    url.searchParams.set('corpid',row.corp_id);url.searchParams.set('corpsecret',secret);
    const reply=await wecomRequest(fetchImpl,url,{method:'GET'});
    if(typeof reply.access_token!=='string'||!reply.access_token)throw sendError('企业微信未返回有效的应用凭证。',{retry:true});
    tokens.set(row.owner_id,{version:row.version,token:reply.access_token,expires:Number(now())+Math.max(0,Math.min(7200,Number(reply.expires_in)||0)-120)*1000});
    return reply.access_token;
  }
  async function emailSender(row){
    if(!row.recipient_email)throw sendError('请先保存收件邮箱。');
    if(!row.mailbox||!row.mail_secret){
      if(systemSender)return systemSender;
      throw sendError('尚未配置可用的发件邮箱。',{retry:true});
    }
    let secret;
    try{secret=await unprotect(row.mail_secret);}catch{throw sendError('邮箱授权码读取失败，请重新保存邮箱授权码。');}
    if(!secret)throw sendError('请重新保存邮箱授权码。');
    return {mailbox:row.mailbox,secret};
  }
  function hasPolicyEmail(ownerId){
    const row=settings(ownerId);
    return Boolean(row?.channel==='email'&&row.recipient_email&&(systemSender||row.mailbox&&row.mail_secret));
  }
  function policyRecipients(){
    return db.prepare("SELECT owner_id FROM wecom_daily_settings WHERE channel='email' AND recipient_email<>''").all()
      .map(row=>row.owner_id).filter(isOwnerActive);
  }
  async function sendPolicyEmail(ownerId,{subject,content},beforeSend){
    requireOwner(ownerId);
    const row=settings(ownerId);
    if(row?.channel!=='email'||!row.recipient_email)throw sendError('请核对父账号的收件邮箱。',{retry:true});
    const sender=await emailSender(row);
    requireOwner(ownerId);
    if(settings(ownerId)?.version!==row.version)throw sendError('邮箱设置已更新，将按最新设置发送。',{retry:true});
    if(!await beforeSend())return false;
    if(!isOwnerActive(ownerId))throw sendError('此父账号暂不可发送邮件。',{retry:true});
    if(settings(ownerId)?.version!==row.version)throw sendError('邮箱设置已更新，将按最新设置发送。',{retry:true});
    await sendMail({...sender,recipientEmail:row.recipient_email,subject,content});
    return true;
  }
  function claim(row,date,kind,retryId){
    const id=randomUUID(),current=Number(now());
    if(retryId){
      const changed=db.prepare("UPDATE wecom_daily_deliveries SET id=?,channel=?,status='preparing',error='',attempted_at=?,attempts=attempts+1,retry_at=NULL WHERE id=? AND owner_id=? AND kind='daily' AND status='failed' AND retry_at<=?").run(id,row.channel,current,retryId,row.owner_id,current).changes;
      return changed?id:null;
    }
    const changed=db.prepare("INSERT OR IGNORE INTO wecom_daily_deliveries(id,owner_id,business_date,kind,status,attempted_at,channel) VALUES(?,?,?,?,'preparing',?,?)").run(id,row.owner_id,date,kind,current,row.channel).changes;
    return changed?id:null;
  }
  async function deliver(row,date,kind,id){
    let dispatched=false;
    try{
      const report=await buildMessage(row.owner_id,date);
      if(typeof report!=='string'||!report.trim())throw sendError('未生成营业日报。',{retry:true});
      const content=(kind==='test'?'【测试发送】\n':'')+report;
      let sender,token;
      if(row.channel==='email'){
        sender=await emailSender(row);
      }else{
        if(Buffer.byteLength(content,'utf8')>2048)throw sendError('日报文本超过企业微信的 2048 字节限制。');
        token=await accessToken(row);
      }
      requireOwner(row.owner_id);
      const latest=settings(row.owner_id);
      if(latest?.version!==row.version||kind==='daily'&&!latest.enabled)throw sendError('发送前设置已更新，将按最新设置处理。',{retry:true});
      if(!db.prepare("UPDATE wecom_daily_deliveries SET status='sending',attempted_at=? WHERE id=? AND status='preparing'").run(Number(now()),id).changes)return;
      dispatched=true;
      if(row.channel==='email'){
        await sendMail({...sender,recipientEmail:row.recipient_email,subject:`${kind==='test'?'测试 · ':''}营业日报 · ${date}`,content});
      }else{
        const url=new URL('https://qyapi.weixin.qq.com/cgi-bin/message/send');url.searchParams.set('access_token',token);
        await wecomRequest(fetchImpl,url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({touser:row.recipient,agentid:Number(row.agent_id),msgtype:'text',text:{content},enable_duplicate_check:1,duplicate_check_interval:14400})},true);
      }
      db.prepare("UPDATE wecom_daily_deliveries SET status='sent',sent_at=? WHERE id=?").run(Number(now()),id);
    }catch(problem){
      const failure=problem.deliveryError?problem:dispatched?sendError(row.channel==='email'?'邮件发送结果待确认，请检查自己的收件箱。':'企业微信发送结果待确认。',{unknown:true}):sendError('日报生成或准备失败，将在下次检查时重试。',{retry:true});
      const attempt=db.prepare('SELECT attempts FROM wecom_daily_deliveries WHERE id=?').get(id)?.attempts??1;
      const retryAt=kind==='daily'&&failure.retry?Number(now())+Math.min(360,5*2**Math.min(attempt-1,7))*MINUTE:null;
      db.prepare("UPDATE wecom_daily_deliveries SET status=?,error=?,retry_at=? WHERE id=?").run(failure.unknown?'unknown':'failed',failure.message,retryAt,id);
      tokens.delete(row.owner_id);
      if(kind==='test')throw failure;
    }
  }
  function track(promise){
    work.add(promise);promise.then(()=>work.delete(promise),()=>work.delete(promise));return promise;
  }
  function test(ownerId){
    requireOwner(ownerId);
    const row=settings(ownerId);
    if(!row||row.channel==='email'&&!row.recipient_email)throw fail('请先保存自己的收件邮箱。');
    if(row.channel==='email'&&!(row.mailbox&&row.mail_secret)&&!systemSender)throw fail('尚未配置可用的发件邮箱。');
    if(row.channel==='wecom'&&!(row.corp_id&&row.agent_id&&row.recipient&&row.secret))throw fail('请先保存完整的企业微信应用和接收成员。');
    const current=Number(now()),date=previousBusinessDate(current);
    if(db.prepare("SELECT 1 FROM wecom_daily_deliveries WHERE owner_id=? AND kind='test' AND attempted_at>? LIMIT 1").get(ownerId,current-MINUTE))throw fail('请间隔一分钟再发送测试日报。',429);
    return track(deliver(row,date,'test',claim(row,date,'test')).then(()=>get(ownerId)));
  }
  async function run(){
    const current=Number(now()),day=beijingDay(current);
    // A crash before handing a message to the transport is safe to retry. After that point its delivery is indeterminate.
    db.prepare("UPDATE wecom_daily_deliveries SET status='unknown',error='发送中断，结果待确认。' WHERE status='sending' AND attempted_at<?").run(current-10*MINUTE);
    db.prepare("UPDATE wecom_daily_deliveries SET status='failed',error='准备中断，可重新发送。',retry_at=? WHERE status='preparing' AND attempted_at<?").run(current,current-10*MINUTE);
    const due=db.prepare("SELECT * FROM wecom_daily_settings WHERE enabled=1 ORDER BY owner_id").all();
    for(const row of due){
      if(closed)break;
      if(!isOwnerActive(row.owner_id))continue;
      const scheduled=scheduledAt(day,row.send_time),latestDue=previousBusinessDate(current<scheduled?scheduled-DAY:scheduled);
      // Commit the claim and advance this owner's date together so restart never loses an eligible date.
      const date=row.next_date;
      if(date&&date<=latestDue){
        let id;
        db.exec('BEGIN IMMEDIATE');
        try{
          const changed=db.prepare("UPDATE wecom_daily_settings SET next_date=? WHERE owner_id=? AND version=? AND next_date=?").run(moveDay(date,1),row.owner_id,row.version,date).changes;
          if(changed)id=claim(row,date,'daily');
          db.exec('COMMIT');
        }catch(e){db.exec('ROLLBACK');throw e;}
        if(id)await deliver(row,date,'daily',id);
      }
      if(closed)break;
      const retry=db.prepare("SELECT id,business_date FROM wecom_daily_deliveries WHERE owner_id=? AND kind='daily' AND status='failed' AND retry_at<=? ORDER BY retry_at LIMIT 1").get(row.owner_id,current);
      if(retry){
        const id=claim(row,retry.business_date,'daily',retry.id);
        if(id)await deliver(row,retry.business_date,'daily',id);
      }
    }
  }
  function tick(){
    if(closed)return Promise.resolve();
    if(!ticking)ticking=track(run().finally(()=>{ticking=null;}));
    return ticking;
  }
  function start(){if(!timer&&!closed){const poll=()=>void tick().catch(()=>{});timer=setInterval(poll,MINUTE);timer.unref?.();poll();}}
  async function stop(){closed=true;clearInterval(timer);await Promise.allSettled([...work]);tokens.clear();}
  return {get,save,test,tick,start,stop,hasPolicyEmail,policyRecipients,sendPolicyEmail};
}
