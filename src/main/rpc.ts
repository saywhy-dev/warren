import electron from 'electron';
import { createServer, type Server } from 'node:net';
import { chmod, mkdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { EnvironmentManager } from './environments';
import type { MemoryMonitor } from './memory-monitor.ts';
import type { PluginHost } from './plugins/host';
import type { Store } from './store';
import type { SafeModeStatus } from '../shared/types.ts';
import { MIN_COMPATIBLE_RPC_PROTOCOL, RPC_PROTOCOL_VERSION } from '../shared/rpc-protocol.ts';
import { handleRpcRequestLine, type DispatchDeps } from './rpc/registry.ts';
import { warrenPaths } from './paths.ts';
import { ignoreExpectedCleanupError } from '../shared/expected-error.ts';

// 运行时文件也归数据根管（以前是 `~/.warren` 根下）。见 src/main/paths.ts。
export const RUNTIME_DIR = warrenPaths().runtime;
export const SOCKET_PATH = path.join(RUNTIME_DIR, 'envd.sock');
export const RUNTIME_FILE = path.join(RUNTIME_DIR, 'runtime.json');

function getElectronApp(): (typeof import('electron'))['app'] | undefined {
  const raw: unknown = electron;
  return typeof raw === 'object' && raw !== null ? (raw as typeof import('electron')).app : undefined;
}

export interface RpcDeps {
  plugins: PluginHost;
  memoryMonitor?: Pick<MemoryMonitor, 'snapshot' | 'reclaimShellSurfaces'>;
  skillSourceDir?: string;
  homeDir?: string;
  appVersion?: string;
  getSafeModeStatus?: () => SafeModeStatus;
  isPackaged?: boolean;
  quit?: () => void;
  runtimeDir?: string;
  socketPath?: string;
  runtimeFile?: string;
  token?: string;
}

export class RpcServer {
  #dispatchDeps: DispatchDeps & { appVersion?: string };
  #token: string;
  #runtimeDir: string;
  #socketPath: string;
  #runtimeFile: string;
  #server?: Server;

  constructor(manager: EnvironmentManager, store: Store, deps: RpcDeps) {
    const elApp = getElectronApp();
    this.#dispatchDeps = {
      manager,
      store,
      plugins: deps.plugins,
      memoryMonitor: deps.memoryMonitor,
      skillSourceDir: deps.skillSourceDir,
      homeDir: deps.homeDir,
      getSafeModeStatus: deps.getSafeModeStatus,
      appVersion: deps.appVersion ?? elApp?.getVersion() ?? '0.0.0',
      isPackaged: deps.isPackaged ?? elApp?.isPackaged ?? false,
      allowWindowCommands: process.env.WARREN_ALLOW_WINDOW_COMMANDS === '1',
      quit: deps.quit ?? (() => elApp?.quit()),
    };
    this.#token = deps.token ?? crypto.randomUUID();
    this.#runtimeDir = deps.runtimeDir ?? RUNTIME_DIR;
    this.#socketPath = deps.socketPath ?? path.join(this.#runtimeDir, 'envd.sock');
    this.#runtimeFile = deps.runtimeFile ?? path.join(this.#runtimeDir, 'runtime.json');
  }

  get socketPath(): string {
    return this.#socketPath;
  }

  get runtimeFile(): string {
    return this.#runtimeFile;
  }

  get token(): string {
    return this.#token;
  }

  async listen(): Promise<void> {
    await mkdir(this.#runtimeDir, { recursive: true });
    await unlink(this.#socketPath).catch((err: unknown) => {
      ignoreExpectedCleanupError(err, 'enoent', { context: 'rpc:unlinkSocketBeforeListen' });
    });

    this.#server = createServer((socket) => {
      const connectionKey = crypto.randomUUID();
      const connAbort = new AbortController();
      socket.once('close', () => connAbort.abort());
      let buffer = '';
      let chain = Promise.resolve();
      const drain = () => {
        const lines: string[] = [];
        let index: number;
        while ((index = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 1);
          if (line.trim()) lines.push(line);
        }
        if (lines.length === 0) return;
        chain = chain.then(async () => {
          for (const line of lines) {
            const response = await handleRpcRequestLine(this.#dispatchDeps, this.#token, line, {
              connectionKey,
              signal: connAbort.signal,
            });
            if (!socket.destroyed) socket.write(JSON.stringify(response) + '\n');
          }
        });
      };
      socket.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        drain();
      });
      socket.on('error', () => {
        connAbort.abort();
        socket.destroy();
      });
    });

    await new Promise<void>((resolve, reject) => {
      this.#server!.once('error', reject);
      this.#server!.listen(this.#socketPath, () => resolve());
    });
    await chmod(this.#socketPath, 0o600);
    await writeFile(
      this.#runtimeFile,
      JSON.stringify(
        {
          socketPath: this.#socketPath,
          token: this.#token,
          pid: process.pid,
          rpcProtocolVersion: RPC_PROTOCOL_VERSION,
          minCompatibleClientProtocol: MIN_COMPATIBLE_RPC_PROTOCOL,
        },
        null,
        2,
      ) + '\n',
      {
        mode: 0o600,
      },
    );
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => {
      if (!this.#server) return resolve();
      this.#server.close(() => resolve());
    });
    await unlink(this.#socketPath).catch((err: unknown) => {
      ignoreExpectedCleanupError(err, 'enoent', { context: 'rpc:unlinkSocketOnClose' });
    });
    await unlink(this.#runtimeFile).catch((err: unknown) => {
      ignoreExpectedCleanupError(err, 'enoent', { context: 'rpc:unlinkRuntimeOnClose' });
    });
  }
}
