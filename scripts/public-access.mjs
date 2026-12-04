import http from 'node:http';
import {spawn} from 'node:child_process';
import {randomBytes,timingSafeEqual,createHash} from 'node:crypto';
import {readFile,writeFile,mkdir,open,unlink} from 'node:fs/promises';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createPublicGateway} from '../src/public-gateway.mjs';

const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const data=join(root,'data'),stateFile=join(data,'public-access.json');
const startLock=join(data,'public-access-start.lock');
const binary=join(data,'tools','cloudflared-2026.11.2.exe');
const expectedHash='555b46c85582461d189cac30d14ad05480d612613801be9f110b8ce08c5b2113';
const upstream='http://127.0.0.1:47831';
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const mode=process.argv[2]||'start';
async function readState(){try{return JSON.parse(await readFile(stateFile,'utf8'));}catch{return null;}}
async function controlRequest(state,path='/status'){
  if(!state?.controlPort||!state?.controlToken)return null;
  try{const response=await fetch(`http://127.0.0.1:${state.controlPort}${path}`,{method:path==='/stop'?'POST':'GET',headers:{Authorization:'Bearer '+state.controlToken},signal:AbortSignal.timeout(2000)});return response.ok?await response.json():null;}catch{return null;}
}
async function checkUpstream(){
  const response=await fetch(upstream+'/api/health',{signal:AbortSignal.timeout(3000)}),health=await response.json();
  if(!response.ok||health.app!=='ozon-local-ledger'||health.authentication!==true)throw new Error('请先启动已启用登录保护的账本服务。');
  const auth=await fetch(upstream+'/api/auth/state',{signal:AbortSignal.timeout(3000)}),state=await auth.json();
  if(!auth.ok||state.bootstrapRequired!==false)throw new Error('请先在本机完成父账号注册，再开启公网入口。');
}
async function acquireStartLock(){
  await mkdir(data,{recursive:true});
  for(let attempt=0;attempt<2;attempt++){
    try{const handle=await open(startLock,'wx');await handle.writeFile(JSON.stringify({pid:process.pid,createdAt:Date.now()}));return async()=>{await handle.close();await unlink(startLock).catch(()=>{});};}
    catch(error){
      if(error.code!=='EEXIST')throw error;
      let owner;try{owner=JSON.parse(await readFile(startLock,'utf8'));}catch{throw new Error('公网入口正在初始化，请稍后重试。');}
      if(!Number.isInteger(owner.pid)||owner.pid<1)throw new Error('公网启动锁无效，请检查 data/public-access-start.lock。');
      let running=true;try{process.kill(owner.pid,0);}catch(error){if(error.code==='ESRCH')running=false;}
      if(running)throw new Error('另一个启动操作正在执行，请稍后查看公网入口状态。');
      await unlink(startLock);
    }
  }
  throw new Error('无法取得公网入口启动锁。');
}
async function verifyBinary(){
  const bytes=await readFile(binary).catch(()=>{throw new Error('未安装经校验的 Cloudflare 连接器，请先运行 scripts/install-cloudflared.ps1。');});
  if(createHash('sha256').update(bytes).digest('hex')!==expectedHash)throw new Error('Cloudflare 连接器校验失败，已停止启动。');
}
function show(state){console.log('临时公网 HTTPS 网址：'+state.url);console.log('外地用户可打开该网址登录；子账号请用父账号生成的公网邀请链接注册。');console.log('主机、账本服务和 Cloudflare 连接器需要保持运行。重启后网址会改变。');console.log('关闭公网入口：双击「关闭公网访问.cmd」，本机账本继续运行。');}
async function run(){
  await checkUpstream();await verifyBinary();await mkdir(data,{recursive:true});
  let currentUrl='',connected=false,stopping=false,child=null,monitor=null;
  const startedAt=new Date().toISOString(),controlToken=randomBytes(32).toString('hex');
  const gateway=createPublicGateway({upstream,getPublicUrl:()=>currentUrl});
  await new Promise((resolve,reject)=>{gateway.once('error',reject);gateway.listen(0,'127.0.0.1',resolve);});
  const gatewayPort=gateway.address().port;
  let record;
  async function stop(reason='stopped'){
    if(stopping)return;stopping=true;clearInterval(monitor);
    currentUrl='';if(child&&!child.killed)child.kill();
    gateway.closeAllConnections();await new Promise(done=>gateway.close(done));
    await writeFile(stateFile,JSON.stringify({...record,url:'',status:reason,stoppedAt:new Date().toISOString()},null,2)).catch(()=>console.error('无法更新公网入口停止状态。'));
    control.closeAllConnections();control.close();
    setTimeout(()=>process.exit(reason==='stopped'?0:1),100).unref();
  }
  const control=http.createServer((req,res)=>{
    const supplied=Buffer.from(String(req.headers.authorization||'')),wanted=Buffer.from('Bearer '+controlToken);
    if(supplied.length!==wanted.length||!timingSafeEqual(supplied,wanted)){res.writeHead(403);return res.end();}
    res.setHeader('Content-Type','application/json');res.setHeader('Cache-Control','no-store');
    if(req.method==='POST'&&req.url==='/stop'){res.end(JSON.stringify({stopped:true}));void stop();return;}
    if(req.method==='GET'&&req.url==='/status')return res.end(JSON.stringify({running:!stopping,connected,url:currentUrl,startedAt}));
    res.writeHead(404);res.end();
  });
  await new Promise((resolve,reject)=>{control.once('error',reject);control.listen(0,'127.0.0.1',resolve);});
  record={runnerPid:process.pid,controlPort:control.address().port,controlToken,gatewayPort,startedAt,status:'starting',url:''};
  await writeFile(stateFile,JSON.stringify(record,null,2));
  child=spawn(binary,['tunnel','--no-autoupdate','--protocol','http2','--url',`http://127.0.0.1:${gatewayPort}`,'--metrics','127.0.0.1:0'],{cwd:root,windowsHide:true,stdio:['ignore','pipe','pipe']});
  let buffered='';
  const consume=chunk=>{
    buffered=(buffered+chunk.toString()).slice(-12000);
    const lines=buffered.split(String.fromCharCode(10));buffered=lines.pop()||'';
    for(const line of lines){
    const match=line.match(new RegExp('https://[a-z0-9-]+[.]trycloudflare[.]com','i'));
    if(match&&!currentUrl&&!stopping){
      currentUrl=new URL(match[0]).origin;record={...record,tunnelPid:child.pid,url:currentUrl,status:'connecting'};
      void writeFile(stateFile,JSON.stringify(record,null,2)).catch(()=>console.error('无法保存临时网址状态。'));console.log('Cloudflare 临时网址已生成：'+currentUrl);
    }
    if(/Registered tunnel connection/.test(line)&&!stopping){connected=true;record={...record,status:'connected'};void writeFile(stateFile,JSON.stringify(record,null,2)).catch(()=>{});console.log('Cloudflare 隧道连接成功。');}
    if(/failed to request quick Tunnel|Error unmarshaling QuickTunnel|failed to connect|Unable to establish connection|failed to serve tunnel/i.test(line)){connected=false;console.error('Cloudflare 连接暂不可用，正在等待连接器恢复。');}
    }
  };
  child.stdout.on('data',consume);child.stderr.on('data',consume);
  child.on('error',()=>{console.error('无法运行 Cloudflare 连接器。');void stop('connector-error');});
  child.on('exit',()=>{if(!stopping){console.error('Cloudflare 连接器已经退出，公网入口已关闭。');void stop('connector-exited');}});
  let misses=0;
  monitor=setInterval(async()=>{try{await checkUpstream();misses=0;}catch{if(++misses>=3){console.error('本机账本服务不可用，公网入口已关闭。');void stop('upstream-unavailable');}}},15000);
  for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>void stop());
}
try{
  if(mode==='--run')await run();
  else if(mode==='stop'){
    const result=await controlRequest(await readState(),'/stop');console.log(result?'公网入口已关闭，本机账本仍可使用。':'没有正在运行的公网入口。');
  }else if(mode==='status'){
    const current=await controlRequest(await readState());if(current?.url&&current.connected)show(current);else console.log(current?.running?'正在连接 Cloudflare，网址尚未确认可用。':'公网入口未运行。');
  }else if(mode==='start'){
    const release=await acquireStartLock();
    try{
    const existing=await controlRequest(await readState());
    if(existing?.url&&existing.connected)show(existing);
    else{
      await checkUpstream();await verifyBinary();
      if(!existing?.running){
        await mkdir(data,{recursive:true});const log=await open(join(data,'public-access.log'),'a');
        const child=spawn(process.execPath,[fileURLToPath(import.meta.url),'--run'],{cwd:root,detached:true,windowsHide:true,stdio:['ignore',log.fd,log.fd]});
        child.on('error',error=>console.error(error.message));child.unref();await log.close();
      }
      let current;
      for(let attempt=0;attempt<60;attempt++){await wait(1000);current=await controlRequest(await readState());if(current?.url&&current.connected)break;}
      if(!current?.url||!current.connected)throw new Error('尚未连通 Cloudflare，网址暂不可用；请查看 data/public-access.log 或稍后再试。');
      show(current);
    }
    }finally{await release();}
  }else throw new Error('仅支持 start、status、stop。');
}catch(error){console.error(error.message);process.exitCode=1;}
