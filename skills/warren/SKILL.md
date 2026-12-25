---
name: warren
description: Operate Warren's isolated Person and Agent browser spaces to inspect accessibility snapshots, interact with SPAs, capture telemetry, or debug sites with per-environment proxies and credentials. Use when a task needs a persistent browser session, logged-in state, real rendering, or background UI automation; skip for stateless HTTP requests better served by curl or API unit tests.
---

# Warren

Warren 是本地隔离浏览器工作台。每个 **Environment** 拥有独立存储（Cookie、localStorage、登录态）、代理出口与两个共享身份但独立 Tab 集合的 **Space**：

- **Person Space**：人的工作区，永久由人控制，无需 lease。
- **Agent Space**：Agent 的工作区，写操作使用独立 lease。两者共用浏览会话且互不阻塞。

## 核心规则与边界

1. **显式寻址**：始终传 `<env>`。界面选中环境不等于拥有写权限（部分 `browser`/`notes` 命令可用 `WARREN_ENV` 缺省指定，多环境并发时仍显式传参）。
2. **仅操作 Agent Space**：只在 Agent Space 建 Tab 与读写页面。`--space=person` 与 `env takeover` 属于人工诊断入口，非用户明确要求不得调用。
3. **写操作持锁与托管收尾**：所有页面改动要求 Agent Space 有效 lease。**默认自动租约**：单条 CLI 命令省略 `--lease` 时自动获取并在命令结束后释放写锁、保留思考托管态（蒙层常驻不闪烁）；**整项浏览器任务全部完成后，调用 `warren env finish <env>` 结束 Agent 空间托管态并撤除蒙层**。**显式长租约**：多步独占需先 `warren env acquire <env> --json` 捕获 `leaseId`，后续每步（含 `batch`/`exec`）显式传 `--lease=<leaseId>`，长任务用 `warren env renew` 续期，结束用 `warren env release <env> --lease=<leaseId>`；切勿在 `acquire` 后执行漏传 `--lease` 的命令导致自锁 `ENV_BUSY`。首次需要人工批准时请在 Warren 窗口顶部横幅或巡检墙点击批准。当人从界面接管或收到 `CONTROL_REVOKED` / `ENV_BUSY` 时，停止写入并核对持锁方，禁止强抢。
4. **后台静默运行**：Warren 可关闭到托盘并在后台执行点击、键入与可见视口截图（CDP 拿不到 surface 时自动回退 `capturePage()`）。禁止调用 `open -a Warren`、`debug.focusWindow`、`app.focus` 或要求人切前台；仅 `fullPage`/`clip` 截图受后台 surface 可用性限制，失败时如实上报。
5. **CLI 环境即权威字典**：用 `warren help` 查全部命令与参数，用 `warren exec --capabilities` 查脚本 API，用 `warren methods` 查全部 RPC。不要凭记忆臆测未记录子命令或方法名。

## 起步与高效观察

自动租约快速开始（与 `docs/examples/quickstart-manifest.json` 同源，使用内置页 `warren://newtab`，不依赖外网）：

```bash
warren env list
warren env create quickstart --start-url=warren://newtab
warren env start quickstart
warren browser open quickstart warren://newtab --read
warren browser snapshot quickstart -i
warren env finish quickstart
```

多标签查看与清理：`warren tab list <env>`、`warren tab close <env> --agent-only`；大页面快照加 `-u --viewport` 或正文提取用 `warren browser read <env> --outline --links --data --content-boundaries`。

- **结构优先 + 默认动作变化回执**：`browser click/fill/select/...` 默认返回紧凑 **Action Delta**（URL/Title 变更、带新 `@N` 的增删改节点、过滤静态资源后的 API 摘要、新弹窗 `text:` 与未处理副作用；需要纯回执时加 `--no-changes`）。`browser snapshot <env> -i` 默认全页并附带视口滚动进度、长列表/连续禁用折叠与每会话首次 `# site-notes`/`# saved-flows` 注入；大页面加 `--viewport` 开启真视口过滤与屏外计数，加 `--no-fold` 展开全部项。`page.snapshot()` 返回结构对象 `{ url, title, nodes }`（截断须先 `JSON.stringify()`）。
- **多标签防串页与不可信输出安全**：并发或多标签场景用 `--tab=<t1|tabId>` 或 `--pin-tab` 锁定目标标签（标签被关闭时返回 `TAB_GONE` 不静默切页；误关可用 `warren tab reopen <env>` 恢复）。`snapshot`、`read` 与单步写动作 Delta 默认做终端转义净化并按 `--max-output=12000` 裁剪溢出至 `~/.warren/tmp/`；读取第三方网页正文时保留 `--content-boundaries` 随机 nonce 边界。`@N` ref 跨同容器重绘自动自愈，失败才重拍。
- **并发读取与短横线传值**：`browser read <env> <url1> <url2> --concurrency=4` 或 `--links=<pattern>` 默认在环境隔离离屏读池并发抓取（不扰动当前 Tab，加 `--list` 仅列链接）；`--data` 支持 `--block`/`--fields`/`--where`/`--limit` 切片。值以 `-` 开头时用 POSIX `--` 隔开（如 `warren browser fill <env> @2 -- "--dashed-value"`）。仅在确实需要排版或视觉验证时调用 `warren browser screenshot <env> --annotate`。

## 顺序互斥批处理与显式长租约

- **顺序互斥批处理（非原子，失败不回滚）**：`warren batch <env> --bail` 在单写者租约保护下按序串行下发并附带逐步状态摘要与 Action Delta 回执。**已执行步骤产生的页面或网络副作用不会回滚**；遇错或超时/断连（标记为结果未知）后，重试前须先 `warren browser snapshot` 或 `read` 核对当前页再续跑未执行步骤，切勿盲目重放含提交/上传/支付的整批脚本。
- **复杂条件逻辑或循环探索**用 `warren exec <env>`（自带跨调用持久化 `state`、原子 `checkpoint` 与内置 `help()`）。多步独占长任务按下方显式租约范式传 `--lease="$LEASE_ID"`：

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
warren exec --capabilities --detailed
```

- **高频排查、内置网络拦截与自动 Flow**：
  - 环境异常跑 `warren env doctor <env>`；页面报错看 `warren browser console <env>` 与 `warren browser network <env>`；页面性能/无障碍/React 树/仿真/导出可直接用 `warren browser vitals|a11y|react|set|webmcp|pdf <env>`，留证与对比用 `warren evidence capture <env>`、`warren browser diff <env>` 与 `warren shot diff`。
  - 轻量级单条请求 Mock/拦截/延迟/改头与 HAR 录放直接用内置 `warren net`（`rule add/remove`、`hits`、`body`、`passthrough`、`record`、`replay`）；需要完整 HTTPS 抓包分析、多规则组与改参重放时再用 Whistle 插件。
  - 常规操作期间会自动关联录制只读 GET 接口，可用 `warren flow steps <env>` 查看 `s3r1` 引用并用 `warren flow save <name> --env=<env> --output=s3r1 --param=q=shoes` 零模板固化复跑，跨回合站点坑用 `notes` 沉淀。
- **性能休眠与内存治理**：多环境长期运行可按需用 `warren system memory` 查按 PID 去重后的内存归因、`warren env hibernate <env>`（或 `--idle` 一键休眠空闲环境）与 `warren env wake <env>` 省内存、`warren env clear-cache [env]` 仅清 HTTP 磁盘缓存（保留登录态）、`warren system reclaim` 回收隐藏浮层进程。休眠释放浏览器进程，保留登录 Cookie / 会话存储与标签网址；唤醒时页面会重新加载，未提交的表单内容与页面临时 JS 状态可能丢失；有未提交编辑风险的页面会自动跳过后台休眠，CLI 手动休眠含未保存编辑的环境默认拒绝（`ENV_HAS_UNSAVED_EDITS`），需显式传 `--discard-unsaved` 确认放弃。

## exec 里有什么

VM 里的全局就这几个：`page`、`console`、`setTimeout`、`clearTimeout`、`emitResult`、`state`、`checkpoint`、`help`、`sleep`。**没有 `fs`、`require`、`process` 或网络模块**。

- `page` 与 `locator`、`mouse`、`keyboard` 提供 Playwright 子集操控与并发读取 `readAll`，实时能力清单以 `warren exec --capabilities --detailed` 或脚本内 `help()` 为准。
- `state` 为按环境隔离的持久内存对象（跨 `warren exec` 调用与超时/报错自动保留，环境停止或删除后自动清空，可用 `--reset-state` 手动重置）；大结果或跨会话进度用 `checkpoint` 原子落盘。
- `snapshot` 返回 `{ url, title, nodes }` 结构对象而非字符串（截断须先 `JSON.stringify`）；结构化输出用 `emitResult` 传回宿主，或用 `--out=result.json|jsonl|csv` 直接落盘。

没有 `context()`、`expect()`、`route()` 或 Playwright 风格 `setViewportSize()`（调整视口或设备仿真请用 `page.set({ viewport: { width, height } })` 或 `warren browser set <env> viewport ...`；请求拦截请用 `warren net`）。

## 凭据与隐私红线

```bash
warren browser detect-login <env>
```

- 「账号管理」插件（`com.warren.accounts`）仅用于测试 / 可丢弃开发账号（明文存于独立 `plugin-data/com.warren.accounts/data.db`）；通用插件秘密应声明为 `type: 'secret'`，通过 `SecretCipher`（系统 `safeStorage`）加密落盘并经 `--stdin` 或 `OverlayHost` 独立录入，受控页面填充由 `vault.fill` 权限门控（无 `reveal` 通道）。`storage.cookie.read` / `write` 永久禁用（仅受控 `storage.cookie.port` 允许元数据搬运）。
- 按下方已启用插件索引按需读取 `com.warren.accounts` Skill 后使用 `autoFill` / `fill` 受控填充；**`caller !== 'ui'` 禁操作 Person Space 且永不返回明文密码、TOTP 种子或明文用户名**；域名绑定为 Agent-first（未配置时允许填充并标未设域名限制，已配置非空域名时宿主严格校验目标域名且名单外报 `PATH_DENIED`，非法域名输入拒绝保存）。

## 会改变行为分支的错误码

仅列非自明或改变决策路径的错误；其余目标/超时错误见命令自带 `提示/建议` 与 `warren help`：

| 错误码 | 原因 | 正确处理 |
|---|---|---|
| `TARGET_STALE` | 导航或重绘导致 `@N` 失效 | 重新 `browser snapshot <env> -i` 取新 `@N` |
| `TARGET_AMBIGUOUS` / `TARGET_OCCLUDED` | 命中多元素，或被页面遮罩挡住 | 加 `>> nth=N` / 换具体 `@N`，或先关闭遮挡浮层 |
| `TARGET_NOT_FILLABLE` | 目标不是可输入或可选控件 | 用 `detect-login` 或 `snapshot -i` 重新定位真实控件 |
| `CONTROL_REVOKED` / `ENV_BUSY` | 人接管了环境，或已有显式/并发租约持锁 | 若是你本人 `acquire` 的锁请传 `--lease=<leaseId>` 或先 `env release`；否则停止写入核对持锁方或等待交还，切勿强抢 |
| `SPACE_FORBIDDEN` | Agent 请求或越权操作 `Person Space` | 去掉 `space: "person"`，仅操作 Agent Space |
| `PATH_DENIED` | 路径越界（系统/数据目录），或凭据域名不在已配置的白名单 | 传安全绝对路径；核对站点域，或用账号插件 `update` 补齐允许域名 |
| `ENV_NOT_VISIBLE` | 主窗切到设置/插件全屏页或开着浮层让出了视图 | 关闭浮层或切回环境页（非后台运行问题） |
| `ENV_HAS_UNSAVED_EDITS` | 休眠目标环境含未提交编辑或编辑状态未知 | 确认可放弃未提交表单内容与页面临时 JS 状态后再显式传 `--discard-unsaved`，或先完成提交/保存 |
| `TAB_GONE` | 固定或显式指定的标签已关闭（禁止静默切页） | 运行 `warren tab list <env>` 选择新标签或取消 `--tab` |
| `DIALOG_OPEN` | 页面存在未处理的原生弹窗（`alert`/`confirm`；Electron 原生不支持 `window.prompt`） | 先 `browser dialog <env> accept` 或 `dismiss` |
| `FLOW_AUTH_EXPIRED` / `FLOW_UNKNOWN_FIELD` | Flow 鉴权过期或过滤字段不存在 | 重新登录目标站点，或按报错列出的可用字段修正 `--where` |
| `CDP_BLOCKED` / `UNSUPPORTED_PAGE_API` | 超出干净 CDP 白名单或调用了不支持的 `page` 方法 | 改用 `page.evaluate`、脚本内 `help()` 或 `warren exec --capabilities --detailed` |

## 插件与自动注入索引

```bash
warren plugin list
warren plugin create <id> --template=ui-sandbox
warren plugin dev <dir>
warren plugin revoke <id> <perm...>
warren plugin run <id> <command> --env=<env> --input='{"k":1}'
warren plugin rpc <id> <method> --input='{"k":1}'
warren skills plugin <id>
warren skills refresh
warren help
warren methods
warren --skill --full
```

插件通过 `package.json#warren`（`apiVersion: "4"`）接入。仅在用户需要对应插件能力时安装或变更权限；启用插件的触发场景与手册路径会自动维护在下方围栏内：

<!-- warren:enabled-plugins:begin -->
当前为静态基线模板；运行 `warren --skill` 或同步本地 Skill（`warren skills refresh`）后，本区会自动列出全部已启用插件的触发场景与完整手册路径。
<!-- warren:enabled-plugins:end -->
