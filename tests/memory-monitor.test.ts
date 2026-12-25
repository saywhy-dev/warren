import test from 'node:test';
import assert from 'node:assert/strict';
import type { ProcessMetric } from 'electron';
import { MemoryMonitor, parseDarwinVmStatAvailableKb, readSystemMemoryKb } from '../src/main/memory-monitor.ts';

const SAMPLE_APPLE_SILICON_VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                   10000.
Pages active:                                 500000.
Pages inactive:                               300000.
Pages speculative:                             20000.
Pages throttled:                                   0.
Pages wired down:                             200000.
Pages purgeable:                               50000.
`;

const SAMPLE_INTEL_VM_STAT = `Mach Virtual Memory Statistics: (page size of 4096 bytes)
Pages free:                                   20000.
Pages inactive:                               100000.
Pages speculative:                              5000.
Pages purgeable:                                5000.
`;

function makeMetric(pid: number, workingSetSizeKb: number): ProcessMetric {
  return {
    pid,
    type: 'Browser',
    creationTime: 0,
    cpu: { percentCPUUsage: 1, idleWakeupsPerSecond: 0 },
    memory: { workingSetSize: workingSetSizeKb, peakWorkingSetSize: workingSetSizeKb },
    sandboxed: false,
    integrityLevel: 'unknown',
  } as ProcessMetric;
}

test('parseDarwinVmStatAvailableKb 正确解析 16KB/4KB 页大小、夹紧上限并拒绝坏输出', () => {
  // (10000 + 300000 + 20000 + 50000) * 16 KB = 6,080,000 KB
  assert.equal(parseDarwinVmStatAvailableKb(SAMPLE_APPLE_SILICON_VM_STAT, 16 * 1024 * 1024), 6_080_000);
  // (20000 + 100000 + 5000 + 5000) * 4 KB = 520,000 KB
  assert.equal(parseDarwinVmStatAvailableKb(SAMPLE_INTEL_VM_STAT, 8 * 1024 * 1024), 520_000);
  // 超出系统总内存时夹紧到 systemTotalKb
  assert.equal(parseDarwinVmStatAvailableKb(SAMPLE_APPLE_SILICON_VM_STAT, 1_000_000), 1_000_000);
  // 畸形输出返回 null
  assert.equal(parseDarwinVmStatAvailableKb('not vm_stat'), null);
  assert.equal(parseDarwinVmStatAvailableKb('Mach Virtual Memory Statistics: (page size of 16384 bytes)\n'), null);
});

test('readSystemMemoryKb：macOS 走异步 vm_stat 取代低估的 os.freemem()，失败则降级标记 accurate=false', async () => {
  const totalBytes = 16 * 1024 * 1024 * 1024;
  // 模拟 macOS 上 os.freemem() 仅 2% 的典型场景
  const tinyFreememBytes = Math.round(totalBytes * 0.02);

  const ok = await readSystemMemoryKb({
    platform: 'darwin',
    totalmem: () => totalBytes,
    freemem: () => tinyFreememBytes,
    runVmStat: async () => SAMPLE_APPLE_SILICON_VM_STAT,
  });
  assert.equal(ok.accurate, true);
  assert.equal(ok.totalKb, 16 * 1024 * 1024);
  assert.equal(ok.freeKb, 6_080_000);

  const failed = await readSystemMemoryKb({
    platform: 'darwin',
    totalmem: () => totalBytes,
    freemem: () => tinyFreememBytes,
    runVmStat: async () => {
      throw new Error('vm_stat unavailable');
    },
  });
  assert.equal(failed.accurate, false);
  assert.equal(failed.freeKb, Math.round(tinyFreememBytes / 1024));

  const linux = await readSystemMemoryKb({
    platform: 'linux',
    totalmem: () => totalBytes,
    freemem: () => Math.round(totalBytes * 0.4),
  });
  assert.equal(linux.accurate, true);
  assert.equal(linux.freeKb, Math.round((totalBytes * 0.4) / 1024));
});

test('MemoryMonitor：softLimitMb === 0 时消除 macOS 永久红警边界且 configure 立即清缓存', async () => {
  let systemReading = { totalKb: 16 * 1024 * 1024, freeKb: 6_080_000, accurate: true };
  let metrics: ProcessMetric[] = [makeMetric(101, 400_000)];

  const monitor = new MemoryMonitor({
    getWindow: () => undefined,
    getOverlayHost: () => undefined,
    getPopoverHost: () => undefined,
    getTooltipHost: () => undefined,
    getManager: () => undefined,
    getPlugins: () => undefined,
    store: { record: (e: unknown) => e } as never,
    getAppMetrics: () => metrics,
    readSystemMemoryKb: async () => systemReading,
  });

  // 1. 设很低软顶 300 MB，先产生 high 缓存；切到 softLimitMb=0 后缓存必须立即失效并回到 normal
  monitor.configure({ softLimitMb: 300 });
  const highSnap = await monitor.snapshot();
  assert.equal(highSnap.pressure, 'high');

  monitor.configure({ softLimitMb: 0 });
  const unlimitedNormal = await monitor.snapshot();
  assert.equal(unlimitedNormal.softLimitMb, 0);
  assert.equal(unlimitedNormal.pressure, 'normal', 'vm_stat 可用比例健康且切 0 清缓存，应立即恢复 normal');

  // 2. macOS vm_stat 失败退回 2% 的 os.freemem()（accurate=false）：softLimitMb=0 绝不误报永久红警
  systemReading = { totalKb: 16 * 1024 * 1024, freeKb: 300_000, accurate: false };
  const fallbackSnap = await monitor.snapshot({ force: true });
  assert.equal(fallbackSnap.pressure, 'normal');

  // 3. Warren 自身 0 占用时，softLimitMb=0 不误报红警
  systemReading = { totalKb: 16 * 1024 * 1024, freeKb: 300_000, accurate: true };
  metrics = [];
  const emptySnap = await monitor.snapshot({ force: true });
  assert.equal(emptySnap.pressure, 'normal');

  // 4. accurate=true 且宿主机真实仅剩 <10% 可用内存且 Warren 有活跃进程时，仍如实报告 high
  metrics = [makeMetric(101, 400_000)];
  const realPressureSnap = await monitor.snapshot({ force: true });
  assert.equal(realPressureSnap.pressure, 'high');
});
