<div align="center">

<img src="./assets/icon.png" alt="Warren" width="108" />

# Warren

**Agent-first trusted dual-space browser workbench — built around L1 Delegate → L2 Supervise → L3 Debug & Recover → L4 Extend.**

An Electron desktop workbench and native CLI where each **Environment** pairs isolated Chromium storage, a dedicated proxy + CA trust boundary, and dual **Person / Agent** spaces under single-writer lease control so you can hand real browser tasks to AI, verify the exact target at a glance, and take over anytime.

**English** · [简体中文](./README.zh-CN.md) · [Quick Start](#quick-start) · [Visual Tour](#visual-tour) · [CLI & Skills](#cli--agent-workflow) · [Architecture](#architecture) · [Plugins](#plugin-system-v4) · [Docs](./docs/README.md)

<p>
  <a href="https://github.com/saywhy-dev/warren/actions/workflows/ci.yml"><img src="https://github.com/saywhy-dev/warren/actions/workflows/ci.yml/badge.svg" alt="CI" height="20" /></a>
  <img src="./assets/badges/electron.svg" alt="Electron 45.5" height="20" />
  <img src="./assets/badges/node.svg" alt="Node.js 24+" height="20" />
  <img src="./assets/badges/typescript.svg" alt="TypeScript 7.0" height="20" />
  <a href="#quick-start"><img src="./assets/badges/platform.svg" alt="Platform: macOS" height="20" /></a>
  <a href="./LICENSE"><img src="./assets/badges/license.svg" alt="License: MIT" height="20" /></a>
</p>

<br />

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/screenshots/01-workbench-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="./docs/screenshots/02-workbench-light.png" />
  <img src="./docs/screenshots/01-workbench-dark.png" alt="Warren Workbench — Dark & Light Adaptive Preview" width="100%" />
</picture>

<sub><i>Dark &amp; light adaptive preview — OpenBot flat-precision chrome, Kubai plugin icons, grouped environments, live websites (<code>linear.app</code> / <code>vercel.com</code>), and the right Workbench Inspector.</i></sub>

</div>

---

## Why Warren

> **Etymology** — A *warren* is a network of rabbit burrows: one interconnected system where **each burrow has its own entrance and exit**. Every Environment gets its own identity and network egress while living inside one shared workbench.

Most browser-automation setups split into two extremes: headless scripts you cannot watch or rescue mid-flight, or anti-detect fingerprint managers built around spoofed browser identities. Warren structures capabilities across four layers—**trustworthy human-AI collaboration and recovery first, extensions second**:

| Layer | What It Solves |
|---|---|
| **L1 First Delegation** | Offline dual-space demo and built-in `warren://newtab` start page—delegate, observe, take over, and finish without pre-configuring proxies, package sources, or manual `--lease` renewal. |
| **L2 Multi-Task Supervision** | Shared session with separate **Person Space** (always human-owned) and **Agent Space** (single-writer lease); the Fleet Wall groups tasks by urgency and binds thumbnail, text, enter, and takeover to the same `PageKey` without substituting Person pages for missing Agent pages. |
| **L3 Debug & Recovery** | Generation-tagged snapshots prevent cross-page stale reads; non-atomic `batch` receipts report succeeded/failed/skipped/unknown step ranges with recovery guidance; four-tier telemetry budgets and dirty-edit hibernate guards protect active drafts. |
| **L4 Ecosystem & Governance** | Bundled offline official plugin task cards (Whistle proxy / Account Manager test accounts) in Settings; custom `path: / npm: / git:` sources and 12-color skin tuning stay tucked inside advanced developer controls. |

---

## Visual Tour

### Slow-Flow Ardia `PowerUp + Halo` WebGL2 Native AI Shield (Dark & Light)

When an agent drives `Agent Space`, Warren's native `shield` layer (`InputShield`) renders a slow-flow **Ardia `PowerUp + Halo` WebGL2 physical light field** directly above live pages (`linear.app` / `react.dev`)—combining Oklab perceptual spectrum blending, 3D Simplex Noise penumbra, hollow 4-strip perimeter geometry, a gradient AI arrow cursor, target lock-on box (`@N`), and a bottom-center macOS Liquid Glass HUD with one-click **Take Over** and **Finish**.

<table>
  <tr>
    <td width="100%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="./docs/screenshots/03-agent-shield-dark.png" />
        <source media="(prefers-color-scheme: light)" srcset="./docs/screenshots/04-agent-shield-light.png" />
        <img src="./docs/screenshots/03-agent-shield-dark.png" alt="Warren Slow-Flow Ardia PowerUp+Halo WebGL2 AI Input Shield (Dark & Light)" width="100%" />
      </picture>
    </td>
  </tr>
</table>

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/07-devtools-bottom-workbench.png">
        <img src="./docs/screenshots/07-devtools-bottom-workbench.png" alt="7-Layer Native View Stack with Resizable Bottom DevTools & Network Inspector" width="100%" />
      </a>
      <br />
      <strong>Resizable Docked DevTools &amp; 3-Pane Coexist</strong>
      <br />
      <sub>Native Chrome DevTools (<code>right</code> / <code>bottom</code> / <code>detach</code>) with a draggable splitter coexists cleanly alongside <code>react.dev</code> and the <code>360px</code> Network Inspector—zero z-index clipping.</sub>
    </td>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/06-simulated-viewport-mobile.png">
        <img src="./docs/screenshots/06-simulated-viewport-mobile.png" alt="Centered Simulated Mobile Viewport (390×844)" width="100%" />
      </a>
      <br />
      <strong>Centered Simulated Viewport Studio</strong>
      <br />
      <sub>Preset sizes (<code>390×844</code> Mobile Touch, <code>1280×800</code>, <code>1440×900</code>) center smoothly on a dotted recessed canvas with real-time CDP <code>scale</code> fit, floating device pill, and one-click reset.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/05-agent-idle-readonly.png">
        <img src="./docs/screenshots/05-agent-idle-readonly.png" alt="Persistent Agent Thinking Session Mode with Calm Ardia Glow" width="100%" />
      </a>
      <br />
      <strong>Persistent Agent Session · Calm Thinking Mode</strong>
      <br />
      <sub>Between CLI commands, the write lock frees automatically while the Agent operating session smoothly shifts into a serene <code>thinking</code> glow—eliminating shield flicker until AI calls <code>warren env finish</code> or you click <strong>Take Over / Finish</strong>.</sub>
    </td>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/09-workbench-snapshot-hn.png">
        <img src="./docs/screenshots/09-workbench-snapshot-hn.png" alt="Workbench Accessibility Snapshot Inspector on Vite.dev" width="100%" />
      </a>
      <br />
      <strong>Live AXTree Snapshot Inspector</strong>
      <br />
      <sub>Inspect what agents perceive on live sites like <code>vite.dev</code> (111 semantic accessibility nodes) directly beside the viewport, or jump to Console, Network, Rules, and Storage.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/10-workbench-accounts-tab.png">
        <img src="./docs/screenshots/10-workbench-accounts-tab.png" alt="Account Manager Inspector Tab with Live 2FA TOTP" width="100%" />
      </a>
      <br />
      <strong>Plugin Workbench Tabs &amp; Live 2FA TOTP</strong>
      <br />
      <sub>Contextual plugin tabs (such as <code>com.warren.accounts</code>) match current origins like <code>github.com</code> with live TOTP countdowns, selector binding, and one-click form autofill.</sub>
    </td>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/11-command-palette.png">
        <img src="./docs/screenshots/11-command-palette.png" alt="Global Command Palette (⌘K)" width="100%" />
      </a>
      <br />
      <strong>Global Command Palette · <code>⌘K</code></strong>
      <br />
      <sub>Pre-warmed transparent <code>OverlayHost</code> floats cleanly above live <code>WebContentsView</code> pages for instant environment switching, actions, and plugin command-bar entries.</sub>
    </td>
  </tr>
</table>

<details>
<summary><strong>More Real-Site Captures: Right-Dock Exclusivity, Stopped Env Launchpad, Whistle Proxy, Accounts &amp; Memory Governance</strong></summary>

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/08-devtools-right-exclusive.png">
        <img src="./docs/screenshots/08-devtools-right-exclusive.png" alt="Right-Docked DevTools & Exclusivity Notice Banner" width="100%" />
      </a>
      <br />
      <strong>Smart Right-Dock Exclusivity &amp; One-Click Bottom Switch</strong>
      <br />
      <sub>Docking DevTools on the right auto-collapses the Workbench drawer cleanly and offers a one-click jump to bottom coexist mode.</sub>
    </td>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/12-stopped-env-cta.png">
        <img src="./docs/screenshots/12-stopped-env-cta.png" alt="Stopped Environment Launchpad with Proxy Badge" width="100%" />
      </a>
      <br />
      <strong>Stopped Environment Launchpad</strong>
      <br />
      <sub>Shows per-environment egress proxy (<code>127.0.0.1:1080</code>) and start URL before booting with <code>Enter</code> or editing configuration.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/13-global-accounts-page.png">
        <img src="./docs/screenshots/13-global-accounts-page.png" alt="Account Manager Global Keep-Alive Workspace" width="100%" />
      </a>
      <br />
      <strong>Global Account Manager Workspace (<code>com.warren.accounts</code>)</strong>
      <br />
      <sub>Full-page keep-alive plugin view with tag filters, 2FA TOTP filter, domain matching rules, and explicit plaintext test-only warning.</sub>
    </td>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/14-global-whistle-page.png">
        <img src="./docs/screenshots/14-global-whistle-page.png" alt="Whistle Multi-Instance Proxy Workbench" width="100%" />
      </a>
      <br />
      <strong>Whistle Multi-Instance Proxy Workbench (<code>com.warren.whistle</code>)</strong>
      <br />
      <sub>Per-environment <code>whistle@2.10.16</code> instance binding, live <code>quickMock</code> / <code>injectFault</code> / <code>patchTraffic</code> rule groups, syntax check, and <code>ruleTest</code> hit diagnostics.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/15-global-settings-general.png">
        <img src="./docs/screenshots/15-global-settings-general.png" alt="General & Theme Settings" width="100%" />
      </a>
      <br />
      <strong>Settings Center — Appearance &amp; Detachable Skin Engine</strong>
      <br />
      <sub>OpenBot flat-precision theme cards (Dark / Light / System) paired with 4 detachable color-only skins (Neutral, Cool Slate, Warm Ink, Pitch Black) and live custom palette tuning.</sub>
    </td>
    <td width="50%" valign="top">
      <a href="./docs/screenshots/16-global-settings-memory.png">
        <img src="./docs/screenshots/16-global-settings-memory.png" alt="Performance & Real-Time PID Memory Governance Panel" width="100%" />
      </a>
      <br />
      <strong>Performance &amp; Real-Time Memory Governance</strong>
      <br />
      <sub>PID-deduplicated memory attribution across environments, plugins, shell, and GPU processes with one-click hibernate/wake, tab sleep, cache cleanup, and automated pressure policies. Hibernating frees browser processes while preserving login cookies/session storage and tab URLs; waking reloads pages, so unsaved form inputs and temporary JS state may be lost. Pages with unsaved-edit risk are automatically skipped during background hibernate, and manual CLI hibernate requires explicit <code>--discard-unsaved</code>.</sub>
    </td>
  </tr>
</table>

</details>

---

## Quick Start

### 1. Install Official macOS Release (Zero External Node Required)

Download `Warren-<version>-arm64.dmg` or `Warren-darwin-arm64-<version>.zip` from [GitHub Releases](https://github.com/saywhy-dev/warren/releases) (macOS Apple Silicon `darwin-arm64`).

- **Signed & notarized official Releases**: Official CI Releases enforce Apple Developer ID signing, Hardened Runtime, and notarization as a hard gate (missing credentials abort the release rather than silently shipping an unsigned installer), accompanied by `SHA256SUMS.txt` checksums. Drag `Warren.app` into `/Applications` and launch normally—no Gatekeeper bypass steps required.
- **One-click bundled `warren` CLI (no Node.js / npm or source checkout needed)**: Open Warren → **Settings → Agent Integration** and click to install the bundled CLI launcher (defaults to `~/.local/bin/warren`). Internally it invokes the signed `Warren.app` binary with `ELECTRON_RUN_AS_NODE=1` against `Contents/Resources/bin/warren.mjs`, with RPC protocol version handshaking and one-click link repair after moving or upgrading the app.
- For contributor self-compiled or explicitly labeled `-preview` unsigned builds, see the **Developer Local Source Build / Unsigned Preview Builds** section at the bottom of Quick Start.

### 2. Run from Source (Contributors)

Prerequisites: **macOS** (Apple Silicon) + **Node.js `24+`** and `npm`.

```bash
git clone https://github.com/saywhy-dev/warren.git
cd warren
npm run bootstrap:all     # Cleanly install root & official plugin deps and build single-file bundles
npm start                 # Starts Electron Core + local Unix socket RPC (~/.warren/runtime/envd.sock)
```

In a second terminal (optionally run `npm link` once in development to expose `warren` globally):

```bash
npm link                  # Optional: links `warren` -> bin/warren.mjs
warren env list
warren help
```

### 3. First Agent Loop (Automatic Lease)

Every mutation explicitly names `<env>`—selecting a row in the sidebar never grants implicit write access. This loop mirrors [`docs/examples/quickstart-manifest.json`](./docs/examples/quickstart-manifest.json) and uses the built-in `warren://newtab` page with zero external network dependency:

```bash
# Create & boot an isolated environment (built-in start page warren://newtab; swap for a local URL or --proxy as needed)
warren env create quickstart --start-url=warren://newtab
warren env start quickstart

# Automatic lease loop: omitting --lease acquires per command, releases the write lock, and keeps the managed session
warren browser open quickstart warren://newtab --read
warren browser snapshot quickstart -i

# Finish the Agent operating session and dismiss the overlay shield
warren env finish quickstart
```

> When first-time approval is required, approve from the top banner or fleet wall in the Warren window (denial exits immediately).

#### Advanced: Explicit Lease for Multi-Step Exclusive Tasks

When a workflow must stay exclusive across multiple commands, capture `leaseId` from `acquire --json` and pass `--lease="$LEASE_ID"` to **every write command** (including `browser`, `batch`, and `exec`). Never follow `env acquire` with a write command that omits `--lease`, or it will self-lock with `ENV_BUSY`.

```bash
LEASE_ID=$(warren env acquire quickstart --json | node -e "process.stdin.toArray().then(c=>console.log(JSON.parse(Buffer.concat(c)).leaseId))")
warren browser open quickstart warren://newtab --lease="$LEASE_ID"

# Sequential exclusive batch (non-atomic: failures do not roll back side effects; snapshot/read before resuming remaining steps)
warren batch quickstart --lease="$LEASE_ID" --bail <<'EOF'
snapshot -i
EOF

warren exec quickstart --lease="$LEASE_ID" <<'JS'
const snap = await page.snapshot();
emitResult({ url: snap.url, count: snap.nodes.length });
JS

# Renew during long workflows and explicitly release when finished (distinct from auto-lease env finish)
warren env renew quickstart --lease="$LEASE_ID"
warren env release quickstart --lease="$LEASE_ID"
```

<details>
<summary><strong>Developer Local Source Build / Unsigned Preview Builds (<code>Warren.app</code> / <code>.dmg</code> / <code>.zip</code>)</strong></summary>

Make sure `npm start` is stopped before packaging so Vite build outputs in `.vite/` do not collide (see [docs/RELEASE.md](./docs/RELEASE.md)):

```bash
npm run bootstrap:all     # Install deps, build account-manager bundle, and pack bundled official plugin .tgz archives
npm run make
# Outputs under out/make/:
#   out/make/dmg/arm64/Warren-<version>-arm64.dmg
#   out/make/zip/darwin/arm64/Warren-darwin-arm64-<version>.zip
```

Apple signing & notarization (credentials are read exclusively from environment variables):

```bash
APPLE_ID=you@example.com \
APPLE_APP_SPECIFIC_PASSWORD=xxxx-xxxx-xxxx-xxxx \
APPLE_TEAM_ID=XXXXXXXXXX \
npm run make
```

> Strictly for **contributor self-compiled or unsigned `-preview` builds** (never for official signed & notarized Releases): if you build locally without Developer ID credentials and macOS quarantines the ad-hoc bundle during testing, contributors may run `xattr -cr /Applications/Warren.app` on their own test machine.

</details>

---

## CLI & Agent Workflow

`warren` (`bin/warren.mjs` → `bin/cli.mjs` + `bin/commands/*.mjs`) drives the running desktop Core over `~/.warren/runtime/envd.sock`. Untrusted page content is sanitized against terminal escapes, bounded to `--max-output` (`12000` bytes by default, spilling overflow to `~/.warren/tmp/`), and optionally wrapped in randomized `--content-boundaries` nonces.

### Command Overview

| Group | Key Subcommands | Purpose |
|---|---|---|
| `env` | `list`, `create`, `start`, `stop`, `hibernate`, `wake`, `remove`, `update`, `select`, `acquire`, `renew`, `release`, `finish`, `takeover`, `egress`, `doctor`, `move`, `reorder`, `clear-cache` | Environment lifecycle, hibernate/wake (preserves login cookies/session storage and tab URLs; waking reloads pages and may lose unsaved form inputs/temporary JS state; background hibernate skips dirty pages and manual CLI hibernate requires `--discard-unsaved`), proxy/CA updates, leases, diagnostics |
| `group` / `tab` | `group list\|create\|rename\|remove\|collapse` · `tab list\|new\|select\|close\|reopen` | Sidebar grouping and per-space tab management |
| `browser` | `open`, `snapshot`, `read`, `find`, `get`, `is`, `diff`, `click`, `fill`, `type`, `press`, `select`, `drag`, `drop`, `upload`, `download`, `wait`, `dialog`, `eval`, `frame`, `pdf`, `set`, `webmcp`, `vitals`, `a11y`, `react`, `console`, `network`, `screenshot`, `highlight`, `detect-login` | Isolated-world CDP control, actionability checks, a11y trees, telemetry |
| `batch` / `exec` | `batch <env> [--bail] [--no-changes]` · `exec <env>` (`--capabilities`) | Sequential exclusive batch (non-atomic; failures do not roll back—re-read with `snapshot`/`read` before resuming remaining steps) with step summary & Delta Receipts; `node:vm` scripts |
| `net` | `rules`, `rule add\|enable\|disable\|remove`, `hits`, `body`, `passthrough`, `record`, `replay` | Built-in per-environment mocks, blocks, redirects, HAR record/replay |
| `notes` / `flow` | `notes get\|set\|append\|list\|rm` · `flow steps\|save\|run\|list\|show\|rm` | Per-domain agent notes (auto-injected into snapshots) & read-only GET flows |
| `extension` / `shot` | `extension list\|add\|remove` · `shot diff` | Unpacked extension loading and pixel-level screenshot diff |
| `plugin` / `skills` | `plugin list\|create\|dev\|install\|update\|enable\|disable\|grant\|revoke\|run\|rpc\|logs\|config` · `skills status\|install\|refresh\|plugin` | v4 plugin lifecycle, zero-delete-risk dev hot reload, dynamic skill synthesis, agent harness sync |
| `rpc` / meta | `methods`, `call`, `events`, `evidence capture`, `help`, `warren --skill` | Live introspection across all registered RPC endpoints |

<details>
<summary><strong>Sandboxed <code>warren exec</code> &amp; Agent Skill Sync Examples</strong></summary>

`warren exec` executes scripts inside a locked `node:vm` context exposing **only 5 globals** (`page`, `console`, `setTimeout`, `clearTimeout`, `emitResult`)—never `process`, `require`, `fs`, or raw network sockets:

```bash
warren exec dev <<'JS'
await page.goto('warren://newtab');
const snap = await page.snapshot();
emitResult({ url: snap.url, interactiveCount: snap.nodes.length });
JS
warren exec --capabilities
```

Synchronize Warren's base skill and all enabled plugin skills (`SKILL.md` + `references/`) directly into your local agent directories (`~/.agents`, `~/.claude`, `~/.codex`):

```bash
warren skills status
warren skills refresh
warren --skill --base-only        # Base Warren manual only
warren --skill --plugin=<id>      # Single plugin manual
```

</details>

---

## Architecture

```mermaid
flowchart TB
  subgraph Clients["Clients"]
    direction LR
    CLI["Coding Agent / CLI<br/>bin/warren.mjs · batch · exec"]
    UI["React 19 Desktop Shell<br/>2-Row Chrome · Inspector · Settings"]
  end

  CLI -->|"Unix Socket + 0600 Token<br/>~/.warren/runtime/envd.sock"| RPC["RPC_REGISTRY<br/>src/main/rpc/*"]
  UI <-->|"contextBridge IPC<br/>src/preload/preload.ts"| Core
  RPC --> Core

  subgraph Core["Electron Main Process (Core)"]
    direction LR
    Env["EnvironmentManager<br/>Lifecycle · Session · Lease"]
    CDP["Isolated-World CDP<br/>Actionability · AXTree · OOPIF"]
    Store["SQLite (WAL) + SecretCipher<br/>~/.warren/core/warren.db"]
    Plugins["PluginHost (v4)<br/>sandbox (node:vm) · host (ESM)"]
  end

  Core --> Layers["WindowLayerManager<br/>7-Layer Native View Slots<br/>below → page → pageSecondary → devtools → shield → splitter → overlay"]
```

### Core Architectural Decisions

- **Two-Row Minimal Chrome + Keep-Alive Shell**:
  - **Row 1 (`40px`)**: Sidebar collapse (`⌘B`), environment pill, `Person | Agent` space switcher, tab strip, single lease/takeover pill (control release preserves the active view), `⌘K` command bar trigger, global settings.
  - **Row 2 (`40px`)**: Navigation, decomposed URL bar with one-click copy, omnibox history popover, plugin `statusBadge` / `popover` slots, zoom, centered/scaled simulated viewport presets (`390×844` / `1280×800` / `1440×900` over a dotted canvas), direct Downloads trigger, DevTools, and right Workbench Inspector toggle.
  - Switching to full-page Settings or a plugin `railPage` preserves live sidebar and page views with zero teardown.
- **7-Layer Native Window Stack ([`layer-order.ts`](src/main/ui/layer-order.ts))**: Every Chromium `WebContentsView` is ordered strictly by `below → page → pageSecondary → devtools → shield → splitter → overlay` with standard circular arc corners (independent native `tooltip` child window sits outside the layer slots)—guaranteeing `OverlayHost` (`⌘K` / dialogs), `PopoverHost` (omnibox / downloads / find / plugin popovers), 3-layer WebGL `InputShield`, draggable `splitter`, and docked `DevToolsHost` (`right` / `bottom` / `detach`) never clip or occlude each other.
- **Clean Telemetry & Four-Tier Retention Budget**: Warren never keeps `Runtime.enable` or `Network.enable` permanently attached. Console and network logs come from Electron's native `console-message` and `webRequest` hooks and persist in WAL SQLite (`warren.db`, retained across stop/hibernate and cleared only on `env remove` or explicit per-environment cleanup). Warren enforces a **four-tier quota contract**: `300` rows per query default, `300` rows per active tab per category, and a **persistent per-environment total budget of `6,000` rows / `16 MiB` logical text payload / `7 days` across all historical & active tabs** (evicting oldest entries once any cap hits; individual fields capped at `<= 8 KiB`). You can clear one environment's diagnostic logs from the Inspector without deleting the environment; SQLite free pages and WAL space are reclaimed via checkpoint / periodic incremental `PRAGMA incremental_vacuum`. CSS/XPath locators run inside `Page.createIsolatedWorld` rather than polluting page globals.
- **Right Workbench Inspector & 6+N Settings**: On-demand `360px` drawer bundling 6 built-in tabs (`events`, `snapshot`, `console`, `network`, `rules`, `storage`) + plugin `inspectorTab` contributions, paired with a searchable control-level Settings center and **4 built-in dual-mode skins (8 palettes) × 12 color keys** (`src/shared/skin.ts`).

---

## Security & Data Boundaries

Everything Warren persists lives under a single configurable data root (`WARREN_HOME`, defaulting to `~/.warren`, defined symmetrically in [`src/main/paths.ts`](src/main/paths.ts) and [`bin/paths.mjs`](bin/paths.mjs)):

```text
~/.warren/
├── app/                   # Electron shell Chromium userData
├── core/
│   ├── warren.db          # Unified SQLite WAL DB (envs, groups, history, telemetry, notes, flows, plugin_values)
│   ├── sessions/<env>/    # Partitioned browser storage per Environment
│   ├── plugins/<id>/      # Installed plugin code bundles (read-only via warren-plugin://)
│   └── plugin-data/<id>/  # Isolated per-plugin data.db (preserved on default uninstall)
├── runtime/
│   ├── envd.sock          # Local Unix socket RPC server
│   └── runtime.json       # Ephemeral 0600 auth token
└── whistle/               # Shared Whistle root CA & per-instance state (WHISTLE_PATH)
```

- **Encrypted Plugin Secrets without Plaintext Leak**: Plugin settings declared as `type: 'secret'` are encrypted via `SecretCipher` (Electron `safeStorage`) with `secure_delete` + `VACUUM` erasure. `warren plugin config <id> set <key> --stdin` reads secrets **strictly from `stdin`** (never `argv`), desktop UI enters them via an isolated `OverlayHost` layer, and controlled autofill into page inputs is gated by the `vault.fill` permission (no plaintext `reveal` channel for agents).
- **Per-Environment CA & Proxy Auth**: Setting `EnvironmentConfig.trustedCa` verifies leaf certificates with `X509Certificate.verify` inside that environment's `Session` only; proxy auth in `app.on('login')` denies immediately if no matching credential exists.
- **Human-Only Approval Policy**: `controlPolicy` and per-environment `approval` rules can only be mutated via the desktop IPC channel—never via CLI/RPC.

---

## Plugin System (v4)

Warren plugins are standard npm packages declaring metadata under `package.json#warren` (`apiVersion: "4"`), typed by [`@warren/plugin-sdk`](./packages/plugin-sdk/index.d.ts). See [`plugins/README.md`](./plugins/README.md) for the full authoring guide.

- **Subprocess Execution with Hard Timeout**: Both `runtime: "sandbox"` (restricted `node:vm` inside a worker process—no `require`, `fs`, or `process`) and `runtime: "host"` (full Node ESM worker process) run inside killable child processes (`utilityProcess.fork` / `child_process.fork`) enforced by a `30_000ms` default kill timeout (`WARREN_PLUGIN_TIMEOUT_MS`). Neither runtime is an OS-level malware sandbox—only install trusted plugins.
- **8 Fail-Closed UI Surfaces**: Zero-build frontend ESM (`warren-plugin://<id>/app.js`) reuses host `app.ui`, `app.shell`, and `app.host` across `railPage`, `settingsSection`, `inspectorTab`, `envAction`, `envBadge`, `popover`, `statusBadge`, and `commandBarAction`.
- **Automatic Skill Injection**: Enabled plugins synthesize `SKILL.md` and `references/` (capped at `32KB` per plugin) into the main Warren agent skill automatically.

### Three-Tier Permission Model

Single source of truth in [`src/shared/permissions.ts`](src/shared/permissions.ts) (`19` total permissions):

| Tier | Permissions | Policy |
|---|---|---|
| `granted` (`6`) | `environment.read`, `browser.dom.read`, `browser.screenshot`, `ui.mount`, `storage.write`, `rpc.serve` | Granted on install |
| `confirm` (`8`) | `environment.write`, `browser.navigate`, `browser.input`, `vault.fill`, `network.observe`, `network.fetch`, `storage.cookie.port`, `events.subscribe` | Requires explicit user approval (`warren plugin grant` or UI prompt) |
| `denied` (`5`) | `browser.evaluate`, `storage.cookie.read`, `storage.cookie.write`, `process.spawn`, `filesystem.read` | **Permanently denied**, ignored even if declared |

### Official Offline Task Cards & Example Plugins

Open **Settings → Plugins** to browse two bundled offline (`.tgz`) official task cards directly—no package specifiers, network access, or external `npm` required. Preview permissions and impact first (zero side effects), then install in one click (plugins start disabled until explicitly granted and enabled):

- **Debug Network Traffic (Whistle, `runtime: "host"`)**: Separate local Node process for HTTPS capture, controlled rules, and fault injection.
- **Manage Test Accounts (Account Manager, `runtime: "sandbox"`, plaintext test-only)**: Test/disposable dev account autofill and 2FA, with persistent plaintext risk warnings and notes distinguishing encrypted `type: 'secret'` storage.

Custom `path: / npm: / git:` sources and local directory install remain available in the collapsed **Developer & Advanced Install** section at the bottom of the Plugins panel.

| Plugin | ID | Runtime | Highlights |
|---|---|---|---|
| **Whistle Proxy** | `com.warren.whistle` | `host` | Isolated `whistle@2.10.16` instances per environment (`52` commands, `7` UI surfaces): loopback-only by default with end-to-end AI redaction, HTTPS traffic capture, `trafficSummary`, `quickMock` / `injectFault` / `mapLocal` / `patchTraffic` intent groups, `toSnippet`, `ensureBound`, redacted replay diff, cURL export, and preflight doctor. |
| **Account Manager** | `com.warren.accounts` | `sandbox` | Zero-selector login autofill + multi-step `autoLogin` + full PSL + RFC 6238 TOTP (`19` commands, `5` UI surfaces). **Explicit product exception**: intended strictly for test/disposable dev accounts, stored in plaintext inside isolated `plugin-data/com.warren.accounts/data.db` with persistent UI warnings (plugin secrets use `type: 'secret'` + `SecretCipher` / `safeStorage` via `--stdin` or `OverlayHost`). Domain binding is Agent-first (unconfigured allowed and flagged `unrestricted` with explicit human confirmation via the host's independent security overlay, configured non-empty strictly enforced by the host, invalid domain input rejected). Callers with `caller !== 'ui'` cannot target Person Space and never receive plaintext passwords, TOTP seeds, or plaintext usernames. |
| **Notes** | `com.example.notes` | `sandbox` | Per-environment & global agent memory/todo store (`9` commands, `5` UI surfaces). |
| **Login / Cookies / Host** | `com.example.{login,cookies,hosty}` | `sandbox` / `host` | Minimal reference plugins demonstrating `vault.fill`, metadata-only `storage.cookie.port`, and host Node runtime. |

```bash
# Install & use a bundled plugin
warren plugin install path:plugins/whistle
warren plugin enable com.warren.whistle
warren plugin run com.warren.whistle presetPreview --input='{"storage":"<instance>","scenario":"test"}'
warren plugin run com.warren.whistle presetApply --input='{"storage":"<instance>","scenario":"test","expectedHash":"<preview-hash>"}'
```

---

## Project Layout & Development

```text
warren/
├── bin/                   Agent CLI entrypoint (warren.mjs) & domain commands/*.mjs
├── src/
│   ├── shared/            Cross-process contracts (permissions.ts, plugin-host-api.ts, types/*.ts)
│   ├── main/              Electron Core: env/, ui/ (7-layer slots), browser/, net/, plugins/, rpc/, store/
│   ├── preload/           Type-safe contextBridge IPC preload
│   └── renderer/          React 19 + Vite 8 + Tailwind v4 + base-ui desktop shell
├── packages/plugin-sdk/   @warren/plugin-sdk TypeScript package contract
├── plugins/               Official & reference plugins (whistle, account-manager, example-*)
├── skills/warren/         Built-in Warren Agent Skill template
├── tests/                 Node unit tests (tests/*.test.ts) + Vitest/happy-dom UI tests (tests/ui/)
├── scripts/               Fixture server, changed-test selector, and regression suite
└── docs/                  Architecture plans, product specs, UI design language & handoff
```

### Verification Commands

```bash
npm run bootstrap:all             # Cleanly install root & official plugin deps and build single-file bundles
npm run verify:clean              # Run bootstrap:all followed by the full headless verification gate
npm run check:changed             # Daily workflow: oxlint + prettier + tsc + git-diff headless tests
npm run test:ui                   # Headless React UI test suite (Vitest + happy-dom)
npm run check                     # Full headless CI gate: plugin-deps/docs/bundle checks, lint, format, typecheck, unit + UI tests, Vite build
npx tsc -p tsconfig.check.json    # Full typecheck across src/, tests/, and @warren/plugin-sdk
```

### Documentation Map

| Topic | Document |
|---|---|
| Docs index & reading order | [`docs/README.md`](./docs/README.md) |
| 60→90+ trust & delivery refactoring plan | [`docs/WARREN-TRUST-AND-DELIVERY-PLAN-2026-12-25.md`](./docs/WARREN-TRUST-AND-DELIVERY-PLAN-2026-12-25.md) |
| Architecture decisions & current state | [`docs/HANDOFF.md`](./docs/HANDOFF.md) |
| Product requirements & CLI contracts | [`docs/PRD.md`](./docs/PRD.md) |
| Tech stack rationale | [`docs/TECH-STACK-RESEARCH.md`](./docs/TECH-STACK-RESEARCH.md) |
| Design system & component contract | [`docs/ui-design-language.md`](./docs/ui-design-language.md) |
| Plugin authoring guide & SDK | [`plugins/README.md`](./plugins/README.md) · [`packages/plugin-sdk/README.md`](./packages/plugin-sdk/README.md) |
| Build, signing & notarization | [`docs/RELEASE.md`](./docs/RELEASE.md) |

---

## License

Licensed under the [MIT License](./LICENSE).
