/**
 * 环境分组 CRUD、排序、折叠、移动与固定态（pin）原子操作协作者（零运行时 electron 依赖）。
 */
import type { Store } from '../store.ts';
import type { Environment, Group } from '../../shared/types.ts';
import type { WorkspaceChangeHint } from '../environments.ts';

export interface EnvGroupOpsDeps {
  store: Store;
  recordAndNotify: (
    type: string,
    message: string,
    environmentId?: string,
    hints?: ReadonlyArray<WorkspaceChangeHint>,
  ) => void;
  emitWorkspaceHints: (hints: ReadonlyArray<WorkspaceChangeHint>) => void;
  decorate: (env: Environment) => Environment;
  onPinnedUpdated: (nextSettings: ReturnType<Store['setEnvPinned']>) => void;
}

export class EnvGroupOps {
  #deps: EnvGroupOpsDeps;

  constructor(deps: EnvGroupOpsDeps) {
    this.#deps = deps;
  }

  listGroups(): Group[] {
    return this.#deps.store.listGroups();
  }

  createGroup(input: { id?: string; name: string }): Group {
    const group = this.#deps.store.createGroup(input);
    this.#deps.recordAndNotify('group.created', `group ${group.name} created`, undefined, [
      { kind: 'group', groupId: group.id, reason: 'group:create' },
    ]);
    return group;
  }

  renameGroup(id: string, name: string): Group {
    const group = this.#deps.store.renameGroup(id, name);
    this.#deps.recordAndNotify('group.renamed', `group ${id} renamed to ${group.name}`, undefined, [
      { kind: 'group', groupId: id, reason: 'group:rename' },
    ]);
    return group;
  }

  setGroupCollapsed(id: string, collapsed: boolean): Group {
    const group = this.#deps.store.setGroupCollapsed(id, collapsed);
    this.#deps.emitWorkspaceHints([{ kind: 'group', groupId: id, reason: 'group:collapse' }]);
    return group;
  }

  removeGroup(id: string): { detached: number } {
    const detachedIds = this.#deps.store
      .list()
      .filter((env) => env.groupId === id)
      .map((env) => env.id);
    const result = this.#deps.store.removeGroup(id);
    this.#deps.recordAndNotify(
      'group.removed',
      `group ${id} removed, ${result.detached} environment(s) detached`,
      undefined,
      [
        { kind: 'groupRemoved', groupId: id, reason: 'group:remove' },
        ...detachedIds.map((envId): WorkspaceChangeHint => ({ kind: 'env', envId, reason: 'group:remove' })),
      ],
    );
    return result;
  }

  reorderGroups(orderedIds: string[]): void {
    this.#deps.store.reorderGroups(orderedIds);
    this.#deps.emitWorkspaceHints(
      orderedIds.map((groupId): WorkspaceChangeHint => ({ kind: 'group', groupId, reason: 'group:reorder' })),
    );
  }

  moveToGroup(environmentId: string, groupId: string | undefined): Environment {
    const moved = this.#deps.store.moveToGroup(environmentId, groupId);
    this.#deps.recordAndNotify(
      'environment.moved',
      `environment ${environmentId} moved to ${groupId ?? '未分组'}`,
      environmentId,
      [{ kind: 'env', envId: environmentId, reason: 'env:moveToGroup' }],
    );
    return this.#deps.decorate(moved);
  }

  /** 原子切换单环境固定态并推送增量 `env.isPinned`。 */
  setEnvPinned(environmentId: string, pinned: boolean): Environment {
    const existing = this.#deps.store.get(environmentId);
    if (!existing) throw Object.assign(new Error(`environment ${environmentId} not found`), { code: 'ENV_NOT_FOUND' });
    const next = this.#deps.store.setEnvPinned(environmentId, pinned);
    this.#deps.onPinnedUpdated(next);
    this.#deps.recordAndNotify(
      'environment.pinned',
      `environment ${environmentId} ${pinned ? 'pinned' : 'unpinned'}`,
      environmentId,
      [{ kind: 'env', envId: environmentId, reason: 'env:setPinned' }],
    );
    return this.#deps.decorate(existing);
  }

  reorderEnvironments(groupId: string | undefined, orderedIds: string[]): void {
    this.#deps.store.reorderEnvironments(groupId, orderedIds);
    this.#deps.emitWorkspaceHints(
      orderedIds.map((envId): WorkspaceChangeHint => ({ kind: 'env', envId, reason: 'env:reorder' })),
    );
  }
}
