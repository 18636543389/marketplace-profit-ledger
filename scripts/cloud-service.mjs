import { spawn } from 'node:child_process';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import net from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validatePublicUrl } from '../src/network.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LOOPBACK = '127.0.0.1';
const PORT = 47831;
const PUBLIC_FILE = 'public-url.json';

export function parseTunnelUrl(line) {
  for (const token of String(line).split(/[\s|"']/)) {
    if (!token.startsWith('https://')) continue;
    try {
      const url = new URL(token);
      if (url.origin === token && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?[.]trycloudflare[.]com$/.test(url.hostname)) return url.origin;
    } catch {}
  }
  return null;
}

// An allowlist prevents marketplace keys and the ledger encryption key from
// reaching the separate tunnel process, including future secret variables.
export function tunnelEnvironment(env) {
  const result = {};
  for (const name of ['PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'TZ', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'SystemRoot', 'WINDIR']) {
    if (typeof env[name] === 'string') result[name] = env[name];
  }
  return result;
}

async function assertPortAvailable() {
  await new Promise((done, reject) => {
    const probe = net.createServer();
    probe.once('error', () => reject(new Error(`端口 ${PORT} 已占用，未启动第二个账本服务。`)));
    probe.listen(PORT, LOOPBACK, () => probe.close(done));
  });
}

async function acquireLock(dataDir) {
  const path = join(dataDir, 'cloud-service.lock');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = await open(path, 'wx', 0o600);
      await handle.writeFile(String(process.pid));
      await handle.close();
      return async () => {
        if ((await readFile(path, 'utf8').catch(() => '')) === String(process.pid)) await unlink(path).catch(() => {});
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const pid = Number(await readFile(path, 'utf8').catch(() => ''));
      if (!Number.isInteger(pid) || pid <= 0) throw new Error('云服务锁内容无效，请先确认没有运行中的账本服务。');
      try { process.kill(pid, 0); } catch (check) {
        if (check.code === 'ESRCH') { await unlink(path); continue; }
        throw check;
      }
      throw new Error('云服务已在运行，未启动第二个账本服务。');
    }
  }
  throw new Error('无法取得云服务启动锁。');
}

export async function writePublicUrl(dataDir, url, now) {
  const destination = join(dataDir, PUBLIC_FILE);
  const temporary = destination + '.' + process.pid + '.tmp';
  const handle = await open(temporary, 'w', 0o600);
  try { await handle.writeFile(JSON.stringify({ url, startedAt: now().toISOString() }, null, 2) + '\n'); } finally { await handle.close(); }
  await rename(temporary, destination);
}

async function health() {
  try {
    const response = await fetch(`http://${LOOPBACK}:${PORT}/api/health`, { signal: AbortSignal.timeout(1500) });
    const data = await response.json();
    return response.ok && data.app === 'ozon-local-ledger' && data.authentication === true;
  } catch { return false; }
}

export async function runCloudService(options = {}) {
  const env = options.env || process.env;
  const spawnChild = options.spawn || spawn;
  const logger = options.log || (message => console.log(message));
  const signalSource = options.signalSource || process;
  const dataDir = resolve(env.OZON_DATA_DIR || join(root, 'data'));
  const accessMode = env.OZON_ACCESS_MODE || 'tunnel';
  if (!['tunnel', 'direct'].includes(accessMode)) throw new Error('OZON_ACCESS_MODE 必须为 tunnel 或 direct。');
  const direct = accessMode === 'direct';
  const directUrl = direct ? validatePublicUrl(env.OZON_PUBLIC_URL || '', { allowPublicHttp: true }) : null;
  if (direct && !directUrl) throw new Error('直连模式必须设置 OZON_PUBLIC_URL 为实际访问的 HTTP(S) 根地址。');
  const binary = env.OZON_CLOUDFLARED_BIN;
  if (!direct && !binary) throw new Error('请设置 OZON_CLOUDFLARED_BIN，指向已验证的官方 cloudflared 程序。');
  const timeoutMs = Math.min(60000, Math.max(1, options.timeoutMs ?? 55000));
  const graceMs = Math.min(840000, Math.max(1, options.shutdownGraceMs ?? 840000));
  await (options.ensureDirectory || (dir => mkdir(dir, { recursive: true, mode: 0o700 })))(dataDir);
  const unlock = await (options.acquireLock || acquireLock)(dataDir);
  try { await (options.assertPortAvailable || assertPortAvailable)(); } catch (error) { await unlock(); throw error; }

  return new Promise(resolveDone => {
    let tunnel, server, origin, stopping = false, completed = false, statusCode = 0;
    let deadline, checkTimer, killTimer, finalTimer, healthBusy = false, publishing = null;
    const children = new Set();
    const exited = new Set();
    const clearPublic = options.clearPublic || (() => unlink(join(dataDir, PUBLIC_FILE)).catch(error => { if (error.code !== 'ENOENT') throw error; }));
    const checkHealth = options.health || health;
    const publish = options.publish || ((url) => writePublicUrl(dataDir, url, options.now || (() => new Date())));
    const finish = async () => {
      if (completed) return;
      completed = true;
      clearTimeout(deadline); clearTimeout(checkTimer); clearTimeout(killTimer); clearTimeout(finalTimer);
      signalSource.removeListener('SIGTERM', stopSignal); signalSource.removeListener('SIGINT', stopSignal);
      try { await publishing; } catch {}
      try { await clearPublic(); } catch { logger('无法清除访问网址文件；该网址不可视为服务可用状态。'); }
      try { await unlock(); } catch { logger('无法移除云服务锁。'); }
      resolveDone(statusCode);
    };
    const stop = (code, message) => {
      if (stopping) return;
      stopping = true; statusCode = code;
      clearTimeout(deadline); clearTimeout(checkTimer);
      if (message) logger(message);
      for (const child of children) if (!exited.has(child)) { try { child.kill('SIGTERM'); } catch {} }
      if ([...children].every(child => exited.has(child))) { void finish(); return; }
      // Allow SQLite and in-flight API writes to finish before the systemd stop
      // deadline. KillMode=control-group is still required on the service unit.
      killTimer = setTimeout(() => {
        for (const child of children) if (!exited.has(child)) { try { child.kill('SIGKILL'); } catch {} }
        finalTimer = setTimeout(() => void finish(), 2000);
      }, graceMs);
    };
    function stopSignal() { stop(0, direct ? '正在停止云端账本。' : '正在停止云端账本与临时 HTTPS 通道。'); }
    const observe = (child, name) => {
      children.add(child);
      child.once('error', () => { exited.add(child); stop(1, `${name} 启动失败，请检查程序路径和服务日志。`); if (stopping && [...children].every(item => exited.has(item))) void finish(); });
      child.once('exit', () => {
        exited.add(child);
        if (!stopping) stop(1, `${name} 已退出，停止配套进程并等待服务管理器重新启动。`);
        if (stopping && [...children].every(item => exited.has(item))) void finish();
      });
      return child;
    };
    const checkReady = async () => {
      if (stopping || healthBusy) return;
      healthBusy = true;
      let ready = false;
      try { ready = await checkHealth(); } catch {}
      healthBusy = false;
      if (stopping) return;
      if (!ready) { checkTimer = setTimeout(() => void checkReady(), 250); return; }
      try {
        publishing = Promise.resolve().then(() => publish(origin));
        await publishing;
        if (stopping) return;
        clearTimeout(deadline);
        logger(`云端账本已就绪（需要登录）：${origin}`);
      } catch { stop(1, '无法保存访问网址，正在停止服务。'); }
    };
    const startServer = url => {
      if (origin || stopping) return;
      origin = url;
      try {
        server = observe(spawnChild(process.execPath, [join(root, 'src/server.mjs')], {
          cwd: root, windowsHide: true, stdio: ['ignore', 'inherit', 'inherit'],
          env: { ...env, OZON_PORT: String(PORT), OZON_HOST: LOOPBACK, OZON_DATA_DIR: dataDir, OZON_PUBLIC_URL: origin },
        }), '账本服务');
        void checkReady();
      } catch { stop(1, '无法启动账本服务。'); }
    };
    const readTunnel = stream => {
      let buffer = '';
      stream?.setEncoding?.('utf8');
      stream?.on('data', chunk => {
        buffer = (buffer + String(chunk)).slice(-32768);
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() || '';
        for (const line of lines) { const url = parseTunnelUrl(line); if (url) startServer(url); }
      });
      stream?.on('end', () => { const url = parseTunnelUrl(buffer); if (url) startServer(url); });
    };
    signalSource.on('SIGTERM', stopSignal); signalSource.on('SIGINT', stopSignal);
    deadline = setTimeout(() => stop(1, direct ? '账本监听启动超时，等待服务管理器重试。' : '临时 HTTPS 或账本监听启动超时，等待服务管理器重试。'), timeoutMs);
    if (direct) { startServer(directUrl); return; }
    try {
      tunnel = observe(spawnChild(binary, ['tunnel', '--no-autoupdate', '--protocol', 'http2', '--url', `http://${LOOPBACK}:${PORT}`], {
        cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: tunnelEnvironment(env),
      }), 'Cloudflare 通道');
      readTunnel(tunnel.stdout); readTunnel(tunnel.stderr);
    } catch { stop(1, '无法启动 Cloudflare 通道。'); }
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCloudService().then(code => { process.exitCode = code; }).catch(error => { console.error('云服务启动失败：' + error.message); process.exitCode = 1; });
}
