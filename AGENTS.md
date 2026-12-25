# AGENTS 指南（Warren）

## 交流与协作

- 全程使用中文沟通；直接给结果与**实测输出**，不要过程叙述和废话。
- 涉及「代码定位 / 架构理解 / 符号关系」时优先语义检索，拿到候选后再精确匹配。
- 说「做完了」必须附实测证据。本项目曾多次出现「看起来改了但没生效」（见「已知问题与排查」第 4 条）。

---

## 仓库结构与权威真源

```text
bin/warren.mjs              Agent CLI 薄入口（派发到 bin/cli.mjs + bin/commands/*.mjs）
bin/commands.mjs            CLI 子命令与帮助文本唯一来源
src/shared/                 跨进程共享：types/*.ts + permissions.ts + skin.ts + plugin-host-api.ts + popover-sizing.ts
src/main/                   Electron 主进程
  main.ts                   应用入口与窗口生命周期（已拆出 ipc-routes.ts / plugin-protocol.ts）
  environments.ts + env/    Environment Facade + lifecycle / session-factory / lease-coordinator / view-coordinator
  tabs.ts + domain/tabs.ts  Tab / TabManager：标签集合、WindowLayerManager 视图挂载、加载错误
  ui/                       7 层原生视窗槽位（layer-order / layer-manager / overlay-host / popover-host / tooltip-host / devtools-host）
  browser/                  CDP 控制层（controller / locator / actionability / actions / pointer-actions / form-actions / snapshot / fill-secret / ops/*）
  input-shield.ts           Agent 持 lease 时的透明原生输入遮罩与光标轨迹
  telemetry.ts              Console / Network 持久化采集（warren.db，停/休眠保留，remove 才清理）
  rpc.ts + rpc/             Unix socket RPC 服务端（~/.warren/runtime/envd.sock）+ 按域拆分的单一 RPC_REGISTRY
  db.ts + store/            唯一 SQLite 连接（含 vault 表）+ store/{common,environments,memory}.ts
  domain/environment.ts     纯领域逻辑（状态机、lease 规则，可单测）
  plugins/                  package.json#warren 校验 + installer/lifecycle/host + runtime-{base,host,sandbox}.ts + api/*
  skills/ + agent-integration.ts  内置与已启用插件 Skill 自动合成与刷新
src/renderer/               渲染层（app/ + features/{environments,plugins,settings}/ + state/ + lib/ + theme/）
packages/plugin-sdk/        独立插件包类型契约（纳入 tsconfig.check.json）
plugins/README.md           插件作者入口：npm 包格式 / 安装来源 / app.ui / base-ui 坑
plugins/*/                  独立插件包（example-* / whistle lib+ui / account-manager ui）
fixtures/login/             本地测试站点
scripts/                    serve-fixture / serve-shots / ui-promote / test-changed / check-doc-contracts / regress/
tests/                      node:test 单测 + Vitest/happy-dom 无头 UI 测试（tests/ui/）+ helpers/
assets/                     品牌资产（icon.icns / icon.png + tray 图标）
docs/                       PRD / 技术选型 / 设计语言 / 交接与改造文档 / 实机截图（docs/screenshots/）
```

### 7 层原生视窗槽位（唯一权威：`src/main/ui/layer-order.ts`）

- 从底到顶固定 7 层原生视窗槽位：`below → page → pageSecondary → devtools → shield → splitter → overlay`（来自 `LAYER_SLOTS`）。
- 独立原生 `tooltip` 子窗口（`src/main/ui/tooltip-host.ts`）不占层槽；禁止业务模块直接调 `addChildView` 猜层级。

### 路径别名（双处同步）

| 别名 | 指向 | 适用范围 |
| --- | --- | --- |
| `@/*` | `src/renderer/*` | 渲染层内部 |
| `@shared/*` | `src/shared/*` | 渲染层引用共享类型/权限/皮肤 |

主进程和 preload **不用别名**，走相对路径。修改别名必须同步两处：`tsconfig.json`（`compilerOptions.paths`）与 `vite.renderer.config.mjs`（`resolve.alias`）。

---

## 前端目录所有权

| 目录 | 归属 | 规则 |
| --- | --- | --- |
| `src/renderer/app/` | 应用装配 | 顶层布局、全局状态、provider、ErrorBoundary。**不放业务组件** |
| `src/renderer/features/<域>/` | 业务组件 | 按域组织（`environments/`、`plugins/`、`settings/`） |
| `src/renderer/components/ui/` | **产品组件库** | 视觉单源。**改样式只改这里** |
| `src/renderer/components/ui-reference/` | shadcn stock 快照 | **禁止 import**。仅由 `shadcn add` 写入 |
| `src/renderer/components/icons.tsx` | 图标单源 | 新图标加这里，业务侧禁直引图标包 |
| `src/renderer/hooks/` | 通用 hooks | shadcn 产物落点 |
| `src/renderer/lib/` | 渲染层工具 | `ipc.ts`、`labels.ts`、`utils.ts`（`cn`）、`disclosure-motion.ts`、`theme.ts` 等 |
| `src/renderer/theme/` | token 与 recipe | `theme-tokens.css`、`surface.ts` |
| `src/renderer/globals.css` | 全局装配 | Tailwind `@import` 顺序与基础外壳样式 |

- **镜像上游，禁止挪动**：`src/renderer/components/ui/`、`src/renderer/components/ui-reference/`、`src/renderer/components/icons.tsx`、`src/renderer/theme/`、`src/renderer/lib/utils.ts`、`src/renderer/lib/disclosure-motion.ts` 路径镜像上游 `web-next`，不要为「目录好看」移动或混入项目独有文件。
- **类型放置**：跨进程（RPC / `contextBridge`）放 `src/shared/`（`src/shared/types.ts` 或 `src/shared/types/*.ts`）；单进程就近定义；组件 props 文件内不导出（除非跨文件复用）。

---

## 组件库工作流

```bash
npx shadcn@latest add <name> -o        # 落到 src/renderer/components/ui-reference/（stock）
npm run ui:promote -- <name> --force   # 提升到 src/renderer/components/ui/
npm run ui:diff                        # 对比 stock 与产品版差异
```

**禁止手写组件库已有控件**：先查 `src/renderer/components/ui/`，没有再 `shadcn add`，提升后用 token + recipe 重绘。

### 三个必踩的坑

1. **`npm run` 不透传参数**：必须写 `npm run ui:promote -- <name> --force`，漏掉 `--` 会静默 skip。
2. **`shadcn add` 会覆盖同名 stock 文件**：`-y` 管不了确认，要加 `-o` 且先 `--dry-run`；误覆的文件用 `git checkout -- src/renderer/components/ui-reference/<f>.tsx` 还原。
3. **`shadcn add` 会把 `cn` 塞进 `dependencies`**：CLI 固有 bug，加完检查 `git diff package.json` 删掉 `cn`。

### `ui:promote` 自动改写（`scripts/ui-promote.mjs`）

| 产物 | 改写为 | 原因 |
| --- | --- | --- |
| `from "cn"` | `from "@/lib/utils"` | 本项目 `cn` 在 lib/utils |
| `@/components/ui-reference/` | `@/components/ui/` | 产品层禁依赖 stock |
| `"use client"` | 删除 | Next.js 指令不适用于 Electron + Vite |

发现新产物问题应加进 `REWRITES`，不要在业务文件手工打补丁。

### `ui-reference` 不进 typecheck

`tsconfig.json` 的 `exclude` 排除 `src/renderer/components/ui-reference`（stock 引用裸包 `"cn"`，且 `cn` 依赖被有意删除）。**不要**为了通过检查把 `cn` 加回依赖。

### `@base-ui/react` vs Radix 三个致命差异

`src/renderer/components/ui/` 交互组件基于 `@base-ui/react`，按 Radix 习惯写可能**通过类型检查却静默失效或白屏**：

| Radix 写法 | base-ui 写法 | 不换的后果 |
| --- | --- | --- |
| `<Trigger asChild><div/></Trigger>` | `<Trigger render={<div/>}>` | 类型报错 |
| `<Item onSelect={fn}>` | `<Item onClick={fn}>` | **类型通过，点击无反应**（`onSelect` 是文本选择事件） |
| `<Label>` 随便放 | `<Label>` **必须在 `<Group>` 内** | **抛 `MenuGroupContext is missing`，整棵 React 树白屏** |

渲染期异常由 `src/renderer/app/error-boundary.tsx` 兜底。

### Sidebar 与 Resizable v4 四个规则

1. **用 `collapsible="none"`**：默认 `icon` 用 `position:fixed` + `w-(--sidebar-width)` 相对视口解析，嵌进 `ResizablePanel` 会错位为整窗宽。
2. **`SidebarProvider` 显式给 `h-svh`**：默认 `min-h-svh` 无法给子元素 `height:100%` 提供确定高度，`ResizablePanel` 会塌为 0。
3. **用 `ResizeObserver` 判断收起态**：`Panel` 的 `onResize` 对命令式 `collapse()` 不触发，实际渲染宽度才是唯一真相。
4. **`react-resizable-panels` v4 API**：数字是像素、字符串才是百分比；`Group` 用 `orientation`（非 `direction`）；没有 `autoSaveId`。

---

## 设计契约与配色皮肤

1. **Token 先于组件**：几何/色/阴影/动效只改 `src/renderer/theme/theme-tokens.css`；禁硬编码 hex、`h-8`、裸 `rounded-lg`。
2. **Recipe 先于局部 class**：字段/菜单/tooltip/焦点复用 `@/theme/surface`（`controlFieldClass`、`elevatedMenuSurfaceClass`…），禁每文件重造。
3. **DEFAULT 即正确**：业务侧默认省略 `size`；纯图标用 `IconButton`，文字用 `Button`。
4. **标准圆弧圆角（Standard Circular Arcs）**：基础几何统一采用标准圆弧圆角（`4 / 6 / 8 / 12 / 14 / 20 / 30 / 999px`，**不使用 `superellipse`**），唯一权威为 `docs/ui-design-language.md`、`src/renderer/theme/theme-tokens.css` 与 `src/renderer/theme/surface.ts`。
5. **浮层分型**：tooltip ≠ menu ≠ dialog，按表面 recipe 区分层级。
6. **默认遵守契约**：新控件不点名也按上述契约实现。
7. **两层严格隔离换肤（`src/shared/skin.ts`）**：结构 Token 锁定不可被皮肤覆盖；皮肤层为 **4 套内置双模皮肤（共 8 组色板）× 12 色键**（`SKIN_COLOR_KEYS`：`canvas`、`frame`、`sidebar`、`surface`、`text`、`textMuted`、`border`、`accent`、`accentForeground`、`success`、`warning`、`danger`）。
8. **语义颜色**：状态色走语义变量或任意值语法（如 `bg-[var(--success)]`、`text-[var(--warning)]`、`bg-success-soft text-success-text`），禁止 Tailwind 调色板色（如 `bg-emerald-500`）。

完整设计语言见 `docs/ui-design-language.md`；组件契约速查见 `src/renderer/components/ui/README.md`。

---

## 编码规范与 Node ESM 陷阱

- **导入**：渲染层内部用 `@/…`、共享层用 `@shared/…`，禁相对路径跨出 `src/renderer/`。
- **命名**：组件文件 kebab-case，导出 PascalCase；UI 文案与代码注释用中文。
- **状态与副作用**：跨组件状态放 `src/renderer/app/App.tsx` 或就近 feature，不引外部状态库；轮询/订阅放 `useEffect` 并返回清理函数。

### Node ESM 三个陷阱（`node --test` strip-only 直载 `.ts`）

1. **运行时导入必须带 `.ts` 后缀**：如 `src/main/plugins/package.ts` 引 `../../shared/permissions.ts`，否则 `ERR_MODULE_NOT_FOUND`（测试文件会整块消失）；`import type` 被擦除不受限。
2. **禁止 TS 构造函数参数属性**：`constructor(private readonly x: T) {}` 会抛 `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`，必须写显式字段（`#deps: Deps; constructor(deps: Deps) { this.#deps = deps; }`）。
3. **被测加载链禁止运行时 `import electron`**：改用 `import type` 或工厂注入（参考 `src/main/net/ops.ts` 的 `createInterceptor`）。

---

## 安全硬约束（边界红线）

1. **插件不是安全沙箱**：插件是独立 npm 包，清单在 `package.json#warren`，`apiVersion: "4"`；`node:vm` 挡误用与越权，**不挡恶意代码**，UI 不得谎称沙箱。全权插件走 `runtime: "host"`（安装时明示）；渲染层 CSP 为 `script-src 'self' warren-plugin:`，**严禁加 `unsafe-inline` / `unsafe-eval`**。
2. **Vault 没有 `reveal` 通道**：对外只有 `vault.list`（`ref` + 打码用户名）与 `vault.fill`（填入页面字段），**没有**读明文通道。
3. **秘密写入只从 `stdin` 读，不走 `argv`**：避免秘密出现在 `ps` 与 shell history。
4. **代理认证缺凭据直接拒绝认证**，不静默放行。
5. **Cookie 宽权限仍在 `denied` 层**（`storage.cookie.read` / `write` 声明也不给）：「只搬运不返回」走 `storage.cookie.port`（confirm 层，见 `docs/PLUGIN-CAPABILITY-DESIGN.md` §9），勿回头开 read/write。
6. **权限分层单一来源**：`src/shared/permissions.ts`，**禁止**在任何一侧再抄第二份表。
7. **凭据测试值一律 `[REDACTED]`**。
8. **`com.warren.accounts` 明文存储是明确产品例外**：账号、密码、备注明文写进插件自身独立 `data.db`（不接 Vault），界面必须持续显示警告；**禁止扩散到 Vault、代理凭据或其他插件**。**agent 通道（`caller !== 'ui'`）永不返回明文**：`list`/`get` 只给 `hasPassword` + 打码用户名，登录走 `fill`（值仅在主进程内进页面），`reveal` 仅对插件 UI（`caller='ui'`）开放，`export` 需显式 `{"confirm":"plaintext"}` 供人工备份。

---

## 已知问题与排查

1. **命令输出全是 `undefined`**：`bin/formatters.mjs` 的 `print(value, asJson, format)` 必须显式传 `format`；新增返回数组的命令时同时写 `formatXxxLine`。
2. **权限表重复**：统一直接引入 `src/shared/permissions.ts`，禁二次拷贝。
3. **CDP `Document needs to be requested first`**：`DOM.pushNodesByBackendIdsToFrontend` 前必先调 `DOM.getDocument`。
4. **重启未生效假象**：`pkill` 后新实例常因 Vite 5173 端口被占静默退出。固定清理步骤（别省）：

```bash
pkill -f "electron-forge start"; pkill -f "node_modules/electron/dist"; sleep 3
lsof -ti :5173 | xargs kill -9
rm -f ~/.warren/runtime/envd.sock ~/.warren/runtime/runtime.json
pgrep -f 'electron-forge start' | wc -l    # 必须是 0 再启动
```

5. **主进程单跑 `vite build` 报 `Cannot resolve entry module index.html`**：正常现象（入口由 electron-forge 运行时注入）；看 `npm start` 日志 `target built src/main/main.ts`。
6. **遥测 hook 抛错致目标半初始化与 CDP 永久挂住**：`webRequest` 过滤器是 URL 模式不是 glob，必须写 `<all_urls>`（非 `'*'`）；遥测整体包 `try/catch`。
7. **CLI RPC 超时**：默认 60s（`WARREN_TIMEOUT_MS` 可覆盖），返回独立 `TIMEOUT` 错误码。
8. **点击落在视图外或静默失败**：点击前必 `DOM.scrollIntoViewIfNeeded`，且改动作代码**禁止绕过** `src/main/browser/actionability.ts` 的 `runAction` / `checkActionable`（见 `docs/BROWSER-CAPABILITY-PORT-PLAN.md`）。
9. **`backendNodeId` 仅在同一 renderer 内唯一**：跨 CDP 会话查会静默命中无关元素；跨源 iframe 必须用 `Target.setAutoAttach`，禁 `Target.getTargets` 扫全浏览器。
10. **`warren-plugin://` 注册时机**：`protocol.handle()` 必须在建首个窗口前注册，否则请求到不了处理器且主进程无日志；`registerSchemesAsPrivileged` 须带 `corsEnabled: true`，响应带 `access-control-allow-origin`。
11. **防被控页察觉注入**：CSS / XPath 解析一律跑隔离世界（`Page.createIsolatedWorld`，见 `src/main/browser/controller.ts` 的 `#isolatedContext`），禁向被控页写全局变量或 `data-*` 标记。

---

## 修改后校验（分层无头默认）

```bash
npm run check:changed                    # 日常默认：lint + format:check + typecheck + 改动定向无头测试
npm run test:changed                     # 仅跑与 git diff 关联的无头单测与 UI 测试
npm run test:ui                          # 仅跑无头 React UI 套件（tests/ui/）
node --test tests/<相关文件>.test.ts     # 精确单文件无头验证
node ./scripts/check-doc-contracts.mjs   # 文档与源码契约防漂移校验
npm run check                            # 重大/跨多域变更：全量无头门禁 + 渲染层构建
```

- 依赖规范见 `docs/DEPENDENCY-POLICY.md`；CI 对应 `.github/workflows/ci.yml` 的 `static-gates`（`package-macos` 产出 `.dmg` / `.zip`）。
- 全量真机回归 `scripts/regress/run-all.sh` 默认拒绝运行，仅大改造或发版前本地手动 `bash scripts/regress/run-all.sh --allow-full`。
- **`oxlint` 规则**（`.oxlintrc.json`，钉死版本因 `typescript-eslint` 拒绝 TS 7.0.2）：`react` / `jsx-a11y` 已开；仅 `label-has-associated-control` 关闭，`prefer-tag-over-role` 用行内豁免，`react/set-state-in-effect` 为 `error`。新增 ignore / 豁免须写明理由。
- **`prettier` 规则**（`printWidth: 120`、单引号）：`.prettierignore` 排除上游镜像路径、`fixtures/`、`docs/`、`*.md`。

### 真机探针（仅主进程窗口 / 原生视图 / 排版改动按需使用）

- 启动：`npm start`（先按第 4 条清理）与 `node scripts/serve-fixture.mjs 8899`（另开终端）。
- 挂载探针：`node bin/warren.mjs call debug.layout`（判据看 `viewVisible: true` 且 `viewport` 非默认 `0,0,800,600`）。
- 界面验证优先 `node bin/warren.mjs call debug.rendererEval '{"script":"..."}'` 查 DOM：查 base-ui 菜单只认带 `data-open` 的 popup（关闭后仍留 DOM）；`ResizableHandle` 无法用合成拖拽事件模拟，改用聚焦后 `ArrowLeft`/`ArrowRight`。
- 视觉模型不可用时退回 `debug.focusWindow` + `screencapture` 像素统计（默认暗色外框 `--bg-frame: #111113`、主画布 `--bg-canvas: #19191b`）。

---

## 项目变更记录与历史文档

- 涉及目录/别名、RPC/CLI、数据模型、硬约束或运行方式变更，必须同步 `docs/HANDOFF.md` 的「当前状态」。
- 会话交接与接手起点见 `docs/HANDOFF.md`；完整文档阅读顺序与历史波次/方案索引统一见 `docs/README.md`。
- 本文件字节数须保持 `<= 20,000` bytes（远离宿主 24KB 截断线），由 `scripts/check-doc-contracts.mjs` 与 `tests/doc-contracts.test.ts` 自动守门。
