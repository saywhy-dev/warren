import test from 'node:test';
import assert from 'node:assert/strict';
import { brotliCompressSync, deflateSync, gunzipSync, gzipSync } from 'node:zlib';
import {
  redactAgentResult,
  redactFrameItem,
  redactJson,
  redactSessionObject,
  redactStringSecrets,
  redactUrl,
} from '../plugins/whistle/lib/redact.mjs';
import { decodeBody, normalizeTrafficEntry } from '../plugins/whistle/lib/traffic-normalize.mjs';

const SECRET = 'CanaryRedact_W2_991!';

void test('CF-P0-09: 截断 JSON、矩阵参数、深度>16、multipart、GraphQL、SSE、Socket.IO、表单与嵌套 URL 全脱敏', () => {
  // 1. normalizeTrafficEntry 先脱敏后截断
  const big = JSON.stringify({ password: SECRET, pad: 'X'.repeat(5000) });
  const entry = normalizeTrafficEntry(
    '1',
    {
      url: `https://a.example/path;jsessionid=${SECRET}?next=https%253A%252F%252Fb.example%252F%253Ftoken%253D${SECRET}&pct=100%`,
      req: { method: 'POST', headers: { 'content-type': 'application/json' }, body: big },
      res: { statusCode: 200, headers: {} },
    },
    { includeSensitive: false, payloadLimit: 4096 },
  );
  assert.equal(JSON.stringify(entry).includes(SECRET), false);
  assert.equal(entry.requestBodyTruncated, true);

  // 2. 深度 > 16 返回 [REDACTED_DEPTH]
  let deep: Record<string, unknown> = { password: SECRET };
  for (let i = 0; i < 18; i += 1) deep = { n: deep };
  const deepOut = redactJson(deep);
  const deepAgent = redactAgentResult(deep);
  assert.equal(JSON.stringify(deepOut).includes(SECRET), false);
  assert.match(JSON.stringify(deepOut), /\[REDACTED_DEPTH\]/);
  assert.equal(JSON.stringify(deepAgent).includes(SECRET), false);

  // 3. multipart/form-data
  const mp = `------b\r\nContent-Disposition: form-data; name="password"\r\n\r\n${SECRET}\r\n------b--`;
  assert.equal(redactStringSecrets(mp, 'multipart/form-data; boundary=----b').includes(SECRET), false);

  // 4. GraphQL 内联参数（双引号 + 单引号）
  assert.equal(
    redactStringSecrets(`mutation { login(password: "${SECRET}", secret: '${SECRET}') }`, 'text/plain').includes(
      SECRET,
    ),
    false,
  );

  // 5. 截断非法 JSON + 普通文本内嵌 JSON
  assert.equal(
    redactStringSecrets(`{"user":"a","access_token":"${SECRET}","pad":"xx`, 'application/json').includes(SECRET),
    false,
  );
  assert.equal(redactStringSecrets(`prefix {"secret":"${SECRET}"} suffix`, 'text/plain').includes(SECRET), false);

  // 6. SSE data: 行
  assert.equal(
    redactStringSecrets(`event: auth\ndata: {"access_token":"${SECRET}"}\n\n`, 'text/event-stream').includes(SECRET),
    false,
  );

  // 7. Socket.IO 帧（普通 / 命名空间 / ack）
  for (const frameData of [
    `42["login",{"password":"${SECRET}"}]`,
    `42/admin,["auth",{"token":"${SECRET}"}]`,
    `430[{"secret":"${SECRET}"}]`,
  ]) {
    const out = redactFrameItem({ frameId: '1', data: frameData });
    assert.equal(JSON.stringify(out).includes(SECRET), false, `Socket.IO 泄漏: ${frameData}`);
  }

  // 8. 表单方括号键 & 全参数递归 URL 脱敏 + 还原 %5BREDACTED%5D
  const formOut = redactStringSecrets(
    `user[pwd]=${SECRET}&redirect=https%3A%2F%2Fe.example%2F%3Ftoken%3D${SECRET}`,
    'application/x-www-form-urlencoded',
  );
  assert.equal(formOut.includes(SECRET), false);
  assert.match(formOut, /\[REDACTED\]/);

  // 9. 多层 URL 编码 + 字面量 % 不抛 URIError
  const safeUrl = redactUrl(
    `https://app.test/cb?next=https%253A%252F%252Fsub.test%252F%253Faccess_token%253D${SECRET}&note=100%`,
  );
  assert.equal(safeUrl.includes(SECRET), false);
  assert.match(safeUrl, /100%/);
});

void test('CF-P0-09: 有界 gzip/deflate/br 解压脱敏重编码及损坏压缩包回退 [BINARY_REDACTED]', () => {
  const rawPayload = Buffer.from(JSON.stringify({ password: SECRET, ok: true }));
  const gz = gzipSync(rawPayload).toString('base64');
  const df = deflateSync(rawPayload).toString('base64');
  const br = brotliCompressSync(rawPayload).toString('base64');

  const gzSession = redactSessionObject({
    url: 'https://a.example',
    req: {},
    res: { headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' }, base64: gz },
  });
  assert.notEqual(gzSession.res.base64, gz);
  assert.equal(gunzipSync(Buffer.from(gzSession.res.base64, 'base64')).toString('utf8').includes(SECRET), false);

  const dfSession = redactSessionObject({
    url: 'https://a.example',
    req: {},
    res: { headers: { 'content-type': 'application/json', 'content-encoding': 'deflate' }, base64: df },
  });
  assert.notEqual(dfSession.res.base64, df);

  const brSession = redactSessionObject({
    url: 'https://a.example',
    req: {},
    res: { headers: { 'content-type': 'application/json', 'content-encoding': 'br' }, base64: br },
  });
  assert.notEqual(brSession.res.base64, br);

  // 损坏 gzip 数据必须丢弃原 base64 回退占位符
  const badGz = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xff, 0xee]).toString('base64');
  const badFrame = redactFrameItem({ frameId: 'f', base64: badGz });
  assert.match(String(badFrame.base64), /^\[BINARY_REDACTED:\d+B\]$/);

  // S1-P2-04: 无压缩头的纯二进制 base64 不强转 UTF-8 乱码
  const binBuf = Buffer.from([0x01, 0x02, 0xff, 0x00, 0xfe]);
  const binDecoded = decodeBody({
    headers: { 'content-type': 'application/octet-stream' },
    base64: binBuf.toString('base64'),
  });
  assert.equal(binDecoded.body, `[BINARY_REDACTED:${binBuf.length}B]`);
  const ctrlDecoded = decodeBody({
    headers: { 'content-type': 'text/plain' },
    base64: Buffer.from([0x41, 0x07, 0x42]).toString('base64'),
  });
  assert.equal(ctrlDecoded.body, '[BINARY_REDACTED:3B]');
});
