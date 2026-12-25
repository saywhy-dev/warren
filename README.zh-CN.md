<div align="center">

<img src="./assets/icon.png" alt="Warren" width="108" />

# Warren

**面向 AI Agent 的本地可信双空间浏览器工作台——按 L1 首次交办 → L2 多任务盯盘 → L3 排障恢复 → L4 生态扩展设计。**

一个 Electron 桌面端与原生 CLI 工作台：每个 **Environment** 拥有隔离的 Chromium 存储、独立代理与 CA 信任边界，以及受单写者租约（Lease）保护的 **Person / Agent** 双空间，让你放心把浏览器任务交给 AI，一眼看清操作目标并随时接管。

[English](./README.md) · **简体中文** · [快速开始](#快速开始) · [界面实机预览](#界面实机预览) · [CLI 与 Agent 工作流](#cli-与-agent-工作流) · [系统架构](#系统架构) · [插件体系](#插件体系v4) · [文档导航](./docs/README.md)

<p>
  <a href="https://github.com/saywhy-dev/warren/actions/workflows/ci.yml"><img src="https://github.com/saywhy-dev/warren/actions/workflows/ci.yml/badge.svg" alt="CI" height="20" /></a>
  <img src="./assets/badges/electron.svg" alt="Electron 45.5" height="20" />
  <img src="./assets/badges/node.svg" alt="Node.js 24+" height="20" />
  <img src="./assets/badges/typescript.svg" alt="TypeScript 7.0" height="20" />
  <a href="#快速开始"><img src="./assets/badges/platform.svg" alt="Platform: macOS" height="20" /></a>
  <a href="./LICENSE"><img src="./assets/badges/license.svg" alt="License: MIT" height="20" /></a>
</p>

<br />

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/screenshots/01-workbench-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="./docs/screenshots/02-workbench-light.png" />
  <img src="./docs/screenshots/01-workbench-dark.png" alt="Warren 工作台——深浅色自适应实机预览" width="100%" />
</picture>

<sub><i>深浅主题自适应预览：OpenBot 扁平精密设计体系、Kubai 插件品牌图标、分组环境树、真实美观站点（<code>linear.app</code> / <code>vercel.com</code>）与右侧随行工作台检查器。</i></sub>

</div>

---

## 为什么做 Warren

> **名字的由来**：*warren* 指兔子的地下洞穴网络——一整片相互连通的地道，**但每个洞口都有独立的出入口**。在 Warren 中，每一个 Environment 都拥有自己独立的浏览器身份与网络出口，同时共处于同一个工作台系统内。

现有的浏览器自动化往往走向两个极端：要么是黑盒跑完、出错时无从观察与接管的无头脚本；要么是围绕「浏览器指纹伪装」构建的反检测管理器。Warren 围绕四个能力层次收敛——**先把人机协同与恢复做可信，再谈生态扩展**：

| 能力层次 | 解决什么问题 |
|---|---|
| **L1 首次交办** | 默认离线双空间演示与内置 `warren://newtab` 起始页，无需先配代理、包源或手动 `--lease` 续期，一键体验「交办 → 观察 → 接管 → 结束」。 |
| **L2 多任务盯盘** | 同会话分离 **Person Space**（永远由人控制、免 lease）与 **Agent Space**（单写者租约）；巡检墙按紧急度分组，图/文/进入/接管同源绑定目标 `PageKey`，无 Agent 页绝不拿 Person 页顶替。 |
| **L3 排障与恢复** | 快照带代际来源防串页；非原子 `batch` 输出已完成/失败/未执行/未知区间与恢复指引；四级遥测总预算与脏页休眠保护避免误判和丢草稿。 |
| **L4 生态与高级治理** | 设置中心内置随包离线双官方插件任务卡（Whistle 网络代理 / Account Manager 测试账号），自定义 `path: / npm: / git:` 与 12 色皮肤微调折叠在高级入口。 |

---

## 界面实机预览

### 慢流速 Ardia `PowerUp + Halo` WebGL2 原生 AI 护盾（深色 / 浅色自适应）

当 Agent 托管操作 `Agent Space` 时，原生 `shield` 视窗层（`InputShield`）在真实网页（`linear.app` / `react.dev`）上方叠加慢流速 **Ardia `PowerUp + Halo` WebGL2 物理光场**——融合 Oklab 光谱混色、3D Simplex Noise 宽幅半影、空心四边裁剪几何体、渐变 AI 箭头光标、目标锚框（`@N`）与底部居中 macOS 液态玻璃 HUD 胶囊，兼顾极高通透度与一键「接管 / 结束」。

<table>
  <tr>
    <td width="100%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="./docs/screenshots/03-agent-shield-dark.png" />
        <source media="(prefers-color-scheme: light)" srcset="./docs/screenshots/04-agent-shield-light.png" />
        <img src="./docs/screenshots/03-agent-shield-dark.png" alt="Warren 慢流速 Ardia PowerUp+Halo WebGL2 AI 输入护盾（深色与浅色主题）" width="100%" />
      </picture>
    </td>
  </tr>
</table>

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/07-devtools-bottom-workbench.png">
        <img src="./docs/screenshots/07-devtools-bottom-workbench.png" alt="7 层原生视窗槽位与可拖拽底部 DevTools + 网络检查器" width="100%" />
      </a>
      <br />
      <strong>可拖拽停靠式 DevTools &amp; 三区并行工作台</strong>
      <br />
      <sub>原生 Chrome DevTools（支持 <code>right</code> / <code>bottom</code> 拖拽改大小与 <code>detach</code> 独立窗）可与 <code>react.dev</code> 网页视图及 <code>360px</code> 右侧检查器稳定共存，零 DOM 叠层遮挡。</sub>
    </td>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/06-simulated-viewport-mobile.png">
        <img src="./docs/screenshots/06-simulated-viewport-mobile.png" alt="居中对称点阵画布上的移动端模拟视口（390×844）" width="100%" />
      </a>
      <br />
      <strong>居中模拟视口画布 · 等比缩放</strong>
      <br />
      <sub>选择预设尺寸（<code>390×844</code> 移动触控 / <code>1280×800</code> / <code>1440×900</code>）后视图自动在点阵下沉画布中对称居中，联动 CDP <code>scale</code> 实时微缩并配顶部悬浮胶囊与一键还原。</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/05-agent-idle-readonly.png">
        <img src="./docs/screenshots/05-agent-idle-readonly.png" alt="Agent 空间思考托管常驻态与柔和 Ardia 物理光场" width="100%" />
      </a>
      <br />
      <strong>常驻托管会话态 · 思考期不闪烁</strong>
      <br />
      <sub>单条 CLI 命令结束后底层写锁即时释放，护盾平滑收敛至舒缓 <code>thinking</code> 常驻光场（底部胶囊显示「思考中 · 托管常驻」），直至 AI 调 <code>warren env finish</code> 或人点「接管 / 结束」才退场。</sub>
    </td>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/09-workbench-snapshot-hn.png">
        <img src="./docs/screenshots/09-workbench-snapshot-hn.png" alt="Vite.dev 页面与工作台实时可访问性快照树" width="100%" />
      </a>
      <br />
      <strong>真实网站实时无障碍快照面板</strong>
      <br />
      <sub>在 <code>vite.dev</code> 等真实站点旁一键读取页面语义无障碍节点树（111 个节点），并与事件、控制台、网络、规则和存储面板随时切换对照。</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/10-workbench-accounts-tab.png">
        <img src="./docs/screenshots/10-workbench-accounts-tab.png" alt="GitHub 仓库页旁边的账号管理插件伴随标签与动态 TOTP" width="100%" />
      </a>
      <br />
      <strong>插件随行工作台 &amp; 实时 2FA 动态码</strong>
      <br />
      <sub>插件 <code>inspectorTab</code>（如 <code>com.warren.accounts</code>）按域名智能匹配 <code>github.com</code> 账号，内置 2FA 倒计时动态码与零手写选择器一键登录填充。</sub>
    </td>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/11-command-palette.png">
        <img src="./docs/screenshots/11-command-palette.png" alt="浮于 react.dev 上方的 ⌘K 全局命令面板" width="100%" />
      </a>
      <br />
      <strong>全局命令面板 · <code>⌘K</code></strong>
      <br />
      <sub>预热透明顶层窗 <code>OverlayHost</code> 浮于真实网页视图之上毫秒级响应，支持即时检索环境、分组、页面动作与插件命令栏入口。</sub>
    </td>
  </tr>
</table>

<details>
<summary><strong>更多实机截图：右侧互斥横幅、未启动引导页、Whistle 代理台、全局账号与外观 / 内存治理</strong></summary>

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/08-devtools-right-exclusive.png">
        <img src="./docs/screenshots/08-devtools-right-exclusive.png" alt="DevTools 右侧停靠互斥横幅与一键切换底部并行" width="100%" />
      </a>
      <br />
      <strong>右侧停靠智能互斥 &amp; 一键改用底部停靠</strong>
      <br />
      <sub>右侧停靠 DevTools 时自动让位工作台抽屉，并在网页上方给出清楚提示与一键切到底部并行按钮。</sub>
    </td>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/12-stopped-env-cta.png">
        <img src="./docs/screenshots/12-stopped-env-cta.png" alt="未启动环境引导卡与独立代理出口徽标" width="100%" />
      </a>
      <br />
      <strong>未启动环境引导页</strong>
      <br />
      <sub>清晰展示该环境配置的独立代理出口（<code>127.0.0.1:1080</code>）与默认启动页，支持按 <code>Enter</code> 或点击一键启动。</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/13-global-accounts-page.png">
        <img src="./docs/screenshots/13-global-accounts-page.png" alt="全局账号管理全屏工作台" width="100%" />
      </a>
      <br />
      <strong>全局账号管理页（<code>com.warren.accounts</code>）</strong>
      <br />
      <sub>全局保活全屏插件页：支持标签筛选、含 2FA 筛选、域名匹配策略编辑以及显式的明文测试专用警示。</sub>
    </td>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/14-global-whistle-page.png">
        <img src="./docs/screenshots/14-global-whistle-page.png" alt="全局 Whistle 多实例代理管理页" width="100%" />
      </a>
      <br />
      <strong>全局 Whistle 多实例代理台（<code>com.warren.whistle</code>）</strong>
      <br />
      <sub>为环境绑定独立 <code>whistle@2.10.16</code> 实例，实时管理 Mock / 故障注入 / 局部改写规则组、语法校验、Diff 对比与 <code>ruleTest</code> 命中诊断。</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/15-global-settings-general.png">
        <img src="./docs/screenshots/15-global-settings-general.png" alt="全局设置：通用与外观主题预览" width="100%" />
      </a>
      <br />
      <strong>设置中心 —— 通用与可抽离配色皮肤引擎</strong>
      <br />
      <sub>深色 / 浅色 / 跟随系统三卡预览搭配 4 套可抽离纯色板皮肤（纯中性、冷调石墨、暖墨宣纸、极夜纯黑）与实时自定义色板微调，全壳层、DevTools 与浮层同步生效。</sub>
    </td>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/16-global-settings-memory.png">
        <img src="./docs/screenshots/16-global-settings-memory.png" alt="全局设置：实时 PID 去重性能与内存治理面板" width="100%" />
      </a>
      <br />
      <strong>性能与实时内存治理面板</strong>
      <br />
      <sub>按 PID 去重实时归因环境页面、插件进程、壳层与 GPU 内存占用，支持单环境固定 / 休眠 / 唤醒、空闲标签释放、缓存清理与自动化内存水位策略。休眠释放浏览器进程，保留登录 Cookie / 会话存储与标签网址；唤醒时页面会重新加载，未提交的表单内容与页面临时 JS 状态可能丢失；有未提交编辑风险的页面会自动跳过后台休眠，CLI 手动休眠需显式传 <code>--discard-unsaved</code>。</sub>
    </td>
  </tr>
</table>

</details>

---

## 快速开始

### 1. 安装 macOS 正式版客户端（零外部 Node 依赖）

前往 [GitHub Releases](https://github.com/saywhy-dev/warren/releases) 下载 `Warren-<version>-arm64.dmg` 或 `Warren-darwin-arm64-<version>.zip`（macOS Apple Silicon `darwin-arm64`）。

- **正式 Release 签名公证**：正式版安装包由 CI 执行 Apple Developer ID 签名、Hardened Runtime 与公证（Notarization）硬门禁校验（缺凭据直接中止发布，绝不静默降级为未签名正式包），并附带 `SHA256SUMS.txt` 可供校验完整性；双击拖入 `/Applications` 后即可正常启动，无需手工绕过 macOS Gatekeeper 安全拦截。
- **一键安装随包 `warren` CLI（无需预装 Node.js / npm 或克隆仓库）**：打开 Warren → **设置 → Agent 接入**，点击一键安装随包命令行工具。启动器（默认落于 `~/.local/bin/warren`）内部通过 `ELECTRON_RUN_AS_NODE=1` 直接驱动随包签名 `Warren.app` 运行 `Contents/Resources/bin/warren.mjs`，并在应用更新后支持协议版本握手与一键修复链接。
- 若你从本地源码自行编译或下载了明确标注 `-preview` 的开发预览包，请见本节末尾的「开发者本地源码编译 / 未签名预览构建」说明。

### 2. 从源码运行（贡献者开发态）

运行环境：**macOS**（Apple Silicon）+ **Node.js `24+`** 与 `npm`。

```bash
git clone https://github.com/saywhy-dev/warren.git
cd warren
npm run bootstrap:all     # 一键干净安装根目录与官方插件依赖并构建单文件产物
npm start                 # 启动 Electron Core + 本地 Unix Socket RPC (~/.warren/runtime/envd.sock)
```

在另一个终端中（开发态可选执行一次 `npm link` 将 `warren` 链接至全局 `PATH`）：

```bash
npm link                  # 可选：链接全局 warren -> bin/warren.mjs
warren env list
warren help
```

### 3. 第一条 Agent 操作闭环（自动租约）

每次写入都必须显式传入 `<env>`——在左侧列表选中环境不会隐式授予写权限。以下示例与 [`docs/examples/quickstart-manifest.json`](./docs/examples/quickstart-manifest.json) 同源，使用内置起始页 `warren://newtab`，不依赖外网：

```bash
# 创建并启动隔离环境（使用内置起始页 warren://newtab，可按需改为本地服务或 --proxy）
warren env create quickstart --start-url=warren://newtab
warren env start quickstart

# 自动租约闭环：省略 --lease 时单条命令自动取锁，结束时释放写锁并保留托管会话
warren browser open quickstart warren://newtab --read
warren browser snapshot quickstart -i

# 任务全部完成后显式结束 Agent 托管态并撤除蒙层
warren env finish quickstart
```

> 首次需要人工批准时，请在 Warren 窗口顶部横幅或巡检墙点击批准（拒绝后命令将立即退出）。

#### 进阶：显式租约长任务（多步独占）

若需要多步独占而不被其他 Agent 插队，先捕获 `acquire --json` 返回的 `leaseId`，后续**每条写命令**（包括 `browser`、`batch` 与 `exec`）都必须显式传入 `--lease="$LEASE_ID"`；不要在 `env acquire` 之后运行未带 `--lease` 的命令，否则会因自锁返回 `ENV_BUSY`。

```bash
LEASE_ID=$(warren env acquire quickstart --json | node -e "process.stdin.toArray().then(c=>console.log(JSON.parse(Buffer.concat(c)).leaseId))")
warren browser open quickstart warren://newtab --lease="$LEASE_ID"

# 顺序互斥批处理（非原子、失败不回滚，重试前须先 snapshot/read 核对当前页面再续跑未执行步骤）
warren batch quickstart --lease="$LEASE_ID" --bail <<'EOF'
snapshot -i
EOF

warren exec quickstart --lease="$LEASE_ID" <<'JS'
const snap = await page.snapshot();
emitResult({ url: snap.url, count: snap.nodes.length });
JS

# 长任务续期与显式释放（区别于自动租约的 env finish）
warren env renew quickstart --lease="$LEASE_ID"
warren env release quickstart --lease="$LEASE_ID"
```

<details>
<summary><strong>开发者本地源码编译 / 未签名预览构建（<code>Warren.app</code> / <code>.dmg</code> / <code>.zip</code>）</strong></summary>

打包前请确保已停止 `npm start`，避免两套 Vite 进程同时写入 `.vite/` 目录（详见 [docs/RELEASE.md](./docs/RELEASE.md)）：

```bash
npm run bootstrap:all     # 安装依赖、构建账号插件单文件 bundle 并生成随包离线官方插件 .tgz
npm run make
# 产物输出在 out/make/ 目录：
#   out/make/dmg/arm64/Warren-<version>-arm64.dmg
#   out/make/zip/darwin/arm64/Warren-darwin-arm64-<version>.zip
```

如需在本机打带 Apple 签名与公证的候选包（凭据仅从环境变量读取，不落仓库）：

```bash
APPLE_ID=you@example.com \
APPLE_APP_SPECIFIC_PASSWORD=xxxx-xxxx-xxxx-xxxx \
APPLE_TEAM_ID=XXXXXXXXXX \
npm run make
```

> 仅限开发者**本地自编译或未签名 `-preview` 预览包**（绝不适用于正式签名公证 Release）：若因未配置 Developer ID 凭据而打出 ad-hoc 签名包且经浏览器转发触发隔离属性，开发者可在自己的测试机上对该预览包执行一次 `xattr -cr /Applications/Warren.app` 后启动。

</details>

---

## CLI 与 Agent 工作流

`warren`（`bin/warren.mjs` → `bin/cli.mjs` + `bin/commands/*.mjs`）通过 `~/.warren/runtime/envd.sock` 与桌面端 Core 通信。来自第三方的不可信网页正文会默认经过终端转义净化，按 `--max-output`（默认 `12000` 字节，溢出写入 `~/.warren/tmp/`）裁剪，并支持以 `--content-boundaries` 随机 nonce 边界隔离输出。

### 命令家族一览

| 命令组 | 主要子命令 | 用途 |
|---|---|---|
| `env` | `list`, `create`, `start`, `stop`, `hibernate`, `wake`, `remove`, `update`, `select`, `acquire`, `renew`, `release`, `finish`, `takeover`, `egress`, `doctor`, `move`, `reorder`, `clear-cache` | 环境生命周期、休眠/唤醒（保留登录 Cookie / 会话存储与标签网址，唤醒会重新加载页面并可能丢失未提交内容；后台休眠自动跳过脏页，CLI 手动休眠需显式传 `--discard-unsaved`）、代理与 CA 变更、租约控制与排障体检 |
| `group` / `tab` | `group list\|create\|rename\|remove\|collapse` · `tab list\|new\|select\|close\|reopen` | 侧栏环境分组与双空间内标签页管理 |
| `browser` | `open`, `snapshot`, `read`, `find`, `get`, `is`, `diff`, `click`, `fill`, `type`, `press`, `select`, `drag`, `drop`, `upload`, `download`, `wait`, `dialog`, `eval`, `frame`, `pdf`, `set`, `webmcp`, `vitals`, `a11y`, `react`, `console`, `network`, `screenshot`, `highlight`, `detect-login` | 隔离世界 CDP 操控、可操作性等待、a11y 结构读取与性能遥测 |
| `batch` / `exec` | `batch <env> [--bail] [--no-changes]` · `exec <env>` (`--capabilities`) | 顺序互斥批处理（非原子，失败不回滚；附逐步状态摘要与 Delta Receipt，重试前先 `snapshot`/`read` 核对当前页）；受限 `node:vm` 编排脚本 |
| `net` | `rules`, `rule add\|enable\|disable\|remove`, `hits`, `body`, `passthrough`, `record`, `replay` | 内置环境级 Mock、拦截、重定向与 HAR 录制重放 |
| `notes` / `flow` | `notes get\|set\|append\|list\|rm` · `flow steps\|save\|run\|list\|show\|rm` | 自动注入快照的域名记忆，以及只读参数化 GET 接口复用流 |
| `extension` / `shot` | `extension list\|add\|remove` · `shot diff` | 解包扩展加载与截图像素级差分 |
| `plugin` / `skills` | `plugin list\|create\|dev\|install\|update\|enable\|disable\|grant\|revoke\|run\|rpc\|logs\|config` · `skills status\|install\|refresh\|plugin` | v4 插件包管理、零删库热联调、命令/RPC 调用与本地 Agent Skill 同步 |
| `rpc` / 元命令 | `methods`, `call`, `events`, `evidence capture`, `help`, `warren --skill` | 查询全部在线 RPC 方法目录、实时事件流与动态说明书 |

<details>
<summary><strong>受限 <code>warren exec</code> 沙箱脚本与 Skill 自动同步示例</strong></summary>

`warren exec` 运行在独立 `node:vm` 上下文内，**全局仅暴露 5 个对象**（`page`、`console`、`setTimeout`、`clearTimeout`、`emitResult`），绝不暴露 `process`、`require`、`fs` 或底层网络模块：

```bash
warren exec dev <<'JS'
await page.goto('warren://newtab');
const snap = await page.snapshot();
emitResult({ url: snap.url, interactiveCount: snap.nodes.length });
JS
warren exec --capabilities
```

一键同步主 Skill 与所有已启用插件的 `SKILL.md` / `references/` 到本机 Agent 目录（`~/.agents`、`~/.claude`、`~/.codex`）：

```bash
warren skills status
warren skills refresh
warren --skill --base-only        # 仅输出主 Warren 手册
warren --skill --plugin=<id>      # 输出指定插件完整手册
```

</details>

---

## 系统架构

```mermaid
flowchart TB
  subgraph Clients["交互入口"]
    direction LR
    CLI["Coding Agent / CLI<br/>bin/warren.mjs · batch · exec"]
    UI["React 19 渲染壳层<br/>两层极简顶栏 · 工作台 · 设置"]
  end

  CLI -->|"Unix Socket + 0600 Token<br/>~/.warren/runtime/envd.sock"| RPC["RPC_REGISTRY<br/>src/main/rpc/*"]
  UI <-->|"contextBridge IPC<br/>src/preload/preload.ts"| Core
  RPC --> Core

  subgraph Core["Electron 主进程（Core）"]
    direction LR
    Env["EnvironmentManager<br/>生命周期 · Session · Lease"]
    CDP["隔离世界 CDP<br/>可操作性 · AXTree · OOPIF"]
    Store["SQLite (WAL) + SecretCipher<br/>~/.warren/core/warren.db"]
    Plugins["PluginHost (v4)<br/>sandbox (node:vm) · host (ESM)"]
  end

  Core --> Layers["WindowLayerManager<br/>7 层固定原生视窗槽位<br/>below → page → pageSecondary → devtools → shield → splitter → overlay"]
```

### 关键架构设计

- **两层极简桌面壳 + 全局保活页**：
  - **Row 1 顶栏（`40px`）**：侧栏折叠（`⌘B`）、当前环境徽标、`我的 | Agent` Space 切换器、标签条、单一控制权胶囊（交还控制权时保持原视角不变）、`⌘K` 命令面板入口与全局设置。
  - **Row 2 地址栏（`40px`）**：导航控制、URL 拆层高亮与一键复制、Omnibox 历史联想、插件 `statusBadge` / `popover` 槽位、缩放、居中点阵画布与等比缩放模拟视口（`390×844` / `1280×800` / `1440×900`）、常驻下载列表按钮、DevTools 与工作台检查器开关。
  - 进入全屏设置或插件 `railPage` 时保留底层侧栏与网页保活，切回零重建。
- **7 层固定原生视窗槽位（[`layer-order.ts`](src/main/ui/layer-order.ts)）**：严格按照 `below → page → pageSecondary → devtools → shield → splitter → overlay` 顺序管理子视图并统一标准圆弧圆角（独立原生 `tooltip` 子窗口不占层槽），确保 `OverlayHost`（`⌘K` 与弹窗）、`PopoverHost`（地址栏联想、下载面板与插件浮窗）、三层 WebGL `InputShield`、分栏拖拽条 `splitter` 以及停靠式原生 `DevToolsHost`（`right` / `bottom` / `detach`）互不遮挡。
- **低检测面 CDP 与四级遥测总预算**：禁止长驻 `Runtime.enable` / `Network.enable`；Console 与 Network 日志全部走 Electron 原生 `console-message` 与 `webRequest` 事件并写入 WAL SQLite（`warren.db`，停机/休眠期间保留、仅 `env remove` 或按环境显式清理时删除）。严格执行**四级配额契约**：单次查询默认 `300` 条、单活跃标签每类 `300` 条、**单环境跨历史标签持久总预算 `6,000` 条 / 逻辑文本负载 `16 MiB` / `7 天`**（任一触顶即淘汰最旧记录，单字段 `<= 8 KiB` 截断）；支持在检查器一键清空当前环境诊断日志而不删除环境本身（SQLite 空闲页空间与 WAL 物理文件由 checkpoint / 定期增量 `PRAGMA incremental_vacuum` 回收）。CSS/XPath 解析一律跑在 `Page.createIsolatedWorld` 隔离世界内。
- **右侧随行工作台 & 6+N 设置中心**：按需展开的 `360px` 检查器抽屉包含 6 个内置面板（`events`、`snapshot`、`console`、`network`、`rules`、`storage`）与插件 `inspectorTab`；可搜索设置中心支持控件级直达高亮，配合 **4 套内置双模皮肤（共 8 组色板）× 12 色键**（`src/shared/skin.ts`）。

---

## 安全与数据边界

应用、插件与 Whistle 产生的一切数据收敛于统一根目录（`WARREN_HOME`，默认 `~/.warren`，由 [`src/main/paths.ts`](src/main/paths.ts) 与 [`bin/paths.mjs`](bin/paths.mjs) 对齐计算）：

```text
~/.warren/
├── app/                   # 桌面端壳层 Chromium userData
├── core/
│   ├── warren.db          # 唯一 SQLite WAL 数据库（环境、分组、历史、遥测、笔记、Flow、plugin_values）
│   ├── sessions/<env>/    # 每个 Environment 的独立持久化 Session 目录
│   ├── plugins/<id>/      # 已安装插件包代码（只读供 warren-plugin:// 供给）
│   └── plugin-data/<id>/  # 各插件独立隔离的 data.db（默认卸载保留，彻底卸载可清除）
├── runtime/
│   ├── envd.sock          # 本地 Unix Socket RPC 端点
│   └── runtime.json       # 随机 0600 鉴权 token
└── whistle/               # Whistle 共用根证书与实例注册表（WHISTLE_PATH）
```

- **插件秘密加密与无明文外泄通道**：通用插件声明为 `type: 'secret'` 的设置项经 `SecretCipher`（Electron `safeStorage`）加密落盘并配合 `secure_delete` + `VACUUM` 物理擦除。`warren plugin config <id> set <key> --stdin` **仅从 `stdin` 读取秘密**（拒绝明文 `argv`），桌面端经独立 `OverlayHost` 录入，受控页面填充由 `vault.fill` 权限门控（agent 通道无 `reveal` 明文接口）。
- **环境级 CA 验签与代理认证**：`EnvironmentConfig.trustedCa` 仅在对应环境的 `Session` 内通过 `X509Certificate.verify` 精确放行该 CA 签发的叶子证书；`app.on('login')` 找不到对应 host 的 `provider=proxy` 凭据时直接拒绝认证。
- **人类专属审批策略**：控制权策略（`controlPolicy`）与环境级 `approval` 规则**只能通过桌面端 UI IPC 修改**，不向 CLI/RPC 开放写入口。

---

## 插件体系（v4）

Warren 插件是独立 npm 包，清单声明在 `package.json#warren`（仅支持 `apiVersion: "4"`），完整 TypeScript 契约见 [`packages/plugin-sdk`](./packages/plugin-sdk/index.d.ts)，详细开发规范见 [`plugins/README.md`](./plugins/README.md)。

- **可强杀双子进程运行时**：无论是 `runtime: "sandbox"`（子进程内的受限 `node:vm`，无 `require` / `fs` / `process`）还是 `runtime: "host"`（独立 Node ESM 子进程），每次 `activate` / `command` / `rpc` 均受默认 `30_000ms` 超时强杀保护（`WARREN_PLUGIN_TIMEOUT_MS` 可调）。两者均用于契约约束与防误用，并非 OS 级恶意代码沙箱——请仅安装受信任插件。
- **8 种 Fail-Closed 挂载面**：零构建 ESM 前端（`warren-plugin://<id>/app.js`）通过 `register(app)` 复用宿主 `app.ui`、`app.shell` 与 `app.host`，支持 `railPage`、`settingsSection`、`inspectorTab`、`envAction`、`envBadge`、`popover`、`statusBadge` 与 `commandBarAction`。
- **Skill 自动聚合注入**：启用插件的 `SKILL.md` 与 `references/`（单插件上限 `32KB`）会自动索引进 Warren 主 Skill。

### 三层权限模型

单一事实源位于 [`src/shared/permissions.ts`](src/shared/permissions.ts)（共 `19` 项）：

| 层级 | 权限项 | 策略说明 |
|---|---|---|
| `granted` (`6`) | `environment.read`, `browser.dom.read`, `browser.screenshot`, `ui.mount`, `storage.write`, `rpc.serve` | 安装即授予 |
| `confirm` (`8`) | `environment.write`, `browser.navigate`, `browser.input`, `vault.fill`, `network.observe`, `network.fetch`, `storage.cookie.port`, `events.subscribe` | 须人工显式批准（`warren plugin grant` 或界面授权） |
| `denied` (`5`) | `browser.evaluate`, `storage.cookie.read`, `storage.cookie.write`, `process.spawn`, `filesystem.read` | **永久禁用**，即使在清单中声明也不会生效 |

### 官方离线任务卡与示例插件

打开设置 → **插件管理**，无需输入任何包源命令或连接外网 / 外部 `npm`，即可直接浏览两张随包离线（`.tgz`）官方任务卡，**先预览影响与权限再一键离线安装**（预览零副作用，安装后默认停用须人工显式授权启用）：

- **调试网络流量（Whistle，`runtime: "host"`）**：独立本地进程，HTTPS 抓包、受控规则与故障注入。
- **管理测试账号（Account Manager，`runtime: "sandbox"`，明文测试专用）**：测试/可丢弃开发账号填充与 2FA，安装预览与界面顶栏持续显示明文警示与 `type: 'secret'` 加密配置对比说明。

面向插件开发者的自定义 `path: / npm: / git:` 安装与「选择本地开发目录」入口完整保留在插件管理页下方的**开发者高级折叠区**中。

| 插件 | ID | 运行时 | 说明 |
|---|---|---|---|
| **Whistle 代理** | `com.warren.whistle` | `host` | 为每个环境托管独立 `whistle@2.10.16` 实例（`52` 条命令、`7` 处协同界面）：默认仅本机回环监听与全链路 AI 脱敏、HTTPS 抓包、`trafficSummary`、受控 `quickMock` / `injectFault` / `mapLocal` / `patchTraffic` 意图组、`toSnippet`、`ensureBound`、脱敏重放 Diff、cURL 导出与规则诊断。 |
| **账号管理** | `com.warren.accounts` | `sandbox` | 站点智能匹配、零手写选择器自动登录、多步 `autoLogin`、全量 PSL 与 RFC 6238 动态 TOTP（`19` 条命令、`5` 处界面）。**明确产品例外**：仅用于测试 / 可丢弃开发账号，按设计在独立 `plugin-data/com.warren.accounts/data.db` 明文存储并持续展示警示（通用插件秘密使用 `type: 'secret'` + `SecretCipher` / `safeStorage`，经 `--stdin` 或 `OverlayHost` 录入）；域名绑定采用 Agent-first（未配置时标记为 `unrestricted` 并经宿主独立安全浮层人工确认，已配置非空域名时宿主严格校验目标域名，非法域名输入拒绝保存）；`caller !== 'ui'` 禁操作 Person Space 且永不返回明文密码、TOTP 种子或明文用户名。 |
| **记忆** | `com.example.notes` | `sandbox` | 按环境或全局沉淀任务待办与上下文摘要（`9` 条命令、`5` 处界面）。 |
| **示例插件组** | `com.example.{login,cookies,hosty}` | `sandbox` / `host` | 演示 `vault.fill`、只搬运不返回 Cookie 值的 `storage.cookie.port` 受控通道以及 `host` 运行时用法。 |

```bash
# 安装并体验内置 Whistle 插件预设
warren plugin install path:plugins/whistle
warren plugin enable com.warren.whistle
warren plugin run com.warren.whistle presetPreview --input='{"storage":"<instance>","scenario":"test"}'
warren plugin run com.warren.whistle presetApply --input='{"storage":"<instance>","scenario":"test","expectedHash":"<preview-hash>"}'
```

---

## 目录结构与开发校验

```text
warren/
├── bin/                   Agent CLI 入口 (warren.mjs) 与分域子命令 (commands/*.mjs)
├── src/
│   ├── shared/            跨进程单一契约 (permissions.ts, plugin-host-api.ts, types/*.ts)
│   ├── main/              Electron 主进程 (env/, ui/, browser/, net/, plugins/, rpc/, store/)
│   ├── preload/           contextBridge 类型安全 IPC 桥
│   └── renderer/          React 19 + Vite 8 + Tailwind v4 + base-ui 桌面界面
├── packages/plugin-sdk/   @warren/plugin-sdk 类型声明与契约
├── plugins/               官方与示例插件 (whistle, account-manager, example-*)
├── skills/warren/         Warren 内置主 Skill 模板
├── tests/                 Node 单元测试 (tests/*.test.ts) + Vitest/happy-dom 无头 UI 测试 (tests/ui/)
├── scripts/               本地 fixture 服务、变更筛选测试脚本与回归套件
└── docs/                  架构演进计划、产品 PRD、UI 设计规范与项目交接
```

### 日常开发与 CI 门禁

```bash
npm run bootstrap:all             # 一键干净安装根目录与官方插件依赖并构建单文件产物
npm run verify:clean              # 干净环境全量安装并执行完整无头校验门禁
npm run check:changed             # 日常推荐：oxlint + prettier + tsc + 基于 git diff 的无头单测与 UI 测试
npm run test:ui                   # 仅跑无头 React UI 测试套件（Vitest + happy-dom）
npm run check                     # 全量无头门禁：插件依赖/文档/打包一致性、lint、format、typecheck、全量单测 & UI 测试、Vite 构建
npx tsc -p tsconfig.check.json    # 覆盖 src/、tests/ 与 @warren/plugin-sdk 的全量类型检查
```

### 文档索引

| 主题 | 文档 |
|---|---|
| 文档阅读顺序 | [`docs/README.md`](./docs/README.md) |
| 60→90+ 可信协作重构主计划 | [`docs/WARREN-TRUST-AND-DELIVERY-PLAN-2026-12-25.md`](./docs/WARREN-TRUST-AND-DELIVERY-PLAN-2026-12-25.md) |
| 架构决策与当前状态 | [`docs/HANDOFF.md`](./docs/HANDOFF.md) |
| 产品 PRD 与 CLI 契约 | [`docs/PRD.md`](./docs/PRD.md) |
| 技术选型与否决方案说明 | [`docs/TECH-STACK-RESEARCH.md`](./docs/TECH-STACK-RESEARCH.md) |
| 设计语言与组件契约 | [`docs/ui-design-language.md`](./docs/ui-design-language.md) |
| 插件开发指南与 SDK | [`plugins/README.md`](./plugins/README.md) · [`packages/plugin-sdk/README.md`](./packages/plugin-sdk/README.md) |
| 构建、签名与公证发布 | [`docs/RELEASE.md`](./docs/RELEASE.md) |

---

## 开源协议

本项目采用 [MIT License](./LICENSE) 开源协议。
