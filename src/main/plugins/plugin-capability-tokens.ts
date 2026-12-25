/**
 * 插件渲染层能力令牌与非官方前端 Realm 污点账本（H1）。
 *
 * 铁律：
 * - 按 `(webContentsId, pluginId, rev)` 隔离签发与解析，防同 Realm 跨插件混淆代理；
 * - `#taintedUnofficialWebContents` 按 `webContentsId` 单向只增不减：插件自调 `disable/uninstall`
 *   绝不清除污点，仅在该 `webContents` 主框架导航/重载、`render-process-gone` 或 `destroyed` 时清除；
 * - 严禁向外暴露可变内部 `Map` / `Set` 引用。
 */
import type { InstalledPlugin } from '../../shared/types.ts';
import { loadOfficialCatalog } from './official-catalog.ts';
import type { PluginState } from './registry.ts';

const OFFICIAL_PLUGIN_IDS = new Set(['com.warren.whistle', 'com.warren.accounts']);

export class PluginCapabilityTokenLedger {
  /** 按 `(webContentsId, pluginId, rev)` 签发的能力令牌（防同 Realm 跨插件混淆代理，H1） */
  #capTokens = new Map<string, { webContentsId: number; pluginId: string; rev: string }>();
  #capTokensByOwner = new Map<string, { token: string; rev: string }>();
  /**
   * 按 `webContentsId` 维护只增不减的非官方 Realm 污点集（H1）：
   * 一旦该渲染进程挂载过非官方前端 `app` 插件，插件自调 `disable/uninstall` 绝不清除污点，
   * 仅在该 `webContents` 主框架导航/重载、`render-process-gone` 或 `destroyed` 时清除。
   */
  #taintedUnofficialWebContents = new Set<number>();
  /** 随包官方插件归档 SHA-256（来自 `official-catalog.json`，用于 `hasUnofficialAppMounted` 真源校验）。 */
  #officialCatalogShas = new Map<string, string>();

  /** 刷新随包官方插件归档 SHA-256 真源表；缺失官方目录时保持空表（保守按非官方对待）。 */
  async refreshOfficialCatalogShas(officialCatalogDir?: string): Promise<void> {
    try {
      const items = await loadOfficialCatalog(officialCatalogDir);
      const next = new Map<string, string>();
      for (const item of items) {
        next.set(item.id, item.sha256.toLowerCase());
      }
      this.#officialCatalogShas = next;
    } catch {
      // 缺失官方目录时保持空表：保守按非官方对待
      this.#officialCatalogShas.clear();
    }
  }

  /** 为指定渲染进程 `webContentsId` 签发每插件能力令牌（仅 `plugin:list` IPC 调用，RPC 不发）。 */
  issueCapabilityTokens(
    webContentsId: number,
    plugins: InstalledPlugin[],
    state: PluginState,
    revOf: (pluginId: string) => string,
    options: { safeMode?: boolean } = {},
  ): InstalledPlugin[] {
    return plugins.map((plugin) => {
      if (options.safeMode || !plugin.enabled || !plugin.app || plugin.status === 'incompatible') {
        this.#revokeTokenForOwner(webContentsId, plugin.id);
        return plugin;
      }
      const rev = plugin.devRev || revOf(plugin.id) || plugin.digest || plugin.version;
      if (!this.isVerifiedOfficial(plugin.id, rev, state)) {
        this.#taintedUnofficialWebContents.add(webContentsId);
      }
      const ownerKey = `${webContentsId}\0${plugin.id}`;
      const existing = this.#capTokensByOwner.get(ownerKey);
      if (existing && existing.rev === rev) {
        return { ...plugin, capabilityToken: existing.token };
      }
      if (existing) this.#capTokens.delete(existing.token);
      const token = crypto.randomUUID();
      this.#capTokens.set(token, { webContentsId, pluginId: plugin.id, rev });
      this.#capTokensByOwner.set(ownerKey, { token, rev });
      return { ...plugin, capabilityToken: token };
    });
  }

  /** 凭 `(sender.id, capabilityToken)` 反查真实插件 ID，并就地核验当前生效 `rev`（H1）。 */
  resolveCapabilityToken(
    webContentsId: number,
    token: string,
    state: PluginState,
    revOf: (pluginId: string) => string,
  ): { pluginId: string; rev: string } | null {
    if (typeof token !== 'string' || !token) return null;
    const hit = this.#capTokens.get(token);
    if (!hit || hit.webContentsId !== webContentsId) return null;
    const currentRev = revOf(hit.pluginId);
    if (!state.enabled.includes(hit.pluginId) || !currentRev || hit.rev !== currentRev) {
      this.#revokeTokenForOwner(hit.webContentsId, hit.pluginId);
      return null;
    }
    return { pluginId: hit.pluginId, rev: hit.rev };
  }

  /** 清除指定 `webContentsId` 的所有能力令牌与 Realm 污点（仅主框架导航/销毁时调用）。 */
  revokeForWebContents(webContentsId: number): void {
    this.#taintedUnofficialWebContents.delete(webContentsId);
    const prefix = `${webContentsId}\0`;
    for (const [ownerKey, entry] of [...this.#capTokensByOwner.entries()]) {
      if (!ownerKey.startsWith(prefix)) continue;
      this.#capTokensByOwner.delete(ownerKey);
      this.#capTokens.delete(entry.token);
    }
  }

  /** 回收已停用或 `rev` 已漂移的能力令牌（不清除 `#taintedUnofficialWebContents`）。 */
  pruneRevoked(state: PluginState, revOf: (pluginId: string) => string): void {
    for (const [ownerKey, entry] of [...this.#capTokensByOwner.entries()]) {
      const sep = ownerKey.indexOf('\0');
      const pluginId = sep >= 0 ? ownerKey.slice(sep + 1) : '';
      const currentRev = revOf(pluginId);
      if (!state.enabled.includes(pluginId) || (currentRev && currentRev !== entry.rev)) {
        this.#capTokensByOwner.delete(ownerKey);
        this.#capTokens.delete(entry.token);
      }
    }
  }

  /**
   * 判定指定插件与修订号是否严格匹配随包官方离线目录真源：
   * ① 非 `devLinkPath` ② ID 在官方集合 ③ 安装源确为 `official:<id>`
   * ④ 记录的 `officialSha256` 匹配随包目录 ⑤ `rev === install.digest`。
   */
  isVerifiedOfficial(pluginId: string, rev: string, state: PluginState): boolean {
    const install = state.installs[pluginId];
    if (install?.devLinkPath) return false;
    const expectedSha = this.#officialCatalogShas.get(pluginId)?.toLowerCase();
    return (
      OFFICIAL_PLUGIN_IDS.has(pluginId) &&
      install?.source === `official:${pluginId}` &&
      Boolean(expectedSha && install.officialSha256 && install.officialSha256.toLowerCase() === expectedSha) &&
      Boolean(install.digest && rev === install.digest)
    );
  }

  /**
   * 判定目标窗口（或全局）当前是否挂载（或曾在本 Realm 生命周期内挂载）非官方前端 `app` 插件（H1）。
   * 仅当严格匹配随包官方目录真源时才视为可信官方前端，严防本地 `path:` 自报官方 ID 或自调 `disable` 洗白。
   */
  hasUnofficialAppMounted(state: PluginState, webContentsId?: number): boolean {
    if (
      webContentsId !== undefined
        ? this.#taintedUnofficialWebContents.has(webContentsId)
        : this.#taintedUnofficialWebContents.size > 0
    ) {
      return true;
    }
    for (const entry of this.#capTokens.values()) {
      if (webContentsId !== undefined && entry.webContentsId !== webContentsId) continue;
      if (!state.enabled.includes(entry.pluginId)) continue;
      if (!this.isVerifiedOfficial(entry.pluginId, entry.rev, state)) {
        return true;
      }
    }
    return false;
  }

  #revokeTokenForOwner(webContentsId: number, pluginId: string): void {
    const ownerKey = `${webContentsId}\0${pluginId}`;
    const existing = this.#capTokensByOwner.get(ownerKey);
    if (!existing) return;
    this.#capTokensByOwner.delete(ownerKey);
    this.#capTokens.delete(existing.token);
  }
}
