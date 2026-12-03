/**
 * 额度链路测试（不联网、不花钱）：
 *   1) V4 签名结构（Authorization / X-Date / X-Content-Sha256 / 规范化 query）
 *   2) GetAFPUsage 四窗口解析
 *   3) GetUsageDetails 解析
 *   4) 控制面报错（InvalidAuthorization）正确抛出
 *   5) 插件 /api/usage 在"有 AK/SK"与"无 AK/SK"两种状态下的返回
 *
 *   node tools/test-afp-quota.mjs
 */
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const sign = await import(pathToFileURL(path.join(here, '..', 'lib', 'volc-sign.js')).href);
const quota = await import(pathToFileURL(path.join(here, '..', 'lib', 'quota.js')).href);

let pass = 0;
const fails = [];
async function check(name, fn) {
  try { await fn(); pass += 1; console.log(`  ✅ ${name}`); }
  catch (err) { fails.push(`${name}: ${err.message}`); console.log(`  ❌ ${name} — ${err.message}`); }
}
const assert = (c, m) => { if (!c) throw new Error(m); };

const realFetch = globalThis.fetch;
function mockFetch(handler) { globalThis.fetch = handler; }

console.log('--- V4 签名结构 ---');
await check('Authorization 形态正确（Credential/SignedHeaders/Signature）', async () => {
  const r = sign.signOpenApi({ accessKey: 'AKLTdemo1234567890', secretKey: 'sekret', action: 'GetAFPUsage' });
  assert(/^HMAC-SHA256 Credential=AKLTdemo1234567890\/\d{8}\/cn-beijing\/ark\/request, SignedHeaders=[a-z0-9;-]+, Signature=[0-9a-f]{64}$/.test(r.headers.Authorization), r.headers.Authorization);
  assert(r.url === 'https://ark.cn-beijing.volcengineapi.com/?Action=GetAFPUsage&Version=2024-01-01', r.url);
  assert(r.method === 'POST', 'method 应为 POST');
  assert(/^\d{8}T\d{6}Z$/.test(r.headers['X-Date']), `X-Date 形态不对: ${r.headers['X-Date']}`);
  assert(/^[0-9a-f]{64}$/.test(r.headers['X-Content-Sha256']), 'X-Content-Sha256 应为 64 位 hex');
});

await check('相同输入两次签名一致（无随机量）', async () => {
  const a = sign.signOpenApi({ accessKey: 'AK', secretKey: 'sk', action: 'GetAFPUsage' });
  const b = sign.signOpenApi({ accessKey: 'AK', secretKey: 'sk', action: 'GetAFPUsage' });
  // X-Date 可能跨秒，签名比对只在同一秒内有效；这里只比较 body/payload hash
  assert(a.body === b.body, 'body 应一致');
  assert(a.headers['X-Content-Sha256'] === b.headers['X-Content-Sha256'], 'payload hash 应一致');
});

await check('缺 AK/SK 直接报错', async () => {
  let threw = false;
  try { sign.signOpenApi({ accessKey: '', secretKey: '' }); } catch { threw = true; }
  assert(threw, '应当抛错');
});

console.log('--- GetAFPUsage 解析 ---');
const afpPayload = {
  ResponseMetadata: { RequestId: 'test' },
  Result: {
    PlanType: 'Medium',
    AFPFiveHour: { Quota: '10000', Used: '0', ResetTime: 1796890784610, SubscribeTime: 1796800000000 },
    AFPDaily: { Quota: '4000', Used: '120', ResetTime: 1796890784610, SubscribeTime: 1796800000000 },
    AFPWeekly: { Quota: '35000', Used: '0', ResetTime: 1796890784610, SubscribeTime: 1796800000000 },
    AFPMonthly: { Quota: '100000', Used: '21720', ResetTime: 1796890784610, SubscribeTime: 1796800000000 },
  },
};

await check('四窗口齐全且百分比正确', async () => {
  mockFetch(async () => new Response(JSON.stringify(afpPayload), { status: 200, headers: { 'content-type': 'application/json' } }));
  const r = await quota.fetchAfpUsage({ accessKey: 'AK', secretKey: 'sk' });
  assert(r.available === true, '应 available');
  assert(r.planType === 'Medium', `planType=${r.planType}`);
  for (const k of ['fiveHour', 'daily', 'weekly', 'monthly']) assert(r.windows[k], `缺窗口 ${k}`);
  assert(r.windows.monthly.used === 21720 && r.windows.monthly.total === 100000, 'monthly 数值不对');
  assert(r.windows.monthly.percent === 21.72, `percent=${r.windows.monthly.percent}`);
  assert(r.windows.fiveHour.percent === 0, 'fiveHour 应为 0');
  assert(/^\d{4}-\d{2}-\d{2}T/.test(r.windows.monthly.resetAt || ''), 'resetAt 应为 ISO');
});

console.log('--- GetUsageDetails 解析 ---');
await check('明细列表解析', async () => {
  mockFetch(async () => new Response(JSON.stringify({
    ResponseMetadata: {},
    Result: { Details: [{ PlanType: 'Medium', ModelName: 'doubao-seedream-5-0-flash', Usage: '42', Time: '2026-12-01' }] },
  }), { status: 200 }));
  const r = await quota.fetchUsageDetails({ accessKey: 'AK', secretKey: 'sk', interval: 'Day' });
  assert(r.available && r.details.length === 1, '应有一条明细');
  assert(r.details[0].used === 42, `used=${r.details[0].used}`);
});

console.log('--- 错误处理 ---');
await check('InvalidAuthorization 抛出可读错误', async () => {
  mockFetch(async () => new Response(JSON.stringify({
    ResponseMetadata: { Error: { Code: 'InvalidAuthorization', Message: "Invalid 'Authorization' header" } },
  }), { status: 400 }));
  let msg = '';
  try { await quota.fetchAfpUsage({ accessKey: 'AK', secretKey: 'bad' }); } catch (e) { msg = String(e.message || e); }
  assert(/InvalidAuthorization/.test(msg), `错误信息不对: ${msg}`);
});

globalThis.fetch = realFetch;

console.log('--- 插件 /api/usage ---');
const outDir = mkdtempSync(path.join(tmpdir(), 'pet-afp-'));
const indexJs = path.join(here, '..', 'index.js');
const mod = await import(pathToFileURL(indexJs).href);

async function buildPlugin(withAkSk) {
  const handlerRef = { fn: null };
  let token = '';
  const store = new Map();
  if (withAkSk) { store.set('VOLC_ACCESS_KEY', 'AKLTdemo1234567890'); store.set('VOLC_SECRET_KEY', 'sekret'); }
  mod.apply({
    logger: { info: () => {}, warn: () => {} },
    effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {}; },
    get: () => undefined,
    webServer: {
      register: (r) => { handlerRef.fn = r.handler; return () => {}; },
      tapIndex: (fn) => { token = (fn('<html><head></head></html>').match(/content="([0-9a-f]+)"/) || [])[1]; return () => {}; },
    },
    tools: { register: () => () => {} },
    credentials: {
      resolve: async (k) => (store.has(k) ? { value: store.get(k) } : null),
      set: async (k, v) => { store.set(k, v); },
      unset: async (k) => { store.delete(k); },
    },
  }, { outDir });
  return async (sub) => {
    const req = {
      method: 'GET', url: `/doubao-pet${sub}`,
      headers: { host: '127.0.0.1:3080', 'x-doubao-pet-token': token },
      async *[Symbol.asyncIterator]() { /* GET 无 body */ },
    };
    const res = { statusCode: 0, payload: '', writeHead(c) { this.statusCode = c; }, end(p) { this.payload = p || ''; } };
    await handlerRef.fn(req, res);
    return JSON.parse(res.payload || '{}');
  };
}

await check('无 AK/SK：volcengine 明确说明"未配置"，而不是乱报错', async () => {
  mockFetch(async () => { throw new Error('不该发请求'); });
  const call = await buildPlugin(false);
  const r = await call('/api/usage?refresh=1');
  assert(r.volcengine && r.volcengine.available === false, '应 available=false');
  assert(/未配置 AK\/SK/.test(r.volcengine.reason || ''), `reason=${r.volcengine.reason}`);
  globalThis.fetch = realFetch;
});

await check('有 AK/SK：/api/usage 返回四窗口', async () => {
  mockFetch(async () => new Response(JSON.stringify(afpPayload), { status: 200 }));
  const call = await buildPlugin(true);
  const r = await call('/api/usage?refresh=1');
  assert(r.volcengine.available === true, `available=${r.volcengine.available} reason=${r.volcengine.reason}`);
  assert(r.volcengine.planType === 'Medium', 'planType');
  assert(r.volcengine.windows.monthly.used === 21720, 'monthly used');
  globalThis.fetch = realFetch;
});

rmSync(outDir, { recursive: true, force: true });
console.log(`\n通过 ${pass} 项${fails.length ? `，失败 ${fails.length} 项` : ''}`);
if (fails.length) { for (const f of fails) console.log('  ✗ ' + f); process.exit(1); }
console.log('✅ 额度链路全部通过（V4 签名 / 四窗口 / 错误处理 / 插件集成）');
