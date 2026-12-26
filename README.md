<div align="center">

<img src="./assets/icon.png" width="84" height="84" alt="Warren" />

<h1>Warren</h1>

<p><strong>Independent local browser environments for parallel development, isolated proxies, and coding agents.</strong></p>

<p>Each environment keeps its own Chromium session, proxy egress, and optional root CA. You and your agent share the login session across separate tabs without colliding or losing control. macOS Apple Silicon only. Licensed under MIT.</p>

<p>
  <a href="https://github.com/saywhy-dev/warren/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/saywhy-dev/warren/actions/workflows/ci.yml/badge.svg" height="20" /></a>
  <img alt="Electron 45.8" src="./assets/badges/electron.svg" height="20" />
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
  <a href="#built-in-tools-and-extensions">Tools</a>
  &nbsp;·&nbsp;
  <a href="#security-and-privacy">Security</a>
  &nbsp;·&nbsp;
  <a href="#data-directory-and-architecture">Architecture</a>
  &nbsp;·&nbsp;
  <a href="#current-status-and-limits">Limits</a>
  &nbsp;·&nbsp;
  <a href="./docs/README.md">Docs</a>
</p>

<br />

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/screenshots/hero-workbench-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="./docs/screenshots/hero-workbench-light.png" />
  <img alt="Warren workbench showing grouped environments, an isolated browser session, and a live snapshot inspector" src="./docs/screenshots/hero-workbench-dark.png" width="100%" />
</picture>

<sub><em>Main workbench (adapts to GitHub Light and Dark): grouped environments on the left, an isolated Chromium session in the center, and a live page snapshot and inspection panel on the right.</em></sub>

</div>

---

## Why Warren

A *warren* is a network of burrows: one connected system where each burrow has its own entrance and exit.

**If your projects only differ by localhost port and share one login session, your regular Chrome profile is enough—you do not need Warren.** A single profile breaks down when parallel environments need to stay isolated from each other:

### Typical scenarios

1. **Parallel development with separate proxies or debugging tools.** When every concurrent branch or environment needs its own Whistle instance, egress proxy, or local root CA, separate environments keep traffic from bleeding across projects.
2. **Multi-account and staging isolation.** Keep cookies and sessions separate across environments or test roles. With the built-in Account Manager, agents can fill test logins without receiving plaintext passwords.
3. **Delegating browser tasks while keeping your tabs intact.** Run commands directly from a coding agent with no MCP server setup. Agents work in their own tabs while you stay in yours, ready to take over in one click.

### How the workflow runs

1. **Create an isolated environment.** Give a project its own Chromium `Session` (cookies, storage, cache), proxy address, and optional per-environment root CA.
2. **Separate tabs, shared login.** Stay in **Person Space** while agents work in **Agent Space**. Shared cookies avoid repeated logins, while writes remain serialized and isolated.
3. **Drive it over the CLI.** Any coding agent calls `warren` with an explicit `<env>` (selecting an environment in the sidebar never grants write access). Single commands auto-lock and release; multi-step exclusive runs pass `--lease`.
4. **Watch and take over anytime.** See which environment and page the agent is touching, and click **Take Over** whenever you need control back.

---

<a id="quick-start"></a>

## Quick start

### 1. Install the macOS app (no system Node required)

Download `Warren-<version>-arm64.dmg` or `Warren-darwin-arm64-<version>.zip` from [GitHub Releases](https://github.com/saywhy-dev/warren/releases) (Apple Silicon `darwin-arm64`).

- **Signing and notarization status.** The `refs/tags/v*` CI release workflow enforces Developer ID signing, Hardened Runtime, notarization, DMG stapling, and `SHA256SUMS.txt` verification (missing credentials abort the release). Live clean-account black-box verification of a signed DMG has not been signed off yet (see [Current status and limits](#current-status-and-limits)); check the specific Release notes before installing.
- **One-click bundled `warren` CLI.** Open **Settings → Agent & Approval** to install the launcher at `~/.local/bin/warren`. It runs `Contents/Resources/bin/warren.mjs` inside the app via `ELECTRON_RUN_AS_NODE=1` with RPC protocol version handshaking and one-click link repair after moving or updating the app.

### 2. Smoke-test CLI connectivity (offline example)

These five commands match [`docs/examples/quickstart-manifest.json`](./docs/examples/quickstart-manifest.json) and use the built-in `warren://newtab` page to verify the app and CLI are wired together:

```bash
warren env create quickstart --start-url=warren://newtab
warren env start quickstart

# Automatic lease: omits --lease, releases the write lock per command, keeps the managed session
warren browser open quickstart warren://newtab --read
warren browser snapshot quickstart -i

# End the managed agent session and dismiss the overlay
warren env finish quickstart
```

When approval is required, confirm from the top banner or fleet wall inside Warren (denial exits immediately).

<details>
<summary>Attach a proxy / root CA, use explicit leases, or run from source (Node.js &gt;= 24)</summary>

Create an environment with its own proxy and optional per-environment root CA (for example, a local debugging proxy):

```bash
warren env create dev-a --proxy=http://127.0.0.1:8899
warren env update dev-a --trusted-ca=/path/to/root.crt
warren env start dev-a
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

Run from source:

```bash
git clone https://github.com/saywhy-dev/warren.git && cd warren
npm run bootstrap:all     # installs root and official plugin deps, builds bundles and offline .tgz archives
npm start                 # launches Electron Core and ~/.warren/runtime/envd.sock
```

In a second terminal (optionally run `npm link` once to put `warren` on `PATH`), run `warren env status`, `warren env list`, or `warren help`. To build local unsigned `-preview` packages, stop `npm start` first (both write `.vite/`) and run `WARREN_RELEASE_CHANNEL=preview npm run make`. See [`docs/RELEASE.md`](./docs/RELEASE.md) for signing credentials and release gates.

</details>

---

<a id="walkthrough"></a>

## Walkthrough

### 1. Per-environment proxies and traffic debugging (Whistle example)

Each environment holds its own proxy settings and trusted root CA. Using the bundled Whistle tool as an example, you can run an isolated `whistle@2.10.16` instance per concurrent environment (bound to loopback such as `127.0.0.1:8900` by default) with separate mocks, fault injection, request diffs, and diagnostics—without touching your system proxy.

<img alt="Whistle proxy workbench bound to loopback 127.0.0.1:8900 with isolated rule groups" src="./docs/screenshots/whistle-proxy-workbench.png" width="100%" />

### 2. Test account isolation and manual approval

The bundled Account Manager (`com.warren.accounts`) keeps test credentials and TOTP codes in isolated storage so agents never receive plaintext passwords, TOTP seeds, or usernames. Filling an unbound account always triggers a host-owned confirmation card showing the exact origin, tab, and fields—even under auto-approval policy. **Note: disposable test/dev accounts only—credentials are stored unencrypted in the plugin data directory; do not store production passwords.**

<img alt="Confirmation dialog for filling an unbound test account beside the Account Manager inspector" src="./docs/screenshots/accounts-od2-approval.png" width="100%" />

### 3. Fleet wall (`⌘E`) and instant takeover

When running multiple environments at once, the fleet wall groups them by state: needs attention, agent active, running idle, and hibernated or stopped. Thumbnails, labels, enter, and takeover actions all bind to the same target page—an empty Agent Space never silently shows a Person tab.

<img alt="Warren Fleet Wall grouping active agent sessions and idle environments with one-click takeover and hibernate controls" src="./docs/screenshots/fleet-wall.png" width="100%" />

### 4. DevTools, simulated viewports, and memory governance

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/devtools-bottom-workbench.png"><img src="./docs/screenshots/devtools-bottom-workbench.png" width="100%" alt="Bottom-docked Chrome DevTools beside the right Network Inspector" /></a>
      <br />
      <strong>Docked DevTools &amp; inspector</strong>
      <br />
      <sub>Native Chrome DevTools docks on the bottom with a draggable splitter while the right network and console inspector stays open alongside the environment telemetry budget.</sub>
    </td>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/simulated-viewport-mobile.png"><img src="./docs/screenshots/simulated-viewport-mobile.png" width="100%" alt="Centered 390x844 mobile simulated viewport" /></a>
      <br />
      <strong>Centered simulated viewports</strong>
      <br />
      <sub>Presets (<code>390×844</code>, <code>1280×800</code>, <code>1440×900</code>) center with live scale fitting and one-click reset.</sub>
    </td>
  </tr>
</table>

Memory accounting deduplicates page, tool, shell, and GPU processes by PID. Hibernating releases browser processes while keeping cookies, session storage, and tab URLs; **waking reloads pages, so unsaved form inputs and temporary JS state may be lost**. Background hibernation skips tabs with unsaved edits, while manual CLI hibernation requires `--discard-unsaved`.

<img alt="Warren Performance and Memory settings with PID-deduplicated attribution and automatic policy presets" src="./docs/screenshots/settings-memory.png" width="100%" />

### 5. Native control overlay, command palette, and appearance

When an agent controls a page, Warren displays a transparent native overlay above the view showing the active target box, step count, and **Take Over / Finish** controls—with **zero DOM injection** into the target site.

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/agent-shield-dark.png">
        <picture>
          <source media="(prefers-color-scheme: dark)" srcset="./docs/screenshots/agent-shield-dark.png" />
          <source media="(prefers-color-scheme: light)" srcset="./docs/screenshots/agent-shield-light.png" />
          <img src="./docs/screenshots/agent-shield-dark.png" width="100%" alt="Transparent native agent control overlay with target box and control pill" />
        </picture>
      </a>
      <br />
      <strong>Native control overlay (Dark &amp; Light)</strong>
      <br />
      <sub>Highlights active targets without modifying the target page; click <strong>Take Over</strong> to drop agent control immediately.</sub>
    </td>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/command-palette.png"><img src="./docs/screenshots/command-palette.png" width="100%" alt="Global Command Palette floating above live pages" /></a>
      <br />
      <strong>Command palette (<code>⌘K</code>) &amp; themes</strong>
      <br />
      <sub>Jump between environments, groups, settings, and tool actions. Supports Dark, Light, System, and four color-only skins (<a href="./docs/screenshots/settings-appearance.png">view appearance screenshot</a>).</sub>
    </td>
  </tr>
</table>

---

<a id="cli-and-agent-workflow"></a>

## CLI and agent workflow

`warren` (`bin/warren.mjs`) is a zero-dependency Node client communicating over `~/.warren/runtime/envd.sock`. Page text is scrubbed of terminal escape sequences, capped at `--max-output` (`12000` characters by default, spilling overflow to `~/.warren/tmp/`), and optionally wrapped with `--content-boundaries` delimiters.

**Most common daily commands:**

| Task | Common commands |
| :--- | :--- |
| Create, start, and configure proxy/CA | `warren env create` · `warren env update` · `warren env start` · `warren env stop` · `warren env egress` |
| Read, act, and debug pages | `warren browser open` · `warren browser snapshot` · `warren browser click` · `warren browser fill` · `warren browser console` · `warren browser network` |
| Hand off control or hibernate | `warren env acquire` · `warren env takeover` · `warren env release` · `warren env finish` · `warren env hibernate` |
| Environment mocks and HAR replay | `warren net rules` · `warren net rule` · `warren net record` · `warren net replay` |
| Sync agent manual | `warren skills status` · `warren skills refresh` · `warren --skill --base-only` |

<details>
<summary>Full CLI command reference and <code>warren exec</code> example</summary>

| Group | Subcommands | Purpose |
| :--- | :--- | :--- |
| `env` | `list`, `status`, `create`, `start`, `stop`, `hibernate`, `wake`, `remove`, `update`, `select`, `acquire`, `renew`, `release`, `finish`, `takeover`, `egress`, `doctor`, `move`, `reorder`, `clear-cache` | Lifecycle, proxy/CA updates, leases, hibernate guards, protocol check |
| `group` / `tab` | `group`: `list`, `create`, `rename`, `remove`, `collapse` · `tab`: `list`, `new`, `select`, `close`, `reopen` | Sidebar grouping and per-space tab control |
| `browser` | `open`, `back`, `forward`, `reload`, `snapshot`, `read`, `find`, `get`, `is`, `diff`, `click`, `dblclick`, `fill`, `type`, `press`, `hover`, `focus`, `check`, `uncheck`, `select`, `drag`, `drop`, `scroll`, `scrollintoview`, `upload`, `download`, `wait`, `dialog`, `eval`, `frame`, `pdf`, `set`, `webmcp`, `vitals`, `a11y`, `react`, `info`, `events`, `console`, `network`, `screenshot`, `highlight`, `detect-login` | Isolated-world CDP actions, AXTree snapshots, diagnostics, PDF/screenshot capture |
| `batch` / `exec` | `batch <env>` (`--bail`, `--no-changes`) · `exec <env>` (`--capabilities`) | Non-atomic sequential batch with step-range receipts; restricted `node:vm` scripts |
| `net` | `rules`, `rule`, `hits`, `body`, `passthrough`, `record`, `replay` | Per-environment mocks, blocks, redirects, HAR record/replay |
| `notes` / `flow` | `notes`: `get`, `set`, `append`, `list`, `rm` · `flow`: `steps`, `save`, `run`, `list`, `show`, `rm` | Per-domain notes injected into snapshots and read-only GET flows |
| `extension` / `shot` | `extension`: `list`, `add`, `remove` · `shot diff` | Unpacked extension management and pixel-level image diff |
| `plugin` / `skills` | `plugin`: `list`, `install`, `create`, `dev`, `doctor`, `pack`, `safe-mode`, `update`, `enable`, `disable`, `uninstall`, `grant`, `revoke`, `reload`, `status`, `logs`, `commands`, `config`, `skill`, `skill-exposure`, `rpc`, `run` · `skills`: `install`, `status`, `refresh`, `plugin` | Extension lifecycle, diagnostics, packing, safe mode, skill sync |
| `system` / meta | `system`: `memory`, `reclaim` · `events`, `evidence`, `methods`, `call`, `help`, `--skill`, `--version` | Memory attribution, shell reclaim, live RPC introspection |

`warren exec` runs scripts in a restricted `node:vm` context without `process`, `require`, `fs`, or raw sockets:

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

<a id="built-in-tools-and-extensions"></a>

## Built-in tools and extensions

Warren bundles two offline tools you can preview and enable from **Settings → Plugins** without network access:

| Tool | ID | What it does and important notes |
| :--- | :--- | :--- |
| **Whistle Proxy** | `com.warren.whistle` (`0.3.2`) | Manages isolated `whistle@2.10.16` instances (`52` commands, `7` UI surfaces). Defaults to loopback, supports mocks, fault injection, local mapping, request diffs, and snippet export. LAN listening requires manual approval and enables SSRF blocking. |
| **Account Manager** | `com.warren.accounts` (`0.2.0`) | Manages test/dev accounts, domain matching, and RFC 6238 TOTP (`19` commands, `5` UI surfaces). **Explicit plaintext exception**: disposable test/dev accounts only, stored unencrypted in its isolated `plugin-data` `data.db`. Agents never receive plaintext passwords, TOTP seeds, or usernames. |

<img alt="Warren Settings Plugins page displaying the bundled offline catalog for Whistle Proxy and Account Manager" src="./docs/screenshots/settings-plugins.png" width="100%" />

<details>
<summary>Extension runtime and permission model (for plugin authors)</summary>

Extensions are standalone npm packages declaring metadata under `package.json#warren` (`apiVersion: "4"`), typed by [`@warren/plugin-sdk`](./packages/plugin-sdk/index.d.ts). See [`plugins/README.md`](./plugins/README.md) for the full authoring contract. The repo also includes `com.example.cookies` and `com.example.hosty` as reference examples.

- **Not a malware sandbox.** Both `runtime: "sandbox"` (restricted `node:vm`) and `runtime: "host"` (Node ESM) run in killable child processes (default `30_000ms` timeout). Neither is an OS-level security sandbox—install only trusted packages.
- **Safe mode and upgrade rollback.** Supports `--safe-mode`, `WARREN_SAFE_MODE=1`, `<WARREN_HOME>/safe-mode.json`, and `warren plugin safe-mode on|off|status`. Two consecutive unready boots trigger safe mode automatically. Before upgrades, `plugin-data/<id>` is snapshotted via APFS CoW (falling back to `cp -Rp`) and rolled back together with code if the 3-second health window fails.
- **Offline checks and packing.** Pure-Node `warren plugin doctor` and `warren plugin pack` validate and archive bundles; temporary clone/unpack directories strip `.npmrc` and `.yarnrc*` before install.
- **Three-tier permissions** (single source of truth in [`src/shared/permissions.ts`](./src/shared/permissions.ts), `19` total): `granted` (`6`: `environment.read`, `browser.dom.read`, `browser.screenshot`, `ui.mount`, `storage.write`, `rpc.serve`), `confirm` (`8`: `environment.write`, `browser.navigate`, `browser.input`, `vault.fill`, `network.observe`, `network.fetch`, `storage.cookie.port`, `events.subscribe`), and `denied` (`5`: `browser.evaluate`, `storage.cookie.read`, `storage.cookie.write`, `process.spawn`, `filesystem.read`, permanently blocked).

</details>

---

<a id="security-and-privacy"></a>

## Security and privacy

- **Per-environment proxy and CA boundaries.** Each environment binds its own Chromium `Session`. Custom root CAs apply only inside that session, and proxy authentication refuses missing credentials rather than failing open.
- **Loopback proxy default and full redaction.** The bundled Whistle tool binds to `127.0.0.1` loopback by default (without inheriting prior options). Enabling LAN listening requires manual approval, passes random credentials via a restricted config file (never CLI arguments), and blocks host loopback and cloud metadata SSRF. Captured URLs, headers, cookies, tokens, forms, JSON, GraphQL, SSE, and WebSocket payloads are redacted before returning to agents or writing exports.
- **Mandatory approval for unbound account fills.** Unbound accounts require a host-owned confirmation card even under auto-approval policy, and agents can never act on `Person Space`.
- **Encrypted generic secrets via stdin only.** Generic plugin secret settings are encrypted via the OS keychain, accept input only via `--stdin` (never CLI arguments), and expose no plaintext read channel to agents. Per-plugin revocations override global auto-approval.
- **Human-only approval policy.** Takeover and per-environment approval rules can only be changed through the desktop UI, never via CLI or RPC.
- **Symlink guard and bounded telemetry.** File access walks path segments to block `..` traversal and dangling symlink escapes. Telemetry persists in WAL SQLite without keeping heavy debug domains attached: `300` rows per query by default, `300` rows per active tab per category, and a persistent per-environment budget of `6,000` rows / `16 MiB` text payload / `7 days` (oldest evicted first).

---

<a id="data-directory-and-architecture"></a>

## Data directory and architecture

All persisted state lives under `WARREN_HOME` (default `~/.warren`), symmetric between [`src/main/paths.ts`](./src/main/paths.ts) and [`bin/paths.mjs`](./bin/paths.mjs):

```text
~/.warren/
├── app/                   Shell Chromium userData
├── core/
│   ├── warren.db          SQLite WAL DB (envs, groups, history, telemetry, notes, flows, settings)
│   ├── sessions/<env>/    Isolated Chromium storage per environment
│   ├── plugins/<id>/      Installed extension bundles (served read-only via warren-plugin://)
│   └── plugin-data/<id>/  Per-extension isolated data.db (kept on default uninstall)
├── runtime/               envd.sock and ephemeral 0600 runtime.json auth token
├── whistle/               Shared Whistle root CA and instance registry (WHISTLE_PATH)
├── logs/                  Local logs
└── crashDumps/            Local crash dumps (uploadToServer: false)
```

<details>
<summary>Architecture diagram, engineering baseline, and repository layout</summary>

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
    Plugins["PluginHost (apiVersion 4)<br/>sandbox · host"]
  end

  Core --> Layers["WindowLayerManager (7 Slots)<br/>below → page → pageSecondary → devtools → shield → splitter → overlay"]
```

- **Resident Electron E2E:** `5` continuous suites in [`tests/e2e/run-e2e.mjs`](./tests/e2e/run-e2e.mjs) and `19` live scenarios in [`tests/e2e/run-builtin-plugins-e2e.mjs`](./tests/e2e/run-builtin-plugins-e2e.mjs).
- **Public browser benchmarks ([`docs/BENCHMARK-EVALUATION.md`](./docs/BENCHMARK-EVALUATION.md)):** MiniWoB++ `24/24` (`15/15` core + `9/9` hard); full suite `42/42` including UITP and The Internet *(`window.prompt()` is intentionally unimplemented in Electron)*.
- **Coverage ratchet ([`scripts/coverage-baseline.json`](./scripts/coverage-baseline.json)):** `83.76%` line coverage (`62,792 / 74,966`, ratchet floor `83.26%`) across `15` directory buckets and `34` mandatory core files.
- **Layering rules:** One-way DAG (`src/shared/` ← `{ src/main/domain/ ← src/main/, src/preload/, src/renderer/ }`), zero-dependency `bin/`, pure-type `packages/plugin-sdk/`, max 1,000 lines per logic file, `CC <= 35`.

```text
warren/
├── bin/                   Zero-dependency CLI (warren.mjs, commands/, lib/tar-pack.mjs)
├── src/
│   ├── shared/            Cross-process contracts (permissions.ts, skin.ts, types/*.ts)
│   ├── main/              Electron Core (domain/, env/, ui/, browser/, net/, plugins/, rpc/, updates/, store/)
│   ├── preload/           contextBridge IPC preload scripts
│   └── renderer/          React 19 + Vite 8 + Tailwind v4 + base-ui desktop shell
├── packages/plugin-sdk/   Pure TypeScript contract (@warren/plugin-sdk)
├── plugins/               Bundled and example plugins (whistle, account-manager, example-*)
├── skills/warren/         Built-in agent skill template
├── fixtures/              Capability, login, extension, and plugin test fixtures
├── tests/                 Node unit tests, Vitest/happy-dom UI tests, and Electron E2E suites
├── scripts/               Bootstrap, bundlers, health/knip/coverage/doc gates, benchmarks
└── docs/                  Handoff, PRD, design language, release guide, and screenshots
```

</details>

---

<a id="current-status-and-limits"></a>

## Current status and limits

At version `0.4.1`, current scope boundaries are:

- **Platform target.** First-class support is macOS Apple Silicon (`darwin-arm64`) only.
- **Pending release verification.** A 12-participant usability and VoiceOver blind test, plus live Apple Developer ID signed DMG black-box verification on a clean macOS account without Node, have not been signed off yet (tracked as G4 / G6 in [`docs/HANDOFF.md`](./docs/HANDOFF.md)).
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
