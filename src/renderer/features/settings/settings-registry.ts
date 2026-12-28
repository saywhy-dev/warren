import type { BuiltinSettingsSection } from '@shared/types';
import { URL_HISTORY_LIMIT } from '@shared/validation';

export type SettingAdvancedGroup = 'custom-palette' | 'memory-advanced';

export interface SettingControlMeta {
  readonly id: string;
  readonly section: BuiltinSettingsSection;
  readonly title: string;
  readonly description: string;
  readonly aliases: readonly string[];
  readonly advancedGroup?: SettingAdvancedGroup;
  /** 仅在满足运行时条件时才会渲染到 DOM（如存在启动环境变量覆盖）。 */
  readonly optional?: boolean;
}

export interface SearchSettingResult {
  readonly item: SettingControlMeta;
  readonly sectionTitle: string;
  readonly score: number;
}

/** 统一设置分区的中文展示名称（单源供侧栏与搜索结果复用）。 */
export const BUILTIN_SECTION_TITLES: Record<BuiltinSettingsSection, string> = {
  general: '通用与外观',
  browser: '浏览器与 DevTools',
  memory: '性能与内存',
  agent: 'Agent 与审批',
  plugins: '插件管理',
  diagnostics: '诊断与关于',
};

/** 跳转目标高亮容器样式：仅用主题语义变量并尊重 prefers-reduced-motion。 */
export const settingTargetClass =
  'scroll-mt-24 rounded-[var(--radius-md)] outline-none transition-shadow duration-200 motion-reduce:transition-none data-[highlighted=true]:bg-surface-highlight/40 data-[highlighted=true]:[box-shadow:0_0_0_2px_var(--border-focus)]';

/**
 * 控件级设置注册表：渲染标题/描述与搜索索引严格同源，杜绝「界面看得见却搜不到」。
 * 注意：绝不读取或索引任何用户填入的设置值或敏感草稿。
 */
export const SETTINGS_CONTROL_REGISTRY: readonly SettingControlMeta[] = [
  // ── 通用与外观 ──
  {
    id: 'general.theme',
    section: 'general',
    title: '外观模式',
    description: '深浅模式会在主工作台、浮层对话框与悬浮窗卡片间实时同步。',
    aliases: ['主题', '深色', '浅色', '暗色', '明亮', '跟随系统', '外观', 'theme', 'dark', 'light', 'system'],
  },
  {
    id: 'general.skin',
    section: 'general',
    title: '配色皮肤',
    description: '切换工作台整体配色方案，不影响控件尺寸、圆角与字号排版。',
    aliases: ['皮肤', '配色', '色板', '主题色', '色彩', '风格', 'skin', 'palette', 'color'],
  },
  {
    id: 'general.skin-customizer',
    section: 'general',
    title: '高级自定义色板（JSON）',
    description: '微调当前皮肤的 12 项颜色或导入导出配色 JSON；更改自动保存，非颜色字段会被忽略。',
    aliases: [
      '自定义色板',
      '配色',
      '色板',
      '取色器',
      '调色',
      '微调',
      '高级配色',
      'json',
      '导入',
      '导出',
      'palette',
      'hex',
      '颜色',
    ],
    advancedGroup: 'custom-palette',
  },
  {
    id: 'general.skin-json',
    section: 'general',
    title: '配色 JSON 导入 / 导出',
    description: '复制当前 12 色配置，或粘贴 JSON 批量应用自定义配色。',
    aliases: ['json', '导入配色', '导出配色', '复制色板', '配色 json', '自定义色板', 'import', 'export', 'palette'],
    advancedGroup: 'custom-palette',
  },
  {
    id: 'general.compact-topbar',
    section: 'general',
    title: '紧凑顶栏密度',
    description: '降低顶栏与地址栏高度至 34px，为网页留出更多纵向可视区。',
    aliases: ['紧凑', '顶栏', '密度', '高度', '地址栏', 'compact', 'topbar', 'header'],
  },
  {
    id: 'general.page-radius',
    section: 'general',
    title: '网页与 DevTools 视图圆角',
    description: '为原生网页与开发者工具应用 8px 圆角裁切，与主卡片边缘贴合。',
    aliases: ['圆角', '视图圆角', '边框', '裁切', 'radius', 'border', 'devtools'],
  },
  {
    id: 'general.env-overrides',
    section: 'general',
    title: '环境变量接管项',
    description: '查看当前由启动环境变量锁定生效的运行时参数，或查看被忽略的非法环境变量。',
    aliases: [
      '环境变量',
      '启动参数',
      '接管',
      '锁定',
      '只读',
      'WARREN_MAX_RUNNING',
      'WARREN_IDLE_MS',
      'WARREN_LEASE_TTL_MS',
    ],
    optional: true,
  },
  {
    id: 'general.updates',
    section: 'general',
    title: '应用与插件更新',
    description: '检查 Warren 与已安装插件的新版本。下载包仅保存到数据目录，不会在运行时替换自身。',
    aliases: ['更新', '检查更新', '升级', '自动升级', '新版本', '版本', '下载更新', 'release', 'update', 'github'],
  },
  {
    id: 'general.update-interval',
    section: 'general',
    title: '自动检查更新频率',
    description: '选择自动检查新版本的频率；关闭后仅在手动点击「检查更新」时查询，开发态不自动检查。',
    aliases: ['自动检查', '更新频率', '更新', '检查更新', '自动升级', '升级', '间隔', 'update', 'interval'],
  },
  {
    id: 'general.update-version',
    section: 'general',
    title: '当前版本与下载更新',
    description: '查看当前 Warren 版本号、最近检查状态与可下载安装包的校验信息。',
    aliases: ['版本', '当前版本', 'warren', '更新', '下载', '安装包', '升级', 'version'],
  },
  {
    id: 'general.data-dir',
    section: 'general',
    title: '本地数据目录',
    description: '查看或打开保存隔离环境会话、本地数据库与插件数据的目录。',
    aliases: ['数据目录', '目录', '路径', '本地数据', 'warren_home', 'sqlite', '打开目录', 'data'],
  },

  // ── 浏览器与 DevTools ──
  {
    id: 'browser.devtools-dock',
    section: 'browser',
    title: 'DevTools 默认停靠位',
    description: '新打开开发者工具时默认采用的停靠方式（右侧、底部或独立窗口）。',
    aliases: ['devtools', '开发者工具', '停靠', '右侧', '底部', '独立窗口', 'dock', '浏览器'],
  },
  {
    id: 'browser.devtools-viewport',
    section: 'browser',
    title: '新站点默认视口预设',
    description: '站点尚未配置专属视口预设时默认采用的窗口尺寸。',
    aliases: ['视口', '分辨率', '手机', '桌面', '笔电', '响应式', 'viewport', 'devtools', '缩放'],
  },
  {
    id: 'browser.memory-shortcut',
    section: 'browser',
    title: '并发环境上限与自动休眠策略',
    description: '前往统一资源与回收设置页调整运行上限与休眠规则。',
    aliases: ['快捷入口', '策略入口', '跳转'],
  },
  {
    id: 'browser.domain-prefs',
    section: 'browser',
    title: '按域浏览偏好',
    description: '按环境与站点域名记住页面缩放比例与响应式视口预设。',
    aliases: ['按域', '域名', '缩放', '站点偏好', 'origin', 'zoom', 'viewport'],
  },
  {
    id: 'browser.url-history',
    section: 'browser',
    title: '地址栏输入历史',
    description: `跨环境本地保存最近 ${URL_HISTORY_LIMIT} 条访问地址（供地址栏联想，可随时清理）。`,
    aliases: ['历史', '地址历史', '地址栏', '输入历史', '联想', '清理', '清空', 'history', 'url'],
  },

  // ── 性能与内存 ──
  {
    id: 'memory.overview',
    section: 'memory',
    title: '内存总览与一键释放',
    description: '按进程 PID 去重查看总内存与压力水位，支持休眠后台环境、释放非激活标签与清理 HTTP 缓存。',
    aliases: [
      '内存',
      '总内存',
      '占用',
      '释放',
      '缓存',
      'http 缓存',
      '浮层',
      '休眠全部',
      'ram',
      'pid',
      'memory',
      '性能',
    ],
  },
  {
    id: 'memory.attribution',
    section: 'memory',
    title: '内存归因明细',
    description: '按环境、插件与全部系统进程拆分内存和 CPU，支持固定环境、单项休眠/唤醒与清理缓存。',
    aliases: ['归因', '进程', '环境占用', '插件进程', '固定', '唤醒', '休眠', 'cpu', 'pid', 'process'],
  },
  {
    id: 'memory.policy-preset',
    section: 'memory',
    title: '自动内存治理策略',
    description: '默认选择一档预设即可稳定运行；所有自动回收绝不中断当前查看、AI 持权、已固定或有未保存编辑的环境。',
    aliases: ['内存策略', '预设', '省内存', '均衡', '高性能', '自动回收', '休眠', '配额', 'preset', 'policy'],
  },
  {
    id: 'memory.soft-limit',
    section: 'memory',
    title: '内存软上限',
    description: '超出软水位时自动释放闲置标签并休眠最久未用的后台环境，回落至 85% 安全水位即止。',
    aliases: ['内存软水位上限', '软水位', '软顶', '内存上限', '压力守卫', '水位', '配额', 'ram', '内存', 'soft limit'],
    advancedGroup: 'memory-advanced',
  },
  {
    id: 'memory.max-running',
    section: 'memory',
    title: '同时运行环境上限',
    description: '同时运行的环境超过上限时按最久未使用顺序回收；支持被启动环境变量锁定。',
    aliases: [
      '并发运行环境上限',
      '并发上限',
      '并发',
      '运行上限',
      '环境上限',
      '配额',
      'maxRunning',
      'WARREN_MAX_RUNNING',
      '环境变量',
    ],
    advancedGroup: 'memory-advanced',
  },
  {
    id: 'memory.idle-hibernate',
    section: 'memory',
    title: '闲置自动休眠时长',
    description: '后台环境持续无操作达到该时长后自动休眠以释放浏览器内存；支持被启动环境变量锁定。',
    aliases: [
      '后台环境闲置休眠',
      '休眠',
      '自动休眠',
      '闲置',
      '闲置休眠',
      'idle',
      'hibernate',
      'WARREN_IDLE_MS',
      '环境变量',
    ],
    advancedGroup: 'memory-advanced',
  },
  {
    id: 'memory.tab-sleep',
    section: 'memory',
    title: '后台标签自动睡眠',
    description: '仅回收长时间未切换的非激活标签，绝不休眠发声、加载中或打开 DevTools 的标签。',
    aliases: ['后台非激活标签自动休眠', '标签睡眠', '标签休眠', '非激活标签', '后台标签', 'sleep', 'tab', '休眠'],
    advancedGroup: 'memory-advanced',
  },
  {
    id: 'memory.lru-evict',
    section: 'memory',
    title: '超限腾位策略',
    description: '达到并发上限时决定是优先休眠（保留登录状态与标签网址）还是直接停止环境。',
    aliases: ['lru', '回收方式', '腾位', '超限', '优先休眠', '直接停止', 'evict', 'hibernate', 'stop'],
    advancedGroup: 'memory-advanced',
  },
  {
    id: 'memory.lazy-restore',
    section: 'memory',
    title: '休眠后按需恢复标签',
    description: '启动或唤醒环境时仅加载当前激活标签，其余标签保持占位，点击或 AI 访问时再加载。',
    aliases: [
      '惰性恢复非激活标签与非活跃空间',
      '惰性恢复',
      '按需恢复',
      '懒加载',
      '非活跃空间',
      '休眠',
      'lazy',
      'restore',
    ],
    advancedGroup: 'memory-advanced',
  },
  {
    id: 'memory.throttle-bg',
    section: 'memory',
    title: '后台标签自动降频',
    description: '对不可见页面启用后台节流以降低 CPU 与内存波动；切到前台或 AI 持权时自动豁免。',
    aliases: ['降频', '节流', 'cpu', '后台节流', 'throttle', 'background'],
    advancedGroup: 'memory-advanced',
  },

  // ── Agent 与审批 ──
  {
    id: 'agent.access-mode',
    section: 'agent',
    title: '全局访问档位（Full Access）',
    description: '控制是否默认免除弹窗审批；全链路脱敏始终默认启用，5 项 denied 权限永久硬拒。',
    aliases: ['Full Access', 'full-access', '免审', '免打扰', '全放行', '全局访问', 'accessMode', 'fullAccessOptions'],
  },
  {
    id: 'agent.control-policy',
    section: 'agent',
    title: '允许 AI 何时接管页面操作',
    description: 'AI 空间空闲时人可直接操作；人工点「接管 / 暂停 AI」后，按此规则决定 AI 能否自动抢回控制权。',
    aliases: [
      '控制权审批门控',
      '人工接管保护策略',
      '控制权',
      '审批',
      '门控',
      'approval',
      '接管',
      '授权',
      '锁',
      '抢回',
      'controlPolicy',
    ],
  },
  {
    id: 'agent.plugin-policy',
    section: 'agent',
    title: '安装插件时如何确认能力',
    description:
      '标准模式下生效：auto 仅免除常规能力确认，不跳过可执行代码、devLink、LAN 监听与未限域填充；禁止层能力永远不可开启。',
    aliases: ['插件能力确认', '插件审批', '审批', '确认', '权限', 'pluginPolicy', 'confirm'],
  },
  {
    id: 'agent.lease-ttl',
    section: 'agent',
    title: '单次操作可保留控制权多久',
    description: '单次操作未续期时自动释放控制权的时长（长任务会自动续期）。',
    aliases: [
      'Lease',
      '租约',
      '租约时长',
      'Agent Lease 默认租约时长',
      'TTL',
      '锁时长',
      '锁',
      '控制权',
      '--lease',
      'WARREN_LEASE_TTL_MS',
      'leaseTtlMs',
    ],
  },
  {
    id: 'agent.control-pill',
    section: 'agent',
    title: '舞台控制胶囊显示',
    description: 'AI 控制页面期间，在底部悬浮显示当前调用方与一键「接管」按钮。',
    aliases: ['底部控制权胶囊', '控制权胶囊', '胶囊', '接管按钮', '防误触', '悬浮', 'pill', 'showControlPill'],
  },
  {
    id: 'agent.env-approval-overrides',
    section: 'agent',
    title: '按环境单独调整接管规则',
    description: '优先级高于全局规则，适合为测试环境单独设为自动放行或保护人工接管。',
    aliases: ['环境级控制权例外覆盖', '环境覆盖', '例外', '单独设置', '测试环境', '控制权', '审批'],
  },
  {
    id: 'agent.skills',
    section: 'agent',
    title: '内置与插件 Skill 同步',
    description: '将 Warren 核心 Skill 与已启用插件 Skill 同步到外部编码 Agent 目录。',
    aliases: ['skill', 'claude', 'codex', 'cursor', 'opencode', '同步', '安装', '注入', 'agent'],
  },
  {
    id: 'agent.cli-launcher',
    section: 'agent',
    title: '安装命令行工具 warren',
    description: '在 ~/.local/bin/warren 安装独立命令行入口，无需系统预装 Node.js 或 npm。',
    aliases: ['cli', 'PATH', '终端', '命令行', '启动器', 'node', 'ELECTRON_RUN_AS_NODE', 'warren', '修复', '安装命令'],
  },
  {
    id: 'agent.cli-snippets',
    section: 'agent',
    title: 'CLI 连接与排查命令',
    description: '复制常用终端命令，查看当前协议能力列表、插件 Skill 与环境连通性。',
    aliases: ['cli', '终端', '命令', 'rpc', 'methods', 'doctor', '自发现', '排查'],
  },

  // ── 插件管理 ──
  {
    id: 'plugins.manager',
    section: 'plugins',
    title: '插件安装、启停与权限日志',
    description: '从本地目录或包源安装插件，启停、重载、批准确认权限并检索运行日志。',
    aliases: ['插件', '安装', '启停', '重载', '权限', '日志', 'vm', 'host', 'plugin', '沙箱'],
  },

  // ── 诊断与关于 ──
  {
    id: 'diagnostics.doctor',
    section: 'diagnostics',
    title: '健康自检（Doctor）',
    description: '检查本地数据库、Agent 通信服务、环境池、Skill 与插件工作进程，支持导出脱敏报告。',
    aliases: ['诊断', '自检', 'doctor', '健康', '报告', '脱敏', 'sqlite', 'wal', 'rpc', 'socket', '重新检测'],
  },
  {
    id: 'diagnostics.runtime-info',
    section: 'diagnostics',
    title: '版本与运行环境',
    description: '查看 Warren、Electron、Node.js 版本、平台架构与本地数据目录，并快速跳转到浏览历史清理。',
    aliases: [
      '关于',
      '版本',
      'electron',
      'chromium',
      'node',
      '平台',
      '数据目录',
      '清理',
      '地址历史',
      'about',
      'runtime',
    ],
  },
];

const REGISTRY_MAP = new Map<string, SettingControlMeta>(SETTINGS_CONTROL_REGISTRY.map((item) => [item.id, item]));

export function getSettingMeta(id: string): SettingControlMeta {
  const found = REGISTRY_MAP.get(id);
  if (!found) {
    throw new Error(`Unknown setting registry id: ${id}`);
  }
  return found;
}

export function getSettingsBySection(section: BuiltinSettingsSection): readonly SettingControlMeta[] {
  return SETTINGS_CONTROL_REGISTRY.filter((item) => item.section === section);
}

function normalizeText(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, ' ');
}

/**
 * 纯检索排序函数：
 * 标题精确匹配 (1000) → 标题前缀 (800) → 标题包含 (700)
 * → 别名精确 (600) → 别名前缀 (500) → 别名包含 (400)
 * → 分区标题包含 (250) → 描述包含 (200) → 多词全部命中 (150+)。
 */
export function searchSettingsControls(
  query: string,
  options?: { includeOptional?: boolean; availableOptionalIds?: ReadonlySet<string> },
): SearchSettingResult[] {
  const q = normalizeText(query);
  if (!q) return [];
  const tokens = q.split(' ').filter(Boolean);
  const scored: Array<SearchSettingResult & { order: number }> = [];

  for (let i = 0; i < SETTINGS_CONTROL_REGISTRY.length; i += 1) {
    const item = SETTINGS_CONTROL_REGISTRY[i]!;
    if (item.optional && !options?.includeOptional && !(options?.availableOptionalIds?.has(item.id) ?? false)) {
      continue;
    }

    const sectionTitle = BUILTIN_SECTION_TITLES[item.section];
    const titleNorm = normalizeText(item.title);
    const descNorm = normalizeText(item.description);
    const sectionNorm = normalizeText(sectionTitle);
    const aliasNorms = item.aliases.map(normalizeText);

    let score = 0;
    if (titleNorm === q) {
      score = 1000;
    } else if (titleNorm.startsWith(q)) {
      score = 800;
    } else if (titleNorm.includes(q)) {
      score = 700;
    } else if (aliasNorms.some((alias) => alias === q)) {
      score = 600;
    } else if (aliasNorms.some((alias) => alias.startsWith(q))) {
      score = 500;
    } else if (aliasNorms.some((alias) => alias.includes(q))) {
      score = 400;
    } else if (sectionNorm.includes(q)) {
      score = 250;
    } else if (descNorm.includes(q)) {
      score = 200;
    } else if (tokens.length > 1) {
      const hay = [titleNorm, sectionNorm, descNorm, ...aliasNorms].join(' ');
      if (tokens.every((token) => hay.includes(token))) {
        let bonus = 0;
        for (const token of tokens) {
          if (titleNorm.includes(token)) bonus += 20;
          else if (aliasNorms.some((alias) => alias.includes(token))) bonus += 10;
        }
        score = 150 + bonus;
      }
    }

    if (score > 0) {
      scored.push({ item, sectionTitle, score, order: i });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.order - b.order);
  return scored.map(({ item, sectionTitle, score }) => ({ item, sectionTitle, score }));
}
