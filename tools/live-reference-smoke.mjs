/**
 * 真机冒烟：用真实 Ark key 验证「参考图 → 出图」端到端。
 * 只跑两件事：无参考图（回归）+ 一张参考图（新能力）。
 *
 *   node tools/live-reference-smoke.mjs [参考图绝对路径]
 *
 * 注意：会真实调用 Ark（套餐网关下不计现金，只消耗订阅额度）。
 */
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const indexJs = path.join(here, '..', 'index.js');
const workspace = path.resolve(here, '..', '..', '..');

// 从工作区 .env 取 key（不打印）
function readKey() {
  const envPath = path.join(workspace, '.env');
  if (!existsSync(envPath)) return '';
  for (const line of readFileSync(envPath, 'utf8').split('\n')) {
    const m = /^\s*HUOSHAN_APIKEY\s*=\s*(.+?)\s*$/.exec(line);
    if (m) return m[1].replace(/^["']|["']$/g, '');
  }
  return '';
}
const apiKey = readKey();
if (!apiKey) { console.error('❌ .env 里没有 HUOSHAN_APIKEY'); process.exit(1); }

// 参考图：优先命令行，其次拿本仓已有的出图样例
const outDir = path.join(workspace, 'art', 'ai', 'doubao_plugin');
function pickRefImage() {
  const fromArg = process.argv[2];
  if (fromArg && existsSync(fromArg)) return path.resolve(fromArg);
  if (existsSync(outDir)) {
    const hit = readdirSync(outDir).find((f) => /\.(png|jpe?g|webp)$/i.test(f));
    if (hit) return path.join(outDir, hit);
  }
  return '';
}
const refImage = pickRefImage();
if (!refImage) { console.error('❌ 找不到可用的参考图'); process.exit(1); }

const mod = await import(pathToFileURL(indexJs).href);
const tools = {};
mod.apply({
  logger: { info: () => {}, warn: () => {} },
  effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {}; },
  get: () => undefined,
  webServer: { register: () => () => {}, tapIndex: () => () => {} },
  tools: { register: (t) => { tools[t.name] = t; return () => {}; } },
  credentials: { resolve: async () => ({ value: apiKey }), set: async () => {}, unset: async () => {} },
}, { outDir });

const gen = (args) => tools['doubao_generate_image'].execute(args);

console.log(`参考图: ${path.basename(refImage)}`);
console.log('\n=== 1) 无参考图（回归）===');
const a = await gen({ prompt: '一枚极简的银色齿轮图标，纯深色背景，扁平矢量', size: '1024x1024', count: 1, model: 'doubao-seedream-5-0-flash-260915' });
console.log(`ok=${a.ok} model=${a.model} files=${a.files.length} inputImages=${JSON.stringify(a.inputImages || null)}`);

console.log('\n=== 2) 一张参考图（新能力）===');
const b = await gen({
  prompt: '保持参考图中角色的发型与配色，改成侧身抬手打招呼的姿势，浅色背景',
  size: '1024x1024', count: 1,
  model: 'doubao-seedream-5-0-flash-260915',
  referenceImages: [refImage],
});
console.log(`ok=${b.ok} model=${b.model} files=${b.files.length}`);
console.log('inputImages:', JSON.stringify(b.inputImages));
if (b.files && b.files[0]) console.log(`产出: ${b.files[0].name}  ${Math.round(b.files[0].bytes / 1024)}KB`);
if (!a.ok || !b.ok) {
  console.log('\n失败详情:', JSON.stringify({ a: a.errors, b: b.errors }, null, 2).slice(0, 1200));
  process.exit(1);
}
console.log('\n✅ 真机验证通过：无参考图与带参考图都成功出图');
