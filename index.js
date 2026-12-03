/**
 * dsh-doubao-pet —— 宿主侧（Host half）
 *
 * 1) HTTP 路由 /doubao-pet/* ：角色素材、环境状态、资费统计、API Key 校验、模型探测、套餐查询。
 * 2) Agent 工具：doubao_pet_status / doubao_generate_image（生图只走接口，界面不再放生图表单）。
 * 3) API Key 存 credentials，不写配置文件。
 *
 * 生图用法文档：docs/IMAGE_GEN.md（工具描述里也指向它，DSH 需要图时先读文档再调用）。
 */

import { readFile } from 'node:fs/promises';
import { existsSync, readFileSync, mkdirSync, writeFileSync, unlinkSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  detectGateway, keyExists, listModels, probeModels, generateImage,
  billingModeOf, DEFAULT_MODEL, KNOWN_IMAGE_MODELS, PLAN_BASE, PAYG_BASE,
  normalizeImages, referenceLimitFor, PetError,
  MAX_IMAGE_BYTES, MAX_TOTAL_IMAGE_BYTES,
} from './lib/ark.js';
import { probeArkcli, probeDoubao, deployArkcli, probeDoubaoQuota, relaunchDoubaoWithDebug } from './lib/env.js';
import { fetchAfpUsage, fetchUsageDetails } from './lib/quota.js';
const PKG_DIR = path.dirname(fileURLToPath(import.meta.url));
const CREDENTIAL_KEY = 'DOUBAO_ARK_API_KEY';
// 额度查询走控制面 V4 签名，需要火山账号的 AK/SK（与 ARK API Key 是两套凭据）
const CREDENTIAL_ACCESS_KEY = 'VOLC_ACCESS_KEY';
const CREDENTIAL_SECRET_KEY = 'VOLC_SECRET_KEY';
const PREFIX = '/doubao-pet';

/** 角色清单：素材全部来自工作区立绘（prepare-assets → trim-assets 处理后） */
const CHARACTERS = [
  {
    id: 'doubao', name: '豆包',
    assets: { idle: 'doubao.png', hover: 'doubao-smile.png', click: 'doubao-squint.png' },
  },
  {
    id: 'sdniang', name: 'sd娘',
    assets: { idle: 'sdniang.png', hover: 'sdniang-smile.png', click: 'sdniang-squint.png' },
  },
];

const ASSET_ALLOWLIST = new Set(CHARACTERS.flatMap((c) => Object.values(c.assets)));

/**
 * 官方单价（元），用于气泡里的开销折算；key 为去掉日期后缀的模型名。
 * inputPerImage：每张参考图的输入价；inputFirstFree：首张免费（5.0 pro 的官方口径）。
 * 数据来源与 workspace 的 imgforge/pricing.json 一致（该文件标注了官方出处）。
 */
const PRICE = {
  'doubao-seedream-5-0-flash': { flat: 0.12, inputPerImage: 0 },
  'doubao-seedream-5-0-pro': { '2K': 0.30, '4K': 0.60, flat: 0.30, inputPerImage: 0.02, inputFirstFree: true },
  'doubao-seedream-5-5': { '2K': 0.13, '4K': 0.23, flat: 0.13, inputPerImage: 0.05 },
  'doubao-seedream-4-5': { flat: 0.25, inputPerImage: 0 },
  'doubao-seedream-4-0': { flat: 0.20, inputPerImage: 0 },
};

function unitPrice(model, size) {
  const key = String(model || '').replace(/-\d{6}$/, '');
  const row = PRICE[key];
  if (!row) return null;
  if (row[size] != null) return row[size];
  return row.flat != null ? row.flat : null;
}

/**
 * 单次请求的完整成本（含参考图输入费）。
 * @returns {{outputCny:(number|null), inputCny:(number|null), listCny:(number|null), priced:boolean}}
 */
function requestCost(model, size, inputImages = 0) {
  const key = String(model || '').replace(/-\d{6}$/, '');
  const row = PRICE[key];
  if (!row) return { outputCny: null, inputCny: null, listCny: null, priced: false };
  const out = row[size] != null ? row[size] : (row.flat != null ? row.flat : null);
  let input = 0;
  for (let i = 0; i < Number(inputImages || 0); i++) {
    if (row.inputFirstFree && i === 0) continue;
    input += Number(row.inputPerImage || 0);
  }
  const listCny = out == null ? null : out + input;
  return { outputCny: out, inputCny: row.inputPerImage == null ? null : input, listCny, priced: true };
}

/** 读 PNG 的 IHDR 取宽高（素材是 PNG，不需要额外依赖） */
function pngSize(buf) {
  if (buf.length < 24) return null;
  if (!(buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47)) return null;
  return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
}

const localDay = (d) => new Date(d).toLocaleDateString('sv-SE'); // YYYY-MM-DD（本地时区）

export const inject = ['tools', 'webServer', 'credentials'];

export function apply(ctx, config = {}) {
  // ---- 调用方鉴权 ----
  // 目标：只有 DSH 界面本身能调这些路由。
  // 做法：启动时生成一次性随机 token，通过 webServer.tapIndex 注入到 **DSH 已完成鉴权的 index.html**
  // （根页面无 token 访问返回 401，所以这段 HTML 只有拿到 DSH 凭据的浏览器能读到）；
  // 客户端插件从 <meta> 里取出它，之后的请求带 X-Doubao-Pet-Token 头或 ?t= 参数。
  // 跨站网页拿不到这个 token（跨域读不到 HTML），本地其它程序也猜不出来。
  const ROUTE_TOKEN = randomBytes(24).toString('hex');
  let tokenDelivered = false;

  function tokenOf(req, url) {
    const header = req.headers['x-doubao-pet-token'];
    if (typeof header === 'string' && header === ROUTE_TOKEN) return true;
    const q = url.searchParams.get('t');
    return typeof q === 'string' && q === ROUTE_TOKEN;
  }

  /** 没带对 token 一律拒绝；token 未能下发时（老版本 DSH）退化为只做同源校验，并在日志里说明 */
  function authorized(req, url) {
    if (tokenOf(req, url)) return true;
    if (!tokenDelivered) return sameOrigin(req);
    return false;
  }

  ctx.effect(() => {
    try {
      if (typeof ctx.webServer.tapIndex !== 'function') {
        ctx.logger?.warn?.('[doubao-pet] 当前 DSH 不支持 tapIndex，路由退回同源校验');
        return undefined;
      }
      const dispose = ctx.webServer.tapIndex((html) => html.replace(
        '</head>',
        `<meta name="dsh-doubao-pet-token" content="${ROUTE_TOKEN}"></head>`,
      ));
      tokenDelivered = true;
      return dispose;
    } catch (err) {
      ctx.logger?.warn?.(`[doubao-pet] 注入路由 token 失败，退回同源校验：${String(err && err.message || err)}`);
      return undefined;
    }
  });

  // 宿主进程 cwd 是 DSH 安装目录、workingDirectory.defaultDirectory 也是安装目录，
  // 所以优先取「用户工作区登记表里最近更新的那个」，那才是用户真正在做的项目。
  // ---- 输出目录：**必须钉住** ----
  // 之前的策略是"取最近更新的工作区"，用户一换项目，缓存/统计/出图目录就跟着漂，
  // 表现为"状态时好时坏、额度一会儿又读不出来"。改为：
  //   1) config.outDir 最高优先
  //   2) 插件源码所在的工作区（PKG_DIR 的祖先）最稳，优先选它
  //   3) 首次解析结果写进 ~/.dsh/doubao-pet-state.json，以后固定用它
  const STATE_FILE = path.join(os.homedir(), '.dsh', 'doubao-pet-state.json');
  let pinnedBaseCache = null;

  function readPinnedBase() {
    if (pinnedBaseCache) return pinnedBaseCache;
    try {
      const s = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
      if (s && typeof s.base === 'string' && s.base && existsSync(s.base)) {
        pinnedBaseCache = s.base;
        return s.base;
      }
    } catch { /* 没有状态文件 */ }
    return '';
  }

  function pinBase(base) {
    if (!base || readPinnedBase() === base) { pinnedBaseCache = base || pinnedBaseCache; return; }
    try {
      mkdirSync(path.dirname(STATE_FILE), { recursive: true });
      writeFileSync(STATE_FILE, JSON.stringify({ base, pinnedAt: new Date().toISOString() }, null, 2), 'utf8');
      pinnedBaseCache = base;
    } catch { /* 钉不住也不致命 */ }
  }

  const resolveOutDir = () => {
    if (config.outDir) return { dir: path.resolve(config.outDir), source: 'config.outDir', base: path.dirname(config.outDir) };

    const registered = [];
    try {
      const reg = ctx.get('workspaceRegistry');
      const list = reg && typeof reg.list === 'function' ? reg.list() : [];
      for (const w of Array.isArray(list) ? list : []) {
        const p = w && (w.path || w.root);
        if (p) registered.push({ path: p, title: w.title || w.id || 'unknown', updatedAt: String(w.updatedAt || '') });
      }
    } catch { /* 服务缺失 */ }

    // 插件源码在自己工作区的 plugins/ 下：这就是最该用的目录
    const owner = registered
      .filter((w) => PKG_DIR.toLowerCase().startsWith(path.resolve(w.path).toLowerCase()))
      .sort((a, b) => b.path.length - a.path.length)[0];
    if (owner) {
      pinBase(owner.path);
      return { dir: path.join(owner.path, 'art', 'ai', 'doubao_plugin'), source: `workspace(plugin):${owner.title}`, base: owner.path };
    }

    const pinned = readPinnedBase();
    if (pinned) return { dir: path.join(pinned, 'art', 'ai', 'doubao_plugin'), source: 'pinned', base: pinned };

    let base = '';
    let source = '';
    if (registered.length) {
      registered.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      base = registered[0].path;
      source = `workspaceRegistry:${registered[0].title}`;
    }
    if (!base) {
      try {
        const wd = ctx.get('workingDirectory');
        if (wd && wd.defaultDirectory) { base = wd.defaultDirectory; source = 'workingDirectory.defaultDirectory'; }
      } catch { /* 服务缺失 */ }
    }
    if (!base) { base = process.cwd(); source = 'process.cwd()'; }
    // cwd 落在插件包内部时（例如从包目录跑测试），把基准提回工作区根，避免把插件目录当项目
    if (base && path.resolve(base).toLowerCase().startsWith(PKG_DIR.toLowerCase())) {
      base = path.resolve(PKG_DIR, '..', '..');
      source = `${source}(climbed to workspace)`;
    }
    pinBase(base);
    return { dir: path.join(base, 'art', 'ai', 'doubao_plugin'), source, base };
  };

  const outDirPath = () => resolveOutDir().dir;
  const defaultModel = config.model || DEFAULT_MODEL;
  const defaultSize = config.size || '2K';

  // 环境探测（.exe 是否存在、进程列表、arkcli --version）比较贵，短 TTL 缓存一下，
  // 否则每次打开面板都要 spawn 一遍 arkcli。
  const envCache = { at: 0, value: null };
  async function probeEnv(force = false) {
    if (!force && envCache.value && Date.now() - envCache.at < 15000) return envCache.value;
    const [arkcli, doubao, characters] = await Promise.all([probeArkcli(), probeDoubao(), charactersWithAspect()]);
    envCache.value = { arkcli, doubao, characters };
    envCache.at = Date.now();
    return envCache.value;
  }

  // ---- 统计：插件自己记 ARK 出图；豆包本地读工作区 imgforge 台账 ----
  const statsFile = () => path.join(outDirPath(), '_stats.json');

  function readPluginStats() {
    try { return JSON.parse(readFileSync(statsFile(), 'utf8')); } catch { return { days: {} }; }
  }

  function recordGeneration({ model, size, count, cash, list, inputImages = 0, inputCny = null }) {
    const s = readPluginStats();
    const day = localDay(Date.now());
    s.days = s.days || {};
    const d = s.days[day] || (s.days[day] = {});
    const a = d.ark || (d.ark = { count: 0, cash: 0, list: 0 });
    a.count += count;
    a.cash += cash || 0;
    a.list += list || 0;
    // 参考图账目：只加字段，旧记录没有这两个键时按 0 读
    if (inputImages) {
      a.inputImages = Number(a.inputImages || 0) + Number(inputImages);
      if (inputCny != null) a.inputList = Number(a.inputList || 0) + Number(inputCny);
    }
    try {
      mkdirSync(path.dirname(statsFile()), { recursive: true });
      writeFileSync(statsFile(), JSON.stringify(s, null, 2), 'utf8');
    } catch { /* 统计失败不影响出图 */ }
  }

  /** 本地豆包出图记录来自工作区台账 art/cost/ledger.jsonl（imgforge 那套工具写的） */
  function readLocalLedger() {
    const fp = path.join(resolveOutDir().base, 'art', 'cost', 'ledger.jsonl');
    if (!existsSync(fp)) return { available: false, path: fp, days: {} };
    const days = {};
    try {
      for (const line of readFileSync(fp, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        let r = null;
        try { r = JSON.parse(line); } catch { continue; }
        if (!r || r.status !== 'ok') continue;
        const day = localDay(r.ts || Date.now());
        const d = days[day] || (days[day] = { local: { count: 0, cash: 0, list: 0 }, ark: { count: 0, cash: 0, list: 0 } });
        const bucket = r.route === 'doubao-desktop' ? d.local : d.ark;
        bucket.count += Number(r.outputCount || 0);
        bucket.cash += Number(r.amountCny || 0);
        bucket.list += Number(r.listValueCny != null ? r.listValueCny : (r.amountCny || 0));
      }
    } catch { /* 台账损坏时按空处理 */ }
    return { available: true, path: fp, days };
  }

  function statsSnapshot() {
    const day = localDay(Date.now());
    const plugin = readPluginStats();
    const ledger = readLocalLedger();
    const pToday = (plugin.days && plugin.days[day]) || {};
    const lToday = (ledger.days && ledger.days[day]) || {};
    const ark = {
      count: Number((pToday.ark && pToday.ark.count) || 0) + Number((lToday.ark && lToday.ark.count) || 0),
      cash: Number((pToday.ark && pToday.ark.cash) || 0) + Number((lToday.ark && lToday.ark.cash) || 0),
      list: Number((pToday.ark && pToday.ark.list) || 0) + Number((lToday.ark && lToday.ark.list) || 0),
    };
    const local = {
      count: Number((lToday.local && lToday.local.count) || 0),
      cash: Number((lToday.local && lToday.local.cash) || 0),
      list: Number((lToday.local && lToday.local.list) || 0),
    };
    // 全量合计
    const totals = { local: { count: 0, cash: 0, list: 0 }, ark: { count: 0, cash: 0, list: 0 } };
    for (const d of Object.values(ledger.days || {})) {
      for (const k of ['local', 'ark']) {
        const b = d[k];
        if (!b) continue;
        totals[k].count += Number(b.count || 0);
        totals[k].cash += Number(b.cash || 0);
        totals[k].list += Number(b.list || 0);
      }
    }
    for (const d of Object.values(plugin.days || {})) {
      const b = d.ark;
      if (!b) continue;
      totals.ark.count += Number(b.count || 0);
      totals.ark.cash += Number(b.cash || 0);
      totals.ark.list += Number(b.list || 0);
    }
    return { day, today: { local, ark }, totals, ledgerPath: ledger.path, ledgerAvailable: ledger.available };
  }

  // ---- 验证结果缓存：验证过一次就把网关/模型/单价落盘，下次打开直接显示，不再重新探测 ----
  const arkCacheFile = () => path.join(outDirPath(), '_ark_cache.json');

  function readArkCache() {
    try {
      const c = JSON.parse(readFileSync(arkCacheFile(), 'utf8'));
      return c && c.keyFingerprint ? c : null;
    } catch { return null; }
  }

  function writeArkCache(payload) {
    try {
      mkdirSync(path.dirname(arkCacheFile()), { recursive: true });
      writeFileSync(arkCacheFile(), JSON.stringify(payload, null, 2), 'utf8');
    } catch { /* 缓存失败不影响主流程 */ }
  }

  function patchArkCache(patch) {
    const cur = readArkCache();
    if (!cur) return null;
    const next = { ...cur, ...patch };
    writeArkCache(next);
    return next;
  }

  // ---- 额度用量缓存（落盘）：开面板时不联网，直接读上次结果；后台再刷新 ----
  const USAGE_TTL = 5 * 60 * 1000;
  const usageCacheFile = () => path.join(outDirPath(), '_usage_cache.json');

  function readUsageCache() {
    try {
      const c = JSON.parse(readFileSync(usageCacheFile(), 'utf8'));
      return c && c.value ? c : null;
    } catch { return null; }
  }

  function writeUsageCache(entry) {
    try {
      mkdirSync(path.dirname(usageCacheFile()), { recursive: true });
      writeFileSync(usageCacheFile(), JSON.stringify(entry, null, 2), 'utf8');
    } catch { /* 缓存失败不影响主流程 */ }
  }

  /**
   * 火山套餐额度：唯一入口是控制面 GetAFPUsage（V4 签名）。
   * 没配 AK/SK 就如实说明——ARK API Key 读不到额度，这是产品边界不是配置问题。
   */
  async function coreVolcQuota() {
    const akSk = await readAkSk();
    if (!akSk) {
      return {
        available: false,
        reason: '未配置 AK/SK：额度接口在控制面，ARK API Key 读不到额度',
        hint: '火山引擎控制台 → 访问控制 → 密钥管理，新建一对只读 AK/SK（一次性，之后永久免登录）',
        source: 'none',
      };
    }
    try {
      return await fetchAfpUsage(akSk);
    } catch (err) {
      return {
        available: false,
        reason: String(err && err.message || err),
        hint: 'V4 签名被拒通常是 AK/SK 不对或没有 Ark 只读权限',
        source: 'afp',
      };
    }
  }

  async function coreUsage(force = false) {
    const cached = readUsageCache();
    if (!force && cached && cached.at && Date.now() - cached.at < USAGE_TTL) return cached.value;

    const [volcengine, doubao] = await Promise.all([
      coreVolcQuota(),
      probeDoubaoQuota().catch((e) => ({ available: false, reason: String(e && e.message || e) })),
    ]);
    const value = { volcengine, doubao, fetchedAt: new Date().toISOString() };
    writeUsageCache({ at: Date.now(), value });
    return value;
  }

  // ---- 生图偏好（落盘）：工具在没显式指定 route 时按它来 ----
  const prefsFile = () => path.join(outDirPath(), '_prefs.json');

  function readPrefs() {
    try {
      const p = JSON.parse(readFileSync(prefsFile(), 'utf8'));
      return {
        defaultRoute: p && p.defaultRoute === 'local' ? 'local' : 'ark',
        modelPreference: p && p.modelPreference === 'quality' ? 'quality' : 'fast',
      };
    } catch {
      return { defaultRoute: 'ark', modelPreference: 'fast' };
    }
  }

  function writePrefs(next) {
    const cur = readPrefs();
    const merged = { ...cur, ...(next || {}) };
    const value = {
      defaultRoute: merged.defaultRoute === 'local' ? 'local' : 'ark',
      modelPreference: merged.modelPreference === 'quality' ? 'quality' : 'fast',
    };
    mkdirSync(path.dirname(prefsFile()), { recursive: true });
    writeFileSync(prefsFile(), JSON.stringify(value, null, 2), 'utf8');
    return value;
  }

  // ---- 凭据 ----
  const fingerprint = (key) => (key ? `${key.length}:${key.slice(-6)}` : null);

  async function readApiKey() {
    try {
      const hit = await ctx.credentials.resolve(CREDENTIAL_KEY);
      return hit && typeof hit.value === 'string' && hit.value ? hit.value : null;
    } catch { return null; }
  }

  const cache = { keyFingerprint: null, gateways: null, models: null, modelsAt: 0 };

  async function saveApiKey(value) {
    await ctx.credentials.set(CREDENTIAL_KEY, value);
    cache.keyFingerprint = fingerprint(value);
    cache.gateways = null;
    cache.models = null;
    cache.modelsAt = 0;
  }

  async function clearApiKey() {
    try { await ctx.credentials.unset(CREDENTIAL_KEY); } catch { /* 未设置时忽略 */ }
    cache.keyFingerprint = null;
    cache.gateways = null;
    cache.models = null;
    cache.modelsAt = 0;
  }

  // ---- AK/SK（额度查询专用，控制面 V4 签名）----
  async function readAkSk() {
    try {
      const ak = await ctx.credentials.resolve(CREDENTIAL_ACCESS_KEY);
      const sk = await ctx.credentials.resolve(CREDENTIAL_SECRET_KEY);
      const accessKey = ak && typeof ak.value === 'string' ? ak.value : '';
      const secretKey = sk && typeof sk.value === 'string' ? sk.value : '';
      return accessKey && secretKey ? { accessKey, secretKey } : null;
    } catch { return null; }
  }

  const akSkHint = (ak) => (ak ? `…${ak.slice(-6)}` : null);

  async function resolveGateways(apiKey) {
    if (cache.gateways && cache.keyFingerprint === fingerprint(apiKey)) return cache.gateways;
    const probed = await detectGateway(apiKey);
    cache.gateways = probed;
    cache.keyFingerprint = fingerprint(apiKey);
    return probed;
  }

  // ---- 角色清单（宽高比从 PNG 头里读，换素材自动跟随）----
  async function charactersWithAspect() {
    const out = [];
    for (const c of CHARACTERS) {
      let aspect = 1;
      try {
        const buf = await readFile(path.join(PKG_DIR, 'assets', c.assets.idle));
        const dim = pngSize(buf);
        if (dim && dim.h > 0) aspect = dim.w / dim.h;
      } catch { /* 素材缺失时按 1:1 */ }
      out.push({
        id: c.id,
        name: c.name,
        aspect: Math.round(aspect * 10000) / 10000,
        assets: {
          idle: `${PREFIX}/asset/${c.assets.idle}`,
          hover: `${PREFIX}/asset/${c.assets.hover}`,
          click: `${PREFIX}/asset/${c.assets.click}`,
        },
      });
    }
    return out;
  }

  // ---- 核心操作 ----
  async function coreStatus(forceEnv = false) {
    const env = await probeEnv(forceEnv);
    const { arkcli, doubao, characters } = env;
    const apiKey = await readApiKey();
    let gateway = null;
    let gatewayError = null;
    let arkCache = null;

    if (apiKey) {
      const cached = readArkCache();
      if (cached && cached.keyFingerprint === fingerprint(apiKey)) {
        // 命中缓存：不联网、不重新探测模型
        arkCache = cached;
        gateway = {
          base: cached.base, mode: cached.mode, cached: true,
          verifiedAt: cached.verifiedAt || null,
          all: [{ base: cached.base, mode: cached.mode, usable: true, status: 0 }],
        };
      } else {
        try {
          const probed = await resolveGateways(apiKey);
          const usable = probed.filter((p) => p.usable);
          gateway = usable.length
            ? { base: usable[0].base, mode: usable[0].mode, cached: false, all: probed.map((p) => ({ base: p.base, mode: p.mode, status: p.status, usable: p.usable })) }
            : null;
          if (!gateway) {
            const exists = await keyExists(apiKey);
            gatewayError = exists.ok
              ? '钥匙存在，但两个网关都不接受（401）：检查该 key 是否被禁用/限流，或它属于别的产品'
              : '方舟不认这把 key（连空请求都过不了存在性检查）';
          } else {
            // 网关确认了就落个基础缓存（模型留空，等真正同步时补）
            arkCache = {
              keyFingerprint: fingerprint(apiKey),
              keyHint: `…${apiKey.slice(-6)}`,
              verifiedAt: null,
              base: gateway.base,
              mode: gateway.mode,
              models: [],
              reachable: [],
              plan: null,
            };
            writeArkCache(arkCache);
          }
        } catch (err) {
          gatewayError = String(err && err.message || err);
        }
      }
    }
    return {
      ok: true,
      arkcli,
      doubao,
      ark: {
        keyConfigured: Boolean(apiKey),
        keyHint: apiKey ? `…${apiKey.slice(-6)}` : null,
        gateway,
        gatewayError,
        cache: arkCache,
        models: cachedReachableModels() || [],
        defaultModel,
        quota: {
          // 额度只能通过 AK/SK 走控制面；这里只暴露"配没配"和尾号
          akSkConfigured: Boolean(await readAkSk()),
          akSkHint: akSkHint((await readAkSk())?.accessKey),
          source: 'GetAFPUsage (control plane, V4)',
        },
      },
      config: { outDir: outDirPath(), outDirSource: resolveOutDir().source, model: defaultModel, size: defaultSize },
      characters,
      stats: statsSnapshot(),
      usage: (readUsageCache() || {}).value || null,
      prefs: readPrefs(),
      links: {
        doubaoDownload: (doubao && doubao.downloadUrl) || 'https://www.doubao.com/download',
        arkSubscribe: 'https://ark.volcengine.com/region:cn-beijing/subscription/agent-plan',
      },
    };
  }

  async function coreSyncModels(force = false) {
    const apiKey = await readApiKey();
    if (!apiKey) throw new Error('还没有配置火山引擎 API Key');

    // 已验证过且模型非空 → 直接回缓存，不再探测（除非 force）
    const cached = readArkCache();
    if (!force && cached && cached.keyFingerprint === fingerprint(apiKey) && Array.isArray(cached.models) && cached.models.length) {
      return {
        base: cached.base, mode: cached.mode, listed: [],
        reachable: cached.reachable || cached.models.filter((m) => m.reachable).map((m) => m.id),
        models: cached.models, cached: true, verifiedAt: cached.verifiedAt || null,
      };
    }

    const probed = await resolveGateways(apiKey);
    const usable = probed.filter((p) => p.usable);
    if (!usable.length) {
      const exists = await keyExists(apiKey);
      throw new Error(exists.ok
        ? '这把 key 在两个网关都返回 401：可能被禁用/限流，或不是方舟推理 key'
        : '方舟不认识这把 key，请检查是否复制完整');
    }
    const base = usable[0].base;
    const mode = billingModeOf(base);
    const { listed, candidates } = await listModels(apiKey, base);
    const models = await probeModels(apiKey, base, candidates);
    for (const m of models) m.price = unitPrice(m.id, '2K');   // 2K 单价（元/张），界面用来显示资费
    cache.models = { base, mode, models, listed };
    cache.modelsAt = Date.now();

    const verifiedAt = new Date().toISOString();
    const reachable = models.filter((m) => m.reachable).map((m) => m.id);
    writeArkCache({
      keyFingerprint: fingerprint(apiKey),
      keyHint: `…${apiKey.slice(-6)}`,
      verifiedAt,
      base,
      mode,
      models,
      reachable,
      plan: (cached && cached.plan) || null,
    });

    return { base, mode, listed, reachable, models, cached: false, verifiedAt };
  }

  /**
   * 本地豆包出图：调工作区里的 imgforge CLI（`doubao work`，走 CDP 驱动客户端工作模式）。
   * 只在这里起子进程，不改客户端状态；失败原因原样返回。
   *
   * 注意：`doubao work` 只接受 prompt，没有任何图片输入通道，
   * 所以 local 路线**不支持参考图**，必须显式失败（不允许静默降级成文生图）。
   */
  async function coreGenerateLocal({ prompt, count, fileBase, images = [] } = {}) {
    if (images.length) {
      throw new PetError(
        'LOCAL_ROUTE_NO_REFERENCE',
        '本机豆包工作模式不支持参考图（imgforge 的 doubao work 只接受 prompt）；请改用 route: "ark"',
      );
    }
    const text = String(prompt || '').trim();
    if (!text) throw new Error('prompt 不能为空');
    const base = resolveOutDir().base;
    const cli = path.join(base, 'art', 'tools', 'imgforge', 'cli.js');
    if (!existsSync(cli)) {
      throw new Error(`本机没有 imgforge 工具，无法走本地豆包：${cli}`);
    }
    const n = Math.max(1, Math.min(4, Number(count) || 1));
    const name = fileBase || `doubao_local_${Date.now()}`;
    const outDir = outDirPath();
    const args = [cli, 'doubao', 'work', '--prompt', text, '--count', String(n), '--file', name, '--out', outDir];

    const started = Date.now();
    const res = await new Promise((resolve) => {
      execFile('node', args, { timeout: 15 * 60 * 1000, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
        (err, stdout, stderr) => resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') }));
    });
    const ms = Date.now() - started;

    const files = [];
    const seen = new Set();
    for (const m of res.stdout.matchAll(/→\s*(.+\.(?:png|jpg|jpeg|webp))\s*$/gim)) {
      const fp = m[1].trim();
      if (seen.has(fp) || !existsSync(fp)) continue;
      seen.add(fp);
      files.push({ name: path.basename(fp), path: fp, bytes: 0, url: `${PREFIX}/out/${encodeURIComponent(path.basename(fp))}` });
    }
    const ok = files.length > 0;
    return {
      ok,
      route: 'local',
      mode: 'local',
      model: 'doubao-desktop/work-mode',
      size: '',
      files,
      errors: ok ? [] : [{ message: (res.stderr || res.stdout || (res.err && res.err.message) || '本地出图失败').trim().slice(-1200) }],
      ms,
    };
  }

  /**
   * 一次出图：显式 route 优先，否则按「生图偏好」；ark = 火山 API，local = 本机豆包工作模式。
   *
   * @param {object} args 工具/HTTP 入参
   * @param {{allowLocalFile?: boolean}} options 只有 Agent 工具层允许本机路径
   */
  async function coreGenerate({
    prompt, size, count, model, route, prefer, referenceImages, image,
  } = {}, { allowLocalFile = false } = {}) {
    const explicit = String(route || '').trim().toLowerCase();
    const pref = readPrefs().defaultRoute || 'ark';
    const useLocal = explicit === 'local' || (!explicit && pref === 'local');

    // 归一化参考图（含安全校验）；local 路线即便有图也先归一化，好在错误里说清
    const rawInputs = [];
    if (Array.isArray(referenceImages)) rawInputs.push(...referenceImages);
    else if (typeof referenceImages === 'string' && referenceImages.trim()) rawInputs.push(referenceImages);
    if (typeof image === 'string' && image.trim()) rawInputs.push(image);
    // 去重：同一张图既写 referenceImages 又写 image 时只算一次
    const seenRefs = new Set();
    const dedupedInputs = [];
    for (const raw of rawInputs) {
      const key = String(raw == null ? '' : raw).trim();
      if (!key || seenRefs.has(key)) continue;
      seenRefs.add(key);
      dedupedInputs.push(key);
    }
    const normalized = dedupedInputs.length
      ? await normalizeImages(dedupedInputs, { allowLocalFile })
      : { images: [], sources: [], totalBytes: 0 };

    if (useLocal) {
      return await coreGenerateLocal({ prompt, count, images: normalized.images });
    }
    return await coreGenerateArk({ prompt, size, count, model, prefer }, normalized);
  }

  /** 套餐里可用的模型（来自验证缓存）；没缓存返回 null 表示未知 */
  function cachedReachableModels() {
    const cache = readArkCache();
    if (!cache || !Array.isArray(cache.models) || !cache.models.length) return null;
    return cache.models
      .filter((m) => m.reachable)
      .map((m) => ({ id: m.id, price: m.price == null ? null : m.price }));
  }

  /**
   * 决定这次用哪个模型：
   *  - 显式给了 model：必须在可用列表里，否则直接报错并列出可用项
   *  - 省略 / "auto"：在可用列表里挑，按「模型偏好」排序
   *      fast（默认）：便宜的优先（flash 先）——快、省
   *      quality：贵的优先（pro 先）——画质优先，失败自动回落
   *    prefer 参数可按次覆盖偏好。
   */
  function planModelCandidates(requested, prefer) {
    const known = cachedReachableModels();
    const explicit = requested && String(requested).toLowerCase() !== 'auto' ? String(requested) : '';

    if (explicit) {
      if (known && known.length && !known.some((m) => m.id === explicit)) {
        throw new Error(`模型 ${explicit} 不在当前套餐的可用列表里。可用：${known.map((m) => m.id).join('、')}`);
      }
      return { mode: 'explicit', candidates: [explicit], known, preference: null };
    }

    if (!known || !known.length) {
      return { mode: 'auto', candidates: [defaultModel], known: null, preference: 'default' };
    }

    const preference = (prefer === 'quality' || prefer === 'fast')
      ? prefer
      : (readPrefs().modelPreference || 'fast');

    const priceOf = (m) => (m.price == null ? -1 : Number(m.price));
    const sorted = [...known].sort((a, b) => {
      const pa = priceOf(a); const pb = priceOf(b);
      if (pa !== pb) return preference === 'quality' ? pb - pa : pa - pb;
      return 0;
    });
    const ids = sorted.map((m) => m.id);
    // 默认模型在列表里、且排序没把它放在首位时，仍保持排序（不强行插队），但同价时优先默认
    return { mode: 'auto', candidates: ids, known, preference };
  }

  async function coreGenerateArk({ prompt, size, count, model, prefer } = {}, normalized = { images: [], sources: [], totalBytes: 0 }) {
    const text = String(prompt || '').trim();
    if (!text) throw new Error('prompt 不能为空');
    const apiKey = await readApiKey();
    if (!apiKey) throw new Error('还没有配置火山引擎 API Key');

    let base = null;
    if (cache.gateways && cache.keyFingerprint === fingerprint(apiKey)) {
      const usable = cache.gateways.find((p) => p.usable);
      if (usable) base = usable.base;
    }
    if (!base) {
      const probed = await resolveGateways(apiKey);
      const usable = probed.find((p) => p.usable);
      if (!usable) throw new Error('网关鉴权失败：先在控制台「火山引擎生图」里校验 key');
      base = usable.base;
    }

    const refs = Array.isArray(normalized.images) ? normalized.images : [];
    const pick = planModelCandidates(model, prefer);

    // 有参考图时先按「该模型能收几张」筛候选，避免把必然 400 的请求发出去
    let candidates = pick.candidates;
    if (refs.length) {
      candidates = pick.candidates.filter((id) => refs.length <= referenceLimitFor(id).max);
      if (!candidates.length) {
        const first = pick.candidates[0] || defaultModel;
        const cap = referenceLimitFor(first);
        if (refs.length > cap.max) {
          throw new PetError('REFERENCE_TOO_MANY', `参考图 ${refs.length} 张，超过 ${first} 的上限（最多 ${cap.max} 张）`);
        }
        throw new PetError('REFERENCE_MODEL_UNSUPPORTED', `当前可用模型都不支持 ${refs.length} 张参考图；可显式指定支持参考图的模型`);
      }
    }

    const effectiveSize = size || defaultSize;
    const mode = billingModeOf(base);
    const tried = [];
    let lastFail = null;
    const inputInfo = refs.length
      ? { count: refs.length, totalBytes: normalized.totalBytes, sources: normalized.sources }
      : null;

    for (const candidate of candidates) {
      tried.push(candidate);
      const result = await generateImage({
        apiKey, base, model: candidate, prompt: text,
        size: effectiveSize, count: count || 1, images: refs,
        outDir: outDirPath(), fileBase: 'doubao_pet',
      });
      if (result.files.length) {
        const unit = requestCost(candidate, effectiveSize, refs.length);
        const list = unit.listCny == null ? 0 : unit.listCny * result.files.length;
        const inputCny = unit.inputCny == null ? null : unit.inputCny * result.files.length;
        recordGeneration({
          model: candidate, size: effectiveSize, count: result.files.length,
          cash: mode === 'plan' ? 0 : list, list,
          inputImages: refs.length ? refs.length * result.files.length : 0,
          inputCny,
        });
        return {
          ok: true,
          route: 'ark',
          base,
          mode,
          model: candidate,
          size: result.size,
          autoSelected: pick.mode === 'auto',
          preference: pick.preference || null,
          tried,
          files: result.files.map((f) => ({ name: f.name, bytes: f.bytes, path: f.path, url: `${PREFIX}/out/${encodeURIComponent(f.name)}` })),
          errors: result.errors,
          ...(inputInfo ? { inputImages: { ...inputInfo, costCny: inputCny, cashCny: mode === 'plan' ? 0 : inputCny } } : {}),
        };
      }
      lastFail = result;
      // 显式指定的模型不自动替换（用户意图明确）
      if (pick.mode === 'explicit') break;
      // 只有「模型不可用」才换下一个；额度/内容审核类错误换模型也没用
      const msg = JSON.stringify(result.errors || []);
      if (!/UnsupportedModel|not supported|invalid model|404/i.test(msg)) break;
    }

    return {
      ok: false,
      route: 'ark',
      base,
      mode,
      model: tried[tried.length - 1] || defaultModel,
      size: size || defaultSize,
      autoSelected: pick.mode === 'auto',
      preference: pick.preference || null,
      tried,
      availableModels: pick.known ? pick.known.map((m) => m.id) : null,
      files: [],
      errors: (lastFail && lastFail.errors) || [{ message: '出图失败' }],
      code: (lastFail && lastFail.errors && lastFail.errors[0] && lastFail.errors[0].code) || null,
      ...(inputInfo ? { inputImages: { ...inputInfo } } : {}),
    };
  }

  // ---- HTTP ----
  function sendJson(res, status, payload) {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(payload));
  }

  async function readJson(req, limit = 64 * 1024) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > limit) throw new Error('请求体过大');
      chunks.push(buf);
    }
    if (!chunks.length) return {};
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }

  function sameOrigin(req) {
    const host = req.headers.host;
    const origin = req.headers.origin;
    if (req.headers['sec-fetch-site'] === 'cross-site') return false;
    if (!origin) return true;
    try {
      const u = new URL(origin);
      if (!host) return false;
      return u.host === host;
    } catch { return false; }
  }

  async function serveAsset(res, name) {
    if (!ASSET_ALLOWLIST.has(name)) return sendJson(res, 404, { error: 'no such asset' });
    try {
      const buf = await readFile(path.join(PKG_DIR, 'assets', name));
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-cache' });
      res.end(buf);
    } catch {
      sendJson(res, 404, { error: 'asset missing on disk' });
    }
  }

  async function serveOutput(res, name) {
    const safe = path.basename(name || '');
    if (!safe || safe !== name) return sendJson(res, 400, { error: 'bad name' });
    const fp = path.join(outDirPath(), safe);
    if (!existsSync(fp)) return sendJson(res, 404, { error: 'not found' });
    try {
      const buf = await readFile(fp);
      const ext = path.extname(safe).toLowerCase();
      const type = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
      res.writeHead(200, { 'content-type': type, 'cache-control': 'no-cache' });
      res.end(buf);
    } catch {
      sendJson(res, 500, { error: 'read failed' });
    }
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: PREFIX,
    handler: async (req, res) => {
      const url = new URL(req.url || '/', 'http://localhost');
      const sub = url.pathname.slice(PREFIX.length) || '/';
      // 只允许带对 token 的调用方（DSH 界面自己）；否则连图片都不给
      if (!authorized(req, url)) {
        return sendJson(res, 401, { error: 'unauthorized：这些接口只允许 DSH 界面调用（缺少 x-doubao-pet-token）' });
      }
      try {
        if (req.method === 'GET' && sub.startsWith('/asset/')) return await serveAsset(res, decodeURIComponent(sub.slice('/asset/'.length)));
        if (req.method === 'GET' && sub.startsWith('/out/')) return await serveOutput(res, decodeURIComponent(sub.slice('/out/'.length)));

        if (req.method === 'GET' && sub === '/api/status') {
          return sendJson(res, 200, await coreStatus(url.searchParams.get('refresh') === '1'));
        }
        if (req.method === 'GET' && sub === '/api/characters') return sendJson(res, 200, { ok: true, characters: await charactersWithAspect() });
        if (req.method === 'GET' && sub === '/api/stats') return sendJson(res, 200, { ok: true, ...statsSnapshot() });
        if (req.method === 'GET' && sub === '/api/prefs') return sendJson(res, 200, { ok: true, ...readPrefs() });
        if (req.method === 'GET' && sub === '/api/usage') {
          try { return sendJson(res, 200, { ok: true, ...(await coreUsage(url.searchParams.get('refresh') === '1')) }); }
          catch (err) { return sendJson(res, 200, { ok: false, error: String(err && err.message || err) }); }
        }

        if (req.method === 'GET' && sub === '/api/quota') {
          try { return sendJson(res, 200, { ok: true, ...(await coreVolcQuota()) }); }
          catch (err) { return sendJson(res, 200, { ok: false, error: String(err && err.message || err) }); }
        }

        if (req.method === 'GET' && sub === '/api/models') {
          const force = url.searchParams.get('refresh') === '1';
          if (!force && cache.models && Date.now() - cache.modelsAt < 120000) return sendJson(res, 200, { ok: true, cached: true, ...cache.models });
          try { return sendJson(res, 200, { ok: true, ...(await coreSyncModels(force)) }); }
          catch (err) { return sendJson(res, 200, { ok: false, error: String(err && err.message || err) }); }
        }

        if (req.method === 'POST') {
          if (!sameOrigin(req)) return sendJson(res, 403, { error: '跨站请求已拒绝' });
          // 出图接口要装得下 data URL 参考图，其余路由维持 64KB
          const GENERATE_BODY_LIMIT = (MAX_TOTAL_IMAGE_BYTES * 4 / 3) + 1024 * 1024;
          let body;
          try {
            body = await readJson(req, sub === '/api/generate' ? GENERATE_BODY_LIMIT : 64 * 1024);
          } catch (err) {
            const tooLarge = /过大/.test(String(err && err.message || ''));
            return sendJson(res, tooLarge ? 413 : 400, {
              ok: false,
              code: tooLarge ? 'REFERENCE_TOO_LARGE' : 'BAD_REQUEST',
              error: tooLarge
                ? `请求体过大：参考图请优先用 URL，data URL 总量上限 ${MAX_TOTAL_IMAGE_BYTES / 1024 / 1024}MB`
                : String(err && err.message || err),
            });
          }

          if (sub === '/api/aksk') {
            if (body.clear) {
              try { await ctx.credentials.unset(CREDENTIAL_ACCESS_KEY); } catch { /* 未设置时忽略 */ }
              try { await ctx.credentials.unset(CREDENTIAL_SECRET_KEY); } catch { /* 未设置时忽略 */ }
              try { unlinkSync(usageCacheFile()); } catch { /* 没有缓存也无所谓 */ }
              return sendJson(res, 200, { ok: true, cleared: true });
            }
            const accessKey = String(body.accessKey || '').replace(/\s+/g, '');
            const secretKey = String(body.secretKey || '').replace(/\s+/g, '');
            if (!accessKey || !secretKey) return sendJson(res, 400, { ok: false, error: 'accessKey 与 secretKey 都要填' });
            if (!/^AK[A-Za-z0-9]{10,}$/.test(accessKey)) {
              return sendJson(res, 400, {
                ok: false, code: 'AK_FORMAT',
                error: 'AccessKey 一般以 AK 开头',
                hint: '若被浏览器自动填充，请先点「清空输入」再手动粘贴',
              });
            }
            try {
              await ctx.credentials.set(CREDENTIAL_ACCESS_KEY, accessKey);
              await ctx.credentials.set(CREDENTIAL_SECRET_KEY, secretKey);
              // 立即验证：真实调一次 GetAFPUsage，签名错了当场就能看出来
              const usage = await fetchAfpUsage({ accessKey, secretKey });
              try { unlinkSync(usageCacheFile()); } catch { /* 忽略 */ }
              return sendJson(res, 200, { ok: true, saved: true, akHint: akSkHint(accessKey), ...usage });
            } catch (err) {
              // 存进去也保留（可能是临时网络问题），但要把失败原因说清楚
              return sendJson(res, 200, {
                ok: false,
                saved: true,
                code: err && err.code || 'AKSK_VERIFY_FAILED',
                error: String(err && err.message || err),
              });
            }
          }

          if (sub === '/api/usage/details') {
            const akSk = await readAkSk();
            if (!akSk) return sendJson(res, 200, { ok: false, error: '未配置 AK/SK' });
            try {
              const details = await fetchUsageDetails({ ...akSk, interval: body.interval || 'Day', filter: body.filter });
              return sendJson(res, 200, { ok: true, ...details });
            } catch (err) {
              return sendJson(res, 200, { ok: false, error: String(err && err.message || err) });
            }
          }

          if (sub === '/api/key') {
            if (body.clear) { await clearApiKey(); return sendJson(res, 200, { ok: true, cleared: true }); }
            const apiKey = String(body.apiKey || '').trim();
            if (!apiKey) return sendJson(res, 400, { error: 'apiKey 不能为空' });
            if (!/^ark-[A-Za-z0-9-]{8,}$/.test(apiKey)) {
              return sendJson(res, 400, {
                error: '看起来不是 ark- 开头的方舟 API Key',
                code: 'KEY_FORMAT',
                hint: '如果你的浏览器自动填入了账号密码，请先点「清空输入」再手动粘贴 ark- 开头的 key',
              });
            }
            try { await saveApiKey(apiKey); }
            catch (err) { return sendJson(res, 500, { error: `保存密钥失败：${String(err && err.message || err)}` }); }
            try {
              const sync = await coreSyncModels(true);          // 验证时强制刷新一次
              // 套餐档位改成从 AFP 额度接口取（控制面），不再依赖 arkcli/SSO
              const afp = await coreVolcQuota();
              const plan = afp.available
                ? { available: true, plans: [{ key: 'agent-plan', name: 'Agent Plan', tier: afp.planType || '', status: 'active' }] }
                : { available: false, reason: afp.reason };
              patchArkCache({ plan });
              return sendJson(res, 200, { ok: true, saved: true, keyHint: `…${apiKey.slice(-6)}`, ...sync, plan });
            } catch (err) {
              return sendJson(res, 200, { ok: true, saved: true, syncError: String(err && err.message || err) });
            }
          }

          if (sub === '/api/doubao/restart') {
            if (body.confirm !== true) return sendJson(res, 400, { error: '会关闭当前豆包并重启，需要显式确认（confirm: true）' });
            try {
              const result = await relaunchDoubaoWithDebug(9222);
              envCache.at = 0;                                   // 让下次 status 重新探测
              try { unlinkSync(usageCacheFile()); } catch { /* 没有缓存也无所谓 */ }
              return sendJson(res, 200, result);
            } catch (err) {
              return sendJson(res, 500, { ok: false, error: String(err && err.message || err) });
            }
          }

          if (sub === '/api/prefs') {
            try {
              const patch = {};
              if (body.defaultRoute !== undefined) patch.defaultRoute = body.defaultRoute;
              if (body.modelPreference !== undefined) patch.modelPreference = body.modelPreference;
              const saved = writePrefs(patch);
              return sendJson(res, 200, { ok: true, ...saved });
            } catch (err) {
              return sendJson(res, 500, { ok: false, error: String(err && err.message || err) });
            }
          }

          if (sub === '/api/generate') {
            try {
              // HTTP 层禁止本机路径：只接受 URL / data URL
              return sendJson(res, 200, await coreGenerate(body, { allowLocalFile: false }));
            } catch (err) {
              return sendJson(res, 200, {
                ok: false,
                code: err && err.code ? err.code : null,
                error: String(err && err.message || err),
              });
            }
          }

          if (sub === '/api/deploy-arkcli') {
            if (body.confirm !== true) return sendJson(res, 400, { error: '需要显式确认（confirm: true）才会执行 npm 全局安装' });
            const result = await deployArkcli();
            envCache.at = 0;                 // 部署完让下次 status 重新探测
            return sendJson(res, 200, result);
          }

          return sendJson(res, 404, { error: 'unknown endpoint' });
        }
        sendJson(res, 404, { error: 'not found' });
      } catch (err) {
        sendJson(res, 500, { error: String(err && err.message || err) });
      }
    },
  }));

  // ---- Agent 工具 ----
  ctx.effect(() => ctx.tools.register({
    name: 'doubao_pet_status',
    description: 'Inspect the Doubao pet plugin: Ark CLI / Doubao desktop presence, whether a Volcengine Ark API key is configured and which gateway it belongs to, available characters, and today/total image-generation statistics (local Doubao vs Ark, with cash and list-value costs). Read-only.',
    parameters: {},
    output: {
      schema: {
        type: 'object', additionalProperties: true,
        properties: {
          ok: { type: 'boolean' },
          arkcli: { type: 'object', additionalProperties: true },
          doubao: { type: 'object', additionalProperties: true },
          ark: { type: 'object', additionalProperties: true },
          stats: { type: 'object', additionalProperties: true },
          characters: { type: 'array', items: { type: 'object', additionalProperties: true } },
        },
      },
      render: (args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2).slice(0, 4000) }],
    },
    async execute() { return await coreStatus(); },
  }));

  ctx.effect(() => ctx.tools.register({
    name: 'doubao_generate_image',
    description: 'Generate images through either route of the Doubao pet plugin: route="ark" (default) calls the Volcengine Ark API with the stored key; route="local" drives the local Doubao desktop client work mode on this machine (free, slower, needs the client + imagegenforge tooling in the workspace). Usage guide: docs/IMAGE_GEN.md in the dsh-doubao-pet plugin package — read it first when you need images. Each call is recorded by the plugin statistics.',
    parameters: {
      prompt: { type: 'string', required: true, description: 'Text-to-image prompt. Chinese works well; include style, composition and background.' },
      route: { type: 'string', description: 'ark (Volcengine API, default) or local (local Doubao desktop work mode). Reference images require ark — local has no image input channel.' },
      size: { type: 'string', description: 'Ark only: "2K" (default), "4K", or "WxH" such as "1024x1024".' },
      count: { type: 'number', description: 'How many images, 1-4.' },
      model: { type: 'string', description: 'Ark only. Omit or "auto" to let the plugin pick from the models your plan actually supports, ordered by the model preference (fast/speed-first vs quality-first); on UnsupportedModel it falls back to the next model. Pass an exact id to force it; ids not in the plan are rejected with the available list. Call doubao_pet_status to see ark.models (reachable ids + unit price). Known ids: ' + KNOWN_IMAGE_MODELS.join(', ') + '.' },
      prefer: { type: 'string', description: 'Ark only, overrides the saved model preference for this call: "fast" (cheaper/speed first, default) or "quality" (better/more expensive first). Ignored when model is an explicit id.' },
      referenceImages: {
        type: 'array',
        items: { type: 'string' },
        description: 'Ark only. Reference images for image-to-image: 1-10 (Seedream 5.5 / 5.0 pro / 5.0 flash) or 1-14 (Seedream 4.0). Each item may be an http(s) URL, a data:image/...;base64,... URL, or (tool calls only) an absolute local file path of a PNG/JPEG/WebP up to 10MB (24MB total). Reference guidance, not exact reproduction.',
      },
      image: {
        type: 'string',
        description: 'Ark only. Single-image alias of referenceImages (official field name). Passed along with referenceImages when both are given, de-duplicated.',
      },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: true,
        properties: {
          ok: { type: 'boolean' },
          model: { type: 'string' },
          size: { type: 'string' },
          files: { type: 'array', items: { type: 'object', additionalProperties: true } },
          errors: { type: 'array', items: { type: 'object', additionalProperties: true } },
          code: { type: 'string' },
          inputImages: { type: 'object', additionalProperties: true },
        },
      },
      render: (args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2).slice(0, 4000) }],
    },
    async execute(args) {
      try {
        // 工具层是唯一允许本机路径的入口（Agent 已有读文件能力），HTTP 层禁止
        return await coreGenerate(args || {}, { allowLocalFile: true });
      } catch (err) {
        const code = err && err.code ? `[${err.code}] ` : '';
        throw new Error(code + String(err && err.message || err));
      }
    },
  }));

  ctx.logger?.info?.(`[doubao-pet] 输出目录 ${outDirPath()}（来源 ${resolveOutDir().source}）；默认模型 ${defaultModel}；网关候选 ${PLAN_BASE} / ${PAYG_BASE}`);
}
