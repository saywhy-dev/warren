/**
 * 批处理纯文本 DSL 解析器（从 `batch.ts` 拆分，表驱动分发）。
 */
import type { TargetInput } from '../../../shared/types.ts';
import type { InspectProp, InspectState } from './inspector.ts';

export type BatchStep =
  | { cmd: 'goto' | 'open'; url: string }
  | { cmd: 'back' | 'forward' | 'reload' }
  | { cmd: 'click' | 'dblclick' | 'hover' | 'focus' | 'check' | 'uncheck' | 'scrollintoview'; target: TargetInput }
  | { cmd: 'fill' | 'type'; target: TargetInput; value: string; submit?: boolean }
  | { cmd: 'press'; target?: TargetInput; key: string }
  | { cmd: 'select'; target: TargetInput; value: string }
  | { cmd: 'scroll'; direction?: 'up' | 'down' | 'left' | 'right'; amount?: number; target?: TargetInput }
  | {
      cmd: 'wait';
      ms?: number;
      selector?: string;
      text?: string;
      url?: string;
      loadState?: 'load' | 'domcontentloaded' | 'networkidle';
    }
  | { cmd: 'dialog'; action: 'accept' | 'dismiss'; prompt?: string }
  | { cmd: 'upload'; target: TargetInput; files: string[] }
  | { cmd: 'find'; by: string; spec: string; action: string; value?: string; name?: string; attr?: string }
  | { cmd: 'frame'; target: string }
  | { cmd: 'eval'; expr: string }
  | { cmd: 'screenshot'; path?: string; fullPage?: boolean; annotate?: boolean }
  | { cmd: 'snapshot'; interactive?: boolean; urls?: boolean; filter?: string; maxDepth?: number }
  | {
      cmd: 'read';
      selector?: string;
      data?: boolean;
      links?: boolean | string;
      scroll?: boolean;
      outline?: boolean;
      filter?: string;
    }
  | { cmd: 'get'; prop: InspectProp; target?: TargetInput; attr?: string }
  | { cmd: 'is'; state: InspectState; target: TargetInput }
  | { cmd: 'note'; action: 'get' | 'set' | 'append'; site: string; text?: string };

const WRITE_VERBS = new Set([
  'goto',
  'open',
  'back',
  'forward',
  'reload',
  'click',
  'dblclick',
  'hover',
  'focus',
  'fill',
  'type',
  'press',
  'select',
  'check',
  'uncheck',
  'scroll',
  'scrollintoview',
  'dialog',
  'upload',
  'eval',
  'frame',
]);

const READ_FIND_ACTIONS = new Set(['text', 'html', 'value', 'attr', 'box', 'visible', 'enabled', 'checked']);

function badRequest(message: string): Error {
  return Object.assign(new Error(message), { code: 'BAD_REQUEST' });
}

function needArg(value: string | undefined, message: string): string {
  if (value === undefined || value === '') throw badRequest(message);
  return value;
}

/** 拆分单行 shell 风格参数（支持双引号、单引号与反斜杠转义）。 */
function tokenizeLine(line: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let escaping = false;

  for (const ch of line) {
    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaping = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) tokens.push(current);
  return tokens;
}

type StepParser = (rest: string[]) => BatchStep;

function parseTargetOnly(
  cmd: 'click' | 'dblclick' | 'hover' | 'focus' | 'check' | 'uncheck' | 'scrollintoview',
): StepParser {
  return (rest) => ({ cmd, target: needArg(rest[0], `${cmd} 缺少 target`) });
}

function parseFillOrType(cmd: 'fill' | 'type'): StepParser {
  return (rest) => {
    const submit = rest.includes('--submit');
    const pos = rest.filter((t) => t !== '--submit');
    if (!pos[0] || pos[1] === undefined) throw badRequest(`${cmd} 需要 target 与 value`);
    return { cmd, target: pos[0], value: pos[1], ...(submit ? { submit: true } : {}) };
  };
}

function parseWaitStep(rest: string[]): BatchStep {
  const first = rest[0];
  if (!first) return { cmd: 'wait', ms: 200 };
  if (/^\d+$/.test(first)) return { cmd: 'wait', ms: Math.max(0, Number(first)) };
  if (first === '--text' && rest[1]) return { cmd: 'wait', text: rest[1] };
  if (first === '--url' && rest[1]) return { cmd: 'wait', url: rest[1] };
  if (first === '--load' || first === 'load' || first === 'domcontentloaded' || first === 'networkidle') {
    const state = first === '--load' ? (rest[1] ?? 'load') : first;
    return { cmd: 'wait', loadState: state as 'load' | 'domcontentloaded' | 'networkidle' };
  }
  return { cmd: 'wait', selector: first };
}

function parseScrollStep(rest: string[]): BatchStep {
  const dir = (rest[0] ?? 'down').toLowerCase();
  const isDir = dir === 'up' || dir === 'down' || dir === 'left' || dir === 'right';
  const amount = Number(isDir ? (rest[1] ?? 500) : (rest[0] ?? 500));
  return {
    cmd: 'scroll',
    direction: isDir ? dir : 'down',
    amount: Number.isFinite(amount) ? amount : 500,
  };
}

const STEP_PARSERS: Record<string, StepParser> = {
  goto: (rest) => ({ cmd: 'goto', url: needArg(rest[0], 'goto 缺少 url') }),
  open: (rest) => ({ cmd: 'open', url: needArg(rest[0], 'open 缺少 url') }),
  back: () => ({ cmd: 'back' }),
  forward: () => ({ cmd: 'forward' }),
  reload: () => ({ cmd: 'reload' }),
  click: parseTargetOnly('click'),
  dblclick: parseTargetOnly('dblclick'),
  hover: parseTargetOnly('hover'),
  focus: parseTargetOnly('focus'),
  check: parseTargetOnly('check'),
  uncheck: parseTargetOnly('uncheck'),
  scrollintoview: parseTargetOnly('scrollintoview'),
  fill: parseFillOrType('fill'),
  type: parseFillOrType('type'),
  press: (rest) =>
    rest.length >= 2
      ? { cmd: 'press', target: rest[0], key: rest[1]! }
      : { cmd: 'press', key: needArg(rest[0], 'press 需要 key') },
  select: (rest) => {
    if (!rest[0] || rest[1] === undefined) throw badRequest('select 需要 target 与 value');
    return { cmd: 'select', target: rest[0], value: rest[1] };
  },
  scroll: parseScrollStep,
  wait: parseWaitStep,
  dialog: (rest) => {
    const action = (rest[0] ?? 'accept').toLowerCase();
    if (action !== 'accept' && action !== 'dismiss') throw badRequest('dialog 仅支持 accept | dismiss');
    return { cmd: 'dialog', action, prompt: rest[1] };
  },
  upload: (rest) => {
    if (!rest[0] || rest.length < 2) throw badRequest('upload 需要 target 与至少一个文件路径');
    return { cmd: 'upload', target: rest[0], files: rest.slice(1) };
  },
  find: (rest) => {
    if (!rest[0] || !rest[1] || !rest[2]) throw badRequest('find 需要 <by> <spec> <action> [value]');
    return { cmd: 'find', by: rest[0], spec: rest[1], action: rest[2], value: rest[3] };
  },
  frame: (rest) => ({ cmd: 'frame', target: needArg(rest[0], 'frame 需要 main 或 frameId/序号') }),
  eval: (rest) => ({ cmd: 'eval', expr: needArg(rest.join(' '), 'eval 需要表达式') }),
  screenshot: (rest) => {
    const outPath = rest.find((t) => !t.startsWith('-'));
    return {
      cmd: 'screenshot',
      ...(outPath ? { path: outPath } : {}),
      ...(rest.includes('--full-page') ? { fullPage: true } : {}),
      ...(rest.includes('--annotate') ? { annotate: true } : {}),
    };
  },
  snapshot: (rest) => {
    const filterIdx = rest.indexOf('--filter');
    const filter = filterIdx >= 0 ? rest[filterIdx + 1] : undefined;
    return {
      cmd: 'snapshot',
      interactive: rest.includes('-i') || rest.includes('--interactive'),
      urls: rest.includes('-u') || rest.includes('--urls'),
      ...(filter ? { filter } : {}),
    };
  },
  read: (rest) => ({
    cmd: 'read',
    selector: rest.find((t) => !t.startsWith('-')),
    data: rest.includes('--data'),
    links: rest.includes('--links'),
    scroll: rest.includes('--scroll'),
    outline: rest.includes('--outline'),
  }),
  get: (rest) => ({
    cmd: 'get',
    prop: needArg(rest[0], 'get 需要属性名') as InspectProp,
    target: rest[1],
    attr: rest[2],
  }),
  is: (rest) => {
    if (!rest[0] || !rest[1]) throw badRequest('is 需要状态名与 target');
    return { cmd: 'is', state: rest[0] as InspectState, target: rest[1] };
  },
  note: (rest) => ({
    cmd: 'note',
    action: (rest[0] ?? 'get') as 'get' | 'set' | 'append',
    site: needArg(rest[1], 'note 需要 site'),
    text: rest.slice(2).join(' '),
  }),
};

/** 将纯文本多行批处理指令（每行一条）解析为结构化 `BatchStep[]`。 */
export function parseBatchLines(text: string): BatchStep[] {
  const steps: BatchStep[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const tokens = tokenizeLine(trimmed);
    if (tokens.length === 0) continue;
    const cmd = tokens[0]!.toLowerCase();
    const parser = Object.hasOwn(STEP_PARSERS, cmd) ? STEP_PARSERS[cmd] : undefined;
    if (!parser) throw badRequest(`未知 batch 指令：${tokens[0]}`);
    steps.push(parser(tokens.slice(1)));
  }
  return steps;
}

export function hasWriteSteps(steps: BatchStep[]): boolean {
  return steps.some((step) => {
    if (step.cmd === 'find') return !READ_FIND_ACTIONS.has(step.action);
    return WRITE_VERBS.has(step.cmd);
  });
}
