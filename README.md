<div align="center">

<img src="./assets/icon.png" width="84" height="84" alt="Warren" />

<h1>Warren</h1>

<p><strong>An agent-first isolated browser workbench where you and coding agents share login state across separate Person and Agent spaces.</strong></p>

<p>Every environment keeps its own Chromium storage, proxy egress, and CA trust boundary under single-writer lease control. Native macOS app with a zero-dependency CLI. Licensed under MIT.</p>

<p>
  <a href="https://github.com/saywhy-dev/warren/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/saywhy-dev/warren/actions/workflows/ci.yml/badge.svg" height="20" /></a>
  <img alt="Electron 45.5" src="./assets/badges/electron.svg" height="20" />
  <img alt="Node.js 24+" src="./assets/badges/node.svg" height="20" />
  <img alt="TypeScript 7.1.2" src="./assets/badges/typescript.svg" height="20" />
  <a href="#quick-start"><img alt="Platform: macOS" src="./assets/badges/platform.svg" height="20" /></a>
  <a href="./LICENSE"><img alt="License: MIT" src="./assets/badges/license.svg" height="20" /></a>
</p>

<p>
  <strong>English</strong>
  &nbsp;·&nbsp;
  <a href="./README.zh-CN.md">简体中文</a>
  &nbsp;·&nbsp;
  <a href="#quick-start">Quick start</a>
  &nbsp;·&nbsp;
  <a href="#walkthrough">Walkthrough</a>
  &nbsp;·&nbsp;
  <a href="#cli-and-agent-workflow">CLI</a>
  &nbsp;·&nbsp;
  <a href="#security-privacy-and-isolation">Security</a>
  &nbsp;·&nbsp;
  <a href="#plugin-system">Plugins</a>
  &nbsp;·&nbsp;
  <a href="#architecture-and-quality-gates">Architecture</a>
  &nbsp;·&nbsp;
  <a href="#repository-layout">Layout</a>
  &nbsp;·&nbsp;
  <a href="./docs/README.md">Docs</a>
</p>

<br />

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/screenshots/hero-workbench-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="./docs/screenshots/hero-workbench-light.png" />
  <img alt="Warren workbench showing grouped environments, an isolated staging console, and the right-hand accessibility snapshot inspector" src="./docs/screenshots/hero-workbench-dark.png" width="100%" />
</picture>

<sub><em>Main workbench (adapts to GitHub Light and Dark): grouped environments on the left, an isolated Chromium session in the center, and a live 62-node accessibility snapshot inspector on the right.</em></sub>

</div>

---

## Why Warren

A *warren* is a network of burrows: one connected system where each burrow has its own entrance and exit.

Most browser-automation tools fall into two camps: headless scripts you cannot watch or take over mid-flight, or anti-detect managers built around spoofed browser fingerprints. Warren keeps real Chromium environments in a single desktop workbench so you can delegate tasks to coding agents, see every action target clearly, and step in without losing your own tabs.

### How a typical workflow runs

1. **Create an isolated environment.** Give a project its own Chromium `Session` (cookies, storage, cache), egress proxy, and optional per-environment CA certificate.
2. **Keep human and agent tabs apart.** Stay inside **Person Space** while agents work in **Agent Space** under single-writer lease control. Shared cookies avoid redundant logins; separate tab lists prevent accidental clicks.
3. **Delegate over the native CLI.** Run `warren` commands from any coding agent without MCP server boilerplate. Omit `--lease` for automatic per-command locking inside a managed session, or pass `--lease` for multi-step exclusive runs.
4. **Inspect, take over, or recover.** Watch the native WebGL2 shield track targets in real time, review non-atomic `batch` receipts before retrying, or click **Take Over** to drop the agent lock immediately.

---

<a id="quick-start"></a>

## Quick start

### 1. Install the macOS app (no system Node required)

Download `Warren-<version>-arm64.dmg` or `Warren-darwin-arm64-<version>.zip` from [GitHub Releases](https://github.com/saywhy-dev/warren/releases) (Apple Silicon `darwin-arm64`).

- **Signed and notarized stable releases.** Official `refs/tags/v*` CI releases require Developer ID signing, Hardened Runtime, notarization, DMG stapling, and `SHA256SUMS.txt` verification (missing secrets abort the build). Drag `Warren.app` into `/Applications` and launch directly.
- **One-click bundled `warren` CLI.** Open **Settings → Agent & Approval** to install the launcher at `~/.local/bin/warren`. It runs `Contents/Resources/bin/warren.mjs` inside the signed app via `ELECTRON_RUN_AS_NODE=1` with RPC protocol version handshaking and one-click link repair after moving or updating the app.

### 2. First agent loop (automatic lease)

Every mutation explicitly names `<env>`; selecting an environment in the sidebar never grants implicit write access. The snippet below matches [`docs/examples/quickstart-manifest.json`](./docs/examples/quickstart-manifest.json) and runs offline against `warren://newtab`:

```bash
warren env create quickstart --start-url=warren://newtab
warren env start quickstart

# Automatic lease: omits --lease, releases the write lock per command, keeps the managed session
warren browser open quickstart warren://newtab --read
warren browser snapshot quickstart -i

# End the managed agent session and dismiss the shield
warren env finish quickstart
```

When approval is required, confirm from the top banner or fleet wall inside Warren (denial exits immediately).

<details>
<summary>Run from source (requires macOS Apple Silicon and Node.js &gt;= 24)</summary>

```bash
git clone https://github.com/saywhy-dev/warren.git && cd warren
npm run bootstrap:all     # installs root and official plugin deps, builds bundles and offline .tgz archives
npm start                 # launches Electron Core and ~/.warren/runtime/envd.sock
```

In a second terminal (optionally run `npm link` once to put `warren` on `PATH`):

```bash
warren env status
warren env list
warren help
```

For multi-step exclusive tasks, capture `leaseId` from `warren env acquire --json` and pass `--lease="$LEASE_ID"` on every write command (including `batch` and `exec`) to avoid self-locking with `ENV_BUSY`:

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

To build local unsigned `-preview` packages, stop `npm start` first (both write `.vite/`) and run `WARREN_RELEASE_CHANNEL=preview npm run make`. See [`docs/RELEASE.md`](./docs/RELEASE.md) for signing credentials and release promotion gates.

</details>

---

<a id="walkthrough"></a>

## Workspace walkthrough

### Slow-flow WebGL2 native AI shield

When an agent controls `Agent Space`, Warren attaches a transparent native `InputShield` view above the live page. It renders a slow-flow WebGL2 light field, a gradient agent cursor, a target lock-on box (`@2 Promote Canary`), and a bottom Liquid Glass pill with step count, elapsed time, **Take Over**, and **Finish**—with zero DOM injection into the target site.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/screenshots/agent-shield-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="./docs/screenshots/agent-shield-light.png" />
  <img alt="Warren WebGL2 native AI shield showing target lock-on box over Promote Canary button and bottom control pill in Dark and Light modes" src="./docs/screenshots/agent-shield-dark.png" width="100%" />
</picture>

### Fleet wall for multi-environment supervision (`⌘E`)

Monitor all environments grouped by state—needs human action, active agent sessions, running idle, and hibernated/stopped. Thumbnails, status copy, enter, and takeover actions bind to the same `PageKey`, so an empty Agent Space never silently shows a Person tab.

<img alt="Warren Fleet Wall grouping active agent sessions and idle environments with one-click takeover and hibernate controls" src="./docs/screenshots/fleet-wall.png" width="100%" />

### Docked DevTools, inspector, and simulated viewports

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/devtools-bottom-workbench.png"><img src="./docs/screenshots/devtools-bottom-workbench.png" width="100%" alt="Bottom-docked Chrome DevTools with drag splitter and right Network Inspector" /></a>
      <br />
      <strong>Bottom DevTools &amp; 3-pane coexist</strong>
      <br />
      <sub>Native Chrome DevTools docks on the bottom with a draggable splitter while the right 360 px Network Inspector stays open and reports the live per-environment telemetry budget.</sub>
    </td>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/simulated-viewport-mobile.png"><img src="./docs/screenshots/simulated-viewport-mobile.png" width="100%" alt="Centered 390x844 mobile simulated viewport on recessed dotted canvas" /></a>
      <br />
      <strong>Centered simulated viewport</strong>
      <br />
      <sub>Presets (<code>390×844</code>, <code>1280×800</code>, <code>1440×900</code>) center on a dotted canvas with real-time CDP scale fit and a one-click reset pill.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/command-palette.png"><img src="./docs/screenshots/command-palette.png" width="100%" alt="Global Command Palette (⌘K) floating inside transparent OverlayHost" /></a>
      <br />
      <strong>Global command palette (<code>⌘K</code>)</strong>
      <br />
      <sub>Launch via <code>⌘K</code> or the top-right titlebar trigger; pre-warmed transparent <code>OverlayHost</code> floats above live pages for switching environments, groups, settings, and plugin actions.</sub>
    </td>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/settings-appearance.png"><img src="./docs/screenshots/settings-appearance.png" width="100%" alt="Settings center appearance modes and 4 built-in 12-color skins" /></a>
      <br />
      <strong>Appearance &amp; 12-key skin engine</strong>
      <br />
      <sub>Switch Dark, Light, or System alongside four color-only skins (Neutral, Cool Slate, Warm Ink, Pitch Black) and live JSON overrides without altering layout tokens.</sub>
    </td>
  </tr>
</table>

### Real-time memory governance

Track PID-deduplicated memory across page renderers, plugins, shell views, and GPU processes. Hibernate idle environments while preserving login cookies/session storage and tab URLs; waking reloads pages, so unsaved form inputs and temporary JS state may be lost. Background hibernation automatically skips tabs with unsaved edits, while manual CLI hibernation requires `--discard-unsaved`.

<img alt="Warren Performance and Memory settings with PID-deduplicated attribution and eco, balanced, and performance policy presets" src="./docs/screenshots/settings-memory.png" width="100%" />

### Official plugins in action

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/accounts-od2-approval.png"><img src="./docs/screenshots/accounts-od2-approval.png" width="100%" alt="OD-2 eight-tuple approval dialog for unrestricted account fill beside Account Manager inspector tab" /></a>
      <br />
      <strong>Account Manager · OD-2 approval</strong>
      <br />
      <sub>In <code>com.warren.accounts</code> (<code>0.2.0</code>), filling an unbound (<code>unrestricted</code>) test account triggers the host-owned <code>OverlayHost</code> confirmation card with full origin, frame ID, space, tab ID, and fields—even under <code>auto</code> policy. The inspector manages test accounts and live TOTP codes without returning plaintext secrets to agents.</sub>
    </td>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/whistle-proxy-workbench.png"><img src="./docs/screenshots/whistle-proxy-workbench.png" width="100%" alt="Whistle proxy workbench bound to loopback 127.0.0.1:8900 with isolated warren-mock rule group" /></a>
      <br />
      <strong>Whistle Proxy · Rules &amp; capture</strong>
      <br />
      <sub><code>com.warren.whistle</code> (<code>0.3.2</code>) runs an isolated <code>whistle@2.10.16</code> instance on loopback (<code>127.0.0.1:8900</code>) with HTTPS capture, isolated <code>warren-mock</code> / <code>warren-fault</code> / <code>warren-local</code> / <code>warren-patch</code> rule groups, diff, and <code>ruleTest</code> diagnostics.</sub>
    </td>
  </tr>
</table>

---

<a id="cli-and-agent-workflow"></a>

## CLI and agent workflow

`warren` (`bin/warren.mjs`) is a zero-dependency Node client talking to the running Core over `~/.warren/runtime/envd.sock`. Page text is scrubbed of terminal escape sequences, capped at `--max-output` (`12000` characters by default, spilling overflow to `~/.warren/tmp/`), and optionally wrapped with randomized `--content-boundaries` nonces.

| Group | Subcommands | Purpose |
| :--- | :--- | :--- |
| `env` | `list`, `status`, `create`, `start`, `stop`, `hibernate`, `wake`, `remove`, `update`, `select`, `acquire`, `renew`, `release`, `finish`, `takeover`, `egress`, `doctor`, `move`, `reorder`, `clear-cache` | Lifecycle, proxy/CA updates, leases, hibernate guards, protocol check |
| `group` / `tab` | `group`: `list`, `create`, `rename`, `remove`, `collapse` · `tab`: `list`, `new`, `select`, `close`, `reopen` | Sidebar grouping and per-space tab control |
| `browser` | `open`, `back`, `forward`, `reload`, `snapshot`, `read`, `find`, `get`, `is`, `diff`, `click`, `dblclick`, `fill`, `type`, `press`, `hover`, `focus`, `check`, `uncheck`, `select`, `drag`, `drop`, `scroll`, `scrollintoview`, `upload`, `download`, `wait`, `dialog`, `eval`, `frame`, `pdf`, `set`, `webmcp`, `vitals`, `a11y`, `react`, `info`, `events`, `console`, `network`, `screenshot`, `highlight`, `detect-login` | Isolated-world CDP actions, AXTree snapshots, diagnostics, PDF/screenshot capture |
| `batch` / `exec` | `batch <env>` (`--bail`, `--no-changes`) · `exec <env>` (`--capabilities`) | Non-atomic sequential batch with step-range receipts; restricted `node:vm` scripts |
| `net` | `rules`, `rule`, `hits`, `body`, `passthrough`, `record`, `replay` | Per-environment mocks, blocks, redirects, HAR record/replay |
| `notes` / `flow` | `notes`: `get`, `set`, `append`, `list`, `rm` · `flow`: `steps`, `save`, `run`, `list`, `show`, `rm` | Per-domain notes injected into snapshots and read-only GET flows |
| `extension` / `shot` | `extension`: `list`, `add`, `remove` · `shot diff` | Unpacked extension management and pixel-level image diff |
| `plugin` / `skills` | `plugin`: `list`, `install`, `create`, `dev`, `doctor`, `pack`, `safe-mode`, `update`, `enable`, `disable`, `uninstall`, `grant`, `revoke`, `reload`, `status`, `logs`, `commands`, `config`, `skill`, `skill-exposure`, `rpc`, `run` · `skills`: `install`, `status`, `refresh`, `plugin` | Plugin 3.0 lifecycle, diagnostics, packing, safe mode, skill sync |
| `system` / meta | `system`: `memory`, `reclaim` · `events`, `evidence`, `methods`, `call`, `help`, `--skill`, `--version` | Memory attribution, shell reclaim, live RPC introspection |

<details>
<summary>Restricted <code>warren exec</code> and skill synchronization examples</summary>

`warren exec` runs scripts in a `node:vm` context without `process`, `require`, `fs`, or raw sockets:

```bash
warren exec quickstart <<'JS'
await page.goto('warren://newtab');
const snap = await page.snapshot();
emitResult({ url: snap.url, count: snap.nodes.length });
JS
warren exec --capabilities
```

Sync the synthesized Warren manual (including enabled plugin skills) to local agent directories:

```bash
warren skills status
warren skills refresh
warren --skill --base-only
```

</details>

---

<a id="security-privacy-and-isolation"></a>

## Security, privacy, and isolation

- **Per-environment proxy and CA isolation.** Each environment binds its own Chromium `Session`. `trustedCa` verifies leaf certificates with `X509Certificate.verify` inside that session only; proxy authentication refuses missing credentials rather than failing open.
- **POSIX `namei` symlink guard.** [`src/main/browser/policy.ts`](./src/main/browser/policy.ts) walks path segments step by step with `lstatSync`/`readlinkSync` (no upfront `path.normalize()`), blocking dangling-symlink escapes, `..` traversal, and symlink loops with `PATH_DENIED`.
- **Full-pipeline Whistle redaction (OD-5).** [`plugins/whistle/lib/redact.mjs`](./plugins/whistle/lib/redact.mjs) scrubs URLs, headers, cookies, Bearer/Basic/JWT tokens, JSON, forms, multipart, GraphQL, SSE, Socket.IO, compressed payloads, WebSocket frames, rules, and error strings before returning data to agents or writing exports.
- **Loopback default and LAN SSRF guard (OD-3).** Whistle starts with `-H 127.0.0.1 --no-prev-options`. Enabling `allowLanListen` requires explicit approval via `OverlayHost`, generates random credentials passed via a `0o600` config file (never CLI `argv`), and enforces shadow rules plus socket-level SSRF blocking (`lan-ssrf-middleware.cjs` / `ip-cidr-guard.cjs`) against host loopback, cloud IMDS, and Whistle admin origins.
- **OD-2 unrestricted fill approval.** Unbound accounts in `com.warren.accounts` carry `domainRestriction: 'unrestricted'` and require an eight-tuple one-time approval ticket in `OverlayHost` (`account.unrestrictedFill`), regardless of `auto` or `trusted-ui` mode. Cross-origin exemptions and `Person Space` fills from `caller !== 'ui'` are denied.
- **Encrypted secrets and `plugins.revoked`.** Generic plugin `type: 'secret'` settings are encrypted via `safeStorage` (`SecretCipher`) with `secure_delete` erasure; CLI accepts secrets strictly through `--stdin` (never `argv`), with no plaintext `reveal` channel for agents. Individual revocations in `plugins.revoked` override global `pluginPolicy: 'auto'`.
- **Human-only governance.** `controlPolicy` and per-environment `approval` rules can only be mutated via desktop IPC, never via CLI or RPC.
- **Four-tier telemetry budget.** Native `console-message` and `webRequest` telemetry persists in WAL SQLite (`warren.db`) without keeping `Runtime.enable` or `Network.enable` attached: `300` rows per query by default, `300` rows per active tab per category, and a persistent per-environment budget of `6,000` rows / `16 MiB` text payload / `7 days` across active and historical tabs (oldest evicted first; individual fields capped at `<= 8 KiB`).

---

<a id="plugin-system"></a>

## Plugin system (3.0, `apiVersion: "4"`)

Plugins are standalone npm packages declaring metadata under `package.json#warren`, typed by [`@warren/plugin-sdk`](./packages/plugin-sdk/index.d.ts). See [`plugins/README.md`](./plugins/README.md) for the authoring contract.

- **Killable subprocess runtimes.** Both `runtime: "sandbox"` (restricted `node:vm` worker) and `runtime: "host"` (full Node ESM worker) run in separate child processes with a default `30_000ms` timeout (`WARREN_PLUGIN_TIMEOUT_MS`). Neither runtime is an OS-level malware sandbox; install only trusted packages.
- **Safe mode and crash-loop protection.** Trigger `--safe-mode`, `WARREN_SAFE_MODE=1`, `<WARREN_HOME>/safe-mode.json`, or `warren plugin safe-mode on|off|status`. [`src/main/startup-safety.ts`](./src/main/startup-safety.ts) auto-enters safe mode after two consecutive unready boots via `boot-sentinel.json` without modifying `plugins.enabled`, and trips per-plugin breakers after two crashes within 10 seconds.
- **APFS CoW snapshots and dual rollback.** Before upgrading a plugin, [`src/main/plugins/installer-snapshot.ts`](./src/main/plugins/installer-snapshot.ts) runs `PRAGMA wal_checkpoint(TRUNCATE)` and clones `plugin-data/<id>` with `cp -cRp` (falling back to `cp -Rp`). If activation fails inside the 3-second health window, it closes handles, clears stale `-wal`/`-shm`, and atomically restores both code and data.
- **Offline catalog, `doctor`, and `pack`.** [`scripts/pack-official-plugins.mjs`](./scripts/pack-official-plugins.mjs) builds deterministic SHA-256-verified `.tgz` archives for `com.warren.whistle` and `com.warren.accounts`; pure-Node `bin/lib/tar-pack.mjs` powers `warren plugin doctor` and `warren plugin pack`. Temporary clone/unpack directories strip `.npmrc` and `.yarnrc*` before install.

### Three-tier permission model

Single source of truth in [`src/shared/permissions.ts`](./src/shared/permissions.ts) (`19` permissions total):

| Tier | Permissions | Policy |
| :--- | :--- | :--- |
| `granted` (`6`) | `environment.read`, `browser.dom.read`, `browser.screenshot`, `ui.mount`, `storage.write`, `rpc.serve` | Granted on install |
| `confirm` (`8`) | `environment.write`, `browser.navigate`, `browser.input`, `vault.fill`, `network.observe`, `network.fetch`, `storage.cookie.port`, `events.subscribe` | Requires explicit grant or approval |
| `denied` (`5`) | `browser.evaluate`, `storage.cookie.read`, `storage.cookie.write`, `process.spawn`, `filesystem.read` | Permanently blocked even if declared |

### Official and example plugins

| Plugin | ID | Runtime | Highlights |
| :--- | :--- | :--- | :--- |
| **Whistle Proxy** | `com.warren.whistle` (`0.3.2`) | `host` | Isolated `whistle@2.10.16`, `52` commands, `7` UI surfaces, loopback default, OD-3 LAN SSRF guard, OD-5 full redaction, `quickMock` / `injectFault` / `mapLocal` / `patchTraffic`, replay diff, cURL/code snippets |
| **Account Manager** | `com.warren.accounts` (`0.2.0`) | `sandbox` | `19` commands, `5` UI surfaces, full PSL matching, `autoLogin`, RFC 6238 TOTP. **Explicit plaintext exception**: disposable test/dev accounts only, stored unencrypted in its isolated `plugin-data` `data.db`. Agent-first three-state domain binding; `caller !== 'ui'` never receives plaintext passwords, TOTP seeds, or usernames |
| **Examples** | `com.example.{cookies,hosty}` | `sandbox` / `host` | Reference plugins for metadata-only `storage.cookie.port` and host runtime |

<img alt="Warren Settings Plugins page displaying the bundled offline official plugin catalog for Whistle Proxy and Account Manager with zero errors" src="./docs/screenshots/settings-plugins.png" width="100%" />

<sub><em>Settings → Plugins loading the bundled offline official catalog (<code>com.warren.whistle@0.3.2</code> · <code>3.83 MB</code>, <code>com.warren.accounts@0.2.0</code> · <code>146.1 KB</code>) directly from <code>.vite/build/main.cjs</code> with zero errors, runtime risk warnings, and zero-side-effect preview triggers.</em></sub>

---

<a id="architecture-and-quality-gates"></a>

## Architecture and quality gates

```mermaid
flowchart TB
  subgraph Clients["Clients"]
    direction LR
    CLI["Agent CLI (Zero Deps)<br/>bin/warren.mjs · batch · exec"]
    UI["React 19 Shell<br/>2-Row Chrome · Inspector · Settings"]
  end

  CLI -->|"Unix Socket + 0600 Token<br/>~/.warren/runtime/envd.sock"| RPC["RPC_REGISTRY (176 methods)<br/>src/main/rpc/*"]
  UI <-->|"contextBridge IPC<br/>src/preload/preload.ts"| Core
  RPC --> Core

  subgraph Core["Electron Main Process"]
    direction LR
    Env["EnvironmentManager<br/>Lifecycle · Session · Lease"]
    CDP["Isolated-World CDP<br/>AXTree · Actionability · OOPIF"]
    Store["SQLite WAL + SecretCipher<br/>~/.warren/core/warren.db"]
    Plugins["PluginHost (3.0 / apiVersion 4)<br/>sandbox · host"]
  end

  Core --> Layers["WindowLayerManager (7 Slots)<br/>below → page → pageSecondary → devtools → shield → splitter → overlay"]
```

- **Layered governance (`AGENTS.md`).** Six scoped rule files enforced by `npm run check:docs`: strict one-way DAG (`src/shared/` ← `{ src/main/domain/ ← src/main/, src/preload/, src/renderer/ }`), zero-dependency `bin/`, pure-type `packages/plugin-sdk/`, max 1,000 lines per logic file, `CC <= 35`, zero runtime value cycles.
- **Measured quality baseline (at `fe6aa47`).**
  - **Resident Electron E2E:** `5` continuous suites in [`tests/e2e/run-e2e.mjs`](./tests/e2e/run-e2e.mjs) covering dual spaces/IME, proxy/interceptor isolation, crash recovery/safe mode, Plugin 3.0 safety/APFS rollback, and CLI/RPC matrix.
  - **Official plugin live suites:** `19` scenarios across [`tests/e2e/run-builtin-plugins-e2e.mjs`](./tests/e2e/run-builtin-plugins-e2e.mjs) (OD-2/OD-3/OD-5, LAN SSRF bypass defense, redaction, watchdog).
  - **Public browser benchmarks ([`docs/BENCHMARK-EVALUATION.md`](./docs/BENCHMARK-EVALUATION.md)):** MiniWoB++ `24/24` (`15/15` core + `9/9` hard); full suite `42/42` including UITP and The Internet *(note: `window.prompt()` is intentionally unimplemented in Electron)*.
  - **Coverage ratchet ([`scripts/coverage-baseline.json`](./scripts/coverage-baseline.json)):** `83.76%` line coverage (`62,792 / 74,966`, ratchet floor `83.26%`) across `15` directory buckets and `34` mandatory core files.
  - **Production dependency audit:** `0` vulnerabilities reported by `npm audit --omit=dev --registry=https://registry.npmjs.org`.

---

<a id="repository-layout"></a>

## Repository layout

```text
warren/
├── bin/                   Zero-dependency CLI (warren.mjs, commands/, lib/tar-pack.mjs)
├── src/
│   ├── shared/            Cross-process contracts (permissions.ts, skin.ts, types/*.ts)
│   ├── main/              Electron Core (domain/, env/, ui/, browser/, net/, plugins/, rpc/, updates/, store/)
│   ├── preload/           contextBridge IPC preload scripts
│   └── renderer/          React 19 + Vite 8 + Tailwind v4 + base-ui desktop shell
├── packages/plugin-sdk/   Pure TypeScript contract (@warren/plugin-sdk)
├── plugins/               Official and example plugins (whistle, account-manager, example-*)
├── skills/warren/         Built-in agent skill template
├── fixtures/              Capability, login, extension, and plugin test fixtures
├── tests/                 Node unit tests, Vitest/happy-dom UI tests, and Electron E2E suites
├── scripts/               Bootstrap, bundlers, health/knip/coverage/doc gates, benchmarks
└── docs/                  Handoff, PRD, design language, release guide, and screenshots
```

---

## Data ownership, status, and tradeoffs

All persisted state lives under `WARREN_HOME` (default `~/.warren`), symmetric between [`src/main/paths.ts`](./src/main/paths.ts) and [`bin/paths.mjs`](./bin/paths.mjs):

```text
~/.warren/
├── app/                   Shell Chromium userData
├── core/
│   ├── warren.db          SQLite WAL DB (envs, groups, history, telemetry, notes, flows, settings)
│   ├── sessions/<env>/    Isolated Chromium storage per environment
│   ├── plugins/<id>/      Installed plugin code bundles (served read-only via warren-plugin://)
│   └── plugin-data/<id>/  Per-plugin isolated data.db (kept on default uninstall)
├── runtime/               envd.sock and ephemeral 0600 runtime.json auth token
├── whistle/               Shared Whistle root CA and instance registry (WHISTLE_PATH)
├── logs/                  Local logs
└── crashDumps/            Local crash dumps (uploadToServer: false)
```

Current scope boundaries at `0.4.0`:

- **Platform target.** First-class support is macOS Apple Silicon (`darwin-arm64`).
- **Pending release sign-offs.** G4 (12-participant usability and VoiceOver blind testing) and G6 (live Apple Developer ID signed DMG black-box test on a clean macOS account without Node) remain open before declaring GA.
- **Known platform deviations.** Electron loads unpacked extensions only (no `.crx` or DevTools panels); `window.prompt()` is disabled; `keyboard.paste` inserts text without firing DOM `paste` events; the address bar does not fall back to web search.

---

## Development and license

```bash
npm run check:changed      # docs, deps, knip, health, lint, format, typecheck, diff-scoped tests
npm run check              # full headless CI gate including renderer Vite build
npm run check:coverage     # unit + UI coverage with 15-bucket ratchet check
npm run test:e2e           # 5 resident Electron continuous E2E suites (macOS)
```

Documentation index: [`docs/README.md`](./docs/README.md) · [`docs/HANDOFF.md`](./docs/HANDOFF.md) · [`docs/PRD.md`](./docs/PRD.md) · [`docs/ui-design-language.md`](./docs/ui-design-language.md) · [`docs/RELEASE.md`](./docs/RELEASE.md) · [`plugins/README.md`](./plugins/README.md) · [`docs/BENCHMARK-EVALUATION.md`](./docs/BENCHMARK-EVALUATION.md)

Licensed under the [MIT License](./LICENSE).
