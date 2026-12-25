/**
 * `Environment` 运行期只读投影与内存归因输入构建器（零运行时 electron 依赖）。
 */
import type { RawEnvProcessInfo, RawShellProcessInfo } from '../domain/memory.ts';
import type { Environment, EnvironmentSpace, SpaceId } from '../../shared/types.ts';
import type { LeaseCoordinator } from './lease-coordinator.ts';
import { SPACE_IDS, type EnvLifecycle } from './lifecycle.ts';
import { deriveEnvironmentStatus } from './settings-applier.ts';

function spaceLabel(space: SpaceId): string {
  return space === 'person' ? '我的空间' : 'Agent 空间';
}

function buildSpaceStates(id: string, lifecycle: EnvLifecycle, leases: LeaseCoordinator): EnvironmentSpace[] {
  const spaces = lifecycle.spacesFor(id);
  if (!spaces) return [];
  const agentSession = leases.agentSession(id);
  return SPACE_IDS.map((space) => {
    const manager = spaces[space];
    return {
      id: space,
      label: spaceLabel(space),
      owner: leases.spaceOwner(id, space),
      ...(space === 'agent' && agentSession ? { agentSession } : {}),
      tabs: manager.list(),
      activeTabId: manager.activeId,
    };
  });
}

export function decorateEnvironment(env: Environment, lifecycle: EnvLifecycle, leases: LeaseCoordinator): Environment {
  const lease = leases.liveLease(env.id);
  const agentSession = leases.agentSession(env.id);
  const spaces = lifecycle.spacesFor(env.id);
  const runtime = lifecycle.runtimeOf(env.id);
  const activeSpaceId = spaces?.active ?? 'person';
  const tabs = spaces?.[activeSpaceId];
  const active = tabs?.activeState?.() ?? tabs?.active()?.state;
  return {
    ...env,
    status: deriveEnvironmentStatus(runtime.phase),
    runtime,
    isPinned: lifecycle.isPinned(env.id),
    editDirtiness: lifecycle.editDirtinessOf(env.id),
    owner: lease ? lease.owner : leases.isHumanTakeover(env.id) ? 'human' : 'none',
    leaseId: lease?.leaseId,
    leaseLabel: lease?.label ?? agentSession?.label,
    leaseExpiresAt: lease?.expiresAt,
    ...(agentSession ? { agentSession } : {}),
    controlSummary: leases.controlSummary(env.id),
    currentUrl: active?.url || env.currentUrl,
    title: active?.title || env.title,
    error: active?.error,
    tabs: tabs?.list(),
    activeTabId: tabs?.activeId,
    activeSpaceId,
    spaces: buildSpaceStates(env.id, lifecycle, leases),
  };
}

export function buildMemoryInputs(
  envs: ReadonlyArray<Environment>,
  lifecycle: EnvLifecycle,
  leases: LeaseCoordinator,
): { environments: RawEnvProcessInfo[]; shellProcesses: RawShellProcessInfo[] } {
  leases.pruneExpiredLeases();
  const environments: RawEnvProcessInfo[] = envs.map((env) => {
    const spaces = lifecycle.spacesFor(env.id);
    return {
      id: env.id,
      name: env.name,
      status: deriveEnvironmentStatus(lifecycle.phaseOf(env.id)),
      idleSeconds: lifecycle.idleSecondsOf(env.id),
      pinned: lifecycle.isPinned(env.id),
      protectedReason: lifecycle.protectionReasonOf(env.id),
      tabs: spaces ? SPACE_IDS.flatMap((space) => spaces[space].tabProcessMetrics()) : [],
    };
  });
  return { environments, shellProcesses: leases.shieldProcessInfos() };
}
