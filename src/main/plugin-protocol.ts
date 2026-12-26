/**
 * 插件前端自定义协议 `warren-plugin://` 注册与目录缓存。
 *
 * - 支持保留版本前缀 `warren-plugin://<id>/_v/<rev>/<relativePath>`，
 *   `rev` 失配当前生效版本立即返回 `409 Conflict` 防新旧模块混载（M3）；
 * - 移除 `allowedCorsOrigin` 中的 `'null'` 宽泛放行；统一 `Cache-Control: no-store`。
 */
import type { Protocol } from 'electron';
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { APP_PROTOCOL_ORIGIN } from './app-protocol.ts';
import type { PluginHost } from './plugins/host.ts';

export interface CachedPluginProtocolEntry {
  enabled: boolean;
  dir: string;
  rev: string;
  app?: string;
  server?: string;
  host?: string;
}

const REV_RE = /^[a-zA-Z0-9._-]{1,80}$/;

/** 仅放行前端模块与静态资源，严禁暴露 HTML、数据库文件或服务端源码。 */
const MIME_TYPES: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
};

const BLOCKED_BASENAMES = new Set(['package.json', 'package-lock.json', 'data.db', 'data.db-wal', 'data.db-shm']);

const BLOCKED_EXTS = new Set(['.db', '.sqlite', '.sqlite3', '.db-wal', '.db-shm', '.html', '.htm']);

export function isBlockedPluginAssetPath(
  relativePath: string,
  plugin: Pick<CachedPluginProtocolEntry, 'server' | 'host'>,
): boolean {
  const rawNormalized = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!rawNormalized) return true;
  const rawSegments = rawNormalized.split('/').filter(Boolean);
  if (rawSegments.some((seg) => seg === '..' || seg === '.' || seg === 'node_modules' || seg.startsWith('.'))) {
    return true;
  }
  const canonical = path.posix.normalize(rawNormalized).replace(/^\/+/, '').toLowerCase();
  if (!canonical || canonical === '.') return true;
  const segments = canonical.split('/').filter(Boolean);
  const base = segments[segments.length - 1]!;
  if (BLOCKED_BASENAMES.has(base)) return true;
  if (/\.(db|sqlite|sqlite3)(-wal|-shm)?$/i.test(base)) return true;
  const ext = path.extname(base).toLowerCase();
  if (BLOCKED_EXTS.has(ext) || !MIME_TYPES[ext]) return true;
  for (const backend of [plugin.server, plugin.host]) {
    if (!backend) continue;
    const backendNorm = path.posix
      .normalize(backend.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, ''))
      .replace(/^\/+/, '')
      .toLowerCase();
    if (backendNorm && canonical === backendNorm) return true;
  }
  return false;
}

export function allowedPluginCorsOrigin(request: Request, pluginId: string): string | undefined {
  const origin = request.headers.get('origin');
  if (!origin || origin === 'null') return undefined;
  if (
    origin === APP_PROTOCOL_ORIGIN ||
    origin === 'http://localhost:5173' ||
    origin === 'http://127.0.0.1:5173' ||
    origin === `warren-plugin://${pluginId}`
  ) {
    return origin;
  }
  return undefined;
}

/** 解析 `warren-plugin://` 路径，区分保留前缀 `/_v/<rev>/<relativePath>` 与旧静态资源路径。 */
export function parsePluginProtocolPath(
  rawPathname: string,
):
  { versioned: true; rev: string; relativePath: string } | { versioned: false; relativePath: string } | { error: 400 } {
  const decoded = decodeURIComponent(rawPathname).replace(/^\/+/, '');
  if (decoded === '_v' || decoded === '_v/') return { error: 400 };
  if (decoded.startsWith('_v/')) {
    const rest = decoded.slice(3);
    const slashIdx = rest.indexOf('/');
    if (slashIdx <= 0) return { error: 400 };
    const rev = rest.slice(0, slashIdx);
    const relativePath = rest.slice(slashIdx + 1).replace(/^\/+/, '');
    if (!REV_RE.test(rev) || !relativePath) return { error: 400 };
    return { versioned: true, rev, relativePath };
  }
  return { versioned: false, relativePath: decoded };
}

/** 独立可测的请求处理核心（供 `registerPluginProtocol` 与 `node:test` 单测复用）。 */
export function createPluginProtocolHandler(
  resolveEntry: (id: string) => Promise<CachedPluginProtocolEntry | undefined>,
) {
  return async (request: Request): Promise<Response> => {
    try {
      const url = new URL(request.url);
      const id = url.hostname;
      let parsed: ReturnType<typeof parsePluginProtocolPath>;
      try {
        parsed = parsePluginProtocolPath(url.pathname);
      } catch {
        return new Response('bad request', { status: 400, headers: { 'cache-control': 'no-store' } });
      }
      if ('error' in parsed) {
        return new Response('bad request', { status: 400, headers: { 'cache-control': 'no-store' } });
      }
      const plugin = await resolveEntry(id);
      if (!plugin || !plugin.enabled) {
        return new Response('plugin not loaded', { status: 404, headers: { 'cache-control': 'no-store' } });
      }
      if (parsed.versioned && (!plugin.rev || parsed.rev !== plugin.rev)) {
        return new Response('plugin revision conflict', {
          status: 409,
          headers: { 'cache-control': 'no-store' },
        });
      }
      const requested = parsed.versioned ? parsed.relativePath : parsed.relativePath || plugin.app || '';
      if (isBlockedPluginAssetPath(requested, plugin)) {
        return new Response('forbidden', { status: 403, headers: { 'cache-control': 'no-store' } });
      }
      const root = path.resolve(plugin.dir);
      const target = path.resolve(root, requested);
      if (!target.startsWith(root + path.sep)) {
        return new Response('forbidden', { status: 403, headers: { 'cache-control': 'no-store' } });
      }
      try {
        const [realRoot, realTarget] = await Promise.all([realpath(root), realpath(target)]);
        if (!realTarget.startsWith(realRoot + path.sep)) {
          return new Response('forbidden', { status: 403, headers: { 'cache-control': 'no-store' } });
        }
        const realRelative = path.relative(realRoot, realTarget);
        if (isBlockedPluginAssetPath(realRelative, plugin)) {
          return new Response('forbidden', { status: 403, headers: { 'cache-control': 'no-store' } });
        }
        const info = await stat(realTarget);
        if (!info.isFile()) {
          return new Response('forbidden', { status: 403, headers: { 'cache-control': 'no-store' } });
        }
        const ext = path.extname(realTarget).toLowerCase();
        const contentType = MIME_TYPES[ext];
        if (!contentType) {
          return new Response('forbidden', { status: 403, headers: { 'cache-control': 'no-store' } });
        }
        const body = await readFile(realTarget);
        const corsOrigin = allowedPluginCorsOrigin(request, id);
        const headers: Record<string, string> = {
          'content-type': contentType,
          'x-content-type-options': 'nosniff',
          'cache-control': 'no-store',
          vary: 'Origin',
        };
        if (corsOrigin) headers['access-control-allow-origin'] = corsOrigin;
        return new Response(body, { headers });
      } catch {
        return new Response('not found', { status: 404, headers: { 'cache-control': 'no-store' } });
      }
    } catch (error) {
      console.error('[plugin-protocol] failed', request.url, error);
      return new Response(String(error), { status: 500, headers: { 'cache-control': 'no-store' } });
    }
  };
}

export function registerPluginProtocol(options: { protocol: Protocol; getPlugins: () => PluginHost | undefined }): {
  invalidate: () => void;
} {
  let cache: Map<string, CachedPluginProtocolEntry> | undefined;
  let pendingLoad: Promise<Map<string, CachedPluginProtocolEntry>> | undefined;
  let cacheGen = 0;

  const invalidate = (): void => {
    cacheGen += 1;
    cache = undefined;
    pendingLoad = undefined;
  };

  const resolveEntry = async (id: string): Promise<CachedPluginProtocolEntry | undefined> => {
    if (cache) return cache.get(id);
    if (!pendingLoad) {
      const gen = cacheGen;
      pendingLoad = (async () => {
        const host = options.getPlugins();
        const list = host ? await host.list() : [];
        const next = new Map<string, CachedPluginProtocolEntry>();
        for (const item of list) {
          next.set(item.id, {
            enabled: item.enabled,
            dir: item.dir,
            rev: item.devRev || host?.revOf?.(item.id) || item.digest || item.version,
            app: item.app,
            server: item.server,
            host: item.host,
          });
        }
        if (gen === cacheGen) {
          cache = next;
          pendingLoad = undefined;
        }
        return next;
      })();
    }
    const map = await pendingLoad;
    return map.get(id);
  };

  options.protocol.handle('warren-plugin', createPluginProtocolHandler(resolveEntry));

  return { invalidate };
}
