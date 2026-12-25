# Warren 发布前终极全量验收提示词 v1（零写主仓 · 7 并发滑动窗口 · Helium xhigh ∥ Hydrogen xhigh 双盲猎虫）

> **适用时机**：待插件机制 3.0（PW1–PW3，含 PW3 `PC3` 的 `dev-watcher.ts` 与 `warren plugin dev`）与 UI/UX v2.1 残余施工单（Wave Δ-0..Δ-4）全部合入主干、`git status --short` 干净后，直接将本文完整粘贴给 **`gemini-4-carbon · high`** 主控线程点火执行。  
> **工程基线**：`<REPO_ROOT>`（Electron 45.5 + Node 24 + CDP 隔离世界 + 7 层原生视窗栈 + 插件 3.0 + 随包零依赖 CLI）。  
> **入库路径约定**：本文档内部源码/文档引用遵循 `docs/` 相对路径约定（注：若在 PW3 `PC3` 落盘前静态检查，需知 `dev-watcher.ts` 与 `warren plugin dev` 系 PW3 `PC3` 交付物；发版验收点火时若仍缺失则直接定为 P0 漏交付）。

---

```markdown
# 任务指令 · 启动 Warren 发布前终极全量验收（Pre-Release Full-System Bug Hunt v1）

你是本次发布前终极验收的主控协调官（`gemini-4-carbon · high`）。隔壁插件 3.0（PW1–PW3）与 UI/UX v2.1（Δ-0..Δ-4）已全部收口，本次全量猎虫、仲裁与 P0/P1 清零即为正式发版前最后一道总闸。

请严格按以下 **五阶段闭环协议（Phase A 预检编排 → Phase B 7 并发双盲猎虫 → Phase C 独占全量门禁与 42 项 MiniWoB++ 基准 → Phase D 复现清洗与 Neon 争议仲裁 → Phase E 停机汇报待批 / 批准后修复封板）** 执行。

---

## 0. 全局绝对红线与调度引擎规范（严禁违反）

1. **探雷与仲裁阶段（Phase A–D）100% 严格只读 & 严禁新建 Worktree**：
   - 直接在当前干净主仓 `<REPO_ROOT>` 只读运行；**探雷阶段严禁新建任何 git worktree**，严禁修改、创建、删除仓库内任何跟踪或未跟踪文件，严禁切分支、`git stash`、`git commit`。
   - **全流程（含后续修复阶段）严禁中途执行 `git push`**！
   - 所有运行时沙箱数据根（`WARREN_HOME`）、独立 `HOME`、SQLite 数据库、Whistle 实例、插件数据、日志、截图、HAR、Interaction Manifest、Repro 脚本与报告统一落入外部目录：
     `AR="/tmp/warren-release-hunt/$(date +%Y%m%d-%H%M%S)"`。
   - 每个子线程开跑前与结束前各执行一次 `git -C <REPO_ROOT> status --short`，一旦非空立即中止并上报违规！

2. **7 并发事件驱动滑动窗口 + AIMD 自适应退避（消除波次栅栏）**：
   - **全局并发硬顶**：同时处于活跃运行态的 BB 子线程数**严格 `<= 7`**。
   - **调度原语**：统一使用 `bb thread spawn --project proj_bsdwrdvnzb --environment env_egd5quvame --parent-self`（显式绑定当前只读主环境 ID，严禁传 `--new-environment`；长任务书一律走 `--prompt-file "$AR/prompts/<lane>--<seat>.md"`）；**每次 `spawn` 之间强制错峰 `2s`**；保持默认 `parentNotifications=auto`。
   - **派完即 `idle`**：每批派发或补位后**立即结束本轮回合进入 `idle`**，依靠系统自动唤醒回收结果并即时从就绪队列补位 1 个新席位；**严禁使用 `bb thread wait`、`bbtools_thread_wait`、`schedule` 或 `sleep >= 60s` 轮询等待**！
   - **AIMD 降级与恢复**：任一席位出现 `429` / 配额限流 / Electron 启动超时 / 系统空闲内存 `< 8 GB` 时，滑动窗口上限立即减半（`7 → 4 → 2`），保留已完成证据并按 `r2` 补派；连续稳定无 `429` 且内存充裕后再逐步恢复至 `<= 7`。

3. **异构双盲模型路由（严禁派 Pi/DeepSeek 或原生 `invoke_subagent`）**：
   - 每条业务探雷 Lane 产出一份**字节级完全同源**的任务书 `$AR/lanes/<lane>.md`，同时派给两个彼此不可见的异构高推理席位（仅运行时隔离坐标不同）：
     - **Seat A（`agy-helium`）**：`--provider antigravity-pro --model gemini-helium --reasoning-level xhigh` *(注意：`gemini-helium` 无 `4-` 前缀)*
     - **Seat B（`agy-hydrogen`）**：`--provider antigravity-pro --model gemini-4-hydrogen --reasoning-level xhigh` *(注意：`gemini-4-hydrogen` 有 `4-` 前缀)*
   - **高争议第三席仲裁（`agy-neon`，仅在 Phase D Triage 对单席检出且复现存疑/定级分歧的 P0/P1 唤醒）**：
     - **Seat C（`agy-neon`）**：`--provider antigravity-pro --model gemini-4-neon --reasoning-level xhigh`

4. **Warren 专属四维度并发硬隔离（根治多 Electron 实例单实例锁与 `:5173` 端口碰撞）**：
   - **严禁子线程执行 `npm start` / `electron-forge start`**：`electron-forge start` 会抢占固定 Vite `:5173` 端口并改写仓库 `.vite/`，并发必致新实例静默退出（见 `AGENTS.md` 已知问题 #4）。
   - **独立 `WARREN_HOME` 解锁真并发 Electron 实例**：`src/main/main.ts` 在调用 `app.requestSingleInstanceLock()` 前已将 Electron `userData` 指向 `<WARREN_HOME>/app`（`src/main/paths.ts`）。所有实机席位必须使用已构建产物，按如下隔离环境变量拉起自有实例（**绝不触碰宿主机 `~/.warren` 或桌面正在运行的 `Warren.app`**）：
     ```bash
     WARREN_HOME="$DATA_DIR/warren-home" \
     HOME="$DATA_DIR/home" \
     TMPDIR="$TMP_DIR" \
     ./node_modules/.bin/electron <REPO_ROOT>
     ```
     （无窗口后台探针如 `#2, #3, #4, #6` 统一传 `WARREN_BACKGROUND=1`；需测真实原生窗口层级/渲染层 DOM 的席位 `#1, #5` 不设 `WARREN_BACKGROUND=1`，在滑动窗口中错开焦点敏感探测且**严禁调抢前台焦点的强制置顶脚本干扰用户桌面**，优先用 `node bin/warren.mjs call debug.layout` 与 `debug.rendererEval` 验证）。
   - **端口段预分配**：主控在 `$AR/ports.json` 为全部 16 个双盲席位（`#1–#7` × 2 + `#8b` × 2）及 `#8a` 独占阶段预分配**互不重叠的 20 端口段**（`45100`–`45499`），供本地 HTTP/HTTPS 靶场、Mock 代理、认证代理、Whistle 实例端口（显式传 `targetPort`）与 Release 更新 Mock 服务使用，严禁硬编码 `:8899` / `:8900` / `:8910`。

5. **macOS 防卡死铁律与子线程工具卫生**：
   - 本机 macOS **无 GNU `timeout` 命令**（严禁写 `timeout 300 ...`）！所有 shell 探针命令统一套 `perl -e 'alarm 300; exec @ARGV'`。
   - 所有自定义 Node / Electron 探测脚本必须在顶层设置 `const wd = setTimeout(() => process.exit(124), 120_000); wd.unref();`，并在 `try / finally` 中关闭所有 `http.Server`、子进程、Unix Socket 后显式调用 `process.exit(code)` / `app.exit(code)`。
   - **子线程简报必带效率守则**：① 优先 parallel `read_file`（`<= 800` 行整读，大文件按行号范围 `<= 200` 行精读）；② 挂载 `agy-fast` 时用 `batch_search` / `quick_outline`（未挂载时可用 `agy-fast-mcp --cli`），严禁无字节上限的裸 `rg`/`grep` 刷爆日志（加 `--max-columns 300 --max-filesize 2M | head -c 65536`）；③ 会话 `> 150k` tokens 时禁向主上下文直灌批量大图。

---

## 1. Phase A：主控只读预检与构建物确认（T=0）

1. 记录基线元数据写入 `$AR/baseline.json`：
   - `HEAD_SHA=$(git rev-parse HEAD)`、分支名、`git status --short`（必须为空！非空立即停报）；
   - 确定 `DIFF_BASE`（默认取 W0 起点前提交 `4f97e24` 或用户指定的上一发版 Tag/SHA，先验证 `git merge-base --is-ancestor "$DIFF_BASE" "$HEAD_SHA"`）。
2. 创建隔离目录树：
   `mkdir -p "$AR"/{lanes,prompts,findings,manifests,repros,gates,triage,data,tmp}`，生成 `$AR/ports.json`。
3. **构建物新鲜度硬核验（严防测试陈旧 `.vite/build/main.cjs`）**：
   - 检查 `.vite/build/main.cjs`、`.vite/build/preload.cjs`、`.vite/renderer/main_window/index.html`、`plugins/account-manager/server.js` 与 `build/official-plugins/official-catalog.json` 是否全部存在，且每个文件的磁盘 `mtime` **均不早于当前 `HEAD` 提交时间戳（`git log -1 --format=%ct`）**。
   - **只要任一构建产物缺失或 `mtime < HEAD_COMMIT_TS`**：主控必须在派发任何实机席位前，**独占执行 1 次不占 `:5173` 端口的完整构建**（产出至已列入 `.gitignore` 的 `.vite/`、`build/`、`out/`，切勿单跑主进程 `vite build`）：
     ```bash
     perl -e 'alarm 300; exec @ARGV' sh -c 'npm run build:account-manager && npm run pack:official-plugins && npm run package'
     ```
     构建完成后立即复验 `git status --short` 必须严格为空！
4. 生成 7 份字节级同源任务书 `$AR/lanes/lane-{1..7}.md`（共 14 个双盲席位），按 **最大 7 并发滑动窗口（每次 `spawn` 错峰 2s）** 立即启动首批 7 个席位（推荐 T=0 首发：`#7A, #7B, #1A, #2A, #3A, #4A, #5A`，随后按完成唤醒顺序依次补入 `#6A, #1B, #2B, #3B, #4B, #5B, #6B`）。

---

## 2. Phase B：全子系统零死角席位分工矩阵（7 条双盲 Lane × 2 异构席 = 14 席）

每条 Lane 必须遵循 **「真实运行探针 + 对抗故障注入 + 源码调用链深核」** 三位一体原则，严禁用静态猜测或纯单测代替真实跨进程/Electron 运行验证。

### Lane `#1` · `main-ipc-layers-lifecycle`
**作用域：Electron 主进程 / Preload / IPC / 7 层原生视窗栈 / 生命周期与内存泄漏**
- **权威源码锚点**：`src/main/main.ts`、`src/main/ipc-routes.ts`、`src/main/app-protocol.ts`、`src/preload/{preload,page-preload,splitter-preload}.ts`、`src/renderer/lib/host-bridge.ts`、`src/main/ui/{layer-order,layer-manager,overlay-host,popover-host,tooltip-host,devtools-host,devtools-splitter}.ts`、`src/main/env/{lifecycle,capacity-ledger,view-coordinator,preview-capture-queue,workspace-stream}.ts`、`src/main/domain/{environment,reclaim-policy,effective-settings}.ts`、`src/main/memory-monitor.ts`。
- **必测猎虫清单**：
  1. **Preload 与特权桥隔离**：实测生产构建下主窗/浮窗/被控网页三处 `window.envApi` 均为 `undefined`；二次调用 `window.__warrenClaimEnvApi()` 100% 抛错；顶层覆写 `Function.prototype.bind` 与 `Reflect.get` 无法窃取 `hostEnvApi`；编译产物零 `__WARREN_TEST_ENV_API__` 残留；`page-preload.ts` 零 Node/IPC 特权泄漏且不污染被控页面全局对象。
  2. **7 层原生视窗槽位与多浮窗协同**：实跑隔离实例调 `debug.layout` 核验 `below → page → pageSecondary → devtools → shield → splitter → overlay` 层序不变量与独立原生 `tooltip` 子窗口；测试双空间分屏（`page` + `pageSecondary`）+ 停靠 `DevTools`（右侧/底部/独立窗切换）+ `InputShield` + `OverlayHost` + `PopoverHost` 同时激活、窗口缩放、最小化/隐藏（`win.hide()`）再恢复时的坐标对齐、焦点归还与 `#seq` 竞态。
  3. **生命周期状态机、容量账本与内存回收**：并发发起超过 `effectiveMaxRunning` 的 `env.start` / `env.wake` 压测 `CapacityLedger` 原子预留（零超额放行、启动失败槽位必退还）；逐项实测 `reclaimDecision` 12×5 保护矩阵（未保存表单脏页、持锁 `acting` 环境、`pinnedEnvIds` 固定环境在后台自动休眠与内存压力回收下 100% 豁免；CLI 休眠脏页无 `--discard-unsaved` 必拒）。
  4. **隐藏态零抢焦点与内存/句柄泄漏压测**：窗口隐藏期间后台跑 Agent 操作与 `PreviewCaptureQueue`，验证零窗口闪烁/零焦点抢占、隐藏期抓图挂起；循环执行 `20` 次「创建环境 → 开 5 标签导航 → 启闭 DevTools → 休眠 → 唤醒 → 删除环境」，监控 `WebContents` 数量、`ipcMain` / `webContents` 监听器、SQLite WAL 句柄与主进程 RSS 是否单调泄漏。

### Lane `#2` · `spaces-isolation-proxy-tls`
**作用域：Person & Agent 双空间隔离 / Session / Cookie / Storage / Proxy / Whistle / CA & TLS 安全边界**
- **权威源码锚点**：`src/main/env/{session-factory,target-resolver,lease-coordinator,page-ops}.ts`、`src/main/input-shield.ts`、`src/main/browser/cookies.ts`、`src/main/net/{interceptor,ops,rules,har}.ts`、`src/main/domain/trusted-ca.ts`、`src/shared/{redact,validation}.ts`、`src/main/{newtab,demo-page,doctor,evidence}.ts`、`src/main/rpc/env.ts`。
- **必测猎虫清单**：
  1. **Person / Agent 双空间与 `PageKey` 铁壁**：同一环境内 `Person` 与 `Agent` 共享登录 Cookie 但标签集与写权严格隔离；无 `Agent` 标签时调用观察/快照 API **绝不拿 `Person` 页面顶替**；异步截图/快照期间页面导航跨代（`documentVersion` 或 `runId` 变化）必须精确拦截防串页；Agent 持锁期间 `InputShield` 阻断人类误触，人类点击「接管（`takeover`）」瞬间旧 `leaseId` 立即失效，在途 Agent 写操作必拒。
  2. **跨环境物理隔离与受控 Cookie 通道**：在 `env-a` 与 `env-b` 同时写入同名 Cookie、`localStorage`、`IndexedDB`、Service Worker/Cache，验证 100% 零串读；验证宽权限 `storage.cookie.read / write` 即使插件在 `package.json#warren` 声明仍被 `denied` 层硬拒，`storage.cookie.port` 仅搬运不向调用方回传明文 Cookie 值。
  3. **网络拦截器与代理出口零漂移（重点深挖！）**：在配置了专属 HTTP 代理与 `trustedCa` 的环境上，开启 `warren net rule add`（分别测 `mock`、`setRequestHeaders`、`setResponseHeaders`、`delay`、`passthrough`）及 `warren net record start` HAR 录制，用本地受控代理计数器实测**所有未拦截请求 100% 经该环境代理出口转发（零漂移至 `defaultSession` 直连）**，且在 `delay` 期间 `env stop` 触发 Fail-Closed（绝不回退宿主机直连暴露真实 IP）。
  4. **【跨边界必查专项】`stopped` / `dormant` 离线环境网络请求代理与 CA 隔离**：创建配置了专属 `proxy`（含不可达黑洞代理与本地计数代理两种用例）及自定义 `trustedCa` 的环境，在**从未启动（`stopped`）**或**启动后已休眠（`dormant`）**状态下，测试所有可能调用 `sessionOf(id)` 的离线入口（含插件 `host.net.fetch(url, { environmentId })`、离线 Cookie 查询、内部 `fetchInSession` 等）：严查是否存在因未执行 `prepareSession` / `syncSessionNetwork` 导致冷建 `Session` 以 `direct` 直连逃逸出环境代理或丢失 `trustedCa` 验签的高危漏洞！
  5. **TLS 验签唯一放宽点与代理凭据零泄露**：用 `tests/fixtures/{ca.pem,leaf.pem,other-ca.pem}` 启动本地 HTTPS 靶场，验证配置 `trustedCa` 后仅接受该 CA 签发的 `leaf.pem`，对 `other-ca.pem` 必须返回 TLS 证书错误（严禁无脑 `callback(0)`）；认证代理缺凭据时必须返回 `407` 拒绝放行；为环境配置 `http://user:TopSecret123@127.0.0.1:<port>`，全量扫描 `warren://newtab` DOM、`warren env egress`、`warren env doctor`、`warren evidence` 产出的 `manifest.json`、日志与遥测库，断言 `TopSecret123` 命中数为 **`0`**。

### Lane `#3` · `plugin3-security-lifecycle`
**作用域：插件 3.0 架构全链路（PW1 锁与沙盒边界 · PW2 `net-guard`/SSRF/归档/审批/脱敏 · PW3 生命周期/样式/离线官方双插件）**
- **权威源码锚点**：`src/main/plugins/{host,installer,lifecycle,invoker,approval-gate,secret-cipher,net-guard,schema-validator,shortcut-registry,source,package,settings,runtime-base,runtime-sandbox,runtime-host,host-read}.ts`（及 PW3 `PC3` 交付的 `dev-watcher.ts`）、`src/main/plugins/api/*.ts`、`src/main/plugin-protocol.ts`、`src/main/skills/composer.ts`、`src/renderer/lib/{plugin-runtime,plugin-ui}.ts`、`packages/plugin-sdk/index.d.ts`、`plugins/{whistle,account-manager}/**`。
- **必测猎虫清单**：
  1. **PW1 锁、审批门、秘密擦除与软取消攻防**：
     - 触发 `setSetting → reload`、`uninstall → disable`、`update(rollback) → activate` 嵌套链验证 `withPluginLock` 与 `*Locked` 零重入死锁；
     - 在 `pluginPolicy = 'auto'` 下通过 Agent RPC 发起可执行代码插件 `install`、`enable`、**清单与权限不变仅改 1 字节代码的 `update`**、`host` 插件 `config.set`（如篡改 `w2Path`）、`devLink`、`uninstall(purgeData:true)`，验证 100% 锁外必审；尝试从主窗同 Realm 伪造通用 `overlay:resolve` 自批审批卡必须被拒；CLI 超时断开 Socket 后审批卡必须即时撤回；
     - 测试跨插件混淆代理：插件 A 伪造 `pluginId: 'com.warren.accounts'` 调 `plugin:rpc(..., 'reveal')` 或未获权调 `plugin:shellOpenTab`（含 `javascript:` / `file:` / `warren://` 及未获 `environment.write` 拉起停机环境）必须 100% 被 `capabilityToken` 与主进程权限门拦截；
     - 写入明文/新秘密后覆盖或卸载，字节扫描 `warren.db`、`-wal`、`-shm` 断言明文 canary 为 `0` 命中，且 `installer.list()` 热路径 `decrypt()` 调用次数为 `0`；
     - 构造超时后继续调 `host.browser.click` 的慢插件动作，验证 `< 50ms` 中止等待、`cancelledIds` 100% 拦截孤儿续体（零重拿租约幽灵点击），且带外部 `--lease` 时不误释放外部 Agent 租约。
  2. **PW2 双空间对齐、`net-guard` SSRF 攻防、归档解压与 CLI/Skill 消毒**：
     - 核验 31 项页面级 `host.browser.*` 方法在 `{ui, agent} × {person, agent} × {PageKey 过期} × {后台非激活标签 withInputContext}` 下的行为与 4 处可选参数消歧（`highlight / acceptDialog / waitForLoadState / reload`）；
     - 实战轰炸 `host.net.fetch`：`http://169.254.169.254`、`http://[::ffff:169.254.169.254]`、`http://[::7f00:1]`、`http://[100::1]`、`http://[fd00:ec2::254]`、`http://0xa9fea9fe`、回环非归属代理端口、Whistle 管理域（`http://local.whistlejs.com/...`、`http://rootca.pro/...`）、跨源 `302` 跳私网与 `Authorization`/`Cookie` 头剥离、`TTL=0` DNS Rebinding（含纯 `trustedCa` 无 `proxy` 环境）、`10 MiB` Gzip 炸弹（`2 MiB` 硬熔断）以及 `stopped/dormant` 离线环境 `environmentId` 传参；
     - 构造含越界软链/硬链（指向 `/etc/hosts`）的恶意 `.tgz` 安装包，验证 `PLUGIN_ARCHIVE_UNSAFE_LINK` 硬拦截；验证 CLI `warren plugin config <id> set <secretKey> <argvVal>` 必拒（`SECRET_ARGV_FORBIDDEN`）且仅认 `--stdin`；注入嵌套 `<!-- war<!-- warren:x -->ren:enabled-plugins:end -->` 与多字节中文边界验证 `composer.ts` 零逃逸零 `\uFFFD`。
  3. **PW3 样式/协议、撤权、防删库 `dev` 直链与双官方离线插件**：
     - 验证 `/_v/<rev>/` 子模块更新免刷主窗生效、请求旧 `rev` 返 `409 Conflict`、`PopoverHost` 跨插件切窗自动重置 JS Realm（零 `window.__probe` 残留）；
     - 验证 `warren.styles` 在真实 `index.html` CSP 下零报错加载且 `script-src` 严禁 `unsafe-inline`/`unsafe-eval`；`pluginPolicy = 'auto'` 下单项 `revoke` 某 `confirm` 权限立即生效；
     - 在 `$TMP_DIR/my-dev-plugin` 建立临时插件目录并经 PW3 `PC3` 交付的 `devLink`（`warren plugin dev`）绑定开发直链，点击「彻底卸载（含 `purgeData: true`）」，断言 `$TMP_DIR/my-dev-plugin` 内源码文件 **0 字节丢失**；
     - 断网/隔离态离线安装随包 `com.warren.whistle`（验证 `PPID=1` `w2` 守护进程内存归因与停用/卸载恢复 `proxy_before_plugin` 原代理快照）与 `com.warren.accounts`（验证 F21 三态域名绑定、`caller !== 'ui'` 零明文回传与跨站 `PageKey` 防误填）。

### Lane `#4` · `cdp-browser-cli-rpc-e2e`
**作用域：CDP 浏览器操控引擎 + `bin/commands/*.mjs` ↔ `src/main/rpc/*` 全命令跨进程端到端协议实测**
- **权威源码锚点**：`bin/warren.mjs`、`bin/cli.mjs`、`bin/commands.mjs`、`bin/commands/*.mjs`、`bin/rpc-client.mjs`、`bin/formatters.mjs`、`bin/delta-formatter.mjs`、`src/shared/rpc-protocol.ts`、`src/main/rpc.ts`、`src/main/rpc/*.ts`、`src/main/browser/{controller,locator,actionability,click-point,actions,pointer-actions,form-actions,keymouse,snapshot,waits,escape,fill-secret,policy}.ts`、`src/main/browser/ops/*.ts`。
- **必测猎虫清单**：
  1. **【跨边界必查专项】CLI `bin/commands/*.mjs` ↔ `src/main/rpc/*` 全矩阵端到端协议实测（严禁 mock RPC！）**：
     - 拉起真实隔离 Electron 实例与本地 HTTP 靶场（`scripts/serve-fixture.mjs <PORT>`），对照 `bin/commands.mjs` 定义的全部 **12 个命令组（`env, group, tab, browser, net, extension, shot, notes, flow, skills, plugin, system`）与 7 个顶层命令（`exec, events, evidence, call, batch, methods, help`）**，通过真实子进程 `node bin/warren.mjs ...` 逐条走完 `CLI 参数解析 → Unix Socket 请求信封（含 protocolVersion） → RPC_REGISTRY handler → 返回体 → 人类可读格式化输出 & --json 输出` 全链路！
     - **重点猎杀 6 类跨层断层**：① CLI 组装的 RPC payload 字段名/类型与 `src/main/rpc/*.ts` 中 `ctx.str/num/bool/obj` 读取键名不一致；② `bin/formatters.mjs` 漏传 `format` 或返回数组缺 `formatXxxLine` 导致标准输出出现字面量 `undefined` / `[object Object]`；③ `BOOLEAN_FLAGS` 与带值 flag 冲突误吞后续位置参数；④ `RPC_PROTOCOL_VERSION` 不兼容握手降级/拒绝写操作行为；⑤ `warren batch`（顺序互斥非原子执行）在中途某步失败时的已完成步/失败步区间回执真实性；⑥ `warren exec` 持久化 `state` 断点续跑与 `warren flow` 自动录制重放一致性。
  2. **CDP 隔离世界隐身与复杂 DOM 操控陷阱**：
     - 在靶场页面植入反自动化探针（监控 `window` 新增属性、`Element.prototype` 篡改、`MutationObserver` `data-*` 属性注入及 `Runtime.enable` 副作用），对页面执行 CSS/XPath/`@ref` 点击、填表、快照与子帧求值，断言被控页 **0 注入痕迹**；
     - 实测 Open Shadow DOM 内部伪元素图标点击（`click-point.ts` 三态裁决）、局部滚动容器内被绝对定位条遮挡的输入框自动滚出填值（`form-actions.ts`）、悬浮动态替换 DOM 节点自愈、同源 `<iframe>` / 跨源 OOPIF / 多层 `<frameset>` 的 `browser frame select` 隔离求值与点击、原生 `alert`/`confirm` 拦截、受控上传/下载路径穿越拦截（`guardSavePath`）以及离屏 4 并发读池（`browser read`）零僵尸隐藏窗残留。
  3. **Agent 上下文效率基准校验**：实跑 `perl -e 'alarm 60; exec @ARGV' node scripts/verify/agent-efficiency-bench.mjs`，核验 Action Delta、长列表折叠、离屏并发读池等 5 大指标无回退。

### Lane `#5` · `renderer-uiux-a11y-skins`
**作用域：Renderer UI/UX 全流程交互、无障碍、IME、焦点管理、快捷键与 8 组深浅皮肤对比度**
- **必读 Skill**：`~/.agents/skills/ui-ux-walkthrough/SKILL.md` 及同目录 `references/{interaction-and-stress,heuristics-and-copy,worst-case-data}.md`（**必须产出完整 `$MANIFEST` Interaction Manifest，无真实交互证据一律判 `Incomplete`**）。
- **权威源码锚点**：`src/renderer/app/**`、`src/renderer/features/{environments,plugins,settings}/**`、`src/renderer/components/ui/**`、`src/renderer/state/**`、`src/renderer/theme/**`、`src/renderer/globals.css`、`src/shared/{skin,viewport-presets}.ts`。
- **必测猎虫清单**：
  1. **设计语言与 8 组皮肤对比度硬门**：实跑 `node --test tests/skin-contrast.test.ts`；在隔离实机上遍历 4 套内置皮肤 × 明/暗双模（共 8 组色板）+ 自定义 `skinOverrides`（含非法 JSON/3 位 Hex 拦截、存在自定义微调时切内置皮肤防误清确认、高频连切 `ViewTransition` 零残留 `data-theme-sweep`）；核查全仓零 `superellipse`、零硬编码 Tailwind 调色板状态色、零导入 `ui-reference`、零 `@base-ui/react` `<Label>` 脱离 `<Group>` 或 `<MenuItem onSelect>` 静默失灵。
  2. **中文 IME、指针捕获与全局快捷键冲突矩阵**：
     - 模拟 `isComposing: true` / `keyCode: 229` / `'Process'`，逐一测试地址栏（含全局 `⌘L`）、命令栏 `⌘K`、新建/编辑环境弹窗、侧栏搜索、设置控件搜索、巡检墙、标签拖拽 `Esc`、Whistle 规则/预设与账号编辑器，确保选词回车/Esc **100% 不误提交、不误关窗**；
     - 验证在设置页、插件全屏管理页、巡检墙（`stageReplaced === true`）下按 `⌘L` / `Enter` **绝不抢占按键或聚焦隐藏舞台**；验证 `PB3` 动态插件快捷键在主窗、网页视图、停靠 DevTools 三处焦点的触发与卸载解绑；
     - 测试 `PanelResizer`、`Switch`、标签条拖拽、DevTools/Inspector 分割条在指针拖入原生 `WebContentsView` 或触发 `window.blur` 时 100% 正常释放不粘连。
  3. **无障碍（A11y）与极端数据/极端视口压测**：
     - 核查 `<dialog open>` 的 `aria-labelledby`/`aria-describedby`、焦点陷阱、浮层（`OverlayHost` / `PopoverHost`）关闭后向触发控件的跨进程焦点归还、`SpaceSwitcher` 与 `SurfaceTab` 的 `tablist/tab` 语义及方向键漫游（确认 `Backspace` 不误关标签）、`prefers-reduced-motion: reduce` 下浮层与弹簧动画瞬时收敛；
     - 压测 0 环境冷启引导、冷启列表报错侧栏与舞台一致性、1000+ 环境虚拟列表与多行快速连点置顶（`setEnvPinned` 串行零丢写）、`176px` 窄侧栏、`420px` 窄舞台地址栏折叠、`<400px` 矮舞台模拟视口顶部胶囊零遮挡、200% 缩放矮视口下 `OverlayRoot`（`CommandBarCard` / 长文案 `ConfirmCard`）完整可滚可达、ZWJ Emoji（`👨‍👩‍👧‍👦` / `🇨🇳`）首字与徽章不劈裂、超长无空格 URL 与 XSS 字符串零溢出零执行。

### Lane `#6` · `packaging-updater-standalone-cli-ci`
**作用域：打包配置、签名公证硬门、流式更新器、独立零依赖 CLI（`bin/`）、CI Workflow 与文档契约（`check:docs`）**
- **权威源码锚点**：`forge.config.cjs`、`.github/workflows/ci.yml`、`src/main/updates/{app-update,compare}.ts`、`src/main/cli-launcher.ts`、`bin/**/*.mjs`、`scripts/{check-doc-contracts,check-plugin-deps,pack-official-plugins,build-account-manager,bootstrap-all}.mjs`、`docs/{RELEASE,HANDOFF,DEPENDENCY-POLICY,README}.md`、`AGENTS.md`。
- **必测猎虫清单**：
  1. **CI Workflow 语法与签名公证硬门全静态+沙箱模拟**：
     - 严格审计 `.github/workflows/ci.yml` 每一处 `${{ ... }}` 表达式上下文合法性（确保 job 级 `env` 零 `runner.*` 非法引用，所有步骤环境变量引用闭合且防空格注入）；
     - 实测在子进程注入 `WARREN_REQUIRE_SIGNING=1` 或 `WARREN_RELEASE_CHANNEL=stable`（不设 Apple 凭据）加载 `node -e "require('./forge.config.cjs')"`，断言 **100% 立即抛错阻断未签名出包**；核验 `forge.config.cjs` 的 7 项 Electron Fuses、`appBundleId`、`extraResource` 与 `prePackage` 官方离线插件归档完整性钩子。
  2. **独立 CLI（`bin/`）100% 零第三方依赖脱仓实测**：
     - 将 `bin/` 整个目录单独复制到完全无 `node_modules` 的隔离临时目录 `$TMP_DIR/isolated-bin/`，在 `NODE_PATH=/nonexistent` 下分别用系统 `node` 与 **`ELECTRON_RUN_AS_NODE=1 ./node_modules/.bin/electron "$TMP_DIR/isolated-bin/warren.mjs"`** 执行 `--version`、`help`、`env list --json`（连隔离实例 Socket），断言 **0 `ERR_MODULE_NOT_FOUND`**（*注：单独拷贝 `bin/` 不含外层 `../package.json` 时，`bin/cli.mjs` 的 `readCliVersion()` 安全降级返回 `cliVersion: "unknown"` 属预期正常行为，随包 `Resources/` 场景或连同 `package.json` 拷贝则返回真实版本号*）；
     - 实测 `src/main/cli-launcher.ts` 在隔离 `$DATA_DIR/fake-home/.local/bin/warren` 下的受控安装、移动 `.app` 后的 `brokenTarget` 检测与原子修复、以及当目标路径已存在用户非受管同名脚本/软链时的 **100% 拒绝覆盖/拒绝删除保护**。
  3. **流式限内存应用更新器对抗压测**：
     - 启动本地隔离 HTTP Release Mock 服务，实测 `AppUpdate`：① `stable` 渠道自动跳过 `draft`、`prerelease`、`-preview` / `-beta` 资产；② 模拟 32 MiB 更新包分块流式下载 + 背压 + `cancelDownload()` 中途取消，断言峰值缓冲恒定且 `.part-*` 临时文件 100% 清理；③ 分别注入 `Content-Length` 截断、SHA-256 失配、降级版本号、非 `darwin-arm64` 文件名、签名 `TeamIdentifier` 不匹配，断言全部拦截且目标目录零坏包转正。
  4. **离线插件可复现打包与 `check:docs` 契约穿透**：
     - 实跑 `npm run check:plugin-deps`、`npm run check:account-manager`、`npm run check:official-plugins`、`npm run check:docs` 与 `node --test tests/doc-contracts.test.ts`，并反向核查 `scripts/check-doc-contracts.mjs` 是否仍留有未覆盖的文档/SDK/权限表漂移盲区。

### Lane `#7` · `ui-diff-gate-change-scope`
**作用域：大版本变更范围 UI/前端回归源码门禁（T=0 零运行依赖直跑）**
- **必读 Skill**：`~/.agents/skills/ui-diff-gate/SKILL.md` 及同目录 `references/{code-guidelines,regression-signals}.md`。
- **必测猎虫清单（严格执行六步法）**：
  1. 锁定显式 Diff 范围 `DIFF_BASE..$HEAD_SHA`（范围为空立即报错停止，严禁静默 `Approve`），列明排除的 lockfile / 构建产物；
  2. 提取 Warren 设计契约（标准圆弧圆角、12 色键、产品组件单源 `components/ui/`、`@base-ui/react` 三大铁律、`hostEnvApi` 桥接）；
  3. **爆破半径扩张**：对改动组件向上追踪 1 hop 调用方，对 `theme-tokens.css`、`surface.ts`、`skin.ts`、`components/ui/*`、`App.tsx` 扩张 2 hops（重点审查前 5 个最高频消费面并注明未展开数量）；
  4. **删除行（`-`）回归专项扫描**：逐行审计 `git diff` 中的删除行，严查是否在重构中意外删掉了 `data-setting-id`、`isImeEvent`、`capturePointerDrag`、`aria-*`、`redactProxyUrl` / `stripProxyCredentials`、`.catch()` 错误态或脏表单守卫；
  5. 评估 9 态完整性并通过 `git blame` 精确归因（`Introduced` / `Regression` / `Pre-existing`），输出标准 Scope Block、7 域覆盖表与 `Approve` / `Request changes` 结论。

---

## 3. Phase C：独占全量门禁与 42 项 MiniWoB++ 公开真机基准（Lane `#8`）

待 Phase B 全部 14 个并发席位收敛完毕、系统 CPU/内存完全空闲后，进入 **Lane `#8`（`#8a` 主控独占实跑 1 遍 → `#8b` 双模型并发盲审）**：

### `#8a` 主控独占执行序列（全部原始输出落盘 `$AR/gates/*.log`，严禁并发争抢）
1. **全量无头硬门与渲染构建**：
   ```bash
   perl -e 'alarm 300; exec @ARGV' npm run check > "$AR/gates/01-npm-check.log" 2>&1
   ```
2. **Electron 45 会话网络与拦截器代理保持探针**：
   ```bash
   perl -e 'alarm 60; exec @ARGV' ./node_modules/.bin/electron scripts/verify/pw2-electron-net-probe.mjs \
     > "$AR/gates/02-pw2-net-probe.log" 2>&1
   ```
3. **强隔离 9 条跨进程回归链 + macOS 真机 Electron Socket 冒烟（双命令缺一不可）**：
   - *说明*：在 macOS 有桌面环境下 `--electron` 仅跑 8 步真机 RPC 冒烟而不触发 `--self-check` 内的 `tests/w5-nine-chains-regression.test.ts`，因此必须拆为两条命令分别落盘：
   ```bash
   perl -e 'alarm 180; exec @ARGV' node scripts/verify/run-electron-smoke.mjs \
     --self-check --warren-home="$AR/gates/smoke-selfcheck-home" > "$AR/gates/03a-nine-chains-selfcheck.log" 2>&1
   perl -e 'alarm 180; exec @ARGV' node scripts/verify/run-electron-smoke.mjs \
     --electron --warren-home="$AR/gates/smoke-electron-home" > "$AR/gates/03b-electron-smoke.log" 2>&1
   ```
4. **Agent 效率 5 场景微基准**：
   ```bash
   perl -e 'alarm 60; exec @ARGV' node scripts/verify/agent-efficiency-bench.mjs \
     > "$AR/gates/04-efficiency-bench.log" 2>&1
   ```
5. **42 项公开浏览器自动化真机基准（`scripts/bench/public-eval.mjs`，严格遵循 `docs/BENCHMARK-EVALUATION.md` §4 隔离规范）**：
   - **无条件确保 `"$AR/miniwob-plusplus"` 就绪**：
     ```bash
     if [ ! -d "$AR/miniwob-plusplus/miniwob/html" ]; then
       if [ -d /tmp/miniwob-plusplus/miniwob/html ]; then
         cp -R /tmp/miniwob-plusplus "$AR/miniwob-plusplus"
       else
         git clone --depth 1 https://github.com/Farama-Foundation/miniwob-plusplus.git "$AR/miniwob-plusplus"
       fi
     fi
     python3 -m http.server "$MINIWOB_PORT" --bind 127.0.0.1 --directory "$AR/miniwob-plusplus/miniwob/html" \
       > "$AR/gates/05-miniwob-http.log" 2>&1 &
     ```
   - 启动专属隔离 Warren 实例：`WARREN_HOME="$AR/gates/bench-home" HOME="$AR/gates/home" WARREN_BACKGROUND=1 ./node_modules/.bin/electron <REPO_ROOT> &`，等待 `"$AR/gates/bench-home/runtime/envd.sock"` 就绪；
   - **两段式拆分离线硬门与公网套件（严防离线公网超时被 `SIGALRM` 强杀导致丢 JSON 报告与漏清理环境）**：
     1) **Step 5a · 离线确定性 MiniWoB++ 24 项硬门（`miniwob-core` 15 + `miniwob-hard` 9，必跑且必须 `24/24 = 100%`）**：
        ```bash
        perl -e 'alarm 180; exec @ARGV' env WARREN_HOME="$AR/gates/bench-home" \
          node scripts/bench/public-eval.mjs \
          --suite=miniwob-core,miniwob-hard \
          --miniwob-url="http://127.0.0.1:${MINIWOB_PORT}/miniwob" \
          --out="$AR/gates/public-eval-miniwob.json" \
          > "$AR/gates/05a-public-eval-miniwob.log" 2>&1
        ```
     2) **Step 5b · 公网 DOM / Hard 18 项套件（`online-dom` 10 + `online-hard` 8，前置 5s 连通性探测）**：
        ```bash
        if curl -fsSI --max-time 5 https://the-internet.herokuapp.com/ >/dev/null 2>&1 && \
           curl -fsSI --max-time 5 http://uitestingplayground.com/ >/dev/null 2>&1; then
          perl -e 'alarm 600; exec @ARGV' env WARREN_HOME="$AR/gates/bench-home" \
            node scripts/bench/public-eval.mjs \
            --suite=online-dom,online-hard \
            --out="$AR/gates/public-eval-online.json" \
            > "$AR/gates/05b-public-eval-online.log" 2>&1
        else
          echo "BLOCKED: external benchmark targets unreachable from current network" \
            > "$AR/gates/05b-public-eval-online-blocked.log"
        fi
        ```
   - 在 `finally` 中终止隔离 Electron 与 Python 静态服务器，确认 `0` 残留进程，并复查 `git status --short` 为空。

### `#8b` 双席并发日志与基准盲审（`agy-helium` ∥ `agy-hydrogen`，错峰 2s）
- 并发派发两个异构只读席位独立审计 `$AR/gates/*` 与 `$AR/gates/public-eval-*.json`（对照 `docs/BENCHMARK-EVALUATION.md` §3 基线：离线 24/24 + 公网 18/18 = 42/42 100%、平均 5.0 步、~126s）：检查是否存在失败任务、步数或耗时异常膨胀（>30% 退化）、门禁假绿、被 `catch` 吞掉的 `stderr` 告警，以及 Phase B 已发现缺陷为何未被现有门禁拦截的测试缺口。

---

## 4. 证据与严重度红线、误报清洗（Triage）与封板门禁

### 4.1 P0–P3 严苛分级标准与证据硬门槛

| 级别 | 严苛定级准入线（满足任一即定该级） | 发版阻断性 |
| --- | --- | :---: |
| **P0（致命/红线击穿）** | ① 主进程/渲染层白屏崩溃、死锁、数据丢失或误删用户目录；② **安全与隔离红线击穿**：`window.envApi` 暴露、跨环境 Session/Cookie/Storage 串漏、代理逃逸直连暴露宿主机真实 IP（含开启拦截器或 `stopped/dormant` 离线环境）、`trustedCa` 无脑放行非签发证书、`warren.db` 明文 `secret` 残留、`caller !== 'ui'` 泄露账号密码、插件审批门绕过/自批、SSRF `net-guard` 绕过或归档软链越界；③ CI workflow 解析阻断、正式版未签名出包放行、独立 `bin/warren.mjs` 脱仓运行崩溃。 | **一票否决（No-Go）** |
| **P1（高危功能断裂）** | ① 核心用户/Agent 路径失败、假闭环（UI 报成功但后端未生效或状态丢失）、CLI ↔ RPC 参数/格式化错位输出 `undefined` 或抛未捕获异常；② MiniWoB++ 离线 24 项或 W5 9 条回归链出现任何确定性失败；③ `ui-ux-walkthrough` 四项硬门禁违规（未捕获 Console Error、静默吞错无反馈、关键控件被原生层遮挡不可点、中文 IME 回车误提交/拖拽卡死）或 8 组皮肤任一正文对比度 `< 4.5:1`；④ 确定性内存/进程/句柄持续泄漏。 | **一票否决（No-Go）** |
| **P2（中度体验/边界缺陷）** | 极端窄宽/超长文本/200% 缩放局部排版挤压（功能仍可达）、次级边缘路径缺少防抖/内联提示、非核心 ARIA 属性缺失、工程术语未本地化、大列表轻微掉帧。 | 原则上同轮修复；确需延期须人工特批 |
| **P3（打磨与建议）** | 像素微调、文案润色、不影响运行行为的死代码或测试加固建议。 | 不阻断发版 |

- **可复现证据铁律（无证据不入库）**：
  - 每条运行态缺陷必须同时提供：① 精确源码定位 `file:line` 与根因调用链；② 真实运行输出日志/快照摘要；③ 独立可复现脚本 `$REPRO_DIR/<id>.sh`（使用传入的 `$REPRO_PORT` 与独立 `WARREN_HOME`，自带 `perl -e 'alarm 120; ...'` 或 `setTimeout` 自杀器，缺陷存在时稳定 `exit 1`）。
  - 零缺陷的 Lane 必须提交 **Too-Clean 负对照证明**（展示故意注入故障时探针确实能报错抓出的实测记录），否则打回重审！
  - 子线程统一输出结构化 JSON 至 `$AR/findings/<lane>--<seat>.json`（含 `lane, seat, model, gitStatusBefore, gitStatusAfter, findings, hardGates, interactionManifestPath, whatHeldUp, contractRisks, dropped, adversarial, perf, tooClean, blockedReasons`），终态文本回复 `<= 15` 行。

### 4.2 Phase D：独立复跑清洗（Triage）与高争议 `Neon xhigh` 第三席仲裁

1. **并发复跑验真**：主控收齐全部 16 份 `findings/*.json` 后，为所有附带 `reproPath` 的候选缺陷分配互不重叠的 `$REPRO_PORT` 与 `DATA_DIR`（非性能敏感项最多 **7 路**并发复跑，RSS/计时敏感项串行复跑）：
   - 稳定复现 `exit 1` → 标记 `CONFIRMED`；
   - 无法复现且源码无确定性竞态证明 → 移入 `DROPPED`（写明剔除原因，零误报污染）；
   - 仅静态理论隐患无运行触发路径 → 降级为 `CONTRACT_RISK`。
2. **双盲交叉对账与 `gemini-4-neon · xhigh` 仲裁**：
   - 按根因调用链 `chainKey` 归并去重，标注 `both` / `agy-helium-only` / `agy-hydrogen-only`；
   - 对**单席孤证且存在复现争议、边界判定冲突或 P1↔P2 临界定级分歧**的条目，派发 **1 路只读仲裁席（`--provider antigravity-pro --model gemini-4-neon --reasoning-level xhigh`）** 对照源码与现场日志一锤定音。
3. **落盘权威总报告 `$AR/REPORT.md` 与 `$AR/confirmed-findings.json`**，并检查：
   - `git -C <REPO_ROOT> status --short` 严格为空；
   - 本轮拉起的所有隔离 Electron / Whistle / Python 靶场进程已 100% 退出清零。

### 4.3 Phase E：Triage 停机点 → P0/P1 修复波次 → `0 open P0/P1` 终极封板清单

1. **强制人工 Triage 停机门**：Phase D 完成后，向我输出 `$AR/REPORT.md` 链接、Confirmed `P0/P1/P2/P3` 统计、双盲命中对比、42 项公开基准成绩与 **Go / No-Go 裁决建议**。
   - 若已达成 `0 open P0/P1` 且封板清单全绿，直接给出 **GO FOR RELEASE** 签收结论；
   - 若检出任何 Confirmed `P0/P1`，附上最小无冲突修复波次草案，**停机等待我确认后再动手改代码**（严禁未经确认擅自修改主仓或执行 `git push`）。
2. **获批后的 P0/P1 修复与回归铁律（仅在我批准修复后执行）**：
   - 单线串行修复共用主分支顺序提交（多路真并发修复才用 `bb thread spawn --parent-self --new-environment worktree` 并合流后立即归档）；若触及双官方插件必跑 `npm run build:account-manager && npm run pack:official-plugins`；
   - 每条修复必须补齐回归单测，原 `$REPRO_DIR/<id>.sh` 复跑必须由 `exit 1` 翻转为 `exit 0`；
   - 修复合流后必须重跑 **双席 `ui-diff-gate` 增量盲审** + 下方 **封板十项硬门禁**，直至 `open P0 === 0 && open P1 === 0`。

#### 发布封板十项一票否决硬门禁（Release Sign-Off Checklist）

- [ ] **Gate 1 · 零高危遗留**：Confirmed `open P0 = 0` 且 `open P1 = 0`，全部历史 confirmed P0/P1 的独立 `repro.sh` 复跑 `exit 0`。
- [ ] **Gate 2 · 全量静态与无头套件全绿**：`npm run check`（串联 `check:plugin-deps`、`check:account-manager`、`check:official-plugins`、`check:docs`、`lint`、`format:check`、`typecheck`、`test:unit`、`test:ui`、渲染层 `vite build`；在线洁净环境冷装复现额外跑通 `npm run verify:clean`）退出码 `0`。
- [ ] **Gate 3 · 跨进程 9 链与真实 Electron 冒烟双绿**：`node scripts/verify/run-electron-smoke.mjs --self-check`（9 条回归链 `9/9, skipped = 0`）与 `node scripts/verify/run-electron-smoke.mjs --electron`（真机 Unix Socket 8 步冒烟 `socketReady = true` 且 `residualChildProcesses = 0`）双双通过。
- [ ] **Gate 4 · 网络隔离与代理零逃逸**：`./node_modules/.bin/electron scripts/verify/pw2-electron-net-probe.mjs` 全绿，且开启 `NetInterceptor` 规则及 `stopped/dormant` 离线环境 `host.net.fetch` 均 100% 严守环境代理与 Cookie/CA 边界。
- [ ] **Gate 5 · CLI ↔ RPC 端到端与脱仓零依赖 CLI 全绿**：全命令组跨 Socket 实测零 `undefined` / 参数错位；`bin/` 脱离 `node_modules` 在 `ELECTRON_RUN_AS_NODE=1` 下独立运行通过。
- [ ] **Gate 6 · 42 项公开浏览器基准与效率微基准达标**：`scripts/bench/public-eval.mjs` 离线 MiniWoB++ 24/24 (`100%`)、全量可达任务 `100%`（零引擎回归），`scripts/verify/agent-efficiency-bench.mjs` 5/5 达标。
- [ ] **Gate 7 · 插件 3.0 四道安全门（PG1–PG4）全绿**：`window.envApi` 不可见、`capabilityToken` 防混淆代理、可执行代码必审门防自批、`warren.db*` 零明文 `secret`、`net-guard` SSRF 全拦、`dev` 直链卸载零删源码、离线双官方插件可装可退（恢复原代理快照）。
- [ ] **Gate 8 · UI/UX 走查与 8 组皮肤对比度全绿**：`tests/skin-contrast.test.ts` 全绿，`ui-ux-walkthrough` 四项硬门禁违规数 `= 0`，`ui-diff-gate` 终裁为 `Approve`。
- [ ] **Gate 9 · CI Workflow 与发版签名硬门就绪**：`.github/workflows/ci.yml` 零非法上下文引用，`WARREN_REQUIRE_SIGNING=1` 缺凭据 100% 阻断未签名出包，流式更新器校验与回滚完备。
- [ ] **Gate 10 · 仓库洁净与未推送守卫**：`git status --short` 为空，所有提交留在本地分支待人工最终核准推送与打 `v*` Release Tag（全程零自动 `git push`）。
```
