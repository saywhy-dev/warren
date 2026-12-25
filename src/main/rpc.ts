import { app } from 'electron';
import { createServer, type Server } from 'node:net';
import { chmod, mkdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { EnvironmentManager } from './environments';
import type { MemoryMonitor } from './memory-monitor.ts';
import type { PluginHost } from './plugins/host';
import type { Store } from './store';
import { MIN_COMPATIBLE_RPC_PROTOCOL, RPC_PROTOCOL_VERSION } from '../shared/rpc-protocol.ts';
import { handleRpcRequestLine, type DispatchDeps } from './rpc/registry.ts';
import { warrenPaths } from './paths.ts';
import { ignoreExpectedCleanupError } from '../shared/expected-error.ts';

// 运行时文件也归数据根管（以前是 `~/.warren` 根下）。见 src/main/paths.ts。
export const RUNTIME_DIR = warrenPaths().runtime;
export const SOCKET_PATH = path.join(RUNTIME_DIR, 'envd.sock');
export const RUNTIME_FILE = path.join(RUNTIME_DIR, 'runtime.json');

export interface RpcDeps {
  plugins: PluginHost;
  memoryMonitor?: Pick<MemoryMonitor, 'snapshot' | 'reclaimShellSurfaces'>;
  skillSourceDir?: string;
  homeDir?: string;
  appVersion?: string;
}

export class RpcServer {
  #dispatchDeps: DispatchDeps & { appVersion?: string };
  #token: string;
  #server?: Server;

  constructor(manager: EnvironmentManager, store: Store, deps: RpcDeps) {
    this.#dispatchDeps = {
      manager,
      store,
      plugins: deps.plugins,
      memoryMonitor: deps.memoryMonitor,
      skillSourceDir: deps.skillSourceDir,
      homeDir: deps.homeDir,
      appVersion: deps.appVersion ?? app.getVersion(),
      isPackaged: app.isPackaged,
      allowWindowCommands: process.env.WARREN_ALLOW_WINDOW_COMMANDS === '1',
      quit: () => app.quit(),
    };
    this.#token = crypto.randomUUID();
  }

  async listen(): Promise<void> {
    await mkdir(RUNTIME_DIR, { recursive: true });
    await unlink(SOCKET_PATH).catch((err: unknown) => {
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
      this.#server!.listen(SOCKET_PATH, () => resolve());
    });
    await chmod(SOCKET_PATH, 0o600);
    await writeFile(
      RUNTIME_FILE,
      JSON.stringify(
        {
          socketPath: SOCKET_PATH,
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
    await unlink(SOCKET_PATH).catch((err: unknown) => {
      ignoreExpectedCleanupError(err, 'enoent', { context: 'rpc:unlinkSocketOnClose' });
    });
    await unlink(RUNTIME_FILE).catch((err: unknown) => {
      ignoreExpectedCleanupError(err, 'enoent', { context: 'rpc:unlinkRuntimeOnClose' });
    });
  }
}
