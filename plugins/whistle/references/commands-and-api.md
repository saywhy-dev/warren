# Whistle 插件详细参考与全量命令（`com.warren.whistle`）

仅在需要查 `traffic` 精细过滤字段、重放/导出链接/代码片段具体参数、官方 Agent API 别名或全部 52 条命令速查时读取本文件；常规字段查看可运行 `warren plugin run com.warren.whistle <cmd> --help`。

## 全量 52 条命令速查（CLI `plugin run` 与前端 `rpc` 同源）

| 域 | 命令 |
|---|---|
| 实例与环境 | `list`、`fork`、`start`、`stop`、`remove`、`bind`、`ensureBound`、`unbind`、`open` |
| 规则与诊断 | `rules`、`ruleGet`、`ruleSet`、`ruleToggle`、`ruleRemove`、`ruleValidate`、`ruleDiff`、`ruleTest`、`ruleCompose`、`clearDnsCache`、`doctor` |
| 预设与 Profile | `presetList`、`presetGet`、`presetPreview`、`presetApply`、`presetSave`、`presetDelete`、`presetImport`、`presetExport`、`profileGet`、`profileClear` |
| Values 数据区 | `valueList`、`valueGet`、`valueSet`、`valueRemove`、`valueRename` |
| 受控调试意图 | `quickMock`、`injectFault`、`mapLocal`、`patchTraffic`、`clearIntents` |
| 抓包与 Agent API | `traffic`、`trafficSummary`、`trafficDetail`、`compose`、`replay`、`toCurl`、`toSnippet`、`captureLink`、`frames`、`export`、`agent`、`agentStatus` |

## 常用意图与参数形状

- `ensureBound`: `environmentId?, storage?, port?`（per-env 内存互斥锁防并发重复 fork；幂等执行 `fork/start -> bind -> doctor`）。
- `quickMock`: `storage, pattern, body, contentType?, statusCode?, delayMs?, cors?, headers?, name?, append?`（对象 `body` 写入 `warren-mock-*` Value；含空格 `headers` 自动拆成 `.headers.json` Value）。
- `injectFault`: `storage, pattern, profile?: "3g"|"slow-4g"|"offline", abort?, abortPhase?: "req"|"res", delayMs?, reqDelayMs?, speedKbps?, statusCode?, disableCache?, disableEncoding?, append?`（断网使用真实协议 `enable://abort` / `abortReq` / `abortRes`）。
- `patchTraffic`: `storage, pattern, reqHeaders?, resHeaders?, reqMerge?, resMerge?, resReplace?, urlParams?, resCors?: true|"enable"|"*", statusCode?, method?, name?, append?`（写入 `warren-patch` 组与 `warren-patch-*` Values）。
- `mapLocal`: `storage, pattern, targetPort?, targetHost?, targetUrl?, localDir?, protocol?, append?`。
- `clearIntents`: `storage, groups?: ["mock", "fault", "local", "patch"], removeValues?`（`removeValues: true` 同时清理 `warren-mock-*` 与 `warren-patch-*` 前缀）。
- `toSnippet`: `storage, reqId, target: "curl"|"fetch"|"playwright-route"|"playwright-expect", includeSensitive?`（Agent 强制脱敏，JS 字符串均经 `JSON.stringify` 安全序列化）。

## `traffic` 服务端过滤

实例基于 Whistle `2.10.16` Agent API（2.10.7+）优先走 `/cgi-bin/sessions` 服务端过滤：

```bash
warren plugin run com.warren.whistle traffic --input='{
  "storage": "a",
  "type": "JSON",
  "subUrl": "/api/v1/",
  "method": ["GET", "POST"],
  "statusCode": [500, 502, 504],
  "latest": true,
  "count": 20
}'
```

- `type` 支持：`JSON`、`HTML`、`CSS`、`JS`、`Font`、`Img`、`Media`、`WS`、`SSE`、`Tunnel`、`Wasm`、`Mock`、`Rules`、`Import`、`Composer`、`Error`、`captureError`。
- 支持头过滤：`reqHeader: {"name":"x-request-id","subValue":"abc"}`、`resHeader: {"name":"content-type","subValue":"json"}`。
- 增量游标：`startId` / `startTime`（兼容 `lastRowId` / `dumpCount`）。
- 每条返回附带 `entryId`、`timings: { dns, connect, ttfb, download, total }`（毫秒）及 `matchedRules: [{ protocol, matcher, raw }]`。

## `replay`、`toCurl`、`captureLink` 与官方 `agent`

```bash
# 从 entries[].entryId 取值传给 reqId
warren plugin run com.warren.whistle replay --input='{
  "storage": "a",
  "reqId": "1784905385300-003",
  "headers": {"x-canary": "1"},
  "times": 1,
  "diff": true
}'

warren plugin run com.warren.whistle toCurl --input='{"storage": "a", "reqId": "1784905385300-003"}'

warren plugin run com.warren.whistle captureLink --env=<envId> --input='{
  "storage": "a",
  "type": "Error",
  "name": "auth-500-trace",
  "open": true
}'
```

- `agent` 同时支持平铺方法名（`isEnabledHTTPS`、`setEnableHTTPS`、`getRootCA`、`createFile`、`getFile`、`createUrl`）与命名空间别名（`https.isEnabled`、`files.create`、`network.createUrl`、`values.remove`、`values.rename` 等）。

## 默认脱敏字段清单与导出目录双轨隔离

以下请求头、JSON/表单键、Bearer/Basic/JWT 令牌、Base64 文本载荷、URL 及错误文本均默认脱敏为 `[REDACTED]`（白名单放行 `token_type`/`token_count`/`total_tokens`/`content-type`/`content-length`/`accept`/`user-agent` 等非秘密元数据）：
- HTTP 头：`Authorization`、`Proxy-Authorization`、`Cookie`、`Set-Cookie`、`X-CSRFCode`、`X-CSRF-Token`、`X-Xsrf-Token`、`Saas-Token`、`saas_token`、`X-Api-Key`、`X-Auth-Token`、`X-Access-Token`、`X-Session-Token`、`Private-Token`、`X-Amz-Security-Token`、`X-OpenAI-Api-Key`、`X-Anthropic-Api-Key`、`X-Whistle-Special-Auth`。
- JSON / 表单 / URL 键：`authorization`、`cookie`、`password`、`passwd`、`pwd`、`secret`、`client_secret`、`csrfToken`、`csrf`、`xsrf`、`saasToken`、`accessToken`、`refreshToken`、`id_token`、`private_token`、`ticket`、`apiKey`、`token`、`session`、`sessionid`、`jsessionid`、`jwt`、`credential`、`signature`。
- **双轨 `export` 目录**：
  - **Agent 通道（`caller !== 'ui'`）**：强制脱敏，且仅允许写入 `<WARREN_HOME>/artifacts/whistle`（含子目录）或 `os.tmpdir()` 的**严格子目录**（拒写 `os.tmpdir()` 根及任何代码仓/桌面/软链逃逸）。
  - **UI 通道（`caller === 'ui'`）**：默认导出明文并显示常驻不可折叠红色风险警告（可选「仅导出脱敏版本」）；允许桌面/下载等用户目录，但硬拒 `<WARREN_HOME>/artifacts`、`core`、`whistle`、当前代码仓目录、系统目录及 `~/.ssh`/`~/Library/Keychains` 等高敏目录。
