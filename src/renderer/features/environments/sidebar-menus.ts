import type { MouseEvent } from 'react';
import { toast } from 'sonner';
import { statusLabel } from '@/lib/labels';
import type { PluginEnvAction } from '@/lib/plugin-sdk-types';
import { copyText } from '@/lib/utils';
import type { Environment, Group, NativeMenuItem, OverlayFormValues } from '@shared/types';
import { GROUP_NAME_MAX } from '@shared/validation';
import { hostEnvApi } from '@/lib/host-bridge';

export interface EnvMenuActions {
  onStart: (id: string) => void;
  onStop: (id: string) => void;
  onHibernate?: (id: string) => void;
  onTogglePin?: (id: string, pinned: boolean, name?: string) => void;
  onClearCache?: (id: string) => void;
  onRemove: (id: string) => void;
  onTakeover: (id: string) => void;
  onRelease: (id: string) => void;
  onMoveToGroup: (envId: string, groupId: string | undefined) => void;
  onRunPluginAction?: (pluginId: string, command: string, envId: string) => void;
}

export interface GroupMenuActions {
  onStart: (id: string) => void;
  onStop: (id: string) => void;
  onRenameGroup: (id: string, name: string) => void;
  onRemoveGroup: (id: string) => void;
  onToggleGroup: (id: string, collapsed: boolean) => void;
}

function copyWithToast(text: string, notice: string): void {
  void copyText(text).then((copied) => {
    if (copied) toast.success(notice, { duration: 1800 });
    else toast.error('复制失败，请检查剪贴板权限');
  });
}

/** 弹出环境行右键原生菜单并分派用户所选操作。 */
export async function openEnvironmentContextMenu(
  event: MouseEvent,
  env: Environment,
  groups: Group[],
  pluginActions: PluginEnvAction[],
  actions: EnvMenuActions,
): Promise<void> {
  event.preventDefault();
  event.stopPropagation();

  const moveSubmenu: NativeMenuItem[] =
    groups.length === 0
      ? [{ label: '还没有分组', enabled: false }]
      : groups.map((target) => ({
          id: `move:${target.id}`,
          label: target.name,
          enabled: env.groupId !== target.id,
        }));
  if (env.groupId) {
    if (moveSubmenu.length > 0) moveSubmenu.push({ type: 'separator' });
    moveSubmenu.push({ id: 'move:__ungrouped__', label: '移出分组' });
  }

  const isPinned = Boolean(env.isPinned);
  const isRunning = env.status === 'running';
  const isHumanTakeover = env.controlSummary?.state === 'human-takeover' || env.owner === 'human';
  const items: NativeMenuItem[] = [
    { label: `${env.name} (${statusLabel[env.status] ?? env.status})`, enabled: false },
    { type: 'separator' },
    isRunning ? { id: 'stop', label: '停止' } : { id: 'start', label: env.status === 'dormant' ? '唤醒' : '启动' },
    ...(isRunning && actions.onHibernate ? [{ id: 'hibernate', label: '休眠（保留登录状态，唤醒将重载）' }] : []),
    ...(actions.onTogglePin
      ? [{ id: 'toggle-pin', label: isPinned ? '取消固定（允许自动休眠）' : '固定环境（免自动休眠）' }]
      : []),
    ...(actions.onClearCache ? [{ id: 'clear-cache', label: '清理 HTTP 缓存' }] : []),
    { type: 'separator' },
    { id: 'takeover', label: '接管 AI 空间', enabled: isRunning && !isHumanTakeover },
    { id: 'release', label: '交还给 AI', enabled: isRunning && isHumanTakeover },
    { type: 'separator' },
    { id: 'copy:cli', label: '复制命令行地址' },
    { id: 'copy:url', label: '复制当前 URL', enabled: Boolean(env.currentUrl) },
    { id: 'open:external', label: '在外部浏览器打开', enabled: Boolean(env.currentUrl) },
    { type: 'separator' },
    { id: 'edit', label: '编辑…' },
    { label: '移动到分组', type: 'submenu', submenu: moveSubmenu },
  ];

  if (pluginActions.length > 0) {
    items.push({ type: 'separator' });
    for (const action of pluginActions) {
      items.push({
        id: `plugin:${action.pluginId}:${action.id}`,
        label: action.title,
      });
    }
  }

  items.push({ type: 'separator' }, { id: 'remove', label: '删除环境…' });

  const picked = await hostEnvApi.popupMenu(items, {
    x: Math.round(event.clientX),
    y: Math.round(event.clientY),
  });
  if (!picked) return;
  await dispatchEnvironmentMenuAction(picked, env, isPinned, pluginActions, actions);
}

async function dispatchEnvironmentMenuAction(
  picked: string,
  env: Environment,
  isPinned: boolean,
  pluginActions: PluginEnvAction[],
  actions: EnvMenuActions,
): Promise<void> {
  if (picked === 'start') actions.onStart(env.id);
  else if (picked === 'stop') actions.onStop(env.id);
  else if (picked === 'hibernate') actions.onHibernate?.(env.id);
  else if (picked === 'toggle-pin') actions.onTogglePin?.(env.id, !isPinned, env.name);
  else if (picked === 'clear-cache') actions.onClearCache?.(env.id);
  else if (picked === 'takeover') actions.onTakeover(env.id);
  else if (picked === 'release') actions.onRelease(env.id);
  else if (picked === 'copy:cli') copyWithToast(`warren exec ${env.id}`, '已复制命令行地址');
  else if (picked === 'copy:url' && env.currentUrl) copyWithToast(env.currentUrl, '已复制当前 URL');
  else if (picked === 'open:external' && env.currentUrl) window.open(env.currentUrl, '_blank');
  else if (picked === 'edit') {
    void hostEnvApi.openOverlay({ kind: 'edit-env', environment: env });
  } else if (picked.startsWith('move:')) {
    const targetId = picked.slice(5);
    actions.onMoveToGroup(env.id, targetId === '__ungrouped__' ? undefined : targetId);
  } else if (picked.startsWith('plugin:')) {
    const rest = picked.slice(7);
    const sep = rest.indexOf(':');
    const pluginId = rest.slice(0, sep);
    const actionId = rest.slice(sep + 1);
    const action = pluginActions.find((item) => item.pluginId === pluginId && item.id === actionId);
    if (action) actions.onRunPluginAction?.(action.pluginId, action.command, env.id);
  } else if (picked === 'remove') {
    const confirmed = await hostEnvApi.openOverlay<boolean>({
      kind: 'confirm',
      title: `删除环境「${env.name}」？`,
      description: '该环境的独立浏览器存储（Cookie、登录态）会一并删除，无法撤销。',
      confirmLabel: '删除',
      destructive: true,
    });
    if (confirmed) actions.onRemove(env.id);
  }
}

/** 弹出分组标题右键原生菜单并分派用户所选操作。 */
export async function openGroupContextMenu(
  event: MouseEvent,
  group: Group,
  groupEnvs: Environment[],
  actions: GroupMenuActions,
): Promise<void> {
  event.preventDefault();
  event.stopPropagation();

  const hasEnvs = groupEnvs.length > 0;
  const hasStartable = groupEnvs.some((env) => env.status !== 'running' && env.status !== 'starting');
  const hasStoppable = groupEnvs.some((env) => env.status === 'running' || env.status === 'starting');
  const items: NativeMenuItem[] = [
    { label: group.name, enabled: false },
    { type: 'separator' },
    { id: 'create-env', label: '新建环境…' },
    { id: 'rename', label: '重命名分组…' },
    { id: 'toggle', label: group.collapsed ? '展开' : '折叠' },
    { type: 'separator' },
    { id: 'start-all', label: '启动组内全部', enabled: hasStartable },
    { id: 'stop-all', label: '停止组内全部', enabled: hasStoppable },
    { id: 'copy-cli', label: '复制组内命令行地址', enabled: hasEnvs },
    { type: 'separator' },
    { id: 'remove', label: '删除分组（环境保留）' },
  ];

  const picked = await hostEnvApi.popupMenu(items, {
    x: Math.round(event.clientX),
    y: Math.round(event.clientY),
  });
  if (!picked) return;

  if (picked === 'create-env') {
    void hostEnvApi.openOverlay({ kind: 'create-env', initialGroupId: group.id });
  } else if (picked === 'rename') {
    const next = await hostEnvApi.openOverlay<OverlayFormValues>({
      kind: 'form',
      title: '重命名分组',
      submitLabel: '保存',
      fields: [
        { type: 'text', key: 'name', label: '分组名', initial: group.name, required: true, maxLength: GROUP_NAME_MAX },
      ],
    });
    const name = typeof next?.name === 'string' ? next.name.trim() : '';
    if (name) actions.onRenameGroup(group.id, name);
  } else if (picked === 'toggle') {
    actions.onToggleGroup(group.id, !group.collapsed);
  } else if (picked === 'start-all') {
    groupEnvs.forEach((env) => actions.onStart(env.id));
  } else if (picked === 'stop-all') {
    groupEnvs.forEach((env) => actions.onStop(env.id));
  } else if (picked === 'copy-cli' && hasEnvs) {
    copyWithToast(
      groupEnvs.map((env) => `warren exec ${env.id}`).join('\n'),
      `已复制 ${groupEnvs.length} 个环境的命令行地址`,
    );
  } else if (picked === 'remove') {
    const confirmed = await hostEnvApi.openOverlay<boolean>({
      kind: 'confirm',
      title: `删除分组「${group.name}」？`,
      description: '组内环境会保留并移出分组，不会被删除。',
      confirmLabel: '删除',
      destructive: true,
    });
    if (confirmed) actions.onRemoveGroup(group.id);
  }
}
