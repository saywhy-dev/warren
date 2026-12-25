export type PluginRuntime = 'sandbox' | 'host';

export type SpaceId = 'person' | 'agent';

export type BuiltinSettingsSection = 'general' | 'browser' | 'memory' | 'agent' | 'plugins' | 'diagnostics';

export interface OverlayFormOption {
  value: string;
  label: string;
}

/** 声明式表单字段：只描述，宿主自己画（校验与裁剪在主进程入口）。 */
export type OverlayFormField =
  | {
      type: 'text';
      key: string;
      label: string;
      placeholder?: string;
      initial?: string;
      required?: boolean;
      maxLength?: number;
    }
  | {
      type: 'textarea';
      key: string;
      label: string;
      placeholder?: string;
      initial?: string;
      required?: boolean;
      maxLength?: number;
    }
  | {
      type: 'number';
      key: string;
      label: string;
      initial?: number;
      min?: number;
      max?: number;
      step?: number;
      required?: boolean;
    }
  | { type: 'select'; key: string; label: string; initial?: string; options: OverlayFormOption[] }
  | { type: 'switch'; key: string; label: string; description?: string; initial?: boolean }
  | { type: 'checkbox'; key: string; label: string; description?: string; initial?: boolean };

/** text / textarea / select 给字符串，number 给数字（空且非必填时为空串），switch / checkbox 给布尔。 */
export type OverlayFormValues = Record<string, string | number | boolean>;

export interface OverlayFormRequest {
  title: string;
  description?: string;
  submitLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
  /** 谁在问：显示成标题下的一行小字，一般是插件名。 */
  source?: string;
  fields: OverlayFormField[];
}

/**
 * 可授予权限（共 14 项：`granted` 6 项 + `confirm` 8 项）。
 * 以下 5 项永久留在 `denied` 层，即使声明也不会生效：
 * `browser.evaluate` | `storage.cookie.read` | `storage.cookie.write` | `process.spawn` | `filesystem.read`
 */
export type PluginPermission =
  | 'environment.read'
  | 'environment.write'
  | 'browser.dom.read'
  | 'browser.screenshot'
  | 'browser.navigate'
  | 'browser.input'
  | 'storage.cookie.port'
  | 'vault.fill'
  | 'network.observe'
  | 'network.fetch'
  | 'ui.mount'
  | 'storage.write'
  | 'rpc.serve'
  | 'events.subscribe';

export interface PageKey {
  readonly envId: string;
  readonly runId?: string;
  readonly spaceId: SpaceId;
  readonly tabId: string;
  readonly documentVersion: number;
  readonly frameScope?: string;
}

export type SpaceLayoutMode = 'single' | 'split';

export interface PluginBrowserTargetOptions {
  environmentId?: string;
  space?: SpaceId;
  tabId?: string;
  expectedKey?: Partial<PageKey>;
}

export interface PluginNetFetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  environmentId?: string;
}

export interface PluginNetFetchResponse {
  ok: boolean;
  status: number;
  statusText: string;
  url: string;
  headers: Record<string, string>;
  body: string;
  byteLength: number;
}

export type PluginDisposeReason = 'shutdown' | 'reload' | 'update' | 'disable' | 'error';

export interface PluginCommandDecl {
  name: string;
  summary: string;
  timeoutMs?: number;
  inputSchema?: Record<string, unknown>;
}

export interface PluginSettingDescriptor {
  key: string;
  type: 'string' | 'number' | 'boolean' | 'select' | 'secret';
  label: string;
  description?: string;
  default?: string | number | boolean;
  options?: string[];
  /** 为 true 时修改该设置触发 worker 重启；默认 false 走无感 IPC 热推送（`host.settings.onChange`）。 */
  reloadOnChange?: boolean;
}

export interface PluginSettingValue {
  key: string;
  label: string;
  type: PluginSettingDescriptor['type'];
  description?: string;
  options?: string[];
  value?: string | number | boolean;
  configured: boolean;
  decryptionFailed?: boolean;
  plaintextReadOnly?: boolean;
}

export type PluginSurfaceKind =
  | 'railPage'
  | 'settingsSection'
  | 'envAction'
  | 'inspectorTab'
  | 'envBadge'
  | 'popover'
  | 'commandBarAction'
  | 'statusBadge';

export interface PluginSurfaceDecl {
  kind: PluginSurfaceKind;
  id: string;
  title: string;
  description?: string;
  icon?: string;
  command?: string;
  path?: string;
  shortcut?: string;
  requiresRunning?: boolean;
}

export type PluginBusEventType =
  | 'nav.committed'
  | 'lease.changed'
  | 'tab.created'
  | 'tab.activated'
  | 'space.switched'
  | 'env.status'
  | 'env.removed'
  | 'net.hit';

export interface PluginEventFilter {
  environmentId?: string;
  types?: PluginBusEventType[];
}

export interface PluginBusEvent {
  type: PluginBusEventType;
  environmentId: string;
  at: string;
  payload: Record<string, unknown>;
}

export interface PluginContributes {
  commands: PluginCommandDecl[];
  settings: PluginSettingDescriptor[];
  surfaces: PluginSurfaceDecl[];
  rpc: string[];
}

export interface WarrenSkillMetadata {
  entry: string;
  summary?: string;
  triggers?: string[];
  references?: string[];
}

export interface WarrenPackageMetadata {
  id: string;
  name: string;
  apiVersion: '4';
  runtime: PluginRuntime;
  server?: string;
  host?: string;
  app?: string;
  /** 可选前端样式表（最多 4 个包内相对 `.css` 路径）。 */
  styles?: string[];
  icon?: string;
  skill?: string | WarrenSkillMetadata;
  engines?: { warren?: string };
  permissions: PluginPermission[];
  contributes: PluginContributes;
}

/** 插件 package.json 的最小形状。 */
export interface WarrenPluginPackageJson {
  name: string;
  version: string;
  description?: string;
  dependencies?: Record<string, string>;
  bundleDependencies?: string[];
  warren: WarrenPackageMetadata;
}

export interface CookieSummary {
  name: string;
  domain: string;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  session: boolean;
  expirationDate?: number;
}

export interface CookieInput {
  name: string;
  value: string;
  domain: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  expirationDate?: number;
}

export interface PluginHostEnvironmentSummary {
  id: string;
  name: string;
  status: 'stopped' | 'starting' | 'running' | 'dormant' | 'error';
  proxy?: string;
  owner: 'none' | 'agent' | 'human';
  groupId?: string;
  currentUrl?: string;
  title?: string;
  error?: string;
}

export interface PluginHost {
  log: {
    debug(message: string): Promise<void>;
    info(message: string): Promise<void>;
    warn(message: string): Promise<void>;
    error(message: string): Promise<void>;
  };
  signal: {
    publish(channel: string, payload: unknown): Promise<{ ok: boolean } | void>;
  };
  events: {
    emit(type: string, message: string): Promise<{ ok: boolean }>;
    subscribe(
      filter: PluginEventFilter,
      handler: (event: PluginBusEvent) => void | Promise<void>,
    ): Promise<() => Promise<void>>;
    unsubscribe(subscriptionId: string): Promise<{ ok: boolean }>;
  };
  ui: {
    notify(message: string): Promise<{ ok: boolean } | void>;
  };
  storage: {
    kv: {
      get(key: string): Promise<unknown>;
      set(key: string, value: unknown): Promise<{ ok: boolean } | void>;
      delete(key: string): Promise<{ deleted: boolean } | boolean>;
      list(prefix?: string): Promise<Array<{ key: string; value: unknown }>>;
    };
    sql: {
      exec(sql: string): Promise<{ ok: boolean } | void>;
      run(sql: string, params?: unknown[]): Promise<unknown>;
      query(sql: string, params?: unknown[]): Promise<Array<Record<string, unknown>>>;
      migrate(statements: string[]): Promise<{ applied: number } | number>;
    };
  };
  /** 受控 Cookie 搬运通道（需 `storage.cookie.port` 权限，只搬运不返回 Cookie 明文值）。 */
  cookie: {
    names(options?: { url?: string }): Promise<CookieSummary[]>;
    copy(input: { from: string; to?: string; domain?: string; name?: string }): Promise<{ copied: number }>;
    import(input: { cookies: CookieInput[] }): Promise<{ imported: number }>;
    clear(input?: { domain?: string; name?: string }): Promise<{ removed: number }>;
  };
  settings: {
    get(): Promise<Record<string, string | number | boolean | undefined>>;
    onChange(listener: (values: Record<string, string | number | boolean | undefined>) => void): () => void;
  };
  process: {
    reportExternalPids(pids: number[]): Promise<{ accepted: number[]; rejected: number[] }>;
  };
  environment: {
    list(): Promise<
      Array<{ id: string; name: string; status: string; storagePath: string; proxy?: string; trustedCa?: string }>
    >;
    get(id: string): Promise<{
      id: string;
      name: string;
      status: string;
      storagePath: string;
      proxy?: string;
      trustedCa?: string;
    } | null>;
    update(input: { id: string; proxy?: string | null; trustedCa?: string | null }): Promise<unknown>;
    start(id: string): Promise<unknown>;
    stop(id: string): Promise<{ ok: boolean }>;
  };
  vault: {
    maskHint(username: string): Promise<string>;
  };
  net: {
    fetch(url: string, init?: PluginNetFetchInit): Promise<PluginNetFetchResponse>;
  };
  browser: {
    url(options?: PluginBrowserTargetOptions): Promise<string>;
    title(options?: PluginBrowserTargetOptions): Promise<string>;
    info(
      environmentId?: string,
      options?: PluginBrowserTargetOptions,
    ): Promise<{ url: string; title: string; loading: boolean; pageKey?: PageKey }>;
    detectLoginFields(
      environmentId?: string,
      options?: PluginBrowserTargetOptions,
    ): Promise<{
      url: string;
      host: string;
      step: 'single' | 'username-only' | 'password-only' | 'totp-only' | 'none';
      hasCaptcha: boolean;
      captchaKind?: 'recaptcha' | 'hcaptcha' | 'turnstile' | 'geetest' | 'slider' | 'image';
      formKind?: 'login' | 'signup' | 'change-password' | 'mfa' | 'unknown';
      fields: Record<string, unknown>;
      candidates: unknown[];
      pageKey?: PageKey;
    }>;
    events(options?: PluginBrowserTargetOptions): Promise<unknown[]>;
    snapshot(
      options?: PluginBrowserTargetOptions,
    ): Promise<{ url: string; title: string; nodes: unknown[]; pageKey?: PageKey }>;
    highlight(target?: unknown, options?: PluginBrowserTargetOptions): Promise<unknown>;
    screenshot(options?: Record<string, unknown> & PluginBrowserTargetOptions): Promise<unknown>;
    waitFor(
      predicate: Record<string, unknown>,
      options?: { timeoutMs?: number } & PluginBrowserTargetOptions,
    ): Promise<void>;
    waitForSelector(
      target: unknown,
      options?: { state?: string; timeoutMs?: number } & PluginBrowserTargetOptions,
    ): Promise<unknown>;
    waitForURL(
      matcher: unknown,
      options?: { timeoutMs?: number } & PluginBrowserTargetOptions,
    ): Promise<{ url: string }>;
    waitForFunction(
      fn: string,
      arg?: unknown,
      options?: { timeoutMs?: number; polling?: number } & PluginBrowserTargetOptions,
    ): Promise<unknown>;
    waitForLoadState(
      state?: string,
      options?: { timeoutMs?: number; idleMs?: number } & PluginBrowserTargetOptions,
    ): Promise<void>;
    waitForTimeout(ms: number, options?: PluginBrowserTargetOptions): Promise<void>;
    waitForEvent(kind: string, options?: { timeoutMs?: number } & PluginBrowserTargetOptions): Promise<unknown>;
    navigate(url: string, options?: Record<string, unknown> & PluginBrowserTargetOptions): Promise<{ url: string }>;
    reload(options?: Record<string, unknown> & PluginBrowserTargetOptions): Promise<{ url: string }>;
    goBack(options?: PluginBrowserTargetOptions): Promise<unknown>;
    goForward(options?: PluginBrowserTargetOptions): Promise<unknown>;
    click(target: unknown, options?: Record<string, unknown> & PluginBrowserTargetOptions): Promise<unknown>;
    dblclick(target: unknown, options?: Record<string, unknown> & PluginBrowserTargetOptions): Promise<unknown>;
    hover(target: unknown, options?: Record<string, unknown> & PluginBrowserTargetOptions): Promise<unknown>;
    drag(
      source: unknown,
      target: unknown,
      options?: Record<string, unknown> & PluginBrowserTargetOptions,
    ): Promise<unknown>;
    fill(
      target: unknown,
      value: string,
      options?: Record<string, unknown> & PluginBrowserTargetOptions,
    ): Promise<unknown>;
    selectOption(
      target: unknown,
      value: unknown,
      options?: { timeoutMs?: number } & PluginBrowserTargetOptions,
    ): Promise<unknown>;
    focus(target: unknown, options?: { timeoutMs?: number } & PluginBrowserTargetOptions): Promise<unknown>;
    press(key: string, options?: PluginBrowserTargetOptions): Promise<unknown>;
    setInputFiles(target: unknown, paths: string | string[], options?: PluginBrowserTargetOptions): Promise<unknown>;
    acceptDialog(promptText?: string, options?: PluginBrowserTargetOptions): Promise<unknown>;
    dismissDialog(options?: PluginBrowserTargetOptions): Promise<unknown>;
    openTab(
      url: string,
      options?: { environmentId?: string; space?: SpaceId; activate?: boolean } & PluginBrowserTargetOptions,
    ): Promise<unknown>;
    console(options?: { environmentId?: string }): Promise<unknown[]>;
    network(options?: { environmentId?: string }): Promise<unknown[]>;
    fillSecret(
      environmentId: string,
      target: unknown,
      value: string,
      options?: {
        space?: SpaceId;
        allowedDomains?: string[];
        allowedOrigins?: string[];
        strictOriginOnly?: boolean;
        requireDomains?: boolean;
        expectedOrigin?: string;
        expectedUrl?: string;
        expectedFrameId?: string;
        expectedFrameOrigin?: string;
        allowCrossOrigin?: boolean;
        allowCrossOriginPage?: boolean;
        allowCrossOriginFrame?: boolean;
        blockHttpDowngrade?: boolean;
        forbidSandboxFrame?: boolean;
        readOnlyAntiAutofill?: boolean;
        segmentedTargets?: unknown[];
        accountId?: string;
        accountName?: string;
        unrestrictedBatchId?: string;
        secretFieldKind?: 'username' | 'password' | 'totp' | 'extra' | `extra:${string}`;
        fieldKinds?: string[];
      } & PluginBrowserTargetOptions,
    ): Promise<{ filled: boolean; space: SpaceId }>;
  };
}

export interface PluginContext<I = unknown> {
  pluginId: string;
  environmentId?: string;
  command?: string;
  input?: I;
  leaseId?: string;
  caller?: 'ui' | 'agent';
  host: PluginHost;
}

export type PluginCommand<I = unknown, O = unknown> = (ctx: PluginContext<I>) => O | Promise<O>;

export type PluginRpcHandler<I = unknown, O = unknown> = (input: I, ctx: PluginContext<I>) => O | Promise<O>;

export interface PluginServerModule {
  activate?(ctx: PluginContext): void | Promise<void>;
  /** 销毁/重载/停用钩子（运行时同时兼容旧名 `deactivate`）。 */
  dispose?(ctx: PluginContext & { reason: PluginDisposeReason }): void | Promise<void>;
  commands?: Record<string, PluginCommand>;
  rpc?: Record<string, PluginRpcHandler>;
}

export type PluginEnvBadgeTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger';

export interface PluginEnvBadge {
  icon?: string;
  /** 最多 3 个字符；setter 会自动截断。 */
  label: string;
  tone?: PluginEnvBadgeTone;
}

export interface PluginEnvBadgeSurface {
  id: string;
  title: string;
  icon?: string;
  description?: string;
}

export interface PluginEnvBadgeSetter {
  set(envId: string, badge: PluginEnvBadge | null): void;
  clear(): void;
}

export interface PluginSurfaceProps {
  pluginId: string;
  environmentId?: string;
  space?: SpaceId;
  tabId?: string;
  documentVersion?: number;
  pageKey?: PageKey;
  layoutMode?: SpaceLayoutMode;
  url?: string;
  closePopover?: () => void;
  openPluginPage?: (surfaceId?: string) => void;
  openInspectorTab?: (surfaceId?: string) => void;
}

export interface PluginShellApi {
  closePopover(): Promise<void>;
  resizePopover(size: { width: number; height: number }): Promise<void>;
  openPopover(surfaceId: string, options?: { width?: number; height?: number }): void;
  openPage(surfaceId?: string): void;
  openSettings(section?: BuiltinSettingsSection): void;
  openInspectorTab(surfaceId?: string): void;
  openTab(environmentId: string, url: string, space?: SpaceId): Promise<void>;
  highlight(environmentId: string, selector?: string, space?: SpaceId): Promise<void>;
  notify(kind: 'success' | 'error' | 'info', title: string, description?: string): void;
  /**
   * 用宿主原生表单收一组值（主窗的面可用；独立浮窗会拒绝，那里用插件自己的内联表单）。
   * 返回 null = 用户取消；提交是值级的，回来之后再写数据，失败自己 toast。
   */
  openForm(request: OverlayFormRequest): Promise<OverlayFormValues | null>;
}

export interface PluginHostApi {
  environment: {
    list(): Promise<PluginHostEnvironmentSummary[]>;
    get(id: string): Promise<PluginHostEnvironmentSummary | null>;
    activeContext(): Promise<{
      environmentId: string;
      environmentName: string;
      status: PluginHostEnvironmentSummary['status'];
      space: SpaceId;
      tabId?: string;
      documentVersion?: number;
      pageKey?: PageKey;
      url?: string;
      title?: string;
    } | null>;
  };
  browser: {
    info(environmentId: string, options?: { space?: SpaceId }): Promise<{ url: string; title: string }>;
  };
}

export interface PluginSettingsHook {
  values: PluginSettingValue[];
  isLoading: boolean;
  refresh(): Promise<void>;
}

export interface PluginUiBaseProps {
  className?: string;
  children?: import('react').ReactNode;
  id?: string;
  title?: string;
  style?: import('react').CSSProperties;
  'aria-label'?: string;
  'aria-describedby'?: string;
  'data-slot'?: string;
  [key: string]: unknown;
}

export interface PluginUiButtonProps extends PluginUiBaseProps {
  variant?: 'default' | 'secondary' | 'outline' | 'ghost' | 'destructive' | 'destructive-ghost' | 'link';
  size?: 'default' | 'sm' | 'xs' | 'lg' | 'icon' | 'icon-md' | 'icon-sm' | 'icon-xs' | 'icon-lg';
  type?: 'button' | 'submit' | 'reset';
  disabled?: boolean;
  onClick?: (event: import('react').MouseEvent<HTMLButtonElement>) => void;
}

export interface PluginUiInputProps extends PluginUiBaseProps {
  type?: string;
  value?: string | number;
  defaultValue?: string | number;
  placeholder?: string;
  disabled?: boolean;
  readOnly?: boolean;
  autoComplete?: string;
  maxLength?: number;
  onChange?: (event: import('react').ChangeEvent<HTMLInputElement>) => void;
  onKeyDown?: (event: import('react').KeyboardEvent<HTMLInputElement>) => void;
}

export interface PluginUiTextareaProps extends PluginUiBaseProps {
  value?: string;
  defaultValue?: string;
  placeholder?: string;
  rows?: number;
  disabled?: boolean;
  readOnly?: boolean;
  maxLength?: number;
  onChange?: (event: import('react').ChangeEvent<HTMLTextAreaElement>) => void;
  onKeyDown?: (event: import('react').KeyboardEvent<HTMLTextAreaElement>) => void;
}

export interface PluginUiSwitchProps extends PluginUiBaseProps {
  checked?: boolean;
  defaultChecked?: boolean;
  disabled?: boolean;
  onCheckedChange?: (checked: boolean) => void;
}

export interface PluginUiCheckboxProps extends PluginUiBaseProps {
  checked?: boolean;
  defaultChecked?: boolean;
  disabled?: boolean;
  onCheckedChange?: (checked: boolean) => void;
}

export interface PluginUiBadgeProps extends PluginUiBaseProps {
  variant?: 'default' | 'secondary' | 'outline' | 'destructive' | 'success' | 'warning' | 'ghost';
}

export interface PluginUiDialogProps {
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  children?: import('react').ReactNode;
}

export interface PluginUiDialogTriggerProps extends PluginUiBaseProps {
  render?: import('react').ReactElement;
}

export interface PluginUiSelectProps {
  value?: string;
  defaultValue?: string;
  onValueChange?: (value: unknown) => void;
  disabled?: boolean;
  children?: import('react').ReactNode;
}

export interface PluginUiSelectItemProps extends PluginUiBaseProps {
  value: string;
  disabled?: boolean;
}

export interface PluginUiDropdownItemProps extends PluginUiBaseProps {
  variant?: 'default' | 'destructive';
  disabled?: boolean;
  inset?: boolean;
  onClick?: (event: import('react').MouseEvent<HTMLElement>) => void;
}

export interface PluginUiTabsProps extends PluginUiBaseProps {
  value?: string;
  defaultValue?: string;
  onValueChange?: (value: string) => void;
}

export interface PluginUiTabsTriggerProps extends PluginUiBaseProps {
  value: string;
  disabled?: boolean;
}

export interface PluginUiTabsContentProps extends PluginUiBaseProps {
  value: string;
  keepMounted?: boolean;
}

export interface PluginUiSimpleMenuItem {
  id: string;
  label: import('react').ReactNode;
  onClick?: () => void;
  disabled?: boolean;
  destructive?: boolean;
  icon?: import('react').ReactNode;
}

export interface PluginUiSimpleMenuGroup {
  label?: import('react').ReactNode;
  items: PluginUiSimpleMenuItem[];
}

export interface PluginUiSimpleMenuProps {
  trigger: import('react').ReactElement;
  label?: import('react').ReactNode;
  items?: PluginUiSimpleMenuItem[];
  groups?: PluginUiSimpleMenuGroup[];
  align?: 'start' | 'center' | 'end';
  side?: 'top' | 'right' | 'bottom' | 'left';
  contentClassName?: string;
}

export interface PluginUiSimpleSelectOption {
  value: string;
  label: import('react').ReactNode;
  disabled?: boolean;
}

export interface PluginUiSimpleSelectGroup {
  label?: import('react').ReactNode;
  options: PluginUiSimpleSelectOption[];
}

export interface PluginUiSimpleSelectProps {
  value?: string;
  defaultValue?: string;
  onValueChange?: (value: string) => void;
  placeholder?: string;
  label?: import('react').ReactNode;
  options?: PluginUiSimpleSelectOption[];
  groups?: PluginUiSimpleSelectGroup[];
  disabled?: boolean;
  id?: string;
  'aria-label'?: string;
  className?: string;
  contentClassName?: string;
}

/** 宿主注入的 `app.ui`（对应渲染层 `PLUGIN_UI`，以 React 组件与 Recipe 类名导出）。 */
export interface PluginUi {
  cn(...inputs: unknown[]): string;
  isImeEvent(event: unknown): boolean;
  toast: {
    success(message: string, options?: { description?: string }): unknown;
    error(message: string, options?: { description?: string }): unknown;
    info(message: string, options?: { description?: string }): unknown;
    warning(message: string, options?: { description?: string }): unknown;
  };
  cardSurfaceClass: string;
  controlFieldClass: string;
  elevatedMenuSurfaceClass: string;
  menuItemInteractiveClass: string;
  Icon: import('react').ComponentType<{ name: string; className?: string }>;
  PluginBrandGlyph?: import('react').ComponentType<{
    pluginId: string;
    icon?: string;
    variant?: 'icon' | 'chip';
    size?: number;
    className?: string;
    iconClassName?: string;
  }>;
  Button: import('react').ComponentType<PluginUiButtonProps>;
  IconButton: import('react').ComponentType<PluginUiButtonProps>;
  Input: import('react').ComponentType<PluginUiInputProps>;
  Textarea: import('react').ComponentType<PluginUiTextareaProps>;
  Switch: import('react').ComponentType<PluginUiSwitchProps>;
  Checkbox: import('react').ComponentType<PluginUiCheckboxProps>;
  Badge: import('react').ComponentType<PluginUiBadgeProps>;
  Kbd: import('react').ComponentType<PluginUiBaseProps>;
  StatusDot: import('react').ComponentType<PluginUiBaseProps>;
  StatusMark: import('react').ComponentType<PluginUiBaseProps>;
  Separator: import('react').ComponentType<PluginUiBaseProps>;
  Spinner: import('react').ComponentType<PluginUiBaseProps>;
  Alert: import('react').ComponentType<PluginUiBaseProps & { variant?: 'default' | 'warning' | 'destructive' }>;
  AlertTitle: import('react').ComponentType<PluginUiBaseProps>;
  AlertDescription: import('react').ComponentType<PluginUiBaseProps>;
  Card: import('react').ComponentType<PluginUiBaseProps>;
  CardHeader: import('react').ComponentType<PluginUiBaseProps>;
  CardTitle: import('react').ComponentType<PluginUiBaseProps>;
  CardDescription: import('react').ComponentType<PluginUiBaseProps>;
  CardAction: import('react').ComponentType<PluginUiBaseProps>;
  CardContent: import('react').ComponentType<PluginUiBaseProps>;
  CardFooter: import('react').ComponentType<PluginUiBaseProps>;
  SettingsSection: import('react').ComponentType<
    PluginUiBaseProps & {
      title: import('react').ReactNode;
      description?: import('react').ReactNode;
      actions?: import('react').ReactNode;
    }
  >;
  ItemGroup: import('react').ComponentType<PluginUiBaseProps>;
  Item: import('react').ComponentType<
    PluginUiBaseProps & { size?: 'compact' | 'default' | 'spacious'; interactive?: boolean }
  >;
  ItemMedia: import('react').ComponentType<PluginUiBaseProps>;
  ItemContent: import('react').ComponentType<PluginUiBaseProps>;
  ItemTitle: import('react').ComponentType<PluginUiBaseProps>;
  ItemDescription: import('react').ComponentType<PluginUiBaseProps>;
  ItemActions: import('react').ComponentType<PluginUiBaseProps>;
  ResizablePanelGroup: import('react').ComponentType<PluginUiBaseProps>;
  ResizablePanel: import('react').ComponentType<PluginUiBaseProps>;
  ResizableHandle: import('react').ComponentType<PluginUiBaseProps>;
  Collapsible: import('react').ComponentType<PluginUiBaseProps>;
  CollapsibleTrigger: import('react').ComponentType<PluginUiDialogTriggerProps>;
  CollapsibleContent: import('react').ComponentType<PluginUiBaseProps>;
  Field: import('react').ComponentType<PluginUiBaseProps & { orientation?: 'vertical' | 'horizontal' }>;
  FieldLabel: import('react').ComponentType<PluginUiBaseProps & { htmlFor?: string }>;
  FieldDescription: import('react').ComponentType<PluginUiBaseProps>;
  FieldError: import('react').ComponentType<PluginUiBaseProps>;
  Dialog: import('react').ComponentType<PluginUiDialogProps>;
  DialogTrigger: import('react').ComponentType<PluginUiDialogTriggerProps>;
  DialogClose: import('react').ComponentType<PluginUiDialogTriggerProps>;
  DialogContent: import('react').ComponentType<PluginUiBaseProps>;
  DialogHeader: import('react').ComponentType<PluginUiBaseProps>;
  DialogTitle: import('react').ComponentType<PluginUiBaseProps>;
  DialogDescription: import('react').ComponentType<PluginUiBaseProps>;
  DialogFooter: import('react').ComponentType<PluginUiBaseProps>;
  AlertDialog: import('react').ComponentType<PluginUiDialogProps>;
  AlertDialogContent: import('react').ComponentType<PluginUiBaseProps>;
  AlertDialogHeader: import('react').ComponentType<PluginUiBaseProps>;
  AlertDialogTitle: import('react').ComponentType<PluginUiBaseProps>;
  AlertDialogDescription: import('react').ComponentType<PluginUiBaseProps>;
  AlertDialogFooter: import('react').ComponentType<PluginUiBaseProps>;
  AlertDialogAction: import('react').ComponentType<PluginUiButtonProps>;
  AlertDialogCancel: import('react').ComponentType<PluginUiButtonProps>;
  Select: import('react').ComponentType<PluginUiSelectProps>;
  SelectTrigger: import('react').ComponentType<PluginUiBaseProps & { size?: 'sm' | 'default' }>;
  SelectValue: import('react').ComponentType<
    PluginUiBaseProps & {
      placeholder?: string;
      children?: import('react').ReactNode | ((value: unknown) => import('react').ReactNode);
    }
  >;
  SelectContent: import('react').ComponentType<PluginUiBaseProps>;
  SelectItem: import('react').ComponentType<PluginUiSelectItemProps>;
  SelectGroup: import('react').ComponentType<PluginUiBaseProps>;
  SelectLabel: import('react').ComponentType<PluginUiBaseProps>;
  SelectSeparator: import('react').ComponentType<PluginUiBaseProps>;
  DropdownMenu: import('react').ComponentType<PluginUiDialogProps>;
  DropdownMenuTrigger: import('react').ComponentType<PluginUiDialogTriggerProps>;
  DropdownMenuContent: import('react').ComponentType<
    PluginUiBaseProps & { align?: 'start' | 'center' | 'end'; side?: 'top' | 'right' | 'bottom' | 'left' }
  >;
  DropdownMenuGroup: import('react').ComponentType<PluginUiBaseProps>;
  DropdownMenuItem: import('react').ComponentType<PluginUiDropdownItemProps>;
  DropdownMenuLabel: import('react').ComponentType<PluginUiBaseProps>;
  DropdownMenuSeparator: import('react').ComponentType<PluginUiBaseProps>;
  SimpleMenu: import('react').ComponentType<PluginUiSimpleMenuProps>;
  SimpleSelect: import('react').ComponentType<PluginUiSimpleSelectProps>;
  Tooltip: import('react').ComponentType<PluginUiDialogProps>;
  TooltipProvider: import('react').ComponentType<PluginUiBaseProps>;
  TooltipTrigger: import('react').ComponentType<PluginUiDialogTriggerProps>;
  TooltipContent: import('react').ComponentType<PluginUiBaseProps>;
  ScrollArea: import('react').ComponentType<PluginUiBaseProps>;
  Tabs: import('react').ComponentType<PluginUiTabsProps>;
  TabsList: import('react').ComponentType<PluginUiBaseProps>;
  TabsTrigger: import('react').ComponentType<PluginUiTabsTriggerProps>;
  TabsContent: import('react').ComponentType<PluginUiTabsContentProps>;
  Empty: import('react').ComponentType<PluginUiBaseProps>;
  EmptyHeader: import('react').ComponentType<PluginUiBaseProps>;
  EmptyMedia: import('react').ComponentType<PluginUiBaseProps>;
  EmptyTitle: import('react').ComponentType<PluginUiBaseProps>;
  EmptyDescription: import('react').ComponentType<PluginUiBaseProps>;
  EmptyContent: import('react').ComponentType<PluginUiBaseProps>;
  ListRow: import('react').ComponentType<PluginUiBaseProps & { active?: boolean; onClick?: () => void }>;
  ListRowMain: import('react').ComponentType<PluginUiBaseProps>;
  ListRowLabel: import('react').ComponentType<PluginUiBaseProps>;
  ListRowLabelText: import('react').ComponentType<PluginUiBaseProps>;
  ListRowMeta: import('react').ComponentType<PluginUiBaseProps>;
  ListRowActions: import('react').ComponentType<PluginUiBaseProps>;
  ListRowActionButton: import('react').ComponentType<PluginUiButtonProps>;
  [key: string]: unknown;
}

export interface PluginAppApi {
  pluginId: string;
  React: typeof import('react');
  h: typeof import('react').createElement;
  Fragment: typeof import('react').Fragment;
  ui: PluginUi;
  rpc: { call<T = unknown>(method: string, input?: unknown): Promise<T> };
  host: PluginHostApi;
  shell: PluginShellApi;
  shortcuts?: Readonly<Record<string, string>>;
  settings: PluginSettingValue[];
  useSettings(): PluginSettingsHook;
  useSignal(channel: string, handler: (payload: unknown) => void): void;
  log(message: string): void;
  surfaces: {
    railPage(surface: {
      id: string;
      title: string;
      icon?: string;
      path?: string;
      component: import('react').ComponentType<PluginSurfaceProps>;
    }): void;
    settingsSection(surface: {
      id: string;
      title: string;
      description?: string;
      icon?: string;
      component: import('react').ComponentType<PluginSurfaceProps>;
    }): void;
    inspectorTab(surface: {
      id: string;
      title: string;
      icon?: string;
      requiresRunning?: boolean;
      component: import('react').ComponentType<PluginSurfaceProps>;
    }): void;
    popover(surface: {
      id: string;
      title: string;
      icon?: string;
      shortcut?: string;
      width?: number;
      height?: number;
      component: import('react').ComponentType<PluginSurfaceProps>;
    }): void;
    commandBarAction(surface: {
      id: string;
      title: string;
      description?: string;
      icon?: string;
      shortcut?: string;
      command?: string;
      onTrigger?: (environmentId?: string) => Promise<void> | void;
    }): void;
    statusBadge(surface: {
      id: string;
      title: string;
      icon?: string;
      component?: import('react').ComponentType<PluginSurfaceProps>;
    }): void;
    envBadge(surface: PluginEnvBadgeSurface): PluginEnvBadgeSetter;
  };
}

export type PluginRegisterFn = (app: PluginAppApi) => void | Promise<void>;

export interface PluginFrontendModule {
  register: PluginRegisterFn;
}
