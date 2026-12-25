# Warren — 当前权威交接总表

> **定位**：高信噪比当前状态与架构边界总表（2026-12-25 起精炼维护，硬门 `<= 250` 行）。
> 完整历史波次施工流水账（原 1,523 行）已无损迁入 [`docs/archive/HANDOFF-HISTORY-2026-Q4.md`](archive/HANDOFF-HISTORY-2026-Q4.md)；60→90+ 可信协作重构总纲见 [`docs/WARREN-TRUST-AND-DELIVERY-PLAN-2026-12-25.md`](WARREN-TRUST-AND-DELIVERY-PLAN-2026-12-25.md)；全部文档导航见 [`docs/README.md`](README.md)。

---

## 1. 产品定位（L1 → L4）

Warren 是面向 AI Agent 与人类协同的**本地隔离浏览器工作台**：每个 **Environment** 拥有独立 Chromium `Session`（Cookie / `localStorage` / 缓存）、独立代理出口与 CA 信任边界，以及共享登录态但标签与写权分离的 **Person / Agent** 双空间。

| 层次 | 使用者目标 | 默认闭环与交付边界 |
| --- | --- | --- |
| **L1 首次交办** | 零背景跑通第一个受控任务 | 离线双空间演示/示例 → 自动租约观察与操作 → 接管/结束 → 回到 `Person` 页 |
| **L2 多任务盯盘** | 同时看护多项任务并定位异常 | 巡检墙按紧急度分层 → 图/文/进入/接管同源绑定目标 `PageKey` |
| **L3 排障与恢复** | 看清失败区间，不重放已生效写操作 | 带代际快照、非原子逐步 `batch` 回执、环境总预算持久遥测、脏页休眠保护 |
| **L4 生态与治理** | 抓包改写、测试账号填充、插件与配额调优 | 随包离线双官方插件任务卡（Whistle / Account Manager）与折叠高级开发者入口 |

---

## 2. 七大单一事实源架构

主进程持有唯一运行时真相，UI / CLI / 插件只消费受权投影，禁止跨文件重复猜测：

| 决策域 | 唯一权威模块 / 符号 | 核心契约与职责 |
| --- | --- | --- |
| **观察目标解析** | [`src/main/env/target-resolver.ts`](../src/main/env/target-resolver.ts)（`PageKey` / `WorkspaceView`） | 展示、被控、观察三分离；无 `Agent` 页绝不拿 `Person` 顶替；异步快照/缩略图双校验防串页 |
| **生命周期与容量/回收** | `EnvLifecycle`（[`src/main/env/lifecycle.ts`](../src/main/env/lifecycle.ts)）+ `CapacityLedger`（[`src/main/env/capacity-ledger.ts`](../src/main/env/capacity-ledger.ts)）+ `reclaimDecision`（[`src/main/domain/reclaim-policy.ts`](../src/main/domain/reclaim-policy.ts)） | 显式运行状态机与 `runId` 代际校验；并发 `start/wake` 原子预留槽位（`reserved + resident <= effectiveMaxRunning`）；`ready/wake` 自建单调时钟基准，闲置/LRU/压力/批量共用单一 `reclaimDecision` |
| **控制权与托管会话** | `LeaseCoordinator`（[`src/main/env/lease-coordinator.ts`](../src/main/env/lease-coordinator.ts)）+ `ControlSummary`（[`src/shared/types/environment.ts`](../src/shared/types/environment.ts)） | 分离瞬时写锁与跨步托管会话代际（`acting` / 等待下一步 / 无活动 / 人工接管），接管瞬间作废旧写锁，`finish` 按会话代际结束 |
| **标签与页面操作** | `TabManager`（[`src/main/tabs.ts`](../src/main/tabs.ts)）+ `PageOps`（[`src/main/env/page-ops.ts`](../src/main/env/page-ops.ts)） | 维护标签代际与内存编辑脏状态（零内容采集），承接导航/刷新/缩放/视口预设/下载；`EnvViewCoordinator` 收缩为原生层布局与显隐 |
| **可见性抓图队列** | `PreviewCaptureQueue`（[`src/main/env/preview-capture-queue.ts`](../src/main/env/preview-capture-queue.ts)） | 受原生窗口 `isVisible && !isMinimized`、筛选与视口交集门控；隐藏期零自动抓图且不干扰后台 Agent |
| **增量实体流** | `WorkspaceStream`（[`src/main/env/workspace-stream.ts`](../src/main/env/workspace-stream.ts)） | 单调 `revision` 实体增量合批推送（缺口才全量重同步），配合侧栏与巡检网格虚拟挂载 |
| **遥测预算 / 配置 / 回执** | `Telemetry`（[`src/main/telemetry.ts`](../src/main/telemetry.ts)）+ `resolveEffectiveSettings`（[`src/main/domain/effective-settings.ts`](../src/main/domain/effective-settings.ts)）+ `CommandReceipt`（[`src/shared/types/receipt.ts`](../src/shared/types/receipt.ts)） | 四级遥测配额（单次查询 `300` / 单活跃标签每类 `300` / 单环境跨历史标签 `6,000` 条 · `16 MiB` · `7` 天 + 写失败熔断）；启动环境变量/存储/默认三分离按差异派发；跨进程五态判别联合回执，禁下层吞错报假成功 |

---

## 3. 不可推翻的架构与安全边界

- **核心技术栈与路线**：不换 Chromium 内核（Electron 45.5 + CDP）、不另起第二浏览器栈、不做 MCP（统一 `warren` CLI 显式寻址 `<env>`，选中不等于有写权）；观察主通道为 a11y 树；输入遮罩为原生 `WebContentsView`；遥测走原生 `console-message` / `webRequest`（禁常驻 `Runtime.enable` / `Network.enable`）；选择器定位一律跑 `Page.createIsolatedWorld`（禁向被控页注入全局变量或 `data-*`）。
- **7 层原生视窗槽位**（唯一权威 [`src/main/ui/layer-order.ts`](../src/main/ui/layer-order.ts) `LAYER_SLOTS`）：`below → page → pageSecondary → devtools → shield → splitter → overlay`；独立原生 `tooltip` 子窗口（`tooltip-host.ts`）不占层槽；禁止业务模块直接调 `addChildView` 猜层级。
- **几何与皮肤契约**（唯一权威 [`docs/ui-design-language.md`](ui-design-language.md) 与 [`src/shared/skin.ts`](../src/shared/skin.ts)）：基础几何统一标准圆弧圆角（`4 / 6 / 8 / 12 / 14 / 20 / 30 / 999px`，禁用 `superellipse`）；结构 Token 锁定，皮肤层为 **4 套内置双模皮肤（8 组色板）× 12 色键**（`canvas`、`frame`、`sidebar`、`surface`、`text`、`textMuted`、`border`、`accent`、`accentForeground`、`success`、`warning`、`danger`）；产品组件只用 `src/renderer/components/ui/`，禁 import `ui-reference`。
- **权限分层与人类独占策略**（唯一权威 [`src/shared/permissions.ts`](../src/shared/permissions.ts)）：19 项（`granted` 6 / `confirm` 8 / `denied` 5），禁二次拷贝；`controlPolicy` 与环境级 `approval` 仅桌面 UI IPC 可写。
- **凭据与认证底线**：
  - **插件秘密加密（`SecretCipher`）与幽灵 Vault 校准**：独立 Vault 模块与 `vault.list` 已于 commit `7947ff3` 移除；通用插件 `type: 'secret'` 设置项改经主进程注入式 `SecretCipher`（`safeStorage`）以 `enc:v1:` 密文存 `warren.db`（启用 `PRAGMA secure_delete = ON` + `wal_checkpoint(TRUNCATE)` + 首次迁移 `VACUUM`，`list()` 热路径零解密，秘密经独立 `OverlayHost` 录入，CLI 禁明文 `argv` 改走 `--stdin`）；`vault.fill` 权限仅门控 `host.browser.fillSecret`。代理认证缺凭据直接拒绝；证书放宽仅限单环境 `trustedCa`（`X509Certificate.verify`）；宽 Cookie `read/write` 永久 `denied`（仅走受控 `storage.cookie.port`）。
  - **`com.warren.accounts` 产品例外**：仅限测试 / 可丢弃开发账号，明文独立存于 `WARREN_HOME/core/plugin-data/com.warren.accounts/data.db`（防 `warren-plugin://` 暴露，禁扩散至 Vault 或其他插件），UI 持续展示警告。域名绑定采用 Agent-first 三态（`unrestricted` / `restricted` / `invalid`，非法域名拒保存防静默退化，非空域名由宿主 `fillSecretInto` 强校验并防 TOCTOU 跳变）；主进程强认证 `caller !== 'ui'` 时禁操作 `Person Space`、禁 `allowCrossOrigin`，且永不返回明文密码 / TOTP / 用户名。
- **插件运行时与 CSP**：插件清单 `package.json#warren`（`apiVersion: "4"`）；`node:vm` 非安全沙箱（全权走 `runtime: "host"` 并在安装时明示）；渲染层 CSP 为 `script-src 'self' warren-plugin:; style-src 'self' 'unsafe-inline' warren-plugin:; font-src 'self' data: warren-plugin:`（严禁 `unsafe-inline` / `unsafe-eval` 进入 `script-src`）。
- **休眠连续性与零内容采集**：编辑脏状态探针只记布尔/代数，绝不采集表单值、密码或按键序列；休眠保留 Cookie / 会话存储与标签网址，唤醒重新加载页面（未提交表单与临时 JS 状态可能丢失）；后台/批量休眠自动跳过脏页，手动 CLI 休眠需显式 `--discard-unsaved`。
- **唯一数据根**：`WARREN_HOME`（默认 `~/.warren`，由 `src/main/paths.ts` 与 `bin/paths.mjs` 同步维护）；测试凭据一律 `[REDACTED]`。

---

## 4. W0–W5 落地能力与当前验收边界

### 4.1 工程与交付能力（W0–W4 已合入主干；W5 阶段 1 收口中）

| 波次 / 提交 | 已落地关键能力 |
| --- | --- |
| **W0 (`2771557`)** | `npm run bootstrap:all` / `npm run verify:clean` 干净依赖与门禁（严禁 `whistle` 退回全局 `w2`）、`scripts/check-doc-contracts.mjs`（含 `AGENTS.md <= 20,000B`、层槽/色键/CLI 校验）、隔离 Electron 冒烟底座 `scripts/verify/` |
| **W1 (`0202390`)** | `PageKey` 目标解析防串页（F02/F03）、单事务 `groupId` 原子创建（F08）、`CommandReceipt` 清零吞错（F09）、同源 `quickstart-manifest.json` 自动/显式租约（F01）、非原子 `batch` 区间回执（F17）、F21 账号信任边界与三维矩阵测试 |
| **W2 (`7e2068a`)** | `resolveEffectiveSettings` 差异派发（F04）、`CapacityLedger` 并发预留（F05）、编辑脏探针与 `--discard-unsaved`（F06）、单调时钟与单一 `reclaimDecision` 12×5 保护矩阵（F07） |
| **W3 (`8403225`)** | 7 态空/停舞台与离线双空间演示沙盘（F10）、中文可读短码环境 ID（F11）、任务优先级 `RadioGroup` 巡检墙与键盘无障碍（F12/F14）、控件级设置直达检索（F13）、`ControlSummary` 托管会话状态机（F18） |
| **W4 (`7dbd9b2`)** | `PreviewCaptureQueue` 原生可见性门控（F15）、`WorkspaceStream` 增量流与 G5 虚拟化（F16）、四级遥测总预算与写故障熔断/墓碑防复活（F20）、`PageOps` 剥离与 `account-manager` 四层 `src/` 确定性单文件打包（`build-account-manager.mjs` + `tests/architecture-boundaries.test.ts`） |
| **W5（阶段 1 实施）** | 随包离线双官方插件 `.tgz` 与任务卡目录（F22）、Developer ID 签名公证硬门 + 零外部 Node `ELECTRON_RUN_AS_NODE=1` 随包 CLI 启动器 + 流式限内存带超时取消更新器 + 重写 `RELEASE.md`（F24）、`HANDOFF.md` 分卷瘦身与文档对齐（F25） |
| **插件 3.0 PW1 (`857c1e0`)** | 门面 `withPluginLock` 与 `*Locked` 防重入分离、可执行代码全覆盖 `PluginApprovalGate`（锁外审批 + `approvalNonce` 防自批 + 连接断开撤卡）、零 `.bind` 一次性领牌与能力令牌防混淆代理、`SecretCipher` 物理擦除 & 热路径零解密、`/_v/<rev>/`（`409` 防混载）与 `Popover` 切窗重置 Realm、`cancelledIds` 软取消及带 `proxy_before_plugin` 前置快照恢复的归属账本 |
| **插件 3.0 PW2 (`8569454`)** | 31+3 双空间 `PageKey` / `withInputContext` 浏览器 API 对齐、`undici v7 + ipaddr.js` 五重硬化 `host.net.fetch`（禁 Whistle 管理域与回环借用、纯 `trustedCa` 走 `undici` IP Pinning、`net.request` 手动重定向防 `interceptor` 漂移）、`semver` 区间与归档逃逸软链校验、动态插件快捷键（含 `devtools-host`）、CLI `--stdin` + 主进程 `ajv` `inputSchema`、Skill HTML 注释全局转义与 `env.removed` `substr` 精确清理 |
| **插件 3.0 PW3（当前交付）** | CSP `style-src / font-src` 放行 + `warren.styles` 双窗 `/_v/<rev>/` 注入与 `data-plugin-scope`、`PluginUi` 强类型与 `SimpleMenu / SimpleSelect` 防白屏薄封装、`plugins.revoked` 单项撤销压过 `auto` 策略、`reloadOnChange` 默认无重启热推（`host.settings.onChange`）、`host.process.reportExternalPids` + `ps -ax` 归因 `PPID=1` 守护进程内存、物理隔离 `managedDirFor`/`codeDirFor` 零删库风险 `chokidar` 热监听（`warren plugin dev` 红色持久执行审批）与 `esbuild` TSX 三模板脚手架、CI `SIGNING_KEYCHAIN` 热修 |
| **G0-B 静态治理（`main`）** | 零垫片拆出 `settings-defaults.ts` 与 `shared/update-interval.ts` + `shared/terminal-sanitize.ts` 破除值循环与 `src→bin` 逆引；上线 `.dependency-cruiser.cjs` 12 条硬禁令（`check:deps`）；双运行时 `tsconfig.checkjs.{node,ui}.json` 清零 JS 类型盲区（`plugins/whistle/lib/traffic.mjs:755` 留 `@ts-expect-error` 待 v2.1 Δ-0）；三域物理隔离同构 `expected-error` 清零 19 处空 `catch`；上线 `oxlint --type-aware --deny-warnings` 与 AST `scripts/check-code-health.mjs` + `--verify-ratchet` 防篡改自锁棘轮（含存量 12 条 type-aware 规则 0 净增基线） |
| **G0-C 零兼容大扫除（`main`）** | 整删已退场的 `scripts/regress/`、一次性 `scripts/verify/batch0..6`、渲染层 9 个孤儿 UI 组件与 `ipc.ts`、`surface.ts` 7 个死导出及 `src/main/browser/redact.ts` 兼容转出；下线 `env:delta` 双轨广播，统一窄失效通道 `app:invalidated`（补齐 DevTools 外部关闭与无 origin 页缩放/预设通知）并将 `workspace:delta` 收窄仅发主窗；清理过时 `environments.json`/`running.json` 导入、新建库停建空 `vault` 表、`telemetry.ts` 微步回填（保留 `sweepExpired`）、Whistle 旧端口猜测回退、`resolveOfficialArchiveInline`、`dirFor` 别名、`host.vault.mask` 与旧 `BatchDeltaReceipt`；新增原子 `env:setPinned(id, pinned)` 消除前端整组覆盖竞态；上线 `knip.json` + `scripts/check-knip.mjs`（`check:knip`，死文件/依赖/二进制全 0）并补齐 `test-changed.mjs` 路由 |
| **v2.1 Wave Δ-0（`main`）** | 脱敏入库 [`WARREN-UIUX-V2.1-DELTA-PLAN.md`](WARREN-UIUX-V2.1-DELTA-PLAN.md) 与 [`WARREN-PRE-RELEASE-HUNT-PROMPT-V1.md`](WARREN-PRE-RELEASE-HUNT-PROMPT-V1.md)；剥离 `interceptor.ts` 运行时 `electron` 依赖并抽出 `session-net-fetch.ts` 焊死 5 处 `defaultSession` 代理逃逸（附 `pw2-electron-net-probe.mjs` 实证 `directTargetHits === 0` 与 `POST omit` 头体完整）；`ensureNetworkSynced` + `wake-sync.ts` 封堵冷环境 `fetchInSession` 与唤醒首跳直连竞态；`stripProxyCredentials` / `redactEnvironmentProxy` 覆盖全部 10 处对外出口（`CreateEnvCard`/`EditEnvCard` 补内联校验与凭据只写提示）；`OverlayRoot` + `ConfirmCard` 修复矮视口外层滚动；Whistle 四处 `clearIntents` 默认 `removeValues: false` 并修复 `traffic.mjs` `'fiddler'` → `.saz` 导出 Bug（`escapes.tsExpectError` 与 `TS_EXPECT_ERROR_ALLOWLIST` 归 `0`） |
| **v2.1 Wave Δ-1（`main`）** | 清零唯一 `OPEN P1` `A-07`（小容器 `rawPadTop` 下限提至 `40px`）及全部 14 项 P1 假闭环与 `B-20`（`Switch`）：地址栏 `stageReplaced` + `isImeEvent` 短路、`aria-controls` 按联想显隐与 `<520px` 自动折叠进 `More`（保留 PW2/PW3 插件槽）；标签拖拽 `Escape` 补 IME 守卫；侧栏透传 `loadError`/`onRetryLoad` 防假空态；`capturePointerDrag` 补 `lostpointercapture` 并接入 `PanelResizer` 与 `Switch`（移除 `setTimeout + root.click` 及 `eslint-disable`）；`OverlayCard` 补 `useId()` 无障碍关联；`CommandBarCard` 补加载/错误态与并发互斥锁；`plugin-store` `setEnvPinned` 建 FIFO `pinQueue` 且 `memory-panel` 复用同入口并修 `memory-panel.test.tsx` 竞态；修正「非隐私记录」文案；`telemetry-store` + `StorageInspectorPanel` 补 `cookiesError`/重试；控制台/网络超 `120` 条显式提示与控制台单行复制；Whistle `proxy-page` 新建/删实例接 `dirtyGuard`、`traffic-doctor` `doCaptureLink` 优先当前环境并暴露 `agentError`、`inspector.js` 消除空 `.catch` |
| **v2.1 Wave Δ-2（`main`）** | 清零工作台、侧栏、标签条、地址栏、命令栏与活跃 UI 原语体验/无障碍债（跳过已归档 `B-22` `context-menu.tsx` 与 `B-23` `popover.tsx`，保留 `App.tsx` 在用 `autoCompactViewport` 与 PW2/PW3 插件 3.0 逻辑）：侧栏搜索命中分组名 + 零结果「清空搜索」+ 隐藏空「未分组 0」+ `176px` 容器查询隐藏 `⌘K` + 选中行动作静息可见 + 动作层不占静态宽 + 出口标签 `min-w-[44px]` + 底栏插件均分 + 右键禁用停机接管/空分组批量动作与去 CLI 术语；`SurfaceTab` 消除 `role="tab"` 嵌套按钮、补方向键漫游与移除 `Backspace/Delete` 关签，`EnvironmentSpaceSwitcher` 补 `tablist/tab` 与 `tabular-nums`，`globals.css` 校准 `--chrome-tab-floor: 84px`/窄签静音折叠与 `prefers-reduced-motion` 覆盖浮层动画；标签条右键复制 toast 与走冻结关闭、智能 URL 尾段、`stage-overlays` 复制报错与长名截断、`address-input` 大小写/IDN、地址栏空回车静默与 `loading` 保留复制、`environment-store` 清缓存显环境名与精准回退、`environment-stage` 补齐 DevTools/缩放/打印/保存 `.catch`、`plugin-badges` 字素簇切片与 `labels`/`format` 词表及 `NaN`/`0 分` 防护；`EditEnvCard` 代理即时生效提示与 ID 芯片、`CommandBarCard` 多词 AND 检索 + `combobox/listbox` ARIA（`overlay-root` 放行 `data-inline-results` Esc）、`FormCard` `aria-invalid/describedby` 与 `form-schema` 保留 `select.required`、`popover-layout` 钳位 `workArea` + `popover-host` 关窗归还焦点、`popover-root` 联想 `title`/下载与内存报错/`ViewportView` 键盘导航、`tooltip-root` 贴边翻转、`action-tooltip` 泛化 `HTMLElement`、`ErrorBoundary` 改用 `Button` + 复制错误信息、`select`/`checkbox`/`dialog`/`menu`/`dropdown-menu`/`alert-dialog`/`spinner`/`theme-tokens`/`ui/README.md` 收敛且 `oxlint-disable` 维持 `12` |
| **v2.1 Wave Δ-3（`main`）** | 清零设置中心 10 项体验债与检查器引导（`C-11/13/14/15/17/18/20`、`E-10/12/13`）：抽离同层 `general-appearance-cards.tsx`（`general-panel.tsx` 降至 `901L`）；`general-panel`/`diagnostics-panel` 校验 `openDataDir().opened`；切换内置皮肤前确认清空 `skinOverrides` 并重置 `jsonDraft`、渲染主题 `hint`、JSON 覆写说明与折叠顶分隔线；「检查更新」移入 `ItemActions` 消除 `+14px` 右凸并补 `updateInterval` `disabled`；统一「本地数据目录 / 打开数据目录」去裸 `WARREN_HOME`；`diagnostics-panel` 去除重复清理历史改跳浏览器设置、告警项补直达修复按钮；`system-doctor.ts` 诊断详情中文化（去裸 `journal_mode=` / `runtime.json`）；`memory-overview-card` 归一化分段进度条总宽 `<=100%`、拆 `aria-busy`/按钮忙文案、批量清理缓存与休眠增加确认；`memory-policy-form` 零值显「不自动休眠 / 不限制」并抽 `formatAdvancedSummary`；`memory-attribution-tabs` 移除 `w-20` 截断并中文化 `host`/`sandbox`（严禁称安全沙箱）；`browser-panel`/`approval-panel`/`agent-panel` 统一 `SettingsSection/ItemGroup` 并补筛选/重置/`title`/`flex-wrap`（36 项 `data-setting-id` 全保）；`settings-page` 侧栏响应式宽度；`skin.ts` `--chart-4` 随 12 色板与 `accent` 覆写动态派生；`inspector-panels.tsx` `NetRulesPanel` 移除过期全局「代理」页指引并复制带 `envId` 的完整 `warren net rule add` 示例（与 `bin/commands.mjs` 同源） |
| **v2.1 Wave Δ-4（`main`）** | **Phase v2.1 全波次收口**：`OverlayHost` 增加非抢占 FIFO 队列与 `#opening` 竞态锁（仅 `command-bar` 可抢占非 `pluginApproval`，`resolveApproval`/`approvalNonce` 零破坏，`cancelApproval` 支持撤回排队审批卡）；`PluginSurfaceDecl` / `package.ts` / `plugin-sdk` 扩展 `inspectorTab.requiresRunning?: boolean`（双官方插件显式声明 `false`，停机环境放行抽屉与溢出菜单）；`plugin-store` 暴露 `loadError` 并在 `PluginsPanel` 支持重试/一键重载/查看日志，`PluginCard` 常驻内联 `setting.description`，`PluginBoundary` 换用组件库 `<Button>`；`com.warren.accounts` 拆出 `account-editor-validation.js`/`account-detail-totp.js`/`import-export-dialogs.js` 完成前端校验与计数、`导入 JSON / CSV`、跨站域名对比确认、彻底删除危险色、百条分页、`title` 提示与推荐环境展开、动态快捷键读取、`limit: 100`、快捷新建密码掩码、`Intl.Segmenter`、`useTotp` 纯 updater 与 `max: 128`；`com.warren.whistle` 拆出 `line-number-editor.js`/`preset-labels.js`/`tab-doctor.js` 完成节流窗口化行号、移除行内删除 `opacity-0`、预设层与诊断项中文化、移除硬编码 `'/tmp'`、Headers JSON 内联错误、响应式 timings 栅格、单实例显 `storage`、`BIND_NONE`、语义色 Token 与紧凑网络列表一键复制 URL；已重打包同步双官方 `.tgz` 与 `official-catalog.json` |
| **G1-W1（`main`）** | **零缓冲棘轮 + 四大模块拆瘦 + 高 CC 消峰**：清零 `scripts/check-code-health.mjs` 中 `V21_OVERLAP_FILES`、`V21_LINE_BUFFER=0`、`V21_CC_BUFFER=0` 并单向收紧基线（`largeFiles` `18→13`、`highComplexityFns` `56→50`、`silentCatches` `363→361`、`maxTotalErrorIgnores` `396→393`、`knip exports` `224→211`）；先测后拆 `input-shield-view.ts`（→ `input-shield-styles.ts` / `input-shield-script.ts`）、`rpc/browser.ts`（→ `browser-helpers.ts` / `browser-interaction.ts` / `browser-read.ts`，保 `rpc=175`）、`inspector-panels.tsx`（→ `inspector-shared.tsx` / `inspector-events-panel.tsx` / `inspector-console-panel.tsx` / `inspector-network-panel.tsx`）、`plugins/whistle/lib/traffic.mjs`（→ `traffic-normalize.mjs` / `traffic-export.mjs` / `traffic-replay.mjs`）；表驱动重构 `plugins/whistle/agent-api.mjs::callAgentApi`（CC `100→<=25`）并拆分 `src/shared/skin.ts::deriveSkinCssVars`（CC `37→<=25`，10 组色板字节级等价）；已重打包同步双官方 `.tgz` |
| **G1-W2（`main`）** | **CLI 表驱动消峰 + 浏览器高 CC 清零 + CDP 清理吞错收敛**：先测后拆（新增 `tests/cli-command-dispatch.test.ts` 并扩充 `browser-ops`/`ops-v3-diff-batch-flow`/`browser-actions-and-waits` 锁死行为与 `test-changed.mjs` 路由）；拆瘦 `bin/commands/browser.mjs`（→ `browser-actions.mjs` / `browser-read.mjs` / `browser-ops.mjs` + 表驱动入口，`largeFiles` `13→12`），表驱动重构 `env.mjs` / `plugin.mjs`（+ `plugin-helpers.mjs`）/ `data.mjs::runFlowCommand` / `system.mjs::runExecCommand`；拆解 `snapshot-compact.ts` / `batch.ts`（+ `batch-parser.ts`）/ `reader.ts` / `action-delta.ts` / `snapshot.ts`（+ `snapshot-dom-augment.ts`）/ `ax-tree.ts` / `form-actions.ts`（`highComplexityFns` `50→34`，目标高 CC 全清零）；按 7 类白名单与结构化告警收敛 `src/main/browser/**` 与 `bin/output-guard.mjs` 吞错（`silentCatches` `361→255`、`maxTotalErrorIgnores` `393→385`、`knip exports` `211→210`、`types` `91→90`） |
| **G1-W3（`main`）** | **拆瘦 3 大主进程协调器 + 7 项高 CC 消峰 + 预期清理吞错收敛**：先测后拆（扩充 `w4-telemetry-budget` / `w3-control-session-and-demo` / `w2-lifecycle-g3-integration` / `v21-delta0-network-barrier` 锁死 WAL 熔断墓碑、租约状态机、冷启 abort、`wake-sync` 同步屏障与回滚）；拆瘦 `telemetry.ts`（`605L`，→ `telemetry-schema.ts` / `telemetry-budget.ts` / `telemetry-attach.ts`）、`env/lease-coordinator.ts`（`721L`，→ `lease-errors.ts` / `lease-approval.ts` / `lease-shield-sync.ts`）、`env/lifecycle.ts`（`749L`，→ `lifecycle-start.ts` / `lifecycle-reclaim.ts`，保 `#private` 封装与 `wake-network-sync-failed` 回滚）；消峰 `workspace-stream.ts::flush`、`domain/memory.ts::aggregateMemorySnapshot`、`plugins/approval-gate.ts::buildApprovalRequest`、`browser/ops/remedy.ts::resolveErrorDetails`、`updates/app-update.ts::#downloadStream`（`750L`）、`env/lifecycle.ts::#startImpl`、`bin/rpc-client.mjs::enrichLeaseError`；收敛 `telemetry*`/`lease*`/`app-update.ts` 预期清理 `catch`（`largeFiles` `12→9`、`highComplexityFns` `34→27`、`silentCatches` `255→234`、`maxTotalErrorIgnores` `385→376`、`knip exports` `210` / `types` `90`） |
| **G1-W4（`main`）** | **拆瘦 `tabs.ts` / `view-coordinator.ts` / `environments.ts` + 高 CC 消峰 + W3 打磨**：先测后拆（扩充 `tabs.test.ts` / `v21-delta0-network-barrier.test.ts` / `view-coordinator.test.ts` / `ops-v3-diff-batch-flow.test.ts` 锁死休眠/物化代际与 `editSeq`、跨源 subframe 标记、`reloadWithNetworkSync`、7 层槽顺序与 PNG 全滤镜/色彩模式）；拆瘦 `tabs.ts`（`624` SLOC，→ `tab-entity.ts` / `tab-sleep-policy.ts` / `tab-navigation-wiring.ts` / `tab-view-mount.ts`）、`env/view-coordinator.ts`（→ `view-layout-engine.ts` / `view-thumbnail-service.ts` / `view-focus-devtools.ts` / `view-tab-ops.ts` / `view-runtime-host.ts`）、`environments.ts`（→ `settings-applier.ts` / `onboarding-demo.ts` / `env-group-ops.ts` / `env-collaborator-wiring.ts` / `env-projection.ts`，零浅层转发模块）；消峰 `browser/png-codec.ts::decodePngRgba`、`renderer/components/ui/tab-shape.tsx::place`、`view-thumbnail-service.ts::captureThumbnails`、`settings-applier.ts::applyEffectiveSettings`；补齐 W3 打磨（`test-changed.mjs` `tab-*.ts`/`telemetry-*.ts` 路由、`lease-approval.ts` `'cdp-node-gone'`、`remedy.ts`/`rpc-client.mjs` `Object.hasOwn` 护栏、`lifecycle.ts` `#teardownSpaces` 防坑注释）；清零 `isCrossOriginSubframeUrl`/`environments.ts` 4 处静默吞错（`largeFiles` `9→6`、`highComplexityFns` `27→23`、`silentCatches` `234→230`、`maxTotalErrorIgnores` `376→372`、`knip` `exports 210→209 / types 90`） |

### 4.2 已知尚未完成签署的验收边界

- **G4 真人可用性与无障碍盲测**：仍需招募 12 名零仓库背景目标用户（6 开发者 + 6 协作者）与 2 名 macOS VoiceOver 测试者，完成 T1–T6 离线盲测与风险理解确认（账号插件启用前理解率须 `12/12`）。
- **G6 正式签名公证与干净账户黑盒验证**：仍需真实 Apple Developer ID 凭据完成 `.dmg`/`.zip` 签名、公证票据装订、`spctl` 放行，并在全新无 Node / 无源码 macOS 标准账户实测 DMG 安装 → 零拦截启动 → 应用内一键装 CLI → 断网离线装双官方插件 → 流式升级与回滚演练。未取得上述实证前，总分按主计划规则封顶 `89`。
- **历史已记录的平台固有偏离**：Electron 不支持 `.crx` 仅载解包扩展（DevTools 面板装不上）；`window.prompt()` 不可用；`keyboard.paste` 走直接插内容不触发页面 `paste` 事件；地址栏刻意不做搜索引擎兜底；`protocol.handle` 挂规则时跳过同 session CORS 检查（无规则时不挂）。

---

## 5. 高频踩坑速查

| 症状 / 场景 | 根因与唯一解法 |
| --- | --- |
| 改完代码重启仍没生效 | Vite `5173` 端口或 `envd.sock` 残留导致新实例静默退出 → 先 `pkill -f "electron-forge start"; pkill -f "node_modules/electron/dist"; lsof -ti :5173 \| xargs kill -9; rm -f ~/.warren/runtime/envd.sock ~/.warren/runtime/runtime.json`，确认进程数为 `0` 再启 |
| `@base-ui/react` 静默失效/白屏 | 用 `render=` 非 `asChild`；菜单项用 `onClick` 非 `onSelect`；`Label` 必须在 `Group` 内（否则整树抛 `MenuGroupContext is missing`） |
| `node --test` 整文件消失/语法报错 | 运行时相对 import 必须带 `.ts` 后缀；禁构造函数参数属性（改显式字段）；被测链路禁运行时 `import electron` |
| `npm run ui:promote` 静默跳过 | 漏掉 `--` 参数透传，必须写 `npm run ui:promote -- <name> --force`；`shadcn add` 须加 `-o` 且检查删掉 `package.json` 被误加的 `cn` |
| `Document needs to be requested first` / OOPIF 错点 | `DOM.pushNodesByBackendIdsToFrontend` / `requestNode` 前先 `DOM.getDocument`；`backendNodeId` 仅在同一 renderer 唯一，跨源 iframe 走 `Target.setAutoAttach` 并带 `sessionId` |
| `webRequest` 抛错致 CDP 永久挂住 | 过滤器必须写 `<all_urls>`（非 `'*'`）；遥测整体包 `try/catch` + 熔断，禁打断导航 |
| `warren-plugin://` 请求无响应无日志 | `protocol.handle()` 须在建首个窗口前注册，`registerSchemesAsPrivileged` 带 `corsEnabled: true` |
| 后台截图/输入失灵或抢前台 | 已淘汰 `-10000` 离屏停放，统一 `win.hide()` + `Emulation.setFocusEmulationEnabled`，禁调用抢焦点的 `wc.focus()` |
| CLI 输出全是 `undefined` | `bin/formatters.mjs` 的 `print(value, asJson, format)` 须显式传 `format`；默认 RPC 超时 60s（`WARREN_TIMEOUT_MS` 可覆盖） |
| 排查卡死 / `timeout` 命令缺失 | macOS 无 GNU `timeout`，验证与探针命令统一套 `perl -e 'alarm 120; exec @ARGV'` |
