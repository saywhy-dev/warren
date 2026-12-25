> 继承根 [AGENTS.md](../../AGENTS.md) 全仓约束；本文件仅定义本域专属红线。

# src/main 主进程专属规范

## 1. 7 层原生视窗槽位

- 唯一权威为 `src/main/ui/layer-order.ts`，从底到顶固定为：`below → page → pageSecondary → devtools → shield → splitter → overlay`。
- 独立原生 `tooltip` 子窗口由 `src/main/ui/tooltip-host.ts` 管理，不占层槽；严禁业务模块直接调 `addChildView` 猜测层级。

## 2. Node ESM 三陷阱与别名边界

- `node --test` strip-only 直载 `.ts`，运行时相对导入必须带 `.ts` 后缀（`import type` 不限）。
- 禁止 TS 构造函数参数属性，统一写显式字段并在构造函数体赋值。
- 主进程与 `src/preload/` 禁用路径别名，统一使用相对路径；被测模块禁止顶层运行时 `import electron`，改用 `import type` 或工厂注入（参考 `src/main/net/ops.ts`）。

## 3. CDP 与页面动作铁律

- 禁止绕过 `src/main/browser/actionability.ts` 的 `runAction` / `checkActionable`；点击前必执行 `DOM.scrollIntoViewIfNeeded`。
- 调用 `DOM.pushNodesByBackendIdsToFrontend` 前必先调 `DOM.getDocument`。
- CSS/XPath 解析一律运行在隔离世界（`Page.createIsolatedWorld`，见 `src/main/browser/controller.ts`），禁向被控页写全局变量或 `data-*` 标记。
- `backendNodeId` 仅在同一 renderer 内唯一；跨源 iframe 必用 `Target.setAutoAttach`，禁 `Target.getTargets` 全扫。

## 4. 网络、协议、锁与遥测

- 禁调全局 `electron.net.fetch`（误走 `defaultSession`），请求必须绑定目标环境 `Session`。
- `warren-plugin://` 必须在建首窗前注册 `protocol.handle()` 且开启 `corsEnabled: true`，响应带 `access-control-allow-origin`。
- `withPluginLock` 为非重入锁，确认/授权弹窗必须置于锁外。
- 遥测 `webRequest` 过滤器必须写 `<all_urls>`（非 `'*'`）并整体包裹 `try/catch`。
- 预期内清理异常统一走 `src/shared/expected-error.ts` 的 `ignoreExpectedCleanupError(err, reason)`（7 枚举白名单，非预期必告警）；终端转义清理走 `src/shared/terminal-sanitize.ts`，严禁逆向引用 `bin/`。

## 5. 真机重启与探针要点

- 重启前必清理进程与占用端口：`pkill -f "electron-forge start"; pkill -f "node_modules/electron/dist"`，释放 `:5173` 并删除 `~/.warren/runtime/envd.sock` 与 `runtime.json`，确认残留进程数为 0 后再启动。
- 挂载探针：`node bin/warren.mjs call debug.layout`（判据 `viewVisible: true` 且 `viewport` 非默认）；DOM 核查用 `debug.rendererEval`。
