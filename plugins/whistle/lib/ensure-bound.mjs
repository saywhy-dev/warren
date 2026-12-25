/**
 * Whistle 一键隔离实例绑定自动化 `ensureBound`（W-07）。
 *
 * 带 per-env 内存并发互斥锁：同一 `environmentId` 并发进入时复用在途 Promise，
 * 避免重复 fork 多个孤儿实例。完成 `fork/start -> bind -> doctor` 幂等闭环。
 */
import { bindEnvironment, forkInstance, startInstance } from './instances.mjs';
import { stripLanSecrets } from './lan-guard.mjs';
import { fail, loopbackPortOf, readInstances, STORAGE_RE } from './shared.mjs';
import { doctor } from './traffic.mjs';
import { statusOf } from './w2-client.mjs';

/** @type {Map<string, Promise<any>>} */
const ensureLocks = new Map();

function deriveEnvStorageName(environmentId, explicitStorage) {
  const custom = String(explicitStorage || '').trim();
  if (custom) {
    if (!STORAGE_RE.test(custom)) {
      fail('BAD_REQUEST', 'storage 只能用小写字母、数字和短横线，且以字母或数字开头');
    }
    return custom;
  }
  const sanitized = String(environmentId || '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  const candidate = sanitized ? `env-${sanitized}` : `env-${Date.now().toString(36)}`;
  return STORAGE_RE.test(candidate) ? candidate : `env-${Date.now().toString(36)}`;
}

async function runEnsureBound(host, input, ctx, environmentId) {
  const environment = await host.environment.get(environmentId);
  if (!environment) fail('ENV_NOT_FOUND', `没有环境 ${environmentId}`);

  const explicitStorage = String((input && input.storage) || '').trim();
  const requestedPort = Number(input && input.port) > 0 ? Number(input.port) : undefined;
  const instances = await readInstances(host);
  const boundPort = loopbackPortOf(environment.proxy);
  const currentlyBound = boundPort ? instances.find((item) => item.port === boundPort) : null;

  let targetStorage = '';
  let created = false;
  let started = false;

  if (currentlyBound && (!explicitStorage || explicitStorage === currentlyBound.storage)) {
    targetStorage = currentlyBound.storage;
    const status = /** @type {{ storage?: string } | null} */ (await statusOf(currentlyBound.port));
    if (!status || status.storage !== currentlyBound.storage) {
      await startInstance(host, { storage: targetStorage }, ctx);
      started = true;
    }
  } else {
    targetStorage = deriveEnvStorageName(environmentId, explicitStorage);
    const existing = instances.find((item) => item.storage === targetStorage);
    if (existing) {
      const status = /** @type {{ storage?: string } | null} */ (await statusOf(existing.port));
      if (!status || status.storage !== existing.storage) {
        await startInstance(host, { storage: targetStorage }, ctx);
        started = true;
      }
    } else {
      await forkInstance(
        host,
        {
          storage: targetStorage,
          ...(requestedPort ? { port: requestedPort } : {}),
        },
        ctx,
      );
      created = true;
      started = true;
    }
  }

  const bindRes = await bindEnvironment(host, { storage: targetStorage, environmentId });
  const doctorRes = await doctor(host, { storage: targetStorage });
  const updatedInstances = Array.isArray(bindRes?.instances) ? bindRes.instances : [];
  const instance = updatedInstances.find((item) => item.storage === targetStorage) ?? null;
  const port = instance?.port ?? doctorRes?.port ?? null;

  const result = {
    environmentId,
    storage: targetStorage,
    port,
    created,
    started,
    bound: true,
    instance,
    doctor: doctorRes,
  };
  return ctx?.caller === 'ui' ? result : stripLanSecrets(result);
}

export async function ensureBound(host, input, ctx) {
  const environmentId = String((input && input.environmentId) || ctx?.environmentId || '').trim();
  if (!environmentId) fail('BAD_REQUEST', 'ensureBound 需要 environmentId');

  const inflight = ensureLocks.get(environmentId);
  if (inflight) {
    return inflight;
  }

  const task = runEnsureBound(host, input, ctx, environmentId).finally(() => {
    if (ensureLocks.get(environmentId) === task) {
      ensureLocks.delete(environmentId);
    }
  });
  ensureLocks.set(environmentId, task);
  return task;
}
