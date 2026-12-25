/**
 * 宿主渲染进程特权桥接器（PA2 / H1）：
 * - 在 `src/renderer/main.tsx` 第一行静态导入，第一时间领走 preload 单次发放的 `__warrenClaimEnvApi` 令牌；
 * - 支持 Vite HMR `hot.dispose / accept` 无损承接已领取的 bridge；
 * - 测试桩 `__WARREN_TEST_ENV_API__` 经 `import.meta.env.MODE === 'test'` 编译期门控，
 *   生产构建（`vite build`）静态剔除，残留字符串严格为 0；
 * - `hostEnvApi` Proxy **直接索引返回**，绝不调用可被同 Realm 插件覆写的 `Reflect.get` 或 `Function.prototype.bind`。
 */
import type { EnvApi } from '@shared/types';

declare global {
  interface Window {
    __warrenClaimEnvApi?: () => EnvApi;
    /** 仅 Vitest 无头 UI 测试（tests/ui/setup.ts）注入使用，生产构建经编译期常量完全 tree-shake 剔除 */
    __WARREN_TEST_ENV_API__?: EnvApi;
  }
}

type ViteHotContext = {
  data: { envApi?: EnvApi };
  dispose(cb: (data: { envApi?: EnvApi }) => void): void;
  accept(): void;
};

const hot = (import.meta as unknown as { hot?: ViteHotContext }).hot;
let cachedProdApi: EnvApi | undefined = hot?.data.envApi;

export function getHostEnvApi(): EnvApi {
  if (import.meta.env.MODE === 'test' && typeof window !== 'undefined' && window.__WARREN_TEST_ENV_API__) {
    return window.__WARREN_TEST_ENV_API__;
  }
  if (cachedProdApi) return cachedProdApi;
  if (typeof window !== 'undefined' && typeof window.__warrenClaimEnvApi === 'function') {
    cachedProdApi = window.__warrenClaimEnvApi();
    return cachedProdApi;
  }
  throw new Error('HOST_ENV_API_UNAVAILABLE');
}

if (hot) {
  hot.dispose((data) => {
    data.envApi = cachedProdApi;
  });
  hot.accept();
}

export const hostEnvApi: EnvApi = new Proxy({} as EnvApi, {
  get(_target, prop) {
    return getHostEnvApi()[prop as keyof EnvApi];
  },
});

if (
  import.meta.env.MODE !== 'test' &&
  typeof window !== 'undefined' &&
  typeof window.__warrenClaimEnvApi === 'function' &&
  !cachedProdApi
) {
  getHostEnvApi();
}
