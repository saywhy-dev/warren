# Warren UI/UX v2.1 终版残余施工单｜双盲差分裁决 + CI/拦截器止血 + Post-PW3 零空等执行计划

> **状态**：终审定稿可执行施工蓝图（Post-PW3 0 空等直接点火版） · **编制日期**：2026-12-25  
> **前置基线**：承接 [`WARREN-TRUST-AND-DELIVERY-PLAN-2026-12-25.md`](WARREN-TRUST-AND-DELIVERY-PLAN-2026-12-25.md)（W0–W5，`804ff99`）与 [`PLUGIN-ARCHITECTURE-NEXT-PLAN.md`](PLUGIN-ARCHITECTURE-NEXT-PLAN.md)（v2.3，PW1 `857c1e0` + PW2 工作区就绪 + PW3 收口完成态）  
> **总控执行角色**：`gemini-4-carbon · high` 总控（Coordinator），子线程按仓库编码规范与门禁分层推进  
> **入库状态修订（2026-12-25）**：`NEW-01`（`.github/workflows/ci.yml:57`）已于 `94bdb76` 闭环；`B-22`（`context-menu.tsx`）与 `B-23`（`popover.tsx`）已于 `f6097b1` 随 0 消费者 UI 原语退回 `src/renderer/components/ui-reference/` 闭环。
> **入库路径约定**：本文档内部全部 143+ 处相对路径已按入库至 `docs/WARREN-UIUX-V2.1-DELTA-PLAN.md` 校验零死链，第五章附入库与真链路校验命令。

---

## 1. 双盲差分总账与高危假闭环源码实锤复核

### 1.1 双盲审计基线与三态终裁定义

基于独立双席位只读核销报告（Seat A：`Gemini Neon xhigh` vs Seat B：`Gemini Hydrogen xhigh`），主控对原始 101 项去重 UI/UX 缺陷（`P0: 3 · P1: 46 · P2: 41 · P3: 11`）及 2 项新增实证 P0 高优缺陷执行逐行源码复核，统一收敛为以下互斥三态：

| 终裁状态 | 严格判定口径 | 101 项原账本分布 | 增量实证纳入 | v2.1 实际施工范围 |
| --- | --- | ---: | ---: | --- |
| **`CLOSED`** | 主链路与同类调用方经当前磁盘源码核实已完整闭环，无假闭环与遗漏分支；严禁在 v2.1 重复返工。 | **34**（`P0: 2 · P1: 28 · P2: 4 · P3: 0`） | — | **0**（不触碰） |
| **`OWNED_BY_PLUGIN3`** | 缺陷主干属于插件运行时内核、秘密存储或治理卡重构，已由 [`PLUGIN-ARCHITECTURE-NEXT-PLAN.md`](PLUGIN-ARCHITECTURE-NEXT-PLAN.md)（PW1–PW3）直接承接；其未被蓝图覆盖的微型纯 UI 边角料统一挂入 Wave Δ-4 末尾验收补漏，杜绝两头漏空。 | **2** 整条主干（`D-21` P2、`D-22` P3）<br>*+ 7 条跨界项内核子能力剥离* | — | 内核禁重做；仅在 **Δ-4** 收口未被 PW1–PW3 覆盖的纯 UI 细项 |
| **`DELTA_V21`** | 磁盘现态仍未修复（`OPEN`），或虽在前期提交触碰主入口但经复核存在**假闭环、漏改调用方、竞态残余或安全默认失当**（`PARTIAL`），必须在 v2.1 彻底清零。 | **65**（`P0: 1 · P1: 18 · P2: 36 · P3: 10`） | **+2**（`NEW-01` P0-CI、`NEW-02` P0-Net） | **67 项主干施工**（分 Δ-0 → Δ-4 五波闭环） |
| **合计** | — | **101**（100% 闭合） | **+2** | **67 项 + 2 项 UI 补漏** |

#### 按严重度 × 双席判定对照 × 终裁三态汇总矩阵

| 严重度 | 原总计 | Seat A (Neon) `CLOSED / PARTIAL / OPEN` | Seat B (Hydrogen) `CLOSED / PARTIAL / OPEN / OVERLAP` | 终裁 `CLOSED` | 终裁 `DELTA_V21` | 终裁 `OWNED_BY_PLUGIN3` | 实证新增 P0 |
| --- | ---: | :---: | :---: | ---: | ---: | ---: | ---: |
| **P0** | **3** | `3 / 0 / 0` | `2 / 1 / 0 / 0` | **2** | **1** (`B-01`) | **0** | **+2** (`NEW-01`, `NEW-02`) |
| **P1** | **46** | `36 / 9 / 1` | `28 / 17 / 1 / 0` | **28** | **18** | **0** | 0 |
| **P2** | **41** | `4 / 18 / 19` | `4 / 17 / 19 / 1` | **4** | **36** | **1** (`D-21`) | 0 |
| **P3** | **11** | `0 / 5 / 6` | `0 / 6 / 4 / 1` | **0** | **10** | **1** (`D-22`) | 0 |
| **总计** | **101** | `43 / 32 / 26` | `34 / 41 / 24 / 2` | **34** | **65** | **2** | **+2** |

---

### 1.2 核心分歧与高危假闭环源码级实锤复核（9 组关键裁决）

Neon 与 Hydrogen 在 `CLOSED` 数量上的 9 项差值（`43 - 34 = 9`，即 1 项 P0 `B-01` + 8 项 P1 `A-04, A-05, B-04, B-11, D-02, D-05, D-11, D-12`），以及两席共指的高危残余（`A-02`、`A-06`、`C-07`、`D-07`）与唯一纯未修 P1（`A-07`），经主控逐文件核对当前磁盘源码后裁决如下：

1. **假闭环 #1 · `B-01`（P0 · Neon `CLOSED` vs Hydrogen `PARTIAL` → 终裁 `DELTA_V21`）**
   - **源码实证**：[`src/renderer/app/overlay-dialogs.tsx`](../src/renderer/app/overlay-dialogs.tsx) `L82-135` 虽已为 `OverlayCard` 增加 `max-h-[calc(100vh-32px)]` 与 `min-h-0 flex-1 overflow-y-auto` 的 `body` 槽，但存在两处真实漏口：① [`src/renderer/app/overlay-root.tsx`](../src/renderer/app/overlay-root.tsx) `L143-150` 顶层 `fixed inset-0` 容器未加 `overflow-y-auto`，在 200% 缩放或矮视口（`320px` 高）下 `CommandBarCard` 的 `pt-[112px]` 会把列表底部硬裁出视口且无法滚动；② `ConfirmCard`（`overlay-dialogs.tsx:708-750`）未传 `children`，将整段 `description` 塞入 `OverlayCard` `L102-105` 的 `shrink-0` 头部，超长确认文案仍会把 `footer` 按钮顶出卡片。
2. **假闭环 #2 · `A-02 + B-04`（P1 · `B-04` Neon `CLOSED` vs Hydrogen `PARTIAL` → 终裁 `DELTA_V21`）**
   - **源码实证**：[`src/renderer/features/environments/environment-stage.tsx`](../src/renderer/features/environments/environment-stage.tsx) 虽对舞台快捷键加了 `stageReplaced` 短路，但 [`src/renderer/features/environments/environment-address-bar.tsx`](../src/renderer/features/environments/environment-address-bar.tsx) `L180-189` 在 `window` 上绑定的全局 `Cmd/Ctrl+L` 监听器**既未接收/判断 `stageReplaced`，也未调用 `isImeEvent(event)`**——导致切入设置页、插件全屏管理页或巡检墙时（舞台仅靠 `inert` 隐藏未卸载），按 `⌘L` 仍执行 `event.preventDefault()` 抢走按键并尝试聚焦隐藏输入框；此外 [`src/renderer/features/environments/environment-tabstrip.tsx`](../src/renderer/features/environments/environment-tabstrip.tsx) `L285` 拖拽态 `Escape` 监听亦漏判 `isImeEvent(event)`。
3. **假闭环 #3 · `A-05`（P1 · Neon `CLOSED` vs Hydrogen `PARTIAL` → 终裁 `DELTA_V21`）**
   - **源码实证**：[`src/renderer/app/App.tsx`](../src/renderer/app/App.tsx) `L761-806` 渲染 `<EnvironmentSidebar>` 时未透传 `loadError` 与 `onRetryLoad`（仅传给了右侧舞台）。当冷启动 `list()` IPC 失败时，`environmentsReady === true` 且 `environments.length === 0`，[`src/renderer/features/environments/environment-sidebar.tsx`](../src/renderer/features/environments/environment-sidebar.tsx) `L959-961` 直接渲染「还没有环境。点上方『+』新建开始。」假空态，与主舞台报错状态自相矛盾。
4. **假闭环 #4 · `A-06`（P1 · 两席均 `PARTIAL` → 终裁 `DELTA_V21`）**
   - **源码实证**：`capturePointerDrag` 已在 [`src/renderer/lib/utils.ts`](../src/renderer/lib/utils.ts) `L61-106` 封装，但 [`src/renderer/components/ui/panel-resizer.tsx`](../src/renderer/components/ui/panel-resizer.tsx) `L107-170`（主工作台侧栏与检查器分割条）与 [`src/renderer/components/ui/switch.tsx`](../src/renderer/components/ui/switch.tsx) `L120-183`（弹簧拖拽开关）均未接入：仍裸绑 `window` 级 `pointermove/up/cancel`，既无 `setPointerCapture` 也无 `window.blur` 清理，拖拽划入原生 `WebContentsView` 或 `⌘Tab` 切窗后必卡死拖拽态；且 `switch.tsx:161-171` 仍保留 `setTimeout(..., 0)` + `root.click()` 脆弱模拟。
5. **假闭环 #5 · `C-07`（P1 · 双席互补检出双重竞态 → 终裁 `DELTA_V21`）**
   - **源码实证**：① [`src/renderer/features/settings/memory-panel.tsx`](../src/renderer/features/settings/memory-panel.tsx) `L130-137` 的 `togglePinEnv` 未调用 `pluginActions.setEnvPinned`，仍直接读 React 闭包旧 `settings.pinnedEnvIds` 调 `saveSettings` 整数组覆写；② Neon 进一步检出 [`src/renderer/state/plugin-store.ts`](../src/renderer/state/plugin-store.ts) `L169-184` 的 `setEnvPinned` 自身也未建串行队列，快速连点两行固定按钮时第二次调用读到第一次 `await commitSettings` 返回前的旧 `state.settings.pinnedEnvIds`，照样后写覆盖前写。必须在 `plugin-store.ts` 建单调串行队列并将 `memory-panel.tsx` 收敛至同一入口。
6. **假闭环 #6 · `D-02 / D-05 / D-07`（P1 插件与存储检查器三联漏口 → 终裁 `DELTA_V21`）**
   - **`D-02`**：[`plugins/whistle/ui/proxy-page.js`](../plugins/whistle/ui/proxy-page.js) 在 `selectInstance`/`selectTab` 接了 `dirtyGuard`，但 `handleCreateViaForm`（`L137` 直接 `setSelectedStorage(created.storage)`）、两处 `NewInstanceFormButton` `onCreated`（`L351`、`L557`）及实例删除确认框（`L817-829`）后切换均绕过 `dirtyGuard` 与 `dirtyTabsRef` 复位。
   - **`D-05`**：[`plugins/whistle/ui/traffic-doctor.js`](../plugins/whistle/ui/traffic-doctor.js) `L228-239`（`L234`）的 `doCaptureLink` 仍写 `instance.environmentId ? { environmentId: instance.environmentId, open: true } : {}`，多环境共享同一 Whistle 端口时仍跳往首绑环境而非当前查看环境。
   - **`D-07`**：[`src/renderer/state/telemetry-store.ts`](../src/renderer/state/telemetry-store.ts) `L455-464` 读取 Cookie 失败仅弹 toast 未记录 `cookiesError`，导致 [`src/renderer/features/environments/inspector-panels.tsx`](../src/renderer/features/environments/inspector-panels.tsx) `L1185-1201` `StorageInspectorPanel` 永久卡死在「正在读取…」；另 [`plugins/whistle/ui/inspector.js`](../plugins/whistle/ui/inspector.js) `L116-123` 规则拉取与 `traffic-doctor.js:848-854` `agentStatus` 仍吞错。
7. **唯一纯未修 P1 · `A-07`（P1 · 两席均 `OPEN` → 终裁 `DELTA_V21`）**
   - **源码实证**：[`src/shared/viewport-presets.ts`](../src/shared/viewport-presets.ts) `L81` 仍为 `rawPadTop = Math.min(48, Math.max(24, Math.floor(container.height * 0.08)))`。当舞台容器高处于 `140..399px`（如底部停靠 DevTools 后）时 `padTop` 低至 `24px`，而顶部视口模拟胶囊底边达 `32px`，被上层原生 `WebContentsView` 遮挡最高 `8px`。
8. **其余 4 项 P1 双席分歧裁决（`A-04`、`B-11`、`D-11`、`D-12` → 全部从严裁定 `DELTA_V21`）**
   - **`A-04`**：`MAIN_STAGE_MIN_WIDTH = 420` 已落地，但 [`src/renderer/features/environments/address-bar-controls.tsx`](../src/renderer/features/environments/address-bar-controls.tsx) `L89-245` 在 `420px` 窄舞台且挂载多插件快捷槽时未自动折叠次级图标，挤压地址输入框有效宽度。
   - **`B-11`（附全出口收敛与防回归硬约束）**：① `CreateEnvCard`/`EditEnvCard`（`overlay-dialogs.tsx:231,480-496,570,662-674`）仅做长度校验，缺前端内联 `validateProxyUrl` 与内嵌账密风险提示；② 主进程 [`src/main/newtab.ts`](../src/main/newtab.ts) `L28`（直接把含明文账密的 `environment.proxy` 印入 `warren://newtab` DOM，Agent 调 `snapshot` 即可读走！）、[`src/main/doctor.ts`](../src/main/doctor.ts) `L74`、[`src/main/rpc/env.ts`](../src/main/rpc/env.ts) **全返回出口**（含 `L32` `env.list`、`L60` `env.get`、`L317` `env.egress` 及 `create/update/start/wake` 返回体）、[`src/main/evidence.ts`](../src/main/evidence.ts) `L98`、[`src/main/plugins/host-read.ts`](../src/main/plugins/host-read.ts) `L43`、[`src/main/plugins/api/environment.ts`](../src/main/plugins/api/environment.ts) `L14` 以及向渲染层广播的 `workspace-stream.ts:148` / `ipc-routes.ts:138` 均未剥离代理账密。**⚠️ 双重防回归铁律**：(a) [`src/shared/redact.ts`](../src/shared/redact.ts) 现有的 `redactProxyUrl` 会剥离 `http://` scheme 仅留 `host:port`，若直接用于结构化字段会导致 [`plugins/whistle/ui/shared.js`](../plugins/whistle/ui/shared.js) `L132` 的 `loopbackPortOf`（内部调 `new URL(proxy)`）抛 `Invalid URL` 破坏 Whistle 绑定识别！必须在 `src/shared/redact.ts` 新增 `stripProxyCredentials(proxy)`：解析 `http/https/socks4/socks5` URL 清空 `username/password`，且像 `validation.ts:296` 一样**显式剥离无路径 URL 末尾的 `/`**（确保 `stripProxyCredentials('http://u:p@127.0.0.1:8899') === 'http://127.0.0.1:8899'` 与 `loopbackPortOf` 双成立），用于全部结构化出口，纯人类展示位（`newtab.ts` / `doctor.ts`）用 `redactProxyUrl`；(b) 渲染层收到已剥离凭据的 `proxy`（附 `hasProxyCredentials?: boolean`）后，`EditEnvCard` 维持「未改动代理框（`trimmedProxy === prevProxy`）则不提交 `proxy` 字段」策略，既实现凭据只写不回显，又防止用户仅改环境名时误清空底层 `store` 中的原代理账密。
   - **`D-11`**：Whistle 四处「清空受控规则」入口（[`plugins/whistle/ui/popover.js`](../plugins/whistle/ui/popover.js) `L656`、`inspector.js:766`、`proxy-page.js:807`、`traffic-doctor.js:827`）仍默认 `removeValues: true`，一键清空会连带销毁用户维护的 Mock Values；须统一改为安全默认 `removeValues: false`（可选勾选删除 Values）。
   - **`D-12`**：`inspector-panels.tsx:524` `ConsoleInspectorPanel`（及同文件 `:752` 网络列表）硬截 `.slice(-120)` 未向用户提示「显示最近 120 / 共 N 条」，且控制台缺单行快捷复制。

---

### 1.3 全量 101 项双盲裁决主表（按 RC-1..RC-7 完整闭合）

#### RC-1：跨进程校验与事实源分裂（11 项：`CLOSED 7 · DELTA_V21 4`）

| ID | 级别 | Neon | Hydrogen | 最终状态 | 源码锚点与裁决依据 / 归属波次 |
| --- | :---: | :---: | :---: | :---: | --- |
| `D-01` | P0 | `CLOSED` | `CLOSED` | **`CLOSED`** | `plugin-card.tsx:249` + `installer.ts:534` 默认保数据已闭环（RPC 必审与 Whistle 目录收归已入 PW1 `PA1`/`PB5`） |
| `A-03` (`+E-08`) | P1 | `CLOSED` | `CLOSED` | **`CLOSED`** | `src/shared/validation.ts:16` `GROUP_NAME_MAX = 40` 前后端同源 |
| `E-03` | P1 | `CLOSED` | `CLOSED` | **`CLOSED`** | `src/shared/validation.ts:13` `ENVIRONMENT_NAME_MAX = 40` 强校验已闭环 |
| `E-04` | P1 | `CLOSED` | `CLOSED` | **`CLOSED`** | `src/shared/validation.ts:218` `validateProxyUrl` 全写入口强拦截已闭环 |
| `B-11` | P1 | `CLOSED` | `PARTIAL` | **`DELTA_V21`** | `overlay-dialogs.tsx:480,662` 缺内联代理校验；`rpc/env.ts:32,60,317`、`newtab.ts:28` 等主进程全出口泄代理账密 → **Wave Δ-0** |
| `C-02` | P1 | `CLOSED` | `CLOSED` | **`CLOSED`** | `src/main/system-doctor.ts:91-96` 已对齐 `plugins.skillEntries()` |
| `E-07` | P1 | `CLOSED` | `CLOSED` | **`CLOSED`** | `src/main/agent-integration.ts:99-105` 已取实时 `bundle.enabledPlugins` |
| `C-08` | P1 | `PARTIAL` | `PARTIAL` | **`DELTA_V21`** | `src/renderer/features/settings/settings-registry.ts:179` 仍不实声称「非隐私记录」 → **Wave Δ-1** |
| `C-12` | P2 | `CLOSED` | `CLOSED` | **`CLOSED`** | `approval.ts:183` 白名单与删环境双清 `pinnedEnvIds` 已闭环 |
| `B-13` | P2 | `OPEN` | `OPEN` | **`DELTA_V21`** | `src/renderer/app/overlay-dialogs.tsx:613` 运行态文案谎称代理下次启动才生效 → **Wave Δ-2** |
| `A-17` | P2 | `OPEN` | `OPEN` | **`DELTA_V21`** | `environment-store.ts:690` 吞错盲建标签、`address-input.ts:34` 大小写/IDN、空回车报错 → **Wave Δ-2** |

#### RC-2：原生视窗栈协同与生命周期竞态（15 项：`CLOSED 4 · DELTA_V21 11`）

| ID | 级别 | Neon | Hydrogen | 最终状态 | 源码锚点与裁决依据 / 归属波次 |
| --- | :---: | :---: | :---: | :---: | --- |
| `B-01` | P0 | `CLOSED` | `PARTIAL` | **`DELTA_V21`** | `overlay-root.tsx:143` 缺 `overflow-y-auto`；`ConfirmCard`（`overlay-dialogs.tsx:708`）长描述在 `shrink-0` 头 → **Wave Δ-0** |
| `A-01` | P1 | `CLOSED` | `CLOSED` | **`CLOSED`** | `src/main/ui/tooltip-host.ts:105` 双槽 `#targetUrl` 原生置顶已闭环 |
| `A-02` | P1 | `PARTIAL` | `PARTIAL` | **`DELTA_V21`** | `environment-address-bar.tsx:180-189` 全局 `⌘L` 漏判 `stageReplaced` → **Wave Δ-1** |
| `A-07` | P1 | `OPEN` | `OPEN` | **`DELTA_V21`** | `src/shared/viewport-presets.ts:81` `<400px` 舞台高 `padTop=24` 遮挡视口胶囊 `8px` → **Wave Δ-1** |
| `B-06` | P1 | `PARTIAL` | `PARTIAL` | **`DELTA_V21`** | `src/renderer/app/overlay-dialogs.tsx:95` `<dialog>` 缺 `aria-labelledby`/`aria-describedby` → **Wave Δ-1** |
| `B-07` | P1 | `CLOSED` | `CLOSED` | **`CLOSED`** | `main.ts:154` `broadcast` 含 `tooltipHost` 主题同步已闭环 |
| `B-08` | P1 | `CLOSED` | `CLOSED` | **`CLOSED`** | `environment-address-bar.tsx:308` 订阅 `onPopoverDismissed` 已闭环 |
| `B-09` | P1 | `CLOSED` | `CLOSED` | **`CLOSED`** | `tooltip-host` / `popover-host` / `overlay-host` 单调 `#seq` 已闭环 |
| `B-14` | P2 | `PARTIAL` | `PARTIAL` | **`DELTA_V21`** | `popover-root.tsx` 联想长 URL 缺 `title`、下载打开失败与 `MemoryQuickView.pull` 缺错捕 → **Wave Δ-2** |
| `B-15` | P2 | `PARTIAL` | `PARTIAL` | **`DELTA_V21`** | `ViewportView` `role="menu"` 缺方向键导航、`popover-host.ts` 关窗未归还焦点、`action-tooltip.tsx` ref 过窄 → **Wave Δ-2** |
| `B-16` | P2 | `OPEN` | `PARTIAL` | **`DELTA_V21`** | `overlay-command-bar.tsx:419` 缺空格分词 AND 检索、`combobox/listbox` ARIA 与 `subtitle` `title`（*跨窗 `onTrigger` 已由 PW2 `PB3` 落地，禁回退*） → **Wave Δ-2** |
| `B-21` | P2 | `OPEN` | `OPEN` | **`DELTA_V21`** | `popover-layout.ts:102` 扩界越出 `workArea`；`tooltip-root.tsx:100` 贴边仅平移不翻转 → **Wave Δ-2** |
| `B-22` | P3 | `PARTIAL` | `PARTIAL` | **`DELTA_V21`（部分闭环）** | `menu.tsx:67` / `dropdown-menu.tsx:68` 组标签 `text-sm` 大于菜单项 → **Wave Δ-2**（`context-menu.tsx` 已于 `f6097b1` 退回 `ui-reference/` 闭环） |
| `B-23` | P3 | `OPEN` | `OPEN` | **`DELTA_V21`（部分闭环）** | `alert-dialog.tsx:120` 丢弃 `size` → **Wave Δ-2**（`popover.tsx` 已于 `f6097b1` 退回 `ui-reference/` 闭环） |
| `B-25` | P3 | `OPEN` | `OPEN` | **`DELTA_V21`** | `src/renderer/app/error-boundary.tsx:52` 裸 `<button>` 未用 `Button` 且缺复制错误栈 → **Wave Δ-2** |

#### RC-3：异步写操作、定时副作用与草稿生命周期（16 项：`CLOSED 8 · DELTA_V21 8`）

| ID | 级别 | Neon | Hydrogen | 最终状态 | 源码锚点与裁决依据 / 归属波次 |
| --- | :---: | :---: | :---: | :---: | --- |
| `E-01` | P1 | `CLOSED` | `CLOSED` | **`CLOSED`** | `src/renderer/lib/theme.ts:116` `sweepSeq` + 双 `.catch()` 已闭环 |
| `A-05` | P1 | `CLOSED` | `PARTIAL` | **`DELTA_V21`** | `App.tsx:761` 未向 `EnvironmentSidebar`（`:959`）传 `loadError`，冷启失败显假空态 → **Wave Δ-1** |
| `C-01` | P1 | `CLOSED` | `CLOSED` | **`CLOSED`** | `main.ts:175` + `ipc-routes.ts:204` 更新周期即时重调度已闭环 |
| `C-03` | P1 | `CLOSED` | `CLOSED` | **`CLOSED`** | `src/shared/skin.ts:242` `validateSkinOverridesInput` 已闭环 |
| `C-05` | P1 | `CLOSED` | `CLOSED` | **`CLOSED`** | `settings-page.tsx:730` 内置面板懒挂载保活与后台停轮询已闭环 |
| `C-06` | P1 | `CLOSED` | `CLOSED` | **`CLOSED`** | `effective-settings.ts` 与设置页 `WARREN_*` 环境变量锁定提示已闭环 |
| `C-07` | P1 | `PARTIAL` | `PARTIAL` | **`DELTA_V21`** | `plugin-store.ts:169` `setEnvPinned` 缺串行队列 + `memory-panel.tsx:130` 读闭包旧数组覆写 → **Wave Δ-1** |
| `D-02` | P1 | `CLOSED` | `PARTIAL` | **`DELTA_V21`** | `plugins/whistle/ui/proxy-page.js:137,351,557,817` 新建/删除实例绕过 `dirtyGuard` → **Wave Δ-1** |
| `D-03` | P1 | `CLOSED` | `CLOSED` | **`CLOSED`** | `plugins/account-manager/ui/dialogs-page.js:542` 全面接入 `dirtyGuard` 已闭环 |
| `D-07` | P1 | `PARTIAL` | `PARTIAL` | **`DELTA_V21`** | `telemetry-store.ts:455` + `inspector-panels.tsx:1185` Cookie 报错永久卡「正在读取…」；Whistle 规则/状态吞错 → **Wave Δ-1** |
| `A-20` | P2 | `CLOSED` | `CLOSED` | **`CLOSED`** | `environment-sidebar.tsx` 单遍 `O(N)` 分桶虚拟化与全仓 `localStorage` 错捕已闭环 |
| `A-21` | P2 | `OPEN` | `OPEN` | **`DELTA_V21`** | `environment-stage.tsx` 多处 DevTools/缩放/打印/保存 IPC 调用缺 `.catch()` → **Wave Δ-2** |
| `C-11` | P2 | `PARTIAL` | `PARTIAL` | **`DELTA_V21`** | `general-panel.tsx:403` 与 `diagnostics-panel.tsx:85` 未校验 `openDataDir()` 的 `{ opened: false }` → **Wave Δ-3** |
| `C-13` | P2 | `OPEN` | `OPEN` | **`DELTA_V21`** | `general-panel.tsx:527` 切换内置皮肤静默清空 `skinOverrides` 且未重置 `jsonDraft` → **Wave Δ-3** |
| `C-19` | P2 | `CLOSED` | `CLOSED` | **`CLOSED`** | `general-panel.tsx` 移除挂载全量 `systemDoctor()` 且设计文档已对齐 |
| `D-15` | P2 | `PARTIAL` | `PARTIAL` | **`DELTA_V21`** | `plugins/account-manager/ui/account-editor.js` 表单字段缺前端 `maxLength`、计数与内联校验 → **Wave Δ-4** |

#### RC-4：表单、指针拖拽与中文 IME 交互原语（13 项：`CLOSED 3 · DELTA_V21 9 · OWNED_BY_PLUGIN3 1`）

| ID | 级别 | Neon | Hydrogen | 最终状态 | 源码锚点与裁决依据 / 归属波次 |
| --- | :---: | :---: | :---: | :---: | --- |
| `A-06` | P1 | `PARTIAL` | `PARTIAL` | **`DELTA_V21`** | `panel-resizer.tsx:107` 与 `switch.tsx:120` 缺 `capturePointerDrag` / `setPointerCapture` 与 `window.blur` → **Wave Δ-1** |
| `B-03` | P1 | `CLOSED` | `CLOSED` | **`CLOSED`** | `overlay-dialogs.tsx` 与 `overlay-form.tsx` 统一 `<form>` + `<Button type="submit">` 已闭环 |
| `B-04` | P1 | `CLOSED` | `PARTIAL` | **`DELTA_V21`** | `environment-address-bar.tsx:180` 全局 `⌘L` 与 `environment-tabstrip.tsx:285` 拖拽 `Esc` 漏判 `isImeEvent` → **Wave Δ-1** |
| `B-05` | P1 | `PARTIAL` | `PARTIAL` | **`DELTA_V21`** | *插件审批防抢占已归 PW1 `PA1`*；`src/main/ui/overlay-host.ts:132` 通用非审批 `open()` 仍静默顶掉在途弹窗 → **Wave Δ-4** |
| `B-10` | P1 | `PARTIAL` | `PARTIAL` | **`DELTA_V21`** | `overlay-command-bar.tsx:88,434` 首帧缺 `loading`/`.catch()`（闪「没有匹配的命令」）且缺 `executingId` 互斥锁 → **Wave Δ-1** |
| `D-06` | P1 | `CLOSED` | `CLOSED` | **`CLOSED`** | `plugins/whistle/ui/traffic-doctor.js:206` 留空沿用原请求体已闭环 |
| `D-09` | P1 | `CLOSED` | `CLOSED` | **`CLOSED`** | `plugins/whistle/ui/tab-presets.js:186` 校验未通过显式 `notifyError` 已闭环 |
| `A-16` | P2 | `PARTIAL` | `PARTIAL` | **`DELTA_V21`** | `environment-tabstrip.tsx:421` 右键复制 URL 零反馈；`stage-overlays.tsx:155` 复制失败静默 → **Wave Δ-2** |
| `B-17` | P2 | `OPEN` | `OPEN` | **`DELTA_V21`** | `select.tsx:134,177` 定死锚点宽裁切长项且无 `title`；`form-schema.ts:119` 丢弃 `select.required` → **Wave Δ-2** |
| `B-20` | P2 | `PARTIAL` | `OPEN` | **`DELTA_V21`** | `switch.tsx:118,161` `root.click()+setTimeout(0)`（随 Δ-1 修）；`overlay-form.tsx` 缺 `aria-invalid`/`aria-describedby` → **Wave Δ-1 / Δ-2** |
| `A-25` | P3 | `OPEN` | `PARTIAL` | **`DELTA_V21`** | `environment-tabstrip.tsx:424` 右键关闭绕过 `handleCloseWithFreeze`；纯 URL 标签尾部路径难辨 → **Wave Δ-2** |
| `B-24` | P3 | `PARTIAL` | `PARTIAL` | **`DELTA_V21`** | `overlay-dialogs.tsx:606` `EditEnvCard` 裸 `<code>{environment.id}</code>` 缺等宽芯片样式 → **Wave Δ-2** |
| `D-22` | P3 | `PARTIAL` | `OVERLAP` | **`OWNED_BY_PLUGIN3`** | 主干 `plugin-runtime.ts` 免权 `openTab` 与 `/_v/<rev>/` 缓存归 **PW1 `PA2`/`PA3`**；残余纯 UI 微瑕（Whistle 行删 `opacity-0`、账号 `'99+'` 死代码、跨站原因）挂入 **Wave Δ-4** 补漏 |

#### RC-5：插件宿主边界与独立包契约（11 项：`CLOSED 5 · DELTA_V21 5 · OWNED_BY_PLUGIN3 1`）

| ID | 级别 | Neon | Hydrogen | 最终状态 | 源码锚点与裁决依据 / 归属波次 |
| --- | :---: | :---: | :---: | :---: | --- |
| `B-02` | P0 | `CLOSED` | `CLOSED` | **`CLOSED`** | `DropdownMenuGroup` 已导出（`Object.freeze` 归 PW1 `PA2`；`PluginUi` 强类型归 PW2 `PB3` / PW3 `PB4`） |
| `D-04` | P1 | `CLOSED` | `CLOSED` | **`CLOSED`** | `plugins/account-manager/ui/popover.js` 顶部常驻 `PlaintextWarning` 已闭环 |
| `D-05` | P1 | `CLOSED` | `PARTIAL` | **`DELTA_V21`** | `plugins/whistle/ui/traffic-doctor.js:234` `doCaptureLink` 仍传首绑 `instance.environmentId` 忽略多环境共享 → **Wave Δ-1** |
| `D-08` | P1 | `CLOSED` | `CLOSED` | **`CLOSED`** | `plugins/account-manager/ui/inspector.js` 已解除 `.slice(0, 10)` 硬截断 |
| `D-10` | P1 | `CLOSED` | `CLOSED` | **`CLOSED`** | `environment-inspector.tsx` 插件 Tab 命名空间 key 已闭环 |
| `D-11` | P1 | `CLOSED` | `PARTIAL` | **`DELTA_V21`** | Whistle 4 处 `clearIntents`（`popover:656`/`inspector:766`/`proxy-page:807`/`traffic-doctor:827`）仍默认 `removeValues: true` → **Wave Δ-0** |
| `D-12` | P1 | `CLOSED` | `PARTIAL` | **`DELTA_V21`** | `inspector-panels.tsx:524,752` 控制台/网络 `.slice(-120)` 隐藏超限总数且缺单行复制 → **Wave Δ-1** |
| `D-13` (`+E-11`) | P1 | `CLOSED` | `CLOSED` | **`CLOSED`** | 19 项权限中文标签、防重锁与 `enabled && skillExposed` 已闭环（`revoked` 单项撤权归 PW3 `PC2`） |
| `D-16` | P2 | `OPEN` | `PARTIAL` | **`DELTA_V21`** | *动态快捷键归 PW2 `PB3`*；`account-manager` 仍缺「导入 JSON / CSV」文案、跨站填充确认、危险色确认与动态快捷键展示同步 → **Wave Δ-4** |
| `D-18` | P2 | `OPEN` | `OPEN` | **`DELTA_V21`** | *`warren.styles` 与 `PluginUi` SDK 归 PW3 `PB4`*；双内置插件 `popover.js` 低对比色与 `plugin-surfaces.tsx:48` 裸 `<button>` 需清理 → **Wave Δ-4** |
| `D-21` | P2 | `PARTIAL` | `OVERLAP` | **`OWNED_BY_PLUGIN3`** | 主干 `SecretInputCard` / 幽灵 Vault 清扫归 **PW1 `PA4`**，`PluginCard` 权限开关与崩溃态归 **PW3 `PC2`**；残余 `plugin-store.ts` `loadError` 与 `setting.description` 内联挂入 **Wave Δ-4** 补漏 |

#### RC-6：对比度、无障碍语义、时区与极端数据几何（25 项：`CLOSED 6 · DELTA_V21 19`）

| ID | 级别 | Neon | Hydrogen | 最终状态 | 源码锚点与裁决依据 / 归属波次 |
| --- | :---: | :---: | :---: | :---: | --- |
| `A-04` | P1 | `CLOSED` | `PARTIAL` | **`DELTA_V21`** | `address-bar-controls.tsx` 在 `420px` 窄舞台未自动收折次级按钮挤压 URL 框 → **Wave Δ-1** |
| `A-08` | P1 | `CLOSED` | `CLOSED` | **`CLOSED`** | `sidebar-group-header.tsx:18` `<button aria-expanded>` 已闭环 |
| `B-12` (`+C-16`) | P1 | `CLOSED` | `CLOSED` | **`CLOSED`** | 8 套皮肤对比度 ≥ 4.5:1 并由 `tests/skin-contrast.test.ts` 锁死 |
| `C-09` | P1 | `CLOSED` | `CLOSED` | **`CLOSED`** | 外观与内存策略单选组已全迁 `RadioGroup` |
| `C-10` | P1 | `CLOSED` | `CLOSED` | **`CLOSED`** | `memory-overview-card.tsx` 已改用语义高对比 `bg-*-soft text-*-text` |
| `E-05` (`+D-20`) | P1 | `PARTIAL` | `PARTIAL` | **`DELTA_V21`** | 原 P1 `E-05` 横滚/溢出下拉已闭环；残余 P2 `D-20`（`environment-inspector.tsx:537,618` `disabled={!running}`）在 PW3 后增 `requiresRunning` → **Wave Δ-4** |
| `E-06` | P1 | `CLOSED` | `CLOSED` | **`CLOSED`** | 全仓人类 UI 5 处 UTC 时间切片已清零 |
| `E-09` | P2 | `CLOSED` | `CLOSED` | **`CLOSED`** | `memory-monitor.ts` macOS `vm_stat` 可用内存解析已闭环 |
| `E-10` | P2 | `OPEN` | `OPEN` | **`DELTA_V21`** | `general-panel.tsx:830`「检查更新」位于 `SettingsSection.actions` 右凸 `14px` → **Wave Δ-3** |
| `A-09` | P2 | `OPEN` | `OPEN` | **`DELTA_V21`** | `176px` 窄侧栏隐藏操作区仍占宽且 `⌘K` 挤压搜索框 → **Wave Δ-2** |
| `A-10` | P2 | `OPEN` | `OPEN` | **`DELTA_V21`** | `globals.css:323` `--chrome-tab-floor: 72px` 下多图标溢出裁切 → **Wave Δ-2** |
| `A-11` | P2 | `PARTIAL` | `OPEN` | **`DELTA_V21`** | `stage-overlays.tsx:644` 启动按钮长环境名 `whitespace-nowrap` 无 `max-w/truncate` → **Wave Δ-2** |
| `A-12` | P2 | `PARTIAL` | `OPEN` | **`DELTA_V21`** | `environment-address-bar.tsx:657` `loading` 期间隐藏复制当前 URL 按钮 → **Wave Δ-2** |
| `A-13` | P2 | `PARTIAL` | `PARTIAL` | **`DELTA_V21`** | `plugin-badges.ts:96` 与 `account-manager/ui/shared.js:174` 仍按码点切片劈裂 ZWJ Emoji → **Wave Δ-2 / Δ-4** |
| `A-19` | P2 | `OPEN` | `OPEN` | **`DELTA_V21`** | `environment-space-switcher.tsx` 缺 `tablist/tab`；`surface-tab.tsx` 嵌套按钮、缺方向键漫游且 `Backspace` 误关签 → **Wave Δ-2** |
| `B-18` | P2 | `OPEN` | `OPEN` | **`DELTA_V21`** | `checkbox.tsx` 双焦点环、`select.tsx` 背景透明、`globals.css` `prefers-reduced-motion` 未禁浮层 `animate-in/out` → **Wave Δ-2** |
| `B-19` (`+A-22+E-14`) | P2 | `PARTIAL` | `PARTIAL` | **`DELTA_V21`** | `dialog.tsx` 重复表面类+英文 `Close`、`components/ui/README.md` 重复冲突、`App.tsx` 与 `theme-tokens.css` 死常量 → **Wave Δ-2** |
| `C-17` | P2 | `PARTIAL` | `PARTIAL` | **`DELTA_V21`** | `memory-policy-form.tsx:244` `0` 显「闲置 0m」；5 设置面板未统一 `SettingsSection` → **Wave Δ-3** |
| `C-18` | P2 | `OPEN` | `PARTIAL` | **`DELTA_V21`** | 设置左栏定死 `220px`；浏览器/审批长列表缺搜索与 `max-w`/`title`；Agent CLI 行缺 `flex-wrap` → **Wave Δ-3** |
| `D-14` | P2 | `OPEN` | `PARTIAL` | **`DELTA_V21`** | Whistle `LineNumberEditor` 大规则集重绘、千级账号列表窗口化、`traffic-doctor` timings 栅格挤压 → **Wave Δ-4** |
| `D-17` | P2 | `OPEN` | `OPEN` | **`DELTA_V21`** | `account-detail.js` 截断缺 `title`、`popover.js` 快捷新建明文密码框、`shared.js` `useTotp` updater 副作用与 `64/128` 上限 → **Wave Δ-4** |
| `A-24` | P3 | `OPEN` | `OPEN` | **`DELTA_V21`** | `labels.ts`「休眠中/已休眠」分裂、`format.ts` `NaN` 防护与 `0 分`、`space-switcher` `tabular-nums` → **Wave Δ-2** |
| `A-26` (`+E-15`) | P3 | `OPEN` | `OPEN` | **`DELTA_V21`** | 侧栏行启停键静息可发现性、地址栏悬空 `aria-controls="address-history"`、「打开数据目录」文案统一 → **Wave Δ-2 / Δ-3** |
| `A-27` | P3 | `OPEN` | `PARTIAL` | **`DELTA_V21`** | `sidebar-env-row.tsx` 多徽章挤没出口标签、底栏多插件按钮均分 → **Wave Δ-2** |
| `C-20` | P3 | `PARTIAL` | `PARTIAL` | **`DELTA_V21`** | `THEME_OPTIONS.hint`、`updateInterval` `disabled`、内存分段条 `>100%`、`w-20`、`tabular-nums`、`skin.ts` `--chart-4` → **Wave Δ-3** |

#### RC-7：CLI 心智泄漏与冷态导航闭环（10 项：`CLOSED 1 · DELTA_V21 9`）

| ID | 级别 | Neon | Hydrogen | 最终状态 | 源码锚点与裁决依据 / 归属波次 |
| --- | :---: | :---: | :---: | :---: | --- |
| `C-04` (`+E-02`) | P1 | `CLOSED` | `CLOSED` | **`CLOSED`** | 设置页显式返回键、`Esc` 退出与侧栏 toggle 返回已闭环 |
| `A-14` | P2 | `PARTIAL` | `PARTIAL` | **`DELTA_V21`** | `environment-sidebar.tsx:164` 搜索不匹配分组名，无结果空态缺「清空搜索」按钮 → **Wave Δ-2** |
| `A-15` | P2 | `PARTIAL` | `PARTIAL` | **`DELTA_V21`** | `sidebar-menus.ts:74,183` 停机可点接管且暴露「Agent Space」「CLI 寻址」内部词 → **Wave Δ-2** |
| `A-18` | P2 | `PARTIAL` | `PARTIAL` | **`DELTA_V21`** | `environment-store.ts:517` 清缓存 toast 吐裸 ID；空分组菜单未禁用批量启停/复制 → **Wave Δ-2** |
| `C-14` | P2 | `PARTIAL` | `PARTIAL` | **`DELTA_V21`** | 浏览器与诊断面板重复清理历史入口；`memory-overview-card.tsx:180` 清全部缓存缺确认 → **Wave Δ-3** |
| `C-15` | P2 | `PARTIAL` | `OPEN` | **`DELTA_V21`** | 设置各分节仍直出 `WARREN_HOME` / `Working Set` / `journal_mode=wal` / `RPC Socket` 等工程词 → **Wave Δ-3** |
| `D-19` | P2 | `OPEN` | `OPEN` | **`DELTA_V21`** | Whistle `exportDir` 硬编码 `'/tmp'`、Headers `JSON.parse` 裸抛、`SelectItem` 未用 `BIND_NONE`、单实例隐 `storage`、预设裸英文 → **Wave Δ-4** |
| `E-12` | P2 | `PARTIAL` | `PARTIAL` | **`DELTA_V21`** | `diagnostics-panel.tsx:142` 诊断告警行缺一键直达/修复按钮 → **Wave Δ-3** |
| `E-13` | P2 | `OPEN` | `OPEN` | **`DELTA_V21`** | `inspector-panels.tsx:1121,1130` 提及已废弃全局「代理」页，复制的 `warren net rule add` 缺必填参数 → **Wave Δ-3** |
| `A-23` | P3 | `PARTIAL` | `PARTIAL` | **`DELTA_V21`** | `environment-sidebar.tsx:231` 有分组且无未分组环境时仍渲染空「未分组 0」 → **Wave Δ-2** |

---

## 2. 与插件 3.0（PW1–PW3）严格去重边界表

为确保 PW3 收口后 v2.1 施工**零重复建设、零回退 PW1–PW3 安全防线**，下表锁死由插件 3.0 全权交付的 12 项跨界能力与代码禁区：

| 关联 UI/UX ID | 插件 3.0 承接卡片与状态 | 插件 3.0 已接管的权威文件与契约边界（**v2.1 严禁回退或重造**） | v2.1 允许接棒的净残余边界 |
| --- | --- | --- | --- |
| `D-01` / `E-04` / `D-05` | **PW1 · PA1 & PB5**（已合入 `857c1e0`）+ **PW2 · PB5** | `approval-gate.ts` 接管 `agent-rpc` `uninstall(purgeData:true)` 必审；`db.ts` + `store/environments.ts` 落地 `proxy_owner_plugin` / `proxy_before_plugin` 快照回退；Whistle 实例收归 `plugin-data/com.warren.whistle/whistle`；`env.removed` 精确 `substr` 清理。 | v2.1 仅修 `traffic-doctor.js:230` `doCaptureLink` 取当前查看 `environmentId`（Δ-1）。 |
| `B-02` / `D-22` (openTab) | **PW1 · PA2**（已合入 `857c1e0`） | `preload.ts` + `host-bridge.ts` 零 `.bind` 一次性领牌；`plugin-ui.ts` 顶层 `Object.freeze(PLUGIN_UI)`；按 `(webContentsId, pluginId, rev)` 签发 `capabilityToken`；`plugin:shellOpenTab` 主进程鉴权 `browser.navigate` + `environment.write`。 | v2.1 所有新 UI 组件必须走 `hostEnvApi`，**严禁写 `window.envApi`**。 |
| `D-22` (cache) / `D-02` (跨页) | **PW1 · PA3**（已合入 `857c1e0`） | `plugin-protocol.ts` `/_v/<rev>/` 保留前缀 + `409 Conflict` 防混载；`plugin-runtime.ts` `mountedMap` 增量生命周期；`PopoverHost` 跨插件切窗重置 JS Realm。 | v2.1 不动 `plugin-protocol.ts` 与 `loadBundle` 缓存机制，仅修 `proxy-page.js` 页内新建/删实例 `dirtyGuard`（Δ-1）及 Whistle/账号纯 UI 微瑕（Δ-4）。 |
| `D-21` (secret / Vault) | **PW1 · PA4**（已合入 `857c1e0`） | `secret-cipher.ts` + `PRAGMA secure_delete = ON` + `VACUUM`；`list()` 零解密；`PluginCard` 秘密项迁入 `OverlayHost` `SecretInputCard`（`overlay-dialogs.tsx`）并清扫幽灵 Vault 文案。 | v2.1 绝不在主窗恢复秘密明文 `<input>`；仅在 Δ-4 补 `plugin-store.ts` `loadError` 与非秘密项 `setting.description` 内联展示。 |
| `B-05` (审批队列) | **PW1 · PA1**（已合入 `857c1e0`） | `PluginApprovalGate` 锁外 FIFO 队列 + `overlay:approvalResolve` 一次性 `approvalNonce` 防同 Realm 自批。 | v2.1 在 Δ-4 修改 `overlay-host.ts:132` 通用并发保护时，**严禁破坏 `resolveApproval` 与 `approvalNonce` 校验**。 |
| `B-11` (`host-read`) | **PW2 · PB1**（工作区已就绪待提交） | `api/browser.ts` 31 项页面 API 双 Space / `PageKey` / `withInputContext` 对齐；`host-read.ts#activeContext` 对接 `TargetResolver`。 | PW2 未对 `host-read.ts:43` `toSummary` 的 `env.proxy` 脱敏，由 v2.1 **Wave Δ-0** 统一接入 `stripProxyCredentials`（保留无尾斜杠 `scheme://host[:port]`）。 |
| `B-16` / `D-16` (快捷键 & 命令栏) | **PW2 · PB3**（工作区已就绪待提交） | `shortcut-registry.ts` 动态快捷键注册（移除硬编码 `quickAutofill` `⇧⌘L`）；`overlay-command-bar.tsx:365` `triggerPluginCommandBarAction` 跨窗回调；`check-doc-contracts.mjs` SDK / `bin/` 零依赖守门。 | v2.1 在 Δ-2 优化 `overlay-command-bar.tsx` 多词搜索与 ARIA 时**严禁覆盖 `L348-375` 插件动作块**；在 Δ-4 对齐 `account-detail.js` 按钮快捷键文案。 |
| `D-18` (第三方样式 & SDK) | **PW3 · PB4** | `src/renderer/index.html` CSP 放行 `style-src 'self' 'unsafe-inline' warren-plugin:`；`warren.styles` `<link>` 注入；`packages/plugin-sdk/index.d.ts` `PluginUi` 强类型 + `SimpleMenu`/`SimpleSelect`。 | PW3 不负责现有双内置插件 `popover.js` 低对比 CSS 变量与 `PluginBoundary` `<Button>` 替换，由 **v2.1 Wave Δ-4 自主完成**。 |
| `D-13` / `D-21` (权限治理) | **PW3 · PC2** | `plugins.revoked` 列与 `PluginCard` 单项 `confirm` 权限开关、无重启热设置、`reportExternalPids` 守护进程内存归因与 `crashOf` 投影。 | PW3 不含 `plugin-store.ts:124` `loadError`、`setting.description` 常驻内联及 `inspectorTab.requiresRunning`（`E-05/D-20`），上述 3 项明确由 **v2.1 Wave Δ-4 自主扩展闭环**。 |

---

## 3. 两处实证新增高优项（源码核实与定级定案）

### 3.1 `NEW-01`（定级：`P0-CI` 流水线阻断热修 · 已于 `94bdb76` 闭环）

- **源码实证**：[`.github/workflows/ci.yml`](../.github/workflows/ci.yml) 第 **57** 行（由 W5 `804ff99` 引入）：
  ```yaml
  jobs:
    package-macos:
      env:
        # ... L50-56 ...
        SIGNING_KEYCHAIN: ${{ runner.temp }}/warren-signing.keychain-db   # ← L57 非法上下文
  ```
- **阻断机理**：GitHub Actions 工作流校验器禁止在 `jobs.<job_id>.env` 层级引用 `runner.*` 上下文（`runner.temp` 仅在机器分配后的 `steps[*]` 上下文或运行时环境变量 `RUNNER_TEMP` 中可用）。该行导致每次 `git push` 或打 `v*` Release Tag 时，GitHub Actions 直接在 YAML 预解析阶段报 **0-job workflow invalid** 失败，整条 CI（含 `static-gates`）无法启动。
- **全文件引用盘点**：经核查 `.github/workflows/ci.yml` 全文 203 行，`SIGNING_KEYCHAIN` 仅在以下两个 `shell: bash` 步骤中被引用：
  1. `L73-91`（`Enforce signing & notarization prerequisites for release tags`，`L78-84`，且同步骤 `L76` 已在使用 `${RUNNER_TEMP}/warren-dev-id.p12`）；
  2. `L164-171`（`Clean up temporary signing keychain`，`L168-169`）。
- **精确修复契约**：
  1. 删除 `.github/workflows/ci.yml` 第 **57** 行 `SIGNING_KEYCHAIN: ${{ runner.temp }}/warren-signing.keychain-db`；
  2. 在上述两个 bash step 内首行声明 `signing_keychain="${RUNNER_TEMP}/warren-signing.keychain-db"`（或直接替换 `${SIGNING_KEYCHAIN}` 为 `"${RUNNER_TEMP}/warren-signing.keychain-db"`）；
  3. 运行 `npm run check:docs` 确保 [`scripts/check-doc-contracts.mjs`](../scripts/check-doc-contracts.mjs) 的 `checkCiSigningGate` 全部正式发版签名硬门断言保持 100% 通过。

### 3.2 `NEW-02`（定级：`P0-Sec/Net` 环境代理配置漂移与 Session 隔离击穿 · 归入 Wave Δ-0）

- **源码实证**：[`src/main/net/interceptor.ts`](../src/main/net/interceptor.ts) 第 **13** 行与第 **284、287、299、303、310** 行，以及 [`scripts/verify/pw2-electron-net-probe.mjs`](../scripts/verify/pw2-electron-net-probe.mjs) `L15-16, L192-196` 动态实测证据：
  ```ts
  // src/main/net/interceptor.ts:13
  import { net, type Session } from 'electron';
  // L284 (setRequestHeaders) / L287 (setResponseHeaders) / L299 (delay) / L303 (passthrough) / L310 (#passthrough):
  return net.fetch(request, { bypassCustomProtocolHandlers: true });
  ```
- **漏洞机理与严重度依据**：
  - 每个隔离环境在 [`src/main/env/session-factory.ts`](../src/main/env/session-factory.ts) `L94, L456-530` 创建独立的持久化 `Session`（配置专属 `ses.setProxy` 代理出口、`applyTrustedCa` 证书校验钩子与独立 Cookie 存储），并通过 `this.#netOps.for(id).attach(ses)` 将该环境 `Session` 注入 `NetInterceptor`（`this.#session`）。
  - 一旦用户或 Agent 为该环境添加了**任意 1 条启用的网络拦截规则**（`warren net rule add` / `warren net passthrough`）或开启了 **HAR 录制**（`warren net record start`），`NetInterceptor.#sync()`（`L77-92`）便调用 `session.protocol.handle('http' | 'https', this.#handler)` 接管该环境 `Session` 的全部 HTTP/HTTPS 流量。
  - 然而 [`NET-INTERCEPT-PLAN.md`](NET-INTERCEPT-PLAN.md) §4.3 虽要求「转发必须走同 session `fetch`」，实现时却在全部 **5 处转发点**误调了全局 `electron.net.fetch(...)`——在 Electron 中全局 `net.fetch` 固定走 **`session.defaultSession`**！
  - **直接危害（P0 隔离红线击穿）**：`pw2-electron-net-probe.mjs` 实测 `pageProxyHitsDelta === 0`，即开启任意网络规则或 HAR 录制瞬间，该环境所有未命中本地 Mock/Block 的页面与 API 请求全部**逃逸出环境代理直连公网（暴露宿主机真实出口 IP）**、丢失该环境的 `trustedCa` 验签（HTTPS MITM 报证书错误）并脱离该环境隔离的 Cookie 会话！
- **精确修复契约**：
  1. 将 `src/main/net/interceptor.ts:13` 的运行时 `import { net, type Session } from 'electron'` 改为纯类型导入 `import type { ClientRequestConstructorOptions, Session } from 'electron'`，并通过可选构造依赖注入底层请求器（默认由 `session-factory.ts` 注入 Electron `net.request` 适配器），使 `NetInterceptor` 真类可在 `node --test` 无头单测中零 Electron 依赖直接测试；
  2. 在 `NetInterceptor` 内新增单源私有转发方法 `#fetchInSession(request: Request): Promise<Response>`，**同时规避 Electron 45.5.0 `ses.fetch` 两项实证缺陷（见 `session-factory.ts:238-246`）与双记错陷阱**：
     - 读取当前绑定的 `const session = this.#session;`
     - **Fail-Closed 单次记错防逃逸**：若 `!session`（例如在 `delay` 规则等待期间环境被 `stop()` / `detach()`），立即抛出带显式错误码 `Object.assign(new Error('环境会话已分离，中止上游转发以防代理逃逸'), { code: 'NET_SESSION_DETACHED' })`；在 `#handle` 的 `catch` 分支若捕获到 `code === 'NET_SESSION_DETACHED'`，仅记录 **1 条** `net.sessionDetached` 事件并直接返回本地 `502` `Response`（**不再二次调用 `this.#passthrough` 造成 `net.ruleFailed` + `net.passthroughFailed` 双重矛盾记错**，且在任何情况下严禁回退 `defaultSession`）；
     - **同 Session 转发与 Electron 45 缺陷绕行**：常规请求调用 `session.fetch(request, { bypassCustomProtocolHandlers: true })`；当检测到 `request.redirect === 'manual'` 或 `request.credentials === 'omit'`（Electron 45 `ses.fetch` 在 `redirect: 'manual'` 会抛 `Redirect was cancelled`，在 `credentials: 'omit'` 会抑制 `app.on('login')` 代理认证致 `407`）时，自动切换为绑定同一 `session` 的 `net.request({ session, url: request.url, method: request.method, credentials: request.credentials, useSessionCookies: request.credentials !== 'omit', redirect: request.redirect, bypassCustomProtocolHandlers: true })` 封装流式 `Response`，100% 保持同环境 `Session` 的代理出口、`trustedCa`、Cookie 语义与代理认证；
  3. 将 `L284`（`setRequestHeaders`）、`L287`（`setResponseHeaders`）、`L299`（`delay`）、`L303`（`passthrough` 动作）、`L310`（`#passthrough` 默认透传）全部 5 处 `net.fetch(...)` 统一替换为 `this.#fetchInSession(...)`；
  4. 更新 `scripts/verify/pw2-electron-net-probe.mjs:184-198`，将原 `L195` 单条 `omit` 调用拆为两条实证探针：① 同站常规页面请求 `{ credentials: 'include' }`（断言 `pageProxyHitsDelta === 1` 且环境 `HttpOnly` Cookie 正常携带）；② 页面 `redirect: 'manual'` 与认证代理下 `credentials: 'omit'` 请求（断言不抛 `Redirect was cancelled`、认证代理返回 `200` 不误返 `407`、且 `NO_COOKIE` 零泄露）。

---

## 4. 分波次施工切分（Δ-0 → Δ-4 · 零冲突 DAG 与双席盲审关口）

```mermaid
flowchart LR
  PW3["前置：PW3 收口全绿\n(git status clean)"] --> D0["Wave Δ-0 · P0 阻断止血 (5 项)\nNEW-01 CI L57 + NEW-02 interceptor代理防逃逸\n+ B-01 浮层滚动 + B-11 全出口代理脱敏 + D-11 清规则保值"]
  D0 --> G0{"盲审关口 G-Δ0"}
  G0 --> D1["Wave Δ-1 · P1 主干清零 (14 项 P1 + B-20 Switch)\nA-07 + A-02/B-04 + A-04 + A-05 + A-06/B-20\n+ B-06 + B-10 + C-07/C-08 + D-02/D-05/D-07/D-12"]
  D1 --> G1{"盲审关口 G-Δ1\n(正交 P0/P1 清零)"}
  G1 --> D2["Wave Δ-2 · 外壳/舞台/浮层/原语 P2-P3 (30 项)"]
  G1 --> D3["Wave Δ-3 · 设置面板/诊断/检查器 P2-P3 (10 项)"]
  D2 & D3 --> G23{"盲审关口 G-Δ2/3"}
  G23 --> D4["Wave Δ-4 · Post-PW3 插件 UI 收口 (8 项 + A-13 账号 + 2 补漏)\nB-05 + E-05(D-20) + D-14..D-19 + D-21/D-22 UI 补漏"]
  D4 --> GF{"终审总签 G-Δ4\n(0 open P0/P1 + 真机冒烟)"}
```

> **调度与盲审纪律**：
> - 单线串行多波次默认在**同一干净工作分支/工作树**顺序提交；仅在 Wave Δ-2 ∥ Wave Δ-3 需双路真并发写时才用 `bb thread spawn --parent-self --new-environment worktree` 并在合流过门禁后立即归档回收。
> - 改代码子线程遵循默认路由；**每波结束后的双席只读盲审关口（`G-Δ0`..`G-Δ4`）**并发派发异构只读审稿席（`gemini-helium · xhigh` ∥ `gemini-4-hydrogen · xhigh`，错峰 2s），核验零假闭环与零回归后方可进入下一波。

---

### 4.1 Wave Δ-0 — P0 阻断热修与安全默认止血（5 项：`NEW-01, NEW-02, B-01, B-11, D-11`）

- **依赖关系**：PW3 收口后 **第 1 顺位立即执行**；内部 3 个文件组完全正交，可单线程一次落盘或 3 路无冲突并行。

| 组别 | 覆盖项 | 精确文件列表与行号锚点 | 修改契约（禁止越界） |
| --- | --- | --- | --- |
| **Δ0-A 网络与 CI** | `NEW-01`<br>`NEW-02` | • [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) `L57, L73-91, L164-171`<br>• [`src/main/net/interceptor.ts`](../src/main/net/interceptor.ts) `L13, L252-262, L284, L287, L299, L303, L310`<br>• [`scripts/verify/pw2-electron-net-probe.mjs`](../scripts/verify/pw2-electron-net-probe.mjs) `L184-198` | 1. 删 `ci.yml:57`，在两个 bash step 内改用 `"${RUNNER_TEMP}/warren-signing.keychain-db"`。<br>2. `interceptor.ts` 移除运行时 `net` 导入，5 处上游转发统一走 `#fetchInSession(req)`（常规调 `session.fetch(req, { bypassCustomProtocolHandlers: true })`；`redirect === 'manual'` 或 `credentials === 'omit'` 走同 `session` 注入的 `net.request` 绕开 Electron 45 缺陷；`!session` 抛 `NET_SESSION_DETACHED` 在 `#handle` 单次记错返 502，严禁二次走 `#passthrough` 或回退 `defaultSession`）；`pw2-electron-net-probe.mjs:195` 拆为 `include`（带 Cookie）与 `manual/omit`（不抛错/不 407）双探针。 |
| **Δ0-B 浮层与代理防泄** | `B-01`<br>`B-11` | • [`src/renderer/app/overlay-root.tsx`](../src/renderer/app/overlay-root.tsx) `L143-150`<br>• [`src/renderer/app/overlay-dialogs.tsx`](../src/renderer/app/overlay-dialogs.tsx) `L231, L480-496, L570, L662-674, L708-750`<br>• [`src/shared/redact.ts`](../src/shared/redact.ts) `L67-85`<br>• [`src/main/newtab.ts`](../src/main/newtab.ts) `L28`<br>• [`src/main/doctor.ts`](../src/main/doctor.ts) `L74`<br>• [`src/main/rpc/env.ts`](../src/main/rpc/env.ts) `L32, L60, L317`（及全部返回 `Environment` 的端点）<br>• [`src/main/env/workspace-stream.ts`](../src/main/env/workspace-stream.ts) `L148` & [`src/main/ipc-routes.ts`](../src/main/ipc-routes.ts) `L138`<br>• [`src/main/evidence.ts`](../src/main/evidence.ts) `L98`<br>• [`src/main/plugins/host-read.ts`](../src/main/plugins/host-read.ts) `L43`<br>• [`src/main/plugins/api/environment.ts`](../src/main/plugins/api/environment.ts) `L14-23` | 1. `OverlayRoot` 外层加 `overflow-y-auto`；`ConfirmCard` 将 `description` 移入 `OverlayCard` 可滚动 `children` 槽。<br>2. `src/shared/redact.ts` 新增 `stripProxyCredentials(proxy)`（清空 `username/password` 并**显式剥离无路径 URL 末尾 `/`**，确保 `=== 'http://127.0.0.1:8899'` 且 Whistle `new URL(proxy)` 100% 兼容）：接入 `rpc/env.ts` 全部环境返回出口（`env.list`/`env.get`/`env.egress`/`create`/`update` 等）、`host-read.ts:43`、`api/environment.ts:14`、`evidence.ts:98` 及渲染层同步出口（附 `hasProxyCredentials` 保持 `EditEnvCard` 未改动不覆写原凭据）；`newtab.ts:28` 与 `doctor.ts:74` 人类文本位接入 `redactProxyUrl`。<br>3. `CreateEnvCard` / `EditEnvCard` 代理框接入前端内联 `validateProxyUrl` 报错与账密只写不回显提示。 |
| **Δ0-C Whistle 安全默认** | `D-11` | • [`plugins/whistle/ui/popover.js`](../plugins/whistle/ui/popover.js) `L645-662`<br>• [`plugins/whistle/ui/inspector.js`](../plugins/whistle/ui/inspector.js) `L760-778`<br>• [`plugins/whistle/ui/proxy-page.js`](../plugins/whistle/ui/proxy-page.js) `L797-815`<br>• [`plugins/whistle/ui/traffic-doctor.js`](../plugins/whistle/ui/traffic-doctor.js) `L827, L890-898, L1142-1156` | 四处「清空受控规则」统一将 `removeValues` 默认值由 `true` 改为 **`false`**（默认仅清空规则保留用户 Mock Values；`ConfirmDialog` / `DoctorTab` 显式勾选才传 `removeValues: true`）。 |

- **Wave Δ-0 必跑验证门禁**：
  ```bash
  npm run check:docs
  node --test tests/doc-contracts.test.ts tests/net-ops.test.ts tests/net-rules.test.ts
  # 新增并运行无头 NetInterceptor session 绑定与 detach Fail-Closed 单测 + 代理脱敏单测
  perl -e 'alarm 45; exec @ARGV' ./node_modules/.bin/electron scripts/verify/pw2-electron-net-probe.mjs
  npm run check:changed
  ```
- **盲审关口 `G-Δ0`**：双席只读核查 ① `ci.yml` 全文零 `${{ runner.* }}` 出现在 job 级 `env`；② `interceptor.ts` 全文零 `net.fetch` 残留；③ `stripProxyCredentials('http://u:p@127.0.0.1:8899') === 'http://127.0.0.1:8899'` 且 `loopbackPortOf` 解析返回 `8899`。

---

### 4.2 Wave Δ-1 — P1 假闭环全面清零与唯一 `OPEN P1` 止血（14 项 P1 + `B-20(Switch)`）

- **依赖关系**：依赖 Wave Δ-0 完成（复用 Δ-0 已修改的 `overlay-dialogs.tsx` 与 `whistle/ui/*`）。（注：67 项 `DELTA_V21` 波次算术为 `Δ-0 (5) + Δ-1 (14) + Δ-2 (30) + Δ-3 (10) + Δ-4 (8) = 67` 项，100% 闭合。）

| 组别 | 覆盖项 | 精确文件列表与行号锚点 | 修改契约 |
| --- | --- | --- | --- |
| **Δ1-A 视口几何与舞台热键/窄栏** | `A-07`<br>`A-02`<br>`B-04`<br>`A-04`<br>`A-05` | • [`src/shared/viewport-presets.ts`](../src/shared/viewport-presets.ts) `L80-82`<br>• [`src/renderer/features/environments/environment-stage.tsx`](../src/renderer/features/environments/environment-stage.tsx) `L1200-1240`<br>• [`src/renderer/features/environments/environment-address-bar.tsx`](../src/renderer/features/environments/environment-address-bar.tsx) `L60-100, L180-189`<br>• [`src/renderer/features/environments/address-bar-controls.tsx`](../src/renderer/features/environments/address-bar-controls.tsx) `L89-245`<br>• [`src/renderer/features/environments/environment-tabstrip.tsx`](../src/renderer/features/environments/environment-tabstrip.tsx) `L285`<br>• [`src/renderer/app/App.tsx`](../src/renderer/app/App.tsx) `L761-806`<br>• [`src/renderer/features/environments/environment-sidebar.tsx`](../src/renderer/features/environments/environment-sidebar.tsx) `L955-968` | 1. `A-07`：`viewport-presets.ts:81` 将 `rawPadTop` 下限由 `24` 提升至 **`40`**（`container.height >= 160` 时保证 `padTop >= 40 > 32px` 胶囊底边）。<br>2. `A-02+B-04`：向 `EnvironmentAddressBar` 传入 `stageReplaced`；`:180` 守卫改为 `if (stageReplaced \|\| !inputEditable \|\| isImeEvent(event)) return;`；`environment-tabstrip.tsx:285` 拖拽 `Escape` 补 `if (isImeEvent(event)) return;`。<br>3. `A-04`：地址栏容器通过宽度观测或响应式断点在 `<520px` 窄舞台自动隐藏独立插件徽章/次级按钮（统一收拢进既有 `page-tools-trigger` `More` 菜单），保底地址输入框可读宽度。<br>4. `A-05`：`App.tsx` 将 `loadError` 与 `onRetryLoad` 传入 `EnvironmentSidebar`，`ready && loadError && environments.length === 0` 时渲染错误提示与「重试」按钮，禁止渲染「还没有环境」。 |
| **Δ1-B 拖拽原语、弹窗 A11y 与命令栏锁** | `A-06`<br>`B-20`(Switch)<br>`B-06`<br>`B-10` | • [`src/renderer/components/ui/panel-resizer.tsx`](../src/renderer/components/ui/panel-resizer.tsx) `L107-170`<br>• [`src/renderer/components/ui/switch.tsx`](../src/renderer/components/ui/switch.tsx) `L103-188`<br>• [`src/renderer/app/overlay-dialogs.tsx`](../src/renderer/app/overlay-dialogs.tsx) `L65-135`<br>• [`src/renderer/app/overlay-command-bar.tsx`](../src/renderer/app/overlay-command-bar.tsx) `L82-102, L425-480` | 1. `A-06+B-20`：`panel-resizer.tsx` 接入 `capturePointerDrag`；`switch.tsx` 在 `onPointerDown` 绑定 `setPointerCapture`/`releasePointerCapture` 与 `window.blur` 复位，松手直接通过受控/非受控状态回调提交通知并移除 `root.click() + setTimeout(0)` 与 `exhaustive-deps` 豁免。<br>2. `B-06`：`OverlayCard` 用 `useId()` 生成 `titleId`/`descId` 绑定 `<dialog aria-labelledby={titleId} aria-describedby={description ? descId : undefined}>`。<br>3. `B-10`：`CommandBarCard` 初始 `Promise.all` 增加 `loading` / `loadError` 态与 `.catch()`（消除首帧闪空态与静默白板），`executeItem` 增加 `executingIdRef` 互斥锁防止回车/双击并发触发。 |
| **Δ1-C 置顶串行队列、隐私文案与检查器/Whistle 假闭环** | `C-07`<br>`C-08`<br>`D-07`<br>`D-12`<br>`D-02`<br>`D-05` | • [`src/renderer/state/plugin-store.ts`](../src/renderer/state/plugin-store.ts) `L169-184`<br>• [`src/renderer/features/settings/memory-panel.tsx`](../src/renderer/features/settings/memory-panel.tsx) `L130-137`<br>• [`src/renderer/features/settings/settings-registry.ts`](../src/renderer/features/settings/settings-registry.ts) `L176-181`<br>• [`src/renderer/state/telemetry-store.ts`](../src/renderer/state/telemetry-store.ts) `L445-465`<br>• [`src/renderer/features/environments/inspector-panels.tsx`](../src/renderer/features/environments/inspector-panels.tsx) `L520-560, L675-705, L750-760, L1185-1215`<br>• [`plugins/whistle/ui/proxy-page.js`](../plugins/whistle/ui/proxy-page.js) `L116-147, L348-360, L552-562, L817-829`<br>• [`plugins/whistle/ui/traffic-doctor.js`](../plugins/whistle/ui/traffic-doctor.js) `L228-239, L848-856`<br>• [`plugins/whistle/ui/inspector.js`](../plugins/whistle/ui/inspector.js) `L114-126` | 1. `C-07`：`plugin-store.ts` 为 `setEnvPinned` 增加单调串行 `pinQueue`（每次基于队列内最新 `state.settings.pinnedEnvIds` 增删）；`memory-panel.tsx` `togglePinEnv` 直接委托 `pluginActions.setEnvPinned`。<br>2. `C-08`：`settings-registry.ts:179` 删去「非隐私记录」，如实改为 `跨环境本地保存最近 ${URL_HISTORY_LIMIT} 条访问地址（供地址栏联想，可随时清理）。`。<br>3. `D-07+D-12`：`telemetry-store.ts` 维护 `cookiesLoading` / `cookiesError`，`StorageInspectorPanel` 失败展示错误横幅与「重试」按钮；`ConsoleInspectorPanel`（`L524`）与网络面板（`L752`）头部均明示「显示最近 120 / 共 N 条」并补控制台单行复制；Whistle `inspector.js` 规则拉取与 `traffic-doctor.js:848` `agentStatus` 失败展示非静默错误提示。<br>4. `D-02+D-05`：`proxy-page.js` 全部 3 处新建实例切换（`L137, L351, L557`）与删除实例（`L817-829`）统一包裹 `dirtyGuard.run(...)` 并清 `dirtyTabsRef`；`traffic-doctor.js:234` `doCaptureLink` 优先传入当前上下文 `environmentId || instance.environmentId`。 |

- **Wave Δ-1 必跑验证门禁**：
  ```bash
  npm run check:changed
  npm run test:ui
  node ./scripts/check-doc-contracts.mjs
  ```
- **盲审关口 `G-Δ1`**：双席只读确认除显式延至 Post-PW3 Δ-4 的 `B-05`（通用 `OverlayHost` 队列）及本质为 `P2` 的 `E-05` 并入项 `D-20`（`requiresRunning`）外，其余 **全部 P0 + 正交 P1 达到 100% 清零**（全局 `0 open P0/P1` 终极签收在 `G-Δ4` 完成）。

---

### 4.3 Wave Δ-2 — 外壳、侧栏、标签条与浮层/基础原语 P2/P3 收口（30 项 · 可与 Wave Δ-3 并行）

- **依赖关系**：依赖 Wave Δ-1 完成；与 Wave Δ-3 文件集合**完全不重叠**（Δ-2 只动 `app/`、`features/environments/`（不含 `inspector-panels.tsx`）、`components/`、`lib/`、`ui/`、`globals.css`、`theme/`；Δ-3 只动 `features/settings/`、`system-doctor.ts`、`inspector-panels.tsx:1110-1135`），可双路并行或同树顺次执行。
- **精确文件与修改清单**：
  1. **侧栏窄宽、搜索、分组菜单与空态（`A-09, A-14, A-15, A-18, A-23, A-26, A-27`）**：
     - [`src/renderer/features/environments/environment-sidebar.tsx`](../src/renderer/features/environments/environment-sidebar.tsx)（`L161-172` 搜索纳入 `group.name`；`L231` 有分组且孤儿环境为 0 时不渲染空「未分组 0」；`L271,707` 底栏多插件页均分；`L872-890` `176px` 窄宽隐藏 `⌘K` 徽章；`L963` 搜索零结果加「清空搜索」按钮）、[`src/renderer/features/environments/sidebar-env-row.tsx`](../src/renderer/features/environments/sidebar-env-row.tsx)（`L177-218` 出口标签设 `min-w-[44px]` 防被多徽章挤没）、[`src/renderer/components/ui/list-row.module.css`](../src/renderer/components/ui/list-row.module.css)（`L126-145` 未悬停时动作区不预占文本静态宽度，聚焦/触屏保持可达）、[`src/renderer/features/environments/sidebar-menus.ts`](../src/renderer/features/environments/sidebar-menus.ts)（`L74-75,154-193` 停机环境禁用接管、空分组禁用批量启停与复制、将「Agent Space / CLI 寻址」替换为自然中文）、[`src/renderer/state/environment-store.ts`](../src/renderer/state/environment-store.ts)（`L517-532` `clearCache` toast 显示 `env?.name ?? id`）。
  2. **标签条、双空间切换器、地址栏与主舞台韧性（`A-10, A-11, A-12, A-13, A-16, A-17, A-19, A-21, A-24, A-25`）**：
     - [`src/renderer/globals.css`](../src/renderer/globals.css)（`L323` 校准 `--chrome-tab-floor` 与窄签折叠；`L580-598` `@media (prefers-reduced-motion: reduce)` 覆盖浮层 `animate-in`/`animate-out` 见 `B-18`）、[`src/renderer/components/ui/surface-tab.tsx`](../src/renderer/components/ui/surface-tab.tsx)（`L96-140,185-204` 消除 `role="tab"` 嵌套 `<button>` 违规、补左右方向键漫游焦点、移除 `Backspace`/`Delete` 误关标签、窄签非激活态隐藏次要静音键）、[`src/renderer/features/environments/environment-space-switcher.tsx`](../src/renderer/features/environments/environment-space-switcher.tsx)（`L76-120` 补 `role="tablist"` / `role="tab"` / `aria-selected` 与计数 `tabular-nums`）、[`src/renderer/features/environments/environment-tabstrip.tsx`](../src/renderer/features/environments/environment-tabstrip.tsx)（`L421` 右键复制 URL 补 toast 反馈；`L424` 右键关闭统一走 `handleCloseWithFreeze`；纯 URL 标签智能展示域名+尾段路径）。
     - [`src/renderer/features/environments/stage-overlays.tsx`](../src/renderer/features/environments/stage-overlays.tsx)（`L155` 诊断复制失败报错；`L644-653` 启动主按钮环境名 `max-w-[260px] truncate`）、[`src/renderer/features/environments/environment-address-bar.tsx`](../src/renderer/features/environments/environment-address-bar.tsx)（`L268` 空输入回车静默收起不弹红错，非 URL 输入说明无搜索引擎设计；`L574` 移除跨窗悬空 `aria-controls="address-history"`；`L657` `loading` 时保留复制按钮）、[`src/renderer/lib/address-input.ts`](../src/renderer/lib/address-input.ts)（`L31-37` `host.toLowerCase()` 修复大写 `LOCALHOST` 并兼容 IDN 域名）、[`src/renderer/state/environment-store.ts`](../src/renderer/state/environment-store.ts)（`L690-700` `startAndNavigate` 仅在无标签/未启动分支回退 `tabCreate`，其余错误如实上抛）、[`src/renderer/features/environments/environment-stage.tsx`](../src/renderer/features/environments/environment-stage.tsx)（`L707-805,946-975` 为 DevTools/缩放/打印/保存页等 IPC 补齐 `.catch()` 提示）。
     - [`src/renderer/lib/plugin-badges.ts`](../src/renderer/lib/plugin-badges.ts)（`L95-98` 改用 `Intl.Segmenter` 字素簇切片防劈裂 Emoji）、[`src/renderer/lib/labels.ts`](../src/renderer/lib/labels.ts)（`L52` 统一「已休眠」词表）、[`src/renderer/lib/format.ts`](../src/renderer/lib/format.ts)（`L21-33` 补 `Number.isFinite` 防 `NaN` 并省略整时 `0 分`）。
  3. **浮层几何、命令栏检索与基础组件库契约（`B-13..B-25`）**：
     - [`src/renderer/app/overlay-dialogs.tsx`](../src/renderer/app/overlay-dialogs.tsx)（`L611-616` 修正运行态提示为「代理修改立即生效；启动 URL 与自动切换下次启动生效」，`<code>` 加等宽芯片背景）、[`src/renderer/app/overlay-command-bar.tsx`](../src/renderer/app/overlay-command-bar.tsx)（`L411-545` 空格多词 AND 过滤、`role="combobox"`/`listbox`/`aria-activedescendant` 联动、`subtitle` 加 `title`；**严禁触碰 `L348-375` PW2 `PB3` 插件动作块**）、[`src/renderer/app/overlay-form.tsx`](../src/renderer/app/overlay-form.tsx)（`L165-210` 校验错误绑定 `aria-invalid` + `aria-describedby`）、[`src/shared/form-schema.ts`](../src/shared/form-schema.ts)（`L119-128` 保留 `select.required`）。
     - [`src/main/ui/popover-layout.ts`](../src/main/ui/popover-layout.ts)（`L96-108` 外扩窗口边界钳位在 `workArea` 内防裁边）、[`src/main/ui/popover-host.ts`](../src/main/ui/popover-host.ts)（`L180-215` `close()` 向主窗归还焦点）、[`src/renderer/app/popover-root.tsx`](../src/renderer/app/popover-root.tsx)（`L119,236,304,363,536` 联想项 `title`、下载与内存刷新错捕、`ViewportView` 上下键导航）、[`src/renderer/app/tooltip-root.tsx`](../src/renderer/app/tooltip-root.tsx)（`L49-59,100-108` 越界优先翻转 `top/bottom` 再平移）、[`src/renderer/components/action-tooltip.tsx`](../src/renderer/components/action-tooltip.tsx)（`L23` 泛化锚点 `HTMLElement`）。
     - 组件库单源收敛：[`src/renderer/components/ui/select.tsx`](../src/renderer/components/ui/select.tsx)（`L51` 输入底色对齐、`L134,177` `min-w-(--anchor-width) max-w-[360px]` + `title`）、[`src/renderer/components/ui/checkbox.tsx`](../src/renderer/components/ui/checkbox.tsx)（`L18` 去双焦点环）、[`src/renderer/components/ui/dialog.tsx`](../src/renderer/components/ui/dialog.tsx)（`L11,74` 复用 `elevatedDialogSurfaceClass` 并改为中文「关闭」）、[`src/renderer/components/ui/menu.tsx`](../src/renderer/components/ui/menu.tsx) / [`dropdown-menu.tsx`](../src/renderer/components/ui/dropdown-menu.tsx) / [`context-menu.tsx`](../src/renderer/components/ui-reference/context-menu.tsx)（已于 `f6097b1` 退回 `ui-reference/` 闭环）（组标签统一 `text-xs`）、[`src/renderer/components/ui/alert-dialog.tsx`](../src/renderer/components/ui/alert-dialog.tsx)（`L120` 透传 `size`）、[`src/renderer/components/ui/popover.tsx`](../src/renderer/components/ui-reference/popover.tsx)（已于 `f6097b1` 退回 `ui-reference/` 闭环）、[`src/renderer/app/error-boundary.tsx`](../src/renderer/app/error-boundary.tsx)（`L52` 改用 `Button` +「复制错误信息」）、清理 [`src/renderer/app/App.tsx`](../src/renderer/app/App.tsx) `L45` `autoCompactViewport` 与 [`src/renderer/theme/theme-tokens.css`](../src/renderer/theme/theme-tokens.css) `L202` `--size-scope-rail` 死定义，校准 [`src/renderer/components/ui/README.md`](../src/renderer/components/ui/README.md) 重复行。
- **Wave Δ-2 必跑验证门禁**：
  ```bash
  node --test tests/skin-contrast.test.ts tests/popover-layout.test.ts tests/form-schema.test.ts tests/address-input.test.ts tests/doc-contracts.test.ts
  npm run test:ui
  npm run check:changed
  ```

---

### 4.4 Wave Δ-3 — 设置面板、系统诊断与检查器文案/布局收口（10 项 · 可与 Wave Δ-2 并行）

- **精确文件与修改清单（`C-11, C-13, C-14, C-15, C-17, C-18, C-20, E-10, E-12, E-13`）**：
  1. [`src/renderer/features/settings/general-panel.tsx`](../src/renderer/features/settings/general-panel.tsx)（`L402-409` 校验 `openDataDir()` 返回 `{ opened: false }` 时弹错误 toast；`L467,527-557` 渲染 `THEME_OPTIONS.hint`、当存在非空 `skinOverrides` 时切换内置皮肤先弹确认并同步重置 `jsonDraft` 且补充 JSON 覆盖说明；`L610` 内嵌折叠区补顶部分隔线；`L829-845` 将「检查更新」按钮移入 `Item` 操作位消除 `+14px` 右缘凸出，并为 `updateInterval` `<Select>` 补 `disabled={savingKey === 'updateInterval'}`；`L952,963` 去裸 `WARREN_HOME` 术语并统一文案为「打开数据目录」）。
  2. [`src/renderer/features/settings/diagnostics-panel.tsx`](../src/renderer/features/settings/diagnostics-panel.tsx) & [`src/main/system-doctor.ts`](../src/main/system-doctor.ts)（`diagnostics-panel.tsx:83-98,142-154,194` 校验 `openDataDir().opened`、移除与浏览器面板重复的清理地址历史按钮或改为跳转链接、为告警诊断项增配直达修复动作按钮、工程术语附通俗中文说明）。
  3. [`src/renderer/features/settings/memory-overview-card.tsx`](../src/renderer/features/settings/memory-overview-card.tsx)（`L132` 修正分段进度条 `Math.max(1.5, ...)` 累加超 `100%` 溢出、拆分独立按钮 `busyAction`；`L180-195`「清理全部 HTTP 缓存」与「批量休眠后台环境」增加确认提示）、[`src/renderer/features/settings/memory-policy-form.tsx`](../src/renderer/features/settings/memory-policy-form.tsx)（`L236-245` `idleHibernateMinutes === 0` 显示「不自动休眠」而非「闲置 0m」）、[`src/renderer/features/settings/memory-attribution-tabs.tsx`](../src/renderer/features/settings/memory-attribution-tabs.tsx)（解除窄列 `w-20` 截断，运行模式术语中文化）。
  4. [`src/renderer/features/settings/settings-page.tsx`](../src/renderer/features/settings/settings-page.tsx)（`L536-555` 窄窗口下侧导栏响应式宽度）、[`src/renderer/features/settings/browser-panel.tsx`](../src/renderer/features/settings/browser-panel.tsx) & [`approval-panel.tsx`](../src/renderer/features/settings/approval-panel.tsx) & [`agent-panel.tsx`](../src/renderer/features/settings/agent-panel.tsx)（统一迁移至 `SettingsSection` / `ItemGroup` 表面契约，**注意 100% 保留全部既有 `data-setting-id` 锚点以通过 `checkSettingsRegistry`**；为按域偏好与环境审批列表增加关键字过滤、`max-w` 截断、`title` 与 `tabular-nums`；`agent-panel.tsx:238,408` 路径加 `title` 且 CLI 操作行加 `flex-wrap`）、[`src/shared/skin.ts`](../src/shared/skin.ts)（`L584` `--chart-4` 改为随当前皮肤调色板派生）。
  5. [`src/renderer/features/environments/inspector-panels.tsx`](../src/renderer/features/environments/inspector-panels.tsx)（`L1118-1133` 删去 `L1121` 过时的全局「代理」页表述，改为指向地址栏/右侧 Whistle 插件面板，并将 `L1130` 一键复制示例补全为带当前 `envId` 与合法 `--match`/`--mock` 参数的可运行命令模板）。
- **Wave Δ-3 必跑验证门禁**：
  ```bash
  npm run check:docs
  node --test tests/skin-contrast.test.ts tests/skin.test.ts tests/system-doctor.test.ts
  npm run test:ui
  npm run check:changed
  ```
- **盲审关口 `G-Δ2/3`**：双席只读核查 `check-doc-contracts.mjs` 中 `settingsControlCount` 全部 `data-setting-id` 零丢失、8 套皮肤对比度全绿、组件库零违规引入 `ui-reference`。

---

### 4.5 Wave Δ-4 — Post-PW3 插件 UI 净残余与双官方插件精细打磨（8 项 `DELTA_V21` + `A-13` 账号侧 + 2 项补漏）

- **依赖关系**：**严格排在 PW3（`PB4 + PC2 + PC3`）全部合入且 Wave Δ-2/Δ-3 通过后执行**，确保对 `package.ts`、`index.d.ts`、`plugin-card.tsx`、`plugins-panel.tsx`、`overlay-host.ts` 零合并冲突。
- **精确文件与修改清单**：
  1. **通用浮层非抢占保护（`B-05` 净残余）**：[`src/main/ui/overlay-host.ts`](../src/main/ui/overlay-host.ts) `L115-155` 为非 `pluginApproval` 的普通表单/弹窗 `open()` 增加 FIFO 等待或显式互斥保护（`command-bar` 快捷键唤起除外），防止异步回调意外以 `null` 冲掉用户正在填写的表单；**保持 `PA1` `resolveApproval` 与 `approvalNonce` 逻辑零改动**。
  2. **停机环境允许打开离线插件工作台抽屉（`E-05 / D-20` 净残余）**：在 [`src/main/plugins/package.ts`](../src/main/plugins/package.ts)、[`packages/plugin-sdk/index.d.ts`](../packages/plugin-sdk/index.d.ts) 与 [`src/renderer/lib/plugin-sdk-types.ts`](../src/renderer/lib/plugin-sdk-types.ts) 为 `inspectorTab` 声明扩展可选布尔字段 `requiresRunning?: boolean`（默认 `true` 保持向后兼容）；为 `plugins/account-manager/package.json` 与 `plugins/whistle/package.json` 的 `inspectorTab` 显式声明 `"requiresRunning": false`；在 [`src/renderer/features/environments/environment-inspector.tsx`](../src/renderer/features/environments/environment-inspector.tsx) `L537, L618` 改为 `disabled={tab.requiresRunning !== false && !running}`。
  3. **插件面板错误恢复与设置项说明内联（`D-21` 纯 UI 补漏）**：[`src/renderer/state/plugin-store.ts`](../src/renderer/state/plugin-store.ts) `L124` 捕获首屏加载异常暴露 `loadError` + 重试动作；[`src/renderer/features/plugins/plugins-panel.tsx`](../src/renderer/features/plugins/plugins-panel.tsx) 错误提示条增加一键重载/查看日志操作；[`src/renderer/features/plugins/plugin-card.tsx`](../src/renderer/features/plugins/plugin-card.tsx) 将 `setting.description` 从悬停 `title` 改为字段下方常驻微字说明。
  4. **`com.warren.accounts` 前端体验与契约打磨（`D-14, D-15, D-16, D-17, D-18, D-22`）**：
     - [`plugins/account-manager/ui/account-editor.js`](../plugins/account-manager/ui/account-editor.js)（前端 `maxLength`、字数计数与必填/域名格式内联校验）；
     - [`plugins/account-manager/ui/dialogs-page.js`](../plugins/account-manager/ui/dialogs-page.js)（`L766` 文案改为「导入 JSON / CSV」、`L695` 跨站填充显式二次确认、彻底删除按钮统一 `variant: 'destructive'`、千条账号列表分页或窗口化渲染）；
     - [`plugins/account-manager/ui/account-detail.js`](../plugins/account-manager/ui/account-detail.js)（标题/URL/用户名单行截断补 `title`、`recommendedEnvs` 超 4 项展示「展开全部」、主按钮快捷键提示动态读取 `PB3` 实际绑定状态而非硬编码 `(⇧⌘L)`）；
     - [`plugins/account-manager/ui/popover.js`](../plugins/account-manager/ui/popover.js)（`L54,93` 对齐列表上限与角标计数消除 `'99+'` 死分支；`L228` 快捷新建密码框改为 `type="password"` + 显隐切换；低对比 `--theme-accent` / `--warning` 统一换 `text-accent-text` / `text-warning-text` / `bg-grouped`）；
     - [`plugins/account-manager/ui/shared.js`](../plugins/account-manager/ui/shared.js)（`L174` 首字提取改用 `Intl.Segmenter`；`L448-455` `useTotp` 将 RPC 请求移出 `setState` updater 函数；`L702` 密码长度滑块上限对齐后端 `128`）；
     - [`plugins/account-manager/ui/inspector.js`](../plugins/account-manager/ui/inspector.js)（`L320` 跨站提示显式展示账号绑定域名 vs 当前页面域名）。
  5. **`com.warren.whistle` 与宿主边界容器打磨（`D-14, D-18, D-19, D-22`）**：
     - [`plugins/whistle/ui/tab-rules.js`](../plugins/whistle/ui/tab-rules.js) & [`tab-presets.js`](../plugins/whistle/ui/tab-presets.js)（`LineNumberEditor` 大文本行号按可见区或节流渲染；行内删除按钮取消纯悬停 `opacity-0` 保证键盘/触控可见；预设层标签中文化替代裸 `${layer.id} (${layer.kind})`）；
     - [`plugins/whistle/ui/traffic-doctor.js`](../plugins/whistle/ui/traffic-doctor.js)（`L94` 移除硬编码 `'/tmp'` 改为受控导出路径或目录选择；`L189` Headers JSON 解析错误转为内联字段提示而非裸抛 `SyntaxError`；`L570` timings 栅格改为响应式 `grid-cols-2 sm:grid-cols-3 xl:grid-cols-5`；`L1079-1110` 诊断检查项名称中文化；紧凑网络列表补耗时与一键复制 URL）；
     - [`plugins/whistle/ui/proxy-page.js`](../plugins/whistle/ui/proxy-page.js) & [`shared.js`](../plugins/whistle/ui/shared.js) & [`popover.js`](../plugins/whistle/ui/popover.js)（单实例保留显示 `storage` 标识；`shared.js:701` `SelectItem` 统一使用 `BIND_NONE` 严禁空串 `value=""`；`popover.js:415` 低对比色统一换单源语义 Token）；
     - [`src/renderer/app/plugin-surfaces.tsx`](../src/renderer/app/plugin-surfaces.tsx) `L47-54`（`PluginBoundary` 重试按钮由手写 `<button>` 换为组件库 `<Button size="xs" variant="outline">`）。
  6. **双官方插件重打包同步（必做！防 `check:official-plugins` 失败）**：
     - 修改完 `plugins/account-manager/**` 或 `plugins/whistle/**` 后，**必须执行** `npm run build:account-manager && npm run pack:official-plugins`，刷新随包离线产物与 `official-catalog.json` SHA-256 摘要。
- **Wave Δ-4 与全计划收官总门禁**：
  ```bash
  npm run build:account-manager
  npm run pack:official-plugins
  npm run check
  node --test tests/skin-contrast.test.ts
  perl -e 'alarm 45; exec @ARGV' ./node_modules/.bin/electron scripts/verify/pw2-electron-net-probe.mjs
  perl -e 'alarm 150; exec @ARGV' node ./scripts/verify/run-electron-smoke.mjs --self-check
  perl -e 'alarm 150; exec @ARGV' node ./scripts/verify/run-electron-smoke.mjs --electron
  ```
- **终审总签 `G-Δ4`**：`Gemini Helium xhigh` ∥ `Gemini Hydrogen xhigh` 双席交叉盲审 `git diff <PW3_END_SHA>..HEAD`（启用 `ui-diff-gate` 变更门禁检查），确认全部 67 项 `DELTA_V21`（含 `B-05` 与 `E-05/D-20`）+ 2 项 UI 补漏达成 **`0 open P0/P1`**、零 `Introduced/Regression` P0/P1、离线双插件 `.tgz` 校验一致，正式移交《Warren 发布前终极全量验收提示词 v1》进入发版前全量猎虫。

---

## 5. PW3 收口后一键入库与文档契约校验指令

> **契约白名单注意**：`scripts/check-doc-contracts.mjs` 的 `RELATIVE_LINK_DOCS` 为显式白名单（且内置 `checkRelativeMarkdownLinks` 在剥离反引号时会跳过方括号内含反引号的链接文本；同时**切勿**将施工计划加入 `CORE_CLI_AND_RPC_DOCS`，以免正文中的 `settings.pinnedEnvIds` / `env.proxy` 等属性名被误判为 RPC 方法）。入库时除跑 `npm run check:docs` 守护全局契约外，一并执行下方真链路存在性断言（如需长期纳入自动门禁，可在 Wave Δ-3 将 `docs/WARREN-UIUX-V2.1-DELTA-PLAN.md` 加入 `RELATIVE_LINK_DOCS` 并保留方括号内代码文本）。

```bash
cd <REPO_ROOT>

# 1. 确认 PW3 已收口且工作树无残留未提交修改
git status --short

# 2. 复制 v2.1 终版施工单入库至 docs/
cp <THREAD_STORAGE>/plans/WARREN-UIUX-V2.1-DELTA-PLAN.md \
  docs/WARREN-UIUX-V2.1-DELTA-PLAN.md

# 3. 逐条硬验入库文档全部非代码块相对 Markdown 链接 100% 指向真实存在的仓库文件
node -e '
  const fs = require("node:fs"), path = require("node:path");
  const doc = "docs/WARREN-UIUX-V2.1-DELTA-PLAN.md";
  const dir = path.dirname(path.resolve(doc));
  const prose = fs.readFileSync(doc, "utf8").replace(/```[\s\S]*?```/g, "");
  const bad = [];
  for (const m of prose.matchAll(/\[[^\]]+\]\(([^)#]+)(?:#[^)]*)?\)/g)) {
    const t = m[1].trim();
    if (/^(https?:|mailto:|file:|warren-plugin:)/.test(t)) continue;
    if (!fs.existsSync(path.resolve(dir, t))) bad.push(t);
  }
  if (bad.length) { console.error("Broken links:", bad); process.exit(1); }
  console.log("All relative links verified OK.");
'

# 4. 运行文档与源码契约防漂移硬门（核验 AGENTS.md <= 20000B、HANDOFF.md <= 250L、层槽/色键/CLI/RPC/SDK 零漂移）
npm run check:docs
node --test tests/doc-contracts.test.ts
```
