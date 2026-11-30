/**
 * 回归：输出目录必须钉住，不能跟着"最近活跃工作区"漂。
 *
 *   node tools/test-outdir-pin.mjs
 *
 * 背景：旧策略取 workspaceRegistry 里 updatedAt 最新的工作区，
 * 用户换个项目，缓存/统计/出图目录就跳走，表现为"状态时好时坏、额度一会儿又读不出来"。
 */
import { fileURLToPath, pathToFileURL } from 'node:url';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const indexJs = fileURLToPath(new URL('../index.js', import.meta.url));
const pkgDir = path.resolve(path.dirname(indexJs));
const ownerWorkspace = path.resolve(pkgDir, '..', '..');   // 插件源码所在工作区
const otherWorkspace = path.join(os.tmpdir(), 'pet-other-ws');

const stateFile = path.join(os.homedir(), '.dsh', 'doubao-pet-state.json');
const backup = existsSync(stateFile) ? readFileSync(stateFile, 'utf8') : null;

const mod = await import(pathToFileURL(indexJs).href);
let status = null;

const fakeCtx = {
  logger: { info: () => {}, warn: () => {} },
  effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {}; },
  // 故意把"别的工作区"标成最近更新，旧逻辑会选它
  get: (name) => (name === 'workspaceRegistry' ? {
    list: () => [
      { path: ownerWorkspace, title: 'owner', updatedAt: '2026-01-01T00:00:00Z' },
      { path: otherWorkspace, title: 'other', updatedAt: '2030-01-01T00:00:00Z' },
    ],
  } : undefined),
  webServer: { register: () => () => {}, tapIndex: () => () => {} },
  tools: { register: () => () => {} },
  credentials: { resolve: async () => null, set: async () => {}, unset: async () => {} },
};

function applyOnce() {
  const mine = { ...fakeCtx };
  mod.apply(mine, {});
}

let failed = 0;
const assert = (cond, msg) => { if (!cond) { failed += 1; console.log(`  ❌ ${msg}`); } else { console.log(`  ✅ ${msg}`); } };

try {
  // 先清掉既有钉住状态，模拟全新安装
  rmSync(stateFile, { force: true });
  applyOnce();

  // 通过 /api/status 读 outDir（工具层不暴露，这里用状态接口）
  const handlerRef = { fn: null };
  const ctx2 = {
    ...fakeCtx,
    webServer: {
      register: (r) => { handlerRef.fn = r.handler; return () => {}; },
      tapIndex: (fn) => { fn('<html><head></head></html>'); return () => {}; },
    },
  };
  mod.apply(ctx2, {});

  // 用工具拿到状态（tools.register 只捕获最后一个，改从 closure 取不到，
  // 所以直接看状态文件与 path 关系：钉住逻辑在 status 里才可见）
  const pinned = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')).base : null;
  assert(pinned === ownerWorkspace, `首次解析应钉在插件所在工作区（实际 ${pinned}）`);

  // 再 apply 一次（模拟重启），即使"别的工作区"更新更晚，也必须沿用钉住值
  applyOnce();
  const pinned2 = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')).base : null;
  assert(pinned2 === ownerWorkspace, `重启后仍沿用钉住目录（实际 ${pinned2}）`);
} finally {
  if (backup != null) {
    const { writeFileSync, mkdirSync } = await import('node:fs');
    mkdirSync(path.dirname(stateFile), { recursive: true });
    writeFileSync(stateFile, backup, 'utf8');
  } else {
    rmSync(stateFile, { force: true });
  }
}

if (failed) { console.log(`\n❌ ${failed} 项失败`); process.exit(1); }
console.log('\n✅ 输出目录钉住逻辑正常');
