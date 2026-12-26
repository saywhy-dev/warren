> 继承根 [AGENTS.md](../AGENTS.md) 全仓约束；本文件仅定义本域专属红线。

# plugins 插件生态专属规范

## 1. 包清单与 CSP 红线

- 插件为独立 npm 包，清单位于 `package.json#warren`（`apiVersion: "4"`，`runtime: "sandbox" | "host"`），详见 `plugins/README.md` 与 `docs/PLUGIN-CAPABILITY-DESIGN.md`。
- 渲染层 CSP 锁定 `script-src 'self' warren-plugin:`，样式走 `warren.styles` 静态声明；**严禁添加 `unsafe-inline` 或 `unsafe-eval`**。
- 保持 `packages/plugin-sdk/index.d.ts`、`plugins/README.md` 与主进程能力清单同步（由 `npm run check:docs` 守门）。

## 2. 鉴权、污点与表单守卫

- 前端调用一律经 `capabilityToken` 鉴权，禁信任渲染侧自报的 `pluginId`。
- 非官方前端挂载污点 `hasUnofficialAppMounted` 在 `disable` 时严禁洗白。
- 插件 UI 切页或切实例必过 `dirtyGuard`；页面表单填充必校验 `expectedKey`。

## 3. `com.warren.accounts` 明文存储例外

- 仅 `com.warren.accounts` 允许将账号、密码、备注明文写入插件自身独立 `data.db`（不接 Vault）；按产品决策界面已隐藏常驻明文警告条与编辑器明文徽标（仅限测试 / 可丢弃开发账号的边界保留在目录说明与文档中）；**严禁扩散至 Vault、代理凭据或其他插件**。
- `caller !== 'ui'`（agent 通道）永不返回明文：`list` / `get` 仅给 `hasPassword` 与打码用户名，登录走 `fill`；`reveal` 仅对 `caller === 'ui'` 开放；`export` 需显式 `{"confirm":"plaintext"}`。

## 4. 官方插件构建约束

- `plugins/account-manager/server.js` 由 `scripts/build-account-manager.mjs` 从 `plugins/account-manager/src/` 合成，**禁止手改 `plugins/account-manager/server.js`**。
- `plugins/account-manager/src/` 内 `.js` 禁止使用 `require` / 动态 `import()` / 聚合 `export {}` / 跨文件同名顶层符号 / 孤立文件。
- 修改官方插件后必跑 `npm run build:account-manager && npm run pack:official-plugins`。
