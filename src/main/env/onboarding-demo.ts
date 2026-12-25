/**
 * 离线双空间协作演示环境编排与安全清理（零运行时 electron 依赖）。
 */
import type { BrowserController } from '../browser/controller.ts';
import { ONBOARDING_DEMO_ENV_ID, ONBOARDING_DEMO_ENV_NAME, demoUrl } from '../demo-page.ts';
import type { Creator, Environment, NavigationAction, SpaceId, TabRef } from '../../shared/types.ts';
import { validateNewEnvironmentId } from '../../shared/validation.ts';
import type { LeaseHandle } from './lease-coordinator.ts';

export interface OnboardingDemoHost {
  demoEnvIds: Set<string>;
  get: (id: string) => Environment | undefined;
  create: (input: { id: string; name: string; headed: boolean; createdBy: Creator }) => Environment;
  isDormant: (id: string) => boolean;
  isRunning: (id: string) => boolean;
  wake: (id: string) => boolean;
  ensureNetworkSynced: (id: string) => Promise<void>;
  start: (id: string) => Promise<Environment>;
  stop: (id: string) => void;
  remove: (id: string) => Promise<void>;
  select: (id: string, space: SpaceId) => void;
  humanNavigate: (id: string, action: NavigationAction, space: SpaceId) => void;
  acquireWithApproval: (
    id: string,
    label: string,
    space: SpaceId,
    existingLeaseId: string | undefined,
    options: { waitForApproval: boolean; action: string },
  ) => Promise<LeaseHandle>;
  withInputContext: <T>(id: string, space: SpaceId, tab: TabRef | undefined, fn: () => Promise<T>) => Promise<T>;
  controllerFor: (id: string, ref: TabRef | undefined, space: SpaceId) => BrowserController;
  recordAgentActivity: (id: string, message: string, options: { tone: 'info' | 'success' }) => void;
  releaseLeaseKeepSession: (id: string, leaseId: string, sessionId?: string) => void;
}

function isDemoEnvironment(host: OnboardingDemoHost, envId: string, existing: Environment): boolean {
  return host.demoEnvIds.has(envId) || (envId === ONBOARDING_DEMO_ENV_ID && existing.name === ONBOARDING_DEMO_ENV_NAME);
}

/**
 * 运行离线双空间协作演示：
 * - Person 打开 `warren://demo?role=person`；
 * - Agent 通过与外部 CLI 完全同源的 `LeaseCoordinator.acquire` + `BrowserController`
 *   在 Agent Space 打开 `warren://demo?role=agent` 完成可见无害标记，并释放瞬时写锁保留托管会话。
 */
export async function runOnboardingDemoFlow(
  host: OnboardingDemoHost,
  options: { envId?: string } = {},
): Promise<{
  envId: string;
  personUrl: string;
  agentUrl: string;
  sessionId?: string;
}> {
  const envId = options.envId?.trim() ? validateNewEnvironmentId(options.envId.trim()) : ONBOARDING_DEMO_ENV_ID;
  const existing = host.get(envId);
  let createdFresh = false;
  if (existing) {
    if (!isDemoEnvironment(host, envId, existing)) {
      throw Object.assign(new Error(`环境 ${envId} 不是协作演示环境，请改用其他演示标识`), {
        code: 'BAD_REQUEST',
      });
    }
    host.demoEnvIds.add(envId);
  } else {
    host.create({
      id: envId,
      name: ONBOARDING_DEMO_ENV_NAME,
      headed: true,
      createdBy: 'human',
    });
    host.demoEnvIds.add(envId);
    createdFresh = true;
  }

  const personUrl = demoUrl(envId, 'person');
  const agentUrl = demoUrl(envId, 'agent');
  try {
    if (host.isDormant(envId)) {
      host.wake(envId);
      await host.ensureNetworkSynced(envId);
    } else if (!host.isRunning(envId)) {
      await host.start(envId);
    }

    host.select(envId, 'person');
    host.humanNavigate(envId, { kind: 'goto', url: personUrl }, 'person');

    const lease = await host.acquireWithApproval(envId, 'Warren 协作示例', 'agent', undefined, {
      waitForApproval: true,
      action: '运行协作沙盘示例',
    });
    try {
      await host.withInputContext(envId, 'agent', undefined, async () => {
        const controller = host.controllerFor(envId, undefined, 'agent');
        await controller.navigate(agentUrl);
        host.recordAgentActivity(envId, '打开协作示例页', { tone: 'info' });
        await controller.fill({ kind: 'selector', selector: '#demo-task-note' }, '示例：已由 Agent 自动整理');
        host.recordAgentActivity(envId, '填写任务备注', { tone: 'info' });
        await controller.check({ kind: 'selector', selector: '#demo-step-check' });
        await controller.click({ kind: 'selector', selector: '#demo-mark-done' });
        host.recordAgentActivity(envId, '标记示例任务完成', { tone: 'success' });
      });
    } finally {
      host.releaseLeaseKeepSession(envId, lease.leaseId, lease.sessionId);
    }

    return {
      envId,
      personUrl,
      agentUrl,
      ...(lease.sessionId ? { sessionId: lease.sessionId } : {}),
    };
  } catch (error) {
    if (createdFresh) {
      await rollbackFreshDemoEnv(host, envId);
    }
    throw error;
  }
}

async function rollbackFreshDemoEnv(host: OnboardingDemoHost, envId: string): Promise<void> {
  try {
    host.stop(envId);
  } catch (stopErr) {
    // 半启动环境可能尚未进入 running
    console.warn(
      '[onboarding-demo] rollback stop skipped:',
      envId,
      stopErr instanceof Error ? stopErr.message : String(stopErr),
    );
  }
  try {
    await host.remove(envId);
  } catch (removeErr) {
    // 回滚清理失败不覆盖原始错误
    console.warn(
      '[onboarding-demo] rollback remove failed:',
      envId,
      removeErr instanceof Error ? removeErr.message : String(removeErr),
    );
  }
  host.demoEnvIds.delete(envId);
}

/** 安全清理演示环境：仅允许删除带演示标记的环境，绝不误删用户环境。 */
export async function cleanupOnboardingDemoFlow(
  host: Pick<OnboardingDemoHost, 'demoEnvIds' | 'get' | 'remove'>,
  envId = ONBOARDING_DEMO_ENV_ID,
): Promise<{ removed: boolean; envId: string }> {
  const targetId = envId.trim() || ONBOARDING_DEMO_ENV_ID;
  const existing = host.get(targetId);
  if (!existing) {
    host.demoEnvIds.delete(targetId);
    return { removed: false, envId: targetId };
  }
  if (!isDemoEnvironment(host as OnboardingDemoHost, targetId, existing)) {
    throw Object.assign(new Error(`拒绝清理非演示环境 ${targetId}`), { code: 'BAD_REQUEST' });
  }
  await host.remove(targetId);
  host.demoEnvIds.delete(targetId);
  return { removed: true, envId: targetId };
}
