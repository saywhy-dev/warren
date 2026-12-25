/**
 * 浏览器观测、导航、动作、等待、差异对比与批处理 CLI 命令组（表驱动分发入口）。
 */
import { usageOf } from '../commands.mjs';
import { formatActionResultText, formatBatchResultText, formatBatchSummaryLines } from '../delta-formatter.mjs';
import { emitUntrustedText, parseJsonArg, print } from '../formatters.mjs';
import { createOutputBuffer, isHardStopError } from '../output-buffer.mjs';
import { BROWSER_ACTION_HANDLERS } from './browser-actions.mjs';
import { BROWSER_OPS_HANDLERS } from './browser-ops.mjs';
import { BROWSER_READ_HANDLERS } from './browser-read.mjs';

const BROWSER_HANDLERS = {
  ...BROWSER_ACTION_HANDLERS,
  ...BROWSER_READ_HANDLERS,
  ...BROWSER_OPS_HANDLERS,
};

export async function runBatchCommand({ args, flags, asJson, call, readStdin, withLease }) {
  const environmentId = args[1] ?? process.env.WARREN_ENV;
  if (!environmentId) {
    console.error(
      "用法: warren batch <env> [--bail] [--no-changes] [--no-text] [--auto-dialog=accept|dismiss] [--json] <<'EOF' ... EOF",
    );
    return 1;
  }
  const raw = (await readStdin()).trim();
  if (!raw) {
    console.error('BAD_REQUEST: batch 需要从 stdin 传入步骤列表（逐行命令或 JSON 数组）');
    return 1;
  }
  const params = raw.startsWith('[') ? { steps: parseJsonArg(raw, 'batch steps') } : { script: raw };
  const result = await withLease(environmentId, flags, 'warren batch', (leaseId) =>
    call('browser.batch', {
      id: environmentId,
      leaseId,
      bail: Boolean(flags.bail),
      noChanges: Boolean(flags['no-changes']),
      noText: Boolean(flags['no-text']),
      ...(typeof flags['auto-dialog'] === 'string' ? { autoDialog: flags['auto-dialog'] } : {}),
      ...params,
    }),
  );
  if (asJson) {
    print(result, true);
  } else if (result?.hardStop && isHardStopError(result.hardStop.code)) {
    const buf = createOutputBuffer();
    buf.markHardStop(result.hardStop, { completedSteps: result.hardStop.completedSteps });
    const summaryLines = result.summary ? formatBatchSummaryLines(result.summary) : [];
    const text = summaryLines.length > 0 ? [buf.render(), ...summaryLines].join('\n') : buf.render();
    emitUntrustedText(text, flags, { source: 'batch-hard-stop', url: result.delta?.url });
  } else {
    emitUntrustedText(formatBatchResultText(result), flags, { source: 'batch', url: result?.delta?.url });
  }
  return result && result.ok === false ? 1 : 0;
}

function createBrowserContext({ args, flags, asJson, call, readStdin, withLease }) {
  const environmentId = args[2] ?? process.env.WARREN_ENV;
  const autoDialogOpt = typeof flags['auto-dialog'] === 'string' ? { autoDialog: flags['auto-dialog'] } : {};
  const commonTimeout = typeof flags.timeout === 'string' ? { timeoutMs: Number(flags.timeout) } : {};
  const deltaOpt = {
    includeDelta: !flags['no-changes'],
    includeText: !flags['no-text'],
  };
  const emitAction = (label, res) => {
    if (asJson) {
      print(res, true);
      return;
    }
    emitUntrustedText(formatActionResultText(label, res), flags, {
      source: 'action',
      url: res?.delta?.url ?? res?.url,
    });
  };
  const emitObserved = (source, value) => {
    if (asJson) {
      print(value, true);
      return;
    }
    const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
    emitUntrustedText(text, flags, { source });
  };
  return {
    args,
    flags,
    asJson,
    call,
    readStdin,
    withLease,
    environmentId,
    autoDialogOpt,
    commonTimeout,
    deltaOpt,
    emitAction,
    emitObserved,
    emitUntrustedText,
    print,
  };
}

export async function runBrowserCommand(input) {
  const sub = input.args[1];
  const handler = sub && Object.hasOwn(BROWSER_HANDLERS, sub) ? BROWSER_HANDLERS[sub] : undefined;
  if (!handler) {
    console.error(usageOf('browser'));
    return 1;
  }
  return handler(createBrowserContext(input));
}
