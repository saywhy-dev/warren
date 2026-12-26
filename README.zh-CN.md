<div align="center">

<img src="./assets/icon.png" width="84" height="84" alt="Warren" />

<h1>Warren</h1>

<p><strong>面向 AI Agent 的本地隔离浏览器工作台：人与 Agent 共享登录态，分居 Person / Agent 双空间。</strong></p>

<p>每个环境拥有独立 Chromium 存储、代理出口与 CA 信任边界，受单写者租约（Lease）控制。配套零第三方依赖原生 CLI，MIT 协议开源。</p>

<p>
  <a href="https://github.com/saywhy-dev/warren/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/saywhy-dev/warren/actions/workflows/ci.yml/badge.svg" height="20" /></a>
  <img alt="Electron 45.8" src="./assets/badges/electron.svg" height="20" />
  <img alt="Node.js 24+" src="./assets/badges/node.svg" height="20" />
  <img alt="TypeScript 7.1.2" src="./assets/badges/typescript.svg" height="20" />
  <a href="#快速开始"><img alt="Platform: macOS" src="./assets/badges/platform.svg" height="20" /></a>
  <a href="./LICENSE"><img alt="License: MIT" src="./assets/badges/license.svg" height="20" /></a>
</p>

<p>
  <a href="./README.md">English</a>
  &nbsp;·&nbsp;
  <strong>简体中文</strong>
  &nbsp;·&nbsp;
  <a href="#快速开始">快速开始</a>
  &nbsp;·&nbsp;
  <a href="#功能导览">功能导览</a>
  &nbsp;·&nbsp;
  <a href="#cli-与-agent-工作流">CLI</a>
  &nbsp;·&nbsp;
  <a href="#安全隐私与隔离边界">安全</a>
  &nbsp;·&nbsp;
  <a href="#插件体系">插件</a>
  &nbsp;·&nbsp;
  <a href="#架构与质量门禁">架构</a>
  &nbsp;·&nbsp;
  <a href="#仓库结构">结构</a>
  &nbsp;·&nbsp;
  <a href="./docs/README.md">文档</a>
</p>

<br />

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/screenshots/hero-workbench-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="./docs/screenshots/hero-workbench-light.png" />
  <img alt="Warren 主工作台：左侧分组环境树、中间隔离站点控制台、右侧实时无障碍快照检查器" src="./docs/screenshots/hero-workbench-dark.png" width="100%" />
</picture>

<sub><em>主工作台（自动适配 GitHub 深浅色模式）：左侧为分组环境树，中间为独立 Chromium 会话，右侧为实时 62 节点无障碍快照检查器。</em></sub>

</div>

---

## 为什么做 Warren

*warren* 指兔子的地下洞穴网络：整片系统彼此相连，每个洞口各有独立出入口。

常见的浏览器自动化方案往往走两个极端：要么是看不到现场、出错难以接管的无头脚本；要么是围绕指纹伪装搭建的反检测工具。Warren 把真实 Chromium 环境放进同一个桌面工作台，让你把任务交给编程 Agent，看清每一次目标操作，随时接管而不打断自己的标签页。

### 典型工作流

1. **创建隔离环境。** 为项目分配独立的 Chromium `Session`（Cookie、存储、缓存）、代理出口以及可选的环境级 CA 根证书。
2. **双空间分离标签。** 你留在 **Person Space**，Agent 在受单写者租约约束的 **Agent Space** 操作。共享登录态免去重复登录，标签与写权彼此独立。
3. **经原生 CLI 派发任务。** 任意编程 Agent 直接调用 `warren` 命令，无需搭 MCP 服务。省略 `--lease` 时自动按命令取锁并维持托管会话；多步独占任务则显式传递 `--lease`。
4. **随时盯盘、接管与恢复。** 通过原生 WebGL2 护盾看清目标锚框，按非原子 `batch` 步骤回执决定如何续跑，或一键「接管」立刻收回写锁。

---

<a id="快速开始"></a>

## 快速开始

### 1. 安装 macOS 客户端（无需预装 Node.js）

前往 [GitHub Releases](https://github.com/saywhy-dev/warren/releases) 下载 `Warren-<version>-arm64.dmg` 或 `Warren-darwin-arm64-<version>.zip`（Apple Silicon `darwin-arm64`）。

- **正式版签名与公证。** `refs/tags/v*` CI 发版强制执行 Apple Developer ID 签名、Hardened Runtime、公证、DMG 票据装订与 `SHA256SUMS.txt` 校验（缺凭据直接中止发版）。将 `Warren.app` 拖入 `/Applications` 即可直接启动。
- **一键安装随包 `warren` CLI。** 打开 **设置 → Agent 与审批**，一键安装启动器至 `~/.local/bin/warren`。内部通过 `ELECTRON_RUN_AS_NODE=1` 直接运行签名应用内的 `Contents/Resources/bin/warren.mjs`，内置 RPC 协议版本握手与路径变动一键修复。

### 2. 第一条 Agent 闭环（自动租约）

所有写操作都必须显式传入 `<env>`，侧栏选中不会隐式授权。以下示例与 [`docs/examples/quickstart-manifest.json`](./docs/examples/quickstart-manifest.json) 同源，默认使用离线内置页 `warren://newtab`：

```bash
warren env create quickstart --start-url=warren://newtab
warren env start quickstart

# 自动租约：省略 --lease，命令结束即释放写锁并保持无闪烁托管会话
warren browser open quickstart warren://newtab --read
warren browser snapshot quickstart -i

# 任务结束后收尾，撤除护盾
warren env finish quickstart
```

若触发首次人工审批，在 Warren 窗口顶部横幅或巡检墙点击批准（拒绝后命令立即退出）。

<details>
<summary>从源码运行与显式租约（需要 macOS Apple Silicon、Node.js &gt;= 24）</summary>

```bash
git clone https://github.com/saywhy-dev/warren.git && cd warren
npm run bootstrap:all     # 安装主仓与官方插件依赖，构建单文件产物与离线 .tgz 归档
npm start                 # 启动 Electron 主进程与 ~/.warren/runtime/envd.sock
```

在另一个终端中（可选执行 `npm link` 将 `warren` 加入 `PATH`）：

```bash
warren env status
warren env list
warren help
```

多步独占任务可先通过 `warren env acquire --json` 拿 `leaseId`，后续每条写命令（含 `batch` 与 `exec`）均显式传 `--lease="$LEASE_ID"`，避免自锁返回 `ENV_BUSY`：

```bash
LEASE_ID=$(warren env acquire quickstart --json | node -e "process.stdin.toArray().then(c=>console.log(JSON.parse(Buffer.concat(c)).leaseId))")
warren browser open quickstart warren://newtab --lease="$LEASE_ID"
warren batch quickstart --lease="$LEASE_ID" --bail <<'EOF'
snapshot -i
EOF
warren exec quickstart --lease="$LEASE_ID" <<'JS'
const snap = await page.snapshot();
emitResult({ url: snap.url, count: snap.nodes.length });
JS
warren env renew quickstart --lease="$LEASE_ID"
warren env release quickstart --lease="$LEASE_ID"
```

本地打未签名 `-preview` 包前请先停止 `npm start`（两者都会写 `.vite/`），再执行 `WARREN_RELEASE_CHANNEL=preview npm run make`。签名公证与晋升清单见 [`docs/RELEASE.md`](./docs/RELEASE.md)。

</details>

---

<a id="功能导览"></a>

## 功能导览

### 慢流速 WebGL2 原生 AI 护盾

Agent 操控 `Agent Space` 时，Warren 在真实网页上方挂载透明原生 `InputShield` 视图，渲染慢流速 WebGL2 物理光场、渐变 Agent 光标、目标锚框（`@2 Promote Canary`）与底部液态玻璃控制胶囊（步数、计时、接管、结束），不对目标网页注入任何 DOM。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/screenshots/agent-shield-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="./docs/screenshots/agent-shield-light.png" />
  <img alt="Warren WebGL2 原生 AI 护盾在深色与浅色模式下的目标锚框与底部控制胶囊" src="./docs/screenshots/agent-shield-dark.png" width="100%" />
</picture>

### 多环境实时巡检墙（`⌘E`）

按紧急度集中查看所有环境：需人工处理、Agent 任务中、运行中空闲、休眠与停机。缩略图、状态文案、进入与接管动作全部同源绑定 `PageKey`，`Agent Space` 为空时绝不拿 `Person` 标签顶替。

<img alt="Warren 实时巡检墙：按任务状态分层展示活跃 Agent 会话与空闲环境，提供一键接管与休眠" src="./docs/screenshots/fleet-wall.png" width="100%" />

### 底部停靠 DevTools、检查器与模拟视口

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/devtools-bottom-workbench.png"><img src="./docs/screenshots/devtools-bottom-workbench.png" width="100%" alt="底部停靠式 Chrome DevTools、拖拽分栏条与右侧网络请求检查器三区并行" /></a>
      <br />
      <strong>底部 DevTools 与三区并行</strong>
      <br />
      <sub>原生 Chrome DevTools 支持底部拖拽调高，与右侧 360 px 网络检查器共存不遮挡，并实时展示当前环境遥测预算。</sub>
    </td>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/simulated-viewport-mobile.png"><img src="./docs/screenshots/simulated-viewport-mobile.png" width="100%" alt="点阵下沉画布中居中显示的 390×844 移动端模拟视口" /></a>
      <br />
      <strong>居中模拟视口画布</strong>
      <br />
      <sub>预设尺寸（<code>390×844</code>、<code>1280×800</code>、<code>1440×900</code>）在点阵画布居中展示，联动 CDP 等比缩放并支持一键还原。</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/command-palette.png"><img src="./docs/screenshots/command-palette.png" width="100%" alt="浮于网页上方的 ⌘K 全局命令面板" /></a>
      <br />
      <strong>全局命令面板（<code>⌘K</code>）</strong>
      <br />
      <sub>通过 <code>⌘K</code> 或顶栏右上角常驻入口唤起；预热透明 <code>OverlayHost</code> 直接浮于原生网页之上，快速检索环境、分组、设置与插件动作。</sub>
    </td>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/settings-appearance.png"><img src="./docs/screenshots/settings-appearance.png" width="100%" alt="设置中心通用外观与 4 套内置 12 色皮肤" /></a>
      <br />
      <strong>外观与 12 色键皮肤引擎</strong>
      <br />
      <sub>深色、浅色与跟随系统三卡预览，搭配四套纯色板皮肤（纯中性、冷调石墨、暖墨宣纸、极夜纯黑）与 JSON 微调，不改动布局与圆角结构。</sub>
    </td>
  </tr>
</table>

### 实时 PID 内存治理

按 PID 去重统计页面进程、插件进程、壳层浮层与 GPU 占用。休眠释放浏览器进程，保留登录 Cookie / 会话存储与标签网址；唤醒时会重新加载页面，未提交的表单内容与临时 JS 状态可能丢失。后台休眠自动跳过存在未保存编辑风险的标签，CLI 手动休眠需显式传 `--discard-unsaved`。

<img alt="Warren 性能与内存治理面板：按 PID 去重归因与省内存、均衡、高性能三档自动策略" src="./docs/screenshots/settings-memory.png" width="100%" />

### 双内置官方插件实景

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/accounts-od2-approval.png"><img src="./docs/screenshots/accounts-od2-approval.png" width="100%" alt="未绑定域名账号填充触发的 OD-2 八元组审批弹窗与右侧账号管理检查器" /></a>
      <br />
      <strong>账号管理 · OD-2 审批</strong>
      <br />
      <sub>在 <code>com.warren.accounts</code>（<code>0.2.0</code>）中填充未绑定域名（<code>unrestricted</code>）测试账号时，宿主在独立 <code>OverlayHost</code> 强制弹出含完整 Origin、帧 ID、空间、标签与字段明细的审批卡（无视 <code>auto</code> 策略）；右侧检查器统一管理测试账号与实时 TOTP 验证码，绝不向 Agent 返回明文秘密。</sub>
    </td>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/whistle-proxy-workbench.png"><img src="./docs/screenshots/whistle-proxy-workbench.png" width="100%" alt="绑定 127.0.0.1:8900 回环地址的 Whistle 代理工作台与受控 warren-mock 规则组" /></a>
      <br />
      <strong>Whistle 代理 · 抓包与规则</strong>
      <br />
      <sub><code>com.warren.whistle</code>（<code>0.3.2</code>）托管独立 <code>whistle@2.10.16</code> 实例，默认锁定本机回环（<code>127.0.0.1:8900</code>），内置受控 <code>warren-mock</code> / <code>warren-fault</code> / <code>warren-local</code> / <code>warren-patch</code> 规则组、Diff 与 <code>ruleTest</code> 诊断。</sub>
    </td>
  </tr>
</table>

---

<a id="cli-与-agent-工作流"></a>

## CLI 与 Agent 工作流

`warren`（`bin/warren.mjs`）零第三方依赖，经 `~/.warren/runtime/envd.sock` 与桌面主进程通信。网页正文默认净化终端转义符，按 `--max-output`（默认 `12000` 字符，溢出写入 `~/.warren/tmp/`）截断，并支持 `--content-boundaries` 随机 nonce 边界隔离。

| 命令组 | 子命令 | 用途 |
| :--- | :--- | :--- |
| `env` | `list`, `status`, `create`, `start`, `stop`, `hibernate`, `wake`, `remove`, `update`, `select`, `acquire`, `renew`, `release`, `finish`, `takeover`, `egress`, `doctor`, `move`, `reorder`, `clear-cache` | 生命周期、代理/CA 更新、租约、休眠守卫与协议握手 |
| `group` / `tab` | `group`: `list`, `create`, `rename`, `remove`, `collapse` · `tab`: `list`, `new`, `select`, `close`, `reopen` | 侧栏分组与双空间标签管理 |
| `browser` | `open`, `back`, `forward`, `reload`, `snapshot`, `read`, `find`, `get`, `is`, `diff`, `click`, `dblclick`, `fill`, `type`, `press`, `hover`, `focus`, `check`, `uncheck`, `select`, `drag`, `drop`, `scroll`, `scrollintoview`, `upload`, `download`, `wait`, `dialog`, `eval`, `frame`, `pdf`, `set`, `webmcp`, `vitals`, `a11y`, `react`, `info`, `events`, `console`, `network`, `screenshot`, `highlight`, `detect-login` | 隔离世界 CDP 操控、AXTree 快照、诊断与截图/PDF |
| `batch` / `exec` | `batch <env>` (`--bail`, `--no-changes`) · `exec <env>` (`--capabilities`) | 非原子顺序批处理（附逐步区间回执）；受限 `node:vm` 脚本 |
| `net` | `rules`, `rule`, `hits`, `body`, `passthrough`, `record`, `replay` | 环境级 Mock、拦截、重定向与 HAR 录放 |
| `notes` / `flow` | `notes`: `get`, `set`, `append`, `list`, `rm` · `flow`: `steps`, `save`, `run`, `list`, `show`, `rm` | 快照自动注入的域名笔记与只读 GET 复用流 |
| `extension` / `shot` | `extension`: `list`, `add`, `remove` · `shot diff` | 解包扩展管理与像素差分对比 |
| `plugin` / `skills` | `plugin`: `list`, `install`, `create`, `dev`, `doctor`, `pack`, `safe-mode`, `update`, `enable`, `disable`, `uninstall`, `grant`, `revoke`, `reload`, `status`, `logs`, `commands`, `config`, `skill`, `skill-exposure`, `rpc`, `run` · `skills`: `install`, `status`, `refresh`, `plugin` | 插件 3.0 生命周期、体检打包、安全模式与 Skill 同步 |
| `system` / 元命令 | `system`: `memory`, `reclaim` · `events`, `evidence`, `methods`, `call`, `help`, `--skill`, `--version` | 内存归因、浮层回收与在线 RPC 目录查询 |

<details>
<summary>受限 <code>warren exec</code> 与 Skill 同步示例</summary>

`warren exec` 在受限 `node:vm` 上下文中执行，不暴露 `process`、`require`、`fs` 或底层网络句柄：

```bash
warren exec quickstart <<'JS'
await page.goto('warren://newtab');
const snap = await page.snapshot();
emitResult({ url: snap.url, count: snap.nodes.length });
JS
warren exec --capabilities
```

将合成版 Warren 手册（含已启用插件 Skill）同步至本机 Agent 目录：

```bash
warren skills status
warren skills refresh
warren --skill --base-only
```

</details>

---

<a id="安全隐私与隔离边界"></a>

## 安全、隐私与隔离边界

- **跨环境代理与 CA 隔离。** 每个环境使用独立 Chromium `Session`。`trustedCa` 仅在该会话内经 `X509Certificate.verify` 精确校验叶子证书；代理认证缺少凭据时直接拒绝，禁止静默放行。
- **POSIX `namei` 逐段软链守卫。** [`src/main/browser/policy.ts`](./src/main/browser/policy.ts) 不预先调用 `path.normalize()`，而是逐段执行 `lstatSync` / `readlinkSync`，拦截悬空软链逃逸、`..` 穿越与软链环并返回 `PATH_DENIED`。
- **Whistle 全出口脱敏（OD-5）。** [`plugins/whistle/lib/redact.mjs`](./plugins/whistle/lib/redact.mjs) 统一脱敏 URL、Headers、Cookie、Bearer/Basic/JWT、JSON、表单、multipart、GraphQL、SSE、Socket.IO、压缩体、WebSocket 帧、规则与错误文本后再回传 Agent 或导出。
- **默认回环与 LAN SSRF 物理护栏（OD-3）。** Whistle 默认带 `-H 127.0.0.1 --no-prev-options` 启动。开启 `allowLanListen` 须经 `OverlayHost` 审批，随机凭据仅经 `0o600` 配置文件传入（不落 CLI `argv`），并挂载影子规则与 Socket 层拦截（`lan-ssrf-middleware.cjs` / `ip-cidr-guard.cjs`），阻断非回环客户端穿透宿主机回环、云元数据 IMDS 与 Whistle 管理域。
- **OD-2 未限域填充硬门控。** `com.warren.accounts` 中未配置域名的账号标记为 `domainRestriction: 'unrestricted'`，无论 `auto` 还是 `trusted-ui` 均须经宿主 `OverlayHost`（`account.unrestrictedFill`）绑定八元组一次性批票据人工确认；`caller !== 'ui'` 禁止操作 `Person Space` 或跨源豁免。
- **秘密加密与 `plugins.revoked`。** 通用插件 `type: 'secret'` 设置项经 `safeStorage`（`SecretCipher`）加密落盘并配合 `secure_delete` 擦除；CLI 仅接收 `--stdin` 录入（严禁 `argv`），不对 Agent 暴露明文 `reveal` 通道。`plugins.revoked` 中的单项撤权优先级高于全局 `pluginPolicy: 'auto'`。
- **人类专属治理策略。** `controlPolicy` 与环境级 `approval` 仅可通过桌面端 IPC 修改，不对 CLI 或 RPC 开放写入口。
- **四级遥测总预算。** 禁用长驻 `Runtime.enable` / `Network.enable`，控制台与网络遥测走原生 `console-message` 与 `webRequest` 写入 WAL SQLite（`warren.db`）：单次查询默认 `300` 条、单活跃标签每类 `300` 条、单环境跨活跃与历史标签持久总预算 `6,000` 条 / `16 MiB` 文本负载 / `7 天`（任一触顶淘汰最旧记录，单字段 `<= 8 KiB`）。

---

<a id="插件体系"></a>

## 插件体系（3.0，`apiVersion: "4"`）

插件为独立 npm 包，清单位于 `package.json#warren`，类型契约见 [`@warren/plugin-sdk`](./packages/plugin-sdk/index.d.ts)，开发指南见 [`plugins/README.md`](./plugins/README.md)。

- **可强杀双子进程运行时。** `runtime: "sandbox"`（受限 `node:vm`）与 `runtime: "host"`（Node ESM）均运行于独立子进程，默认 `30_000ms` 超时强杀（`WARREN_PLUGIN_TIMEOUT_MS`）。两者都不是 OS 级恶意代码安全沙箱，请仅安装受信任插件。
- **安全模式与启动崩溃熔断。** 支持 `--safe-mode`、`WARREN_SAFE_MODE=1`、`<WARREN_HOME>/safe-mode.json` 与 `warren plugin safe-mode on|off|status`。[`src/main/startup-safety.ts`](./src/main/startup-safety.ts) 在连续两次未就绪启动后通过 `boot-sentinel.json` 自动进入安全模式（不改动 `plugins.enabled`），单插件 10 秒内连续崩溃两次自动熔断停用。
- **APFS CoW 快照与双回滚。** 升级插件前，[`src/main/plugins/installer-snapshot.ts`](./src/main/plugins/installer-snapshot.ts) 对已有库执行 `PRAGMA wal_checkpoint(TRUNCATE)` 并用 `cp -cRp`（回退 `cp -Rp`）快照 `plugin-data/<id>`；若 3 秒健康观察窗内激活失败，先关句柄清 `-wal`/`-shm`，再原子恢复旧代码与旧数据。
- **离线目录、`doctor` 与 `pack`。** [`scripts/pack-official-plugins.mjs`](./scripts/pack-official-plugins.mjs) 为 `com.warren.whistle` 与 `com.warren.accounts` 构建带 SHA-256 的确定性 `.tgz`；纯 Node `bin/lib/tar-pack.mjs` 同时驱动 `warren plugin doctor` 与 `warren plugin pack`。临时解包/克隆目录安装前会剥离 `.npmrc` 与 `.yarnrc*`。

### 三层权限模型

单一真源位于 [`src/shared/permissions.ts`](./src/shared/permissions.ts)（共 `19` 项）：

| 层级 | 权限项 | 策略 |
| :--- | :--- | :--- |
| `granted` (`6`) | `environment.read`, `browser.dom.read`, `browser.screenshot`, `ui.mount`, `storage.write`, `rpc.serve` | 安装即授予 |
| `confirm` (`8`) | `environment.write`, `browser.navigate`, `browser.input`, `vault.fill`, `network.observe`, `network.fetch`, `storage.cookie.port`, `events.subscribe` | 须人工显式授予或批准 |
| `denied` (`5`) | `browser.evaluate`, `storage.cookie.read`, `storage.cookie.write`, `process.spawn`, `filesystem.read` | 永久拒绝，声明亦不生效 |

### 官方与示例插件

| 插件 | ID | 运行时 | 核心能力 |
| :--- | :--- | :--- | :--- |
| **Whistle 代理** | `com.warren.whistle` (`0.3.2`) | `host` | 隔离 `whistle@2.10.16`、`52` 条命令、`7` 处界面；默认回环监听、OD-3 LAN SSRF 护栏、OD-5 全链路脱敏、`quickMock` / `injectFault` / `mapLocal` / `patchTraffic`、重放 Diff 与 cURL/代码片段导出 |
| **账号管理** | `com.warren.accounts` (`0.2.0`) | `sandbox` | `19` 条命令、`5` 处界面；全量 PSL 匹配、`autoLogin`、RFC 6238 TOTP。**明确明文例外**：仅限测试 / 可丢弃开发账号，明文独立存于插件隔离目录 `data.db`。Agent-first 三态域名绑定，`caller !== 'ui'` 永不返回明文密码、TOTP 种子或用户名 |
| **示例插件组** | `com.example.{cookies,hosty}` | `sandbox` / `host` | 演示只搬运不返回 Cookie 值的 `storage.cookie.port` 及 `host` 运行时 |

<img alt="Warren 设置中心插件管理页：零报错加载随包离线官方推荐工具目录（Whistle 代理与账号管理）" src="./docs/screenshots/settings-plugins.png" width="100%" />

<sub><em>设置 → 插件管理页：由 <code>.vite/build/main.cjs</code> 零报错直读随包离线官方目录（<code>com.warren.whistle@0.3.2</code> · <code>3.83 MB</code>、<code>com.warren.accounts@0.2.0</code> · <code>146.1 KB</code>），展示运行时边界警示与「查看影响并安装」零副作用预览入口。</em></sub>

---

<a id="架构与质量门禁"></a>

## 架构与质量门禁

```mermaid
flowchart TB
  subgraph Clients["客户端入口"]
    direction LR
    CLI["Agent CLI（零依赖）<br/>bin/warren.mjs · batch · exec"]
    UI["React 19 桌面壳<br/>两层顶栏 · 检查器 · 设置"]
  end

  CLI -->|"Unix Socket + 0600 Token<br/>~/.warren/runtime/envd.sock"| RPC["RPC_REGISTRY（176 方法）<br/>src/main/rpc/*"]
  UI <-->|"contextBridge IPC<br/>src/preload/preload.ts"| Core
  RPC --> Core

  subgraph Core["Electron 主进程"]
    direction LR
    Env["EnvironmentManager<br/>生命周期 · Session · Lease"]
    CDP["隔离世界 CDP<br/>AXTree · 可操作性 · OOPIF"]
    Store["SQLite WAL + SecretCipher<br/>~/.warren/core/warren.db"]
    Plugins["PluginHost（3.0 / apiVersion 4）<br/>sandbox · host"]
  end

  Core --> Layers["WindowLayerManager（7 层槽位）<br/>below → page → pageSecondary → devtools → shield → splitter → overlay"]
```

- **分层规范（`AGENTS.md`）。** 6 份分层规范文件受 `npm run check:docs` 守门：严格单向 DAG（`src/shared/` ← `{ src/main/domain/ ← src/main/, src/preload/, src/renderer/ }`）、零依赖 `bin/`、纯类型 `packages/plugin-sdk/`、单逻辑文件 `<= 1,000` 行、单函数圈复杂度 `CC <= 35`、零运行期值循环。
- **基线 `fe6aa47` 实测质量指标。**
  - **常驻 Electron E2E：** [`tests/e2e/run-e2e.mjs`](./tests/e2e/run-e2e.mjs) 内置 `5` 条持续套件，覆盖双空间/IME、代理与拦截零逃逸、崩溃恢复/安全模式、插件 3.0 安全与 APFS 回滚、CLI/RPC 矩阵。
  - **双内置插件靶场：** [`tests/e2e/run-builtin-plugins-e2e.mjs`](./tests/e2e/run-builtin-plugins-e2e.mjs) 涵盖 `19` 项真机验收（OD-2/OD-3/OD-5、LAN SSRF 绕过防御、脱敏、看门狗）。
  - **公开浏览器基准（[`docs/BENCHMARK-EVALUATION.md`](./docs/BENCHMARK-EVALUATION.md)）：** MiniWoB++ `24/24`（core `15/15` + hard `9/9`）；含 UITP 与 The Internet 共 `42/42`（注：`window.prompt()` 为 Electron 刻意不实现边界）。
  - **覆盖率棘轮（[`scripts/coverage-baseline.json`](./scripts/coverage-baseline.json)）：** `15` 个目录桶与 `34` 个核心必测文件基线为 `83.76%`（`62,792 / 74,966`，硬底 `83.26%`）。
  - **生产依赖审计：** `npm audit --omit=dev --registry=https://registry.npmjs.org` 实测 `0` 漏洞。

---

<a id="仓库结构"></a>

## 仓库结构

```text
warren/
├── bin/                   零依赖 CLI（warren.mjs、commands/、lib/tar-pack.mjs）
├── src/
│   ├── shared/            跨进程契约（permissions.ts、skin.ts、types/*.ts）
│   ├── main/              Electron 主进程（domain/、env/、ui/、browser/、net/、plugins/、rpc/、updates/、store/）
│   ├── preload/           contextBridge IPC 预加载脚本
│   └── renderer/          React 19 + Vite 8 + Tailwind v4 + base-ui 桌面界面
├── packages/plugin-sdk/   纯类型契约（@warren/plugin-sdk）
├── plugins/               官方与示例插件（whistle、account-manager、example-*）
├── skills/warren/         内置 Agent Skill 模板
├── fixtures/              能力、登录、扩展与插件测试靶场
├── tests/                 Node 单测、Vitest/happy-dom UI 测试与 Electron E2E
├── scripts/               依赖引导、打包、健康度/knip/覆盖率/文档门禁与基准脚本
└── docs/                  交接总表、PRD、设计语言、发布指南与实机截图
```

---

## 数据归属、现状与取舍

所有持久化数据收敛在统一根目录 `WARREN_HOME`（默认 `~/.warren`），由 [`src/main/paths.ts`](./src/main/paths.ts) 与 [`bin/paths.mjs`](./bin/paths.mjs) 对齐维护：

```text
~/.warren/
├── app/                   壳层 Chromium userData
├── core/
│   ├── warren.db          SQLite WAL 数据库（环境、分组、历史、遥测、笔记、Flow、设置）
│   ├── sessions/<env>/    每个环境的独立 Chromium 存储目录
│   ├── plugins/<id>/      已安装插件代码（经 warren-plugin:// 只读供给）
│   └── plugin-data/<id>/  插件独立隔离 data.db（默认卸载保留）
├── runtime/               envd.sock 与临时 0600 runtime.json 鉴权令牌
├── whistle/               Whistle 共用根证书与实例注册表（WHISTLE_PATH）
├── logs/                  本地日志
└── crashDumps/            本地崩溃转储（uploadToServer: false）
```

当前版本（`0.4.1`）边界说明：

- **承诺平台。** 首期支持 macOS Apple Silicon（`darwin-arm64`）。
- **待签署验收门禁。** G4（12 名目标用户可用性与 VoiceOver 无障碍盲测）及 G6（无 Node / 无源码干净 macOS 账户上的真实 Apple Developer ID 签名包黑盒验证）尚未完成签署。
- **已知平台偏离。** Electron 仅支持解包扩展（不支持 `.crx` 与 DevTools 面板）；不支持 `window.prompt()`；`keyboard.paste` 直接插入文本且不触发页面 `paste` 事件；地址栏刻意不做搜索引擎兜底。

---

## 开发校验与开源协议

```bash
npm run check:changed      # 文档、依赖、knip、健康度、lint、format、typecheck 与改动定向测试
npm run check              # 全量无头 CI 门禁（含渲染层 Vite 构建）
npm run check:coverage     # 单测与 UI 覆盖率 + 15 桶棘轮校验
npm run test:e2e           # 5 条常驻 Electron 持续 E2E（macOS）
```

文档索引：[`docs/README.md`](./docs/README.md) · [`docs/HANDOFF.md`](./docs/HANDOFF.md) · [`docs/PRD.md`](./docs/PRD.md) · [`docs/ui-design-language.md`](./docs/ui-design-language.md) · [`docs/RELEASE.md`](./docs/RELEASE.md) · [`plugins/README.md`](./plugins/README.md) · [`docs/BENCHMARK-EVALUATION.md`](./docs/BENCHMARK-EVALUATION.md)

本项目基于 [MIT License](./LICENSE) 开源。
