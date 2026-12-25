#!/usr/bin/env node
/**
 * 构建期随包官方双插件离线 `.tgz` 归档与 `official-catalog.json` 生成脚本。
 *
 * 特点：
 * - 先调用 `scripts/build-account-manager.mjs` 保证 `plugins/account-manager/server.js` 最新；
 * - 校验 `plugins/whistle/node_modules/whistle` 已完备（缺失直接报错提示 `npm run bootstrap:all`）；
 * - 纯 Node 确定性打包 USTAR/PAX `.tgz`（固定 mtime=0、uid=0、gid=0、排序遍历、gzip mtime=0）；
 * - 产出标准 `package/` 根目录归档与 SHA-256 目录清单至 `build/official-plugins/`；
 * - 支持 `--check` 校验产物与源 `package.json` 完全一致且摘要 100% 匹配。
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

const ROOT = path.resolve(import.meta.dirname, '..');
const OUT_DIR = path.join(ROOT, 'build', 'official-plugins');
const CATALOG_FILE = path.join(OUT_DIR, 'official-catalog.json');
const CHECK_MODE = process.argv.includes('--check');

const SKIP_BASENAMES = new Set(['.git', '.cache', '.DS_Store', '__tests__']);

function shouldSkipEntry(relPosix, baseName, options) {
  if (SKIP_BASENAMES.has(baseName)) return true;
  if (baseName.endsWith('.log') || baseName.endsWith('.tmp')) return true;
  if (baseName === 'data.db' || baseName === 'data.db-wal' || baseName === 'data.db-shm') return true;
  if (baseName === 'package-lock.json') return true;
  if (!options.includeNodeModules && (baseName === 'node_modules' || relPosix.startsWith('node_modules/'))) {
    return true;
  }
  if (!options.includeSrc && (relPosix === 'src' || relPosix.startsWith('src/'))) {
    return true;
  }
  return false;
}

function cmpPosix(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function collectEntryRecursive(pluginDir, relPosix, map, options) {
  const fullPath = path.join(pluginDir, ...relPosix.split('/'));
  const baseName = relPosix.split('/').at(-1) ?? '';
  if (shouldSkipEntry(relPosix, baseName, options)) return;
  const st = lstatSync(fullPath);
  if (st.isSymbolicLink()) {
    const linkTarget = readlinkSync(fullPath);
    if (!linkTarget || linkTarget.includes('\0') || path.isAbsolute(linkTarget)) {
      throw new Error(`拒绝打包不安全的软链: ${relPosix} -> ${linkTarget}`);
    }
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(relPosix), linkTarget));
    if (resolved.startsWith('..') || path.posix.isAbsolute(resolved)) {
      throw new Error(`拒绝打包逃逸包根目录的软链: ${relPosix} -> ${linkTarget}`);
    }
    map.set(relPosix, { type: 'symlink', fullPath, linkTarget, mode: 0o777 });
    return;
  }
  if (st.isDirectory()) {
    map.set(relPosix, { type: 'dir', fullPath, mode: 0o755 });
    const children = readdirSync(fullPath).sort(cmpPosix);
    for (const child of children) {
      collectEntryRecursive(pluginDir, `${relPosix}/${child}`, map, options);
    }
    return;
  }
  if (st.isFile()) {
    const mode = (st.mode & 0o111) !== 0 ? 0o755 : 0o644;
    map.set(relPosix, { type: 'file', fullPath, size: st.size, mode });
  }
}

function collectPackageEntries(pluginDir, pkg, options) {
  const entries = new Map();
  collectEntryRecursive(pluginDir, 'package.json', entries, options);
  const declaredFiles = Array.isArray(pkg.files) ? pkg.files : [];
  for (const item of declaredFiles) {
    if (typeof item !== 'string') continue;
    const cleaned = item.replace(/^\.\//, '').replace(/\/+$/, '');
    if (!cleaned || cleaned.includes('..') || cleaned.startsWith('/')) {
      throw new Error(`非法的 package.json#files 项: ${JSON.stringify(item)}`);
    }
    const full = path.join(pluginDir, ...cleaned.split('/'));
    if (!existsSync(full)) {
      throw new Error(`声明的打包文件不存在: ${path.relative(ROOT, full)}`);
    }
    collectEntryRecursive(pluginDir, cleaned, entries, options);
  }
  if (options.includeNodeModules) {
    const nmDir = path.join(pluginDir, 'node_modules');
    if (!existsSync(nmDir)) {
      throw new Error(`缺少 ${path.relative(ROOT, nmDir)}；请先运行 npm run bootstrap:all`);
    }
    collectEntryRecursive(pluginDir, 'node_modules', entries, options);
  }
  // 补齐隐式父目录，确保解包与顺序稳定
  for (const rel of [...entries.keys()]) {
    const parts = rel.split('/');
    for (let i = 1; i < parts.length; i += 1) {
      const parent = parts.slice(0, i).join('/');
      if (!entries.has(parent)) {
        entries.set(parent, { type: 'dir', fullPath: path.join(pluginDir, ...parts.slice(0, i)), mode: 0o755 });
      }
    }
  }
  return [...entries.entries()].sort((a, b) => cmpPosix(a[0], b[0]));
}

function writeOctal(buf, offset, length, value) {
  const oct = Math.floor(value).toString(8);
  if (oct.length > length - 1) {
    throw new Error(`tar 数值字段溢出: value=${value}, length=${length}`);
  }
  const padded = oct.padStart(length - 1, '0');
  buf.write(padded, offset, length - 1, 'ascii');
  buf[offset + length - 1] = 0;
}

function isPureAscii(str) {
  for (let i = 0; i < str.length; i += 1) {
    if (str.charCodeAt(i) > 0x7f) return false;
  }
  return true;
}

function splitUstarName(fullPath) {
  if (Buffer.byteLength(fullPath, 'utf8') <= 100 && isPureAscii(fullPath)) {
    return { name: fullPath, prefix: '' };
  }
  if (!isPureAscii(fullPath)) return null;
  let slash = fullPath.length;
  while ((slash = fullPath.lastIndexOf('/', slash - 1)) > 0) {
    const prefix = fullPath.slice(0, slash);
    const name = fullPath.slice(slash + 1);
    if (Buffer.byteLength(name, 'utf8') <= 100 && Buffer.byteLength(prefix, 'utf8') <= 155) {
      return { name, prefix };
    }
  }
  return null;
}

function formatPaxRecord(key, value) {
  const body = ` ${key}=${value}\n`;
  const bodyBytes = Buffer.byteLength(body, 'utf8');
  let total = bodyBytes + String(bodyBytes).length;
  while (String(total).length + bodyBytes !== total) {
    total = String(total).length + bodyBytes;
  }
  return Buffer.from(`${total}${body}`, 'utf8');
}

function createTarHeader({ name, prefix = '', mode, size, typeflag, linkname = '' }) {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, Math.min(100, Buffer.byteLength(name, 'utf8')), 'utf8');
  writeOctal(header, 100, 8, mode);
  writeOctal(header, 108, 8, 0); // uid
  writeOctal(header, 116, 8, 0); // gid
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, 0); // mtime = 0 (确定性构建)
  header.fill(0x20, 148, 156); // checksum placeholder
  header[156] = typeflag.charCodeAt(0);
  if (linkname) {
    header.write(linkname, 157, Math.min(100, Buffer.byteLength(linkname, 'utf8')), 'utf8');
  }
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  if (prefix) {
    header.write(prefix, 345, Math.min(155, Buffer.byteLength(prefix, 'utf8')), 'utf8');
  }
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += header[i];
  const chk = sum.toString(8).padStart(6, '0');
  header.write(chk, 148, 6, 'ascii');
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

function padBlock(buffer) {
  const rem = buffer.length % 512;
  if (rem === 0) return buffer;
  return Buffer.concat([buffer, Buffer.alloc(512 - rem, 0)]);
}

function pushTarEntry(chunks, tarPath, entry) {
  const isDir = entry.type === 'dir';
  const normalizedPath = isDir ? `${tarPath.replace(/\/+$/, '')}/` : tarPath;
  const linkTarget = entry.type === 'symlink' ? entry.linkTarget : '';
  const data = entry.type === 'file' ? readFileSync(entry.fullPath) : Buffer.alloc(0);

  const paxRecords = [];
  let ustarName = splitUstarName(normalizedPath);
  if (!ustarName) {
    paxRecords.push(formatPaxRecord('path', normalizedPath));
    ustarName = { name: path.posix.basename(tarPath).slice(0, 90) || 'entry', prefix: '' };
  }
  let ustarLink = linkTarget;
  if (linkTarget && (Buffer.byteLength(linkTarget, 'utf8') > 100 || !isPureAscii(linkTarget))) {
    paxRecords.push(formatPaxRecord('linkpath', linkTarget));
    ustarLink = linkTarget.slice(0, 90);
  }
  if (paxRecords.length > 0) {
    const paxBuf = Buffer.concat(paxRecords);
    const paxHeaderName = `PaxHeaders/${path.posix.basename(tarPath).slice(0, 80) || 'pax'}`;
    chunks.push(
      createTarHeader({
        name: paxHeaderName,
        mode: 0o644,
        size: paxBuf.length,
        typeflag: 'x',
      }),
    );
    chunks.push(padBlock(paxBuf));
  }

  const typeflag = isDir ? '5' : entry.type === 'symlink' ? '2' : '0';
  chunks.push(
    createTarHeader({
      name: ustarName.name,
      prefix: ustarName.prefix,
      mode: entry.mode,
      size: data.length,
      typeflag,
      linkname: ustarLink,
    }),
  );
  if (data.length > 0) chunks.push(padBlock(data));
}

function buildDeterministicTgz(pluginDir, pkg, options) {
  const entries = collectPackageEntries(pluginDir, pkg, options);
  const chunks = [];
  for (const [relPosix, entry] of entries) {
    pushTarEntry(chunks, `package/${relPosix}`, entry);
  }
  // 两个 512 字节全零 EOF 块
  chunks.push(Buffer.alloc(1024, 0));
  const tarBuf = Buffer.concat(chunks);
  const gz = gzipSync(tarBuf, { level: 9 });
  // 固定 gzip header 的 MTIME (bytes 4..7) 与 OS (byte 9 = 3 Unix) 确保跨平台/跨时间确定性
  if (gz.length >= 10 && gz[0] === 0x1f && gz[1] === 0x8b) {
    gz.writeUInt32LE(0, 4);
    gz[9] = 3;
  }
  const sha256 = createHash('sha256').update(gz).digest('hex');
  return { gz, sha256, bytes: gz.length, fileCount: entries.length };
}

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'));
}

function ensurePrerequisites() {
  const accountBuilder = path.join(ROOT, 'scripts', 'build-account-manager.mjs');
  if (!CHECK_MODE) {
    execFileSync(process.execPath, [accountBuilder], { cwd: ROOT, stdio: 'inherit' });
  } else {
    execFileSync(process.execPath, [accountBuilder, '--check'], { cwd: ROOT, stdio: 'inherit' });
  }
  const whistlePkg = path.join(ROOT, 'plugins', 'whistle', 'node_modules', 'whistle', 'package.json');
  const whistleBin = path.join(ROOT, 'plugins', 'whistle', 'node_modules', 'whistle', 'bin', 'whistle.js');
  if (!existsSync(whistlePkg) || !existsSync(whistleBin)) {
    console.error(
      '缺少 plugins/whistle/node_modules/whistle 依赖，无法生成随包离线插件。请先运行: npm run bootstrap:all',
    );
    process.exit(1);
  }
}

function buildCatalogDefinitions() {
  const whistleDir = path.join(ROOT, 'plugins', 'whistle');
  const accountsDir = path.join(ROOT, 'plugins', 'account-manager');
  const whistlePkg = readJson(path.join(whistleDir, 'package.json'));
  const accountsPkg = readJson(path.join(accountsDir, 'package.json'));

  return [
    {
      pluginDir: whistleDir,
      pkg: whistlePkg,
      options: { includeNodeModules: true, includeSrc: false },
      meta: {
        taskTitle: '调试网络流量与本地代理',
        taskSummary:
          '为指定环境托管隔离的 Whistle 2.10.15 本地代理，支持抓包分析、规则/Values、一键 Mock、故障注入与请求重放。',
        dataDirRelative: 'core/plugin-data/com.warren.whistle',
        whenToUse: '需要在隔离浏览器环境中抓包排障、改写请求/响应、Mock 接口、注入延迟/错误码或映射本地前端构建时。',
        whenNotToUse: '不需要本地代理抓包，或仅需浏览器内置 DevTools 网络面板做一次性查看时。',
        securityNotes: [
          'runtime 为 "host"：以独立全权 Node 本地进程运行（并非安全沙箱），仅在确认信任来源后启用。',
          '将环境绑定到 Whistle 实例后，目标环境流量会经过本地代理端口，并向该环境目录写入及信任本地 CA 根证书（trusted-ca.pem）。',
          '离线安装包已内嵌生产依赖 node_modules/whistle，安装与运行均不依赖外部 npm 或系统 w2。',
        ],
        uninstallRegularImpact:
          '停止插件运行、撤销授权与密钥、移除合成 Skill、将由 Whistle 接管的环境代理/CA 恢复为接管前快照（无原代理则恢复直连），并完整保留 core/plugin-data/com.warren.whistle 数据。',
        uninstallPurgeImpact:
          '除常规卸载全部动作外，一并物理删除 core/plugin-data/com.warren.whistle、插件 KV/设置与日志；若部分文件被占用会诚实列出残留路径。',
      },
    },
    {
      pluginDir: accountsDir,
      pkg: accountsPkg,
      options: { includeNodeModules: false, includeSrc: false },
      meta: {
        taskTitle: '管理测试与开发账号',
        taskSummary:
          '保存测试或可丢弃开发账号，支持站点智能匹配、零手写选择器自动填充与 TOTP；Agent 通道永不返回明文用户名、密码或验证码。',
        dataDirRelative: 'core/plugin-data/com.warren.accounts',
        whenToUse: '需要为测试环境、联调站点或可丢弃开发账号做站点匹配与自动填充，并阻止 Agent 读取明文凭据时。',
        whenNotToUse:
          '高敏生产账号、银行/企业 SSO 主账号或需要强硬件/操作系统密钥链隔离保护的长期密钥（本插件按明文存放，严禁用于生产敏感凭据）。',
        securityNotes: [
          'runtime 为 "sandbox"：运行在 node:vm 中（挡误用与越权，不挡恶意代码，请勿误视为强安全沙箱）。',
          'Agent 通道（caller !== "ui"）永远不返回明文密码、TOTP 种子、自定义字段或明文用户名，仅提供 hasPassword/hasTotp 与脱敏 hint。',
          '域名限制为三态契约：未配域名时按 Agent-first 策略打标 unrestricted（「未设域名限制」）；已配域名严格校验；非法域名拒绝保存且不退化为空限制。',
        ],
        plaintextWarning:
          '本插件为明确产品例外：账号、密码、TOTP 密钥与备注以明文保存在独立目录 core/plugin-data/com.warren.accounts/data.db（不扩散至核心库或其他插件）。仅限测试或可丢弃开发账号使用。',
        vaultAlternativeNote:
          '提示：核心 Vault 子系统已在 commit 7947ff3 移除；通用插件的 type:"secret" 设置项由系统 safeStorage 加密落盘，vault.fill 权限仅门控受控秘密填入页面（host.browser.fillSecret）。',
        uninstallRegularImpact:
          '停止插件运行、撤销授权与 secret 密钥、移除合成 Skill，并完整保留 core/plugin-data/com.warren.accounts/data.db 以便重装恢复。',
        uninstallPurgeImpact:
          '除常规卸载全部动作外，一并物理删除 core/plugin-data/com.warren.accounts（含明文 data.db）、插件 KV/设置与日志；若部分文件被占用会诚实列出残留路径。',
      },
    },
  ];
}

function toCatalogItem(def, archiveFileName, sha256, bytes) {
  const { pkg, meta } = def;
  const warren = pkg.warren ?? {};
  return {
    id: String(warren.id),
    name: String(warren.name),
    taskTitle: meta.taskTitle,
    taskSummary: meta.taskSummary,
    version: String(pkg.version),
    apiVersion: String(warren.apiVersion),
    packageName: String(pkg.name),
    archiveFileName,
    sha256,
    bytes,
    runtime: warren.runtime,
    permissions: Array.isArray(warren.permissions) ? [...warren.permissions] : [],
    dataDirRelative: meta.dataDirRelative,
    whenToUse: meta.whenToUse,
    whenNotToUse: meta.whenNotToUse,
    securityNotes: [...meta.securityNotes],
    ...(meta.plaintextWarning ? { plaintextWarning: meta.plaintextWarning } : {}),
    ...(meta.vaultAlternativeNote ? { vaultAlternativeNote: meta.vaultAlternativeNote } : {}),
    uninstallRegularImpact: meta.uninstallRegularImpact,
    uninstallPurgeImpact: meta.uninstallPurgeImpact,
  };
}

function runCheck(defs) {
  if (!existsSync(CATALOG_FILE)) {
    console.error(`缺少 ${path.relative(ROOT, CATALOG_FILE)}，请先运行: node ./scripts/pack-official-plugins.mjs`);
    process.exit(1);
  }
  const raw = readJson(CATALOG_FILE);
  const items = Array.isArray(raw?.plugins) ? raw.plugins : Array.isArray(raw) ? raw : [];
  if (items.length !== defs.length) {
    console.error(`official-catalog.json 条目数不匹配: 期望 ${defs.length}，实际 ${items.length}`);
    process.exit(1);
  }
  const byId = new Map(items.map((item) => [item.id, item]));
  for (const def of defs) {
    const id = String(def.pkg.warren.id);
    const entry = byId.get(id);
    if (!entry) {
      console.error(`official-catalog.json 缺少官方插件条目: ${id}`);
      process.exit(1);
    }
    const expectedArchive = `${id}-${def.pkg.version}.tgz`;
    if (entry.archiveFileName !== expectedArchive) {
      console.error(`${id} 归档文件名不一致: 期望 ${expectedArchive}，实际 ${entry.archiveFileName}`);
      process.exit(1);
    }
    if (entry.version !== def.pkg.version) {
      console.error(`${id} 版本不一致: catalog=${entry.version}，package.json=${def.pkg.version}`);
      process.exit(1);
    }
    if (entry.runtime !== def.pkg.warren.runtime) {
      console.error(`${id} runtime 不一致: catalog=${entry.runtime}，package.json=${def.pkg.warren.runtime}`);
      process.exit(1);
    }
    if (JSON.stringify(entry.permissions) !== JSON.stringify(def.pkg.warren.permissions)) {
      console.error(`${id} permissions 与 package.json 不一致，请重新运行 pack-official-plugins.mjs`);
      process.exit(1);
    }
    const archivePath = path.join(OUT_DIR, entry.archiveFileName);
    if (!existsSync(archivePath)) {
      console.error(`缺少官方插件归档: ${path.relative(ROOT, archivePath)}`);
      process.exit(1);
    }
    const buf = readFileSync(archivePath);
    const actualSha = createHash('sha256').update(buf).digest('hex');
    if (buf.length !== entry.bytes || actualSha !== String(entry.sha256).toLowerCase()) {
      console.error(`${id} 归档校验失败: bytes=${buf.length}/${entry.bytes}, sha256=${actualSha}/${entry.sha256}`);
      process.exit(1);
    }
    const rebuilt = buildDeterministicTgz(def.pluginDir, def.pkg, def.options);
    if (rebuilt.bytes !== buf.length || rebuilt.sha256 !== actualSha) {
      console.error(
        `${id} 工作区源码与离线归档不同步: workspace=${rebuilt.sha256} (${rebuilt.bytes}B), archive=${actualSha} (${buf.length}B)；请运行: npm run pack:official-plugins`,
      );
      process.exit(1);
    }
    console.log(`[pack-official-plugins:check] ${id}@${entry.version} OK (${buf.length} bytes, sha256=${actualSha})`);
  }
  console.log('[pack-official-plugins:check] OK');
}

function runPack(defs) {
  mkdirSync(OUT_DIR, { recursive: true });
  const catalogItems = [];
  for (const def of defs) {
    const id = String(def.pkg.warren.id);
    const version = String(def.pkg.version);
    const archiveFileName = `${id}-${version}.tgz`;
    const archivePath = path.join(OUT_DIR, archiveFileName);
    const { gz, sha256, bytes, fileCount } = buildDeterministicTgz(def.pluginDir, def.pkg, def.options);
    writeFileSync(archivePath, gz);
    catalogItems.push(toCatalogItem(def, archiveFileName, sha256, bytes));
    console.log(
      `[pack-official-plugins] packed ${archiveFileName}: ${fileCount} entries, ${bytes} bytes, sha256=${sha256}`,
    );
  }
  const catalog = {
    schemaVersion: 1,
    plugins: catalogItems,
  };
  writeFileSync(CATALOG_FILE, `${JSON.stringify(catalog, null, 2)}\n`, 'utf8');
  console.log(`[pack-official-plugins] wrote ${path.relative(ROOT, CATALOG_FILE)}`);
}

ensurePrerequisites();
const defs = buildCatalogDefinitions();
if (CHECK_MODE) {
  runCheck(defs);
} else {
  runPack(defs);
}
