# Warren 插件机制 3.0 演进施工蓝图｜从内置双插件定制层到自洽可信扩展体系（v2.3 异构安全终审增强定稿版）

> **状态：终审定稿可立即施工蓝图（Post-W5 专项演进计划 · v2.3 完整吸收 Claude Opus 5.5 异构安全与并发终审 B1–B3 / H1–H6 / M1–M12）** · **编制日期**：2026-12-25  
> **前置基线**：承接 [`docs/WARREN-TRUST-AND-DELIVERY-PLAN-2026-12-25.md`](WARREN-TRUST-AND-DELIVERY-PLAN-2026-12-25.md)（W0 → W5，`HEAD = 804ff99`）**全部交付后的完成态**，并完整闭环异构安全终审详报全部阻断项与高危项  
> **适用范围**：主进程插件内核（`src/main/plugins/*`）、自定义协议与 IPC/RPC 门控、渲染层插件运行时与管理界面（`src/renderer/*`）、`@warren/plugin-sdk`、Agent CLI（`bin/commands/plugin.mjs` / `bin/commands.mjs`）、Skill 合成器与双官方插件（`plugins/whistle`、`plugins/account-manager`）  
> **核心目标**：在不破坏 `apiVersion: "4"` 兼容性、不引入在线商店或虚假沙箱承诺的前提下，按「是否引入或变更可执行代码」彻底封堵跨通道 RPC 提权/换码/RCE 侧门、不可重入锁死锁与渲染层混淆代理后门，消除 27 个未对齐浏览器 API 与 W1 `PageKey`/双空间/`withInputContext` 的代际断层，基于成熟第三方库（`undici` v7、`ipaddr.js`、`ajv`、`chokidar`、`semver`、`esbuild`）高可靠兑现防 Whistle 管理域旁路与 IP Pinning 版 `host.net.fetch`、标准 JSON Schema 校验与 SDK 契约，并打通第三方插件样式加载、带前置快照恢复的副作用回退与零删库风险的秒级热联调体验。

---

## 1. 基线定位、考古校准与设计边界

### 1.1 与 W0–W5 主线重构计划的衔接边界

本蓝图严禁重复建设 [`WARREN-TRUST-AND-DELIVERY-PLAN-2026-12-25.md`](WARREN-TRUST-AND-DELIVERY-PLAN-2026-12-25.md) 已纳入 W0–W5 的基础交付，而是直接复用其完成态契约作为施工地基：

| 前置计划条目 | W0–W5 完成后已具备的地基（本蓝图直接复用，不重造） | W5 完成后仍遗留并由本蓝图接棒闭环的深层问题 |
|---|---|---|
| **F23（W0）干净依赖隔离** | `check:plugin-deps` 与 `bootstrap:all` 已就位；`com.warren.whistle` 仅解析包内受管 `node_modules/whistle`，默认禁回退宿主机全局 `w2` | `hashPluginDir` 仍跳过 `node_modules`（需升级为含 `node_modules` 内容哈希并按 `mtime+ino+size` 缓存）；`MemoryMonitor` 仅采集 `utilityProcess` PID，扫不到 `w2 start` 脱离父进程后 `PPID=1` 的外部守护进程内存 |
| **F02 / F03 / F19（W1）目标契约** | 主进程 `TargetResolver`、含 `runId` 的 `PageKey (envId, runId, spaceId, tabId, documentVersion)` 与工作台防串页已收敛 | 插件 `host.browser.*` 实际 **33 个方法**（加 `net.ts` 的 `browser.network` 共 **34 个**：31 项页面级 + 2 项环境级 + 1 项永拒）中仍有 **25 个页面级方法与 2 个环境级方法**硬绑 `controllerFor(env())`、漏包 `withInputContext` 且不支持双 Space 免锁与 `PageKey`；前端 `PluginSurfaceProps` 缺目标代际字段 |
| **F04 / F05（W2）网络热同步与配置** | `session-factory.ts` 已落地 `syncSessionNetwork`，`lifecycle.ts` 更新环境时自动热同步代理与 CA，配置走 `EffectiveSettings` 差量派发 | Whistle `bind/unbind` 仍在冗余强杀重启环境；缺主进程级 `proxy_owner_plugin` 与 `proxy_before_plugin` 归属及前置快照账本，停用/卸载/提权降级时未自动恢复原代理（或误置 `null` 暴露真实出口 IP），且 `unbind` 可能误清用户后来手改的代理 |
| **F21（W1）账号数据信任契约** | 锁定 `com.warren.accounts` 独立 `plugin-data/com.warren.accounts/data.db` 明文例外、非法域名防退化与 `caller` 脱敏投影 | 插件通用 `type: 'secret'` 设置项在 `warren.db` 仍为**明文落盘**；RPC 允许 Agent 免确认调 `plugin.config.set`（改 `w2Path` 即 RCE）、`grant`、`install`、`uninstall(purgeData)`；渲染层 `window.envApi` 全局裸露且 `app.shell.openTab` 可免权启环境开页 |
| **F19-F（W4）& F22（W5）打包与离线** | `account-manager` 后端拆分为 `src/*` 静态打包回单文件；双官方插件预置含依赖 `.tgz` 随 `extraResource` 离线秒装 | 前端 `warren-plugin://` 仅入口 `app.js?v=<digest>` 带参数，子模块静态 `import './ui/*.js'` 永久命中浏览器旧 Module Map；主窗与 `PopoverHost` 双份运行时分裂；第三方插件被静态 Tailwind + CSP `style-src` 双重锁死；开发态 `path:` 无热监听 |

### 1.2 源码与 Git 历史考古校准：幽灵 Vault 漂移（Commit `7947ff3`）

经核查仓库真实源码与 Git 历史（提交 `7947ff3`：`refactor(wave1): remove encrypted vault...`）：

1. **真实代码现状**：宿主核心原本的 `src/main/vault/*`、`src/main/plugins/api/vault.ts` 与 `vault-panel.tsx` 已在 Wave 1 被**整体移除**，`src/` 与 `bin/` 中已无任何 `safeStorage` 调用或 `vault.list / vault.fill` RPC。
2. **遗留的两处实质伤害**：
   - **安全退化**：移除 `electron-encryptor.ts` 时，[`src/main/plugins/settings.ts:93-97`](../src/main/plugins/settings.ts#L93-L97) 的 `#putSecret` 退化成了直接将插件 `type: 'secret'` 设置项以**明文**写入核心库 `warren.db` 的 `plugin_values (scope='secret')` 表，与 [`plugins/README.md:168`](../plugins/README.md#L168) 及“明文例外绝不扩散到账号插件之外”的硬约束直接冲突。
   - **幽灵契约误导**：[`src/main/db.ts:114-124`](../src/main/db.ts#L114-L124) 仍残留空表 `vault`；[`plugins/README.md:151`](../plugins/README.md#L151) 仍承诺不存在的 `host.vault.{listRefs, fill}`；[`plugins/account-manager/README.md:5,26`](../plugins/account-manager/README.md#L5) 与 `SKILL.md` 仍引导用户“高敏生产凭据请改用加密 Vault”。
3. **本蓝图定案（尊重减法历史，精准止血）**：
   - **不复活已被 `7947ff3` 砍掉的独立 Vault 面板与 CLI 子系统**；
   - **补回零静态 Electron 依赖的 `SecretCipher`（`src/main/plugins/secret-cipher.ts`）**，通过依赖注入调用 Electron `safeStorage` 专门加密 `warren.db` 中的 `plugin_values (scope='secret')`，确保核心库 `warren.db` 零明文秘密，且单键解密异常局部降级不吞没整条插件；
   - **保留 `'vault.fill'` 权限标识符不变**（维持 `apiVersion: "4"` 向后兼容，专门门控 `host.browser.fillSecret`，UI 标签校准为「受控秘密填入页面」），清扫全仓指向不存在的 `vault.list / host.vault.listRefs` 的幽灵描述，并在 `db.ts` 注释标明 `vault` 表为 `7947ff3` 历史废弃空表。

### 1.3 诚实安全定位与明确不做清单（Non-Goals & De-Scoping）

- **诚实定位同 Realm 渲染层边界（严守 `AGENTS.md` 硬约束 #1 与 H1/M8/M11 纵深防线）**：默认模式下插件前端与宿主共享渲染进程 JS Realm 与 DOM 树以零拷贝复用 React 与 `app.ui`。PA2 收口 `window.envApi`（无 `.bind` 暴露）、按插件签发能力令牌防混淆代理、浅冻结 `PLUGIN_UI`（及 `PLUGIN_UI.toast`，不递归冻结 React 组件对象以免破坏 Dev Fast Refresh）与收紧 `app.shell.*` **属于防止误用与机会主义直调的「减速带」，绝不谎称同 Realm / 同 DOM 树能阻挡蓄意原型污染或全局捕获监听的恶意代码**。真正的安全边界全部下沉到**主进程 + 独立 `OverlayHost` `webContents`（不加载任何插件代码）**：① 审批确认仅接受 `OverlayHost` 自身 `webContents` 携带一次性 `approvalNonce` 的专属 `overlay:approvalResolve`；② 主窗已挂载非官方 `app` 插件时，主窗发起的高危治理 IPC 必须经 `OverlayHost` 二次原生确认；③ `type: 'secret'` 与代理密码录入一律走独立 `OverlayHost` 表单（防同 Realm `input` 捕获嗅探，M8）；④ `app.shell.openForm` 强制展示宿主不可覆盖的「来自插件」身份横幅（防钓鱼表单，M11）。
- **本轮明确砍掉 4 项过度设计（保持克制，聚焦高确定性收益）**：
  1. **不把 `uiIsolation: 'iframe'` 塞入 PW1–PW3**：当前无不可信第三方 UI 商店需求，跨源 iframe 双栈契约留入 §8 远期备选 RFC，不拖慢主线安全止血。
  2. **不开放 `host.net.{upsertRule, removeRule}`**：[`src/main/net/interceptor.ts:53-59`](../src/main/net/interceptor.ts#L53-L59) 挂 `ses.protocol.handle` 会令整个环境共享 `Session`（含 `Person Space`）全局跳过 Chromium CORS 检查；PW2 仅交付强隔离 `host.net.fetch`。
  3. **不另造 12 个平行布局组件**：[`src/renderer/lib/plugin-ui.ts`](../src/renderer/lib/plugin-ui.ts) 已有 60+ 产品组件，PB4 仅开放 `warren.styles`（配合 CSP `style-src` 放行）、收紧现有 `PluginUi` TS 类型并补 `SimpleMenu / SimpleSelect` 两个防 `@base-ui/react` 白屏薄封装，严守视觉单源。
  4. **不引入 `--in.<field>=<val>` 动态 CLI flag**：避免破坏 [`bin/commands.mjs`](../bin/commands.mjs) 静态白名单校验与布尔/数字类型强校验，统一走 `--input=-`（stdin JSON）+ `inputSchema`。
- **不升 `apiVersion: "5"`、不建在线插件市场、不强迫极简纯 ESM 插件引入编译步骤**。

### 1.4 第三方成熟库引入准入矩阵与零依赖红线（遵守 `docs/DEPENDENCY-POLICY.md`）

在严守 [`docs/DEPENDENCY-POLICY.md`](DEPENDENCY-POLICY.md)（禁 `"latest"` / `"*"`、禁 GPL/AGPL Copyleft、对齐 Electron 45 内置 Node 24、全过 `npm run check`）的前提下，本蓝图**拒绝在安全边界、流式 HTTP/解压、JSON Schema、跨平台原子写监听与 SemVer 解析上手搓脆弱轮子**，精准引入以下 6 个经大规模生产验证的成熟库：

| 引入包名与受控版本 | 归属段 | 许可证 | 原生 C++ 依赖 | 赋能模块与替代的自研脆弱逻辑 | 打包与运行时兼容核验 |
|---|---|---|---|---|---|
| **`ipaddr.js`** (`^2.3.0`) | `dependencies` | `MIT` | 零（0 传递依赖，自带 `.d.ts`） | **PB2 `net-guard.ts`**：替代手写 IPv4/IPv6 位运算，使用 `ipaddr.process()` 自动还原 `::ffff:0:0/96` 映射地址，并用 `.range() !== 'unicast'` + `parseCIDR` 覆盖 RFC1918、CGNAT、ULA、Link-Local、6to4、Teredo、NAT64、`::/96`（IPv4 兼容）与 `100::/64` | 纯 JS 单模块，直通 `node --test` 与 Vite 主进程打包 |
| **`undici`** (`^7.x`) | `dependencies` | `MIT` | 零（Node 官方 Fetch 引擎，内联 WASM `llhttp`，自带 `.d.ts`） | **PB2 `api/net.ts`**：替代手写 `node:http(s)` + `node:zlib` 流式解压，使用 `new Agent({ connect: { lookup: pinnedLookup } })` + `undici.fetch(..., { redirect: 'manual', dispatcher })`（移除 v7 已废弃的 `maxRedirections` 参数，M7）实现连接级 DNS IP Pinning、单环境 `trustedCa` 注入、TLS SNI 保持、标准 `gzip/deflate/br/zstd` 解压及同构 `ReadableStream` | `vite.main.config.mjs` 声明 `external: ['electron', /^node:/]`，确保主进程打包 `.vite/build/main.cjs` 零 `node:sqlite` CJS 告警 |
| **`ajv`** (`^8.18.0`) | `dependencies` | `MIT` | 零（传递依赖全为 MIT / BSD） | **PC1 `schema-validator.ts` & `package.ts`**：替代手写简化参数校验器，在主进程提供标准 JSON Schema Draft-07/2020-12 安装期元校验（`validateSchema`）与运行期编译缓存校验 | **严格限主进程 `src/main/plugins/` 使用**，禁入 `src/renderer/**`，100% 守住渲染层 CSP `script-src 'self' warren-plugin:`（零 `unsafe-eval`） |
| **`chokidar`** (`^4.0.3`) | `dependencies` | `MIT` | 零（v4 已彻底移除 `fsevents` 原生模块，仅依赖 `readdirp`） | **PC3 `dev-watcher.ts`**：替代裸 `fs.watch` + 手写定时器，内置 `awaitWriteFinish` 写稳态检测与 `followSymlinks: false`，根治编辑器/打包器 `write-temp + rename` 原子保存半写报错与软链死循环 | 纯 ESM/JS，零 `electron-rebuild` 负担，兼容 `asar: true` |
| **`semver`** (`^7.7.x`) + **`@types/semver`** (`^7.7.x`) | `dependencies` / `devDependencies` | `ISC` / `MIT` | 零 | **PB3 `package.ts` & `updates/compare.ts`**：替代原本仅认 `>=x.y.z` 的正则捷径与截断预发布号的版本比较，完整支持 SemVer 2.0 区间（`^0.3.5`、`~0.3.5`、`>=0.3.0 <1.0.0`）与预发布号优先级 | 纯 JS，直通 `node --test` 单测链 |
| **`esbuild`** (`^0.28.2`) | `devDependencies` | `MIT` | 平台预编译二进制（仅开发期） | **PC3 `warren plugin create` 脚手架与插件构建**：替代脆弱的手写正则/括号计数拼接脚本，毫秒级编译插件后端 `.ts -> server.js`（CJS 单文件，兼容 `node:vm`）与前端 `.tsx -> app.js`（ESM，`jsxFactory: 'app.h'`，零第二份 React）。注：因 `vite@8.4.0` 声明 `peerOptional esbuild@"^0.27.0 || ^0.28.0"`，实际对齐选用 `^0.28.2` 明确语义化版本 | 仅存在于开发期与脚手架模板 `devDependencies`，**零字节进入 `Warren.app` 分发包** |

- **三条严禁引入第三方依赖的架构红线（由 `check-doc-contracts.mjs` 自动守门）**：
  1. **`bin/**/*.mjs` 永久保持 100% 零第三方依赖（仅准 import `node:*` 与 `bin/` 内部相对路径）**：W5 F24 通过 `extraResource: ['./bin']` + `ELECTRON_RUN_AS_NODE=1` 让独立 CLI 直接在 `Contents/Resources/bin/warren.mjs`（位于 `app.asar` 外部，无 `node_modules`）运行；一旦 `bin/` 引入任何第三方包，无 Node 用户机器上的 `warren` CLI 将立即崩溃。
  2. **生产运行时零 `node-gyp` 原生 C++ 插件**：数据库与密钥加密继续使用 Node 24 内置 `node:sqlite` 与 Electron 内置 `safeStorage`，确保 `forge.config.cjs` 的 `rebuildConfig: {}` 与 `OnlyLoadAppFromAsar: true` Fuse 零退化。
  3. **不引入 `node-tar`（`BlueOak-1.0.0` 许可证且依赖树冗长）**：继续复用 W5 F22 受控系统 `tar` 解包，并在 `source.ts#extractArchive` 解包后追加 `lstat + realpath` 软链越界扫描（发现指向 `packageDir` 外的软链/硬链立即中止抛 `PLUGIN_ARCHIVE_UNSAFE_LINK`），零新许可证风险。

---

## 2. 十二项实证问题全景索引（PA1–PA4 · PB1–PB5 · PC1–PC3）

| 编号 | 级别 | 维度与问题标题 | 基线源码实证入口 | 计划波次 |
|---|---|---|---|---|
| **[PA1](#pa1)** | **P0** | 信任边界｜RPC 敞开 `install / grant / config.set(w2Path RCE) / uninstall(purge)` 无门控侧门，且缺单插件生命周期互斥锁 | [`src/main/rpc/plugin.ts:23-95`](../src/main/rpc/plugin.ts#L23-L95)、[`whistle/package.json:270`](../plugins/whistle/package.json#L270) | **PW1** |
| **[PA2](#pa2)** | **P0** | 渲染收口｜`window.envApi` 全局裸露、`PLUGIN_UI` 未冻结、`app.shell.openTab` 免权启环境开页、`events.emit` 可伪造宿主审计事件 | [`preload.ts:153`](../src/preload/preload.ts#L153)、[`plugin-runtime.ts:165`](../src/renderer/lib/plugin-runtime.ts#L165)、[`api/events.ts:18`](../src/main/plugins/api/events.ts#L18) | **PW1** |
| **[PA3](#pa3)** | **P0** | 前端运行时｜ESM 子模块缓存永不失效、主窗+Popover 双运行时分裂、异步 `register` 丢面与 `plugin:run` 广播风暴 | [`plugin-runtime.ts:190,279,352`](../src/renderer/lib/plugin-runtime.ts#L279)、[`popover-root.tsx:361`](../src/renderer/app/popover-root.tsx#L361)、[`ipc-routes.ts:509`](../src/main/ipc-routes.ts#L509) | **PW1** |
| **[PA4](#pa4)** | **P0** | 秘密与取消｜`secret` 设置在 `warren.db` 明文落盘；调用超时连坐 `SIGKILL` 整进程或软取消遗留主进程 `withLease` 僵尸锁 | [`settings.ts:93`](../src/main/plugins/settings.ts#L93)、[`runtime-base.ts:597`](../src/main/plugins/runtime-base.ts#L597)、[`waits.ts:94`](../src/main/browser/waits.ts#L94) | **PW1** |
| **[PB1](#pb1)** | **P1** | 目标与输入｜`27/34` 个 `host.browser` 方法未接双 Space/`PageKey`、漏包 `withInputContext` 且存在 4 处可选参数位冲突 | [`plugins/api/browser.ts:83-318`](../src/main/plugins/api/browser.ts#L83-L318)、[`host-read.ts:62`](../src/main/plugins/host-read.ts#L62) | **PW2** |
| **[PB2](#pb2)** | **P1** | 受控网络｜`network.fetch` 为空壳权限；接入环境 `ses.fetch` 若漏 `credentials:'omit'` 与 IP Pinning 将致 Cookie 泄露与 SSRF | [`permissions.ts:50`](../src/shared/permissions.ts#L50)、[`plugins/api/net.ts:6`](../src/main/plugins/api/net.ts#L6) | **PW2** |
| **[PB3](#pb3)** | **P1** | 契约失真｜幽灵 Vault 文档、`deactivate/dispose` 错名、跨窗 `commandBarAction.onTrigger` 丢弃、`shortcut` 硬编码绑死 `⇧⌘L` | [`index.d.ts:350,569`](../packages/plugin-sdk/index.d.ts#L350)、[`overlay-command-bar.tsx:348`](../src/renderer/app/overlay-command-bar.tsx#L348)、[`browser-shortcuts.ts:57`](../src/main/browser-shortcuts.ts#L57) | **PW2** |
| **[PB4](#pb4)** | **P2** | 第三方样式｜CSP `style-src` 拦截 `warren-plugin:` 且 Tailwind 静态扫描锁死内置包，第三方插件无样式、`PluginUi` 缺强类型 | [`src/renderer/index.html:8`](../src/renderer/index.html#L8)、[`globals.css:30`](../src/renderer/globals.css#L30)、[`index.d.ts:419`](../packages/plugin-sdk/index.d.ts#L419) | **PW3** |
| **[PB5](#pb5)** | **P0/P1** | 副作用孤儿｜停用/卸载/提权降级未回退环境 `proxy` 致断网、`unbind` 可误清用户手工代理、删环境缺 `env.removed` 精确清理 | [`whistle/host.mjs:166`](../plugins/whistle/host.mjs#L166)、[`whistle/lib/instances.mjs:414`](../plugins/whistle/lib/instances.mjs#L414)、[`installer.ts:399,455`](../src/main/plugins/installer.ts#L399) | **PW1 & PW2** |
| **[PC1](#pc1)** | **P1** | Agent 体验｜CLI `plugin config <id> set` 秘密被迫走明文 `argv`、命令缺 `inputSchema`、Skill 合成存在 UTF-8 截断乱码与嵌套围栏绕过 | [`bin/commands/plugin.mjs:189,321`](../bin/commands/plugin.mjs#L321)、[`bin/commands.mjs:523`](../bin/commands.mjs#L523)、[`composer.ts:81,239`](../src/main/skills/composer.ts#L81) | **PW2** |
| **[PC2](#pc2)** | **P2** | 用户治理体验｜`confirm` 权限无法单项撤销（且与 `auto` 策略冲突）、改设置强杀重启、`PPID=1` 的 `w2` 守护进程内存漏统计 | [`plugin-card.tsx:494`](../src/renderer/features/plugins/plugin-card.tsx#L494)、[`lifecycle.ts:703`](../src/main/plugins/lifecycle.ts#L703)、[`memory-monitor.ts:258`](../src/main/memory-monitor.ts#L258) | **PW3** |
| **[PC3](#pc3)** | **P2** | 开发者体验｜本地 `path:` 修改需反复全量重装；直链开发若混用 `dirFor` 卸载会 `rm -rf` 删源码仓；macOS TCC 与 `fs.watch` 缺护栏 | [`installer.ts:476-482`](../src/main/plugins/installer.ts#L476-L482)、[`source.ts:226`](../src/main/plugins/source.ts#L226)、[`bin/commands/plugin.mjs:67`](../bin/commands/plugin.mjs#L67) | **PW3** |

---

## 3. 目标架构与六大核心契约

```mermaid
flowchart TB
  subgraph Renderer["渲染层（主窗全量挂载 / Popover 按需单插件挂载 & 跨插件切窗重置）"]
    Claim["host-bridge.ts (getHostEnvApi)\n零 .bind Proxy & HMR 承接 & 编译期门控测试桩"]
    HostUI["Warren 宿主 UI\n独占受控 IPC + 冻结 PLUGIN_UI + OverlayHost 秘密录入"]
    PluginESM["插件前端 ESM + Scoped CSS\nwarren-plugin://id/_v/rev/{app.js, style.css}"]
    Claim --> HostUI
    HostUI -->|"注入按插件签发 capabilityToken 的 app.{rpc,host,shell,ui}"| PluginESM
  end

  subgraph Main["主进程插件内核（src/main/plugins/ · 锁外审批 + 门面 withPluginLock + 内层 *Locked）"]
    Gate["PluginApprovalGate\n可执行代码无条件必审 + approvalNonce 独立确认 + 连接绑定撤卡"]
    Cipher["SecretCipher (注入式 safeStorage)\nsecure_delete+VACUUM + list() 零解密缓存 + 单键容错"]
    Own["PluginOwnershipLedger\nproxy/ca_before_plugin 快照恢复 + networkGen 串行同步 + env.removed"]
    BrowserAPI["resolvePluginBrowserCall\n31 项页面 API 统一 Space 免锁 + PageKey + withInputContext"]
    NetAPI["受控 host.net.fetch\nundici v7 IP Pinning(含纯CA环境) + 回环代理归属/管理域黑名单"]
    SchemaVal["Schema & SemVer & Watcher\najv 入参校验 + semver 引擎区间 + chokidar 稳态热监听"]
    ShortcutReg["PluginShortcutRegistry\nNSMenu 指纹 diff + WebContents/DevTools 按键路由"]
  end

  subgraph Worker["可取消插件子进程（utilityProcess / child_process）"]
    Cancel["全链路 AbortSignal + cancelledIds\n阻断孤儿续体重拿租约 + 原子输入保护 + Worker 1.5s 软取消"]
    SB["sandbox worker (node:vm, 防误用非安全边界)"]
    HS["host worker (Node ESM + reportExternalPids 归因 PPID=1 守护进程)"]
    Cancel --> SB & HS
  end

  PluginESM --> Gate
  Gate --> Cipher & Own & BrowserAPI & NetAPI & SchemaVal & ShortcutReg
  Gate <-->|"多路复用 IPC + 同步取消传播 + epoch/disposed 守卫"| Cancel
```

### 3.1 契约一：HMR / 单测无损的渲染层一次性领牌与 `app.shell` 主进程鉴权

> **双重底层约束**：① Electron `contextIsolation: true` 下 `contextBridge.exposeInMainWorld` 属性为 `configurable: false` 不可 `delete`，必须在 preload 内做单次领牌；② 开发态 Vite HMR 会重跑渲染层模块，且 `tests/ui/setup.ts` 每个 `afterEach` 会重装 `window.envApi` mock——因此**严禁导出模块首次求值写死的裸常量**，必须通过支持 HMR 承接与测试动态转发的桥接器访问。

```ts
// 1) src/preload/preload.ts —— 隔离上下文内单次发放，领后锁死
let claimed = false;
contextBridge.exposeInMainWorld('__warrenClaimEnvApi', (): EnvApi => {
  if (claimed) {
    throw new Error('ENV_API_ALREADY_CLAIMED: privileged host bridge already claimed');
  }
  claimed = true;
  return api;
});
```

```ts
// 2) src/renderer/lib/host-bridge.ts —— 在 src/renderer/main.tsx 第一行静态导入（早于任何动态 import）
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
  // 编译期严格门控：生产构建时 import.meta.env.MODE !== 'test'，本分支被静态删除（0 字节残留），
  // 彻底杜绝生产态同 Realm 插件在 window 上挂伪造 __WARREN_TEST_ENV_API__ 劫持宿主出站明文 IPC！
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

// Proxy 薄门面（H1 加固）：contextBridge 暴露的函数不依赖 `this`，直接索引返回，
// 绝不调用可被同 Realm 插件覆写的 `Reflect.get` 或 `Function.prototype.bind`（堵死 3 行覆写 bind 窃取特权 EnvApi 的侧门）
export const hostEnvApi: EnvApi = new Proxy({} as EnvApi, {
  get(_target, prop) {
    return getHostEnvApi()[prop as keyof EnvApi];
  },
});

// 模块首帧立即领走 preload 令牌（若处于真实 Electron 窗口且尚未领取）
if (
  import.meta.env.MODE !== 'test' &&
  typeof window !== 'undefined' &&
  typeof window.__warrenClaimEnvApi === 'function' &&
  !cachedProdApi
) {
  getHostEnvApi();
}
```

- **彻底封堵同 Realm 附属越权口与混淆代理（H1 / M1 / M8 / M11）**：
  1. **浅冻结 `PLUGIN_UI` 顶层容器**：`src/renderer/lib/plugin-ui.ts` 对 `PLUGIN_UI` 顶层对象及 `PLUGIN_UI.toast` 子对象执行 `Object.freeze`（禁止递归冻结内部 React 组件函数属性，保持 Vite Fast Refresh 兼容），阻止插件代码覆写共享组件导出槽位。
  2. **按插件签发能力令牌防混淆代理（Confused Deputy）+ `app.shell.*` 下沉主进程鉴权（H1）**：
     - 主进程在向对应 `webContentsId` 返回 `plugin:list` 时，为每个已启用前端插件 `(webContentsId, pluginId, rev)` 签发随机不可预测的能力令牌（`capabilityToken`，仅缓存在主进程内存映射并传入渲染层 `createApi` 闭包，不暴露给其他插件）。
     - 删除 [`plugin-runtime.ts:165-174`](../src/renderer/lib/plugin-runtime.ts#L165-L174) 中免权限直调 `tabCreate` + `start` 的代码；`plugin:shellOpenTab`、`plugin:shellHighlight`、`plugin:rpc`、`plugin:hostRead` 全部改为提交 `capabilityToken`——主进程按 `(event.sender.id, capabilityToken)` 反查真实 `pluginId`（**不再信任渲染层明文自报的 `pluginId`**，彻底封堵插件 A 冒充 `com.warren.accounts` 以 `caller: 'ui'` 跨插件调 `reveal` 窃取明文密码！）。
     - 主进程强制校验反查出的 `pluginId` 已启用：`shellOpenTab` 要求插件**已获授 `'browser.navigate'` 权限**，且 `url` 解析后协议仅限 `'http:' | 'https:'`（严禁 `javascript:`、`file:`、`warren://` 内部特权页）；若目标环境尚未运行，**仅当插件同时获授 `'environment.write'` 时才允许先拉起环境**，否则直接报 `ENV_NOT_RUNNING`；`shellHighlight` 要求插件**已获授 `'browser.dom.read'` 权限**。
  3. **非官方 `app` 插件挂载时的主进程二次原生确认 + 防钓鱼 `openForm`（H1 / M11）**：
     - 当主窗口当前已挂载任意非官方（非内置 bundled 官方摘要白名单）`app` 前端插件时，来自主窗渲染层的敏感治理 IPC（`settings:set` 安全策略字段、`plugin:install`、`plugin:update`、`plugin:enable` 可执行代码类、`plugin:grant`、`plugin:configSet` host 插件、`plugin:uninstall` 带 `purgeData`）必须再经过一次 **`OverlayHost` 原生确认卡**（独立 `webContents`，不加载任何插件代码），防止同 Realm 恶意前端借宿主跳板静默提权。
     - 插件调 `app.shell.openForm` 打开的 `OverlayHost` 表单，顶部强制渲染宿主不可覆盖的「来自插件：`<plugin.name>` (`<plugin.id>`)」来源横幅，在视觉层级与文案上与系统安全审批卡严格区分（M11）。
  4. **`events.emit` 命名空间强隔离与真实 `actor` 透传（M1）**：[`src/main/plugins/api/events.ts:18-23`](../src/main/plugins/api/events.ts#L18-L23) 校验 `subType` 匹配 `/^[a-zA-Z0-9_-]{1,32}(\.[a-zA-Z0-9_-]{1,32}){0,3}$/`（允许点号分层子事件名如 `'control.acquired'`，与 `plugin.<id>.control.acquired` 验收严格自洽），`HostApiDeps.record(type, message, actor)` 增补 `actor` 参数，主进程强制写为 `type = "plugin." + pluginId + "." + subType`、`actor = ctx.caller() === 'ui' ? 'human' : 'agent'`，禁止插件伪造宿主核心审计事件或篡改操作者身份。

### 3.2 契约二：防重入死锁的单插件互斥锁、按可执行代码分级的 `PluginApprovalGate` 与热路径零解密 `SecretCipher`

- **单插件生命周期异步互斥锁（`withPluginLock(pluginId, fn)`）与防重入死锁铁律（B3）**：
  - 在 `PluginHost` 维护 `Map<string, Promise<unknown>>`。**`withPluginLock` 只加在最外层门面入口**（`PluginHost` 的公开方法、RPC/IPC 处理器、`dev-watcher` 回调、`lifecycle.ts` 的 `#handleCrash → #autoReconnect` 崩溃重连定时器），锁内一律调用**无锁的内部实现**（`#disableLocked / #reloadLocked / #activateLocked` 等）。`InstallerDeps` 注入给 `PluginInstaller` 的 `disable / reload / activate` 必须绑定 `*Locked` 无锁内部版本，**严禁**回调 `PluginHost` 门面公开方法（根治 `setSetting → reload`、`uninstall → disable`、`install/update → disable` 自排自后的永久死锁！）。
  - 使用 `AsyncLocalStorage<Set<string>>` 做同步/异步全链重入检测：检测到同一 `pluginId` 在当前异步调用链中重复调用 `withPluginLock(id)` 时**立即抛出 `PLUGIN_LOCK_REENTRANT`**（单测与开发态硬拦截）。加锁顺序铁律：`pluginLock` 内**不得**等待同一插件 worker 的业务调用（`dispose` 带 `1.5s` 硬超时属唯一例外），且**不得**嵌套获取另一个 `pluginId` 的锁。
  - **锁外审批 + 指纹复验 + 同产物原子提交防 TOCTOU 硬铁律（H2 / M4 / M12）**：
    1. **`approvalGate.request(...)` 一律在 `withPluginLock(id)` 锁外执行**！严禁持锁等待长达 45s 的人工审批，确保在 Agent 请求挂起待批期间，人类在 UI 点击「停用」或「卸载」该插件（`'trusted-ui'`）可 0ms 立即拿锁生效。
    2. **`prepare` 资源限流与三段式同产物提交**：针对 `agent-rpc` 触发的 `prepareInstall`，设置全局并发信号量 `= 1`、最大排队上限 `= 2`、单 RPC 连接限流 `<= 3 次/分钟`，归档 `.tgz` gunzip 走异步流/worker 解压不阻塞主线程（M4）；官方内置来源直接复用 W5 `previewOfficialPlugin` 零副作用元数据。阶段一（锁外）解包至 `.staging` 唯一临时目录并计算含 `node_modules` 文件内容哈希（按 `mtime + ino + size` 缓存加速，M12）的真实 `preparedDigest` 与审批前快照指纹 `ApprovalFingerprint = { existed, installedDigest, runtime, granted, revoked, enabled, policy, preparedDigest }`；阶段二（锁外）基于该不可变 `prepared` 元数据弹出审批卡；阶段三（获批后入 `withPluginLock(pkg.id)`）**逐字段复验 `ApprovalFingerprint`**（任一字段漂移即拒提交并返 `PLUGIN_APPROVAL_STALE`），通过后将同一个 `prepared` 目录搬入 `managedDir`（同文件系统优先原子 `fs.rename`，跨设备 `EXDEV` 回退 `cp`，M12），**激活前对 `managedDir` 重算摘要并与 `preparedDigest` 比对**（失配立即回滚并报 `PLUGIN_PREPARED_TAMPERED`），最外层 `try / finally` 无条件执行 `cleanupPreparedPlugin(prepared)` 零 `.staging` 残留。
- **全覆盖、防自批、非抢占、连接绑定的 `PluginApprovalGate`（`src/main/plugins/approval-gate.ts`，B1 / B2 / H1 / H2 / M10）**：
  1. **按「是否引入或改变可执行代码」判定的高敏 RPC 动作集**（当 `adminCaller === 'agent-rpc'` 时触发；RPC 层彻底删除 `plugin.install` 的 `displaySource` 参数，`plugin.update` 的 `stagedSource` 仅对 `'trusted-ui'` 开放，`agent-rpc` 传入直接报 `PLUGIN_PARAM_FORBIDDEN`；`recordedSource` 一律取真实 `prepared.source`；全部插件安装/更新/卸载审计事件 `actor` 从 `adminCaller` 真实派生为 `'agent' | 'human'`，B2）：
     - **无条件必审（即使 `pluginPolicy === 'auto'` 也绝不豁免，必须人工确认）**：① 任何引入可执行代码或同 Realm 前端的 `plugin.install` / `plugin.enable`——即 **`runtime ∈ {'host', 'sandbox'}`**（`node:vm` 暴露外层构造器非安全边界，`sandbox` ≡ 可执行任意代码，B1）或**清单声明了 `app`**（前端 ESM 与宿主同 Realm，B1）；② **任何 `preparedDigest !== installedDigest`（含清单与权限完全不变仅代码/依赖改变，B2）或发生 `sandbox -> host` / 新增 `app` 提权的 `plugin.update`**（审批卡必须展示 `旧摘要 → 新摘要`、真实 `prepared.source` 及来源是否与原安装记录一致）；③ 修改 `runtime: 'host'` 插件的任意 `plugin.config.set`（彻底堵死篡改 Whistle `w2Path` / `allowSystemW2` RCE）；④ `plugin.devLink` 挂载外部源码目录（持久代码执行通道，审批卡强制红色警告「批准后该目录未来的任何文件修改都将以你的系统账户身份自动热加载执行」，M10）；⑤ `plugin.uninstall(..., { purgeData: true })` 永久销毁插件数据。
     - **强制不可折叠红色风险揭示（B1）**：所有可执行代码类审批卡顶部固定展示红色警示文案：「此插件的代码将以你的系统账户身份运行（sandbox 仅防误用，不防恶意代码）」；若清单带 `app`，额外醒目提示：「其界面代码运行在 Warren 主界面上下文中，可调用界面能力」。
     - **`pluginPolicy === 'auto'` 唯一允许豁免的范围**：仅限对**已在册且代码摘要已获批未变**的插件执行 `confirm` 层权限变更（`plugin.grant` / `plugin.revoke`）、`plugin.setSkillExposed` 以及 `sandbox` 插件非代码路径类的 `plugin.config.set`（当 `pluginPolicy !== 'auto'` 时，以上四项同样必审）。
  2. **独立 `OverlayHost` 一次性 `approvalNonce` 专属确认通道（防同 Realm 自批，H1）**：
     - 审批卡的确认结果**只接受 `OverlayHost` 自身独立 `webContents` 发起**、且携带主进程为该次审批单次签发的 `approvalNonce = crypto.randomUUID()`（仅下发给 `OverlayHost`）的专属 IPC `overlay:approvalResolve`；通用 `overlay:resolve` 若在当前挂起 `kind === 'pluginApproval'` 时被主窗或其他渲染进程调用，一律视为拒绝并告警，彻底阻断主窗代码调 `resolveOverlay({ approved: true })` 自批审批卡。
  3. **非抢占 FIFO 排队、含摘要单飞合并与 RPC 连接生命周期绑定（H2）**：
     - `PluginApprovalGate` 维护独立 FIFO 审批队列，**单飞合并键必须包含产物摘要 `(actionKind, pluginId, canonicalArgs, preparedDigest)`**（杜绝两次安装期间篡改源目录却共用同一审批 Promise 放行异产物！）；当 `overlayHost.isOpen === true` 时在队列中非抢占等待，绝不冲掉用户正在编辑的新建环境表单；若审批卡被 `⌘K` 顶掉返回 `null`，安全判为 `PLUGIN_APPROVAL_DENIED` 并在浮层关闭后继续泵出后续队列。
     - **绑定发起方连接与截止时间（防迟到批准）**：审批请求绑定 RPC socket `close` / `AbortSignal`——一旦 CLI 超时退出断开连接，若该单飞组无其他存活等待连接，主进程**立即关闭撤回审批卡并终止后续提交**；CLI 请求携带 `deadlineAt` 时，审批等待上限取 `min(45_000, deadlineAt - Date.now() - 2_000)`，确保 CLI 精确拿到 `PLUGIN_APPROVAL_TIMEOUT`。
  4. **隐藏态与后台态分级策略（严守零抢焦点铁律）**：
     - `process.env.WARREN_BACKGROUND === '1'` 或主窗口不存在/已销毁：**0ms 立即拒绝**，返回 `PLUGIN_APPROVAL_REQUIRED_HEADLESS`；
     - 桌面会话主窗处于隐藏到托盘（`!win.isVisible()`）或最小化（`win.isMinimized()`）：**绝不调用 `win.show(); win.focus()` 抢前台焦点**；发防抖系统 `Notification` + `app.dock?.bounce('informational')`，监听主窗 `show / restore` 恢复可见即刻展示审批卡，`15_000ms` 内未唤起窗口快速失败返回 `PLUGIN_APPROVAL_WINDOW_HIDDEN`。
- **零静态 Electron 依赖、WAL/空闲页零明文残留且热路径零解密的 `SecretCipher`（`src/main/plugins/secret-cipher.ts`，H4 / M8）**：
  - 定义纯 TS 接口 `SecretCipher { isAvailable(): boolean; encrypt(plain: string): string; decrypt(cipherText: string): string; }`，**文件内严禁 `import 'electron'`**；由 `main.ts` 在 `app.whenReady()` 后注入 `safeStorage` 实现，单测注入确定性 AES-256-GCM cipher。当 `cipher.isAvailable() === false` 时，写入 secret 直接拒绝并报 `SECRET_STORAGE_UNAVAILABLE`，存量明文只读不迁移并在 UI 持续告警。
  - **SQLite 物理擦除防 WAL / Freelist 明文残留（H4）**：`db.ts` 建连后默认开启 `PRAGMA secure_delete = ON`；卸载/覆盖清除 secret 或完成存量明文迁移后执行 `PRAGMA wal_checkpoint(TRUNCATE)`，首次存在存量明文 secret 迁移完成后额外执行一次 `VACUUM`，确保 `strings warren.db*` 零历史明文残留。
  - **热路径 `list() / decorate()` 永不解密 + 内存哈希缓存 + 独立 `OverlayHost` 录入面（H4 / M8）**：
    - `installer.list() / one() / decorate()` **严禁调用 `cipher.decrypt()`**（根治签名变更后每次 UI 刷新同步弹出 macOS 钥匙串授权框阻塞主线程！）：`configured` 仅由存储值存在性结合内存 `#decryptionFailedCache` 计算；真实 `decrypt` **只发生在 `app.whenReady()` 之后的 worker 激活与 `host.settings.get()` 两处**，成功明文与 `decryptionFailed` 状态均按 `(pluginId, key, sha256(ciphertext))` 缓存在主进程内存中；单键解密失败绝不外抛吞没整条插件，仅标记 `{ configured: false, decryptionFailed: true }` 并对 worker 返回 `undefined`。
    - 主窗 `PluginCard` 的 `type: 'secret'` 字段与环境代理密码不渲染主窗明文 `<input>`，统一点击唤起 **`OverlayHost` 独立录入表单**（独立 `webContents`）提交，杜绝同 Realm 插件挂全局 `input` 捕获监听器嗅探密钥（M8）。

### 3.3 契约三：保留前缀 `/_v/<rev>/` 协议（防目录碰撞与版本混载）、双窗口隔离按需挂载与 CSP 样式放行

- **保留前缀 `/_v/<rev>/` 协议路径与 `409` 版本一致性守卫（`src/main/plugin-protocol.ts`，M3）**：
  - URL 形态：`warren-plugin://<pluginId>/_v/<rev>/<relativePath>`（同时兼容无 `/_v/<rev>/` 的旧静态图标路径；安装/校验期拒绝包内存在顶层 `_v` 目录或文件，彻底消除包内合法 `v/` 目录与版本前缀的路径歧义）。
  - 严格路径与 `rev` 校验：`rev` 必须匹配 `/^[a-zA-Z0-9._-]{1,80}$/` 且 `<relativePath>` 非空，否则直接返回 `400 Bad Request`（严禁相对路径为空时静默回落 `plugin.app`）。
  - **防新旧版本子模块混载（`409 Conflict`）**：非 `dev` 模式下若请求 `rev !== plugin.digest`（或 `dev` 模式下 `rev !== currentDevRev`），协议处理器立即返回 **`409 Conflict`**（绝不把新版磁盘文件返回给旧 `rev` 模块的动态 `import()` 造成跨代代码混载），渲染层捕获后触发该插件整包重挂载；因 Electron `protocol.handle` 不进 Chromium HTTP 磁盘缓存，响应头统一设 `Cache-Control: no-store`，依靠 URL 中的 `/_v/<rev>/` 使浏览器 ES Module Map 在换版时 100% 精确失效重拉。
  - **收紧 `allowedCorsOrigin`**：移除 `origin === 'null'` 的宽泛放行（仅保留 `APP_PROTOCOL_ORIGIN`、开发态 `localhost:5173 / 127.0.0.1:5173` 及同插件自身 `warren-plugin://${id}`）。
- **主窗口 vs `PopoverHost` 子窗口差异化运行时与跨插件切窗 Realm 清理（M2）**：
  1. **主窗口（`surfaceMode: 'main'`）**：按 `plugin.id` 增量挂载全部已启用前端插件，维护 `mountedMap = Map<pluginId, { rev, surfaces, styleEls, cleanup }>`；`(enabled, rev, hasUiMount)` 未变时不重跑 `register(app)`；变化或停用时先 `await prev.cleanup?.()`、移除 `<link data-warren-plugin-style>`、`bundleCache.delete(oldKey)` 并清理 `envBadge`。
  2. **`PopoverHost` 子窗口（`surfaceMode: 'popover'`）与跨插件切窗重置（M2）**：`PopoverRoot` 打开 `plugin-popover` 时**仅按需加载当前 `props.pluginId` 单个插件的 bundle**（不加载其他无关插件）；**当 `PopoverHost` 切换打开与上一次 `lastPluginPopoverId` 不同的另一个 `pluginId` 时，先执行 `webContents.reload()` 重置干净 JS Realm 再下发目标插件状态**（彻底清除上一插件在复用浮窗中可能残留的原型补丁与全局监听器，M2）；浮窗关闭隐藏时挂起 `plugin:changed` 重载，下次同插件打开时按最新 `rev` 差量同步；在 `popover` 模式下 `app.surfaces.envBadge()` 返回无副作用 no-op setter。
  3. **动态 `app.settings` getter**：`createApi` 中将 `settings` 定义为 `get settings() { return readLatestPluginSettings(plugin.id); }`，确保增量缓存跳过 `register(app)` 后，插件读取 `app.settings` 依然拿到最新值。
  4. **清理冗余广播**：移除 [`src/main/ipc-routes.ts:509-511`](../src/main/ipc-routes.ts#L509-L511) 中 `plugin:run` 外层的 `pluginsChanged` 包装。

### 3.4 契约四：全量 33+1 项 `host.browser` 精确签名表、双 Space 免锁、`PageKey` 与 `withInputContext`

- **全量盘点（`api/browser.ts` 33 项 `browser.*` + `api/net.ts` 1 项 `browser.network` = 共 34 项）**：
  - **永久拒绝（1 项）**：`browser.waitForFunction`（依赖 `denied` 层 `browser.evaluate`，始终拒绝，不进入放行矩阵）；
  - **环境级只读遥测（2 项）**：`browser.console(options?: { environmentId?: string })`、`browser.network(options?: { environmentId?: string })`（位于 `api/net.ts`，支持显式 `environmentId` 或回退 `ctx.env()`）；
  - **页面/标签级能力（31 项）**：统一经 `resolvePluginBrowserCall(ctx, targetOpts, mode: 'read' | 'write')` 调度：
    1. **空间与租约**：`caller !== 'ui'` 传 `space: 'person'` 或 `expectedKey.spaceId === 'person'` 一律抛 `SPACE_FORBIDDEN` 并锁定 `'agent'`；`caller === 'ui'` 默认取 `targetOpts?.space ?? activeSpaceId`；写动作仅在 `!(caller === 'ui' && space === 'person')` 时包裹 `withLease(envId, ...)`。
    2. **后台输入上下文（修复后台/非激活标签写动作失灵）**：全部页面交互写动作（`click / dblclick / hover / drag / fill / selectOption / focus / press / setInputFiles / acceptDialog / dismissDialog`）统一包裹 **`deps.manager.withInputContext(envId, space, resolvedTabRef, fn)`**（对齐 [`src/main/rpc/registry.ts:86`](../src/main/rpc/registry.ts#L86)），自动保障隐藏宿主挂载、焦点仿真与原生弹窗前置校验。
    3. **权威 `PageKey` 双端校验**：直接调用 W1 `TargetResolver` 获取含 `runId` 的权威 `PageKey`（纯读探测绝不唤醒睡眠标签）；传入 `expectedKey` 时在执行前与（对 `snapshot / screenshot`）执行后校验 `matchesExpectedPageKey`，失配立即抛 `TARGET_CHANGED`。

- **31 项页面级 API 无歧义固定参数位契约表**（`8 + 2 + 4 + 17 = 31` 项；严禁靠运行时猜测对象形状，前置可选业务参数缺省时若需传 `targetOpts` 必须显式传 `undefined`）：

| 分组 | 方法列表与精确签名（`TargetOpts = PluginBrowserTargetOptions`） | 兼容与消歧规则 |
|---|---|---|
| **A. 零前置参数（8 项）** | `url(opts?: TargetOpts)`、`title(opts?: TargetOpts)`、`events(opts?: TargetOpts)`、`snapshot(opts?: SnapshotOptions & TargetOpts)`、`screenshot(opts?: ScreenshotOptions & TargetOpts)`、`goBack(opts?: TargetOpts)`、`goForward(opts?: TargetOpts)`、`dismissDialog(opts?: TargetOpts)` | 原无参或单选项对象调用 100% 兼容；第 1 参固定为选项对象 |
| **B. 首参 `envId`（2 项）** | `info(environmentId?: string, opts?: TargetOpts)`、`detectLoginFields(environmentId?: string, opts?: TargetOpts)` | 保留现有双参形状，返回体增补当前页 `pageKey: PageKey` |
| **C. 首参可选值（4 项）** | `highlight(target?: TargetInput, opts?: TargetOpts)`、`waitForLoadState(state?: LoadState, opts?: WaitOptions & TargetOpts)`、`acceptDialog(promptText?: string, opts?: TargetOpts)`、`reload(opts?: NavigateOptions & TargetOpts)` | 前三项 `opts` **严格固定在第 2 参**（如 `highlight(undefined, { space: 'person' })`），杜绝把 `{ space }` 误解析为选择器或填入 `prompt()`；`reload` 原第 1 参本就是 `NavigateOptions` 对象，直接无冲突合并 `TargetOpts` |
| **D. 固定必填前参（17 项）** | `waitFor(pred, opts?: WaitOptions & TargetOpts)`、`waitForSelector(target, opts?)`、`waitForURL(matcher, opts?)`、`waitForTimeout(ms, opts?: TargetOpts)`、`waitForEvent(kind, opts?)`、`navigate(url, opts?: NavigateOptions & TargetOpts)`、`click(target, opts?: ClickOptions & TargetOpts)`、`dblclick(target, opts?)`、`hover(target, opts?)`、`drag(src, dst, opts?: ClickOptions & TargetOpts)`、`fill(target, val, opts?: FillOptions & TargetOpts)`、`selectOption(target, val, opts?)`、`focus(target, opts?)`、`press(key, opts?: TargetOpts)`、`setInputFiles(target, paths, opts?: TargetOpts)`、`openTab(url, opts?: OpenTabOptions & TargetOpts)`、`fillSecret(envId, target, val, opts?: SecretFillOptions & TargetOpts)` | `TargetOpts` 全部合并在既有末尾 `options` 对象位，现有位置参数 100% 零改动兼容 |

### 3.5 契约五：带前置快照恢复的副作用归属账本（`PluginOwnershipLedger`）与防管理域旁路的 `host.net.fetch`

- **SQLite 追加列（遵守 [`src/main/db.ts:246`](../src/main/db.ts#L246) 纯 `ADD COLUMN` 规范，H6）**：
  - `['environments', 'proxy_owner_plugin', 'TEXT']`
  - `['environments', 'ca_owner_plugin', 'TEXT']`
  - `['environments', 'proxy_before_plugin', 'TEXT']`（插件首次接管前的原始代理配置 JSON/字符串快照，防回退误置 `null` 暴露真实出口 IP）
  - `['environments', 'ca_before_plugin', 'TEXT']`（插件首次接管前的原始 CA 快照）
  - `['plugins', 'revoked', "TEXT NOT NULL DEFAULT '[]'"]`（供 §3.6 / PC2 显式撤销权限使用）
  - `['plugins', 'dev_link_path', 'TEXT']`（供 §3.6 / PC3 开发直链使用，**严禁混入 `managedDirFor`**）
- **双向归属保护、前置快照恢复与在途竞态封堵规则（H6 / M5 / M9）**：
  1. **同事务写入登记、前置快照与防误清保护**：归属检查与 `store.update` 必须在**同一同步 tick / 同一 SQLite 事务**内完成（中间严禁出现 `await`）。插件经 `host.environment.update({ id, proxy, trustedCa })` 设非空值时：若此前 `*_owner_plugin` 为 `NULL`，同事务将当前环境的原值快照进 `*_before_plugin`，并记录 `*_owner_plugin = pluginId`；当插件传 `proxy: null` / `trustedCa: null` 试图释放时，**校验当前 `*_owner_plugin === pluginId`**——通过则**恢复为 `*_before_plugin` 快照值**并清空归属与快照列，若已被人类手工修改（此时人类更新已将 `*_owner_plugin` 与 `*_before_plugin` 清为 `NULL`；且人类手工改 `proxy` 时若 `ca_owner_plugin` 非空且未显式传入 `trustedCa`，同事务自动回退受管 `trustedCa` 恢复 `ca_before_plugin`，防残留信任旧插件自签根证书，M9）或已被另一插件接管，主进程拒绝并抛 `PLUGIN_CONFIG_NOT_OWNED`。
  2. **在途代际守卫与全终态确定性恢复（H6 / M5）**：
     - `dispatchHostCall` 每次执行前及落库前同步校验 `active.disposed === false && active.epoch === currentEpoch`，失效立即报 `PLUGIN_INSTANCE_DISPOSED`（杜绝已停用/SIGKILL 插件的在途调用在回退后反向覆写）。
     - `EnvironmentManager.revertPluginManagedConfigs(pluginId)` **必须在对应 worker 确认退出（`exit` 事件）之后执行**：单事务扫描所有 `proxy_owner_plugin === pluginId` 或 `ca_owner_plugin === pluginId` 的环境，**将受管字段恢复为 `*_before_plugin` 快照值**并清空归属与快照列；随后对 `running` 与 `dormant`（含已缓存 Session）环境触发加固版 `syncSessionNetwork(envId)`。
     - **`syncSessionNetwork` 最新权威读取与单调串行化（H6 / M5）**：`syncSessionNetwork` 与 `prepareSession` 严禁使用跨 `await` 传入的旧 `config` 快照，在调 `ses.setProxy` 前一律**重新读取 `store.get(envId)` 最新配置**，并按每个环境单条 `networkGen` Promise 链串行执行；**仅当有效 `proxy` 配置实际发生改变**时，且当前 `Session` 无活跃下载（`DownloadItem.getState() === 'progressing'`，若有活跃下载则在非安全回退场景跳过断连并记事件，M5）时执行 `await ses.closeAllConnections()` 切断旧代理复用连接池。
     - 触发回退时机覆盖：① `disable(id, 'disable')`；② `uninstall(id)`；③ **`update(id)` 结束时插件未处于 `running` 态**（含提权停用或更新失败回滚激活失败）。`reload` 与保持运行的 `update` 不触发回退。
  3. **环境删除精确前缀清理（防 SQL `LIKE` 通配符误删）**：`EnvironmentManager.remove(envId)` 成功后派发 `PluginEventBus` `'env.removed'` 事件，并用 **`substr` 精确匹配**清理按环境作用域存储的插件 KV：
     ```sql
     DELETE FROM plugin_values
     WHERE scope = 'kv' AND substr(key, 1, length(?)) = ?
     -- 参数均为 `env:${envId}:`，绝不用 LIKE 避免 envId 含 `_` 或 `%` 误删邻近环境数据
     ```
  4. **收拢 Whistle 数据目录**：Whistle 默认 `WHISTLE_PATH` 新建实例统一迁入标准 `<WARREN_HOME>/core/plugin-data/com.warren.whistle/whistle`（兼容读取旧 `<WARREN_HOME>/whistle` 存量目录，并在 `purgeData: true` 时通过受管路径校验安全清理，不在 `PluginInstaller` 硬编码业务插件 ID）。
- **基于 `undici` v7 + `ipaddr.js` 五重硬化的 `host.net.fetch(url, init?)`（门控权限：`'network.fetch'`，H5 / M6 / M7）**：
  1. **防管理域旁路、防拦截器漂移的精准分流（H5）**：
     - **全路径代理管理域名硬拒绝表**：无论直连还是走环境代理，目标主机名一旦命中本地抓包代理管理/自省域名（`*.whistlejs.com`、`local.whistlejs.com`、`*.wproxy.org`、`rootca.pro`）一律硬拒绝并抛 `PLUGIN_FETCH_TARGET_FORBIDDEN`，彻底封堵经 Whistle 代理管理接口读取抓包会话 `Cookie` 绕过 `storage.cookie.read`（`denied` 层）的侧门！
     - **仅配 `trustedCa`（未配 `proxy`）的环境一律走 `undici` 直连并保留 IP Pinning（H5）**：不走 `ses.fetch`，改由主进程 `undici.Agent` 注入 `connect: { ca: [...tls.rootCertificates, envCaPem], lookup: pinnedLookup }`，既信任环境自签根证书又 100% 保留 DNS IP Pinning。
     - **有 `proxy` 环境走受控会话通道**：仅当传入 `init.environmentId` 且该环境实际配置了非空 `proxy` 时走环境会话通道。若环境代理指向回环地址（`127.0.0.0/8`、`::1`、`localhost`），**仅当 `env.proxy_owner_plugin === pluginId`（或测试构造器白名单端口）才允许发起**，否则直接报 `PLUGIN_FETCH_PROXY_FORBIDDEN`（H5）。调用 `ses.fetch` 时必须传 `{ credentials: 'omit', cache: 'no-store', redirect: 'manual', bypassCustomProtocolHandlers: true }`（**`bypassCustomProtocolHandlers: true` 防止被 `interceptor.ts` 的 `ses.protocol.handle` 劫持漂移到 `defaultSession`**）；若 Electron 45 实测 `ses.fetch` 在 `redirect: 'manual'` 返回 `opaqueredirect` 或在认证代理下因 `credentials: 'omit'` 抑制 `login` 导致 407，则无缝采用 `net.request({ session: ses, credentials: 'omit', useSessionCookies: false, cache: 'no-store', redirect: 'manual' })` 配合 `'redirect'` 与 `'login'` 事件逐跳校验 `net-guard`。
     - **未传 `environmentId` 或无 `proxy` 环境**：一律走主进程 `undici.fetch` + 受控 `undici.Agent`（`vite.main.config.mjs` 的 `rollupOptions.external` 扩为 `['electron', /^node:/]`；文档明示直连 `undici` 不读系统代理与系统钥匙串企业根证书，需配环境 `trustedCa` 或 `NODE_EXTRA_CA_CERTS`，M6）；全路径清洗请求头（剔除 `cookie / cookie2 / proxy-authorization / host`）与响应头（剔除 `set-cookie / set-cookie2`）。
  2. **基于 `ipaddr.js` 的双层规范化 IP 阻断（`src/main/plugins/net-guard.ts`，M6）**：仅允许 `http:` / `https:`（WHATWG `new URL()` 自动将十六进制/八进制 IPv4 如 `0xa9fea9fe` 规范化为点分十进制）；剥离 IPv6 `%zone` 后经 **`ipaddr.process(rawIp)`** 还原 `::ffff:0:0/96`，结合 `.range()` 与 `ipaddr.parseCIDR()` 实施双层判定：
     - **第一层 · 永久不可覆盖禁区**：`addr.range()` 命中 `'linkLocal'`（`169.254.0.0/16`、`fe80::/10`）、`'unspecified'`（`0.0.0.0/8`、`::`）、`'6to4'`（`2002::/16`）、`'teredo'`（`2001::/32`），或命中 **IPv4-compatible `::/96`（如 `::7f00:1`）、Discard-Only `100::/64`、IPv4-translated `::ffff:0:0:0/96`**（M6）、NAT64（`64:ff9b::/96`、`64:ff9b:1::/48`）、阿里云元数据 `100.100.100.200/32`、AWS IPv6 IMDS `fd00:ec2::254/128` 及主机名 `metadata.google.internal`（永久硬拦截）；
     - **第二层 · 默认非公网单播全阻断层（`addr.range() !== 'unicast'`）**：覆盖 `'loopback'`（`127.0.0.0/8`、`::1`）及 `localhost`、`'private'`、`'carrierGradeNat'`、`'uniqueLocal'`、`'multicast'`、`'broadcast'`、`'reserved'`——生产态默认全拦；**仅允许 `PluginHost` 构造器传入纯代码级测试参数 `allowLoopbackPortsForTests?: ReadonlyArray<number>`** 对回环指定夹具端口放行。
  3. **`undici.Agent`（v7 兼容）连接级 DNS Pinning 与重定向头部卫生（H5 / M7）**：手动控制重定向（`redirect: 'manual'`，上限 5 跳，每跳重跑 `net-guard`；**跨源跳转强制剥离 `authorization`、`proxy-authorization`、`cookie`，遇 `303` 或 `301/302 + POST` 自动转为 `GET` 并清空请求体**）；直连路径先调 `dns.lookup(host, { all: true, verbatim: true })` 校验**全部返回 IP** 合规，再构建单次请求 `new Agent({ connect: { lookup: (_h, _opts, cb) => cb(null, [{ address: pinnedIp, family }]), timeout: 10_000, ...(ca ? { ca } : {}) }, headersTimeout: 15_000, bodyTimeout: 30_000 })`（**不传 `undici` v7 已移除的 `maxRedirections` 参数**，M7；`finally` 中 `await agent.close()`），单次请求零二次 DNS 解析，根治 `TTL=0` DNS Rebinding。
  4. **统一 WHATWG `ReadableStream` 解压后字节熔断**：两条路径共用 `readStreamWithByteCap(response.body, 2 * 1024 * 1024, signal)`，按解压后 chunk 实时累加字节数，超过 **`2 MiB`** 立即 `abortController.abort()` + `reader.cancel()` 切断底层连接并抛 `PLUGIN_FETCH_BODY_TOO_LARGE`。

### 3.6 契约六：防孤儿续体幽灵写入的全链路 `AbortSignal` 软取消、CLI `--stdin` 语法对齐与零删库风险 `dev` 模式

- **主进程 + Worker 联动软取消与 `cancelledIds` 孤儿续体硬阻断（H3）**：
  1. `src/main/plugins/call-context.ts` 为每次插件调用注入 `{ pluginId, environmentId, leaseId, caller, signal: AbortSignal, deadlineAt: number }`；
  2. 主进程为每个 worker 实例维护 **`cancelledIds: Set<string>`**（调用 UUID 全局唯一不复用；worker 存活期内不淘汰，累计超过 `1024` 个则在无在途请求时平滑回收重启该 worker）。当调用超时或外部取消时，主进程**先将 `id` 记入 `cancelledIds`、同步调用 `hostAbortController.abort()`** 并向 worker 发 `{ t: 'cancel', id }`：
     - **彻底封堵孤儿续体回落重拿租约（H3）**：`runtime-base.ts` 处理 `host-call` 时，凡 `parent ∈ cancelledIds`，**一律立即拒绝并返回 `PLUGIN_CALL_CANCELLED`**（仅放行收尾 `log.*`，**严禁**因 `#invocations.delete(id)` 静默回落到默认 `{ caller: 'agent' }` 上下文重新申请新租约执行幽灵点击！）；当 `parent` 为 `''`、`'activate'` 或 `event:*` 后台上下文时，**严禁**隐式继承任何调用态 `leaseId` / `environmentId`。
     - **主进程 `< 50ms` 停步与原子输入序列保护（H3）**：`actionability.ts#runAction`、`waits.ts#waitFor*`、`net.fetch` 全部监听 `signal` 并将单步超时夹紧至 `deadlineAt - Date.now()`；**原子输入序列**（`mousePressed → mouseReleased`、`keyDown → keyUp`、`drag` 三段、`insertText`）设为不可中断边界区（区内上限 `150ms`），若在区内收到 `abort` 则先补齐释放/补偿动作再在边界抛出 `PLUGIN_CALL_CANCELLED`，在 `finally` 解绑全部 `webContents` 与 `signal` 监听器、恢复 `fileChooser` 拦截器，使无外部租约的 `withLease` 立即释放锁（若本次调用使用的是外部 Agent 传入的 `existingLeaseId`，则**保持租约归外部 Agent 会话所有**不被误释放，且已取消插件不再发生任何页面写入）。
     - **Worker 侧存活保留**：触发该调用的 `ctx.signal` 并回 `{ t: 'cancel-ack', id }`，`1_500ms` 内确认存活则保留 worker 继续服务其他并发请求，仅同步死循环无响应才 `SIGKILL`。
- **与现行 CLI 完全兼容的秘密 `--stdin`（`bin/` 保持零第三方依赖）与主进程 `ajv` 标准 `inputSchema`**：
  - 严格对齐 [`bin/commands/plugin.mjs:321`](../bin/commands/plugin.mjs#L321) 现行参数顺序：**`warren plugin config <id> set <key> [<value> | --stdin [--raw]]`**（`bin/**/*.mjs` 严守零第三方依赖铁律，在 `bin/commands.mjs` 的 `BOOLEAN_FLAGS` 与 `GROUP_FLAGS.plugin` 正式补入 `'stdin'`、`'raw'`，统一复用 `bin/cli.mjs` 注入的 `ctx.readStdin` 并加 `1 MiB` 保护上限）；当目标设置项 `type === 'secret'` 时传 `args[5]` 明文直接报错 `SECRET_ARGV_FORBIDDEN`；
  - `warren plugin run` 与 `warren plugin rpc` 支持 `--input=-`（或 `--stdin`）走 `ctx.readStdin()` 读取 JSON；`PluginCommandDecl` 支持标准 JSON Schema `inputSchema`，由主进程 **`ajv`**（`src/main/plugins/schema-validator.ts`，严禁渲染层导入）执行安装期元校验与调用期编译缓存校验，同时驱动 `--help` 与兜底 Skill 字段表渲染。
- **物理隔离 `managedDirFor` 与 `codeDirFor`（杜绝卸载 `rm -rf` 删源码仓）+ `chokidar` 稳态热监听**：
  - `PluginInstaller` 拆分为两个职责严格的目录方法：
    - `managedDirFor(id)`：固定返回 `path.join(this.#root, id)`，附带 `assertInsideManagedRoot(dir)` 路径前缀硬守卫——**一切 `rm`、`rename`、`backup` 仅准触碰 `managedDirFor(id)`**；
    - `codeDirFor(id)`：返回 `state.installs[id]?.devLinkPath || this.managedDirFor(id)`，**仅供只读加载清单/前端静态资源/Skill 与启动 worker**。对 `devLinkPath` 插件点「卸载」仅解除注册表直链与 `await watcher.close()`（由 `chokidar` v4 托管），绝不删除开发者本地目录一字节！

---

## 4. 分波次施工顺序与退出条件（PW1 → PW3）

```mermaid
flowchart LR
  PW1["PW1 · 信任止血与运行时纠偏 (P0)\n门面 withPluginLock(*Locked防死锁) + PA2 零bind领牌/令牌鉴权\n→ PA1 可执行代码必审门(含清单不变update/approvalNonce)\n→ PA4 secure_delete+零解密list()+cancelledIds软取消\n→ PA3 /_v/rev+Popover切窗重置 → PB5 前置快照代理回退"]
  PW2["PW2 · 双空间对齐与能力补完 (P1)\nPB1 31项页面API+PageKey+withInputContext\n→ PB2 undici v7+ipaddr.js(禁Whistle管理域/纯CA走undici)\n→ PB3 semver区间+dispose/onTrigger/通用快捷键/契约门禁\n→ PC1 CLI --stdin+ajv inputSchema+Skill防嵌套逃逸\n→ PB5 env.removed 精确前缀清理"]
  PW3["PW3 · 第三方生态与极致体验 (P2)\nPB4 CSP style-src+warren.styles+PluginUi强类型\n→ PC2 confirm逐项撤销(含revoked)+热设置+reportExternalPids\n→ PC3 物理隔离dev直链(chokidar稳态监听)+esbuild TSX脚手架\n→ PG1–PG4 总签"]

  PW1 --> PW2 --> PW3
```

| 波次 | 范围卡片 | 波次强制退出条件（Exit Criteria） |
|---|---|---|
| **PW1 信任止血与运行时纠偏** | **PA1（含 B1–B3/H2/M4/M12）、PA2（含 H1/M1/M11）、PA3（含 M2/M3）、PA4（含 H3/H4/M8）、PB5（含 H6/M5/M9 代理归属与前置快照恢复）** | `window.envApi` 生产态不可见、Proxy 零 `.bind` 暴露、按插件 `capabilityToken` 堵死混淆代理且 Vite HMR 与 UI 单测全绿；`withPluginLock` 门面与 `*Locked` 分离（`setSetting→reload` / `uninstall→disable` 零重入死锁）；可执行代码类 `install/enable/update(含清单不变换码)/config.set(host)/uninstall(purge)/devLink` 无条件必审且仅认 `OverlayHost` `approvalNonce`、连接断开即撤卡；`warren.db*`（开启 `secure_delete` + `wal_checkpoint` + `VACUUM`）零明文 `secret`、`list()` 零解密且秘密经 `OverlayHost` 录入；`cancelledIds` 100% 阻断孤儿续体重拿租约幽灵点击；`/_v/<rev>/` 换版即失效且旧 `rev` 返 `409`、Popover 跨插件切窗重置 Realm；停用/卸载/提权降级 Whistle 后 100% 恢复 `proxy_before_plugin` 快照；**PG1（PW1 子集）、PG3（PW1 子集）** 全绿 |
| **PW2 双空间对齐与能力补完** | **PB1、PB2（含 H5/M6/M7 及运行时实测）、PB3、PC1、PB5（`env.removed` 部分）** | 31 个页面级 `host.browser` 方法全部通过双 Space × `caller` × `PageKey` × 后台标签 `withInputContext` 矩阵；`host.net.fetch`（`undici` v7 IP Pinning 覆盖直连与纯 `trustedCa` 环境 + `ipaddr.js` 含 `::/96` & `100::/64` + 回环代理归属校验 & Whistle 管理域名硬黑名单 + `bypassCustomProtocolHandlers`）零 Cookie 泄露且拦死私网/DNS Rebinding/2MiB 炸弹；`semver` 标准版本区间、`dispose / onTrigger / shortcut`（含移出硬编码 `quickAutofill`）100% 闭环并由 `check-doc-contracts` 守门（含 `bin/` 零依赖与 `renderer` 禁 `ajv/undici/chokidar`）；`plugin config <id> set` 禁明文 `argv` 且 `ajv` 校验 `inputSchema`；Skill 注释全局转义零嵌套逃逸；**PG1–PG3** 全绿 |
| **PW3 第三方生态与极致体验** | **PB4、PC2、PC3（含 M10）** | `index.html` CSP 放行 `style-src warren-plugin:`，仓库外插件用 `warren.styles` + 强类型 `PluginUi` 正常渲染；支持 `revoked` 显式撤销 `confirm` 权限（压过 `auto`）、默认无重启热推设置、`reportExternalPids` 准确归因 `PPID=1` 的 `w2` 内存；`warren plugin dev`（红色持久执行审批 + `chokidar` `awaitWriteFinish`）原子写源码 `< 500ms` 热生效、点击卸载对本地源码仓零删除，且 `esbuild` TSX 模板一键构建运行；**PG1–PG4** 全部签署通过 |

---

## 5. W5（`804ff99`）接口对接清单与十二张专项施工卡（PA1–PA4 · PB1–PB5 · PC1–PC3）

### 5.0 与 W5（`804ff99`）真实接口的强制对接契约（PA1 落地必遵）

1. **`installer.ts#installFromSource` 三段式拆分**：现行 W5 基线将 `prepare → disable → move → activate` 写在同一方法内并在其内部 `finally` 调 `cleanupPreparedPlugin`。PW1 必须将其拆分为 `prepareInstall(source, adminCaller): Promise<PreparedInstall>`（锁外，受 `agent-rpc` 全局信号量 `= 1`、排队上限 `= 2` 与单连接 `3 次/min` 限流保护）和 `commitPrepared(prepared, fingerprint, options)`（锁内复验 `ApprovalFingerprint`、优先 `fs.rename` 原子搬入、重算摘要比对后激活）；`cleanupPreparedPlugin` 上移至审批门调用链**最外层 `try / finally`**，彻底杜绝拒批残留 `.staging` 或提交前误清目录。
2. **官方离线源零副作用预览复用**：官方来源（`official:*`）直接复用 W5 已落地的 `previewOfficialPlugin`（`PluginHost.previewOfficial`）生成审批卡元数据，无需提前解包落盘；`path: / npm: / git:` 来源走 `prepareInstall`。
3. **调用方身份显式注入与二次原生确认联动**：`src/main/rpc/plugin.ts` 在 `RpcContext` 显式注入 `adminCaller: 'agent-rpc'`（删除 `plugin.install` 的 `displaySource`，拦截 Agent 侧 `plugin.update` 的 `stagedSource`）；`src/main/ipc-routes.ts` 的 `plugin:*` 主窗处理器注入 `adminCaller: 'trusted-ui'`，同时当主窗已挂载非官方 `app` 插件时对高危治理 IPC（含 `installOfficial`）叠加 `OverlayHost` 二次原生确认（H1）。

---

### <a id="pa1"></a>PA1 · P0 · 信任边界｜防重入死锁的单插件互斥锁与可执行代码全覆盖 `PluginApprovalGate`

- **基线定位**：[`src/main/rpc/plugin.ts:23-95`](../src/main/rpc/plugin.ts#L23-L95)、[`src/main/ui/overlay-host.ts:112-160`](../src/main/ui/overlay-host.ts#L112-L160)、[`src/main/plugins/host.ts:90-105`](../src/main/plugins/host.ts#L90-L105)、[`src/main/plugins/installer.ts:290-530,645-660`](../src/main/plugins/installer.ts#L290-L530)、[`plugins/whistle/package.json:270`](../plugins/whistle/package.json#L270)。
- **改造步骤**：
  1. **门面 `withPluginLock` 与无锁 `*Locked` 内层分离（B3）**：`withPluginLock(id, fn)` 仅包裹 `PluginHost` 公开门面方法、RPC/IPC 入口、`dev-watcher` 与 `lifecycle.ts` 的 `#autoReconnect` 崩溃重连定时器；`InstallerDeps` 注入 `#disableLocked / #reloadLocked / #activateLocked` 内部无锁实现（**严禁**回调 `PluginHost` 门面公开方法）；接入 `AsyncLocalStorage<Set<string>>` 实时检测同一 `pluginId` 重入并抛 `PLUGIN_LOCK_REENTRANT`。**严格保持 `approvalGate.request` 在锁外执行**。
  2. **三段式同产物提交与指纹复验（B2 / H2 / M4 / M12）**：按 §5.0 拆分 `prepareInstall`（锁外，含 `agent-rpc` 信号量 `= 1`、排队 `<= 2`、单连接 `3 次/min` 限流与异步 gunzip）与 `commitPrepared`（锁内）：计算含 `node_modules` 内容哈希的 `preparedDigest` 与 `ApprovalFingerprint`；入锁后逐字段复验指纹（漂移报 `PLUGIN_APPROVAL_STALE`），同文件系统优先 `rename` 搬入后重算摘要（失配回滚报 `PLUGIN_PREPARED_TAMPERED`）；删 `displaySource`、禁 Agent 传 `stagedSource`（报 `PLUGIN_PARAM_FORBIDDEN`）、`recordedSource = prepared.source`，审计事件 `actor` 从 `adminCaller` 真实派生。
  3. **新建 `src/main/plugins/approval-gate.ts`（零静态 `import 'electron'`，B1 / B2 / H1 / H2 / M10）**：
     - **无条件必审（无视 `pluginPolicy === 'auto'`）**：凡来自 `agent-rpc`，只要目标插件引入或改变可执行代码/同 Realm 前端（`runtime ∈ {'host', 'sandbox'}` 或带 `app`）的 `plugin.install`、`plugin.enable`、**`preparedDigest !== installedDigest` 的 `plugin.update`（含清单与权限完全不变的代码更新，B2）**，以及 `host` 插件的任意 `plugin.config.set`、`plugin.uninstall(purgeData: true)`、`plugin.devLink`（强制红色警告「该目录未来任何修改都将自动热加载执行」，M10）。审批卡固定不可折叠红色风险揭示（B1）。`auto` 仅豁免已在册未变代码的 `grant / revoke / setSkillExposed` 与 `sandbox` 非代码路径 `config.set`。
     - **独立 `approvalNonce` 防自批（H1）**：新增专属 `overlay:approvalResolve` IPC，仅接受 `OverlayHost` 自身 `webContents` + 一次性 `approvalNonce`；通用 `overlay:resolve` 遇 `pluginApproval` 一律判拒。
     - **含摘要单飞合并 + 非抢占等待 + 连接断开撤卡（H2）**：单飞键为 `(actionKind, pluginId, canonicalArgs, preparedDigest)`；`overlayHost.isOpen` 时排队不冲掉用户草稿；绑定 RPC socket `close`（CLI 超时断开立即撤卡禁提交）与 `min(45_000, deadlineAt - now - 2_000)`。
     - **隐藏态分级**：`WARREN_BACKGROUND=1` 或无窗口 `< 200ms` 返 `PLUGIN_APPROVAL_REQUIRED_HEADLESS`；隐藏/最小化发系统通知 + Dock 弹跳不抢焦点，`15_000ms` 返 `PLUGIN_APPROVAL_WINDOW_HIDDEN`。
- **验收标准**：
  - **防死锁单测（B3）**：`setSetting → reload`、`uninstall → disable`、`update(rollback) → activate` 三条嵌套路径均在 `< 2s` 内完成且 `PLUGIN_LOCK_REENTRANT` 触发次数 `= 0`。
  - **防换码与防自批攻防（B1 / B2 / H1 / H2）**：`pluginPolicy = 'auto'` 下 Agent 装 `sandbox` 插件、对已启用 `host` 插件发起清单不变的代码更新、或传 `--stagedSource` 均 `100%` 被必审门或 `PLUGIN_PARAM_FORBIDDEN` 拦住；主窗同 Realm 调用 `resolveOverlay({ approved: true })` 无法批准审批卡（被拒）；CLI 10s 超时断开 socket 后审批卡立即撤回，不存在迟到批准幽灵安装。
  - **非抢占与隐藏态**：用户打开「新建环境」表单草稿期间并发发起 `plugin.config.set com.warren.whistle w2Path /tmp/x`，表单草稿毫发无损，等待期点「停用 Whistle」0ms 生效；`WARREN_BACKGROUND=1` `< 200ms` 返 `PLUGIN_APPROVAL_REQUIRED_HEADLESS`，`win.hide()` 不抢焦点 `15s` 返 `PLUGIN_APPROVAL_WINDOW_HIDDEN`。

---

### <a id="pa2"></a>PA2 · P0 · 渲染收口｜零 `.bind` 领牌、按插件能力令牌防混淆代理、冻结 `PLUGIN_UI` 与 `events.emit` 隔离

- **基线定位**：[`src/preload/preload.ts:153`](../src/preload/preload.ts#L153)、[`src/renderer/main.tsx`](../src/renderer/main.tsx)、[`src/renderer/lib/plugin-ui.ts:104-230`](../src/renderer/lib/plugin-ui.ts#L104-L230)、[`src/renderer/lib/plugin-runtime.ts:165-175`](../src/renderer/lib/plugin-runtime.ts#L165-L175)、[`src/main/plugins/api/events.ts:18-23`](../src/main/plugins/api/events.ts#L18-L23)、[`tests/ui/setup.ts:465`](../tests/ui/setup.ts#L465)。
- **改造步骤**：
  1. 按 §3.1 落地 `preload.ts` 的 `__warrenClaimEnvApi` 与 `src/renderer/lib/host-bridge.ts`（**`hostEnvApi` Proxy 直接索引 `getHostEnvApi()[prop]`，零 `Reflect.get` 与 `Function.prototype.bind` 调用，H1**；保留 `import.meta.hot.dispose/accept` 与 `import.meta.env.MODE === 'test'` 编译期门控 `__WARREN_TEST_ENV_API__`），全仓渲染层宿主代码切换至 `hostEnvApi`，`tests/ui/setup.ts` 同步挂载 `__WARREN_TEST_ENV_API__`。
  2. 对 `PLUGIN_UI` 顶层容器及 `PLUGIN_UI.toast` 执行浅 `Object.freeze`。
  3. **能力令牌防混淆代理 + 主进程鉴权 + 二次确认 + 防钓鱼 `openForm`（H1 / M11）**：
     - 主进程按 `(webContentsId, pluginId, rev)` 签发随机 `capabilityToken`，`plugin:shellOpenTab`、`plugin:shellHighlight`、`plugin:rpc`、`plugin:hostRead` 全部凭 `(sender.id, capabilityToken)` 反查真实 `pluginId`（禁信任渲染层自报 `pluginId`）；
     - `shellOpenTab` 强校验插件已启用、URL 仅限 `http/https`、具备 `'browser.navigate'`（未运行环境额外须具 `'environment.write'` 否则报 `ENV_NOT_RUNNING`）；`shellHighlight` 强校验 `'browser.dom.read'`；
     - 主窗已挂载非官方 `app` 插件时，主窗高危治理 IPC 强制经 `OverlayHost` 二次确认；`app.shell.openForm` 顶部强制渲染不可覆盖的「来自插件：`<name>`」来源横幅（M11）。
  4. **点号分层 `events.emit` 与真实 `actor` 透传（M1）**：`src/main/plugins/api/events.ts` 校验 `subType` 匹配 `/^[a-zA-Z0-9_-]{1,32}(\.[a-zA-Z0-9_-]{1,32}){0,3}$/`，`HostApiDeps.record(type, msg, actor)` 透传 `ctx.caller() === 'ui' ? 'human' : 'agent'`，落库类型为 `plugin.${pluginId}.${subType}`。
- **验收标准**：
  - 全套 UI 单测（`npm run test:ui`）连续跑通零串桩；开发态 Vite HMR 热替换零报错；生产构建产物 `vite build` 静态扫描 JS 中 `__WARREN_TEST_ENV_API__` 出现次数严格为 `0`；插件在顶层覆写 `Function.prototype.bind` 与 `Reflect.get` 无法窃取到 `hostEnvApi` 底层特权对象（H1）。
  - 仅声明 `ui.mount` 的测试插件前端：① 读 `window.envApi` 为 `undefined`，二次调 `__warrenClaimEnvApi()` 抛错；② 伪造 `pluginId: 'com.warren.accounts'` 调 `plugin:rpc(..., 'reveal')` 因缺对应 `capabilityToken` `100%` 被主进程拒绝；③ 篡改 `app.ui.Button = null` 抛只读 TypeError；④ 调 `app.shell.openTab(stoppedEnvId, 'https://example.com')` 与 `openTab(runningEnvId, 'javascript:alert(1)')` `100%` 被拒；⑤ 后端调 `host.events.emit('control.acquired', 'fake')` 正则校验通过且落库为 `plugin.<id>.control.acquired`、`actor` 精确区分 `'human' | 'agent'`。

---

### <a id="pa3"></a>PA3 · P0 · 前端运行时｜保留前缀 `/_v/<rev>/` 协议（含 `409` 防混载）、Popover 跨插件切窗重置与增量生命周期

- **基线定位**：[`src/main/plugin-protocol.ts:59-70,109-149`](../src/main/plugin-protocol.ts#L109-L149)、[`src/renderer/lib/plugin-runtime.ts:190,272-362`](../src/renderer/lib/plugin-runtime.ts#L272-L362)、[`src/renderer/app/popover-root.tsx:361,626`](../src/renderer/app/popover-root.tsx#L361)、[`src/main/ui/popover-host.ts:290-330`](../src/main/ui/popover-host.ts#L290-L330)、[`src/main/ipc-routes.ts:509`](../src/main/ipc-routes.ts#L509)。
- **改造步骤**：
  1. **保留前缀 `/_v/<rev>/<relativePath>` 与 `409` 防混载（M3）**：安装/清单校验拒绝包内顶层 `_v` 目录或文件；`plugin-protocol.ts` 解析 `/_v/<rev>/<relativePath>`（相对路径为空返 `400`），当 `rev` 不等于插件当前生效版本（正式版 `digest` 或开发版 `currentDevRev`）时直接返回 **`409 Conflict`**（阻断旧模块懒加载混入新代码），统一返回 `Cache-Control: no-store`，并从 `allowedCorsOrigin` 移除 `'null'`。
  2. `plugin-runtime.ts` 与 `PopoverHost` 跨插件隔离（M2）：
     - `loadBundle` 请求 `warren-plugin://${plugin.id}/_v/${encodeURIComponent(rev)}/${plugin.app}`，换 `rev`、收到 `409` 或卸载时 `bundleCache.delete(oldKey)` 并重挂载；
     - `await register(api)` 并保存 `cleanup`；按 `(pluginId, rev, grantedUiMount)` 增量缓存 surfaces；`app.settings` 改为动态 getter；按 `(pluginId, surfaceId)` 去重 `commandBarAction`；
     - `PopoverRoot` 仅按需加载当前 `onlyPluginId`，Popover 内 `envBadge` 为安全 no-op；**`PopoverHost` 打开 `plugin-popover` 且目标 `pluginId !== lastMountedPluginId` 时，先重置/重载 `PopoverHost` `webContents` 再挂载新插件**（清空上一插件在复用浮窗留下的原型修改与监听器，M2）。
  3. 移除 `ipc-routes.ts` 中 `plugin:run` 的 `pluginsChanged` 包装。
- **验收标准**：
  - 包内含合法 `v/icon.svg` 目录不与 `/_v/<rev>/` 冲突；修改 `./ui/sub.js` 并重载后主窗与 `Popover` 免刷整窗即加载新子模块（ES Module Map 因新 `/_v/<rev>/` URL 100% 失效重拉），请求旧 `/_v/<oldDigest>/ui/sub.js` 返回 `409`。
  - 启用 A、B 两个前端插件：打开 A 的 `Popover`（写入 `window.__probe = 'A'`）关闭后再打开 B 的 `Popover`，断言 B 的浮窗内 `window.__probe === undefined` 且 A 的 `register` 在该新 Realm 调用次数 `= 0`；主窗连续 10 次 `plugin:run` 期间存量插件 `register` 重跑次数 `= 0`；停用 A 时 `cleanup()` 精确执行 `1` 次。

---

### <a id="pa4"></a>PA4 · P0 · 秘密与取消｜`secure_delete` 零残留 & 热路径零解密 `SecretCipher`、`cancelledIds` 软取消与依赖内容哈希

- **基线定位**：[`src/main/db.ts:260-275`](../src/main/db.ts#L260-L275)、[`src/main/plugins/settings.ts:51-103`](../src/main/plugins/settings.ts#L51-L103)、[`src/main/plugins/installer.ts:180-246`](../src/main/plugins/installer.ts#L180-L246)、[`src/main/plugins/runtime-base.ts:565-625`](../src/main/plugins/runtime-base.ts#L565-L625)、[`src/main/browser/actionability.ts:70`](../src/main/browser/actionability.ts#L70)、[`src/main/browser/actions.ts:100-128`](../src/main/browser/actions.ts#L100-L128)、[`src/main/browser/waits.ts:94`](../src/main/browser/waits.ts#L94)。
- **改造步骤**：
  1. **`SecretCipher` 物理擦除、热路径零解密与 `OverlayHost` 秘密录入（H4 / M8）**：
     - `db.ts` 建连开启 `PRAGMA secure_delete = ON`；存量明文迁移或删除 secret 后执行 `PRAGMA wal_checkpoint(TRUNCATE)`，首次存量明文迁移完成后追加一次 `VACUUM`。
     - 新建零 `electron` 静态导入的 `src/main/plugins/secret-cipher.ts`（`main.ts` 在 `app.whenReady()` 后注入 `safeStorage`；`isAvailable() === false` 时拒写报 `SECRET_STORAGE_UNAVAILABLE`、存量只读告警）。
     - **`list() / one() / decorate()` 永不调用 `decrypt()`**！仅在 worker 激活与 `host.settings.get()` 解密并按 `(pluginId, key, sha256(ciphertext))` 缓存结果与 `decryptionFailed` 状态；单键失败局部降级不吞插件。
     - `PluginCard` 的 `type: 'secret'` 与代理密码改为点击唤起独立 **`OverlayHost` 录入表单**（主窗 DOM 零明文输入框，M8）；清扫 `db.ts` 废弃 `vault` 表注释与全仓幽灵 Vault 文档。
  2. **全链路 `AbortSignal`、`cancelledIds` 孤儿续体阻断与原子输入边界（H3）**：
     - `call-context.ts` 注入 `signal` 与 `deadlineAt`；`actionability.ts#runAction` 与 `waits.ts` 全部 `waitFor*` 监听 `signal` `< 50ms` 停步并在 `finally` 清理全部监听器；**原子输入序列**（按下→抬起、拖拽三段、`insertText`）设为不可中断区（上限 `150ms`），区内收到中止先执行抬起补偿再抛 `PLUGIN_CALL_CANCELLED`；
     - `runtime-base.ts` 维护每个 worker 的 `cancelledIds: Set<string>`（满 `1024` 空闲重启）：超时先将 `id` 加入 `cancelledIds`、`hostAbortController.abort()` 并通知 worker `{ t: 'cancel', id }`；**后续凡 `parent ∈ cancelledIds` 的 `host-call` 一律硬拒报 `PLUGIN_CALL_CANCELLED`（仅放行 `log.*`，绝不回落默认 `agent` 上下文重拿新租约！）**；后台上下文（`'' | 'activate' | 'event:*'`）禁止隐式继承租约；`1_500ms` 存活保留 worker。
  3. **`node_modules` 内容哈希（M12）**：`hashPluginDir` 对 `node_modules` 计入实际文件内容 SHA-256 哈希（按 `mtime + ino + size` 内存缓存加速），彻底检出等长字节篡改。
- **验收标准**：
  - `node --test` 无 Electron 环境全套单测直跑通过；先写明文 canary 再迁移/覆盖后，`strings warren.db* | grep <canary>` 命中数严格为 `0`（H4）；`list()` 执行期间 `cipher.decrypt` 调用次数严格为 `0`；损坏 `enc:v1:corrupted` 不吞插件且 `decryptionFailed === true`。
  - **双场景防僵尸锁与防孤儿续体测试（H3）**：① 无外部租约调用 `timeoutMs: 800`（内含 `sleep(1200)` 后再调 `host.browser.click('#late-btn', { environmentId: 'E1' })`）：第 `800ms` 返 `PLUGIN_TIMEOUT`，第 `850ms` `lease.owner === 'none'`，第 `1200ms` 孤儿续体发出的 `click` 被 `cancelledIds` 拦截报 `PLUGIN_CALL_CANCELLED`，页面点击次数 `= 0`；② 携带外部 Agent `--lease` 调用超时后，租约**仍归该外部 Agent 所有**且零幽灵点击；并发正常 RPC 100% 成功、worker PID 未重启。

---

### <a id="pb1"></a>PB1 · P1 · 目标与输入｜31 项页面级 `host.browser` 统一双 Space、`PageKey` 与 `withInputContext`

- **基线定位**：[`src/main/plugins/api/browser.ts:24-318`](../src/main/plugins/api/browser.ts#L24-L318)、[`src/main/plugins/api/net.ts:6`](../src/main/plugins/api/net.ts#L6)、[`src/main/plugins/host-read.ts:62-95`](../src/main/plugins/host-read.ts#L62-L95)、[`packages/plugin-sdk/index.d.ts:282-331,371-415`](../packages/plugin-sdk/index.d.ts#L282-L331)。
- **改造步骤**：
  1. 按 §3.4 固定参数位契约表重构 `src/main/plugins/api/browser.ts`（31 项页面级 API + `console` + `net.ts#network` 共 33 项可用 + `waitForFunction` 1 项保持 `browser.evaluate` 永拒 = 全集 34 项）：
     - 统一经 `resolvePluginBrowserCall` 对接 W1 `TargetResolver`（产出含 `runId` 的完整 `PageKey`）；
     - 全部页面交互写动作统一包裹 `deps.manager.withInputContext(envId, space, tabId, fn)`，补齐非当前显示标签与隐藏窗口下的输入就绪与自动弹窗守卫；
     - `caller === 'ui'` 在 `Person Space` 免占 Agent 租约；`caller !== 'ui'` 传 `space: 'person'` 或 `expectedKey.spaceId: 'person'` 100% 抛 `SPACE_FORBIDDEN`。
  2. 修复 `host-read.ts#environment.activeContext` 与 `packages/plugin-sdk/index.d.ts` 的返回类型不一致，复用 `TargetResolver`；为所有挂载面 `PluginSurfaceProps` 完整注入 `{ tabId, documentVersion, pageKey, layoutMode }`。
  3. 升级 `plugins/account-manager`：`detectFields` 返回 `pageKey`，`fill / autoFill` 在 `fillSecret`、扩展字段 `fill` 与提交 `click` 全程锁定同一 `expectedKey`。
- **验收标准**：
  - 31 项页面级方法全量跑通 `{ui+person(免锁成功), ui+agent(走锁成功), agent+agent(走锁成功), agent+person(100% SPACE_FORBIDDEN)}` + 2 项环境级方法 + `waitForFunction(100% PLUGIN_PERMISSION_DENIED)` 矩阵；专项测试 `highlight(undefined, { space: 'person' })`、`acceptDialog(undefined, { space: 'person' })`（断言弹窗未被填入 `"[object Object]"`）、`waitForLoadState(undefined, { space: 'person' })` 消歧正确。
  - 当前窗口显示 `Person Space` 时，插件向后台 `Agent Space`（或隐藏窗口）执行 `host.browser.fill` + `click` 因 `withInputContext` 保障 100% 成功；`detectFields` 后页面跨代导航，`fill` 确定性抛 `TARGET_CHANGED` 零误填。

---

### <a id="pb2"></a>PB2 · P1 · 受控网络｜基于 `undici` v7 + `ipaddr.js` 落地防管理域旁路、防 DNS Rebinding 与流式限内存的 `host.net.fetch`

- **基线定位**：[`src/shared/permissions.ts:50`](../src/shared/permissions.ts#L50)、[`src/main/plugins/api/net.ts`](../src/main/plugins/api/net.ts)、[`src/main/net/interceptor.ts:280-306`](../src/main/net/interceptor.ts#L280-L306)、[`vite.main.config.mjs`](../vite.main.config.mjs)、[`packages/plugin-sdk/index.d.ts`](../packages/plugin-sdk/index.d.ts)。
- **改造步骤**：
  1. 在 `package.json#dependencies` 引入 `ipaddr.js`（`^2.3.0`，MIT）与 `undici`（`^7.x`，MIT），将 `vite.main.config.mjs` 的 `rollupOptions.external` 调整为 `['electron', /^node:/]`。新建零 `electron` 导入的 `src/main/plugins/net-guard.ts`：
     - **全路径代理管理域硬黑名单（H5）**：永久拒绝 `*.whistlejs.com`、`local.whistlejs.com`、`*.wproxy.org`、`rootca.pro`；
     - **双层 IP 阻断（含 M6 加固）**：基于 `new URL()` + `ipaddr.process()` + `.range()` + `ipaddr.parseCIDR()`，第一层永久禁区覆盖 `linkLocal`、`unspecified`、`6to4`、`teredo`、NAT64、**IPv4-compatible `::/96`（如 `::7f00:1`）、`100::/64`、`::ffff:0:0:0/96`** 及云 IMDS；第二层 `range() !== 'unicast'` 默认全拦 + 仅限测试构造器 `allowLoopbackPortsForTests`；
     - **`undici` v7 连接级 DNS Pinning（M7 / H5）**：构建 `new Agent({ connect: { lookup: pinnedLookup, timeout: 10_000, ...(ca ? { ca } : {}) }, headersTimeout: 15_000, bodyTimeout: 30_000 })`（**严禁传 v7 已移除的 `maxRedirections`**；`finally` 中 `await agent.close()`）。
  2. 在 `src/main/plugins/api/net.ts` 实现 `net.fetch`（需 `'network.fetch'`；传 `environmentId` 额外需 `'environment.read'`）：
     - **仅配 `trustedCa` 未配 `proxy` 的环境走 `undici`（注入 `[...tls.rootCertificates, envCaPem]`）保留 IP Pinning（H5）**；
     - **配置了非空 `proxy` 的环境**：若代理为回环地址，**强制校验 `env.proxy_owner_plugin === pluginId`**（或测试白名单），否则抛 `PLUGIN_FETCH_PROXY_FORBIDDEN`（H5）；调用 `ses.fetch` 必须传 `{ credentials: 'omit', cache: 'no-store', redirect: 'manual', bypassCustomProtocolHandlers: true }`（防 `interceptor.ts` 劫持漂移至 `defaultSession`；按 §6.2 实测 Electron 45 `redirect: 'manual'` 与认证代理 `407` 行为，必要时无缝落盘 `net.request({ session: ses, credentials: 'omit', useSessionCookies: false, redirect: 'manual' })`）；
     - 手动逐跳重定向（`<= 5` 跳，每跳重跑 `net-guard`；跨源剥离 `authorization / proxy-authorization / cookie`；`303` 或 `301/302 + POST` 改 `GET` 清 body）；全路径清洗 `cookie / set-cookie` 头；共用 `readStreamWithByteCap(..., 2 MiB, ctx.signal)` 超限即断流抛 `PLUGIN_FETCH_BODY_TOO_LARGE`。
- **验收标准**：
  - 真实 Electron `Session`（含开启 `interceptor.ts` 网络规则场景）实测：`E1` 登录种入 `HttpOnly` Cookie 后，插件调 `host.net.fetch(fixtureUrl, { environmentId: 'E1' })` 零 `Cookie` 发出、零 `set-cookie` 返回、`E1` `CookieStore` 未被污染且流量未漂移至 `defaultSession`；经 Whistle 绑定环境请求 `http://local.whistlejs.com/cgi-bin/get-data` 或非归属插件借回环代理请求均 `100%` 被拒（`PLUGIN_FETCH_TARGET_FORBIDDEN` / `PLUGIN_FETCH_PROXY_FORBIDDEN`）。
  - 默认生产配置绕过攻防：`http://169.254.169.254`、`http://[::ffff:169.254.169.254]`、`http://[::7f00:1]`、`http://[100::1]`、`http://[fd00:ec2::254]`、`http://0xa9fea9fe`、`http://127.0.0.1:8900`、跨源 302 跳私网及敏感头剥离、DNS Rebinding（含仅配 `trustedCa` 环境）与 `10 MiB` gzip 炸弹，`100%` 拦截且主进程额外内存波动 `< 16 MiB`。

---

### <a id="pb3"></a>PB3 · P1 · 契约防漂移｜修复 `dispose` / 跨窗 `onTrigger` / 动态快捷键（含 `devtools-host`）并挂入契约门禁

- **基线定位**：[`src/main/plugins/package.ts:74-88`](../src/main/plugins/package.ts#L74-L88)、[`src/main/updates/compare.ts:21-37`](../src/main/updates/compare.ts#L21-L37)、[`src/main/plugins/source.ts:196-204`](../src/main/plugins/source.ts#L196-L204)、[`packages/plugin-sdk/index.d.ts:350,569`](../packages/plugin-sdk/index.d.ts#L350)、[`src/main/plugins/runtime-base.ts:281`](../src/main/plugins/runtime-base.ts#L281)、[`src/renderer/app/overlay-command-bar.tsx:348`](../src/renderer/app/overlay-command-bar.tsx#L348)、[`src/main/browser-shortcuts.ts:57`](../src/main/browser-shortcuts.ts#L57)、[`src/main/ui/devtools-host.ts:626`](../src/main/ui/devtools-host.ts#L626)、[`scripts/check-doc-contracts.mjs`](../scripts/check-doc-contracts.mjs)。
- **改造步骤**：
  1. 引入 **`semver`（`^7.7.x`，ISC）+ `@types/semver`** 升级版本与引擎区间契约：`package.ts#satisfiesEngines` 改用 `semver.validRange` + `semver.satisfies(hostVersion, range, { includePrerelease: false })`（支持 `^0.3.5`、`~0.3.5`、`>=0.3.0 <1.0.0` 等标准 npm 区间，同时在 `validatePluginPackage` 中用 `semver.valid` 校验 `pkg.version` 并拒绝语法非法的 `engines.warren`）；`updates/compare.ts#isNewerVersion` 改用 `semver.gt` 精确处理 `-preview` / `-beta` 预发布号优先级；同时在 `source.ts#extractArchive` 解包后追加 `lstat + realpath` 逃逸软链校验（无需引 `node-tar` 即可阻断恶意归档软链越界读取）。
  2. `packages/plugin-sdk/index.d.ts` 将服务端销毁钩子更正为 `dispose?(ctx: PluginContext & { reason: PluginDisposeReason })`（`runtime-base.ts` 兼容 `entry?.dispose ?? entry?.deactivate`）。
  3. `overlay-command-bar.tsx` 放行无后端 `command` 的已声明 `commandBarAction`，选中后 `resolveOverlay({ command: 'triggerPluginCommandBarAction', pluginId, surfaceId, environmentId })` 交回主窗口 `App.tsx` 调用 `registry.commandBarActions` 中的 `onTrigger(environmentId)`。
  4. 动态快捷键闭环（`src/main/plugins/shortcut-registry.ts`）：
     - **先从 `BROWSER_MENU_SHORTCUTS` 移除硬编码的 `quickAutofill`（`CmdOrCtrl+Shift+L`）**，删除 `environment-stage.tsx:843` 的 `com.warren.accounts` 硬编码分支，令 `⇧⌘L` 作为普通插件快捷键由 `com.warren.accounts` 自身声明自然绑定；
     - 保留键黑名单拦截一切系统编辑键与剩余宿主内置快捷键；**同一插件在 `popover` 与 `commandBarAction` 声明相同快捷键时（如 `com.warren.accounts` 的 `⇧⌘L`），固定按 `popover > commandBarAction` 择优绑定**；不同插件冲突按插件 ID 稳定排序先到先得并记告警；
     - 快捷键映射同步接入 `main.ts`、`tabs.ts` 与 **`devtools-host.ts`** 的 `before-input-event`，且仅当绑定指纹字符串变化时才重建 `Menu.setApplicationMenu()`（杜绝菜单栏闪断）。
  5. 升级 `scripts/check-doc-contracts.mjs`：① 自动校验 `createCapabilitySpecs()`、`PLUGIN_HOST_READ_METHODS` 与 `packages/plugin-sdk/index.d.ts`、`plugins/README.md` 零方法漂移；② 静态扫描断言 `bin/**/*.mjs` 零第三方包依赖（守护 W5 F24 独立 CLI）；③ 静态扫描断言 `src/renderer/**` 与 `src/shared/**` 零 `ajv` / `undici` / `chokidar` 导入（守护渲染层体积与 CSP）。
- **验收标准**：
  - `engines.warren: "^0.3.0"` 与 `">=0.3.0 <1.0.0"` 标准区间校验通过，`0.4.0 > 0.4.0-preview.1` 比较正确，含指向 `/etc/hosts` 软链的恶意 `.tgz` 在 `preparePluginSource` 阶段 100% 抛 `PLUGIN_ARCHIVE_UNSAFE_LINK`。
  - `com.warren.accounts` 的 `⇧⌘L` 在焦点位于主窗外壳、网页 `WebContentsView`、停靠 `DevTools` 三处时均精准开合其 `quick-autofill` 浮窗；卸载账号插件后按 `⇧⌘L` 绝不误弹 Whistle 浮窗；第三方插件声明 `⇧⌘P` 浮窗与纯前端 `onTrigger` 命令栏项均 100% 触发。
  - `check-doc-contracts.mjs` 对 SDK 方法漂移、`bin/` 误引第三方包、`src/renderer/` 误引 `ajv` 的检出率均为 `100%`。

---

### <a id="pb4"></a>PB4 · P2 · 第三方样式与 UI SDK｜CSP `style-src` 放行、`warren.styles` 注入与 `PluginUi` 强类型收敛

- **基线定位**：[`src/renderer/index.html:6-9`](../src/renderer/index.html#L6-L9)、[`src/renderer/globals.css:30-33`](../src/renderer/globals.css#L30-L33)、[`src/renderer/lib/plugin-ui.ts`](../src/renderer/lib/plugin-ui.ts)、[`packages/plugin-sdk/index.d.ts:419-515`](../packages/plugin-sdk/index.d.ts#L419-L515)。
- **改造步骤**：
  1. 修改 `src/renderer/index.html` 的 CSP：将 `style-src 'self' 'unsafe-inline'` 扩展为 `style-src 'self' 'unsafe-inline' warren-plugin:; font-src 'self' data: warren-plugin:`（`script-src` 维持 `'self' warren-plugin:`，严禁 `unsafe-eval`）。
  2. `package.json#warren` 新增可选 `styles?: string[]`（最多 4 个包内相对 `.css` 路径）：`plugin-runtime.ts` 在主窗口与（按需打开该插件的）`PopoverRoot` 中同步注入 `<link rel="stylesheet" href="warren-plugin://<id>/_v/<rev>/<css>" data-warren-plugin-style="<id>">`，并在所有插件挂载面根节点统一包裹 `data-plugin-scope="<id>"`；停用/换版时移除旧 `<link>`。
  3. 不另造平行布局系统，直接在 `packages/plugin-sdk/index.d.ts` 将 `PluginUi` 核心组件（`Button / IconButton / Input / Textarea / Switch / Checkbox / Badge / Card* / Field* / Dialog* / Select* / DropdownMenu* / Tabs* / ListRow*`）补齐精确 Props 类型，并在 `plugin-ui.ts` 仅增补 `SimpleMenu` 与 `SimpleSelect` 两个已内建 `<Group><Label>` 与 `onClick` 契约的防错封装。
- **验收标准**：
  - 真实 Electron 窗口（受 `index.html` CSP 约束）加载仓库外带 `styles: ["ui/panel.css"]` 的插件：浏览器 Console 零 CSP 报错，自定义 CSS Grid/Flex 与宿主 `--bg-canvas / --accent` 皮肤变量在主窗与 `Popover` 100% 生效，切换深浅皮肤实时响应，停用插件后 `<link>` 零残留。

---

### <a id="pb5"></a>PB5 · P0/P1 · 副作用归属账本｜前置快照恢复、防在途竞态代理归属保护与 `env.removed` 精确清理

- **基线定位**：[`src/main/db.ts:46-61,246-256`](../src/main/db.ts#L46-L61)、[`src/main/env/lifecycle.ts:580-600`](../src/main/env/lifecycle.ts#L580-L600)、[`src/main/env/session-factory.ts:255-290`](../src/main/env/session-factory.ts#L255-L290)、[`src/main/plugins/api/environment.ts:38-57`](../src/main/plugins/api/environment.ts#L38-L57)、[`src/main/plugins/installer.ts:386-452,455-511`](../src/main/plugins/installer.ts#L386-L511)、[`plugins/whistle/lib/instances.mjs:385-430`](../plugins/whistle/lib/instances.mjs#L385-L430)。
- **改造步骤**：
  1. **PW1 落地带前置快照恢复与代际串行的归属账本（H6 / M5 / M9）**：
     - `db.ts` 为 `environments` 追加 `proxy_owner_plugin`、`ca_owner_plugin`、`proxy_before_plugin`、`ca_before_plugin` 四列；
     - 归属检查与 `store.update` 置于同一同步事务（零中间 `await`）：插件首次接管时快照原值进 `*_before_plugin` 并设 `*_owner_plugin = pluginId`；插件传 `null` 释放或触发回退时校验 `*_owner_plugin === pluginId` 并**恢复为 `*_before_plugin` 快照值**（若已被人类手改置空归属或归属他方则抛 `PLUGIN_CONFIG_NOT_OWNED`）；人类手改 `proxy` 时同事务清空 `proxy_owner/before` 并自动回退残留非空 `ca_owner_plugin` 受管的 `trustedCa`（恢复 `ca_before_plugin`，M9）；
     - `dispatchHostCall` 校验 `active.disposed === false && epoch`（防在途死写）；`revertPluginManagedConfigs(pluginId)` 必须在 worker `exit` 后执行，覆盖 `running` 与 `dormant` 环境；`syncSessionNetwork` 与 `prepareSession` 每次重新读取 `store.get(id)` 最新权威配置并按单环境 `networkGen` 链串行化，仅在有效 `proxy` 实际变化（且顾及活跃 `DownloadItem` 保护，M5）时调 `await ses.closeAllConnections()`；同步简化 Whistle `bind/unbind` 移除强杀重启逻辑；触发时机覆盖 `disable('disable')`、`uninstall` 及 `update` 结束后未处于 `running` 态。
  2. **PW1 收拢 Whistle 数据路径**：新建 Whistle 实例默认 `WHISTLE_PATH` 落入 `<WARREN_HOME>/core/plugin-data/com.warren.whistle/whistle`（读兼容旧 `<WARREN_HOME>/whistle`）。
  3. **PW2 落地 `env.removed` 与防通配符精确清理**：`EnvironmentManager.remove(id)` 派发 `'env.removed'` 事件，并以 `substr(key, 1, length(?)) = ?`（前缀 `env:${id}:`）精确删除关联插件 KV；`account-manager` 同步惰性剔除已删 `envIds`。
- **验收标准**：
  - 完整覆盖 5 种边界：① `E0` 原本配置企业代理 `http://corp:3128` → Whistle `bind` 接管 → 停用或卸载 Whistle → `E0` **100% 恢复为 `http://corp:3128`**（绝不误置 `null` 暴露真实出口 IP，H6）；② 直连环境 `E1` 绑定 Whistle 后被停用、卸载、提权停用、或在途 `bind` 期间 worker 被 `SIGKILL` 后卸载 → `E1`（含 `running`、正在 `start` 竞态及 `dormant` 唤醒）`100%` 恢复直连无残留死端口；③ Whistle 绑定 `E2` 后人类手动将 `E2` 改为 `:9090`，受管 Whistle `trustedCa` 被同事务清理（M9），随后执行 Whistle `unbind` 或卸载时 `:9090` 完好保留；④ 普通修改环境名称不触发 `closeAllConnections()` 断流（M5）；⑤ 删除 `env_1` 时 `env:env_1:token` 被清，邻近 `env:enva1:token` 毫发无损。

---

### <a id="pc1"></a>PC1 · P1 · Agent 体验｜对齐 `plugin config <id> set --stdin`、`inputSchema` 与 Skill 注释全局转义

- **基线定位**：[`bin/commands/plugin.mjs:109-199,321-355`](../bin/commands/plugin.mjs#L321-L355)、[`bin/commands.mjs:514-549`](../bin/commands.mjs#L514-L549)、[`bin/cli.mjs:32-37`](../bin/cli.mjs#L32-L37)、[`src/main/skills/composer.ts:81-87,239-278`](../src/main/skills/composer.ts#L81-L87)。
- **改造步骤**：
  1. 在 `bin/commands.mjs` 的 `BOOLEAN_FLAGS` 与 `GROUP_FLAGS.plugin` 注册 `'stdin'` 与 `'raw'`；加固 `bin/cli.mjs` 的 `defaultReadStdin`（`1 MiB` 字节上限防 OOM），在 `plugin.mjs` 中**统一消费 `ctx.readStdin()`**：
     - `warren plugin config <id> set <key> [--stdin] [--raw]`：若目标 `setting.type === 'secret'` 且使用位置参数 `args[5]` 传值，直接报错退出码 `1`（`SECRET_ARGV_FORBIDDEN`）；
     - `warren plugin run / rpc` 支持 `--input=-` 或 `--stdin` 从 `ctx.readStdin()` 解析 JSON。
  2. 引入 **`ajv`（`^8.18.0`，MIT，仅主进程 `src/main/plugins/schema-validator.ts`）** 支撑 `PluginCommandDecl.inputSchema`：在 `validatePluginPackage` 阶段调 `ajv.validateSchema` 校验插件声明的 JSON Schema Draft-07/2020-12 合法性（禁止 `http(s)://` 远端 `$ref`，单 schema 序列化上限 `16 KiB`）；在 `PluginInvoker` 入口按 `(pluginId, digest, commandName)` 缓存编译后的校验函数拦截非法入参并返回结构化字段路径错误，`warren plugin run <id> <cmd> --help` 与兜底 Skill 自动从 `inputSchema` 生成参数说明表。
  3. 加固 `src/main/skills/composer.ts`：
     - `clampBytes` 在截断位置回退至合法的 UTF-8 字符边界（消除中文半字符 `\uFFFD` 乱码），严格执行单插件 `SKILL.md <= 12 KiB`、`SKILL.md + references` **合计 `<= 32 KiB`**、主索引表 `<= 8 KiB`；
     - **防嵌套绕过消毒**：对插件 `SKILL.md`、`references`、`summary`、`triggers` 执行 HTML 注释符全局转义（将所有 `<!--` 替换为 `&lt;!--`、`-->` 替换为 `--&gt;`，代码块外同步生效），从根源上令 `<!-- war<!-- warren:x -->ren:enabled-plugins:end -->` 等一切嵌套拼接攻击 100% 失效。
- **验收标准**：
  - `warren plugin config com.demo set apiKey secret123` 报错 `SECRET_ARGV_FORBIDDEN`（退出码 `1`）；`printf '%s' '[REDACTED]' | warren plugin config com.demo set apiKey --stdin` 成功（且兼容 `runCli` 注入的 `deps.readStdin` 单测桩）。
  - 注入含嵌套围栏 `<!-- war<!-- warren:x -->ren:enabled-plugins:end -->`、多字节中文正压 12KB 边界及 9 个大参考文档的测试插件：合成主 `SKILL.md` 围栏零逃逸、文本零 `\uFFFD` 乱码、单插件落盘总字节 `<= 32,768`。

---

### <a id="pc2"></a>PC2 · P2 · 用户治理体验｜`revoked` 显式权限撤销、无感热设置与 `reportExternalPids` 守护进程内存归因

- **基线定位**：[`src/renderer/features/plugins/plugin-card.tsx:107-180,494-513`](../src/renderer/features/plugins/plugin-card.tsx#L494-L513)、[`src/main/plugins/lifecycle.ts:700-709`](../src/main/plugins/lifecycle.ts#L700-L709)、[`src/main/memory-monitor.ts:251-267`](../src/main/memory-monitor.ts#L251-L267)、[`plugins/whistle/lib/w2-client.mjs:188`](../plugins/whistle/lib/w2-client.mjs#L188)。
- **改造步骤**：
  1. **支持压过 `auto` 策略的 `confirm` 权限单项撤销**：
     - `db.ts` 为 `plugins` 表追加 `revoked TEXT NOT NULL DEFAULT '[]'`，同步贯通 `registry.ts`（`loadPluginState / savePluginState`）、`uninstall`（清空 `revoked`）与 `update`（按新声明权限集裁剪 `revoked`）；新增 `PluginHost.revoke(id, permissions)`（仅限 `confirm` 层；手动 `grant` 时从 `revoked` 移除，手动 `revoke` 时从 `granted` 移除并写入 `revoked`，撤回 `'events.subscribe'` 时即时清空该插件事件总线订阅）；
     - `lifecycle.ts#hasPermission` 严格按 **`tier === 'denied'` 拒 → `revoked.includes(p)` 拒 → `granted.includes(p)` 放 → `pluginAutoApproves && tier === 'confirm'` 放** 判定；`PluginCard` 为每项 `confirm` 权限提供独立开关。
  2. **热推送设置**：`PluginSettingDescriptor` 增加 `reloadOnChange?: boolean`（默认 `false`）；未标 `true` 的设置修改直接更新内存并通过 IPC 发 `{ t: 'settings-changed', values }` 给 worker（暴露 `host.settings.onChange`），前端 `useSettings()` 响应式读取 `usePluginState()`，零子进程重启。
  3. **准确归因 `PPID=1` 的外部守护进程内存**：
     - 为 `runtime: 'host'` 新增受控 `host.process.reportExternalPids(pids: number[])`（主进程校验 `pid > 1` 且进程属主 UID 与当前用户一致，最多登记 32 个 PID；Whistle 在 `fork / start / stop / reconcile` 时上报存活 `w2` 实例 PID）；
     - `MemoryMonitor` 合并 `app.getAppMetrics()`（worker 自身）与单次 **`/bin/ps -ax -o pid=,ppid=,uid=,rss=`**（必须带 `-ax` 以覆盖 macOS GUI 下脱离控制终端的守护进程；匹配 worker 后代进程 + `reportedExternalPids` 去重），将真实总内存与 `PluginLifecycle.crashOf(id)` 投影至 `PluginCard` 与内存归因面板。
- **验收标准**：
  - 即便全局 `pluginPolicy = 'auto'`，用户在 `PluginCard` 关闭某插件的 `browser.navigate` 开关后，该插件调用 `host.browser.navigate` 立即抛 `PLUGIN_PERMISSION_DENIED`；重新打开开关立即恢复。
  - Whistle 启动 1 个 `w2` 实例（`PPID = 1`）后，`MemoryMonitor.snapshot()` 中 Whistle 的内存准确包含该 `w2` 守护进程 RSS；退出/停用 Whistle 后归零。

---

### <a id="pc3"></a>PC3 · P2 · 开发者体验｜物理隔离零删库风险的 `chokidar` 热监听 `warren plugin dev` 与 `esbuild` TSX 脚手架

- **基线定位**：[`src/main/plugins/installer.ts:144,388,476-482`](../src/main/plugins/installer.ts#L476-L482)、[`bin/commands/plugin.mjs:67-107`](../bin/commands/plugin.mjs#L67-L107)。
- **改造步骤**：
  1. **严格分离 `managedDirFor(id)` 与 `codeDirFor(id)` 并接入 `chokidar`（`^4.0.3`，MIT）稳态监听**：
     - 所有磁盘删除/移动/备份处（`installer.ts`）统一调 `managedDirFor(id)` 并前置执行 `assertInsideManagedRoot(dir, this.#root)` 硬守卫；
     - `plugin.devLink({ path })`（无条件必经独立 `OverlayHost` 红色持久代码执行审批卡确认，或由桌面 UI 经原生 `dialog.showOpenDialog` 显式选定目录；禁止指向系统根目录、`$HOME` 顶层或 `WARREN_HOME` 受管区，M10）在建链前执行 `realpath + access(R_OK) + readdir` 预检，遇 macOS 打包版 TCC 拦截 `~/Documents` 等受限目录立即返回清晰的 `PLUGIN_DEV_TCC_DENIED` 修复指引；对处于 `dev_link_path` 激活态的插件调用 `plugin.update` 直接拒绝并返回 `PLUGIN_DEV_LINK_ACTIVE`（防误写托管快照产生双源冲突）；
     - 新建 `src/main/plugins/dev-watcher.ts`，使用 **`chokidar.watch(devDir, { ignoreInitial: true, followSymlinks: false, awaitWriteFinish: { stabilityThreshold: 120, pollInterval: 40 }, ignored: ... })`**（忽略 `node_modules / .git / .DS_Store / *.db* / *.tmp / *.swp / *.map / *~`）：等待编辑器或 `esbuild --watch` 原子写盘稳定后再触发回调——纯前端/样式改动仅递增 `rev = dev-${seq}` 秒级热刷挂载面（worker PID 不变），后端/清单改动经 `withPluginLock(id)` 串行无损 `reload(id)`；解绑或退出时 `await watcher.close()` 零句柄泄漏。
  2. **基于 `esbuild`（`^0.28.2`，MIT，`devDependencies`，对齐 `vite@8.4.0` `peerOptional` 约束）升级 `warren plugin create <id> [--template=command|ui-sandbox|host-service]`**：
     - 在主仓 `devDependencies` 与生成的 `ui-sandbox / command` 插件模板 `devDependencies` 中配置受控版本的 `esbuild`（遵守 [`docs/DEPENDENCY-POLICY.md`](DEPENDENCY-POLICY.md)，零 `"latest"`、零运行时体积膨胀；纯 JS 零编译极简插件依然无需安装 `esbuild` 即可直接加载）；
     - `ui-sandbox` 提供开箱即用的 `esbuild` 构建脚本（`npm run build` / `npm run watch`）：后端 `src/server.ts` 打包为单文件 CJS `server.js`（适配 `node:vm`），前端 `src/app.tsx` 编译为 ESM `app.js`（`jsx: 'transform'`、`jsxFactory: 'app.h'`、`jsxFragment: 'app.Fragment'`，不打入第二份 React）+ `ui/style.css` + `SKILL.md` + `createTestPluginHost` 单测。
- **验收标准**：
  - **防删库红线测试**：对本地临时目录 `/tmp/my-dev-plugin` 执行 `warren plugin dev`，随后在 UI 点击该插件「卸载（勾选同时永久删除插件数据）」——断言 `/tmp/my-dev-plugin` 内**全部源码文件与 `.git` 100% 完好无损**！
  - 用编辑器原子写（`write temp + rename`）修改 `ui/panel.js` 与 `server.js`：前端 `< 500ms` 热刷新且 worker 不重启，后端 `< 1s` 热重载返回新结果。

---

## 6. 四道插件专项集成硬门（PG1 – PG4）与运行时必测探针清单

### 6.1 四道一票否决集成硬门（PG1 – PG4）

| 硬门编号 | 覆盖施工卡 | 一票否决验收线（Pass / Fail Criteria） |
|---|---|---|
| **PG1 · 信任、审批、秘密与同 Realm 减速带门** | PA1, PA2, PA4, PC1 | ① 生产窗口 `window.envApi === undefined`、`hostEnvApi` Proxy 零 `.bind` 暴露、二次领牌抛错、生产构建 bundle 中 `__WARREN_TEST_ENV_API__` 出现次数 `= 0`、`PLUGIN_UI` 顶层冻结、按插件 `capabilityToken` 阻断跨插件混淆代理（禁冒充 `accounts.reveal`）、`app.shell.openTab` 无权限必拒、`events.emit` 支持点号分层并强制 `plugin.<id>.*` 前缀与真实 `actor`，非官方 `app` 挂载时主窗高危 IPC 经 `OverlayHost` 二次确认，Vite HMR 与全量 UI 单测 `100%` 绿；② `withPluginLock` 门面与 `*Locked` 无锁内层分离（3 条嵌套链 `< 2s` 零重入死锁），RPC 调可执行代码类 `install / enable / update(含清单不变换码) / config.set(host) / uninstall(purge) / devLink` 无条件锁外必审 + 仅认 `OverlayHost` `approvalNonce` + 含 `preparedDigest` 单飞与指纹复验 + socket 断开即撤卡（隐藏态不卡 60s、不顶掉打开中的表单）；③ `warren.db*`（`secure_delete=ON` + `wal_checkpoint(TRUNCATE)` + `VACUUM`）`strings` 扫描零明文 `secret`，`list()` 零解密调用，秘密经 `OverlayHost` 录入，单键解密失败不吞插件；④ CLI `plugin config <id> set` 传 `secret` 明文 `argv` `100%` 拒绝，主进程 `ajv` 拦截非法 `inputSchema` 与不合规调用入参；⑤ Skill HTML 注释全局转义零嵌套逃逸、零 UTF-8 截断乱码。 |
| **PG2 · 双空间、受控网络与契约零漂移门** | PB1, PB2, PB3 | ① `31/31` 个页面级 `host.browser` 方法（连同 2 项环境级方法，排除 `waitForFunction` 永拒，共 34 项）通过 `{ui, agent} × {person, agent} × {PageKey 匹配/过期} × {前台/后台标签 withInputContext}` 矩阵，4 处可选参数消歧用例全绿；② `host.net.fetch`（`undici` v7 IP Pinning 覆盖直连与纯 `trustedCa` 环境 + `ipaddr.js` 含 `::/96` & `100::/64` + 回环代理 `proxy_owner_plugin` 校验 & Whistle 管理域名硬黑名单 + `bypassCustomProtocolHandlers`）零 Cookie 双向泄露，100% 拦截私网/管理域/DNS Rebinding/`> 2 MiB` 解压流，且 `.vite/build/main.cjs` 生产打包运行零报错；③ `semver` 标准区间校验、归档逃逸软链拦截与 `check-doc-contracts`（含 `CapabilitySpecs ↔ index.d.ts`、`bin/` 零第三方依赖、`src/renderer/` 禁 `ajv / undici / chokidar`）全绿。 |
| **PG3 · 热更新、软取消与副作用归零门** | PA3, PA4, PB5 | ① 修改 `./ui/*.js` 子模块后重载经 `/_v/<rev>/` 免刷主窗立即生效（旧 `rev` 返 `409` 防混载），`Popover` 仅按需加载单插件且跨插件切窗自动重置 Realm（`window.__probe` 零残留）；② 10 次 `plugin:run` 期间存量插件重复 `register` 次数 `= 0`；③ 超时软取消 `< 50ms` 中止 `runAction/waits`（保护原子输入序列边界），无外部租约时立即释放 `withLease`、带外部 `--lease` 时保留外部租约，`cancelledIds` 100% 拦截孤儿续体后续 `host-call`（零幽灵点击）且并发正常 RPC `100%` 存活；④ 停用/卸载/提权停用/在途崩溃卸载 Whistle 后，`running` / `starting` / `dormant` 环境 `100%` 恢复 `proxy_before_plugin` 原代理快照（无原代理则恢复直连），人类手改代理联动清理残留受管 `trustedCa` 且不被 `unbind` 误清，删 `env_1` 零 `LIKE` 误伤。 |
| **PG4 · 仓库外第三方生态与防删库闭环门** | PB4, PC2, PC3 | 在仓库外独立目录完成 `warren plugin create --template=ui-sandbox` → `esbuild --watch` + `chokidar` 托管的 `warren plugin dev`（经红色持久执行审批）原子保存秒级热更 → 真实 CSP 下加载 `warren.styles` 跟随 8 套皮肤 → `--stdin` 写加密 `secret` → `auto` 策略下单项 `revoke` 权限生效 → 监控 `PPID=1` 守护子进程内存 → 在 `dev` 直链态点彻底卸载验证本地源码目录 `0` 文件丢失 → 正式打包 `.tgz` 安装闭环，且 `npm audit` 零高危漏洞、零 GPL/AGPL 依赖。 |

### 6.2 异构终审要求的 6 项运行时必测探针清单（纳入对应波次自动化验证）

1. **[PW1 实测] SQLite 明文物理擦除校验（H4）**：先写入明文 canary secret，执行 `PRAGMA secure_delete = ON` + 加密迁移 + `PRAGMA wal_checkpoint(TRUNCATE)` + `VACUUM` 后，对主库与 `-wal/-shm` 文件执行字节扫描断言 `<canary>` 命中数 `= 0`。
2. **[PW2 实测] `undici` v7 `Agent` 构造兼容性（M7）**：单测实证当前安装的 `undici` v7 `new Agent({ connect: { lookup } })` + `fetch(url, { redirect: 'manual', dispatcher })` 正常运作且不依赖已废弃的 `maxRedirections`。
3. **[PW2 实测] `ipaddr.js` 对 IPv4 兼容与特殊 IPv6 地址分类（M6）**：单测实测 `ipaddr.parse('::7f00:1').range()`、`ipaddr.parse('100::1').range()` 等行为，并锁定 `net-guard.ts` 第一层 CIDR 禁区 100% 拦截。
4. **[PW2 实测] Electron 45 `ses.fetch` 手动重定向与认证代理行为（H5）**：在 Electron 冒烟测试中实测 `ses.fetch(url, { credentials: 'omit', redirect: 'manual', bypassCustomProtocolHandlers: true })` 是否返回真实 `3xx + Location`（而非 `opaqueredirect`）以及认证代理下是否正常触发 `login` 不报 `407`；若任一不满足，同一波次内直接落地并锁定 `net.request({ session: ses, useSessionCookies: false, redirect: 'manual' })` 实现。
5. **[PW2 实测] 启用网络规则（`interceptor.ts`）时的代理出口保持（H5）**：实测环境同时开启网络规则与代理时，携带 `bypassCustomProtocolHandlers: true` 的插件 `host.net.fetch` 严格走该环境代理出口而不漂移至 `defaultSession`（若顺带检出环境页面流量在 `interceptor.ts` 漂移的独立问题，单列记录并评估无回归点修或风险备注）。
6. **[PW2 实测] Whistle 管理域名旁路阻断（H5）**：实测绑定 Whistle 代理的环境下，插件请求 `http://local.whistlejs.com/...`、`http://rootca.pro/...` 等管理端点 `100%` 被 `net-guard` 在发包前阻断，零抓包会话或 `Cookie` 泄露。

---

## 7. 无损迁移与回滚预案

1. **SQLite 纯追加列兼容**：仅在 `db.ts` 的 `ADDED_COLUMNS` 追加 `environments.proxy_owner_plugin`、`environments.ca_owner_plugin`、`environments.proxy_before_plugin`、`environments.ca_before_plugin`、`plugins.revoked`、`plugins.dev_link_path` 六列，老库零重建；回退旧版本时多余列被安全忽略。
2. **秘密配置物理擦除与零热路径阻塞迁移**：建连即开 `PRAGMA secure_delete = ON`；存量 `plugin_values (scope='secret')` 明文在 `app.whenReady()` 且 `cipher.isAvailable()` 为真时，经即时 `encrypt → decrypt` 回环相等校验后同事务迁移为 `enc:v1:`，随后执行 `PRAGMA wal_checkpoint(TRUNCATE)` 与一次性 `VACUUM` 擦除历史明文页；`list()` 永不触发解密，跨签名环境单键解密失败局部置 `decryptionFailed: true` 引导经 `OverlayHost` 重输，绝不吞没插件或阻塞主线程。
3. **协议与 API 100% 向后兼容**：`warren-plugin://` 兼容有/无 `/_v/<rev>/` 路径（拒绝新包顶层保留名 `_v`）；`runtime-base.ts` 兼容 `dispose` 与 `deactivate`；31 个页面级与 2 个环境级 `host.browser` 方法在既有签名调用下零行为破坏，双官方插件平滑升级。

---

## 8. 远期备选 RFC（明确移出本轮 PW1–PW3 范围）

1. **跨源 `iframe` 强隔离 UI 挂载面（`uiIsolation: 'iframe'`）**：待未来开放不可信第三方 UI 插件生态时单独设计——必须由 `plugin-protocol.ts` 在保留路径合成带严格 CSP 的 bootstrap HTML（绝不放开包内任意 `.html`）、在 `index.html` 增开 `frame-src warren-plugin:`、利用 `warren-plugin://<id>` 天然跨源特性采用 `sandbox="allow-scripts allow-same-origin"`（避免降级为 `Origin: null` 破坏 ESM/相对路径并防止打开 `Access-Control-Allow-Origin: null` 口子），并定义独立的无 React 实例跨帧声明式 UI/RPC 协议。
2. **插件受控环境级网络拦截规则（`host.net.*Rule`）**：鉴于 Electron `ses.protocol.handle` 会令整个环境共享 `Session`（含 `Person Space`）跳过 Chromium CORS 校验，未来若需向 `sandbox` 插件开放，须单设独立高危 `confirm` 权限、在环境地址栏常驻「网络已被插件接管（CORS 放宽）」风险标识，并评估 `webRequest` 只读/改头替代路径。
