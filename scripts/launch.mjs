import { spawn } from 'node:child_process';
import { mkdirSync, openSync, closeSync } from 'node:fs';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lanAddresses } from '../src/network.mjs';

const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const address='http://127.0.0.1:47831';
const requestedLan=process.argv.slice(2).includes('--lan');
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function health(){
  try {
    const response=await fetch(address+'/api/health',{signal:AbortSignal.timeout(1500)});
    const data=await response.json();
    return {reachable:true,ok:response.ok,...data};
  } catch { return null; }
}
function validateService(data){
  if(!data?.ok||data.app!=='ozon-local-ledger')throw new Error('端口 47831 已被其他服务占用，未启动或停止任何进程。');
  if(data.authentication!==true||Number(String(data.version).split('.')[0])<3||typeof data.lanEnabled!=='boolean')throw new Error('旧版本账本仍在运行，尚未启用账号登录。请先结束旧账本服务，再重新启动；启动器不会自动中断同步。');
  if(requestedLan&&!data.lanEnabled)throw new Error('账本当前仅允许本机访问。请先结束现有账本服务，再运行「启动局域网.cmd」；启动器不会自动中断同步。');
  return data;
}
function showAddresses(data){
  console.log('电商账本（需要登录）：'+address);
  if(data.lanEnabled){
    console.log('当前服务模式：同一局域网可访问。');
    const addresses=lanAddresses();
    for(const host of addresses)console.log('其他电脑访问：http://'+host+':47831');
    if(!addresses.length)console.log('尚未找到专用局域网 IPv4 地址。连接受信任的网络后再使用。');
    console.log('首次父账号请在本机网页注册。邀请链接使用配置的局域网网址。');
    console.log('请仅在可信专用网络允许防火墙访问，无需开放公网端口。');
    if(!requestedLan)console.log('当前已运行的是局域网模式；本次只打开网页，没有切换服务模式。');
  }else console.log('当前服务模式：仅本机访问。');
}
function openBrowser(){
  const child=spawn('rundll32.exe',['url.dll,FileProtocolHandler',address],{detached:true,windowsHide:true,stdio:'ignore'});
  child.on('error',()=>console.log('请在浏览器打开 '+address));
  child.unref();
}
try {
  if(Number(process.versions.node.split('.')[0])<24)throw new Error('需要 Node.js 24 或更新版本。');
  if(process.argv.slice(2).some(arg=>arg!=='--lan'))throw new Error('启动参数无效。局域网模式请使用 --lan。');
  let current=await health();
  if(current)validateService(current);
  else{
    const data=process.env.OZON_DATA_DIR?resolve(process.env.OZON_DATA_DIR):join(root,'data');mkdirSync(data,{recursive:true});
    const output=openSync(join(data,'server.log'),'a'),errors=openSync(join(data,'server-error.log'),'a');
    const child=spawn(process.execPath,[join(root,'src/server.mjs')],{cwd:root,detached:true,windowsHide:true,stdio:['ignore',output,errors],env:{...process.env,OZON_PORT:'47831',OZON_HOST:requestedLan?'0.0.0.0':'127.0.0.1',OZON_DATA_DIR:data}});
    let launchError=null;child.on('error',error=>{launchError=error;});child.unref();closeSync(output);closeSync(errors);
    let ready=false;
    for(let i=0;i<30;i++){if(launchError)throw launchError;await delay(500);current=await health();if(current){validateService(current);ready=true;break;}}
    if(!ready)throw new Error('启动未成功，请查看数据目录中的 server-error.log。');
  }
  showAddresses(current);openBrowser();
}catch(error){console.error(error.message);process.exitCode=1;}
