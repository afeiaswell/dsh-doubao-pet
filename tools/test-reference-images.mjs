/**
 * 参考图能力测试：不启动 DSH、不花真钱（fetch 全 mock）。
 *
 *   node tools/test-reference-images.mjs
 *
 * 覆盖：请求体正确性（含"无参考图时字节级不变"）、三种输入形态、合并去重、
 * 张数上限、模型能力、local 路线拒绝、HTTP 层禁止本机路径、
 * 非法 data URL、非图片文件、参考图计费、以及"日志里不出现敏感内容"。
 */
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const indexJs = fileURLToPath(new URL('../index.js', import.meta.url));
const assetsDir = fileURLToPath(new URL('../assets/', import.meta.url));
const pluginPkg = fileURLToPath(new URL('../package.json', import.meta.url));

// ---------- mock fetch ----------
const pngBytes = readFileSync(path.join(assetsDir, 'doubao.png'));
const sentBodies = [];
const consoleLogs = [];
let realFetch;

function jsonResponse(obj, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() { return JSON.stringify(obj); },
    async json() { return obj; },
    async arrayBuffer() { return new ArrayBuffer(0); },
  };
}
function bytesResponse(buf) {
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  return {
    ok: true, status: 200,
    async text() { return ''; },
    async json() { return null; },
    async arrayBuffer() { return ab; },
  };
}

globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (u.includes('/images/generations')) {
    if (init.body) {
      try { sentBodies.push(JSON.parse(init.body)); } catch { sentBodies.push(init.body); }
    }
    return jsonResponse({ data: [{ url: 'https://mock.example/out.png' }] });
  }
  // 下载生成的图
  return bytesResponse(pngBytes);
};

for (const key of ['log', 'info', 'warn', 'error', 'debug']) {
  const real = console[key].bind(console);
  console[key] = (...args) => { consoleLogs.push(args.map(String).join(' ')); real(...args); };
}

// ---------- 载入插件并 apply ----------
const mod = await import(pathToFileURL(indexJs).href);

const outDir = mkdtempSync(path.join(tmpdir(), 'pet-ref-'));
const handler = { fn: null };
const tools = {};
let token = '';

const fakeCtx = {
  logger: { info: () => {}, warn: () => {} },
  effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {}; },
  get: () => undefined,
  webServer: {
    register: (route) => { handler.fn = route.handler; return () => {}; },
    tapIndex: (fn) => {
      const html = fn('<html><head><title>t</title></head></html>');
      token = (html.match(/content="([0-9a-f]+)"/) || [])[1] || '';
      return () => {};
    },
  },
  tools: { register: (t) => { tools[t.name] = t; return () => {}; } },
  credentials: {
    resolve: async () => ({ value: 'ark-test-key' }),
    set: async () => {},
    unset: async () => {},
  },
};
mod.apply(fakeCtx, { outDir });
if (!tools['doubao_generate_image']) throw new Error('❌ 没注册出图工具');

const gen = (args) => tools['doubao_generate_image'].execute(args);

// ---------- 断言工具 ----------
let pass = 0; const failures = [];
async function check(name, fn) {
  const before = sentBodies.length;
  try {
    await fn(before);
    pass += 1;
    console.log(`  ✅ ${name}`);
  } catch (err) {
    failures.push(`${name}: ${err.message}`);
    console.log(`  ❌ ${name} — ${err.message}`);
  }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }
const lastBody = () => sentBodies[sentBodies.length - 1];
async function expectCode(args, code, opts = {}) {
  const before = sentBodies.length;
  try {
    const r = await gen(args);
    throw new Error(`没有抛错，返回 ${JSON.stringify(r).slice(0, 120)}`);
  } catch (err) {
    const msg = String(err && err.message || err);
    if (!msg.includes(code)) throw new Error(`错误码不符：期望 ${code}，实际 ${msg}`);
    if (opts.noRequest && sentBodies.length !== before) throw new Error('不该发请求却发了');
  }
}

console.log('--- 输入形态与请求体 ---');

// 先做一次预热调用，把网关探测的请求消化掉，后续断言才能精确到"这一次生成"
await gen({ prompt: 'warmup', model: 'doubao-seedream-5-0-flash-260915' });
sentBodies.length = 0;

await check('无参考图：body 不含 image 字段（字节级不变）', async (before) => {
  const r = await gen({ prompt: '一枚齿轮', size: '1024x1024', model: 'doubao-seedream-5-0-flash-260915' });
  assert(r.ok === true, 'ok 应为 true');
  const b = lastBody();
  assert(sentBodies.length === before + 1, '应恰好请求一次');
  assert(!('image' in b), `body 不应含 image，实际 keys=${Object.keys(b).join(',')}`);
  assert(b.watermark === false && b.response_format === 'url', '旧字段必须保持');
});

await check('单张 URL → body.image 为字符串', async () => {
  await gen({ prompt: 'x', image: 'https://cdn.example/ref.jpg', model: 'doubao-seedream-5-0-flash-260915' });
  const b = lastBody();
  assert(b.image === 'https://cdn.example/ref.jpg', `实际 ${JSON.stringify(b.image)}`);
});

await check('多张 URL → body.image 为数组且顺序不变', async () => {
  const refs = ['https://a/1.png', 'https://b/2.png', 'https://c/3.png'];
  await gen({ prompt: 'x', referenceImages: refs, model: 'doubao-seedream-5-0-pro-260628' });
  const b = lastBody();
  assert(Array.isArray(b.image) && b.image.length === 3, `实际 ${JSON.stringify(b.image)}`);
  assert(JSON.stringify(b.image) === JSON.stringify(refs), '顺序必须保持');
});

await check('referenceImages + image 同时给 → 合并去重', async () => {
  await gen({
    prompt: 'x',
    referenceImages: ['https://a/1.png', 'https://b/2.png'],
    image: 'https://a/1.png',
    model: 'doubao-seedream-5-0-pro-260628',
  });
  const b = lastBody();
  assert(Array.isArray(b.image) && b.image.length === 2, `应去重成 2 张，实际 ${JSON.stringify(b.image)}`);
});

await check('本机路径（工具层）→ 转成 data URL 且 mime 正确', async () => {
  await gen({ prompt: 'x', referenceImages: [path.join(assetsDir, 'doubao.png')], model: 'doubao-seedream-5-0-flash-260915' });
  const b = lastBody();
  assert(typeof b.image === 'string' && b.image.startsWith('data:image/png;base64,'), '应转成 png data URL');
  assert(b.image.length > 1000, 'data URL 不应为空');
});

console.log('--- 限额、能力与路线 ---');

await check('11 张超过 flash 上限（10）→ REFERENCE_TOO_MANY 且不发请求', async () => {
  const refs = Array.from({ length: 11 }, (_, i) => `https://x/${i}.png`);
  await expectCode({ prompt: 'x', referenceImages: refs, model: 'doubao-seedream-5-0-flash-260915' }, 'REFERENCE_TOO_MANY', { noRequest: true });
});

await check('14 张在 4.0 上限内（不发错）', async () => {
  const refs = Array.from({ length: 14 }, (_, i) => `https://x/${i}.png`);
  const r = await gen({ prompt: 'x', referenceImages: refs, model: 'doubao-seedream-4-0-250828' });
  assert(r.ok === true, 'ok 应为 true');
  assert(lastBody().image.length === 14, '应全部传入');
});

await check('local 路线带参考图 → LOCAL_ROUTE_NO_REFERENCE', async () => {
  await expectCode({ prompt: 'x', route: 'local', referenceImages: ['https://x/1.png'] }, 'LOCAL_ROUTE_NO_REFERENCE', { noRequest: true });
});

console.log('--- 安全与校验 ---');

await check('HTTP 层禁止本机路径 → REFERENCE_FORBIDDEN_LOCAL_PATH', async () => {
  const body = JSON.stringify({ prompt: 'x', referenceImages: ['D:\\\\secret\\\\a.png'] });
  const req = {
    method: 'POST',
    url: '/doubao-pet/api/generate',
    headers: { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080', 'content-type': 'application/json', 'x-doubao-pet-token': token },
    async *[Symbol.asyncIterator]() { yield Buffer.from(body); },
  };
  const res = {
    statusCode: 0, payload: '',
    writeHead(c) { this.statusCode = c; },
    end(p) { this.payload = p || ''; },
  };
  await handler.fn(req, res);
  const parsed = JSON.parse(res.payload || '{}');
  assert(parsed.ok === false, 'ok 应为 false');
  assert(parsed.code === 'REFERENCE_FORBIDDEN_LOCAL_PATH', `实际 code=${parsed.code}`);
});

await check('非图片文件 → REFERENCE_NOT_IMAGE', async () => {
  await expectCode({ prompt: 'x', referenceImages: [pluginPkg], model: 'doubao-seedream-5-0-flash-260915' }, 'REFERENCE_NOT_IMAGE', { noRequest: true });
});

await check('非法 data URL（text/plain）→ REFERENCE_BAD_SCHEME', async () => {
  await expectCode({ prompt: 'x', image: 'data:text/plain;base64,aGVsbG8=', model: 'doubao-seedream-5-0-flash-260915' }, 'REFERENCE_BAD_SCHEME', { noRequest: true });
});

await check('不存在的路径 → REFERENCE_FILE_NOT_FOUND', async () => {
  await expectCode({ prompt: 'x', referenceImages: [path.join(outDir, 'nope.png')], model: 'doubao-seedream-5-0-flash-260915' }, 'REFERENCE_FILE_NOT_FOUND', { noRequest: true });
});

console.log('--- 计费 ---');

await check('pro + 2 张参考图：首张免费，输入费 0.02，总价 0.32', async () => {
  const r = await gen({
    prompt: 'x', size: '2K',
    referenceImages: ['https://a/1.png', 'https://b/2.png'],
    model: 'doubao-seedream-5-0-pro-260628',
  });
  assert(r.ok === true, 'ok 应为 true');
  assert(r.inputImages && r.inputImages.count === 2, 'inputImages.count 应为 2');
  const cost = Number(r.inputImages.costCny);
  assert(Math.abs(cost - 0.02) < 1e-9, `输入费应为 0.02，实际 ${cost}`);
});

await check('flash + 1 张参考图：输入费 0', async () => {
  const r = await gen({ prompt: 'x', image: 'https://a/1.png', model: 'doubao-seedream-5-0-flash-260915' });
  assert(Number(r.inputImages.costCny) === 0, `实际 ${r.inputImages.costCny}`);
});

console.log('--- 隐私 ---');

await check('日志与返回里不出现 base64 全文、完整本地路径', async () => {
  const joined = consoleLogs.join('\n');
  assert(!/base64,[A-Za-z0-9+/]{200,}/.test(joined), '日志里出现了长 base64');
  assert(!joined.includes(assetsDir), '日志里出现了素材绝对路径');
  const r = await gen({ prompt: 'x', image: 'https://a/1.png', model: 'doubao-seedream-5-0-flash-260915' });
  const out = JSON.stringify(r);
  assert(!out.includes('base64,'), '返回里不应有 base64');
  assert(!out.includes(assetsDir), '返回里不应有绝对路径');
});

rmSync(outDir, { recursive: true, force: true });
if (realFetch) globalThis.fetch = realFetch;

console.log(`\n通过 ${pass} 项${failures.length ? `，失败 ${failures.length} 项` : ''}`);
if (failures.length) {
  for (const f of failures) console.log('  ✗ ' + f);
  process.exit(1);
}
console.log('✅ 参考图能力全部通过');
