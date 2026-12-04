import http from 'node:http';

const MAX_BODY=5*1024*1024,MAX_JSON=1024*1024;
const SESSION='ledger_session',PUBLIC_SESSION='__Host-ledger_session';
const fail=(message,status=400)=>Object.assign(new Error(message),{status});
const tokenPattern=/^[A-Za-z0-9_-]{43}$/;
const csp="default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";

function publicOrigin(value){
  if(typeof value!=='string'||!value)throw fail('临时网址尚未就绪。',503);
  let url;try{url=new URL(value);}catch{throw fail('临时网址尚未就绪。',503);}
  if(url.protocol!=='https:'||url.username||url.password||url.port||url.pathname!=='/'||url.search||url.hash||!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?[.]trycloudflare[.]com$/.test(url.hostname))throw fail('临时网址配置无效。',503);
  return url;
}
function securityHeaders(res){
  res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');
  res.setHeader('Content-Security-Policy',csp);res.setHeader('X-Frame-Options','DENY');
}
function send(res,value,status){if(res.headersSent){res.destroy();return;}securityHeaders(res);res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(value));}
function session(req){
  const matches=String(req.headers.cookie||'').split(';').map(part=>part.trim()).filter(part=>part.startsWith(PUBLIC_SESSION+'='));
  if(matches.length!==1)return '';
  const value=matches[0].slice(PUBLIC_SESSION.length+1);
  return tokenPattern.test(value)?SESSION+'='+value:'';
}
function responseCookies(values=[]){
  const cookies=[];
  for(const cookie of values){
    const parts=String(cookie).split(';').map(part=>part.trim()),first=parts.shift();
    if(!first?.startsWith(SESSION+'='))continue;
    const value=first.slice(SESSION.length+1);if(value&&!tokenPattern.test(value))continue;
    const age=parts.find(part=>/^Max-Age=/i.test(part))?.slice(8);
    if(!/^-?[0-9]+$/.test(age||''))continue;
    cookies.push(`${PUBLIC_SESSION}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${Math.max(0,Math.min(Number(age),7*86400))}`);
  }
  return cookies;
}
async function body(req,max=MAX_BODY){
  if(req.headers['content-encoding'])throw fail('不支持压缩请求。',415);
  const declared=req.headers['content-length'];
  if(declared!==undefined&&(!/^[0-9]+$/.test(declared)||Number(declared)>max))throw fail('请求内容过大。',413);
  const chunks=[];let length=0;
  for await(const chunk of req){length+=chunk.length;if(length>max)throw fail('请求内容过大。',413);chunks.push(chunk);}
  if(['GET','HEAD'].includes(req.method)&&length)throw fail('读取请求不能包含内容。');
  return Buffer.concat(chunks);
}
function requestUpstream(upstream,path,{method='GET',headers={},body:content}={}){
  return new Promise((resolve,reject)=>{
    const request=http.request(upstream,{method,path,headers:{host:upstream.host,...headers},timeout:30000},resolve);
    request.on('timeout',()=>request.destroy(new Error('timeout')));request.on('error',reject);request.end(content);
  });
}
async function readJson(response){
  const chunks=[];let length=0;
  for await(const chunk of response){length+=chunk.length;if(length>MAX_JSON){response.destroy();throw new Error('upstream response too large');}chunks.push(chunk);}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

// Runner binds this server exclusively to 127.0.0.1 and connects cloudflared to
// that port. Only the configured tunnel host is accepted; no wildcard proxy.
export function createPublicGateway({upstream='http://127.0.0.1:47831',getPublicUrl}={}){
  const target=new URL(upstream);
  if(target.protocol!=='http:'||!['127.0.0.1','localhost','[::1]'].includes(target.hostname)||target.username||target.password||target.pathname!=='/'||target.search||target.hash)throw new Error('公网网关仅允许转发到本机账本。');
  if(typeof getPublicUrl!=='function')throw new Error('必须提供临时网址读取函数。');
  const server=http.createServer({maxHeaderSize:16384},async(req,res)=>{
    securityHeaders(res);
    try{
      const external=publicOrigin(getPublicUrl());
      if(!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress))throw fail('仅允许本机隧道连接。',403);
      if(String(req.headers.host||'').toLowerCase()!==external.host)throw fail('此网址不属于当前临时入口。',403);
      if(!['GET','HEAD','POST','DELETE'].includes(req.method))throw fail('请求方法不支持。',405);
      if(typeof req.url!=='string'||!req.url.startsWith('/')||req.url.startsWith('//')||/[\\\u0000-\u0020\u007f#]/.test(req.url))throw fail('请求路径无效。');
      const url=new URL(req.url,external);if(url.origin!==external.origin)throw fail('请求路径无效。');
      if(req.headers.origin&&req.headers.origin!==external.origin)throw fail('拒绝跨站请求。',403);
      if(!['GET','HEAD'].includes(req.method)&&req.headers['x-ozon-local']!=='1')throw fail('请求校验失败，请刷新网页。',403);
      const navigation=['GET','HEAD'].includes(req.method)&&['/','/index.html'].includes(url.pathname)&&req.headers['sec-fetch-mode']==='navigate';
      if(req.headers['sec-fetch-site']==='cross-site'&&!navigation)throw fail('拒绝跨站请求。',403);
      const registering=url.pathname==='/api/auth/register'&&req.method==='POST';
      const content=await body(req,registering?16384:MAX_BODY),headers={};
      // The upstream sees a loopback socket. Explicitly prevent public callers
      // from taking the local-only first-admin bootstrap through this proxy.
      if(registering){
        if(!/^application[/]json(?:;|$)/i.test(req.headers['content-type']||''))throw fail('注册请求必须使用 JSON。',415);
        let registration;try{registration=JSON.parse(content.toString('utf8'));}catch{throw fail('注册请求不是有效 JSON。');}
        if(!registration||typeof registration!=='object'||Array.isArray(registration)||!tokenPattern.test(registration.invitationToken||''))throw fail('公网试用仅接受父账号邀请注册；独立父账号请在本机创建。',403);
        const check=await requestUpstream(target,'/api/auth/state');const state=await readJson(check);
        if(check.statusCode!==200||typeof state.bootstrapRequired!=='boolean')throw fail('无法确认本机账号初始化状态。',503);
        if(state.bootstrapRequired)throw fail('请先在服务器本机创建首个父账号。',403);
      }
      for(const name of ['accept','content-type','x-ledger-shop','x-ozon-local'])if(typeof req.headers[name]==='string')headers[name]=req.headers[name];
      if(req.headers.origin)headers.origin=target.origin;
      const cookie=session(req);if(cookie)headers.cookie=cookie;
      if(content.length)headers['content-length']=String(content.length);
      const response=await requestUpstream(target,url.pathname+url.search,{method:req.method,headers,body:content});
      const cookies=responseCookies(response.headers['set-cookie']);if(cookies.length)res.setHeader('Set-Cookie',cookies);
      for(const name of ['content-type','content-disposition'])if(response.headers[name])res.setHeader(name,response.headers[name]);
      const authState=url.pathname==='/api/auth/state'&&req.method==='GET';
      const invitation=url.pathname==='/api/account/invitations'&&req.method==='POST';
      if(authState||invitation){
        const data=await readJson(response);
        if(authState){data.localSetupAllowed=false;data.registrationEnabled=false;}
        if(invitation&&response.statusCode===201){
          if(typeof data.token!=='string'||!tokenPattern.test(data.token))throw new Error('invalid invitation token');
          data.inviteUrl=external.origin+'/#invite='+encodeURIComponent(data.token);
        }
        res.writeHead(response.statusCode||502,{'Content-Type':'application/json; charset=utf-8'});return res.end(JSON.stringify(data));
      }
      res.writeHead(response.statusCode||502);
      response.on('error',()=>res.destroy());res.on('close',()=>response.destroy());response.pipe(res);
    }catch(error){send(res,{error:error.status?error.message:'无法连接本机账本服务，请稍后重试。'},error.status||502);}
  });
  server.requestTimeout=45000;server.headersTimeout=15000;server.keepAliveTimeout=5000;
  for(const event of ['upgrade','connect'])server.on(event,(_req,socket)=>socket.end('HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\n\r\n'));
  return server;
}
