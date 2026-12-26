<div align="center">

<img src="./assets/icon.png" width="84" height="84" alt="Warren" />

<h1>Warren</h1>

<p><strong>给需要互不干扰的多个开发环境，提供独立的本地浏览器。</strong></p>

<p>每个环境拥有独立的 Chromium 会话、代理出口和可选根证书；你和 AI Agent 共享同一份登录态、分居不同标签页，不串号、不抢鼠标，随时接管。仅支持 macOS Apple Silicon，MIT 协议开源。</p>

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
  <a href="#cli-与-agent-接入">CLI</a>
  &nbsp;·&nbsp;
  <a href="#内置工具与扩展">工具</a>
  &nbsp;·&nbsp;
  <a href="#安全与隐私底线">安全</a>
  &nbsp;·&nbsp;
  <a href="#数据目录与架构概览">架构</a>
  &nbsp;·&nbsp;
  <a href="#现状与已知边界">边界</a>
  &nbsp;·&nbsp;
  <a href="./docs/README.md">文档</a>
</p>

<br />

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/screenshots/hero-workbench-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="./docs/screenshots/hero-workbench-light.png" />
  <img alt="Warren 主工作台：左侧分组环境列表、中间独立浏览器页面、右侧实时快照检查器" src="./docs/screenshots/hero-workbench-dark.png" width="100%" />
</picture>

<sub><em>主工作台（自动适配 GitHub 深浅色模式）：左侧管理多套独立环境，中间运行隔离 Chromium 会话，右侧查看实时页面快照与调试信息。</em></sub>

</div>

---

## 为什么做 Warren

*warren* 指兔子的地下洞穴网络：整片系统彼此相连，每个洞口各有独立出入口。

**如果你只是几个项目换不同端口、共用一套登录态，平时开着的 Chrome 就够用了，没必要多装 Warren。** 真正让单个浏览器 Profile 打架的，是下面这些并发场景：

### 典型场景

1. **多代理 / 抓包工具并发开发。** 比如每个并行分支或测试环境都必须挂一个独立的 Whistle 实例、代理出口或本地根证书时，不同环境走各自的网络出口，不会相互串流量。
2. **多账号与多套环境隔离测试。** 把预发、测试或不同角色的 Cookie 和登录态分开保存；搭配内置账号管理工具，还可以不把明文密码直接交给 AI Agent 就完成登录填充。
3. **把页面任务交给 AI，出问题随时接手。** 不用搭 MCP 服务，也不必打断主力浏览器。Agent 在自己的标签页里操作和排查报错，你留在自己的标签页，随时一键接管。

### 基本工作流

1. **建环境。** 为项目分配独立的 Chromium `Session`（Cookie、存储、缓存）、代理地址与可选的环境级 CA 根证书。
2. **分空间、共享登录态。** 你在「我的空间」（`Person Space`），Agent 在「Agent 空间」（`Agent Space`）。同一份登录态不用重复登录，写操作严格串行隔离。
3. **用 CLI 派活。** 任何编码 Agent 直接调用 `warren` 命令即可操作指定环境（侧栏选中不会隐式授权）。单命令默认自动加锁与释放；多步独占任务可显式传 `--lease`。
4. **随时看、随时接管。** 在工作台或巡检墙里看清 AI 当前在哪个环境的哪一页，不对劲时点「接管」立刻收回控制权。

---

<a id="快速开始"></a>

## 快速开始

### 1. 安装 macOS 客户端（无需预装 Node.js）

前往 [GitHub Releases](https://github.com/saywhy-dev/warren/releases) 下载适用于 Apple Silicon（`darwin-arm64`）的 `Warren-<version>-arm64.dmg` 或 `Warren-darwin-arm64-<version>.zip`。

- **签名与公证说明。** `refs/tags/v*` 的 CI 发版流水线配置了 Apple Developer ID 签名、Hardened Runtime、公证、DMG 票据装订与 `SHA256SUMS.txt` 校验（缺凭据会中止发版）。当前尚未完成干净无 Node macOS 账户下的正式签名包黑盒签收（详见文末「[现状与已知边界](#现状与已知边界)」），安装前请以具体 Release 说明为准。
- **应用内一键装 CLI。** 打开 **设置 → Agent 与审批**，可将随包 `warren` 启动器安装到 `~/.local/bin/warren`。它通过应用内置的 `ELECTRON_RUN_AS_NODE=1` 运行 `Contents/Resources/bin/warren.mjs`，内置协议版本握手与路径移动后的一键修复。

### 2. 验证桌面端与 CLI 连通性（离线示例）

下面 5 行与 [`docs/examples/quickstart-manifest.json`](./docs/examples/quickstart-manifest.json) 同源，只使用内置离线页 `warren://newtab`，用来确认客户端与 CLI 已打通：

```bash
warren env create quickstart --start-url=warren://newtab
warren env start quickstart

# 自动租约：省略 --lease，命令结束即释放写锁并保留托管会话
warren browser open quickstart warren://newtab --read
warren browser snapshot quickstart -i

# 任务结束后收尾，撤除操作指示层
warren env finish quickstart
```

若触发首次人工审批，在 Warren 窗口顶部横幅或巡检墙点击批准（拒绝后命令立即退出）。

<details>
<summary>挂上独立代理 / 根证书、显式租约与源码运行（需要 Node.js &gt;= 24）</summary>

给新环境绑定独立代理地址与可选的环境级 CA 根证书（例如本地抓包代理）：

```bash
warren env create dev-a --proxy=http://127.0.0.1:8899
warren env update dev-a --trusted-ca=/path/to/root.crt
warren env start dev-a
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

从源码运行：

```bash
git clone https://github.com/saywhy-dev/warren.git && cd warren
npm run bootstrap:all     # 安装主仓与官方插件依赖，构建单文件产物与离线 .tgz 归档
npm start                 # 启动 Electron 主进程与 ~/.warren/runtime/envd.sock
```

另开终端执行 `npm link`（可选）即可在 `PATH` 中使用 `warren env status`、`warren env list`、`warren help`。本地打未签名 `-preview` 包前请先停止 `npm start`（两者都会写 `.vite/`），再执行 `WARREN_RELEASE_CHANNEL=preview npm run make`。发版流程见 [`docs/RELEASE.md`](./docs/RELEASE.md)。

</details>

---

<a id="功能导览"></a>

## 功能导览

### 1. 多环境独立代理与抓包（含 Whistle 实景）

每个环境单独配置代理与信任根证书。以随包内置的 Whistle 工具为例，你可以为每个并发环境托管独立的 `whistle@2.10.16` 实例（默认仅监听本机回环地址，如 `127.0.0.1:8900`），配好自己的规则组、Mock、故障注入、请求 Diff 与诊断，互不干扰宿主机系统代理。

<img alt="绑定本机回环 127.0.0.1:8900 的 Whistle 代理工作台与规则组" src="./docs/screenshots/whistle-proxy-workbench.png" width="100%" />

### 2. 测试账号隔离与高危操作人工确认

内置账号管理工具（`com.warren.accounts`）负责把测试账号和验证码留在独立存储里，AI Agent 调用填充时永远拿不到明文密码、TOTP 密钥或用户名。若账号未绑定域名限制，即便处于自动审批模式，填充前也必须经过宿主弹出的独立确认卡片核对站点、标签与字段明细。**注意：该工具仅限测试 / 可丢弃开发账号，明文独立存于插件数据目录，请勿存入生产密码。**

<img alt="未绑定域名账号填充触发的人工审批弹窗与右侧账号管理检查器" src="./docs/screenshots/accounts-od2-approval.png" width="100%" />

### 3. 多任务巡检墙（`⌘E`）与随时接管

当同时跑多个环境时，巡检墙按状态分层汇总：需要你处理、Agent 执行中、运行中空闲、休眠与停机。缩略图、状态文字、进入与接管动作全部严格绑定同一目标页面；Agent 空间为空时，不会拿你的标签页顶替。

<img alt="Warren 实时巡检墙：按任务状态分层展示活跃 Agent 会话与空闲环境，支持一键接管与休眠" src="./docs/screenshots/fleet-wall.png" width="100%" />

### 4. DevTools、模拟视口与内存治理

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/devtools-bottom-workbench.png"><img src="./docs/screenshots/devtools-bottom-workbench.png" width="100%" alt="底部停靠式 Chrome DevTools 与右侧网络请求检查器共存" /></a>
      <br />
      <strong>底部 DevTools 与检查器共存</strong>
      <br />
      <sub>原生 Chrome DevTools 停靠在底部并可拖拽调高，与右侧网络/控制台检查器同时展开互不遮挡，并显示当前环境遥测预算。</sub>
    </td>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/simulated-viewport-mobile.png"><img src="./docs/screenshots/simulated-viewport-mobile.png" width="100%" alt="居中显示的 390×844 移动端模拟视口" /></a>
      <br />
      <strong>居中模拟视口</strong>
      <br />
      <sub>支持 <code>390×844</code>、<code>1280×800</code>、<code>1440×900</code> 等预设居中展示，联动等比缩放并可一键还原。</sub>
    </td>
  </tr>
</table>

按进程 PID 去重统计页面、工具、壳层与 GPU 的真实内存占用。休眠会释放浏览器进程，保留登录 Cookie / 会话存储与标签网址；**唤醒时会重新加载页面，未提交的表单内容与临时 JS 状态可能丢失**。后台自动休眠会跳过存在未保存编辑风险的标签，手动 CLI 休眠需显式传 `--discard-unsaved`。

<img alt="Warren 性能与内存治理面板：按 PID 去重归因与三档自动策略" src="./docs/screenshots/settings-memory.png" width="100%" />

### 5. 原生操作指示层、命令面板与外观

Agent 操控页面时，Warren 会在网页上方叠加一层透明原生指示视图，显示当前目标框、步数与「接管 / 结束」按钮，**不对目标网页注入任何 DOM**。

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/agent-shield-dark.png">
        <picture>
          <source media="(prefers-color-scheme: dark)" srcset="./docs/screenshots/agent-shield-dark.png" />
          <source media="(prefers-color-scheme: light)" srcset="./docs/screenshots/agent-shield-light.png" />
          <img src="./docs/screenshots/agent-shield-dark.png" width="100%" alt="透明原生操作指示层与目标锚框及底部控制条" />
        </picture>
      </a>
      <br />
      <strong>原生操作指示层（深浅色适配）</strong>
      <br />
      <sub>只做透明叠加与目标高亮，不污染目标页面，点「接管」立刻收回控制权。</sub>
    </td>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/command-palette.png"><img src="./docs/screenshots/command-palette.png" width="100%" alt="浮于网页上方的 ⌘K 命令面板" /></a>
      <br />
      <strong>命令面板（<code>⌘K</code>）与皮肤</strong>
      <br />
      <sub>快速检索环境、分组、设置与工具动作；外观支持深浅色、跟随系统及 4 套内置纯色板皮肤（<a href="./docs/screenshots/settings-appearance.png">查看外观截图</a>）。</sub>
    </td>
  </tr>
</table>

---

<a id="cli-与-agent-接入"></a>

## CLI 与 Agent 接入

`warren`（`bin/warren.mjs`）零第三方依赖，经 `~/.warren/runtime/envd.sock` 与桌面主进程通信。网页正文默认清理终端转义符，超过 `--max-output`（默认 `12000` 字符）会溢出写入 `~/.warren/tmp/`，并支持 `--content-boundaries` 分隔外部页面内容。

**日常最常用的几类命令：**

| 场景 | 常用命令 |
| :--- | :--- |
| 创建 / 启停 / 更新代理与证书 | `warren env create` · `warren env update` · `warren env start` · `warren env stop` · `warren env egress` |
| 打开页面与读写操作 | `warren browser open` · `warren browser snapshot` · `warren browser click` · `warren browser fill` · `warren browser console` · `warren browser network` |
| 交接控制权与休眠 | `warren env acquire` · `warren env takeover` · `warren env release` · `warren env finish` · `warren env hibernate` |
| 环境级 Mock 与录放 | `warren net rules` · `warren net rule` · `warren net record` · `warren net replay` |
| 同步 Agent 操作手册 | `warren skills status` · `warren skills refresh` · `warren --skill --base-only` |

<details>
<summary>展开完整 CLI 命令组与 <code>warren exec</code> 示例</summary>

| 命令组 | 子命令 | 用途 |
| :--- | :--- | :--- |
| `env` | `list`, `status`, `create`, `start`, `stop`, `hibernate`, `wake`, `remove`, `update`, `select`, `acquire`, `renew`, `release`, `finish`, `takeover`, `egress`, `doctor`, `move`, `reorder`, `clear-cache` | 生命周期、代理/CA 更新、租约、休眠守卫与协议握手 |
| `group` / `tab` | `group`: `list`, `create`, `rename`, `remove`, `collapse` · `tab`: `list`, `new`, `select`, `close`, `reopen` | 侧栏分组与双空间标签管理 |
| `browser` | `open`, `back`, `forward`, `reload`, `snapshot`, `read`, `find`, `get`, `is`, `diff`, `click`, `dblclick`, `fill`, `type`, `press`, `hover`, `focus`, `check`, `uncheck`, `select`, `drag`, `drop`, `scroll`, `scrollintoview`, `upload`, `download`, `wait`, `dialog`, `eval`, `frame`, `pdf`, `set`, `webmcp`, `vitals`, `a11y`, `react`, `info`, `events`, `console`, `network`, `screenshot`, `highlight`, `detect-login` | 隔离世界 CDP 操控、AXTree 快照、诊断与截图/PDF |
| `batch` / `exec` | `batch <env>` (`--bail`, `--no-changes`) · `exec <env>` (`--capabilities`) | 非原子顺序批处理（附逐步区间回执）；受限 `node:vm` 脚本 |
| `net` | `rules`, `rule`, `hits`, `body`, `passthrough`, `record`, `replay` | 环境级 Mock、拦截、重定向与 HAR 录放 |
| `notes` / `flow` | `notes`: `get`, `set`, `append`, `list`, `rm` · `flow`: `steps`, `save`, `run`, `list`, `show`, `rm` | 快照自动注入的域名笔记与只读 GET 复用流 |
| `extension` / `shot` | `extension`: `list`, `add`, `remove` · `shot diff` | 解包扩展管理与像素差分对比 |
| `plugin` / `skills` | `plugin`: `list`, `install`, `create`, `dev`, `doctor`, `pack`, `safe-mode`, `update`, `enable`, `disable`, `uninstall`, `grant`, `revoke`, `reload`, `status`, `logs`, `commands`, `config`, `skill`, `skill-exposure`, `rpc`, `run` · `skills`: `install`, `status`, `refresh`, `plugin` | 扩展生命周期、体检打包、安全模式与 Skill 同步 |
| `system` / 元命令 | `system`: `memory`, `reclaim` · `events`, `evidence`, `methods`, `call`, `help`, `--skill`, `--version` | 内存归因、浮层回收与在线 RPC 目录查询 |

`warren exec` 在受限 `node:vm` 上下文中执行，不暴露 `process`、`require`、`fs` 或底层网络句柄：

```bash
warren exec quickstart <<'JS'
await page.goto('warren://newtab');
const snap = await page.snapshot();
emitResult({ url: snap.url, count: snap.nodes.length });
JS
warren exec --capabilities
```

</details>

---

<a id="内置工具与扩展"></a>

## 内置工具与扩展

Warren 随包自带两款常用离线工具，可在 **设置 → 插件管理** 中按需预览并启用，无需联网拉取：

| 工具 | ID | 核心用途与重要说明 |
| :--- | :--- | :--- |
| **Whistle 代理** | `com.warren.whistle` (`0.3.2`) | 托管独立 `whistle@2.10.16` 实例（`52` 条命令、`7` 处界面）；默认监听本机回环、支持 Mock / 故障注入 / 本地映射 / 请求 Diff / 代码片段导出；开启局域网监听须人工审批并启用内网防穿透拦截。 |
| **账号管理** | `com.warren.accounts` (`0.2.0`) | 管理测试/开发账号、域名匹配与 RFC 6238 TOTP（`19` 条命令、`5` 处界面）。**明确明文例外**：仅限可丢弃的测试/开发账号，独立明文存储在插件隔离目录 `data.db`；Agent 调用永远拿不到明文密码、TOTP 密钥或用户名。 |

<img alt="Warren 设置中心插件管理页：离线加载随包官方工具目录（Whistle 代理与账号管理）" src="./docs/screenshots/settings-plugins.png" width="100%" />

<details>
<summary>扩展机制与权限模型（给插件开发者）</summary>

扩展是独立 npm 包（清单位于 `package.json#warren`，`apiVersion: "4"`），类型契约见 [`@warren/plugin-sdk`](./packages/plugin-sdk/index.d.ts)，完整开发规范见 [`plugins/README.md`](./plugins/README.md)。仓库同时附带 `com.example.cookies` 与 `com.example.hosty` 两个示例。

- **不是恶意代码沙箱。** `runtime: "sandbox"`（受限 `node:vm`）与 `runtime: "host"`（Node ESM）均跑在独立可强杀子进程（默认 `30_000ms` 超时），两者都不能防御恶意代码，请只安装受信任的包。
- **安全模式与升级回滚。** 支持 `--safe-mode`、`WARREN_SAFE_MODE=1`、`<WARREN_HOME>/safe-mode.json` 与 `warren plugin safe-mode on|off|status`；连续两次启动未就绪自动进入安全模式，升级前会对 `plugin-data/<id>` 做 APFS CoW 快照（回退 `cp -Rp`），3 秒健康检查失败自动回滚代码与数据。
- **离线校验与打包。** 提供 `warren plugin doctor` 与 `warren plugin pack`（纯 Node 实现），临时解包/克隆目录安装前会剥离 `.npmrc` 与 `.yarnrc*`。
- **三层权限单一真源**（[`src/shared/permissions.ts`](./src/shared/permissions.ts)，共 `19` 项）：`granted`（`6`：`environment.read`, `browser.dom.read`, `browser.screenshot`, `ui.mount`, `storage.write`, `rpc.serve`）、`confirm`（`8`：`environment.write`, `browser.navigate`, `browser.input`, `vault.fill`, `network.observe`, `network.fetch`, `storage.cookie.port`, `events.subscribe`）、`denied`（`5`：`browser.evaluate`, `storage.cookie.read`, `storage.cookie.write`, `process.spawn`, `filesystem.read`，声明亦不生效）。

</details>

---

<a id="安全与隐私底线"></a>

## 安全与隐私底线

- **代理与证书按环境隔离。** 每个环境绑定独立 Chromium `Session`。自定义根证书仅在该环境内做精确校验；代理认证缺少凭据时直接拒绝，不会静默放行。
- **本地代理默认仅监听回环，回传 Agent 前脱敏。** 内置 Whistle 默认仅绑定 `127.0.0.1` 回环地址（不继承旧选项）；开启局域网监听需人工批准，随机凭据只经受限权限配置文件传递，并阻断对宿主机回环与云元数据地址的穿透。抓包数据（URL、Headers、Cookie、Token、表单/JSON/GraphQL/SSE/WebSocket 等）在回传 Agent 或导出前统一脱敏。
- **未绑域名账号填充必须人工确认。** 账号管理中未绑定域名的测试账号即使在自动审批模式下，也必须经桌面端独立确认卡片放行；Agent 永远禁止操控「我的空间」。
- **插件秘密加密且仅走标准输入录入。** 通用插件的秘密设置项经系统钥匙串加密存储，CLI 只接受 `--stdin` 录入（禁明文参数），不对 Agent 暴露明文读取接口；单个插件撤权会覆盖全局自动审批策略。
- **审批策略仅桌面端可改。** 人工接管与环境级审批规则只能通过桌面 UI 修改，不对 CLI 或 RPC 开放写入口。
- **路径防逃逸与四级遥测总预算。** 文件操作逐段检查软链，阻止 `..` 穿越与悬空软链逃逸。遥测不常驻开启重型调试域，写入本地 SQLite（WAL）：单次查询默认 `300` 条、单活跃标签每类 `300` 条、单环境跨活跃与历史标签总预算 `6,000` 条 / `16 MiB` 文本负载 / `7 天`（触顶淘汰最旧记录）。

---

<a id="数据目录与架构概览"></a>

## 数据目录与架构概览

所有本地数据统一放在 `WARREN_HOME`（默认 `~/.warren`），由 [`src/main/paths.ts`](./src/main/paths.ts) 与 [`bin/paths.mjs`](./bin/paths.mjs) 同步维护：

```text
~/.warren/
├── app/                   壳层 Chromium userData
├── core/
│   ├── warren.db          SQLite WAL 数据库（环境、分组、历史、遥测、笔记、Flow、设置）
│   ├── sessions/<env>/    每个环境的独立 Chromium 存储目录
│   ├── plugins/<id>/      已安装扩展代码（经 warren-plugin:// 只读供给）
│   └── plugin-data/<id>/  扩展独立隔离 data.db（默认卸载保留）
├── runtime/               envd.sock 与临时 0600 runtime.json 鉴权令牌
├── whistle/               Whistle 共用根证书与实例注册表（WHISTLE_PATH）
├── logs/                  本地日志
└── crashDumps/            本地崩溃转储（uploadToServer: false）
```

<details>
<summary>架构图、工程校验基线与仓库结构</summary>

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
    Plugins["PluginHost（apiVersion 4）<br/>sandbox · host"]
  end

  Core --> Layers["WindowLayerManager（7 层槽位）<br/>below → page → pageSecondary → devtools → shield → splitter → overlay"]
```

- **常驻 Electron E2E：** [`tests/e2e/run-e2e.mjs`](./tests/e2e/run-e2e.mjs) 内置 `5` 条持续套件；[`tests/e2e/run-builtin-plugins-e2e.mjs`](./tests/e2e/run-builtin-plugins-e2e.mjs) 覆盖 `19` 项双内置工具真机场景。
- **公开浏览器基准（[`docs/BENCHMARK-EVALUATION.md`](./docs/BENCHMARK-EVALUATION.md)）：** MiniWoB++ `24/24`（core `15/15` + hard `9/9`）；含 UITP 与 The Internet 共 `42/42`（`window.prompt()` 为 Electron 平台边界）。
- **覆盖率基线（[`scripts/coverage-baseline.json`](./scripts/coverage-baseline.json)）：** `15` 个目录桶与 `34` 个核心必测文件基线为 `83.76%`（`62,792 / 74,966`，硬底 `83.26%`）。
- **分层规范：** 严格单向 DAG（`src/shared/` ← `{ src/main/domain/ ← src/main/, src/preload/, src/renderer/ }`）、零依赖 `bin/`、纯类型 `packages/plugin-sdk/`、单逻辑文件 `<= 1,000` 行、单函数圈复杂度 `CC <= 35`。

```text
warren/
├── bin/                   零依赖 CLI（warren.mjs、commands/、lib/tar-pack.mjs）
├── src/
│   ├── shared/            跨进程契约（permissions.ts、skin.ts、types/*.ts）
│   ├── main/              Electron 主进程（domain/、env/、ui/、browser/、net/、plugins/、rpc/、updates/、store/）
│   ├── preload/           contextBridge IPC 预加载脚本
│   └── renderer/          React 19 + Vite 8 + Tailwind v4 + base-ui 桌面界面
├── packages/plugin-sdk/   纯类型契约（@warren/plugin-sdk）
├── plugins/               内置与示例插件（whistle、account-manager、example-*）
├── skills/warren/         内置 Agent Skill 模板
├── fixtures/              能力、登录、扩展与插件测试靶场
├── tests/                 Node 单测、Vitest/happy-dom UI 测试与 Electron E2E
├── scripts/               依赖引导、打包、健康度/knip/覆盖率/文档门禁与基准脚本
└── docs/                  交接总表、PRD、设计语言、发布指南与实机截图
```

</details>

---

<a id="现状与已知边界"></a>

## 现状与已知边界

当前版本为 `0.4.1`，已明确的范围边界如下：

- **承诺平台。** 首期仅支持 macOS Apple Silicon（`darwin-arm64`）。
- **尚未完成的发布前验证。** 面向 12 名目标用户的可用性与 VoiceOver 无障碍盲测，以及真实 Apple Developer ID 签名公证包在无 Node / 无源码干净 macOS 账户上的黑盒验证，均尚未完成签署（见 [`docs/HANDOFF.md`](./docs/HANDOFF.md) 中的 G4 / G6）。
- **已知平台限制。** Electron 仅支持解包扩展（不支持 `.crx` 与 DevTools 面板）；不支持 `window.prompt()`；`keyboard.paste` 直接插入文本且不触发页面 `paste` 事件；地址栏刻意不做搜索引擎兜底。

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
