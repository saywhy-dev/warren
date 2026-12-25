---
name: whistle
description: 管理 Warren 环境的独立 whistle@2.10.16 代理，用于 HTTPS 抓包分析、Rules/Values/Presets 编排、受控 Mock/故障注入/本地映射及改参重放 diff；简单内置单条拦截请用 warren net。
---

# Whistle 代理插件（`com.warren.whistle`）

为每个 Warren 环境托管隔离的 `whistle@2.10.16` 实例（独立 `storage` 与端口、默认严格锁定 `127.0.0.1`、共用根证书）。操作全量通过 `warren plugin run com.warren.whistle <cmd>`（或对应 RPC）执行，**不回落到全局 `127.0.0.1:8899`**。

## 排障闭环（Golden Path）

1. **定位或一键建立绑定实例**：运行 `list` 检查已有实例（以 `storage` 字段标识）；需要零配置自动建立「一环境一独立实例」时优先调用 `ensureBound --env=<envId>`（内置 per-env 互斥锁，幂等完成 `fork/start -> bind -> doctor`）；也可手动 `fork` / `start` / `bind --env=<envId>`。
2. **先体检再配规则**：执行 `doctor --input='{"storage":"<id>"}'`，确认 `alive`、`httpsCapture`、`allowMultipleChoice`、`rootCa` 全部为 `true` 后再操作规则。
3. **验证规则与清理缓存**：改动规则前或规则疑未命中时，用 `ruleTest` 诊断具体 URL；改过 hosts / 映射后调 `clearDnsCache`。
4. **服务端过滤抓包**：优先带 `subUrl`、`type`、`statusCode`、`latest` 与 `count` 调 `traffic`，禁止全量拉取撑爆上下文。
5. **定位重放与清理收口**：从 `traffic` 返回条目读取 `entries[].entryId`，作为 `reqId` 传给 `replay`（设 `diff: true` 对比改参差异）、`toCurl`、`toSnippet`（`curl`/`fetch`/`playwright-route`/`playwright-expect`）或 `captureLink`；临时调试结束后执行 `clearIntents` 清空受控组，确认无关主规则未受影响。

```bash
warren plugin run com.warren.whistle ensureBound --env=<envId>
warren plugin run com.warren.whistle list
warren plugin run com.warren.whistle doctor --input='{"storage":"feat-a"}'
warren plugin run com.warren.whistle quickMock --input='{"storage":"feat-a","pattern":"https://api.example.com/v1/user","body":{"ok":true},"statusCode":200,"cors":true}'
warren plugin run com.warren.whistle patchTraffic --input='{"storage":"feat-a","pattern":"https://api.example.com/v1/","resMerge":{"flag":true},"resCors":"*"}'
warren plugin run com.warren.whistle injectFault --input='{"storage":"feat-a","pattern":"https://api.example.com/v1/","profile":"3g"}'
warren plugin run com.warren.whistle traffic --input='{"storage":"feat-a","subUrl":"/api/","latest":true,"count":20}'
warren plugin run com.warren.whistle toSnippet --input='{"storage":"feat-a","reqId":"<id>","target":"playwright-route"}'
warren plugin run com.warren.whistle clearIntents --input='{"storage":"feat-a","groups":["mock","fault","local","patch"],"removeValues":true}'
```

## 高层意图原语与规则选型

- 临时 Mock、延迟/限速/断网弱网故障、本地端口目录映射与局部头体改写，统一用 **`quickMock` (`warren-mock`)**、**`injectFault` (`warren-fault`，断网用 `enable://abort` 与 `profile: "3g"|"slow-4g"|"offline"`)**、**`mapLocal` (`warren-local`)**、**`patchTraffic` (`warren-patch`)**；同 `pattern` 幂等替换，绝不污染用户 `Default` 或业务规则组。
- 直接编辑持久化规则组或预设时（`ruleSet` / `presetApply`），必须先读取最新正文 `hash` 并传 `expectedHash` 防覆盖；写入后插件会自动校验正文 hash 与 `selected: true`，失败时回滚旧规则。

## 安全脱敏边界与导出限制

- `traffic` 条目默认不返回 `requestBodyRaw` / `responseBodyRaw`；`valueList` 默认 `includeValues: false`（仅返回摘要与 120 字符 `preview`）。
- `traffic`、`trafficSummary`、`trafficDetail`、`compose`、`replay`、`toCurl`、`toSnippet`、`captureLink`、`frames`、`agent`、`export`、`valueList`、`valueGet`、`ruleGet`、`rules` 在 **Agent 通道强制脱敏**（即便传入 `"includeSensitive": true` 也会被宿主收口为 `false`），敏感请求头、JSON/表单键、Bearer/Basic/JWT、Base64 文本载荷、URL 与错误文本统一替换为 `[REDACTED]`。Agent 通道 `compose` 与 `replay` 同时受 `lib/net-safety.mjs` SSRF 守卫保护（全通道永久硬拒 Whistle 管理域、云 IMDS 与实例自身端口；`replay` 拦截改写主机名指向回环/内网私有地址但放行原本就是 `127.0.0.1` 的未改主机重放）。Agent 通道 `traffic` 的 `payloadLimit` 强钳位 `256..32768`（默认 `4096`），`count` 强钳位 `1..50`；推荐优先调用 `< 4 KB` 的 `trafficSummary`，再按 `reqId` 调 `trafficDetail`。
- **`export` 双轨物理目录隔离**：Agent 通道（`caller !== 'ui'`）仅放行 `<WARREN_HOME>/artifacts/whistle`（含子目录）与系统 `os.tmpdir()` 的**严格子目录**（硬拒直接写 `os.tmpdir()` 根目录、代码仓、桌面及软链逃逸），且强制脱敏；UI 端人工导出默认明文（弹窗常驻不可折叠红色风险警告，可选勾选「仅导出脱敏版本」），允许桌面/下载等用户目录，但硬拒 `<WARREN_HOME>/artifacts`、`core`、`whistle`、当前代码仓目录、系统目录及 `~/.ssh` 等高敏目录。

## 按需查阅详细参数与全量命令

- 需要 `traffic` 全部过滤字段与 17 种 `type`、`replay` / `toCurl` / `toSnippet` / `captureLink` 示例、`agent` 平铺与命名空间别名、完整脱敏键名表或 52 条命令全量速查时，读取 [`references/commands-and-api.md`](references/commands-and-api.md) 或执行 `warren plugin run com.warren.whistle --help`。
