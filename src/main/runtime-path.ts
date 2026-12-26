/**
 * 兼容 Vite CJS 打包产物（`__dirname`）与 Node ESM 源码直导（`import.meta.dirname`）的仓根路径定位。
 *
 * - ESM 源码下本文件位于 `src/main/`（向上 2 层回到仓根）；
 * - Vite CJS 打包后位于 `.vite/build/main.cjs`（向上 2 层回到仓根）；
 * - 若调用方位于更深子目录（如 `src/main/plugins/` 或未来分包目录）并显式传入 `baseDir`，
 *   则通过 `package.json` 探针回退至向上 3 层。
 */
import { existsSync } from 'node:fs';
import path from 'node:path';

export function currentModuleDir(): string {
  return typeof __dirname === 'string' ? __dirname : import.meta.dirname;
}

export function resolveRepoRoot(baseDir: string = currentModuleDir()): string {
  const twoUp = path.resolve(baseDir, '..', '..');
  if (existsSync(path.join(twoUp, 'package.json'))) return twoUp;
  const threeUp = path.resolve(baseDir, '..', '..', '..');
  if (existsSync(path.join(threeUp, 'package.json'))) return threeUp;
  return twoUp;
}

export function resolveRepoPath(segments: readonly string[], baseDir?: string): string {
  return path.join(resolveRepoRoot(baseDir), ...segments);
}
