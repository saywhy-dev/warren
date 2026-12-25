/**
 * 离线双空间协作演示页（`warren://demo`）与本地 Agent 连接诊断助手。
 *
 * - 零外网资源、零 `<script>`、零 IPC 后门，完全通过 HTML 表单 GET 提交至环境自身 `warren://` 协议处理器；
 * - `?role=person` 展示双空间说明与独立草稿区；`?role=agent` 展示可被标准 BrowserController fill/check/click 操作的确定性本地任务清单。
 */
import net from 'node:net';
import { escapeHtml } from './newtab.ts';

export const DEMO_URL = 'warren://demo';
export const ONBOARDING_DEMO_ENV_ID = 'warren-demo';
export const ONBOARDING_DEMO_ENV_NAME = '协作示例';

export function demoUrl(environmentId: string, role: 'person' | 'agent'): string {
  return `${DEMO_URL}/?role=${role}&env=${encodeURIComponent(environmentId)}`;
}

export interface DemoPageOptions {
  role: 'person' | 'agent';
  environment?: { id: string; name: string; proxy?: string };
  note?: string;
  checked?: boolean;
  done?: boolean;
}

const DEMO_STYLE = `
  :root {
    color-scheme: light dark;
    --bg: #14171c;
    --surface: #1b1f27;
    --surface-soft: rgba(255, 255, 255, 0.04);
    --fg: #eef1f6;
    --muted: #9aa3b2;
    --border: rgba(255, 255, 255, 0.1);
    --accent: #3b82f6;
    --accent-fg: #ffffff;
    --ok-bg: rgba(34, 197, 94, 0.16);
    --ok-fg: #4ade80;
    --pending-bg: rgba(245, 158, 11, 0.14);
    --pending-fg: #fbbf24;
  }
  @media (prefers-color-scheme: light) {
    :root {
      --bg: #f6f8fb;
      --surface: #ffffff;
      --surface-soft: rgba(15, 23, 42, 0.03);
      --fg: #181c23;
      --muted: #5d6778;
      --border: rgba(15, 23, 42, 0.12);
      --accent: #2563eb;
      --accent-fg: #ffffff;
      --ok-bg: rgba(22, 163, 74, 0.12);
      --ok-fg: #15803d;
      --pending-bg: rgba(217, 119, 6, 0.12);
      --pending-fg: #b45309;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; min-height: 100vh; display: grid; place-content: center;
    padding: 2rem; background: var(--bg); color: var(--fg);
    font: 14px/1.6 -apple-system, "Helvetica Neue", "PingFang SC", sans-serif;
  }
  main {
    width: min(34rem, 100%); padding: 1.75rem 2rem; border-radius: 14px;
    background: var(--surface); border: 1px solid var(--border);
  }
  .meta { display: flex; align-items: center; justify-content: space-between; gap: .75rem; margin-bottom: .75rem; }
  .tag {
    display: inline-flex; align-items: center; gap: .35rem;
    padding: .2rem .6rem; border-radius: 999px; font-size: .75rem; font-weight: 600;
    background: var(--surface-soft); border: 1px solid var(--border); color: var(--fg);
  }
  .badge {
    display: inline-flex; align-items: center; padding: .2rem .6rem; border-radius: 999px;
    font-size: .75rem; font-weight: 600; background: var(--pending-bg); color: var(--pending-fg);
  }
  .badge[data-status="done"] { background: var(--ok-bg); color: var(--ok-fg); }
  h1 { margin: 0 0 .35rem; font-size: 1.35rem; font-weight: 600; letter-spacing: -.015em; }
  p { margin: .5rem 0; color: var(--muted); font-size: .875rem; }
  .id { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .8rem; color: var(--muted); }
  .panel {
    margin-top: 1.25rem; padding: 1rem; border-radius: 10px;
    background: var(--surface-soft); border: 1px solid var(--border);
  }
  label.field { display: block; font-size: .8125rem; font-weight: 500; margin-bottom: .4rem; color: var(--fg); }
  textarea, input[type="text"] {
    width: 100%; padding: .6rem .75rem; border-radius: 8px;
    border: 1px solid var(--border); background: var(--surface); color: var(--fg);
    font: inherit;
  }
  textarea { min-height: 5rem; resize: vertical; }
  .check-row {
    margin-top: .85rem; display: flex; align-items: center; gap: .5rem;
    font-size: .875rem; color: var(--fg);
  }
  button[type="submit"] {
    margin-top: 1rem; padding: .55rem 1rem; border: 0; border-radius: 8px;
    background: var(--accent); color: var(--accent-fg); font: inherit; font-weight: 600;
    cursor: pointer;
  }
  .steps { margin: 1.25rem 0 0; padding-left: 1.25rem; color: var(--muted); font-size: .84rem; display: grid; gap: .35rem; }
  .result {
    margin-top: 1rem; padding: .7rem .85rem; border-radius: 8px;
    background: var(--ok-bg); color: var(--ok-fg); font-size: .84rem;
  }
  .checklist { list-style: none; padding: 0; margin: 0 0 .85rem; display: grid; gap: .35rem; font-size: .84rem; }
  .check-input:checked + span { color: var(--ok-fg); font-weight: 600; }
`;

const DEMO_CSP = "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' warren://demo;";

export function demoPage(options: DemoPageOptions): string {
  const envName = escapeHtml(options.environment?.name ?? ONBOARDING_DEMO_ENV_NAME);
  const envId = escapeHtml(options.environment?.id ?? ONBOARDING_DEMO_ENV_ID);

  if (options.role === 'agent') {
    const noteRaw = typeof options.note === 'string' ? options.note.slice(0, 200) : '';
    const noteEscaped = escapeHtml(noteRaw);
    const checked = Boolean(options.checked);
    const isDone = Boolean(options.done || checked);
    const badgeLabel = isDone ? '已完成 · Agent 已整理' : '待整理';

    return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="${DEMO_CSP}" />
<title>Agent 协作演示 · ${envName}</title>
<style>${DEMO_STYLE}</style>
</head>
<body>
<main data-role="agent" data-env-id="${envId}">
  <div class="meta">
    <span class="tag">Agent 空间 · 离线靶场</span>
    <span id="demo-status-badge" class="badge" data-status="${isDone ? 'done' : 'pending'}">${badgeLabel}</span>
  </div>
  <h1>${envName} · Agent 任务清单</h1>
  <div class="id">${envId}</div>
  <p>此页面完全离线运行，用于验证标准 BrowserController 操作（fill / check / click），不含任何网页 IPC 后门。</p>
  <form class="panel" method="GET" action="warren://demo/">
    <input type="hidden" name="role" value="agent" />
    <input type="hidden" name="env" value="${envId}" />
    <input type="hidden" name="done" value="1" />
    <ul class="checklist">
      <li>${isDone ? '✓' : '○'} 1. 在独立 Agent 空间打开离线演示页面</li>
      <li>${noteRaw ? '✓' : '○'} 2. 填写整理后的任务备注</li>
      <li>${isDone ? '✓' : '○'} 3. 勾选核对并提交完成标记</li>
    </ul>
    <label class="field" for="demo-task-note">任务整理备注</label>
    <input id="demo-task-note" name="note" type="text" value="${noteEscaped}" placeholder="填入整理后的任务备注" />
    <label class="check-row" for="demo-step-check">
      <input id="demo-step-check" class="check-input" name="checked" type="checkbox" value="1"${checked ? ' checked' : ''} />
      <span>确认已完成本地核对</span>
    </label>
    <button id="demo-mark-done" type="submit">标记完成</button>
  </form>
  ${isDone ? `<p id="demo-recorded-note" class="result">已完成记录${noteRaw ? `：${noteEscaped}` : '（无备注）'}</p>` : ''}
</main>
</body>
</html>
`;
  }

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="${DEMO_CSP}" />
<title>我的空间演示 · ${envName}</title>
<style>${DEMO_STYLE}</style>
</head>
<body>
<main data-role="person" data-env-id="${envId}">
  <div class="meta">
    <span class="tag">我的空间 · 独立焦点</span>
    <span class="badge" data-status="done">人工专属</span>
  </div>
  <h1>${envName} · 双空间协作说明</h1>
  <div class="id">${envId}</div>
  <p>「我的空间」与「Agent 空间」共享同一环境的 Cookie、登录态与代理出口，但标签集合与输入焦点彼此独立。</p>
  <div class="panel">
    <label class="field" for="person-note">我的独立笔记（不会被 Agent 动作覆盖）</label>
    <textarea id="person-note" name="personNote" placeholder="在这里随手记下草稿，观察 Agent 在右侧空间执行时此输入框保持不变。"></textarea>
  </div>
  <ol class="steps">
    <li>切换到「Agent 空间」或打开双面同屏，查看 Agent 刚刚完成的任务清单与徽章。</li>
    <li>点击「由我接管」可立即作废旧会话写锁并亲自编辑 Agent 空间页面。</li>
    <li>点击「仅结束托管」可解除护盾与休眠保护，同时保持停留在当前我的空间页面。</li>
  </ol>
</main>
</body>
</html>
`;
}

export function buildSampleCommands(cliEntryPath: string, envId?: string): string[] {
  const safeId = envId && /^[a-z0-9][a-z0-9._-]*$/i.test(envId.trim()) ? envId.trim() : ONBOARDING_DEMO_ENV_ID;
  const quotedCli = `"${cliEntryPath.replace(/"/g, '\\"')}"`;
  return [
    `node ${quotedCli} env list`,
    `node ${quotedCli} browser open ${safeId} warren://demo?role=agent --read`,
    `node ${quotedCli} browser snapshot ${safeId} -i`,
    `node ${quotedCli} env finish ${safeId}`,
  ];
}

export function probeUnixSocket(socketPath: string, timeoutMs = 250): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(ok);
    };
    const socket = net.createConnection({ path: socketPath });
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

export interface AgentConnectionDiagnosticsInput {
  cliEntryPath: string;
  socketPath: string;
  appVersion: string;
  skillsInstalledCount: number;
  envId?: string;
  socketListening?: boolean;
}

export async function collectAgentConnectionDiagnostics(input: AgentConnectionDiagnosticsInput): Promise<{
  cliEntryPath: string;
  socketPath: string;
  socketListening: boolean;
  appVersion: string;
  skillsInstalledCount: number;
  sampleCommands: string[];
}> {
  const socketListening = input.socketListening ?? (await probeUnixSocket(input.socketPath));
  return {
    cliEntryPath: input.cliEntryPath,
    socketPath: input.socketPath,
    socketListening,
    appVersion: input.appVersion,
    skillsInstalledCount: input.skillsInstalledCount,
    sampleCommands: buildSampleCommands(input.cliEntryPath, input.envId),
  };
}
