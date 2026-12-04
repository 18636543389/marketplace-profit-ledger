import {DatabaseSync} from 'node:sqlite';
import {mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {createHash,randomBytes,randomUUID,scrypt,timingSafeEqual} from 'node:crypto';
import {promisify} from 'node:util';
import {protectKey,unprotectKey} from './credentials.mjs';

const derive=promisify(scrypt);
const SCRYPT={N:131072,r:8,p:1,maxmem:192*1024*1024};
const SESSION_MS=7*86400000,INVITATION_MS=7*86400000,COOKIE='ledger_session';
const ADMIN_SESSION_MS=8*3600000,ADMIN_COOKIE='ledger_admin_session';
const fail=(message,status=400)=>Object.assign(new Error(message),{status});
const digest=value=>createHash('sha256').update(value).digest('hex');
const token=()=>randomBytes(32).toString('base64url');
const validToken=value=>typeof value==='string'&&/^[A-Za-z0-9_-]{43}$/.test(value);
const iso=value=>new Date(value).toISOString();
const publicUser=row=>row?{id:row.id,username:row.username,displayName:row.display_name,role:row.role,parentId:row.parent_id,isAdmin:row.is_admin===1,disabled:row.disabled===1}:null;

function isLoopbackAddress(address){return address==='127.0.0.1'||address==='::1'||address==='::ffff:127.0.0.1';}
function isLoopbackRequest(req){
  if(!isLoopbackAddress(req.socket?.remoteAddress))return false;
  try {const host=new URL('http://'+req.headers.host).hostname;return ['127.0.0.1','localhost','[::1]'].includes(host);}
  catch{return false;}
}
function username(value){
  if(typeof value!=='string')throw fail('请填写账号（3–64 个字母、数字或 . _ @ + -）。');
  const name=value.trim().normalize('NFKC').toLowerCase();
  if(name.length<3||name.length>64||!/^[\p{L}\p{N}._@+-]+$/u.test(name))throw fail('请填写账号（3–64 个字母、数字或 . _ @ + -）。');
  return name;
}
function password(value){
  if(typeof value!=='string'||value.length<10||value.length>128||!value.trim()||Buffer.byteLength(value)>512)throw fail('密码需要 10–128 个字符。');
  return value;
}
async function input(req){
  let length=0;const chunks=[];
  for await(const chunk of req){length+=Buffer.byteLength(chunk);if(length>16384)throw fail('请求过大。',413);chunks.push(Buffer.from(chunk));}
  try {const body=JSON.parse(Buffer.concat(chunks).toString('utf8')||'{}');if(!body||typeof body!=='object'||Array.isArray(body))throw new Error();return body;}
  catch{throw fail('请求不是有效 JSON。');}
}
function send(res,data,status=200){
  res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer'});
  res.end(JSON.stringify(data));return true;
}

// Each deployment owns its identity database. Shop permissions are enforced by
// the hub, using only the user returned here (never role/parent IDs from input).
export function createAuth({dataDir,publicUrl='',allowRegistration=true,onFirstUser,protect=protectKey,unprotect=unprotectKey}={}){
  mkdirSync(dataDir,{recursive:true});
  let configuredUrl=null;
  if(publicUrl){
    configuredUrl=new URL(publicUrl);
    if(!['http:','https:'].includes(configuredUrl.protocol)||configuredUrl.username||configuredUrl.password||configuredUrl.pathname!=='/'||configuredUrl.search||configuredUrl.hash)throw new Error('公开网站地址必须是完整的 HTTP(S) 根地址。');
  }
  const db=new DatabaseSync(join(dataDir,'auth.sqlite'));
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY,username TEXT NOT NULL UNIQUE,display_name TEXT NOT NULL,role TEXT NOT NULL CHECK(role IN ('parent','child')),parent_id TEXT REFERENCES users(id),password_hash TEXT NOT NULL,created_at TEXT NOT NULL,CHECK((role='parent' AND parent_id IS NULL) OR (role='child' AND parent_id IS NOT NULL)));
    CREATE INDEX IF NOT EXISTS users_parent ON users(parent_id);
    CREATE TABLE IF NOT EXISTS sessions(token_hash TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
    CREATE TABLE IF NOT EXISTS admin_sessions(token_hash TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS admin_sessions_user ON admin_sessions(user_id);
    CREATE TABLE IF NOT EXISTS invitations(id TEXT PRIMARY KEY,parent_id TEXT NOT NULL REFERENCES users(id),label TEXT NOT NULL,token_hash TEXT NOT NULL UNIQUE,created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,used_by TEXT REFERENCES users(id),revoked_at INTEGER);
    CREATE INDEX IF NOT EXISTS invitations_parent ON invitations(parent_id);
    CREATE TABLE IF NOT EXISTS auth_attempts(kind TEXT NOT NULL,key TEXT NOT NULL,window_start INTEGER NOT NULL,count INTEGER NOT NULL,PRIMARY KEY(kind,key));
    CREATE TABLE IF NOT EXISTS user_access(user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,is_admin INTEGER NOT NULL DEFAULT 0 CHECK(is_admin IN (0,1)),disabled INTEGER NOT NULL DEFAULT 0 CHECK(disabled IN (0,1)));
    CREATE TABLE IF NOT EXISTS auth_metadata(key TEXT PRIMARY KEY,value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS admin_audit(id INTEGER PRIMARY KEY,created_at TEXT NOT NULL,actor_id TEXT NOT NULL,actor_name TEXT NOT NULL,action TEXT NOT NULL,target_type TEXT NOT NULL,target_id TEXT NOT NULL,detail TEXT NOT NULL);`);
  const dummySalt=randomBytes(16).toString('hex'),dummyHash=randomBytes(64).toString('hex');
  let activeKdf=0,closed=false;
  const countUsers=()=>db.prepare('SELECT COUNT(*) n FROM users').get().n;
  const userSelect='SELECT u.*,COALESCE(a.is_admin,0) is_admin,COALESCE(a.disabled,0) disabled FROM users u LEFT JOIN user_access a ON a.user_id=u.id';
  const findUser=id=>db.prepare(userSelect+' WHERE u.id=?').get(id);
  const bootstrapRequired=()=>countUsers()===0;
  function transact(callback){db.exec('BEGIN IMMEDIATE');try{const result=callback();db.exec('COMMIT');return result;}catch(error){db.exec('ROLLBACK');throw error;}}
  function seedAdministrator(){
    if(db.prepare('SELECT value FROM auth_metadata WHERE key=?').get('initialAdministrator'))return;
    const first=db.prepare("SELECT id FROM users WHERE role='parent' ORDER BY created_at,rowid LIMIT 1").get();
    if(!first)return;
    db.prepare('UPDATE user_access SET is_admin=1 WHERE user_id=?').run(first.id);
    db.prepare('INSERT INTO auth_metadata(key,value) VALUES(?,?)').run('initialAdministrator',first.id);
  }
  transact(()=>{db.exec('INSERT OR IGNORE INTO user_access(user_id) SELECT id FROM users');seedAdministrator();});
  function adminUser(req){return sessionUser(req,true);}
  function requireAdmin(req){const current=adminUser(req);if(!current)throw fail('请先在管理后台独立登录。',401);if(!current.isAdmin)throw fail('仅软件管理员可以访问管理后台。',403);return current;}
  function accountEnabled(id){const row=findUser(id);return Boolean(row&&!row.disabled);}
  function activeParent(id){const user=publicUser(findUser(id));return user?.role==='parent'&&!user.disabled?user:null;}
  function adminUsers(req){requireAdmin(req);return db.prepare(userSelect+' ORDER BY u.created_at,u.rowid').all().map(row=>({...publicUser(row),createdAt:row.created_at}));}
  function recordAdminAudit(req,{action,targetType,targetId,detail}){
    const actor=requireAdmin(req),allowed={user_status:['disabled'],user_credentials:['usernameChanged','passwordChanged'],shop_sync_settings:['ordersEnabled','financeEnabled'],wb_tariff_token:['stored']};
    if(!Object.hasOwn(allowed,action)||!['user','shop','pricing'].includes(targetType)||typeof targetId!=='string'||targetId.length>100)throw fail('管理日志参数无效。');
    const clean={};for(const key of allowed[action]){if(typeof detail?.[key]!=='boolean')throw fail('管理日志参数无效。');clean[key]=detail[key];}
    db.prepare('INSERT INTO admin_audit(created_at,actor_id,actor_name,action,target_type,target_id,detail) VALUES(?,?,?,?,?,?,?)').run(new Date().toISOString(),actor.id,actor.displayName,action,targetType,targetId,JSON.stringify(clean));
  }
  function adminAudit(req){requireAdmin(req);return db.prepare('SELECT * FROM admin_audit ORDER BY id DESC LIMIT 100').all().map(row=>({id:row.id,createdAt:row.created_at,actorId:row.actor_id,actorName:row.actor_name,action:row.action,targetType:row.target_type,targetId:row.target_id,detail:JSON.parse(row.detail)}));}
  const storedTariffToken=()=>db.prepare("SELECT value FROM auth_metadata WHERE key='wbCnTariffToken'").get()?.value;
  function wbTariffStatus(req){
    requireAdmin(req);
    return {source:storedTariffToken()?'admin':process.env.WB_CN_TARIFF_TOKEN?'environment':'none',canEdit:isLoopbackRequest(req)||secureCookie(req)};
  }
  async function getWbTariffToken(){
    const encrypted=storedTariffToken();
    return encrypted ? await unprotect(encrypted) : process.env.WB_CN_TARIFF_TOKEN||'';
  }
  async function setWbTariffToken(req,value){
    if(!wbTariffStatus(req).canEdit)throw fail('请通过本机或已配置的 HTTPS 管理网址修改费率令牌。');
    const remove=value===null;
    if(!remove && (typeof value!=='string'||!/^\S{1,8192}$/.test(value)||/[^\x21-\x7e]/.test(value)))throw fail('请输入有效的 WB 中国 API 令牌。');
    const encrypted=remove?null:await protect(value);
    if(!remove&&!encrypted)throw fail('请先配置服务器加密密钥 OZON_ENCRYPTION_KEY，再保存令牌。');
    return transact(()=>{
      requireAdmin(req);
      if(remove)db.prepare("DELETE FROM auth_metadata WHERE key='wbCnTariffToken'").run();
      else db.prepare("INSERT OR REPLACE INTO auth_metadata(key,value) VALUES ('wbCnTariffToken',?)").run(encrypted);
      recordAdminAudit(req,{action:'wb_tariff_token',targetType:'pricing',targetId:'WB 中国跨境佣金',detail:{stored:!remove}});
      return wbTariffStatus(req);
    });
  }
  function setUserDisabled(req,id,disabled){
    if(typeof disabled!=='boolean')throw fail('账号停用状态必须为布尔值。');
    return transact(()=>{
      const actor=requireAdmin(req),target=findUser(id);
      if(!target)throw fail('账号不存在。',404);
      if(target.id===actor.id||target.is_admin)throw fail('不能停用或修改软件管理员账号状态。',409);
      if(Boolean(target.disabled)!==disabled){
        db.prepare('UPDATE user_access SET disabled=? WHERE user_id=?').run(disabled?1:0,id);
        if(disabled){db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);db.prepare('DELETE FROM admin_sessions WHERE user_id=?').run(id);}
        recordAdminAudit(req,{action:'user_status',targetType:'user',targetId:id,detail:{disabled}});
      }
      const updated=findUser(id);return {...publicUser(updated),createdAt:updated.created_at};
    });
  }
  async function changeUserCredentials(req,body){
    const actor=requireAdmin(req);
    if(Object.keys(body).some(key=>!['userId','username','newPassword','adminPassword'].includes(key)))throw fail('账号修改参数无效。');
    if(typeof body.userId!=='string'||!body.userId||body.userId.length>100)throw fail('请选择要修改的账号。');
    const target=findUser(body.userId);
    if(!target)throw fail('账号不存在。',404);
    const nextName=Object.hasOwn(body,'username')?username(body.username):target.username;
    const usernameChanged=nextName!==target.username;
    const passwordChanged=Object.hasOwn(body,'newPassword');
    const nextPassword=passwordChanged?password(body.newPassword):null;
    if(!usernameChanged&&!passwordChanged)throw fail('请修改登录账号或填写新密码。');
    const provided=body.adminPassword;
    if(typeof provided!=='string'||!provided||provided.length>128||Buffer.byteLength(provided)>512)throw fail('请填写管理员当前密码。');
    const actorSnapshot=findUser(actor.id);
    limit('admin-reauth',actor.id,10,15*60000);
    if(!await verifyPassword(provided,actorSnapshot.password_hash))throw fail('管理员当前密码不正确。');
    const nextHash=passwordChanged?await hashPassword(nextPassword):target.password_hash;

    return transact(()=>{
      requireAdmin(req);
      const currentActor=findUser(actor.id),currentTarget=findUser(target.id);
      if(currentActor.password_hash!==actorSnapshot.password_hash)throw fail('管理员凭据已变更，请重新登录。',401);
      if(!currentTarget||currentTarget.username!==target.username||currentTarget.password_hash!==target.password_hash)throw fail('该账号已被修改，请刷新后再试。',409);
      if(usernameChanged&&db.prepare('SELECT 1 FROM users WHERE username=?').get(nextName))throw fail('登录账号已被使用。',409);
      db.prepare('UPDATE users SET username=?,password_hash=? WHERE id=?').run(nextName,nextHash,target.id);
      // Self-edits need their audit record before the administrator's session is revoked.
      recordAdminAudit(req,{action:'user_credentials',targetType:'user',targetId:target.id,detail:{usernameChanged,passwordChanged}});
      db.prepare('DELETE FROM sessions WHERE user_id=?').run(target.id);
      db.prepare('DELETE FROM admin_sessions WHERE user_id=?').run(target.id);
      db.prepare('DELETE FROM auth_attempts WHERE kind=? AND key=?').run('admin-reauth',digest(actor.id));
      db.prepare('DELETE FROM auth_attempts WHERE kind=? AND key IN (?,?)').run('login-name',digest(target.username),digest(nextName));
      return {ok:true,user:publicUser(findUser(target.id)),reauthRequired:target.id===actor.id};
    });
  }
  function limit(kind,key,max,windowMs){
    const now=Date.now(),hashed=digest(key),row=db.prepare('SELECT * FROM auth_attempts WHERE kind=? AND key=?').get(kind,hashed);
    if(row&&now-row.window_start<windowMs){if(row.count>=max)throw fail('尝试次数过多，请稍后再试。',429);db.prepare('UPDATE auth_attempts SET count=count+1 WHERE kind=? AND key=?').run(kind,hashed);}
    else db.prepare('INSERT OR REPLACE INTO auth_attempts VALUES(?,?,?,1)').run(kind,hashed,now);
    db.prepare('DELETE FROM auth_attempts WHERE window_start<?').run(now-2*86400000);
  }
  const remote=req=>req.socket?.remoteAddress||'unknown';
  async function kdf(value,salt){
    // Bound memory even when many unauthenticated requests arrive at once.
    if(activeKdf>=2)throw fail('登录服务繁忙，请稍后重试。',429);
    activeKdf++;try{return await derive(value,salt,64,SCRYPT);}finally{activeKdf--;}
  }
  async function hashPassword(value){const salt=randomBytes(16).toString('hex'),hash=await kdf(value,salt);return `scrypt$131072$8$1$${salt}$${hash.toString('hex')}`;}
  async function verifyPassword(value,encoded){
    const parts=String(encoded||'').split('$');
    const valid=parts.length===6&&parts[0]==='scrypt'&&parts[1]==='131072'&&parts[2]==='8'&&parts[3]==='1'&&/^[a-f0-9]{32}$/.test(parts[4])&&/^[a-f0-9]{128}$/.test(parts[5]);
    const actual=await kdf(value,valid?parts[4]:dummySalt);
    return timingSafeEqual(actual,Buffer.from(valid?parts[5]:dummyHash,'hex'))&&valid;
  }
  function sessionToken(req,admin=false){
    const name=admin?ADMIN_COOKIE:COOKIE;
    const matches=String(req.headers.cookie||'').split(';').map(part=>part.trim()).filter(part=>part.startsWith(name+'='));
    if(matches.length!==1)return null;
    const value=matches[0].slice(name.length+1);return validToken(value)?value:null;
  }
  function sessionUser(req,admin=false){
    const value=sessionToken(req,admin);if(!value)return null;
    return publicUser(db.prepare(userSelect+' JOIN '+(admin?'admin_sessions':'sessions')+' s ON s.user_id=u.id WHERE s.token_hash=? AND s.expires_at>? AND COALESCE(a.disabled,0)=0').get(digest(value),Date.now()));
  }
  function user(req){return sessionUser(req);}
  function requireUser(req){const current=user(req);if(!current)throw fail('请先登录。',401);return current;}
  function secureCookie(req){return Boolean(req.socket?.encrypted||(configuredUrl?.protocol==='https:'&&req.headers.host?.toLowerCase()===configuredUrl.host.toLowerCase()));}
  function setCookie(req,res,value,maxAge=SESSION_MS/1000,admin=false){res.setHeader('Set-Cookie',`${admin?ADMIN_COOKIE:COOKIE}=${value}; Path=${admin?'/api/admin':'/'}; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secureCookie(req)?'; Secure':''}`);}
  function newSession(req,res,id,admin=false){
    const now=Date.now(),value=token();
    const table=admin?'admin_sessions':'sessions',duration=admin?ADMIN_SESSION_MS:SESSION_MS;
    db.prepare('DELETE FROM '+table+' WHERE expires_at<=?').run(now);
    db.prepare('INSERT INTO '+table+' VALUES(?,?,?,?)').run(digest(value),id,now,now+duration);
    // Cap sessions per user to avoid unbounded storage. Newest sessions survive.
    db.prepare('DELETE FROM '+table+' WHERE user_id=? AND token_hash NOT IN (SELECT token_hash FROM '+table+' WHERE user_id=? ORDER BY created_at DESC,rowid DESC LIMIT 20)').run(id,id);
    setCookie(req,res,value,duration/1000,admin);
  }
  function revokeCurrent(req,admin=false){const value=sessionToken(req,admin);if(value)db.prepare('DELETE FROM '+(admin?'admin_sessions':'sessions')+' WHERE token_hash=?').run(digest(value));}
  function listChildren(current){
    if(!current||current.role!=='parent')return [];
    const verified=findUser(current.id);if(!verified||verified.role!=='parent'||verified.disabled)return [];
    return db.prepare(userSelect+' WHERE u.parent_id=? ORDER BY u.created_at,u.id').all(current.id).map(row=>({...publicUser(row),createdAt:row.created_at}));
  }
  function invitationRecord(value){if(!validToken(value))return null;return db.prepare('SELECT i.*,u.display_name parent_name,u.role parent_role,COALESCE(a.disabled,0) parent_disabled FROM invitations i JOIN users u ON u.id=i.parent_id LEFT JOIN user_access a ON a.user_id=u.id WHERE token_hash=?').get(digest(value));}
  function validInvitation(row){return row&&row.parent_role==='parent'&&!row.parent_disabled&&!row.used_by&&!row.revoked_at&&row.expires_at>Date.now();}
  function invitationPublic(row){return {id:row.id,label:row.label,createdAt:iso(row.created_at),expiresAt:iso(row.expires_at),status:row.revoked_at?'revoked':row.used_by?'used':row.expires_at<=Date.now()?'expired':'pending',usedBy:row.used_by||null,revokedAt:row.revoked_at?iso(row.revoked_at):null};}
  function invitationBase(req){
    if(configuredUrl)return configuredUrl.origin;
    // The enclosing hub validates Host against its explicit allowed hosts.
    const host=String(req.headers.host||'');
    if(!host||/[\/\s#?@]/.test(host))throw fail('网站访问地址无效。');
    return `${req.socket?.encrypted?'https':'http'}://${host}`;
  }
  async function handle(req,res,url){
    const path=url.pathname;
    if(!path.startsWith('/api/auth/')&&!path.startsWith('/api/admin/auth/')&&path!=='/api/account'&&!path.startsWith('/api/account/'))return false;
    try {
      if(path==='/api/admin/auth/state'&&req.method==='GET'){const current=adminUser(req);return send(res,{user:current?.isAdmin?current:null});}
      if(path==='/api/auth/state'&&req.method==='GET')return send(res,{user:user(req),bootstrapRequired:bootstrapRequired(),registrationEnabled:Boolean(allowRegistration),localSetupAllowed:isLoopbackRequest(req)});
      if(path==='/api/auth/invitation'&&req.method==='GET'){
        limit('invitation-read',remote(req),120,60000);
        const row=invitationRecord(url.searchParams.get('token'));
        if(!validInvitation(row))throw fail('邀请链接无效、已使用或已过期，请向父账号获取新链接。',404);
        return send(res,{valid:true,parentName:row.parent_name,parentDisplayName:row.parent_name,expiresAt:iso(row.expires_at),label:row.label});
      }
      if(path==='/api/auth/register'&&req.method==='POST'){
        limit('register-ip',remote(req),10,3600000);
        const body=await input(req),name=username(body.username),secret=password(body.password);
        const displayName=String(body.displayName||name).trim();
        if(!displayName||displayName.length>60||/[\u0000-\u001f\u007f]/.test(displayName))throw fail('显示名称需要 1–60 个字符。');
        const hasInvitation=Object.hasOwn(body,'invitationToken')&&body.invitationToken!==''&&body.invitationToken!==null;
        const registrationAllowed=()=>{
          if(bootstrapRequired()&&!isLoopbackRequest(req))throw fail('请先在服务器本机打开 localhost 完成首个父账号注册。',403);
          if(!hasInvitation&&!allowRegistration&&!bootstrapRequired())throw fail('当前未开放父账号注册，请使用父账号发出的邀请链接。',403);
          if(hasInvitation&&!validInvitation(invitationRecord(body.invitationToken)))throw fail('邀请链接无效、已使用或已过期，请获取新链接。',400);
        };
        registrationAllowed();
        const encoded=await hashPassword(secret);
        const created=transact(()=>{
          registrationAllowed();
          if(db.prepare('SELECT id FROM users WHERE username=?').get(name))throw fail('该账号暂时无法注册，请更换账号或登录。',409);
          const first=bootstrapRequired(),invitation=hasInvitation?invitationRecord(body.invitationToken):null;
          const row={id:randomUUID(),username:name,display_name:displayName,role:invitation?'child':'parent',parent_id:invitation?.parent_id||null};
          db.prepare('INSERT INTO users(id,username,display_name,role,parent_id,password_hash,created_at) VALUES(?,?,?,?,?,?,?)').run(row.id,row.username,row.display_name,row.role,row.parent_id,encoded,new Date().toISOString());
          db.prepare('INSERT INTO user_access(user_id) VALUES(?)').run(row.id);seedAdministrator();
          if(invitation){const used=db.prepare('UPDATE invitations SET used_by=? WHERE id=? AND used_by IS NULL AND revoked_at IS NULL AND expires_at>?').run(row.id,invitation.id,Date.now());if(used.changes!==1)throw fail('邀请链接已失效。');}
          const visible=publicUser(findUser(row.id));
          if(first&&onFirstUser){const result=onFirstUser(visible);if(result&&typeof result.then==='function')throw new Error('onFirstUser must be synchronous');}
          return visible;
        });
        revokeCurrent(req);newSession(req,res,created.id);return send(res,{user:created},201);
      }
      if(['/api/auth/login','/api/admin/auth/login'].includes(path)&&req.method==='POST'){
        const administrative=path==='/api/admin/auth/login';
        limit('login-ip',remote(req),40,15*60000);
        const body=await input(req);
        const name=username(body.username);limit('login-name',name,12,15*60000);
        const secret=typeof body.password==='string'&&body.password.length<=128&&Buffer.byteLength(body.password)<=512?body.password:'';
        const row=db.prepare(userSelect+' WHERE u.username=?').get(name);
        const verified=await verifyPassword(secret,row?.password_hash),fresh=row?findUser(row.id):null;
        if(!verified||!fresh||fresh.username!==name||fresh.password_hash!==row.password_hash)throw fail('账号或密码错误。',401);
        if(fresh.disabled)throw fail('账号已停用，请联系软件管理员。',403);
        if(administrative&&!fresh.is_admin)throw fail('该账号没有软件管理后台权限。',403);
        db.prepare('DELETE FROM auth_attempts WHERE kind=? AND key=?').run('login-name',digest(name));
        revokeCurrent(req,administrative);newSession(req,res,row.id,administrative);return send(res,{user:publicUser(fresh)});
      }
      if(path==='/api/admin/auth/logout'&&req.method==='POST'){revokeCurrent(req,true);setCookie(req,res,'',0,true);return send(res,{ok:true});}
      if(path.startsWith('/api/admin/auth/'))throw fail('未找到该管理登录接口。',404);
      if(path==='/api/auth/logout'&&req.method==='POST'){revokeCurrent(req);setCookie(req,res,'',0);return send(res,{ok:true});}
      const current=requireUser(req);
      if(path==='/api/auth/password'&&req.method==='POST'){
        limit('password',current.id,10,3600000);
        const body=await input(req),next=password(body.newPassword),old=password(body.currentPassword),snapshot=findUser(current.id);
        if(!await verifyPassword(old,snapshot.password_hash))throw fail('当前密码不正确。',400);
        const encoded=await hashPassword(next);
        transact(()=>{
          if(findUser(current.id)?.password_hash!==snapshot.password_hash||!user(req))throw fail('账号状态已变化，请重新登录后再试。',401);
          db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(encoded,current.id);
          db.prepare('DELETE FROM sessions WHERE user_id=?').run(current.id);
          db.prepare('DELETE FROM admin_sessions WHERE user_id=?').run(current.id);
        });
        newSession(req,res,current.id);return send(res,{ok:true,user:current});
      }
      if(path==='/api/account'&&req.method==='GET'){
        const parent=current.parentId?findUser(current.parentId):null;
        return send(res,{user:current,parent:parent?{id:parent.id,username:parent.username,displayName:parent.display_name}:null,children:listChildren(current),invitations:current.role==='parent'?db.prepare('SELECT * FROM invitations WHERE parent_id=? ORDER BY created_at DESC,id DESC LIMIT 200').all(current.id).map(invitationPublic):[]});
      }
      if(path==='/api/account/invitations'&&req.method==='POST'){
        if(current.role!=='parent')throw fail('只有父账号可以邀请子账号。',403);
        limit('invite-create',current.id,20,86400000);
        const body=await input(req),label=String(body.label||'').trim();
        requireUser(req);
        if(label.length>80||/[\u0000-\u001f\u007f]/.test(label))throw fail('邀请备注不能超过 80 个字符。');
        const now=Date.now(),value=token(),id=randomUUID();
        const base=invitationBase(req);
        db.prepare('INSERT INTO invitations(id,parent_id,label,token_hash,created_at,expires_at) VALUES(?,?,?,?,?,?)').run(id,current.id,label,digest(value),now,now+INVITATION_MS);
        return send(res,{invitation:{id,label,expiresAt:iso(now+INVITATION_MS)},token:value,inviteUrl:base+'/#invite='+encodeURIComponent(value)},201);
      }
      if(path.startsWith('/api/account/invitations/')&&req.method==='DELETE'){
        if(current.role!=='parent')throw fail('只有父账号可以管理邀请。',403);
        const id=path.slice('/api/account/invitations/'.length);
        const row=db.prepare('SELECT * FROM invitations WHERE id=? AND parent_id=?').get(id,current.id);
        if(!row)throw fail('邀请不存在。',404);
        if(row.used_by)throw fail('邀请已被使用，不能撤销已注册账号。',409);
        db.prepare('UPDATE invitations SET revoked_at=? WHERE id=?').run(Date.now(),id);return send(res,{ok:true});
      }
      throw fail('未找到该账号接口。',404);
    }catch(error){return send(res,{error:error.status?error.message:'账号操作失败，请稍后重试。'},error.status||500);}
  }
  return {handle,user,listChildren,requireAdmin,accountEnabled,activeParent,adminUsers,adminAudit,recordAdminAudit,setUserDisabled,changeUserCredentials,wbTariffStatus,getWbTariffToken,setWbTariffToken,close(){if(!closed){db.close();closed=true;}}};
}
