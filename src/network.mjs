import {networkInterfaces} from 'node:os';

const fail=message=>Object.assign(new Error(message),{status:403});
export function privateIPv4(address){
  const parts=String(address).split('.').map(Number);
  if(parts.length!==4||parts.some(n=>!Number.isInteger(n)||n<0||n>255))return false;
  return parts[0]===10||parts[0]===192&&parts[1]===168||parts[0]===172&&parts[1]>=16&&parts[1]<=31;
}
export function lanAddresses(){
  return [...new Set(Object.values(networkInterfaces()).flat().filter(item=>item&&!item.internal&&item.family==='IPv4'&&privateIPv4(item.address)).map(item=>item.address))];
}
export function validatePublicUrl(value='',{allowPublicHttp=false}={}){
  if(!value)return '';
  const url=new URL(value);
  if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.pathname!=='/'||url.search||url.hash)throw new Error('网站地址必须是 HTTP(S) 根地址。');
  if(url.protocol==='http:'&&!allowPublicHttp&&!['localhost','127.0.0.1','[::1]'].includes(url.hostname)&&!privateIPv4(url.hostname))throw new Error('公网网站必须使用 HTTPS，或明确配置直连访问模式。');
  return url.origin;
}
export function createRequestGuard({getPort,allowLan=false,publicUrl='',allowPublicHttp=false}={}){
  const configured=validatePublicUrl(publicUrl,{allowPublicHttp});
  return req=>{
    const port=getPort();
    const origins=new Set([`http://127.0.0.1:${port}`,`http://localhost:${port}`,`http://[::1]:${port}`]);
    if(allowLan)for(const address of lanAddresses())origins.add(`http://${address}:${port}`);
    if(configured)origins.add(configured);
    const host=String(req.headers.host||'').toLowerCase();
    if(![...origins].some(origin=>new URL(origin).host.toLowerCase()===host))throw fail('此访问地址未获允许，请使用本机或配置的网站地址。');
    if(req.headers.origin&&(!origins.has(req.headers.origin)||new URL(req.headers.origin).host.toLowerCase()!==host))throw fail('拒绝跨站请求，请从软件网址直接打开。');
    if(!['GET','HEAD'].includes(req.method)&&req.headers['x-ozon-local']!=='1')throw fail('请求校验失败，请刷新页面。');
    const path=new URL(req.url,'http://localhost').pathname;
    const documentNavigation=['GET','HEAD'].includes(req.method)&&['/','/index.html','/admin','/admin/','/admin/index.html'].includes(path)&&req.headers['sec-fetch-mode']==='navigate';
    if(req.headers['sec-fetch-site']==='cross-site'&&!documentNavigation)throw fail('拒绝跨站请求。');
  };
}
