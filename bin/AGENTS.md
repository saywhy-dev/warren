> 继承根 [AGENTS.md](../AGENTS.md) 全仓约束；本文件仅定义本域专属红线。

# bin CLI 专属规范

## 1. 零第三方依赖独立分发

- `bin/` 随 App `extraResource` 独立分发，**100% 零第三方依赖、零 `src/` 导入**。
- 仅允许导入 `node:*` 内置模块与 `bin/` 目录内 `.mjs` 相对路径，由 `npm run check:docs` 与 `npm run check:deps` 静态扫描守门。
- 预期内清理异常统一走 `bin/expected-error.mjs` 的 `ignoreExpectedCleanupError(err, reason)`（与 `src/` / `plugins/whistle/` 三域同构、物理隔离）。

## 2. 命令真源与派发结构

- `bin/commands.mjs` 为全部命令组、子命令、顶层命令与帮助 Flag 的唯一真源，须与 `src/main/rpc/*.ts` 对齐并通过 `npm run check:docs`。
- 命令派发统一走表驱动子模块，禁止在入口堆砌单函数大 `switch`。

## 3. 输出格式化契约

- 所有输出必经 `bin/formatters.mjs` 的 `print(value, asJson, format)` 并显式传入 `format` 函数。
- 新增返回数组的命令必须同步补齐对应的行格式化函数，严禁输出 `undefined`。

## 4. 秘密输入与超时红线

- **秘密写入严禁走 `argv`**：一律只从 `stdin`（`--stdin`）读取，防秘密泄露至 `ps` 与 shell history；违规请求必拒并返回 `SECRET_ARGV_FORBIDDEN`。
- RPC 默认超时 60s（可用 `WARREN_TIMEOUT_MS` 覆盖），超时返回独立错误码 `TIMEOUT`。
