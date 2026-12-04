import { spawn } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const SERVER_PREFIX = 'aesgcm:v1:';
const AAD = Buffer.from('ecommerce-ledger:platform-credential:v1');
function serverKey(options = {}) {
  const encoded = options.encryptionKey ?? process.env.OZON_ENCRYPTION_KEY;
  if (!encoded) return null;
  // Buffer.from(base64) is permissive: reject malformed or truncated configuration.
  if (typeof encoded !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(encoded)) {
    throw new Error('OZON_ENCRYPTION_KEY 必须是 32 字节随机密钥的标准 Base64 编码。');
  }
  const key = Buffer.from(encoded, 'base64');
  if (key.length !== 32 || key.toString('base64') !== encoded) throw new Error('服务器加密密钥格式无效。');
  return key;
}
export function credentialStorage(options = {}) {
  if (serverKey(options)) return 'server-encrypted';
  return (options.platform ?? process.platform) === 'win32' ? 'windows-encrypted' : 'memory';
}

// API keys travel via stdin only, never command-line arguments or browser storage.
function dpapi(input, decrypt) {
  return new Promise((resolve,reject) => {
    const script = `Add-Type -AssemblyName System.Security; $v=[Console]::In.ReadToEnd(); ` + (decrypt
      ? `$b=[Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($v),$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Text.Encoding]::UTF8.GetString($b))`
      : `$b=[Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($v),$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Convert]::ToBase64String($b))`);
    const proc = spawn('powershell.exe',['-NoLogo','-NoProfile','-NonInteractive','-Command',script],{windowsHide:true,stdio:['pipe','pipe','pipe']});
    const chunks=[];
    const timer=setTimeout(()=>{proc.kill();reject(new Error('本机密钥加密超时，请重试。'));},15000);
    proc.stdout.on('data',chunk=>chunks.push(chunk));
    proc.stderr.resume();
    proc.on('error',()=>{clearTimeout(timer);reject(new Error('无法调用 Windows 密钥保护服务。'));});
    proc.on('close',code=>{clearTimeout(timer);if(code!==0)reject(new Error('无法读取本机加密密钥，请重新保存连接。'));else resolve(Buffer.concat(chunks).toString('utf8'));});
    proc.stdin.end(input);
  });
}
export async function protectKey(value, options = {}) {
  const key = serverKey(options);
  if (key) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv, {authTagLength:16});
    cipher.setAAD(AAD);
    const ciphertext = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()]);
    return SERVER_PREFIX + [iv, cipher.getAuthTag(), ciphertext].map(bytes => bytes.toString('base64url')).join(':');
  }
  if ((options.platform ?? process.platform) !== 'win32') return null;
  return dpapi(value, false);
}
export async function unprotectKey(encrypted, options = {}) {
  if (!encrypted) return '';
  if (typeof encrypted !== 'string') throw new Error('无法读取已保存的连接密钥，请重新保存连接。');
  if (encrypted.startsWith('aesgcm:')) {
    const key = serverKey(options);
    if (!key) throw new Error('读取此连接需要原来的 OZON_ENCRYPTION_KEY，请恢复服务器加密密钥。');
    try {
      if (!encrypted.startsWith(SERVER_PREFIX)) throw new Error('version');
      const pieces = encrypted.slice(SERVER_PREFIX.length).split(':');
      if (pieces.length !== 3 || pieces.some(piece => !/^[A-Za-z0-9_-]*$/.test(piece))) throw new Error('format');
      const [iv, tag, ciphertext] = pieces.map(piece => Buffer.from(piece, 'base64url'));
      if (iv.length !== 12 || tag.length !== 16 || pieces.some((piece, index) => [iv, tag, ciphertext][index].toString('base64url') !== piece)) throw new Error('format');
      const decipher = createDecipheriv('aes-256-gcm', key, iv, {authTagLength:16});
      decipher.setAAD(AAD);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    } catch {
      throw new Error('连接密钥解密失败。请恢复原来的服务器加密密钥，或重新保存平台连接。');
    }
  }
  if ((options.platform ?? process.platform) !== 'win32') {
    throw new Error('此连接使用原 Windows 账户加密，迁移服务器后请重新填写平台密钥。');
  }
  // Old DPAPI ciphertext remains readable even after server encryption is enabled.
  return dpapi(encrypted, true);
}
