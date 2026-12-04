import {connect as connectTls} from 'node:tls';
import {randomUUID} from 'node:crypto';

const hosts=new Map([['qq.com','smtp.qq.com'],['163.com','smtp.163.com'],['126.com','smtp.126.com']]);
const invalid=message=>Object.assign(new Error(message),{status:400});
const failure=(message,{retry=false,unknown=false}={})=>Object.assign(new Error(message),{status:502,deliveryError:true,retry,unknown});

export function validateDailyRecipient(address){
  if(typeof address!=='string'||/[\x00-\x1f\x7f]/.test(address))throw invalid('请输入一个有效的收件邮箱。');
  const value=address.trim();
  const match=/^([a-z0-9!#$%&'*+\-/=?^_`{|}~.]{1,64})@([a-z0-9.-]+)$/i.exec(value);
  const domain=match?.[2].toLowerCase()??'';
  if(!match||value.length>254||match[1].startsWith('.')||match[1].endsWith('.')||match[1].includes('..')||
      !/\.[a-z][a-z0-9-]*$/.test(domain)||!domain.split('.').every(label=>/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)))
    throw invalid('请输入一个有效的收件邮箱。');
  return match[1]+'@'+domain;
}

export function validateDailyMailbox(address){
  return validateDailyRecipient(address).toLowerCase();
}

function mailBody(mailbox,recipientEmail,subject,content){
  if(typeof subject!=='string'||!subject.trim()||/[\x00-\x1f\x7f]/.test(subject)||Buffer.byteLength(subject)>512)
    throw invalid('日报邮件标题无效。');
  if(typeof content!=='string'||!content.trim()||Buffer.byteLength(content)>262144)throw invalid('日报邮件正文无效。');
  // RFC 2047 encoded words have a 75-character limit. Fold between code points.
  const words=[];
  let block='';
  for(const ch of subject){
    if(Buffer.byteLength(block+ch)>42){words.push(block);block='';}
    block+=ch;
  }
  words.push(block);
  const title=words.map(word=>'=?UTF-8?B?'+Buffer.from(word).toString('base64')+'?=').join('\r\n ');
  const body=Buffer.from(content.replace(/\r\n|\r|\n/g,'\r\n')).toString('base64').match(/.{1,76}/g).join('\r\n');
  return ['From: <'+mailbox+'>','To: <'+recipientEmail+'>','Date: '+new Date().toUTCString(),
    'Message-ID: <'+randomUUID()+'@'+mailbox.split('@')[1]+'>','Subject: '+title,'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8','Content-Transfer-Encoding: base64','',body,'.',''].join('\r\n');
}

// Yield complete replies even when TCP fragments a line or an EHLO response spans chunks.
async function* smtpReplies(socket){
  let buffer='',code=null,lines=[],size=0;
  for await(const chunk of socket){
    buffer+=chunk.toString('latin1');
    let end;
    while((end=buffer.indexOf('\r\n'))>=0){
      const line=buffer.slice(0,end);
      buffer=buffer.slice(end+2);
      size+=line.length+2;
      const part=/^([2-5]\d{2})(?:([ -])(.*))?$/.exec(line);
      if(!part||line.length>1024||size>16384||(code!==null&&code!==Number(part[1])))throw new Error('SMTP response');
      code=Number(part[1]);
      lines.push(part[3]||'');
      if(part[2]!=='-'){
        yield {code,lines};
        code=null;lines=[];size=0;
      }
    }
    if(buffer.length>1024)throw new Error('SMTP line');
  }
}

export async function sendDailyEmail({mailbox,recipientEmail,secret,subject,content},{connect=connectTls,timeoutMs=15000,deadlineMs=60000}={}){
  const address=validateDailyMailbox(mailbox);
  const recipient=recipientEmail===undefined?address:validateDailyRecipient(recipientEmail);
  if(typeof secret!=='string'||!/^[\x21-\x7e]{1,256}$/.test(secret))throw invalid('请填写邮箱 SMTP 授权码。');
  const body=mailBody(address,recipient,subject,content);
  const host=hosts.get(address.split('@')[1])??'smtp.exmail.qq.com';
  let submitted=false,socket,deadline;
  try{
    socket=connect({host,port:465,servername:host,rejectUnauthorized:true,minVersion:'TLSv1.2'});
    socket.setTimeout(timeoutMs,()=>socket.destroy(new Error('SMTP timeout')));
    deadline=setTimeout(()=>socket.destroy(new Error('SMTP deadline')),deadlineMs);
    const replies=smtpReplies(socket);
    async function expect(command,acceptable){
      if(command!==null)socket.write(command+'\r\n');
      const {value}=await replies.next();
      if(!value)throw new Error('SMTP closed');
      if(!acceptable.includes(value.code)){
        if(value.code<400)throw new Error('SMTP unexpected reply');
        const auth=[530,534,535,538].includes(value.code);
        throw failure(auth?'邮箱认证失败，请核对 SMTP 服务和邮箱授权码。':'邮箱服务器拒绝本次发送（SMTP '+value.code+'）。',{retry:value.code<500});
      }
      return value.lines;
    }
    await expect(null,[220]);
    const features=await expect('EHLO [127.0.0.1]',[250]);
    const methods=features.filter(line=>/^AUTH[ =]/i.test(line)).flatMap(line=>line.slice(5).trim().toUpperCase().split(/\s+/));
    if(methods.includes('LOGIN')){
      await expect('AUTH LOGIN',[334]);
      await expect(Buffer.from(address).toString('base64'),[334]);
      await expect(Buffer.from(secret).toString('base64'),[235]);
    }else if(methods.includes('PLAIN')){
      await expect('AUTH PLAIN '+Buffer.from('\x00'+address+'\x00'+secret).toString('base64'),[235]);
    }else throw failure('邮箱服务未提供可用的 SMTP 登录方式。');
    await expect('MAIL FROM:<'+address+'>',[250]);
    await expect('RCPT TO:<'+recipient+'>',[250,251]);
    await expect('DATA',[354]);
    // A disconnect after the final dot may hide a successful delivery.
    submitted=true;
    socket.write(body);
    await expect(null,[250]);
    socket.end('QUIT\r\n');
  }catch(error){
    if(error.deliveryError)throw error;
    throw submitted?failure('未收到邮件接收回执，请先查看收件箱。',{unknown:true}):failure('暂时无法连接邮箱服务，请稍后重试。',{retry:true});
  }finally{
    clearTimeout(deadline);
    socket?.destroy();
  }
}
