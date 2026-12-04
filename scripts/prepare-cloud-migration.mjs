import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync, chmodSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { protectKey, unprotectKey } from '../src/credentials.mjs';

const TABLES = {
  auth: ['users', 'sessions', 'invitations', 'auth_attempts'],
  shops: ['shops', 'preferences'],
  ledger: ['settings', 'entries', 'costs', 'raw_sync', 'order_meta', 'order_sync', 'pricing_plans'],
};
const fail = (message, code = 'MIGRATION_FAILED') => Object.assign(new Error(message), { code });
const ident = name => '"' + name.replaceAll('"', '""') + '"';
const within = (parent, child) => { const diff = relative(parent, child); return diff === '' || (!isAbsolute(diff) && diff !== '..' && !diff.startsWith('..' + sep)); };

function plainDirectory(path, label) {
  const info = lstatSync(path);
  if (!info.isDirectory() || info.isSymbolicLink()) throw fail(label + '必须是真实目录，不能是链接。', 'INVALID_PATH');
  return realpathSync(path);
}
function linuxPath(value, label) {
  if (typeof value !== 'string' || !/^\/[A-Za-z0-9_./-]+$/.test(value) || value.split('/').includes('..')) throw fail(label + '必须是无空白字符的 Linux 绝对路径。', 'INVALID_PATH');
  const normalized = posix.normalize(value);
  if (normalized === '/') throw fail(label + '不能是根目录。', 'INVALID_PATH');
  return normalized.replace(/\/$/, '');
}
function filePath(root, name) {
  const path = join(root, ...name.split('/'));
  if (!within(root, path)) throw fail('数据库路径越界。', 'INVALID_PATH');
  if (!existsSync(path)) throw fail('缺少必要数据库：' + name, 'MISSING_DATABASE');
  const info = lstatSync(path);
  if (!info.isFile() || info.isSymbolicLink() || !within(root, realpathSync(path))) throw fail('数据库必须是目录内的普通文件：' + name, 'INVALID_PATH');
  return path;
}
function openReadOnly(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  db.exec('PRAGMA busy_timeout=1000');
  return db;
}
function schemaTables(db) {
  return db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row => row.name);
}
function verifyDatabase(db, kind, name) {
  const tables = schemaTables(db);
  if (TABLES[kind].some(table => !tables.includes(table))) throw fail('数据库结构不完整：' + name, 'INVALID_SCHEMA');
  const integrity = db.prepare('PRAGMA integrity_check').all();
  if (integrity.length !== 1 || Object.values(integrity[0])[0] !== 'ok') throw fail('数据库完整性检查失败：' + name, 'INTEGRITY_FAILED');
  if (db.prepare('PRAGMA foreign_key_check').all().length) throw fail('数据库关联检查失败：' + name, 'INTEGRITY_FAILED');
  return Object.fromEntries(tables.map(table => [table, db.prepare('SELECT COUNT(*) AS n FROM ' + ident(table)).get().n]));
}
async function digestFile(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}
async function sourceFingerprint(path) {
  const parts = {};
  // WAL contains committed rows that must be included. SHM only carries locks.
  for (const suffix of ['', '-wal', '-journal']) {
    const file = path + suffix;
    if (!existsSync(file)) { parts[suffix] = null; continue; }
    const info = lstatSync(file);
    if (!info.isFile() || info.isSymbolicLink()) throw fail('源数据库附属文件不是普通文件。', 'INVALID_PATH');
    const before = statSync(file), digest = await digestFile(file), after = statSync(file);
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) throw fail('源数据库仍在变化，请先停止本地服务。', 'SOURCE_CHANGED');
    // SQLite may create an empty WAL on a read-only open; it has no data changes.
    if (suffix && after.size === 0) { parts[suffix] = null; continue; }
    parts[suffix] = { bytes: after.size, digest };
  }
  return JSON.stringify(parts);
}
function inspectOwnership(auth, registry) {
  const users = auth.prepare('SELECT id,role,parent_id,password_hash FROM users').all();
  const people = new Map(users.map(user => [user.id, user]));
  if (!users.length) throw fail('源库没有已注册账号，请先完成本地账号设置。', 'INVALID_OWNERSHIP');
  for (const user of users) {
    if (typeof user.password_hash !== 'string' || !user.password_hash || !['parent', 'child'].includes(user.role) || (user.role === 'parent' ? user.parent_id != null : people.get(user.parent_id)?.role !== 'parent')) throw fail('账号归属或密码记录不完整，已停止迁移。', 'INVALID_OWNERSHIP');
  }
  if (!registry.prepare('PRAGMA table_info(shops)').all().some(column => column.name === 'owner_id')) throw fail('店铺数据库缺少账号归属字段。', 'INVALID_OWNERSHIP');
  const shops = registry.prepare('SELECT id,owner_id FROM shops ORDER BY id').all();
  if (!shops.length || shops.some(shop => !people.has(shop.owner_id))) throw fail('存在未归属已注册账号的店铺，已停止迁移。', 'INVALID_OWNERSHIP');
  for (const shop of shops) if (typeof shop.id !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(shop.id) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(shop.id)) throw fail('店铺目录标识无效。', 'INVALID_PATH');
  return { shops, accounts: { parents: users.filter(user => user.role === 'parent').length, children: users.filter(user => user.role === 'child').length } };
}
function discoverDatabases(source) {
  const authPath = filePath(source, 'auth.sqlite'), shopsPath = filePath(source, 'shops.sqlite');
  const auth = openReadOnly(authPath);
  let registry;
  try {
    registry = openReadOnly(shopsPath);
    verifyDatabase(auth, 'auth', 'auth.sqlite');
    verifyDatabase(registry, 'shops', 'shops.sqlite');
    const ownership = inspectOwnership(auth, registry);
    const files = [{ path: 'auth.sqlite', kind: 'auth' }, { path: 'shops.sqlite', kind: 'shops' }];
    if (existsSync(join(source, 'ledger.sqlite')) || ownership.shops.some(shop => shop.id === 'default')) files.push({ path: 'ledger.sqlite', kind: 'ledger' });
    const childShops = ownership.shops.filter(shop => shop.id !== 'default');
    if (childShops.length) plainDirectory(join(source, 'shops'), '源店铺目录');
    for (const shop of childShops) {
      plainDirectory(join(source, 'shops', shop.id), '源店铺子目录');
      files.push({ path: 'shops/' + shop.id + '/ledger.sqlite', kind: 'ledger' });
    }
    // Only registered shops are copied; unrelated fixtures and deleted shops are excluded.
    for (const entry of files) entry.sourcePath = filePath(source, entry.path);
    return { files, accounts: ownership.accounts, shops: ownership.shops.length };
  } finally { registry?.close(); auth.close(); }
}
async function rewriteCredentials(db, path, key, protect, unprotect) {
  const row = db.prepare('SELECT value FROM settings WHERE key=?').get('encryptedApiKey');
  if (!row) return 0;
  let saved;
  try { saved = JSON.parse(row.value); } catch { throw fail('已保存凭据格式无效：' + path, 'CREDENTIAL_MIGRATION_FAILED'); }
  if (saved === null || saved === '') return 0;
  if (typeof saved !== 'string') throw fail('已保存凭据格式无效：' + path, 'CREDENTIAL_MIGRATION_FAILED');
  // Only the snapshot is changed. DPAPI runs in the original Windows account.
  let plaintext;
  try {
    plaintext = await unprotect(saved);
    if (typeof plaintext !== 'string' || !plaintext) throw new Error('empty');
    const options = { platform: 'linux', encryptionKey: key };
    const encrypted = await protect(plaintext, options);
    if (typeof encrypted !== 'string' || !encrypted.startsWith('aesgcm:v1:') || await unprotectKey(encrypted, options) !== plaintext) throw new Error('roundtrip');
    db.prepare('UPDATE settings SET value=? WHERE key=?').run(JSON.stringify(encrypted), 'encryptedApiKey');
    return 1;
  } catch {
    // Third-party or injected errors may contain plaintext. Never forward them.
    throw fail('凭据迁移失败：' + path + '。请使用原 Windows 账号，或恢复源服务器的加密密钥后重试。', 'CREDENTIAL_MIGRATION_FAILED');
  } finally { plaintext = undefined; saved = undefined; }
}

/** Offline only. Stop every process that can write sourceDir before calling.
 * The returned value and manifest never contain credentials or encryption keys. */
export async function prepareCloudMigration({ sourceDir, targetDir, sourceStopped = false, serverDataDir = '/var/lib/ozon-ledger', serverAppDir = '/opt/ozon-ledger', clearSessions = true, protect = protectKey, unprotect = unprotectKey } = {}) {
  if (sourceStopped !== true) throw fail('必须先停止本地服务，并显式确认 sourceStopped / --source-stopped。', 'SOURCE_NOT_STOPPED');
  if (typeof sourceDir !== 'string' || !sourceDir || typeof targetDir !== 'string' || !targetDir) throw fail('必须指定源数据目录和空的目标目录。', 'INVALID_PATH');
  if (typeof clearSessions !== 'boolean' || typeof protect !== 'function' || typeof unprotect !== 'function') throw fail('迁移参数无效。', 'INVALID_OPTIONS');
  serverDataDir = linuxPath(serverDataDir, '云端数据路径'); serverAppDir = linuxPath(serverAppDir, '云端程序路径');
  let source;
  try { source = plainDirectory(resolve(sourceDir), '源数据目录'); } catch (error) { if (error.code === 'INVALID_PATH') throw error; throw fail('源数据目录不存在或无法读取。', 'INVALID_PATH'); }
  const requestedTarget = resolve(targetDir);
  if (!existsSync(dirname(requestedTarget))) throw fail('目标目录的父目录必须已存在。', 'INVALID_PATH');
  const parent = realpathSync(dirname(requestedTarget)), target = join(parent, basename(requestedTarget));
  if (within(source, target) || within(target, source)) throw fail('源和目标目录必须互不包含。', 'INVALID_PATH');
  if (existsSync(target)) {
    plainDirectory(target, '目标目录');
    if (readdirSync(target).length) throw fail('目标目录非空，拒绝覆盖已有文件。', 'TARGET_NOT_EMPTY');
  }
  const discovered = discoverDatabases(source), before = new Map();
  for (const file of discovered.files) before.set(file.path, await sourceFingerprint(file.sourcePath));
  const stage = mkdtempSync(join(parent, '.' + basename(target) + '.migration-'));
  chmodSync(stage, 0o700);
  const material = randomBytes(32);
  let key = material.toString('base64');
  try {
    const data = join(stage, 'data'); mkdirSync(data, { mode: 0o700 });
    const databases = [];
    for (const file of discovered.files) {
      const destination = join(data, ...file.path.split('/'));
      mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
      const sourceDb = openReadOnly(file.sourcePath);
      let sourceCounts;
      try {
        sourceCounts = verifyDatabase(sourceDb, file.kind, file.path);
        sourceDb.prepare('VACUUM INTO ?').run(destination);
      } finally { sourceDb.close(); }
      chmodSync(destination, 0o600);
      const copy = new DatabaseSync(destination);
      let targetCounts, credentialsReencrypted = 0, sessionsCleared = 0, attemptsCleared = 0;
      try {
        copy.exec('PRAGMA journal_mode=DELETE; PRAGMA secure_delete=ON');
        if (file.kind === 'auth' && clearSessions) {
          copy.exec('BEGIN IMMEDIATE');
          try {
            sessionsCleared = Number(copy.prepare('DELETE FROM sessions').run().changes);
            if(Object.hasOwn(sourceCounts,'admin_sessions'))sessionsCleared += Number(copy.prepare('DELETE FROM admin_sessions').run().changes);
            attemptsCleared = Number(copy.prepare('DELETE FROM auth_attempts').run().changes);
            copy.exec('COMMIT');
          } catch (error) { copy.exec('ROLLBACK'); throw error; }
        }
        if (file.kind === 'ledger') credentialsReencrypted = await rewriteCredentials(copy, file.path, key, protect, unprotect);
        // Compact after clearing old sessions and replacing machine-bound ciphertext.
        copy.exec('VACUUM');
        targetCounts = verifyDatabase(copy, file.kind, file.path);
        for (const [table, count] of Object.entries(sourceCounts)) {
          if (file.kind === 'auth' && clearSessions && ['sessions', 'admin_sessions', 'auth_attempts'].includes(table)) {
            if (targetCounts[table] !== 0) throw fail('旧会话未完全清除。', 'VALIDATION_FAILED');
          } else if (targetCounts[table] !== count) throw fail('迁移前后记录数量不一致：' + file.path, 'VALIDATION_FAILED');
        }
      } finally { copy.close(); }
      databases.push({ path: 'data/' + file.path, bytes: statSync(destination).size, sha256: await digestFile(destination), integrity: 'ok', foreignKeys: 'ok', sourceCounts, targetCounts, credentialsReencrypted, sessionsCleared, attemptsCleared });
    }
    for (const file of discovered.files) if (before.get(file.path) !== await sourceFingerprint(file.sourcePath)) throw fail('迁移期间源数据发生变化，请停止全部本地服务后重试。', 'SOURCE_CHANGED');
    const copiedAuth = openReadOnly(join(data, 'auth.sqlite')), copiedShops = openReadOnly(join(data, 'shops.sqlite'));
    try { inspectOwnership(copiedAuth, copiedShops); } finally { copiedShops.close(); copiedAuth.close(); }
    const manifest = { format: 'ozon-ledger-cloud-migration', version: 1, complete: true, createdAt: new Date().toISOString(), sourceStoppedConfirmed: true, clearSessions, accounts: discovered.accounts, shopCount: discovered.shops, credentialsReencrypted: databases.reduce((n, file) => n + file.credentialsReencrypted, 0), server: { appDir: serverAppDir, dataDir: serverDataDir, automaticSync: false, host: '127.0.0.1', port: 47831 }, databases };
    const env = ['# Keep this file private. On Linux: chmod 600 ledger.env.', 'OZON_DATA_DIR=' + serverDataDir, 'OZON_HOST=127.0.0.1', 'OZON_PORT=47831', 'OZON_PUBLIC_URL=', 'OZON_ALLOW_REGISTRATION=false', 'OZON_AUTO_SYNC=false', 'OZON_ENCRYPTION_KEY=' + key, ''].join('\n');
    writeFileSync(join(stage, 'ledger.env'), env, { flag: 'wx', mode: 0o600 });
    writeFileSync(join(stage, 'migration-manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    for (const name of ['ledger.env', 'migration-manifest.json']) chmodSync(join(stage, name), 0o600);
    // Publish one complete directory only. Never merge into an existing package.
    if (existsSync(target)) {
      plainDirectory(target, '目标目录');
      if (readdirSync(target).length) throw fail('目标目录在迁移期间被其他程序修改，拒绝覆盖。', 'TARGET_NOT_EMPTY');
      rmdirSync(target);
    }
    renameSync(stage, target);
    return { targetDir: target, manifestPath: join(target, 'migration-manifest.json'), envPath: join(target, 'ledger.env'), manifest };
  } catch (error) {
    if (['SOURCE_CHANGED', 'TARGET_NOT_EMPTY', 'INTEGRITY_FAILED', 'INVALID_SCHEMA', 'INVALID_PATH', 'INVALID_OWNERSHIP', 'CREDENTIAL_MIGRATION_FAILED', 'VALIDATION_FAILED'].includes(error.code)) throw error;
    throw fail('迁移失败，源数据未修改；请检查磁盘空间、目录权限及数据库是否已停止写入。');
  } finally {
    material.fill(0); key = undefined;
    // Remove only this run's verified unique staging path, never the target.
    if (within(parent, stage) && dirname(stage) === parent) rmSync(stage, { recursive: true, force: true });
  }
}

export function parseMigrationArguments(args) {
  const options = {}, seen = new Set();
  const values = { '--source': 'sourceDir', '--target': 'targetDir', '--server-data-dir': 'serverDataDir', '--server-app-dir': 'serverAppDir' };
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (seen.has(flag)) throw fail('命令参数重复。', 'INVALID_OPTIONS'); seen.add(flag);
    if (Object.hasOwn(values, flag)) {
      if (!args[i + 1] || args[i + 1].startsWith('--')) throw fail('命令参数缺少值。', 'INVALID_OPTIONS');
      options[values[flag]] = args[++i];
    } else if (flag === '--source-stopped') options.sourceStopped = true;
    else if (flag === '--keep-sessions') options.clearSessions = false;
    else if (flag === '--help') options.help = true;
    else throw fail('存在不支持的命令参数。', 'INVALID_OPTIONS');
  }
  return options;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = parseMigrationArguments(process.argv.slice(2));
    if (options.help) {
      console.log('停机迁移：node scripts/prepare-cloud-migration.mjs --source <本地数据目录> --target <空的迁移目录> --source-stopped [--server-data-dir /var/lib/ozon-ledger] [--server-app-dir /opt/ozon-ledger] [--keep-sessions]\n必须先停止全部本地服务；Windows DPAPI 凭据须由原 Windows 用户执行。默认清除副本登录会话和限流记录，保留账号、邀请及店铺归属。只输出数据库、私密 ledger.env 和计数/校验 manifest；不复制程序文件、日志、公网临时令牌或测试库。Linux 部署时再次设置 ledger.env 权限为 600。');
    } else {
      const result = await prepareCloudMigration(options);
      console.log(JSON.stringify({ ok: true, targetDir: result.targetDir, databaseCount: result.manifest.databases.length, accounts: result.manifest.accounts, shopCount: result.manifest.shopCount, credentialsReencrypted: result.manifest.credentialsReencrypted, sessionsCleared: result.manifest.databases.reduce((n, file) => n + file.sessionsCleared, 0), manifestPath: result.manifestPath, automaticSync: false }, null, 2));
    }
  } catch (error) {
    console.error(error.message); process.exitCode = 1;
  }
}
