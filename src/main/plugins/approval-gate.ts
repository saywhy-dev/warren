/**
 * 插件高危动作审批门（零运行时 `import 'electron'`）。
 *
 * 设计红线（对照 v2.3 B1 / B2 / H1 / H2 / M10）：
 * - 按「是否引入或变更可执行代码 / 同 Realm 前端」强制必审，无视 `pluginPolicy === 'auto'`；
 * - 审批卡顶部携带不可折叠红色风险揭示文案；更新卡展示 `旧摘要 → 新摘要`、真实来源与一致性；
 * - 仅接受独立 `OverlayHost` `webContents` 携带一次性 `approvalNonce` 的专属确认通道；
 * - 非抢占 FIFO 队列 + 含 `preparedDigest` 单飞合并 + 绑定 RPC 连接断开撤卡；
 * - 隐藏态 / 后台态分级（`WARREN_BACKGROUND=1` 或无窗立即拒；隐藏/最小化不抢焦点发通知，15s 超时）。
 */
import type {
  AccessMode,
  FullAccessOptions,
  PluginAdminCaller,
  PluginApprovalActionKind,
  PluginApprovalOverlayRequest,
  PluginPolicy,
  PluginRuntime,
  UnrestrictedFillApprovalMeta,
} from '../../shared/types.ts';
import { resolveFullAccessOptions } from '../domain/approval.ts';

export interface ApprovalFingerprint {
  existed: boolean;
  installedDigest: string;
  runtime?: PluginRuntime;
  hasApp?: boolean;
  granted: string[];
  revoked: string[];
  enabled: boolean;
  policy: PluginPolicy;
  accessMode?: AccessMode;
  fullAccessOptions?: FullAccessOptions;
  preparedDigest?: string;
  devLinkPath?: string;
}

export interface ApprovalEvalInput {
  adminCaller: PluginAdminCaller;
  actionKind: PluginApprovalActionKind;
  policy: PluginPolicy;
  /** 未传时按 `'standard'` 兜底（fail-closed），真实运行态由宿主从 `appSettings()` 显式注入。 */
  accessMode?: AccessMode;
  fullAccessOptions?: FullAccessOptions;
  pluginId: string;
  pluginName?: string;
  runtime?: PluginRuntime;
  hasApp?: boolean;
  previousRuntime?: PluginRuntime;
  previousHasApp?: boolean;
  installedDigest?: string;
  preparedDigest?: string;
  source?: string;
  previousSource?: string;
  purgeData?: boolean;
  permissions?: string[];
  /** 已显式撤销的 confirm 权限列表（用于拦截 `agent-rpc` 在 `auto` 策略下静默重授）。 */
  revoked?: readonly string[];
  settingKey?: string;
  settingLabel?: string;
  settingValuePreview?: string;
  devLinkPath?: string;
  /** OD-2：未限域账号凭据填充的结构化来源元信息（主显完整 Origin 与子帧 Origin）。 */
  unrestrictedFillMeta?: UnrestrictedFillApprovalMeta;
  /** P1-3 / P2-3：当 git: 同名引用提交 SHA 漂移时透传至审批卡风险提示。 */
  gitTagMoved?: { previousSha: string; nextSha: string; ref?: string };
  /** 仅原生 `dialog.showOpenDialog` 且未挂载非官方前端时可跳过二次 `devLink` 审批卡。 */
  skipNativeDialogApproval?: boolean;
  canonicalArgs?: unknown;
  signal?: AbortSignal;
  deadlineAt?: number;
}

export type ApprovalErrorCode =
  | 'PLUGIN_APPROVAL_DENIED'
  | 'PLUGIN_APPROVAL_TIMEOUT'
  | 'PLUGIN_APPROVAL_REQUIRED_HEADLESS'
  | 'PLUGIN_APPROVAL_WINDOW_HIDDEN';

export interface ApprovalGateDeps {
  isHeadless?: () => boolean;
  isWindowVisible?: () => boolean;
  waitWindowVisible?: (timeoutMs: number, signal?: AbortSignal) => Promise<boolean>;
  notifyHiddenWindow?: (title: string, body: string) => void;
  isOverlayOpen?: () => boolean;
  openApprovalOverlay?: (request: PluginApprovalOverlayRequest) => Promise<boolean | null>;
  cancelApprovalOverlay?: (nonce: string) => void;
  now?: () => number;
  defaultTimeoutMs?: number;
  hiddenWindowTimeoutMs?: number;
  notifyDebounceMs?: number;
}

const CODE_EXEC_WARNING = '此插件的代码将以你的系统账户身份运行（sandbox 仅防误用，不防恶意代码）';
const APP_REALM_WARNING = '其界面代码运行在 Warren 主界面上下文中，可调用界面能力';
const DEV_LINK_WARNING =
  '警告：关联开发目录是持久代码执行通道！批准后，该本地目录未来的任何代码修改都将被自动热加载并以你的系统账户身份运行';
const UNRESTRICTED_FILL_WARNING =
  '该账号未绑定允许域名（unrestricted），请仔细核对下方完整目标站点 Origin（含协议 http/https 与端口）及子帧来源，谨防钓鱼或协议降级窃密';
const WHISTLE_LAN_LISTEN_WARNING =
  '高危风险：开启 LAN 监听将允许局域网设备连接 Whistle 端口，即使启用强随机认证与宿主机回环 SSRF 拦截仍存在内网暴露面，仅应在受控调试网络临时开启';

/** 判定是否为 `com.warren.whistle::allowLanListen` 开启高危设置动作（W-01 必审门）。 */
export function isHighRiskSettingEnable(input: ApprovalEvalInput): boolean {
  if (input.actionKind !== 'config.set') return false;
  if (input.pluginId !== 'com.warren.whistle' || input.settingKey !== 'allowLanListen') return false;
  const raw = String(input.settingValuePreview ?? '')
    .trim()
    .replace(/^["']|["']$/g, '')
    .toLowerCase();
  return raw === 'true' || raw === '1' || raw === 'yes' || raw === 'on';
}

const DEFAULT_TIMEOUT_MS = 45_000;
const DEFAULT_HIDDEN_TIMEOUT_MS = 15_000;
const DEFAULT_NOTIFY_DEBOUNCE_MS = 5_000;

function canonicalize(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalize(v)}`).join(',')}}`;
}

export function approvalError(code: ApprovalErrorCode, message: string): Error & { code: ApprovalErrorCode } {
  return Object.assign(new Error(message), { code });
}

function isSameFullAccessOptions(a?: FullAccessOptions, b?: FullAccessOptions): boolean {
  if (!a && !b) return true;
  const left = resolveFullAccessOptions(a);
  const right = resolveFullAccessOptions(b);
  return (
    left.unrestrictedFill === right.unrestrictedFill &&
    left.pluginExec === right.pluginExec &&
    left.devLinkAndLan === right.devLinkAndLan &&
    left.respectRevoked === right.respectRevoked
  );
}

export function isSameFingerprint(a: ApprovalFingerprint, b: ApprovalFingerprint): boolean {
  if (a.existed !== b.existed) return false;
  if (a.installedDigest !== b.installedDigest) return false;
  if (a.runtime !== b.runtime) return false;
  if (Boolean(a.hasApp) !== Boolean(b.hasApp)) return false;
  if (a.enabled !== b.enabled) return false;
  if (a.policy !== b.policy) return false;
  if ((a.accessMode ?? 'standard') !== (b.accessMode ?? 'standard')) return false;
  if (!isSameFullAccessOptions(a.fullAccessOptions, b.fullAccessOptions)) return false;
  if ((a.preparedDigest ?? '') !== (b.preparedDigest ?? '')) return false;
  if ((a.devLinkPath ?? '') !== (b.devLinkPath ?? '')) return false;
  const sortStr = (list: string[]) => [...new Set(list)].sort().join('\0');
  return sortStr(a.granted) === sortStr(b.granted) && sortStr(a.revoked) === sortStr(b.revoked);
}

/** 判断申请授予的权限是否与显式 `revoked` 黑名单存在交集（纯函数，降低主判定函数圈复杂度）。 */
export function hasRevokedPermissionOverlap(
  requestedPerms?: readonly string[],
  revokedList?: readonly string[],
): boolean {
  if (!requestedPerms?.length || !revokedList?.length) return false;
  const revokedSet = new Set(revokedList);
  return requestedPerms.some((perm) => revokedSet.has(perm));
}

function isMandatoryAgentRpcAction(input: ApprovalEvalInput, fullAccess: boolean, opts: FullAccessOptions): boolean {
  const isExecCode = input.runtime === 'host' || input.runtime === 'sandbox' || Boolean(input.hasApp);
  const digestChanged =
    input.preparedDigest !== undefined &&
    input.installedDigest !== undefined &&
    input.preparedDigest !== input.installedDigest;
  const runtimeEscalated = input.previousRuntime === 'sandbox' && input.runtime === 'host';
  const appAdded = !input.previousHasApp && Boolean(input.hasApp);
  const bypassPluginExec = fullAccess && opts.pluginExec;
  const bypassDevLink = fullAccess && opts.devLinkAndLan;
  const bypassRevoked = fullAccess && !opts.respectRevoked;

  if (input.actionKind === 'install' && isExecCode) return !bypassPluginExec;
  if (input.actionKind === 'enable' && isExecCode) return !bypassPluginExec;
  if (input.actionKind === 'update' && (digestChanged || runtimeEscalated || appAdded || isExecCode)) {
    return !bypassPluginExec;
  }
  if (input.actionKind === 'config.set' && input.runtime === 'host') return !bypassPluginExec;
  if (input.actionKind === 'uninstall' && input.purgeData === true) return !bypassPluginExec;
  if (input.actionKind === 'devLink') return !bypassDevLink;
  if (input.actionKind === 'ui-governance') return !bypassPluginExec;
  return (
    input.actionKind === 'grant' && hasRevokedPermissionOverlap(input.permissions, input.revoked) && !bypassRevoked
  );
}

/** 判定本次操作是否需要人工审批（`accessMode === 'full-access'` 按子开关放宽，缺省按 `'standard'` 兜底）。 */
export function requiresPluginApproval(input: ApprovalEvalInput): { required: boolean; mandatory: boolean } {
  const fullAccess = input.accessMode === 'full-access';
  const opts = resolveFullAccessOptions(input.fullAccessOptions);

  if (input.actionKind === 'account.unrestrictedFill') {
    if (fullAccess && opts.unrestrictedFill) return { required: false, mandatory: false };
    return { required: true, mandatory: true };
  }
  if (isHighRiskSettingEnable(input)) {
    if (fullAccess && opts.devLinkAndLan) return { required: false, mandatory: false };
    return { required: true, mandatory: true };
  }
  if (input.actionKind === 'devLink' && !input.skipNativeDialogApproval) {
    if (fullAccess && opts.devLinkAndLan) return { required: false, mandatory: false };
    return { required: true, mandatory: true };
  }
  if (input.adminCaller === 'trusted-ui') {
    const needUiGov = input.actionKind === 'ui-governance' && !(fullAccess && opts.pluginExec);
    return { required: needUiGov, mandatory: needUiGov };
  }

  // 无条件必审（无视 pluginPolicy === 'auto'；仅 Full Access 对应子项可放宽）
  if (isMandatoryAgentRpcAction(input, fullAccess, opts)) {
    return { required: true, mandatory: true };
  }

  // `full-access` 或 `pluginPolicy === 'auto'` 放行其余常规变更（尊重 respectRevoked）
  if (fullAccess || input.policy === 'auto') return { required: false, mandatory: false };

  return {
    required:
      input.actionKind === 'grant' ||
      input.actionKind === 'revoke' ||
      input.actionKind === 'setSkillExposed' ||
      input.actionKind === 'config.set' ||
      input.actionKind === 'uninstall' ||
      input.actionKind === 'disable',
    mandatory: false,
  };
}

const CODE_EXEC_ACTIONS = new Set<PluginApprovalActionKind>(['install', 'enable', 'update', 'devLink', 'config.set']);
const APP_REALM_ACTIONS = new Set<PluginApprovalActionKind>(['install', 'enable', 'update', 'devLink']);

function collectApprovalRiskWarnings(input: ApprovalEvalInput): string[] {
  const riskWarnings: string[] = [];
  const isExecCode = input.runtime === 'host' || input.runtime === 'sandbox';
  if (isExecCode && CODE_EXEC_ACTIONS.has(input.actionKind)) {
    riskWarnings.push(CODE_EXEC_WARNING);
  }
  if (input.hasApp && APP_REALM_ACTIONS.has(input.actionKind)) {
    riskWarnings.push(APP_REALM_WARNING);
  }
  if (input.actionKind === 'devLink') riskWarnings.push(DEV_LINK_WARNING);
  if (input.actionKind === 'account.unrestrictedFill') {
    riskWarnings.push(UNRESTRICTED_FILL_WARNING);
    const meta = input.unrestrictedFillMeta;
    if (meta?.origin.startsWith('http://') || meta?.frameOrigin?.startsWith('http://')) {
      riskWarnings.push('警告：目标页面或目标子帧使用非加密 HTTP 协议，凭据可能以明文在网络中传输！');
    }
    if (meta?.frameOrigin && meta.frameOrigin !== meta.origin) {
      riskWarnings.push('警告：目标输入框位于跨源子帧内，请同时核对顶层站点 Origin 与目标子帧 Origin');
    }
  }
  if (isHighRiskSettingEnable(input)) {
    riskWarnings.push(WHISTLE_LAN_LISTEN_WARNING);
  }
  if (input.actionKind === 'uninstall' && input.purgeData) {
    riskWarnings.push('此操作将永久销毁该插件的独立数据目录、KV 设置与日志，不可恢复');
  }
  if (input.actionKind === 'config.set' && input.runtime === 'host') {
    riskWarnings.push('修改全权 Node 插件配置可能改变其可执行路径或行为，请仔细核对参数值');
  }
  if (input.gitTagMoved) {
    const refLabel = input.gitTagMoved.ref ?? input.source ?? 'git ref';
    riskWarnings.push(
      `警告：检测到 Git 引用 ${refLabel} 指向的提交 SHA 发生漂移（${input.gitTagMoved.previousSha.slice(0, 8)} → ${input.gitTagMoved.nextSha.slice(0, 8)}），可能存在上游重指投毒风险`,
    );
  }
  return riskWarnings;
}

function buildApprovalDetails(
  input: ApprovalEvalInput,
  sourceChanged: boolean,
): Array<{ label: string; value: string }> {
  const details: Array<{ label: string; value: string }> = [];
  if (input.unrestrictedFillMeta) {
    const meta = input.unrestrictedFillMeta;
    details.push({ label: '目标站点 Origin', value: meta.origin });
    if (meta.frameOrigin && meta.frameOrigin !== meta.origin) {
      details.push({ label: '目标子帧 Origin', value: meta.frameOrigin });
    } else if (meta.frameOrigin) {
      details.push({ label: '目标帧 Origin', value: meta.frameOrigin });
    }
    if (meta.frameId) details.push({ label: '目标帧 ID', value: meta.frameId });
    if (meta.accountName || meta.accountId) {
      const label = meta.accountName
        ? meta.accountId
          ? `${meta.accountName} (#${meta.accountId})`
          : meta.accountName
        : `#${meta.accountId}`;
      details.push({ label: '账号', value: label });
    }
    details.push({ label: '目标空间', value: meta.space });
    if (meta.tabId) details.push({ label: '标签 ID', value: meta.tabId });
    if (meta.fieldKinds?.length) details.push({ label: '填充字段', value: meta.fieldKinds.join(', ') });
  }
  if (input.source) details.push({ label: '来源', value: input.source });
  if (input.actionKind === 'update') {
    const oldDigest = (input.installedDigest || '(空)').slice(0, 12);
    const newDigest = (input.preparedDigest || '(空)').slice(0, 12);
    details.push({ label: '摘要变更', value: `${oldDigest} → ${newDigest}` });
    if (input.previousSource) {
      details.push({
        label: '来源一致性',
        value: sourceChanged ? `已变更（原：${input.previousSource}）` : '与原安装源一致',
      });
    }
  } else if (input.preparedDigest) {
    details.push({ label: '产物摘要', value: input.preparedDigest.slice(0, 16) });
  }
  if (input.permissions?.length) details.push({ label: '权限', value: input.permissions.join(', ') });
  if (input.settingKey) {
    details.push({ label: '配置项', value: `${input.settingLabel ?? input.settingKey} (${input.settingKey})` });
    if (input.settingValuePreview !== undefined) details.push({ label: '新值', value: input.settingValuePreview });
  }
  if (input.devLinkPath) details.push({ label: '开发目录', value: input.devLinkPath });
  return details;
}

function buildApprovalTitle(
  actionKind: PluginApprovalActionKind,
  pluginLabel: string,
  purgeData?: boolean,
  unrestrictedFillMeta?: UnrestrictedFillApprovalMeta,
): string {
  const titleByAction: Record<PluginApprovalActionKind, string> = {
    install: `批准安装插件「${pluginLabel}」`,
    enable: `批准启用插件「${pluginLabel}」`,
    disable: `批准停用插件「${pluginLabel}」`,
    update: `批准更新插件「${pluginLabel}」`,
    'config.set': `批准修改插件配置「${pluginLabel}」`,
    uninstall: purgeData ? `批准彻底卸载并删除「${pluginLabel}」数据` : `批准卸载插件「${pluginLabel}」`,
    grant: `批准授予插件权限「${pluginLabel}」`,
    revoke: `批准撤销插件权限「${pluginLabel}」`,
    setSkillExposed: `批准变更插件 Skill 暴露「${pluginLabel}」`,
    devLink: `批准挂载开发目录「${pluginLabel}」`,
    'ui-governance': `二次确认敏感治理操作`,
    'account.unrestrictedFill': unrestrictedFillMeta?.accountName
      ? `批准向站点填充未限域账号「${unrestrictedFillMeta.accountName}」`
      : '批准向站点填充未限域账号凭据',
  };
  return titleByAction[actionKind];
}

export function buildApprovalRequest(
  input: ApprovalEvalInput,
  nonce: string,
  mandatory: boolean,
): PluginApprovalOverlayRequest {
  const pluginLabel = input.pluginName ? `${input.pluginName} (${input.pluginId})` : input.pluginId;
  const sourceChanged = Boolean(input.source && input.previousSource && input.source !== input.previousSource);
  const summary =
    input.actionKind === 'ui-governance'
      ? `当前主窗口已挂载非官方前端插件，来自主窗的敏感治理请求需要你在独立确认层核准。`
      : input.actionKind === 'account.unrestrictedFill'
        ? `请求向 ${input.unrestrictedFillMeta?.origin ?? '当前站点'} 填充未绑定域名的账号凭据（无视 auto 与 trusted-ui，逐次独立核准）。`
        : isHighRiskSettingEnable(input)
          ? `请求开启 ${pluginLabel} 的局域网监听（allowLanListen），此为高危网络暴露设置，须人工核准。`
          : `外部 Agent 请求对 ${pluginLabel} 执行 ${input.actionKind}${mandatory ? '（高敏动作，无视 auto 策略）' : ''}。`;

  return {
    kind: 'pluginApproval',
    approvalNonce: nonce,
    actionKind: input.actionKind,
    pluginId: input.pluginId,
    pluginName: input.pluginName ?? input.pluginId,
    title: buildApprovalTitle(input.actionKind, pluginLabel, input.purgeData, input.unrestrictedFillMeta),
    summary,
    riskWarnings: collectApprovalRiskWarnings(input),
    ...(input.source ? { source: input.source } : {}),
    ...(input.actionKind === 'update' ? { sourceChanged } : {}),
    ...(input.installedDigest ? { oldDigest: input.installedDigest } : {}),
    ...(input.preparedDigest ? { newDigest: input.preparedDigest } : {}),
    ...(input.permissions?.length ? { permissions: [...input.permissions] } : {}),
    ...(input.actionKind === 'devLink' ? { isDevLink: true } : {}),
    ...(input.unrestrictedFillMeta ? { unrestrictedFillMeta: input.unrestrictedFillMeta } : {}),
    details: buildApprovalDetails(input, sourceChanged),
  };
}

interface Waiter {
  resolve: (value: void) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
  timer?: ReturnType<typeof setTimeout>;
}

interface QueuedFlight {
  key: string;
  input: ApprovalEvalInput;
  mandatory: boolean;
  waiters: Set<Waiter>;
  nonce?: string;
  cancelled: boolean;
  started: boolean;
  settled: boolean;
  overlayOpened: boolean;
  waitVisibleAbort?: AbortController;
}

export class PluginApprovalGate {
  #deps: ApprovalGateDeps;
  #flights = new Map<string, QueuedFlight>();
  #queue: QueuedFlight[] = [];
  #activeFlight?: QueuedFlight;
  #pumping = false;
  #lastNotifyAt = 0;

  constructor(deps: ApprovalGateDeps = {}) {
    this.#deps = deps;
  }

  #now(): number {
    return this.#deps.now ? this.#deps.now() : Date.now();
  }

  /** 主进程专属：当 `OverlayHost` 关闭（或被用户关闭其他草稿表单）时调用，继续泵出非抢占队列。 */
  notifyOverlayClosed(): void {
    void this.#pump();
  }

  /** 校验当前挂起的审批 nonce（供 `OverlayHost.resolveApproval` 二次守卫）。 */
  isActiveNonce(nonce: string): boolean {
    return Boolean(this.#activeFlight && this.#activeFlight.nonce === nonce && !this.#activeFlight.cancelled);
  }

  /** 请求审批；若不需要审批则 0ms 直接返回。调用方严禁在 `withPluginLock` 持锁态调用本方法。 */
  async request(input: ApprovalEvalInput): Promise<void> {
    const decision = requiresPluginApproval(input);
    if (!decision.required) return;

    const isHeadless = this.#deps.isHeadless ? this.#deps.isHeadless() : process.env.WARREN_BACKGROUND === '1';
    if (isHeadless) {
      throw approvalError(
        'PLUGIN_APPROVAL_REQUIRED_HEADLESS',
        `后台/无窗会话无法弹出人工审批卡，已拒绝高敏操作 ${input.actionKind}（${input.pluginId}）`,
      );
    }

    const defaultTimeoutMs = this.#deps.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    const effectiveTimeoutMs =
      input.deadlineAt !== undefined
        ? Math.min(defaultTimeoutMs, input.deadlineAt - this.#now() - 2_000)
        : defaultTimeoutMs;
    if (effectiveTimeoutMs <= 0) {
      throw approvalError('PLUGIN_APPROVAL_TIMEOUT', `审批预算已耗尽（${input.actionKind} / ${input.pluginId}）`);
    }

    if (input.signal?.aborted) {
      throw approvalError('PLUGIN_APPROVAL_DENIED', `请求方连接已断开，已取消审批 ${input.actionKind}`);
    }

    // OD-2：`account.unrestrictedFill` 强制禁用并发合并，确保两次请求绝不合并成一次点击
    const disableMerge = input.actionKind === 'account.unrestrictedFill';
    const key = disableMerge
      ? `unrestricted:${crypto.randomUUID()}`
      : JSON.stringify([
          input.actionKind,
          input.pluginId,
          canonicalize(input.canonicalArgs ?? {}),
          input.preparedDigest ?? '',
        ]);

    let flight = this.#flights.get(key);
    if (!flight || flight.settled || flight.cancelled) {
      flight = {
        key,
        input,
        mandatory: decision.mandatory,
        waiters: new Set(),
        cancelled: false,
        started: false,
        settled: false,
        overlayOpened: false,
      };
      this.#flights.set(key, flight);
      this.#queue.push(flight);
    }

    return new Promise<void>((resolve, reject) => {
      const targetFlight = flight!;
      const onAbort = () => {
        this.#removeWaiter(
          targetFlight,
          waiter,
          approvalError('PLUGIN_APPROVAL_DENIED', `请求方连接已断开，已撤回审批卡（${input.actionKind}）`),
        );
      };
      const waiter: Waiter = {
        resolve,
        reject,
        cleanup: () => {
          if (waiter.timer) {
            clearTimeout(waiter.timer);
            waiter.timer = undefined;
          }
          input.signal?.removeEventListener('abort', onAbort);
        },
      };
      waiter.timer = setTimeout(() => {
        this.#removeWaiter(
          targetFlight,
          waiter,
          approvalError('PLUGIN_APPROVAL_TIMEOUT', `等待人工审批超时（${effectiveTimeoutMs}ms）`),
        );
      }, effectiveTimeoutMs);
      waiter.timer.unref?.();

      input.signal?.addEventListener('abort', onAbort, { once: true });
      targetFlight.waiters.add(waiter);
      void this.#pump();
    });
  }

  #removeWaiter(flight: QueuedFlight, waiter: Waiter, error: Error): void {
    if (!flight.waiters.delete(waiter)) return;
    waiter.cleanup();
    waiter.reject(error);
    if (flight.waiters.size === 0 && !flight.settled) {
      flight.cancelled = true;
      flight.settled = true;
      this.#flights.delete(flight.key);
      const qIdx = this.#queue.indexOf(flight);
      if (qIdx >= 0) this.#queue.splice(qIdx, 1);
      if (flight.overlayOpened && flight.nonce) {
        this.#deps.cancelApprovalOverlay?.(flight.nonce);
      }
      if (flight.waitVisibleAbort) {
        flight.waitVisibleAbort.abort();
        flight.waitVisibleAbort = undefined;
      }
      if (this.#activeFlight === flight) {
        this.#activeFlight = undefined;
        void this.#pump();
      }
    }
  }

  #settleFlight(flight: QueuedFlight, approved: boolean, error?: Error): void {
    if (flight.settled) return;
    flight.settled = true;
    this.#flights.delete(flight.key);
    if (this.#activeFlight === flight) this.#activeFlight = undefined;
    const waiters = [...flight.waiters];
    flight.waiters.clear();
    for (const waiter of waiters) {
      waiter.cleanup();
      if (approved) waiter.resolve();
      else {
        waiter.reject(
          error ?? approvalError('PLUGIN_APPROVAL_DENIED', `用户拒绝或关闭了审批卡（${flight.input.actionKind}）`),
        );
      }
    }
  }

  async #pump(): Promise<void> {
    if (this.#pumping || this.#activeFlight) return;
    if (this.#deps.isOverlayOpen?.()) return;

    while (this.#queue.length > 0 && !this.#activeFlight) {
      if (this.#deps.isOverlayOpen?.()) return;
      const flight = this.#queue.shift()!;
      if (flight.cancelled || flight.settled || flight.waiters.size === 0) continue;

      this.#activeFlight = flight;
      flight.started = true;
      this.#pumping = true;
      try {
        // 检查主窗可见性（隐藏/最小化时绝不抢前台焦点）
        const visible = this.#deps.isWindowVisible ? this.#deps.isWindowVisible() : true;
        if (!visible) {
          const now = this.#now();
          const debounceMs = this.#deps.notifyDebounceMs ?? DEFAULT_NOTIFY_DEBOUNCE_MS;
          if (now - this.#lastNotifyAt >= debounceMs) {
            this.#lastNotifyAt = now;
            this.#deps.notifyHiddenWindow?.(
              'Warren 需要你的确认',
              `Agent 请求对 ${flight.input.pluginName ?? flight.input.pluginId} 执行 ${flight.input.actionKind}`,
            );
          }
          const hiddenTimeoutMs = this.#deps.hiddenWindowTimeoutMs ?? DEFAULT_HIDDEN_TIMEOUT_MS;
          const ac = new AbortController();
          flight.waitVisibleAbort = ac;
          let becameVisible = false;
          try {
            becameVisible = this.#deps.waitWindowVisible
              ? await this.#deps.waitWindowVisible(hiddenTimeoutMs, ac.signal)
              : false;
          } finally {
            if (flight.waitVisibleAbort === ac) flight.waitVisibleAbort = undefined;
          }
          if (flight.cancelled || flight.waiters.size === 0) continue;
          if (!becameVisible) {
            this.#settleFlight(
              flight,
              false,
              approvalError(
                'PLUGIN_APPROVAL_WINDOW_HIDDEN',
                `主窗口处于隐藏/最小化状态，${hiddenTimeoutMs}ms 内未唤起确认，已拒绝操作`,
              ),
            );
            continue;
          }
        }

        // 若等待窗口可见期间用户打开了其他浮层草稿，重新放回队头非抢占等待
        if (this.#deps.isOverlayOpen?.()) {
          flight.started = false;
          this.#activeFlight = undefined;
          this.#queue.unshift(flight);
          return;
        }

        const nonce = crypto.randomUUID();
        flight.nonce = nonce;
        const request = buildApprovalRequest(flight.input, nonce, flight.mandatory);
        flight.overlayOpened = true;
        const openFn = this.#deps.openApprovalOverlay;
        if (!openFn) {
          this.#settleFlight(
            flight,
            false,
            approvalError('PLUGIN_APPROVAL_REQUIRED_HEADLESS', '审批浮层不可用，已拒绝高敏操作'),
          );
          continue;
        }
        const decision = await openFn(request);
        flight.overlayOpened = false;
        if (flight.cancelled || flight.waiters.size === 0) continue;
        this.#settleFlight(flight, decision === true);
      } catch (error) {
        flight.overlayOpened = false;
        if (!flight.cancelled) {
          const err =
            error instanceof Error ? error : approvalError('PLUGIN_APPROVAL_DENIED', `审批流程异常: ${String(error)}`);
          this.#settleFlight(flight, false, err);
        }
      } finally {
        this.#pumping = false;
        if (this.#activeFlight === flight) this.#activeFlight = undefined;
      }
    }
  }
}
