/**
 * 应用设置默认常量（零同级依赖叶子模块，无 electron 依赖）。
 *
 * 供 `approval.ts`、`effective-settings.ts` 及环境协调器共同引用，
 * 避免 `approval.ts` ↔ `effective-settings.ts` 之间出现值循环依赖。
 */
import { DEVTOOLS_BOTTOM_SIZE, DEVTOOLS_RIGHT_SIZE } from '../../shared/devtools-layout.ts';
import { DEFAULT_SKIN_ID } from '../../shared/skin.ts';
import type { AppSettings, FullAccessOptions } from '../../shared/types/settings.ts';

export const DEFAULT_FULL_ACCESS_OPTIONS: Readonly<FullAccessOptions> = {
  unrestrictedFill: true,
  pluginExec: true,
  devLinkAndLan: true,
  respectRevoked: true,
};

export const DEFAULT_APP_SETTINGS: Required<AppSettings> = {
  controlPolicy: 'ask',
  pluginPolicy: 'ask',
  accessMode: 'full-access',
  fullAccessOptions: { ...DEFAULT_FULL_ACCESS_OPTIONS },
  theme: 'dark',
  skin: DEFAULT_SKIN_ID,
  skinOverrides: {},
  compactTopbar: false,
  pageBorderRadius: true,
  devtoolsDefaultDock: 'right',
  devtoolsDefaultViewport: 'auto',
  devtoolsRightSize: DEVTOOLS_RIGHT_SIZE.default,
  devtoolsBottomSize: DEVTOOLS_BOTTOM_SIZE.default,
  maxRunning: 8,
  idleHibernateMinutes: 10,
  memorySoftLimitMb: 6144,
  tabSleepMinutes: 20,
  lazyRestoreTabs: true,
  throttleBackgroundTabs: true,
  lruEvictAction: 'hibernate',
  pinnedEnvIds: [],
  leaseTtlMs: 60_000,
  showControlPill: true,
  updateInterval: '24h',
};
