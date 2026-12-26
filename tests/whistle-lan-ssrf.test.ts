import test from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import { PassThrough } from 'node:stream';
import { createRequire } from 'node:module';

const requireCjs = createRequire(import.meta.url);
const cidr = requireCjs('../plugins/whistle/lib/ip-cidr-guard.cjs') as {
  expandIpv6: (ip: string) => { groups: number[]; embeddedIpv4: string | null } | null;
  isBlockedIp: (ip: string, ownLanIps?: Set<string>) => boolean;
  isBlockedIpv4: (ip: string) => boolean;
};
const lanMw = requireCjs('../plugins/whistle/lib/lan-ssrf-middleware.cjs') as {
  createLanGuardConfig: (opts: { port: number }) => unknown;
  isAuthorizedProxyRequest: (
    req: { headers?: Record<string, string | undefined> },
    creds: { username: string; password: string; specialAuth: string },
  ) => boolean;
  wrapServerEvents: (
    server: EventEmitter,
    port: number,
    creds: { username: string; password: string; specialAuth: string },
  ) => void;
  checkBlockedTargetWithDns: (
    target: string,
    ownLanIps?: Set<string>,
  ) => Promise<{ blocked: boolean; host: string; reason: string }>;
};

void test('CF-P0-06: ip-cidr-guard 全拦截 RFC1918/CGNAT/ULA/Link-Local 及末尾点分展开态 IPv6 嵌入地址', () => {
  const blocked = [
    '0.0.0.0',
    '10.0.0.1',
    '10.255.255.254',
    '100.64.0.1',
    '100.100.100.200',
    '100.127.255.254',
    '127.0.0.1',
    '169.254.169.254',
    '172.16.0.1',
    '172.31.255.255',
    '192.0.0.1',
    '192.0.2.1',
    '192.168.1.1',
    '198.18.0.1',
    '224.0.0.1',
    '240.0.0.1',
    '::',
    '::1',
    'fc00::1',
    'fd00::1',
    'fd00:ec2::254',
    'fe80::1',
    'ff02::1',
    '0:0:0:0:0:ffff:127.0.0.1',
    '::ffff:127.0.0.1',
    '0:0:0:0:0:ffff:7f00:1',
    '::10.0.0.1',
    '64:ff9b::169.254.169.254',
    '2002:c0a8:0101::1',
  ];
  for (const ip of blocked) {
    assert.equal(cidr.isBlockedIp(ip, new Set()), true, `应阻断 ${ip}`);
  }
  for (const allowed of [
    '93.184.216.34',
    '1.1.1.1',
    '100.63.255.254',
    '172.32.0.1',
    '2606:2800:220:1:248:1893:25c8:1946',
  ]) {
    assert.equal(cidr.isBlockedIp(allowed, new Set()), false, `不应误杀公网地址 ${allowed}`);
  }
  assert.equal(cidr.expandIpv6('0:0:0:0:0:ffff:127.0.0.1')?.embeddedIpv4, '127.0.0.1');
  assert.equal(cidr.isBlockedIpv4('10.0.0.1'), true);
});

void test('CF-P0-07: 正向代理 407 鉴权严拒上游 Authorization 头并在 connect/upgrade 写原始 407 帧', () => {
  const creds = { username: 'u', password: 'p', specialAuth: 's-tok' };
  const basic = `Basic ${Buffer.from('u:p').toString('base64')}`;
  assert.equal(lanMw.isAuthorizedProxyRequest({ headers: { authorization: basic } }, creds), false);
  assert.equal(lanMw.isAuthorizedProxyRequest({ headers: { 'proxy-authorization': basic } }, creds), true);
  assert.equal(lanMw.isAuthorizedProxyRequest({ headers: { 'x-whistle-special-auth': 's-tok' } }, creds), true);

  const srv = new EventEmitter();
  srv.on('request', () => {
    throw new Error('should not reach orig request listener');
  });
  srv.on('connect', () => {
    throw new Error('should not reach orig connect listener');
  });
  srv.on('upgrade', () => {
    throw new Error('should not reach orig upgrade listener');
  });
  lanMw.wrapServerEvents(srv, 18888, creds);

  let httpStatus = 0;
  let proxyAuthHdr = '';
  const req = Object.assign(new PassThrough(), {
    url: 'http://93.184.216.34/secret',
    headers: { host: '93.184.216.34', authorization: basic },
    socket: { remoteAddress: '192.168.1.99' },
  });
  srv.emit('request', req, {
    headersSent: false,
    writableEnded: false,
    writeHead(code: number, hdrs: Record<string, string>) {
      httpStatus = code;
      proxyAuthHdr = hdrs['proxy-authenticate'] ?? '';
    },
    end() {},
    destroy() {},
  });
  assert.equal(httpStatus, 407);
  assert.match(proxyAuthHdr, /Basic/);

  for (const ev of ['connect', 'upgrade'] as const) {
    let rawOut = '';
    let destroyed = false;
    srv.emit(
      ev,
      { url: '93.184.216.34:443', headers: { host: '93.184.216.34:443', authorization: basic } },
      {
        remoteAddress: '192.168.1.99',
        destroyed: false,
        write(s: string) {
          rawOut += s;
        },
        destroy() {
          destroyed = true;
        },
      },
      Buffer.alloc(0),
    );
    assert.match(rawOut, /^HTTP\/1\.1 407 Proxy Authentication Required/);
    assert.equal(destroyed, true);
  }
});

void test('CF-P0-06: 已认证 LAN 代理经 Socket.connect 全重载缺省回环拦截与 DNS 二次重绑定拦截', async () => {
  lanMw.createLanGuardConfig({ port: 19901 });
  const creds = { username: 'u', password: 'p', specialAuth: 's' };
  const basic = `Basic ${Buffer.from('u:p').toString('base64')}`;

  const origLookup = dns.lookup;
  let calls = 0;
  (dns as { lookup: typeof dns.lookup }).lookup = ((host: string, opts: unknown, cb: unknown) => {
    const callback = (typeof opts === 'function' ? opts : cb) as (
      err: Error | null,
      res?: unknown,
      family?: number,
    ) => void;
    const normOpts = typeof opts === 'object' && opts ? (opts as { all?: boolean }) : {};
    if (host === 'rebind-unit.test') {
      calls += 1;
      const ip = calls === 1 ? '93.184.216.34' : '127.0.0.1';
      process.nextTick(() => callback(null, normOpts.all ? [{ address: ip, family: 4 }] : ip, 4));
      return undefined as never;
    }
    if (host === 'fail-dns.test') {
      process.nextTick(() => callback(new Error('ENOTFOUND')));
      return undefined as never;
    }
    return (origLookup as (...a: unknown[]) => unknown).call(dns, host, opts, cb) as never;
  }) as unknown as typeof dns.lookup;

  try {
    const dnsFail = await lanMw.checkBlockedTargetWithDns('http://fail-dns.test/', new Set());
    assert.equal(dnsFail.blocked, true);

    const srv = new EventEmitter();
    const errors: Array<{ label: string; code?: string }> = [];
    const done = new Promise<void>((resolve) => {
      let pending = 3;
      const finish = (label: string, err?: Error & { code?: string }) => {
        errors.push({ label, code: err?.code });
        pending -= 1;
        if (pending === 0) resolve();
      };
      srv.on('request', () => {
        const s1 = new net.Socket();
        s1.on('error', (e) => finish('port-only', e as Error & { code?: string }));
        s1.connect(19999);

        const s2 = new net.Socket();
        s2.on('error', (e) => finish('port-undef-cb', e as Error & { code?: string }));
        s2.connect(19999, undefined as unknown as string, () => finish('port-undef-cb-connected'));

        const s3 = new net.Socket();
        s3.on('error', (e) => finish('rebind', e as Error & { code?: string }));
        s3.connect({ host: 'rebind-unit.test', port: 19999 });
      });
    });

    lanMw.wrapServerEvents(srv, 19901, creds);
    const req = Object.assign(new PassThrough(), {
      url: 'http://rebind-unit.test:19999/',
      headers: { host: 'rebind-unit.test:19999', 'proxy-authorization': basic },
      socket: { remoteAddress: '192.168.1.99' },
    });
    srv.emit('request', req, { headersSent: false, writableEnded: false, writeHead() {}, end() {}, destroy() {} });
    await done;
    assert.equal(errors.length, 3);
    for (const item of errors) {
      assert.equal(item.code, 'WARREN_LAN_SSRF_BLOCKED', `${item.label} 必须被 SSRF 拦下`);
    }
  } finally {
    (dns as { lookup: typeof dns.lookup }).lookup = origLookup;
  }
});
